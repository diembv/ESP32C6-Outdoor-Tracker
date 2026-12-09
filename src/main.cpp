/**
 * @file    main.cpp
 * @brief   ESP32 Outdoor Tracker — Multi-Board HAL Architecture
 *
 * Default Board : Waveshare ESP32-C6-Touch-AMOLED-1.64
 * Screen        : SH8601 AMOLED 280 x 456 px (QSPI)
 *
 * All I2C sensors & PMICs share the single-owner Arduino Wire bus via hal_i2c
 * to avoid ESP-IDF driver_ng vs legacy Wire conflicts.
 */

#include <Arduino.h>
#include <math.h>
#include <stdio.h>
#include <string.h>
#include <dirent.h>
#include <sys/stat.h>
#include <lvgl.h>
#include "boards/board_select.h"
#include "app_types.h"
#include "hal/hal_i2c.h"
#include "hal/hal_power.h"
#include "hal/hal_sensors.h"
#include "hal/hal_display.h"
#include "hal/hal_touch.h"
#include "ui/ui_dashboard.h"
#include "ui/ui_viewmodel.h"
#include "core/baro_fusion.h"
#include "core/track_logger.h"
#include "core/team_config.h"
#include "core/team_beacon.h"
#include "connectivity/wifi_sync.h"
#include "connectivity/ble_service.h"
#include "route_nav.h"

// ═══════════════════════════════════════════════════════════════════════════════
//  Timing
// ═══════════════════════════════════════════════════════════════════════════════
static constexpr uint32_t SENSOR_READ_MS  = 200;  // 5Hz
static constexpr uint32_t UI_UPDATE_MS    = 500;  // 2Hz (on dinh bus, khong giat lag)
static constexpr uint32_t SERIAL_PRINT_MS = 2000;
static constexpr uint32_t GPS_TIMEOUT_MS  = 12000;
static constexpr uint32_t I2C_RETRY_EVERY = 10;

// ═══════════════════════════════════════════════════════════════════════════════
//  State
// ═══════════════════════════════════════════════════════════════════════════════
static uint32_t tLastSensor  = 0;
static uint32_t tLastUiUpd   = 0;
static uint32_t tLastPrint   = 0;
static uint32_t tLastGps     = 0;
static uint32_t tBoot        = 0;
static uint8_t  printCount   = 0;

SensorSnapshot g_snap = {};

// ═══════════════════════════════════════════════════════════════════════════════
//  Serial print (dùng integer split, không dùng %f)
// ═══════════════════════════════════════════════════════════════════════════════
static void printSerial() {
    Serial.println(F("\n=================================================="));
    Serial.println(F("  [GPS] GNSS"));
    if (g_snap.gps.fix_valid) {
        double aLat = g_snap.gps.latitude  >= 0 ? g_snap.gps.latitude  : -g_snap.gps.latitude;
        double aLon = g_snap.gps.longitude >= 0 ? g_snap.gps.longitude : -g_snap.gps.longitude;
        long   lI   = (long)aLat, lonI = (long)aLon;
        long   lD   = (long)((aLat-lI)*1000000), lonD = (long)((aLon-lonI)*1000000);
        Serial.printf("    Lat/Lon: %ld.%06ld%c / %ld.%06ld%c\n",
            lI, lD, g_snap.gps.latitude  >= 0 ? 'N' : 'S',
            lonI, lonD, g_snap.gps.longitude >= 0 ? 'E' : 'W');
    } else {
        Serial.println(F("    Vị trí : Chưa fix..."));
    }
    {
        long sI = (long)g_snap.gps.speed_kmh;
        long sD = (long)((g_snap.gps.speed_kmh-sI)*10);
        long hdI = (long)g_snap.gps.hdop;
        long hdD = (long)((g_snap.gps.hdop - hdI) * 100);
        Serial.printf("    Speed  : %ld.%01ld km/h  Sats: %lu (HDOP: %ld.%02ld)  Course: %ld deg\n",
            sI, sD, (unsigned long)g_snap.gps.satellites,
            hdI, labs(hdD), (long)g_snap.gps.course_deg);
        Serial.printf("    NMEA   : chars=%lu  fixes=%lu  err=%lu\n",
            (unsigned long)g_snap.gps.chars_proc,
            (unsigned long)g_snap.gps.fixes,
            (unsigned long)g_snap.gps.checksum_err);
    }

    Serial.println(F("  [BMP] BMP580"));
    if (g_snap.baro.valid) {
        long tI = (long)g_snap.baro.temperature_c;
        long tD = (long)((g_snap.baro.temperature_c >= 0 ?
                   g_snap.baro.temperature_c-tI : -g_snap.baro.temperature_c+tI)*100);
        long pI = (long)g_snap.baro.pressure_hpa;
        long pD = (long)((g_snap.baro.pressure_hpa-pI)*100);
        long aI = (long)g_snap.baro.altitude_m;
        long aD = (long)((g_snap.baro.altitude_m >= 0 ?
                   g_snap.baro.altitude_m-aI : -g_snap.baro.altitude_m+aI)*10);
        Serial.printf("    T: %ld.%02ld C  P: %ld.%02ld hPa  Alt: %ld.%01ld m %s\n",
            tI, labs(tD), pI, labs(pD), aI, labs(aD),
            g_snap.baro.calibrated ? "(DA CALIBRATE)" : "(CHUA CALIBRATE, P0=1013.25)");
    } else {
        Serial.println(F("    Sensor chưa sẵn sàng."));
    }

    Serial.println(F("  [IMU] QMI8658 (hal_i2c)"));
    if (g_snap.imu.valid) {
        long piI = (long)g_snap.imu.pitch_deg;
        long piD = (long)((g_snap.imu.pitch_deg >= 0 ?
                    g_snap.imu.pitch_deg-piI : -g_snap.imu.pitch_deg+piI)*10);
        long riI = (long)g_snap.imu.roll_deg;
        long riD = (long)((g_snap.imu.roll_deg >= 0 ?
                    g_snap.imu.roll_deg-riI : -g_snap.imu.roll_deg+riI)*10);
        Serial.printf("    Pitch: %ld.%01ld deg  Roll: %ld.%01ld deg\n",
            piI, labs(piD), riI, labs(riD));
    } else {
        Serial.println(F("    IMU offline."));
    }

    uint32_t h = g_snap.sys.uptime_s/3600;
    uint32_t m = (g_snap.sys.uptime_s%3600)/60;
    uint32_t s = g_snap.sys.uptime_s%60;
    Serial.printf("  [SYS] Uptime: %02lu:%02lu:%02lu\n",
        (unsigned long)h, (unsigned long)m, (unsigned long)s);
    if (g_snap.sys.sd_ok) {
        Serial.printf("  [SYS] SD Card: OK (%lu MB) - logging\n", (unsigned long)g_snap.sys.sd_free_mb);
    } else {
        if (g_snap.sys.sd_free_mb > 0) {
            Serial.printf("  [SYS] SD Card: ERROR 0x%X\n", (unsigned int)g_snap.sys.sd_free_mb);
        } else {
            Serial.println("  [SYS] SD Card: No SD Card");
        }
    }
    Serial.println(F("==================================================\n"));
}

// ═══════════════════════════════════════════════════════════════════════════════
//  setup()
// ═══════════════════════════════════════════════════════════════════════════════
void setup() {
    Serial.begin(115200);
    Serial.setTxTimeoutMs(0); // FIX: Tranh treo khi rut cap USB CDC!
    delay(2000);
    tBoot = millis();

    // --- Chan doan reset ---
    hal_power_track_boot(&g_snap.sys.boot_count, &g_snap.sys.reset_reason);
    Serial.printf("[SYS] Boot #%lu, reset reason: %s\n",
                  (unsigned long)g_snap.sys.boot_count, g_snap.sys.reset_reason);

    Serial.println(F("\n╔══════════════════════════════════════════════════╗"));
    Serial.println(F("║  Outdoor Tracker — Multi-Board HAL              ║"));
    Serial.println(F("║  Power & Storage (SD Logger Optimized)          ║"));
    Serial.println(F("╚══════════════════════════════════════════════════╝\n"));
    Serial.flush();

    Serial.printf("[SYS] Board: %s\n", BOARD_NAME);

    // Vô hiệu hóa thẻ SD & giữ ổn định chân điều khiển AMOLED ngay từ đầu
    // Đảm bảo thẻ SD không làm nhiễu bus SPI và LCD_CS/LCD_RST không bị thả nổi khi cold boot
#if defined(BOARD_SD_MODE_SDSPI) && BOARD_SD_MODE_SDSPI
    pinMode(BOARD_SD_CS_PIN, OUTPUT);
    digitalWrite(BOARD_SD_CS_PIN, HIGH);
#endif
#if defined(BOARD_LCD_CS_PIN) && (BOARD_LCD_CS_PIN >= 0)
    pinMode(BOARD_LCD_CS_PIN, OUTPUT);
    digitalWrite(BOARD_LCD_CS_PIN, HIGH);
#endif
#if defined(BOARD_LCD_RST_PIN) && (BOARD_LCD_RST_PIN >= 0)
    pinMode(BOARD_LCD_RST_PIN, OUTPUT);
    digitalWrite(BOARD_LCD_RST_PIN, HIGH);
#endif

    baro_fusion_init();
    team_config_init();
    team_beacon_init();

    // ── I2C + Power + Sensors ─────────────────────────────────────────────────
    hal_i2c_init(BOARD_I2C_SDA_PIN, BOARD_I2C_SCL_PIN, BOARD_I2C_FREQ_HZ);
    hal_power_init();
    hal_power_read_battery(&g_snap.sys.battery_v, &g_snap.sys.battery_pct);
    hal_i2c_scan();
    Serial.flush();

    hal_sensors_init();
    tLastGps = millis();
    Serial.flush();

    // ── Display + LVGL (Unified QSPI HAL) ────────────────────────────────────
    Serial.println(F("[SYS] Khởi tạo AMOLED + LVGL..."));
    hal_display_init();

    // ── Build Dashboard UI ────────────────────────────────────────────────────
    if (hal_display_lock(-1)) {
        ui_dashboard_init();
        hal_display_unlock();
    }
    Serial.println(F("[SYS] Dashboard OK — swipe để chuyển trang.\n"));
    Serial.flush();

    // ── MicroSD Logger & Route Nav ────────────────────────────────────────────
    if (hal_display_lock(-1)) {
        track_logger_init(&g_snap);
        route_nav_init();
        if (g_snap.sys.sd_ok) {
            route_nav_remove_demo();
        }
        hal_display_set_brightness(180);
        ui_dashboard_update(&g_snap);
        hal_display_unlock();
    }
    Serial.flush();

    tLastSensor = millis();
    tLastUiUpd  = millis() - UI_UPDATE_MS;
    tLastPrint  = millis();
}

static void perform_safe_power_off(uint32_t now) {
    Serial.println(F("[PWR] Bat dau quy trinh tat nguon an toan..."));

    if (g_snap.sys.is_logging_active) {
#if defined(BOARD_SD_SHARES_DISPLAY_BUS) && BOARD_SD_SHARES_DISPLAY_BUS
        if (hal_display_lock(-1)) {
            track_logger_toggle(&g_snap, now);
            hal_display_unlock();
        }
#else
        track_logger_toggle(&g_snap, now);
#endif
    }

    team_beacon_stop();
    wifi_sync_stop();
    ble_service_stop();

    if (hal_display_lock(-1)) {
        hal_display_sleep(true);
        hal_display_unlock();
    }

    hal_power_shutdown();
}

static void handle_serial_commands(void) {
    static char cmd_buf[96];
    static size_t cmd_len = 0;

    while (Serial.available() > 0) {
        char c = (char)Serial.read();
        if (c == '\r') continue;
        if (c == '\n') {
            cmd_buf[cmd_len] = '\0';
            cmd_len = 0;
            if (cmd_buf[0] == '\0') continue;

            if (strcmp(cmd_buf, "SD_LS") == 0) {
                Serial.println(F("<<<SD_LS_BEGIN>>>"));
                if (g_snap.sys.sd_ok) {
#if defined(BOARD_SD_SHARES_DISPLAY_BUS) && BOARD_SD_SHARES_DISPLAY_BUS
                    bool locked = hal_display_lock(1000);
#else
                    bool locked = true;
#endif
                    if (locked) {
                        DIR *dir = opendir("/sdcard/logs");
                        if (dir) {
                            struct dirent *ent;
                            while ((ent = readdir(dir)) != NULL) {
                                if (ent->d_name[0] == '.') continue;
                                char full[160];
                                snprintf(full, sizeof(full), "/sdcard/logs/%s", ent->d_name);
                                struct stat st;
                                uint32_t sz = 0, mt = 0;
                                if (stat(full, &st) == 0) {
                                    sz = (uint32_t)st.st_size;
                                    if (st.st_mtime > 0) mt = (uint32_t)st.st_mtime;
                                }
                                Serial.printf("%s|%lu|%lu\n", ent->d_name, (unsigned long)sz, (unsigned long)mt);
                            }
                            closedir(dir);
                        }
#if defined(BOARD_SD_SHARES_DISPLAY_BUS) && BOARD_SD_SHARES_DISPLAY_BUS
                        hal_display_unlock();
#endif
                    }
                }
                Serial.println(F("<<<SD_LS_END>>>"));
                Serial.flush();
            } else if (strncmp(cmd_buf, "SD_GET ", 7) == 0) {
                char fname[64] = {0};
                unsigned long req_off = 0, req_len = 0;
                int parsed = sscanf(cmd_buf + 7, "%63s %lu %lu", fname, &req_off, &req_len);
                if (parsed < 1 || fname[0] == '\0' || strstr(fname, "..") || strchr(fname, '/') || strchr(fname, '\\')) {
                    Serial.println(F("<<<SD_GET_ERR INVALID_NAME>>>"));
                    continue;
                }
                char full[160];
                snprintf(full, sizeof(full), "/sdcard/logs/%s", fname);
                uint32_t file_size = 0;
                bool ok = false;
#if defined(BOARD_SD_SHARES_DISPLAY_BUS) && BOARD_SD_SHARES_DISPLAY_BUS
                if (hal_display_lock(1000)) {
#endif
                    struct stat st;
                    if (stat(full, &st) == 0) {
                        file_size = (uint32_t)st.st_size;
                        ok = true;
                    }
#if defined(BOARD_SD_SHARES_DISPLAY_BUS) && BOARD_SD_SHARES_DISPLAY_BUS
                    hal_display_unlock();
                }
#endif
                if (!ok) {
                    Serial.println(F("<<<SD_GET_ERR NOT_FOUND>>>"));
                    continue;
                }
                uint32_t start_off = (parsed >= 2 && req_off < file_size) ? (uint32_t)req_off : 0;
                uint32_t end_off   = (parsed >= 3 && req_len > 0 && start_off + req_len < file_size)
                                         ? (uint32_t)(start_off + req_len)
                                         : file_size;
                uint32_t send_len  = (start_off < end_off) ? (end_off - start_off) : 0;

                Serial.printf("<<<SD_GET_BEGIN %s %lu %lu>>>\n", fname, (unsigned long)send_len, (unsigned long)file_size);
                delay(5);
                uint32_t offset = start_off;
                uint8_t rbuf[1024];
                while (offset < end_off) {
                    size_t want = (end_off - offset > sizeof(rbuf)) ? sizeof(rbuf) : (end_off - offset);
                    size_t n = 0;
#if defined(BOARD_SD_SHARES_DISPLAY_BUS) && BOARD_SD_SHARES_DISPLAY_BUS
                    if (hal_display_lock(1000)) {
#endif
                        FILE *fp = fopen(full, "rb");
                        if (fp) {
                            if (fseek(fp, (long)offset, SEEK_SET) == 0) {
                                n = fread(rbuf, 1, want, fp);
                            }
                            fclose(fp);
                        }
#if defined(BOARD_SD_SHARES_DISPLAY_BUS) && BOARD_SD_SHARES_DISPLAY_BUS
                        hal_display_unlock();
                    }
#endif
                    if (n == 0) break;
                    size_t pos = 0;
                    while (pos < n) {
                        size_t step = (n - pos > 32) ? 32 : (n - pos);
                        Serial.write(rbuf + pos, step);
                        pos += step;
                        delay(2);
                    }
                    offset += (uint32_t)n;
                }
                delay(10);
                Serial.println(F("\n<<<SD_GET_END>>>"));
                Serial.flush();
            }
        } else if (cmd_len + 1 < sizeof(cmd_buf)) {
            cmd_buf[cmd_len++] = c;
        }
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  loop()
// ═══════════════════════════════════════════════════════════════════════════════
void loop() {
    const uint32_t now = millis();
    static constexpr uint32_t SCREEN_AUTO_OFF_MS     = 15000;  // Tự tắt màn sau 15s không chạm

    static bool     isScreenOn    = true;
    static uint32_t screenOffAtMs = 0;
    static bool     wasTouchDown  = false;
    static uint32_t firstTapMs    = 0;

    auto set_screen_state = [&](bool turn_on, const char *reason) {
        if (isScreenOn == turn_on) return;
        if (hal_display_lock(-1)) {
            isScreenOn = turn_on;
            hal_display_sleep(!turn_on);
            if (turn_on) {
                lv_disp_trig_activity(NULL);
            } else {
                screenOffAtMs = now;
            }
            wasTouchDown = false;
            firstTapMs   = 0;
            hal_display_unlock();
            Serial.printf("[PWR] Man hinh %s (%s)\n", turn_on ? "BAT" : "TAT", reason);
        }
    };

    // ── 0. Xử lý yêu cầu từ giao diện cảm ứng (an toàn ngoài LVGL task) ──────
    if (hal_power_consume_power_off_req()) {
        perform_safe_power_off(now);
    }
    if (hal_power_consume_wifi_toggle_req()) {
        bool was_active = wifi_sync_is_active();
        if (!was_active && ble_service_is_active()) {
            ble_service_stop();
        }
        bool active = wifi_sync_toggle();
        if (hal_display_lock(-1)) {
            if (active) {
                ui_vm_show_wifi_popup(wifi_sync_get_ssid());
            } else if (!was_active) {
                ui_vm_show_wifi_error_popup(ESP.getFreeHeap());
            }
            ui_dashboard_update(&g_snap);
            hal_display_unlock();
        }
    }
    if (hal_power_consume_ble_toggle_req()) {
        if (!ble_service_is_active()) {
            team_beacon_stop();
            if (wifi_sync_is_active()) {
                wifi_sync_stop();
            }
        }
        ble_service_toggle();
        if (hal_display_lock(200)) {
            ui_dashboard_update(&g_snap);
            hal_display_unlock();
        }
    }
    if (hal_power_consume_log_toggle_req()) {
        bool was_logging = g_snap.sys.is_logging_active;
#if defined(BOARD_SD_SHARES_DISPLAY_BUS) && BOARD_SD_SHARES_DISPLAY_BUS
        if (hal_display_lock(-1)) {
            track_logger_toggle(&g_snap, now);
            hal_display_unlock();
        }
#else
        track_logger_toggle(&g_snap, now);
#endif
        float dist_m = 0.0f;
        uint32_t dur_s = 0;
        if (was_logging) {
            track_logger_get_summary(&dist_m, &dur_s, now);
        }
        if (hal_display_lock(-1)) {
            ui_vm_show_log_popup(!was_logging, g_snap.gps.fix_valid, dist_m, dur_s);
            ui_dashboard_update(&g_snap);
            hal_display_unlock();
        }
    }
    if (hal_power_consume_route_picker_req()) {
        RouteListEntry routes[12];
        RouteListEntry logs[12];
        int route_count = 0;
        int log_count = 0;
        if (g_snap.sys.sd_ok) {
#if defined(BOARD_SD_SHARES_DISPLAY_BUS) && BOARD_SD_SHARES_DISPLAY_BUS
            if (hal_display_lock(-1)) {
                route_count = route_nav_list_routes(routes, 12);
                log_count   = route_nav_list_logs(logs, 12);
                hal_display_unlock();
            }
#else
            route_count = route_nav_list_routes(routes, 12);
            log_count   = route_nav_list_logs(logs, 12);
#endif
        }
        if (hal_display_lock(-1)) {
            ui_vm_show_route_picker(routes, route_count, logs, log_count);
            hal_display_unlock();
        }
    }
    {
        char sel_path[128] = {0};
        if (hal_power_consume_route_select_req(sel_path, sizeof(sel_path))) {
#if defined(BOARD_SD_SHARES_DISPLAY_BUS) && BOARD_SD_SHARES_DISPLAY_BUS
            if (hal_display_lock(-1)) {
                if (sel_path[0] == '\0') {
                    route_nav_unload();
                } else {
                    route_nav_load_file(sel_path);
                }
                ui_dashboard_update(&g_snap);
                hal_display_unlock();
            }
#else
            if (sel_path[0] == '\0') {
                route_nav_unload();
            } else {
                route_nav_load_file(sel_path);
            }
            if (hal_display_lock(-1)) {
                ui_dashboard_update(&g_snap);
                hal_display_unlock();
            }
#endif
        }
    }

    // ── 1. Nút cứng BOOT/PWR:
    //    - Bấm (>= 30ms) -> Đảo trạng thái Bật/Tắt màn hình ngay lập tức
    //    - Giữ >= 3000ms -> Tắt nguồn an toàn (Deep Sleep / PMIC Off)
    static uint32_t btn_press_start = 0;
    static bool     btn_toggled = false;
    static bool     btn_poweroff_triggered = false;
    bool btn_down = hal_power_is_button_pressed();

    if (btn_down) {
        if (btn_press_start == 0) {
            btn_press_start = now;
            Serial.println(F("[BTN] BOOT pressed"));
        } else {
            if (!btn_toggled && (now - btn_press_start >= 30)) {
                btn_toggled = true;
                set_screen_state(!isScreenOn, "BOOT BTN");
            }
            if (!btn_poweroff_triggered && (now - btn_press_start >= 3000)) {
                btn_poweroff_triggered = true;
                perform_safe_power_off(now);
            }
        }
    } else {
        btn_press_start = 0;
        btn_toggled = false;
        btn_poweroff_triggered = false;
    }

    // ── 2. Auto Screen-Off sau 15s không chạm (tạm dừng khi bật Wi-Fi Sync) ──
    if (isScreenOn && !wifi_sync_is_active()) {
        static uint32_t last_idle_check = 0;
        if (now - last_idle_check >= 1000) {
            last_idle_check = now;
            if (hal_display_lock(-1)) {
                uint32_t inactive_ms = lv_disp_get_inactive_time(NULL);
                hal_display_unlock();
                if (inactive_ms >= SCREEN_AUTO_OFF_MS) {
                    set_screen_state(false, "Auto 15s timeout");
                }
            }
        }
    }

    // ── 3. Khi màn hình đang tắt: Double-tap màn hình để bật lại ──────────────
    if (!isScreenOn && (now - screenOffAtMs >= 600)) {
        static uint32_t last_touch_wake_check = 0;
        if (now - last_touch_wake_check >= 30) {
            last_touch_wake_check = now;
            if (hal_display_lock(50)) {
                uint16_t tx = 0, ty = 0;
                bool touch_down = hal_touch_read(&tx, &ty);
                hal_display_unlock();

                if (touch_down && !wasTouchDown) {
                    if (firstTapMs != 0 && (now - firstTapMs) >= 60 && (now - firstTapMs) <= 450) {
                        firstTapMs = 0;
                        set_screen_state(true, "Double tap wake");
                    } else {
                        firstTapMs = now;
                    }
                }
                if (firstTapMs != 0 && (now - firstTapMs) > 450) {
                    firstTapMs = 0;
                }
                wasTouchDown = touch_down;
            }
        }
    }

    // ── Đọc Pin (PMIC AXP2101 hoặc ADC, Mỗi 2 giây) ──────────────────────────
    static uint32_t lastBat = 0;
    if (now - lastBat >= 2000) {
        lastBat = now;
        hal_power_read_battery(&g_snap.sys.battery_v, &g_snap.sys.battery_pct);
    }

    // ── 4. Đọc dữ liệu GPS NMEA liên tục ─────────────────────────────────────
    if (hal_sensors_poll_gps()) {
        tLastGps = now;
    }

    // Cảnh báo GPS timeout
    if (now - tLastGps > GPS_TIMEOUT_MS) {
        Serial.println(F("[GPS] ⚠️ Không nhận dữ liệu > 12s!"));
        tLastGps = now;
    }

    // ── 5. Đọc sensor mỗi 200ms (fast) / 1000ms (slow) & cập nhật lộ trình ───
    if (now - tLastSensor >= SENSOR_READ_MS) {
        tLastSensor = now;
        static uint32_t lastSlowRead = 0;
        bool doSlowRead = (now - lastSlowRead >= 1000) || (lastSlowRead == 0);

        if (hal_display_lock(200)) {
            hal_sensors_read_fast(&g_snap);
            if (doSlowRead) {
                lastSlowRead = now;
                hal_sensors_read_slow(now, tBoot, &g_snap);
            }
            if (g_snap.gps.fix_valid) {
                route_nav_update(g_snap.gps.latitude, g_snap.gps.longitude, g_snap.gps.speed_kmh);
            }
            hal_display_unlock();
        }
    }

    // ── 6. Update LVGL UI mỗi 500ms (chỉ khi màn hình đang bật) ──────────────
    if (isScreenOn && (now - tLastUiUpd >= UI_UPDATE_MS)) {
        tLastUiUpd = now;
        if (hal_display_lock(200)) {
            ui_dashboard_update(&g_snap);
            hal_display_unlock();
        }
    }

    // ── 7. Serial debug mỗi 2s ───────────────────────────────────────────────
    if (now - tLastPrint >= SERIAL_PRINT_MS) {
        tLastPrint = now;
        if (printCount++ % I2C_RETRY_EVERY == 0) {
            if (hal_display_lock(200)) {
                hal_sensors_retry_i2c();
                hal_display_unlock();
            }
        }
        printSerial();
    }

    // ── 8. Ghi log thẻ nhớ định kỳ (mỗi 1 giây) ──────────────────────────────
    // Khóa LVGL nếu SD card dùng chung bus SPI2 với màn hình AMOLED
    static uint32_t tLastSdLog = 0;
    if (now - tLastSdLog >= 1000) {
        tLastSdLog = now;
        if (track_logger_is_ok()) {
#if defined(BOARD_SD_SHARES_DISPLAY_BUS) && BOARD_SD_SHARES_DISPLAY_BUS
            if (hal_display_lock(300)) {
                track_logger_log(&g_snap, now);
                hal_display_unlock();
            }
#else
            track_logger_log(&g_snap, now);
#endif
        }
    }

    // ── 9. On-Demand Connectivity (Wi-Fi Sync, NimBLE & Team Beacon Offline) ─
    wifi_sync_loop();
    ble_service_loop();
    team_beacon_loop(&g_snap, now);

    if (team_beacon_consume_sos_wakeup()) {
        set_screen_state(true, "Team SOS");
        if (hal_display_lock(300)) {
            ui_dashboard_show_nav_tile();
            ui_dashboard_update(&g_snap);
            hal_display_unlock();
        }
    }

    // ── 10. Serial SD utility commands (SD_LS / SD_GET <file>) ───────────────
    handle_serial_commands();

    // ── 11. Nhường CPU cho FreeRTOS task khác ────────────────────────────────
    delay(5);
}

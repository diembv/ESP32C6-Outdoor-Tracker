/**
 * @file wifi_sync.cpp
 * @brief On-Demand Wi-Fi AP + Embedded Lite Portal & REST API (192.168.4.1)
 */

#include "connectivity/wifi_sync.h"
#include "boards/board_select.h"
#include "hal/hal_display.h"
#include "core/team_config.h"
#include "core/team_beacon.h"
#include "route_nav.h"
#include "web_portal_gz.h"

#include <Arduino.h>
#include <WiFi.h>
#include <WebServer.h>
#include <DNSServer.h>
#include <Update.h>
#include <esp_ota_ops.h>
#include <dirent.h>
#include <sys/stat.h>
#include <sys/unistd.h>
#include <stdio.h>
#include <string.h>

extern SensorSnapshot g_snap;

static constexpr uint32_t WIFI_IDLE_TIMEOUT_MS = 300000UL; // 5 minutes
static WebServer s_server(80);
static DNSServer s_dns;
static bool      s_routes_registered = false;
static bool      s_active = false;
static uint32_t  s_last_activity_ms = 0;
static char      s_ssid[32] = "OutdoorTracker";

// OTA upload state
static bool        s_ota_ok      = false;
static size_t      s_ota_written = 0;
static const char *s_ota_err     = nullptr;

// ── Conditional SPI2 Display Bus Lock ─────────────────────────────────────────
static inline void sd_bus_lock(void)
{
#if defined(BOARD_SD_SHARES_DISPLAY_BUS) && BOARD_SD_SHARES_DISPLAY_BUS
    hal_display_lock(-1);
#endif
}

static inline void sd_bus_unlock(void)
{
#if defined(BOARD_SD_SHARES_DISPLAY_BUS) && BOARD_SD_SHARES_DISPLAY_BUS
    hal_display_unlock();
#endif
}

static void touch_activity(void)
{
    s_last_activity_ms = millis();
}

static void send_cors_headers(void)
{
    s_server.sendHeader("Access-Control-Allow-Origin", "*");
    s_server.sendHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    s_server.sendHeader("Access-Control-Allow-Headers", "Content-Type, Access-Control-Request-Private-Network");
    s_server.sendHeader("Access-Control-Allow-Private-Network", "true");
}

static void send_json(int code, const char *body)
{
    send_cors_headers();
    s_server.send(code, "application/json", body);
}

static void send_json_str(int code, const String &body)
{
    send_cors_headers();
    s_server.send(code, "application/json", body);
}

static bool is_safe_filename(const String &name)
{
    if (name.length() == 0 || name.length() > 64) return false;
    if (name.indexOf("..") >= 0 || name.indexOf('/') >= 0 || name.indexOf('\\') >= 0) return false;
    return true;
}

// ── HTTP Handlers ─────────────────────────────────────────────────────────────

static void handle_root(void)
{
    touch_activity();
    send_cors_headers();
    s_server.sendHeader("Content-Encoding", "gzip");
    s_server.sendHeader("Cache-Control", "no-cache");
    s_server.send_P(200, "text/html", (const char *)WEB_PORTAL_GZ, WEB_PORTAL_GZ_LEN);
}

static void handle_status(void)
{
    touch_activity();
    const RouteNavStatus *nav = route_nav_get_status();
    const esp_partition_t *running = esp_ota_get_running_partition();
    const char *part_label = running ? running->label : "app0";

    char json[640];
    snprintf(json, sizeof(json),
             "{\"board\":\"%s\",\"fw_build\":\"%s %s\",\"ota_part\":\"%s\","
             "\"bat_v\":%.2f,\"bat_pct\":%d,"
             "\"gps_fix\":%s,\"sats\":%lu,\"lat\":%.6f,\"lon\":%.6f,"
             "\"speed_kmh\":%.1f,\"course_deg\":%.1f,"
             "\"baro_alt\":%.1f,\"sd_ok\":%s,\"sd_free_mb\":%lu,"
             "\"route_name\":\"%s\",\"logging\":%s,\"sos\":%s,\"free_heap\":%u}",
             BOARD_NAME,
             __DATE__, __TIME__,
             part_label,
             g_snap.sys.battery_v,
             (int)g_snap.sys.battery_pct,
             g_snap.gps.fix_valid ? "true" : "false",
             (unsigned long)g_snap.gps.satellites,
             g_snap.gps.latitude,
             g_snap.gps.longitude,
             g_snap.gps.speed_kmh,
             g_snap.gps.course_deg,
             g_snap.baro.valid ? g_snap.baro.altitude_m : g_snap.gps.altitude_m,
             (g_snap.sys.sd_present && g_snap.sys.sd_ok) ? "true" : "false",
             (unsigned long)g_snap.sys.sd_free_mb,
             (nav && nav->is_active) ? nav->route_name : "",
             g_snap.sys.is_logging_active ? "true" : "false",
             g_snap.sys.sos_active ? "true" : "false",
             (unsigned)ESP.getFreeHeap());
    send_json(200, json);
}

static void handle_list_dir(const char *dir_path, const char *ext)
{
    touch_activity();
    String json = "{\"files\":[";
    bool first = true;

    sd_bus_lock();
    DIR *dir = opendir(dir_path);
    if (dir) {
        struct dirent *ent;
        size_t ext_len = strlen(ext);
        while ((ent = readdir(dir)) != NULL) {
            if (ent->d_name[0] == '.' || ent->d_name[0] == '_') continue;
            size_t nlen = strlen(ent->d_name);
            if (nlen > ext_len && strcasecmp(ent->d_name + nlen - ext_len, ext) == 0) {
                char full[128];
                snprintf(full, sizeof(full), "%s/%s", dir_path, ent->d_name);
                struct stat st;
                uint32_t sz = 0;
                uint32_t mtime = 0;
                if (stat(full, &st) == 0) {
                    sz = (uint32_t)st.st_size;
                    if (st.st_mtime > 0) mtime = (uint32_t)st.st_mtime;
                }
                if (!first) json += ",";
                json += "{\"name\":\"";
                json += ent->d_name;
                json += "\",\"size\":";
                json += String(sz);
                json += ",\"mtime\":";
                json += String(mtime);
                json += "}";
                first = false;
            }
        }
        closedir(dir);
    }
    sd_bus_unlock();

    json += "]}";
    send_json_str(200, json);
}

static void handle_logs_list(void)
{
    handle_list_dir("/sdcard/logs", ".csv");
}

static void handle_logs_download(void)
{
    touch_activity();
    send_cors_headers();
    String name = s_server.arg("name");
    if (!is_safe_filename(name)) {
        s_server.send(400, "text/plain", "Invalid filename");
        return;
    }

    char path[128];
    snprintf(path, sizeof(path), "/sdcard/logs/%s", name.c_str());

    sd_bus_lock();
    struct stat st;
    if (stat(path, &st) != 0) {
        sd_bus_unlock();
        s_server.send(404, "text/plain", "Not found");
        return;
    }
    FILE *f = fopen(path, "rb");
    sd_bus_unlock();

    if (!f) {
        s_server.send(500, "text/plain", "Open failed");
        return;
    }

    s_server.setContentLength((size_t)st.st_size);
    s_server.send(200, "text/csv", "");

    uint8_t buf[1024];
    WiFiClient client = s_server.client();
    while (client.connected()) {
        sd_bus_lock();
        size_t n = fread(buf, 1, sizeof(buf), f);
        sd_bus_unlock();
        if (n == 0) break;
        client.write(buf, n);
        touch_activity();
        delay(1);
    }

    sd_bus_lock();
    fclose(f);
    sd_bus_unlock();
}

static void handle_logs_delete(void)
{
    touch_activity();
    String name = s_server.arg("name");
    if (!is_safe_filename(name)) {
        send_json(400, "{\"ok\":false}");
        return;
    }
    char path[128];
    snprintf(path, sizeof(path), "/sdcard/logs/%s", name.c_str());

    sd_bus_lock();
    int rc = unlink(path);
    sd_bus_unlock();

    send_json(rc == 0 ? 200 : 404, rc == 0 ? "{\"ok\":true}" : "{\"ok\":false}");
}

static void handle_routes_list(void)
{
    handle_list_dir("/sdcard/routes", ".bin");
}

static void handle_routes_upload(void)
{
    touch_activity();
    String name = s_server.arg("name");
    if (name.length() == 0) name = "active.bin";
    if (!is_safe_filename(name)) {
        send_json(400, "{\"ok\":false,\"err\":\"bad_name\"}");
        return;
    }

    if (!s_server.hasArg("plain")) {
        send_json(400, "{\"ok\":false,\"err\":\"empty_body\"}");
        return;
    }

    const String &body = s_server.arg("plain");
    if (body.length() < sizeof(RouteHeader) || memcmp(body.c_str(), ROUTE_HEADER_MAGIC, 4) != 0) {
        send_json(400, "{\"ok\":false,\"err\":\"invalid_rout\"}");
        return;
    }

    char path[128];
    snprintf(path, sizeof(path), "/sdcard/routes/%s", name.c_str());

    sd_bus_lock();
    mkdir("/sdcard/routes", 0777);
    FILE *f = fopen(path, "wb");
    bool ok = false;
    if (f) {
        size_t written = fwrite(body.c_str(), 1, body.length(), f);
        fflush(f);
        fclose(f);
        ok = (written == body.length());
    }
    if (ok) {
        route_nav_load_file(path);
    }
    sd_bus_unlock();

    if (ok) {
        send_json(200, "{\"ok\":true}");
    } else {
        send_json(500, "{\"ok\":false,\"err\":\"write_fail\"}");
    }
}

static void handle_routes_activate(void)
{
    touch_activity();
    String name = s_server.arg("name");
    if (!is_safe_filename(name)) {
        send_json(400, "{\"ok\":false}");
        return;
    }
    char path[128];
    snprintf(path, sizeof(path), "/sdcard/routes/%s", name.c_str());
    sd_bus_lock();
    bool ok = route_nav_load_file(path);
    sd_bus_unlock();
    send_json(ok ? 200 : 404, ok ? "{\"ok\":true}" : "{\"ok\":false}");
}

static void handle_routes_delete(void)
{
    touch_activity();
    String name = s_server.arg("name");
    if (!is_safe_filename(name)) {
        send_json(400, "{\"ok\":false}");
        return;
    }
    char path[128];
    snprintf(path, sizeof(path), "/sdcard/routes/%s", name.c_str());

    sd_bus_lock();
    route_nav_unload();
    int rc = unlink(path);
    if (rc == 0) {
        route_nav_autoload();
    }
    sd_bus_unlock();

    send_json(rc == 0 ? 200 : 404, rc == 0 ? "{\"ok\":true}" : "{\"ok\":false}");
}

static void handle_team_get(void)
{
    touch_activity();
    const TeamConfig *cfg = team_config_get();
    char json[192];
    snprintf(json, sizeof(json),
             "{\"enabled\":%s,\"team_id\":%u,\"node_id\":%u,\"callsign\":\"%s\",\"alert_dist_m\":%u}",
             cfg->enabled ? "true" : "false",
             (unsigned)cfg->team_id,
             (unsigned)cfg->node_id,
             cfg->callsign,
             (unsigned)cfg->alert_dist_m);
    send_json(200, json);
}

static void handle_team_post(void)
{
    touch_activity();
    if (!s_server.hasArg("plain")) {
        send_json(400, "{\"ok\":false}");
        return;
    }
    const String &body = s_server.arg("plain");
    TeamConfig cfg = *team_config_get();

    // Lightweight zero-dependency JSON field extraction
    if (body.indexOf("\"enabled\":true") >= 0) cfg.enabled = true;
    else if (body.indexOf("\"enabled\":false") >= 0) cfg.enabled = false;

    int idx;
    if ((idx = body.indexOf("\"team_id\":")) >= 0) {
        cfg.team_id = (uint16_t)atoi(body.c_str() + idx + 10);
    }
    if ((idx = body.indexOf("\"node_id\":")) >= 0) {
        cfg.node_id = (uint8_t)atoi(body.c_str() + idx + 10);
    }
    if ((idx = body.indexOf("\"alert_dist_m\":")) >= 0) {
        cfg.alert_dist_m = (uint16_t)atoi(body.c_str() + idx + 15);
    }
    if ((idx = body.indexOf("\"callsign\":\"")) >= 0) {
        const char *p = body.c_str() + idx + 12;
        int i = 0;
        while (i < 6 && p[i] && p[i] != '"') {
            cfg.callsign[i] = p[i];
            i++;
        }
        cfg.callsign[i] = '\0';
    }

    team_config_set(&cfg);
    send_json(200, "{\"ok\":true}");
}

static void handle_team_peers(void)
{
    touch_activity();
    uint8_t max_peers = 0;
    const TeamPeerNode *peers = team_beacon_get_peers(&max_peers);
    uint32_t now_ms = millis();

    String json = "{\"peers\":[";
    bool first = true;
    for (uint8_t i = 0; i < max_peers; i++) {
        const TeamPeerNode *p = &peers[i];
        if (!p->valid) continue;
        if (!first) json += ",";
        char item[224];
        snprintf(item, sizeof(item),
                 "{\"node_id\":%u,\"callsign\":\"%s\",\"lat\":%.6f,\"lon\":%.6f,"
                 "\"alt_m\":%d,\"delta_alt_m\":%d,\"dist_m\":%.1f,\"bearing\":%.0f,"
                 "\"bat_pct\":%u,\"rssi\":%d,\"hops\":%u,\"age_s\":%lu,"
                 "\"sos\":%s,\"stale\":%s,\"lost\":%s}",
                 (unsigned)p->node_id, p->callsign, p->lat, p->lon,
                 (int)p->alt_m, (int)p->delta_alt_m, p->dist_m, p->bearing_deg,
                 (unsigned)p->bat_pct, (int)p->rssi, (unsigned)p->hop_count,
                 (unsigned long)((now_ms - p->last_seen_ms) / 1000UL),
                 (p->flags & TEAM_FLAG_SOS) ? "true" : "false",
                 p->stale ? "true" : "false",
                 p->lost ? "true" : "false");
        json += item;
        first = false;
    }
    json += "]}";
    send_json_str(200, json);
}

static void handle_ota_upload(void)
{
    touch_activity();
    HTTPUpload &upload = s_server.upload();

    if (upload.status == UPLOAD_FILE_START) {
        s_ota_ok      = false;
        s_ota_written = 0;
        s_ota_err     = nullptr;
        Serial.printf("[OTA] Start firmware upload: %s\n", upload.filename.c_str());
        if (!Update.begin(UPDATE_SIZE_UNKNOWN, U_FLASH)) {
            s_ota_err = "ota_begin_failed";
            Update.printError(Serial);
        }
    } else if (upload.status == UPLOAD_FILE_WRITE) {
        if (s_ota_err) return;
        if (s_ota_written == 0 && upload.currentSize > 0) {
            // Verify ESP32 application image magic byte (0xE9) to block accidental GPX/ROUT .bin uploads
            if (upload.buf[0] != 0xE9) {
                s_ota_err = "invalid_esp32_magic";
                Update.abort();
                Serial.println(F("[OTA] Rejected: missing 0xE9 ESP32 image magic byte"));
                return;
            }
        }
        size_t w = Update.write(upload.buf, upload.currentSize);
        if (w != upload.currentSize) {
            s_ota_err = "flash_write_failed";
            Update.printError(Serial);
            Update.abort();
            return;
        }
        s_ota_written += w;
    } else if (upload.status == UPLOAD_FILE_END) {
        if (!s_ota_err) {
            if (Update.end(true)) {
                s_ota_ok = true;
                Serial.printf("[OTA] Success: %u bytes written. Rebooting...\n", (unsigned)s_ota_written);
            } else {
                s_ota_err = "ota_verify_failed";
                Update.printError(Serial);
            }
        }
    } else if (upload.status == UPLOAD_FILE_ABORTED) {
        s_ota_err = "upload_aborted";
        Update.abort();
        Serial.println(F("[OTA] Upload aborted"));
    }
}

static void handle_ota_finish(void)
{
    touch_activity();
    if (s_ota_ok) {
        char resp[96];
        snprintf(resp, sizeof(resp), "{\"ok\":true,\"bytes\":%u}", (unsigned)s_ota_written);
        send_json(200, resp);
        s_server.client().flush();
        delay(450);
        ESP.restart();
    } else {
        char resp[128];
        snprintf(resp, sizeof(resp), "{\"ok\":false,\"err\":\"%s\"}",
                 s_ota_err ? s_ota_err : "ota_failed");
        send_json(400, resp);
    }
}

// ── Public API ────────────────────────────────────────────────────────────────

bool wifi_sync_start(void)
{
    if (s_active) return true;

    // Release ESP-NOW STA radio cleanly before starting Wi-Fi SoftAP
    team_beacon_stop();

    Serial.printf("[WIFI] Starting Sync AP... free heap=%u B\n", (unsigned)ESP.getFreeHeap());
    uint8_t mac[6] = {0};
    WiFi.persistent(false);
    WiFi.mode(WIFI_AP);
    WiFi.softAPmacAddress(mac);
    snprintf(s_ssid, sizeof(s_ssid), "OutdoorTracker-%02X%02X", mac[4], mac[5]);

    if (!WiFi.softAP(s_ssid)) {
        Serial.printf("[WIFI] softAP start failed (free heap=%u B)\n", (unsigned)ESP.getFreeHeap());
        WiFi.mode(WIFI_OFF);
        return false;
    }
    delay(100);
    WiFi.setSleep(false);

    if (!s_routes_registered) {
        s_server.on("/", HTTP_GET, handle_root);
        s_server.on("/api/status", HTTP_GET, handle_status);
        s_server.on("/api/logs", HTTP_GET, handle_logs_list);
        s_server.on("/api/logs/download", HTTP_GET, handle_logs_download);
        s_server.on("/api/logs", HTTP_DELETE, handle_logs_delete);
        s_server.on("/api/routes", HTTP_GET, handle_routes_list);
        s_server.on("/api/routes", HTTP_DELETE, handle_routes_delete);
        s_server.on("/api/routes/upload", HTTP_POST, handle_routes_upload);
        s_server.on("/api/routes/activate", HTTP_POST, handle_routes_activate);
        s_server.on("/api/team", HTTP_GET, handle_team_get);
        s_server.on("/api/team", HTTP_POST, handle_team_post);
        s_server.on("/api/team/peers", HTTP_GET, handle_team_peers);
        s_server.on("/api/peers", HTTP_GET, handle_team_peers);
        s_server.on("/api/ota", HTTP_POST, handle_ota_finish, handle_ota_upload);
        s_server.onNotFound([]() {
            touch_activity();
            if (s_server.method() == HTTP_OPTIONS) {
                send_cors_headers();
                s_server.send(204, "text/plain", "");
                return;
            }
            s_server.sendHeader("Location", "http://192.168.4.1/", true);
            s_server.send(302, "text/plain", "");
        });
        s_routes_registered = true;
    }

    s_dns.start(53, "*", WiFi.softAPIP());
    s_server.begin();
    s_active = true;
    g_snap.sys.wifi_sync_active = true;
    touch_activity();

    Serial.printf("[WIFI] Sync AP started: SSID=%s IP=%s\n",
                  s_ssid, WiFi.softAPIP().toString().c_str());
    return true;
}

void wifi_sync_stop(void)
{
    if (!s_active) return;
    s_dns.stop();
    s_server.stop();
    WiFi.softAPdisconnect(true);
    WiFi.mode(WIFI_OFF);
    s_active = false;
    g_snap.sys.wifi_sync_active = false;
    Serial.println(F("[WIFI] Sync AP stopped"));
}

bool wifi_sync_toggle(void)
{
    if (s_active) {
        wifi_sync_stop();
        return false;
    }
    return wifi_sync_start();
}

bool wifi_sync_is_active(void)
{
    return s_active;
}

const char *wifi_sync_get_ssid(void)
{
    return s_ssid;
}

void wifi_sync_loop(void)
{
    if (!s_active) return;
    s_dns.processNextRequest();
    s_server.handleClient();
    if ((millis() - s_last_activity_ms) >= WIFI_IDLE_TIMEOUT_MS) {
        Serial.println(F("[WIFI] Idle 5-min timeout -> auto-stopping AP"));
        wifi_sync_stop();
    }
}

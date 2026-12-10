/**
 * @file serial_sync.cpp
 * @brief Lightweight USB Serial file-transfer protocol for MicroSD (/sdcard/...).
 */

#include "connectivity/serial_sync.h"
#include "boards/board_select.h"
#include "hal/hal_display.h"
#include "hal/hal_storage.h"

#include <Arduino.h>
#include <dirent.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#include "mbedtls/base64.h"

static bool     s_active    = false;
static char     s_cmd_buf[800];
static size_t   s_cmd_len   = 0;

// PUT upload state
static bool     s_put_mode      = false;
static FILE    *s_put_fp        = NULL;
static char     s_put_path[128] = {0};
static char     s_put_tmp[136]  = {0};
static uint32_t s_put_expected_sz  = 0;
static uint32_t s_put_expected_crc = 0;
static uint32_t s_put_received_sz  = 0;
static uint32_t s_put_crc          = 0xFFFFFFFFUL;
static uint32_t s_put_last_rx_ms   = 0;

static void sd_lock(void) {
#if defined(BOARD_SD_SHARES_DISPLAY_BUS) && BOARD_SD_SHARES_DISPLAY_BUS
    hal_display_lock(300);
#endif
}

static void sd_unlock(void) {
#if defined(BOARD_SD_SHARES_DISPLAY_BUS) && BOARD_SD_SHARES_DISPLAY_BUS
    hal_display_unlock();
#endif
}

static uint32_t crc32_update(uint32_t crc, const uint8_t *data, size_t len) {
    for (size_t i = 0; i < len; i++) {
        crc ^= data[i];
        for (int b = 0; b < 8; b++) {
            crc = (crc >> 1) ^ (0xEDB88320UL & (uint32_t)(-(int32_t)(crc & 1U)));
        }
    }
    return crc;
}

static bool is_valid_sd_path(const char *path) {
    if (!path) return false;
    if (strncmp(path, "/sdcard/", 8) != 0 && strcmp(path, "/sdcard") != 0) return false;
    if (strstr(path, "..") != NULL) return false;
    return strlen(path) < 120;
}

static void abort_put(const char *err_msg) {
    if (s_put_fp) {
        sd_lock();
        fclose(s_put_fp);
        if (s_put_tmp[0]) unlink(s_put_tmp);
        sd_unlock();
        s_put_fp = NULL;
    }
    s_put_mode = false;
    s_active   = false;
    if (err_msg) {
        Serial.printf("@ERR %s\n", err_msg);
        Serial.flush();
    }
}

static void handle_ls(const char *arg) {
    const char *dir_path = (arg && arg[0]) ? arg : "/sdcard/logs";
    if (!hal_storage_is_ready()) {
        Serial.println(F("@ERR SD_NOT_READY"));
        return;
    }
    if (!is_valid_sd_path(dir_path)) {
        Serial.println(F("@ERR INVALID_PATH"));
        return;
    }

    s_active = true;
    Serial.printf("@LS_BEGIN %s\n", dir_path);

    sd_lock();
    DIR *dir = opendir(dir_path);
    if (dir) {
        struct dirent *ent;
        char full[160];
        while ((ent = readdir(dir)) != NULL) {
            if (ent->d_name[0] == '.') continue;
            snprintf(full, sizeof(full), "%s/%s", dir_path, ent->d_name);
            struct stat st;
            uint32_t sz    = 0;
            uint32_t mtime = 0;
            if (stat(full, &st) == 0) {
                if (S_ISDIR(st.st_mode)) continue;
                sz = (uint32_t)st.st_size;
                if (st.st_mtime > 0) mtime = (uint32_t)st.st_mtime;
            }
            Serial.printf("@FILE %s %lu %lu\n", ent->d_name, (unsigned long)sz, (unsigned long)mtime);
        }
        closedir(dir);
    }
    sd_unlock();

    Serial.println(F("@LS_END"));
    Serial.flush();
    s_active = false;
}

static void handle_get(const char *path) {
    if (!hal_storage_is_ready()) {
        Serial.println(F("@ERR SD_NOT_READY"));
        return;
    }
    if (!is_valid_sd_path(path)) {
        Serial.println(F("@ERR INVALID_PATH"));
        return;
    }

    s_active = true;
    sd_lock();
    struct stat st;
    if (stat(path, &st) != 0 || S_ISDIR(st.st_mode)) {
        sd_unlock();
        Serial.println(F("@ERR NOT_FOUND"));
        s_active = false;
        return;
    }

    FILE *fp = fopen(path, "rb");
    if (!fp) {
        sd_unlock();
        Serial.println(F("@ERR OPEN_FAILED"));
        s_active = false;
        return;
    }

    uint32_t total_sz = (uint32_t)st.st_size;
    uint8_t  raw[128];
    uint32_t crc = 0xFFFFFFFFUL;
    size_t   n;
    while ((n = fread(raw, 1, sizeof(raw), fp)) > 0) {
        crc = crc32_update(crc, raw, n);
    }
    crc ^= 0xFFFFFFFFUL;
    rewind(fp);
    sd_unlock();

    Serial.setTxTimeoutMs(50);
    Serial.printf("@GET_BEGIN %lu %08lX\n", (unsigned long)total_sz, (unsigned long)crc);
    Serial.flush();

    char b64[200];
    while (true) {
        sd_lock();
        n = fread(raw, 1, sizeof(raw), fp);
        sd_unlock();
        if (n == 0) break;

        size_t olen = 0;
        if (mbedtls_base64_encode((unsigned char *)b64, sizeof(b64) - 1, &olen, raw, n) == 0) {
            b64[olen] = '\0';
            Serial.print(F("@DATA "));
            Serial.println(b64);
        }
    }
    Serial.flush();

    sd_lock();
    fclose(fp);
    sd_unlock();

    Serial.println(F("@GET_END"));
    Serial.flush();
    Serial.setTxTimeoutMs(0);
    s_active = false;
}

static void handle_put_start(const char *args) {
    if (!hal_storage_is_ready()) {
        Serial.println(F("@ERR SD_NOT_READY"));
        return;
    }
    char path[128] = {0};
    unsigned long sz  = 0;
    unsigned long crc = 0;
    if (sscanf(args, "%127s %lu %lx", path, &sz, &crc) != 3 || !is_valid_sd_path(path)) {
        Serial.println(F("@ERR BAD_ARGS"));
        return;
    }

    snprintf(s_put_path, sizeof(s_put_path), "%s", path);
    snprintf(s_put_tmp, sizeof(s_put_tmp), "%s.tmp", path);

    sd_lock();
    s_put_fp = fopen(s_put_tmp, "wb");
    sd_unlock();
    if (!s_put_fp) {
        Serial.println(F("@ERR OPEN_FAILED"));
        return;
    }

    s_put_mode         = true;
    s_active           = true;
    s_put_expected_sz  = (uint32_t)sz;
    s_put_expected_crc = (uint32_t)crc;
    s_put_received_sz  = 0;
    s_put_crc          = 0xFFFFFFFFUL;
    s_put_last_rx_ms   = millis();

    Serial.println(F("@PUT_READY"));
    Serial.flush();
}

static void handle_put_line(const char *line) {
    s_put_last_rx_ms = millis();
    if (strncmp(line, "@DATA ", 6) == 0) {
        const char *b64 = line + 6;
        uint8_t raw[540];
        size_t olen = 0;
        if (mbedtls_base64_decode(raw, sizeof(raw), &olen, (const unsigned char *)b64, strlen(b64)) != 0) {
            abort_put("B64_DECODE");
            return;
        }
        sd_lock();
        size_t w = fwrite(raw, 1, olen, s_put_fp);
        sd_unlock();
        if (w != olen) {
            abort_put("WRITE_FAILED");
            return;
        }
        s_put_received_sz += (uint32_t)olen;
        s_put_crc = crc32_update(s_put_crc, raw, olen);
        Serial.println(F("@ACK"));
        Serial.flush();
    } else if (strcmp(line, "@PUT_DONE") == 0) {
        uint32_t final_crc = s_put_crc ^ 0xFFFFFFFFUL;
        sd_lock();
        fflush(s_put_fp);
        fclose(s_put_fp);
        s_put_fp = NULL;
        bool ok = (s_put_received_sz == s_put_expected_sz) && (final_crc == s_put_expected_crc);
        if (ok) {
            unlink(s_put_path);
            ok = (rename(s_put_tmp, s_put_path) == 0);
        } else {
            unlink(s_put_tmp);
        }
        sd_unlock();

        s_put_mode = false;
        s_active   = false;
        if (ok) {
            Serial.printf("@OK %lu\n", (unsigned long)s_put_received_sz);
        } else {
            Serial.printf("@ERR VERIFY_FAILED %lu/%lu %08lX/%08lX\n",
                          (unsigned long)s_put_received_sz, (unsigned long)s_put_expected_sz,
                          (unsigned long)final_crc, (unsigned long)s_put_expected_crc);
        }
        Serial.flush();
    } else if (strcmp(line, "@PUT_ABORT") == 0) {
        abort_put("ABORTED");
    }
}

static void handle_del(const char *path) {
    if (!hal_storage_is_ready()) {
        Serial.println(F("@ERR SD_NOT_READY"));
        return;
    }
    if (!is_valid_sd_path(path)) {
        Serial.println(F("@ERR INVALID_PATH"));
        return;
    }
    sd_lock();
    int rc = unlink(path);
    sd_unlock();
    if (rc == 0) {
        Serial.println(F("@OK"));
    } else {
        Serial.println(F("@ERR DELETE_FAILED"));
    }
    Serial.flush();
}

static void process_line(char *line) {
    size_t len = strlen(line);
    while (len > 0 && (line[len - 1] == '\r' || line[len - 1] == '\n' || line[len - 1] == ' ')) {
        line[--len] = '\0';
    }
    if (len == 0) return;

    if (s_put_mode) {
        Serial.setTxTimeoutMs(50);
        handle_put_line(line);
        Serial.setTxTimeoutMs(0);
        return;
    }

    if (strcmp(line, "AT+PING") == 0) {
        Serial.setTxTimeoutMs(50);
        Serial.printf("@PONG %s\n", BOARD_NAME);
        Serial.flush();
        Serial.setTxTimeoutMs(0);
    } else if (strcmp(line, "AT+LS") == 0) {
        Serial.setTxTimeoutMs(50);
        handle_ls("/sdcard/logs");
        Serial.setTxTimeoutMs(0);
    } else if (strncmp(line, "AT+LS ", 6) == 0) {
        Serial.setTxTimeoutMs(50);
        handle_ls(line + 6);
        Serial.setTxTimeoutMs(0);
    } else if (strncmp(line, "AT+GET ", 7) == 0) {
        handle_get(line + 7);
    } else if (strncmp(line, "AT+PUT ", 7) == 0) {
        Serial.setTxTimeoutMs(50);
        handle_put_start(line + 7);
        Serial.setTxTimeoutMs(0);
    } else if (strncmp(line, "AT+DEL ", 7) == 0) {
        Serial.setTxTimeoutMs(50);
        handle_del(line + 7);
        Serial.setTxTimeoutMs(0);
    }
}

void serial_sync_loop(void) {
    if (s_put_mode && (millis() - s_put_last_rx_ms > 5000)) {
        abort_put("TIMEOUT");
    }

    while (Serial.available()) {
        int c = Serial.read();
        if (c < 0) break;
        if (c == '\n') {
            s_cmd_buf[s_cmd_len] = '\0';
            process_line(s_cmd_buf);
            s_cmd_len = 0;
        } else if (c != '\r') {
            if (s_cmd_len < sizeof(s_cmd_buf) - 1) {
                s_cmd_buf[s_cmd_len++] = (char)c;
            } else {
                s_cmd_len = 0;
            }
        }
    }
}

bool serial_sync_is_active(void) {
    return s_active;
}

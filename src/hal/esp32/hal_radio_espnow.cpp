/**
 * @file hal_radio_espnow.cpp
 * @brief Tier-1 Team Beacon radio backend using ESP-NOW 2.4GHz Long-Range (LR) broadcast.
 */

#include "hal/hal_radio.h"

#include <Arduino.h>
#include <WiFi.h>
#include <esp_now.h>
#include <esp_wifi.h>
#include <esp_idf_version.h>
#include <string.h>

static constexpr uint8_t ESPNOW_CHANNEL = 1;
static const uint8_t BROADCAST_MAC[6]   = {0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF};

static hal_radio_rx_cb_t s_rx_cb  = nullptr;
static bool              s_active = false;

#if ESP_IDF_VERSION >= ESP_IDF_VERSION_VAL(5, 0, 0)
static void on_espnow_recv(const esp_now_recv_info_t *info, const uint8_t *data, int len)
{
    if (!s_rx_cb || !data || len <= 0) return;
    int8_t rssi = (info && info->rx_ctrl) ? (int8_t)info->rx_ctrl->rssi : -127;
    s_rx_cb(data, (size_t)len, rssi);
}
#else
static void on_espnow_recv(const uint8_t *mac_addr, const uint8_t *data, int len)
{
    (void)mac_addr;
    if (!s_rx_cb || !data || len <= 0) return;
    s_rx_cb(data, (size_t)len, -90);
}
#endif

bool hal_radio_init(hal_radio_rx_cb_t rx_cb)
{
    if (s_active) {
        s_rx_cb = rx_cb;
        return true;
    }

    s_rx_cb = rx_cb;

    WiFi.persistent(false);
    WiFi.mode(WIFI_STA);
    WiFi.disconnect(false, true);

    // Enable Long-Range (LR) alongside 11b/g/n for extended outdoor range
    esp_err_t proto_err = esp_wifi_set_protocol(
        WIFI_IF_STA,
        WIFI_PROTOCOL_11B | WIFI_PROTOCOL_11G | WIFI_PROTOCOL_11N | WIFI_PROTOCOL_LR
    );
    if (proto_err != ESP_OK) {
        // Fallback if LR is unsupported on a specific target configuration
        esp_wifi_set_protocol(WIFI_IF_STA, WIFI_PROTOCOL_11B | WIFI_PROTOCOL_11G | WIFI_PROTOCOL_11N);
    }

    esp_wifi_set_channel(ESPNOW_CHANNEL, WIFI_SECOND_CHAN_NONE);
    esp_wifi_set_ps(WIFI_PS_MIN_MODEM); // Modem sleep between bursts to save battery

    if (esp_now_init() != ESP_OK) {
        Serial.println(F("[RADIO] esp_now_init failed"));
        WiFi.mode(WIFI_OFF);
        return false;
    }

    esp_now_register_recv_cb(on_espnow_recv);

    esp_now_peer_info_t peer = {};
    memcpy(peer.peer_addr, BROADCAST_MAC, 6);
    peer.channel = 0; // Use current STA channel
    peer.ifidx   = WIFI_IF_STA;
    peer.encrypt = false;

    if (!esp_now_is_peer_exist(BROADCAST_MAC)) {
        if (esp_now_add_peer(&peer) != ESP_OK) {
            Serial.println(F("[RADIO] Failed to add ESP-NOW broadcast peer"));
            esp_now_deinit();
            WiFi.mode(WIFI_OFF);
            return false;
        }
    }

    s_active = true;
    Serial.printf("[RADIO] ESP-NOW LR started (ch=%u, heap=%u B)\n",
                  (unsigned)ESPNOW_CHANNEL, (unsigned)ESP.getFreeHeap());
    return true;
}

void hal_radio_deinit(void)
{
    if (!s_active) return;

    esp_now_unregister_recv_cb();
    esp_now_deinit();
    WiFi.mode(WIFI_OFF);

    s_active = false;
    s_rx_cb  = nullptr;
    Serial.println(F("[RADIO] ESP-NOW stopped"));
}

bool hal_radio_is_active(void)
{
    return s_active;
}

bool hal_radio_broadcast(const uint8_t *data, size_t len)
{
    if (!s_active || !data || len == 0 || len > 250) return false;
    esp_err_t rc = esp_now_send(BROADCAST_MAC, data, len);
    return (rc == ESP_OK);
}

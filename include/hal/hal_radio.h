/**
 * @file hal_radio.h
 * @brief Hardware-abstracted broadcast radio HAL for Team Beacon Offline
 *        (Tier 1: ESP-NOW 2.4GHz LR; Tier 2: LoRa SX1262 drop-in).
 */

#pragma once

#include <stdint.h>
#include <stddef.h>
#include <stdbool.h>

#ifdef __cplusplus
extern "C" {
#endif

/**
 * @brief Callback invoked when a raw radio packet is received.
 * @note  May be called from a radio/Wi-Fi background task; keep it short and thread-safe.
 */
typedef void (*hal_radio_rx_cb_t)(const uint8_t *data, size_t len, int8_t rssi);

/**
 * @brief Initialize radio transport in connectionless broadcast mode.
 * @param rx_cb Callback for incoming packets.
 * @return true on success.
 */
bool hal_radio_init(hal_radio_rx_cb_t rx_cb);

/**
 * @brief Deinitialize radio transport and release Wi-Fi/RF resources.
 */
void hal_radio_deinit(void);

/**
 * @brief Returns true if the radio transport is currently active.
 */
bool hal_radio_is_active(void);

/**
 * @brief Broadcast a raw binary payload to all nearby peers.
 * @param data Pointer to payload bytes.
 * @param len  Length in bytes (<= 250 for ESP-NOW).
 * @return true if queued for transmission successfully.
 */
bool hal_radio_broadcast(const uint8_t *data, size_t len);

#ifdef __cplusplus
}
#endif

/**
 * @file serial_sync.h
 * @brief Lightweight line+Base64+CRC32 file transfer over USB Serial (AT+LS/GET/PUT/DEL).
 */

#pragma once

#include <stdbool.h>

#ifdef __cplusplus
extern "C" {
#endif

/**
 * @brief Poll Serial for AT+ file-transfer commands and process non-blocking/chunked I/O.
 */
void serial_sync_loop(void);

/**
 * @brief Returns true while a Serial file transfer is actively in progress
 *        (used to pause periodic debug telemetry printing).
 */
bool serial_sync_is_active(void);

#ifdef __cplusplus
}
#endif

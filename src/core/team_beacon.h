/**
 * @file team_beacon.h
 * @brief Milestone 9 — Team Beacon Offline engine:
 *        28-byte packed RF packets, 1-hop smart relay, static 8-peer table,
 *        separation/stationary/SOS safety alerts.
 */

#pragma once

#include <stdint.h>
#include <stdbool.h>
#include <stddef.h>
#include "app_types.h"

#ifdef __cplusplus
extern "C" {
#endif

#define TEAM_BEACON_MAX_PEERS      8
#define TEAM_BEACON_MAGIC          0x5442U  // "TB"

// Packet flag bits
#define TEAM_FLAG_SOS              (1U << 0)
#define TEAM_FLAG_LOW_BAT          (1U << 1)
#define TEAM_FLAG_STATIONARY       (1U << 2)
#define TEAM_FLAG_GPS_VALID        (1U << 3)

#pragma pack(push, 1)
typedef struct {
    uint16_t magic;        // 0x5442 ("TB")
    uint16_t team_id;      // Team PIN (1..65535)
    uint8_t  node_id;      // Node ID (1..8)
    uint8_t  seq_and_hop;  // [7:2] seq_num (0..63), [1:0] hop_count (0..1)
    uint8_t  flags;        // TEAM_FLAG_*
    char     callsign[6];  // 6-char callsign (space-padded or null-padded)
    int32_t  lat_e7;       // Latitude * 1e7
    int32_t  lon_e7;       // Longitude * 1e7
    int16_t  alt_m;        // Calibrated baro/GPS altitude (m)
    uint8_t  bat_pct;      // Battery 0..100%
    uint8_t  course_div2;  // Course / 2 (0..179 -> 0..358 deg)
    uint8_t  reserved;     // Padding to 28 bytes
    uint16_t crc16;        // CRC-16/CCITT-FALSE over first 26 bytes
} TeamBeaconPacket;
#pragma pack(pop)

typedef struct {
    bool     valid;
    uint8_t  node_id;
    char     callsign[7];
    double   lat;
    double   lon;
    int16_t  alt_m;
    uint8_t  bat_pct;
    float    course_deg;
    uint8_t  flags;
    int8_t   rssi;
    uint8_t  hop_count;
    uint32_t last_seen_ms;

    // Derived relative to local node
    float    dist_m;
    float    bearing_deg;
    int16_t  delta_alt_m;   // peer_alt - my_alt
    bool     stale;         // > 30s since last packet
    bool     lost;          // > 90s since last packet
} TeamPeerNode;

typedef struct {
    bool     active;
    uint8_t  online_count;      // Peers seen within 90s
    uint8_t  total_known;       // Total valid slots
    float    max_dist_m;        // Distance to farthest active peer
    int8_t   farthest_idx;      // Index into peer table (-1 if none)
    bool     separation_alert;  // Any peer > alert_dist_m or lost
    bool     stationary_alert;  // Any peer stationary while we are moving
    int8_t   sos_peer_idx;      // Index of peer broadcasting SOS (-1 if none)
    bool     local_sos;         // Local node SOS active
    bool     local_stationary;  // Local node stationary >= 10 min
} TeamBeaconStatus;

void team_beacon_init(void);
void team_beacon_stop(void);
void team_beacon_loop(const SensorSnapshot *snap, uint32_t now_ms);

/**
 * @brief Access static peer table (up to TEAM_BEACON_MAX_PEERS entries) and summary status.
 */
const TeamPeerNode     *team_beacon_get_peers(uint8_t *out_max_slots);
const TeamBeaconStatus *team_beacon_get_status(void);

/**
 * @brief Returns true once when a new incoming SOS alert requires waking screen & showing Radar.
 */
bool team_beacon_consume_sos_wakeup(void);

#ifdef __cplusplus
}
#endif

/**
 * @file team_beacon.cpp
 * @brief Milestone 9 — Team Beacon Offline implementation:
 *        - 28-byte CRC16-protected binary packet
 *        - 1-hop smart relay with (node_id, seq_num) deduplication
 *        - Static 8-peer table (zero heap allocation)
 *        - Separation, Stationary (Man-Down), and SOS emergency alerts
 */

#include "core/team_beacon.h"
#include "core/team_config.h"
#include "hal/hal_radio.h"
#include "connectivity/wifi_sync.h"
#include "connectivity/ble_service.h"

#include <Arduino.h>
#include <freertos/FreeRTOS.h>
#include <freertos/portmacro.h>
#include <math.h>
#include <string.h>

static_assert(sizeof(TeamBeaconPacket) == 28, "TeamBeaconPacket must be exactly 28 bytes");

#ifndef M_PI
#define M_PI 3.14159265358979323846
#endif

// ── Timing Constants ──────────────────────────────────────────────────────────
static constexpr uint32_t TEAM_TX_INTERVAL_MS        = 5000UL;   // Normal beacon every 5s
static constexpr uint32_t TEAM_SOS_TX_INTERVAL_MS    = 2000UL;   // Emergency SOS every 2s
static constexpr uint32_t TEAM_PEER_STALE_MS         = 30000UL;  // >30s -> gray last-known
static constexpr uint32_t TEAM_PEER_LOST_MS          = 90000UL;  // >90s -> lost/separation alert
static constexpr uint32_t TEAM_STATIONARY_MS         = 600000UL; // 10 min stationary -> Man-Down
static constexpr uint8_t  RX_QUEUE_LEN               = 8;

// ── Static State (Zero Heap) ──────────────────────────────────────────────────
typedef struct {
    TeamBeaconPacket pkt;
    int8_t           rssi;
} RxQueueItem;

static RxQueueItem      s_rx_queue[RX_QUEUE_LEN];
static volatile uint8_t s_rx_head = 0;
static volatile uint8_t s_rx_tail = 0;
static portMUX_TYPE     s_rx_mux  = portMUX_INITIALIZER_UNLOCKED;

static TeamPeerNode     s_peers[TEAM_BEACON_MAX_PEERS];
static uint8_t          s_seen_seq[TEAM_BEACON_MAX_PEERS];
static TeamBeaconStatus s_status;

static uint8_t          s_tx_seq          = 0;
static uint32_t         s_last_tx_ms      = 0;
static uint32_t         s_last_eval_ms    = 0;
static uint32_t         s_last_move_ms    = 0;
static float            s_ref_alt_m       = 0.0f;
static bool             s_has_ref_alt     = false;
static bool             s_sos_wakeup_req  = false;
static uint8_t          s_active_sos_mask = 0;

// ── Helpers ───────────────────────────────────────────────────────────────────

static uint16_t crc16_ccitt(const uint8_t *data, size_t len)
{
    uint16_t crc = 0xFFFFU;
    for (size_t i = 0; i < len; i++) {
        crc ^= (uint16_t)data[i] << 8;
        for (int b = 0; b < 8; b++) {
            if (crc & 0x8000U) {
                crc = (uint16_t)((crc << 1) ^ 0x1021U);
            } else {
                crc <<= 1;
            }
        }
    }
    return crc;
}

static void compute_dist_bearing(double lat1, double lon1, double lat2, double lon2,
                                 float *out_dist_m, float *out_bearing_deg)
{
    double mid_lat = (lat1 + lat2) * 0.5 * (M_PI / 180.0);
    double kx      = 111320.0 * cos(mid_lat);
    double ky      = 111320.0;
    double dx      = (lon2 - lon1) * kx;
    double dy      = (lat2 - lat1) * ky;

    if (out_dist_m) {
        *out_dist_m = (float)sqrt(dx * dx + dy * dy);
    }
    if (out_bearing_deg) {
        double deg = atan2(dx, dy) * (180.0 / M_PI);
        if (deg < 0.0) deg += 360.0;
        *out_bearing_deg = (float)deg;
    }
}

// Called from ESP-NOW Wi-Fi RX task: push raw packet into lock-protected ring buffer
static void on_radio_rx(const uint8_t *data, size_t len, int8_t rssi)
{
    if (len != sizeof(TeamBeaconPacket)) return;

    TeamBeaconPacket pkt;
    memcpy(&pkt, data, sizeof(TeamBeaconPacket));
    if (pkt.magic != TEAM_BEACON_MAGIC) return;

    uint16_t calc_crc = crc16_ccitt((const uint8_t *)&pkt, sizeof(TeamBeaconPacket) - sizeof(uint16_t));
    if (calc_crc != pkt.crc16) return;

    portENTER_CRITICAL(&s_rx_mux);
    uint8_t next_head = (uint8_t)((s_rx_head + 1U) % RX_QUEUE_LEN);
    if (next_head != s_rx_tail) {
        s_rx_queue[s_rx_head].pkt  = pkt;
        s_rx_queue[s_rx_head].rssi = rssi;
        s_rx_head = next_head;
    }
    portEXIT_CRITICAL(&s_rx_mux);
}

static bool pop_rx_item(RxQueueItem *out)
{
    bool ok = false;
    portENTER_CRITICAL(&s_rx_mux);
    if (s_rx_tail != s_rx_head) {
        *out = s_rx_queue[s_rx_tail];
        s_rx_tail = (uint8_t)((s_rx_tail + 1U) % RX_QUEUE_LEN);
        ok = true;
    }
    portEXIT_CRITICAL(&s_rx_mux);
    return ok;
}

static void process_incoming_packet(const TeamBeaconPacket *pkt, int8_t rssi,
                                    const TeamConfig *cfg, uint32_t now_ms)
{
    if (pkt->team_id != cfg->team_id) return;
    if (pkt->node_id < 1 || pkt->node_id > TEAM_BEACON_MAX_PEERS) return;
    if (pkt->node_id == cfg->node_id) return; // Ignore our own relayed echo

    uint8_t idx = (uint8_t)(pkt->node_id - 1U);
    uint8_t seq = (uint8_t)((pkt->seq_and_hop >> 2) & 0x3FU);
    uint8_t hop = (uint8_t)(pkt->seq_and_hop & 0x03U);

    // Deduplicate against recently seen (node_id, seq_num)
    if (s_peers[idx].valid && s_seen_seq[idx] == seq && (now_ms - s_peers[idx].last_seen_ms) < 20000UL) {
        return;
    }
    s_seen_seq[idx] = seq;

    // Update peer table slot
    TeamPeerNode *p = &s_peers[idx];
    p->valid        = true;
    p->node_id      = pkt->node_id;
    memcpy(p->callsign, pkt->callsign, 6);
    p->callsign[6]  = '\0';
    for (int i = 5; i >= 0; i--) {
        if (p->callsign[i] == ' ') p->callsign[i] = '\0';
        else break;
    }
    if (p->callsign[0] == '\0') {
        snprintf(p->callsign, sizeof(p->callsign), "N%u", (unsigned)p->node_id);
    }

    p->lat          = (double)pkt->lat_e7 / 1e7;
    p->lon          = (double)pkt->lon_e7 / 1e7;
    p->alt_m        = pkt->alt_m;
    p->bat_pct      = pkt->bat_pct;
    p->course_deg   = (float)pkt->course_div2 * 2.0f;
    p->flags        = pkt->flags;
    p->rssi         = rssi;
    p->hop_count    = hop;
    p->last_seen_ms = now_ms;
    p->stale        = false;
    p->lost         = false;

    // Trigger screen wakeup on newly received SOS
    uint8_t bit = (uint8_t)(1U << idx);
    if (pkt->flags & TEAM_FLAG_SOS) {
        if ((s_active_sos_mask & bit) == 0) {
            s_active_sos_mask |= bit;
            s_sos_wakeup_req   = true;
            Serial.printf("[TEAM] SOS RECEIVED from %s (node %u)!\n", p->callsign, (unsigned)p->node_id);
        }
    } else {
        s_active_sos_mask &= (uint8_t)(~bit);
    }

    // 1-Hop Smart Relay: forward direct (hop == 0) packets once to extend trail range
    if (hop == 0) {
        TeamBeaconPacket relay = *pkt;
        relay.seq_and_hop = (uint8_t)((seq << 2) | 1U);
        relay.crc16 = crc16_ccitt((const uint8_t *)&relay, sizeof(TeamBeaconPacket) - sizeof(uint16_t));
        hal_radio_broadcast((const uint8_t *)&relay, sizeof(relay));
    }
}

static void transmit_local_beacon(const SensorSnapshot *snap, const TeamConfig *cfg)
{
    TeamBeaconPacket pkt;
    memset(&pkt, 0, sizeof(pkt));

    pkt.magic       = TEAM_BEACON_MAGIC;
    pkt.team_id     = cfg->team_id;
    pkt.node_id     = cfg->node_id;
    pkt.seq_and_hop = (uint8_t)((s_tx_seq & 0x3FU) << 2); // hop_count = 0
    s_tx_seq        = (uint8_t)((s_tx_seq + 1U) & 0x3FU);

    uint8_t flags = 0;
    if (snap->sys.sos_active)       flags |= TEAM_FLAG_SOS;
    if (snap->sys.battery_pct < 20) flags |= TEAM_FLAG_LOW_BAT;
    if (s_status.local_stationary)  flags |= TEAM_FLAG_STATIONARY;
    if (snap->gps.fix_valid)        flags |= TEAM_FLAG_GPS_VALID;
    pkt.flags = flags;

    // Copy callsign (6 bytes, space-padded)
    memset(pkt.callsign, ' ', 6);
    size_t cslen = strlen(cfg->callsign);
    if (cslen > 6) cslen = 6;
    memcpy(pkt.callsign, cfg->callsign, cslen);

    if (snap->gps.fix_valid) {
        pkt.lat_e7 = (int32_t)llround(snap->gps.latitude * 1e7);
        pkt.lon_e7 = (int32_t)llround(snap->gps.longitude * 1e7);
    }

    float alt = snap->baro.valid ? snap->baro.altitude_m : snap->gps.altitude_m;
    if (alt < -1000.0f) alt = -1000.0f;
    if (alt > 9000.0f)  alt = 9000.0f;
    pkt.alt_m = (int16_t)lroundf(alt);

    pkt.bat_pct = snap->sys.battery_pct;

    float crs = snap->gps.course_deg;
    if (crs < 0.0f) crs = 0.0f;
    uint16_t crs_div2 = (uint16_t)(crs * 0.5f) % 180U;
    pkt.course_div2 = (uint8_t)crs_div2;

    pkt.crc16 = crc16_ccitt((const uint8_t *)&pkt, sizeof(TeamBeaconPacket) - sizeof(uint16_t));
    hal_radio_broadcast((const uint8_t *)&pkt, sizeof(pkt));
}

static void evaluate_peers_and_alerts(const SensorSnapshot *snap, const TeamConfig *cfg, uint32_t now_ms)
{
    float my_alt = snap->baro.valid ? snap->baro.altitude_m : snap->gps.altitude_m;
    bool  i_am_moving = snap->gps.fix_valid && (snap->gps.speed_kmh >= 0.8f);

    // Track local stationary (Man-Down) state
    if (!s_has_ref_alt) {
        s_ref_alt_m    = my_alt;
        s_has_ref_alt  = true;
        s_last_move_ms = now_ms;
    } else if (i_am_moving || fabsf(my_alt - s_ref_alt_m) >= 2.0f) {
        s_ref_alt_m    = my_alt;
        s_last_move_ms = now_ms;
    }
    s_status.local_stationary = (snap->gps.fix_valid && (now_ms - s_last_move_ms) >= TEAM_STATIONARY_MS);
    s_status.local_sos        = snap->sys.sos_active;

    uint8_t online_cnt   = 0;
    uint8_t total_known  = 0;
    float   max_dist     = 0.0f;
    int8_t  farthest_idx = -1;
    bool    sep_alert    = false;
    bool    stat_alert   = false;
    int8_t  sos_idx      = -1;

    for (uint8_t i = 0; i < TEAM_BEACON_MAX_PEERS; i++) {
        TeamPeerNode *p = &s_peers[i];
        if (!p->valid) continue;

        total_known++;
        uint32_t age_ms = now_ms - p->last_seen_ms;
        p->stale = (age_ms > TEAM_PEER_STALE_MS);
        p->lost  = (age_ms > TEAM_PEER_LOST_MS);

        if (!p->lost) {
            online_cnt++;
        } else {
            sep_alert = true;
            s_active_sos_mask &= (uint8_t)(~(1U << i));
        }

        if (snap->gps.fix_valid && (p->flags & TEAM_FLAG_GPS_VALID)) {
            compute_dist_bearing(snap->gps.latitude, snap->gps.longitude,
                                 p->lat, p->lon,
                                 &p->dist_m, &p->bearing_deg);
            if (!p->lost && p->dist_m > max_dist) {
                max_dist     = p->dist_m;
                farthest_idx = (int8_t)i;
            }
            if (!p->lost && p->dist_m > (float)cfg->alert_dist_m) {
                sep_alert = true;
            }
        }

        p->delta_alt_m = (int16_t)(p->alt_m - (int16_t)lroundf(my_alt));

        if (!p->lost && (p->flags & TEAM_FLAG_STATIONARY) && i_am_moving) {
            stat_alert = true;
        }
        if (!p->lost && (p->flags & TEAM_FLAG_SOS) && sos_idx < 0) {
            sos_idx = (int8_t)i;
        }
    }

    s_status.active           = hal_radio_is_active();
    s_status.online_count     = online_cnt;
    s_status.total_known      = total_known;
    s_status.max_dist_m       = max_dist;
    s_status.farthest_idx     = farthest_idx;
    s_status.separation_alert = sep_alert;
    s_status.stationary_alert = stat_alert;
    s_status.sos_peer_idx     = sos_idx;
}

// ── Public API ────────────────────────────────────────────────────────────────

void team_beacon_init(void)
{
    memset(s_peers, 0, sizeof(s_peers));
    memset(s_seen_seq, 0xFF, sizeof(s_seen_seq));
    memset(&s_status, 0, sizeof(s_status));
    s_status.farthest_idx = -1;
    s_status.sos_peer_idx = -1;
    s_rx_head = 0;
    s_rx_tail = 0;
    s_last_move_ms = millis();
}

void team_beacon_stop(void)
{
    hal_radio_deinit();
    s_status.active = false;
}

void team_beacon_loop(const SensorSnapshot *snap, uint32_t now_ms)
{
    if (!snap) return;

    const TeamConfig *cfg = team_config_get();
    bool want_radio = cfg && cfg->enabled && !wifi_sync_is_active() && !ble_service_is_active();

    if (!want_radio) {
        if (hal_radio_is_active()) {
            hal_radio_deinit();
        }
        s_status.active = false;
        return;
    }

    if (!hal_radio_is_active()) {
        if (!hal_radio_init(on_radio_rx)) {
            return;
        }
        s_last_tx_ms = now_ms - TEAM_TX_INTERVAL_MS; // Trigger immediate first beacon
    }

    // 1. Drain RX ring buffer and run 1-hop smart relay
    RxQueueItem item;
    while (pop_rx_item(&item)) {
        process_incoming_packet(&item.pkt, item.rssi, cfg, now_ms);
    }

    // 2. Periodic TX (5s normal, 2s SOS)
    uint32_t tx_interval = snap->sys.sos_active ? TEAM_SOS_TX_INTERVAL_MS : TEAM_TX_INTERVAL_MS;
    if ((now_ms - s_last_tx_ms) >= tx_interval) {
        s_last_tx_ms = now_ms;
        transmit_local_beacon(snap, cfg);
    }

    // 3. Recompute peer distances, delta-h, and safety alerts every 1s
    if ((now_ms - s_last_eval_ms) >= 1000UL) {
        s_last_eval_ms = now_ms;
        evaluate_peers_and_alerts(snap, cfg, now_ms);
    }
}

const TeamPeerNode *team_beacon_get_peers(uint8_t *out_max_slots)
{
    if (out_max_slots) *out_max_slots = TEAM_BEACON_MAX_PEERS;
    return s_peers;
}

const TeamBeaconStatus *team_beacon_get_status(void)
{
    return &s_status;
}

bool team_beacon_consume_sos_wakeup(void)
{
    if (!s_sos_wakeup_req) return false;
    s_sos_wakeup_req = false;
    return true;
}

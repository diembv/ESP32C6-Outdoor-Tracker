import { useEffect, useState } from 'preact/hooks';
import type {
  DeviceStatus,
  TeamConfigData,
  TeamPeer,
  TrackerDeviceClient,
} from '../core/device_client';

interface TeamAndOtaPanelProps {
  client: TrackerDeviceClient;
  status: DeviceStatus | null;
  peers: TeamPeer[];
  mode: 'team' | 'ota';
  onToast: (msg: string, isErr?: boolean) => void;
}

export function TeamAndOtaPanel({ client, status, peers, mode, onToast }: TeamAndOtaPanelProps) {
  const [cfg, setCfg] = useState<TeamConfigData>({
    enabled: true,
    team_id: 1024,
    node_id: 1,
    callsign: 'HIKER1',
    alert_dist_m: 250,
  });

  const [otaFile, setOtaFile] = useState<File | null>(null);
  const [otaProgress, setOtaProgress] = useState<{ pct: number; loaded: number; total: number } | null>(
    null
  );

  useEffect(() => {
    if (client.mode !== 'disconnected') {
      client
        .getTeamConfig()
        .then(setCfg)
        .catch(() => {});
    }
  }, [client.mode]);

  if (mode === 'team') {
    return (
      <>
        <section class="section-block">
          <div class="section-header">
            <h2 class="section-title">Remote GATT Controls (BLE / Sim)</h2>
            <span class="mono-tag">{client.mode.toUpperCase()}</span>
          </div>
          <div class="btn-row">
            <button
              id="btn-remote-rec"
              class={`btn btn-sm ${status?.logging ? 'btn-danger' : 'btn-emerald'}`}
              disabled={client.mode !== 'ble' && client.mode !== 'demo'}
              onClick={async () => {
                try {
                  await client.toggleLoggingBle();
                  onToast('Toggled SD CSV Logging');
                } catch (e: any) {
                  onToast(e.message, true);
                }
              }}
            >
              {status?.logging ? 'Stop REC' : 'Start REC'}
            </button>
            <button
              id="btn-remote-calib"
              class="btn btn-sm"
              disabled={client.mode !== 'ble' && client.mode !== 'demo'}
              onClick={async () => {
                try {
                  await client.recalibrateBaroBle();
                  onToast('Requested Baro GPS Recalibration');
                } catch (e: any) {
                  onToast(e.message, true);
                }
              }}
            >
              Calib Baro
            </button>
            <button
              id="btn-remote-mode"
              class="btn btn-sm"
              disabled={client.mode !== 'ble' && client.mode !== 'demo'}
              onClick={async () => {
                const nextBike = status?.activity_mode !== 'bike';
                await client.setActivityModeBle(nextBike);
                onToast(`Switched mode to ${nextBike ? 'Cycling' : 'Hiking'}`);
              }}
            >
              Mode: {status?.activity_mode === 'bike' ? 'Cycling' : 'Hiking'}
            </button>
            <button
              id="btn-remote-sos"
              class="btn btn-sm btn-danger"
              disabled={client.mode !== 'ble' && client.mode !== 'demo'}
              onClick={async () => {
                await client.toggleSosBle();
                onToast('Toggled Emergency SOS flag');
              }}
            >
              {status?.sos ? 'Cancel SOS' : 'Trigger SOS'}
            </button>
          </div>
        </section>

        <section class="section-block">
          <div class="section-header">
            <h2 class="section-title">Team Beacon Provisioning (ESP-NOW LR)</h2>
            <span class="mono-tag">Max 8 Nodes</span>
          </div>

          <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' }}>
            <input
              id="team-enable-chk"
              type="checkbox"
              checked={cfg.enabled}
              onChange={(e) => setCfg({ ...cfg, enabled: (e.target as HTMLInputElement).checked })}
            />
            <span>Enable Offline Team Beacon (2.4GHz LR + 1-Hop Relay)</span>
          </label>

          <div class="stat-grid">
            <div>
              <label class="field-label" for="team-pin-input">
                Team PIN
              </label>
              <input
                id="team-pin-input"
                type="number"
                class="input"
                min={1}
                max={65535}
                value={cfg.team_id}
                onInput={(e) =>
                  setCfg({ ...cfg, team_id: parseInt((e.target as HTMLInputElement).value, 10) || 1024 })
                }
              />
            </div>
            <div>
              <label class="field-label" for="team-node-input">
                Node (1–8)
              </label>
              <input
                id="team-node-input"
                type="number"
                class="input"
                min={1}
                max={8}
                value={cfg.node_id}
                onInput={(e) =>
                  setCfg({ ...cfg, node_id: parseInt((e.target as HTMLInputElement).value, 10) || 1 })
                }
              />
            </div>
            <div>
              <label class="field-label" for="team-alert-input">
                Split Alert (m)
              </label>
              <input
                id="team-alert-input"
                type="number"
                class="input"
                min={50}
                max={5000}
                value={cfg.alert_dist_m}
                onInput={(e) =>
                  setCfg({
                    ...cfg,
                    alert_dist_m: parseInt((e.target as HTMLInputElement).value, 10) || 250,
                  })
                }
              />
            </div>
          </div>

          <div>
            <label class="field-label" for="team-callsign-input">
              <span>Callsign (6 ASCII chars shown on Radar)</span>
            </label>
            <input
              id="team-callsign-input"
              type="text"
              maxLength={6}
              class="input"
              value={cfg.callsign}
              onInput={(e) =>
                setCfg({ ...cfg, callsign: (e.target as HTMLInputElement).value.toUpperCase() })
              }
            />
          </div>

          <button
            id="btn-save-team"
            class="btn btn-emerald"
            disabled={client.mode === 'disconnected'}
            onClick={async () => {
              try {
                await client.saveTeamConfig(cfg);
                onToast(`Saved Team #${cfg.team_id} (${cfg.callsign}, Node #${cfg.node_id}) to NVS`);
              } catch (e: any) {
                onToast(`Save failed: ${e.message}`, true);
              }
            }}
          >
            Sync Team Config to Tracker
          </button>
        </section>

        <section class="section-block">
          <div class="section-header">
            <h2 class="section-title">Live Squad Telemetry &amp; Δh Elevation</h2>
            <span class="mono-tag">{peers.length} peers</span>
          </div>

          {peers.length === 0 ? (
            <p class="item-sub">No teammate packets received yet.</p>
          ) : (
            <div class="item-list">
              {peers.map((p) => (
                <div class="item-row" key={p.node_id}>
                  <div>
                    <div
                      class="item-title"
                      style={{ color: p.sos ? 'var(--accent-crimson)' : 'var(--text-primary)' }}
                    >
                      {p.sos ? '[SOS] ' : ''}
                      {p.callsign} (Node #{p.node_id}) {p.hops > 0 ? '• 1-Hop Relay' : ''}
                    </div>
                    <div class="item-sub">
                      Alt {p.alt_m}m ({p.delta_alt_m >= 0 ? '+' : ''}
                      {p.delta_alt_m}m vs you) &bull; Bat {p.bat_pct}% &bull; {p.rssi} dBm
                    </div>
                  </div>
                  <div style={{ textAlign: 'right' }}>
                    <div class="item-title">{Math.round(p.dist_m)} m</div>
                    <div class="item-sub">{p.age_s}s ago</div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </>
    );
  }

  // ── Web OTA Mode ─────────────────────────────────────────────────────────────
  return (
    <section class="section-block">
      <div class="section-header">
        <h2 class="section-title">Wireless Web OTA Firmware Update</h2>
        <span class="mono-tag">{status?.ota_part || 'OTA'}</span>
      </div>

      <div class="stat-grid">
        <div class="stat-cell" style={{ gridColumn: 'span 2' }}>
          <span class="k">Target Board</span>
          <span class="v" style={{ fontSize: '11px' }}>
            {status?.board || 'Connect Wi-Fi AP (192.168.4.1)'}
          </span>
        </div>
        <div class="stat-cell">
          <span class="k">Active Slot</span>
          <span class="v">{status?.ota_part || '--'}</span>
        </div>
      </div>

      <p class="item-sub">
        Build firmware with PlatformIO (<code>.pio/build/&lt;board_env&gt;/firmware.bin</code>), connect phone/laptop to Tracker Wi-Fi AP, and flash wirelessly. Files without the ESP32 <code>0xE9</code> magic byte (such as route <code>.bin</code> files) are automatically blocked.
      </p>

      <input
        id="ota-firmware-input"
        type="file"
        accept=".bin"
        class="input"
        onChange={(e) => setOtaFile((e.target as HTMLInputElement).files?.[0] || null)}
      />

      {otaProgress && (
        <>
          <div class="progress-track">
            <div class="progress-fill" style={{ width: `${otaProgress.pct}%` }} />
          </div>
          <div class="item-sub">
            Flashing over Wi-Fi: {otaProgress.pct}% ({(otaProgress.loaded / 1024).toFixed(0)} /{' '}
            {(otaProgress.total / 1024).toFixed(0)} KB)
          </div>
        </>
      )}

      <button
        id="btn-flash-ota"
        class="btn btn-primary"
        disabled={!otaFile || (client.mode !== 'wifi' && client.mode !== 'demo') || otaProgress !== null}
        onClick={async () => {
          if (!otaFile) return;
          try {
            setOtaProgress({ pct: 0, loaded: 0, total: otaFile.size });
            const res = await client.uploadOtaFirmware(otaFile, (pct, loaded, total) => {
              setOtaProgress({ pct, loaded, total });
            });
            setOtaProgress(null);
            onToast(
              `Flashed ${(res.bytes / 1024).toFixed(0)} KB successfully! Tracker is rebooting into new partition.`
            );
          } catch (e: any) {
            setOtaProgress(null);
            onToast(e.message || 'OTA failed', true);
          }
        }}
      >
        Flash Firmware (.bin) &amp; Reboot Tracker
      </button>
    </section>
  );
}

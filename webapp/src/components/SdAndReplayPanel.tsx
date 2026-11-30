import { useEffect, useState } from 'preact/hooks';
import {
  REPLAY_PALETTE,
  parseCsvTrack,
  parseGpxAsTrack,
  shareOrDownloadGpx,
  type TrackAnalytics,
} from '../core/csv_to_gpx';
import type { SdFileEntry, TrackerDeviceClient } from '../core/device_client';

interface SdAndReplayPanelProps {
  client: TrackerDeviceClient;
  replayTracks: TrackAnalytics[];
  onReplayTracksChange: (tracks: TrackAnalytics[]) => void;
  replayTs: number | null;
  onReplayTsChange: (ts: number | null) => void;
  onToast: (msg: string, isErr?: boolean) => void;
}

function fmtDuration(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m ${s}s`;
}

export function SdAndReplayPanel({
  client,
  replayTracks,
  onReplayTracksChange,
  replayTs,
  onReplayTsChange,
  onToast,
}: SdAndReplayPanelProps) {
  const [logs, setLogs] = useState<SdFileEntry[]>([]);
  const [routes, setRoutes] = useState<SdFileEntry[]>([]);
  const [playing, setPlaying] = useState(false);
  const [speedMult, setSpeedMult] = useState(15);

  const refreshSd = async () => {
    if (client.mode === 'disconnected' || client.mode === 'ble') return;
    try {
      const [lg, rt] = await Promise.all([client.listLogs(), client.listRoutes()]);
      setLogs(lg);
      setRoutes(rt);
    } catch (e: any) {
      onToast(`SD read error: ${e.message}`, true);
    }
  };

  useEffect(() => {
    refreshSd();
  }, [client.mode]);

  const minTs = replayTracks.length ? Math.min(...replayTracks.map((t) => t.startTs)) : 0;
  const maxTs = replayTracks.length ? Math.max(...replayTracks.map((t) => t.endTs)) : 0;

  useEffect(() => {
    if (!playing || replayTracks.length === 0) return;
    const id = window.setInterval(() => {
      const cur = replayTs ?? minTs;
      const next = cur + speedMult;
      if (next >= maxTs) {
        onReplayTsChange(maxTs);
        setPlaying(false);
      } else {
        onReplayTsChange(next);
      }
    }, 250);
    return () => window.clearInterval(id);
  }, [playing, replayTs, speedMult, minTs, maxTs, replayTracks.length]);

  const handleExportGpx = async (name: string) => {
    try {
      const csv = await client.downloadLogText(name);
      const track = parseCsvTrack(csv, name);
      await shareOrDownloadGpx(track);
      onToast(`Exported GPX 1.1: ${track.name}.gpx (${track.samples.length} pts)`);
    } catch (e: any) {
      onToast(`GPX export error: ${e.message}`, true);
    }
  };

  const handleAddSdLogToReplay = async (name: string) => {
    try {
      const csv = await client.downloadLogText(name);
      const color = REPLAY_PALETTE[replayTracks.length % REPLAY_PALETTE.length];
      const track = parseCsvTrack(csv, name, color);
      const next = [...replayTracks, track];
      onReplayTracksChange(next);
      onReplayTsChange(Math.min(...next.map((t) => t.startTs)));
      onToast(`Added ${track.name} to Team Replay`);
    } catch (e: any) {
      onToast(`Replay import error: ${e.message}`, true);
    }
  };

  const handleLocalReplayFiles = async (ev: Event) => {
    const files = Array.from((ev.target as HTMLInputElement).files || []);
    if (!files.length) return;
    const added: TrackAnalytics[] = [];
    for (const f of files) {
      try {
        const txt = await f.text();
        const col = REPLAY_PALETTE[(replayTracks.length + added.length) % REPLAY_PALETTE.length];
        const tr = f.name.toLowerCase().endsWith('.gpx')
          ? parseGpxAsTrack(txt, f.name, col)
          : parseCsvTrack(txt, f.name, col);
        added.push(tr);
      } catch (e: any) {
        onToast(`Skipped ${f.name}: ${e.message}`, true);
      }
    }
    if (added.length > 0) {
      const next = [...replayTracks, ...added];
      onReplayTracksChange(next);
      onReplayTsChange(Math.min(...next.map((t) => t.startTs)));
      onToast(`Loaded ${added.length} track(s) into Synchronized Replay`);
    }
  };

  return (
    <>
      <section class="section-block">
        <div class="section-header">
          <h2 class="section-title">Wireless MicroSD Logs (/sdcard/logs)</h2>
          <button id="btn-refresh-sd" class="btn btn-sm" onClick={refreshSd}>
            Refresh
          </button>
        </div>

        {client.mode !== 'wifi' && client.mode !== 'demo' ? (
          <p class="item-sub">Connect via Wi-Fi Sync (192.168.4.1) or Sim Mode to browse MicroSD files.</p>
        ) : logs.length === 0 ? (
          <p class="item-sub">No .csv logs found on MicroSD.</p>
        ) : (
          <div class="item-list">
            {logs.map((f) => (
              <div class="item-row" key={f.name}>
                <div>
                  <div class="item-title">{f.name}</div>
                  <div class="item-sub">{(f.size / 1024).toFixed(1)} KB</div>
                </div>
                <div class="btn-row">
                  <button class="btn btn-sm btn-primary" onClick={() => handleExportGpx(f.name)}>
                    GPX / Share
                  </button>
                  <button class="btn btn-sm" onClick={() => handleAddSdLogToReplay(f.name)}>
                    + Replay
                  </button>
                  <button
                    class="btn btn-sm btn-danger"
                    onClick={async () => {
                      await client.deleteLog(f.name);
                      await refreshSd();
                      onToast(`Deleted ${f.name}`);
                    }}
                  >
                    X
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <section class="section-block">
        <div class="section-header">
          <h2 class="section-title">Stored Binary Routes (/sdcard/routes)</h2>
          <span class="mono-tag">{routes.length} .bin</span>
        </div>
        {routes.length === 0 ? (
          <p class="item-sub">No .bin routes listed.</p>
        ) : (
          <div class="item-list">
            {routes.map((r) => (
              <div class="item-row" key={r.name}>
                <div>
                  <div class="item-title">{r.name}</div>
                  <div class="item-sub">{(r.size / 1024).toFixed(1)} KB</div>
                </div>
                <div class="btn-row">
                  <button
                    class="btn btn-sm btn-emerald"
                    onClick={async () => {
                      await client.activateRoute(r.name);
                      onToast(`Activated ${r.name} on Tracker`);
                    }}
                  >
                    Activate
                  </button>
                  <button
                    class="btn btn-sm btn-danger"
                    onClick={async () => {
                      await client.deleteRoute(r.name);
                      await refreshSd();
                    }}
                  >
                    X
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <section class="section-block">
        <div class="section-header">
          <h2 class="section-title">Multi-Track Team Replay &amp; VAM Analytics</h2>
          <span class="mono-tag">{replayTracks.length} tracks</span>
        </div>
        <p class="item-sub">
          Import multiple teammates' .csv or .gpx logs to synchronize UTC timestamps and animate the climb.
        </p>

        <input
          id="replay-files-input"
          type="file"
          multiple
          accept=".csv,.gpx"
          class="input"
          onChange={handleLocalReplayFiles}
        />

        {replayTracks.length > 0 && (
          <>
            <div>
              <label class="field-label" for="replay-scrubber">
                <span>UTC Timeline</span>
                <span>
                  {replayTs ? new Date(replayTs * 1000).toLocaleTimeString() : '--:--:--'} ({speedMult}x)
                </span>
              </label>
              <input
                id="replay-scrubber"
                type="range"
                min={minTs}
                max={Math.max(minTs + 1, maxTs)}
                value={replayTs ?? minTs}
                class="range-slider"
                onInput={(e) => onReplayTsChange(parseFloat((e.target as HTMLInputElement).value))}
              />
            </div>

            <div class="btn-row">
              <button
                id="btn-replay-play"
                class="btn btn-primary btn-sm"
                onClick={() => {
                  if ((replayTs ?? minTs) >= maxTs) onReplayTsChange(minTs);
                  setPlaying(!playing);
                }}
              >
                {playing ? 'Pause' : 'Play Team Climb'}
              </button>
              {[5, 15, 30, 60].map((sp) => (
                <button
                  key={sp}
                  class={`btn btn-sm ${speedMult === sp ? 'btn-emerald' : ''}`}
                  onClick={() => setSpeedMult(sp)}
                >
                  {sp}x
                </button>
              ))}
              <button
                class="btn btn-sm btn-danger"
                onClick={() => {
                  setPlaying(false);
                  onReplayTracksChange([]);
                  onReplayTsChange(null);
                }}
              >
                Clear
              </button>
            </div>

            <div class="item-list">
              {replayTracks.map((tr, idx) => (
                <div class="section-block" key={idx} style={{ padding: '9px', background: 'var(--bg-input)' }}>
                  <div class="section-header">
                    <span class="item-title" style={{ color: tr.color }}>
                      &#9679; {tr.name}
                    </span>
                    <button class="btn btn-sm" onClick={() => shareOrDownloadGpx(tr)}>
                      Export GPX
                    </button>
                  </div>
                  <div class="stat-grid">
                    <div class="stat-cell">
                      <span class="k">Dist / Gain</span>
                      <span class="v">
                        {tr.distanceKm.toFixed(1)}k / +{tr.elevGainM}m
                      </span>
                    </div>
                    <div class="stat-cell">
                      <span class="k">Move / Stop</span>
                      <span class="v">
                        {fmtDuration(tr.movingTimeS)} / {fmtDuration(tr.stoppedTimeS)}
                      </span>
                    </div>
                    <div class="stat-cell">
                      <span class="k">VAM</span>
                      <span class="v">{tr.vamMh} m/h</span>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </>
        )}
      </section>
    </>
  );
}

import { useEffect, useMemo, useState } from 'preact/hooks';
import {
  TrackerDeviceClient,
  type ConnectionMode,
  type DeviceStatus,
  type TeamPeer,
} from './core/device_client';
import {
  haversineMeters,
  parseGpxXml,
  stripVietnameseAccents,
  type GpxPoint,
  type ParsedRoute,
  type WaypointIconType,
} from './core/rdp_compiler';
import type { TrackAnalytics } from './core/csv_to_gpx';
import { TopoMapView } from './components/TopoMapView';
import { RouteStudio } from './components/RouteStudio';
import { SdAndReplayPanel } from './components/SdAndReplayPanel';
import { TeamAndOtaPanel } from './components/TeamAndOtaPanel';

type ActiveTab = 'route' | 'logs' | 'team' | 'ota';

export function App() {
  const [connMode, setConnMode] = useState<ConnectionMode>('disconnected');
  const [status, setStatus] = useState<DeviceStatus | null>(null);
  const [peers, setPeers] = useState<TeamPeer[]>([]);
  const [activeTab, setActiveTab] = useState<ActiveTab>('route');

  const [route, setRoute] = useState<ParsedRoute | null>(null);
  const [hoverPoint, setHoverPoint] = useState<GpxPoint | null>(null);
  const [pickWaypointMode, setPickWaypointMode] = useState(false);

  const [replayTracks, setReplayTracks] = useState<TrackAnalytics[]>([]);
  const [replayTs, setReplayTs] = useState<number | null>(null);

  const [toast, setToast] = useState<{ text: string; isErr: boolean } | null>(null);

  const showToast = (text: string, isErr = false) => {
    setToast({ text, isErr });
  };

  const client = useMemo(
    () =>
      new TrackerDeviceClient((st, pr, mode) => {
        setStatus(st ? { ...st } : null);
        setPeers(pr.slice());
        setConnMode(mode);
      }),
    []
  );

  // Boot with bundled Ba Vi Summit GPX + interactive trail simulation so UI is alive immediately
  useEffect(() => {
    client.startDemoMode();
    fetch('/demo_bavi_summit.gpx')
      .then((r) => (r.ok ? r.text() : ''))
      .then((xml) => {
        if (xml) setRoute(parseGpxXml(xml, 'bavi_summit.gpx', 5));
      })
      .catch(() => {});
    return () => client.disconnect();
  }, [client]);

  const handleMapPickWaypoint = (lat: number, lon: number) => {
    setPickWaypointMode(false);
    if (!route) return;

    // Estimate altitude from nearest track point
    let bestEle = 0;
    let bestDist = Infinity;
    for (const p of route.rawPoints) {
      const d = haversineMeters(lat, lon, p.lat, p.lon);
      if (d < bestDist) {
        bestDist = d;
        bestEle = p.ele;
      }
    }

    const btn = document.getElementById('btn-pick-wpt-map');
    const rawLabel = btn?.getAttribute('data-wpt-label') || 'WAYPOINT';
    const iconType = (parseInt(btn?.getAttribute('data-wpt-type') || '2', 10) || 0) as WaypointIconType;
    const label = stripVietnameseAccents(rawLabel).toUpperCase().slice(0, 20) || 'WPT';

    setRoute({
      ...route,
      waypoints: [...route.waypoints, { lat, lon, altM: Math.round(bestEle), iconType, label }],
    });
    showToast(`Added waypoint "${label}" (${Math.round(bestEle)}m)`);
  };

  const dotClass =
    connMode === 'wifi'
      ? 'status-dot online'
      : connMode === 'ble'
        ? 'status-dot ble'
        : connMode === 'demo'
          ? 'status-dot demo'
          : 'status-dot';

  return (
    <div class="app-shell">
      <header class="topbar">
        <div class="brand-group">
          <div class="brand-mark" aria-hidden="true">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#38bdf8" stroke-width="2">
              <polygon points="12 2 19 21 12 17 5 21 12 2" />
            </svg>
          </div>
          <div>
            <h1 class="brand-title">Outdoor Tracker Companion</h1>
            <span class="brand-subtitle">
              Offline Topo Map &bull; GPX RDP Studio &bull; ESP-NOW Team Bridge &bull; Web OTA
            </span>
          </div>
        </div>

        <div class="conn-toolbar">
          <div class="status-chip">
            <span class={dotClass} />
            <span>
              {connMode === 'wifi'
                ? 'WIFI 192.168.4.1'
                : connMode === 'ble'
                  ? 'WEBBLE LIVE'
                  : connMode === 'demo'
                    ? 'TRAIL SIM'
                    : 'OFFLINE'}
            </span>
          </div>

          <button
            id="btn-conn-wifi"
            class={`btn btn-sm ${connMode === 'wifi' ? 'btn-emerald' : ''}`}
            onClick={async () => {
              try {
                await client.connectWifi('http://192.168.4.1');
                showToast('Connected to Tracker Wi-Fi Sync Portal (192.168.4.1)');
              } catch {
                showToast(
                  'Cannot reach 192.168.4.1 — turn on WIFI on Tracker Tile 2 & join OutdoorTracker-XXXX AP',
                  true
                );
              }
            }}
          >
            Wi-Fi Sync
          </button>

          <button
            id="btn-conn-ble"
            class={`btn btn-sm ${connMode === 'ble' ? 'btn-primary' : ''}`}
            onClick={async () => {
              try {
                await client.connectBle();
                showToast('Connected via Web Bluetooth (NimBLE 1Hz Telemetry)');
              } catch (e: any) {
                showToast(e.message || 'BLE connection cancelled', true);
              }
            }}
          >
            WebBLE
          </button>

          <button
            id="btn-conn-demo"
            class={`btn btn-sm ${connMode === 'demo' ? 'btn-primary' : ''}`}
            onClick={() => {
              if (connMode === 'demo') {
                client.disconnect();
                showToast('Disconnected simulation');
              } else {
                client.startDemoMode();
                showToast('Started Mountain Trail & Squad Simulation');
              }
            }}
          >
            {connMode === 'demo' ? 'Stop Sim' : 'Sim Mode'}
          </button>
        </div>
      </header>

      {toast && (
        <div class={`toast-bar ${toast.isErr ? 'error' : ''}`}>
          <span>{toast.text}</span>
          <button class="btn btn-sm" onClick={() => setToast(null)}>
            Dismiss
          </button>
        </div>
      )}

      <main class="workspace">
        <TopoMapView
          route={route}
          hoverPoint={hoverPoint}
          status={status}
          peers={peers}
          replayTracks={replayTracks}
          replayTs={replayTs}
          pickWaypointMode={pickWaypointMode}
          onMapPickWaypoint={handleMapPickWaypoint}
        />

        <aside class="side-panel">
          <nav class="nav-tabs" aria-label="Companion Sections">
            <button
              id="tab-btn-route"
              class={`nav-tab ${activeTab === 'route' ? 'active' : ''}`}
              onClick={() => setActiveTab('route')}
            >
              Route Studio
            </button>
            <button
              id="tab-btn-logs"
              class={`nav-tab ${activeTab === 'logs' ? 'active' : ''}`}
              onClick={() => setActiveTab('logs')}
            >
              SD &amp; Replay
            </button>
            <button
              id="tab-btn-team"
              class={`nav-tab ${activeTab === 'team' ? 'active' : ''}`}
              onClick={() => setActiveTab('team')}
            >
              Team ({peers.length})
            </button>
            <button
              id="tab-btn-ota"
              class={`nav-tab ${activeTab === 'ota' ? 'active' : ''}`}
              onClick={() => setActiveTab('ota')}
            >
              Web OTA
            </button>
          </nav>

          <div class="panel-scroll">
            {activeTab === 'route' && (
              <RouteStudio
                client={client}
                route={route}
                onRouteChange={setRoute}
                onHoverPoint={setHoverPoint}
                pickWaypointMode={pickWaypointMode}
                onTogglePickWaypoint={setPickWaypointMode}
                onToast={showToast}
              />
            )}

            {activeTab === 'logs' && (
              <SdAndReplayPanel
                client={client}
                replayTracks={replayTracks}
                onReplayTracksChange={setReplayTracks}
                replayTs={replayTs}
                onReplayTsChange={setReplayTs}
                onToast={showToast}
              />
            )}

            {(activeTab === 'team' || activeTab === 'ota') && (
              <TeamAndOtaPanel
                client={client}
                status={status}
                peers={peers}
                mode={activeTab}
                onToast={showToast}
              />
            )}
          </div>
        </aside>
      </main>
    </div>
  );
}

import { useEffect, useState } from 'preact/hooks';
import {
  encodeRouteBinary,
  parseGpxXml,
  ramerDouglasPeucker,
  type GpxPoint,
  type ParsedRoute,
  type WaypointIconType,
} from '../core/rdp_compiler';
import {
  clearTileCache,
  downloadTilesForOffline,
  getTileCacheStats,
  listTilesForBounds,
} from '../core/offline_tiles';
import type { TrackerDeviceClient } from '../core/device_client';

interface RouteStudioProps {
  client: TrackerDeviceClient;
  route: ParsedRoute | null;
  onRouteChange: (route: ParsedRoute | null) => void;
  onHoverPoint: (pt: GpxPoint | null) => void;
  pickWaypointMode: boolean;
  onTogglePickWaypoint: (en: boolean) => void;
  onToast: (msg: string, isErr?: boolean) => void;
}

export function RouteStudio({
  client,
  route,
  onRouteChange,
  onHoverPoint,
  pickWaypointMode,
  onTogglePickWaypoint,
  onToast,
}: RouteStudioProps) {
  const [epsilonM, setEpsilonM] = useState<number>(5);
  const [targetName, setTargetName] = useState<string>('active.bin');
  const [wptLabel, setWptLabel] = useState<string>('LAN NGHI');
  const [wptType, setWptType] = useState<WaypointIconType>(2);
  const [cacheStats, setCacheStats] = useState<{ count: number; totalBytes: number }>({
    count: 0,
    totalBytes: 0,
  });
  const [tileDlProgress, setTileDlProgress] = useState<{ done: number; total: number } | null>(null);

  const refreshCacheStats = async () => {
    setCacheStats(await getTileCacheStats());
  };

  useEffect(() => {
    refreshCacheStats();
  }, []);

  const handleLoadGpxText = (xml: string, filename: string) => {
    try {
      const parsed = parseGpxXml(xml, filename, epsilonM);
      onRouteChange(parsed);
      const slug = parsed.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_|_$/g, '')
        .slice(0, 24);
      setTargetName(`${slug || 'active'}.bin`);
      onToast(
        `Loaded ${parsed.name}: ${parsed.rawPoints.length} -> ${parsed.compressedPoints.length} pts (${parsed.totalDistKm.toFixed(1)} km)`
      );
    } catch (e: any) {
      onToast(e.message || 'Failed to parse GPX', true);
    }
  };

  const handleFilePick = async (ev: Event) => {
    const input = ev.target as HTMLInputElement;
    const f = input.files?.[0];
    if (!f) return;
    handleLoadGpxText(await f.text(), f.name);
  };

  const handleLoadDemoGpx = async () => {
    try {
      const res = await fetch('/demo_bavi_summit.gpx');
      const txt = await res.text();
      handleLoadGpxText(txt, 'bavi_summit.gpx');
    } catch (e: any) {
      onToast(`Demo GPX error: ${e.message}`, true);
    }
  };

  const handleEpsilonChange = (val: number) => {
    setEpsilonM(val);
    if (!route) return;
    const compressedPoints = ramerDouglasPeucker(route.rawPoints, val);
    onRouteChange({ ...route, compressedPoints });
  };

  const handleDownloadBin = () => {
    if (!route) return;
    const buf = encodeRouteBinary(route.name, route.compressedPoints, route.waypoints);
    const blob = new Blob([buf], { type: 'application/octet-stream' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = targetName.endsWith('.bin') ? targetName : `${targetName}.bin`;
    a.click();
    onToast(`Downloaded ${a.download} (${(buf.byteLength / 1024).toFixed(1)} KB)`);
  };

  const handlePushToDevice = async () => {
    if (!route) return;
    try {
      const buf = encodeRouteBinary(route.name, route.compressedPoints, route.waypoints);
      await client.uploadRouteBin(targetName, buf);
      onToast(`Synced ${targetName} (${(buf.byteLength / 1024).toFixed(1)} KB) to Tracker MicroSD`);
    } catch (e: any) {
      onToast(`Upload failed: ${e.message}`, true);
    }
  };

  const handleCacheOfflineTiles = async () => {
    if (!route) return;
    try {
      await downloadTilesForOffline(route.bounds, (done, total) => {
        setTileDlProgress({ done, total });
      });
      setTileDlProgress(null);
      await refreshCacheStats();
      onToast('Offline topographic contour tiles cached to IndexedDB');
    } catch (e: any) {
      setTileDlProgress(null);
      onToast(`Tile cache error: ${e.message}`, true);
    }
  };

  const renderElevationSvg = () => {
    if (!route || route.rawPoints.length < 2) return null;
    const pts = route.rawPoints;
    const W = 360;
    const H = 104;
    const maxDist = Math.max(0.01, route.totalDistKm);
    const minE = route.minEleM;
    const maxE = Math.max(minE + 20, route.maxEleM);

    const coords = pts.map((p) => {
      const x = (p.cumDistKm / maxDist) * W;
      const y = H - 10 - ((p.ele - minE) / (maxE - minE)) * (H - 20);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    });

    const areaPath = `M 0,${H} L ${coords.join(' L ')} L ${W},${H} Z`;
    const linePath = `M ${coords.join(' L ')}`;

    const onMove = (ev: MouseEvent) => {
      const svg = ev.currentTarget as SVGSVGElement;
      const rect = svg.getBoundingClientRect();
      const frac = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
      const idx = Math.min(pts.length - 1, Math.floor(frac * pts.length));
      onHoverPoint(pts[idx]);
    };

    return (
      <div class="elev-chart-wrap">
        <div class="field-label">
          <span>Elevation Profile ({minE}m – {maxE}m)</span>
          <span>+{route.elevGainM}m / -{route.elevLossM}m</span>
        </div>
        <svg
          viewBox={`0 0 ${W} ${H}`}
          preserveAspectRatio="none"
          class="elev-svg"
          onMouseMove={onMove}
          onMouseLeave={() => onHoverPoint(null)}
        >
          <path d={areaPath} fill="rgba(56, 189, 248, 0.16)" />
          <path d={linePath} fill="none" stroke="#38bdf8" stroke-width="2" />
        </svg>
      </div>
    );
  };

  const estBytes = route
    ? 96 + route.compressedPoints.length * 8 + route.waypoints.length * 32
    : 0;
  const estTileCount = route ? listTilesForBounds(route.bounds, 2.0, 12, 15).length : 0;

  return (
    <>
      <section class="section-block">
        <div class="section-header">
          <h2 class="section-title">1. GPX Route &amp; RDP Binary Compiler</h2>
          {route && <span class="mono-tag">{(estBytes / 1024).toFixed(1)} KB .bin</span>}
        </div>

        <input id="gpx-file-input" type="file" accept=".gpx" class="input" onChange={handleFilePick} />

        <div class="btn-row">
          <button id="btn-load-demo-gpx" class="btn btn-sm" onClick={handleLoadDemoGpx}>
            Load Demo GPX (Ba Vi Summit)
          </button>
        </div>

        {route && (
          <>
            <div class="stat-grid">
              <div class="stat-cell">
                <span class="k">Distance</span>
                <span class="v">{route.totalDistKm.toFixed(2)} km</span>
              </div>
              <div class="stat-cell">
                <span class="k">Elev Gain</span>
                <span class="v">+{route.elevGainM} m</span>
              </div>
              <div class="stat-cell">
                <span class="k">RDP Points</span>
                <span class="v">
                  {route.compressedPoints.length}/{route.rawPoints.length}
                </span>
              </div>
            </div>

            {renderElevationSvg()}

            <div>
              <label class="field-label" for="rdp-slider">
                <span>RDP Tolerance (Curve Precision)</span>
                <span>{epsilonM} m</span>
              </label>
              <input
                id="rdp-slider"
                type="range"
                min="1"
                max="30"
                step="1"
                value={epsilonM}
                class="range-slider"
                onInput={(e) => handleEpsilonChange(parseInt((e.target as HTMLInputElement).value, 10))}
              />
            </div>

            <div>
              <label class="field-label" for="route-target-name">
                <span>Target Filename on MicroSD (/sdcard/routes/)</span>
              </label>
              <input
                id="route-target-name"
                type="text"
                class="input"
                value={targetName}
                maxLength={31}
                onInput={(e) => setTargetName((e.target as HTMLInputElement).value)}
              />
            </div>

            <div class="btn-row">
              <button id="btn-push-route" class="btn btn-primary" style={{ flex: 1 }} onClick={handlePushToDevice}>
                Push .bin to Tracker
              </button>
              <button id="btn-dl-route" class="btn" onClick={handleDownloadBin}>
                Download .bin
              </button>
            </div>
          </>
        )}
      </section>

      {route && (
        <section class="section-block">
          <div class="section-header">
            <h2 class="section-title">2. Tactical Waypoints (v2 Trailer)</h2>
            <span class="mono-tag">{route.waypoints.length} pts</span>
          </div>

          <div class="btn-row">
            <input
              id="wpt-label-input"
              type="text"
              class="input"
              style={{ flex: 1 }}
              maxLength={20}
              placeholder="Label (e.g. SUOI NHO)"
              value={wptLabel}
              onInput={(e) => setWptLabel((e.target as HTMLInputElement).value)}
            />
            <select
              id="wpt-type-select"
              class="select"
              style={{ width: '126px' }}
              value={wptType}
              onChange={(e) => setWptType(parseInt((e.target as HTMLSelectElement).value, 10) as WaypointIconType)}
            >
              <option value={1}>Summit</option>
              <option value={2}>Camp</option>
              <option value={3}>Water</option>
              <option value={4}>Danger</option>
              <option value={0}>Generic</option>
            </select>
          </div>

          <button
            id="btn-pick-wpt-map"
            class={`btn ${pickWaypointMode ? 'btn-emerald' : ''}`}
            data-wpt-label={wptLabel}
            data-wpt-type={wptType}
            onClick={() => onTogglePickWaypoint(!pickWaypointMode)}
          >
            {pickWaypointMode ? 'Click anywhere on Map to drop Waypoint...' : '+ Pick Waypoint on Topo Map'}
          </button>

          {route.waypoints.length > 0 && (
            <div class="item-list">
              {route.waypoints.map((w, idx) => (
                <div class="item-row" key={idx}>
                  <div>
                    <div class="item-title">{w.label}</div>
                    <div class="item-sub">
                      {w.lat.toFixed(5)}, {w.lon.toFixed(5)} &bull; {w.altM}m
                    </div>
                  </div>
                  <button
                    class="btn btn-sm btn-danger"
                    onClick={() => {
                      const next = route.waypoints.filter((_, i) => i !== idx);
                      onRouteChange({ ...route, waypoints: next });
                    }}
                  >
                    Remove
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      <section class="section-block">
        <div class="section-header">
          <h2 class="section-title">3. Offline Topographic Tile Cache</h2>
          <span class="mono-tag">
            {cacheStats.count} tiles ({(cacheStats.totalBytes / 1048576).toFixed(1)} MB)
          </span>
        </div>
        <p class="item-sub">
          Caches OpenTopoMap contour tiles (Zoom 12–15 + 2km safety margin) into phone IndexedDB for zero-4G trail navigation.
        </p>

        {tileDlProgress && (
          <>
            <div class="progress-track">
              <div
                class="progress-fill"
                style={{ width: `${Math.round((tileDlProgress.done / Math.max(1, tileDlProgress.total)) * 100)}%` }}
              />
            </div>
            <div class="item-sub">
              Downloading tile {tileDlProgress.done} / {tileDlProgress.total}...
            </div>
          </>
        )}

        <div class="btn-row">
          <button
            id="btn-cache-tiles"
            class="btn btn-primary"
            disabled={!route || tileDlProgress !== null}
            onClick={handleCacheOfflineTiles}
          >
            {route ? `Cache Route Region (~${estTileCount} tiles)` : 'Load GPX first to cache region'}
          </button>
          <button
            id="btn-clear-tiles"
            class="btn btn-sm"
            onClick={async () => {
              await clearTileCache();
              await refreshCacheStats();
              onToast('Cleared cached offline tiles');
            }}
          >
            Clear
          </button>
        </div>
      </section>
    </>
  );
}

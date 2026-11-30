import { useEffect, useRef } from 'preact/hooks';
import * as maplibregl from 'maplibre-gl';
import { fetchTileNetworkOrCache } from '../core/offline_tiles';
import type { GpxPoint, ParsedRoute, RouteWaypoint } from '../core/rdp_compiler';
import type { DeviceStatus, TeamPeer } from '../core/device_client';
import { interpolatePositionAtTime, type TrackAnalytics } from '../core/csv_to_gpx';

let protocolRegistered = false;

function ensureOfflineProtocol() {
  if (protocolRegistered) return;
  protocolRegistered = true;
  maplibregl.addProtocol('idb-topo', async (params: { url: string }) => {
    // params.url = "idb-topo://13/6502/3612.png"
    const key = params.url.replace(/^idb-topo:\/\//, '').replace(/\.png$/i, '');
    const buf = await fetchTileNetworkOrCache(key);
    return { data: buf };
  });
}

interface TopoMapViewProps {
  route: ParsedRoute | null;
  hoverPoint: GpxPoint | null;
  status: DeviceStatus | null;
  peers: TeamPeer[];
  replayTracks: TrackAnalytics[];
  replayTs: number | null;
  pickWaypointMode: boolean;
  onMapPickWaypoint: (lat: number, lon: number) => void;
}

const WPT_COLORS: Record<number, string> = {
  0: '#e2e8f0',
  1: '#f59e0b', // Summit
  2: '#34d399', // Camp
  3: '#38bdf8', // Water
  4: '#ef4444', // Danger
};

export function TopoMapView({
  route,
  hoverPoint,
  status,
  peers,
  replayTracks,
  replayTs,
  pickWaypointMode,
  onMapPickWaypoint,
}: TopoMapViewProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const markersRef = useRef<maplibregl.Marker[]>([]);
  const pickModeRef = useRef(pickWaypointMode);
  pickModeRef.current = pickWaypointMode;

  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;
    ensureOfflineProtocol();

    const map = new maplibregl.Map({
      container: containerRef.current,
      style: {
        version: 8,
        sources: {
          opentopo: {
            type: 'raster',
            tiles: ['idb-topo://{z}/{x}/{y}.png'],
            tileSize: 256,
            maxzoom: 17,
            attribution: '&copy; OpenTopoMap (CC-BY-SA) &bull; OpenStreetMap',
          },
          'route-src': {
            type: 'geojson',
            data: { type: 'FeatureCollection', features: [] },
          },
          'replay-src': {
            type: 'geojson',
            data: { type: 'FeatureCollection', features: [] },
          },
        },
        layers: [
          {
            id: 'opentopo-layer',
            type: 'raster',
            source: 'opentopo',
            paint: {
              'raster-brightness-max': 0.88,
              'raster-contrast': 0.12,
            },
          },
          {
            id: 'route-casing',
            type: 'line',
            source: 'route-src',
            layout: { 'line-cap': 'round', 'line-join': 'round' },
            paint: { 'line-color': '#081018', 'line-width': 6, 'line-opacity': 0.85 },
          },
          {
            id: 'route-line',
            type: 'line',
            source: 'route-src',
            layout: { 'line-cap': 'round', 'line-join': 'round' },
            paint: { 'line-color': '#38bdf8', 'line-width': 3.5 },
          },
          {
            id: 'replay-lines',
            type: 'line',
            source: 'replay-src',
            layout: { 'line-cap': 'round', 'line-join': 'round' },
            paint: {
              'line-color': ['get', 'color'],
              'line-width': 3,
              'line-opacity': 0.9,
            },
          },
        ],
      },
      center: [105.3631, 21.0598], // Ba Vi Mountain default
      zoom: 13.4,
    });

    map.addControl(new maplibregl.NavigationControl({ showCompass: true }), 'bottom-right');
    map.addControl(new maplibregl.ScaleControl({ maxWidth: 110, unit: 'metric' }), 'bottom-left');

    map.on('click', (ev: maplibregl.MapMouseEvent) => {
      if (pickModeRef.current) {
        onMapPickWaypoint(ev.lngLat.lat, ev.lngLat.lng);
      }
    });

    mapRef.current = map;
    return () => {
      map.remove();
      mapRef.current = null;
    };
  }, []);

  // Update Route GeoJSON & fit bounds when route changes
  const lastFittedName = useRef<string>('');
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    const applyRoute = () => {
      const src = map.getSource('route-src') as maplibregl.GeoJSONSource | undefined;
      if (!src) return;

      if (!route || route.compressedPoints.length < 2) {
        src.setData({ type: 'FeatureCollection', features: [] });
        return;
      }

      src.setData({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            properties: {},
            geometry: {
              type: 'LineString',
              coordinates: route.compressedPoints.map((p) => [p.lon, p.lat]),
            },
          },
        ],
      });

      if (lastFittedName.current !== route.name) {
        lastFittedName.current = route.name;
        const b = route.bounds;
        map.fitBounds(
          [
            [b.minLon, b.minLat],
            [b.maxLon, b.maxLat],
          ],
          { padding: 48, duration: 750, maxZoom: 15.2 }
        );
      }
    };

    if (map.isStyleLoaded()) applyRoute();
    else map.once('load', applyRoute);
  }, [route]);

  // Update Multi-Track Replay polylines
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    const applyReplay = () => {
      const src = map.getSource('replay-src') as maplibregl.GeoJSONSource | undefined;
      if (!src) return;

      const features = replayTracks
        .filter((t) => t.samples.length >= 2)
        .map((t) => ({
          type: 'Feature' as const,
          properties: { color: t.color, name: t.name },
          geometry: {
            type: 'LineString' as const,
            coordinates: t.samples.map((s) => [s.lon, s.lat]),
          },
        }));

      src.setData({ type: 'FeatureCollection', features });

      if (features.length > 0 && !route) {
        const first = replayTracks[0].samples[0];
        map.flyTo({ center: [first.lon, first.lat], zoom: 13.8, duration: 600 });
      }
    };

    if (map.isStyleLoaded()) applyReplay();
    else map.once('load', applyReplay);
  }, [replayTracks]);

  // Render Dynamic HTML Markers (Self, Peers, Waypoints, Hover Scrub, Replay Heads)
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    markersRef.current.forEach((m) => m.remove());
    markersRef.current = [];

    const addPin = (lon: number, lat: number, html: string, borderColor: string) => {
      const el = document.createElement('div');
      el.className = 'peer-marker';
      el.style.borderColor = borderColor;
      el.innerHTML = html;
      const mk = new maplibregl.Marker({ element: el, anchor: 'center' })
        .setLngLat([lon, lat])
        .addTo(map);
      markersRef.current.push(mk);
    };

    // 1. Waypoints
    if (route?.waypoints) {
      route.waypoints.forEach((w: RouteWaypoint) => {
        const col = WPT_COLORS[w.iconType] || '#e2e8f0';
        addPin(w.lon, w.lat, `<span>&#9650; ${w.label} (${w.altM}m)</span>`, col);
      });
    }

    // 2. Elevation Chart Hover Point
    if (hoverPoint) {
      addPin(
        hoverPoint.lon,
        hoverPoint.lat,
        `<span>${Math.round(hoverPoint.ele)}m &bull; ${hoverPoint.gradePct.toFixed(0)}%</span>`,
        '#f8fafc'
      );
    }

    // 3. Self Tracker GPS
    if (status?.gps_fix && (status.lat !== 0 || status.lon !== 0)) {
      addPin(
        status.lon,
        status.lat,
        `<span style="color:#f59e0b">&#10148;</span><span>YOU ${Math.round(status.baro_alt)}m</span>`,
        '#f59e0b'
      );
    }

    // 4. Team Beacon Peers
    peers.forEach((p) => {
      if (p.lat === 0 && p.lon === 0) return;
      const sign = p.delta_alt_m >= 0 ? '+' : '';
      const col = p.sos ? '#ef4444' : p.stale ? '#94a3b8' : '#34d399';
      const prefix = p.sos ? 'SOS ' : '';
      const hopBadge = p.hops > 0 ? ' R1' : '';
      addPin(
        p.lon,
        p.lat,
        `<span>${prefix}${p.callsign} ${sign}${p.delta_alt_m}m${hopBadge}</span>`,
        col
      );
    });

    // 5. Synchronized Multi-Track Replay Heads
    if (replayTs !== null && replayTracks.length > 0) {
      replayTracks.forEach((tr) => {
        const pos = interpolatePositionAtTime(tr, replayTs);
        if (pos) {
          addPin(
            pos.lon,
            pos.lat,
            `<span>${tr.name} ${Math.round(pos.alt)}m</span>`,
            tr.color
          );
        }
      });
    }
  }, [route, hoverPoint, status, peers, replayTracks, replayTs]);

  const sosPeer = peers.find((p) => p.sos && !p.lost);

  return (
    <div class="map-stage" style={{ cursor: pickWaypointMode ? 'crosshair' : 'default' }}>
      <div id="tactical-map-canvas" ref={containerRef} class="map-canvas" />

      <div class="map-hud-top">
        <div class="hud-strip">
          <div class="hud-metric">
            <span class="hud-label">GPS / Sats</span>
            <span class="hud-val">
              {status ? (status.gps_fix ? `3D (${status.sats})` : `NO FIX (${status.sats})`) : '--'}
            </span>
          </div>
          <div class="hud-metric">
            <span class="hud-label">Baro Alt</span>
            <span class="hud-val">{status ? `${status.baro_alt.toFixed(1)} m` : '-- m'}</span>
          </div>
          <div class="hud-metric">
            <span class="hud-label">Speed</span>
            <span class="hud-val">{status ? `${status.speed_kmh.toFixed(1)} km/h` : '--'}</span>
          </div>
          <div class="hud-metric">
            <span class="hud-label">Team Online</span>
            <span class="hud-val">{peers.filter((p) => !p.lost).length} peers</span>
          </div>
          <div class="hud-metric">
            <span class="hud-label">Battery</span>
            <span class="hud-val">{status ? `${status.bat_pct}% (${status.bat_v.toFixed(2)}V)` : '--'}</span>
          </div>
        </div>
      </div>

      {(sosPeer || status?.sos) && (
        <div class="sos-banner">
          <span>
            {sosPeer
              ? `EMERGENCY SOS — ${sosPeer.callsign}: ${Math.round(sosPeer.dist_m)}m away (${
                  sosPeer.delta_alt_m >= 0 ? '+' : ''
                }${sosPeer.delta_alt_m}m, ${sosPeer.bearing} deg)`
              : 'LOCAL SOS BEACON ACTIVE — Broadcasting emergency coordinates every 2s'}
          </span>
        </div>
      )}
    </div>
  );
}

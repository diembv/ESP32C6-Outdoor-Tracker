import { useEffect, useRef, useState } from 'preact/hooks';
import * as maplibregl from 'maplibre-gl';
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import { fetchTileNetworkOrCache } from '../core/offline_tiles';
import type { GpxPoint, ParsedRoute, RouteWaypoint } from '../core/rdp_compiler';
import type { DeviceStatus, TeamPeer } from '../core/device_client';
import { interpolatePositionAtTime, type TrackAnalytics } from '../core/csv_to_gpx';

let protocolRegistered = false;

function ensureOfflineProtocol() {
  if (protocolRegistered) return;
  protocolRegistered = true;
  maplibregl.setWorkerUrl(maplibreWorkerUrl);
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
  const mapLoadedRef = useRef(false);
  const markersRef = useRef<maplibregl.Marker[]>([]);
  const pickModeRef = useRef(pickWaypointMode);
  pickModeRef.current = pickWaypointMode;

  const [is3d, setIs3d] = useState(false);
  const [exaggeration, setExaggeration] = useState(1.35);
  const [basemap, setBasemap] = useState<'topo' | 'satellite' | 'hybrid'>('topo');

  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;
    ensureOfflineProtocol();

    const map = new maplibregl.Map({
      container: containerRef.current,
      maxPitch: 85,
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
          'esri-sat': {
            type: 'raster',
            tiles: [
              'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
            ],
            tileSize: 256,
            maxzoom: 18,
            attribution: '&copy; Esri World Imagery',
          },
          'terrain-dem': {
            type: 'raster-dem',
            tiles: ['https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'],
            tileSize: 256,
            encoding: 'terrarium',
            maxzoom: 14,
          },
          'hillshade-dem': {
            type: 'raster-dem',
            tiles: ['https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'],
            tileSize: 256,
            encoding: 'terrarium',
            maxzoom: 14,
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
            id: 'satellite-layer',
            type: 'raster',
            source: 'esri-sat',
            layout: { visibility: 'none' },
            paint: {
              'raster-brightness-max': 0.95,
              'raster-contrast': 0.08,
            },
          },
          {
            id: 'opentopo-layer',
            type: 'raster',
            source: 'opentopo',
            paint: {
              'raster-brightness-max': 0.88,
              'raster-contrast': 0.12,
              'raster-opacity': 1,
            },
          },
          {
            id: 'terrain-hillshade',
            type: 'hillshade',
            source: 'hillshade-dem',
            layout: { visibility: 'none' },
            paint: {
              'hillshade-exaggeration': 0.42,
              'hillshade-shadow-color': '#0b1320',
              'hillshade-highlight-color': '#fff7e6',
              'hillshade-accent-color': '#1e293b',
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
            id: 'replay-casing',
            type: 'line',
            source: 'replay-src',
            layout: { 'line-cap': 'round', 'line-join': 'round' },
            paint: {
              'line-color': '#081018',
              'line-width': 6.5,
              'line-opacity': 0.85,
            },
          },
          {
            id: 'replay-lines',
            type: 'line',
            source: 'replay-src',
            layout: { 'line-cap': 'round', 'line-join': 'round' },
            paint: {
              'line-color': ['get', 'color'],
              'line-width': 3.8,
              'line-opacity': 0.95,
            },
          },
        ],
      },
      center: [105.3631, 21.0598], // Ba Vi Mountain default
      zoom: 13.4,
    });

    map.addControl(
      new maplibregl.NavigationControl({ showCompass: true, visualizePitch: true }),
      'bottom-right'
    );
    map.addControl(new maplibregl.ScaleControl({ maxWidth: 110, unit: 'metric' }), 'bottom-left');

    map.on('click', (ev: maplibregl.MapMouseEvent) => {
      if (pickModeRef.current) {
        onMapPickWaypoint(ev.lngLat.lat, ev.lngLat.lng);
      }
    });

    map.on('load', () => {
      mapLoadedRef.current = true;
    });

    mapRef.current = map;
    return () => {
      mapLoadedRef.current = false;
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

    if (mapLoadedRef.current) {
      applyRoute();
    } else {
      if (map.getSource('route-src')) applyRoute();
      map.once('load', applyRoute);
    }
  }, [route]);

  // Update Multi-Track Replay polylines
  const lastReplayKey = useRef<string>('');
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

      const replayKey = replayTracks.map((t) => `${t.name}:${t.samples.length}`).join('|');
      if (features.length > 0 && lastReplayKey.current !== replayKey) {
        lastReplayKey.current = replayKey;
        let minLon = Infinity;
        let maxLon = -Infinity;
        let minLat = Infinity;
        let maxLat = -Infinity;
        for (const t of replayTracks) {
          for (const s of t.samples) {
            if (s.lon < minLon) minLon = s.lon;
            if (s.lon > maxLon) maxLon = s.lon;
            if (s.lat < minLat) minLat = s.lat;
            if (s.lat > maxLat) maxLat = s.lat;
          }
        }
        if (Number.isFinite(minLon) && Number.isFinite(minLat)) {
          if (maxLon - minLon < 0.0005 && maxLat - minLat < 0.0005) {
            map.flyTo({ center: [minLon, minLat], zoom: 14.5, duration: 600 });
          } else {
            map.fitBounds(
              [
                [minLon, minLat],
                [maxLon, maxLat],
              ],
              { padding: 48, duration: 750, maxZoom: 15.5 }
            );
          }
        }
      } else if (features.length === 0) {
        lastReplayKey.current = '';
      }
    };

    if (mapLoadedRef.current) {
      applyReplay();
    } else {
      if (map.getSource('replay-src')) applyReplay();
      map.once('load', applyReplay);
    }
  }, [replayTracks]);

  // Toggle 3D Terrain, Sky & Camera Pitch
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    const apply3d = () => {
      if (!map.getSource('terrain-dem')) return;
      if (is3d) {
        map.setTerrain({ source: 'terrain-dem', exaggeration });
        try {
          map.setSky({
            'sky-color': '#1e3a5f',
            'horizon-color': '#87b5d6',
            'fog-color': '#9fb6c7',
            'sky-horizon-blend': 0.6,
            'horizon-fog-blend': 0.5,
            'fog-ground-blend': 0.25,
          });
        } catch {
          // Ignore if sky spec unsupported
        }
        if (map.getLayer('terrain-hillshade')) {
          map.setLayoutProperty('terrain-hillshade', 'visibility', 'visible');
        }
        if (map.getPitch() < 35) {
          map.easeTo({
            pitch: 60,
            bearing: map.getBearing() === 0 ? -25 : map.getBearing(),
            duration: 650,
          });
        }
      } else {
        map.setTerrain(null);
        if (map.getLayer('terrain-hillshade')) {
          map.setLayoutProperty(
            'terrain-hillshade',
            'visibility',
            basemap === 'satellite' ? 'visible' : 'none'
          );
        }
        if (map.getPitch() > 0 || map.getBearing() !== 0) {
          map.easeTo({ pitch: 0, bearing: 0, duration: 500 });
        }
      }
    };

    if (mapLoadedRef.current) apply3d();
    else map.once('load', apply3d);
  }, [is3d, exaggeration]);

  // Switch Basemap (Topo / Satellite / Hybrid)
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    const applyBasemap = () => {
      if (!map.getLayer('opentopo-layer') || !map.getLayer('satellite-layer')) return;
      if (basemap === 'topo') {
        map.setLayoutProperty('opentopo-layer', 'visibility', 'visible');
        map.setPaintProperty('opentopo-layer', 'raster-opacity', 1);
        map.setLayoutProperty('satellite-layer', 'visibility', 'none');
        if (map.getLayer('terrain-hillshade')) {
          map.setLayoutProperty('terrain-hillshade', 'visibility', is3d ? 'visible' : 'none');
        }
      } else if (basemap === 'satellite') {
        map.setLayoutProperty('satellite-layer', 'visibility', 'visible');
        map.setLayoutProperty('opentopo-layer', 'visibility', 'none');
        if (map.getLayer('terrain-hillshade')) {
          map.setLayoutProperty('terrain-hillshade', 'visibility', 'visible');
        }
      } else {
        // Hybrid: Esri Satellite + translucent OpenTopoMap contours & peaks
        map.setLayoutProperty('satellite-layer', 'visibility', 'visible');
        map.setLayoutProperty('opentopo-layer', 'visibility', 'visible');
        map.setPaintProperty('opentopo-layer', 'raster-opacity', 0.42);
        if (map.getLayer('terrain-hillshade')) {
          map.setLayoutProperty('terrain-hillshade', 'visibility', is3d ? 'visible' : 'none');
        }
      }
    };

    if (mapLoadedRef.current) applyBasemap();
    else map.once('load', applyBasemap);
  }, [basemap, is3d]);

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

        <div class="map-view-controls">
          <div class="hud-seg-group" title="Toggle 3D Mountain Terrain (Right-drag or Ctrl+drag to tilt & orbit)">
            <button
              id="btn-map-2d"
              class={`hud-seg-btn ${!is3d ? 'active' : ''}`}
              onClick={() => setIs3d(false)}
            >
              2D
            </button>
            <button
              id="btn-map-3d"
              class={`hud-seg-btn ${is3d ? 'active-3d' : ''}`}
              onClick={() => setIs3d(true)}
            >
              3D
            </button>
          </div>

          <div class="hud-seg-group" title="Switch Map Layer">
            <button
              id="btn-layer-topo"
              class={`hud-seg-btn ${basemap === 'topo' ? 'active' : ''}`}
              onClick={() => setBasemap('topo')}
            >
              Topo
            </button>
            <button
              id="btn-layer-sat"
              class={`hud-seg-btn ${basemap === 'satellite' ? 'active' : ''}`}
              onClick={() => setBasemap('satellite')}
            >
              Sat
            </button>
            <button
              id="btn-layer-hybrid"
              class={`hud-seg-btn ${basemap === 'hybrid' ? 'active' : ''}`}
              onClick={() => setBasemap('hybrid')}
            >
              Hybrid
            </button>
          </div>

          {is3d && (
            <div class="hud-seg-group" title="3D Terrain Vertical Exaggeration">
              {[1.0, 1.35, 1.8].map((ex) => (
                <button
                  key={ex}
                  class={`hud-seg-btn ${exaggeration === ex ? 'active-3d' : ''}`}
                  onClick={() => setExaggeration(ex)}
                >
                  {ex}x
                </button>
              ))}
            </div>
          )}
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

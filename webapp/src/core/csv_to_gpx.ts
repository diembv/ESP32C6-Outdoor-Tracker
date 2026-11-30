/**
 * @file csv_to_gpx.ts
 * @brief Compact CSV (ts,lat,lon,alt) & GPX track parser, Strava/Garmin GPX 1.1 exporter,
 *        and mountaineering analytics (Moving Time, Elevation Gain, VAM) for Multi-Track Replay.
 */

import { haversineMeters } from './rdp_compiler';

export interface TrackSample {
  ts: number; // Unix epoch seconds
  lat: number;
  lon: number;
  alt: number;
  speedKmh: number;
}

export interface TrackAnalytics {
  name: string;
  color: string;
  samples: TrackSample[];
  distanceKm: number;
  totalDurationS: number;
  movingTimeS: number;
  stoppedTimeS: number;
  avgMovingSpeedKmh: number;
  elevGainM: number;
  elevLossM: number;
  minAltM: number;
  maxAltM: number;
  vamMh: number; // Vertical Ascent in Meters / hour
  startTs: number;
  endTs: number;
}

export const REPLAY_PALETTE = [
  '#38bdf8',
  '#34d399',
  '#f59e0b',
  '#f87171',
  '#2dd4bf',
  '#fb923c',
  '#60a5fa',
  '#facc15',
];

export function parseCsvTrack(csvText: string, trackName = 'Track', color = '#38bdf8'): TrackAnalytics {
  const lines = csvText.trim().split(/\r?\n/);
  const raw: Array<{ ts: number; lat: number; lon: number; alt: number }> = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || /^ts\b/i.test(trimmed)) continue;
    const cols = trimmed.split(',');
    if (cols.length < 3) continue;
    const ts = parseFloat(cols[0]);
    const lat = parseFloat(cols[1]);
    const lon = parseFloat(cols[2]);
    const alt = cols.length >= 4 ? parseFloat(cols[3]) : 0;
    if (!Number.isFinite(ts) || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    if (lat === 0 && lon === 0) continue;
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) continue;
    raw.push({ ts, lat, lon, alt: Number.isFinite(alt) ? alt : 0 });
  }

  raw.sort((a, b) => a.ts - b.ts);
  return computeTrackAnalytics(raw, trackName.replace(/\.(csv|gpx)$/i, ''), color);
}

export function parseGpxAsTrack(gpxText: string, trackName = 'Track', color = '#34d399'): TrackAnalytics {
  const doc = new DOMParser().parseFromString(gpxText, 'text/xml');
  const title = doc.querySelector('trk > name')?.textContent?.trim() || trackName.replace(/\.gpx$/i, '');
  const nodes = Array.from(doc.querySelectorAll('trkpt, rtept'));
  const raw: Array<{ ts: number; lat: number; lon: number; alt: number }> = [];

  const baseEpoch = Math.floor(Date.now() / 1000) - nodes.length * 5;
  nodes.forEach((n, idx) => {
    const lat = parseFloat(n.getAttribute('lat') || '');
    const lon = parseFloat(n.getAttribute('lon') || '');
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
    const alt = parseFloat(n.querySelector('ele')?.textContent || '0') || 0;
    const tStr = n.querySelector('time')?.textContent;
    const parsedMs = tStr ? Date.parse(tStr) : NaN;
    const ts = Number.isFinite(parsedMs) ? parsedMs / 1000 : baseEpoch + idx * 5;
    raw.push({ ts, lat, lon, alt });
  });

  raw.sort((a, b) => a.ts - b.ts);
  return computeTrackAnalytics(raw, title, color);
}

function computeTrackAnalytics(
  raw: Array<{ ts: number; lat: number; lon: number; alt: number }>,
  name: string,
  color: string
): TrackAnalytics {
  if (raw.length === 0) {
    throw new Error(`No valid GPS samples found in ${name}`);
  }

  const samples: TrackSample[] = [];
  let distM = 0;
  let movingTimeS = 0;
  let elevGainM = 0;
  let elevLossM = 0;
  let minAltM = raw[0].alt;
  let maxAltM = raw[0].alt;
  let refAlt = raw[0].alt;

  for (let i = 0; i < raw.length; i++) {
    const cur = raw[i];
    let speedKmh = 0;

    if (i > 0) {
      const prev = raw[i - 1];
      const dM = haversineMeters(prev.lat, prev.lon, cur.lat, cur.lon);
      const dtS = Math.max(0, cur.ts - prev.ts);
      distM += dM;
      if (dtS > 0 && dtS < 300) {
        speedKmh = (dM / dtS) * 3.6;
        if (speedKmh >= 0.6) {
          movingTimeS += dtS;
        }
      }
    }

    if (cur.alt < minAltM) minAltM = cur.alt;
    if (cur.alt > maxAltM) maxAltM = cur.alt;
    if (Math.abs(cur.alt - refAlt) >= 2.0) {
      if (cur.alt > refAlt) elevGainM += cur.alt - refAlt;
      else elevLossM += refAlt - cur.alt;
      refAlt = cur.alt;
    }

    samples.push({ ...cur, speedKmh });
  }

  const startTs = samples[0].ts;
  const endTs = samples[samples.length - 1].ts;
  const totalDurationS = Math.max(0, endTs - startTs);
  const stoppedTimeS = Math.max(0, totalDurationS - movingTimeS);
  const distanceKm = distM / 1000;
  const avgMovingSpeedKmh = movingTimeS > 0 ? distanceKm / (movingTimeS / 3600) : 0;
  const vamMh = movingTimeS > 60 ? elevGainM / (movingTimeS / 3600) : 0;

  return {
    name,
    color,
    samples,
    distanceKm,
    totalDurationS,
    movingTimeS,
    stoppedTimeS,
    avgMovingSpeedKmh,
    elevGainM: Math.round(elevGainM),
    elevLossM: Math.round(elevLossM),
    minAltM: Math.round(minAltM),
    maxAltM: Math.round(maxAltM),
    vamMh: Math.round(vamMh),
    startTs,
    endTs,
  };
}

export function interpolatePositionAtTime(
  track: TrackAnalytics,
  ts: number
): { lat: number; lon: number; alt: number; speedKmh: number } | null {
  const pts = track.samples;
  if (!pts.length) return null;
  if (ts <= pts[0].ts) return pts[0];
  if (ts >= pts[pts.length - 1].ts) return pts[pts.length - 1];

  // Binary search
  let lo = 0;
  let hi = pts.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (pts[mid].ts <= ts) lo = mid;
    else hi = mid;
  }

  const a = pts[lo];
  const b = pts[hi];
  const span = b.ts - a.ts;
  const f = span > 0 ? (ts - a.ts) / span : 0;
  return {
    lat: a.lat + (b.lat - a.lat) * f,
    lon: a.lon + (b.lon - a.lon) * f,
    alt: a.alt + (b.alt - a.alt) * f,
    speedKmh: a.speedKmh + (b.speedKmh - a.speedKmh) * f,
  };
}

export function exportTrackToGpx11(track: TrackAnalytics): string {
  const esc = (s: string) => s.replace(/[<>&"']/g, '');
  const body = track.samples
    .map((p) => {
      const iso = p.ts > 946684800 ? new Date(p.ts * 1000).toISOString() : new Date().toISOString();
      return `      <trkpt lat="${p.lat.toFixed(6)}" lon="${p.lon.toFixed(6)}"><ele>${p.alt.toFixed(1)}</ele><time>${iso}</time></trkpt>`;
    })
    .join('\n');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gpx version="1.1" creator="ESP32 Outdoor Tracker Companion" xmlns="http://www.topografix.com/GPX/1/1">',
    '  <trk>',
    `    <name>${esc(track.name)}</name>`,
    '    <trkseg>',
    body,
    '    </trkseg>',
    '  </trk>',
    '</gpx>',
  ].join('\n');
}

export async function shareOrDownloadGpx(track: TrackAnalytics): Promise<void> {
  const gpx = exportTrackToGpx11(track);
  const fileName = `${track.name.replace(/[^a-zA-Z0-9_-]/g, '_')}.gpx`;
  const blob = new Blob([gpx], { type: 'application/gpx+xml' });

  if (typeof navigator !== 'undefined' && navigator.canShare) {
    const file = new File([blob], fileName, { type: 'application/gpx+xml' });
    if (navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ title: track.name, files: [file] });
        return;
      } catch {
        // User cancelled or fallback to download
      }
    }
  }

  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

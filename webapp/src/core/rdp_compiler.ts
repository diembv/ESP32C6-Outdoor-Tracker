/**
 * @file rdp_compiler.ts
 * @brief Browser-native GPX parser, Elevation/Grade analyzer, Ramer-Douglas-Peucker (RDP)
 *        compressor, and 96-byte RouteHeader (.bin) encoder/decoder matching src/route_nav.h.
 */

export type WaypointIconType = 0 | 1 | 2 | 3 | 4; // 0=Generic, 1=Summit, 2=Camp, 3=Water, 4=Danger

export interface GpxPoint {
  lat: number;
  lon: number;
  ele: number;
  timeMs?: number;
  cumDistKm: number;
  gradePct: number;
}

export interface RouteWaypoint {
  lat: number;
  lon: number;
  altM: number;
  iconType: WaypointIconType;
  label: string; // max 20 ASCII chars
}

export interface ParsedRoute {
  name: string;
  rawPoints: GpxPoint[];
  compressedPoints: GpxPoint[];
  waypoints: RouteWaypoint[];
  totalDistKm: number;
  elevGainM: number;
  elevLossM: number;
  minEleM: number;
  maxEleM: number;
  bounds: {
    minLat: number;
    maxLat: number;
    minLon: number;
    maxLon: number;
  };
}

export function stripVietnameseAccents(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .replace(/[^\x20-\x7E]/g, '');
}

export function haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371000;
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function perpendicularDistanceMeters(p: GpxPoint, a: GpxPoint, b: GpxPoint): number {
  const midLat = ((a.lat + b.lat + p.lat) / 3) * (Math.PI / 180);
  const kx = 111320 * Math.cos(midLat);
  const ky = 111320;

  const x = (p.lon - a.lon) * kx;
  const y = (p.lat - a.lat) * ky;
  const x2 = (b.lon - a.lon) * kx;
  const y2 = (b.lat - a.lat) * ky;

  const lenSq = x2 * x2 + y2 * y2;
  if (lenSq < 1e-9) return Math.hypot(x, y);

  const t = Math.max(0, Math.min(1, (x * x2 + y * y2) / lenSq));
  return Math.hypot(x - t * x2, y - t * y2);
}

export function ramerDouglasPeucker(points: GpxPoint[], epsilonMeters: number): GpxPoint[] {
  if (points.length < 3) return points.slice();

  // Iterative stack-based RDP to avoid call-stack overflow on 20k+ point tracks
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const stack: Array<[number, number]> = [[0, points.length - 1]];

  while (stack.length > 0) {
    const [start, end] = stack.pop()!;
    let dMax = 0;
    let index = start;

    for (let i = start + 1; i < end; i++) {
      const d = perpendicularDistanceMeters(points[i], points[start], points[end]);
      if (d > dMax) {
        dMax = d;
        index = i;
      }
    }

    if (dMax > epsilonMeters && index > start && index < end) {
      keep[index] = 1;
      stack.push([start, index], [index, end]);
    }
  }

  return points.filter((_, idx) => keep[idx] === 1);
}

export function parseGpxXml(xmlText: string, fallbackName = 'Mountain Route', epsilonM = 5): ParsedRoute {
  const doc = new DOMParser().parseFromString(xmlText, 'text/xml');
  const nameEl = doc.querySelector('trk > name, rte > name, metadata > name');
  const rawName = nameEl?.textContent?.trim() || fallbackName.replace(/\.gpx$/i, '');
  const cleanName = stripVietnameseAccents(rawName).slice(0, 31) || 'Active Route';

  const ptNodes = Array.from(doc.querySelectorAll('trkpt, rtept'));
  const rawPoints: GpxPoint[] = [];

  let cumDistM = 0;
  let elevGainM = 0;
  let elevLossM = 0;
  let minEleM = Infinity;
  let maxEleM = -Infinity;
  let lastEleRef: number | null = null;

  for (const node of ptNodes) {
    const lat = parseFloat(node.getAttribute('lat') || '');
    const lon = parseFloat(node.getAttribute('lon') || '');
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;

    const eleText = node.querySelector('ele')?.textContent;
    const ele = eleText ? parseFloat(eleText) : 0;
    const timeText = node.querySelector('time')?.textContent;
    const timeMs = timeText ? Date.parse(timeText) : undefined;

    let gradePct = 0;
    if (rawPoints.length > 0) {
      const prev = rawPoints[rawPoints.length - 1];
      const segM = haversineMeters(prev.lat, prev.lon, lat, lon);
      cumDistM += segM;
      if (segM > 3) {
        gradePct = ((ele - prev.ele) / segM) * 100;
      }
    }

    if (Number.isFinite(ele)) {
      if (ele < minEleM) minEleM = ele;
      if (ele > maxEleM) maxEleM = ele;
      if (lastEleRef === null) {
        lastEleRef = ele;
      } else if (Math.abs(ele - lastEleRef) >= 2.5) {
        if (ele > lastEleRef) elevGainM += ele - lastEleRef;
        else elevLossM += lastEleRef - ele;
        lastEleRef = ele;
      }
    }

    rawPoints.push({
      lat,
      lon,
      ele: Number.isFinite(ele) ? ele : 0,
      timeMs: Number.isFinite(timeMs) ? timeMs : undefined,
      cumDistKm: cumDistM / 1000,
      gradePct: Math.max(-45, Math.min(45, gradePct)),
    });
  }

  if (rawPoints.length < 2) {
    throw new Error('GPX file contains fewer than 2 valid track points');
  }

  // Extract embedded <wpt> waypoints if present
  const waypoints: RouteWaypoint[] = [];
  for (const w of Array.from(doc.querySelectorAll('wpt')).slice(0, 24)) {
    const lat = parseFloat(w.getAttribute('lat') || '');
    const lon = parseFloat(w.getAttribute('lon') || '');
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const altM = Math.round(parseFloat(w.querySelector('ele')?.textContent || '0') || 0);
    const label = stripVietnameseAccents(w.querySelector('name')?.textContent?.trim() || 'WPT')
      .toUpperCase()
      .slice(0, 20);
    let iconType: WaypointIconType = 0;
    if (/SUMMIT|DINH|PEAK/i.test(label)) iconType = 1;
    else if (/CAMP|LAN|HUT|SHELTER/i.test(label)) iconType = 2;
    else if (/WATER|SUOI|THAC|STREAM/i.test(label)) iconType = 3;
    else if (/DANGER|CLIFF|NGUY/i.test(label)) iconType = 4;

    waypoints.push({ lat, lon, altM, iconType, label });
  }

  const compressedPoints = ramerDouglasPeucker(rawPoints, epsilonM);
  const bounds = computeBounds(compressedPoints);

  return {
    name: cleanName,
    rawPoints,
    compressedPoints,
    waypoints,
    totalDistKm: cumDistM / 1000,
    elevGainM: Math.round(elevGainM),
    elevLossM: Math.round(elevLossM),
    minEleM: Number.isFinite(minEleM) ? Math.round(minEleM) : 0,
    maxEleM: Number.isFinite(maxEleM) ? Math.round(maxEleM) : 0,
    bounds,
  };
}

export function computeBounds(pts: Array<{ lat: number; lon: number }>) {
  let minLat = 90;
  let maxLat = -90;
  let minLon = 180;
  let maxLon = -180;
  for (const p of pts) {
    if (p.lat < minLat) minLat = p.lat;
    if (p.lat > maxLat) maxLat = p.lat;
    if (p.lon < minLon) minLon = p.lon;
    if (p.lon > maxLon) maxLon = p.lon;
  }
  return { minLat, maxLat, minLon, maxLon };
}

/**
 * Encodes compressed points + optional waypoints into the exact 96-byte RouteHeader
 * binary format consumed by ESP32 route_nav.cpp.
 */
export function encodeRouteBinary(
  name: string,
  points: Array<{ lat: number; lon: number }>,
  waypoints: RouteWaypoint[] = []
): ArrayBuffer {
  const HEADER_SIZE = 96;
  const POINT_SIZE = 8;
  const WPT_SIZE = 32;

  const wptCount = Math.min(waypoints.length, 64);
  const version = wptCount > 0 ? 2 : 1;
  const totalBytes = HEADER_SIZE + points.length * POINT_SIZE + wptCount * WPT_SIZE;

  const buf = new ArrayBuffer(totalBytes);
  const dv = new DataView(buf);
  const u8 = new Uint8Array(buf);

  // Magic "ROUT"
  u8[0] = 0x52;
  u8[1] = 0x4f;
  u8[2] = 0x55;
  u8[3] = 0x54;

  let distKm = 0;
  for (let i = 1; i < points.length; i++) {
    distKm += haversineMeters(points[i - 1].lat, points[i - 1].lon, points[i].lat, points[i].lon) / 1000;
  }
  const b = computeBounds(points);

  dv.setUint16(4, version, true);
  dv.setUint16(6, wptCount, true);
  dv.setUint32(8, points.length, true);
  dv.setFloat32(12, distKm, true);
  dv.setFloat32(16, b.minLat, true);
  dv.setFloat32(20, b.maxLat, true);
  dv.setFloat32(24, b.minLon, true);
  dv.setFloat32(28, b.maxLon, true);

  const cleanName = stripVietnameseAccents(name).slice(0, 31);
  for (let i = 0; i < cleanName.length; i++) {
    u8[32 + i] = cleanName.charCodeAt(i);
  }

  let offset = HEADER_SIZE;
  for (let i = 0; i < points.length; i++) {
    dv.setFloat32(offset, points[i].lat, true);
    dv.setFloat32(offset + 4, points[i].lon, true);
    offset += POINT_SIZE;
  }

  for (let i = 0; i < wptCount; i++) {
    const w = waypoints[i];
    dv.setFloat32(offset, w.lat, true);
    dv.setFloat32(offset + 4, w.lon, true);
    dv.setInt16(offset + 8, Math.max(-1000, Math.min(9000, Math.round(w.altM))), true);
    dv.setUint8(offset + 10, w.iconType);
    const lbl = stripVietnameseAccents(w.label).toUpperCase().slice(0, 20);
    for (let c = 0; c < lbl.length; c++) {
      u8[offset + 11 + c] = lbl.charCodeAt(c);
    }
    offset += WPT_SIZE;
  }

  return buf;
}

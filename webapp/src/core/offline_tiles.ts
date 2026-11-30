/**
 * @file offline_tiles.ts
 * @brief IndexedDB Topographic Tile Cache & MapLibre GL custom protocol (`idb-topo://`)
 *        for offline contour maps in zero-4G mountain environments.
 */

const DB_NAME = 'outdoor_tracker_topo_v1';
const STORE_NAME = 'tiles';
const TILE_SERVERS = [
  'https://a.tile.opentopomap.org',
  'https://b.tile.opentopomap.org',
  'https://c.tile.opentopomap.org',
];

interface StoredTile {
  key: string; // `${z}/${x}/${y}`
  blob: ArrayBuffer;
  savedAt: number;
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openTileDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

export async function getCachedTile(key: string): Promise<ArrayBuffer | null> {
  try {
    const db = await openTileDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(key);
      req.onsuccess = () => {
        const rec = req.result as StoredTile | undefined;
        resolve(rec ? rec.blob : null);
      };
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function putCachedTile(key: string, blob: ArrayBuffer): Promise<void> {
  try {
    const db = await openTileDb();
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put({ key, blob, savedAt: Date.now() } satisfies StoredTile);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {
    // Ignore storage quota errors
  }
}

export async function getTileCacheStats(): Promise<{ count: number; totalBytes: number }> {
  try {
    const db = await openTileDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.getAll();
      req.onsuccess = () => {
        const items = (req.result as StoredTile[]) || [];
        const totalBytes = items.reduce((acc, it) => acc + (it.blob?.byteLength || 0), 0);
        resolve({ count: items.length, totalBytes });
      };
      req.onerror = () => resolve({ count: 0, totalBytes: 0 });
    });
  } catch {
    return { count: 0, totalBytes: 0 };
  }
}

export async function clearTileCache(): Promise<void> {
  const db = await openTileDb();
  await new Promise<void>((resolve) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
  });
}

function lon2tile(lon: number, z: number): number {
  return Math.floor(((lon + 180) / 360) * (1 << z));
}

function lat2tile(lat: number, z: number): number {
  const rad = (lat * Math.PI) / 180;
  return Math.floor(
    ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * (1 << z)
  );
}

export function listTilesForBounds(
  bounds: { minLat: number; maxLat: number; minLon: number; maxLon: number },
  bufferKm = 2.0,
  minZoom = 12,
  maxZoom = 15
): Array<{ z: number; x: number; y: number; key: string }> {
  const dLat = bufferKm / 111.32;
  const midLatRad = (((bounds.minLat + bounds.maxLat) * 0.5) * Math.PI) / 180;
  const dLon = bufferKm / (111.32 * Math.max(0.2, Math.cos(midLatRad)));

  const sLat = Math.max(-85, bounds.minLat - dLat);
  const nLat = Math.min(85, bounds.maxLat + dLat);
  const wLon = Math.max(-180, bounds.minLon - dLon);
  const eLon = Math.min(180, bounds.maxLon + dLon);

  const tiles: Array<{ z: number; x: number; y: number; key: string }> = [];
  for (let z = minZoom; z <= maxZoom; z++) {
    const xMin = lon2tile(wLon, z);
    const xMax = lon2tile(eLon, z);
    const yMin = lat2tile(nLat, z);
    const yMax = lat2tile(sLat, z);

    for (let x = xMin; x <= xMax; x++) {
      for (let y = yMin; y <= yMax; y++) {
        if (tiles.length >= 600) return tiles; // Cap batch size to respect public tile servers
        tiles.push({ z, x, y, key: `${z}/${x}/${y}` });
      }
    }
  }
  return tiles;
}

export async function fetchTileNetworkOrCache(key: string): Promise<ArrayBuffer> {
  const cached = await getCachedTile(key);
  if (cached) return cached;

  const idx = Math.abs(key.split('').reduce((a, c) => a + c.charCodeAt(0), 0)) % TILE_SERVERS.length;
  const url = `${TILE_SERVERS[idx]}/${key}.png`;
  const res = await fetch(url, { mode: 'cors' });
  if (!res.ok) throw new Error(`Tile HTTP ${res.status}`);
  const buf = await res.arrayBuffer();
  await putCachedTile(key, buf);
  return buf;
}

export async function downloadTilesForOffline(
  bounds: { minLat: number; maxLat: number; minLon: number; maxLon: number },
  onProgress: (done: number, total: number, cachedBytes: number) => void
): Promise<{ downloaded: number; total: number }> {
  const list = listTilesForBounds(bounds, 2.0, 12, 15);
  let done = 0;
  let bytes = 0;
  onProgress(0, list.length, 0);

  // Small concurrency (3 workers) to be polite to OpenTopoMap
  const queue = list.slice();
  const workers = Array.from({ length: 3 }, async () => {
    while (queue.length > 0) {
      const item = queue.shift()!;
      try {
        const buf = await fetchTileNetworkOrCache(item.key);
        bytes += buf.byteLength;
      } catch {
        // Ignore transient tile error
      }
      done++;
      onProgress(done, list.length, bytes);
    }
  });

  await Promise.all(workers);
  return { downloaded: done, total: list.length };
}

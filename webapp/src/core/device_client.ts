/**
 * @file device_client.ts
 * @brief Unified Device Communication Layer supporting:
 *        1. Wi-Fi Sync HTTP REST + Web OTA (`http://192.168.4.1`)
 *        2. Web Bluetooth GATT (`6E400001-B5A3-F393-E0A9-E50E24DCCA9E`)
 *        3. Interactive Mountain Simulation Mode (Ba Vi / Nhiu Co San)
 */

import { haversineMeters } from './rdp_compiler';

export type ConnectionMode = 'disconnected' | 'wifi' | 'ble' | 'demo';

export interface DeviceStatus {
  board: string;
  fw_build: string;
  ota_part: string;
  bat_v: number;
  bat_pct: number;
  gps_fix: boolean;
  sats: number;
  lat: number;
  lon: number;
  speed_kmh: number;
  course_deg: number;
  baro_alt: number;
  sd_ok: boolean;
  sd_free_mb: number;
  route_name: string;
  logging: boolean;
  sos: boolean;
  activity_mode?: 'hike' | 'bike';
  uptime_s?: number;
}

export interface TeamPeer {
  node_id: number;
  callsign: string;
  lat: number;
  lon: number;
  alt_m: number;
  delta_alt_m: number;
  dist_m: number;
  bearing: number;
  bat_pct: number;
  rssi: number;
  hops: number;
  age_s: number;
  sos: boolean;
  stale: boolean;
  lost: boolean;
}

export interface SdFileEntry {
  name: string;
  size: number;
  mtime: number;
}

export interface TeamConfigData {
  enabled: boolean;
  team_id: number;
  node_id: number;
  callsign: string;
  alert_dist_m: number;
}

const BLE_SVC_UUID = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
const BLE_CHAR_TELEM_UUID = '6e400002-b5a3-f393-e0a9-e50e24dcca9e';
const BLE_CHAR_PEERS_UUID = '6e400003-b5a3-f393-e0a9-e50e24dcca9e';
const BLE_CHAR_CTRL_UUID = '6e400004-b5a3-f393-e0a9-e50e24dcca9e';

export class TrackerDeviceClient {
  public mode: ConnectionMode = 'disconnected';
  public wifiBaseUrl = 'http://192.168.4.1';

  private bleDevice: any = null;
  private ctrlChar: any = null;
  private pollTimer: number | null = null;
  private demoTick = 0;

  private lastStatus: DeviceStatus | null = null;
  private lastPeers: TeamPeer[] = [];
  private demoLogs: Array<{ entry: SdFileEntry; csv: string }> = [];
  private demoRoutes: SdFileEntry[] = [
    { name: 'active.bin', size: 1336, mtime: 1764489000 },
    { name: 'nhiu_co_san_summit.bin', size: 3840, mtime: 1764400000 },
  ];
  private demoTeamCfg: TeamConfigData = {
    enabled: true,
    team_id: 1024,
    node_id: 1,
    callsign: 'DIEM',
    alert_dist_m: 250,
  };

  private onUpdate: (status: DeviceStatus | null, peers: TeamPeer[], mode: ConnectionMode) => void;

  constructor(
    onUpdate: (status: DeviceStatus | null, peers: TeamPeer[], mode: ConnectionMode) => void
  ) {
    this.onUpdate = onUpdate;
    this.seedDemoLogs();
  }

  private seedDemoLogs() {
    const t0 = 1764480000;
    const mkCsv = (latOffset: number, lonOffset: number, altBase: number, climbRate: number) => {
      const rows = ['ts,lat,lon,alt'];
      for (let i = 0; i < 120; i++) {
        const ts = t0 + i * 15;
        const lat = 21.0585 + i * 0.00016 + Math.sin(i * 0.12) * 0.00018 + latOffset;
        const lon = 105.359 + i * 0.00011 + Math.cos(i * 0.1) * 0.00015 + lonOffset;
        const alt = altBase + i * climbRate + Math.sin(i * 0.25) * 3.5;
        rows.push(`${ts},${lat.toFixed(6)},${lon.toFixed(6)},${alt.toFixed(1)}`);
      }
      return rows.join('\n');
    };

    const csv1 = mkCsv(0, 0, 420, 6.4);
    const csv2 = mkCsv(-0.0004, 0.0003, 415, 6.1);
    this.demoLogs = [
      { entry: { name: '20261129_073012_DIEM.csv', size: csv1.length, mtime: t0 + 1800 }, csv: csv1 },
      { entry: { name: '20261129_073012_NAM.csv', size: csv2.length, mtime: t0 + 1800 }, csv: csv2 },
    ];
  }

  public disconnect() {
    if (this.pollTimer !== null) {
      window.clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.bleDevice?.gatt?.connected) {
      try {
        this.bleDevice.gatt.disconnect();
      } catch {
        // Ignore
      }
    }
    this.bleDevice = null;
    this.ctrlChar = null;
    this.mode = 'disconnected';
    this.lastStatus = null;
    this.lastPeers = [];
    this.onUpdate(null, [], this.mode);
  }

  // ── 1. Wi-Fi Sync HTTP Mode ──────────────────────────────────────────────────
  public async connectWifi(baseUrl = 'http://192.168.4.1'): Promise<void> {
    this.disconnect();
    this.wifiBaseUrl = baseUrl.replace(/\/+$/, '');
    const st = await this.fetchJson<DeviceStatus>('/api/status');
    this.mode = 'wifi';
    this.lastStatus = st;
    try {
      const pr = await this.fetchJson<{ peers: TeamPeer[] }>('/api/team/peers');
      this.lastPeers = pr.peers || [];
    } catch {
      this.lastPeers = [];
    }
    this.onUpdate(this.lastStatus, this.lastPeers, this.mode);

    this.pollTimer = window.setInterval(async () => {
      if (this.mode !== 'wifi') return;
      try {
        const s = await this.fetchJson<DeviceStatus>('/api/status');
        const p = await this.fetchJson<{ peers: TeamPeer[] }>('/api/team/peers');
        this.lastStatus = s;
        this.lastPeers = p.peers || [];
        this.onUpdate(this.lastStatus, this.lastPeers, this.mode);
      } catch {
        // Keep last snapshot during brief hiccups
      }
    }, 2000);
  }

  // ── 2. Web Bluetooth (NimBLE GATT) Mode ──────────────────────────────────────
  public async connectBle(): Promise<void> {
    const navBle = (navigator as any).bluetooth;
    if (!navBle) {
      throw new Error('Web Bluetooth is not supported in this browser (use Chrome on Android/Desktop).');
    }

    this.disconnect();
    const device = await navBle.requestDevice({
      filters: [{ services: [BLE_SVC_UUID] }, { namePrefix: 'OutdoorTracker' }],
      optionalServices: [BLE_SVC_UUID],
    });

    device.addEventListener('gattserverdisconnected', () => {
      if (this.mode === 'ble') this.disconnect();
    });

    const server = await device.gatt.connect();
    const service = await server.getPrimaryService(BLE_SVC_UUID);

    const telemChar = await service.getCharacteristic(BLE_CHAR_TELEM_UUID);
    this.ctrlChar = await service.getCharacteristic(BLE_CHAR_CTRL_UUID);

    let peersChar: any = null;
    try {
      peersChar = await service.getCharacteristic(BLE_CHAR_PEERS_UUID);
    } catch {
      peersChar = null;
    }

    this.bleDevice = device;
    this.mode = 'ble';

    telemChar.addEventListener('characteristicvaluechanged', (ev: any) => {
      const dv: DataView = ev.target.value;
      this.decodeBleTelemetry(dv);
      this.onUpdate(this.lastStatus, this.lastPeers, this.mode);
    });
    await telemChar.startNotifications();

    if (peersChar) {
      peersChar.addEventListener('characteristicvaluechanged', (ev: any) => {
        const dv: DataView = ev.target.value;
        this.decodeBlePeers(dv);
        this.onUpdate(this.lastStatus, this.lastPeers, this.mode);
      });
      await peersChar.startNotifications();
      try {
        const initPeers = await peersChar.readValue();
        this.decodeBlePeers(initPeers);
      } catch {
        // Ignore empty initial read
      }
    }
  }

  private decodeBleTelemetry(dv: DataView) {
    if (dv.byteLength < 24) return;
    const lat = dv.getInt32(0, true) / 1e7;
    const lon = dv.getInt32(4, true) / 1e7;
    const baro_alt = dv.getInt32(8, true) / 10;
    const speed_kmh = (dv.getUint16(12, true) / 100) * 3.6;
    const course_deg = dv.getUint16(14, true) / 10;
    const sats = dv.getUint8(16);
    const bat_pct = dv.getUint8(18);
    const flags = dv.getUint8(19);
    const uptime_s = dv.getUint32(20, true);

    this.lastStatus = {
      board: this.bleDevice?.name || 'OutdoorTracker (BLE)',
      fw_build: 'NimBLE GATT Live',
      ota_part: 'ble',
      bat_v: +(3.3 + (bat_pct / 100) * 0.88).toFixed(2),
      bat_pct,
      gps_fix: (flags & 0x01) !== 0,
      sats,
      lat,
      lon,
      speed_kmh,
      course_deg,
      baro_alt,
      sd_ok: true,
      sd_free_mb: 0,
      route_name: 'Active on Device',
      logging: (flags & 0x02) !== 0,
      sos: (flags & 0x10) !== 0,
      activity_mode: (flags & 0x20) !== 0 ? 'bike' : 'hike',
      uptime_s,
    };
  }

  private decodeBlePeers(dv: DataView) {
    const REC_SIZE = 20;
    const count = Math.floor(dv.byteLength / REC_SIZE);
    const myLat = this.lastStatus?.lat || 0;
    const myLon = this.lastStatus?.lon || 0;
    const myAlt = this.lastStatus?.baro_alt || 0;

    const list: TeamPeer[] = [];
    for (let i = 0; i < count; i++) {
      const off = i * REC_SIZE;
      const node_id = dv.getUint8(off);
      const flags = dv.getUint8(off + 1);
      let cs = '';
      for (let c = 0; c < 6; c++) {
        const code = dv.getUint8(off + 2 + c);
        if (code > 32 && code < 127) cs += String.fromCharCode(code);
      }
      const lat = dv.getInt32(off + 8, true) / 1e7;
      const lon = dv.getInt32(off + 12, true) / 1e7;
      const alt_m = dv.getInt16(off + 16, true);
      const bat_pct = dv.getUint8(off + 18);
      const age_s = dv.getUint8(off + 19);

      const dist_m = myLat !== 0 ? haversineMeters(myLat, myLon, lat, lon) : 0;
      list.push({
        node_id,
        callsign: cs || `N${node_id}`,
        lat,
        lon,
        alt_m,
        delta_alt_m: Math.round(alt_m - myAlt),
        dist_m,
        bearing: 0,
        bat_pct,
        rssi: -75,
        hops: 0,
        age_s,
        sos: (flags & 0x01) !== 0,
        stale: (flags & 0x10) !== 0,
        lost: (flags & 0x20) !== 0,
      });
    }
    this.lastPeers = list;
  }

  // ── 3. Interactive Mountain Demo Mode ────────────────────────────────────────
  public startDemoMode() {
    this.disconnect();
    this.mode = 'demo';
    this.demoTick = 0;

    const step = () => {
      this.demoTick++;
      const t = this.demoTick;
      const baseLat = 21.0642 + Math.sin(t * 0.04) * 0.0018;
      const baseLon = 105.3635 + Math.cos(t * 0.035) * 0.0018;
      const myAlt = 1128 + Math.sin(t * 0.05) * 18;

      this.lastStatus = {
        board: 'Waveshare ESP32-C6-Touch-AMOLED-1.64 (Sim)',
        fw_build: 'Nov 30 2026 (Milestone 9 + OTA)',
        ota_part: 'app0',
        bat_v: 4.04,
        bat_pct: 84,
        gps_fix: true,
        sats: 14,
        lat: baseLat,
        lon: baseLon,
        speed_kmh: 3.8 + Math.sin(t * 0.2) * 0.7,
        course_deg: (t * 7) % 360,
        baro_alt: +myAlt.toFixed(1),
        sd_ok: true,
        sd_free_mb: 14820,
        route_name: 'Ba Vi Summit Trail',
        logging: true,
        sos: false,
        activity_mode: 'hike',
        uptime_s: 3420 + t,
      };

      const mkPeer = (
        id: number,
        cs: string,
        dLat: number,
        dLon: number,
        dAlt: number,
        bat: number,
        hops: number
      ): TeamPeer => {
        const plat = baseLat + dLat;
        const plon = baseLon + dLon;
        const dist = haversineMeters(baseLat, baseLon, plat, plon);
        const dy = (plat - baseLat) * 111320;
        const dx = (plon - baseLon) * 111320 * Math.cos((baseLat * Math.PI) / 180);
        const brg = ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360;
        return {
          node_id: id,
          callsign: cs,
          lat: plat,
          lon: plon,
          alt_m: Math.round(myAlt + dAlt),
          delta_alt_m: Math.round(dAlt),
          dist_m: dist,
          bearing: Math.round(brg),
          bat_pct: bat,
          rssi: hops > 0 ? -86 : -68,
          hops,
          age_s: (t + id) % 5,
          sos: false,
          stale: false,
          lost: false,
        };
      };

      this.lastPeers = [
        mkPeer(2, 'LEADER', 0.00095, 0.00062, +44, 91, 0),
        mkPeer(3, 'NAM', -0.00062, -0.00045, -19, 76, 0),
        mkPeer(4, 'CHOT', -0.00195, -0.00145, -68, 63, 1),
      ];

      this.onUpdate(this.lastStatus, this.lastPeers, this.mode);
    };

    step();
    this.pollTimer = window.setInterval(step, 1500);
  }

  // ── BLE Remote Controls ──────────────────────────────────────────────────────
  public async sendBleCommand(bytes: Uint8Array): Promise<void> {
    if (this.mode === 'demo' && this.lastStatus) {
      if (bytes[0] === 0x01) this.lastStatus.logging = !this.lastStatus.logging;
      if (bytes[0] === 0x05) this.lastStatus.sos = !this.lastStatus.sos;
      this.onUpdate(this.lastStatus, this.lastPeers, this.mode);
      return;
    }
    if (!this.ctrlChar) throw new Error('Connect via Web Bluetooth to send live GATT commands');
    await this.ctrlChar.writeValue(bytes);
  }

  public toggleLoggingBle = () => this.sendBleCommand(new Uint8Array([0x01]));
  public recalibrateBaroBle = () => this.sendBleCommand(new Uint8Array([0x02]));
  public setActivityModeBle = (bike: boolean) =>
    this.sendBleCommand(new Uint8Array([0x03, bike ? 1 : 0]));
  public toggleSosBle = () => this.sendBleCommand(new Uint8Array([0x05]));

  // ── File, Route, Team & Web OTA Operations ───────────────────────────────────
  private async fetchJson<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${this.wifiBaseUrl}${path}`, init);
    if (!res.ok) throw new Error(`HTTP ${res.status} on ${path}`);
    return (await res.json()) as T;
  }

  public async listLogs(): Promise<SdFileEntry[]> {
    if (this.mode === 'demo') return this.demoLogs.map((x) => x.entry);
    const d = await this.fetchJson<{ files: SdFileEntry[] }>('/api/logs');
    return (d.files || []).sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
  }

  public async downloadLogText(name: string): Promise<string> {
    if (this.mode === 'demo') {
      const hit = this.demoLogs.find((x) => x.entry.name === name);
      return hit ? hit.csv : '';
    }
    const res = await fetch(`${this.wifiBaseUrl}/api/logs/download?name=${encodeURIComponent(name)}`);
    if (!res.ok) throw new Error(`Download failed (${res.status})`);
    return await res.text();
  }

  public async deleteLog(name: string): Promise<void> {
    if (this.mode === 'demo') {
      this.demoLogs = this.demoLogs.filter((x) => x.entry.name !== name);
      return;
    }
    await this.fetchJson(`/api/logs?name=${encodeURIComponent(name)}`, { method: 'DELETE' });
  }

  public async listRoutes(): Promise<SdFileEntry[]> {
    if (this.mode === 'demo') return this.demoRoutes.slice();
    const d = await this.fetchJson<{ files: SdFileEntry[] }>('/api/routes');
    return d.files || [];
  }

  public async uploadRouteBin(name: string, buf: ArrayBuffer): Promise<void> {
    const clean = name.toLowerCase().endsWith('.bin') ? name : `${name}.bin`;
    if (this.mode === 'demo') {
      const idx = this.demoRoutes.findIndex((r) => r.name === clean);
      const item = { name: clean, size: buf.byteLength, mtime: Math.floor(Date.now() / 1000) };
      if (idx >= 0) this.demoRoutes[idx] = item;
      else this.demoRoutes.unshift(item);
      if (this.lastStatus) this.lastStatus.route_name = clean.replace(/\.bin$/i, '');
      return;
    }
    const res = await fetch(
      `${this.wifiBaseUrl}/api/routes/upload?name=${encodeURIComponent(clean)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: buf,
      }
    );
    if (!res.ok) throw new Error(`Route upload failed (${res.status})`);
  }

  public async activateRoute(name: string): Promise<void> {
    if (this.mode === 'demo') {
      if (this.lastStatus) this.lastStatus.route_name = name.replace(/\.bin$/i, '');
      return;
    }
    await this.fetchJson(`/api/routes/activate?name=${encodeURIComponent(name)}`, { method: 'POST' });
  }

  public async deleteRoute(name: string): Promise<void> {
    if (this.mode === 'demo') {
      this.demoRoutes = this.demoRoutes.filter((r) => r.name !== name);
      return;
    }
    await this.fetchJson(`/api/routes?name=${encodeURIComponent(name)}`, { method: 'DELETE' });
  }

  public async getTeamConfig(): Promise<TeamConfigData> {
    if (this.mode === 'demo') return { ...this.demoTeamCfg };
    if (this.mode === 'wifi') return await this.fetchJson<TeamConfigData>('/api/team');
    return { ...this.demoTeamCfg };
  }

  public async saveTeamConfig(cfg: TeamConfigData): Promise<void> {
    const normalized: TeamConfigData = {
      enabled: cfg.enabled,
      team_id: Math.max(1, Math.min(65535, Math.round(cfg.team_id))),
      node_id: Math.max(1, Math.min(8, Math.round(cfg.node_id))),
      callsign: cfg.callsign.toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 6) || 'HIKER1',
      alert_dist_m: Math.max(50, Math.min(5000, Math.round(cfg.alert_dist_m))),
    };
    this.demoTeamCfg = normalized;

    if (this.mode === 'demo') return;

    if (this.mode === 'ble') {
      // BLE Ctrl 0x04: [0x04, enabled, tid_lo, tid_hi, node_id, cs[6]]
      const pkt = new Uint8Array(11);
      pkt[0] = 0x04;
      pkt[1] = normalized.enabled ? 1 : 0;
      pkt[2] = normalized.team_id & 0xff;
      pkt[3] = (normalized.team_id >> 8) & 0xff;
      pkt[4] = normalized.node_id;
      const padded = normalized.callsign.padEnd(6, ' ');
      for (let i = 0; i < 6; i++) pkt[5 + i] = padded.charCodeAt(i);
      await this.sendBleCommand(pkt);
      return;
    }

    await this.fetchJson('/api/team', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(normalized),
    });
  }

  public async uploadOtaFirmware(
    file: File,
    onProgress: (pct: number, loadedBytes: number, totalBytes: number) => void
  ): Promise<{ bytes: number }> {
    const header = new Uint8Array(await file.slice(0, 4).arrayBuffer());
    if (header[0] !== 0xe9) {
      throw new Error(
        'Invalid ESP32 application image (missing 0xE9 magic byte). Make sure you selected firmware.bin and not a route .bin file.'
      );
    }

    if (this.mode === 'demo') {
      for (let pct = 10; pct <= 100; pct += 15) {
        await new Promise((r) => setTimeout(r, 120));
        onProgress(Math.min(100, pct), Math.round((file.size * Math.min(100, pct)) / 100), file.size);
      }
      return { bytes: file.size };
    }

    return await new Promise((resolve, reject) => {
      const fd = new FormData();
      fd.append('firmware', file, file.name);
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `${this.wifiBaseUrl}/api/ota`, true);
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable) {
          onProgress(Math.round((ev.loaded / ev.total) * 100), ev.loaded, ev.total);
        }
      };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          onProgress(100, file.size, file.size);
          resolve({ bytes: file.size });
        } else {
          reject(new Error(`OTA rejected (${xhr.status}): ${xhr.responseText}`));
        }
      };
      xhr.onerror = () => reject(new Error('Network connection closed during OTA (device may be rebooting)'));
      xhr.send(fd);
    });
  }
}

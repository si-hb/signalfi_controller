'use strict';

const express    = require('express');
const fs         = require('fs');
const path       = require('path');
const crypto     = require('crypto');
const mqtt       = require('mqtt');
const multer     = require('multer');
const { execFile } = require('child_process');

const app = express();
app.use(express.json());

const PORT              = process.env.PORT              || 3001;
const MANIFEST_ROOT     = process.env.MANIFEST_ROOT     || '/opt/signalfi/manifests';
const TOKEN_ROOT        = process.env.TOKEN_ROOT        || '/opt/signalfi/tokens';
const REPORTS_ROOT      = process.env.REPORTS_ROOT      || '/opt/signalfi/reports';
const CONFIG_ROOT       = process.env.CONFIG_ROOT       || '/opt/signalfi/configs';
const FIRMWARE_ROOT     = process.env.FIRMWARE_ROOT     || '/opt/signalfi/files/firmware';
const AUDIO_ROOT        = process.env.AUDIO_ROOT        || '/opt/signalfi/files/audio';
const FILES_ROOT        = process.env.FILES_ROOT        || '/opt/signalfi/files/general';
const FILES_BASE_URL    = process.env.FILES_BASE_URL    || 'http://apis.symphonyinteractive.ca';
const FILES_PATH_PREFIX = process.env.FILES_PATH_PREFIX || '/ota/v1';
const ADMIN_TOKEN       = process.env.ADMIN_TOKEN       || '';
const CONTROL_SERVER_URL = process.env.CONTROL_SERVER_URL || '';
const AIRGAP_BOOTSTRAP_RESET = process.env.AIRGAP_BOOTSTRAP_RESET === 'true' || process.env.AIRGAP_BOOTSTRAP_RESET === '1';
const MQTT_BROKER       = process.env.MQTT_BROKER_URL   || 'mqtt://signalfi-svc:OtaService2024!@mosquitto:1883';
const MQTT_PREFIX       = process.env.MQTT_TOPIC_PREFIX || 'scout';
const DEVICE_MODEL      = process.env.DEVICE_MODEL      || 'SSH-100';

const TOKEN_RE          = /^[0-9a-f]{64}$/i;
const DEVICE_TIMEOUT_MS = 10 * 60 * 1000; // 10 min = online window

const sseClients      = new Set();
const activeDownloads = new Map(); // sessionId → download info (HTTP-based fallback)
const mqttDownloads   = new Map(); // deviceId  → download info (MQTT-based, authoritative)
const deviceIp        = new Map(); // deviceId  → last known IP string
const ipToDevice      = new Map(); // IP string → deviceId
const deviceInfo      = new Map(); // deviceId  → { ip, version, node, lastState }
const pushManifests   = new Map(); // downloadToken → { manifestId, category, version, files[] }

console.log(`[manifest] starting v3`);
console.log(`[manifest] manifest root:  ${MANIFEST_ROOT}`);
console.log(`[manifest] firmware root:  ${FIRMWARE_ROOT}`);
console.log(`[manifest] audio root:     ${AUDIO_ROOT}`);
console.log(`[manifest] files root:     ${FILES_ROOT}`);
console.log(`[manifest] token root:     ${TOKEN_ROOT}`);
console.log(`[manifest] reports root:   ${REPORTS_ROOT}`);
console.log(`[manifest] config root:    ${CONFIG_ROOT}`);
console.log(`[manifest] mqtt broker:    ${MQTT_BROKER}`);
console.log(`[manifest] mqtt prefix:    ${MQTT_PREFIX}`);
console.log(`[manifest] admin token:    ${ADMIN_TOKEN ? 'set (DEPRECATED — migrate to per-user accounts)' : 'unset'}`);
console.log(`[manifest] control srv:    ${CONTROL_SERVER_URL || 'unset'}`);
if (AIRGAP_BOOTSTRAP_RESET) console.warn('[manifest] AIRGAP_BOOTSTRAP_RESET=true — users.json will be reset to admin/admin on startup');

// ── CRC32 (IEEE 802.3 / standard, inline — no extra dependency) ───────────────

const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) c = (c & 1) ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c;
  }
  return t;
})();

function bufCrc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC32_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return ((c ^ 0xFFFFFFFF) >>> 0).toString(16).padStart(8, '0');
}

// ── Ensure writable directories ───────────────────────────────────────────────

const AUDIO_TMP = '/tmp/signalfi-audio-uploads';

for (const dir of [FIRMWARE_ROOT, AUDIO_ROOT, FILES_ROOT, path.join(MANIFEST_ROOT, 'models'), TOKEN_ROOT, REPORTS_ROOT, AUDIO_TMP]) {
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
}

// ── WAV format validation ─────────────────────────────────────────────────────
// Returns true if file is PCM WAV, 44100 Hz, 16-bit (little-endian implied by PCM).
// Scans the first 512 bytes to locate the fmt chunk without reading the whole file.

function checkWavFormat(filePath) {
  try {
    const fd  = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(512);
    const n   = fs.readSync(fd, buf, 0, 512, 0);
    fs.closeSync(fd);
    if (n < 44)                                      return false;
    if (buf.toString('ascii', 0, 4)  !== 'RIFF')     return false;
    if (buf.toString('ascii', 8, 12) !== 'WAVE')     return false;
    let off = 12;
    while (off + 8 <= n) {
      const id   = buf.toString('ascii', off, off + 4);
      const size = buf.readUInt32LE(off + 4);
      if (id === 'fmt ') {
        if (size < 16) return false;
        const fmt = buf.readUInt16LE(off + 8);   // 1 = PCM
        const sr  = buf.readUInt32LE(off + 12);  // sample rate
        const bps = buf.readUInt16LE(off + 22);  // bits per sample
        return fmt === 1 && sr === 44100 && bps === 16;
      }
      off += 8 + size + (size & 1); // chunks are word-aligned
    }
    return false;
  } catch (_) { return false; }
}

// ── MQTT client + device presence tracking ────────────────────────────────────

const deviceLastSeen = new Map(); // deviceId -> timestamp (ms)
let mqttClient = null;

function connectMqtt() {
  mqttClient = mqtt.connect(MQTT_BROKER, {
    reconnectPeriod: 5000,
    connectTimeout:  10000,
    clientId: `signalfi-manifest-${Date.now()}`,
  });

  mqttClient.on('connect', () => {
    console.log(`[mqtt] connected to ${MQTT_BROKER}`);
    // Subscribe to all scout messages for device presence tracking
    mqttClient.subscribe(`${MQTT_PREFIX}/#`, { qos: 0 }, err => {
      if (err) console.error(`[mqtt] subscribe error: ${err.message}`);
      else     console.log(`[mqtt] subscribed to ${MQTT_PREFIX}/# for device tracking`);
    });
  });

  // Strip MQTT topic wrappers from a node path reported by a device.
  //   "scout/$group/root/1/$action"  → "root/1"
  //   "scout/$broadcast/$action"     → ""   (broadcast — no configured path)
  //   "scout/<MAC>/$action"          → ""   (individual device topic)
  //   "/root/1"  or  "root/1"        → "root/1"
  function cleanNodePath(raw) {
    if (!raw) return '';
    const mqttMatch = raw.match(/^[^/]+\/(.+?)\/\$action$/);
    if (mqttMatch) {
      const middle = mqttMatch[1];
      const groupMatch = middle.match(/^\$group\/(.+)$/);
      if (groupMatch) return groupMatch[1];
      return ''; // $broadcast, MAC, or other special segment
    }
    return raw.replace(/^\/+/, '').replace(/\/+$/, '');
  }

  mqttClient.on('message', (topic, message) => {
    // Topic format: scout/<deviceId>/... or scout/$group/... or scout/$broadcast/...
    // Only process real device IDs (not $ pseudo-segments like $group, $broadcast).
    const parts = topic.split('/');
    if (parts.length < 2 || parts[0] !== MQTT_PREFIX || !parts[1] || parts[1].startsWith('$')) return;

    const deviceId = parts[1];
    deviceLastSeen.set(deviceId, Date.now());

    // scout/<deviceId>/$ota/progress — firmware-reported download progress
    if (parts.length === 4 && parts[2] === '$ota' && parts[3] === 'progress') {
      try { _handleMqttOtaProgress(deviceId, JSON.parse(message.toString())); } catch (_) {}
      return;
    }

    // scout/<deviceId>/$ota/result — per-file outcome: applied, skipped, deleted, failed
    if (parts.length === 4 && parts[2] === '$ota' && parts[3] === 'result') {
      try { _handleMqttOtaResult(deviceId, JSON.parse(message.toString())); } catch (_) {}
      return;
    }

    // scout/<deviceId>/$state — regular device status published by MQTTsendStatus()
    // (mqtt_publish_topic = scout/<MAC>/$state, i.e. 3 segments ending in $state)
    if (parts.length === 3 && parts[2] === '$state') {
      try {
        const payload = JSON.parse(message.toString());

        // LWT (Last Will and Testament) — broker emits this when device disconnects
        if (payload.status === 'offline' || payload.sta === 'offline') {
          deviceLastSeen.delete(deviceId);
          sseEmit('device-state', { id: deviceId, online: false });
          return;
        }

        // Keep IP ↔ deviceId mapping current so abort detection in streamFile works
        if (payload.ip) {
          deviceIp.set(deviceId, payload.ip);
          ipToDevice.set(payload.ip, deviceId);
        }
        // Accumulate device info — only certain fields are present in each message.
        // Node path: only trust nod when act==="get" (status messages carry the trigger
        // topic in nod, not the device's own configured path — matches signalfi-web behaviour).
        const prev = deviceInfo.get(deviceId) || {};
        const incomingModel = payload.mdl ?? payload.model;
        let node = prev.node || '';
        if (payload.act === 'get') {
          const rawNode = payload.nod ?? payload.node ?? payload.nodePath;
          const cleaned = cleanNodePath(rawNode);
          if (cleaned) node = cleaned;
        }
        // temp (°C) reported by the firmware's on-chip sensor; published
        // on every $state so it tracks changes without extra topics.
        // Accept both `temp` (canonical) and a few common aliases; null
        // when unknown so the admin UI can display '—'.
        const incomingTemp = payload.temp ?? payload.temperature ?? payload.tempC;
        const updated = {
          ip:        payload.ip  || prev.ip,
          version:   payload.ver || payload.version || payload.firmwareVersion || prev.version,
          node,
          model:     (incomingModel !== undefined && incomingModel !== '') ? incomingModel : prev.model,
          // MCU platform (firmware ≥ 1.3.4 reports `plt`); null = legacy Teensy 4.1
          platform:  payload.plt || payload.platform || prev.platform || null,
          lastState: payload.sta || payload.status || prev.lastState,
          temp:      (typeof incomingTemp === 'number') ? incomingTemp : prev.temp,
        };
        deviceInfo.set(deviceId, updated);
        // Push live update to admin panel devices tab
        sseEmit('device-state', {
          id:      deviceId,
          ip:      updated.ip,
          version: updated.version,
          node:    updated.node,
          model:   updated.model,
          platform: updated.platform,
          temp:    updated.temp,
          online:  true,
        });
        // Device went idle → the last tracked download for this device is complete
        if ((payload.sta === 'idle' || payload.status === 'idle') && mqttDownloads.has(deviceId)) {
          const dl = mqttDownloads.get(deviceId);
          mqttDownloads.delete(deviceId);
          sseEmit('device-done', {
            sessionId: deviceId, ip: dl.ip, file: dl.file,
            category: dl.category, total: dl.total,
            durationMs: Date.now() - dl.startedAt,
          });
        }
      } catch (_) {}
    }
  });

  mqttClient.on('error',   err => console.error(`[mqtt] error: ${err.message}`));
  mqttClient.on('offline',  () => console.log('[mqtt] offline — will reconnect'));
}

connectMqtt();

// Handle scout/<deviceId>/$ota/progress — authoritative per-device download progress.
// Firmware publishes received=0 before opening the HTTP connection, then every 64 KB.
// When a new filename is seen for a device the previous file row is closed automatically
// so multi-file syncs produce clean per-file rows in the admin panel.
function _handleMqttOtaProgress(deviceId, data) {
  const { file, received, total } = data;
  if (!file || total === undefined || received === undefined) return;

  const now      = Date.now();
  const ip       = deviceIp.get(deviceId) || deviceId;
  const category = file.endsWith('.wav')                             ? 'audio'
                 : (file.endsWith('.hex') || file.endsWith('.bin')) ? 'firmware'
                 : file.endsWith('.json')                            ? 'config'
                 : 'general';

  // If the device started a different file, close the previous row first
  if (mqttDownloads.has(deviceId) && mqttDownloads.get(deviceId).file !== file) {
    const prev = mqttDownloads.get(deviceId);
    mqttDownloads.delete(deviceId);
    sseEmit('device-done', {
      sessionId: deviceId, ip: prev.ip, file: prev.file,
      category: prev.category, total: prev.total,
      durationMs: now - prev.startedAt,
    });
  }

  // Create row on first message for this file
  if (!mqttDownloads.has(deviceId)) {
    const dl = { sessionId: deviceId, ip, file, category, total, sent: 0, startedAt: now, lastReportAt: now, kbps: 0, model: deviceInfo.get(deviceId)?.model || null };
    mqttDownloads.set(deviceId, dl);
    sseEmit('device-connect', { sessionId: deviceId, ip, file, category, total, startedAt: now, model: dl.model });
    if (received === 0) return; // start notification only — no progress bar update yet
  }

  const dl        = mqttDownloads.get(deviceId);
  dl.sent         = received;
  dl.ip           = ip;
  dl.lastReportAt = now;
  const elapsedSec = (now - dl.startedAt) / 1000 || 0.001;
  dl.kbps = Math.round(received / elapsedSec / 1024);

  sseEmit('device-progress', {
    sessionId: deviceId, ip, file, category,
    sent: received, total,
    pct:  Math.round(received / total * 100),
    kbps: dl.kbps,
  });

  // Safety net: if the device reaches 100% but idle never arrives (e.g. the idle
  // message is lost or arrives on a topic segment we don't match), auto-close the
  // row after 5 s so the panel doesn't stay stuck at "100% active".
  if (received >= total) {
    setTimeout(() => {
      if (mqttDownloads.has(deviceId) && mqttDownloads.get(deviceId).file === file) {
        const finished = mqttDownloads.get(deviceId);
        mqttDownloads.delete(deviceId);
        sseEmit('device-done', {
          sessionId: deviceId, ip: finished.ip, file: finished.file,
          category: finished.category, total: finished.total,
          durationMs: Date.now() - finished.startedAt,
        });
      }
    }, 5000);
  }
}

// Handle scout/<deviceId>/$ota/result — per-file outcome published by firmware.
// outcome: "applied" | "skipped" | "deleted" | "failed"
function _handleMqttOtaResult(deviceId, data) {
  const { file, res: outcome } = data;
  if (!file || !outcome) return;

  const ip    = deviceIp.get(deviceId) || deviceId;
  const info  = deviceInfo.get(deviceId) || {};

  // Find the most recent push that included this file so we can link the record
  let pushId  = null;
  let version = null;
  for (const [token, pm] of pushManifests) {
    if (pm.files && pm.files.some(f => f === file || f === `delete:${file}`)) {
      pushId  = pm.manifestId;
      version = pm.version || null;
      break;
    }
  }

  const category = file.endsWith('.wav')                              ? 'audio'
                 : (file.endsWith('.hex') || file.endsWith('.bin')) ? 'firmware'
                 : 'general';

  writeReport({
    type:      'device',
    timestamp: new Date().toISOString(),
    pushId,
    deviceId,
    ip,
    node:      info.node    || null,
    version:   version      || info.version || null,
    file,
    category,
    status:    outcome,  // "applied" | "skipped" | "deleted" | "failed"
  });
}

function mqttPublish(topic, payload, retain = false) {
  if (mqttClient && mqttClient.connected) {
    mqttClient.publish(topic, payload, { retain }, err => {
      if (err) console.error(`[mqtt] publish error: ${err.message}`);
      else     console.log(`[mqtt] published → ${topic}: ${payload}`);
    });
  } else {
    console.warn(`[mqtt] not connected — skipped publish to ${topic}`);
  }
}


// ── Helpers ───────────────────────────────────────────────────────────────────

function generateManifestId() {
  // 16-byte random UUID (RFC 4122 v4 format)
  const b = crypto.randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20)}`;
}

function fileSha256(filePath) {
  try { return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex'); }
  catch (_) { return null; }
}

function fileCrc32(filePath) {
  try { return bufCrc32(fs.readFileSync(filePath)); }
  catch (_) { return null; }
}

// Mirror of FlasherX's check_flash_id(): every Teensy firmware carries an
// embedded ASCII target ID ("fw_teensy41" for T4.1).  FlasherX refuses to
// flash a buffer that doesn't contain the matching ID, which catches cases
// like uploading a T4.0 or Teensy-3.x hex to a T4.1 fleet.  We reproduce
// the same check server-side so the admin UI rejects wrong-target uploads
// before they ever reach a device — mismatches at flash time brick nothing
// (FlasherX bails out), but devices still waste a download cycle and the
// manifest advertises a file that will never activate.
//
// See FlasherX FlashTxx.h for the full ID list; FlashTxx.c:87-94 for the
// reference implementation — a linear byte-scan for the target string.
const FLASHER_TARGET_IDS = {
  fw_teensy35: 'Teensy 3.5',
  fw_teensy36: 'Teensy 3.6',
  fw_teensy40: 'Teensy 4.0',
  fw_teensy41: 'Teensy 4.1',
  fw_teensyMM: 'Teensy MicroMod',
};
const REQUIRED_FLASHER_TARGET = 'fw_teensy41';

// MCU platform id per FlasherX target — the value devices report as `plt` in
// $state and compare against manifest firmware.platform.  A platform (MCU)
// mismatch is never a legitimate push; a model (LED board) mismatch is
// (forced conversions), so the two are guarded separately.
const PLATFORM_OF_TARGET = {
  fw_teensy35: 'teensy35',
  fw_teensy36: 'teensy36',
  fw_teensy40: 'teensy40',
  fw_teensy41: 'teensy41',
  fw_teensyMM: 'teensyMM',
};
// Devices that predate `plt` reporting are all Teensy 4.1.
const LEGACY_DEVICE_PLATFORM = 'teensy41';

// Parse an Intel HEX file into one concatenated Buffer of its data-record
// payloads (record type 0x00).  Addresses are ignored — FlasherX's check is
// a substring search, so we only need the raw bytes.  Returns null on I/O
// or format errors; callers treat null the same as "target not found".
function intelHexDataBytes(filePath) {
  try {
    const text = fs.readFileSync(filePath, 'utf8');
    const chunks = [];
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      // Minimum record: `:LLAAAATT<checksum>` = 11 chars with zero data
      if (!line.startsWith(':') || line.length < 11) continue;
      const count = parseInt(line.slice(1, 3), 16);
      const type  = parseInt(line.slice(7, 9), 16);
      if (!Number.isFinite(count) || !Number.isFinite(type)) continue;
      if (type !== 0x00) continue;
      const dataHex = line.slice(9, 9 + count * 2);
      if (dataHex.length !== count * 2) continue;
      chunks.push(Buffer.from(dataHex, 'hex'));
    }
    return Buffer.concat(chunks);
  } catch (_) { return null; }
}

// Inspect a .hex upload and report which FlasherX target it was built for.
// Returns { ok: true, target } if it matches REQUIRED_FLASHER_TARGET, or
// { ok: false, reason, foundTarget? } otherwise.  foundTarget is set when
// we identified a non-matching target (e.g. accidental Teensy 4.0 upload)
// so the UI can give a specific error instead of "not recognised".
function verifyFirmwareTarget(filePath) {
  const data = intelHexDataBytes(filePath);
  if (!data || data.length === 0) {
    return { ok: false, reason: 'not a valid Intel HEX file (no data records found)' };
  }
  let foundTarget = null;
  for (const id of Object.keys(FLASHER_TARGET_IDS)) {
    if (data.indexOf(id) >= 0) { foundTarget = id; break; }
  }
  if (foundTarget === REQUIRED_FLASHER_TARGET) {
    return { ok: true, target: foundTarget };
  }
  if (foundTarget) {
    return {
      ok: false,
      foundTarget,
      reason: `firmware targets ${FLASHER_TARGET_IDS[foundTarget]} — ${FLASHER_TARGET_IDS[REQUIRED_FLASHER_TARGET]} required`,
    };
  }
  return {
    ok: false,
    reason: `no FlasherX target ID found — firmware must be built with FlasherX linked in (looking for "${REQUIRED_FLASHER_TARGET}")`,
  };
}

function safeFilename(filename) {
  return typeof filename === 'string'
    && !filename.includes('/')
    && !filename.includes('\\')
    && filename.length > 0;
}

function listDirRaw(dir, ext = null) {
  try {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir)
      .filter(f => !ext || f.toLowerCase().endsWith(ext))
      .map(f => {
        const fp = path.join(dir, f);
        const st = fs.statSync(fp);
        return { name: f, size: st.size, mtime: st.mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);
  } catch (_) { return []; }
}

// ── listDir cache ────────────────────────────────────────────────────────────
// Admin UI burst-loads file lists on every page visit; repeated stat() calls on
// 100+ audio files add up.  Cache per (dir,ext) for 10s and invalidate on any
// write (upload/delete/rename) to the same directory via invalidateDirCache().
const DIR_CACHE_TTL_MS = 10_000;
const dirCache = new Map(); // key → { ts, value }
function listDir(dir, ext = null) {
  const key = `${dir}|${ext || ''}`;
  const hit = dirCache.get(key);
  if (hit && Date.now() - hit.ts < DIR_CACHE_TTL_MS) return hit.value;
  const value = listDirRaw(dir, ext);
  dirCache.set(key, { ts: Date.now(), value });
  return value;
}
function invalidateDirCache(dir) {
  for (const key of dirCache.keys()) {
    if (key.startsWith(dir + '|')) dirCache.delete(key);
  }
}

// ── Config file watcher → MQTT push ──────────────────────────────────────────

const MODELS_DIR        = path.join(MANIFEST_ROOT, 'models');
const CONFIG_MODELS_DIR = path.join(CONFIG_ROOT, 'models');
const CONFIG_DEVICES_DIR= path.join(CONFIG_ROOT, 'devices');
const CONFIG_BASE_URL   = process.env.CONFIG_BASE_URL || 'http://apis.symphonyinteractive.ca/ota/v1/config';

function buildConfigToken(id) {
  try {
    for (const file of fs.readdirSync(TOKEN_ROOT)) {
      const tag = `_cfg_${id}`;
      if (!file.includes(tag)) continue;
      const hex = file.substring(0, 64);
      if (!TOKEN_RE.test(hex)) continue;
      const expMatch = file.match(/_exp(\d+)$/);
      if (expMatch && Date.now() / 1000 >= parseInt(expMatch[1], 10)) continue;
      return hex;
    }
  } catch (_) {}
  return null;
}

function publishConfigNotification(filePath, type) {
  try {
    if (!fs.existsSync(filePath)) return;
    const base   = path.basename(filePath, '.json');
    const sha256 = fileSha256(filePath);
    const token  = buildConfigToken(base);
    const url    = `${CONFIG_BASE_URL}/${type}s/${base}.json`;
    const topic  = type === 'model'
      ? `${MQTT_PREFIX}/$group/${base}/$config`
      : `${MQTT_PREFIX}/${base}/$config`;
    const payload = JSON.stringify({
      type,
      ...(type === 'model' ? { modelId: base } : { mac: base }),
      url, sha256, token,
    });
    mqttPublish(topic, payload, true);
  } catch (err) {
    console.error(`[mqtt] config watch handler error: ${err.message}`);
  }
}

function watchConfigs() {
  for (const [dir, type] of [[CONFIG_MODELS_DIR, 'model'], [CONFIG_DEVICES_DIR, 'device']]) {
    if (!fs.existsSync(dir)) {
      console.warn(`[config] dir not found, skipping watch: ${dir}`);
      continue;
    }
    fs.watch(dir, (_eventType, filename) => {
      if (!filename || !filename.endsWith('.json')) return;
      setTimeout(() => publishConfigNotification(path.join(dir, filename), type), 500);
    });
    console.log(`[config] watching ${dir} for config publish events`);
  }
}

watchConfigs();

// ── Token validation ──────────────────────────────────────────────────────────
// Results are cached in memory for TOKEN_CACHE_TTL ms to avoid synchronous
// filesystem reads on every file request from every device simultaneously.
// Under load (hundreds of devices each requesting multiple files), without
// caching every auth_request hits readdirSync and serialises on the event loop.

const TOKEN_CACHE_TTL = 30 * 1000; // 30 s — safe: tokens are 30-day expiry
const _tokenCache     = new Map();  // token → { valid: bool, expiresAt: ms }

function _validateTokenFromDisk(token) {
  if (fs.existsSync(path.join(TOKEN_ROOT, token))) return true;
  try {
    for (const file of fs.readdirSync(TOKEN_ROOT)) {
      if (!file.startsWith(token + '_exp') && !file.startsWith(token + '_cfg')) continue;
      if (file.startsWith(token + '_cfg')) {
        const expMatch = file.match(/_exp(\d+)$/);
        if (expMatch && Date.now() / 1000 >= parseInt(expMatch[1], 10)) continue;
        return true;
      }
      const m = file.match(/_exp(\d+)$/);
      if (!m) continue;
      if (Date.now() / 1000 < parseInt(m[1], 10)) return true;
      console.log(`[validate] token expired at ${new Date(parseInt(m[1], 10) * 1000).toISOString()}`);
      return false;
    }
  } catch (_) {}
  return false;
}

function validateToken(token) {
  if (!token || !TOKEN_RE.test(token)) return false;
  const now    = Date.now();
  const cached = _tokenCache.get(token);
  if (cached && now < cached.expiresAt) return cached.valid;
  const valid = _validateTokenFromDisk(token);
  _tokenCache.set(token, { valid, expiresAt: now + TOKEN_CACHE_TTL });
  return valid;
}


// ── Account-based auth ────────────────────────────────────────────────────────
//
// Manifest is the auth authority for the entire stack.  Users live in
// /opt/signalfi/auth/users.json (auth/userStore.js); sessions live
// in-memory (auth/middleware.js).  signalfi-web validates tokens by
// calling /ota/auth/check over the docker network.

const userStore = require('./auth/userStore');
const authMw    = require('./auth/middleware');

userStore.bootstrapIfNeeded({ forceReset: AIRGAP_BOOTSTRAP_RESET });

// Token extraction that also honours `?t=` for browser <audio src>
// elements (browsers can't set Authorization on media src URLs).
function bearerFromReq(req) {
  const fromHeader = authMw.bearerOf(req);
  if (fromHeader) return fromHeader;
  return (typeof req.query?.t === 'string' && req.query.t) || null;
}

// requireAuth: bearer must resolve to a live session or to the
// deprecated ADMIN_TOKEN.  Attaches req.user.
function requireAuth(req, res, next) {
  const bearer = bearerFromReq(req);
  if (!bearer) return res.status(401).json({ error: 'auth required' });
  if (ADMIN_TOKEN && bearer === ADMIN_TOKEN) {
    if (!global.__warnedAdminToken) {
      console.warn(`[auth] DEPRECATED: ADMIN_TOKEN bearer used. Migrate to a per-user account; ADMIN_TOKEN will be removed in the next release.`);
      global.__warnedAdminToken = true;
    }
    req.user = { username: '__admin_token__', permissions: { administrator: true, webAccess: true, manifestAccess: true }, mustChangePassword: false };
    req.isAdminToken = true;
    return next();
  }
  const sess = authMw.getSession(bearer);
  if (!sess) return res.status(401).json({ error: 'invalid token' });
  req.user  = sess;
  req.token = bearer;
  return next();
}

function requireAdministrator(req, res, next) {
  if (!req.user || !req.user.permissions || !req.user.permissions.administrator) {
    return res.status(403).json({ error: 'requires administrator' });
  }
  return next();
}

// ── /ota/auth/* — login, session, account management ─────────────────────────

// POST /ota/auth/login {username, password}
app.post('/ota/auth/login', (req, res) => {
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');
  if (!username || !password) return res.status(400).json({ error: 'username and password required' });

  if (authMw.isLockedOut(username)) {
    return res.status(423).json({ error: 'locked', message: 'Too many failed attempts; try again in 15 minutes' });
  }

  const u = userStore.getUser(username);
  if (!u || !userStore.verifyPassword(u, password)) {
    authMw.recordFailedLogin(username);
    return res.status(401).json({ error: 'invalid credentials' });
  }
  authMw.clearFailedLogins(username);

  const { token, expiresAt } = authMw.createSession(username);
  userStore.recordLogin(username);
  console.log(`[auth] login ok: ${username} (expires ${new Date(expiresAt).toISOString()})`);

  return res.json({
    token,
    expiresAt,
    username,
    permissions:        userStore.normalizePermissions(u.permissions),
    mustChangePassword: !!u.mustChangePassword,
  });
});

// POST /ota/auth/change-password {currentPassword, newPassword}
app.post('/ota/auth/change-password', requireAuth, (req, res) => {
  if (req.isAdminToken) return res.status(400).json({ error: 'cannot change ADMIN_TOKEN password' });
  const currentPassword = String(req.body?.currentPassword || '');
  const newPassword     = String(req.body?.newPassword     || '');

  const u = userStore.getUser(req.user.username);
  if (!u || !userStore.verifyPassword(u, currentPassword)) {
    return res.status(401).json({ error: 'current password incorrect' });
  }
  const policyErr = userStore.passwordPolicyError(req.user.username, newPassword);
  if (policyErr) return res.status(400).json({ error: policyErr });

  try {
    userStore.updateUser(req.user.username, { password: newPassword });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  console.log(`[auth] password changed for ${req.user.username}`);
  return res.json({ ok: true });
});

// POST /ota/auth/logout — invalidate this token
app.post('/ota/auth/logout', requireAuth, (req, res) => {
  if (req.token) {
    authMw.destroySession(req.token);
    authMw.forwardLogoutToWeb(req.token).catch(() => {});
  }
  return res.json({ ok: true });
});

// GET /ota/auth/check — bearer-only validity probe; web's authClient calls
// this on every uncached request to validate cross-service tokens.
app.get('/ota/auth/check', requireAuth, (req, res) => {
  return res.json({
    valid:              true,
    username:           req.user.username,
    permissions:        req.user.permissions,
    expiresAt:          req.user.expiresAt || null,
    mustChangePassword: !!req.user.mustChangePassword,
  });
});

// DELETE /ota/auth/sessions — admin: clear every session except the
// caller's.  Without the keep-token guard, the admin pressing the
// button would log themselves out along with everyone else, which is
// almost never what they want.  Web sessions are still cleared
// wholesale (admins triggering this aren't typically signed into web
// at the same instant; if they are, they'll re-login).
app.delete('/ota/auth/sessions', requireAuth, requireAdministrator, (req, res) => {
  const count = authMw.destroyAllSessionsExcept(req.token);
  console.log(`[auth] other sessions terminated by ${req.user.username} (${count} cleared, caller's session kept)`);
  sseEmit('session-terminated', { except: req.user.username });
  authMw.forwardLogoutToWeb(null, { all: true }).catch(() => {});
  writeUserAudit('sessions-cleared', '*', req.user.username, { cleared: count, kept: 1 });
  return res.json({ cleared: count });
});

// ── Users CRUD (administrator-only) ──────────────────────────────────────────

app.get('/ota/auth/users', requireAuth, requireAdministrator, (_req, res) => {
  return res.json({ users: userStore.listUsers() });
});

app.post('/ota/auth/users', requireAuth, requireAdministrator, (req, res) => {
  const { username, password, permissions } = req.body || {};
  try {
    userStore.createUser({ username, password, permissions, mustChangePassword: false });
    console.log(`[auth] user created: ${username} by ${req.user.username}`);
    writeUserAudit('user-created', username, req.user.username, {
      permissions: userStore.normalizePermissions(permissions),
    });
    return res.status(201).json({ ok: true, user: userStore.listUsers().find(u => u.username === username) });
  } catch (err) {
    const status = err.code === 'exists' ? 409
                 : err.code === 'invalid-username' || err.code === 'weak' ? 400 : 500;
    return res.status(status).json({ error: err.message, code: err.code });
  }
});

app.patch('/ota/auth/users/:username', requireAuth, requireAdministrator, (req, res) => {
  const target = req.params.username;
  const { password, permissions } = req.body || {};
  try {
    // Snapshot the previous permissions so the audit entry shows the
    // before/after instead of just the new state.
    const before = userStore.listUsers().find(u => u.username === target);
    userStore.updateUser(target, { password, permissions });
    if (password) authMw.destroySessionsForUser(target);
    console.log(`[auth] user updated: ${target} by ${req.user.username} (password=${!!password}, perms=${!!permissions})`);
    const after = userStore.listUsers().find(u => u.username === target);
    writeUserAudit('user-updated', target, req.user.username, {
      passwordChanged: !!password,
      permissionsChanged: !!permissions,
      before: before ? before.permissions : null,
      after:  after  ? after.permissions  : null,
    });
    return res.json({ ok: true, user: after });
  } catch (err) {
    const status = err.code === 'not-found' ? 404
                 : err.code === 'last-admin' ? 409
                 : err.code === 'weak' ? 400 : 500;
    return res.status(status).json({ error: err.message, code: err.code });
  }
});

app.delete('/ota/auth/users/:username', requireAuth, requireAdministrator, (req, res) => {
  const target = req.params.username;
  try {
    const before = userStore.listUsers().find(u => u.username === target);
    userStore.deleteUser(target);
    authMw.destroySessionsForUser(target);
    console.log(`[auth] user deleted: ${target} by ${req.user.username}`);
    writeUserAudit('user-deleted', target, req.user.username, {
      permissionsHeld: before ? before.permissions : null,
    });
    return res.json({ ok: true });
  } catch (err) {
    const status = err.code === 'not-found' ? 404
                 : err.code === 'last-admin' ? 409 : 500;
    return res.status(status).json({ error: err.message, code: err.code });
  }
});

// ── Admin-API guard ───────────────────────────────────────────────────────────

// adminAuth: bearer + manifestAccess + (mustChangePassword === false).
// Used by `app.use('/ota/admin/api', adminAuth)` below.  Synthetic
// admin-token sessions bypass the password-change gate (they're for
// scripts).
function adminAuth(req, res, next) {
  return requireAuth(req, res, () => {
    if (!req.isAdminToken && req.user.mustChangePassword) {
      return res.status(403).json({ error: 'password-change-required' });
    }
    if (!req.user.permissions || !req.user.permissions.manifestAccess) {
      return res.status(403).json({ error: 'requires manifestAccess' });
    }
    return next();
  });
}

// ── Admin static UI ───────────────────────────────────────────────────────────

// Convenience redirect: https://admin.apis.symphonyinteractive.ca → /ota/admin
app.get('/', (_req, res) => res.redirect(301, '/ota/admin'));

app.use('/ota/admin', express.static(path.join(__dirname, 'public')));
app.use('/ota/admin/api', adminAuth);

// ── Multer upload config ──────────────────────────────────────────────────────

const firmwareUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, FIRMWARE_ROOT),
    filename:    (_req, file,  cb) => cb(null, file.originalname),
  }),
  fileFilter: (_req, file, cb) => cb(null, file.originalname.toLowerCase().endsWith('.hex')),
  limits: { fileSize: 32 * 1024 * 1024 },
});

// Accepts any audio file for conversion — stored to temp dir, processed in handler
const audioUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, AUDIO_TMP),
    filename:    (_req, file,  cb) => {
      const ext = path.extname(file.originalname).toLowerCase() || '.bin';
      cb(null, `upload-${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`);
    },
  }),
  limits: { fileSize: 100 * 1024 * 1024 },
});

const generalUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, FILES_ROOT),
    filename:    (_req, file,  cb) => cb(null, file.originalname),
  }),
  limits: { fileSize: 50 * 1024 * 1024 },
});

// ── Admin API — device presence ───────────────────────────────────────────────

app.get('/ota/admin/api/devices/count', (_req, res) => {
  const cutoff = Date.now() - DEVICE_TIMEOUT_MS;
  let online = 0;
  for (const ts of deviceLastSeen.values()) {
    if (ts > cutoff) online++;
  }
  res.json({ online, total: deviceLastSeen.size });
});

function listDevices() {
  const cutoff = Date.now() - DEVICE_TIMEOUT_MS;
  const list = [];
  for (const [id, ts] of deviceLastSeen.entries()) {
    if (ts <= cutoff) continue;
    const info = deviceInfo.get(id) || {};
    list.push({
      id,
      ip:      info.ip      || deviceIp.get(id) || null,
      version: info.version || null,
      node:    info.node    || null,
      model:   info.model   || null,
      platform: info.platform || null,
      temp:    (typeof info.temp === 'number') ? info.temp : null,
      online:  true,
      lastSeen: ts,
    });
  }
  list.sort((a, b) => b.lastSeen - a.lastSeen);
  return list;
}

app.get('/ota/admin/api/devices', adminAuth, (req, res) => {
  // `?refresh=1` → broadcast {act:"get"} on MQTT, wait ~1.5s for devices
  // to respond with $state (which updates deviceLastSeen via the usual
  // incoming-message handler), evict anything that didn't answer, then
  // return the fresh list.  Without ?refresh, return the cached view —
  // keeps the default behaviour cheap for SSE-driven polling.
  //
  // This is the Refresh-button path: the old version just re-queried the
  // cache and produced no visible change if devices were in a post-OTA
  // transition, leaving "reload the browser" as the only way to recover.
  const refresh = req.query.refresh === '1';
  if (!refresh || !mqttClient || !mqttClient.connected) {
    return res.json(listDevices());
  }

  const broadcastAt = Date.now();
  mqttClient.publish(
    `${MQTT_PREFIX}/$broadcast/$action`,
    JSON.stringify({ act: 'get' }),
    { qos: 0, retain: false },
  );

  setTimeout(() => {
    // Evict devices that didn't respond within the window.  This
    // matches the sweep logic on SSE connect, applied synchronously
    // here so the returned list already reflects who's actually alive.
    for (const [id, ts] of deviceLastSeen.entries()) {
      if (ts < broadcastAt) {
        deviceLastSeen.delete(id);
        sseEmit('device-state', { id, online: false });
      }
    }
    res.json(listDevices());
  }, 1500);
});

// POST /ota/admin/api/devices/reboot  { ids: [<mac>, ...] } | { broadcast: true }
// Publishes {act:"rbt"} on MQTT.  broadcast=true → one message to
// scout/$broadcast/$action (every device); otherwise one per id to
// scout/<mac>/$action.  The client picks broadcast when "select all"
// is checked so we don't fan out to a separate topic per device when
// the broker can do the fan-out for free.
app.post('/ota/admin/api/devices/reboot', adminAuth, (req, res) => {
  if (!mqttClient || !mqttClient.connected) {
    return res.status(503).json({ error: 'MQTT broker not connected' });
  }
  const payload = JSON.stringify({ act: 'rbt' });

  if (req.body?.broadcast === true) {
    mqttClient.publish(`${MQTT_PREFIX}/$broadcast/$action`, payload, { qos: 0, retain: false });
    console.log(`[admin] reboot: broadcast by ${req.user?.username || '?'}`);
    return res.json({ rebooted: 'broadcast' });
  }

  const ids = Array.isArray(req.body?.ids) ? req.body.ids : null;
  if (!ids || ids.length === 0) {
    return res.status(400).json({ error: 'ids[] or broadcast:true required' });
  }
  let sent = 0;
  for (const raw of ids) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const id = raw.trim();
    mqttClient.publish(`${MQTT_PREFIX}/${id}/$action`, payload, { qos: 0, retain: false });
    sent++;
  }
  console.log(`[admin] reboot: ${sent} device(s) by ${req.user?.username || '?'} — ${ids.join(', ')}`);
  return res.json({ rebooted: sent });
});

// Single-shot aggregate for the admin UI's initial page load.  Replaces the
// six parallel requests that init() used to fire (firmware, audio, general,
// reports, reports/stats, devices) — which tripped the per-IP rate limit on
// refresh and left the UI with silently-empty tabs when any one failed.
app.get('/ota/admin/api/bootstrap', adminAuth, (req, res) => {
  const reportsLimit = Math.min(200, Math.max(1, parseInt(req.query.reportsLimit || '50', 10)));
  try {
    const rep = readReportsCached();
    const onlineCount = listDevices().length;
    res.json({
      firmware: listFirmware(),
      audio:    listDir(AUDIO_ROOT, '.wav'),
      general:  listDir(FILES_ROOT),
      devices:  listDevices(),
      deviceCount: { online: onlineCount, total: deviceLastSeen.size },
      reports:  { total: rep.combined.length, page: 0, limit: reportsLimit, entries: rep.combined.slice(0, reportsLimit) },
      reportsStats: rep.stats,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Admin API — Wi-Fi radio control ───────────────────────────────────────────
//
// This host may or may not have a Wi-Fi radio.  When it does, the
// signalfi-wifi-agent systemd unit on the host publishes a Unix socket
// at /run/signalfi/wifi.sock — bind-mounted into this container by the
// airgap compose file.  The two routes below relay JSON commands to
// that socket, so the browser UI can query / toggle the radio without
// this container needing NET_ADMIN capabilities of its own.
//
// If the socket doesn't exist (host has no wireless PHY, agent not
// running, or the compose bind-mount is absent), `capable: false` is
// returned and the UI hides the toggle.

const WIFI_SOCKET_PATH = process.env.WIFI_SOCKET_PATH || '/run/signalfi/wifi.sock';

function wifiCall(cmd, actor, timeoutMs = 15000) {
  return new Promise((resolve) => {
    // Fast-path: no socket at all → agent isn't running / no wifi capability.
    try {
      const st = fs.statSync(WIFI_SOCKET_PATH);
      if (!st.isSocket()) throw new Error('not a socket');
    } catch (_) {
      return resolve({
        capable: false, enabled: false, degraded: false,
        phy: null, iface: null, driver: null,
        error: null,
      });
    }
    const net = require('net');
    const client = net.createConnection(WIFI_SOCKET_PATH);
    let buf = '';
    const timer = setTimeout(() => {
      try { client.destroy(new Error('timeout')); } catch (_) {}
    }, timeoutMs);
    client.on('connect', () => {
      client.write(JSON.stringify({ cmd, actor: actor || null }) + '\n');
    });
    client.on('data', (chunk) => { buf += chunk.toString('utf8'); });
    client.on('end', () => {
      clearTimeout(timer);
      const line = buf.split('\n')[0] || '';
      try { resolve(JSON.parse(line)); }
      catch (err) {
        resolve({
          capable: false, enabled: false, degraded: false,
          error: 'agent returned non-JSON: ' + line.slice(0, 120),
        });
      }
    });
    client.on('error', (err) => {
      clearTimeout(timer);
      resolve({
        capable: false, enabled: false, degraded: false,
        error: 'agent unreachable: ' + err.message,
      });
    });
  });
}

// GET /ota/admin/api/wifi/status
//   Public-ish: any signed-in user can *see* whether Wi-Fi capability
//   exists (so the UI can decide whether to render the card).  Anyone
//   can call it — admin gating is only on the toggle.
app.get('/ota/admin/api/wifi/status', adminAuth, async (req, res) => {
  const status = await wifiCall('status', req.user && req.user.username);
  res.json(status);
});

// POST /ota/admin/api/wifi/toggle
//   Administrator-only.  Toggles the current radio state.
app.post('/ota/admin/api/wifi/toggle', adminAuth, requireAdministrator, async (req, res) => {
  const status = await wifiCall('toggle', req.user && req.user.username);
  res.json(status);
});

// ── Admin API — file listings ─────────────────────────────────────────────────

// Per-file CRC/SHA cache keyed by path+size+mtime so unchanged files don't get
// re-hashed on every listing (firmware endpoint used to re-read + SHA every
// .hex on every request, which was expensive on the burst path).
const fileHashCache = new Map(); // path → { size, mtime, crc32, sha256 }
function hashesFor(fp, size, mtime) {
  const hit = fileHashCache.get(fp);
  if (hit && hit.size === size && hit.mtime === mtime) return hit;
  const entry = { size, mtime, crc32: fileCrc32(fp), sha256: fileSha256(fp) };
  fileHashCache.set(fp, entry);
  return entry;
}

// Firmware sidecar (<file>.meta.json): { targetModels, platform, uploadedAt }.
// `platform` is detected from the image (FlasherX target ID) and backfilled
// into older sidecars on first read, so every listed file shows its platform.
function readFirmwareMeta(fp) {
  const metaPath = fp + '.meta.json';
  let meta = {};
  if (fs.existsSync(metaPath)) {
    try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) || {}; } catch (_) { meta = {}; }
  }
  if (!meta.platform && fs.existsSync(fp)) {
    const tgt = verifyFirmwareTarget(fp);
    const found = tgt.ok ? tgt.target : tgt.foundTarget;
    const platform = (found && PLATFORM_OF_TARGET[found]) || null;
    if (platform) {
      meta.platform = platform;
      try { fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2)); } catch (_) {}
    }
  }
  if (!Array.isArray(meta.targetModels)) meta.targetModels = [];
  return meta;
}

function listFirmware() {
  return listDir(FIRMWARE_ROOT, '.hex').map(f => {
    const fp   = path.join(FIRMWARE_ROOT, f.name);
    const meta = readFirmwareMeta(fp);
    const h = hashesFor(fp, f.size, f.mtime);
    return { ...f, crc32: h.crc32, sha256: h.sha256,
             targetModels: meta.targetModels, platform: meta.platform || null };
  });
}

// Platform of the firmware a manifest points at (by firmware.url basename).
function manifestFirmwarePlatform(manifest) {
  const url = manifest?.firmware?.url;
  if (!url) return null;
  const name = path.basename(String(url).split('?')[0]);
  if (!safeFilename(name)) return null;
  const fp = path.join(FIRMWARE_ROOT, name);
  if (!fs.existsSync(fp)) return null;
  return readFirmwareMeta(fp).platform || null;
}

// Platform a device runs on: reported `plt`, else legacy Teensy 4.1.
function devicePlatform(id) {
  return deviceInfo.get(id)?.platform || LEGACY_DEVICE_PLATFORM;
}

app.get('/ota/admin/api/files/firmware', (_req, res) => {
  res.json(listFirmware());
});

// ── Audio filename sanitization ───────────────────────────────────────────────
// FAT32 8.3 limit: base max 8 chars.  Spaces → underscore, strip unsafe chars,
// truncate, append .wav.  Applied on upload and rename.

function sanitizeAudioName(raw) {
  const base = path.basename(raw, path.extname(raw))
    .replace(/\s+/g, '_')
    .replace(/[^A-Za-z0-9_\-]/g, '')
    .slice(0, 8);
  return (base || 'audio') + '.wav';
}

app.get('/ota/admin/api/files/audio', (_req, res) => {
  // CRC32/SHA256 omitted from listing — computed at push time only (files can be 100MB+)
  res.json(listDir(AUDIO_ROOT, '.wav'));
});

// Pre-upload name validation — returns what the server will store the file as, and whether
// a file by that name already exists.  Lets the UI prompt the user before the upload starts.
app.get('/ota/admin/api/files/audio/validate-name', (req, res) => {
  const raw = req.query.name;
  if (!raw) return res.status(400).json({ error: 'missing name query param' });
  const sanitized = sanitizeAudioName(raw);
  const exists    = fs.existsSync(path.join(AUDIO_ROOT, sanitized));
  // Explain why the name changed (for UI hint text)
  const rawBase  = path.basename(raw, path.extname(raw));
  const cleanBase = rawBase.replace(/\s+/g, '_').replace(/[^A-Za-z0-9_\-]/g, '').slice(0, 8);
  let reason = null;
  if (!cleanBase) {
    reason = 'contains no valid characters';
  } else if (rawBase !== cleanBase) {
    const hasSpaces   = /\s/.test(rawBase);
    const hasIllegal  = /[^A-Za-z0-9_\-\s]/.test(rawBase);
    const wasTruncated = rawBase.replace(/\s+/g, '_').replace(/[^A-Za-z0-9_\-]/g, '').length > 8;
    const parts = [];
    if (hasSpaces)   parts.push('spaces replaced with underscores');
    if (hasIllegal)  parts.push('illegal characters removed');
    if (wasTruncated) parts.push('truncated to 8 characters (FAT32 8.3 limit)');
    reason = parts.join('; ');
  }
  res.json({ sanitized, exists, changed: sanitized !== path.basename(raw, path.extname(raw)) + '.wav', reason });
});

app.get('/ota/admin/api/files/audio/:filename', (req, res) => {
  const { filename } = req.params;
  if (!safeFilename(filename)) return res.status(400).json({ error: 'invalid filename' });
  const fp = path.join(AUDIO_ROOT, filename);
  if (!fs.existsSync(fp)) return res.status(404).json({ error: 'not found' });
  res.sendFile(fp);
});

app.get('/ota/admin/api/files/general', (_req, res) => {
  res.json(listDir(FILES_ROOT));
});

// ── Admin API — manifest listing ──────────────────────────────────────────────

app.get('/ota/admin/api/manifests', (_req, res) => {
  const files = listDir(MODELS_DIR, '.json');
  const manifests = files.map(f => {
    try {
      const m = JSON.parse(fs.readFileSync(path.join(MODELS_DIR, f.name), 'utf8'));
      return {
        modelId: path.basename(f.name, '.json'),
        type:    m.type || 'firmware',
        version: m.firmware?.version || m.version || null,
        update:  !!m.update,
        mtime:   f.mtime,
      };
    } catch (_) {
      return { modelId: path.basename(f.name, '.json'), type: 'firmware', version: null, update: false, mtime: f.mtime };
    }
  });
  res.json(manifests);
});

app.get('/ota/admin/api/manifests/:modelId', (req, res) => {
  const { modelId } = req.params;
  if (!safeFilename(modelId)) return res.status(400).json({ error: 'invalid modelId' });
  const fp = path.join(MODELS_DIR, `${modelId}.json`);
  if (!fs.existsSync(fp)) return res.status(404).json({ error: 'not found' });
  try { res.json(JSON.parse(fs.readFileSync(fp, 'utf8'))); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Admin API — SSE event stream ──────────────────────────────────────────────

app.get('/ota/admin/api/events', (req, res) => {
  res.writeHead(200, {
    'Content-Type':  'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection':    'keep-alive',
  });
  res.write(':\n\n'); // initial comment to open the stream
  sseClients.add(res);
  req.on('close', () => sseClients.delete(res));

  // Broadcast {act:"get"} — all live devices will respond with $state within ~500ms,
  // updating their deviceLastSeen timestamp.  After 3 s we evict any device whose
  // timestamp is older than the broadcast: they are truly offline.
  const broadcastAt = Date.now();
  if (mqttClient && mqttClient.connected) {
    mqttClient.publish(
      `${MQTT_PREFIX}/$broadcast/$action`,
      JSON.stringify({ act: 'get' }),
      { qos: 0, retain: false },
    );
  }
  setTimeout(() => {
    for (const [id, ts] of deviceLastSeen.entries()) {
      if (ts < broadcastAt) {
        deviceLastSeen.delete(id);
        sseEmit('device-state', { id, online: false });
      }
    }
  }, 3000);
});

function sseEmit(type, payload) {
  const data = JSON.stringify({ type, ...payload });
  for (const res of sseClients) res.write(`data: ${data}\n\n`);
}

// ── Admin API — file uploads ──────────────────────────────────────────────────

app.post('/ota/admin/api/files/firmware', firmwareUpload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'no .hex file received' });

  // Reject non-Teensy-4.1 hex files before writing sidecars or notifying
  // the UI.  Multer has already written the upload to disk; unlink on
  // rejection so we don't pollute FIRMWARE_ROOT with invalid builds.
  const tgt = verifyFirmwareTarget(req.file.path);
  if (!tgt.ok) {
    try { fs.unlinkSync(req.file.path); } catch (_) {}
    console.warn(`[admin] firmware upload rejected: ${req.file.originalname} — ${tgt.reason}`);
    return res.status(400).json({ error: tgt.reason, foundTarget: tgt.foundTarget || null });
  }

  const crc32  = fileCrc32(req.file.path);
  const sha256 = fileSha256(req.file.path);

  // Parse targetModels: prefer explicit body field, fall back to filename prefix (e.g. SSH-100-1.3.0.hex)
  let targetModels = [];
  if (req.body?.targetModels) {
    try {
      targetModels = Array.isArray(req.body.targetModels)
        ? req.body.targetModels
        : JSON.parse(req.body.targetModels);
    } catch (_) { targetModels = [req.body.targetModels]; }
  } else {
    const prefixMatch = req.file.originalname.match(/^([A-Za-z0-9_-]+?)-\d+\.\d+/);
    if (prefixMatch) targetModels = [prefixMatch[1]];
  }

  // Write sidecar metadata alongside the hex file
  const metaPath = req.file.path + '.meta.json';
  try {
    fs.writeFileSync(metaPath, JSON.stringify({
      targetModels,
      platform: PLATFORM_OF_TARGET[tgt.target] || null,
      uploadedAt: new Date().toISOString(),
    }, null, 2));
  } catch (err) {
    console.warn(`[admin] failed to write firmware sidecar: ${err.message}`);
  }

  const platform = PLATFORM_OF_TARGET[tgt.target] || null;
  console.log(`[admin] firmware uploaded: ${req.file.originalname} (${req.file.size} B, crc32: ${crc32}, targetModels: ${JSON.stringify(targetModels)}, platform: ${platform})`);
  invalidateDirCache(FIRMWARE_ROOT);
  sseEmit('firmware-updated', { name: req.file.originalname, size: req.file.size, crc32, targetModels, platform });
  res.json({ name: req.file.originalname, size: req.file.size, crc32, sha256, targetModels, platform });
});

app.post('/ota/admin/api/files/audio', audioUpload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'no audio file received' });

  const tmpPath  = req.file.path;
  const origName = req.file.originalname;
  const outName  = sanitizeAudioName(origName);
  const outPath  = path.join(AUDIO_ROOT, outName);

  const isWav    = /\.wav$/i.test(origName);
  const alreadyOk = isWav && checkWavFormat(tmpPath);

  const cleanup = () => { try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (_) {} };

  if (alreadyOk) {
    try {
      if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
      // copyFileSync + unlinkSync instead of renameSync: the temp dir (/tmp) and
      // destination (/opt) are on different filesystems; rename(2) fails with EXDEV
      // across device boundaries.
      fs.copyFileSync(tmpPath, outPath);
      fs.unlinkSync(tmpPath);
    } catch (err) {
      cleanup();
      return res.status(500).json({ error: `Failed to store file: ${err.message}` });
    }
    const crc32  = fileCrc32(outPath);
    const sha256 = fileSha256(outPath);
    const size   = fs.statSync(outPath).size;
    console.log(`[admin] audio uploaded: ${outName} (${size} B, crc32: ${crc32})`);
    invalidateDirCache(AUDIO_ROOT);
    sseEmit('audio-updated', { name: outName });
    return res.json({ name: outName, size, crc32, sha256, converted: false });
  }

  // Needs conversion via ffmpeg
  const reason = !isWav
    ? `not a WAV (${path.extname(origName) || 'unknown format'})`
    : 'wrong WAV format (needs 44100 Hz / 16-bit PCM LE)';
  console.log(`[admin] audio converting "${origName}": ${reason}`);

  if (fs.existsSync(outPath)) fs.unlinkSync(outPath);

  try {
    await new Promise((resolve, reject) => {
      execFile('ffmpeg',
        ['-y', '-i', tmpPath, '-acodec', 'pcm_s16le', '-ar', '44100', outPath],
        { timeout: 120000 },
        (err, _stdout, stderr) => {
          if (err) reject(new Error((stderr || err.message).slice(0, 400)));
          else     resolve();
        }
      );
    });
  } catch (convErr) {
    cleanup();
    console.error(`[admin] conversion failed: "${origName}" — ${convErr.message}`);
    return res.status(422).json({ error: `Conversion failed for "${origName}": ${convErr.message}` });
  }

  cleanup();

  if (!fs.existsSync(outPath)) {
    return res.status(422).json({ error: `Conversion produced no output for "${origName}"` });
  }

  const crc32  = fileCrc32(outPath);
  const sha256 = fileSha256(outPath);
  const size   = fs.statSync(outPath).size;
  console.log(`[admin] audio converted: "${origName}" → ${outName} (${size} B)`);
  invalidateDirCache(AUDIO_ROOT);
  sseEmit('audio-updated', { name: outName });
  return res.json({ name: outName, size, crc32, sha256, converted: true, originalName: origName });
});

app.post('/ota/admin/api/files/general', generalUpload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'no file received' });
  const crc32  = fileCrc32(req.file.path);
  const sha256 = fileSha256(req.file.path);
  console.log(`[admin] general file uploaded: ${req.file.originalname} (${req.file.size} B)`);
  invalidateDirCache(FILES_ROOT);
  sseEmit('general-updated', { name: req.file.originalname });
  res.json({ name: req.file.originalname, size: req.file.size, crc32, sha256 });
});

// ── Admin API — file deletes ──────────────────────────────────────────────────

function makeDeleteRoute(root) {
  return (req, res) => {
    const { filename } = req.params;
    if (!safeFilename(filename)) return res.status(400).json({ error: 'invalid filename' });
    const fp = path.join(root, filename);
    if (!fs.existsSync(fp)) return res.status(404).json({ error: 'not found' });
    try {
      fs.unlinkSync(fp);
      // Firmware sidecar (<file>.meta.json) goes with its .hex
      if (root === FIRMWARE_ROOT && fs.existsSync(fp + '.meta.json')) {
        try { fs.unlinkSync(fp + '.meta.json'); } catch (_) {}
      }
      invalidateDirCache(root);
      console.log(`[admin] deleted: ${fp}`);
      res.json({ deleted: filename });
    } catch (err) { res.status(500).json({ error: err.message }); }
  };
}

app.delete('/ota/admin/api/files/firmware/:filename', makeDeleteRoute(FIRMWARE_ROOT));
app.delete('/ota/admin/api/files/audio/:filename',    makeDeleteRoute(AUDIO_ROOT));
app.delete('/ota/admin/api/files/general/:filename',  makeDeleteRoute(FILES_ROOT));

app.patch('/ota/admin/api/files/audio/:filename', adminAuth, (req, res) => {
  const oldName = req.params.filename;
  if (!safeFilename(oldName)) return res.status(400).json({ error: 'invalid filename' });
  const rawNew = (req.body.newName || '').trim();
  if (!rawNew) return res.status(400).json({ error: 'newName required' });
  const newName = sanitizeAudioName(rawNew);
  const oldPath = path.join(AUDIO_ROOT, oldName);
  const newPath = path.join(AUDIO_ROOT, newName);
  if (!fs.existsSync(oldPath)) return res.status(404).json({ error: 'file not found' });
  if (oldName === newName) return res.json({ name: newName });
  if (fs.existsSync(newPath)) return res.status(409).json({ error: `"${newName}" already exists` });
  try {
    fs.renameSync(oldPath, newPath);
    invalidateDirCache(AUDIO_ROOT);
    console.log(`[admin] audio renamed: "${oldName}" → "${newName}"`);
    sseEmit('audio-updated', { name: newName, renamed: true, oldName });
    res.json({ name: newName });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/ota/admin/api/manifests/:modelId', (req, res) => {
  const { modelId } = req.params;
  if (!safeFilename(modelId)) return res.status(400).json({ error: 'invalid modelId' });
  const fp = path.join(MODELS_DIR, `${modelId}.json`);
  if (!fs.existsSync(fp)) return res.status(404).json({ error: 'not found' });
  try {
    fs.unlinkSync(fp);
    invalidateDirCache(MODELS_DIR);
    console.log(`[admin] manifest deleted: ${modelId}`);
    res.json({ deleted: modelId });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Admin API — save draft manifest (no token, no push) ───────────────────────

app.post('/ota/admin/api/manifests/draft', (req, res) => {
  const { modelId } = req.body || {};
  if (!modelId || !safeFilename(modelId))
    return res.status(400).json({ error: 'valid modelId required' });
  // Strip token and set update:false so devices ignore this draft
  const { downloadToken: _t, ...rest } = req.body;
  const draft = { ...rest, update: false, _draft: true };
  const fp = path.join(MODELS_DIR, `${modelId}.json`);
  try {
    fs.writeFileSync(fp, JSON.stringify(draft, null, 2));
    console.log(`[admin] draft saved: ${modelId}`);
    res.json({ saved: modelId });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Admin API — upload manifest (verify + token + MQTT push) ──────────────────
// Handles both firmware and files manifest types.

function buildFileEntry(id, audioRoot, filesRoot, baseUrl, pathPrefix) {
  if (!safeFilename(id)) return null;
  const isAudio = /\.wav$/i.test(id);
  const filePath = isAudio ? path.join(audioRoot, id) : path.join(filesRoot, id);
  const url      = isAudio
    ? `${baseUrl}${pathPrefix}/audio/${id}`
    : `${baseUrl}${pathPrefix}/files/${id}`;
  if (!fs.existsSync(filePath)) return null;
  return {
    op:     'put',
    id,
    url,
    crc32:  fileCrc32(filePath),
    size:   fs.statSync(filePath).size,
  };
}

app.post('/ota/admin/api/manifests/upload', (req, res) => {
  const {
    type           = 'firmware',
    modelId,
    version,
    firmwareFile,
    audioFiles     = [],
    files          = [],
    compatibleFrom = ['*'],
    tokenDays      = 30,
    reason         = 'Update available',
    delaySeconds   = 0,
    target         = 'group',
    force          = false,
  } = req.body || {};

  if (!modelId || !safeFilename(modelId))
    return res.status(400).json({ error: 'valid modelId required' });

  try {
    const tokenHex    = crypto.randomBytes(32).toString('hex');
    const tokenExpiry = Math.floor(Date.now() / 1000) + Number(tokenDays) * 86400;
    fs.writeFileSync(path.join(TOKEN_ROOT, `${tokenHex}_exp${tokenExpiry}`), '');
    const manifestId  = generateManifestId();

    let manifest;

    if (type === 'firmware') {
      if (!version || !firmwareFile)
        return res.status(400).json({ error: 'version and firmwareFile required for firmware type' });
      if (!safeFilename(firmwareFile))
        return res.status(400).json({ error: 'invalid firmwareFile' });

      const firmwarePath = path.join(FIRMWARE_ROOT, firmwareFile);
      if (!fs.existsSync(firmwarePath))
        return res.status(400).json({ error: `firmware file not found: ${firmwareFile}` });

      // Produce a versioned filename e.g. SSH-100-1.3.0.hex
      const ext            = path.extname(firmwareFile) || '.hex';
      const firmwareVersName = `${modelId}-${version}${ext}`;
      const versionedPath  = path.join(FIRMWARE_ROOT, firmwareVersName);
      if (firmwarePath !== versionedPath && !fs.existsSync(versionedPath)) {
        fs.copyFileSync(firmwarePath, versionedPath);
      }
      // Ensure the versioned copy has a sidecar (write if absent)
      const versionedMeta = versionedPath + '.meta.json';
      if (!fs.existsSync(versionedMeta)) {
        try {
          fs.writeFileSync(versionedMeta, JSON.stringify({
            targetModels: [modelId],
            version,
            uploadedAt: new Date().toISOString(),
          }, null, 2));
        } catch (_) {}
      }

      // Build audio entries
      const audioEntries = [];
      for (const af of audioFiles) {
        if (!safeFilename(af)) continue;
        const afPath = path.join(AUDIO_ROOT, af);
        if (!fs.existsSync(afPath)) { console.warn(`[admin] audio not found: ${af}`); continue; }
        audioEntries.push({
          id:     af,
          url:    `${FILES_BASE_URL}${FILES_PATH_PREFIX}/audio/${af}`,
          crc32:  fileCrc32(afPath),
          size:   fs.statSync(afPath).size,
        });
      }

      manifest = {
        manifestId,
        type: 'firmware',
        modelId,
        version,
        update: true,
        reason,
        compatibleFrom: Array.isArray(compatibleFrom) ? compatibleFrom : [compatibleFrom],
        downloadToken:  tokenHex,
        delaySeconds:   Number(delaySeconds) || 0,
        firmware: {
          version,
          url:    `${FILES_BASE_URL}${FILES_PATH_PREFIX}/firmware/${firmwareVersName}`,
          crc32:  fileCrc32(path.join(FIRMWARE_ROOT, firmwareVersName)),
          size:   fs.statSync(path.join(FIRMWARE_ROOT, firmwareVersName)).size,
        },
        audio: audioEntries,
      };

    } else if (type === 'files') {
      if (!files.length)
        return res.status(400).json({ error: 'files array required for files type' });

      const fileEntries = [];
      const errors      = [];
      for (const f of files) {
        if (!safeFilename(f.id)) { errors.push(`invalid id: ${f.id}`); continue; }
        if (f.op === 'delete') {
          fileEntries.push({ op: 'delete', id: f.id });
          continue;
        }
        const entry = buildFileEntry(f.id, AUDIO_ROOT, FILES_ROOT, FILES_BASE_URL, FILES_PATH_PREFIX);
        if (!entry) { errors.push(`file not found on server: ${f.id}`); continue; }
        fileEntries.push(entry);
      }

      if (errors.length)
        return res.status(400).json({ error: 'file verification failed', details: errors });

      manifest = {
        manifestId,
        type: 'files',
        modelId,
        update: true,
        reason,
        downloadToken: tokenHex,
        delaySeconds:  Number(delaySeconds) || 0,
        files: fileEntries,
      };

    } else {
      return res.status(400).json({ error: 'type must be firmware or files' });
    }

    const manifestPath = path.join(MODELS_DIR, `${modelId}.json`);
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    console.log(`[admin] manifest uploaded for ${modelId} (${type})`);

    const uploadTopic   = target === 'broadcast'
      ? `${MQTT_PREFIX}/$broadcast/$action`
      : `${MQTT_PREFIX}/$group/${modelId}/$action`;
    mqttPublish(uploadTopic, JSON.stringify({ act: 'frm', mdl: modelId, mid: manifestId, url: `/ota/v1/manifest`, token: tokenHex, ...(force ? { force: true } : {}) }), false);

    res.json(manifest);

  } catch (err) {
    console.error(`[admin] upload error: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// Backward-compat alias
app.post('/ota/admin/api/manifests/generate', (req, _res, next) => {
  req.url = '/ota/admin/api/manifests/upload';
  next('route');
});

// ── Admin API — save manifest definition (draft, no token, no push) ───────────
// Alias: /manifests/save and /manifests/draft both do the same thing.

function saveManifestDraft(req, res) {
  const { modelId } = req.body || {};
  if (!modelId || !safeFilename(modelId))
    return res.status(400).json({ error: 'valid modelId required' });
  const { downloadToken: _t, ...rest } = req.body;
  const draft = { ...rest, update: false, _draft: true };
  const fp = path.join(MODELS_DIR, `${modelId}.json`);
  try {
    fs.writeFileSync(fp, JSON.stringify(draft, null, 2));
    console.log(`[admin] manifest saved (draft): ${modelId}`);
    res.json({ saved: modelId });
  } catch (err) { res.status(500).json({ error: err.message }); }
}

app.post('/ota/admin/api/manifests/save',  saveManifestDraft);
app.post('/ota/admin/api/manifests/draft', saveManifestDraft);

// ── Admin API — push OTA (verify files → fresh token → write manifest → MQTT) ─
// Body: { modelId, nodePath? , broadcast?: true }
// nodePath targets:  scout/$group/<nodePath>/$action
// broadcast targets: scout/$broadcast/$action

app.post('/ota/admin/api/ota/push', (req, res) => {
  const { modelId, nodePath, broadcast, force = false, targetModels } = req.body || {};

  if (!modelId || !safeFilename(modelId))
    return res.status(400).json({ error: 'modelId required' });
  if (!broadcast && !nodePath)
    return res.status(400).json({ error: 'nodePath or broadcast:true required' });

  const manifestPath = path.join(MODELS_DIR, `${modelId}.json`);
  if (!fs.existsSync(manifestPath))
    return res.status(404).json({ error: `no manifest saved for ${modelId}` });

  let draft;
  try { draft = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); }
  catch (err) { return res.status(500).json({ error: 'failed to read manifest' }); }

  try {
    // Fresh download token for this push
    const tokenHex    = crypto.randomBytes(32).toString('hex');
    const tokenExpiry = Math.floor(Date.now() / 1000) + 30 * 86400;
    fs.writeFileSync(path.join(TOKEN_ROOT, `${tokenHex}_exp${tokenExpiry}`), '');

    // Strip draft-only fields before building the published manifest
    const { _draft: _d, firmwareFile, tokenDays: _td, ...rest } = draft;
    const type = rest.type || 'firmware';

    // Normalise compatibleFrom: the draft may store it as a raw string ("*")
    if (rest.compatibleFrom && !Array.isArray(rest.compatibleFrom)) {
      rest.compatibleFrom = rest.compatibleFrom === '*'
        ? ['*']
        : rest.compatibleFrom.split(',').map(s => s.trim()).filter(Boolean);
    }

    const manifestId = generateManifestId();
    const manifest = { ...rest, update: true, downloadToken: tokenHex, manifestId };

    if (type === 'firmware') {
      // Resolve firmware filename: prefer the direct draft field (most reliable),
      // fall back to extracting from firmware.url (legacy manifests written by old code)
      let fwFilename = null;
      if (firmwareFile && safeFilename(firmwareFile)) {
        fwFilename = firmwareFile;
      } else if (manifest.firmware?.url) {
        const extracted = decodeURIComponent(manifest.firmware.url.split('/').pop());
        if (safeFilename(extracted)) fwFilename = extracted;
      }

      if (!fwFilename)
        return res.status(400).json({ error: 'cannot determine firmware filename from saved manifest — re-save from Manifest Builder then push again' });

      const fwPath = path.join(FIRMWARE_ROOT, fwFilename);
      if (!fs.existsSync(fwPath))
        return res.status(400).json({ error: `firmware file not found: ${fwFilename}` });

      manifest.firmware = {
        version: manifest.version || '0.0.0',
        url:    `${FILES_BASE_URL}${FILES_PATH_PREFIX}/firmware/${fwFilename}`,
        crc32:  fileCrc32(fwPath),
        size:   fs.statSync(fwPath).size,
      };

    } else if (type === 'files') {
      const errors = [];
      manifest.files = (manifest.files || []).map(f => {
        if (f.op === 'delete') return f;
        const inAudio = path.join(AUDIO_ROOT, f.id);
        const inFiles = path.join(FILES_ROOT, f.id);
        const fp = fs.existsSync(inAudio) ? inAudio : fs.existsSync(inFiles) ? inFiles : null;
        if (!fp) { errors.push(`file not found: ${f.id}`); return f; }
        return { ...f, crc32: fileCrc32(fp), size: fs.statSync(fp).size };
      });
      if (errors.length) return res.status(400).json({ error: 'file verification failed', details: errors });
    }

    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    const topic   = broadcast
      ? `${MQTT_PREFIX}/$broadcast/$action`
      : `${MQTT_PREFIX}/$group/${nodePath}/$action`;
    // Token is the authorization credential for the device to access OTA endpoints.
    // Only devices on the broker receive it; they present it as Bearer on all OTA requests.

    // Build the list of model IDs to target — supports migration pushes to multiple models.
    // Each model gets its own trigger with the matching mdl field so devices can filter.
    const models = Array.isArray(targetModels) && targetModels.length > 0
      ? targetModels.filter(m => m && safeFilename(m))
      : [modelId];

    const publishedTopics = [];
    for (const mdl of models) {
      const mdlTopic  = broadcast
        ? `${MQTT_PREFIX}/$broadcast/$action`
        : `${MQTT_PREFIX}/$group/${nodePath}/$action`;
      const mdlPayload = JSON.stringify({
        act: 'frm', mdl, mid: manifestId, url: `/ota/v1/manifest`, token: tokenHex,
        ...(force ? { force: true } : {}),
      });
      mqttPublish(mdlTopic, mdlPayload, false);
      publishedTopics.push(mdlTopic);
      console.log(`[admin] OTA pushed: ${mdlTopic} (mdl=${mdl}${force ? ', force' : ''})`);
    }

    res.json({ published: true, topics: publishedTopics, manifest });

  } catch (err) {
    console.error(`[admin] push error: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// ── MQTT target resolution ────────────────────────────────────────────────────
// Resolves the smartest set of MQTT topics for a given array of device MACs:
//   1. $broadcast       — if every currently-online device is selected
//   2. $group/<node>    — for each node where ALL online members are selected
//   3. scout/<MAC>/$action — for individual devices (partial node coverage or no node)
//
// The same manifest payload is published to every resolved topic.

function resolvePublishTargets(deviceIds, { exact = false } = {}) {
  // exact: one topic per selected device, never collapsed into a group or
  // broadcast topic.  Used for forced firmware pushes — a collapsed topic
  // also reaches devices nobody selected (e.g. ones that came online after
  // the selection was made, or share a node path).
  if (exact) return [...new Set(deviceIds)].map(mac => `${MQTT_PREFIX}/${mac}/$action`);

  const cutoff   = Date.now() - DEVICE_TIMEOUT_MS;
  const selSet   = new Set(deviceIds);

  const allOnline = [...deviceLastSeen.entries()]
    .filter(([, ts]) => ts > cutoff)
    .map(([id]) => id);

  // If the selection covers every online device → single broadcast
  if (allOnline.length > 0 && allOnline.every(id => selSet.has(id))) {
    return [`${MQTT_PREFIX}/$broadcast/$action`];
  }

  // Count online devices per node (across ALL online devices, not just selected)
  const onlineCountByNode = new Map();
  for (const id of allOnline) {
    const node = deviceInfo.get(id)?.node;
    if (node) onlineCountByNode.set(node, (onlineCountByNode.get(node) || 0) + 1);
  }

  // Group the selected devices by their known node
  const selectedByNode = new Map();
  const noNode = [];
  for (const mac of deviceIds) {
    const node = deviceInfo.get(mac)?.node;
    if (!node) { noNode.push(mac); continue; }
    if (!selectedByNode.has(node)) selectedByNode.set(node, []);
    selectedByNode.get(node).push(mac);
  }

  const topics = [];
  for (const [node, macs] of selectedByNode.entries()) {
    const totalOnline = onlineCountByNode.get(node) || 0;
    if (totalOnline > 0 && macs.length === totalOnline) {
      // All online devices in this node are selected → group topic
      topics.push(`${MQTT_PREFIX}/$group/${node}/$action`);
    } else {
      // Partial selection → individual device topics
      for (const mac of macs) topics.push(`${MQTT_PREFIX}/${mac}/$action`);
    }
  }

  // Devices with no known node are always targeted individually
  for (const mac of noNode) topics.push(`${MQTT_PREFIX}/${mac}/$action`);

  return [...new Set(topics)];
}

// ── Admin API — auto push-firmware (inline manifest generation) ───────────────
// POST /ota/admin/api/ota/push-firmware
// Body: { firmwareFile, nodePath?, broadcast?, deviceIds? }
// Derives version from filename (fw-x.y.z.hex), generates token, writes manifest, publishes MQTT.

app.post('/ota/admin/api/ota/push-firmware', (req, res) => {
  const { firmwareFile, nodePath, broadcast, deviceIds, backup, progress, force, targetModels } = req.body || {};

  if (!firmwareFile || !safeFilename(firmwareFile))
    return res.status(400).json({ error: 'firmwareFile required' });
  if (!broadcast && !nodePath && (!Array.isArray(deviceIds) || !deviceIds.length))
    return res.status(400).json({ error: 'nodePath, broadcast:true, or deviceIds required' });

  const fwPath = path.join(FIRMWARE_ROOT, firmwareFile);
  if (!fs.existsSync(fwPath))
    return res.status(400).json({ error: `firmware file not found: ${firmwareFile}` });

  // Platform guard.  Model (LED board) is never enforced here — converting a
  // unit to another model is a supported, forced push.  Platform (MCU) is:
  // selected devices on another platform are skipped, and the manifest
  // carries firmware.platform so devices reached by group/broadcast topics
  // refuse it themselves (firmware ≥ 1.3.4; FlasherX FLASH_ID check below that).
  const fwPlatform = readFirmwareMeta(fwPath).platform || null;
  if (!fwPlatform)
    return res.status(400).json({ error: `cannot determine MCU platform of ${firmwareFile}` });
  let targetIds = Array.isArray(deviceIds) ? deviceIds : [];
  const skipped = [];
  if (!broadcast && targetIds.length) {
    targetIds = targetIds.filter(id => {
      const plt = devicePlatform(id);
      if (plt === fwPlatform) return true;
      skipped.push({ id, platform: plt, reason: `platform mismatch (device ${plt}, firmware ${fwPlatform})` });
      return false;
    });
    if (!targetIds.length)
      return res.status(400).json({ error: 'no selected device matches the firmware platform', firmwarePlatform: fwPlatform, skipped });
  }

  // Derive version and model from filename: SSH-100-1.3.0.hex → {model:'SSH-100', version:'1.3.0'}
  // Also handles legacy fw-1.3.0.hex and scout-1.0.0.hex patterns.
  const prefixMatch = firmwareFile.match(/^(.*?)-(\d+\.\d+\.\d+)/);
  const version     = prefixMatch ? prefixMatch[2] : path.basename(firmwareFile, path.extname(firmwareFile));

  // Model: prefer sidecar targetModels[0], then filename prefix, then server default
  let modelId = DEVICE_MODEL;
  const metaPath = fwPath + '.meta.json';
  if (fs.existsSync(metaPath)) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      if (Array.isArray(meta.targetModels) && meta.targetModels.length) modelId = meta.targetModels[0];
    } catch (_) {}
  } else if (prefixMatch && prefixMatch[1] && prefixMatch[1] !== 'fw') {
    modelId = prefixMatch[1];
  }

  try {
    const tokenHex    = crypto.randomBytes(32).toString('hex');
    const tokenExpiry = Math.floor(Date.now() / 1000) + 30 * 86400;
    fs.writeFileSync(path.join(TOKEN_ROOT, `${tokenHex}_exp${tokenExpiry}`), '');

    // Reuse existing manifestId if the same firmware is being pushed again;
    // only generate a new one when the firmware file or version changes.
    const manifestPath = path.join(MODELS_DIR, `${modelId}.json`);
    let manifestId;
    try {
      const existing = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      manifestId = (existing.firmware?.url?.endsWith(firmwareFile) && existing.version === version && existing.manifestId)
        ? existing.manifestId
        : generateManifestId();
    } catch (_) { manifestId = generateManifestId(); }

    // Validate backup value — only accepted values are 'file', 'program', or absent
    const VALID_BACKUP = ['file', 'program'];
    const backupMode = backup && VALID_BACKUP.includes(backup) ? backup : undefined;

    const manifest = {
      manifestId,
      type:          'firmware',
      modelId,
      version,
      update:        true,
      reason:        'Firmware update available',
      compatibleFrom: ['*'],
      downloadToken: tokenHex,
      delaySeconds:  0,
      backup:        backupMode,
      progress:      progress ? true : undefined,
      firmware: {
        version,
        url:    `${FILES_BASE_URL}${FILES_PATH_PREFIX}/firmware/${firmwareFile}`,
        crc32:  fileCrc32(fwPath),
        size:   fs.statSync(fwPath).size,
        // force=true bypasses the device-side version guard (same-version skip).
        // Distinct from the MQTT payload force which bypasses the model check.
        force:  force ? true : undefined,
        // MCU platform — devices refuse a mismatch (not overridable by force)
        platform: fwPlatform,
      },
    };

    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    const topics = broadcast
      ? [`${MQTT_PREFIX}/$broadcast/$action`]
      : targetIds.length
        ? resolvePublishTargets(targetIds, { exact: !!force })
        : [`${MQTT_PREFIX}/$group/${nodePath}/$action`];

    // Build the list of model IDs to broadcast as mdl in the trigger.
    // Supports migration pushes: e.g. targetModels=["SSH-100","SF-100"] sends a
    // separate trigger for each so old SF-100 devices (which ignore force) still
    // match their compiled model and accept the firmware.
    const models = Array.isArray(targetModels) && targetModels.length > 0
      ? targetModels.filter(m => m && safeFilename(m))
      : [modelId];

    for (const topic of topics) {
      for (const mdl of models) {
        mqttPublish(topic, JSON.stringify({
          act: 'frm', mdl, plt: fwPlatform, mid: manifestId, url: `/ota/v1/manifest`, token: tokenHex,
          ...(force ? { force: true } : {}),
        }), false);
      }
    }

    const topicSummary = topics.length === 1 ? topics[0] : `${topics.length} topics`;
    console.log(`[admin] firmware push: ${firmwareFile} v${version} → ${topicSummary}`);

    // Record push event in reports log
    writeReport({
      type:      'push',
      timestamp: new Date().toISOString(),
      pushId:    manifestId,
      category:  'firmware',
      version,
      files:     [firmwareFile],
      topics,
      manifest:  { manifestId, modelId, type: 'firmware', version, firmware: manifest.firmware },
    });
    pushManifests.set(tokenHex, { manifestId, category: 'firmware', version, files: [firmwareFile] });

    res.json({ published: true, topic: topicSummary, topics, version, platform: fwPlatform,
               ...(skipped.length ? { skipped } : {}), manifest });
  } catch (err) {
    console.error(`[admin] push-firmware error: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// ── Admin API — auto push-files (inline manifest generation) ──────────────────
// POST /ota/admin/api/ota/push-files
// Body: { files: [{op, id}], nodePath?, broadcast? }
// Generates token, resolves checksums for 'put' ops, writes manifest, publishes MQTT.

app.post('/ota/admin/api/ota/push-files', (req, res) => {
  const { files = [], nodePath, broadcast, deviceIds, sync = false, progress } = req.body || {};

  if (!files.length)
    return res.status(400).json({ error: 'files array required' });
  if (!broadcast && !nodePath && (!Array.isArray(deviceIds) || !deviceIds.length))
    return res.status(400).json({ error: 'nodePath, broadcast:true, or deviceIds required' });

  try {
    const tokenHex    = crypto.randomBytes(32).toString('hex');
    const tokenExpiry = Math.floor(Date.now() / 1000) + 30 * 86400;
    fs.writeFileSync(path.join(TOKEN_ROOT, `${tokenHex}_exp${tokenExpiry}`), '');
    const manifestId  = generateManifestId();

    const errors      = [];
    const fileEntries = files.map(f => {
      if (!safeFilename(f.id)) { errors.push(`invalid id: ${f.id}`); return f; }
      if (f.op === 'delete') return { op: 'delete', id: f.id };
      const entry = buildFileEntry(f.id, AUDIO_ROOT, FILES_ROOT, FILES_BASE_URL, FILES_PATH_PREFIX);
      if (!entry) { errors.push(`file not found on server: ${f.id}`); return f; }
      return entry;
    });

    if (errors.length)
      return res.status(400).json({ error: 'file verification failed', details: errors });

    const manifest = {
      manifestId,
      type:          'files',
      modelId:       '*',
      update:        true,
      reason:        sync ? 'Audio sync' : 'File transfer',
      downloadToken: tokenHex,
      delaySeconds:  0,
      sync:          sync ? true : undefined,
      progress:      progress ? true : undefined,
      files:         fileEntries,
    };

    // Files are model-agnostic — write manifest under a shared key
    const manifestPath = path.join(MODELS_DIR, `_files.json`);
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    // Build MQTT triggers.
    // - broadcast / nodePath: unknown mix of models → mdl:"" bypasses device model guard
    // - selected devices: group by known model from deviceInfo so each device sees its
    //   own model in the trigger (or "" for devices with no known model)
    let mqttTriggers; // Array of { topics: string[], mdl: string }
    if (broadcast) {
      mqttTriggers = [{ topics: [`${MQTT_PREFIX}/$broadcast/$action`], mdl: '' }];
    } else if (deviceIds?.length) {
      const modelGroups = new Map(); // model string → deviceId[]
      for (const id of deviceIds) {
        const mdl = deviceInfo.get(id)?.model || '';
        if (!modelGroups.has(mdl)) modelGroups.set(mdl, []);
        modelGroups.get(mdl).push(id);
      }
      mqttTriggers = [];
      for (const [mdl, ids] of modelGroups) {
        mqttTriggers.push({ topics: resolvePublishTargets(ids), mdl });
      }
    } else {
      mqttTriggers = [{ topics: [`${MQTT_PREFIX}/$group/${nodePath}/$action`], mdl: '' }];
    }

    const allTopics = mqttTriggers.flatMap(t => t.topics);
    for (const { topics, mdl } of mqttTriggers) {
      const payload = JSON.stringify({ act: 'frm', mdl, mid: manifestId, url: `/ota/v1/manifest`, token: tokenHex });
      for (const topic of topics) mqttPublish(topic, payload, false);
    }

    const topicSummary = allTopics.length === 1 ? allTopics[0] : `${allTopics.length} topics`;
    console.log(`[admin] files push: ${files.length} op(s) → ${topicSummary}`);

    // Record push event in reports log
    writeReport({
      type:      'push',
      timestamp: new Date().toISOString(),
      pushId:    manifestId,
      category:  'files',
      files:     files.map(f => (f.op === 'delete' ? `delete:${f.id}` : f.id)),
      topics:    allTopics,
      manifest:  { manifestId, modelId: '*', type: 'files', sync: sync || undefined, files: fileEntries },
    });
    pushManifests.set(tokenHex, { manifestId, category: 'files', files: files.map(f => f.id) });

    res.json({ published: true, topic: topicSummary, topics: allTopics, manifest });
  } catch (err) {
    console.error(`[admin] push-files error: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// ── VS Code / CI automated upload endpoint ────────────────────────────────────
// POST /ota/admin/api/upload
// Headers: Authorization: Bearer <ADMIN_TOKEN>
// Form:    file=<firmware.hex>  model=SF-100  version=1.2.0  push=true  target=group

app.post('/ota/admin/api/upload', adminAuth, firmwareUpload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'no .hex file received' });

  // Same image check as the admin upload — CI builds must target a known platform
  const tgt = verifyFirmwareTarget(req.file.path);
  if (!tgt.ok) {
    try { fs.unlinkSync(req.file.path); } catch (_) {}
    return res.status(400).json({ error: tgt.reason, foundTarget: tgt.foundTarget || null });
  }

  const crc32val = fileCrc32(req.file.path);
  const sha256   = fileSha256(req.file.path);
  const result   = { name: req.file.originalname, size: req.file.size, crc32: crc32val, sha256 };

  const model   = (req.body.model   || '').trim();
  const version = (req.body.version || '').trim();
  const push    = req.body.push === 'true';
  const target  = req.body.target || 'group';

  if (push && model) {
    const ext              = path.extname(req.file.originalname) || '.hex';
    const firmwareVersName = version ? `${model}-${version}${ext}` : req.file.originalname;
    const versionedPath    = path.join(FIRMWARE_ROOT, firmwareVersName);
    if (req.file.path !== versionedPath && !fs.existsSync(versionedPath)) {
      fs.copyFileSync(req.file.path, versionedPath);
    }
    try {
      const tokenHex    = crypto.randomBytes(32).toString('hex');
      const tokenExpiry = Math.floor(Date.now() / 1000) + 30 * 86400;
      fs.writeFileSync(path.join(TOKEN_ROOT, `${tokenHex}_exp${tokenExpiry}`), '');
      const manifestId  = generateManifestId();

      const manifest = {
        manifestId,
        type: 'firmware',
        modelId: model,
        version: version || '0.0.0',
        update:  true,
        reason:  'VS Code / CI build upload',
        compatibleFrom: ['*'],
        downloadToken:  tokenHex,
        delaySeconds:   0,
        firmware: {
          version: version || '0.0.0',
          url:    `${FILES_BASE_URL}${FILES_PATH_PREFIX}/firmware/${firmwareVersName}`,
          crc32:  fileCrc32(versionedPath),
          sha256: fileSha256(versionedPath),
          size:   fs.statSync(versionedPath).size,
        },
        audio: [],
      };

      const manifestPath = path.join(MODELS_DIR, `${model}.json`);
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

      const ciTopic   = target === 'broadcast'
        ? `${MQTT_PREFIX}/$broadcast/$action`
        : `${MQTT_PREFIX}/$group/${model}/$action`;
      mqttPublish(ciTopic, JSON.stringify({ act: 'frm', mdl: model, mid: manifestId, url: `/ota/v1/manifest`, token: tokenHex }), false);
      result.topic = ciTopic;

      result.pushed   = true;
      result.topic    = target === 'broadcast'
        ? `${MQTT_PREFIX}/$broadcast/$action`
        : `${MQTT_PREFIX}/$group/${model}/$action`;
      result.manifest = manifest;
    } catch (err) {
      result.pushError = err.message;
    }
  }

  console.log(`[upload] ${req.file.originalname} push=${push} model=${model}`);
  res.json(result);
});

// ── Report helpers ────────────────────────────────────────────────────────────

// Parsed updates.log cached in-process; invalidated on every write.  Without
// this every /reports and /reports/stats call full-scans + JSON.parses the
// entire log, which is both slow and amplifies any request burst.
let reportsCache = null; // { parsedAt, entries, combined, stats }
function invalidateReportsCache() { reportsCache = null; }

function readReportsCached() {
  if (reportsCache) return reportsCache;
  const logPath = path.join(REPORTS_ROOT, 'updates.log');
  const entries = fs.existsSync(logPath)
    ? fs.readFileSync(logPath, 'utf8').split('\n').filter(l => l.trim())
        .map(l => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean)
    : [];

  const pushMap       = new Map();
  const devicesByPush = new Map();
  const legacy        = [];
  for (const e of entries) {
    if (e.type === 'push') pushMap.set(e.pushId, { ...e, devices: [] });
    else if (e.type === 'device') {
      if (e.pushId) {
        if (!devicesByPush.has(e.pushId)) devicesByPush.set(e.pushId, []);
        devicesByPush.get(e.pushId).push(e);
      } else legacy.push(e);
    } else legacy.push(e);
  }
  for (const [pushId, devices] of devicesByPush) {
    if (pushMap.has(pushId)) pushMap.get(pushId).devices = devices;
    else legacy.push(...devices);
  }
  const combined = [...pushMap.values(), ...legacy]
    .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));

  const pushes  = entries.filter(e => e.type === 'push');
  const devEvts = entries.filter(e => e.type === 'device' || !e.type);
  const stats = {
    total:   pushes.length || devEvts.length,
    success: devEvts.filter(e => e.status === 'applied').length,
    failed:  devEvts.filter(e => e.status === 'failed').length,
    devices: new Set(devEvts.map(e => e.deviceId).filter(Boolean)).size,
    last:    entries.length ? entries[entries.length - 1].timestamp : null,
  };

  reportsCache = { parsedAt: Date.now(), entries, combined, stats };
  return reportsCache;
}

function writeReport(entry) {
  try {
    fs.mkdirSync(REPORTS_ROOT, { recursive: true });
    fs.appendFileSync(path.join(REPORTS_ROOT, 'updates.log'), JSON.stringify(entry) + '\n');
    invalidateReportsCache();
    sseEmit('report-created', { entry });
  } catch (err) {
    console.error(`[report] failed to write log: ${err.message}`);
  }
}

// Audit log for user-management actions.  Lands in the same updates.log
// as device reports — the Reports tab in the admin UI surfaces both.
// `event` is one of: user-created, user-updated, user-deleted,
// sessions-cleared.  `target` is the affected username (or '*' for
// session-clear).  `actor` is the username making the change.
// `details` is a small object with audit-relevant fields only — never
// password material.
function writeUserAudit(event, target, actor, details = {}) {
  writeReport({
    type:      'user-event',
    timestamp: new Date().toISOString(),
    event,
    target:    target || null,
    actor:     actor  || null,
    details,
  });
}

// ── Admin API — reports ───────────────────────────────────────────────────────

app.get('/ota/admin/api/reports', (req, res) => {
  const page         = Math.max(0, parseInt(req.query.page  || '0', 10));
  const limit        = Math.min(200, Math.max(1, parseInt(req.query.limit || '50', 10)));
  const filterStatus = (req.query.status || '').trim().toLowerCase();
  const filterDevice = (req.query.device || '').trim().toLowerCase();
  try {
    let combined = readReportsCached().combined;
    if (filterStatus) {
      combined = combined.filter(e => {
        if (e.type === 'push') {
          if (filterStatus === 'applied') return (e.devices || []).some(d => d.status === 'applied');
          if (filterStatus === 'failed')  return (e.devices || []).some(d => d.status === 'failed');
          if (filterStatus === 'started') return (e.devices || []).length === 0;
          return false;
        }
        return (e.status || '').toLowerCase() === filterStatus;
      });
    }
    if (filterDevice) {
      combined = combined.filter(e => {
        if (e.type === 'push') {
          return (e.topics || []).some(t => t.toLowerCase().includes(filterDevice))
              || (e.devices || []).some(d => (d.deviceId || '').toLowerCase().includes(filterDevice));
        }
        return (e.deviceId || '').toLowerCase().includes(filterDevice);
      });
    }
    const total = combined.length;
    res.json({ total, page, limit, entries: combined.slice(page * limit, page * limit + limit) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/ota/admin/api/reports/stats', (_req, res) => {
  try {
    res.json(readReportsCached().stats);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/ota/admin/api/reports/export', adminAuth, (req, res) => {
  const logPath = path.join(REPORTS_ROOT, 'updates.log');
  try {
    if (!fs.existsSync(logPath)) { res.setHeader('Content-Type', 'text/csv'); return res.send('timestamp,deviceId,modelId,firmwareVersion,status,ip\n'); }
    const entries = fs.readFileSync(logPath, 'utf8').split('\n').filter(l => l.trim()).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const csv = ['timestamp,deviceId,modelId,firmwareVersion,status,ip',
      ...entries.map(e => [e.timestamp, e.deviceId, e.modelId, e.firmwareVersion, e.status, e.ip].map(v => `"${(v||'').replace(/"/g,'""')}"`).join(','))
    ].join('\n');
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="signalfi-reports-${new Date().toISOString().slice(0,10)}.csv"`);
    res.send(csv);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Device file streaming with live progress tracking ─────────────────────────
// Node.js streams firmware/audio/config/general files directly so we can
// emit per-device progress events to the admin SSE channel.  nginx proxies
// all /ota/v1/ file requests here (proxy_buffering off) instead of serving
// them via alias, so we see every byte in-flight.

function _bearerToken(req) {
  const auth = req.headers['authorization'] || '';
  return auth.startsWith('Bearer ') ? auth.slice(7).trim() : null;
}

function streamFile(req, res, filePath, category) {
  if (!fs.existsSync(filePath)) return res.status(404).send('Not found');

  const bearerToken = _bearerToken(req); // captured for device report in _finish

  const stat      = fs.statSync(filePath);
  const total     = stat.size;
  const ip        = req.headers['x-real-ip']
                  || (req.headers['x-forwarded-for'] || '').split(',')[0].trim()
                  || req.socket.remoteAddress || 'unknown';
  const filename  = path.basename(filePath);
  const sessionId = crypto.randomBytes(8).toString('hex');
  const startedAt = Date.now();
  const contentType = category === 'config' ? 'application/json' : 'application/octet-stream';

  res.setHeader('Content-Type',   contentType);
  res.setHeader('Content-Length', total);
  res.setHeader('Accept-Ranges',  'bytes');
  res.flushHeaders();

  // MQTT progress events (scout/<MAC>/$ota/progress) are the authoritative source for
  // all activity rows in the admin panel.  HTTP never emits device-connect or
  // device-progress — devices behind NAT share an IP so ipToDevice can't reliably
  // correlate HTTP sessions to device IDs anyway.
  // The devId / useMqtt lookup is kept only for abort detection in _finish below.
  const devId   = ipToDevice.get(ip);
  const useMqtt = !!(devId && mqttDownloads.has(devId));

  const dl = { sessionId, ip, file: filename, category, total, sent: 0, startedAt, lastReportAt: startedAt };
  activeDownloads.set(sessionId, dl);

  const stream = fs.createReadStream(filePath, { highWaterMark: 65536 });

  // Backpressure pump — gate writes on drain so the kernel TCP send buffer doesn't
  // absorb the whole file at disk speed (which would defeat MQTT progress accuracy).
  stream.on('data', chunk => {
    dl.sent += chunk.length;
    const ok = res.write(chunk);
    if (!ok) {
      stream.pause();
      res.once('drain', () => stream.resume());
    }
  });

  const _finish = (aborted) => {
    if (!activeDownloads.has(sessionId)) return;
    activeDownloads.delete(sessionId);
    const durationMs = Date.now() - startedAt;
    if (useMqtt) {
      // MQTT idle status handles device-done normally (device sends idle after sync).
      // Only emit aborted here if TCP drops before MQTT idle arrives (e.g. mid-transfer crash).
      if (aborted && devId && mqttDownloads.has(devId)) {
        mqttDownloads.delete(devId);
        sseEmit('device-aborted', { sessionId: devId, ip, file: filename, category, sent: dl.sent, total, durationMs });
      }
    } else {
      if (aborted) {
        sseEmit('device-aborted', { sessionId, ip, file: filename, category, sent: dl.sent, total, durationMs });
      } else {
        sseEmit('device-done', { sessionId, ip, file: filename, category, total, durationMs });
      }
    }

    // Write device completion record for all non-config, non-aborted transfers
    if (!aborted && category !== 'config') {
      const pushInfo = bearerToken ? pushManifests.get(bearerToken) : null;
      const deviceId = devId || ipToDevice.get(ip) || null;
      const info     = deviceId ? (deviceInfo.get(deviceId) || {}) : {};
      const version  = pushInfo?.version
                     || (filename.match(/fw-(\d+\.\d+\.\d+)/i) || [])[1]
                     || null;
      writeReport({
        type:       'device',
        timestamp:  new Date().toISOString(),
        pushId:     pushInfo?.manifestId || null,
        deviceId:   deviceId || ip,
        ip,
        node:       info.node || null,
        file:       filename,
        category,
        version,
        durationMs,
        status:     'applied',
      });
    }
  };

  stream.on('end',   ()    => { res.end(); _finish(false); });
  stream.on('error', (err) => {
    activeDownloads.delete(sessionId);
    const errSessionId = useMqtt ? devId : sessionId;
    if (useMqtt && devId) mqttDownloads.delete(devId);
    sseEmit('device-error', { sessionId: errSessionId, ip, file: filename, category, error: err.message });
    if (!res.headersSent) res.status(500).end();
    else res.end();
  });
  req.on('close', () => { stream.destroy(); _finish(true); });
}

// Firmware, audio, config, general files — all served via streamFile so the
// admin panel can see live per-device download progress.

app.get('/ota/v1/firmware/:filename', (req, res) => {
  if (!validateToken(_bearerToken(req))) return res.status(401).end();
  const safe = path.basename(req.params.filename);
  streamFile(req, res, path.join(FIRMWARE_ROOT, safe), 'firmware');
});

app.get('/ota/v1/audio/:filename', (req, res) => {
  if (!validateToken(_bearerToken(req))) return res.status(401).end();
  const safe = path.basename(req.params.filename);
  streamFile(req, res, path.join(AUDIO_ROOT, safe), 'audio');
});

// Config allows sub-paths: /ota/v1/config/models/foo.json, /ota/v1/config/devices/bar.json
app.get('/ota/v1/config/*', (req, res) => {
  if (!validateToken(_bearerToken(req))) return res.status(401).end();
  const segments = (req.params[0] || '').split('/').map(s => path.basename(s)).filter(Boolean);
  if (!segments.length) return res.status(400).end();
  streamFile(req, res, path.join(CONFIG_ROOT, ...segments), 'config');
});

app.get('/ota/v1/files/:filename', (req, res) => {
  if (!validateToken(_bearerToken(req))) return res.status(401).end();
  if (!safeFilename(req.params.filename)) return res.status(400).send('Invalid filename');
  streamFile(req, res, path.join(FILES_ROOT, req.params.filename), 'general');
});

// Current active downloads — used by admin panel to seed state on page load.
// MQTT-tracked entries (accurate device-side progress) take priority over HTTP fallbacks.
app.get('/ota/admin/api/active-downloads', adminAuth, (_req, res) => {
  // Deduplicate: if both MQTT and HTTP are tracking the same file for the same device,
  // return only the MQTT entry (it has accurate progress).
  const mqttDeviceIds = new Set([...mqttDownloads.values()].map(d => d.sessionId));
  const httpOnly = [...activeDownloads.values()].filter(d => {
    const dId = ipToDevice.get(d.ip);
    return !dId || !mqttDeviceIds.has(dId);
  });
  res.json([...mqttDownloads.values(), ...httpOnly]);
});

// ── Device API routes ─────────────────────────────────────────────────────────

app.get('/ota/v1/health', (_req, res) => res.json({ status: 'ok' }));
app.get('/ota/health',    (_req, res) => res.json({ status: 'ok' }));

app.get('/ota/v1/manifest', (req, res) => {
  const manifestId      = req.query.manifestId || null;
  const modelId         = req.query.modelId    || null;
  const firmwareVersion = req.query.firmwareVersion || null;

  if (!manifestId && !modelId)
    return res.status(400).json({ error: 'manifestId or modelId query parameter required' });

  // Token auth: device presents token received via MQTT as Bearer header or ?token= query param
  let token = null;
  const auth = req.headers['authorization'];
  if (auth && auth.startsWith('Bearer ')) token = auth.slice(7).trim();
  if (!token) token = req.query.token || null;
  if (!validateToken(token)) return res.status(401).json({ valid: false });

  let filePath = null;
  let resolvedModelId = modelId;

  if (manifestId) {
    // Scan models/ directory for a manifest whose manifestId field matches
    const modelsDir = path.join(MANIFEST_ROOT, 'models');
    try {
      const entries = fs.readdirSync(modelsDir).filter(f => f.endsWith('.json'));
      for (const entry of entries) {
        const p = path.join(modelsDir, entry);
        try {
          const m = JSON.parse(fs.readFileSync(p, 'utf8'));
          if (m.manifestId === manifestId) {
            filePath = p;
            resolvedModelId = m.modelId || entry.replace('.json', '');
            console.log(`[manifest] manifestId=${manifestId} -> ${entry}`);
            break;
          }
        } catch (_) { /* skip unreadable files */ }
      }
    } catch (err) {
      console.error(`[manifest] failed to scan models dir: ${err.message}`);
      return res.status(500).json({ error: 'failed to scan manifests' });
    }
    if (!filePath) return res.status(404).json({ error: 'no manifest found for this manifestId' });
  } else {
    // Legacy modelId-based lookup
    const modelPath   = path.join(MANIFEST_ROOT, 'models', `${modelId}.json`);
    const defaultPath = path.join(MANIFEST_ROOT, 'default.json');
    if (fs.existsSync(modelPath))        { filePath = modelPath;   console.log(`[manifest] modelId=${modelId} -> model manifest`); }
    else if (fs.existsSync(defaultPath)) { filePath = defaultPath; console.log(`[manifest] modelId=${modelId} -> default manifest`); }
    else return res.status(404).json({ error: 'no manifest found for this model' });
  }

  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(filePath, 'utf8')); }
  catch (err) {
    console.error(`[manifest] failed to read ${filePath}: ${err.message}`);
    return res.status(500).json({ error: 'failed to read manifest' });
  }

  // Draft manifests (update:false) are sent as-is — device won't act
  if (manifest.update && manifest.type !== 'files') {
    const compatibleFrom = manifest.compatibleFrom;
    if (Array.isArray(compatibleFrom) && compatibleFrom.length > 0 && !compatibleFrom.includes('*')) {
      if (!firmwareVersion || !compatibleFrom.includes(firmwareVersion)) {
        return res.json({ modelId: resolvedModelId, update: false, reason: 'current firmware version not eligible' });
      }
    }
  }

  const { compatibleFrom: _strip, _draft, ...response } = manifest;
  response.modelId = resolvedModelId;
  // Every device pulls its manifest here, whichever route built it (push,
  // push-firmware, CI upload, saved draft) — stamp the firmware's MCU platform
  // so the device-side platform guard always has it.
  if (response.firmware && typeof response.firmware === 'object' && !response.firmware.platform) {
    const plt = manifestFirmwarePlatform(response);
    if (plt) response.firmware = { ...response.firmware, platform: plt };
  }
  res.json(response);
});

app.get('/ota/manifest', (req, res) =>
  res.redirect(307, '/ota/v1/manifest?' + new URLSearchParams(req.query).toString()));

app.get('/ota/v1/validate', (req, res) => {
  let token = null;
  const auth = req.headers['authorization'];
  if (auth && auth.startsWith('Bearer ')) token = auth.slice(7).trim();
  if (!token) {
    const originalUri = req.headers['x-original-uri'];
    if (originalUri) {
      try { token = new URL(originalUri, 'http://x').searchParams.get('token'); } catch (_) {}
    }
  }
  if (!validateToken(token)) return res.status(401).json({ valid: false });
  res.json({ valid: true });
});

app.post('/ota/v1/report', (req, res) => {
  const { deviceId, modelId, firmwareVersion, status } = req.body || {};
  const entry = {
    // No 'type' field — legacy format, shown as standalone row in reports table
    timestamp:       new Date().toISOString(),
    deviceId:        deviceId        || 'unknown',
    modelId:         modelId         || 'unknown',
    firmwareVersion: firmwareVersion || 'unknown',
    status:          status          || 'unknown',
    ip: req.headers['x-forwarded-for'] || req.socket.remoteAddress,
  };
  console.log(`[report] ${JSON.stringify(entry)}`);
  writeReport(entry);
  res.json({ received: true });
});

app.post('/ota/report', (req, res, next) => {
  req.url = '/ota/v1/report';
  app.handle(req, res, next);
});

app.listen(PORT, () => console.log(`[manifest] listening on port ${PORT}`));

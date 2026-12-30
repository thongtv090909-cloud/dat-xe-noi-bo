'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_FILE = process.env.DATA_FILE
  ? path.resolve(process.env.DATA_FILE)
  : path.join(__dirname, 'data', 'db.json');
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const TIME_ZONE = process.env.TZ_NAME || 'Asia/Ho_Chi_Minh';
const DB_KEY = (process.env.DB_KEY || 'fleet_booking_db_v1').replace(/[^a-zA-Z0-9_-]/g, '_');
const SEED_SAMPLE = process.env.SEED_SAMPLE === 'true';

function cleanEnvUrl(raw) {
  let s = String(raw || '').trim().replace(/^['"]+|['"]+$/g, '');
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) {
    s = 'https://' + s;
  }
  return s.replace(/\/+$/, '');
}

const RAW_FIREBASE_URL = cleanEnvUrl(process.env.FIREBASE_DB_URL);
const FIREBASE_AUTH = String(process.env.FIREBASE_AUTH || '').trim().replace(/^['"]+|['"]+$/g, '');
const UPSTASH_URL = cleanEnvUrl(process.env.UPSTASH_REDIS_REST_URL);
const UPSTASH_TOKEN = String(process.env.UPSTASH_REDIS_REST_TOKEN || '').trim().replace(/^['"]+|['"]+$/g, '');

function parseFirebaseOrigin(raw) {
  if (!raw) return { origin: '', error: null };
  let parsed;
  try {
    parsed = new URL(raw);
  } catch (_) {
    return {
      origin: '',
      error: `FIREBASE_DB_URL không đúng định dạng URL ("${raw}"). Ví dụ đúng: https://ten-project-default-rtdb.asia-southeast1.firebasedatabase.app`,
    };
  }
  if (parsed.hostname.includes('console.firebase.google.com')) {
    return {
      origin: '',
      error: 'Bạn đang dán nhầm link Firebase Console! Hãy vào Build → Realtime Database và copy link có đuôi .firebasedatabase.app hoặc .firebaseio.com.',
    };
  }
  return { origin: parsed.origin, error: null };
}

const FIREBASE_PARSED = parseFirebaseOrigin(RAW_FIREBASE_URL);
const FIREBASE_DB_URL = FIREBASE_PARSED.origin;

const STORAGE_MODE = RAW_FIREBASE_URL
  ? 'firebase'
  : UPSTASH_URL && UPSTASH_TOKEN
    ? 'upstash'
    : 'file';

let cloudLoadFailed = false;
let cloudError = null;

function getStorageInfo() {
  if (STORAGE_MODE === 'firebase') {
    return {
      mode: 'firebase',
      persistent: !cloudLoadFailed,
      connected: !cloudLoadFailed,
      error: cloudError,
      ephemeralWarning: false,
      label: cloudLoadFailed
        ? 'Lỗi kết nối Firebase Realtime Database'
        : 'Cloud (Firebase Realtime Database — lưu vĩnh viễn)',
    };
  }
  if (STORAGE_MODE === 'upstash') {
    return {
      mode: 'upstash',
      persistent: !cloudLoadFailed,
      connected: !cloudLoadFailed,
      error: cloudError,
      ephemeralWarning: false,
      label: cloudLoadFailed
        ? 'Lỗi kết nối Upstash Redis'
        : 'Cloud (Upstash Redis — lưu vĩnh viễn)',
    };
  }
  const customDisk = Boolean(process.env.DATA_FILE);
  const onRenderEphemeral = Boolean(process.env.RENDER) && !customDisk;
  return {
    mode: 'file',
    persistent: !onRenderEphemeral,
    connected: true,
    error: null,
    ephemeralWarning: onRenderEphemeral,
    label: onRenderEphemeral
      ? 'Lưu tạm trên ổ đĩa Render (sẽ bị reset khi máy chủ ngủ / redeploy)'
      : `Lưu file cục bộ (${DATA_FILE})`,
  };
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
};

const VALID_KINDS = new Set(['passenger', 'cargo', 'equipment', 'other']);
const VALID_VEHICLE_STATUS = new Set(['available', 'in_use', 'maintenance', 'inactive']);
const VALID_BOOKING_STATUS = new Set(['pending', 'approved', 'completed', 'cancelled']);

function vehicleStatusLabel(status) {
  if (status === 'in_use') return 'đang sử dụng / điều chuyển';
  if (status === 'maintenance') return 'đang bảo dưỡng';
  if (status === 'inactive') return 'ngưng hoạt động';
  return 'sẵn sàng';
}

function estimateFuelCost(vehicle, run) {
  if (!vehicle || !run || run <= 0) return 0;
  const rate = Number(vehicle.fuelRate) || 0;
  const price = Number(vehicle.fuelPrice) || 0;
  if (rate <= 0 || price <= 0) return 0;
  const unitsUsed = vehicle.unit === 'giờ' ? run * rate : (run * rate) / 100;
  return Math.round(unitsUsed * price);
}

function todayVN() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function addDays(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

function isValidDateStr(s) {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
}

function isValidTimeStr(s) {
  return typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
}

function hashPin(pin) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(pin), salt, 32).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPin(pin, stored) {
  if (!stored) return true;
  if (typeof pin !== 'string' || !pin) return false;
  const parts = stored.split(':');
  if (parts.length !== 2) return false;
  const [salt, keyHex] = parts;
  const derived = crypto.scryptSync(pin, salt, 32);
  const keyBuf = Buffer.from(keyHex, 'hex');
  if (derived.length !== keyBuf.length) return false;
  return crypto.timingSafeEqual(derived, keyBuf);
}

function unitForKind(kind) {
  return kind === 'equipment' ? 'giờ' : 'km';
}

function createSampleDb() {
  const td = todayVN();
  const tomorrow = addDays(td, 1);
  const yesterday = addDays(td, -1);
  const now = new Date().toISOString();

  return {
    settings: {
      name: 'Đặt xe & Thiết bị nội bộ',
      sub: 'Hệ thống dùng chung trực tuyến — đồng bộ thời gian thực',
      adminPinHash: null,
    },
    vehicles: [
      {
        id: 1,
        plate: '51A-664.21',
        name: 'Toyota Vios 1.5G',
        kind: 'passenger',
        driver: '5 chỗ · Bùi Hà',
        unit: 'km',
        km: 33880,
        status: 'available',
        note: 'Xe phục vụ công tác nội thành & liên tỉnh',
      },
      {
        id: 2,
        plate: 'NÂNG-D01',
        name: 'Toyota 8FD25 (2.5T)',
        kind: 'equipment',
        driver: 'Nguyễn Hùng',
        unit: 'giờ',
        km: 3250,
        status: 'available',
        note: 'Xe nâng dầu khu vực kho A',
      },
      {
        id: 3,
        plate: '51D-715.09',
        name: 'Kia K250 (2.49T)',
        kind: 'cargo',
        driver: 'Lê Đức',
        unit: 'km',
        km: 54780,
        status: 'available',
        note: 'Thùng kín giao hàng tuyến miền Nam',
      },
    ],
    bookings: SEED_SAMPLE
      ? [
          {
            id: 1001,
            person: 'Trần Minh Tuấn',
            dept: 'Phòng Kỹ thuật',
            phone: '0908 123 456',
            vid: 1,
            date: td,
            start: '08:30',
            end: '11:30',
            dest: 'KCN Tân Bình, TP.HCM',
            purpose: 'Kiểm tra thiết bị định kỳ tại xưởng đối tác',
            status: 'approved',
            note: '',
            createdAt: now,
            updatedAt: now,
          },
          {
            id: 1002,
            person: 'Nguyễn Thị Lan',
            dept: 'Kho vận',
            phone: '0912 456 789',
            vid: 2,
            date: tomorrow,
            start: '13:30',
            end: '16:30',
            dest: 'Bãi nhập hàng cổng số 2',
            purpose: 'Hạ container nguyên vật liệu lô T12',
            status: 'pending',
            note: '',
            createdAt: now,
            updatedAt: now,
          },
        ]
      : [],
    logs: SEED_SAMPLE
      ? [
          {
            id: 2001,
            bookingId: null,
            date: yesterday,
            vid: 3,
            plate: '51D-715.09',
            name: 'Kia K250 (2.49T)',
            unit: 'km',
            person: 'Phạm Hoàng Nam',
            dept: 'Phòng Kinh doanh',
            dest: 'Kho Bình Dương',
            purpose: 'Giao đơn hàng linh kiện đợt 4',
            startKm: 54715,
            endKm: 54780,
            run: 65,
            note: 'Giao đủ hàng, đúng giờ',
            completedAt: now,
          },
        ]
      : [],
  };
}

function ensureDataDir() {
  const dir = path.dirname(DATA_FILE);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function normalizeDb(raw) {
  const base = createSampleDb();
  if (!raw || typeof raw !== 'object') return base;
  const vehicles = Array.isArray(raw.vehicles) ? raw.vehicles : base.vehicles;
  const bookings = Array.isArray(raw.bookings) ? raw.bookings : [];
  const logs = Array.isArray(raw.logs) ? raw.logs : [];
  return {
    settings: {
      name: String(raw.settings?.name || base.settings.name).trim() || base.settings.name,
      sub: String(raw.settings?.sub || base.settings.sub).trim(),
      adminPinHash: raw.settings?.adminPinHash || null,
    },
    vehicles: vehicles.map((v) => ({
      id: Number(v.id),
      plate: String(v.plate || '').trim(),
      name: String(v.name || '').trim(),
      kind: VALID_KINDS.has(v.kind) ? v.kind : 'passenger',
      subType: String(v.subType || '').trim(),
      year: String(v.year || '').trim(),
      capacity: String(v.capacity || '').trim(),
      seats: String(v.seats || '').trim(),
      fuelType: String(v.fuelType || '').trim(),
      fuelRate: Math.max(0, Number(v.fuelRate) || 0),
      fuelPrice: Math.max(0, Number(v.fuelPrice) || 0),
      driver: String(v.driver || '').trim(),
      unit: v.unit === 'giờ' ? 'giờ' : v.unit === 'km' ? 'km' : (v.kind === 'equipment' ? 'giờ' : 'km'),
      km: Math.max(0, Number(v.km) || 0),
      status: VALID_VEHICLE_STATUS.has(v.status) ? v.status : 'available',
      note: String(v.note || '').trim(),
    })),
    bookings: bookings.map((b) => {
      const startDate = String(b.date || todayVN());
      const endDate = b.endDate && isValidDateStr(b.endDate) && b.endDate >= startDate ? b.endDate : startDate;
      return {
        id: Number(b.id),
        formNo: String(b.formNo || '').trim(),
        deptCode: String(b.deptCode || '').trim(),
        recipient: String(b.recipient || '').trim(),
        origin: String(b.origin || '').trim(),
        passengers: String(b.passengers || '').trim(),
        reqLeader: String(b.reqLeader || '').trim(),
        reqSignDate: String(b.reqSignDate || '').trim(),
        dvqltsResult: ['approved', 'external', 'other', ''].includes(b.dvqltsResult) ? b.dvqltsResult : '',
        dvqltsOther: String(b.dvqltsOther || '').trim(),
        dvqltsLeader: String(b.dvqltsLeader || '').trim(),
        dvqltsSignDate: String(b.dvqltsSignDate || '').trim(),
        needDirector: Boolean(b.needDirector),
        directorName: String(b.directorName || '').trim(),
        directorSignDate: String(b.directorSignDate || '').trim(),
        person: String(b.person || '').trim(),
        dept: String(b.dept || '').trim(),
        phone: String(b.phone || '').trim(),
        vid: Number(b.vid),
        date: startDate,
        endDate,
        start: String(b.start || '08:00'),
        end: String(b.end || '17:00'),
        dest: String(b.dest || '').trim(),
        purpose: String(b.purpose || '').trim(),
        status: VALID_BOOKING_STATUS.has(b.status) ? b.status : 'pending',
        note: String(b.note || '').trim(),
        createdAt: b.createdAt || new Date().toISOString(),
        updatedAt: b.updatedAt || new Date().toISOString(),
      };
    }),
    logs: logs.map((l) => ({
      id: Number(l.id || Date.now()),
      bookingId: l.bookingId ?? null,
      date: String(l.date || todayVN()),
      endDate: String(l.endDate || l.date || todayVN()),
      vid: l.vid != null ? Number(l.vid) : null,
      plate: String(l.plate || '').trim(),
      name: String(l.name || '').trim(),
      unit: l.unit === 'giờ' ? 'giờ' : 'km',
      person: String(l.person || '').trim(),
      dept: String(l.dept || '').trim(),
      dest: String(l.dest || '').trim(),
      purpose: String(l.purpose || '').trim(),
      startKm: Number(l.startKm) || 0,
      endKm: Number(l.endKm) || 0,
      run: Math.max(0, Number(l.run) || 0),
      fuelCost: Math.max(0, Number(l.fuelCost) || 0),
      note: String(l.note || '').trim(),
      completedAt: l.completedAt || new Date().toISOString(),
    })),
  };
}

let db = null;
let writeQueue = Promise.resolve();

function firebaseUrl() {
  const base = `${FIREBASE_DB_URL}/${DB_KEY}.json`;
  return FIREBASE_AUTH ? `${base}?auth=${encodeURIComponent(FIREBASE_AUTH)}` : base;
}

function explainFirebaseStatus(status, rawBody = '') {
  if (status === 401 || status === 403) {
    return `Firebase từ chối quyền truy cập (HTTP ${status}). Hãy vào Firebase → Realtime Database → tab Rules đổi ".read": true, ".write": true rồi bấm Publish (hoặc thêm FIREBASE_AUTH).`;
  }
  if (status === 404) {
    return 'Không tìm thấy Firebase Realtime Database (HTTP 404). Hãy kiểm tra lại URL FIREBASE_DB_URL (phải có đuôi .firebasedatabase.app hoặc .firebaseio.com).';
  }
  return `Firebase trả về lỗi HTTP ${status}${rawBody ? `: ${rawBody.slice(0, 140)}` : ''}`;
}

async function readRemoteDb() {
  if (STORAGE_MODE === 'firebase') {
    if (FIREBASE_PARSED.error) throw new Error(FIREBASE_PARSED.error);
    const res = await fetch(firebaseUrl(), {
      method: 'GET',
      signal: AbortSignal.timeout(10000),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(explainFirebaseStatus(res.status, text));
    }
    if (!text || text === 'null') return null;
    try {
      return JSON.parse(text);
    } catch (_) {
      throw new Error('Firebase URL không trả về dữ liệu JSON hợp lệ. Hãy kiểm tra lại biến FIREBASE_DB_URL (không dán link Console).');
    }
  }
  if (STORAGE_MODE === 'upstash') {
    const res = await fetch(UPSTASH_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${UPSTASH_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(['GET', DB_KEY]),
      signal: AbortSignal.timeout(10000),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Upstash lỗi HTTP ${res.status}: ${text.slice(0, 140)}`);
    }
    const json = JSON.parse(text);
    if (json.error) throw new Error(`Upstash error: ${json.error}`);
    if (!json.result) return null;
    return JSON.parse(json.result);
  }
  return null;
}

async function writeRemoteDb(snapshot) {
  const payload = JSON.stringify(snapshot);
  if (STORAGE_MODE === 'firebase') {
    if (FIREBASE_PARSED.error) throw new Error(FIREBASE_PARSED.error);
    const res = await fetch(firebaseUrl(), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      const msg = await res.text().catch(() => '');
      throw new Error(explainFirebaseStatus(res.status, msg));
    }
    return;
  }
  if (STORAGE_MODE === 'upstash') {
    const res = await fetch(UPSTASH_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${UPSTASH_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(['SET', DB_KEY, payload]),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      const msg = await res.text().catch(() => '');
      throw new Error(`Không thể lưu lên Upstash (HTTP ${res.status}): ${msg.slice(0, 140)}`);
    }
    const json = await res.json().catch(() => ({}));
    if (json.error) throw new Error(`Upstash error: ${json.error}`);
    return;
  }
}

function writeFileDb(snapshot) {
  ensureDataDir();
  const tmpFile = `${DATA_FILE}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpFile, JSON.stringify(snapshot, null, 2), 'utf8');
  fs.renameSync(tmpFile, DATA_FILE);
}

async function loadDb() {
  if (STORAGE_MODE === 'firebase' || STORAGE_MODE === 'upstash') {
    try {
      const remote = await readRemoteDb();
      if (remote) {
        db = normalizeDb(remote);
        cloudLoadFailed = false;
        cloudError = null;
        console.log(`Loaded DB from ${STORAGE_MODE} (${db.vehicles.length} vehicles, ${db.bookings.length} bookings, ${db.logs.length} logs)`);
        return;
      }
      db = createSampleDb();
      await writeRemoteDb(db);
      cloudLoadFailed = false;
      cloudError = null;
      console.log(`Initialized empty ${STORAGE_MODE} DB with ${db.vehicles.length} sample vehicles`);
      return;
    } catch (err) {
      cloudLoadFailed = true;
      cloudError = err.message || String(err);
      if (!db) db = createSampleDb();
      console.error(`Failed to load DB from ${STORAGE_MODE}:`, cloudError);
      throw err;
    }
  }

  ensureDataDir();
  if (!fs.existsSync(DATA_FILE)) {
    db = createSampleDb();
    writeFileDb(db);
    return;
  }
  try {
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    db = normalizeDb(JSON.parse(raw));
  } catch (err) {
    console.error('Failed to read db.json, creating backup and starting fresh:', err.message);
    const corruptBackup = `${DATA_FILE}.corrupt-${Date.now()}`;
    try {
      fs.copyFileSync(DATA_FILE, corruptBackup);
    } catch (_) {}
    db = createSampleDb();
    writeFileDb(db);
  }
}

function saveDb() {
  if (cloudLoadFailed) {
    return Promise.reject(Object.assign(
      new Error(cloudError || 'Chưa kết nối được cơ sở dữ liệu cloud. Vui lòng thử lại.'),
      { status: 503 }
    ));
  }
  const snapshot = JSON.parse(JSON.stringify(db));
  const task = writeQueue.then(async () => {
    if (STORAGE_MODE === 'firebase' || STORAGE_MODE === 'upstash') {
      await writeRemoteDb(snapshot);
    } else {
      writeFileDb(snapshot);
    }
  });
  writeQueue = task.catch(() => {});
  return task;
}

let nextSeq = 1;
function newId() {
  return Date.now() * 100 + (nextSeq++ % 100);
}

// SSE clients
const sseClients = new Set();

function broadcastUpdate(reason = 'sync') {
  const payload = `event: update\ndata: ${JSON.stringify({ ts: Date.now(), reason })}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch (_) {
      sseClients.delete(res);
    }
  }
}

// Keep SSE connections alive through reverse proxies
setInterval(() => {
  for (const res of sseClients) {
    try {
      res.write(': ping\n\n');
    } catch (_) {
      sseClients.delete(res);
    }
  }
}, 25000).unref();

function formatRangeVN(startDate, startTime, endDate, endTime) {
  const s = `${startDate} ${startTime}`;
  const e = endDate && endDate !== startDate ? `${endDate} ${endTime}` : endTime;
  return `${s} – ${e}`;
}

function hasOverlap(vid, startDate, startTime, endDate, endTime, excludeBookingId = null) {
  const reqStart = `${startDate}T${startTime}`;
  const reqEnd = `${endDate || startDate}T${endTime}`;
  return db.bookings.some((b) => {
    if (excludeBookingId != null && b.id === excludeBookingId) return false;
    if (b.vid !== vid) return false;
    if (b.status === 'cancelled' || b.status === 'completed') return false;
    const bStart = `${b.date}T${b.start}`;
    const bEnd = `${b.endDate || b.date}T${b.end}`;
    return reqStart < bEnd && reqEnd > bStart;
  });
}

function stripAccents(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, (ch) => (ch === 'đ' ? 'd' : 'D'));
}

function deriveDeptCode(dept, rawCode) {
  const cleaned = stripAccents(rawCode || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
  if (cleaned) return cleaned;
  const plain = stripAccents(dept || '').toUpperCase().trim();
  if (!plain) return 'DV';
  const words = plain.split(/\s+/).filter(Boolean);
  if (words.length === 1) return words[0].replace(/[^A-Z0-9]/g, '').slice(0, 8) || 'DV';
  // If first word is "PHONG" or "BAN" or "DON", skip it for cleaner acronym
  const filtered = words.filter((w, idx) => !(idx === 0 && ['PHONG', 'BAN', 'BO'].includes(w)));
  const useWords = filtered.length ? filtered : words;
  if (useWords.length === 1) return useWords[0].replace(/[^A-Z0-9]/g, '').slice(0, 8) || 'DV';
  return useWords.map((w) => w[0]).join('').replace(/[^A-Z0-9]/g, '').slice(0, 8) || 'DV';
}

function nextFormNo(deptCode, dateStr) {
  const code = deriveDeptCode('', deptCode);
  const yy = String(dateStr || todayVN()).slice(2, 4) || String(new Date().getFullYear()).slice(2, 4);
  const prefix = `ĐĐXM/${code}/${yy}/`;
  let maxSeq = 0;
  for (const b of db.bookings) {
    if (typeof b.formNo === 'string' && b.formNo.startsWith(prefix)) {
      const n = Number(b.formNo.slice(prefix.length));
      if (Number.isFinite(n) && n > maxSeq) maxSeq = n;
    }
  }
  return `${prefix}${String(maxSeq + 1).padStart(2, '0')}`;
}

function publicState(req) {
  const pin = req.headers['x-admin-pin'] || '';
  const hasPin = Boolean(db.settings.adminPinHash);
  const isAdmin = hasPin && verifyPin(String(pin), db.settings.adminPinHash);
  return {
    settings: {
      name: db.settings.name,
      sub: db.settings.sub,
      hasPin,
      adminConfigured: hasPin,
    },
    isAdmin,
    today: todayVN(),
    onlineClients: sseClients.size,
    storage: getStorageInfo(),
    vehicles: db.vehicles,
    bookings: db.bookings,
    logs: db.logs,
  };
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Dữ liệu gửi lên quá lớn'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (_) {
        reject(Object.assign(new Error('Định dạng JSON không hợp lệ'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function isRequestAdmin(req) {
  if (!db.settings.adminPinHash) return false;
  const pin = String(req.headers['x-admin-pin'] || '');
  return verifyPin(pin, db.settings.adminPinHash);
}

function requireAdmin(req, res, actionLabel = 'thực hiện thao tác này') {
  if (!db.settings.adminPinHash) {
    sendJson(res, 403, {
      error: `Chỉ quản trị viên mới được ${actionLabel}. Vui lòng tạo Mã PIN Quản trị viên lần đầu (bấm nút "Quản trị" ở góc trên).`,
      needAdminSetup: true,
    });
    return false;
  }
  if (isRequestAdmin(req)) return true;
  sendJson(res, 403, {
    error: `Chỉ quản trị viên mới được ${actionLabel}. Vui lòng nhập đúng Mã PIN Quản trị viên.`,
  });
  return false;
}

function csvCell(val) {
  const s = String(val ?? '');
  return `"${s.replace(/"/g, '""')}"`;
}

function handleExportCsv(res) {
  const headers = [
    'Ngày đi',
    'Ngày về',
    'Biển số / Mã',
    'Tên xe / Thiết bị',
    'Đơn vị',
    'Người đặt',
    'Phòng ban',
    'Nơi đến',
    'Nội dung',
    'Chỉ số đầu',
    'Chỉ số cuối',
    'Quãng chạy / Giờ chạy',
    'Chi phí NL ước tính (VNĐ)',
    'Ghi chú',
  ];
  const rows = [
    headers,
    ...db.logs.map((l) => [
      l.date,
      l.endDate || l.date,
      l.plate,
      l.name,
      l.unit || 'km',
      l.person,
      l.dept || '',
      l.dest,
      l.purpose || '',
      l.startKm,
      l.endKm,
      l.run,
      l.fuelCost || 0,
      l.note || '',
    ]),
  ];
  const csv = '\uFEFF' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n');
  res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="nhat-ky-xe-${todayVN()}.csv"`,
    'Cache-Control': 'no-store',
  });
  res.end(csv);
}

function serveStatic(reqPath, res) {
  // Ignore favicon.ico 404 noise if a browser requests it directly
  if (reqPath === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }

  let cleanPath = reqPath === '/' ? '/index.html' : reqPath;
  cleanPath = path.normalize(cleanPath).replace(/^(\.\.(\/|\\|$))+/, '');
  let filePath = path.join(PUBLIC_DIR, cleanPath);

  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    // Fallback to index.html for unknown non-API HTML routes
    if (!path.extname(cleanPath)) {
      filePath = path.join(PUBLIC_DIR, 'index.html');
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Không tìm thấy tệp');
      return;
    }
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const cacheControl = ['.html', '.css', '.js'].includes(ext) ? 'no-cache' : 'public, max-age=3600';

  res.writeHead(200, {
    'Content-Type': contentType,
    'Cache-Control': cacheControl,
    'X-Content-Type-Options': 'nosniff',
  });
  fs.createReadStream(filePath).pipe(res);
}

async function handleApi(req, res, url) {
  const { pathname } = url;
  const method = req.method;

  // Health check
  if (method === 'GET' && pathname === '/api/health') {
    return sendJson(res, 200, {
      ok: true,
      dbConnected: !cloudLoadFailed,
      onlineClients: sseClients.size,
      today: todayVN(),
      uptime: Math.round(process.uptime()),
      storage: getStorageInfo(),
    });
  }

  // Real-time SSE stream
  if (method === 'GET' && pathname === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(`retry: 3000\n: connected\n\nevent: connected\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`);
    sseClients.add(res);
    req.on('close', () => {
      sseClients.delete(res);
    });
    return;
  }

  // State
  if (method === 'GET' && pathname === '/api/state') {
    return sendJson(res, 200, publicState(req));
  }

  // First-time Admin PIN setup (only allowed if no PIN is configured yet)
  if (method === 'POST' && pathname === '/api/admin/setup') {
    if (db.settings.adminPinHash) {
      return sendJson(res, 409, { error: 'Mã PIN Quản trị viên đã được thiết lập trước đó.' });
    }
    const body = await readJsonBody(req);
    const pin = String(body.pin || '').trim();
    if (pin.length < 4 || pin.length > 16) {
      return sendJson(res, 400, { error: 'Mã PIN Quản trị viên phải từ 4 đến 16 ký tự.' });
    }
    db.settings.adminPinHash = hashPin(pin);
    await saveDb();
    broadcastUpdate('settings');
    return sendJson(res, 200, { ok: true, hasPin: true });
  }

  // Verify admin PIN
  if (method === 'POST' && pathname === '/api/admin/verify') {
    const body = await readJsonBody(req);
    const hasPin = Boolean(db.settings.adminPinHash);
    if (!hasPin) {
      return sendJson(res, 403, {
        ok: false,
        hasPin: false,
        needAdminSetup: true,
        error: 'Chưa thiết lập Mã PIN Quản trị viên. Hãy tạo mã PIN lần đầu.',
      });
    }
    const ok = verifyPin(String(body.pin || ''), db.settings.adminPinHash);
    if (!ok) return sendJson(res, 403, { ok: false, error: 'Mã PIN quản trị viên không đúng.' });
    return sendJson(res, 200, { ok: true, hasPin: true });
  }

  // Settings
  if (method === 'PUT' && pathname === '/api/settings') {
    if (!requireAdmin(req, res, 'thay đổi cài đặt')) return;
    const body = await readJsonBody(req);
    if (body.name !== undefined) {
      const name = String(body.name).trim();
      if (!name) return sendJson(res, 400, { error: 'Tên đơn vị không được để trống.' });
      db.settings.name = name.slice(0, 80);
    }
    if (body.sub !== undefined) {
      db.settings.sub = String(body.sub).trim().slice(0, 140);
    }
    if (body.newPin !== undefined && body.newPin !== '') {
      const pin = String(body.newPin).trim();
      if (pin.length < 4 || pin.length > 16) {
        return sendJson(res, 400, { error: 'Mã PIN phải từ 4 đến 16 ký tự.' });
      }
      db.settings.adminPinHash = hashPin(pin);
    }
    await saveDb();
    broadcastUpdate('settings');
    return sendJson(res, 200, publicState(req));
  }

  // Add vehicle
  if (method === 'POST' && pathname === '/api/vehicles') {
    if (!requireAdmin(req, res)) return;
    const body = await readJsonBody(req);
    const plate = String(body.plate || '').trim().toUpperCase().slice(0, 32);
    const name = String(body.name || '').trim().slice(0, 120);
    const kind = VALID_KINDS.has(body.kind) ? body.kind : 'passenger';
    const subType = String(body.subType || '').trim().slice(0, 80);
    const year = String(body.year || '').trim().slice(0, 10);
    const capacity = String(body.capacity || '').trim().slice(0, 40);
    const seats = String(body.seats || '').trim().slice(0, 40);
    const fuelType = String(body.fuelType || '').trim().slice(0, 40);
    const fuelRate = Math.max(0, Number(body.fuelRate) || 0);
    const fuelPrice = Math.max(0, Number(body.fuelPrice) || 0);
    const driver = String(body.driver || '').trim().slice(0, 80);
    const unit = body.unit === 'giờ' ? 'giờ' : body.unit === 'km' ? 'km' : unitForKind(kind);
    const km = Math.max(0, Number(body.km) || 0);
    const status = VALID_VEHICLE_STATUS.has(body.status) ? body.status : 'available';
    const note = String(body.note || '').trim().slice(0, 300);

    if (!plate || !name) {
      return sendJson(res, 400, { error: 'Vui lòng nhập đầy đủ biển số/mã và tên xe/thiết bị.' });
    }
    if (db.vehicles.some((v) => v.plate.toLowerCase() === plate.toLowerCase())) {
      return sendJson(res, 409, { error: `Biển số / mã "${plate}" đã tồn tại.` });
    }

    const vehicle = {
      id: newId(),
      plate,
      name,
      kind,
      subType,
      year,
      capacity,
      seats,
      fuelType,
      fuelRate,
      fuelPrice,
      driver,
      unit,
      km,
      status,
      note,
    };
    db.vehicles.unshift(vehicle);
    await saveDb();
    broadcastUpdate('vehicles');
    return sendJson(res, 201, { vehicle, state: publicState(req) });
  }

  // Update vehicle
  const vehMatch = pathname.match(/^\/api\/vehicles\/(\d+)$/);
  if (vehMatch && method === 'PUT') {
    if (!requireAdmin(req, res)) return;
    const id = Number(vehMatch[1]);
    const v = db.vehicles.find((x) => x.id === id);
    if (!v) return sendJson(res, 404, { error: 'Không tìm thấy xe / thiết bị.' });

    const body = await readJsonBody(req);
    if (body.plate !== undefined) {
      const plate = String(body.plate).trim().toUpperCase().slice(0, 32);
      if (!plate) return sendJson(res, 400, { error: 'Biển số / mã không được để trống.' });
      if (db.vehicles.some((x) => x.id !== id && x.plate.toLowerCase() === plate.toLowerCase())) {
        return sendJson(res, 409, { error: `Biển số / mã "${plate}" đã tồn tại.` });
      }
      v.plate = plate;
    }
    if (body.name !== undefined) {
      const name = String(body.name).trim().slice(0, 120);
      if (!name) return sendJson(res, 400, { error: 'Tên xe / thiết bị không được để trống.' });
      v.name = name;
    }
    if (body.kind !== undefined && VALID_KINDS.has(body.kind)) {
      v.kind = body.kind;
    }
    if (body.unit === 'giờ' || body.unit === 'km') {
      v.unit = body.unit;
    } else if (body.kind !== undefined && !v.unit) {
      v.unit = unitForKind(body.kind);
    }
    if (body.subType !== undefined) v.subType = String(body.subType).trim().slice(0, 80);
    if (body.year !== undefined) v.year = String(body.year).trim().slice(0, 10);
    if (body.capacity !== undefined) v.capacity = String(body.capacity).trim().slice(0, 40);
    if (body.seats !== undefined) v.seats = String(body.seats).trim().slice(0, 40);
    if (body.fuelType !== undefined) v.fuelType = String(body.fuelType).trim().slice(0, 40);
    if (body.fuelRate !== undefined) {
      const fr = Number(body.fuelRate);
      if (!Number.isFinite(fr) || fr < 0) return sendJson(res, 400, { error: 'Định mức nhiên liệu không hợp lệ.' });
      v.fuelRate = fr;
    }
    if (body.fuelPrice !== undefined) {
      const fp = Number(body.fuelPrice);
      if (!Number.isFinite(fp) || fp < 0) return sendJson(res, 400, { error: 'Giá nhiên liệu tham chiếu không hợp lệ.' });
      v.fuelPrice = fp;
    }
    if (body.driver !== undefined) v.driver = String(body.driver).trim().slice(0, 80);
    if (body.km !== undefined) {
      const km = Number(body.km);
      if (!Number.isFinite(km) || km < 0) {
        return sendJson(res, 400, { error: 'Chỉ số km / giờ không hợp lệ.' });
      }
      v.km = km;
    }
    if (body.status !== undefined && VALID_VEHICLE_STATUS.has(body.status)) {
      v.status = body.status;
    }
    if (body.note !== undefined) v.note = String(body.note).trim().slice(0, 300);

    await saveDb();
    broadcastUpdate('vehicles');
    return sendJson(res, 200, { vehicle: v, state: publicState(req) });
  }

  // Delete vehicle
  if (vehMatch && method === 'DELETE') {
    if (!requireAdmin(req, res)) return;
    const id = Number(vehMatch[1]);
    const idx = db.vehicles.findIndex((x) => x.id === id);
    if (idx === -1) return sendJson(res, 404, { error: 'Không tìm thấy xe / thiết bị.' });

    const activeBooking = db.bookings.some(
      (b) => b.vid === id && (b.status === 'pending' || b.status === 'approved')
    );
    if (activeBooking) {
      return sendJson(res, 409, {
        error: 'Xe này đang có lịch đặt chờ duyệt hoặc đã duyệt. Hãy huỷ/hoàn tất trước khi xóa.',
      });
    }

    db.vehicles.splice(idx, 1);
    await saveDb();
    broadcastUpdate('vehicles');
    return sendJson(res, 200, { ok: true, state: publicState(req) });
  }

  // Create booking (open to everyone so colleagues can easily request vehicles)
  if (method === 'POST' && pathname === '/api/bookings') {
    const body = await readJsonBody(req);
    const person = String(body.person || '').trim().slice(0, 80);
    const dept = String(body.dept || '').trim().slice(0, 80);
    const phone = String(body.phone || '').trim().slice(0, 30);
    const date = String(body.date || '').trim();
    const endDate = String(body.endDate || date).trim() || date;
    const start = String(body.start || '').trim();
    const end = String(body.end || '').trim();
    const dest = String(body.dest || '').trim().slice(0, 160);
    const purpose = String(body.purpose || '').trim().slice(0, 300);
    const note = String(body.note || '').trim().slice(0, 240);
    const rawVid = body.vid;
    const preferredKind = VALID_KINDS.has(body.preferredKind) ? body.preferredKind : null;

    if (!person || !dest || !purpose) {
      return sendJson(res, 400, { error: 'Vui lòng nhập đầy đủ người đặt, nơi đến và nội dung công việc.' });
    }
    if (!isValidDateStr(date) || !isValidDateStr(endDate)) {
      return sendJson(res, 400, { error: 'Ngày đi hoặc ngày về không hợp lệ.' });
    }
    if (endDate < date) {
      return sendJson(res, 400, { error: 'Ngày về phải bằng hoặc sau ngày đi.' });
    }
    if (!isValidTimeStr(start) || !isValidTimeStr(end)) {
      return sendJson(res, 400, { error: 'Giờ đi hoặc giờ về không hợp lệ.' });
    }
    if (`${endDate}T${end}` <= `${date}T${start}`) {
      return sendJson(res, 400, { error: 'Thời gian về phải sau thời gian đi.' });
    }

    let vehicle = null;
    if (rawVid === 'auto' || rawVid === '' || rawVid == null) {
      const candidates = db.vehicles
        .filter((v) => v.status === 'available')
        .filter((v) => !preferredKind || v.kind === preferredKind)
        .filter((v) => !hasOverlap(v.id, date, start, endDate, end))
        .sort((a, b) => a.km - b.km);
      vehicle = candidates[0] || null;
      if (!vehicle) {
        const msg = preferredKind
          ? 'Không còn xe/thiết bị rảnh thuộc nhóm đã chọn trong khoảng thời gian này.'
          : 'Tất cả xe/thiết bị đều bận, đang điều chuyển hoặc bảo dưỡng trong khoảng thời gian này.';
        return sendJson(res, 409, { error: msg });
      }
    } else {
      const vid = Number(rawVid);
      vehicle = db.vehicles.find((v) => v.id === vid) || null;
      if (!vehicle) return sendJson(res, 404, { error: 'Xe / thiết bị được chọn không tồn tại.' });
      if (vehicle.status !== 'available') {
        return sendJson(res, 409, { error: `${vehicle.plate} hiện ${vehicleStatusLabel(vehicle.status)}.` });
      }
      if (hasOverlap(vehicle.id, date, start, endDate, end)) {
        return sendJson(res, 409, {
          error: `${vehicle.plate} đã bị trùng lịch trong khoảng ${formatRangeVN(date, start, endDate, end)}.`,
        });
      }
    }

    const now = new Date().toISOString();
    const deptCode = deriveDeptCode(dept, body.deptCode);
    const formNo = nextFormNo(deptCode, date);
    const recipient = String(body.recipient || '').trim().slice(0, 120) || 'Đơn vị Quản lý Tài sản (ĐVQLTS)';
    const origin = String(body.origin || '').trim().slice(0, 160);
    const passengers = String(body.passengers || '').trim().slice(0, 160);
    const reqLeader = String(body.reqLeader || '').trim().slice(0, 80);
    const needDirector = Boolean(body.needDirector);

    const booking = {
      id: newId(),
      formNo,
      deptCode,
      recipient,
      origin,
      passengers,
      reqLeader,
      reqSignDate: date,
      dvqltsResult: '',
      dvqltsOther: '',
      dvqltsLeader: '',
      dvqltsSignDate: '',
      needDirector,
      directorName: '',
      directorSignDate: '',
      person,
      dept,
      phone,
      vid: vehicle.id,
      date,
      endDate,
      start,
      end,
      dest,
      purpose,
      status: 'pending',
      note,
      createdAt: now,
      updatedAt: now,
    };
    db.bookings.unshift(booking);
    await saveDb();
    broadcastUpdate('bookings');
    return sendJson(res, 201, { booking, vehicle, state: publicState(req) });
  }

  // Save editable dispatch form metadata (POS-B9.6-INV-PR01-FM04)
  const formMatch = pathname.match(/^\/api\/bookings\/(\d+)\/form$/);
  if (formMatch && method === 'PATCH') {
    const id = Number(formMatch[1]);
    const b = db.bookings.find((x) => x.id === id);
    if (!b) return sendJson(res, 404, { error: 'Không tìm thấy lịch đặt.' });
    const body = await readJsonBody(req);

    // Fields representing official ĐVQLTS / Director confirmation require Admin PIN
    const adminFieldsTouched =
      (body.dvqltsResult !== undefined && body.dvqltsResult !== b.dvqltsResult) ||
      (body.dvqltsOther !== undefined && String(body.dvqltsOther).trim() !== b.dvqltsOther) ||
      (body.dvqltsLeader !== undefined && String(body.dvqltsLeader).trim() !== b.dvqltsLeader) ||
      (body.dvqltsSignDate !== undefined && String(body.dvqltsSignDate).trim() !== b.dvqltsSignDate) ||
      (body.directorName !== undefined && String(body.directorName).trim() !== b.directorName) ||
      (body.directorSignDate !== undefined && String(body.directorSignDate).trim() !== b.directorSignDate);

    if (adminFieldsTouched && !requireAdmin(req, res, 'cập nhật phần xác nhận/phê duyệt trên phiếu')) return;

    if (body.formNo !== undefined) b.formNo = String(body.formNo).trim().slice(0, 60);
    if (body.deptCode !== undefined) b.deptCode = deriveDeptCode(b.dept, body.deptCode);
    if (body.recipient !== undefined) b.recipient = String(body.recipient).trim().slice(0, 120);
    if (body.origin !== undefined) b.origin = String(body.origin).trim().slice(0, 160);
    if (body.passengers !== undefined) b.passengers = String(body.passengers).trim().slice(0, 160);
    if (body.reqLeader !== undefined) b.reqLeader = String(body.reqLeader).trim().slice(0, 80);
    if (body.reqSignDate !== undefined) b.reqSignDate = String(body.reqSignDate).trim().slice(0, 20);
    if (body.needDirector !== undefined) b.needDirector = Boolean(body.needDirector);

    if (adminFieldsTouched) {
      if (body.dvqltsResult !== undefined && ['approved', 'external', 'other', ''].includes(body.dvqltsResult)) {
        b.dvqltsResult = body.dvqltsResult;
      }
      if (body.dvqltsOther !== undefined) b.dvqltsOther = String(body.dvqltsOther).trim().slice(0, 160);
      if (body.dvqltsLeader !== undefined) b.dvqltsLeader = String(body.dvqltsLeader).trim().slice(0, 80);
      if (body.dvqltsSignDate !== undefined) b.dvqltsSignDate = String(body.dvqltsSignDate).trim().slice(0, 20);
      if (body.directorName !== undefined) b.directorName = String(body.directorName).trim().slice(0, 80);
      if (body.directorSignDate !== undefined) b.directorSignDate = String(body.directorSignDate).trim().slice(0, 20);
    }

    b.updatedAt = new Date().toISOString();
    await saveDb();
    broadcastUpdate('bookings');
    return sendJson(res, 200, { booking: b, state: publicState(req) });
  }

  // Update booking status (Admin ONLY)
  const statusMatch = pathname.match(/^\/api\/bookings\/(\d+)\/status$/);
  if (statusMatch && method === 'PATCH') {
    if (!requireAdmin(req, res, 'duyệt / cập nhật trạng thái chuyến xe')) return;
    const id = Number(statusMatch[1]);
    const b = db.bookings.find((x) => x.id === id);
    if (!b) return sendJson(res, 404, { error: 'Không tìm thấy lịch đặt.' });

    const body = await readJsonBody(req);
    const nextStatus = String(body.status || '');
    if (!VALID_BOOKING_STATUS.has(nextStatus)) {
      return sendJson(res, 400, { error: 'Trạng thái không hợp lệ.' });
    }

    const v = db.vehicles.find((x) => x.id === b.vid);
    const bEndDate = b.endDate || b.date;

    if ((nextStatus === 'approved' || nextStatus === 'pending') && v) {
      if (v.status !== 'available' && b.status === 'cancelled') {
        return sendJson(res, 409, { error: `${v.plate} hiện ${vehicleStatusLabel(v.status)}.` });
      }
      if (hasOverlap(v.id, b.date, b.start, bEndDate, b.end, b.id)) {
        return sendJson(res, 409, {
          error: `${v.plate} bị trùng lịch với chuyến khác trong khoảng ${formatRangeVN(b.date, b.start, bEndDate, b.end)}.`,
        });
      }
    }

    if (nextStatus === 'completed') {
      if (b.status === 'completed') {
        return sendJson(res, 400, { error: 'Chuyến này đã được hoàn tất trước đó.' });
      }
      const startKm = v ? v.km : 0;
      const endKm = body.endKm !== undefined && body.endKm !== '' ? Number(body.endKm) : NaN;
      if (!Number.isFinite(endKm) || endKm < startKm) {
        return sendJson(res, 400, {
          error: `Chỉ số kết thúc phải lớn hơn hoặc bằng chỉ số hiện tại (${startKm.toLocaleString('vi-VN')}).`,
        });
      }
      const note = String(body.note || '').trim().slice(0, 240);
      const run = Math.round((endKm - startKm) * 100) / 100;
      const fuelCost = estimateFuelCost(v, run);
      db.logs.unshift({
        id: newId(),
        bookingId: b.id,
        date: b.date,
        endDate: bEndDate,
        vid: v ? v.id : b.vid,
        plate: v ? v.plate : 'Đã xóa',
        name: v ? v.name : '',
        unit: v ? v.unit : 'km',
        person: b.person,
        dept: b.dept,
        dest: b.dest,
        purpose: b.purpose,
        startKm,
        endKm,
        run,
        fuelCost,
        note,
        completedAt: new Date().toISOString(),
      });
      if (v) v.km = endKm;
      if (note) b.note = note;
    }

    if (body.note !== undefined && nextStatus !== 'completed') {
      b.note = String(body.note).trim().slice(0, 240);
    }

    b.status = nextStatus;
    b.updatedAt = new Date().toISOString();
    await saveDb();
    broadcastUpdate('bookings');
    return sendJson(res, 200, { booking: b, state: publicState(req) });
  }

  // Delete booking
  const bookMatch = pathname.match(/^\/api\/bookings\/(\d+)$/);
  if (bookMatch && method === 'DELETE') {
    if (!requireAdmin(req, res)) return;
    const id = Number(bookMatch[1]);
    const idx = db.bookings.findIndex((x) => x.id === id);
    if (idx === -1) return sendJson(res, 404, { error: 'Không tìm thấy lịch đặt.' });
    db.bookings.splice(idx, 1);
    await saveDb();
    broadcastUpdate('bookings');
    return sendJson(res, 200, { ok: true, state: publicState(req) });
  }

  // Delete log
  const logMatch = pathname.match(/^\/api\/logs\/(\d+)$/);
  if (logMatch && method === 'DELETE') {
    if (!requireAdmin(req, res)) return;
    const id = Number(logMatch[1]);
    const idx = db.logs.findIndex((x) => x.id === id);
    if (idx === -1) return sendJson(res, 404, { error: 'Không tìm thấy dòng nhật ký.' });
    db.logs.splice(idx, 1);
    await saveDb();
    broadcastUpdate('logs');
    return sendJson(res, 200, { ok: true, state: publicState(req) });
  }

  // Export CSV
  if (method === 'GET' && pathname === '/api/export/csv') {
    return handleExportCsv(res);
  }

  // Backup JSON
  if (method === 'GET' && pathname === '/api/backup') {
    if (!requireAdmin(req, res)) return;
    const safeCopy = {
      exportedAt: new Date().toISOString(),
      settings: { name: db.settings.name, sub: db.settings.sub },
      vehicles: db.vehicles,
      bookings: db.bookings,
      logs: db.logs,
    };
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="backup-dat-xe-${todayVN()}.json"`,
      'Cache-Control': 'no-store',
    });
    return res.end(JSON.stringify(safeCopy, null, 2));
  }

  // Restore JSON
  if (method === 'POST' && pathname === '/api/restore') {
    if (!requireAdmin(req, res)) return;
    const body = await readJsonBody(req);
    const keepPin = db.settings.adminPinHash;
    const restored = normalizeDb(body);
    restored.settings.adminPinHash = keepPin;
    db = restored;
    await saveDb();
    broadcastUpdate('restore');
    return sendJson(res, 200, publicState(req));
  }

  // Clear bookings and logs while keeping vehicles and settings
  if (method === 'POST' && pathname === '/api/clear-bookings') {
    if (!requireAdmin(req, res)) return;
    db.bookings = [];
    db.logs = [];
    await saveDb();
    broadcastUpdate('clear');
    return sendJson(res, 200, publicState(req));
  }

  // Retry cloud DB connection on demand
  if (method === 'POST' && pathname === '/api/retry-db') {
    try {
      await loadDb();
      broadcastUpdate('retry');
      return sendJson(res, 200, publicState(req));
    } catch (err) {
      return sendJson(res, 503, { error: err.message || 'Không thể kết nối lại cơ sở dữ liệu.' });
    }
  }

  return sendJson(res, 404, { error: 'Không tìm thấy API endpoint.' });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
    } else {
      serveStatic(decodeURIComponent(url.pathname), res);
    }
  } catch (err) {
    console.error('Request error:', err);
    const status = err.status || 500;
    if (!res.headersSent) {
      sendJson(res, status, { error: err.message || 'Lỗi máy chủ nội bộ.' });
    }
  }
});

async function start() {
  try {
    await loadDb();
  } catch (err) {
    console.error('Startup DB load failed (server will still start to show error details in UI):', err.message);
  }
  server.listen(PORT, HOST, () => {
    const info = getStorageInfo();
    console.log(`Fleet Booking server running at http://localhost:${PORT}`);
    console.log(`Storage mode: ${info.label}`);
    if (info.error) {
      console.error(`Storage error: ${info.error}`);
    }
  });
}

start();

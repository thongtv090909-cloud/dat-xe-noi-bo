'use strict';

const PIN_KEY = 'fleet_admin_pin';

let state = {
  settings: { name: 'Đặt xe & Thiết bị nội bộ', sub: '', hasPin: false },
  isAdmin: true,
  today: localToday(),
  onlineClients: 0,
  storage: null,
  vehicles: [],
  bookings: [],
  logs: [],
};

let currentTab = 'dash';
let toastTimer = null;
let eventSource = null;
let sseOnline = false;

const KIND_LABELS = {
  passenger: 'Chở người',
  cargo: 'Vận tải hàng',
  equipment: 'Thiết bị nâng hạ & xây dựng',
  other: 'Khác',
};

const VEHICLE_TYPE_GROUPS = [
  {
    kind: 'passenger',
    label: 'Chở người',
    items: [
      'Xe con 4-5 chỗ',
      'Xe 7 chỗ',
      'Xe bán tải',
      'Xe khách 16 chỗ',
      'Xe khách 29-45 chỗ',
      'Xe đưa đón nhân viên',
      'Ô tô điện',
      'Mô tô',
    ],
  },
  {
    kind: 'cargo',
    label: 'Vận tải hàng',
    items: [
      'Xe tải nhẹ',
      'Xe tải trung',
      'Xe tải nặng',
      'Xe tải thùng',
      'Xe tải cẩu',
      'Xe đầu kéo',
      'Xe bồn',
      'Xe điện chở hàng',
      'Xe rùa điện chở hàng',
    ],
  },
  {
    kind: 'equipment',
    label: 'Thiết bị nâng hạ & xây dựng',
    items: [
      'Xe nâng chạy dầu',
      'Xe nâng chạy điện',
      'Xe nâng chạy xăng/Gas',
      'Bàn nâng người',
      'Xe xúc lật',
      'Xe ủi đất',
      'Xe lu',
      'Máy xúc đào',
      'Xe cẩu bánh lốp',
      'Xe cẩu bánh xích',
      'Xe cẩu tháp',
      'Xe cẩu tự hành',
    ],
  },
  {
    kind: 'other',
    label: 'Khác',
    items: [
      'Máy phát điện di động',
      'Xe vệ sinh công nghiệp',
    ],
  },
];

const VEHICLE_STATUS_META = {
  available: { label: 'Sẵn sàng', cls: 'badge-ok' },
  in_use: { label: 'Đang sử dụng', cls: 'badge-run' },
  maintenance: { label: 'Bảo dưỡng', cls: 'badge-warn' },
  inactive: { label: 'Ngưng hoạt động', cls: 'badge-off' },
};

const BOOKING_STATUS_META = {
  pending: { label: 'Chờ duyệt', cls: 'badge-wait' },
  approved: { label: 'Đã duyệt', cls: 'badge-run' },
  completed: { label: 'Hoàn thành', cls: 'badge-ok' },
  cancelled: { label: 'Đã hủy', cls: 'badge-off' },
};

function $(id) {
  return document.getElementById(id);
}

function esc(val) {
  return String(val ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

function localToday() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function addDaysStr(dateStr, days) {
  const [y, m, d] = String(dateStr || localToday()).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

function daysBetween(startDate, endDate) {
  const [y1, m1, d1] = String(startDate).split('-').map(Number);
  const [y2, m2, d2] = String(endDate).split('-').map(Number);
  const a = Date.UTC(y1, m1 - 1, d1);
  const b = Date.UTC(y2, m2 - 1, d2);
  return Math.round((b - a) / 86400000);
}

function fmtNum(n) {
  return Number(n || 0).toLocaleString('vi-VN');
}

function fmtDateVN(dateStr) {
  if (!dateStr) return '';
  const parts = String(dateStr).split('-');
  if (parts.length !== 3) return dateStr;
  return `${parts[2]}/${parts[1]}/${parts[0]}`;
}

function fmtBookingRange(b) {
  const endDate = b.endDate || b.date;
  if (endDate !== b.date) {
    return `${fmtDateVN(b.date)} ${b.start} → ${fmtDateVN(endDate)} ${b.end}`;
  }
  return `${fmtDateVN(b.date)} · ${b.start} – ${b.end}`;
}

function isMultiDay(b) {
  return Boolean(b.endDate && b.endDate !== b.date);
}

function bookingCoversDate(b, dateStr) {
  const endDate = b.endDate || b.date;
  return b.date <= dateStr && endDate >= dateStr;
}

function findActiveTripToday(vid) {
  const td = state.today || localToday();
  const trips = state.bookings.filter(
    (b) => b.vid === Number(vid) && (b.status === 'approved' || b.status === 'pending') && bookingCoversDate(b, td)
  );
  // Prefer approved trip over pending trip if both exist
  return trips.find((b) => b.status === 'approved') || trips[0] || null;
}

function findUpcomingTrips(vid) {
  const td = state.today || localToday();
  return state.bookings
    .filter((b) => b.vid === Number(vid) && (b.status === 'approved' || b.status === 'pending') && b.date > td)
    .sort((a, b) => a.date.localeCompare(b.date) || a.start.localeCompare(b.start));
}

function getVehicleScheduleState(v) {
  if (!v) return { badge: { label: 'Sẵn sàng', cls: 'badge-ok' }, isBusyOrScheduled: false, isBusyToday: false, activeTrip: null, upcomingTrips: [] };
  if (v.status !== 'available') {
    return {
      badge: VEHICLE_STATUS_META[v.status] || VEHICLE_STATUS_META.available,
      isBusyOrScheduled: true,
      isBusyToday: v.status === 'in_use',
      activeTrip: null,
      upcomingTrips: [],
    };
  }
  const activeTrip = findActiveTripToday(v.id);
  const upcomingTrips = findUpcomingTrips(v.id);
  if (activeTrip) {
    return {
      badge: activeTrip.status === 'approved'
        ? { label: 'Đang sử dụng', cls: 'badge-run' }
        : { label: 'Đang sử dụng (chờ duyệt)', cls: 'badge-wait' },
      isBusyOrScheduled: true,
      isBusyToday: true,
      activeTrip,
      upcomingTrips,
    };
  }
  if (upcomingTrips.length > 0) {
    return {
      badge: { label: `Đang sử dụng (${upcomingTrips.length} lịch)`, cls: 'badge-run' },
      isBusyOrScheduled: true,
      isBusyToday: false,
      activeTrip: null,
      upcomingTrips,
    };
  }
  return {
    badge: { label: 'Sẵn sàng', cls: 'badge-ok' },
    isBusyOrScheduled: false,
    isBusyToday: false,
    activeTrip: null,
    upcomingTrips: [],
  };
}

function getKindForSubType(subType) {
  for (const g of VEHICLE_TYPE_GROUPS) {
    if (g.items.includes(subType)) return g.kind;
  }
  return null;
}

function isKnownSubType(subType) {
  return Boolean(getKindForSubType(subType));
}

function populateSubTypeSelect(selectId) {
  const sel = $(selectId);
  if (!sel) return;
  let html = '<option value="">— Chọn loại xe / thiết bị —</option>';
  for (const group of VEHICLE_TYPE_GROUPS) {
    html += `<optgroup label="${esc(group.label)}">`;
    for (const item of group.items) {
      html += `<option value="${esc(item)}">${esc(item)}</option>`;
    }
    html += '</optgroup>';
  }
  html += '<option value="__custom__">Loại xe mới... (tự nhập)</option>';
  sel.innerHTML = html;
}

function fuelRateUnitLabel(fuelType, unit) {
  const isElectric = fuelType === 'Điện';
  const measure = isElectric ? 'kWh' : 'lít';
  return unit === 'giờ' ? `${measure}/giờ` : `${measure}/100km`;
}

function syncFuelRateLabel(prefix) {
  const fuelType = $(`${prefix}FuelType`)?.value || '';
  const unit = $(`${prefix}Unit`)?.value || 'km';
  const unitEl = $(`${prefix}UnitLabel`);
  const rateEl = $(`${prefix}FuelRateUnit`);
  if (unitEl) unitEl.textContent = unit;
  if (rateEl) rateEl.textContent = fuelRateUnitLabel(fuelType, unit);
}

function onSubTypeChange(prefix) {
  const sel = $(`${prefix}SubType`);
  const customWrap = $(`${prefix}CustomSubTypeWrap`);
  const customInput = $(`${prefix}CustomSubType`);
  if (!sel) return;
  const val = sel.value;
  const isCustom = val === '__custom__';
  if (customWrap) customWrap.classList.toggle('hidden', !isCustom);
  if (customInput) customInput.required = isCustom;
  if (isCustom && customInput) customInput.focus();

  const matchedKind = getKindForSubType(val);
  if (matchedKind) {
    const kindSel = $(`${prefix}Kind`);
    if (kindSel) kindSel.value = matchedKind;
    if (prefix === 'v') {
      const unitSel = $('vUnit');
      if (unitSel) {
        unitSel.value = matchedKind === 'equipment' ? 'giờ' : 'km';
      }
      const fuelSel = $('vFuelType');
      if (fuelSel && !fuelSel.value) {
        if (val.includes('điện') || val === 'Ô tô điện') fuelSel.value = 'Điện';
        else if (val.includes('dầu')) fuelSel.value = 'Dầu (Diesel)';
        else if (val.includes('Gas')) fuelSel.value = 'Gas (LPG)';
      }
      syncFuelRateLabel('v');
    }
  }
}

function getSubTypeValue(prefix) {
  const val = $(`${prefix}SubType`)?.value || '';
  if (val === '__custom__') return ($(`${prefix}CustomSubType`)?.value || '').trim();
  return val;
}

function getStoredPin() {
  return sessionStorage.getItem(PIN_KEY) || '';
}

function showToast(message, type = 'info') {
  const el = $('toast');
  el.textContent = message;
  el.className = 'show' + (type === 'error' ? ' toast-error' : type === 'success' ? ' toast-success' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.className = '';
  }, 3200);
}

async function apiFetch(url, options = {}) {
  const headers = {
    ...(options.headers || {}),
  };
  const pin = getStoredPin();
  if (pin) headers['x-admin-pin'] = pin;
  if (options.body && typeof options.body === 'object' && !(options.body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(options.body);
  }
  const res = await fetch(url, { ...options, headers });
  const contentType = res.headers.get('content-type') || '';
  const data = contentType.includes('application/json') ? await res.json() : await res.text();
  if (!res.ok) {
    const errMsg = (data && data.error) || `Lỗi HTTP ${res.status}`;
    if (res.status === 403) {
      openPinModal();
    }
    throw new Error(errMsg);
  }
  return data;
}

function setLiveStatus(mode, text) {
  const pill = $('livePill');
  const txt = $('liveText');
  if (!pill || !txt) return;
  pill.className = `live-pill live-${mode}`;
  txt.textContent = text;
}

async function fetchState() {
  try {
    state = await apiFetch('/api/state');
    if (!sseOnline) {
      setLiveStatus('online', 'Đã đồng bộ');
    }
    renderAll();
  } catch (err) {
    setLiveStatus('offline', 'Mất kết nối');
    showToast('Không thể tải dữ liệu từ máy chủ: ' + err.message, 'error');
  }
}

function connectSSE() {
  if (eventSource) {
    eventSource.close();
  }
  if (!window.EventSource) return;

  eventSource = new EventSource('/api/events');

  eventSource.onopen = () => {
    sseOnline = true;
    setLiveStatus('online', 'Đồng bộ trực tuyến');
  };

  eventSource.addEventListener('connected', () => {
    sseOnline = true;
    setLiveStatus('online', 'Đồng bộ trực tuyến');
  });

  eventSource.addEventListener('update', () => {
    fetchState();
  });

  eventSource.onerror = () => {
    sseOnline = false;
    setLiveStatus('connecting', 'Đang kết nối lại...');
  };
}

// Gentle fallback polling if a corporate proxy/firewall blocks SSE streaming
setInterval(() => {
  if (!sseOnline && document.visibilityState === 'visible') {
    fetchState();
  }
}, 20000);

function findVehicle(vid) {
  return state.vehicles.find((v) => v.id === Number(vid)) || null;
}

function hasOverlap(vid, startDate, startTime, endDate, endTime, excludeId = null) {
  const reqStart = `${startDate}T${startTime}`;
  const reqEnd = `${endDate || startDate}T${endTime}`;
  return state.bookings.some((b) => {
    if (excludeId != null && b.id === excludeId) return false;
    if (b.vid !== Number(vid)) return false;
    if (b.status === 'cancelled' || b.status === 'completed') return false;
    const bStart = `${b.date}T${b.start}`;
    const bEnd = `${b.endDate || b.date}T${b.end}`;
    return reqStart < bEnd && reqEnd > bStart;
  });
}

function ensureAdminOrPrompt() {
  if (state.isAdmin) return true;
  openPinModal();
  const msg = state.settings.hasPin
    ? 'Chỉ quản trị viên mới được thực hiện thao tác này. Vui lòng nhập Mã PIN.'
    : 'Chỉ quản trị viên mới được duyệt & quản lý. Vui lòng tạo Mã PIN Quản trị viên lần đầu.';
  showToast(msg, 'error');
  return false;
}

/* Tabs */
function switchTab(tab) {
  currentTab = tab;
  document.querySelectorAll('#navTabs .tab-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.t === tab);
  });
  document.querySelectorAll('.sec').forEach((sec) => {
    sec.classList.toggle('active', sec.id === `sec-${tab}`);
  });
  if (tab === 'booking') {
    updateBookingAvailabilityHint();
  }
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function quickBookVehicle(vid) {
  switchTab('booking');
  $('bVeh').value = String(vid);
  updateBookingAvailabilityHint();
  $('bPerson').focus();
}

/* Rendering */
function renderAll() {
  renderHeader();
  renderDashboard();
  renderVehicles();
  renderBookingVehicleOptions();
  renderHistory();
  renderLogs();
}

function renderHeader() {
  $('coTitle').textContent = state.settings.name || 'Đặt xe & Thiết bị nội bộ';
  $('coSub').textContent = state.settings.sub || 'Hệ thống dùng chung trực tuyến — đồng bộ thời gian thực';
  document.title = state.settings.name || 'Đặt xe & Thiết bị nội bộ';

  $('vehCountBadge').textContent = state.vehicles.length;
  const pendingCount = state.bookings.filter((b) => b.status === 'pending').length;
  const pb = $('pendingBadge');
  pb.textContent = pendingCount;
  pb.classList.toggle('hidden', pendingCount === 0);

  const adminBtn = $('btnAdminBadge');
  adminBtn.classList.remove('hidden', 'btn-admin-on', 'btn-admin-setup');
  if (!state.settings.hasPin) {
    adminBtn.classList.add('btn-admin-setup');
    $('adminBadgeText').textContent = 'Thiết lập Admin';
  } else if (state.isAdmin) {
    adminBtn.classList.add('btn-admin-on');
    $('adminBadgeText').textContent = 'Quản trị viên ✓';
  } else {
    $('adminBadgeText').textContent = 'Admin đăng nhập';
  }

  const errBanner = $('storageErrorBanner');
  if (errBanner) {
    const errMsg = state.storage?.error || '';
    errBanner.classList.toggle('hidden', !errMsg);
    if (errMsg) $('storageErrorText').textContent = errMsg;
  }

  const warnBanner = $('storageWarningBanner');
  if (warnBanner) {
    warnBanner.classList.toggle('hidden', Boolean(state.storage?.error) || !state.storage?.ephemeralWarning);
  }
}

function renderDashboard() {
  const totalVeh = state.vehicles.length;
  const freeVeh = state.vehicles.filter((v) => !getVehicleScheduleState(v).isBusyOrScheduled).length;
  const inUseVeh = state.vehicles.filter((v) => {
    const s = getVehicleScheduleState(v);
    return v.status === 'in_use' || s.activeTrip || s.upcomingTrips.length > 0;
  }).length;
  const pendingCount = state.bookings.filter((b) => b.status === 'pending').length;
  const todayTrips = state.bookings
    .filter((b) => b.status !== 'cancelled' && bookingCoversDate(b, state.today))
    .sort((a, b) => a.date.localeCompare(b.date) || a.start.localeCompare(b.start));

  $('stats').innerHTML = `
    <div class="stat-card stat-navy">
      <div class="stat-icon">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M5 17H3v-5l2-5h10l2 5h4v5h-2"/><circle cx="7.5" cy="17.5" r="2.5"/><circle cx="17.5" cy="17.5" r="2.5"/></svg>
      </div>
      <div>
        <div class="stat-num">${totalVeh}</div>
        <div class="stat-lbl">Tổng xe &amp; thiết bị</div>
      </div>
    </div>
    <div class="stat-card stat-green">
      <div class="stat-icon">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>
      </div>
      <div>
        <div class="stat-num">${freeVeh}</div>
        <div class="stat-lbl">Đang rảnh (chưa có lịch)</div>
      </div>
    </div>
    <div class="stat-card stat-teal">
      <div class="stat-icon">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83"/></svg>
      </div>
      <div>
        <div class="stat-num">${inUseVeh}</div>
        <div class="stat-lbl">Đang sử dụng / Có lịch</div>
      </div>
    </div>
    <div class="stat-card stat-amber">
      <div class="stat-icon">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15 15"/></svg>
      </div>
      <div>
        <div class="stat-num">${pendingCount}</div>
        <div class="stat-lbl">Yêu cầu chờ duyệt</div>
      </div>
    </div>
  `;

  $('todayDateLabel').textContent = `Ngày ${fmtDateVN(state.today)} (${todayTrips.length} chuyến đang diễn ra)`;

  $('todayList').innerHTML = todayTrips.length
    ? todayTrips.map((b) => {
        const v = findVehicle(b.vid);
        const st = BOOKING_STATUS_META[b.status] || BOOKING_STATUS_META.pending;
        const multi = isMultiDay(b);
        let actionBtn = '';
        if (b.status === 'pending') {
          actionBtn = state.isAdmin
            ? `<button class="btn btn-green btn-sm" type="button" onclick="changeBookingStatus(${b.id}, 'approved')">Duyệt</button>`
            : `<span class="admin-wait-pill">🔒 Chờ Admin</span>`;
        } else if (b.status === 'approved' && state.isAdmin) {
          actionBtn = `<button class="btn btn-blue btn-sm" type="button" onclick="openCompleteModal(${b.id})">Hoàn tất</button>`;
        }
        return `
          <div class="trip-item">
            <div>
              <span class="trip-time">${esc(fmtBookingRange(b))}</span>
              ${multi ? `<span class="badge-long">Dài ngày (${daysBetween(b.date, b.endDate) + 1} ngày)</span>` : ''}
              <div class="trip-title">${esc(b.dest)}</div>
              <div class="trip-meta">${esc(v ? `${v.plate} · ${v.name}` : 'Chưa rõ xe')} — ${esc(b.person)}${b.dept ? ` (${esc(b.dept)})` : ''}</div>
            </div>
            <div class="trip-right">
              <span class="badge ${st.cls}">${st.label}</span>
              <div style="display:flex;gap:5px;flex-wrap:wrap;justify-content:flex-end">
                <button class="btn btn-outline btn-sm" type="button" onclick="openFormModal(${b.id})">Phiếu PDF</button>
                ${actionBtn}
              </div>
            </div>
          </div>
        `;
      }).join('')
    : '<div class="empty-state">Hôm nay chưa có chuyến đi nào được đăng ký.</div>';

  const upcoming = state.bookings
    .filter((b) => b.status === 'pending' || (b.status === 'approved' && b.date > state.today))
    .sort((a, b) => (a.status === 'pending' ? -1 : 1) - (b.status === 'pending' ? -1 : 1) || a.date.localeCompare(b.date) || a.start.localeCompare(b.start))
    .slice(0, 5);

  $('upcomingList').innerHTML = upcoming.length
    ? upcoming.map((b) => {
        const v = findVehicle(b.vid);
        const st = BOOKING_STATUS_META[b.status] || BOOKING_STATUS_META.pending;
        const approveHtml = b.status === 'pending'
          ? (state.isAdmin
              ? `<button class="btn btn-green btn-sm" type="button" onclick="changeBookingStatus(${b.id}, 'approved')">Duyệt</button>`
              : `<span class="admin-wait-pill">🔒 Chờ Admin</span>`)
          : '';
        return `
          <div class="trip-item">
            <div>
              <span class="trip-time">${esc(fmtBookingRange(b))}</span>
              <div class="trip-title">${esc(b.dest)}</div>
              <div class="trip-meta">${esc(b.person)} · ${esc(v ? v.plate : '—')}</div>
            </div>
            <div class="trip-right">
              <span class="badge ${st.cls}">${st.label}</span>
              <div style="display:flex;gap:5px;flex-wrap:wrap;justify-content:flex-end">
                <button class="btn btn-outline btn-sm" type="button" onclick="openFormModal(${b.id})">Phiếu PDF</button>
                ${approveHtml}
              </div>
            </div>
          </div>
        `;
      }).join('')
    : '<div class="empty-state">Không có yêu cầu chờ duyệt hoặc lịch sắp tới.</div>';

  $('quickFleetList').innerHTML = state.vehicles.length
    ? state.vehicles.map((v) => {
        const vs = getVehicleScheduleState(v);
        let rightHtml = '';
        if (v.status !== 'available') {
          rightHtml = `<span class="badge ${vs.badge.cls}">${vs.badge.label}</span>`;
        } else if (vs.activeTrip) {
          const endShort = fmtDateVN(vs.activeTrip.endDate || vs.activeTrip.date).slice(0, 5);
          rightHtml = `
            <div style="display:flex;flex-direction:column;align-items:flex-end;gap:4px">
              <span class="badge ${vs.badge.cls}">Đang sử dụng</span>
              <button class="btn btn-outline btn-sm" type="button" onclick="quickBookVehicle(${v.id})">Đặt sau ${endShort}</button>
            </div>`;
        } else if (vs.upcomingTrips.length > 0) {
          rightHtml = `
            <div style="display:flex;flex-direction:column;align-items:flex-end;gap:4px">
              <span class="badge badge-run">${vs.badge.label}</span>
              <button class="btn btn-soft btn-sm" type="button" onclick="quickBookVehicle(${v.id})">Đặt ngày khác</button>
            </div>`;
        } else {
          rightHtml = `<button class="btn btn-soft btn-sm" type="button" onclick="quickBookVehicle(${v.id})">Đặt nhanh</button>`;
        }
        return `
          <div class="quick-veh">
            <div class="quick-veh-info">
              <div class="quick-veh-plate">${esc(v.plate)}</div>
              <div class="quick-veh-sub">${esc(v.name)}${v.year ? ` · ${esc(v.year)}` : ''}</div>
              <div class="quick-veh-meter">${fmtNum(v.km)} ${esc(v.unit || 'km')}${v.capacity ? ` · ${esc(v.capacity)}` : ''}</div>
            </div>
            ${rightHtml}
          </div>
        `;
      }).join('')
    : '<div class="empty-state">Chưa có xe hoặc thiết bị nào.</div>';
}

function renderVehicles() {
  const q = ($('vehSearch')?.value || '').trim().toLowerCase();
  const fKind = $('vehFilterKind')?.value || 'all';
  const fStatus = $('vehFilterStatus')?.value || 'all';

  const list = state.vehicles.filter((v) => {
    if (fKind !== 'all' && v.kind !== fKind) return false;
    if (fStatus !== 'all') {
      const vs = getVehicleScheduleState(v);
      const effectiveStatus = (v.status === 'available' && (vs.activeTrip || vs.upcomingTrips.length > 0)) ? 'in_use' : v.status;
      if (effectiveStatus !== fStatus && v.status !== fStatus) return false;
    }
    if (q) {
      const hay = `${v.plate} ${v.name} ${v.subType || ''} ${v.capacity || ''} ${v.seats || ''} ${v.fuelType || ''} ${v.driver || ''} ${v.year || ''} ${v.note || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  $('vehGrid').innerHTML = list.length
    ? list.map((v) => {
        const vs = getVehicleScheduleState(v);
        const unit = v.unit || (v.kind === 'equipment' ? 'giờ' : 'km');
        const rateUnit = fuelRateUnitLabel(v.fuelType, unit);
        const fuelText = [
          v.fuelType,
          v.fuelRate > 0 ? `Định mức: ${fmtNum(v.fuelRate)} ${rateUnit}` : '',
        ].filter(Boolean).join(' · ');

        const specRows = [];
        if (v.capacity) specRows.push(`<div class="veh-spec-row"><span>Sức chở:</span><strong>${esc(v.capacity)}</strong></div>`);
        if (v.seats) specRows.push(`<div class="veh-spec-row"><span>Số chỗ / vận hành:</span><strong>${esc(v.seats)}</strong></div>`);
        if (fuelText) specRows.push(`<div class="veh-spec-row"><span>${esc(fuelText)}</span></div>`);
        if (v.fuelPrice > 0) specRows.push(`<div class="veh-spec-row"><span>Giá NL tham chiếu:</span><strong>${fmtNum(v.fuelPrice)} đ</strong></div>`);
        specRows.push(`<div class="veh-spec-row"><span>Tài xế / vận hành:</span><strong>${esc(v.driver || 'Chưa gán')}</strong></div>`);
        specRows.push(`<div class="veh-spec-row"><span>${unit === 'giờ' ? 'Giờ hiện tại' : 'Km hiện tại'}:</span><strong>${fmtNum(v.km)} ${esc(unit)}</strong></div>`);

        let scheduleNote = '';
        if (vs.activeTrip) {
          const isPending = vs.activeTrip.status === 'pending';
          scheduleNote = `<div class="veh-busy-note ${isPending ? 'veh-busy-note-pending' : ''}">
            ${isPending ? 'Đang giữ lịch (chờ duyệt)' : 'Đang sử dụng'}: ${esc(vs.activeTrip.person)} (${esc(fmtBookingRange(vs.activeTrip))})
          </div>`;
        } else if (vs.upcomingTrips.length > 0) {
          const next = vs.upcomingTrips[0];
          scheduleNote = `<div class="veh-busy-note veh-busy-note-upcoming">
            Có ${vs.upcomingTrips.length} lịch sắp tới — gần nhất: ${esc(next.person)} (${esc(fmtBookingRange(next))})
          </div>`;
        }

        return `
          <article class="veh-card">
            <div class="veh-top">
              <div>
                <div class="veh-plate">${esc(v.plate)}</div>
                <div class="veh-name">${esc(v.name)}${v.year ? ` · ${esc(v.year)}` : ''}</div>
              </div>
              <span class="badge ${vs.badge.cls}">${esc(vs.badge.label)}</span>
            </div>
            <div class="veh-sub-meta">
              ${v.subType ? `<span>${esc(v.subType)}</span><span>·</span>` : ''}
              <span class="veh-kind-pill">${esc(KIND_LABELS[v.kind] || 'Khác')}</span>
            </div>
            ${scheduleNote}
            <div class="veh-spec-list">${specRows.join('')}</div>
            ${v.note ? `<p class="veh-note">${esc(v.note)}</p>` : ''}
            <div class="veh-actions-grid">
              ${v.status === 'available'
                ? `<button class="btn btn-blue btn-sm btn-grow" type="button" onclick="quickBookVehicle(${v.id})">Đặt xe này</button>`
                : state.isAdmin
                  ? `<button class="btn btn-outline btn-sm btn-grow" type="button" onclick="setVehicleStatusQuick(${v.id}, 'available')">Mở sẵn sàng</button>`
                  : `<span class="admin-wait-pill">Tạm khóa đặt</span>`}
              ${state.isAdmin ? `
                <button class="btn btn-outline btn-sm" type="button" onclick="openEditVehicleModal(${v.id})">Sửa</button>
                <button class="btn btn-outline btn-sm" type="button" onclick="setVehicleStatusQuick(${v.id}, '${v.status === 'maintenance' ? 'available' : 'maintenance'}')">
                  ${v.status === 'maintenance' ? 'Xong bảo dưỡng' : 'Bảo dưỡng'}
                </button>
                <button class="btn btn-danger-soft btn-sm btn-trash" type="button" title="Xóa xe" onclick="deleteVehicleById(${v.id})">🗑</button>
              ` : ''}
            </div>
          </article>
        `;
      }).join('')
    : '<div class="card empty-state" style="grid-column:1/-1">Không tìm thấy xe hoặc thiết bị phù hợp.</div>';
}

function renderBookingVehicleOptions() {
  const sel = $('bVeh');
  const prev = sel.value;
  sel.innerHTML = `<option value="auto">Tự động chọn xe rảnh (ít km / giờ nhất)</option>` +
    state.vehicles.map((v) => {
      const unit = v.unit || (v.kind === 'equipment' ? 'giờ' : 'km');
      const statusSuffix = v.status === 'available' ? '' : ` [${(VEHICLE_STATUS_META[v.status] || {}).label || 'Tạm dừng'}]`;
      const typeSuffix = v.subType ? ` · ${v.subType}` : '';
      return `<option value="${v.id}">${esc(v.plate)} — ${esc(v.name)}${esc(typeSuffix)} (${fmtNum(v.km)} ${unit})${statusSuffix}</option>`;
    }).join('');
  if ([...sel.options].some((o) => o.value === prev)) {
    sel.value = prev;
  }
  updateBookingAvailabilityHint();
}

function onBookingStartDateChange() {
  const sDate = $('bDate').value;
  const eInput = $('bEndDate');
  if (sDate && (!eInput.value || eInput.value < sDate)) {
    eInput.value = sDate;
  }
  eInput.min = sDate || '';
  updateBookingAvailabilityHint();
}

function applyQuickDuration(days) {
  const sDate = $('bDate').value || state.today || localToday();
  $('bDate').value = sDate;
  $('bEndDate').value = days <= 1 ? sDate : addDaysStr(sDate, days - 1);
  if (days >= 2) {
    if (!$('bStart').value) $('bStart').value = '08:00';
    if (!$('bEnd').value) $('bEnd').value = '17:00';
  }
  updateBookingAvailabilityHint();
}

function updateBookingAvailabilityHint() {
  const vid = $('bVeh').value;
  const startDate = $('bDate').value;
  const endDate = $('bEndDate').value || startDate;
  const start = $('bStart').value;
  const end = $('bEnd').value;
  const prefKind = $('bPreferredKind').value;
  const banner = $('availabilityBanner');
  const durEl = $('durationSummary');

  $('preferredKindField').classList.toggle('hidden', vid !== 'auto');

  if (!startDate || !endDate || !start || !end) {
    banner.className = 'hint-banner hidden';
    if (durEl) durEl.textContent = '';
    return;
  }

  if (endDate < startDate || `${endDate}T${end}` <= `${startDate}T${start}`) {
    if (durEl) {
      durEl.className = 'duration-summary';
      durEl.textContent = '';
    }
    banner.className = 'hint-banner hint-warn';
    banner.textContent = 'Thời gian về phải sau thời gian đi.';
    return;
  }

  if (durEl) {
    const diffDays = daysBetween(startDate, endDate);
    if (diffDays === 0) {
      durEl.className = 'duration-summary';
      durEl.textContent = `Trong ngày ${fmtDateVN(startDate)} (${start} – ${end})`;
    } else {
      durEl.className = 'duration-summary multi-day';
      durEl.textContent = `Điều chuyển liên tục ${diffDays + 1} ngày (${fmtDateVN(startDate)} ${start} → ${fmtDateVN(endDate)} ${end}) — xe sẽ được khóa bận suốt thời gian này`;
    }
  }

  const rangeLabel = endDate !== startDate
    ? `${fmtDateVN(startDate)} ${start} → ${fmtDateVN(endDate)} ${end}`
    : `${start}–${end} ngày ${fmtDateVN(startDate)}`;

  if (vid === 'auto') {
    const free = state.vehicles
      .filter((v) => v.status === 'available')
      .filter((v) => !prefKind || v.kind === prefKind)
      .filter((v) => !hasOverlap(v.id, startDate, start, endDate, end))
      .sort((a, b) => a.km - b.km);
    if (free.length) {
      banner.className = 'hint-banner hint-ok';
      banner.textContent = `Còn ${free.length} xe rảnh trong khoảng ${rangeLabel}. Hệ thống sẽ tự động xếp: ${free[0].plate} (${free[0].name}).`;
    } else {
      banner.className = 'hint-banner hint-warn';
      banner.textContent = `Không có xe / thiết bị nào rảnh trong khoảng ${rangeLabel}.`;
    }
    return;
  }

  const v = findVehicle(vid);
  if (!v) {
    banner.className = 'hint-banner hidden';
    return;
  }
  if (v.status !== 'available') {
    banner.className = 'hint-banner hint-warn';
    banner.textContent = `${v.plate} hiện đang ở trạng thái ${(VEHICLE_STATUS_META[v.status] || {}).label || 'tạm dừng'} — không thể đặt mới.`;
    return;
  }
  if (hasOverlap(v.id, startDate, start, endDate, end)) {
    banner.className = 'hint-banner hint-warn';
    banner.textContent = `${v.plate} đã có lịch điều chuyển / đặt trùng trong khoảng ${rangeLabel}. Hãy chọn xe hoặc thời gian khác.`;
  } else {
    banner.className = 'hint-banner hint-ok';
    banner.textContent = `${v.plate} đang trống trong khoảng ${rangeLabel}.`;
  }
}

function renderHistory() {
  const q = ($('histSearch')?.value || '').trim().toLowerCase();
  const fStatus = $('histFilterStatus')?.value || 'all';
  const fDate = $('histFilterDate')?.value || '';

  const list = state.bookings.filter((b) => {
    if (fStatus !== 'all' && b.status !== fStatus) return false;
    if (fDate && !bookingCoversDate(b, fDate)) return false;
    if (q) {
      const v = findVehicle(b.vid);
      const hay = `${b.dest} ${b.purpose} ${b.person} ${b.dept} ${b.phone} ${b.note} ${v ? `${v.plate} ${v.name}` : ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  $('histBody').innerHTML = list.length
    ? list.map((b) => {
        const v = findVehicle(b.vid);
        const st = BOOKING_STATUS_META[b.status] || BOOKING_STATUS_META.pending;
        const multi = isMultiDay(b);
        let actions = `<button class="btn btn-soft btn-sm" type="button" onclick="openFormModal(${b.id})">Phiếu PDF</button>`;
        if (b.status === 'pending') {
          if (state.isAdmin) {
            actions += `
              <button class="btn btn-green btn-sm" type="button" onclick="changeBookingStatus(${b.id}, 'approved')">Duyệt</button>
              <button class="btn btn-danger-soft btn-sm" type="button" onclick="changeBookingStatus(${b.id}, 'cancelled')">Hủy</button>
            `;
          } else {
            actions += `<span class="admin-wait-pill">🔒 Chờ Admin duyệt</span>`;
          }
        } else if (b.status === 'approved' && state.isAdmin) {
          actions += `
            <button class="btn btn-blue btn-sm" type="button" onclick="openCompleteModal(${b.id})">Hoàn tất</button>
            <button class="btn btn-danger-soft btn-sm" type="button" onclick="changeBookingStatus(${b.id}, 'cancelled')">Hủy</button>
          `;
        } else if (state.isAdmin) {
          actions += `<button class="btn btn-outline btn-sm" type="button" onclick="deleteBooking(${b.id})">Xóa</button>`;
        }
        return `
          <tr>
            <td>
              <div class="cell-main">${esc(b.dest)}</div>
              <div class="cell-sub">${esc(b.purpose)}</div>
              ${b.formNo ? `<div class="cell-sub"><strong>${esc(b.formNo)}</strong></div>` : ''}
              ${b.note ? `<div class="cell-sub">Ghi chú: ${esc(b.note)}</div>` : ''}
            </td>
            <td>
              <div class="cell-main">${esc(b.person)}</div>
              <div class="cell-sub">${esc([b.dept, b.phone].filter(Boolean).join(' · ') || '—')}</div>
            </td>
            <td>
              <div class="cell-main">${esc(v ? v.plate : 'Đã xóa')}</div>
              <div class="cell-sub">${esc(v ? v.name : '')}</div>
            </td>
            <td>
              <div class="cell-main">${esc(fmtBookingRange(b))}</div>
              ${multi ? `<span class="badge-long">Liên tục ${daysBetween(b.date, b.endDate) + 1} ngày</span>` : ''}
            </td>
            <td><span class="badge ${st.cls}">${st.label}</span></td>
            <td><div class="row-actions">${actions}</div></td>
          </tr>
        `;
      }).join('')
    : '<tr><td colspan="6" class="empty-state">Chưa có lịch đặt nào khớp bộ lọc.</td></tr>';
}

function renderLogs() {
  const vehFilter = $('logFilterVeh');
  const prevVeh = vehFilter.value;
  const plates = [...new Set(state.logs.map((l) => l.plate).filter(Boolean))];
  vehFilter.innerHTML = `<option value="all">Tất cả xe / thiết bị</option>` +
    plates.map((p) => `<option value="${esc(p)}">${esc(p)}</option>`).join('');
  if ([...vehFilter.options].some((o) => o.value === prevVeh)) {
    vehFilter.value = prevVeh;
  }

  const q = ($('logSearch')?.value || '').trim().toLowerCase();
  const fVeh = vehFilter.value;

  const list = state.logs.filter((l) => {
    if (fVeh !== 'all' && l.plate !== fVeh) return false;
    if (q) {
      const hay = `${l.date} ${l.endDate || ''} ${l.plate} ${l.name} ${l.person} ${l.dept} ${l.dest} ${l.purpose} ${l.note}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const totalKm = list.filter((l) => (l.unit || 'km') === 'km').reduce((s, l) => s + (Number(l.run) || 0), 0);
  const totalHours = list.filter((l) => l.unit === 'giờ').reduce((s, l) => s + (Number(l.run) || 0), 0);

  $('logStats').innerHTML = `
    <div class="stat-card stat-navy">
      <div>
        <div class="stat-num">${list.length}</div>
        <div class="stat-lbl">Số chuyến trong danh sách</div>
      </div>
    </div>
    <div class="stat-card stat-teal">
      <div>
        <div class="stat-num">${fmtNum(Math.round(totalKm * 100) / 100)} km</div>
        <div class="stat-lbl">Tổng quãng đường xe chạy</div>
      </div>
    </div>
    <div class="stat-card stat-amber">
      <div>
        <div class="stat-num">${fmtNum(Math.round(totalHours * 100) / 100)} giờ</div>
        <div class="stat-lbl">Tổng giờ vận hành thiết bị</div>
      </div>
    </div>
  `;

  $('logBody').innerHTML = list.length
    ? list.map((l) => {
        const unit = l.unit || 'km';
        const dateText = l.endDate && l.endDate !== l.date
          ? `${fmtDateVN(l.date)} → ${fmtDateVN(l.endDate)}`
          : fmtDateVN(l.date);
        return `
          <tr>
            <td><strong>${esc(dateText)}</strong></td>
            <td>
              <div class="cell-main">${esc(l.plate)}</div>
              <div class="cell-sub">${esc(l.name)}</div>
            </td>
            <td>
              <div class="cell-main">${esc(l.person)}</div>
              <div class="cell-sub">${esc(l.dept || '—')}</div>
            </td>
            <td>
              <div class="cell-main">${esc(l.dest)}</div>
              <div class="cell-sub">${esc(l.purpose || '')}</div>
              ${l.note ? `<div class="cell-sub">Ghi chú: ${esc(l.note)}</div>` : ''}
            </td>
            <td>
              <div>${fmtNum(l.startKm)} → ${fmtNum(l.endKm)} ${esc(unit)}</div>
              ${l.fuelCost > 0 ? `<div class="cell-sub">Ước tính NL: ~${fmtNum(l.fuelCost)} đ</div>` : ''}
            </td>
            <td><span class="badge badge-ok">+${fmtNum(l.run)} ${esc(unit)}</span></td>
            <td>
              <button class="icon-btn" type="button" title="Xóa dòng nhật ký" onclick="deleteLog(${l.id})">✕</button>
            </td>
          </tr>
        `;
      }).join('')
    : '<tr><td colspan="7" class="empty-state">Chưa có nhật ký chuyến hoàn thành.</td></tr>';
}

/* Actions */
async function handleAddVehicle(ev) {
  ev.preventDefault();
  if (!ensureAdminOrPrompt()) return;
  const subType = getSubTypeValue('v');
  if ($('vSubType').value === '__custom__' && !subType) {
    showToast('Vui lòng nhập tên loại xe mới.', 'error');
    $('vCustomSubType').focus();
    return;
  }
  const btn = $('btnSaveVeh');
  btn.disabled = true;
  try {
    const res = await apiFetch('/api/vehicles', {
      method: 'POST',
      body: {
        plate: $('vPlate').value,
        name: $('vName').value,
        year: $('vYear').value,
        kind: $('vKind').value,
        subType,
        capacity: $('vCapacity').value,
        seats: $('vSeats').value,
        fuelType: $('vFuelType').value,
        fuelRate: Number($('vFuelRate').value) || 0,
        fuelPrice: Number($('vFuelPrice').value) || 0,
        driver: $('vDriver').value,
        unit: $('vUnit').value,
        km: Number($('vKm').value) || 0,
        status: $('vStatus').value,
        note: $('vNote').value,
      },
    });
    state = res.state;
    ev.target.reset();
    $('vCustomSubTypeWrap').classList.add('hidden');
    $('vCustomSubType').required = false;
    syncFuelRateLabel('v');
    renderAll();
    showToast(`Đã thêm ${res.vehicle.plate}`, 'success');
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
  }
}

async function setVehicleStatusQuick(vid, nextStatus) {
  if (!ensureAdminOrPrompt()) return;
  const v = findVehicle(vid);
  if (!v) return;
  try {
    const res = await apiFetch(`/api/vehicles/${vid}`, {
      method: 'PUT',
      body: { status: nextStatus },
    });
    state = res.state;
    renderAll();
    const lbl = (VEHICLE_STATUS_META[nextStatus] || {}).label || nextStatus;
    showToast(`Đã chuyển ${v.plate} sang: ${lbl}`, 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function deleteVehicleById(vid) {
  if (!ensureAdminOrPrompt()) return;
  const v = findVehicle(vid);
  if (!v) return;
  if (!confirm(`Bạn chắc chắn muốn xóa ${v.plate} — ${v.name}?`)) return;
  try {
    const res = await apiFetch(`/api/vehicles/${vid}`, { method: 'DELETE' });
    state = res.state;
    closeModal('editVehModal');
    renderAll();
    showToast(`Đã xóa ${v.plate}`, 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function handleAddBooking(ev) {
  ev.preventDefault();
  const btn = $('btnSubmitBooking');
  btn.disabled = true;
  try {
    const startDate = $('bDate').value;
    const endDate = $('bEndDate').value || startDate;
    const res = await apiFetch('/api/bookings', {
      method: 'POST',
      body: {
        person: $('bPerson').value,
        dept: $('bDept').value,
        deptCode: $('bDeptCode').value,
        recipient: $('bRecipient').value,
        origin: $('bOrigin').value,
        passengers: $('bPassengers').value,
        reqLeader: $('bReqLeader').value,
        needDirector: $('bNeedDirector').checked,
        phone: $('bPhone').value,
        date: startDate,
        endDate,
        start: $('bStart').value,
        end: $('bEnd').value,
        vid: $('bVeh').value,
        preferredKind: $('bPreferredKind').value || null,
        dest: $('bDest').value,
        purpose: $('bPurpose').value,
        note: $('bNote').value,
      },
    });
    state = res.state;
    resetBookingForm();
    renderAll();
    showToast(`Đã gửi yêu cầu (${res.booking.formNo || res.vehicle.plate}) — đang mở phiếu PDF trình ký`, 'success');
    switchTab('hist');
    openFormModal(res.booking.id);
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
  }
}

function resetBookingForm() {
  $('bookingForm').reset();
  const td = state.today || localToday();
  $('bDate').value = td;
  $('bEndDate').value = td;
  $('bEndDate').min = td;
  $('bStart').value = '08:00';
  $('bEnd').value = '17:00';
  $('bVeh').value = 'auto';
  $('bRecipient').value = 'Đơn vị Quản lý Tài sản (ĐVQLTS)';
  updateBookingAvailabilityHint();
}

async function changeBookingStatus(id, status) {
  if (!ensureAdminOrPrompt()) return;
  if (status === 'cancelled' && !confirm('Bạn chắc chắn muốn hủy lịch đặt này?')) return;
  try {
    const res = await apiFetch(`/api/bookings/${id}/status`, {
      method: 'PATCH',
      body: { status },
    });
    state = res.state;
    renderAll();
    const label = status === 'approved' ? 'Đã duyệt chuyến' : 'Đã hủy lịch đặt';
    showToast(label, 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function deleteBooking(id) {
  if (!ensureAdminOrPrompt()) return;
  if (!confirm('Xóa hẳn bản ghi lịch đặt này?')) return;
  try {
    const res = await apiFetch(`/api/bookings/${id}`, { method: 'DELETE' });
    state = res.state;
    renderAll();
    showToast('Đã xóa lịch đặt', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function deleteLog(id) {
  if (!ensureAdminOrPrompt()) return;
  if (!confirm('Xóa dòng nhật ký này?')) return;
  try {
    const res = await apiFetch(`/api/logs/${id}`, { method: 'DELETE' });
    state = res.state;
    renderAll();
    showToast('Đã xóa dòng nhật ký', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function clearHistoryFilters() {
  $('histSearch').value = '';
  $('histFilterStatus').value = 'all';
  $('histFilterDate').value = '';
  renderHistory();
}

/* Modals */
function openModal(id) {
  $(id).classList.remove('hidden');
}

function closeModal(id) {
  $(id).classList.add('hidden');
}

let activeCompleteStartKm = 0;
let activeCompleteUnit = 'km';

function openCompleteModal(bookingId) {
  if (!ensureAdminOrPrompt()) return;
  const b = state.bookings.find((x) => x.id === bookingId);
  if (!b) return;
  const v = findVehicle(b.vid);
  activeCompleteStartKm = v ? v.km : 0;
  activeCompleteUnit = v ? (v.unit || 'km') : 'km';

  $('cmpBookingId').value = String(b.id);
  $('cmpUnit').textContent = activeCompleteUnit;
  $('cmpEndKm').min = String(activeCompleteStartKm);
  $('cmpEndKm').value = String(activeCompleteStartKm);
  $('cmpNote').value = b.note || '';
  $('cmpSummary').innerHTML = `
    <strong>${esc(v ? `${v.plate} — ${v.name}` : 'Xe')}</strong><br>
    ${esc(b.dest)} · ${esc(b.person)} (${esc(fmtBookingRange(b))})<br>
    <span class="muted">Chỉ số hiện tại: <strong>${fmtNum(activeCompleteStartKm)} ${esc(activeCompleteUnit)}</strong></span>
  `;
  updateCmpPreview();
  openModal('completeModal');
  setTimeout(() => $('cmpEndKm').select(), 60);
}

function updateCmpPreview() {
  const val = Number($('cmpEndKm').value);
  const hint = $('cmpHint');
  if (!Number.isFinite(val) || val < activeCompleteStartKm) {
    hint.textContent = `Phải lớn hơn hoặc bằng ${fmtNum(activeCompleteStartKm)} ${activeCompleteUnit}`;
    hint.style.color = '#b91c1c';
  } else {
    const diff = Math.round((val - activeCompleteStartKm) * 100) / 100;
    hint.textContent = `Quãng / giờ chạy ghi nhận: +${fmtNum(diff)} ${activeCompleteUnit}`;
    hint.style.color = '#0f766e';
  }
}

async function submitCompleteTrip(ev) {
  ev.preventDefault();
  const id = Number($('cmpBookingId').value);
  try {
    const res = await apiFetch(`/api/bookings/${id}/status`, {
      method: 'PATCH',
      body: {
        status: 'completed',
        endKm: Number($('cmpEndKm').value),
        note: $('cmpNote').value,
      },
    });
    state = res.state;
    closeModal('completeModal');
    renderAll();
    showToast('Đã hoàn tất chuyến và lưu vào nhật ký', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function openEditVehicleModal(vid) {
  if (!ensureAdminOrPrompt()) return;
  const v = findVehicle(vid);
  if (!v) return;
  $('evId').value = String(v.id);
  $('evPlate').value = v.plate;
  $('evYear').value = v.year || '';
  $('evName').value = v.name;
  $('evKind').value = v.kind;
  $('evStatus').value = v.status;
  $('evCapacity').value = v.capacity || '';
  $('evSeats').value = v.seats || '';
  $('evFuelType').value = v.fuelType || '';
  $('evFuelRate').value = v.fuelRate ? String(v.fuelRate) : '';
  $('evFuelPrice').value = v.fuelPrice ? String(v.fuelPrice) : '';
  $('evDriver').value = v.driver || '';
  $('evUnit').value = v.unit || (v.kind === 'equipment' ? 'giờ' : 'km');
  $('evKm').value = String(v.km);
  $('evNote').value = v.note || '';

  const subVal = v.subType || '';
  if (!subVal) {
    $('evSubType').value = '';
    $('evCustomSubTypeWrap').classList.add('hidden');
    $('evCustomSubType').required = false;
    $('evCustomSubType').value = '';
  } else if (isKnownSubType(subVal)) {
    $('evSubType').value = subVal;
    $('evCustomSubTypeWrap').classList.add('hidden');
    $('evCustomSubType').required = false;
    $('evCustomSubType').value = '';
  } else {
    $('evSubType').value = '__custom__';
    $('evCustomSubTypeWrap').classList.remove('hidden');
    $('evCustomSubType').required = true;
    $('evCustomSubType').value = subVal;
  }
  syncFuelRateLabel('ev');
  openModal('editVehModal');
}

async function submitEditVehicle(ev) {
  ev.preventDefault();
  const id = Number($('evId').value);
  const subType = getSubTypeValue('ev');
  if ($('evSubType').value === '__custom__' && !subType) {
    showToast('Vui lòng nhập tên loại xe mới.', 'error');
    $('evCustomSubType').focus();
    return;
  }
  try {
    const res = await apiFetch(`/api/vehicles/${id}`, {
      method: 'PUT',
      body: {
        plate: $('evPlate').value,
        year: $('evYear').value,
        name: $('evName').value,
        kind: $('evKind').value,
        subType,
        capacity: $('evCapacity').value,
        seats: $('evSeats').value,
        fuelType: $('evFuelType').value,
        fuelRate: Number($('evFuelRate').value) || 0,
        fuelPrice: Number($('evFuelPrice').value) || 0,
        status: $('evStatus').value,
        driver: $('evDriver').value,
        unit: $('evUnit').value,
        km: Number($('evKm').value),
        note: $('evNote').value,
      },
    });
    state = res.state;
    closeModal('editVehModal');
    renderAll();
    showToast('Đã cập nhật thông tin xe', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function confirmDeleteVehicle() {
  const id = Number($('evId').value);
  await deleteVehicleById(id);
}

function openSettingsModal() {
  if (!ensureAdminOrPrompt()) return;
  $('setCoName').value = state.settings.name || '';
  $('setCoSub').value = state.settings.sub || '';
  $('setNewPin').value = '';
  $('pinStatusHint').textContent = 'Chỉ quản trị viên (đã mở khóa PIN) mới được duyệt, hoàn tất, hủy chuyến và quản lý xe.';

  const st = state.storage || { mode: 'file', persistent: true, ephemeralWarning: false, error: null, label: 'Đang kiểm tra...' };
  const box = $('storageStatusBox');
  const help = $('storageHelpText');
  if (box && help) {
    box.textContent = st.label || '';
    if (st.error) {
      box.className = 'storage-box storage-box-err';
      help.textContent = st.error;
    } else if (st.ephemeralWarning) {
      box.className = 'storage-box storage-box-warn';
      help.textContent = 'Vào Render → Environment → thêm FIREBASE_DB_URL (Firebase Realtime DB) hoặc cặp UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN (Upstash Redis miễn phí) để dữ liệu lưu vĩnh viễn.';
    } else {
      box.className = 'storage-box storage-box-ok';
      help.textContent = 'Dữ liệu được giữ an toàn khi tải lại trang và dùng chung cho mọi thiết bị.';
    }
  }

  openModal('settingsModal');
}

async function retryCloudDb() {
  const btn = $('btnRetryDb');
  if (btn) btn.disabled = true;
  try {
    state = await apiFetch('/api/retry-db', { method: 'POST' });
    renderAll();
    showToast('Đã kết nối lại cơ sở dữ liệu thành công!', 'success');
  } catch (err) {
    showToast(err.message, 'error');
    await fetchState();
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function clearAllBookingsAndLogs() {
  if (!ensureAdminOrPrompt()) return;
  if (!confirm('Xóa TOÀN BỘ lịch đặt và nhật ký (vẫn giữ nguyên danh sách xe và cài đặt)?')) return;
  try {
    state = await apiFetch('/api/clear-bookings', { method: 'POST' });
    closeModal('settingsModal');
    renderAll();
    showToast('Đã xóa toàn bộ lịch đặt & nhật ký', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function submitSettings(ev) {
  ev.preventDefault();
  const newPin = $('setNewPin').value.trim();
  try {
    await apiFetch('/api/settings', {
      method: 'PUT',
      body: {
        name: $('setCoName').value,
        sub: $('setCoSub').value,
        newPin: newPin || undefined,
      },
    });
    if (newPin) {
      sessionStorage.setItem(PIN_KEY, newPin);
    }
    state = await apiFetch('/api/state');
    closeModal('settingsModal');
    renderAll();
    showToast('Đã lưu cài đặt', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function downloadBackup() {
  if (!ensureAdminOrPrompt()) return;
  try {
    const headers = {};
    const pin = getStoredPin();
    if (pin) headers['x-admin-pin'] = pin;
    const res = await fetch('/api/backup', { headers });
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.error || 'Không thể tải bản sao lưu');
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `backup-dat-xe-${state.today}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast('Đã tải bản sao lưu JSON', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function handleRestoreFile(ev) {
  const file = ev.target.files?.[0];
  ev.target.value = '';
  if (!file) return;
  if (!ensureAdminOrPrompt()) return;
  if (!confirm('Khôi phục dữ liệu sẽ ghi đè toàn bộ danh sách xe, lịch đặt và nhật ký hiện tại. Tiếp tục?')) return;
  try {
    const text = await file.text();
    const payload = JSON.parse(text);
    state = await apiFetch('/api/restore', {
      method: 'POST',
      body: payload,
    });
    closeModal('settingsModal');
    renderAll();
    showToast('Đã khôi phục dữ liệu thành công', 'success');
  } catch (err) {
    showToast('Lỗi khôi phục: ' + err.message, 'error');
  }
}

function openShareModal() {
  $('shareUrlInput').value = window.location.href.split('#')[0];
  openModal('shareModal');
}

async function copyShareUrl() {
  const input = $('shareUrlInput');
  try {
    await navigator.clipboard.writeText(input.value);
    showToast('Đã sao chép đường dẫn chia sẻ', 'success');
  } catch (_) {
    input.select();
    document.execCommand('copy');
    showToast('Đã sao chép đường dẫn chia sẻ', 'success');
  }
}

function openPinModal() {
  const isSetup = !state.settings.hasPin;
  $('pinInput').value = '';
  $('pinConfirmInput').value = '';
  $('pinModalTitle').textContent = isSetup ? 'Thiết lập Mã PIN Quản trị viên' : 'Đăng nhập Quản trị viên';
  $('pinModalDesc').textContent = isSetup
    ? 'Tạo Mã PIN Quản trị viên (4–16 ký tự) để bảo vệ quyền duyệt chuyến xe và quản lý đội xe. Chỉ ai có mã PIN mới duyệt được chuyến.'
    : 'Chỉ Quản trị viên mới được duyệt, hoàn tất, hủy chuyến và thêm/sửa/xóa xe. Nhân viên vẫn xem lịch, đặt xe & xuất phiếu PDF bình thường.';
  $('pinInputLabel').textContent = isSetup ? 'Tạo mã PIN Quản trị viên mới' : 'Mã PIN quản trị viên';
  $('pinConfirmWrap').classList.toggle('hidden', !isSetup);
  $('pinConfirmInput').required = isSetup;
  $('btnPinSubmit').textContent = isSetup ? 'Lưu & đăng nhập Admin' : 'Mở khóa';
  $('btnLockAdmin').classList.toggle('hidden', !state.settings.hasPin || !state.isAdmin);
  openModal('pinModal');
  setTimeout(() => $('pinInput').focus(), 60);
}

async function submitAdminPin(ev) {
  ev.preventDefault();
  const isSetup = !state.settings.hasPin;
  const pin = $('pinInput').value.trim();
  if (isSetup) {
    const confirmPin = $('pinConfirmInput').value.trim();
    if (pin !== confirmPin) {
      return showToast('Mã PIN nhập lại không khớp.', 'error');
    }
    try {
      await apiFetch('/api/admin/setup', {
        method: 'POST',
        body: { pin },
      });
      sessionStorage.setItem(PIN_KEY, pin);
      state = await apiFetch('/api/state');
      closeModal('pinModal');
      renderAll();
      showToast('Đã tạo Mã PIN và đăng nhập Quản trị viên', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
    return;
  }

  try {
    await apiFetch('/api/admin/verify', {
      method: 'POST',
      body: { pin },
    });
    sessionStorage.setItem(PIN_KEY, pin);
    state = await apiFetch('/api/state');
    closeModal('pinModal');
    renderAll();
    showToast('Đã đăng nhập quyền Quản trị viên', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function lockAdmin() {
  sessionStorage.removeItem(PIN_KEY);
  fetchState();
  closeModal('pinModal');
  showToast('Đã chuyển về chế độ Nhân viên');
}

/* Official PTSC Dispatch Request Form (POS-B9.6-INV-PR01-FM04) */
function splitDateParts(dateStr) {
  if (!dateStr) return { d: '.....', m: '.....', y: '.....' };
  const p = String(dateStr).split('-');
  if (p.length !== 3) return { d: '.....', m: '.....', y: '.....' };
  return { d: p[2], m: p[1], y: p[0] };
}

function splitTimeParts(timeStr) {
  if (!timeStr) return { h: '....', m: '....' };
  const p = String(timeStr).split(':');
  return { h: p[0] || '....', m: p[1] || '....' };
}

function fmtSlashDate(dateStr) {
  if (!dateStr) return '..../ ..../ ....';
  const p = String(dateStr).split('-');
  if (p.length !== 3) return '..../ ..../ ....';
  return `${p[2]}/ ${p[1]}/ ${p[0]}`;
}

function openFormModal(bookingId) {
  const b = state.bookings.find((x) => x.id === Number(bookingId));
  if (!b) return;
  $('fmBookingId').value = String(b.id);
  $('fmFormNo').value = b.formNo || `ĐĐXM/${b.deptCode || 'DV'}/${String(b.date || state.today).slice(2, 4)}/01`;
  $('fmRecipient').value = b.recipient || 'Đơn vị Quản lý Tài sản (ĐVQLTS)';
  $('fmOrigin').value = b.origin || '';
  $('fmPassengers').value = b.passengers || b.person || '';
  $('fmReqLeader').value = b.reqLeader || '';
  $('fmReqSignDate').value = b.reqSignDate || b.date || state.today;

  const autoResult = b.dvqltsResult || ((b.status === 'approved' || b.status === 'completed') ? 'approved' : '');
  $('fmDvqltsResult').value = autoResult;
  $('fmDvqltsOther').value = b.dvqltsOther || '';
  $('fmDvqltsLeader').value = b.dvqltsLeader || '';
  $('fmDvqltsSignDate').value = b.dvqltsSignDate || '';
  $('fmDirectorName').value = b.directorName || '';
  $('fmDirectorSignDate').value = b.directorSignDate || '';
  $('fmNeedDirector').checked = Boolean(b.needDirector);

  // Disable admin-only confirmation inputs visually for non-admins (still printable!)
  const adminLocked = !state.isAdmin;
  ['fmDvqltsResult', 'fmDvqltsOther', 'fmDvqltsLeader', 'fmDvqltsSignDate', 'fmDirectorName', 'fmDirectorSignDate'].forEach((id) => {
    const el = $(id);
    if (el) el.disabled = adminLocked;
  });

  syncFormPreview();
  openModal('formModal');
}

function syncFormPreview() {
  const id = Number($('fmBookingId').value);
  const b = state.bookings.find((x) => x.id === id);
  if (!b) return;
  const v = findVehicle(b.vid);

  const formNo = $('fmFormNo').value.trim() || 'ĐĐXM/AA/BB/CC';
  const recipient = $('fmRecipient').value.trim();
  const origin = $('fmOrigin').value.trim();
  const passengers = $('fmPassengers').value.trim();
  const reqLeader = $('fmReqLeader').value.trim();
  const reqSignDate = $('fmReqSignDate').value;
  const dvqltsResult = $('fmDvqltsResult').value;
  const dvqltsOther = $('fmDvqltsOther').value.trim();
  const dvqltsLeader = $('fmDvqltsLeader').value.trim();
  const dvqltsSignDate = $('fmDvqltsSignDate').value;
  const needDirector = $('fmNeedDirector').checked;
  const directorName = $('fmDirectorName').value.trim();
  const directorSignDate = $('fmDirectorSignDate').value;

  const st = splitTimeParts(b.start);
  const et = splitTimeParts(b.end);
  const sd = splitDateParts(b.date);
  const ed = splitDateParts(b.endDate || b.date);

  const vehText = v
    ? [
        v.subType || v.name,
        v.name && v.subType && v.subType !== v.name ? `(${v.name})` : '',
        v.capacity ? `— ${v.capacity}` : '',
        `— Biển số/Mã: ${v.plate}`,
      ].filter(Boolean).join(' ')
    : 'Theo điều phối của ĐVQLTS';

  const chkApproved = dvqltsResult === 'approved' ? '✓' : '';
  const chkExternal = dvqltsResult === 'external' ? '✓' : '';

  $('printableDispatchForm').innerHTML = `
    <div class="ptsc-header">
      <img class="ptsc-logo" src="/ptsc-logo.jpg" alt="PTSC Offshore Services">
      <div class="ptsc-head-text">
        <div class="ptsc-co-name">CÔNG TY CỔ PHẦN VẬN HÀNH VÀ XÂY LẮP PTSC</div>
        <div class="ptsc-dept-line">
          <span>ĐƠN VỊ:</span>
          <span>${esc(b.dept || '')}</span>
        </div>
        <div class="ptsc-title">PHIẾU YÊU CẦU ĐIỀU ĐỘNG XE, MÁY</div>
      </div>
    </div>

    <div class="ptsc-to-line">
      Kính gửi: <span class="ptsc-dots" style="min-width:260px">${esc(recipient)}</span>
    </div>

    <div class="ptsc-box">
      <div class="ptsc-row">
        <span>Số (No):</span>
        <span class="ptsc-dots ptsc-dots-bold" style="min-width:200px">${esc(formNo)}</span>
      </div>

      <div class="ptsc-row-2col">
        <div>
          <span style="white-space:nowrap">Đơn vị yêu cầu:</span>
          <span class="ptsc-fill">${esc(b.dept || '')}</span>
        </div>
        <div>
          <span style="white-space:nowrap">Người yêu cầu:</span>
          <span class="ptsc-fill ptsc-fill-strong">${esc(b.person || '')}</span>
        </div>
      </div>

      <div class="ptsc-row">
        <span style="white-space:nowrap">Yêu cầu điều động xe, máy:</span>
        <span class="ptsc-fill ptsc-fill-strong">${esc(vehText)}</span>
      </div>

      <div class="ptsc-time-line">
        <div>
          Thời gian sử dụng xe, máy <em>(dự kiến)</em> từ
          <span class="ptsc-dots" style="min-width:34px;text-align:center">${esc(st.h)}</span>h<span class="ptsc-dots" style="min-width:34px;text-align:center">${esc(st.m)}</span>
          ngày <span class="ptsc-dots" style="min-width:36px;text-align:center">${esc(sd.d)}</span>
          tháng <span class="ptsc-dots" style="min-width:36px;text-align:center">${esc(sd.m)}</span>
          năm <span class="ptsc-dots" style="min-width:48px;text-align:center">${esc(sd.y)}</span>
        </div>
        <div class="ptsc-time-indent">
          đến
          <span class="ptsc-dots" style="min-width:34px;text-align:center">${esc(et.h)}</span>h<span class="ptsc-dots" style="min-width:34px;text-align:center">${esc(et.m)}</span>
          ngày <span class="ptsc-dots" style="min-width:36px;text-align:center">${esc(ed.d)}</span>
          tháng <span class="ptsc-dots" style="min-width:36px;text-align:center">${esc(ed.m)}</span>
          năm <span class="ptsc-dots" style="min-width:48px;text-align:center">${esc(ed.y)}</span>
        </div>
      </div>

      <div class="ptsc-row">
        <span style="white-space:nowrap">Nơi xuất phát:</span>
        <span class="ptsc-fill">${esc(origin)}</span>
      </div>

      <div class="ptsc-row">
        <span style="white-space:nowrap">Nơi đến:</span>
        <span class="ptsc-fill">${esc(b.dest || '')}</span>
      </div>

      <div class="ptsc-purpose-block">
        <div class="ptsc-purpose-line">
          <span style="white-space:nowrap">Lý do đề nghị:</span>
          <span class="ptsc-fill">${esc(b.purpose || '')}</span>
        </div>
        <div class="ptsc-purpose-text">${esc(b.note || '')}</div>
      </div>

      <div class="ptsc-row">
        <span style="white-space:nowrap">Số người đi <em>(hoặc tên người đi)</em>:</span>
        <span class="ptsc-fill">${esc(passengers)}</span>
      </div>

      <div class="ptsc-sig-row">
        <span style="white-space:nowrap">Lãnh đạo Đơn vị yêu cầu:</span>
        <span class="ptsc-sig-name">${esc(reqLeader)}</span>
        <span>Ký:</span>
        <span class="ptsc-sig-sign"></span>
        <span class="ptsc-sig-date">Ngày: ${fmtSlashDate(reqSignDate)}</span>
      </div>

      <div style="margin-top:14px">
        <div>Xác nhận của ĐVQLTS:</div>
        <ul class="ptsc-check-list">
          <li>
            <span>• Đáp ứng yêu cầu</span>
            <span class="ptsc-checkbox">${chkApproved}</span>
          </li>
          <li>
            <span>• Không đáp ứng yêu cầu - Tự thuê ngoài</span>
            <span class="ptsc-checkbox">${chkExternal}</span>
          </li>
          <li>
            <span>• Khác:</span>
            <span class="ptsc-dots" style="min-width:260px">${esc(dvqltsResult === 'other' ? dvqltsOther : dvqltsOther)}</span>
          </li>
        </ul>
      </div>

      <div class="ptsc-sig-row">
        <span style="white-space:nowrap">Lãnh đạo ĐVQLTS:</span>
        <span class="ptsc-sig-name">${esc(dvqltsLeader)}</span>
        <span>Ký:</span>
        <span class="ptsc-sig-sign"></span>
        <span class="ptsc-sig-date">Ngày: ${fmtSlashDate(dvqltsSignDate)}</span>
      </div>

      <div class="ptsc-sig-row ${needDirector ? '' : 'ptsc-row-muted'}" style="margin-top:26px">
        <span style="white-space:nowrap">(*) Giám đốc/ Người được ủy quyền (Phê duyệt):</span>
        <span class="ptsc-sig-name">${esc(directorName)}</span>
        <span class="ptsc-sig-date">Ngày: ${fmtSlashDate(directorSignDate)}</span>
      </div>
    </div>

    <div class="ptsc-notes">
      <div><strong>Ghi chú:</strong> Phiếu yêu cầu điều động xe máy do các Đơn vị có nhu cầu sử dụng thiết bị - xe, máy (phục vụ cho công việc sản xuất) thực hiện.</div>
      <div><strong>(*):</strong></div>
      <ul>
        <li>Đánh số: AA: tên viết tắt của các đơn vị theo Quy định quản lý công tác văn thư POS-ADM-PR02, BB: 2 số cuối của năm, CC: số thứ tự phiếu yêu cầu của đơn vị yêu cầu trong năm.</li>
        <li>Không Áp dụng “Giám đốc/ Người được ủy quyền phê duyệt” khi có yêu cầu sử dụng thiết bị phục vụ sản xuất nội bộ Công ty và trong nội tỉnh Bà Rịa - Vũng Tàu.</li>
        <li>Chỉ áp dụng “Giám đốc/ Người được ủy quyền phê duyệt” khi có yêu cầu sử dụng thiết bị phục vụ sản xuất trong nội bộ Công ty và đi ra ngoài tỉnh Bà Rịa - Vũng Tàu hoặc phải đi thuê ngoài.</li>
      </ul>
    </div>

    <div class="ptsc-footer">
      <span>[Internal]</span>
      <span>POS-B9.6-INV-PR01-FM04, 02/12/2026</span>
      <span>Trang: 1/1</span>
    </div>
  `;
}

async function saveDispatchFormChanges() {
  const id = Number($('fmBookingId').value);
  if (!id) return;
  const payload = {
    formNo: $('fmFormNo').value.trim(),
    recipient: $('fmRecipient').value.trim(),
    origin: $('fmOrigin').value.trim(),
    passengers: $('fmPassengers').value.trim(),
    reqLeader: $('fmReqLeader').value.trim(),
    reqSignDate: $('fmReqSignDate').value,
    needDirector: $('fmNeedDirector').checked,
  };
  if (state.isAdmin) {
    payload.dvqltsResult = $('fmDvqltsResult').value;
    payload.dvqltsOther = $('fmDvqltsOther').value.trim();
    payload.dvqltsLeader = $('fmDvqltsLeader').value.trim();
    payload.dvqltsSignDate = $('fmDvqltsSignDate').value;
    payload.directorName = $('fmDirectorName').value.trim();
    payload.directorSignDate = $('fmDirectorSignDate').value;
  }
  try {
    const res = await apiFetch(`/api/bookings/${id}/form`, {
      method: 'PATCH',
      body: payload,
    });
    state = res.state;
    renderAll();
    showToast('Đã lưu thông tin phiếu yêu cầu', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function printDispatchForm() {
  syncFormPreview();
  const prevTitle = document.title;
  const formNo = ($('fmFormNo').value || 'phieu-yeu-cau').replace(/[\\/:*?"<>|]/g, '-');
  document.title = formNo;
  window.print();
  setTimeout(() => {
    document.title = prevTitle;
  }, 500);
}

// Close modals on ESC
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    document.querySelectorAll('.modal:not(.hidden)').forEach((m) => m.classList.add('hidden'));
  }
});

// Init
(async function init() {
  populateSubTypeSelect('vSubType');
  populateSubTypeSelect('evSubType');
  syncFuelRateLabel('v');
  syncFuelRateLabel('ev');
  const td = localToday();
  $('bDate').value = td;
  $('bEndDate').value = td;
  $('bEndDate').min = td;
  await fetchState();
  if (!$('bDate').value) {
    const t = state.today || td;
    $('bDate').value = t;
    $('bEndDate').value = t;
    $('bEndDate').min = t;
  }
  connectSSE();
})();

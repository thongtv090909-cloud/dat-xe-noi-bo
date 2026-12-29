'use strict';

const PIN_KEY = 'fleet_admin_pin';

let state = {
  settings: { name: 'Đặt xe & Thiết bị nội bộ', sub: '', hasPin: false },
  isAdmin: true,
  today: localToday(),
  onlineClients: 0,
  vehicles: [],
  bookings: [],
  logs: [],
};

let currentTab = 'dash';
let toastTimer = null;
let eventSource = null;

const KIND_LABELS = {
  passenger: 'Chở người',
  cargo: 'Vận tải hàng',
  equipment: 'Thiết bị nâng hạ',
};

const VEHICLE_STATUS_META = {
  available: { label: 'Sẵn sàng', cls: 'badge-ok' },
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

function fmtNum(n) {
  return Number(n || 0).toLocaleString('vi-VN');
}

function fmtDateVN(dateStr) {
  if (!dateStr) return '';
  const parts = String(dateStr).split('-');
  if (parts.length !== 3) return dateStr;
  return `${parts[2]}/${parts[1]}/${parts[0]}`;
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
  }, 3000);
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
    if (res.status === 403 && state.settings.hasPin) {
      openPinModal();
    }
    throw new Error(errMsg);
  }
  return data;
}

let sseOnline = false;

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

function hasOverlap(vid, date, start, end, excludeId = null) {
  return state.bookings.some((b) => {
    if (excludeId != null && b.id === excludeId) return false;
    if (b.vid !== Number(vid) || b.date !== date) return false;
    if (b.status === 'cancelled' || b.status === 'completed') return false;
    return start < b.end && end > b.start;
  });
}

function ensureAdminOrPrompt() {
  if (!state.settings.hasPin || state.isAdmin) return true;
  openPinModal();
  showToast('Vui lòng nhập mã PIN quản trị để thực hiện thao tác này.', 'error');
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
  if (state.settings.hasPin) {
    adminBtn.classList.remove('hidden');
    $('adminBadgeText').textContent = state.isAdmin ? 'Đã mở quản trị' : 'Khóa quản trị';
  } else {
    adminBtn.classList.add('hidden');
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
  const freeVeh = state.vehicles.filter((v) => v.status === 'available').length;
  const pendingCount = state.bookings.filter((b) => b.status === 'pending').length;
  const todayTrips = state.bookings
    .filter((b) => b.date === state.today && b.status !== 'cancelled')
    .sort((a, b) => a.start.localeCompare(b.start));
  const completedCount = state.logs.length;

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
        <div class="stat-lbl">Đang sẵn sàng</div>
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
    <div class="stat-card stat-teal">
      <div class="stat-icon">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><path d="M9 15l2 2 4-4"/></svg>
      </div>
      <div>
        <div class="stat-num">${completedCount}</div>
        <div class="stat-lbl">Chuyến hoàn thành</div>
      </div>
    </div>
  `;

  $('todayDateLabel').textContent = `Ngày ${fmtDateVN(state.today)} (${todayTrips.length} chuyến)`;

  $('todayList').innerHTML = todayTrips.length
    ? todayTrips.map((b) => {
        const v = findVehicle(b.vid);
        const st = BOOKING_STATUS_META[b.status] || BOOKING_STATUS_META.pending;
        return `
          <div class="trip-item">
            <div>
              <span class="trip-time">${esc(b.start)} – ${esc(b.end)}</span>
              <div class="trip-title">${esc(b.dest)}</div>
              <div class="trip-meta">${esc(v ? `${v.plate} · ${v.name}` : 'Chưa rõ xe')} — ${esc(b.person)}${b.dept ? ` (${esc(b.dept)})` : ''}</div>
            </div>
            <div class="trip-right">
              <span class="badge ${st.cls}">${st.label}</span>
              ${b.status === 'pending'
                ? `<button class="btn btn-green btn-sm" type="button" onclick="changeBookingStatus(${b.id}, 'approved')">Duyệt</button>`
                : b.status === 'approved'
                  ? `<button class="btn btn-blue btn-sm" type="button" onclick="openCompleteModal(${b.id})">Hoàn tất</button>`
                  : ''}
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
        return `
          <div class="trip-item">
            <div>
              <span class="trip-time">${fmtDateVN(b.date)} · ${esc(b.start)}–${esc(b.end)}</span>
              <div class="trip-title">${esc(b.dest)}</div>
              <div class="trip-meta">${esc(b.person)} · ${esc(v ? v.plate : '—')}</div>
            </div>
            <div class="trip-right">
              <span class="badge ${st.cls}">${st.label}</span>
              ${b.status === 'pending' ? `<button class="btn btn-green btn-sm" type="button" onclick="changeBookingStatus(${b.id}, 'approved')">Duyệt</button>` : ''}
            </div>
          </div>
        `;
      }).join('')
    : '<div class="empty-state">Không có yêu cầu chờ duyệt hoặc lịch sắp tới.</div>';

  $('quickFleetList').innerHTML = state.vehicles.length
    ? state.vehicles.map((v) => {
        const sm = VEHICLE_STATUS_META[v.status] || VEHICLE_STATUS_META.available;
        return `
          <div class="quick-veh">
            <div class="quick-veh-info">
              <div class="quick-veh-plate">${esc(v.plate)}</div>
              <div class="quick-veh-sub">${esc(v.name)}</div>
              <div class="quick-veh-meter">${fmtNum(v.km)} ${esc(v.unit || 'km')}</div>
            </div>
            ${v.status === 'available'
              ? `<button class="btn btn-soft btn-sm" type="button" onclick="quickBookVehicle(${v.id})">Đặt nhanh</button>`
              : `<span class="badge ${sm.cls}">${sm.label}</span>`}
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
    if (fStatus !== 'all' && v.status !== fStatus) return false;
    if (q) {
      const hay = `${v.plate} ${v.name} ${v.driver} ${v.note}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  $('vehGrid').innerHTML = list.length
    ? list.map((v) => {
        const sm = VEHICLE_STATUS_META[v.status] || VEHICLE_STATUS_META.available;
        const unit = v.unit || (v.kind === 'equipment' ? 'giờ' : 'km');
        const activeCount = state.bookings.filter((b) => b.vid === v.id && (b.status === 'pending' || b.status === 'approved')).length;
        return `
          <article class="veh-card">
            <div class="veh-top">
              <div>
                <div class="veh-plate">${esc(v.plate)}</div>
                <div class="veh-name">${esc(v.name)}</div>
              </div>
              <span class="veh-kind-pill">${KIND_LABELS[v.kind] || 'Khác'}</span>
            </div>
            <div class="veh-details">
              <div>
                <div class="veh-detail-lbl">Tài xế / Ghi chú</div>
                <div class="veh-detail-val">${esc(v.driver || 'Chưa gán')}</div>
              </div>
              <div>
                <div class="veh-detail-lbl">Chỉ số hiện tại</div>
                <div class="veh-detail-val">${fmtNum(v.km)} ${esc(unit)}</div>
              </div>
            </div>
            ${v.note ? `<p class="veh-note">${esc(v.note)}</p>` : ''}
            <div class="veh-foot">
              <span class="badge ${sm.cls}">${sm.label}${activeCount ? ` · ${activeCount} lịch` : ''}</span>
              <div class="veh-foot-actions">
                <button class="btn btn-outline btn-sm" type="button" onclick="openEditVehicleModal(${v.id})">Sửa</button>
                ${v.status === 'available' ? `<button class="btn btn-primary btn-sm" type="button" onclick="quickBookVehicle(${v.id})">Đặt xe</button>` : ''}
              </div>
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
      return `<option value="${v.id}">${esc(v.plate)} — ${esc(v.name)} (${fmtNum(v.km)} ${unit})${statusSuffix}</option>`;
    }).join('');
  if ([...sel.options].some((o) => o.value === prev)) {
    sel.value = prev;
  }
  updateBookingAvailabilityHint();
}

function updateBookingAvailabilityHint() {
  const vid = $('bVeh').value;
  const date = $('bDate').value;
  const start = $('bStart').value;
  const end = $('bEnd').value;
  const prefKind = $('bPreferredKind').value;
  const banner = $('availabilityBanner');

  $('preferredKindField').classList.toggle('hidden', vid !== 'auto');

  if (!date || !start || !end) {
    banner.className = 'hint-banner hidden';
    return;
  }
  if (end <= start) {
    banner.className = 'hint-banner hint-warn';
    banner.textContent = 'Giờ về dự kiến phải sau giờ đi.';
    return;
  }

  if (vid === 'auto') {
    const free = state.vehicles
      .filter((v) => v.status === 'available')
      .filter((v) => !prefKind || v.kind === prefKind)
      .filter((v) => !hasOverlap(v.id, date, start, end))
      .sort((a, b) => a.km - b.km);
    if (free.length) {
      banner.className = 'hint-banner hint-ok';
      banner.textContent = `Còn ${free.length} xe rảnh trong khung giờ này. Hệ thống sẽ tự động xếp: ${free[0].plate} (${free[0].name}).`;
    } else {
      banner.className = 'hint-banner hint-warn';
      banner.textContent = 'Không có xe / thiết bị nào rảnh trong khung giờ đã chọn.';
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
    banner.textContent = `${v.plate} hiện đang ở trạng thái ${(VEHICLE_STATUS_META[v.status] || {}).label || 'tạm dừng'}.`;
    return;
  }
  if (hasOverlap(v.id, date, start, end)) {
    banner.className = 'hint-banner hint-warn';
    banner.textContent = `${v.plate} đã có lịch đặt trùng khung giờ ${start}–${end} ngày ${fmtDateVN(date)}. Hãy chọn xe hoặc giờ khác.`;
  } else {
    banner.className = 'hint-banner hint-ok';
    banner.textContent = `${v.plate} đang trống trong khung giờ ${start}–${end} ngày ${fmtDateVN(date)}.`;
  }
}

function renderHistory() {
  const q = ($('histSearch')?.value || '').trim().toLowerCase();
  const fStatus = $('histFilterStatus')?.value || 'all';
  const fDate = $('histFilterDate')?.value || '';

  const list = state.bookings.filter((b) => {
    if (fStatus !== 'all' && b.status !== fStatus) return false;
    if (fDate && b.date !== fDate) return false;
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
        let actions = '';
        if (b.status === 'pending') {
          actions = `
            <button class="btn btn-green btn-sm" type="button" onclick="changeBookingStatus(${b.id}, 'approved')">Duyệt</button>
            <button class="btn btn-danger-soft btn-sm" type="button" onclick="changeBookingStatus(${b.id}, 'cancelled')">Hủy</button>
          `;
        } else if (b.status === 'approved') {
          actions = `
            <button class="btn btn-blue btn-sm" type="button" onclick="openCompleteModal(${b.id})">Hoàn tất</button>
            <button class="btn btn-danger-soft btn-sm" type="button" onclick="changeBookingStatus(${b.id}, 'cancelled')">Hủy</button>
          `;
        } else {
          actions = `<button class="btn btn-outline btn-sm" type="button" onclick="deleteBooking(${b.id})">Xóa</button>`;
        }
        return `
          <tr>
            <td>
              <div class="cell-main">${esc(b.dest)}</div>
              <div class="cell-sub">${esc(b.purpose)}</div>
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
              <div class="cell-main">${fmtDateVN(b.date)}</div>
              <div class="cell-sub">${esc(b.start)} – ${esc(b.end)}</div>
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
      const hay = `${l.date} ${l.plate} ${l.name} ${l.person} ${l.dept} ${l.dest} ${l.purpose} ${l.note}`.toLowerCase();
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
        return `
          <tr>
            <td><strong>${fmtDateVN(l.date)}</strong></td>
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
            <td>${fmtNum(l.startKm)} → ${fmtNum(l.endKm)} ${esc(unit)}</td>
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
function syncVehicleUnitLabel() {
  $('vUnitLabel').textContent = $('vKind').value === 'equipment' ? 'giờ' : 'km';
}

async function handleAddVehicle(ev) {
  ev.preventDefault();
  if (!ensureAdminOrPrompt()) return;
  const btn = $('btnSaveVeh');
  btn.disabled = true;
  try {
    const res = await apiFetch('/api/vehicles', {
      method: 'POST',
      body: {
        plate: $('vPlate').value,
        name: $('vName').value,
        kind: $('vKind').value,
        driver: $('vDriver').value,
        km: Number($('vKm').value) || 0,
        note: $('vNote').value,
      },
    });
    state = res.state;
    ev.target.reset();
    syncVehicleUnitLabel();
    renderAll();
    showToast(`Đã thêm ${res.vehicle.plate}`, 'success');
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
  }
}

async function handleAddBooking(ev) {
  ev.preventDefault();
  const btn = $('btnSubmitBooking');
  btn.disabled = true;
  try {
    const res = await apiFetch('/api/bookings', {
      method: 'POST',
      body: {
        person: $('bPerson').value,
        dept: $('bDept').value,
        phone: $('bPhone').value,
        date: $('bDate').value,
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
    showToast(`Đã gửi yêu cầu đặt xe ${res.vehicle.plate}`, 'success');
    switchTab('hist');
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
  }
}

function resetBookingForm() {
  $('bookingForm').reset();
  $('bDate').value = state.today || localToday();
  $('bStart').value = '08:00';
  $('bEnd').value = '17:00';
  $('bVeh').value = 'auto';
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
    ${esc(b.dest)} · ${esc(b.person)} (${fmtDateVN(b.date)} ${esc(b.start)}–${esc(b.end)})<br>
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
  $('evName').value = v.name;
  $('evKind').value = v.kind;
  $('evStatus').value = v.status;
  $('evDriver').value = v.driver || '';
  $('evKm').value = String(v.km);
  $('evNote').value = v.note || '';
  openModal('editVehModal');
}

async function submitEditVehicle(ev) {
  ev.preventDefault();
  const id = Number($('evId').value);
  try {
    const res = await apiFetch(`/api/vehicles/${id}`, {
      method: 'PUT',
      body: {
        plate: $('evPlate').value,
        name: $('evName').value,
        kind: $('evKind').value,
        status: $('evStatus').value,
        driver: $('evDriver').value,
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
  const v = findVehicle(id);
  if (!v) return;
  if (!confirm(`Bạn chắc chắn muốn xóa ${v.plate} — ${v.name}?`)) return;
  try {
    const res = await apiFetch(`/api/vehicles/${id}`, { method: 'DELETE' });
    state = res.state;
    closeModal('editVehModal');
    renderAll();
    showToast(`Đã xóa ${v.plate}`, 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function openSettingsModal() {
  if (!ensureAdminOrPrompt()) return;
  $('setCoName').value = state.settings.name || '';
  $('setCoSub').value = state.settings.sub || '';
  $('setNewPin').value = '';
  $('setRemovePin').checked = false;
  $('removePinRow').classList.toggle('hidden', !state.settings.hasPin);
  $('pinStatusHint').textContent = state.settings.hasPin
    ? 'Hiện đang BẬT khóa PIN quản trị.'
    : 'Hiện đang TẮT khóa PIN (mọi người đều có thể duyệt & sửa xe).';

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
  const removePin = $('setRemovePin').checked;
  try {
    const res = await apiFetch('/api/settings', {
      method: 'PUT',
      body: {
        name: $('setCoName').value,
        sub: $('setCoSub').value,
        newPin: newPin || undefined,
        removePin,
      },
    });
    if (removePin) {
      sessionStorage.removeItem(PIN_KEY);
    } else if (newPin) {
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
  $('pinInput').value = '';
  $('btnLockAdmin').classList.toggle('hidden', !state.settings.hasPin || !state.isAdmin);
  openModal('pinModal');
  setTimeout(() => $('pinInput').focus(), 60);
}

async function submitAdminPin(ev) {
  ev.preventDefault();
  const pin = $('pinInput').value;
  try {
    await apiFetch('/api/admin/verify', {
      method: 'POST',
      body: { pin },
    });
    sessionStorage.setItem(PIN_KEY, pin);
    state = await apiFetch('/api/state');
    closeModal('pinModal');
    renderAll();
    showToast('Đã mở khóa quyền quản trị', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function lockAdmin() {
  sessionStorage.removeItem(PIN_KEY);
  fetchState();
  closeModal('pinModal');
  showToast('Đã khóa quyền quản trị');
}

// Close modals on ESC
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    document.querySelectorAll('.modal:not(.hidden)').forEach((m) => m.classList.add('hidden'));
  }
});

// Init
(async function init() {
  $('bDate').value = localToday();
  await fetchState();
  if (!$('bDate').value) $('bDate').value = state.today || localToday();
  connectSSE();
})();

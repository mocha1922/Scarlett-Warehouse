import { renderFieldCountTable } from './fieldCountTable.ts';
import { getEffectiveRole } from '../ui/rbac.ts';
import { cycleLineKey, cycleLocationStock } from '../core/cycleLocationStock.ts';
import {
  filterActiveRecords,
  formatLegacyOrWibTimestamp,
  formatWibDateTime,
  getCurrentActorName,
  getRecordCreator,
  getRecordTxTimestamp,
  getRecordUpdatedTimestamp,
  isRecordDeleted,
  recordAuditEvent,
  stampCreateMetadata,
  stampSoftDeleteMetadata,
  stampUpdateMetadata,
} from '../core/auditTimestamp.ts';
import { buildCycleCountCSV, computeCycleSessionMetrics, downloadCSVFile, formatIndoDateUpper } from '../core/cycleCountEngine.ts';
import { computeWarehouseAnalysis, findMasterByBarcode, findMasterBySku } from '../core/stockEngine.ts';
import { pushSharedWarehouseState, pullSharedWarehouseState, curData, getWhMeta, saveRegistry, writeWarehouseData } from '../core/warehouseRegistry.ts';
import { openCameraScanner, playBeep } from '../services/scannerService.ts';
import { appState, renderApp } from '../state/store.ts';
import { closeTextModal, confirmDialog, openCopyTSV, openTextModal, openTransactionDetailModal, pageHeaderHtml, showToast } from '../ui/feedback.ts';
import { esc, fmtNum, normBarcode, normLoc, normSku, parseDate, parseQty, todayISO, uid } from '../utils/format.ts';
import { byId, qsa, targetEl } from '../utils/dom.ts';

// === HALAMAN 6B: CYCLE COUNT HARIAN & AKURASI ===
let startingCount = false;
let cycleLocation = '';
let cycleLocationSession = '';
let cycleRole = 'admin'; // 'admin' | 'petugas'
let cycleAdminTab = 'pantau'; // 'pantau' | 'pilih' | 'akurasi'
let cycleSelectedSessionId = '';
let cyclePetugasFilter = 'all'; // 'all' | 'pending' | 'done' | 'mine'
let cycleAdminSearch = '';
let cycleScanAutoInc = false;

export function renderCycleCount(root, d, an) {
  const fieldOnly = getEffectiveRole() === 'stockkeeper';
  if (fieldOnly) cycleRole = 'petugas';
  var activeMaster = filterActiveRecords(d.master);
  var sessions = filterActiveRecords(d.cycleCounts).slice().sort(function (a, b) {
    return String(b.tgl || '').localeCompare(String(a.tgl || ''));
  });
  var today = todayISO();
  if (!cycleSelectedSessionId || !sessions.some(function (s) { return s.id === cycleSelectedSessionId; })) {
    var todayS = sessions.find(function (s) { return s.tgl === today; });
    cycleSelectedSessionId = todayS ? todayS.id : (sessions[0] ? sessions[0].id : '');
  }
  var activeSession = sessions.find(function (s) { return s.id === cycleSelectedSessionId; }) || null;
  var metrics = activeSession ? computeCycleSessionMetrics(activeSession, sessions) : null;
  var overview = an.cycleOverview || { trend: [], byPetugas: [], topDiffSkus: [] };
  var whMeta = getWhMeta(appState.W.cur);

  const stock = cycleLocationStock(d, fieldOnly ? activeSession?.tgl : undefined);
  const locations = [...new Set<string>([...(d.lokasi || []).map(normLoc), ...Array.from(stock.values(), r => r.lok),
    ...filterActiveRecords(activeSession?.items).map(r => normLoc(r.lok))].filter(Boolean))].sort();
  const scopedLocation = cycleLocationSession === activeSession?.id ? cycleLocation : '';
  const locationOptions = locations.map(l => '<option value="' + esc(l) + '">').join('');
  const locationForm = '<div class="card"><h2>Lokasi Cycle Count</h2><form id="cc-location-form" class="form-grid">' +
    '<label class="field">Lokasi<input class="input" name="lok" required maxlength="128" list="cc-locations" value="' + esc(scopedLocation) + '" placeholder="Scan atau ketik lokasi"></label>' +
    '<datalist id="cc-locations">' + locationOptions + '</datalist>' +
    '<label class="field">Barcode varian temuan<input class="input" name="barcode" maxlength="128" placeholder="Kosongkan untuk mengambil semua barang di rak"></label>' +
    '<label class="field">SKU untuk barcode baru<input class="input" name="sku" maxlength="128" placeholder="Isi jika barcode belum dikenal"></label>' +
    (cycleRole === 'admin' ? '<label class="field">Tugaskan ke petugas<input class="input" name="petugas" placeholder="Semua Petugas"></label>' : '') +
    '<button class="btn btn-primary" ' + (activeSession?.status === 'SELESAI' ? 'disabled' : '') + '>Tambah lokasi / varian</button></form></div>';
  function ensureSessionForDate(targetDate: string, opts?: any) {
    var dt = parseDate(targetDate) || todayISO();
    var dNow = curData();
    dNow.cycleCounts = Array.isArray(dNow.cycleCounts) ? dNow.cycleCounts : [];
    var existing = dNow.cycleCounts.find(function (s) { return !isRecordDeleted(s) && s.tgl === dt; });
    if (existing && !opts?.newCount) {
      cycleSelectedSessionId = existing.id;
      return existing;
    }
    var actorName = getCurrentActorName(appState.W.user);
    var created = stampCreateMetadata({
      id: 'cc_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6),
      tgl: dt,
      judul: (opts && opts.judul) || 'Cycle Count Harian',
      status: 'AKTIF',
      blindCount: false,
      createdBy: actorName,
      createdAt: formatWibDateTime(),
      closedAt: '',
      items: []
    }, { actor: actorName });
    dNow.cycleCounts.unshift(created);
    recordAuditEvent(dNow, {
      module: 'CYCLE_COUNT',
      action: 'CREATE_SESSION',
      entityId: created.id,
      entityLabel: 'Sesi ' + dt,
      summary: 'Membuat sesi Cycle Count tanggal ' + dt,
      before: null,
      after: created
    });
    writeWarehouseData(appState.W.cur, dNow);
    cycleSelectedSessionId = created.id;
    return created;
  }

  var headerActions = '<div class="seg-group" role="tablist" aria-label="Peran Cycle Count">' +
    '<button type="button" class="seg-btn' + (cycleRole === 'admin' ? ' active' : '') + '" data-cc-role="admin">Admin (Pantau &amp; Pilih)</button>' +
    '<button type="button" class="seg-btn' + (cycleRole === 'petugas' ? ' active' : '') + '" data-cc-role="petugas">Petugas Lapangan (Hitung)</button>' +
    '</div>';

  var html = pageHeaderHtml(
    'Cycle Count Harian & Akurasi',
    'Admin menentukan lokasi target harian dan memantau akurasi stok, sementara petugas lapangan menghitung fisik via HP/scanner lalu unduh laporan CSV.',
    fieldOnly ? '' : headerActions
  );

  html += '<div class="card"><div class="form-grid">' +
    '<div class="field"><label for="cc-session-sel">Sesi Tanggal Cycle Count</label><select id="cc-session-sel" class="input">' +
    (sessions.length
      ? sessions.map(function (s) {
          var sm = computeCycleSessionMetrics(s, d.cycleCounts);
          return '<option value="' + esc(s.id) + '"' + (s.id === (activeSession && activeSession.id) ? ' selected' : '') + '>' +
            esc(s.tgl) + ' · ' + (s.status === 'SELESAI' ? 'Selesai' : 'Aktif') + ' (' + sm.countedItems + '/' + sm.totalItems + ' SKU)</option>';
        }).join('')
      : '<option value="">(Belum ada sesi cycle count)</option>') +
    '</select></div>' +
    (fieldOnly ? '' : '<div class="field"><label for="cc-new-date">Buat / Buka Sesi Tanggal</label><div class="scan-row"><input id="cc-new-date" type="date" class="input" value="' + esc(today) + '" /><button type="button" class="btn btn-primary" id="cc-create-session-btn">Buka Sesi</button></div></div>') +
    '<div class="field"><label for="cc-user-inp">Nama User Aktif (' + (cycleRole === 'admin' ? 'Admin' : 'Petugas Hitung') + ')</label><div class="scan-row"><input id="cc-user-inp" type="text" class="input" value="' + esc(appState.W.user) + '" placeholder="Mis. Budi / Sari / Admin" /><button type="button" class="btn" id="cc-save-user-btn">Set</button></div></div>' +
    '</div></div>';

  function wireRoleAndSessionControls() {
    root.querySelectorAll('[data-cc-role]').forEach(function (b) {
      b.addEventListener('click', function () {
        cycleRole = b.getAttribute('data-cc-role');
        renderApp();
      });
    });
    var sessSel = byId('cc-session-sel');
    if (sessSel) {
      sessSel.addEventListener('change', function (e) {
        cycleSelectedSessionId = targetEl(e).value;
        renderApp();
      });
    }
    var createBtn = byId('cc-create-session-btn');
    if (createBtn) {
      createBtn.addEventListener('click', function () {
        var dt = parseDate(byId('cc-new-date').value);
        if (!dt) { showToast('Tanggal cycle count tidak valid', 'warn'); return; }
        ensureSessionForDate(dt);
        showToast('Sesi Cycle Count ' + dt + ' siap digunakan', 'ok');
        renderApp();
      });
    }
    var saveUserBtn = byId('cc-save-user-btn');
    if (saveUserBtn) {
      saveUserBtn.addEventListener('click', function () {
        var val = byId('cc-user-inp').value.trim();
        if (!val) { showToast('Nama petugas wajib diisi', 'warn'); return; }
        appState.W.user = val;
        saveRegistry();
        showToast('Petugas aktif diset ke: ' + val, 'ok');
        renderApp();
      });
    }
  }

  if (fieldOnly) {
    root.innerHTML = html;
    root.insertAdjacentHTML('beforeend', '<div class="toolbar"><button type="button" class="btn btn-primary" id="cc-start-fresh">Mulai hitungan baru</button></div>');
    const start = byId('cc-start-fresh');
    start.onclick = async () => {
      const sync = appState.sharedSyncState;
      const wh = appState.W.cur;
      if (startingCount) return;
      if (navigator.onLine === false) {
        showToast('Perangkat offline. Sambungkan internet untuk menarik stok terbaru.', 'warn');
        return;
      }
      startingCount = true;
      start.disabled = true;
      start.textContent = 'Menyinkronkan stok…';
      try {
        const deadline = Date.now() + 15000;
        while (sync.inFlight && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 200));
        }
        if (sync.inFlight) {
          showToast('Sinkronisasi masih berjalan. Coba lagi setelah selesai.', 'warn');
          return;
        }
        if (appState.W.cur !== wh || getEffectiveRole() !== 'stockkeeper') return;
        if (sync.pending || sync.dirty) {
          if (sync.pushTimer) clearTimeout(sync.pushTimer);
          if (sync.retryTimer) clearTimeout(sync.retryTimer);
          sync.pushTimer = null;
          sync.retryTimer = null;
          await pushSharedWarehouseState();
          if (sync.pending || sync.dirty) {
            showToast(sync.lastError || 'Perubahan sebelumnya belum berhasil dikirim. Coba lagi.', 'warn');
            return;
          }
        }
        sync.lastError = '';
        await pullSharedWarehouseState('manual');
        if (appState.W.cur !== wh || getEffectiveRole() !== 'stockkeeper') return;
        if (sync.lastError || sync.pending || !sync.initialCloudLoaded || navigator.onLine === false) {
          showToast(sync.lastError || 'Stok terbaru belum berhasil dimuat. Coba lagi.', 'warn');
          return;
        }
        ensureSessionForDate(todayISO(), { newCount: true });
        await pushSharedWarehouseState();
        if (sync.pending) showToast("Sesi baru masih menunggu sinkronisasi.", "warn");
        renderApp();
      } finally {
        startingCount = false;
        start.textContent = 'Mulai hitungan baru';
        start.disabled = false;
      }
    };
    renderFieldCountTable(root,d,activeSession,stock);
    wireRoleAndSessionControls();
    return;
  }
  if (!activeSession) {
    html += '<div class="empty-state">' +
      '<h3>Belum Ada Jadwal Cycle Count</h3>' +
      '<p>Klik tombol di bawah untuk membuat sesi Cycle Count hari ini (' + esc(today) + '), lalu pilih produk yang perlu dihitung oleh petugas lapangan.</p>' +
      '<div class="empty-actions">' +
      '<button type="button" class="btn btn-primary" id="cc-empty-start">Buat Cycle Count Hari Ini</button>' +
      '</div></div>';
    root.innerHTML = html;
    wireRoleAndSessionControls();
    var emptyStartBtn = byId('cc-empty-start');
    if (emptyStartBtn) {
      emptyStartBtn.addEventListener('click', function () {
        ensureSessionForDate(today);
        cycleRole = 'admin';
        cycleAdminTab = 'pilih';
        showToast('Sesi Cycle Count hari ini dibuat. Pilih lokasi target.', 'ok');
        renderApp();
      });
    }
    return;
  }

  if (cycleRole === 'admin') {
    html += '<div class="toolbar" style="margin-bottom:16px">' +
      '<div class="seg-group" role="tablist">' +
      '<button type="button" class="seg-btn' + (cycleAdminTab === 'pantau' ? ' active' : '') + '" data-cc-atab="pantau">Pantau &amp; Laporan (' + metrics.countedItems + '/' + metrics.totalItems + ')</button>' +
      '<button type="button" class="seg-btn' + (cycleAdminTab === 'pilih' ? ' active' : '') + '" data-cc-atab="pilih">Tentukan Lokasi (' + locations.length + ')</button>' +
      '<button type="button" class="seg-btn' + (cycleAdminTab === 'akurasi' ? ' active' : '') + '" data-cc-atab="akurasi">Tren Akurasi (' + overview.trend.length + ' hari)</button>' +
      '</div>' +
      '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
      '<button type="button" class="btn btn-primary btn-sm" id="cc-dl-csv-btn">Download CSV</button>' +
      '<button type="button" class="btn btn-sm" id="cc-copy-csv-btn">Salin CSV</button>' +
      '<button type="button" class="btn btn-sm" id="cc-copy-tsv-btn">Salin TSV (Sheets)</button>' +
      '</div></div>';

    if (cycleAdminTab === 'pantau') {
      var accUnitStr = metrics.unitAccuracyPct !== null ? metrics.unitAccuracyPct.toFixed(1) + '%' : '-';
      var accSkuStr = metrics.skuAccuracyPct !== null ? metrics.skuAccuracyPct.toFixed(1) + '%' : '-';
      var unitKpiCls = metrics.unitAccuracyPct === null ? '' : (metrics.unitAccuracyPct >= 98 ? 'ok' : (metrics.unitAccuracyPct >= 90 ? 'warn' : 'err'));
      var skuKpiCls = metrics.skuAccuracyPct === null ? '' : (metrics.skuAccuracyPct >= 95 ? 'ok' : (metrics.skuAccuracyPct >= 80 ? 'warn' : 'err'));

      html += '<div class="kpi-grid">' +
        '<div class="kpi-card"><div class="kpi-top"><div class="kpi-label">Progres Hitung</div><div class="kpi-tag">' + (activeSession.status === 'SELESAI' ? 'Selesai' : 'Aktif') + '</div></div><div class="kpi-value num">' + fmtNum(metrics.countedItems) + ' / ' + fmtNum(metrics.totalItems) + '</div><div class="kpi-sub">' + metrics.progressPct.toFixed(0) + '% SKU selesai · Menunggu: ' + fmtNum(metrics.pendingItems) + '</div></div>' +
        '<div class="kpi-card ' + unitKpiCls + '"><div class="kpi-top"><div class="kpi-label">Akurasi Unit (PCS)</div><div class="kpi-tag">Fisik vs WMS</div></div><div class="kpi-value num">' + accUnitStr + '</div><div class="kpi-sub">Total selisih abs: ±' + fmtNum(metrics.absDiffTotal) + ' PCS</div></div>' +
        '<div class="kpi-card ' + skuKpiCls + '"><div class="kpi-top"><div class="kpi-label">Akurasi SKU Tepat</div><div class="kpi-tag">Match Rate</div></div><div class="kpi-value num">' + accSkuStr + '</div><div class="kpi-sub">' + fmtNum(metrics.matchedItems) + ' tepat · ' + fmtNum(metrics.diffItems) + ' selisih</div></div>' +
        '<div class="kpi-card ' + (metrics.todayDiffItems > 0 ? 'warn' : 'ok') + '"><div class="kpi-top"><div class="kpi-label">Selisih Hari Ini</div><div class="kpi-tag">Perubahan Harian</div></div><div class="kpi-value num">' + (metrics.netTodayDiff > 0 ? '+' : '') + fmtNum(metrics.netTodayDiff) + ' PCS</div><div class="kpi-sub">' + fmtNum(metrics.todayDiffItems) + ' SKU berubah selisih hari ini</div></div>' +
        '</div>';

      html += '<div class="card">' +
        '<div class="toolbar">' +
        '<div class="search-wrap"><input id="cc-admin-search" type="search" class="input" placeholder="Cari SKU, nama produk, petugas…" value="' + esc(cycleAdminSearch) + '" /><span class="search-kbd">/</span></div>' +
        '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">' +
        '<label style="display:inline-flex;align-items:center;gap:6px;font-size:13px;font-weight:600;cursor:pointer"><input id="cc-blind-chk" type="checkbox"' + (activeSession.blindCount ? ' checked' : '') + ' /> Mode Hitung Buta (Sembunyikan WMS ke Petugas)</label>' +
        '<button type="button" class="btn btn-sm" id="cc-sync-wms-btn">Refresh Stok WMS</button>' +
        '<button type="button" class="btn btn-sm" id="cc-goto-pick-btn">+ Tambah Lokasi</button>' +
        '<button type="button" class="btn btn-sm" id="cc-apply-opname-btn">Terapkan Opname Selisih</button>' +
        '<button type="button" class="btn btn-sm ' + (activeSession.status === 'SELESAI' ? '' : 'btn-primary') + '" id="cc-toggle-status-btn">' + (activeSession.status === 'SELESAI' ? 'Buka Kembali Sesi' : 'Tutup / Selesaikan Sesi') + '</button>' +
        '<button type="button" class="btn btn-danger btn-sm" id="cc-delete-session-btn">Hapus Sesi</button>' +
        '</div></div>';

      var aq = cycleAdminSearch.trim().toUpperCase();
      var filteredAdminRows = metrics.rows.filter(function (r) {
        if (!aq) return true;
        return [r.lok, r.sku, r.barcode, r.nama, r.assignedTo, r.countedBy, r.catatan].join(' ').toUpperCase().indexOf(aq) >= 0;
      });

      html += '<div class="muted" style="font-size:12.5px;margin-bottom:10px">' +
        'Pratinjau Laporan: <strong>STOK AKHIR ' + esc(whMeta.nama.toUpperCase()) + ' ' + esc(formatIndoDateUpper(activeSession.tgl)) + '</strong> · Kolom kuning menandakan <strong>Selisih Hari Ini ≠ 0</strong>.' +
        '</div>';

      html += '<div class="table-wrap"><table><thead><tr>' +
        '<th>Lokasi / Barcode</th><th>SKU</th><th>Nama Produk</th><th>Waktu (WIB)</th><th>Petugas</th><th>Dibuat Oleh</th><th class="right">Stok WMS</th><th class="right">Stok Fisik</th><th class="right">Selisih Hari Ini</th><th class="right">Selisih Sebelumnya</th><th>Status</th><th class="right">Aksi</th>' +
        '</tr></thead><tbody>';

      if (filteredAdminRows.length === 0) {
        html += '<tr><td colspan="11" class="muted" style="text-align:center;padding:24px">' +
          (metrics.totalItems === 0 ? 'Belum ada produk di jadwal ini. Klik "+ Tambah Lokasi" untuk menentukan produk yang mau di-cycle count.' : 'Tidak ada baris yang cocok dengan pencarian.') +
          '</td></tr>';
      } else {
        filteredAdminRows.forEach(function (r) {
          var hasDiffToday = r.counted && r.selisihHariIni !== 0;
          var isNewSku = r.selisihSebelumnya === null;
          var statusBadge = !r.counted
            ? '<span class="badge badge-neutral">Menunggu</span>'
            : (r.selisihTotal === 0
              ? '<span class="badge badge-ok">Sesuai</span>'
              : '<span class="badge badge-warn">Selisih ' + (r.selisihTotal > 0 ? '+' : '') + fmtNum(r.selisihTotal) + '</span>');
          var countTs = r.countedAt ? formatLegacyOrWibTimestamp(r.countedAt, activeSession.tgl) : getRecordTxTimestamp(r);
          var updTs = getRecordUpdatedTimestamp(r);
          var whoLabel = r.countedBy ? ('Hitung: ' + r.countedBy) : (r.assignedTo || 'Semua Petugas');
          html += '<tr class="' + (isNewSku ? 'cc-row-new' : '') + '">' +
            '<td>' + esc(r.lok || 'Tanpa lokasi') + '<br>' + esc(r.barcode) + '</td><td class="mono">' + esc(r.sku) + '</td>' +
            '<td><div><strong>' + esc(r.nama || '-') + '</strong></div>' + (r.catatan ? '<div class="muted" style="font-size:11.5px">' + esc(r.catatan) + '</div>' : '') + '</td>' +
            '<td class="ts-cell">' + esc(countTs) + (updTs && updTs !== '-' && updTs !== countTs ? '<div class="muted" style="font-size:11px">Ubah: ' + esc(updTs) + '</div>' : '') + '</td>' +
            '<td>' + esc(whoLabel) + '</td>' +
            '<td>' + esc(getRecordCreator(r)) + '</td>' +
            '<td class="right num">' + fmtNum(r.stokWms) + '</td>' +
            '<td class="right num">' + (r.counted ? '<strong>' + fmtNum(r.stokFisik) + '</strong>' : '<span class="muted">-</span>') + '</td>' +
            '<td class="right num ' + (hasDiffToday ? 'cc-diff-cell' : '') + '">' + (r.counted ? fmtNum(r.selisihHariIni) : '<span class="muted">-</span>') + '</td>' +
            '<td class="right num">' + (r.selisihSebelumnya !== null ? fmtNum(r.selisihSebelumnya) : '<span class="muted">-</span>') + '</td>' +
            '<td>' + statusBadge + '</td>' +
            '<td class="right" style="white-space:nowrap">' +
            '<button type="button" class="btn btn-sm" data-cc-detail="' + esc(r.id) + '">Detail</button> ' +
            '<button type="button" class="btn btn-sm" data-cc-edit="' + esc(r.id) + '">Edit</button> ' +
            '<button type="button" class="btn btn-danger btn-sm" data-cc-del="' + esc(r.id) + '">Hapus</button>' +
            '</td></tr>';
        });
      }
      html += '</tbody></table></div></div>';
    } else if (cycleAdminTab === 'pilih') {
      html += locationForm;
    } else {
      var trend = overview.trend.slice(-14);
      html += '<div class="card"><div class="card-header"><h2 class="card-title">Grafik Tren Akurasi Cycle Count</h2>' +
        '<div style="display:flex;gap:12px;font-size:12px"><span style="color:#16a34a;font-weight:600">● Akurasi Unit (%)</span><span style="color:#b5154f;font-weight:600">● Akurasi SKU Tepat (%)</span></div></div>';
      if (trend.length === 0) {
        html += '<p class="muted" style="margin:0">Belum ada data hitung fisik untuk menampilkan grafik tren akurasi.</p>';
      } else {
        var sw = 760, sh = 220, pL = 44, pR = 24, pT = 18, pB = 36;
        var pw = sw - pL - pR, ph = sh - pT - pB;
        var svgChart = '<svg viewBox="0 0 ' + sw + ' ' + sh + '" style="width:100%;min-width:520px;height:auto;display:block" role="img" aria-label="Tren Akurasi Cycle Count">';
        [0, 25, 50, 75, 100].forEach(function (val) {
          var y = pT + ph - (val / 100) * ph;
          svgChart += '<line x1="' + pL + '" y1="' + y + '" x2="' + (sw - pR) + '" y2="' + y + '" stroke="var(--border)" stroke-dasharray="3 3"/>';
          svgChart += '<text x="' + (pL - 6) + '" y="' + (y + 4) + '" text-anchor="end" font-size="10.5" fill="var(--text-subtle)">' + val + '%</text>';
        });
        var unitPts = [], skuPts = [];
        trend.forEach(function (t, i) {
          var x = trend.length === 1 ? (pL + pw / 2) : (pL + (i / (trend.length - 1)) * pw);
          var uVal = t.unitAccuracyPct !== null ? t.unitAccuracyPct : null;
          var sVal = t.skuAccuracyPct !== null ? t.skuAccuracyPct : null;
          if (uVal !== null) unitPts.push({ x: x, y: pT + ph - (uVal / 100) * ph, v: uVal, tgl: t.tgl });
          if (sVal !== null) skuPts.push({ x: x, y: pT + ph - (sVal / 100) * ph, v: sVal, tgl: t.tgl });
          svgChart += '<text x="' + x + '" y="' + (sh - 12) + '" text-anchor="middle" font-size="10" fill="var(--text-subtle)">' + esc(t.tgl.slice(5)) + '</text>';
        });
        if (skuPts.length > 1) {
          svgChart += '<polyline fill="none" stroke="#b5154f" stroke-width="2.2" points="' + skuPts.map(function (p) { return p.x + ',' + p.y; }).join(' ') + '"/>';
        }
        if (unitPts.length > 1) {
          svgChart += '<polyline fill="none" stroke="#16a34a" stroke-width="2.5" points="' + unitPts.map(function (p) { return p.x + ',' + p.y; }).join(' ') + '"/>';
        }
        skuPts.forEach(function (p) {
          svgChart += '<circle cx="' + p.x + '" cy="' + p.y + '" r="4" fill="#b5154f"><title>' + esc(p.tgl) + ' Akurasi SKU: ' + p.v.toFixed(1) + '%</title></circle>';
        });
        unitPts.forEach(function (p) {
          svgChart += '<circle cx="' + p.x + '" cy="' + p.y + '" r="4.5" fill="#16a34a"><title>' + esc(p.tgl) + ' Akurasi Unit: ' + p.v.toFixed(1) + '%</title></circle>';
        });
        svgChart += '</svg>';
        html += '<div class="chart-box">' + svgChart + '</div>';
      }
      html += '</div>';

      html += '<div class="grid-2">' +
        '<div class="card"><div class="card-header"><h2 class="card-title">Akurasi per Petugas Lapangan</h2></div>' +
        (overview.byPetugas.length === 0
          ? '<p class="muted" style="margin:0">Belum ada hitungan dari petugas lapangan.</p>'
          : '<div class="table-wrap"><table><thead><tr><th>Petugas</th><th class="right">Dihitung</th><th class="right">SKU Tepat</th><th class="right">Akurasi Unit</th></tr></thead><tbody>' +
            overview.byPetugas.map(function (p) {
              return '<tr><td><strong>' + esc(p.petugas) + '</strong></td><td class="right num">' + fmtNum(p.counted) + '</td><td class="right num">' + fmtNum(p.matched) + ' (' + p.skuAccuracyPct.toFixed(1) + '%)</td><td class="right num"><span class="badge ' + (p.unitAccuracyPct >= 98 ? 'badge-ok' : 'badge-warn') + '">' + p.unitAccuracyPct.toFixed(1) + '%</span></td></tr>';
            }).join('') +
            '</tbody></table></div>') +
        '</div>' +

        '<div class="card"><div class="card-header"><h2 class="card-title">SKU Paling Sering Selisih</h2></div>' +
        (overview.topDiffSkus.length === 0
          ? '<p class="muted" style="margin:0">Belum ada SKU dengan selisih.</p>'
          : '<div class="table-wrap"><table><thead><tr><th>SKU</th><th>Nama Produk</th><th class="right">Sesi Selisih</th><th class="right">Selisih Terakhir</th></tr></thead><tbody>' +
            overview.topDiffSkus.slice(0, 15).map(function (sd) {
              return '<tr><td class="mono">' + esc(sd.sku) + '</td><td>' + esc(sd.nama || '-') + '</td><td class="right num">' + fmtNum(sd.diffSessions) + ' / ' + fmtNum(sd.sessions) + '</td><td class="right num">' + (sd.lastDiff > 0 ? '+' : '') + fmtNum(sd.lastDiff) + '</td></tr>';
            }).join('') +
            '</tbody></table></div>') +
        '</div></div>';

      html += '<div class="card"><div class="card-header"><h2 class="card-title">Riwayat Sesi Cycle Count Harian</h2></div>' +
        '<div class="table-wrap"><table><thead><tr><th>Tanggal</th><th>Status</th><th class="right">SKU Dihitung</th><th class="right">Akurasi SKU</th><th class="right">Akurasi Unit</th><th class="right">Net Selisih Hari Ini</th><th class="right">Aksi</th></tr></thead><tbody>' +
        overview.trend.slice().reverse().map(function (t) {
          return '<tr><td class="num"><strong>' + esc(t.tgl) + '</strong></td>' +
            '<td><span class="badge ' + (t.status === 'SELESAI' ? 'badge-ok' : 'badge-info') + '">' + esc(t.status) + '</span></td>' +
            '<td class="right num">' + fmtNum(t.countedItems) + ' / ' + fmtNum(t.totalItems) + '</td>' +
            '<td class="right num">' + (t.skuAccuracyPct !== null ? t.skuAccuracyPct.toFixed(1) + '%' : '-') + '</td>' +
            '<td class="right num">' + (t.unitAccuracyPct !== null ? t.unitAccuracyPct.toFixed(1) + '%' : '-') + '</td>' +
            '<td class="right num">' + (t.netTodayDiff > 0 ? '+' : '') + fmtNum(t.netTodayDiff) + '</td>' +
            '<td class="right" style="white-space:nowrap"><button type="button" class="btn btn-sm" data-cc-open-sess="' + esc(t.id) + '">Buka</button> <button type="button" class="btn btn-sm" data-cc-dl-sess="' + esc(t.id) + '">CSV</button></td></tr>';
        }).join('') +
        '</tbody></table></div></div>';
    }
  } else {
    var isBlind = !!activeSession.blindCount;
    var isClosed = activeSession.status === 'SELESAI';

    html += '<div class="card">' +
      '<div class="toolbar">' +
      '<div class="seg-group" role="tablist">' +
      '<button type="button" class="seg-btn' + (cyclePetugasFilter === 'all' ? ' active' : '') + '" data-cc-pfilter="all">Semua (' + metrics.totalItems + ')</button>' +
      '<button type="button" class="seg-btn' + (cyclePetugasFilter === 'pending' ? ' active' : '') + '" data-cc-pfilter="pending">Belum Dihitung (' + metrics.pendingItems + ')</button>' +
      '<button type="button" class="seg-btn' + (cyclePetugasFilter === 'done' ? ' active' : '') + '" data-cc-pfilter="done">Sudah Dihitung (' + metrics.countedItems + ')</button>' +
      '<button type="button" class="seg-btn' + (cyclePetugasFilter === 'mine' ? ' active' : '') + '" data-cc-pfilter="mine">Tugas Saya</button>' +
      '</div>' +
      '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
      '<button type="button" class="btn btn-sm" id="cc-petugas-csv-btn">Download CSV</button>' +
      '</div></div>' +
      '<div class="scanner-bar" style="margin-bottom:0">' +
      '<div class="scan-row"><input id="cc-scan-inp" type="text" class="input mono" placeholder="Scan barcode / ketik SKU untuk langsung hitung…" autocapitalize="characters" enterkeyhint="search" autocomplete="off" /><button type="button" class="btn btn-primary" id="cc-cam-btn">Kamera HP</button></div>' +
      '<label><input id="cc-scan-inc" type="checkbox"' + (cycleScanAutoInc ? ' checked' : '') + ' /> Tambah +1 fisik otomatis saat scan</label>' +
      '</div>' +
      (isClosed ? '<div class="inline-alert warn">Sesi tanggal ' + esc(activeSession.tgl) + ' sudah ditutup Admin. Minta Admin membuka kembali sesi jika masih ada perubahan hitungan.</div>' : '') +
      '</div>';

    html += locationForm + '<label class="field">Tampilkan lokasi<select class="input" id="cc-field-location"><option value="">Semua lokasi</option>' +
      locations.map(l => '<option value="' + esc(l) + '"' + (l === scopedLocation ? ' selected' : '') + '>' + esc(l) + '</option>').join('') + '</select></label>';
    var userUpper = String(appState.W.user || '').trim().toUpperCase();
    var fieldItems = metrics.rows.filter(function (r) {
      if (scopedLocation && normLoc(r.lok) !== scopedLocation) return false;
      if (cyclePetugasFilter === 'pending' && r.counted) return false;
      if (cyclePetugasFilter === 'done' && !r.counted) return false;
      if (cyclePetugasFilter === 'mine') {
        var ass = String(r.assignedTo || '').trim().toUpperCase();
        var cby = String(r.countedBy || '').trim().toUpperCase();
        if (ass && ass !== 'SEMUA PETUGAS' && ass !== userUpper && cby !== userUpper) return false;
      }
      return true;
    });

    if (fieldItems.length === 0) {
      html += '<div class="empty-state"><h3>' +
        (metrics.totalItems === 0 ? 'Belum Ada Produk yang Ditugaskan' : 'Semua Tugas di Filter Ini Sudah Selesai') +
        '</h3><p>' +
        (metrics.totalItems === 0 ? 'Minta Admin menentukan produk target pada tab Admin → Tentukan Lokasi.' : 'Ganti filter ke "Semua" untuk melihat seluruh daftar produk hari ini.') +
        '</p></div>';
    } else {
      html += '<div class="cc-field-grid">';
      fieldItems.forEach(function (r) {
        var locHints = [r.lok || "Jadwal lama tanpa lokasi"];
        var cardCls = r.counted ? (r.selisihTotal === 0 || isBlind ? ' done' : ' diff') : '';
        var valStr = r.counted ? String(r.stokFisik) : '';
        html += '<div class="cc-count-card' + cardCls + '" id="cc-card-' + esc(r.id) + '" data-cc-card-sku="' + esc(r.sku) + '" data-cc-card-bc="' + esc(r.barcode || '') + '">' +
          '<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px">' +
          '<div><div class="mono muted" style="font-size:12px">SKU ' + esc(r.sku) + (r.barcode ? ' · ' + esc(r.barcode) : '') + '</div>' +
          '<div style="font-size:15px;font-weight:700;margin-top:2px">' + esc(r.nama || '-') + '</div></div>' +
          (r.counted
            ? (isBlind ? '<span class="badge badge-ok">Terhitung</span>' : (r.selisihTotal === 0 ? '<span class="badge badge-ok">Sesuai</span>' : '<span class="badge badge-warn">Selisih ' + (r.selisihTotal > 0 ? '+' : '') + fmtNum(r.selisihTotal) + '</span>'))
            : '<span class="badge badge-neutral">Menunggu</span>') +
          '</div>' +
          '<div class="muted" style="font-size:12px">' +
          'Ditugaskan: <strong>' + esc(r.assignedTo || 'Semua Petugas') + '</strong>' +
          (!isBlind ? ' · Stok WMS: <strong class="num">' + fmtNum(r.stokWms) + ' PCS</strong>' : ' · Mode Hitung Buta') +
          (locHints.length ? '<div style="margin-top:2px">Lokasi Rak: ' + esc(locHints.join(' · ')) + '</div>' : '') +
          '</div>' +
          '<div class="cc-stepper">' +
          '<button type="button" class="cc-step-btn" data-cc-step="-1" data-id="' + esc(r.id) + '"' + (isClosed ? ' disabled' : '') + '>−1</button>' +
          '<input type="text" inputmode="decimal" class="input num cc-fisik-inp" data-id="' + esc(r.id) + '" value="' + esc(valStr) + '" placeholder="Qty fisik…"' + (isClosed ? ' readonly' : '') + ' style="text-align:center;font-weight:700" />' +
          '<button type="button" class="cc-step-btn" data-cc-step="1" data-id="' + esc(r.id) + '"' + (isClosed ? ' disabled' : '') + '>+1</button>' +
          '</div>' +
          '<input type="text" class="input cc-note-inp" data-id="' + esc(r.id) + '" value="' + esc(r.catatan || '') + '" placeholder="Catatan temuan lapangan (opsional)…"' + (isClosed ? ' readonly' : '') + ' />' +
          '<div class="cc-card-foot">' +
          (!isBlind && !isClosed ? '<button type="button" class="btn btn-sm" data-cc-match="' + esc(r.id) + '" data-wms="' + esc(r.stokWms) + '">Sesuai WMS (' + fmtNum(r.stokWms) + ')</button>' : '<span class="muted" style="font-size:12px">' + (r.countedBy ? ('Oleh ' + esc(r.countedBy) + (r.countedAt ? ' · ' + esc(r.countedAt) : '')) : '') + '</span>') +
          '<button type="button" class="btn btn-primary btn-sm" data-cc-save="' + esc(r.id) + '"' + (isClosed ? ' disabled' : '') + '>Simpan Hitungan</button>' +
          '</div>' +
          '</div>';
      });
      html += '</div>';
    }
  }

  root.innerHTML = html;
  wireRoleAndSessionControls();

  function triggerDownloadCsvForSession(sess) {
    if (!sess) return;
    var dNow = curData();
    var fallbackLocal = function () {
      var csv = buildCycleCountCSV(sess, dNow.cycleCounts, whMeta.nama);
      var ok = downloadCSVFile('cycle-count-' + sess.tgl + '.csv', csv);
      if (ok) {
        showToast('File CSV diunduh: cycle-count-' + sess.tgl + '.csv', 'ok');
      } else {
        openTextModal({
          title: 'Salin Laporan CSV Cycle Count (' + sess.tgl + ')',
          desc: 'Browser membatasi unduhan langsung. Salin CSV di bawah ini untuk disimpan sebagai .csv.',
          text: csv,
          actionLabel: 'Salin CSV',
          readonly: true
        });
      }
    };

    fallbackLocal();
  }

  const locationFilter = byId('cc-field-location');
  if (locationFilter) locationFilter.onchange = () => {
    cycleLocationSession = activeSession.id;
    cycleLocation = locationFilter.value;
    renderApp();
  };
  const locationEditor = byId('cc-location-form');
  if (locationEditor) locationEditor.onsubmit = event => {
    event.preventDefault();
    const data = curData();
    const session = filterActiveRecords(data.cycleCounts).find(row => row.id === activeSession.id);
    if (!session || session.status === 'SELESAI') return;
    const fields = locationEditor.elements;
    const lok = normLoc(fields.lok.value);
    if (!lok) return;
    const live = cycleLocationStock(data);
    const barcode = normBarcode(fields.barcode.value);
    let lines = [...live.values()].filter(line => line.lok === lok && line.qty !== 0);
    if (barcode) {
      const product = findMasterByBarcode(filterActiveRecords(data.master), barcode) ||
        [...live.values()].find(line => line.barcode === barcode);
      const sku = normSku(product?.sku || fields.sku.value);
      if (!sku) { showToast('Barcode baru. Isi SKU varian yang ditemukan.', 'warn'); return; }
      const line = { lok, sku, barcode, nama: product?.nama || sku };
      lines = [live.get(cycleLineKey(line)) || {...line, qty: 0}];
    }
    if (!lines.length) { showToast('Rak belum punya stok sistem. Tambahkan barcode barang yang ditemukan.', 'warn'); fields.barcode.focus(); return; }
    session.items ||= [];
    const existing = new Set(filterActiveRecords(session.items).map(cycleLineKey));
    const added = lines.filter(line => !existing.has(cycleLineKey(line)));
    const actor = getCurrentActorName(appState.W.user);
    for (const line of added) {
      session.items.push(stampCreateMetadata({id:uid(), lok, sku:line.sku, barcode:line.barcode, nama:line.nama,
        assignedTo:fields.petugas?.value.trim() || 'Semua Petugas', stokWms:line.qty, stokFisik:null,
        selisihSebelumnya:null, status:'MENUNGGU', countedBy:'', countedAt:'', catatan:''}, {actor}));
    }
    if (added.length) {
      stampUpdateMetadata(session, session, {actor});
      recordAuditEvent(data,{module:'CYCLE_COUNT',action:'UPDATE_SCHEDULE',entityId:session.id,
        entityLabel:lok,summary:'Tambah '+added.length+' baris hitung di '+lok,actor});
      writeWarehouseData(appState.W.cur,data);
    }
    cycleLocation = lok; cycleLocationSession = session.id;
    showToast(added.length ? added.length+' baris ditambahkan di '+lok : 'Lokasi dan varian ini sudah ada di sesi','info');
    renderApp();
  };

  if (cycleRole === 'admin') {
    root.querySelectorAll('[data-cc-atab]').forEach(function (b) {
      b.addEventListener('click', function () {
        cycleAdminTab = b.getAttribute('data-cc-atab');
        renderApp();
      });
    });

    byId('cc-dl-csv-btn').addEventListener('click', function () {
      triggerDownloadCsvForSession(activeSession);
    });
    byId('cc-copy-csv-btn').addEventListener('click', function () {
      var csv = buildCycleCountCSV(activeSession, d.cycleCounts, whMeta.nama);
      openTextModal({
        title: 'Salin CSV Cycle Count (' + activeSession.tgl + ')',
        desc: 'Format CSV persis laporan spreadsheet (' + metrics.rows.length + ' baris produk).',
        text: csv,
        actionLabel: 'Salin CSV',
        readonly: true
      });
    });
    byId('cc-copy-tsv-btn').addEventListener('click', function () {
      openCopyTSV(
        'Salin Laporan Cycle Count (' + activeSession.tgl + ')',
        ['LOKASI','BARCODE','SKU', 'NAMA PRODUK', 'STOK WMS', 'STOK FISIK', 'SELISIH HARI INI', 'SELISIH SEBELUMNYA'],
        metrics.rows.map(function (r) {
          return [
            r.lok || '', r.barcode || '', r.sku,
            r.nama || '',
            r.stokWms,
            r.counted ? r.stokFisik : '',
            r.counted ? r.selisihHariIni : '',
            r.selisihSebelumnya !== null ? r.selisihSebelumnya : ''
          ];
        })
      );
    });

    if (cycleAdminTab === 'pantau') {
      byId('cc-admin-search').addEventListener('input', function (e) {
        cycleAdminSearch = targetEl(e).value;
        renderApp();
        var el = byId('cc-admin-search');
        if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); }
      });

      byId('cc-blind-chk').addEventListener('change', function (e) {
        var dNow = curData();
        var idx = dNow.cycleCounts.findIndex(function (s) { return s.id === activeSession.id; });
        if (idx >= 0) {
          var prevBlind = !!dNow.cycleCounts[idx].blindCount;
          var nextBlind = !!targetEl(e).checked;
          dNow.cycleCounts[idx].blindCount = nextBlind;
          stampUpdateMetadata(dNow.cycleCounts[idx], dNow.cycleCounts[idx]);
          recordAuditEvent(dNow, {
            module: 'CYCLE_COUNT',
            action: 'UPDATE',
            entityId: activeSession.id,
            entityLabel: 'Sesi ' + activeSession.tgl,
            summary: (nextBlind ? 'Mengaktifkan' : 'Menonaktifkan') + ' Mode Hitung Buta Cycle Count ' + activeSession.tgl,
            before: { blindCount: prevBlind },
            after: { blindCount: nextBlind }
          });
          writeWarehouseData(appState.W.cur, dNow);
          showToast(nextBlind ? 'Mode Hitung Buta diaktifkan untuk petugas' : 'Stok WMS ditampilkan ke petugas', 'ok');
        }
      });

      byId('cc-sync-wms-btn').addEventListener('click', function () {
        var dNow = curData();
        var anNow = computeWarehouseAnalysis(dNow);
        const locationBalances = cycleLocationStock(dNow);
        var idx = dNow.cycleCounts.findIndex(function (s) { return s.id === activeSession.id; });
        if (idx < 0) return;
        var updated = 0;
        dNow.cycleCounts[idx].items.forEach(function (it) {
          if (isRecordDeleted(it)) return;
          var ns = normSku(it.sku);
          var liveQty = it.lok ? (locationBalances.get(cycleLineKey(it))?.qty || 0) : (anNow.skuMap[ns]?.qty || 0);
          if (it.stokWms !== liveQty) {
            it.stokWms = liveQty;
            stampUpdateMetadata(it, it);
            updated += 1;
          }
        });
        if (updated > 0) {
          stampUpdateMetadata(dNow.cycleCounts[idx], dNow.cycleCounts[idx]);
          recordAuditEvent(dNow, {
            module: 'CYCLE_COUNT',
            action: 'REFRESH_WMS',
            entityId: activeSession.id,
            entityLabel: 'Sesi ' + activeSession.tgl,
            summary: 'Menyegarkan Stok WMS Cycle Count ' + activeSession.tgl + ' (' + updated + ' SKU diperbarui)',
            before: null,
            after: { updatedSkus: updated }
          });
        }
        writeWarehouseData(appState.W.cur, dNow);
        showToast('Stok WMS disegarkan (' + updated + ' SKU diperbarui)', 'ok');
        renderApp();
      });

      byId('cc-goto-pick-btn').addEventListener('click', function () {
        cycleAdminTab = 'pilih';
        renderApp();
      });

      byId('cc-toggle-status-btn').addEventListener('click', function () {
        var dNow = curData();
        var idx = dNow.cycleCounts.findIndex(function (s) { return s.id === activeSession.id; });
        if (idx < 0) return;
        var prevSt = dNow.cycleCounts[idx].status || 'AKTIF';
        var nextSt = prevSt === 'SELESAI' ? 'AKTIF' : 'SELESAI';
        dNow.cycleCounts[idx].status = nextSt;
        dNow.cycleCounts[idx].closedAt = nextSt === 'SELESAI' ? formatWibDateTime() : '';
        stampUpdateMetadata(dNow.cycleCounts[idx], dNow.cycleCounts[idx]);
        recordAuditEvent(dNow, {
          module: 'CYCLE_COUNT',
          action: nextSt === 'SELESAI' ? 'CLOSE_SESSION' : 'REOPEN_SESSION',
          entityId: activeSession.id,
          entityLabel: 'Sesi ' + activeSession.tgl,
          summary: (nextSt === 'SELESAI' ? 'Menutup' : 'Membuka kembali') + ' sesi Cycle Count ' + activeSession.tgl,
          before: { status: prevSt },
          after: { status: nextSt, closedAt: dNow.cycleCounts[idx].closedAt }
        });
        writeWarehouseData(appState.W.cur, dNow);
        showToast('Status sesi diubah menjadi ' + nextSt, 'ok');
        renderApp();
      });

      byId('cc-apply-opname-btn').addEventListener('click', function () {
        const applied = new Set([...filterActiveRecords(d.masuk), ...filterActiveRecords(d.keluar)]
          .filter(r => r.ket === 'Adjustment DCC ' + activeSession.tgl)
          .map(cycleLineKey));
        var diffItems = metrics.rows.filter(function (r) { return r.counted && r.selisihTotal !== 0 && !applied.has(cycleLineKey(r)); });
        if (diffItems.length === 0) {
          showToast('Tidak ada item terhitung dengan selisih untuk disesuaikan', 'warn');
          return;
        }
        var defaultLoc = (d.lokasi && d.lokasi[0]) ? normLoc(d.lokasi[0]) : 'STAGING';
        confirmDialog(
          'Terapkan Penyesuaian Opname Cycle Count',
          '<p style="margin:0">Akan dibuat <strong>' + diffItems.length + '</strong> transaksi penyesuaian bertanda <strong>OPNAME CYCLE COUNT</strong> pada tanggal ' + esc(activeSession.tgl) + ' untuk menyamakan Stok WMS dengan Stok Fisik. Lanjutkan?</p>',
          function () {
            var dNow = curData();
            var anNow = computeWarehouseAnalysis(dNow);
        const locationBalances = cycleLocationStock(dNow);
            var countAdj = 0;
            var actorName = getCurrentActorName(appState.W.user);
            diffItems.forEach(function (it) {
              var ns = normSku(it.sku);
              var liveQty = it.lok ? (locationBalances.get(cycleLineKey(it))?.qty || 0) : (anNow.skuMap[ns]?.qty || 0);
              var adj = Number(it.stokFisik) - liveQty;
              if (adj === 0) return;
              var firstLocRow = anNow.rows.find(function (r) { return normSku(r.sku) === ns && r.qty !== 0; }) ||
                anNow.rows.find(function (r) { return normSku(r.sku) === ns; });
              var lokTarget = it.lok || (firstLocRow ? firstLocRow.lok : defaultLoc);
              if (adj > 0) {
                var inRow = stampCreateMetadata({
                  id: uid(), tgl: activeSession.tgl, barcode: it.barcode || '', sku: ns, nama: it.nama || '',
                  lok: lokTarget, qty: adj, ket: 'OPNAME CYCLE COUNT', by: actorName, n: 1
                }, { actor: actorName });
                dNow.masuk.push(inRow);
                recordAuditEvent(dNow, {
                  module: 'BARANG_MASUK',
                  action: 'ADJUST_OPNAME',
                  entityId: inRow.id,
                  entityLabel: (it.nama || ns) + ' @ ' + lokTarget,
                  summary: 'Opname Cycle Count (+' + adj + ' PCS) untuk ' + ns,
                  before: { stokWms: liveQty, sku: ns, lok: lokTarget },
                  after: inRow
                });
              } else {
                var outRow = stampCreateMetadata({
                  id: uid(), tgl: activeSession.tgl, barcode: it.barcode || '', sku: ns, nama: it.nama || '',
                  lok: lokTarget, qty: Math.abs(adj), ket: 'OPNAME CYCLE COUNT', by: actorName, n: 1
                }, { actor: actorName });
                dNow.keluar.push(outRow);
                recordAuditEvent(dNow, {
                  module: 'BARANG_KELUAR',
                  action: 'ADJUST_OPNAME',
                  entityId: outRow.id,
                  entityLabel: (it.nama || ns) + ' @ ' + lokTarget,
                  summary: 'Opname Cycle Count (' + adj + ' PCS) untuk ' + ns,
                  before: { stokWms: liveQty, sku: ns, lok: lokTarget },
                  after: outRow
                });
              }
              countAdj += 1;
            });
            if (countAdj > 0) {
              var sTarget = (dNow.cycleCounts || []).find(function (s) { return s.id === activeSession.id; });
              if (sTarget) stampUpdateMetadata(sTarget, sTarget, { actor: actorName });
              recordAuditEvent(dNow, {
                module: 'CYCLE_COUNT',
                action: 'ADJUST_OPNAME',
                entityId: activeSession.id,
                entityLabel: 'Opname Cycle Count ' + activeSession.tgl,
                summary: 'Menerapkan ' + countAdj + ' penyesuaian opname WMS dari sesi Cycle Count ' + activeSession.tgl,
                before: null,
                after: { adjustedCount: countAdj, tgl: activeSession.tgl }
              });
            }
            writeWarehouseData(appState.W.cur, dNow);
            if (countAdj > 0) showToast(countAdj + ' penyesuaian opname WMS diterapkan', 'ok');
            else showToast('Stok WMS saat ini sudah sama dengan stok fisik', 'ok');
            renderApp();
          },
          false
        );
      });

      byId('cc-delete-session-btn').addEventListener('click', function () {
        confirmDialog(
          'Hapus Sesi Cycle Count',
          '<p style="margin:0">Yakin ingin menghapus seluruh jadwal &amp; hasil hitung sesi <strong>' + esc(activeSession.tgl) + '</strong>? Catatan dapat dipulihkan lewat Riwayat Aktivitas.</p>',
          function () {
            var dNow = curData();
            var targetSess = (dNow.cycleCounts || []).find(function (s) { return s.id === activeSession.id; });
            if (targetSess) {
              var beforeSnap = Object.assign({}, targetSess);
              stampSoftDeleteMetadata(targetSess);
              recordAuditEvent(dNow, {
                module: 'CYCLE_COUNT',
                action: 'SOFT_DELETE',
                entityId: targetSess.id,
                entityLabel: 'Sesi ' + targetSess.tgl,
                summary: 'Menghapus sesi Cycle Count ' + targetSess.tgl,
                before: beforeSnap,
                after: targetSess
              });
            }
            writeWarehouseData(appState.W.cur, dNow);
            cycleSelectedSessionId = '';
            showToast('Sesi cycle count dihapus (soft delete)', 'ok');
            renderApp();
          },
          true
        );
      });

      root.querySelectorAll('[data-cc-detail]').forEach(function (b) {
        b.addEventListener('click', function () {
          var itemId = b.getAttribute('data-cc-detail');
          var rowObj = metrics.rows.find(function (r) { return r.id === itemId; });
          if (!rowObj) return;
          openTransactionDetailModal(rowObj, {
            title: 'Detail Cycle Count SKU ' + rowObj.sku,
            moduleLabel: 'CYCLE COUNT HARIAN',
            extraFields: [
              { label: 'Sesi Tanggal', value: String(activeSession.tgl || '-'), mono: true },
              { label: 'Petugas Ditugaskan', value: String(rowObj.assignedTo || 'Semua Petugas') },
              { label: 'Petugas Hitung', value: String(rowObj.countedBy || '-') },
              { label: 'Waktu Hitung (WIB)', value: rowObj.countedAt ? formatLegacyOrWibTimestamp(rowObj.countedAt, activeSession.tgl) : '-', mono: true },
              { label: 'Stok WMS', value: fmtNum(rowObj.stokWms) + ' PCS', mono: true },
              { label: 'Stok Fisik', value: rowObj.counted ? (fmtNum(rowObj.stokFisik) + ' PCS') : '-', mono: true },
              { label: 'Selisih Hari Ini', value: rowObj.counted ? (fmtNum(rowObj.selisihHariIni) + ' PCS') : '-', mono: true }
            ]
          });
        });
      });

      root.querySelectorAll('[data-cc-del]').forEach(function (b) {
        b.addEventListener('click', function () {
          var itemId = b.getAttribute('data-cc-del');
          var dNow = curData();
          var idx = dNow.cycleCounts.findIndex(function (s) { return s.id === activeSession.id; });
          if (idx >= 0) {
            var targetItem = (dNow.cycleCounts[idx].items || []).find(function (it) { return it.id === itemId; });
            if (targetItem) {
              var beforeSnap = Object.assign({}, targetItem);
              stampSoftDeleteMetadata(targetItem);
              stampUpdateMetadata(dNow.cycleCounts[idx], dNow.cycleCounts[idx]);
              recordAuditEvent(dNow, {
                module: 'CYCLE_COUNT',
                action: 'SOFT_DELETE',
                entityId: targetItem.id || targetItem.sku,
                entityLabel: (targetItem.nama || targetItem.sku) + ' (' + activeSession.tgl + ')',
                summary: 'Menghapus SKU ' + targetItem.sku + ' dari jadwal Cycle Count ' + activeSession.tgl,
                before: beforeSnap,
                after: targetItem
              });
            }
            writeWarehouseData(appState.W.cur, dNow);
            showToast('Produk dihapus dari jadwal sesi ini', 'ok');
            renderApp();
          }
        });
      });

      root.querySelectorAll('[data-cc-edit]').forEach(function (b) {
        b.addEventListener('click', function () {
          var itemId = b.getAttribute('data-cc-edit');
          var rowObj = metrics.rows.find(function (r) { return r.id === itemId; });
          if (!rowObj) return;
          openTextModal({
            title: 'Edit Hasil Hitung SKU ' + rowObj.sku,
            desc: 'Ubah nilai baris format: StokFisik | Petugas | Catatan (pisahkan dengan tanda |).',
            text: (rowObj.counted ? rowObj.stokFisik : '') + ' | ' + (rowObj.countedBy || rowObj.assignedTo || appState.W.user) + ' | ' + (rowObj.catatan || ''),
            actionLabel: 'Simpan Perubahan',
            readonly: false,
            onAction: function () {
              var raw = byId('text-modal-area').value;
              var parts = raw.split('|');
              var fisRaw = String(parts[0] || '').trim();
              var petugasNew = String(parts[1] || '').trim();
              var catNew = parts.slice(2).join('|').trim();
              var dNow = curData();
              var sIdx = dNow.cycleCounts.findIndex(function (s) { return s.id === activeSession.id; });
              if (sIdx < 0) return;
              var item = dNow.cycleCounts[sIdx].items.find(function (it) { return it.id === itemId; });
              if (!item) return;
              var beforeSnap = Object.assign({}, item);

              if (fisRaw === '') {
                item.stokFisik = null;
                item.status = 'MENUNGGU';
                item.countedAt = '';
              } else {
                item.stokFisik = parseQty(fisRaw);
                item.status = 'TERVERIFIKASI';
                item.countedBy = petugasNew || getCurrentActorName(appState.W.user);
                item.countedAt = formatWibDateTime();
              }
              if (petugasNew) item.assignedTo = petugasNew;
              item.catatan = catNew;
              stampUpdateMetadata(item, beforeSnap);
              stampUpdateMetadata(dNow.cycleCounts[sIdx], dNow.cycleCounts[sIdx]);
              recordAuditEvent(dNow, {
                module: 'CYCLE_COUNT',
                action: 'UPDATE',
                entityId: item.id || item.sku,
                entityLabel: (item.nama || item.sku) + ' (' + activeSession.tgl + ')',
                summary: 'Mengubah hasil hitung Cycle Count SKU ' + item.sku,
                before: beforeSnap,
                after: item
              });
              writeWarehouseData(appState.W.cur, dNow);
              closeTextModal();
              showToast('Data cycle count SKU ' + item.sku + ' diperbarui', 'ok');
              renderApp();
            }
          });
        });
      });
    } else {
      root.querySelectorAll('[data-cc-open-sess]').forEach(function (b) {
        b.addEventListener('click', function () {
          cycleSelectedSessionId = b.getAttribute('data-cc-open-sess');
          cycleAdminTab = 'pantau';
          renderApp();
        });
      });
      root.querySelectorAll('[data-cc-dl-sess]').forEach(function (b) {
        b.addEventListener('click', function () {
          var sid = b.getAttribute('data-cc-dl-sess');
          var target = sessions.find(function (s) { return s.id === sid; });
          if (target) triggerDownloadCsvForSession(target);
        });
      });
    }
  } else {
    root.querySelectorAll('[data-cc-pfilter]').forEach(function (b) {
      b.addEventListener('click', function () {
        cyclePetugasFilter = b.getAttribute('data-cc-pfilter');
        renderApp();
      });
    });

    var pCsvBtn = byId('cc-petugas-csv-btn');
    if (pCsvBtn) {
      pCsvBtn.addEventListener('click', function () {
        triggerDownloadCsvForSession(activeSession);
      });
    }

    var ccScanInc = byId('cc-scan-inc');
    if (ccScanInc) {
      ccScanInc.addEventListener('change', function (e) {
        cycleScanAutoInc = !!targetEl(e).checked;
      });
    }

    function saveFieldCount(itemId, rawVal, keepScanFocus) {
      if (activeSession.status === 'SELESAI') {
        showToast('Sesi ini sudah ditutup Admin', 'warn');
        return;
      }
      var sVal = String(rawVal == null ? '' : rawVal).trim();
      if (sVal === '') {
        showToast('Masukkan angka Stok Fisik terlebih dahulu', 'warn');
        return;
      }
      var qty = parseQty(sVal);
      if (qty < 0) {
        showToast('Stok fisik tidak boleh bernilai negatif', 'warn');
        return;
      }
      var safeId = CSS.escape(String(itemId || ''));
      var noteEl = root.querySelector('.cc-note-inp[data-id="' + safeId + '"]');
      var noteVal = noteEl ? noteEl.value.trim() : '';

      var dNow = curData();
      var sIdx = dNow.cycleCounts.findIndex(function (s) { return s.id === activeSession.id; });
      if (sIdx < 0) return;
      var item = dNow.cycleCounts[sIdx].items.find(function (it) { return it.id === itemId && !isRecordDeleted(it); });
      if (!item) return;
      var beforeSnap = Object.assign({}, item);
      var actorName = getCurrentActorName(appState.W.user);
      item.stokFisik = qty;
      item.status = 'TERHITUNG';
      item.countedBy = actorName;
      item.countedAt = formatWibDateTime();
      item.catatan = noteVal;
      stampUpdateMetadata(item, beforeSnap, { actor: actorName });
      stampUpdateMetadata(dNow.cycleCounts[sIdx], dNow.cycleCounts[sIdx], { actor: actorName });
      recordAuditEvent(dNow, {
        module: 'CYCLE_COUNT',
        action: 'COUNT',
        entityId: item.id || item.sku,
        entityLabel: (item.nama || item.sku) + ' (' + activeSession.tgl + ')',
        summary: 'Hitung fisik Cycle Count SKU ' + item.sku + ' = ' + qty + ' PCS (WMS: ' + item.stokWms + ')',
        before: beforeSnap,
        after: item
      });
      writeWarehouseData(appState.W.cur, dNow);
      playBeep(true);
      showToast('Tersimpan: ' + (item.nama || item.sku) + ' = ' + fmtNum(qty) + ' PCS', 'ok');
      renderApp();
      if (keepScanFocus) {
        var reScan = byId('cc-scan-inp');
        if (reScan) reScan.focus();
      }
    }

    root.querySelectorAll('[data-cc-step]').forEach(function (b) {
      b.addEventListener('click', function () {
        var id = b.getAttribute('data-id');
        var delta = Number(b.getAttribute('data-cc-step'));
        var inp = root.querySelector('.cc-fisik-inp[data-id="' + CSS.escape(String(id || '')) + '"]');
        if (!inp) return;
        var cur = inp.value.trim() === '' ? 0 : parseQty(inp.value);
        inp.value = Math.max(0, cur + delta);
      });
    });

    root.querySelectorAll('[data-cc-match]').forEach(function (b) {
      b.addEventListener('click', function () {
        var id = b.getAttribute('data-cc-match');
        var wms = b.getAttribute('data-wms');
        saveFieldCount(id, wms, false);
      });
    });

    root.querySelectorAll('[data-cc-save]').forEach(function (b) {
      b.addEventListener('click', function () {
        var id = b.getAttribute('data-cc-save');
        var inp = root.querySelector('.cc-fisik-inp[data-id="' + CSS.escape(String(id || '')) + '"]');
        saveFieldCount(id, inp ? inp.value : '', false);
      });
    });

    root.querySelectorAll('.cc-fisik-inp').forEach(function (inp) {
      inp.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') {
          e.preventDefault();
          saveFieldCount(inp.getAttribute('data-id'), inp.value, false);
        }
      });
    });

    function handleCycleScan(rawCode) {
      var bc = normBarcode(rawCode);
      if (!bc) return;
      var mf = findMasterByBarcode(activeMaster, bc) || findMasterBySku(activeMaster, bc);
      var skuTarget = mf ? normSku(mf.sku) : normSku(bc);
      var cards = qsa<HTMLElement>(root, '[data-cc-card-sku]');
      const exact = cards.filter(el => normBarcode(el.getAttribute('data-cc-card-bc')) === bc);
      const matches = exact.length ? exact : cards.filter(el => normSku(el.getAttribute('data-cc-card-sku')) === skuTarget);
      if (matches.length > 1) { showToast('Pilih lokasi atau kartu varian yang sesuai sebelum menghitung.', 'warn'); return; }
      var targetCard = matches[0];
      if (!targetCard) {
        playBeep(false);
        showToast('Produk tidak ada di jadwal Cycle Count yang tampil saat ini', 'warn');
        return;
      }
      playBeep(true);
      targetCard.scrollIntoView({ block: 'center', behavior: 'smooth' });
      targetCard.classList.add('tr-highlight');
      setTimeout(function () { targetCard!.classList.remove('tr-highlight'); }, 1200);
      var inp = targetCard.querySelector('.cc-fisik-inp') as HTMLInputElement | null;
      if (inp) {
        if (cycleScanAutoInc && activeSession.status !== 'SELESAI') {
          var nextVal = (inp.value.trim() === '' ? 0 : parseQty(inp.value)) + 1;
          inp.value = String(nextVal);
          saveFieldCount(inp.getAttribute('data-id'), nextVal, true);
        } else {
          inp.focus();
          inp.select();
        }
      }
    }

    var ccScanInp = byId('cc-scan-inp');
    if (ccScanInp) {
      ccScanInp.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') {
          e.preventDefault();
          handleCycleScan(ccScanInp.value);
          if (cycleScanAutoInc) {
            var freshInp = byId('cc-scan-inp');
            if (freshInp) { freshInp.value = ''; freshInp.focus(); }
          } else {
            ccScanInp.select();
          }
        }
      });
    }
    var ccCamBtn = byId('cc-cam-btn');
    if (ccCamBtn) {
      ccCamBtn.addEventListener('click', function () {
        openCameraScanner(function (code) {
          if (ccScanInp) ccScanInp.value = code;
          handleCycleScan(code);
        });
      });
    }
  }
}

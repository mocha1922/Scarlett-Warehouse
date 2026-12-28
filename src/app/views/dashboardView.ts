import { bindOccupancy } from './occupancy.ts';
import './dashboardView.css';
import {
  filterActiveRecords,
  getRecordCreator,
  getRecordTxTimestamp,
  parseWibDateTimeToMs,
} from '../core/auditTimestamp.ts';
import { getMasukInboundMatch, isMasukAncanthoDone } from '../core/cycleCountEngine.ts';
import {
  buildMovementChartSvg,
  buildStockHealthDonutSvg,
  computeMovementSeries,
  computeStockHealthBreakdown,
  type MovementWindowDays,
} from '../core/dashboardCharts.ts';
import { buildSampleData, isLocalDevEnvironment } from '../core/seedData.ts';
import { computeWarehouseAnalysis, findMasterByBarcode, findMasterBySku } from '../core/stockEngine.ts';
import { normalizeSuratJalanRecord } from '../core/suratJalan.ts';
import { curData, getWhMeta, whPrefix, writeWarehouseData } from '../core/warehouseRegistry.ts';
import { openCameraScanner, playBeep } from '../services/scannerService.ts';
import { buildDailyWhatsappReport, openWhatsappSlipModal } from '../services/transactionService.ts';
import { exportAllDatabaseExcel, exportUnifiedReportExcel } from '../services/xlsxService.ts';
import { appState, renderApp, safeGet } from '../state/store.ts';
import { iconSvg, openSkuDetailModal, pageHeaderHtml, showToast } from '../ui/feedback.ts';
import { getEffectiveRole } from '../ui/rbac.ts';
import { esc, fmtNum, getPeriodLabel, matchesDatePeriod, normBarcode, normSku, todayISO } from '../utils/format.ts';
import { byId, debounceFn, targetEl } from '../utils/dom.ts';
import { getAdminInboundMatches } from './inboundView.ts';

let dashChartWindow: MovementWindowDays = 14;

// === HALAMAN 1: DASHBOARD OPERASIONAL ===
export function renderDashboard(root, d, an) {
  var activeMaster = filterActiveRecords(d.master);
  var activeMasuk = filterActiveRecords(d.masuk);
  var activeKeluar = filterActiveRecords(d.keluar);
  var activePindah = filterActiveRecords(d.pindah);
  var hasData =
    activeMaster.length > 0 ||
    d.lokasi.length > 0 ||
    filterActiveRecords(d.opening).length > 0 ||
    filterActiveRecords(d.allstock).length > 0 ||
    activeMasuk.length > 0 ||
    activeKeluar.length > 0 ||
    activePindah.length > 0;

  var html = pageHeaderHtml(
    'Dashboard — ' + getWhMeta(appState.W.cur).nama,
    '',
    hasData
      ? '<div class="dashboard-report-actions">' +
          '<button type="button" class="btn btn-primary btn-sm" id="dash-export-xlsx-btn">' +
          iconSvg('download') +
          '<span>Download Excel Laporan</span></button>' +
          '<button type="button" class="btn btn-sm" id="dash-export-all-btn">' +
          iconSvg('download') +
          '<span>Database Lengkap</span></button>' +
          '<button type="button" class="btn btn-wa btn-sm" id="dash-wa-btn">' +
          iconSvg('whatsapp') +
          '<span>Laporan Harian WA</span></button>' +
          '</div>'
      : ''
  );

  var dashboardRole = getEffectiveRole();
  var st = an.stats;

  if (!hasData) {
    var canSeedDev = isLocalDevEnvironment();
    html +=
      '<div class="empty-state">' +
      '<h3>Gudang Ini Belum Memiliki Data</h3>' +
      '<p>Mulai dengan mengimpor file spreadsheet .xlsx dari Google Sheets Anda' +
      (canSeedDev
        ? ', atau muat data contoh (mode development) untuk pengujian lokal.'
        : ' atau catat transaksi Barang Masuk dan Master Barang.') +
      '</p>' +
      '<div class="empty-actions">' +
      (canSeedDev ? '<button type="button" class="btn btn-primary" id="btn-empty-sample">Muat Data Contoh (Dev)</button>' : '') +
      (dashboardRole === 'super_admin'
        ? '<button type="button" class="btn' + (canSeedDev ? '' : ' btn-primary') + '" id="btn-empty-import">Buka Master &amp; Impor</button>'
        : '') +
      '</div></div>';
    root.innerHTML = html;
    var sampleBtn = byId('btn-empty-sample');
    if (sampleBtn && canSeedDev) {
      sampleBtn.addEventListener('click', function () {
        writeWarehouseData(appState.W.cur, buildSampleData());
        showToast('Data contoh berhasil dimuat ke ' + getWhMeta(appState.W.cur).nama, 'ok');
        renderApp();
      });
    }
    var emptyImpBtn = byId('btn-empty-import');
    if (emptyImpBtn) {
      emptyImpBtn.addEventListener('click', function () {
        appState.currentTab = 'master';
        renderApp();
      });
    }
    return;
  }

  let occupancy = '';
  if (dashboardRole === 'admin' || dashboardRole === 'super_admin') {
    var total = st.totalLokasi;
    var filled = st.lokasiMasterTerisi;
    var empty = total - filled;
    var percent = total ? (filled / total) * 100 : 0;
    occupancy =
      '<section class="card dashboard-occupancy" aria-labelledby="dash-occupancy-title">' +
      '<div class="card-header"><h2 class="card-title" id="dash-occupancy-title">Kapasitas Lokasi</h2>' +
      (total ? '<span class="badge badge-neutral">' + fmtNum(Number(percent.toFixed(1))) + '% terisi</span>' : '') +
      '</div>' +
      '<div class="occupancy-counts">' +
      '<button type="button" data-capacity="filled" aria-expanded="false" aria-controls="capacity-list"><span class="muted">Terisi</span><strong class="num" id="dash-occupancy-filled">' +
      fmtNum(filled) +
      '</strong></button>' +
      '<button type="button" data-capacity="empty" aria-expanded="false" aria-controls="capacity-list"><span class="muted">Kosong</span><strong class="num" id="dash-occupancy-empty">' +
      fmtNum(empty) +
      '</strong></button>' +
      '<button type="button" data-capacity="total" aria-expanded="false" aria-controls="capacity-list"><span class="muted">Total</span><strong class="num" id="dash-occupancy-total">' +
      fmtNum(total) +
      '</strong></button>' +
      '</div>' +
      (total
        ? '<progress class="occupancy-progress" aria-label="Proporsi lokasi terisi" value="' + filled + '" max="' + total + '"></progress>'
        : '<p class="muted" style="margin:10px 0 0">Master Lokasi belum diisi.</p>') +
      '</section>';
  }

  const todayWib = new Intl.DateTimeFormat('id-ID', {
    timeZone: 'Asia/Jakarta',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(new Date());

  const metrics = [
    { icon: 'masuk', label: 'Barang Masuk', value: st.masukToday, unit: 'PCS', tab: 'masuk', detail: 'Transaksi hari ini' },
    { icon: 'keluar', label: 'Barang Keluar', value: st.keluarToday, unit: 'PCS', tab: 'keluar', detail: 'Transaksi hari ini' },
    { icon: 'pindah', label: 'Perpindahan', value: st.pindahTodayCount, unit: 'mutasi', tab: 'pindah', detail: fmtNum(st.pindahTodayQty) + ' PCS dipindah hari ini' },
    { icon: 'stok', label: 'Total Stok Bagus', value: st.totalPcs, unit: 'PCS', tab: 'stok', detail: fmtNum(st.skuAktif) + ' SKU aktif' },
  ];

  // 1. Operational KPI Overview (4 Clean Cards — directly clickable, no redundant shortcut bar)
  html +=
    '<div class="dashboard-workspace">' +
    '<section class="dashboard-overview" aria-labelledby="dashboard-overview-title">' +
    '<div class="dashboard-section-heading">' +
    '<div><h2 id="dashboard-overview-title">Ringkasan Operasional</h2>' +
    '<time datetime="' + esc(todayISO()) + '">' + esc(todayWib) + ' · WIB</time></div>' +
    '<span class="badge badge-neutral">Mode ' + (d.mode === 'all' ? 'All Stock' : 'Mutasi') + (d.cutoff ? ' · Cutoff ' + esc(d.cutoff) : '') + '</span>' +
    '</div>' +
    '<div class="dashboard-metrics">' +
    metrics
      .map(
        (metric) =>
          '<button type="button" class="dashboard-metric" data-jump="' +
          metric.tab +
          '">' +
          '<span class="dashboard-metric-label">' +
          iconSvg(metric.icon) +
          '<span>' +
          esc(metric.label) +
          '</span></span>' +
          '<strong>' +
          fmtNum(metric.value) +
          ' <small>' +
          esc(metric.unit) +
          '</small></strong>' +
          '<span class="dashboard-metric-detail">' +
          esc(metric.detail) +
          '</span></button>'
      )
      .join('') +
    '</div></section>';

  // 2. Real-Data Visualizations (Zero Extra API Calls — derived directly from active warehouse data)
  const movementSeries = computeMovementSeries(activeMasuk, activeKeluar, dashChartWindow, d.cutoff || '');
  const stockHealth = computeStockHealthBreakdown(an.rows || [], Number(d.min || 0));

  html +=
    '<div class="viz-grid">' +
    '<section class="card viz-card" aria-labelledby="dash-viz-move-title">' +
    '<div class="viz-head">' +
    '<div><h2 class="card-title" id="dash-viz-move-title">Pergerakan Stok (Masuk vs Keluar)</h2>' +
    '<p class="viz-sub" id="dash-viz-hover">Arahkan kursor atau sentuh grafik untuk detail harian (PCS).</p></div>' +
    '<div class="seg-group" role="tablist" aria-label="Rentang grafik pergerakan">' +
    ([7, 14, 30] as MovementWindowDays[])
      .map(
        (win) =>
          '<button type="button" class="seg-btn' +
          (dashChartWindow === win ? ' active' : '') +
          '" data-dash-window="' +
          win +
          '">' +
          win +
          ' Hr</button>'
      )
      .join('') +
    '</div></div>' +
    '<div class="viz-legend">' +
    '<span class="viz-legend-item"><span class="viz-swatch" style="background:var(--ok)"></span>Masuk (' +
    fmtNum(movementSeries.totalMasuk) +
    ' PCS)</span>' +
    '<span class="viz-legend-item"><span class="viz-swatch" style="background:var(--accent)"></span>Keluar (' +
    fmtNum(movementSeries.totalKeluar) +
    ' PCS)</span>' +
    '</div>' +
    '<div class="viz-svg-wrap" id="dash-move-chart">' +
    buildMovementChartSvg(movementSeries) +
    '</div>' +
    '<div class="viz-summary-strip">' +
    '<span>Hari Aktif: <strong>' +
    fmtNum(movementSeries.activeDays) +
    '/' +
    movementSeries.windowDays +
    '</strong></span>' +
    '<span>Selisih Bersih: <strong class="' +
    (movementSeries.net >= 0 ? 'dash-net-pos' : 'dash-net-neg') +
    '">' +
    (movementSeries.net > 0 ? '+' : '') +
    fmtNum(movementSeries.net) +
    ' PCS</strong></span>' +
    '</div></section>' +
    '<section class="card viz-card" aria-labelledby="dash-viz-health-title">' +
    '<div class="viz-head">' +
    '<div><h2 class="card-title" id="dash-viz-health-title">Kesehatan Stok Rak</h2>' +
    '<p class="viz-sub">Distribusi status ' +
    fmtNum(stockHealth.total) +
    ' baris stok berdasarkan ambang minimum ' +
    fmtNum(d.min) +
    ' PCS.</p></div>' +
    '<button type="button" class="btn btn-sm" data-jump="stok">Lihat Stok</button>' +
    '</div>' +
    buildStockHealthDonutSvg(stockHealth) +
    '</section></div>';

  // 3. Operational Alerts & Warehouse Capacity
  const queue = [
    { label: 'Barang masuk menunggu Ancantho', count: st.masukPending, detail: fmtNum(st.inboundMismatch) + ' baris selisih', tab: 'inbound', sev: 'warn' },
    { label: 'Barang keluar menunggu transfer', count: st.keluarPending, detail: 'Antrean Barang Keluar', tab: 'keluar', sev: 'warn' },
    { label: 'Stok menipis', count: st.lowCount, detail: '≤ ' + fmtNum(d.min) + ' PCS per baris', tab: 'stok', sev: 'warn' },
    { label: 'Stok minus', count: st.minusCount, detail: 'Saldo di bawah 0 PCS', tab: 'stok', sev: 'err' },
  ];

  html +=
    '<div class="dashboard-priority-grid">' +
    '<section class="card dashboard-priorities" aria-labelledby="dashboard-priority-title">' +
    '<div class="card-header"><h2 class="card-title" id="dashboard-priority-title">Perlu Ditindaklanjuti</h2>' +
    '<span class="badge ' +
    (st.minusCount > 0 ? 'badge-err' : st.masukPending + st.keluarPending + st.lowCount > 0 ? 'badge-warn' : 'badge-ok') +
    '">' +
    (st.masukPending + st.keluarPending + st.lowCount + st.minusCount > 0
      ? fmtNum(st.masukPending + st.keluarPending + st.lowCount + st.minusCount) + ' item'
      : 'Semua Terkendali') +
    '</span></div>' +
    '<div class="dashboard-queue">' +
    queue
      .map((item, index) => {
        const cls = item.count > 0 ? (item.sev === 'err' ? ' has-err' : ' has-queue') : '';
        return (
          '<button type="button" class="dashboard-queue-item' +
          cls +
          '"' +
          (index === 1 ? ' id="dash-keluar-priority-btn"' : ' data-jump="' + item.tab + '"') +
          '>' +
          '<span><strong>' +
          esc(item.label) +
          '</strong><small>' +
          esc(item.detail) +
          '</small></span>' +
          '<span class="dashboard-queue-count">' +
          fmtNum(item.count) +
          '</span></button>'
        );
      })
      .join('') +
    '</div></section>' +
    occupancy +
    '</div>';

  if (occupancy) html += '<section class="card" id="capacity-list" hidden aria-label="Daftar lokasi"></section>';

  html +=
    '<nav class="dashboard-shortcuts" aria-label="Akses cepat gudang">' +
    '<button type="button" class="btn btn-primary btn-sm" data-jump="masuk">' +
    iconSvg('masuk') +
    '<span>Catat Masuk</span></button>' +
    '<button type="button" class="btn btn-sm" data-jump="keluar">' +
    iconSvg('keluar') +
    '<span>Catat Keluar</span></button>' +
    '<button type="button" class="btn btn-sm" data-jump="pindah">' +
    iconSvg('pindah') +
    '<span>Pindah Barang</span></button>' +
    '<button type="button" class="btn btn-sm" data-jump="stok">' +
    iconSvg('stok') +
    '<span>Stok Aktif</span></button>' +
    '</nav>';

  // 4. Conditional FEFO Expire Alert Banner (only shown when attention is required)
  var expMonths = Number(d.expMonths || 7);
  if (an.expAlerts.length > 0) {
    var topAlerts = an.expAlerts
      .slice(0, 3)
      .map(function (b) {
        return '<strong>' + esc(b.nama || b.sku) + '</strong> (' + esc(b.lok || '-') + ', Exp ' + esc(b.exp) + ' · ' + esc(b.expInfo.label) + ')';
      })
      .join(' · ');
    html +=
      '<div class="exp-banner' +
      (st.expiredCount > 0 ? ' critical' : '') +
      '">' +
      '<div class="exp-banner-body">' +
      '<div class="exp-banner-title">' +
      iconSvg('expire') +
      '<span>' +
      (st.expiredCount > 0
        ? 'Perhatian FEFO: Ada Barang Expired / Mendekati Expire (&lt; ' + expMonths + ' Bulan)'
        : 'Pengingat FEFO: Barang Mendekati Expire &lt; ' + expMonths + ' Bulan') +
      '</span></div>' +
      '<div class="exp-banner-desc"><strong>' +
      fmtNum(st.expAlertCount) +
      '</strong> batch (' +
      fmtNum(st.expAlertPcs) +
      ' PCS): ' +
      topAlerts +
      (an.expAlerts.length > 3 ? ' +' + (an.expAlerts.length - 3) + ' lainnya' : '') +
      '</div></div>' +
      '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
      '<button type="button" class="btn btn-primary btn-sm" data-jump="keluar">Keluarkan FEFO</button>' +
      (dashboardRole === 'super_admin' ? '<button type="button" class="btn btn-sm" data-jump="expire">Monitor Expire</button>' : '') +
      '</div></div>';
  }

  // 5. Quick Barcode Lookup
  html +=
    '<section class="card" aria-labelledby="dash-scan-title">' +
    '<div class="card-header"><h2 class="card-title" id="dash-scan-title">Cek Barcode Cepat (PDA / Kamera HP)</h2></div>' +
    '<div class="scan-row">' +
    '<input id="dash-scan-inp" type="text" class="input mono" placeholder="Scan barcode atau ketik SKU lalu tekan Enter…" autocapitalize="characters" enterkeyhint="search" autocomplete="off" />' +
    '<button type="button" class="btn btn-primary" id="dash-scan-cam">Kamera HP</button>' +
    '</div>' +
    '<div id="dash-scan-res"></div>' +
    '</section>';

  // 6. Compact Recent Activity (2-Column: Pending Inbound & Recent Outbound/Transfers)
  var sortNewestWib = function (a: any, b: any) {
    var diff = parseWibDateTimeToMs(b.tx_at || b.created_at || b.tgl) - parseWibDateTimeToMs(a.tx_at || a.created_at || a.tgl);
    if (diff !== 0) return diff;
    return String(b.tgl || '').localeCompare(String(a.tgl || ''));
  };
  var pendingInboundList = activeMasuk.filter(function (r) { return !isMasukAncanthoDone(r); }).slice().sort(sortNewestWib);
  var pendingKeluarList = activeKeluar.filter(function (r) { return !isMasukAncanthoDone(r); }).slice().sort(sortNewestWib);
  var recentPindahList = activePindah.slice().sort(sortNewestWib);

  html += '<div class="grid-2">';

  html +=
    '<section class="card"><div class="card-header"><h2 class="card-title">Antrean Inbound (Matching Ancantho)</h2>' +
    '<button type="button" class="btn btn-primary btn-sm" data-jump="inbound">Kelola (' + pendingInboundList.length + ')</button></div>';
  if (pendingInboundList.length === 0) {
    html += '<p class="muted" style="margin:0">Semua input barang masuk Stockkeeper sudah selesai dicocokkan &amp; diinput ke Ancantho.</p>';
  } else {
    html += '<div class="table-wrap"><table><thead><tr><th>Lokasi</th><th>Produk</th><th class="right">SK</th><th class="right">Inbound</th><th>Status</th></tr></thead><tbody>';
    pendingInboundList.slice(0, 8).forEach(function (r) {
      var im = getMasukInboundMatch(r);
      html +=
        '<tr>' +
        '<td><span class="masuk-loc-pill">' + esc(r.lok || '-') + '</span></td>' +
        '<td><strong>' + esc(r.nama || r.sku) + '</strong><div class="muted" style="font-size:11.5px">' + esc(getRecordCreator(r)) + ' · ' + esc(getRecordTxTimestamp(r)) + '</div></td>' +
        '<td class="right num">+' + fmtNum(r.qty) + '</td>' +
        '<td class="right num">' + (im.hasInbound ? fmtNum(im.inboundQty) : '<span class="muted">-</span>') + '</td>' +
        '<td><span class="badge ' + im.cls + '">' + esc(im.label) + '</span></td>' +
        '</tr>';
    });
    html += '</tbody></table></div>';
  }
  html += '</section>';

  html +=
    '<section class="card"><div class="card-header"><h2 class="card-title">Keluar Menunggu &amp; Perpindahan Terbaru</h2>' +
    '<div style="display:flex;gap:6px"><button type="button" class="btn btn-sm" id="dash-keluar-admin-btn">Keluar (' + pendingKeluarList.length + ')</button>' +
    '<button type="button" class="btn btn-sm" data-jump="pindah">Pindah</button></div></div>';
  if (pendingKeluarList.length === 0 && recentPindahList.length === 0) {
    html += '<p class="muted" style="margin:0">Tidak ada antrean keluar menunggu maupun perpindahan terbaru.</p>';
  } else {
    html += '<div class="table-wrap"><table><thead><tr><th>Alur</th><th>Lokasi / Rute</th><th>Produk</th><th class="right">Qty</th><th>Petugas &amp; Waktu (WIB)</th></tr></thead><tbody>';
    pendingKeluarList.slice(0, 5).forEach(function (r) {
      html +=
        '<tr>' +
        '<td><span class="badge badge-warn">Keluar</span></td>' +
        '<td><span class="masuk-loc-pill">' + esc(r.lok || '-') + '</span></td>' +
        '<td>' + esc(r.nama || r.sku) + '</td>' +
        '<td class="right num">-' + fmtNum(r.qty) + '</td>' +
        '<td><div>' + esc(getRecordCreator(r)) + '</div><div class="muted" style="font-size:11px">' + esc(getRecordTxTimestamp(r)) + '</div></td>' +
        '</tr>';
    });
    recentPindahList.slice(0, 5).forEach(function (r) {
      html +=
        '<tr>' +
        '<td><span class="badge badge-info">Pindah</span></td>' +
        '<td>' + esc(r.dari) + ' → ' + esc(r.ke) + '</td>' +
        '<td>' + esc(r.nama || r.sku) + '</td>' +
        '<td class="right num">' + fmtNum(r.qty) + '</td>' +
        '<td><div>' + esc(getRecordCreator(r)) + '</div><div class="muted" style="font-size:11px">' + esc(getRecordTxTimestamp(r)) + '</div></td>' +
        '</tr>';
    });
    html += '</tbody></table></div>';
  }
  html += '</section></div>';

  // 7. Dynamic Filterable Report (Inbound, Outbound, Surat Jalan) + Single Primary Excel Export
  var rf = appState.reportFilter || (appState.reportFilter = { category: 'all', period: 'all', from: '', to: '', status: 'all', q: '' });
  var whName = getWhMeta(appState.W.cur).nama;
  let registerAll: ReturnType<typeof filterActiveRecords> | undefined;
  const getRegister = () => (registerAll ??= filterActiveRecords(safeGet(whPrefix(appState.W.cur) + 'inboundRegister', [])));
  var allMasukRev = activeMasuk.slice().reverse();
  var allKeluarRev = activeKeluar.slice().reverse();
  let matchInbound: ReturnType<typeof getAdminInboundMatches> | undefined;
  function adminMatchFn(row) {
    matchInbound ??= getAdminInboundMatches(allMasukRev, getRegister());
    return matchInbound(row);
  }

  function computeReportFiltered() {
    var qRep = String(rf.q || '').trim().toUpperCase();
    var matchSearch = function (fields: any[]) {
      if (!qRep) return true;
      return fields.join(' ').toUpperCase().indexOf(qRep) >= 0;
    };
    var matchStatus = function (row: any) {
      var done = isMasukAncanthoDone(row);
      if (rf.status === 'pending') return !done;
      if (rf.status === 'done') return done;
      return true;
    };

    const showInbound = rf.category === 'all' || rf.category === 'inbound';
    const showOutbound = rf.category === 'all' || rf.category === 'outbound';
    const showDeliveryNotes = rf.category === 'surat_jalan';

    var inboundRows = (showInbound ? allMasukRev : []).filter(function (r) {
      if (!matchesDatePeriod(r.tgl, rf.period, rf.from, rf.to)) return false;
      if (!matchStatus(r)) return false;
      return matchSearch([r.tgl, r.barcode, r.sku, r.nama, r.lok, r.by, r.ancanthoBy, r.ket, r.ancanthoKet]);
    });

    var outboundRows = (showOutbound ? allKeluarRev : []).filter(function (r) {
      if (!matchesDatePeriod(r.tgl, rf.period, rf.from, rf.to)) return false;
      if (!matchStatus(r)) return false;
      return matchSearch([r.tgl, r.barcode, r.sku, r.nama, r.lok, r.by, r.ancanthoBy, r.ket, r.ancanthoKet]);
    });

    var suratJalanQueueRows = (showDeliveryNotes ? allMasukRev : []).filter(function (r) {
      if (!matchesDatePeriod(r.tgl, rf.period, rf.from, rf.to)) return false;
      if (!matchStatus(r)) return false;
      if (!qRep) return true;
      var im = adminMatchFn(r);
      return matchSearch([
        r.tgl,
        im.supplier || r.supplier,
        im.driver_name || r.driver_name || r.driver,
        im.vehicle_plate_number || r.vehicle_plate_number || r.noPlat,
        im.noDoc || r.noDoc,
        im.po_delivery_number || r.po_delivery_number,
        r.barcode,
        r.sku,
        r.nama,
        r.lok,
        r.by,
        r.ancanthoBy,
        r.ancanthoKet,
      ]);
    });

    var suratJalanRegisterRows = (showDeliveryNotes ? getRegister().slice().reverse() : [])
      .map(normalizeSuratJalanRecord)
      .filter(function (ib) {
        if (!matchesDatePeriod(ib.tgl, rf.period, rf.from, rf.to)) return false;
        return matchSearch([
          ib.tgl,
          ib.supplier,
          ib.noDoc,
          ib.po_delivery_number,
          ib.vehicle_plate_number,
          ib.driver_name,
          ib.barcode,
          ib.sku,
          ib.nama,
        ]);
      });

    var previewRows: any[] = [];
    if (rf.category === 'all' || rf.category === 'inbound') {
      inboundRows.forEach(function (r) {
        var done = isMasukAncanthoDone(r);
        previewRows.push({
          tgl: r.tgl || '-',
          txAt: getRecordTxTimestamp(r),
          sortMs: parseWibDateTimeToMs(r.tx_at || r.created_at || r.tgl),
          kat: 'Inbound',
          katCls: 'badge-ok',
          code: r.barcode || r.sku || '-',
          sku: r.sku || '',
          nama: r.nama || r.sku || '-',
          lok: r.lok || '-',
          qty: '+' + fmtNum(r.qty),
          rawQty: Number(r.qty || 0),
          status: done ? 'Done' : 'Menunggu Admin',
          stCls: done ? 'badge-ok' : 'badge-warn',
          pic: getRecordCreator(r),
          ket: r.ket || r.ancanthoKet || '',
        });
      });
    }
    if (rf.category === 'all' || rf.category === 'outbound') {
      outboundRows.forEach(function (r) {
        var done = isMasukAncanthoDone(r);
        previewRows.push({
          tgl: r.tgl || '-',
          txAt: getRecordTxTimestamp(r),
          sortMs: parseWibDateTimeToMs(r.tx_at || r.created_at || r.tgl),
          kat: 'Outbound',
          katCls: 'badge-warn',
          code: r.barcode || r.sku || '-',
          sku: r.sku || '',
          nama: r.nama || r.sku || '-',
          lok: r.lok || '-',
          qty: '-' + fmtNum(r.qty),
          rawQty: Number(r.qty || 0),
          status: done ? 'Done Transfer' : 'Menunggu Admin',
          stCls: done ? 'badge-ok' : 'badge-warn',
          pic: getRecordCreator(r),
          ket: r.ket || r.ancanthoKet || '',
        });
      });
    }
    if (rf.category === 'surat_jalan') {
      suratJalanQueueRows.forEach(function (r) {
        var done = isMasukAncanthoDone(r);
        var im = adminMatchFn(r);
        var docNum = im.po_delivery_number || im.noDoc || '';
        var docRefs = docNum
          ? 'PO/SJ ' + docNum + (im.po_delivery_number && im.noDoc && im.noDoc !== im.po_delivery_number ? ' · Doc ' + im.noDoc : '')
          : '';
        var transportInfo = [im.supplier || r.supplier || '', im.vehicle_plate_number || '', im.driver_name || '']
          .filter(Boolean)
          .join(' · ');
        previewRows.push({
          tgl: r.tgl || '-',
          txAt: getRecordTxTimestamp(r),
          sortMs: parseWibDateTimeToMs(r.tx_at || r.created_at || r.tgl),
          kat: 'Surat Jalan',
          katCls: 'badge-info',
          code: r.barcode || r.sku || '-',
          sku: r.sku || '',
          nama: r.nama || r.sku || '-',
          lok: (docRefs ? docRefs + ' · ' : '') + (r.lok || '-'),
          qty: fmtNum(r.qty),
          rawQty: Number(r.qty || 0),
          status: im.label + (done ? ' · Done' : ''),
          stCls: done ? 'badge-ok' : im.cls,
          pic: getRecordCreator(r),
          ket: transportInfo || r.ancanthoKet || '',
        });
      });
    }

    previewRows.sort(function (a, b) {
      if (b.sortMs !== a.sortMs) return b.sortMs - a.sortMs;
      return String(b.tgl || '').localeCompare(String(a.tgl || ''));
    });

    return {
      inboundRows,
      outboundRows,
      suratJalanQueueRows,
      suratJalanRegisterRows,
      previewRows,
      periodLabel: getPeriodLabel(rf.period, rf.from, rf.to),
    };
  }

  var repData = computeReportFiltered();
  var catLabels: Record<string, string> = {
    all: 'Inbound & Outbound',
    inbound: 'Inbound (Barang Masuk)',
    outbound: 'Outbound (Barang Keluar)',
    surat_jalan: 'Surat Jalan',
  };

  function buildReportTableBodyHtml(data: any) {
    var rows = data.previewRows;
    if (!rows.length) {
      return '<tr><td colspan="7" class="muted" style="text-align:center;padding:22px">Tidak ada data transaksi yang sesuai filter ini.</td></tr>';
    }
    return rows
      .slice(0, 120)
      .map(function (row) {
        return (
          '<tr>' +
          '<td class="ts-cell">' + esc(row.txAt || row.tgl) + '</td>' +
          '<td><span class="badge ' + row.katCls + '">' + esc(row.kat) + '</span></td>' +
          '<td><div class="mono" style="font-size:12px">' + esc(row.code) + '</div>' + (row.sku && row.sku !== row.code ? '<div class="muted mono" style="font-size:11px">' + esc(row.sku) + '</div>' : '') + '</td>' +
          '<td><strong>' + esc(row.nama) + '</strong>' + (row.ket ? '<div class="muted" style="font-size:11.5px">' + esc(row.ket) + '</div>' : '') + '</td>' +
          '<td><span class="masuk-loc-pill">' + esc(row.lok) + '</span></td>' +
          '<td class="right num"><strong>' + esc(row.qty) + '</strong></td>' +
          '<td><div><span class="badge ' + row.stCls + '">' + esc(row.status) + '</span></div><div class="muted" style="font-size:11px;margin-top:2px">' + esc(row.pic) + '</div></td>' +
          '</tr>'
        );
      })
      .join('');
  }

  function buildReportSummaryHtml(data: any) {
    var totalPcsRep = data.previewRows.reduce(function (s: number, r: any) {
      return s + Number(r.rawQty || 0);
    }, 0);
    var catTxt = catLabels[rf.category] || 'Semua';
    return (
      'Menampilkan <strong>' +
      fmtNum(Math.min(120, data.previewRows.length)) +
      '</strong> dari <strong>' +
      fmtNum(data.previewRows.length) +
      '</strong> baris · Total <strong>' +
      fmtNum(totalPcsRep) +
      ' PCS</strong> · Kategori: <strong>' +
      esc(catTxt) +
      '</strong> · Periode: <strong>' +
      esc(data.periodLabel) +
      '</strong>'
    );
  }

  html +=
    '<section class="card" id="dash-report-card">' +
    '<div class="card-header">' +
    '<div><h2 class="card-title">Laporan &amp; Filter Dinamis (Inbound, Outbound &amp; Surat Jalan)</h2>' +
    '<p class="muted" style="margin:2px 0 0;font-size:12.5px">Filter tabel di bawah terhubung langsung dengan tombol Download Excel (.xlsx).</p></div>' +
    '<button type="button" class="btn btn-primary btn-sm" id="dash-report-export-btn">' +
    iconSvg('download') +
    '<span>Download Excel Laporan (.xlsx)</span></button>' +
    '</div>' +
    '<div class="form-grid" style="margin-bottom:12px">' +
    '<div class="field span-2"><label>Kategori Data</label><div class="seg-group" role="tablist" aria-label="Kategori Laporan">' +
    '<button type="button" class="seg-btn' + (rf.category === 'all' ? ' active' : '') + '" data-rep-cat="all">Semua (Inbound &amp; Outbound)</button>' +
    '<button type="button" class="seg-btn' + (rf.category === 'inbound' ? ' active' : '') + '" data-rep-cat="inbound">Inbound (Masuk)</button>' +
    '<button type="button" class="seg-btn' + (rf.category === 'outbound' ? ' active' : '') + '" data-rep-cat="outbound">Outbound (Keluar)</button>' +
    '<button type="button" class="seg-btn' + (rf.category === 'surat_jalan' ? ' active' : '') + '" data-rep-cat="surat_jalan">Surat Jalan</button>' +
    '</div></div>' +
    '<div class="field"><label for="rep-period">Periode</label><select id="rep-period" class="input">' +
    '<option value="all"' + (rf.period === 'all' ? ' selected' : '') + '>Semua Waktu</option>' +
    '<option value="month"' + (rf.period === 'month' ? ' selected' : '') + '>Bulan Ini</option>' +
    '<option value="today"' + (rf.period === 'today' ? ' selected' : '') + '>Hari Ini</option>' +
    '<option value="week"' + (rf.period === 'week' ? ' selected' : '') + '>7 Hari Terakhir</option>' +
    '<option value="prev_month"' + (rf.period === 'prev_month' ? ' selected' : '') + '>Bulan Lalu</option>' +
    '<option value="custom"' + (rf.period === 'custom' ? ' selected' : '') + '>Rentang Tanggal</option>' +
    '</select></div>' +
    '<div class="field"><label for="rep-status">Status Ancantho</label><select id="rep-status" class="input">' +
    '<option value="all"' + (rf.status === 'all' ? ' selected' : '') + '>Semua Status</option>' +
    '<option value="pending"' + (rf.status === 'pending' ? ' selected' : '') + '>Menunggu Admin</option>' +
    '<option value="done"' + (rf.status === 'done' ? ' selected' : '') + '>Sudah Done</option>' +
    '</select></div>' +
    (rf.period === 'custom'
      ? '<div class="field"><label for="rep-from">Dari Tanggal</label><input id="rep-from" type="date" class="input" value="' + esc(rf.from || '') + '" /></div>' +
        '<div class="field"><label for="rep-to">Sampai Tanggal</label><input id="rep-to" type="date" class="input" value="' + esc(rf.to || '') + '" /></div>'
      : '') +
    '</div>' +
    '<div class="toolbar">' +
    '<div class="search-wrap"><input id="rep-search" type="search" class="input" placeholder="Cari produk, barcode, SKU, lokasi, PIC, no doc…" value="' + esc(rf.q || '') + '" /><span class="search-kbd">/</span></div>' +
    '<button type="button" class="btn btn-sm" id="rep-reset-btn">Reset Filter</button>' +
    '</div>' +
    '<div id="rep-summary" class="muted" style="font-size:12.5px;margin:0 0 10px">' + buildReportSummaryHtml(repData) + '</div>' +
    '<div class="table-wrap"><table><thead><tr><th>Waktu (WIB)</th><th>Kategori</th><th>Barcode / SKU</th><th>Nama Barang</th><th>Lokasi / Doc</th><th class="right">Jumlah</th><th>Status &amp; Dibuat Oleh</th></tr></thead><tbody id="rep-table-body">' +
    buildReportTableBodyHtml(repData) +
    '</tbody></table></div>' +
    '</section>';

  root.innerHTML = html + '</div>';

  if (occupancy) bindOccupancy(root, appState.W.cur, d.lokasi, an.rows);

  // Interactive period switcher & hover detail on Movement SVG chart
  root.querySelectorAll('[data-dash-window]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      const next = Number(btn.getAttribute('data-dash-window') || 14);
      dashChartWindow = next === 7 || next === 30 ? next : 14;
      renderApp();
    });
  });

  const hoverLbl = byId('dash-viz-hover');
  const moveChartWrap = byId('dash-move-chart');
  if (hoverLbl && moveChartWrap) {
    const defaultHint = 'Arahkan kursor atau sentuh grafik untuk detail harian (PCS).';
    moveChartWrap.querySelectorAll('[data-viz-tip]').forEach(function (slot) {
      const showTip = () => {
        hoverLbl.textContent = slot.getAttribute('data-viz-tip') || defaultHint;
      };
      slot.addEventListener('mouseenter', showTip);
      slot.addEventListener('focus', showTip);
      slot.addEventListener('click', showTip);
    });
    moveChartWrap.addEventListener('mouseleave', function () {
      hoverLbl.textContent = defaultHint;
    });
  }

  root.querySelectorAll('[data-jump]').forEach(function (b) {
    b.addEventListener('click', function () {
      appState.currentTab = b.getAttribute('data-jump');
      renderApp();
    });
  });

  root.querySelectorAll('#dash-keluar-admin-btn, #dash-keluar-priority-btn').forEach(function (button) {
    button.addEventListener('click', function () {
      appState.keluarRole = dashboardRole !== 'stockkeeper' && pendingKeluarList.length > 0 ? 'admin' : 'stockkeeper';
      appState.currentTab = 'keluar';
      renderApp();
    });
  });

  function openDashWhatsapp() {
    openWhatsappSlipModal(
      'Laporan Harian Gudang — WhatsApp',
      'Salin pesan ringkasan atau klik Kirim WhatsApp untuk langsung membuka chat WA.',
      buildDailyWhatsappReport(curData(), computeWarehouseAnalysis(curData()))
    );
  }

  function triggerFilteredReportExport() {
    var latest = computeReportFiltered();
    exportUnifiedReportExcel({
      whName: whName,
      d: d,
      an: an,
      category: rf.category,
      periodLabel: latest.periodLabel,
      period: rf.period,
      from: rf.from,
      to: rf.to,
      inboundRows: latest.inboundRows,
      outboundRows: latest.outboundRows,
      suratJalanQueueRows: latest.suratJalanQueueRows,
      suratJalanRegisterRows: latest.suratJalanRegisterRows,
      adminMatchFn: adminMatchFn,
    });
  }

  var dashExportBtn = byId('dash-export-xlsx-btn');
  if (dashExportBtn) dashExportBtn.addEventListener('click', triggerFilteredReportExport);
  var dashReportExportBtn = byId('dash-report-export-btn');
  if (dashReportExportBtn) dashReportExportBtn.addEventListener('click', triggerFilteredReportExport);
  var dashExportAllBtn = byId('dash-export-all-btn');
  if (dashExportAllBtn) dashExportAllBtn.addEventListener('click', exportAllDatabaseExcel);
  var dashWaBtn = byId('dash-wa-btn');
  if (dashWaBtn) dashWaBtn.addEventListener('click', openDashWhatsapp);

  root.querySelectorAll('[data-rep-cat]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      rf.category = btn.getAttribute('data-rep-cat') || 'all';
      renderApp();
    });
  });
  var repPeriodEl = byId('rep-period') as HTMLSelectElement;
  if (repPeriodEl) {
    repPeriodEl.addEventListener('change', function () {
      rf.period = repPeriodEl.value || 'all';
      renderApp();
    });
  }
  var repStatusEl = byId('rep-status') as HTMLSelectElement;
  if (repStatusEl) {
    repStatusEl.addEventListener('change', function () {
      rf.status = repStatusEl.value || 'all';
      renderApp();
    });
  }
  var repFromEl = byId('rep-from') as HTMLInputElement;
  if (repFromEl) {
    repFromEl.addEventListener('change', function () {
      rf.from = repFromEl.value || '';
      renderApp();
    });
  }
  var repToEl = byId('rep-to') as HTMLInputElement;
  if (repToEl) {
    repToEl.addEventListener('change', function () {
      rf.to = repToEl.value || '';
      renderApp();
    });
  }
  var repSearchEl = byId('rep-search') as HTMLInputElement;
  if (repSearchEl) {
    var applyRepSearch = debounceFn(function () {
      var updated = computeReportFiltered();
      var tbody = byId('rep-table-body');
      var sumEl = byId('rep-summary');
      if (tbody) tbody.innerHTML = buildReportTableBodyHtml(updated);
      if (sumEl) sumEl.innerHTML = buildReportSummaryHtml(updated);
    }, 200);
    repSearchEl.addEventListener('input', function (e) {
      rf.q = targetEl(e).value;
      applyRepSearch();
    });
  }
  var repResetBtn = byId('rep-reset-btn');
  if (repResetBtn) {
    repResetBtn.addEventListener('click', function () {
      appState.reportFilter = { category: 'all', period: 'all', from: '', to: '', status: 'all', q: '' };
      renderApp();
    });
  }

  var dashScanInp = byId('dash-scan-inp');
  var dashScanRes = byId('dash-scan-res');
  function runDashLookup(rawVal) {
    var q = normBarcode(rawVal);
    if (!q) {
      dashScanRes.innerHTML = '';
      return;
    }
    var m = findMasterByBarcode(activeMaster, q) || findMasterBySku(activeMaster, q);
    var skuTarget = m ? normSku(m.sku) : normSku(q);
    var hits = an.rows.filter(function (r) {
      return (normBarcode(r.barcode) === q || normSku(r.sku) === skuTarget) && r.qty !== 0;
    });
    var batchHits = an.batchRows.filter(function (b) {
      return normBarcode(b.barcode) === q || normSku(b.sku) === skuTarget;
    });
    var defHits = an.defectActive.filter(function (df) {
      return normBarcode(df.barcode) === q || normSku(df.sku) === skuTarget;
    });
    if (!m && hits.length === 0 && batchHits.length === 0 && defHits.length === 0) {
      playBeep(false);
      dashScanRes.innerHTML = '<div class="inline-alert warn">Barcode/SKU <strong>' + esc(q) + '</strong> belum ditemukan di Master maupun stok aktif.</div>';
      return;
    }
    var hasExpAlert = batchHits.some(function (b) {
      return b.expInfo.isAlert;
    });
    playBeep(!hasExpAlert);
    var totalSku = hits.reduce(function (s, r) {
      return s + r.qty;
    }, 0);
    var titleTxt = m ? m.nama + ' (' + m.sku + ')' : ((hits[0] || batchHits[0] || defHits[0]).nama || skuTarget) + ' (' + skuTarget + ')';
    var locBadges = hits.length
      ? hits
          .map(function (h) {
            return '<span class="badge ' + (h.qty < 0 ? 'badge-err' : h.qty <= d.min ? 'badge-warn' : 'badge-ok') + '">' + esc(h.lok) + ': ' + fmtNum(h.qty) + ' PCS</span>';
          })
          .join(' ')
      : '<span class="badge badge-neutral">Stok bagus saat ini 0 PCS</span>';
    var batchBadges = batchHits.length
      ? '<div style="margin-top:6px;display:flex;gap:6px;flex-wrap:wrap"><span class="muted" style="font-size:12px">FEFO:</span>' +
        batchHits
          .map(function (b) {
            return '<span class="badge ' + b.expInfo.badgeCls + '">' + esc(b.lok || '-') + ' · ' + esc(b.batch || '-') + ' · Exp ' + esc(b.exp) + ' (' + fmtNum(b.qty) + ')</span>';
          })
          .join(' ') +
        '</div>'
      : '';
    var defBadge = defHits.length
      ? '<div style="margin-top:6px"><span class="badge badge-err">Defect Karantina: ' +
        fmtNum(
          defHits.reduce(function (s, x) {
            return s + x.qty;
          }, 0)
        ) +
        ' PCS</span></div>'
      : '';
    dashScanRes.innerHTML =
      '<div class="inline-alert ' +
      (hasExpAlert ? 'warn' : 'info') +
      '">' +
      '<div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px">' +
      '<div><strong>' + esc(titleTxt) + '</strong> · Total Stok Bagus: <strong>' + fmtNum(totalSku) + ' PCS</strong></div>' +
      '<button type="button" class="btn btn-sm" id="dash-scan-detail-btn">Kartu Stok</button>' +
      '</div><div style="display:flex;gap:6px;flex-wrap:wrap">' + locBadges + '</div>' + batchBadges + defBadge + '</div>';
    var detBtn = byId('dash-scan-detail-btn');
    if (detBtn) {
      detBtn.addEventListener('click', function () {
        openSkuDetailModal(skuTarget, m ? m.barcode : q);
      });
    }
  }
  if (dashScanInp) {
    dashScanInp.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        runDashLookup(dashScanInp.value);
        dashScanInp.select();
      }
    });
    var dashScanCamBtn = byId('dash-scan-cam');
    if (dashScanCamBtn) {
      dashScanCamBtn.addEventListener('click', function () {
        openCameraScanner(function (code) {
          dashScanInp.value = code;
          runDashLookup(code);
        });
      });
    }
  }
}

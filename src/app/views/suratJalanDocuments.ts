import './vehicleArrival.css';
import {
  filterActiveRecords,
  formatWibDateTime,
  recordAuditEvent,
  stampSoftDeleteMetadata,
  stampUpdateMetadata,
} from '../core/auditTimestamp.ts';
import { isMasukAncanthoDone } from '../core/cycleCountEngine.ts';
import { datedKey, documentNumber, label, receiptKeyFor } from '../core/documentDates.ts';
import {
  buildSuratJalanRecord,
  getAllSuppliers,
  normalizeSupplierName,
  normalizeVehiclePlate,
  validateSuratJalanHeader,
} from '../core/suratJalan.ts';
import {
  buildUnregisteredPlateRecaps,
  buildVehicleArrivals,
  getArrivalGroupKey,
  normalizeDocRef,
  validateVehicleArrivalDraft,
  type ArrivalDraftSjInput,
  type VehicleArrivalDraftInput,
  type VehicleArrivalSummary,
} from '../core/vehicleArrival.ts';
import { getBulkKlopPendingCount, renderBulkKlopPanel } from './bulkKlopPanel.ts';
import { curData, writeWarehouseData } from '../core/warehouseRegistry.ts';
import { appState, renderApp } from '../state/store.ts';
import { confirmDialog, iconSvg, pageHeaderHtml, showToast } from '../ui/feedback.ts';
import { getEffectiveRole } from '../ui/rbac.ts';
import { esc, fmtNum, normBarcode, normSku, parseDate, todayISO } from '../utils/format.ts';

export function compareDocuments(data) {
  const receiptKey = receiptKeyFor(filterActiveRecords(data.inboundRegister));
  const docs = new Map<string, Map<string, { nama: string; received: number; expected: number }>>();
  for (const [collection, side] of [
    ['masuk', 'received'],
    ['inboundRegister', 'expected'],
  ] as const) {
    for (const row of filterActiveRecords(data[collection])) {
      const doc = collection === 'masuk' ? receiptKey(row) : datedKey(row);
      if (!doc) continue;
      const sku = normSku(row.sku || row.barcode);
      if (!docs.has(doc)) docs.set(doc, new Map());
      const items = docs.get(doc)!;
      const item = items.get(sku) || { nama: row.nama || sku, received: 0, expected: 0 };
      item[side] += Number(row.qty || 0);
      items.set(sku, item);
    }
  }
  return docs;
}

function hasSupplierMismatch(registerRows, receiptRows) {
  const suppliers = [...registerRows, ...receiptRows]
    .map((row) => String(row.supplier || '').trim().toUpperCase().replace(/\s+/g, ' '))
    .filter(Boolean);
  return new Set(suppliers).size > 1;
}

type SuratJalanViewTab = 'arrivals' | 'bulk_klop' | 'builder' | 'list';

let suratJalanTab: SuratJalanViewTab = 'arrivals';
let documentStatusFilter = 'review';
let arrivalStatusFilter = 'all';
let arrivalSearch = '';
let arrivalDateFrom = '';
let arrivalDateTo = '';
const expandedArrivalKeys = new Set<string>();

interface BuilderState extends VehicleArrivalDraftInput {
  editingArrivalKey: string;
  lockedSjNumbers: string[];
}

let builderState: BuilderState | null = null;

function createEmptyBuilderState(): BuilderState {
  const signedInUser = window.__sgpCloud?.getUser?.();
  const defaultAdmin =
    String((signedInUser && signedInUser.displayName) || appState.masukAdminName || appState.W.user || '').trim() ||
    'Admin Gudang';
  return {
    editingArrivalKey: '',
    lockedSjNumbers: [],
    arrivalId: '',
    tgl: todayISO(),
    vehiclePlate: '',
    driverName: '',
    supplier: '',
    adminName: defaultAdmin,
    ket: '',
    sjs: [
      {
        sjNumber: '',
        supplier: '',
        pos: [
          {
            poNumber: '',
            items: [{ sku: '', barcode: '', nama: '', qty: 0 }],
          },
        ],
      },
    ],
  };
}

function buildStateFromArrival(arrival: VehicleArrivalSummary): BuilderState {
  const signedInUser = window.__sgpCloud?.getUser?.();
  const defaultAdmin =
    String((signedInUser && signedInUser.displayName) || appState.masukAdminName || appState.W.user || '').trim() ||
    'Admin Gudang';
  const lockedSjs: string[] = [];
  const editableSjs: ArrivalDraftSjInput[] = [];
  for (const sj of arrival.sjs) {
    if (sj.hasAnyDone) {
      lockedSjs.push(sj.sjNumber);
      continue;
    }
    editableSjs.push({
      sjNumber: sj.sjNumber,
      supplier: sj.supplier || arrival.suppliers[0] || '',
      pos: sj.pos.map((po) => ({
        poNumber: po.poNumber,
        items: po.lines.map((ln) => ({
          id: ln.lineId,
          sku: ln.line.sku,
          barcode: ln.line.barcode,
          nama: ln.line.nama,
          qty: ln.expectedQty,
        })),
      })),
    });
  }
  if (editableSjs.length === 0) {
    editableSjs.push({
      sjNumber: '',
      supplier: arrival.suppliers[0] || '',
      pos: [{ poNumber: '', items: [{ sku: '', barcode: '', nama: '', qty: 0 }] }],
    });
  }
  return {
    editingArrivalKey: arrival.arrivalKey,
    lockedSjNumbers: lockedSjs,
    arrivalId: arrival.arrivalId || arrival.arrivalKey,
    tgl: arrival.tgl || todayISO(),
    vehiclePlate: arrival.vehiclePlate,
    driverName: arrival.driverName,
    supplier: arrival.suppliers[0] || '',
    adminName: defaultAdmin,
    ket: arrival.ket || '',
    sjs: editableSjs,
  };
}

const queueLabels = {
  review: 'Perlu Dicek',
  waiting: 'Menunggu Barang Masuk',
  ready: 'Siap Submit',
  resolved: 'Sudah Done',
  all: 'Semua',
};

function formatDateId(iso: string): string {
  return String(iso || '').replace(/^(\d{4})-(\d{2})-(\d{2})$/, '$3/$2/$1') || '—';
}

function lineStatusBadge(status: 'BELUM' | 'PARSIAL' | 'COCOK' | 'LEBIH', allDone: boolean): string {
  if (allDone && status === 'COCOK') return '<span class="badge badge-ok">✓ Done</span>';
  switch (status) {
    case 'COCOK':
      return '<span class="badge badge-ok">Sesuai</span>';
    case 'PARSIAL':
      return '<span class="badge badge-info">Parsial</span>';
    case 'LEBIH':
      return '<span class="badge badge-err">Lebih</span>';
    default:
      return '<span class="badge badge-muted">Belum Terima</span>';
  }
}

export function renderDocumentComparison(root, d, _legacy) {
  // Defense-in-depth Layer 1 guard: Stockkeeper MUST NEVER render Surat Jalan.
  if (getEffectiveRole() === 'stockkeeper') {
    root.innerHTML =
      '<div class="card"><p class="muted" style="margin:0">Role Stockkeeper tidak memiliki akses ke menu Surat Jalan.</p></div>';
    return;
  }

  const warehouse = appState.W.cur;
  const master = filterActiveRecords(d.master);
  const register = filterActiveRecords(d.inboundRegister);
  const receipts = filterActiveRecords(d.masuk);
  const suppliers = getAllSuppliers(d);
  const arrivals = buildVehicleArrivals(d.inboundRegister, d.masuk);
  const unregisteredPlates = buildUnregisteredPlateRecaps(d.inboundRegister, d.masuk);
  const bulkKlopPendingCount = getBulkKlopPendingCount(d);
  const docs = compareDocuments(d);
  const receiptKey = receiptKeyFor(register);

  if (!builderState) builderState = createEmptyBuilderState();

  const masterByCode = new Map<string, any>();
  for (const m of master) {
    const s = normSku(m.sku);
    const b = normBarcode(m.barcode);
    if (s) masterByCode.set(s, m);
    if (b) masterByCode.set(b, m);
  }

  const registerByDocument = new Map<string, typeof register>();
  for (const row of register) {
    const doc = datedKey(row);
    const lines = registerByDocument.get(doc) || [];
    lines.push(row);
    registerByDocument.set(doc, lines);
  }
  const pendingDocuments = new Set(receipts.filter((row) => !isMasukAncanthoDone(row)).map(receiptKey));
  const receiptsByDocument = new Map<string, typeof receipts>();
  for (const row of receipts) {
    const doc = receiptKey(row);
    const lines = receiptsByDocument.get(doc) || [];
    lines.push(row);
    receiptsByDocument.set(doc, lines);
  }

  function datesByDocument(records) {
    const dates = new Map<string, Set<string>>();
    for (const row of records) {
      const doc = records === register ? datedKey(row) : receiptKey(row);
      if (!doc || !row.tgl) continue;
      if (!dates.has(doc)) dates.set(doc, new Set());
      dates.get(doc)!.add(row.tgl);
    }
    return dates;
  }
  const sjDates = datesByDocument(register);
  const receiptDates = datesByDocument(receipts);
  const displayDates = (dates: Set<string> | undefined, empty: string) =>
    dates?.size ? [...dates].sort().map(formatDateId).join(', ') : empty;

  // === KPI & FILTERED ARRIVALS ===
  const qArr = arrivalSearch.trim().toLowerCase();
  const filteredArrivals = arrivals.filter((arr) => {
    if (arrivalDateFrom && arr.tgl < arrivalDateFrom) return false;
    if (arrivalDateTo && arr.tgl > arrivalDateTo) return false;
    if (arrivalStatusFilter === 'active' && arr.status === 'SELESAI') return false;
    if (
      arrivalStatusFilter !== 'all' &&
      arrivalStatusFilter !== 'active' &&
      arr.status !== arrivalStatusFilter
    ) {
      return false;
    }
    if (!qArr) return true;
    const hay = [
      arr.vehiclePlate,
      arr.driverName,
      arr.tgl,
      arr.suppliers.join(' '),
      arr.ket,
      ...arr.sjs.flatMap((sj) => [
        sj.sjNumber,
        sj.supplier,
        ...sj.pos.flatMap((po) => [
          po.poNumber,
          ...po.lines.flatMap((ln) => [ln.line.sku, ln.line.barcode, ln.line.nama]),
        ]),
      ]),
    ]
      .join(' ')
      .toLowerCase();
    return hay.includes(qArr);
  });

  const kpiTotal = arrivals.length;
  const kpiInProgress = arrivals.filter((a) => a.status === 'MENUNGGU' || a.status === 'PROSES').length;
  const kpiReady = arrivals.filter((a) => a.status === 'COCOK').length;
  const kpiSelisih = arrivals.filter((a) => a.status === 'SELISIH').length;

  const headerActions =
    '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
    '<button type="button" class="btn btn-primary btn-sm" id="va-new-arrival-btn">+ Buat Kedatangan Mobil</button>' +
    '</div>';

  let html = pageHeaderHtml(
    'Surat Jalan & Kedatangan Mobil',
    'Kelola kedatangan mobil (multi-SJ & multi-PO), pantau progres penerimaan Stockkeeper, periksa selisih Qty, dan lakukan Submit Done.',
    headerActions
  );

  html +=
    '<div class="va-tabs" role="tablist" aria-label="Menu Surat Jalan">' +
    '<button type="button" class="btn' +
    (suratJalanTab === 'arrivals' ? ' btn-primary' : '') +
    '" data-sj-tab="arrivals">Monitoring Kedatangan Mobil (' +
    fmtNum(arrivals.length) +
    ')</button>' +
    '<button type="button" class="btn' +
    (suratJalanTab === 'bulk_klop' ? ' btn-primary' : '') +
    '" data-sj-tab="bulk_klop">Bulk Klop Surat Jalan (' +
    fmtNum(bulkKlopPendingCount) +
    ' Belum Submit)</button>' +
    '<button type="button" class="btn' +
    (suratJalanTab === 'builder' ? ' btn-primary' : '') +
    '" data-sj-tab="builder">' +
    (builderState.editingArrivalKey ? 'Edit Kedatangan Mobil' : '+ Buat Kedatangan Mobil') +
    '</button>' +
    '<button type="button" class="btn' +
    (suratJalanTab === 'list' ? ' btn-primary' : '') +
    '" data-sj-tab="list">Daftar Per Dokumen SJ (' +
    fmtNum(docs.size) +
    ')</button>' +
    '</div>';

  // Shared datalists
  html +=
    '<datalist id="sj-docs">' +
    [...new Set([...docs.keys()].map((key) => JSON.parse(key)[0]))]
      .map((n) => '<option value="' + esc(n) + '">')
      .join('') +
    '</datalist>' +
    '<datalist id="sj-products">' +
    master
      .map(
        (m) =>
          '<option value="' +
          esc(m.sku) +
          '">' +
          esc(m.nama + (m.barcode ? ' [' + m.barcode + ']' : '')) +
          '</option>'
      )
      .join('') +
    '</datalist>' +
    '<datalist id="sj-products-bc">' +
    master
      .map(
        (m) =>
          '<option value="' +
          esc(m.sku) +
          '">' +
          esc(m.nama) +
          '</option>' +
          (m.barcode && m.barcode !== m.sku
            ? '<option value="' + esc(m.barcode) + '">' + esc(m.sku + ' — ' + m.nama) + '</option>'
            : '')
      )
      .join('') +
    '</datalist>' +
    '<datalist id="sj-suppliers">' +
    suppliers.map((n) => '<option value="' + esc(n) + '">').join('') +
    '</datalist>';

  // =========================================================================
  // TAB 1: MONITORING KEDATANGAN MOBIL (MULTI-SJ / MULTI-PO)
  // =========================================================================
  html += '<div data-sj-panel="arrivals"' + (suratJalanTab !== 'arrivals' ? ' hidden' : '') + '>';
  html +=
    '<div class="va-kpi-grid">' +
    '<div class="va-kpi"><div class="va-kpi-label">Total Kedatangan</div><div class="va-kpi-value num">' +
    fmtNum(kpiTotal) +
    '</div><div class="va-kpi-sub">Total mobil terdaftar</div></div>' +
    '<div class="va-kpi is-info"><div class="va-kpi-label">Menunggu / Proses</div><div class="va-kpi-value num">' +
    fmtNum(kpiInProgress) +
    '</div><div class="va-kpi-sub">Sedang diterima Stockkeeper</div></div>' +
    '<div class="va-kpi is-ok"><div class="va-kpi-label">Cocok · Siap Done</div><div class="va-kpi-value num">' +
    fmtNum(kpiReady) +
    '</div><div class="va-kpi-sub">Qty aktual = Qty dokumen</div></div>' +
    '<div class="va-kpi is-warn"><div class="va-kpi-label">Ada Selisih</div><div class="va-kpi-value num">' +
    fmtNum(kpiSelisih) +
    '</div><div class="va-kpi-sub">Perlu pemeriksaan Admin</div></div>' +
    '</div>';

  html +=
    '<div class="card">' +
    '<div class="toolbar">' +
    '<div class="search-wrap" style="flex:1;min-width:220px"><input id="va-arr-search" type="search" class="input" placeholder="Cari plat mobil, driver, supplier, No. SJ, No. PO, SKU…" value="' +
    esc(arrivalSearch) +
    '" /></div>' +
    '<select id="va-arr-status" class="input filter-select" aria-label="Filter Status Kedatangan">' +
    '<option value="all"' +
    (arrivalStatusFilter === 'all' ? ' selected' : '') +
    '>Semua Status (' +
    fmtNum(arrivals.length) +
    ')</option>' +
    '<option value="active"' +
    (arrivalStatusFilter === 'active' ? ' selected' : '') +
    '>Belum Selesai</option>' +
    '<option value="MENUNGGU"' +
    (arrivalStatusFilter === 'MENUNGGU' ? ' selected' : '') +
    '>Menunggu Penerimaan</option>' +
    '<option value="PROSES"' +
    (arrivalStatusFilter === 'PROSES' ? ' selected' : '') +
    '>Sedang Diterima</option>' +
    '<option value="COCOK"' +
    (arrivalStatusFilter === 'COCOK' ? ' selected' : '') +
    '>Cocok · Siap Done</option>' +
    '<option value="SELISIH"' +
    (arrivalStatusFilter === 'SELISIH' ? ' selected' : '') +
    '>Ada Selisih</option>' +
    '<option value="SELESAI"' +
    (arrivalStatusFilter === 'SELESAI' ? ' selected' : '') +
    '>Selesai (Done)</option>' +
    '</select>' +
    '<input id="va-arr-from" type="date" class="input filter-date" value="' +
    esc(arrivalDateFrom) +
    '" aria-label="Dari tanggal" />' +
    '<input id="va-arr-to" type="date" class="input filter-date" value="' +
    esc(arrivalDateTo) +
    '" aria-label="Sampai tanggal" />' +
    '<button type="button" class="btn btn-sm" id="va-arr-export-btn">' +
    iconSvg('download') +
    '<span>Export Excel</span></button>' +
    '</div>';

  if (filteredArrivals.length === 0) {
    html +=
      '<div class="empty-state" style="padding:28px 16px">' +
      '<h3>Belum ada kedatangan mobil yang cocok</h3>' +
      '<p class="muted">Klik <strong>+ Buat Kedatangan Mobil</strong> untuk mendaftarkan nomor plat beserta Surat Jalan, PO, dan rincian SKU.</p>' +
      '</div>';
  } else {
    html += '<div class="va-arrival-list">';
    for (const arr of filteredArrivals) {
      const isExpanded = expandedArrivalKeys.has(arr.arrivalKey);
      const fillCls =
        arr.status === 'SELESAI' || arr.status === 'COCOK'
          ? ' is-ok'
          : arr.status === 'SELISIH'
            ? ' is-err'
            : arr.status === 'PROSES'
              ? ''
              : ' is-warn';
      const varCls =
        arr.totalVariance === 0 ? 'va-diff-ok' : arr.totalVariance < 0 ? 'va-diff-neg' : 'va-diff-pos';
      const varStr = (arr.totalVariance > 0 ? '+' : '') + fmtNum(arr.totalVariance);

      html +=
        '<div class="va-arrival-card" data-va-card="' +
        esc(arr.arrivalKey) +
        '">' +
        '<div class="va-arrival-head" data-va-toggle="' +
        esc(arr.arrivalKey) +
        '">' +
        '<div class="va-arrival-head-left">' +
        '<div class="va-arrival-title-row">' +
        '<span class="va-plate-badge">' +
        esc(arr.vehiclePlate || 'TANPA PLAT') +
        '</span>' +
        '<span class="badge ' +
        esc(arr.statusBadgeCls) +
        '">' +
        esc(arr.statusLabel) +
        '</span>' +
        '<span class="va-pill is-sj">' +
        fmtNum(arr.totalSj) +
        ' SJ</span>' +
        '<span class="va-pill is-po">' +
        fmtNum(arr.totalPo) +
        ' PO</span>' +
        '<span class="va-pill">' +
        fmtNum(arr.totalLines) +
        ' SKU</span>' +
        '</div>' +
        '<div class="va-arrival-meta">' +
        '<span>Tanggal: <strong>' +
        esc(formatDateId(arr.tgl)) +
        '</strong></span>' +
        '<span>Driver: <strong>' +
        esc(arr.driverName || '—') +
        '</strong></span>' +
        '<span>Supplier: <strong>' +
        esc(arr.suppliers.join(', ') || '—') +
        '</strong></span>' +
        (arr.createdBy.length ? '<span>Admin: ' + esc(arr.createdBy.join(', ')) + '</span>' : '') +
        '</div>' +
        '</div>' +
        '<div class="va-arrival-head-right">' +
        '<div class="va-progress-box">' +
        '<div class="va-progress-nums">' +
        '<span>Aktual <strong>' +
        fmtNum(arr.totalReceivedQty) +
        '</strong> / Dok <strong>' +
        fmtNum(arr.totalExpectedQty) +
        '</strong> PCS</span>' +
        '<span class="' +
        varCls +
        '">Selisih ' +
        varStr +
        '</span>' +
        '</div>' +
        '<div class="va-progress-track"><div class="va-progress-fill' +
        fillCls +
        '" style="width:' +
        arr.progressPct +
        '%"></div></div>' +
        '</div>' +
        '<button type="button" class="btn btn-sm" data-va-toggle-btn="' +
        esc(arr.arrivalKey) +
        '">' +
        (isExpanded ? 'Tutup Detail' : 'Lihat Detail') +
        '</button>' +
        '</div>' +
        '</div>';

      if (isExpanded) {
        const hasAnyDone = arr.sjs.some((s) => s.hasAnyDone);
        html +=
          '<div class="va-arrival-body">' +
          '<div class="toolbar" style="margin-bottom:12px">' +
          '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">' +
          (arr.canSubmitAllDone
            ? '<button type="button" class="btn btn-primary btn-sm" data-va-done-arrival="' +
              esc(arr.arrivalKey) +
              '">Submit Done Semua SJ Cocok (' +
              fmtNum(arr.readySjDocKeys.length) +
              ')</button>'
            : '') +
          (arr.canEdit
            ? '<button type="button" class="btn btn-sm" data-va-edit-arrival="' +
              esc(arr.arrivalKey) +
              '">Edit Kedatangan / Tambah SJ-PO</button>'
            : '') +
          (!hasAnyDone
            ? '<button type="button" class="btn btn-sm btn-danger" data-va-delete-arrival="' +
              esc(arr.arrivalKey) +
              '">Hapus Kedatangan</button>'
            : '<span class="muted" style="font-size:12px">Sebagian/seluruh SJ sudah Done (terkunci)</span>') +
          '</div>' +
          (arr.ket
            ? '<span class="muted" style="font-size:12px">Catatan: ' + esc(arr.ket) + '</span>'
            : '') +
          '</div>';

        for (const sj of arr.sjs) {
          const sjVarCls =
            sj.variance === 0 ? 'va-diff-ok' : sj.variance < 0 ? 'va-diff-neg' : 'va-diff-pos';
          html +=
            '<div class="va-sj-block">' +
            '<div class="va-sj-head">' +
            '<div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">' +
            '<span class="va-pill is-sj">SJ: ' +
            esc(sj.sjNumber) +
            '</span>' +
            '<span style="font-size:12.5px;color:var(--text-muted)">Supplier: <strong>' +
            esc(sj.supplier || '—') +
            '</strong></span>' +
            '<span class="va-pill">' +
            fmtNum(sj.pos.length) +
            ' PO</span>' +
            (sj.allDone
              ? '<span class="badge badge-ok">✓ Done</span>'
              : sj.canSubmitDone
                ? '<span class="badge badge-ok">Cocok · Siap Done</span>'
                : sj.totalReceivedQty === 0
                  ? '<span class="badge badge-muted">Menunggu</span>'
                  : '<span class="badge badge-warn">Selisih / Proses</span>') +
            '</div>' +
            '<div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center">' +
            '<span style="font-size:12.5px">Dok: <strong>' +
            fmtNum(sj.totalExpectedQty) +
            '</strong> · Aktual: <strong>' +
            fmtNum(sj.totalReceivedQty) +
            '</strong> · <span class="' +
            sjVarCls +
            '">Selisih: ' +
            (sj.variance > 0 ? '+' : '') +
            fmtNum(sj.variance) +
            '</span></span>' +
            (sj.canSubmitDone
              ? '<button type="button" class="btn btn-primary btn-sm" data-done="' +
                esc(sj.datedDocKey) +
                '">Submit Done SJ</button>'
              : '') +
            '</div>' +
            '</div>';

          for (const po of sj.pos) {
            html +=
              '<div class="va-po-block">' +
              '<div class="va-po-head">' +
              '<span class="va-pill is-po">PO: ' +
              esc(po.poNumber) +
              '</span>' +
              '<span class="muted" style="font-size:12px">Dok: <strong>' +
              fmtNum(po.totalExpectedQty) +
              '</strong> · Aktual: <strong>' +
              fmtNum(po.totalReceivedQty) +
              '</strong> PCS</span>' +
              '</div>' +
              '<div class="table-wrap"><table><thead><tr>' +
              '<th>SKU &amp; Barcode</th>' +
              '<th>Nama Barang</th>' +
              '<th class="right">Qty Dokumen</th>' +
              '<th class="right">Qty Aktual</th>' +
              '<th class="right">Selisih</th>' +
              '<th>Status</th>' +
              '<th>Progres Stockkeeper (PIC · Lokasi · Exp)</th>' +
              '</tr></thead><tbody>';

            for (const ln of po.lines) {
              const dCls =
                ln.variance === 0 ? 'va-diff-ok' : ln.variance < 0 ? 'va-diff-neg' : 'va-diff-pos';
              const receiptChips = ln.receipts.length
                ? '<div class="va-receipt-chips">' +
                  ln.receipts
                    .map(
                      (r) =>
                        '<span class="va-receipt-chip">+' +
                        fmtNum(r.qty) +
                        ' · ' +
                        esc(r.by || '-') +
                        (r.lok ? ' · ' + esc(r.lok) : '') +
                        (r.exp ? ' · Exp ' + esc(r.exp) : '') +
                        '</span>'
                    )
                    .join('') +
                  '</div>'
                : '<span class="muted" style="font-size:12px">Belum di-scan Stockkeeper</span>';

              html +=
                '<tr>' +
                '<td class="mono"><div style="font-weight:700">' +
                esc(ln.line.sku) +
                '</div><div class="muted" style="font-size:11.5px">' +
                esc(ln.line.barcode || '—') +
                '</div></td>' +
                '<td><strong>' +
                esc(ln.line.nama || ln.line.sku) +
                '</strong></td>' +
                '<td class="right num"><strong>' +
                fmtNum(ln.expectedQty) +
                '</strong></td>' +
                '<td class="right num"><strong>' +
                fmtNum(ln.receivedQty) +
                '</strong></td>' +
                '<td class="right num"><span class="' +
                dCls +
                '">' +
                (ln.variance > 0 ? '+' : '') +
                fmtNum(ln.variance) +
                '</span></td>' +
                '<td>' +
                lineStatusBadge(ln.lineStatus, ln.allReceiptsDone) +
                '</td>' +
                '<td>' +
                receiptChips +
                '</td>' +
                '</tr>';
            }
            html += '</tbody></table></div></div>';
          }
          html += '</div>';
        }

        if (arr.unmatchedReceipts.length > 0) {
          html +=
            '<div class="va-sj-block" style="margin-top:10px;border-color:var(--warn-border)">' +
            '<div class="va-sj-head" style="background:var(--warn-bg)"><strong style="color:var(--warn-text)">Penerimaan Tambahan Di Luar Daftar Dokumen (' +
            fmtNum(arr.unmatchedReceipts.length) +
            ')</strong></div>' +
            '<div class="table-wrap"><table><thead><tr><th>No. SJ</th><th>SKU</th><th>Nama Barang</th><th class="right">Qty Aktual</th><th>PIC &amp; Lokasi</th></tr></thead><tbody>' +
            arr.unmatchedReceipts
              .map(
                (r) =>
                  '<tr><td class="mono">' +
                  esc(r.sjNumber || r.noDoc || '-') +
                  '</td><td class="mono">' +
                  esc(r.sku || r.barcode || '-') +
                  '</td><td>' +
                  esc(r.nama || '-') +
                  '</td><td class="right num"><strong>+' +
                  fmtNum(r.qty) +
                  '</strong></td><td>' +
                  esc((r.by || '-') + (r.lok ? ' · ' + r.lok : '')) +
                  '</td></tr>'
              )
              .join('') +
            '</tbody></table></div></div>';
        }

        html += '</div>';
      }

      html += '</div>';
    }
    html += '</div>';
  }
  html += '</div>';
  if (unregisteredPlates.length > 0) {
    const filteredUnreg = unregisteredPlates.filter((up) => {
      if (arrivalDateFrom && up.tgl < arrivalDateFrom) return false;
      if (arrivalDateTo && up.tgl > arrivalDateTo) return false;
      if (!qArr) return true;
      return [
        up.vehiclePlate,
        up.tgl,
        up.pics.join(' '),
        ...up.rows.flatMap((r) => [r.sku, r.barcode, r.nama]),
      ]
        .join(' ')
        .toLowerCase()
        .includes(qArr);
    });
    if (filteredUnreg.length > 0) {
      html +=
        '<div class="card" style="margin-top:14px">' +
        '<div class="card-header">' +
        '<div><h3 class="card-title">Rekap Barang Masuk Stockkeeper Berdasarkan Nomor Plat (Belum Ada Surat Jalan)</h3>' +
        '<p class="muted" style="margin:2px 0 0;font-size:12.5px">Data input manual Stockkeeper yang dikelompokkan berdasarkan nomor plat kendaraan. Buat Surat Jalan dengan nomor plat yang sama agar otomatis dibandingkan.</p></div>' +
        '<span class="badge badge-info">' +
        fmtNum(filteredUnreg.length) +
        ' Mobil</span>' +
        '</div>' +
        '<div class="va-arrival-list">';
      for (const up of filteredUnreg) {
        html +=
          '<div class="va-sj-block">' +
          '<div class="va-sj-head">' +
          '<div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">' +
          '<span class="va-plate-badge">' +
          esc(up.vehiclePlate) +
          '</span>' +
          '<span style="font-size:12.5px;color:var(--text-muted)">Tanggal: <strong>' +
          esc(formatDateId(up.tgl)) +
          '</strong></span>' +
          '<span class="va-pill">' +
          fmtNum(up.totalLines) +
          ' Input</span>' +
          '<span class="va-pill is-po">' +
          fmtNum(up.totalQty) +
          ' PCS</span>' +
          (up.pics.length
            ? '<span class="muted" style="font-size:12px">PIC: ' + esc(up.pics.join(', ')) + '</span>'
            : '') +
          '</div>' +
          '<button type="button" class="btn btn-primary btn-sm" data-va-create-from-plate="' +
          esc(up.vehiclePlate) +
          '" data-va-create-tgl="' +
          esc(up.tgl) +
          '">+ Buat Surat Jalan Mobil Ini</button>' +
          '</div>' +
          '<div class="table-wrap"><table><thead><tr><th>SKU &amp; Barcode</th><th>Nama Barang</th><th>Lokasi</th><th>Expiry</th><th class="right">Qty Aktual</th><th>PIC &amp; Keterangan</th></tr></thead><tbody>' +
          up.rows
            .map(
              (r) =>
                '<tr><td class="mono"><strong>' +
                esc(r.sku || '-') +
                '</strong>' +
                (r.barcode ? '<div class="muted" style="font-size:11px">' + esc(r.barcode) + '</div>' : '') +
                '</td><td>' +
                esc(r.nama || '-') +
                '</td><td>' +
                esc(r.lok || '—') +
                '</td><td class="num">' +
                esc(r.exp || '—') +
                '</td><td class="right num"><strong>+' +
                fmtNum(r.qty) +
                '</strong></td><td>' +
                esc((r.by || '-') + (r.ket ? ' · ' + r.ket : '')) +
                '</td></tr>'
            )
            .join('') +
          '</tbody></table></div></div>';
      }
      html += '</div></div>';
    }
  }
  html += '</div>';

  // =========================================================================
  // TAB 1B: BULK KLOP SURAT JALAN (MOUNTED DYNAMICALLY BELOW)
  // =========================================================================
  html += '<div id="va-bulk-klop-mount" data-sj-panel="bulk_klop"' + (suratJalanTab !== 'bulk_klop' ? ' hidden' : '') + '></div>';

  // =========================================================================
  // TAB 2: BUAT / EDIT KEDATANGAN MOBIL (MULTI-SJ & MULTI-PO BUILDER)
  // =========================================================================
  html += '<div data-sj-panel="builder"' + (suratJalanTab !== 'builder' ? ' hidden' : '') + '>';
  html += '<div class="card">';
  html +=
    '<div class="card-header">' +
    '<div><h2 class="card-title">' +
    (builderState.editingArrivalKey
      ? 'Edit Kedatangan Mobil (' + esc(builderState.vehiclePlate) + ')'
      : 'Buat Kedatangan Mobil Baru') +
    '</h2>' +
    '<p class="muted" style="margin:2px 0 0;font-size:12.5px">Satu nomor plat dapat memuat beberapa Surat Jalan (SJ), beberapa nomor PO, serta rincian SKU &amp; Qty dokumen. Setelah disimpan, Stockkeeper langsung melihat daftar mobil ini di menu Barang Masuk.</p>' +
    '</div>' +
    (builderState.editingArrivalKey
      ? '<button type="button" class="btn btn-sm" id="va-cancel-edit-builder">Batal Edit</button>'
      : '') +
    '</div>';

  if (builderState.lockedSjNumbers.length > 0) {
    html +=
      '<div class="inline-alert warn" style="margin-bottom:12px">SJ berikut sudah berstatus <strong>Done</strong> sehingga terkunci dan tetap dipertahankan utuh saat disimpan: <strong>' +
      esc(builderState.lockedSjNumbers.join(', ')) +
      '</strong></div>';
  }

  html +=
    '<div id="va-builder-root">' +
    '<div class="form-grid" style="margin-bottom:14px">' +
    '<label class="field">Nomor Plat Kendaraan *<input class="input mono" id="va-b-plate" autocapitalize="characters" maxlength="64" placeholder="Mis. B 1234 ABC" value="' +
    esc(builderState.vehiclePlate) +
    '" required /></label>' +
    '<label class="field">Tanggal Kedatangan / SJ *<input class="input" id="va-b-tgl" type="date" value="' +
    esc(builderState.tgl || todayISO()) +
    '" required /></label>' +
    '<label class="field">Nama Pengemudi (Driver) *<input class="input" id="va-b-driver" maxlength="128" placeholder="Nama pengemudi" value="' +
    esc(builderState.driverName) +
    '" required /></label>' +
    '<label class="field">Supplier Default *<input class="input" id="va-b-supplier" list="sj-suppliers" maxlength="128" placeholder="Pilih / ketik supplier" value="' +
    esc(builderState.supplier) +
    '" required /></label>' +
    '<label class="field">Nama Admin Penginput *<input class="input" id="va-b-admin" maxlength="120" value="' +
    esc(builderState.adminName) +
    '" required /></label>' +
    '<label class="field">Keterangan Kedatangan (opsional)<input class="input" id="va-b-ket" maxlength="500" placeholder="Catatan pengiriman / bongkar" value="' +
    esc(builderState.ket || '') +
    '" /></label>' +
    '</div>';

  let builderPoTotal = 0;
  let builderSkuTotal = 0;
  let builderQtyTotal = 0;

  builderState.sjs.forEach((sj, si) => {
    html +=
      '<div class="va-builder-sj" data-b-sj="' +
      si +
      '">' +
      '<div class="va-builder-sj-head">' +
      '<div style="display:flex;flex-wrap:wrap;gap:10px;flex:1;min-width:240px">' +
      '<label class="field" style="flex:1;min-width:190px;margin:0">No. Surat Jalan (SJ #' +
      (si + 1) +
      ') *<input class="input mono" data-b-sj-no="' +
      si +
      '" maxlength="128" placeholder="Mis. SJ-2026-001" value="' +
      esc(sj.sjNumber) +
      '" required /></label>' +
      '<label class="field" style="flex:1;min-width:190px;margin:0">Supplier SJ (kosongkan = default)<input class="input" list="sj-suppliers" data-b-sj-sup="' +
      si +
      '" maxlength="128" placeholder="' +
      esc(builderState!.supplier || 'Mengikuti Supplier Default') +
      '" value="' +
      esc(sj.supplier || '') +
      '" /></label>' +
      '</div>' +
      '<div style="display:flex;gap:6px;flex-wrap:wrap">' +
      '<button type="button" class="btn btn-sm" data-b-add-po="' +
      si +
      '">+ Tambah No. PO</button>' +
      (builderState!.sjs.length > 1
        ? '<button type="button" class="btn btn-sm btn-danger" data-b-del-sj="' +
          si +
          '">Hapus SJ</button>'
        : '') +
      '</div>' +
      '</div>';

    sj.pos.forEach((po, pi) => {
      builderPoTotal++;
      html +=
        '<div class="va-builder-po" data-b-po="' +
        si +
        ':' +
        pi +
        '">' +
        '<div class="va-builder-po-head">' +
        '<label class="field" style="flex:1;max-width:340px;margin:0">Nomor PO #' +
        (pi + 1) +
        ' *<input class="input mono" data-b-po-no="' +
        si +
        ':' +
        pi +
        '" maxlength="128" placeholder="Mis. PO-2026-101" value="' +
        esc(po.poNumber) +
        '" required /></label>' +
        '<div style="display:flex;gap:6px;flex-wrap:wrap">' +
        '<button type="button" class="btn btn-sm" data-b-add-item="' +
        si +
        ':' +
        pi +
        '">+ Tambah SKU</button>' +
        (sj.pos.length > 1
          ? '<button type="button" class="btn btn-sm btn-danger" data-b-del-po="' +
            si +
            ':' +
            pi +
            '">Hapus PO</button>'
          : '') +
        '</div>' +
        '</div>' +
        '<div class="table-wrap"><table><thead><tr>' +
        '<th style="min-width:190px">SKU / Barcode *</th>' +
        '<th style="min-width:220px">Nama Barang (Otomatis dari Master)</th>' +
        '<th style="width:140px">Qty Dokumen *</th>' +
        '<th style="width:76px" class="right">Aksi</th>' +
        '</tr></thead><tbody>';

      po.items.forEach((it, ii) => {
        builderSkuTotal++;
        const qn = Number(it.qty || 0);
        if (qn > 0) builderQtyTotal += qn;
        const resolved =
          masterByCode.get(normSku(it.sku)) || masterByCode.get(normBarcode(it.barcode || it.sku));
        const resolvedName = resolved ? resolved.nama : it.nama || '';
        const nameHint =
          it.sku && !resolved
            ? '<span style="color:var(--err);font-size:11.5px">SKU/Barcode tidak ditemukan di Master</span>'
            : '<span class="muted" style="font-size:12.5px">' + esc(resolvedName || 'Pilih SKU/Barcode…') + '</span>';

        html +=
          '<tr>' +
          '<td><input class="input mono" list="sj-products-bc" data-b-item-sku="' +
          si +
          ':' +
          pi +
          ':' +
          ii +
          '" placeholder="Ketik SKU atau Barcode…" value="' +
          esc(it.sku || it.barcode || '') +
          '" /></td>' +
          '<td data-b-item-name="' +
          si +
          ':' +
          pi +
          ':' +
          ii +
          '">' +
          nameHint +
          '</td>' +
          '<td><input class="input num" type="number" min="1" step="1" data-b-item-qty="' +
          si +
          ':' +
          pi +
          ':' +
          ii +
          '" placeholder="0" value="' +
          (qn > 0 ? esc(String(qn)) : '') +
          '" /></td>' +
          '<td class="right">' +
          (po.items.length > 1
            ? '<button type="button" class="btn btn-sm btn-danger" data-b-del-item="' +
              si +
              ':' +
              pi +
              ':' +
              ii +
              '" title="Hapus baris SKU">×</button>'
            : '') +
          '</td>' +
          '</tr>';
      });

      html += '</tbody></table></div></div>';
    });

    html += '</div>';
  });

  html +=
    '<div class="va-builder-footer">' +
    '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">' +
    '<button type="button" class="btn" id="va-b-add-sj">+ Tambah Surat Jalan (SJ)</button>' +
    '<span class="muted" id="va-b-live-summary" style="font-size:12.5px">Total: <strong>' +
    fmtNum(builderState.sjs.length) +
    ' SJ</strong> · <strong>' +
    fmtNum(builderPoTotal) +
    ' PO</strong> · <strong>' +
    fmtNum(builderSkuTotal) +
    ' Baris SKU</strong> · <strong>' +
    fmtNum(builderQtyTotal) +
    ' PCS Dokumen</strong></span>' +
    '</div>' +
    '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
    '<button type="button" class="btn" id="va-b-reset">Reset Form</button>' +
    '<button type="button" class="btn btn-primary" id="va-b-save">' +
    (builderState.editingArrivalKey ? 'Simpan Perubahan Kedatangan' : 'Simpan Kedatangan Mobil') +
    '</button>' +
    '</div>' +
    '</div>' +
    '</div>';

  // Keep existing Bulk Upload Surat Jalan (Excel/CSV) safely available for Admin!
  html +=
    '<hr style="margin:18px 0;border:none;border-top:1px solid var(--border)" />' +
    '<details><summary class="btn btn-sm">Bulk Upload Surat Jalan (Excel / CSV)</summary>' +
    '<p class="muted" style="margin:8px 0;font-size:12.5px">Isi satu baris per No. Dokumen, tanggal SJ, dan SKU. Isi Nama Admin di kolom terakhir.</p>' +
    '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">' +
    '<button type="button" class="btn btn-sm" id="sj-bulk-template">Download Template Excel</button>' +
    '<input type="file" accept=".xlsx,.csv" id="sj-bulk-file" aria-label="File Bulk Surat Jalan" />' +
    '<button type="button" class="btn btn-primary btn-sm" id="sj-bulk-save" disabled>Simpan Upload</button>' +
    '</div>' +
    '<p id="sj-bulk-result" role="status"></p>' +
    '<div class="table-wrap" id="sj-bulk-preview"></div>' +
    '</details>';

  html += '</div></div>';

  // =========================================================================
  // TAB 3: DAFTAR PER DOKUMEN SJ (EXISTING DOCUMENT COMPARISON VIEW PRESERVED)
  // =========================================================================
  html += '<div class="card" data-sj-panel="list"' + (suratJalanTab !== 'list' ? ' hidden' : '') + '>';
  html +=
    '<div class="toolbar" aria-label="Status dokumen">' +
    Object.entries(queueLabels)
      .map(
        ([key, lbl]) =>
          '<button type="button" class="btn" data-sj-status="' + key + '">' + lbl + ' <span></span></button>'
      )
      .join('') +
    '</div>';
  const missing = receipts.filter((r) => !documentNumber(r));
  html +=
    '<div class="toolbar"><button type="button" id="sj-bulk-done" class="btn btn-primary" disabled>Bulk Submit Done</button></div>' +
    '<label class="field">Cari No. Dokumen, nama barang, atau SKU<input id="sj-find" class="input" type="search"></label>' +
    '<div class="toolbar"><details><summary class="btn">Filter Tanggal</summary><div class="form-grid">' +
    '<label class="field">Jenis tanggal<select id="sj-date-kind" class="input"><option value="all">Surat Jalan atau Barang Masuk</option><option value="sj">Tanggal Surat Jalan</option><option value="receipt">Tanggal Barang Masuk</option></select></label>' +
    '<label class="field">Dari tanggal<input id="sj-date-from" class="input" type="date"></label>' +
    '<label class="field">Sampai tanggal<input id="sj-date-to" class="input" type="date"></label></div></details>' +
    '<details><summary class="btn">Laporan</summary><button type="button" class="btn" id="sj-export">Download Excel</button> ' +
    '<button type="button" class="btn" id="sj-recap" aria-expanded="false" aria-controls="sj-daily">Rekap Produk per Tanggal</button></details></div>' +
    '<div class="table-wrap" id="sj-daily" hidden></div>';
  if (missing.length) {
    html +=
      '<details><summary class="btn">Barang Masuk Tanpa No. Dokumen (' +
      fmtNum(missing.length) +
      ')</summary>' +
      '<div class="table-wrap"><table><thead><tr><th>Tanggal</th><th>SKU</th><th>Barang</th><th>Lokasi</th><th>Qty</th></tr></thead><tbody>' +
      [...missing]
        .sort((a, b) => String(b.tgl || '').localeCompare(String(a.tgl || '')))
        .map(
          (row) =>
            '<tr><td>' +
            esc(row.tgl || '—') +
            '</td><td>' +
            esc(row.sku || row.barcode || '—') +
            '</td><td>' +
            esc(row.nama || '—') +
            '</td><td>' +
            esc(row.lok || '—') +
            '</td><td>' +
            fmtNum(row.qty || 0) +
            '</td></tr>'
        )
        .join('') +
      '</tbody></table></div></details>';
  }
  html +=
    '<p id="sj-filter-count" role="status"></p>' +
    '<div class="table-wrap"><table><thead><tr><th>No. Dokumen (SJ)</th><th>Plat &amp; PO</th><th>Tgl. Surat Jalan</th><th>Tgl. Barang Masuk</th><th>Status</th></tr></thead><tbody>';
  const sortedDocs = [...docs]
    .map(([doc, items]) => ({
      doc,
      items,
      latest: [...(sjDates.get(doc) || []), ...(receiptDates.get(doc) || [])].sort().pop() || '',
    }))
    .sort((a, b) => b.latest.localeCompare(a.latest) || a.doc.localeCompare(b.doc));
  for (const { doc, items } of sortedDocs) {
    const rows = [...items.entries()].sort(
      ([, a], [, b]) => Number(b.expected !== b.received) - Number(a.expected !== a.received)
    );
    const gapCount = rows.filter(([, v]) => v.expected !== v.received).length;
    const supplierMismatch = hasSupplierMismatch(
      registerByDocument.get(doc) || [],
      receiptsByDocument.get(doc) || []
    );
    const matched = !supplierMismatch && rows.every(([, v]) => v.expected > 0 && v.expected === v.received);
    const pending = pendingDocuments.has(doc);
    const documentLines = registerByDocument.get(doc) || [];
    const plates = [...new Set(documentLines.map((r) => normalizeVehiclePlate(r.vehicle_plate_number || r.noPlat)).filter(Boolean))];
    const pos = [...new Set(documentLines.map((r) => normalizeDocRef(r.poNumber || r.po_delivery_number)).filter(Boolean))];
    const status = supplierMismatch
      ? 'Supplier berbeda'
      : matched
        ? pending
          ? 'Cocok'
          : 'Done'
        : rows.every(([, v]) => !v.expected)
          ? 'Belum ada Surat Jalan'
          : rows.every(([, v]) => !v.received)
            ? 'Menunggu Barang Masuk'
            : 'Selisih';
    const queue = matched
      ? pending
        ? 'ready'
        : 'resolved'
      : status === 'Menunggu Barang Masuk'
        ? 'waiting'
        : 'review';
    html +=
      '<tr data-sj-doc="' +
      esc(doc) +
      '" data-sj-queue="' +
      queue +
      '"><td>' +
      (queue === 'ready'
        ? '<input type="checkbox" data-sj-select aria-label="Pilih ' + esc(label(doc)) + ' untuk Submit Done"> '
        : '') +
      '<button type="button" class="btn btn-sm" data-sj-detail aria-expanded="false">' +
      esc(JSON.parse(doc)[0]) +
      '</button></td><td class="mono" style="font-size:12px">' +
      esc(plates.join(', ') || '—') +
      (pos.length ? '<div class="muted" style="font-size:11px">PO: ' + esc(pos.join(', ')) + '</div>' : '') +
      '</td><td>' +
      displayDates(sjDates.get(doc), '—') +
      '</td><td>' +
      displayDates(receiptDates.get(doc), '—') +
      '</td><td><strong>' +
      status +
      (status === 'Selisih' ? ' · ' + gapCount + ' SKU' : '') +
      '</strong></td></tr>' +
      '<tr hidden><td colspan="5">' +
      (documentLines.length
        ? '<div class="toolbar"><button type="button" class="btn btn-sm" data-sj-edit="' +
          esc(doc) +
          '">Edit</button> ' +
          '<button type="button" class="btn btn-sm btn-danger" data-sj-delete="' +
          esc(doc) +
          '">Hapus</button></div>'
        : '') +
      [...new Set(documentLines.filter((r) => r.created_by).map((r) => String(r.created_by)))]
        .map((name) => '<p>Admin penginput: ' + esc(name) + '</p>')
        .join('') +
      [...new Set(documentLines.filter((r) => r.ket).map((r) => String(r.ket)))]
        .map((note) => '<p style="white-space:pre-wrap">Keterangan: ' + esc(note) + '</p>')
        .join('') +
      '<div class="table-wrap"><table><thead><tr><th>SKU</th><th>Barang</th><th>Qty SJ</th><th>Qty diterima</th><th>Selisih (terima − SJ)</th></tr></thead><tbody>' +
      rows
        .map(
          ([sku, v]) =>
            '<tr data-sj-item><td>' +
            esc(sku) +
            '</td><td>' +
            esc(v.nama) +
            '</td><td>' +
            fmtNum(v.expected) +
            '</td><td>' +
            fmtNum(v.received) +
            '</td><td>' +
            (v.received > v.expected ? '+' : '') +
            fmtNum(v.received - v.expected) +
            '</td></tr>'
        )
        .join('') +
      '</tbody></table></div>' +
      (matched && pending
        ? '<button class="btn btn-primary" data-done="' + esc(doc) + '">Submit Done</button>'
        : '') +
      '</td></tr>';
  }
  html += '</tbody></table></div></div>';

  root.innerHTML = html;

  const bulkKlopMount = root.querySelector<HTMLElement>('#va-bulk-klop-mount');
  if (bulkKlopMount && suratJalanTab === 'bulk_klop') {
    renderBulkKlopPanel(bulkKlopMount, d, warehouse);
  }

  // =========================================================================
  // TAB SWITCHING & SHARED ACTIONS
  // =========================================================================
  function switchTab(nextTab: SuratJalanViewTab) {
    suratJalanTab = nextTab;
    renderApp();
  }

  root.querySelectorAll<HTMLButtonElement>('[data-sj-tab]').forEach((btn) => {
    btn.onclick = () => {
      const target = (btn.dataset.sjTab || 'arrivals') as SuratJalanViewTab;
      switchTab(target);
    };
  });

  const newArrivalBtn = root.querySelector<HTMLButtonElement>('#va-new-arrival-btn');
  if (newArrivalBtn) {
    newArrivalBtn.onclick = () => {
      builderState = createEmptyBuilderState();
      switchTab('builder');
    };
  }

  // =========================================================================
  // SUBMIT DONE (PER SJ OR PER ARRIVAL)
  // =========================================================================
  function submitDone(selected: string[]) {
    if (warehouse !== appState.W.cur) return;
    const data = curData();
    const resolve = receiptKeyFor(filterActiveRecords(data.inboundRegister));
    const freshArrivals = buildVehicleArrivals(data.inboundRegister, data.masuk);
    const activeMasukById = new Map(filterActiveRecords(data.masuk).map((r) => [String(r.id), r]));
    const approvals: Array<{ doc: string; header: any; targets: any[]; plateMatchedIds: Set<string>; lineMetaByReceiptId: Map<string, { sjNumber: string; poNumber: string; arrivalId: string; inboundLineId: string }> }> = [];
    const selectedSet = new Set(selected);
    const registerByDoc = new Map<string, any[]>();
    const receiptByDoc = new Map<string, any[]>();
    const plateMatchedByDoc = new Map<string, { rows: any[]; ids: Set<string>; meta: Map<string, { sjNumber: string; poNumber: string; arrivalId: string; inboundLineId: string }> }>();

    for (const [collection, index] of [
      ['inboundRegister', registerByDoc],
      ['masuk', receiptByDoc],
    ] as const) {
      for (const row of filterActiveRecords(data[collection])) {
        const doc = collection === 'masuk' ? resolve(row) : datedKey(row);
        if (!selectedSet.has(doc)) continue;
        const lines = index.get(doc) || [];
        lines.push(row);
        index.set(doc, lines);
      }
    }

    // Include Stockkeeper plate-based receipts (noDoc empty) matched via Vehicle Arrival Pass 3
    for (const arr of freshArrivals) {
      for (const sj of arr.sjs) {
        if (!selectedSet.has(sj.datedDocKey)) continue;
        const existingDocRows = receiptByDoc.get(sj.datedDocKey) || [];
        const existingIds = new Set(existingDocRows.map((r) => String(r.id)));
        const bucket = plateMatchedByDoc.get(sj.datedDocKey) || { rows: [], ids: new Set<string>(), meta: new Map() };
        for (const po of sj.pos) {
          for (const ln of po.lines) {
            for (const rec of ln.receipts) {
              if (rec._allocatedFromId) continue; // split across multiple lines — skip auto-binding
              const rid = String(rec.id || '');
              if (!rid || existingIds.has(rid) || bucket.ids.has(rid)) continue;
              const realRow = activeMasukById.get(rid);
              if (!realRow || documentNumber(realRow)) continue;
              bucket.ids.add(rid);
              bucket.rows.push(realRow);
              bucket.meta.set(rid, {
                sjNumber: sj.sjNumber,
                poNumber: po.poNumber,
                arrivalId: arr.arrivalId || '',
                inboundLineId: ln.lineId,
              });
            }
          }
        }
        plateMatchedByDoc.set(sj.datedDocKey, bucket);
      }
    }

    for (const doc of selectedSet) {
      const registerRows = registerByDoc.get(doc) || [];
      const pm = plateMatchedByDoc.get(doc);
      const receiptRows = [...(receiptByDoc.get(doc) || []), ...(pm ? pm.rows : [])];
      const targets = receiptRows.filter((row) => !isMasukAncanthoDone(row));
      const expectedBySku = new Map<string, number>();
      const actualBySku = new Map<string, number>();
      for (const r of registerRows) {
        const sku = normSku(r.sku || r.barcode);
        if (sku) expectedBySku.set(sku, (expectedBySku.get(sku) || 0) + Number(r.qty || 0));
      }
      for (const r of receiptRows) {
        const sku = normSku(r.sku || r.barcode);
        if (sku) actualBySku.set(sku, (actualBySku.get(sku) || 0) + Number(r.qty || 0));
      }
      const allSkusMatched =
        expectedBySku.size > 0 &&
        expectedBySku.size === actualBySku.size &&
        [...expectedBySku.entries()].every(([sku, qty]) => qty > 0 && actualBySku.get(sku) === qty);
      if (
        !allSkusMatched ||
        !registerRows[0] ||
        !targets.length ||
        hasSupplierMismatch(registerRows, receiptRows)
      ) {
        showToast('Periksa kembali qty, supplier, atau status ' + label(doc) + ' sebelum Submit Done.', 'warn');
        return;
      }
      approvals.push({
        doc,
        header: registerRows[0],
        targets,
        plateMatchedIds: pm ? pm.ids : new Set(),
        lineMetaByReceiptId: pm ? pm.meta : new Map(),
      });
    }
    if (!approvals.length) return;
    const actor = appState.masukAdminName || appState.W.user;
    for (const { doc, header, targets, plateMatchedIds, lineMetaByReceiptId } of approvals) {
      for (const row of targets) {
        const before = { ...row };
        const linkedMeta = plateMatchedIds.has(String(row.id)) ? lineMetaByReceiptId.get(String(row.id)) : undefined;
        Object.assign(row, {
          ...(linkedMeta
            ? {
                noDoc: documentNumber(header),
                sjNumber: linkedMeta.sjNumber,
                poNumber: linkedMeta.poNumber,
                arrivalId: linkedMeta.arrivalId,
                inboundLineId: linkedMeta.inboundLineId,
              }
            : {}),
          inboundQty: row.qty,
          sjApprovalDocument: documentNumber(header),
          sjApprovalDate: header.tgl,
          ancanthoDone: true,
          ancanthoBy: actor,
          ancanthoAt: formatWibDateTime(),
          supplier: header.supplier,
          vehicle_plate_number: header.vehicle_plate_number,
          noPlat: header.vehicle_plate_number,
          driver_name: header.driver_name,
          driver: header.driver_name,
          po_delivery_number: row.po_delivery_number || linkedMeta?.poNumber || header.po_delivery_number,
        });
        stampUpdateMetadata(row, before, { actor });
      }
      recordAuditEvent(data, {
        module: 'SURAT_JALAN',
        action: 'SUBMIT_DONE',
        entityId: doc,
        entityLabel: doc,
        actor,
        summary: 'Submit Done dokumen ' + label(doc),
        after: { ids: targets.map((row) => row.id) },
      });
    }
    writeWarehouseData(warehouse, data);
    renderApp();
    showToast(approvals.length + ' dokumen Surat Jalan ditandai Done', 'ok');
  }

  root.querySelectorAll<HTMLButtonElement>('[data-done]').forEach((button) => {
    button.onclick = () => {
      if (button.dataset.done) submitDone([button.dataset.done]);
    };
  });

  // =========================================================================
  // MONITORING KEDATANGAN MOBIL HANDLERS
  // =========================================================================
  const arrSearchEl = root.querySelector<HTMLInputElement>('#va-arr-search');
  if (arrSearchEl) {
    arrSearchEl.addEventListener('input', () => {
      arrivalSearch = arrSearchEl.value;
      const pos = arrSearchEl.selectionStart || arrivalSearch.length;
      renderApp();
      const nextEl = root.querySelector<HTMLInputElement>('#va-arr-search');
      if (nextEl) {
        nextEl.focus();
        nextEl.setSelectionRange(pos, pos);
      }
    });
  }
  const arrStatusEl = root.querySelector<HTMLSelectElement>('#va-arr-status');
  if (arrStatusEl) {
    arrStatusEl.onchange = () => {
      arrivalStatusFilter = arrStatusEl.value;
      renderApp();
    };
  }
  const arrFromEl = root.querySelector<HTMLInputElement>('#va-arr-from');
  if (arrFromEl) {
    arrFromEl.onchange = () => {
      arrivalDateFrom = arrFromEl.value;
      renderApp();
    };
  }
  const arrToEl = root.querySelector<HTMLInputElement>('#va-arr-to');
  if (arrToEl) {
    arrToEl.onchange = () => {
      arrivalDateTo = arrToEl.value;
      renderApp();
    };
  }

  root.querySelectorAll<HTMLElement>('[data-va-toggle]').forEach((head) => {
    head.onclick = (ev) => {
      const targetEl = ev.target as HTMLElement | null;
      if (targetEl?.closest('button') && !targetEl.closest('[data-va-toggle-btn]')) return;
      const key = head.dataset.vaToggle || '';
      if (!key) return;
      if (expandedArrivalKeys.has(key)) expandedArrivalKeys.delete(key);
      else expandedArrivalKeys.add(key);
      renderApp();
    };
  });

  root.querySelectorAll<HTMLButtonElement>('[data-va-done-arrival]').forEach((btn) => {
    btn.onclick = () => {
      const key = btn.dataset.vaDoneArrival || '';
      const arr = arrivals.find((a) => a.arrivalKey === key);
      if (!arr || !arr.readySjDocKeys.length) return;
      confirmDialog(
        'Submit Done Kedatangan Mobil',
        '<p>Tandai <strong>' +
          fmtNum(arr.readySjDocKeys.length) +
          '</strong> Surat Jalan yang sudah cocok pada mobil <strong>' +
          esc(arr.vehiclePlate) +
          '</strong> sebagai Done?</p>',
        () => submitDone(arr.readySjDocKeys),
        false
      );
    };
  });

  root.querySelectorAll<HTMLButtonElement>('[data-va-create-from-plate]').forEach((btn) => {
    btn.onclick = () => {
      const plate = btn.dataset.vaCreateFromPlate || '';
      const tgl = btn.dataset.vaCreateTgl || todayISO();
      builderState = createEmptyBuilderState();
      builderState.vehiclePlate = plate;
      builderState.tgl = tgl;
      switchTab('builder');
    };
  });

  root.querySelectorAll<HTMLButtonElement>('[data-va-edit-arrival]').forEach((btn) => {
    btn.onclick = () => {
      const key = btn.dataset.vaEditArrival || '';
      const arr = arrivals.find((a) => a.arrivalKey === key);
      if (!arr) return;
      builderState = buildStateFromArrival(arr);
      switchTab('builder');
    };
  });

  root.querySelectorAll<HTMLButtonElement>('[data-va-delete-arrival]').forEach((btn) => {
    btn.onclick = () => {
      const key = btn.dataset.vaDeleteArrival || '';
      const arr = arrivals.find((a) => a.arrivalKey === key);
      if (!arr) return;
      if (arr.sjs.some((s) => s.hasAnyDone)) {
        showToast('Ada Surat Jalan pada mobil ini yang sudah Done. Batalkan Done terlebih dahulu.', 'warn');
        return;
      }
      confirmDialog(
        'Hapus Kedatangan Mobil',
        '<p>Hapus seluruh dokumen Surat Jalan pada mobil <strong>' +
          esc(arr.vehiclePlate) +
          '</strong> (' +
          fmtNum(arr.totalSj) +
          ' SJ, ' +
          fmtNum(arr.totalLines) +
          ' baris SKU)? Data penerimaan Barang Masuk yang sudah diinput Stockkeeper tetap tersimpan.</p>',
        () => {
          const latest = curData();
          const targets = filterActiveRecords(latest.inboundRegister).filter(
            (r) => getArrivalGroupKey(r) === key
          );
          if (!targets.length) {
            showToast('Data kedatangan sudah berubah.', 'warn');
            renderApp();
            return;
          }
          for (const row of targets) {
            const before = { ...row };
            stampSoftDeleteMetadata(row);
            recordAuditEvent(latest, {
              module: 'SURAT_JALAN',
              action: 'SOFT_DELETE_VEHICLE_ARRIVAL',
              entityId: row.id,
              entityLabel: arr.vehiclePlate + ' · ' + (row.sjNumber || row.noDoc || ''),
              summary: 'Hapus baris kedatangan mobil ' + arr.vehiclePlate + ' (' + (row.sku || '') + ')',
              before,
              after: row,
            });
          }
          expandedArrivalKeys.delete(key);
          writeWarehouseData(warehouse, latest);
          showToast('Kedatangan mobil ' + arr.vehiclePlate + ' dihapus', 'ok');
          renderApp();
        },
        true
      );
    };
  });

  const arrExportBtn = root.querySelector<HTMLButtonElement>('#va-arr-export-btn');
  if (arrExportBtn) {
    arrExportBtn.onclick = () => {
      if (typeof XLSX === 'undefined') {
        showToast('Excel belum siap. Coba refresh halaman.', 'warn');
        return;
      }
      if (!filteredArrivals.length) {
        showToast('Tidak ada data kedatangan mobil yang sesuai filter.', 'warn');
        return;
      }
      const book = XLSX.utils.book_new();
      const addSheet = (name: string, hdr: string[], rows: unknown[][], widths: number[]) => {
        const ws = XLSX.utils.aoa_to_sheet([hdr, ...rows]);
        ws['!cols'] = widths.map((wch) => ({ wch }));
        ws['!autofilter'] = { ref: ws['!ref'] };
        XLSX.utils.book_append_sheet(book, ws, name);
      };
      addSheet(
        'Rekap Kedatangan Mobil',
        [
          'Tanggal',
          'No. Plat',
          'Driver',
          'Supplier',
          'Jumlah SJ',
          'Jumlah PO',
          'Jumlah SKU',
          'Qty Dokumen',
          'Qty Aktual',
          'Selisih',
          'Progres (%)',
          'Status',
        ],
        filteredArrivals.map((a) => [
          a.tgl,
          a.vehiclePlate,
          a.driverName,
          a.suppliers.join(', '),
          a.totalSj,
          a.totalPo,
          a.totalLines,
          a.totalExpectedQty,
          a.totalReceivedQty,
          a.totalVariance,
          a.progressPct,
          a.statusLabel,
        ]),
        [14, 16, 22, 26, 11, 11, 11, 14, 14, 12, 12, 22]
      );
      const detailRows: unknown[][] = [];
      const diffRows: unknown[][] = [];
      for (const a of filteredArrivals) {
        for (const sj of a.sjs) {
          for (const po of sj.pos) {
            for (const ln of po.lines) {
              const pics = [...new Set(ln.receipts.map((r) => r.by).filter(Boolean))].join(', ');
              const locs = [...new Set(ln.receipts.map((r) => r.lok).filter(Boolean))].join(', ');
              const rowArr = [
                a.tgl,
                a.vehiclePlate,
                a.driverName,
                sj.supplier,
                sj.sjNumber,
                po.poNumber,
                ln.line.sku,
                ln.line.barcode,
                ln.line.nama,
                ln.expectedQty,
                ln.receivedQty,
                ln.variance,
                ln.allReceiptsDone && ln.lineStatus === 'COCOK' ? 'DONE' : ln.lineStatus,
                pics,
                locs,
              ];
              detailRows.push(rowArr);
              if (ln.variance !== 0) diffRows.push(rowArr);
            }
          }
        }
      }
      addSheet(
        'Detail SJ PO SKU',
        [
          'Tanggal',
          'No. Plat',
          'Driver',
          'Supplier',
          'No. SJ',
          'No. PO',
          'SKU',
          'Barcode',
          'Nama Barang',
          'Qty Dokumen',
          'Qty Aktual',
          'Selisih',
          'Status',
          'PIC Penerima',
          'Lokasi',
        ],
        detailRows,
        [14, 16, 20, 24, 20, 20, 15, 18, 40, 13, 13, 12, 14, 20, 18]
      );
      addSheet(
        'Selisih Penerimaan',
        [
          'Tanggal',
          'No. Plat',
          'Driver',
          'Supplier',
          'No. SJ',
          'No. PO',
          'SKU',
          'Barcode',
          'Nama Barang',
          'Qty Dokumen',
          'Qty Aktual',
          'Selisih',
          'Status',
          'PIC Penerima',
          'Lokasi',
        ],
        diffRows,
        [14, 16, 20, 24, 20, 20, 15, 18, 40, 13, 13, 12, 14, 20, 18]
      );
      XLSX.writeFile(book, 'Monitoring-Kedatangan-Mobil-' + todayISO() + '.xlsx');
    };
  }

  // =========================================================================
  // BUILDER (MULTI-SJ & MULTI-PO) HANDLERS
  // =========================================================================
  function syncBuilderFromDom() {
    if (!builderState) return;
    const plateEl = root.querySelector<HTMLInputElement>('#va-b-plate');
    const tglEl = root.querySelector<HTMLInputElement>('#va-b-tgl');
    const drvEl = root.querySelector<HTMLInputElement>('#va-b-driver');
    const supEl = root.querySelector<HTMLInputElement>('#va-b-supplier');
    const admEl = root.querySelector<HTMLInputElement>('#va-b-admin');
    const ketEl = root.querySelector<HTMLInputElement>('#va-b-ket');
    if (plateEl) builderState.vehiclePlate = normalizeVehiclePlate(plateEl.value);
    if (tglEl) builderState.tgl = tglEl.value;
    if (drvEl) builderState.driverName = drvEl.value.trim();
    if (supEl) builderState.supplier = supEl.value.trim();
    if (admEl) builderState.adminName = admEl.value.trim();
    if (ketEl) builderState.ket = ketEl.value.trim();

    builderState.sjs.forEach((sj, si) => {
      const sjNoEl = root.querySelector<HTMLInputElement>('[data-b-sj-no="' + si + '"]');
      const sjSupEl = root.querySelector<HTMLInputElement>('[data-b-sj-sup="' + si + '"]');
      if (sjNoEl) sj.sjNumber = sjNoEl.value.trim();
      if (sjSupEl) sj.supplier = sjSupEl.value.trim();
      sj.pos.forEach((po, pi) => {
        const poNoEl = root.querySelector<HTMLInputElement>('[data-b-po-no="' + si + ':' + pi + '"]');
        if (poNoEl) po.poNumber = poNoEl.value.trim();
        po.items.forEach((it, ii) => {
          const skuEl = root.querySelector<HTMLInputElement>(
            '[data-b-item-sku="' + si + ':' + pi + ':' + ii + '"]'
          );
          const qtyEl = root.querySelector<HTMLInputElement>(
            '[data-b-item-qty="' + si + ':' + pi + ':' + ii + '"]'
          );
          if (skuEl) {
            const raw = skuEl.value.trim();
            const prod = masterByCode.get(normSku(raw)) || masterByCode.get(normBarcode(raw));
            it.sku = prod ? normSku(prod.sku) : raw;
            it.barcode = prod ? normBarcode(prod.barcode) : '';
            it.nama = prod ? prod.nama : '';
          }
          if (qtyEl) {
            const qv = Number(qtyEl.value);
            it.qty = Number.isFinite(qv) && qv > 0 ? Math.floor(qv) : 0;
          }
        });
      });
    });
  }

  function updateBuilderLiveSummary() {
    if (!builderState) return;
    let poCnt = 0;
    let skuCnt = 0;
    let qtyCnt = 0;
    root.querySelectorAll<HTMLInputElement>('[data-b-item-qty]').forEach((inp) => {
      skuCnt++;
      const v = Number(inp.value);
      if (Number.isFinite(v) && v > 0) qtyCnt += Math.floor(v);
    });
    poCnt = root.querySelectorAll('[data-b-po]').length;
    const sjCnt = root.querySelectorAll('[data-b-sj]').length;
    const sumEl = root.querySelector('#va-b-live-summary');
    if (sumEl) {
      sumEl.innerHTML =
        'Total: <strong>' +
        fmtNum(sjCnt) +
        ' SJ</strong> · <strong>' +
        fmtNum(poCnt) +
        ' PO</strong> · <strong>' +
        fmtNum(skuCnt) +
        ' Baris SKU</strong> · <strong>' +
        fmtNum(qtyCnt) +
        ' PCS Dokumen</strong>';
    }
  }

  root.querySelectorAll<HTMLInputElement>('[data-b-item-sku]').forEach((inp) => {
    const refreshItemName = () => {
      const key = inp.dataset.bItemSku || '';
      const raw = inp.value.trim();
      const prod = masterByCode.get(normSku(raw)) || masterByCode.get(normBarcode(raw));
      const cell = root.querySelector('[data-b-item-name="' + key + '"]');
      if (cell) {
        if (!raw) {
          cell.innerHTML = '<span class="muted" style="font-size:12.5px">Pilih SKU/Barcode…</span>';
        } else if (prod) {
          cell.innerHTML =
            '<strong>' +
            esc(prod.nama) +
            '</strong>' +
            (prod.barcode ? '<div class="muted mono" style="font-size:11px">' + esc(prod.barcode) + '</div>' : '');
        } else {
          cell.innerHTML = '<span style="color:var(--err);font-size:11.5px">SKU/Barcode tidak ditemukan di Master</span>';
        }
      }
    };
    inp.addEventListener('input', refreshItemName);
    inp.addEventListener('change', refreshItemName);
  });

  root.querySelectorAll<HTMLInputElement>('[data-b-item-qty]').forEach((inp) => {
    inp.addEventListener('input', updateBuilderLiveSummary);
  });

  const addSjBtn = root.querySelector<HTMLButtonElement>('#va-b-add-sj');
  if (addSjBtn) {
    addSjBtn.onclick = () => {
      syncBuilderFromDom();
      builderState!.sjs.push({
        sjNumber: '',
        supplier: '',
        pos: [{ poNumber: '', items: [{ sku: '', barcode: '', nama: '', qty: 0 }] }],
      });
      renderApp();
    };
  }

  root.querySelectorAll<HTMLButtonElement>('[data-b-del-sj]').forEach((btn) => {
    btn.onclick = () => {
      syncBuilderFromDom();
      const si = Number(btn.dataset.bDelSj);
      if (builderState!.sjs.length > 1) {
        builderState!.sjs.splice(si, 1);
        renderApp();
      }
    };
  });

  root.querySelectorAll<HTMLButtonElement>('[data-b-add-po]').forEach((btn) => {
    btn.onclick = () => {
      syncBuilderFromDom();
      const si = Number(btn.dataset.bAddPo);
      builderState!.sjs[si]?.pos.push({
        poNumber: '',
        items: [{ sku: '', barcode: '', nama: '', qty: 0 }],
      });
      renderApp();
    };
  });

  root.querySelectorAll<HTMLButtonElement>('[data-b-del-po]').forEach((btn) => {
    btn.onclick = () => {
      syncBuilderFromDom();
      const [si, pi] = (btn.dataset.bDelPo || '').split(':').map(Number);
      const sj = builderState!.sjs[si];
      if (sj && sj.pos.length > 1) {
        sj.pos.splice(pi, 1);
        renderApp();
      }
    };
  });

  root.querySelectorAll<HTMLButtonElement>('[data-b-add-item]').forEach((btn) => {
    btn.onclick = () => {
      syncBuilderFromDom();
      const [si, pi] = (btn.dataset.bAddItem || '').split(':').map(Number);
      builderState!.sjs[si]?.pos[pi]?.items.push({ sku: '', barcode: '', nama: '', qty: 0 });
      renderApp();
    };
  });

  root.querySelectorAll<HTMLButtonElement>('[data-b-del-item]').forEach((btn) => {
    btn.onclick = () => {
      syncBuilderFromDom();
      const [si, pi, ii] = (btn.dataset.bDelItem || '').split(':').map(Number);
      const po = builderState!.sjs[si]?.pos[pi];
      if (po && po.items.length > 1) {
        po.items.splice(ii, 1);
        renderApp();
      }
    };
  });

  const resetBuilderBtn = root.querySelector<HTMLButtonElement>('#va-b-reset');
  if (resetBuilderBtn) {
    resetBuilderBtn.onclick = () => {
      builderState = createEmptyBuilderState();
      renderApp();
    };
  }

  const cancelEditBuilderBtn = root.querySelector<HTMLButtonElement>('#va-cancel-edit-builder');
  if (cancelEditBuilderBtn) {
    cancelEditBuilderBtn.onclick = () => {
      builderState = createEmptyBuilderState();
      switchTab('arrivals');
    };
  }

  const saveBuilderBtn = root.querySelector<HTMLButtonElement>('#va-b-save');
  if (saveBuilderBtn) {
    saveBuilderBtn.onclick = () => {
      if (warehouse !== appState.W.cur || !builderState) return;
      syncBuilderFromDom();
      const data = curData();
      const isEditing = Boolean(builderState.editingArrivalKey);
      const lockedSet = new Set(builderState.lockedSjNumbers.map(normalizeDocRef));

      // Exclude currently editable lines from duplicate check when editing
      const existingReg = Array.isArray(data.inboundRegister) ? data.inboundRegister : [];
      const res = validateVehicleArrivalDraft(
        {
          arrivalId: isEditing ? builderState.arrivalId || builderState.editingArrivalKey : undefined,
          tgl: builderState.tgl,
          vehiclePlate: builderState.vehiclePlate,
          driverName: builderState.driverName,
          supplier: builderState.supplier,
          adminName: builderState.adminName,
          ket: builderState.ket,
          sjs: builderState.sjs,
        },
        data.master,
        existingReg,
        data.masuk
      );
      if (res.ok === false) {
        showToast(res.error, 'warn');
        return;
      }

      // Check collision with locked SJs inside the same edited arrival
      if (isEditing && lockedSet.size > 0) {
        const collision = res.records.find((r) => lockedSet.has(normalizeDocRef(r.sjNumber || r.noDoc)));
        if (collision) {
          showToast(
            'No. SJ "' + (collision.sjNumber || collision.noDoc) + '" sudah berstatus Done dan terkunci.',
            'warn'
          );
          return;
        }
      }

      appState.masukAdminName = builderState.adminName;
      if (!Array.isArray(data.inboundRegister)) data.inboundRegister = [];

      if (isEditing) {
        const editKey = builderState.editingArrivalKey;
        const nextById = new Map(res.records.map((r) => [r.id, r]));
        const placedIds = new Set<string>();
        for (let i = 0; i < data.inboundRegister.length; i++) {
          const row = data.inboundRegister[i];
          if (!row || row.deleted_at) continue;
          if (getArrivalGroupKey(row) !== editKey) continue;
          const rowSj = normalizeDocRef(row.sjNumber || row.noDoc || row.po_delivery_number);
          if (lockedSet.has(rowSj)) {
            // Preserve locked Done SJ rows untouched, only align arrivalId if transitioning from legacy
            if (!row.arrivalId) row.arrivalId = res.arrivalId;
            continue;
          }
          if (nextById.has(row.id)) {
            data.inboundRegister[i] = nextById.get(row.id)!;
            placedIds.add(row.id);
          } else {
            stampSoftDeleteMetadata(row, { actor: builderState.adminName });
          }
        }
        for (const rec of res.records) {
          if (!placedIds.has(rec.id)) data.inboundRegister.push(rec);
        }
        recordAuditEvent(data, {
          module: 'SURAT_JALAN',
          action: 'UPDATE_VEHICLE_ARRIVAL',
          entityId: res.arrivalId,
          entityLabel: builderState.vehiclePlate,
          actor: builderState.adminName,
          summary:
            'Perbarui kedatangan mobil ' +
            builderState.vehiclePlate +
            ' (' +
            res.summary.sjCount +
            ' SJ, ' +
            res.summary.poCount +
            ' PO, ' +
            res.summary.lineCount +
            ' SKU, ' +
            fmtNum(res.summary.totalQty) +
            ' PCS)',
          after: {
            arrivalId: res.arrivalId,
            plate: builderState.vehiclePlate,
            ...res.summary,
          },
        });
      } else {
        data.inboundRegister.push(...res.records);
        recordAuditEvent(data, {
          module: 'SURAT_JALAN',
          action: 'CREATE_VEHICLE_ARRIVAL',
          entityId: res.arrivalId,
          entityLabel: builderState.vehiclePlate,
          actor: builderState.adminName,
          summary:
            'Buat kedatangan mobil ' +
            builderState.vehiclePlate +
            ' (' +
            res.summary.sjCount +
            ' SJ, ' +
            res.summary.poCount +
            ' PO, ' +
            res.summary.lineCount +
            ' SKU, ' +
            fmtNum(res.summary.totalQty) +
            ' PCS)',
          after: {
            arrivalId: res.arrivalId,
            plate: builderState.vehiclePlate,
            ...res.summary,
          },
        });
      }

      // Ensure supplier(s) are registered cleanly
      if (!Array.isArray(data.suppliers)) data.suppliers = [];
      const existingSups = new Set(getAllSuppliers(data));
      for (const rec of res.records) {
        const sn = normalizeSupplierName(rec.supplier);
        if (sn && !existingSups.has(sn)) {
          data.suppliers.push(sn);
          existingSups.add(sn);
        }
      }

      const savedArrivalKey = res.arrivalId;
      const savedPlate = builderState.vehiclePlate;
      writeWarehouseData(warehouse, data);
      expandedArrivalKeys.add(savedArrivalKey);
      builderState = createEmptyBuilderState();
      suratJalanTab = 'arrivals';
      renderApp();
      showToast(
        (isEditing ? 'Perubahan kedatangan mobil ' : 'Kedatangan mobil ') +
          savedPlate +
          ' tersimpan (' +
          res.summary.sjCount +
          ' SJ · ' +
          res.summary.poCount +
          ' PO · ' +
          fmtNum(res.summary.totalQty) +
          ' PCS)',
        'ok'
      );
    };
  }

  // =========================================================================
  // BULK UPLOAD EXCEL (PRESERVED)
  // =========================================================================
  const headers = [
    'No. Dokumen',
    'Tanggal Surat Jalan',
    'Supplier',
    'Plat Kendaraan',
    'Nama Pengemudi',
    'SKU',
    'Qty',
    'Nama Admin',
  ];
  const file = root.querySelector('#sj-bulk-file') as HTMLInputElement | null;
  const saveBulkBtn = root.querySelector('#sj-bulk-save') as HTMLButtonElement | null;
  const resultEl = root.querySelector('#sj-bulk-result');
  const previewEl = root.querySelector('#sj-bulk-preview');
  let uploaded: unknown[][] = [];

  function validateUpload(data) {
    const products = new Map(filterActiveRecords(data.master).map((p) => [normSku(p.sku), p]));
    const existing = filterActiveRecords(data.inboundRegister);
    const prospective = uploaded.slice(1).map((c) => ({ noDoc: c[0], tgl: parseDate(c[1]) }));
    const match = receiptKeyFor([...existing, ...prospective]);
    const done = new Set(filterActiveRecords(data.masuk).filter(isMasukAncanthoDone).map(match));
    const byDoc = new Map<string, any[]>();
    for (const line of existing) {
      const key = datedKey(line);
      if (!byDoc.has(key)) byDoc.set(key, []);
      byDoc.get(key)!.push(line);
    }
    const seen = new Set<string>();
    const docHeaders = new Map<string, string>();
    const fallbackAdmin =
      (root.querySelector<HTMLInputElement>('#va-b-admin')?.value || appState.W.user || '').trim();
    return uploaded.slice(1).flatMap((cells, index) => {
      if (!cells.some((cell) => String(cell ?? '').trim())) return [];
      const [number, date, supplier, plate, driver, skuRaw, quantity] = cells;
      const noDoc = documentNumber({ noDoc: number });
      const tgl = parseDate(date);
      const doc = datedKey({ noDoc, tgl });
      const lines = byDoc.get(doc) || [];
      const admin = String(uploaded[0].length < 8 ? fallbackAdmin : cells[7] ?? '').trim();
      const sku = normSku(skuRaw);
      const qty = Number(quantity);
      const header = validateSuratJalanHeader({
        tgl,
        supplier,
        po_delivery_number: noDoc,
        vehicle_plate_number: plate,
        driver_name: driver,
      });
      const key = JSON.stringify([doc, sku]);
      let error = header.ok === false ? header.error : '';
      const signature = header.ok ? JSON.stringify(header.data) : '';
      if (!error && (!admin || admin.length > 120)) error = 'Isi Nama Admin (maks. 120 karakter)';
      if (!error && !products.has(sku)) error = 'SKU tidak ditemukan di Master Barang';
      if (!error && !(qty > 0 && Number.isSafeInteger(qty))) error = 'Qty harus bilangan bulat positif';
      if (!error && done.has(doc)) error = 'Dokumen sudah Done';
      if (!error && (seen.has(key) || lines.some((r) => normSku(r.sku) === sku)))
        error = 'No. Dokumen, tanggal dan SKU sudah ada';
      if (!error && docHeaders.has(doc) && docHeaders.get(doc) !== signature)
        error = 'Data header berbeda untuk nomor dan tanggal yang sama';
      if (
        !error &&
        header.ok &&
        lines.some((r) =>
          [r.tgl, r.supplier, r.vehicle_plate_number || r.noPlat, r.driver_name || r.driver].some(
            (v, i) =>
              String(v || '').trim() !==
              [header.data.tgl, header.data.supplier, header.data.vehicle_plate_number, header.data.driver_name][i]
          )
        )
      )
        error = 'Header berbeda dari surat jalan yang tersimpan';
      seen.add(key);
      if (header.ok && !docHeaders.has(doc)) docHeaders.set(doc, signature);
      return [
        {
          index: index + 2,
          doc: noDoc,
          tgl,
          admin,
          driver: header.ok ? header.data.driver_name : driver,
          plate: header.ok ? header.data.vehicle_plate_number : plate,
          sku,
          qty,
          header,
          product: products.get(sku),
          error,
        },
      ];
    });
  }

  function paintUpload(data) {
    const rows = validateUpload(data);
    const errors = rows.filter((row) => row.error).length;
    if (saveBulkBtn) saveBulkBtn.disabled = !rows.length || errors > 0;
    if (resultEl) resultEl.textContent = rows.length + ' baris · ' + errors + ' perlu diperbaiki';
    if (previewEl) {
      previewEl.innerHTML =
        '<table><thead><tr><th>Baris</th><th>No. Dokumen</th><th>Tanggal SJ</th><th>Nama Pengemudi</th><th>No. Plat</th><th>Nama Admin</th><th>SKU</th><th>Qty</th><th>Validasi</th></tr></thead><tbody>' +
        rows
          .map(
            (row) =>
              '<tr><td>' +
              row.index +
              '</td><td>' +
              esc(row.doc) +
              '</td><td>' +
              esc(row.tgl) +
              '</td><td>' +
              esc(row.driver || '—') +
              '</td><td>' +
              esc(row.plate || '—') +
              '</td><td>' +
              esc(row.admin) +
              '</td><td>' +
              esc(row.sku) +
              '</td><td>' +
              esc(row.qty) +
              '</td><td>' +
              esc(row.error || 'Siap') +
              '</td></tr>'
          )
          .join('') +
        '</tbody></table>';
    }
    return rows;
  }

  const bulkTplBtn = root.querySelector<HTMLButtonElement>('#sj-bulk-template');
  if (bulkTplBtn) {
    bulkTplBtn.onclick = () => {
      if (typeof XLSX === 'undefined') {
        showToast('Excel belum siap. Coba refresh halaman.', 'warn');
        return;
      }
      const book = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([headers]), 'Surat Jalan');
      XLSX.writeFile(book, 'Template-Bulk-Surat-Jalan.xlsx');
    };
  }

  if (file) {
    file.onchange = async () => {
      uploaded = [];
      if (saveBulkBtn) saveBulkBtn.disabled = true;
      if (previewEl) previewEl.innerHTML = '';
      if (resultEl) resultEl.textContent = '';
      const selected = file.files?.[0];
      if (!selected) return;
      try {
        const bytes = await selected.arrayBuffer();
        if (file.files?.[0] !== selected || !file.isConnected) return;
        const book = XLSX.read(bytes, { type: 'array', raw: true });
        const rows = XLSX.utils.sheet_to_json(book.Sheets[book.SheetNames[0]], {
          header: 1,
          blankrows: true,
        }) as unknown[][];
        const expected = rows[0]?.length === 7 ? headers.slice(0, 7) : headers;
        if (
          !expected.every((title, i) => String(rows[0]?.[i] ?? '').trim().toLowerCase() === title.toLowerCase())
        ) {
          if (resultEl) resultEl.textContent = 'Susunan kolom belum sesuai template.';
          return;
        }
        uploaded = rows;
        paintUpload(curData());
      } catch {
        if (resultEl) resultEl.textContent = 'File gagal dibaca. Gunakan template Excel atau CSV.';
      }
    };
  }

  if (saveBulkBtn) {
    saveBulkBtn.onclick = () => {
      if (warehouse !== appState.W.cur) return;
      const data = curData();
      const rows = paintUpload(data);
      if (!rows.length || rows.some((row) => row.error)) return;
      const added = rows.flatMap((row) =>
        row.header.ok && row.product
          ? [
              {
                ...buildSuratJalanRecord({ ...row.header.data, qty: row.qty }, row.product),
                created_by: row.admin,
                updated_by: row.admin,
              },
            ]
          : []
      );
      if (added.length !== rows.length) return;
      data.inboundRegister = [...(data.inboundRegister || []), ...added];
      recordAuditEvent(data, {
        module: 'SURAT_JALAN',
        action: 'BULK_UPLOAD',
        entityLabel: 'Bulk Upload Surat Jalan',
        summary: 'Upload ' + added.length + ' baris Surat Jalan',
        after: { ids: added.map((row) => row.id) },
      });
      writeWarehouseData(warehouse, data);
      suratJalanTab = 'arrivals';
      renderApp();
      showToast(added.length + ' baris Surat Jalan disimpan', 'ok');
    };
  }

  // =========================================================================
  // TAB 3 (LIST PER DOKUMEN SJ) HANDLERS — PRESERVED
  // =========================================================================
  const find = root.querySelector('#sj-find') as HTMLInputElement;
  const kind = root.querySelector('#sj-date-kind') as HTMLSelectElement;
  const from = root.querySelector('#sj-date-from') as HTMLInputElement;
  const to = root.querySelector('#sj-date-to') as HTMLInputElement;
  const statusButtons = root.querySelectorAll('[data-sj-status]') as NodeListOf<HTMLButtonElement>;
  const daily = root.querySelector('#sj-daily') as HTMLElement;
  const recap = root.querySelector('#sj-recap') as HTMLButtonElement;
  const bulkApproval = root.querySelector('#sj-bulk-done') as HTMLButtonElement;

  function filteredDailyRows() {
    const query = find.value.trim().toLowerCase();
    const dailyTotals = new Map<
      string,
      { date: string; sku: string; name: string; sj: number; masuk: number; hasSj: boolean; hasMasuk: boolean }
    >();
    for (const [source, side] of [
      [register, 'sj'],
      [receipts, 'masuk'],
    ] as const) {
      for (const row of source) {
        const date = parseDate(row.tgl);
        const sku = normSku(row.sku || row.barcode);
        if (!date || !sku) continue;
        if (
          query &&
          ![documentNumber(row), sku, String(row.nama || '')].some((value) =>
            value.toLowerCase().includes(query)
          )
        )
          continue;
        const key = JSON.stringify([date, sku]);
        const total = dailyTotals.get(key) || {
          date,
          sku,
          name: row.nama || sku,
          sj: 0,
          masuk: 0,
          hasSj: false,
          hasMasuk: false,
        };
        total[side] += Number(row.qty || 0);
        if (side === 'sj') total.hasSj = true;
        else total.hasMasuk = true;
        dailyTotals.set(key, total);
      }
    }
    return [...dailyTotals.values()]
      .filter(
        (row) =>
          (!from.value || row.date >= from.value) &&
          (!to.value || row.date <= to.value) &&
          (kind.value !== 'sj' || row.hasSj) &&
          (kind.value !== 'receipt' || row.hasMasuk)
      )
      .sort((a, b) => b.date.localeCompare(a.date) || a.name.localeCompare(b.name));
  }

  function selectedDocuments(): string[] {
    return Array.from((root as HTMLElement).querySelectorAll<HTMLInputElement>('[data-sj-select]:checked'))
      .map((check) => check.closest<HTMLTableRowElement>('[data-sj-doc]'))
      .flatMap((row) => (row && !row.hidden && row.dataset.sjDoc ? [row.dataset.sjDoc] : []));
  }

  function updateBulkApproval() {
    const count = selectedDocuments().length;
    bulkApproval.disabled = !count;
    bulkApproval.textContent = 'Bulk Submit Done (' + count + ')';
  }

  function filterDocuments() {
    const query = find.value.trim().toLowerCase();
    let visible = 0;
    const counts = { review: 0, waiting: 0, ready: 0, resolved: 0, all: 0 };
    (root as HTMLElement).querySelectorAll<HTMLTableRowElement>('[data-sj-doc]').forEach((row) => {
      const doc = row.dataset.sjDoc!;
      const detail = row.nextElementSibling as HTMLTableRowElement;
      const items = [...detail.querySelectorAll<HTMLTableRowElement>('[data-sj-item]')];
      const docMatch = Boolean(
        query &&
          (JSON.parse(doc)[0].toLowerCase().includes(query) ||
            (row.cells[1]?.textContent || '').toLowerCase().includes(query))
      );
      const productMatch = items.map((item) =>
        [item.cells[0].textContent, item.cells[1].textContent].some((value) =>
          value?.toLowerCase().includes(query)
        )
      );
      const dates = [
        ...(kind.value === 'receipt' ? [] : sjDates.get(doc) || []),
        ...(kind.value === 'sj' ? [] : receiptDates.get(doc) || []),
      ];
      const dateMatch =
        (!from.value && !to.value) ||
        dates.some((date) => (!from.value || date >= from.value) && (!to.value || date <= to.value));
      const queue = row.dataset.sjQueue as keyof typeof counts;
      const filterMatch = dateMatch && (!query || docMatch || productMatch.some(Boolean));
      if (filterMatch) {
        counts[queue]++;
        counts.all++;
      }
      row.hidden = !filterMatch || (documentStatusFilter !== 'all' && queue !== documentStatusFilter);
      const check = row.querySelector<HTMLInputElement>('[data-sj-select]');
      if (check && row.hidden) check.checked = false;
      const button = row.querySelector('[data-sj-detail]')!;
      detail.hidden = row.hidden || button.getAttribute('aria-expanded') !== 'true';
      items.forEach((item, index) => {
        item.hidden = Boolean(query && !docMatch && !productMatch[index]);
      });
      if (!row.hidden) visible++;
    });
    statusButtons.forEach((button) => {
      const key = button.dataset.sjStatus as keyof typeof counts;
      const active = key === documentStatusFilter;
      button.classList.toggle('btn-primary', active);
      button.setAttribute('aria-pressed', String(active));
      button.querySelector('span')!.textContent = '(' + fmtNum(counts[key]) + ')';
    });
    updateBulkApproval();
    if (!daily.hidden) {
      daily.innerHTML =
        '<table><thead><tr><th>Tanggal</th><th>SKU</th><th>Produk</th><th>Qty SJ</th><th>Qty Masuk</th><th>Gap (Masuk − SJ)</th></tr></thead><tbody>' +
        (filteredDailyRows()
          .map(
            (row) =>
              '<tr><td>' +
              esc(row.date.split('-').reverse().join('/')) +
              '</td><td>' +
              esc(row.sku) +
              '</td><td>' +
              esc(row.name) +
              '</td><td>' +
              fmtNum(row.sj) +
              '</td><td>' +
              fmtNum(row.masuk) +
              '</td><td>' +
              (row.masuk > row.sj ? '+' : '') +
              fmtNum(row.masuk - row.sj) +
              '</td></tr>'
          )
          .join('') || '<tr><td colspan="6">Tidak ada produk yang cocok.</td></tr>') +
        '</tbody></table>';
    }
    root.querySelector('#sj-filter-count')!.textContent = visible
      ? visible + ' dokumen ditemukan'
      : 'Tidak ada dokumen yang cocok.';
  }

  root.querySelectorAll('[data-sj-select]').forEach((check) => {
    check.addEventListener('click', (event) => event.stopPropagation());
    check.addEventListener('change', updateBulkApproval);
  });
  bulkApproval.onclick = () => {
    const selected = selectedDocuments();
    if (
      selected.length &&
      window.confirm('Tandai ' + selected.length + ' Surat Jalan yang sudah selesai diproses di Ancantho?')
    ) {
      submitDone(selected);
    }
  };
  statusButtons.forEach((button) => {
    button.onclick = () => {
      documentStatusFilter = button.dataset.sjStatus!;
      filterDocuments();
    };
  });
  recap.onclick = () => {
    daily.hidden = !daily.hidden;
    recap.setAttribute('aria-expanded', String(!daily.hidden));
    filterDocuments();
  };
  [find, kind, from, to].forEach((input) => input.addEventListener('input', filterDocuments));
  filterDocuments();

  (root as HTMLElement).querySelector<HTMLButtonElement>('#sj-export')!.onclick = () => {
    if (typeof XLSX === 'undefined') {
      showToast('Excel belum siap. Coba refresh halaman.', 'warn');
      return;
    }
    const visible = [...(root as HTMLElement).querySelectorAll<HTMLTableRowElement>('[data-sj-doc]')].filter(
      (row) => !row.hidden
    );
    if (!visible.length && !filteredDailyRows().length) {
      showToast('Tidak ada dokumen yang cocok dengan filter.', 'warn');
      return;
    }
    const selected = new Map(
      visible.map((row) => [
        row.dataset.sjDoc,
        new Set(
          [...row.nextElementSibling!.querySelectorAll<HTMLTableRowElement>('[data-sj-item]')]
            .filter((item) => !item.hidden)
            .map((item) => item.cells[0].textContent || '')
        ),
      ])
    );
    const included = (key) => (row) => selected.get(key(row))?.has(normSku(row.sku || row.barcode));
    const sortDate = (a, b) => String(a.tgl || '').localeCompare(String(b.tgl || ''));
    const book = XLSX.utils.book_new();
    function sheet(name, hdr, rows, widths) {
      const ws = XLSX.utils.aoa_to_sheet([hdr, ...rows]);
      ws['!cols'] = widths.map((wch) => ({ wch }));
      ws['!autofilter'] = { ref: ws['!ref'] };
      XLSX.utils.book_append_sheet(book, ws, name);
    }
    sheet(
      'Surat Jalan',
      [
        'Tanggal Surat Jalan',
        'No. SJ',
        'No. PO',
        'SKU',
        'Nama Barang',
        'Qty SJ',
        'Supplier',
        'Plat',
        'Pengemudi',
        'Nama Admin Penginput',
        'Keterangan',
      ],
      register
        .filter(included(datedKey))
        .sort(sortDate)
        .map((r) => [
          r.tgl,
          r.sjNumber || documentNumber(r),
          r.poNumber || r.po_delivery_number || '',
          r.sku,
          r.nama,
          Number(r.qty || 0),
          r.supplier,
          r.vehicle_plate_number || r.noPlat,
          r.driver_name || r.driver,
          r.created_by || '',
          r.ket || '',
        ]),
      [20, 20, 20, 15, 42, 12, 24, 16, 22, 22, 36]
    );
    sheet(
      'Barang Masuk',
      ['Tanggal Barang Masuk', 'No. SJ', 'No. PO', 'SKU', 'Nama Barang', 'Qty Masuk', 'Lokasi', 'Keterangan'],
      receipts
        .filter(included(receiptKey))
        .sort(sortDate)
        .map((r) => [
          r.tgl,
          r.sjNumber || documentNumber(r),
          r.poNumber || r.po_delivery_number || '',
          r.sku,
          r.nama,
          Number(r.qty || 0),
          r.lok,
          r.ket || '',
        ]),
      [20, 20, 20, 15, 42, 13, 18, 36]
    );
    const differences: unknown[][] = [];
    for (const [doc, skus] of selected) {
      for (const [sku, item] of docs.get(doc!) || []) {
        if (!skus.has(sku) || item.received === item.expected) continue;
        differences.push([
          JSON.parse(doc!)[0],
          sku,
          item.nama,
          [...(sjDates.get(doc!) || [])].sort().join(', '),
          [...(receiptDates.get(doc!) || [])].sort().join(', '),
          item.expected,
          item.received,
          Math.max(0, item.expected - item.received),
          Math.max(0, item.received - item.expected),
        ]);
      }
    }
    sheet(
      'Selisih',
      [
        'No. Dokumen',
        'SKU',
        'Nama Barang',
        'Tanggal Surat Jalan',
        'Tanggal Barang Masuk',
        'Qty SJ',
        'Qty Masuk',
        'Kurang',
        'Lebih',
      ],
      differences,
      [22, 15, 45, 24, 25, 12, 13, 12, 12]
    );
    sheet(
      'Gap Produk Harian',
      ['Tanggal', 'SKU', 'Produk', 'Qty SJ', 'Qty Masuk', 'Gap (Masuk - SJ)'],
      filteredDailyRows().map((row) => [row.date, row.sku, row.name, row.sj, row.masuk, row.masuk - row.sj]),
      [16, 16, 45, 13, 13, 22]
    );
    XLSX.writeFile(book, 'Rekap-Surat-Jalan-' + todayISO() + '.xlsx');
  };

  root.querySelectorAll('[data-sj-detail]').forEach((button) => {
    const row = button.closest('tr')!;
    row.addEventListener('click', (event) => {
      if (!(event.target as HTMLElement).closest('button')) (button as HTMLButtonElement).click();
    });
    (button as HTMLButtonElement).onclick = () => {
      const detail = row.nextElementSibling as HTMLTableRowElement;
      detail.hidden = !detail.hidden;
      button.setAttribute('aria-expanded', String(!detail.hidden));
    };
  });

  function editableDocument(doc: string) {
    if (appState.W.cur !== warehouse) return;
    const data = curData();
    const match = receiptKeyFor(filterActiveRecords(data.inboundRegister));
    if (filterActiveRecords(data.masuk).some((r) => match(r) === doc && isMasukAncanthoDone(r))) {
      showToast('Batalkan status Done sebelum mengoreksi surat jalan ini.', 'warn');
      return;
    }
    const lines = filterActiveRecords(data.inboundRegister).filter((r) => datedKey(r) === doc);
    if (lines.length) return { data, lines };
    showToast('Surat jalan sudah berubah. Buka ulang daftar.', 'warn');
  }

  root.querySelectorAll<HTMLButtonElement>('[data-sj-delete]').forEach((button) => {
    button.onclick = () => {
      const doc = button.dataset.sjDelete!;
      if (
        !window.confirm(
          'Hapus Surat Jalan ' + label(doc) + ' beserta semua baris SKU? Barang Masuk tetap tercatat.'
        )
      )
        return;
      const current = editableDocument(doc);
      if (!current) return;
      for (const row of current.lines) {
        const before = { ...row };
        stampSoftDeleteMetadata(row);
        recordAuditEvent(current.data, {
          module: 'SURAT_JALAN',
          action: 'SOFT_DELETE',
          entityId: row.id,
          entityLabel: label(doc),
          summary: 'Hapus baris Surat Jalan ' + label(doc),
          before,
          after: row,
        });
      }
      writeWarehouseData(warehouse, current.data);
      renderApp();
      showToast('Surat Jalan dihapus', 'ok');
    };
  });

  root.querySelectorAll<HTMLButtonElement>('[data-sj-edit]').forEach((button) => {
    button.onclick = () => {
      const doc = button.dataset.sjEdit!;
      const current = editableDocument(doc);
      if (!current) return;
      const original = JSON.stringify(current.lines);
      const first = current.lines[0];
      const dialog = document.createElement('dialog');
      dialog.className = 'card';
      dialog.style.cssText = 'width:min(94vw,760px);max-height:85vh;overflow:auto';
      const attr = (value) => 'value="' + esc(value ?? '') + '"';
      const field = (name, lbl, type = 'text', attrs = '') =>
        '<label class="field">' + lbl + '<input class="input" name="' + name + '" type="' + type + '" required ' + attrs + ' /></label>';
      dialog.innerHTML =
        '<h2>Edit Surat Jalan</h2><form><div class="form-grid">' +
        field('doc', 'No. Dokumen (SJ)', 'text', attr(documentNumber(first)) + ' maxlength="128"') +
        field('tgl', 'Tanggal Surat Jalan', 'date', attr(first.tgl)) +
        field('supplier', 'Supplier', 'text', attr(first.supplier)) +
        field('plate', 'Plat Kendaraan', 'text', attr(first.vehicle_plate_number || first.noPlat)) +
        field('driver', 'Nama Pengemudi', 'text', attr(first.driver_name || first.driver)) +
        '<label class="field">Keterangan (opsional)<textarea name="ket" class="input" maxlength="500">' +
        esc(first.ket || '') +
        '</textarea></label></div>' +
        '<p>Jika nomor dokumen diubah, cocokkan juga No. Dokumen di Barang Masuk.</p>' +
        '<div class="table-wrap"><table><thead><tr><th>PO</th><th>SKU</th><th>Qty Surat Jalan</th><th>Aksi</th></tr></thead><tbody>' +
        current.lines
          .map(
            (row) =>
              '<tr><td class="mono">' +
              esc(row.poNumber || row.po_delivery_number || '—') +
              '</td><td>' +
              esc(row.sku) +
              ' · ' +
              esc(row.nama) +
              '</td><td><input class="input" type="number" min="1" step="1" required aria-label="Qty ' +
              esc(row.sku) +
              '" data-sj-qty ' +
              attr(row.qty) +
              '></td><td><button type="button" class="btn btn-sm btn-danger" data-remove-sku aria-pressed="false">Hapus SKU</button></td></tr>'
          )
          .join('') +
        '</tbody></table></div><button type="button" class="btn" data-cancel>Batal</button> ' +
        '<button class="btn btn-primary">Simpan Perubahan</button></form>';
      root.append(dialog);
      dialog.onclose = () => dialog.remove();
      dialog.querySelector<HTMLButtonElement>('[data-cancel]')!.onclick = () => dialog.close();
      const editor = dialog.querySelector('form')!;
      const removeButtons = Array.from(dialog.querySelectorAll<HTMLButtonElement>('[data-remove-sku]'));
      const removed = new Set<number>();
      removeButtons.forEach((rmBtn, index) => {
        rmBtn.onclick = () => {
          if (!removed.delete(index)) {
            if (removed.size === removeButtons.length - 1) {
              showToast('Sisakan satu SKU atau gunakan Hapus di Daftar Surat Jalan.', 'warn');
              return;
            }
            removed.add(index);
          }
          const marked = removed.has(index);
          rmBtn.textContent = marked ? 'Urungkan hapus' : 'Hapus SKU';
          rmBtn.setAttribute('aria-pressed', String(marked));
          rmBtn.closest('tr')!.querySelector<HTMLInputElement>('[data-sj-qty]')!.disabled = marked;
        };
      });
      editor.onsubmit = (event) => {
        event.preventDefault();
        const latest = editableDocument(doc);
        if (!latest || JSON.stringify(latest.lines) !== original) {
          showToast('Data berubah. Buka ulang editor.', 'warn');
          return;
        }
        const values = new FormData(editor);
        const nextDoc = documentNumber({ noDoc: values.get('doc') });
        const header = validateSuratJalanHeader({
          tgl: values.get('tgl'),
          supplier: values.get('supplier'),
          noDoc: nextDoc,
          po_delivery_number: nextDoc,
          vehicle_plate_number: values.get('plate'),
          driver_name: values.get('driver'),
        });
        if (header.ok === false) {
          showToast(header.error, 'warn');
          return;
        }
        const target = datedKey(header.data);
        const others = filterActiveRecords(latest.data.inboundRegister).filter((r) => datedKey(r) !== doc);
        const resolve = receiptKeyFor([...others, header.data]);
        if (
          target !== doc &&
          (others.some((r) => datedKey(r) === target) ||
            filterActiveRecords(latest.data.masuk).some((r) => isMasukAncanthoDone(r) && resolve(r) === target))
        ) {
          showToast('Nomor dokumen pada tanggal tersebut sudah dipakai atau Done.', 'warn');
          return;
        }
        const quantities = Array.from(dialog.querySelectorAll<HTMLInputElement>('[data-sj-qty]'), (input) =>
          Number(input.value)
        );
        if (quantities.some((qty, index) => !removed.has(index) && (!Number.isSafeInteger(qty) || qty <= 0))) {
          showToast('Qty harus bilangan bulat positif.', 'warn');
          return;
        }
        latest.lines.forEach((row, index) => {
          const before = { ...row };
          if (removed.has(index)) {
            stampSoftDeleteMetadata(row);
            recordAuditEvent(latest.data, {
              module: 'SURAT_JALAN',
              action: 'SOFT_DELETE',
              entityId: row.id,
              entityLabel: label(doc),
              summary: 'Hapus SKU ' + row.sku + ' dari Surat Jalan ' + label(doc),
              before,
              after: row,
            });
            return;
          }
          const preservedPo = row.poNumber || (row.po_delivery_number !== row.noDoc ? row.po_delivery_number : '') || nextDoc;
          Object.assign(
            row,
            buildSuratJalanRecord(
              {
                ...header.data,
                arrivalId: row.arrivalId,
                sjNumber: nextDoc,
                poNumber: preservedPo,
                noDoc: nextDoc,
                po_delivery_number: preservedPo,
                qty: quantities[index],
              },
              row,
              row
            ),
            { ket: String(values.get('ket') || '').trim().slice(0, 500) }
          );
          recordAuditEvent(latest.data, {
            module: 'SURAT_JALAN',
            action: 'UPDATE',
            entityId: row.id,
            entityLabel: nextDoc,
            summary: 'Koreksi Surat Jalan ' + label(doc),
            before,
            after: row,
          });
        });
        writeWarehouseData(warehouse, latest.data);
        dialog.close();
        renderApp();
        showToast('Surat Jalan diperbarui', 'ok');
      };
      dialog.showModal();
    };
  });
}

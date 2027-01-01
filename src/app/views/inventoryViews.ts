import { filterActiveRecords, getCurrentActorName, recordAuditEvent, stampCreateMetadata } from '../core/auditTimestamp.ts';
import { computeStockForMode, computeWarehouseAnalysis, findMasterByBarcode, findMasterBySku } from '../core/stockEngine.ts';
import { isWarehouseHydrated, readWarehouseData, writeWarehouseData } from '../core/warehouseRegistry.ts';
import { openCameraScanner } from '../services/scannerService.ts';
import { appState, renderApp } from '../state/store.ts';
import { showToast, iconSvg, openCopyTSV, openInlineFormPanel, openSkuDetailModal, openSkuLocationBreakdownModal, pageHeaderHtml } from '../ui/feedback.ts';
import { getEffectiveRole } from '../ui/rbac.ts';
import { addDaysISO, classifyExpiry, stockKey, buildMasterLookups, esc, fmtNum, inferProductCategory, normBarcode, normLoc, normSku, uid, todayISO } from '../utils/format.ts';
import { byId, debounceFn, targetEl } from '../utils/dom.ts';
import { registerUiCacheClearer } from '../../cloudBridge.ts';

async function triggerLazyExcelExport(): Promise<void> {
  const { exportAllDatabaseExcel } = await import('../services/xlsxService.ts');
  exportAllDatabaseExcel();
}

function canUseServerStockEndpoints(): boolean {
  return Boolean(
    window.__sgpCloud &&
      window.__sgpCloud.warehouse &&
      window.__sgpCloud.warehouse.getStockActive &&
      window.__sgpCloud.warehouse.getAllStockSku &&
      window.__sgpCloud.warehouse.getAllWarehousesMatrix &&
      appState.sharedSyncState.storageMode !== 'firestore' &&
      Number(appState.sharedSyncState.revision || 0) > 0 &&
      !appState.sharedSyncState.pending &&
      !appState.sharedSyncState.dirty
  );
}

const STOCK_ACTIVE_SELECTIVE_FIELDS = [
  'key',
  'lok',
  'barcode',
  'sku',
  'nama',
  'kategori',
  'qty',
  'lastAtWib',
  'lastBy',
  'exp',
  'expLabel',
  'expBadgeCls',
];

const ALL_STOCK_SKU_SELECTIVE_FIELDS = [
  'groupKey',
  'sku',
  'barcodes',
  'barcodeDisplay',
  'nama',
  'kategori',
  'totalQty',
  'locationCount',
  'statusKey',
  'statusLabel',
  'statusCls',
  'isInvalidSku',
  'lastAtWib',
  'lastBy',
];

const stokActiveClientCache = new Map<string, any>();
const allStockSkuClientCache = new Map<string, any>();
const matrixClientCache = new Map<string, any>();

export function clearInventoryViewCaches(): void {
  stokActiveClientCache.clear();
  allStockSkuClientCache.clear();
  matrixClientCache.clear();
}

registerUiCacheClearer(clearInventoryViewCaches);

function setBoundedCache(map: Map<string, any>, key: string, value: any, max = 40): void {
  if (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

var INVALID_SKU_TOKENS = new Set(['NULL', 'UNDEFINED', 'NAN', 'N/A', 'NA', 'NONE', 'KOSONG', 'TIDAK ADA', 'INVALID', '-', '--']);

export function isValidSkuCode(rawSku: any): boolean {
  var s = normSku(rawSku);
  if (!s) return false;
  if (/^[-_.\/\\]+$/.test(s)) return false;
  if (INVALID_SKU_TOKENS.has(s.toUpperCase())) return false;
  return true;
}

export function getStokStatusMeta(qty: number, minThresh: number) {
  var q = Number(qty || 0);
  if (q < 0) return { key: 'minus', label: 'Minus', badgeCls: 'badge-err' };
  if (q === 0) return { key: 'kosong', label: 'Kosong', badgeCls: 'badge-neutral' };
  if (q <= Number(minThresh || 0)) return { key: 'menipis', label: 'Menipis', badgeCls: 'badge-warn' };
  return { key: 'ada', label: 'Aman', badgeCls: 'badge-ok' };
}

export interface StokFilterOptions {
  stokFilter?: string;
  categoryFilter?: string;
  query?: string;
}

export function filterStokRowsGlobal(rows: any[], d: any, an: any, opts?: StokFilterOptions): any[] {
  var stokFilter = (opts && opts.stokFilter) || 'all';
  var categoryFilter = (opts && opts.categoryFilter) || '';
  var rawQuery = String((opts && opts.query) || '').trim().toUpperCase();
  var minThresh = Number((d && d.min) || 0);
  var expMap = (an && an.skuExpMap) || Object.create(null);

  return (rows || []).slice().sort(function (a, b) {
    var c = String(a.lok || '').localeCompare(String(b.lok || ''));
    return c !== 0 ? c : String(a.nama || a.sku || '').localeCompare(String(b.nama || b.sku || ''));
  }).filter(function (r) {
    var qty = Number(r.qty || 0);
    if (stokFilter === 'ada' && !(qty > 0)) return false;
    if (stokFilter === 'menipis' && !(qty > 0 && qty <= minThresh)) return false;
    if (stokFilter === 'kosong' && qty !== 0) return false;
    if (stokFilter === 'minus' && !(qty < 0)) return false;
    if (categoryFilter && (r.kategori || 'Lainnya') !== categoryFilter) return false;
    if (!rawQuery) return true;

    var statusMeta = getStokStatusMeta(qty, minThresh);
    var eb = expMap[normSku(r.sku)];
    var expText = eb ? ((eb.exp || '') + ' ' + ((eb.expInfo && eb.expInfo.label) || '')) : 'TANPA EXPIRE -';
    var fields = [
      String(r.lok || ''),
      String(r.barcode || ''),
      String(r.sku || ''),
      String(r.nama || ''),
      String(r.kategori || 'Lainnya'),
      expText,
      String(qty),
      fmtNum(qty),
      statusMeta.label,
      String(r.lastAtWib || ''),
      String(r.lastBy || '')
    ];

    return fields.some(function (f) {
      return f.toUpperCase().indexOf(rawQuery) >= 0;
    });
  });
}

export interface AllStockSkuRow {
  groupKey: string;
  sku: string;
  barcodes: string[];
  barcodeDisplay: string;
  nama: string;
  kategori: string;
  totalQty: number;
  locationCount: number;
  statusKey: string;
  statusLabel: string;
  statusCls: string;
  isInvalidSku: boolean;
  lastAtWib: string;
  lastBy: string;
  locations: Array<{ lok: string; sku: string; nama: string; qty: number }>;
}

export function buildAllStockPerSkuRows(d: any, an: any): AllStockSkuRow[] {
  var lookups = buildMasterLookups(filterActiveRecords((d && d.master) || []));
  var minThresh = Number((d && d.min) || 0);
  var groupMap: Record<string, {
    groupKey: string;
    sku: string;
    barcodeSet: Set<string>;
    nama: string;
    kategori: string;
    totalQty: number;
    isInvalidSku: boolean;
    lastAtMs: number;
    lastAtWib: string;
    lastBy: string;
    locMap: Record<string, { lok: string; sku: string; nama: string; qty: number }>;
  }> = Object.create(null);

  var sourceRows = (an && Array.isArray(an.rows)) ? an.rows : [];
  sourceRows.forEach(function (r: any, idx: number) {
    var ns = normSku(r && r.sku);
    var nb = normBarcode(r && r.barcode);
    var lok = normLoc(r && r.lok);
    var qty = Number((r && r.qty) || 0);
    var valid = isValidSkuCode(ns);
    var gKey = valid ? ('SKU:' + ns) : ('INVALID:' + String((r && r.key) || idx));

    var masterHit = (valid && lookups.bySku[ns]) || (nb && lookups.byBc[nb]) || null;
    var resolvedNama = String((r && r.nama) || (masterHit && masterHit.nama) || '').trim();
    var resolvedKat = (r && r.kategori) || inferProductCategory(resolvedNama, masterHit && masterHit.kategori);

    if (!groupMap[gKey]) {
      groupMap[gKey] = {
        groupKey: gKey,
        sku: valid ? ns : (ns || '(SKU Kosong)'),
        barcodeSet: new Set<string>(),
        nama: resolvedNama,
        kategori: resolvedKat,
        totalQty: 0,
        isInvalidSku: !valid,
        lastAtMs: 0,
        lastAtWib: '',
        lastBy: '',
        locMap: Object.create(null)
      };
    }

    var grp = groupMap[gKey];
    if (nb) grp.barcodeSet.add(nb);
    if (masterHit && normBarcode(masterHit.barcode) && !grp.barcodeSet.size) {
      grp.barcodeSet.add(normBarcode(masterHit.barcode));
    }
    if (!grp.nama && resolvedNama) grp.nama = resolvedNama;
    if ((!grp.kategori || grp.kategori === 'Lainnya') && resolvedKat && resolvedKat !== 'Lainnya') {
      grp.kategori = resolvedKat;
    }
    if (r && r.lastAtWib && Number(r.lastAtMs || 0) >= grp.lastAtMs) {
      grp.lastAtMs = Number(r.lastAtMs || 0);
      grp.lastAtWib = String(r.lastAtWib);
      if (r.lastBy) grp.lastBy = String(r.lastBy);
    }

    grp.totalQty += qty;

    if (lok) {
      if (!grp.locMap[lok]) {
        grp.locMap[lok] = {
          lok: lok,
          sku: grp.sku,
          nama: grp.nama || resolvedNama || '-',
          qty: 0
        };
      }
      grp.locMap[lok].qty += qty;
      if ((!grp.locMap[lok].nama || grp.locMap[lok].nama === '-') && resolvedNama) {
        grp.locMap[lok].nama = resolvedNama;
      }
    }
  });

  return Object.keys(groupMap).map(function (k) {
    var grp = groupMap[k];
    var barcodes = Array.from(grp.barcodeSet).sort();
    var barcodeDisplay = barcodes.length === 0
      ? '-'
      : (barcodes.length === 1 ? barcodes[0] : (barcodes[0] + ' (+' + (barcodes.length - 1) + ')'));

    var allLocEntries = Object.keys(grp.locMap).map(function (lk) {
      var entry = grp.locMap[lk];
      return {
        lok: entry.lok,
        sku: entry.sku,
        nama: entry.nama || grp.nama || '-',
        qty: entry.qty
      };
    });

    var nonZeroLocs = allLocEntries.filter(function (locRow) { return locRow.qty !== 0; });
    var visibleLocs = (nonZeroLocs.length > 0 ? nonZeroLocs : allLocEntries).sort(function (a, b) {
      if (b.qty !== a.qty) return b.qty - a.qty;
      return a.lok.localeCompare(b.lok);
    });

    var positiveLocCount = allLocEntries.filter(function (locRow) { return locRow.qty > 0; }).length;
    var nonZeroLocCount = nonZeroLocs.length;
    var locationCount = positiveLocCount > 0 ? positiveLocCount : (grp.totalQty < 0 ? nonZeroLocCount : 0);

    var statusMeta = getStokStatusMeta(grp.totalQty, minThresh);

    return {
      groupKey: grp.groupKey,
      sku: grp.sku,
      barcodes: barcodes,
      barcodeDisplay: barcodeDisplay,
      nama: grp.nama || '-',
      kategori: grp.kategori || 'Lainnya',
      totalQty: grp.totalQty,
      locationCount: locationCount,
      statusKey: statusMeta.key,
      statusLabel: statusMeta.label,
      statusCls: statusMeta.badgeCls,
      isInvalidSku: grp.isInvalidSku,
      lastAtWib: grp.lastAtWib || '-',
      lastBy: grp.lastBy || '',
      locations: visibleLocs
    };
  });
}

export function filterAndSortAllStockSkuRows(
  skuRows: AllStockSkuRow[],
  d: any,
  opts?: { query?: string; statusFilter?: string; sortBy?: string }
): AllStockSkuRow[] {
  var rawQuery = String((opts && opts.query) || '').trim().toUpperCase();
  var statusFilter = (opts && opts.statusFilter) || 'all';
  var sortBy = (opts && opts.sortBy) || 'qty_desc';
  var minThresh = Number((d && d.min) || 0);

  return (skuRows || []).filter(function (row) {
    if (statusFilter === 'ada' && !(row.totalQty > 0)) return false;
    if (statusFilter === 'menipis' && !(row.totalQty > 0 && row.totalQty <= minThresh)) return false;
    if (statusFilter === 'kosong' && row.totalQty !== 0) return false;
    if (statusFilter === 'minus' && !(row.totalQty < 0)) return false;
    if (!rawQuery) return true;

    var fields = [row.sku, row.nama, row.lastAtWib, row.lastBy].concat(row.barcodes || []);
    return fields.some(function (f) {
      return String(f || '').toUpperCase().indexOf(rawQuery) >= 0;
    });
  }).slice().sort(function (a, b) {
    if (sortBy === 'qty_asc') {
      if (a.totalQty !== b.totalQty) return a.totalQty - b.totalQty;
      return a.sku.localeCompare(b.sku);
    }
    if (sortBy === 'nama_asc') {
      var nc = a.nama.localeCompare(b.nama);
      return nc !== 0 ? nc : a.sku.localeCompare(b.sku);
    }
    if (sortBy === 'sku_asc') {
      return a.sku.localeCompare(b.sku);
    }
    // default qty_desc
    if (b.totalQty !== a.totalQty) return b.totalQty - a.totalQty;
    return a.sku.localeCompare(b.sku);
  });
}

function buildPaginationSlice<T>(items: T[], page: number, pageSize: number) {
  var safeSize = Math.max(10, Number(pageSize || 50));
  var totalItems = items.length;
  var totalPages = Math.max(1, Math.ceil(totalItems / safeSize));
  var currentPage = Math.min(Math.max(1, Number(page || 1)), totalPages);
  var startIdx = (currentPage - 1) * safeSize;
  var endIdx = Math.min(startIdx + safeSize, totalItems);
  return {
    pageItems: items.slice(startIdx, endIdx),
    currentPage: currentPage,
    totalPages: totalPages,
    totalItems: totalItems,
    pageSize: safeSize,
    startNum: totalItems === 0 ? 0 : startIdx + 1,
    endNum: endIdx
  };
}

function buildPaginationBarHtml(
  prefix: string,
  meta: { currentPage: number; totalPages: number; totalItems: number; pageSize: number; startNum: number; endNum: number }
) {
  var pageNums: Array<number | '...'> = [];
  if (meta.totalPages <= 7) {
    for (var i = 1; i <= meta.totalPages; i++) pageNums.push(i);
  } else {
    pageNums.push(1);
    if (meta.currentPage > 3) pageNums.push('...');
    var startP = Math.max(2, meta.currentPage - 1);
    var endP = Math.min(meta.totalPages - 1, meta.currentPage + 1);
    for (var p = startP; p <= endP; p++) pageNums.push(p);
    if (meta.currentPage < meta.totalPages - 2) pageNums.push('...');
    pageNums.push(meta.totalPages);
  }

  return '<div class="pagination-bar" id="' + prefix + '-pagination-bar">' +
    '<div class="pagination-info muted">Menampilkan <strong class="num">' + fmtNum(meta.startNum) + '–' + fmtNum(meta.endNum) + '</strong> dari <strong class="num">' + fmtNum(meta.totalItems) + '</strong> data</div>' +
    '<div class="pagination-controls">' +
    '<label class="pagination-size-wrap muted" for="' + prefix + '-page-size">Baris: ' +
    '<select id="' + prefix + '-page-size" class="input pagination-size-select">' +
    [25, 50, 100, 200].map(function (sz) {
      return '<option value="' + sz + '"' + (meta.pageSize === sz ? ' selected' : '') + '>' + sz + '</option>';
    }).join('') +
    '</select></label>' +
    '<div class="pagination-btns">' +
    '<button type="button" class="btn btn-sm" data-' + prefix + '-page="' + (meta.currentPage - 1) + '"' + (meta.currentPage <= 1 ? ' disabled' : '') + '>‹ Prev</button>' +
    pageNums.map(function (pn) {
      if (pn === '...') return '<span class="pagination-ellipsis">…</span>';
      return '<button type="button" class="btn btn-sm' + (pn === meta.currentPage ? ' btn-primary' : '') + '" data-' + prefix + '-page="' + pn + '">' + pn + '</button>';
    }).join('') +
    '<button type="button" class="btn btn-sm" data-' + prefix + '-page="' + (meta.currentPage + 1) + '"' + (meta.currentPage >= meta.totalPages ? ' disabled' : '') + '>Next ›</button>' +
    '</div></div></div>';
}

// === HALAMAN 7: STOK ===
let showStockExpiry = false;
let stockExpiryFilter = 'all';

function removeActiveStock(warehouse: string, selected: any, triggerEl?: HTMLElement | null) {
  if (!selected || getEffectiveRole() !== 'super_admin' || warehouse !== appState.W.cur) return;
  const {lok, sku, barcode, qty} = selected;
  openInlineFormPanel({
    anchor: triggerEl || null,
    fallbackContainer: document.getElementById('view-root') || document.body,
    groupScope: triggerEl?.closest<HTMLElement>('.card') || document.getElementById('view-root') || document.body,
    panelKey: 'remove-stock-' + warehouse + '-' + lok + '-' + sku,
    mode: 'table-row',
    tone: 'danger',
    danger: true,
    title: 'Hapus Stok Aktif (Penyesuaian ke 0 PCS)',
    subtitle: 'Tindakan khusus Super Admin. Riwayat transaksi sebelumnya tetap tersimpan di Audit Log.',
    metaItems: [
      { label: 'Gudang / Lokasi', value: warehouse + ' / ' + lok, mono: true },
      { label: 'SKU', value: String(sku || '-'), mono: true },
      { label: 'Nama Produk', value: String(selected.nama || '-') },
      { label: 'Perubahan Saldo', value: fmtNum(qty) + ' PCS → 0 PCS', mono: true },
    ],
    impact: 'Saldo stok aktif pada lokasi ini akan disesuaikan menjadi 0 PCS melalui transaksi penyesuaian otomatis. Riwayat transaksi tetap utuh.',
    impactTone: 'err',
    fieldLabel: 'Alasan Penghapusan Stok (wajib, 1–300 karakter)',
    fieldType: 'textarea',
    placeholder: 'Jelaskan alasan penghapusan stok aktif (mis. hasil verifikasi fisik kosong / salah input lama)…',
    required: true,
    minLength: 1,
    maxLength: 300,
    confirmLabel: 'Konfirmasi Hapus Stok',
    onSubmit: (reasonText) => {
      if (warehouse !== appState.W.cur || getEffectiveRole() !== 'super_admin' ||
          !isWarehouseHydrated(warehouse) || !navigator.onLine || appState.sharedSyncState.pending || appState.sharedSyncState.dirty) {
        throw new Error('Pastikan gudang aktif, online, dan sudah tersinkron sebelum menghapus stok.');
      }
      const data = readWarehouseData(warehouse);
      const current = computeStockForMode(data)[stockKey(lok,sku,barcode)];
      const tgl = todayISO();
      if (!current || !Number.isSafeInteger(qty) || !qty || current.qty !== qty || (data.cutoff && tgl < data.cutoff)) {
        throw new Error('Saldo atau periode stok berubah. Cek ulang baris sebelum menghapus.');
      }
      const actor = getCurrentActorName();
      const collection = qty > 0 ? 'keluar' : 'masuk';
      const tx = stampCreateMetadata({
        id:uid(), tgl, lok, sku, barcode, nama:current.nama, qty:Math.abs(qty), by:actor,
        n:1, ancanthoDone:true, stockRemoval:true, removalBalance:qty,
        ket:'Hapus Stok Aktif · ' + reasonText
      }, {actor});
      (data[collection] ||= []).push(tx);
      recordAuditEvent(data, {module:'STOK', action:'HAPUS_STOK_AKTIF', entityId:tx.id, entityLabel:sku,
        actor, summary:tx.ket + ' · ' + lok + ' · ' + sku + ' · ' + qty + ' → 0',
        before:{lok,sku,barcode,qty}, after:{lok,sku,barcode,qty:0,transactionId:tx.id}});
      writeWarehouseData(warehouse,data);
      renderApp();
      showToast('Koreksi stok dikirim untuk sinkronisasi.', 'ok');
    },
  });
}

export function renderStok(root, d, an) {
  var canViewStockHistory = getEffectiveRole() !== 'stockkeeper';
  var activeViewTab = appState.stokViewTab === 'sku' ? 'sku' : 'lokasi';

  var catSet = new Set<string>();
  (an && an.rows ? an.rows : []).forEach(function (r) {
    if (r.kategori) catSet.add(r.kategori);
  });
  var allCats = Array.from(catSet).sort(function (a, b) { return a.localeCompare(b); });
  if (appState.stokCategoryFilter && allCats.indexOf(appState.stokCategoryFilter) < 0) appState.stokCategoryFilter = '';

  const expiryButton = '<button type="button" class="seg-btn" id="stock-expiry-open">Cek Expiry</button>';
  var viewSwitcherHtml = '<div class="seg-group" role="tablist" aria-label="Tampilan Stock Aktif">' +
    '<button type="button" class="seg-btn' + (activeViewTab === 'lokasi' ? ' active' : '') + '" data-stok-view="lokasi">Stok Per Lokasi</button>' +
    '<button type="button" class="seg-btn' + (activeViewTab === 'sku' ? ' active' : '') + '" data-stok-view="sku">ALL STOCK PER SKU</button>' +
    expiryButton + '</div>';

  var html = pageHeaderHtml(
    canViewStockHistory ? 'Stok Gudang' : 'Stok Aktif',
    activeViewTab === 'sku'
      ? 'Akumulasi total stok per SKU dari seluruh lokasi penyimpanan gudang aktif.'
      : 'Posisi stok terkini per lokasi dan SKU (' + (d.mode === 'all' ? 'Snapshot ALL STOCK + baru' : 'Mutasi sejak ' + d.cutoff) + ').',
    viewSwitcherHtml
  );

  if (appState.sharedSyncState.inFlight && !appState.sharedSyncState.initialCloudLoaded) {
    html += '<div class="inline-alert info" style="margin-bottom:14px">Sedang memuat &amp; menyinkronkan data stok terbaru dari server…</div>';
  }
  if (appState.sharedSyncState.lastError) {
    html += '<div class="inline-alert warn" style="margin-bottom:14px">Info Sinkronisasi: ' + esc(appState.sharedSyncState.lastError) + '</div>';
  }

  if (showStockExpiry) {
    const batches = (an.batchRows || []).map(batch => ({
      batch,
      info: classifyExpiry(batch.exp, 7),
      stock: an.stockMap[stockKey(batch.lok, batch.sku, batch.barcode)]?.qty || 0
    })).filter(row => row.stock > 0 && row.info.isAlert &&
      (stockExpiryFilter === 'all' || (row.info.status === 'expired') === (stockExpiryFilter === 'expired')));
    root.innerHTML = pageHeaderHtml('Cek Expiry', 'Lihat batch dengan stok di rak yang sudah expired atau akan expired dalam kurang dari 7 bulan.',
      '<button type="button" class="btn btn-sm" id="stock-expiry-back">Kembali ke Stok Aktif</button>') +
      '<div class="card"><div class="field" style="max-width:260px;margin-bottom:14px"><label for="stock-expiry-filter">Status Expiry</label><select class="input" id="stock-expiry-filter">' +
      '<option value="all">Semua peringatan</option><option value="expired">Sudah Expired</option><option value="soon">Kurang dari 7 Bulan</option></select></div>' +
      '<div class="table-wrap"><table><thead><tr><th>Lokasi</th><th>SKU / Barcode</th><th>Barang</th><th>Batch</th><th>Expiry Date</th><th class="right">Stok Rak</th><th>Status Expiry</th></tr></thead><tbody>' +
      (batches.map(({batch,info,stock}) => '<tr><td><span class="masuk-loc-pill">' + esc(batch.lok) + '</span></td><td class="mono">' + esc(batch.sku) + ' / ' +
        esc(batch.barcode || '—') + '</td><td>' + esc(batch.nama) + '</td><td class="mono">' + esc(batch.batch || '—') +
        '</td><td class="num">' + esc(batch.exp) + '</td><td class="right num"><strong>' + fmtNum(stock) + '</strong></td><td><span class="badge ' + info.badgeCls +
        '">' + esc(info.label) + '</span></td></tr>').join('') ||
        '<tr><td colspan="7" class="muted" style="text-align:center;padding:24px">Tidak ada stok yang cocok dengan status ini.</td></tr>') + '</tbody></table></div></div>';
    const filter = byId('stock-expiry-filter');
    filter.value = stockExpiryFilter;
    filter.onchange = () => { stockExpiryFilter = filter.value; renderApp(); };
    byId('stock-expiry-back').onclick = () => { showStockExpiry = false; renderApp(); };
    return;
  }
  function wireExpiryButton() {
    byId('stock-expiry-open').onclick = () => { showStockExpiry = true; renderApp(); };
  }

  try {
    if (activeViewTab === 'sku') {
      var widSku = appState.W.cur || 'gp1';
      var useServerSku = canUseServerStockEndpoints();
      var skuQueryKey = function () {
        return [
          widSku,
          appState.sharedSyncState.revision,
          appState.stokDataVersion,
          appState.stokSkuPage,
          appState.stokPageSize,
          appState.stokSkuFilter,
          appState.stokSkuSort,
          appState.searchState.stokSku.trim(),
        ].join('|');
      };

      var cachedServerSku = useServerSku ? allStockSkuClientCache.get(skuQueryKey()) : null;
      var localSkuRowsCache: AllStockSkuRow[] | null = null;
      var getLocalSkuRows = function () {
        if (!localSkuRowsCache) localSkuRowsCache = buildAllStockPerSkuRows(d, an);
        return localSkuRowsCache;
      };

      var getFilteredSkuListLocal = function () {
        return filterAndSortAllStockSkuRows(getLocalSkuRows(), d, {
          query: appState.searchState.stokSku,
          statusFilter: appState.stokSkuFilter,
          sortBy: appState.stokSkuSort
        });
      };

      var buildSkuTbodyHtml = function (pageRows: any[], startOffset: number, emptyHint?: string) {
        if (pageRows.length === 0) {
          return '<tr><td colspan="9" class="muted" style="text-align:center;padding:28px">' +
            (emptyHint || 'Tidak ada SKU yang cocok dengan pencarian atau filter.') +
            '</td></tr>';
        }
        return pageRows.map(function (r, idx) {
          var statusCell = '<span class="badge ' + r.statusCls + '">' + esc(r.statusLabel) + '</span>' +
            (r.isInvalidSku ? ' <span class="badge badge-err">SKU Invalid</span>' : '');
          return '<tr>' +
            '<td class="num muted">' + fmtNum(startOffset + idx + 1) + '</td>' +
            '<td class="mono"><strong>' + esc(r.sku) + '</strong></td>' +
            '<td class="mono">' + esc(r.barcodeDisplay) + '</td>' +
            '<td><div><strong>' + esc(r.nama) + '</strong></div><div class="muted" style="font-size:11.5px">' + esc(r.kategori) + '</div></td>' +
            '<td class="right num"><strong>' + fmtNum(r.totalQty) + '</strong></td>' +
            '<td class="right num"><span class="badge badge-neutral">' + fmtNum(r.locationCount) + ' Lokasi</span></td>' +
            '<td>' + statusCell + '</td>' +
            '<td class="mono ts-cell"><div>' + esc(r.lastAtWib || '-') + '</div>' + (r.lastBy ? '<div class="muted" style="font-size:11px">' + esc(r.lastBy) + '</div>' : '') + '</td>' +
            '<td class="right"><button type="button" class="btn btn-sm" data-sku-breakdown-key="' + esc(r.groupKey) + '">Detail</button></td>' +
            '</tr>';
        }).join('');
      };

      var initialSkuRows: any[];
      var initialSkuTotalItems: number;
      var initialSkuTotalQty: number;
      var initialSkuPaged: { currentPage: number; totalPages: number; totalItems: number; pageSize: number; startNum: number; endNum: number };
      if (cachedServerSku) {
        initialSkuRows = cachedServerSku.items || [];
        initialSkuTotalItems = Number(cachedServerSku.totalItems || 0);
        initialSkuTotalQty = Number(cachedServerSku.totalQty || 0);
        var cPage = Number(cachedServerSku.page || 1);
        var cLimit = Number(cachedServerSku.limit || appState.stokPageSize || 50);
        var cStart = initialSkuTotalItems === 0 ? 0 : (cPage - 1) * cLimit + 1;
        var cEnd = Math.min(cPage * cLimit, initialSkuTotalItems);
        initialSkuPaged = {
          currentPage: cPage,
          totalPages: Number(cachedServerSku.totalPages || 1),
          totalItems: initialSkuTotalItems,
          pageSize: cLimit,
          startNum: cStart,
          endNum: cEnd
        };
      } else {
        var filteredSku = getFilteredSkuListLocal();
        initialSkuTotalItems = filteredSku.length;
        initialSkuTotalQty = filteredSku.reduce(function (s, r) { return s + r.totalQty; }, 0);
        var localPaged = buildPaginationSlice(filteredSku, appState.stokSkuPage, appState.stokPageSize);
        initialSkuRows = localPaged.pageItems;
        initialSkuPaged = localPaged;
      }
      appState.stokSkuPage = initialSkuPaged.currentPage;

      html += '<div class="card">' +
        '<div class="field" style="margin-bottom:12px">' +
        '<label for="search-stok-sku">Cari SKU, Barcode, atau Nama Barang (ALL STOCK PER SKU)</label>' +
        '<div class="scan-row">' +
        '<div class="search-wrap" style="max-width:none;flex:1">' +
        '<input id="search-stok-sku" type="search" class="input" placeholder="Ketik SKU, barcode, atau nama barang…" value="' + esc(appState.searchState.stokSku) + '" autocomplete="off" />' +
        '<span class="search-kbd">/</span>' +
        '</div>' +
        '<button type="button" class="btn btn-sm" id="stok-sku-search-clear"' + (appState.searchState.stokSku ? '' : ' style="display:none"') + '>Hapus Cari</button>' +
        '<button type="button" class="btn" id="stok-sku-cam-btn">Kamera</button>' +
        '</div></div>' +
        '<div class="toolbar">' +
        '<select id="stok-sku-sort" class="input filter-select" aria-label="Urutkan total stok SKU">' +
        '<option value="qty_desc"' + (appState.stokSkuSort === 'qty_desc' ? ' selected' : '') + '>Total Stok Tertinggi</option>' +
        '<option value="qty_asc"' + (appState.stokSkuSort === 'qty_asc' ? ' selected' : '') + '>Total Stok Terendah</option>' +
        '<option value="nama_asc"' + (appState.stokSkuSort === 'nama_asc' ? ' selected' : '') + '>Nama Barang (A–Z)</option>' +
        '<option value="sku_asc"' + (appState.stokSkuSort === 'sku_asc' ? ' selected' : '') + '>SKU (A–Z)</option>' +
        '</select>' +
        '<div class="seg-group" role="tablist">' +
        '<button type="button" class="seg-btn' + (appState.stokSkuFilter === 'all' ? ' active' : '') + '" data-sskf="all">Semua</button>' +
        '<button type="button" class="seg-btn' + (appState.stokSkuFilter === 'ada' ? ' active' : '') + '" data-sskf="ada">Ada Stok</button>' +
        '<button type="button" class="seg-btn' + (appState.stokSkuFilter === 'menipis' ? ' active' : '') + '" data-sskf="menipis">Menipis (≤' + fmtNum(d.min) + ')</button>' +
        '<button type="button" class="seg-btn' + (appState.stokSkuFilter === 'kosong' ? ' active' : '') + '" data-sskf="kosong">Kosong</button>' +
        '<button type="button" class="seg-btn' + (appState.stokSkuFilter === 'minus' ? ' active' : '') + '" data-sskf="minus">Minus</button>' +
        '</div>' +
        (canViewStockHistory ? '<button type="button" class="btn" id="copy-stok-sku-btn">Salin ke Sheets</button>' : '') +
        '<button type="button" class="btn" id="stok-export-xlsx-btn">' + iconSvg('download') + '<span>Download Excel (.xlsx)</span></button>' +
        '</div>' +
        '<div id="stok-sku-summary-bar" class="muted" style="font-size:12.5px;margin-bottom:10px">' +
        'Total SKU Unik: <strong class="num">' + fmtNum(initialSkuTotalItems) + '</strong> · Akumulasi Total Stok: <strong class="num">' + fmtNum(initialSkuTotalQty) + ' PCS</strong>' +
        (appState.searchState.stokSku.trim() ? ' · Kata kunci: <strong>' + esc(appState.searchState.stokSku.trim()) + '</strong>' : '') +
        '</div>' +
        '<div class="table-wrap"><table><thead><tr>' +
        '<th style="width:52px">No</th><th>SKU</th><th>Barcode</th><th>Nama Barang</th><th class="right">Total Stok</th><th class="right">Jumlah Lokasi</th><th>Status</th><th>Update Terakhir (WIB)</th><th class="right">Detail</th>' +
        '</tr></thead><tbody id="stok-sku-table-body">' +
        buildSkuTbodyHtml(
          initialSkuRows,
          initialSkuPaged.startNum > 0 ? initialSkuPaged.startNum - 1 : 0,
          an.rows.length === 0 ? 'Belum ada data stok aktif di gudang ini.' : undefined
        ) +
        '</tbody></table></div>' +
        buildPaginationBarHtml('stok-sku', initialSkuPaged) +
        '</div>';

      root.innerHTML = html;

      var skuMapByKey: Record<string, any> = Object.create(null);
      initialSkuRows.forEach(function (item) { if (item && item.groupKey) skuMapByKey[item.groupKey] = item; });

      var paintSkuViewData = function (
        pageRows: any[],
        meta: { currentPage: number; totalPages: number; totalItems: number; pageSize: number; startNum: number; endNum: number },
        totalQty: number
      ) {
        pageRows.forEach(function (item) { if (item && item.groupKey) skuMapByKey[item.groupKey] = item; });
        var tbody = byId('stok-sku-table-body');
        if (tbody) tbody.innerHTML = buildSkuTbodyHtml(pageRows, meta.startNum > 0 ? meta.startNum - 1 : 0);

        var summary = byId('stok-sku-summary-bar');
        if (summary) {
          summary.innerHTML = 'Total SKU Unik: <strong class="num">' + fmtNum(meta.totalItems) + '</strong> · Akumulasi Total Stok: <strong class="num">' + fmtNum(totalQty) + ' PCS</strong>' +
            (appState.searchState.stokSku.trim() ? ' · Kata kunci: <strong>' + esc(appState.searchState.stokSku.trim()) + '</strong>' : '');
        }

        var oldPag = byId('stok-sku-pagination-bar');
        if (oldPag) {
          oldPag.outerHTML = buildPaginationBarHtml('stok-sku', meta);
          bindSkuPaginationEvents();
        }

        var clr = byId('stok-sku-search-clear');
        if (clr) clr.style.display = appState.searchState.stokSku ? '' : 'none';
      };

      var fetchServerSkuPage = async function () {
        if (!canUseServerStockEndpoints() || appState.currentTab !== 'stok' || appState.stokViewTab !== 'sku') return;
        var reqKey = skuQueryKey();
        var cached = allStockSkuClientCache.get(reqKey);
        if (cached) {
          var cStart = cached.totalItems === 0 ? 0 : (cached.page - 1) * cached.limit + 1;
          var cEnd = Math.min(cached.page * cached.limit, cached.totalItems);
          paintSkuViewData(cached.items || [], {
            currentPage: cached.page,
            totalPages: cached.totalPages,
            totalItems: cached.totalItems,
            pageSize: cached.limit,
            startNum: cStart,
            endNum: cEnd
          }, Number(cached.totalQty || 0));
          return;
        }
        try {
          var res = await window.__sgpCloud.warehouse.getAllStockSku({
            warehouseId: widSku,
            page: appState.stokSkuPage,
            limit: appState.stokPageSize,
            status: appState.stokSkuFilter,
            sort: appState.stokSkuSort,
            q: appState.searchState.stokSku.trim(),
            includeLocations: false,
            fields: ALL_STOCK_SKU_SELECTIVE_FIELDS
          }, appState.appAuthToken || null);
          setBoundedCache(allStockSkuClientCache, reqKey, res);
          if (reqKey !== skuQueryKey() || appState.currentTab !== 'stok' || appState.stokViewTab !== 'sku') return;
          appState.stokSkuPage = Number(res.page || 1);
          var startN = res.totalItems === 0 ? 0 : (res.page - 1) * res.limit + 1;
          var endN = Math.min(res.page * res.limit, res.totalItems);
          paintSkuViewData(res.items || [], {
            currentPage: res.page,
            totalPages: res.totalPages,
            totalItems: res.totalItems,
            pageSize: res.limit,
            startNum: startN,
            endNum: endN
          }, Number(res.totalQty || 0));
        } catch {
          // Fallback to local slice gracefully
        }
      };

      var updateSkuTableInPlace = function () {
        if (canUseServerStockEndpoints()) {
          var reqKey = skuQueryKey();
          if (allStockSkuClientCache.has(reqKey)) {
            void fetchServerSkuPage();
            return;
          }
        }
        var latestFiltered = getFilteredSkuListLocal();
        var latestTotal = latestFiltered.reduce(function (s, r) { return s + r.totalQty; }, 0);
        var paged = buildPaginationSlice(latestFiltered, appState.stokSkuPage, appState.stokPageSize);
        appState.stokSkuPage = paged.currentPage;
        paintSkuViewData(paged.pageItems, paged, latestTotal);
        if (canUseServerStockEndpoints()) void fetchServerSkuPage();
      };

      var debouncedSkuSearch = debounceFn(function () {
        updateSkuTableInPlace();
      }, 250);

      var bindSkuPaginationEvents = function () {
        byId('stok-sku-page-size')?.addEventListener('change', function (e) {
          appState.stokPageSize = Number(targetEl(e).value || 50);
          appState.stokSkuPage = 1;
          updateSkuTableInPlace();
        });
        root.querySelectorAll('[data-stok-sku-page]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            var nextP = Number(btn.getAttribute('data-stok-sku-page') || 1);
            if (isNaN(nextP) || nextP < 1) return;
            appState.stokSkuPage = nextP;
            updateSkuTableInPlace();
          });
        });
      };

      wireExpiryButton();
    root.querySelectorAll('[data-stok-view]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          appState.stokViewTab = btn.getAttribute('data-stok-view') === 'sku' ? 'sku' : 'lokasi';
          renderApp();
        });
      });

      byId('stok-sku-table-body')?.addEventListener('click', async function (e) {
        var btn = (e.target as Element | null)?.closest('[data-sku-breakdown-key]');
        if (!btn) return;
        var gKey = btn.getAttribute('data-sku-breakdown-key') || '';
        var item = skuMapByKey[gKey];
        if (!item) return;
        if (!Array.isArray(item.locations) && canUseServerStockEndpoints()) {
          try {
            var detailRes = await window.__sgpCloud.warehouse.getAllStockSku({
              warehouseId: widSku,
              groupKey: gKey,
              page: 1,
              limit: 10,
              includeLocations: true
            }, appState.appAuthToken || null);
            var hit = detailRes && Array.isArray(detailRes.items) ? detailRes.items[0] : null;
            if (hit) {
              skuMapByKey[gKey] = hit;
              openSkuLocationBreakdownModal(hit as any, canViewStockHistory);
              return;
            }
          } catch {
            // fallback to local calculation below
          }
        }
        if (!Array.isArray(item.locations)) {
          var localHit = getLocalSkuRows().find(function (x) { return x.groupKey === gKey; });
          if (localHit) item = localHit;
        }
        openSkuLocationBreakdownModal(item, canViewStockHistory);
      });

      byId('search-stok-sku')?.addEventListener('input', function (e) {
        appState.searchState.stokSku = targetEl(e).value;
        appState.stokSkuPage = 1;
        var clr = byId('stok-sku-search-clear');
        if (clr) clr.style.display = appState.searchState.stokSku ? '' : 'none';
        debouncedSkuSearch();
      });

      byId('stok-sku-search-clear')?.addEventListener('click', function () {
        debouncedSkuSearch.cancel();
        appState.searchState.stokSku = '';
        appState.stokSkuPage = 1;
        var s = byId('search-stok-sku') as HTMLInputElement | null;
        if (s) { s.value = ''; s.focus(); }
        updateSkuTableInPlace();
      });

      byId('stok-sku-sort')?.addEventListener('change', function (e) {
        appState.stokSkuSort = (targetEl(e).value as any) || 'qty_desc';
        appState.stokSkuPage = 1;
        updateSkuTableInPlace();
      });

      root.querySelectorAll('[data-sskf]').forEach(function (b) {
        b.addEventListener('click', function () {
          appState.stokSkuFilter = b.getAttribute('data-sskf') || 'all';
          appState.stokSkuPage = 1;
          renderApp();
        });
      });

      byId('stok-sku-cam-btn')?.addEventListener('click', function () {
        openCameraScanner(function (code) {
          var nb = normBarcode(code);
          var ns = normSku(code);
          var activeM = filterActiveRecords(d.master);
          var m = findMasterByBarcode(activeM, nb) || findMasterBySku(activeM, ns);
          appState.searchState.stokSku = (m && (m.sku || m.barcode)) || code;
          appState.stokSkuPage = 1;
          renderApp();
        });
      });

      byId('copy-stok-sku-btn')?.addEventListener('click', function () {
        var latestFiltered = getFilteredSkuListLocal();
        openCopyTSV('Salin ALL STOCK PER SKU', ['No', 'SKU', 'Barcode', 'Nama Barang', 'Total Stok', 'Jumlah Lokasi', 'Status', 'Update Terakhir (WIB)', 'Diubah Oleh'], latestFiltered.map(function (r, idx) {
          return [idx + 1, r.sku, r.barcodes.join(', ') || '-', r.nama, r.totalQty, r.locationCount, r.statusLabel, r.lastAtWib || '-', r.lastBy || '-'];
        }));
      });

      byId('stok-export-xlsx-btn')?.addEventListener('click', function () { void triggerLazyExcelExport(); });
      bindSkuPaginationEvents();
      if (useServerSku && !cachedServerSku && !isWarehouseHydrated(widSku)) {
        void fetchServerSkuPage();
      }
      return;
    }

    // === TAB DEFAULT: STOK PER LOKASI ===
    var widLok = appState.W.cur || 'gp1';
    var useServerLok = canUseServerStockEndpoints() && !isWarehouseHydrated(widLok);
    var lokQueryKey = function () {
      return [
        widLok,
        appState.sharedSyncState.revision,
        appState.stokDataVersion,
        appState.stokPage,
        appState.stokPageSize,
        appState.stokFilter,
        appState.stokCategoryFilter,
        appState.searchState.stok.trim(),
      ].join('|');
    };

    var getFilteredStokRows = function () {
      return filterStokRowsGlobal(an.rows, d, an, {
        stokFilter: appState.stokFilter,
        categoryFilter: appState.stokCategoryFilter,
        query: appState.searchState.stok
      });
    };

    const stockWarehouse = appState.W.cur;
    let displayedRows: any[] = [];
    var buildStokTbodyHtml = function (list: any[]) {
      displayedRows = list;
      if (list.length === 0) {
        return '<tr><td colspan="' + (canViewStockHistory ? '9' : '8') + '" class="muted" style="text-align:center;padding:28px">' +
          ((an && an.rows && an.rows.length === 0) ? 'Belum ada data stok aktif di gudang ini.' : 'Tidak ada barang dengan kata kunci atau filter tersebut.') +
          '</td></tr>';
      }
      return list.map(function (r, rowIndex) {
        var minThresh = Number(d.min || 0);
        var statusMeta = getStokStatusMeta(r.qty, minThresh);
        var badge = '<span class="badge ' + statusMeta.badgeCls + '">' + esc(statusMeta.label) + '</span>';
        var expCell = '<span class="muted">-</span>';
        if (r.expLabel !== undefined && r.exp) {
          expCell = '<span class="badge ' + esc(r.expBadgeCls || 'badge-neutral') + '">' + esc(r.exp) + ' · ' + esc(r.expLabel) + '</span>';
        } else {
          var eb = an.skuExpMap[normSku(r.sku)];
          if (eb) {
            expCell = '<span class="badge ' + eb.expInfo.badgeCls + '">' + esc(eb.exp) + ' · ' + esc(eb.expInfo.label) + '</span>';
          }
        }
        return '<tr>' +
          '<td><span class="masuk-loc-pill">' + esc(r.lok) + '</span></td>' +
          '<td class="mono">' + esc(r.barcode || '-') + '</td>' +
          '<td class="mono">' + esc(r.sku) + '</td>' +
          '<td><div><strong>' + esc(r.nama || '-') + '</strong></div><div class="muted" style="font-size:11.5px">' + esc(r.kategori || 'Lainnya') + '</div></td>' +
          '<td>' + expCell + '</td>' +
          '<td class="right num"><strong>' + fmtNum(r.qty) + '</strong></td>' +
          '<td>' + badge + '</td>' +
          '<td class="mono ts-cell"><div>' + esc(r.lastAtWib || '-') + '</div>' + (r.lastBy ? '<div class="muted" style="font-size:11px">' + esc(r.lastBy) + '</div>' : '') + '</td>' +
          (canViewStockHistory ? '<td class="right"><button type="button" class="btn btn-sm" data-stok-detail-sku="' + esc(r.sku) + '" data-stok-detail-bc="' + esc(r.barcode || '') + '">Riwayat</button>' +
            (getEffectiveRole() === 'super_admin' && r.qty !== 0
              ? ' <button type="button" class="btn btn-sm btn-danger" data-remove-stock="' + rowIndex + '">Hapus</button>' : '') +
            '</td>' : '') +
          '</tr>';
      }).join('');
    };

    var cachedServerLok = useServerLok ? stokActiveClientCache.get(lokQueryKey()) : null;
    var rows: any[] = [];
    var initialTotalItems: number;
    var totalShownQty: number;
    var initialPageItems: any[];
    var stokPaged: { currentPage: number; totalPages: number; totalItems: number; pageSize: number; startNum: number; endNum: number };

    if (cachedServerLok) {
      initialPageItems = cachedServerLok.items || [];
      initialTotalItems = Number(cachedServerLok.totalItems || 0);
      totalShownQty = Number(cachedServerLok.totalQty || 0);
      var lPage = Number(cachedServerLok.page || 1);
      var lLimit = Number(cachedServerLok.limit || appState.stokPageSize || 50);
      stokPaged = {
        currentPage: lPage,
        totalPages: Number(cachedServerLok.totalPages || 1),
        totalItems: initialTotalItems,
        pageSize: lLimit,
        startNum: initialTotalItems === 0 ? 0 : (lPage - 1) * lLimit + 1,
        endNum: Math.min(lPage * lLimit, initialTotalItems)
      };
    } else {
      rows = getFilteredStokRows();
      initialTotalItems = rows.length;
      totalShownQty = rows.reduce(function (s, r) { return s + r.qty; }, 0);
      var localLokPaged = buildPaginationSlice(rows, appState.stokPage, appState.stokPageSize);
      stokPaged = localLokPaged;
      initialPageItems = localLokPaged.pageItems;
    }
    appState.stokPage = stokPaged.currentPage;

    html += '<div class="card">' +
      '<div class="field" style="margin-bottom:12px">' +
      '<label for="search-stok">Cari Semua Kolom (Lokasi, Barcode, SKU, Nama Barang, Expire, Stok, Status)</label>' +
      '<div class="scan-row">' +
      '<div class="search-wrap" style="max-width:none;flex:1">' +
      '<input id="search-stok" type="search" class="input" placeholder="Ketik lokasi, barcode, SKU, nama barang, info expire, qty stok, atau status…" value="' + esc(appState.searchState.stok) + '" autocomplete="off" />' +
      '<span class="search-kbd">/</span>' +
      '</div>' +
      '<button type="button" class="btn btn-sm" id="stok-search-clear"' + (appState.searchState.stok ? '' : ' style="display:none"') + '>Hapus Cari</button>' +
      '<button type="button" class="btn" id="stok-cam-btn">Kamera</button>' +
      '</div>' +
      '</div>' +
      '<div class="toolbar">' +
      '<select id="stok-cat-filter" class="input filter-select" aria-label="Filter kategori produk">' +
      '<option value="">Semua Kategori</option>' +
      allCats.map(function (c) {
        return '<option value="' + esc(c) + '"' + (appState.stokCategoryFilter === c ? ' selected' : '') + '>' + esc(c) + '</option>';
      }).join('') +
      '</select>' +
      '<div class="seg-group" role="tablist">' +
      '<button type="button" class="seg-btn' + (appState.stokFilter === 'all' ? ' active' : '') + '" data-sf="all">Semua</button>' +
      '<button type="button" class="seg-btn' + (appState.stokFilter === 'ada' ? ' active' : '') + '" data-sf="ada">Ada Stok</button>' +
      '<button type="button" class="seg-btn' + (appState.stokFilter === 'menipis' ? ' active' : '') + '" data-sf="menipis">Menipis (≤' + fmtNum(d.min) + ')</button>' +
      '<button type="button" class="seg-btn' + (appState.stokFilter === 'kosong' ? ' active' : '') + '" data-sf="kosong">Kosong</button>' +
      '<button type="button" class="seg-btn' + (appState.stokFilter === 'minus' ? ' active' : '') + '" data-sf="minus">Minus</button>' +
      '</div>' +
      (canViewStockHistory ? '<button type="button" class="btn" id="copy-stok-btn">Salin ke Sheets</button>' : '') +
      '<button type="button" class="btn" id="stok-export-xlsx-btn">' + iconSvg('download') + '<span>Download Excel (.xlsx)</span></button>' +
      '</div>' +
      '<div id="stok-summary-bar" class="muted" style="font-size:12.5px;margin-bottom:10px">Total cocok: <strong class="num">' + fmtNum(initialTotalItems) + '</strong> baris stok · Total Qty: <strong class="num">' + fmtNum(totalShownQty) + ' PCS</strong>' +
      (appState.stokCategoryFilter ? ' · Kategori: <strong>' + esc(appState.stokCategoryFilter) + '</strong>' : '') +
      (appState.searchState.stok.trim() ? ' · Kata kunci: <strong>' + esc(appState.searchState.stok.trim()) + '</strong>' : '') +
      '</div>' +
      '<div class="table-wrap"><table><thead><tr><th>Lokasi</th><th>Barcode</th><th>SKU</th><th>Nama Barang</th><th>Info Expire</th><th class="right">Stok</th><th>Status</th><th>Update Terakhir (WIB)</th>' + (canViewStockHistory ? '<th class="right">Detail</th>' : '') + '</tr></thead><tbody id="stok-table-body">' +
      buildStokTbodyHtml(initialPageItems) +
      '</tbody></table></div>' +
      buildPaginationBarHtml('stok', stokPaged) +
      '</div>';

    root.innerHTML = html;

    var paintStokViewData = function (
      pageRows: any[],
      meta: { currentPage: number; totalPages: number; totalItems: number; pageSize: number; startNum: number; endNum: number },
      totalQty: number
    ) {
      var tbody = byId('stok-table-body');
      if (tbody) tbody.innerHTML = buildStokTbodyHtml(pageRows);

      var summary = byId('stok-summary-bar');
      if (summary) {
        summary.innerHTML = 'Total cocok: <strong class="num">' + fmtNum(meta.totalItems) + '</strong> baris stok · Total Qty: <strong class="num">' + fmtNum(totalQty) + ' PCS</strong>' +
          (appState.stokCategoryFilter ? ' · Kategori: <strong>' + esc(appState.stokCategoryFilter) + '</strong>' : '') +
          (appState.searchState.stok.trim() ? ' · Kata kunci: <strong>' + esc(appState.searchState.stok.trim()) + '</strong>' : '');
      }

      var oldPag = byId('stok-pagination-bar');
      if (oldPag) {
        oldPag.outerHTML = buildPaginationBarHtml('stok', meta);
        bindStokPaginationEvents();
      }

      var clearBtn = byId('stok-search-clear');
      if (clearBtn) clearBtn.style.display = appState.searchState.stok ? '' : 'none';
    };

    var fetchServerStokPage = async function () {
      if (!canUseServerStockEndpoints() || appState.currentTab !== 'stok' || appState.stokViewTab !== 'lokasi') return;
      var reqKey = lokQueryKey();
      var cached = stokActiveClientCache.get(reqKey);
      if (cached) {
        var cStart = cached.totalItems === 0 ? 0 : (cached.page - 1) * cached.limit + 1;
        var cEnd = Math.min(cached.page * cached.limit, cached.totalItems);
        paintStokViewData(cached.items || [], {
          currentPage: cached.page,
          totalPages: cached.totalPages,
          totalItems: cached.totalItems,
          pageSize: cached.limit,
          startNum: cStart,
          endNum: cEnd
        }, Number(cached.totalQty || 0));
        return;
      }
      try {
        var res = await window.__sgpCloud.warehouse.getStockActive({
          warehouseId: widLok,
          page: appState.stokPage,
          limit: appState.stokPageSize,
          status: appState.stokFilter,
          category: appState.stokCategoryFilter,
          q: appState.searchState.stok.trim(),
          fields: STOCK_ACTIVE_SELECTIVE_FIELDS
        }, appState.appAuthToken || null);
        setBoundedCache(stokActiveClientCache, reqKey, res);
        if (reqKey !== lokQueryKey() || appState.currentTab !== 'stok' || appState.stokViewTab !== 'lokasi') return;
        appState.stokPage = Number(res.page || 1);
        var startN = res.totalItems === 0 ? 0 : (res.page - 1) * res.limit + 1;
        var endN = Math.min(res.page * res.limit, res.totalItems);
        paintStokViewData(res.items || [], {
          currentPage: res.page,
          totalPages: res.totalPages,
          totalItems: res.totalItems,
          pageSize: res.limit,
          startNum: startN,
          endNum: endN
        }, Number(res.totalQty || 0));
      } catch {
        // Fallback silently to local slice
      }
    };

    var bindStokPaginationEvents = function () {
      byId('stok-page-size')?.addEventListener('change', function (e) {
        appState.stokPageSize = Number(targetEl(e).value || 50);
        appState.stokPage = 1;
        updateStokTableInPlace();
      });
      root.querySelectorAll('[data-stok-page]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var nextP = Number(btn.getAttribute('data-stok-page') || 1);
          if (isNaN(nextP) || nextP < 1) return;
          appState.stokPage = nextP;
          updateStokTableInPlace();
        });
      });
    };

    var updateStokTableInPlace = function () {
      if (canUseServerStockEndpoints()) {
        var reqKey = lokQueryKey();
        if (stokActiveClientCache.has(reqKey)) {
          void fetchServerStokPage();
          return;
        }
      }
      rows = getFilteredStokRows();
      totalShownQty = rows.reduce(function (s, r) { return s + r.qty; }, 0);
      var paged = buildPaginationSlice(rows, appState.stokPage, appState.stokPageSize);
      appState.stokPage = paged.currentPage;
      paintStokViewData(paged.pageItems, paged, totalShownQty);
      if (canUseServerStockEndpoints()) void fetchServerStokPage();
    };

    var debouncedStokSearch = debounceFn(function () {
      updateStokTableInPlace();
    }, 250);

    wireExpiryButton();
    root.querySelectorAll('[data-stok-view]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        appState.stokViewTab = btn.getAttribute('data-stok-view') === 'sku' ? 'sku' : 'lokasi';
        renderApp();
      });
    });

    var stokTableBody = byId('stok-table-body');
    if (stokTableBody) {
      stokTableBody.addEventListener('click', function (e) {
        const remove = (e.target as Element | null)?.closest<HTMLElement>('[data-remove-stock]');
        if (remove) {
          removeActiveStock(stockWarehouse, displayedRows[Number(remove.getAttribute('data-remove-stock'))], remove);
          return;
        }
        var btn = (e.target as Element | null)?.closest('[data-stok-detail-sku]');
        if (!btn) return;
        openSkuDetailModal(btn.getAttribute('data-stok-detail-sku'), btn.getAttribute('data-stok-detail-bc'));
      });
    }

    byId('search-stok').addEventListener('input', function (e) {
      appState.searchState.stok = targetEl(e).value;
      appState.stokPage = 1;
      var clearBtn = byId('stok-search-clear');
      if (clearBtn) clearBtn.style.display = appState.searchState.stok ? '' : 'none';
      debouncedStokSearch();
    });

    byId('stok-search-clear')?.addEventListener('click', function () {
      debouncedStokSearch.cancel();
      appState.searchState.stok = '';
      appState.stokPage = 1;
      var s = byId('search-stok') as HTMLInputElement | null;
      if (s) {
        s.value = '';
        s.focus();
      }
      updateStokTableInPlace();
    });

    byId('stok-cat-filter').addEventListener('change', function (e) {
      appState.stokCategoryFilter = targetEl(e).value;
      appState.stokPage = 1;
      renderApp();
    });

    byId('stok-cam-btn').addEventListener('click', function () {
      openCameraScanner(function (code) {
        var nb = normBarcode(code);
        var ns = normSku(code);
        var activeM = filterActiveRecords(d.master);
        var m = findMasterByBarcode(activeM, nb) || findMasterBySku(activeM, ns);
        var rowHit = !m ? an.rows.find(function (r) { return normBarcode(r.barcode) === nb || normSku(r.sku) === ns; }) : null;
        appState.searchState.stok = nb || ns || (m && m.nama) || (rowHit && rowHit.nama) || code;
        appState.stokPage = 1;
        renderApp();
      });
    });

    root.querySelectorAll('[data-sf]').forEach(function (b) {
      b.addEventListener('click', function () {
        appState.stokFilter = b.getAttribute('data-sf');
        appState.stokPage = 1;
        renderApp();
      });
    });

    byId('copy-stok-btn')?.addEventListener('click', function () {
      var latestRows = getFilteredStokRows();
      openCopyTSV('Salin Tabel Stok', ['Lokasi', 'Barcode', 'SKU', 'Nama Barang', 'Kategori', 'Tgl Expire', 'Status Expire', 'Qty', 'Update Terakhir (WIB)', 'Diubah Oleh'], latestRows.map(function (r) {
        var eb = an.skuExpMap[normSku(r.sku)];
        return [r.lok, r.barcode, r.sku, r.nama, r.kategori || 'Lainnya', eb ? eb.exp : '', eb ? eb.expInfo.label : '', r.qty, r.lastAtWib || '-', r.lastBy || '-'];
      }));
    });

    byId('stok-export-xlsx-btn')?.addEventListener('click', function () { void triggerLazyExcelExport(); });
    bindStokPaginationEvents();
    if (useServerLok && !cachedServerLok && !isWarehouseHydrated(widLok)) {
      void fetchServerStokPage();
    }
  } catch (err: any) {
    root.innerHTML = html +
      '<div class="card"><div class="inline-alert err" style="margin:0">' +
      'Terjadi kesalahan saat menampilkan data Stock Aktif: ' + esc((err && err.message) || 'Data tidak valid') +
      '</div></div>';
  }
}

// === HALAMAN 8: SEMUA GUDANG ===
export function renderSemuaGudang(root) {
  var allWhHydrated = !appState.sharedSyncState.partialWarehouses || (appState.W.list || []).every(function (w) {
    return isWarehouseHydrated(w.id);
  });
  var useServerMatrix = canUseServerStockEndpoints() && !allWhHydrated && getEffectiveRole() === 'super_admin';
  var matrixQueryKey = function () {
    return [
      appState.sharedSyncState.revision,
      appState.stokDataVersion,
      appState.semuaPage,
      appState.semuaPageSize,
      appState.searchState.semua.trim(),
    ].join('|');
  };

  var localWhAnalyses: Array<{ meta: any; data: any; an: any }> | null = null;
  var localMatrixRowsCache: Array<{ sku: string; nama: string; perWh: Record<string, number>; total: number }> | null = null;

  var ensureLocalAnalyses = function () {
    if (!localWhAnalyses) {
      localWhAnalyses = appState.W.list.map(function (w) {
        var data = readWarehouseData(w.id);
        return { meta: w, data: data, an: computeWarehouseAnalysis(data) };
      });
    }
    return localWhAnalyses;
  };

  var ensureLocalMatrixAll = function () {
    if (!localMatrixRowsCache) {
      var analyses = ensureLocalAnalyses();
      var skuMatrix = Object.create(null);
      analyses.forEach(function (wa) {
        Object.keys(wa.an.skuMap).forEach(function (sku) {
          var item = wa.an.skuMap[sku];
          if (!skuMatrix[sku]) {
            skuMatrix[sku] = { sku: sku, nama: item.nama, perWh: Object.create(null), total: 0 };
          }
          if (!skuMatrix[sku].nama && item.nama) skuMatrix[sku].nama = item.nama;
          skuMatrix[sku].perWh[wa.meta.id] = item.qty;
          skuMatrix[sku].total += item.qty;
        });
      });
      localMatrixRowsCache = Object.keys(skuMatrix)
        .map(function (k) { return skuMatrix[k]; })
        .sort(function (a, b) { return b.total - a.total; });
    }
    return localMatrixRowsCache;
  };

  var getFilteredLocalMatrix = function () {
    var q = appState.searchState.semua.trim().toUpperCase();
    var all = ensureLocalMatrixAll();
    if (!q) return all;
    return all.filter(function (r) {
      return (r.sku + ' ' + r.nama).toUpperCase().indexOf(q) >= 0;
    });
  };

  var cachedServerMatrix = useServerMatrix ? matrixClientCache.get(matrixQueryKey()) : null;
  var whColumns: Array<{ id: string; nama: string; stats: { totalPcs: number; skuAktif: number; lowCount: number; minusCount: number } }>;
  var initialPageRows: Array<{ sku: string; nama: string; perWh: Record<string, number>; total: number }>;
  var initialGrandTotal: number;
  var initialPaged: { currentPage: number; totalPages: number; totalItems: number; pageSize: number; startNum: number; endNum: number };

  if (cachedServerMatrix) {
    whColumns = cachedServerMatrix.warehouses || [];
    initialPageRows = cachedServerMatrix.items || [];
    initialGrandTotal = Number(cachedServerMatrix.grandTotalQty || 0);
    var mPage = Number(cachedServerMatrix.page || 1);
    var mLimit = Number(cachedServerMatrix.limit || appState.semuaPageSize || 50);
    var mTotal = Number(cachedServerMatrix.totalItems || 0);
    initialPaged = {
      currentPage: mPage,
      totalPages: Number(cachedServerMatrix.totalPages || 1),
      totalItems: mTotal,
      pageSize: mLimit,
      startNum: mTotal === 0 ? 0 : (mPage - 1) * mLimit + 1,
      endNum: Math.min(mPage * mLimit, mTotal)
    };
  } else {
    whColumns = ensureLocalAnalyses().map(function (wa) {
      return { id: wa.meta.id, nama: wa.meta.nama, stats: wa.an.stats };
    });
    var localFiltered = getFilteredLocalMatrix();
    initialGrandTotal = localFiltered.reduce(function (s, r) { return s + Number(r.total || 0); }, 0);
    var localPaged = buildPaginationSlice(localFiltered, appState.semuaPage, appState.semuaPageSize);
    initialPageRows = localPaged.pageItems;
    initialPaged = localPaged;
  }
  appState.semuaPage = initialPaged.currentPage;

  var buildMatrixTbodyHtml = function (rowsList: any[], cols: typeof whColumns) {
    if (rowsList.length === 0) {
      return '<tr><td colspan="' + (3 + cols.length) + '" class="muted" style="text-align:center;padding:24px">Belum ada data stok di gudang mana pun.</td></tr>';
    }
    return rowsList.map(function (r) {
      return '<tr><td class="mono">' + esc(r.sku) + '</td><td>' + esc(r.nama || '-') + '</td>' +
        cols.map(function (wc) {
          var qv = Number((r.perWh && r.perWh[wc.id]) || 0);
          return '<td class="right num">' + fmtNum(qv) + '</td>';
        }).join('') +
        '<td class="right num"><strong>' + fmtNum(r.total) + '</strong></td></tr>';
    }).join('');
  };

  var html = pageHeaderHtml(
    'Semua Gudang',
    'Perbandingan total stok lintas seluruh cabang gudang terdaftar.'
  );

  html += '<div class="kpi-grid">';
  whColumns.forEach(function (wc) {
    var st = wc.stats;
    var isCur = wc.id === appState.W.cur;
    html += '<div class="kpi-card' + (st.minusCount > 0 ? ' err' : (st.lowCount > 0 ? ' warn' : ' ok')) + '">' +
      '<div class="kpi-label">' + esc(wc.nama) + (isCur ? ' · Aktif' : '') + '</div>' +
      '<div class="kpi-value num">' + fmtNum(st.totalPcs) + ' PCS</div>' +
      '<div class="kpi-sub">' + fmtNum(st.skuAktif) + ' SKU · Menipis: ' + fmtNum(st.lowCount) + ' · Minus: ' + fmtNum(st.minusCount) + '</div>' +
      '</div>';
  });
  html += '</div>';

  // Matriks SKU x Gudang
  html += '<div class="card"><div class="card-header"><h2 class="card-title">Matriks Stok SKU × Gudang</h2></div>' +
    '<div class="toolbar">' +
    '<div class="search-wrap"><input id="search-semua" type="search" class="input" placeholder="Cari SKU atau nama produk…" value="' + esc(appState.searchState.semua) + '" /><span class="search-kbd">/</span></div>' +
    '<button type="button" class="btn" id="allwh-export-xlsx-btn">' + iconSvg('download') + '<span>Download Excel (.xlsx)</span></button>' +
    '<button type="button" class="btn" id="copy-semua-btn">Salin ke Sheets</button>' +
    '</div>' +
    '<div id="semua-summary-bar" class="muted" style="font-size:12.5px;margin-bottom:10px">' +
    'Total SKU Lintas Gudang: <strong class="num">' + fmtNum(initialPaged.totalItems) + '</strong> · Akumulasi Total: <strong class="num">' + fmtNum(initialGrandTotal) + ' PCS</strong>' +
    (appState.searchState.semua.trim() ? ' · Kata kunci: <strong>' + esc(appState.searchState.semua.trim()) + '</strong>' : '') +
    '</div>' +
    '<div class="table-wrap"><table><thead><tr><th>SKU</th><th>Nama Produk</th>' +
    whColumns.map(function (wc) { return '<th class="right">' + esc(wc.nama) + '</th>'; }).join('') +
    '<th class="right">Total</th></tr></thead><tbody id="semua-table-body">' +
    buildMatrixTbodyHtml(initialPageRows, whColumns) +
    '</tbody></table></div>' +
    buildPaginationBarHtml('semua', initialPaged) +
    '</div>';

  root.innerHTML = html;

  var paintSemuaViewData = function (
    pageRows: any[],
    cols: typeof whColumns,
    meta: { currentPage: number; totalPages: number; totalItems: number; pageSize: number; startNum: number; endNum: number },
    grandTotal: number
  ) {
    var tbody = byId('semua-table-body');
    if (tbody) tbody.innerHTML = buildMatrixTbodyHtml(pageRows, cols);

    var summary = byId('semua-summary-bar');
    if (summary) {
      summary.innerHTML = 'Total SKU Lintas Gudang: <strong class="num">' + fmtNum(meta.totalItems) + '</strong> · Akumulasi Total: <strong class="num">' + fmtNum(grandTotal) + ' PCS</strong>' +
        (appState.searchState.semua.trim() ? ' · Kata kunci: <strong>' + esc(appState.searchState.semua.trim()) + '</strong>' : '');
    }

    var oldPag = byId('semua-pagination-bar');
    if (oldPag) {
      oldPag.outerHTML = buildPaginationBarHtml('semua', meta);
      bindSemuaPaginationEvents();
    }
  };

  var fetchServerMatrixPage = async function () {
    if (!canUseServerStockEndpoints() || appState.currentTab !== 'semua') return;
    var reqKey = matrixQueryKey();
    var cached = matrixClientCache.get(reqKey);
    if (cached) {
      var cols = cached.warehouses || whColumns;
      var cStart = cached.totalItems === 0 ? 0 : (cached.page - 1) * cached.limit + 1;
      var cEnd = Math.min(cached.page * cached.limit, cached.totalItems);
      paintSemuaViewData(cached.items || [], cols, {
        currentPage: cached.page,
        totalPages: cached.totalPages,
        totalItems: cached.totalItems,
        pageSize: cached.limit,
        startNum: cStart,
        endNum: cEnd
      }, Number(cached.grandTotalQty || 0));
      return;
    }
    try {
      var res = await window.__sgpCloud.warehouse.getAllWarehousesMatrix({
        page: appState.semuaPage,
        limit: appState.semuaPageSize,
        q: appState.searchState.semua.trim()
      }, appState.appAuthToken || null);
      setBoundedCache(matrixClientCache, reqKey, res);
      if (reqKey !== matrixQueryKey() || appState.currentTab !== 'semua') return;
      appState.semuaPage = Number(res.page || 1);
      var cols = res.warehouses || whColumns;
      var startN = res.totalItems === 0 ? 0 : (res.page - 1) * res.limit + 1;
      var endN = Math.min(res.page * res.limit, res.totalItems);
      paintSemuaViewData(res.items || [], cols, {
        currentPage: res.page,
        totalPages: res.totalPages,
        totalItems: res.totalItems,
        pageSize: res.limit,
        startNum: startN,
        endNum: endN
      }, Number(res.grandTotalQty || 0));
    } catch {
      // Fallback to local silently
    }
  };

  var bindSemuaPaginationEvents = function () {
    byId('semua-page-size')?.addEventListener('change', function (e) {
      appState.semuaPageSize = Number(targetEl(e).value || 50);
      appState.semuaPage = 1;
      updateSemuaTableInPlace();
    });
    root.querySelectorAll('[data-semua-page]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var nextP = Number(btn.getAttribute('data-semua-page') || 1);
        if (isNaN(nextP) || nextP < 1) return;
        appState.semuaPage = nextP;
        updateSemuaTableInPlace();
      });
    });
  };

  var updateSemuaTableInPlace = function () {
    if (canUseServerStockEndpoints()) {
      var reqKey = matrixQueryKey();
      if (matrixClientCache.has(reqKey)) {
        void fetchServerMatrixPage();
        return;
      }
    }
    var filtered = getFilteredLocalMatrix();
    var totalQty = filtered.reduce(function (s, r) { return s + Number(r.total || 0); }, 0);
    var paged = buildPaginationSlice(filtered, appState.semuaPage, appState.semuaPageSize);
    appState.semuaPage = paged.currentPage;
    paintSemuaViewData(paged.pageItems, whColumns, paged, totalQty);
    if (canUseServerStockEndpoints()) void fetchServerMatrixPage();
  };

  var debouncedSemuaSearch = debounceFn(function () {
    updateSemuaTableInPlace();
  }, 250);

  byId('search-semua').addEventListener('input', function (e) {
    appState.searchState.semua = targetEl(e).value;
    appState.semuaPage = 1;
    debouncedSemuaSearch();
  });

  byId('allwh-export-xlsx-btn')?.addEventListener('click', function () { void triggerLazyExcelExport(); });

  byId('copy-semua-btn').addEventListener('click', function () {
    var allMatching = getFilteredLocalMatrix();
    var cols = ensureLocalAnalyses().map(function (wa) { return wa.meta; });
    var hdr = ['SKU', 'Nama Produk'].concat(cols.map(function (w) { return w.nama; })).concat(['Total']);
    var rowsTsv = allMatching.map(function (r) {
      return ([r.sku, r.nama] as Array<string | number>).concat(cols.map(function (w) { return Number(r.perWh[w.id] || 0); })).concat([r.total]);
    });
    openCopyTSV('Salin Stok Semua Gudang', hdr, rowsTsv);
  });

  bindSemuaPaginationEvents();
  if (useServerMatrix && !cachedServerMatrix) {
    void fetchServerMatrixPage();
  }
}

// === HALAMAN 9: ANALITIK ===
export function renderAnalitik(root, d, an) {
  var today = todayISO();
  var start14 = addDaysISO(today, -13);
  var start30 = addDaysISO(today, -29);
  var cut = d.cutoff || '';

  // 14 hari masuk vs keluar
  var days14 = [];
  var dayMap = Object.create(null);
  for (var i = 0; i < 14; i++) {
    var dt = addDaysISO(start14, i);
    var entry = { tgl: dt, masuk: 0, keluar: 0 };
    days14.push(entry);
    dayMap[dt] = entry;
  }
  filterActiveRecords(d.masuk).forEach(function (r) {
    if (r.tgl && dayMap[r.tgl] && (!cut || r.tgl >= cut)) dayMap[r.tgl].masuk += Number(r.qty || 0);
  });
  filterActiveRecords(d.keluar).forEach(function (r) {
    if (r.tgl && dayMap[r.tgl] && (!cut || r.tgl >= cut)) dayMap[r.tgl].keluar += Number(r.qty || 0);
  });

  var maxDayVal = Math.max(10, days14.reduce(function (m, x) { return Math.max(m, x.masuk, x.keluar); }, 0));

  // Bangun SVG 14 hari
  var svgW = 760;
  var svgH = 220;
  var padL = 44;
  var padR = 16;
  var padT = 16;
  var padB = 38;
  var plotW = svgW - padL - padR;
  var plotH = svgH - padT - padB;
  var slotW = plotW / 14;
  var barW = Math.max(8, Math.floor((slotW - 10) / 2));

  var svgParts = '<svg viewBox="0 0 ' + svgW + ' ' + svgH + '" style="width:100%;min-width:560px;height:auto;display:block" role="img" aria-label="Grafik Masuk vs Keluar 14 Hari">';
  for (var g = 0; g <= 4; g++) {
    var gy = padT + (plotH * g) / 4;
    var gVal = Math.round(maxDayVal * (1 - g / 4));
    svgParts += '<line x1="' + padL + '" y1="' + gy + '" x2="' + (svgW - padR) + '" y2="' + gy + '" stroke="var(--border)" stroke-dasharray="3 3"/>';
    svgParts += '<text x="' + (padL - 6) + '" y="' + (gy + 4) + '" text-anchor="end" font-size="10.5" fill="var(--text-subtle)">' + gVal + '</text>';
  }
  days14.forEach(function (x, idx) {
    var cx = padL + idx * slotW + slotW / 2;
    var hIn = Math.round((x.masuk / maxDayVal) * plotH);
    var hOut = Math.round((x.keluar / maxDayVal) * plotH);
    var xIn = cx - barW - 1;
    var xOut = cx + 1;
    svgParts += '<rect x="' + xIn + '" y="' + (padT + plotH - hIn) + '" width="' + barW + '" height="' + hIn + '" rx="3" fill="var(--ok)"><title>' + esc(x.tgl) + ' Masuk: ' + fmtNum(x.masuk) + '</title></rect>';
    svgParts += '<rect x="' + xOut + '" y="' + (padT + plotH - hOut) + '" width="' + barW + '" height="' + hOut + '" rx="3" fill="var(--accent)"><title>' + esc(x.tgl) + ' Keluar: ' + fmtNum(x.keluar) + '</title></rect>';
    svgParts += '<text x="' + cx + '" y="' + (svgH - 14) + '" text-anchor="middle" font-size="10" fill="var(--text-subtle)">' + esc(x.tgl.slice(5)) + '</text>';
  });
  svgParts += '</svg>';

  // Agregat 30 hari keluar per SKU
  var out30Map = Object.create(null);
  var totalOut30 = 0;
  filterActiveRecords(d.keluar).forEach(function (r) {
    if (!r.tgl || r.tgl < start30 || (cut && r.tgl < cut)) return;
    var s = normSku(r.sku);
    if (!s) return;
    if (!out30Map[s]) out30Map[s] = { sku: s, nama: r.nama || '', qty: 0 };
    out30Map[s].qty += Number(r.qty || 0);
    if (!out30Map[s].nama && r.nama) out30Map[s].nama = r.nama;
    totalOut30 += Number(r.qty || 0);
  });

  // Top mover & Kelas ABC
  var topMovers = Object.keys(out30Map).map(function (k) { return out30Map[k]; }).sort(function (a, b) { return b.qty - a.qty; });
  var cum = 0;
  topMovers.forEach(function (tm) {
    cum += tm.qty;
    var pct = totalOut30 > 0 ? (cum / totalOut30) * 100 : 100;
    tm.share = totalOut30 > 0 ? (tm.qty / totalOut30) * 100 : 0;
    tm.cumPct = pct;
    tm.abc = pct <= 80 ? 'A' : (pct <= 95 ? 'B' : 'C');
  });

  // Saran reorder (cover < N hari, target 30 hari)
  var coverDays = Number(d.cover || 7);
  var reorderList = [];
  Object.keys(an.skuMap).forEach(function (sku) {
    var curQty = Number(an.skuMap[sku].qty || 0);
    var out30 = out30Map[sku] ? out30Map[sku].qty : 0;
    if (out30 <= 0) return;
    var avgDaily = out30 / 30;
    var cov = curQty / avgDaily;
    if (cov < coverDays) {
      var suggestOrder = Math.max(0, Math.ceil(avgDaily * 30 - curQty));
      if (suggestOrder > 0) {
        reorderList.push({
          sku: sku,
          nama: an.skuMap[sku].nama,
          stok: curQty,
          avgDaily: avgDaily,
          cover: cov,
          orderQty: suggestOrder
        });
      }
    }
  });
  reorderList.sort(function (a, b) { return a.cover - b.cover; });

  // Dead stock (stok > 0, keluar 30 hari === 0)
  var deadStock = Object.keys(an.skuMap).map(function (sku) { return an.skuMap[sku]; }).filter(function (item) {
    return item.qty > 0 && !(out30Map[item.sku] && out30Map[item.sku].qty > 0);
  }).sort(function (a, b) { return b.qty - a.qty; });

  // Utilisasi lokasi
  var locQtyMap = Object.create(null);
  (d.lokasi || []).forEach(function (l) { locQtyMap[normLoc(l)] = 0; });
  an.rows.forEach(function (r) {
    if (r.qty > 0) locQtyMap[r.lok] = (locQtyMap[r.lok] || 0) + r.qty;
  });
  var allLocNames = Object.keys(locQtyMap);
  var filledCount = allLocNames.filter(function (l) { return locQtyMap[l] > 0; }).length;
  var emptyCount = Math.max(0, allLocNames.length - filledCount);
  var densestLocs = allLocNames.map(function (l) { return { lok: l, qty: locQtyMap[l] }; })
    .filter(function (x) { return x.qty > 0; })
    .sort(function (a, b) { return b.qty - a.qty; });

  var html = pageHeaderHtml(
    'Analitik Gudang',
    'Tren pergerakan 14 hari, saran pengadaan ulang, analisis Pareto ABC, dead stock 30 hari, dan utilisasi lokasi.'
  );

  // Grafik 14 hari
  html += '<div class="card"><div class="card-header"><h2 class="card-title">Masuk vs Keluar (14 Hari Terakhir)</h2>' +
    '<div class="viz-legend"><span class="viz-legend-item"><span class="viz-swatch" style="background:var(--ok)"></span>Barang Masuk</span><span class="viz-legend-item"><span class="viz-swatch" style="background:var(--accent)"></span>Barang Keluar</span></div>' +
    '</div><div class="chart-box">' + svgParts + '</div></div>';

  // Saran Reorder
  html += '<div class="card"><div class="card-header"><h2 class="card-title">Saran Reorder (Cover &lt; ' + fmtNum(coverDays) + ' Hari · Target 30 Hari)</h2>' +
    '<button type="button" class="btn btn-sm" id="copy-reorder-btn">Salin Saran Reorder</button></div>';
  if (reorderList.length === 0) {
    html += '<p class="muted" style="margin:0">Belum ada SKU yang memerlukan reorder berdasarkan target cover ' + fmtNum(coverDays) + ' hari.</p>';
  } else {
    html += '<div class="table-wrap"><table><thead><tr><th>SKU</th><th>Nama Produk</th><th class="right">Stok</th><th class="right">Rata² Keluar/Hr</th><th class="right">Cover (Hr)</th><th class="right">Saran Order (30 Hr)</th></tr></thead><tbody>';
    reorderList.forEach(function (r) {
      html += '<tr><td class="mono">' + esc(r.sku) + '</td><td>' + esc(r.nama || '-') + '</td><td class="right num">' + fmtNum(r.stok) + '</td><td class="right num">' + r.avgDaily.toFixed(1) + '</td><td class="right num"><span class="badge badge-warn">' + r.cover.toFixed(1) + ' hr</span></td><td class="right num"><strong>' + fmtNum(r.orderQty) + ' PCS</strong></td></tr>';
    });
    html += '</tbody></table></div>';
  }
  html += '</div>';

  html += '<div class="grid-2">';

  // Top Mover ABC
  html += '<div class="card"><div class="card-header"><h2 class="card-title">Top Mover 30 Hari (Kelas ABC)</h2><span class="muted" style="font-size:12px">A ≤ 80% · B ≤ 95% · C sisanya</span></div>';
  if (topMovers.length === 0) {
    html += '<p class="muted" style="margin:0">Belum ada barang keluar dalam 30 hari terakhir.</p>';
  } else {
    html += '<div class="table-wrap"><table><thead><tr><th>Kelas</th><th>SKU</th><th>Nama Produk</th><th class="right">Keluar 30Hr</th><th class="right">Kumulatif</th></tr></thead><tbody>';
    topMovers.slice(0, 20).forEach(function (t) {
      var cls = t.abc === 'A' ? 'badge-ok' : (t.abc === 'B' ? 'badge-info' : 'badge-neutral');
      html += '<tr><td><span class="badge ' + cls + '">' + t.abc + '</span></td><td class="mono">' + esc(t.sku) + '</td><td>' + esc(t.nama || '-') + '</td><td class="right num">' + fmtNum(t.qty) + '</td><td class="right num">' + t.cumPct.toFixed(1) + '%</td></tr>';
    });
    html += '</tbody></table></div>';
  }
  html += '</div>';

  // Dead Stock & Utilisasi Lokasi
  html += '<div class="card"><div class="card-header"><h2 class="card-title">Dead Stock & Utilisasi Lokasi</h2></div>' +
    '<div style="display:flex;gap:12px;flex-wrap:wrap;margin-bottom:14px">' +
    '<span class="badge badge-ok">Terisi: ' + fmtNum(filledCount) + ' lokasi</span>' +
    '<span class="badge badge-neutral">Kosong: ' + fmtNum(emptyCount) + ' lokasi</span>' +
    '<span class="badge badge-warn">Dead Stock: ' + fmtNum(deadStock.length) + ' SKU</span>' +
    '</div>' +
    '<h3 style="font-size:13px;margin:0 0 8px">Dead Stock (Ada Stok, Tanpa Keluar 30 Hari)</h3>';
  if (deadStock.length === 0) {
    html += '<p class="muted" style="margin:0 0 14px">Tidak ada dead stock.</p>';
  } else {
    html += '<div class="table-wrap" style="max-height:190px;margin-bottom:14px"><table><thead><tr><th>SKU</th><th>Nama Produk</th><th class="right">Stok</th></tr></thead><tbody>';
    deadStock.slice(0, 15).forEach(function (ds) {
      html += '<tr><td class="mono">' + esc(ds.sku) + '</td><td>' + esc(ds.nama || '-') + '</td><td class="right num">' + fmtNum(ds.qty) + '</td></tr>';
    });
    html += '</tbody></table></div>';
  }
  html += '<h3 style="font-size:13px;margin:0 0 8px">Lokasi Terpadat</h3>';
  if (densestLocs.length === 0) {
    html += '<p class="muted" style="margin:0">Belum ada lokasi terisi.</p>';
  } else {
    html += '<div class="table-wrap" style="max-height:170px"><table><thead><tr><th>Lokasi</th><th class="right">Total PCS</th></tr></thead><tbody>';
    densestLocs.slice(0, 10).forEach(function (dl) {
      html += '<tr><td>' + esc(dl.lok) + '</td><td class="right num">' + fmtNum(dl.qty) + '</td></tr>';
    });
    html += '</tbody></table></div>';
  }
  html += '</div></div>';

  root.innerHTML = html;

  byId('copy-reorder-btn').addEventListener('click', function () {
    openCopyTSV('Salin Saran Reorder (Target 30 Hari)', ['SKU', 'Nama Produk', 'Stok Saat Ini', 'Rata-rata Keluar/Hari', 'Cover (Hari)', 'Saran Order (PCS)'], reorderList.map(function (r) {
      return [r.sku, r.nama, r.stok, r.avgDaily.toFixed(2), r.cover.toFixed(1), r.orderQty];
    }));
  });
}

// === HALAMAN 10: CEK DATA ===
export function renderCekData(root, d, an) {
  // Rekonsiliasi ALL STOCK vs Hitungan Mutasi
  var mapAll = computeStockForMode(d, 'all');
  var mapMut = computeStockForMode(d, 'mut');
  var allKeys = Array.from(new Set(Object.keys(mapAll).concat(Object.keys(mapMut))));
  var reconDiffs = [];
  allKeys.forEach(function (k) {
    var a = mapAll[k];
    var m = mapMut[k];
    var qAll = a ? a.qty : 0;
    var qMut = m ? m.qty : 0;
    if (Math.abs(qAll - qMut) > 0.0001) {
      reconDiffs.push({
        lok: (a || m).lok,
        sku: (a || m).sku,
        nama: (a || m).nama,
        qAll: qAll,
        qMut: qMut,
        diff: qAll - qMut
      });
    }
  });

  function renderSection(title, badgeCls, count, headers, rows, rowRenderer) {
    var limited = rows.slice(0, 15);
    var extra = rows.length - limited.length;
    var out = '<div class="card"><div class="card-header"><h2 class="card-title">' + esc(title) + '</h2><span class="badge ' + badgeCls + '">' + fmtNum(count) + '</span></div>';
    if (rows.length === 0) {
      out += '<p class="muted" style="margin:0">Tidak ada temuan pada pemeriksaan ini.</p>';
    } else {
      out += '<div class="table-wrap"><table><thead><tr>' + headers.map(function (h) { return '<th>' + esc(h) + '</th>'; }).join('') + '</tr></thead><tbody>';
      limited.forEach(function (r) { out += rowRenderer(r); });
      out += '</tbody></table></div>';
      if (extra > 0) {
        out += '<div class="form-hint">+' + fmtNum(extra) + ' lainnya</div>';
      }
    }
    out += '</div>';
    return out;
  }

  var html = pageHeaderHtml(
    'Cek Data & Audit',
    'Pemeriksaan otomatis integritas stok, rekonsiliasi ALL STOCK vs mutasi, validasi lokasi, dan duplikasi master.'
  );

  html += renderSection(
    '1. Rekonsiliasi ALL STOCK vs Hitungan Mutasi',
    reconDiffs.length ? 'badge-warn' : 'badge-ok',
    reconDiffs.length,
    ['Lokasi', 'SKU', 'Nama Produk', 'ALL STOCK', 'Mutasi', 'Selisih'],
    reconDiffs,
    function (r) {
      return '<tr><td>' + esc(r.lok) + '</td><td class="mono">' + esc(r.sku) + '</td><td>' + esc(r.nama || '-') + '</td><td class="num">' + fmtNum(r.qAll) + '</td><td class="num">' + fmtNum(r.qMut) + '</td><td class="num"><span class="badge badge-warn">' + fmtNum(r.diff) + '</span></td></tr>';
    }
  );

  html += renderSection(
    '2. Barang Keluar Bermasalah',
    an.keluarBermasalah.length ? 'badge-err' : 'badge-ok',
    an.keluarBermasalah.length,
    ['Tanggal', 'Lokasi', 'SKU', 'Qty', 'Pesan Validasi'],
    an.keluarBermasalah,
    function (x) {
      return '<tr><td class="num">' + esc(x.row.tgl || '-') + '</td><td>' + esc(x.row.lok || '-') + '</td><td class="mono">' + esc(x.row.sku || '-') + '</td><td class="num">' + fmtNum(x.row.qty) + '</td><td><span class="badge badge-' + x.status.cls + '">' + esc(x.status.text) + '</span></td></tr>';
    }
  );

  html += renderSection(
    '3. Stok Minus',
    an.minusList.length ? 'badge-err' : 'badge-ok',
    an.minusList.length,
    ['Lokasi', 'SKU', 'Nama Produk', 'Stok'],
    an.minusList,
    function (r) {
      return '<tr><td>' + esc(r.lok) + '</td><td class="mono">' + esc(r.sku) + '</td><td>' + esc(r.nama || '-') + '</td><td class="num"><span class="badge badge-err">' + fmtNum(r.qty) + '</span></td></tr>';
    }
  );

  html += renderSection(
    '4. Lokasi Transaksi Belum Ada di Master Lokasi',
    an.badLocTx.length ? 'badge-warn' : 'badge-ok',
    an.badLocTx.length,
    ['Jenis', 'Tanggal', 'Lokasi Transaksi', 'SKU', 'Qty'],
    an.badLocTx,
    function (r) {
      return '<tr><td>' + esc(r.jenis) + '</td><td class="num">' + esc(r.tgl || '-') + '</td><td>' + esc(r.lok) + '</td><td class="mono">' + esc(r.sku || '-') + '</td><td class="num">' + fmtNum(r.qty) + '</td></tr>';
    }
  );

  html += renderSection(
    '5. Barcode Masuk Tidak Ada di Master Barang',
    an.unknownMasukBc.length ? 'badge-warn' : 'badge-ok',
    an.unknownMasukBc.length,
    ['Tanggal', 'Barcode', 'SKU', 'Nama', 'Lokasi', 'Qty'],
    an.unknownMasukBc,
    function (r) {
      return '<tr><td class="num">' + esc(r.tgl || '-') + '</td><td class="mono">' + esc(r.barcode) + '</td><td class="mono">' + esc(r.sku || '-') + '</td><td>' + esc(r.nama || '-') + '</td><td>' + esc(r.lok) + '</td><td class="num">' + fmtNum(r.qty) + '</td></tr>';
    }
  );

  html += renderSection(
    '6. Barcode Ganda di Master Barang',
    an.dupBarcodes.length ? 'badge-warn' : 'badge-ok',
    an.dupBarcodes.length,
    ['Barcode', 'Jumlah Duplikat', 'Daftar SKU'],
    an.dupBarcodes,
    function (r) {
      return '<tr><td class="mono">' + esc(r.barcode) + '</td><td class="num">' + fmtNum(r.count) + '</td><td>' + esc(r.items.map(function (m) { return m.sku + ' (' + m.nama + ')'; }).join(', ')) + '</td></tr>';
    }
  );

  html += '<div class="card"><div class="card-header"><h2 class="card-title">7. Transaksi Historical (&lt; ' + esc(d.cutoff || '-') + ')</h2><span class="badge badge-neutral">' + fmtNum(an.histCount) + ' transaksi</span></div>' +
    '<p class="muted" style="margin:0">Transaksi dengan tanggal sebelum cutoff berstatus <strong>HISTORICAL</strong> dan tidak ikut dihitung ke stok aktif.</p></div>';

  html += renderSection(
    '8. Deteksi Barang Expired & Mendekati Expire (< ' + Number(d.expMonths || 7) + ' Bulan)',
    an.expAlerts.length ? (an.expiredList.length ? 'badge-err' : 'badge-warn') : 'badge-ok',
    an.expAlerts.length,
    ['Tgl Expire', 'Lokasi', 'Batch', 'SKU', 'Nama Produk', 'Qty', 'Status'],
    an.expAlerts,
    function (b) {
      return '<tr><td class="num">' + esc(b.exp) + '</td><td>' + esc(b.lok || '-') + '</td><td class="mono">' + esc(b.batch || '-') + '</td><td class="mono">' + esc(b.sku) + '</td><td>' + esc(b.nama || '-') + '</td><td class="num">' + fmtNum(b.qty) + '</td><td><span class="badge ' + b.expInfo.badgeCls + '">' + esc(b.expInfo.label) + '</span></td></tr>';
    }
  );

  html += renderSection(
    '9. Barang Defect Dalam Karantina Aktif',
    an.defectActive.length ? 'badge-warn' : 'badge-ok',
    an.defectActive.length,
    ['Tanggal', 'Lokasi', 'SKU', 'Nama Produk', 'Kategori', 'Qty'],
    an.defectActive,
    function (df) {
      return '<tr><td class="num">' + esc(df.tgl) + '</td><td>' + esc(df.lok || '-') + '</td><td class="mono">' + esc(df.sku) + '</td><td>' + esc(df.nama || '-') + '</td><td><span class="badge badge-warn">' + esc(df.kategori) + '</span></td><td class="num">' + fmtNum(df.qty) + '</td></tr>';
    }
  );

  root.innerHTML = html;
}

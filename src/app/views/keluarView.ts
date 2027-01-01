import './keluarView.css';
import { filterActiveRecords, formatElapsedHMS, formatLegacyOrWibTimestamp, formatWibDateTime, getRecordCreator, getRecordTxTimestamp, getRecordUpdatedTimestamp, isRecordDeleted, recordAuditEvent, stampCreateMetadata, stampSoftDeleteMetadata, stampUpdateMetadata } from '../core/auditTimestamp.ts';
import { isMasukAncanthoDone } from '../core/cycleCountEngine.ts';
import {
  buildSmartProductIndex,
  highlightMatchedTerms,
  searchSmartProducts,
  type SmartProductEntry,
  type SmartSearchHit,
} from '../core/smartProductSearch.ts';
import { buildFefoLocationSuggestions, computeStockForMode, computeWarehouseAnalysis, validateKeluarItem } from '../core/stockEngine.ts';
import { curData, getWhMeta, saveRegistry, writeWarehouseData } from '../core/warehouseRegistry.ts';
import { openCameraScanner, playBeep } from '../services/scannerService.ts';
import { buildKeluarWhatsappSlip, openWhatsappSlipModal, removeTxSafely } from '../services/transactionService.ts';
import { exportFilteredOutboundExcel } from '../services/xlsxService.ts';
import { SOUND_KEY, appState, renderApp, safeSet } from '../state/store.ts';
import { openBulkTxModal } from '../ui/bulkTxModal.ts';
import { confirmActionModal, iconSvg, openCopyTSV, openTransactionDetailModal, pageHeaderHtml, showToast } from '../ui/feedback.ts';
import { getEffectiveRole } from '../ui/rbac.ts';
import { classifyExpiry, esc, fmtNum, getPeriodFileSlug, getPeriodLabel, matchesDatePeriod, normBarcode, normLoc, normSku, parseExpDate, parseQty, stockKey, todayISO, uid } from '../utils/format.ts';
import { byId, debounceFn, targetEl } from '../utils/dom.ts';

interface OutboundCartLine {
  id: string;
  sku: string;
  barcode: string;
  nama: string;
  lok: string;
  exp: string;
  qty: number;
}

let outboundCartWarehouse = '';
let outboundCart: OutboundCartLine[] = [];
let smartSearchOnlyInStock = false;
let lastSmartSearchQuery = '';

// === HALAMAN 3: BARANG KELUAR (STOCKKEEPER & ADMIN ANCANTHO) ===
export function renderKeluar(root, d, an) {
  var locSet = new Set(d.lokasi.map(normLoc));
  an.rows.forEach(function (r) { if (r.qty > 0) locSet.add(r.lok); });
  var sortedLocs = Array.from(locSet).sort();
  var locOpts = sortedLocs.map(function (l) { return '<option value="' + esc(l) + '">'; }).join('');
  var expMonths = Number(d.expMonths || 7);

  var allKeluar = filterActiveRecords(d.keluar).slice().reverse();
  var pendingCount = allKeluar.filter(function (r) { return !isMasukAncanthoDone(r); }).length;
  var doneCount = allKeluar.length - pendingCount;
  var isSkOut = getEffectiveRole() === 'stockkeeper';
  if (isSkOut) appState.keluarRole = 'stockkeeper';

  var roleSwitcher = '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">' +
    (isSkOut ? '' : (
      '<div class="seg-group" role="tablist" aria-label="Peran Barang Keluar">' +
      '<button type="button" class="seg-btn' + (appState.keluarRole === 'stockkeeper' ? ' active' : '') + '" data-keluar-role="stockkeeper">Stockkeeper (Input)</button>' +
      '<button type="button" class="seg-btn' + (appState.keluarRole === 'admin' ? ' active' : '') + '" data-keluar-role="admin">Admin Ancantho' + (pendingCount > 0 ? ' (' + pendingCount + ')' : '') + '</button>' +
      '</div>'
    )) +
    '<button type="button" class="btn btn-primary btn-sm" id="open-bulk-keluar-btn">' + iconSvg('table') + '<span>Bulk Keluar</span></button>' +
    '<button type="button" class="btn btn-wa btn-sm" id="keluar-wa-btn">' + iconSvg('whatsapp') + '<span>Slip WA</span></button>' +
    '</div>';

  if (outboundCartWarehouse !== appState.W.cur) {
    outboundCartWarehouse = appState.W.cur;
    outboundCart = [];
    lastSmartSearchQuery = '';
  }

  var html = pageHeaderHtml(
    'Barang Keluar',
    appState.keluarRole === 'stockkeeper'
      ? 'Ketik nama barang untuk mencari di seluruh lokasi gudang, pilih barang & lokasi asal, lalu isi jumlah keluar.'
      : 'Antrean Admin untuk memproses data keluar Stockkeeper ke sistem Ancantho sesuai lokasi, isi admin & keterangan, lalu Submit Done.',
    roleSwitcher
  );

  var q = appState.searchState.keluar.trim().toUpperCase();
  var keluarPeriodLabel = getPeriodLabel(appState.keluarPeriod, appState.keluarFrom, appState.keluarTo);
  var keluarToolbarControls =
    '<select id="keluar-period-filt" class="input filter-select" aria-label="Filter Periode Barang Keluar">' +
    '<option value="all"' + (appState.keluarPeriod === 'all' ? ' selected' : '') + '>Semua Waktu</option>' +
    '<option value="month"' + (appState.keluarPeriod === 'month' ? ' selected' : '') + '>Bulan Ini</option>' +
    '<option value="today"' + (appState.keluarPeriod === 'today' ? ' selected' : '') + '>Hari Ini</option>' +
    '<option value="week"' + (appState.keluarPeriod === 'week' ? ' selected' : '') + '>7 Hari Terakhir</option>' +
    '<option value="prev_month"' + (appState.keluarPeriod === 'prev_month' ? ' selected' : '') + '>Bulan Lalu</option>' +
    '<option value="custom"' + (appState.keluarPeriod === 'custom' ? ' selected' : '') + '>Rentang Tanggal</option>' +
    '</select>' +
    (appState.keluarPeriod === 'custom'
      ? '<input id="keluar-from" type="date" class="input filter-date" value="' + esc(appState.keluarFrom || '') + '" aria-label="Dari tanggal" />' +
        '<input id="keluar-to" type="date" class="input filter-date" value="' + esc(appState.keluarTo || '') + '" aria-label="Sampai tanggal" />'
      : '') +
    '<button type="button" class="btn btn-primary btn-sm" id="keluar-export-xlsx-btn">' + iconSvg('download') + '<span>Download Excel (.xlsx)</span></button>';
  var activeFilteredKeluar: any[] = [];

  if (appState.keluarRole === 'stockkeeper') {
    var pre = window.__keluarPrefill || null;
    window.__keluarPrefill = null;

    var editItem = appState.keluarEditId ? allKeluar.find(function (x) { return x.id === appState.keluarEditId; }) : null;
    if (editItem && isSkOut && isMasukAncanthoDone(editItem)) editItem = null;
    if (appState.keluarEditId && !editItem) appState.keluarEditId = '';

    var defaultSk = editItem ? (editItem.by || '') : (appState.keluarStockkeeperName || appState.masukStockkeeperName || appState.W.user || '');
    var defaultLok = editItem ? (editItem.lok || '') : (pre && pre.lok ? normLoc(pre.lok) : (appState.scanPref.lockLoc ? appState.scanPref.lastLoc : ''));
    
    var defaultQty = editItem ? String(editItem.qty || '') : (pre && pre.qty ? String(pre.qty) : '');
    var latestRow = isSkOut ? allKeluar.find(function (r) { return !isMasukAncanthoDone(r); }) : (allKeluar[0] || null);
    var rapidOutRow = (!editItem && appState.lastRapidKeluarId)
      ? allKeluar.find(function (x) { return x.id === appState.lastRapidKeluarId && !isMasukAncanthoDone(x); })
      : null;

    var editTxWibOut = editItem ? getRecordTxTimestamp(editItem) : '';
    html += '<div class="card' + (editItem ? ' masuk-edit-card' : '') + '">' +
      '<div class="card-header">' +
      '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">' +
      '<h2 class="card-title">' + (editItem ? 'Edit Barang Keluar Sebelumnya' : 'Input Stockkeeper') + '</h2>' +
      (editItem ? '<span class="badge badge-warn">Sedang Edit (' + esc(editTxWibOut) + ')</span>' : '') +
      '</div>' +
      '<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">' +
      (!editItem && latestRow ? '<button type="button" class="btn btn-sm" id="out-edit-last-btn">Edit Input Terakhir</button>' : '') +
      '<label style="display:inline-flex;align-items:center;gap:5px;font-size:12.5px;font-weight:600;cursor:pointer"><input id="out-lock-loc" type="checkbox"' + (appState.scanPref.lockLoc ? ' checked' : '') + ' /> Kunci Lokasi</label>' +
      '<label style="display:inline-flex;align-items:center;gap:5px;font-size:12.5px;font-weight:600;cursor:pointer"><input id="out-sound-chk" type="checkbox"' + (appState.soundEnabled ? ' checked' : '') + ' /> Beep</label>' +
      '</div></div>' +
      '<form id="form-keluar" class="form-grid">' +
      '<div class="field"><label for="out-sk-name">Nama Stockkeeper</label><input id="out-sk-name" type="text" class="input" value="' + esc(defaultSk) + '" placeholder="Mis. Sari / Budi" required /></div>' +
      '<div class="field"><label for="out-wib-time">' + (editItem ? 'Waktu Input Awal (WIB)' : 'Waktu Input Otomatis (WIB)') + '</label>' +
      '<input id="out-wib-time" type="text" class="input mono ts-live-input" readonly' +
      (editItem ? '' : ' data-live-wib-clock="input"') +
      ' value="' + esc(editItem ? (editTxWibOut + ' WIB') : (formatWibDateTime() + ' WIB')) + '" aria-label="Waktu Input Otomatis WIB" />' +
      (editItem ? '<div class="muted mono" style="font-size:11px;margin-top:3px">Edit dicatat otomatis: <span data-live-wib-clock="text">' + esc(formatWibDateTime() + ' WIB') + '</span></div>' : '') +
      '</div>' +

      // 1. SMART SEARCH BY PRODUCT NAME (ALL LOCATIONS ACROSS WAREHOUSE)
      '<div class="field span-2" style="grid-column:1 / -1">' +
      '<div class="ks-search-box">' +
      '<div class="ks-search-label-row">' +
      '<label for="out-smart-search">1. Cari Nama Barang (Smart Search — Seluruh Lokasi Gudang)</label>' +
      '<label style="display:inline-flex;align-items:center;gap:5px;font-size:12px;font-weight:500;cursor:pointer;color:var(--text-muted)">' +
      '<input id="out-smart-only-stock" type="checkbox"' + (smartSearchOnlyInStock ? ' checked' : '') + ' /> Hanya stok tersedia</label>' +
      '</div>' +
      '<div class="ks-search-input-row">' +
      '<div class="ks-search-input-wrap">' +
      '<input id="out-smart-search" type="text" class="input" autocomplete="off" enterkeyhint="search" placeholder="Ketik nama barang (bisa sebagian kata, acak urutan, atau typo ringan)…" value="' + esc(editItem ? '' : lastSmartSearchQuery) + '" />' +
      '<button type="button" id="out-smart-clear" class="ks-clear-btn" title="Bersihkan pencarian" aria-label="Bersihkan pencarian" hidden>×</button>' +
      '</div>' +
      '<button type="button" id="out-scan-product" class="btn btn-sm">Scan Barcode</button>' +
      '</div>' +
      '<div class="muted" style="font-size:11.5px;margin-top:6px">Kenali barang lewat nama — sistem otomatis mengambil SKU dan menampilkan seluruh lokasi penyimpanan beserta stoknya. Pilih hasil yang tepat sebelum mengisi Qty.</div>' +
      '<div id="out-smart-results" hidden></div>' +
      '</div>' +
      '<div id="out-selected-panel" hidden></div>' +
      '</div>' +

      // 2. LOCATION & OPTIONAL RACK-FIRST FALLBACK (100% preserved)
      '<div class="field"><label for="out-lok">2. Lokasi Asal Pengeluaran *</label><div class="scan-row"><input id="out-lok" type="text" class="input" list="dl-keluar-lokasi" value="' + esc(defaultLok) + '" autocapitalize="characters" enterkeyhint="next" placeholder="Pilih dari daftar lokasi di atas atau scan rak" autocomplete="off" required /><button type="button" id="out-scan-location" class="btn">Scan Lokasi</button></div><div id="out-loc-chips" class="fefo-chip-row"></div></div>' +
      '<div class="field"><label for="out-exp">Expiry Date</label><select id="out-exp" class="input"></select><small>FEFO hanya saran. Pilih expiry sesuai batch fisik.</small></div>' +
      '<div class="field"><label for="out-qty">3. Qty Keluar *</label><input id="out-qty" type="text" inputmode="decimal" enterkeyhint="done" class="input num" value="' + esc(defaultQty) + '" placeholder="0" required /></div>' +
      '<div class="field"><label for="out-sku">SKU (Otomatis dari Master)</label><input id="out-sku" class="input mono" readonly placeholder="Terisi otomatis setelah pilih barang" /></div>' +
      '<div class="field"><label for="out-bc">Barcode (Otomatis)</label><input id="out-bc" type="text" class="input mono" readonly placeholder="Terisi otomatis dari master produk" /><div id="out-prod-preview" class="muted" style="font-size:12px;margin-top:4px"></div></div>' +
      '<div class="field"><label for="out-product">Barang di Lokasi Ini (Alternatif Scan Rak)</label><select id="out-product" class="input" aria-describedby="out-product-status"></select>' +
      '<div id="out-product-status" class="muted" style="font-size:11.5px;margin-top:4px" aria-live="polite"></div></div>' +
      '<div class="field" style="grid-column:1 / -1"><div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">' +
      (editItem
        ? '<button type="submit" class="btn btn-primary">Simpan Perubahan</button><button type="button" class="btn" id="out-cancel-edit-btn">Batal</button>'
        : (outboundCart.length > 0
            ? '<button type="button" class="btn btn-primary" id="out-add-cart-btn">+ Tambah ke Daftar Keluar</button>' +
              '<button type="submit" class="btn" id="out-direct-submit-btn">Simpan Baris Ini Saja</button>'
            : '<button type="submit" class="btn btn-primary" id="out-direct-submit-btn">Simpan Barang Keluar</button>' +
              '<button type="button" class="btn" id="out-add-cart-btn">+ Tambah ke Daftar (Multi-Barang / Multi-Lokasi)</button>')) +
      '</div></div>' +
      '</form>' +
      '<datalist id="dl-keluar-lokasi">' + locOpts + '</datalist>' +
      (!editItem ? '<div id="out-cart-container"></div>' : '') +
      (rapidOutRow ? (
        '<div class="rapid-strip">' +
        '<div class="rapid-strip-info"><strong>Barang keluar terakhir:</strong> ' + esc(rapidOutRow.nama || rapidOutRow.sku) + ' · <span class="masuk-loc-pill">' + esc(rapidOutRow.lok) + '</span> · Keluar saat ini <strong class="num">-' + fmtNum(rapidOutRow.qty) + ' PCS</strong> · <span class="mono" style="font-size:12px">' + esc(getRecordUpdatedTimestamp(rapidOutRow)) + ' WIB</span></div>' +
        '<div class="rapid-strip-actions">' +
        '<button type="button" class="btn btn-primary btn-sm" data-rapid-out="1">+1</button>' +
        '<button type="button" class="btn btn-sm" data-rapid-out="5">+5</button>' +
        '<button type="button" class="btn btn-sm" data-rapid-out="-1">Undo -1</button>' +
        '</div></div>'
      ) : '') +
      '<div id="out-live-status"></div>' +
      '</div>';

    var rowsSk = allKeluar.filter(function (r) {
      if (!matchesDatePeriod(r.tgl, appState.keluarPeriod, appState.keluarFrom, appState.keluarTo)) return false;
      if (!q) return true;
      return [r.tgl, r.by, getRecordCreator(r), getRecordTxTimestamp(r), getRecordUpdatedTimestamp(r), r.barcode, r.sku, r.nama, r.lok, r.exp, r.ancanthoBy, r.ancanthoAt, r.ancanthoKet].join(' ').toUpperCase().indexOf(q) >= 0;
    });
    activeFilteredKeluar = rowsSk;
    var shownSk = rowsSk.slice(0, 100);

    html += '<div class="card"><div class="card-header"><h2 class="card-title">Riwayat Input Stockkeeper</h2><span class="muted" style="font-size:12px">Klik Edit jika ada salah input (' + shownSk.length + '/' + rowsSk.length + ' baris · ' + esc(keluarPeriodLabel) + ')</span></div>' +
      '<div class="toolbar">' +
      '<div class="search-wrap"><input id="search-keluar" type="search" class="input" placeholder="Cari stockkeeper, barcode, produk, lokasi…" value="' + esc(appState.searchState.keluar) + '" /><span class="search-kbd">/</span></div>' +
      keluarToolbarControls +
      '<button type="button" class="btn btn-sm" id="copy-keluar-btn">Salin ke Sheets</button>' +
      '</div>' +
      '<div class="table-wrap"><table><thead><tr><th>Waktu (WIB)</th><th>Dibuat Oleh</th><th>Barcode / Produk</th><th>Lokasi</th><th>Expiry Date</th><th class="right">Qty</th><th>Status Validasi</th><th>Ancantho &amp; Diubah (WIB)</th><th class="right">Aksi</th></tr></thead><tbody>';

    if (shownSk.length === 0) {
      html += '<tr><td colspan="9" class="muted" style="text-align:center;padding:24px">Belum ada data input barang keluar.</td></tr>';
    } else {
      shownSk.forEach(function (r) {
        var st = validateKeluarItem(r, d, an.stockMap, false);
        var isDone = isMasukAncanthoDone(r);
        var isEditingRow = editItem && editItem.id === r.id;
        var expBadge = '';
        if (r.exp) {
          var ei = classifyExpiry(r.exp, expMonths);
          expBadge = ' <span class="badge ' + ei.badgeCls + '">' + esc(ei.label) + '</span>';
        }
        var txTime = getRecordTxTimestamp(r);
        var creator = getRecordCreator(r);
        var updatedTime = getRecordUpdatedTimestamp(r);
        html += '<tr' + (isEditingRow ? ' class="tr-highlight"' : '') + '>' +
          '<td class="mono ts-cell">' + esc(txTime) + '</td>' +
          '<td><strong>' + esc(creator) + '</strong></td>' +
          '<td><div class="mono" style="font-size:12px">' + esc(r.barcode || r.sku || '-') + '</div><div style="font-size:12.5px">' + esc(r.nama || '-') + '</div></td>' +
          '<td><span class="masuk-loc-pill">' + esc(r.lok || '-') + '</span></td>' +
          '<td class="num">' + (r.exp ? (esc(r.exp) + expBadge) : '<span class="muted">-</span>') + '</td>' +
          '<td class="right num"><strong>-' + fmtNum(r.qty) + '</strong></td>' +
          '<td><span class="badge badge-' + st.cls + '">' + esc(st.text) + '</span></td>' +
          '<td>' + (isDone
            ? '<span class="badge badge-ok">✓ Done Transfer</span>' +
              (r.ancanthoBy ? '<div class="muted" style="font-size:11px;margin-top:2px">' + esc(r.ancanthoBy) + '</div>' : '') +
              (r.ancanthoAt ? '<div class="muted mono" style="font-size:11px;margin-top:1px">Done: ' + esc(formatLegacyOrWibTimestamp(r.ancanthoAt, r.tgl || '')) + '</div>' : '')
            : isSkOut
              ? '<span class="badge badge-warn">Menunggu Admin</span>'
              : '<button type="button" class="btn btn-primary btn-sm" data-keluar-done="' + esc(r.id) + '">Done Transfer</button>') +
          '<div class="muted mono" style="font-size:11px;margin-top:2px">Ubah: ' + esc(updatedTime) + '</div></td>' +
          '<td class="right" style="white-space:nowrap">' +
          '<button type="button" class="btn btn-sm" data-detail-keluar="' + esc(r.id) + '">Detail</button> ' +
          ((isSkOut && isDone)
            ? '<span class="muted" style="font-size:11.5px">Terkunci</span>'
            : ('<button type="button" class="btn btn-sm" data-edit-keluar="' + esc(r.id) + '">Edit</button> ' +
              '<button type="button" class="btn btn-sm btn-danger" data-del-keluar="' + esc(r.id) + '">Hapus</button>')) +
          '</td></tr>';
      });
    }
    html += '</tbody></table></div></div>';

    root.innerHTML = html;

    var skNameEl = byId('out-sk-name');
    var smartSearchEl = byId<HTMLInputElement>('out-smart-search');
    var smartClearEl = byId<HTMLButtonElement>('out-smart-clear');
    var smartOnlyStockEl = byId<HTMLInputElement>('out-smart-only-stock');
    var smartResultsEl: HTMLElement = byId('out-smart-results');
    var selectedPanelEl: HTMLElement = byId('out-selected-panel');
    var cartContainerEl: HTMLElement = byId('out-cart-container');
    var bcEl = byId('out-bc');
    var lokEl = byId('out-lok');
    var productEl = byId('out-product');
    var productStatusEl = byId('out-product-status');
    var skuEl = byId('out-sku');
    var locationProducts: any[] = [];
    var selectedProduct: any = null;
    var selectedCatalogEntry: SmartProductEntry | null = null;
    var smartHits: SmartSearchHit[] = [];
    var smartVisibleLimit = 12;
    var smartFocusIdx = -1;
    var expEl = byId('out-exp');
    var qtyEl = byId('out-qty');
    var prodPrevEl = byId('out-prod-preview');
    var locChipsEl = byId('out-loc-chips');
    var liveEl = byId('out-live-status');
    var lockChk = byId('out-lock-loc');
    var soundChk = byId('out-sound-chk');

    skNameEl.addEventListener('input', function () {
      if (!editItem) appState.keluarStockkeeperName = skNameEl.value;
    });
    lockChk.addEventListener('change', function () {
      appState.scanPref.lockLoc = lockChk.checked;
      appState.scanPref.lastLoc = normLoc(lokEl.value);
    });
    soundChk.addEventListener('change', function () {
      appState.soundEnabled = soundChk.checked;
      safeSet(SOUND_KEY, appState.soundEnabled);
    });

    function buildEffectiveStockMap(data, stockMap, includeCartDeductions?: boolean) {
      var copy = Object.assign(Object.create(null), stockMap);
      var currentEdit = editItem && (data.keluar || []).find(function (row) { return row.id === editItem.id && !isRecordDeleted(row); });
      if (currentEdit && currentEdit.tgl && (!data.cutoff || currentEdit.tgl >= data.cutoff) &&
          (data.mode !== 'all' || currentEdit.n === 1)) {
        var oldKey = stockKey(currentEdit.lok, currentEdit.sku, currentEdit.barcode);
        if (copy[oldKey]) {
          copy[oldKey] = Object.assign({}, copy[oldKey], {
            qty: Number(copy[oldKey].qty || 0) + Number(currentEdit.qty || 0)
          });
        } else if (currentEdit.lok && currentEdit.sku) {
          copy[oldKey] = {
            key: oldKey,
            lok: normLoc(currentEdit.lok),
            barcode: normBarcode(currentEdit.barcode),
            sku: normSku(currentEdit.sku),
            nama: currentEdit.nama || '',
            qty: Number(currentEdit.qty || 0)
          };
        }
      }
      if (includeCartDeductions && !editItem && outboundCart.length > 0) {
        outboundCart.forEach(function (item) {
          var ck = stockKey(item.lok, item.sku, item.barcode);
          if (copy[ck]) {
            copy[ck] = Object.assign({}, copy[ck], {
              qty: Number(copy[ck].qty || 0) - Number(item.qty || 0)
            });
          }
        });
      }
      return copy;
    }

    function getCartReservedFor(lok: string, sku: string, barcode: string): number {
      if (editItem || !outboundCart.length) return 0;
      var targetK = stockKey(lok, sku, barcode);
      return outboundCart.reduce(function (sum, item) {
        return stockKey(item.lok, item.sku, item.barcode) === targetK ? sum + Number(item.qty || 0) : sum;
      }, 0);
    }

    var effectiveBaseStockMap = buildEffectiveStockMap(d, an.stockMap, false);
    var availableStock = Object.values(effectiveBaseStockMap) as Record<string, any>[];
    var smartIndex: SmartProductEntry[] = buildSmartProductIndex(d.master, effectiveBaseStockMap, an.batchRows || [], expMonths);

    function findCatalogEntry(skuVal: string, bcVal: string): SmartProductEntry | null {
      var ns = normSku(skuVal);
      var nb = normBarcode(bcVal);
      if (!ns && !nb) return null;
      return (
        smartIndex.find((e) => e.sku === ns && (!nb || e.barcode === nb || e.barcodes.includes(nb))) ||
        smartIndex.find((e) => e.sku === ns) ||
        (nb ? smartIndex.find((e) => e.barcode === nb || e.barcodes.includes(nb)) : null) ||
        null
      );
    }

    function renderSelectedProductPanel() {
      if (!selectedPanelEl) return;
      if (!selectedCatalogEntry) {
        selectedPanelEl.hidden = true;
        selectedPanelEl.innerHTML = '';
        return;
      }
      var entry = selectedCatalogEntry;
      var activeLoc = normLoc(lokEl.value);
      var totalReservedForEntry = entry.locations.reduce(function (s, l) {
        return s + getCartReservedFor(l.lok, entry.sku, l.barcode || entry.barcode);
      }, 0);
      var effectiveTotal = Math.max(0, entry.totalStock - totalReservedForEntry);

      var locsHtml = entry.locations.length
        ? '<div class="ks-loc-grid">' +
          entry.locations
            .map(function (loc, idx) {
              var reserved = getCartReservedFor(loc.lok, entry.sku, loc.barcode || entry.barcode);
              var remain = Math.max(0, loc.qty - reserved);
              var isSel = activeLoc === loc.lok;
              var expTag = loc.fefoExp
                ? '<div style="font-size:11.5px;margin-top:2px">' +
                  (idx === 0 ? '<span class="badge badge-info" style="font-size:10.5px">FEFO #1</span> ' : '') +
                  '<span class="muted">Exp ' + esc(loc.fefoExp) + (loc.fefoLabel ? ' · ' + esc(loc.fefoLabel) : '') + '</span></div>'
                : '<div class="muted" style="font-size:11.5px">Tanpa data expiry</div>';
              var reservedTag =
                reserved > 0
                  ? '<div class="muted" style="font-size:11px">Di daftar: ' + fmtNum(reserved) + ' · Sisa: <strong>' + fmtNum(remain) + ' PCS</strong></div>'
                  : '';
              return (
                '<button type="button" class="ks-loc-card' +
                (isSel ? ' is-active' : '') +
                (remain <= 0 ? ' is-depleted' : '') +
                '" data-ks-pick-loc="' + esc(loc.lok) + '" data-ks-pick-bc="' + esc(loc.barcode || entry.barcode) + '">' +
                '<div class="ks-loc-card-top">' +
                '<span class="ks-loc-name">' + esc(loc.lok) + '</span>' +
                '<span class="ks-loc-qty">' + fmtNum(remain) + ' PCS</span>' +
                '</div>' +
                expTag +
                reservedTag +
                '</button>'
              );
            })
            .join('') +
          '</div>'
        : '<div class="inline-alert warn" style="margin:0">Barang ini terdaftar di Master, tetapi stok tersedia di seluruh lokasi saat ini <strong>0 PCS</strong>.</div>';

      selectedPanelEl.hidden = false;
      selectedPanelEl.innerHTML =
        '<div class="ks-selected-card">' +
        '<div class="ks-selected-head">' +
        '<div>' +
        '<h3 class="ks-selected-title">' + esc(entry.nama) + '</h3>' +
        '<div class="ks-selected-meta">' +
        '<span>SKU: <strong class="mono">' + esc(entry.sku) + '</strong></span>' +
        (entry.barcode ? '<span>Barcode: <strong class="mono">' + esc(entry.barcode) + '</strong></span>' : '') +
        '<span>Total Stok Tersedia: <strong style="color:' + (effectiveTotal > 0 ? 'var(--ok-text)' : 'var(--err-text)') + '">' + fmtNum(effectiveTotal) + ' PCS</strong>' +
        (totalReservedForEntry > 0 ? ' (dari ' + fmtNum(entry.totalStock) + ' PCS)' : '') +
        '</span>' +
        '<span>Lokasi: <strong>' + fmtNum(entry.locationCount) + ' rak</strong></span>' +
        '</div></div>' +
        '<button type="button" class="btn btn-sm" id="ks-change-product-btn">Ganti Barang</button>' +
        '</div>' +
        '<div style="font-size:12px;font-weight:650;color:var(--text-muted);margin-bottom:8px">Pilih lokasi asal pengeluaran (klik lokasi untuk mengisi otomatis):</div>' +
        locsHtml +
        '</div>';

      var changeBtn = byId('ks-change-product-btn');
      if (changeBtn) {
        changeBtn.addEventListener('click', function () {
          selectedCatalogEntry = null;
          selectedProduct = null;
          skuEl.value = '';
          bcEl.value = '';
          if (!appState.scanPref.lockLoc) lokEl.value = '';
          renderSelectedProductPanel();
          syncLocationProducts(false);
          updateLiveStatus();
          if (smartSearchEl) {
            smartSearchEl.focus();
            smartSearchEl.select();
          }
        });
      }

      selectedPanelEl.querySelectorAll<HTMLButtonElement>('[data-ks-pick-loc]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var pickedLoc = normLoc(btn.getAttribute('data-ks-pick-loc') || '');
          var pickedBc = normBarcode(btn.getAttribute('data-ks-pick-bc') || entry.barcode);
          lokEl.value = pickedLoc;
          if (appState.scanPref.lockLoc) appState.scanPref.lastLoc = pickedLoc;
          selectedProduct = {
            lok: pickedLoc,
            sku: entry.sku,
            barcode: pickedBc,
            nama: entry.nama,
          };
          syncLocationProducts(false);
          renderSelectedProductPanel();
          updateLiveStatus();
          qtyEl.focus();
          qtyEl.select();
        });
      });
    }

    function applySelectedCatalogProduct(entry: SmartProductEntry) {
      selectedCatalogEntry = entry;
      if (smartResultsEl) {
        smartResultsEl.hidden = true;
        smartResultsEl.innerHTML = '';
      }
      smartHits = [];
      smartFocusIdx = -1;
      lastSmartSearchQuery = entry.nama;
      if (smartSearchEl) smartSearchEl.value = entry.nama;
      if (smartClearEl) smartClearEl.hidden = false;

      // If locked/typed location already holds this SKU, keep it; if only 1 location exists, pre-fill location for speed; otherwise let user pick location
      var currentLoc = normLoc(lokEl.value);
      var matchingCurrent = entry.locations.find((l) => l.lok === currentLoc);
      if (matchingCurrent) {
        selectedProduct = {
          lok: matchingCurrent.lok,
          sku: entry.sku,
          barcode: matchingCurrent.barcode || entry.barcode,
          nama: entry.nama,
        };
      } else if (entry.locations.length === 1) {
        var onlyLoc = entry.locations[0];
        lokEl.value = onlyLoc.lok;
        selectedProduct = {
          lok: onlyLoc.lok,
          sku: entry.sku,
          barcode: onlyLoc.barcode || entry.barcode,
          nama: entry.nama,
        };
      } else {
        if (!appState.scanPref.lockLoc) lokEl.value = '';
        selectedProduct = {
          lok: '',
          sku: entry.sku,
          barcode: entry.barcode,
          nama: entry.nama,
        };
      }

      syncLocationProducts(false);
      renderSelectedProductPanel();
      updateLiveStatus();
      playBeep(entry.totalStock > 0);
      if (entry.locations.length === 1) {
        qtyEl.focus();
        qtyEl.select();
      }
    }

    function renderSmartSearchResults(rawQuery: string, limitCount: number) {
      if (!smartResultsEl) return;
      var qStr = String(rawQuery || '').trim();
      if (smartClearEl) smartClearEl.hidden = !qStr;
      if (!qStr) {
        smartResultsEl.hidden = true;
        smartResultsEl.innerHTML = '';
        smartHits = [];
        smartFocusIdx = -1;
        return;
      }

      var res = searchSmartProducts(smartIndex, qStr, {
        limit: limitCount,
        offset: 0,
        onlyInStock: smartSearchOnlyInStock,
      });
      smartHits = res.items;
      smartFocusIdx = -1;

      if (res.totalMatches === 0) {
        smartResultsEl.hidden = false;
        smartResultsEl.innerHTML =
          '<div class="ks-results-panel">' +
          '<div class="ks-results-head"><span>Tidak ditemukan barang yang cocok untuk <strong>"' + esc(qStr) + '"</strong>.</span></div>' +
          '<div style="padding:12px 14px;font-size:12.5px" class="muted">Coba ketik kata kunci lain dari nama barang (mis. kata utama, varian, atau ukuran), atau nonaktifkan filter "Hanya stok tersedia".</div>' +
          '</div>';
        return;
      }

      var rowsHtml = res.items
        .map(function (hit, idx) {
          var e = hit.entry;
          var tierBadgeCls =
            hit.matchTier <= 2
              ? 'badge-ok'
              : hit.matchTier === 3
                ? 'badge-info'
                : hit.matchTier === 4
                  ? 'badge-warn'
                  : 'badge-neutral';
          var locChips = e.locations.length
            ? '<div class="ks-result-locs">' +
              e.locations
                .slice(0, 4)
                .map(function (l) {
                  return '<span class="ks-loc-preview"><strong class="mono">' + esc(l.lok) + '</strong>: ' + fmtNum(l.qty) + ' pcs</span>';
                })
                .join('') +
              (e.locations.length > 4
                ? '<span class="ks-loc-preview">+' + fmtNum(e.locations.length - 4) + ' lokasi lainnya</span>'
                : '') +
              '</div>'
            : '';

          return (
            '<button type="button" class="ks-result-item' + (e.totalStock <= 0 ? ' is-empty' : '') + '" data-ks-hit-idx="' + idx + '">' +
            '<div class="ks-result-top">' +
            '<span class="ks-result-name">' + highlightMatchedTerms(e.nama, qStr) + '</span>' +
            '<span class="badge ' + tierBadgeCls + '" style="flex:none">' + esc(hit.matchLabel) + ' · ' + hit.relevancePct + '%</span>' +
            '</div>' +
            '<div class="ks-result-meta">' +
            '<span>Total Stok: <strong style="color:' + (e.totalStock > 0 ? 'var(--ok-text)' : 'var(--err-text)') + '">' + fmtNum(e.totalStock) + ' PCS</strong></span>' +
            '<span><strong>' + fmtNum(e.locationCount) + '</strong> lokasi</span>' +
            '<span class="mono">SKU: ' + esc(e.sku) + '</span>' +
            (e.barcode ? '<span class="mono">BC: ' + esc(e.barcode) + '</span>' : '') +
            (hit.matchedAlias ? '<span class="badge badge-neutral">Alias: ' + esc(hit.matchedAlias) + '</span>' : '') +
            '</div>' +
            locChips +
            '</button>'
          );
        })
        .join('');

      var moreBtnHtml = res.hasMore
        ? '<div class="ks-results-footer"><button type="button" class="btn btn-sm" id="ks-load-more-btn">Tampilkan lebih banyak (' +
          fmtNum(res.items.length) + ' / ' + fmtNum(res.totalMatches) + ' hasil)</button></div>'
        : '';

      smartResultsEl.hidden = false;
      smartResultsEl.innerHTML =
        '<div class="ks-results-panel">' +
        '<div class="ks-results-head">' +
        '<span>Menampilkan <strong>' + fmtNum(res.items.length) + '</strong> dari <strong>' + fmtNum(res.totalMatches) + '</strong> barang relevan</span>' +
        '<span>Klik barang yang tepat untuk melihat semua lokasinya</span>' +
        '</div>' +
        '<div class="ks-results-list" role="listbox" aria-label="Hasil pencarian barang">' +
        rowsHtml +
        '</div>' +
        moreBtnHtml +
        '</div>';

      smartResultsEl.querySelectorAll<HTMLButtonElement>('[data-ks-hit-idx]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var idx = Number(btn.getAttribute('data-ks-hit-idx'));
          if (smartHits[idx]) applySelectedCatalogProduct(smartHits[idx].entry);
        });
      });

      var moreBtn = byId('ks-load-more-btn');
      if (moreBtn) {
        moreBtn.addEventListener('click', function () {
          smartVisibleLimit = Math.min(50, smartVisibleLimit + 12);
          renderSmartSearchResults(smartSearchEl ? smartSearchEl.value : qStr, smartVisibleLimit);
        });
      }
    }

    function updateSmartFocusVisual() {
      if (!smartResultsEl) return;
      smartResultsEl.querySelectorAll<HTMLElement>('[data-ks-hit-idx]').forEach(function (el, idx) {
        var active = idx === smartFocusIdx;
        el.classList.toggle('is-focused', active);
        if (active) el.scrollIntoView({ block: 'nearest' });
      });
    }

    if (smartSearchEl) {
      var debouncedSmartSearch = debounceFn(function () {
        lastSmartSearchQuery = smartSearchEl.value;
        smartVisibleLimit = 12;
        renderSmartSearchResults(smartSearchEl.value, smartVisibleLimit);
      }, 160);
      smartSearchEl.addEventListener('input', function () {
        if (smartClearEl) smartClearEl.hidden = !smartSearchEl.value.trim();
        debouncedSmartSearch();
      });
      smartSearchEl.addEventListener('keydown', function (e) {
        if (e.key === 'ArrowDown' && smartHits.length > 0) {
          e.preventDefault();
          smartFocusIdx = (smartFocusIdx + 1) % smartHits.length;
          updateSmartFocusVisual();
        } else if (e.key === 'ArrowUp' && smartHits.length > 0) {
          e.preventDefault();
          smartFocusIdx = smartFocusIdx <= 0 ? smartHits.length - 1 : smartFocusIdx - 1;
          updateSmartFocusVisual();
        } else if (e.key === 'Enter') {
          e.preventDefault();
          // Require explicit user highlight (ArrowDown/ArrowUp) to confirm; NEVER blindly auto-select first fuzzy hit
          if (smartFocusIdx >= 0 && smartHits[smartFocusIdx]) {
            applySelectedCatalogProduct(smartHits[smartFocusIdx].entry);
          } else {
            smartVisibleLimit = 12;
            renderSmartSearchResults(smartSearchEl.value, smartVisibleLimit);
          }
        } else if (e.key === 'Escape') {
          if (smartResultsEl) smartResultsEl.hidden = true;
          smartFocusIdx = -1;
        }
      });
    }

    if (smartClearEl && smartSearchEl) {
      smartClearEl.hidden = !smartSearchEl.value.trim();
      smartClearEl.addEventListener('click', function () {
        smartSearchEl.value = '';
        lastSmartSearchQuery = '';
        renderSmartSearchResults('', 12);
        smartSearchEl.focus();
      });
    }

    if (smartOnlyStockEl) {
      smartOnlyStockEl.addEventListener('change', function () {
        smartSearchOnlyInStock = smartOnlyStockEl.checked;
        if (smartSearchEl && smartSearchEl.value.trim()) {
          smartVisibleLimit = 12;
          renderSmartSearchResults(smartSearchEl.value, smartVisibleLimit);
        }
      });
    }

    var scanProductBtn = byId('out-scan-product');
    if (scanProductBtn) {
      scanProductBtn.addEventListener('click', function () {
        openCameraScanner(function (code) {
          var clean = String(code || '').trim();
          if (!clean) return;
          if (smartSearchEl) smartSearchEl.value = clean;
          lastSmartSearchQuery = clean;
          var directHit = findCatalogEntry(clean, clean);
          if (directHit) {
            applySelectedCatalogProduct(directHit);
          } else {
            smartVisibleLimit = 12;
            renderSmartSearchResults(clean, smartVisibleLimit);
          }
        });
      });
    }

    function renderOutboundCart() {
      if (!cartContainerEl || editItem) return;
      if (!outboundCart.length) {
        cartContainerEl.innerHTML = '';
        return;
      }
      var totalPcs = outboundCart.reduce(function (s, x) { return s + Number(x.qty || 0); }, 0);
      var uniqueSkuCount = new Set(outboundCart.map((x) => x.sku)).size;
      cartContainerEl.innerHTML =
        '<div class="ks-cart-card">' +
        '<div class="ks-cart-head">' +
        '<div><h3 class="card-title" style="margin:0">Daftar Barang Keluar Sesi Ini (' + fmtNum(outboundCart.length) + ' baris lokasi)</h3>' +
        '<div class="muted" style="font-size:12px">' + fmtNum(uniqueSkuCount) + ' produk · Total <strong>' + fmtNum(totalPcs) + ' PCS</strong> · Setiap lokasi dicatat terpisah.</div></div>' +
        '<button type="button" class="btn btn-sm" id="out-clear-cart-btn">Kosongkan Daftar</button>' +
        '</div>' +
        '<div class="table-wrap"><table><thead><tr><th>#</th><th>Nama Barang &amp; SKU</th><th>Lokasi Asal</th><th>Expiry</th><th class="right">Qty</th><th class="right">Aksi</th></tr></thead><tbody>' +
        outboundCart
          .map(function (item, idx) {
            return (
              '<tr>' +
              '<td class="num">' + (idx + 1) + '</td>' +
              '<td><strong>' + esc(item.nama) + '</strong><div class="muted mono" style="font-size:11px">SKU: ' + esc(item.sku) + (item.barcode ? ' · ' + esc(item.barcode) : '') + '</div></td>' +
              '<td><span class="masuk-loc-pill">' + esc(item.lok) + '</span></td>' +
              '<td class="num">' + esc(item.exp || '—') + '</td>' +
              '<td class="right num"><strong>-' + fmtNum(item.qty) + '</strong></td>' +
              '<td class="right"><button type="button" class="btn btn-sm btn-danger" data-ks-del-cart="' + esc(item.id) + '">Hapus</button></td>' +
              '</tr>'
            );
          })
          .join('') +
        '</tbody></table></div>' +
        '<div class="ks-cart-actions">' +
        '<span class="muted" style="font-size:12.5px">Anda masih bisa menambah lokasi lain untuk barang yang sama, atau mencari barang lain di atas.</span>' +
        '<button type="button" class="btn btn-primary" id="out-commit-cart-btn">Simpan Semua Barang Keluar (' + fmtNum(outboundCart.length) + ' baris · ' + fmtNum(totalPcs) + ' PCS)</button>' +
        '</div></div>';

      cartContainerEl.querySelectorAll<HTMLButtonElement>('[data-ks-del-cart]').forEach(function (b) {
        b.addEventListener('click', function () {
          var cid = b.getAttribute('data-ks-del-cart') || '';
          outboundCart = outboundCart.filter((x) => x.id !== cid);
          renderOutboundCart();
          renderSelectedProductPanel();
          updateLiveStatus();
          if (!outboundCart.length) renderApp();
        });
      });

      var clearCartBtn = byId('out-clear-cart-btn');
      if (clearCartBtn) {
        clearCartBtn.addEventListener('click', function () {
          outboundCart = [];
          renderApp();
        });
      }

      var commitCartBtn = byId('out-commit-cart-btn');
      if (commitCartBtn) {
        commitCartBtn.addEventListener('click', function () {
          commitOutboundCart();
        });
      }
    }

    function commitOutboundCart() {
      var skName = String(skNameEl.value || '').trim();
      if (!skName) {
        playBeep(false);
        showToast('Nama Stockkeeper wajib diisi', 'warn');
        skNameEl.focus();
        return;
      }
      if (!outboundCart.length) {
        showToast('Daftar barang keluar masih kosong', 'warn');
        return;
      }

      var dSave = curData();
      var runningMap = Object.assign(Object.create(null), computeStockForMode(dSave));
      var tgl = todayISO();

      // Validate ALL rows sequentially against running stock before mutating anything
      for (var i = 0; i < outboundCart.length; i++) {
        var row = outboundCart[i];
        var chk = validateKeluarItem(
          { tgl: tgl, lok: row.lok, sku: row.sku, barcode: row.barcode, qty: row.qty },
          dSave,
          runningMap,
          true
        );
        if (!chk.ok) {
          playBeep(false);
          showToast('Baris #' + (i + 1) + ' (' + row.nama + ' · ' + row.lok + '): ' + chk.text, 'err');
          return;
        }
        var k = stockKey(row.lok, row.sku, row.barcode);
        if (runningMap[k]) {
          runningMap[k] = Object.assign({}, runningMap[k], {
            qty: Number(runningMap[k].qty || 0) - Number(row.qty || 0),
          });
        }
      }

      appState.keluarStockkeeperName = skName;
      appState.W.user = skName;
      saveRegistry();

      var lastId = '';
      var totalPcsCommitted = 0;
      outboundCart.forEach(function (item) {
        var newOutId = uid();
        var createdOut = stampCreateMetadata(
          {
            id: newOutId,
            tgl: tgl,
            barcode: item.barcode,
            sku: item.sku,
            nama: item.nama,
            lok: item.lok,
            qty: item.qty,
            exp: item.exp,
            ket: '',
            by: skName,
            n: 1,
            ancanthoDone: false,
            ancanthoBy: '',
            ancanthoKet: '',
            ancanthoAt: '',
          },
          { actor: skName }
        );
        dSave.keluar.push(createdOut);
        recordAuditEvent(dSave, {
          module: 'BARANG_KELUAR',
          action: 'CREATE',
          entityId: createdOut.id,
          entityLabel: (createdOut.sku || '') + ' · ' + (createdOut.nama || ''),
          actor: skName,
          summary: 'Input Barang Keluar ' + (createdOut.nama || createdOut.sku) + ' (' + item.lok + ', -' + item.qty + ')',
          after: createdOut,
        });
        lastId = newOutId;
        totalPcsCommitted += Number(item.qty || 0);
      });

      var savedCount = outboundCart.length;
      outboundCart = [];
      lastSmartSearchQuery = '';
      appState.lastRapidKeluarId = lastId;
      writeWarehouseData(appState.W.cur, dSave);
      playBeep(true);
      showToast(
        savedCount + ' baris barang keluar dicatat oleh ' + skName + ' (-' + fmtNum(totalPcsCommitted) + ' PCS)',
        'ok'
      );
      renderApp();
      setTimeout(function () {
        var nextSearch = byId('out-smart-search');
        if (nextSearch) nextSearch.focus();
      }, 20);
    }

    function syncLocationProducts(autoSelect) {
      var location = normLoc(lokEl.value);
      locationProducts = location ? availableStock.filter(function (row) {
        return row.lok === location && row.qty > 0;
      }).sort(function (first, second) {
        return (first.nama || first.sku).localeCompare(second.nama || second.sku) ||
          first.sku.localeCompare(second.sku) || first.barcode.localeCompare(second.barcode);
      }) : [];
      productEl.innerHTML = '<option value="">Pilih barang di lokasi ini</option>' + locationProducts.map(function (row, index) {
        var barcode = row.barcode ? ' · Barcode ' + row.barcode : '';
        return '<option value="' + index + '">' + esc((row.nama || row.sku) +
          ' · SKU ' + row.sku + barcode + ' · ' + fmtNum(row.qty) + ' PCS') + '</option>';
      }).join('');
      productEl.disabled = !locationProducts.length;
      productEl.size = 1;
      productStatusEl.textContent = !location
        ? 'Opsional jika scan rak dulu — atau gunakan Smart Search Nama Barang di atas.'
        : !locationProducts.length
          ? 'Tidak ada stok tersedia di lokasi ini.'
          : locationProducts.length + ' barang tersedia di lokasi ' + location + '.';

      var product = selectedProduct;
      var index = product ? locationProducts.findIndex(function (row) {
        return row.sku === product.sku && (!product.barcode || row.barcode === product.barcode);
      }) : -1;
      if (index >= 0) {
        selectLocationProduct(locationProducts[index]);
      } else if (selectedCatalogEntry) {
        // Keep Smart Search selected product metadata visible even while user picks a valid location
        selectLocationProduct({
          lok: location,
          sku: selectedCatalogEntry.sku,
          barcode: selectedCatalogEntry.barcode,
          nama: selectedCatalogEntry.nama,
        });
      } else {
        selectLocationProduct(null);
      }
      if (index < 0 && autoSelect && locationProducts.length === 1 && !selectedCatalogEntry) {
        selectLocationProduct(locationProducts[0]);
        var hit = findCatalogEntry(locationProducts[0].sku, locationProducts[0].barcode);
        if (hit) selectedCatalogEntry = hit;
        index = 0;
      }
      productEl.value = index < 0 ? '' : String(index);
    }

    function selectLocationProduct(product) {
      selectedProduct = product || null;
      bcEl.value = product ? (product.barcode || '') : '';
      const dates = outboundDates(product);
      const saved = product && editItem && normLoc(editItem.lok) === normLoc(lokEl.value) &&
        normSku(editItem.sku) === product.sku && normBarcode(editItem.barcode) === product.barcode
        ? parseExpDate(editItem.exp) : '';
      expEl.replaceChildren(...dates.map((date, i) => new Option(date + (i === 0 ? ' · Saran FEFO' : ''), date)));
      if (saved && !dates.includes(saved)) expEl.add(new Option(saved + ' · Tercatat', saved));
      if (saved) expEl.value = saved;
      if (!expEl.options.length) expEl.add(new Option('Belum ada data expiry', ''));
      expEl.disabled = expEl.options.length < 2;
    }

    function outboundDates(product) {
      if (!product || !normLoc(lokEl.value)) return [];
      const dates = (an.batchRows || []).filter(row =>
        normLoc(row.lok) === normLoc(lokEl.value) && normSku(row.sku) === product.sku && row.qty > 0 && row.exp &&
        (!product.barcode || normBarcode(row.barcode) === product.barcode)
      ).map(row => String(row.exp));
      return [...new Set<string>(dates)].sort();
    }

    expEl.addEventListener('change', updateLiveStatus);

    productEl.addEventListener('change', function () {
      var picked = productEl.value === '' ? null : locationProducts[Number(productEl.value)];
      selectLocationProduct(picked);
      selectedCatalogEntry = picked ? findCatalogEntry(picked.sku, picked.barcode) : null;
      renderSelectedProductPanel();
      updateLiveStatus();
    });

    function updateLiveStatus() {
      var lok = normLoc(lokEl.value);
      var prod = selectedProduct;
      skuEl.value = prod ? prod.sku : '';
      var fefoHtml = '';

      if (prod) {
        prodPrevEl.innerHTML = (prod.nama ? 'Produk: <strong>' + esc(prod.nama) + '</strong> · ' : '') + 'SKU <span class="mono">' + esc(prod.sku) + '</span>';
        var fefoSuggestions = buildFefoLocationSuggestions(prod.sku, prod.barcode, d, an);
        if (fefoSuggestions.length > 0 && !selectedCatalogEntry) {
          locChipsEl.innerHTML = fefoSuggestions.slice(0, 6).map(function (m, idx) {
            var expTag = m.exp ? (' · Exp ' + m.exp) : '';
            return '<button type="button" class="fefo-chip' + (idx === 0 ? ' top' : '') + '" data-pick-out-loc="' + esc(m.lok) + '" data-pick-out-exp="' + esc(m.exp || '') + '">' +
              (idx === 0 ? 'FEFO #1 · ' : '') + esc(m.lok) + esc(expTag) + ' (' + fmtNum(m.qty) + ')</button>';
          }).join('');
          locChipsEl.querySelectorAll('[data-pick-out-loc]').forEach(function (chip) {
            chip.addEventListener('click', function () {
              lokEl.value = chip.getAttribute('data-pick-out-loc');
              syncLocationProducts(false);
              if (appState.scanPref.lockLoc) appState.scanPref.lastLoc = normLoc(lokEl.value);
              renderSelectedProductPanel();
              updateLiveStatus();
              qtyEl.focus();
            });
          });
        } else {
          locChipsEl.innerHTML = '';
        }
        var fefo = an.skuExpMap[normSku(prod.sku)];
        if (fefo && fefo.expInfo && fefo.expInfo.isAlert) {
          fefoHtml = '<div class="inline-alert ' + (fefo.expInfo.status === 'warn' ? 'warn' : 'err') + '" style="margin-top:8px">' +
            '⏰ <strong>Prioritas FEFO / Expire:</strong> Batch terdekat <strong>' + esc(fefo.batch || '-') + '</strong> Exp <strong>' + esc(fefo.exp) + '</strong> (' + esc(fefo.expInfo.label) + ', sisa ' + fmtNum(fefo.qty) + ' PCS' + (fefo.lok ? ' di ' + esc(fefo.lok) : '') + ').' +
            '</div>';
        }
      } else {
        prodPrevEl.innerHTML = '';
        locChipsEl.innerHTML = '';
      }

      var ev = parseExpDate(expEl.value);
      var expInfoHtml = '';
      if (ev) {
        var ei = classifyExpiry(ev, expMonths);
        if (ei.isAlert) {
          expInfoHtml = '<div class="inline-alert ' + (ei.status === 'warn' ? 'warn' : 'err') + '" style="margin-top:8px">⚠️ Expire &lt; ' + expMonths + ' bulan: <strong>' + esc(ei.label) + '</strong> (' + esc(ev) + ').</div>';
        }
      }

      if (!lok || !prod) {
        liveEl.innerHTML = fefoHtml + expInfoHtml;
        return;
      }

      var effMap = buildEffectiveStockMap(d, an.stockMap, true);
      var draft = {
        tgl: editItem ? (editItem.tgl || todayISO()) : todayISO(),
        lok: lok,
        sku: prod.sku,
        barcode: prod.barcode,
        qty: parseQty(qtyEl.value)
      };
      var st = validateKeluarItem(draft, d, effMap, true);
      var reservedHere = getCartReservedFor(lok, prod.sku, prod.barcode);
      var reservedNote = reservedHere > 0 ? ' (sudah ' + fmtNum(reservedHere) + ' PCS di daftar keluar sesi ini)' : '';
      liveEl.innerHTML = '<div class="inline-alert ' + (st.cls === 'neutral' ? 'info' : st.cls) + '">' + esc(st.text + reservedNote) + '</div>' + fefoHtml + expInfoHtml;
    }

    if (editItem || pre) {
      var prefilled = editItem || pre;
      selectedProduct = {
        lok: normLoc(prefilled.lok),
        barcode: normBarcode(prefilled.barcode),
        sku: normSku(prefilled.sku),
        nama: prefilled.nama || ''
      };
      selectedCatalogEntry = findCatalogEntry(selectedProduct.sku, selectedProduct.barcode);
      bcEl.value = selectedProduct.barcode;
    }
    syncLocationProducts(true);
    renderSelectedProductPanel();
    renderOutboundCart();
    updateLiveStatus();

    var addCartBtn = byId('out-add-cart-btn');
    if (addCartBtn && !editItem) {
      addCartBtn.addEventListener('click', function () {
        var skName = String(skNameEl.value || '').trim();
        var lok = normLoc(lokEl.value);
        var exp = parseExpDate(expEl.value);
        var qty = parseQty(qtyEl.value);
        var prod = selectedProduct;

        if (!skName) { playBeep(false); showToast('Nama Stockkeeper wajib diisi', 'warn'); skNameEl.focus(); return; }
        if (!prod || !prod.sku) { playBeep(false); showToast('Cari dan pilih barang terlebih dahulu', 'warn'); if (smartSearchEl) smartSearchEl.focus(); return; }
        if (!lok) { playBeep(false); showToast('Pilih lokasi asal pengeluaran terlebih dahulu', 'warn'); lokEl.focus(); return; }
        if (!(qty > 0)) { playBeep(false); showToast('Qty harus lebih dari 0', 'warn'); qtyEl.focus(); return; }

        var effMap = buildEffectiveStockMap(d, an.stockMap, true);
        var chk = validateKeluarItem({ tgl: todayISO(), lok: lok, sku: prod.sku, barcode: prod.barcode, qty: qty }, d, effMap, true);
        if (!chk.ok) {
          playBeep(false);
          showToast(chk.text, 'err');
          return;
        }

        var hadCart = outboundCart.length > 0;
        outboundCart.push({
          id: uid(),
          sku: prod.sku,
          barcode: prod.barcode || '',
          nama: prod.nama || prod.sku,
          lok: lok,
          exp: exp,
          qty: qty,
        });
        qtyEl.value = '';
        playBeep(true);
        showToast('Ditambahkan ke daftar keluar: ' + (prod.nama || prod.sku) + ' · ' + lok + ' (-' + fmtNum(qty) + ' PCS)', 'ok');
        if (!hadCart) {
          // Re-render once so button hierarchy switches to multi-item mode while keeping selected product visible
          renderOutboundCart();
          renderSelectedProductPanel();
          updateLiveStatus();
          var directBtn = byId('out-direct-submit-btn');
          if (directBtn) {
            directBtn.classList.remove('btn-primary');
            directBtn.textContent = 'Simpan Baris Ini Saja';
          }
          addCartBtn.classList.add('btn-primary');
          addCartBtn.textContent = '+ Tambah ke Daftar Keluar';
        } else {
          renderOutboundCart();
          renderSelectedProductPanel();
          updateLiveStatus();
        }
        qtyEl.focus();
      });
    }

    root.querySelectorAll('[data-rapid-out]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var delta = Number(btn.getAttribute('data-rapid-out') || 0);
        if (!appState.lastRapidKeluarId || !delta) return;
        var dNow = curData();
        var target = (dNow.keluar || []).find(function (x) { return x.id === appState.lastRapidKeluarId && !isRecordDeleted(x); });
        if (!target) return;
        var beforeRapidDelta = Object.assign({}, target);
        var nextQty = Number(target.qty || 0) + delta;
        if (nextQty <= 0) {
          stampSoftDeleteMetadata(target);
          recordAuditEvent(dNow, {
            module: 'BARANG_KELUAR',
            action: 'SOFT_DELETE',
            entityId: target.id,
            entityLabel: (target.sku || '') + ' · ' + (target.nama || ''),
            summary: 'Batal rapid scan keluar (soft delete) ' + (target.nama || target.sku),
            before: beforeRapidDelta,
            after: target
          });
          appState.lastRapidKeluarId = '';
          writeWarehouseData(appState.W.cur, dNow);
          showToast('Baris rapid scan keluar dibatalkan', 'ok');
        } else {
          if (delta > 0) {
            var curAn = computeWarehouseAnalysis(dNow);
            var chk = validateKeluarItem({ tgl: target.tgl, lok: target.lok, sku: target.sku, barcode: target.barcode, qty: delta }, dNow, curAn.stockMap, true);
            if (!chk.ok) {
              playBeep(false);
              showToast('Stok tidak cukup untuk +' + delta + ': ' + chk.text, 'err');
              return;
            }
          }
          target.qty = nextQty;
          stampUpdateMetadata(target, beforeRapidDelta);
          recordAuditEvent(dNow, {
            module: 'BARANG_KELUAR',
            action: 'RAPID_SCAN',
            entityId: target.id,
            entityLabel: (target.sku || '') + ' · ' + (target.nama || ''),
            summary: 'Rapid scan (' + (delta > 0 ? '+' : '') + delta + ') ' + (target.nama || target.sku) + ' -> ' + nextQty,
            before: beforeRapidDelta,
            after: target
          });
          writeWarehouseData(appState.W.cur, dNow);
          playBeep(true);
          showToast((delta > 0 ? '+' : '') + delta + ' -> ' + (target.nama || target.sku) + ': -' + fmtNum(nextQty) + ' PCS', 'ok');
        }
        renderApp();
        setTimeout(function () {
          var nextLoc = byId('out-lok');
          if (nextLoc) nextLoc.focus();
        }, 20);
      });
    });

    function finishLocationScan() {
      const latest = curData();
      effectiveBaseStockMap = buildEffectiveStockMap(latest, computeStockForMode(latest), false);
      availableStock = Object.values(effectiveBaseStockMap);
      smartIndex = buildSmartProductIndex(latest.master, effectiveBaseStockMap, computeWarehouseAnalysis(latest).batchRows || [], expMonths);
      if (!selectedCatalogEntry) {
        selectLocationProduct(null);
      }
      syncLocationProducts(true);
      renderSelectedProductPanel();
      updateLiveStatus();
      if (selectedProduct && selectedProduct.sku) qtyEl.focus();
      else if (locationProducts.length > 1) productEl.focus();
      else lokEl.focus();
    }

    byId('out-scan-location').addEventListener('click', function () {
      openCameraScanner(function (code) {
        lokEl.value = normLoc(code);
        finishLocationScan();
      });
    });

    lokEl.addEventListener('input', function () {
      if (!selectedCatalogEntry) {
        selectLocationProduct(null);
      }
      syncLocationProducts(true);
      renderSelectedProductPanel();
      updateLiveStatus();
    });
    qtyEl.addEventListener('input', updateLiveStatus);

    lokEl.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        finishLocationScan();
      }
    });
    qtyEl.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (!editItem && outboundCart.length > 0) {
          var addBtn = byId('out-add-cart-btn');
          if (addBtn) addBtn.click();
        } else {
          byId('form-keluar').requestSubmit();
        }
      }
    });

    var editLastBtn = byId('out-edit-last-btn');
    if (editLastBtn && latestRow) {
      editLastBtn.addEventListener('click', function () {
        appState.keluarEditId = latestRow.id;
        renderApp();
        setTimeout(function () {
          var qEl = byId('out-qty');
          if (qEl) { qEl.focus(); qEl.select(); }
        }, 20);
      });
    }

    var cancelEditBtn = byId('out-cancel-edit-btn');
    if (cancelEditBtn) {
      cancelEditBtn.addEventListener('click', function () {
        appState.keluarEditId = '';
        renderApp();
      });
    }

    byId('form-keluar').addEventListener('submit', function (e) {
      e.preventDefault();
      var skName = String(skNameEl.value || '').trim();
      var lok = normLoc(lokEl.value);
      var exp = parseExpDate(expEl.value);
      var qty = parseQty(qtyEl.value);

      if (!skName) { playBeep(false); showToast('Nama Stockkeeper wajib diisi', 'warn'); skNameEl.focus(); return; }
      var prod = selectedProduct;
      if (!prod || !prod.sku) {
        playBeep(false);
        showToast('Cari dan pilih barang terlebih dahulu', 'warn');
        if (smartSearchEl) smartSearchEl.focus();
        else (productEl.disabled ? lokEl : productEl).focus();
        return;
      }
      if (!lok) { playBeep(false); showToast('Lokasi wajib diisi', 'warn'); lokEl.focus(); return; }
      if (!(qty > 0)) { playBeep(false); showToast('Qty harus lebih dari 0', 'warn'); qtyEl.focus(); return; }

      appState.keluarStockkeeperName = skName;
      appState.W.user = skName;
      saveRegistry();
      if (appState.scanPref.lockLoc) appState.scanPref.lastLoc = lok;

      var dNow = curData();
      var realBc = prod.barcode;
      var sku = prod.sku;
      var nama = prod.nama;
      var tgl = editItem ? (editItem.tgl || todayISO()) : todayISO();

      var effMap = buildEffectiveStockMap(dNow, computeStockForMode(dNow), !editItem);
      var check = validateKeluarItem({ tgl: tgl, lok: lok, sku: sku, barcode: realBc, qty: qty }, dNow, effMap, true);

      function commitOut() {
        var dSave = curData();
        if (editItem) {
          var idx = (dSave.keluar || []).findIndex(function (x) { return x.id === editItem.id && !isRecordDeleted(x); });
          if (idx >= 0) {
            var target = dSave.keluar[idx];
            var beforeEdit = Object.assign({}, target);
            target.by = skName;
            target.barcode = realBc;
            target.sku = sku;
            target.nama = nama;
            target.lok = lok;
            target.exp = exp;
            target.qty = qty;
            stampUpdateMetadata(target, beforeEdit, { actor: skName });
            recordAuditEvent(dSave, {
              module: 'BARANG_KELUAR',
              action: 'UPDATE',
              entityId: target.id,
              entityLabel: (target.sku || '') + ' · ' + (target.nama || ''),
              actor: skName,
              summary: 'Edit Barang Keluar ' + (target.nama || target.sku) + ' (' + target.lok + ', Qty ' + target.qty + ')',
              before: beforeEdit,
              after: target
            });
            writeWarehouseData(appState.W.cur, dSave);
            appState.keluarEditId = '';
            playBeep(true);
            showToast('Perubahan barang keluar disimpan (' + (target.updated_at || formatWibDateTime()) + ' WIB)', 'ok');
            renderApp();
            return;
          }
          showToast('Baris barang keluar sudah tidak tersedia', 'warn');
          return;
        }

        var newOutId = uid();
        var createdOut = stampCreateMetadata({
          id: newOutId,
          tgl: tgl,
          barcode: realBc,
          sku: sku,
          nama: nama,
          lok: lok,
          qty: qty,
          exp: exp,
          ket: '',
          by: skName,
          n: 1,
          ancanthoDone: false,
          ancanthoBy: '',
          ancanthoKet: '',
          ancanthoAt: ''
        }, { actor: skName });
        dSave.keluar.push(createdOut);
        recordAuditEvent(dSave, {
          module: 'BARANG_KELUAR',
          action: 'CREATE',
          entityId: createdOut.id,
          entityLabel: (createdOut.sku || '') + ' · ' + (createdOut.nama || ''),
          actor: skName,
          summary: 'Input Barang Keluar ' + (createdOut.nama || createdOut.sku) + ' (' + lok + ', -' + qty + ')',
          after: createdOut
        });
        appState.lastRapidKeluarId = newOutId;
        lastSmartSearchQuery = '';
        writeWarehouseData(appState.W.cur, dSave);
        playBeep(true);
        showToast('Barang keluar dicatat oleh ' + skName + ' (-' + fmtNum(qty) + ' PCS · ' + (createdOut.tx_at || formatWibDateTime()) + ' WIB)', 'ok');
        renderApp();
        setTimeout(function () {
          var nextSearch = byId('out-smart-search');
          if (nextSearch) nextSearch.focus();
        }, 20);
      }

      if (!check.ok) {
        playBeep(false);
        showToast(check.text, 'err');
        return;
      }
      commitOut();
    });

    root.querySelectorAll('[data-keluar-done]').forEach(function (b) {
      b.addEventListener('click', function () {
        saveKeluarAdminRow(b.getAttribute('data-keluar-done'), true, false);
      });
    });

    root.querySelectorAll('[data-edit-keluar]').forEach(function (b) {
      b.addEventListener('click', function () {
        appState.keluarEditId = b.getAttribute('data-edit-keluar');
        renderApp();
        window.scrollTo({ top: 0, behavior: 'smooth' });
        setTimeout(function () {
          var qEl = byId('out-qty');
          if (qEl) { qEl.focus(); qEl.select(); }
        }, 30);
      });
    });

    root.querySelectorAll('[data-del-keluar]').forEach(function (b) {
      b.addEventListener('click', function () {
        var id = b.getAttribute('data-del-keluar');
        if (appState.keluarEditId === id) appState.keluarEditId = '';
        if (appState.lastRapidKeluarId === id) appState.lastRapidKeluarId = '';
        removeTxSafely('keluar', id);
      });
    });
  } else {
    var activeAdminDefault = appState.keluarAdminName || appState.masukAdminName || appState.W.user || '';
    var pendingPcs = allKeluar.filter(function (r) { return !isMasukAncanthoDone(r); }).reduce(function (s, r) { return s + Number(r.qty || 0); }, 0);
    var donePcs = allKeluar.filter(function (r) { return isMasukAncanthoDone(r); }).reduce(function (s, r) { return s + Number(r.qty || 0); }, 0);

    html += '<div class="kpi-grid kpi-grid-2">' +
      '<div class="kpi-card ' + (pendingCount > 0 ? 'warn' : 'ok') + '"><div class="kpi-top"><div class="kpi-label">Menunggu Input ke Ancantho</div><div class="kpi-tag">Antrean Keluar</div></div><div class="kpi-value num">' + fmtNum(pendingCount) + ' baris</div><div class="kpi-sub">Total ' + fmtNum(pendingPcs) + ' PCS siap diproses sesuai lokasi Stockkeeper</div></div>' +
      '<div class="kpi-card ok"><div class="kpi-top"><div class="kpi-label">Sudah Done di Ancantho</div><div class="kpi-tag">Terverifikasi Admin</div></div><div class="kpi-value num">' + fmtNum(doneCount) + ' baris</div><div class="kpi-sub">Total ' + fmtNum(donePcs) + ' PCS sudah selesai diinput ke Ancantho</div></div>' +
      '</div>';

    var rowsAdmin = allKeluar.filter(function (r) {
      if (!matchesDatePeriod(r.tgl, appState.keluarPeriod, appState.keluarFrom, appState.keluarTo)) return false;
      var isDone = isMasukAncanthoDone(r);
      if (appState.keluarAdminFilter === 'pending' && isDone) return false;
      if (appState.keluarAdminFilter === 'done' && !isDone) return false;
      if (!q) return true;
      return [r.tgl, r.by, getRecordCreator(r), getRecordTxTimestamp(r), getRecordUpdatedTimestamp(r), r.barcode, r.sku, r.nama, r.lok, r.exp, r.ancanthoBy, r.ancanthoAt, r.ancanthoKet].join(' ').toUpperCase().indexOf(q) >= 0;
    });
    activeFilteredKeluar = rowsAdmin;
    var shownAdmin = rowsAdmin.slice(0, 120);

    html += '<div class="card">' +
      '<div class="form-grid" style="margin-bottom:14px">' +
      '<div class="field span-2"><label for="out-admin-name">Nama Admin (Penginput Sistem Ancantho)</label><input id="out-admin-name" type="text" class="input" value="' + esc(activeAdminDefault) + '" placeholder="Mis. Siska / Admin Ancantho" /></div>' +
      '<div class="field span-2"><label>Filter Antrean Ancantho</label><div class="seg-group">' +
      '<button type="button" class="seg-btn' + (appState.keluarAdminFilter === 'pending' ? ' active' : '') + '" data-kadmin-filt="pending">Menunggu (' + pendingCount + ')</button>' +
      '<button type="button" class="seg-btn' + (appState.keluarAdminFilter === 'done' ? ' active' : '') + '" data-kadmin-filt="done">Sudah Done (' + doneCount + ')</button>' +
      '<button type="button" class="seg-btn' + (appState.keluarAdminFilter === 'all' ? ' active' : '') + '" data-kadmin-filt="all">Semua (' + allKeluar.length + ')</button>' +
      '</div></div></div>' +
      '<div class="toolbar">' +
      '<div class="search-wrap"><input id="search-keluar" type="search" class="input" placeholder="Cari stockkeeper, barcode, lokasi, admin, keterangan…" value="' + esc(appState.searchState.keluar) + '" /><span class="search-kbd">/</span></div>' +
      keluarToolbarControls +
      '<button type="button" class="btn btn-sm" id="copy-keluar-btn">Salin ke Sheets</button>' +
      '</div>' +
      '<div class="toolbar"><button type="button" class="btn btn-primary" id="kadmin-bulk-done" disabled>Bulk Done Transfer (0)</button></div>' +
      '<div class="table-wrap"><table><thead><tr>' +
      '<th style="width:44px;text-align:center"><input type="checkbox" id="kadmin-select-all" aria-label="Pilih semua transaksi menunggu yang tampil"></th>' +
      '<th>Waktu &amp; Dibuat Oleh</th>' +
      '<th>Produk &amp; Expire</th>' +
      '<th>Lokasi Asal</th>' +
      '<th class="right">Qty</th>' +
      '<th style="min-width:140px">Admin Penginput</th>' +
      '<th style="min-width:190px">Keterangan Admin</th>' +
      '<th class="right">Aksi</th>' +
      '</tr></thead><tbody>';

    if (shownAdmin.length === 0) {
      html += '<tr><td colspan="8" class="muted" style="text-align:center;padding:24px">' +
        (appState.keluarAdminFilter === 'pending' ? 'Semua data barang keluar Stockkeeper sudah ditandai Done di Ancantho.' : 'Belum ada data yang sesuai filter.') +
        '</td></tr>';
    } else {
      shownAdmin.forEach(function (r) {
        var isDone = isMasukAncanthoDone(r);
        var st = validateKeluarItem(r, d, an.stockMap, false);
        var expBadge = '';
        if (r.exp) {
          var ei = classifyExpiry(r.exp, expMonths);
          expBadge = ' <span class="badge ' + ei.badgeCls + '">' + esc(ei.label) + '</span>';
        }
        var rowAdminVal = r.ancanthoBy || '';
        var txStartOut = getRecordTxTimestamp(r);
        var doneEndOut = isDone && r.ancanthoAt ? formatLegacyOrWibTimestamp(r.ancanthoAt, r.tgl || '') : '';
        var durOut = formatElapsedHMS(txStartOut, doneEndOut || undefined);
        var durOutTag = isDone
          ? '<div class="muted mono" style="font-size:11px">Durasi: ' + esc(durOut) + '</div>'
          : '<div class="muted mono" style="font-size:11px" data-live-duration-start="' + esc(txStartOut) + '" data-live-duration-prefix="Durasi: ">Durasi: ' + esc(durOut) + '</div>';
        html += '<tr>' +
          '<td style="text-align:center"><input type="checkbox" class="masuk-chk" data-kadmin-chk="' + esc(r.id) + '"' + (isDone ? ' disabled' : '') + ' aria-label="Pilih Barang Keluar untuk Bulk Done Transfer" /></td>' +
          '<td><div><strong>' + esc(getRecordCreator(r)) + '</strong></div><div class="muted mono ts-cell">' + esc(txStartOut) + '</div><div class="muted mono" style="font-size:11px">Ubah: ' + esc(getRecordUpdatedTimestamp(r)) + '</div>' + durOutTag + '</td>' +
          '<td><div class="mono" style="font-size:12px">' + esc(r.barcode || r.sku || '-') + '</div><div style="font-size:12.5px">' + esc(r.nama || '-') + '</div>' + (r.exp ? '<div class="num" style="font-size:11.5px;margin-top:2px">Exp: ' + esc(r.exp) + expBadge + '</div>' : '') + '<div style="margin-top:3px"><span class="badge badge-' + st.cls + '">' + esc(st.text) + '</span></div></td>' +
          '<td><span class="masuk-loc-pill">' + esc(r.lok || '-') + '</span></td>' +
          '<td class="right num"><strong>-' + fmtNum(r.qty) + '</strong></td>' +
          '<td><input type="text" class="input masuk-admin-inp" data-kadmin-by="' + esc(r.id) + '" value="' + esc(rowAdminVal) + '" placeholder="' + esc(activeAdminDefault || 'Nama Admin') + '" /></td>' +
          '<td><input type="text" class="input masuk-admin-inp" data-kadmin-ket="' + esc(r.id) + '" value="' + esc(r.ancanthoKet || '') + '" placeholder="Keterangan proses Ancantho…" /></td>' +
          '<td class="right" style="white-space:nowrap">' +
          '<button type="button" class="btn btn-sm" data-detail-keluar="' + esc(r.id) + '">Detail</button> ' +
          (isDone
            ? '<span class="badge badge-ok">✓ Done</span>' + (r.ancanthoAt ? '<div class="muted mono ts-cell" style="margin:2px 0">' + esc(formatLegacyOrWibTimestamp(r.ancanthoAt)) + '</div>' : '') + ' <button type="button" class="btn btn-sm" data-kadmin-undo="' + esc(r.id) + '">Batal</button>'
            : '<button type="button" class="btn btn-primary btn-sm" data-kadmin-submit="' + esc(r.id) + '">Submit Done</button>') +
          '</td></tr>';
      });
    }
    html += '</tbody></table></div></div>';

    root.innerHTML = html;

    var adminNameEl = byId('out-admin-name');
    adminNameEl.addEventListener('input', function () {
      appState.keluarAdminName = adminNameEl.value;
      var ph = appState.keluarAdminName.trim() || appState.masukAdminName.trim() || appState.W.user || 'Nama Admin';
      root.querySelectorAll('[data-kadmin-by]').forEach(function (el) {
        el.setAttribute('placeholder', ph);
      });
    });

    root.querySelectorAll('[data-kadmin-filt]').forEach(function (b) {
      b.addEventListener('click', function () {
        appState.keluarAdminFilter = b.getAttribute('data-kadmin-filt');
        renderApp();
      });
    });

    root.querySelectorAll('[data-kadmin-ket], [data-kadmin-by]').forEach(function (inp) {
      inp.addEventListener('change', function () {
        var id = inp.getAttribute('data-kadmin-ket') || inp.getAttribute('data-kadmin-by');
        saveKeluarAdminRow(id, false, true);
      });
    });

    const bulkWarehouse = appState.W.cur;
    const selectAll = root.querySelector('#kadmin-select-all') as HTMLInputElement;
    const bulkDone = root.querySelector('#kadmin-bulk-done') as HTMLButtonElement;
    const selectable = Array.from<HTMLInputElement>(root.querySelectorAll('[data-kadmin-chk]:not(:disabled)'));
    const selectedRows = () => selectable.filter(check => check.checked);
    function updateBulkDone() {
      const count = selectedRows().length;
      selectAll.disabled = selectable.length === 0;
      selectAll.checked = count > 0 && count === selectable.length;
      selectAll.indeterminate = count > 0 && count < selectable.length;
      bulkDone.disabled = count === 0;
      bulkDone.textContent = 'Bulk Done Transfer (' + count + ')';
    }
    selectAll.onchange = () => {
      selectable.forEach(check => { check.checked = selectAll.checked; });
      updateBulkDone();
    };
    selectable.forEach(check => { check.onchange = updateBulkDone; });
    bulkDone.onclick = () => {
      if (getEffectiveRole() === 'stockkeeper' || appState.W.cur !== bulkWarehouse) return;
      const selected = selectedRows();
      if (!selected.length) return;
      void confirmActionModal({
        title: 'Konfirmasi Bulk Done Transfer',
        message: 'Tandai ' + selected.length + ' transaksi Barang Keluar terpilih sebagai Done Transfer?',
        impact: 'Saldo stok gudang tidak berubah; status antrean Ancantho diperbarui menjadi Done Transfer dan dicatat di Audit Log.',
        confirmLabel: 'Konfirmasi Done Transfer',
        onConfirm: () => {
          const dataNow = curData();
          let changed = 0;
          for (const check of selected) {
            if (saveKeluarAdminRow(check.dataset.kadminChk, true, false, dataNow)) changed++;
          }
          if (!changed) return;
          writeWarehouseData(bulkWarehouse, dataNow);
          playBeep(true);
          showToast(changed + ' transaksi ditandai Done Transfer.', 'ok');
          renderApp();
        },
      });
    };
    updateBulkDone();

    root.querySelectorAll('[data-kadmin-submit]').forEach(function (b) {
      b.addEventListener('click', function () {
        saveKeluarAdminRow(b.getAttribute('data-kadmin-submit'), true, false);
      });
    });

    root.querySelectorAll('[data-kadmin-undo]').forEach(function (b) {
      b.addEventListener('click', function () {
        saveKeluarAdminRow(b.getAttribute('data-kadmin-undo'), false, false);
      });
    });
  }

  function saveKeluarAdminRow(id, nextDone, onlyUpdateFields, batchData?: ReturnType<typeof curData>) {
    if (getEffectiveRole() === 'stockkeeper') return;

    var safeId = CSS.escape(String(id || ''));
    var byInp = root.querySelector('[data-kadmin-by="' + safeId + '"]');
    var ketInp = root.querySelector('[data-kadmin-ket="' + safeId + '"]');
    var adminField = byId('out-admin-name');
    var cloudUser = window.__sgpCloud && window.__sgpCloud.getUser && window.__sgpCloud.getUser();
    var rowAdmin = byInp ? byInp.value.trim() : '';
    var adminWho = rowAdmin || (adminField ? adminField.value.trim() : '') ||
      (cloudUser && (cloudUser.displayName || cloudUser.email)) || appState.keluarAdminName || appState.masukAdminName || appState.W.user;

    if (nextDone && !adminWho) {
      showToast('Isi nama Admin penginput Ancantho terlebih dahulu', 'warn');
      if (byInp) byInp.focus();
      else if (adminField) adminField.focus();
      return;
    }

    var dNow = batchData || curData();
    var target = (dNow.keluar || []).find(function (x) { return x.id === id && !isRecordDeleted(x); });
    if (!target || (nextDone && isMasukAncanthoDone(target))) return;

    var beforeAdmin = Object.assign({}, target);
    if (ketInp) target.ancanthoKet = ketInp.value.trim();
    if (onlyUpdateFields) {
      if (rowAdmin) target.ancanthoBy = rowAdmin;
    } else {
      target.ancanthoDone = nextDone;
      if (nextDone) {
        if (!batchData) appState.keluarAdminName = adminWho;
        target.ancanthoBy = adminWho;
        target.ancanthoAt = formatWibDateTime();
      } else {
        target.ancanthoAt = '';
      }
    }
    stampUpdateMetadata(target, beforeAdmin, { actor: rowAdmin || adminWho || undefined });
    recordAuditEvent(dNow, {
      module: 'BARANG_KELUAR',
      action: onlyUpdateFields ? 'UPDATE' : (nextDone ? 'SUBMIT_ANCANTHO' : 'UNDO_ANCANTHO'),
      entityId: target.id,
      entityLabel: (target.sku || '') + ' · ' + (target.nama || ''),
      actor: rowAdmin || adminWho || undefined,
      summary: onlyUpdateFields
        ? ('Update catatan admin Barang Keluar ' + (target.nama || target.sku))
        : (nextDone ? ('Submit Done Ancantho Barang Keluar ' + (target.nama || target.sku)) : ('Batalkan Done Ancantho Barang Keluar ' + (target.nama || target.sku))),
      before: beforeAdmin,
      after: target
    });

    if (batchData) return true;
    writeWarehouseData(appState.W.cur, dNow);
    if (!onlyUpdateFields) {
      playBeep(true);
      showToast(nextDone ? ('Barang keluar ditandai Done Transfer oleh ' + adminWho) : 'Status dikembalikan ke Menunggu Ancantho', 'ok');
      renderApp();
    }
  }

  root.querySelectorAll('[data-detail-keluar]').forEach(function (b) {
    b.addEventListener('click', function () {
      var id = b.getAttribute('data-detail-keluar');
      var row = allKeluar.find(function (x) { return x.id === id; });
      if (row) openTransactionDetailModal(row, { moduleLabel: 'BARANG KELUAR' });
    });
  });

  root.querySelectorAll('[data-keluar-role]').forEach(function (b) {
    b.addEventListener('click', function () {
      appState.keluarRole = b.getAttribute('data-keluar-role');
      renderApp();
    });
  });

  var bulkKeluarBtn = byId('open-bulk-keluar-btn');
  if (bulkKeluarBtn) {
    bulkKeluarBtn.addEventListener('click', function () {
      openBulkTxModal('keluar');
    });
  }

  var keluarWaBtn = byId('keluar-wa-btn');
  if (keluarWaBtn) {
    keluarWaBtn.addEventListener('click', function () {
      openWhatsappSlipModal(
        'Slip Barang Keluar — WhatsApp',
        'Ringkasan barang keluar hari ini & antrean Ancantho siap kirim via WhatsApp.',
        buildKeluarWhatsappSlip(curData())
      );
    });
  }

  var searchOut = byId('search-keluar');
  if (searchOut) {
    var applyKeluarSearch = debounceFn(function () {
      var wasFocused = document.activeElement && document.activeElement.id === 'search-keluar';
      renderApp();
      if (wasFocused) {
        var s = byId('search-keluar');
        if (s) { s.focus(); s.setSelectionRange(s.value.length, s.value.length); }
      }
    }, 220);
    searchOut.addEventListener('input', function (e) {
      appState.searchState.keluar = targetEl(e).value;
      applyKeluarSearch();
    });
  }

  var keluarPeriodEl = byId('keluar-period-filt') as HTMLSelectElement;
  if (keluarPeriodEl) {
    keluarPeriodEl.addEventListener('change', function () {
      appState.keluarPeriod = keluarPeriodEl.value || 'all';
      renderApp();
    });
  }
  var keluarFromEl = byId('keluar-from') as HTMLInputElement;
  if (keluarFromEl) {
    keluarFromEl.addEventListener('change', function () {
      appState.keluarFrom = keluarFromEl.value || '';
      renderApp();
    });
  }
  var keluarToEl = byId('keluar-to') as HTMLInputElement;
  if (keluarToEl) {
    keluarToEl.addEventListener('change', function () {
      appState.keluarTo = keluarToEl.value || '';
      renderApp();
    });
  }

  var keluarExportBtn = byId('keluar-export-xlsx-btn');
  if (keluarExportBtn) {
    keluarExportBtn.addEventListener('click', function () {
      exportFilteredOutboundExcel(
        getWhMeta(appState.W.cur).nama,
        d,
        an,
        activeFilteredKeluar,
        {
          label: keluarPeriodLabel,
          slug: getPeriodFileSlug(appState.keluarPeriod, appState.keluarFrom, appState.keluarTo)
        }
      );
    });
  }

  var copyBtn = byId('copy-keluar-btn');
  if (copyBtn) {
    copyBtn.addEventListener('click', function () {
      openCopyTSV(
        'Salin Barang Keluar & Status Ancantho',
        ['Waktu (WIB)', 'Dibuat Oleh', 'Tanggal', 'Barcode', 'SKU', 'Nama Produk', 'Lokasi', 'Expiry Date', 'Qty', 'Status Validasi', 'Status Ancantho', 'Admin Ancantho', 'Keterangan Admin', 'Waktu Done (WIB)', 'Terakhir Diubah (WIB)'],
        activeFilteredKeluar.map(function (r) {
          var st = validateKeluarItem(r, d, an.stockMap, false);
          return [
            getRecordTxTimestamp(r),
            getRecordCreator(r),
            r.tgl,
            r.barcode,
            r.sku,
            r.nama,
            r.lok,
            r.exp || '',
            r.qty,
            st.text,
            isMasukAncanthoDone(r) ? 'DONE' : 'MENUNGGU',
            r.ancanthoBy || '',
            r.ancanthoKet || '',
            r.ancanthoAt ? formatLegacyOrWibTimestamp(r.ancanthoAt) : '',
            getRecordUpdatedTimestamp(r)
          ];
        })
      );
    });
  }
}

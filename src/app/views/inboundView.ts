import { receiptKeyFor, datedKey } from '../core/documentDates.ts';
import { renderDocumentComparison } from './suratJalanDocuments.ts';
import { filterActiveRecords, formatElapsedHMS, formatLegacyOrWibTimestamp, formatWibDateTime, getRecordCreator, getRecordTxTimestamp, getRecordUpdatedTimestamp, isRecordDeleted, recordAuditEvent, stampSoftDeleteMetadata, stampUpdateMetadata } from '../core/auditTimestamp.ts';
import { getMasukInboundMatch, isMasukAncanthoDone } from '../core/cycleCountEngine.ts';
import { computeWarehouseAnalysis } from '../core/stockEngine.ts';
import {
  getAllSuppliers,
  normalizeSupplierName,
  normalizeSuratJalanRecord,
  normalizeVehiclePlate,
  upsertSuratJalanRegisterEntries,
  validateSuratJalanHeader,
} from '../core/suratJalan.ts';
import { curData, getWhMeta, whPrefix, writeWarehouseData } from '../core/warehouseRegistry.ts';
import { playBeep } from '../services/scannerService.ts';
import { buildInboundWhatsappSlip, openWhatsappSlipModal } from '../services/transactionService.ts';
import { exportFilteredSuratJalanExcel } from '../services/xlsxService.ts';
import { appState, renderApp, safeGet } from '../state/store.ts';
import {
  closeTextModal,
  confirmDialog,
  iconSvg,
  openCopyTSV,
  openSupplierManagerModal,
  openSuratJalanDetailModal,
  openTextModal,
  openTransactionDetailModal,
  pageHeaderHtml,
  showToast,
} from '../ui/feedback.ts';
import { getEffectiveRole } from '../ui/rbac.ts';
import {
  classifyExpiry,
  esc,
  fmtNum,
  getPeriodFileSlug,
  getPeriodLabel,
  matchesDatePeriod,
  normBarcode,
  normSku,
  parseQty,
  todayISO,
} from '../utils/format.ts';
import { byId, debounceFn, targetEl } from '../utils/dom.ts';

// === HALAMAN 2A: SURAT JALAN & ANTREAN INBOUND (INPUT LANGSUNG PER BARIS ANTREAN) ===
export function getAdminInboundMatches(rows, register) {
  const resolve = receiptKeyFor(filterActiveRecords(register));
  function productKey(row, isSJ = false) {
    return JSON.stringify([isSJ ? datedKey(row) : resolve(row), normSku(row.sku) || normBarcode(row.barcode)]);
  }
  var totals = new Map();
  var documents = new Map();
  (rows || []).forEach(function (row) {
    if (!row || isRecordDeleted(row)) return;
    var key = productKey(row);
    totals.set(key, (totals.get(key) || 0) + Number(row.qty || 0));
  });
  (register || []).forEach(function (rawRow) {
    if (!rawRow || isRecordDeleted(rawRow)) return;
    var row = normalizeSuratJalanRecord(rawRow);
    var docRef = row.noDoc || row.po_delivery_number;
    if (!docRef || !row.sku || !(Number(row.qty) > 0)) return;
    var key = productKey(row, true);
    if (!documents.has(key)) documents.set(key, new Map());
    var byDocument = documents.get(key);
    var docKey = JSON.stringify([row.supplier, docRef, row.po_delivery_number]);
    var document = byDocument.get(docKey) || {
      noDoc: row.noDoc,
      po_delivery_number: row.po_delivery_number,
      vehicle_plate_number: row.vehicle_plate_number,
      driver_name: row.driver_name,
      supplier: row.supplier,
      qty: 0,
      expiries: new Set(),
    };
    document.qty += Number(row.qty);
    if (row.exp) document.expiries.add(row.exp);
    byDocument.set(docKey, document);
  });
  return function (row): Record<string, any> {
    var key = productKey(row);
    var candidates = documents.get(key);
    if (!candidates || candidates.size !== 1) {
      return {
        ...getMasukInboundMatch(row),
        auto: false,
        noDoc: '',
        po_delivery_number: '',
        vehicle_plate_number: '',
        driver_name: '',
        supplier: '',
        countedQty: Number(row.qty || 0),
        expiryMismatch: false,
        multipleDocuments: Boolean(candidates && candidates.size > 1),
      };
    }
    var document = candidates.values().next().value;
    var countedQty = totals.get(key);
    var hasManualRowQty = row.inboundQty !== null && row.inboundQty !== undefined && row.inboundQty !== '';
    var effectiveMatch = hasManualRowQty
      ? getMasukInboundMatch(row)
      : getMasukInboundMatch({ qty: countedQty, inboundQty: document.qty });
    return {
      ...effectiveMatch,
      auto: !hasManualRowQty,
      noDoc: document.noDoc,
      po_delivery_number: document.po_delivery_number,
      vehicle_plate_number: document.vehicle_plate_number,
      driver_name: document.driver_name,
      supplier: document.supplier,
      countedQty: countedQty,
      expiryMismatch: Boolean(row.exp && document.expiries.size && !document.expiries.has(row.exp)),
      multipleDocuments: false,
    };
  };
}

function buildCombinedSuratJalanRows(dNow: any): any[] {
  var base = filterActiveRecords(dNow.inboundRegister).map(normalizeSuratJalanRecord);
  var seen = new Set(
    base.map(function (item) {
      return JSON.stringify([item.tgl, item.supplier, item.po_delivery_number || item.noDoc, item.sku, item.barcode]);
    })
  );
  filterActiveRecords(dNow.masuk).forEach(function (r: any) {
    var docRef = String(r.po_delivery_number || r.noDoc || '').trim();
    if (!docRef || r.inboundQty == null) return;
    var normRow = normalizeSuratJalanRecord({
      id: r.id,
      tgl: r.tgl,
      supplier: r.supplier || '',
      noDoc: r.noDoc || docRef,
      po_delivery_number: r.po_delivery_number || docRef,
      vehicle_plate_number: r.vehicle_plate_number || r.noPlat || '',
      driver_name: r.driver_name || r.driver || '',
      barcode: r.barcode || '',
      sku: r.sku || '',
      nama: r.nama || '',
      exp: r.exp || '',
      qty: r.inboundQty !== null && r.inboundQty !== undefined && r.inboundQty !== '' ? Number(r.inboundQty) : Number(r.qty || 0),
      tx_at: r.tx_at,
      created_at: r.created_at,
      created_by: r.created_by,
      updated_at: r.updated_at,
      updated_by: r.updated_by,
    });
    var k = JSON.stringify([normRow.tgl, normRow.supplier, normRow.po_delivery_number || normRow.noDoc, normRow.sku, normRow.barcode]);
    if (!seen.has(k)) {
      seen.add(k);
      base.push(normRow);
    }
  });
  return base;
}

let showLegacy = false;
export function renderInbound(root, d, _an) {
  if (!showLegacy) {
    renderDocumentComparison(root, d, () => { showLegacy = true; renderApp(); });
    return;
  }
  var expMonths = Number(d.expMonths || 7);
  var allMasuk = filterActiveRecords(d.masuk).slice().reverse();
  var registerKey = whPrefix(appState.W.cur) + 'inboundRegister';
  var registerAllRaw = Array.isArray(d.inboundRegister) ? d.inboundRegister : safeGet(registerKey, []);
  var registerAll = filterActiveRecords(registerAllRaw);
  var adminMatch = getAdminInboundMatches(allMasuk, registerAll);

  var pendingRows = allMasuk.filter(function (r) { return !isMasukAncanthoDone(r); });
  var doneRows = allMasuk.filter(function (r) { return isMasukAncanthoDone(r); });
  var matchedRows = pendingRows.filter(function (r) { return adminMatch(r).matched; });
  var mismatchRows = pendingRows.filter(function (r) { var im = adminMatch(r); return im.hasInbound && !im.matched; });
  var unfilledRows = pendingRows.filter(function (r) { return !adminMatch(r).hasInbound; });
  var pendingPcs = pendingRows.reduce(function (s, r) { return s + Number(r.qty || 0); }, 0);

  var signedInUser = window.__sgpCloud && window.__sgpCloud.getUser && window.__sgpCloud.getUser();
  var activeAdminDefault = String((signedInUser && signedInUser.displayName) || appState.masukAdminName || appState.W.user || '').trim() || 'Admin Gudang';

  var warehouseSuppliers = getAllSuppliers(d);

  var headerActions = '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
    '<button type="button" class="btn btn-sm" id="inb-add-supplier-btn">+ Tambah Supplier</button>' +
    '<button type="button" class="btn btn-wa btn-sm" id="inb-wa-btn">' + iconSvg('whatsapp') + '<span>Slip Surat Jalan WA</span></button>' +
    '</div>';

  var html = pageHeaderHtml(
    'Surat Jalan',
    'Barang input Stockkeeper masuk ke antrean di bawah: isi Qty Surat Jalan, No. SJ/PO, Plat, Nama Pengemudi, Supplier, Nama Admin, lalu Submit Done.',
    headerActions
  );

  html += '<div class="kpi-grid">' +
    '<div class="kpi-card ' + (pendingRows.length > 0 ? 'warn' : 'ok') + ' clickable" data-inb-kpi-filt="pending"><div class="kpi-top"><div class="kpi-label">Menunggu Total</div><div class="kpi-tag">Antrean</div></div><div class="kpi-value num" id="inb-kpi-pending">' + fmtNum(pendingRows.length) + ' baris</div><div class="kpi-sub">Total ' + fmtNum(pendingPcs) + ' PCS belum masuk Ancantho</div></div>' +
    '<div class="kpi-card ok clickable" data-inb-kpi-filt="match"><div class="kpi-top"><div class="kpi-label">✓ Match Siap Submit</div><div class="kpi-tag">Cocok</div></div><div class="kpi-value num" id="inb-kpi-match">' + fmtNum(matchedRows.length) + ' baris</div><div class="kpi-sub">Siap di-submit Done sekaligus</div></div>' +
    '<div class="kpi-card ' + (mismatchRows.length > 0 ? 'warn' : 'ok') + ' clickable" data-inb-kpi-filt="mismatch"><div class="kpi-top"><div class="kpi-label">Selisih Qty</div><div class="kpi-tag">Cek Ulang</div></div><div class="kpi-value num" id="inb-kpi-diff">' + fmtNum(mismatchRows.length) + ' baris</div><div class="kpi-sub">Qty Stockkeeper vs Inbound berbeda</div></div>' +
    '<div class="kpi-card clickable" data-inb-kpi-filt="unfilled"><div class="kpi-top"><div class="kpi-label">Belum Diisi Inbound</div><div class="kpi-tag">Perlu Input</div></div><div class="kpi-value num" id="inb-kpi-unfilled">' + fmtNum(unfilledRows.length) + ' baris</div><div class="kpi-sub">Menunggu input surat jalan &amp; qty</div></div>' +
    '</div>';

  var qInb = String(appState.inboundSearch || '').trim().toUpperCase();
  var inbPeriodLabel = getPeriodLabel(appState.inboundPeriod, appState.inboundFrom, appState.inboundTo);

  var rowsAdmin = allMasuk.filter(function (r) {
    if (!matchesDatePeriod(r.tgl, appState.inboundPeriod, appState.inboundFrom, appState.inboundTo)) return false;
    var isDone = isMasukAncanthoDone(r);
    var im = adminMatch(r);
    if (appState.inboundFilter === 'pending' && isDone) return false;
    if (appState.inboundFilter === 'match' && (isDone || !im.matched)) return false;
    if (appState.inboundFilter === 'mismatch' && (isDone || !im.hasInbound || im.matched)) return false;
    if (appState.inboundFilter === 'unfilled' && (isDone || im.hasInbound)) return false;
    if (appState.inboundFilter === 'done' && !isDone) return false;
    if (!qInb) return true;
    return [
      r.tgl,
      r.supplier || im.supplier,
      r.driver_name || r.driver || im.driver_name,
      r.vehicle_plate_number || r.noPlat || im.vehicle_plate_number,
      r.po_delivery_number || r.noDoc || im.po_delivery_number || im.noDoc,
      r.barcode,
      r.sku,
      r.nama,
      r.lok,
      r.by,
      r.ancanthoBy,
      r.ancanthoKet,
    ].join(' ').toUpperCase().indexOf(qInb) >= 0;
  });
  var shownAdmin = rowsAdmin.slice(0, 120);

  var filteredRegIndexed = (registerAllRaw || [])
    .map(function (rawIb, origIdx) {
      return { raw: rawIb, norm: normalizeSuratJalanRecord(rawIb), origIdx: origIdx };
    })
    .filter(function (item) { return item.raw && !isRecordDeleted(item.raw); })
    .reverse()
    .filter(function (item) {
      var ib = item.norm;
      if (!matchesDatePeriod(ib.tgl, appState.inboundPeriod, appState.inboundFrom, appState.inboundTo)) return false;
      if (!qInb) return true;
      return [ib.tgl, ib.supplier, ib.noDoc, ib.po_delivery_number, ib.vehicle_plate_number, ib.driver_name, ib.barcode, ib.sku, ib.nama, getRecordTxTimestamp(item.raw), getRecordCreator(item.raw)]
        .join(' ')
        .toUpperCase()
        .indexOf(qInb) >= 0;
    });

  var isRegisterTab = appState.inboundFilter === 'register';
  var isAdminRole = getEffectiveRole() !== 'stockkeeper';

  html += '<div class="card">' +
    '<div class="field" style="margin-bottom:14px"><label>Filter Status Antrean Surat Jalan</label><div class="seg-group">' +
    '<button type="button" class="seg-btn' + (appState.inboundFilter === 'pending' ? ' active' : '') + '" data-inb-filt="pending">Semua Menunggu (' + pendingRows.length + ')</button>' +
    '<button type="button" class="seg-btn' + (appState.inboundFilter === 'match' ? ' active' : '') + '" data-inb-filt="match">✓ Match (' + matchedRows.length + ')</button>' +
    '<button type="button" class="seg-btn' + (appState.inboundFilter === 'mismatch' ? ' active' : '') + '" data-inb-filt="mismatch">Selisih (' + mismatchRows.length + ')</button>' +
    '<button type="button" class="seg-btn' + (appState.inboundFilter === 'unfilled' ? ' active' : '') + '" data-inb-filt="unfilled">Belum Diisi (' + unfilledRows.length + ')</button>' +
    '<button type="button" class="seg-btn' + (appState.inboundFilter === 'done' ? ' active' : '') + '" data-inb-filt="done">Sudah Done (' + doneRows.length + ')</button>' +
    '<button type="button" class="seg-btn' + (appState.inboundFilter === 'all' ? ' active' : '') + '" data-inb-filt="all">Semua (' + allMasuk.length + ')</button>' +
    '<button type="button" class="seg-btn' + (isRegisterTab ? ' active' : '') + '" data-inb-filt="register">Dokumen Surat Jalan (' + registerAll.length + ')</button>' +
    '</div></div>';

  html += '<div class="toolbar">' +
    '<div class="search-wrap"><input id="search-inbound" type="search" class="input" placeholder="Cari produk, barcode, supplier, no SJ, plat, pengemudi…" value="' + esc(appState.inboundSearch || '') + '" /><span class="search-kbd">/</span></div>' +
    '<select id="inb-period-filt" class="input filter-select" aria-label="Filter Periode Surat Jalan">' +
    '<option value="all"' + (appState.inboundPeriod === 'all' ? ' selected' : '') + '>Semua Waktu</option>' +
    '<option value="month"' + (appState.inboundPeriod === 'month' ? ' selected' : '') + '>Bulan Ini</option>' +
    '<option value="today"' + (appState.inboundPeriod === 'today' ? ' selected' : '') + '>Hari Ini</option>' +
    '<option value="week"' + (appState.inboundPeriod === 'week' ? ' selected' : '') + '>7 Hari Terakhir</option>' +
    '<option value="prev_month"' + (appState.inboundPeriod === 'prev_month' ? ' selected' : '') + '>Bulan Lalu</option>' +
    '<option value="custom"' + (appState.inboundPeriod === 'custom' ? ' selected' : '') + '>Rentang Tanggal</option>' +
    '</select>' +
    (appState.inboundPeriod === 'custom'
      ? '<input id="inb-from" type="date" class="input filter-date" value="' + esc(appState.inboundFrom || '') + '" aria-label="Dari tanggal" />' +
        '<input id="inb-to" type="date" class="input filter-date" value="' + esc(appState.inboundTo || '') + '" aria-label="Sampai tanggal" />'
      : '') +
    '<button type="button" class="btn btn-primary btn-sm" id="inbound-export-xlsx-btn">' + iconSvg('download') + '<span>Download Excel (.xlsx)</span></button>' +
    '<button type="button" class="btn btn-sm" id="copy-inbound-btn">Salin ke Sheets</button>' +
    '</div>';

  if (!isRegisterTab) {
    html += '<div class="toolbar">' +
      '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
      '<button type="button" class="btn" id="in-paste-inbound-btn">Tempel Stock Inbound</button>' +
      '<button type="button" class="btn btn-primary" id="inb-batch-done-btn"' + (matchedRows.length === 0 ? ' disabled' : '') + '>Submit Done Semua yang Match (' + matchedRows.length + ')</button>' +
      '<button type="button" class="btn btn-primary" id="inb-selected-done-btn" disabled>Bulk Submit Terpilih (0)</button>' +
      '</div></div>';

    html += '<div class="table-wrap"><table><thead><tr>' +
      '<th style="width:40px;text-align:center"><input type="checkbox" id="inb-select-all" class="masuk-chk" title="Pilih semua baris menunggu" aria-label="Pilih semua baris surat jalan" /></th>' +
      '<th>Waktu &amp; Dibuat Oleh</th>' +
      '<th>Produk &amp; Expire</th>' +
      '<th class="right">Qty SK</th>' +
      '<th style="min-width:120px">Qty Surat Jalan &amp; Match</th>' +
      '<th style="min-width:270px">Data Surat Jalan (Supplier, No. SJ, Plat, Pengemudi)</th>' +
      '<th style="min-width:170px">Admin &amp; Keterangan</th>' +
      '<th class="right">Aksi</th>' +
      '</tr></thead><tbody>';

    if (shownAdmin.length === 0) {
      html += '<tr><td colspan="8" class="muted" style="text-align:center;padding:24px">' +
        (appState.inboundFilter === 'pending' ? 'Semua hasil hitung Stockkeeper sudah ditandai Done di Ancantho.' : 'Belum ada data yang sesuai filter ini.') +
        '</td></tr>';
    } else {
      shownAdmin.forEach(function (r) {
        var isDone = isMasukAncanthoDone(r);
        var im = adminMatch(r);
        var expBadge = '';
        if (r.exp) {
          var ei = classifyExpiry(r.exp, expMonths);
          expBadge = ' <span class="badge ' + ei.badgeCls + '">' + esc(ei.label) + '</span>';
        }
        var rowAdminVal = r.ancanthoBy || '';
        var rowInbVal = r.inboundQty !== null && r.inboundQty !== undefined && r.inboundQty !== ''
          ? String(r.inboundQty)
          : (im.hasInbound ? String(im.inboundQty) : '');
        var docNo = r.po_delivery_number || r.noDoc || im.po_delivery_number || im.noDoc || '';
        var supName = normalizeSupplierName(r.supplier || im.supplier || '');
        var plateNo = r.vehicle_plate_number || r.noPlat || im.vehicle_plate_number || '';
        var drvName = r.driver_name || r.driver || im.driver_name || '';
        var hasMultiRackAuto = Boolean(im.auto && im.countedQty !== Number(r.qty));

        var rowSuppliers = warehouseSuppliers.slice();
        if (supName && !rowSuppliers.includes(supName)) rowSuppliers.push(supName);

        var txRawStart = getRecordTxTimestamp(r);
        var doneEndAttr = isDone && r.ancanthoAt ? formatLegacyOrWibTimestamp(r.ancanthoAt, r.tgl || '') : '';
        var durText = formatElapsedHMS(txRawStart, doneEndAttr || undefined);
        var durTag = isDone
          ? '<div class="muted mono" style="font-size:11px">Durasi: ' + esc(durText) + '</div>'
          : '<div class="muted mono" style="font-size:11px" data-live-duration-start="' + esc(txRawStart) + '" data-live-duration-prefix="Durasi: ">Durasi: ' + esc(durText) + '</div>';

        html += '<tr>' +
          '<td style="text-align:center">' +
          (isDone
            ? '<input type="checkbox" class="masuk-chk" checked disabled title="Sudah Done" aria-label="Sudah Done" />'
            : '<input type="checkbox" class="masuk-chk" data-admin-chk="' + esc(r.id) + '" data-done="false" aria-label="Pilih baris surat jalan untuk Bulk Submit" />') +
          '</td>' +
          '<td><div><strong>' + esc(getRecordCreator(r)) + '</strong></div><div class="muted mono ts-cell">' + esc(txRawStart) + '</div><div class="muted mono" style="font-size:11px">Ubah: ' + esc(getRecordUpdatedTimestamp(r)) + '</div>' + durTag + '<div style="margin-top:4px"><span class="masuk-loc-pill">' + esc(r.lok || '-') + '</span></div></td>' +
          '<td><div class="mono" style="font-size:12px">' + esc(r.barcode || r.sku || '-') + '</div><div style="font-size:12.5px">' + esc(r.nama || '-') + '</div>' + (r.exp ? '<div class="num" style="font-size:11.5px;margin-top:2px">Exp: ' + esc(r.exp) + expBadge + '</div>' : '') + '</td>' +
          '<td class="right num"><strong>+' + fmtNum(r.qty) + '</strong></td>' +
          '<td><div class="sj-qty-stack">' +
          '<input type="text" inputmode="decimal" class="input num masuk-admin-inp" data-admin-inbound="' + esc(r.id) + '" data-sk-qty="' + esc(r.qty) + '" value="' + esc(rowInbVal) + '" placeholder="Qty SJ…" aria-label="Qty Surat Jalan"' + (isDone ? ' disabled title="Klik Batal untuk mengubah Qty Surat Jalan"' : '') + ' />' +
          (im.multipleDocuments ? '<div class="muted" style="font-size:11px">Beberapa dokumen</div>' : '') +
          (im.expiryMismatch ? '<div class="muted" style="font-size:11px">Expiry berbeda</div>' : '') +
          '<span data-match-badge="' + esc(r.id) + '" class="badge ' + im.cls + '">' + esc(im.label) + '</span>' +
          (hasMultiRackAuto ? '<div class="muted" style="font-size:11px">Total Masuk: ' + fmtNum(im.countedQty) + ' · Auto SJ: ' + fmtNum(im.inboundQty) + '</div>' : '') +
          '</div></td>' +
          '<td><div class="sj-row-grid">' +
          '<select class="input masuk-admin-inp" data-admin-supplier="' + esc(r.id) + '" data-prev-supplier="' + esc(supName) + '" aria-label="Supplier"' + (isDone ? ' disabled' : '') + '>' +
          '<option value="">Supplier…</option>' +
          rowSuppliers.map(function (sup) {
            return '<option value="' + esc(sup) + '"' + (supName === sup ? ' selected' : '') + '>' + esc(sup) + '</option>';
          }).join('') +
          (!isDone ? '<option value="__ADD_SUPPLIER__">+ Tambah Supplier Baru…</option>' : '') +
          '</select>' +
          '<input type="text" class="input mono masuk-admin-inp" data-admin-po="' + esc(r.id) + '" maxlength="128" value="' + esc(docNo) + '" placeholder="No. PO / SJ…" aria-label="Nomor PO atau Surat Jalan"' + (isDone ? ' disabled' : '') + ' />' +
          '<input type="text" class="input mono masuk-admin-inp" data-admin-plate="' + esc(r.id) + '" maxlength="64" autocapitalize="characters" value="' + esc(plateNo) + '" placeholder="Plat (B 1234 ABC)" aria-label="Plat Nomor Kendaraan"' + (isDone ? ' disabled' : '') + ' />' +
          '<input type="text" class="input masuk-admin-inp" data-admin-driver="' + esc(r.id) + '" maxlength="128" value="' + esc(drvName) + '" placeholder="Nama pengemudi…" aria-label="Nama Pengemudi"' + (isDone ? ' disabled' : '') + ' />' +
          '</div></td>' +
          '<td><div class="sj-admin-stack">' +
          '<input type="text" class="input masuk-admin-inp" data-admin-by="' + esc(r.id) + '" maxlength="120" value="' + esc(rowAdminVal) + '" placeholder="Nama admin (' + esc(activeAdminDefault) + ')" aria-label="Nama Admin Penginput"' + (isDone ? ' disabled' : '') + ' />' +
          '<input type="text" class="input masuk-admin-inp" data-admin-ket="' + esc(r.id) + '" maxlength="500" value="' + esc(r.ancanthoKet || '') + '" placeholder="Keterangan…" aria-label="Keterangan Admin"' + (isDone ? ' disabled' : '') + ' />' +
          '</div></td>' +
          '<td class="right" style="white-space:nowrap">' +
          (docNo ? '<button type="button" class="btn btn-sm" data-queue-detail-sj="' + esc(r.id) + '">Detail SJ</button> ' : '<button type="button" class="btn btn-sm" data-detail-queue-tx="' + esc(r.id) + '">Detail</button> ') +
          (isDone
            ? '<span class="badge badge-ok">✓ Done</span>' + (r.ancanthoAt ? '<div class="muted mono ts-cell" style="margin:2px 0">' + esc(formatLegacyOrWibTimestamp(r.ancanthoAt)) + '</div>' : '') + ' <button type="button" class="btn btn-sm" data-admin-undo="' + esc(r.id) + '">Batal</button>'
            : '<button type="button" class="btn btn-primary btn-sm" data-admin-submit="' + esc(r.id) + '">Submit Done</button>') +
          '</td></tr>';
      });
    }
    html += '</tbody></table></div>';
  } else {
    html += '<div class="table-wrap"><table><thead><tr>' +
      '<th>Waktu (WIB)</th>' +
      '<th>Dibuat Oleh</th>' +
      '<th>Supplier</th>' +
      '<th>No. PO / Surat Jalan</th>' +
      '<th>Plat Kendaraan</th>' +
      '<th>Nama Driver</th>' +
      '<th>Produk &amp; SKU</th>' +
      '<th>Expired Date</th>' +
      '<th class="right">Total Qty</th>' +
      '<th>Diubah (WIB)</th>' +
      '<th class="right">Aksi</th>' +
      '</tr></thead><tbody>';
    if (filteredRegIndexed.length === 0) {
      html += '<tr><td colspan="11" class="muted" style="text-align:center;padding:24px">Belum ada dokumen surat jalan tersimpan.</td></tr>';
    } else {
      filteredRegIndexed.forEach(function (item) {
        var row = item.norm;
        var rawRec = item.raw;
        var idx = item.origIdx;
        var docDisplay = row.po_delivery_number || row.noDoc || '-';
        var hasExtraRef = Boolean(row.po_delivery_number && row.noDoc && row.noDoc !== row.po_delivery_number);
        html += '<tr>' +
          '<td class="mono ts-cell">' + esc(getRecordTxTimestamp(rawRec)) + '</td>' +
          '<td>' + esc(getRecordCreator(rawRec)) + '</td>' +
          '<td>' + esc(row.supplier || '-') + '</td>' +
          '<td class="mono"><div>' + esc(docDisplay) + '</div>' +
          (hasExtraRef ? '<div class="muted" style="font-size:11px">Ref: ' + esc(row.noDoc) + '</div>' : '') + '</td>' +
          '<td class="mono">' + esc(row.vehicle_plate_number || '-') + '</td>' +
          '<td>' + esc(row.driver_name || '-') + '</td>' +
          '<td><div><strong>' + esc(row.nama || '-') + '</strong></div>' +
          '<div class="muted mono" style="font-size:11.5px">' + esc([row.sku, row.barcode].filter(Boolean).join(' · ') || '-') + '</div></td>' +
          '<td class="num">' + esc(row.exp || '-') + '</td>' +
          '<td class="right num"><strong>' + fmtNum(row.qty) + '</strong></td>' +
          '<td class="mono ts-cell">' + esc(getRecordUpdatedTimestamp(rawRec)) + '</td>' +
          '<td class="right" style="white-space:nowrap">' +
          '<button class="btn btn-sm" type="button" data-detail-surat-jalan="' + idx + '">Detail</button>' +
          (isAdminRole
            ? ' <button class="btn btn-sm btn-danger" type="button" data-delete-surat-jalan="' + idx + '">Hapus</button>'
            : '') +
          '</td></tr>';
      });
    }
    html += '</tbody></table></div>';
  }

  html += '</div>';
  root.innerHTML = '<button type="button" class="btn" id="back-doc-compare">Kembali ke perbandingan dokumen</button>' + html;
  byId('back-doc-compare').onclick = () => { showLegacy = false; renderApp(); };

  byId('inb-add-supplier-btn')?.addEventListener('click', function () {
    openSupplierManagerModal();
  });

  byId('inb-wa-btn').addEventListener('click', function () {
    var dNow = curData();
    openWhatsappSlipModal(
      'Slip Serah Terima Inbound — WhatsApp',
      'Daftar antrean inbound & status matching siap kirim via WhatsApp.',
      buildInboundWhatsappSlip(dNow, computeWarehouseAnalysis(dNow))
    );
  });

  root.querySelectorAll('[data-inb-filt], [data-inb-kpi-filt]').forEach(function (b) {
    b.addEventListener('click', function () {
      appState.inboundFilter = b.getAttribute('data-inb-filt') || b.getAttribute('data-inb-kpi-filt');
      renderApp();
    });
  });

  // Register tab actions (Detail / Delete)
  root.querySelectorAll('[data-detail-surat-jalan]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var idx = Number(btn.getAttribute('data-detail-surat-jalan'));
      var dNow = curData();
      var regList = Array.isArray(dNow.inboundRegister) ? dNow.inboundRegister : [];
      var rawRow = regList[idx];
      if (!rawRow) return;
      openSuratJalanDetailModal(normalizeSuratJalanRecord(rawRow), buildCombinedSuratJalanRows(dNow), getWhMeta(appState.W.cur).nama);
    });
  });

  root.querySelectorAll('[data-delete-surat-jalan]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var idx = Number(btn.getAttribute('data-delete-surat-jalan'));
      var dNow = curData();
      var regList = Array.isArray(dNow.inboundRegister) ? dNow.inboundRegister : [];
      var rawRow = regList[idx];
      if (!rawRow || isRecordDeleted(rawRow)) return;
      var row = normalizeSuratJalanRecord(rawRow);
      var docTitle = row.po_delivery_number || row.noDoc || '-';
      confirmDialog(
        'Hapus Baris Surat Jalan',
        '<p>Hapus <strong>' + esc(row.nama) + '</strong> dari surat jalan <strong>' + esc(docTitle) + '</strong>? (Disimpan sebagai soft delete di Riwayat Aktivitas)</p>',
        function () {
          var latest = curData();
          var nextReg = Array.isArray(latest.inboundRegister) ? latest.inboundRegister : [];
          var targetReg = nextReg[idx];
          if (!targetReg || isRecordDeleted(targetReg)) return;
          var beforeReg = Object.assign({}, targetReg);
          stampSoftDeleteMetadata(targetReg);
          recordAuditEvent(latest, {
            module: 'SURAT_JALAN',
            action: 'SOFT_DELETE',
            entityId: String(targetReg.id || docTitle || idx),
            entityLabel: docTitle + ' · ' + (row.nama || row.sku || ''),
            summary: 'Hapus (soft delete) baris Surat Jalan ' + docTitle + ' (' + (row.nama || row.sku) + ')',
            before: beforeReg,
            after: targetReg
          });
          writeWarehouseData(appState.W.cur, latest);
          showToast('Baris Surat Jalan dihapus', 'ok');
          renderApp();
        },
        true
      );
    });
  });

  // Queue row Surat Jalan Detail modal (reads live input values too)
  function getRowDomElements(id: string) {
    var safeId = CSS.escape(String(id || ''));
    return {
      byInp: root.querySelector('[data-admin-by="' + safeId + '"]') as HTMLInputElement | null,
      ketInp: root.querySelector('[data-admin-ket="' + safeId + '"]') as HTMLInputElement | null,
      inbInp: root.querySelector('[data-admin-inbound="' + safeId + '"]') as HTMLInputElement | null,
      supSel: root.querySelector('[data-admin-supplier="' + safeId + '"]') as HTMLSelectElement | null,
      poInp: root.querySelector('[data-admin-po="' + safeId + '"]') as HTMLInputElement | null,
      plateInp: root.querySelector('[data-admin-plate="' + safeId + '"]') as HTMLInputElement | null,
      driverInp: root.querySelector('[data-admin-driver="' + safeId + '"]') as HTMLInputElement | null,
      chkEl: root.querySelector('[data-admin-chk="' + safeId + '"]') as HTMLInputElement | null,
    };
  }

  function readSupSelectVal(sel: HTMLSelectElement | null, fallback = ''): string {
    if (!sel) return fallback;
    var val = sel.value.trim();
    return val === '__ADD_SUPPLIER__' ? fallback : val;
  }

  function applyDomValuesToRowObj(target: any, dom: ReturnType<typeof getRowDomElements>) {
    if (dom.supSel) target.supplier = readSupSelectVal(dom.supSel, target.supplier || '');
    if (dom.poInp) {
      var poVal = dom.poInp.value.trim();
      target.po_delivery_number = poVal;
      target.noDoc = poVal;
    }
    if (dom.plateInp) {
      var normPlate = normalizeVehiclePlate(dom.plateInp.value);
      dom.plateInp.value = normPlate;
      target.vehicle_plate_number = normPlate;
      target.noPlat = normPlate;
    }
    if (dom.driverInp) {
      var drvVal = dom.driverInp.value.trim();
      target.driver_name = drvVal;
      target.driver = drvVal;
    }
    if (dom.byInp && dom.byInp.value.trim()) {
      target.ancanthoBy = dom.byInp.value.trim();
    }
    if (dom.ketInp) {
      target.ancanthoKet = dom.ketInp.value.trim();
    }
    if (dom.inbInp) {
      var rawV = dom.inbInp.value.trim();
      target.inboundQty = rawV === '' ? null : parseQty(rawV);
    }
  }

  function focusRowField(dom: ReturnType<typeof getRowDomElements>, field: string) {
    var fieldMap: Record<string, HTMLElement | null> = {
      supplier: dom.supSel,
      po_delivery_number: dom.poInp,
      noDoc: dom.poInp,
      vehicle_plate_number: dom.plateInp,
      driver_name: dom.driverInp,
    };
    var el = fieldMap[field];
    if (el && typeof el.focus === 'function') el.focus();
  }

  root.querySelectorAll('[data-detail-queue-tx]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var txId = btn.getAttribute('data-detail-queue-tx') || '';
      var row = allMasuk.find(function (x) { return String(x.id) === txId; });
      if (row) openTransactionDetailModal(row, { moduleLabel: 'SURAT JALAN / INBOUND' });
    });
  });

  root.querySelectorAll('[data-queue-detail-sj]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var txId = btn.getAttribute('data-queue-detail-sj') || '';
      var dNow = curData();
      var row = (dNow.masuk || []).find(function (x) { return String(x.id) === txId && !isRecordDeleted(x); });
      if (!row) return;
      var dom = getRowDomElements(txId);
      var match = getAdminInboundMatches(dNow.masuk || [], dNow.inboundRegister || [])(row);
      var livePo = (dom.poInp ? dom.poInp.value.trim() : '') || row.po_delivery_number || row.noDoc || match.po_delivery_number || match.noDoc || '';
      var liveSup = readSupSelectVal(dom.supSel) || row.supplier || match.supplier || '';
      var livePlate = (dom.plateInp ? normalizeVehiclePlate(dom.plateInp.value) : '') || row.vehicle_plate_number || row.noPlat || match.vehicle_plate_number || '';
      var liveDrv = (dom.driverInp ? dom.driverInp.value.trim() : '') || row.driver_name || row.driver || match.driver_name || '';
      var liveQtyRaw = dom.inbInp ? dom.inbInp.value.trim() : '';
      var liveQty = liveQtyRaw !== ''
        ? parseQty(liveQtyRaw)
        : (row.inboundQty !== null && row.inboundQty !== undefined && row.inboundQty !== '' ? Number(row.inboundQty) : Number(match.inboundQty || row.qty || 0));

      var target = normalizeSuratJalanRecord({
        id: row.id,
        tgl: row.tgl,
        supplier: liveSup,
        noDoc: livePo,
        po_delivery_number: livePo,
        vehicle_plate_number: livePlate,
        driver_name: liveDrv,
        barcode: row.barcode || '',
        sku: row.sku || '',
        nama: row.nama || '',
        exp: row.exp || '',
        qty: liveQty,
        tx_at: row.tx_at,
        created_at: row.created_at,
        created_by: row.created_by,
        updated_at: row.updated_at,
        updated_by: row.updated_by,
      });
      openSuratJalanDetailModal(target, buildCombinedSuratJalanRows(dNow), getWhMeta(appState.W.cur).nama);
    });
  });

  var pasteInbBtn = byId('in-paste-inbound-btn');
  if (pasteInbBtn) {
    pasteInbBtn.addEventListener('click', function () {
      openTextModal({
        title: 'Tempel Daftar Stock Inbound (Untuk Matching)',
        desc: 'Tempel dari Excel/Sheets dengan format 2 kolom: Barcode/SKU dan Qty Inbound (satu baris per produk) untuk mencocokkan antrean Menunggu.',
        text: '',
        actionLabel: 'Terapkan ke Antrean',
        readonly: false,
        onAction: function () {
          var raw = byId('text-modal-area').value;
          var lines = raw.split(/\r?\n/).map(function (l) { return l.trim(); }).filter(Boolean);
          var qtyMap = Object.create(null);
          lines.forEach(function (ln) {
            var parts = ln.split(/[\t,;]+/).map(function (p) { return p.trim(); }).filter(Boolean);
            if (parts.length < 2) parts = ln.split(/\s+/);
            if (parts.length < 2) return;
            var code = normBarcode(parts[0]);
            var qVal = parseQty(parts[parts.length - 1]);
            if (code && qVal >= 0) qtyMap[code] = qVal;
          });
          var dNow = curData();
          var updated = 0;
          (dNow.masuk || []).forEach(function (r) {
            if (!r || isRecordDeleted(r) || isMasukAncanthoDone(r)) return;
            var bc = normBarcode(r.barcode);
            var sk = normSku(r.sku);
            var beforeRow = Object.assign({}, r);
            if (Object.prototype.hasOwnProperty.call(qtyMap, bc)) {
              r.inboundQty = qtyMap[bc];
              stampUpdateMetadata(r, beforeRow);
              updated += 1;
            } else if (Object.prototype.hasOwnProperty.call(qtyMap, sk)) {
              r.inboundQty = qtyMap[sk];
              stampUpdateMetadata(r, beforeRow);
              updated += 1;
            }
          });
          if (updated > 0) {
            recordAuditEvent(dNow, {
              module: 'SURAT_JALAN',
              action: 'PASTE_INBOUND_QTY',
              entityId: 'paste_' + Date.now().toString(36),
              entityLabel: updated + ' baris antrean',
              summary: 'Terapkan Qty Stock Inbound via tempel teks ke ' + updated + ' baris',
              after: { updated: updated }
            });
          }
          writeWarehouseData(appState.W.cur, dNow);
          closeTextModal();
          showToast(updated > 0 ? ('Stock Inbound diterapkan ke ' + updated + ' baris') : 'Tidak ada Barcode/SKU antrean yang cocok', updated > 0 ? 'ok' : 'warn');
          renderApp();
        },
      });
    });
  }

  var batchDoneBtn = byId('inb-batch-done-btn') as HTMLButtonElement | null;
  var selectedDoneBtn = byId('inb-selected-done-btn') as HTMLButtonElement | null;
  var selectAllChk = byId('inb-select-all') as HTMLInputElement | null;

  function submitInboundRows(selectedIds: Set<string> | null) {
    var dNow = curData();
    var currentMatch = getAdminInboundMatches(dNow.masuk || [], dNow.inboundRegister || []);
    var targets = (dNow.masuk || []).filter(function (r) {
      if (!r || isRecordDeleted(r) || isMasukAncanthoDone(r)) return false;
      if (selectedIds) return selectedIds.has(String(r.id));
      return currentMatch(r).matched;
    });
    if (targets.length === 0) {
      showToast(selectedIds ? 'Pilih minimal 1 baris Surat Jalan terlebih dahulu' : 'Belum ada antrean berstatus ✓ Match untuk di-submit', 'warn');
      return;
    }

    // Sinkronkan & validasi input inline setiap baris sebelum submit
    for (var i = 0; i < targets.length; i++) {
      var row = targets[i];
      var dom = getRowDomElements(String(row.id));
      applyDomValuesToRowObj(row, dom);
      var m = currentMatch(row);
      var headerCheck = validateSuratJalanHeader({
        tgl: row.tgl || todayISO(),
        supplier: row.supplier || m.supplier || '',
        po_delivery_number: row.po_delivery_number || row.noDoc || m.po_delivery_number || m.noDoc || '',
        vehicle_plate_number: row.vehicle_plate_number || row.noPlat || m.vehicle_plate_number || '',
        driver_name: row.driver_name || row.driver || m.driver_name || '',
      });
      if (headerCheck.ok === false) {
        showToast((row.nama || row.sku || 'Baris') + ': ' + headerCheck.error, 'warn');
        focusRowField(dom, headerCheck.field);
        return;
      }
      row.supplier = headerCheck.data.supplier;
      row.po_delivery_number = headerCheck.data.po_delivery_number;
      row.noDoc = headerCheck.data.noDoc;
      row.vehicle_plate_number = headerCheck.data.vehicle_plate_number;
      row.noPlat = headerCheck.data.vehicle_plate_number;
      row.driver_name = headerCheck.data.driver_name;
      row.driver = headerCheck.data.driver_name;
    }

    var missingInboundCount = targets.filter(function (r) {
      var hasRowQty = r.inboundQty !== null && r.inboundQty !== undefined && r.inboundQty !== '';
      return !hasRowQty && !currentMatch(r).hasInbound;
    }).length;
    var mismatchCount = targets.filter(function (r) {
      var m = currentMatch(r);
      return m.hasInbound && !m.matched;
    }).length;

    function commit() {
      var nowStamp = formatWibDateTime();
      var nextReg = Array.isArray(dNow.inboundRegister) ? dNow.inboundRegister.slice() : [];
      targets.forEach(function (r) {
        var beforeTarget = Object.assign({}, r);
        var m = currentMatch(r);
        if (r.inboundQty === null || r.inboundQty === undefined || r.inboundQty === '') {
          r.inboundQty = m.hasInbound ? Number(m.inboundQty) : Number(r.qty || 0);
        }
        r.ancanthoDone = true;
        if (!r.ancanthoBy) r.ancanthoBy = activeAdminDefault;
        r.ancanthoAt = nowStamp;
        stampUpdateMetadata(r, beforeTarget, { actor: r.ancanthoBy, timestamp: nowStamp });
        nextReg = upsertSuratJalanRegisterEntries(
          nextReg,
          [{ barcode: r.barcode, sku: r.sku, nama: r.nama, exp: r.exp, qty: Number(r.inboundQty || r.qty || 0) }],
          {
            tgl: r.tgl || todayISO(),
            supplier: r.supplier || '',
            noDoc: r.noDoc || r.po_delivery_number || '',
            po_delivery_number: r.po_delivery_number || r.noDoc || '',
            vehicle_plate_number: r.vehicle_plate_number || r.noPlat || '',
            driver_name: r.driver_name || r.driver || '',
          }
        );
      });
      dNow.inboundRegister = nextReg;
      var actorUsed = targets[0]?.ancanthoBy || activeAdminDefault;
      appState.masukAdminName = actorUsed;
      recordAuditEvent(dNow, {
        module: 'SURAT_JALAN',
        action: 'BULK_SUBMIT_SURAT_JALAN',
        entityId: 'bulk_sj_' + Date.now().toString(36),
        entityLabel: targets.length + ' baris Surat Jalan',
        actor: actorUsed,
        summary: 'Bulk Submit Done ' + targets.length + ' baris Surat Jalan',
        after: { count: targets.length, ids: targets.map(function (x) { return x.id; }) }
      });
      writeWarehouseData(appState.W.cur, dNow);
      playBeep(true);
      showToast('Bulk Submit berhasil: ' + targets.length + ' Surat Jalan ditandai Done', 'ok');
      renderApp();
    }

    if (missingInboundCount > 0 || mismatchCount > 0) {
      var msgParts: string[] = [];
      if (missingInboundCount > 0) msgParts.push('<strong>' + missingInboundCount + '</strong> baris belum diisi Qty Surat Jalan (akan disamakan dengan Qty Stockkeeper)');
      if (mismatchCount > 0) msgParts.push('<strong>' + mismatchCount + '</strong> baris memiliki selisih Qty');
      confirmDialog(
        'Konfirmasi Bulk Submit Surat Jalan',
        '<p style="margin:0">' + msgParts.join(' dan ') + ' dari <strong>' + targets.length + '</strong> baris terpilih.<br/>Lanjutkan Bulk Submit semua baris terpilih sebagai Done?</p>',
        commit,
        true
      );
    } else {
      commit();
    }
  }

  if (batchDoneBtn) batchDoneBtn.addEventListener('click', function () { submitInboundRows(null); });
  if (selectedDoneBtn) {
    selectedDoneBtn.addEventListener('click', function () {
      var ids = Array.from(root.querySelectorAll('[data-admin-chk]:checked'), function (checkbox: Element) {
        return checkbox.getAttribute('data-admin-chk') || '';
      }).filter(Boolean);
      submitInboundRows(new Set(ids));
    });
  }

  function refreshSelectedDoneButton() {
    var allPendingChks = Array.from(root.querySelectorAll('[data-admin-chk]')) as HTMLInputElement[];
    var checkedChks = allPendingChks.filter(function (c) { return c.checked && !c.disabled; });
    var count = checkedChks.length;
    if (selectedDoneBtn) {
      selectedDoneBtn.textContent = 'Bulk Submit Terpilih (' + count + ')';
      selectedDoneBtn.disabled = count === 0;
    }
    if (selectAllChk) {
      selectAllChk.disabled = allPendingChks.length === 0;
      selectAllChk.checked = allPendingChks.length > 0 && count === allPendingChks.length;
      selectAllChk.indeterminate = count > 0 && count < allPendingChks.length;
    }
  }

  if (selectAllChk) {
    selectAllChk.addEventListener('change', function () {
      var checkAll = selectAllChk!.checked;
      root.querySelectorAll('[data-admin-chk]').forEach(function (chk) {
        var el = chk as HTMLInputElement;
        if (!el.disabled) el.checked = checkAll;
      });
      refreshSelectedDoneButton();
    });
  }
  refreshSelectedDoneButton();

  function updateLiveMatchBadge(id, rawInb) {
    var safeId = CSS.escape(String(id || ''));
    var badge = root.querySelector('[data-match-badge="' + safeId + '"]');
    var inbInp = root.querySelector('[data-admin-inbound="' + safeId + '"]');
    if (!badge || !inbInp) return;
    var skQty = Number(inbInp.getAttribute('data-sk-qty') || 0);
    var info = getMasukInboundMatch({ qty: skQty, inboundQty: rawInb === '' ? null : parseQty(rawInb) });
    badge.className = 'badge ' + info.cls;
    badge.textContent = info.label;
  }

  function saveAdminRow(id, nextDone, onlyUpdateFields) {
    var dom = getRowDomElements(id);
    var adminWho = (dom.byInp ? dom.byInp.value.trim() : '') || activeAdminDefault;
    var ketVal = dom.ketInp ? dom.ketInp.value.trim() : '';
    var rawInb = dom.inbInp ? dom.inbInp.value.trim() : '';
    var parsedInb: number | null = rawInb === '' ? null : parseQty(rawInb);

    var dNow = curData();
    var target = (dNow.masuk || []).find(function (x) { return x.id === id; });
    if (!target) return;
    var autoMatch = getAdminInboundMatches(dNow.masuk || [], dNow.inboundRegister || [])(target);
    var hasMultiRackAuto = Boolean(autoMatch.auto && autoMatch.countedQty !== Number(target.qty));
    var usingAutoMultiRackQty = hasMultiRackAuto && parsedInb !== null && parsedInb === Number(autoMatch.inboundQty);
    var countedQty = usingAutoMultiRackQty ? autoMatch.countedQty : Number(target.qty || 0);
    if (nextDone && !onlyUpdateFields && parsedInb === null && autoMatch.hasInbound) {
      parsedInb = Number(autoMatch.inboundQty);
    }

    var supVal = dom.supSel ? readSupSelectVal(dom.supSel, target.supplier || autoMatch.supplier || '') : (target.supplier || autoMatch.supplier || '');
    var poVal = dom.poInp ? dom.poInp.value.trim() : (target.po_delivery_number || target.noDoc || autoMatch.po_delivery_number || autoMatch.noDoc || '');
    var plateVal = dom.plateInp ? normalizeVehiclePlate(dom.plateInp.value) : (target.vehicle_plate_number || target.noPlat || autoMatch.vehicle_plate_number || '');
    if (dom.plateInp && dom.plateInp.value !== plateVal) dom.plateInp.value = plateVal;
    var driverVal = dom.driverInp ? dom.driverInp.value.trim() : (target.driver_name || target.driver || autoMatch.driver_name || '');

    var validatedHeaderData: {
      tgl: string;
      supplier: string;
      noDoc: string;
      po_delivery_number: string;
      vehicle_plate_number: string;
      driver_name: string;
    } | null = null;

    if (nextDone && !onlyUpdateFields) {
      if (parsedInb === null) {
        if (dom.chkEl) dom.chkEl.checked = false;
        playBeep(false);
        showToast('Isi Qty Surat Jalan dulu sebelum Submit Done', 'warn');
        if (dom.inbInp) dom.inbInp.focus();
        return;
      }
      var headerRes = validateSuratJalanHeader({
        tgl: target.tgl || todayISO(),
        supplier: supVal,
        po_delivery_number: poVal,
        vehicle_plate_number: plateVal,
        driver_name: driverVal,
      });
      if (headerRes.ok === false) {
        if (dom.chkEl) dom.chkEl.checked = false;
        playBeep(false);
        showToast(headerRes.error, 'warn');
        focusRowField(dom, headerRes.field);
        return;
      }
      validatedHeaderData = headerRes.data;
    }

    function commitAdminSave() {
      var beforeAdmin = Object.assign({}, target);
      target.inboundQty = parsedInb;
      target.ancanthoKet = ketVal;
      target.supplier = supVal;
      target.po_delivery_number = poVal;
      target.noDoc = poVal;
      target.vehicle_plate_number = plateVal;
      target.noPlat = plateVal;
      target.driver_name = driverVal;
      target.driver = driverVal;

      if (!onlyUpdateFields) {
        target.ancanthoDone = !!nextDone;
        if (nextDone) {
          appState.masukAdminName = adminWho;
          target.ancanthoBy = adminWho;
          target.ancanthoAt = formatWibDateTime();
          if (validatedHeaderData) {
            dNow.inboundRegister = upsertSuratJalanRegisterEntries(
              dNow.inboundRegister,
              [{ barcode: target.barcode, sku: target.sku, nama: target.nama, exp: target.exp, qty: Number(parsedInb || target.qty || 0) }],
              validatedHeaderData
            );
          }
        } else {
          target.ancanthoAt = '';
        }
      } else if (dom.byInp && dom.byInp.value.trim()) {
        target.ancanthoBy = dom.byInp.value.trim();
      }
      stampUpdateMetadata(target, beforeAdmin, { actor: target.ancanthoBy || adminWho });
      recordAuditEvent(dNow, {
        module: 'SURAT_JALAN',
        action: onlyUpdateFields ? 'UPDATE' : (nextDone ? 'SUBMIT_SURAT_JALAN' : 'UNDO_SURAT_JALAN'),
        entityId: target.id,
        entityLabel: (poVal || target.sku || '') + ' · ' + (target.nama || ''),
        actor: target.ancanthoBy || adminWho,
        summary: onlyUpdateFields
          ? ('Perbarui data Surat Jalan ' + (poVal || target.nama || target.sku))
          : (nextDone ? ('Submit Done Surat Jalan ' + (poVal || target.nama || target.sku)) : ('Batalkan Done Surat Jalan ' + (poVal || target.nama || target.sku))),
        before: beforeAdmin,
        after: target
      });

      writeWarehouseData(appState.W.cur, dNow);
      if (!onlyUpdateFields) {
        playBeep(true);
        showToast(nextDone ? ('Submit Done oleh ' + adminWho + ' (' + target.lok + ')') : 'Status dikembalikan ke Menunggu Ancantho', 'ok');
        renderApp();
      } else {
        var updatedMatch = getAdminInboundMatches(dNow.masuk || [], dNow.inboundRegister || []);
        var updatedStats = { inboundMatched: 0, inboundMismatch: 0, inboundUnfilled: 0 };
        (dNow.masuk || []).forEach(function (row) {
          if (isMasukAncanthoDone(row)) return;
          var match = updatedMatch(row);
          if (match.matched) updatedStats.inboundMatched++;
          else if (match.hasInbound) updatedStats.inboundMismatch++;
          else updatedStats.inboundUnfilled++;
        });
        var kMatch = byId('inb-kpi-match');
        var kDiff = byId('inb-kpi-diff');
        var kUnfill = byId('inb-kpi-unfilled');
        if (kMatch) kMatch.textContent = fmtNum(updatedStats.inboundMatched) + ' baris';
        if (kDiff) kDiff.textContent = fmtNum(updatedStats.inboundMismatch) + ' baris';
        if (kUnfill) kUnfill.textContent = fmtNum(updatedStats.inboundUnfilled) + ' baris';
        if (batchDoneBtn) {
          batchDoneBtn.textContent = 'Submit Done Semua yang Match (' + updatedStats.inboundMatched + ')';
          batchDoneBtn.disabled = updatedStats.inboundMatched === 0;
        }
      }
    }

    if (nextDone && !onlyUpdateFields && parsedInb !== null && countedQty !== parsedInb) {
      var diffVal = countedQty - parsedInb;
      playBeep(false);
      if (dom.chkEl) dom.chkEl.checked = false;
      confirmDialog(
        'Konfirmasi Selisih Stock Inbound',
        '<p style="margin:0">Qty Stockkeeper (<strong>' + fmtNum(countedQty) + '</strong>) berbeda dengan Qty Surat Jalan (<strong>' + fmtNum(parsedInb) + '</strong>), selisih <strong>' + (diffVal > 0 ? '+' : '') + fmtNum(diffVal) + ' PCS</strong>.<br/>Tetap lanjut Submit Done ke sistem Ancantho?</p>',
        commitAdminSave,
        true
      );
      return;
    }

    commitAdminSave();
  }

  root.querySelectorAll('[data-admin-inbound]').forEach(function (inp) {
    inp.addEventListener('input', function () {
      updateLiveMatchBadge(inp.getAttribute('data-admin-inbound'), (inp as HTMLInputElement).value.trim());
    });
    inp.addEventListener('change', function () {
      saveAdminRow(inp.getAttribute('data-admin-inbound'), false, true);
    });
  });

  root.querySelectorAll('[data-admin-supplier]').forEach(function (selEl) {
    selEl.addEventListener('change', function () {
      var sel = selEl as HTMLSelectElement;
      var id = sel.getAttribute('data-admin-supplier') || '';
      if (!id) return;
      if (sel.value === '__ADD_SUPPLIER__') {
        var prevVal = sel.getAttribute('data-prev-supplier') || '';
        sel.value = prevVal;
        openSupplierManagerModal({
          onSelectNewSupplier: function (newSup) {
            var latest = curData();
            var row = (latest.masuk || []).find(function (x) { return String(x.id) === id; });
            if (row) {
              row.supplier = newSup;
              writeWarehouseData(appState.W.cur, latest);
            }
            renderApp();
          },
        });
        return;
      }
      sel.setAttribute('data-prev-supplier', sel.value);
      saveAdminRow(id, false, true);
    });
  });

  root.querySelectorAll('[data-admin-ket], [data-admin-by], [data-admin-po], [data-admin-plate], [data-admin-driver]').forEach(function (inp) {
    inp.addEventListener('change', function () {
      var id =
        inp.getAttribute('data-admin-ket') ||
        inp.getAttribute('data-admin-by') ||
        inp.getAttribute('data-admin-po') ||
        inp.getAttribute('data-admin-plate') ||
        inp.getAttribute('data-admin-driver');
      saveAdminRow(id, false, true);
    });
  });

  root.querySelectorAll('[data-admin-chk]').forEach(function (chk) {
    chk.addEventListener('change', refreshSelectedDoneButton);
  });

  root.querySelectorAll('[data-admin-submit]').forEach(function (b) {
    b.addEventListener('click', function () {
      saveAdminRow(b.getAttribute('data-admin-submit'), true, false);
    });
  });

  root.querySelectorAll('[data-admin-undo]').forEach(function (b) {
    b.addEventListener('click', function () {
      saveAdminRow(b.getAttribute('data-admin-undo'), false, false);
    });
  });

  var searchInbEl = byId('search-inbound');
  if (searchInbEl) {
    var applyInboundSearch = debounceFn(function () {
      var wasFocused = document.activeElement && document.activeElement.id === 'search-inbound';
      renderApp();
      if (wasFocused) {
        var s = byId('search-inbound');
        if (s) { s.focus(); s.setSelectionRange(s.value.length, s.value.length); }
      }
    }, 220);
    searchInbEl.addEventListener('input', function (e) {
      appState.inboundSearch = targetEl(e).value;
      applyInboundSearch();
    });
  }
  var inbPeriodEl = byId('inb-period-filt') as HTMLSelectElement | null;
  if (inbPeriodEl) {
    inbPeriodEl.addEventListener('change', function () {
      appState.inboundPeriod = inbPeriodEl!.value || 'all';
      renderApp();
    });
  }
  var inbFromEl = byId('inb-from') as HTMLInputElement | null;
  if (inbFromEl) {
    inbFromEl.addEventListener('change', function () {
      appState.inboundFrom = inbFromEl!.value || '';
      renderApp();
    });
  }
  var inbToEl = byId('inb-to') as HTMLInputElement | null;
  if (inbToEl) {
    inbToEl.addEventListener('change', function () {
      appState.inboundTo = inbToEl!.value || '';
      renderApp();
    });
  }

  var inboundExportBtn = byId('inbound-export-xlsx-btn');
  if (inboundExportBtn) {
    inboundExportBtn.addEventListener('click', function () {
      var filteredReg = filteredRegIndexed.map(function (it) { return it.norm; });
      exportFilteredSuratJalanExcel(
        getWhMeta(appState.W.cur).nama,
        rowsAdmin,
        filteredReg,
        adminMatch,
        {
          label: inbPeriodLabel,
          slug: getPeriodFileSlug(appState.inboundPeriod, appState.inboundFrom, appState.inboundTo),
        }
      );
    });
  }

  var copyInbBtn = byId('copy-inbound-btn');
  if (copyInbBtn) {
    copyInbBtn.addEventListener('click', function () {
      if (isRegisterTab) {
        openCopyTSV(
          'Salin Register Surat Jalan',
          ['Waktu (WIB)', 'Dibuat Oleh', 'Tanggal', 'Supplier', 'No. PO / Surat Jalan', 'Plat Nomor Kendaraan', 'Nama Driver', 'Barcode', 'SKU', 'Nama Barang', 'Expired Date', 'Total Qty', 'Terakhir Diubah (WIB)'],
          filteredRegIndexed.map(function (it) {
            var ib = it.norm;
            var rawRec = it.raw;
            return [getRecordTxTimestamp(rawRec), getRecordCreator(rawRec), ib.tgl, ib.supplier, ib.po_delivery_number || ib.noDoc, ib.vehicle_plate_number, ib.driver_name, ib.barcode, ib.sku, ib.nama, ib.exp, ib.qty, getRecordUpdatedTimestamp(rawRec)];
          })
        );
        return;
      }
      openCopyTSV(
        'Salin Antrean Surat Jalan',
        ['Waktu (WIB)', 'Dibuat Oleh', 'Tanggal', 'Supplier', 'No. PO / Surat Jalan', 'Plat Nomor Kendaraan', 'Nama Driver', 'Barcode', 'SKU', 'Nama Barang', 'Expired Date', 'Total Qty', 'Stockkeeper', 'Lokasi', 'Stock Inbound', 'Status Match', 'Status Ancantho', 'Admin Ancantho', 'Keterangan Admin', 'Waktu Done (WIB)', 'Terakhir Diubah (WIB)'],
        rowsAdmin.map(function (r) {
          var im = adminMatch(r);
          return [
            getRecordTxTimestamp(r),
            getRecordCreator(r),
            r.tgl,
            r.supplier || im.supplier || '',
            r.po_delivery_number || r.noDoc || im.po_delivery_number || im.noDoc || '',
            r.vehicle_plate_number || r.noPlat || im.vehicle_plate_number || '',
            r.driver_name || r.driver || im.driver_name || '',
            r.barcode,
            r.sku,
            r.nama,
            r.exp || '',
            r.qty,
            r.by || '',
            r.lok,
            r.inboundQty !== null && r.inboundQty !== undefined && r.inboundQty !== '' ? r.inboundQty : (im.hasInbound ? im.inboundQty : ''),
            im.label,
            isMasukAncanthoDone(r) ? 'DONE' : 'MENUNGGU',
            r.ancanthoBy || '',
            r.ancanthoKet || '',
            r.ancanthoAt ? formatLegacyOrWibTimestamp(r.ancanthoAt) : '',
            getRecordUpdatedTimestamp(r),
          ];
        })
      );
    });
  }
}

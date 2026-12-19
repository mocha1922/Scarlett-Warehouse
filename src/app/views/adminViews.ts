import { clearSoftDeleteMetadata, filterActiveRecords, formatLegacyOrWibTimestamp, formatWibDateTime, getRecordCreator, getRecordTxTimestamp, getRecordUpdatedTimestamp, isRecordDeleted, recordAuditEvent, stampCreateMetadata, stampSoftDeleteMetadata, stampUpdateMetadata } from '../core/auditTimestamp.ts';
import { buildSampleData, isLocalDevEnvironment } from '../core/seedData.ts';
import { addSupplierToWarehouse, getAllSuppliers, isDefaultSupplier, normalizeSupplierName, removeSupplierFromWarehouse } from '../core/suratJalan.ts';
import { computeWarehouseAnalysis } from '../core/stockEngine.ts';
import { curData, defaultWhData, deleteWarehouseStorage, getWhMeta, hydrateAllWarehousesIfNeeded, readWarehouseData, saveRegistry, writeWarehouseData } from '../core/warehouseRegistry.ts';
import { exportAllDatabaseExcel, importWorkbookToActive, parseDelimitedLines } from '../services/xlsxService.ts';
import { ROLE_LABELS, appState, renderApp } from '../state/store.ts';
import { connectGoogleCloudSync, disconnectGoogleCloudSync, logoutAppSession } from '../ui/authGate.ts';
import { closeTextModal, confirmDialog, iconSvg, openCopyTSV, openTextModal, openTransactionDetailModal, pageHeaderHtml, showToast } from '../ui/feedback.ts';
import { defaultTabForRole, getEffectiveRole, persistPinSession, refreshPinStatus } from '../ui/rbac.ts';
import { defaultCutoffISO, esc, fmtNum, inferProductCategory, normBarcode, normLoc, normSku, parseDate, parseQty } from '../utils/format.ts';
import { byId, targetEl } from '../utils/dom.ts';

// === HALAMAN 11: KELOLA GUDANG ===
export function renderKelolaGudang(root) {
  if (appState.sharedSyncState.partialWarehouses) {
    void hydrateAllWarehousesIfNeeded();
  }
  var whStats = appState.W.list.map(function (w) {
    var wd = readWarehouseData(w.id);
    var wa = computeWarehouseAnalysis(wd);
    return { meta: w, stats: wa.stats, data: wd };
  });

  var html = pageHeaderHtml(
    'Kelola Gudang',
    'Atur daftar gudang, nama petugas pencatat transaksi, serta sinkronisasi Master Barang lintas gudang.'
  );

  html += '<div class="card"><div class="card-header"><h2 class="card-title">Daftar Gudang</h2><span class="badge badge-neutral">' + appState.W.list.length + ' gudang</span></div>' +
    '<div class="table-wrap"><table><thead><tr><th>Nama Gudang</th><th>Status</th><th class="right">SKU Aktif</th><th class="right">Total PCS</th><th class="right">Aksi</th></tr></thead><tbody>';

  whStats.forEach(function (ws) {
    var isCur = ws.meta.id === appState.W.cur;
    html += '<tr>' +
      '<td><input type="text" class="input wh-rename-inp" data-wh-id="' + esc(ws.meta.id) + '" value="' + esc(ws.meta.nama) + '" /></td>' +
      '<td>' + (isCur ? '<span class="badge badge-ok">Aktif</span>' : '<button type="button" class="btn btn-sm" data-wh-activate="' + esc(ws.meta.id) + '">Aktifkan</button>') + '</td>' +
      '<td class="right num">' + fmtNum(ws.stats.skuAktif) + '</td>' +
      '<td class="right num">' + fmtNum(ws.stats.totalPcs) + '</td>' +
      '<td class="right"><button type="button" class="btn btn-sm btn-danger" data-wh-del="' + esc(ws.meta.id) + '"' + (appState.W.list.length <= 1 ? ' disabled title="Minimal harus ada 1 gudang"' : '') + '>Hapus</button></td>' +
      '</tr>';
  });
  html += '</tbody></table></div></div>';

  html += '<div class="grid-2">';

  // Tambah Gudang
  html += '<div class="card"><div class="card-header"><h2 class="card-title">Tambah Gudang Baru</h2></div>' +
    '<form id="form-add-wh">' +
    '<div class="field" style="margin-bottom:10px"><label for="new-wh-name">Nama Gudang</label><input id="new-wh-name" type="text" class="input" placeholder="Contoh: Scarlett GP2 Surabaya" required /></div>' +
    '<label style="display:flex;align-items:center;gap:8px;margin-bottom:8px;cursor:pointer"><input id="copy-master-chk" type="checkbox" checked /> Salin Master Barang dari gudang aktif (' + esc(getWhMeta(appState.W.cur).nama) + ')</label>' +
    '<label style="display:flex;align-items:center;gap:8px;margin-bottom:14px;cursor:pointer"><input id="copy-lokasi-chk" type="checkbox" /> Salin Master Lokasi dari gudang aktif</label>' +
    '<button type="submit" class="btn btn-primary">Tambah Gudang</button>' +
    '</form></div>';

  // Petugas & Sinkronisasi Master
  html += '<div class="card"><div class="card-header"><h2 class="card-title">Petugas & Sinkronisasi Master</h2></div>' +
    '<form id="form-user" style="margin-bottom:16px">' +
    '<div class="field" style="margin-bottom:10px"><label for="wh-user-inp">Nama Petugas Aktif (Tercatat di setiap transaksi baru)</label><input id="wh-user-inp" type="text" class="input" value="' + esc(appState.W.user) + '" required /></div>' +
    '<button type="submit" class="btn btn-primary">Simpan Nama Petugas</button>' +
    '</form>' +
    '<hr style="border:none;border-top:1px solid var(--border);margin:14px 0" />' +
    '<p class="muted" style="margin:0 0 10px;font-size:13px">Salin dan samakan seluruh daftar <strong>Master Barang</strong> dari gudang aktif (<strong>' + esc(getWhMeta(appState.W.cur).nama) + '</strong>) ke semua gudang lain.</p>' +
    '<button type="button" class="btn" id="sync-master-btn"' + (appState.W.list.length < 2 ? ' disabled' : '') + '>Sinkron Master Barang ke Semua Gudang</button>' +
    '</div></div>';

  root.innerHTML = html;

  root.querySelectorAll('.wh-rename-inp').forEach(function (inp) {
    inp.addEventListener('change', function () {
      var id = inp.getAttribute('data-wh-id');
      var val = inp.value.trim();
      if (!val) { inp.value = getWhMeta(id).nama; return; }
      appState.W.list.forEach(function (w) { if (w.id === id) w.nama = val; });
      saveRegistry(true);
      showToast('Nama gudang diperbarui', 'ok');
      renderApp();
    });
  });

  root.querySelectorAll('[data-wh-activate]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      appState.W.cur = btn.getAttribute('data-wh-activate');
      saveRegistry();
      showToast('Gudang aktif: ' + getWhMeta(appState.W.cur).nama, 'ok');
      renderApp();
    });
  });

  root.querySelectorAll('[data-wh-del]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      if (appState.W.list.length <= 1) return;
      var id = btn.getAttribute('data-wh-del');
      var meta = getWhMeta(id);
      confirmDialog(
        'Hapus Gudang',
        '<p style="margin:0">Yakin ingin menghapus gudang <strong>' + esc(meta.nama) + '</strong> beserta seluruh stok dan transaksinya?</p>',
        function () {
          appState.W.list = appState.W.list.filter(function (w) { return w.id !== id; });
          deleteWarehouseStorage(id, true);
          if (appState.W.cur === id) appState.W.cur = appState.W.list[0].id;
          saveRegistry(true);
          showToast('Gudang ' + meta.nama + ' dihapus', 'ok');
          renderApp();
        },
        true
      );
    });
  });

  byId('form-add-wh').addEventListener('submit', function (e) {
    e.preventDefault();
    var nama = byId('new-wh-name').value.trim();
    if (!nama) return;
    var newId = 'g_' + Date.now().toString(36);
    var newData = defaultWhData();
    var activeD = curData();
    if (byId('copy-master-chk').checked) {
      newData.master = activeD.master.map(function (m) { return Object.assign({}, m); });
      newData.suppliers = Array.isArray(activeD.suppliers) ? activeD.suppliers.slice() : [];
    }
    if (byId('copy-lokasi-chk').checked) {
      newData.lokasi = activeD.lokasi.slice();
    }
    newData.cutoff = activeD.cutoff;
    newData.min = activeD.min;
    newData.cover = activeD.cover;
    newData.expMonths = activeD.expMonths;

    appState.W.list.push({ id: newId, nama: nama, legacy: false });
    appState.W.cur = newId;
    saveRegistry(true);
    writeWarehouseData(newId, newData);
    showToast('Gudang baru "' + nama + '" ditambahkan dan diaktifkan', 'ok');
    renderApp();
  });

  byId('form-user').addEventListener('submit', function (e) {
    e.preventDefault();
    var u = byId('wh-user-inp').value.trim();
    if (!u) return;
    appState.W.user = u;
    saveRegistry();
    showToast('Nama petugas disimpan: ' + u, 'ok');
    renderApp();
  });

  byId('sync-master-btn').addEventListener('click', function () {
    var srcD = curData();
    confirmDialog(
      'Sinkron Master Barang',
      '<p style="margin:0">Menimpa daftar Master Barang di <strong>' + (appState.W.list.length - 1) + '</strong> gudang lain dengan <strong>' + srcD.master.length + '</strong> item dari ' + esc(getWhMeta(appState.W.cur).nama) + '. Lanjutkan?</p>',
      function () {
        appState.W.list.forEach(function (w) {
          if (w.id === appState.W.cur) return;
          var wd = readWarehouseData(w.id);
          wd.master = srcD.master.map(function (m) { return Object.assign({}, m); });
          writeWarehouseData(w.id, wd);
        });
        showToast('Master Barang disinkronkan ke semua gudang', 'ok');
        renderApp();
      },
      false
    );
  });
}

export interface SingleMasterPayload {
  barcode: string;
  sku: string;
  nama: string;
  kategori?: string;
}

export function upsertSingleMasterItem(
  whData: any,
  payload: SingleMasterPayload,
  editIdx: number | null,
  expectedOrig?: { sku?: string; barcode?: string } | null
): { ok: true; mode: 'add' | 'edit'; item: Record<string, any> } | { ok: false; error: string } {
  if (!whData || !Array.isArray(whData.master)) {
    return { ok: false, error: 'Data Master Barang gudang tidak valid.' };
  }
  var sku = normSku(payload.sku);
  var bc = normBarcode(payload.barcode);
  var nama = String(payload.nama || '').trim().replace(/\s+/g, ' ');
  var kat = String(payload.kategori || '').trim().replace(/\s+/g, ' ');

  if (!sku) return { ok: false, error: 'SKU wajib diisi dan tidak boleh kosong.' };
  if (!nama) return { ok: false, error: 'Nama Produk wajib diisi dan tidak boleh kosong.' };

  if (editIdx !== null && editIdx !== undefined) {
    var existing = whData.master[editIdx];
    if (!existing) {
      return { ok: false, error: 'Data barang yang dipilih tidak ditemukan. Muat ulang pilihan Anda.' };
    }
    if (expectedOrig) {
      if (normSku(existing.sku) !== normSku(expectedOrig.sku) || normBarcode(existing.barcode) !== normBarcode(expectedOrig.barcode)) {
        return { ok: false, error: 'Daftar Master Barang telah berubah. Pilih ulang item sebelum menyimpan.' };
      }
    }
  }

  for (var i = 0; i < whData.master.length; i++) {
    if (editIdx !== null && editIdx !== undefined && i === editIdx) continue;
    var other = whData.master[i];
    if (!other || isRecordDeleted(other)) continue;
    var oBc = normBarcode(other.barcode);
    var oSku = normSku(other.sku);
    if (bc && oBc && bc === oBc) {
      return { ok: false, error: 'Barcode "' + bc + '" sudah digunakan oleh SKU ' + (oSku || '-') + '.' };
    }
    if (sku && oSku && sku === oSku) {
      var allowVariant = sku === '5000054' && bc && oBc && bc !== oBc;
      if (!allowVariant) {
        return { ok: false, error: 'SKU "' + sku + '" sudah terdaftar di Master Barang.' };
      }
    }
  }

  if (editIdx !== null && editIdx !== undefined) {
    var curMaster = whData.master[editIdx];
    var beforeSnap = Object.assign({}, curMaster);
    var updatedObj: Record<string, any> = Object.assign({}, curMaster, {
      barcode: bc,
      sku: sku,
      nama: nama
    });
    if (kat) updatedObj.kategori = kat;
    else delete updatedObj.kategori;
    stampUpdateMetadata(updatedObj, beforeSnap);
    whData.master[editIdx] = updatedObj;
    recordAuditEvent(whData, {
      module: 'MASTER_BARANG',
      action: 'UPDATE',
      entityId: String(updatedObj.id || updatedObj.sku || editIdx),
      entityLabel: updatedObj.sku + ' · ' + updatedObj.nama,
      summary: 'Edit 1 Master Barang: ' + updatedObj.nama + ' (' + updatedObj.sku + ')',
      before: beforeSnap,
      after: updatedObj
    });
    return { ok: true, mode: 'edit', item: updatedObj };
  }

  var nextObj: Record<string, any> = {
    barcode: bc,
    sku: sku,
    nama: nama
  };
  if (kat) nextObj.kategori = kat;
  stampCreateMetadata(nextObj);
  whData.master.push(nextObj);
  recordAuditEvent(whData, {
    module: 'MASTER_BARANG',
    action: 'CREATE',
    entityId: String(nextObj.id || nextObj.sku),
    entityLabel: nextObj.sku + ' · ' + nextObj.nama,
    summary: 'Tambah 1 Master Barang: ' + nextObj.nama + ' (' + nextObj.sku + ')',
    after: nextObj
  });
  return { ok: true, mode: 'add', item: nextObj };
}

export function upsertSingleMasterLocation(
  whData: any,
  rawLoc: string,
  editIdx: number | null,
  expectedOrig?: string | null
): { ok: true; mode: 'add' | 'edit'; lokasi: string } | { ok: false; error: string } {
  if (!whData || !Array.isArray(whData.lokasi)) {
    return { ok: false, error: 'Data Master Lokasi gudang tidak valid.' };
  }
  if (/[\r\n\t,;]/.test(String(rawLoc || ''))) {
    return { ok: false, error: 'Hanya diperbolehkan mengisi 1 lokasi dalam satu kali proses.' };
  }
  var lok = normLoc(rawLoc);
  if (!lok) {
    return { ok: false, error: 'Nama / kode lokasi wajib diisi dan tidak boleh kosong.' };
  }

  if (editIdx !== null && editIdx !== undefined) {
    var existing = whData.lokasi[editIdx];
    if (existing === undefined || existing === null) {
      return { ok: false, error: 'Lokasi yang dipilih tidak ditemukan. Pilih ulang lokasi Anda.' };
    }
    if (expectedOrig !== undefined && expectedOrig !== null && normLoc(existing) !== normLoc(expectedOrig)) {
      return { ok: false, error: 'Daftar Master Lokasi telah berubah. Pilih ulang lokasi sebelum menyimpan.' };
    }
  }

  for (var i = 0; i < whData.lokasi.length; i++) {
    if (editIdx !== null && editIdx !== undefined && i === editIdx) continue;
    if (normLoc(whData.lokasi[i]) === lok) {
      return { ok: false, error: 'Lokasi "' + lok + '" sudah terdaftar di Master Lokasi.' };
    }
  }

  if (!whData.lokasiMeta || typeof whData.lokasiMeta !== 'object') whData.lokasiMeta = {};

  if (editIdx !== null && editIdx !== undefined) {
    var oldLoc = normLoc(whData.lokasi[editIdx]);
    var oldMeta = whData.lokasiMeta[oldLoc] ? Object.assign({}, whData.lokasiMeta[oldLoc]) : { id: oldLoc, lok: oldLoc };
    var nextMeta = clearSoftDeleteMetadata(stampUpdateMetadata(Object.assign({}, oldMeta, { id: lok, lok: lok }), oldMeta));
    if (oldLoc && oldLoc !== lok) delete whData.lokasiMeta[oldLoc];
    whData.lokasiMeta[lok] = nextMeta;
    whData.lokasi[editIdx] = lok;
    recordAuditEvent(whData, {
      module: 'MASTER_LOKASI',
      action: 'UPDATE',
      entityId: lok,
      entityLabel: lok,
      summary: 'Edit 1 Master Lokasi: ' + oldLoc + ' -> ' + lok,
      before: { lok: oldLoc },
      after: nextMeta
    });
    return { ok: true, mode: 'edit', lokasi: lok };
  }

  var createdMeta = clearSoftDeleteMetadata(stampCreateMetadata(Object.assign({}, whData.lokasiMeta[lok] || {}, { id: lok, lok: lok })));
  whData.lokasiMeta[lok] = createdMeta;
  whData.lokasi.push(lok);
  recordAuditEvent(whData, {
    module: 'MASTER_LOKASI',
    action: 'CREATE',
    entityId: lok,
    entityLabel: lok,
    summary: 'Tambah 1 Master Lokasi: ' + lok,
    after: createdMeta
  });
  return { ok: true, mode: 'add', lokasi: lok };
}

export interface BulkMasterResult {
  ok: boolean;
  added: number;
  skippedDup: number;
  skippedInvalid: number;
  totalNow: number;
  error?: string;
}

function isMasterHeaderRow(cols: any[]): boolean {
  var c0 = String(cols[0] || '').trim().toUpperCase();
  var c1 = String(cols[1] || '').trim().toUpperCase();
  var c2 = String(cols[2] || '').trim().toUpperCase();
  return /^(BARCODE|EAN|UPC)$/.test(c0) || /^(SKU|KODE)$/.test(c1) || /^(NAMA|PRODUK|NAMA PRODUK|ITEM)$/.test(c2);
}

function isLokasiHeaderRow(val: string): boolean {
  var u = String(val || '').trim().toUpperCase();
  return /^(LOKASI|NAMA LOKASI|KODE LOKASI|RAK|LOC|LOCATION)$/.test(u);
}

export function parseMasterBulkRowsFromAoa(aoa: any[][]): SingleMasterPayload[] {
  if (!Array.isArray(aoa) || !aoa.length) return [];
  var startRow = 0;
  var colMap: { barcode: number; sku: number; nama: number; kategori: number } | null = null;

  var scanLimit = Math.min(6, aoa.length);
  for (var r = 0; r < scanLimit; r++) {
    var row = aoa[r] || [];
    var bcIdx = -1;
    var skuIdx = -1;
    var namaIdx = -1;
    var katIdx = -1;
    for (var c = 0; c < row.length; c++) {
      var h = String(row[c] || '').trim().toUpperCase();
      if (!h) continue;
      if (/BARCODE|EAN|UPC/.test(h) && bcIdx < 0) bcIdx = c;
      else if (/\bSKU\b|KODE/.test(h) && skuIdx < 0) skuIdx = c;
      else if (/NAMA|PRODUK|ITEM|DESC/.test(h) && namaIdx < 0) namaIdx = c;
      else if (/KATEGORI|CAT/.test(h) && katIdx < 0) katIdx = c;
    }
    if (skuIdx >= 0 && (namaIdx >= 0 || bcIdx >= 0)) {
      startRow = r + 1;
      colMap = {
        barcode: bcIdx,
        sku: skuIdx,
        nama: namaIdx >= 0 ? namaIdx : skuIdx + 1,
        kategori: katIdx
      };
      break;
    }
  }

  var items: SingleMasterPayload[] = [];
  for (var i = startRow; i < aoa.length; i++) {
    var cur = aoa[i] || [];
    if (colMap) {
      items.push({
        barcode: colMap.barcode >= 0 ? String(cur[colMap.barcode] || '') : '',
        sku: String(cur[colMap.sku] || ''),
        nama: String(cur[colMap.nama] || ''),
        kategori: colMap.kategori >= 0 ? String(cur[colMap.kategori] || '') : ''
      });
    } else {
      // Auto-detect offset if col A & B empty (Sheets GP1 layout: C=2, D=3, E=4, F=5)
      var offset = (!String(cur[0] || '').trim() && !String(cur[1] || '').trim() && (String(cur[2] || '').trim() || String(cur[3] || '').trim())) ? 2 : 0;
      items.push({
        barcode: String(cur[offset] || ''),
        sku: String(cur[offset + 1] || ''),
        nama: String(cur[offset + 2] || ''),
        kategori: String(cur[offset + 3] || '')
      });
    }
  }
  return items;
}

export function parseLokasiBulkFromAoa(aoa: any[][]): string[] {
  if (!Array.isArray(aoa) || !aoa.length) return [];
  var startRow = 0;
  var colIdx = -1;
  var scanLimit = Math.min(6, aoa.length);
  for (var r = 0; r < scanLimit; r++) {
    var row = aoa[r] || [];
    for (var c = 0; c < row.length; c++) {
      var h = String(row[c] || '').trim().toUpperCase();
      if (/^(LOKASI|NAMA LOKASI|KODE LOKASI|RAK|LOC|LOCATION)$/.test(h)) {
        startRow = r + 1;
        colIdx = c;
        break;
      }
    }
    if (colIdx >= 0) break;
  }

  var out: string[] = [];
  for (var i = startRow; i < aoa.length; i++) {
    var cur = aoa[i] || [];
    var picked = '';
    if (colIdx >= 0) {
      picked = String(cur[colIdx] || '');
    } else {
      for (var k = 0; k < cur.length; k++) {
        var v = String(cur[k] || '').trim();
        if (v) { picked = v; break; }
      }
    }
    if (picked.trim() && !isLokasiHeaderRow(picked)) {
      out.push(picked);
    }
  }
  return out;
}

export function bulkImportMasterItems(
  whData: any,
  rawRows: SingleMasterPayload[],
  mode: 'append' | 'replace'
): BulkMasterResult {
  if (!whData || !Array.isArray(whData.master)) {
    return { ok: false, added: 0, skippedDup: 0, skippedInvalid: 0, totalNow: 0, error: 'Data Master Barang gudang tidak valid.' };
  }
  if (!Array.isArray(rawRows) || rawRows.length === 0) {
    return { ok: false, added: 0, skippedDup: 0, skippedInvalid: 0, totalNow: whData.master.length, error: 'Tidak ada data baris untuk diunggah.' };
  }

  var targetList: any[] = mode === 'replace' ? [] : whData.master.map(function (m: any) { return Object.assign({}, m); });
  var softDeletedPreserved: any[] = [];
  if (mode === 'replace') {
    whData.master.forEach(function (m: any) {
      if (!m) return;
      if (isRecordDeleted(m)) {
        softDeletedPreserved.push(Object.assign({}, m));
      } else {
        var archived = Object.assign({}, m);
        stampSoftDeleteMetadata(archived);
        softDeletedPreserved.push(archived);
      }
    });
  }

  var seenBc = new Set<string>();
  var seenSku = new Set<string>();
  var seen5000054Bc = new Set<string>();

  targetList.forEach(function (m: any) {
    if (isRecordDeleted(m)) return;
    var bc = normBarcode(m.barcode);
    var sku = normSku(m.sku);
    if (bc) seenBc.add(bc);
    if (sku === '5000054' && bc) seen5000054Bc.add(bc);
    else if (sku) seenSku.add(sku);
  });

  var added = 0;
  var skippedDup = 0;
  var skippedInvalid = 0;

  rawRows.forEach(function (row, idx) {
    if (idx === 0 && isMasterHeaderRow([row.barcode, row.sku, row.nama])) return;
    var bc = normBarcode(row.barcode);
    var sku = normSku(row.sku);
    var nama = String(row.nama || '').trim().replace(/\s+/g, ' ');
    var kat = String(row.kategori || '').trim().replace(/\s+/g, ' ');

    if (!sku || !nama) {
      if (bc || sku || nama) skippedInvalid++;
      return;
    }

    var isDupBc = Boolean(bc && seenBc.has(bc));
    var isDupSku = sku === '5000054'
      ? (bc ? seen5000054Bc.has(bc) : seenSku.has(sku))
      : seenSku.has(sku);

    if (isDupBc || isDupSku) {
      skippedDup++;
      return;
    }

    var obj: Record<string, any> = { barcode: bc, sku: sku, nama: nama };
    if (kat) obj.kategori = kat;
    stampCreateMetadata(obj);
    targetList.push(obj);
    if (bc) seenBc.add(bc);
    if (sku === '5000054' && bc) seen5000054Bc.add(bc);
    else seenSku.add(sku);
    added++;
  });

  if (added === 0 && mode === 'replace') {
    return {
      ok: false,
      added: 0,
      skippedDup: skippedDup,
      skippedInvalid: skippedInvalid,
      totalNow: filterActiveRecords(whData.master).length,
      error: 'Tidak ada baris Master Barang yang valid (SKU dan Nama wajib diisi).'
    };
  }
  if (added === 0 && skippedDup === 0) {
    return {
      ok: false,
      added: 0,
      skippedDup: 0,
      skippedInvalid: skippedInvalid,
      totalNow: filterActiveRecords(whData.master).length,
      error: 'Tidak ada baris Master Barang yang valid (SKU dan Nama wajib diisi).'
    };
  }

  whData.master = mode === 'replace' ? targetList.concat(softDeletedPreserved) : targetList;
  var activeTotal = filterActiveRecords(whData.master).length;
  recordAuditEvent(whData, {
    module: 'MASTER_BARANG',
    action: 'BULK_UPLOAD',
    entityId: 'bulk_master_' + Date.now().toString(36),
    entityLabel: added + ' barang (' + mode + ')',
    summary: 'Bulk upload Master Barang (' + mode + '): +' + added + ' baru, total aktif ' + activeTotal,
    after: { mode: mode, added: added, skippedDup: skippedDup, skippedInvalid: skippedInvalid, totalNow: activeTotal }
  });
  return {
    ok: true,
    added: added,
    skippedDup: skippedDup,
    skippedInvalid: skippedInvalid,
    totalNow: activeTotal
  };
}

export function bulkImportMasterLocations(
  whData: any,
  rawLocs: string[],
  mode: 'append' | 'replace'
): BulkMasterResult {
  if (!whData || !Array.isArray(whData.lokasi)) {
    return { ok: false, added: 0, skippedDup: 0, skippedInvalid: 0, totalNow: 0, error: 'Data Master Lokasi gudang tidak valid.' };
  }
  if (!Array.isArray(rawLocs) || rawLocs.length === 0) {
    return { ok: false, added: 0, skippedDup: 0, skippedInvalid: 0, totalNow: whData.lokasi.length, error: 'Tidak ada lokasi untuk diunggah.' };
  }

  if (!whData.lokasiMeta || typeof whData.lokasiMeta !== 'object') whData.lokasiMeta = {};

  if (mode === 'replace') {
    whData.lokasi.forEach(function (prev: string) {
      var k = normLoc(prev);
      if (k) {
        whData.lokasiMeta[k] = stampSoftDeleteMetadata(Object.assign({ id: k, lok: k }, whData.lokasiMeta[k] || {}));
      }
    });
  }

  var targetList: string[] = mode === 'replace' ? [] : whData.lokasi.map(normLoc).filter(Boolean);
  var seen = new Set<string>(targetList);

  var added = 0;
  var skippedDup = 0;
  var skippedInvalid = 0;

  rawLocs.forEach(function (raw, idx) {
    if (idx === 0 && isLokasiHeaderRow(raw)) return;
    var lok = normLoc(raw);
    if (!lok) {
      if (String(raw || '').trim()) skippedInvalid++;
      return;
    }
    if (seen.has(lok)) {
      skippedDup++;
      return;
    }
    seen.add(lok);
    targetList.push(lok);
    whData.lokasiMeta[lok] = clearSoftDeleteMetadata(stampCreateMetadata(Object.assign({}, whData.lokasiMeta[lok] || {}, { id: lok, lok: lok })));
    added++;
  });

  if (added === 0 && skippedDup === 0) {
    return {
      ok: false,
      added: 0,
      skippedDup: 0,
      skippedInvalid: skippedInvalid,
      totalNow: whData.lokasi.length,
      error: 'Tidak ada lokasi valid untuk disimpan.'
    };
  }

  whData.lokasi = targetList;
  recordAuditEvent(whData, {
    module: 'MASTER_LOKASI',
    action: 'BULK_UPLOAD',
    entityId: 'bulk_lokasi_' + Date.now().toString(36),
    entityLabel: added + ' lokasi (' + mode + ')',
    summary: 'Bulk upload Master Lokasi (' + mode + '): +' + added + ' baru, total ' + targetList.length,
    after: { mode: mode, added: added, skippedDup: skippedDup, skippedInvalid: skippedInvalid, totalNow: targetList.length }
  });
  return {
    ok: true,
    added: added,
    skippedDup: skippedDup,
    skippedInvalid: skippedInvalid,
    totalNow: targetList.length
  };
}

// === HALAMAN 12: MASTER & IMPOR ===
export function renderMasterImpor(root, d) {
  var masterList = Array.isArray(d.master) ? d.master : [];
  var lokasiList = Array.isArray(d.lokasi) ? d.lokasi : [];

  if (appState.masterEditIdx !== null && (appState.masterEditIdx < 0 || appState.masterEditIdx >= masterList.length || isRecordDeleted(masterList[appState.masterEditIdx]))) {
    appState.masterEditIdx = null;
  }
  if (appState.lokasiEditIdx !== null && (appState.lokasiEditIdx < 0 || appState.lokasiEditIdx >= lokasiList.length)) {
    appState.lokasiEditIdx = null;
  }
  var activeMasterCount = filterActiveRecords(masterList).length;

  var editingMasterItem = appState.masterEditIdx !== null ? masterList[appState.masterEditIdx] : null;
  var editingMasterSnapshot = editingMasterItem ? { sku: editingMasterItem.sku, barcode: editingMasterItem.barcode } : null;
  var editingLokasiVal = appState.lokasiEditIdx !== null ? lokasiList[appState.lokasiEditIdx] : null;

  var masterMode = editingMasterItem ? 'single' : (appState.masterInputMode === 'bulk' ? 'bulk' : 'single');
  var lokasiMode = editingLokasiVal !== null ? 'single' : (appState.lokasiInputMode === 'bulk' ? 'bulk' : 'single');

  var html = pageHeaderHtml(
    'Master & Impor',
    'Tambah atau edit Master Barang & Master Lokasi satuan (1 data) maupun bulk upload banyak sekaligus.'
  );

  if (window.__lastImportSummary && window.__lastImportSummary.length) {
    html += '<div class="card card-ok-tone"><div class="card-header"><h2 class="card-title">Ringkasan Impor Terakhir (' + esc(getWhMeta(appState.W.cur).nama) + ')</h2>' +
      '<button type="button" class="btn btn-sm" id="clear-imp-sum">Tutup</button></div>' +
      '<div style="display:flex;flex-wrap:wrap;gap:8px">' +
      window.__lastImportSummary.map(function (s) { return '<span class="badge badge-ok">' + esc(s) + '</span>'; }).join('') +
      '</div></div>';
  }

  // Form Single / Bulk: Master Barang & Master Lokasi
  html += '<div class="grid-2">';

  // --- CARD MASTER BARANG ---
  html += '<div class="card' + (editingMasterItem ? ' masuk-edit-card' : '') + '">' +
    '<div class="card-header">' +
    '<h2 class="card-title">' + (editingMasterItem ? 'Edit 1 Master Barang' : (masterMode === 'bulk' ? 'Bulk Upload Master Barang' : 'Upload 1 Master Barang')) + '</h2>' +
    (editingMasterItem
      ? '<span class="badge badge-warn">Mode Edit (1 Data)</span>'
      : '<div class="seg-group" role="tablist" aria-label="Mode input Master Barang">' +
        '<button type="button" class="seg-btn' + (masterMode === 'single' ? ' active' : '') + '" data-master-mode="single">1 Data</button>' +
        '<button type="button" class="seg-btn' + (masterMode === 'bulk' ? ' active' : '') + '" data-master-mode="bulk">Bulk Upload</button>' +
        '</div>') +
    '</div>';

  if (masterMode === 'bulk') {
    html += '<div class="field" style="margin-bottom:10px">' +
      '<label for="bulk-master-file">Unggah File Excel / CSV (.xlsx, .xls, .csv, .txt)</label>' +
      '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">' +
      '<input id="bulk-master-file" type="file" accept=".xlsx,.xls,.csv,.tsv,.txt" style="display:none" />' +
      '<button type="button" class="btn btn-sm" id="btn-bulk-master-file">Pilih File Bulk Barang</button>' +
      '<span class="muted" style="font-size:12px">Atau tempel banyak baris di bawah</span>' +
      '</div></div>' +
      '<div class="field" style="margin-bottom:10px">' +
      '<label for="paste-master-bulk">Tempel Data Master Barang (Barcode, SKU, Nama Produk[, Kategori])</label>' +
      '<textarea id="paste-master-bulk" class="input" placeholder="8997236030012\t5000011\tScarlett Body Lotion Romansa\tBody Lotion\n8997236030029\t5000012\tScarlett Body Lotion Charming\tBody Lotion"></textarea>' +
      '</div>' +
      '<div class="field" style="margin-bottom:12px">' +
      '<label for="bulk-master-action">Mode Penyimpanan Bulk</label>' +
      '<select id="bulk-master-action" class="input">' +
      '<option value="append">Tambah &amp; Gabung ke Data Existing (Lewati Duplikat)</option>' +
      '<option value="replace">Timpa Seluruh Master Barang Lama</option>' +
      '</select>' +
      '</div>' +
      '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
      '<button type="button" class="btn btn-primary" id="btn-bulk-master-submit">Proses Bulk Master Barang</button>' +
      '</div>';
  } else {
    html += '<form id="form-master-item" novalidate>' +
      '<div class="form-grid" style="margin-bottom:12px">' +
      '<div class="field"><label for="master-sku-inp">SKU <span style="color:var(--accent)">*</span></label><input id="master-sku-inp" type="text" class="input mono" required placeholder="Contoh: 5000011" value="' + esc(editingMasterItem ? editingMasterItem.sku : '') + '" autocomplete="off" /></div>' +
      '<div class="field"><label for="master-bc-inp">Barcode</label><input id="master-bc-inp" type="text" class="input mono" placeholder="Contoh: 8997236030012" value="' + esc(editingMasterItem ? editingMasterItem.barcode : '') + '" autocomplete="off" /></div>' +
      '<div class="field span-2"><label for="master-nama-inp">Nama Produk <span style="color:var(--accent)">*</span></label><input id="master-nama-inp" type="text" class="input" required placeholder="Contoh: Scarlett Body Lotion Romansa" value="' + esc(editingMasterItem ? editingMasterItem.nama : '') + '" autocomplete="off" /></div>' +
      '<div class="field span-2"><label for="master-kat-inp">Kategori (Opsional)</label><input id="master-kat-inp" type="text" class="input" placeholder="Kosongkan untuk deteksi otomatis (mis. Body Lotion)" value="' + esc(editingMasterItem && editingMasterItem.kategori ? editingMasterItem.kategori : '') + '" autocomplete="off" /></div>' +
      '</div>' +
      '<p class="form-hint" style="margin:0 0 12px">Mode 1 Data: hanya menambahkan atau memperbarui <strong>1 barang</strong>. Kolom bertanda * wajib diisi.</p>' +
      '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
      '<button type="submit" class="btn btn-primary">' + (editingMasterItem ? 'Simpan Perubahan' : 'Tambah 1 Master Barang') + '</button>' +
      (editingMasterItem ? '<button type="button" class="btn" id="btn-cancel-master-edit">Batal Edit</button>' : '') +
      '</div></form>';
  }
  html += '</div>';

  // --- CARD MASTER LOKASI ---
  html += '<div class="card' + (editingLokasiVal !== null ? ' masuk-edit-card' : '') + '">' +
    '<div class="card-header">' +
    '<h2 class="card-title">' + (editingLokasiVal !== null ? 'Edit 1 Master Lokasi' : (lokasiMode === 'bulk' ? 'Bulk Upload Master Lokasi' : 'Upload 1 Master Lokasi')) + '</h2>' +
    (editingLokasiVal !== null
      ? '<span class="badge badge-warn">Mode Edit (1 Data)</span>'
      : '<div class="seg-group" role="tablist" aria-label="Mode input Master Lokasi">' +
        '<button type="button" class="seg-btn' + (lokasiMode === 'single' ? ' active' : '') + '" data-lokasi-mode="single">1 Data</button>' +
        '<button type="button" class="seg-btn' + (lokasiMode === 'bulk' ? ' active' : '') + '" data-lokasi-mode="bulk">Bulk Upload</button>' +
        '</div>') +
    '</div>';

  if (lokasiMode === 'bulk') {
    html += '<div class="field" style="margin-bottom:10px">' +
      '<label for="bulk-lokasi-file">Unggah File Excel / CSV (.xlsx, .xls, .csv, .txt)</label>' +
      '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">' +
      '<input id="bulk-lokasi-file" type="file" accept=".xlsx,.xls,.csv,.tsv,.txt" style="display:none" />' +
      '<button type="button" class="btn btn-sm" id="btn-bulk-lokasi-file">Pilih File Bulk Lokasi</button>' +
      '<span class="muted" style="font-size:12px">Atau tempel banyak baris di bawah</span>' +
      '</div></div>' +
      '<div class="field" style="margin-bottom:10px">' +
      '<label for="paste-lokasi-bulk">Tempel Daftar Lokasi (Satu Lokasi Per Baris)</label>' +
      '<textarea id="paste-lokasi-bulk" class="input" placeholder="RAK-A1\nRAK-A2\nRAK-B1\nSTAGING"></textarea>' +
      '</div>' +
      '<div class="field" style="margin-bottom:12px">' +
      '<label for="bulk-lokasi-action">Mode Penyimpanan Bulk</label>' +
      '<select id="bulk-lokasi-action" class="input">' +
      '<option value="append">Tambah &amp; Gabung ke Lokasi Existing (Lewati Duplikat)</option>' +
      '<option value="replace">Timpa Seluruh Master Lokasi Lama</option>' +
      '</select>' +
      '</div>' +
      '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
      '<button type="button" class="btn btn-primary" id="btn-bulk-lokasi-submit">Proses Bulk Master Lokasi</button>' +
      '</div>';
  } else {
    html += '<form id="form-lokasi-item" novalidate>' +
      '<div class="field" style="margin-bottom:12px">' +
      '<label for="lokasi-nama-inp">Nama / Kode Lokasi <span style="color:var(--accent)">*</span></label>' +
      '<input id="lokasi-nama-inp" type="text" class="input mono" required placeholder="Contoh: RAK-A1 atau STAGING" value="' + esc(editingLokasiVal !== null ? editingLokasiVal : '') + '" autocomplete="off" />' +
      '</div>' +
      '<p class="form-hint" style="margin:0 0 12px">Mode 1 Data: hanya menambahkan atau memperbarui <strong>1 lokasi</strong> (otomatis huruf besar &amp; dirapikan).</p>' +
      '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
      '<button type="submit" class="btn btn-primary">' + (editingLokasiVal !== null ? 'Simpan Perubahan' : 'Tambah 1 Master Lokasi') + '</button>' +
      (editingLokasiVal !== null ? '<button type="button" class="btn" id="btn-cancel-lokasi-edit">Batal Edit</button>' : '') +
      '</div></form>';
  }
  html += '</div></div>';

  // Daftar Master Barang & Master Lokasi Tersimpan
  function getFilteredMasterRows() {
    var masterQ = (appState.masterSearch || '').trim().toUpperCase();
    return masterList.map(function (m, idx) {
      return { item: m, idx: idx };
    }).filter(function (entry) {
      if (!entry.item || isRecordDeleted(entry.item)) return false;
      if (!masterQ) return true;
      var m = entry.item;
      return [m.barcode, m.sku, m.nama, inferProductCategory(m.nama, m.kategori), getRecordTxTimestamp(m), getRecordCreator(m)].join(' ').toUpperCase().indexOf(masterQ) >= 0;
    });
  }

  function buildMasterTbodyHtml(rowsWithIdx: Array<{ item: any; idx: number }>) {
    if (!rowsWithIdx.length) {
      return '<tr><td colspan="8" class="muted" style="text-align:center;padding:20px">' + (activeMasterCount ? 'Tidak ada barang yang cocok dengan pencarian.' : 'Belum ada Master Barang.') + '</td></tr>';
    }
    return rowsWithIdx.map(function (entry) {
      var m = entry.item;
      var isEditing = appState.masterEditIdx === entry.idx;
      return '<tr' + (isEditing ? ' class="tr-highlight"' : '') + '>' +
        '<td class="mono">' + esc(m.barcode || '-') + '</td>' +
        '<td class="mono">' + esc(m.sku) + '</td>' +
        '<td>' + esc(m.nama) + '</td>' +
        '<td>' + esc(inferProductCategory(m.nama, m.kategori)) + '</td>' +
        '<td class="mono ts-cell">' + esc(getRecordTxTimestamp(m)) + '</td>' +
        '<td>' + esc(getRecordCreator(m)) + '</td>' +
        '<td class="mono ts-cell">' + esc(getRecordUpdatedTimestamp(m)) + '</td>' +
        '<td class="right" style="white-space:nowrap">' +
        '<button type="button" class="btn btn-sm" data-detail-master-idx="' + entry.idx + '">Detail</button> ' +
        '<button type="button" class="btn btn-sm" data-edit-master-idx="' + entry.idx + '">' + (isEditing ? 'Sedang Diedit' : 'Edit') + '</button> ' +
        '<button type="button" class="btn btn-sm btn-danger" data-del-master-idx="' + entry.idx + '">Hapus</button>' +
        '</td>' +
        '</tr>';
    }).join('');
  }

  function getFilteredLokasiRows() {
    var lokQ = (appState.lokasiSearch || '').trim().toUpperCase();
    return lokasiList.map(function (l, idx) {
      return { lok: String(l || ''), idx: idx };
    }).filter(function (entry) {
      if (!lokQ) return true;
      var lMeta = (d.lokasiMeta && d.lokasiMeta[entry.lok]) || null;
      return [entry.lok, getRecordCreator(lMeta), getRecordTxTimestamp(lMeta)].join(' ').toUpperCase().indexOf(lokQ) >= 0;
    });
  }

  function buildLokasiTbodyHtml(rowsWithIdx: Array<{ lok: string; idx: number }>) {
    if (!rowsWithIdx.length) {
      return '<tr><td colspan="5" class="muted" style="text-align:center;padding:20px">' + (lokasiList.length ? 'Tidak ada lokasi yang cocok dengan pencarian.' : 'Belum ada Master Lokasi.') + '</td></tr>';
    }
    return rowsWithIdx.map(function (entry) {
      var isEditing = appState.lokasiEditIdx === entry.idx;
      var lMeta = (d.lokasiMeta && d.lokasiMeta[entry.lok]) || {};
      return '<tr' + (isEditing ? ' class="tr-highlight"' : '') + '>' +
        '<td><span class="masuk-loc-pill">' + esc(entry.lok) + '</span></td>' +
        '<td class="mono ts-cell">' + esc(getRecordTxTimestamp(lMeta)) + '</td>' +
        '<td>' + esc(getRecordCreator(lMeta)) + '</td>' +
        '<td class="mono ts-cell">' + esc(getRecordUpdatedTimestamp(lMeta)) + '</td>' +
        '<td class="right" style="white-space:nowrap">' +
        '<button type="button" class="btn btn-sm" data-detail-lokasi-idx="' + entry.idx + '">Detail</button> ' +
        '<button type="button" class="btn btn-sm" data-edit-lokasi-idx="' + entry.idx + '">' + (isEditing ? 'Sedang Diedit' : 'Edit') + '</button> ' +
        '<button type="button" class="btn btn-sm btn-danger" data-del-lokasi-idx="' + entry.idx + '">Hapus</button>' +
        '</td>' +
        '</tr>';
    }).join('');
  }

  var masterRowsWithIdx = getFilteredMasterRows();
  var lokasiRowsWithIdx = getFilteredLokasiRows();

  html += '<div class="grid-2">' +
    '<div class="card"><div class="card-header"><h2 class="card-title">Master Barang Tersimpan</h2>' +
    '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">' +
    '<span class="badge badge-neutral" id="master-count-badge">' + fmtNum(masterRowsWithIdx.length) + '/' + fmtNum(activeMasterCount) + '</span>' +
    '<button type="button" class="btn btn-sm" id="copy-master-btn">Salin TSV</button>' +
    '</div></div>' +
    '<div class="toolbar" style="margin-bottom:10px">' +
    '<div class="scan-row" style="width:100%">' +
    '<div class="search-wrap" style="max-width:none;flex:1"><input id="search-master" type="search" class="input" placeholder="Cari barcode, SKU, nama produk, kategori…" value="' + esc(appState.masterSearch || '') + '" /><span class="search-kbd">/</span></div>' +
    '<button type="button" class="btn btn-sm" id="master-search-clear"' + (appState.masterSearch ? '' : ' style="display:none"') + '>Hapus Cari</button>' +
    '</div>' +
    '</div>' +
    '<div class="table-wrap" style="max-height:380px"><table><thead><tr><th>Barcode</th><th>SKU</th><th>Nama Produk</th><th>Kategori</th><th>Dibuat (WIB)</th><th>Dibuat Oleh</th><th>Diubah (WIB)</th><th class="right">Aksi</th></tr></thead><tbody id="master-table-body">' +
    buildMasterTbodyHtml(masterRowsWithIdx) +
    '</tbody></table></div></div>' +

    '<div class="card"><div class="card-header"><h2 class="card-title">Master Lokasi Tersimpan</h2>' +
    '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">' +
    '<span class="badge badge-neutral" id="lokasi-count-badge">' + fmtNum(lokasiRowsWithIdx.length) + '/' + fmtNum(lokasiList.length) + '</span>' +
    '<button type="button" class="btn btn-sm" id="copy-lokasi-btn">Salin TSV</button>' +
    '</div></div>' +
    '<div class="toolbar" style="margin-bottom:10px">' +
    '<div class="scan-row" style="width:100%">' +
    '<div class="search-wrap" style="max-width:none;flex:1"><input id="search-lokasi" type="search" class="input" placeholder="Cari kode atau nama lokasi…" value="' + esc(appState.lokasiSearch || '') + '" /></div>' +
    '<button type="button" class="btn btn-sm" id="lokasi-search-clear"' + (appState.lokasiSearch ? '' : ' style="display:none"') + '>Hapus Cari</button>' +
    '</div>' +
    '</div>' +
    '<div class="table-wrap" style="max-height:380px"><table><thead><tr><th>Lokasi</th><th>Dibuat (WIB)</th><th>Dibuat Oleh</th><th>Diubah (WIB)</th><th class="right">Aksi</th></tr></thead><tbody id="lokasi-table-body">' +
    buildLokasiTbodyHtml(lokasiRowsWithIdx) +
    '</tbody></table></div></div></div>';

  // --- CARD MASTER SUPPLIER ---
  var allSuppliers = getAllSuppliers(d);
  var customSupplierSet = new Set(
    (Array.isArray(d.suppliers) ? d.suppliers : []).map(normalizeSupplierName)
  );
  var supplierRowsHtml = allSuppliers.map(function (sup, idx) {
    var isBuiltIn = isDefaultSupplier(sup);
    var isCustom = !isBuiltIn && customSupplierSet.has(normalizeSupplierName(sup));
    var sMeta = (d.supplierMeta && d.supplierMeta[normalizeSupplierName(sup)]) || {};
    return '<tr>' +
      '<td class="num">' + (idx + 1) + '</td>' +
      '<td><strong>' + esc(sup) + '</strong></td>' +
      '<td>' + (isBuiltIn
        ? '<span class="badge badge-neutral">Bawaan</span>'
        : (isCustom ? '<span class="badge badge-info">Tambahan</span>' : '<span class="badge badge-neutral">Riwayat</span>')) + '</td>' +
      '<td class="mono ts-cell">' + esc(getRecordTxTimestamp(sMeta)) + '</td>' +
      '<td>' + esc(getRecordCreator(sMeta)) + '</td>' +
      '<td class="right">' +
      (isCustom
        ? '<button type="button" class="btn btn-sm btn-danger" data-del-supplier="' + esc(sup) + '">Hapus</button>'
        : '<span class="muted" style="font-size:11.5px">-</span>') +
      '</td>' +
      '</tr>';
  }).join('');

  html += '<div class="card"><div class="card-header"><h2 class="card-title">Master Supplier</h2>' +
    '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">' +
    '<span class="badge badge-neutral">' + fmtNum(allSuppliers.length) + ' supplier</span>' +
    '<button type="button" class="btn btn-sm" id="copy-supplier-btn">Salin TSV</button>' +
    '</div></div>' +
    '<form id="form-supplier-item" novalidate style="margin-bottom:12px">' +
    '<div class="field" style="margin-bottom:6px">' +
    '<label for="supplier-nama-inp">Tambah Supplier Baru <span style="color:var(--accent)">*</span></label>' +
    '<div class="scan-row">' +
    '<input id="supplier-nama-inp" type="text" class="input" maxlength="128" placeholder="Contoh: PT MAJU BERSAMA" autocomplete="off" required />' +
    '<button type="submit" class="btn btn-primary">Tambah Supplier</button>' +
    '</div></div>' +
    '<p class="form-hint" style="margin:0">Supplier baru otomatis dirapikan ke huruf besar dan langsung muncul di pilihan Supplier pada halaman Surat Jalan.</p>' +
    '</form>' +
    '<div class="table-wrap" style="max-height:280px"><table><thead><tr><th style="width:44px">No</th><th>Nama Supplier</th><th>Jenis</th><th>Dibuat (WIB)</th><th>Dibuat Oleh</th><th class="right">Aksi</th></tr></thead><tbody id="supplier-table-body">' +
    supplierRowsHtml +
    '</tbody></table></div></div>';

  // Impor Spreadsheet (.xlsx) & Stok Awal
  html += '<div class="grid-2">' +
    '<div class="card"><div class="card-header"><h2 class="card-title">Impor Spreadsheet (.xlsx) ke ' + esc(getWhMeta(appState.W.cur).nama) + '</h2></div>' +
    '<div id="xlsx-dropzone" class="dropzone" tabindex="0">' +
    '<strong>Klik untuk memilih file .xlsx</strong> atau seret file ke area ini' +
    '<p class="muted" style="margin:6px 0 0;font-size:12.5px">Sheet yang dibaca: Master Barang, Master Lokasi, STOCK CONFIG (B2), OPENING_GP1_30SEP, ALL STOCK, Barang Masuk (kolom Batch &amp; Exp opsional), Barang Keluar, Perpindahan Lokasi, serta sheet opsional Expire / Batch Expire &amp; Defect.</p>' +
    '<input id="xlsx-file-input" type="file" accept=".xlsx,.xls" style="display:none" />' +
    '</div></div>' +

    '<div class="card"><div class="card-header"><h2 class="card-title">Tempel Stok Awal</h2><span class="badge badge-neutral">' + d.opening.length + '</span></div>' +
    '<p class="muted" style="font-size:12px;margin-top:0">Format per baris: <code>Lokasi, Barcode, SKU, Nama, Qty</code></p>' +
    '<textarea id="paste-opening" class="input" placeholder="RAK-A1\t8997236030012\t5000011\tScarlett Romansa\t120"></textarea>' +
    '<div style="margin-top:10px;display:flex;gap:8px"><button type="button" class="btn btn-primary btn-sm" id="btn-imp-opening">Terapkan (Timpa)</button></div></div>' +
    '</div>';

  root.innerHTML = html;

  function matchesMasterRecord(rec: any, targetItem: any) {
    if (!rec || !targetItem) return false;
    var tSku = normSku(targetItem.sku);
    var tBc = normBarcode(targetItem.barcode);
    var rSku = normSku(rec.sku);
    var rBc = normBarcode(rec.barcode);
    if (tSku === '5000054' && tBc) {
      return rSku === tSku && (!rBc || rBc === tBc);
    }
    if (tBc && rBc && tBc === rBc) return true;
    if (tSku && rSku && tSku === rSku) return true;
    return false;
  }

  function getMasterItemTransactionUsage(whData: any, targetItem: any) {
    var counts = {
      masuk: 0,
      keluar: 0,
      pindah: 0,
      defect: 0,
      inboundRegister: 0,
      batches: 0,
      cycleCounts: 0
    };
    (whData.masuk || []).forEach(function (r) { if (!isRecordDeleted(r) && matchesMasterRecord(r, targetItem)) counts.masuk++; });
    (whData.keluar || []).forEach(function (r) { if (!isRecordDeleted(r) && matchesMasterRecord(r, targetItem)) counts.keluar++; });
    (whData.pindah || []).forEach(function (r) { if (!isRecordDeleted(r) && matchesMasterRecord(r, targetItem)) counts.pindah++; });
    (whData.defect || []).forEach(function (r) { if (!isRecordDeleted(r) && matchesMasterRecord(r, targetItem)) counts.defect++; });
    (whData.inboundRegister || []).forEach(function (r) { if (!isRecordDeleted(r) && matchesMasterRecord(r, targetItem)) counts.inboundRegister++; });
    (whData.batches || []).forEach(function (r) { if (!isRecordDeleted(r) && matchesMasterRecord(r, targetItem)) counts.batches++; });
    (whData.cycleCounts || []).forEach(function (sess) {
      if (isRecordDeleted(sess)) return;
      (sess.items || []).forEach(function (it) {
        if (!isRecordDeleted(it) && matchesMasterRecord(it, targetItem)) counts.cycleCounts++;
      });
    });
    var details: string[] = [];
    if (counts.masuk) details.push(counts.masuk + ' Barang Masuk');
    if (counts.keluar) details.push(counts.keluar + ' Barang Keluar');
    if (counts.pindah) details.push(counts.pindah + ' Perpindahan');
    if (counts.inboundRegister) details.push(counts.inboundRegister + ' Surat Jalan');
    if (counts.defect) details.push(counts.defect + ' Defect/Karantina');
    if (counts.batches) details.push(counts.batches + ' Batch Expire');
    if (counts.cycleCounts) details.push(counts.cycleCounts + ' Cycle Count');
    return {
      total: counts.masuk + counts.keluar + counts.pindah + counts.defect + counts.inboundRegister + counts.batches + counts.cycleCounts,
      details: details
    };
  }

  function getLocationUsage(whData: any, targetLoc: string) {
    var want = normLoc(targetLoc);
    if (!want) return { total: 0, details: [] as string[] };
    var c = {
      opening: 0,
      allstock: 0,
      masuk: 0,
      keluar: 0,
      pindah: 0,
      defect: 0,
      batches: 0
    };
    (whData.opening || []).forEach(function (r) { if (!isRecordDeleted(r) && normLoc(r.lok) === want) c.opening++; });
    (whData.allstock || []).forEach(function (r) { if (!isRecordDeleted(r) && normLoc(r.lok) === want) c.allstock++; });
    (whData.masuk || []).forEach(function (r) { if (!isRecordDeleted(r) && normLoc(r.lok) === want) c.masuk++; });
    (whData.keluar || []).forEach(function (r) { if (!isRecordDeleted(r) && normLoc(r.lok) === want) c.keluar++; });
    (whData.pindah || []).forEach(function (r) {
      if (!isRecordDeleted(r) && (normLoc(r.dari) === want || normLoc(r.ke) === want)) c.pindah++;
    });
    (whData.defect || []).forEach(function (r) { if (!isRecordDeleted(r) && normLoc(r.lok) === want) c.defect++; });
    (whData.batches || []).forEach(function (r) { if (!isRecordDeleted(r) && normLoc(r.lok) === want) c.batches++; });

    var details: string[] = [];
    if (c.opening) details.push(c.opening + ' Stok Awal');
    if (c.allstock) details.push(c.allstock + ' Snapshot ALL STOCK');
    if (c.masuk) details.push(c.masuk + ' Barang Masuk');
    if (c.keluar) details.push(c.keluar + ' Barang Keluar');
    if (c.pindah) details.push(c.pindah + ' Perpindahan');
    if (c.defect) details.push(c.defect + ' Defect');
    if (c.batches) details.push(c.batches + ' Batch Expire');
    return {
      total: c.opening + c.allstock + c.masuk + c.keluar + c.pindah + c.defect + c.batches,
      details: details
    };
  }

  // Toggle Single <-> Bulk Mode (Master Barang & Master Lokasi)
  root.querySelectorAll('[data-master-mode]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      appState.masterInputMode = btn.getAttribute('data-master-mode') === 'bulk' ? 'bulk' : 'single';
      renderApp();
    });
  });

  root.querySelectorAll('[data-lokasi-mode]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      appState.lokasiInputMode = btn.getAttribute('data-lokasi-mode') === 'bulk' ? 'bulk' : 'single';
      renderApp();
    });
  });

  // Bulk helpers (file + paste)
  function executeBulkMasterSave(parsedRows: SingleMasterPayload[], saveMode: 'append' | 'replace') {
    var applyFn = function () {
      var latest = curData();
      var res = bulkImportMasterItems(latest, parsedRows, saveMode);
      if (!res.ok) {
        showToast(res.error || 'Gagal memproses bulk Master Barang.', 'err');
        return;
      }
      try {
        writeWarehouseData(appState.W.cur, latest);
        appState.masterEditIdx = null;
        var summaryParts = [res.added + ' Master Barang disimpan (Total: ' + fmtNum(res.totalNow) + ')'];
        if (res.skippedDup) summaryParts.push(res.skippedDup + ' duplikat dilewati');
        if (res.skippedInvalid) summaryParts.push(res.skippedInvalid + ' baris tidak valid dilewati');
        showToast(summaryParts.join(' · '), 'ok');
        renderApp();
      } catch (err: any) {
        showToast('Gagal menyimpan bulk Master Barang: ' + ((err && err.message) || 'Terjadi kesalahan'), 'err');
      }
    };

    if (saveMode === 'replace') {
      confirmDialog(
        'Timpa Seluruh Master Barang?',
        '<p style="margin:0">Mode <strong>Timpa</strong> akan mengganti seluruh daftar Master Barang gudang aktif (' + fmtNum(activeMasterCount) + ' item saat ini) dengan data hasil unggahan baru. Lanjutkan?</p>',
        applyFn,
        true
      );
      return;
    }
    applyFn();
  }

  function executeBulkLokasiSave(rawLocs: string[], saveMode: 'append' | 'replace') {
    var applyFn = function () {
      var latest = curData();
      var res = bulkImportMasterLocations(latest, rawLocs, saveMode);
      if (!res.ok) {
        showToast(res.error || 'Gagal memproses bulk Master Lokasi.', 'err');
        return;
      }
      try {
        writeWarehouseData(appState.W.cur, latest);
        appState.lokasiEditIdx = null;
        var summaryParts = [res.added + ' Master Lokasi disimpan (Total: ' + fmtNum(res.totalNow) + ')'];
        if (res.skippedDup) summaryParts.push(res.skippedDup + ' sudah ada/duplikat');
        if (res.skippedInvalid) summaryParts.push(res.skippedInvalid + ' baris kosong dilewati');
        showToast(summaryParts.join(' · '), 'ok');
        renderApp();
      } catch (err: any) {
        showToast('Gagal menyimpan bulk Master Lokasi: ' + ((err && err.message) || 'Terjadi kesalahan'), 'err');
      }
    };

    if (saveMode === 'replace') {
      confirmDialog(
        'Timpa Seluruh Master Lokasi?',
        '<p style="margin:0">Mode <strong>Timpa</strong> akan mengganti seluruh daftar Master Lokasi gudang aktif (' + fmtNum(lokasiList.length) + ' lokasi saat ini) dengan daftar lokasi baru. Lanjutkan?</p>',
        applyFn,
        true
      );
      return;
    }
    applyFn();
  }

  function readBulkSpreadsheetOrTextFile(file: File, kind: 'master' | 'lokasi', onAoa: (aoa: any[][]) => void) {
    var nameLower = (file.name || '').toLowerCase();
    var isExcel = /\.(xlsx|xls)$/.test(nameLower);
    if (isExcel) {
      if (typeof window.XLSX === 'undefined') {
        showToast('Pustaka Excel (SheetJS) belum termuat. Gunakan file CSV/TXT atau tempel teks langsung.', 'err');
        return;
      }
      var reader = new FileReader();
      reader.onload = function (ev) {
        try {
          var wb = window.XLSX.read(new Uint8Array(ev.target!.result as ArrayBuffer), { type: 'array' });
          var targetSheetName = wb.SheetNames.find(function (sName: string) {
            return sName.trim().toUpperCase() === (kind === 'master' ? 'MASTER BARANG' : 'MASTER LOKASI');
          }) || wb.SheetNames[0];
          var sheet = wb.Sheets[targetSheetName];
          var aoa = window.XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: '' }) as any[][];
          onAoa(aoa);
        } catch (err: any) {
          showToast('Gagal membaca file Excel: ' + ((err && err.message) || 'format tidak valid'), 'err');
        }
      };
      reader.readAsArrayBuffer(file);
      return;
    }

    var textReader = new FileReader();
    textReader.onload = function (ev) {
      try {
        var content = String(ev.target!.result || '');
        var aoa = parseDelimitedLines(content);
        onAoa(aoa);
      } catch (err: any) {
        showToast('Gagal membaca file teks/CSV: ' + ((err && err.message) || 'format tidak valid'), 'err');
      }
    };
    textReader.readAsText(file);
  }

  // Bulk Master Barang actions
  byId('btn-bulk-master-file')?.addEventListener('click', function () {
    byId('bulk-master-file')?.click();
  });
  byId('bulk-master-file')?.addEventListener('change', function () {
    var fileInpEl = byId('bulk-master-file') as HTMLInputElement | null;
    if (!fileInpEl || !fileInpEl.files || !fileInpEl.files[0]) return;
    var f = fileInpEl.files[0];
    fileInpEl.value = '';
    var actionSel = byId('bulk-master-action') as HTMLSelectElement | null;
    var saveMode: 'append' | 'replace' = actionSel && actionSel.value === 'replace' ? 'replace' : 'append';
    readBulkSpreadsheetOrTextFile(f, 'master', function (aoa) {
      var parsed = parseMasterBulkRowsFromAoa(aoa);
      if (!parsed.length) {
        showToast('Tidak ditemukan data Master Barang di file "' + f.name + '"', 'err');
        return;
      }
      executeBulkMasterSave(parsed, saveMode);
    });
  });

  byId('btn-bulk-master-submit')?.addEventListener('click', function () {
    var ta = byId('paste-master-bulk') as HTMLTextAreaElement | null;
    var actionSel = byId('bulk-master-action') as HTMLSelectElement | null;
    var saveMode: 'append' | 'replace' = actionSel && actionSel.value === 'replace' ? 'replace' : 'append';
    var lines = parseDelimitedLines(ta ? ta.value : '');
    if (!lines.length) {
      showToast('Tempel minimal 1 baris data Master Barang terlebih dahulu.', 'err');
      if (ta) ta.focus();
      return;
    }
    var parsed: SingleMasterPayload[] = lines.map(function (cols) {
      return {
        barcode: String(cols[0] || ''),
        sku: String(cols[1] || ''),
        nama: String(cols[2] || ''),
        kategori: String(cols[3] || '')
      };
    });
    executeBulkMasterSave(parsed, saveMode);
  });

  // Bulk Master Lokasi actions
  byId('btn-bulk-lokasi-file')?.addEventListener('click', function () {
    byId('bulk-lokasi-file')?.click();
  });
  byId('bulk-lokasi-file')?.addEventListener('change', function () {
    var fileInpEl = byId('bulk-lokasi-file') as HTMLInputElement | null;
    if (!fileInpEl || !fileInpEl.files || !fileInpEl.files[0]) return;
    var f = fileInpEl.files[0];
    fileInpEl.value = '';
    var actionSel = byId('bulk-lokasi-action') as HTMLSelectElement | null;
    var saveMode: 'append' | 'replace' = actionSel && actionSel.value === 'replace' ? 'replace' : 'append';
    readBulkSpreadsheetOrTextFile(f, 'lokasi', function (aoa) {
      var parsed = parseLokasiBulkFromAoa(aoa);
      if (!parsed.length) {
        showToast('Tidak ditemukan data Master Lokasi di file "' + f.name + '"', 'err');
        return;
      }
      executeBulkLokasiSave(parsed, saveMode);
    });
  });

  byId('btn-bulk-lokasi-submit')?.addEventListener('click', function () {
    var ta = byId('paste-lokasi-bulk') as HTMLTextAreaElement | null;
    var actionSel = byId('bulk-lokasi-action') as HTMLSelectElement | null;
    var saveMode: 'append' | 'replace' = actionSel && actionSel.value === 'replace' ? 'replace' : 'append';
    var lines = parseDelimitedLines(ta ? ta.value : '');
    if (!lines.length) {
      showToast('Tempel minimal 1 baris lokasi terlebih dahulu.', 'err');
      if (ta) ta.focus();
      return;
    }
    var rawLocs: string[] = [];
    lines.forEach(function (cols) {
      cols.forEach(function (colVal) {
        var trimmed = String(colVal || '').trim();
        if (trimmed) rawLocs.push(trimmed);
      });
    });
    executeBulkLokasiSave(rawLocs, saveMode);
  });

  // Submit Single Master Barang (Add / Edit 1 record)
  byId('form-master-item')?.addEventListener('submit', function (e) {
    e.preventDefault();
    var skuInp = byId('master-sku-inp') as HTMLInputElement | null;
    var bcInp = byId('master-bc-inp') as HTMLInputElement | null;
    var namaInp = byId('master-nama-inp') as HTMLInputElement | null;
    var katInp = byId('master-kat-inp') as HTMLInputElement | null;

    var latest = curData();
    var res = upsertSingleMasterItem(
      latest,
      {
        sku: skuInp ? skuInp.value : '',
        barcode: bcInp ? bcInp.value : '',
        nama: namaInp ? namaInp.value : '',
        kategori: katInp ? katInp.value : ''
      },
      appState.masterEditIdx,
      editingMasterSnapshot
    );

    if (res.ok === false) {
      showToast(res.error, 'err');
      if (res.error.indexOf('SKU') >= 0 && skuInp) skuInp.focus();
      else if (res.error.indexOf('Nama Produk') >= 0 && namaInp) namaInp.focus();
      else if (res.error.indexOf('Barcode') >= 0 && bcInp) bcInp.focus();
      return;
    }

    try {
      writeWarehouseData(appState.W.cur, latest);
      appState.masterEditIdx = null;
      showToast(
        res.mode === 'edit'
          ? '1 Master Barang berhasil diperbarui: ' + res.item.nama
          : '1 Master Barang baru berhasil ditambahkan: ' + res.item.nama,
        'ok'
      );
      renderApp();
    } catch (err: any) {
      showToast('Gagal menyimpan Master Barang: ' + ((err && err.message) || 'Terjadi kesalahan'), 'err');
    }
  });

  byId('btn-cancel-master-edit')?.addEventListener('click', function () {
    appState.masterEditIdx = null;
    renderApp();
  });

  // Submit Single Master Lokasi (Add / Edit 1 record)
  byId('form-lokasi-item')?.addEventListener('submit', function (e) {
    e.preventDefault();
    var locInp = byId('lokasi-nama-inp') as HTMLInputElement | null;
    var latest = curData();
    var res = upsertSingleMasterLocation(
      latest,
      locInp ? locInp.value : '',
      appState.lokasiEditIdx,
      editingLokasiVal
    );

    if (res.ok === false) {
      showToast(res.error, 'err');
      if (locInp) locInp.focus();
      return;
    }

    try {
      writeWarehouseData(appState.W.cur, latest);
      appState.lokasiEditIdx = null;
      showToast(
        res.mode === 'edit'
          ? '1 Master Lokasi berhasil diperbarui: ' + res.lokasi
          : '1 Master Lokasi baru berhasil ditambahkan: ' + res.lokasi,
        'ok'
      );
      renderApp();
    } catch (err: any) {
      showToast('Gagal menyimpan Master Lokasi: ' + ((err && err.message) || 'Terjadi kesalahan'), 'err');
    }
  });

  byId('btn-cancel-lokasi-edit')?.addEventListener('click', function () {
    appState.lokasiEditIdx = null;
    renderApp();
  });

  function updateMasterTableInPlace() {
    var filtered = getFilteredMasterRows();
    var tbody = byId('master-table-body');
    if (tbody) tbody.innerHTML = buildMasterTbodyHtml(filtered);
    var badge = byId('master-count-badge');
    if (badge) badge.textContent = fmtNum(filtered.length) + '/' + fmtNum(activeMasterCount);
    var clr = byId('master-search-clear');
    if (clr) clr.style.display = appState.masterSearch ? '' : 'none';
  }

  function updateLokasiTableInPlace() {
    var filtered = getFilteredLokasiRows();
    var tbody = byId('lokasi-table-body');
    if (tbody) tbody.innerHTML = buildLokasiTbodyHtml(filtered);
    var badge = byId('lokasi-count-badge');
    if (badge) badge.textContent = fmtNum(filtered.length) + '/' + fmtNum(lokasiList.length);
    var clr = byId('lokasi-search-clear');
    if (clr) clr.style.display = appState.lokasiSearch ? '' : 'none';
  }

  byId('search-master')?.addEventListener('input', function (e) {
    appState.masterSearch = targetEl(e).value;
    updateMasterTableInPlace();
  });

  byId('master-search-clear')?.addEventListener('click', function () {
    appState.masterSearch = '';
    var s = byId('search-master') as HTMLInputElement | null;
    if (s) { s.value = ''; s.focus(); }
    updateMasterTableInPlace();
  });

  byId('search-lokasi')?.addEventListener('input', function (e) {
    appState.lokasiSearch = targetEl(e).value;
    updateLokasiTableInPlace();
  });

  byId('lokasi-search-clear')?.addEventListener('click', function () {
    appState.lokasiSearch = '';
    var s = byId('search-lokasi') as HTMLInputElement | null;
    if (s) { s.value = ''; s.focus(); }
    updateLokasiTableInPlace();
  });

  // Delegated actions for Master Barang table (Detail, Edit & Soft Delete single item)
  byId('master-table-body')?.addEventListener('click', function (e) {
    var detailBtn = (e.target as Element | null)?.closest('[data-detail-master-idx]');
    if (detailBtn) {
      var detailIdx = Number(detailBtn.getAttribute('data-detail-master-idx'));
      var mItem = masterList[detailIdx];
      if (mItem) openTransactionDetailModal(mItem, { title: 'Detail Master Barang', moduleLabel: 'MASTER BARANG' });
      return;
    }

    var editBtn = (e.target as Element | null)?.closest('[data-edit-master-idx]');
    if (editBtn) {
      var editIdx = Number(editBtn.getAttribute('data-edit-master-idx'));
      if (!masterList[editIdx] || isRecordDeleted(masterList[editIdx])) return;
      appState.masterEditIdx = editIdx;
      appState.masterInputMode = 'single';
      renderApp();
      var skuEl = byId('master-sku-inp') as HTMLInputElement | null;
      if (skuEl) {
        skuEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
        skuEl.focus();
      }
      return;
    }

    var delBtn = (e.target as Element | null)?.closest('[data-del-master-idx]');
    if (!delBtn) return;
    var idx = Number(delBtn.getAttribute('data-del-master-idx'));
    var dNow = curData();
    var target = (dNow.master || [])[idx];
    if (!target || isRecordDeleted(target)) return;

    var usage = getMasterItemTransactionUsage(dNow, target);
    if (usage.total > 0) {
      showToast('Tidak dapat menghapus: barang sudah memiliki riwayat transaksi', 'err');
      confirmDialog(
        'Penghapusan Ditolak',
        '<p style="margin:0 0 8px">Item <strong>' + esc(target.nama || target.sku || target.barcode) + '</strong> (<span class="mono">' + esc(target.sku || target.barcode) + '</span>) tidak dapat dihapus dari Master Data karena sudah memiliki <strong>' + fmtNum(usage.total) + ' riwayat transaksi</strong>:</p>' +
        '<p class="muted" style="margin:0">' + esc(usage.details.join(' · ')) + '</p>',
        null,
        false
      );
      return;
    }

    confirmDialog(
      'Konfirmasi Hapus Master Barang',
      '<p style="margin:0 0 8px">Anda yakin ingin menghapus 1 barang berikut dari Master Data gudang aktif? (Tersimpan di Riwayat Aktivitas sebagai soft delete)</p>' +
      '<div class="inline-alert warn" style="margin:0">' +
      '<strong>' + esc(target.nama || '-') + '</strong><br/>' +
      'SKU: <span class="mono">' + esc(target.sku || '-') + '</span> · Barcode: <span class="mono">' + esc(target.barcode || '-') + '</span>' +
      '</div>',
      function () {
        var latest = curData();
        var curItem = (latest.master || [])[idx];
        if (!curItem || isRecordDeleted(curItem) || normSku(curItem.sku) !== normSku(target.sku) || normBarcode(curItem.barcode) !== normBarcode(target.barcode)) {
          showToast('Daftar Master berubah, silakan pilih ulang item', 'warn');
          renderApp();
          return;
        }
        var latestUsage = getMasterItemTransactionUsage(latest, curItem);
        if (latestUsage.total > 0) {
          showToast('Gagal hapus: barang memiliki riwayat transaksi (' + latestUsage.details.join(', ') + ')', 'err');
          renderApp();
          return;
        }
        var beforeSnap = Object.assign({}, curItem);
        stampSoftDeleteMetadata(curItem);
        if (appState.masterEditIdx === idx) appState.masterEditIdx = null;
        recordAuditEvent(latest, {
          module: 'MASTER_BARANG',
          action: 'SOFT_DELETE',
          entityId: String(curItem.id || curItem.sku || idx),
          entityLabel: (curItem.sku || '') + ' · ' + (curItem.nama || ''),
          summary: 'Hapus (soft delete) 1 Master Barang: ' + (curItem.nama || curItem.sku),
          before: beforeSnap,
          after: curItem
        });
        try {
          writeWarehouseData(appState.W.cur, latest);
          showToast('Item "' + (curItem.nama || curItem.sku || curItem.barcode) + '" dihapus dari Master Data', 'ok');
        } catch (err: any) {
          showToast('Gagal menghapus Master Barang: ' + ((err && err.message) || 'Terjadi kesalahan'), 'err');
        }
        renderApp();
      },
      true
    );
  });

  // Delegated actions for Master Lokasi table (Detail, Edit & Delete single item)
  byId('lokasi-table-body')?.addEventListener('click', function (e) {
    var detailBtn = (e.target as Element | null)?.closest('[data-detail-lokasi-idx]');
    if (detailBtn) {
      var detailIdx = Number(detailBtn.getAttribute('data-detail-lokasi-idx'));
      var locVal = lokasiList[detailIdx];
      if (locVal !== undefined) {
        var curMeta = (d.lokasiMeta && d.lokasiMeta[locVal]) || {};
        openTransactionDetailModal(Object.assign({ id: locVal, lok: locVal }, curMeta), { title: 'Detail Lokasi: ' + locVal, moduleLabel: 'MASTER LOKASI' });
      }
      return;
    }

    var editBtn = (e.target as Element | null)?.closest('[data-edit-lokasi-idx]');
    if (editBtn) {
      var editIdx = Number(editBtn.getAttribute('data-edit-lokasi-idx'));
      if (lokasiList[editIdx] === undefined) return;
      appState.lokasiEditIdx = editIdx;
      appState.lokasiInputMode = 'single';
      renderApp();
      var locEl = byId('lokasi-nama-inp') as HTMLInputElement | null;
      if (locEl) {
        locEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
        locEl.focus();
      }
      return;
    }

    var delBtn = (e.target as Element | null)?.closest('[data-del-lokasi-idx]');
    if (!delBtn) return;
    var idx = Number(delBtn.getAttribute('data-del-lokasi-idx'));
    var dNow = curData();
    var targetLoc = (dNow.lokasi || [])[idx];
    if (!targetLoc) return;

    var usage = getLocationUsage(dNow, targetLoc);
    if (usage.total > 0) {
      showToast('Tidak dapat menghapus: lokasi masih digunakan pada data stok/transaksi', 'err');
      confirmDialog(
        'Penghapusan Lokasi Ditolak',
        '<p style="margin:0 0 8px">Lokasi <strong>' + esc(targetLoc) + '</strong> tidak dapat dihapus karena masih memiliki <strong>' + fmtNum(usage.total) + ' referensi stok/transaksi</strong>:</p>' +
        '<p class="muted" style="margin:0">' + esc(usage.details.join(' · ')) + '</p>',
        null,
        false
      );
      return;
    }

    confirmDialog(
      'Konfirmasi Hapus Master Lokasi',
      '<p style="margin:0 0 8px">Anda yakin ingin menghapus 1 lokasi berikut dari Master Lokasi gudang aktif?</p>' +
      '<div class="inline-alert warn" style="margin:0"><strong>' + esc(targetLoc) + '</strong></div>',
      function () {
        var latest = curData();
        var curLoc = (latest.lokasi || [])[idx];
        if (!curLoc || normLoc(curLoc) !== normLoc(targetLoc)) {
          showToast('Daftar lokasi berubah, silakan pilih ulang lokasi', 'warn');
          renderApp();
          return;
        }
        var latestUsage = getLocationUsage(latest, curLoc);
        if (latestUsage.total > 0) {
          showToast('Gagal hapus: lokasi digunakan pada transaksi (' + latestUsage.details.join(', ') + ')', 'err');
          renderApp();
          return;
        }
        var normDeletedLoc = normLoc(curLoc);
        if (!latest.lokasiMeta || typeof latest.lokasiMeta !== 'object') latest.lokasiMeta = {};
        var deletedMeta = stampSoftDeleteMetadata(Object.assign({ id: normDeletedLoc, lok: normDeletedLoc }, latest.lokasiMeta[normDeletedLoc] || {}));
        latest.lokasiMeta[normDeletedLoc] = deletedMeta;
        latest.lokasi.splice(idx, 1);
        if (appState.lokasiEditIdx !== null) {
          if (appState.lokasiEditIdx === idx) appState.lokasiEditIdx = null;
          else if (appState.lokasiEditIdx > idx) appState.lokasiEditIdx -= 1;
        }
        recordAuditEvent(latest, {
          module: 'MASTER_LOKASI',
          action: 'SOFT_DELETE',
          entityId: normDeletedLoc,
          entityLabel: normDeletedLoc,
          summary: 'Hapus (soft delete) 1 Master Lokasi: ' + normDeletedLoc,
          before: { lok: normDeletedLoc },
          after: deletedMeta
        });
        try {
          writeWarehouseData(appState.W.cur, latest);
          showToast('Lokasi "' + curLoc + '" berhasil dihapus', 'ok');
        } catch (err: any) {
          showToast('Gagal menghapus lokasi: ' + ((err && err.message) || 'Terjadi kesalahan'), 'err');
        }
        renderApp();
      },
      true
    );
  });

  var clearSum = byId('clear-imp-sum');
  if (clearSum) {
    clearSum.addEventListener('click', function () {
      window.__lastImportSummary = null;
      renderApp();
    });
  }

  var dz = byId('xlsx-dropzone');
  var fileInp = byId('xlsx-file-input');
  dz.addEventListener('click', function () { fileInp.click(); });
  dz.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInp.click(); } });
  dz.addEventListener('dragover', function (e) { e.preventDefault(); dz.classList.add('dragover'); });
  dz.addEventListener('dragleave', function () { dz.classList.remove('dragover'); });
  dz.addEventListener('drop', function (e) {
    e.preventDefault();
    dz.classList.remove('dragover');
    if (e.dataTransfer.files && e.dataTransfer.files[0]) {
      importWorkbookToActive(e.dataTransfer.files[0]);
    }
  });
  fileInp.addEventListener('change', function () {
    if (fileInp.files && fileInp.files[0]) {
      importWorkbookToActive(fileInp.files[0]);
      fileInp.value = '';
    }
  });

  byId('btn-imp-opening').addEventListener('click', function () {
    var lines = parseDelimitedLines(byId('paste-opening').value);
    var items = [];
    lines.forEach(function (cols) {
      var lok = normLoc(cols[0]);
      var bc = normBarcode(cols[1]);
      var sku = normSku(cols[2]);
      var nama = String(cols[3] || '').trim();
      var qty = parseQty(cols[4]);
      if (lok && sku) items.push(stampCreateMetadata({ lok: lok, barcode: bc, sku: sku, nama: nama, qty: qty }));
    });
    if (items.length === 0) { showToast('Tidak ada baris Stok Awal yang valid', 'warn'); return; }
    var dNow = curData();
    var prevCount = (dNow.opening || []).length;
    dNow.opening = items;
    recordAuditEvent(dNow, {
      module: 'STOK_AWAL',
      action: 'BULK_UPLOAD',
      entityId: 'opening_' + Date.now().toString(36),
      entityLabel: items.length + ' baris Stok Awal',
      summary: 'Terapkan ' + items.length + ' baris Stok Awal (menggantikan ' + prevCount + ' baris lama)',
      before: { count: prevCount },
      after: { count: items.length }
    });
    writeWarehouseData(appState.W.cur, dNow);
    showToast(items.length + ' baris Stok Awal disimpan', 'ok');
    renderApp();
  });

  byId('copy-master-btn').addEventListener('click', function () {
    var activeM = filterActiveRecords(d.master);
    openCopyTSV('Salin Master Barang', ['Barcode', 'SKU', 'Nama Produk', 'Kategori', 'Dibuat (WIB)', 'Dibuat Oleh', 'Diubah (WIB)'], activeM.map(function (m) {
      return [m.barcode, m.sku, m.nama, inferProductCategory(m.nama, m.kategori), getRecordTxTimestamp(m), getRecordCreator(m), getRecordUpdatedTimestamp(m)];
    }));
  });

  byId('copy-lokasi-btn').addEventListener('click', function () {
    openCopyTSV('Salin Master Lokasi', ['Lokasi', 'Dibuat (WIB)', 'Dibuat Oleh', 'Diubah (WIB)'], d.lokasi.map(function (l) {
      var m = (d.lokasiMeta && d.lokasiMeta[l]) || {};
      return [l, getRecordTxTimestamp(m), getRecordCreator(m), getRecordUpdatedTimestamp(m)];
    }));
  });

  byId('copy-supplier-btn').addEventListener('click', function () {
    var sups = getAllSuppliers(curData());
    openCopyTSV('Salin Master Supplier', ['Supplier', 'Dibuat (WIB)', 'Dibuat Oleh'], sups.map(function (s) {
      var m = (d.supplierMeta && d.supplierMeta[normalizeSupplierName(s)]) || {};
      return [s, getRecordTxTimestamp(m), getRecordCreator(m)];
    }));
  });

  var formSupplier = byId('form-supplier-item');
  if (formSupplier) {
    formSupplier.addEventListener('submit', function (e) {
      e.preventDefault();
      var inp = byId('supplier-nama-inp') as HTMLInputElement | null;
      var latest = curData();
      var res = addSupplierToWarehouse(latest, inp ? inp.value : '');
      if (res.ok === false) {
        showToast(res.error, 'warn');
        if (inp) inp.focus();
        return;
      }
      recordAuditEvent(latest, {
        module: 'MASTER_SUPPLIER',
        action: 'CREATE',
        entityId: res.supplier,
        entityLabel: res.supplier,
        summary: 'Tambah supplier baru: ' + res.supplier,
        after: { supplier: res.supplier }
      });
      try {
        writeWarehouseData(appState.W.cur, latest);
        showToast('Supplier "' + res.supplier + '" berhasil ditambahkan', 'ok');
        renderApp();
      } catch (err: any) {
        showToast('Gagal menyimpan supplier: ' + ((err && err.message) || 'Terjadi kesalahan'), 'err');
      }
    });
  }

  var supBody = byId('supplier-table-body');
  if (supBody) {
    supBody.addEventListener('click', function (e) {
      var clicked = targetEl(e);
      var delBtn = clicked && clicked.closest ? clicked.closest('[data-del-supplier]') : null;
      if (!delBtn) return;
      var targetSup = delBtn.getAttribute('data-del-supplier') || '';
      if (!targetSup) return;
      var dNow = curData();
      var normTarget = normalizeSupplierName(targetSup);
      var refCount = 0;
      (dNow.masuk || []).forEach(function (r) {
        if (!isRecordDeleted(r) && normalizeSupplierName(r && r.supplier) === normTarget) refCount++;
      });
      (dNow.inboundRegister || []).forEach(function (r) {
        if (!isRecordDeleted(r) && normalizeSupplierName(r && r.supplier) === normTarget) refCount++;
      });
      var usageNote = refCount > 0
        ? '<p class="muted" style="margin:8px 0 0;font-size:12.5px">Catatan: Supplier ini tercatat di ' + fmtNum(refCount) + ' data riwayat transaksi/antrean, namun akan dihapus dari daftar pilihan kustom.</p>'
        : '';
      confirmDialog(
        'Konfirmasi Hapus Supplier',
        '<p style="margin:0 0 8px">Hapus supplier tambahan berikut dari Master Supplier?</p>' +
        '<div class="inline-alert warn" style="margin:0"><strong>' + esc(targetSup) + '</strong></div>' +
        usageNote,
        function () {
          var latest = curData();
          var res = removeSupplierFromWarehouse(latest, targetSup);
          if (res.ok === false) {
            showToast(res.error, 'warn');
            renderApp();
            return;
          }
          recordAuditEvent(latest, {
            module: 'MASTER_SUPPLIER',
            action: 'SOFT_DELETE',
            entityId: res.supplier,
            entityLabel: res.supplier,
            summary: 'Hapus supplier kustom: ' + res.supplier,
            before: { supplier: res.supplier }
          });
          try {
            writeWarehouseData(appState.W.cur, latest);
            showToast('Supplier "' + res.supplier + '" berhasil dihapus', 'ok');
          } catch (err: any) {
            showToast('Gagal menghapus supplier: ' + ((err && err.message) || 'Terjadi kesalahan'), 'err');
          }
          renderApp();
        },
        true
      );
    });
  }
}

// === HALAMAN 13: PENGATURAN & MASTER (KHUSUS SUPER ADMIN) ===
export function renderPengaturan(root, d) {
  var segHtml = '<div class="seg-group" role="tablist" aria-label="Menu Super Admin">' +
    '<button type="button" class="seg-btn' + (appState.settingsTab === 'role' ? ' active' : '') + '" data-cfg-tab="role">Akun &amp; PIN Role</button>' +
    '<button type="button" class="seg-btn' + (appState.settingsTab === 'master' ? ' active' : '') + '" data-cfg-tab="master">Master, Gudang &amp; Cadangan</button>' +
    '<button type="button" class="seg-btn" id="monitor-devices">Perangkat &amp; Sinkronisasi</button>' +
    '<button type="button" class="seg-btn' + (appState.settingsTab === 'tools' ? ' active' : '') + '" data-cfg-tab="tools">Alat Lanjutan</button>' +
    '</div>';

  var html = pageHeaderHtml(
    'Pengaturan & Master',
    'Pusat kendali Super Admin: kelola PIN akses Admin & Super Admin, Master SKU, parameter gudang, dan alat lanjutan.',
    segHtml
  );

  if (appState.settingsTab === 'role') {
    var pinConfigured = !!appState.pinStatusCache.configured;
    var activeRoleNow = getEffectiveRole();
    var hasGoogleCloud = appState.sharedSyncState.storageMode === 'firestore';
    var storageLabel = appState.sharedSyncState.storageMode === 'firestore'
      ? 'Firebase Firestore (Cloud Persisten & Sinkron Real-Time)'
      : (appState.sharedSyncState.storageMode === 'postgres'
          ? 'Neon PostgreSQL (Database Cloud Persisten)'
          : (appState.sharedSyncState.storageMode === 'redis'
              ? 'Redis / Vercel KV (Sinkron Lintas Perangkat)'
              : (appState.sharedSyncState.storageMode === 'ephemeral'
                  ? 'Penyimpanan Server Sementara + Perangkat'
                  : 'File Server Persisten (Sinkron Lintas Perangkat)')));

    html += '<div class="grid-2">' +
      '<div class="card"><div class="card-header"><h2 class="card-title">Sesi Login &amp; Hak Akses</h2>' +
      '<span class="badge badge-info">' + esc(ROLE_LABELS[activeRoleNow]) + '</span></div>' +
      '<div class="inline-alert info" style="margin-bottom:14px">' +
      'Login menggunakan <strong>Email &amp; Password</strong> membuka aplikasi sebagai <strong>Stockkeeper</strong>. Akses <strong>Admin</strong> dan <strong>Super Admin</strong> tetap diamankan dengan PIN.' +
      '</div>' +
      '<div style="display:flex;flex-direction:column;gap:8px;font-size:13px">' +
      '<div><span class="muted">Email Login Aktif:</span> <strong>' + esc(appState.appAuthEmail || '-') + '</strong></div>' +
      '<div><span class="muted">Sumber Akun:</span> <strong>' + (appState.appAuthStatusCache.envManaged ? 'Server Environment Variable' : 'Database Server') + '</strong></div>' +
      '<div><span class="muted">Status Sesi PIN:</span> <strong>' + (appState.pinSessionToken && appState.pinSessionRole ? ('Terbuka (' + esc(ROLE_LABELS[appState.pinSessionRole]) + ')') : 'Terkunci (Stockkeeper)') + '</strong></div>' +
      '<div><span class="muted">Penyimpanan Data:</span> <strong>' + esc(storageLabel) + '</strong> (Sinkron #' + esc(appState.sharedSyncState.revision) + ')</div>' +
      '</div>' +
      '<div style="margin-top:14px;display:flex;gap:8px;flex-wrap:wrap">' +
      '<button type="button" class="btn btn-danger" id="settings-logout-btn">Keluar Akun</button>' +
      (appState.pinSessionToken ? '<button type="button" class="btn" id="session-lock-btn">Kunci Akses PIN</button>' : '') +
      (hasGoogleCloud
        ? '<button type="button" class="btn" id="btn-google-disconnect">Putuskan Sync Firebase</button>'
        : '<button type="button" class="btn" id="btn-google-connect">Hubungkan Firebase (Opsional)</button>') +
      '</div></div>';

    html += '<div class="card"><div class="card-header"><h2 class="card-title">PIN Akses Admin &amp; Super Admin</h2>' +
      '<span class="badge ' + (pinConfigured ? 'badge-ok' : 'badge-warn') + '">' +
      (appState.pinStatusCache.envManaged ? 'Server Env' : (pinConfigured ? (hasGoogleCloud ? 'PIN Aktif (Cloud)' : 'PIN Aktif (Server)') : 'Belum Diatur')) +
      '</span></div>' +
      '<p class="muted" style="margin-top:0;font-size:12.5px">PIN tersimpan terenkripsi di server agar perpindahan ke role Admin dan Super Admin tetap terlindungi.</p>';

    if (appState.pinStatusCache.envManaged) {
      html += '<div class="inline-alert info">PIN dikelola melalui environment variable server (<code>ADMIN_BACKUP_PIN</code> &amp; <code>SUPER_ADMIN_BACKUP_PIN</code>).</div>';
    } else {
      html += '<form id="form-pin-manage">' +
        (pinConfigured && !appState.pinSessionToken
          ? '<div class="field" style="margin-bottom:10px"><label for="pin-cur-super">PIN Super Admin Lama</label><input id="pin-cur-super" type="password" inputmode="numeric" class="input" required placeholder="Masukkan PIN Super Admin saat ini…" autocomplete="off" /></div>'
          : '') +
        '<div class="field" style="margin-bottom:10px"><label for="pin-new-super">PIN Super Admin Baru (min. 4 karakter)</label><input id="pin-new-super" autocomplete="new-password" maxlength="24" type="password" inputmode="numeric" class="input" required minlength="4" placeholder="Mis. 2580" /></div>' +
        '<div class="field" style="margin-bottom:14px"><label for="pin-new-admin">PIN Admin Baru (harus berbeda)</label><input id="pin-new-admin" autocomplete="new-password" maxlength="24" type="password" inputmode="numeric" class="input" required minlength="4" placeholder="Mis. 1357" /></div>' +
        '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
        '<button type="submit" class="btn btn-primary">' + (pinConfigured ? 'Perbarui PIN' : 'Simpan PIN Awal') + '</button>' +
        (appState.pinSessionToken ? '<button type="button" class="btn btn-danger" id="pin-logout-btn">Kunci Sesi PIN</button>' : '') +
        '</div></form>';
    }
    html += '</div></div>';

    html += '<div class="card" style="margin-top:14px"><div class="card-header">' +
      '<h2 class="card-title">' + (hasGoogleCloud ? 'Sinkronisasi Tim Firebase' : 'Akun Login Operator (Email &amp; Password)') + '</h2>' +
      '<span class="badge ' + (hasGoogleCloud ? 'badge-ok' : 'badge-neutral') + '">' + (hasGoogleCloud ? 'Firebase Aktif' : 'Server Auth') + '</span></div>' +
      '<p class="muted" style="margin-top:0;font-size:12.5px">' +
      (hasGoogleCloud
        ? 'Daftarkan email Google anggota tim jika Anda ingin mereka ikut menyinkronkan database Firebase gudang yang sama.'
        : 'Tambahkan akun email &amp; password tambahan untuk operator atau staff gudang agar bisa masuk tanpa membagikan password utama.') +
      '</p>' +
      '<div class="grid-2">' +
      '<form id="form-add-operator-user">' +
      '<div class="field" style="margin-bottom:10px"><label for="op-email">Email Operator</label><input id="op-email" type="email" class="input" required placeholder="operator@perusahaan.com" autocomplete="off" /></div>' +
      '<div class="field" style="margin-bottom:10px"><label for="op-name">Nama Operator</label><input id="op-name" type="text" class="input" maxlength="80" placeholder="Mis. Budi / Shift Malam" /></div>' +
      (!hasGoogleCloud
        ? '<div class="field" style="margin-bottom:14px"><label for="op-password">Password (min. 6 karakter)</label><input id="op-password" type="password" class="input" required minlength="6" maxlength="128" placeholder="Minimal 6 karakter" autocomplete="new-password" /></div>'
        : '<div style="height:4px"></div>') +
      '<button type="submit" class="btn btn-primary">' + (hasGoogleCloud ? 'Tambah / Perbarui Akses Tim' : 'Tambah / Perbarui Akun Operator') + '</button>' +
      '</form>' +
      '<div><div id="operator-users-list"><p class="muted" style="font-size:13px;margin:0">Memuat daftar akun…</p></div></div>' +
      '</div></div>';

    root.innerHTML = html;

    var settingsLogoutBtn = byId('settings-logout-btn');
    if (settingsLogoutBtn) {
      settingsLogoutBtn.addEventListener('click', function () {
        confirmDialog(
          'Keluar Akun',
          '<p style="margin:0">Keluar dari akun login saat ini?</p>',
          async function () {
            await logoutAppSession();
          },
          false
        );
      });
    }

    var googleConnectBtn = byId('btn-google-connect');
    if (googleConnectBtn) {
      googleConnectBtn.addEventListener('click', async function () {
        await connectGoogleCloudSync();
      });
    }
    var googleDisconnectBtn = byId('btn-google-disconnect');
    if (googleDisconnectBtn) {
      googleDisconnectBtn.addEventListener('click', async function () {
        await disconnectGoogleCloudSync();
      });
    }

    bindDeviceReport();
    root.querySelectorAll('[data-cfg-tab]').forEach(function (b) {
      b.addEventListener('click', function () {
        appState.settingsTab = b.getAttribute('data-cfg-tab');
        renderApp();
      });
    });

    var sessionLockBtn = byId('session-lock-btn');
    if (sessionLockBtn) {
      sessionLockBtn.addEventListener('click', function () {
        persistPinSession('', null);
        appState.rolePreviewOverride = '';
        appState.currentTab = defaultTabForRole(getEffectiveRole());
        showToast('Akses PIN dikunci. Kembali ke mode Stockkeeper.', 'ok');
        renderApp();
      });
    }

    var pinManageForm = byId('form-pin-manage');
    if (pinManageForm) {
      pinManageForm.addEventListener('submit', async function (e) {
        e.preventDefault();
        var curInp = byId('pin-cur-super');
        var superPin = byId('pin-new-super').value.trim();
        var adminInput = byId('pin-new-admin');
        var adminPin = adminInput.value.trim();
        if (superPin === adminPin) {
          showToast('Kedua PIN terisi sama. Isi kolom Admin dengan PIN lain, lalu simpan kembali.', 'err');
          adminInput.focus();
          adminInput.select();
          return;
        }
        var curSuperPin = curInp ? curInp.value.trim() : '';
        try {
          var res = await window.__sgpCloud.pinAuth.setupPins(
            { superAdminPin: superPin, adminPin: adminPin, currentSuperAdminPin: curSuperPin || undefined },
            appState.pinSessionToken || null,
            appState.appAuthToken || null
          );
          persistPinSession(res.token, res.role);
          appState.pinStatusCache.configured = true;
          appState.pinStatusCache.hasAdminPin = true;
          appState.pinStatusCache.hasSuperAdminPin = true;
          showToast('PIN berhasil disimpan di server', 'ok');
          renderApp();
        } catch (err) {
          showToast(err.message || 'Gagal menyimpan PIN', 'err');
        }
      });
    }

    var pinLogoutBtn = byId('pin-logout-btn');
    if (pinLogoutBtn) {
      pinLogoutBtn.addEventListener('click', function () {
        persistPinSession('', null);
        appState.rolePreviewOverride = '';
        appState.currentTab = defaultTabForRole(getEffectiveRole());
        showToast('Sesi PIN dikunci', 'ok');
        renderApp();
      });
    }

    async function loadAndRenderOperatorUsers() {
      var box = byId('operator-users-list');
      if (!box || !window.__sgpCloud || !window.__sgpCloud.appAuth) return;
      if (!appState.pinSessionToken) {
        box.innerHTML = '<div class="inline-alert warn" style="font-size:12.5px">Aktifkan sesi PIN Super Admin terlebih dahulu untuk melihat dan mengelola akun operator.</div>';
        return;
      }
      try {
        var data = await window.__sgpCloud.appAuth.listUsers(appState.pinSessionToken || null, appState.appAuthToken || null);
        var rowsHtml = '';
        if (data.primaryEmail) {
          var priSrc = data.primarySource === 'env' ? 'Env Utama' : (data.primarySource === 'firestore' ? 'Google Auth' : 'Akun Utama');
          rowsHtml += '<tr><td><strong>' + esc(data.primaryEmail) + '</strong></td><td>Akun Utama</td><td><span class="badge badge-ok">' + esc(priSrc) + '</span></td><td></td></tr>';
        }
        (data.envUsers || []).forEach(function (eu) {
          rowsHtml += '<tr><td>' + esc(eu.email) + '</td><td>' + esc(eu.name || '-') + '</td><td><span class="badge badge-neutral">Server Env</span></td><td></td></tr>';
        });
        (data.users || []).forEach(function (u) {
          var srcLabel = u.source === 'firestore' ? 'Firebase' : 'Server';
          rowsHtml += '<tr><td>' + esc(u.email) + '</td><td>' + esc(u.name || '-') + '</td><td><span class="badge badge-ok">' + esc(srcLabel) + '</span></td>' +
            '<td class="right"><button type="button" class="btn btn-sm btn-danger" data-del-op="' + esc(u.email) + '">Hapus</button></td></tr>';
        });
        if (!rowsHtml) {
          box.innerHTML = '<p class="muted" style="font-size:13px;margin:0">Belum ada akun operator tambahan.</p>';
          return;
        }
        box.innerHTML = '<div class="table-wrap" style="max-height:240px"><table><thead><tr><th>Email</th><th>Nama</th><th>Sumber</th><th></th></tr></thead><tbody>' +
          rowsHtml + '</tbody></table></div>';
        box.querySelectorAll('[data-del-op]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            var targetEmail = btn.getAttribute('data-del-op');
            if (!targetEmail) return;
            confirmDialog(
              'Hapus Akun Operator',
              '<p style="margin:0">Cabut akses login untuk <strong>' + esc(targetEmail) + '</strong>?</p>',
              async function () {
                try {
                  await window.__sgpCloud.appAuth.deleteUser(targetEmail, appState.pinSessionToken || null, appState.appAuthToken || null);
                  showToast('Akun operator dihapus: ' + targetEmail, 'ok');
                  void loadAndRenderOperatorUsers();
                } catch (err) {
                  showToast((err && err.message) || 'Gagal menghapus akun operator', 'err');
                }
              },
              true
            );
          });
        });
      } catch (err) {
        box.innerHTML = '<div class="inline-alert err" style="font-size:12.5px">' + esc((err && err.message) || 'Gagal memuat daftar akun operator') + '</div>';
      }
    }

    var addOpForm = byId('form-add-operator-user');
    if (addOpForm) {
      addOpForm.addEventListener('submit', async function (e) {
        e.preventDefault();
        var emailVal = byId('op-email').value.trim();
        var nameVal = byId('op-name').value.trim();
        var pwInput = byId('op-password') as HTMLInputElement | null;
        var pwVal = pwInput ? pwInput.value : '';
        try {
          await window.__sgpCloud.appAuth.saveUser(
            { email: emailVal, name: nameVal, password: pwVal, role: 'stockkeeper' },
            appState.pinSessionToken || null,
            appState.appAuthToken || null
          );
          byId('op-email').value = '';
          byId('op-name').value = '';
          if (pwInput) pwInput.value = '';
          showToast('Akun operator disimpan: ' + emailVal, 'ok');
          void loadAndRenderOperatorUsers();
        } catch (err) {
          showToast((err && err.message) || 'Gagal menyimpan akun operator', 'err');
        }
      });
    }

    refreshPinStatus();
    void loadAndRenderOperatorUsers();
    return;
  }

  if (appState.settingsTab === 'tools') {
    var tools = [
      { id: 'audit', title: 'Riwayat Aktivitas (Audit Trail)', desc: 'Lacak seluruh aktivitas input, edit, soft delete, & perubahan stok berstempel waktu WIB.' },
      { id: 'cyclecount', title: 'Cycle Count & Audit', desc: 'Rekap selisih stok per lokasi, nilai persentase akurasi, dan unduh CSV server.' },
      { id: 'defect', title: 'Barang Defect / Retur', desc: 'Catat barang rusak, penyok, atau karantina agar terpisah dari stok layak jual.' },
      { id: 'expire', title: 'Monitor Expire & FEFO', desc: 'Pantau batch mendekati kedaluwarsa dan terapkan prioritas pengeluaran FEFO.' },
      { id: 'opname', title: 'Stock Opname Manual', desc: 'Input hasil hitung fisik menyeluruh untuk penyesuaian saldo gudang.' },
      { id: 'analitik', title: 'Analitik & Reorder', desc: 'Proyeksi cover stok harian, tren keluar, dan daftar barang perlu restock.' },
      { id: 'cek', title: 'Cek Konsistensi Data', desc: 'Audit otomatis duplikasi SKU/barcode, minus stok, dan anomali transaksi.' }
    ];

    html += '<div class="card"><div class="card-header"><h2 class="card-title">Alat Lanjutan Khusus Super Admin</h2><span class="badge badge-info">Tersimpan Rapi</span></div>' +
      '<p class="muted" style="margin-top:0;font-size:13px">Menu lanjutan disembunyikan dari layar utama agar operasional harian Stockkeeper &amp; Admin tetap super simpel.</p>' +
      '<div class="tool-tile-grid">';
    tools.forEach(function (t) {
      html += '<button type="button" class="tool-tile" data-go-tab="' + t.id + '">' +
        '<div class="tool-tile-head">' + iconSvg(t.id) + '<span>' + esc(t.title) + '</span></div>' +
        '<div class="tool-tile-desc">' + esc(t.desc) + '</div>' +
        '</button>';
    });
    html += '</div></div>';

    root.innerHTML = html;

    bindDeviceReport();
    root.querySelectorAll('[data-cfg-tab]').forEach(function (b) {
      b.addEventListener('click', function () {
        appState.settingsTab = b.getAttribute('data-cfg-tab');
        renderApp();
      });
    });
    root.querySelectorAll('[data-go-tab]').forEach(function (b) {
      b.addEventListener('click', function () {
        appState.currentTab = b.getAttribute('data-go-tab');
        renderApp();
        window.scrollTo({ top: 0, behavior: 'smooth' });
      });
    });
    return;
  }

  // Default tab: 'master' (Master, Gudang & Cadangan)
  html += '<div class="card" style="margin-bottom:14px"><div class="card-header"><h2 class="card-title">Akses Cepat Master &amp; Multi-Gudang</h2></div>' +
    '<div class="tool-tile-grid">' +
    '<button type="button" class="tool-tile" data-go-tab="master"><div class="tool-tile-head">' + iconSvg('master') + '<span>Master SKU &amp; Impor</span></div><div class="tool-tile-desc">Kelola katalog produk, barcode, lokasi rak, stok awal, dan impor Sheets.</div></button>' +
    '<button type="button" class="tool-tile" data-go-tab="gudang"><div class="tool-tile-head">' + iconSvg('gudang') + '<span>Kelola Gudang</span></div><div class="tool-tile-desc">Tambah cabang gudang baru, ganti nama gudang aktif, atau hapus gudang.</div></button>' +
    '<button type="button" class="tool-tile" data-go-tab="semua"><div class="tool-tile-head">' + iconSvg('semua') + '<span>Ringkasan Semua Gudang</span></div><div class="tool-tile-desc">Lihat total stok lintas seluruh cabang gudang dalam satu tampilan.</div></button>' +
    '</div></div>';

  html += '<div class="grid-2">' +
    '<div class="card"><div class="card-header"><h2 class="card-title">Parameter Gudang Aktif (' + esc(getWhMeta(appState.W.cur).nama) + ')</h2></div>' +
    '<form id="form-cfg">' +
    '<div class="field" style="margin-bottom:12px"><label for="cfg-cutoff">Tanggal Cutoff (Periode Aktif)</label><input id="cfg-cutoff" type="date" class="input" value="' + esc(d.cutoff) + '" /></div>' +
    '<div class="field" style="margin-bottom:12px"><label for="cfg-min">Batas Stok Menipis (PCS)</label><input id="cfg-min" type="number" min="0" class="input num" value="' + esc(d.min) + '" /></div>' +
    '<div class="field" style="margin-bottom:12px"><label for="cfg-mode">Sumber Perhitungan Stok</label><select id="cfg-mode" class="input">' +
    '<option value="mut"' + (d.mode === 'mut' ? ' selected' : '') + '>Mutasi (Stok Awal + Masuk − Keluar ± Pindah)</option>' +
    '<option value="all"' + (d.mode === 'all' ? ' selected' : '') + '>Snapshot ALL STOCK + Transaksi Baru (n:1)</option>' +
    '</select></div>' +
    '<div class="field" style="margin-bottom:12px"><label for="cfg-cover">Target Cover Stok Analitik (Hari)</label><input id="cfg-cover" type="number" min="1" class="input num" value="' + esc(d.cover) + '" /></div>' +
    '<div class="field" style="margin-bottom:14px"><label for="cfg-exp-months">Ambang Deteksi Expire Otomatis (Bulan)</label><input id="cfg-exp-months" type="number" min="1" max="36" class="input num" value="' + esc(d.expMonths || 7) + '" /></div>' +
    '<button type="submit" class="btn btn-primary">Simpan Pengaturan</button>' +
    '</form></div>';

  var canSeedDev = isLocalDevEnvironment();

  html += '<div class="card"><div class="card-header"><h2 class="card-title">Cadangan, Pemulihan &amp; Publikasi</h2></div>' +
    '<div style="display:flex;flex-direction:column;gap:10px">' +
    '<button type="button" class="btn btn-primary" id="btn-export-all-xlsx">' + iconSvg('download') + '<span>Download Semua Database Excel (.xlsx)</span></button>' +
    '<button type="button" class="btn" id="btn-copy-html">Salin HTML Mandiri (Siap Publikasi)</button>' +
    '<button type="button" class="btn" id="backup-server">Unduh cadangan server</button><button type="button" class="btn" id="btn-backup-json">Backup JSON Semua Gudang</button>' +
    '<button type="button" class="btn" id="btn-restore-json">Pulihkan Data (JSON Lama / Multi-Gudang)</button>' +
    (canSeedDev ? '<button type="button" class="btn" id="btn-load-sample">Muat Data Contoh (Dev Only)</button>' : '') +
    '<button type="button" class="btn btn-danger" id="btn-reset-wh">Reset Gudang Aktif</button>' +
    '</div>' +
    '<p class="form-hint">Tombol "Salin HTML Mandiri" menghasilkan satu file .html utuh tanpa framework untuk disimpan dan dipublikasikan di hosting web mana pun.</p>' +
    '</div></div>';

  root.innerHTML = html;

  root.querySelectorAll('[data-cfg-tab]').forEach(function (b) {
    b.addEventListener('click', function () {
      appState.settingsTab = b.getAttribute('data-cfg-tab');
      renderApp();
    });
  });

  root.querySelectorAll('[data-go-tab]').forEach(function (b) {
    b.addEventListener('click', function () {
      appState.currentTab = b.getAttribute('data-go-tab');
      renderApp();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
  });

  byId('form-cfg').addEventListener('submit', function (e) {
    e.preventDefault();
    var dNow = curData();
    var beforeCfg = { cutoff: dNow.cutoff, min: dNow.min, mode: dNow.mode, cover: dNow.cover, expMonths: dNow.expMonths };
    dNow.cutoff = parseDate(byId('cfg-cutoff').value) || defaultCutoffISO();
    dNow.min = Math.max(0, Number(byId('cfg-min').value || 0));
    dNow.mode = byId('cfg-mode').value === 'all' ? 'all' : 'mut';
    dNow.cover = Math.max(1, Number(byId('cfg-cover').value || 7));
    dNow.expMonths = Math.max(1, Number(byId('cfg-exp-months').value || 7));
    recordAuditEvent(dNow, {
      module: 'PENGATURAN',
      action: 'UPDATE_SETTINGS',
      entityId: appState.W.cur,
      entityLabel: getWhMeta(appState.W.cur).nama,
      summary: 'Perbarui parameter gudang ' + getWhMeta(appState.W.cur).nama,
      before: beforeCfg,
      after: { cutoff: dNow.cutoff, min: dNow.min, mode: dNow.mode, cover: dNow.cover, expMonths: dNow.expMonths }
    });
    writeWarehouseData(appState.W.cur, dNow);
    showToast('Pengaturan disimpan', 'ok');
    renderApp();
  });

  byId('btn-export-all-xlsx').addEventListener('click', exportAllDatabaseExcel);

  byId('btn-copy-html').addEventListener('click', function () {
    var snap = appState.initialHtmlSnapshot || ('<!DOCTYPE html>\n' + document.documentElement.outerHTML);
    openTextModal({
      title: 'Salin HTML Mandiri (Scarlett GP1)',
      desc: 'Salin seluruh kode di bawah ini dan simpan sebagai file berakhiran .html (misalnya scarlett-gp1.html) untuk dipublikasikan.',
      text: snap,
      actionLabel: 'Salin Seluruh HTML',
      readonly: true
    });
  });

  bindDeviceReport();
  byId('backup-server').onclick=async()=>{
    try {
      const data=await serverSnapshot('');
      if (!data.warehousesMeta?.length || data.partialWarehouses || !data.warehousesMeta.every(w=>data.warehouses?.[w.id])) throw Error();
      const a=document.createElement('a');
      a.href=URL.createObjectURL(new Blob([JSON.stringify({format:'sgp1_multi_v1',exportedAt:new Date().toISOString(),W:{list:data.warehousesMeta,cur:data.warehousesMeta[0].id},warehouses:data.warehouses})],{type:'application/json'}));
      a.download='Scarlett-r'+data.revision+'.json';
      a.click();
      setTimeout(()=>URL.revokeObjectURL(a.href),30000);
    } catch { showToast('Cadangan server belum tersedia.','err'); }
  };
  byId('btn-backup-json').addEventListener('click', function () {
    var payload = {
      format: 'sgp1_multi_v1',
      exportedAt: new Date().toISOString(),
      W: appState.W,
      warehouses: {}
    };
    appState.W.list.forEach(function (w) {
      payload.warehouses[w.id] = readWarehouseData(w.id);
    });
    openTextModal({
      title: 'Backup JSON Semua Gudang',
      desc: 'Salin dan simpan teks JSON berikut sebagai cadangan seluruh gudang Anda.',
      text: JSON.stringify(payload, null, 2),
      actionLabel: 'Salin JSON Backup',
      readonly: true
    });
  });

  byId('btn-restore-json').addEventListener('click', function () {
    openTextModal({
      title: 'Pulihkan Data dari JSON',
      desc: 'Tempel JSON cadangan format multi-gudang maupun format lama satu gudang di bawah ini, lalu klik Pulihkan Data.',
      text: '',
      actionLabel: 'Pulihkan Data',
      readonly: false,
      onAction: function () {
        var raw = byId('text-modal-area').value.trim();
        if (!raw) { showToast('Tempel JSON terlebih dahulu', 'warn'); return; }
        try {
          var obj = JSON.parse(raw);
          if (obj && obj.W && obj.warehouses && Array.isArray(obj.W.list) && obj.W.list.length > 0) {
            appState.W = obj.W;
            saveRegistry(true);
            appState.W.list.forEach(function (w) {
              if (obj.warehouses[w.id]) {
                var restoredD = Object.assign(defaultWhData(), obj.warehouses[w.id]);
                recordAuditEvent(restoredD, {
                  module: 'PENGATURAN',
                  action: 'RESTORE_JSON',
                  entityId: w.id,
                  entityLabel: w.nama || w.id,
                  summary: 'Pulihkan cadangan JSON multi-gudang ke ' + (w.nama || w.id)
                });
                writeWarehouseData(w.id, restoredD);
              }
            });
            closeTextModal();
            showToast('Cadangan multi-gudang berhasil dipulihkan', 'ok');
            renderApp();
          } else if (obj && (Array.isArray(obj.master) || Array.isArray(obj.masuk) || Array.isArray(obj.keluar) || Array.isArray(obj.opening))) {
            var merged = Object.assign(defaultWhData(), obj);
            recordAuditEvent(merged, {
              module: 'PENGATURAN',
              action: 'RESTORE_JSON',
              entityId: appState.W.cur,
              entityLabel: getWhMeta(appState.W.cur).nama,
              summary: 'Pulihkan cadangan JSON satu gudang ke ' + getWhMeta(appState.W.cur).nama
            });
            writeWarehouseData(appState.W.cur, merged);
            closeTextModal();
            showToast('Cadangan satu gudang dipulihkan ke ' + getWhMeta(appState.W.cur).nama, 'ok');
            renderApp();
          } else {
            showToast('Format JSON tidak dikenali', 'err');
          }
        } catch (err) {
          showToast('JSON tidak valid: ' + (err.message || ''), 'err');
        }
      }
    });
  });

  var loadSampleBtn = byId('btn-load-sample');
  if (loadSampleBtn && canSeedDev) {
    loadSampleBtn.addEventListener('click', function () {
      confirmDialog(
        'Muat Data Contoh (Development)',
        '<p style="margin:0">Data gudang aktif (<strong>' + esc(getWhMeta(appState.W.cur).nama) + '</strong>) akan diganti dengan data contoh. Lanjutkan?</p>',
        function () {
          var sampleD = buildSampleData();
          recordAuditEvent(sampleD, {
            module: 'PENGATURAN',
            action: 'SEED_DEV',
            entityId: appState.W.cur,
            entityLabel: getWhMeta(appState.W.cur).nama,
            summary: 'Muat data contoh development'
          });
          writeWarehouseData(appState.W.cur, sampleD);
          showToast('Data contoh berhasil dimuat', 'ok');
          renderApp();
        },
        false
      );
    });
  }

  byId('btn-reset-wh').addEventListener('click', function () {
    confirmDialog(
      'Reset Gudang Aktif',
      '<p style="margin:0">Seluruh data Master, Lokasi, Stok Awal, dan Transaksi di <strong>' + esc(getWhMeta(appState.W.cur).nama) + '</strong> akan dikosongkan. Tindakan ini tidak dapat dibatalkan.</p>',
      function () {
        var prevLogs = Array.isArray(curData().auditLogs) ? curData().auditLogs.slice(-100) : [];
        var fresh = defaultWhData();
        fresh.auditLogs = prevLogs;
        recordAuditEvent(fresh, {
          module: 'PENGATURAN',
          action: 'RESET_GUDANG',
          entityId: appState.W.cur,
          entityLabel: getWhMeta(appState.W.cur).nama,
          summary: 'Reset data gudang ' + getWhMeta(appState.W.cur).nama + ' menjadi kosong'
        });
        writeWarehouseData(appState.W.cur, fresh);
        showToast('Gudang aktif telah direset', 'ok');
        renderApp();
      },
      true
    );
  });
}

async function serverSnapshot(query:string) {
  const r=await fetch('/api/warehouse/state'+query,{cache:'no-store',signal:AbortSignal.timeout(25000),
    headers:{'X-App-Auth':appState.appAuthToken||'','X-Pin-Token':appState.pinSessionToken||''}});
  if(!r.ok) throw Error();
  return r.json();
}
function bindDeviceReport(){
  const btn=document.getElementById('monitor-devices');
  if (!btn) return;
  btn.onclick=async()=>{
    btn.setAttribute('disabled','');
    try {
      const {devices}=await serverSnapshot('?devices=1');
      if (!btn.isConnected || getEffectiveRole()!=='super_admin') return;
      const dialog=document.createElement('dialog');
      dialog.style.cssText='width:min(850px,94vw);border:0;border-radius:14px;padding:18px;background:Canvas;color:CanvasText';
      dialog.innerHTML='<button class="btn">Tutup</button><h3>Perangkat &amp; Sinkronisasi</h3><p>128 browser terakhir dalam 24 jam. Laporan saat permintaan terakhir, maksimal sekali tiap 5 menit. Revisi sebelum sinkron. Laporan lama belum tentu offline.</p><div style="overflow:auto;max-height:55vh"><table><thead><tr><th>Akun</th><th>Role</th><th>Browser</th><th>Koneksi</th><th>Revisi</th><th>Terakhir</th></tr></thead><tbody></tbody></table></div>';
      for(const d of devices){
        const row=dialog.querySelector('tbody')!.insertRow();
        for(const v of [d.user,d.role,d.type+' '+d.id.slice(0,6),d.channel,d.revision||'—',Math.max(0,Math.floor((Date.now()-d.at)/60000))+' menit lalu']) row.insertCell().textContent=v;
      }
      dialog.querySelector('button')!.onclick=()=>dialog.close();
      dialog.onclose=()=>dialog.remove();
      document.body.append(dialog);dialog.showModal();
    } catch {showToast('Laporan perangkat belum tersedia.','warn');}
    finally {btn.removeAttribute('disabled');}
  };
}

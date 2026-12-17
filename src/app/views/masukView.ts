import { filterActiveRecords, formatLegacyOrWibTimestamp, formatWibDateTime, getRecordCreator, getRecordTxTimestamp, getRecordUpdatedTimestamp, recordAuditEvent, stampCreateMetadata, stampUpdateMetadata } from '../core/auditTimestamp.ts';
import { getMasukInboundMatch, isMasukAncanthoDone } from '../core/cycleCountEngine.ts';
import { computeWarehouseAnalysis, findMasterByBarcode, findMasterBySku } from '../core/stockEngine.ts';
import { curData, getWhMeta, saveRegistry, writeWarehouseData } from '../core/warehouseRegistry.ts';
import { openCameraScanner, playBeep } from '../services/scannerService.ts';
import { buildInboundWhatsappSlip, openWhatsappSlipModal, removeTxSafely } from '../services/transactionService.ts';
import { exportFilteredInboundExcel, syncMasukBatchQty } from '../services/xlsxService.ts';
import { SOUND_KEY, appState, renderApp, safeSet } from '../state/store.ts';
import { openBulkTxModal } from '../ui/bulkTxModal.ts';
import { iconSvg, openCopyTSV, openTransactionDetailModal, pageHeaderHtml, showToast } from '../ui/feedback.ts';
import { getEffectiveRole } from '../ui/rbac.ts';
import { classifyExpiry, esc, fmtNum, getPeriodFileSlug, getPeriodLabel, matchesDatePeriod, normBarcode, normLoc, normSku, parseExpDate, parseQty, todayISO, uid } from '../utils/format.ts';
import { byId, debounceFn, targetEl } from '../utils/dom.ts';

// === HALAMAN 2: BARANG MASUK (INPUT STOCKKEEPER & SCAN BERUNTUN) ===
let masukRole = 'stockkeeper';



function openExpiryPicker(event: MouseEvent) {
  const input = event.currentTarget as HTMLInputElement;
  // The native calendar icon remains available where showPicker is unsupported.
  try {
    input.showPicker?.();
  } catch {
    // Some browser contexts only allow the native control to open itself.
  }
}

export function renderMasuk(root, d) {
  var activeMaster = filterActiveRecords(d.master);
  var locOpts = d.lokasi.map(function (l) { return '<option value="' + esc(l) + '">'; }).join('');
  var bcOpts = activeMaster.map(function (m) { return '<option value="' + esc(m.barcode) + '">' + esc(m.sku + ' — ' + m.nama) + '</option>'; }).join('');
  var expMonths = Number(d.expMonths || 7);

  var allMasuk = filterActiveRecords(d.masuk).slice().reverse();
  var isSkRole = getEffectiveRole() === 'stockkeeper';

  var headerActions = '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
    '<button type="button" class="btn btn-primary btn-sm" id="open-bulk-masuk-btn">' + iconSvg('table') + '<span>Bulk Masuk</span></button>' +
    '<button type="button" class="btn btn-wa btn-sm" id="masuk-wa-btn">' + iconSvg('whatsapp') + '<span>Slip WA</span></button>' +
    '</div>';

  var html = pageHeaderHtml(
    'Barang Masuk',
    'Scan atau ketik barcode untuk mengisi SKU dan Nama Barang dari Master Barang.',
    headerActions
  );

  var q = appState.searchState.masuk.trim().toUpperCase();
  var editItem = appState.masukEditId ? allMasuk.find(function (x) { return x.id === appState.masukEditId; }) : null;
  if (editItem && isSkRole && isMasukAncanthoDone(editItem)) editItem = null;
  if (appState.masukEditId && !editItem) appState.masukEditId = '';
  var defaultSk = editItem ? (editItem.by || '') : (appState.masukStockkeeperName || appState.W.user || '');
  var defaultBc = editItem ? (editItem.barcode || editItem.sku || '') : '';
  var defaultLok = editItem ? (editItem.lok || '') : ((appState.scanPref.lockLoc) ? appState.scanPref.lastLoc : '');
  var defaultExp = editItem ? (editItem.exp || '') : '';
  var defaultQty = editItem ? String(editItem.qty || '') : '';
  var latestRow = isSkRole ? allMasuk.find(function (r) { return !isMasukAncanthoDone(r); }) : (allMasuk[0] || null);
  var editTxWib = editItem ? getRecordTxTimestamp(editItem) : '';
  html += '<div class="card' + (editItem ? ' masuk-edit-card' : '') + '">' +
    '<div class="card-header">' +
    '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">' +
    '<h2 class="card-title">' + (editItem ? 'Edit Barang Masuk Sebelumnya' : 'Input Stockkeeper') + '</h2>' +
    (editItem ? '<span class="badge badge-warn">Sedang Edit (' + esc(editTxWib) + ')</span>' : '') +
    '</div>' +
    '<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">' +
    (!editItem && latestRow ? '<button type="button" class="btn btn-sm" id="in-edit-last-btn">Edit Input Terakhir</button>' : '') +
    '<label style="display:inline-flex;align-items:center;gap:5px;font-size:12.5px;font-weight:600;cursor:pointer"><input id="in-lock-loc" type="checkbox"' + (appState.scanPref.lockLoc ? ' checked' : '') + ' /> Kunci Lokasi</label>' +
    '<label style="display:inline-flex;align-items:center;gap:5px;font-size:12.5px;font-weight:600;cursor:pointer"><input id="in-sound-chk" type="checkbox"' + (appState.soundEnabled ? ' checked' : '') + ' /> Beep</label>' +
    '</div></div>' +
    '<form id="form-masuk" class="form-grid">' +
    '<div class="field"><label for="in-sk-name">PIC Stockkeeper</label><input id="in-sk-name" type="text" class="input" value="' + esc(defaultSk) + '" placeholder="Mis. Budi / Rina" required /></div>' +
    '<div class="field"><label for="in-doc">No. Dokumen</label><input id="in-doc" class="input" maxlength="128" required value="' + esc(editItem ? editItem.noDoc || editItem.po_delivery_number || '' : '') + '" /></div>' +
    '<div class="field"><label for="in-tgl">Tanggal</label><input id="in-tgl" class="input" type="date" required value="' + esc(editItem ? editItem.tgl : todayISO()) + '" /></div>' +
    '<div class="field"><label for="in-wib-time">' + (editItem ? 'Waktu Input Awal (WIB)' : 'Waktu Input Otomatis (WIB)') + '</label>' +
    '<input id="in-wib-time" type="text" class="input mono ts-live-input" readonly' +
    (editItem ? '' : ' data-live-wib-clock="input"') +
    ' value="' + esc(editItem ? (editTxWib + ' WIB') : (formatWibDateTime() + ' WIB')) + '" aria-label="Waktu Input Otomatis WIB" />' +
    (editItem ? '<div class="muted mono" style="font-size:11px;margin-top:3px">Edit dicatat otomatis: <span data-live-wib-clock="text">' + esc(formatWibDateTime() + ' WIB') + '</span></div>' : '') +
    '</div>' +
    '<div class="field span-2"><label for="in-bc">Barcode</label><div class="scan-row"><input id="in-bc" type="text" class="input mono" list="dl-master-bc" value="' + esc(defaultBc) + '" placeholder="Scan / ketik barcode produk…" autocapitalize="characters" enterkeyhint="next" autocomplete="off" required /><button type="button" class="btn" id="in-cam-btn" title="Scan dengan kamera HP">Kamera</button></div></div>' +
    '<div class="field"><label for="in-sku">SKU</label><input id="in-sku" class="input mono" required value="' + esc(editItem ? editItem.sku : '') + '" /></div>' +
    '<div class="field"><label for="in-product">Nama Barang</label><input id="in-product" class="input" required value="' + esc(editItem ? editItem.nama : '') + '" /></div>' +
    '<div class="field"><label for="in-lok">Lokasi (opsional)</label><input id="in-lok" type="text" class="input" list="dl-lokasi" value="' + esc(defaultLok) + '" autocapitalize="characters" enterkeyhint="next" placeholder="Bisa diisi nanti" autocomplete="off" /></div>' +
    '<div class="field"><label for="in-exp">Expiry Date</label><input id="in-exp" type="date" required class="input" value="' + esc(parseExpDate(defaultExp)) + '" /></div>' +
    '<div class="field"><label for="in-qty">Qty</label><input id="in-qty" type="text" inputmode="decimal" enterkeyhint="done" class="input num" value="' + esc(defaultQty) + '" placeholder="0" required /></div>' +
    '<div class="field span-2"><label for="in-ket">Keterangan (opsional)</label><input id="in-ket" class="input" maxlength="500" value="' + esc(editItem ? editItem.ket || '' : '') + '" /></div>' +
    '<div class="field"><div style="display:flex;gap:8px;flex-wrap:wrap">' +
    '<button type="submit" class="btn btn-primary">' + (editItem ? 'Simpan Perubahan' : 'Simpan Barang Masuk') + '</button>' +
    (editItem ? '<button type="button" class="btn" id="in-cancel-edit-btn">Batal</button>' : '') +
    '</div></div>' +
    '</form>' +
    '<datalist id="dl-lokasi">' + locOpts + '</datalist>' +
    '<datalist id="dl-master-bc">' + bcOpts + '</datalist>' +
    '<div id="in-warn"></div>' +
    '<div id="in-exp-warn"></div>' +
    '</div>';

  var rowsSk = allMasuk.filter(function (r) {
    if (!matchesDatePeriod(r.tgl, appState.masukPeriod, appState.masukFrom, appState.masukTo)) return false;
    var done = isMasukAncanthoDone(r);
    if (appState.masukStatus === 'pending' && done) return false;
    if (appState.masukStatus === 'done' && !done) return false;
    if (!q) return true;
    return [r.noDoc, r.po_delivery_number, r.tgl, r.ket, r.by, getRecordCreator(r), getRecordTxTimestamp(r), getRecordUpdatedTimestamp(r), r.barcode, r.sku, r.nama, r.lok, r.exp, r.ancanthoBy, r.ancanthoAt, r.ancanthoKet].join(' ').toUpperCase().indexOf(q) >= 0;
  });
  var shownSk = rowsSk.slice(0, 100);
  var masukPeriodLabel = getPeriodLabel(appState.masukPeriod, appState.masukFrom, appState.masukTo);

  html += '<div class="card"><div class="card-header"><h2 class="card-title">Riwayat Input Stockkeeper</h2><span class="muted" style="font-size:12px">Klik Edit jika ada salah input (' + shownSk.length + '/' + rowsSk.length + ' baris · ' + esc(masukPeriodLabel) + ')</span></div>' +
    '<div class="toolbar">' +
    '<div class="search-wrap"><input id="search-masuk" type="search" class="input" placeholder="Cari stockkeeper, barcode, produk, lokasi…" value="' + esc(appState.searchState.masuk) + '" /><span class="search-kbd">/</span></div>' +
    '<select id="masuk-period-filt" class="input filter-select" aria-label="Filter Periode Barang Masuk">' +
    '<option value="all"' + (appState.masukPeriod === 'all' ? ' selected' : '') + '>Semua Waktu</option>' +
    '<option value="month"' + (appState.masukPeriod === 'month' ? ' selected' : '') + '>Bulan Ini</option>' +
    '<option value="today"' + (appState.masukPeriod === 'today' ? ' selected' : '') + '>Hari Ini</option>' +
    '<option value="week"' + (appState.masukPeriod === 'week' ? ' selected' : '') + '>7 Hari Terakhir</option>' +
    '<option value="prev_month"' + (appState.masukPeriod === 'prev_month' ? ' selected' : '') + '>Bulan Lalu</option>' +
    '<option value="custom"' + (appState.masukPeriod === 'custom' ? ' selected' : '') + '>Rentang Tanggal</option>' +
    '</select>' +
    (appState.masukPeriod === 'custom'
      ? '<input id="masuk-from" type="date" class="input filter-date" value="' + esc(appState.masukFrom || '') + '" aria-label="Dari tanggal" />' +
        '<input id="masuk-to" type="date" class="input filter-date" value="' + esc(appState.masukTo || '') + '" aria-label="Sampai tanggal" />'
      : '') +
    '<select id="masuk-status-filt" class="input filter-select" aria-label="Filter Status Ancantho">' +
    '<option value="all"' + (appState.masukStatus === 'all' ? ' selected' : '') + '>Semua Status</option>' +
    '<option value="pending"' + (appState.masukStatus === 'pending' ? ' selected' : '') + '>Menunggu Admin</option>' +
    '<option value="done"' + (appState.masukStatus === 'done' ? ' selected' : '') + '>Sudah Done</option>' +
    '</select>' +
    '<button type="button" class="btn btn-primary btn-sm" id="masuk-export-xlsx-btn">' + iconSvg('download') + '<span>Download Excel (.xlsx)</span></button>' +
    '<button type="button" class="btn btn-sm" id="copy-masuk-btn">Salin ke Sheets</button>' +
    '</div>' +
    '<button type="button" id="masuk-bulk-edit" class="btn btn-primary btn-sm" disabled>Bulk Edit (0)</button>' +
    '<div class="table-wrap"><table><thead><tr><th><input type="checkbox" id="masuk-check-all" aria-label="Pilih semua baris yang tampil"></th><th>Waktu (WIB)</th><th>Dibuat Oleh</th><th>Barcode / Produk</th><th>Lokasi</th><th>Expiry Date</th><th class="right">Qty Stockkeeper</th><th class="right">Stock Inbound</th><th>Status &amp; Diubah (WIB)</th><th>Keterangan</th><th class="right">Aksi</th></tr></thead><tbody>';

  if (shownSk.length === 0) {
    html += '<tr><td colspan="11" class="muted" style="text-align:center;padding:24px">Belum ada data input barang masuk.</td></tr>';
  } else {
    shownSk.forEach(function (r) {
      var isDone = isMasukAncanthoDone(r);
      var im = getMasukInboundMatch(r);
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
        '<td>' + (isSkRole && isDone ? '' : '<input type="checkbox" data-masuk-check="' + esc(r.id) + '" aria-label="Pilih ' + esc(r.sku) + '">') + '</td>' +
        '<td class="mono ts-cell">' + esc(txTime) + '<div>' + esc(r.noDoc || r.po_delivery_number || '') + '</div></td>' +
        '<td><strong>' + esc(creator) + '</strong></td>' +
        '<td><div class="mono" style="font-size:12px">' + esc(r.barcode || r.sku || '-') + '</div><div style="font-size:12.5px">' + esc(r.nama || '-') + '</div></td>' +
        '<td>' + (r.lok ? '<span class="masuk-loc-pill">' + esc(r.lok) + '</span>' :
          '<form data-assign-lokasi="' + esc(r.id) + '"><input class="input" name="lokasi" list="dl-lokasi" aria-label="Lokasi barang" placeholder="Pilih lokasi" required />' +
          '<button class="btn btn-sm" type="submit">Simpan Lokasi</button></form>') + '</td>' +
        '<td class="num">' + (r.exp ? (esc(r.exp) + expBadge) : '<span class="muted">-</span>') + '</td>' +
        '<td class="right num"><strong>+' + fmtNum(r.qty) + '</strong></td>' +
        '<td class="right num">' + (im.hasInbound ? ('<strong>' + fmtNum(im.inboundQty) + '</strong>') : '<span class="muted">-</span>') + '</td>' +
        '<td><div style="display:flex;flex-wrap:wrap;gap:4px;align-items:center">' +
        (im.hasInbound ? '<span class="badge ' + im.cls + '">' + esc(im.label) + '</span>' : '') +
        (isDone
          ? '<span class="badge badge-ok">✓ Done</span>'
          : '<span class="badge badge-warn">Menunggu Admin</span>') +
        '</div>' +
        (isDone && r.ancanthoBy ? '<div class="muted" style="font-size:11px;margin-top:2px">' + esc(r.ancanthoBy) + '</div>' : '') +
        (isDone && r.ancanthoAt ? '<div class="muted mono" style="font-size:11px;margin-top:1px">Done: ' + esc(formatLegacyOrWibTimestamp(r.ancanthoAt, r.tgl || '')) + '</div>' : '') +
        '<div class="muted mono" style="font-size:11px;margin-top:2px">Ubah: ' + esc(updatedTime) + '</div></td>' +
        '<td>' + esc(r.ket || '') + '</td>' +
        '<td class="right" style="white-space:nowrap">' +
        '<button type="button" class="btn btn-sm" data-detail-masuk="' + esc(r.id) + '">Detail</button> ' +
        ((isSkRole && isDone)
          ? '<span class="muted" style="font-size:11.5px">Terkunci</span>'
          : ('<button type="button" class="btn btn-sm" data-edit-masuk="' + esc(r.id) + '">Edit</button> ' +
            '<button type="button" class="btn btn-sm btn-danger" data-del-masuk="' + esc(r.id) + '">Hapus</button>')) +
        '</td></tr>';
    });
  }
  html += '</tbody></table></div></div>';

  root.innerHTML = html;

  const checks = Array.from(root.querySelectorAll('[data-masuk-check]')) as HTMLInputElement[];
  const selectAll = byId<HTMLInputElement>('masuk-check-all')!;
  const bulkEdit = byId<HTMLButtonElement>('masuk-bulk-edit')!;
  function updateBulkSelection() {
    const count = checks.filter(c => c.checked).length;
    bulkEdit.disabled = count === 0;
    bulkEdit.textContent = 'Bulk Edit (' + count + ')';
    selectAll.checked = count > 0 && count === checks.length;
    selectAll.indeterminate = count > 0 && count < checks.length;
  }
  selectAll.disabled = checks.length === 0;
  selectAll.onchange = () => {
    checks.forEach(c => { c.checked = selectAll.checked; });
    updateBulkSelection();
  };
  checks.forEach(c => { c.onchange = updateBulkSelection; });
  bulkEdit.onclick = () => {
    const ids = new Set(checks.filter(c => c.checked).map(c => c.dataset.masukCheck));
    const rows = shownSk.filter(r => ids.has(r.id));
    const warehouse = appState.W.cur;
    const dialog = document.createElement('dialog');
    dialog.className = 'card';
    dialog.style.cssText = 'width:min(96vw,1100px);max-height:85vh;overflow:auto;background:var(--card,#151d2b);color:inherit';
    const input = (name, value, attrs = '', prior = '') => '<td><input class="input" style="min-width:8rem" aria-label="' + name + '" name="' + name +
      '" value="' + esc(value ?? '') + '" ' + attrs + '>' + prior + '</td>';
    dialog.innerHTML = '<h2>Bulk Edit Barang Masuk</h2><form><div class="table-wrap"><table><thead><tr>' +
      '<th>Barang</th><th>No. Dokumen</th><th>Tanggal Masuk</th><th>Lokasi</th><th>Expiry Date</th><th>Qty</th><th>Keterangan</th></tr></thead><tbody>' +
      rows.map(r => '<tr><td>' + esc(r.nama) + '<br>' + esc(r.sku) + '</td>' +
        input('Dokumen',r.noDoc || r.po_delivery_number,'maxlength="128"') + input('Tanggal',r.tgl,'type="date"') +
        input('Lokasi',r.lok,'list="dl-lokasi"','<small>Awal: ' + esc(r.lok || 'Belum diisi') + '</small>') + input('Expiry',parseExpDate(r.exp),'type="date"') +
        input('Qty',r.qty,'inputmode="decimal"','<small>Awal: ' + fmtNum(r.qty) + '</small>') + input('Keterangan',r.ket,'maxlength="500"') +
        '</tr>').join('') + '</tbody></table></div><button type="button" class="btn" data-cancel>Batal</button> ' +
        '<button class="btn btn-primary">Simpan Perubahan</button></form>';
    root.append(dialog);
    dialog.querySelectorAll<HTMLInputElement>('input[name="Expiry"]').forEach(input => {
      input.addEventListener('click', openExpiryPicker);
    });
    dialog.addEventListener('close', () => dialog.remove());
    dialog.querySelector('[data-cancel]')!.addEventListener('click', () => dialog.close());
    dialog.querySelector('form')!.onsubmit = event => {
      event.preventDefault();
      if (warehouse !== appState.W.cur) return;
      const current = curData();
      const active = new Map(filterActiveRecords(current.masuk).map(r => [r.id,r]));
      const edits = Array.from(dialog.querySelectorAll('tbody tr')).map((tr, i) => {
        const keys = ['noDoc', 'tgl', 'lok', 'exp', 'qty', 'ket'];
        const convert = [v => v.trim(), v => v, normLoc, parseExpDate, v => Number(v.trim().replace(',', '.')), v => v.trim()];
        const patch: Record<string, any> = {};
        Array.from(tr.querySelectorAll('input')).forEach((el, index) => {
          if (el.value !== el.defaultValue) patch[keys[index]] = convert[index](el.value);
        });
        const original = rows[i];
        return { original, target: active.get(original.id), patch };
      });
      if (edits.some(({original,target}) => !target || (getEffectiveRole() === 'stockkeeper' && isMasukAncanthoDone(target)) ||
        JSON.stringify(original) !== JSON.stringify(target))) {
        showToast('Ada baris yang berubah atau terkunci. Buka ulang Bulk Edit.', 'warn');
        return;
      }
      if (edits.some(({patch}) => ('qty' in patch && (!(patch.qty > 0) || !Number.isFinite(patch.qty))) ||
        ['tgl', 'exp', 'noDoc', 'lok'].some(key => key in patch && !patch[key]))) {
        showToast('Qty harus lebih dari 0. Isi kembali lokasi, tanggal, expiry, atau dokumen yang kamu ubah.', 'warn');
        return;
      }
      let count = 0;
      for (const {target,patch} of edits) {
        if (patch.noDoc === (target.noDoc || target.po_delivery_number || '')) delete patch.noDoc;
        if (Object.entries(patch).every(([k,v]) => (target[k] ?? '') === v)) continue;
        const before = {...target};
        Object.assign(target,patch);
        stampUpdateMetadata(target,before);
        if (target.exp && ['tgl', 'lok', 'exp', 'qty'].some(key => key in patch)) syncMasukBatchQty(current,target);
        recordAuditEvent(current,{module:'BARANG_MASUK',action:'UPDATE',entityId:target.id,
          entityLabel:target.sku,summary:'Bulk Edit Barang Masuk',before,after:target});
        count++;
      }
      if (count) writeWarehouseData(warehouse,current);
      dialog.close();
      renderApp();
      showToast(count ? count + ' baris Barang Masuk diperbarui' : 'Tidak ada perubahan', 'ok');
    };
    dialog.showModal();
  };


  var skNameEl = byId('in-sk-name');
  var bcEl = byId('in-bc');
  var productEl = byId('in-product');
  var skuEl = byId('in-sku');
  var lokEl = byId('in-lok');
  var expEl = byId('in-exp');
  var qtyEl = byId('in-qty');
  var warnEl = byId('in-warn');
  var expWarnEl = byId('in-exp-warn');
  var lockChk = byId('in-lock-loc');
  var soundChk = byId('in-sound-chk');

  skNameEl.addEventListener('input', function () {
    if (!editItem) appState.masukStockkeeperName = skNameEl.value;
  });
  lockChk.addEventListener('change', function () {
    appState.scanPref.lockLoc = lockChk.checked;
    appState.scanPref.lastLoc = normLoc(lokEl.value);
  });
  soundChk.addEventListener('change', function () {
    appState.soundEnabled = soundChk.checked;
    safeSet(SOUND_KEY, appState.soundEnabled);
  });
  function checkInputExpiry() {
    var ev = parseExpDate(expEl.value);
    if (!ev) { expWarnEl.innerHTML = ''; return null; }
    var info = classifyExpiry(ev, expMonths);
    if (info.isAlert) {
      expWarnEl.innerHTML = '<div class="inline-alert ' + (info.status === 'ok' ? 'ok' : (info.status === 'warn' ? 'warn' : 'err')) + '">' +
        '⚠️ <strong>DETEKSI EXPIRE &lt; ' + expMonths + ' BULAN:</strong> ' + esc(info.label) + ' (' + esc(ev) + '). Otomatis masuk pantauan <strong>Monitor Expire</strong>.' +
        '</div>';
    } else {
      expWarnEl.innerHTML = '<div class="inline-alert ok">✅ Masa expire aman (' + esc(info.label) + ').</div>';
    }
    return info;
  }

  function lookupBarcode() {
    var barcode = normBarcode(bcEl.value);
    var product = findMasterByBarcode(activeMaster, barcode) || findMasterBySku(activeMaster, barcode);
    skuEl.value = product ? normSku(product.sku) : '';
    productEl.value = product ? (product.nama || '') : '';
    warnEl.textContent = barcode && !product ? 'Barcode belum ada di Master Barang. Isi SKU dan Nama Barang secara manual.' : '';
    return product;
  }

  checkInputExpiry();
  expEl.addEventListener('click', openExpiryPicker);
  expEl.addEventListener('input', checkInputExpiry);
  bcEl.addEventListener('input', lookupBarcode);

  function handleBarcodeScanComplete() {
    var product = lookupBarcode();
    playBeep(Boolean(product));
    (product ? lokEl : skuEl).focus();
  }

  byId('in-cam-btn').addEventListener('click', function () {
    openCameraScanner(function (code) {
      bcEl.value = code;
      handleBarcodeScanComplete();
    });
  });
  bcEl.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleBarcodeScanComplete();
    }
  });

  var editLastBtn = byId('in-edit-last-btn');
  if (editLastBtn && latestRow) {
    editLastBtn.addEventListener('click', function () {
      appState.masukEditId = latestRow.id;
      renderApp();
      setTimeout(function () {
        var qEl = byId('in-qty');
        if (qEl) { qEl.focus(); qEl.select(); }
      }, 20);
    });
  }

  var cancelEditBtn = byId('in-cancel-edit-btn');
  if (cancelEditBtn) {
    cancelEditBtn.addEventListener('click', function () {
      appState.masukEditId = '';
      renderApp();
    });
  }

  byId('form-masuk').addEventListener('submit', function (e) {
    e.preventDefault();
    var skName = String(skNameEl.value || '').trim();
    var bc = normBarcode(bcEl.value);
    var noDoc = byId('in-doc').value.trim();
    if (!noDoc) { showToast('Isi No. Dokumen dulu', 'warn'); return; }
    var lok = normLoc(lokEl.value);
    var exp = parseExpDate(expEl.value);
    var qty = parseQty(qtyEl.value);

    if (!skName) { playBeep(false); showToast('PIC Stockkeeper wajib diisi', 'warn'); skNameEl.focus(); return; }
    if (!bc) { playBeep(false); showToast('Barcode wajib diisi', 'warn'); bcEl.focus(); return; }
    if (!(qty > 0)) { playBeep(false); showToast('Qty harus lebih dari 0', 'warn'); qtyEl.focus(); return; }

    appState.masukStockkeeperName = skName;
    appState.W.user = skName;
    saveRegistry();
    if (appState.scanPref.lockLoc) appState.scanPref.lastLoc = lok;

    var dNow = curData();
    var sku = normSku(skuEl.value);
    var nama = productEl.value.trim();
    var tgl = byId('in-tgl').value;
    var ket = byId('in-ket').value.trim();
    if (!sku || !nama || !tgl || !exp) {
      showToast('Tanggal, SKU, Nama Barang, dan Expiry Date wajib diisi', 'warn');
      return;
    }

    if (editItem) {
      var idx = (dNow.masuk || []).findIndex(function (x) { return x.id === editItem.id; });
      if (idx >= 0) {
        var target = dNow.masuk[idx];
        var beforeSnap = Object.assign({}, target);
        Object.assign(target, { noDoc, tgl: tgl, by: skName, barcode: bc, sku: sku, nama: nama, ket: ket });
        target.lok = lok;
        target.exp = exp;
        target.qty = qty;
        stampUpdateMetadata(target, beforeSnap, { actor: skName });

        if (exp) {
          syncMasukBatchQty(dNow, target);
        } else {
          dNow.batches = (dNow.batches || []).filter(function (b) { return b.masukId !== target.id; });
        }
        recordAuditEvent(dNow, {
          module: 'BARANG_MASUK',
          action: 'UPDATE',
          entityId: target.id,
          entityLabel: (target.sku || '') + ' · ' + (target.nama || ''),
          actor: skName,
          summary: 'Edit Barang Masuk ' + (target.nama || target.sku) + ' (' + target.lok + ', Qty ' + target.qty + ')',
          before: beforeSnap,
          after: target
        });
        writeWarehouseData(appState.W.cur, dNow);
        appState.masukEditId = '';
        playBeep(true);
        showToast('Perubahan barang masuk disimpan (' + (target.updated_at || formatWibDateTime()) + ' WIB)', 'ok');
        renderApp();
        return;
      }
      showToast('Baris barang masuk sudah tidak tersedia', 'warn');
      return;
    }

    var newId = uid();
    var createdRow = stampCreateMetadata({
      id: newId,
      noDoc,
      tgl: tgl,
      barcode: bc,
      sku: sku,
      nama: nama,
      lok: lok,
      qty: qty,
      inboundQty: null,
      batch: '',
      exp: exp,
      ket: ket,
      by: skName,
      n: 1,
      ancanthoDone: false,
      ancanthoBy: '',
      ancanthoKet: '',
      ancanthoAt: ''
    }, { actor: skName });
    dNow.masuk.push(createdRow);

    var expAlertHit = false;
    if (exp) {
      syncMasukBatchQty(dNow, createdRow);
      expAlertHit = classifyExpiry(exp, dNow.expMonths || 7).isAlert;
    }
    recordAuditEvent(dNow, {
      module: 'BARANG_MASUK',
      action: 'CREATE',
      entityId: createdRow.id,
      entityLabel: (createdRow.sku || '') + ' · ' + (createdRow.nama || ''),
      actor: skName,
      summary: 'Input Barang Masuk ' + createdRow.nama + ' (' + createdRow.lok + ', +' + createdRow.qty + ')',
      after: createdRow
    });

    writeWarehouseData(appState.W.cur, dNow);
    if (expAlertHit) {
      playBeep(false);
      showToast('Tersimpan (+' + fmtNum(qty) + ' PCS, ' + (createdRow.tx_at || formatWibDateTime()) + ' WIB) — PERHATIAN: Expire < ' + (dNow.expMonths || 7) + ' bulan!', 'warn');
    } else {
      playBeep(true);
      showToast('Barang masuk dicatat oleh ' + skName + ' (+' + fmtNum(qty) + ' PCS · ' + (createdRow.tx_at || formatWibDateTime()) + ' WIB)', 'ok');
    }
    renderApp();
    setTimeout(function () {
      var nextBc = byId('in-bc');
      if (nextBc) nextBc.focus();
    }, 20);
  });

  root.querySelectorAll('form[data-assign-lokasi]').forEach(function (form) {
    form.addEventListener('submit', function (event) {
      event.preventDefault();
      var lokasi = normLoc(form.elements.lokasi.value);
      if (!lokasi) { showToast('Isi lokasi dulu', 'warn'); return; }
      var current = curData();
      var row = filterActiveRecords(current.masuk).find(function (item) {
        return item.id === form.dataset.assignLokasi;
      });
      if (!row || normLoc(row.lok)) {
        showToast('Data sudah berubah. Cek kembali baris ini.', 'warn');
        renderApp();
        return;
      }
      var before = Object.assign({}, row);
      row.lok = lokasi;
      stampUpdateMetadata(row, before);
      syncMasukBatchQty(current, row);
      recordAuditEvent(current, {
        module: 'BARANG_MASUK', action: 'UPDATE', entityId: row.id,
        entityLabel: row.sku, summary: 'Isi lokasi barang masuk: ' + lokasi,
        before: before, after: row
      });
      writeWarehouseData(appState.W.cur, current);
      showToast('Lokasi tersimpan: ' + lokasi, 'ok');
      renderApp();
    });
  });

  root.querySelectorAll('[data-detail-masuk]').forEach(function (b) {
    b.addEventListener('click', function () {
      var id = b.getAttribute('data-detail-masuk');
      var row = allMasuk.find(function (x) { return x.id === id; });
      if (row) openTransactionDetailModal(row, { moduleLabel: 'BARANG MASUK' });
    });
  });

  root.querySelectorAll('[data-edit-masuk]').forEach(function (b) {
    b.addEventListener('click', function () {
      appState.masukEditId = b.getAttribute('data-edit-masuk');
      renderApp();
      window.scrollTo({ top: 0, behavior: 'smooth' });
      setTimeout(function () {
        var qEl = byId('in-qty');
        if (qEl) { qEl.focus(); qEl.select(); }
      }, 30);
    });
  });

  root.querySelectorAll('[data-del-masuk]').forEach(function (b) {
    b.addEventListener('click', function () {
      var id = b.getAttribute('data-del-masuk');
      if (appState.masukEditId === id) appState.masukEditId = '';
      removeTxSafely('masuk', id);
    });
  });

  var bulkMasukBtn = byId('open-bulk-masuk-btn');
  if (bulkMasukBtn) {
    bulkMasukBtn.addEventListener('click', function () {
      openBulkTxModal('masuk');
    });
  }

  var waBtn = byId('masuk-wa-btn');
  if (waBtn) {
    waBtn.addEventListener('click', function () {
      var dNow = curData();
      openWhatsappSlipModal(
        'Slip Barang Masuk & Inbound — WhatsApp',
        'Ringkasan input Barang Masuk yang siap dikirim ke grup / Admin Ancantho.',
        buildInboundWhatsappSlip(dNow, computeWarehouseAnalysis(dNow))
      );
    });
  }

  var searchIn = byId('search-masuk');
  if (searchIn) {
    var applyMasukSearch = debounceFn(function () {
      var wasFocused = document.activeElement && document.activeElement.id === 'search-masuk';
      renderApp();
      if (wasFocused) {
        var s = byId('search-masuk');
        if (s) { s.focus(); s.setSelectionRange(s.value.length, s.value.length); }
      }
    }, 220);
    searchIn.addEventListener('input', function (e) {
      appState.searchState.masuk = targetEl(e).value;
      applyMasukSearch();
    });
  }

  var masukPeriodEl = byId('masuk-period-filt') as HTMLSelectElement;
  if (masukPeriodEl) {
    masukPeriodEl.addEventListener('change', function () {
      appState.masukPeriod = masukPeriodEl.value || 'all';
      renderApp();
    });
  }
  var masukStatusEl = byId('masuk-status-filt') as HTMLSelectElement;
  if (masukStatusEl) {
    masukStatusEl.addEventListener('change', function () {
      appState.masukStatus = masukStatusEl.value || 'all';
      renderApp();
    });
  }
  var masukFromEl = byId('masuk-from') as HTMLInputElement;
  if (masukFromEl) {
    masukFromEl.addEventListener('change', function () {
      appState.masukFrom = masukFromEl.value || '';
      renderApp();
    });
  }
  var masukToEl = byId('masuk-to') as HTMLInputElement;
  if (masukToEl) {
    masukToEl.addEventListener('change', function () {
      appState.masukTo = masukToEl.value || '';
      renderApp();
    });
  }

  var masukExportBtn = byId('masuk-export-xlsx-btn');
  if (masukExportBtn) {
    masukExportBtn.addEventListener('click', function () {
      exportFilteredInboundExcel(
        getWhMeta(appState.W.cur).nama,
        rowsSk,
        {
          label: masukPeriodLabel,
          slug: getPeriodFileSlug(appState.masukPeriod, appState.masukFrom, appState.masukTo)
        }
      );
    });
  }

  var copyBtn = byId('copy-masuk-btn');
  if (copyBtn) {
    copyBtn.addEventListener('click', function () {
      openCopyTSV(
        'Salin Barang Masuk',
        ['Waktu (WIB)', 'Dibuat Oleh', 'Tanggal', 'Barcode', 'SKU', 'Nama Barang', 'Lokasi', 'Expiry Date', 'Qty', 'Terakhir Diubah (WIB)', 'Keterangan'],
        rowsSk.map(function (r) {
          return [getRecordTxTimestamp(r), getRecordCreator(r), r.tgl, r.barcode, r.sku, r.nama, r.lok, r.exp, r.qty, getRecordUpdatedTimestamp(r), r.ket || ''];
        })
      );
    });
  }
}


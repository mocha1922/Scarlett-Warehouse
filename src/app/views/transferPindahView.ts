import { filterActiveRecords, formatWibDateTime, getRecordCreator, getRecordTxTimestamp, getRecordUpdatedTimestamp, isRecordDeleted, recordAuditEvent, stampCreateMetadata, stampUpdateMetadata } from '../core/auditTimestamp.ts';
import { buildFefoLocationSuggestions, computeStockForMode, findMasterByBarcode, findMasterBySku } from '../core/stockEngine.ts';
import { curData, writeWarehouseData } from '../core/warehouseRegistry.ts';
import { openCameraScanner, playBeep } from '../services/scannerService.ts';
import { buildPindahWhatsappSlip, openWhatsappSlipModal, removeTxSafely } from '../services/transactionService.ts';
import { appState, renderApp } from '../state/store.ts';
import { confirmActionModal, iconSvg, mountInlineContainer, openCopyTSV, openTransactionDetailModal, pageHeaderHtml, showToast } from '../ui/feedback.ts';
import { esc, fmtNum, normBarcode, normLoc, normSku, parseDate, parseExpDate, parseQty, stockKey, todayISO, uid } from '../utils/format.ts';
import { byId, debounceFn, targetEl } from '../utils/dom.ts';

// === HALAMAN PERPINDAHAN BARANG ANTAR LOKASI (TRANSFER LOKASI) ===
export function getMovementExpiryOptions(d, item) {
  var balances = new Map();
  var batchExpiries = new Set();

  function matches(row, loc) {
    return stockKey(loc, row.sku, row.barcode) === item.key;
  }

  function add(exp, qty) {
    balances.set(exp, (balances.get(exp) || 0) + qty);
  }

  function affectsStock(row) {
    return row.tgl && (!d.cutoff || row.tgl >= d.cutoff) && (d.mode !== 'all' || row.n === 1);
  }

  // Barang Masuk can also create a Monitor Expire record for the same stock.
  filterActiveRecords(d.batches).forEach(function (row) {
    if (!matches(row, row.lok)) return;
    var exp = parseExpDate(row.exp);
    if (!exp) return;
    batchExpiries.add(exp);
    if (row.status !== 'HABIS' && row.qty > 0) add(exp, Number(row.qty));
  });
  filterActiveRecords(d.masuk).forEach(function (row) {
    if (!matches(row, row.lok) || !(row.qty > 0)) return;
    var exp = parseExpDate(row.exp);
    if (exp && !batchExpiries.has(exp)) add(exp, Number(row.qty));
  });
  filterActiveRecords(d.pindah).forEach(function (row) {
    if (!affectsStock(row)) return;
    var from = matches(row, row.dari);
    var to = matches(row, row.ke);
    if (from === to) return;
    var exp = parseExpDate(row.exp);
    if (exp) add(exp, Math.abs(Number(row.qty || 0)) * (to ? 1 : -1));
  });
  filterActiveRecords(d.keluar).forEach(function (row) {
    if (!affectsStock(row) || !matches(row, row.lok)) return;
    var exp = parseExpDate(row.exp);
    if (exp) add(exp, -Math.abs(Number(row.qty || 0)));
  });

  var dated = Array.from(balances).filter(function (entry) { return entry[1] > 0; });
  dated.sort(function (a, b) { return a[0].localeCompare(b[0]); });
  var datedQty = dated.reduce(function (total, entry) { return total + entry[1]; }, 0);
  var options = dated.map(function (entry) {
    return { exp: entry[0], qty: Math.min(entry[1], item.qty) };
  });
  if (datedQty < item.qty) options.push({ exp: '', qty: item.qty - datedQty });
  return options;
}

// Validate the net effect of replacing existing movements, including stock already consumed at the destination.
function movementEditIssue(current, targets, changes) {
  const effects = new Map<string,{label:string,total:number,lots:Map<string,number>}>();
  function apply(row, sign) {
    if (!row.tgl || (current.cutoff && row.tgl < current.cutoff) || (current.mode === 'all' && row.n !== 1)) return;
    for (const loc of [row.dari,row.ke]) {
      const key = stockKey(loc,row.sku,row.barcode);
      const delta = sign * (loc === row.dari ? -1 : 1) * Math.abs(Number(row.qty));
      const exp = parseExpDate(row.exp) || '';
      const effect = effects.get(key) || {label:loc + ' · ' + row.sku,total:0,lots:new Map<string,number>()};
      effect.total += delta;
      effect.lots.set(exp,(effect.lots.get(exp) || 0) + delta);
      effects.set(key,effect);
    }
  }
  changes.forEach((next,id) => { apply(targets.get(id),-1); apply(next,1); });
  const stock = computeStockForMode(current);
  for (const [key,effect] of effects) {
    const item = stock[key];
    const message = effect.label + ' • Stok tidak cukup untuk koreksi';
    if (effect.total < 0 && (!item || item.qty + effect.total < 0)) return message;
    for (const [exp,delta] of effect.lots) {
      if (delta >= 0) continue;
      const lot = item && getMovementExpiryOptions(current,item).find(option => option.exp === exp);
      if (!lot || lot.qty + delta < 0) return message + ' (' + (exp || 'tanpa EXP') + ').';
    }
  }
  return '';
}

export function renderPindah(root, d, an) {
  const account = String(appState.W.user || '').trim();
  const defaultPic = account.includes('@') ? '' : account;
  const picOf = r => String(r.by || '').trim() || getRecordCreator(r);
  var activeMaster = filterActiveRecords(d.master);
  var srcLocs = Array.from(new Set(an.rows.filter(function (r) { return r.qty > 0; }).map(function (r) { return r.lok; }))).sort();
  var masterLocs = new Set((d.lokasi || []).map(normLoc).filter(Boolean));
  var bcOpts = activeMaster.map(function (m) { return '<option value="' + esc(m.barcode) + '">' + esc(m.sku + ' — ' + m.nama) + '</option>'; }).join('');

  var html = pageHeaderHtml(
    'Perpindahan Barang',
    'Scan kode lokasi asal dan tujuan, atau ketik dan pilih dari daftar. Scan barcode produk untuk melihat saran FEFO.',
    '<button type="button" class="btn btn-wa btn-sm" id="pindah-wa-btn">' + iconSvg('whatsapp') + '<span>Slip Pindah WA</span></button>'
  );

  html += '<div class="card"><div class="card-header"><h2 class="card-title">Form Pindah Barang / Rak</h2></div>' +
    '<form id="form-pindah" class="form-grid">' +
    '<div class="field span-2"><label for="mv-bc">Scan Barcode / SKU (Opsional — Rekomendasi FEFO)</label>' +
    '<div class="scan-row"><input id="mv-bc" type="text" class="input mono" list="dl-mv-bc" placeholder="Scan / ketik barcode atau SKU produk…" autocapitalize="characters" enterkeyhint="next" autocomplete="off" />' +
    '<button type="button" class="btn" id="mv-cam-btn">Kamera</button></div>' +
    '<div id="mv-prod-preview" class="muted" style="font-size:12px;margin-top:4px"></div>' +
    '<div id="mv-fefo-chips" class="fefo-chip-row"></div></div>' +
    '<div class="field"><label for="mv-pic">Nama Petugas</label><input id="mv-pic" class="input" maxlength="80" required placeholder="Nama petugas pindah" value="' + esc(defaultPic) + '" /></div>' +
    '<div class="field"><label for="mv-tgl">Tanggal</label><input id="mv-tgl" type="date" class="input" value="' + todayISO() + '" required /></div>' +
    '<div class="field"><label for="mv-wib-time">Waktu Input Otomatis (WIB)</label><input id="mv-wib-time" type="text" class="input mono ts-live-input" readonly data-live-wib-clock="input" value="' + esc(formatWibDateTime() + ' WIB') + '" /></div>' +
    '<div class="field"><label for="mv-dari">Lokasi Asal</label><div class="scan-row">' +
    '<input id="mv-dari" class="input mono" type="text" list="dl-mv-dari" placeholder="Scan atau ketik lokasi asal" autocomplete="off" enterkeyhint="next" required />' +
    '<button type="button" class="btn" id="mv-dari-camera" aria-label="Scan lokasi asal dengan kamera">Kamera</button></div></div>' +
    '<div class="field"><label for="mv-prod">Produk di Lokasi Asal</label><select id="mv-prod" class="input" disabled><option value="">Isi lokasi asal dulu</option></select></div>' +
    '<div class="field"><label for="mv-exp">Expiry Date</label><select id="mv-exp" class="input" disabled><option value="">Pilih produk dulu</option></select></div>' +
    '<div class="field"><label for="mv-ke">Lokasi Tujuan</label><div class="scan-row">' +
    '<input id="mv-ke" class="input mono" type="text" list="dl-mv-ke" placeholder="Scan atau ketik lokasi tujuan" autocomplete="off" enterkeyhint="next" required />' +
    '<button type="button" class="btn" id="mv-ke-camera" aria-label="Scan lokasi tujuan dengan kamera">Kamera</button></div></div>' +
    '<div class="field"><label for="mv-qty">Qty (PCS)</label>' +
    '<div class="scan-row"><input id="mv-qty" type="text" inputmode="decimal" class="input num" placeholder="0" /><button type="button" class="btn btn-sm" id="mv-all-btn" disabled>Semua</button></div>' +
    '<div id="mv-avail-hint" class="muted" style="font-size:12px;margin-top:4px"></div></div>' +
    '<div class="field"><button type="submit" class="btn btn-primary">Simpan Pindah</button></div>' +
    '</form>' +
    '<datalist id="dl-mv-bc">' + bcOpts + '</datalist>' +
    '<datalist id="dl-mv-dari">' + srcLocs.map(function (location) {
      return '<option value="' + esc(location) + '"></option>';
    }).join('') + '</datalist>' +
    '<datalist id="dl-mv-ke">' + Array.from(masterLocs).sort().map(function (location) {
      return '<option value="' + esc(location) + '"></option>';
    }).join('') + '</datalist>' +
    '</div>';

  var q = appState.searchState.pindah.trim().toUpperCase();
  var rows = filterActiveRecords(d.pindah).slice().reverse().filter(function (r) {
    if (!q) return true;
    return [r.tgl, r.dari, r.ke, r.barcode, r.sku, r.nama, r.exp, r.by, getRecordTxTimestamp(r), getRecordUpdatedTimestamp(r), getRecordCreator(r)].join(' ').toUpperCase().indexOf(q) >= 0;
  });
  var shown = rows.slice(0, 100);

  html += '<div class="card"><div class="card-header"><h2 class="card-title">Riwayat Perpindahan Barang</h2><span class="muted" style="font-size:12px">' + shown.length + ' dari ' + rows.length + ' baris</span></div>' +
    '<div class="toolbar">' +
    '<div class="search-wrap"><input id="search-pindah" type="search" class="input" placeholder="Cari lokasi, SKU, nama…" value="' + esc(appState.searchState.pindah) + '" /><span class="search-kbd">/</span></div>' +
    '<button type="button" class="btn btn-primary" id="mv-bulk" disabled>Bulk Edit (0)</button>' +
    '<button type="button" class="btn" id="copy-pindah-btn">Salin ke Sheets</button>' +
    '</div>' +
    '<div class="table-wrap"><table><thead><tr><th><input type="checkbox" id="mv-select-all" aria-label="Pilih semua baris yang tampil" title="Pilih semua baris yang tampil"></th><th>Waktu (WIB)</th><th>Nama Petugas</th><th>Dari</th><th>Ke</th><th>Barcode</th><th>SKU</th><th>Nama Produk</th><th>Expiry Date</th><th class="right">Qty</th><th>Diubah (WIB)</th><th class="right">Aksi</th></tr></thead><tbody>';

  if (shown.length === 0) {
    html += '<tr><td colspan="12" class="muted" style="text-align:center;padding:24px">Belum ada perpindahan barang tercatat.</td></tr>';
  } else {
    shown.forEach(function (r) {
      html += '<tr>' +
        '<td><input type="checkbox" data-mv-select aria-label="Pilih ' + esc(r.sku + ' ' + r.dari + ' ke ' + r.ke + ' ' + getRecordTxTimestamp(r)) + '"></td>' +
        '<td class="mono ts-cell">' + esc(getRecordTxTimestamp(r)) + '</td>' +
        '<td>' + esc(picOf(r)) + '</td>' +
        '<td><span class="masuk-loc-pill">' + esc(r.dari) + '</span></td>' +
        '<td><span class="masuk-loc-pill">' + esc(r.ke) + '</span></td>' +
        '<td class="mono">' + esc(r.barcode || '-') + '</td>' +
        '<td class="mono">' + esc(r.sku) + '</td>' +
        '<td>' + esc(r.nama || '-') + '</td>' +
        '<td class="num">' + esc(r.exp || '-') + '</td>' +
        '<td class="right num">' + fmtNum(r.qty) + '</td>' +
        '<td class="mono ts-cell">' + esc(getRecordUpdatedTimestamp(r)) + '</td>' +
        '<td class="right" style="white-space:nowrap">' +
        '<button type="button" class="btn btn-sm" data-edit-pic="' + esc(r.id) + '">Edit</button> ' +
        '<button type="button" class="btn btn-sm" data-detail-pindah="' + esc(r.id) + '">Detail</button> ' +
        '<button type="button" class="btn btn-sm" data-wa-pindah="' + esc(r.id) + '">WA</button> ' +
        '<button type="button" class="btn btn-sm btn-danger" data-del-pindah="' + esc(r.id) + '">Hapus</button></td>' +
        '</tr>';
    });
  }
  html += '</tbody></table></div></div>';

  root.innerHTML = html;

  var bcEl = byId('mv-bc');
  var prevEl = byId('mv-prod-preview');
  var fefoChipsEl = byId('mv-fefo-chips');
  var dariEl = byId('mv-dari');
  var prodEl = byId('mv-prod');
  var expEl = byId('mv-exp');
  var keEl = byId('mv-ke');
  var qtyEl = byId('mv-qty');
  var allBtn = byId('mv-all-btn');
  var availHint = byId('mv-avail-hint');
  var prodMap = Object.create(null);
  var expiryOptions = [];

  function updateQtyHint() {
    var selected = expiryOptions[expEl.selectedIndex];
    allBtn.disabled = !selected;
    availHint.textContent = selected ? 'Tersedia untuk pilihan ini: ' + fmtNum(selected.qty) + ' PCS' : '';
  }

  function updateSelectedAvail() {
    var it = prodMap[prodEl.value];
    expiryOptions = it ? getMovementExpiryOptions(d, it) : [];
    expEl.innerHTML = expiryOptions.length ? expiryOptions.map(function (option) {
      return '<option value="' + esc(option.exp) + '">' + esc(option.exp || 'Belum tercatat') +
        ' (' + fmtNum(option.qty) + ' PCS)</option>';
    }).join('') : '<option value="">Pilih produk dulu</option>';
    expEl.disabled = expiryOptions.length < 2;
    updateQtyHint();
  }

  function populateDariProducts(preferSku, preferBarcode) {
    var l = normLoc(dariEl.value);
    prodMap = Object.create(null);
    if (!l) {
      prodEl.innerHTML = '<option value="">Isi lokasi asal dulu</option>';
      prodEl.disabled = true;
      updateSelectedAvail();
      return;
    }
    var items = an.rows.filter(function (r) { return r.lok === l && r.qty > 0; });
    if (items.length === 0) {
      prodEl.innerHTML = '<option value="">Tidak ada stok di lokasi ini</option>';
      prodEl.disabled = true;
    } else {
      var opts = items.length === 1 ? '' : '<option value="">— PILIH PRODUK —</option>';
      var matchKey = '';
      items.forEach(function (it) {
        prodMap[it.key] = it;
        if (!matchKey && ((preferBarcode && normBarcode(it.barcode) === preferBarcode) || (preferSku && normSku(it.sku) === preferSku))) {
          matchKey = it.key;
        }
        opts += '<option value="' + esc(it.key) + '">' + esc((it.nama || it.sku) + ' · ' + it.sku + ' (Stok: ' + fmtNum(it.qty) + ')') + '</option>';
      });
      prodEl.innerHTML = opts;
      prodEl.disabled = false;
      if (matchKey) prodEl.value = matchKey;
    }
    updateSelectedAvail();
  }

  function lookupPindahBarcode(autoSelectTop) {
    var b = normBarcode(bcEl.value);
    if (!b) {
      prevEl.innerHTML = '';
      fefoChipsEl.innerHTML = '';
      return;
    }
    var mf = findMasterByBarcode(activeMaster, b) || findMasterBySku(activeMaster, b);
    var stkHit = !mf ? an.rows.find(function (r) { return r.qty > 0 && (normBarcode(r.barcode) === b || normSku(r.sku) === normSku(b)); }) : null;
    var skuTarget = mf ? normSku(mf.sku) : (stkHit ? normSku(stkHit.sku) : normSku(b));
    var bcTarget = mf ? normBarcode(mf.barcode || b) : (stkHit ? normBarcode(stkHit.barcode || b) : b);
    var namaTarget = (mf && mf.nama) || (stkHit && stkHit.nama) || '';

    var suggestions = buildFefoLocationSuggestions(skuTarget, bcTarget, d, an);
    prevEl.innerHTML = (namaTarget ? ('Produk: <strong>' + esc(namaTarget) + '</strong> · ') : '') + 'SKU <span class="mono">' + esc(skuTarget) + '</span>' +
      (suggestions.length === 0 ? ' · <span style="color:var(--warn-text)">Tidak ada stok positif di rak</span>' : '');

    fefoChipsEl.innerHTML = suggestions.slice(0, 6).map(function (m, idx) {
      var expTxt = m.exp ? (' · Exp ' + m.exp) : '';
      return '<button type="button" class="fefo-chip' + (idx === 0 ? ' top' : '') + '" data-mv-src="' + esc(m.lok) + '" data-mv-sku="' + esc(skuTarget) + '" data-mv-bc="' + esc(bcTarget) + '">' +
        (idx === 0 ? 'FEFO #1 · ' : '') + esc(m.lok) + esc(expTxt) + ' (' + fmtNum(m.qty) + ' PCS)</button>';
    }).join('');

    fefoChipsEl.querySelectorAll('[data-mv-src]').forEach(function (chip) {
      chip.addEventListener('click', function () {
        dariEl.value = chip.getAttribute('data-mv-src');
        populateDariProducts(chip.getAttribute('data-mv-sku'), chip.getAttribute('data-mv-bc'));
        if (keEl.value) qtyEl.focus();
        else keEl.focus();
      });
    });

    if (autoSelectTop && suggestions.length > 0) {
      playBeep(true);
      dariEl.value = suggestions[0].lok;
      populateDariProducts(skuTarget, bcTarget);
      if (keEl.value) qtyEl.focus();
      else keEl.focus();
    } else if (autoSelectTop) {
      playBeep(false);
    }
  }

  bcEl.addEventListener('input', function () { lookupPindahBarcode(false); });
  bcEl.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') {
      e.preventDefault();
      lookupPindahBarcode(true);
    }
  });

  byId('mv-cam-btn').addEventListener('click', function () {
    openCameraScanner(function (code) {
      bcEl.value = code;
      lookupPindahBarcode(true);
    });
  });

  function confirmOrigin() {
    dariEl.value = normLoc(dariEl.value);
    populateDariProducts('', '');
    if (prodEl.disabled) {
      showToast('Lokasi asal tidak ditemukan atau tidak punya stok positif', 'warn');
      dariEl.focus();
    } else if (prodEl.value) {
      keEl.focus();
    } else {
      prodEl.focus();
    }
  }

  function confirmDestination() {
    keEl.value = normLoc(keEl.value);
    if (!masterLocs.has(keEl.value)) {
      showToast('Lokasi tujuan harus ada di Master Lokasi', 'warn');
      keEl.focus();
    } else if (keEl.value === normLoc(dariEl.value)) {
      showToast('Lokasi tujuan tidak boleh sama dengan lokasi asal', 'warn');
      keEl.focus();
    } else {
      qtyEl.focus();
    }
  }

  [
    { input: dariEl, camera: 'mv-dari-camera', confirm: confirmOrigin },
    { input: keEl, camera: 'mv-ke-camera', confirm: confirmDestination }
  ].forEach(function (location) {
    location.input.addEventListener('keydown', function (event) {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      location.confirm();
    });
    byId(location.camera).addEventListener('click', function () {
      openCameraScanner(function (code) {
        if (!location.input.isConnected) return;
        location.input.value = code;
        location.confirm();
      }, normLoc);
    });
  });

  dariEl.addEventListener('input', function () {
    populateDariProducts('', '');
  });
  prodEl.addEventListener('change', updateSelectedAvail);
  expEl.addEventListener('change', updateQtyHint);

  allBtn.addEventListener('click', function () {
    var selected = expiryOptions[expEl.selectedIndex];
    if (selected) {
      qtyEl.value = String(selected.qty);
      qtyEl.focus();
    }
  });

  byId('form-pindah').addEventListener('submit', function (e) {
    e.preventDefault();
    var tgl = parseDate(byId('mv-tgl').value);
    var dari = normLoc(dariEl.value);
    var ke = normLoc(keEl.value);
    var item = prodMap[prodEl.value];
    var qty = parseQty(qtyEl.value);

    if (!tgl) { playBeep(false); showToast('Tanggal wajib diisi', 'warn'); return; }
    if (!dari || !item) { playBeep(false); showToast('Pilih lokasi asal dan produk', 'warn'); return; }
    if (!ke || !masterLocs.has(ke)) { playBeep(false); showToast('Lokasi tujuan harus ada di Master Lokasi', 'err'); return; }
    if (ke === dari) { playBeep(false); showToast('Lokasi tujuan tidak boleh sama dengan lokasi asal', 'warn'); return; }

    var dNow = curData();
    var activeItem = computeStockForMode(dNow)[stockKey(dari, item.sku, item.barcode)];
    var selected = activeItem && activeItem.qty > 0 && getMovementExpiryOptions(dNow, activeItem).find(function (option) {
      return option.exp === expEl.value;
    });
    if (!selected || !(qty > 0) || qty > selected.qty) {
      playBeep(false);
      showToast(selected ? 'Qty harus lebih dari 0 dan maksimal ' + fmtNum(selected.qty) + ' PCS untuk pilihan expiry ini' : 'Stok atau expiry di lokasi asal berubah. Pilih ulang produk.', 'warn');
      return;
    }
    const pic = byId('mv-pic').value.trim();
    if (!pic || pic.length > 80) return showToast('Isi nama petugas (maksimal 80 karakter).', 'warn');
    var newPindah = stampCreateMetadata({
      id: uid(),
      tgl: tgl,
      dari: dari,
      ke: ke,
      barcode: item.barcode,
      sku: item.sku,
      nama: item.nama,
      exp: selected.exp,
      qty: qty,
      by: pic,
      created_by: account,
      n: 1
    });
    dNow.pindah.push(newPindah);
    recordAuditEvent(dNow, {
      module: 'PINDAH_LOKASI',
      action: 'CREATE',
      entityId: newPindah.id,
      entityLabel: (newPindah.sku || '') + ' · ' + dari + ' → ' + ke,
      summary: 'Pindah Lokasi ' + (newPindah.nama || newPindah.sku) + ': ' + dari + ' → ' + ke + ' (' + qty + ' PCS)',
      after: newPindah
    });
    writeWarehouseData(appState.W.cur, dNow);
    playBeep(true);
    showToast('Perpindahan barang dicatat (' + dari + ' → ' + ke + ' · ' + (newPindah.tx_at || formatWibDateTime()) + ' WIB)', 'ok');
    renderApp();
  });

  byId('pindah-wa-btn').addEventListener('click', function () {
    openWhatsappSlipModal(
      'Laporan Perpindahan Barang — WhatsApp',
      'Ringkasan perpindahan rak hari ini siap dikirim ke WhatsApp.',
      buildPindahWhatsappSlip(curData(), null)
    );
  });

  root.querySelectorAll('[data-detail-pindah]').forEach(function (b) {
    b.addEventListener('click', function () {
      var id = b.getAttribute('data-detail-pindah');
      var target = rows.find(function (x) { return x.id === id; });
      if (target) openTransactionDetailModal(target, { moduleLabel: 'PERPINDAHAN LOKASI', extraFields: [{ label: 'Nama Petugas', value: picOf(target) }] });
    });
  });

  root.querySelectorAll('[data-wa-pindah]').forEach(function (b) {
    b.addEventListener('click', function () {
      var id = b.getAttribute('data-wa-pindah');
      var dNow = curData();
      var target = (dNow.pindah || []).find(function (x) { return x.id === id && !isRecordDeleted(x); });
      if (!target) return;
      openWhatsappSlipModal(
        'Slip Perpindahan Barang — WhatsApp',
        'Detail perpindahan barang siap disalin atau dikirim via WhatsApp.',
        buildPindahWhatsappSlip(dNow, target)
      );
    });
  });

  var searchPindahEl = byId('search-pindah');
  if (searchPindahEl) {
    var applyPindahSearch = debounceFn(function () {
      var wasFocused = document.activeElement && document.activeElement.id === 'search-pindah';
      renderApp();
      if (wasFocused) {
        var s = byId('search-pindah');
        if (s) { s.focus(); s.setSelectionRange(s.value.length, s.value.length); }
      }
    }, 220);
    searchPindahEl.addEventListener('input', function (e) {
      appState.searchState.pindah = targetEl(e).value;
      applyPindahSearch();
    });
  }

  byId('copy-pindah-btn').addEventListener('click', function () {
    openCopyTSV('Salin Perpindahan Barang', ['Waktu (WIB)', 'Dibuat Oleh', 'Nama Petugas', 'Tanggal', 'Dari', 'Ke', 'Barcode', 'SKU', 'Nama Produk', 'Expiry Date', 'Qty', 'Terakhir Diubah (WIB)'], rows.map(function (r) {
      return [getRecordTxTimestamp(r), getRecordCreator(r), picOf(r), r.tgl, r.dari, r.ke, r.barcode, r.sku, r.nama, r.exp, r.qty, getRecordUpdatedTimestamp(r)];
    }));
  });

  const warehouse = appState.W.cur;
  const snapshots: Array<{id:string, original:any}> = shown.map(row => ({ id: row.id, original: {...row} }));
  const boxes = Array.from(root.querySelectorAll('[data-mv-select]')) as HTMLInputElement[];
  const all = byId('mv-select-all');
  const bulk = byId('mv-bulk');
  function updateSelection() {
    const count = boxes.filter(box => box.checked).length;
    bulk.disabled = count === 0;
    bulk.textContent = 'Bulk Edit (' + count + ')';
    all.checked = count > 0 && count === boxes.length;
    all.indeterminate = count > 0 && count < boxes.length;
  }
  all.disabled = !boxes.length;
  all.addEventListener('change', () => {
    boxes.forEach(box => { box.checked = all.checked; });
    updateSelection();
  });
  boxes.forEach(box => box.addEventListener('change', updateSelection));

  function editMoves(selected: typeof snapshots, anchorEl?: HTMLElement | null) {
    if (!selected.length) return;
    const mounted = mountInlineContainer({
      anchor: (anchorEl?.closest('.card') as HTMLElement | null) || (bulk?.closest?.('.card') as HTMLElement | null) || root,
      fallbackContainer: root,
      groupScope: root,
      panelKey: 'pindah-inline-edit',
      mode: 'block',
      toggleIfOpen: false,
    });
    if (!mounted) return;
    const dialog = mounted.panel;
    const closePanel = mounted.close;
    const fields = [
      ['by','Nama Petugas','text','maxlength="80"'],
      ['tgl','Tanggal','date',''],
      ['dari','Lokasi Asal','text','list="dl-mv-ke"'],
      ['ke','Lokasi Tujuan','text','list="dl-mv-ke"'],
      ['barcode','Barcode / SKU','text','list="dl-mv-bc"'],
      ['exp','EXP','date',''],
      ['qty','Qty (PCS)','number','min="1" step="1"']
    ];
    dialog.innerHTML =
      '<div class="app-inline-head">' +
      '<div><h3 class="app-inline-title">Edit Perpindahan Barang (' + selected.length + ')</h3>' +
      '<p class="app-inline-sub">Ubah langsung di tiap baris. Kosongkan EXP hanya untuk stok tanpa tanggal kedaluwarsa.</p></div>' +
      '<button type="button" class="btn btn-sm" id="mv-close-top">Tutup</button></div>' +
      '<form>' +
      (selected.length > 1 ? '<div class="toolbar"><select class="input" aria-label="Kolom massal">' +
        fields.map(([key,label]) => '<option value="' + key + '">' + label + '</option>').join('') +
        '</select><span id="mv-common"></span><button type="button" class="btn" id="mv-apply">Terapkan ke semua baris</button></div>' : '') +
      '<div class="table-wrap" style="max-height:360px"><table><thead><tr><th>Transaksi awal</th>' +
      fields.map(([,label]) => '<th>' + label + '</th>').join('') + '</tr></thead><tbody>' +
      selected.map(({original:r}, i) => '<tr><td style="min-width:180px">' + esc((i+1) + '. ' + (r.nama || r.sku)) +
        '<br>' + esc(r.dari + ' → ' + r.ke + ' · ' + fmtNum(r.qty) + ' PCS') + '</td>' +
        fields.map(([key,label,type,attrs]) => {
          const value = key === 'by' ? picOf(r) : key === 'barcode' ? r.barcode || r.sku : key === 'exp' ? parseExpDate(r.exp) : r[key];
          return '<td><input class="input" style="min-width:' + (key === 'qty' ? 90 : 148) + 'px" aria-label="' + label + ' baris ' + (i+1) + '" name="' + key + '" type="' + type + '" ' + attrs + (key === 'exp' ? '' : ' required') + ' value="' + esc(String(value ?? '')) + '"></td>';
        }).join('') + '</tr>').join('') +
      '</tbody></table></div><p class="app-inline-err" role="alert"></p><div class="app-inline-actions"><button type="button" class="btn" id="mv-cancel">Batal</button><button class="btn btn-primary" type="submit">Simpan Perubahan</button></div></form>';
    dialog.querySelector<HTMLButtonElement>('#mv-cancel')!.onclick = () => closePanel();
    dialog.querySelector<HTMLButtonElement>('#mv-close-top')!.onclick = () => closePanel();
    const lines = Array.from(dialog.querySelectorAll('tbody tr'));
    const error = (message:string) => { dialog.querySelector('[role=alert]')!.textContent = message; };
    const selector = dialog.querySelector('select');
    if (selector) {
      const common = dialog.querySelector('#mv-common')!;
      const reset = () => {
        const input = lines[0].querySelectorAll('input')[selector.selectedIndex].cloneNode() as HTMLInputElement;
        input.removeAttribute('name');
        input.required = false;
        input.value = '';
        input.setAttribute('aria-label','Nilai untuk semua baris');
        common.replaceChildren(input);
      };
      reset();
      selector.onchange = reset;
      dialog.querySelector<HTMLButtonElement>('#mv-apply')!.onclick = () => {
        const input = common.querySelector('input')!;
        if (!input.value.trim() || !input.reportValidity()) return error('Isi nilai yang akan diterapkan.');
        lines.forEach(line => { line.querySelectorAll('input')[selector.selectedIndex].value = input.value; });
        error('Periksa kembali sebelum menyimpan.');
      };
    }
    dialog.querySelector('form')!.onsubmit = async (event) => {
      event.preventDefault();
      if (warehouse !== appState.W.cur || account !== String(appState.W.user || '').trim()) return error('Gudang atau akun berubah. Buka ulang riwayat.');
      const current = curData();
      const locations = new Set((current.lokasi || []).map(normLoc));
      const master = filterActiveRecords(current.master);
      const targets = new Map<string, any>();
      filterActiveRecords(current.pindah).forEach(r => targets.set(r.id,r));
      const changes = new Map<string,any>();
      for (const [i,line] of lines.entries()) {
        const before = selected[i].original;
        const row = targets.get(before.id);
        const fail = (msg:string) => error('Baris ' + (i+1) + ' • ' + msg);
        if (!row || JSON.stringify(row) !== JSON.stringify(before)) return fail('Data berubah. Buka ulang riwayat.');
        const next = {...row};
        const inputs = line.querySelectorAll('input');
        for (const input of Array.from(inputs)) {
          const value = input.value.trim();
          if (value === input.defaultValue) continue;
          switch (input.name) {
            case 'by':
              if (!value || value.length > 80) return fail('Nama petugas tidak valid.');
              next.by = value; break;
            case 'tgl':
              if (!parseDate(value) || (current.cutoff && value < current.cutoff)) return fail('Periksa tanggal dan cutoff stok.');
              next.tgl = value; break;
            case 'dari': case 'ke':
              if (!locations.has(normLoc(value))) return fail('Lokasi tidak ada di master.');
              next[input.name] = normLoc(value); break;
            case 'barcode': {
              const item = findMasterByBarcode(master,value) || findMasterBySku(master,value);
              if (!item) return fail('Barcode atau SKU tidak ditemukan.');
              Object.assign(next,{barcode:item.barcode,sku:item.sku,nama:item.nama});
              break;
            }
            case 'qty':
              if (!Number.isSafeInteger(Number(value)) || Number(value)<1) return fail('Qty harus bilangan bulat positif.');
              next.qty = Number(value); break;
            case 'exp': next.exp = value; break;
          }
        }
        if (JSON.stringify(next) === JSON.stringify(row)) continue;
        if (normLoc(next.dari) === normLoc(next.ke)) return fail('Lokasi asal dan tujuan sama.');
        changes.set(row.id,next);
      }
      if (!changes.size) return error('Belum ada perubahan.');
      const issue = movementEditIssue(current, targets, changes);
      if (issue) return error(issue);
      const ok = await confirmActionModal({
        title: 'Konfirmasi Koreksi Perpindahan',
        message: 'Simpan koreksi untuk ' + changes.size + ' transaksi perpindahan barang?',
        impact: 'Saldo stok antar-lokasi akan disesuaikan sesuai data koreksi dan tercatat di Audit Log.',
        impactTone: 'warn',
        confirmLabel: 'Simpan Koreksi',
      });
      if (!ok) return;
      const updated = {...current, pindah:current.pindah.map(r => changes.get(r.id) || r), auditLogs:[...(current.auditLogs || [])]};
      changes.forEach((after,id) => {
        const before = targets.get(id);
        stampUpdateMetadata(after,before);
        recordAuditEvent(updated,{module:'PINDAH_LOKASI',action:'UPDATE',entityId:id,
          entityLabel:after.sku + ' · ' + after.dari + ' → ' + after.ke,
          summary:'Koreksi perpindahan ' + after.sku + ' · ' + after.qty + ' PCS · ' + picOf(after),before,after});
      });
      writeWarehouseData(warehouse,updated);
      closePanel();
      renderApp();
      showToast(changes.size + ' perpindahan diperbarui.', 'ok');
    };
    setTimeout(() => dialog.querySelector<HTMLInputElement>('input[name="qty"]')?.focus(), 20);
  }

  bulk.addEventListener('click', () => editMoves(snapshots.filter((_,i) => boxes[i]?.checked), bulk));
  root.querySelectorAll('[data-edit-pic]').forEach(button => {
    button.addEventListener('click', () => editMoves(snapshots.filter(row => row.id === button.getAttribute('data-edit-pic')), button as HTMLElement));
  });

  root.querySelectorAll('[data-del-pindah]').forEach(function (b) {
    b.addEventListener('click', function () {
      removeTxSafely('pindah', b.getAttribute('data-del-pindah'));
    });
  });
}


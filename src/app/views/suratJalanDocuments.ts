import { filterActiveRecords, formatWibDateTime, recordAuditEvent, stampUpdateMetadata } from '../core/auditTimestamp.ts';
import { isMasukAncanthoDone } from '../core/cycleCountEngine.ts';
import { buildSuratJalanRecord, getAllSuppliers, validateSuratJalanHeader } from '../core/suratJalan.ts';
import { curData, writeWarehouseData } from '../core/warehouseRegistry.ts';
import { appState, renderApp } from '../state/store.ts';
import { pageHeaderHtml, showToast } from '../ui/feedback.ts';
import { esc, fmtNum, normSku, todayISO } from '../utils/format.ts';

export function documentNumber(row) {
  return String(row.noDoc || row.po_delivery_number || '').trim().toUpperCase();
}

export function compareDocuments(data) {
  const docs = new Map<string, Map<string, {nama: string; received: number; expected: number}>>();
  for (const [collection, side] of [['masuk', 'received'], ['inboundRegister', 'expected']] as const) {
    for (const row of filterActiveRecords(data[collection])) {
      const doc = documentNumber(row);
      if (!doc) continue;
      const sku = normSku(row.sku || row.barcode);
      if (!docs.has(doc)) docs.set(doc, new Map());
      const items = docs.get(doc)!;
      const item = items.get(sku) || {nama: row.nama || sku, received: 0, expected: 0};
      item[side] += Number(row.qty || 0);
      items.set(sku, item);
    }
  }
  return docs;
}

export function renderDocumentComparison(root, d, legacy) {
  const docs = compareDocuments(d);
  const master = filterActiveRecords(d.master);
  const register = filterActiveRecords(d.inboundRegister);
  const receipts = filterActiveRecords(d.masuk);
  const suppliers = getAllSuppliers(d);
  const field = (name, label, type = 'text', attrs = '') =>
    '<label class="field">' + label + '<input class="input" name="' + name + '" type="' + type + '" required ' + attrs + ' /></label>';
  let html = pageHeaderHtml('Surat Jalan', 'Isi qty dari surat jalan. No. Dokumen menghubungkan surat jalan dengan penerimaan barang di semua rak.', '<button class="btn" id="sj-history">Riwayat &amp; alat lama</button>');
  html += '<div class="card"><h2>Input Surat Jalan</h2><form id="sj-doc-form" class="form-grid">' +
    field('noDoc','No. Dokumen','text','maxlength="128" list="sj-docs"') +
    field('tgl','Tanggal','date','value="' + todayISO() + '"') +
    field('supplier','Supplier','text','list="sj-suppliers"') + field('plate','Plat kendaraan') +
    field('driver','Nama pengemudi') + field('sku','SKU','text','list="sj-products"') +
    field('qty','Qty SKU di surat jalan','number','min="1" step="1"') +
    '<button class="btn btn-primary">Simpan Qty SKU</button></form></div>' +
    '<datalist id="sj-docs">' + [...docs.keys()].map(n => '<option value="'+esc(n)+'">').join('') + '</datalist>' +
    '<datalist id="sj-products">' + master.map(m => '<option value="'+esc(m.sku)+'">'+esc(m.nama)+'</option>').join('') + '</datalist>' +
    '<datalist id="sj-suppliers">' + suppliers.map(n => '<option value="'+esc(n)+'">').join('') + '</datalist>' +
    '<div class="card"><h2>Perbandingan per dokumen</h2>';
  const missing = receipts.filter(r => !documentNumber(r)).length;
  if (missing) html += '<p>'+fmtNum(missing)+' baris Barang Masuk belum punya nomor dokumen.</p>';
  if (!docs.size) html += '<p>Belum ada dokumen.</p>';
  for (const [doc, items] of docs) {
    const rows = [...items.entries()];
    const matched = rows.every(([,v]) => v.expected > 0 && v.expected === v.received);
    const pending = receipts.some(r => documentNumber(r) === doc && !isMasukAncanthoDone(r));
    html += '<details><summary><strong>'+esc(doc)+'</strong> · '+rows.length+' SKU · '+
      (matched ? (pending ? 'Cocok' : 'Done') : rows.every(([,v]) => !v.expected) ? 'Belum ada Surat Jalan' : rows.every(([,v]) => !v.received) ? 'Belum ada Barang Masuk' : 'Selisih')+
      '</summary><div class="table-wrap"><table><thead><tr><th>SKU</th><th>Barang</th><th>Qty SJ</th><th>Qty diterima</th><th>Selisih (terima − SJ)</th></tr></thead><tbody>'+
      rows.map(([sku,v]) => '<tr><td>'+esc(sku)+'</td><td>'+esc(v.nama)+'</td><td>'+fmtNum(v.expected)+'</td><td>'+fmtNum(v.received)+'</td><td>'+fmtNum(v.received-v.expected)+'</td></tr>').join('')+
      '</tbody></table></div>'+(matched && pending ? '<button class="btn btn-primary" data-done="'+esc(doc)+'">Submit Done</button>' : '')+'</details>';
  }
  root.innerHTML = html + '</div>';
  root.querySelector('#sj-history').onclick = legacy;
  const form = root.querySelector('#sj-doc-form');
  const f = form.elements;
  function fillHeader() {
    const row = register.find(r => documentNumber(r) === documentNumber({noDoc:f.noDoc.value}));
    if (row) {
      f.tgl.value = row.tgl; f.supplier.value = row.supplier;
      f.plate.value = row.vehicle_plate_number || ''; f.driver.value = row.driver_name || '';
    }
  }
  f.noDoc.onchange = fillHeader;
  form.onsubmit = event => {
    event.preventDefault();
    const data = curData();
    const doc = documentNumber({noDoc:f.noDoc.value});
    const header = validateSuratJalanHeader({tgl:f.tgl.value, supplier:f.supplier.value, po_delivery_number:doc,
      driver_name:f.driver.value, vehicle_plate_number:f.plate.value});
    if (header.ok === false) { showToast(header.error,'warn'); return; }
    const sku = normSku(f.sku.value);
    const product = filterActiveRecords(data.master).find(m => normSku(m.sku) === sku);
    if (!product) { showToast('Pilih SKU dari Master Barang','warn'); return; }
    const existing = filterActiveRecords(data.inboundRegister).filter(r => documentNumber(r) === doc);
    const sameSku = existing.filter(r => normSku(r.sku) === sku);
    if (sameSku.length > 1) { showToast('SKU ini punya beberapa baris SJ lama. Koreksi lewat Riwayat & alat lama.','warn'); return; }
    if (filterActiveRecords(data.masuk).some(r => documentNumber(r) === doc && isMasukAncanthoDone(r))) {
      showToast('Dokumen sudah memiliki penerimaan Done. Batalkan status Done sebelum koreksi.','warn'); return;
    }
    const qty = Number(f.qty.value);
    if (!(qty > 0 && Number.isSafeInteger(qty))) return;
    const before = sameSku[0] ? {...sameSku[0]} : undefined;
    const line = buildSuratJalanRecord({...header.data,qty},product,sameSku[0]);
    for (const r of existing) {
      const prev = {...r};
      Object.assign(r,header.data,{driver:header.data.driver_name,noPlat:header.data.vehicle_plate_number});
      stampUpdateMetadata(r,prev);
    }
    if (sameSku.length) Object.assign(sameSku[0],line);
    else (data.inboundRegister ||= []).push(line);
    recordAuditEvent(data,{module:'SURAT_JALAN',action:before?'UPDATE':'CREATE',entityId:line.id,entityLabel:doc,before,after:line,summary:'Input Surat Jalan '+doc+' · '+sku});
    writeWarehouseData(appState.W.cur,data);
    renderApp();
    const next = root.querySelector('#sj-doc-form')?.elements;
    if (next) { next.noDoc.value = doc; next.noDoc.dispatchEvent(new Event('change')); next.sku.focus(); }
    showToast('Qty Surat Jalan tersimpan','ok');
  };
  root.querySelectorAll('[data-done]').forEach(button => {
    button.onclick = () => {
      const data = curData();
      const doc = button.dataset.done;
      const items = compareDocuments(data).get(doc);
      if (!items?.size || [...items.values()].some(v => !v.expected || v.received !== v.expected)) {
        showToast('Qty berubah. Periksa kembali perbandingan dokumen.','warn'); renderApp(); return;
      }
      const header = filterActiveRecords(data.inboundRegister).find(r => documentNumber(r) === doc);
      const targets = filterActiveRecords(data.masuk).filter(r => documentNumber(r) === doc && !isMasukAncanthoDone(r));
      if (!header || !targets.length) return;
      const actor = appState.masukAdminName || appState.W.user;
      for (const r of targets) {
        const prev = {...r};
        Object.assign(r,{inboundQty:r.qty,ancanthoDone:true,ancanthoBy:actor,ancanthoAt:formatWibDateTime(),
          supplier:header.supplier,vehicle_plate_number:header.vehicle_plate_number,driver_name:header.driver_name,po_delivery_number:header.po_delivery_number});
        stampUpdateMetadata(r,prev,{actor});
      }
      recordAuditEvent(data,{module:'SURAT_JALAN',action:'SUBMIT_DONE',entityId:doc,entityLabel:doc,actor,summary:'Submit Done dokumen '+doc,after:{ids:targets.map(r=>r.id)}});
      writeWarehouseData(appState.W.cur,data); renderApp(); showToast('Dokumen selesai','ok');
    };
  });
}

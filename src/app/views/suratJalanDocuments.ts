import { filterActiveRecords, formatWibDateTime, recordAuditEvent, stampSoftDeleteMetadata, stampUpdateMetadata } from '../core/auditTimestamp.ts';
import { isMasukAncanthoDone } from '../core/cycleCountEngine.ts';
import { buildSuratJalanRecord, getAllSuppliers, validateSuratJalanHeader } from '../core/suratJalan.ts';
import { curData, writeWarehouseData } from '../core/warehouseRegistry.ts';
import { appState, renderApp } from '../state/store.ts';
import { pageHeaderHtml, showToast } from '../ui/feedback.ts';
import { esc, fmtNum, normSku, parseDate, todayISO } from '../utils/format.ts';

import { datedKey, documentNumber, label, receiptKeyFor } from '../core/documentDates.ts';

export function compareDocuments(data) {
  const receiptKey = receiptKeyFor(filterActiveRecords(data.inboundRegister));
  const docs = new Map<string, Map<string, {nama: string; received: number; expected: number}>>();
  for (const [collection, side] of [['masuk', 'received'], ['inboundRegister', 'expected']] as const) {
    for (const row of filterActiveRecords(data[collection])) {
      const doc = collection === 'masuk' ? receiptKey(row) : datedKey(row);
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

function hasSupplierMismatch(registerRows, receiptRows) {
  const suppliers = [...registerRows, ...receiptRows].map(row =>
    String(row.supplier || '').trim().toUpperCase().replace(/\s+/g, ' ')).filter(Boolean);
  return new Set(suppliers).size > 1;
}

let suratJalanTab = "list";
let documentStatusFilter = "review";
const queueLabels = {
  review: 'Perlu Dicek',
  waiting: 'Menunggu Barang Masuk',
  ready: 'Siap Submit',
  resolved: 'Sudah Done',
  all: 'Semua',
};

export function renderDocumentComparison(root, d, legacy) {
  const docs = compareDocuments(d);
  const master = filterActiveRecords(d.master);
  const register = filterActiveRecords(d.inboundRegister);
  const receiptKey = receiptKeyFor(register);
  const receipts = filterActiveRecords(d.masuk);
  const suppliers = getAllSuppliers(d);
  const registerByDocument = new Map<string, typeof register>();
  for (const row of register) {
    const doc = datedKey(row);
    const lines = registerByDocument.get(doc) || [];
    lines.push(row);
    registerByDocument.set(doc, lines);
  }
  const pendingDocuments = new Set(receipts.filter(row => !isMasukAncanthoDone(row)).map(receiptKey));
  const receiptsByDocument = new Map<string, typeof receipts>();
  for (const row of receipts) {
    const doc = receiptKey(row);
    const lines = receiptsByDocument.get(doc) || [];
    lines.push(row);
    receiptsByDocument.set(doc, lines);
  }
  const field = (name, label, type = 'text', attrs = '') =>
    '<label class="field">' + label + '<input class="input" name="' + name + '" type="' + type + '" required ' + attrs + ' /></label>';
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
    dates?.size ? [...dates].sort().map(date => esc(date.replace(/^(\d{4})-(\d{2})-(\d{2})$/, '$3/$2/$1'))).join(', ') : empty;
  const noteField = (value = '') => '<label class="field">Keterangan (opsional)<textarea name="ket" class="input" maxlength="500">' + esc(value) + '</textarea></label>';
  let html = pageHeaderHtml('Surat Jalan', 'Lihat dokumen, tanggal penerimaan, dan selisih qty per SKU.');
  html += '<div class="toolbar" aria-label="Menu Surat Jalan">' +
    '<button type="button" class="btn" data-sj-tab="list">Daftar Surat Jalan</button>' +
    '<button type="button" class="btn" data-sj-tab="input">Input Surat Jalan</button></div>';
  html += '<div class="card" data-sj-panel="input"><h2>Input Surat Jalan</h2><form id="sj-doc-form" class="form-grid">' +
    field('noDoc','No. Dokumen','text','maxlength="128" list="sj-docs"') +
    field('tgl','Tanggal Surat Jalan','date','value="' + todayISO() + '"') +
    field('supplier','Supplier','text','list="sj-suppliers"') + field('plate','Plat kendaraan') +
    field('admin','Nama Admin','text','maxlength="120" value="' + esc(appState.W.user || '') + '"') + field('driver','Nama pengemudi') + field('sku','SKU','text','list="sj-products"') +
    field('qty','Qty SKU di surat jalan','number','min="1" step="1"') +
    noteField() + '<button class="btn btn-primary">Simpan Qty SKU</button></form>' +
    '<details><summary class="btn">Bulk Upload Surat Jalan</summary><p>Isi satu baris per No. Dokumen, tanggal SJ, dan SKU. Isi Nama Admin di kolom terakhir.</p>' +
    '<button type="button" class="btn" id="sj-bulk-template">Download Template Excel</button> ' +
    '<input type="file" accept=".xlsx,.csv" id="sj-bulk-file" aria-label="File Bulk Surat Jalan"> ' +
    '<button type="button" class="btn btn-primary" id="sj-bulk-save" disabled>Simpan Upload</button>' +
    '<p id="sj-bulk-result" role="status"></p><div class="table-wrap" id="sj-bulk-preview"></div></details></div>' +
    '<datalist id="sj-docs">' + [...new Set([...docs.keys()].map(key => JSON.parse(key)[0]))].map(n => '<option value="'+esc(n)+'">').join('') + '</datalist>' +
    '<datalist id="sj-products">' + master.map(m => '<option value="'+esc(m.sku)+'">'+esc(m.nama)+'</option>').join('') + '</datalist>' +
    '<datalist id="sj-suppliers">' + suppliers.map(n => '<option value="'+esc(n)+'">').join('') + '</datalist>' +
    '<div class="card" data-sj-panel="list">' +
    '<div class="toolbar" aria-label="Status dokumen">' +
    Object.entries(queueLabels).map(([key,label]) =>
      '<button type="button" class="btn" data-sj-status="'+key+'">'+label+' <span></span></button>').join('') + '</div>';
  const missing = receipts.filter(r => !documentNumber(r));
  html += '<div class="toolbar"><button type="button" id="sj-bulk-done" class="btn btn-primary" disabled>Bulk Submit Done</button></div>' +
    '<label class="field">Cari No. Dokumen, nama barang, atau SKU<input id="sj-find" class="input" type="search"></label>' +
    '<div class="toolbar"><details><summary class="btn">Filter Tanggal</summary><div class="form-grid">' +
    '<label class="field">Jenis tanggal<select id="sj-date-kind" class="input"><option value="all">Surat Jalan atau Barang Masuk</option><option value="sj">Tanggal Surat Jalan</option><option value="receipt">Tanggal Barang Masuk</option></select></label>' +
    '<label class="field">Dari tanggal<input id="sj-date-from" class="input" type="date"></label>' +
    '<label class="field">Sampai tanggal<input id="sj-date-to" class="input" type="date"></label></div></details>' +
    '<details><summary class="btn">Laporan</summary><button type="button" class="btn" id="sj-export">Download Excel</button> ' +
    '<button type="button" class="btn" id="sj-recap" aria-expanded="false" aria-controls="sj-daily">Rekap Produk per Tanggal</button></details></div>' +
    '<div class="table-wrap" id="sj-daily" hidden></div>';
  if (missing.length) {
    html += '<details><summary class="btn">Barang Masuk Tanpa No. Dokumen ('+fmtNum(missing.length)+')</summary>' +
      '<div class="table-wrap"><table><thead><tr><th>Tanggal</th><th>SKU</th><th>Barang</th><th>Lokasi</th><th>Qty</th></tr></thead><tbody>' +
      [...missing].sort((a,b) => String(b.tgl || '').localeCompare(String(a.tgl || ''))).map(row =>
        '<tr><td>'+esc(row.tgl || '—')+'</td><td>'+esc(row.sku || row.barcode || '—')+'</td><td>'+esc(row.nama || '—')+
        '</td><td>'+esc(row.lok || '—')+'</td><td>'+fmtNum(row.qty || 0)+'</td></tr>').join('') + '</tbody></table></div></details>';
  }
  html += '<p id="sj-filter-count" role="status"></p>' +
    '<div class="table-wrap"><table><thead><tr><th>No. Dokumen</th><th>Tgl. Surat Jalan</th><th>Tgl. Barang Masuk</th><th>Status</th></tr></thead><tbody>';
  const sortedDocs = [...docs].map(([doc, items]) => ({
    doc, items, latest: [...(sjDates.get(doc) || []), ...(receiptDates.get(doc) || [])].sort().pop() || '',
  })).sort((a,b) => b.latest.localeCompare(a.latest) || a.doc.localeCompare(b.doc));
  for (const {doc, items} of sortedDocs) {
    const rows = [...items.entries()].sort(([,a],[,b]) =>
      Number(b.expected !== b.received) - Number(a.expected !== a.received));
    const gapCount = rows.filter(([,v]) => v.expected !== v.received).length;
    const supplierMismatch = hasSupplierMismatch(registerByDocument.get(doc) || [], receiptsByDocument.get(doc) || []);
    const matched = !supplierMismatch && rows.every(([,v]) => v.expected > 0 && v.expected === v.received);
    const pending = pendingDocuments.has(doc);
    const documentLines = registerByDocument.get(doc) || [];
    const status = supplierMismatch ? 'Supplier berbeda' : matched ? (pending ? 'Cocok' : 'Done') :
      rows.every(([,v]) => !v.expected) ? 'Belum ada Surat Jalan' :
      rows.every(([,v]) => !v.received) ? 'Menunggu Barang Masuk' : 'Selisih';
    const queue = matched ? (pending ? 'ready' : 'resolved') : status === 'Menunggu Barang Masuk' ? 'waiting' : 'review';
    html += '<tr data-sj-doc="' + esc(doc) + '" data-sj-queue="' + queue + '"><td>' +
      (queue === 'ready' ? '<input type="checkbox" data-sj-select aria-label="Pilih '+esc(label(doc))+' untuk Submit Done"> ' : '') +
      '<button type="button" class="btn btn-sm" data-sj-detail aria-expanded="false">' + esc(JSON.parse(doc)[0]) + '</button></td><td>' +
      displayDates(sjDates.get(doc), '—') + '</td><td>' +
      displayDates(receiptDates.get(doc), '—') + '</td><td><strong>' + status +
      (status === 'Selisih' ? ' · ' + gapCount + ' SKU' : '') + '</strong></td></tr>' +
      '<tr hidden><td colspan="4">' + (documentLines.length
        ? '<div class="toolbar"><button type="button" class="btn btn-sm" data-sj-edit="'+esc(doc)+'">Edit</button> ' +
          '<button type="button" class="btn btn-sm btn-danger" data-sj-delete="'+esc(doc)+'">Hapus</button></div>' : '') + [...new Set(documentLines.filter(r => r.created_by).map(r => String(r.created_by)))].map(name => '<p>Admin penginput: ' + esc(name) + '</p>').join('') + [...new Set(documentLines.filter(r => r.ket).map(r => String(r.ket)))].map(note => '<p style="white-space:pre-wrap">Keterangan: ' + esc(note) + '</p>').join('') + '<div class="table-wrap"><table><thead><tr><th>SKU</th><th>Barang</th><th>Qty SJ</th><th>Qty diterima</th><th>Selisih (terima − SJ)</th></tr></thead><tbody>' +
      rows.map(([sku,v]) => '<tr data-sj-item><td>'+esc(sku)+'</td><td>'+esc(v.nama)+'</td><td>'+fmtNum(v.expected)+'</td><td>'+fmtNum(v.received)+'</td><td>'+(v.received > v.expected ? '+' : '')+fmtNum(v.received-v.expected)+'</td></tr>').join('')+
      '</tbody></table></div>'+(matched && pending ? '<button class="btn btn-primary" data-done="'+esc(doc)+'">Submit Done</button>' : '')+'</td></tr>';
  }
  root.innerHTML = html + '</tbody></table></div></div>';
  const find = root.querySelector('#sj-find') as HTMLInputElement;
  const kind = root.querySelector('#sj-date-kind') as HTMLSelectElement;
  const from = root.querySelector('#sj-date-from') as HTMLInputElement;
  const to = root.querySelector('#sj-date-to') as HTMLInputElement;
  function filteredDailyRows() {
    const query = find.value.trim().toLowerCase();
    const dailyTotals = new Map<string, {date:string; sku:string; name:string; sj:number; masuk:number; hasSj:boolean; hasMasuk:boolean}>();
    for (const [source, side] of [[register,'sj'],[receipts,'masuk']] as const) {
      for (const row of source) {
        const date = parseDate(row.tgl);
        const sku = normSku(row.sku || row.barcode);
        if (!date || !sku) continue;
        if (query && ![documentNumber(row), sku, String(row.nama || '')]
          .some(value => value.toLowerCase().includes(query))) continue;
        const key = JSON.stringify([date,sku]);
        const total = dailyTotals.get(key) || {date,sku,name:row.nama || sku,sj:0,masuk:0,hasSj:false,hasMasuk:false};
        total[side] += Number(row.qty || 0);
        if (side === 'sj') total.hasSj = true;
        else total.hasMasuk = true;
        dailyTotals.set(key,total);
      }
    }
    return [...dailyTotals.values()].filter(row => (!from.value || row.date >= from.value) &&
      (!to.value || row.date <= to.value) && (kind.value !== 'sj' || row.hasSj) &&
      (kind.value !== 'receipt' || row.hasMasuk))
      .sort((a,b) => b.date.localeCompare(a.date) || a.name.localeCompare(b.name));
  }
  function filterDocuments() {
    const query = find.value.trim().toLowerCase();
    let visible = 0;
    const counts = { review: 0, waiting: 0, ready: 0, resolved: 0, all: 0 };
    (root as HTMLElement).querySelectorAll<HTMLTableRowElement>('[data-sj-doc]').forEach(row => {
      const doc = row.dataset.sjDoc;
      const detail = row.nextElementSibling as HTMLTableRowElement;
      const items = [...detail.querySelectorAll<HTMLTableRowElement>('[data-sj-item]')];
      const docMatch = Boolean(query && JSON.parse(doc)[0].toLowerCase().includes(query));
      const productMatch = items.map(item =>
        [item.cells[0].textContent, item.cells[1].textContent].some(value => value?.toLowerCase().includes(query)));
      const dates = [...(kind.value === 'receipt' ? [] : sjDates.get(doc) || []),
        ...(kind.value === 'sj' ? [] : receiptDates.get(doc) || [])];
      const dateMatch = (!from.value && !to.value) || dates.some(date =>
        (!from.value || date >= from.value) && (!to.value || date <= to.value));
      const queue = row.dataset.sjQueue as keyof typeof counts;
      const filterMatch = dateMatch && (!query || docMatch || productMatch.some(Boolean));
      if (filterMatch) { counts[queue]++; counts.all++; }
      row.hidden = !filterMatch || (documentStatusFilter !== 'all' && queue !== documentStatusFilter);
      const check = row.querySelector<HTMLInputElement>('[data-sj-select]');
      if (check && row.hidden) check.checked = false;
      const button = row.querySelector('[data-sj-detail]')!;
      detail.hidden = row.hidden || button.getAttribute('aria-expanded') !== 'true';
      items.forEach((item, index) => { item.hidden = Boolean(query && !docMatch && !productMatch[index]); });
      if (!row.hidden) visible++;
    });
    statusButtons.forEach(button => {
      const key = button.dataset.sjStatus as keyof typeof counts;
      const active = key === documentStatusFilter;
      button.classList.toggle('btn-primary', active);
      button.setAttribute('aria-pressed', String(active));
      button.querySelector('span')!.textContent = '(' + fmtNum(counts[key]) + ')';
    });
    updateBulkApproval();
    if (!daily.hidden) daily.innerHTML =
      '<table><thead><tr><th>Tanggal</th><th>SKU</th><th>Produk</th><th>Qty SJ</th><th>Qty Masuk</th><th>Gap (Masuk − SJ)</th></tr></thead><tbody>' +
      (filteredDailyRows().map(row => '<tr><td>'+esc(row.date.split('-').reverse().join('/'))+'</td><td>'+esc(row.sku)+
        '</td><td>'+esc(row.name)+'</td><td>'+fmtNum(row.sj)+'</td><td>'+fmtNum(row.masuk)+'</td><td>'+
        (row.masuk > row.sj ? '+' : '')+fmtNum(row.masuk-row.sj)+'</td></tr>').join('') ||
        '<tr><td colspan="6">Tidak ada produk yang cocok.</td></tr>') + '</tbody></table>';
    root.querySelector('#sj-filter-count')!.textContent = visible ? visible + ' dokumen ditemukan' : 'Tidak ada dokumen yang cocok.';
  }
  const bulkApproval = root.querySelector('#sj-bulk-done') as HTMLButtonElement;
  function selectedDocuments(): string[] {
    return Array.from((root as HTMLElement).querySelectorAll<HTMLInputElement>('[data-sj-select]:checked'))
      .map(check => check.closest<HTMLTableRowElement>('[data-sj-doc]'))
      .flatMap(row => row && !row.hidden && row.dataset.sjDoc ? [row.dataset.sjDoc] : []);
  }
  function updateBulkApproval() {
    const count = selectedDocuments().length;
    bulkApproval.disabled = !count;
    bulkApproval.textContent = 'Bulk Submit Done (' + count + ')';
  }
  root.querySelectorAll('[data-sj-select]').forEach(check => {
    check.addEventListener('click', event => event.stopPropagation());
    check.addEventListener('change', updateBulkApproval);
  });
  bulkApproval.onclick = () => {
    const selected = selectedDocuments();
    if (selected.length && window.confirm('Tandai '+selected.length+' Surat Jalan yang sudah selesai diproses di Ancantho?')) submitDone(selected);
  };
  const statusButtons = root.querySelectorAll('[data-sj-status]') as NodeListOf<HTMLButtonElement>;
  const daily = root.querySelector('#sj-daily') as HTMLElement;
  const recap = root.querySelector('#sj-recap') as HTMLButtonElement;
  statusButtons.forEach(button => {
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
  [find, kind, from, to].forEach(input => input.addEventListener('input', filterDocuments));
  filterDocuments();
  (root as HTMLElement).querySelector<HTMLButtonElement>('#sj-export')!.onclick = () => {
    if (typeof XLSX === 'undefined') { showToast('Excel belum siap. Coba refresh halaman.', 'warn'); return; }
    const visible = [...(root as HTMLElement).querySelectorAll<HTMLTableRowElement>('[data-sj-doc]')].filter(row => !row.hidden);
    if (!visible.length && !filteredDailyRows().length) { showToast('Tidak ada dokumen yang cocok dengan filter.', 'warn'); return; }
    const selected = new Map(visible.map(row => [row.dataset.sjDoc, new Set(
      [...row.nextElementSibling!.querySelectorAll<HTMLTableRowElement>('[data-sj-item]')]
        .filter(item => !item.hidden).map(item => item.cells[0].textContent || '')
    )]));
    const included = key => row => selected.get(key(row))?.has(normSku(row.sku || row.barcode));
    const sortDate = (a,b) => String(a.tgl || '').localeCompare(String(b.tgl || ''));
    const book = XLSX.utils.book_new();
    function sheet(name, headers, rows, widths) {
      const ws = XLSX.utils.aoa_to_sheet([headers, ...rows]);
      ws['!cols'] = widths.map(wch => ({wch}));
      ws['!autofilter'] = {ref: ws['!ref']};
      XLSX.utils.book_append_sheet(book,ws,name);
    }
    sheet('Surat Jalan', ['Tanggal Surat Jalan','No. Dokumen','SKU','Nama Barang','Qty SJ','Supplier','Plat','Pengemudi','Nama Admin Penginput','Keterangan'],
      register.filter(included(datedKey)).sort(sortDate).map(r => [r.tgl, documentNumber(r), r.sku, r.nama, Number(r.qty || 0),
        r.supplier, r.vehicle_plate_number || r.noPlat, r.driver_name || r.driver, r.created_by || '', r.ket || '']),
      [21,22,15,45,12,25,16,24,24,40]);
    sheet('Barang Masuk',['Tanggal Barang Masuk','No. Dokumen','SKU','Nama Barang','Qty Masuk','Lokasi','Keterangan'],
      receipts.filter(included(receiptKey)).sort(sortDate).map(r => [r.tgl,documentNumber(r),r.sku,r.nama,Number(r.qty || 0),r.lok,r.ket || '']),
      [22,22,15,45,13,18,40]);
    const differences = [];
    for (const [doc, skus] of selected) {
      for (const [sku, item] of docs.get(doc) || []) {
        if (!skus.has(sku) || item.received === item.expected) continue;
        differences.push([JSON.parse(doc)[0], sku, item.nama, [...(sjDates.get(doc) || [])].sort().join(', '), [...(receiptDates.get(doc) || [])].sort().join(', '),
          item.expected, item.received, Math.max(0, item.expected-item.received), Math.max(0, item.received-item.expected)]);
      }
    }
    sheet('Selisih',['No. Dokumen','SKU','Nama Barang','Tanggal Surat Jalan','Tanggal Barang Masuk','Qty SJ','Qty Masuk','Kurang','Lebih'],
      differences,[22,15,45,24,25,12,13,12,12]);
    sheet('Gap Produk Harian',['Tanggal','SKU','Produk','Qty SJ','Qty Masuk','Gap (Masuk - SJ)'],
      filteredDailyRows().map(row => [row.date,row.sku,row.name,row.sj,row.masuk,row.masuk-row.sj]),[16,16,45,13,13,22]);
    XLSX.writeFile(book,'Rekap-Surat-Jalan-' + todayISO() + '.xlsx');
  };
  function showTab() {
    root.querySelectorAll('[data-sj-panel]').forEach(panel => { panel.hidden = panel.dataset.sjPanel !== suratJalanTab; });
    root.querySelectorAll('[data-sj-tab]').forEach(button => {
      const selected = button.dataset.sjTab === suratJalanTab;
      button.classList.toggle('btn-primary', selected);
      button.setAttribute('aria-pressed', String(selected));
    });
  }
  root.querySelectorAll('[data-sj-tab]').forEach(button => {
    button.onclick = () => { suratJalanTab = button.dataset.sjTab; showTab(); };
  });
  root.querySelectorAll('[data-sj-detail]').forEach(button => {
    const row = button.closest('tr');
    row.addEventListener('click', event => {
      if (!event.target.closest('button')) button.click();
    });
    button.onclick = () => {
      const detail = row.nextElementSibling;
      detail.hidden = !detail.hidden;
      button.setAttribute('aria-expanded', String(!detail.hidden));
    };
  });
  showTab();
  const form = root.querySelector('#sj-doc-form');
  const headers = ['No. Dokumen','Tanggal Surat Jalan','Supplier','Plat Kendaraan','Nama Pengemudi','SKU','Qty','Nama Admin'];
  const file = root.querySelector('#sj-bulk-file') as HTMLInputElement;
  const save = root.querySelector('#sj-bulk-save') as HTMLButtonElement;
  const result = root.querySelector('#sj-bulk-result')!;
  const preview = root.querySelector('#sj-bulk-preview')!;
  const warehouse = appState.W.cur;
  let uploaded: unknown[][] = [];
  function validateUpload(data) {
    const products = new Map(filterActiveRecords(data.master).map(p => [normSku(p.sku), p]));
    const existing = filterActiveRecords(data.inboundRegister);
    const prospective = uploaded.slice(1).map(c => ({noDoc:c[0],tgl:parseDate(c[1])}));
    const match = receiptKeyFor([...existing,...prospective]);
    const done = new Set(filterActiveRecords(data.masuk).filter(isMasukAncanthoDone).map(match));
    const byDoc = new Map<string,any[]>();
    for (const line of existing) {
      const key = datedKey(line);
      if (!byDoc.has(key)) byDoc.set(key, []);
      byDoc.get(key).push(line);
    }
    const seen = new Set<string>();
    const docHeaders = new Map<string, string>();
    return uploaded.slice(1).flatMap((cells,index) => {
      if (!cells.some(cell => String(cell ?? '').trim())) return [];
      const [number,date,supplier,plate,driver,skuRaw,quantity] = cells;
      const noDoc = documentNumber({ noDoc:number });
      const tgl = parseDate(date);
      const doc = datedKey({noDoc,tgl});
      const lines = byDoc.get(doc) || [];
      const admin = String(uploaded[0].length < 8 ? form.elements.admin.value : cells[7] ?? '').trim();
      const sku = normSku(skuRaw);
      const qty = Number(quantity);
      const header = validateSuratJalanHeader({tgl,supplier,po_delivery_number:noDoc,
        vehicle_plate_number:plate,driver_name:driver});
      const key = JSON.stringify([doc,sku]);
      let error = header.ok === false ? header.error : '';
      const signature = header.ok ? JSON.stringify(header.data) : '';
      if (!error && (!admin || admin.length > 120)) error = 'Isi Nama Admin (maks. 120 karakter)';
      if (!error && !products.has(sku)) error = 'SKU tidak ditemukan di Master Barang';
      if (!error && !(qty > 0 && Number.isSafeInteger(qty))) error = 'Qty harus bilangan bulat positif';
      if (!error && done.has(doc)) error = 'Dokumen sudah Done';
      if (!error && (seen.has(key) || lines.some(r => normSku(r.sku) === sku))) error = 'No. Dokumen, tanggal dan SKU sudah ada';
      if (!error && docHeaders.has(doc) && docHeaders.get(doc) !== signature) error = 'Data header berbeda untuk nomor dan tanggal yang sama';
      if (!error && header.ok && lines.some(r =>
        [r.tgl,r.supplier,r.vehicle_plate_number || r.noPlat,r.driver_name || r.driver].some((v,i) =>
          String(v || '').trim() !== [header.data.tgl,header.data.supplier,header.data.vehicle_plate_number,header.data.driver_name][i]))) error = 'Header berbeda dari surat jalan yang tersimpan';
      seen.add(key);
      if (header.ok && !docHeaders.has(doc)) docHeaders.set(doc, signature);
      return [{index:index+2,doc:noDoc,tgl,admin,driver:header.ok ? header.data.driver_name : driver,
        plate:header.ok ? header.data.vehicle_plate_number : plate,sku,qty,header,product:products.get(sku),error}];
    });
  }
  function paintUpload(data) {
    const rows = validateUpload(data);
    const errors = rows.filter(row => row.error).length;
    save.disabled = !rows.length || errors > 0;
    result.textContent = rows.length + ' baris · ' + errors + ' perlu diperbaiki';
    preview.innerHTML = '<table><thead><tr><th>Baris</th><th>No. Dokumen</th><th>Tanggal SJ</th><th>Nama Pengemudi</th><th>No. Plat</th><th>Nama Admin</th><th>SKU</th><th>Qty</th><th>Validasi</th></tr></thead><tbody>' +
      rows.map(row => '<tr><td>'+row.index+'</td><td>'+esc(row.doc)+'</td><td>'+esc(row.tgl)+'</td><td>'+
        esc(row.driver || '—')+'</td><td>'+esc(row.plate || '—')+'</td><td>'+esc(row.admin)+'</td><td>'+esc(row.sku)+'</td><td>'+esc(row.qty)+
        '</td><td>'+esc(row.error || 'Siap')+'</td></tr>').join('')+'</tbody></table>';
    return rows;
  }
  root.querySelector('#sj-bulk-template').onclick = () => {
    if (typeof XLSX === 'undefined') { showToast('Excel belum siap. Coba refresh halaman.','warn'); return; }
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book,XLSX.utils.aoa_to_sheet([headers]),'Surat Jalan');
    XLSX.writeFile(book,'Template-Bulk-Surat-Jalan.xlsx');
  };
  file.onchange = async () => {
    uploaded = [];
    save.disabled = true;
    preview.innerHTML = '';
    result.textContent = '';
    const selected = file.files?.[0];
    if (!selected) return;
    try {
      const bytes = await selected.arrayBuffer();
      if (file.files?.[0] !== selected || !file.isConnected) return;
      const book = XLSX.read(bytes,{type:'array',raw:true});
      const rows = XLSX.utils.sheet_to_json(book.Sheets[book.SheetNames[0]],{header:1,blankrows:true}) as unknown[][];
      const expected = rows[0]?.length === 7 ? headers.slice(0,7) : headers;
      if (!expected.every((title,i) => String(rows[0]?.[i] ?? '').trim().toLowerCase() === title.toLowerCase())) {
        result.textContent = 'Susunan kolom belum sesuai template.';
        return;
      }
      uploaded = rows;
      paintUpload(curData());
    } catch {
      result.textContent = 'File gagal dibaca. Gunakan template Excel atau CSV.';
    }
  };
  save.onclick = () => {
    if (warehouse !== appState.W.cur) return;
    const data = curData();
    const rows = paintUpload(data);
    if (!rows.length || rows.some(row => row.error)) return;
    const added = rows.flatMap(row => row.header.ok && row.product ?
      [{...buildSuratJalanRecord({...row.header.data,qty:row.qty},row.product),created_by:row.admin,updated_by:row.admin}] : []);
    if (added.length !== rows.length) return;
    data.inboundRegister = [...(data.inboundRegister || []),...added];
    recordAuditEvent(data,{module:'SURAT_JALAN',action:'BULK_UPLOAD',entityLabel:'Bulk Upload Surat Jalan',
      summary:'Upload '+added.length+' baris Surat Jalan',after:{ids:added.map(row => row.id)}});
    writeWarehouseData(warehouse,data);
    suratJalanTab = 'list';
    renderApp();
    showToast(added.length+' baris Surat Jalan disimpan','ok');
  };
  function editableDocument(doc: string) {
    if (appState.W.cur !== warehouse) return;
    const data = curData();
    const match = receiptKeyFor(filterActiveRecords(data.inboundRegister));
    if (filterActiveRecords(data.masuk).some(r => match(r) === doc && isMasukAncanthoDone(r))) {
      showToast('Batalkan status Done sebelum mengoreksi surat jalan ini.', 'warn');
      return;
    }
    const lines = filterActiveRecords(data.inboundRegister).filter(r => datedKey(r) === doc);
    if (lines.length) return { data, lines };
    showToast('Surat jalan sudah berubah. Buka ulang daftar.', 'warn');
  }
  root.querySelectorAll('[data-sj-delete]').forEach(button => {
    button.onclick = () => {
      const doc = button.dataset.sjDelete;
      if (!window.confirm('Hapus Surat Jalan ' + label(doc) + ' beserta semua baris SKU? Barang Masuk tetap tercatat.')) return;
      const current = editableDocument(doc);
      if (!current) return;
      for (const row of current.lines) {
        const before = {...row};
        stampSoftDeleteMetadata(row);
        recordAuditEvent(current.data,{module:'SURAT_JALAN',action:'SOFT_DELETE',entityId:row.id,
          entityLabel:label(doc),summary:'Hapus baris Surat Jalan '+label(doc),before,after:row});
      }
      writeWarehouseData(warehouse,current.data);
      renderApp();
      showToast('Surat Jalan dihapus','ok');
    };
  });
  root.querySelectorAll('[data-sj-edit]').forEach(button => {
    button.onclick = () => {
      const doc = button.dataset.sjEdit;
      const current = editableDocument(doc);
      if (!current) return;
      const original = JSON.stringify(current.lines);
      const first = current.lines[0];
      const dialog = document.createElement('dialog');
      dialog.className = 'card';
      dialog.style.cssText = 'width:min(94vw,760px);max-height:85vh;overflow:auto';
      const attr = value => 'value="' + esc(value ?? '') + '"';
      dialog.innerHTML = '<h2>Edit Surat Jalan</h2><form><div class="form-grid">' +
        field('doc','No. Dokumen','text',attr(documentNumber(first))+' maxlength="128"') +
        field('tgl','Tanggal Surat Jalan','date',attr(first.tgl)) +
        field('supplier','Supplier','text',attr(first.supplier)) +
        field('plate','Plat Kendaraan','text',attr(first.vehicle_plate_number || first.noPlat)) +
        field('driver','Nama Pengemudi','text',attr(first.driver_name || first.driver)) + noteField(first.ket || '') + '</div>' +
        '<p>Jika nomor dokumen diubah, cocokkan juga No. Dokumen di Barang Masuk.</p>' +
        '<div class="table-wrap"><table><thead><tr><th>SKU</th><th>Qty Surat Jalan</th><th>Aksi</th></tr></thead><tbody>' +
        current.lines.map(row => '<tr><td>'+esc(row.sku)+' · '+esc(row.nama)+'</td><td><input class="input" type="number" min="1" step="1" required aria-label="Qty '+esc(row.sku)+'" data-sj-qty '+attr(row.qty)+'></td><td><button type="button" class="btn btn-sm btn-danger" data-remove-sku aria-pressed="false">Hapus SKU</button></td></tr>').join('') +
        '</tbody></table></div><button type="button" class="btn" data-cancel>Batal</button> <button class="btn btn-primary">Simpan Perubahan</button></form>';
      root.append(dialog);
      dialog.onclose = () => dialog.remove();
      dialog.querySelector<HTMLButtonElement>('[data-cancel]')!.onclick = () => dialog.close();
      const editor = dialog.querySelector('form')!;
      const removeButtons = Array.from(dialog.querySelectorAll<HTMLButtonElement>('[data-remove-sku]'));
      const removed = new Set<number>();
      removeButtons.forEach((button,index) => {
        button.onclick = () => {
          if (!removed.delete(index)) {
            if (removed.size === removeButtons.length - 1) {
              showToast('Sisakan satu SKU atau gunakan Hapus di Daftar Surat Jalan.', 'warn');
              return;
            }
            removed.add(index);
          }
          const marked = removed.has(index);
          button.textContent = marked ? 'Urungkan hapus' : 'Hapus SKU';
          button.setAttribute('aria-pressed', String(marked));
          button.closest('tr')!.querySelector<HTMLInputElement>('[data-sj-qty]')!.disabled = marked;
        };
      });
      editor.onsubmit = event => {
        event.preventDefault();
        const latest = editableDocument(doc);
        if (!latest || JSON.stringify(latest.lines) !== original) {
          showToast('Data berubah. Buka ulang editor.', 'warn'); return;
        }
        const values = new FormData(editor);
        const nextDoc = documentNumber({noDoc:values.get('doc')});
        const header = validateSuratJalanHeader({tgl:values.get('tgl'),supplier:values.get('supplier'),
          po_delivery_number:nextDoc,vehicle_plate_number:values.get('plate'),driver_name:values.get('driver')});
        if (header.ok === false) {showToast(header.error,'warn');return;}
        const target = datedKey(header.data);
        const others = filterActiveRecords(latest.data.inboundRegister).filter(r => datedKey(r) !== doc);
        const resolve = receiptKeyFor([...others,header.data]);
        if (target !== doc && (others.some(r => datedKey(r) === target) ||
          filterActiveRecords(latest.data.masuk).some(r => isMasukAncanthoDone(r) && resolve(r) === target))) {
          showToast('Nomor dokumen pada tanggal tersebut sudah dipakai atau Done.', 'warn');return;
        }
        const quantities = Array.from(dialog.querySelectorAll<HTMLInputElement>('[data-sj-qty]'), input => Number(input.value));
        if (quantities.some((qty,index) => !removed.has(index) && (!Number.isSafeInteger(qty) || qty <= 0))) {
          showToast('Qty harus bilangan bulat positif.', 'warn');return;
        }
        latest.lines.forEach((row,index) => {
          const before = {...row};
          if (removed.has(index)) {
            stampSoftDeleteMetadata(row);
            recordAuditEvent(latest.data,{module:'SURAT_JALAN',action:'SOFT_DELETE',entityId:row.id,
              entityLabel:label(doc),summary:'Hapus SKU '+row.sku+' dari Surat Jalan '+label(doc),before,after:row});
            return;
          }
          Object.assign(row,buildSuratJalanRecord({...header.data,qty:quantities[index]},row,row),{ket:String(values.get('ket') || '').trim().slice(0,500)});
          recordAuditEvent(latest.data,{module:'SURAT_JALAN',action:'UPDATE',entityId:row.id,
            entityLabel:nextDoc,summary:'Koreksi Surat Jalan '+label(doc),before,after:row});
        });
        writeWarehouseData(warehouse,latest.data);
        dialog.close();
        renderApp();
        showToast('Surat Jalan diperbarui','ok');
      };
      dialog.showModal();
    };
  });
  const f = form.elements;
  function fillHeader() {
    const row = register.find(r => datedKey(r) === datedKey({noDoc:f.noDoc.value,tgl:f.tgl.value}));
    f.ket.value = row?.ket || '';
    if (row) {
      f.supplier.value = row.supplier;
      f.plate.value = row.vehicle_plate_number || ''; f.driver.value = row.driver_name || '';
    }
  }
  f.noDoc.onchange = f.tgl.onchange = fillHeader;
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
    const active = filterActiveRecords(data.inboundRegister);
    const key = datedKey(header.data);
    const match = receiptKeyFor([...active,header.data]);
    const existing = active.filter(r => datedKey(r) === key);
    const sameSku = existing.filter(r => normSku(r.sku) === sku);
    if (sameSku.length) { showToast('SKU sudah ada untuk nomor dan tanggal ini. Gunakan Edit di Daftar Surat Jalan.','warn'); return; }
    if (filterActiveRecords(data.masuk).some(r => match(r) === key && isMasukAncanthoDone(r))) {
      showToast('Dokumen sudah memiliki penerimaan Done. Batalkan status Done sebelum koreksi.','warn'); return;
    }
    const qty = Number(f.qty.value);
    if (!(qty > 0 && Number.isSafeInteger(qty))) return;
    const ket = String(f.ket.value || '').trim().slice(0,500);
    const actor = String(f.admin.value || '').trim().slice(0,120);
    if (!actor) { showToast('Isi nama admin penginput.', 'warn'); f.admin.focus(); return; }
    const line = {...buildSuratJalanRecord({...header.data,qty},product),ket,
      created_by: actor, updated_by: actor};
    for (const r of existing) {
      const prev = {...r};
      Object.assign(r,header.data,{ket,driver:header.data.driver_name,noPlat:header.data.vehicle_plate_number});
      stampUpdateMetadata(r,prev);
    }
    (data.inboundRegister ||= []).push(line);
    recordAuditEvent(data,{module:'SURAT_JALAN',action:'CREATE',entityId:line.id,entityLabel:label(key),actor,after:line,summary:'Input Surat Jalan '+doc+' · '+sku});
    writeWarehouseData(appState.W.cur,data);
    renderApp();
    const next = root.querySelector('#sj-doc-form')?.elements;
    if (next) { next.admin.value = actor; next.tgl.value = header.data.tgl; next.noDoc.value = doc; next.noDoc.dispatchEvent(new Event('change')); next.sku.focus(); }
    showToast('Qty Surat Jalan tersimpan','ok');
  };
  function submitDone(selected: string[]) {
    if (warehouse !== appState.W.cur) return;
    const data = curData();
    const resolve = receiptKeyFor(filterActiveRecords(data.inboundRegister));
    const comparisons = compareDocuments(data);
    const approvals = [];
    const selectedSet = new Set(selected);
    const registerByDoc = new Map<string, any[]>();
    const receiptByDoc = new Map<string, any[]>();
    for (const [collection,index] of [['inboundRegister',registerByDoc],['masuk',receiptByDoc]] as const) {
      for (const row of filterActiveRecords(data[collection])) {
        const doc = collection === 'masuk' ? resolve(row) : datedKey(row);
        if (!selectedSet.has(doc)) continue;
        const lines = index.get(doc) || [];
        lines.push(row);
        index.set(doc,lines);
      }
    }
    for (const doc of selectedSet) {
      const items = comparisons.get(doc);
      const registerRows = registerByDoc.get(doc) || [];
      const receiptRows = receiptByDoc.get(doc) || [];
      const targets = receiptRows.filter(row => !isMasukAncanthoDone(row));
      if (!items?.size || [...items.values()].some(v => !v.expected || v.received !== v.expected) ||
          !registerRows[0] || !targets.length || hasSupplierMismatch(registerRows, receiptRows)) {
        showToast('Periksa kembali qty, supplier, atau status '+label(doc)+' sebelum Submit Done.','warn');
        return;
      }
      approvals.push({doc,header:registerRows[0],targets});
    }
    if (!approvals.length) return;
    const actor = appState.masukAdminName || appState.W.user;
    for (const {doc,header,targets} of approvals) {
      for (const row of targets) {
        const before = {...row};
        Object.assign(row,{inboundQty:row.qty,sjApprovalDocument:documentNumber(header),sjApprovalDate:header.tgl,ancanthoDone:true,ancanthoBy:actor,ancanthoAt:formatWibDateTime(),
          supplier:header.supplier,vehicle_plate_number:header.vehicle_plate_number,driver_name:header.driver_name,po_delivery_number:header.po_delivery_number});
        stampUpdateMetadata(row,before,{actor});
      }
      recordAuditEvent(data,{module:'SURAT_JALAN',action:'SUBMIT_DONE',entityId:doc,entityLabel:doc,actor,summary:'Submit Done dokumen '+label(doc),after:{ids:targets.map(row=>row.id)}});
    }
    writeWarehouseData(warehouse,data); renderApp(); showToast(approvals.length+' dokumen ditandai Done','ok');
  }
  (root as HTMLElement).querySelectorAll<HTMLButtonElement>('[data-done]').forEach(button => {
    button.onclick = () => {
      if (button.dataset.done) submitDone([button.dataset.done]);
    };
  });
}

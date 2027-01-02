import { floorSelect, onFloor } from '../core/gp1Floor.ts';
import { filterActiveRecords, formatWibDateTime, getCurrentActorName, recordAuditEvent, stampCreateMetadata, stampUpdateMetadata } from '../core/auditTimestamp.ts';
import { buildCycleCountCSV, downloadCSVFile } from '../core/cycleCountEngine.ts';
import { cycleLineKey, cycleLocationStock } from '../core/cycleLocationStock.ts';
import { curData, getWhMeta, writeWarehouseData } from '../core/warehouseRegistry.ts';
import { appState, renderApp } from '../state/store.ts';
import { showToast } from '../ui/feedback.ts';
import { esc, fmtNum, normBarcode, normLoc, normSku, parseExpDate, todayISO, uid } from '../utils/format.ts';

type Line = {lok:string; sku:string; barcode:string; nama:string; qty:number; stokFisik?:number|null; exp?:string};
type Draft = {line:Line; value:string; original:number|null; exp:string; originalExp:string|undefined};
let countFloor = '';
const pending = new Map<string, Map<string, Draft>>();

function previousExpiries(data, throughDate: string) {
  const dates = new Map<string, Set<string>>();
  function add(row, location = row.lok) {
    const expiry = parseExpDate(row.exp);
    if (!expiry) return;
    const key = cycleLineKey({...row,lok:location,sku:row.sku || row.barcode});
    if (!dates.has(key)) dates.set(key,new Set());
    dates.get(key)!.add(expiry);
  }
  const batches = filterActiveRecords(data.batches);
  for (const row of batches) {
    if (row.status !== 'HABIS' && Number(row.qty) > 0 && (!throughDate || !row.tglMasuk || row.tglMasuk <= throughDate)) add(row);
  }
  const keysWithBatches = new Set(dates.keys());
  const sources = [
    ...filterActiveRecords(data.mode === 'all' ? data.allstock : data.opening),
    ...filterActiveRecords(data.masuk).filter(row => row.tgl && (!throughDate || row.tgl <= throughDate) &&
      (!data.cutoff || row.tgl >= data.cutoff) && (data.mode !== 'all' || row.n === 1)),
    ...filterActiveRecords(data.pindah).filter(row => row.tgl && (!throughDate || row.tgl <= throughDate) &&
      (!data.cutoff || row.tgl >= data.cutoff) && (data.mode !== 'all' || row.n === 1)).map(row => ({...row,lok:row.ke})),
  ];
  for (const row of sources) {
    if (!keysWithBatches.has(cycleLineKey({...row,sku:row.sku || row.barcode}))) add(row);
  }
  return dates;
}

export function renderFieldCountTable(root, data, session, stock: Map<string, Line>, unsaved = false) {
  const wh = appState.W.cur;
  const scope = JSON.stringify([wh, session?.id]);
  const drafts = pending.get(scope) || new Map();
  pending.set(scope, drafts);
  const open = !!session && session.status !== 'SELESAI';
  const previousExp = previousExpiries(data, session?.tgl || '');
  const blind = !!session?.blindCount;
  const rows = new Map<string, Line>();
  if (session?.status !== 'SELESAI') {
    for (const [key,line] of stock) if (line.qty > 0) rows.set(key,line);
  }
  for (const item of filterActiveRecords(session?.items)) {
    const line = {...item, qty:Number(item.stokWms || 0)};
    rows.set(cycleLineKey(line),line);
  }
  for (const [key,draft] of drafts) if (!rows.has(key)) rows.set(key,draft.line);
  const sorted = [...rows.values()].sort((a,b) => String(a.lok || '').localeCompare(b.lok || '', 'id', {numeric:true}) ||
    a.sku.localeCompare(b.sku) || String(a.barcode || '').localeCompare(b.barcode || ''));
  const gap = (value, qty) => value === '' || value == null || blind ? '—' : fmtNum(Number(value)-qty);
  const locations = [...new Set([...data.lokasi || [], ...sorted.map(r=>r.lok)].filter(Boolean))].sort();
  const products = new Map<string, Line>();
  for (const product of [...stock.values(), ...filterActiveRecords(data.master)]) {
    const barcode = normBarcode(product.barcode);
    const sku = normSku(product.sku);
    if (barcode && sku) products.set(JSON.stringify([sku,barcode]),{...product,barcode,sku});
  }
  const section = document.createElement('section');
  section.className = 'card';
  section.innerHTML = '<div class="toolbar"><h2>Stok per lokasi</h2>' + (wh === 'gp1' ? floorSelect(countFloor) : '') + '<input class="input" type="search" id="cc-find-stock" placeholder="Cari lokasi, SKU, barcode, atau barang">' +
    (open ? '<button class="btn btn-primary" id="cc-save-grid">Simpan hitungan</button>' : '') +
    (session && !unsaved && !blind ? '<button class="btn" id="cc-grid-csv">Download CSV</button>' : '') + '</div>' +
    (!session ? '<p>Stok tersedia di bawah. Untuk menyimpan hitungan, Super Admin perlu membuka sesi.</p>' : '') +
    (blind ? '<p>Mode hitung buta aktif. Qty Stock dan Gap disembunyikan selama penghitungan.</p>' : '') +
    (open ? '<details><summary class="btn">+ Tambah barang temuan</summary><form class="form-grid" id="cc-found">' +
      '<label class="field">Lokasi ditemukan<input class="input" name="lok" list="cc-racks" maxlength="128" required></label>' +
      '<label class="field">Barcode, SKU, atau nama varian<input class="input" name="barcode" list="cc-products" maxlength="250" autocomplete="off" required></label><label class="field">SKU jika barcode baru<input class="input" name="sku" maxlength="128"></label>'+
      '<label class="field">EXP (opsional)<input class="input" type="date" name="exp"></label>' +
      '<label class="field">Qty Actual<input class="input" type="number" name="actual" min="1" step="1" required></label><button class="btn">Tambahkan ke tabel</button></form></details>' : '') +
    '<datalist id="cc-racks">'+locations.map(l=>'<option value="'+esc(l)+'">').join('')+'</datalist>' +
    '<datalist id="cc-products">'+[...products.values()].map(p=>'<option value="'+esc(p.barcode)+'">'+esc(p.sku+' · '+p.nama)+'</option>').join('')+'</datalist>' +
    '<div class="table-wrap"><table><thead><tr><th>Lokasi</th><th>SKU / Barcode</th><th>Nama barang</th><th>EXP</th><th>Qty Stock</th><th>Qty Actual</th><th>Gap (Actual − Stock)</th></tr></thead><tbody>' +
    sorted.map((line,i)=>{
      const key = cycleLineKey(line);
      const draft = drafts.get(key);
      const dates = [...(previousExp.get(key) || [])].sort();
      const exp = draft?.exp ?? line.exp ?? (dates.length === 1 ? dates[0] : '');
      const value = draft?.value ?? line.stokFisik ?? '';
      const expiryInput = open
        ? '<input class="input" type="date" data-cc-exp aria-label="EXP '+esc(line.sku)+' di '+esc(line.lok)+'" value="'+esc(exp)+'">' +
          (line.exp === undefined && dates.length > 1 ? '<small>EXP sebelumnya: '+dates.map(esc).join(', ')+'</small>' : '')
        : esc(exp || '—');
      const correction = open && line.lok
        ? '<details><summary>Ubah lokasi</summary><form data-cc-location><input class="input" name="destination" aria-label="Lokasi tujuan" list="cc-racks" maxlength="128" required><button class="btn btn-sm">Simpan lokasi</button></form></details>' : '';
      return '<tr data-line="'+i+'"><td>'+esc(line.lok || 'Sesi lama tanpa lokasi')+correction+'</td><td>'+esc(line.sku)+'<br>'+esc(line.barcode || '')+'</td><td>'+esc(line.nama)+'</td><td>'+expiryInput+'</td><td>'+(blind?'—':fmtNum(line.qty))+'</td><td>'+
        (open ? '<input class="input" aria-label="Qty Actual '+esc(line.sku)+' di '+esc(line.lok)+'" style="width:7em" type="number" data-cc-qty min="0" step="1" value="'+esc(value)+'">' : esc(value))+'</td><td data-gap>'+gap(value,line.qty)+'</td></tr>';
    }).join('') + (!sorted.length ? '<tr><td colspan="7">Belum ada stok di lokasi untuk ditampilkan.</td></tr>' : '') + '</tbody></table></div>';
  root.appendChild(section);
  const find = section.querySelector<HTMLInputElement>('#cc-find-stock')!;
  const picker = section.querySelector<HTMLSelectElement>('[data-gp1-floor]');
  const applyFilters = () => {
    const query = find.value.trim().toUpperCase();
    section.querySelectorAll<HTMLElement>('tr[data-line]').forEach(tr=>{
      const l=sorted[Number(tr.dataset.line)];
      tr.hidden = !onFloor(l.lok, picker?.value || '') ||
        ![l.lok,l.sku,l.barcode,l.nama].join(' ').toUpperCase().includes(query);
    });
  };
  find.oninput = applyFilters;
  if (picker) {
    picker.onchange = () => { countFloor = picker.value; applyFilters(); };
    applyFilters();
  }
  section.querySelector('#cc-grid-csv')?.addEventListener('click',()=>downloadCSVFile('cycle-count-'+session.tgl+'.csv',buildCycleCountCSV(session,data.cycleCounts,getWhMeta(wh).nama)));
  section.addEventListener('input',event=>{
    const input = event.target as HTMLInputElement;
    const tr = input.closest<HTMLTableRowElement>('tr[data-line]');
    if (!tr || !input.matches('[data-cc-qty], [data-cc-exp]')) return;
    const line = sorted[Number(tr.dataset.line)], key=cycleLineKey(line);
    const actual = tr.querySelector<HTMLInputElement>('[data-cc-qty]')!;
    const expiry = tr.querySelector<HTMLInputElement>('[data-cc-exp]')!;
    const dates = previousExp.get(key);
    const storedExp = line.exp ?? (dates?.size === 1 ? [...dates][0] : '');
    const original = drafts.get(key)?.original ?? line.stokFisik ?? null;
    const originalExp = drafts.get(key) ? drafts.get(key)!.originalExp : line.exp;
    if ((actual.value === '' || actual.value === String(original ?? '')) && expiry.value === storedExp) drafts.delete(key);
    else drafts.set(key,{line,value:actual.value,original,exp:expiry.value,originalExp});
    tr.querySelector('[data-gap]')!.textContent=gap(actual.value,line.qty);
  });
  const found = section.querySelector<HTMLFormElement>('#cc-found');
  if (found) found.onsubmit = event=>{
    event.preventDefault();
    const fields = new FormData(found);
    const query = String(fields.get('barcode') || '').trim();
    const lok = normLoc(fields.get('lok'));
    const barcodeMatches = [...products.values()].filter(p=>p.barcode===normBarcode(query));
    const matches = barcodeMatches.length ? barcodeMatches : [...products.values()].filter(p=>
      p.sku===normSku(query) || String(p.nama || '').toUpperCase().includes(normSku(query)));
    if (matches.length > 1) {showToast('Ada beberapa varian yang cocok. Pilih barcode dari saran produk.','warn');return;}
    const known = matches[0];
    if (!known && !/^[0-9a-z_-]{1,128}$/i.test(query)) {showToast('Pilih varian dari saran atau masukkan barcode baru.','warn');return;}
    const barcode = known?.barcode || normBarcode(query);
    const sku=normSku(known?.sku || fields.get('sku')), value=String(fields.get('actual'));
    if (!barcode || !lok || !sku) {showToast('Isi lokasi, barcode, dan SKU untuk varian baru','warn');return;}
    const line={lok,sku,barcode,nama:known?.nama || sku,qty:0};
    const key=cycleLineKey(line);
    if(rows.has(key) || stock.get(key)?.qty) {showToast('Barang sudah ada. Isi Qty Actual pada barisnya.','warn');return;}
    drafts.set(key,{line,value,original:null,exp:String(fields.get('exp') || ''),originalExp:undefined}); renderApp();
  };
  section.querySelectorAll<HTMLFormElement>('[data-cc-location]').forEach(form=>{
    form.onsubmit = event=>{
      event.preventDefault();
      const line=sorted[Number(form.closest('tr')!.dataset.line)], key=cycleLineKey(line);
      const destination=normLoc(new FormData(form).get('destination'));
      if (!destination || destination===line.lok) {showToast('Pilih lokasi tujuan yang berbeda.','warn');return;}
      if (!locations.some(location=>normLoc(location)===destination)) {showToast('Pilih lokasi tujuan yang terdaftar.','warn');return;}
      const corrected={...line,lok:destination}, nextKey=cycleLineKey(corrected);
      const fresh=curData(), target=filterActiveRecords(fresh.cycleCounts).find(s=>s.id===session.id) || (unsaved ? {...session,items:[]} : null);
      if (wh!==appState.W.cur || !target || target.status==='SELESAI' || !target.tgl ||
          (fresh.cutoff && target.tgl<fresh.cutoff)) {showToast('Sesi Cycle Count sudah berubah.','warn');return;}
      const live=cycleLocationStock(fresh,target.tgl === todayISO() ? undefined : target.tgl), current=cycleLocationStock(fresh);
      const items=filterActiveRecords(target.items);
      if (drafts.has(nextKey) || items.some(item=>cycleLineKey(item)===nextKey) ||
          live.get(nextKey)?.qty || current.get(nextKey)?.qty) {
        showToast('Varian sudah tercatat di rak tujuan. Cek Qty Actual di baris rak tujuan agar stok tidak tercatat dua kali.','warn');
        return;
      }
      const draft=drafts.get(key);
      const item=items.find(item=>cycleLineKey(item)===key);
      const qty=live.get(key)?.qty || 0;
      if (draft && !item && !qty && !current.get(key)?.qty && !stock.get(key)?.qty) {
        drafts.delete(key);
        drafts.set(nextKey,{...draft,line:corrected});
        renderApp(); showToast('Lokasi barang temuan diperbarui.','ok');return;
      }
      if (draft || qty<=0 || qty!==(stock.get(key)?.qty || 0) || qty!==current.get(key)?.qty) {
        showToast('Simpan hitungan yang tertunda dan pastikan stok asal masih sesuai.','warn');return;
      }
      const dates=previousExpiries(fresh,target.tgl).get(key);
      if (dates && dates.size>1) {showToast('Stok punya beberapa EXP. Gunakan Perpindahan Barang per EXP.','warn');return;}
      const confirmation = 'Koreksi lokasi '+line.sku+' dari '+line.lok+' ke '+destination+'?' +
        (target.blindCount ? '' : '\nQty dipindahkan: '+fmtNum(qty)+' PCS.');
      if (!window.confirm(confirmation)) return;
      const actor=getCurrentActorName(appState.W.user);
      const label='Koreksi Lokasi DCC '+target.tgl;
      const move=stampCreateMetadata({
        id:uid(),tgl:target.tgl,dari:line.lok,ke:destination,sku:line.sku,barcode:line.barcode,nama:line.nama,
        qty,exp:dates?.values().next().value || item?.exp || '',by:actor,n:1,ket:label,
      },{actor});
      (fresh.pindah ||= []).push(move);
      if (item) {
        const before={...item};
        item.lok=destination;
        stampUpdateMetadata(item,before,{actor});
        stampUpdateMetadata(target,target,{actor});
      }
      recordAuditEvent(fresh,{module:'CYCLE_COUNT',action:'CORRECT_LOCATION',entityId:move.id,entityLabel:label,actor,
        summary:label+' · '+line.sku+' · '+line.lok+' → '+destination,after:move});
      if (unsaved && !fresh.cycleCounts?.some(s=>s.id===target.id)) (fresh.cycleCounts ||= []).unshift(target);
      writeWarehouseData(wh,fresh);
      renderApp(); showToast('Lokasi stok diperbarui.','ok');
    };
  });
  section.querySelector('#cc-save-grid')?.addEventListener('click',()=>{
    const toSave = new Map<string,Draft>();
    drafts.forEach((draft: Draft, key: string) => {
      if (onFloor(draft.line.lok, picker?.value || '')) toSave.set(key, draft);
    });
    if (!toSave.size) {showToast('Belum ada hitungan baru','info');return;}
    const fresh=curData(), target=filterActiveRecords(fresh.cycleCounts).find(s=>s.id===session.id) || (unsaved ? {...session,items:[]} : null);
    if (wh!==appState.W.cur || !target || target.status==='SELESAI') {showToast('Sesi sudah berubah','warn');return;}
    if (!target.tgl || (fresh.cutoff && target.tgl < fresh.cutoff)) {
      showToast('Tanggal DCC di luar periode stok aktif. Hitungan belum disimpan.','warn'); return;
    }
    const live=cycleLocationStock(fresh,target.tgl === todayISO() ? undefined : target.tgl), items=new Map(filterActiveRecords(target.items).map(r=>[cycleLineKey(r),r]));
    for (const [key,{line,value,original,originalExp,exp}] of toSave) {
      const item=items.get(key);
      if (value !== '' && (!Number.isSafeInteger(Number(value)) || Number(value)<0)) {showToast('Qty Actual harus bilangan bulat 0 atau lebih','warn');return;}
      if (exp && parseExpDate(exp) !== exp) { showToast('Tanggal EXP tidak valid.','warn'); return; }
      if (!value && !item && !live.get(key)?.qty) { showToast('Isi Qty Actual untuk barang temuan.','warn'); return; }
      if (!line.lok) { showToast('Hitungan lama tanpa lokasi. Pilih baris rak yang sesuai.','warn'); return; }
      if ((item?.stokFisik ?? null)!==original || item?.exp!==originalExp || (live.get(key)?.qty || 0)!==(stock.get(key)?.qty || 0)) {
        drafts.delete(key); renderApp(); showToast('Data '+line.sku+' di '+line.lok+' berubah. Periksa dan isi ulang baris itu.','warn');return;
      }
    }
    const actor=getCurrentActorName(appState.W.user);
    let adjustments = 0;
    for (const [key,{line,value,exp}] of toSave) {
      let item=items.get(key);
      if (!item) {
        item=stampCreateMetadata({id:uid(),lok:line.lok,sku:line.sku,barcode:line.barcode,nama:line.nama,stokWms:line.qty,assignedTo:'Semua Petugas',selisihSebelumnya:null,catatan:''},{actor});
        (target.items ||= []).push(item);
      }
      const before={...item};
      item.exp = exp;
      if (value !== '') Object.assign(item,{stokFisik:Number(value),status:'TERHITUNG',countedBy:actor,countedAt:formatWibDateTime()});
      else if (!item.status) item.status = 'BELUM';
      stampUpdateMetadata(item,before,{actor});
      const balance = live.get(key)?.qty || 0;
      const change = value === '' ? 0 : Number(value) - balance;
      if (change) {
        const collection = change > 0 ? 'masuk' : 'keluar';
        const label = 'Adjustment DCC ' + target.tgl;
        const [year, month, day] = target.tgl.split('-');
        const tx = stampCreateMetadata({
          id:uid(), tgl:target.tgl, tx_at:day+'/'+month+'/'+year+' '+item.countedAt.slice(-8),
          lok:line.lok, sku:line.sku, barcode:line.barcode, nama:line.nama, qty:Math.abs(change),
          by:actor, n:1, ket:label, exp,
          dccExpectedStock:balance, dccThroughDate:target.tgl === todayISO() ? '' : target.tgl
        },{actor});
        (fresh[collection] ||= []).push(tx);
        recordAuditEvent(fresh,{module:'CYCLE_COUNT',action:'ADJUSTMENT_DCC',entityId:tx.id,
          entityLabel:label,actor,summary:label+' · '+line.lok+' · '+line.sku+' · '+balance+' → '+value,
          before:{qty:balance},after:tx});
        adjustments++;
      }
    }
    stampUpdateMetadata(target,target,{actor});
    recordAuditEvent(fresh,{module:'CYCLE_COUNT',action:'COUNT',entityId:target.id,entityLabel:target.tgl,actor,summary:'Hitung fisik '+toSave.size+' baris per lokasi'});
    if (unsaved && !fresh.cycleCounts?.some(s=>s.id===target.id)) (fresh.cycleCounts ||= []).unshift(target);
    writeWarehouseData(wh,fresh); toSave.forEach((_, key) => drafts.delete(key)); renderApp(); showToast('Hitungan tersimpan · '+adjustments+' adjustment DCC','ok');
  });
}

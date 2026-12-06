import { filterActiveRecords, formatWibDateTime, getCurrentActorName, recordAuditEvent, stampCreateMetadata, stampUpdateMetadata } from '../core/auditTimestamp.ts';
import { buildCycleCountCSV, downloadCSVFile } from '../core/cycleCountEngine.ts';
import { cycleLineKey, cycleLocationStock } from '../core/cycleLocationStock.ts';
import { curData, getWhMeta, writeWarehouseData } from '../core/warehouseRegistry.ts';
import { appState, renderApp } from '../state/store.ts';
import { showToast } from '../ui/feedback.ts';
import { esc, fmtNum, normBarcode, normLoc, normSku, uid } from '../utils/format.ts';

type Line = {lok:string; sku:string; barcode:string; nama:string; qty:number; stokFisik?:number|null};
const pending = new Map<string, Map<string, {line:Line; value:string; original:number|null}>>();

export function renderFieldCountTable(root, data, session, stock: Map<string, Line>) {
  const wh = appState.W.cur;
  const scope = JSON.stringify([wh, session?.id]);
  const drafts = pending.get(scope) || new Map();
  pending.set(scope, drafts);
  const open = !!session && session.status !== 'SELESAI';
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
  const section = document.createElement('section');
  section.className = 'card';
  section.innerHTML = '<div class="toolbar"><h2>Stok per lokasi</h2><input class="input" type="search" id="cc-find-stock" placeholder="Cari lokasi, SKU, barcode, atau barang">' +
    (open ? '<button class="btn btn-primary" id="cc-save-grid">Simpan hitungan</button>' : '') +
    (session && !blind ? '<button class="btn" id="cc-grid-csv">Download CSV</button>' : '') + '</div>' +
    (!session ? '<p>Stok tersedia di bawah. Untuk menyimpan hitungan, Super Admin perlu membuka sesi.</p>' : '') +
    (blind ? '<p>Mode hitung buta aktif. Qty Stock dan Gap disembunyikan selama penghitungan.</p>' : '') +
    (open ? '<details><summary class="btn">+ Tambah barang temuan</summary><form class="form-grid" id="cc-found">' +
      '<label class="field">Lokasi ditemukan<input class="input" name="lok" list="cc-racks" maxlength="128" required></label><datalist id="cc-racks">'+locations.map(l=>'<option value="'+esc(l)+'">').join('')+'</datalist>' +
      '<label class="field">Barcode varian<input class="input" name="barcode" maxlength="128" required></label><label class="field">SKU jika barcode baru<input class="input" name="sku" maxlength="128"></label>'+
      '<label class="field">Qty Actual<input class="input" type="number" name="actual" min="1" step="1" required></label><button class="btn">Tambahkan ke tabel</button></form></details>' : '') +
    '<div class="table-wrap"><table><thead><tr><th>Lokasi</th><th>SKU / Barcode</th><th>Nama barang</th><th>Qty Stock</th><th>Qty Actual</th><th>Gap (Actual − Stock)</th></tr></thead><tbody>' +
    sorted.map((line,i)=>{
      const value = drafts.get(cycleLineKey(line))?.value ?? line.stokFisik ?? '';
      return '<tr data-line="'+i+'"><td>'+esc(line.lok || 'Sesi lama tanpa lokasi')+'</td><td>'+esc(line.sku)+'<br>'+esc(line.barcode || '')+'</td><td>'+esc(line.nama)+'</td><td>'+(blind?'—':fmtNum(line.qty))+'</td><td>'+
        (open ? '<input class="input" aria-label="Qty Actual '+esc(line.sku)+' di '+esc(line.lok)+'" style="width:7em" type="number" min="0" step="1" value="'+esc(value)+'">' : esc(value))+'</td><td data-gap>'+gap(value,line.qty)+'</td></tr>';
    }).join('') + (!sorted.length ? '<tr><td colspan="6">Belum ada stok di lokasi untuk ditampilkan.</td></tr>' : '') + '</tbody></table></div>';
  root.appendChild(section);
  const find = section.querySelector<HTMLInputElement>('#cc-find-stock')!;
  find.oninput = () => section.querySelectorAll<HTMLElement>('tr[data-line]').forEach(tr=>{
    const l=sorted[Number(tr.dataset.line)];
    tr.hidden = ![l.lok,l.sku,l.barcode,l.nama].join(' ').toUpperCase().includes(find.value.trim().toUpperCase());
  });
  section.querySelector('#cc-grid-csv')?.addEventListener('click',()=>downloadCSVFile('cycle-count-'+session.tgl+'.csv',buildCycleCountCSV(session,data.cycleCounts,getWhMeta(wh).nama)));
  function readActual(input: HTMLInputElement) {
    const tr = input.closest<HTMLTableRowElement>('tr[data-line]');
    if (!tr) return;
    const line = sorted[Number(tr.dataset.line)], key=cycleLineKey(line);
    if (input.value === '' || input.value === String(line.stokFisik ?? '')) drafts.delete(key);
    else drafts.set(key,{line,value:input.value,original:drafts.get(key)?.original ?? line.stokFisik ?? null});
    tr.querySelector('[data-gap]')!.textContent=gap(input.value,line.qty);
  }
  section.addEventListener('input',event=>readActual(event.target as HTMLInputElement));
  const found = section.querySelector<HTMLFormElement>('#cc-found');
  function addFinding() {
    if (!found || !found.reportValidity()) return false;
    const fields = new FormData(found);
    const barcode=normBarcode(fields.get('barcode')), lok=normLoc(fields.get('lok'));
    const known=filterActiveRecords(data.master).find(r=>normBarcode(r.barcode)===barcode) || [...stock.values()].find(r=>r.barcode===barcode);
    const sku=normSku(known?.sku || fields.get('sku')), value=String(fields.get('actual'));
    if (!barcode || !lok || !sku) {showToast('Isi lokasi, barcode, dan SKU untuk varian baru','warn');return;}
    const line={lok,sku,barcode,nama:known?.nama || sku,qty:0};
    const key=cycleLineKey(line);
    if(rows.has(key) || stock.get(key)?.qty) {showToast('Barang sudah ada. Isi Qty Actual pada barisnya.','warn');return;}
    drafts.set(key,{line,value,original:null});
    found.reset();
    return true;
  }
  if (found) found.onsubmit = event=>{
    event.preventDefault();
    if (addFinding()) renderApp();
  };
  section.querySelector('#cc-save-grid')?.addEventListener('click',()=>{
    const inputs = section.querySelectorAll<HTMLInputElement>('tr[data-line] input');
    for (const input of inputs) {
      if (!input.reportValidity()) return;
      readActual(input);
    }
    if (found && Array.from(new FormData(found).values()).some(v=>String(v).trim()) && !addFinding()) return;
    if (!drafts.size) {
      const alreadySaved = Array.from(inputs).some(input => input.value !== '' && !input.closest('tr')?.hidden);
      showToast(alreadySaved ? 'Qty Actual yang terisi sudah tersimpan.' : 'Isi Qty Actual pada baris yang dihitung. Jika rak kosong, isi 0.', 'info');
      return;
    }
    const fresh=curData(), target=filterActiveRecords(fresh.cycleCounts).find(s=>s.id===session.id);
    if (wh!==appState.W.cur || !target || target.status==='SELESAI') {showToast('Sesi sudah berubah','warn');return;}
    if (!target.tgl || (fresh.cutoff && target.tgl < fresh.cutoff)) {
      showToast('Tanggal DCC di luar periode stok aktif. Hitungan belum disimpan.','warn'); return;
    }
    const live=cycleLocationStock(fresh,target.tgl), items=new Map(filterActiveRecords(target.items).map(r=>[cycleLineKey(r),r]));
    for (const [key,{line,value,original}] of drafts) {
      const item=items.get(key);
      if (!value.trim() || !Number.isSafeInteger(Number(value)) || Number(value)<0) {showToast('Qty Actual harus bilangan bulat 0 atau lebih','warn');return;}
      if (!line.lok) { showToast('Hitungan lama tanpa lokasi. Pilih baris rak yang sesuai.','warn'); return; }
      if ((item?.stokFisik ?? null)!==original || (live.get(key)?.qty || 0)!==(stock.get(key)?.qty || 0)) {
        drafts.delete(key); renderApp(); showToast('Data '+line.sku+' di '+line.lok+' berubah. Periksa dan isi ulang baris itu.','warn');return;
      }
    }
    const actor=getCurrentActorName(appState.W.user);
    let adjustments = 0;
    for (const [key,{line,value}] of drafts) {
      let item=items.get(key);
      if (!item) {
        item=stampCreateMetadata({id:uid(),lok:line.lok,sku:line.sku,barcode:line.barcode,nama:line.nama,stokWms:line.qty,assignedTo:'Semua Petugas',selisihSebelumnya:null,catatan:''},{actor});
        (target.items ||= []).push(item);
      }
      const before={...item};
      Object.assign(item,{stokFisik:Number(value),status:'TERHITUNG',countedBy:actor,countedAt:formatWibDateTime()});
      stampUpdateMetadata(item,before,{actor});
      const balance = live.get(key)?.qty || 0;
      const change = Number(value) - balance;
      if (change) {
        const collection = change > 0 ? 'masuk' : 'keluar';
        const label = 'Adjustment DCC ' + target.tgl;
        const [year, month, day] = target.tgl.split('-');
        const tx = stampCreateMetadata({
          id:uid(), tgl:target.tgl, tx_at:day+'/'+month+'/'+year+' '+item.countedAt.slice(-8),
          lok:line.lok, sku:line.sku, barcode:line.barcode, nama:line.nama, qty:Math.abs(change),
          by:actor, n:1, ket:label
        },{actor});
        (fresh[collection] ||= []).push(tx);
        recordAuditEvent(fresh,{module:'CYCLE_COUNT',action:'ADJUSTMENT_DCC',entityId:tx.id,
          entityLabel:label,actor,summary:label+' · '+line.lok+' · '+line.sku+' · '+balance+' → '+value,
          before:{qty:balance},after:tx});
        adjustments++;
      }
    }
    stampUpdateMetadata(target,target,{actor});
    recordAuditEvent(fresh,{module:'CYCLE_COUNT',action:'COUNT',entityId:target.id,entityLabel:target.tgl,actor,summary:'Hitung fisik '+drafts.size+' baris per lokasi'});
    writeWarehouseData(wh,fresh); drafts.clear(); renderApp(); showToast('Hitungan tersimpan · '+adjustments+' adjustment DCC','ok');
  });
}

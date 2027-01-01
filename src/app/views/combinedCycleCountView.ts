import { appState } from '../state/store.ts';
import { esc, todayISO } from '../utils/format.ts';
import { integerCell, displaySku, normalizedName, resolveProduct } from '../core/combinedCycleReconciliation.ts';
import { countPieces } from '../core/combinedCycleCount.ts';
import { makeNeatWorksheet } from '../services/xlsxService.ts';
import { confirmActionModal, openInlineFormPanel, pageHeaderHtml, showToast } from '../ui/feedback.ts';

const endpoint='/api/warehouse/combined-cycle-count';
const H=esc, N=(v:any)=>v==null?'—':H(Number(v).toLocaleString('id-ID'));
const E=(v:any)=>v==null?'':H(v);
const button=(id:string,label:string,primary=false,disabled=false)=>'<button type="button" class="btn '+(primary?'btn-primary':'')+'" id="'+id+'" '+(disabled?'disabled':'')+'>'+H(label)+'</button>';
const table=(heads:string[],rows:string[][])=>'<div class="table-wrap"><table><thead><tr>'+heads.map(h=>'<th>'+H(h)+'</th>').join('')+'</tr></thead><tbody>'+rows.map(r=>'<tr>'+r.map(v=>'<td>'+v+'</td>').join('')+'</tr>').join('')+'</tbody></table></div>';
const badge=(status:string)=>'<span class="badge '+(status==='MATCH'?'badge-ok':status==='MINUS'?'badge-err':status==='PLUS'?'badge-info':'badge-warn')+'">'+H(status)+'</span>';
const countKey=(r:any)=>JSON.stringify([r.sku,normalizedName(r.lok)]);
const months=['JAN','FEB','MAR','APR','MEI','JUN','JUL','AGU','SEP','OKT','NOV','DES'];
const longMonths=['JANUARI','FEBRUARI','MARET','APRIL','MEI','JUNI','JULI','AGUSTUS','SEPTEMBER','OKTOBER','NOVEMBER','DESEMBER'];
async function api(path='',body?:unknown){
  const headers:Record<string,string>={'X-Requested-With':'XMLHttpRequest'};
  if(appState.appAuthToken)headers['X-App-Auth']=appState.appAuthToken;
  if(appState.pinSessionToken)headers['X-Pin-Token']=appState.pinSessionToken;
  if(body!==undefined)headers['Content-Type']='application/json';
  const r=await fetch(endpoint+path,{credentials:'include',method:body===undefined?'GET':'POST',headers,body:body===undefined?undefined:JSON.stringify(body)});
  const data=await r.json().catch(()=>({error:'Respons server tidak valid ('+r.status+').'}));
  if(!r.ok)throw new Error(data.error||'Permintaan gagal');
  return data;
}
function xlsx(){if(!window.XLSX)throw new Error('Library Excel belum tersedia.');return window.XLSX;}
function reportExport(data:any,final=false){
  const x=xlsx(),s=data.session,[year,month,day]=s.date.split('-'),mon=months[Number(month)-1],suffix=day+mon,wb=x.utils.book_new();
  const rows=s.locked.rows.map(r=>[r.nama,r.gudangBaru,r.lt2+r.lt3,r.lt1,r.total]);
  const physical=makeNeatWorksheet(['Produk Name','Gudang Baru','LT2 & LT3','LT1','TOTAL'],rows);
  physical['!cols']=[{wch:75},{wch:16},{wch:16},{wch:12},{wch:14}];
  for(let i=0;i<rows.length;i++){physical['E'+(i+2)].f='SUM(B'+(i+2)+':D'+(i+2)+')';}
  if(final){
    const c=data.comparison;
    x.utils.book_append_sheet(wb,makeNeatWorksheet(['SKU','Nama Produk','STOK WMS','STOK FISIK','SELISIH AKTUAL','SELISIH SEBELUMNYA','PERUBAHAN SELISIH','KOREKSI INTERNAL','REKAP SETELAH KOREKSI','SISA SELISIH (WMS PEMBANDING)','STATUS'],data.reconciled.map(r=>[displaySku(r.sku),r.nama,r.wms,r.total,r.actual,r.previous,r.change,r.internalDelta,r.afterInternal,r.remaining,r.status])),day+' '+mon);
    x.utils.book_append_sheet(wb,makeNeatWorksheet(['SKU','Produk Name','Stock WMS'],s.wms.rows.map(r=>[r.sku,r.nama,r.qty])),'WMS'+suffix);
    if(c.unresolved.length)x.utils.book_append_sheet(wb,makeNeatWorksheet(['SKU','Produk Name','Qty'],c.unresolved.map(r=>[r.sku,r.nama,r.qty])),'WMS BELUM MAPPING');
  }
  x.utils.book_append_sheet(wb,physical,'FISIK'+suffix);
  if(final&&(s.adjustments||[]).length)x.utils.book_append_sheet(wb,makeNeatWorksheet(['Waktu','SKU','Produk','Warehouse','Lokasi','Tujuan','Stok Awal','Koreksi','Stok Akhir','Alasan','PIC','ID'],s.adjustments.map(r=>[r.at,r.sku,r.nama,r.warehouse,r.lok,r.destination||'',r.before,r.delta,r.after,r.reason,r.actor,r.id])),'ADJUSTMENT');
  x.writeFile(wb,final?'STOK HARIAN SCARLETT '+day+' '+longMonths[Number(month)-1]+' '+year+'.xlsx':'Stock Scarlett '+day+' '+mon+' '+year+'.xlsx');
}
const label=(v:any)=>normalizedName(v).replace(/[^A-Z0-9]/g,'');
const aliases={sku:['SKU','SKUCODE','PRODUCTSKU','KODEBARANG','KODEPRODUK','ITEMCODE'],nama:['PRODUCTNAME','PRODUKNAME','NAMAPRODUK','NAMABARANG','PRODUCT','ITEMNAME','PRODUCTDESCRIPTION'],lok:['LOCATION','LOKASI','LOCATIONCODE','RAK'],dus:['DUS','CTN','CARTON','KARTON'],pcs:['PCS','QTYPCS','LOOSEPCS','SATUAN'],stdCtn:['STDCTN','STANDARCTN','STANDARISI','ISIKARTON'],qty:['STOCKQTY','STOCKWMS','STOKWMS','QTY','TOTALSTOCK','STOCK','INHAND','INHANDQTY','ONHAND','ONHANDQTY','TOTALQTY','QUANTITY','TOTAL']};
function parseRows(rows:any[][],kind:'count'|'wms'){
  for(let i=0;i<Math.min(rows.length,40);i++){
    const headers=rows[i].map(label);
    const ix=Object.fromEntries(Object.entries(aliases).map(([k,v])=>[k,headers.findIndex(h=>v.includes(h))]));
    if((ix.sku<0&&ix.nama<0)||(kind==='count'?(ix.lok<0||ix.pcs<0):ix.qty<0))continue;
    const result:any[]=[];
    for(let j=i+1;j<rows.length;j++){
      const row=rows[j],get=(k:string)=>ix[k]<0?'':row[ix[k]];
      const sku=String(get('sku')??'').trim(),nama=String(get('nama')??'').trim();
      if(!sku&&!nama)continue;
      if(!sku&&/^(GRAND TOTAL|TOTAL|SUBTOTAL)$/i.test(nama))continue;
      try{
        if(kind==='count')result.push({sku,nama,lok:String(get('lok')??'').trim(),dus:integerCell(get('dus')),pcs:integerCell(get('pcs')),stdCtn:integerCell(get('stdCtn'))??0});
        else{const qty=integerCell(get('qty'));if(qty===null)throw new Error('Qty kosong');result.push({sku,nama,qty});}
      }catch(e){throw new Error('Baris Excel '+(j+1)+': '+(e as Error).message);}
    }
    if(result.length)return result;
  }
  throw new Error('Header tidak dikenali. LT1 memerlukan SKU/Nama, Lokasi, PCS. WMS memerlukan SKU/Nama dan Qty.');
}
function pickSheetInline(root: HTMLElement, sheetNames: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    let resolved = false;
    const finish = (v: string | null) => {
      if (resolved) return;
      resolved = true;
      resolve(v);
    };
    const mounted = openInlineFormPanel({
      anchor: root.querySelector('#cc-import')?.closest<HTMLElement>('.card') || root.querySelector('#cc-wms-preview')?.closest<HTMLElement>('.card') || root,
      fallbackContainer: root,
      groupScope: root,
      panelKey: 'cc-sheet-picker',
      mode: 'block',
      title: 'Pilih Sheet File Excel',
      subtitle: 'File Excel berisi lebih dari satu sheet. Pilih sheet yang akan diimpor.',
      fieldLabel: 'Nama Sheet',
      fieldType: 'select',
      initialValue: sheetNames[0] || '',
      options: sheetNames.map((n) => ({ value: n, label: n })),
      required: true,
      confirmLabel: 'Gunakan Sheet Ini',
      onSubmit: (val) => finish(val),
      onCancel: () => finish(null),
    });
    if (!mounted) finish(null);
  });
}

async function importRows(root:HTMLElement,file:File|undefined,paste:string,kind:'count'|'wms'){
  if(paste.trim())return parseRows(paste.trim().split(/\r?\n/).map(r=>r.split('\t')),kind);
  if(!file)throw new Error('Pilih file Excel/CSV atau paste dari Excel.');
  const x=xlsx(),wb=x.read(await file.arrayBuffer(),{type:'array'});
  const sheet=wb.SheetNames.length===1?wb.SheetNames[0]:await pickSheetInline(root,wb.SheetNames);
  if(!sheet)return null;
  if(!wb.Sheets[sheet])throw new Error('Sheet tidak ditemukan.');
  return parseRows(x.utils.sheet_to_json(wb.Sheets[sheet],{header:1,raw:true,defval:''}),kind);
}
let lastId='',generation=0;
let retained:{id:string;version:number;counts:any[]}|null=null;
export function renderCombinedCycleCount(root:HTMLElement){
  const token=++generation;
  let data:any=null,history:any[]=[],warehouses:any[]=[],offset=0,more=false;
  let tab='count',query='',page=0,onlyDiff=false,busy=false,dirty=false;
  let draft:any[]=[],preview:any[]|null=null,live:any=null,selectedSku='';
  const current=()=>token===generation&&root.isConnected&&appState.currentTab==='combinedcyclecount';
  const el=(id:string)=>root.querySelector('#'+id) as HTMLInputElement;
  function error(e:any){showToast(e?.message||String(e),'err');}
  function remember(){if(data)retained={id:data.session.id,version:data.version,counts:draft.map(r=>({...r}))};dirty=true;}
  function adopt(d:any){data=d;lastId=d.session.id;draft=d.session.counts.map(r=>({...r}));retained=null;dirty=false;}
  async function list(){const r=await api('?offset='+offset);history=r.items;more=r.hasMore;}
  async function open(id:string){const d=await api('/'+encodeURIComponent(id));const saved=retained;adopt(d);if(saved?.id===id&&saved.version===d.version&&!d.session.locked){draft=saved.counts;remember();}tab=d.session.wms?'compare':d.session.locked?'physical':'count';page=0;query='';preview=null;live=null;}
  async function action(action:string,extra:any={}){const d=await api('/'+encodeURIComponent(data.session.id),{version:data.version,action,...extra});adopt(d);await list();draw();}
  async function run(fn:()=>any){if(busy)return;busy=true;root.setAttribute('aria-busy','true');try{await fn();}catch(e){error(e);}finally{busy=false;root.removeAttribute('aria-busy');}}
  function bind(id:string,fn:()=>any){const b=el(id);if(b)b.onclick=()=>void run(fn);}
  async function guardDraft(){
    if(!dirty)return true;
    return confirmActionModal({
      title:'Perubahan Hitungan Belum Disimpan',
      message:'Hitungan LT1 belum disimpan. Tinggalkan perubahan yang belum tersimpan?',
      impact:'Perubahan sementara pada sesi ini tidak akan tersimpan ke server jika Anda melanjutkan.',
      impactTone:'warn',
      confirmLabel:'Tinggalkan Perubahan',
      danger:true,
    });
  }
  function qty(r:any){return countPieces({...r,mode:data.session.mode,cartonsCoveredElsewhere:data.session.covered});}
  function options(re:RegExp){return warehouses.filter(w=>re.test(w.nama)||re.test(w.id)).map(w=>'<option value="'+H(w.id)+'">'+H(w.nama)+'</option>').join('');}
  function searchRows(rows:any[],predicate=(r:any)=>true){return rows.filter(r=>predicate(r)&&normalizedName([r.sku,r.nama,r.lok].join(' ')).includes(normalizedName(query)));}
  function pager(total:number){return '<div class="toolbar"><div class="search-wrap"><input id="cc-search" type="search" class="input" placeholder="Cari SKU, produk, lokasi…" value="'+E(query)+'"></div><div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">'+button('cc-search-btn','Cari')+button('cc-page-prev','‹',false,page===0)+button('cc-page-next','›',false,(page+1)*100>=total)+'<span class="muted" style="font-size:12.5px">'+H(total)+' baris · Hal. '+(page+1)+'</span></div></div>';}
  function draw(){
    if(!current())return;
    let html=pageHeaderHtml('Cycle Count · Gudang Baru + GP1','Alur terpadu: 1. Hitung LT1 · 2. Kirim Excel fisik · 3. Upload WMS · 4. Compare dan koreksi.');
    html+='<div class="card"><div class="card-header"><h2 class="card-title">Buka atau Mulai Sesi Cycle Count</h2></div><div class="form-grid"><label class="field">Tanggal laporan<input class="input" type="date" id="cc-date" value="'+todayISO()+'"></label><label class="field">Gudang Baru<select class="input" id="cc-gb">'+options(/GUDANG\s*BARU/i)+'</select></label><label class="field">GP1<select class="input" id="cc-gp">'+options(/GP\s*1\b/i)+'</select></label><label class="field">Cara hitung LT1<select id="cc-mode" class="input"><option value="loose">PCS saja (format Excel existing)</option><option value="full">Semua dus dan PCS</option></select></label><label style="display:inline-flex;align-items:flex-start;gap:8px;font-size:12.5px;color:var(--text-muted);cursor:pointer"><input type="checkbox" id="cc-covered" style="margin-top:2px"> <span>Untuk PCS saja: dus sudah tercatat di sumber stok lain / di luar cakupan</span></label><div>'+button('cc-create','Mulai / Buka Sesi',true)+'</div></div></div>';
    html+='<div class="card"><div class="toolbar"><label>Riwayat tanggal</label><select id="cc-history" class="input"><option value="">Pilih sesi</option>'+history.map(r=>'<option value="'+H(r.id)+'" '+(r.id===lastId?'selected':'')+'>'+H(r.date+' · '+r.status)+'</option>').join('')+'</select>'+button('cc-open','Buka')+button('cc-hprev','‹',false,offset===0)+button('cc-hnext','›',false,!more)+'</div></div>';
    if(data){
      const s=data.session,p=data.physical,c=data.comparison;
      const done=draft.filter(r=>qty(r)!==null).length;
      html+='<div class="card"><h2>'+H(s.date)+' · '+H(s.status)+'</h2><p>Snapshot All Stock: '+H(new Date(s.snapshot.at).toLocaleString('id-ID',{timeZone:'Asia/Jakarta'}))+' WIB · LT1 '+done+'/'+draft.length+' baris</p><div class="seg-group" role="tablist">'+[['count','1. Hitungan LT1'],['physical','2. Stock Fisik'],['wms','3. Upload WMS'],['compare','4. Compare & Adjustment']].map(([id,title])=>'<button type="button" data-tab-cc="'+id+'" class="seg-btn '+(tab===id?'active':'')+'">'+H(title)+'</button>').join('')+'</div></div>';
      if(tab==='count'){
        html+='<div class="card"><h2>Hitungan LT1</h2><p>Qty kosong = belum dihitung. Isi 0 jika stok memang kosong. Metode: '+H(s.mode==='loose'?'PCS saja':'Dus × STD CTN + PCS')+'.</p>';
        if(!s.locked){
          html+='<div class="toolbar">'+button('cc-refresh','Refresh All Stock')+button('cc-template','Download Template')+button('cc-save','Simpan Hitungan',true)+'</div><div class="form-grid"><label class="field">Import Excel / CSV<input type="file" id="cc-file" accept=".xlsx,.xls,.csv"></label><label class="field">Atau paste tabel Excel (dengan header)<textarea class="input" id="cc-paste" rows="3"></textarea></label>'+button('cc-import','Gabungkan Hitungan')+'</div>';
          html+='<div class="form-grid"><label class="field">SKU / nama produk<input id="cc-add-sku" class="input" list="cc-products"></label><datalist id="cc-products">'+s.snapshot.master.map(r=>'<option value="'+E(displaySku(r.sku)||r.nama)+'">'+H(r.nama)+'</option>').join('')+'</datalist><label class="field">Lokasi LT1<input class="input" id="cc-add-lok"></label>'+button('cc-add','Tambah Baris')+'</div>';
        }
        const indexed=draft.map((r,i)=>({...r,i})),rows=searchRows(indexed);
        html+=pager(rows.length)+table(['SKU','Produk Name','Location','DUS','PCS','TOTAL STOCK','STD CTN',''],rows.slice(page*100,page*100+100).map(r=>[E(displaySku(r.sku)),H(r.nama),H(r.lok),...['dus','pcs'].map(k=>s.locked?N(r[k]):'<input class="input" type="number" min="0" step="1" style="width:90px" data-ci="'+r.i+'" data-field="'+k+'" value="'+E(r[k])+'">'),'<span data-total="'+r.i+'">'+N(qty(r))+'</span>',s.locked?N(r.stdCtn):'<input class="input" type="number" min="0" step="1" style="width:90px" data-ci="'+r.i+'" data-field="stdCtn" value="'+E(r.stdCtn)+'">',s.locked?'':'<button type="button" class="btn btn-sm" data-zero="'+r.i+'">0</button> <button type="button" class="btn btn-sm" data-remove="'+r.i+'">Hapus</button>']));
        if(!s.locked)html+='<p>'+H(dirty?'Ada perubahan belum disimpan.':'Data hitungan tersimpan di server.')+'</p>';
        html+='</div>';
      }
      if(tab==='physical'){
        html+='<div class="card"><h2>Stock Fisik Gabungan</h2><p>Gudang Baru + GP1 LT2 &amp; LT3 dari All Stock. LT1 berasal dari hitungan harian.</p>';
        if(!s.locked){
          html+='<div class="toolbar">'+button('cc-preview','Simpan & Refresh Rekap',true)+button('cc-lock','Kunci & Download Excel',true)+'</div>';
          if(p.issues.length)html+='<h3>Data perlu diperiksa</h3>'+table(['Masalah','SKU','Lokasi'],p.issues.slice(0,100).map(r=>[H(r.code),H(r.sku),H(r.lok)]));
          html+='<details><summary>Mapping lokasi (jika diperlukan)</summary><p>Format tiga kolom: warehouse, lokasi, area. Warehouse: gudangBaru/gp1. Area: gudangBaru/lt1/lt2/lt3/exclude.</p><textarea class="input" id="cc-mapping" rows="5">'+H(s.mappings.map(m=>[m.warehouse,m.lok,m.area].join('\t')).join('\n'))+'</textarea>'+button('cc-mapping-save','Simpan Mapping')+'</details>';
        }else{
          html+='<div class="toolbar">'+button('cc-export','Download Stock Fisik Excel',true)+(s.status!=='FINAL'&&!s.wms?button('cc-sent','Tandai Sudah Dikirim'):'')+(s.status!=='FINAL'&&!(s.adjustments||[]).length?button('cc-revise','Revisi Laporan'):'')+'</div><p>Snapshot fisik versi '+s.locked.version+' terkunci. Data tidak akan berubah ketika stok aktif bergerak.</p>';
        }
        const rows=searchRows(p.report);
        html+=pager(rows.length)+table(['Produk Name','Gudang Baru','LT2 & LT3','LT1','TOTAL'],rows.slice(page*100,page*100+100).map(r=>[H(r.nama),N(r.gudangBaru),N(r.lt2+r.lt3),r.incomplete?'Belum dihitung':N(r.lt1),N(r.total)]))+'</div>';
      }
      if(tab==='wms'){
        html+='<div class="card"><h2>Upload Stock WMS dari Atasan</h2>';
        if(!s.locked)html+='<p>Kunci dan download laporan fisik terlebih dahulu.</p>';
        else if(s.status==='FINAL')html+='<p>Sesi telah difinalisasi.</p>';
        else{
          html+='<div class="form-grid"><label class="field">File WMS<input type="file" id="cc-file" accept=".xlsx,.xls,.csv"></label><label class="field">Atau paste dari Excel (dengan header)<textarea id="cc-paste" class="input" rows="4"></textarea></label>'+button('cc-wms-preview','Preview WMS',true)+'</div>';
          if(preview)html+='<p>'+preview.length+' baris · Total '+N(preview.reduce((a,r)=>a+r.qty,0))+' PCS</p>'+table(['SKU','Produk','Qty'],preview.slice(0,10).map(r=>[H(r.sku),H(r.nama),N(r.qty)]))+'<div class="form-grid"><label class="field">Cut-off WMS (WIB)<input class="input" id="cc-cutoff" type="datetime-local" value="'+E(s.wms?.cutoff||'')+'"></label><label><input type="checkbox" id="cc-ack"> Cakupan Gudang Baru + GP1, satuan PCS, kondisi stok dan waktu cut-off sudah sesuai / direkonsiliasi.</label>'+button('cc-wms-save','Simpan & Compare',true)+'</div>';
          if(s.wms)html+='<p>WMS aktif: '+H(s.wms.cutoff)+' WIB · Upload ulang menggantikan pembanding, bukan menambah qty.</p>';
        }
        html+='</div>';
      }
      if(tab==='compare'){
        html+='<div class="card"><h2>Hasil Compare</h2>';
        if(!c)html+='<p>Menunggu file WMS dari atasan.</p>';
        else{
          const rows=searchRows(data.reconciled,(r)=>!onlyDiff||r.actual!==0);
          html+='<div class="kpi-grid">'+[['SKU Match',c.match+'/'+c.compared],['Net Selisih',N(c.net)],['Gross Selisih',N(c.gross)],['Belum Mapping WMS',c.unresolved.length]].map(([k,v])=>'<div class="kpi-card"><div class="kpi-label">'+H(k)+'</div><div class="kpi-value num">'+H(v)+'</div></div>').join('')+'</div><p>Selisih awal = fisik − WMS. Koreksi internal hanya memengaruhi stok otomatis yang benar-benar dikoreksi. Hasil fisik LT1 tetap.</p><div class="toolbar"><label><input id="cc-diff" type="checkbox" '+(onlyDiff?'checked':'')+'> Hanya selisih</label>'+button('cc-export-final','Download Laporan Final',true)+(s.status!=='FINAL'?button('cc-final','Finalisasi'):'')+'</div>'+pager(rows.length)+table(['SKU','Produk','WMS','Fisik','Selisih Awal','Sebelumnya','Perubahan','Koreksi Internal','Sisa Selisih*','Status','Action'],rows.slice(page*100,page*100+100).map(r=>[E(displaySku(r.sku)),H(r.nama),N(r.wms),N(r.total),N(r.actual),N(r.previous),N(r.change),N(r.internalDelta),N(r.remaining),badge(r.status),s.status==='FINAL'?'':'<button type="button" class="btn btn-sm" data-adjust-sku="'+E(r.sku)+'">Detail / Koreksi</button>']));
          html+='<p>*Sisa selisih menggunakan snapshot WMS pembanding. Bukan verifikasi adjustment eksternal.</p>';
          if(c.unresolved.length)html+='<h3>Produk WMS belum terpetakan</h3>'+table(['SKU','Produk','Qty'],c.unresolved.slice(0,100).map(r=>[H(r.sku),H(r.nama),N(r.qty)]));
          if(live)html+='<div class="card"><h3>Koreksi lokasi · '+H(selectedSku)+'</h3><p>Gunakan hasil pengecekan fisik lokasi terbaru. Adjustment mengubah Stok Aktif, bukan WMS eksternal. SKU dengan batch aktif memerlukan transaksi batch melalui modul existing.</p><div class="form-grid"><label class="field">Lokasi / stok terbaru<select id="cc-adjust-row" class="input">'+live.rows.map((r,i)=>'<option value="'+i+'">'+H(r.warehouseId+' · '+r.lok+' · '+r.qty+' PCS')+'</option>').join('')+'</select></label><label class="field">Stok fisik terverifikasi / target saldo lokasi asal<input id="cc-adjust-target" class="input" type="number" min="0" step="1" value="'+E(live.rows[0]?.qty)+'"></label><label class="field">Lokasi tujuan (opsional untuk transfer satu gudang)<input id="cc-adjust-dest" class="input" list="cc-dests"><datalist id="cc-dests">'+live.locations.map(r=>'<option value="'+E(r.lok)+'">'+H(r.warehouseId)+'</option>').join('')+'</datalist></label><label class="field">Alasan koreksi<input id="cc-adjust-reason" class="input" placeholder="Hasil verifikasi fisik"></label>'+button('cc-adjust-save','Terapkan Koreksi',true,!live.rows.length)+'</div></div>';
          if((s.adjustments||[]).length)html+='<h3>Riwayat Adjustment</h3>'+table(['SKU','Lokasi','Tujuan','Sebelum','Koreksi','Sesudah','Alasan'],s.adjustments.map(r=>[H(r.sku),H(r.lok),H(r.destination||''),N(r.before),N(r.delta),N(r.after),H(r.reason)]));
        }
        html+='</div>';
      }
    }
    root.innerHTML=html;
    bind('cc-create',async()=>{if(!(await guardDraft()))return;const date=el('cc-date').value,mode=el('cc-mode').value,covered=el('cc-covered').checked;const confirmCurrentSnapshot=date!==todayISO()&&(await confirmActionModal({title:'Konfirmasi Snapshot Tanggal Berbeda',message:'Tanggal laporan ('+date+') berbeda dari hari ini. Gunakan snapshot stok saat ini untuk tanggal laporan tersebut?',impact:'Snapshot stok saat ini akan dijadikan acuan pembanding sesi Cycle Count ini.',impactTone:'warn',confirmLabel:'Gunakan Snapshot Saat Ini'}));if(date!==todayISO()&&!confirmCurrentSnapshot)return;adopt(await api('',{date,gbId:el('cc-gb').value,gpId:el('cc-gp').value,mode,covered,confirmCurrentSnapshot}));tab=data.session.wms?'compare':data.session.locked?'physical':'count';page=0;query='';preview=null;live=null;await list();draw();});
    bind('cc-open',async()=>{if(el('cc-history').value&&(await guardDraft())){await open(el('cc-history').value);draw();}});
    bind('cc-hprev',async()=>{offset=Math.max(0,offset-50);await list();draw();});
    bind('cc-hnext',async()=>{if(more){offset+=50;await list();draw();}});
    if(!data)return;
    root.querySelectorAll<HTMLButtonElement>('[data-tab-cc]').forEach(b=>b.onclick=()=>{tab=b.dataset.tabCc!;query='';page=0;draw();});
    bind('cc-search-btn',()=>{query=el('cc-search').value;page=0;draw();});
    bind('cc-page-prev',()=>{page=Math.max(0,page-1);draw();});
    bind('cc-page-next',()=>{page++;draw();});
    const diff=el('cc-diff');if(diff)diff.onchange=()=>{onlyDiff=diff.checked;page=0;draw();};
    bind('cc-save',()=>action('counts',{counts:draft}));
    bind('cc-preview',()=>action('counts',{counts:draft}));
    bind('cc-refresh',async()=>{if(dirty)await action('counts',{counts:draft});const confirmed=data.session.date===todayISO()||(await confirmActionModal({title:'Refresh All Stock',message:'Tanggal sesi berbeda dari hari ini. Gunakan posisi stok aktif saat ini?',impact:'Snapshot All Stock sesi akan diperbarui mengikuti posisi stok aktif saat ini.',impactTone:'warn',confirmLabel:'Refresh Stok'}));if(confirmed)await action('refresh',{confirmCurrentSnapshot:true});});
    bind('cc-lock',async()=>{if(dirty)await action('counts',{counts:draft});await action('lock');reportExport(data);});
    bind('cc-mapping-save',async()=>{if(dirty)throw new Error('Simpan hitungan LT1 terlebih dahulu.');await action('mapping',{mappings:el('cc-mapping').value.split(/\r?\n/).filter(v=>v.trim()).map(v=>{const [warehouse,lok,area]=v.split('\t');return {warehouse,lok,area};})});});
    bind('cc-export',()=>reportExport(data));
    bind('cc-export-final',()=>reportExport(data,true));
    bind('cc-sent',()=>action('sent'));
    bind('cc-revise',async()=>{if(await confirmActionModal({title:'Buat Revisi Laporan',message:'Buat revisi baru untuk laporan Cycle Count ini?',impact:'Versi laporan awal dan snapshot WMS sebelumnya tetap tersimpan dalam histori.',confirmLabel:'Buat Revisi'}))await action('revise');});
    bind('cc-final',async()=>{if(await confirmActionModal({title:'Finalisasi Sesi Cycle Count',message:'Finalisasi sesi Cycle Count ini sekarang?',impact:'Sesi akan dikunci menjadi FINAL. Selisih yang belum selesai tetap tercatat dalam laporan.',impactTone:'warn',confirmLabel:'Finalisasi'}))await action('final',{allowIncomplete:true});});
    root.querySelectorAll<HTMLInputElement>('[data-ci]').forEach(input=>input.oninput=()=>{const i=Number(input.dataset.ci);draft[i][input.dataset.field!]=input.value===''?null:Number(input.value);remember();const total=root.querySelector('[data-total="'+i+'"]');if(total)total.textContent=qty(draft[i])===null?'—':String(qty(draft[i]));});
    root.querySelectorAll<HTMLButtonElement>('[data-zero]').forEach(b=>b.onclick=()=>{const r=draft[Number(b.dataset.zero)];r.dus=0;r.pcs=0;remember();draw();});
    root.querySelectorAll<HTMLButtonElement>('[data-remove]').forEach(b=>b.onclick=()=>{draft.splice(Number(b.dataset.remove),1);remember();draw();});
    bind('cc-add',()=>{const v=el('cc-add-sku').value,lok=el('cc-add-lok').value.trim();const p=resolveProduct(data.session.snapshot.master,{sku:v,nama:v});if(!p||!lok)throw new Error('Produk atau lokasi belum valid.');const r={...p,lok,dus:null,pcs:null,stdCtn:p.stdCtn||0};if(draft.some(x=>countKey(x)===countKey(r)))throw new Error('SKU/lokasi sudah ada.');draft.push(r);remember();draw();});
    bind('cc-template',()=>{const x=xlsx(),wb=x.utils.book_new();x.utils.book_append_sheet(wb,makeNeatWorksheet(['SKU','Produk Name','Location','DUS','PCS','TOTAL STOCK','STD CTN'],draft.map(r=>[displaySku(r.sku),r.nama,r.lok,null,null,null,r.stdCtn])),'LT1');x.writeFile(wb,'Template Hitungan LT1.xlsx');});
    bind('cc-import',async()=>{const incoming=await importRows(root,el('cc-file').files?.[0],el('cc-paste').value,'count');if(!incoming)return;const merged=new Map(draft.map(r=>[countKey(r),r]));const seen=new Set();for(const r of incoming){const p=resolveProduct(data.session.snapshot.master,r);if(!p)throw new Error('Produk tidak terpetakan: '+(r.sku||r.nama));const line={...r,...p,stdCtn:r.stdCtn||p.stdCtn||0};const key=countKey(line);if(seen.has(key))throw new Error('Duplikat SKU/lokasi dalam file: '+p.sku+' '+r.lok);seen.add(key);merged.set(key,line);}draft=[...merged.values()];remember();await action('counts',{counts:draft});});
    bind('cc-wms-preview',async()=>{const rows=await importRows(root,el('cc-file').files?.[0],el('cc-paste').value,'wms');if(!rows)return;preview=rows;draw();});
    bind('cc-wms-save',async()=>{await action('wms',{rows:preview,cutoff:el('cc-cutoff').value,acknowledged:el('cc-ack').checked});preview=null;tab='compare';draw();});
    root.querySelectorAll<HTMLButtonElement>('[data-adjust-sku]').forEach(b=>b.onclick=()=>void run(async()=>{selectedSku=b.dataset.adjustSku!;live=await api('/'+encodeURIComponent(data.session.id)+'/live?sku='+encodeURIComponent(selectedSku));draw();}));
    const adj=el('cc-adjust-row');if(adj)adj.onchange=()=>{el('cc-adjust-target').value=String(live.rows[Number(adj.value)].qty);};
    bind('cc-adjust-save',async()=>{const r=live.rows[Number(el('cc-adjust-row').value)],target=integerCell(el('cc-adjust-target').value),destination=el('cc-adjust-dest').value.trim(),reason=el('cc-adjust-reason').value.trim();if(!r||target===null||!reason)throw new Error('Lokasi, target stok, dan alasan wajib diisi.');const ok=await confirmActionModal({title:'Konfirmasi Adjustment Stok',message:'Koreksi '+r.lok+': '+r.qty+' → '+target+' PCS'+(destination?' · tujuan '+destination:'')+'?\nAlasan: '+reason,impact:'Stok Aktif gudang internal akan diperbarui sesuai target adjustment. Data WMS eksternal tidak berubah.',impactTone:'warn',confirmLabel:'Terapkan Koreksi'});if(!ok)return;await action('adjust',{adjustment:{warehouseId:r.warehouseId,key:r.key,expected:r.qty,target,destination,reason,revision:live.revision}});live=null;draw();showToast('Adjustment tersimpan dan Stok Aktif diperbarui.','ok');});
  }
  root.innerHTML='<div class="card">Memuat Cycle Count…</div>';
  let liveRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  const onDomainSync = (ev: Event) => {
    const detail = (ev as CustomEvent<{ domain?: string }>).detail;
    if (!detail || detail.domain !== 'cycle_count') return;
    if (appState.currentTab !== 'combinedcyclecount' || !document.body.contains(root)) {
      window.removeEventListener('scarlett:domain-sync', onDomainSync);
      return;
    }
    if (dirty) return; // Never overwrite unsaved LT1 draft edits
    if (liveRefreshTimer) clearTimeout(liveRefreshTimer);
    liveRefreshTimer = setTimeout(() => {
      liveRefreshTimer = null;
      if (appState.currentTab !== 'combinedcyclecount' || dirty) return;
      void run(async () => {
        await list();
        if (data?.session?.id) await open(data.session.id);
        draw();
      });
    }, 350);
  };
  window.addEventListener('scarlett:domain-sync', onDomainSync);
  void run(async()=>{const w=await api('/warehouses');warehouses=w.warehouses;await list();if(lastId)await open(lastId);else if(history[0]?.date===todayISO())await open(history[0].id);draw();});
}

import { appState } from '../state/store.ts';
import { esc, todayISO } from '../utils/format.ts';
import { integerCell, displaySku, normalizedName } from '../core/combinedCycleReconciliation.ts';
import { makeNeatWorksheet } from '../services/xlsxService.ts';
import { showToast } from '../ui/feedback.ts';

const endpoint='/api/warehouse/combined-cycle-count';
async function api(path='',body?:unknown){
  const headers:Record<string,string>={'X-Requested-With':'XMLHttpRequest'};
  if(appState.appAuthToken)headers['X-App-Auth']=appState.appAuthToken;
  if(appState.pinSessionToken)headers['X-Pin-Token']=appState.pinSessionToken;
  if(body!==undefined)headers['Content-Type']='application/json';
  const res=await fetch(endpoint+path,{credentials:'include',method:body===undefined?'GET':'POST',headers,body:body===undefined?undefined:JSON.stringify(body)});
  const data=await res.json();
  if(!res.ok)throw new Error(data.error||'Permintaan gagal');
  return data;
}
const h=esc;
const n=(x:any)=>x===null||x===undefined?'':h(x);
const table=(headers:string[],rows:string[][])=>'<div class="table-wrap" style="max-height:480px;overflow:auto"><table><thead><tr>'+headers.map(x=>'<th>'+h(x)+'</th>').join('')+'</tr></thead><tbody>'+rows.map(row=>'<tr>'+row.map(x=>'<td>'+x+'</td>').join('')+'</tr>').join('')+'</tbody></table></div>';
const btn=(id:string,label:string,primary=false)=>'<button type="button" class="btn '+(primary?'btn-primary':'')+'" id="'+id+'">'+h(label)+'</button>';
const months=['JAN','FEB','MAR','APR','MEI','JUN','JUL','AGU','SEP','OKT','NOV','DES'];
const longMonths=['JANUARI','FEBRUARI','MARET','APRIL','MEI','JUNI','JULI','AGUSTUS','SEPTEMBER','OKTOBER','NOVEMBER','DESEMBER'];
function exportReport(data:any,final=false){
  if(!window.XLSX)throw new Error('Library Excel belum tersedia.');
  const x=window.XLSX,s=data.session,parts=s.date.split('-'),day=parts[2],mon=months[Number(parts[1])-1],suffix=day+mon;
  const wb=x.utils.book_new();
  const rows=s.locked.rows.map(r=>[r.nama,r.gudangBaru,r.lt2+r.lt3,r.lt1,r.total]);
  const ws=makeNeatWorksheet(['Produk Name','Gudang Baru','LT2 & LT3','LT1','TOTAL'],rows);
  ws['!cols']=[{wch:75},{wch:16},{wch:16},{wch:12},{wch:14}];
  for(let i=0;i<rows.length;i++){const cell=ws['E'+(i+2)];cell.f='SUM(B'+(i+2)+':D'+(i+2)+')';}
  if(final){
    const c=data.comparison;
    x.utils.book_append_sheet(wb,makeNeatWorksheet(['SKU','Nama Produk','Stock WMS','Stock Fisik','Selisih Aktual','Selisih Sebelumnya','Perubahan Selisih','Status'],c.rows.map(r=>[displaySku(r.sku),r.nama,r.wms,r.total,r.actual,r.previous,r.change,r.status])),day+' '+mon);
    x.utils.book_append_sheet(wb,makeNeatWorksheet(['SKU','Produk Name','Stock WMS'],s.wms.rows.map(r=>[r.sku,r.nama,r.qty])),'WMS'+suffix);
  }
  x.utils.book_append_sheet(wb,ws,'FISIK'+suffix);
  x.writeFile(wb,final?'STOK HARIAN SCARLETT '+day+' '+longMonths[Number(parts[1])-1]+' '+parts[0]+'.xlsx':'Stock Scarlett '+day+' '+mon+' '+parts[0]+'.xlsx');
}
async function readFile(file:File){
  if(!window.XLSX)throw new Error('Library Excel belum tersedia.');
  const x=window.XLSX,wb=x.read(await file.arrayBuffer(),{type:'array'});
  const sheet=wb.SheetNames.length===1?wb.SheetNames[0]:window.prompt('Nama sheet: '+wb.SheetNames.join(', '),wb.SheetNames[0]);
  if(!sheet||!wb.Sheets[sheet])throw new Error('Sheet tidak ditemukan.');
  return x.utils.sheet_to_json(wb.Sheets[sheet],{header:1,raw:true,defval:''}) as any[][];
}
function findHeader(rows:any[][],groups:string[][]){
  for(let i=0;i<Math.min(rows.length,30);i++){
    const labels=rows[i].map(x=>normalizedName(x).replace(/[^A-Z0-9]/g,''));
    const indexes=groups.map(g=>labels.findIndex(l=>g.includes(l)));
    if(indexes.every(x=>x>=0))return {i,indexes};
  }
  throw new Error('Header tidak dikenali. Gunakan template atau paste dengan nama kolom yang sesuai.');
}
let activeId='';
let generation=0;
export function renderCombinedCycleCount(root:HTMLElement){
  const token=++generation;
  let data:any=null,offset=0,history:any[]=[];
  let draftCounts:any[]=[];
  let busy=false;
  const current=()=>token===generation&&root.isConnected&&appState.currentTab==='combinedcyclecount';
  const el=(id:string)=>root.querySelector('#'+id) as HTMLInputElement;
  const err=(e:any)=>showToast(e?.message||String(e),'err');
  async function run(fn:()=>Promise<void>){if(busy)return;busy=true;try{await fn();}catch(e){err(e);}finally{busy=false;}}
  async function list(){const r=await api('?offset='+offset);history=r.items;return r.hasMore;}
  let more=false;
  async function load(id:string){data=await api('/'+encodeURIComponent(id));activeId=id;draftCounts=data.session.counts.map(r=>({...r}));}
  async function action(action:string,extra:any={}){
    if(!data)return;
    data=await api('/'+encodeURIComponent(data.session.id),{version:data.version,action,...extra});
    draftCounts=data.session.counts.map(r=>({...r}));more=await list();draw();
  }
  function bind(id:string,fn:()=>any){const b=el(id);if(b)b.onclick=()=>{void run(async()=>{await fn();});};}
  let page=0,search='';
  function draw(){
    if(!current())return;
    const wh=appState.W.list;
    const opts=(re:RegExp)=>wh.map(w=>'<option value="'+h(w.id)+'" '+(re.test(w.nama)||re.test(w.id)?'selected':'')+'>'+h(w.nama)+'</option>').join('');
    let html='<div class="card"><h2>Cycle Count Gudang Baru + GP1</h2><p>Gudang Baru dan GP1 LT2 &amp; LT3 otomatis dari All Stock. Hitung LT1, unduh laporan fisik, lalu upload WMS dari atasan.</p><div class="form-grid"><label class="field">Tanggal<input class="input" type="date" id="cc-date" value="'+todayISO()+'"></label><label class="field">Gudang Baru<select class="input" id="cc-gb">'+opts(/GUDANG\s*BARU/i)+'</select></label><label class="field">GP1<select class="input" id="cc-gp">'+opts(/GP\s*1\b/i)+'</select></label><label class="field">Metode LT1<select id="cc-mode" class="input"><option value="loose">PCS saja (sesuai laporan)</option><option value="full">DUS × STD CTN + PCS</option></select></label><label><input type="checkbox" id="cc-covered"> Stok dus sudah tercakup di sumber lain atau di luar cakupan</label>'+btn('cc-create','Mulai / Buka Sesi',true)+'</div></div>';
    html+='<div class="card"><h2>Riwayat Cycle Count</h2><div class="toolbar"><select id="cc-history" class="input"><option value="">Pilih sesi</option>'+history.map(r=>'<option value="'+h(r.id)+'" '+(r.id===activeId?'selected':'')+'>'+h(r.date+' · '+r.status)+'</option>').join('')+'</select>'+btn('cc-open','Buka')+btn('cc-prev','Sebelumnya')+btn('cc-next','Berikutnya')+'</div></div>';
    if(data){
      const s=data.session,p=data.physical,c=data.comparison;
      html+='<div class="card"><h2>'+h(s.date)+' · '+h(s.status)+'</h2><p>Snapshot All Stock: '+h(new Date(s.snapshot.at).toLocaleString('id-ID',{timeZone:'Asia/Jakarta'}))+' WIB · Versi '+data.version+'</p>';
      if(!s.locked){
        html+='<div class="toolbar">'+btn('cc-refresh','Refresh All Stock')+btn('cc-lock','Simpan & Kunci Stock Fisik',true)+'</div><p>Metode: '+h(s.mode==='loose'?'PCS saja':'Full Count')+' · '+draftCounts.filter(r=>r.pcs!==null&&(s.mode==='loose'||r.dus!==null)).length+'/'+draftCounts.length+' baris diisi. Simpan hitungan sebelum mengunci.</p>';
        if(p.issues.length){
          html+='<h3>Data perlu diperiksa</h3>'+table(['Masalah','SKU','Lokasi'],p.issues.slice(0,100).map(r=>[h(r.code),h(r.sku),h(r.lok)]))+'<label class="field">Mapping lokasi (warehouse, location, area)<textarea id="cc-mapping" class="input" rows="4" placeholder="gp1&#9;SA01A.01&#9;lt1">'+h(s.mappings.map(m=>[m.warehouse,m.lok,m.area].join('\t')).join('\n'))+'</textarea></label>'+btn('cc-save-mapping','Simpan Mapping');
        }
        html+='<h3>Hitungan LT1</h3><div class="toolbar"><input type="file" id="cc-count-file" accept=".xlsx,.xls,.csv">'+btn('cc-import-count','Impor Hitungan')+btn('cc-template','Download Template')+btn('cc-add','Tambah SKU/Lokasi')+btn('cc-save-count','Simpan Hitungan',true)+'</div><div class="toolbar"><input class="input" id="cc-search" placeholder="Cari SKU / produk / lokasi" value="'+h(search)+'">'+btn('cc-find','Cari')+btn('cc-page-prev','‹')+btn('cc-page-next','›')+'</div>';
        const visible=draftCounts.map((r,i)=>({r,i})).filter(({r})=>normalizedName(r.sku+' '+r.nama+' '+r.lok).includes(normalizedName(search)));
        const pageRows=visible.slice(page*100,page*100+100);
        html+='<p>Halaman '+(page+1)+' · '+visible.length+' baris</p>'+table(['SKU','Produk Name','Location','DUS','PCS','STD CTN','Total',''],pageRows.map(({r,i})=>[h(displaySku(r.sku)),h(r.nama),h(r.lok),...['dus','pcs','stdCtn'].map(k=>'<input type="number" min="0" step="1" class="input" style="width:90px" data-ci="'+i+'" data-field="'+k+'" value="'+n(r[k])+'">'),'<span data-total="'+i+'">'+n(r.pcs===null?null:s.mode==='loose'?r.pcs:r.dus===null?null:r.dus*r.stdCtn+r.pcs)+'</span>','<button type="button" class="btn btn-sm" data-remove="'+i+'">Hapus</button>']));
      }else{
        html+='<div class="toolbar">'+btn('cc-export','Download Stock Fisik Excel',true)+(s.status!=='FINAL'&&!s.wms?btn('cc-sent','Tandai Sudah Dikirim')+btn('cc-revise','Revisi Stock Fisik'):'')+'</div><p>Laporan fisik terkunci versi '+s.locked.version+'. Compare menggunakan snapshot ini, bukan stok aktif terbaru.</p>';
      }
      html+='<h3>Stock Fisik</h3>'+table(['Produk Name','Gudang Baru','LT2 & LT3','LT1','TOTAL'],p.report.slice(0,500).map(r=>[h(r.nama),n(r.gudangBaru),n(r.lt2+r.lt3),r.incomplete?'Belum lengkap':n(r.lt1),n(r.total)]))+'<p>'+p.report.length+' produk. File Excel berisi seluruh produk.</p></div>';
      if(s.locked&&s.status!=='FINAL'){
        html+='<div class="card"><h2>Upload Stock WMS dari Atasan</h2><label class="field">File Excel / CSV<input type="file" id="cc-wms-file" accept=".xlsx,.xls,.csv"></label><label class="field">Cut-off WMS (WIB)<input type="datetime-local" class="input" id="cc-wms-cutoff" value="'+h(s.wms?.cutoff||'')+'"></label><label><input type="checkbox" id="cc-wms-ack"> Data WMS mencakup Gudang Baru + GP1, satuan PCS, kondisi stok sama dan perbedaan waktu telah direkonsiliasi.</label>'+btn('cc-upload-wms','Upload & Compare',true)+'</div>';
      }
      if(c){
        html+='<div class="card"><h2>Hasil Compare</h2><p>SKU Match: '+c.match+'/'+c.compared+' · Net: '+c.net+' PCS · Gross: '+c.gross+' PCS · WMS belum mapping: '+c.unresolved.length+'</p>'+table(['SKU','Produk','WMS','Fisik','Selisih Aktual','Sebelumnya','Perubahan','Status'],c.rows.slice(0,500).map(r=>[h(displaySku(r.sku)),h(r.nama),n(r.wms),n(r.total),n(r.actual),n(r.previous),n(r.change),h(r.status)]));
        if(c.unresolved.length)html+='<h3>WMS belum mapping</h3>'+table(['SKU','Produk','Qty'],c.unresolved.slice(0,100).map(r=>[h(r.sku),h(r.nama),n(r.qty)]));
        html+='<div class="toolbar">'+btn('cc-final-export','Download Hasil Cycle Count',true)+(s.status!=='FINAL'?btn('cc-final','Finalisasi'):'')+'</div><p>Adjustment stok aktif belum terintegrasi pada versi ini. Jangan mengubah stok hanya berdasarkan selisih total SKU.</p></div>';
      }
    }
    root.innerHTML=html;
    bind('cc-create',async()=>{data=await api('',{date:el('cc-date').value,gbId:el('cc-gb').value,gpId:el('cc-gp').value,mode:el('cc-mode').value,covered:el('cc-covered').checked});activeId=data.session.id;draftCounts=data.session.counts.map(r=>({...r}));page=0;search='';more=await list();draw();});
    bind('cc-open',async()=>{const id=el('cc-history').value;if(id){await load(id);page=0;search='';draw();}});
    bind('cc-prev',async()=>{offset=Math.max(0,offset-50);more=await list();draw();});
    bind('cc-next',async()=>{if(more){offset+=50;more=await list();draw();}});
    if(!data)return;
    bind('cc-refresh',()=>action('refresh'));
    bind('cc-lock',async()=>{await action('counts',{counts:draftCounts});await action('lock');});
    bind('cc-sent',()=>action('sent'));
    bind('cc-revise',async()=>{if(window.confirm('Buat revisi laporan fisik? Versi sebelumnya tetap disimpan.'))await action('revise');});
    bind('cc-export',()=>exportReport(data));
    bind('cc-final-export',()=>exportReport(data,true));
    bind('cc-final',async()=>{if(window.confirm('Finalisasi sesi ini?'))await action('final');});
    bind('cc-save-count',()=>action('counts',{counts:draftCounts}));
    bind('cc-save-mapping',()=>action('mapping',{mappings:el('cc-mapping').value.split(/\r?\n/).filter(x=>x.trim()).map(x=>{const [warehouse,lok,area]=x.split('\t');return {warehouse,lok,area};})}));
    bind('cc-find',()=>{search=el('cc-search').value;page=0;draw();});
    bind('cc-page-prev',()=>{page=Math.max(0,page-1);draw();});
    bind('cc-page-next',()=>{const size=draftCounts.filter(r=>normalizedName(r.sku+' '+r.nama+' '+r.lok).includes(normalizedName(search))).length;if((page+1)*100<size){page++;draw();}});
    root.querySelectorAll<HTMLInputElement>('[data-ci]').forEach(input=>input.oninput=()=>{const i=Number(input.dataset.ci),k=input.dataset.field!;const v=input.value===''?null:Number(input.value);draftCounts[i][k]=v;const r=draftCounts[i];const total=root.querySelector('[data-total="'+i+'"]');if(total)total.textContent=String(r.pcs===null?'':data.session.mode==='loose'?r.pcs:r.dus===null?'':r.dus*r.stdCtn+r.pcs);});
    root.querySelectorAll<HTMLButtonElement>('[data-remove]').forEach(b=>b.onclick=()=>{draftCounts.splice(Number(b.dataset.remove),1);draw();});
    bind('cc-add',()=>{const sku=window.prompt('SKU atau nama produk');if(!sku)return;const p=data.session.snapshot.master.find(r=>r.sku===normalizedName(sku)||normalizedName(r.nama)===normalizedName(sku));if(!p)throw new Error('Produk tidak ditemukan');const lok=window.prompt('Lokasi LT1');if(!lok)return;draftCounts.push({...p,lok,dus:null,pcs:null,stdCtn:0});draw();});
    bind('cc-template',()=>{const x=window.XLSX;if(!x)throw new Error('Library Excel belum tersedia.');const wb=x.utils.book_new();x.utils.book_append_sheet(wb,makeNeatWorksheet(['SKU','Product Name','Location','DUS','PCS','STD CTN'],draftCounts.map(r=>[displaySku(r.sku),r.nama,r.lok,r.dus,r.pcs,r.stdCtn])),'LT1');x.writeFile(wb,'Template Hitungan LT1.xlsx');});
    bind('cc-import-count',async()=>{const f=el('cc-count-file').files?.[0];if(!f)throw new Error('Pilih file hitungan');const rows=await readFile(f);const {i,indexes}=findHeader(rows,[['SKU'],['PRODUCTNAME','PRODUKNAME','NAMAPRODUK','NAMABARANG'],['LOCATION','LOKASI'],['DUS'],['PCS'],['STDCTN']]);const parsed=rows.slice(i+1).filter(r=>r.some(v=>String(v).trim())).map(r=>{const [sku,nama,lok,dus,pcs,stdCtn]=indexes.map(k=>r[k]);return {sku:String(sku??''),nama:String(nama??''),lok:String(lok??''),dus:integerCell(dus),pcs:integerCell(pcs),stdCtn:integerCell(stdCtn)??0};});if(window.confirm('Ganti hitungan dengan '+parsed.length+' baris dari file?'))await action('counts',{counts:parsed});});
    bind('cc-upload-wms',async()=>{const f=el('cc-wms-file').files?.[0];if(!f)throw new Error('Pilih file WMS');const cutoff=el('cc-wms-cutoff').value,acknowledged=el('cc-wms-ack').checked;const rows=await readFile(f);const {i,indexes}=findHeader(rows,[['PRODUCTNAME','PRODUKNAME','NAMAPRODUK','NAMABARANG'],['STOCKQTY','STOCKWMS','STOKWMS','QTY','TOTALSTOCK','STOCK','INHAND']]);const skuIndex=rows[i].findIndex(x=>normalizedName(x)==='SKU');const parsed=rows.slice(i+1).filter(r=>r.some(v=>String(v).trim())).map(r=>({sku:skuIndex<0?'':String(r[skuIndex]??''),nama:String(r[indexes[0]]??''),qty:integerCell(r[indexes[1]])}));if(window.confirm('Upload '+parsed.length+' baris WMS sebagai snapshot pembanding?'))await action('wms',{rows:parsed,cutoff,acknowledged});});
  }
  root.innerHTML='<div class="card">Memuat Cycle Count Gabungan…</div>';
  void run(async()=>{more=await list();if(activeId)await load(activeId);draw();});
}

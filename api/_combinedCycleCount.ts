import crypto from 'node:crypto';
import type { Express, Request, Response } from 'express';
import { getPool } from './_postgres.js';
import { getOrComputeWarehouseStockIndex } from './_stockEngine.js';
import { catalog, defaultCounts, physicalReport, compareLocked, resolveProduct, integerCell, type Count, type Mapping, type Mode, type Snapshot, type WmsLine, type LockedReport } from '../src/app/core/combinedCycleReconciliation.ts';
import { normLoc } from '../src/app/utils/format.ts';
type Session = {
  id: string; date: string; gbId: string; gpId: string; mode: Mode; covered: boolean; snapshot: Snapshot;
  counts: Count[]; mappings: Mapping[]; locked: LockedReport | null; priorLocks: LockedReport[];
  wms: {cutoff: string; rows: WmsLine[]; acknowledged: boolean; at: string} | null;
  priorWms: Session['wms'][]; previous: Record<string, number|null>; status: string; events: any[];
};
type State = {revision:number; warehousesMeta: {id:string;nama:string}[]; warehouses:Record<string,Record<string,unknown>>};
type Options = {authorize:(req:Request)=>Promise<{role:string;actor:string}|null>;readState:()=>Promise<State>};
class InputError extends Error { constructor(message:string, public status=400){super(message);} }
const assert = (ok:unknown, message:string, status=400) => {if(!ok) throw new InputError(message,status);};
const str = (v:unknown, max=300) => String(v ?? '').trim().slice(0,max);
const arr = (v:unknown) => Array.isArray(v) ? v : [];
const live = (v:any) => v && !v.deleted_at && !v.deletedAt && !v.isDeleted;
const now = () => new Date().toISOString();
const wibDay = () => new Date(Date.now()+7*3600000).toISOString().slice(0,10);
const month = (s:string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0,10)===s;
const key = (r:Count) => JSON.stringify([r.sku,normLoc(r.lok)]);
async function capture(opts:Options, gbId:string, gpId:string):Promise<Snapshot>{
  const state=await opts.readState();
  const gb=state.warehousesMeta.find(m=>m.id===gbId);
  const gp=state.warehousesMeta.find(m=>m.id===gpId);
  assert(gb && gp && gbId!==gpId && /GUDANG\s*BARU/i.test(gb.nama) && (/GP\s*1\b/i.test(gp.nama)||gp.id==='gp1'), 'Pilih Gudang Baru dan GP1 yang benar.');
  assert(state.warehouses[gbId] && state.warehouses[gpId], 'Data gudang belum tersedia.');
  const stock: Snapshot['stock']=[];
  const products:Snapshot['master']=[];
  for(const [warehouse,id] of [['gudangBaru',gbId],['gp1',gpId]] as const){
    const d=state.warehouses[id];
    for(const p of arr(d.master).filter(live)) products.push({sku:str(p.sku),nama:str(p.nama)});
    const index=getOrComputeWarehouseStockIndex(state.revision,id,d);
    for(const r of index.rows){
      if(!r.qty) continue;
      assert(Number.isSafeInteger(r.qty),'Qty stok bukan PCS bulat. Periksa data All Stock.');
      stock.push({warehouse,sku:r.sku,nama:r.nama,lok:r.lok,qty:r.qty});
      products.push({sku:r.sku,nama:r.nama});
    }
  }
  return {at:now(),revision:state.revision,master:catalog(products),stock};
}
function checkedCounts(session:Session, raw:unknown):Count[]{
  assert(Array.isArray(raw)&&raw.length<=30000,'Format hitungan tidak valid.');
  const result:Count[]=[];const seen=new Set<string>();
  for(const r of raw as any[]){
    const p=resolveProduct(session.snapshot.master,{sku:str(r.sku),nama:str(r.nama)});
    assert(p,'Produk belum terpetakan: '+str(r.sku||r.nama));
    const lok=normLoc(r.lok);assert(lok&&lok.length<=128,'Lokasi wajib diisi.');
    const line:Count={...p!,lok,dus:integerCell(r.dus),pcs:integerCell(r.pcs),stdCtn:integerCell(r.stdCtn)??0};
    assert(!seen.has(key(line)),'Duplikat SKU/lokasi: '+p!.sku+' '+lok);
    seen.add(key(line));result.push(line);
  }
  return result;
}
function checkedWms(raw:unknown):WmsLine[]{
  assert(Array.isArray(raw)&&raw.length>0&&raw.length<=50000,'File WMS kosong atau terlalu besar.');
  return (raw as any[]).map(r=>{
    const sku=str(r.sku),nama=str(r.nama),qty=integerCell(r.qty);
    assert((sku||nama)&&qty!==null,'Baris WMS wajib memiliki identitas produk dan qty.');
    return {sku,nama,qty:qty!};
  });
}
function checkedMappings(raw:unknown):Mapping[]{
  assert(Array.isArray(raw)&&raw.length<=5000,'Mapping tidak valid.');
  return (raw as any[]).map(r=>{
    const warehouse=str(r.warehouse),lok=normLoc(r.lok),area=str(r.area);
    assert(['gudangBaru','gp1'].includes(warehouse)&&lok&&['gudangBaru','lt1','lt2','lt3','exclude'].includes(area),'Mapping area tidak valid.');
    assert(area==='exclude'||(warehouse==='gudangBaru'?area==='gudangBaru':area!=='gudangBaru'),'Area tidak sesuai warehouse.');
    return {warehouse,lok,area} as Mapping;
  });
}
let schema:Promise<unknown>|undefined;
async function db(){
  const pool=getPool();
  if(!pool) throw new InputError('Cycle Count Gabungan membutuhkan penyimpanan PostgreSQL server yang persisten.',503);
  if(!schema) schema=pool.query('CREATE TABLE IF NOT EXISTS sgp_combined_cycle_count (id TEXT PRIMARY KEY, session_date DATE NOT NULL, gb_id TEXT NOT NULL, gp_id TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, data JSONB NOT NULL, UNIQUE(session_date,gb_id,gp_id))').catch(e=>{schema=undefined;throw e;});
  await schema;return pool;
}
function output(s:Session,version:number){
  const physical=s.locked?{report:s.locked.rows,issues:[],ready:true}:physicalReport(s.snapshot,s.counts,s.mode,s.covered,s.mappings);
  const comparison=s.locked&&s.wms?compareLocked(s.locked,s.snapshot.master,s.wms.rows,s.previous):null;
  return {session:s,version,physical,comparison};
}
function event(s:Session,actor:string,action:string){s.events.push({at:now(),actor,action});}
export function mountCombinedCycleCount(app:Express,opts:Options){
  const route=(fn:(req:Request,res:Response,actor:string)=>Promise<void>)=>async(req:Request,res:Response)=>{
    try{
      res.setHeader('Cache-Control','no-store');
      const user=await opts.authorize(req);
      assert(user,'Silakan login.',401);
      assert(user!.role==='admin'||user!.role==='super_admin','Cycle Count Gabungan membutuhkan role Admin.',403);
      await fn(req,res,user!.actor);
    }catch(e){if(e instanceof InputError)res.status(e.status).json({error:e.message});else if(e instanceof Error&&/^(Qty wajib|Qty terlalu)/.test(e.message))res.status(400).json({error:e.message});else {console.error('combined cycle count:',e instanceof Error?e.message:'unknown');res.status(500).json({error:'Gagal memproses Cycle Count Gabungan.'});}}
  };
  const prefix='/api/warehouse/combined-cycle-count';
  app.get(prefix,route(async(req,res)=>{
    const pool=await db();
    const offset=Math.max(0,Math.min(100000,Number(req.query.offset)||0));
    const r=await pool.query("SELECT id, session_date::text AS date, data->>'status' AS status, version FROM sgp_combined_cycle_count ORDER BY session_date DESC,id DESC LIMIT 51 OFFSET $1",[Math.floor(offset)]);
    res.json({items:r.rows.slice(0,50),hasMore:r.rows.length>50});
  }));
  app.get(prefix+'/:id',route(async(req,res)=>{
    const pool=await db();const r=await pool.query('SELECT version,data FROM sgp_combined_cycle_count WHERE id=$1',[req.params.id]);
    assert(r.rowCount,'Sesi tidak ditemukan.',404);res.json(output(r.rows[0].data,r.rows[0].version));
  }));
  app.post(prefix,route(async(req,res,actor)=>{
    const b=req.body||{}, date=str(b.date),gbId=str(b.gbId,128),gpId=str(b.gpId,128);
    assert(month(date)&&date<=wibDay(),'Tanggal tidak valid.');
    const pool=await db();
    const exists=await pool.query('SELECT version,data FROM sgp_combined_cycle_count WHERE session_date=$1 AND gb_id=$2 AND gp_id=$3',[date,gbId,gpId]);
    if(exists.rowCount){res.json(output(exists.rows[0].data,exists.rows[0].version));return;}
    assert(date===wibDay(),'Sesi baru harus menggunakan tanggal hari ini karena All Stock adalah stok aktif. Buka histori untuk tanggal lama.');
    const snapshot=await capture(opts,gbId,gpId);
    const mode:Mode=b.mode==='full'?'full':'loose';
    const covered=b.covered===true;
    assert(mode==='full'||covered,'Konfirmasi bahwa dus sudah tercakup atau berada di luar cakupan laporan.');
    const s:Session={id:crypto.randomUUID(),date,gbId,gpId,mode,covered,snapshot,counts:defaultCounts(snapshot,[]),mappings:[],locked:null,priorLocks:[],wms:null,priorWms:[],previous:{},status:'HITUNG LT1',events:[]};
    event(s,actor,'CREATE');
    await pool.query('INSERT INTO sgp_combined_cycle_count(id,session_date,gb_id,gp_id,data) VALUES($1,$2,$3,$4,$5::jsonb) ON CONFLICT(session_date,gb_id,gp_id) DO NOTHING',[s.id,date,gbId,gpId,JSON.stringify(s)]);
    const row=await pool.query('SELECT version,data FROM sgp_combined_cycle_count WHERE session_date=$1 AND gb_id=$2 AND gp_id=$3',[date,gbId,gpId]);
    res.json(output(row.rows[0].data,row.rows[0].version));
  }));
  app.post(prefix+'/:id',route(async(req,res,actor)=>{
    const pool=await db();const b=req.body||{};
    const r=await pool.query('SELECT version,data FROM sgp_combined_cycle_count WHERE id=$1',[req.params.id]);
    assert(r.rowCount,'Sesi tidak ditemukan.',404);
    const version=Number(r.rows[0].version),s:Session=r.rows[0].data;
    assert(b.version===version,'Sesi berubah di perangkat lain. Buka ulang sesi sebelum menyimpan.',409);
    assert(s.status!=='FINAL','Sesi sudah final.');
    switch(b.action){
      case 'counts':
        assert(!s.locked,'Stock fisik sudah dikunci.');
        s.counts=checkedCounts(s,b.counts);break;
      case 'mapping':
        assert(!s.locked,'Stock fisik sudah dikunci.');
        s.mappings=checkedMappings(b.mappings);
        {const byKey=new Map(s.counts.map(c=>[key(c),c]));for(const c of defaultCounts(s.snapshot,s.mappings))if(!byKey.has(key(c)))byKey.set(key(c),c);s.counts=[...byKey.values()];}break;
      case 'refresh':
        assert(!s.locked,'Stock fisik sudah dikunci.');
        assert(s.date===wibDay(),'Snapshot tanggal lama tidak dapat diganti dengan stok hari ini.');
        s.snapshot=await capture(opts,s.gbId,s.gpId);
        {const byKey=new Map(s.counts.map(c=>[key(c),c]));for(const c of defaultCounts(s.snapshot,s.mappings))if(!byKey.has(key(c)))byKey.set(key(c),c);s.counts=[...byKey.values()];}break;
      case 'lock':{
        assert(!s.locked,'Stock fisik sudah dikunci.');
        const p=physicalReport(s.snapshot,s.counts,s.mode,s.covered,s.mappings);
        assert(p.ready,'Hitungan atau mapping belum lengkap. Periksa data sebelum mengunci.');
        s.locked={at:now(),snapshotAt:s.snapshot.at,version:s.priorLocks.length+1,rows:p.report};s.status='STOCK FISIK SIAP';break;
      }
      case 'sent':
        assert(s.locked&&!s.wms,'Kunci laporan fisik terlebih dahulu.');
        s.status='MENUNGGU WMS';break;
      case 'revise':
        assert(s.locked&&!s.wms,'Revisi hanya sebelum WMS diterima.');
        s.priorLocks.push(s.locked!);s.locked=null;s.status='HITUNG LT1';break;
      case 'wms':{
        assert(s.locked,'Kunci laporan fisik sebelum upload WMS.');
        const cutoff=str(b.cutoff,40);
        assert(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(cutoff)&&Number.isFinite(Date.parse(cutoff+'+07:00')),'Isi tanggal dan jam cut-off WMS (WIB).');
        assert(b.acknowledged===true,'Konfirmasi cakupan, satuan PCS, dan rekonsiliasi waktu terlebih dahulu.');
        const rows=checkedWms(b.rows);
        if(s.wms)s.priorWms.push(s.wms);
        if(!s.wms){
          const previous=await pool.query("SELECT data FROM sgp_combined_cycle_count WHERE session_date<$1 AND gb_id=$2 AND gp_id=$3 AND data->>'status'='FINAL' AND data->>'mode'=$4 ORDER BY session_date DESC LIMIT 1",[s.date,s.gbId,s.gpId,s.mode]);
          const p:Session|undefined=previous.rows[0]?.data;
          if(p?.locked&&p.wms)s.previous=Object.fromEntries(compareLocked(p.locked,p.snapshot.master,p.wms.rows,p.previous).rows.map(row=>[row.sku,row.actual]));
        }
        s.wms={cutoff,rows,acknowledged:true,at:now()};s.status='COMPARE';break;
      }
      case 'final':{
        assert(s.locked&&s.wms,'Laporan fisik dan WMS wajib tersedia.');
        const c=compareLocked(s.locked!,s.snapshot.master,s.wms!.rows,s.previous);
        assert(c.unresolved.length===0,'Perbaiki produk WMS yang belum terpetakan.');
        s.status='FINAL';break;
      }
      default:throw new InputError('Aksi tidak dikenal.');
    }
    event(s,actor,str(b.action));
    const updated=await pool.query('UPDATE sgp_combined_cycle_count SET data=$1::jsonb,version=version+1 WHERE id=$2 AND version=$3 RETURNING version',[JSON.stringify(s),s.id,version]);
    assert(updated.rowCount,'Sesi berubah di perangkat lain. Buka ulang sesi.',409);
    res.json(output(s,updated.rows[0].version));
  }));
}

import crypto from 'node:crypto';
import type { Express, Request, Response } from 'express';
import { getPool, notifyDomainRevision } from './_postgres.js';
import { getOrComputeWarehouseStockIndex } from './_stockEngine.js';
import { catalog, defaultCounts, physicalReport, compareLocked, resolveProduct, integerCell, type Count, type Mapping, type Mode, type Snapshot, type WmsLine, type LockedReport } from '../src/app/core/combinedCycleReconciliation.ts';
import { normLoc } from '../src/app/utils/format.ts';
import { warehouseArea } from '../src/app/core/combinedCycleCount.ts';
import { mappingMap } from '../src/app/core/combinedCycleReconciliation.ts';
import type { PoolClient } from 'pg';
type Session = {
  id: string; date: string; gbId: string; gpId: string; mode: Mode; covered: boolean; snapshot: Snapshot;
  counts: Count[]; mappings: Mapping[]; locked: LockedReport | null; priorLocks: LockedReport[];
  wms: {cutoff: string; rows: WmsLine[]; acknowledged: boolean; at: string} | null;
  priorWms: Session['wms'][]; previous: Record<string, number|null>; status: string; events: any[]; adjustments?: AdjustmentRecord[];
};
type State = {revision:number; warehousesMeta: {id:string;nama:string}[]; warehouses:Record<string,Record<string,unknown>>};
type AdjustmentRecord = {id:string;at:string;actor:string;warehouse:string;sku:string;nama:string;lok:string;destination?:string;barcode:string;before:number;after:number;delta:number;reason:string;kind:'adjust'|'transfer';area:string|null;destinationArea?:string|null};
type AdjustmentRequest = {warehouseId:string;key:string;target:number;destination?:string;reason:string;revision:number;expected:number};
type Options = {authorize:(req:Request)=>Promise<{role:string;actor:string}|null>;readState:()=>Promise<State>;
  applyAdjustment:(req:AdjustmentRequest,actor:string, sessionId:string, save:(client:PoolClient,record:AdjustmentRecord)=>Promise<void>)=>Promise<void>};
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
    for(const p of arr(d.master).filter(live)) products.push({sku:str(p.sku),nama:str(p.nama),stdCtn:Number(p.stdCtn||p.std_ctn||p.isiKarton||0)||0});
    const index=getOrComputeWarehouseStockIndex(state.revision,id,d);
    for(const r of index.rows){
      if(!r.qty) continue;
      assert(Number.isSafeInteger(r.qty),'Qty stok bukan PCS bulat. Periksa data All Stock.');
      stock.push({warehouse,sku:r.sku,nama:r.nama,lok:r.lok,qty:r.qty,barcode:r.barcode,key:r.key});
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
  s.adjustments ||= [];
  const lockRows=s.locked?.rows||[];
  const adjusted=new Map<string,number>();
  for(const a of s.adjustments){
    // LT1 is counted physically: internal adjustments there never change reported physical quantity.
    const srcAuto=a.area==='gudangBaru'||a.area==='lt2'||a.area==='lt3';
    const dstAuto=a.destinationArea==='gudangBaru'||a.destinationArea==='lt2'||a.destinationArea==='lt3';
    const p=resolveProduct(s.snapshot.master,a);
    if(!p)continue;
    // A physical recount across the boundary is required, not a fabricated result.
    if(a.kind==='transfer') continue;
    if(srcAuto)adjusted.set(p.sku,(adjusted.get(p.sku)||0)+a.delta);
  }
  const physical=s.locked?{report:s.locked.rows,issues:[],ready:true}:physicalReport(s.snapshot,s.counts,s.mode,s.covered,s.mappings);
  const comparison=s.locked&&s.wms?compareLocked(s.locked,s.snapshot.master,s.wms.rows,s.previous):null;
  const reconciled=comparison?comparison.rows.map(r=>({...r,internalDelta:adjusted.get(r.sku)||0,afterInternal:r.total===null?null:r.total+(adjusted.get(r.sku)||0),remaining:r.actual===null?null:r.actual+(adjusted.get(r.sku)||0)})):[];
  return {session:s,version,physical,comparison,reconciled};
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
    }catch(e){if(e instanceof InputError)res.status(e.status).json({error:e.message});else if(e instanceof Error&&typeof (e as any).status==='number')res.status((e as any).status).json({error:e.message});else if(e instanceof Error&&/^(Qty wajib|Qty terlalu)/.test(e.message))res.status(400).json({error:e.message});else {console.error('combined cycle count:',e instanceof Error?e.message:'unknown');res.status(500).json({error:'Gagal memproses Cycle Count Gabungan.'});}}
  };
  const prefix='/api/warehouse/combined-cycle-count';
  app.get(prefix,route(async(req,res)=>{
    const pool=await db();
    const offset=Math.max(0,Math.min(100000,Number(req.query.offset)||0));
    const r=await pool.query("SELECT id, session_date::text AS date, data->>'status' AS status, version FROM sgp_combined_cycle_count ORDER BY session_date DESC,id DESC LIMIT 51 OFFSET $1",[Math.floor(offset)]);
    res.json({items:r.rows.slice(0,50),hasMore:r.rows.length>50});
  }));
  app.get(prefix+'/warehouses',route(async(_req,res)=>{
    const state=await opts.readState();
    res.json({warehouses:state.warehousesMeta.filter(w=>/GUDANG\s*BARU|GP\s*1\b/i.test(w.nama)||w.id==='gp1')});
  }));
  app.get(prefix+'/:id/live',route(async(req,res)=>{
    const pool=await db();const r=await pool.query('SELECT data FROM sgp_combined_cycle_count WHERE id=$1',[req.params.id]);
    assert(r.rowCount,'Sesi tidak ditemukan.',404);
    const s:Session=r.rows[0].data;
    const state=await opts.readState();
    const sku=str(req.query.sku);
    const results=[];
    const locations=[];
    for(const [warehouseId,area] of [[s.gbId,'gudangBaru'],[s.gpId,'gp1']] as const){
      const d=state.warehouses[warehouseId];if(!d)continue;
      const index=getOrComputeWarehouseStockIndex(state.revision,warehouseId,d);
      for(const row of index.rows) if(row.sku===sku||resolveProduct(s.snapshot.master,row)?.sku===sku)results.push({...row,warehouseId,area:warehouseArea(area,row.lok,mappingMap(s.mappings))});
      for(const l of arr(d.lokasi))if(typeof l==='string')locations.push({warehouseId,lok:l});
    }
    res.json({revision:state.revision,rows:results,locations});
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
    assert(date===wibDay() || b.confirmCurrentSnapshot===true,'Tanggal laporan berbeda dari hari ini. Konfirmasi penggunaan snapshot All Stock saat ini.');
    const snapshot=await capture(opts,gbId,gpId);
    const mode:Mode=b.mode==='loose'?'loose':'full';
    const covered=b.covered===true;
    assert(mode==='full'||covered,'Konfirmasi bahwa dus sudah tercakup atau berada di luar cakupan laporan.');
    const prior=await pool.query("SELECT data FROM sgp_combined_cycle_count WHERE session_date<$1 AND gb_id=$2 AND gp_id=$3 ORDER BY session_date DESC LIMIT 1",[date,gbId,gpId]);
    const last:Session|undefined=prior.rows[0]?.data;
    const mappings=last?.mappings||[];
    const template=new Map(defaultCounts(snapshot,mappings).map(c=>[key(c),c]));
    for(const old of last?.counts||[]){
      const p=resolveProduct(snapshot.master,old);
      if(!p||warehouseArea('gp1',old.lok,mappingMap(mappings))!=='lt1')continue;
      const line:Count={...p,lok:old.lok,dus:null,pcs:null,stdCtn:old.stdCtn||p.stdCtn||0};
      template.set(key(line),line);
    }
    const s:Session={id:crypto.randomUUID(),date,gbId,gpId,mode,covered,snapshot,counts:[...template.values()],mappings,locked:null,priorLocks:[],wms:null,priorWms:[],previous:{},status:'HITUNG LT1',events:[],adjustments:[]};
    event(s,actor,'CREATE');
    await pool.query('INSERT INTO sgp_combined_cycle_count(id,session_date,gb_id,gp_id,data) VALUES($1,$2,$3,$4,$5::jsonb) ON CONFLICT(session_date,gb_id,gp_id) DO NOTHING',[s.id,date,gbId,gpId,JSON.stringify(s)]);
    const row=await pool.query('SELECT version,data FROM sgp_combined_cycle_count WHERE session_date=$1 AND gb_id=$2 AND gp_id=$3',[date,gbId,gpId]);
    void notifyDomainRevision('cycle_count', Date.now(), pool);
    res.json(output(row.rows[0].data,row.rows[0].version));
  }));
  app.post(prefix+'/:id',route(async(req,res,actor)=>{
    const pool=await db();const b=req.body||{};
    const r=await pool.query('SELECT version,data FROM sgp_combined_cycle_count WHERE id=$1',[req.params.id]);
    assert(r.rowCount,'Sesi tidak ditemukan.',404);
    const version=Number(r.rows[0].version),s:Session=r.rows[0].data;
    assert(b.version===version,'Sesi berubah di perangkat lain. Buka ulang sesi sebelum menyimpan.',409);
    assert(s.status!=='FINAL','Sesi sudah final.');
    if(b.action==='adjust'){
      assert(s.locked&&s.wms,'Upload WMS sebelum melakukan adjustment.');
      const request=b.adjustment||{},warehouseId=str(request.warehouseId,128),stockKey=str(request.key,500),reason=str(request.reason);
      assert([s.gbId,s.gpId].includes(warehouseId)&&stockKey&&reason,'Pilih lokasi dan isi alasan adjustment.');
      const expected=integerCell(request.expected),target=integerCell(request.target);
      assert(expected!==null&&target!==null&&Number.isSafeInteger(request.revision),'Stok atau target tidak valid.');
      const destination=str(request.destination,128);
      const raw:AdjustmentRequest={warehouseId,key:stockKey,expected:expected!,target:target!,destination:destination||undefined,reason,revision:request.revision};
      await opts.applyAdjustment(raw,actor,s.id,async(client,record)=>{
        const wh=warehouseId===s.gbId?'gudangBaru':'gp1';
        record.area=warehouseArea(wh,record.lok,mappingMap(s.mappings));
        if(record.destination)record.destinationArea=warehouseArea(wh,record.destination,mappingMap(s.mappings));
        (s.adjustments||=[]).push(record);event(s,actor,'ADJUST_STOCK');
        const updated=await client.query('UPDATE sgp_combined_cycle_count SET data=$1::jsonb,version=version+1 WHERE id=$2 AND version=$3 RETURNING version',[JSON.stringify(s),s.id,version]);
        if(!updated.rowCount)throw new Error('Sesi berubah; transaksi dibatalkan.');
      });
      res.json(output(s,version+1));return;
    }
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
        assert(s.date===wibDay() || b.confirmCurrentSnapshot===true,'Konfirmasi bahwa snapshot ini adalah stok aktif saat ini.');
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
        assert(s.locked,'Laporan belum dikunci.');
        assert(!s.adjustments?.length,'Laporan yang sudah memiliki adjustment tidak dapat dibuka ulang.');
        s.priorLocks.push(s.locked!);if(s.wms)s.priorWms.push(s.wms);s.wms=null;s.locked=null;s.status='HITUNG LT1';break;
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
        if(c.unresolved.length||c.rows.some(r=>r.actual===null))assert(b.allowIncomplete===true,'Ada data yang belum dibandingkan. Konfirmasi finalisasi tidak lengkap.');
        s.status='FINAL';break;
      }
      default:throw new InputError('Aksi tidak dikenal.');
    }
    event(s,actor,str(b.action));
    const updated=await pool.query('UPDATE sgp_combined_cycle_count SET data=$1::jsonb,version=version+1 WHERE id=$2 AND version=$3 RETURNING version',[JSON.stringify(s),s.id,version]);
    assert(updated.rowCount,'Sesi berubah di perangkat lain. Buka ulang sesi.',409);
    void notifyDomainRevision('cycle_count', Date.now(), pool);
    res.json(output(s,updated.rows[0].version));
  }));
}

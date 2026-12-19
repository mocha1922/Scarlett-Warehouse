import {stableStringify} from './warehouseDelta.ts';

const movements = ['masuk','keluar','pindah'];
const metadata = new Set(['updated_at','updated_by','created_at','created_by']);
const business = row => Object.fromEntries(Object.entries(row).filter(([k])=>!metadata.has(k)));
const independent = row => row && !row.deleted_at && !row.sjApprovalDocument &&
  row.dccExpectedStock == null && !/^(Adjustment DCC|CYCLE COUNT)/i.test(row.ket || '') &&
  !row.ancanthoDone && !row.transferDone && !row.linkedId && !row.transferId;

// Only a server timestamp difference or a disjoint descriptive edit is safe to merge.
export function reconcileMovements(base, local, remote) {
  for (const [wid,wh] of Object.entries<any>(local.warehouses || {})) {
    const prev = base.warehouses?.[wid], latest = remote.warehouses?.[wid];
    if (!prev || !latest) continue;
    for (const name of movements) {
      if (!Array.isArray(wh[name]) || !Array.isArray(latest[name])) continue;
      const byId = rows => new Map<string,any>((rows || []).map(r=>[r.id,r]));
      const old = byId(prev[name]), now = byId(latest[name]);
      wh[name] = wh[name].map(row=>{
        const was = old.get(row.id), current = now.get(row.id);
        if (!row.id || !current || !independent(row) || !independent(current)) return row;
        if (stableStringify(business(row)) === stableStringify(business(current))) return current;
        if (was && independent(was) && stableStringify(business(was))===stableStringify(business(current))) {
          Object.assign(was,current);
          return {...row,created_at:current.created_at,created_by:current.created_by};
        }
        return row;
      });
    }
  }
}

// v1 predates newRows. Verify an original creation, including transactions without a PO.
function originalInsert(draft,patch,wid,name,row) {
  if (Array.isArray(draft.newRows)) return draft.newRows.includes(JSON.stringify([wid,name,row.id]));
  const moduleName={masuk:'BARANG_MASUK',keluar:'BARANG_KELUAR',pindah:'PINDAH_LOKASI'}[name];
  const events=(patch.collections?.auditLogs?.upserts || []).filter(e=>
    e?.entityId===row.id && e.warehouseId===wid && e.module===moduleName);
  if (events.length) return events.every(e=>e.action==='CREATE' && !e.before);
  // Bulk entry can have just one summary audit event. Check the client ID clock
  // against the original creation in WIB, independently of the document number.
  const match=/^tx_([a-z0-9]+)_[a-z0-9]+$/.exec(row.id);
  if (match && Number.isFinite(draft.at)) {
    const ms=parseInt(match[1],36);
    if (!Number.isSafeInteger(ms) || ms>draft.at || draft.at-ms>86400000) return false;
    const date=new Date(ms+7*3600000).toISOString();
    return row.created_at===date.slice(0,10).split('-').reverse().join('/')+' '+date.slice(11,19);
  }
  return !!row.noDoc && draft.reason?.startsWith('Perubahan bersamaan di ');
}

// Recover only ordinary new transactions. Never resurrect deleted IDs, old edits or linked counts.
export function recoverableRows(draft, snapshot) {
  const ready:any[] = [];
  let unresolved = false;
  for (const [wid,patch] of Object.entries<any>(draft.delta.warehouses || {})) {
    const wh = snapshot.warehouses[wid];
    if (!wh || patch.scalars) { unresolved=true; continue; }
    if (patch.metaMaps) unresolved=true;
    const names = Object.keys(patch.collections || {}).filter(k=>k!=='auditLogs');
    if (names.some(n=>!movements.includes(n))) unresolved=true;
    if (names.some(n=>!movements.includes(n) && !['master','lokasi','suppliers'].includes(n))) continue;
    for (const name of names) {
      if (!movements.includes(name)) continue;
      const edit=patch.collections[name];
      if (edit.removes?.length) unresolved=true;
      const rows=wh[name] || [];
      for (const row of edit.upserts || []) {
        const current=rows.find(r=>r.id===row.id);
        if (current && stableStringify(business(current))===stableStringify(business(row))) continue;
        const possibleDuplicate=rows.some(r=>['tgl','sku','barcode','lok','dari','ke','qty'].every(k=>String(r[k]??'')===String(row[k]??'')));
        if (current || possibleDuplicate || !independent(row) || !row.id || !row.sku || !row.tgl ||
            !Number.isSafeInteger(row.qty) || row.qty<=0 || !row.created_at ||
            row.created_at!==row.updated_at || row.created_at!==row.tx_at ||
            !originalInsert(draft,patch,wid,name,row) ||
            (wh.auditLogs || []).some(e=>e?.entityId===row.id && ['DELETE','SOFT_DELETE'].includes(e.action)) ||
            (wh.cutoff && row.tgl<wh.cutoff) || (wh.mode==='all' && row.n!==1)) {
          unresolved=true; continue;
        }
        if (names.includes('master') && !(wh.master||[]).some(m=>!m.deleted_at && m.sku===row.sku && m.barcode===row.barcode)) { unresolved=true; continue; }
        if ((patch.metaMaps || names.includes('lokasi')) && [row.lok,row.dari,row.ke].some(l=>l && !(wh.lokasi||[]).includes(l))) { unresolved=true; continue; }
        ready.push({wid,name,row});
      }
    }
  }
  return {ready,unresolved};
}

// A cycle session is one JSON record. Different counted lines can still be merged.
export function reconcileCounts(base,local,remote) {
  const header = ({items,...rest})=>stableStringify(business(rest));
  const key = r=>JSON.stringify([r.lok,r.sku,r.barcode,r.exp].map(v=>String(v||'').trim().toUpperCase()));
  const same=(a,b)=>stableStringify(a)===stableStringify(b);
  for (const [wid,wh] of Object.entries<any>(local.warehouses || {})) {
    for (const session of wh.cycleCounts || []) {
      const was=base.warehouses[wid]?.cycleCounts?.find(s=>s.id===session.id);
      const current=remote.warehouses[wid]?.cycleCounts?.find(s=>s.id===session.id);
      if(!session.id || !was || !current || session.deleted_at || header(was)!==header(current) ||
         header(was)!==header(session) || same(was,session) || same(was,current) ||
         ![session,was,current].every(s=>Array.isArray(s.items)&&s.items.every(i=>i.id))) continue;
      const before=new Map<string,any>(was.items.map(i=>[i.id,i]));
      const result=new Map<string,any>(current.items.map(i=>[i.id,i]));
      const mine=new Map<string,any>(session.items.map(i=>[i.id,i]));
      if(before.size!==was.items.length || result.size!==current.items.length || mine.size!==session.items.length) continue;
      let clash=false;
      for(const [id,row] of mine) {
        if(same(row,before.get(id)) || same(row,result.get(id))) continue;
        if(!same(result.get(id),before.get(id))) { clash=true; break; }
        result.set(id,row);
      }
      const rows=[...result.values()].filter(r=>!r.deleted_at);
      if(clash || [...before.keys()].some(id=>!mine.has(id)||!result.has(id)) ||
          new Set(rows.map(key)).size!==rows.length) continue;
      Object.assign(was,current);
      session.items=[...result.values()];
    }
  }
}

// Split only independent new movements. The next CAS compares them with the
// latest server revision. Keep corrections and linked workflows atomic.
export function partitionRejected(delta, base, remote, reason:string) {
  const retry:any={warehouses:{}};
  const rejected=structuredClone(delta);
  const shortage=/^Stok tidak cukup di (.+) \(kurang (\d+) PCS\)/.exec(reason);
  const norm=v=>String(v??'').trim().toUpperCase();
  let remaining=Number(shortage?.[2]||0);
  let queued=0;
  for (const [wid,patch] of Object.entries<any>(rejected.warehouses)) {
    const wh=remote.warehouses[wid];
    if (!wh || patch.scalars || patch.metaMaps) continue;
    const collections=patch.collections||{};
    const sent=new Set<string>();
    const confirmed=new Set<string>();
    for (const name of movements) {
      const edit=collections[name];
      if (!edit?.upserts?.length) continue;
      const previous=new Set((base.warehouses[wid]?.[name]||[]).map(r=>r.id));
      const current=new Map<string,any>((wh[name]||[]).map(r=>[r.id,r]));
      const keep:any[]=[];
      const send:any[]=[];
      for(const row of [...edit.upserts].reverse()) {
        const existing=current.get(row.id);
        if(existing && stableStringify(business(row))===stableStringify(business(existing))) {
          confirmed.add(row.id);continue;
        }
        if(existing || previous.has(row.id) || !independent(row) || !row.id || !row.sku || !row.tgl ||
           !Number.isSafeInteger(row.qty) || row.qty<=0 || (name==='keluar' && !norm(row.lok)) ||
           (name==='pindah' && (!norm(row.dari)||!norm(row.ke))) ||
           (wh.cutoff && row.tgl<wh.cutoff) || (wh.mode==='all' && row.n!==1) ||
           (collections.master && !(wh.master||[]).some(m=>!m.deleted_at && m.sku===row.sku && m.barcode===row.barcode)) ||
           (collections.lokasi && [row.lok,row.dari,row.ke].some(l=>l && !(wh.lokasi||[]).includes(l)))) {
          keep.push(row); continue;
        }
        const sku=norm(row.sku);
        const key=norm(name==='pindah'?row.dari:row.lok)+'|'+sku+(sku==='5000054'?'|'+norm(row.barcode):'');
        if(name!=='masuk' && remaining>0 && shortage?.[1]===key) {
          remaining-=row.qty;keep.push(row);continue;
        }
        send.push(row);sent.add(row.id);queued++;
      }
      if(send.length) {
        retry.warehouses[wid]??={collections:{}};
        retry.warehouses[wid].collections[name]={upserts:send.reverse()};
      }
      if(keep.length) edit.upserts=keep.reverse(); else delete edit.upserts;
      if(!edit.upserts && !edit.removes?.length) delete collections[name];
    }
    const logs=collections.auditLogs;
    if(logs?.upserts){
      const include=logs.upserts.filter(l=>sent.has(l.entityId));
      if(include.length) retry.warehouses[wid].collections.auditLogs={upserts:include};
      logs.upserts=logs.upserts.filter(l=>!sent.has(l.entityId)&&!confirmed.has(l.entityId));
      if(!logs.upserts.length && !logs.removes?.length) delete collections.auditLogs;
    }
    if(!Object.keys(collections).length) delete rejected.warehouses[wid];
  }
  // Never replay an identical validation failure.
  if (!reason.startsWith('Perubahan bersamaan di ') &&
      (!Object.keys(rejected.warehouses).length || stableStringify(retry)===stableStringify(delta)))
    return {retry:null,queued:0,rejected:delta};
  return {retry:queued?retry:null,queued,rejected:Object.keys(rejected.warehouses).length?rejected:null};
}

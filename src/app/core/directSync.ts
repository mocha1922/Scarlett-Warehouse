import {clientDeltaRecordKey, stableStringify} from './warehouseDelta.ts';

const movements = ['masuk','keluar','pindah'];
const metadata = new Set(['updated_at','updated_by','created_at','created_by']);
const batchMetadata = new Set(['updated_at','updated_by','created_at','created_by','tx_at']);
const business = row => Object.fromEntries(Object.entries(row).filter(([k])=>!metadata.has(k)));
const batchBusiness = row => Object.fromEntries(Object.entries(row || {}).filter(([k])=>!batchMetadata.has(k)));
const independent = row => row && !row.deleted_at && !row.sjApprovalDocument &&
  row.dccExpectedStock == null && !/^(Adjustment DCC|CYCLE COUNT)/i.test(row.ket || '') &&
  !row.ancanthoDone && !row.transferDone && !row.linkedId && !row.transferId;

function parseBatchTsMs(row: any): number {
  const raw = String(row?.updated_at || row?.created_at || row?.tx_at || '').trim();
  if (!raw) return 0;
  const m = /^(\d{2})\/(\d{2})\/(\d{4})\s+(\d{2}):(\d{2}):(\d{2})/.exec(raw);
  if (m) {
    return Date.UTC(Number(m[3]), Number(m[2]) - 1, Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6])) - 7 * 3600000;
  }
  const iso = Date.parse(raw);
  return Number.isFinite(iso) ? iso : 0;
}

// Reconcile Monitor Expire / Batch records safely so server timestamp stamping,
// derived masuk->batch updates, or concurrent batch edits never deadlock warehouse sync.
export function reconcileBatches(base: any, local: any, remote: any) {
  for (const [wid, localWh] of Object.entries<any>(local.warehouses || {})) {
    const prevWh = base.warehouses?.[wid];
    const remoteWh = remote.warehouses?.[wid];
    if (!prevWh || !remoteWh) continue;

    const prevArr: any[] = Array.isArray(prevWh.batches) ? prevWh.batches : [];
    const localArr: any[] = Array.isArray(localWh.batches) ? localWh.batches : [];
    const remoteArr: any[] = Array.isArray(remoteWh.batches) ? remoteWh.batches : [];

    const oldMap = new Map<string, any>();
    for (const r of prevArr) { const k = clientDeltaRecordKey('batches', r); if (k) oldMap.set(k, r); }
    const localMap = new Map<string, any>();
    for (const r of localArr) { const k = clientDeltaRecordKey('batches', r); if (k) localMap.set(k, r); }
    const remoteMap = new Map<string, any>();
    for (const r of remoteArr) { const k = clientDeltaRecordKey('batches', r); if (k) remoteMap.set(k, r); }

    const localMasukById = new Map<string, any>(
      (Array.isArray(localWh.masuk) ? localWh.masuk : []).filter((r: any) => r?.id).map((r: any) => [String(r.id), r])
    );
    const remoteMasukById = new Map<string, any>(
      (Array.isArray(remoteWh.masuk) ? remoteWh.masuk : []).filter((r: any) => r?.id).map((r: any) => [String(r.id), r])
    );

    const allIds = new Set<string>([...oldMap.keys(), ...localMap.keys(), ...remoteMap.keys()]);
    let prevMutated = false;
    let localMutated = false;

    const upsertBase = (id: string, val: any | null) => {
      prevMutated = true;
      if (val === null) oldMap.delete(id);
      else oldMap.set(id, { ...val });
    };
    const upsertLocal = (id: string, val: any | null) => {
      localMutated = true;
      if (val === null) localMap.delete(id);
      else localMap.set(id, { ...val });
    };

    for (const id of allIds) {
      const was = oldMap.get(id);
      const mine = localMap.get(id);
      const curr = remoteMap.get(id);

      const localChanged = stableStringify(mine) !== stableStringify(was);
      const remoteChanged = stableStringify(curr) !== stableStringify(was);
      if (!localChanged || !remoteChanged) continue;
      if (stableStringify(mine) === stableStringify(curr)) continue;

      // Case 1: Both exist and have identical business fields (pure server/client timestamp drift)
      if (mine && curr && stableStringify(batchBusiness(mine)) === stableStringify(batchBusiness(curr))) {
        upsertLocal(id, curr);
        upsertBase(id, curr);
        continue;
      }

      // Case 2: Both exist and remote only drifted on audit timestamps vs base
      if (mine && curr && was && stableStringify(batchBusiness(was)) === stableStringify(batchBusiness(curr))) {
        upsertBase(id, curr);
        upsertLocal(id, {
          ...mine,
          created_at: curr.created_at ?? mine.created_at,
          created_by: curr.created_by ?? mine.created_by,
          tx_at: curr.tx_at ?? mine.tx_at,
        });
        continue;
      }

      // Case 3: Both exist and local only drifted on audit timestamps vs base (e.g. no-op syncMasukBatchQty)
      if (mine && curr && was && stableStringify(batchBusiness(was)) === stableStringify(batchBusiness(mine))) {
        upsertLocal(id, curr);
        upsertBase(id, curr);
        continue;
      }

      // Case 4: Local removed batch while remote kept/modified it
      if (!mine && was && curr) {
        if (stableStringify(batchBusiness(was)) === stableStringify(batchBusiness(curr))) {
          upsertBase(id, curr);
          continue;
        }
        const parentId = String(was.masukId || curr.masukId || '');
        const localParent = parentId ? localMasukById.get(parentId) : null;
        if (parentId && (!localParent || localParent.deleted_at || !localParent.exp)) {
          upsertBase(id, curr);
        } else {
          upsertLocal(id, curr);
          upsertBase(id, curr);
        }
        continue;
      }

      // Case 5: Remote removed batch while local kept/modified it
      if (mine && was && !curr) {
        const parentId = String(mine.masukId || was.masukId || '');
        const remoteParent = parentId ? remoteMasukById.get(parentId) : null;
        if (
          stableStringify(batchBusiness(was)) === stableStringify(batchBusiness(mine)) ||
          (parentId && (!remoteParent || remoteParent.deleted_at || !remoteParent.exp))
        ) {
          upsertLocal(id, null);
          upsertBase(id, null);
        } else {
          upsertBase(id, null);
        }
        continue;
      }

      // Case 6: Both sides changed business fields on the same batch record
      if (mine && curr) {
        // 6a. Concurrent additive qty deductions (e.g., two Defect deductions on the same batch)
        if (was && !was.deleted_at && !mine.deleted_at && !curr.deleted_at) {
          const stripQtyStatus = (r: any) => {
            const b = batchBusiness(r);
            delete b.qty;
            delete b.status;
            return stableStringify(b);
          };
          if (stripQtyStatus(was) === stripQtyStatus(mine) && stripQtyStatus(was) === stripQtyStatus(curr)) {
            const localDelta = Number(mine.qty || 0) - Number(was.qty || 0);
            const remoteDelta = Number(curr.qty || 0) - Number(was.qty || 0);
            if (Number.isFinite(localDelta) && Number.isFinite(remoteDelta) && localDelta <= 0 && remoteDelta <= 0) {
              const nextQty = Math.max(0, Number(curr.qty || 0) + localDelta);
              const nextStatus =
                nextQty <= 0 || mine.status === 'HABIS' || curr.status === 'HABIS'
                  ? 'HABIS'
                  : (mine.status || curr.status || 'AKTIF');
              upsertBase(id, curr);
              upsertLocal(id, {
                ...curr,
                qty: nextQty,
                status: nextStatus,
                updated_at: mine.updated_at || curr.updated_at,
                updated_by: mine.updated_by || curr.updated_by,
              });
              continue;
            }
          }
        }

        // 6b. Field-level 3-way merge with newer-timestamp tie-break (preserves both sides' disjoint edits)
        const localNewer = parseBatchTsMs(mine) >= parseBatchTsMs(curr);
        const merged: Record<string, any> = { ...curr };
        const keys = new Set<string>([
          ...Object.keys(batchBusiness(was)),
          ...Object.keys(batchBusiness(mine)),
          ...Object.keys(batchBusiness(curr)),
        ]);
        for (const k of keys) {
          const bVal = was ? was[k] : undefined;
          const lVal = mine[k];
          const rVal = curr[k];
          if (stableStringify(lVal) === stableStringify(rVal)) {
            if (rVal === undefined) delete merged[k];
            else merged[k] = rVal;
          } else if (was && stableStringify(rVal) === stableStringify(bVal)) {
            if (lVal === undefined) delete merged[k];
            else merged[k] = lVal;
          } else if (was && stableStringify(lVal) === stableStringify(bVal)) {
            if (rVal === undefined) delete merged[k];
            else merged[k] = rVal;
          } else if (k === 'deleted_at' || k === 'deleted_by') {
            if (mine.deleted_at || curr.deleted_at) {
              merged.deleted_at = mine.deleted_at || curr.deleted_at;
              merged.deleted_by = mine.deleted_by || curr.deleted_by;
            }
          } else {
            const winVal = localNewer ? lVal : rVal;
            if (winVal === undefined) delete merged[k];
            else merged[k] = winVal;
          }
        }
        // Align derived masuk-linked batch fields if parent masuk already agrees across local & remote
        const parentId = String(merged.masukId || '');
        if (parentId) {
          const lp = localMasukById.get(parentId);
          const rp = remoteMasukById.get(parentId);
          const agreedParent = lp && rp && stableStringify(business(lp)) === stableStringify(business(rp)) ? rp : null;
          if (agreedParent) {
            if (agreedParent.deleted_at) {
              merged.deleted_at = agreedParent.deleted_at;
              merged.deleted_by = agreedParent.deleted_by || merged.deleted_by;
            } else if (agreedParent.exp) {
              merged.qty = agreedParent.qty;
              merged.exp = agreedParent.exp;
              merged.lok = agreedParent.lok;
              merged.tglMasuk = agreedParent.tgl;
              merged.barcode = agreedParent.barcode;
              merged.sku = agreedParent.sku;
              merged.nama = agreedParent.nama;
              merged.by = agreedParent.by;
            }
          }
        }
        if (localNewer) {
          merged.updated_at = mine.updated_at || curr.updated_at;
          merged.updated_by = mine.updated_by || curr.updated_by;
        }
        upsertBase(id, curr);
        upsertLocal(id, merged);
      }
    }

    if (prevMutated) prevWh.batches = Array.from(oldMap.values());
    if (localMutated) localWh.batches = Array.from(localMap.values());
  }
}

const METADATA_DRIFT_COLLECTIONS = ['defect', 'inboundRegister', 'master'] as const;

// Eliminate false conflicts on non-movement collections caused solely by server vs client timestamp stamping.
export function reconcileMetadataDrift(base: any, local: any, remote: any) {
  for (const [wid, localWh] of Object.entries<any>(local.warehouses || {})) {
    const prevWh = base.warehouses?.[wid];
    const remoteWh = remote.warehouses?.[wid];
    if (!prevWh || !remoteWh) continue;

    for (const col of METADATA_DRIFT_COLLECTIONS) {
      const prevArr: any[] = Array.isArray(prevWh[col]) ? prevWh[col] : [];
      const localArr: any[] = Array.isArray(localWh[col]) ? localWh[col] : [];
      const remoteArr: any[] = Array.isArray(remoteWh[col]) ? remoteWh[col] : [];
      if (!localArr.length && !remoteArr.length) continue;

      const oldMap = new Map<string, any>();
      for (const r of prevArr) { const k = clientDeltaRecordKey(col, r); if (k) oldMap.set(k, r); }
      const localMap = new Map<string, any>();
      for (const r of localArr) { const k = clientDeltaRecordKey(col, r); if (k) localMap.set(k, r); }
      const remoteMap = new Map<string, any>();
      for (const r of remoteArr) { const k = clientDeltaRecordKey(col, r); if (k) remoteMap.set(k, r); }

      let prevMutated = false;
      let localMutated = false;

      for (const [k, mine] of localMap.entries()) {
        const curr = remoteMap.get(k);
        if (!curr) continue;
        const was = oldMap.get(k);
        const localChanged = stableStringify(mine) !== stableStringify(was);
        const remoteChanged = stableStringify(curr) !== stableStringify(was);
        if (!localChanged || !remoteChanged) continue;
        if (stableStringify(mine) === stableStringify(curr)) continue;

        if (stableStringify(batchBusiness(mine)) === stableStringify(batchBusiness(curr))) {
          localMap.set(k, { ...curr });
          oldMap.set(k, { ...curr });
          localMutated = true;
          prevMutated = true;
        } else if (was && stableStringify(batchBusiness(was)) === stableStringify(batchBusiness(curr))) {
          oldMap.set(k, { ...curr });
          localMap.set(k, {
            ...mine,
            created_at: curr.created_at ?? mine.created_at,
            created_by: curr.created_by ?? mine.created_by,
            tx_at: curr.tx_at ?? mine.tx_at,
          });
          prevMutated = true;
          localMutated = true;
        } else if (was && stableStringify(batchBusiness(was)) === stableStringify(batchBusiness(mine))) {
          localMap.set(k, { ...curr });
          oldMap.set(k, { ...curr });
          localMutated = true;
          prevMutated = true;
        }
      }

      if (prevMutated) prevWh[col] = Array.from(oldMap.values());
      if (localMutated) localWh[col] = Array.from(localMap.values());
    }
  }
}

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
    // Carry brand-new companion batches linked to retried masuk rows so masuk + batch stay atomic
    const batchEdit = collections.batches;
    if (batchEdit?.upserts?.length && sent.size > 0) {
      const prevBatchIds = new Set((base.warehouses[wid]?.batches || []).map((b: any) => b?.id));
      const currBatchIds = new Set((wh.batches || []).map((b: any) => b?.id));
      const keepBatches: any[] = [];
      const sendBatches: any[] = [];
      for (const b of batchEdit.upserts) {
        if (b?.id && b.masukId && sent.has(b.masukId) && !prevBatchIds.has(b.id) && !currBatchIds.has(b.id)) {
          sendBatches.push(b);
        } else {
          keepBatches.push(b);
        }
      }
      if (sendBatches.length) {
        retry.warehouses[wid] ??= { collections: {} };
        retry.warehouses[wid].collections.batches = { upserts: sendBatches };
      }
      if (keepBatches.length) batchEdit.upserts = keepBatches; else delete batchEdit.upserts;
      if (!batchEdit.upserts && !batchEdit.removes?.length) delete collections.batches;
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

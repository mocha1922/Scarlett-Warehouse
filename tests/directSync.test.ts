import {test} from 'node:test';
import assert from 'node:assert/strict';
import {recoverableRows,reconcileCounts,reconcileMovements} from '../src/app/core/directSync.ts';
import {ledgerError,computeWarehouseAvailableBalances} from '../api/_stockEngine.ts';

const row={id:'tx',sku:'123',lok:'A',qty:70,tgl:'2026-12-01',tx_at:'x',created_at:'x',updated_at:'x',noDoc:'PO1'};
const snap=(rows:any[])=>({warehouses:{gp1:{masuk:rows}}});
const draft=(rows:any[])=>({reason:'Perubahan bersamaan di gp1',delta:{warehouses:{gp1:{collections:{masuk:{upserts:rows}}}}}});
test('lost response with server timestamps does not duplicate an inbound',()=>{
 const remote=snap([{...row,updated_at:'server'}]),local=snap([row]);
 reconcileMovements(snap([]),local,remote);
 assert.deepEqual(local,remote);
 assert.deepEqual(recoverableRows(draft([row]),remote),{ready:[],unresolved:false});
});
test('unrelated inbound can leave a mixed conflict',()=>{
 const result=recoverableRows(draft([row,{...row,id:'edit',updated_at:'y'}]),snap([]));
 assert.equal(result.ready.length,1);assert.equal(result.unresolved,true);
});
test('never replay adjustments, edits, approvals or possible manual duplicates',()=>{
 for(const r of [{...row,ket:'Adjustment DCC 2026'},{...row,updated_at:'later'},{...row,sjApprovalDocument:'a'}])
  assert.equal(recoverableRows(draft([r]),snap([])).ready.length,0);
 assert.equal(recoverableRows(draft([row]),snap([{...row,id:'other'}])).ready.length,0);
});
test('two stockkeepers cannot spend 140 of 100',()=>{
 const a={opening:[{...row,qty:100}],keluar:[row]};
 assert.equal(ledgerError({},a),null);
 assert.match(ledgerError(a,{...a,keluar:[row,{...row,id:'b'}]})!,/40 PCS/);
 assert.equal(ledgerError(a,{...a,keluar:[row,{...row,id:'b',qty:30}]}),null);
});
test('stock validation never reuses a different warehouse index',()=>{
 for(const qty of [70,20]) assert.equal(computeWarehouseAvailableBalances({opening:[{...row,qty}]}).byLocSku.get('A|123'),qty);
});
test('different DCC lines merge while same line edits remain conflicts',()=>{
 const counts=(x,y)=>({warehouses:{gp1:{cycleCounts:[{id:'s',items:[{id:'a',lok:'A',x},{id:'b',lok:'B',y}]}]}}});
 const a=counts(1,0),b=counts(0,2),base=counts(0,0);
 reconcileCounts(base,a,b);assert.deepEqual(a,counts(1,2));assert.deepEqual(base,b);
 const prev=counts(0,0);reconcileCounts(prev,a,counts(2,0));assert.deepEqual(prev,counts(0,0));
});
test('legacy CREATE without document or newRows recovers using original ID',()=>{
 for(const [name,module] of Object.entries({masuk:'BARANG_MASUK',keluar:'BARANG_KELUAR',pindah:'PINDAH_LOKASI'})){
   const r={...row,noDoc:'',dari:'A',ke:'B'};
   const event={entityId:r.id,warehouseId:'gp1',module,action:'CREATE'};
   const d={reason:'Saldo Cycle Count berubah',delta:{warehouses:{gp1:{collections:{[name]:{upserts:[r]},auditLogs:{upserts:[event]}}}}}};
   const server={warehouses:{gp1:{[name]:[]}}};
   assert.equal(recoverableRows(d,server).ready[0].row.id,r.id);
   event.action='DELETE';
   assert.equal(recoverableRows(d,server).ready.length,0);
   event.action='CREATE';
   server.warehouses.gp1[name].push(r);
   assert.deepEqual(recoverableRows(d,server),{ready:[],unresolved:false});
 }
});
test('legacy bulk ID matches original WIB timestamp only',()=>{
 const at=Date.parse('2026-12-01T01:20:30Z'),ts='01/12/2026 08:20:30';
 const r={...row,id:'tx_'+at.toString(36)+'_abcde',noDoc:'',created_at:ts,updated_at:ts,tx_at:ts};
 const d={...draft([r]),at:at+1000};
 assert.equal(recoverableRows(d,snap([])).ready.length,1);
 assert.equal(recoverableRows(d,{warehouses:{gp1:{masuk:[],auditLogs:[{entityId:r.id,action:'DELETE'}]}}}).ready.length,0);
 d.at+=86400000;
 assert.equal(recoverableRows(d,snap([])).ready.length,0);
});
import {partitionRejected} from '../src/app/core/directSync.ts';
test('independent receipts skip review even when an older edit conflicts',()=>{
 const edit={...row,id:'old'};
 const d=draft([edit,row]).delta;
 const remote=snap([{...edit,qty:30}]);
 const result=partitionRejected(d,snap([edit]),remote,'Perubahan bersamaan di gp1');
 assert.deepEqual(result.retry.warehouses.gp1.collections.masuk.upserts,[row]);
 assert.deepEqual(result.rejected.warehouses.gp1.collections.masuk.upserts,[edit]);
 assert.equal(partitionRejected(draft([row]).delta,snap([]),snap([row]),'Perubahan bersamaan di gp1').retry,null);
});
test('only insufficient issue is rejected, remaining movements go straight back to CAS',()=>{
 const second={...row,id:'b'};
 const delta={warehouses:{gp1:{collections:{keluar:{upserts:[row,second]}}}}};
 const result=partitionRejected(delta,snap([]),snap([]),'Stok tidak cukup di A|123 (kurang 40 PCS).');
 assert.deepEqual(result.retry.warehouses.gp1.collections.keluar.upserts,[row]);
 assert.deepEqual(result.rejected.warehouses.gp1.collections.keluar.upserts,[second]);
 assert.equal(partitionRejected(result.rejected,snap([]),snap([]),'Stok tidak cukup di A|123 (kurang 40 PCS).').retry,null);
});

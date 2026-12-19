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

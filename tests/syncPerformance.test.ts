import {test} from 'node:test';
import assert from 'node:assert/strict';
import {computeSnapshotDelta,stableStringify} from '../api/_delta.ts';
import {sameSyncValue} from '../src/app/core/syncEquality.ts';
import {computeClientSnapshotDelta} from '../src/app/core/warehouseDelta.ts';
import {planInbound} from '../src/app/core/archiveInbound.ts';

test('comparator matches canonical JSON for nested records and missing values',()=>{
 const samples=[null,0,false,'0',{},[],{v:undefined},{v:null},{v:0},{qty:1,b:[null,{}]},
 {b:[undefined,{}],qty:1},{v:[1,2]},{v:[2,1]},{nested:{lok:'A',qty:10}},{nested:{qty:10,lok:'A'}}];
 for(const a of samples) for(const b of samples)
  assert.equal(sameSyncValue(a,b),stableStringify(a)===stableStringify(b));
});

test('10,000 rows in two warehouses send a single count edit and preserve deletes',()=>{
 const rows=Array.from({length:10000},(_,i)=>({id:'tx'+i,sku:String(i),qty:i,detail:{exp:'2028-01-01'}}));
 const warehousesMeta=[{id:'a',nama:'A'},{id:'b',nama:'B'}];
 const warehouses={a:{masuk:rows},b:{masuk:rows}};
 const next={...warehouses,b:structuredClone(warehouses.b)};
 next.b.masuk[42].qty=246;
 next.b.masuk.pop();
 const expected={warehouses:{b:{collections:{masuk:{upserts:[next.b.masuk[42]],removes:['tx9999']}}}}};
 assert.deepEqual(computeSnapshotDelta(warehousesMeta,warehouses,warehousesMeta,next),expected);
 assert.deepEqual(computeClientSnapshotDelta({warehousesMeta,warehouses},{warehousesMeta,warehouses:next}),expected);
});
test('archive respects distinct document numbers, detects re-entry and deletion',()=>{
 const row={id:'1',sku:'A',lok:'L',tgl:'2026-12-19',noDoc:'PO 01',qty:1};
 const draft={delta:{warehouses:{a:{collections:{masuk:{upserts:['2','3','4'].map(id=>({...row,id,noDoc:id==='2'?'po 01':'PO 02',created_at:'x',updated_at:'x',tx_at:'x'}))}}}}}};
 const out=planInbound([draft],'a',{masuk:[row],auditLogs:[{entityId:'4',action:'SOFT_DELETE'}]});
 assert.deepEqual(out.map(x=>!!x.status),[true,false,true]);
});

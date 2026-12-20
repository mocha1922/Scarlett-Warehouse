import {test} from 'node:test';
import assert from 'node:assert/strict';
import {planInbound,submitInbound} from '../src/app/core/archiveInbound.ts';
const r={id:'a',sku:'123',tgl:'2026-12-19',qty:20,created_at:'x',updated_at:'x',tx_at:'x'};
const archive=(rows:any[])=>({delta:{warehouses:{gp1:{collections:{masuk:{upserts:rows}}}}}});
test('archived and rejected copies upload once with original ID and latest revision',async()=>{
 const draft=archive([r]);
 const plan=planInbound([draft,draft],'gp1',{masuk:[]});
 assert.equal(plan.length,1);
 assert.equal(await submitInbound(plan,42,'gp1',async payload=>{
  assert.deepEqual(payload,{mode:'delta',baseRevision:42,delta:{warehouses:{gp1:{collections:{masuk:{upserts:[r]}}}}}});
  return {ok:true,revision:43};
 }),1);
 assert.equal(planInbound([draft],'gp1',{masuk:[r]})[0].status,'Sudah masuk server');
 assert.equal(planInbound([draft],'gp2',{masuk:[]}).length,0);
});
test('do not reinsert modified, duplicate, deleted or linked transactions',()=>{
 for(const current of [r,{...r,id:'b'},{...r,qty:2},{...r,deleted_at:'y'}])
   assert.ok(planInbound([archive([r])],'gp1',{masuk:[current]})[0].status);
 for(const row of [{...r,updated_at:'y'},{...r,ket:'Adjustment DCC 1'},{...r,qty:0}])
   assert.ok(planInbound([archive([row])],'gp1',{masuk:[]})[0].status);
});
test('no success message on conflict or lost acknowledgement',async()=>{
 const plan=planInbound([archive([r])],'gp1',{masuk:[]});
 await assert.rejects(submitInbound(plan,4,'gp1',async()=>{throw Error('409')}),/409/);
 await assert.rejects(submitInbound(plan,4,'gp1',async()=>({ok:true,revision:4})),/Belum/);
});

import {inboundBatch} from '../src/app/core/archiveInbound.ts';
const prefix='scarlett-review:v1:user:stockkeeper:';
function storage(entries:Record<string,any>):Storage {
  const values=Object.fromEntries(Object.entries(entries).map(([k,v])=>[k,JSON.stringify(v)]));
  return Object.assign(values,{getItem:(k:string)=>values[k]??null}) as unknown as Storage;
}
test('checked and rejected inbound use one batch, scoped to user, revision and warehouse',()=>{
 const source=storage({[prefix+'1']:archive([r]),['checked:'+prefix+'1']:1,
 ['rejected:'+prefix+'2']:archive([r,{...r,id:'b',sku:'B'}]),
 [prefix+'3']:{...archive([{...r,id:'other',sku:'3'}]),serverRevision:9},
 'unrelated':archive([{...r,id:'x',sku:'X'}])});
 assert.equal(inboundBatch(source,prefix,'gp2',{masuk:[]},8).ready.length,0);
 const first=inboundBatch(source,prefix,'gp1',{masuk:[]},8);
 assert.deepEqual(first.ready.map(i=>i.row.id),['a','b']);
 assert.equal(first.complete.length,0);
 const ack=inboundBatch(source,prefix,'gp1',{masuk:first.ready.map(i=>i.row)},8);
 assert.equal(ack.ready.length,0);
 assert.equal(ack.complete.length,2);
});
test('100-row cap, retry after lost response checks server IDs before next upload',async()=>{
 const rows=Array.from({length:105},(_,i)=>({...r,id:'id'+i,sku:'sku'+i}));
 const source=storage({[prefix+'bulk']:archive(rows)});
 const batch=inboundBatch(source,prefix,'gp1',{masuk:[]},1);
 assert.equal(batch.ready.length,100);
 let persisted=[];
 await assert.rejects(submitInbound(batch.ready,1,'gp1',async body=>{
   persisted=body.delta.warehouses.gp1.collections.masuk.upserts;
   throw new Error('offline');
 }));
 const next=inboundBatch(source,prefix,'gp1',{masuk:persisted},2);
 assert.equal(next.ready.length,5);
 assert.equal(next.ready[0].row.id,'id100');
 assert.equal(inboundBatch(source,prefix,'gp1',{masuk:rows},3).complete.length,1);
});
test('duplicate versions, linked counts and completed receipts are never automatically replayed',()=>{
 const d=archive([{...r,id:'dcc'}]);
 Object.assign(d.delta.warehouses.gp1.collections,{cycleCounts:{upserts:[{}]}});
 const source=storage({[prefix+'1']:archive([r]),[prefix+'2']:archive([{...r,qty:30}]),
 [prefix+'3']:d,[prefix+'4']:archive([{...r,id:'old',sku:'old'}]),['inbound-ok:'+prefix+'4']:1});
 assert.equal(inboundBatch(source,prefix,'gp1',{masuk:[]},9).ready.length,0);
});

import {readFileSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
import {runInNewContext} from 'node:vm';
test('automatic upload is single flight, rechecks after conflict and stops after acknowledgement',async()=>{
 const file=readFileSync('src/app/core/warehouseRegistry.ts','utf8');
 const fn=stripTypeScriptTypes(file.slice(file.indexOf('let archiveBusy='),file.indexOf('// Work from an acknowledged')));
 const source=storage({[prefix+'a']:archive([r])});
 source.setItem=(k,v)=>{source[k]=v};
 let saves=0,pulls=0;
 const state={revision:3,lastSyncedSnapshot:{warehouses:{gp1:{masuk:[] as any[]}}}};
 const ctx:any={localStorage:source,document:{hidden:false},appState:{authTransitionSeq:1,pinTransitionSeq:1},
   reviewPrefix:()=>prefix,getEffectiveRole:()=>'',syncLoopActive:true,inboundBatch,submitInbound,
   realtimePending:false,showToast(){},drainRealtimeUpdate(){pulls++},
   window:{__sgpCloud:{warehouse:{saveState:async(body)=>{
     saves++;
     assert.equal(body.baseRevision,state.revision);
     if(saves===1)throw Object.assign(Error('conflict'),{status:409});
     return {ok:true,revision:5};
   }}}}};
 const run=runInNewContext(fn+'\nuploadArchivedInbound',ctx);
 const tick=()=>new Promise(resolve=>setImmediate(resolve));
 run(prefix,state);run(prefix,state);await tick();
 assert.equal(saves,1);assert.equal(pulls,1);
 state.revision=4;run(prefix,state);await tick();
 assert.equal(saves,2);assert.equal(pulls,2);
 state.revision=5;state.lastSyncedSnapshot.warehouses.gp1.masuk=[r];
 run(prefix,state);run(prefix,state);await tick();
 assert.equal(saves,2);assert.equal(source.getItem('inbound-ok:'+prefix+'a'),'1');
});

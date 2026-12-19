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

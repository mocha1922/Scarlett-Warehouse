import assert from 'node:assert/strict';
import { test } from 'node:test';
import { catalog, defaultCounts, physicalReport, compareLocked, integerCell } from '../src/app/core/combinedCycleReconciliation.ts';
const p={sku:'261',nama:'SCARLETT-ACNE-DAY CREAM-48X20GR'};
const snap={at:'2026-12-07T12:00:00Z',revision:1,master:catalog([p]),stock:[
  {...p,warehouse:'gudangBaru' as const,lok:'GB1G019',qty:624},
  {...p,warehouse:'gp1' as const,lok:'A0201',qty:400},
  {...p,warehouse:'gp1' as const,lok:'A0301',qty:343},
  {...p,warehouse:'gp1' as const,lok:'SA01A.01',qty:100},
]};
test('LT1 replaces system stock, not added twice',()=>{
  const counts=defaultCounts(snap,[]).map(r=>({...r,pcs:23,dus:0,stdCtn:48}));
  const report=physicalReport(snap,counts,'loose',true,[]);
  assert.equal(report.ready,true);
  assert.equal(report.report[0].total,1390);
  assert.equal(report.report[0].lt1,23);
});
test('blank count is not zero',()=>{
  assert.equal(physicalReport(snap,defaultCounts(snap,[]),'loose',true,[]).ready,false);
  assert.equal(physicalReport(snap,defaultCounts(snap,[]).map(r=>({...r,pcs:0})), 'loose',true,[]).report[0].total,1367);
});
test('locked snapshot compare and historical delta',()=>{
  const report=physicalReport(snap,defaultCounts(snap,[]).map(r=>({...r,pcs:23})), 'loose',true,[]);
  const c=compareLocked({at:snap.at,version:1,snapshotAt:snap.at,rows:report.report},snap.master,[{...p,qty:1400}],{'261':-5});
  assert.equal(c.rows[0].actual,-10);assert.equal(c.rows[0].change,-5);
});
test('invalid qty rejected',()=>{assert.throws(()=>integerCell('abc'));assert.equal(integerCell(''),null);});
test('unknown location blocks export',()=>{
  const s={...snap,stock:[...snap.stock,{...p,warehouse:'gp1' as const,lok:'UNKNOWN',qty:2}]};
  assert.equal(physicalReport(s,defaultCounts(s,[]).map(r=>({...r,pcs:23})),'loose',true,[]).ready,false);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { catalog, defaultCounts, physicalReport, compareLocked, integerCell } from '../src/app/core/combinedCycleReconciliation.ts';
const p={sku:'261',nama:'SCARLETT-ACNE-DAY CREAM-48X20GR'};
const snapshot={at:'2026-12-07T12:00:00Z',revision:1,master:catalog([p]),stock:[
 {...p,warehouse:'gudangBaru' as const,lok:'GB-NEW-RACK',qty:624},
 {...p,warehouse:'gp1' as const,lok:'A0201',qty:400},
 {...p,warehouse:'gp1' as const,lok:'A0301',qty:343},
 {...p,warehouse:'gp1' as const,lok:'SA01A.01',qty:100},
]};
const counts=(pcs:number|null)=>defaultCounts(snapshot,[]).map(r=>({...r,pcs,dus:0}));
test('new Gudang Baru rack and LT1 replacement',()=>{const r=physicalReport(snapshot,counts(23),'loose',true,[]);assert.equal(r.ready,true);assert.equal(r.report[0].total,1390);assert.equal(r.report[0].lt1,23);});
test('blank is not zero',()=>{assert.equal(physicalReport(snapshot,counts(null),'loose',true,[]).ready,false);assert.equal(physicalReport(snapshot,counts(0),'loose',true,[]).report[0].total,1367);});
test('full carton conversion',()=>{const r=physicalReport(snapshot,counts(23).map(x=>({...x,dus:2})), 'full',false,[]);assert.equal(r.report[0].lt1,119);});
test('loose requires explicit coverage',()=>assert.equal(physicalReport(snapshot,counts(23),'loose',false,[]).ready,false));
test('historical difference separate',()=>{const r=physicalReport(snapshot,counts(23),'loose',true,[]);const c=compareLocked({at:snapshot.at,version:1,snapshotAt:snapshot.at,rows:r.report},snapshot.master,[{...p,qty:1400}],{'261':-5});assert.equal(c.rows[0].actual,-10);assert.equal(c.rows[0].change,-5);});
test('WMS missing is not match',()=>{const r=physicalReport(snapshot,counts(23),'loose',true,[]);const c=compareLocked({at:snapshot.at,version:1,snapshotAt:snapshot.at,rows:r.report},snapshot.master,[]);assert.equal(c.rows[0].actual,null);assert.equal(c.compared,0);});
test('invalid and blank qty',()=>{assert.throws(()=>integerCell('abc'));assert.equal(integerCell(''),null);assert.equal(integerCell('1.390'),1390);});
test('negative source stock and unmapped GP1 block lock',()=>{for(const row of [{...p,warehouse:'gp1' as const,lok:'UNKNOWN',qty:2},{...p,warehouse:'gudangBaru' as const,lok:'GB1',qty:-2}])assert.equal(physicalReport({...snapshot,stock:[...snapshot.stock,row]},counts(23),'loose',true,[]).ready,false);});

import test from 'node:test';
import assert from 'node:assert/strict';
import { getOrComputeWarehouseStockIndex, removalError } from '../api/_stockEngine.ts';

const item = {sku:'5000054', barcode:'ABC', lok:'A1', nama:'Test', qty:12};
const tx = {...item, id:'rm', n:1, tgl:'2026-12-22', stockRemoval:true, removalBalance:12, ket:'Hapus Stok Aktif · Salah input'};
const rows = wh => getOrComputeWarehouseStockIndex(-1,'test',wh).rows;
for (const mode of ['mut','all']) {
  test('remove one location and variant, preserve other balances and allow restock '+mode,()=>{
    const base = {mode,[mode==='all'?'allstock':'opening']:[item,{...item,lok:'A2'},{...item,barcode:'XYZ'}]};
    const after = {...base,keluar:[tx]};
    assert.equal(removalError(base,after,[tx]),null);
    assert.equal(rows(after).length,2);
    assert.equal(rows(after).some(r=>r.lok==='A1' && r.barcode==='ABC'),false);
    const restocked = {...after,masuk:[{...item,n:1,tgl:tx.tgl,qty:4}]};
    assert.equal(rows(restocked).find(r=>r.lok==='A1' && r.barcode==='ABC')?.qty,4);
    assert.ok(removalError(after,{...after,keluar:[tx,{...tx,id:'retry'}]},[{...tx,id:'retry'}]));
    assert.ok(removalError(base,restocked,[tx]));
  });
}
test('negative correction and stale balance rejection',()=>{
  const base = {opening:[{...item,qty:-12}]};
  const correction = {...tx,removalBalance:-12};
  const after = {...base,masuk:[correction]};
  assert.equal(removalError(base,after,[correction]),null);
  assert.equal(rows(after).length,0);
  assert.ok(removalError({opening:[{...item,qty:-13}]},after,[correction]));
});

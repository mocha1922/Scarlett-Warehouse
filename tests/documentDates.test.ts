import assert from 'node:assert/strict';
import test from 'node:test';
import { datedKey, receiptKeyFor } from '../src/app/core/documentDates.ts';

const a = {noDoc:' PO/12 ',tgl:'2026-12-01',sku:'001'};
const b = {...a,noDoc:'po/12',tgl:'2026-12-02'};
const later = {...a,tgl:'2026-12-04'};

test('SJ separates dates, normalizes number and date, and keeps SKUs together', () => {
  assert.notEqual(datedKey(a),datedKey(b));
  assert.equal(datedKey(a),datedKey({po_delivery_number:'PO/12',tgl:'01/12/2026',sku:'002'}));
});
test('late receipts match a unique SJ, but do not guess between reused numbers', () => {
  assert.equal(receiptKeyFor([a,a])(later),datedKey(a));
  const resolve = receiptKeyFor([a,b,b]);
  assert.equal(resolve(a),datedKey(a));
  assert.equal(resolve(b),datedKey(b));
  assert.equal(resolve(later),datedKey(later));
  assert.equal(resolve({...later,ancanthoDone:true,sjApprovalDocument:'PO/12',sjApprovalDate:a.tgl}),datedKey(a));
});

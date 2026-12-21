import test from 'node:test';
import assert from 'node:assert/strict';
import { groupLocations } from '../src/app/views/occupancy.ts';

test('occupancy uses unique master codes and positive stock, retaining negative warnings', () => {
  const result = groupLocations([' a2 ', 'A2', 'A1', '', 'A10', 'B'], [
    { lok: 'A1', sku: 'x', qty: 0 },
    { lok: 'A2', sku: 'y', qty: -2 },
    { lok: 'A2', sku: 'z', qty: 1, nama: 'Velvet', barcode: '001' },
    { lok: 'A10', sku: 'z', qty: -1 },
    { lok: 'OUT', sku: 'x', qty: 3 },
  ]);
  assert.deepEqual(result.map(l => [l.code, l.filled, l.minus]), [
    ['A1', false, false], ['A2', true, true], ['A10', false, true], ['B', false, false],
  ]);
  assert.match(result[1].search, /velvet 001/);
});

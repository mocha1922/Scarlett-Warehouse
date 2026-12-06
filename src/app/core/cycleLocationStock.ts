import { filterActiveRecords } from './auditTimestamp.ts';
import { normBarcode, normLoc, normSku } from '../utils/format.ts';

export function cycleLineKey(row) {
  return JSON.stringify([normLoc(row.lok), normSku(row.sku), normBarcode(row.barcode)]);
}

// Keep barcode variants separate even when the general stock view groups a SKU.
export function cycleLocationStock(d, throughDate = '') {
  const stock = new Map<string, any>();
  function add(row, location, qty) {
    const lok = normLoc(location);
    const sku = normSku(row.sku || row.barcode);
    if (!lok || !sku) return;
    const line = { lok, sku, barcode: normBarcode(row.barcode), nama: row.nama || sku, qty: 0 };
    const key = cycleLineKey(line);
    const current = stock.get(key) || line;
    current.qty += Number(qty || 0);
    stock.set(key, current);
  }
  for (const row of filterActiveRecords(d.mode === 'all' ? d.allstock : d.opening)) add(row, row.lok, row.qty);
  for (const kind of ['masuk', 'keluar', 'pindah']) {
    for (const row of filterActiveRecords(d[kind])) {
      if (!row.tgl || (throughDate && row.tgl > throughDate) || (d.cutoff && row.tgl < d.cutoff) || (d.mode === 'all' && row.n !== 1)) continue;
      if (kind === 'pindah') {
        add(row, row.dari, -Math.abs(row.qty));
        add(row, row.ke, Math.abs(row.qty));
      } else add(row, row.lok, kind === 'masuk' ? row.qty : -Math.abs(row.qty));
    }
  }
  return stock;
}

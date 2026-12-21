import { parseDate } from '../utils/format.js';

export function documentNumber(row) {
  return String(row.noDoc || row.po_delivery_number || '').trim().toUpperCase();
}

export function datedKey(row) {
  const number = documentNumber(row);
  return number ? JSON.stringify([number, parseDate(row.tgl) || String(row.tgl || '')]) : '';
}

export function label(key: string) {
  return JSON.parse(key).filter(Boolean).join(' · ');
}

// Keep cross-day receipts for unique numbers. Never guess between two dated SJ.
export function receiptKeyFor(register: any[]) {
  const single = new Map<string,string>();
  for (const row of register) {
    const number = documentNumber(row);
    const key = datedKey(row);
    single.set(number, single.has(number) && single.get(number) !== key ? '' : key);
  }
  return (row: any) => {
    const number = documentNumber(row);
    if (row.ancanthoDone && row.sjApprovalDocument === number && row.sjApprovalDate)
      return datedKey({noDoc:number, tgl:row.sjApprovalDate});
    return single.get(number) || datedKey(row);
  };
}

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
// Explicitly linked receipts (inboundLineId) always resolve directly to their linked SJ line.
export function receiptKeyFor(register: any[]) {
  const single = new Map<string,string>();
  const byLineId = new Map<string,string>();
  for (const row of register) {
    if (!row || row.deleted_at) continue;
    const number = documentNumber(row);
    const key = datedKey(row);
    if (row.id && key) byLineId.set(String(row.id), key);
    single.set(number, single.has(number) && single.get(number) !== key ? '' : key);
  }
  return (row: any) => {
    const lid = String(row?.inboundLineId || '').trim();
    if (lid && byLineId.has(lid)) return byLineId.get(lid)!;
    const number = documentNumber(row);
    if (row.ancanthoDone && row.sjApprovalDocument === number && row.sjApprovalDate)
      return datedKey({noDoc:number, tgl:row.sjApprovalDate});
    return single.get(number) || datedKey(row);
  };
}

/**
 * Compute an arrival-scoped document key when the same (SJ, date) appears across
 * multiple distinct vehicle arrivals (Receiving IDs). When only one arrival has
 * that (SJ, date), returns the standard datedKey for 100% legacy compatibility.
 */
export function multiArrivalDocKeysFrom(register: any[]): Set<string> {
  const arrivalsPerDoc = new Map<string, Set<string>>();
  for (const row of register) {
    if (!row || row.deleted_at) continue;
    const dk = datedKey(row);
    if (!dk) continue;
    const aid = String(row.arrivalId || row.receivingId || '').trim() || '__legacy__';
    if (!arrivalsPerDoc.has(dk)) arrivalsPerDoc.set(dk, new Set());
    arrivalsPerDoc.get(dk)!.add(aid);
  }
  const multi = new Set<string>();
  for (const [dk, set] of arrivalsPerDoc.entries()) {
    if (set.size > 1) multi.add(dk);
  }
  return multi;
}

export function arrivalScopedDocKey(row: any, multiDocKeys?: Set<string>): string {
  const dk = datedKey(row);
  if (!dk) return '';
  const aid = String(row?.arrivalId || row?.receivingId || '').trim();
  if (aid && multiDocKeys?.has(dk)) {
    const parsed = JSON.parse(dk);
    return JSON.stringify([parsed[0], parsed[1], aid]);
  }
  return dk;
}

export function extractBaseDatedKey(scopedKey: string): string {
  if (!scopedKey) return '';
  try {
    const arr = JSON.parse(scopedKey);
    if (Array.isArray(arr) && arr.length >= 2) {
      return JSON.stringify([arr[0], arr[1]]);
    }
  } catch {
    // ignore
  }
  return scopedKey;
}

export function extractArrivalIdFromScopedKey(scopedKey: string): string {
  if (!scopedKey) return '';
  try {
    const arr = JSON.parse(scopedKey);
    if (Array.isArray(arr) && arr.length >= 3 && typeof arr[2] === 'string') {
      return arr[2];
    }
  } catch {
    // ignore
  }
  return '';
}

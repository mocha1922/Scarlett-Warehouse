import { buildPhysicalStock, warehouseArea } from './combinedCycleCount.ts';
import { normLoc, normSku } from '../utils/format.ts';

export type Product = { sku: string; nama: string; stdCtn?: number };
export type Stock = Product & { warehouse: 'gudangBaru' | 'gp1'; lok: string; qty: number; barcode?: string; key?: string };
export type Count = Product & { lok: string; dus: number | null; pcs: number | null; stdCtn: number };
export type WmsLine = Product & { qty: number };
export type Area = 'gudangBaru' | 'lt1' | 'lt2' | 'lt3' | 'exclude';
export type Mapping = { warehouse: Stock['warehouse']; lok: string; area: Area };
export type Snapshot = { at: string; revision: number; master: Product[]; stock: Stock[] };
export type Mode = 'full' | 'loose';
export type ReportRow = { sku: string; nama: string; gudangBaru: number; lt2: number; lt3: number; lt1: number; incomplete: boolean; total: number | null };
export type LockedReport = { at: string; version: number; snapshotAt: string; rows: ReportRow[] };
export const normalizedName = (v: unknown) => String(v ?? '').trim().replace(/\s+/g, ' ').toUpperCase();
const validSku = (v: unknown) => { const s = normSku(v); return s && !['-', 'N/A', 'NULL', '0'].includes(s) ? s : ''; };
export const displaySku = (sku: string) => sku.startsWith('@NAME:') ? '' : sku;
export function catalog(products: Product[]): Product[] {
  const known = new Map<string, Product>();
  const names = new Map<string, Set<string>>();
  for (const p of products) {
    const sku = validSku(p.sku), nama = String(p.nama ?? '').trim(), name = normalizedName(nama);
    if (!sku || !name) continue;
    if (!known.has(sku)) known.set(sku, {sku, nama, stdCtn:p.stdCtn||Number(nama.match(/(?:^|[-\s])(\d+)\s*X\s*\d/i)?.[1])||0});
    if (!names.has(name)) names.set(name, new Set());
    names.get(name)!.add(sku);
  }
  for (const p of products) {
    const name = normalizedName(p.nama);
    if (validSku(p.sku) || !name || names.has(name)) continue;
    const sku = '@NAME:' + name;
    if (!known.has(sku)) known.set(sku, {sku, nama: String(p.nama).trim()});
  }
  return [...known.values()];
}
export function resolveProduct(master: Product[], row: Product): Product | null {
  const sku = validSku(row.sku);
  const direct = sku ? master.find(p => p.sku === sku) : undefined;
  if (direct) {
    if (normalizedName(row.nama) && normalizedName(direct.nama) !== normalizedName(row.nama)) {
      const candidates = master.filter(p => normalizedName(p.nama) === normalizedName(row.nama));
      if (candidates.length && !candidates.some(p => p.sku === direct.sku)) return null;
    }
    return direct;
  }
  const name = normalizedName(row.nama);
  const matches = name ? master.filter(p => normalizedName(p.nama) === name) : [];
  return matches.length === 1 ? matches[0] : null;
}
export function mappingMap(mappings: Mapping[]) {
  return new Map(mappings.map(m => [JSON.stringify([m.warehouse, normLoc(m.lok)]), m.area]));
}
export function defaultCounts(snapshot: Snapshot, mappings: Mapping[]): Count[] {
  const rows = new Map<string, Count>();
  const overrides = mappingMap(mappings);
  for (const line of snapshot.stock) {
    if (line.warehouse !== 'gp1' || !line.qty || warehouseArea('gp1', line.lok, overrides) !== 'lt1') continue;
    const p = resolveProduct(snapshot.master, line);
    if (!p) continue;
    const lok = normLoc(line.lok);
    const key = JSON.stringify([p.sku, lok]);
    if (!rows.has(key)) rows.set(key, {...p, lok, dus: null, pcs: null, stdCtn: p.stdCtn || 0});
  }
  return [...rows.values()];
}
export function physicalReport(snapshot: Snapshot, counts: Count[], mode: Mode, covered: boolean, mappings: Mapping[]) {
  const overrides = mappingMap(mappings);
  const stock = snapshot.stock.map(r => {
    const p = resolveProduct(snapshot.master, r);
    return p ? {...r, ...p} : {...r, sku: '@UNMAPPED:' + r.sku, nama: ''};
  });
  const physical = counts.map(r => {
    const p = resolveProduct(snapshot.master, r);
    return {...r, ...(p || {sku: '@UNMAPPED:' + r.sku, nama: ''}), mode, cartonsCoveredElsewhere: covered};
  });
  const result = buildPhysicalStock(snapshot.master, stock, physical, overrides);
  return {...result, ready: result.ready && (mode !== 'loose' || covered)};
}
export function compareLocked(report: LockedReport, master: Product[], wms: WmsLine[], previous: Record<string, number | null> = {}) {
  const sums = new Map<string, number>();
  const unresolved: WmsLine[] = [];
  for (const line of wms) {
    const p = resolveProduct(master, line);
    if (!p || !Number.isSafeInteger(line.qty) || line.qty < 0) { unresolved.push(line); continue; }
    const total=(sums.get(p.sku)||0)+line.qty;
    if(!Number.isSafeInteger(total)){unresolved.push(line);continue;}
    sums.set(p.sku,total);
  }
  const allRows = [...report.rows];
  const existing = new Set(allRows.map(r=>r.sku));
  for(const [sku] of sums) if(!existing.has(sku)){const p=master.find(x=>x.sku===sku);allRows.push({sku,nama:p?.nama||sku,gudangBaru:0,lt2:0,lt3:0,lt1:0,incomplete:true,total:null});}
  const rows = allRows.map(row => {
    const qty = sums.get(row.sku);
    const actual = row.total === null || qty === undefined ? null : row.total - qty;
    const prev = Object.prototype.hasOwnProperty.call(previous, row.sku) ? previous[row.sku] : null;
    return {...row, wms: qty ?? null, actual, previous: prev, change: actual === null || prev === null ? null : actual - prev,
      status: row.total === null ? 'BELUM LENGKAP' : qty === undefined ? 'NOT FOUND IN WMS' : actual === 0 ? 'MATCH' : actual! > 0 ? 'PLUS' : 'MINUS'};
  });
  const valid = rows.filter(r => r.actual !== null);
  return {rows, unresolved, net: valid.reduce((s,r)=>s+r.actual!,0), gross: valid.reduce((s,r)=>s+Math.abs(r.actual!),0),
    match: valid.filter(r=>r.actual===0).length, compared: valid.length};
}
export function integerCell(value: unknown): number | null {
  if (value === null || value === undefined || String(value).trim() === '') return null;
  const s = String(value).trim();
  const cleaned=/^\d{1,3}(?:[.,]\d{3})+$/.test(s)?s.replace(/[.,]/g,''):s;
  if (!/^\d+$/.test(cleaned)) throw new Error('Qty wajib bilangan bulat non-negatif: ' + s);
  const n = Number(cleaned);
  if (!Number.isSafeInteger(n)) throw new Error('Qty terlalu besar');
  return n;
}

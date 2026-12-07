import { normLoc, normSku } from '../utils/format.ts';

type Area = 'gudangBaru' | 'lt1' | 'lt2' | 'lt3';
type Warehouse = 'gudangBaru' | 'gp1';
type Product = { sku: string; nama: string };
type Stock = Product & { warehouse: Warehouse; lok: string; qty: number };
type Count = Product & {
  lok: string; dus: number | null; pcs: number | null; stdCtn: number;
  mode?: 'full' | 'loose'; cartonsCoveredElsewhere?: boolean;
};

function rackRange(prefix: string, start: number, end: number) {
  return Array.from({length: end - start + 1}, (_, i) => prefix + String(start + i).padStart(3, '0'));
}

const newWarehouseRacks = new Set([
  ...rackRange('GB1E', 1, 11).filter(code => code !== 'GB1E002'),
  ...rackRange('GB1F', 1, 18), ...rackRange('GB1G', 1, 20),
  ...rackRange('GB1H', 1, 18), ...rackRange('GB1I', 1, 21),
  ...rackRange('GB1K', 1, 13), ...rackRange('GB1L', 1, 3), 'GB1R001',
  ...rackRange('GB2F', 1, 19).filter(code => code !== 'GB2F016'),
  ...rackRange('GB2G', 1, 20), ...rackRange('GB2H', 1, 19), ...rackRange('GB2L', 1, 3),
]);

export function warehouseArea(warehouse: Warehouse, location: string, overrides: ReadonlyMap<string, Area | 'exclude'> = new Map()) {
  const code = normLoc(location);
  const explicit = overrides.get(JSON.stringify([warehouse, code]));
  if (explicit) return explicit;
  if (warehouse === 'gudangBaru') return code ? 'gudangBaru' : null;
  if (/^[A-Z]02\d{2}$/.test(code) || code === 'STAGING.LT2') return 'lt2';
  if (/^[A-Z]03\d{2}$/.test(code) || code === 'STAGING.LT3') return 'lt3';
  if (/^S[A-Z]01[A-Z]\.\d{2}$/.test(code) || code === 'LANTAI 1' || code === 'STAGING.LT1') return 'lt1';
  return null;
}

export function countPieces(line: Count): number | null {
  if (line.pcs === null || !Number.isSafeInteger(line.pcs) || line.pcs < 0) return null;
  if (line.mode === 'loose') return line.cartonsCoveredElsewhere ? line.pcs : null;
  if (line.dus === null || !Number.isSafeInteger(line.dus) || line.dus < 0) return null;
  if (line.dus && (!Number.isSafeInteger(line.stdCtn) || line.stdCtn < 1)) return null;
  const total = line.dus ? line.dus * line.stdCtn + line.pcs : line.pcs;
  return Number.isSafeInteger(total) ? total : null;
}

export function buildPhysicalStock(master: Product[], stock: Stock[], counts: Count[],
  overrides?: ReadonlyMap<string, Area | 'exclude'>) {
  const products = new Map(master.filter(p => normSku(p.sku)).map(p => [normSku(p.sku), p]));
  const normalizeName = (name: string) => String(name || '').trim().replace(/\s+/g, ' ').toUpperCase();
  const byName = new Map<string, string[]>();
  for (const [sku, p] of products) {
    const name = normalizeName(p.nama);
    if (name) byName.set(name, [...(byName.get(name) || []), sku]);
  }
  function resolve(p: Product) {
    const sku = normSku(p.sku);
    if (products.has(sku)) return sku;
    const candidates = byName.get(normalizeName(p.nama));
    return candidates?.length === 1 ? candidates[0] : null;
  }
  const rows = new Map([...products].map(([sku, p]) => [sku, {sku, nama:p.nama, gudangBaru:0, lt2:0, lt3:0, lt1:0, incomplete:false}]));
  const issues: { code: string; sku: string; lok: string }[] = [];
  const expected = new Set<string>();
  const counted = new Set<string>();
  function issue(code: string, line: Product & {lok:string}) {
    issues.push({ code, sku:line.sku, lok:line.lok });
  }
  for (const line of stock) {
    if (!line.qty) continue;
    if (!Number.isSafeInteger(line.qty) || line.qty < 0) { issue('NEGATIVE_OR_INVALID_STOCK', line); continue; }
    const area = warehouseArea(line.warehouse, line.lok, overrides);
    if (area === 'exclude') continue;
    if (!area) { issue('LOCATION_MAPPING', line); continue; }
    const sku = resolve(line);
    if (!sku) { issue('PRODUCT_MAPPING', line); continue; }
    if (area === 'lt1') expected.add(JSON.stringify([sku,normLoc(line.lok)]));
    else rows.get(sku)![area] += line.qty;
  }
  for (const line of counts) {
    if (warehouseArea('gp1', line.lok, overrides) !== 'lt1') { issue('LOCATION_MAPPING', line); continue; }
    const sku = resolve(line);
    if (!sku) { issue('PRODUCT_MAPPING', line); continue; }
    const key = JSON.stringify([sku,normLoc(line.lok)]);
    const row = rows.get(sku)!;
    if (counted.has(key)) { issue('DUPLICATE_COUNT', line); row.incomplete = true; continue; }
    counted.add(key);
    const pieces = countPieces(line);
    if (pieces === null) row.incomplete = true;
    else row.lt1 += pieces;
  }
  for (const key of expected) if (!counted.has(key)) rows.get(JSON.parse(key)[0])!.incomplete = true;
  const report = [...rows.values()].map(row => ({
    ...row, total: row.incomplete ? null : row.gudangBaru + row.lt2 + row.lt3 + row.lt1,
  }));
  return { report, issues, ready: !issues.length && report.every(row => !row.incomplete) };
}

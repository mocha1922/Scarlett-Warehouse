import {sameSyncValue} from '../src/app/core/syncEquality.ts';
export interface WarehouseMetaLike {
  id: string;
  nama: string;
  legacy?: boolean;
}

export interface CollectionPatch {
  upserts?: unknown[];
  removes?: string[];
}

export interface WarehousePatch {
  collections?: Record<string, CollectionPatch>;
  metaMaps?: Record<string, Record<string, unknown | null>>;
  scalars?: Record<string, unknown>;
}

export interface WarehouseSnapshotDelta {
  warehousesMeta?: WarehouseMetaLike[];
  removedWarehouses?: string[];
  warehouses?: Record<string, WarehousePatch>;
}

export interface DeltaLogEntry {
  revision: number;
  updatedAt: number;
  updatedBy: string;
  delta: WarehouseSnapshotDelta;
}

export const DELTA_COLLECTION_KEYS = [
  'master',
  'lokasi',
  'suppliers',
  'opening',
  'allstock',
  'masuk',
  'keluar',
  'pindah',
  'defect',
  'batches',
  'cycleCounts',
  'inboundRegister',
  'auditLogs',
] as const;

export const DELTA_META_MAP_KEYS = ['lokasiMeta', 'supplierMeta'] as const;
export const DELTA_SCALAR_KEYS = ['cutoff', 'min', 'mode', 'cover', 'expMonths'] as const;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function normStr(v: unknown): string {
  return String(v ?? '').trim().toUpperCase();
}

function normLocKey(v: unknown): string {
  return String(v ?? '').trim().toUpperCase().replace(/\s+/g, ' ');
}

function normBarcodeKey(v: unknown): string {
  const s = String(v ?? '').trim().toUpperCase().replace(/\s+/g, '');
  return s === '8997236031231NEW' ? '8997236031231' : s;
}

export function stableStringify(v: unknown): string {
  if (v === null || v === undefined) return String(v);
  if (typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) {
    return '[' + v.map((item) => (item === undefined ? 'null' : stableStringify(item))).join(',') + ']';
  }
  const obj = v as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const parts: string[] = [];
  for (const k of keys) {
    const val = obj[k];
    if (val === undefined) continue;
    parts.push(JSON.stringify(k) + ':' + stableStringify(val));
  }
  return '{' + parts.join(',') + '}';
}

export function deltaRecordKey(collectionKey: string, item: unknown): string {
  if (collectionKey === 'lokasi') {
    return normLocKey(item);
  }
  if (collectionKey === 'suppliers') {
    return String(item ?? '').trim().toUpperCase().replace(/\s+/g, ' ');
  }
  if (!isPlainObject(item)) return '';
  if (collectionKey === 'master') {
    return `${normStr(item.sku)}|${normBarcodeKey(item.barcode)}`;
  }
  if (collectionKey === 'opening' || collectionKey === 'allstock') {
    return `${normLocKey(item.lok)}|${normStr(item.sku)}|${normBarcodeKey(item.barcode)}`;
  }
  if (typeof item.id === 'string' && item.id.trim()) return item.id.trim();
  if (typeof item.id === 'number') return String(item.id);
  return stableStringify(item);
}

export function computeCollectionPatch(
  prevArr: unknown[],
  nextArr: unknown[],
  collectionKey: string,
  allowDeletes = true
): CollectionPatch | null {
  if (prevArr === nextArr) return null;
  const prevMap = new Map<string,unknown>();
  for (const item of Array.isArray(prevArr) ? prevArr : []) {
    const k = deltaRecordKey(collectionKey,item);
    if (k) prevMap.set(k,item);
  }
  const nextKeys = allowDeletes ? new Set<string>() : null;
  const upserts: unknown[] = [];
  for (const item of Array.isArray(nextArr) ? nextArr : []) {
    const k = deltaRecordKey(collectionKey,item);
    if (!k) continue;
    nextKeys?.add(k);
    if (!sameSyncValue(prevMap.get(k),item)) upserts.push(item);
  }

  const removes: string[] = [];
  if (allowDeletes) {
    for (const k of prevMap.keys()) {
      if (!nextKeys.has(k)) {
        removes.push(k);
      }
    }
  }

  if (upserts.length === 0 && removes.length === 0) return null;
  const patch: CollectionPatch = {};
  if (upserts.length > 0) patch.upserts = upserts;
  if (removes.length > 0) patch.removes = removes;
  return patch;
}

export function applyCollectionPatch(
  baseArr: unknown[],
  patch: CollectionPatch,
  collectionKey: string
): unknown[] {
  const removeSet = new Set(Array.isArray(patch.removes) ? patch.removes : []);
  const upsertMap = new Map<string, unknown>();
  for (const item of Array.isArray(patch.upserts) ? patch.upserts : []) {
    const k = deltaRecordKey(collectionKey, item);
    if (k) upsertMap.set(k, item);
  }

  const out: unknown[] = [];
  const placed = new Set<string>();

  for (const item of Array.isArray(baseArr) ? baseArr : []) {
    const k = deltaRecordKey(collectionKey, item);
    if (!k) continue;
    if (removeSet.has(k)) continue;
    if (upsertMap.has(k)) {
      if (!placed.has(k)) {
        out.push(upsertMap.get(k));
        placed.add(k);
      }
    } else if (!placed.has(k)) {
      out.push(item);
      placed.add(k);
    }
  }

  if (collectionKey === 'auditLogs') {
    const newAudit: unknown[] = [];
    for (const [k, item] of upsertMap.entries()) {
      if (!placed.has(k)) {
        newAudit.push(item);
        placed.add(k);
      }
    }
    const combined = newAudit.concat(out);
    const indexed = combined.map((item, idx) => ({ item, idx }));
    indexed.sort((a, b) => {
      const am = isPlainObject(a.item) && typeof a.item.timestamp_ms === 'number' ? a.item.timestamp_ms : 0;
      const bm = isPlainObject(b.item) && typeof b.item.timestamp_ms === 'number' ? b.item.timestamp_ms : 0;
      if (bm !== am) return bm - am;
      return a.idx - b.idx;
    });
    return indexed.slice(0, 1500).map((x) => x.item);
  }

  for (const [k, item] of upsertMap.entries()) {
    if (!placed.has(k)) {
      out.push(item);
      placed.add(k);
    }
  }

  return out;
}

export function computeSnapshotDelta(
  prevMeta: WarehouseMetaLike[],
  prevWarehouses: Record<string, Record<string, unknown>>,
  nextMeta: WarehouseMetaLike[],
  nextWarehouses: Record<string, Record<string, unknown>>,
  options?: { preserveAuditLogs?: boolean }
): WarehouseSnapshotDelta | null {
  const delta: WarehouseSnapshotDelta = {};
  let hasAny = false;

  const cleanPrevMeta = (prevMeta || []).map((m) => ({
    id: String(m.id || ''),
    nama: String(m.nama || ''),
    legacy: Boolean(m.legacy),
  }));
  const cleanNextMeta = (nextMeta || []).map((m) => ({
    id: String(m.id || ''),
    nama: String(m.nama || ''),
    legacy: Boolean(m.legacy),
  }));
  if (stableStringify(cleanPrevMeta) !== stableStringify(cleanNextMeta)) {
    delta.warehousesMeta = cleanNextMeta;
    hasAny = true;
  }

  const nextIdSet = new Set(Object.keys(nextWarehouses || {}));
  const removedWarehouses: string[] = [];
  for (const wid of Object.keys(prevWarehouses || {})) {
    if (!nextIdSet.has(wid)) {
      removedWarehouses.push(wid);
    }
  }
  if (removedWarehouses.length > 0) {
    delta.removedWarehouses = removedWarehouses;
    hasAny = true;
  }

  const warehousePatches: Record<string, WarehousePatch> = {};
  for (const [wid, rawNextWh] of Object.entries(nextWarehouses || {})) {
    if (rawNextWh === prevWarehouses?.[wid]) continue;
    const nextWh = isPlainObject(rawNextWh) ? rawNextWh : {};
    const prevWh = isPlainObject(prevWarehouses?.[wid]) ? prevWarehouses[wid] : {};
    const whPatch: WarehousePatch = {};
    let whHasChange = false;

    const collections: Record<string, CollectionPatch> = {};
    for (const colKey of DELTA_COLLECTION_KEYS) {
      const prevArr = Array.isArray(prevWh[colKey]) ? (prevWh[colKey] as unknown[]) : [];
      const nextArr = Array.isArray(nextWh[colKey]) ? (nextWh[colKey] as unknown[]) : [];
      const allowDeletes = colKey === 'auditLogs' ? !options?.preserveAuditLogs : true;
      const patch = computeCollectionPatch(prevArr, nextArr, colKey, allowDeletes);
      if (patch) {
        collections[colKey] = patch;
        whHasChange = true;
      }
    }
    if (Object.keys(collections).length > 0) {
      whPatch.collections = collections;
    }

    const metaMaps: Record<string, Record<string, unknown | null>> = {};
    for (const mapKey of DELTA_META_MAP_KEYS) {
      const prevMap = isPlainObject(prevWh[mapKey]) ? prevWh[mapKey] : {};
      const nextMap = isPlainObject(nextWh[mapKey]) ? nextWh[mapKey] : {};
      const mapDiff: Record<string, unknown | null> = {};
      for (const [k, v] of Object.entries(nextMap)) {
        if (stableStringify(prevMap[k]) !== stableStringify(v)) {
          mapDiff[k] = v;
        }
      }
      for (const k of Object.keys(prevMap)) {
        if (!(k in nextMap)) {
          mapDiff[k] = null;
        }
      }
      if (Object.keys(mapDiff).length > 0) {
        metaMaps[mapKey] = mapDiff;
        whHasChange = true;
      }
    }
    if (Object.keys(metaMaps).length > 0) {
      whPatch.metaMaps = metaMaps;
    }

    const scalars: Record<string, unknown> = {};
    for (const scalarKey of DELTA_SCALAR_KEYS) {
      if (nextWh[scalarKey] !== undefined && stableStringify(prevWh[scalarKey]) !== stableStringify(nextWh[scalarKey])) {
        scalars[scalarKey] = nextWh[scalarKey];
        whHasChange = true;
      }
    }
    if (Object.keys(scalars).length > 0) {
      whPatch.scalars = scalars;
    }

    if (whHasChange) {
      warehousePatches[wid] = whPatch;
      hasAny = true;
    }
  }

  if (Object.keys(warehousePatches).length > 0) {
    delta.warehouses = warehousePatches;
  }

  return hasAny ? delta : null;
}

export function applyWarehouseDelta(
  currentMeta: WarehouseMetaLike[],
  currentWarehouses: Record<string, Record<string, unknown>>,
  delta: WarehouseSnapshotDelta
): {
  warehousesMeta: WarehouseMetaLike[];
  warehouses: Record<string, Record<string, unknown>>;
  touchedWarehouseIds: string[];
} {
  const nextMeta = Array.isArray(delta.warehousesMeta)
    ? delta.warehousesMeta.map((m) => ({
        id: String(m.id || ''),
        nama: String(m.nama || ''),
        legacy: Boolean(m.legacy),
      }))
    : currentMeta.slice();

  const nextWarehouses: Record<string, Record<string, unknown>> = { ...currentWarehouses };
  const touched = new Set<string>();

  for (const wid of delta.removedWarehouses || []) {
    delete nextWarehouses[wid];
  }

  for (const [wid, patch] of Object.entries(delta.warehouses || {})) {
    const prevWh = isPlainObject(nextWarehouses[wid]) ? { ...nextWarehouses[wid] } : {};

    if (patch.collections) {
      for (const [colKey, colPatch] of Object.entries(patch.collections)) {
        const baseArr = Array.isArray(prevWh[colKey]) ? (prevWh[colKey] as unknown[]) : [];
        prevWh[colKey] = applyCollectionPatch(baseArr, colPatch, colKey);
      }
    }

    if (patch.metaMaps) {
      for (const [mapKey, mapDiff] of Object.entries(patch.metaMaps)) {
        const baseMap = isPlainObject(prevWh[mapKey]) ? { ...prevWh[mapKey] } : {};
        for (const [k, v] of Object.entries(mapDiff)) {
          if (v === null) delete baseMap[k];
          else baseMap[k] = v;
        }
        prevWh[mapKey] = baseMap;
      }
    }

    if (patch.scalars) {
      for (const [scalarKey, val] of Object.entries(patch.scalars)) {
        prevWh[scalarKey] = val;
      }
    }

    nextWarehouses[wid] = prevWh;
    touched.add(wid);
  }

  return {
    warehousesMeta: nextMeta,
    warehouses: nextWarehouses,
    touchedWarehouseIds: Array.from(touched),
  };
}

export function mergeSnapshotDeltas(deltas: WarehouseSnapshotDelta[]): WarehouseSnapshotDelta {
  const merged: WarehouseSnapshotDelta = {};
  const removedSet = new Set<string>();
  const whUpsertMaps = new Map<
    string,
    {
      collections: Map<string, { upserts: Map<string, unknown>; removes: Set<string> }>;
      metaMaps: Map<string, Record<string, unknown | null>>;
      scalars: Record<string, unknown>;
    }
  >();

  const ensureWh = (wid: string) => {
    let entry = whUpsertMaps.get(wid);
    if (!entry) {
      entry = { collections: new Map(), metaMaps: new Map(), scalars: {} };
      whUpsertMaps.set(wid, entry);
    }
    return entry;
  };

  for (const d of deltas) {
    if (d.warehousesMeta) {
      merged.warehousesMeta = d.warehousesMeta;
    }
    for (const rWid of d.removedWarehouses || []) {
      removedSet.add(rWid);
      whUpsertMaps.delete(rWid);
    }
    for (const [wid, whPatch] of Object.entries(d.warehouses || {})) {
      removedSet.delete(wid);
      const acc = ensureWh(wid);
      if (whPatch.collections) {
        for (const [colKey, colPatch] of Object.entries(whPatch.collections)) {
          let colAcc = acc.collections.get(colKey);
          if (!colAcc) {
            colAcc = { upserts: new Map(), removes: new Set() };
            acc.collections.set(colKey, colAcc);
          }
          for (const remKey of colPatch.removes || []) {
            colAcc.upserts.delete(remKey);
            colAcc.removes.add(remKey);
          }
          for (const item of colPatch.upserts || []) {
            const k = deltaRecordKey(colKey, item);
            if (!k) continue;
            colAcc.removes.delete(k);
            colAcc.upserts.set(k, item);
          }
        }
      }
      if (whPatch.metaMaps) {
        for (const [mapKey, mapDiff] of Object.entries(whPatch.metaMaps)) {
          const prev = acc.metaMaps.get(mapKey) || {};
          acc.metaMaps.set(mapKey, { ...prev, ...mapDiff });
        }
      }
      if (whPatch.scalars) {
        acc.scalars = { ...acc.scalars, ...whPatch.scalars };
      }
    }
  }

  if (removedSet.size > 0) {
    merged.removedWarehouses = Array.from(removedSet);
  }

  const outWarehouses: Record<string, WarehousePatch> = {};
  for (const [wid, acc] of whUpsertMaps.entries()) {
    const whOut: WarehousePatch = {};
    if (acc.collections.size > 0) {
      whOut.collections = {};
      for (const [colKey, colAcc] of acc.collections.entries()) {
        const p: CollectionPatch = {};
        if (colAcc.upserts.size > 0) p.upserts = Array.from(colAcc.upserts.values());
        if (colAcc.removes.size > 0) p.removes = Array.from(colAcc.removes);
        if (p.upserts || p.removes) {
          whOut.collections[colKey] = p;
        }
      }
    }
    if (acc.metaMaps.size > 0) {
      whOut.metaMaps = {};
      for (const [mapKey, mapDiff] of acc.metaMaps.entries()) {
        whOut.metaMaps[mapKey] = mapDiff;
      }
    }
    if (Object.keys(acc.scalars).length > 0) {
      whOut.scalars = acc.scalars;
    }
    if (whOut.collections || whOut.metaMaps || whOut.scalars) {
      outWarehouses[wid] = whOut;
    }
  }

  if (Object.keys(outWarehouses).length > 0) {
    merged.warehouses = outWarehouses;
  }
  return merged;
}

export function trimAuditLogsInWarehouses(
  warehouses: Record<string, Record<string, unknown>>,
  keepRecent = 80
): {
  warehouses: Record<string, Record<string, unknown>>;
  auditLogsMeta: Record<string, { total: number; returned: number }>;
} {
  const out: Record<string, Record<string, unknown>> = {};
  const auditLogsMeta: Record<string, { total: number; returned: number }> = {};

  for (const [wid, rawWh] of Object.entries(warehouses || {})) {
    const wh = isPlainObject(rawWh) ? { ...rawWh } : {};
    const rawLogs = Array.isArray(wh.auditLogs) ? wh.auditLogs : [];
    const total = rawLogs.length;
    const sorted = rawLogs
      .map((item, idx) => ({
        item,
        idx,
        ms: isPlainObject(item) && typeof item.timestamp_ms === 'number' ? item.timestamp_ms : 0,
      }))
      .sort((a, b) => (b.ms !== a.ms ? b.ms - a.ms : a.idx - b.idx))
      .map((x) => x.item);
    if (total > keepRecent) {
      wh.auditLogs = sorted.slice(0, keepRecent);
      auditLogsMeta[wid] = { total, returned: keepRecent };
    } else {
      wh.auditLogs = sorted;
      auditLogsMeta[wid] = { total, returned: total };
    }
    out[wid] = wh;
  }

  return { warehouses: out, auditLogsMeta };
}

const REBASE_STOCK_COLLECTIONS = new Set(['masuk', 'keluar', 'pindah', 'opening', 'allstock']);

function hasSensitiveStockMutation(patch: WarehousePatch): boolean {
  const cols = patch.collections;
  if (!cols) return false;
  for (const name of ['masuk', 'keluar'] as const) {
    const upserts = cols[name]?.upserts;
    if (!Array.isArray(upserts)) continue;
    for (const raw of upserts) {
      if (!isPlainObject(raw)) continue;
      if (
        raw.dccExpectedStock !== undefined ||
        raw.stockRemoval === true ||
        typeof raw.sjApprovalDocument === 'string' ||
        raw.ancanthoDone === true ||
        /^Adjustment DCC |^CYCLE COUNT /i.test(String(raw.ket || ''))
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Conservative server-side disjointness check for atomic auto-rebase inside the
 * PostgreSQL FOR UPDATE lock. Returns true ONLY when incomingDelta touches 100%
 * disjoint warehouses/records/metaMaps/scalars compared to interveningDelta and
 * has no cross-record coupling (warehouse list edits, cutoff/mode changes, DCC
 * adjustments, stock removals, or Surat Jalan approvals in the same warehouse).
 */
export function areDeltasDisjointForRebase(
  intervening: WarehouseSnapshotDelta,
  incoming: WarehouseSnapshotDelta
): boolean {
  if (
    intervening.warehousesMeta !== undefined ||
    incoming.warehousesMeta !== undefined ||
    (Array.isArray(intervening.removedWarehouses) && intervening.removedWarehouses.length > 0) ||
    (Array.isArray(incoming.removedWarehouses) && incoming.removedWarehouses.length > 0)
  ) {
    return false;
  }

  const intWhs = intervening.warehouses || {};
  const inWhs = incoming.warehouses || {};

  for (const [wid, inPatch] of Object.entries(inWhs)) {
    const intPatch = intWhs[wid];
    if (!intPatch) continue;

    // 1. Scalar key overlap + cutoff/mode coupling with stock movements
    const inScalars = inPatch.scalars || {};
    const intScalars = intPatch.scalars || {};
    for (const k of Object.keys(inScalars)) {
      if (Object.prototype.hasOwnProperty.call(intScalars, k)) return false;
    }
    const inChangedStockMode =
      Object.prototype.hasOwnProperty.call(inScalars, 'cutoff') ||
      Object.prototype.hasOwnProperty.call(inScalars, 'mode');
    const intChangedStockMode =
      Object.prototype.hasOwnProperty.call(intScalars, 'cutoff') ||
      Object.prototype.hasOwnProperty.call(intScalars, 'mode');
    const inTouchesStock = Object.keys(inPatch.collections || {}).some((c) => REBASE_STOCK_COLLECTIONS.has(c));
    const intTouchesStock = Object.keys(intPatch.collections || {}).some((c) => REBASE_STOCK_COLLECTIONS.has(c));
    if ((inChangedStockMode && intTouchesStock) || (intChangedStockMode && inTouchesStock)) {
      return false;
    }

    // 2. MetaMap key overlap (lokasiMeta / supplierMeta)
    const inMaps = inPatch.metaMaps || {};
    const intMaps = intPatch.metaMaps || {};
    for (const [mapKey, inDiff] of Object.entries(inMaps)) {
      const intDiff = intMaps[mapKey];
      if (!intDiff) continue;
      for (const entryKey of Object.keys(inDiff)) {
        if (Object.prototype.hasOwnProperty.call(intDiff, entryKey)) return false;
      }
    }

    // 3. Coupled workflows in the same warehouse must fall back to explicit 409 conflict
    const inCols = inPatch.collections || {};
    const intCols = intPatch.collections || {};
    const inTouchesSj = Boolean(inCols.inboundRegister);
    const intTouchesSj = Boolean(intCols.inboundRegister);
    if (
      (inTouchesSj && (intTouchesSj || Boolean(intCols.masuk))) ||
      (intTouchesSj && Boolean(inCols.masuk))
    ) {
      return false;
    }
    if (
      (hasSensitiveStockMutation(inPatch) && (intTouchesStock || intTouchesSj)) ||
      (hasSensitiveStockMutation(intPatch) && (inTouchesStock || inTouchesSj))
    ) {
      return false;
    }

    // 4. Strict per-record key disjointness for every non-auditLogs collection
    for (const [colKey, inColPatch] of Object.entries(inCols)) {
      if (colKey === 'auditLogs') continue;
      const intColPatch = intCols[colKey];
      if (!intColPatch) continue;

      const intKeys = new Set<string>();
      for (const rem of intColPatch.removes || []) {
        if (rem) intKeys.add(rem);
      }
      for (const item of intColPatch.upserts || []) {
        const k = deltaRecordKey(colKey, item);
        if (k) intKeys.add(k);
      }
      if (intKeys.size === 0) continue;

      for (const rem of inColPatch.removes || []) {
        if (rem && intKeys.has(rem)) return false;
      }
      for (const item of inColPatch.upserts || []) {
        const k = deltaRecordKey(colKey, item);
        if (!k || intKeys.has(k)) return false;
      }
    }
  }

  return true;
}

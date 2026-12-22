import {sameSyncValue} from './syncEquality.ts';
import { normBarcode, normLoc, normSku } from '../utils/format.ts';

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

export function clientDeltaRecordKey(collectionKey: string, item: unknown): string {
  if (collectionKey === 'lokasi') {
    return normLoc(item);
  }
  if (collectionKey === 'suppliers') {
    return String(item ?? '').trim().toUpperCase().replace(/\s+/g, ' ');
  }
  if (!isPlainObject(item)) return '';
  if (collectionKey === 'master') {
    return `${normSku(item.sku)}|${normBarcode(item.barcode)}`;
  }
  if (collectionKey === 'opening' || collectionKey === 'allstock') {
    return `${normLoc(item.lok)}|${normSku(item.sku)}|${normBarcode(item.barcode)}`;
  }
  if (typeof item.id === 'string' && item.id.trim()) return item.id.trim();
  if (typeof item.id === 'number') return String(item.id);
  return stableStringify(item);
}

function computeCollectionPatch(
  prevArr: unknown[],
  nextArr: unknown[],
  collectionKey: string,
  allowDeletes: boolean
): CollectionPatch | null {
  if (prevArr === nextArr) return null;
  const prevMap = new Map<string,unknown>();
  for (const item of Array.isArray(prevArr) ? prevArr : []) {
    const k = clientDeltaRecordKey(collectionKey,item);
    if (k) prevMap.set(k,item);
  }
  const nextKeys = allowDeletes ? new Set<string>() : null;
  const upserts: unknown[] = [];
  for (const item of Array.isArray(nextArr) ? nextArr : []) {
    const k = clientDeltaRecordKey(collectionKey,item);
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

function applyCollectionPatch(
  baseArr: unknown[],
  patch: CollectionPatch,
  collectionKey: string
): unknown[] {
  const removeSet = new Set(Array.isArray(patch.removes) ? patch.removes : []);
  const upsertMap = new Map<string, unknown>();
  for (const item of Array.isArray(patch.upserts) ? patch.upserts : []) {
    const k = clientDeltaRecordKey(collectionKey, item);
    if (k) upsertMap.set(k, item);
  }

  const out: unknown[] = [];
  const placed = new Set<string>();

  for (const item of Array.isArray(baseArr) ? baseArr : []) {
    const k = clientDeltaRecordKey(collectionKey, item);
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

export function computeClientSnapshotDelta(
  prevSnap: { warehousesMeta?: WarehouseMetaLike[]; warehouses?: Record<string, Record<string, unknown>> } | null,
  nextSnap: { warehousesMeta?: WarehouseMetaLike[]; warehouses?: Record<string, Record<string, unknown>> }
): WarehouseSnapshotDelta | null {
  if (!prevSnap || !prevSnap.warehouses) return null;
  const delta: WarehouseSnapshotDelta = {};
  let hasAny = false;

  const cleanPrevMeta = (prevSnap.warehousesMeta || []).map((m) => ({
    id: String(m.id || ''),
    nama: String(m.nama || ''),
    legacy: Boolean(m.legacy),
  }));
  const cleanNextMeta = (nextSnap.warehousesMeta || []).map((m) => ({
    id: String(m.id || ''),
    nama: String(m.nama || ''),
    legacy: Boolean(m.legacy),
  }));
  if (stableStringify(cleanPrevMeta) !== stableStringify(cleanNextMeta)) {
    delta.warehousesMeta = cleanNextMeta;
    hasAny = true;
  }

  const prevWhs = prevSnap.warehouses || {};
  const nextWhs = nextSnap.warehouses || {};
  const nextIdSet = new Set(Object.keys(nextWhs));
  const removedWarehouses: string[] = [];
  for (const wid of Object.keys(prevWhs)) {
    if (!nextIdSet.has(wid)) removedWarehouses.push(wid);
  }
  if (removedWarehouses.length > 0) {
    delta.removedWarehouses = removedWarehouses;
    hasAny = true;
  }

  const warehousePatches: Record<string, WarehousePatch> = {};
  for (const [wid, rawNextWh] of Object.entries(nextWhs)) {
    if (rawNextWh === prevWhs?.[wid]) continue;
    const nextWh = isPlainObject(rawNextWh) ? rawNextWh : {};
    const prevWh = isPlainObject(prevWhs[wid]) ? prevWhs[wid] : {};
    const whPatch: WarehousePatch = {};
    let whHasChange = false;

    const collections: Record<string, CollectionPatch> = {};
    for (const colKey of DELTA_COLLECTION_KEYS) {
      const prevArr = Array.isArray(prevWh[colKey]) ? (prevWh[colKey] as unknown[]) : [];
      const nextArr = Array.isArray(nextWh[colKey]) ? (nextWh[colKey] as unknown[]) : [];
      // Preserve older server auditLogs even when local cache is trimmed/compact
      const allowDeletes = colKey !== 'auditLogs';
      const patch = computeCollectionPatch(prevArr, nextArr, colKey, allowDeletes);
      if (patch) {
        collections[colKey] = patch;
        whHasChange = true;
      }
    }
    if (Object.keys(collections).length > 0) whPatch.collections = collections;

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
        if (!(k in nextMap)) mapDiff[k] = null;
      }
      if (Object.keys(mapDiff).length > 0) {
        metaMaps[mapKey] = mapDiff;
        whHasChange = true;
      }
    }
    if (Object.keys(metaMaps).length > 0) whPatch.metaMaps = metaMaps;

    const scalars: Record<string, unknown> = {};
    for (const scalarKey of DELTA_SCALAR_KEYS) {
      if (
        nextWh[scalarKey] !== undefined &&
        stableStringify(prevWh[scalarKey]) !== stableStringify(nextWh[scalarKey])
      ) {
        scalars[scalarKey] = nextWh[scalarKey];
        whHasChange = true;
      }
    }
    if (Object.keys(scalars).length > 0) whPatch.scalars = scalars;

    if (whHasChange) {
      warehousePatches[wid] = whPatch;
      hasAny = true;
    }
  }

  if (Object.keys(warehousePatches).length > 0) {
    delta.warehouses = warehousePatches;
  }

  return hasAny ? delta : {};
}

export function applyClientSnapshotDelta(
  currentMeta: WarehouseMetaLike[],
  currentWarehouses: Record<string, Record<string, unknown>>,
  delta: WarehouseSnapshotDelta
): {
  warehousesMeta: WarehouseMetaLike[];
  warehouses: Record<string, Record<string, unknown>>;
} {
  const nextMeta = Array.isArray(delta.warehousesMeta)
    ? delta.warehousesMeta.map((m) => ({
        id: String(m.id || ''),
        nama: String(m.nama || ''),
        legacy: Boolean(m.legacy),
      }))
    : (currentMeta || []).slice();

  const nextWarehouses: Record<string, Record<string, unknown>> = { ...(currentWarehouses || {}) };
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
  }

  return { warehousesMeta: nextMeta, warehouses: nextWarehouses };
}

// Keep the write cursor and original values of disputed records intact. The
// caller advances only its read cursor while user review is pending.
type SyncSnapshot = Parameters<typeof computeClientSnapshotDelta>[1];
export function independentChanges(base: SyncSnapshot, local: SyncSnapshot, delta: WarehouseSnapshotDelta) {
  const pending = computeClientSnapshotDelta(base, local);
  if (!pending || pending.warehousesMeta || pending.removedWarehouses?.length ||
      delta.warehousesMeta || delta.removedWarehouses?.length) return null;
  const warehouses: Record<string, WarehousePatch> = {};
  for (const [id, incoming] of Object.entries(delta.warehouses || {})) {
    if (!base.warehouses?.[id] || !local.warehouses?.[id]) continue;
    const edits = pending.warehouses?.[id];
    // A count or approval depends on other records in the warehouse.
    const linked = ['masuk', 'keluar'].some(name =>
      edits?.collections?.[name]?.upserts?.some((row: any) =>
        row?.stockRemoval || row?.sjApprovalDocument || /^Adjustment DCC |^CYCLE COUNT /.test(row?.ket || '')));
    if (linked || edits?.collections?.inboundRegister) continue;
    const collections: Record<string, CollectionPatch> = {};
    for (const [name, patch] of Object.entries(incoming.collections || {})) {
      const changed = edits?.collections?.[name];
      const keys = new Set(changed?.removes || []);
      for (const row of changed?.upserts || []) keys.add(clientDeltaRecordKey(name, row));
      const upserts = (patch.upserts || []).filter(row => !keys.has(clientDeltaRecordKey(name, row)));
      const removes = (patch.removes || []).filter(key => !keys.has(key));
      if (upserts.length || removes.length) collections[name] = { upserts, removes };
    }
    const scalars = Object.fromEntries(Object.entries(incoming.scalars || {})
      .filter(([key]) => !Object.hasOwn(edits?.scalars || {}, key)));
    const metaMaps = Object.fromEntries(Object.entries(incoming.metaMaps || {})
      .filter(([key]) => !Object.hasOwn(edits?.metaMaps || {}, key)));
    warehouses[id] = {collections, scalars, metaMaps};
  }
  const safe = {warehouses};
  const nextBase = applyClientSnapshotDelta(base.warehousesMeta || [], base.warehouses || {}, safe);
  const nextLocal = applyClientSnapshotDelta(local.warehousesMeta || [], local.warehouses || {}, safe);
  if (stableStringify(computeClientSnapshotDelta(nextBase, nextLocal)) !== stableStringify(pending)) return null;
  return {safe, nextBase};
}

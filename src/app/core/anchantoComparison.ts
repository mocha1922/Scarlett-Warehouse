// =========================================================================
// ANCHANTO × SCARLETT WAREHOUSE — PURE STOCK COMPARISON & ANALYTICS ENGINE
// Zero external imports so it works seamlessly in both Vite client & Vercel Node ESM.
// =========================================================================

export type AnchantoQuantityType = 'on_hand' | 'available' | 'reserved' | 'inbound';

export type ComparisonStatus =
  | 'MATCH'
  | 'SELISIH'
  | 'ONLY_SCARLETT'
  | 'ONLY_ANCHANTO'
  | 'INVALID';

export type AnchantoSchedulePreset =
  | 'every_1h'
  | 'every_3h'
  | 'every_6h'
  | 'every_12h'
  | 'daily'
  | 'custom';

export interface WarehouseMappingRule {
  anchantoWarehouse: string;
  scarlettWarehouseId: string;
  scarlettWarehouseName: string;
  enabled: boolean;
}

export interface ScarlettStockInputRow {
  sku: string;
  productName: string;
  warehouseId: string;
  warehouseName: string;
  qty: number;
  locationCount?: number;
  lastUpdated?: string;
}

export interface AnchantoSnapshotItemInput {
  skuRaw: string;
  skuNorm?: string;
  productName: string;
  warehouseName: string;
  warehouseNorm?: string;
  onHandQty: number | null;
  availableQty: number | null;
  reservedQty: number | null;
  inboundQty: number | null;
  selectedQty?: number | null;
  quantityType?: AnchantoQuantityType;
  anchantoUpdatedAt?: string;
  syncTimestamp?: string;
  source?: string;
  syncStatus?: string;
}

export const ALL_SCARLETT_WAREHOUSE_ID = 'ALL_SCARLETT';

export interface ScarlettWarehouseBreakdownItem {
  warehouseId: string;
  warehouseName: string;
  qty: number;
}

export interface ComparisonRowDTO {
  rowKey: string;
  sku: string;
  skuDisplay: string;
  productName: string;
  warehouseKey: string;
  warehouseLabel: string;
  scarlettWarehouseId: string;
  anchantoWarehouseName: string;
  scarlettStock: number | null;
  scarlettBreakdown?: ScarlettWarehouseBreakdownItem[];
  anchantoStock: number | null;
  anchantoOnHand: number | null;
  anchantoAvailable: number | null;
  anchantoReserved: number | null;
  anchantoInbound: number | null;
  difference: number | null;
  absDifference: number;
  status: ComparisonStatus;
  quantityType: AnchantoQuantityType;
  invalidReason: string;
  anchantoUpdatedAt: string;
  syncTimestamp: string;
}

export interface ComparisonKpiDTO {
  totalSkuCompared: number;
  totalMatch: number;
  totalDiscrepancy: number;
  onlyScarlett: number;
  onlyAnchanto: number;
  totalInvalid: number;
  totalPositiveDiff: number;
  totalNegativeDiff: number;
  totalScarlettQty: number;
  totalAnchantoQty: number;
  stockAccuracyPct: number;
}

export interface WarehouseDiscrepancyDTO {
  warehouseKey: string;
  warehouseLabel: string;
  scarlettWarehouseId: string;
  anchantoWarehouseName: string;
  totalSku: number;
  matchCount: number;
  selisihCount: number;
  onlyScarlettCount: number;
  onlyAnchantoCount: number;
  invalidCount: number;
  discrepancyCount: number;
  positiveDiff: number;
  negativeDiff: number;
  scarlettQty: number;
  anchantoQty: number;
  accuracyPct: number;
}

export interface ComparisonResultDTO {
  quantityType: AnchantoQuantityType;
  kpi: ComparisonKpiDTO;
  warehouses: WarehouseDiscrepancyDTO[];
  rows: ComparisonRowDTO[];
  topDiscrepancies: ComparisonRowDTO[];
}

export interface HistoricalSnapshotSummary {
  snapshotId: string;
  syncId: string;
  capturedAt: string;
  quantityType: AnchantoQuantityType;
  kpi: ComparisonKpiDTO;
  discrepancySkuKeys?: string[];
  skuDiffs?: Record<string, { sku: string; productName: string; warehouseLabel: string; scarlett: number | null; anchanto: number | null; diff: number | null; status: ComparisonStatus }>;
}

export interface RecurringDiscrepancyDTO {
  sku: string;
  productName: string;
  warehouseLabel: string;
  occurrenceCount: number;
  totalSnapshotsChecked: number;
  latestScarlett: number | null;
  latestAnchanto: number | null;
  latestDiff: number | null;
  latestStatus: ComparisonStatus;
}

export interface PeriodStockChangeDTO {
  sku: string;
  productName: string;
  warehouseLabel: string;
  previousDiff: number | null;
  currentDiff: number | null;
  diffDelta: number;
  previousAnchanto: number | null;
  currentAnchanto: number | null;
  previousStatus: ComparisonStatus | 'NONE';
  currentStatus: ComparisonStatus;
}

export interface ComparisonReportsDTO {
  topDiscrepancies: ComparisonRowDTO[];
  recurringDiscrepancies: RecurringDiscrepancyDTO[];
  onlyScarlett: ComparisonRowDTO[];
  onlyAnchanto: ComparisonRowDTO[];
  warehouseDiscrepancies: WarehouseDiscrepancyDTO[];
  accuracyTrend: Array<{
    snapshotId: string;
    capturedAt: string;
    accuracyPct: number;
    totalCompared: number;
    totalMatch: number;
    totalDiscrepancy: number;
    totalPositiveDiff: number;
    totalNegativeDiff: number;
  }>;
  periodChanges: PeriodStockChangeDTO[];
}

const INVALID_SKU_TOKENS = new Set([
  '',
  '-',
  '--',
  'NULL',
  'UNDEFINED',
  'NAN',
  'N/A',
  'NA',
  'NONE',
  'KOSONG',
  'TIDAK ADA',
  'INVALID',
]);

export const ANCHANTO_QUANTITY_TYPE_LABELS: Record<AnchantoQuantityType, string> = {
  on_hand: 'On Hand Stock (Stok Fisik Total)',
  available: 'Available Stock (Stok Siap Jual / ATP)',
  reserved: 'Reserved Stock (Stok Dipesan / Buffer)',
  inbound: 'Inbound Stock (Dalam Penerimaan)',
};

export function normalizeAnchantoQuantityType(raw: unknown): AnchantoQuantityType {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'available' || s === 'atp') return 'available';
  if (s === 'reserved' || s === 'buffer') return 'reserved';
  if (s === 'inbound' || s === 'incoming') return 'inbound';
  return 'on_hand';
}

/**
 * Normalize SKU for matching without altering its core identity (trim, collapse whitespace, uppercase).
 */
export function normalizeAnchantoSku(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase();
}

export function isValidComparisonSku(skuNorm: string): boolean {
  if (!skuNorm) return false;
  if (INVALID_SKU_TOKENS.has(skuNorm)) return false;
  if (skuNorm.length > 120) return false;
  return true;
}

export function normalizeWarehouseKey(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase();
}

export function parseNullableNumber(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') {
    return Number.isFinite(v) ? Math.round(v * 100) / 100 : null;
  }
  const s = String(v).trim().replace(/,/g, '');
  if (!s || s === '-' || s === '—' || /^n\/?a$/i.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

/**
 * Explicitly select the configured Anchanto quantity field.
 * NEVER silently treats Available Stock as On-Hand Stock or vice versa.
 */
export function selectAnchantoQtyByType(
  item: Pick<AnchantoSnapshotItemInput, 'onHandQty' | 'availableQty' | 'reservedQty' | 'inboundQty' | 'selectedQty' | 'quantityType'>,
  quantityType: AnchantoQuantityType
): number | null {
  if (quantityType === 'on_hand') {
    const v = parseNullableNumber(item.onHandQty);
    if (v !== null) return v;
    if (item.quantityType === 'on_hand') return parseNullableNumber(item.selectedQty);
    return null;
  }
  if (quantityType === 'available') {
    const v = parseNullableNumber(item.availableQty);
    if (v !== null) return v;
    if (item.quantityType === 'available') return parseNullableNumber(item.selectedQty);
    return null;
  }
  if (quantityType === 'reserved') {
    const v = parseNullableNumber(item.reservedQty);
    if (v !== null) return v;
    if (item.quantityType === 'reserved') return parseNullableNumber(item.selectedQty);
    return null;
  }
  const v = parseNullableNumber(item.inboundQty);
  if (v !== null) return v;
  if (item.quantityType === 'inbound') return parseNullableNumber(item.selectedQty);
  return null;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export interface ComputeComparisonOptions {
  quantityType: AnchantoQuantityType;
  warehouseMappings: WarehouseMappingRule[];
  scarlettWarehousesMeta?: Array<{ id: string; nama: string }>;
  warehouseFilter?: string;
}

/**
 * Compare Scarlett Warehouse stock vs Anchanto snapshot stock strictly per (Warehouse, SKU).
 * Formula: SELISIH = STOCK SCARLETT - STOCK ANCHANTO
 */
export function computeStockComparison(
  scarlettRows: ScarlettStockInputRow[],
  anchantoRows: AnchantoSnapshotItemInput[],
  options: ComputeComparisonOptions
): ComparisonResultDTO {
  const quantityType = normalizeAnchantoQuantityType(options.quantityType);
  const enabledMappings = (options.warehouseMappings || []).filter(
    (m) => m && m.enabled !== false && m.anchantoWarehouse && m.scarlettWarehouseId
  );

  // Build warehouse mapping lookups supporting:
  // (1) 1-to-1 explicit mapping (Anchanto WH -> 1 Scarlett WH)
  // (2) Many-to-One explicit mapping (Multiple Scarlett WHs -> same Anchanto WH)
  // (3) Consolidated ALL_SCARLETT mapping (1 Anchanto WH -> ALL Scarlett WHs combined)
  // (4) Auto-consolidation when 0 explicit mappings exist & Anchanto has 1 consolidated WH not matching a single Scarlett WH name
  const scarlettNameById = new Map<string, string>();
  for (const wm of options.scarlettWarehousesMeta || []) {
    if (wm?.id) scarlettNameById.set(wm.id, wm.nama || wm.id);
  }
  for (const sr of scarlettRows || []) {
    const id = String(sr.warehouseId || '').trim();
    if (id && !scarlettNameById.has(id)) {
      scarlettNameById.set(id, String(sr.warehouseName || id).trim());
    }
  }

  const scarlettIdByNameNorm = new Map<string, { id: string; name: string }>();
  for (const [id, name] of scarlettNameById.entries()) {
    scarlettIdByNameNorm.set(normalizeWarehouseKey(id), { id, name });
    scarlettIdByNameNorm.set(normalizeWarehouseKey(name), { id, name });
  }

  // Group enabled mappings by Anchanto warehouse normalized key
  const mappingsByAnchantoNorm = new Map<
    string,
    { anchantoName: string; scarlettIds: string[]; hasAll: boolean }
  >();
  for (const m of enabledMappings) {
    const aNorm = normalizeWarehouseKey(m.anchantoWarehouse);
    const sId = String(m.scarlettWarehouseId).trim();
    if (!aNorm || !sId) continue;
    const sName = m.scarlettWarehouseName || scarlettNameById.get(sId) || sId;
    if (sId !== ALL_SCARLETT_WAREHOUSE_ID && !scarlettNameById.has(sId)) {
      scarlettNameById.set(sId, sName);
    }
    let grp = mappingsByAnchantoNorm.get(aNorm);
    if (!grp) {
      grp = { anchantoName: m.anchantoWarehouse.trim(), scarlettIds: [], hasAll: false };
      mappingsByAnchantoNorm.set(aNorm, grp);
    }
    if (sId === ALL_SCARLETT_WAREHOUSE_ID) {
      grp.hasAll = true;
    } else if (!grp.scarlettIds.includes(sId)) {
      grp.scarlettIds.push(sId);
    }
  }

  // Smart auto-consolidation when no explicit mapping exists and Anchanto captured 1 consolidated warehouse
  // (e.g. "Scarlett Warehouse") that doesn't match a single Scarlett warehouse name/ID.
  let autoAllAnchantoNorm = '';
  let autoAllAnchantoRaw = '';
  if (enabledMappings.length === 0 && (anchantoRows || []).length > 0 && scarlettNameById.size > 0) {
    const distinctAncWh = new Map<string, string>();
    for (const ar of anchantoRows || []) {
      const rawWh = String(ar.warehouseName || '').trim();
      const normWh = normalizeWarehouseKey(ar.warehouseNorm || rawWh);
      if (normWh && !distinctAncWh.has(normWh)) {
        distinctAncWh.set(normWh, rawWh || normWh);
      }
    }
    if (distinctAncWh.size === 1) {
      const [[onlyNorm, onlyRaw]] = Array.from(distinctAncWh.entries());
      if (!scarlettIdByNameNorm.has(onlyNorm)) {
        autoAllAnchantoNorm = onlyNorm;
        autoAllAnchantoRaw = onlyRaw;
      }
    }
  }

  // Resolve target comparison bucket metadata for each Scarlett warehouse ID and each Anchanto warehouse norm
  interface ResolvedBucketTarget {
    warehouseKey: string;
    warehouseLabel: string;
    scarlettWarehouseId: string;
    anchantoWarehouseName: string;
  }

  const targetByScarlettId = new Map<string, ResolvedBucketTarget>();
  const targetByAnchantoNorm = new Map<string, ResolvedBucketTarget>();
  let fallbackAllTarget: ResolvedBucketTarget | null = null;

  for (const [aNorm, grp] of mappingsByAnchantoNorm.entries()) {
    if (grp.hasAll) {
      const tgt: ResolvedBucketTarget = {
        warehouseKey: `WH:${ALL_SCARLETT_WAREHOUSE_ID}`,
        warehouseLabel: `Semua Gudang Scarlett ↔ ${grp.anchantoName}`,
        scarlettWarehouseId: ALL_SCARLETT_WAREHOUSE_ID,
        anchantoWarehouseName: grp.anchantoName,
      };
      targetByAnchantoNorm.set(aNorm, tgt);
      if (!fallbackAllTarget) fallbackAllTarget = tgt;
    } else if (grp.scarlettIds.length === 1) {
      const sId = grp.scarlettIds[0];
      const sName = scarlettNameById.get(sId) || sId;
      const whLabel =
        normalizeWarehouseKey(grp.anchantoName) !== normalizeWarehouseKey(sName)
          ? `${sName} ↔ ${grp.anchantoName}`
          : sName;
      const tgt: ResolvedBucketTarget = {
        warehouseKey: `WH:${sId}`,
        warehouseLabel: whLabel,
        scarlettWarehouseId: sId,
        anchantoWarehouseName: grp.anchantoName,
      };
      targetByAnchantoNorm.set(aNorm, tgt);
      if (!targetByScarlettId.has(sId)) targetByScarlettId.set(sId, tgt);
    } else if (grp.scarlettIds.length > 1) {
      const joinedNames = grp.scarlettIds.map((id) => scarlettNameById.get(id) || id).join(' + ');
      const tgt: ResolvedBucketTarget = {
        warehouseKey: `GRP:${aNorm}`,
        warehouseLabel: `${joinedNames} ↔ ${grp.anchantoName}`,
        scarlettWarehouseId: grp.scarlettIds.join(','),
        anchantoWarehouseName: grp.anchantoName,
      };
      targetByAnchantoNorm.set(aNorm, tgt);
      for (const sId of grp.scarlettIds) {
        if (!targetByScarlettId.has(sId)) targetByScarlettId.set(sId, tgt);
      }
    }
  }

  if (autoAllAnchantoNorm && !fallbackAllTarget) {
    const tgt: ResolvedBucketTarget = {
      warehouseKey: `WH:${ALL_SCARLETT_WAREHOUSE_ID}`,
      warehouseLabel: `Semua Gudang Scarlett ↔ ${autoAllAnchantoRaw}`,
      scarlettWarehouseId: ALL_SCARLETT_WAREHOUSE_ID,
      anchantoWarehouseName: autoAllAnchantoRaw,
    };
    targetByAnchantoNorm.set(autoAllAnchantoNorm, tgt);
    fallbackAllTarget = tgt;
  }

  interface AggBucket {
    warehouseKey: string;
    warehouseLabel: string;
    scarlettWarehouseId: string;
    anchantoWarehouseName: string;
    skuNorm: string;
    skuDisplay: string;
    productName: string;
    hasScarlett: boolean;
    scarlettQty: number;
    scarlettByWh: Map<string, { warehouseId: string; warehouseName: string; qty: number }>;
    hasInvalidScarlettQty: boolean;
    hasAnchanto: boolean;
    anchantoSelectedQty: number | null;
    anchantoOnHand: number | null;
    anchantoAvailable: number | null;
    anchantoReserved: number | null;
    anchantoInbound: number | null;
    hasInvalidAnchantoQty: boolean;
    anchantoUpdatedAt: string;
    syncTimestamp: string;
    invalidReasons: string[];
  }

  const buckets = new Map<string, AggBucket>();
  const invalidExtraRows: ComparisonRowDTO[] = [];

  const getOrCreateBucket = (params: {
    warehouseKey: string;
    warehouseLabel: string;
    scarlettWarehouseId: string;
    anchantoWarehouseName: string;
    skuNorm: string;
    skuDisplay: string;
    productName: string;
  }): AggBucket => {
    const k = `${params.warehouseKey}::${params.skuNorm}`;
    let b = buckets.get(k);
    if (!b) {
      b = {
        warehouseKey: params.warehouseKey,
        warehouseLabel: params.warehouseLabel,
        scarlettWarehouseId: params.scarlettWarehouseId,
        anchantoWarehouseName: params.anchantoWarehouseName,
        skuNorm: params.skuNorm,
        skuDisplay: params.skuDisplay,
        productName: params.productName,
        hasScarlett: false,
        scarlettQty: 0,
        scarlettByWh: new Map(),
        hasInvalidScarlettQty: false,
        hasAnchanto: false,
        anchantoSelectedQty: null,
        anchantoOnHand: null,
        anchantoAvailable: null,
        anchantoReserved: null,
        anchantoInbound: null,
        hasInvalidAnchantoQty: false,
        anchantoUpdatedAt: '',
        syncTimestamp: '',
        invalidReasons: [],
      };
      buckets.set(k, b);
    } else {
      if (!b.productName && params.productName) b.productName = params.productName;
      if (!b.anchantoWarehouseName && params.anchantoWarehouseName) b.anchantoWarehouseName = params.anchantoWarehouseName;
      if (!b.scarlettWarehouseId && params.scarlettWarehouseId) b.scarlettWarehouseId = params.scarlettWarehouseId;
    }
    return b;
  };

  // 1. Ingest Scarlett Warehouse stock rows (aggregated cleanly per target warehouse key, no double-count!)
  for (const sr of scarlettRows || []) {
    const sId = String(sr.warehouseId || '').trim();
    const sName = String(sr.warehouseName || scarlettNameById.get(sId) || sId).trim();
    const skuNorm = normalizeAnchantoSku(sr.sku);
    const resolved = targetByScarlettId.get(sId) || fallbackAllTarget;
    const warehouseKey = resolved
      ? resolved.warehouseKey
      : sId
        ? `WH:${sId}`
        : `WH_NAME:${normalizeWarehouseKey(sName || 'UNKNOWN')}`;
    const whLabel = resolved ? resolved.warehouseLabel : sName || sId || 'Unknown Warehouse';
    const targetScId = resolved ? resolved.scarlettWarehouseId : sId;
    const targetAncName = resolved ? resolved.anchantoWarehouseName : '';

    if (!isValidComparisonSku(skuNorm)) {
      continue; // Empty / invalid placeholder SKUs in Scarlett are never matched
    }

    const parsedQty = parseNullableNumber(sr.qty);
    const b = getOrCreateBucket({
      warehouseKey,
      warehouseLabel: whLabel,
      scarlettWarehouseId: targetScId,
      anchantoWarehouseName: targetAncName,
      skuNorm,
      skuDisplay: String(sr.sku || skuNorm).trim(),
      productName: String(sr.productName || '').trim(),
    });
    b.hasScarlett = true;
    if (parsedQty === null) {
      b.hasInvalidScarlettQty = true;
      b.invalidReasons.push('Qty Scarlett tidak valid');
    } else {
      b.scarlettQty = round2(b.scarlettQty + parsedQty);
      const whSubKey = sId || normalizeWarehouseKey(sName || 'UNKNOWN');
      const existingSub = b.scarlettByWh.get(whSubKey);
      if (existingSub) {
        existingSub.qty = round2(existingSub.qty + parsedQty);
      } else {
        b.scarlettByWh.set(whSubKey, {
          warehouseId: sId || whSubKey,
          warehouseName: sName || sId || 'Unknown',
          qty: parsedQty,
        });
      }
    }
  }

  // 2. Ingest Anchanto Snapshot items (mapped per warehouse, no double-count!)
  let invalidIdx = 0;
  for (const ar of anchantoRows || []) {
    const rawWh = String(ar.warehouseName || '').trim() || 'UNSPECIFIED';
    const whNorm = normalizeWarehouseKey(ar.warehouseNorm || rawWh);
    const explicitTarget = targetByAnchantoNorm.get(whNorm);
    const autoNameMatch = !explicitTarget ? scarlettIdByNameNorm.get(whNorm) : undefined;

    const sId = explicitTarget?.scarlettWarehouseId || autoNameMatch?.id || '';
    const sName = autoNameMatch?.name || '';
    const warehouseKey = explicitTarget
      ? explicitTarget.warehouseKey
      : autoNameMatch
        ? `WH:${autoNameMatch.id}`
        : `ANC:${whNorm}`;
    const whLabel = explicitTarget
      ? explicitTarget.warehouseLabel
      : autoNameMatch
        ? normalizeWarehouseKey(rawWh) !== normalizeWarehouseKey(sName)
          ? `${sName} ↔ ${rawWh}`
          : sName
        : `${rawWh} (Anchanto)`;

    const skuNorm = normalizeAnchantoSku(ar.skuNorm || ar.skuRaw);
    if (!isValidComparisonSku(skuNorm)) {
      invalidIdx += 1;
      invalidExtraRows.push({
        rowKey: `${warehouseKey}::INVALID_${invalidIdx}`,
        sku: String(ar.skuRaw || '(SKU Kosong)').trim() || '(SKU Kosong)',
        skuDisplay: String(ar.skuRaw || '(SKU Kosong)').trim() || '(SKU Kosong)',
        productName: String(ar.productName || '-').trim() || '-',
        warehouseKey,
        warehouseLabel: whLabel,
        scarlettWarehouseId: sId,
        anchantoWarehouseName: rawWh,
        scarlettStock: null,
        anchantoStock: selectAnchantoQtyByType(ar, quantityType),
        anchantoOnHand: parseNullableNumber(ar.onHandQty),
        anchantoAvailable: parseNullableNumber(ar.availableQty),
        anchantoReserved: parseNullableNumber(ar.reservedQty),
        anchantoInbound: parseNullableNumber(ar.inboundQty),
        difference: null,
        absDifference: 0,
        status: 'INVALID',
        quantityType,
        invalidReason: 'SKU Anchanto kosong atau tidak valid',
        anchantoUpdatedAt: String(ar.anchantoUpdatedAt || ''),
        syncTimestamp: String(ar.syncTimestamp || ''),
      });
      continue;
    }

    const selQty = selectAnchantoQtyByType(ar, quantityType);
    const onHand = parseNullableNumber(ar.onHandQty);
    const avail = parseNullableNumber(ar.availableQty);
    const resv = parseNullableNumber(ar.reservedQty);
    const inb = parseNullableNumber(ar.inboundQty);

    const b = getOrCreateBucket({
      warehouseKey,
      warehouseLabel: whLabel,
      scarlettWarehouseId: sId,
      anchantoWarehouseName: rawWh,
      skuNorm,
      skuDisplay: String(ar.skuRaw || skuNorm).trim(),
      productName: String(ar.productName || '').trim(),
    });
    b.hasAnchanto = true;
    if (ar.anchantoUpdatedAt) b.anchantoUpdatedAt = String(ar.anchantoUpdatedAt);
    if (ar.syncTimestamp) b.syncTimestamp = String(ar.syncTimestamp);

    const addNullable = (cur: number | null, val: number | null): number | null => {
      if (val === null) return cur;
      return round2((cur ?? 0) + val);
    };
    b.anchantoOnHand = addNullable(b.anchantoOnHand, onHand);
    b.anchantoAvailable = addNullable(b.anchantoAvailable, avail);
    b.anchantoReserved = addNullable(b.anchantoReserved, resv);
    b.anchantoInbound = addNullable(b.anchantoInbound, inb);

    if (selQty === null) {
      b.hasInvalidAnchantoQty = true;
      b.invalidReasons.push(`Kolom ${ANCHANTO_QUANTITY_TYPE_LABELS[quantityType]} tidak tersedia pada data Anchanto`);
    } else {
      b.anchantoSelectedQty = addNullable(b.anchantoSelectedQty, selQty);
    }
  }

  // 3. Evaluate comparison status & difference per (Warehouse, SKU)
  const filterWh = String(options.warehouseFilter || '').trim();
  const rows: ComparisonRowDTO[] = [];

  for (const b of buckets.values()) {
    if (
      filterWh &&
      filterWh !== 'ALL' &&
      b.warehouseKey !== filterWh &&
      b.scarlettWarehouseId !== filterWh &&
      normalizeWarehouseKey(b.anchantoWarehouseName) !== normalizeWarehouseKey(filterWh)
    ) {
      continue;
    }

    let status: ComparisonStatus;
    let scarlettStock: number | null = b.hasScarlett && !b.hasInvalidScarlettQty ? b.scarlettQty : null;
    let anchantoStock: number | null = b.hasAnchanto && !b.hasInvalidAnchantoQty ? b.anchantoSelectedQty : null;
    let difference: number | null = null;
    let invalidReason = b.invalidReasons.join('; ');

    if (b.hasInvalidScarlettQty || b.hasInvalidAnchantoQty) {
      status = 'INVALID';
    } else if (b.hasScarlett && b.hasAnchanto) {
      const sVal = scarlettStock ?? 0;
      const aVal = anchantoStock ?? 0;
      difference = round2(sVal - aVal);
      status = difference === 0 ? 'MATCH' : 'SELISIH';
    } else if (b.hasScarlett && !b.hasAnchanto) {
      const sVal = scarlettStock ?? 0;
      difference = round2(sVal);
      status = 'ONLY_SCARLETT';
    } else if (!b.hasScarlett && b.hasAnchanto) {
      const aVal = anchantoStock ?? 0;
      difference = round2(-aVal);
      status = 'ONLY_ANCHANTO';
    } else {
      status = 'INVALID';
      invalidReason = invalidReason || 'Data stok kosong di kedua sistem';
    }

    const scarlettBreakdown = Array.from(b.scarlettByWh.values()).sort(
      (x, y) => y.qty - x.qty || x.warehouseName.localeCompare(y.warehouseName)
    );

    rows.push({
      rowKey: `${b.warehouseKey}::${b.skuNorm}`,
      sku: b.skuNorm,
      skuDisplay: b.skuDisplay,
      productName: b.productName || '-',
      warehouseKey: b.warehouseKey,
      warehouseLabel: b.warehouseLabel,
      scarlettWarehouseId: b.scarlettWarehouseId,
      anchantoWarehouseName: b.anchantoWarehouseName,
      scarlettStock,
      scarlettBreakdown: scarlettBreakdown.length > 0 ? scarlettBreakdown : undefined,
      anchantoStock,
      anchantoOnHand: b.anchantoOnHand,
      anchantoAvailable: b.anchantoAvailable,
      anchantoReserved: b.anchantoReserved,
      anchantoInbound: b.anchantoInbound,
      difference,
      absDifference: difference !== null ? Math.abs(difference) : 0,
      status,
      quantityType,
      invalidReason,
      anchantoUpdatedAt: b.anchantoUpdatedAt,
      syncTimestamp: b.syncTimestamp,
    });
  }

  for (const inv of invalidExtraRows) {
    if (
      filterWh &&
      filterWh !== 'ALL' &&
      inv.warehouseKey !== filterWh &&
      inv.scarlettWarehouseId !== filterWh &&
      normalizeWarehouseKey(inv.anchantoWarehouseName) !== normalizeWarehouseKey(filterWh)
    ) {
      continue;
    }
    rows.push(inv);
  }

  // 4. Compute 8 KPIs + Warehouse Discrepancy Breakdown
  const kpi: ComparisonKpiDTO = {
    totalSkuCompared: 0,
    totalMatch: 0,
    totalDiscrepancy: 0,
    onlyScarlett: 0,
    onlyAnchanto: 0,
    totalInvalid: 0,
    totalPositiveDiff: 0,
    totalNegativeDiff: 0,
    totalScarlettQty: 0,
    totalAnchantoQty: 0,
    stockAccuracyPct: 0,
  };

  const whMap = new Map<string, WarehouseDiscrepancyDTO>();

  for (const r of rows) {
    let wh = whMap.get(r.warehouseKey);
    if (!wh) {
      wh = {
        warehouseKey: r.warehouseKey,
        warehouseLabel: r.warehouseLabel,
        scarlettWarehouseId: r.scarlettWarehouseId,
        anchantoWarehouseName: r.anchantoWarehouseName,
        totalSku: 0,
        matchCount: 0,
        selisihCount: 0,
        onlyScarlettCount: 0,
        onlyAnchantoCount: 0,
        invalidCount: 0,
        discrepancyCount: 0,
        positiveDiff: 0,
        negativeDiff: 0,
        scarlettQty: 0,
        anchantoQty: 0,
        accuracyPct: 0,
      };
      whMap.set(r.warehouseKey, wh);
    }

    if (r.scarlettStock !== null) {
      kpi.totalScarlettQty = round2(kpi.totalScarlettQty + r.scarlettStock);
      wh.scarlettQty = round2(wh.scarlettQty + r.scarlettStock);
    }
    if (r.anchantoStock !== null) {
      kpi.totalAnchantoQty = round2(kpi.totalAnchantoQty + r.anchantoStock);
      wh.anchantoQty = round2(wh.anchantoQty + r.anchantoStock);
    }

    if (r.status === 'INVALID') {
      kpi.totalInvalid += 1;
      wh.invalidCount += 1;
      continue;
    }

    kpi.totalSkuCompared += 1;
    wh.totalSku += 1;

    if (r.status === 'MATCH') {
      kpi.totalMatch += 1;
      wh.matchCount += 1;
    } else {
      kpi.totalDiscrepancy += 1;
      wh.discrepancyCount += 1;
      if (r.status === 'SELISIH') wh.selisihCount += 1;
      else if (r.status === 'ONLY_SCARLETT') {
        kpi.onlyScarlett += 1;
        wh.onlyScarlettCount += 1;
      } else if (r.status === 'ONLY_ANCHANTO') {
        kpi.onlyAnchanto += 1;
        wh.onlyAnchantoCount += 1;
      }
      if (r.difference !== null) {
        if (r.difference > 0) {
          kpi.totalPositiveDiff = round2(kpi.totalPositiveDiff + r.difference);
          wh.positiveDiff = round2(wh.positiveDiff + r.difference);
        } else if (r.difference < 0) {
          kpi.totalNegativeDiff = round2(kpi.totalNegativeDiff + r.difference);
          wh.negativeDiff = round2(wh.negativeDiff + r.difference);
        }
      }
    }
  }

  kpi.stockAccuracyPct =
    kpi.totalSkuCompared > 0
      ? round2((kpi.totalMatch / kpi.totalSkuCompared) * 100)
      : 0;

  const warehouses = Array.from(whMap.values())
    .map((w) => ({
      ...w,
      accuracyPct: w.totalSku > 0 ? round2((w.matchCount / w.totalSku) * 100) : 0,
    }))
    .sort((a, b) => b.discrepancyCount - a.discrepancyCount || a.warehouseLabel.localeCompare(b.warehouseLabel));

  const topDiscrepancies = rows
    .filter((r) => r.status !== 'MATCH' && r.status !== 'INVALID')
    .sort((a, b) => b.absDifference - a.absDifference || a.sku.localeCompare(b.sku))
    .slice(0, 20);

  return {
    quantityType,
    kpi,
    warehouses,
    rows,
    topDiscrepancies,
  };
}

/**
 * Build analytical Comparison Reports (top discrepancies, recurring discrepancies,
 * only Scarlett/Anchanto, warehouse ranking, accuracy trend, period-over-period changes).
 */
export function buildComparisonReports(
  current: ComparisonResultDTO,
  historyChronological: HistoricalSnapshotSummary[],
  previousComparison?: ComparisonResultDTO | null
): ComparisonReportsDTO {
  const topDiscrepancies = current.rows
    .filter((r) => r.status !== 'MATCH' && r.status !== 'INVALID')
    .sort((a, b) => b.absDifference - a.absDifference || a.sku.localeCompare(b.sku))
    .slice(0, 50);

  const onlyScarlett = current.rows
    .filter((r) => r.status === 'ONLY_SCARLETT')
    .sort((a, b) => b.absDifference - a.absDifference || a.sku.localeCompare(b.sku))
    .slice(0, 200);

  const onlyAnchanto = current.rows
    .filter((r) => r.status === 'ONLY_ANCHANTO')
    .sort((a, b) => b.absDifference - a.absDifference || a.sku.localeCompare(b.sku))
    .slice(0, 200);

  // Recurring discrepancy tracker across historical snapshots
  const occMap = new Map<string, number>();
  for (const snap of historyChronological || []) {
    const keys = snap.discrepancySkuKeys || [];
    for (const k of keys) {
      occMap.set(k, (occMap.get(k) || 0) + 1);
    }
  }
  const recurringDiscrepancies: RecurringDiscrepancyDTO[] = [];
  for (const r of current.rows) {
    if (r.status === 'MATCH' || r.status === 'INVALID') continue;
    const count = Math.max(1, occMap.get(r.rowKey) || 0);
    if (historyChronological.length <= 1 || count >= 2) {
      recurringDiscrepancies.push({
        sku: r.sku,
        productName: r.productName,
        warehouseLabel: r.warehouseLabel,
        occurrenceCount: count,
        totalSnapshotsChecked: Math.max(1, historyChronological.length),
        latestScarlett: r.scarlettStock,
        latestAnchanto: r.anchantoStock,
        latestDiff: r.difference,
        latestStatus: r.status,
      });
    }
  }
  recurringDiscrepancies.sort(
    (a, b) =>
      b.occurrenceCount - a.occurrenceCount ||
      Math.abs(b.latestDiff ?? 0) - Math.abs(a.latestDiff ?? 0)
  );

  const accuracyTrend = (historyChronological || []).map((h) => ({
    snapshotId: h.snapshotId,
    capturedAt: h.capturedAt,
    accuracyPct: h.kpi.stockAccuracyPct,
    totalCompared: h.kpi.totalSkuCompared,
    totalMatch: h.kpi.totalMatch,
    totalDiscrepancy: h.kpi.totalDiscrepancy,
    totalPositiveDiff: h.kpi.totalPositiveDiff,
    totalNegativeDiff: h.kpi.totalNegativeDiff,
  }));

  // Period-over-period changes against previous snapshot comparison
  const periodChanges: PeriodStockChangeDTO[] = [];
  if (previousComparison) {
    const prevByKey = new Map(previousComparison.rows.map((r) => [r.rowKey, r]));
    for (const cur of current.rows) {
      if (cur.status === 'INVALID') continue;
      const prev = prevByKey.get(cur.rowKey);
      const prevDiff = prev?.difference ?? null;
      const curDiff = cur.difference ?? null;
      const diffDelta = round2((curDiff ?? 0) - (prevDiff ?? 0));
      const statusChanged = (prev?.status ?? 'NONE') !== cur.status;
      if (diffDelta !== 0 || statusChanged) {
        periodChanges.push({
          sku: cur.sku,
          productName: cur.productName,
          warehouseLabel: cur.warehouseLabel,
          previousDiff: prevDiff,
          currentDiff: curDiff,
          diffDelta,
          previousAnchanto: prev?.anchantoStock ?? null,
          currentAnchanto: cur.anchantoStock,
          previousStatus: prev?.status ?? 'NONE',
          currentStatus: cur.status,
        });
      }
    }
    periodChanges.sort((a, b) => Math.abs(b.diffDelta) - Math.abs(a.diffDelta));
  }

  return {
    topDiscrepancies,
    recurringDiscrepancies: recurringDiscrepancies.slice(0, 50),
    onlyScarlett,
    onlyAnchanto,
    warehouseDiscrepancies: current.warehouses,
    accuracyTrend,
    periodChanges: periodChanges.slice(0, 100),
  };
}

export function resolveScheduleIntervalMinutes(
  preset: AnchantoSchedulePreset,
  customIntervalMinutes?: number
): number {
  switch (preset) {
    case 'every_1h':
      return 60;
    case 'every_3h':
      return 180;
    case 'every_6h':
      return 360;
    case 'every_12h':
      return 720;
    case 'daily':
      return 1440;
    case 'custom': {
      const m = Math.floor(Number(customIntervalMinutes || 360));
      return Math.min(10080, Math.max(15, Number.isFinite(m) ? m : 360));
    }
    default:
      return 360;
  }
}

export function computeNextScheduledSyncAt(
  enabled: boolean,
  preset: AnchantoSchedulePreset,
  customIntervalMinutes?: number,
  fromMs = Date.now()
): string | null {
  if (!enabled) return null;
  const mins = resolveScheduleIntervalMinutes(preset, customIntervalMinutes);
  return new Date(fromMs + mins * 60_000).toISOString();
}

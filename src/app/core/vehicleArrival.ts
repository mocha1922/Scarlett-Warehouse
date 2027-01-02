import { filterActiveRecords, formatWibDateTime, stampCreateMetadata } from './auditTimestamp.ts';
import { isMasukAncanthoDone } from './cycleCountEngine.ts';
import { datedKey, receiptKeyFor } from './documentDates.ts';
import {
  buildSuratJalanRecord,
  normalizeSupplierName,
  normalizeSuratJalanRecord,
  normalizeVehiclePlate,
  plateCompareKey,
  validateSuratJalanHeader,
  type SuratJalanLineHistoryEntry,
  type SuratJalanRecord,
} from './suratJalan.ts';
import { normBarcode, normLoc, normSku, parseDate, parseExpDate, uid } from '../utils/format.ts';

export type ArrivalLineStatus = 'BELUM' | 'PARSIAL' | 'COCOK' | 'LEBIH';
export type ArrivalStatus = 'MENUNGGU' | 'PROSES' | 'COCOK' | 'SELISIH' | 'SELESAI';
export type SimpleArrivalStatus = 'MENUNGGU' | 'PROSES' | 'PERLU_PEMERIKSAAN' | 'SELESAI';
export type SjDocumentStatus =
  | 'SELESAI'
  | 'SELESAI_ADMINISTRATIF'
  | 'COCOK_SIAP_SUBMIT'
  | 'PARSIAL'
  | 'MENUNGGU'
  | 'PERLU_PEMERIKSAAN';
export type PoMatchStatus = 'BELUM' | 'PARSIAL' | 'COCOK' | 'SELISIH';
export type SjReadinessCategory =
  | 'SIAP_DONE'
  | 'SIAP_DONE_SELISIH'
  | 'PERLU_PEMERIKSAAN'
  | 'DATA_BELUM_LENGKAP'
  | 'BELUM_LENGKAP'
  | 'SELESAI';

function dayDiffAbsIso(isoA: string, isoB: string): number {
  const a = parseDate(isoA);
  const b = parseDate(isoB);
  if (!a || !b) return 9999;
  const msA = Date.parse(a + 'T00:00:00Z');
  const msB = Date.parse(b + 'T00:00:00Z');
  if (!Number.isFinite(msA) || !Number.isFinite(msB)) return 9999;
  return Math.round(Math.abs(msA - msB) / 86400000);
}

export interface VehicleArrivalLineProgress {
  line: SuratJalanRecord;
  lineId: string;
  sjNumber: string;
  poNumber: string;
  poTargetQty: number;
  expectedQty: number;
  receivedQty: number;
  processedQty: number;
  remainingQty: number;
  variance: number;
  lineStatus: ArrivalLineStatus;
  receipts: any[];
  allReceiptsDone: boolean;
  hasAnyDone: boolean;
}

export interface PoCrossArrivalCumulative {
  poNumber: string;
  arrivalCount: number;
  sjCount: number;
  totalSjQty: number;
  totalReceivedQty: number;
  totalProcessedQty: number;
  totalRemainingQty: number;
  isMultiArrival: boolean;
}

export interface VehicleArrivalPoGroup {
  poNumber: string;
  totalPoQty: number;
  totalExpectedQty: number;
  totalReceivedQty: number;
  totalProcessedQty: number;
  totalRemainingQty: number;
  variance: number;
  poMatchStatus: PoMatchStatus;
  poMatchLabel: string;
  poMatchBadgeCls: string;
  poCumulative?: PoCrossArrivalCumulative;
  lines: VehicleArrivalLineProgress[];
}

export interface VehicleArrivalSjGroup {
  arrivalKey: string;
  sjNumber: string;
  datedDocKey: string;
  sjInstanceKey: string;
  supplier: string;
  tgl: string;
  totalExpectedQty: number;
  totalReceivedQty: number;
  totalProcessedQty: number;
  totalRemainingQty: number;
  variance: number;
  allDone: boolean;
  hasAnyDone: boolean;
  matched: boolean;
  canSubmitDone: boolean;
  sjDocStatus: SjDocumentStatus;
  sjDocStatusLabel: string;
  sjDocStatusBadgeCls: string;
  simpleStatus: SimpleArrivalStatus;
  simpleStatusLabel: string;
  simpleStatusBadgeCls: string;
  receivingStatusLabel: string;
  stockStatusLabel: string;
  forceCompleted: boolean;
  forceCompletedType?: 'ALREADY_RECEIVED' | 'WITHOUT_RECEIPT' | 'PARTIAL_RECEIPT';
  forceCompletedStatusLabel?: string;
  forceCompletedAt?: string;
  forceCompletedBy?: string;
  forceCompletedReason?: string;
  forceCompletedSnapshot?: Record<string, unknown>;
  sjCompleted: boolean;
  sjCompletionType?: 'NORMAL' | 'WITH_VARIANCE' | 'ADMINISTRATIVE';
  sjCompletionLabel?: string;
  sjCompletionReasonCategory?: string;
  sjCompletionReason?: string;
  sjCompletedAt?: string;
  sjCompletedBy?: string;
  sjCompletionSnapshot?: Record<string, unknown>;
  isAutoDraft: boolean;
  draftStatus: 'DRAFT_AUTO' | 'DATA_BELUM_LENGKAP' | 'MANUAL' | '';
  dataIncomplete: boolean;
  missingFields: string[];
  readinessCategory: SjReadinessCategory;
  readinessLabel: string;
  readinessBadgeCls: string;
  canDoneAction: boolean;
  disableDoneReason: string;
  supplierConflict: boolean;
  lastUpdatedBy: string;
  lastUpdatedAt: string;
  recentHistory: SuratJalanLineHistoryEntry[];
  pos: VehicleArrivalPoGroup[];
}

export interface ArrivalSjStatusCounts {
  selesai: number;
  siapSubmit: number;
  parsial: number;
  menunggu: number;
  perluPemeriksaan: number;
}

export interface VehicleArrivalSummary {
  arrivalKey: string;
  arrivalId: string;
  receivingId: string;
  arrivalTime: string;
  isLegacyGroup: boolean;
  tgl: string;
  vehiclePlate: string;
  driverName: string;
  suppliers: string[];
  ket: string;
  createdBy: string[];
  totalSj: number;
  totalPo: number;
  totalLines: number;
  totalExpectedQty: number;
  totalReceivedQty: number;
  totalProcessedQty: number;
  totalRemainingQty: number;
  totalVariance: number;
  progressPct: number;
  completedLines: number;
  doneLines: number;
  status: ArrivalStatus;
  statusLabel: string;
  statusBadgeCls: string;
  simpleStatus: SimpleArrivalStatus;
  simpleStatusLabel: string;
  simpleStatusBadgeCls: string;
  ambiguousCount: number;
  sjStatusCounts: ArrivalSjStatusCounts;
  hasForceCompleted: boolean;
  hasVarianceCompleted: boolean;
  hasAutoDraft: boolean;
  hasDataIncomplete: boolean;
  readinessCategory: SjReadinessCategory;
  readinessLabel: string;
  readinessBadgeCls: string;
  canEdit: boolean;
  canSubmitAllDone: boolean;
  readySjDocKeys: string[];
  sjs: VehicleArrivalSjGroup[];
  unmatchedReceipts: any[];
}

export interface ArrivalDraftItemInput {
  productNote?: string;
  id?: string;
  barcode?: string;
  sku: string;
  nama?: string;
  qty: number;
  poTargetQty?: number;
}

export interface ArrivalDraftPoInput {
  poNumber: string;
  items: ArrivalDraftItemInput[];
}

export interface ArrivalDraftSjInput {
  sjNumber: string;
  supplier?: string;
  pos: ArrivalDraftPoInput[];
}

export interface VehicleArrivalDraftInput {
  arrivalId?: string;
  receivingId?: string;
  arrivalTime?: string;
  tgl: string;
  vehiclePlate: string;
  driverName: string;
  supplier: string;
  adminName: string;
  ket?: string;
  sjs: ArrivalDraftSjInput[];
}

export interface RepeatedSjCheckMatch {
  sjNumber: string;
  previousReceivingId: string;
  previousTgl: string;
  previousPlate: string;
  previousPoNumbers: string[];
  previousTotalQty: number;
  previousReceivedQty: number;
  previousStatusLabel: string;
  sameDate: boolean;
  samePlate: boolean;
  exactLineOverlap: boolean;
  classification: 'DIFFERENT_DELIVERY' | 'EXACT_DUPLICATE_CANDIDATE';
  message: string;
}

export interface RepeatedArrivalInspection {
  plateHistoryCount: number;
  lastPlateArrival: {
    receivingId: string;
    tgl: string;
    driverName: string;
    supplier: string;
    statusLabel: string;
  } | null;
  repeatedSjMatches: RepeatedSjCheckMatch[];
  hasExactDuplicateWarning: boolean;
}

export function generateReceivingId(tglIso?: string, existingIds?: Set<string>): string {
  const datePart = (parseDate(tglIso) || new Date().toISOString().slice(0, 10)).replace(/-/g, '');
  for (let attempt = 0; attempt < 8; attempt++) {
    const suffix = uid().replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(-5).padStart(5, '0');
    const candidate = `RCV-${datePart}-${suffix}`;
    if (!existingIds || !existingIds.has(candidate)) return candidate;
  }
  return `RCV-${datePart}-${Date.now().toString(36).toUpperCase().slice(-6)}`;
}

export type VehicleArrivalDraftValidation =
  | {
      ok: true;
      arrivalId: string;
      records: SuratJalanRecord[];
      summary: {
        sjCount: number;
        poCount: number;
        lineCount: number;
        totalQty: number;
      };
    }
  | {
      ok: false;
      error: string;
    };

export function normalizeDocRef(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase()
    .slice(0, 128);
}

export function getLineSjNumber(row: any): string {
  return normalizeDocRef(row?.sjNumber || row?.noDoc || row?.po_delivery_number || '');
}

export function getLinePoNumber(row: any): string {
  return normalizeDocRef(row?.poNumber || row?.po_delivery_number || row?.noDoc || '');
}

export function getArrivalGroupKey(row: any): string {
  const aid = String(row?.arrivalId || row?.receivingId || '').trim();
  if (aid) return aid;
  const tgl = parseDate(row?.tgl) || String(row?.tgl || '').trim() || 'TANPA-TGL';
  const plate = normalizeVehiclePlate(row?.vehicle_plate_number || row?.noPlat || '') || 'TANPA-PLAT';
  return `legacy|${tgl}|${plate}`;
}

export function getDisplayReceivingId(arrivalKey: string, isLegacy: boolean, tgl: string): string {
  if (!isLegacy && arrivalKey) return arrivalKey;
  const datePart = (parseDate(tgl) || 'LEGACY').replace(/-/g, '');
  const tail = arrivalKey.replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(-6) || 'OLD';
  return `LEG-${datePart}-${tail}`;
}

export function getArrivalStatusMeta(status: ArrivalStatus): { label: string; badgeCls: string } {
  switch (status) {
    case 'MENUNGGU':
      return { label: 'Menunggu', badgeCls: 'badge-muted' };
    case 'PROSES':
      return { label: 'Proses', badgeCls: 'badge-info' };
    case 'COCOK':
      return { label: 'Proses', badgeCls: 'badge-info' };
    case 'SELISIH':
      return { label: 'Perlu Pemeriksaan', badgeCls: 'badge-warn' };
    case 'SELESAI':
      return { label: 'Selesai', badgeCls: 'badge-ok' };
  }
}

export function getSimpleStatusMeta(status: SimpleArrivalStatus): { label: string; badgeCls: string } {
  switch (status) {
    case 'MENUNGGU':
      return { label: 'Menunggu', badgeCls: 'badge-muted' };
    case 'PROSES':
      return { label: 'Proses', badgeCls: 'badge-info' };
    case 'PERLU_PEMERIKSAAN':
      return { label: 'Perlu Pemeriksaan', badgeCls: 'badge-warn' };
    case 'SELESAI':
      return { label: 'Selesai', badgeCls: 'badge-ok' };
  }
}

// Read-only projection for SJ reconciliation. Never append these rows to warehouse.masuk.
export function packingReceipts(register: any[]): any[] {
  return filterActiveRecords(register).filter(r => r.gp1Packing?.qty > 0).map(r => ({
    id: 'packing:' + r.id, packingLine: r.id, inboundLineId: r.id,
    arrivalId: r.arrivalId || r.receivingId || '', noDoc: r.noDoc || r.sjNumber,
    sjNumber: r.sjNumber, poNumber: r.poNumber, tgl: r.tgl, sku: r.sku, barcode: r.barcode,
    nama: r.nama, supplier: r.supplier, qty: r.gp1Packing.qty, lok: 'Packingan',
    by: r.gp1Packing.by, ancanthoDone: r.gp1Packing.done === true
  }));
}

export function buildVehicleArrivals(inboundRegisterRaw: any[], masukRaw: any[]): VehicleArrivalSummary[] {
  const activeRegister = filterActiveRecords(inboundRegisterRaw).map(normalizeSuratJalanRecord);
  const activeMasuk = filterActiveRecords(masukRaw);
  const resolveReceiptKey = receiptKeyFor(activeRegister);

  interface LineEntry {
    line: SuratJalanRecord;
    arrivalKey: string;
    sjNumber: string;
    poNumber: string;
    docKey: string;
    skuKey: string;
    receipts: any[];
    receivedQty: number;
  }

  const lineById = new Map<string, LineEntry>();
  const linesByDocSku = new Map<string, LineEntry[]>();
  const linesByArrival = new Map<string, LineEntry[]>();
  const arrivalKeyByDocKey = new Map<string, Set<string>>();
  const arrivalMetaByKey = new Map<string, { tgl: string; plate: string; plateKey: string }>();
  const arrivalKeysByPlate = new Map<string, string[]>();

  for (const line of activeRegister) {
    const sjNumber = getLineSjNumber(line);
    const poNumber = getLinePoNumber(line) || sjNumber;
    const skuKey = normSku(line.sku || line.barcode);
    const isDraftIncomplete = line.dataIncomplete === true || line.isAutoDraft === true;
    if (!sjNumber || !skuKey || (!(Number(line.qty) > 0) && !isDraftIncomplete)) continue;
    const arrivalKey = getArrivalGroupKey(line);
    const docKey = datedKey({ noDoc: sjNumber, tgl: line.tgl });
    const entry: LineEntry = {
      line,
      arrivalKey,
      sjNumber,
      poNumber,
      docKey,
      skuKey,
      receipts: [],
      receivedQty: 0,
    };
    if (line.id) lineById.set(line.id, entry);
    const dsKey = JSON.stringify([docKey, skuKey]);
    const list = linesByDocSku.get(dsKey) || [];
    list.push(entry);
    linesByDocSku.set(dsKey, list);

    const arrList = linesByArrival.get(arrivalKey) || [];
    arrList.push(entry);
    linesByArrival.set(arrivalKey, arrList);

    if (!arrivalMetaByKey.has(arrivalKey)) {
      const normPlate = normalizeVehiclePlate(line.vehicle_plate_number || line.noPlat || '');
      const plateKey = plateCompareKey(normPlate);
      const normTgl = parseDate(line.tgl) || String(line.tgl || '').trim();
      arrivalMetaByKey.set(arrivalKey, { tgl: normTgl, plate: normPlate, plateKey });
      if (plateKey) {
        const pk = arrivalKeysByPlate.get(plateKey) || [];
        pk.push(arrivalKey);
        arrivalKeysByPlate.set(plateKey, pk);
      }
    }

    if (docKey) {
      if (!arrivalKeyByDocKey.has(docKey)) arrivalKeyByDocKey.set(docKey, new Set());
      arrivalKeyByDocKey.get(docKey)!.add(arrivalKey);
    }
  }

  const unmatchedByArrival = new Map<string, any[]>();
  const ambiguousCountByArrival = new Map<string, number>();
  const usedReceiptIds = new Set<string>();
  const markArrivalAmbiguous = (arrKey: string) => {
    ambiguousCountByArrival.set(arrKey, (ambiguousCountByArrival.get(arrKey) || 0) + 1);
  };
  const allocateIntoPool = (pool: LineEntry[], r: any) => {
    const qtyNum = Number(r?.qty || 0);
    if (!(qtyNum > 0) || !pool.length) return;
    if (r?.id) usedReceiptIds.add(String(r.id));
    if (pool.length === 1) {
      pool[0].receipts.push(r);
      pool[0].receivedQty += qtyNum;
      return;
    }
    let rem = qtyNum;
    for (let i = 0; i < pool.length && rem > 0; i++) {
      const ln = pool[i];
      const cap = Math.max(0, Number(ln.line.qty || 0) - ln.receivedQty);
      const isLast = i === pool.length - 1;
      const alloc = isLast ? rem : Math.min(rem, cap);
      if (alloc > 0) {
        ln.receipts.push(alloc === qtyNum ? r : { ...r, qty: alloc, _allocatedFromId: r.id });
        ln.receivedQty += alloc;
        rem -= alloc;
      }
    }
  };

  const eligibleMasuk = activeMasuk.filter(
    (r) =>
      r &&
      !r.stockRemoval &&
      !/adjustment\s*dcc/i.test(String(r.ket || '')) &&
      String(r.reconciliationStatus || '').toLowerCase() !== 'ignored' &&
      Number(r.qty || 0) > 0
  );

  const afterP1: any[] = [];
  const afterP2: any[] = [];
  const plateFallbackReceipts: any[] = [];

  // Priority 1: exact inboundLineId linkage (eliminates ambiguity across multi-PO / multi-SJ)
  for (const r of eligibleMasuk) {
    const rid = String(r?.id || '');
    if (rid && usedReceiptIds.has(rid)) continue;
    const lid = String(r?.inboundLineId || '').trim();
    if (lid && lineById.has(lid)) {
      allocateIntoPool([lineById.get(lid)!], r);
    } else {
      afterP1.push(r);
    }
  }

  // Priority 2: explicit Receiving ID / arrivalId linkage (matches strictly inside that arrival)
  for (const r of afterP1) {
    const rid = String(r?.id || '');
    if (rid && usedReceiptIds.has(rid)) continue;
    const rArrival = String(r?.arrivalId || r?.receivingId || '').trim();
    if (!rArrival || !linesByArrival.has(rArrival)) {
      afterP2.push(r);
      continue;
    }
    const skuKey = normSku(r?.sku || r?.barcode);
    if (!skuKey) continue;
    let pool = (linesByArrival.get(rArrival) || []).filter((c) => c.skuKey === skuKey);
    if (!pool.length) {
      const list = unmatchedByArrival.get(rArrival) || [];
      list.push(r);
      unmatchedByArrival.set(rArrival, list);
      continue;
    }
    const rDoc = normalizeDocRef(r?.sjNumber || r?.noDoc || '');
    const rPo = normalizeDocRef(r?.poNumber || (r?.po_delivery_number && r?.po_delivery_number !== r?.noDoc ? r?.po_delivery_number : ''));
    if (rDoc) {
      const bySj = pool.filter((c) => c.sjNumber === rDoc);
      if (bySj.length) pool = bySj;
    }
    if (rPo) {
      const byPo = pool.filter((c) => c.poNumber === rPo);
      if (byPo.length) pool = byPo;
    }
    if (new Set(pool.map((c) => c.sjNumber)).size > 1) {
      markArrivalAmbiguous(rArrival);
      continue;
    }
    allocateIntoPool(pool, r);
  }

  // Priority 3: fallback match by datedKey(noDoc) + SKU (never guesses across distinct arrivals or SJs!)
  for (const r of afterP2) {
    const rid = String(r?.id || '');
    if (rid && usedReceiptIds.has(rid)) continue;
    const skuKey = normSku(r?.sku || r?.barcode);
    if (!skuKey) continue;
    const recDocKey = resolveReceiptKey(r);
    const dsKey = recDocKey ? JSON.stringify([recDocKey, skuKey]) : '';
    const candidates = dsKey ? linesByDocSku.get(dsKey) : undefined;
    if (candidates && candidates.length > 0) {
      const rPo = normalizeDocRef(r?.poNumber || (r?.po_delivery_number && r?.po_delivery_number !== r?.noDoc ? r?.po_delivery_number : ''));
      const rPlateKey = plateCompareKey(r?.vehicle_plate_number || r?.noPlat || '');
      let pool = candidates;
      if (rPo) {
        const byPo = pool.filter((c) => c.poNumber === rPo);
        if (byPo.length) pool = byPo;
      }
      const distinctArrivalsInPool = new Set(pool.map((c) => c.arrivalKey));
      if (distinctArrivalsInPool.size > 1 && rPlateKey) {
        const byPlate = pool.filter((c) => arrivalMetaByKey.get(c.arrivalKey)?.plateKey === rPlateKey);
        if (byPlate.length) pool = byPlate;
      }
      const remainingArrivals = new Set(pool.map((c) => c.arrivalKey));
      if (remainingArrivals.size > 1) {
        for (const ak of remainingArrivals) markArrivalAmbiguous(ak);
        continue;
      }
      const distinctSjsInPool = new Set(pool.map((c) => c.sjNumber));
      if (distinctSjsInPool.size > 1) {
        for (const ak of remainingArrivals) markArrivalAmbiguous(ak);
        continue;
      }
      allocateIntoPool(pool, r);
      continue;
    }

    if (recDocKey && arrivalKeyByDocKey.has(recDocKey)) {
      const arrKeys = [...arrivalKeyByDocKey.get(recDocKey)!];
      if (arrKeys.length === 1) {
        const onlyArr = arrKeys[0];
        const arrMeta = arrivalMetaByKey.get(onlyArr);
        const recTgl = parseDate(r?.tgl) || String(r?.tgl || '').trim();
        const recPlateKey = plateCompareKey(r?.vehicle_plate_number || r?.noPlat || '');
        const dateOk = !arrMeta?.tgl || !recTgl || dayDiffAbsIso(arrMeta.tgl, recTgl) <= 1;
        const plateOk = !arrMeta?.plateKey || !recPlateKey || arrMeta.plateKey === recPlateKey;
        if (dateOk && plateOk) {
          const siblingEntries = (linesByArrival.get(onlyArr) || []).filter(
            (e) => e.skuKey === skuKey && e.line.forceCompleted !== true && e.line.sjCompleted !== true
          );
          const siblingSjs = new Set(siblingEntries.map((e) => e.sjNumber));
          if (siblingSjs.size === 1) {
            allocateIntoPool(siblingEntries, r);
          } else if (siblingSjs.size > 1) {
            markArrivalAmbiguous(onlyArr);
          } else {
            const list = unmatchedByArrival.get(onlyArr) || [];
            list.push(r);
            unmatchedByArrival.set(onlyArr, list);
          }
        }
      }
    } else if (!recDocKey) {
      plateFallbackReceipts.push(r);
    }
  }

  // Helper: identify arrivals already completed/closed before Priority 4
  const isArrivalAlreadyClosed = (arrKey: string): boolean => {
    const arrEntries = linesByArrival.get(arrKey) || [];
    if (!arrEntries.length) return false;
    return arrEntries.every((e) => {
      if (e.line.forceCompleted === true || e.line.sjCompleted === true) return true;
      if (e.line.dataIncomplete === true || !(Number(e.line.qty || 0) > 0)) return false;
      return e.receipts.length > 0 && e.receivedQty === Number(e.line.qty || 0) && e.receipts.every(isMasukAncanthoDone);
    });
  };

  // Priority 4: plate-based matching for Stockkeeper manual Barang Masuk (with Nomor Plat, without No. Dokumen).
  // Space-insensitive plate comparison + SKU-unique strict matching across same-date open arrivals.
  for (const r of plateFallbackReceipts) {
    const rid = String(r?.id || '');
    if (rid && usedReceiptIds.has(rid)) continue;
    if (isMasukAncanthoDone(r)) continue;
    if (String(r?.reconciliationStatus ?? '').toLowerCase() === 'unlinked') continue;
    const rPlateKey = plateCompareKey(r?.vehicle_plate_number || r?.noPlat || '');
    const skuKey = normSku(r?.sku || r?.barcode);
    if (!rPlateKey || !skuKey) continue;

    const candidateArrKeys = arrivalKeysByPlate.get(rPlateKey) || [];
    const rTgl = parseDate(r?.tgl) || String(r?.tgl || '').trim();
    const sameDateOpenKeys = candidateArrKeys.filter(
      (k) => arrivalMetaByKey.get(k)?.tgl === rTgl && !isArrivalAlreadyClosed(k)
    );
    if (!sameDateOpenKeys.length) continue;

    const skuLines: LineEntry[] = [];
    for (const ak of sameDateOpenKeys) {
      for (const e of linesByArrival.get(ak) || []) {
        if (e.skuKey === skuKey) skuLines.push(e);
      }
    }
    if (!skuLines.length) {
      if (sameDateOpenKeys.length === 1) {
        const onlyArr = sameDateOpenKeys[0];
        const list = unmatchedByArrival.get(onlyArr) || [];
        list.push(r);
        unmatchedByArrival.set(onlyArr, list);
      }
      continue;
    }

    const distinctTargets = new Set(skuLines.map((e) => `${e.arrivalKey}::${e.sjNumber}`));
    if (distinctTargets.size > 1) {
      const targetArrs = new Set(skuLines.map((e) => e.arrivalKey));
      for (const ak of targetArrs) markArrivalAmbiguous(ak);
      continue;
    }

    allocateIntoPool(skuLines, r);
  }

  // Add after allocating physical storage receipts so Packingan cannot shift their allocation.
  for (const receipt of packingReceipts(activeRegister)) {
    const entry = lineById.get(receipt.inboundLineId);
    if (entry) {
      entry.receipts.push(receipt);
      entry.receivedQty += receipt.qty;
    }
  }
  const summaries: VehicleArrivalSummary[] = [];

  for (const [arrivalKey, entries] of linesByArrival.entries()) {
    const first = entries[0].line;
    const isLegacyGroup = !String(first.arrivalId || first.receivingId || '').trim();
    const receivingId = getDisplayReceivingId(arrivalKey, isLegacyGroup, first.tgl || '');
    const tgl = parseDate(first.tgl) || first.tgl || '';
    const arrivalTime =
      String(first.arrivalTime || '').trim() ||
      String(first.created_at || first.tx_at || '').trim() ||
      tgl;
    const vehiclePlate = normalizeVehiclePlate(first.vehicle_plate_number || first.noPlat || '');
    const driverName =
      entries.map((e) => e.line.driver_name || e.line.driver || '').find((v) => v.trim()) || '';
    const suppliersSet = new Set<string>();
    const createdBySet = new Set<string>();
    let ket = '';

    const sjMap = new Map<string, LineEntry[]>();
    for (const e of entries) {
      if (e.line.supplier) suppliersSet.add(normalizeSupplierName(e.line.supplier));
      if (e.line.created_by) createdBySet.add(String(e.line.created_by));
      if (!ket && e.line.ket) ket = String(e.line.ket);
      const list = sjMap.get(e.sjNumber) || [];
      list.push(e);
      sjMap.set(e.sjNumber, list);
    }

    const sjs: VehicleArrivalSjGroup[] = [];
    let totalPo = 0;
    let totalLines = 0;
    let totalExpectedQty = 0;
    let totalReceivedQty = 0;
    let totalProcessedQty = 0;
    let totalRemainingQty = 0;
    let completedLines = 0;
    let doneLines = 0;
    const readySjDocKeys: string[] = [];
    const sjStatusCounts: ArrivalSjStatusCounts = {
      selesai: 0,
      siapSubmit: 0,
      parsial: 0,
      menunggu: 0,
      perluPemeriksaan: 0,
    };

    for (const [sjNumber, sjEntries] of sjMap.entries()) {
      const poMap = new Map<string, LineEntry[]>();
      for (const e of sjEntries) {
        const list = poMap.get(e.poNumber) || [];
        list.push(e);
        poMap.set(e.poNumber, list);
      }

      const pos: VehicleArrivalPoGroup[] = [];
      let sjExpected = 0;
      let sjReceived = 0;
      let sjProcessed = 0;
      let sjRemaining = 0;
      let sjAllLinesMatched = true;
      let sjAllDone = true;
      let sjHasAnyDone = false;
      let sjHasAnyPendingReceipt = false;
      let sjHasOverReceipt = false;
      const sjSuppliers = new Set<string>();

      for (const [poNumber, poEntries] of poMap.entries()) {
        let poTargetTotal = 0;
        let poExpected = 0;
        let poReceived = 0;
        let poProcessed = 0;
        let poRemaining = 0;
        let poHasOver = false;
        let poAllMatched = true;
        const lineProgresses: VehicleArrivalLineProgress[] = [];

        for (const e of poEntries) {
          const expectedQty = Number(e.line.qty || 0);
          const poTargetQty = Number(e.line.poTargetQty || 0) > 0 ? Number(e.line.poTargetQty) : expectedQty;
          const receivedQty = e.receivedQty;
          const processedQty = e.receipts
            .filter(isMasukAncanthoDone)
            .reduce((sum, r) => sum + Number(r.qty || 0), 0);
          const remainingQty = Math.max(0, expectedQty - receivedQty);
          const variance = receivedQty - expectedQty;
          const lineStatus: ArrivalLineStatus =
            receivedQty <= 0
              ? 'BELUM'
              : receivedQty === expectedQty
                ? 'COCOK'
                : receivedQty > expectedQty
                  ? 'LEBIH'
                  : 'PARSIAL';
          const allReceiptsDone = e.receipts.length > 0 && e.receipts.every(isMasukAncanthoDone);
          const hasAnyDone = e.receipts.some(isMasukAncanthoDone);
          if (e.receipts.some((r) => !isMasukAncanthoDone(r))) sjHasAnyPendingReceipt = true;
          if (e.line.supplier) sjSuppliers.add(normalizeSupplierName(e.line.supplier));
          for (const rec of e.receipts) {
            if (rec.supplier) sjSuppliers.add(normalizeSupplierName(rec.supplier));
          }

          if (lineStatus === 'COCOK') completedLines++;
          if (lineStatus === 'COCOK' && allReceiptsDone) doneLines++;
          if (lineStatus !== 'COCOK') {
            sjAllLinesMatched = false;
            poAllMatched = false;
          }
          if (lineStatus === 'LEBIH') {
            sjHasOverReceipt = true;
            poHasOver = true;
          }
          if (!allReceiptsDone || lineStatus !== 'COCOK') sjAllDone = false;
          if (hasAnyDone) sjHasAnyDone = true;

          poTargetTotal += poTargetQty;
          poExpected += expectedQty;
          poReceived += receivedQty;
          poProcessed += processedQty;
          poRemaining += remainingQty;
          totalLines++;

          lineProgresses.push({
            line: e.line,
            lineId: e.line.id,
            sjNumber,
            poNumber,
            poTargetQty,
            expectedQty,
            receivedQty,
            processedQty,
            remainingQty,
            variance,
            lineStatus,
            receipts: e.receipts,
            allReceiptsDone,
            hasAnyDone,
          });
        }

        const poMatchStatus: PoMatchStatus = poAllMatched
          ? 'COCOK'
          : poHasOver
            ? 'SELISIH'
            : poReceived > 0
              ? 'PARSIAL'
              : 'BELUM';
        const poMatchLabel =
          poMatchStatus === 'COCOK'
            ? 'PO Cocok'
            : poMatchStatus === 'SELISIH'
              ? 'PO Selisih'
              : poMatchStatus === 'PARSIAL'
                ? 'PO Parsial'
                : 'PO Menunggu';
        const poMatchBadgeCls =
          poMatchStatus === 'COCOK'
            ? 'badge-ok'
            : poMatchStatus === 'SELISIH'
              ? 'badge-err'
              : poMatchStatus === 'PARSIAL'
                ? 'badge-info'
                : 'badge-muted';

        totalPo++;
        sjExpected += poExpected;
        sjReceived += poReceived;
        sjProcessed += poProcessed;
        sjRemaining += poRemaining;
        pos.push({
          poNumber,
          totalPoQty: poTargetTotal,
          totalExpectedQty: poExpected,
          totalReceivedQty: poReceived,
          totalProcessedQty: poProcessed,
          totalRemainingQty: poRemaining,
          variance: poReceived - poExpected,
          poMatchStatus,
          poMatchLabel,
          poMatchBadgeCls,
          lines: lineProgresses,
        });
      }

      const sjDocKey = datedKey({ noDoc: sjNumber, tgl: sjEntries[0].line.tgl || tgl });
      const sjInstanceKey = `${arrivalKey}::${sjDocKey}`;
      const unmatchedForSj = (unmatchedByArrival.get(arrivalKey) || []).filter((r) => {
        const rk = resolveReceiptKey(r);
        return !rk || rk === sjDocKey;
      });
      const supplierConflict = sjSuppliers.size > 1;
      const sjForceCompleted = sjEntries.length > 0 && sjEntries.every((e) => e.line.forceCompleted === true);
      const sjMarkedCompleted = sjEntries.length > 0 && sjEntries.every((e) => e.line.sjCompleted === true);
      const sjIsAutoDraft = sjEntries.some((e) => e.line.isAutoDraft === true);
      const sjDataIncomplete = sjEntries.some((e) => e.line.dataIncomplete === true || Number(e.line.qty || 0) <= 0);
      const sjMissingSet = new Set<string>();
      for (const e of sjEntries) {
        if (Array.isArray(e.line.missingFields)) {
          for (const f of e.line.missingFields) if (f) sjMissingSet.add(f);
        }
        if (Number(e.line.qty || 0) <= 0) sjMissingSet.add('Qty Dokumen SJ');
      }
      const sjMissingFields = [...sjMissingSet];
      const sjDraftStatus: VehicleArrivalSjGroup['draftStatus'] =
        sjEntries[0].line.draftStatus || (sjIsAutoDraft ? (sjDataIncomplete ? 'DATA_BELUM_LENGKAP' : 'DRAFT_AUTO') : '');
      const forceMetaLine = sjForceCompleted ? sjEntries[0].line : undefined;
      const compMetaLine = sjMarkedCompleted ? sjEntries[0].line : undefined;
      const matched = !sjDataIncomplete && sjAllLinesMatched && unmatchedForSj.length === 0 && !supplierConflict;
      const effectiveAllDone =
        sjForceCompleted ||
        sjMarkedCompleted ||
        (!sjDataIncomplete && sjAllDone && unmatchedForSj.length === 0 && !supplierConflict);
      const effectiveHasAnyDone = sjForceCompleted || sjMarkedCompleted || sjHasAnyDone;
      const canSubmitDone = !effectiveAllDone && !sjDataIncomplete && matched && sjHasAnyPendingReceipt;
      if (canSubmitDone && sjDocKey) readySjDocKeys.push(sjDocKey);

      // Compute independent multi-dimension status for THIS SJ
      let sjDocStatus: SjDocumentStatus;
      let sjDocStatusLabel: string;
      let sjDocStatusBadgeCls: string;
      if (sjForceCompleted) {
        sjDocStatus = 'SELESAI_ADMINISTRATIF';
        sjDocStatusLabel = String(forceMetaLine?.forceCompletedStatusLabel || 'Selesai Administratif');
        sjDocStatusBadgeCls = forceMetaLine?.forceCompletedType === 'ALREADY_RECEIVED' ? 'badge-info' : 'badge-warn';
        sjStatusCounts.selesai++;
      } else if (effectiveAllDone) {
        sjDocStatus = 'SELESAI';
        sjDocStatusLabel = String(compMetaLine?.sjCompletionLabel || 'Selesai');
        sjDocStatusBadgeCls = 'badge-ok';
        sjStatusCounts.selesai++;
      } else if (sjDataIncomplete) {
        sjDocStatus = 'PERLU_PEMERIKSAAN';
        sjDocStatusLabel = 'Data Belum Lengkap';
        sjDocStatusBadgeCls = 'badge-warn';
        sjStatusCounts.perluPemeriksaan++;
      } else if (canSubmitDone) {
        sjDocStatus = 'COCOK_SIAP_SUBMIT';
        sjDocStatusLabel = 'Cocok · Siap Submit';
        sjDocStatusBadgeCls = 'badge-ok';
        sjStatusCounts.siapSubmit++;
      } else if (supplierConflict || sjHasOverReceipt || unmatchedForSj.length > 0) {
        sjDocStatus = 'PERLU_PEMERIKSAAN';
        sjDocStatusLabel = supplierConflict ? 'Perlu Pemeriksaan (Supplier)' : 'Perlu Pemeriksaan (Selisih)';
        sjDocStatusBadgeCls = 'badge-err';
        sjStatusCounts.perluPemeriksaan++;
      } else if (sjReceived > 0) {
        sjDocStatus = 'PARSIAL';
        sjDocStatusLabel = 'Parsial';
        sjDocStatusBadgeCls = 'badge-info';
        sjStatusCounts.parsial++;
      } else {
        sjDocStatus = 'MENUNGGU';
        sjDocStatusLabel = 'Menunggu Penerimaan';
        sjDocStatusBadgeCls = 'badge-muted';
        sjStatusCounts.menunggu++;
      }

      const sjAmbiguousCount = ambiguousCountByArrival.get(arrivalKey) || 0;
      const sjAmbiguous = sjAmbiguousCount > 0;
      const incompleteLineCount = sjEntries.filter((e) => e.line.dataIncomplete === true || Number(e.line.qty || 0) <= 0).length;

      let sjDisableDoneReason = '';
      if (!effectiveAllDone) {
        if (sjDataIncomplete) {
          sjDisableDoneReason =
            incompleteLineCount > 0
              ? incompleteLineCount + ' baris belum punya Qty Dokumen'
              : 'Data dokumen belum lengkap';
        } else if (sjAmbiguous) {
          sjDisableDoneReason = sjAmbiguousCount + ' barang masuk perlu diperiksa dulu';
        } else if (supplierConflict) {
          sjDisableDoneReason = 'Supplier bentrok antar dokumen dan barang masuk';
        } else if (sjReceived <= 0) {
          sjDisableDoneReason = 'Belum ada barang fisik yang diterima';
        }
      }
      const sjCanDoneAction = !effectiveAllDone && !sjDisableDoneReason;

      let lastUpdatedAt = '';
      let lastUpdatedBy = '';
      const sjHistoryList: SuratJalanLineHistoryEntry[] = [];
      for (const e of sjEntries) {
        const ts = String(e.line.updated_at || e.line.created_at || e.line.tx_at || '').trim();
        const actor = String(e.line.updated_by || e.line.created_by || '').trim();
        if (ts && (!lastUpdatedAt || ts > lastUpdatedAt)) {
          lastUpdatedAt = ts;
          if (actor) lastUpdatedBy = actor;
        } else if (!lastUpdatedBy && actor) {
          lastUpdatedBy = actor;
        }
        if (Array.isArray(e.line.lineHistory)) {
          for (const h of e.line.lineHistory) sjHistoryList.push(h);
        }
      }
      sjHistoryList.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));

      let sjReadinessCategory: SjReadinessCategory;
      let sjReadinessLabel: string;
      let sjReadinessBadgeCls: string;
      if (effectiveAllDone) {
        sjReadinessCategory = 'SELESAI';
        sjReadinessLabel = sjDocStatusLabel || 'Selesai';
        sjReadinessBadgeCls = 'badge-ok';
      } else if (sjDataIncomplete) {
        sjReadinessCategory = 'DATA_BELUM_LENGKAP';
        sjReadinessLabel = 'Data Belum Lengkap';
        sjReadinessBadgeCls = 'badge-muted';
      } else if (sjAmbiguous || supplierConflict || unmatchedForSj.length > 0) {
        sjReadinessCategory = 'PERLU_PEMERIKSAAN';
        sjReadinessLabel = 'Perlu Diperiksa';
        sjReadinessBadgeCls = 'badge-warn';
      } else if (sjReceived <= 0) {
        sjReadinessCategory = 'BELUM_LENGKAP';
        sjReadinessLabel = 'Belum Diterima';
        sjReadinessBadgeCls = 'badge-muted';
      } else if (matched) {
        sjReadinessCategory = 'SIAP_DONE';
        sjReadinessLabel = 'Cocok';
        sjReadinessBadgeCls = 'badge-ok';
      } else if (sjReceived < sjExpected) {
        sjReadinessCategory = 'SIAP_DONE_SELISIH';
        sjReadinessLabel = 'Kurang ' + (sjExpected - sjReceived);
        sjReadinessBadgeCls = 'badge-warn';
      } else {
        sjReadinessCategory = 'SIAP_DONE_SELISIH';
        sjReadinessLabel = 'Lebih ' + (sjReceived - sjExpected);
        sjReadinessBadgeCls = 'badge-info';
      }

      const receivingStatusLabel =
        sjReceived <= 0
          ? 'Belum Diterima'
          : sjHasOverReceipt
            ? 'Lebih Terima'
            : sjRemaining === 0
              ? 'Diterima Lengkap'
              : 'Diterima Parsial';

      const stockStatusLabel =
        sjForceCompleted && sjReceived <= 0
          ? 'Ditutup Tanpa Stok'
          : sjReceived <= 0
            ? 'Belum Masuk Stok'
            : sjRemaining === 0 && !sjHasOverReceipt
              ? 'Masuk Stok Penuh'
              : 'Masuk Stok Aktual (' + sjReceived + ')';

      totalExpectedQty += sjExpected;
      totalReceivedQty += sjReceived;
      totalProcessedQty += sjProcessed;
      totalRemainingQty += sjRemaining;

      const sjSimpleStatus: SimpleArrivalStatus =
        sjDocStatus === 'SELESAI' || sjDocStatus === 'SELESAI_ADMINISTRATIF'
          ? 'SELESAI'
          : sjDocStatus === 'PERLU_PEMERIKSAAN'
            ? 'PERLU_PEMERIKSAAN'
            : sjDocStatus === 'MENUNGGU'
              ? 'MENUNGGU'
              : 'PROSES';
      const sjSimpleMeta = getSimpleStatusMeta(sjSimpleStatus);

      sjs.push({
        arrivalKey,
        sjNumber,
        datedDocKey: sjDocKey,
        sjInstanceKey,
        supplier: sjEntries[0].line.supplier || '',
        tgl: sjEntries[0].line.tgl || tgl,
        totalExpectedQty: sjExpected,
        totalReceivedQty: sjReceived,
        totalProcessedQty: sjProcessed,
        totalRemainingQty: sjRemaining,
        variance: sjReceived - sjExpected,
        allDone: effectiveAllDone,
        hasAnyDone: effectiveHasAnyDone,
        matched,
        canSubmitDone,
        sjDocStatus,
        sjDocStatusLabel,
        sjDocStatusBadgeCls,
        simpleStatus: sjSimpleStatus,
        simpleStatusLabel: sjSimpleMeta.label,
        simpleStatusBadgeCls: sjSimpleMeta.badgeCls,
        receivingStatusLabel,
        stockStatusLabel,
        forceCompleted: sjForceCompleted,
        ...(forceMetaLine?.forceCompletedType ? { forceCompletedType: forceMetaLine.forceCompletedType } : {}),
        ...(forceMetaLine?.forceCompletedStatusLabel ? { forceCompletedStatusLabel: forceMetaLine.forceCompletedStatusLabel } : {}),
        ...(forceMetaLine?.forceCompletedAt ? { forceCompletedAt: forceMetaLine.forceCompletedAt } : {}),
        ...(forceMetaLine?.forceCompletedBy ? { forceCompletedBy: forceMetaLine.forceCompletedBy } : {}),
        ...(forceMetaLine?.forceCompletedReason ? { forceCompletedReason: forceMetaLine.forceCompletedReason } : {}),
        ...(forceMetaLine?.forceCompletedSnapshot ? { forceCompletedSnapshot: forceMetaLine.forceCompletedSnapshot } : {}),
        sjCompleted: sjMarkedCompleted,
        ...(compMetaLine?.sjCompletionType ? { sjCompletionType: compMetaLine.sjCompletionType } : {}),
        ...(compMetaLine?.sjCompletionLabel ? { sjCompletionLabel: compMetaLine.sjCompletionLabel } : {}),
        ...(compMetaLine?.sjCompletionReasonCategory ? { sjCompletionReasonCategory: compMetaLine.sjCompletionReasonCategory } : {}),
        ...(compMetaLine?.sjCompletionReason ? { sjCompletionReason: compMetaLine.sjCompletionReason } : {}),
        ...(compMetaLine?.sjCompletedAt ? { sjCompletedAt: compMetaLine.sjCompletedAt } : {}),
        ...(compMetaLine?.sjCompletedBy ? { sjCompletedBy: compMetaLine.sjCompletedBy } : {}),
        ...(compMetaLine?.sjCompletionSnapshot ? { sjCompletionSnapshot: compMetaLine.sjCompletionSnapshot } : {}),
        isAutoDraft: sjIsAutoDraft,
        draftStatus: sjDraftStatus,
        dataIncomplete: sjDataIncomplete,
        missingFields: sjMissingFields,
        readinessCategory: sjReadinessCategory,
        readinessLabel: sjReadinessLabel,
        readinessBadgeCls: sjReadinessBadgeCls,
        canDoneAction: sjCanDoneAction,
        disableDoneReason: sjDisableDoneReason,
        supplierConflict,
        lastUpdatedBy,
        lastUpdatedAt,
        recentHistory: sjHistoryList.slice(0, 20),
        pos,
      });
    }

    const unmatchedReceipts = unmatchedByArrival.get(arrivalKey) || [];
    const hasOverReceipt = sjs.some((sj) =>
      sj.pos.some((po) => po.lines.some((ln) => ln.lineStatus === 'LEBIH'))
    );
    const hasForceCompleted = sjs.some((sj) => sj.forceCompleted);
    const hasVarianceCompleted = sjs.some((sj) => sj.sjCompletionType === 'WITH_VARIANCE');
    const hasAutoDraft = sjs.some((sj) => sj.isAutoDraft);
    const hasDataIncomplete = sjs.some((sj) => sj.dataIncomplete);
    const allSjsExplicitlyClosed = sjs.length > 0 && sjs.every((sj) => sj.forceCompleted || sj.sjCompleted);
    const allSjsDone =
      sjs.length > 0 &&
      sjs.every((sj) => sj.allDone) &&
      (unmatchedReceipts.length === 0 || allSjsExplicitlyClosed);
    const allSjsMatched = sjs.length > 0 && sjs.every((sj) => sj.matched) && unmatchedReceipts.length === 0;

    let status: ArrivalStatus;
    if (allSjsDone) {
      status = 'SELESAI';
    } else if (hasDataIncomplete) {
      status = 'SELISIH';
    } else if (allSjsMatched) {
      status = 'COCOK';
    } else if (totalReceivedQty === 0 && unmatchedReceipts.length === 0 && sjStatusCounts.selesai === 0) {
      status = 'MENUNGGU';
    } else if (hasOverReceipt || unmatchedReceipts.length > 0 || sjStatusCounts.perluPemeriksaan > 0) {
      status = 'SELISIH';
    } else {
      status = 'PROSES';
    }

    const ambiguousCount = ambiguousCountByArrival.get(arrivalKey) || 0;
    const simpleStatus: SimpleArrivalStatus =
      status === 'SELESAI'
        ? 'SELESAI'
        : status === 'SELISIH' || ambiguousCount > 0 || hasDataIncomplete
          ? 'PERLU_PEMERIKSAAN'
          : status === 'MENUNGGU'
            ? 'MENUNGGU'
            : 'PROSES';
    const simpleMeta = getSimpleStatusMeta(simpleStatus);
    const effectiveStatusLabel = simpleMeta.label;
    const progressPct =
      totalExpectedQty > 0 ? Math.min(100, Math.round((totalReceivedQty / totalExpectedQty) * 100)) : 0;

    const openSjs = sjs.filter((sj) => !sj.allDone);
    let arrReadinessCategory: SjReadinessCategory;
    let arrReadinessLabel: string;
    let arrReadinessBadgeCls: string;
    if (allSjsDone) {
      arrReadinessCategory = 'SELESAI';
      arrReadinessLabel = 'Selesai';
      arrReadinessBadgeCls = 'badge-ok';
    } else if (openSjs.some((sj) => sj.readinessCategory === 'DATA_BELUM_LENGKAP')) {
      arrReadinessCategory = 'DATA_BELUM_LENGKAP';
      arrReadinessLabel = 'Data Belum Lengkap';
      arrReadinessBadgeCls = 'badge-warn';
    } else if (ambiguousCount > 0 || unmatchedReceipts.length > 0 || openSjs.some((sj) => sj.readinessCategory === 'PERLU_PEMERIKSAAN')) {
      arrReadinessCategory = 'PERLU_PEMERIKSAAN';
      arrReadinessLabel = 'Perlu Pemeriksaan';
      arrReadinessBadgeCls = 'badge-err';
    } else if (openSjs.every((sj) => sj.readinessCategory === 'SIAP_DONE')) {
      arrReadinessCategory = 'SIAP_DONE';
      arrReadinessLabel = 'Siap DONE';
      arrReadinessBadgeCls = 'badge-ok';
    } else if (openSjs.some((sj) => sj.readinessCategory === 'SIAP_DONE' || sj.readinessCategory === 'SIAP_DONE_SELISIH')) {
      arrReadinessCategory = 'SIAP_DONE_SELISIH';
      arrReadinessLabel = 'Siap DONE dengan Selisih';
      arrReadinessBadgeCls = 'badge-info';
    } else {
      arrReadinessCategory = 'BELUM_LENGKAP';
      arrReadinessLabel = 'Belum Lengkap';
      arrReadinessBadgeCls = 'badge-muted';
    }

    summaries.push({
      arrivalKey,
      arrivalId: isLegacyGroup ? '' : arrivalKey,
      receivingId,
      arrivalTime,
      isLegacyGroup,
      tgl,
      vehiclePlate,
      driverName,
      suppliers: [...suppliersSet],
      ket,
      createdBy: [...createdBySet],
      totalSj: sjs.length,
      totalPo,
      totalLines,
      totalExpectedQty,
      totalReceivedQty,
      totalProcessedQty,
      totalRemainingQty,
      totalVariance: totalReceivedQty - totalExpectedQty,
      progressPct,
      completedLines,
      doneLines,
      status,
      statusLabel: effectiveStatusLabel,
      statusBadgeCls: simpleMeta.badgeCls,
      simpleStatus,
      simpleStatusLabel: simpleMeta.label,
      simpleStatusBadgeCls: simpleMeta.badgeCls,
      ambiguousCount,
      sjStatusCounts,
      hasForceCompleted,
      hasVarianceCompleted,
      hasAutoDraft,
      hasDataIncomplete,
      readinessCategory: arrReadinessCategory,
      readinessLabel: arrReadinessLabel,
      readinessBadgeCls: arrReadinessBadgeCls,
      canEdit: !sjs.every((sj) => sj.hasAnyDone),
      canSubmitAllDone: readySjDocKeys.length > 0,
      readySjDocKeys,
      sjs,
      unmatchedReceipts,
    });
  }

  // Compute cross-arrival cumulative PO progress WITHOUT merging separate arrivals!
  const poAggMap = new Map<
    string,
    {
      arrivals: Set<string>;
      sjCount: number;
      totalSjQty: number;
      totalReceivedQty: number;
      totalProcessedQty: number;
      totalRemainingQty: number;
    }
  >();
  for (const arr of summaries) {
    for (const sj of arr.sjs) {
      for (const po of sj.pos) {
        if (!po.poNumber) continue;
        const agg = poAggMap.get(po.poNumber) || {
          arrivals: new Set<string>(),
          sjCount: 0,
          totalSjQty: 0,
          totalReceivedQty: 0,
          totalProcessedQty: 0,
          totalRemainingQty: 0,
        };
        agg.arrivals.add(arr.arrivalKey);
        agg.sjCount += 1;
        agg.totalSjQty += po.totalExpectedQty;
        agg.totalReceivedQty += po.totalReceivedQty;
        agg.totalProcessedQty += po.totalProcessedQty;
        agg.totalRemainingQty += po.totalRemainingQty;
        poAggMap.set(po.poNumber, agg);
      }
    }
  }
  for (const arr of summaries) {
    for (const sj of arr.sjs) {
      for (const po of sj.pos) {
        const agg = poAggMap.get(po.poNumber);
        if (agg) {
          po.poCumulative = {
            poNumber: po.poNumber,
            arrivalCount: agg.arrivals.size,
            sjCount: agg.sjCount,
            totalSjQty: agg.totalSjQty,
            totalReceivedQty: agg.totalReceivedQty,
            totalProcessedQty: agg.totalProcessedQty,
            totalRemainingQty: agg.totalRemainingQty,
            isMultiArrival: agg.arrivals.size > 1 || agg.sjCount > 1,
          };
        }
      }
    }
  }

  const statusOrder: Record<ArrivalStatus, number> = {
    SELISIH: 0,
    PROSES: 1,
    MENUNGGU: 2,
    COCOK: 3,
    SELESAI: 4,
  };

  return summaries.sort((a, b) => {
    const dCmp = String(b.tgl || '').localeCompare(String(a.tgl || ''));
    if (dCmp !== 0) return dCmp;
    const sCmp = statusOrder[a.status] - statusOrder[b.status];
    if (sCmp !== 0) return sCmp;
    return a.vehiclePlate.localeCompare(b.vehiclePlate);
  });
}

export function validateVehicleArrivalDraft(
  draft: VehicleArrivalDraftInput,
  masterRowsRaw: any[],
  existingRegisterRaw: any[],
  existingMasukRaw: any[]
): VehicleArrivalDraftValidation {
  const tgl = parseDate(draft.tgl) || String(draft.tgl || '').trim();
  const plate = normalizeVehiclePlate(draft.vehiclePlate);
  const driverName = String(draft.driverName || '').trim();
  const defaultSupplier = normalizeSupplierName(draft.supplier);
  const adminName = String(draft.adminName || '').trim().slice(0, 120);
  const ket = String(draft.ket || '').trim().slice(0, 500);

  if (!tgl) return { ok: false, error: 'Tanggal kedatangan mobil wajib diisi.' };
  if (!adminName) return { ok: false, error: 'Nama Admin penginput wajib diisi.' };
  if (!Array.isArray(draft.sjs) || draft.sjs.length === 0) {
    return { ok: false, error: 'Tambahkan minimal 1 Surat Jalan (SJ) pada kedatangan mobil ini.' };
  }

  const activeMaster = filterActiveRecords(masterRowsRaw);
  const masterBySku = new Map<string, any>();
  const masterByBarcode = new Map<string, any>();
  for (const m of activeMaster) {
    const s = normSku(m.sku);
    const b = normBarcode(m.barcode);
    if (s) masterBySku.set(s, m);
    if (b) masterByBarcode.set(b, m);
  }

  const activeExisting = filterActiveRecords(existingRegisterRaw);
  const existingArrivalIds = new Set(activeExisting.map((r) => String(r.arrivalId || r.receivingId || '').trim()).filter(Boolean));
  const rawRequestedId = String(draft.arrivalId || draft.receivingId || '').trim();
  const cleanRequestedId = rawRequestedId.startsWith('legacy|') ? '' : rawRequestedId;
  const isEditingExisting = Boolean(cleanRequestedId) && existingArrivalIds.has(cleanRequestedId);
  const arrivalId = cleanRequestedId || generateReceivingId(tgl, existingArrivalIds);
  const arrivalTime = String(draft.arrivalTime || '').trim() || (formatWibDateTime() + ' WIB');
  const existingById = new Map<string, any>(
    activeExisting
      .filter((r) => getArrivalGroupKey(r) === arrivalId && r.id)
      .map((r) => [String(r.id), r])
  );
  // Only lock SJs already marked Done / ForceCompleted inside THIS SAME arrival when editing
  const sameArrivalLockedSjs = new Set<string>();
  if (isEditingExisting) {
    const existingArrivals = buildVehicleArrivals(existingRegisterRaw, existingMasukRaw);
    const currentArr = existingArrivals.find((a) => a.arrivalKey === arrivalId);
    if (currentArr) {
      for (const sj of currentArr.sjs) {
        if (sj.hasAnyDone || sj.forceCompleted) sameArrivalLockedSjs.add(normalizeDocRef(sj.sjNumber));
      }
    }
  }

  const records: SuratJalanRecord[] = [];
  const seenSj = new Set<string>();
  const seenTriple = new Set<string>();
  let poCount = 0;
  let totalQty = 0;

  for (let si = 0; si < draft.sjs.length; si++) {
    const sjBlock = draft.sjs[si];
    const sjNumber = normalizeDocRef(sjBlock.sjNumber);
    const supplier = normalizeSupplierName(sjBlock.supplier || defaultSupplier);
    if (!sjNumber) {
      return { ok: false, error: `Nomor Surat Jalan (SJ #${si + 1}) wajib diisi.` };
    }
    if (seenSj.has(sjNumber)) {
      return { ok: false, error: `Nomor Surat Jalan "${sjNumber}" duplikat di dalam kedatangan mobil ini. Tambahkan PO lain di dalam blok SJ yang sama.` };
    }
    seenSj.add(sjNumber);

    // IMPORTANT: Never reject a reused plate or SJ number from a DIFFERENT arrival!
    // Only block editing an SJ that is already Done/Locked inside this same Receiving ID.
    if (isEditingExisting && sameArrivalLockedSjs.has(sjNumber)) {
      return {
        ok: false,
        error: `Surat Jalan "${sjNumber}" pada kedatangan ${arrivalId} sudah selesai/terkunci dan tidak dapat diubah.`,
      };
    }

    if (!Array.isArray(sjBlock.pos) || sjBlock.pos.length === 0) {
      return { ok: false, error: `Surat Jalan "${sjNumber}" harus memiliki minimal 1 nomor PO.` };
    }

    const seenPoInSj = new Set<string>();
    for (let pi = 0; pi < sjBlock.pos.length; pi++) {
      const poBlock = sjBlock.pos[pi];
      const poNumber = normalizeDocRef(poBlock.poNumber);
      if (!poNumber) {
        return { ok: false, error: `Nomor PO #${pi + 1} pada SJ "${sjNumber}" wajib diisi.` };
      }
      if (seenPoInSj.has(poNumber)) {
        return { ok: false, error: `Nomor PO "${poNumber}" duplikat di dalam SJ "${sjNumber}".` };
      }
      seenPoInSj.add(poNumber);
      poCount++;

      const headerRes = validateSuratJalanHeader({
        tgl,
        supplier,
        noDoc: sjNumber,
        po_delivery_number: poNumber,
        vehicle_plate_number: plate,
        driver_name: driverName,
      });
      if (headerRes.ok === false) {
        return { ok: false, error: `SJ ${sjNumber} / PO ${poNumber}: ${headerRes.error}` };
      }

      if (!Array.isArray(poBlock.items) || poBlock.items.length === 0) {
        return { ok: false, error: `PO "${poNumber}" pada SJ "${sjNumber}" harus memiliki minimal 1 baris SKU.` };
      }

      for (let ii = 0; ii < poBlock.items.length; ii++) {
        const it = poBlock.items[ii];
        const rawCode = String(it.sku || it.barcode || '').trim();
        const prod = masterBySku.get(normSku(rawCode)) || masterByBarcode.get(normBarcode(rawCode));
        if (!prod) {
          return {
            ok: false,
            error: `SKU/Barcode "${rawCode || '(kosong)'}" pada SJ ${sjNumber} / PO ${poNumber} tidak ditemukan di Master Barang.`,
          };
        }
        const sku = normSku(prod.sku);
        const qty = Number(it.qty);
        if (!Number.isSafeInteger(qty) || qty <= 0) {
          return {
            ok: false,
            error: `Qty dokumen untuk SKU ${sku} pada SJ ${sjNumber} / PO ${poNumber} harus bilangan bulat lebih dari 0.`,
          };
        }
        const tripleKey = JSON.stringify([sjNumber, poNumber, sku]);
        if (seenTriple.has(tripleKey)) {
          return {
            ok: false,
            error: `SKU ${sku} duplikat pada SJ ${sjNumber} / PO ${poNumber}. Gabungkan Qty pada satu baris.`,
          };
        }
        seenTriple.add(tripleKey);

        const prevRow = it.id ? existingById.get(String(it.id)) : undefined;
        const built = buildSuratJalanRecord(
          {
            arrivalId,
            receivingId: arrivalId,
            arrivalTime,
            sjNumber,
            poNumber,
            poTargetQty: Number(it.poTargetQty || 0) > 0 ? Number(it.poTargetQty) : undefined,
            tgl: headerRes.data.tgl,
            supplier: headerRes.data.supplier,
            noDoc: headerRes.data.noDoc,
            po_delivery_number: headerRes.data.po_delivery_number,
            vehicle_plate_number: headerRes.data.vehicle_plate_number,
            driver_name: headerRes.data.driver_name,
            qty,
          },
          { barcode: prod.barcode, sku: prod.sku, nama: prod.nama },
          prevRow
        );
        if (it.productNote !== undefined) {
          const note = it.productNote.trim().slice(0, 500);
          if (note) built.productNote = note;
          else delete built.productNote;
        }
        if (ket) built.ket = ket;
        else delete built.ket;
        if (!prevRow) built.created_by = adminName;
        built.updated_by = adminName;
        records.push(built);
        totalQty += qty;
      }
    }
  }

  return {
    ok: true,
    arrivalId,
    records,
    summary: {
      sjCount: draft.sjs.length,
      poCount,
      lineCount: records.length,
      totalQty,
    },
  };
}

/**
 * Inspect whether the vehicle plate or any SJ number in a draft has appeared in
 * previous arrivals. Never rejects or auto-merges: classifies each match as either
 * a safe separate/follow-up arrival or an exact duplicate candidate requiring review.
 */
export function inspectRepeatedSjMatches(
  draft: VehicleArrivalDraftInput,
  existingRegisterRaw: any[],
  existingMasukRaw: any[],
  masterRowsRaw?: any[]
): RepeatedArrivalInspection {
  const existingArrivals = buildVehicleArrivals(existingRegisterRaw, existingMasukRaw);
  const currentEditKey = String(draft.arrivalId || draft.receivingId || '').trim();
  const otherArrivals = existingArrivals.filter((a) => !currentEditKey || a.arrivalKey !== currentEditKey);
  const normPlateKey = plateCompareKey(draft.vehiclePlate);
  const draftTgl = parseDate(draft.tgl) || String(draft.tgl || '').trim();

  const plateArrivals = normPlateKey
    ? otherArrivals.filter((a) => plateCompareKey(a.vehiclePlate) === normPlateKey)
    : [];
  const lastPlate = plateArrivals[0] || null;

  const masterByCode = new Map<string, string>();
  if (Array.isArray(masterRowsRaw)) {
    for (const m of filterActiveRecords(masterRowsRaw)) {
      const s = normSku(m.sku);
      const b = normBarcode(m.barcode);
      if (s) masterByCode.set(s, s);
      if (b && s) masterByCode.set(b, s);
    }
  }

  const repeatedSjMatches: RepeatedSjCheckMatch[] = [];
  for (const sjDraft of draft.sjs || []) {
    const sjNo = normalizeDocRef(sjDraft.sjNumber);
    if (!sjNo) continue;

    // Build draft signature lines: (PO, SKU, Qty)
    const draftLineSigs = new Set<string>();
    for (const po of sjDraft.pos || []) {
      const poNo = normalizeDocRef(po.poNumber);
      for (const it of po.items || []) {
        const raw = String(it.sku || it.barcode || '').trim();
        const sku = masterByCode.get(normSku(raw)) || masterByCode.get(normBarcode(raw)) || normSku(raw);
        const qty = Number(it.qty || 0);
        if (sku && qty > 0) {
          draftLineSigs.add(`${poNo}|${sku}|${qty}`);
        }
      }
    }

    for (const arr of otherArrivals) {
      for (const prevSj of arr.sjs) {
        if (normalizeDocRef(prevSj.sjNumber) !== sjNo) continue;
        const prevPos = prevSj.pos.map((p) => p.poNumber).filter(Boolean);
        const prevLineSigs = new Set<string>();
        for (const p of prevSj.pos) {
          for (const ln of p.lines) {
            prevLineSigs.add(`${normalizeDocRef(p.poNumber)}|${normSku(ln.line.sku)}|${ln.expectedQty}`);
          }
        }
        const sameDate = Boolean(draftTgl && prevSj.tgl === draftTgl);
        const samePlate = Boolean(normPlateKey && plateCompareKey(arr.vehiclePlate) === normPlateKey);
        const exactLineOverlap =
          draftLineSigs.size > 0 &&
          [...draftLineSigs].some((sig) => prevLineSigs.has(sig));

        const isExactCandidate = exactLineOverlap && (sameDate || samePlate);
        repeatedSjMatches.push({
          sjNumber: sjNo,
          previousReceivingId: arr.receivingId,
          previousTgl: prevSj.tgl,
          previousPlate: arr.vehiclePlate,
          previousPoNumbers: prevPos,
          previousTotalQty: prevSj.totalExpectedQty,
          previousReceivedQty: prevSj.totalReceivedQty,
          previousStatusLabel: prevSj.sjDocStatusLabel,
          sameDate,
          samePlate,
          exactLineOverlap,
          classification: isExactCandidate ? 'EXACT_DUPLICATE_CANDIDATE' : 'DIFFERENT_DELIVERY',
          message: isExactCandidate
            ? `Peringatan: No. SJ ${sjNo} dengan rincian PO/SKU/Qty identik sudah ada pada kedatangan ${arr.receivingId} (${prevSj.tgl}, Plat ${arr.vehiclePlate}, status: ${prevSj.sjDocStatusLabel}). Periksa apakah ini duplikat atau pengiriman terpisah.`
            : `Info: No. SJ ${sjNo} pernah dipakai pada kedatangan berbeda (${arr.receivingId}, ${prevSj.tgl}, Plat ${arr.vehiclePlate}) dengan rincian berbeda — akan disimpan terpisah dengan Receiving ID baru.`,
        });
      }
    }
  }

  return {
    plateHistoryCount: plateArrivals.length,
    lastPlateArrival: lastPlate
      ? {
          receivingId: lastPlate.receivingId,
          tgl: lastPlate.tgl,
          driverName: lastPlate.driverName,
          supplier: lastPlate.suppliers[0] || '',
          statusLabel: lastPlate.statusLabel,
        }
      : null,
    repeatedSjMatches,
    hasExactDuplicateWarning: repeatedSjMatches.some((m) => m.classification === 'EXACT_DUPLICATE_CANDIDATE'),
  };
}

export function findMatchingArrivalLinesByScan(
  arrival: VehicleArrivalSummary,
  rawCode: string
): VehicleArrivalLineProgress[] {
  const codeBc = normBarcode(rawCode);
  const codeSku = normSku(rawCode);
  if (!codeBc && !codeSku) return [];

  const matches: VehicleArrivalLineProgress[] = [];
  for (const sj of arrival.sjs) {
    for (const po of sj.pos) {
      for (const ln of po.lines) {
        const lnBc = normBarcode(ln.line.barcode);
        const lnSku = normSku(ln.line.sku);
        if ((codeBc && lnBc && lnBc === codeBc) || (codeSku && lnSku && lnSku === codeSku)) {
          matches.push(ln);
        }
      }
    }
  }

  // Prioritize unlocked lines that still need receiving (remainingQty > 0)
  return matches.sort((a, b) => {
    const aLocked = a.allReceiptsDone && a.lineStatus === 'COCOK' ? 1 : 0;
    const bLocked = b.allReceiptsDone && b.lineStatus === 'COCOK' ? 1 : 0;
    if (aLocked !== bLocked) return aLocked - bLocked;
    const aNeeds = a.remainingQty > 0 ? 0 : 1;
    const bNeeds = b.remainingQty > 0 ? 0 : 1;
    if (aNeeds !== bNeeds) return aNeeds - bNeeds;
    return a.sjNumber.localeCompare(b.sjNumber) || a.poNumber.localeCompare(b.poNumber);
  });
}

export type UnregisteredReviewKind = 'NO_SJ_YET' | 'AMBIGUOUS_MATCH';

export interface UnregisteredPlateRecap {
  plateKey: string;
  vehiclePlate: string;
  tgl: string;
  totalLines: number;
  totalQty: number;
  pics: string[];
  suppliers: string[];
  locations: string[];
  existingReceivingId: string;
  rows: any[];
  reviewKind: UnregisteredReviewKind;
  reasonText: string;
  candidateArrivalIds: string[];
  candidateLabels: string[];
}

export function buildUnregisteredPlateRecaps(
  inboundRegisterRaw: any[],
  masukRaw: any[]
): UnregisteredPlateRecap[] {
  const activeRegister = filterActiveRecords(inboundRegisterRaw).map(normalizeSuratJalanRecord);
  const activeMasuk = filterActiveRecords(masukRaw);
  const resolveReceiptKey = receiptKeyFor(activeRegister);

  const builtArrivals = buildVehicleArrivals(inboundRegisterRaw, masukRaw);
  const matchedReceiptIds = new Set<string>();
  const openArrivalsByDatePlate = new Map<string, VehicleArrivalSummary[]>();
  const openArrivalsByDocKey = new Map<string, VehicleArrivalSummary[]>();

  for (const arr of builtArrivals) {
    for (const r of arr.unmatchedReceipts) {
      if (r?.id) matchedReceiptIds.add(String(r.id));
    }
    for (const sj of arr.sjs) {
      if (arr.status !== 'SELESAI' && sj.datedDocKey) {
        const list = openArrivalsByDocKey.get(sj.datedDocKey) || [];
        if (!list.some((x) => x.arrivalKey === arr.arrivalKey)) list.push(arr);
        openArrivalsByDocKey.set(sj.datedDocKey, list);
      }
      for (const po of sj.pos) {
        for (const ln of po.lines) {
          for (const rec of ln.receipts) {
            const rid = String(rec?._allocatedFromId || rec?.id || '');
            if (rid) matchedReceiptIds.add(rid);
          }
        }
      }
    }
    if (arr.vehiclePlate && arr.status !== 'SELESAI') {
      const key = `${arr.tgl}|${plateCompareKey(arr.vehiclePlate)}`;
      const list = openArrivalsByDatePlate.get(key) || [];
      list.push(arr);
      openArrivalsByDatePlate.set(key, list);
    }
  }

  const groups = new Map<string, UnregisteredPlateRecap>();
  for (const row of activeMasuk) {
    if (!row || isMasukAncanthoDone(row) || row.stockRemoval || !(Number(row.qty) > 0)) continue;
    if (/adjustment\s*dcc/i.test(String(row.ket || ''))) continue;
    if (String(row.reconciliationStatus || '').toLowerCase() === 'ignored') continue;
    if (row.id && matchedReceiptIds.has(String(row.id))) continue;
    if (row.inboundLineId) continue;
    if (row.arrivalId && builtArrivals.some((a) => a.arrivalKey === row.arrivalId)) continue;

    const plate = normalizeVehiclePlate(row?.vehicle_plate_number || row?.noPlat || '');
    const plateCmpKey = plateCompareKey(plate);
    const tgl = parseDate(row?.tgl) || String(row?.tgl || '').trim();
    const recDocKey = resolveReceiptKey(row);
    const skuKey = normSku(row?.sku || row?.barcode);

    const isExplicitlyUnlinked = String(row.reconciliationStatus || '').toLowerCase() === 'unlinked';
    let reviewKind: UnregisteredReviewKind = 'NO_SJ_YET';
    let reasonText = isExplicitlyUnlinked
      ? 'Tautan dilepas karena baris Surat Jalan dihapus — hubungkan ke SJ lain atau buat SJ baru.'
      : 'Belum ada dokumen Surat Jalan untuk plat & tanggal ini.';
    let candidateArrivals: VehicleArrivalSummary[] = [];

    if (isExplicitlyUnlinked) {
      // Always display explicitly unlinked receipts inside "Barang Masuk Tanpa SJ"
    } else if (recDocKey) {
      const docCands = openArrivalsByDocKey.get(recDocKey) || [];
      if (docCands.length > 1) {
        reviewKind = 'AMBIGUOUS_MATCH';
        candidateArrivals = docCands;
        reasonText =
          'Ditemukan ' +
          docCands.length +
          ' kedatangan aktif dengan nomor SJ yang sama — pilih kedatangan/SJ tujuan secara manual.';
      } else {
        // Already belongs to a known single SJ document or legacy doc not matched by plate
        continue;
      }
    } else {
      if (!plateCmpKey) continue;
      const plateCands = openArrivalsByDatePlate.get(`${tgl}|${plateCmpKey}`) || [];
      if (plateCands.length > 0) {
        const skuMatchedArrs: VehicleArrivalSummary[] = [];
        const skuMatchedSjNames: string[] = [];
        for (const cand of plateCands) {
          const matchingSjs = cand.sjs.filter(
            (sj) =>
              !sj.allDone &&
              sj.pos.some((po) => po.lines.some((ln) => normSku(ln.line.sku || ln.line.barcode) === skuKey))
          );
          if (matchingSjs.length > 0) {
            skuMatchedArrs.push(cand);
            for (const s of matchingSjs) skuMatchedSjNames.push(s.sjNumber);
          }
        }
        if (skuMatchedArrs.length > 1) {
          reviewKind = 'AMBIGUOUS_MATCH';
          candidateArrivals = skuMatchedArrs;
          reasonText =
            'Ada ' +
            skuMatchedArrs.length +
            ' kedatangan aktif dengan plat ' +
            plate +
            ' pada tanggal ini yang memuat SKU ' +
            skuKey +
            ' — sistem tidak menebak, pilih SJ tujuan secara manual.';
        } else if (skuMatchedArrs.length === 1 && skuMatchedSjNames.length > 1) {
          reviewKind = 'AMBIGUOUS_MATCH';
          candidateArrivals = skuMatchedArrs;
          reasonText =
            'SKU ini muncul di ' +
            skuMatchedSjNames.length +
            ' nomor SJ berbeda (' +
            skuMatchedSjNames.join(', ') +
            ') pada kedatangan ' +
            skuMatchedArrs[0].receivingId +
            ' — pilih SJ tujuan secara manual.';
        } else if (skuMatchedArrs.length === 0 && plateCands.length > 1) {
          reviewKind = 'AMBIGUOUS_MATCH';
          candidateArrivals = plateCands;
          reasonText =
            'Ada ' +
            plateCands.length +
            ' kedatangan aktif dengan plat ' +
            plate +
            ' pada tanggal ini, namun SKU ' +
            skuKey +
            ' belum tercantum pada SJ — periksa atau hubungkan manual.';
        } else {
          continue;
        }
      }
    }

    const displayPlate = plate || (recDocKey ? 'DOC:' + String(row.noDoc || row.sjNumber || '-') : 'TANPA PLAT');
    const plateKey = `${reviewKind}|${tgl}|${displayPlate}`;
    const candidateArrivalIds = candidateArrivals.map((a) => a.arrivalKey);
    const candidateLabels = candidateArrivals.map(
      (a) => a.receivingId + ' (' + a.sjs.map((s) => s.sjNumber).join(', ') + ')'
    );
    const grp = groups.get(plateKey) || {
      plateKey,
      vehiclePlate: displayPlate,
      tgl,
      totalLines: 0,
      totalQty: 0,
      pics: [],
      suppliers: [],
      locations: [],
      existingReceivingId: '',
      rows: [],
      reviewKind,
      reasonText,
      candidateArrivalIds,
      candidateLabels,
    };
    grp.rows.push(row);
    grp.totalLines += 1;
    grp.totalQty += Number(row.qty || 0);
    const pic = String(row.by || row.created_by || '').trim();
    if (pic && !grp.pics.includes(pic)) grp.pics.push(pic);
    const sup = normalizeSupplierName(row.supplier);
    if (sup && !grp.suppliers.includes(sup)) grp.suppliers.push(sup);
    const lok = String(row.lok || '').trim();
    if (lok && !grp.locations.includes(lok)) grp.locations.push(lok);
    const rowRcv = String(row.receivingId || row.arrivalId || '').trim();
    if (rowRcv && !grp.existingReceivingId && !builtArrivals.some((a) => a.arrivalKey === rowRcv)) {
      grp.existingReceivingId = rowRcv;
    }
    groups.set(plateKey, grp);
  }

  return [...groups.values()].sort((a, b) => {
    if (a.reviewKind !== b.reviewKind) return a.reviewKind === 'AMBIGUOUS_MATCH' ? -1 : 1;
    return b.tgl.localeCompare(a.tgl) || a.vehiclePlate.localeCompare(b.vehiclePlate);
  });
}

export interface BuildArrivalReceiptInput {
  lineProgress: VehicleArrivalLineProgress;
  arrival: VehicleArrivalSummary;
  qtyAktual: number;
  tgl: string;
  exp: string;
  lok: string;
  ket?: string;
  stockkeeperName: string;
}

export function buildArrivalReceivingEntry(input: BuildArrivalReceiptInput): Record<string, any> {
  const ln = input.lineProgress.line;
  const qty = Number(input.qtyAktual);
  const exp = parseExpDate(input.exp);
  const lok = normLoc(input.lok);
  const skName = String(input.stockkeeperName || '').trim();
  const sjNumber = input.lineProgress.sjNumber || getLineSjNumber(ln);
  const poNumber = input.lineProgress.poNumber || getLinePoNumber(ln) || sjNumber;
  const plate = normalizeVehiclePlate(ln.vehicle_plate_number || ln.noPlat || input.arrival.vehiclePlate);
  const driver = String(ln.driver_name || ln.driver || input.arrival.driverName || '').trim();
  const supplier = normalizeSupplierName(ln.supplier || input.arrival.suppliers[0] || '');

  return stampCreateMetadata(
    {
      id: uid(),
      arrivalId: ln.arrivalId || input.arrival.arrivalId || '',
      inboundLineId: ln.id,
      sjNumber,
      poNumber,
      noDoc: sjNumber,
      po_delivery_number: poNumber,
      vehicle_plate_number: plate,
      noPlat: plate,
      driver_name: driver,
      driver,
      supplier,
      tgl: parseDate(input.tgl) || String(input.tgl || '').trim(),
      barcode: normBarcode(ln.barcode || ln.sku),
      sku: normSku(ln.sku),
      nama: String(ln.nama || '').trim(),
      lok,
      qty,
      inboundQty: null,
      batch: '',
      exp,
      ket: String(input.ket || '').trim().slice(0, 500),
      by: skName,
      n: 1,
      ancanthoDone: false,
      ancanthoBy: '',
      ancanthoKet: '',
      ancanthoAt: '',
    },
    { actor: skName }
  );
}

export function buildIgnoredReceiptsList(masukRaw: any[]): any[] {
  return filterActiveRecords(masukRaw)
    .filter(
      (r) =>
        r &&
        !isMasukAncanthoDone(r) &&
        !r.stockRemoval &&
        String(r.reconciliationStatus || '').toLowerCase() === 'ignored'
    )
    .sort((a, b) => String(b.tgl || '').localeCompare(String(a.tgl || '')));
}

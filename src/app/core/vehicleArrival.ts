import {
  filterActiveRecords,
  formatWibDateTime,
  recordAuditEvent,
  stampCreateMetadata,
  stampUpdateMetadata,
} from './auditTimestamp.ts';
import { isMasukAncanthoDone } from './cycleCountEngine.ts';
import { datedKey, receiptKeyFor } from './documentDates.ts';
import {
  buildSuratJalanRecord,
  normalizeSupplierName,
  normalizeSuratJalanRecord,
  normalizeVehiclePlate,
  validateSuratJalanHeader,
  type SuratJalanRecord,
} from './suratJalan.ts';
import { normBarcode, normLoc, normSku, parseDate, parseExpDate, uid } from '../utils/format.ts';

export type ArrivalLineStatus = 'BELUM' | 'PARSIAL' | 'COCOK' | 'LEBIH';
export type ArrivalStatus = 'MENUNGGU' | 'PROSES' | 'COCOK' | 'SELISIH' | 'SELESAI';
export type SjDocumentStatus =
  | 'SELESAI'
  | 'SELESAI_ADMINISTRATIF'
  | 'COCOK_SIAP_SUBMIT'
  | 'PARSIAL'
  | 'MENUNGGU'
  | 'PERLU_PEMERIKSAAN';
export type PoMatchStatus = 'BELUM' | 'PARSIAL' | 'COCOK' | 'SELISIH';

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
  receivingStatusLabel: string;
  stockStatusLabel: string;
  forceCompleted: boolean;
  forceCompletedType?: 'ALREADY_RECEIVED' | 'WITHOUT_RECEIPT' | 'PARTIAL_RECEIPT';
  forceCompletedStatusLabel?: string;
  forceCompletedAt?: string;
  forceCompletedBy?: string;
  forceCompletedReason?: string;
  forceCompletedSnapshot?: Record<string, unknown>;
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
  sjStatusCounts: ArrivalSjStatusCounts;
  hasForceCompleted: boolean;
  canEdit: boolean;
  canSubmitAllDone: boolean;
  readySjDocKeys: string[];
  unlinkedSamePlateCount: number;
  unlinkedSamePlateQty: number;
  sjs: VehicleArrivalSjGroup[];
  unmatchedReceipts: any[];
}

export interface ArrivalDraftItemInput {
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
      return { label: 'Menunggu Penerimaan', badgeCls: 'badge-muted' };
    case 'PROSES':
      return { label: 'Sedang Diterima', badgeCls: 'badge-info' };
    case 'COCOK':
      return { label: 'Cocok · Siap Done', badgeCls: 'badge-ok' };
    case 'SELISIH':
      return { label: 'Ada Selisih', badgeCls: 'badge-warn' };
    case 'SELESAI':
      return { label: 'Selesai (Done)', badgeCls: 'badge-ok' };
  }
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
  const arrivalMetaByKey = new Map<string, { tgl: string; plate: string }>();
  const arrivalKeysByPlate = new Map<string, string[]>();

  for (const line of activeRegister) {
    const sjNumber = getLineSjNumber(line);
    const poNumber = getLinePoNumber(line) || sjNumber;
    const skuKey = normSku(line.sku || line.barcode);
    if (!sjNumber || !skuKey || !(Number(line.qty) > 0)) continue;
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
      const normTgl = parseDate(line.tgl) || String(line.tgl || '').trim();
      arrivalMetaByKey.set(arrivalKey, { tgl: normTgl, plate: normPlate });
      if (normPlate) {
        const pk = arrivalKeysByPlate.get(normPlate) || [];
        pk.push(arrivalKey);
        arrivalKeysByPlate.set(normPlate, pk);
      }
    }

    if (docKey) {
      if (!arrivalKeyByDocKey.has(docKey)) arrivalKeyByDocKey.set(docKey, new Set());
      arrivalKeyByDocKey.get(docKey)!.add(arrivalKey);
    }
  }

  const unmatchedByArrival = new Map<string, any[]>();
  const matchedReceiptIds = new Set<string>();
  const deferredReceipts: any[] = [];
  const plateFallbackReceipts: any[] = [];

  // Pass 1: exact inboundLineId linkage (eliminates ambiguity across multi-PO / multi-SJ / cross-date)
  for (const r of activeMasuk) {
    const lid = String(r?.inboundLineId || '').trim();
    if (lid && lineById.has(lid)) {
      const target = lineById.get(lid)!;
      target.receipts.push(r);
      target.receivedQty += Number(r.qty || 0);
      if (r.id) matchedReceiptIds.add(String(r.id));
    } else {
      deferredReceipts.push(r);
    }
  }

  // Pass 2: fallback match by datedKey(noDoc) + SKU (strictly respects Receiving ID / arrivalId when present;
  // NEVER guesses blindly between two distinct arrivals that share the same SJ & date!)
  for (const r of deferredReceipts) {
    const skuKey = normSku(r?.sku || r?.barcode);
    if (!skuKey) continue;
    const recDocKey = resolveReceiptKey(r);
    const dsKey = recDocKey ? JSON.stringify([recDocKey, skuKey]) : '';
    const candidates = dsKey ? linesByDocSku.get(dsKey) : undefined;
    if (candidates && candidates.length > 0) {
      const rArrival = String(r?.arrivalId || r?.receivingId || '').trim();
      const rPo = normalizeDocRef(r?.poNumber || (r?.po_delivery_number && r?.po_delivery_number !== r?.noDoc ? r?.po_delivery_number : ''));
      const rPlate = normalizeVehiclePlate(r?.vehicle_plate_number || r?.noPlat || '');
      let pool = candidates;
      if (rArrival) {
        const byArr = pool.filter((c) => c.arrivalKey === rArrival);
        if (byArr.length) {
          pool = byArr;
        } else {
          // Receipt explicitly belongs to a different Receiving ID — never bleed into another arrival!
          const list = unmatchedByArrival.get(rArrival) || [];
          list.push(r);
          unmatchedByArrival.set(rArrival, list);
          continue;
        }
      }
      if (rPo) {
        const byPo = pool.filter((c) => c.poNumber === rPo);
        if (byPo.length) pool = byPo;
      }
      // If multiple distinct arrivals still share this (SJ, date, SKU), narrow by plate; never mix across arrivals!
      const distinctArrivalsInPool = new Set(pool.map((c) => c.arrivalKey));
      if (distinctArrivalsInPool.size > 1 && rPlate) {
        const byPlate = pool.filter((c) => arrivalMetaByKey.get(c.arrivalKey)?.plate === rPlate);
        if (byPlate.length) pool = byPlate;
      }
      const remainingArrivals = new Set(pool.map((c) => c.arrivalKey));
      if (remainingArrivals.size > 1) {
        // Ambiguous across multiple arrivals on the same day without Receiving ID — do NOT silently mix quantities!
        continue;
      }
      const qtyNum = Number(r.qty || 0);
      const chosen = pool.find((c) => c.receivedQty < Number(c.line.qty || 0)) || pool[pool.length - 1];
      chosen.receipts.push(r);
      chosen.receivedQty += qtyNum;
      if (r.id) matchedReceiptIds.add(String(r.id));
      continue;
    }

    // Check if receipt references a known arrival or SJ document even though SKU wasn't listed on SJ
    const rArrival = String(r?.arrivalId || r?.receivingId || '').trim();
    if (rArrival && linesByArrival.has(rArrival)) {
      const list = unmatchedByArrival.get(rArrival) || [];
      list.push(r);
      unmatchedByArrival.set(rArrival, list);
      if (r.id) matchedReceiptIds.add(String(r.id));
    } else if (recDocKey && arrivalKeyByDocKey.has(recDocKey)) {
      const arrKeys = [...arrivalKeyByDocKey.get(recDocKey)!];
      if (arrKeys.length === 1) {
        const list = unmatchedByArrival.get(arrKeys[0]) || [];
        list.push(r);
        unmatchedByArrival.set(arrKeys[0], list);
        if (r.id) matchedReceiptIds.add(String(r.id));
      }
    } else if (!recDocKey) {
      plateFallbackReceipts.push(r);
    }
  }

  // Helper: identify arrivals already administratively closed or fully received & done before Pass 3
  const isArrivalAlreadyClosed = (arrKey: string): boolean => {
    const arrEntries = linesByArrival.get(arrKey) || [];
    if (!arrEntries.length) return false;
    return arrEntries.every((e) => {
      if (e.line.forceCompleted === true) return true;
      return e.receipts.length > 0 && e.receivedQty === Number(e.line.qty || 0) && e.receipts.every(isMasukAncanthoDone);
    });
  };

  // Pass 3: plate-based matching for Stockkeeper manual Barang Masuk (with Nomor Plat, without No. Dokumen).
  // STRICT ISOLATION RULES (prevents cross-arrival quantity mixing when same truck returns!):
  //  - If receipt has arrivalId, match ONLY inside that exact arrivalId.
  //  - Otherwise, NEVER match across different dates and NEVER match into an already-closed arrival.
  //  - ONLY auto-match when there is EXACTLY ONE open arrival for that exact plate on that exact date!
  for (const r of plateFallbackReceipts) {
    const rArrival = String(r?.arrivalId || r?.receivingId || '').trim();
    const rPlate = normalizeVehiclePlate(r?.vehicle_plate_number || r?.noPlat || '');
    const skuKey = normSku(r?.sku || r?.barcode);
    if (!skuKey) continue;

    let matchedArrKey = '';
    if (rArrival && linesByArrival.has(rArrival)) {
      matchedArrKey = rArrival;
    } else if (rPlate) {
      const candidateArrKeys = arrivalKeysByPlate.get(rPlate) || [];
      const rTgl = parseDate(r?.tgl) || String(r?.tgl || '').trim();
      const sameDateOpenKeys = candidateArrKeys.filter(
        (k) => arrivalMetaByKey.get(k)?.tgl === rTgl && !isArrivalAlreadyClosed(k)
      );
      if (sameDateOpenKeys.length === 1) {
        matchedArrKey = sameDateOpenKeys[0];
      }
    }
    if (!matchedArrKey) continue;

    const arrEntries = linesByArrival.get(matchedArrKey) || [];
    const skuLines = arrEntries.filter((e) => e.skuKey === skuKey);
    if (!skuLines.length) {
      const list = unmatchedByArrival.get(matchedArrKey) || [];
      list.push(r);
      unmatchedByArrival.set(matchedArrKey, list);
      if (r.id) matchedReceiptIds.add(String(r.id));
      continue;
    }

    // Allocate across matching lines in order within this single arrival without double-counting
    let remaining = Number(r.qty || 0);
    for (let i = 0; i < skuLines.length && remaining > 0; i++) {
      const ln = skuLines[i];
      const cap = Math.max(0, Number(ln.line.qty || 0) - ln.receivedQty);
      const isLast = i === skuLines.length - 1;
      const alloc = isLast ? remaining : Math.min(remaining, cap);
      if (alloc > 0) {
        ln.receipts.push(alloc === Number(r.qty || 0) ? r : { ...r, qty: alloc, _allocatedFromId: r.id });
        ln.receivedQty += alloc;
        remaining -= alloc;
      }
    }
    if (r.id) matchedReceiptIds.add(String(r.id));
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
      const unmatchedForSj = (unmatchedByArrival.get(arrivalKey) || []).filter(
        (r) => resolveReceiptKey(r) === sjDocKey
      );
      const supplierConflict = sjSuppliers.size > 1;
      const sjForceCompleted = sjEntries.length > 0 && sjEntries.every((e) => e.line.forceCompleted === true);
      const forceMetaLine = sjForceCompleted ? sjEntries[0].line : undefined;
      const matched = sjAllLinesMatched && unmatchedForSj.length === 0 && !supplierConflict;
      const effectiveAllDone = sjForceCompleted || (sjAllDone && unmatchedForSj.length === 0 && !supplierConflict);
      const effectiveHasAnyDone = sjForceCompleted || sjHasAnyDone;
      const canSubmitDone = !sjForceCompleted && matched && sjHasAnyPendingReceipt;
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
        sjDocStatusLabel = 'Selesai';
        sjDocStatusBadgeCls = 'badge-ok';
        sjStatusCounts.selesai++;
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
        receivingStatusLabel,
        stockStatusLabel,
        forceCompleted: sjForceCompleted,
        ...(forceMetaLine?.forceCompletedType ? { forceCompletedType: forceMetaLine.forceCompletedType } : {}),
        ...(forceMetaLine?.forceCompletedStatusLabel ? { forceCompletedStatusLabel: forceMetaLine.forceCompletedStatusLabel } : {}),
        ...(forceMetaLine?.forceCompletedAt ? { forceCompletedAt: forceMetaLine.forceCompletedAt } : {}),
        ...(forceMetaLine?.forceCompletedBy ? { forceCompletedBy: forceMetaLine.forceCompletedBy } : {}),
        ...(forceMetaLine?.forceCompletedReason ? { forceCompletedReason: forceMetaLine.forceCompletedReason } : {}),
        ...(forceMetaLine?.forceCompletedSnapshot ? { forceCompletedSnapshot: forceMetaLine.forceCompletedSnapshot } : {}),
        pos,
      });
    }

    const unmatchedReceipts = unmatchedByArrival.get(arrivalKey) || [];
    const hasOverReceipt = sjs.some((sj) =>
      sj.pos.some((po) => po.lines.some((ln) => ln.lineStatus === 'LEBIH'))
    );
    const hasForceCompleted = sjs.some((sj) => sj.forceCompleted);
    const allSjsForceCompleted = sjs.length > 0 && sjs.every((sj) => sj.forceCompleted);
    const allSjsDone =
      sjs.length > 0 &&
      sjs.every((sj) => sj.allDone) &&
      (unmatchedReceipts.length === 0 || allSjsForceCompleted);
    const allSjsMatched = sjs.length > 0 && sjs.every((sj) => sj.matched) && unmatchedReceipts.length === 0;

    let status: ArrivalStatus;
    if (allSjsDone) {
      status = 'SELESAI';
    } else if (allSjsMatched) {
      status = 'COCOK';
    } else if (totalReceivedQty === 0 && unmatchedReceipts.length === 0 && sjStatusCounts.selesai === 0) {
      status = 'MENUNGGU';
    } else if (hasOverReceipt || unmatchedReceipts.length > 0 || sjStatusCounts.perluPemeriksaan > 0) {
      status = 'SELISIH';
    } else {
      status = 'PROSES';
    }

    const meta = getArrivalStatusMeta(status);
    const effectiveStatusLabel =
      status === 'SELESAI' && hasForceCompleted ? 'Selesai Administratif' : meta.label;
    const progressPct =
      totalExpectedQty > 0 ? Math.min(100, Math.round((totalReceivedQty / totalExpectedQty) * 100)) : 0;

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
      statusBadgeCls: meta.badgeCls,
      sjStatusCounts,
      hasForceCompleted,
      canEdit: !sjs.every((sj) => sj.hasAnyDone),
      canSubmitAllDone: readySjDocKeys.length > 0,
      readySjDocKeys,
      unlinkedSamePlateCount: 0,
      unlinkedSamePlateQty: 0,
      sjs,
      unmatchedReceipts,
    });
  }

  // Count pending unlinked Barang Masuk per vehicle plate (e.g., cross-date SJ vs receiving or 2 trips same day)
  const unlinkedStatsByPlate = new Map<string, { count: number; qty: number }>();
  for (const r of activeMasuk) {
    if (isMasukAncanthoDone(r)) continue;
    if (r.id && matchedReceiptIds.has(String(r.id))) continue;
    if (r.inboundLineId && lineById.has(String(r.inboundLineId))) continue;
    const p = normalizeVehiclePlate(r.vehicle_plate_number || r.noPlat || '');
    if (!p) continue;
    const cur = unlinkedStatsByPlate.get(p) || { count: 0, qty: 0 };
    cur.count += 1;
    cur.qty += Number(r.qty || 0);
    unlinkedStatsByPlate.set(p, cur);
  }
  for (const arr of summaries) {
    if (arr.status === 'SELESAI' || !arr.vehiclePlate) continue;
    const st = unlinkedStatsByPlate.get(arr.vehiclePlate);
    if (st) {
      arr.unlinkedSamePlateCount = st.count;
      arr.unlinkedSamePlateQty = st.qty;
    }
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
  const isEditingExisting = Boolean(String(draft.arrivalId || draft.receivingId || '').trim()) && existingArrivalIds.has(String(draft.arrivalId || draft.receivingId || '').trim());
  const arrivalId =
    String(draft.arrivalId || draft.receivingId || '').trim() ||
    generateReceivingId(tgl, existingArrivalIds);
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
  const normPlateVal = normalizeVehiclePlate(draft.vehiclePlate);
  const draftTgl = parseDate(draft.tgl) || String(draft.tgl || '').trim();

  const plateArrivals = normPlateVal ? otherArrivals.filter((a) => a.vehiclePlate === normPlateVal) : [];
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
        const samePlate = Boolean(normPlateVal && arr.vehiclePlate === normPlateVal);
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

export interface UnregisteredPlateRecap {
  plateKey: string;
  vehiclePlate: string;
  tgl: string;
  totalLines: number;
  totalQty: number;
  pics: string[];
  rows: any[];
}

export function buildUnregisteredPlateRecaps(
  inboundRegisterRaw: any[],
  masukRaw: any[]
): UnregisteredPlateRecap[] {
  const activeRegister = filterActiveRecords(inboundRegisterRaw).map(normalizeSuratJalanRecord);
  const activeMasuk = filterActiveRecords(masukRaw);
  const resolveReceiptKey = receiptKeyFor(activeRegister);

  const openArrivalsByDatePlate = new Map<string, Set<string>>();
  const registeredDocKeys = new Set<string>();
  const builtArrivals = buildVehicleArrivals(inboundRegisterRaw, masukRaw);
  for (const arr of builtArrivals) {
    if (arr.vehiclePlate && arr.status !== 'SELESAI') {
      const key = `${arr.tgl}|${arr.vehiclePlate}`;
      if (!openArrivalsByDatePlate.has(key)) openArrivalsByDatePlate.set(key, new Set());
      openArrivalsByDatePlate.get(key)!.add(arr.arrivalKey);
    }
    for (const sj of arr.sjs) {
      if (sj.datedDocKey) registeredDocKeys.add(sj.datedDocKey);
    }
  }

  const groups = new Map<string, UnregisteredPlateRecap>();
  for (const row of activeMasuk) {
    if (isMasukAncanthoDone(row)) continue;
    const plate = normalizeVehiclePlate(row?.vehicle_plate_number || row?.noPlat || '');
    if (!plate) continue;
    const tgl = parseDate(row?.tgl) || String(row?.tgl || '').trim();
    const recDocKey = resolveReceiptKey(row);
    // Skip rows already matched to an existing Surat Jalan line/document or uniquely matched to 1 open arrival on the exact same date
    if (row.inboundLineId) continue;
    if (row.arrivalId && builtArrivals.some((a) => a.arrivalKey === row.arrivalId)) continue;
    if (recDocKey && registeredDocKeys.has(recDocKey)) continue;
    if (!recDocKey && (openArrivalsByDatePlate.get(`${tgl}|${plate}`)?.size || 0) === 1) {
      continue;
    }

    const plateKey = `${tgl}|${plate}`;
    const grp = groups.get(plateKey) || {
      plateKey,
      vehiclePlate: plate,
      tgl,
      totalLines: 0,
      totalQty: 0,
      pics: [],
      rows: [],
    };
    grp.rows.push(row);
    grp.totalLines += 1;
    grp.totalQty += Number(row.qty || 0);
    const pic = String(row.by || row.created_by || '').trim();
    if (pic && !grp.pics.includes(pic)) grp.pics.push(pic);
    groups.set(plateKey, grp);
  }

  return [...groups.values()].sort(
    (a, b) => b.tgl.localeCompare(a.tgl) || a.vehiclePlate.localeCompare(b.vehiclePlate)
  );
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

// =========================================================================
// EXPLICIT RECONCILIATION ENGINE: LINK / SMART-SPLIT / UNLINK / PREFILL
// Zero stock mutation invariant: sum(qty) per (lok, sku, barcode) NEVER changes!
// =========================================================================

export type UnlinkedCandidateTier =
  | 'SAME_PLATE_NEEDED_SKU'
  | 'SAME_PLATE_OTHER_SKU'
  | 'NEEDED_SKU_OTHER_PLATE'
  | 'OTHER';

export interface CandidateMatchingLineOption {
  lineId: string;
  sjNumber: string;
  poNumber: string;
  sku: string;
  nama: string;
  expectedQty: number;
  receivedQty: number;
  remainingQty: number;
}

export interface UnlinkedMasukCandidate {
  receipt: Record<string, any>;
  receiptId: string;
  tgl: string;
  vehiclePlate: string;
  sku: string;
  barcode: string;
  nama: string;
  qty: number;
  lok: string;
  exp: string;
  by: string;
  ket: string;
  samePlate: boolean;
  dateDiffDays: number | null;
  tier: UnlinkedCandidateTier;
  tierLabel: string;
  matchingLines: CandidateMatchingLineOption[];
  recommendedLineId: string;
  recommendedQty: number;
}

function isoDateDiffDays(a: string, b: string): number | null {
  const pa = parseDate(a);
  const pb = parseDate(b);
  if (!pa || !pb) return null;
  const da = Date.parse(pa + 'T00:00:00Z');
  const db = Date.parse(pb + 'T00:00:00Z');
  if (!Number.isFinite(da) || !Number.isFinite(db)) return null;
  return Math.round(Math.abs(da - db) / 86400000);
}

/**
 * Find all pending (not Done) Barang Masuk rows that are NOT explicitly bound to any active SJ line
 * (including cross-date Stockkeeper receipts, ambiguous multi-trip same-day receipts, or typo-plate receipts)
 * ranked by relevance to the target vehicle arrival.
 */
export function findUnlinkedMasukCandidates(
  arrival: VehicleArrivalSummary,
  inboundRegisterRaw: any[],
  masukRaw: any[]
): UnlinkedMasukCandidate[] {
  const activeReg = filterActiveRecords(inboundRegisterRaw).map(normalizeSuratJalanRecord);
  const activeMasuk = filterActiveRecords(masukRaw);
  const activeRegIds = new Set(activeReg.map((r) => String(r.id || '')).filter(Boolean));
  const resolve = receiptKeyFor(activeReg);
  const activeRegDocKeys = new Set(activeReg.map((r) => datedKey(r)).filter(Boolean));

  // Collect all editable (non-Done, non-ForceCompleted) lines in this arrival
  const openLines: CandidateMatchingLineOption[] = [];
  for (const sj of arrival.sjs) {
    if (sj.allDone || sj.forceCompleted) continue;
    for (const po of sj.pos) {
      for (const ln of po.lines) {
        if (ln.allReceiptsDone && ln.lineStatus === 'COCOK') continue;
        openLines.push({
          lineId: ln.lineId,
          sjNumber: sj.sjNumber,
          poNumber: po.poNumber,
          sku: normSku(ln.line.sku),
          nama: String(ln.line.nama || ln.line.sku || ''),
          expectedQty: ln.expectedQty,
          receivedQty: ln.receivedQty,
          remainingQty: ln.remainingQty,
        });
      }
    }
  }

  const linesBySku = new Map<string, CandidateMatchingLineOption[]>();
  for (const ln of openLines) {
    const list = linesBySku.get(ln.sku) || [];
    list.push(ln);
    linesBySku.set(ln.sku, list);
  }

  const arrivalPlate = normalizeVehiclePlate(arrival.vehiclePlate);
  const candidates: UnlinkedMasukCandidate[] = [];

  for (const row of activeMasuk) {
    if (isMasukAncanthoDone(row)) continue;
    const rid = String(row.id || '').trim();
    if (!rid) continue;
    // Skip rows already explicitly bound to an active Surat Jalan line or active SJ document number
    const existingLineId = String(row.inboundLineId || '').trim();
    if (existingLineId && activeRegIds.has(existingLineId)) continue;
    const recDocKey = resolve(row);
    if (recDocKey && activeRegDocKeys.has(recDocKey)) continue;

    const sku = normSku(row.sku || row.barcode);
    const qty = Number(row.qty || 0);
    if (!sku || qty <= 0) continue;

    const plate = normalizeVehiclePlate(row.vehicle_plate_number || row.noPlat || '');
    const samePlate = Boolean(arrivalPlate && plate && plate === arrivalPlate);
    const skuLines = (linesBySku.get(sku) || []).slice().sort((a, b) => {
      const aNeeds = a.remainingQty > 0 ? 0 : 1;
      const bNeeds = b.remainingQty > 0 ? 0 : 1;
      if (aNeeds !== bNeeds) return aNeeds - bNeeds;
      return a.sjNumber.localeCompare(b.sjNumber) || a.poNumber.localeCompare(b.poNumber);
    });
    const hasNeededSku = skuLines.some((l) => l.remainingQty > 0);
    const hasAnySku = skuLines.length > 0;

    let tier: UnlinkedCandidateTier;
    let tierLabel: string;
    if (samePlate && hasNeededSku) {
      tier = 'SAME_PLATE_NEEDED_SKU';
      tierLabel = 'Plat & SKU Cocok';
    } else if (samePlate) {
      tier = 'SAME_PLATE_OTHER_SKU';
      tierLabel = hasAnySku ? 'Plat Sama (SKU Penuh)' : 'Plat Sama';
    } else if (hasNeededSku) {
      tier = 'NEEDED_SKU_OTHER_PLATE';
      tierLabel = 'SKU Cocok (Plat Beda)';
    } else {
      tier = 'OTHER';
      tierLabel = 'Belum Tertaut';
    }

    const firstOpt = skuLines[0];
    const recQty = firstOpt
      ? firstOpt.remainingQty > 0
        ? Math.min(qty, firstOpt.remainingQty)
        : qty
      : qty;

    candidates.push({
      receipt: row,
      receiptId: rid,
      tgl: parseDate(row.tgl) || String(row.tgl || '').trim(),
      vehiclePlate: plate,
      sku,
      barcode: normBarcode(row.barcode || ''),
      nama: String(row.nama || sku),
      qty,
      lok: String(row.lok || ''),
      exp: String(row.exp || ''),
      by: String(row.by || row.created_by || ''),
      ket: String(row.ket || ''),
      samePlate,
      dateDiffDays: isoDateDiffDays(arrival.tgl, String(row.tgl || '')),
      tier,
      tierLabel,
      matchingLines: skuLines,
      recommendedLineId: firstOpt ? firstOpt.lineId : '',
      recommendedQty: recQty,
    });
  }

  const tierRank: Record<UnlinkedCandidateTier, number> = {
    SAME_PLATE_NEEDED_SKU: 0,
    SAME_PLATE_OTHER_SKU: 1,
    NEEDED_SKU_OTHER_PLATE: 2,
    OTHER: 3,
  };

  return candidates.sort((a, b) => {
    const tr = tierRank[a.tier] - tierRank[b.tier];
    if (tr !== 0) return tr;
    const da = a.dateDiffDays ?? 9999;
    const db = b.dateDiffDays ?? 9999;
    if (da !== db) return da - db;
    return b.tgl.localeCompare(a.tgl) || a.sku.localeCompare(b.sku);
  });
}

export interface LinkMasukAllocationInput {
  receiptId: string;
  targetLineId: string;
  allocateQty: number;
}

export interface LinkMasukAllocationResult {
  ok: true;
  linkedCount: number;
  splitCount: number;
  totalAllocatedQty: number;
  touchedReceiptIds: string[];
}

export type ApplyLinkMasukResult =
  | LinkMasukAllocationResult
  | { ok: false; error: string };

/**
 * Build an automatic non-overallocating link plan for all unlinked receipts of the same vehicle plate
 * (supports smart splitting across multiple SJs / POs inside the same arrival!).
 */
export function autoBuildAllocationsForArrival(
  arrival: VehicleArrivalSummary,
  inboundRegisterRaw: any[],
  masukRaw: any[],
  options?: { includeOtherPlates?: boolean }
): LinkMasukAllocationInput[] {
  const candidates = findUnlinkedMasukCandidates(arrival, inboundRegisterRaw, masukRaw).filter((c) =>
    options?.includeOtherPlates ? c.matchingLines.length > 0 : c.samePlate && c.matchingLines.length > 0
  );

  // Track mutable remaining capacity per lineId
  const remainingByLine = new Map<string, number>();
  const lineOrderBySku = new Map<string, string[]>();
  for (const sj of arrival.sjs) {
    if (sj.allDone || sj.forceCompleted) continue;
    for (const po of sj.pos) {
      for (const ln of po.lines) {
        if (ln.allReceiptsDone && ln.lineStatus === 'COCOK') continue;
        if (ln.remainingQty <= 0) continue;
        remainingByLine.set(ln.lineId, ln.remainingQty);
        const sku = normSku(ln.line.sku);
        const list = lineOrderBySku.get(sku) || [];
        list.push(ln.lineId);
        lineOrderBySku.set(sku, list);
      }
    }
  }

  const plan: LinkMasukAllocationInput[] = [];
  for (const cand of candidates) {
    let available = cand.qty;
    const lineIds = lineOrderBySku.get(cand.sku) || [];
    for (const lineId of lineIds) {
      if (available <= 0) break;
      const cap = remainingByLine.get(lineId) || 0;
      if (cap <= 0) continue;
      const take = Math.min(available, cap);
      plan.push({
        receiptId: cand.receiptId,
        targetLineId: lineId,
        allocateQty: take,
      });
      remainingByLine.set(lineId, cap - take);
      available -= take;
    }
  }

  return plan;
}

/**
 * Link (and optionally smart-split) one or more pending Barang Masuk rows to specific Surat Jalan lines.
 * STRICT INVARIANT: Total stock quantity per (lok, sku, barcode) before === after (ZERO stock mutation).
 */
export function applyLinkMasukAllocations(
  data: Record<string, any>,
  allocations: LinkMasukAllocationInput[],
  options: {
    actor: string;
    syncBatch?: (dNow: any, row: any) => void;
    auditSummaryPrefix?: string;
  }
): ApplyLinkMasukResult {
  if (!Array.isArray(allocations) || allocations.length === 0) {
    return { ok: false, error: 'Tidak ada alokasi Barang Masuk yang dipilih.' };
  }
  const actor = String(options.actor || 'Admin Gudang').trim() || 'Admin Gudang';
  const activeReg = filterActiveRecords(data.inboundRegister).map(normalizeSuratJalanRecord);
  const regById = new Map(activeReg.map((r) => [String(r.id), r]));
  const masukArr: any[] = Array.isArray(data.masuk) ? data.masuk : [];
  const masukById = new Map(
    masukArr.filter((r) => r && !r.deleted_at && r.id).map((r) => [String(r.id), r])
  );

  // Group allocations by receiptId so multiple allocations from 1 physical receipt are validated atomically
  const byReceipt = new Map<string, LinkMasukAllocationInput[]>();
  for (const alloc of allocations) {
    const rid = String(alloc.receiptId || '').trim();
    const lid = String(alloc.targetLineId || '').trim();
    const qty = Number(alloc.allocateQty);
    if (!rid || !lid || !Number.isSafeInteger(qty) || qty <= 0) {
      return { ok: false, error: 'Qty alokasi harus bilangan bulat positif dan baris tujuan harus valid.' };
    }
    const list = byReceipt.get(rid) || [];
    list.push({ receiptId: rid, targetLineId: lid, allocateQty: qty });
    byReceipt.set(rid, list);
  }

  // Validate all allocations before mutating a single field (all-or-nothing)
  for (const [rid, items] of byReceipt.entries()) {
    const row = masukById.get(rid);
    if (!row) return { ok: false, error: `Transaksi Barang Masuk (${rid}) tidak ditemukan atau sudah dihapus.` };
    if (isMasukAncanthoDone(row)) {
      return { ok: false, error: `Barang Masuk ${row.sku || rid} sudah berstatus Done/Terkunci dan tidak dapat ditautkan ulang.` };
    }
    const rowSku = normSku(row.sku || row.barcode);
    const totalAlloc = items.reduce((s, it) => s + it.allocateQty, 0);
    const rowQty = Number(row.qty || 0);
    if (totalAlloc > rowQty) {
      return {
        ok: false,
        error: `Total alokasi (${totalAlloc} PCS) melebihi Qty Barang Masuk tersedia (${rowQty} PCS) untuk SKU ${rowSku}.`,
      };
    }
    for (const it of items) {
      const regLine = regById.get(it.targetLineId);
      if (!regLine) {
        return { ok: false, error: 'Baris Surat Jalan tujuan tidak ditemukan atau sudah dihapus.' };
      }
      if (regLine.forceCompleted === true) {
        return { ok: false, error: `Surat Jalan ${getLineSjNumber(regLine)} sudah ditutup secara administratif dan terkunci.` };
      }
      if (normSku(regLine.sku || regLine.barcode) !== rowSku) {
        return {
          ok: false,
          error: `SKU Barang Masuk (${rowSku}) tidak cocok dengan SKU baris Surat Jalan (${normSku(regLine.sku)}).`,
        };
      }
    }
  }

  let linkedCount = 0;
  let splitCount = 0;
  let totalAllocatedQty = 0;
  const touchedReceiptIds: string[] = [];

  for (const [rid, items] of byReceipt.entries()) {
    const orig = masukById.get(rid)!;
    const origQty = Number(orig.qty || 0);
    const totalAlloc = items.reduce((s, it) => s + it.allocateQty, 0);
    const leftoverQty = origQty - totalAlloc;

    const stampLinkMeta = (targetRow: any, regLine: SuratJalanRecord) => {
      const sjNumber = getLineSjNumber(regLine);
      const poNumber = getLinePoNumber(regLine) || sjNumber;
      const arrivalId = String(regLine.arrivalId || regLine.receivingId || '').trim() || getArrivalGroupKey(regLine);
      const plate = normalizeVehiclePlate(regLine.vehicle_plate_number || regLine.noPlat || targetRow.vehicle_plate_number || targetRow.noPlat || '');
      const driver = String(regLine.driver_name || regLine.driver || targetRow.driver_name || targetRow.driver || '').trim();
      const supplier = normalizeSupplierName(regLine.supplier || targetRow.supplier || '');
      Object.assign(targetRow, {
        arrivalId,
        inboundLineId: regLine.id,
        sjNumber,
        poNumber,
        noDoc: sjNumber,
        po_delivery_number: poNumber,
        supplier,
        ...(plate ? { vehicle_plate_number: plate, noPlat: plate } : {}),
        ...(driver ? { driver_name: driver, driver } : {}),
      });
    };

    if (items.length === 1 && leftoverQty === 0) {
      // Mode A: 1-to-1 full link (no split needed)
      const regLine = regById.get(items[0].targetLineId)!;
      const before = { ...orig };
      stampLinkMeta(orig, regLine);
      stampUpdateMetadata(orig, before, { actor });
      recordAuditEvent(data, {
        module: 'SURAT_JALAN',
        action: 'LINK_MASUK_SJ',
        entityId: orig.id,
        entityLabel: `${getLineSjNumber(regLine)} · ${orig.sku}`,
        actor,
        summary: `${options.auditSummaryPrefix || 'Tautkan Barang Masuk'} ${orig.sku} (${origQty} PCS) ke SJ ${getLineSjNumber(regLine)} / PO ${getLinePoNumber(regLine)}`,
        before,
        after: orig,
      });
      linkedCount += 1;
      totalAllocatedQty += origQty;
      touchedReceiptIds.push(String(orig.id));
    } else {
      // Mode B: Smart split — mathematically preserves total qty (sum before === sum after, ZERO stock drift!)
      const beforeOrig = { ...orig };
      if (leftoverQty > 0) {
        // Keep original row unlinked with the remaining leftoverQty, and create linked child rows for each allocation
        orig.qty = leftoverQty;
        stampUpdateMetadata(orig, beforeOrig, { actor });
        if (options.syncBatch) options.syncBatch(data, orig);
        touchedReceiptIds.push(String(orig.id));

        for (const it of items) {
          const regLine = regById.get(it.targetLineId)!;
          const child: Record<string, any> = stampCreateMetadata(
            {
              ...beforeOrig,
              id: uid(),
              qty: it.allocateQty,
              splitFromId: orig.id,
              ancanthoDone: false,
              ancanthoBy: '',
              ancanthoAt: '',
              ancanthoKet: '',
              sjApprovalDocument: '',
              sjApprovalDate: '',
            },
            { actor }
          );
          stampLinkMeta(child, regLine);
          masukArr.push(child);
          if (options.syncBatch) options.syncBatch(data, child);
          linkedCount += 1;
          splitCount += 1;
          totalAllocatedQty += it.allocateQty;
          touchedReceiptIds.push(String(child.id));
        }
      } else {
        // Full consumption across 2+ lines: first allocation reuses original ID, subsequent allocations become split children
        const firstIt = items[0];
        const firstReg = regById.get(firstIt.targetLineId)!;
        orig.qty = firstIt.allocateQty;
        stampLinkMeta(orig, firstReg);
        stampUpdateMetadata(orig, beforeOrig, { actor });
        if (options.syncBatch) options.syncBatch(data, orig);
        linkedCount += 1;
        totalAllocatedQty += firstIt.allocateQty;
        touchedReceiptIds.push(String(orig.id));

        for (let i = 1; i < items.length; i++) {
          const it = items[i];
          const regLine = regById.get(it.targetLineId)!;
          const child: Record<string, any> = stampCreateMetadata(
            {
              ...beforeOrig,
              id: uid(),
              qty: it.allocateQty,
              splitFromId: orig.id,
              ancanthoDone: false,
              ancanthoBy: '',
              ancanthoAt: '',
              ancanthoKet: '',
              sjApprovalDocument: '',
              sjApprovalDate: '',
            },
            { actor }
          );
          stampLinkMeta(child, regLine);
          masukArr.push(child);
          if (options.syncBatch) options.syncBatch(data, child);
          linkedCount += 1;
          splitCount += 1;
          totalAllocatedQty += it.allocateQty;
          touchedReceiptIds.push(String(child.id));
        }
      }

      recordAuditEvent(data, {
        module: 'SURAT_JALAN',
        action: 'SPLIT_LINK_MASUK_SJ',
        entityId: orig.id,
        entityLabel: `${orig.sku} (${origQty} PCS)`,
        actor,
        summary: `${options.auditSummaryPrefix || 'Alokasi & pecah Barang Masuk'} ${orig.sku} (${origQty} PCS → ${items.map((it) => `${it.allocateQty} ke ${getLineSjNumber(regById.get(it.targetLineId)!)}`).join(', ')}${leftoverQty > 0 ? `, sisa ${leftoverQty} belum tertaut` : ''}) — total stok tetap ${origQty} PCS`,
        before: beforeOrig,
        after: { splitFromId: orig.id, totalQtyPreserved: origQty, leftoverQty, allocations: items },
      });
    }
  }

  return {
    ok: true,
    linkedCount,
    splitCount,
    totalAllocatedQty,
    touchedReceiptIds,
  };
}

/**
 * Unlink a pending (not yet Done) Barang Masuk row from its Surat Jalan/Arrival so Admin can re-assign it cleanly.
 * Preserves qty, stock, location, expiry, date, plate, and PIC.
 */
export function unlinkMasukFromSuratJalan(
  data: Record<string, any>,
  receiptId: string,
  actor: string
): { ok: true; row: Record<string, any> } | { ok: false; error: string } {
  const masukArr: any[] = Array.isArray(data.masuk) ? data.masuk : [];
  const row = masukArr.find((r) => r && !r.deleted_at && String(r.id) === String(receiptId));
  if (!row) return { ok: false, error: 'Transaksi Barang Masuk tidak ditemukan.' };
  if (isMasukAncanthoDone(row)) {
    return { ok: false, error: 'Transaksi sudah berstatus Done/Selesai dan terkunci — tautan tidak dapat dilepas.' };
  }
  const before = { ...row };
  const prevSj = String(row.sjNumber || row.noDoc || '').trim();
  const prevArr = String(row.arrivalId || row.receivingId || '').trim();
  row.arrivalId = '';
  row.receivingId = '';
  row.inboundLineId = '';
  row.sjNumber = '';
  row.poNumber = '';
  row.noDoc = '';
  row.po_delivery_number = '';
  row.supplier = '';
  stampUpdateMetadata(row, before, { actor });
  recordAuditEvent(data, {
    module: 'SURAT_JALAN',
    action: 'UNLINK_MASUK_SJ',
    entityId: row.id,
    entityLabel: `${row.sku || ''} · ${prevSj || prevArr || 'SJ'}`,
    actor,
    summary: `Lepas tautan Barang Masuk ${row.sku || ''} (${row.qty} PCS) dari ${prevSj || prevArr || 'Surat Jalan'} — stok tidak berubah`,
    before,
    after: row,
  });
  return { ok: true, row };
}

/**
 * Build a pre-filled Arrival Draft from Stockkeeper's unlinked Barang Masuk for a vehicle plate.
 * Aggregates duplicate SKU scans cleanly so Admin only fills No. SJ, No. PO, Supplier and adjusts Qty SJ if needed.
 */
export function buildPrefilledDraftFromPlateRecap(
  plateRecap: UnregisteredPlateRecap,
  adminName: string
): VehicleArrivalDraftInput {
  const bySku = new Map<string, { sku: string; barcode: string; nama: string; qty: number }>();
  for (const r of plateRecap.rows || []) {
    const sku = normSku(r.sku || r.barcode);
    const qty = Number(r.qty || 0);
    if (!sku || qty <= 0) continue;
    const cur = bySku.get(sku) || {
      sku,
      barcode: normBarcode(r.barcode || ''),
      nama: String(r.nama || sku),
      qty: 0,
    };
    cur.qty += qty;
    if (!cur.barcode && r.barcode) cur.barcode = normBarcode(r.barcode);
    bySku.set(sku, cur);
  }
  const items: ArrivalDraftItemInput[] = [...bySku.values()].map((it) => ({
    sku: it.sku,
    barcode: it.barcode,
    nama: it.nama,
    qty: it.qty,
  }));
  if (items.length === 0) {
    items.push({ sku: '', barcode: '', nama: '', qty: 0 });
  }
  const tgl = parseDate(plateRecap.tgl) || plateRecap.tgl;
  return {
    receivingId: generateReceivingId(tgl),
    arrivalTime: formatWibDateTime() + ' WIB',
    tgl,
    vehiclePlate: plateRecap.vehiclePlate,
    driverName: '',
    supplier: '',
    adminName,
    ket: '',
    sjs: [
      {
        sjNumber: '',
        supplier: '',
        pos: [
          {
            poNumber: '',
            items,
          },
        ],
      },
    ],
  };
}

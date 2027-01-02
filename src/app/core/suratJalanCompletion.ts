import { datedKey, documentNumber, receiptKeyFor } from './documentDates.js';
import { normBarcode, normSku, parseDate } from '../utils/format.js';

export type SjCompletionType = 'NORMAL' | 'WITH_VARIANCE' | 'ADMINISTRATIVE';

export type SjReadinessCategory =
  | 'SIAP_DONE'
  | 'SIAP_DONE_SELISIH'
  | 'PERLU_PEMERIKSAAN'
  | 'DATA_BELUM_LENGKAP'
  | 'BELUM_LENGKAP'
  | 'SELESAI';

export type VarianceReasonCategory =
  | 'KEKURANGAN_SUPPLIER'
  | 'KELEBIHAN_KIRIM'
  | 'BARANG_RUSAK_DITOLAK'
  | 'PERBEDAAN_DOKUMEN'
  | 'TIDAK_DIKIRIM'
  | 'LAINNYA';

export const VARIANCE_REASON_LABELS: Record<VarianceReasonCategory, string> = {
  KEKURANGAN_SUPPLIER: 'Kekurangan dari supplier',
  KELEBIHAN_KIRIM: 'Kelebihan pengiriman',
  BARANG_RUSAK_DITOLAK: 'Barang rusak atau ditolak',
  PERBEDAAN_DOKUMEN: 'Perbedaan dokumen',
  TIDAK_DIKIRIM: 'Barang tidak dikirim',
  LAINNYA: 'Lainnya',
};

export interface CompletionBlocker {
  code:
    | 'ALREADY_COMPLETED'
    | 'AMBIGUOUS_RECEIPTS'
    | 'SUPPLIER_MISMATCH'
    | 'ALL_UNRECEIVED'
    | 'DATA_BELUM_LENGKAP'
    | 'DOUBLE_ALLOCATION'
    | 'INVALID_DOCUMENT';
  message: string;
  actionHint: string;
}

export interface CompletionLineSummary {
  lineId: string;
  poNumber: string;
  sku: string;
  barcode: string;
  nama: string;
  qtySj: number;
  qtyStorage: number;
  qtyPackingan: number;
  qtyAktual: number;
  selisih: number;
  status: 'BELUM' | 'PARSIAL' | 'SESUAI' | 'LEBIH' | 'SELESAI';
  receiptIds: string[];
}

export interface CompletionReceiptSummary {
  id: string;
  tgl: string;
  vehiclePlate: string;
  sku: string;
  barcode: string;
  nama: string;
  lok: string;
  exp: string;
  qty: number;
  by: string;
  ancanthoDone: boolean;
  matchSource: 'explicit_line' | 'arrival_id' | 'doc_date' | 'plate_auto';
}

export interface SuggestedReceiptCandidate {
  id: string;
  targetLineId: string;
  targetPoNumber: string;
  tgl: string;
  vehiclePlate: string;
  sku: string;
  barcode: string;
  nama: string;
  lok: string;
  exp: string;
  qty: number;
  by: string;
  matchScore: number;
  matchHint: string;
}

export interface AmbiguousReceiptAlert {
  id: string;
  tgl: string;
  vehiclePlate: string;
  sku: string;
  nama: string;
  qty: number;
  by: string;
  reason: string;
}

export interface ExtraSkuReceiptAlert {
  id: string;
  tgl: string;
  sku: string;
  nama: string;
  qty: number;
  lok: string;
  by: string;
}

export interface SuratJalanCompletionInspection {
  warehouseId: string;
  receivingId: string;
  arrivalKey: string;
  docKey: string;
  sjNumber: string;
  tgl: string;
  vehiclePlate: string;
  driverName: string;
  supplier: string;
  poNumbers: string[];
  alreadyClosed: boolean;
  alreadyClosedLabel: string;
  alreadyClosedBy: string;
  alreadyClosedAt: string;
  totalSku: number;
  matchedSku: number;
  shortSku: number;
  overSku: number;
  unreceivedSku: number;
  qtySj: number;
  qtyStorage: number;
  qtyPackingan: number;
  qtyAktual: number;
  selisih: number;
  hasVariance: boolean;
  requiresReason: boolean;
  canComplete: boolean;
  isAutoDraft: boolean;
  draftStatus: 'DRAFT_AUTO' | 'DATA_BELUM_LENGKAP' | 'MANUAL' | '';
  dataIncomplete: boolean;
  missingFields: string[];
  readinessCategory: SjReadinessCategory;
  readinessLabel: string;
  blockers: CompletionBlocker[];
  warnings: string[];
  lines: CompletionLineSummary[];
  linkedReceipts: CompletionReceiptSummary[];
  unmatchedExtraReceipts: ExtraSkuReceiptAlert[];
  ambiguousReceipts: AmbiguousReceiptAlert[];
  suggestedReceipts: SuggestedReceiptCandidate[];
}

export interface CompleteSuratJalanOptions {
  arrivalId?: string;
  actorName: string;
  actorEmail: string;
  actorRole: 'admin' | 'super_admin';
  reasonCategory?: VarianceReasonCategory | '';
  reason?: string;
  confirmVariance?: boolean;
  idempotencyKey: string;
  nowWib: string;
  nowMs: number;
}

export type CompleteSuratJalanResult =
  | {
      ok: true;
      idempotentReplay?: boolean;
      warehouseId: string;
      docKey: string;
      completionType: 'NORMAL' | 'WITH_VARIANCE';
      completionLabel: string;
      snapshot: Record<string, unknown>;
      updatedRegisterLines: number;
      lockedReceiptsCount: number;
      stockChanged: false;
      newReceiptsCreated: 0;
    }
  | {
      ok: false;
      status: number;
      error: string;
      blockers?: CompletionBlocker[];
    };

export interface LinkReceiptOptions {
  receiptIds: string[];
  targetLineId: string;
  actorName: string;
  actorEmail: string;
  actorRole: 'admin' | 'super_admin';
  idempotencyKey: string;
  nowWib: string;
  nowMs: number;
}

export type LinkReceiptResult =
  | {
      ok: true;
      idempotentReplay?: boolean;
      warehouseId: string;
      targetLineId: string;
      sjNumber: string;
      poNumber: string;
      receivingId: string;
      linkedIds: string[];
      linkedQty: number;
      supplierConflictWarning?: string;
      stockChanged: false;
      newReceiptsCreated: 0;
    }
  | {
      ok: false;
      status: number;
      error: string;
    };

export interface ReceiptReviewStatusOptions {
  receiptId: string;
  status: 'ignored' | 'investigate' | 'open';
  note?: string;
  actorName: string;
  actorEmail: string;
  actorRole: 'admin' | 'super_admin';
  idempotencyKey: string;
  nowWib: string;
  nowMs: number;
}

export type ReceiptReviewStatusResult =
  | {
      ok: true;
      idempotentReplay?: boolean;
      warehouseId: string;
      receiptId: string;
      status: 'ignored' | 'investigate' | 'open';
      stockChanged: false;
    }
  | {
      ok: false;
      status: number;
      error: string;
    };

function isObj(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function normRef(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase()
    .slice(0, 128);
}

function normPlate(raw: unknown): string {
  return String(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase();
}

function plateCompareKey(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[^A-Za-z0-9]/g, '')
    .toUpperCase();
}

function normSup(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase();
}

function isReceiptDone(row: Record<string, unknown>): boolean {
  if (typeof row.ancanthoDone === 'boolean') return row.ancanthoDone;
  return row.inboundQty !== undefined && row.inboundQty !== null && String(row.inboundQty) !== '';
}

function isRegisterLineClosed(row: Record<string, unknown>): boolean {
  return row.forceCompleted === true || row.sjCompleted === true;
}

function isIgnoredReceipt(row: Record<string, unknown>): boolean {
  return String(row.reconciliationStatus ?? '').trim().toLowerCase() === 'ignored';
}

function isAdjustmentDcc(row: Record<string, unknown>): boolean {
  return /adjustment\s*dcc/i.test(String(row.ket ?? ''));
}

function getLineSj(row: Record<string, unknown>): string {
  return normRef(row.sjNumber || row.noDoc || row.po_delivery_number || '');
}

function getLinePo(row: Record<string, unknown>): string {
  return normRef(row.poNumber || row.po_delivery_number || row.noDoc || '');
}

function getArrivalKey(row: Record<string, unknown>): string {
  const aid = String(row.arrivalId ?? row.receivingId ?? '').trim();
  if (aid) return aid;
  const tgl = parseDate(row.tgl) || String(row.tgl ?? '').trim() || 'TANPA-TGL';
  const plate = normPlate(row.vehicle_plate_number || row.noPlat || '') || 'TANPA-PLAT';
  return `legacy|${tgl}|${plate}`;
}

function getDisplayReceivingId(arrivalKey: string, row: Record<string, unknown>): string {
  const explicit = String(row.receivingId ?? row.arrivalId ?? '').trim();
  if (explicit) return explicit;
  const tgl = parseDate(row.tgl) || 'LEGACY';
  const tail = arrivalKey.replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(-6) || 'OLD';
  return `LEG-${tgl.replace(/-/g, '')}-${tail}`;
}

function dayDiffAbs(isoA: string, isoB: string): number {
  const a = parseDate(isoA);
  const b = parseDate(isoB);
  if (!a || !b) return 9999;
  const msA = Date.parse(a + 'T00:00:00Z');
  const msB = Date.parse(b + 'T00:00:00Z');
  if (!Number.isFinite(msA) || !Number.isFinite(msB)) return 9999;
  return Math.round(Math.abs(msA - msB) / 86400000);
}

interface AnalyzedLineSlot {
  row: Record<string, unknown>;
  lineId: string;
  arrivalKey: string;
  sjNumber: string;
  poNumber: string;
  docKey: string;
  skuKey: string;
  expectedQty: number;
  storageQty: number;
  packingQty: number;
  receipts: Array<{
    row: Record<string, unknown>;
    qty: number;
    matchSource: 'explicit_line' | 'arrival_id' | 'doc_date' | 'plate_auto';
    isSplit: boolean;
  }>;
}

interface WarehouseSjAnalysis {
  allRegister: Record<string, unknown>[];
  allMasuk: Record<string, unknown>[];
  lineById: Map<string, AnalyzedLineSlot>;
  linesByArrival: Map<string, AnalyzedLineSlot[]>;
  usedReceiptIds: Set<string>;
  unmatchedByArrival: Map<string, Record<string, unknown>[]>;
  ambiguousByArrival: Map<string, AmbiguousReceiptAlert[]>;
}

/**
 * Single authoritative 4-priority strict single-use matching engine shared by
 * completion preview, atomic completion execution, linking validation, and GP1 Packingan.
 *
 * Priority 1: Explicit inboundLineId
 * Priority 2: Receiving ID / arrivalId
 * Priority 3: Dokumen & Tanggal (datedKey + SKU + PO + Supplier + Plat)
 * Priority 4: Plat Mobil (manual Stockkeeper without noDoc — ONLY single open arrival & single SJ)
 *
 * Guarantee: Every active Barang Masuk row ID can be allocated to AT MOST ONE (arrival, SJ).
 */
export function analyzeWarehouseSuratJalan(
  whData: Record<string, unknown>,
  warehouseId: string
): WarehouseSjAnalysis {
  const isGp1 = String(warehouseId || '').trim().toLowerCase() === 'gp1';
  const allRegister = (Array.isArray(whData.inboundRegister) ? whData.inboundRegister : []).filter(
    (r): r is Record<string, unknown> => isObj(r) && !r.deleted_at
  );
  const allMasuk = (Array.isArray(whData.masuk) ? whData.masuk : []).filter(
    (r): r is Record<string, unknown> => isObj(r) && !r.deleted_at
  );

  const resolveReceipt = receiptKeyFor(allRegister);
  const lineById = new Map<string, AnalyzedLineSlot>();
  const linesByDocSku = new Map<string, AnalyzedLineSlot[]>();
  const linesByArrival = new Map<string, AnalyzedLineSlot[]>();
  const arrivalKeyByDocKey = new Map<string, Set<string>>();
  const arrivalMetaByKey = new Map<string, { tgl: string; plate: string; plateKey: string; suppliers: Set<string> }>();
  const arrivalKeysByPlate = new Map<string, string[]>();

  for (const r of allRegister) {
    const sjNo = getLineSj(r);
    const poNo = getLinePo(r) || sjNo;
    const skuKey = normSku(r.sku || r.barcode);
    const qtyNum = Number(r.qty || 0);
    const isDraftIncomplete = r.dataIncomplete === true || r.isAutoDraft === true;
    if (!sjNo || !skuKey || (!(qtyNum > 0) && !isDraftIncomplete)) continue;
    const arrKey = getArrivalKey(r);
    const dk = datedKey(r);
    const packingObj = isGp1 && isObj(r.gp1Packing) ? r.gp1Packing : null;
    const packingQty = packingObj && Number(packingObj.qty) > 0 ? Number(packingObj.qty) : 0;

    const slot: AnalyzedLineSlot = {
      row: r,
      lineId: String(r.id ?? ''),
      arrivalKey: arrKey,
      sjNumber: sjNo,
      poNumber: poNo,
      docKey: dk,
      skuKey,
      expectedQty: qtyNum > 0 ? qtyNum : 0,
      storageQty: 0,
      packingQty,
      receipts: [],
    };
    if (slot.lineId) lineById.set(slot.lineId, slot);

    const dsKey = JSON.stringify([dk, skuKey]);
    const dsList = linesByDocSku.get(dsKey) || [];
    dsList.push(slot);
    linesByDocSku.set(dsKey, dsList);

    const arrList = linesByArrival.get(arrKey) || [];
    arrList.push(slot);
    linesByArrival.set(arrKey, arrList);

    if (dk) {
      if (!arrivalKeyByDocKey.has(dk)) arrivalKeyByDocKey.set(dk, new Set());
      arrivalKeyByDocKey.get(dk)!.add(arrKey);
    }

    let meta = arrivalMetaByKey.get(arrKey);
    if (!meta) {
      const plate = normPlate(r.vehicle_plate_number || r.noPlat || '');
      const plateKey = plateCompareKey(plate);
      const tgl = parseDate(r.tgl) || String(r.tgl ?? '').trim();
      meta = { tgl, plate, plateKey, suppliers: new Set<string>() };
      arrivalMetaByKey.set(arrKey, meta);
      if (plateKey) {
        const list = arrivalKeysByPlate.get(plateKey) || [];
        list.push(arrKey);
        arrivalKeysByPlate.set(plateKey, list);
      }
    }
    const sup = normSup(r.supplier);
    if (sup) meta.suppliers.add(sup);
  }

  const usedReceiptIds = new Set<string>();
  const unmatchedByArrival = new Map<string, Record<string, unknown>[]>();
  const ambiguousByArrival = new Map<string, AmbiguousReceiptAlert[]>();

  const pushAmbiguous = (arrKey: string, m: Record<string, unknown>, reason: string) => {
    const list = ambiguousByArrival.get(arrKey) || [];
    const rid = String(m.id ?? '');
    if (!rid || !list.some((a) => a.id === rid)) {
      list.push({
        id: rid,
        tgl: String(m.tgl ?? ''),
        vehiclePlate: normPlate(m.vehicle_plate_number || m.noPlat || ''),
        sku: normSku(m.sku || m.barcode),
        nama: String(m.nama || m.sku || ''),
        qty: Number(m.qty || 0),
        by: String(m.by || m.created_by || ''),
        reason,
      });
      ambiguousByArrival.set(arrKey, list);
    }
  };

  const allocateIntoSlots = (
    slots: AnalyzedLineSlot[],
    m: Record<string, unknown>,
    matchSource: 'explicit_line' | 'arrival_id' | 'doc_date' | 'plate_auto'
  ) => {
    const totalQty = Number(m.qty || 0);
    if (!(totalQty > 0) || !slots.length) return;
    const rid = String(m.id ?? '');
    if (rid) usedReceiptIds.add(rid);
    if (slots.length === 1) {
      slots[0].storageQty += totalQty;
      slots[0].receipts.push({ row: m, qty: totalQty, matchSource, isSplit: false });
      return;
    }
    let remaining = totalQty;
    for (let i = 0; i < slots.length && remaining > 0; i++) {
      const slot = slots[i];
      const cap = Math.max(0, slot.expectedQty - (slot.storageQty + slot.packingQty));
      const isLast = i === slots.length - 1;
      const alloc = isLast ? remaining : Math.min(remaining, cap);
      if (alloc > 0) {
        slot.storageQty += alloc;
        slot.receipts.push({
          row: m,
          qty: alloc,
          matchSource,
          isSplit: alloc !== totalQty,
        });
        remaining -= alloc;
      }
    }
  };

  const eligibleMasuk = allMasuk.filter(
    (m) => !m.stockRemoval && !isAdjustmentDcc(m) && !isIgnoredReceipt(m) && Number(m.qty || 0) > 0
  );

  const afterP1: Record<string, unknown>[] = [];
  const afterP2: Record<string, unknown>[] = [];
  const plateCandidates: Record<string, unknown>[] = [];

  // === PRIORITY 1: Explicit inboundLineId ===
  for (const m of eligibleMasuk) {
    const rid = String(m.id ?? '');
    if (rid && usedReceiptIds.has(rid)) continue;
    const lid = String(m.inboundLineId ?? '').trim();
    if (lid && lineById.has(lid)) {
      allocateIntoSlots([lineById.get(lid)!], m, 'explicit_line');
    } else {
      afterP1.push(m);
    }
  }

  // === PRIORITY 2: Receiving ID / arrivalId ===
  for (const m of afterP1) {
    const rid = String(m.id ?? '');
    if (rid && usedReceiptIds.has(rid)) continue;
    const rArr = String(m.arrivalId ?? m.receivingId ?? '').trim();
    if (!rArr || !linesByArrival.has(rArr)) {
      afterP2.push(m);
      continue;
    }
    const skuKey = normSku(m.sku || m.barcode);
    if (!skuKey) continue;
    const arrSlots = linesByArrival.get(rArr) || [];
    let pool = arrSlots.filter((s) => s.skuKey === skuKey);
    if (!pool.length) {
      const list = unmatchedByArrival.get(rArr) || [];
      list.push(m);
      unmatchedByArrival.set(rArr, list);
      continue;
    }
    const rDoc = normRef(m.sjNumber || m.noDoc || '');
    const rPo = normRef(m.poNumber || (m.po_delivery_number && m.po_delivery_number !== m.noDoc ? m.po_delivery_number : ''));
    if (rDoc) {
      const bySj = pool.filter((s) => s.sjNumber === rDoc);
      if (bySj.length) pool = bySj;
    }
    if (rPo) {
      const byPo = pool.filter((s) => s.poNumber === rPo);
      if (byPo.length) pool = byPo;
    }
    const distinctSjs = new Set(pool.map((s) => s.sjNumber));
    if (distinctSjs.size > 1) {
      pushAmbiguous(
        rArr,
        m,
        `SKU ${skuKey} cocok ke ${distinctSjs.size} nomor SJ (${[...distinctSjs].join(', ')}) pada kedatangan ini.`
      );
      continue;
    }
    allocateIntoSlots(pool, m, 'arrival_id');
  }

  // === PRIORITY 3: Dokumen & Tanggal (datedKey + SKU + PO + Supplier + Plat) ===
  for (const m of afterP2) {
    const rid = String(m.id ?? '');
    if (rid && usedReceiptIds.has(rid)) continue;
    const skuKey = normSku(m.sku || m.barcode);
    if (!skuKey) continue;
    const recDocKey = resolveReceipt(m);
    if (!recDocKey) {
      plateCandidates.push(m);
      continue;
    }
    const dsKey = JSON.stringify([recDocKey, skuKey]);
    const candidates = linesByDocSku.get(dsKey);
    if (candidates && candidates.length > 0) {
      let pool = candidates;
      const rPo = normRef(m.poNumber || (m.po_delivery_number && m.po_delivery_number !== m.noDoc ? m.po_delivery_number : ''));
      const rPlateKey = plateCompareKey(m.vehicle_plate_number || m.noPlat || '');
      const rSup = normSup(m.supplier);
      if (rPo) {
        const byPo = pool.filter((c) => c.poNumber === rPo);
        if (byPo.length) pool = byPo;
      }
      if (new Set(pool.map((c) => c.arrivalKey)).size > 1 && rPlateKey) {
        const byPlate = pool.filter((c) => arrivalMetaByKey.get(c.arrivalKey)?.plateKey === rPlateKey);
        if (byPlate.length) pool = byPlate;
      }
      if (new Set(pool.map((c) => c.arrivalKey)).size > 1 && rSup) {
        const bySup = pool.filter((c) => arrivalMetaByKey.get(c.arrivalKey)?.suppliers.has(rSup));
        if (bySup.length) pool = bySup;
      }
      const distinctArrivals = new Set(pool.map((c) => c.arrivalKey));
      if (distinctArrivals.size > 1) {
        for (const ak of distinctArrivals) {
          pushAmbiguous(
            ak,
            m,
            `Nomor SJ sama ditemukan pada ${distinctArrivals.size} kedatangan berbeda — pilih kedatangan tujuan secara manual.`
          );
        }
        continue;
      }
      const distinctSjs = new Set(pool.map((c) => c.sjNumber));
      if (distinctSjs.size > 1) {
        for (const ak of distinctArrivals) {
          pushAmbiguous(ak, m, `Transaksi cocok ke lebih dari 1 nomor SJ (${[...distinctSjs].join(', ')}).`);
        }
        continue;
      }
      allocateIntoSlots(pool, m, 'doc_date');
      continue;
    }

    // SKU not listed on the typed SJ document, but docKey belongs to a unique arrival ->
    // 1) Check if another SJ inside THIS EXACT SAME arrival carries this SKU (common on multi-SJ trucks when Stockkeeper leaves sibling SJ noDoc!)
    // 2) Only if 0 lines in this entire arrival carry this SKU, record as extra SKU anomaly (WITHOUT locking it out of usedReceiptIds!).
    const arrKeys = arrivalKeyByDocKey.get(recDocKey);
    if (arrKeys && arrKeys.size === 1) {
      const onlyArr = [...arrKeys][0];
      const arrMeta = arrivalMetaByKey.get(onlyArr);
      const recTgl = parseDate(m.tgl) || String(m.tgl ?? '').trim();
      const recPlateKey = plateCompareKey(m.vehicle_plate_number || m.noPlat || '');
      const dateOk = !arrMeta?.tgl || !recTgl || dayDiffAbs(arrMeta.tgl, recTgl) <= 1;
      const plateOk = !arrMeta?.plateKey || !recPlateKey || arrMeta.plateKey === recPlateKey;
      if (dateOk && plateOk) {
        const siblingSlots = (linesByArrival.get(onlyArr) || []).filter(
          (s) => s.skuKey === skuKey && !isRegisterLineClosed(s.row)
        );
        const siblingSjs = new Set(siblingSlots.map((s) => s.sjNumber));
        if (siblingSjs.size === 1) {
          allocateIntoSlots(siblingSlots, m, 'doc_date');
        } else if (siblingSjs.size > 1) {
          pushAmbiguous(
            onlyArr,
            m,
            `SKU ${skuKey} cocok ke ${siblingSjs.size} nomor SJ (${[...siblingSjs].join(', ')}) pada kedatangan yang sama.`
          );
        } else {
          const list = unmatchedByArrival.get(onlyArr) || [];
          list.push(m);
          unmatchedByArrival.set(onlyArr, list);
        }
      }
    }
  }

  const isArrivalClosedNow = (arrKey: string): boolean => {
    const slots = linesByArrival.get(arrKey) || [];
    if (!slots.length) return false;
    return slots.every((s) => {
      if (isRegisterLineClosed(s.row)) return true;
      if (s.row.dataIncomplete === true || s.expectedQty <= 0) return false;
      const actual = s.storageQty + s.packingQty;
      const hasPackDone = s.packingQty > 0 && isObj(s.row.gp1Packing) && s.row.gp1Packing.done === true;
      const receiptsDone = s.receipts.length > 0 ? s.receipts.every((e) => isReceiptDone(e.row)) : hasPackDone;
      return actual === s.expectedQty && receiptsDone;
    });
  };

  // === PRIORITY 4: Plat Mobil (manual Stockkeeper without noDoc — space-insensitive plate + SKU-unique strict matching) ===
  for (const m of plateCandidates) {
    const rid = String(m.id ?? '');
    if (rid && usedReceiptIds.has(rid)) continue;
    if (isReceiptDone(m)) continue; // Already closed outside SJ — never auto-pull into a new arrival
    if (String(m.reconciliationStatus ?? '').toLowerCase() === 'unlinked') continue; // Explicitly unlinked from deleted SJ line — stays in "Barang Masuk Tanpa SJ" until linked/recreated
    const rPlate = normPlate(m.vehicle_plate_number || m.noPlat || '');
    const rPlateKey = plateCompareKey(rPlate);
    const skuKey = normSku(m.sku || m.barcode);
    if (!rPlateKey || !skuKey) continue;
    const rTgl = parseDate(m.tgl) || String(m.tgl ?? '').trim();
    const candidateArrKeys = arrivalKeysByPlate.get(rPlateKey) || [];
    const sameDateOpen = candidateArrKeys.filter(
      (k) => arrivalMetaByKey.get(k)?.tgl === rTgl && !isArrivalClosedNow(k)
    );
    if (!sameDateOpen.length) continue;

    // Collect all slots across open arrivals on this (plate, date) that carry this exact SKU
    const matchingSlots: AnalyzedLineSlot[] = [];
    for (const ak of sameDateOpen) {
      for (const s of linesByArrival.get(ak) || []) {
        if (s.skuKey === skuKey) matchingSlots.push(s);
      }
    }
    if (!matchingSlots.length) {
      if (sameDateOpen.length === 1) {
        const onlyArr = sameDateOpen[0];
        const list = unmatchedByArrival.get(onlyArr) || [];
        list.push(m);
        unmatchedByArrival.set(onlyArr, list);
      }
      continue;
    }

    const distinctTargets = new Set(matchingSlots.map((s) => `${s.arrivalKey}::${s.sjNumber}`));
    if (distinctTargets.size > 1) {
      const targetArrs = new Set(matchingSlots.map((s) => s.arrivalKey));
      const distinctSjs = new Set(matchingSlots.map((s) => s.sjNumber));
      for (const ak of targetArrs) {
        pushAmbiguous(
          ak,
          m,
          targetArrs.size > 1
            ? `Terdapat ${targetArrs.size} kedatangan aktif dengan plat ${rPlate} pada tanggal yang sama yang memuat SKU ${skuKey} — pilih SJ tujuan secara manual.`
            : `SKU ${skuKey} muncul di ${distinctSjs.size} nomor SJ (${[...distinctSjs].join(', ')}) pada kedatangan ini — pilih SJ tujuan secara manual.`
        );
      }
      continue;
    }
    allocateIntoSlots(matchingSlots, m, 'plate_auto');
  }

  return {
    allRegister,
    allMasuk,
    lineById,
    linesByArrival,
    usedReceiptIds,
    unmatchedByArrival,
    ambiguousByArrival,
  };
}

/**
 * Proactive "SKU Sudah Pernah Masuk" detector (Section 9):
 * Finds unused, unlinked, valid Barang Masuk rows with matching SKU for incomplete SJ lines.
 * NEVER auto-counts them — returns ranked candidates so Admin can verify and confirm linking.
 */
export function findSuggestedReceiptsForSlots(
  analysis: WarehouseSjAnalysis,
  targetSlots: AnalyzedLineSlot[],
  sjPlate: string,
  sjTgl: string
): SuggestedReceiptCandidate[] {
  const incompleteSlots = targetSlots.filter(
    (s) => !isRegisterLineClosed(s.row) && s.storageQty + s.packingQty < s.expectedQty
  );
  if (!incompleteSlots.length) return [];

  const normSjPlateKey = plateCompareKey(sjPlate);
  const targetSjNumbers = new Set(incompleteSlots.map((s) => s.sjNumber));
  const targetPoNumbers = new Set(incompleteSlots.map((s) => s.poNumber));
  const suggestions: SuggestedReceiptCandidate[] = [];
  const seenPair = new Set<string>();

  for (const m of analysis.allMasuk) {
    const rid = String(m.id ?? '');
    if (!rid || analysis.usedReceiptIds.has(rid)) continue;
    if (isReceiptDone(m) || m.stockRemoval || isAdjustmentDcc(m) || isIgnoredReceipt(m)) continue;
    if (m.inboundLineId || m.arrivalId || m.receivingId || m.sjApprovalDocument) continue;
    const qty = Number(m.qty || 0);
    if (!(qty > 0)) continue;

    const mSku = normSku(m.sku || m.barcode);
    if (!mSku) continue;

    // If receipt carries explicit doc reference for a DIFFERENT SJ/PO, skip it
    const mRefs = [m.noDoc, m.sjNumber, m.poNumber, m.po_delivery_number]
      .map((v) => normRef(v))
      .filter((v) => v && v !== '-');
    if (mRefs.some((ref) => !targetSjNumbers.has(ref) && !targetPoNumbers.has(ref))) continue;

    const matchingSlot = incompleteSlots.find((s) => s.skuKey === mSku);
    if (!matchingSlot) continue;

    const pairKey = `${rid}:${matchingSlot.lineId}`;
    if (seenPair.has(pairKey)) continue;
    seenPair.add(pairKey);

    const mPlate = normPlate(m.vehicle_plate_number || m.noPlat || '');
    const mPlateKey = plateCompareKey(mPlate);
    const mTgl = parseDate(m.tgl) || String(m.tgl ?? '');
    const days = dayDiffAbs(sjTgl, mTgl);
    const samePlate = Boolean(normSjPlateKey && mPlateKey && normSjPlateKey === mPlateKey);
    const remNeed = Math.max(0, matchingSlot.expectedQty - (matchingSlot.storageQty + matchingSlot.packingQty));
    const exactQty = qty === remNeed || qty === matchingSlot.expectedQty;

    let score = 10;
    const hints: string[] = [];
    if (samePlate) {
      score += 50;
      hints.push('Plat sama');
    }
    if (days === 0) {
      score += 35;
      hints.push('Tanggal sama');
    } else if (days <= 3) {
      score += 20;
      hints.push(`Selisih ${days} hari`);
    } else if (days <= 14) {
      score += 8;
      hints.push(`Selisih ${days} hari`);
    }
    if (exactQty) {
      score += 15;
      hints.push('Qty cocok');
    }
    if (!hints.length) hints.push('SKU sama belum tertaut');

    suggestions.push({
      id: rid,
      targetLineId: matchingSlot.lineId,
      targetPoNumber: matchingSlot.poNumber,
      tgl: mTgl,
      vehiclePlate: mPlate,
      sku: mSku,
      barcode: normBarcode(m.barcode || ''),
      nama: String(m.nama || matchingSlot.row.nama || mSku),
      lok: String(m.lok || ''),
      exp: String(m.exp || ''),
      qty,
      by: String(m.by || m.created_by || ''),
      matchScore: score,
      matchHint: hints.join(' · '),
    });
  }

  return suggestions.sort((a, b) => b.matchScore - a.matchScore || b.tgl.localeCompare(a.tgl));
}

export function inspectSuratJalanForCompletion(
  whData: Record<string, unknown>,
  warehouseId: string,
  docKey: string,
  arrivalIdFilter?: string
): SuratJalanCompletionInspection | null {
  const analysis = analyzeWarehouseSuratJalan(whData, warehouseId);
  const cleanArrFilter = String(arrivalIdFilter ?? '').trim();
  const targetRegisterRows = analysis.allRegister.filter((r) => {
    if (datedKey(r) !== docKey) return false;
    if (cleanArrFilter && getArrivalKey(r) !== cleanArrFilter) return false;
    return true;
  });
  if (!targetRegisterRows.length) return null;

  const first = targetRegisterRows[0];
  const arrivalKey = getArrivalKey(first);
  const receivingId = getDisplayReceivingId(arrivalKey, first);
  const sjNumber = getLineSj(first) || documentNumber(first) || docKey;
  const tgl = parseDate(first.tgl) || String(first.tgl ?? '');
  const vehiclePlate = normPlate(first.vehicle_plate_number || first.noPlat || '');
  const driverName = String(first.driver_name || first.driver || '').trim();
  const supplier = String(first.supplier || '').trim();

  const targetSlots: AnalyzedLineSlot[] = [];
  for (const row of targetRegisterRows) {
    const lid = String(row.id ?? '');
    if (lid && analysis.lineById.has(lid)) {
      targetSlots.push(analysis.lineById.get(lid)!);
    }
  }

  const poSet = new Set<string>();
  const supplierSet = new Set<string>();
  const lines: CompletionLineSummary[] = [];
  const linkedReceiptsMap = new Map<string, CompletionReceiptSummary>();

  let matchedSku = 0;
  let shortSku = 0;
  let overSku = 0;
  let unreceivedSku = 0;
  let qtySj = 0;
  let qtyStorage = 0;
  let qtyPackingan = 0;
  let allLinesNormalDone = true;

  const isMarkedClosed = targetRegisterRows.every(isRegisterLineClosed);

  for (const slot of targetSlots) {
    if (slot.poNumber) poSet.add(slot.poNumber);
    const sSup = normSup(slot.row.supplier);
    if (sSup) supplierSet.add(sSup);

    const aktual = slot.storageQty + slot.packingQty;
    const selisih = aktual - slot.expectedQty;
    qtySj += slot.expectedQty;
    qtyStorage += slot.storageQty;
    qtyPackingan += slot.packingQty;

    let lineStatus: CompletionLineSummary['status'];
    if (isMarkedClosed) {
      lineStatus = 'SELESAI';
    } else if (aktual <= 0) {
      lineStatus = 'BELUM';
      unreceivedSku++;
      allLinesNormalDone = false;
    } else if (aktual < slot.expectedQty) {
      lineStatus = 'PARSIAL';
      shortSku++;
      allLinesNormalDone = false;
    } else if (aktual > slot.expectedQty) {
      lineStatus = 'LEBIH';
      overSku++;
      allLinesNormalDone = false;
    } else {
      lineStatus = 'SESUAI';
      matchedSku++;
    }

    const rIds: string[] = [];
    for (const entry of slot.receipts) {
      const r = entry.row;
      const rid = String(r.id ?? '');
      if (rid) rIds.push(rid);
      const rSup = normSup(r.supplier);
      if (rSup) supplierSet.add(rSup);
      if (rid && !linkedReceiptsMap.has(rid)) {
        linkedReceiptsMap.set(rid, {
          id: rid,
          tgl: String(r.tgl ?? ''),
          vehiclePlate: normPlate(r.vehicle_plate_number || r.noPlat || ''),
          sku: normSku(r.sku || r.barcode),
          barcode: normBarcode(r.barcode || ''),
          nama: String(r.nama || r.sku || ''),
          lok: String(r.lok || ''),
          exp: String(r.exp || ''),
          qty: Number(r.qty || 0),
          by: String(r.by || r.created_by || ''),
          ancanthoDone: isReceiptDone(r),
          matchSource: entry.matchSource,
        });
      }
      if (!isReceiptDone(r)) allLinesNormalDone = false;
    }
    if (slot.packingQty > 0 && !(isObj(slot.row.gp1Packing) && slot.row.gp1Packing.done === true)) {
      allLinesNormalDone = false;
    }
    if (slot.receipts.length === 0 && slot.packingQty <= 0) {
      allLinesNormalDone = false;
    }

    lines.push({
      lineId: slot.lineId,
      poNumber: slot.poNumber,
      sku: normSku(slot.row.sku || slot.row.barcode),
      barcode: normBarcode(slot.row.barcode || ''),
      nama: String(slot.row.nama || slot.row.sku || ''),
      qtySj: slot.expectedQty,
      qtyStorage: slot.storageQty,
      qtyPackingan: slot.packingQty,
      qtyAktual: aktual,
      selisih,
      status: lineStatus,
      receiptIds: [...new Set(rIds)],
    });
  }

  // Filter unmatched extra receipts belonging to this SJ (or arrival without SJ)
  const rawExtra = analysis.unmatchedByArrival.get(arrivalKey) || [];
  const resolveRec = receiptKeyFor(analysis.allRegister);
  const unmatchedExtraReceipts: ExtraSkuReceiptAlert[] = rawExtra
    .filter((r) => {
      const rKey = resolveRec(r);
      return !rKey || rKey === docKey;
    })
    .map((r) => ({
      id: String(r.id ?? ''),
      tgl: String(r.tgl ?? ''),
      sku: normSku(r.sku || r.barcode),
      nama: String(r.nama || r.sku || ''),
      qty: Number(r.qty || 0),
      lok: String(r.lok || ''),
      by: String(r.by || r.created_by || ''),
    }));

  const ambiguousReceipts = analysis.ambiguousByArrival.get(arrivalKey) || [];
  const suggestedReceipts = findSuggestedReceiptsForSlots(analysis, targetSlots, vehiclePlate, tgl);

  const qtyAktual = qtyStorage + qtyPackingan;
  const selisih = qtyAktual - qtySj;
  const supplierConflict = supplierSet.size > 1;
  const isAutoDraft = targetRegisterRows.some((r) => r.isAutoDraft === true);
  const dataIncomplete = targetSlots.some((s) => s.row.dataIncomplete === true || s.expectedQty <= 0);
  const missingFieldSet = new Set<string>();
  for (const s of targetSlots) {
    if (Array.isArray(s.row.missingFields)) {
      for (const f of s.row.missingFields) {
        if (String(f || '').trim()) missingFieldSet.add(String(f).trim());
      }
    }
    if (s.expectedQty <= 0) missingFieldSet.add('Qty Dokumen SJ');
  }
  const missingFields = [...missingFieldSet];
  const draftStatusRaw = String(first.draftStatus || '');
  const draftStatus: SuratJalanCompletionInspection['draftStatus'] =
    draftStatusRaw === 'DRAFT_AUTO' || draftStatusRaw === 'DATA_BELUM_LENGKAP' || draftStatusRaw === 'MANUAL'
      ? draftStatusRaw
      : isAutoDraft
        ? dataIncomplete
          ? 'DATA_BELUM_LENGKAP'
          : 'DRAFT_AUTO'
        : '';
  const alreadyClosed =
    isMarkedClosed ||
    (!dataIncomplete && allLinesNormalDone && !supplierConflict && unmatchedExtraReceipts.length === 0);

  const blockers: CompletionBlocker[] = [];
  const warnings: string[] = [];

  if (alreadyClosed) {
    const closedBy = String(first.sjCompletedBy || first.forceCompletedBy || linkedReceiptsMap.values().next().value?.by || 'Admin');
    const closedAt = String(first.sjCompletedAt || first.forceCompletedAt || '');
    blockers.push({
      code: 'ALREADY_COMPLETED',
      message: `Surat Jalan ${sjNumber} sudah selesai dan terkunci${closedBy ? ' oleh ' + closedBy : ''}${closedAt ? ' pada ' + closedAt + ' WIB' : ''}.`,
      actionHint: 'Buka tab Selesai atau Riwayat untuk melihat arsip penyelesaian.',
    });
  }
  if (!alreadyClosed && dataIncomplete) {
    const incompleteLineCount = targetSlots.filter((s) => s.row.dataIncomplete === true || s.expectedQty <= 0).length;
    blockers.push({
      code: 'DATA_BELUM_LENGKAP',
      message:
        incompleteLineCount > 0
          ? `${incompleteLineCount} baris belum punya Qty Dokumen.`
          : `Data dokumen Surat Jalan belum lengkap (${missingFields.join(', ') || 'Qty Dokumen SJ'}).`,
      actionHint: 'Isi Qty Dokumen pada baris yang belum lengkap terlebih dahulu sebelum menyelesaikan penerimaan.',
    });
  }
  if (!alreadyClosed && ambiguousReceipts.length > 0) {
    blockers.push({
      code: 'AMBIGUOUS_RECEIPTS',
      message: `${ambiguousReceipts.length} barang masuk perlu diperiksa dulu karena cocok ke lebih dari 1 dokumen.`,
      actionHint: 'Buka bagian Perlu Diperiksa lalu hubungkan atau abaikan transaksi tersebut terlebih dahulu.',
    });
  }
  if (!alreadyClosed && supplierConflict) {
    blockers.push({
      code: 'SUPPLIER_MISMATCH',
      message: `Supplier bentrok (${[...supplierSet].join(' vs ')}).`,
      actionHint: 'Samakan nama supplier pada dokumen / barang masuk, atau minta Super Admin memakai Selesaikan Administratif.',
    });
  }
  if (!alreadyClosed && !dataIncomplete && qtyAktual <= 0) {
    blockers.push({
      code: 'ALL_UNRECEIVED',
      message: 'Belum ada barang fisik yang diterima.',
      actionHint:
        suggestedReceipts.length > 0
          ? `Ditemukan ${suggestedReceipts.length} barang masuk dengan SKU sama yang belum terhubung — hubungkan transaksi yang benar terlebih dahulu.`
          : 'Tunggu input Barang Masuk dari Stockkeeper, atau minta Super Admin menutup via Selesaikan Administratif jika kiriman batal.',
    });
  }

  if (!alreadyClosed && unmatchedExtraReceipts.length > 0) {
    warnings.push(
      `Terdapat ${unmatchedExtraReceipts.length} SKU tambahan di luar daftar dokumen SJ. Periksa sebelum mengonfirmasi penyelesaian.`
    );
  }
  if (!alreadyClosed && suggestedReceipts.length > 0 && qtyAktual > 0) {
    warnings.push(
      `Tersedia ${suggestedReceipts.length} transaksi Barang Masuk belum tertaut dengan SKU yang sama — periksa apakah perlu dihubungkan sebelum menyelesaikan.`
    );
  }

  const hasVariance =
    !dataIncomplete &&
    (shortSku > 0 || overSku > 0 || unreceivedSku > 0 || selisih !== 0 || unmatchedExtraReceipts.length > 0);
  const canComplete = blockers.length === 0;
  const requiresReason = hasVariance;

  const alreadyClosedLabel = first.forceCompleted
    ? String(first.forceCompletedStatusLabel || 'Selesai Administratif')
    : first.sjCompletionLabel
      ? String(first.sjCompletionLabel)
      : alreadyClosed
        ? 'Selesai'
        : '';

  let readinessCategory: SjReadinessCategory;
  let readinessLabel: string;
  if (alreadyClosed) {
    readinessCategory = 'SELESAI';
    readinessLabel = alreadyClosedLabel || 'Selesai';
  } else if (dataIncomplete) {
    readinessCategory = 'DATA_BELUM_LENGKAP';
    readinessLabel = 'Data Belum Lengkap';
  } else if (ambiguousReceipts.length > 0 || supplierConflict || unmatchedExtraReceipts.length > 0) {
    readinessCategory = 'PERLU_PEMERIKSAAN';
    readinessLabel = 'Perlu Pemeriksaan';
  } else if (qtyAktual <= 0) {
    readinessCategory = 'BELUM_LENGKAP';
    readinessLabel = 'Belum Lengkap';
  } else if (canComplete && !hasVariance) {
    readinessCategory = 'SIAP_DONE';
    readinessLabel = 'Siap DONE';
  } else if (canComplete) {
    readinessCategory = 'SIAP_DONE_SELISIH';
    readinessLabel = 'Siap DONE dengan Selisih';
  } else {
    readinessCategory = 'PERLU_PEMERIKSAAN';
    readinessLabel = 'Perlu Pemeriksaan';
  }

  return {
    warehouseId,
    receivingId,
    arrivalKey,
    docKey,
    sjNumber,
    tgl,
    vehiclePlate,
    driverName,
    supplier,
    poNumbers: [...poSet],
    alreadyClosed,
    alreadyClosedLabel,
    alreadyClosedBy: String(first.sjCompletedBy || first.forceCompletedBy || ''),
    alreadyClosedAt: String(first.sjCompletedAt || first.forceCompletedAt || ''),
    totalSku: lines.length,
    matchedSku,
    shortSku,
    overSku,
    unreceivedSku,
    qtySj,
    qtyStorage,
    qtyPackingan,
    qtyAktual,
    selisih,
    hasVariance,
    requiresReason,
    canComplete,
    isAutoDraft,
    draftStatus,
    dataIncomplete,
    missingFields,
    readinessCategory,
    readinessLabel,
    blockers,
    warnings,
    lines,
    linkedReceipts: [...linkedReceiptsMap.values()],
    unmatchedExtraReceipts,
    ambiguousReceipts,
    suggestedReceipts,
  };
}

function assertStockInvariance(
  whData: Record<string, unknown>,
  beforeCount: number,
  beforeTotalQty: number,
  contextLabel: string
): void {
  const afterActive = (Array.isArray(whData.masuk) ? whData.masuk : []).filter(
    (r): r is Record<string, unknown> => isObj(r) && !r.deleted_at
  );
  const afterTotalQty = afterActive.reduce((s, r) => s + Number(r.qty || 0), 0);
  if (afterActive.length !== beforeCount || afterTotalQty !== beforeTotalQty) {
    throw new Error(`Pelanggaran invarian stok pada ${contextLabel}: stok tidak boleh berubah.`);
  }
}

export function executeCompleteSuratJalan(
  whData: Record<string, unknown>,
  warehouseId: string,
  docKey: string,
  opts: CompleteSuratJalanOptions
): CompleteSuratJalanResult {
  // Persistent idempotency replay check
  const existingLogs = Array.isArray(whData.auditLogs) ? whData.auditLogs : [];
  const replay = existingLogs.find(
    (entry) =>
      isObj(entry) &&
      (entry.action === 'SUBMIT_DONE' || entry.action === 'COMPLETE_WITH_VARIANCE') &&
      isObj(entry.after) &&
      entry.after.idempotencyKey === opts.idempotencyKey
  );
  if (isObj(replay) && isObj(replay.after)) {
    const afterObj = replay.after;
    return {
      ok: true,
      idempotentReplay: true,
      warehouseId,
      docKey,
      completionType: afterObj.completionType === 'WITH_VARIANCE' ? 'WITH_VARIANCE' : 'NORMAL',
      completionLabel: String(afterObj.completionLabel || 'Selesai'),
      snapshot: afterObj,
      updatedRegisterLines: 0,
      lockedReceiptsCount: 0,
      stockChanged: false,
      newReceiptsCreated: 0,
    };
  }

  const inspection = inspectSuratJalanForCompletion(whData, warehouseId, docKey, opts.arrivalId);
  if (!inspection) {
    return {
      ok: false,
      status: 404,
      error: 'Dokumen Surat Jalan tidak ditemukan pada gudang ini.',
    };
  }
  if (inspection.alreadyClosed) {
    return {
      ok: false,
      status: 409,
      error: inspection.blockers[0]?.message || `Surat Jalan ${inspection.sjNumber} sudah selesai dan terkunci.`,
      blockers: inspection.blockers,
    };
  }
  if (!inspection.canComplete) {
    return {
      ok: false,
      status: 400,
      error: inspection.blockers.map((b) => b.message).join(' '),
      blockers: inspection.blockers,
    };
  }

  const cleanReason = String(opts.reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 500);
  const category = (opts.reasonCategory || '') as VarianceReasonCategory | '';
  if (inspection.hasVariance) {
    if (!opts.confirmVariance) {
      return {
        ok: false,
        status: 400,
        error: 'Konfirmasi penyelesaian dengan selisih wajib dicentang.',
      };
    }
    if (!category || !(category in VARIANCE_REASON_LABELS)) {
      return {
        ok: false,
        status: 400,
        error: 'Pilih kategori alasan selisih terlebih dahulu.',
      };
    }
    if (cleanReason.length < 5) {
      return {
        ok: false,
        status: 400,
        error: 'Isi catatan alasan selisih minimal 5 karakter.',
      };
    }
  }

  // Capture strict stock invariance baseline BEFORE any mutation
  const activeMasukBefore = (Array.isArray(whData.masuk) ? whData.masuk : []).filter(
    (r): r is Record<string, unknown> => isObj(r) && !r.deleted_at
  );
  const beforeCount = activeMasukBefore.length;
  const beforeTotalQty = activeMasukBefore.reduce((s, r) => s + Number(r.qty || 0), 0);

  const analysis = analyzeWarehouseSuratJalan(whData, warehouseId);
  const cleanArrFilter = String(opts.arrivalId ?? '').trim();
  const targetRegisterRows = analysis.allRegister.filter((r) => {
    if (datedKey(r) !== docKey) return false;
    if (cleanArrFilter && getArrivalKey(r) !== cleanArrFilter) return false;
    return true;
  });

  const actorName = String(opts.actorName || opts.actorEmail || 'Admin').trim().slice(0, 120);
  const actorEmail = String(opts.actorEmail || '').trim().slice(0, 160);
  const completionType: 'NORMAL' | 'WITH_VARIANCE' = inspection.hasVariance ? 'WITH_VARIANCE' : 'NORMAL';
  const completionLabel = inspection.hasVariance ? 'Selesai (Dengan Selisih)' : 'Selesai';
  const categoryLabel = category ? VARIANCE_REASON_LABELS[category] : '';
  const fullReasonText = inspection.hasVariance
    ? `${categoryLabel}: ${cleanReason}`
    : cleanReason || 'Sesuai dokumen 100%';

  const snapshot: Record<string, unknown> = {
    idempotencyKey: opts.idempotencyKey,
    receivingId: inspection.receivingId,
    arrivalKey: inspection.arrivalKey,
    docKey,
    sjNumber: inspection.sjNumber,
    poNumbers: inspection.poNumbers,
    tgl: inspection.tgl,
    vehiclePlate: inspection.vehiclePlate,
    supplier: inspection.supplier,
    completionType,
    completionLabel,
    reasonCategory: category,
    reasonCategoryLabel: categoryLabel,
    reason: cleanReason,
    totalSku: inspection.totalSku,
    matchedSku: inspection.matchedSku,
    shortSku: inspection.shortSku,
    overSku: inspection.overSku,
    unreceivedSku: inspection.unreceivedSku,
    qtySj: inspection.qtySj,
    qtyStorage: inspection.qtyStorage,
    qtyPackingan: inspection.qtyPackingan,
    qtyAktual: inspection.qtyAktual,
    selisih: inspection.selisih,
    extraSkuCount: inspection.unmatchedExtraReceipts.length,
    receiptIds: inspection.linkedReceipts.map((r) => r.id),
    actorName,
    actorEmail,
    actorRole: opts.actorRole,
    completedAtWib: opts.nowWib,
    completedAtIso: new Date(opts.nowMs).toISOString(),
    stockChanged: false,
    newReceiptsCreated: 0,
  };

  // 1. Stamp target inboundRegister lines (NEVER mutate original qty!)
  let updatedRegisterLines = 0;
  const targetSlotById = new Map<string, AnalyzedLineSlot>();
  for (const regRow of targetRegisterRows) {
    const lid = String(regRow.id ?? '');
    if (lid && analysis.lineById.has(lid)) targetSlotById.set(lid, analysis.lineById.get(lid)!);
    regRow.sjCompleted = true;
    regRow.sjCompletionType = completionType;
    regRow.sjCompletionLabel = completionLabel;
    if (category) regRow.sjCompletionReasonCategory = category;
    if (cleanReason) regRow.sjCompletionReason = cleanReason;
    regRow.sjCompletedAt = opts.nowWib;
    regRow.sjCompletedBy = actorName;
    regRow.sjCompletedByEmail = actorEmail;
    regRow.sjCompletedRole = opts.actorRole;
    regRow.sjCompletionSnapshot = snapshot;
    if (String(warehouseId).toLowerCase() === 'gp1' && isObj(regRow.gp1Packing) && Number(regRow.gp1Packing.qty) > 0) {
      regRow.gp1Packing = { ...regRow.gp1Packing, done: true };
    }
    regRow.updated_at = opts.nowWib;
    regRow.updated_by = actorName;
    updatedRegisterLines++;
  }

  // 2. Lock all linked existing Barang Masuk rows (NEVER change row.qty or add rows!)
  const lockedIds = new Set<string>();
  let lockedReceiptsCount = 0;
  for (const slot of targetSlotById.values()) {
    for (const entry of slot.receipts) {
      const rec = entry.row;
      const rid = String(rec.id ?? '');
      if (rid && lockedIds.has(rid)) continue;
      if (rid) lockedIds.add(rid);
      if (isReceiptDone(rec)) continue;

      if (!documentNumber(rec)) {
        rec.noDoc = inspection.sjNumber;
        rec.sjNumber = inspection.sjNumber;
      }
      if (!rec.arrivalId && slot.row.arrivalId) rec.arrivalId = String(slot.row.arrivalId);
      if (!entry.isSplit) {
        if (!rec.inboundLineId && slot.lineId) rec.inboundLineId = slot.lineId;
        if (!rec.poNumber && slot.poNumber) rec.poNumber = slot.poNumber;
        if (!rec.po_delivery_number && slot.poNumber) rec.po_delivery_number = slot.poNumber;
      }
      rec.inboundQty = rec.qty;
      rec.sjApprovalDocument = inspection.sjNumber;
      rec.sjApprovalDate = inspection.tgl;
      rec.ancanthoDone = true;
      rec.ancanthoBy = actorName;
      rec.ancanthoAt = opts.nowWib;
      if (!rec.supplier && inspection.supplier) rec.supplier = inspection.supplier;
      if (!rec.vehicle_plate_number && inspection.vehiclePlate) {
        rec.vehicle_plate_number = inspection.vehiclePlate;
        rec.noPlat = inspection.vehiclePlate;
      }
      if (!rec.driver_name && inspection.driverName) {
        rec.driver_name = inspection.driverName;
        rec.driver = inspection.driverName;
      }
      rec.updated_at = opts.nowWib;
      rec.updated_by = actorName;
      lockedReceiptsCount++;
    }
  }

  // 3. Enforce mathematical stock invariance
  assertStockInvariance(whData, beforeCount, beforeTotalQty, 'Selesaikan Penerimaan');

  // 4. Append comprehensive Audit Log entry
  if (!Array.isArray(whData.auditLogs)) whData.auditLogs = [];
  (whData.auditLogs as unknown[]).push({
    id: `aud_done_${opts.nowMs}_${Math.random().toString(36).slice(2, 8)}`,
    module: 'SURAT_JALAN',
    action: inspection.hasVariance ? 'COMPLETE_WITH_VARIANCE' : 'SUBMIT_DONE',
    entity_id: docKey,
    entity_label: `${inspection.receivingId} · ${inspection.sjNumber}`,
    actor: actorName,
    actor_email: actorEmail,
    actor_role: opts.actorRole,
    timestamp_wib: opts.nowWib,
    created_at: opts.nowWib,
    summary:
      (inspection.hasVariance ? 'Selesaikan Penerimaan (Dengan Selisih) ' : 'Selesaikan Penerimaan ') +
      `${inspection.sjNumber} (${inspection.receivingId}) · SJ ${inspection.qtySj} / Aktual ${inspection.qtyAktual} (Selisih ${inspection.selisih >= 0 ? '+' : ''}${inspection.selisih})` +
      (inspection.hasVariance ? ` · ${fullReasonText}` : ''),
    before: {
      alreadyClosed: false,
      qtySj: inspection.qtySj,
      qtyAktual: inspection.qtyAktual,
      selisih: inspection.selisih,
    },
    after: snapshot,
  });

  return {
    ok: true,
    warehouseId,
    docKey,
    completionType,
    completionLabel,
    snapshot,
    updatedRegisterLines,
    lockedReceiptsCount,
    stockChanged: false,
    newReceiptsCreated: 0,
  };
}

export function executeLinkReceiptToLine(
  whData: Record<string, unknown>,
  warehouseId: string,
  opts: LinkReceiptOptions
): LinkReceiptResult {
  const uniqueIds = [...new Set(opts.receiptIds.map((id) => String(id || '').trim()).filter(Boolean))];
  if (!uniqueIds.length || !opts.targetLineId) {
    return { ok: false, status: 400, error: 'Pilih minimal 1 transaksi Barang Masuk dan baris SJ tujuan.' };
  }

  // Persistent idempotency replay check
  const existingLogs = Array.isArray(whData.auditLogs) ? whData.auditLogs : [];
  const replay = existingLogs.find(
    (entry) =>
      isObj(entry) &&
      entry.action === 'LINK_RECEIPT' &&
      isObj(entry.after) &&
      entry.after.idempotencyKey === opts.idempotencyKey
  );
  if (isObj(replay) && isObj(replay.after)) {
    const a = replay.after;
    return {
      ok: true,
      idempotentReplay: true,
      warehouseId,
      targetLineId: String(a.targetLineId || opts.targetLineId),
      sjNumber: String(a.sjNumber || ''),
      poNumber: String(a.poNumber || ''),
      receivingId: String(a.receivingId || ''),
      linkedIds: Array.isArray(a.linkedIds) ? a.linkedIds.map(String) : uniqueIds,
      linkedQty: Number(a.linkedQty || 0),
      stockChanged: false,
      newReceiptsCreated: 0,
    };
  }

  const analysis = analyzeWarehouseSuratJalan(whData, warehouseId);
  const targetSlot = analysis.lineById.get(opts.targetLineId);
  if (!targetSlot) {
    return { ok: false, status: 404, error: 'Baris Surat Jalan tujuan tidak ditemukan atau sudah dihapus.' };
  }
  if (isRegisterLineClosed(targetSlot.row)) {
    return { ok: false, status: 409, error: `Surat Jalan ${targetSlot.sjNumber} sudah selesai dan terkunci.` };
  }

  const masukById = new Map(analysis.allMasuk.map((m) => [String(m.id ?? ''), m]));
  const targetRows: Record<string, unknown>[] = [];
  for (const rid of uniqueIds) {
    const rec = masukById.get(rid);
    if (!rec) {
      return { ok: false, status: 404, error: `Transaksi Barang Masuk (${rid}) tidak ditemukan.` };
    }
    if (isReceiptDone(rec)) {
      return { ok: false, status: 409, error: 'Transaksi Barang Masuk sudah selesai/dikunci pada Surat Jalan lain.' };
    }
    if (rec.inboundLineId || rec.sjApprovalDocument) {
      return { ok: false, status: 409, error: 'Transaksi Barang Masuk ini sudah dialokasikan ke Surat Jalan lain dan tidak boleh dipakai dua kali.' };
    }
    if (analysis.usedReceiptIds.has(rid)) {
      return { ok: false, status: 409, error: 'Transaksi Barang Masuk ini sudah terhubung otomatis ke Surat Jalan lain.' };
    }
    if (rec.stockRemoval || isAdjustmentDcc(rec) || !(Number(rec.qty || 0) > 0)) {
      return { ok: false, status: 400, error: 'Transaksi ini bukan Barang Masuk operasional yang valid untuk ditautkan.' };
    }
    const rSku = normSku(rec.sku || rec.barcode);
    if (rSku !== targetSlot.skuKey) {
      return { ok: false, status: 400, error: `SKU transaksi (${rSku}) tidak cocok dengan SKU baris SJ (${targetSlot.skuKey}).` };
    }
    targetRows.push(rec);
  }

  const beforeCount = analysis.allMasuk.length;
  const beforeTotalQty = analysis.allMasuk.reduce((s, r) => s + Number(r.qty || 0), 0);

  const actorName = String(opts.actorName || opts.actorEmail || 'Admin').trim().slice(0, 120);
  const actorEmail = String(opts.actorEmail || '').trim().slice(0, 160);
  const receivingId = getDisplayReceivingId(targetSlot.arrivalKey, targetSlot.row);
  const arrivalIdVal = String(targetSlot.row.arrivalId || targetSlot.row.receivingId || '');
  let linkedQty = 0;

  const beforeList: Record<string, unknown>[] = [];
  const targetSup = normSup(targetSlot.row.supplier);
  const mismatchedSuppliers = new Set<string>();
  for (const rec of targetRows) {
    beforeList.push({
      id: rec.id,
      inboundLineId: rec.inboundLineId || '',
      arrivalId: rec.arrivalId || '',
      noDoc: rec.noDoc || '',
      reconciliationStatus: rec.reconciliationStatus || '',
    });
    const recSup = normSup(rec.supplier);
    if (targetSup && recSup && recSup !== targetSup) {
      mismatchedSuppliers.add(recSup);
    }
    rec.inboundLineId = targetSlot.lineId;
    if (arrivalIdVal) rec.arrivalId = arrivalIdVal;
    rec.sjNumber = targetSlot.sjNumber;
    rec.noDoc = targetSlot.sjNumber;
    rec.poNumber = targetSlot.poNumber;
    rec.po_delivery_number = targetSlot.poNumber;
    delete rec.reconciliationStatus;
    delete rec.reconciliationNote;
    rec.updated_at = opts.nowWib;
    rec.updated_by = actorName;
    linkedQty += Number(rec.qty || 0);
  }
  const supplierConflictWarning =
    mismatchedSuppliers.size > 0
      ? `Peringatan: Supplier barang masuk (${[...mismatchedSuppliers].join(', ')}) berbeda dengan supplier Surat Jalan (${targetSup}). Supplier tidak diubah otomatis — status ditandai Supplier bentrok dan Selesaikan Penerimaan diblokir sampai diperiksa.`
      : undefined;

  assertStockInvariance(whData, beforeCount, beforeTotalQty, 'Hubungkan Barang Masuk');

  if (!Array.isArray(whData.auditLogs)) whData.auditLogs = [];
  (whData.auditLogs as unknown[]).push({
    id: `aud_link_${opts.nowMs}_${Math.random().toString(36).slice(2, 8)}`,
    module: 'SURAT_JALAN',
    action: 'LINK_RECEIPT',
    entity_id: targetSlot.lineId,
    entity_label: `${receivingId} · ${targetSlot.sjNumber} · ${targetSlot.skuKey}`,
    actor: actorName,
    actor_email: actorEmail,
    actor_role: opts.actorRole,
    timestamp_wib: opts.nowWib,
    created_at: opts.nowWib,
    summary:
      `Hubungkan ${uniqueIds.length} transaksi Barang Masuk (+${linkedQty} PCS ${targetSlot.skuKey}) ke ${receivingId} / SJ ${targetSlot.sjNumber} (PO ${targetSlot.poNumber}) tanpa menambah stok` +
      (supplierConflictWarning ? ' · PERINGATAN SUPPLIER BENTROK' : ''),
    before: beforeList,
    after: {
      idempotencyKey: opts.idempotencyKey,
      targetLineId: targetSlot.lineId,
      receivingId,
      sjNumber: targetSlot.sjNumber,
      poNumber: targetSlot.poNumber,
      sku: targetSlot.skuKey,
      linkedIds: uniqueIds,
      linkedQty,
      ...(supplierConflictWarning ? { supplierConflictWarning } : {}),
      stockChanged: false,
      newReceiptsCreated: 0,
    },
  });

  return {
    ok: true,
    warehouseId,
    targetLineId: targetSlot.lineId,
    sjNumber: targetSlot.sjNumber,
    poNumber: targetSlot.poNumber,
    receivingId,
    linkedIds: uniqueIds,
    linkedQty,
    ...(supplierConflictWarning ? { supplierConflictWarning } : {}),
    stockChanged: false,
    newReceiptsCreated: 0,
  };
}

export function executeReceiptReviewStatus(
  whData: Record<string, unknown>,
  warehouseId: string,
  opts: ReceiptReviewStatusOptions
): ReceiptReviewStatusResult {
  const rid = String(opts.receiptId || '').trim();
  if (!rid) return { ok: false, status: 400, error: 'ID transaksi Barang Masuk wajib diisi.' };

  const existingLogs = Array.isArray(whData.auditLogs) ? whData.auditLogs : [];
  const replay = existingLogs.find(
    (entry) =>
      isObj(entry) &&
      entry.action === 'RECEIPT_REVIEW_STATUS' &&
      isObj(entry.after) &&
      entry.after.idempotencyKey === opts.idempotencyKey
  );
  if (isObj(replay) && isObj(replay.after)) {
    return {
      ok: true,
      idempotentReplay: true,
      warehouseId,
      receiptId: rid,
      status: opts.status,
      stockChanged: false,
    };
  }

  const allMasuk = (Array.isArray(whData.masuk) ? whData.masuk : []).filter(
    (r): r is Record<string, unknown> => isObj(r) && !r.deleted_at
  );
  const rec = allMasuk.find((r) => String(r.id ?? '') === rid);
  if (!rec) return { ok: false, status: 404, error: 'Transaksi Barang Masuk tidak ditemukan.' };
  if (isReceiptDone(rec)) {
    return { ok: false, status: 409, error: 'Transaksi yang sudah Selesai tidak dapat diubah status pemeriksaannya.' };
  }

  const beforeCount = allMasuk.length;
  const beforeTotalQty = allMasuk.reduce((s, r) => s + Number(r.qty || 0), 0);
  const actorName = String(opts.actorName || opts.actorEmail || 'Admin').trim().slice(0, 120);
  const actorEmail = String(opts.actorEmail || '').trim().slice(0, 160);
  const cleanNote = String(opts.note ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);

  const before = {
    reconciliationStatus: rec.reconciliationStatus || '',
    reconciliationNote: rec.reconciliationNote || '',
  };

  if (opts.status === 'open') {
    delete rec.reconciliationStatus;
    delete rec.reconciliationNote;
    delete rec.reconciliationBy;
    delete rec.reconciliationAt;
  } else {
    rec.reconciliationStatus = opts.status;
    rec.reconciliationNote = cleanNote;
    rec.reconciliationBy = actorName;
    rec.reconciliationAt = opts.nowWib;
  }
  rec.updated_at = opts.nowWib;
  rec.updated_by = actorName;

  assertStockInvariance(whData, beforeCount, beforeTotalQty, 'Status Pemeriksaan Barang Masuk');

  const labelAction =
    opts.status === 'ignored'
      ? 'Abaikan dari rekonsiliasi SJ'
      : opts.status === 'investigate'
        ? 'Tandai perlu investigasi'
        : 'Pulihkan ke pemeriksaan SJ';

  if (!Array.isArray(whData.auditLogs)) whData.auditLogs = [];
  (whData.auditLogs as unknown[]).push({
    id: `aud_rev_${opts.nowMs}_${Math.random().toString(36).slice(2, 8)}`,
    module: 'SURAT_JALAN',
    action: 'RECEIPT_REVIEW_STATUS',
    entity_id: rid,
    entity_label: `${normSku(rec.sku || rec.barcode)} · ${normPlate(rec.vehicle_plate_number || rec.noPlat)}`,
    actor: actorName,
    actor_email: actorEmail,
    actor_role: opts.actorRole,
    timestamp_wib: opts.nowWib,
    created_at: opts.nowWib,
    summary: `${labelAction} untuk Barang Masuk ${normSku(rec.sku || rec.barcode)} (+${Number(rec.qty || 0)} PCS)${cleanNote ? ' · ' + cleanNote : ''}`,
    before,
    after: {
      idempotencyKey: opts.idempotencyKey,
      receiptId: rid,
      status: opts.status,
      note: cleanNote,
      stockChanged: false,
    },
  });

  return {
    ok: true,
    warehouseId,
    receiptId: rid,
    status: opts.status,
    stockChanged: false,
  };
}

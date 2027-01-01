import { datedKey, documentNumber, receiptKeyFor } from './documentDates.js';
import {
  analyzeWarehouseSuratJalan,
  findSuggestedReceiptsForSlots,
  type SuggestedReceiptCandidate,
} from './suratJalanCompletion.js';
import { normBarcode, normSku, parseDate } from '../utils/format.js';

export type ForceCompleteCondition =
  | 'ALREADY_RECEIVED'
  | 'WITHOUT_RECEIPT'
  | 'PARTIAL_RECEIPT';

export type ForceCompleteTargetStatus =
  | 'SELESAI_ADMINISTRATIF_SUDAH_DITERIMA'
  | 'SELESAI_ADMINISTRATIF_TANPA_PENERIMAAN'
  | 'SELESAI_ADMINISTRATIF_PARSIAL';

export interface ForceCompleteLineSummary {
  lineId: string;
  poNumber: string;
  sku: string;
  barcode: string;
  nama: string;
  qtyPo: number;
  qtySj: number;
  qtyReceived: number;
  qtyUnreceived: number;
  qtyOver: number;
  receiptCount: number;
  receiptIds: string[];
}

export interface ForceCompleteVerifiedReceipt {
  id: string;
  tgl: string;
  sku: string;
  nama: string;
  lok: string;
  qty: number;
  by: string;
  ancanthoDone: boolean;
  matchSource: 'line_id' | 'doc_sku' | 'plate_sku';
}

export interface ForceCompleteSnapshot {
  receivingId?: string;
  sjNumber: string;
  poNumbers: string[];
  previousStatus: string;
  newStatus: ForceCompleteTargetStatus;
  newStatusLabel: string;
  condition: ForceCompleteCondition;
  qtyPo: number;
  qtySj: number;
  qtyReceived: number;
  qtyUnreceived: number;
  receiptIds: string[];
  withoutReceiptRecorded: boolean;
  partialReceiptRecorded: boolean;
  superAdminName: string;
  superAdminEmail: string;
  actionAtWib: string;
  actionAtIso: string;
  reason: string;
}

export interface ForceCompleteInspection {
  warehouseId: string;
  receivingId?: string;
  docKey: string;
  sjNumber: string;
  tgl: string;
  vehiclePlate: string;
  driverName: string;
  supplier: string;
  poNumbers: string[];
  alreadyClosed: boolean;
  alreadyForceCompleted: boolean;
  previousStatus: string;
  condition: ForceCompleteCondition;
  targetStatusCode: ForceCompleteTargetStatus;
  targetStatusLabel: string;
  qtyPo: number;
  qtySj: number;
  qtyStorage?: number;
  qtyPackingan?: number;
  qtyReceived: number;
  qtyUnreceived: number;
  lines: ForceCompleteLineSummary[];
  verifiedReceipts: ForceCompleteVerifiedReceipt[];
  suggestedReceipts?: SuggestedReceiptCandidate[];
  requiresWithoutReceiptConfirmation: boolean;
  conditionTitle: string;
  conditionDescription: string;
  stockImpactNotice: string;
}

export interface ForceCompleteExecutionOptions {
  arrivalId?: string;
  attachReceiptIds?: string[];
  superAdminName: string;
  superAdminEmail: string;
  reason: string;
  confirmAdministrativeOverride: boolean;
  confirmWithoutReceipt: boolean;
  idempotencyKey: string;
  nowWib: string;
  nowMs: number;
}

export type ForceCompleteExecutionResult =
  | {
      ok: true;
      idempotentReplay?: boolean;
      warehouseId: string;
      docKey: string;
      snapshot: ForceCompleteSnapshot;
      updatedRegisterLines: number;
      reconciledReceiptsCount: number;
      stockChanged: false;
      newReceiptsCreated: 0;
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

function isReceiptDone(row: Record<string, unknown>): boolean {
  if (typeof row.ancanthoDone === 'boolean') return row.ancanthoDone;
  return row.inboundQty !== undefined && row.inboundQty !== null && String(row.inboundQty) !== '';
}

function getLineSj(row: Record<string, unknown>): string {
  return normRef(row.sjNumber || row.noDoc || row.po_delivery_number || '');
}

function getLinePo(row: Record<string, unknown>): string {
  return normRef(row.poNumber || row.po_delivery_number || row.noDoc || '');
}

function getArrivalKey(row: Record<string, unknown>): string {
  const aid = String(row.arrivalId ?? '').trim();
  if (aid) return aid;
  const tgl = parseDate(row.tgl) || String(row.tgl ?? '').trim() || 'TANPA-TGL';
  const plate = normPlate(row.vehicle_plate_number || row.noPlat || '') || 'TANPA-PLAT';
  return `legacy|${tgl}|${plate}`;
}

export function getForceCompleteStatusMeta(condition: ForceCompleteCondition): {
  statusCode: ForceCompleteTargetStatus;
  statusLabel: string;
  conditionTitle: string;
  conditionDescription: string;
} {
  switch (condition) {
    case 'ALREADY_RECEIVED':
      return {
        statusCode: 'SELESAI_ADMINISTRATIF_SUDAH_DITERIMA',
        statusLabel: 'Selesai Administratif (Sudah Diterima)',
        conditionTitle: 'Kondisi A — Barang Sudah Pernah Diterima',
        conditionDescription:
          'Transaksi Barang Masuk sebelumnya telah diverifikasi. Penyelesaian administratif ini menutup status Surat Jalan tanpa menambahkan stok kembali dan tanpa membuat transaksi Barang Masuk baru.',
      };
    case 'WITHOUT_RECEIPT':
      return {
        statusCode: 'SELESAI_ADMINISTRATIF_TANPA_PENERIMAAN',
        statusLabel: 'Selesai Administratif (Tanpa Penerimaan)',
        conditionTitle: 'Kondisi B — Barang Belum Pernah Diterima',
        conditionDescription:
          'Belum ada transaksi Barang Masuk yang tercatat untuk Surat Jalan ini. Barang tidak dianggap diterima dan tidak ada stok yang ditambahkan. Konfirmasi khusus diperlukan untuk menutup dokumen tanpa penerimaan.',
      };
    case 'PARTIAL_RECEIPT':
      return {
        statusCode: 'SELESAI_ADMINISTRATIF_PARSIAL',
        statusLabel: 'Selesai Administratif (Penerimaan Parsial)',
        conditionTitle: 'Kondisi C — Barang Diterima Sebagian (Parsial)',
        conditionDescription:
          'Quantity penerimaan yang benar-benar sudah diterima akan dipertahankan apa adanya (tidak diubah menjadi penuh). Sisa quantity yang belum diterima akan dicatat secara eksplisit dalam riwayat penutupan administratif.',
      };
  }
}

interface InternalMatchState {
  targetRegisterRows: Record<string, unknown>[];
  lineSummaries: ForceCompleteLineSummary[];
  verifiedReceipts: ForceCompleteVerifiedReceipt[];
  matchedMasukRowMap: Map<
    string,
    {
      row: Record<string, unknown>;
      matchSource: 'line_id' | 'doc_sku' | 'plate_sku';
      canLinkHeader: boolean;
      poNumber: string;
      arrivalId: string;
      inboundLineId: string;
    }
  >;
  sjNumber: string;
  tgl: string;
  vehiclePlate: string;
  driverName: string;
  supplier: string;
  poNumbers: string[];
  previousStatus: string;
  alreadyClosed: boolean;
  alreadyForceCompleted: boolean;
}

function analyzeTargetSuratJalan(
  whData: Record<string, unknown>,
  warehouseId: string,
  docKey: string,
  arrivalIdFilter?: string
): InternalMatchState & { qtyStorageTotal: number; qtyPackinganTotal: number; suggestedReceipts: SuggestedReceiptCandidate[] } | null {
  const isGp1 = String(warehouseId || '').trim().toLowerCase() === 'gp1';
  const allRegister = (Array.isArray(whData.inboundRegister) ? whData.inboundRegister : []).filter(
    (r): r is Record<string, unknown> => isObj(r) && !r.deleted_at
  );
  const allMasuk = (Array.isArray(whData.masuk) ? whData.masuk : []).filter(
    (r): r is Record<string, unknown> => isObj(r) && !r.deleted_at
  );

  const cleanArrivalFilter = String(arrivalIdFilter ?? '').trim();
  const targetRegisterRows = allRegister.filter((r) => {
    if (datedKey(r) !== docKey) return false;
    if (cleanArrivalFilter && getArrivalKey(r) !== cleanArrivalFilter) return false;
    return true;
  });
  if (!targetRegisterRows.length) return null;

  const sharedAnalysis = analyzeWarehouseSuratJalan(whData, warehouseId);
  const targetSlots = targetRegisterRows
    .map((row) => sharedAnalysis.lineById.get(String(row.id ?? '')))
    .filter((s): s is NonNullable<typeof s> => Boolean(s));

  const first = targetRegisterRows[0];
  const sjNumber = getLineSj(first) || documentNumber(first) || docKey;
  const tgl = parseDate(first.tgl) || String(first.tgl ?? '').trim();
  const vehiclePlate = normPlate(first.vehicle_plate_number || first.noPlat || '');
  const driverName = String(first.driver_name || first.driver || '').trim();
  const supplier = String(first.supplier || '').trim();
  const poSet = new Set<string>();
  const lineSummaries: ForceCompleteLineSummary[] = [];
  const verifiedReceiptsMap = new Map<string, ForceCompleteVerifiedReceipt>();
  const matchedMasukRowMap: InternalMatchState['matchedMasukRowMap'] = new Map();

  let allMatchedNormal = true;
  let allDoneNormal = true;
  let hasAnyReceived = false;
  let hasAnyOver = false;
  let qtyStorageTotal = 0;
  let qtyPackinganTotal = 0;
  const supplierSet = new Set<string>();

  for (const slot of targetSlots) {
    if (slot.poNumber) poSet.add(slot.poNumber);
    if (slot.row.supplier) supplierSet.add(String(slot.row.supplier).trim().toUpperCase().replace(/\s+/g, ' '));
    const qtyExpected = slot.expectedQty;
    const qtyPack = isGp1 ? slot.packingQty : 0;
    const qtyRec = slot.storageQty + qtyPack;
    qtyStorageTotal += slot.storageQty;
    qtyPackinganTotal += qtyPack;
    const qtyUnrec = Math.max(0, qtyExpected - qtyRec);
    const qtyOver = Math.max(0, qtyRec - qtyExpected);
    if (qtyRec > 0) hasAnyReceived = true;
    if (qtyOver > 0) hasAnyOver = true;
    if (qtyRec !== qtyExpected) allMatchedNormal = false;

    const hasPackDone = qtyPack > 0 && isObj(slot.row.gp1Packing) && slot.row.gp1Packing.done === true;
    const slotAllReceiptsDone =
      slot.receipts.length > 0 ? slot.receipts.every((r) => isReceiptDone(r.row)) : hasPackDone;
    if (!slotAllReceiptsDone || qtyRec !== qtyExpected) allDoneNormal = false;

    const rIds: string[] = [];
    for (const entry of slot.receipts) {
      const r = entry.row;
      const rid = String(r.id ?? '');
      if (rid) rIds.push(rid);
      if (r.supplier) supplierSet.add(String(r.supplier).trim().toUpperCase().replace(/\s+/g, ' '));
      const mapKey = rid || `${slot.lineId}:${verifiedReceiptsMap.size}`;
      const mappedSource: 'line_id' | 'doc_sku' | 'plate_sku' =
        entry.matchSource === 'explicit_line'
          ? 'line_id'
          : entry.matchSource === 'plate_auto'
            ? 'plate_sku'
            : 'doc_sku';
      if (!verifiedReceiptsMap.has(mapKey)) {
        verifiedReceiptsMap.set(mapKey, {
          id: rid,
          tgl: String(r.tgl ?? ''),
          sku: normSku(r.sku || r.barcode),
          nama: String(r.nama || r.sku || ''),
          lok: String(r.lok || ''),
          qty: Number(r.qty || 0),
          by: String(r.by || r.created_by || ''),
          ancanthoDone: isReceiptDone(r),
          matchSource: mappedSource,
        });
      }
      if (rid && !matchedMasukRowMap.has(rid)) {
        matchedMasukRowMap.set(rid, {
          row: r,
          matchSource: mappedSource,
          canLinkHeader: !entry.isSplit && !documentNumber(r),
          poNumber: slot.poNumber,
          arrivalId: String(slot.row.arrivalId ?? ''),
          inboundLineId: slot.lineId,
        });
      }
    }

    lineSummaries.push({
      lineId: slot.lineId,
      poNumber: slot.poNumber,
      sku: normSku(slot.row.sku || slot.row.barcode),
      barcode: normBarcode(slot.row.barcode || ''),
      nama: String(slot.row.nama || slot.row.sku || ''),
      qtyPo: qtyExpected,
      qtySj: qtyExpected,
      qtyReceived: qtyRec,
      qtyUnreceived: qtyUnrec,
      qtyOver,
      receiptCount: slot.receipts.length,
      receiptIds: [...new Set(rIds)],
    });
  }

  const alreadyForceCompleted = targetRegisterRows.every((r) => r.forceCompleted === true);
  const alreadySjCompleted = targetRegisterRows.every((r) => r.sjCompleted === true);
  const supplierConflict = supplierSet.size > 1;
  const alreadyNormalDone = allDoneNormal && !supplierConflict;
  const alreadyClosed = alreadyForceCompleted || alreadySjCompleted || alreadyNormalDone;
  const suggestedReceipts = findSuggestedReceiptsForSlots(sharedAnalysis, targetSlots, vehiclePlate, tgl);

  let previousStatus: string;
  if (alreadyForceCompleted) {
    previousStatus = String(first.forceCompletedStatusLabel || 'SELESAI_ADMINISTRATIF');
  } else if (alreadySjCompleted || alreadyNormalDone) {
    previousStatus = 'SELESAI';
  } else if (supplierConflict) {
    previousStatus = 'SELISIH_SUPPLIER';
  } else if (allMatchedNormal) {
    previousStatus = 'COCOK';
  } else if (!hasAnyReceived) {
    previousStatus = 'MENUNGGU';
  } else if (hasAnyOver) {
    previousStatus = 'SELISIH';
  } else {
    previousStatus = 'PROSES';
  }

  return {
    targetRegisterRows,
    lineSummaries,
    verifiedReceipts: [...verifiedReceiptsMap.values()],
    matchedMasukRowMap,
    sjNumber,
    tgl,
    vehiclePlate,
    driverName,
    supplier,
    poNumbers: [...poSet],
    previousStatus,
    alreadyClosed,
    alreadyForceCompleted,
    qtyStorageTotal,
    qtyPackinganTotal,
    suggestedReceipts,
  };
}

export function inspectSuratJalanForForceComplete(
  whData: Record<string, unknown>,
  warehouseId: string,
  docKey: string,
  arrivalIdFilter?: string
): ForceCompleteInspection | null {
  const analysis = analyzeTargetSuratJalan(whData, warehouseId, docKey, arrivalIdFilter);
  if (!analysis) return null;

  const firstReg = analysis.targetRegisterRows[0];
  const receivingId = String(firstReg?.receivingId || firstReg?.arrivalId || getArrivalKey(firstReg) || '');

  const qtyPo = analysis.lineSummaries.reduce((sum, l) => sum + l.qtyPo, 0);
  const qtySj = analysis.lineSummaries.reduce((sum, l) => sum + l.qtySj, 0);
  const qtyReceived = analysis.lineSummaries.reduce((sum, l) => sum + l.qtyReceived, 0);
  const qtyUnreceived = analysis.lineSummaries.reduce((sum, l) => sum + l.qtyUnreceived, 0);

  let condition: ForceCompleteCondition;
  if (qtyReceived <= 0) {
    condition = 'WITHOUT_RECEIPT';
  } else if (qtyUnreceived > 0) {
    condition = 'PARTIAL_RECEIPT';
  } else {
    condition = 'ALREADY_RECEIVED';
  }

  const meta = getForceCompleteStatusMeta(condition);

  return {
    warehouseId,
    receivingId,
    docKey,
    sjNumber: analysis.sjNumber,
    tgl: analysis.tgl,
    vehiclePlate: analysis.vehiclePlate,
    driverName: analysis.driverName,
    supplier: analysis.supplier,
    poNumbers: analysis.poNumbers,
    alreadyClosed: analysis.alreadyClosed,
    alreadyForceCompleted: analysis.alreadyForceCompleted,
    previousStatus: analysis.previousStatus,
    condition,
    targetStatusCode: meta.statusCode,
    targetStatusLabel: meta.statusLabel,
    qtyPo,
    qtySj,
    qtyStorage: analysis.qtyStorageTotal,
    qtyPackingan: analysis.qtyPackinganTotal,
    qtyReceived,
    qtyUnreceived,
    lines: analysis.lineSummaries,
    verifiedReceipts: analysis.verifiedReceipts,
    suggestedReceipts: analysis.suggestedReceipts,
    requiresWithoutReceiptConfirmation: condition === 'WITHOUT_RECEIPT',
    conditionTitle: meta.conditionTitle,
    conditionDescription: meta.conditionDescription,
    stockImpactNotice:
      'Tindakan ini merupakan penyelesaian administratif khusus Super Admin. Stok TIDAK berubah dan TIDAK membuat transaksi Barang Masuk baru.',
  };
}

export function executeForceCompleteSuratJalan(
  whData: Record<string, unknown>,
  warehouseId: string,
  docKey: string,
  opts: ForceCompleteExecutionOptions
): ForceCompleteExecutionResult {
  const cleanReason = String(opts.reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 500);
  if (cleanReason.length < 5) {
    return {
      ok: false,
      status: 400,
      error: 'Alasan penyelesaian administratif wajib diisi (minimal 5 karakter).',
    };
  }
  if (opts.confirmAdministrativeOverride !== true) {
    return {
      ok: false,
      status: 400,
      error: 'Konfirmasi penyelesaian administratif (override validasi normal) wajib disetujui.',
    };
  }

  // Persistent idempotency check in auditLogs
  const existingLogs = Array.isArray(whData.auditLogs) ? whData.auditLogs : [];
  const replayLog = existingLogs.find(
    (entry) =>
      isObj(entry) &&
      entry.action === 'FORCE_COMPLETE_ADMIN' &&
      isObj(entry.after) &&
      entry.after.idempotencyKey === opts.idempotencyKey
  );
  if (isObj(replayLog) && isObj(replayLog.after)) {
    const afterObj = replayLog.after;
    return {
      ok: true,
      idempotentReplay: true,
      warehouseId,
      docKey,
      snapshot: {
        sjNumber: String(afterObj.sjNumber || ''),
        poNumbers: Array.isArray(afterObj.poNumbers) ? afterObj.poNumbers.map(String) : [],
        previousStatus: String(afterObj.previousStatus || ''),
        newStatus: String(afterObj.newStatus || 'SELESAI_ADMINISTRATIF_SUDAH_DITERIMA') as ForceCompleteTargetStatus,
        newStatusLabel: String(afterObj.newStatusLabel || ''),
        condition: String(afterObj.condition || 'ALREADY_RECEIVED') as ForceCompleteCondition,
        qtyPo: Number(afterObj.qtyPo || 0),
        qtySj: Number(afterObj.qtySj || 0),
        qtyReceived: Number(afterObj.qtyReceived || 0),
        qtyUnreceived: Number(afterObj.qtyUnreceived || 0),
        receiptIds: Array.isArray(afterObj.receiptIds) ? afterObj.receiptIds.map(String) : [],
        withoutReceiptRecorded: Boolean(afterObj.withoutReceiptRecorded),
        partialReceiptRecorded: Boolean(afterObj.partialReceiptRecorded),
        superAdminName: String(afterObj.superAdminName || opts.superAdminName),
        superAdminEmail: String(afterObj.superAdminEmail || opts.superAdminEmail),
        actionAtWib: String(afterObj.actionAtWib || opts.nowWib),
        actionAtIso: String(afterObj.actionAtIso || new Date(opts.nowMs).toISOString()),
        reason: String(afterObj.reason || cleanReason),
      },
      updatedRegisterLines: 0,
      reconciledReceiptsCount: 0,
      stockChanged: false,
      newReceiptsCreated: 0,
    };
  }

  // Capture strict stock invariance baseline BEFORE any mutation (including optional historical receipt attachment!)
  const activeMasukBefore = (Array.isArray(whData.masuk) ? whData.masuk : []).filter(
    (r): r is Record<string, unknown> => isObj(r) && !r.deleted_at
  );
  const masukCountBefore = activeMasukBefore.length;
  const masukTotalQtyBefore = activeMasukBefore.reduce((sum, r) => sum + Number(r.qty || 0), 0);

  // Optional: attach verified existing unlinked Barang Masuk rows chosen by Super Admin BEFORE re-inspecting condition
  const attachIds = Array.isArray(opts.attachReceiptIds)
    ? [...new Set(opts.attachReceiptIds.map((id) => String(id || '').trim()).filter(Boolean))]
    : [];
  if (attachIds.length > 0) {
    const preAnalysis = analyzeTargetSuratJalan(whData, warehouseId, docKey, opts.arrivalId);
    if (!preAnalysis) {
      return { ok: false, status: 404, error: 'Dokumen Surat Jalan tidak ditemukan pada gudang ini.' };
    }
    if (preAnalysis.alreadyClosed) {
      return { ok: false, status: 409, error: `Surat Jalan ${preAnalysis.sjNumber} sudah selesai dan terkunci.` };
    }
    const candidateMap = new Map(preAnalysis.suggestedReceipts.map((c) => [c.id, c]));
    const masukMap = new Map(activeMasukBefore.map((m) => [String(m.id ?? ''), m]));
    const regById = new Map(preAnalysis.targetRegisterRows.map((r) => [String(r.id ?? ''), r]));
    for (const aid of attachIds) {
      const cand = candidateMap.get(aid);
      const rec = masukMap.get(aid);
      const lineRow = cand ? regById.get(cand.targetLineId) : undefined;
      if (!cand || !rec || !lineRow) {
        return {
          ok: false,
          status: 409,
          error: `Transaksi Barang Masuk (${aid}) tidak lagi tersedia atau sudah digunakan oleh Surat Jalan lain.`,
        };
      }
      rec.inboundLineId = cand.targetLineId;
      if (lineRow.arrivalId) rec.arrivalId = String(lineRow.arrivalId);
      rec.sjNumber = preAnalysis.sjNumber;
      rec.noDoc = preAnalysis.sjNumber;
      rec.poNumber = cand.targetPoNumber;
      rec.po_delivery_number = cand.targetPoNumber;
      delete rec.reconciliationStatus;
    }
  }

  const inspection = inspectSuratJalanForForceComplete(whData, warehouseId, docKey, opts.arrivalId);
  const analysis = analyzeTargetSuratJalan(whData, warehouseId, docKey, opts.arrivalId);
  if (!inspection || !analysis) {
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
      error: `Surat Jalan ${inspection.sjNumber} sudah berstatus Selesai dan tidak perlu diselesaikan lagi.`,
    };
  }
  if (inspection.condition === 'WITHOUT_RECEIPT' && opts.confirmWithoutReceipt !== true) {
    return {
      ok: false,
      status: 400,
      error:
        'Surat Jalan ini belum memiliki penerimaan barang. Super Admin wajib mengonfirmasi secara eksplisit bahwa dokumen ditutup tanpa penerimaan.',
    };
  }

  const actionAtIso = new Date(opts.nowMs).toISOString();
  const superAdminName = String(opts.superAdminName || opts.superAdminEmail || 'Super Admin').trim().slice(0, 120);
  const superAdminEmail = String(opts.superAdminEmail || '').trim().slice(0, 160);

  const snapshot: ForceCompleteSnapshot = {
    receivingId: inspection.receivingId,
    sjNumber: inspection.sjNumber,
    poNumbers: inspection.poNumbers,
    previousStatus: inspection.previousStatus,
    newStatus: inspection.targetStatusCode,
    newStatusLabel: inspection.targetStatusLabel,
    condition: inspection.condition,
    qtyPo: inspection.qtyPo,
    qtySj: inspection.qtySj,
    qtyReceived: inspection.qtyReceived,
    qtyUnreceived: inspection.qtyUnreceived,
    receiptIds: inspection.verifiedReceipts.map((r) => r.id).filter(Boolean),
    withoutReceiptRecorded: inspection.condition === 'WITHOUT_RECEIPT',
    partialReceiptRecorded: inspection.condition === 'PARTIAL_RECEIPT',
    superAdminName,
    superAdminEmail,
    actionAtWib: opts.nowWib,
    actionAtIso,
    reason: cleanReason,
  };

  // 1. Mark Surat Jalan register lines as administratively completed (NEVER mutate original qty!)
  let updatedRegisterLines = 0;
  for (const regRow of analysis.targetRegisterRows) {
    regRow.forceCompleted = true;
    regRow.forceCompletedType = inspection.condition;
    regRow.forceCompletedStatusLabel = inspection.targetStatusLabel;
    regRow.forceCompletedPreviousStatus = inspection.previousStatus;
    regRow.forceCompletedAt = opts.nowWib;
    regRow.forceCompletedBy = superAdminName;
    regRow.forceCompletedByEmail = superAdminEmail;
    regRow.forceCompletedReason = cleanReason;
    regRow.forceCompletedSnapshot = snapshot;
    regRow.sjCompleted = true;
    regRow.sjCompletionType = 'ADMINISTRATIVE';
    regRow.sjCompletionLabel = inspection.targetStatusLabel;
    regRow.sjCompletionReason = cleanReason;
    regRow.sjCompletedAt = opts.nowWib;
    regRow.sjCompletedBy = superAdminName;
    regRow.sjCompletedByEmail = superAdminEmail;
    regRow.sjCompletedRole = 'super_admin';
    if (String(warehouseId).toLowerCase() === 'gp1' && isObj(regRow.gp1Packing) && Number(regRow.gp1Packing.qty) > 0) {
      regRow.gp1Packing = { ...regRow.gp1Packing, done: true };
    }
    regRow.updated_at = opts.nowWib;
    regRow.updated_by = superAdminName;
    updatedRegisterLines++;
  }

  // 2. For Conditions A (ALREADY_RECEIVED) and C (PARTIAL_RECEIPT):
  //    Close pending flag on ALREADY-EXISTING linked Barang Masuk rows ONLY.
  //    NEVER create new Barang Masuk rows and NEVER change row.qty!
  //    For Condition B (WITHOUT_RECEIPT): touch ZERO Barang Masuk rows.
  let reconciledReceiptsCount = 0;
  if (inspection.condition === 'ALREADY_RECEIVED' || inspection.condition === 'PARTIAL_RECEIPT') {
    for (const entry of analysis.matchedMasukRowMap.values()) {
      const rec = entry.row;
      if (isReceiptDone(rec)) continue;
      if (entry.canLinkHeader) {
        rec.noDoc = inspection.sjNumber;
        rec.sjNumber = inspection.sjNumber;
        if (entry.poNumber) {
          rec.poNumber = entry.poNumber;
          if (!rec.po_delivery_number) rec.po_delivery_number = entry.poNumber;
        }
        if (entry.arrivalId) rec.arrivalId = entry.arrivalId;
        if (entry.inboundLineId) rec.inboundLineId = entry.inboundLineId;
      }
      // Keep original rec.qty strictly untouched; inboundQty mirrors existing actual qty only
      rec.ancanthoDone = true;
      rec.ancanthoBy = superAdminName;
      rec.ancanthoAt = opts.nowWib;
      rec.forceCompletedAdminOverride = true;
      rec.forceCompletedType = inspection.condition;
      rec.forceCompletedReason = cleanReason;
      rec.sjApprovalDocument = inspection.sjNumber;
      rec.sjApprovalDate = inspection.tgl;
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
      rec.updated_by = superAdminName;
      reconciledReceiptsCount++;
    }
  }

  // 3. Enforce strict mathematical stock invariance BEFORE recording audit log
  const activeMasukAfter = (Array.isArray(whData.masuk) ? whData.masuk : []).filter(
    (r): r is Record<string, unknown> => isObj(r) && !r.deleted_at
  );
  const masukTotalQtyAfter = activeMasukAfter.reduce((sum, r) => sum + Number(r.qty || 0), 0);
  if (activeMasukAfter.length !== masukCountBefore || masukTotalQtyAfter !== masukTotalQtyBefore) {
    throw new Error('Pelanggaran invarian stok: Paksa Selesaikan tidak boleh menambah atau mengubah stok.');
  }

  // 4. Append mandatory comprehensive audit log entry (all 11 required fields)
  if (!Array.isArray(whData.auditLogs)) whData.auditLogs = [];
  const poLabel = inspection.poNumbers.join(', ') || '-';
  const summaryNote =
    inspection.condition === 'WITHOUT_RECEIPT'
      ? `Paksa Selesaikan SJ ${inspection.sjNumber} (PO: ${poLabel}) — Tanpa Penerimaan (Qty SJ ${inspection.qtySj}, Diterima 0, Belum Diterima ${inspection.qtyUnreceived}) · Alasan: ${cleanReason}`
      : inspection.condition === 'PARTIAL_RECEIPT'
        ? `Paksa Selesaikan SJ ${inspection.sjNumber} (PO: ${poLabel}) — Penerimaan Parsial (Qty SJ ${inspection.qtySj}, Diterima ${inspection.qtyReceived}, Belum Diterima ${inspection.qtyUnreceived}) · Alasan: ${cleanReason}`
        : `Paksa Selesaikan SJ ${inspection.sjNumber} (PO: ${poLabel}) — Sudah Diterima (Qty SJ ${inspection.qtySj}, Diterima ${inspection.qtyReceived}, Belum Diterima 0) · Alasan: ${cleanReason}`;

  (whData.auditLogs as unknown[]).push({
    id: `aud_fc_${opts.nowMs}_${Math.random().toString(36).slice(2, 8)}`,
    module: 'SURAT_JALAN',
    action: 'FORCE_COMPLETE_ADMIN',
    entity_id: docKey,
    entity_label: inspection.sjNumber,
    actor: superAdminName,
    timestamp_wib: opts.nowWib,
    created_at: opts.nowWib,
    summary: summaryNote,
    before: {
      status: inspection.previousStatus,
      forceCompleted: false,
      qtyPo: inspection.qtyPo,
      qtySj: inspection.qtySj,
      qtyReceived: inspection.qtyReceived,
      qtyUnreceived: inspection.qtyUnreceived,
    },
    after: {
      idempotencyKey: opts.idempotencyKey,
      poNumbers: inspection.poNumbers,
      poNumberText: poLabel,
      sjNumber: inspection.sjNumber,
      docKey,
      tgl: inspection.tgl,
      vehiclePlate: inspection.vehiclePlate,
      supplier: inspection.supplier,
      previousStatus: inspection.previousStatus,
      newStatus: inspection.targetStatusCode,
      newStatusLabel: inspection.targetStatusLabel,
      condition: inspection.condition,
      qtyPo: inspection.qtyPo,
      qtySj: inspection.qtySj,
      qtyReceived: inspection.qtyReceived,
      qtyUnreceived: inspection.qtyUnreceived,
      receiptCount: inspection.verifiedReceipts.length,
      receiptIds: snapshot.receiptIds,
      withoutReceiptRecorded: snapshot.withoutReceiptRecorded,
      partialReceiptRecorded: snapshot.partialReceiptRecorded,
      reconciledReceiptsCount,
      stockChanged: false,
      newReceiptsCreated: 0,
      superAdminName,
      superAdminEmail,
      actionAtWib: opts.nowWib,
      actionAtIso,
      reason: cleanReason,
    },
  });

  return {
    ok: true,
    warehouseId,
    docKey,
    snapshot,
    updatedRegisterLines,
    reconciledReceiptsCount,
    stockChanged: false,
    newReceiptsCreated: 0,
  };
}

import { datedKey, documentNumber } from './documentDates.js';
import { getAllSuppliers, normalizeSupplierName } from './suratJalan.js';
import {
  analyzeWarehouseSuratJalan,
  inspectSuratJalanForCompletion,
  type SuratJalanCompletionInspection,
} from './suratJalanCompletion.js';
import {
  validateVehicleArrivalDraft,
  type VehicleArrivalDraftInput,
} from './vehicleArrival.js';
import { normBarcode, normSku, parseDate } from '../utils/format.js';

export interface SjLineHistoryRecord {
  at: string;
  by: string;
  email?: string;
  role?: 'admin' | 'super_admin';
  action: 'ADD_LINE' | 'EDIT_QTY' | 'DELETE_LINE';
  poNumber: string;
  sku: string;
  oldQty: number | null;
  newQty: number | null;
  reason?: string;
}

export interface AddLineToSjOptions {
  docKey: string;
  arrivalId?: string;
  poNumber: string;
  sku: string;
  barcode?: string;
  nama?: string;
  docQty?: number | null;
  productNote?: string;
  reason?: string;
  actorName: string;
  actorEmail: string;
  actorRole: 'admin' | 'super_admin';
  idempotencyKey: string;
  nowWib: string;
  nowMs: number;
}

export type AddLineToSjResult =
  | {
      ok: true;
      idempotentReplay?: boolean;
      warehouseId: string;
      lineId: string;
      arrivalId: string;
      receivingId: string;
      sjNumber: string;
      poNumber: string;
      sku: string;
      nama: string;
      docQty: number;
      dataIncomplete: boolean;
      supplierConflictWarning?: string;
      inspection: SuratJalanCompletionInspection | null;
      stockChanged: false;
      newReceiptsCreated: 0;
    }
  | {
      ok: false;
      status: number;
      error: string;
      code?: 'DUPLICATE_PO_SKU' | 'ALREADY_COMPLETED' | 'INVALID_INPUT';
      existingLineId?: string;
    };

export interface EditLineQtyPreview {
  lineId: string;
  sjNumber: string;
  poNumber: string;
  sku: string;
  nama: string;
  isLocked: boolean;
  requiresReason: boolean;
  before: {
    qtyDokumen: number;
    qtyAktual: number;
    selisih: number;
    lineStatusLabel: string;
    sjStatusLabel: string;
  };
  after: {
    qtyDokumen: number;
    qtyAktual: number;
    selisih: number;
    lineStatusLabel: string;
    sjStatusLabel: string;
    dataIncomplete: boolean;
  };
}

export interface EditLineQtyOptions {
  lineId: string;
  newDocQty: number | null;
  reason?: string;
  actorName: string;
  actorEmail: string;
  actorRole: 'admin' | 'super_admin';
  idempotencyKey: string;
  nowWib: string;
  nowMs: number;
}

export type EditLineQtyResult =
  | {
      ok: true;
      idempotentReplay?: boolean;
      warehouseId: string;
      lineId: string;
      sjNumber: string;
      poNumber: string;
      sku: string;
      oldQty: number;
      newQty: number;
      oldSelisih: number;
      newSelisih: number;
      oldStatusLabel: string;
      newStatusLabel: string;
      dataIncomplete: boolean;
      reason: string;
      inspection: SuratJalanCompletionInspection | null;
      stockChanged: false;
      newReceiptsCreated: 0;
    }
  | {
      ok: false;
      status: number;
      error: string;
    };

export interface DeleteLineOptions {
  lineId: string;
  reason?: string;
  actorName: string;
  actorEmail: string;
  actorRole: 'admin' | 'super_admin';
  idempotencyKey: string;
  nowWib: string;
  nowMs: number;
}

export type DeleteLineResult =
  | {
      ok: true;
      idempotentReplay?: boolean;
      warehouseId: string;
      lineId: string;
      sjNumber: string;
      poNumber: string;
      sku: string;
      unlinkedReceiptIds: string[];
      unlinkedQty: number;
      remainingLinesInSj: number;
      reason: string;
      inspection: SuratJalanCompletionInspection | null;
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

function isRegisterLineClosed(row: Record<string, unknown>): boolean {
  return row.forceCompleted === true || row.sjCompleted === true;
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
  const aid = String(row.arrivalId ?? row.receivingId ?? '').trim();
  if (aid) return aid;
  const tgl = parseDate(row.tgl) || String(row.tgl ?? '').trim() || 'TANPA-TGL';
  const plate = normPlate(row.vehicle_plate_number || row.noPlat || '') || 'TANPA-PLAT';
  return `legacy|${tgl}|${plate}`;
}

function stableShortHash(input: string): string {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36).toUpperCase().padStart(5, '0').slice(-5);
}

/**
 * Determine whether mutations on this SJ require an explicit audit reason:
 * - Draft SJ (`isAutoDraft === true` or `draftStatus === 'DRAFT_AUTO' | 'DATA_BELUM_LENGKAP'`)
 *   may be edited freely while still in draft.
 * - Any submitted operational SJ requires an explicit reason (min 5 characters) for qty edits / deletions.
 */
export function sjRequiresEditReason(sjRows: Record<string, unknown>[]): boolean {
  if (!sjRows.length) return false;
  const isDraftOnly = sjRows.every(
    (r) =>
      r.isAutoDraft === true ||
      r.draftStatus === 'DRAFT_AUTO' ||
      r.draftStatus === 'DATA_BELUM_LENGKAP'
  );
  return !isDraftOnly;
}

export function formatLineStatusIndonesian(qtyDokumen: number, qtyAktual: number, isClosed = false): string {
  if (isClosed) return 'Selesai';
  if (!(qtyDokumen > 0)) return 'Data Belum Lengkap';
  if (qtyAktual <= 0) return 'Belum Diterima';
  if (qtyAktual === qtyDokumen) return 'Cocok';
  if (qtyAktual < qtyDokumen) return `Kurang ${qtyDokumen - qtyAktual}`;
  return `Lebih ${qtyAktual - qtyDokumen}`;
}

function captureStockBaseline(whData: Record<string, unknown>) {
  const activeMasuk = (Array.isArray(whData.masuk) ? whData.masuk : []).filter(
    (r): r is Record<string, unknown> => isObj(r) && !r.deleted_at
  );
  const perId = new Map<string, { qty: number; sku: string; lok: string; done: unknown }>();
  let totalQty = 0;
  for (const m of activeMasuk) {
    const qty = Number(m.qty || 0);
    totalQty += qty;
    const id = String(m.id ?? '');
    if (id) {
      perId.set(id, {
        qty,
        sku: normSku(m.sku || m.barcode),
        lok: String(m.lok ?? ''),
        done: m.ancanthoDone,
      });
    }
  }
  return { count: activeMasuk.length, totalQty, perId };
}

function assertStockUnchanged(
  whData: Record<string, unknown>,
  baseline: ReturnType<typeof captureStockBaseline>,
  context: string
): void {
  const after = captureStockBaseline(whData);
  if (after.count !== baseline.count || after.totalQty !== baseline.totalQty) {
    throw new Error(`Pelanggaran invarian stok pada ${context}: jumlah atau total Qty Barang Masuk berubah.`);
  }
  for (const [id, base] of baseline.perId.entries()) {
    const cur = after.perId.get(id);
    if (!cur || cur.qty !== base.qty || cur.sku !== base.sku || cur.lok !== base.lok || cur.done !== base.done) {
      throw new Error(`Pelanggaran invarian stok pada ${context} (transaksi ${id}): data fisik tidak boleh berubah.`);
    }
  }
}

function appendLineHistory(row: Record<string, unknown>, entry: SjLineHistoryRecord): void {
  const prev = Array.isArray(row.lineHistory) ? [...(row.lineHistory as unknown[])] : [];
  prev.unshift(entry);
  row.lineHistory = prev.slice(0, 50);
}

/**
 * Pure before -> after preview for editing Qty Dokumen SJ on an existing line.
 */
export function previewEditSuratJalanLineQty(
  whData: Record<string, unknown>,
  warehouseId: string,
  lineId: string,
  proposedDocQty: number | null
): EditLineQtyPreview | null {
  const activeReg = (Array.isArray(whData.inboundRegister) ? whData.inboundRegister : []).filter(
    (r): r is Record<string, unknown> => isObj(r) && !r.deleted_at
  );
  const row = activeReg.find((r) => String(r.id ?? '') === lineId);
  if (!row) return null;

  const dk = datedKey(row);
  const arrKey = getArrivalKey(row);
  const sjRows = activeReg.filter((r) => datedKey(r) === dk && getArrivalKey(r) === arrKey);
  const inspBefore = inspectSuratJalanForCompletion(whData, warehouseId, dk, arrKey);
  if (!inspBefore) return null;

  const lineBefore = inspBefore.lines.find((l) => l.lineId === lineId);
  const qtyAktual = lineBefore ? lineBefore.qtyAktual : 0;
  const oldQty = Number(row.qty || 0);
  const nextQty = proposedDocQty === null || proposedDocQty === undefined || Number(proposedDocQty) <= 0
    ? 0
    : Math.floor(Number(proposedDocQty));

  const isLocked = inspBefore.alreadyClosed || isRegisterLineClosed(row);

  // Simulate post-edit status cleanly on shallow-cloned inboundRegister only
  const simWh: Record<string, unknown> = {
    ...whData,
    inboundRegister: activeReg.map((r) => {
      if (String(r.id ?? '') !== lineId) return r;
      const clone: Record<string, unknown> = { ...r, qty: nextQty };
      if (nextQty <= 0) {
        clone.dataIncomplete = true;
        clone.missingFields = [...new Set([...(Array.isArray(r.missingFields) ? (r.missingFields as string[]) : []), 'Qty Dokumen SJ'])];
      } else {
        delete clone.dataIncomplete;
        if (Array.isArray(r.missingFields)) {
          const rest = (r.missingFields as string[]).filter((f) => f !== 'Qty Dokumen SJ');
          if (rest.length) clone.missingFields = rest;
          else delete clone.missingFields;
        }
      }
      return clone;
    }),
  };
  const inspAfter = inspectSuratJalanForCompletion(simWh, warehouseId, dk, arrKey);

  return {
    lineId,
    sjNumber: getLineSj(row),
    poNumber: getLinePo(row),
    sku: normSku(row.sku || row.barcode),
    nama: String(row.nama || row.sku || ''),
    isLocked,
    requiresReason: sjRequiresEditReason(sjRows),
    before: {
      qtyDokumen: oldQty,
      qtyAktual,
      selisih: qtyAktual - oldQty,
      lineStatusLabel: formatLineStatusIndonesian(oldQty, qtyAktual, isLocked),
      sjStatusLabel: inspBefore.readinessLabel,
    },
    after: {
      qtyDokumen: nextQty,
      qtyAktual,
      selisih: qtyAktual - nextQty,
      lineStatusLabel: formatLineStatusIndonesian(nextQty, qtyAktual, isLocked),
      sjStatusLabel: inspAfter ? inspAfter.readinessLabel : inspBefore.readinessLabel,
      dataIncomplete: nextQty <= 0,
    },
  };
}

/**
 * Fitur 1: Add a new product line (PO + SKU + optional Qty Dokumen) to an existing open Surat Jalan.
 * Rejects duplicate (PO + SKU) inside the same SJ, rejects closed/Selesai SJs, never alters stock.
 */
export function executeAddLineToSuratJalan(
  whData: Record<string, unknown>,
  warehouseId: string,
  opts: AddLineToSjOptions
): AddLineToSjResult {
  const existingLogs = Array.isArray(whData.auditLogs) ? whData.auditLogs : [];
  const replay = existingLogs.find(
    (entry) =>
      isObj(entry) &&
      entry.action === 'SJ_ADD_LINE' &&
      isObj(entry.after) &&
      entry.after.idempotencyKey === opts.idempotencyKey
  );
  if (isObj(replay) && isObj(replay.after)) {
    const a = replay.after;
    return {
      ok: true,
      idempotentReplay: true,
      warehouseId,
      lineId: String(a.lineId || ''),
      arrivalId: String(a.arrivalId || ''),
      receivingId: String(a.receivingId || a.arrivalId || ''),
      sjNumber: String(a.sjNumber || ''),
      poNumber: String(a.poNumber || ''),
      sku: String(a.sku || ''),
      nama: String(a.nama || ''),
      docQty: Number(a.docQty || 0),
      dataIncomplete: Boolean(a.dataIncomplete),
      ...(a.supplierConflictWarning ? { supplierConflictWarning: String(a.supplierConflictWarning) } : {}),
      inspection: inspectSuratJalanForCompletion(whData, warehouseId, opts.docKey, opts.arrivalId),
      stockChanged: false,
      newReceiptsCreated: 0,
    };
  }

  if (!Array.isArray(whData.inboundRegister)) whData.inboundRegister = [];
  const activeReg = (whData.inboundRegister as unknown[]).filter(
    (r): r is Record<string, unknown> => isObj(r) && !r.deleted_at
  );
  const cleanArr = String(opts.arrivalId ?? '').trim();
  const sjRows = activeReg.filter((r) => {
    if (datedKey(r) !== opts.docKey) return false;
    if (cleanArr && getArrivalKey(r) !== cleanArr) return false;
    return true;
  });
  if (!sjRows.length) {
    return { ok: false, status: 404, error: 'Dokumen Surat Jalan tidak ditemukan pada gudang ini.' };
  }

  const first = sjRows[0];
  const arrKey = getArrivalKey(first);
  const inspBefore = inspectSuratJalanForCompletion(whData, warehouseId, opts.docKey, arrKey);
  if (!inspBefore) {
    return { ok: false, status: 404, error: 'Dokumen Surat Jalan tidak ditemukan.' };
  }
  if (inspBefore.alreadyClosed || sjRows.some(isRegisterLineClosed)) {
    return {
      ok: false,
      status: 409,
      code: 'ALREADY_COMPLETED',
      error: `Surat Jalan ${inspBefore.sjNumber} sudah Selesai dan terkunci. Tidak dapat menambah barang.`,
    };
  }

  const poNumber = normRef(opts.poNumber);
  if (!poNumber) {
    return { ok: false, status: 400, code: 'INVALID_INPUT', error: 'Nomor PO wajib diisi.' };
  }

  const rawCode = String(opts.sku || opts.barcode || '').trim();
  if (!rawCode) {
    return { ok: false, status: 400, code: 'INVALID_INPUT', error: 'SKU atau Barcode produk wajib dipilih.' };
  }

  const activeMaster = (Array.isArray(whData.master) ? whData.master : []).filter(
    (m): m is Record<string, unknown> => isObj(m) && !m.deleted_at
  );
  let resolvedSku = normSku(opts.sku || rawCode);
  let resolvedBarcode = normBarcode(opts.barcode || '');
  let resolvedNama = String(opts.nama || '').trim();
  if (activeMaster.length > 0) {
    const hit = activeMaster.find(
      (m) =>
        normSku(m.sku) === normSku(rawCode) ||
        (normBarcode(rawCode) && normBarcode(m.barcode) === normBarcode(rawCode))
    );
    if (!hit) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_INPUT',
        error: `Produk "${rawCode}" tidak ditemukan di Master Barang.`,
      };
    }
    resolvedSku = normSku(hit.sku);
    resolvedBarcode = normBarcode(hit.barcode || resolvedBarcode);
    resolvedNama = String(hit.nama || resolvedNama || resolvedSku).trim();
  } else {
    resolvedNama = resolvedNama || resolvedSku;
  }

  // Strict duplicate PO + SKU rejection inside the same SJ
  const duplicateRow = sjRows.find(
    (r) => getLinePo(r) === poNumber && normSku(r.sku || r.barcode) === resolvedSku
  );
  if (duplicateRow) {
    return {
      ok: false,
      status: 409,
      code: 'DUPLICATE_PO_SKU',
      existingLineId: String(duplicateRow.id ?? ''),
      error: `Kombinasi PO ${poNumber} dan SKU ${resolvedSku} sudah ada di Surat Jalan ini. Gunakan tombol Edit pada baris tersebut untuk mengubah Qty Dokumen.`,
    };
  }

  // Validate docQty (integer >= 1, OR empty/0 -> Data Belum Lengkap)
  const rawQty = opts.docQty;
  let docQty = 0;
  if (rawQty !== undefined && rawQty !== null && String(rawQty) !== '') {
    const n = Number(rawQty);
    if (!Number.isSafeInteger(n) || n < 0) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_INPUT',
        error: 'Qty Dokumen harus berupa bilangan bulat minimal 1 (atau dikosongkan untuk Data Belum Lengkap).',
      };
    }
    docQty = n;
  }
  const dataIncomplete = docQty <= 0;

  const cleanReason = String(opts.reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 500);
  if (sjRequiresEditReason(sjRows) && cleanReason.length < 5) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_INPUT',
      error: 'Penambahan barang pada Surat Jalan yang sudah tersimpan wajib disertai alasan (minimal 5 karakter).',
    };
  }

  const baseline = captureStockBaseline(whData);
  const actorName = String(opts.actorName || opts.actorEmail || 'Admin').trim().slice(0, 120);
  const actorEmail = String(opts.actorEmail || '').trim().slice(0, 160);
  const arrivalId = String(first.arrivalId || first.receivingId || '').trim();
  const receivingId = String(first.receivingId || first.arrivalId || inspBefore.receivingId).trim();
  const sjNumber = getLineSj(first);
  const lineId = `sj_add_${opts.nowMs.toString(36)}_${stableShortHash(`${warehouseId}|${arrKey}|${sjNumber}|${poNumber}|${resolvedSku}`)}`;

  const newLine: Record<string, unknown> = {
    id: lineId,
    ...(arrivalId ? { arrivalId } : {}),
    ...(receivingId ? { receivingId } : {}),
    ...(first.arrivalTime ? { arrivalTime: String(first.arrivalTime) } : {}),
    sjNumber,
    poNumber,
    tgl: String(first.tgl || inspBefore.tgl),
    supplier: String(first.supplier || ''),
    noDoc: String(first.noDoc || sjNumber),
    po_delivery_number: poNumber,
    vehicle_plate_number: String(first.vehicle_plate_number || first.noPlat || ''),
    driver_name: String(first.driver_name || first.driver || ''),
    driver: String(first.driver || first.driver_name || ''),
    noPlat: String(first.noPlat || first.vehicle_plate_number || ''),
    barcode: resolvedBarcode,
    sku: resolvedSku,
    nama: resolvedNama,
    exp: '',
    qty: docQty,
    ...(opts.productNote ? { productNote: String(opts.productNote).trim().slice(0, 500) } : {}),
    ...(first.ket ? { ket: String(first.ket) } : {}),
    ...(dataIncomplete ? { dataIncomplete: true, missingFields: ['Qty Dokumen SJ'] } : {}),
    tx_at: opts.nowWib,
    created_at: opts.nowWib,
    created_by: actorName,
    updated_at: opts.nowWib,
    updated_by: actorName,
    lineHistory: [
      {
        at: opts.nowWib,
        by: actorName,
        email: actorEmail,
        role: opts.actorRole,
        action: 'ADD_LINE',
        poNumber,
        sku: resolvedSku,
        oldQty: null,
        newQty: docQty,
        ...(cleanReason ? { reason: cleanReason } : {}),
      },
    ],
  };

  (whData.inboundRegister as unknown[]).push(newLine);

  // Enforce mathematical stock invariance
  assertStockUnchanged(whData, baseline, 'Tambah Barang ke SJ');

  // Re-run matching & reconciliation automatically
  const inspAfter = inspectSuratJalanForCompletion(whData, warehouseId, opts.docKey, arrKey);
  const supBlocker = inspAfter?.blockers.find((b) => b.code === 'SUPPLIER_MISMATCH');
  const supplierConflictWarning = supBlocker
    ? `Peringatan: ${supBlocker.message} Supplier tidak diubah otomatis dan Selesaikan Penerimaan diblokir sampai diperiksa.`
    : undefined;

  if (!Array.isArray(whData.auditLogs)) whData.auditLogs = [];
  (whData.auditLogs as unknown[]).push({
    id: `aud_addln_${opts.nowMs}_${stableShortHash(lineId)}`,
    module: 'SURAT_JALAN',
    action: 'SJ_ADD_LINE',
    entity_id: lineId,
    entity_label: `${receivingId} · ${sjNumber} · ${resolvedSku}`,
    actor: actorName,
    actor_email: actorEmail,
    actor_role: opts.actorRole,
    timestamp_wib: opts.nowWib,
    created_at: opts.nowWib,
    summary:
      `Tambah barang ke SJ ${sjNumber} (PO ${poNumber}): ${resolvedSku} (${resolvedNama}) · Qty Dokumen: ${docQty > 0 ? docQty + ' PCS' : 'Belum Diisi (Data Belum Lengkap)'}` +
      (cleanReason ? ` · Alasan: ${cleanReason}` : ''),
    before: {
      totalSku: inspBefore.totalSku,
      qtySj: inspBefore.qtySj,
      selisih: inspBefore.selisih,
      status: inspBefore.readinessLabel,
    },
    after: {
      idempotencyKey: opts.idempotencyKey,
      lineId,
      arrivalId,
      receivingId,
      sjNumber,
      poNumber,
      sku: resolvedSku,
      nama: resolvedNama,
      docQty,
      dataIncomplete,
      reason: cleanReason,
      totalSku: inspAfter?.totalSku ?? inspBefore.totalSku + 1,
      qtySj: inspAfter?.qtySj ?? inspBefore.qtySj + docQty,
      qtyAktual: inspAfter?.qtyAktual ?? inspBefore.qtyAktual,
      selisih: inspAfter?.selisih ?? 0,
      status: inspAfter?.readinessLabel ?? '',
      ...(supplierConflictWarning ? { supplierConflictWarning } : {}),
      stockChanged: false,
      newReceiptsCreated: 0,
    },
  });

  return {
    ok: true,
    warehouseId,
    lineId,
    arrivalId,
    receivingId,
    sjNumber,
    poNumber,
    sku: resolvedSku,
    nama: resolvedNama,
    docQty,
    dataIncomplete,
    ...(supplierConflictWarning ? { supplierConflictWarning } : {}),
    inspection: inspAfter,
    stockChanged: false,
    newReceiptsCreated: 0,
  };
}

/**
 * Fitur 2: Edit ONLY Qty Dokumen SJ on an open line (NEVER edits physical Qty Aktual or stock).
 * Validates integer >= 1 (or 0/null -> Data Belum Lengkap), enforces mandatory reason after submit,
 * records lineHistory + audit log, and recalculates variance & status.
 */
export function executeEditSuratJalanLineQty(
  whData: Record<string, unknown>,
  warehouseId: string,
  opts: EditLineQtyOptions
): EditLineQtyResult {
  const existingLogs = Array.isArray(whData.auditLogs) ? whData.auditLogs : [];
  const replay = existingLogs.find(
    (entry) =>
      isObj(entry) &&
      entry.action === 'SJ_EDIT_QTY' &&
      isObj(entry.after) &&
      entry.after.idempotencyKey === opts.idempotencyKey
  );
  if (isObj(replay) && isObj(replay.after)) {
    const a = replay.after;
    return {
      ok: true,
      idempotentReplay: true,
      warehouseId,
      lineId: String(a.lineId || opts.lineId),
      sjNumber: String(a.sjNumber || ''),
      poNumber: String(a.poNumber || ''),
      sku: String(a.sku || ''),
      oldQty: Number(a.oldQty || 0),
      newQty: Number(a.newQty || 0),
      oldSelisih: Number(a.oldSelisih || 0),
      newSelisih: Number(a.newSelisih || 0),
      oldStatusLabel: String(a.oldStatusLabel || ''),
      newStatusLabel: String(a.newStatusLabel || ''),
      dataIncomplete: Boolean(a.dataIncomplete),
      reason: String(a.reason || ''),
      inspection: null,
      stockChanged: false,
      newReceiptsCreated: 0,
    };
  }

  const activeReg = (Array.isArray(whData.inboundRegister) ? whData.inboundRegister : []).filter(
    (r): r is Record<string, unknown> => isObj(r) && !r.deleted_at
  );
  const row = activeReg.find((r) => String(r.id ?? '') === opts.lineId);
  if (!row) {
    return { ok: false, status: 404, error: 'Baris barang pada Surat Jalan tidak ditemukan.' };
  }

  const dk = datedKey(row);
  const arrKey = getArrivalKey(row);
  const sjRows = activeReg.filter((r) => datedKey(r) === dk && getArrivalKey(r) === arrKey);
  const inspBefore = inspectSuratJalanForCompletion(whData, warehouseId, dk, arrKey);
  if (!inspBefore) {
    return { ok: false, status: 404, error: 'Dokumen Surat Jalan tidak ditemukan.' };
  }
  if (inspBefore.alreadyClosed || isRegisterLineClosed(row) || sjRows.some(isRegisterLineClosed)) {
    return {
      ok: false,
      status: 409,
      error: `Surat Jalan ${inspBefore.sjNumber} sudah Selesai dan terkunci. Qty Dokumen tidak dapat diubah.`,
    };
  }

  // Validate newDocQty: null/0 = Data Belum Lengkap, or integer >= 1
  let nextQty = 0;
  if (opts.newDocQty !== null && opts.newDocQty !== undefined && String(opts.newDocQty) !== '') {
    const n = Number(opts.newDocQty);
    if (!Number.isSafeInteger(n) || n < 0) {
      return {
        ok: false,
        status: 400,
        error: 'Qty Dokumen harus berupa bilangan bulat minimal 1 (atau kosong/0 untuk Data Belum Lengkap).',
      };
    }
    nextQty = n;
  }

  const oldQty = Number(row.qty || 0);
  if (nextQty === oldQty && Boolean(row.dataIncomplete) === (nextQty <= 0)) {
    return { ok: false, status: 400, error: 'Qty Dokumen tidak berubah.' };
  }

  const cleanReason = String(opts.reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 500);
  if (sjRequiresEditReason(sjRows) && cleanReason.length < 5) {
    return {
      ok: false,
      status: 400,
      error: 'Perubahan Qty Dokumen pada Surat Jalan yang sudah tersimpan wajib disertai alasan (minimal 5 karakter).',
    };
  }

  const baseline = captureStockBaseline(whData);
  const lineBefore = inspBefore.lines.find((l) => l.lineId === opts.lineId);
  const qtyAktual = lineBefore ? lineBefore.qtyAktual : 0;
  const oldSelisih = qtyAktual - oldQty;
  const oldStatusLabel = formatLineStatusIndonesian(oldQty, qtyAktual, false);
  const actorName = String(opts.actorName || opts.actorEmail || 'Admin').trim().slice(0, 120);
  const actorEmail = String(opts.actorEmail || '').trim().slice(0, 160);
  const sjNumber = getLineSj(row);
  const poNumber = getLinePo(row);
  const sku = normSku(row.sku || row.barcode);

  // Update ONLY Qty Dokumen SJ & completeness flags (NEVER touch masuk[])
  row.qty = nextQty;
  const dataIncomplete = nextQty <= 0;
  if (dataIncomplete) {
    row.dataIncomplete = true;
    const prevMissing = Array.isArray(row.missingFields) ? (row.missingFields as string[]) : [];
    row.missingFields = [...new Set([...prevMissing, 'Qty Dokumen SJ'])];
    if (row.isAutoDraft === true) row.draftStatus = 'DATA_BELUM_LENGKAP';
  } else {
    delete row.dataIncomplete;
    if (Array.isArray(row.missingFields)) {
      const rest = (row.missingFields as string[]).filter((f) => f !== 'Qty Dokumen SJ');
      if (rest.length) row.missingFields = rest;
      else delete row.missingFields;
    }
    if (row.draftStatus === 'DATA_BELUM_LENGKAP') {
      row.draftStatus = 'MANUAL';
    }
  }
  row.updated_at = opts.nowWib;
  row.updated_by = actorName;

  appendLineHistory(row, {
    at: opts.nowWib,
    by: actorName,
    email: actorEmail,
    role: opts.actorRole,
    action: 'EDIT_QTY',
    poNumber,
    sku,
    oldQty,
    newQty: nextQty,
    ...(cleanReason ? { reason: cleanReason } : {}),
  });

  assertStockUnchanged(whData, baseline, 'Edit Qty Dokumen SJ');

  const inspAfter = inspectSuratJalanForCompletion(whData, warehouseId, dk, arrKey);
  const newSelisih = qtyAktual - nextQty;
  const newStatusLabel = formatLineStatusIndonesian(nextQty, qtyAktual, false);

  if (!Array.isArray(whData.auditLogs)) whData.auditLogs = [];
  (whData.auditLogs as unknown[]).push({
    id: `aud_edqty_${opts.nowMs}_${stableShortHash(opts.lineId)}`,
    module: 'SURAT_JALAN',
    action: 'SJ_EDIT_QTY',
    entity_id: opts.lineId,
    entity_label: `${inspBefore.receivingId} · ${sjNumber} · ${sku}`,
    actor: actorName,
    actor_email: actorEmail,
    actor_role: opts.actorRole,
    timestamp_wib: opts.nowWib,
    created_at: opts.nowWib,
    summary:
      `Ubah Qty Dokumen SJ ${sjNumber} (PO ${poNumber} · SKU ${sku}): ${oldQty} → ${nextQty} PCS (${oldStatusLabel} → ${newStatusLabel})` +
      (cleanReason ? ` · Alasan: ${cleanReason}` : ''),
    before: {
      qtyDokumen: oldQty,
      qtyAktual,
      selisih: oldSelisih,
      lineStatusLabel: oldStatusLabel,
      sjStatusLabel: inspBefore.readinessLabel,
    },
    after: {
      idempotencyKey: opts.idempotencyKey,
      lineId: opts.lineId,
      receivingId: inspBefore.receivingId,
      sjNumber,
      poNumber,
      sku,
      oldQty,
      newQty: nextQty,
      qtyAktual,
      oldSelisih,
      newSelisih,
      oldStatusLabel,
      newStatusLabel,
      sjStatusLabel: inspAfter?.readinessLabel ?? '',
      dataIncomplete,
      reason: cleanReason,
      stockChanged: false,
      newReceiptsCreated: 0,
    },
  });

  return {
    ok: true,
    warehouseId,
    lineId: opts.lineId,
    sjNumber,
    poNumber,
    sku,
    oldQty,
    newQty: nextQty,
    oldSelisih,
    newSelisih,
    oldStatusLabel,
    newStatusLabel,
    dataIncomplete,
    reason: cleanReason,
    inspection: inspAfter,
    stockChanged: false,
    newReceiptsCreated: 0,
  };
}

/**
 * Fitur 2: Delete a product line from an open SJ (soft delete).
 * Stock NEVER changes; any Barang Masuk linked to this line is cleanly unlinked so it returns
 * immediately to the "Barang Masuk Tanpa SJ" panel.
 */
export function executeDeleteSuratJalanLine(
  whData: Record<string, unknown>,
  warehouseId: string,
  opts: DeleteLineOptions
): DeleteLineResult {
  const existingLogs = Array.isArray(whData.auditLogs) ? whData.auditLogs : [];
  const replay = existingLogs.find(
    (entry) =>
      isObj(entry) &&
      entry.action === 'SJ_DELETE_LINE' &&
      isObj(entry.after) &&
      entry.after.idempotencyKey === opts.idempotencyKey
  );
  if (isObj(replay) && isObj(replay.after)) {
    const a = replay.after;
    return {
      ok: true,
      idempotentReplay: true,
      warehouseId,
      lineId: String(a.lineId || opts.lineId),
      sjNumber: String(a.sjNumber || ''),
      poNumber: String(a.poNumber || ''),
      sku: String(a.sku || ''),
      unlinkedReceiptIds: Array.isArray(a.unlinkedReceiptIds) ? a.unlinkedReceiptIds.map(String) : [],
      unlinkedQty: Number(a.unlinkedQty || 0),
      remainingLinesInSj: Number(a.remainingLinesInSj || 0),
      reason: String(a.reason || ''),
      inspection: null,
      stockChanged: false,
      newReceiptsCreated: 0,
    };
  }

  const activeReg = (Array.isArray(whData.inboundRegister) ? whData.inboundRegister : []).filter(
    (r): r is Record<string, unknown> => isObj(r) && !r.deleted_at
  );
  const row = activeReg.find((r) => String(r.id ?? '') === opts.lineId);
  if (!row) {
    return { ok: false, status: 404, error: 'Baris barang pada Surat Jalan tidak ditemukan.' };
  }

  const dk = datedKey(row);
  const arrKey = getArrivalKey(row);
  const sjRows = activeReg.filter((r) => datedKey(r) === dk && getArrivalKey(r) === arrKey);
  const inspBefore = inspectSuratJalanForCompletion(whData, warehouseId, dk, arrKey);
  if (!inspBefore) {
    return { ok: false, status: 404, error: 'Dokumen Surat Jalan tidak ditemukan.' };
  }
  if (inspBefore.alreadyClosed || isRegisterLineClosed(row) || sjRows.some(isRegisterLineClosed)) {
    return {
      ok: false,
      status: 409,
      error: `Surat Jalan ${inspBefore.sjNumber} sudah Selesai dan terkunci. Baris tidak dapat dihapus.`,
    };
  }

  if (isObj(row.gp1Packing) && Number(row.gp1Packing.qty || 0) > 0) {
    return {
      ok: false,
      status: 409,
      error: 'Hapus data Packingan GP1 pada baris ini terlebih dahulu sebelum menghapus baris barang.',
    };
  }

  const cleanReason = String(opts.reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 500);
  if (sjRequiresEditReason(sjRows) && cleanReason.length < 5) {
    return {
      ok: false,
      status: 400,
      error: 'Penghapusan baris pada Surat Jalan yang sudah tersimpan wajib disertai alasan (minimal 5 karakter).',
    };
  }

  const baseline = captureStockBaseline(whData);
  const analysisBefore = analyzeWarehouseSuratJalan(whData, warehouseId);
  const slotBefore = analysisBefore.lineById.get(opts.lineId);
  const actorName = String(opts.actorName || opts.actorEmail || 'Admin').trim().slice(0, 120);
  const actorEmail = String(opts.actorEmail || '').trim().slice(0, 160);
  const sjNumber = getLineSj(row);
  const poNumber = getLinePo(row);
  const sku = normSku(row.sku || row.barcode);
  const oldQty = Number(row.qty || 0);

  // Soft-delete the target register line
  row.deleted_at = opts.nowWib;
  row.deleted_by = actorName;
  row.updated_at = opts.nowWib;
  row.updated_by = actorName;
  appendLineHistory(row, {
    at: opts.nowWib,
    by: actorName,
    email: actorEmail,
    role: opts.actorRole,
    action: 'DELETE_LINE',
    poNumber,
    sku,
    oldQty,
    newQty: null,
    ...(cleanReason ? { reason: cleanReason } : {}),
  });

  // Unlink all non-done Barang Masuk rows associated with this deleted line so they cleanly return to "Barang Masuk Tanpa SJ"
  const activeMasuk = (Array.isArray(whData.masuk) ? whData.masuk : []).filter(
    (r): r is Record<string, unknown> => isObj(r) && !r.deleted_at
  );
  const unlinkedSet = new Set<string>();
  let unlinkedQty = 0;

  const candidateIdsToUnlink = new Set<string>();
  if (slotBefore) {
    for (const entry of slotBefore.receipts) {
      const rid = String(entry.row.id ?? '');
      if (rid) candidateIdsToUnlink.add(rid);
    }
  }
  for (const m of activeMasuk) {
    if (String(m.inboundLineId ?? '').trim() === opts.lineId) {
      const rid = String(m.id ?? '');
      if (rid) candidateIdsToUnlink.add(rid);
    }
  }

  // Check if any OTHER active line in the same SJ/arrival still carries the same SKU
  const otherSameSkuInSj = sjRows.some(
    (r) => String(r.id ?? '') !== opts.lineId && normSku(r.sku || r.barcode) === sku
  );

  for (const m of activeMasuk) {
    const rid = String(m.id ?? '');
    if (!rid || !candidateIdsToUnlink.has(rid)) continue;
    if (isReceiptDone(m)) continue; // Never mutate already-done historical rows
    if (otherSameSkuInSj && String(m.inboundLineId ?? '').trim() !== opts.lineId) continue;

    delete m.inboundLineId;
    delete m.arrivalId;
    delete m.receivingId;
    if (normRef(m.sjNumber) === sjNumber) delete m.sjNumber;
    if (documentNumber(m) === sjNumber) m.noDoc = '';
    if (normRef(m.poNumber) === poNumber) delete m.poNumber;
    if (normRef(m.po_delivery_number) === poNumber) delete m.po_delivery_number;
    m.reconciliationStatus = 'unlinked';
    delete m.reconciliationNote;
    m.updated_at = opts.nowWib;
    m.updated_by = actorName;

    unlinkedSet.add(rid);
    unlinkedQty += Number(m.qty || 0);
  }

  assertStockUnchanged(whData, baseline, 'Hapus Baris Barang SJ');

  const remainingLinesInSj = sjRows.length - 1;
  const inspAfter =
    remainingLinesInSj > 0 ? inspectSuratJalanForCompletion(whData, warehouseId, dk, arrKey) : null;

  if (!Array.isArray(whData.auditLogs)) whData.auditLogs = [];
  (whData.auditLogs as unknown[]).push({
    id: `aud_delln_${opts.nowMs}_${stableShortHash(opts.lineId)}`,
    module: 'SURAT_JALAN',
    action: 'SJ_DELETE_LINE',
    entity_id: opts.lineId,
    entity_label: `${inspBefore.receivingId} · ${sjNumber} · ${sku}`,
    actor: actorName,
    actor_email: actorEmail,
    actor_role: opts.actorRole,
    timestamp_wib: opts.nowWib,
    created_at: opts.nowWib,
    summary:
      `Hapus baris barang dari SJ ${sjNumber} (PO ${poNumber} · SKU ${sku} · Qty Dokumen ${oldQty} PCS)` +
      (unlinkedSet.size > 0
        ? ` · ${unlinkedSet.size} barang masuk (${unlinkedQty} PCS) dikembalikan ke panel Tanpa SJ tanpa ubah stok`
        : '') +
      (cleanReason ? ` · Alasan: ${cleanReason}` : ''),
    before: {
      lineId: opts.lineId,
      poNumber,
      sku,
      qtyDokumen: oldQty,
      status: inspBefore.readinessLabel,
    },
    after: {
      idempotencyKey: opts.idempotencyKey,
      lineId: opts.lineId,
      receivingId: inspBefore.receivingId,
      sjNumber,
      poNumber,
      sku,
      unlinkedReceiptIds: [...unlinkedSet],
      unlinkedQty,
      remainingLinesInSj,
      reason: cleanReason,
      stockChanged: false,
      newReceiptsCreated: 0,
    },
  });

  return {
    ok: true,
    warehouseId,
    lineId: opts.lineId,
    sjNumber,
    poNumber,
    sku,
    unlinkedReceiptIds: [...unlinkedSet],
    unlinkedQty,
    remainingLinesInSj,
    reason: cleanReason,
    inspection: inspAfter,
    stockChanged: false,
    newReceiptsCreated: 0,
  };
}

export interface SaveVehicleArrivalOptions {
  editingArrivalKey?: string;
  lockedSjNumbers?: string[];
  draft: VehicleArrivalDraftInput;
  actorName: string;
  actorEmail: string;
  actorRole: 'admin' | 'super_admin';
  idempotencyKey: string;
  nowWib: string;
  nowMs: number;
}

export type SaveVehicleArrivalResult =
  | {
      ok: true;
      idempotentReplay?: boolean;
      warehouseId: string;
      arrivalId: string;
      receivingId: string;
      isEditing: boolean;
      sjCount: number;
      poCount: number;
      lineCount: number;
      totalQty: number;
      stockChanged: false;
      newReceiptsCreated: 0;
    }
  | {
      ok: false;
      status: number;
      error: string;
    };

/**
 * Atomic Create or Update Vehicle Arrival (3-step wizard Save).
 * Guarantees clean RCV-YYYYMMDD-XXXXX IDs, preserves locked SJs, never mutates stock.
 */
export function executeSaveVehicleArrival(
  whData: Record<string, unknown>,
  warehouseId: string,
  opts: SaveVehicleArrivalOptions
): SaveVehicleArrivalResult {
  const existingLogs = Array.isArray(whData.auditLogs) ? whData.auditLogs : [];
  const replay = existingLogs.find(
    (entry) =>
      isObj(entry) &&
      (entry.action === 'CREATE_VEHICLE_ARRIVAL' || entry.action === 'UPDATE_VEHICLE_ARRIVAL') &&
      isObj(entry.after) &&
      entry.after.idempotencyKey === opts.idempotencyKey
  );
  if (isObj(replay) && isObj(replay.after)) {
    const a = replay.after;
    return {
      ok: true,
      idempotentReplay: true,
      warehouseId,
      arrivalId: String(a.arrivalId || a.receivingId || ''),
      receivingId: String(a.receivingId || a.arrivalId || ''),
      isEditing: replay.action === 'UPDATE_VEHICLE_ARRIVAL',
      sjCount: Number(a.sjCount || 0),
      poCount: Number(a.poCount || 0),
      lineCount: Number(a.lineCount || 0),
      totalQty: Number(a.totalQty || 0),
      stockChanged: false,
      newReceiptsCreated: 0,
    };
  }

  if (!Array.isArray(whData.inboundRegister)) whData.inboundRegister = [];
  if (!Array.isArray(whData.master)) whData.master = [];
  if (!Array.isArray(whData.masuk)) whData.masuk = [];

  const editKey = String(opts.editingArrivalKey || '').trim();
  const isEditing = Boolean(editKey);
  const lockedSet = new Set((opts.lockedSjNumbers || []).map((s) => normRef(s)).filter(Boolean));
  const actorName = String(opts.actorName || opts.draft.adminName || opts.actorEmail || 'Admin').trim().slice(0, 120);
  const actorEmail = String(opts.actorEmail || '').trim().slice(0, 160);

  const cleanDraft: VehicleArrivalDraftInput = {
    ...opts.draft,
    adminName: actorName,
    arrivalId: isEditing && !editKey.startsWith('legacy|') ? opts.draft.arrivalId || editKey : undefined,
    receivingId:
      opts.draft.receivingId && !String(opts.draft.receivingId).startsWith('legacy|')
        ? opts.draft.receivingId
        : undefined,
    arrivalTime: opts.draft.arrivalTime || `${opts.nowWib} WIB`,
  };

  const res = validateVehicleArrivalDraft(
    cleanDraft,
    whData.master as any[],
    whData.inboundRegister as any[],
    whData.masuk as any[]
  );
  if (res.ok === false) {
    return { ok: false, status: 400, error: res.error };
  }

  if (isEditing && lockedSet.size > 0) {
    const collision = res.records.find((r) => lockedSet.has(normRef(r.sjNumber || r.noDoc)));
    if (collision) {
      return {
        ok: false,
        status: 409,
        error: `No. SJ "${collision.sjNumber || collision.noDoc}" sudah Selesai dan terkunci.`,
      };
    }
  }

  const baseline = captureStockBaseline(whData);
  const regArr = whData.inboundRegister as Record<string, unknown>[];

  if (isEditing) {
    const nextById = new Map(res.records.map((r) => [r.id, r]));
    const placedIds = new Set<string>();
    for (let i = 0; i < regArr.length; i++) {
      const row = regArr[i];
      if (!isObj(row) || row.deleted_at || getArrivalKey(row) !== editKey) continue;
      const rowSj = normRef(row.sjNumber || row.noDoc || row.po_delivery_number);
      if (lockedSet.has(rowSj) || isRegisterLineClosed(row)) {
        if (!row.arrivalId || String(row.arrivalId).startsWith('legacy|')) {
          row.arrivalId = res.arrivalId;
          row.receivingId = res.arrivalId;
        }
        continue;
      }
      const rid = String(row.id || '');
      if (nextById.has(rid)) {
        const updatedRec = nextById.get(rid)! as unknown as Record<string, unknown>;
        if (Array.isArray(row.lineHistory)) updatedRec.lineHistory = row.lineHistory;
        regArr[i] = updatedRec;
        placedIds.add(rid);
      } else {
        row.deleted_at = opts.nowWib;
        row.deleted_by = actorName;
        row.updated_at = opts.nowWib;
        row.updated_by = actorName;
      }
    }
    for (const rec of res.records) {
      if (!placedIds.has(rec.id)) regArr.push(rec as unknown as Record<string, unknown>);
    }
  } else {
    for (const rec of res.records) {
      regArr.push(rec as unknown as Record<string, unknown>);
    }
  }

  if (!Array.isArray(whData.suppliers)) whData.suppliers = [];
  const existingSups = new Set(getAllSuppliers(whData));
  for (const rec of res.records) {
    const sn = normalizeSupplierName(rec.supplier);
    if (sn && !existingSups.has(sn)) {
      (whData.suppliers as string[]).push(sn);
      existingSups.add(sn);
    }
  }

  assertStockUnchanged(whData, baseline, isEditing ? 'Perbarui Kedatangan SJ' : 'Buat Kedatangan SJ');

  if (!Array.isArray(whData.auditLogs)) whData.auditLogs = [];
  (whData.auditLogs as unknown[]).push({
    id: `aud_arr_${opts.nowMs}_${stableShortHash(res.arrivalId)}`,
    module: 'SURAT_JALAN',
    action: isEditing ? 'UPDATE_VEHICLE_ARRIVAL' : 'CREATE_VEHICLE_ARRIVAL',
    entity_id: res.arrivalId,
    entity_label: `${res.arrivalId} · ${normPlate(cleanDraft.vehiclePlate)}`,
    actor: actorName,
    actor_email: actorEmail,
    actor_role: opts.actorRole,
    timestamp_wib: opts.nowWib,
    created_at: opts.nowWib,
    summary: `${isEditing ? 'Perbarui' : 'Catat'} kedatangan ${res.arrivalId} (${normPlate(cleanDraft.vehiclePlate)}: ${res.summary.sjCount} SJ, ${res.summary.poCount} PO, ${res.summary.totalQty} PCS)`,
    after: {
      idempotencyKey: opts.idempotencyKey,
      arrivalId: res.arrivalId,
      receivingId: res.arrivalId,
      plate: normPlate(cleanDraft.vehiclePlate),
      ...res.summary,
      stockChanged: false,
      newReceiptsCreated: 0,
    },
  });

  return {
    ok: true,
    warehouseId,
    arrivalId: res.arrivalId,
    receivingId: res.arrivalId,
    isEditing,
    sjCount: res.summary.sjCount,
    poCount: res.summary.poCount,
    lineCount: res.summary.lineCount,
    totalQty: res.summary.totalQty,
    stockChanged: false,
    newReceiptsCreated: 0,
  };
}

export interface DeleteVehicleArrivalOptions {
  arrivalKey: string;
  reason?: string;
  actorName: string;
  actorEmail: string;
  actorRole: 'admin' | 'super_admin';
  idempotencyKey: string;
  nowWib: string;
  nowMs: number;
}

export type DeleteVehicleArrivalResult =
  | {
      ok: true;
      idempotentReplay?: boolean;
      warehouseId: string;
      arrivalKey: string;
      deletedLinesCount: number;
      unlinkedReceiptIds: string[];
      unlinkedQty: number;
      stockChanged: false;
      newReceiptsCreated: 0;
    }
  | {
      ok: false;
      status: number;
      error: string;
    };

/**
 * Atomic Soft-Delete of an open Vehicle Arrival.
 * Rejects if any SJ is Selesai or has GP1 Packingan; cleanly unlinks non-done Barang Masuk
 * back to "Barang Masuk Tanpa SJ" without ever altering stock.
 */
export function executeDeleteVehicleArrival(
  whData: Record<string, unknown>,
  warehouseId: string,
  opts: DeleteVehicleArrivalOptions
): DeleteVehicleArrivalResult {
  const existingLogs = Array.isArray(whData.auditLogs) ? whData.auditLogs : [];
  const replay = existingLogs.find(
    (entry) =>
      isObj(entry) &&
      entry.action === 'SOFT_DELETE_VEHICLE_ARRIVAL' &&
      isObj(entry.after) &&
      entry.after.idempotencyKey === opts.idempotencyKey
  );
  if (isObj(replay) && isObj(replay.after)) {
    const a = replay.after;
    return {
      ok: true,
      idempotentReplay: true,
      warehouseId,
      arrivalKey: String(a.arrivalKey || opts.arrivalKey),
      deletedLinesCount: Number(a.deletedLinesCount || 0),
      unlinkedReceiptIds: Array.isArray(a.unlinkedReceiptIds) ? a.unlinkedReceiptIds.map(String) : [],
      unlinkedQty: Number(a.unlinkedQty || 0),
      stockChanged: false,
      newReceiptsCreated: 0,
    };
  }

  const activeReg = (Array.isArray(whData.inboundRegister) ? whData.inboundRegister : []).filter(
    (r): r is Record<string, unknown> => isObj(r) && !r.deleted_at
  );
  const targets = activeReg.filter((r) => getArrivalKey(r) === opts.arrivalKey);
  if (!targets.length) {
    return { ok: false, status: 404, error: 'Kedatangan Surat Jalan tidak ditemukan atau sudah dihapus.' };
  }
  if (targets.some(isRegisterLineClosed)) {
    return { ok: false, status: 409, error: 'Kedatangan ini memiliki Surat Jalan yang sudah Selesai dan terkunci.' };
  }
  if (targets.some((r) => isObj(r.gp1Packing) && Number(r.gp1Packing.qty || 0) > 0)) {
    return { ok: false, status: 409, error: 'Hapus data Packingan GP1 terlebih dahulu sebelum menghapus kedatangan ini.' };
  }

  const analysis = analyzeWarehouseSuratJalan(whData, warehouseId);
  const targetLineIds = new Set(targets.map((r) => String(r.id || '')).filter(Boolean));
  const sjSet = new Set(targets.map((r) => getLineSj(r)).filter(Boolean));
  const poSet = new Set(targets.map((r) => getLinePo(r)).filter(Boolean));

  const activeMasuk = (Array.isArray(whData.masuk) ? whData.masuk : []).filter(
    (r): r is Record<string, unknown> => isObj(r) && !r.deleted_at
  );
  const candidateIds = new Set<string>();
  for (const lid of targetLineIds) {
    const slot = analysis.lineById.get(lid);
    if (slot) {
      for (const e of slot.receipts) {
        if (isReceiptDone(e.row)) {
          return { ok: false, status: 409, error: 'Kedatangan ini sudah memiliki transaksi Barang Masuk yang berstatus Selesai/Terkunci.' };
        }
        const rid = String(e.row.id || '');
        if (rid) candidateIds.add(rid);
      }
    }
  }
  for (const m of activeMasuk) {
    const mLine = String(m.inboundLineId || '').trim();
    const mArr = String(m.arrivalId || m.receivingId || '').trim();
    if ((mLine && targetLineIds.has(mLine)) || (mArr && mArr === opts.arrivalKey)) {
      if (isReceiptDone(m)) {
        return { ok: false, status: 409, error: 'Kedatangan ini sudah memiliki transaksi Barang Masuk yang berstatus Selesai/Terkunci.' };
      }
      const rid = String(m.id || '');
      if (rid) candidateIds.add(rid);
    }
  }

  const baseline = captureStockBaseline(whData);
  const actorName = String(opts.actorName || opts.actorEmail || 'Admin').trim().slice(0, 120);
  const actorEmail = String(opts.actorEmail || '').trim().slice(0, 160);
  const cleanReason = String(opts.reason || '').replace(/\s+/g, ' ').trim().slice(0, 500);
  const plateLabel = normPlate(targets[0].vehicle_plate_number || targets[0].noPlat || '');

  for (const row of targets) {
    row.deleted_at = opts.nowWib;
    row.deleted_by = actorName;
    row.updated_at = opts.nowWib;
    row.updated_by = actorName;
  }

  const unlinkedIds: string[] = [];
  let unlinkedQty = 0;
  for (const m of activeMasuk) {
    const rid = String(m.id || '');
    if (!rid || !candidateIds.has(rid)) continue;
    delete m.inboundLineId;
    delete m.arrivalId;
    delete m.receivingId;
    if (sjSet.has(normRef(m.sjNumber))) delete m.sjNumber;
    if (sjSet.has(documentNumber(m))) m.noDoc = '';
    if (poSet.has(normRef(m.poNumber))) delete m.poNumber;
    if (poSet.has(normRef(m.po_delivery_number))) delete m.po_delivery_number;
    m.reconciliationStatus = 'unlinked';
    delete m.reconciliationNote;
    m.updated_at = opts.nowWib;
    m.updated_by = actorName;
    unlinkedIds.push(rid);
    unlinkedQty += Number(m.qty || 0);
  }

  assertStockUnchanged(whData, baseline, 'Hapus Kedatangan SJ');

  if (!Array.isArray(whData.auditLogs)) whData.auditLogs = [];
  (whData.auditLogs as unknown[]).push({
    id: `aud_delarr_${opts.nowMs}_${stableShortHash(opts.arrivalKey)}`,
    module: 'SURAT_JALAN',
    action: 'SOFT_DELETE_VEHICLE_ARRIVAL',
    entity_id: opts.arrivalKey,
    entity_label: `${opts.arrivalKey}${plateLabel ? ' · ' + plateLabel : ''}`,
    actor: actorName,
    actor_email: actorEmail,
    actor_role: opts.actorRole,
    timestamp_wib: opts.nowWib,
    created_at: opts.nowWib,
    summary:
      `Hapus kedatangan ${opts.arrivalKey} (${targets.length} baris SJ)` +
      (unlinkedIds.length > 0 ? ` · ${unlinkedIds.length} Barang Masuk (${unlinkedQty} PCS) dikembalikan ke Tanpa SJ` : '') +
      (cleanReason ? ` · Alasan: ${cleanReason}` : ''),
    after: {
      idempotencyKey: opts.idempotencyKey,
      arrivalKey: opts.arrivalKey,
      deletedLinesCount: targets.length,
      unlinkedReceiptIds: unlinkedIds,
      unlinkedQty,
      reason: cleanReason,
      stockChanged: false,
      newReceiptsCreated: 0,
    },
  });

  return {
    ok: true,
    warehouseId,
    arrivalKey: opts.arrivalKey,
    deletedLinesCount: targets.length,
    unlinkedReceiptIds: unlinkedIds,
    unlinkedQty,
    stockChanged: false,
    newReceiptsCreated: 0,
  };
}

export interface SaveGp1PackingOptions {
  lineId: string;
  qty: number; // 0 = remove packing
  actorName: string;
  actorEmail: string;
  actorRole: 'admin' | 'super_admin';
  idempotencyKey: string;
  nowWib: string;
  nowMs: number;
}

export type SaveGp1PackingResult =
  | {
      ok: true;
      idempotentReplay?: boolean;
      warehouseId: string;
      lineId: string;
      sku: string;
      oldPackingQty: number;
      newPackingQty: number;
      removed: boolean;
      stockChanged: false;
      newReceiptsCreated: 0;
    }
  | {
      ok: false;
      status: number;
      error: string;
    };

/**
 * Atomic Save / Remove GP1 Packingan on an open GP1 SJ line.
 * Never alters storage stock (masuk[]).
 */
export function executeSaveGp1Packing(
  whData: Record<string, unknown>,
  warehouseId: string,
  opts: SaveGp1PackingOptions
): SaveGp1PackingResult {
  if (String(warehouseId || '').trim().toLowerCase() !== 'gp1') {
    return { ok: false, status: 400, error: 'Fitur Packingan hanya berlaku untuk gudang GP1.' };
  }
  const existingLogs = Array.isArray(whData.auditLogs) ? whData.auditLogs : [];
  const replay = existingLogs.find(
    (entry) =>
      isObj(entry) &&
      (entry.action === 'SAVE_PACKING' || entry.action === 'DELETE_PACKING') &&
      isObj(entry.after) &&
      entry.after.idempotencyKey === opts.idempotencyKey
  );
  if (isObj(replay) && isObj(replay.after)) {
    const a = replay.after;
    return {
      ok: true,
      idempotentReplay: true,
      warehouseId,
      lineId: String(a.lineId || opts.lineId),
      sku: String(a.sku || ''),
      oldPackingQty: Number(a.oldPackingQty || 0),
      newPackingQty: Number(a.newPackingQty || 0),
      removed: Boolean(a.removed),
      stockChanged: false,
      newReceiptsCreated: 0,
    };
  }

  if (!Number.isSafeInteger(opts.qty) || opts.qty < 0) {
    return { ok: false, status: 400, error: 'Nominal Packingan harus bilangan bulat 0 atau lebih.' };
  }

  const activeReg = (Array.isArray(whData.inboundRegister) ? whData.inboundRegister : []).filter(
    (r): r is Record<string, unknown> => isObj(r) && !r.deleted_at
  );
  const row = activeReg.find((r) => String(r.id || '') === opts.lineId);
  if (!row) {
    return { ok: false, status: 404, error: 'Baris Surat Jalan GP1 tidak ditemukan.' };
  }
  if (isRegisterLineClosed(row) || (isObj(row.gp1Packing) && row.gp1Packing.done === true)) {
    return { ok: false, status: 409, error: 'Baris Surat Jalan ini sudah Selesai dan terkunci.' };
  }

  const oldPackingQty = isObj(row.gp1Packing) ? Number(row.gp1Packing.qty || 0) : 0;
  const removed = opts.qty === 0;
  if (opts.qty === oldPackingQty) {
    return { ok: false, status: 400, error: 'Nominal Packingan belum berubah.' };
  }

  const baseline = captureStockBaseline(whData);
  const actorName = String(opts.actorName || opts.actorEmail || 'Admin').trim().slice(0, 120);
  const actorEmail = String(opts.actorEmail || '').trim().slice(0, 160);
  const sku = normSku(row.sku || row.barcode);
  const sjNumber = getLineSj(row);

  if (removed) {
    delete row.gp1Packing;
  } else {
    row.gp1Packing = { qty: opts.qty, by: actorName, at: opts.nowWib, done: false };
  }
  row.updated_at = opts.nowWib;
  row.updated_by = actorName;

  assertStockUnchanged(whData, baseline, 'Simpan Packingan GP1');

  if (!Array.isArray(whData.auditLogs)) whData.auditLogs = [];
  (whData.auditLogs as unknown[]).push({
    id: `aud_pack_${opts.nowMs}_${stableShortHash(opts.lineId)}`,
    module: 'SURAT_JALAN',
    action: removed ? 'DELETE_PACKING' : 'SAVE_PACKING',
    entity_id: opts.lineId,
    entity_label: `${sjNumber} · ${sku}`,
    actor: actorName,
    actor_email: actorEmail,
    actor_role: opts.actorRole,
    timestamp_wib: opts.nowWib,
    created_at: opts.nowWib,
    summary: `Packingan GP1 ${sjNumber} · ${sku}: ${oldPackingQty} → ${opts.qty} PCS (saldo rak fisik tidak berubah)`,
    before: { gp1PackingQty: oldPackingQty },
    after: {
      idempotencyKey: opts.idempotencyKey,
      lineId: opts.lineId,
      sku,
      oldPackingQty,
      newPackingQty: opts.qty,
      removed,
      stockChanged: false,
      newReceiptsCreated: 0,
    },
  });

  return {
    ok: true,
    warehouseId,
    lineId: opts.lineId,
    sku,
    oldPackingQty,
    newPackingQty: opts.qty,
    removed,
    stockChanged: false,
    newReceiptsCreated: 0,
  };
}

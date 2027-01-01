import { esc, fmtNum, normBarcode, normSku, uid } from '../utils/format.ts';
import {
  formatWibDateTime,
  getRecordCreator,
  getRecordTxTimestamp,
  getRecordUpdatedTimestamp,
  getRecordUpdater,
  isRecordDeleted,
  recordAuditEvent,
  stampCreateMetadata,
  stampSoftDeleteMetadata,
  stampUpdateMetadata,
} from './auditTimestamp.ts';

export interface SuratJalanLineHistoryEntry {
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

export interface SuratJalanRecord {
  id: string;
  arrivalId?: string;
  receivingId?: string;
  arrivalTime?: string;
  sjNumber?: string;
  poNumber?: string;
  poTargetQty?: number;
  tgl: string;
  supplier: string;
  noDoc: string;
  po_delivery_number: string;
  vehicle_plate_number: string;
  driver_name: string;
  driver: string;
  noPlat: string;
  barcode: string;
  sku: string;
  nama: string;
  exp: string;
  qty: number;
  ket?: string;
  productNote?: string;
  tx_at?: string;
  created_at?: string;
  created_by?: string;
  updated_at?: string;
  updated_by?: string;
  deleted_at?: string;
  deleted_by?: string;
  gp1Packing?: { qty: number; by: string; at: string; done: boolean };
  forceCompleted?: boolean;
  forceCompletedType?: 'ALREADY_RECEIVED' | 'WITHOUT_RECEIPT' | 'PARTIAL_RECEIPT';
  forceCompletedStatusLabel?: string;
  forceCompletedPreviousStatus?: string;
  forceCompletedAt?: string;
  forceCompletedBy?: string;
  forceCompletedByEmail?: string;
  forceCompletedReason?: string;
  forceCompletedSnapshot?: Record<string, unknown>;
  sjCompleted?: boolean;
  sjCompletionType?: 'NORMAL' | 'WITH_VARIANCE' | 'ADMINISTRATIVE';
  sjCompletionLabel?: string;
  sjCompletionReasonCategory?: string;
  sjCompletionReason?: string;
  sjCompletedAt?: string;
  sjCompletedBy?: string;
  sjCompletedByEmail?: string;
  sjCompletedRole?: 'admin' | 'super_admin';
  sjCompletionSnapshot?: Record<string, unknown>;
  isAutoDraft?: boolean;
  draftStatus?: 'DRAFT_AUTO' | 'DATA_BELUM_LENGKAP' | 'MANUAL';
  dataIncomplete?: boolean;
  missingFields?: string[];
  draftSourceNote?: string;
  lineHistory?: SuratJalanLineHistoryEntry[];
}

export interface SuratJalanInputPayload {
  tgl: unknown;
  supplier: unknown;
  noDoc?: unknown;
  po_delivery_number: unknown;
  vehicle_plate_number: unknown;
  driver_name: unknown;
  qty: unknown;
}

export type SuratJalanValidationResult =
  | {
      ok: true;
      data: {
        tgl: string;
        supplier: string;
        noDoc: string;
        po_delivery_number: string;
        vehicle_plate_number: string;
        driver_name: string;
        qty: number;
      };
    }
  | {
      ok: false;
      error: string;
      field: 'tgl' | 'supplier' | 'noDoc' | 'po_delivery_number' | 'vehicle_plate_number' | 'driver_name' | 'qty';
    };

export const SURAT_JALAN_SUPPLIERS = [
  'OPTO LUMBUNG SEJAHTERA',
  'KALIDERES',
  'MOTTO BERINGIN ABADI',
  'SINAR ALFA OMEGA',
  'GP1',
] as const;

export function normalizeSupplierName(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase();
}

export function isDefaultSupplier(raw: unknown): boolean {
  const norm = normalizeSupplierName(raw);
  return Boolean(norm && (SURAT_JALAN_SUPPLIERS as readonly string[]).includes(norm));
}

export function getAllSuppliers(whData?: any, extraNames?: Array<unknown>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (val: unknown) => {
    const norm = normalizeSupplierName(val);
    if (!norm || seen.has(norm)) return;
    seen.add(norm);
    out.push(norm);
  };
  SURAT_JALAN_SUPPLIERS.forEach(push);
  if (whData && Array.isArray(whData.suppliers)) {
    whData.suppliers.forEach(push);
  }
  if (whData && Array.isArray(whData.masuk)) {
    whData.masuk.forEach((r: any) => {
      if (r && !isRecordDeleted(r)) push(r.supplier);
    });
  }
  if (whData && Array.isArray(whData.inboundRegister)) {
    whData.inboundRegister.forEach((r: any) => {
      if (r && !isRecordDeleted(r)) push(r.supplier);
    });
  }
  if (Array.isArray(extraNames)) {
    extraNames.forEach(push);
  }
  return out;
}

export function addSupplierToWarehouse(
  whData: any,
  rawName: unknown
): { ok: true; supplier: string } | { ok: false; error: string } {
  if (!whData || typeof whData !== 'object') {
    return { ok: false, error: 'Data gudang tidak valid.' };
  }
  if (!Array.isArray(whData.suppliers)) whData.suppliers = [];
  const supplier = normalizeSupplierName(rawName);
  if (!supplier) {
    return { ok: false, error: 'Nama supplier wajib diisi dan tidak boleh kosong.' };
  }
  if (supplier.length > 128) {
    return { ok: false, error: 'Nama supplier maksimal 128 karakter.' };
  }
  const existing = new Set<string>([
    ...SURAT_JALAN_SUPPLIERS.map(normalizeSupplierName),
    ...whData.suppliers.map(normalizeSupplierName),
  ]);
  if (existing.has(supplier)) {
    return { ok: false, error: 'Supplier "' + supplier + '" sudah terdaftar.' };
  }
  whData.suppliers.push(supplier);
  if (!whData.supplierMeta || typeof whData.supplierMeta !== 'object') whData.supplierMeta = {};
  const meta = stampCreateMetadata({ supplier }, {});
  whData.supplierMeta[supplier] = {
    created_at: meta.created_at,
    created_by: meta.created_by,
    updated_at: meta.updated_at,
    updated_by: meta.updated_by,
  };
  recordAuditEvent(whData, {
    module: 'SUPPLIER',
    action: 'CREATE',
    entityId: supplier,
    entityLabel: supplier,
    summary: 'Menambah supplier: ' + supplier,
    before: null,
    after: { supplier, ...whData.supplierMeta[supplier] },
  });
  return { ok: true, supplier };
}

export function removeSupplierFromWarehouse(
  whData: any,
  rawName: unknown
): { ok: true; supplier: string } | { ok: false; error: string } {
  if (!whData || !Array.isArray(whData.suppliers)) {
    return { ok: false, error: 'Daftar supplier kustom tidak ditemukan.' };
  }
  const supplier = normalizeSupplierName(rawName);
  if (!supplier) {
    return { ok: false, error: 'Nama supplier tidak valid.' };
  }
  if (isDefaultSupplier(supplier)) {
    return { ok: false, error: 'Supplier bawaan tidak dapat dihapus.' };
  }
  const idx = whData.suppliers.findIndex((s: unknown) => normalizeSupplierName(s) === supplier);
  if (idx < 0) {
    return { ok: false, error: 'Supplier "' + supplier + '" tidak ditemukan.' };
  }
  if (!whData.supplierMeta || typeof whData.supplierMeta !== 'object') whData.supplierMeta = {};
  const prevMeta = whData.supplierMeta[supplier] ? { ...whData.supplierMeta[supplier] } : { supplier };
  const deletedMeta = stampSoftDeleteMetadata({ ...prevMeta }, {});
  whData.supplierMeta[supplier] = {
    created_at: deletedMeta.created_at,
    created_by: deletedMeta.created_by,
    updated_at: deletedMeta.updated_at,
    updated_by: deletedMeta.updated_by,
    deleted_at: deletedMeta.deleted_at,
    deleted_by: deletedMeta.deleted_by,
  };
  whData.suppliers.splice(idx, 1);
  recordAuditEvent(whData, {
    module: 'SUPPLIER',
    action: 'SOFT_DELETE',
    entityId: supplier,
    entityLabel: supplier,
    summary: 'Menghapus supplier: ' + supplier,
    before: { supplier, ...prevMeta },
    after: { supplier, ...whData.supplierMeta[supplier] },
  });
  return { ok: true, supplier };
}

export interface SuratJalanHeaderPayload {
  tgl: unknown;
  supplier: unknown;
  noDoc?: unknown;
  po_delivery_number: unknown;
  vehicle_plate_number: unknown;
  driver_name: unknown;
}

export type SuratJalanHeaderValidationResult =
  | {
      ok: true;
      data: {
        tgl: string;
        supplier: string;
        noDoc: string;
        po_delivery_number: string;
        vehicle_plate_number: string;
        driver_name: string;
      };
    }
  | {
      ok: false;
      error: string;
      field: 'tgl' | 'supplier' | 'noDoc' | 'po_delivery_number' | 'vehicle_plate_number' | 'driver_name';
    };

export function hasAnySuratJalanMeta(input: Partial<SuratJalanHeaderPayload>): boolean {
  return Boolean(
    String(input.supplier ?? '').trim() ||
    String(input.po_delivery_number ?? '').trim() ||
    String(input.noDoc ?? '').trim() ||
    String(input.vehicle_plate_number ?? '').trim() ||
    String(input.driver_name ?? '').trim()
  );
}

export function normalizeVehiclePlate(raw: unknown): string {
  return String(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase();
}

export function plateCompareKey(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[^A-Za-z0-9]/g, '')
    .toUpperCase();
}

export function normalizeSuratJalanRecord(raw: any): SuratJalanRecord {
  const src = raw && typeof raw === 'object' ? raw : {};
  const rawSj = String(src.sjNumber ?? '').trim();
  const rawPo = String(src.poNumber ?? '').trim();
  const rawNoDoc = String(src.noDoc ?? '').trim();
  const rawPoDelivery = String(src.po_delivery_number ?? src.poNumber ?? src.noPo ?? '').trim();
  const noDoc = rawNoDoc || rawSj || rawPoDelivery;
  const poDelivery = rawPoDelivery || rawPo || rawNoDoc || rawSj;
  const sjNumber = rawSj || noDoc;
  const poNumber = rawPo || poDelivery;
  const arrivalId = String(src.arrivalId ?? src.receivingId ?? '').trim();
  const receivingId = String(src.receivingId ?? src.arrivalId ?? '').trim();
  const arrivalTime = String(src.arrivalTime ?? '').trim();
  const poTargetNum = Number(src.poTargetQty ?? 0);
  const plate = normalizeVehiclePlate(src.vehicle_plate_number ?? src.noPlat ?? '');
  const driverName = String(src.driver_name ?? src.driver ?? '').trim();
  const qtyNum = Number(src.qty ?? 0);

  return {
    id: String(src.id ?? ''),
    ...(src.gp1Packing?.qty > 0 ? { gp1Packing: { ...src.gp1Packing } } : {}),
    ...(arrivalId ? { arrivalId } : {}),
    ...(receivingId ? { receivingId } : {}),
    ...(arrivalTime ? { arrivalTime } : {}),
    ...(sjNumber ? { sjNumber } : {}),
    ...(poNumber ? { poNumber } : {}),
    ...(Number.isFinite(poTargetNum) && poTargetNum > 0 ? { poTargetQty: poTargetNum } : {}),
    tgl: String(src.tgl ?? '').trim(),
    supplier: String(src.supplier ?? '').trim(),
    noDoc,
    po_delivery_number: poDelivery,
    vehicle_plate_number: plate,
    driver_name: driverName,
    driver: driverName,
    noPlat: plate,
    barcode: normBarcode(src.barcode ?? ''),
    sku: normSku(src.sku ?? ''),
    nama: String(src.nama ?? '').trim(),
    exp: String(src.exp ?? '').trim(),
    ...(src.productNote ? { productNote: String(src.productNote).trim().slice(0, 500) } : {}),
    ...(src.ket ? { ket: String(src.ket).trim().slice(0, 500) } : {}),
    qty: Number.isFinite(qtyNum) && qtyNum > 0 ? qtyNum : 0,
    ...(src.tx_at ? { tx_at: String(src.tx_at) } : {}),
    ...(src.created_at ? { created_at: String(src.created_at) } : {}),
    ...(src.created_by ? { created_by: String(src.created_by) } : {}),
    ...(src.updated_at ? { updated_at: String(src.updated_at) } : {}),
    ...(src.updated_by ? { updated_by: String(src.updated_by) } : {}),
    ...(src.deleted_at ? { deleted_at: String(src.deleted_at) } : {}),
    ...(src.deleted_by ? { deleted_by: String(src.deleted_by) } : {}),
    ...(src.forceCompleted === true ? { forceCompleted: true } : {}),
    ...(src.forceCompletedType ? { forceCompletedType: src.forceCompletedType } : {}),
    ...(src.forceCompletedStatusLabel ? { forceCompletedStatusLabel: String(src.forceCompletedStatusLabel) } : {}),
    ...(src.forceCompletedPreviousStatus ? { forceCompletedPreviousStatus: String(src.forceCompletedPreviousStatus) } : {}),
    ...(src.forceCompletedAt ? { forceCompletedAt: String(src.forceCompletedAt) } : {}),
    ...(src.forceCompletedBy ? { forceCompletedBy: String(src.forceCompletedBy) } : {}),
    ...(src.forceCompletedByEmail ? { forceCompletedByEmail: String(src.forceCompletedByEmail) } : {}),
    ...(src.forceCompletedReason ? { forceCompletedReason: String(src.forceCompletedReason) } : {}),
    ...(src.forceCompletedSnapshot && typeof src.forceCompletedSnapshot === 'object'
      ? { forceCompletedSnapshot: src.forceCompletedSnapshot }
      : {}),
    ...(src.sjCompleted === true ? { sjCompleted: true } : {}),
    ...(src.sjCompletionType ? { sjCompletionType: src.sjCompletionType } : {}),
    ...(src.sjCompletionLabel ? { sjCompletionLabel: String(src.sjCompletionLabel) } : {}),
    ...(src.sjCompletionReasonCategory ? { sjCompletionReasonCategory: String(src.sjCompletionReasonCategory) } : {}),
    ...(src.sjCompletionReason ? { sjCompletionReason: String(src.sjCompletionReason) } : {}),
    ...(src.sjCompletedAt ? { sjCompletedAt: String(src.sjCompletedAt) } : {}),
    ...(src.sjCompletedBy ? { sjCompletedBy: String(src.sjCompletedBy) } : {}),
    ...(src.sjCompletedByEmail ? { sjCompletedByEmail: String(src.sjCompletedByEmail) } : {}),
    ...(src.sjCompletedRole ? { sjCompletedRole: src.sjCompletedRole } : {}),
    ...(src.sjCompletionSnapshot && typeof src.sjCompletionSnapshot === 'object'
      ? { sjCompletionSnapshot: src.sjCompletionSnapshot }
      : {}),
    ...(src.isAutoDraft === true ? { isAutoDraft: true } : {}),
    ...(src.draftStatus ? { draftStatus: src.draftStatus } : {}),
    ...(src.dataIncomplete === true ? { dataIncomplete: true } : {}),
    ...(Array.isArray(src.missingFields) && src.missingFields.length
      ? { missingFields: src.missingFields.map((f: unknown) => String(f)).filter(Boolean) }
      : {}),
    ...(src.draftSourceNote ? { draftSourceNote: String(src.draftSourceNote).trim().slice(0, 500) } : {}),
    ...(Array.isArray(src.lineHistory) && src.lineHistory.length
      ? { lineHistory: src.lineHistory.filter((h: unknown) => Boolean(h && typeof h === 'object')) }
      : {}),
  };
}

export function migrateLegacySuratJalanList(rows: unknown): SuratJalanRecord[] {
  if (!Array.isArray(rows)) return [];
  return rows.map((row) => normalizeSuratJalanRecord(row));
}

export function validateSuratJalanHeader(input: SuratJalanHeaderPayload): SuratJalanHeaderValidationResult {
  const tgl = String(input.tgl ?? '').trim();
  const supplier = String(input.supplier ?? '').trim();
  const rawPo = String(input.po_delivery_number ?? '').trim();
  const rawNoDoc = String(input.noDoc ?? '').trim();
  const noDoc = rawNoDoc || rawPo;
  const poDelivery = rawPo || rawNoDoc;
  const plate = normalizeVehiclePlate(input.vehicle_plate_number);
  const driverName = String(input.driver_name ?? '').trim();

  if (!tgl) {
    return { ok: false, error: 'Tanggal Surat Jalan wajib diisi.', field: 'tgl' };
  }
  if (!supplier) {
    return { ok: false, error: 'Supplier wajib dipilih.', field: 'supplier' };
  }
  if (!poDelivery) {
    return { ok: false, error: 'Nomor PO / Surat Jalan wajib diisi (contoh: PO-2026-001 atau SJ-2026-001).', field: 'po_delivery_number' };
  }
  if (poDelivery.length > 128) {
    return { ok: false, error: 'Nomor PO / Surat Jalan maksimal 128 karakter.', field: 'po_delivery_number' };
  }
  if (!plate) {
    return { ok: false, error: 'Plat Nomor Kendaraan wajib diisi (contoh: B 1234 ABC).', field: 'vehicle_plate_number' };
  }
  if (plate.length < 3 || plate.length > 64 || !/^[A-Z0-9][A-Z0-9\s\-./]{1,63}$/.test(plate) || !/[A-Z0-9]{2,}/.test(plate.replace(/\s+/g, ''))) {
    return { ok: false, error: 'Format Plat Nomor Kendaraan tidak valid (contoh: B 1234 ABC).', field: 'vehicle_plate_number' };
  }
  if (driverName.length > 128) {
    return { ok: false, error: 'Nama Driver maksimal 128 karakter.', field: 'driver_name' };
  }

  return {
    ok: true,
    data: {
      tgl,
      supplier,
      noDoc,
      po_delivery_number: poDelivery,
      vehicle_plate_number: plate,
      driver_name: driverName,
    },
  };
}

export function validateSuratJalanInput(input: SuratJalanInputPayload): SuratJalanValidationResult {
  const headerRes = validateSuratJalanHeader(input);
  if (headerRes.ok === false) return headerRes;
  const qty = Number(input.qty);
  if (!Number.isFinite(qty) || qty <= 0) {
    return { ok: false, error: 'Total Qty harus lebih dari 0.', field: 'qty' };
  }
  return {
    ok: true,
    data: {
      ...headerRes.data,
      qty,
    },
  };
}

export function upsertSuratJalanRegisterEntries(
  existingRegisterRaw: unknown,
  items: Array<{
    barcode?: string;
    sku?: string;
    nama?: string;
    exp?: string;
    qty: number;
  }>,
  header: {
    tgl: string;
    supplier: string;
    noDoc: string;
    po_delivery_number: string;
    vehicle_plate_number: string;
    driver_name: string;
  }
): SuratJalanRecord[] {
  const next = migrateLegacySuratJalanList(existingRegisterRaw);
  const docRef = header.po_delivery_number || header.noDoc;
  items.forEach((item) => {
    const qty = Number(item.qty || 0);
    if (!(qty > 0)) return;
    const sku = normSku(item.sku ?? '');
    const barcode = normBarcode(item.barcode ?? '');
    const matchIdx = next.findIndex((entry) => {
      const entryRef = entry.po_delivery_number || entry.noDoc;
      return (
        entry.tgl === header.tgl &&
        entry.supplier === header.supplier &&
        entryRef === docRef &&
        ((sku && entry.sku === sku) || (barcode && entry.barcode === barcode))
      );
    });
    const prev = matchIdx >= 0 ? next[matchIdx] : undefined;
    const built = buildSuratJalanRecord(
      { ...header, qty },
      { barcode, sku, nama: item.nama || sku || barcode },
      prev ? { ...prev, exp: item.exp || prev.exp || '' } : { exp: item.exp || '' }
    );
    if (matchIdx >= 0) next[matchIdx] = built;
    else next.push(built);
  });
  return next;
}

export function buildSuratJalanRecord(
  validated: {
    arrivalId?: string;
    receivingId?: string;
    arrivalTime?: string;
    sjNumber?: string;
    poNumber?: string;
    poTargetQty?: number;
    tgl: string;
    supplier: string;
    noDoc: string;
    po_delivery_number: string;
    vehicle_plate_number: string;
    driver_name: string;
    qty: number;
  },
  product: { barcode?: string; sku?: string; nama?: string },
  existingRow?: any
): SuratJalanRecord {
  const existing = existingRow && typeof existingRow === 'object' ? existingRow : null;
  const arrivalId = String(validated.arrivalId ?? validated.receivingId ?? existing?.arrivalId ?? existing?.receivingId ?? '').trim();
  const receivingId = String(validated.receivingId ?? validated.arrivalId ?? existing?.receivingId ?? existing?.arrivalId ?? '').trim();
  const arrivalTime = String(validated.arrivalTime ?? existing?.arrivalTime ?? '').trim();
  const poTargetQty = Number(validated.poTargetQty ?? existing?.poTargetQty ?? 0);
  const sjNumber = String(validated.sjNumber ?? validated.noDoc ?? existing?.sjNumber ?? '').trim();
  const poNumber = String(validated.poNumber ?? validated.po_delivery_number ?? existing?.poNumber ?? '').trim();
  const record: SuratJalanRecord = {
    ...(existing || {}),
    id: existing && existing.id ? String(existing.id) : uid(),
    ...(arrivalId ? { arrivalId } : {}),
    ...(receivingId ? { receivingId } : {}),
    ...(arrivalTime ? { arrivalTime } : {}),
    ...(sjNumber ? { sjNumber } : {}),
    ...(poNumber ? { poNumber } : {}),
    ...(Number.isFinite(poTargetQty) && poTargetQty > 0 ? { poTargetQty } : {}),
    tgl: validated.tgl,
    supplier: validated.supplier,
    noDoc: validated.noDoc,
    po_delivery_number: validated.po_delivery_number,
    vehicle_plate_number: validated.vehicle_plate_number,
    driver_name: validated.driver_name,
    driver: validated.driver_name,
    noPlat: validated.vehicle_plate_number,
    barcode: normBarcode(product.barcode ?? existing?.barcode ?? ''),
    sku: normSku(product.sku ?? existing?.sku ?? ''),
    nama: String(product.nama ?? existing?.nama ?? '').trim(),
    exp: String(existing?.exp ?? '').trim(),
    qty: validated.qty,
  };
  // When Admin validates and saves a completed qty > 0, clear incomplete-draft blockers
  if (validated.qty > 0 && record.dataIncomplete) {
    delete record.dataIncomplete;
    delete record.missingFields;
    if (record.draftStatus === 'DATA_BELUM_LENGKAP') {
      record.draftStatus = 'MANUAL';
    }
  }
  if (existing && existing.id) {
    stampUpdateMetadata(record, existing);
  } else {
    stampCreateMetadata(record, { nowMs: Date.now() });
  }
  return record;
}

export function getRelatedSuratJalanItems(targetRaw: any, allRowsRaw: any[]): SuratJalanRecord[] {
  const target = normalizeSuratJalanRecord(targetRaw);
  const allRows = migrateLegacySuratJalanList(allRowsRaw).filter((r) => !isRecordDeleted(r));
  if (!target.noDoc && !target.po_delivery_number) {
    return [target];
  }
  const matches = allRows.filter((item) => {
    if (target.id && item.id === target.id) return true;
    const sameDate = !target.tgl || item.tgl === target.tgl;
    const sameSupplier = !target.supplier || item.supplier === target.supplier;
    const sameInternal = Boolean(target.noDoc && item.noDoc === target.noDoc);
    const samePo = Boolean(target.po_delivery_number && item.po_delivery_number === target.po_delivery_number);
    return sameDate && sameSupplier && (sameInternal || samePo);
  });
  return matches.length ? matches : [target];
}

export function buildSuratJalanDetailHtml(
  targetRaw: any,
  allRowsRaw: any[],
  warehouseName: string
): string {
  const target = normalizeSuratJalanRecord(targetRaw);
  const items = getRelatedSuratJalanItems(target, allRowsRaw);
  const totalQty = items.reduce((sum, item) => sum + Number(item.qty || 0), 0);

  const infoField = (label: string, value: string, mono = false) =>
    '<div class="sj-detail-item">' +
    '<div class="sj-detail-label">' + esc(label) + '</div>' +
    '<div class="sj-detail-val' + (mono ? ' mono' : '') + '">' + esc(value || '-') + '</div>' +
    '</div>';

  const rowsHtml = items
    .map((item, idx) => {
      const isSelected = Boolean(target.id && item.id === target.id && items.length > 1);
      return (
        '<tr' + (isSelected ? ' class="tr-highlight"' : '') + '>' +
        '<td class="num">' + (idx + 1) + '</td>' +
        '<td class="mono">' + esc(item.barcode || '-') + '</td>' +
        '<td class="mono">' + esc(item.sku || '-') + '</td>' +
        '<td><strong>' + esc(item.nama || '-') + '</strong></td>' +
        '<td class="num">' + esc(item.exp || '-') + '</td>' +
        '<td class="right num"><strong>' + fmtNum(item.qty) + '</strong></td>' +
        '</tr>'
      );
    })
    .join('');

  return (
    '<div class="sj-print-sheet">' +
    '<div class="sj-sheet-header">' +
    '<div>' +
    '<div class="sj-sheet-kicker">' + esc(warehouseName || 'Gudang') + '</div>' +
    '<h4 class="sj-sheet-title">DOKUMEN SURAT JALAN INBOUND</h4>' +
    '</div>' +
    '<div class="sj-sheet-date">Tanggal: <strong>' + esc(target.tgl || '-') + '</strong></div>' +
    '</div>' +
    '<div class="sj-detail-grid">' +
    infoField(
      'Nomor PO / Surat Jalan',
      target.po_delivery_number && target.noDoc && target.noDoc !== target.po_delivery_number
        ? target.po_delivery_number + ' (' + target.noDoc + ')'
        : (target.po_delivery_number || target.noDoc || '-'),
      true
    ) +
    infoField('Plat Nomor Kendaraan', target.vehicle_plate_number || '-', true) +
    infoField('Nama Driver', target.driver_name || '-') +
    infoField('Supplier', target.supplier || '-') +
    infoField('Total Item / Qty', fmtNum(items.length) + ' item · ' + fmtNum(totalQty) + ' PCS', true) +
    infoField('Waktu Transaksi (WIB)', getRecordTxTimestamp(target), true) +
    infoField('Dibuat Oleh', getRecordCreator(target)) +
    infoField('Terakhir Diubah (WIB)', getRecordUpdatedTimestamp(target) + ' (' + getRecordUpdater(target) + ')', true) +
    '</div>' +
    '<div class="table-wrap" style="margin-top:12px">' +
    '<table><thead><tr>' +
    '<th style="width:44px">No</th>' +
    '<th>Barcode</th>' +
    '<th>SKU</th>' +
    '<th>Nama Barang</th>' +
    '<th>Expired Date</th>' +
    '<th class="right">Qty (PCS)</th>' +
    '</tr></thead><tbody>' +
    rowsHtml +
    '</tbody><tfoot><tr>' +
    '<td colspan="5" class="right"><strong>Total Keseluruhan</strong></td>' +
    '<td class="right num"><strong>' + fmtNum(totalQty) + ' PCS</strong></td>' +
    '</tr></tfoot></table>' +
    '</div>' +
    '<div class="sj-sign-grid">' +
    '<div class="sj-sign-box"><div class="sj-sign-title">Driver / Pengirim</div><div class="sj-sign-line">(' + esc(target.driver_name || '....................') + ')</div></div>' +
    '<div class="sj-sign-box"><div class="sj-sign-title">Stockkeeper Penerima</div><div class="sj-sign-line">(....................)</div></div>' +
    '<div class="sj-sign-box"><div class="sj-sign-title">Admin Gudang</div><div class="sj-sign-line">(....................)</div></div>' +
    '</div>' +
    '</div>'
  );
}

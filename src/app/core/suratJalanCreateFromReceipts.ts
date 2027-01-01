import { datedKey, documentNumber } from './documentDates.js';
import { analyzeWarehouseSuratJalan } from './suratJalanCompletion.js';
import { normBarcode, normSku, parseDate } from '../utils/format.js';

export interface AutoFillProductLine {
  sku: string;
  barcode: string;
  nama: string;
  actualQty: number;
  docQty: number;
  locations: string[];
  receiptIds: string[];
  receiptCount: number;
  productNote?: string;
}

export interface AutoFillArrivalPreview {
  sourceGroupKey: string;
  tgl: string;
  vehiclePlate: string;
  supplier: string;
  supplierAutoFilled: boolean;
  driverName: string;
  receivingId: string;
  reusedReceivingId: boolean;
  totalReceipts: number;
  totalSkus: number;
  totalActualQty: number;
  missingFields: string[];
  lines: AutoFillProductLine[];
  receiptIds: string[];
}

export interface CreateFromReceiptsLineInput {
  sku: string;
  barcode?: string;
  nama?: string;
  docQty?: number;
  productNote?: string;
  receiptIds: string[];
}

export interface CreateFromReceiptsPoInput {
  poNumber: string;
  items: CreateFromReceiptsLineInput[];
}

export interface CreateFromReceiptsSjInput {
  sjNumber: string;
  supplier?: string;
  pos: CreateFromReceiptsPoInput[];
}

export interface CreateArrivalFromReceiptsConflict {
  sjNumber: string;
  previousReceivingId: string;
  previousTgl: string;
  previousPlate: string;
  previousPoNumbers: string[];
  message: string;
}

export interface CreateArrivalFromReceiptsOptions {
  mode: 'draft' | 'create';
  receivingId?: string;
  arrivalTime?: string;
  tgl: string;
  vehiclePlate: string;
  driverName?: string;
  supplier?: string;
  ket?: string;
  sjs: CreateFromReceiptsSjInput[];
  actorName: string;
  actorEmail: string;
  actorRole: 'admin' | 'super_admin';
  confirmDuplicateOverride?: boolean;
  idempotencyKey: string;
  nowWib: string;
  nowMs: number;
}

export type CreateArrivalFromReceiptsResult =
  | {
      ok: true;
      idempotentReplay?: boolean;
      warehouseId: string;
      arrivalId: string;
      receivingId: string;
      mode: 'draft' | 'create';
      statusLabel: string;
      hasUnverifiedDocQty: boolean;
      dataIncomplete: boolean;
      missingFields: string[];
      sjNumbers: string[];
      poNumbers: string[];
      createdLinesCount: number;
      linkedReceiptsCount: number;
      totalActualQty: number;
      totalDocQty: number;
      totalVariance: number;
      stockChanged: false;
      newReceiptsCreated: 0;
      autoDone: false;
    }
  | {
      ok: false;
      status: number;
      error: string;
      conflicts?: CreateArrivalFromReceiptsConflict[];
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

function isAdjustmentDcc(row: Record<string, unknown>): boolean {
  return /adjustment\s*dcc/i.test(String(row.ket ?? ''));
}

function stableShortHash(input: string): string {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36).toUpperCase().padStart(5, '0').slice(-5);
}

function generateUniqueReceivingId(tglIso: string, existingIds: Set<string>, seed: string): string {
  const datePart = (parseDate(tglIso) || new Date().toISOString().slice(0, 10)).replace(/-/g, '');
  for (let attempt = 0; attempt < 20; attempt++) {
    const suffix = stableShortHash(`${datePart}|${seed}|${attempt}|${Date.now()}`);
    const candidate = `RCV-${datePart}-${suffix}`;
    if (!existingIds.has(candidate)) {
      existingIds.add(candidate);
      return candidate;
    }
  }
  const fallback = `RCV-${datePart}-${Math.random().toString(36).slice(2, 7).toUpperCase().padEnd(5, 'X')}`;
  existingIds.add(fallback);
  return fallback;
}

/**
 * Prepare an auto-filled Kedatangan preview strictly from existing unlinked Barang Masuk rows.
 *
 * CRITICAL RULE (Section 7):
 * - `actualQty` is aggregated from the selected Barang Masuk rows (read-only physical receipt Qty).
 * - `docQty` ALWAYS starts at `0` (empty) — NEVER auto-copied from `actualQty`!
 */
export function buildAutoFillArrivalFromReceipts(
  rowsRaw: unknown[],
  existingRegisterRaw: unknown[],
  sourceGroupKey = ''
): AutoFillArrivalPreview | null {
  const rows = (Array.isArray(rowsRaw) ? rowsRaw : []).filter(
    (r): r is Record<string, unknown> =>
      isObj(r) && !r.deleted_at && !isReceiptDone(r) && !r.stockRemoval && !isAdjustmentDcc(r) && Number(r.qty || 0) > 0
  );
  if (!rows.length) return null;

  const activeReg = (Array.isArray(existingRegisterRaw) ? existingRegisterRaw : []).filter(
    (r): r is Record<string, unknown> => isObj(r) && !r.deleted_at
  );
  const existingArrivalIds = new Set<string>(
    activeReg.map((r) => String(r.arrivalId ?? r.receivingId ?? '').trim()).filter(Boolean)
  );

  const dates = rows.map((r) => parseDate(r.tgl) || String(r.tgl ?? '').trim()).filter(Boolean).sort();
  const tgl = dates[0] || new Date().toISOString().slice(0, 10);
  const plates = [...new Set(rows.map((r) => normPlate(r.vehicle_plate_number || r.noPlat || '')).filter(Boolean))];
  const vehiclePlate = plates[0] || '';
  const suppliers = [...new Set(rows.map((r) => normSup(r.supplier)).filter(Boolean))];
  const supplierAutoFilled = suppliers.length === 1;
  const supplier = supplierAutoFilled ? suppliers[0] : '';
  const driverName = rows.map((r) => String(r.driver_name || r.driver || '').trim()).find(Boolean) || '';

  // Reuse an existing receivingId on the rows ONLY if it is valid and not already claimed by another active SJ
  const candidateRcvs = [
    ...new Set(rows.map((r) => String(r.receivingId || r.arrivalId || '').trim()).filter(Boolean)),
  ];
  const reusableRcv = candidateRcvs.length === 1 && !existingArrivalIds.has(candidateRcvs[0]) ? candidateRcvs[0] : '';
  const receivingId =
    reusableRcv || generateUniqueReceivingId(tgl, existingArrivalIds, `${vehiclePlate}|${rows.map((r) => r.id).join(',')}`);

  const bySku = new Map<string, AutoFillProductLine>();
  const allReceiptIds: string[] = [];
  let totalActualQty = 0;

  for (const r of rows) {
    const rid = String(r.id ?? '').trim();
    const sku = normSku(r.sku || r.barcode);
    const qty = Number(r.qty || 0);
    if (!rid || !sku || !(qty > 0)) continue;
    allReceiptIds.push(rid);
    totalActualQty += qty;

    const existing = bySku.get(sku);
    const lok = String(r.lok ?? '').trim();
    if (existing) {
      existing.actualQty += qty;
      existing.receiptIds.push(rid);
      existing.receiptCount += 1;
      if (lok && !existing.locations.includes(lok)) existing.locations.push(lok);
      if (!existing.barcode && r.barcode) existing.barcode = normBarcode(r.barcode);
      if (!existing.nama && r.nama) existing.nama = String(r.nama).trim();
    } else {
      bySku.set(sku, {
        sku,
        barcode: normBarcode(r.barcode || ''),
        nama: String(r.nama || sku).trim(),
        actualQty: qty,
        docQty: 0, // STRICTLY 0 — NEVER auto-copy actualQty into Qty Dokumen SJ!
        locations: lok ? [lok] : [],
        receiptIds: [rid],
        receiptCount: 1,
      });
    }
  }

  const lines = [...bySku.values()];
  if (!lines.length) return null;

  const missingFields: string[] = ['Nomor Surat Jalan', 'Nomor PO'];
  if (!supplier) missingFields.push('Supplier');
  if (!vehiclePlate) missingFields.push('Plat Mobil');
  missingFields.push('Qty Dokumen SJ (opsional untuk Draft; wajib untuk DONE)');

  return {
    sourceGroupKey,
    tgl,
    vehiclePlate,
    supplier,
    supplierAutoFilled,
    driverName,
    receivingId,
    reusedReceivingId: Boolean(reusableRcv),
    totalReceipts: allReceiptIds.length,
    totalSkus: lines.length,
    totalActualQty,
    missingFields,
    lines,
    receiptIds: allReceiptIds,
  };
}

/**
 * Atomically create a Surat Jalan / Kedatangan from existing unlinked Barang Masuk rows
 * and link those exact Barang Masuk rows via `inboundLineId` + `arrivalId` + `receivingId`.
 *
 * STRICT GUARANTEES (hard-asserted before returning):
 * 1. ZERO new Barang Masuk rows created (`newReceiptsCreated === 0`).
 * 2. ZERO stock balance / `masuk.qty` mutations (`stockChanged === false`).
 * 3. ZERO automatic DONE / SELESAI marking (`autoDone === false`).
 * 4. ZERO double-allocation — rejects any receipt already linked/used/done.
 * 5. ZERO cross-arrival mixing — rejects receipts from different dates or plates.
 * 6. STRICT Qty separation — `docQty` is NEVER copied from `actualQty`; blank `docQty` stores `qty = 0` + `dataIncomplete = true`.
 */
export function executeCreateArrivalFromReceipts(
  whData: Record<string, unknown>,
  warehouseId: string,
  opts: CreateArrivalFromReceiptsOptions
): CreateArrivalFromReceiptsResult {
  // 1. Persistent idempotency replay check
  const existingLogs = Array.isArray(whData.auditLogs) ? whData.auditLogs : [];
  const replay = existingLogs.find(
    (entry) =>
      isObj(entry) &&
      entry.action === 'CREATE_ARRIVAL_FROM_RECEIPTS' &&
      isObj(entry.after) &&
      entry.after.idempotencyKey === opts.idempotencyKey
  );
  if (isObj(replay) && isObj(replay.after)) {
    const a = replay.after;
    return {
      ok: true,
      idempotentReplay: true,
      warehouseId,
      arrivalId: String(a.arrivalId || ''),
      receivingId: String(a.receivingId || a.arrivalId || ''),
      mode: a.mode === 'draft' ? 'draft' : 'create',
      statusLabel: String(a.statusLabel || 'Draft'),
      hasUnverifiedDocQty: Boolean(a.hasUnverifiedDocQty),
      dataIncomplete: Boolean(a.dataIncomplete),
      missingFields: Array.isArray(a.missingFields) ? a.missingFields.map(String) : [],
      sjNumbers: Array.isArray(a.sjNumbers) ? a.sjNumbers.map(String) : [],
      poNumbers: Array.isArray(a.poNumbers) ? a.poNumbers.map(String) : [],
      createdLinesCount: Number(a.createdLinesCount || 0),
      linkedReceiptsCount: Number(a.linkedReceiptsCount || 0),
      totalActualQty: Number(a.totalActualQty || 0),
      totalDocQty: Number(a.totalDocQty || 0),
      totalVariance: Number(a.totalVariance || 0),
      stockChanged: false,
      newReceiptsCreated: 0,
      autoDone: false,
    };
  }

  const mode: 'draft' | 'create' = opts.mode === 'draft' ? 'draft' : 'create';
  const tgl = parseDate(opts.tgl) || String(opts.tgl || '').trim();
  const plate = normPlate(opts.vehiclePlate);
  const plateKey = plateCompareKey(plate);
  const defaultSupplier = normSup(opts.supplier);
  const driverName = String(opts.driverName || '').trim().slice(0, 128);
  const ket = String(opts.ket || '').trim().slice(0, 500);
  const actorName = String(opts.actorName || opts.actorEmail || 'Admin').trim().slice(0, 120);
  const actorEmail = String(opts.actorEmail || '').trim().slice(0, 160);

  if (!tgl) {
    return { ok: false, status: 400, error: 'Tanggal kedatangan wajib diisi.' };
  }
  if (mode === 'create' && !plate) {
    return { ok: false, status: 400, error: 'Plat Nomor Kendaraan wajib diisi.' };
  }
  if (
    plate &&
    (plate.length < 3 ||
      plate.length > 64 ||
      !/^[A-Z0-9][A-Z0-9\s\-./]{1,63}$/.test(plate) ||
      !/[A-Z0-9]{2,}/.test(plateKey))
  ) {
    return { ok: false, status: 400, error: 'Format Plat Nomor Kendaraan tidak valid (contoh: B 1234 ABC).' };
  }
  if (!Array.isArray(opts.sjs) || opts.sjs.length === 0) {
    return { ok: false, status: 400, error: 'Minimal 1 dokumen Surat Jalan wajib disertakan.' };
  }

  if (!Array.isArray(whData.inboundRegister)) whData.inboundRegister = [];
  if (!Array.isArray(whData.masuk)) whData.masuk = [];

  const activeRegister = (whData.inboundRegister as unknown[]).filter(
    (r): r is Record<string, unknown> => isObj(r) && !r.deleted_at
  );
  const activeMasuk = (whData.masuk as unknown[]).filter(
    (r): r is Record<string, unknown> => isObj(r) && !r.deleted_at
  );
  const activeRegisterById = new Map(activeRegister.map((r) => [String(r.id ?? ''), r]));
  const activeMasukById = new Map(activeMasuk.map((m) => [String(m.id ?? ''), m]));
  const existingArrivalIds = new Set(
    activeRegister.map((r) => String(r.arrivalId ?? r.receivingId ?? '').trim()).filter(Boolean)
  );

  // Check duplicate Receiving ID if caller explicitly provided one
  const requestedRcv = String(opts.receivingId || '').trim();
  if (requestedRcv && existingArrivalIds.has(requestedRcv)) {
    return {
      ok: false,
      status: 409,
      error: `Receiving ID "${requestedRcv}" sudah pernah dibuat untuk kedatangan lain. Sistem mencegah pembuatan Receiving ID ganda.`,
    };
  }

  // Run authoritative matching engine to detect any receipt already allocated to another SJ
  const analysis = analyzeWarehouseSuratJalan(whData, warehouseId);

  // Validate SJs, POs, SKU lines, and source receipts strictly
  const seenSjNumbers = new Set<string>();
  const seenTriples = new Set<string>();
  const seenReceiptIds = new Set<string>();
  const allLinkedReceipts: Record<string, unknown>[] = [];
  const allSourceDates = new Set<string>();
  const allSourcePlateKeys = new Set<string>();

  interface PreparedLine {
    sjNumber: string;
    poNumber: string;
    poWasBlank: boolean;
    supplier: string;
    sku: string;
    barcode: string;
    nama: string;
    docQty: number;
    actualQty: number;
    productNote: string;
    receipts: Record<string, unknown>[];
    lineIncomplete: boolean;
    missingFields: string[];
  }
  const preparedLines: PreparedLine[] = [];

  for (let si = 0; si < opts.sjs.length; si++) {
    const sjBlock = opts.sjs[si];
    const sjNumber = normRef(sjBlock.sjNumber);
    const sjSupplier = normSup(sjBlock.supplier || defaultSupplier);
    if (!sjNumber) {
      return {
        ok: false,
        status: 400,
        error: `Nomor Surat Jalan #${si + 1} wajib diisi sebelum menyimpan${mode === 'draft' ? ' draft' : ''}.`,
      };
    }
    if (seenSjNumbers.has(sjNumber)) {
      return {
        ok: false,
        status: 400,
        error: `Nomor Surat Jalan "${sjNumber}" duplikat di dalam kedatangan ini.`,
      };
    }
    seenSjNumbers.add(sjNumber);

    if (mode === 'create' && !sjSupplier) {
      return {
        ok: false,
        status: 400,
        error: `Supplier untuk SJ "${sjNumber}" wajib diisi (atau gunakan Simpan Draft jika supplier belum tersedia).`,
      };
    }

    if (!Array.isArray(sjBlock.pos) || sjBlock.pos.length === 0) {
      return { ok: false, status: 400, error: `SJ "${sjNumber}" harus memiliki minimal 1 blok PO.` };
    }

    const seenPoInSj = new Set<string>();
    for (let pi = 0; pi < sjBlock.pos.length; pi++) {
      const poBlock = sjBlock.pos[pi];
      const rawPo = normRef(poBlock.poNumber);
      const poWasBlank = !rawPo;
      if (mode === 'create' && poWasBlank) {
        return {
          ok: false,
          status: 400,
          error: `Nomor PO pada SJ "${sjNumber}" wajib diisi (atau gunakan Simpan Draft jika PO belum tersedia).`,
        };
      }
      const poNumber = rawPo || sjNumber;
      if (seenPoInSj.has(poNumber)) {
        return { ok: false, status: 400, error: `Nomor PO "${poNumber}" duplikat di dalam SJ "${sjNumber}".` };
      }
      seenPoInSj.add(poNumber);

      if (!Array.isArray(poBlock.items) || poBlock.items.length === 0) {
        return { ok: false, status: 400, error: `PO "${poNumber}" pada SJ "${sjNumber}" wajib memiliki minimal 1 SKU.` };
      }

      for (const item of poBlock.items) {
        const sku = normSku(item.sku || item.barcode);
        if (!sku) {
          return { ok: false, status: 400, error: `SKU wajib diisi pada SJ "${sjNumber}" / PO "${poNumber}".` };
        }
        const triple = JSON.stringify([sjNumber, poNumber, sku]);
        if (seenTriples.has(triple)) {
          return { ok: false, status: 400, error: `SKU "${sku}" duplikat pada SJ "${sjNumber}" / PO "${poNumber}".` };
        }
        seenTriples.add(triple);

        const docQtyNum = item.docQty === undefined || item.docQty === null ? 0 : Number(item.docQty);
        if (!Number.isSafeInteger(docQtyNum) || docQtyNum < 0) {
          return {
            ok: false,
            status: 400,
            error: `Qty Dokumen SJ untuk SKU "${sku}" harus bilangan bulat >= 0 (kosongkan jika belum tersedia).`,
          };
        }

        const rIds = [...new Set((Array.isArray(item.receiptIds) ? item.receiptIds : []).map((x) => String(x || '').trim()).filter(Boolean))];
        const lineReceipts: Record<string, unknown>[] = [];
        let lineActualQty = 0;

        for (const rid of rIds) {
          if (seenReceiptIds.has(rid)) {
            return {
              ok: false,
              status: 409,
              error: `Transaksi Barang Masuk (${rid}) tidak boleh dihubungkan ke lebih dari satu baris SJ.`,
            };
          }
          const rec = activeMasukById.get(rid);
          if (!rec) {
            return { ok: false, status: 404, error: `Transaksi Barang Masuk (${rid}) tidak ditemukan atau sudah dihapus.` };
          }
          if (isReceiptDone(rec)) {
            return {
              ok: false,
              status: 409,
              error: `Transaksi Barang Masuk (${rid}) sudah selesai/terkunci pada Surat Jalan lain.`,
            };
          }
          const existingLid = String(rec.inboundLineId ?? '').trim();
          if ((existingLid && activeRegisterById.has(existingLid)) || rec.sjApprovalDocument) {
            return {
              ok: false,
              status: 409,
              error: `Transaksi Barang Masuk (${rid}) sudah terhubung ke Surat Jalan lain dan tidak dapat dihubungkan ke dua SJ sekaligus.`,
            };
          }
          if (analysis.usedReceiptIds.has(rid)) {
            return {
              ok: false,
              status: 409,
              error: `Transaksi Barang Masuk (${rid}) sudah teralokasi ke Surat Jalan lain.`,
            };
          }
          if (rec.stockRemoval || isAdjustmentDcc(rec) || !(Number(rec.qty || 0) > 0)) {
            return {
              ok: false,
              status: 400,
              error: `Transaksi (${rid}) bukan Barang Masuk operasional yang valid untuk dihubungkan ke SJ.`,
            };
          }
          const recSku = normSku(rec.sku || rec.barcode);
          if (recSku !== sku) {
            return {
              ok: false,
              status: 400,
              error: `SKU transaksi Barang Masuk (${recSku}) tidak cocok dengan SKU baris SJ (${sku}).`,
            };
          }
          const recTgl = parseDate(rec.tgl) || String(rec.tgl ?? '').trim();
          const recPlateKey = plateCompareKey(rec.vehicle_plate_number || rec.noPlat || '');
          if (recTgl) allSourceDates.add(recTgl);
          if (recPlateKey) allSourcePlateKeys.add(recPlateKey);

          seenReceiptIds.add(rid);
          lineReceipts.push(rec);
          allLinkedReceipts.push(rec);
          lineActualQty += Number(rec.qty || 0);
        }

        const lineIncomplete = docQtyNum <= 0;
        const missingFields: string[] = [];
        if (lineIncomplete) missingFields.push('Qty Dokumen SJ');
        if (!sjSupplier) missingFields.push('Supplier');
        if (!plate) missingFields.push('Plat Mobil');
        if (poWasBlank) missingFields.push('Nomor PO');

        const firstRec = lineReceipts[0];
        preparedLines.push({
          sjNumber,
          poNumber,
          poWasBlank,
          supplier: sjSupplier,
          sku,
          barcode: normBarcode(item.barcode || firstRec?.barcode || ''),
          nama: String(item.nama || firstRec?.nama || sku).trim(),
          docQty: docQtyNum,
          actualQty: lineActualQty,
          productNote: String(item.productNote || '').trim().slice(0, 500),
          receipts: lineReceipts,
          lineIncomplete,
          missingFields,
        });
      }
    }
  }

  if (allLinkedReceipts.length === 0) {
    return {
      ok: false,
      status: 400,
      error: 'Minimal 1 transaksi Barang Masuk yang valid harus terhubung pada kedatangan ini.',
    };
  }

  // Separate-arrival protection (Section 3 & 6): never merge receipts from different dates or different vehicle plates!
  if (allSourceDates.size > 1) {
    return {
      ok: false,
      status: 400,
      error: `Transaksi Barang Masuk yang dipilih berasal dari ${allSourceDates.size} tanggal berbeda (${[...allSourceDates].join(', ')}). Kedatangan berbeda tidak boleh digabungkan dalam satu form.`,
    };
  }
  if (allSourcePlateKeys.size > 1) {
    return {
      ok: false,
      status: 400,
      error: `Transaksi Barang Masuk yang dipilih berasal dari ${allSourcePlateKeys.size} plat mobil berbeda (${[...allSourcePlateKeys].join(', ')}). Kedatangan berbeda tidak boleh digabungkan.`,
    };
  }

  // Duplicate / collision detection against existing active Surat Jalan (Section 6)
  const conflicts: CreateArrivalFromReceiptsConflict[] = [];
  const regByArrivalSj = new Map<string, Record<string, unknown>[]>();
  for (const r of activeRegister) {
    const rSj = normRef(r.sjNumber || r.noDoc || r.po_delivery_number || '');
    const rArr = String(r.arrivalId || r.receivingId || `legacy|${parseDate(r.tgl) || r.tgl}|${normPlate(r.vehicle_plate_number || r.noPlat || '')}`);
    if (!rSj) continue;
    const key = `${rArr}::${rSj}`;
    const list = regByArrivalSj.get(key) || [];
    list.push(r);
    regByArrivalSj.set(key, list);
  }
  for (const sjNo of seenSjNumbers) {
    const draftSkus = new Set(preparedLines.filter((l) => l.sjNumber === sjNo).map((l) => l.sku));
    for (const rows of regByArrivalSj.values()) {
      const first = rows[0];
      const prevSj = normRef(first.sjNumber || first.noDoc || first.po_delivery_number || '');
      if (prevSj !== sjNo) continue;
      const prevTgl = parseDate(first.tgl) || String(first.tgl ?? '');
      const prevPlate = normPlate(first.vehicle_plate_number || first.noPlat || '');
      const prevPlateKey = plateCompareKey(prevPlate);
      const sameDate = Boolean(tgl && prevTgl && tgl === prevTgl);
      const samePlate = Boolean(plateKey && prevPlateKey && plateKey === prevPlateKey);
      const skuOverlap = rows.some((r) => draftSkus.has(normSku(r.sku || r.barcode)));
      if (skuOverlap && (sameDate || samePlate)) {
        const prevRcv = String(first.receivingId || first.arrivalId || '(Legacy)');
        const prevPos = [...new Set(rows.map((r) => normRef(r.poNumber || r.po_delivery_number || '')).filter(Boolean))];
        conflicts.push({
          sjNumber: sjNo,
          previousReceivingId: prevRcv,
          previousTgl: prevTgl,
          previousPlate: prevPlate,
          previousPoNumbers: prevPos,
          message: `No. SJ ${sjNo} dengan SKU yang sama sudah ada pada kedatangan ${prevRcv} (${prevTgl || '-'}, Plat ${prevPlate || '-'}). Periksa agar tidak terjadi kedatangan ganda.`,
        });
      }
    }
  }

  if (conflicts.length > 0 && opts.confirmDuplicateOverride !== true) {
    return {
      ok: false,
      status: 409,
      error: conflicts[0].message,
      conflicts,
    };
  }

  // Capture immutable stock invariance baseline BEFORE any mutation
  const baselineMasukCount = activeMasuk.length;
  const baselineMasukQtySum = activeMasuk.reduce((s, m) => s + Number(m.qty || 0), 0);
  const baselinePerId = new Map(
    activeMasuk.map((m) => [
      String(m.id ?? ''),
      { qty: Number(m.qty || 0), sku: normSku(m.sku || m.barcode), lok: String(m.lok ?? ''), done: m.ancanthoDone },
    ])
  );

  // Allocate final unique Receiving ID
  const arrivalId =
    requestedRcv ||
    generateUniqueReceivingId(tgl, existingArrivalIds, `${plateKey}|${[...seenSjNumbers].join(',')}|${opts.nowMs}`);
  const arrivalTime = String(opts.arrivalTime || '').trim() || `${opts.nowWib} WIB`;

  const hasUnverifiedDocQty = preparedLines.some((l) => l.lineIncomplete);
  const allMissingSet = new Set<string>();
  for (const l of preparedLines) {
    for (const mf of l.missingFields) allMissingSet.add(mf);
  }
  const allMissingFields = [...allMissingSet];
  const isDraftModeOrIncomplete = mode === 'draft' || hasUnverifiedDocQty || allMissingFields.length > 0;

  let totalDocQty = 0;
  let totalActualQty = 0;
  let linkedReceiptsCount = 0;
  const poSet = new Set<string>();

  for (let i = 0; i < preparedLines.length; i++) {
    const ln = preparedLines[i];
    poSet.add(ln.poNumber);
    totalDocQty += ln.docQty;
    totalActualQty += ln.actualQty;

    const lineId = `sj_auto_${opts.nowMs.toString(36)}_${i}_${stableShortHash(`${warehouseId}|${arrivalId}|${ln.sjNumber}|${ln.poNumber}|${ln.sku}`)}`;
    const draftStatus: 'DRAFT_AUTO' | 'DATA_BELUM_LENGKAP' | undefined = ln.lineIncomplete
      ? 'DATA_BELUM_LENGKAP'
      : mode === 'draft'
        ? 'DRAFT_AUTO'
        : undefined;

    const regRow: Record<string, unknown> = {
      id: lineId,
      arrivalId,
      receivingId: arrivalId,
      arrivalTime,
      sjNumber: ln.sjNumber,
      poNumber: ln.poNumber,
      tgl,
      supplier: ln.supplier,
      noDoc: ln.sjNumber,
      po_delivery_number: ln.poNumber,
      vehicle_plate_number: plate,
      driver_name: driverName,
      driver: driverName,
      noPlat: plate,
      barcode: ln.barcode,
      sku: ln.sku,
      nama: ln.nama,
      exp: String(ln.receipts[0]?.exp ?? '').trim(),
      qty: ln.docQty, // STRICTLY Qty Dokumen SJ (0 if unverified — NEVER copied from actualQty!)
      ...(ln.productNote ? { productNote: ln.productNote } : {}),
      ...(ket ? { ket } : {}),
      ...(isDraftModeOrIncomplete ? { isAutoDraft: true } : {}),
      ...(draftStatus ? { draftStatus } : {}),
      ...(ln.lineIncomplete ? { dataIncomplete: true } : {}),
      ...(ln.missingFields.length ? { missingFields: ln.missingFields } : {}),
      draftSourceNote: ln.lineIncomplete
        ? 'Dibuat dari Barang Masuk Tanpa SJ — Qty Dokumen SJ belum diverifikasi (masih 0) dan wajib dilengkapi sebelum DONE.'
        : 'Dibuat dari Barang Masuk Tanpa SJ (auto-fill) dan terhubung otomatis ke transaksi Barang Masuk eksisting.',
      tx_at: opts.nowWib,
      created_at: opts.nowWib,
      created_by: actorName,
      updated_at: opts.nowWib,
      updated_by: actorName,
    };

    (whData.inboundRegister as unknown[]).push(regRow);

    // Link EVERY selected existing Barang Masuk row directly to this newly created SJ line
    for (const rec of ln.receipts) {
      rec.inboundLineId = lineId;
      rec.arrivalId = arrivalId;
      rec.receivingId = arrivalId;
      rec.sjNumber = ln.sjNumber;
      if (!documentNumber(rec)) {
        rec.noDoc = ln.sjNumber;
      }
      rec.poNumber = ln.poNumber;
      if (!String(rec.po_delivery_number ?? '').trim()) {
        rec.po_delivery_number = ln.poNumber;
      }
      if (!String(rec.supplier ?? '').trim() && ln.supplier) {
        rec.supplier = ln.supplier;
      }
      delete rec.reconciliationStatus;
      delete rec.reconciliationNote;
      rec.updated_at = opts.nowWib;
      rec.updated_by = actorName;
      linkedReceiptsCount++;
    }
  }

  // Register custom supplier if non-empty & new
  if (!Array.isArray(whData.suppliers)) whData.suppliers = [];
  const existingSupSet = new Set((whData.suppliers as unknown[]).map((s) => normSup(s)).filter(Boolean));
  for (const ln of preparedLines) {
    if (ln.supplier && !existingSupSet.has(ln.supplier)) {
      (whData.suppliers as unknown[]).push(ln.supplier);
      existingSupSet.add(ln.supplier);
    }
  }

  // HARD MATHEMATICAL STOCK INVARIANCE VERIFICATION BEFORE RETURNING
  const afterMasuk = (whData.masuk as unknown[]).filter(
    (r): r is Record<string, unknown> => isObj(r) && !r.deleted_at
  );
  const afterMasukQtySum = afterMasuk.reduce((s, m) => s + Number(m.qty || 0), 0);
  if (afterMasuk.length !== baselineMasukCount || afterMasukQtySum !== baselineMasukQtySum) {
    throw new Error('Pelanggaran invarian stok pada Buat Kedatangan dari Barang Masuk: stok tidak boleh berubah.');
  }
  for (const m of afterMasuk) {
    const id = String(m.id ?? '');
    const base = baselinePerId.get(id);
    if (
      !base ||
      Number(m.qty || 0) !== base.qty ||
      normSku(m.sku || m.barcode) !== base.sku ||
      String(m.lok ?? '') !== base.lok ||
      m.ancanthoDone !== base.done
    ) {
      throw new Error(`Pelanggaran invarian stok pada transaksi ${id}: Qty/status Barang Masuk berubah.`);
    }
  }

  const totalVariance = totalActualQty - totalDocQty;
  const statusLabel = hasUnverifiedDocQty
    ? 'Draft · Menunggu Qty Dokumen'
    : mode === 'draft'
      ? 'Draft · Menunggu Pemeriksaan'
      : totalVariance === 0
        ? 'Menunggu Pemeriksaan · Siap DONE'
        : 'Menunggu Pemeriksaan · Selisih';

  const sjNumbers = [...seenSjNumbers];
  const poNumbers = [...poSet];

  // Append comprehensive Audit Log entry
  if (!Array.isArray(whData.auditLogs)) whData.auditLogs = [];
  (whData.auditLogs as unknown[]).push({
    id: `aud_autofill_${opts.nowMs}_${stableShortHash(arrivalId)}`,
    module: 'SURAT_JALAN',
    action: 'CREATE_ARRIVAL_FROM_RECEIPTS',
    entity_id: arrivalId,
    entity_label: `${arrivalId} · ${sjNumbers.join(', ')}`,
    actor: actorName,
    actor_email: actorEmail,
    actor_role: opts.actorRole,
    timestamp_wib: opts.nowWib,
    created_at: opts.nowWib,
    summary:
      `${mode === 'draft' ? 'Simpan Draft' : 'Buat Kedatangan'} ${arrivalId} (${plate || 'Tanpa Plat'}) dari ${linkedReceiptsCount} transaksi Barang Masuk tanpa SJ — ` +
      `SJ: ${sjNumbers.join(', ')} · PO: ${poNumbers.join(', ')} · Qty Aktual: ${totalActualQty} PCS · Qty Dokumen SJ: ${hasUnverifiedDocQty ? 'Belum Diverifikasi' : `${totalDocQty} PCS`}. ` +
      `Stok tidak berubah dan belum DONE.`,
    before: {
      unlinkedReceiptIds: [...seenReceiptIds],
    },
    after: {
      idempotencyKey: opts.idempotencyKey,
      arrivalId,
      receivingId: arrivalId,
      mode,
      statusLabel,
      hasUnverifiedDocQty,
      dataIncomplete: hasUnverifiedDocQty,
      missingFields: allMissingFields,
      sjNumbers,
      poNumbers,
      docKeys: sjNumbers.map((sj) => datedKey({ noDoc: sj, tgl })),
      createdLinesCount: preparedLines.length,
      linkedReceiptsCount,
      linkedReceiptIds: [...seenReceiptIds],
      totalActualQty,
      totalDocQty,
      totalVariance,
      stockChanged: false,
      newReceiptsCreated: 0,
      autoDone: false,
    },
  });

  return {
    ok: true,
    warehouseId,
    arrivalId,
    receivingId: arrivalId,
    mode,
    statusLabel,
    hasUnverifiedDocQty,
    dataIncomplete: hasUnverifiedDocQty,
    missingFields: allMissingFields,
    sjNumbers,
    poNumbers,
    createdLinesCount: preparedLines.length,
    linkedReceiptsCount,
    totalActualQty,
    totalDocQty,
    totalVariance,
    stockChanged: false,
    newReceiptsCreated: 0,
    autoDone: false,
  };
}

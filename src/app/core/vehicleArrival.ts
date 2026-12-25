import { filterActiveRecords, stampCreateMetadata } from './auditTimestamp.ts';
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

export interface VehicleArrivalLineProgress {
  line: SuratJalanRecord;
  lineId: string;
  sjNumber: string;
  poNumber: string;
  expectedQty: number;
  receivedQty: number;
  remainingQty: number;
  variance: number;
  lineStatus: ArrivalLineStatus;
  receipts: any[];
  allReceiptsDone: boolean;
  hasAnyDone: boolean;
}

export interface VehicleArrivalPoGroup {
  poNumber: string;
  totalExpectedQty: number;
  totalReceivedQty: number;
  variance: number;
  lines: VehicleArrivalLineProgress[];
}

export interface VehicleArrivalSjGroup {
  sjNumber: string;
  datedDocKey: string;
  supplier: string;
  tgl: string;
  totalExpectedQty: number;
  totalReceivedQty: number;
  variance: number;
  allDone: boolean;
  hasAnyDone: boolean;
  matched: boolean;
  canSubmitDone: boolean;
  forceCompleted: boolean;
  forceCompletedType?: 'ALREADY_RECEIVED' | 'WITHOUT_RECEIPT' | 'PARTIAL_RECEIPT';
  forceCompletedStatusLabel?: string;
  forceCompletedAt?: string;
  forceCompletedBy?: string;
  forceCompletedReason?: string;
  forceCompletedSnapshot?: Record<string, unknown>;
  pos: VehicleArrivalPoGroup[];
}

export interface VehicleArrivalSummary {
  arrivalKey: string;
  arrivalId: string;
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
  totalVariance: number;
  progressPct: number;
  completedLines: number;
  doneLines: number;
  status: ArrivalStatus;
  statusLabel: string;
  statusBadgeCls: string;
  hasForceCompleted: boolean;
  canEdit: boolean;
  canSubmitAllDone: boolean;
  readySjDocKeys: string[];
  sjs: VehicleArrivalSjGroup[];
  unmatchedReceipts: any[];
}

export interface ArrivalDraftItemInput {
  id?: string;
  barcode?: string;
  sku: string;
  nama?: string;
  qty: number;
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
  tgl: string;
  vehiclePlate: string;
  driverName: string;
  supplier: string;
  adminName: string;
  ket?: string;
  sjs: ArrivalDraftSjInput[];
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
  const aid = String(row?.arrivalId || '').trim();
  if (aid) return aid;
  const tgl = parseDate(row?.tgl) || String(row?.tgl || '').trim() || 'TANPA-TGL';
  const plate = normalizeVehiclePlate(row?.vehicle_plate_number || row?.noPlat || '') || 'TANPA-PLAT';
  return `legacy|${tgl}|${plate}`;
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
  const deferredReceipts: any[] = [];
  const plateFallbackReceipts: any[] = [];

  // Pass 1: exact inboundLineId linkage (eliminates ambiguity across multi-PO / multi-SJ)
  for (const r of activeMasuk) {
    const lid = String(r?.inboundLineId || '').trim();
    if (lid && lineById.has(lid)) {
      const target = lineById.get(lid)!;
      target.receipts.push(r);
      target.receivedQty += Number(r.qty || 0);
    } else {
      deferredReceipts.push(r);
    }
  }

  // Pass 2: fallback match by datedKey(noDoc) + SKU (plus optional poNumber / arrivalId hint)
  for (const r of deferredReceipts) {
    const skuKey = normSku(r?.sku || r?.barcode);
    if (!skuKey) continue;
    const recDocKey = resolveReceiptKey(r);
    const dsKey = recDocKey ? JSON.stringify([recDocKey, skuKey]) : '';
    const candidates = dsKey ? linesByDocSku.get(dsKey) : undefined;
    if (candidates && candidates.length > 0) {
      const rArrival = String(r?.arrivalId || '').trim();
      const rPo = normalizeDocRef(r?.poNumber || (r?.po_delivery_number && r?.po_delivery_number !== r?.noDoc ? r?.po_delivery_number : ''));
      let pool = candidates;
      if (rArrival) {
        const byArr = pool.filter((c) => c.arrivalKey === rArrival);
        if (byArr.length) pool = byArr;
      }
      if (rPo) {
        const byPo = pool.filter((c) => c.poNumber === rPo);
        if (byPo.length) pool = byPo;
      }
      const qtyNum = Number(r.qty || 0);
      const chosen = pool.find((c) => c.receivedQty < Number(c.line.qty || 0)) || pool[pool.length - 1];
      chosen.receipts.push(r);
      chosen.receivedQty += qtyNum;
      continue;
    }

    // Check if receipt references a known arrival or SJ document even though SKU wasn't listed on SJ
    const rArrival = String(r?.arrivalId || '').trim();
    if (rArrival && linesByArrival.has(rArrival)) {
      const list = unmatchedByArrival.get(rArrival) || [];
      list.push(r);
      unmatchedByArrival.set(rArrival, list);
    } else if (recDocKey && arrivalKeyByDocKey.has(recDocKey)) {
      const arrKeys = [...arrivalKeyByDocKey.get(recDocKey)!];
      if (arrKeys.length === 1) {
        const list = unmatchedByArrival.get(arrKeys[0]) || [];
        list.push(r);
        unmatchedByArrival.set(arrKeys[0], list);
      }
    } else if (!recDocKey) {
      plateFallbackReceipts.push(r);
    }
  }

  // Pass 3: plate-based matching for Stockkeeper manual Barang Masuk (with Nomor Plat, without No. Dokumen)
  for (const r of plateFallbackReceipts) {
    const rPlate = normalizeVehiclePlate(r?.vehicle_plate_number || r?.noPlat || '');
    const skuKey = normSku(r?.sku || r?.barcode);
    if (!rPlate || !skuKey) continue;
    const candidateArrKeys = arrivalKeysByPlate.get(rPlate) || [];
    if (!candidateArrKeys.length) continue;

    const rTgl = parseDate(r?.tgl) || String(r?.tgl || '').trim();
    // Prefer exact same date; if none and only 1 arrival exists for this plate, match that arrival
    const sameDateKeys = candidateArrKeys.filter((k) => arrivalMetaByKey.get(k)?.tgl === rTgl);
    const matchedArrKey =
      sameDateKeys.length === 1
        ? sameDateKeys[0]
        : sameDateKeys.length > 1
          ? sameDateKeys[0]
          : candidateArrKeys.length === 1
            ? candidateArrKeys[0]
            : '';
    if (!matchedArrKey) continue;

    const arrEntries = linesByArrival.get(matchedArrKey) || [];
    const skuLines = arrEntries.filter((e) => e.skuKey === skuKey);
    if (!skuLines.length) {
      const list = unmatchedByArrival.get(matchedArrKey) || [];
      list.push(r);
      unmatchedByArrival.set(matchedArrKey, list);
      continue;
    }

    // Allocate across matching lines in order without double-counting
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
  }

  const summaries: VehicleArrivalSummary[] = [];

  for (const [arrivalKey, entries] of linesByArrival.entries()) {
    const first = entries[0].line;
    const isLegacyGroup = !String(first.arrivalId || '').trim();
    const tgl = parseDate(first.tgl) || first.tgl || '';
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
    let completedLines = 0;
    let doneLines = 0;
    const readySjDocKeys: string[] = [];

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
      let sjAllLinesMatched = true;
      let sjAllDone = true;
      let sjHasAnyDone = false;
      let sjHasAnyPendingReceipt = false;
      const sjSuppliers = new Set<string>();

      for (const [poNumber, poEntries] of poMap.entries()) {
        let poExpected = 0;
        let poReceived = 0;
        const lineProgresses: VehicleArrivalLineProgress[] = [];

        for (const e of poEntries) {
          const expectedQty = Number(e.line.qty || 0);
          const receivedQty = e.receivedQty;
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
          if (lineStatus !== 'COCOK') sjAllLinesMatched = false;
          if (!allReceiptsDone || lineStatus !== 'COCOK') sjAllDone = false;
          if (hasAnyDone) sjHasAnyDone = true;

          poExpected += expectedQty;
          poReceived += receivedQty;
          totalLines++;

          lineProgresses.push({
            line: e.line,
            lineId: e.line.id,
            sjNumber,
            poNumber,
            expectedQty,
            receivedQty,
            remainingQty,
            variance,
            lineStatus,
            receipts: e.receipts,
            allReceiptsDone,
            hasAnyDone,
          });
        }

        totalPo++;
        sjExpected += poExpected;
        sjReceived += poReceived;
        pos.push({
          poNumber,
          totalExpectedQty: poExpected,
          totalReceivedQty: poReceived,
          variance: poReceived - poExpected,
          lines: lineProgresses,
        });
      }

      const sjDocKey = datedKey({ noDoc: sjNumber, tgl: sjEntries[0].line.tgl || tgl });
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

      totalExpectedQty += sjExpected;
      totalReceivedQty += sjReceived;

      sjs.push({
        sjNumber,
        datedDocKey: sjDocKey,
        supplier: sjEntries[0].line.supplier || '',
        tgl: sjEntries[0].line.tgl || tgl,
        totalExpectedQty: sjExpected,
        totalReceivedQty: sjReceived,
        variance: sjReceived - sjExpected,
        allDone: effectiveAllDone,
        hasAnyDone: effectiveHasAnyDone,
        matched,
        canSubmitDone,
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
    } else if (totalReceivedQty === 0 && unmatchedReceipts.length === 0) {
      status = 'MENUNGGU';
    } else if (hasOverReceipt || unmatchedReceipts.length > 0) {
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
      totalVariance: totalReceivedQty - totalExpectedQty,
      progressPct,
      completedLines,
      doneLines,
      status,
      statusLabel: effectiveStatusLabel,
      statusBadgeCls: meta.badgeCls,
      hasForceCompleted,
      canEdit: !sjs.every((sj) => sj.hasAnyDone),
      canSubmitAllDone: readySjDocKeys.length > 0,
      readySjDocKeys,
      sjs,
      unmatchedReceipts,
    });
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

  const arrivalId = String(draft.arrivalId || '').trim() || `arr_${uid()}`;
  const activeExisting = filterActiveRecords(existingRegisterRaw);
  const otherRegister = activeExisting.filter((r) => getArrivalGroupKey(r) !== arrivalId);
  const existingById = new Map<string, any>(
    activeExisting
      .filter((r) => getArrivalGroupKey(r) === arrivalId && r.id)
      .map((r) => [String(r.id), r])
  );
  const resolveExisting = receiptKeyFor(activeExisting);
  const doneDocKeys = new Set(
    filterActiveRecords(existingMasukRaw).filter(isMasukAncanthoDone).map(resolveExisting)
  );
  const otherDocKeys = new Set(otherRegister.map(datedKey).filter(Boolean));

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
      return { ok: false, error: `Nomor Surat Jalan "${sjNumber}" duplikat di dalam kedatangan mobil ini.` };
    }
    seenSj.add(sjNumber);

    const sjDocKey = datedKey({ noDoc: sjNumber, tgl });
    if (otherDocKeys.has(sjDocKey)) {
      return {
        ok: false,
        error: `Nomor SJ "${sjNumber}" pada tanggal ${tgl} sudah terdaftar di kedatangan mobil lain.`,
      };
    }
    if (doneDocKeys.has(sjDocKey)) {
      return {
        ok: false,
        error: `Surat Jalan "${sjNumber}" sudah berstatus Done dan tidak dapat diubah.`,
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
            sjNumber,
            poNumber,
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

  const registeredPlatesByDate = new Set<string>();
  const registeredArrivalsByPlate = new Map<string, Set<string>>();
  const registeredDocKeys = new Set<string>();
  for (const r of activeRegister) {
    const plate = normalizeVehiclePlate(r.vehicle_plate_number || r.noPlat || '');
    const tgl = parseDate(r.tgl) || String(r.tgl || '').trim();
    if (plate) {
      registeredPlatesByDate.add(`${tgl}|${plate}`);
      if (!registeredArrivalsByPlate.has(plate)) registeredArrivalsByPlate.set(plate, new Set());
      registeredArrivalsByPlate.get(plate)!.add(getArrivalGroupKey(r));
    }
    const dk = datedKey(r);
    if (dk) registeredDocKeys.add(dk);
  }

  const groups = new Map<string, UnregisteredPlateRecap>();
  for (const row of activeMasuk) {
    const plate = normalizeVehiclePlate(row?.vehicle_plate_number || row?.noPlat || '');
    if (!plate) continue;
    const tgl = parseDate(row?.tgl) || String(row?.tgl || '').trim();
    const recDocKey = resolveReceiptKey(row);
    // Skip rows already matched to an existing Surat Jalan document or registered plate on the same date / unique plate
    if (row.inboundLineId) continue;
    if (recDocKey && registeredDocKeys.has(recDocKey)) continue;
    if (
      !recDocKey &&
      (registeredPlatesByDate.has(`${tgl}|${plate}`) ||
        (registeredArrivalsByPlate.get(plate)?.size || 0) === 1)
    ) {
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

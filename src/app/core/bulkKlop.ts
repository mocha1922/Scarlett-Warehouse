import { datedKey, documentNumber, receiptKeyFor } from './documentDates.js';
import { normBarcode, normSku, parseDate, todayISO } from '../utils/format.js';

export type BulkKlopDocStatus = 'COCOK' | 'SELISIH' | 'MENUNGGU' | 'BERMASALAH' | 'DONE';

export interface BulkKlopSkuLine {
  sjNumber: string;
  poNumbers: string[];
  sku: string;
  barcode: string;
  nama: string;
  expectedQty: number;
  actualQty: number;
  variance: number;
  status: 'COCOK' | 'SELISIH' | 'MENUNGGU' | 'EXTRA';
}

export interface BulkKlopPlateBinding {
  sjNumber: string;
  poNumber: string;
  arrivalId: string;
  inboundLineId: string;
}

export interface BulkKlopDocumentRow {
  docKey: string;
  sjNumber: string;
  poNumbers: string[];
  tgl: string;
  receiptDates: string[];
  vehiclePlate: string;
  driverName: string;
  supplier: string;
  createdBy: string[];
  totalSkus: number;
  expectedQty: number;
  actualQty: number;
  hasActual: boolean;
  variance: number;
  status: BulkKlopDocStatus;
  isLegacyPending: boolean;
  pendingReceiptCount: number;
  doneReceiptCount: number;
  problems: string[];
  lines: BulkKlopSkuLine[];
  matchedReceiptIds: string[];
  plateBindings: Record<string, BulkKlopPlateBinding>;
}

export interface BulkKlopPoAggregate {
  key: string;
  poNumber: string;
  sjNumber: string;
  docKey: string;
  tgl: string;
  skuCount: number;
  expectedQty: number;
  actualQty: number;
  variance: number;
  status: BulkKlopDocStatus;
}

export interface BulkKlopSkuOrigin {
  docKey: string;
  sjNumber: string;
  poNumbers: string[];
  tgl: string;
  expectedQty: number;
  actualQty: number;
  variance: number;
}

export interface BulkKlopSkuAggregate {
  sku: string;
  barcode: string;
  nama: string;
  expectedQty: number;
  actualQty: number;
  variance: number;
  origins: BulkKlopSkuOrigin[];
}

export interface BulkKlopEvaluation {
  selectedCount: number;
  uniquePoCount: number;
  uniqueSkuCount: number;
  totalExpectedQty: number;
  totalActualQty: number;
  totalVariance: number;
  matchedCount: number;
  mismatchCount: number;
  problemCount: number;
  doneCount: number;
  documents: BulkKlopDocumentRow[];
  matchedDocs: BulkKlopDocumentRow[];
  mismatchDocs: BulkKlopDocumentRow[];
  problemDocs: BulkKlopDocumentRow[];
  poTotals: BulkKlopPoAggregate[];
  skuTotals: BulkKlopSkuAggregate[];
}

export interface BulkKlopSubmittedItem {
  docKey: string;
  sjNumber: string;
  poNumbers: string[];
  tgl: string;
  receiptCount: number;
  totalQty: number;
}

export interface BulkKlopSkippedOrFailedItem {
  docKey: string;
  sjNumber: string;
  poNumbers: string[];
  tgl: string;
  status?: BulkKlopDocStatus;
  reason: string;
}

export interface BulkKlopApplyResult {
  mutated: boolean;
  succeeded: BulkKlopSubmittedItem[];
  skipped: BulkKlopSkippedOrFailedItem[];
  failed: BulkKlopSkippedOrFailedItem[];
  totalSubmittedQty: number;
  totalSubmittedReceipts: number;
}

function isPlain(v: unknown): v is Record<string, any> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function isActive(row: unknown): row is Record<string, any> {
  if (!isPlain(row)) return false;
  return !String(row.deleted_at || '').trim();
}

function isDoneRow(row: Record<string, any>): boolean {
  return row.ancanthoDone === true;
}

function normPlate(raw: unknown): string {
  return String(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase();
}

function normUpper(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase();
}

function rowPoRef(row: Record<string, any>): string {
  return normUpper(row.poNumber || row.po_delivery_number || row.noDoc || '').slice(0, 128);
}

function rowSjRef(row: Record<string, any>): string {
  return normUpper(row.sjNumber || row.noDoc || row.po_delivery_number || '').slice(0, 128);
}

export function buildBulkKlopCatalog(
  inboundRegisterRaw: unknown,
  masukRaw: unknown,
  referenceTodayIso?: string
): BulkKlopDocumentRow[] {
  const activeReg = (Array.isArray(inboundRegisterRaw) ? inboundRegisterRaw : []).filter(isActive);
  const activeMasuk = (Array.isArray(masukRaw) ? masukRaw : []).filter(isActive);
  const resolveReceipt = receiptKeyFor(activeReg);
  const todayRef = parseDate(referenceTodayIso) || todayISO();

  interface DocAccumulator {
    docKey: string;
    sjNumber: string;
    tgl: string;
    regRows: Record<string, any>[];
    receiptRows: Record<string, any>[];
    plateBindings: Record<string, BulkKlopPlateBinding>;
    extraProblems: string[];
  }

  const docsByKey = new Map<string, DocAccumulator>();
  const regLineById = new Map<string, { docKey: string; row: Record<string, any> }>();
  const docKeysByPlateAndSku = new Map<string, Set<string>>();
  const docKeysByPlateDateSku = new Map<string, Set<string>>();

  const ensureDoc = (docKey: string, fallbackSj: string, fallbackTgl: string): DocAccumulator => {
    let acc = docsByKey.get(docKey);
    if (!acc) {
      let parsedSj = fallbackSj;
      let parsedTgl = fallbackTgl;
      try {
        const arr = JSON.parse(docKey);
        if (Array.isArray(arr)) {
          if (!parsedSj && arr[0]) parsedSj = String(arr[0]);
          if (!parsedTgl && arr[1]) parsedTgl = String(arr[1]);
        }
      } catch {
        // ignore malformed key
      }
      acc = {
        docKey,
        sjNumber: parsedSj,
        tgl: parsedTgl,
        regRows: [],
        receiptRows: [],
        plateBindings: {},
        extraProblems: [],
      };
      docsByKey.set(docKey, acc);
    }
    return acc;
  };

  for (const row of activeReg) {
    const dk = datedKey(row);
    if (!dk) continue;
    const sjNo = documentNumber(row) || rowSjRef(row);
    const tgl = parseDate(row.tgl) || String(row.tgl || '').trim();
    const acc = ensureDoc(dk, sjNo, tgl);
    acc.regRows.push(row);

    const rid = String(row.id || '').trim();
    if (rid) regLineById.set(rid, { docKey: dk, row });

    const plate = normPlate(row.vehicle_plate_number || row.noPlat);
    const sku = normSku(row.sku || row.barcode);
    if (plate && sku) {
      const pKey = `${plate}|${sku}`;
      if (!docKeysByPlateAndSku.has(pKey)) docKeysByPlateAndSku.set(pKey, new Set());
      docKeysByPlateAndSku.get(pKey)!.add(dk);

      const pdKey = `${tgl}|${plate}|${sku}`;
      if (!docKeysByPlateDateSku.has(pdKey)) docKeysByPlateDateSku.set(pdKey, new Set());
      docKeysByPlateDateSku.get(pdKey)!.add(dk);
    }
  }

  // Deterministic, single-assignment receipt attribution (guarantees zero double-counting across SJs!)
  const assignedReceiptIds = new Set<string>();
  const deferredPlateOnly: Record<string, any>[] = [];

  for (const row of activeMasuk) {
    const recId = String(row.id || '').trim();
    const linkedLineId = String(row.inboundLineId || '').trim();
    if (linkedLineId && regLineById.has(linkedLineId)) {
      const target = regLineById.get(linkedLineId)!;
      const acc = docsByKey.get(target.docKey)!;
      acc.receiptRows.push(row);
      if (recId) assignedReceiptIds.add(recId);
      continue;
    }

    const rDocKey = resolveReceipt(row);
    if (rDocKey) {
      const sjNo = documentNumber(row) || rowSjRef(row);
      const tgl = parseDate(row.tgl) || String(row.tgl || '').trim();
      const acc = ensureDoc(rDocKey, sjNo, tgl);
      acc.receiptRows.push(row);
      if (recId) assignedReceiptIds.add(recId);
      continue;
    }

    deferredPlateOnly.push(row);
  }

  // Pass 3: unambiguous plate + SKU matching for Stockkeeper manual input (noDoc empty)
  for (const row of deferredPlateOnly) {
    const recId = String(row.id || '').trim();
    if (recId && assignedReceiptIds.has(recId)) continue;
    const plate = normPlate(row.vehicle_plate_number || row.noPlat);
    const sku = normSku(row.sku || row.barcode);
    if (!plate || !sku) continue;
    const rTgl = parseDate(row.tgl) || String(row.tgl || '').trim();

    const sameDateDocs = [...(docKeysByPlateDateSku.get(`${rTgl}|${plate}|${sku}`) || [])];
    const allPlateDocs = [...(docKeysByPlateAndSku.get(`${plate}|${sku}`) || [])];

    let targetDocKey = '';
    if (sameDateDocs.length === 1) {
      targetDocKey = sameDateDocs[0];
    } else if (sameDateDocs.length > 1) {
      // Ambiguous: same plate + date + SKU exists on multiple SJs — DO NOT guess or mix SJs!
      for (const dk of sameDateDocs) {
        const acc = docsByKey.get(dk);
        if (acc) {
          const msg = `SKU ${sku} pada plat ${plate} terdapat di ${sameDateDocs.length} SJ berbeda; lengkapi No. SJ pada Barang Masuk agar tidak tertukar.`;
          if (!acc.extraProblems.includes(msg)) acc.extraProblems.push(msg);
        }
      }
      continue;
    } else if (allPlateDocs.length === 1) {
      targetDocKey = allPlateDocs[0];
    }

    if (!targetDocKey) continue;
    const acc = docsByKey.get(targetDocKey);
    if (!acc) continue;
    acc.receiptRows.push(row);
    if (recId) {
      assignedReceiptIds.add(recId);
      const matchingReg = acc.regRows.find((r) => normSku(r.sku || r.barcode) === sku);
      if (matchingReg) {
        acc.plateBindings[recId] = {
          sjNumber: acc.sjNumber,
          poNumber: rowPoRef(matchingReg) || acc.sjNumber,
          arrivalId: String(matchingReg.arrivalId || '').trim(),
          inboundLineId: String(matchingReg.id || '').trim(),
        };
      }
    }
  }

  const out: BulkKlopDocumentRow[] = [];

  for (const acc of docsByKey.values()) {
    const poSet = new Set<string>();
    const supplierSet = new Set<string>();
    const creatorSet = new Set<string>();
    const receiptDateSet = new Set<string>();
    let vehiclePlate = '';
    let driverName = '';
    let primarySupplier = '';

    interface SkuAgg {
      sku: string;
      barcode: string;
      nama: string;
      poSet: Set<string>;
      expectedQty: number;
      actualQty: number;
    }
    const skuMap = new Map<string, SkuAgg>();

    for (const r of acc.regRows) {
      const po = rowPoRef(r);
      if (po) poSet.add(po);
      const sup = normUpper(r.supplier);
      if (sup) {
        supplierSet.add(sup);
        if (!primarySupplier) primarySupplier = sup;
      }
      const pl = normPlate(r.vehicle_plate_number || r.noPlat);
      if (pl && !vehiclePlate) vehiclePlate = pl;
      const drv = String(r.driver_name || r.driver || '').trim();
      if (drv && !driverName) driverName = drv;
      const cb = String(r.created_by || '').trim();
      if (cb) creatorSet.add(cb);

      const sku = normSku(r.sku || r.barcode);
      if (!sku) continue;
      const item = skuMap.get(sku) || {
        sku,
        barcode: normBarcode(r.barcode),
        nama: String(r.nama || sku).trim(),
        poSet: new Set<string>(),
        expectedQty: 0,
        actualQty: 0,
      };
      if (po) item.poSet.add(po);
      if (!item.barcode && r.barcode) item.barcode = normBarcode(r.barcode);
      item.expectedQty += Number(r.qty || 0);
      skuMap.set(sku, item);
    }

    let pendingReceiptCount = 0;
    let doneReceiptCount = 0;
    const matchedReceiptIds: string[] = [];

    for (const r of acc.receiptRows) {
      if (r.id) matchedReceiptIds.push(String(r.id));
      if (isDoneRow(r)) doneReceiptCount++;
      else pendingReceiptCount++;

      const sup = normUpper(r.supplier);
      if (sup) supplierSet.add(sup);
      const pl = normPlate(r.vehicle_plate_number || r.noPlat);
      if (pl && !vehiclePlate) vehiclePlate = pl;
      const rtgl = parseDate(r.tgl) || String(r.tgl || '').trim();
      if (rtgl) receiptDateSet.add(rtgl);

      const sku = normSku(r.sku || r.barcode);
      if (!sku) continue;
      const item = skuMap.get(sku) || {
        sku,
        barcode: normBarcode(r.barcode),
        nama: String(r.nama || sku).trim(),
        poSet: new Set<string>(),
        expectedQty: 0,
        actualQty: 0,
      };
      const rPo = rowPoRef(r);
      if (rPo && item.poSet.size === 0) item.poSet.add(rPo);
      if (!item.barcode && r.barcode) item.barcode = normBarcode(r.barcode);
      item.actualQty += Number(r.qty || 0);
      skuMap.set(sku, item);
    }

    const lines: BulkKlopSkuLine[] = [];
    let expectedQty = 0;
    let actualQty = 0;
    const problems: string[] = [...acc.extraProblems];

    for (const item of skuMap.values()) {
      expectedQty += item.expectedQty;
      actualQty += item.actualQty;
      const variance = item.actualQty - item.expectedQty;
      let lineStatus: BulkKlopSkuLine['status'];
      if (item.expectedQty <= 0 && item.actualQty > 0) {
        lineStatus = 'EXTRA';
        problems.push(`SKU ${item.sku} ada di Barang Masuk (${item.actualQty} PCS) tetapi tidak ada di Surat Jalan.`);
      } else if (item.actualQty <= 0) {
        lineStatus = 'MENUNGGU';
      } else if (variance === 0) {
        lineStatus = 'COCOK';
      } else {
        lineStatus = 'SELISIH';
        problems.push(
          `Selisih SKU ${item.sku}: Dokumen ${item.expectedQty} vs Aktual ${item.actualQty} (${variance > 0 ? '+' : ''}${variance}).`
        );
      }
      lines.push({
        sjNumber: acc.sjNumber,
        poNumbers: [...item.poSet],
        sku: item.sku,
        barcode: item.barcode,
        nama: item.nama,
        expectedQty: item.expectedQty,
        actualQty: item.actualQty,
        variance,
        status: lineStatus,
      });
    }

    lines.sort(
      (a, b) => Number(b.variance !== 0) - Number(a.variance !== 0) || a.sku.localeCompare(b.sku)
    );

    const supplierMismatch = supplierSet.size > 1;
    if (supplierMismatch) {
      problems.unshift(`Supplier berbeda: ${[...supplierSet].join(' vs ')}.`);
    }

    const hasRegister = acc.regRows.length > 0 && expectedQty > 0;
    const hasActual = acc.receiptRows.length > 0;
    const allLinesExactMatch =
      hasRegister &&
      lines.length > 0 &&
      lines.every((ln) => ln.expectedQty > 0 && ln.actualQty === ln.expectedQty);

    let status: BulkKlopDocStatus;
    if (!hasRegister) {
      status = 'BERMASALAH';
      if (!problems.length) problems.push('Belum ada dokumen Surat Jalan untuk penerimaan ini.');
    } else if (supplierMismatch || acc.extraProblems.length > 0) {
      status = 'BERMASALAH';
    } else if (!hasActual) {
      status = 'MENUNGGU';
      problems.push('Belum ada Barang Masuk aktual dari Stockkeeper.');
    } else if (allLinesExactMatch) {
      status = pendingReceiptCount > 0 ? 'COCOK' : 'DONE';
    } else {
      status = 'SELISIH';
    }

    const isLegacyPending = status !== 'DONE' && Boolean(acc.tgl && acc.tgl < todayRef);

    out.push({
      docKey: acc.docKey,
      sjNumber: acc.sjNumber,
      poNumbers: [...poSet],
      tgl: acc.tgl,
      receiptDates: [...receiptDateSet].sort(),
      vehiclePlate,
      driverName,
      supplier: primarySupplier || [...supplierSet][0] || '',
      createdBy: [...creatorSet],
      totalSkus: lines.length,
      expectedQty,
      actualQty,
      hasActual,
      variance: actualQty - expectedQty,
      status,
      isLegacyPending,
      pendingReceiptCount,
      doneReceiptCount,
      problems,
      lines,
      matchedReceiptIds,
      plateBindings: acc.plateBindings,
    });
  }

  return out;
}

export function evaluateBulkKlopSelection(
  catalog: BulkKlopDocumentRow[],
  selectedDocKeys: string[]
): BulkKlopEvaluation {
  const byKey = new Map(catalog.map((d) => [d.docKey, d]));
  const seenKeys = new Set<string>();
  const documents: BulkKlopDocumentRow[] = [];

  for (const key of selectedDocKeys) {
    if (!key || seenKeys.has(key)) continue;
    seenKeys.add(key);
    const doc = byKey.get(key);
    if (doc) documents.push(doc);
  }

  const uniquePos = new Set<string>();
  const skuMap = new Map<string, BulkKlopSkuAggregate>();
  const poTotals: BulkKlopPoAggregate[] = [];
  const matchedDocs: BulkKlopDocumentRow[] = [];
  const mismatchDocs: BulkKlopDocumentRow[] = [];
  const problemDocs: BulkKlopDocumentRow[] = [];

  let totalExpectedQty = 0;
  let totalActualQty = 0;
  let doneCount = 0;

  for (const doc of documents) {
    totalExpectedQty += doc.expectedQty;
    totalActualQty += doc.actualQty;

    if (doc.status === 'COCOK') matchedDocs.push(doc);
    else if (doc.status === 'SELISIH') mismatchDocs.push(doc);
    else {
      if (doc.status === 'DONE') doneCount++;
      problemDocs.push(doc);
    }

    const poList = doc.poNumbers.length ? doc.poNumbers : [doc.sjNumber];
    for (const po of poList) uniquePos.add(po);

    // Aggregate per PO preserving exact SJ origin (never mixes POs across SJs)
    const poBucket = new Map<string, { skuSet: Set<string>; expectedQty: number; actualQty: number }>();
    for (const ln of doc.lines) {
      const targetPo = ln.poNumbers[0] || doc.poNumbers[0] || doc.sjNumber;
      const b = poBucket.get(targetPo) || { skuSet: new Set<string>(), expectedQty: 0, actualQty: 0 };
      b.skuSet.add(ln.sku);
      b.expectedQty += ln.expectedQty;
      b.actualQty += ln.actualQty;
      poBucket.set(targetPo, b);

      // Aggregate per SKU preserving full origin list (SJ + PO)
      const sAgg = skuMap.get(ln.sku) || {
        sku: ln.sku,
        barcode: ln.barcode,
        nama: ln.nama,
        expectedQty: 0,
        actualQty: 0,
        variance: 0,
        origins: [],
      };
      sAgg.expectedQty += ln.expectedQty;
      sAgg.actualQty += ln.actualQty;
      sAgg.variance = sAgg.actualQty - sAgg.expectedQty;
      sAgg.origins.push({
        docKey: doc.docKey,
        sjNumber: doc.sjNumber,
        poNumbers: ln.poNumbers.length ? ln.poNumbers : doc.poNumbers,
        tgl: doc.tgl,
        expectedQty: ln.expectedQty,
        actualQty: ln.actualQty,
        variance: ln.variance,
      });
      skuMap.set(ln.sku, sAgg);
    }

    for (const [poNo, b] of poBucket.entries()) {
      poTotals.push({
        key: `${doc.docKey}|${poNo}`,
        poNumber: poNo,
        sjNumber: doc.sjNumber,
        docKey: doc.docKey,
        tgl: doc.tgl,
        skuCount: b.skuSet.size,
        expectedQty: b.expectedQty,
        actualQty: b.actualQty,
        variance: b.actualQty - b.expectedQty,
        status: doc.status,
      });
    }
  }

  const skuTotals = [...skuMap.values()].sort(
    (a, b) => Number(b.variance !== 0) - Number(a.variance !== 0) || a.sku.localeCompare(b.sku)
  );
  poTotals.sort(
    (a, b) => Number(b.variance !== 0) - Number(a.variance !== 0) || a.poNumber.localeCompare(b.poNumber)
  );

  return {
    selectedCount: documents.length,
    uniquePoCount: uniquePos.size,
    uniqueSkuCount: skuTotals.length,
    totalExpectedQty,
    totalActualQty,
    totalVariance: totalActualQty - totalExpectedQty,
    matchedCount: matchedDocs.length,
    mismatchCount: mismatchDocs.length,
    problemCount: problemDocs.length,
    doneCount,
    documents,
    matchedDocs,
    mismatchDocs,
    problemDocs,
    poTotals,
    skuTotals,
  };
}

export function applyBulkKlopSubmission(
  warehouseData: Record<string, unknown>,
  selectedDocKeys: string[],
  options: {
    actor: string;
    idempotencyKey: string;
    nowWib: string;
    nowMs: number;
    todayIso?: string;
  }
): BulkKlopApplyResult {
  const actor = String(options.actor || 'Admin Gudang').trim().slice(0, 120) || 'Admin Gudang';
  const nowWib = String(options.nowWib || '').trim();
  const idempotencyKey = String(options.idempotencyKey || '').trim();

  const rawRegister = Array.isArray(warehouseData.inboundRegister) ? warehouseData.inboundRegister : [];
  const rawMasuk = Array.isArray(warehouseData.masuk) ? warehouseData.masuk : [];

  const catalog = buildBulkKlopCatalog(rawRegister, rawMasuk, options.todayIso);
  const catalogByKey = new Map(catalog.map((d) => [d.docKey, d]));

  const activeRegByDoc = new Map<string, Record<string, any>[]>();
  for (const r of rawRegister) {
    if (!isActive(r)) continue;
    const dk = datedKey(r);
    if (!dk) continue;
    const list = activeRegByDoc.get(dk) || [];
    list.push(r);
    activeRegByDoc.set(dk, list);
  }

  const activeMasukById = new Map<string, Record<string, any>>();
  for (const r of rawMasuk) {
    if (!isActive(r)) continue;
    const id = String(r.id || '').trim();
    if (id) activeMasukById.set(id, r);
  }

  const seenDocs = new Set<string>();
  const touchedReceiptIds = new Set<string>();
  const succeeded: BulkKlopSubmittedItem[] = [];
  const skipped: BulkKlopSkippedOrFailedItem[] = [];
  const failed: BulkKlopSkippedOrFailedItem[] = [];
  let totalSubmittedQty = 0;
  let totalSubmittedReceipts = 0;

  for (const rawKey of selectedDocKeys) {
    const docKey = String(rawKey || '').trim();
    if (!docKey || seenDocs.has(docKey)) continue;
    seenDocs.add(docKey);

    const doc = catalogByKey.get(docKey);
    if (!doc) {
      let fallbackSj = docKey;
      let fallbackTgl = '';
      try {
        const parsed = JSON.parse(docKey);
        if (Array.isArray(parsed)) {
          fallbackSj = String(parsed[0] || docKey);
          fallbackTgl = String(parsed[1] || '');
        }
      } catch {
        // ignore
      }
      failed.push({
        docKey,
        sjNumber: fallbackSj,
        poNumbers: [],
        tgl: fallbackTgl,
        reason: 'Dokumen Surat Jalan tidak ditemukan pada data gudang saat ini.',
      });
      continue;
    }

    if (doc.status === 'DONE') {
      skipped.push({
        docKey: doc.docKey,
        sjNumber: doc.sjNumber,
        poNumbers: doc.poNumbers,
        tgl: doc.tgl,
        status: doc.status,
        reason: 'Dokumen sudah berstatus Done sebelumnya (tidak diproses dua kali).',
      });
      continue;
    }

    if (doc.status !== 'COCOK') {
      failed.push({
        docKey: doc.docKey,
        sjNumber: doc.sjNumber,
        poNumbers: doc.poNumbers,
        tgl: doc.tgl,
        status: doc.status,
        reason: doc.problems.join(' ') || `Dokumen berstatus ${doc.status} dan belum memenuhi syarat validasi.`,
      });
      continue;
    }

    const regRows = activeRegByDoc.get(doc.docKey) || [];
    const header = regRows[0];
    if (!header) {
      failed.push({
        docKey: doc.docKey,
        sjNumber: doc.sjNumber,
        poNumbers: doc.poNumbers,
        tgl: doc.tgl,
        status: 'BERMASALAH',
        reason: 'Header dokumen Surat Jalan tidak ditemukan.',
      });
      continue;
    }

    const targets: Record<string, any>[] = [];
    let overlapError = false;
    for (const rid of doc.matchedReceiptIds) {
      if (touchedReceiptIds.has(rid)) {
        overlapError = true;
        break;
      }
      const row = activeMasukById.get(rid);
      if (row && !isDoneRow(row)) targets.push(row);
    }

    if (overlapError) {
      failed.push({
        docKey: doc.docKey,
        sjNumber: doc.sjNumber,
        poNumbers: doc.poNumbers,
        tgl: doc.tgl,
        status: 'BERMASALAH',
        reason: 'Terdeteksi baris Barang Masuk ganda antar-SJ; proses dibatalkan untuk dokumen ini demi keamanan stok.',
      });
      continue;
    }

    if (targets.length === 0) {
      skipped.push({
        docKey: doc.docKey,
        sjNumber: doc.sjNumber,
        poNumbers: doc.poNumbers,
        tgl: doc.tgl,
        status: 'DONE',
        reason: 'Seluruh baris Barang Masuk untuk dokumen ini sudah Done.',
      });
      continue;
    }

    // Apply approval metadata without modifying actual qty, stock ledger, or cross-SJ PO linkage
    let docQty = 0;
    for (const row of targets) {
      const rid = String(row.id || '');
      touchedReceiptIds.add(rid);
      const binding = doc.plateBindings[rid];
      if (binding && !documentNumber(row)) {
        row.noDoc = documentNumber(header) || binding.sjNumber;
        row.sjNumber = binding.sjNumber;
        if (!row.poNumber) row.poNumber = binding.poNumber;
        if (!row.po_delivery_number) row.po_delivery_number = binding.poNumber;
        if (binding.arrivalId && !row.arrivalId) row.arrivalId = binding.arrivalId;
        if (binding.inboundLineId && !row.inboundLineId) row.inboundLineId = binding.inboundLineId;
      }
      row.inboundQty = Number(row.qty || 0);
      row.sjApprovalDocument = documentNumber(header) || doc.sjNumber;
      row.sjApprovalDate = parseDate(header.tgl) || String(header.tgl || doc.tgl || '');
      row.ancanthoDone = true;
      row.ancanthoBy = actor;
      row.ancanthoAt = nowWib;
      row.bulkKlopId = idempotencyKey;
      if (!row.supplier && header.supplier) row.supplier = header.supplier;
      if (!row.vehicle_plate_number && (header.vehicle_plate_number || header.noPlat)) {
        const pl = normPlate(header.vehicle_plate_number || header.noPlat);
        row.vehicle_plate_number = pl;
        row.noPlat = pl;
      }
      if (!row.driver_name && (header.driver_name || header.driver)) {
        const drv = String(header.driver_name || header.driver || '').trim();
        row.driver_name = drv;
        row.driver = drv;
      }
      if (!row.po_delivery_number && header.po_delivery_number) {
        row.po_delivery_number = header.po_delivery_number;
      }
      row.updated_at = nowWib;
      row.updated_by = actor;
      docQty += Number(row.qty || 0);
    }

    totalSubmittedQty += docQty;
    totalSubmittedReceipts += targets.length;
    succeeded.push({
      docKey: doc.docKey,
      sjNumber: doc.sjNumber,
      poNumbers: doc.poNumbers,
      tgl: doc.tgl,
      receiptCount: targets.length,
      totalQty: docQty,
    });
  }

  if (succeeded.length > 0) {
    const existingLogs = Array.isArray(warehouseData.auditLogs) ? warehouseData.auditLogs : [];
    const auditEntry = {
      id: `bk_${options.nowMs.toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      timestamp_wib: nowWib,
      timestamp_ms: options.nowMs,
      module: 'SURAT_JALAN',
      action: 'BULK_KLOP_SUBMIT',
      actor,
      entity_id: idempotencyKey,
      entity_label: `${succeeded.length} Surat Jalan (${totalSubmittedQty} PCS)`,
      summary: `Bulk Klop Submit ${succeeded.length} Surat Jalan (${totalSubmittedReceipts} baris Barang Masuk, ${totalSubmittedQty} PCS)${failed.length ? ` · ${failed.length} gagal/selisih` : ''}${skipped.length ? ` · ${skipped.length} dilewati` : ''}`,
      after: {
        idempotencyKey,
        submittedAt: nowWib,
        actor,
        succeededCount: succeeded.length,
        skippedCount: skipped.length,
        failedCount: failed.length,
        totalSubmittedQty,
        totalSubmittedReceipts,
        succeededDocs: succeeded.map((s) => s.sjNumber),
      },
    };
    warehouseData.auditLogs = [auditEntry, ...existingLogs].slice(0, 1500);
  }

  return {
    mutated: succeeded.length > 0,
    succeeded,
    skipped,
    failed,
    totalSubmittedQty,
    totalSubmittedReceipts,
  };
}

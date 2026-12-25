import { datedKey, documentNumber } from './documentDates.js';
import { normBarcode, normSku, parseDate, todayISO } from '../utils/format.js';

export type ReconciliationStatus =
  | 'MATCHED'
  | 'PARTIALLY_MATCHED'
  | 'UNMATCHED'
  | 'QUANTITY_MISMATCH'
  | 'DUPLICATE'
  | 'INVALID_REFERENCE'
  | 'ALREADY_COMPLETED'
  | 'REQUIRES_MANUAL_REVIEW';

export interface ReconciliationSkuLine {
  sjNumber: string;
  poNumbers: string[];
  sku: string;
  barcode: string;
  nama: string;
  expectedQty: number;
  actualQty: number;
  matchedQty: number;
  unmatchedQty: number;
  variance: number;
  lineStatus: 'MATCHED' | 'PARTIAL' | 'UNMATCHED' | 'MISMATCH' | 'EXTRA' | 'DUPLICATE' | 'INVALID';
}

export interface ReconciliationBinding {
  sjNumber: string;
  poNumber: string;
  arrivalId: string;
  inboundLineId: string;
  matchSource: 'line_id' | 'sj_exact' | 'po_exact' | 'plate_sku';
}

export interface ReconciliationDocumentItem {
  docKey: string;
  warehouseId: string;
  sjNumber: string;
  poNumbers: string[];
  tgl: string;
  receiptDates: string[];
  supplier: string;
  vehiclePlate: string;
  driverName: string;
  skuCount: number;
  totalQty: number;
  actualQty: number;
  matchedQty: number;
  unmatchedQty: number;
  variance: number;
  status: ReconciliationStatus;
  eligible: boolean;
  isHistorical: boolean;
  pendingReceiptCount: number;
  doneReceiptCount: number;
  validationMessage: string;
  issues: string[];
  lines: ReconciliationSkuLine[];
  matchedReceiptIds: string[];
  bindings: Record<string, ReconciliationBinding>;
}

export interface ReconciliationSummary {
  totalHistorical: number;
  totalAll: number;
  eligible: number;
  matched: number;
  partiallyMatched: number;
  unmatched: number;
  quantityMismatch: number;
  duplicate: number;
  invalidReference: number;
  alreadyCompleted: number;
  requiresManualReview: number;
  needsReview: number;
  failedCategory: number;
}

export interface ReconciliationPreviewFilter {
  scope?: 'legacy' | 'all';
  status?: string;
  sj?: string;
  po?: string;
  sku?: string;
  dateFrom?: string;
  dateTo?: string;
  sort?: 'oldest' | 'newest';
  page?: number;
  pageSize?: number;
}

export interface ReconciliationPreviewResult {
  warehouseId: string;
  summary: ReconciliationSummary;
  eligibleDocKeys: string[];
  items: Omit<ReconciliationDocumentItem, 'bindings'>[];
  pagination: {
    page: number;
    pageSize: number;
    totalFiltered: number;
    totalPages: number;
  };
}

export interface ReconciliationSucceededRecord {
  docKey: string;
  sjNumber: string;
  poNumbers: string[];
  tgl: string;
  skuCount: number;
  receiptCount: number;
  totalQty: number;
  resultingStatus: 'ALREADY_COMPLETED';
}

export interface ReconciliationOutcomeRecord {
  docKey: string;
  sjNumber: string;
  poNumbers: string[];
  tgl: string;
  status: ReconciliationStatus;
  reason: string;
}

export interface ReconciliationExecutionRun {
  executionId: string;
  idempotencyKey: string;
  warehouseId: string;
  executedBy: string;
  executedByEmail: string;
  executedAt: string;
  executedAtMs: number;
  isRetry: boolean;
  batchIndex: number;
  totalBatches: number;
  selectedCount: number;
  succeededCount: number;
  skippedCount: number;
  failedCount: number;
  totalReconciledQty: number;
  totalReconciledReceipts: number;
  succeeded: ReconciliationSucceededRecord[];
  skipped: ReconciliationOutcomeRecord[];
  failed: ReconciliationOutcomeRecord[];
}

export interface ReconciliationBatchResult {
  mutated: boolean;
  run: ReconciliationExecutionRun;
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

function normRef(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase()
    .slice(0, 128);
}

function normPlate(raw: unknown): string {
  return normRef(raw).slice(0, 64);
}

function normSupplier(raw: unknown): string {
  return normRef(raw);
}

function rowSjRef(row: Record<string, any>): string {
  return normRef(row.sjNumber || row.noDoc || row.po_delivery_number || '');
}

function rowPoRef(row: Record<string, any>): string {
  return normRef(row.poNumber || row.po_delivery_number || row.noDoc || '');
}

function buildMasterSkuResolver(masterRaw: unknown): (row: Record<string, any>) => {
  sku: string;
  barcode: string;
  nama: string;
} {
  const bySku = new Map<string, { sku: string; barcode: string; nama: string }>();
  const byBc = new Map<string, { sku: string; barcode: string; nama: string }>();

  for (const m of Array.isArray(masterRaw) ? masterRaw : []) {
    if (!isActive(m)) continue;
    const s = normSku(m.sku);
    const b = normBarcode(m.barcode);
    const entry = { sku: s, barcode: b, nama: String(m.nama || '').trim() };
    if (s && !bySku.has(s)) bySku.set(s, entry);
    if (b && !byBc.has(b)) byBc.set(b, entry);
  }

  return (row: Record<string, any>) => {
    const rawSku = normSku(row.sku);
    const rawBc = normBarcode(row.barcode);
    const hit = (rawSku && bySku.get(rawSku)) || (rawBc && byBc.get(rawBc)) || null;
    const sku = hit?.sku || rawSku || normSku(rawBc);
    const barcode = rawBc || hit?.barcode || '';
    const nama = String(row.nama || hit?.nama || sku || '').trim();
    return { sku, barcode, nama };
  };
}

/**
 * Builds the authoritative, server-verifiable reconciliation catalog across ALL
 * Surat Jalan records in a warehouse (never restricted to visible UI pagination).
 */
export function buildReconciliationCatalog(
  warehouseData: Record<string, unknown>,
  warehouseId: string,
  referenceTodayIso?: string
): ReconciliationDocumentItem[] {
  const activeReg = (Array.isArray(warehouseData.inboundRegister) ? warehouseData.inboundRegister : []).filter(isActive);
  const activeMasuk = (Array.isArray(warehouseData.masuk) ? warehouseData.masuk : []).filter(isActive);
  const resolveProduct = buildMasterSkuResolver(warehouseData.master);
  const todayRef = parseDate(referenceTodayIso) || todayISO();

  interface DocAcc {
    docKey: string;
    sjNumber: string;
    tgl: string;
    regRows: Record<string, any>[];
    receiptRows: Record<string, any>[];
    bindings: Record<string, ReconciliationBinding>;
    invalidIssues: string[];
    duplicateIssues: string[];
    reviewIssues: string[];
  }

  const docsByKey = new Map<string, DocAcc>();
  const regLineById = new Map<string, { docKey: string; row: Record<string, any>; sku: string }>();

  // Deterministic lookup indices (EXACT identifiers only — never fuzzy name/qty matching)
  const docKeysBySj = new Map<string, Set<string>>();
  const docKeysBySjDate = new Map<string, Set<string>>();
  const docKeysByPoSku = new Map<string, Set<string>>();
  const docKeysByPoDateSku = new Map<string, Set<string>>();
  const docKeysByPlateSku = new Map<string, Set<string>>();
  const docKeysByPlateDateSku = new Map<string, Set<string>>();

  const addIndex = (map: Map<string, Set<string>>, key: string, docKey: string) => {
    if (!key) return;
    let set = map.get(key);
    if (!set) {
      set = new Set<string>();
      map.set(key, set);
    }
    set.add(docKey);
  };

  const ensureDoc = (docKey: string, sjNumber: string, tgl: string): DocAcc => {
    let acc = docsByKey.get(docKey);
    if (!acc) {
      acc = {
        docKey,
        sjNumber,
        tgl,
        regRows: [],
        receiptRows: [],
        bindings: {},
        invalidIssues: [],
        duplicateIssues: [],
        reviewIssues: [],
      };
      docsByKey.set(docKey, acc);
    }
    return acc;
  };

  // STEP 1: Load and validate ALL register rows (including invalid/malformed historical rows)
  let invalidCounter = 0;
  for (const row of activeReg) {
    const sjNo = documentNumber(row) || rowSjRef(row);
    const poNo = rowPoRef(row);
    const rawTgl = parseDate(row.tgl) || String(row.tgl || '').trim();
    const prod = resolveProduct(row);
    const qtyNum = Number(row.qty);
    const validQty = Number.isFinite(qtyNum) && qtyNum > 0 && Number.isInteger(qtyNum);

    let dk = datedKey(row);
    if (!dk) {
      invalidCounter++;
      dk = JSON.stringify([sjNo || `INVALID-${row.id || invalidCounter}`, rawTgl || '']);
    }
    const acc = ensureDoc(dk, sjNo || '(TANPA NO. SJ)', rawTgl);
    acc.regRows.push(row);

    if (!sjNo) acc.invalidIssues.push('Nomor Surat Jalan / referensi dokumen kosong.');
    if (!parseDate(row.tgl)) acc.invalidIssues.push(`Tanggal Surat Jalan tidak valid (${String(row.tgl || 'kosong')}).`);
    if (!prod.sku) acc.invalidIssues.push('SKU / Barcode produk pada baris Surat Jalan kosong.');
    if (!validQty) acc.invalidIssues.push(`Qty Surat Jalan untuk ${prod.sku || 'item'} tidak valid (${String(row.qty ?? '')}).`);

    const rid = String(row.id || '').trim();
    if (rid) regLineById.set(rid, { docKey: dk, row, sku: prod.sku });

    if (sjNo) {
      addIndex(docKeysBySj, sjNo, dk);
      if (rawTgl) addIndex(docKeysBySjDate, `${sjNo}|${rawTgl}`, dk);
    }
    if (poNo && prod.sku) {
      addIndex(docKeysByPoSku, `${poNo}|${prod.sku}`, dk);
      if (rawTgl) addIndex(docKeysByPoDateSku, `${poNo}|${rawTgl}|${prod.sku}`, dk);
    }
    const plate = normPlate(row.vehicle_plate_number || row.noPlat);
    if (plate && prod.sku) {
      addIndex(docKeysByPlateSku, `${plate}|${prod.sku}`, dk);
      if (rawTgl) addIndex(docKeysByPlateDateSku, `${plate}|${rawTgl}|${prod.sku}`, dk);
    }
  }

  // Detect duplicate register lines inside the same SJ: identical (SJ, PO, SKU, qty) with distinct IDs
  for (const acc of docsByKey.values()) {
    const lineSigCount = new Map<string, number>();
    for (const r of acc.regRows) {
      const prod = resolveProduct(r);
      const poNo = rowPoRef(r);
      const expNo = normRef(r.exp);
      const qtyNum = Number(r.qty || 0);
      if (!prod.sku || !(qtyNum > 0)) continue;
      const sig = `${poNo}|${prod.sku}|${expNo}|${qtyNum}`;
      lineSigCount.set(sig, (lineSigCount.get(sig) || 0) + 1);
    }
    for (const [sig, cnt] of lineSigCount.entries()) {
      if (cnt > 1) {
        const [poNo, sku, _expStr, qtyStr] = sig.split('|');
        acc.duplicateIssues.push(
          `Terdeteksi ${cnt} baris duplikat pada SJ ${acc.sjNumber} untuk PO ${poNo || '-'} / SKU ${sku} (Qty ${qtyStr}).`
        );
      }
    }
  }

  // STEP 2: Single-assignment deterministic receipt matching across 4 ordered passes
  const assignedReceiptIds = new Set<string>();
  const deferredPass2: Record<string, any>[] = [];
  const deferredPass3: Record<string, any>[] = [];

  const attachReceipt = (
    acc: DocAcc,
    row: Record<string, any>,
    sku: string,
    matchSource: ReconciliationBinding['matchSource'],
    matchedRegLine?: Record<string, any>
  ) => {
    const recId = String(row.id || '').trim();
    if (recId && assignedReceiptIds.has(recId)) return;
    acc.receiptRows.push(row);
    if (recId) {
      assignedReceiptIds.add(recId);
      const regHit =
        matchedRegLine ||
        acc.regRows.find((r) => resolveProduct(r).sku === sku) ||
        acc.regRows[0];
      if (regHit) {
        acc.bindings[recId] = {
          sjNumber: acc.sjNumber,
          poNumber: rowPoRef(regHit) || acc.sjNumber,
          arrivalId: String(regHit.arrivalId || '').trim(),
          inboundLineId: String(regHit.id || '').trim(),
          matchSource,
        };
      }
    }
  };

  // Pass 1: Direct inboundLineId OR already-approved (sjApprovalDocument + sjApprovalDate)
  for (const row of activeMasuk) {
    const prod = resolveProduct(row);
    const linkedLineId = String(row.inboundLineId || '').trim();
    if (linkedLineId && regLineById.has(linkedLineId)) {
      const target = regLineById.get(linkedLineId)!;
      const acc = docsByKey.get(target.docKey)!;
      attachReceipt(acc, row, prod.sku, 'line_id', target.row);
      continue;
    }

    if (isDoneRow(row) && row.sjApprovalDocument && row.sjApprovalDate) {
      const approvedDk = datedKey({ noDoc: row.sjApprovalDocument, tgl: row.sjApprovalDate });
      const acc = docsByKey.get(approvedDk);
      if (acc) {
        attachReceipt(acc, row, prod.sku, 'sj_exact');
        continue;
      }
    }

    deferredPass2.push(row);
  }

  // Pass 2: Exact SJ Number or Exact PO Number matching (supports cross-day unique refs!)
  for (const row of deferredPass2) {
    const prod = resolveProduct(row);
    const rTgl = parseDate(row.tgl) || String(row.tgl || '').trim();
    const rSj = normRef(row.sjNumber || row.noDoc || '');
    const rPo = normRef(row.poNumber || row.po_delivery_number || '');
    const rAnyDoc = rSj || rPo;

    let targetDocKey = '';
    let matchSource: ReconciliationBinding['matchSource'] = 'sj_exact';

    // 2A: Exact SJ Number (same date first, then unique across dates)
    if (rSj) {
      const sameDate = [...(docKeysBySjDate.get(`${rSj}|${rTgl}`) || [])];
      const allBySj = [...(docKeysBySj.get(rSj) || [])];
      if (sameDate.length === 1) {
        targetDocKey = sameDate[0];
        matchSource = 'sj_exact';
      } else if (allBySj.length === 1) {
        targetDocKey = allBySj[0];
        matchSource = 'sj_exact';
      } else if (allBySj.length > 1 && prod.sku) {
        // Disambiguate multi-date SJ ONLY if exact PO+SKU narrows to exactly 1 SJ
        const bySkuCandidates = allBySj.filter((dk) => {
          const a = docsByKey.get(dk);
          return a && a.regRows.some((r) => resolveProduct(r).sku === prod.sku);
        });
        if (bySkuCandidates.length === 1) {
          targetDocKey = bySkuCandidates[0];
          matchSource = 'sj_exact';
        } else if (bySkuCandidates.length > 1) {
          for (const dk of bySkuCandidates) {
            const a = docsByKey.get(dk);
            const msg = `Nomor SJ ${rSj} muncul di ${bySkuCandidates.length} tanggal berbeda untuk SKU ${prod.sku}; perlu verifikasi manual.`;
            if (a && !a.reviewIssues.includes(msg)) a.reviewIssues.push(msg);
          }
          continue;
        }
      }
    }

    // 2B: Exact PO Number + SKU matching (resolves legacy rows where Stockkeeper typed PO instead of SJ!)
    if (!targetDocKey && prod.sku) {
      const poCandidatesToTry = [...new Set([rPo, rSj].filter(Boolean))];
      for (const poCandidate of poCandidatesToTry) {
        const sameDatePo = [...(docKeysByPoDateSku.get(`${poCandidate}|${rTgl}|${prod.sku}`) || [])];
        const allPo = [...(docKeysByPoSku.get(`${poCandidate}|${prod.sku}`) || [])];
        if (sameDatePo.length === 1) {
          targetDocKey = sameDatePo[0];
          matchSource = 'po_exact';
          break;
        }
        if (allPo.length === 1) {
          targetDocKey = allPo[0];
          matchSource = 'po_exact';
          break;
        }
        if (allPo.length > 1) {
          for (const dk of allPo) {
            const a = docsByKey.get(dk);
            const msg = `Nomor PO ${poCandidate} untuk SKU ${prod.sku} muncul di ${allPo.length} Surat Jalan berbeda; perlu tinjauan manual agar tidak tertukar.`;
            if (a && !a.reviewIssues.includes(msg)) a.reviewIssues.push(msg);
          }
          targetDocKey = '__AMBIGUOUS__';
          break;
        }
      }
    }

    if (targetDocKey === '__AMBIGUOUS__') continue;

    if (targetDocKey) {
      const acc = docsByKey.get(targetDocKey);
      if (acc) {
        attachReceipt(acc, row, prod.sku, matchSource);
        continue;
      }
    }

    if (rAnyDoc) {
      // Orphan incoming receipt carrying an explicit SJ/PO ref that does not exist in inboundRegister
      const orphanKey = datedKey(row) || JSON.stringify([rAnyDoc, rTgl]);
      const orphanAcc = ensureDoc(orphanKey, rAnyDoc, rTgl);
      const msg = `Penerimaan Barang Masuk merujuk dokumen ${rAnyDoc} tetapi dokumen Surat Jalan tidak ditemukan di register.`;
      if (!orphanAcc.invalidIssues.includes(msg)) orphanAcc.invalidIssues.push(msg);
      attachReceipt(orphanAcc, row, prod.sku, 'sj_exact');
      continue;
    }

    deferredPass3.push(row);
  }

  // Pass 3: Unambiguous Vehicle Plate + SKU matching for Stockkeeper manual inputs (no SJ/PO number)
  for (const row of deferredPass3) {
    const prod = resolveProduct(row);
    const plate = normPlate(row.vehicle_plate_number || row.noPlat);
    if (!plate || !prod.sku) continue;
    const rTgl = parseDate(row.tgl) || String(row.tgl || '').trim();

    const sameDateDocs = [...(docKeysByPlateDateSku.get(`${plate}|${rTgl}|${prod.sku}`) || [])];
    const allPlateDocs = [...(docKeysByPlateSku.get(`${plate}|${prod.sku}`) || [])];

    let targetDocKey = '';
    if (sameDateDocs.length === 1) {
      targetDocKey = sameDateDocs[0];
    } else if (sameDateDocs.length > 1) {
      for (const dk of sameDateDocs) {
        const a = docsByKey.get(dk);
        const msg = `SKU ${prod.sku} pada plat ${plate} (${rTgl}) cocok ke ${sameDateDocs.length} SJ berbeda; lengkapi referensi SJ/PO untuk verifikasi manual.`;
        if (a && !a.reviewIssues.includes(msg)) a.reviewIssues.push(msg);
      }
      continue;
    } else if (allPlateDocs.length === 1) {
      targetDocKey = allPlateDocs[0];
    }

    if (targetDocKey) {
      const acc = docsByKey.get(targetDocKey);
      if (acc) attachReceipt(acc, row, prod.sku, 'plate_sku');
    }
  }

  // STEP 3: Aggregate per-SKU & per-PO quantities and classify each Surat Jalan into exact 8 statuses
  const catalog: ReconciliationDocumentItem[] = [];

  for (const acc of docsByKey.values()) {
    const poSet = new Set<string>();
    const supplierSet = new Set<string>();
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
      hasInvalidReg: boolean;
      hasDupReg: boolean;
    }

    const skuMap = new Map<string, SkuAgg>();
    const regDupCheck = new Map<string, number>();

    for (const r of acc.regRows) {
      const po = rowPoRef(r);
      if (po) poSet.add(po);
      const sup = normSupplier(r.supplier);
      if (sup) {
        supplierSet.add(sup);
        if (!primarySupplier) primarySupplier = sup;
      }
      const pl = normPlate(r.vehicle_plate_number || r.noPlat);
      if (pl && !vehiclePlate) vehiclePlate = pl;
      const drv = String(r.driver_name || r.driver || '').trim();
      if (drv && !driverName) driverName = drv;

      const prod = resolveProduct(r);
      const qtyNum = Number(r.qty);
      const validQty = Number.isFinite(qtyNum) && qtyNum > 0 && Number.isInteger(qtyNum);
      if (!prod.sku) continue;

      const sig = `${po}|${prod.sku}|${normRef(r.exp)}|${validQty ? qtyNum : 0}`;
      regDupCheck.set(sig, (regDupCheck.get(sig) || 0) + 1);

      const entry = skuMap.get(prod.sku) || {
        sku: prod.sku,
        barcode: prod.barcode,
        nama: prod.nama || prod.sku,
        poSet: new Set<string>(),
        expectedQty: 0,
        actualQty: 0,
        hasInvalidReg: false,
        hasDupReg: false,
      };
      if (po) entry.poSet.add(po);
      if (!entry.barcode && prod.barcode) entry.barcode = prod.barcode;
      if (validQty) entry.expectedQty += qtyNum;
      else entry.hasInvalidReg = true;
      if ((regDupCheck.get(sig) || 0) > 1) entry.hasDupReg = true;
      skuMap.set(prod.sku, entry);
    }

    let pendingReceiptCount = 0;
    let doneReceiptCount = 0;
    const matchedReceiptIds: string[] = [];
    const receiptSigCount = new Map<string, { count: number; sku: string; qty: number }>();

    for (const r of acc.receiptRows) {
      if (r.id) matchedReceiptIds.push(String(r.id));
      if (isDoneRow(r)) doneReceiptCount++;
      else pendingReceiptCount++;

      const sup = normSupplier(r.supplier);
      if (sup) supplierSet.add(sup);
      const pl = normPlate(r.vehicle_plate_number || r.noPlat);
      if (pl && !vehiclePlate) vehiclePlate = pl;
      const rtgl = parseDate(r.tgl) || String(r.tgl || '').trim();
      if (rtgl) receiptDateSet.add(rtgl);

      const prod = resolveProduct(r);
      const qtyNum = Number(r.qty || 0);
      if (!prod.sku) continue;

      // Detect suspicious identical double-click / duplicated receipt lines (same date, lok, sku, qty, by, tx_at)
      const rSig = `${rtgl}|${normRef(r.lok)}|${prod.sku}|${qtyNum}|${normRef(r.by)}|${String(r.tx_at || r.created_at || '').slice(0, 16)}`;
      const prevSig = receiptSigCount.get(rSig) || { count: 0, sku: prod.sku, qty: qtyNum };
      prevSig.count++;
      receiptSigCount.set(rSig, prevSig);

      const entry = skuMap.get(prod.sku) || {
        sku: prod.sku,
        barcode: prod.barcode,
        nama: prod.nama || prod.sku,
        poSet: new Set<string>(),
        expectedQty: 0,
        actualQty: 0,
        hasInvalidReg: false,
        hasDupReg: false,
      };
      const rPo = rowPoRef(r);
      if (rPo && entry.poSet.size === 0) entry.poSet.add(rPo);
      if (!entry.barcode && prod.barcode) entry.barcode = prod.barcode;
      if (Number.isFinite(qtyNum) && qtyNum > 0) entry.actualQty += qtyNum;
      skuMap.set(prod.sku, entry);
    }

    // Check whether identical receipt signatures caused overage (true duplicate incoming stock entry!)
    for (const info of receiptSigCount.values()) {
      if (info.count > 1) {
        const skuEntry = skuMap.get(info.sku);
        if (skuEntry && skuEntry.expectedQty > 0 && skuEntry.actualQty > skuEntry.expectedQty) {
          acc.duplicateIssues.push(
            `Terdeteksi ${info.count} baris Barang Masuk identik untuk SKU ${info.sku} (${info.qty} PCS) yang menyebabkan kelebihan qty.`
          );
        }
      }
    }

    const lines: ReconciliationSkuLine[] = [];
    let totalQty = 0;
    let actualQty = 0;
    let matchedQty = 0;
    let unmatchedQty = 0;
    let hasExtraSku = false;
    let hasAnyMismatch = false;
    let hasMatchedLine = false;
    let hasUnreceivedLine = false;
    let hasPartialLine = false;
    const mismatchIssues: string[] = [];

    for (const item of skuMap.values()) {
      totalQty += item.expectedQty;
      actualQty += item.actualQty;
      const variance = item.actualQty - item.expectedQty;
      const lineMatched = item.expectedQty > 0 && item.actualQty > 0 ? Math.min(item.expectedQty, item.actualQty) : 0;
      const lineUnmatched =
        Math.max(0, item.expectedQty - lineMatched) + Math.max(0, item.actualQty - lineMatched);
      matchedQty += lineMatched;
      unmatchedQty += lineUnmatched;

      let lineStatus: ReconciliationSkuLine['lineStatus'];
      if (item.hasInvalidReg) {
        lineStatus = 'INVALID';
      } else if (item.hasDupReg) {
        lineStatus = 'DUPLICATE';
      } else if (item.expectedQty <= 0 && item.actualQty > 0) {
        lineStatus = 'EXTRA';
        hasExtraSku = true;
        acc.reviewIssues.push(
          `SKU ${item.sku} ditemukan di Barang Masuk (${item.actualQty} PCS) tetapi tidak tercantum di Surat Jalan.`
        );
      } else if (item.actualQty <= 0) {
        lineStatus = 'UNMATCHED';
        hasUnreceivedLine = true;
      } else if (variance === 0) {
        lineStatus = 'MATCHED';
        hasMatchedLine = true;
      } else if (item.actualQty < item.expectedQty) {
        lineStatus = 'PARTIAL';
        hasPartialLine = true;
        hasAnyMismatch = true;
        mismatchIssues.push(
          `SKU ${item.sku}: Dokumen ${item.expectedQty} vs Aktual ${item.actualQty} (kurang ${item.expectedQty - item.actualQty} PCS).`
        );
      } else {
        lineStatus = 'MISMATCH';
        hasAnyMismatch = true;
        mismatchIssues.push(
          `SKU ${item.sku}: Dokumen ${item.expectedQty} vs Aktual ${item.actualQty} (+${variance} PCS).`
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
        matchedQty: lineMatched,
        unmatchedQty: lineUnmatched,
        variance,
        lineStatus,
      });
    }

    lines.sort((a, b) => Number(b.variance !== 0) - Number(a.variance !== 0) || a.sku.localeCompare(b.sku));

    if (supplierSet.size > 1) {
      acc.reviewIssues.unshift(`Supplier tidak konsisten: ${[...supplierSet].join(' vs ')}.`);
    }

    const hasRegister = acc.regRows.length > 0;
    const allSkusExactMatch =
      hasRegister &&
      lines.length > 0 &&
      lines.every((ln) => ln.expectedQty > 0 && ln.actualQty === ln.expectedQty && ln.lineStatus === 'MATCHED');

    // Exact 8-status classification (deterministic priority order)
    let status: ReconciliationStatus;
    if (!hasRegister || acc.invalidIssues.length > 0) {
      status = 'INVALID_REFERENCE';
    } else if (acc.duplicateIssues.length > 0) {
      status = 'DUPLICATE';
    } else if (acc.reviewIssues.length > 0 || hasExtraSku) {
      status = 'REQUIRES_MANUAL_REVIEW';
    } else if (actualQty === 0) {
      status = 'UNMATCHED';
    } else if (allSkusExactMatch) {
      status = pendingReceiptCount === 0 ? 'ALREADY_COMPLETED' : 'MATCHED';
    } else if (!hasAnyMismatch && hasMatchedLine && hasUnreceivedLine) {
      // Some SKUs fully matched, remaining SKUs not yet received, zero quantity mismatches
      status = 'PARTIALLY_MATCHED';
    } else {
      status = 'QUANTITY_MISMATCH';
    }

    const eligible = status === 'MATCHED' && pendingReceiptCount > 0;
    const isHistorical = Boolean(acc.tgl && acc.tgl < todayRef);

    const issues = [...acc.invalidIssues, ...acc.duplicateIssues, ...acc.reviewIssues, ...mismatchIssues];
    const validationMessage =
      status === 'MATCHED'
        ? `Cocok 100% (${lines.length} SKU · ${totalQty} PCS). Siap direkonsiliasi.`
        : status === 'ALREADY_COMPLETED'
          ? 'Seluruh baris Barang Masuk sudah berstatus Selesai (Done).'
          : status === 'UNMATCHED'
            ? 'Belum ada transaksi Barang Masuk yang cocok dengan SJ/PO/Plat ini.'
            : status === 'PARTIALLY_MATCHED'
              ? issues[0] || `Sebagian SKU cocok (${matchedQty}/${totalQty} PCS); sisa SKU belum diterima.`
              : issues[0] || `Status ${status} membutuhkan peninjauan.`;

    catalog.push({
      docKey: acc.docKey,
      warehouseId,
      sjNumber: acc.sjNumber,
      poNumbers: [...poSet],
      tgl: acc.tgl,
      receiptDates: [...receiptDateSet].sort(),
      supplier: primarySupplier || [...supplierSet][0] || '',
      vehiclePlate,
      driverName,
      skuCount: lines.length,
      totalQty,
      actualQty,
      matchedQty,
      unmatchedQty,
      variance: actualQty - totalQty,
      status,
      eligible,
      isHistorical,
      pendingReceiptCount,
      doneReceiptCount,
      validationMessage,
      issues,
      lines,
      matchedReceiptIds,
      bindings: acc.bindings,
    });
  }

  return catalog;
}

export function queryBulkReconciliationPreview(
  warehouseData: Record<string, unknown>,
  warehouseId: string,
  filter: ReconciliationPreviewFilter = {},
  referenceTodayIso?: string
): ReconciliationPreviewResult {
  const catalog = buildReconciliationCatalog(warehouseData, warehouseId, referenceTodayIso);
  const scope = filter.scope === 'all' ? 'all' : 'legacy';

  const scopedBase = scope === 'legacy' ? catalog.filter((d) => d.isHistorical) : catalog;

  const summary: ReconciliationSummary = {
    totalHistorical: catalog.filter((d) => d.isHistorical).length,
    totalAll: catalog.length,
    eligible: 0,
    matched: 0,
    partiallyMatched: 0,
    unmatched: 0,
    quantityMismatch: 0,
    duplicate: 0,
    invalidReference: 0,
    alreadyCompleted: 0,
    requiresManualReview: 0,
    needsReview: 0,
    failedCategory: 0,
  };

  for (const d of scopedBase) {
    if (d.eligible) summary.eligible++;
    switch (d.status) {
      case 'MATCHED':
        summary.matched++;
        break;
      case 'PARTIALLY_MATCHED':
        summary.partiallyMatched++;
        summary.needsReview++;
        break;
      case 'UNMATCHED':
        summary.unmatched++;
        summary.needsReview++;
        break;
      case 'QUANTITY_MISMATCH':
        summary.quantityMismatch++;
        summary.needsReview++;
        break;
      case 'REQUIRES_MANUAL_REVIEW':
        summary.requiresManualReview++;
        summary.needsReview++;
        break;
      case 'DUPLICATE':
        summary.duplicate++;
        summary.failedCategory++;
        break;
      case 'INVALID_REFERENCE':
        summary.invalidReference++;
        summary.failedCategory++;
        break;
      case 'ALREADY_COMPLETED':
        summary.alreadyCompleted++;
        break;
    }
  }

  const qSj = normRef(filter.sj || '');
  const qPo = normRef(filter.po || '');
  const qSku = normRef(filter.sku || '');
  const statusFilter = String(filter.status || 'pending_all').trim();
  const dateFrom = parseDate(filter.dateFrom) || '';
  const dateTo = parseDate(filter.dateTo) || '';
  const sortOrder = filter.sort === 'newest' ? 'newest' : 'oldest';

  const filtered = scopedBase
    .filter((doc) => {
      if (statusFilter === 'pending_all' && doc.status === 'ALREADY_COMPLETED') return false;
      else if (statusFilter === 'eligible' && !doc.eligible) return false;
      else if (
        statusFilter === 'needs_review' &&
        !['PARTIALLY_MATCHED', 'UNMATCHED', 'QUANTITY_MISMATCH', 'REQUIRES_MANUAL_REVIEW'].includes(doc.status)
      ) {
        return false;
      } else if (
        statusFilter === 'failed_category' &&
        !['DUPLICATE', 'INVALID_REFERENCE'].includes(doc.status)
      ) {
        return false;
      } else if (
        statusFilter !== 'all' &&
        statusFilter !== 'pending_all' &&
        statusFilter !== 'eligible' &&
        statusFilter !== 'needs_review' &&
        statusFilter !== 'failed_category' &&
        doc.status !== statusFilter
      ) {
        return false;
      }

      if (dateFrom && doc.tgl && doc.tgl < dateFrom) return false;
      if (dateTo && doc.tgl && doc.tgl > dateTo) return false;
      if (qSj && !doc.sjNumber.toUpperCase().includes(qSj)) return false;
      if (qPo && !doc.poNumbers.some((po) => po.toUpperCase().includes(qPo))) return false;
      if (qSku) {
        const hitSku = doc.lines.some(
          (ln) =>
            ln.sku.toUpperCase().includes(qSku) ||
            ln.barcode.toUpperCase().includes(qSku) ||
            ln.nama.toUpperCase().includes(qSku)
        );
        if (!hitSku) return false;
      }
      return true;
    })
    .sort((a, b) => {
      const cmp = String(a.tgl || '').localeCompare(String(b.tgl || ''));
      if (cmp !== 0) return sortOrder === 'oldest' ? cmp : -cmp;
      return a.sjNumber.localeCompare(b.sjNumber);
    });

  // Return ALL eligible docKeys matching the filter (not limited to the visible page!)
  const eligibleDocKeys = filtered.filter((d) => d.eligible).map((d) => d.docKey);

  const pageSize = Math.min(100, Math.max(10, Number(filter.pageSize || 25)));
  const totalFiltered = filtered.length;
  const totalPages = Math.max(1, Math.ceil(totalFiltered / pageSize));
  const page = Math.min(Math.max(1, Number(filter.page || 1)), totalPages);
  const start = (page - 1) * pageSize;

  const pageItems = filtered.slice(start, start + pageSize).map(({ bindings: _omit, ...rest }) => rest);

  return {
    warehouseId,
    summary,
    eligibleDocKeys,
    items: pageItems,
    pagination: {
      page,
      pageSize,
      totalFiltered,
      totalPages,
    },
  };
}

/**
 * Executes a single controlled batch of Super Admin Bulk Reconciliation.
 * - Never trusts frontend quantities or statuses (always recomputes fresh from DB state).
 * - Completes ONLY genuinely validated MATCHED records.
 * - Isolates failures per record without aborting valid siblings.
 * - Preserves original historical quantities, PO links, and Surat Jalan records.
 */
export function executeBulkReconciliationBatch(
  warehouseData: Record<string, unknown>,
  warehouseId: string,
  selectedDocKeys: string[],
  options: {
    executionId: string;
    idempotencyKey: string;
    actorName: string;
    actorEmail: string;
    nowWib: string;
    nowMs: number;
    todayIso?: string;
    batchIndex?: number;
    totalBatches?: number;
    isRetry?: boolean;
  }
): ReconciliationBatchResult {
  const actorName = String(options.actorName || 'Super Admin').trim().slice(0, 120) || 'Super Admin';
  const actorEmail = String(options.actorEmail || '').trim().slice(0, 120);
  const nowWib = String(options.nowWib || '').trim();
  const executionId = String(options.executionId || '').trim();
  const idempotencyKey = String(options.idempotencyKey || '').trim();

  const rawRegister = Array.isArray(warehouseData.inboundRegister) ? warehouseData.inboundRegister : [];
  const rawMasuk = Array.isArray(warehouseData.masuk) ? warehouseData.masuk : [];

  const catalog = buildReconciliationCatalog(warehouseData, warehouseId, options.todayIso);
  const byKey = new Map(catalog.map((d) => [d.docKey, d]));

  const activeRegByDoc = new Map<string, Record<string, any>[]>();
  for (const r of rawRegister) {
    if (!isActive(r)) continue;
    const dk = datedKey(r);
    if (!dk) continue;
    const arr = activeRegByDoc.get(dk) || [];
    arr.push(r);
    activeRegByDoc.set(dk, arr);
  }

  const activeMasukById = new Map<string, Record<string, any>>();
  for (const r of rawMasuk) {
    if (!isActive(r)) continue;
    const id = String(r.id || '').trim();
    if (id) activeMasukById.set(id, r);
  }

  const seenKeys = new Set<string>();
  const touchedReceiptIds = new Set<string>();
  const succeeded: ReconciliationSucceededRecord[] = [];
  const skipped: ReconciliationOutcomeRecord[] = [];
  const failed: ReconciliationOutcomeRecord[] = [];
  let totalReconciledQty = 0;
  let totalReconciledReceipts = 0;

  for (const rawKey of selectedDocKeys) {
    const docKey = String(rawKey || '').trim();
    if (!docKey || seenKeys.has(docKey)) continue;
    seenKeys.add(docKey);

    const doc = byKey.get(docKey);
    if (!doc) {
      let fallbackSj = docKey;
      let fallbackTgl = '';
      try {
        const arr = JSON.parse(docKey);
        if (Array.isArray(arr)) {
          fallbackSj = String(arr[0] || docKey);
          fallbackTgl = String(arr[1] || '');
        }
      } catch {
        // ignore
      }
      failed.push({
        docKey,
        sjNumber: fallbackSj,
        poNumbers: [],
        tgl: fallbackTgl,
        status: 'INVALID_REFERENCE',
        reason: 'Dokumen Surat Jalan tidak ditemukan di database gudang saat ini.',
      });
      continue;
    }

    if (doc.status === 'ALREADY_COMPLETED') {
      skipped.push({
        docKey: doc.docKey,
        sjNumber: doc.sjNumber,
        poNumbers: doc.poNumbers,
        tgl: doc.tgl,
        status: 'ALREADY_COMPLETED',
        reason: 'Dokumen sudah berstatus Selesai (Done) sebelumnya — dilewati agar idempoten.',
      });
      continue;
    }

    if (!doc.eligible || doc.status !== 'MATCHED') {
      failed.push({
        docKey: doc.docKey,
        sjNumber: doc.sjNumber,
        poNumbers: doc.poNumbers,
        tgl: doc.tgl,
        status: doc.status,
        reason: doc.validationMessage,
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
        status: 'INVALID_REFERENCE',
        reason: 'Header dokumen Surat Jalan tidak ditemukan pada register.',
      });
      continue;
    }

    const targets: Record<string, any>[] = [];
    let overlapConflict = false;
    for (const rid of doc.matchedReceiptIds) {
      if (touchedReceiptIds.has(rid)) {
        overlapConflict = true;
        break;
      }
      const row = activeMasukById.get(rid);
      if (row && !isDoneRow(row)) targets.push(row);
    }

    if (overlapConflict) {
      failed.push({
        docKey: doc.docKey,
        sjNumber: doc.sjNumber,
        poNumbers: doc.poNumbers,
        tgl: doc.tgl,
        status: 'DUPLICATE',
        reason: 'Konflik baris Barang Masuk ganda antar-SJ; dokumen dilewati demi keamanan stok.',
      });
      continue;
    }

    if (targets.length === 0) {
      skipped.push({
        docKey: doc.docKey,
        sjNumber: doc.sjNumber,
        poNumbers: doc.poNumbers,
        tgl: doc.tgl,
        status: 'ALREADY_COMPLETED',
        reason: 'Seluruh baris Barang Masuk untuk dokumen ini sudah Done.',
      });
      continue;
    }

    // Complete ONLY validated incoming receipts without altering original qty or creating duplicate stock rows
    const headerDocNo = documentNumber(header) || doc.sjNumber;
    const headerTgl = parseDate(header.tgl) || String(header.tgl || doc.tgl || '');
    let docQty = 0;

    for (const row of targets) {
      const rid = String(row.id || '');
      touchedReceiptIds.add(rid);
      const binding = doc.bindings[rid];

      // Preserve legacy reference if reconciling via PO or plate match without overwriting historical trace
      const existingNoDoc = String(row.noDoc || '').trim();
      if (existingNoDoc && normRef(existingNoDoc) !== headerDocNo && !row.legacyNoDoc) {
        row.legacyNoDoc = existingNoDoc;
      }

      row.noDoc = headerDocNo;
      row.sjNumber = binding?.sjNumber || doc.sjNumber;
      if (!row.poNumber && binding?.poNumber) row.poNumber = binding.poNumber;
      if (!row.po_delivery_number && (binding?.poNumber || header.po_delivery_number)) {
        row.po_delivery_number = binding?.poNumber || header.po_delivery_number;
      }
      if (binding?.arrivalId && !row.arrivalId) row.arrivalId = binding.arrivalId;
      if (binding?.inboundLineId && !row.inboundLineId) row.inboundLineId = binding.inboundLineId;

      row.inboundQty = Number(row.qty || 0);
      row.sjApprovalDocument = headerDocNo;
      row.sjApprovalDate = headerTgl;
      row.ancanthoDone = true;
      row.ancanthoBy = actorName;
      row.ancanthoAt = nowWib;
      row.reconciliationExecutionId = executionId;
      row.reconciledByRole = 'super_admin';
      if (binding?.matchSource) row.reconciliationMatchSource = binding.matchSource;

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
      row.updated_at = nowWib;
      row.updated_by = actorName;
      docQty += Number(row.qty || 0);
    }

    totalReconciledQty += docQty;
    totalReconciledReceipts += targets.length;
    succeeded.push({
      docKey: doc.docKey,
      sjNumber: doc.sjNumber,
      poNumbers: doc.poNumbers,
      tgl: doc.tgl,
      skuCount: doc.skuCount,
      receiptCount: targets.length,
      totalQty: docQty,
      resultingStatus: 'ALREADY_COMPLETED',
    });
  }

  const run: ReconciliationExecutionRun = {
    executionId,
    idempotencyKey,
    warehouseId,
    executedBy: actorName,
    executedByEmail: actorEmail,
    executedAt: nowWib,
    executedAtMs: options.nowMs,
    isRetry: Boolean(options.isRetry),
    batchIndex: Math.max(1, Number(options.batchIndex || 1)),
    totalBatches: Math.max(1, Number(options.totalBatches || 1)),
    selectedCount: seenKeys.size,
    succeededCount: succeeded.length,
    skippedCount: skipped.length,
    failedCount: failed.length,
    totalReconciledQty,
    totalReconciledReceipts,
    succeeded,
    skipped,
    failed,
  };

  // Persist compact execution run record & audit log whenever execution ran (even if all skipped/failed, keep audit transparency if any mutated or failed!)
  if (succeeded.length > 0 || failed.length > 0) {
    const prevRuns = Array.isArray(warehouseData.reconciliationRuns)
      ? (warehouseData.reconciliationRuns as ReconciliationExecutionRun[])
      : [];
    warehouseData.reconciliationRuns = [run, ...prevRuns].slice(0, 50);
  }

  if (succeeded.length > 0) {
    const existingLogs = Array.isArray(warehouseData.auditLogs) ? warehouseData.auditLogs : [];
    const auditEntry = {
      id: `recon_${options.nowMs.toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      timestamp_wib: nowWib,
      timestamp_ms: options.nowMs,
      module: 'SURAT_JALAN',
      action: 'BULK_RECONCILIATION_EXECUTE',
      actor: actorName,
      role: 'super_admin',
      entity_id: executionId,
      entity_label: `Bulk Reconciliation ${succeeded.length} SJ (${totalReconciledQty} PCS)`,
      summary: `${options.isRetry ? '[RETRY] ' : ''}Bulk Reconciliation Surat Jalan Lama (Batch ${run.batchIndex}/${run.totalBatches}): ${succeeded.length} berhasil (${totalReconciledReceipts} baris masuk, ${totalReconciledQty} PCS), ${skipped.length} dilewati, ${failed.length} gagal.`,
      after: {
        executionId,
        idempotencyKey,
        executedBy: actorName,
        executedByEmail: actorEmail,
        executedAt: nowWib,
        batchIndex: run.batchIndex,
        totalBatches: run.totalBatches,
        selectedCount: run.selectedCount,
        succeededCount: succeeded.length,
        skippedCount: skipped.length,
        failedCount: failed.length,
        totalReconciledQty,
        totalReconciledReceipts,
        succeededRefs: succeeded.map((s) => ({ sjNumber: s.sjNumber, poNumbers: s.poNumbers, tgl: s.tgl, qty: s.totalQty })),
        failedRefs: failed.slice(0, 50).map((f) => ({ sjNumber: f.sjNumber, status: f.status, reason: f.reason })),
      },
    };
    warehouseData.auditLogs = [auditEntry, ...existingLogs].slice(0, 1500);
  }

  return {
    mutated: succeeded.length > 0,
    run,
  };
}

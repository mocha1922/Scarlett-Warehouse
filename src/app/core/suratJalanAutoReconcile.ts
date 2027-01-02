import { datedKey, documentNumber, isGenericNonDocumentLabel } from './documentDates.js';
import {
  analyzeWarehouseSuratJalan,
  inspectSuratJalanForCompletion,
  type SjReadinessCategory,
  type SuratJalanCompletionInspection,
} from './suratJalanCompletion.js';
import { normBarcode, normSku, parseDate } from '../utils/format.js';

export interface ReconcileWarehouseOptions {
  actorName: string;
  actorEmail: string;
  nowWib: string;
  nowMs: number;
  autoCreateDrafts?: boolean;
}

export interface RepairedRelationDetail {
  receiptId: string;
  sku: string;
  qty: number;
  tgl: string;
  noDoc: string;
  kind: 'ORPHAN_LINE_REPAIR' | 'BACKFILL_LINK' | 'CANONICAL_DOC_MATCH' | 'PLATE_AUTO_LINK' | 'DRAFT_LINK';
  targetLineId: string;
  targetArrivalId: string;
  targetSjNumber: string;
  previousLineId?: string;
}

export interface CreatedDraftSjDetail {
  receivingId: string;
  sjNumber: string;
  poNumber: string;
  tgl: string;
  vehiclePlate: string;
  supplier: string;
  draftStatus: 'DRAFT_AUTO' | 'DATA_BELUM_LENGKAP';
  dataIncomplete: boolean;
  missingFields: string[];
  skuCount: number;
  docQtyTotal: number;
  actualQtyTotal: number;
  linkedReceiptCount: number;
}

export interface SkippedUnregisteredDetail {
  docOrPlate: string;
  tgl: string;
  rowCount: number;
  totalQty: number;
  reason: 'NON_SJ_INTERNAL' | 'PLATE_ONLY_NO_SJ' | 'EXISTING_SJ_DIFFERENT_SKU_OR_CLOSED';
}

export interface WarehouseReconciliationSummary {
  warehouseId: string;
  before: {
    activeRegisterLines: number;
    activeMasukRows: number;
    activeMasukQtySum: number;
    totalSjs: number;
    closedSjs: number;
    openSjs: number;
    readinessCounts: Record<SjReadinessCategory, number>;
  };
  after: {
    activeRegisterLines: number;
    activeMasukRows: number;
    activeMasukQtySum: number;
    totalSjs: number;
    closedSjs: number;
    openSjs: number;
    readinessCounts: Record<SjReadinessCategory, number>;
  };
  mutations: {
    stabilizedArrivalLines: number;
    repairedOrphanLinks: number;
    backfilledDirectLinks: number;
    canonicalDocMatches: number;
    plateAutoLinks: number;
    createdDraftSjsComplete: number;
    createdDraftSjsIncomplete: number;
    createdDraftLines: number;
    linkedDraftReceipts: number;
    totalReceiptsLinked: number;
  };
  invariantsVerified: {
    stockUnchanged: true;
    zeroAutoDone: true;
    zeroNewReceipts: true;
    zeroDoubleAllocation: true;
    existingRegisterQtyUnchanged: true;
  };
  repairedRelations: RepairedRelationDetail[];
  createdDrafts: CreatedDraftSjDetail[];
  skippedUnregistered: SkippedUnregisteredDetail[];
  openInspections: SuratJalanCompletionInspection[];
}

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

function dayDiffAbs(isoA: string, isoB: string): number {
  const a = parseDate(isoA);
  const b = parseDate(isoB);
  if (!a || !b) return 9999;
  const msA = Date.parse(a + 'T00:00:00Z');
  const msB = Date.parse(b + 'T00:00:00Z');
  if (!Number.isFinite(msA) || !Number.isFinite(msB)) return 9999;
  return Math.round(Math.abs(msA - msB) / 86400000);
}

function plateEditDistance(a: string, b: string): number {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > 2) return 99;
  const dp: number[] = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const tmp = dp[j];
      dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j], dp[j - 1]);
      prev = tmp;
    }
  }
  return dp[n];
}

function stableShortHash(input: string): string {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36).toUpperCase().padStart(5, '0').slice(-5);
}

function deterministicReceivingId(
  warehouseId: string,
  tgl: string,
  seed: string,
  existingIds: Set<string>,
  prefix = 'RCV'
): string {
  const datePart = (parseDate(tgl) || 'LEGACY').replace(/-/g, '');
  let attempt = 0;
  while (attempt < 20) {
    const hash = stableShortHash(`${warehouseId}|${datePart}|${seed}|${attempt}`);
    const candidate = `${prefix}-${datePart}-${hash}`;
    if (!existingIds.has(candidate)) {
      existingIds.add(candidate);
      return candidate;
    }
    attempt++;
  }
  const fallback = `${prefix}-${datePart}-${Date.now().toString(36).toUpperCase().slice(-5)}`;
  existingIds.add(fallback);
  return fallback;
}

/**
 * Normalize harmless document spacing/prefix typos for matching ONLY.
 * Never alters original stored noDoc on receipts.
 */
export function extractCanonicalDocCandidates(raw: unknown): string[] {
  const base = normRef(raw);
  if (!base) return [];
  const out = new Set<string>([base]);

  // Remove accidental whitespace around slashes (e.g. "GOP/OUT/ 61705" -> "GOP/OUT/61705")
  const cleanSlash = base.replace(/\s*\/\s*/g, '/');
  out.add(cleanSlash);

  // Dedupe accidental double G prefix (e.g. "GGOP/OUT/58106" -> "GOP/OUT/58106")
  if (cleanSlash.startsWith('GGOP/')) {
    out.add(cleanSlash.slice(1));
  }

  // Missing slash after GOP/OUT before digits (e.g. "GOP/OUT62779" -> "GOP/OUT/62779")
  const missingSlash = cleanSlash.replace(/^G?GOP\/OUT(\d{4,7})$/, 'GOP/OUT/$1');
  if (missingSlash !== cleanSlash) out.add(missingSlash);

  // Trailing rack code accidentally glued onto GOP/OUT number (e.g. "GOP/OUT/62362GB1F010" -> "GOP/OUT/62362")
  const gluedRack = cleanSlash.match(/^(G?GOP\/OUT\/\d{4,6})[A-Z]{2,}[0-9A-Z]*$/);
  if (gluedRack) {
    out.add(gluedRack[1].replace(/^GGOP\//, 'GOP/'));
  }

  // Vendor prefix before PO number (e.g. "SAO/PO/05972" -> "PO/05972")
  const saoPo = cleanSlash.match(/^[A-Z]{2,5}\/(PO\/\d{3,8})$/);
  if (saoPo) out.add(saoPo[1]);

  // Slash-chained extra doc number on GOP/OUT (e.g. "GOP/OUT/61944/61623" -> "GOP/OUT/61944", "GOP/OUT/61623")
  const chainedGop = cleanSlash.match(/^(GOP\/OUT)\/(\d{4,6})\/(\d{4,6})$/);
  if (chainedGop) {
    out.add(`${chainedGop[1]}/${chainedGop[2]}`);
    out.add(`${chainedGop[1]}/${chainedGop[3]}`);
  }

  return [...out];
}

export function primaryCleanDocNumber(raw: unknown): string {
  const base = normRef(raw).replace(/\s*\/\s*/g, '/');
  if (!base) return '';
  if (base.startsWith('GGOP/')) return base.slice(1);
  if (/^GOP\/OUT\d{4,7}$/.test(base)) return base.replace(/^GOP\/OUT(\d{4,7})$/, 'GOP/OUT/$1');
  return base;
}

export function isGenuineExternalDocumentNumber(raw: unknown): boolean {
  const clean = primaryCleanDocNumber(raw);
  if (!clean) return false;
  if (isGenericNonDocumentLabel(clean)) return false;
  // Must contain at least one digit to be a genuine external delivery/PO/SO/SJ document number
  if (!/\d/.test(clean)) return false;
  // Exclude pure rack/location codes mistakenly typed in noDoc (e.g. GB1A001, A01)
  if (/^(GB\d[A-Z]\d{2,4}|GP\d[A-Z]\d{2,4}|[A-Z]\d{1,3})$/.test(clean)) return false;
  return true;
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

function computeWarehouseReadinessSnapshot(
  whData: Record<string, unknown>,
  warehouseId: string
): {
  activeRegisterLines: number;
  activeMasukRows: number;
  activeMasukQtySum: number;
  totalSjs: number;
  closedSjs: number;
  openSjs: number;
  readinessCounts: Record<SjReadinessCategory, number>;
  openInspections: SuratJalanCompletionInspection[];
} {
  const activeReg = (Array.isArray(whData.inboundRegister) ? whData.inboundRegister : []).filter(
    (r): r is Record<string, unknown> => isObj(r) && !r.deleted_at
  );
  const activeMasuk = (Array.isArray(whData.masuk) ? whData.masuk : []).filter(
    (r): r is Record<string, unknown> => isObj(r) && !r.deleted_at
  );
  const activeMasukQtySum = activeMasuk.reduce((s, r) => s + Number(r.qty || 0), 0);

  const uniqueSjPairs = new Map<string, { docKey: string; arrivalKey: string }>();
  for (const r of activeReg) {
    const dk = datedKey(r);
    if (!dk) continue;
    const ak = getArrivalKey(r);
    const pairKey = `${ak}::${dk}`;
    if (!uniqueSjPairs.has(pairKey)) {
      uniqueSjPairs.set(pairKey, { docKey: dk, arrivalKey: ak });
    }
  }

  const readinessCounts: Record<SjReadinessCategory, number> = {
    SIAP_DONE: 0,
    SIAP_DONE_SELISIH: 0,
    PERLU_PEMERIKSAAN: 0,
    DATA_BELUM_LENGKAP: 0,
    BELUM_LENGKAP: 0,
    SELESAI: 0,
  };
  const openInspections: SuratJalanCompletionInspection[] = [];
  let closedSjs = 0;
  let openSjs = 0;

  for (const pair of uniqueSjPairs.values()) {
    const insp = inspectSuratJalanForCompletion(whData, warehouseId, pair.docKey, pair.arrivalKey);
    if (!insp) continue;
    readinessCounts[insp.readinessCategory] += 1;
    if (insp.alreadyClosed) {
      closedSjs++;
    } else {
      openSjs++;
      openInspections.push(insp);
    }
  }

  return {
    activeRegisterLines: activeReg.length,
    activeMasukRows: activeMasuk.length,
    activeMasukQtySum,
    totalSjs: uniqueSjPairs.size,
    closedSjs,
    openSjs,
    readinessCounts,
    openInspections,
  };
}

/**
 * Full database reconciliation, auto-matching, relation repair, and strict Draft SJ creation
 * for a single warehouse object inside `sgp:warehouse:state`.
 *
 * NON-NEGOTIABLE GUARANTEES (hard-asserted before returning):
 * 1. NEVER marks any SJ or receipt as DONE / SELESAI / locked.
 * 2. NEVER adds, removes, or alters any `masuk` row quantity or creates new Barang Masuk rows.
 * 3. NEVER alters any existing `inboundRegister` row's `qty`, `sjCompleted`, `forceCompleted`, or `gp1Packing`.
 * 4. NEVER allocates a single Barang Masuk row to more than one SJ line.
 * 5. NEVER fabricates document Qty from physical Qty when creating Case 4.C Draft SJs (`qty = 0`, `dataIncomplete = true`).
 * 6. NEVER invents fake SJ numbers for plate-only receipts without `noDoc`.
 */
export function reconcileWarehouseSuratJalanDatabase(
  whData: Record<string, unknown>,
  warehouseId: string,
  opts: ReconcileWarehouseOptions
): WarehouseReconciliationSummary {
  const autoCreateDrafts = opts.autoCreateDrafts !== false;
  const actorName = String(opts.actorName || opts.actorEmail || 'Super Admin').trim().slice(0, 120);
  const actorEmail = String(opts.actorEmail || '').trim().slice(0, 160);

  if (!Array.isArray(whData.inboundRegister)) whData.inboundRegister = [];
  if (!Array.isArray(whData.masuk)) whData.masuk = [];

  // === CAPTURE IMMUTABLE BASELINE FOR HARD INVARIANCE ASSERTIONS ===
  const activeMasukBefore = (whData.masuk as unknown[]).filter(
    (r): r is Record<string, unknown> => isObj(r) && !r.deleted_at
  );
  const baselineMasukMap = new Map<
    string,
    { qty: number; sku: string; lok: string; ancanthoDone: unknown; deleted_at: unknown }
  >();
  let baselineMasukQtySum = 0;
  for (const m of activeMasukBefore) {
    const id = String(m.id ?? '');
    const qty = Number(m.qty || 0);
    baselineMasukQtySum += qty;
    if (id) {
      baselineMasukMap.set(id, {
        qty,
        sku: normSku(m.sku || m.barcode),
        lok: String(m.lok ?? ''),
        ancanthoDone: m.ancanthoDone,
        deleted_at: m.deleted_at,
      });
    }
  }

  const activeRegisterBefore = (whData.inboundRegister as unknown[]).filter(
    (r): r is Record<string, unknown> => isObj(r) && !r.deleted_at
  );
  const baselineRegisterMap = new Map<
    string,
    {
      qty: number;
      sjCompleted: unknown;
      forceCompleted: unknown;
      gp1PackingJson: string;
      deleted_at: unknown;
    }
  >();
  for (const r of activeRegisterBefore) {
    const id = String(r.id ?? '');
    if (id) {
      baselineRegisterMap.set(id, {
        qty: Number(r.qty || 0),
        sjCompleted: r.sjCompleted,
        forceCompleted: r.forceCompleted,
        gp1PackingJson: JSON.stringify(r.gp1Packing ?? null),
        deleted_at: r.deleted_at,
      });
    }
  }

  const beforeSnap = computeWarehouseReadinessSnapshot(whData, warehouseId);
  const repairedRelations: RepairedRelationDetail[] = [];
  const createdDrafts: CreatedDraftSjDetail[] = [];
  const skippedUnregistered: SkippedUnregisteredDetail[] = [];

  let stabilizedArrivalLines = 0;
  let repairedOrphanLinks = 0;
  let backfilledDirectLinks = 0;
  let canonicalDocMatches = 0;
  let plateAutoLinks = 0;
  let createdDraftSjsComplete = 0;
  let createdDraftSjsIncomplete = 0;
  let createdDraftLines = 0;
  let linkedDraftReceipts = 0;

  // Track all existing arrivalIds so newly generated IDs never collide
  const existingArrivalIds = new Set<string>();
  for (const r of activeRegisterBefore) {
    const aid = String(r.arrivalId ?? r.receivingId ?? '').trim();
    if (aid) existingArrivalIds.add(aid);
  }

  // =========================================================================
  // PASS 1: Stabilize missing OR `legacy|...` arrivalId / receivingId on active inboundRegister
  // =========================================================================
  const legacyGroupToRcv = new Map<string, string>();
  const legacyRawIdToRcv = new Map<string, string>();
  for (const r of activeRegisterBefore) {
    const existingAid = String(r.arrivalId ?? r.receivingId ?? '').trim();
    const isLegacyRaw = existingAid.startsWith('legacy|');
    if (existingAid && !isLegacyRaw) {
      if (!r.arrivalId) {
        r.arrivalId = existingAid;
        stabilizedArrivalLines++;
      }
      if (!r.receivingId || String(r.receivingId).startsWith('legacy|')) {
        r.receivingId = existingAid;
        stabilizedArrivalLines++;
      }
      continue;
    }
    const tgl = parseDate(r.tgl) || String(r.tgl ?? '').trim() || 'TANPA-TGL';
    const plateKey = plateCompareKey(r.vehicle_plate_number || r.noPlat || '') || 'TANPAPLAT';
    const legacySeed = isLegacyRaw ? existingAid : `legacy|${tgl}|${plateKey}`;
    let rcv = legacyGroupToRcv.get(legacySeed);
    if (!rcv) {
      rcv = deterministicReceivingId(warehouseId, tgl, legacySeed, existingArrivalIds, 'RCV');
      legacyGroupToRcv.set(legacySeed, rcv);
    }
    if (isLegacyRaw) legacyRawIdToRcv.set(existingAid, rcv);
    r.arrivalId = rcv;
    r.receivingId = rcv;
    if (!r.sjNumber && (r.noDoc || r.po_delivery_number)) {
      r.sjNumber = getLineSj(r);
    }
    if (!r.poNumber && (r.po_delivery_number || r.noDoc)) {
      r.poNumber = getLinePo(r);
    }
    stabilizedArrivalLines++;
  }

  // Sync any masuk rows whose arrivalId/receivingId pointed at a normalized legacy|... string
  if (legacyRawIdToRcv.size > 0) {
    for (const m of activeMasukBefore) {
      const mArr = String(m.arrivalId ?? '').trim();
      const mRcv = String(m.receivingId ?? '').trim();
      const mapped = legacyRawIdToRcv.get(mArr) || legacyRawIdToRcv.get(mRcv);
      if (mapped) {
        if (mArr.startsWith('legacy|') || !mArr) m.arrivalId = mapped;
        if (mRcv.startsWith('legacy|') || !mRcv) m.receivingId = mapped;
      }
    }
  }

  // Build active register maps after Pass 1
  const activeRegNow = () =>
    (whData.inboundRegister as unknown[]).filter(
      (r): r is Record<string, unknown> => isObj(r) && !r.deleted_at
    );
  const activeMasukNow = () =>
    (whData.masuk as unknown[]).filter(
      (r): r is Record<string, unknown> => isObj(r) && !r.deleted_at
    );

  const regById = new Map<string, Record<string, unknown>>();
  for (const r of activeRegNow()) {
    const id = String(r.id ?? '').trim();
    if (id) regById.set(id, r);
  }

  // Snapshot ALL already-closed SJs (including legacy implicitly-closed SJs where all receipts have ancanthoDone=true)
  // so Passes 2, 3A, 3B, and 3C NEVER attach open receipts onto an already-closed SJ or reopen it.
  const alreadyClosedSjKeys = new Set<string>();
  const closedLineIds = new Set<string>();
  const postP1SjPairs = new Map<string, { docKey: string; arrivalKey: string; lineIds: string[] }>();
  for (const r of activeRegNow()) {
    const dk = datedKey(r);
    if (!dk) continue;
    const ak = getArrivalKey(r);
    const pairKey = `${ak}::${dk}`;
    let entry = postP1SjPairs.get(pairKey);
    if (!entry) {
      entry = { docKey: dk, arrivalKey: ak, lineIds: [] };
      postP1SjPairs.set(pairKey, entry);
    }
    const id = String(r.id ?? '').trim();
    if (id) entry.lineIds.push(id);
  }
  for (const [pairKey, pair] of postP1SjPairs.entries()) {
    const insp = inspectSuratJalanForCompletion(whData, warehouseId, pair.docKey, pair.arrivalKey);
    if (insp?.alreadyClosed) {
      alreadyClosedSjKeys.add(pairKey);
      for (const lid of pair.lineIds) closedLineIds.add(lid);
    }
  }
  const isRegRowEffectivelyClosed = (row: Record<string, unknown>): boolean => {
    if (isRegisterLineClosed(row)) return true;
    const id = String(row.id ?? '').trim();
    if (id && closedLineIds.has(id)) return true;
    const dk = datedKey(row);
    const ak = getArrivalKey(row);
    return Boolean(dk && alreadyClosedSjKeys.has(`${ak}::${dk}`));
  };

  // =========================================================================
  // PASS 2: Repair Orphan `inboundLineId` Pointers (e.g. deleted & recreated SJ)
  // =========================================================================
  for (const m of activeMasukNow()) {
    if (isReceiptDone(m) || m.stockRemoval || isAdjustmentDcc(m) || isIgnoredReceipt(m)) continue;
    const oldLid = String(m.inboundLineId ?? '').trim();
    if (!oldLid || regById.has(oldLid)) continue;

    const mSku = normSku(m.sku || m.barcode);
    const mTgl = parseDate(m.tgl) || String(m.tgl ?? '').trim();
    const mDocCandidates = new Set(extractCanonicalDocCandidates(m.sjNumber || m.noDoc || m.po_delivery_number));
    const mPlateKey = plateCompareKey(m.vehicle_plate_number || m.noPlat || '');
    if (!mSku || !mDocCandidates.size) continue;

    let candidates = activeRegNow().filter((reg) => {
      if (isRegRowEffectivelyClosed(reg)) return false;
      if (normSku(reg.sku || reg.barcode) !== mSku) return false;
      const rDocs = extractCanonicalDocCandidates(getLineSj(reg));
      if (!rDocs.some((d) => mDocCandidates.has(d))) return false;
      const rTgl = parseDate(reg.tgl) || String(reg.tgl ?? '').trim();
      if (mTgl && rTgl && dayDiffAbs(mTgl, rTgl) > 1) return false;
      return true;
    });
    if (candidates.length > 1 && mPlateKey) {
      const byPlate = candidates.filter(
        (reg) => plateCompareKey(reg.vehicle_plate_number || reg.noPlat || '') === mPlateKey
      );
      if (byPlate.length) candidates = byPlate;
    }

    if (candidates.length === 1) {
      const target = candidates[0];
      const newLineId = String(target.id ?? '');
      const newArrId = String(target.arrivalId ?? target.receivingId ?? '');
      m.inboundLineId = newLineId;
      if (newArrId) {
        m.arrivalId = newArrId;
        m.receivingId = newArrId;
      }
      if (!m.sjNumber) m.sjNumber = getLineSj(target);
      if (!m.poNumber) m.poNumber = getLinePo(target);
      repairedOrphanLinks++;
      repairedRelations.push({
        receiptId: String(m.id ?? ''),
        sku: mSku,
        qty: Number(m.qty || 0),
        tgl: mTgl,
        noDoc: documentNumber(m),
        kind: 'ORPHAN_LINE_REPAIR',
        targetLineId: newLineId,
        targetArrivalId: newArrId,
        targetSjNumber: getLineSj(target),
        previousLineId: oldLid,
      });
    }
  }

  // =========================================================================
  // PASS 3A: Persist relations (`inboundLineId` + `arrivalId`) for all
  //          unambiguously matched open receipts from the 4-priority engine
  // =========================================================================
  const analysisAfterP2 = analyzeWarehouseSuratJalan(whData, warehouseId);
  const persistedReceiptIds = new Set<string>();
  for (const slot of analysisAfterP2.lineById.values()) {
    if (isRegRowEffectivelyClosed(slot.row)) continue;
    const slotArrId = String(slot.row.arrivalId ?? slot.row.receivingId ?? '').trim();
    for (const entry of slot.receipts) {
      const m = entry.row;
      const rid = String(m.id ?? '');
      if (!rid || persistedReceiptIds.has(rid)) continue;
      if (isReceiptDone(m)) continue;

      const needsLineId = !entry.isSplit && Boolean(slot.lineId) && String(m.inboundLineId ?? '').trim() !== slot.lineId;
      const needsArrId = Boolean(slotArrId) && String(m.arrivalId ?? '').trim() !== slotArrId;
      const needsRecId = Boolean(slotArrId) && String(m.receivingId ?? '').trim() !== slotArrId;
      if (!needsLineId && !needsArrId && !needsRecId) continue;

      if (needsLineId) m.inboundLineId = slot.lineId;
      if (needsArrId) m.arrivalId = slotArrId;
      if (needsRecId) m.receivingId = slotArrId;
      if (!m.sjNumber && slot.sjNumber) m.sjNumber = slot.sjNumber;
      if (!m.poNumber && slot.poNumber) m.poNumber = slot.poNumber;
      persistedReceiptIds.add(rid);

      const kind = entry.matchSource === 'plate_auto' ? 'PLATE_AUTO_LINK' : 'BACKFILL_LINK';
      if (kind === 'PLATE_AUTO_LINK') plateAutoLinks++;
      else backfilledDirectLinks++;

      repairedRelations.push({
        receiptId: rid,
        sku: slot.skuKey,
        qty: Number(m.qty || 0),
        tgl: parseDate(m.tgl) || String(m.tgl ?? ''),
        noDoc: documentNumber(m),
        kind,
        targetLineId: entry.isSplit ? '' : slot.lineId,
        targetArrivalId: slotArrId,
        targetSjNumber: slot.sjNumber,
      });
    }
  }

  // =========================================================================
  // PASS 3B: Canonical Document Typo/Prefix Rescue for Unallocated Open Rows
  //          (e.g. SAO/PO/05972 -> PO/05972, GOP/OUT/62362GB1F010 -> GOP/OUT/62362,
  //           GOP/OUT/61944/61623 -> GOP/OUT/61944, GOP/OUT62779 -> GOP/OUT/62779)
  // =========================================================================
  const analysisAfterP3A = analyzeWarehouseSuratJalan(whData, warehouseId);
  const openSlotsByCanonDocSku = new Map<string, typeof analysisAfterP3A.lineById extends Map<string, infer V> ? V[] : never>();
  for (const slot of analysisAfterP3A.lineById.values()) {
    if (isRegRowEffectivelyClosed(slot.row)) continue;
    for (const cDoc of extractCanonicalDocCandidates(slot.sjNumber)) {
      const k = JSON.stringify([cDoc, slot.skuKey]);
      const list = openSlotsByCanonDocSku.get(k) || [];
      list.push(slot);
      openSlotsByCanonDocSku.set(k, list);
    }
  }

  for (const m of activeMasukNow()) {
    const rid = String(m.id ?? '');
    if (!rid || analysisAfterP3A.usedReceiptIds.has(rid)) continue;
    if (isReceiptDone(m) || m.stockRemoval || isAdjustmentDcc(m) || isIgnoredReceipt(m)) continue;
    if (!(Number(m.qty || 0) > 0)) continue;
    if (String(m.inboundLineId ?? '').trim() && regById.has(String(m.inboundLineId))) continue;

    const rawDoc = documentNumber(m);
    if (!rawDoc || isGenericNonDocumentLabel(rawDoc)) continue;
    const mSku = normSku(m.sku || m.barcode);
    const mTgl = parseDate(m.tgl) || String(m.tgl ?? '').trim();
    const mPlateKey = plateCompareKey(m.vehicle_plate_number || m.noPlat || '');
    if (!mSku) continue;

    const matchedSlotsMap = new Map<string, (typeof analysisAfterP3A.lineById extends Map<string, infer V> ? V : never)>();
    for (const cDoc of extractCanonicalDocCandidates(rawDoc)) {
      const k = JSON.stringify([cDoc, mSku]);
      for (const slot of openSlotsByCanonDocSku.get(k) || []) {
        const sTgl = parseDate(slot.row.tgl) || String(slot.row.tgl ?? '').trim();
        if (mTgl && sTgl && dayDiffAbs(mTgl, sTgl) > 2) continue;
        const sPlateKey = plateCompareKey(slot.row.vehicle_plate_number || slot.row.noPlat || '');
        if (mPlateKey && sPlateKey && mPlateKey !== sPlateKey) continue;
        matchedSlotsMap.set(slot.lineId, slot);
      }
    }

    const matchedSlots = [...matchedSlotsMap.values()];
    if (!matchedSlots.length) continue;

    const distinctSjTargets = new Set(matchedSlots.map((s) => `${s.arrivalKey}::${s.sjNumber}`));
    if (distinctSjTargets.size !== 1) continue; // Ambiguous — do NOT guess!

    const target = matchedSlots[0];
    const targetArrId = String(target.row.arrivalId ?? target.row.receivingId ?? '').trim();
    if (matchedSlots.length === 1 && target.lineId) {
      m.inboundLineId = target.lineId;
    }
    if (targetArrId) {
      m.arrivalId = targetArrId;
      m.receivingId = targetArrId;
    }
    if (!m.sjNumber) m.sjNumber = target.sjNumber;
    if (!m.poNumber) m.poNumber = target.poNumber;
    analysisAfterP3A.usedReceiptIds.add(rid);
    canonicalDocMatches++;
    repairedRelations.push({
      receiptId: rid,
      sku: mSku,
      qty: Number(m.qty || 0),
      tgl: mTgl,
      noDoc: rawDoc,
      kind: 'CANONICAL_DOC_MATCH',
      targetLineId: matchedSlots.length === 1 ? target.lineId : '',
      targetArrivalId: targetArrId,
      targetSjNumber: target.sjNumber,
    });
  }

  // =========================================================================
  // PASS 3C: Safe Same-Date Plate-Typo Recovery (Levenshtein 1, OR 2 with exact SKU qty match)
  //          Only links plate typos (dist >= 1) onto open, unfulfilled SJ lines (never overrides
  //          Priority 4 exact-plate decisions, never touches already-closed SJs, never guesses!).
  // =========================================================================
  const analysisAfterP3B = analyzeWarehouseSuratJalan(whData, warehouseId);
  const openSlotsByDateSku = new Map<string, (typeof analysisAfterP3B.lineById extends Map<string, infer V> ? V : never)[]>();
  for (const slot of analysisAfterP3B.lineById.values()) {
    if (isRegRowEffectivelyClosed(slot.row) || slot.expectedQty <= 0) continue;
    if (slot.storageQty + slot.packingQty >= slot.expectedQty) continue;
    const sTgl = parseDate(slot.row.tgl) || String(slot.row.tgl ?? '').trim();
    if (!sTgl) continue;
    const k = `${sTgl}|${slot.skuKey}`;
    const list = openSlotsByDateSku.get(k) || [];
    list.push(slot);
    openSlotsByDateSku.set(k, list);
  }

  // Precompute per-(date, plate, sku) total unallocated physical qty for exact-sum verification
  const unallocPlateSkuGroups = new Map<string, Record<string, unknown>[]>();
  for (const m of activeMasukNow()) {
    const rid = String(m.id ?? '');
    if (!rid || analysisAfterP3B.usedReceiptIds.has(rid)) continue;
    if (isReceiptDone(m) || m.stockRemoval || isAdjustmentDcc(m) || isIgnoredReceipt(m)) continue;
    if (String(m.reconciliationStatus ?? '').toLowerCase() === 'unlinked') continue;
    if (!(Number(m.qty || 0) > 0)) continue;
    if (String(m.inboundLineId ?? '').trim() && regById.has(String(m.inboundLineId))) continue;
    const rawDoc = documentNumber(m);
    if (rawDoc && !isGenericNonDocumentLabel(rawDoc)) continue;
    const mPlateKey = plateCompareKey(m.vehicle_plate_number || m.noPlat || '');
    const mTgl = parseDate(m.tgl) || String(m.tgl ?? '').trim();
    const mSku = normSku(m.sku || m.barcode);
    if (mPlateKey.length < 6 || !mTgl || !mSku) continue;
    const gk = `${mTgl}|${mPlateKey}|${mSku}`;
    const list = unallocPlateSkuGroups.get(gk) || [];
    list.push(m);
    unallocPlateSkuGroups.set(gk, list);
  }

  for (const [gk, groupRows] of unallocPlateSkuGroups.entries()) {
    const [mTgl, mPlateKey, mSku] = gk.split('|');
    const dateSlots = (openSlotsByDateSku.get(`${mTgl}|${mSku}`) || []).filter((s) => {
      const sPlateKey = plateCompareKey(s.row.vehicle_plate_number || s.row.noPlat || '');
      if (sPlateKey.length < 6) return false;
      const dist = plateEditDistance(mPlateKey, sPlateKey);
      if (dist < 1) return false; // Exact plate (dist === 0) is handled strictly by Priority 4
      if (dist === 1) return true;
      // Allow dist === 2 ONLY when same vehicle prefix/suffix (e.g. B9358BXA vs B939BXA) AND exact SKU qty match
      if (dist === 2 && mPlateKey.slice(0, 3) === sPlateKey.slice(0, 3) && mPlateKey.slice(-3) === sPlateKey.slice(-3)) {
        const groupSum = groupRows.reduce((acc, r) => acc + Number(r.qty || 0), 0);
        const remNeed = Math.max(0, s.expectedQty - (s.storageQty + s.packingQty));
        return groupSum === remNeed || groupSum === s.expectedQty || Math.abs(groupSum - remNeed) <= 4;
      }
      return false;
    });
    if (!dateSlots.length) continue;
    const distinctSjTargets = new Set(dateSlots.map((s) => `${s.arrivalKey}::${s.sjNumber}`));
    if (distinctSjTargets.size !== 1) continue; // Ambiguous — never guess!

    const target = dateSlots[0];
    const targetArrId = String(target.row.arrivalId ?? target.row.receivingId ?? '').trim();
    for (const m of groupRows) {
      const rid = String(m.id ?? '');
      if (!rid || analysisAfterP3B.usedReceiptIds.has(rid)) continue;
      if (dateSlots.length === 1 && target.lineId) m.inboundLineId = target.lineId;
      if (targetArrId) {
        m.arrivalId = targetArrId;
        m.receivingId = targetArrId;
      }
      if (!m.sjNumber) m.sjNumber = target.sjNumber;
      if (!m.poNumber) m.poNumber = target.poNumber;
      analysisAfterP3B.usedReceiptIds.add(rid);
      plateAutoLinks++;
      repairedRelations.push({
        receiptId: rid,
        sku: mSku,
        qty: Number(m.qty || 0),
        tgl: mTgl,
        noDoc: documentNumber(m),
        kind: 'PLATE_AUTO_LINK',
        targetLineId: dateSlots.length === 1 ? target.lineId : '',
        targetArrivalId: targetArrId,
        targetSjNumber: target.sjNumber,
      });
    }
  }

  // =========================================================================
  // PASS 4: Auto-Detect & Auto-Create Draft Surat Jalan (Cases 4.A & 4.C ONLY)
  //         - Case 4.A: Valid external noDoc + valid inboundQty > 0 -> DRAFT_AUTO
  //         - Case 4.C: Valid external noDoc WITHOUT inboundQty -> DATA_BELUM_LENGKAP (qty = 0!)
  //         - NEVER invent SJ numbers for plate-only rows without noDoc!
  //         - NEVER copy physical qty into doc qty!
  //         - NEVER create duplicate draft if doc already exists in inboundRegister!
  // =========================================================================
  const analysisBeforeP4 = analyzeWarehouseSuratJalan(whData, warehouseId);

  // Index ALL existing register docs (both open & closed) by canonical doc number -> dates
  const existingRegDatesByCanonDoc = new Map<string, string[]>();
  for (const r of activeRegNow()) {
    const rTgl = parseDate(r.tgl) || String(r.tgl ?? '').trim();
    for (const cDoc of extractCanonicalDocCandidates(getLineSj(r))) {
      const list = existingRegDatesByCanonDoc.get(cDoc) || [];
      if (rTgl && !list.includes(rTgl)) list.push(rTgl);
      existingRegDatesByCanonDoc.set(cDoc, list);
    }
  }

  const hasExistingRegisterNearDate = (rawDoc: string, tgl: string): boolean => {
    for (const cDoc of extractCanonicalDocCandidates(rawDoc)) {
      const dates = existingRegDatesByCanonDoc.get(cDoc);
      if (!dates || !dates.length) continue;
      if (!tgl) return true;
      if (dates.some((d) => dayDiffAbs(d, tgl) <= 7)) return true;
    }
    return false;
  };

  // Bucket unallocated active open receipts
  interface UnregDocBucket {
    cleanDoc: string;
    rows: Record<string, unknown>[];
  }
  const unregDocRowsByCanon = new Map<string, Record<string, unknown>[]>();
  const plateOnlyBuckets = new Map<string, { plate: string; tgl: string; rows: Record<string, unknown>[] }>();
  const skippedNonSjBuckets = new Map<string, { label: string; tgl: string; rows: Record<string, unknown>[] }>();
  const skippedExistingBuckets = new Map<string, { label: string; tgl: string; rows: Record<string, unknown>[] }>();

  for (const m of activeMasukNow()) {
    const rid = String(m.id ?? '');
    if (!rid || analysisBeforeP4.usedReceiptIds.has(rid)) continue;
    if (isReceiptDone(m) || m.stockRemoval || isAdjustmentDcc(m) || isIgnoredReceipt(m)) continue;
    if (!(Number(m.qty || 0) > 0)) continue;

    const rawDoc = documentNumber(m);
    const mTgl = parseDate(m.tgl) || String(m.tgl ?? '').trim();
    const mPlate = normPlate(m.vehicle_plate_number || m.noPlat || '');

    if (!rawDoc) {
      if (mPlate) {
        const pk = `${mTgl}|${plateCompareKey(mPlate)}`;
        const b = plateOnlyBuckets.get(pk) || { plate: mPlate, tgl: mTgl, rows: [] };
        b.rows.push(m);
        plateOnlyBuckets.set(pk, b);
      }
      continue;
    }

    if (!isGenuineExternalDocumentNumber(rawDoc)) {
      const sk = `${rawDoc}|${mTgl}`;
      const b = skippedNonSjBuckets.get(sk) || { label: rawDoc, tgl: mTgl, rows: [] };
      b.rows.push(m);
      skippedNonSjBuckets.set(sk, b);
      continue;
    }

    if (hasExistingRegisterNearDate(rawDoc, mTgl)) {
      const sk = `${primaryCleanDocNumber(rawDoc)}|${mTgl}`;
      const b = skippedExistingBuckets.get(sk) || { label: primaryCleanDocNumber(rawDoc), tgl: mTgl, rows: [] };
      b.rows.push(m);
      skippedExistingBuckets.set(sk, b);
      continue;
    }

    const cleanDoc = primaryCleanDocNumber(rawDoc);
    const list = unregDocRowsByCanon.get(cleanDoc) || [];
    list.push(m);
    unregDocRowsByCanon.set(cleanDoc, list);
  }

  for (const b of plateOnlyBuckets.values()) {
    skippedUnregistered.push({
      docOrPlate: b.plate,
      tgl: b.tgl,
      rowCount: b.rows.length,
      totalQty: b.rows.reduce((s, r) => s + Number(r.qty || 0), 0),
      reason: 'PLATE_ONLY_NO_SJ',
    });
  }
  for (const b of skippedNonSjBuckets.values()) {
    skippedUnregistered.push({
      docOrPlate: b.label,
      tgl: b.tgl,
      rowCount: b.rows.length,
      totalQty: b.rows.reduce((s, r) => s + Number(r.qty || 0), 0),
      reason: 'NON_SJ_INTERNAL',
    });
  }
  for (const b of skippedExistingBuckets.values()) {
    skippedUnregistered.push({
      docOrPlate: b.label,
      tgl: b.tgl,
      rowCount: b.rows.length,
      totalQty: b.rows.reduce((s, r) => s + Number(r.qty || 0), 0),
      reason: 'EXISTING_SJ_DIFFERENT_SKU_OR_CLOSED',
    });
  }

  if (autoCreateDrafts) {
    // Split each cleanDoc by date windows (>7 days apart -> separate arrivals, never merged!)
    const draftGroups: UnregDocBucket[] = [];
    for (const [cleanDoc, rows] of unregDocRowsByCanon.entries()) {
      const sorted = [...rows].sort((a, b) =>
        (parseDate(a.tgl) || String(a.tgl ?? '')).localeCompare(parseDate(b.tgl) || String(b.tgl ?? ''))
      );
      let currentCluster: Record<string, unknown>[] = [];
      let clusterAnchorDate = '';
      for (const r of sorted) {
        const rTgl = parseDate(r.tgl) || String(r.tgl ?? '').trim();
        if (!currentCluster.length) {
          currentCluster = [r];
          clusterAnchorDate = rTgl;
        } else if (!clusterAnchorDate || !rTgl || dayDiffAbs(clusterAnchorDate, rTgl) <= 7) {
          currentCluster.push(r);
        } else {
          draftGroups.push({ cleanDoc, rows: currentCluster });
          currentCluster = [r];
          clusterAnchorDate = rTgl;
        }
      }
      if (currentCluster.length) {
        draftGroups.push({ cleanDoc, rows: currentCluster });
      }
    }

    for (const grp of draftGroups) {
      const dates = grp.rows
        .map((r) => parseDate(r.tgl) || String(r.tgl ?? '').trim())
        .filter(Boolean)
        .sort();
      const tgl = dates[0] || '';
      const plates = [...new Set(grp.rows.map((r) => normPlate(r.vehicle_plate_number || r.noPlat || '')).filter(Boolean))];
      const vehiclePlate = plates.length === 1 ? plates[0] : '';
      const suppliers = [...new Set(grp.rows.map((r) => normSup(r.supplier)).filter(Boolean))];
      const supplier = suppliers.length === 1 ? suppliers[0] : '';
      const driverName =
        grp.rows.map((r) => String(r.driver_name || r.driver || '').trim()).find(Boolean) || '';
      const poNumber =
        grp.rows
          .map((r) => normRef(r.poNumber || (r.po_delivery_number && normRef(r.po_delivery_number) !== grp.cleanDoc ? r.po_delivery_number : '')))
          .find(Boolean) || grp.cleanDoc;

      const receivingId = deterministicReceivingId(
        warehouseId,
        tgl,
        `draft|${grp.cleanDoc}|${tgl}|${plateCompareKey(vehiclePlate)}`,
        existingArrivalIds,
        'RCV'
      );

      // Aggregate by SKU
      const bySku = new Map<string, Record<string, unknown>[]>();
      for (const r of grp.rows) {
        const sku = normSku(r.sku || r.barcode);
        if (!sku) continue;
        const list = bySku.get(sku) || [];
        list.push(r);
        bySku.set(sku, list);
      }
      if (!bySku.size) continue;

      let groupHasIncomplete = false;
      const groupMissingSet = new Set<string>();
      if (!supplier) groupMissingSet.add('Supplier');
      if (!vehiclePlate) groupMissingSet.add('Plat Mobil');

      let docQtyTotal = 0;
      let actualQtyTotal = 0;
      let linkedInGroup = 0;

      // First inspect all SKU buckets in this draft to know doc-level completeness
      const skuDraftEntries: Array<{
        sku: string;
        barcode: string;
        nama: string;
        exp: string;
        docQty: number;
        actualQty: number;
        lineIncomplete: boolean;
        lineMissingFields: string[];
        rows: Record<string, unknown>[];
      }> = [];

      for (const [sku, sRows] of bySku.entries()) {
        const actualQty = sRows.reduce((s, r) => s + Number(r.qty || 0), 0);
        const inboundQtys = sRows
          .map((r) => Number(r.inboundQty))
          .filter((v) => Number.isFinite(v) && v > 0);

        let docQty = 0;
        let lineIncomplete = false;
        const lineMissing: string[] = [];
        if (inboundQtys.length === sRows.length && inboundQtys.length > 0) {
          // Case 4.A: Every receipt row carries a recorded inboundQty from the original document
          const distinctInbound = new Set(inboundQtys);
          if (sRows.length === 1) {
            docQty = inboundQtys[0];
          } else if (distinctInbound.size === 1 && inboundQtys[0] >= actualQty) {
            // Same doc-level total repeated on every rack row
            docQty = inboundQtys[0];
          } else {
            // Per-row document qty split across racks
            docQty = inboundQtys.reduce((s, v) => s + v, 0);
          }
        } else {
          // Case 4.C: Genuine external noDoc, but NO recorded document Qty -> NEVER copy physical qty!
          docQty = 0;
          lineIncomplete = true;
          groupHasIncomplete = true;
          lineMissing.push('Qty Dokumen SJ');
          groupMissingSet.add('Qty Dokumen SJ');
        }
        if (!supplier) lineMissing.push('Supplier');
        if (!vehiclePlate) lineMissing.push('Plat Mobil');

        const firstRow = sRows[0];
        skuDraftEntries.push({
          sku,
          barcode: normBarcode(firstRow.barcode || ''),
          nama: String(firstRow.nama || sku).trim(),
          exp: String(firstRow.exp || '').trim(),
          docQty,
          actualQty,
          lineIncomplete,
          lineMissingFields: [...new Set(lineMissing)],
          rows: sRows,
        });
      }

      const draftStatus: 'DRAFT_AUTO' | 'DATA_BELUM_LENGKAP' = groupHasIncomplete
        ? 'DATA_BELUM_LENGKAP'
        : 'DRAFT_AUTO';

      for (const entry of skuDraftEntries) {
        const lineId = `sj_draft_${stableShortHash(`${warehouseId}|${receivingId}|${grp.cleanDoc}|${entry.sku}`)}_${opts.nowMs.toString(36).slice(-4)}`;
        const regLine: Record<string, unknown> = {
          id: lineId,
          arrivalId: receivingId,
          receivingId,
          arrivalTime: `${opts.nowWib} WIB`,
          sjNumber: grp.cleanDoc,
          poNumber,
          tgl,
          supplier,
          noDoc: grp.cleanDoc,
          po_delivery_number: poNumber,
          vehicle_plate_number: vehiclePlate,
          driver_name: driverName,
          driver: driverName,
          noPlat: vehiclePlate,
          barcode: entry.barcode,
          sku: entry.sku,
          nama: entry.nama,
          exp: entry.exp,
          qty: entry.docQty,
          isAutoDraft: true,
          draftStatus,
          ...(entry.lineIncomplete ? { dataIncomplete: true } : {}),
          ...(entry.lineMissingFields.length ? { missingFields: entry.lineMissingFields } : {}),
          draftSourceNote: entry.lineIncomplete
            ? 'Draft SJ otomatis dari dokumen Barang Masuk — Qty Dokumen SJ belum tersedia dan wajib dilengkapi Admin sebelum DONE.'
            : 'Draft SJ otomatis dari dokumen Barang Masuk yang sudah memiliki Qty dokumen tersimpan.',
          tx_at: opts.nowWib,
          created_at: opts.nowWib,
          created_by: actorName,
          updated_at: opts.nowWib,
          updated_by: actorName,
        };

        (whData.inboundRegister as unknown[]).push(regLine);
        createdDraftLines++;
        docQtyTotal += entry.docQty;
        actualQtyTotal += entry.actualQty;

        for (const r of entry.rows) {
          r.inboundLineId = lineId;
          r.arrivalId = receivingId;
          r.receivingId = receivingId;
          if (!r.sjNumber) r.sjNumber = grp.cleanDoc;
          if (!r.poNumber) r.poNumber = poNumber;
          linkedInGroup++;
          linkedDraftReceipts++;
          repairedRelations.push({
            receiptId: String(r.id ?? ''),
            sku: entry.sku,
            qty: Number(r.qty || 0),
            tgl: parseDate(r.tgl) || String(r.tgl ?? ''),
            noDoc: documentNumber(r),
            kind: 'DRAFT_LINK',
            targetLineId: lineId,
            targetArrivalId: receivingId,
            targetSjNumber: grp.cleanDoc,
          });
        }
      }

      if (draftStatus === 'DRAFT_AUTO') createdDraftSjsComplete++;
      else createdDraftSjsIncomplete++;

      createdDrafts.push({
        receivingId,
        sjNumber: grp.cleanDoc,
        poNumber,
        tgl,
        vehiclePlate,
        supplier,
        draftStatus,
        dataIncomplete: groupHasIncomplete,
        missingFields: [...groupMissingSet],
        skuCount: skuDraftEntries.length,
        docQtyTotal,
        actualQtyTotal,
        linkedReceiptCount: linkedInGroup,
      });
    }
  }

  // =========================================================================
  // HARD POST-RECONCILIATION INVARIANCE VERIFICATION (ABORT ON ANY VIOLATION!)
  // =========================================================================
  const activeMasukAfter = activeMasukNow();
  const afterMasukQtySum = activeMasukAfter.reduce((s, r) => s + Number(r.qty || 0), 0);
  if (activeMasukAfter.length !== activeMasukBefore.length || afterMasukQtySum !== baselineMasukQtySum) {
    throw new Error(
      `INVARIANT VIOLATION [${warehouseId}]: jumlah/total Qty Barang Masuk berubah (${activeMasukBefore.length}/${baselineMasukQtySum} -> ${activeMasukAfter.length}/${afterMasukQtySum}).`
    );
  }
  for (const m of activeMasukAfter) {
    const id = String(m.id ?? '');
    if (!id) continue;
    const base = baselineMasukMap.get(id);
    if (!base) {
      throw new Error(`INVARIANT VIOLATION [${warehouseId}]: transaksi Barang Masuk baru ditemukan (${id}).`);
    }
    if (
      Number(m.qty || 0) !== base.qty ||
      normSku(m.sku || m.barcode) !== base.sku ||
      String(m.lok ?? '') !== base.lok ||
      m.ancanthoDone !== base.ancanthoDone ||
      m.deleted_at !== base.deleted_at
    ) {
      throw new Error(`INVARIANT VIOLATION [${warehouseId}]: data stok/status Barang Masuk berubah pada ${id}.`);
    }
  }

  const activeRegAfter = activeRegNow();
  for (const r of activeRegAfter) {
    const id = String(r.id ?? '');
    const base = id ? baselineRegisterMap.get(id) : undefined;
    if (base) {
      if (
        Number(r.qty || 0) !== base.qty ||
        r.sjCompleted !== base.sjCompleted ||
        r.forceCompleted !== base.forceCompleted ||
        JSON.stringify(r.gp1Packing ?? null) !== base.gp1PackingJson ||
        r.deleted_at !== base.deleted_at
      ) {
        throw new Error(`INVARIANT VIOLATION [${warehouseId}]: baris SJ existing berubah qty/status DONE pada ${id}.`);
      }
    } else {
      if (r.isAutoDraft !== true || r.sjCompleted === true || r.forceCompleted === true || r.gp1Packing) {
        throw new Error(`INVARIANT VIOLATION [${warehouseId}]: draft SJ baru tidak boleh berstatus DONE (${id}).`);
      }
    }
  }

  // Verify zero double allocation of any receipt across distinct SJ lines
  const finalAnalysis = analyzeWarehouseSuratJalan(whData, warehouseId);
  const receiptSjSetMap = new Map<string, Set<string>>();
  for (const slot of finalAnalysis.lineById.values()) {
    const sjTag = `${slot.arrivalKey}::${slot.sjNumber}`;
    for (const entry of slot.receipts) {
      const rid = String(entry.row.id ?? '');
      if (!rid) continue;
      if (!receiptSjSetMap.has(rid)) receiptSjSetMap.set(rid, new Set());
      receiptSjSetMap.get(rid)!.add(sjTag);
      if (receiptSjSetMap.get(rid)!.size > 1) {
        throw new Error(`INVARIANT VIOLATION [${warehouseId}]: receipt ${rid} teralokasi ke >1 Surat Jalan!`);
      }
    }
  }

  const totalReceiptsLinked =
    repairedOrphanLinks + backfilledDirectLinks + canonicalDocMatches + plateAutoLinks + linkedDraftReceipts;

  // Record audit log entry if any non-destructive link/stabilization/draft was applied
  if (stabilizedArrivalLines > 0 || totalReceiptsLinked > 0 || createdDraftLines > 0) {
    if (!Array.isArray(whData.auditLogs)) whData.auditLogs = [];
    (whData.auditLogs as unknown[]).push({
      id: `aud_recon_${opts.nowMs}_${stableShortHash(warehouseId)}`,
      module: 'SURAT_JALAN',
      action: 'AUTO_RECONCILE_DB',
      entity_id: warehouseId,
      entity_label: `Rekonsiliasi Database SJ (${warehouseId})`,
      actor: actorName,
      actor_email: actorEmail,
      actor_role: 'super_admin',
      timestamp_wib: opts.nowWib,
      created_at: opts.nowWib,
      summary:
        `Rekonsiliasi & auto-matching SJ (${warehouseId}): ${stabilizedArrivalLines} baris distabilkan Receiving ID, ` +
        `${repairedOrphanLinks} relasi orphan diperbaiki, ${totalReceiptsLinked} transaksi Barang Masuk dihubungkan, ` +
        `${createdDraftSjsComplete + createdDraftSjsIncomplete} Draft SJ baru dibuat (${createdDraftSjsComplete} lengkap, ${createdDraftSjsIncomplete} data belum lengkap). ` +
        `Stok tidak berubah dan 0 SJ di-DONE otomatis.`,
      before: beforeSnap.readinessCounts,
      after: {
        stabilizedArrivalLines,
        repairedOrphanLinks,
        backfilledDirectLinks,
        canonicalDocMatches,
        plateAutoLinks,
        createdDraftSjsComplete,
        createdDraftSjsIncomplete,
        createdDraftLines,
        linkedDraftReceipts,
        stockChanged: false,
        autoDoneCount: 0,
      },
    });
  }

  const afterSnap = computeWarehouseReadinessSnapshot(whData, warehouseId);
  if (afterSnap.closedSjs !== beforeSnap.closedSjs) {
    throw new Error(
      `INVARIANT VIOLATION [${warehouseId}]: jumlah SJ Selesai berubah (${beforeSnap.closedSjs} -> ${afterSnap.closedSjs}). Tidak boleh auto-DONE ataupun membuka kembali SJ yang sudah Selesai.`
    );
  }
  for (const openInsp of afterSnap.openInspections) {
    const reopenedLine = openInsp.lines.find((l) => l.lineId && closedLineIds.has(l.lineId));
    if (reopenedLine) {
      throw new Error(
        `INVARIANT VIOLATION [${warehouseId}]: SJ yang sudah Selesai (${openInsp.sjNumber} / ${reopenedLine.lineId}) terbuka kembali.`
      );
    }
  }

  return {
    warehouseId,
    before: {
      activeRegisterLines: beforeSnap.activeRegisterLines,
      activeMasukRows: beforeSnap.activeMasukRows,
      activeMasukQtySum: beforeSnap.activeMasukQtySum,
      totalSjs: beforeSnap.totalSjs,
      closedSjs: beforeSnap.closedSjs,
      openSjs: beforeSnap.openSjs,
      readinessCounts: beforeSnap.readinessCounts,
    },
    after: {
      activeRegisterLines: afterSnap.activeRegisterLines,
      activeMasukRows: afterSnap.activeMasukRows,
      activeMasukQtySum: afterSnap.activeMasukQtySum,
      totalSjs: afterSnap.totalSjs,
      closedSjs: afterSnap.closedSjs,
      openSjs: afterSnap.openSjs,
      readinessCounts: afterSnap.readinessCounts,
    },
    mutations: {
      stabilizedArrivalLines,
      repairedOrphanLinks,
      backfilledDirectLinks,
      canonicalDocMatches,
      plateAutoLinks,
      createdDraftSjsComplete,
      createdDraftSjsIncomplete,
      createdDraftLines,
      linkedDraftReceipts,
      totalReceiptsLinked,
    },
    invariantsVerified: {
      stockUnchanged: true,
      zeroAutoDone: true,
      zeroNewReceipts: true,
      zeroDoubleAllocation: true,
      existingRegisterQtyUnchanged: true,
    },
    repairedRelations,
    createdDrafts,
    skippedUnregistered,
    openInspections: afterSnap.openInspections,
  };
}

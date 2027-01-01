import './vehicleArrival.css';
import {
  filterActiveRecords,
  formatWibDateTime,
  recordAuditEvent,
  stampSoftDeleteMetadata,
  stampUpdateMetadata,
} from '../core/auditTimestamp.ts';
import { isMasukAncanthoDone } from '../core/cycleCountEngine.ts';
import {
  arrivalScopedDocKey,
  datedKey,
  documentNumber,
  extractArrivalIdFromScopedKey,
  extractBaseDatedKey,
  label,
  multiArrivalDocKeysFrom,
  receiptKeyFor,
} from '../core/documentDates.ts';
import {
  buildSuratJalanRecord,
  getAllSuppliers,
  normalizeSupplierName,
  normalizeVehiclePlate,
  validateSuratJalanHeader,
} from '../core/suratJalan.ts';
import {
  buildIgnoredReceiptsList,
  buildUnregisteredPlateRecaps,
  buildVehicleArrivals,
  packingReceipts,
  generateReceivingId,
  getArrivalGroupKey,
  inspectRepeatedSjMatches,
  normalizeDocRef,
  validateVehicleArrivalDraft,
  type ArrivalDraftSjInput,
  type VehicleArrivalDraftInput,
  type VehicleArrivalSummary,
} from '../core/vehicleArrival.ts';
import type { ForceCompleteInspection } from '../core/forceCompleteSuratJalan.ts';
import {
  analyzeWarehouseSuratJalan,
  findSuggestedReceiptsForSlots,
  VARIANCE_REASON_LABELS,
  type SuggestedReceiptCandidate,
  type SuratJalanCompletionInspection,
  type VarianceReasonCategory,
} from '../core/suratJalanCompletion.ts';
import {
  buildAutoFillArrivalFromReceipts,
  type AutoFillArrivalPreview,
  type AutoFillProductLine,
  type CreateArrivalFromReceiptsConflict,
} from '../core/suratJalanCreateFromReceipts.ts';
import { curData, getWhMeta, pullSharedWarehouseState, writeWarehouseData } from '../core/warehouseRegistry.ts';
import { appState, renderApp } from '../state/store.ts';
import {
  confirmActionModal,
  iconSvg,
  mountInlineContainer,
  openInlineFormPanel,
  openTransactionDetailModal,
  pageHeaderHtml,
  showToast,
} from '../ui/feedback.ts';
import { getEffectiveRole } from '../ui/rbac.ts';
import { esc, fmtNum, normBarcode, normSku, parseDate, todayISO } from '../utils/format.ts';

export function compareDocuments(data) {
  const activeRegister = filterActiveRecords(data.inboundRegister);
  const multiDocs = multiArrivalDocKeysFrom(activeRegister);
  const receiptKey = receiptKeyFor(activeRegister);
  const docs = new Map<string, Map<string, { nama: string; received: number; expected: number }>>();
  for (const [collection, side] of [
    ['masuk', 'received'],
    ['inboundRegister', 'expected'],
  ] as const) {
    for (const row of filterActiveRecords(data[collection])) {
      let doc = '';
      if (collection === 'masuk') {
        const base = receiptKey(row);
        const aid = String(row.arrivalId || row.receivingId || '').trim();
        if (base && aid && multiDocs.has(base)) {
          const parsed = JSON.parse(base);
          doc = JSON.stringify([parsed[0], parsed[1], aid]);
        } else {
          doc = base;
        }
      } else {
        doc = arrivalScopedDocKey(row, multiDocs);
      }
      if (!doc) continue;
      const sku = normSku(row.sku || row.barcode);
      if (!docs.has(doc)) docs.set(doc, new Map());
      const items = docs.get(doc)!;
      const item = items.get(sku) || { nama: row.nama || sku, received: 0, expected: 0 };
      item[side] += Number(row.qty || 0);
      if (side === 'expected') item.received += Number(row.gp1Packing?.qty || 0);
      items.set(sku, item);
    }
  }
  return docs;
}

function hasSupplierMismatch(registerRows, receiptRows) {
  const suppliers = [...registerRows, ...receiptRows]
    .map((row) => String(row.supplier || '').trim().toUpperCase().replace(/\s+/g, ' '))
    .filter(Boolean);
  return new Set(suppliers).size > 1;
}

type SuratJalanTab = 'aktif' | 'selesai' | 'riwayat';
type HistoryQueueFilter = 'all' | 'menunggu' | 'proses' | 'periksa' | 'selesai';

let suratJalanTab: SuratJalanTab = 'aktif';
let showCreateForm = false;
let activeStatusFilter = 'all';
let activeSearch = '';
let activeDateFrom = '';
let activeDateTo = '';
let doneSearch = '';
let doneDateFrom = '';
let doneDateTo = '';
let historyStatusFilter: HistoryQueueFilter = 'all';

const expandedArrivalKeys = new Set<string>();

interface BuilderState extends VehicleArrivalDraftInput {
  editingArrivalKey: string;
  lockedSjNumbers: string[];
}

let builderState: BuilderState | null = null;
let isSavingArrival = false;

interface AutoFillFormState {
  warehouseId: string;
  preview: AutoFillArrivalPreview;
  tgl: string;
  vehiclePlate: string;
  supplier: string;
  driverName: string;
  ket: string;
  sjNumber: string;
  poNumber: string;
  adminName: string;
  lines: AutoFillProductLine[];
}

let autoFillState: AutoFillFormState | null = null;
let isSavingAutoFill = false;

function createEmptyBuilderState(): BuilderState {
  const signedInUser = window.__sgpCloud?.getUser?.();
  const defaultAdmin =
    String((signedInUser && signedInUser.displayName) || appState.masukAdminName || appState.W.user || '').trim() ||
    'Admin Gudang';
  const tglNow = todayISO();
  return {
    editingArrivalKey: '',
    lockedSjNumbers: [],
    arrivalId: '',
    receivingId: generateReceivingId(tglNow),
    arrivalTime: formatWibDateTime() + ' WIB',
    tgl: tglNow,
    vehiclePlate: '',
    driverName: '',
    supplier: '',
    adminName: defaultAdmin,
    ket: '',
    sjs: [
      {
        sjNumber: '',
        supplier: '',
        pos: [
          {
            poNumber: '',
            items: [{ sku: '', barcode: '', nama: '', qty: 0 }],
          },
        ],
      },
    ],
  };
}

function buildStateFromArrival(arrival: VehicleArrivalSummary): BuilderState {
  const signedInUser = window.__sgpCloud?.getUser?.();
  const defaultAdmin =
    String((signedInUser && signedInUser.displayName) || appState.masukAdminName || appState.W.user || '').trim() ||
    'Admin Gudang';
  const lockedSjs: string[] = [];
  const editableSjs: ArrivalDraftSjInput[] = [];
  for (const sj of arrival.sjs) {
    if (sj.hasAnyDone || sj.forceCompleted || sj.pos.some(po => po.lines.some(l => l.line.gp1Packing))) {
      lockedSjs.push(sj.sjNumber);
      continue;
    }
    editableSjs.push({
      sjNumber: sj.sjNumber,
      supplier: sj.supplier || arrival.suppliers[0] || '',
      pos: sj.pos.map((po) => ({
        poNumber: po.poNumber,
        items: po.lines.map((ln) => ({
          id: ln.lineId,
          productNote: ln.line.productNote || '',
          sku: ln.line.sku,
          barcode: ln.line.barcode,
          nama: ln.line.nama,
          qty: ln.expectedQty,
          poTargetQty: ln.line.poTargetQty,
        })),
      })),
    });
  }
  if (editableSjs.length === 0) {
    editableSjs.push({
      sjNumber: '',
      supplier: arrival.suppliers[0] || '',
      pos: [{ poNumber: '', items: [{ sku: '', barcode: '', nama: '', qty: 0 }] }],
    });
  }
  return {
    editingArrivalKey: arrival.arrivalKey,
    lockedSjNumbers: lockedSjs,
    arrivalId: arrival.arrivalId || arrival.arrivalKey,
    receivingId: arrival.receivingId,
    arrivalTime: arrival.arrivalTime || (formatWibDateTime() + ' WIB'),
    tgl: arrival.tgl || todayISO(),
    vehiclePlate: arrival.vehiclePlate,
    driverName: arrival.driverName,
    supplier: arrival.suppliers[0] || '',
    adminName: defaultAdmin,
    ket: arrival.ket || '',
    sjs: editableSjs,
  };
}

const historyFilterLabels: Record<HistoryQueueFilter, string> = {
  all: 'Semua',
  menunggu: 'Menunggu',
  proses: 'Proses',
  periksa: 'Perlu Pemeriksaan',
  selesai: 'Selesai',
};

function formatDateId(iso: string): string {
  return String(iso || '').replace(/^(\d{4})-(\d{2})-(\d{2})$/, '$3/$2/$1') || '—';
}

function lineStatusBadge(
  status: 'BELUM' | 'PARSIAL' | 'COCOK' | 'LEBIH',
  allDone: boolean,
  forceCompleted = false
): string {
  if (forceCompleted || (allDone && status === 'COCOK')) return '<span class="badge badge-ok">Selesai</span>';
  switch (status) {
    case 'COCOK':
      return '<span class="badge badge-ok">Proses · Cocok</span>';
    case 'PARSIAL':
      return '<span class="badge badge-info">Proses</span>';
    case 'LEBIH':
      return '<span class="badge badge-err">Perlu Pemeriksaan</span>';
    default:
      return '<span class="badge badge-muted">Menunggu</span>';
  }
}

function renderForceCompletedBannerHtml(meta: {
  type?: string;
  statusLabel?: string;
  by?: string;
  at?: string;
  reason?: string;
  snapshot?: Record<string, unknown>;
}): string {
  const snap = meta.snapshot && typeof meta.snapshot === 'object' ? meta.snapshot : {};
  const cond = String(meta.type || snap.condition || '');
  const isWarn = cond === 'WITHOUT_RECEIPT' || cond === 'PARTIAL_RECEIPT';
  const condNote =
    cond === 'WITHOUT_RECEIPT'
      ? 'Penerimaan belum tercatat — ditutup secara administratif tanpa penerimaan barang dan tanpa menambah stok.'
      : cond === 'PARTIAL_RECEIPT'
        ? 'Ditutup secara administratif dengan penerimaan parsial — quantity diterima aktual dipertahankan (' +
          fmtNum(Number(snap.qtyReceived || 0)) +
          ' PCS), sisa belum diterima: ' +
          fmtNum(Number(snap.qtyUnreceived || 0)) +
          ' PCS.'
        : 'Barang sudah pernah diterima sebelumnya — ditutup secara administratif tanpa menambahkan stok kembali.';
  const qtyDetails =
    snap.qtySj !== undefined
      ? '<span>Qty PO/SJ: <strong>' +
        fmtNum(Number(snap.qtySj || 0)) +
        '</strong> · Diterima: <strong>' +
        fmtNum(Number(snap.qtyReceived || 0)) +
        '</strong> · Belum Diterima: <strong>' +
        fmtNum(Number(snap.qtyUnreceived || 0)) +
        '</strong> PCS</span>'
      : '';
  return (
    '<div class="sj-fc-banner' +
    (isWarn ? ' is-warn' : '') +
    '">' +
    '<div class="sj-fc-banner-title">' +
    '<span class="badge ' +
    (isWarn ? 'badge-warn' : 'badge-info') +
    '">' +
    esc(meta.statusLabel || 'Selesai Administratif') +
    '</span>' +
    '<span>Penyelesaian Administratif Super Admin</span>' +
    '</div>' +
    '<div>' +
    esc(condNote) +
    '</div>' +
    '<div class="sj-fc-banner-meta">' +
    qtyDetails +
    (meta.by ? '<span>Super Admin: <strong>' + esc(meta.by) + '</strong></span>' : '') +
    (meta.at ? '<span>Waktu: <strong class="mono">' + esc(meta.at) + ' WIB</strong></span>' : '') +
    (meta.reason ? '<span>Alasan: <strong>' + esc(meta.reason) + '</strong></span>' : '') +
    '</div></div>'
  );
}

function resolveMasterProduct(
  raw: string,
  master: any[],
  masterByCode: Map<string, any>
): any | null {
  const clean = String(raw || '').trim();
  if (!clean) return null;
  const direct = masterByCode.get(normSku(clean)) || masterByCode.get(normBarcode(clean));
  if (direct) return direct;
  // Support "SKU — Nama Produk" or "Nama Produk — SKU" or direct product name search
  const dashPrefix = clean.split(/\s+[—–-]\s+/)[0]?.trim() || '';
  if (dashPrefix) {
    const byPref = masterByCode.get(normSku(dashPrefix)) || masterByCode.get(normBarcode(dashPrefix));
    if (byPref) return byPref;
  }
  const upper = clean.toUpperCase().replace(/\s+/g, ' ');
  const exactName = master.find((m) => String(m.nama || '').trim().toUpperCase().replace(/\s+/g, ' ') === upper);
  if (exactName) return exactName;
  const tokens = upper.split(' ').filter((t) => t.length >= 2);
  if (tokens.length > 0) {
    const matches = master.filter((m) => {
      const hay = (String(m.nama || '') + ' ' + String(m.sku || '') + ' ' + String(m.barcode || '')).toUpperCase();
      return tokens.every((t) => hay.includes(t));
    });
    if (matches.length === 1) return matches[0];
  }
  return null;
}

function renderVarianceCompletedBannerHtml(meta: {
  label?: string;
  category?: string;
  reason?: string;
  by?: string;
  at?: string;
  snapshot?: Record<string, unknown>;
}): string {
  const snap = meta.snapshot && typeof meta.snapshot === 'object' ? meta.snapshot : {};
  const catLabel =
    meta.category && meta.category in VARIANCE_REASON_LABELS
      ? VARIANCE_REASON_LABELS[meta.category as VarianceReasonCategory]
      : String(snap.reasonCategoryLabel || meta.category || '');
  const selisihNum = Number(snap.selisih ?? 0);
  return (
    '<div class="sj-fc-banner is-warn">' +
    '<div class="sj-fc-banner-title">' +
    '<span class="badge badge-ok">Selesai</span>' +
    '<span class="badge badge-warn">Dengan Selisih</span>' +
    (catLabel ? '<span>' + esc(catLabel) + '</span>' : '') +
    '</div>' +
    (meta.reason ? '<div>Alasan: <strong>' + esc(meta.reason) + '</strong></div>' : '') +
    '<div class="sj-fc-banner-meta">' +
    (snap.qtySj !== undefined
      ? '<span>Qty SJ: <strong>' +
        fmtNum(Number(snap.qtySj || 0)) +
        '</strong> · Qty Aktual: <strong>' +
        fmtNum(Number(snap.qtyAktual || 0)) +
        '</strong> · Selisih: <strong>' +
        (selisihNum > 0 ? '+' : '') +
        fmtNum(selisihNum) +
        '</strong> PCS</span>'
      : '') +
    (meta.by ? '<span>Admin: <strong>' + esc(meta.by) + '</strong></span>' : '') +
    (meta.at ? '<span>Waktu: <strong class="mono">' + esc(meta.at) + ' WIB</strong></span>' : '') +
    '</div></div>'
  );
}

function buildArrivalCardsHtml(
  list: VehicleArrivalSummary[],
  opts: {
    allowOperationalActions: boolean;
    isSuperAdmin: boolean;
    emptyTitle: string;
    emptyDesc: string;
    suggestedByLineId?: Map<string, SuggestedReceiptCandidate[]>;
  }
): string {
  if (list.length === 0) {
    return (
      '<div class="empty-state" style="padding:28px 16px">' +
      '<h3>' + esc(opts.emptyTitle) + '</h3>' +
      '<p class="muted">' + esc(opts.emptyDesc) + '</p>' +
      '</div>'
    );
  }

  let html = '<div class="va-arrival-list">';
  for (const arr of list) {
    const isExpanded = expandedArrivalKeys.has(arr.arrivalKey);
    const fillCls =
      arr.simpleStatus === 'SELESAI' || arr.canSubmitAllDone
        ? ' is-ok'
        : arr.simpleStatus === 'PERLU_PEMERIKSAAN'
          ? ' is-err'
          : arr.simpleStatus === 'PROSES'
            ? ''
            : ' is-warn';
    const varCls =
      arr.totalVariance === 0 ? 'va-diff-ok' : arr.totalVariance < 0 ? 'va-diff-neg' : 'va-diff-pos';
    const varStr = (arr.totalVariance > 0 ? '+' : '') + fmtNum(arr.totalVariance);

    html +=
      '<div class="va-arrival-card" data-va-card="' + esc(arr.arrivalKey) + '">' +
      '<div class="va-arrival-head" data-va-toggle="' + esc(arr.arrivalKey) + '">' +
      '<div class="va-arrival-head-left">' +
      '<div class="va-arrival-title-row">' +
      '<span class="va-plate-badge">' + esc(arr.vehiclePlate || 'TANPA PLAT') + '</span>' +
      '<span class="va-rcv-badge" title="Receiving ID unik kedatangan mobil">' + esc(arr.receivingId) + '</span>' +
      (arr.simpleStatus === 'SELESAI'
        ? '<span class="badge ' + esc(arr.simpleStatusBadgeCls) + '">' + esc(arr.simpleStatusLabel) + '</span>'
        : '<span class="badge ' + esc(arr.readinessBadgeCls) + '">' + esc(arr.readinessLabel) + '</span>') +
      (arr.hasAutoDraft && arr.simpleStatus !== 'SELESAI' ? '<span class="va-pill" style="background:var(--info-bg);color:var(--info-text);border-color:var(--info-border)">Draft SJ Baru</span>' : '') +
      (arr.hasForceCompleted ? '<span class="va-pill">Administratif</span>' : '') +
      (!arr.hasForceCompleted && arr.hasVarianceCompleted ? '<span class="badge badge-warn">Dengan Selisih</span>' : '') +
      '<span class="va-pill is-sj">' + fmtNum(arr.totalSj) + ' SJ</span>' +
      '<span class="va-pill is-po">' + fmtNum(arr.totalPo) + ' PO</span>' +
      '<span class="va-pill">' + fmtNum(arr.totalLines) + ' SKU</span>' +
      '</div>' +
      '<div class="va-arrival-meta">' +
      '<span>Tgl: <strong>' + esc(formatDateId(arr.tgl)) + '</strong></span>' +
      '<span>Supplier: <strong>' + esc(arr.suppliers.join(', ') || '—') + '</strong></span>' +
      (arr.driverName ? '<span>Driver: <strong>' + esc(arr.driverName) + '</strong></span>' : '') +
      (arr.createdBy.length ? '<span>Admin: ' + esc(arr.createdBy.join(', ')) + '</span>' : '') +
      '</div>' +
      (arr.ambiguousCount > 0 && arr.simpleStatus !== 'SELESAI'
        ? '<div class="muted" style="font-size:12px;color:var(--warn-text)">⚠ ' + fmtNum(arr.ambiguousCount) + ' Barang Masuk cocok ke lebih dari 1 tujuan — periksa dan hubungkan manual di panel pemeriksaan.</div>'
        : '') +
      (arr.hasDataIncomplete && arr.simpleStatus !== 'SELESAI'
        ? '<div class="muted" style="font-size:12px;color:var(--warn-text)">⚠ Draft SJ otomatis — lengkapi Qty Dokumen SJ (dan header kosong) melalui Edit Kedatangan sebelum DONE.</div>'
        : '') +
      '</div>' +
      '<div class="va-arrival-head-right">' +
      '<div class="va-progress-box">' +
      '<div class="va-progress-nums">' +
      (arr.hasDataIncomplete
        ? '<span>Aktual <strong>' + fmtNum(arr.totalReceivedQty) + '</strong> PCS · SJ <strong>Belum diisi</strong></span><span class="badge badge-warn" style="font-size:10.5px">Data Belum Lengkap</span>'
        : '<span>Aktual <strong>' + fmtNum(arr.totalReceivedQty) + '</strong> / SJ <strong>' + fmtNum(arr.totalExpectedQty) + '</strong> PCS</span><span class="' + varCls + '">Selisih ' + varStr + '</span>') +
      '</div>' +
      '<div class="va-progress-track"><div class="va-progress-fill' + fillCls + '" style="width:' + arr.progressPct + '%"></div></div>' +
      '</div>' +
      '<button type="button" class="btn btn-sm" data-va-toggle-btn="' + esc(arr.arrivalKey) + '">' +
      (isExpanded ? 'Tutup' : 'Detail') +
      '</button>' +
      '</div>' +
      '</div>';

    if (isExpanded) {
      const hasAnyDone = arr.sjs.some((s) => s.hasAnyDone);
      html += '<div class="va-arrival-body">';
      if (opts.allowOperationalActions) {
        html +=
          '<div class="toolbar" style="margin-bottom:12px">' +
          '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">' +
          (arr.canSubmitAllDone
            ? '<button type="button" class="btn btn-primary btn-sm" data-va-done-arrival="' + esc(arr.arrivalKey) + '">Selesaikan Penerimaan' + (arr.readySjDocKeys.length > 1 ? ' (' + fmtNum(arr.readySjDocKeys.length) + ' SJ)' : '') + '</button>'
            : '') +
          (arr.canEdit
            ? '<button type="button" class="btn btn-sm" data-va-edit-arrival="' + esc(arr.arrivalKey) + '">Edit Kedatangan</button>'
            : '') +
          (!hasAnyDone
            ? '<button type="button" class="btn btn-sm btn-danger" data-va-delete-arrival="' + esc(arr.arrivalKey) + '">Hapus</button>'
            : '<span class="muted" style="font-size:12px">Dokumen sudah selesai (terkunci)</span>') +
          '</div>' +
          (arr.ket ? '<span class="muted" style="font-size:12px">Catatan: ' + esc(arr.ket) + '</span>' : '') +
          '</div>';
      } else if (arr.ket) {
        html += '<p class="muted" style="margin:0 0 10px;font-size:12px">Catatan: ' + esc(arr.ket) + '</p>';
      }

      for (const sj of arr.sjs) {
        const sjVarCls = sj.variance === 0 ? 'va-diff-ok' : sj.variance < 0 ? 'va-diff-neg' : 'va-diff-pos';
        const sjVarStr = (sj.variance > 0 ? '+' : '') + fmtNum(sj.variance);
        html +=
          '<div class="va-sj-block">' +
          '<div class="va-sj-head">' +
          '<div style="display:flex;flex-wrap:wrap;gap:6px 8px;align-items:center">' +
          '<span class="va-pill is-sj">SJ: ' + esc(sj.sjNumber) + '</span>' +
          '<span class="badge ' + esc(sj.allDone ? sj.simpleStatusBadgeCls : sj.readinessBadgeCls) + '">' + esc(sj.allDone ? sj.simpleStatusLabel : sj.readinessLabel) + '</span>' +
          (sj.isAutoDraft && !sj.allDone ? '<span class="va-pill" style="background:var(--info-bg);color:var(--info-text);border-color:var(--info-border)">Draft SJ Baru</span>' : '') +
          (sj.forceCompleted ? '<span class="va-pill">Administratif</span>' : '') +
          (!sj.forceCompleted && sj.sjCompletionType === 'WITH_VARIANCE' ? '<span class="badge badge-warn">Dengan Selisih</span>' : '') +
          '<span style="font-size:12px;color:var(--text-muted)">Supplier: <strong>' + esc(sj.supplier || '—') + '</strong></span>' +
          '</div>' +
          '<div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">' +
          (sj.dataIncomplete
            ? '<span style="font-size:12px">Qty SJ: <strong style="color:var(--warn-text)">Belum diisi</strong> · Qty Aktual: <strong>' + fmtNum(sj.totalReceivedQty) + '</strong></span>'
            : '<span style="font-size:12px">Qty SJ: <strong>' + fmtNum(sj.totalExpectedQty) + '</strong> · Qty Aktual: <strong>' + fmtNum(sj.totalReceivedQty) + '</strong> · Selisih: <strong class="' + sjVarCls + '">' + sjVarStr + '</strong></span>') +
          (opts.allowOperationalActions && !sj.allDone && sj.dataIncomplete
            ? '<button type="button" class="btn btn-primary btn-sm" data-va-edit-arrival="' + esc(arr.arrivalKey) + '">Lengkapi Data SJ</button>'
            : opts.allowOperationalActions && !sj.allDone
              ? '<button type="button" class="btn ' + (sj.canSubmitDone ? 'btn-primary ' : '') + 'btn-sm" data-open-complete-sj="' + esc(sj.datedDocKey) + '" data-open-complete-arrival="' + esc(arr.arrivalKey) + '">Selesaikan Penerimaan</button>'
              : '') +
          (opts.allowOperationalActions && opts.isSuperAdmin && !sj.allDone
            ? '<button type="button" class="btn btn-sm btn-force-complete" data-force-complete-sj="' + esc(sj.datedDocKey) + '" data-force-complete-arrival="' + esc(arr.arrivalKey) + '">Selesaikan Administratif</button>'
            : '') +
          '</div></div>' +
          (!sj.allDone && sj.dataIncomplete
            ? '<div style="padding:10px 14px 0"><div class="inline-alert warn" style="margin:0;font-size:12.5px">' +
              '<strong>Draft SJ Baru — Data Belum Lengkap:</strong> ' +
              esc(sj.missingFields.join(', ') || 'Qty Dokumen SJ') +
              '. Qty Barang Masuk aktual (' + fmtNum(sj.totalReceivedQty) + ' PCS) sudah terhubung dan TIDAK otomatis disalin menjadi Qty Dokumen. Klik <strong>Lengkapi Data SJ</strong> untuk mengisi Qty Dokumen asli sebelum menekan DONE.' +
              '</div></div>'
            : '') +
          (sj.forceCompleted
            ? '<div style="padding:10px 14px 0">' +
              renderForceCompletedBannerHtml({
                type: sj.forceCompletedType,
                statusLabel: sj.forceCompletedStatusLabel,
                by: sj.forceCompletedBy,
                at: sj.forceCompletedAt,
                reason: sj.forceCompletedReason,
                snapshot: sj.forceCompletedSnapshot,
              }) +
              '</div>'
            : sj.sjCompleted && sj.sjCompletionType === 'WITH_VARIANCE'
              ? '<div style="padding:10px 14px 0">' +
                renderVarianceCompletedBannerHtml({
                  label: sj.sjCompletionLabel,
                  category: sj.sjCompletionReasonCategory,
                  reason: sj.sjCompletionReason,
                  by: sj.sjCompletedBy,
                  at: sj.sjCompletedAt,
                  snapshot: sj.sjCompletionSnapshot,
                }) +
                '</div>'
              : '');

        for (const po of sj.pos) {
          const cumHtml =
            po.poCumulative && po.poCumulative.isMultiArrival
              ? '<span class="va-po-cum-pill" title="Akumulasi PO lintas kedatangan — transaksi tetap terpisah per Receiving ID">Akumulasi PO (' +
                fmtNum(po.poCumulative.arrivalCount) +
                ' kedatangan / ' +
                fmtNum(po.poCumulative.sjCount) +
                ' SJ): Aktual <strong>' +
                fmtNum(po.poCumulative.totalReceivedQty) +
                '</strong> / Total SJ <strong>' +
                fmtNum(po.poCumulative.totalSjQty) +
                '</strong> PCS</span>'
              : '';
          const poVarCls = po.variance === 0 ? 'va-diff-ok' : po.variance < 0 ? 'va-diff-neg' : 'va-diff-pos';
          const poVarStr = (po.variance > 0 ? '+' : '') + fmtNum(po.variance);
          html +=
            '<div class="va-po-block">' +
            '<div class="va-po-head">' +
            '<div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center">' +
            '<span class="va-pill is-po">PO: ' + esc(po.poNumber) + '</span>' +
            cumHtml +
            '</div>' +
            '<span class="muted" style="font-size:12px">Qty SJ: <strong>' + fmtNum(po.totalExpectedQty) + '</strong> · Qty Aktual: <strong>' + fmtNum(po.totalReceivedQty) + '</strong> · Selisih: <strong class="' + poVarCls + '">' + poVarStr + '</strong> PCS</span>' +
            '</div>' +
            '<div class="table-wrap"><table><thead><tr>' +
            '<th>SKU &amp; Barcode</th><th>Nama Barang</th><th class="right">Qty SJ</th>' +
            (appState.W.cur === 'gp1' ? '<th class="right">Storage</th><th>Packingan</th>' : '') +
            '<th class="right">Qty Aktual</th><th class="right">Selisih</th><th>Status</th><th>Penerimaan</th>' +
            '</tr></thead><tbody>';

          for (const ln of po.lines) {
            const dCls = ln.variance === 0 ? 'va-diff-ok' : ln.variance < 0 ? 'va-diff-neg' : 'va-diff-pos';
            const diffStr = (ln.variance > 0 ? '+' : '') + fmtNum(ln.variance);
            const receiptChips = ln.receipts.length
              ? '<div class="va-receipt-chips">' +
                ln.receipts
                  .map(
                    (r) =>
                      '<span class="va-receipt-chip">+' +
                      fmtNum(r.qty) +
                      ' · ' +
                      esc(r.by || '-') +
                      (r.lok ? ' · ' + esc(r.lok) : '') +
                      (r.exp ? ' · Exp ' + esc(r.exp) : '') +
                      '</span>'
                  )
                  .join('') +
                '</div>'
              : '<span class="muted" style="font-size:12px">Belum diterima</span>';

            html +=
              '<tr>' +
              '<td class="mono"><strong>' + esc(ln.line.sku) + '</strong>' + (ln.line.barcode ? '<div class="muted" style="font-size:11px">' + esc(ln.line.barcode) + '</div>' : '') + '</td>' +
              '<td><strong>' + esc(ln.line.nama || ln.line.sku) + '</strong>' +
              (ln.line.productNote ? '<div style="white-space:pre-wrap;overflow-wrap:anywhere;margin-top:6px"><strong>Ket.</strong> ' + esc(ln.line.productNote) + '</div>' : '') +
              (opts.allowOperationalActions && !sj.allDone && !sj.forceCompleted && ln.lineId ?
                '<details style="margin-top:6px"><summary style="cursor:pointer">' + (ln.line.productNote ? 'Edit Keterangan' : '+ Keterangan') +
                '</summary><textarea class="input" maxlength="500" rows="3" style="min-width:180px" aria-label="Keterangan produk ' + esc(ln.line.sku) + '" placeholder="Opsional, misalnya dus penyok">' + esc(ln.line.productNote || '') +
                '</textarea><button type="button" class="btn btn-sm" data-note-line="' + esc(ln.lineId) + '">Simpan Keterangan</button></details>' : '') + '</td>' +
              '<td class="right num">' + (ln.line.dataIncomplete || ln.expectedQty <= 0 ? '<span class="badge badge-warn">Belum diisi</span>' : '<strong>' + fmtNum(ln.expectedQty) + '</strong>') + '</td>' +
              (appState.W.cur === 'gp1' ?
                '<td class="right num">' + fmtNum(ln.receivedQty - (ln.line.gp1Packing?.qty || 0)) + '</td>' +
                '<td>' +
                (opts.allowOperationalActions && !sj.allDone && !sj.forceCompleted && !ln.line.gp1Packing?.done && ln.lineId
                  ? '<div class="sj-pack-inline">' +
                    '<input type="number" inputmode="numeric" min="0" step="1" class="input sj-pack-input" data-pack-input="' + esc(ln.lineId) + '" value="' + esc(ln.line.gp1Packing?.qty ?? '') + '" placeholder="0" aria-label="Packingan (PCS) ' + esc(ln.line.sku) + '" />' +
                    '<button type="button" class="btn btn-sm btn-primary" data-pack-save="' + esc(ln.lineId) + '">Simpan</button>' +
                    (ln.line.gp1Packing ? '<button type="button" class="btn btn-sm btn-danger" data-pack-remove="' + esc(ln.lineId) + '">Hapus</button>' : '') +
                    '</div>'
                  : '<strong>' + fmtNum(ln.line.gp1Packing?.qty || 0) + '</strong>') +
                (ln.line.gp1Packing ? '<div class="muted" style="font-size:11px;margin-top:2px">' + esc(ln.line.gp1Packing.by + ' · ' + ln.line.gp1Packing.at) + '</div>' : '') +
                '</td>' : '') +
              '<td class="right num"><strong>' + fmtNum(ln.receivedQty) + '</strong></td>' +
              '<td class="right num">' + (ln.line.dataIncomplete || ln.expectedQty <= 0 ? '<span class="muted">—</span>' : '<span class="' + dCls + '">' + diffStr + '</span>') + '</td>' +
              '<td>' + (ln.line.dataIncomplete || ln.expectedQty <= 0 ? '<span class="badge badge-warn">Data Belum Lengkap</span>' : lineStatusBadge(ln.lineStatus, ln.allReceiptsDone, sj.forceCompleted || sj.sjCompleted)) + '</td>' +
              '<td>' + receiptChips +
              ((() => {
                const sugs = opts.allowOperationalActions && !sj.allDone && !sj.forceCompleted && ln.lineId
                  ? (opts.suggestedByLineId?.get(ln.lineId) || [])
                  : [];
                if (!sugs.length) return '';
                const totalSugQty = sugs.reduce((s, c) => s + Number(c.qty || 0), 0);
                return (
                  '<div class="inline-alert info" style="margin:6px 0 4px;padding:6px 8px;font-size:11.5px">' +
                  '<strong>Barang sudah tercatat di Barang Masuk</strong> (' + fmtNum(sugs.length) + ' transaksi, +' + fmtNum(totalSugQty) + ' PCS — ' + esc(sugs[0].matchHint) + '). Gunakan transaksi ini untuk menyelesaikan Surat Jalan?' +
                  '</div>'
                );
              })()) +
              (opts.allowOperationalActions && !sj.allDone && !sj.forceCompleted && !ln.allReceiptsDone && ln.lineId
                ? '<div style="margin-top:4px"><button type="button" class="btn btn-sm" data-pick-receipt="' + esc(ln.lineId) + '">Hubungkan Barang Masuk</button></div>' : '') + '</td>' +
              '</tr>';
          }
          html += '</tbody></table></div></div>';
        }
        html += '</div>';
      }

      if (arr.unmatchedReceipts.length > 0) {
        html +=
          '<div class="va-sj-block" style="margin-top:10px;border-color:var(--warn-border)">' +
          '<div class="va-sj-head" style="background:var(--warn-bg)"><strong style="color:var(--warn-text)">Penerimaan Tambahan Di Luar Daftar Dokumen (' + fmtNum(arr.unmatchedReceipts.length) + ')</strong></div>' +
          '<div class="table-wrap"><table><thead><tr><th>No. SJ</th><th>SKU</th><th>Nama Barang</th><th class="right">Qty Aktual</th><th>PIC &amp; Lokasi</th></tr></thead><tbody>' +
          arr.unmatchedReceipts
            .map(
              (r) =>
                '<tr><td class="mono">' + esc(r.sjNumber || r.noDoc || '-') + '</td><td class="mono">' + esc(r.sku || r.barcode || '-') + '</td><td>' + esc(r.nama || '-') + '</td><td class="right num"><strong>+' + fmtNum(r.qty) + '</strong></td><td>' + esc((r.by || '-') + (r.lok ? ' · ' + r.lok : '')) + '</td></tr>'
            )
            .join('') +
          '</tbody></table></div></div>';
      }
      html += '</div>';
    }
    html += '</div>';
  }
  html += '</div>';
  return html;
}

export function renderDocumentComparison(root, d, _legacy) {
  const role = getEffectiveRole();
  // Defense-in-depth Layer 1 guard: Stockkeeper NEVER sees Surat Jalan.
  if (role === 'stockkeeper') {
    root.innerHTML =
      '<div class="card"><p class="muted" style="margin:0">Role Stockkeeper tidak memiliki akses ke menu Surat Jalan.</p></div>';
    return;
  }

  const isSuperAdmin = role === 'super_admin';

  const warehouse = appState.W.cur;
  const warehouseName = getWhMeta(warehouse).nama;
  const master = filterActiveRecords(d.master);
  const register = filterActiveRecords(d.inboundRegister);
  const receipts = [...filterActiveRecords(d.masuk), ...packingReceipts(register)];
  const suppliers = getAllSuppliers(d);
  const arrivals = buildVehicleArrivals(d.inboundRegister, d.masuk);
  const unregisteredPlates = buildUnregisteredPlateRecaps(d.inboundRegister, d.masuk);
  const docs = compareDocuments(d);
  const multiArrivalDocs = multiArrivalDocKeysFrom(register);
  const receiptKey = receiptKeyFor(register);
  const scopedKeyForRegister = (row: any) => arrivalScopedDocKey(row, multiArrivalDocs);
  const scopedKeyForReceipt = (row: any) => {
    const base = receiptKey(row);
    const aid = String(row.arrivalId || row.receivingId || '').trim();
    if (base && aid && multiArrivalDocs.has(base)) {
      const parsed = JSON.parse(base);
      return JSON.stringify([parsed[0], parsed[1], aid]);
    }
    return base;
  };

  if (!builderState) builderState = createEmptyBuilderState();

  const masterByCode = new Map<string, any>();
  for (const m of master) {
    const s = normSku(m.sku);
    const b = normBarcode(m.barcode);
    if (s) masterByCode.set(s, m);
    if (b) masterByCode.set(b, m);
  }

  const registerByDocument = new Map<string, typeof register>();
  for (const row of register) {
    const doc = scopedKeyForRegister(row);
    const lines = registerByDocument.get(doc) || [];
    lines.push(row);
    registerByDocument.set(doc, lines);
  }
  const pendingDocuments = new Set(receipts.filter((row) => !isMasukAncanthoDone(row)).map(scopedKeyForReceipt));
  const receiptsByDocument = new Map<string, typeof receipts>();
  for (const row of receipts) {
    const doc = scopedKeyForReceipt(row);
    const lines = receiptsByDocument.get(doc) || [];
    lines.push(row);
    receiptsByDocument.set(doc, lines);
  }

  function datesByDocument(records) {
    const dates = new Map<string, Set<string>>();
    for (const row of records) {
      const doc = records === register ? scopedKeyForRegister(row) : scopedKeyForReceipt(row);
      if (!doc || !row.tgl) continue;
      if (!dates.has(doc)) dates.set(doc, new Set());
      dates.get(doc)!.add(row.tgl);
    }
    return dates;
  }
  const sjDates = datesByDocument(register);
  const receiptDates = datesByDocument(receipts);
  const displayDates = (dates: Set<string> | undefined, empty: string) =>
    dates?.size ? [...dates].sort().map(formatDateId).join(', ') : empty;

  // Separate Active (ongoing operational) vs Completed (SELESAI) arrivals so old completed docs don't clutter Aktif!
  const activeArrivalsAll = arrivals.filter((a) => a.status !== 'SELESAI');
  const completedArrivalsAll = arrivals.filter((a) => a.status === 'SELESAI');

  const matchesArrivalQuery = (arr: VehicleArrivalSummary, query: string): boolean => {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    const hay = [
      arr.receivingId,
      arr.vehiclePlate,
      arr.driverName,
      arr.tgl,
      arr.suppliers.join(' '),
      arr.ket,
      ...arr.sjs.flatMap((sj) => [
        sj.sjNumber,
        sj.supplier,
        ...sj.pos.flatMap((po) => [
          po.poNumber,
          ...po.lines.flatMap((ln) => [ln.line.sku, ln.line.barcode, ln.line.nama, ln.line.productNote]),
        ]),
      ]),
    ]
      .join(' ')
      .toLowerCase();
    return hay.includes(q);
  };

  const filteredActive = activeArrivalsAll.filter((arr) => {
    if (activeDateFrom && arr.tgl < activeDateFrom) return false;
    if (activeDateTo && arr.tgl > activeDateTo) return false;
    if (activeStatusFilter !== 'all') {
      if (activeStatusFilter === 'DRAFT_BARU') {
        if (!arr.hasAutoDraft) return false;
      } else if (
        activeStatusFilter === 'SIAP_DONE' ||
        activeStatusFilter === 'SIAP_DONE_SELISIH' ||
        activeStatusFilter === 'DATA_BELUM_LENGKAP' ||
        activeStatusFilter === 'BELUM_LENGKAP'
      ) {
        if (arr.readinessCategory !== activeStatusFilter) return false;
      } else if (arr.simpleStatus !== activeStatusFilter) {
        return false;
      }
    }
    return matchesArrivalQuery(arr, activeSearch);
  });

  const filteredCompleted = completedArrivalsAll.filter((arr) => {
    if (doneDateFrom && arr.tgl < doneDateFrom) return false;
    if (doneDateTo && arr.tgl > doneDateTo) return false;
    return matchesArrivalQuery(arr, doneSearch);
  });

  const kpiMenunggu = activeArrivalsAll.filter((a) => a.simpleStatus === 'MENUNGGU').length;
  const kpiProses = activeArrivalsAll.filter((a) => a.simpleStatus === 'PROSES').length;
  const kpiReady = activeArrivalsAll.filter((a) => a.canSubmitAllDone).length;
  const kpiPeriksa = activeArrivalsAll.filter((a) => a.simpleStatus === 'PERLU_PEMERIKSAAN').length;
  const kpiSelesai = completedArrivalsAll.length;
  const ambiguousGroupCount = unregisteredPlates.filter((u) => u.reviewKind === 'AMBIGUOUS_MATCH').length;

  const headerActions =
    suratJalanTab === 'aktif'
      ? '<button type="button" class="btn btn-primary btn-sm" id="va-toggle-create-btn">' +
        (showCreateForm ? 'Tutup Form' : '+ Buat Kedatangan') +
        '</button>'
      : '<button type="button" class="btn btn-primary btn-sm" id="va-jump-create-btn">+ Buat Kedatangan</button>';

  let html = pageHeaderHtml(
    'Surat Jalan',
    'Catat kedatangan mobil & dokumen SJ; sistem mencocokkan Barang Masuk Stockkeeper secara otomatis.',
    headerActions
  );

  // CLEAN 3-TAB STRUCTURE INSIDE SURAT JALAN (Aktif, Selesai, Riwayat — Bulk Reconciliation removed)
  html +=
    '<div class="seg-group sj-main-tabs" role="tablist" aria-label="Navigasi Surat Jalan" style="margin-bottom:16px">' +
    '<button type="button" role="tab" aria-selected="' + (suratJalanTab === 'aktif') + '" class="seg-btn' + (suratJalanTab === 'aktif' ? ' active' : '') + '" data-sj-tab="aktif">Aktif (' + fmtNum(activeArrivalsAll.length) + ')</button>' +
    '<button type="button" role="tab" aria-selected="' + (suratJalanTab === 'selesai') + '" class="seg-btn' + (suratJalanTab === 'selesai' ? ' active' : '') + '" data-sj-tab="selesai">Selesai (' + fmtNum(completedArrivalsAll.length) + ')</button>' +
    '<button type="button" role="tab" aria-selected="' + (suratJalanTab === 'riwayat') + '" class="seg-btn' + (suratJalanTab === 'riwayat' ? ' active' : '') + '" data-sj-tab="riwayat">Riwayat (' + fmtNum(docs.size) + ')</button>' +
    '</div>';

  const knownPlates = [...new Set(arrivals.map((a) => a.vehiclePlate).filter(Boolean))].sort();
  const knownPos = [
    ...new Set(
      register.map((r) => normalizeDocRef(r.poNumber || r.po_delivery_number)).filter(Boolean)
    ),
  ].sort();

  // Shared datalists (Master Nama Produk, SKU & Barcode so Admin never has to memorize SKU codes!)
  html +=
    '<datalist id="sj-products-bc">' +
    master
      .map(
        (m) =>
          '<option value="' + esc(m.sku) + '">' + esc(m.nama + (m.barcode ? ' · ' + m.barcode : '')) + '</option>' +
          (m.nama
            ? '<option value="' + esc(m.nama) + '">' + esc(m.sku + (m.barcode ? ' · ' + m.barcode : '')) + '</option>'
            : '') +
          (m.barcode && m.barcode !== m.sku
            ? '<option value="' + esc(m.barcode) + '">' + esc(m.sku + ' — ' + m.nama) + '</option>'
            : '')
      )
      .join('') +
    '</datalist>' +
    '<datalist id="sj-suppliers">' +
    suppliers.map((n) => '<option value="' + esc(n) + '">').join('') +
    '</datalist>' +
    '<datalist id="sj-plates">' +
    knownPlates.map((p) => '<option value="' + esc(p) + '">').join('') +
    '</datalist>' +
    '<datalist id="sj-pos">' +
    knownPos.map((po) => '<option value="' + esc(po) + '">').join('') +
    '</datalist>';

  // =========================================================================
  // TAB 1: AKTIF (SIMPLIFIED OPERATIONAL WORKSPACE + 4-SECTION CREATE FORM)
  // =========================================================================
  html += '<div data-sj-panel="aktif"' + (suratJalanTab !== 'aktif' ? ' hidden' : '') + '>';

  if (autoFillState && autoFillState.warehouseId !== warehouse) {
    autoFillState = null;
  }

  if (autoFillState) {
    html += renderAutoFillArrivalPanelHtml(autoFillState, warehouseName);
  }

  if (showCreateForm) {
    html += renderSimplifiedCreateFormHtml(builderState, warehouseName, master, masterByCode, register, receipts);
  }

  html +=
    '<div class="va-kpi-grid">' +
    '<button type="button" class="va-kpi va-kpi-btn' + (activeStatusFilter === 'MENUNGGU' ? ' is-selected' : '') + '" data-kpi-status="MENUNGGU"><div class="va-kpi-label">Menunggu</div><div class="va-kpi-value num">' + fmtNum(kpiMenunggu) + '</div><div class="va-kpi-sub">Belum ada penerimaan</div></button>' +
    '<button type="button" class="va-kpi va-kpi-btn is-info' + (activeStatusFilter === 'PROSES' ? ' is-selected' : '') + '" data-kpi-status="PROSES"><div class="va-kpi-label">Proses</div><div class="va-kpi-value num">' + fmtNum(kpiProses) + '</div><div class="va-kpi-sub">' + (kpiReady > 0 ? fmtNum(kpiReady) + ' siap diselesaikan' : 'Sedang diterima') + '</div></button>' +
    '<button type="button" class="va-kpi va-kpi-btn is-warn' + (activeStatusFilter === 'PERLU_PEMERIKSAAN' ? ' is-selected' : '') + '" data-kpi-status="PERLU_PEMERIKSAAN"><div class="va-kpi-label">Perlu Pemeriksaan</div><div class="va-kpi-value num">' + fmtNum(kpiPeriksa) + '</div><div class="va-kpi-sub">' + (ambiguousGroupCount > 0 ? fmtNum(ambiguousGroupCount) + ' perlu tautan Admin' : 'Selisih / supplier / SKU') + '</div></button>' +
    '<button type="button" class="va-kpi va-kpi-btn is-ok" data-kpi-tab="selesai"><div class="va-kpi-label">Selesai</div><div class="va-kpi-value num">' + fmtNum(kpiSelesai) + '</div><div class="va-kpi-sub">Lihat tab Selesai</div></button>' +
    '</div>';

  // Precompute proactive "SKU Sudah Pernah Masuk" suggestions per open SJ line (never auto-counted!)
  const sharedAnalysisNow = analyzeWarehouseSuratJalan(d, warehouse);
  const suggestedByLineId = new Map<string, SuggestedReceiptCandidate[]>();
  for (const arr of activeArrivalsAll) {
    const arrSlots = sharedAnalysisNow.linesByArrival.get(arr.arrivalKey) || [];
    if (!arrSlots.length) continue;
    const sugs = findSuggestedReceiptsForSlots(sharedAnalysisNow, arrSlots, arr.vehiclePlate, arr.tgl);
    for (const s of sugs) {
      const list = suggestedByLineId.get(s.targetLineId) || [];
      list.push(s);
      suggestedByLineId.set(s.targetLineId, list);
    }
  }
  const ignoredReceipts = buildIgnoredReceiptsList(d.masuk);

  const kpiSiapDone = activeArrivalsAll.filter((a) => a.readinessCategory === 'SIAP_DONE').length;
  const kpiSiapDoneSelisih = activeArrivalsAll.filter((a) => a.readinessCategory === 'SIAP_DONE_SELISIH').length;
  const kpiDataBelumLengkap = activeArrivalsAll.filter((a) => a.readinessCategory === 'DATA_BELUM_LENGKAP').length;
  const kpiDraftBaru = activeArrivalsAll.filter((a) => a.hasAutoDraft).length;
  const kpiBelumLengkap = activeArrivalsAll.filter((a) => a.readinessCategory === 'BELUM_LENGKAP').length;

  html +=
    '<div class="card">' +
    '<div class="toolbar">' +
    '<div class="search-wrap" style="flex:1;min-width:220px"><input id="va-arr-search" type="search" class="input" placeholder="Cari Receiving ID, No. SJ, No. PO, SKU, plat, supplier…" value="' + esc(activeSearch) + '" /></div>' +
    '<select id="va-arr-status" class="input filter-select" aria-label="Filter status aktif">' +
    '<option value="all"' + (activeStatusFilter === 'all' ? ' selected' : '') + '>Semua Aktif (' + fmtNum(activeArrivalsAll.length) + ')</option>' +
    '<option value="SIAP_DONE"' + (activeStatusFilter === 'SIAP_DONE' ? ' selected' : '') + '>Siap DONE (' + fmtNum(kpiSiapDone) + ')</option>' +
    '<option value="SIAP_DONE_SELISIH"' + (activeStatusFilter === 'SIAP_DONE_SELISIH' ? ' selected' : '') + '>Siap DONE dgn Selisih (' + fmtNum(kpiSiapDoneSelisih) + ')</option>' +
    '<option value="DATA_BELUM_LENGKAP"' + (activeStatusFilter === 'DATA_BELUM_LENGKAP' ? ' selected' : '') + '>Data Belum Lengkap (' + fmtNum(kpiDataBelumLengkap) + ')</option>' +
    '<option value="DRAFT_BARU"' + (activeStatusFilter === 'DRAFT_BARU' ? ' selected' : '') + '>Draft SJ Baru (' + fmtNum(kpiDraftBaru) + ')</option>' +
    '<option value="PERLU_PEMERIKSAAN"' + (activeStatusFilter === 'PERLU_PEMERIKSAAN' ? ' selected' : '') + '>Perlu Pemeriksaan (' + fmtNum(kpiPeriksa) + ')</option>' +
    '<option value="BELUM_LENGKAP"' + (activeStatusFilter === 'BELUM_LENGKAP' ? ' selected' : '') + '>Belum Lengkap (' + fmtNum(kpiBelumLengkap) + ')</option>' +
    '<option value="MENUNGGU"' + (activeStatusFilter === 'MENUNGGU' ? ' selected' : '') + '>Menunggu</option>' +
    '<option value="PROSES"' + (activeStatusFilter === 'PROSES' ? ' selected' : '') + '>Proses</option>' +
    '</select>' +
    '<input id="va-arr-from" type="date" class="input filter-date" value="' + esc(activeDateFrom) + '" aria-label="Dari tanggal" />' +
    '<input id="va-arr-to" type="date" class="input filter-date" value="' + esc(activeDateTo) + '" aria-label="Sampai tanggal" />' +
    '<button type="button" class="btn btn-sm" id="va-arr-export-btn">' + iconSvg('download') + '<span>Export Excel</span></button>' +
    '</div>' +
    buildArrivalCardsHtml(filteredActive, {
      allowOperationalActions: true,
      isSuperAdmin,
      emptyTitle: 'Tidak ada kedatangan aktif yang cocok',
      emptyDesc: 'Klik "+ Buat Kedatangan" untuk mencatat Surat Jalan baru, atau buka tab Selesai / Riwayat.',
      suggestedByLineId,
    }) +
    '</div>';

  // Dedicated Panels:
  // 1) "Barang Masuk Tanpa Surat Jalan" (NO_SJ_YET) with one-click Auto-Fill "+ Buat Kedatangan"
  // 2) "Panel Perlu Pemeriksaan Admin" for ambiguous matches & ignored receipts
  if (unregisteredPlates.length > 0 || ignoredReceipts.length > 0) {
    const filteredUnreg = unregisteredPlates.filter((up) => {
      if (activeDateFrom && up.tgl < activeDateFrom) return false;
      if (activeDateTo && up.tgl > activeDateTo) return false;
      if (!activeSearch.trim()) return true;
      return [
        up.vehiclePlate,
        up.tgl,
        up.pics.join(' '),
        (up.suppliers || []).join(' '),
        (up.locations || []).join(' '),
        up.candidateLabels.join(' '),
        ...up.rows.flatMap((r) => [r.sku, r.barcode, r.nama, r.lok, r.supplier]),
      ]
        .join(' ')
        .toLowerCase()
        .includes(activeSearch.trim().toLowerCase());
    });
    const noSjGroups = filteredUnreg.filter((u) => u.reviewKind === 'NO_SJ_YET');
    const ambiguousGroups = filteredUnreg.filter((u) => u.reviewKind === 'AMBIGUOUS_MATCH');

    if (noSjGroups.length > 0) {
      const totalNoSjRows = noSjGroups.reduce((s, g) => s + g.totalLines, 0);
      const totalNoSjQty = noSjGroups.reduce((s, g) => s + g.totalQty, 0);
      html +=
        '<div class="card" id="va-no-sj-panel" style="margin-top:14px;border-color:var(--accent-border)">' +
        '<div class="card-header">' +
        '<div><h3 class="card-title">Barang Masuk Tanpa Surat Jalan</h3>' +
        '<p class="muted" style="margin:2px 0 0;font-size:12.5px">Transaksi Barang Masuk yang belum terhubung ke Surat Jalan. Klik <strong>+ Buat Kedatangan</strong> untuk mengisi tanggal, plat, SKU, nama barang, dan Qty aktual secara otomatis — Admin tinggal melengkapi Nomor SJ, PO, Supplier, dan Qty Dokumen SJ tanpa menambah stok ulang.</p></div>' +
        '<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">' +
        '<span class="badge badge-info">' + fmtNum(noSjGroups.length) + ' Kelompok · ' + fmtNum(totalNoSjRows) + ' Transaksi</span>' +
        '<span class="va-pill is-po">' + fmtNum(totalNoSjQty) + ' PCS Aktual</span>' +
        '</div>' +
        '</div><div class="va-arrival-list">';
      for (const up of noSjGroups) {
        const supLabel = up.suppliers && up.suppliers.length ? up.suppliers.join(', ') : 'Belum tersedia';
        html +=
          '<div class="va-sj-block"><div class="va-sj-head">' +
          '<div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">' +
          '<span class="va-plate-badge">' + esc(up.vehiclePlate) + '</span>' +
          '<span class="badge badge-warn">Belum Ada SJ</span>' +
          '<span style="font-size:12.5px;color:var(--text-muted)">Tgl Masuk: <strong>' + esc(formatDateId(up.tgl)) + '</strong></span>' +
          '<span style="font-size:12.5px;color:var(--text-muted)">Supplier: <strong>' + esc(supLabel) + '</strong></span>' +
          '<span class="va-pill">' + fmtNum(up.totalLines) + ' Transaksi</span>' +
          '<span class="va-pill is-po">' + fmtNum(up.totalQty) + ' PCS Aktual</span>' +
          (up.pics.length ? '<span class="muted" style="font-size:12px">PIC: ' + esc(up.pics.join(', ')) + '</span>' : '') +
          '</div>' +
          '<button type="button" class="btn btn-primary btn-sm" data-va-autofill-group="' + esc(up.plateKey) + '">+ Buat Kedatangan</button>' +
          '</div>' +
          '<div style="padding:8px 14px;font-size:12px;border-bottom:1px solid var(--border);background:var(--bg)">' +
          '<span>' + esc(up.reasonText) + '</span>' +
          (up.existingReceivingId
            ? ' <span class="va-rcv-badge" title="Receiving ID eksisting akan digunakan ulang">' + esc(up.existingReceivingId) + '</span>'
            : '') +
          '</div>' +
          '<div class="table-wrap"><table><thead><tr><th>SKU &amp; Barcode</th><th>Nama Produk</th><th>Lokasi &amp; Exp</th><th>Supplier</th><th class="right">Qty Aktual</th><th>Status &amp; PIC</th><th class="right">Aksi</th></tr></thead><tbody>' +
          up.rows
            .map((r) => {
              const isInv = String(r.reconciliationStatus || '').toLowerCase() === 'investigate';
              return (
                '<tr><td class="mono"><strong>' + esc(r.sku || '-') + '</strong>' + (r.barcode ? '<div class="muted" style="font-size:11px">' + esc(r.barcode) + '</div>' : '') + '</td>' +
                '<td><strong>' + esc(r.nama || '-') + '</strong>' +
                (isInv ? '<div style="margin-top:3px"><span class="badge badge-warn">Perlu Investigasi</span>' + (r.reconciliationNote ? ' <span class="muted" style="font-size:11.5px">' + esc(r.reconciliationNote) + '</span>' : '') + '</div>' : '') +
                '</td>' +
                '<td>' + esc(r.lok || '—') + (r.exp ? '<div class="muted num" style="font-size:11px">Exp ' + esc(r.exp) + '</div>' : '') + '</td>' +
                '<td>' + esc(r.supplier || '—') + '</td>' +
                '<td class="right num"><strong>+' + fmtNum(r.qty) + '</strong></td>' +
                '<td><span class="badge badge-muted">Belum Ada SJ</span><div class="muted" style="font-size:11px;margin-top:2px">' + esc((r.by || '-') + (r.ket ? ' · ' + r.ket : '')) + '</div></td>' +
                '<td class="right" style="white-space:nowrap">' +
                '<button type="button" class="btn btn-sm" data-link-receipt-to-sj="' + esc(r.id) + '">Hubungkan ke SJ</button> ' +
                '<button type="button" class="btn btn-sm" data-review-detail="' + esc(r.id) + '">Detail</button> ' +
                '<button type="button" class="btn btn-sm" data-review-investigate="' + esc(r.id) + '">' + (isInv ? 'Edit Catatan' : 'Investigasi') + '</button> ' +
                '<button type="button" class="btn btn-sm" data-review-ignore="' + esc(r.id) + '">Abaikan</button>' +
                '</td></tr>'
              );
            })
            .join('') +
          '</tbody></table></div></div>';
      }
      html += '</div></div>';
    }

    if (ambiguousGroups.length > 0 || ignoredReceipts.length > 0) {
      html +=
        '<div class="card" style="margin-top:14px">' +
        '<div class="card-header">' +
        '<div><h3 class="card-title">Panel Perlu Pemeriksaan Admin</h3>' +
        '<p class="muted" style="margin:2px 0 0;font-size:12.5px">Transaksi Barang Masuk yang cocok ke lebih dari 1 tujuan atau diabaikan dari rekonsiliasi. Hubungkan ke SJ yang tepat tanpa menduplikasi stok.</p></div>' +
        '<span class="badge badge-warn">' + fmtNum(ambiguousGroups.length) + ' Ambigu</span>' +
        '</div><div class="va-arrival-list">';
      for (const up of ambiguousGroups) {
        html +=
          '<div class="va-sj-block is-ambiguous"><div class="va-sj-head">' +
          '<div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">' +
          '<span class="va-plate-badge">' + esc(up.vehiclePlate) + '</span>' +
          '<span class="badge badge-warn">Perlu Pemeriksaan</span>' +
          '<span style="font-size:12.5px;color:var(--text-muted)">Tgl: <strong>' + esc(formatDateId(up.tgl)) + '</strong></span>' +
          '<span class="va-pill">' + fmtNum(up.totalLines) + ' Transaksi</span>' +
          '<span class="va-pill is-po">' + fmtNum(up.totalQty) + ' PCS</span>' +
          (up.pics.length ? '<span class="muted" style="font-size:12px">PIC: ' + esc(up.pics.join(', ')) + '</span>' : '') +
          '</div>' +
          '<span class="muted" style="font-size:12px">Pilih SJ tujuan per baris</span>' +
          '</div>' +
          '<div style="padding:8px 14px;font-size:12px;border-bottom:1px solid var(--border);background:var(--warn-bg)">' +
          '<span>' + esc(up.reasonText) + '</span>' +
          (up.candidateLabels.length
            ? '<div style="margin-top:4px;display:flex;flex-wrap:wrap;gap:4px">' +
              up.candidateLabels.map((lbl) => '<span class="va-rcv-badge">' + esc(lbl) + '</span>').join('') +
              '</div>'
            : '') +
          '</div>' +
          '<div class="table-wrap"><table><thead><tr><th>SKU &amp; Barcode</th><th>Nama Barang</th><th>Lokasi &amp; Exp</th><th class="right">Qty Aktual</th><th>PIC &amp; Status</th><th class="right">Aksi Pemeriksaan</th></tr></thead><tbody>' +
          up.rows
            .map((r) => {
              const isInv = String(r.reconciliationStatus || '').toLowerCase() === 'investigate';
              return (
                '<tr><td class="mono"><strong>' + esc(r.sku || '-') + '</strong>' + (r.barcode ? '<div class="muted" style="font-size:11px">' + esc(r.barcode) + '</div>' : '') + '</td>' +
                '<td><strong>' + esc(r.nama || '-') + '</strong>' +
                (isInv ? '<div style="margin-top:3px"><span class="badge badge-warn">Perlu Investigasi</span>' + (r.reconciliationNote ? ' <span class="muted" style="font-size:11.5px">' + esc(r.reconciliationNote) + '</span>' : '') + '</div>' : '') +
                '</td>' +
                '<td>' + esc(r.lok || '—') + (r.exp ? '<div class="muted num" style="font-size:11px">Exp ' + esc(r.exp) + '</div>' : '') + '</td>' +
                '<td class="right num"><strong>+' + fmtNum(r.qty) + '</strong></td>' +
                '<td>' + esc((r.by || '-') + (r.ket ? ' · ' + r.ket : '')) + '</td>' +
                '<td class="right" style="white-space:nowrap">' +
                '<button type="button" class="btn btn-primary btn-sm" data-link-receipt-to-sj="' + esc(r.id) + '">Hubungkan ke SJ</button> ' +
                '<button type="button" class="btn btn-sm" data-review-detail="' + esc(r.id) + '">Detail</button> ' +
                '<button type="button" class="btn btn-sm" data-review-investigate="' + esc(r.id) + '">' + (isInv ? 'Edit Catatan' : 'Investigasi') + '</button> ' +
                '<button type="button" class="btn btn-sm" data-review-ignore="' + esc(r.id) + '">Abaikan</button>' +
                '</td></tr>'
              );
            })
            .join('') +
          '</tbody></table></div></div>';
      }
      html += '</div>';
      if (ignoredReceipts.length > 0) {
        html +=
          '<details style="margin-top:12px"><summary class="btn btn-sm">Transaksi Diabaikan dari Rekonsiliasi (' + fmtNum(ignoredReceipts.length) + ')</summary>' +
          '<div class="table-wrap" style="margin-top:8px"><table><thead><tr><th>Tanggal</th><th>Plat</th><th>SKU</th><th>Nama Barang</th><th class="right">Qty</th><th>Catatan / Oleh</th><th class="right">Aksi</th></tr></thead><tbody>' +
          ignoredReceipts
            .slice(0, 60)
            .map(
              (r) =>
                '<tr><td class="mono">' + esc(formatDateId(r.tgl)) + '</td><td class="mono">' + esc(r.vehicle_plate_number || r.noPlat || '—') + '</td><td class="mono">' + esc(r.sku || '-') + '</td><td>' + esc(r.nama || '-') + '</td><td class="right num">+' + fmtNum(r.qty) + '</td><td class="muted" style="font-size:12px">' + esc((r.reconciliationNote || 'Diabaikan') + (r.reconciliationBy ? ' · ' + r.reconciliationBy : '')) + '</td><td class="right"><button type="button" class="btn btn-sm" data-review-restore="' + esc(r.id) + '">Pulihkan</button></td></tr>'
            )
            .join('') +
          '</tbody></table></div></details>';
      }
      html += '</div>';
    }
  }
  html += '</div>';

  // =========================================================================
  // TAB 2: SELESAI (COMPLETED SURAT JALAN ARCHIVE)
  // =========================================================================
  html += '<div data-sj-panel="selesai"' + (suratJalanTab !== 'selesai' ? ' hidden' : '') + '>';
  html +=
    '<div class="card">' +
    '<div class="card-header">' +
    '<div><h2 class="card-title">Surat Jalan Selesai (' + fmtNum(completedArrivalsAll.length) + ')</h2>' +
    '<p class="muted" style="margin:2px 0 0;font-size:12.5px">Seluruh Surat Jalan yang telah selesai divalidasi dan diselesaikan tetap tersimpan aman di sini.</p></div>' +
    '<button type="button" class="btn btn-sm" id="va-done-export-btn">' + iconSvg('download') + '<span>Export Excel</span></button>' +
    '</div>' +
    '<div class="toolbar">' +
    '<div class="search-wrap" style="flex:1;min-width:220px"><input id="va-done-search" type="search" class="input" placeholder="Cari No. SJ, No. PO, SKU, plat, supplier…" value="' + esc(doneSearch) + '" /></div>' +
    '<input id="va-done-from" type="date" class="input filter-date" value="' + esc(doneDateFrom) + '" aria-label="Dari tanggal" />' +
    '<input id="va-done-to" type="date" class="input filter-date" value="' + esc(doneDateTo) + '" aria-label="Sampai tanggal" />' +
    '</div>' +
    buildArrivalCardsHtml(filteredCompleted, {
      allowOperationalActions: false,
      isSuperAdmin,
      emptyTitle: 'Belum ada Surat Jalan selesai yang cocok',
      emptyDesc: 'Surat Jalan yang sudah selesai di-submit atau diselesaikan secara administratif akan tampil di tab ini.',
    }) +
    '</div></div>';

  // =========================================================================
  // TAB 3: RIWAYAT (FULL HISTORICAL LEDGER — SIMPLIFIED FOR ADMIN!)
  // =========================================================================
  html += '<div class="card" data-sj-panel="riwayat"' + (suratJalanTab !== 'riwayat' ? ' hidden' : '') + '>';
  html +=
    '<div class="card-header">' +
    '<div><h2 class="card-title">Riwayat Surat Jalan</h2>' +
    '<p class="muted" style="margin:2px 0 0;font-size:12.5px">Telusuri seluruh riwayat Surat Jalan berdasarkan Nomor SJ, PO, SKU, status, dan rentang tanggal.</p></div>' +
    '<div style="display:flex;gap:6px;flex-wrap:wrap">' +
    '<button type="button" class="btn btn-sm" id="sj-export">' + iconSvg('download') + '<span>Download Excel</span></button>' +
    '<button type="button" class="btn btn-sm" id="sj-recap" aria-expanded="false" aria-controls="sj-daily">Rekap Produk Harian</button>' +
    '</div></div>';

  html +=
    '<div class="seg-group" role="tablist" aria-label="Filter status riwayat" style="margin-bottom:12px">' +
    (Object.entries(historyFilterLabels) as Array<[HistoryQueueFilter, string]>)
      .map(
        ([key, lbl]) =>
          '<button type="button" class="seg-btn' + (historyStatusFilter === key ? ' active' : '') + '" data-sj-status="' + key + '">' + lbl + ' <span></span></button>'
      )
      .join('') +
    '</div>';

  html +=
    '<div class="toolbar">' +
    '<div class="search-wrap" style="flex:1;min-width:220px"><input id="sj-find" class="input" type="search" placeholder="Cari Nomor SJ, Nomor PO, SKU, atau nama barang…" /></div>' +
    '<select id="sj-supplier-filter" class="input filter-select" aria-label="Filter supplier">' +
    '<option value="">Semua Supplier</option>' +
    suppliers.map((sup) => '<option value="' + esc(sup) + '">' + esc(sup) + '</option>').join('') +
    '</select>' +
    '<select id="sj-date-kind" class="input filter-select" aria-label="Jenis tanggal">' +
    '<option value="all">Tanggal SJ atau Masuk</option>' +
    '<option value="sj">Tanggal Surat Jalan</option>' +
    '<option value="receipt">Tanggal Barang Masuk</option>' +
    '</select>' +
    '<input id="sj-date-from" class="input filter-date" type="date" aria-label="Dari tanggal" />' +
    '<input id="sj-date-to" class="input filter-date" type="date" aria-label="Sampai tanggal" />' +
    '</div>' +
    '<div class="table-wrap" id="sj-daily" hidden style="margin-bottom:12px"></div>';
  const missingDocReceipts = receipts.filter((r) => !documentNumber(r));
  if (missingDocReceipts.length) {
    html +=
      '<details style="margin:0 0 12px"><summary class="btn btn-sm">Barang Masuk Tanpa No. Dokumen (' +
      fmtNum(missingDocReceipts.length) +
      ')</summary>' +
      '<div class="table-wrap" style="margin-top:8px"><table><thead><tr><th>Tanggal</th><th>Plat</th><th>SKU</th><th>Barang</th><th>Lokasi</th><th class="right">Qty</th><th>PIC</th></tr></thead><tbody>' +
      [...missingDocReceipts]
        .sort((a, b) => String(b.tgl || '').localeCompare(String(a.tgl || '')))
        .map(
          (row) =>
            '<tr><td class="mono">' +
            esc(row.tgl || '—') +
            '</td><td class="mono">' +
            esc(row.vehicle_plate_number || row.noPlat || '—') +
            '</td><td class="mono">' +
            esc(row.sku || row.barcode || '—') +
            '</td><td>' +
            esc(row.nama || '—') +
            '</td><td>' +
            esc(row.lok || '—') +
            '</td><td class="right num">' +
            fmtNum(row.qty || 0) +
            '</td><td>' +
            esc(row.by || '—') +
            '</td></tr>'
        )
        .join('') +
      '</tbody></table></div></details>';
  }
  html +=
    '<p id="sj-filter-count" class="muted" style="font-size:12.5px;margin:0 0 10px" role="status"></p>' +
    '<div class="table-wrap"><table><thead><tr><th>No. Surat Jalan</th><th>Plat &amp; PO</th><th>Tgl. Surat Jalan</th><th>Tgl. Barang Masuk</th><th>Status</th></tr></thead><tbody>';

  const sortedDocs = [...docs]
    .map(([doc, items]) => ({
      doc,
      items,
      latest: [...(sjDates.get(doc) || []), ...(receiptDates.get(doc) || [])].sort().pop() || '',
    }))
    .sort((a, b) => b.latest.localeCompare(a.latest) || a.doc.localeCompare(b.doc));

  for (const { doc, items } of sortedDocs) {
    const rows = [...items.entries()].sort(
      ([, a], [, b]) => Number(b.expected !== b.received) - Number(a.expected !== a.received)
    );
    const gapCount = rows.filter(([, v]) => v.expected !== v.received).length;
    const supplierMismatch = hasSupplierMismatch(
      registerByDocument.get(doc) || [],
      receiptsByDocument.get(doc) || []
    );
    const matched = !supplierMismatch && rows.every(([, v]) => v.expected > 0 && v.expected === v.received);
    const pending = pendingDocuments.has(doc);
    const documentLines = registerByDocument.get(doc) || [];
    const isForceClosed = documentLines.length > 0 && documentLines.every((r) => r.forceCompleted === true);
    const isMarkedClosed = documentLines.length > 0 && documentLines.every((r) => r.sjCompleted === true);
    const forceLine = isForceClosed ? documentLines[0] : null;
    const compLine = isMarkedClosed ? documentLines[0] : null;
    const isClosedDoc = isForceClosed || isMarkedClosed || (matched && !pending);
    const docSuppliers = [...new Set(documentLines.map((r) => normalizeSupplierName(r.supplier)).filter(Boolean))];
    const plates = [...new Set(documentLines.map((r) => normalizeVehiclePlate(r.vehicle_plate_number || r.noPlat)).filter(Boolean))];
    const pos = [...new Set(documentLines.map((r) => normalizeDocRef(r.poNumber || r.po_delivery_number)).filter(Boolean))];
    const missingRegister = rows.every(([, v]) => !v.expected);
    const hasOverOrExtra = rows.some(([, v]) => v.received > v.expected || !v.expected);
    const noReceiptsYet = !missingRegister && rows.every(([, v]) => !v.received);
    const queueBucket: HistoryQueueFilter = isClosedDoc
      ? 'selesai'
      : missingRegister || supplierMismatch || hasOverOrExtra
        ? 'periksa'
        : noReceiptsYet
          ? 'menunggu'
          : 'proses';

    const statusBadge =
      queueBucket === 'selesai'
        ? '<span class="badge badge-ok">Selesai</span>' +
          (isForceClosed
            ? ' <span class="va-pill">Administratif</span>'
            : compLine?.sjCompletionType === 'WITH_VARIANCE'
              ? ' <span class="badge badge-warn">Dengan Selisih</span>'
              : '')
        : queueBucket === 'periksa'
          ? '<span class="badge badge-err">Perlu Pemeriksaan</span>' +
            (supplierMismatch ? ' <span class="muted" style="font-size:11px">Supplier berbeda</span>' : missingRegister ? ' <span class="muted" style="font-size:11px">Belum ada SJ</span>' : ' <span class="muted" style="font-size:11px">' + gapCount + ' SKU selisih</span>')
          : queueBucket === 'menunggu'
            ? '<span class="badge badge-muted">Menunggu</span>'
            : '<span class="badge badge-info">Proses</span>' + (matched ? ' <span class="badge badge-ok">Cocok</span>' : ' <span class="muted" style="font-size:11px">' + gapCount + ' SKU kurang</span>');

    const docReceivingId =
      extractArrivalIdFromScopedKey(doc) ||
      String(documentLines[0]?.receivingId || documentLines[0]?.arrivalId || '');
    const docBaseKey = extractBaseDatedKey(doc);
    html +=
      '<tr data-sj-doc="' + esc(doc) + '" data-sj-queue="' + queueBucket + '" data-sj-suppliers="' + esc(docSuppliers.join('|')) + '">' +
      '<td><button type="button" class="btn btn-sm" data-sj-detail aria-expanded="false">' + esc(JSON.parse(doc)[0]) + '</button>' +
      (docReceivingId ? '<div class="muted mono" style="font-size:10.5px;margin-top:2px">' + esc(docReceivingId) + '</div>' : '') +
      '</td>' +
      '<td class="mono" style="font-size:12px">' + esc(plates.join(', ') || '—') + (pos.length ? '<div class="muted" style="font-size:11px">PO: ' + esc(pos.join(', ')) + '</div>' : '') + (docSuppliers.length ? '<div class="muted" style="font-size:11px">' + esc(docSuppliers.join(', ')) + '</div>' : '') + '</td>' +
      '<td class="mono">' + displayDates(sjDates.get(doc), '—') + '</td>' +
      '<td class="mono">' + displayDates(receiptDates.get(doc), '—') + '</td>' +
      '<td>' + statusBadge + '</td></tr>' +
      '<tr hidden><td colspan="5" style="background:var(--bg);padding:12px 14px">' +
      (isForceClosed && forceLine
        ? renderForceCompletedBannerHtml({
            type: forceLine.forceCompletedType,
            statusLabel: forceLine.forceCompletedStatusLabel,
            by: forceLine.forceCompletedBy,
            at: forceLine.forceCompletedAt,
            reason: forceLine.forceCompletedReason,
            snapshot: forceLine.forceCompletedSnapshot,
          })
        : isMarkedClosed && compLine?.sjCompletionType === 'WITH_VARIANCE'
          ? renderVarianceCompletedBannerHtml({
              label: compLine.sjCompletionLabel,
              category: compLine.sjCompletionReasonCategory,
              reason: compLine.sjCompletionReason,
              by: compLine.sjCompletedBy,
              at: compLine.sjCompletedAt,
              snapshot: compLine.sjCompletionSnapshot,
            })
          : '') +
      (documentLines.length && !isClosedDoc
        ? '<div class="toolbar" style="margin-bottom:8px"><div style="display:flex;gap:6px;flex-wrap:wrap"><button type="button" class="btn btn-sm" data-sj-edit="' + esc(doc) + '">Edit SJ</button>' +
          '<button type="button" class="btn btn-sm btn-danger" data-sj-delete="' + esc(doc) + '">Hapus SJ</button></div>' +
          '<div style="display:flex;gap:6px;flex-wrap:wrap">' +
          '<button type="button" class="btn ' + (matched ? 'btn-primary ' : '') + 'btn-sm" data-open-complete-sj="' + esc(docBaseKey) + '" data-open-complete-arrival="' + esc(docReceivingId) + '">Selesaikan Penerimaan</button>' +
          (isSuperAdmin ? '<button type="button" class="btn btn-sm btn-force-complete" data-force-complete-sj="' + esc(docBaseKey) + '" data-force-complete-arrival="' + esc(docReceivingId) + '">Selesaikan Administratif</button>' : '') +
          '</div></div>'
        : '') +
      [...new Set(documentLines.filter((r) => r.created_by).map((r) => String(r.created_by)))]
        .map((name) => '<p class="muted" style="margin:0 0 6px;font-size:12px">Admin penginput: <strong>' + esc(name) + '</strong></p>')
        .join('') +
      [...new Set(documentLines.filter((r) => r.ket).map((r) => String(r.ket)))]
        .map((note) => '<p class="muted" style="margin:0 0 8px;font-size:12px;white-space:pre-wrap">Keterangan: ' + esc(note) + '</p>')
        .join('') +
      '<div class="table-wrap"><table><thead><tr><th>SKU</th><th>Nama Barang</th><th class="right">Qty SJ</th><th class="right">Qty Aktual</th><th class="right">Selisih</th></tr></thead><tbody>' +
      rows
        .map(
          ([sku, v]) =>
            '<tr data-sj-item><td class="mono">' + esc(sku) + '</td><td>' + esc(v.nama) + documentLines.filter(r => normSku(r.sku || r.barcode) === sku && r.productNote).map(r => '<div style="white-space:pre-wrap;overflow-wrap:anywhere">' + esc((r.poNumber || r.po_delivery_number || 'Ket.') + ' · ' + r.productNote) + '</div>').join('') + '</td><td class="right num">' + fmtNum(v.expected) + '</td><td class="right num">' + fmtNum(v.received) + '</td><td class="right num">' + (v.received > v.expected ? '+' : '') + fmtNum(v.received - v.expected) + '</td></tr>'
        )
        .join('') +
      '</tbody></table></div></td></tr>';
  }
  const sjAuditLogs = (Array.isArray(d.auditLogs) ? d.auditLogs : [])
    .filter((a: any) => a && String(a.module || '').toUpperCase() === 'SURAT_JALAN')
    .slice()
    .reverse()
    .slice(0, 60);
  html += '</tbody></table></div>';
  if (sjAuditLogs.length > 0) {
    html +=
      '<details style="margin-top:14px"><summary class="btn btn-sm">Audit Log Surat Jalan (' + fmtNum(sjAuditLogs.length) + ' terbaru)</summary>' +
      '<div class="table-wrap" style="margin-top:8px"><table><thead><tr><th>Waktu (WIB)</th><th>Aksi</th><th>Dokumen / Ref</th><th>Pengguna</th><th>Ringkasan</th></tr></thead><tbody>' +
      sjAuditLogs
        .map(
          (a: any) =>
            '<tr><td class="mono" style="white-space:nowrap">' + esc(a.timestamp_wib || a.created_at || '—') + '</td>' +
            '<td><span class="va-pill">' + esc(a.action || '-') + '</span></td>' +
            '<td class="mono">' + esc(a.entity_label || a.entity_id || '—') + '</td>' +
            '<td>' + esc(a.actor || a.actor_email || '—') + (a.actor_role ? ' <span class="muted">(' + esc(a.actor_role) + ')</span>' : '') + '</td>' +
            '<td>' + esc(a.summary || '—') + '</td></tr>'
        )
        .join('') +
      '</tbody></table></div></details>';
  }
  html += '</div>';

  root.innerHTML = html;
  (root as HTMLElement).querySelectorAll<HTMLButtonElement>('[data-note-line]').forEach(button => {
    const id = button.dataset.noteLine;
    const original = register.find(r => r.id === id);
    const previous = String(original?.productNote || '');
    button.onclick = async () => {
      if (!original || !id || warehouse !== appState.W.cur || !['admin','super_admin'].includes(getEffectiveRole())) return;
      const input = button.closest('details')?.querySelector('textarea');
      if (!input) return;
      const note = input.value.trim().slice(0,500);
      if (note === previous) return showToast('Keterangan belum berubah.', 'warn');
      if (!note) {
        const ok = await confirmActionModal({
          title: 'Hapus Keterangan Produk',
          message: 'Hapus keterangan untuk SKU ' + original.sku + ' (' + (original.nama || original.sku) + ')?',
          impact: 'Saldo stok dan Qty Surat Jalan tidak berubah. Perubahan tercatat di Audit Log.',
          confirmLabel: 'Ya, Hapus',
          danger: true,
        });
        if (!ok) return;
      }
      const data = curData();
      const row = filterActiveRecords(data.inboundRegister).find(r => r.id === id);
      if (!row || row.forceCompleted || row.sku !== original.sku || String(row.productNote || '') !== previous)
        return showToast('Data berubah. Buka ulang detail SJ.', 'warn');
      const before = {...row};
      if (note) row.productNote = note;
      else delete row.productNote;
      stampUpdateMetadata(row,before);
      recordAuditEvent(data,{module:'SURAT_JALAN',action:'UPDATE_PRODUCT_NOTE',entityId:id,
        entityLabel:row.noDoc + ' · ' + row.sku,summary:(note ? 'Simpan' : 'Hapus') + ' keterangan produk ' + row.sku,before,after:row});
      writeWarehouseData(warehouse,data);
      renderApp();
      showToast(note ? 'Keterangan produk disimpan.' : 'Keterangan produk dihapus.', 'ok');
    };
  });
  if (warehouse === 'gp1') {
    const savePackingInline = async (id: string, remove: boolean, triggerBtn?: HTMLButtonElement) => {
      const original = register.find(r => r.id === id);
      if (!original || appState.W.cur !== warehouse || !['admin','super_admin'].includes(getEffectiveRole())) return;
      const snapshot = JSON.stringify(original);
      const labelTxt = original.noDoc + ' · ' + original.sku + ' · ' + original.nama;
      const inp = (root as HTMLElement).querySelector<HTMLInputElement>('[data-pack-input="' + CSS.escape(id) + '"]');
      const rawStr = remove ? '0' : String(inp?.value ?? '').trim();
      const qty = rawStr === '' ? 0 : Number(rawStr);
      const isClearing = remove || (rawStr === '0' && Boolean(original.gp1Packing));
      if (!isClearing && (!/^\d+$/.test(rawStr) || !Number.isSafeInteger(qty) || qty < 1)) {
        showToast('Isi nominal Packingan (PCS) berupa bilangan bulat positif.', 'warn');
        inp?.focus();
        return;
      }
      if (!isClearing && qty === original.gp1Packing?.qty) {
        showToast('Nominal Packingan belum berubah.', 'info');
        return;
      }
      if (isClearing) {
        const ok = await confirmActionModal({
          title: 'Hapus Catatan Packingan GP1',
          message: 'Hapus catatan Packingan (' + fmtNum(original.gp1Packing?.qty || 0) + ' PCS) pada ' + labelTxt + '?',
          impact: 'Saldo stok storage tidak berubah. Perubahan tercatat di Audit Log.',
          impactTone: 'warn',
          confirmLabel: 'Hapus Packingan',
          danger: true,
        });
        if (!ok) return;
      }
      if (triggerBtn) triggerBtn.disabled = true;
      const data = curData();
      const row = filterActiveRecords(data.inboundRegister).find(r => r.id === id);
      if (!row || JSON.stringify(row) !== snapshot || row.forceCompleted || row.gp1Packing?.done) {
        if (triggerBtn) triggerBtn.disabled = false;
        showToast('SJ berubah atau sudah selesai. Muat ulang detail.', 'warn');
        return;
      }
      const actor = String(window.__sgpCloud?.getUser?.()?.displayName || appState.W.user || 'Admin');
      const before = {...row};
      if (isClearing) delete row.gp1Packing;
      else row.gp1Packing = {qty,by:actor,at:formatWibDateTime(),done:false};
      stampUpdateMetadata(row,before,{actor});
      recordAuditEvent(data,{module:'SURAT_JALAN',action:isClearing?'DELETE_PACKING':'SAVE_PACKING',entityId:row.id,entityLabel:labelTxt,
        actor,summary:'Packingan GP1 ' + labelTxt + ' · ' + (before.gp1Packing?.qty || 0) + ' → ' + (isClearing ? 0 : qty) + ' PCS',before,after:row});
      writeWarehouseData(warehouse,data);
      renderApp();
      showToast(isClearing ? 'Packingan dihapus (saldo storage tidak berubah).' : 'Packingan ' + fmtNum(qty) + ' PCS disimpan (saldo storage tidak berubah).', 'ok');
    };

    (root as HTMLElement).querySelectorAll<HTMLButtonElement>('[data-pack-save]').forEach(button => {
      const id = button.dataset.packSave || '';
      button.onclick = () => { if (id) void savePackingInline(id, false, button); };
    });
    (root as HTMLElement).querySelectorAll<HTMLInputElement>('[data-pack-input]').forEach(inp => {
      const id = inp.dataset.packInput || '';
      inp.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          if (id) void savePackingInline(id, false);
        }
      });
    });
    (root as HTMLElement).querySelectorAll<HTMLButtonElement>('[data-pack-remove]').forEach(button => {
      const id = button.dataset.packRemove || '';
      button.onclick = () => { if (id) void savePackingInline(id, true, button); };
    });
  }
  (root as HTMLElement).querySelectorAll<HTMLButtonElement>('[data-pick-receipt]').forEach(button => {
    button.onclick = () => openReceiptPicker(warehouse, button.dataset.pickReceipt!, button);
  });
  (root as HTMLElement).querySelectorAll<HTMLButtonElement>('[data-link-receipt-to-sj]').forEach(button => {
    button.onclick = () => openTargetLinePickerForReceipt(warehouse, button.dataset.linkReceiptToSj!, button);
  });
  (root as HTMLElement).querySelectorAll<HTMLButtonElement>('[data-review-detail]').forEach((button) => {
    button.onclick = () => {
      const rid = button.dataset.reviewDetail || '';
      const row = filterActiveRecords(curData().masuk).find((r: any) => String(r.id) === String(rid));
      if (row) openTransactionDetailModal(row, { moduleLabel: 'BARANG MASUK' });
    };
  });
  const submitReceiptReview = async (
    receiptId: string,
    status: 'ignored' | 'investigate' | 'open',
    note: string
  ) => {
    const actor = String(window.__sgpCloud?.getUser?.()?.displayName || appState.masukAdminName || appState.W.user || 'Admin');
    const resp = await fetch('/api/surat-jalan/receipt-review', {
      method: 'POST',
      credentials: 'include',
      headers: buildSuperAdminHeaders(true),
      body: JSON.stringify({
        warehouseId: warehouse,
        receiptId,
        status,
        note,
        actorName: actor,
        idempotencyKey: 'rev_' + status + '_' + receiptId + '_' + Date.now(),
      }),
    });
    const json = await resp.json().catch(() => ({}));
    if (!resp.ok || !json?.ok) {
      throw new Error(String(json?.error || 'Gagal memperbarui status pemeriksaan.'));
    }
    try { await pullSharedWarehouseState(true); } catch { /* SSE fallback */ }
    renderApp();
    showToast(
      status === 'ignored'
        ? 'Transaksi diabaikan dari rekonsiliasi SJ (stok tidak berubah).'
        : status === 'investigate'
          ? 'Catatan investigasi disimpan.'
          : 'Transaksi dipulihkan ke panel pemeriksaan.',
      'ok'
    );
  };
  (root as HTMLElement).querySelectorAll<HTMLButtonElement>('[data-review-investigate]').forEach((btn) => {
    btn.onclick = () => {
      const rid = btn.dataset.reviewInvestigate || '';
      const row = filterActiveRecords(curData().masuk).find((r: any) => String(r.id) === String(rid));
      if (!rid || !row) return;
      openInlineFormPanel({
        anchor: btn,
        fallbackContainer: root,
        groupScope: btn.closest('.card') || root,
        panelKey: 'review-inv-' + rid,
        mode: 'table-row',
        tone: 'warn',
        title: 'Catatan Investigasi SKU',
        subtitle: 'Tandai transaksi Barang Masuk ini untuk penelusuran Admin sebelum dihubungkan ke Surat Jalan.',
        metaItems: [
          { label: 'SKU', value: String(row.sku || '-'), mono: true },
          { label: 'Nama Produk', value: String(row.nama || '-') },
          { label: 'Qty Aktual', value: '+' + fmtNum(row.qty || 0) + ' PCS', mono: true },
          { label: 'Plat / Tgl', value: String(row.vehicle_plate_number || row.noPlat || '—') + ' · ' + formatDateId(row.tgl || ''), mono: true },
        ],
        impact: 'Menyimpan catatan investigasi tidak mengubah saldo stok dan tercatat otomatis di Audit Log.',
        fieldLabel: 'Alasan / Catatan Investigasi (min. 3 karakter)',
        fieldType: 'textarea',
        placeholder: 'Contoh: Plat berbeda dari dokumen SJ, sedang konfirmasi dengan PIC bongkar…',
        initialValue: String(row.reconciliationNote || ''),
        required: true,
        minLength: 3,
        maxLength: 500,
        confirmLabel: 'Simpan Catatan',
        onSubmit: async (note) => {
          await submitReceiptReview(rid, 'investigate', note);
        },
      });
    };
  });
  (root as HTMLElement).querySelectorAll<HTMLButtonElement>('[data-review-ignore]').forEach((btn) => {
    btn.onclick = () => {
      const rid = btn.dataset.reviewIgnore || '';
      const row = filterActiveRecords(curData().masuk).find((r: any) => String(r.id) === String(rid));
      if (!rid || !row) return;
      openInlineFormPanel({
        anchor: btn,
        fallbackContainer: root,
        groupScope: btn.closest('.card') || root,
        panelKey: 'review-ign-' + rid,
        mode: 'table-row',
        tone: 'warn',
        title: 'Abaikan Transaksi dari Rekonsiliasi SJ',
        subtitle: 'Keluarkan transaksi ini dari daftar antrean pemeriksaan Surat Jalan.',
        metaItems: [
          { label: 'SKU', value: String(row.sku || '-'), mono: true },
          { label: 'Nama Produk', value: String(row.nama || '-') },
          { label: 'Qty Aktual', value: '+' + fmtNum(row.qty || 0) + ' PCS', mono: true },
        ],
        impact: 'Stok gudang tetap utuh dan transaksi tetap tersimpan di histori. Anda dapat memulihkannya kapan saja lewat drawer Transaksi Diabaikan.',
        impactTone: 'warn',
        fieldLabel: 'Alasan Diabaikan (opsional)',
        fieldType: 'textarea',
        placeholder: 'Contoh: Retur internal / bukan pengiriman Surat Jalan supplier…',
        initialValue: String(row.reconciliationNote || ''),
        required: false,
        maxLength: 500,
        confirmLabel: 'Konfirmasi Abaikan',
        onSubmit: async (note) => {
          await submitReceiptReview(rid, 'ignored', note);
        },
      });
    };
  });
  (root as HTMLElement).querySelectorAll<HTMLButtonElement>('[data-review-restore]').forEach((btn) => {
    btn.onclick = async () => {
      const rid = btn.dataset.reviewRestore || '';
      if (!rid) return;
      btn.disabled = true;
      btn.textContent = 'Memulihkan…';
      try {
        await submitReceiptReview(rid, 'open', '');
      } catch (err: any) {
        showToast(String(err?.message || 'Gagal memulihkan transaksi.'), 'warn');
        btn.disabled = false;
        btn.textContent = 'Pulihkan';
      }
    };
  });
  (root as HTMLElement).querySelectorAll<HTMLButtonElement>('[data-kpi-status]').forEach((btn) => {
    btn.onclick = () => {
      const targetStatus = btn.dataset.kpiStatus || 'all';
      activeStatusFilter = activeStatusFilter === targetStatus ? 'all' : targetStatus;
      renderApp();
    };
  });
  (root as HTMLElement).querySelectorAll<HTMLButtonElement>('[data-kpi-tab]').forEach((btn) => {
    btn.onclick = () => {
      suratJalanTab = (btn.dataset.kpiTab || 'selesai') as SuratJalanTab;
      renderApp();
    };
  });

  // =========================================================================
  // TAB & FORM TOGGLE HANDLERS
  // =========================================================================
  function switchTab(next: SuratJalanTab) {
    suratJalanTab = next;
    renderApp();
  }

  (root as HTMLElement).querySelectorAll<HTMLButtonElement>('[data-sj-tab]').forEach((btn) => {
    btn.onclick = () => switchTab((btn.dataset.sjTab || 'aktif') as SuratJalanTab);
  });

  const toggleCreateBtn = (root as HTMLElement).querySelector<HTMLButtonElement>('#va-toggle-create-btn');
  if (toggleCreateBtn) {
    toggleCreateBtn.onclick = () => {
      showCreateForm = !showCreateForm;
      if (showCreateForm) autoFillState = null;
      if (!showCreateForm) builderState = createEmptyBuilderState();
      renderApp();
    };
  }
  const jumpCreateBtn = (root as HTMLElement).querySelector<HTMLButtonElement>('#va-jump-create-btn');
  if (jumpCreateBtn) {
    jumpCreateBtn.onclick = () => {
      builderState = createEmptyBuilderState();
      autoFillState = null;
      showCreateForm = true;
      suratJalanTab = 'aktif';
      renderApp();
    };
  }

  // =========================================================================
  // NORMAL OPERATIONAL SUBMIT DONE (SCOPED BY RECEIVING ID / ARRIVAL KEY)
  // =========================================================================
  function submitDone(selected: string[], arrivalScopeKey?: string) {
    if (warehouse !== appState.W.cur) return;
    const data = curData();
    const activeReg = filterActiveRecords(data.inboundRegister);
    const resolve = receiptKeyFor(activeReg);
    const freshArrivals = buildVehicleArrivals(data.inboundRegister, data.masuk);
    const activeMasukById = new Map(filterActiveRecords(data.masuk).map((r) => [String(r.id), r]));
    const cleanScope = String(arrivalScopeKey || '').trim();
    const approvals: Array<{
      doc: string;
      header: any;
      targets: any[];
      plateMatchedIds: Set<string>;
      lineMetaByReceiptId: Map<string, { sjNumber: string; poNumber: string; arrivalId: string; inboundLineId: string }>;
    }> = [];
    const selectedSet = new Set(selected.map(extractBaseDatedKey));
    const registerByDoc = new Map<string, any[]>();
    const receiptByDoc = new Map<string, any[]>();
    const plateMatchedByDoc = new Map<
      string,
      { rows: any[]; ids: Set<string>; meta: Map<string, { sjNumber: string; poNumber: string; arrivalId: string; inboundLineId: string }> }
    >();

    for (const row of activeReg) {
      const doc = datedKey(row);
      if (!selectedSet.has(doc)) continue;
      if (cleanScope && getArrivalGroupKey(row) !== cleanScope) continue;
      const lines = registerByDoc.get(doc) || [];
      lines.push(row);
      registerByDoc.set(doc, lines);
    }
    for (const row of [...filterActiveRecords(data.masuk), ...packingReceipts(activeReg)]) {
      const doc = resolve(row);
      if (!selectedSet.has(doc)) continue;
      if (cleanScope) {
        const rArr = String(row.arrivalId || row.receivingId || '').trim();
        if (rArr && rArr !== cleanScope) continue;
      }
      const lines = receiptByDoc.get(doc) || [];
      lines.push(row);
      receiptByDoc.set(doc, lines);
    }

    for (const arr of freshArrivals) {
      if (cleanScope && arr.arrivalKey !== cleanScope) continue;
      for (const sj of arr.sjs) {
        if (!selectedSet.has(sj.datedDocKey)) continue;
        const existingDocRows = receiptByDoc.get(sj.datedDocKey) || [];
        const existingIds = new Set(existingDocRows.map((r) => String(r.id)));
        const bucket = plateMatchedByDoc.get(sj.datedDocKey) || { rows: [], ids: new Set<string>(), meta: new Map() };
        for (const po of sj.pos) {
          for (const ln of po.lines) {
            for (const rec of ln.receipts) {
              const isSplitAlloc = Boolean(rec._allocatedFromId);
              const rid = String(rec._allocatedFromId || rec.id || '');
              if (!rid || existingIds.has(rid) || bucket.ids.has(rid)) continue;
              const realRow = activeMasukById.get(rid);
              if (!realRow || documentNumber(realRow)) continue;
              bucket.ids.add(rid);
              bucket.rows.push(realRow);
              bucket.meta.set(rid, {
                sjNumber: sj.sjNumber,
                poNumber: isSplitAlloc ? '' : po.poNumber,
                arrivalId: arr.arrivalId || arr.receivingId || '',
                inboundLineId: isSplitAlloc ? '' : ln.lineId,
              });
            }
          }
        }
        plateMatchedByDoc.set(sj.datedDocKey, bucket);
      }
    }

    for (const doc of selectedSet) {
      const registerRows = registerByDoc.get(doc) || [];
      const pm = plateMatchedByDoc.get(doc);
      const receiptRows = [...(receiptByDoc.get(doc) || []), ...(pm ? pm.rows : [])];
      const targets = receiptRows.filter((row) => !isMasukAncanthoDone(row));
      const expectedBySku = new Map<string, number>();
      const actualBySku = new Map<string, number>();
      for (const r of registerRows) {
        const sku = normSku(r.sku || r.barcode);
        if (sku) expectedBySku.set(sku, (expectedBySku.get(sku) || 0) + Number(r.qty || 0));
      }
      for (const r of receiptRows) {
        const sku = normSku(r.sku || r.barcode);
        if (sku) actualBySku.set(sku, (actualBySku.get(sku) || 0) + Number(r.qty || 0));
      }
      const allSkusMatched =
        expectedBySku.size > 0 &&
        expectedBySku.size === actualBySku.size &&
        [...expectedBySku.entries()].every(([sku, qty]) => qty > 0 && actualBySku.get(sku) === qty);
      if (!allSkusMatched || !registerRows[0] || !targets.length || hasSupplierMismatch(registerRows, receiptRows)) {
        showToast('Periksa kembali qty, supplier, atau status ' + label(doc) + ' sebelum Selesaikan Penerimaan.', 'warn');
        return;
      }
      approvals.push({
        doc,
        header: registerRows[0],
        targets,
        plateMatchedIds: pm ? pm.ids : new Set(),
        lineMetaByReceiptId: pm ? pm.meta : new Map(),
      });
    }
    if (!approvals.length) return;
    const actor = appState.masukAdminName || appState.W.user;
    for (const { doc, header, targets, plateMatchedIds, lineMetaByReceiptId } of approvals) {
      for (const row of targets) {
        const before = { ...row };
        if (row.packingLine) {
          const source = activeReg.find(r => r.id === row.packingLine)!;
          const previous = {...source};
          source.gp1Packing = {...source.gp1Packing,done:true};
          stampUpdateMetadata(source,previous,{actor});
          continue;
        }
        const linkedMeta = plateMatchedIds.has(String(row.id)) ? lineMetaByReceiptId.get(String(row.id)) : undefined;
        Object.assign(row, {
          ...(linkedMeta
            ? {
                noDoc: documentNumber(header),
                sjNumber: linkedMeta.sjNumber,
                ...(linkedMeta.poNumber ? { poNumber: linkedMeta.poNumber } : {}),
                arrivalId: linkedMeta.arrivalId,
                ...(linkedMeta.inboundLineId ? { inboundLineId: linkedMeta.inboundLineId } : {}),
              }
            : {}),
          inboundQty: row.qty,
          sjApprovalDocument: documentNumber(header),
          sjApprovalDate: header.tgl,
          ancanthoDone: true,
          ancanthoBy: actor,
          ancanthoAt: formatWibDateTime(),
          supplier: header.supplier,
          vehicle_plate_number: header.vehicle_plate_number,
          noPlat: header.vehicle_plate_number,
          driver_name: header.driver_name,
          driver: header.driver_name,
          po_delivery_number: row.po_delivery_number || linkedMeta?.poNumber || header.po_delivery_number,
        });
        stampUpdateMetadata(row, before, { actor });
      }
      recordAuditEvent(data, {
        module: 'SURAT_JALAN',
        action: 'SUBMIT_DONE',
        entityId: doc,
        entityLabel: doc,
        actor,
        summary: 'Submit Selesai dokumen ' + label(doc),
        after: { ids: targets.map((row) => row.id) },
      });
    }
    writeWarehouseData(warehouse, data);
    renderApp();
    showToast(approvals.length + ' dokumen Surat Jalan ditandai Selesai', 'ok');
  }

  (root as HTMLElement).querySelectorAll<HTMLButtonElement>('[data-done]').forEach((button) => {
    button.onclick = () => {
      if (button.dataset.done) submitDone([button.dataset.done], button.dataset.doneArrival || '');
    };
  });

  // =========================================================================
  // ADMIN & SUPER ADMIN: ATOMIC SELESAIKAN PENERIMAAN (NORMAL + CONFIRMED VARIANCE)
  // =========================================================================
  function buildSuperAdminHeaders(withJson = false): Record<string, string> {
    const h: Record<string, string> = {};
    if (withJson) h['Content-Type'] = 'application/json';
    if (appState.appAuthToken) h['X-App-Auth'] = appState.appAuthToken;
    if (appState.pinSessionToken) h['X-Pin-Token'] = appState.pinSessionToken;
    return h;
  }

  async function openCompleteReceivingDialog(docKey: string, arrivalId?: string, triggerEl?: HTMLElement | null) {
    if (!['admin', 'super_admin'].includes(getEffectiveRole())) {
      showToast('Anda tidak memiliki izin menyelesaikan Surat Jalan.', 'warn');
      return;
    }
    const cleanArrivalId = String(arrivalId || '').trim();
    const anchorBlock =
      triggerEl?.closest<HTMLElement>('.va-sj-block') ||
      triggerEl?.closest<HTMLElement>('td') ||
      triggerEl?.closest<HTMLElement>('.va-arrival-body') ||
      null;
    const mounted = mountInlineContainer({
      anchor: anchorBlock,
      fallbackContainer: root,
      groupScope: root,
      panelKey: 'sj-complete-' + docKey + '-' + cleanArrivalId,
      mode: 'block',
      toggleIfOpen: true,
    });
    if (!mounted) return;
    const dialog = mounted.panel;
    const closePanel = mounted.close;
    const setLoading = () => {
      dialog.innerHTML =
        '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:10px">' +
        '<h3 class="app-inline-title">Selesaikan Penerimaan</h3>' +
        '<button type="button" class="btn btn-sm" data-cmp-close>Tutup</button>' +
        '</div>' +
        '<p class="muted" style="margin:8px 0">Memeriksa rekonsiliasi Surat Jalan &amp; Barang Masuk di server…</p>';
      dialog.querySelector<HTMLButtonElement>('[data-cmp-close]')!.onclick = () => closePanel();
    };
    setLoading();

    const loadPreview = async (): Promise<SuratJalanCompletionInspection | null> => {
      try {
        const qsParams: Record<string, string> = { warehouseId: warehouse, docKey };
        if (cleanArrivalId) qsParams.arrivalId = cleanArrivalId;
        const resp = await fetch('/api/surat-jalan/complete/preview?' + new URLSearchParams(qsParams).toString(), {
          method: 'GET',
          credentials: 'include',
          headers: buildSuperAdminHeaders(false),
        });
        const json = await resp.json().catch(() => ({}));
        if (!resp.ok || !json?.ok || !json?.inspection) {
          dialog.innerHTML =
            '<h2 style="margin:0 0 8px;font-size:17px">Selesaikan Penerimaan</h2>' +
            '<div class="inline-alert warn">' + esc(String(json?.error || 'Gagal memeriksa dokumen (HTTP ' + resp.status + ').')) + '</div>' +
            '<div style="display:flex;justify-content:flex-end;margin-top:12px"><button type="button" class="btn" data-cmp-close>Tutup</button></div>';
          dialog.querySelector<HTMLButtonElement>('[data-cmp-close]')!.onclick = () => closePanel();
          return null;
        }
        return json.inspection as SuratJalanCompletionInspection;
      } catch {
        dialog.innerHTML =
          '<h3 class="app-inline-title" style="margin-bottom:8px">Selesaikan Penerimaan</h3>' +
          '<div class="inline-alert warn">Gagal terhubung ke server. Periksa koneksi lalu coba lagi.</div>' +
          '<div style="display:flex;justify-content:flex-end;margin-top:12px"><button type="button" class="btn" data-cmp-close>Tutup</button></div>';
        dialog.querySelector<HTMLButtonElement>('[data-cmp-close]')!.onclick = () => closePanel();
        return null;
      }
    };

    const renderInspectionModal = (inspection: SuratJalanCompletionInspection) => {
      const signedInUser = window.__sgpCloud?.getUser?.();
      const actorName =
        String((signedInUser && signedInUser.displayName) || appState.masukAdminName || appState.W.user || '').trim() ||
        'Admin Gudang';

      if (inspection.alreadyClosed) {
        dialog.innerHTML =
          '<h3 class="app-inline-title" style="margin-bottom:8px">Surat Jalan Sudah Selesai</h3>' +
          '<p class="muted">Dokumen <strong>' + esc(inspection.sjNumber) + '</strong> sudah berstatus <strong>' + esc(inspection.alreadyClosedLabel || 'Selesai') + '</strong>' +
          (inspection.alreadyClosedBy ? ' oleh <strong>' + esc(inspection.alreadyClosedBy) + '</strong>' : '') +
          (inspection.alreadyClosedAt ? ' pada <span class="mono">' + esc(inspection.alreadyClosedAt) + ' WIB</span>' : '') +
          '.</p>' +
          '<div style="display:flex;justify-content:flex-end;margin-top:12px"><button type="button" class="btn btn-primary" data-cmp-close>Tutup</button></div>';
        dialog.querySelector<HTMLButtonElement>('[data-cmp-close]')!.onclick = () => closePanel();
        return;
      }

      const selCls = inspection.selisih === 0 ? 'va-diff-ok' : inspection.selisih < 0 ? 'va-diff-neg' : 'va-diff-pos';
      const selStr = (inspection.selisih > 0 ? '+' : '') + fmtNum(inspection.selisih);

      const blockersHtml = inspection.blockers.length
        ? '<div class="inline-alert warn" style="margin:0 0 10px">' +
          '<strong>Belum Dapat Diselesaikan (' + fmtNum(inspection.blockers.length) + ' kendala):</strong>' +
          '<ul style="margin:6px 0 0 18px;font-size:12.5px">' +
          inspection.blockers
            .map((b) => '<li><strong>' + esc(b.message) + '</strong><div class="muted">' + esc(b.actionHint) + '</div></li>')
            .join('') +
          '</ul></div>'
        : '';

      const warningsHtml = inspection.warnings.length
        ? inspection.warnings
            .map((w) => '<div class="inline-alert info" style="margin:0 0 8px;font-size:12.5px">' + esc(w) + '</div>')
            .join('')
        : '';

      const suggestedHtml = inspection.suggestedReceipts.length
        ? '<div class="sj-fc-banner" style="margin:10px 0">' +
          '<div class="sj-fc-banner-title">Barang Sudah Tercatat di Barang Masuk (' + fmtNum(inspection.suggestedReceipts.length) + ' transaksi belum tertaut)</div>' +
          '<div style="margin-bottom:6px">Gunakan transaksi Barang Masuk di bawah untuk menyelesaikan Surat Jalan tanpa menambah stok baru:</div>' +
          '<div class="table-wrap" style="max-height:160px;overflow:auto"><table><thead><tr><th>Tanggal</th><th>Plat</th><th>SKU</th><th class="right">Qty</th><th>Kecocokan</th><th class="right">Aksi</th></tr></thead><tbody>' +
          inspection.suggestedReceipts
            .slice(0, 12)
            .map(
              (s) =>
                '<tr><td class="mono">' + esc(formatDateId(s.tgl)) + '</td><td class="mono">' + esc(s.vehiclePlate || '—') + '</td><td class="mono"><strong>' + esc(s.sku) + '</strong></td><td class="right num"><strong>+' + fmtNum(s.qty) + '</strong></td><td class="muted" style="font-size:11.5px">' + esc(s.matchHint) + '</td><td class="right"><button type="button" class="btn btn-primary btn-sm" data-cmp-link-id="' + esc(s.id) + '" data-cmp-link-line="' + esc(s.targetLineId) + '">Gunakan</button></td></tr>'
            )
            .join('') +
          '</tbody></table></div></div>'
        : '';

      const extraHtml = inspection.unmatchedExtraReceipts.length
        ? '<div class="sj-fc-banner is-warn" style="margin:10px 0">' +
          '<div class="sj-fc-banner-title">Anomali: SKU Tambahan Di Luar Dokumen SJ (' + fmtNum(inspection.unmatchedExtraReceipts.length) + ')</div>' +
          '<div class="table-wrap" style="max-height:140px;overflow:auto"><table><thead><tr><th>SKU</th><th>Nama Barang</th><th class="right">Qty</th><th>PIC</th></tr></thead><tbody>' +
          inspection.unmatchedExtraReceipts
            .map((e) => '<tr><td class="mono">' + esc(e.sku) + '</td><td>' + esc(e.nama) + '</td><td class="right num">+' + fmtNum(e.qty) + '</td><td>' + esc(e.by || '—') + '</td></tr>')
            .join('') +
          '</tbody></table></div></div>'
        : '';

      const linesHtml =
        '<div class="table-wrap" style="max-height:200px;overflow:auto;margin:10px 0"><table><thead><tr><th>PO</th><th>SKU</th><th>Nama Barang</th><th class="right">Qty SJ</th>' +
        (warehouse === 'gp1' ? '<th class="right">Storage</th><th class="right">Packingan</th>' : '') +
        '<th class="right">Qty Aktual</th><th class="right">Selisih</th><th>Status</th></tr></thead><tbody>' +
        inspection.lines
          .map((ln) => {
            const cls = ln.selisih === 0 ? 'va-diff-ok' : ln.selisih < 0 ? 'va-diff-neg' : 'va-diff-pos';
            const stLbl =
              ln.status === 'SESUAI'
                ? '<span class="badge badge-ok">Sesuai</span>'
                : ln.status === 'PARSIAL'
                  ? '<span class="badge badge-info">Parsial</span>'
                  : ln.status === 'LEBIH'
                    ? '<span class="badge badge-err">Lebih</span>'
                    : '<span class="badge badge-muted">Belum Diterima</span>';
            return (
              '<tr><td class="mono">' + esc(ln.poNumber) + '</td><td class="mono">' + esc(ln.sku) + '</td><td>' + esc(ln.nama) + '</td><td class="right num">' + fmtNum(ln.qtySj) + '</td>' +
              (warehouse === 'gp1' ? '<td class="right num">' + fmtNum(ln.qtyStorage) + '</td><td class="right num">' + fmtNum(ln.qtyPackingan) + '</td>' : '') +
              '<td class="right num"><strong>' + fmtNum(ln.qtyAktual) + '</strong></td><td class="right num"><span class="' + cls + '">' + (ln.selisih > 0 ? '+' : '') + fmtNum(ln.selisih) + '</span></td><td>' + stLbl + '</td></tr>'
            );
          })
          .join('') +
        '</tbody></table></div>';

      dialog.innerHTML =
        '<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;margin-bottom:10px">' +
        '<div><h2 style="margin:0;font-size:17px">Selesaikan Penerimaan — ' + esc(inspection.sjNumber) + '</h2>' +
        '<div class="muted" style="font-size:12.5px;margin-top:2px">' + esc(inspection.receivingId) + ' · Plat <strong class="mono">' + esc(inspection.vehiclePlate || '—') + '</strong> · ' + esc(inspection.supplier || '—') + ' · PO: <strong class="mono">' + esc(inspection.poNumbers.join(', ') || '—') + '</strong></div></div>' +
        '<button type="button" class="btn btn-sm" data-cmp-close>Batal</button>' +
        '</div>' +
        '<div class="sj-fc-qty-grid">' +
        '<div class="sj-fc-qty-box"><label>SKU Dokumen</label><strong>' + fmtNum(inspection.totalSku) + '</strong><span class="muted" style="font-size:11px">Sesuai ' + fmtNum(inspection.matchedSku) + ' · Kurang ' + fmtNum(inspection.shortSku) + ' · Lebih ' + fmtNum(inspection.overSku) + ' · Belum ' + fmtNum(inspection.unreceivedSku) + '</span></div>' +
        '<div class="sj-fc-qty-box"><label>Qty Dokumen (SJ)</label><strong>' + fmtNum(inspection.qtySj) + '</strong></div>' +
        '<div class="sj-fc-qty-box"><label>Qty Aktual' + (warehouse === 'gp1' ? ' (Str+Pck)' : '') + '</label><strong>' + fmtNum(inspection.qtyAktual) + '</strong>' + (warehouse === 'gp1' ? '<span class="muted" style="font-size:11px">Storage ' + fmtNum(inspection.qtyStorage) + ' + Pack ' + fmtNum(inspection.qtyPackingan) + '</span>' : '') + '</div>' +
        '<div class="sj-fc-qty-box"><label>Total Selisih</label><strong class="' + selCls + '">' + selStr + '</strong></div>' +
        '</div>' +
        blockersHtml +
        warningsHtml +
        suggestedHtml +
        extraHtml +
        linesHtml +
        (inspection.canComplete
          ? '<form id="sj-cmp-form">' +
            (inspection.hasVariance
              ? '<div class="inline-alert warn" style="margin:8px 0;font-size:12.5px"><strong>Konfirmasi Selisih Wajib:</strong> Jika barang kurang masih ditunggu pengirimannya, klik <strong>Batal</strong> dan biarkan SJ tetap di tab Aktif. Jika kekurangan/kelebihan sudah final, pilih kategori alasan di bawah.</div>' +
                '<div class="form-grid" style="margin-top:8px">' +
                '<label class="field">Kategori Alasan Selisih *' +
                '<select id="sj-cmp-cat" class="input" required>' +
                '<option value="">Pilih kategori alasan…</option>' +
                (Object.entries(VARIANCE_REASON_LABELS) as Array<[VarianceReasonCategory, string]>)
                  .map(([k, lbl]) => '<option value="' + esc(k) + '">' + esc(lbl) + '</option>')
                  .join('') +
                '</select></label>' +
                '<label class="field">Catatan Alasan (min. 5 karakter) *' +
                '<input id="sj-cmp-reason" type="text" class="input" minlength="5" maxlength="500" required placeholder="Jelaskan kronologi selisih penerimaan…" />' +
                '</label></div>' +
                '<label class="sj-fc-check is-critical">' +
                '<input type="checkbox" id="sj-cmp-confirm-var" required />' +
                '<span>Saya mengonfirmasi selisih di atas sudah diverifikasi (kekurangan tidak lagi ditunggu). Dokumen akan ditandai <strong>Selesai (Dengan Selisih)</strong> dan saldo stok tidak akan berubah.</span>' +
                '</label>'
              : '<div class="inline-alert info" style="margin:8px 0;font-size:12.5px">✓ Seluruh SKU cocok 100% dengan dokumen SJ. Menyelesaikan penerimaan akan mengunci transaksi terkait atas nama <strong>' + esc(actorName) + '</strong> tanpa mengubah saldo stok.</div>') +
            '<p id="sj-cmp-err" style="color:var(--err);font-size:12.5px;margin:8px 0 0" role="alert"></p>' +
            '<div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px;flex-wrap:wrap">' +
            '<button type="button" class="btn" data-cmp-close>Batal</button>' +
            '<button type="submit" class="btn btn-primary" id="sj-cmp-submit">' + (inspection.hasVariance ? 'Konfirmasi Selesaikan (Dengan Selisih)' : 'Selesaikan Penerimaan') + '</button>' +
            '</div></form>'
          : '<div style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px">' +
            (isSuperAdmin
              ? '<button type="button" class="btn btn-force-complete" id="sj-cmp-open-admin">Buka Selesaikan Administratif</button>'
              : '') +
            '<button type="button" class="btn" data-cmp-close>Tutup</button>' +
            '</div>');

      dialog.querySelectorAll<HTMLButtonElement>('[data-cmp-close]').forEach((b) => { b.onclick = () => closePanel(); });
      dialog.querySelector<HTMLButtonElement>('#sj-cmp-open-admin')?.addEventListener('click', () => {
        closePanel();
        void openForceCompleteDialog(docKey, cleanArrivalId, triggerEl);
      });
      setTimeout(() => {
        const focusTarget =
          dialog.querySelector<HTMLElement>('#sj-cmp-cat') ||
          dialog.querySelector<HTMLElement>('#sj-cmp-submit');
        focusTarget?.focus();
      }, 20);

      // Inline "Gunakan" button for proactive "SKU Sudah Pernah Masuk" suggestions -> atomic link + live refresh!
      dialog.querySelectorAll<HTMLButtonElement>('[data-cmp-link-id]').forEach((btn) => {
        btn.onclick = async () => {
          const rid = btn.dataset.cmpLinkId || '';
          const lid = btn.dataset.cmpLinkLine || '';
          if (!rid || !lid) return;
          btn.disabled = true;
          btn.textContent = 'Menghubungkan…';
          const resp = await fetch('/api/surat-jalan/link-receipt', {
            method: 'POST',
            credentials: 'include',
            headers: buildSuperAdminHeaders(true),
            body: JSON.stringify({
              warehouseId: warehouse,
              receiptIds: [rid],
              targetLineId: lid,
              actorName,
              idempotencyKey: 'lnk_' + rid + '_' + lid + '_' + Date.now(),
            }),
          });
          const json = await resp.json().catch(() => ({}));
          if (!resp.ok || !json?.ok) {
            showToast(String(json?.error || 'Gagal menghubungkan transaksi.'), 'warn');
            btn.disabled = false;
            btn.textContent = 'Gunakan';
            return;
          }
          try { await pullSharedWarehouseState(true); } catch { /* SSE fallback */ }
          showToast('Transaksi Barang Masuk dihubungkan tanpa menambah stok.', 'ok');
          setLoading();
          const refreshed = await loadPreview();
          if (refreshed) renderInspectionModal(refreshed);
        };
      });

      const form = dialog.querySelector<HTMLFormElement>('#sj-cmp-form');
      if (form) {
        const idemKey = 'done_' + Date.now() + '_' + Math.random().toString(36).slice(2, 10);
        form.onsubmit = async (ev) => {
          ev.preventDefault();
          const errEl = dialog.querySelector<HTMLElement>('#sj-cmp-err')!;
          const submitBtn = dialog.querySelector<HTMLButtonElement>('#sj-cmp-submit')!;
          errEl.textContent = '';
          const cat = (dialog.querySelector<HTMLSelectElement>('#sj-cmp-cat')?.value || '') as VarianceReasonCategory | '';
          const reason = (dialog.querySelector<HTMLInputElement>('#sj-cmp-reason')?.value || '').trim();
          const confirmVar = Boolean(dialog.querySelector<HTMLInputElement>('#sj-cmp-confirm-var')?.checked);
          if (inspection.hasVariance) {
            if (!cat) { errEl.textContent = 'Pilih kategori alasan selisih terlebih dahulu.'; return; }
            if (reason.length < 5) { errEl.textContent = 'Isi catatan alasan minimal 5 karakter.'; return; }
            if (!confirmVar) { errEl.textContent = 'Centang konfirmasi penyelesaian dengan selisih.'; return; }
          }
          submitBtn.disabled = true;
          submitBtn.textContent = 'Menyelesaikan…';
          try {
            const resp = await fetch('/api/surat-jalan/complete', {
              method: 'POST',
              credentials: 'include',
              headers: buildSuperAdminHeaders(true),
              body: JSON.stringify({
                warehouseId: warehouse,
                docKey,
                arrivalId: cleanArrivalId,
                reasonCategory: cat,
                reason,
                confirmVariance: confirmVar,
                actorName,
                idempotencyKey: idemKey,
              }),
            });
            const json = await resp.json().catch(() => ({}));
            if (!resp.ok || !json?.ok) {
              errEl.textContent = String(json?.error || 'Gagal menyelesaikan Surat Jalan (HTTP ' + resp.status + ').');
              submitBtn.disabled = false;
              submitBtn.textContent = inspection.hasVariance ? 'Konfirmasi Selesaikan (Dengan Selisih)' : 'Selesaikan Penerimaan';
              return;
            }
            closePanel();
            try { await pullSharedWarehouseState(true); } catch { /* SSE fallback */ }
            renderApp();
            showToast(
              'Surat Jalan ' + inspection.sjNumber + ' ditandai ' + String(json.completionLabel || 'Selesai') + '. Stok tidak berubah.',
              'ok'
            );
          } catch {
            errEl.textContent = 'Gangguan koneksi saat menghubungi server. Coba lagi (aman diulangi tanpa duplikasi).';
            submitBtn.disabled = false;
            submitBtn.textContent = inspection.hasVariance ? 'Konfirmasi Selesaikan (Dengan Selisih)' : 'Selesaikan Penerimaan';
          }
        };
      }
    };

    const initial = await loadPreview();
    if (initial) renderInspectionModal(initial);
  }

  (root as HTMLElement).querySelectorAll<HTMLButtonElement>('[data-open-complete-sj]').forEach((btn) => {
    btn.onclick = (ev) => {
      ev.stopPropagation();
      const dk = btn.dataset.openCompleteSj || '';
      const aid = btn.dataset.openCompleteArrival || '';
      if (dk) void openCompleteReceivingDialog(dk, aid, btn);
    };
  });

  // =========================================================================
  // SUPER ADMIN ONLY: SELESAIKAN ADMINISTRATIF (ADMINISTRATIVE OVERRIDE)
  // =========================================================================
  async function openForceCompleteDialog(docKey: string, arrivalId?: string, triggerEl?: HTMLElement | null) {
    if (getEffectiveRole() !== 'super_admin') {
      showToast('Fitur Selesaikan Administratif hanya dapat diakses oleh Super Admin.', 'warn');
      return;
    }
    const cleanArrivalId = String(arrivalId || '').trim();
    const anchorBlock =
      triggerEl?.closest<HTMLElement>('.va-sj-block') ||
      triggerEl?.closest<HTMLElement>('td') ||
      triggerEl?.closest<HTMLElement>('.va-arrival-body') ||
      null;
    const mounted = mountInlineContainer({
      anchor: anchorBlock,
      fallbackContainer: root,
      groupScope: root,
      panelKey: 'sj-force-' + docKey + '-' + cleanArrivalId,
      mode: 'block',
      tone: 'warn',
      toggleIfOpen: true,
    });
    if (!mounted) return;
    const dialog = mounted.panel;
    const closePanel = mounted.close;
    dialog.innerHTML =
      '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:10px">' +
      '<h3 class="app-inline-title">Selesaikan Administratif</h3>' +
      '<button type="button" class="btn btn-sm" data-fc-close>Tutup</button>' +
      '</div>' +
      '<p class="muted" style="margin:8px 0">Memeriksa kondisi transaksi Barang Masuk dan Surat Jalan di server…</p>';
    dialog.querySelector<HTMLButtonElement>('[data-fc-close]')!.onclick = () => closePanel();

    let inspection: ForceCompleteInspection;
    try {
      const qsParams: Record<string, string> = { warehouseId: warehouse, docKey };
      if (cleanArrivalId) qsParams.arrivalId = cleanArrivalId;
      const qs = new URLSearchParams(qsParams).toString();
      const resp = await fetch('/api/surat-jalan/force-complete/preview?' + qs, {
        method: 'GET',
        credentials: 'include',
        headers: buildSuperAdminHeaders(false),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || !json?.ok || !json?.inspection) {
        const msg = String(json?.error || 'Gagal memeriksa kondisi Surat Jalan (HTTP ' + resp.status + ').');
        dialog.innerHTML =
          '<h3 class="app-inline-title" style="margin-bottom:8px">Selesaikan Administratif</h3>' +
          '<div class="inline-alert warn">' + esc(msg) + '</div>' +
          '<div style="display:flex;justify-content:flex-end;margin-top:12px"><button type="button" class="btn" data-fc-close>Tutup</button></div>';
        dialog.querySelector<HTMLButtonElement>('[data-fc-close]')!.onclick = () => closePanel();
        return;
      }
      inspection = json.inspection as ForceCompleteInspection;
    } catch {
      dialog.innerHTML =
        '<h3 class="app-inline-title" style="margin-bottom:8px">Selesaikan Administratif</h3>' +
        '<div class="inline-alert warn">Gagal terhubung ke server. Periksa koneksi lalu coba lagi.</div>' +
        '<div style="display:flex;justify-content:flex-end;margin-top:12px"><button type="button" class="btn" data-fc-close>Tutup</button></div>';
      dialog.querySelector<HTMLButtonElement>('[data-fc-close]')!.onclick = () => closePanel();
      return;
    }

    if (inspection.alreadyClosed) {
      dialog.innerHTML =
        '<h3 class="app-inline-title" style="margin-bottom:8px">Surat Jalan Sudah Selesai</h3>' +
        '<p class="muted">Dokumen <strong>' + esc(inspection.sjNumber) + '</strong> sudah berstatus Selesai dan terkunci.</p>' +
        '<div style="display:flex;justify-content:flex-end;margin-top:12px"><button type="button" class="btn btn-primary" data-fc-close>Tutup</button></div>';
      dialog.querySelector<HTMLButtonElement>('[data-fc-close]')!.onclick = () => closePanel();
      return;
    }

    const condBannerCls = inspection.condition === 'ALREADY_RECEIVED' ? 'sj-fc-banner' : 'sj-fc-banner is-warn';
    const receiptsTableHtml = inspection.verifiedReceipts.length
      ? '<div style="margin:10px 0">' +
        '<div style="font-size:12px;font-weight:700;margin-bottom:6px">Verifikasi Transaksi Barang Masuk Sebelumnya (' + fmtNum(inspection.verifiedReceipts.length) + ' transaksi — qty tidak akan diubah):</div>' +
        '<div class="table-wrap" style="max-height:170px;overflow:auto"><table><thead><tr><th>Tanggal</th><th>SKU</th><th>Nama Barang</th><th>Lokasi</th><th class="right">Qty Diterima</th><th>PIC</th></tr></thead><tbody>' +
        inspection.verifiedReceipts
          .map(
            (r) =>
              '<tr><td class="mono">' + esc(r.tgl || '—') + '</td><td class="mono">' + esc(r.sku) + '</td><td>' + esc(r.nama) + '</td><td>' + esc(r.lok || '—') + '</td><td class="right num"><strong>' + fmtNum(r.qty) + '</strong></td><td>' + esc(r.by || '—') + '</td></tr>'
          )
          .join('') +
        '</tbody></table></div></div>'
      : '';

    const linesTableHtml =
      '<div style="margin:10px 0">' +
      '<div style="font-size:12px;font-weight:700;margin-bottom:6px">Rincian PO &amp; SKU Surat Jalan:</div>' +
      '<div class="table-wrap" style="max-height:180px;overflow:auto"><table><thead><tr><th>No. PO</th><th>SKU</th><th>Nama Barang</th><th class="right">Qty SJ/PO</th><th class="right">Diterima</th><th class="right">Belum Diterima</th></tr></thead><tbody>' +
      inspection.lines
        .map(
          (ln) =>
            '<tr><td class="mono">' + esc(ln.poNumber || '—') + '</td><td class="mono">' + esc(ln.sku) + '</td><td>' + esc(ln.nama) + '</td><td class="right num">' + fmtNum(ln.qtySj) + '</td><td class="right num"><strong>' + fmtNum(ln.qtyReceived) + '</strong></td><td class="right num">' + (ln.qtyUnreceived > 0 ? '<strong class="va-diff-neg">' + fmtNum(ln.qtyUnreceived) + '</strong>' : '0') + '</td></tr>'
        )
        .join('') +
      '</tbody></table></div></div>';

    const signedInUser = window.__sgpCloud?.getUser?.();
    const superAdminName =
      String((signedInUser && signedInUser.displayName) || appState.masukAdminName || appState.W.user || '').trim() ||
      'Super Admin';

    const suggestedAttachHtml =
      Array.isArray(inspection.suggestedReceipts) && inspection.suggestedReceipts.length > 0
        ? '<div style="margin:10px 0">' +
          '<div style="font-size:12px;font-weight:700;margin-bottom:6px">Kaitkan Transaksi Barang Masuk Lama yang Cocok (Opsional — Tanpa Membuat Transaksi Baru):</div>' +
          '<div class="table-wrap" style="max-height:150px;overflow:auto"><table><thead><tr><th>Pilih</th><th>Tanggal</th><th>Plat</th><th>SKU</th><th class="right">Qty</th><th>Kecocokan</th></tr></thead><tbody>' +
          inspection.suggestedReceipts
            .slice(0, 15)
            .map(
              (s) =>
                '<tr><td><input type="checkbox" data-fc-attach="' + esc(s.id) + '" /></td><td class="mono">' + esc(s.tgl || '—') + '</td><td class="mono">' + esc(s.vehiclePlate || '—') + '</td><td class="mono">' + esc(s.sku) + '</td><td class="right num"><strong>+' + fmtNum(s.qty) + '</strong></td><td class="muted" style="font-size:11.5px">' + esc(s.matchHint) + '</td></tr>'
            )
            .join('') +
          '</tbody></table></div></div>'
        : '';

    dialog.innerHTML =
      '<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;margin-bottom:10px">' +
      '<div><h2 style="margin:0;font-size:17px">Selesaikan Administratif</h2>' +
      '<div class="muted" style="font-size:12.5px;margin-top:2px">Penutupan Administratif Khusus Super Admin untuk Dokumen Lama / Tertahan</div></div>' +
      '<button type="button" class="btn btn-sm" data-fc-close>Batal</button>' +
      '</div>' +
      '<div class="inline-alert warn" style="margin:0 0 10px"><strong>Penting — Tidak Mengubah Stok:</strong> ' + esc(inspection.stockImpactNotice) + '</div>' +
      '<div class="' + condBannerCls + '">' +
      '<div class="sj-fc-banner-title">' + esc(inspection.conditionTitle) + '</div>' +
      '<div>' + esc(inspection.conditionDescription) + '</div>' +
      '<div class="sj-fc-banner-meta">' +
      '<span>No. SJ: <strong class="mono">' + esc(inspection.sjNumber) + '</strong></span>' +
      '<span>No. PO: <strong class="mono">' + esc(inspection.poNumbers.join(', ') || '—') + '</strong></span>' +
      '<span>Tanggal: <strong>' + esc(formatDateId(inspection.tgl)) + '</strong></span>' +
      '<span>Plat: <strong class="mono">' + esc(inspection.vehiclePlate || '—') + '</strong></span>' +
      '<span>Status Sebelumnya: <strong>' + esc(inspection.previousStatus) + '</strong></span>' +
      '<span>Status Baru: <strong>' + esc(inspection.targetStatusLabel) + '</strong></span>' +
      '</div></div>' +
      '<div class="sj-fc-qty-grid">' +
      '<div class="sj-fc-qty-box"><label>Qty PO</label><strong>' + fmtNum(inspection.qtyPo) + '</strong></div>' +
      '<div class="sj-fc-qty-box"><label>Qty SJ</label><strong>' + fmtNum(inspection.qtySj) + '</strong></div>' +
      '<div class="sj-fc-qty-box"><label>Sudah Diterima' + (warehouse === 'gp1' ? ' (Str+Pck)' : '') + '</label><strong style="color:var(--ok-text)">' + fmtNum(inspection.qtyReceived) + '</strong>' + (warehouse === 'gp1' && inspection.qtyPackingan ? '<span class="muted" style="font-size:11px">Storage ' + fmtNum(inspection.qtyStorage || 0) + ' + Pack ' + fmtNum(inspection.qtyPackingan) + '</span>' : '') + '</div>' +
      '<div class="sj-fc-qty-box"><label>Belum Diterima</label><strong style="color:' + (inspection.qtyUnreceived > 0 ? 'var(--warn-text)' : 'var(--text-muted)') + '">' + fmtNum(inspection.qtyUnreceived) + '</strong></div>' +
      '</div>' +
      linesTableHtml +
      receiptsTableHtml +
      suggestedAttachHtml +
      '<form id="sj-fc-form">' +
      '<label class="field" style="margin-top:10px">Alasan Penyelesaian Administratif (Wajib, min. 5 karakter) *' +
      '<textarea id="sj-fc-reason" class="input" rows="3" minlength="5" maxlength="500" required placeholder="Jelaskan alasan dokumen ditutup secara administratif (mis. dokumen lama periode sebelumnya, barang batal dikirim, atau selisih sudah diselesaikan di luar sistem)…"></textarea>' +
      '</label>' +
      (inspection.requiresWithoutReceiptConfirmation
        ? '<label class="sj-fc-check is-critical">' +
          '<input type="checkbox" id="sj-fc-confirm-no-receipt" required />' +
          '<span><strong>Konfirmasi Penutupan Tanpa Penerimaan (Wajib):</strong> Saya mengonfirmasi bahwa barang pada Surat Jalan ini memang belum pernah diterima, dokumen perlu ditutup secara administratif tanpa penerimaan, dan sistem mencatat bahwa penerimaan belum tercatat tanpa menambahkan stok.</span>' +
          '</label>'
        : '') +
      '<label class="sj-fc-check">' +
      '<input type="checkbox" id="sj-fc-confirm-override" required />' +
      '<span>Saya memahami bahwa <strong>Selesaikan Administratif</strong> tidak menambahkan stok, <strong>tidak membuat transaksi Barang Masuk baru</strong>, dan dicatat permanen pada Audit Log atas nama Super Admin (<strong>' + esc(superAdminName) + '</strong>).</span>' +
      '</label>' +
      '<p id="sj-fc-err" style="color:var(--err);font-size:12.5px;margin:8px 0 0" role="alert"></p>' +
      '<div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px;flex-wrap:wrap">' +
      '<button type="button" class="btn" data-fc-close>Batal</button>' +
      '<button type="submit" class="btn btn-primary" id="sj-fc-submit">Konfirmasi Selesaikan Administratif</button>' +
      '</div></form>';

    dialog.querySelectorAll<HTMLButtonElement>('[data-fc-close]').forEach((b) => {
      b.onclick = () => closePanel();
    });

    const form = dialog.querySelector<HTMLFormElement>('#sj-fc-form')!;
    const reasonEl = dialog.querySelector<HTMLTextAreaElement>('#sj-fc-reason')!;
    const overrideChk = dialog.querySelector<HTMLInputElement>('#sj-fc-confirm-override')!;
    const noRecChk = dialog.querySelector<HTMLInputElement>('#sj-fc-confirm-no-receipt');
    const submitBtn = dialog.querySelector<HTMLButtonElement>('#sj-fc-submit')!;
    const errEl = dialog.querySelector<HTMLElement>('#sj-fc-err')!;
    const idempotencyKey = 'fc_' + Date.now() + '_' + Math.random().toString(36).slice(2, 10);
    setTimeout(() => reasonEl.focus(), 20);

    form.onsubmit = async (ev) => {
      ev.preventDefault();
      errEl.textContent = '';
      const reason = reasonEl.value.trim();
      if (reason.length < 5) {
        errEl.textContent = 'Alasan penyelesaian wajib diisi minimal 5 karakter.';
        reasonEl.focus();
        return;
      }
      if (!overrideChk.checked) {
        errEl.textContent = 'Centang konfirmasi override administratif terlebih dahulu.';
        return;
      }
      const attachReceiptIds = Array.from(dialog.querySelectorAll<HTMLInputElement>('[data-fc-attach]:checked'))
        .map((c) => c.dataset.fcAttach || '')
        .filter(Boolean);
      if (inspection.requiresWithoutReceiptConfirmation && attachReceiptIds.length === 0 && !noRecChk?.checked) {
        errEl.textContent = 'Konfirmasi penutupan tanpa penerimaan wajib dicentang.';
        return;
      }

      submitBtn.disabled = true;
      submitBtn.textContent = 'Memproses…';
      try {
        const resp = await fetch('/api/surat-jalan/force-complete', {
          method: 'POST',
          credentials: 'include',
          headers: buildSuperAdminHeaders(true),
          body: JSON.stringify({
            warehouseId: warehouse,
            docKey,
            arrivalId: cleanArrivalId,
            attachReceiptIds,
            reason,
            confirmAdministrativeOverride: true,
            confirmWithoutReceipt: Boolean(noRecChk?.checked),
            actorName: superAdminName,
            idempotencyKey,
          }),
        });
        const json = await resp.json().catch(() => ({}));
        if (!resp.ok || !json?.ok) {
          errEl.textContent = String(json?.error || 'Gagal menyelesaikan Surat Jalan (HTTP ' + resp.status + ').');
          submitBtn.disabled = false;
          submitBtn.textContent = 'Konfirmasi Selesaikan Administratif';
          return;
        }
        closePanel();
        try {
          await pullSharedWarehouseState(true);
        } catch {
          // fallback if sync already updated via SSE
        }
        renderApp();
        showToast(
          'Surat Jalan ' + inspection.sjNumber + ' selesai secara administratif (' + inspection.targetStatusLabel + '). Stok tidak berubah.',
          'ok'
        );
      } catch {
        errEl.textContent = 'Terjadi gangguan koneksi saat menghubungi server. Coba lagi.';
        submitBtn.disabled = false;
        submitBtn.textContent = 'Konfirmasi Selesaikan Administratif';
      }
    };
  }

  if (isSuperAdmin) {
    (root as HTMLElement).querySelectorAll<HTMLButtonElement>('[data-force-complete-sj]').forEach((btn) => {
      btn.onclick = (ev) => {
        ev.stopPropagation();
        const dk = btn.dataset.forceCompleteSj || '';
        const aid = btn.dataset.forceCompleteArrival || '';
        if (dk) void openForceCompleteDialog(dk, aid, btn);
      };
    });
  }

  // =========================================================================
  // AKTIF & SELESAI FILTERS + EXPAND/EDIT/DELETE/EXPORT HANDLERS
  // =========================================================================
  const bindSearchInput = (id: string, setter: (v: string) => void) => {
    const inp = (root as HTMLElement).querySelector<HTMLInputElement>(id);
    if (!inp) return;
    inp.addEventListener('input', () => {
      const pos = inp.selectionStart || inp.value.length;
      setter(inp.value);
      renderApp();
      const next = document.querySelector<HTMLInputElement>(id);
      if (next) {
        next.focus();
        next.setSelectionRange(pos, pos);
      }
    });
  };

  bindSearchInput('#va-arr-search', (v) => { activeSearch = v; });
  bindSearchInput('#va-done-search', (v) => { doneSearch = v; });

  const arrStatusEl = (root as HTMLElement).querySelector<HTMLSelectElement>('#va-arr-status');
  if (arrStatusEl) arrStatusEl.onchange = () => { activeStatusFilter = arrStatusEl.value; renderApp(); };
  const arrFromEl = (root as HTMLElement).querySelector<HTMLInputElement>('#va-arr-from');
  if (arrFromEl) arrFromEl.onchange = () => { activeDateFrom = arrFromEl.value; renderApp(); };
  const arrToEl = (root as HTMLElement).querySelector<HTMLInputElement>('#va-arr-to');
  if (arrToEl) arrToEl.onchange = () => { activeDateTo = arrToEl.value; renderApp(); };

  const doneFromEl = (root as HTMLElement).querySelector<HTMLInputElement>('#va-done-from');
  if (doneFromEl) doneFromEl.onchange = () => { doneDateFrom = doneFromEl.value; renderApp(); };
  const doneToEl = (root as HTMLElement).querySelector<HTMLInputElement>('#va-done-to');
  if (doneToEl) doneToEl.onchange = () => { doneDateTo = doneToEl.value; renderApp(); };

  (root as HTMLElement).querySelectorAll<HTMLElement>('[data-va-toggle]').forEach((head) => {
    head.onclick = (ev) => {
      const targetEl = ev.target as HTMLElement | null;
      if (targetEl?.closest('button') && !targetEl.closest('[data-va-toggle-btn]')) return;
      const key = head.dataset.vaToggle || '';
      if (!key) return;
      if (expandedArrivalKeys.has(key)) expandedArrivalKeys.delete(key);
      else expandedArrivalKeys.add(key);
      renderApp();
    };
  });

  (root as HTMLElement).querySelectorAll<HTMLButtonElement>('[data-va-done-arrival]').forEach((btn) => {
    btn.onclick = () => {
      const key = btn.dataset.vaDoneArrival || '';
      const arr = arrivals.find((a) => a.arrivalKey === key);
      if (!arr || !arr.readySjDocKeys.length) return;
      if (arr.readySjDocKeys.length === 1) {
        void openCompleteReceivingDialog(arr.readySjDocKeys[0], arr.arrivalKey, btn);
        return;
      }
      void confirmActionModal({
        title: 'Selesaikan Penerimaan (' + fmtNum(arr.readySjDocKeys.length) + ' SJ)',
        message:
          '<p style="margin:0">Selesaikan <strong>' + fmtNum(arr.readySjDocKeys.length) + '</strong> Surat Jalan cocok pada kedatangan <strong>' + esc(arr.receivingId) + '</strong> (mobil <strong class="mono">' + esc(arr.vehiclePlate) + '</strong>) secara atomik di server?</p>',
        isHtml: true,
        impact: 'Dokumen & transaksi tertaut akan dikunci sebagai Selesai. Saldo stok tidak berubah.',
        confirmLabel: 'Konfirmasi Selesai',
        onConfirm: async () => {
          const actorName = String(window.__sgpCloud?.getUser?.()?.displayName || appState.masukAdminName || appState.W.user || 'Admin');
          let okCount = 0;
          let failMsg = '';
          for (const dk of arr.readySjDocKeys) {
            const resp = await fetch('/api/surat-jalan/complete', {
              method: 'POST',
              credentials: 'include',
              headers: buildSuperAdminHeaders(true),
              body: JSON.stringify({
                warehouseId: warehouse,
                docKey: dk,
                arrivalId: arr.arrivalKey,
                actorName,
                idempotencyKey: 'done_arr_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8),
              }),
            });
            const json = await resp.json().catch(() => ({}));
            if (resp.ok && json?.ok) okCount++;
            else if (!failMsg) failMsg = String(json?.error || 'Sebagian SJ gagal diselesaikan.');
          }
          try { await pullSharedWarehouseState(true); } catch { /* SSE fallback */ }
          renderApp();
          if (failMsg) showToast(okCount + ' SJ selesai. Kendala: ' + failMsg, 'warn');
          else showToast(okCount + ' dokumen Surat Jalan selesai.', 'ok');
        },
      });
    };
  });

  (root as HTMLElement).querySelectorAll<HTMLButtonElement>('[data-va-autofill-group]').forEach((btn) => {
    btn.onclick = () => {
      const grpKey = btn.dataset.vaAutofillGroup || '';
      const group = unregisteredPlates.find((u) => u.plateKey === grpKey);
      if (!group) {
        showToast('Kelompok transaksi sudah berubah. Muat ulang daftar.', 'warn');
        renderApp();
        return;
      }
      const preview = buildAutoFillArrivalFromReceipts(group.rows, register, group.plateKey);
      if (!preview) {
        showToast('Tidak ada transaksi Barang Masuk valid yang dapat diisi otomatis.', 'warn');
        return;
      }
      const signedInUser = window.__sgpCloud?.getUser?.();
      const defaultAdmin =
        String((signedInUser && signedInUser.displayName) || appState.masukAdminName || appState.W.user || '').trim() ||
        'Admin Gudang';
      autoFillState = {
        warehouseId: warehouse,
        preview,
        tgl: preview.tgl,
        vehiclePlate: preview.vehiclePlate,
        supplier: preview.supplier,
        driverName: preview.driverName,
        ket: '',
        sjNumber: '',
        poNumber: '',
        adminName: defaultAdmin,
        lines: preview.lines.map((ln) => ({ ...ln, receiptIds: [...ln.receiptIds], locations: [...ln.locations] })),
      };
      showCreateForm = false;
      suratJalanTab = 'aktif';
      renderApp();
      requestAnimationFrame(() => {
        const panel = document.getElementById('va-autofill-root');
        panel?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        const sjInput = document.getElementById('va-af-sj') as HTMLInputElement | null;
        sjInput?.focus();
      });
    };
  });

  (root as HTMLElement).querySelectorAll<HTMLButtonElement>('[data-va-edit-arrival]').forEach((btn) => {
    btn.onclick = () => {
      const arr = arrivals.find((a) => a.arrivalKey === (btn.dataset.vaEditArrival || ''));
      if (!arr) return;
      builderState = buildStateFromArrival(arr);
      showCreateForm = true;
      suratJalanTab = 'aktif';
      renderApp();
    };
  });

  (root as HTMLElement).querySelectorAll<HTMLButtonElement>('[data-va-delete-arrival]').forEach((btn) => {
    btn.onclick = () => {
      const key = btn.dataset.vaDeleteArrival || '';
      const arr = arrivals.find((a) => a.arrivalKey === key);
      if (!arr) return;
      if (arr.sjs.some((s) => s.hasAnyDone)) {
        showToast('Ada Surat Jalan yang sudah Selesai dan terkunci.', 'warn');
        return;
      }
      void confirmActionModal({
        title: 'Hapus Surat Jalan / Kedatangan',
        message:
          '<p style="margin:0">Hapus seluruh dokumen Surat Jalan pada mobil <strong class="mono">' + esc(arr.vehiclePlate) + '</strong> (' + fmtNum(arr.totalSj) + ' SJ, ' + fmtNum(arr.totalLines) + ' baris SKU)?</p>',
        isHtml: true,
        impact: 'Data Barang Masuk Stockkeeper dan saldo stok tetap tersimpan aman.',
        impactTone: 'warn',
        confirmLabel: 'Ya, Hapus',
        danger: true,
        onConfirm: () => {
          const latest = curData();
          const targets = filterActiveRecords(latest.inboundRegister).filter((r) => getArrivalGroupKey(r) === key);
          if (!targets.length) {
            showToast('Data sudah berubah.', 'warn');
            renderApp();
            return;
          }
          for (const row of targets) {
            const before = { ...row };
            stampSoftDeleteMetadata(row);
            recordAuditEvent(latest, {
              module: 'SURAT_JALAN',
              action: 'SOFT_DELETE_VEHICLE_ARRIVAL',
              entityId: row.id,
              entityLabel: arr.vehiclePlate + ' · ' + (row.sjNumber || row.noDoc || ''),
              summary: 'Hapus baris Surat Jalan ' + arr.vehiclePlate + ' (' + (row.sku || '') + ')',
              before,
              after: row,
            });
          }
          expandedArrivalKeys.delete(key);
          writeWarehouseData(warehouse, latest);
          showToast('Surat Jalan mobil ' + arr.vehiclePlate + ' dihapus', 'ok');
          renderApp();
        },
      });
    };
  });

  function exportArrivalsExcel(rowsToExport: VehicleArrivalSummary[], filenamePrefix: string) {
    if (typeof XLSX === 'undefined') {
      showToast('Library Excel belum siap. Coba refresh halaman.', 'warn');
      return;
    }
    if (!rowsToExport.length) {
      showToast('Tidak ada data Surat Jalan yang sesuai filter.', 'warn');
      return;
    }
    const book = XLSX.utils.book_new();
    const addSheet = (name: string, hdr: string[], rows: unknown[][], widths: number[]) => {
      const ws = XLSX.utils.aoa_to_sheet([hdr, ...rows]);
      ws['!cols'] = widths.map((wch) => ({ wch }));
      ws['!autofilter'] = { ref: ws['!ref'] };
      XLSX.utils.book_append_sheet(book, ws, name);
    };
    addSheet(
      'Ringkasan Kedatangan',
      ['Receiving ID', 'Waktu Kedatangan', 'Tanggal', 'No. Plat', 'Driver', 'Supplier', 'Jumlah SJ', 'Jumlah PO', 'Jumlah SKU', 'Qty SJ/PO', 'Qty Aktual', 'Qty Diproses', 'Sisa', 'Selisih', 'Progres (%)', 'Status'],
      rowsToExport.map((a) => [a.receivingId, a.arrivalTime, a.tgl, a.vehiclePlate, a.driverName || '—', a.suppliers.join(', '), a.totalSj, a.totalPo, a.totalLines, a.totalExpectedQty, a.totalReceivedQty, a.totalProcessedQty, a.totalRemainingQty, a.totalVariance, a.progressPct, a.statusLabel]),
      [22, 20, 14, 16, 22, 26, 11, 11, 11, 13, 13, 13, 12, 12, 12, 22]
    );
    const detailRows: unknown[][] = [];
    const diffRows: unknown[][] = [];
    for (const a of rowsToExport) {
      for (const sj of a.sjs) {
        for (const po of sj.pos) {
          for (const ln of po.lines) {
            const rowArr = [
              a.receivingId,
              a.tgl,
              a.vehiclePlate,
              a.driverName || '—',
              sj.supplier,
              sj.sjNumber,
              po.poNumber,
              ln.line.sku,
              ln.line.barcode,
              ln.line.nama,
              ln.expectedQty,
              ln.receivedQty,
              ln.processedQty,
              ln.remainingQty,
              ln.variance,
              sj.forceCompleted
                ? sj.forceCompletedStatusLabel || 'SELESAI ADMINISTRATIF'
                : ln.allReceiptsDone && ln.lineStatus === 'COCOK'
                  ? 'SELESAI'
                  : ln.lineStatus,
              [...new Set(ln.receipts.map((r) => r.by).filter(Boolean))].join(', '),
              [...new Set(ln.receipts.map((r) => r.lok).filter(Boolean))].join(', '),
            ];
            if (warehouse === 'gp1') {
              const packing = ln.line.gp1Packing;
              rowArr.push(ln.receivedQty - (packing?.qty || 0),packing?.qty || 0,packing?.by || '',packing?.at || '');
            }
            rowArr.push(ln.line.productNote || '');
            detailRows.push(rowArr);
            if (ln.variance !== 0) diffRows.push(rowArr);
          }
        }
      }
    }
    const detailHeaders = [
      'Receiving ID',
      'Tanggal',
      'No. Plat',
      'Driver',
      'Supplier',
      'No. SJ',
      'No. PO',
      'SKU',
      'Barcode',
      'Nama Barang',
      'Qty SJ/PO',
      'Qty Aktual',
      'Qty Diproses',
      'Sisa',
      'Selisih',
      'Status',
      'PIC Penerima',
      'Lokasi',
    ];
    const detailWidths = [22, 14, 16, 20, 24, 20, 20, 15, 18, 40, 12, 12, 12, 11, 11, 16, 20, 18];
    if (warehouse === 'gp1') {
      detailHeaders.push('Storage','Packingan','PIC Packingan','Waktu Packingan (WIB)');
      detailWidths.push(14,14,24,24);
    }
    detailHeaders.push('Keterangan Produk');
    detailWidths.push(42);
    if (warehouse === 'gp1') {
      addSheet('Packingan',detailHeaders,detailRows.filter(row=>Number(row[19])>0),detailWidths);
    }
    addSheet('Detail SJ PO SKU', detailHeaders, detailRows, detailWidths);
    addSheet('Selisih Penerimaan', detailHeaders, diffRows, detailWidths);
    XLSX.writeFile(book, filenamePrefix + '-' + todayISO() + '.xlsx');
  }

  const arrExportBtn = (root as HTMLElement).querySelector<HTMLButtonElement>('#va-arr-export-btn');
  if (arrExportBtn) arrExportBtn.onclick = () => exportArrivalsExcel(filteredActive, 'Surat-Jalan-Aktif');
  const doneExportBtn = (root as HTMLElement).querySelector<HTMLButtonElement>('#va-done-export-btn');
  if (doneExportBtn) doneExportBtn.onclick = () => exportArrivalsExcel(filteredCompleted, 'Surat-Jalan-Selesai');

  if (autoFillState) {
    bindAutoFillArrivalHandlers(root, warehouse);
  }

  // =========================================================================
  // SIMPLIFIED 4-SECTION CREATE / EDIT FORM HANDLERS (WHEN OPEN)
  // =========================================================================
  if (showCreateForm) {
    bindCreateFormHandlers(root, warehouse, master, masterByCode, register, receipts);
  }

  // =========================================================================
  // TAB 3 (RIWAYAT) HANDLERS — CLEAN ADMIN EXPERIENCE (NO LEGACY BULK CONTROLS)
  // =========================================================================
  const find = root.querySelector('#sj-find') as HTMLInputElement;
  const supFilter = root.querySelector('#sj-supplier-filter') as HTMLSelectElement | null;
  const kind = root.querySelector('#sj-date-kind') as HTMLSelectElement;
  const from = root.querySelector('#sj-date-from') as HTMLInputElement;
  const to = root.querySelector('#sj-date-to') as HTMLInputElement;
  const statusButtons = root.querySelectorAll('[data-sj-status]') as NodeListOf<HTMLButtonElement>;
  const daily = root.querySelector('#sj-daily') as HTMLElement;
  const recap = root.querySelector('#sj-recap') as HTMLButtonElement;

  function filteredDailyRows() {
    const query = find.value.trim().toLowerCase();
    const dailyTotals = new Map<
      string,
      { date: string; sku: string; name: string; sj: number; masuk: number; hasSj: boolean; hasMasuk: boolean }
    >();
    for (const [source, side] of [
      [register, 'sj'],
      [receipts, 'masuk'],
    ] as const) {
      for (const row of source) {
        const date = parseDate(row.tgl);
        const sku = normSku(row.sku || row.barcode);
        if (!date || !sku) continue;
        if (query && ![documentNumber(row), sku, String(row.nama || '')].some((v) => v.toLowerCase().includes(query))) continue;
        const key = JSON.stringify([date, sku]);
        const total = dailyTotals.get(key) || { date, sku, name: row.nama || sku, sj: 0, masuk: 0, hasSj: false, hasMasuk: false };
        total[side] += Number(row.qty || 0);
        if (side === 'sj') total.hasSj = true;
        else total.hasMasuk = true;
        dailyTotals.set(key, total);
      }
    }
    return [...dailyTotals.values()]
      .filter(
        (row) =>
          (!from.value || row.date >= from.value) &&
          (!to.value || row.date <= to.value) &&
          (kind.value !== 'sj' || row.hasSj) &&
          (kind.value !== 'receipt' || row.hasMasuk)
      )
      .sort((a, b) => b.date.localeCompare(a.date) || a.name.localeCompare(b.name));
  }

  function filterDocuments() {
    const query = find.value.trim().toLowerCase();
    let visible = 0;
    const counts: Record<HistoryQueueFilter, number> = { all: 0, menunggu: 0, proses: 0, periksa: 0, selesai: 0 };
    (root as HTMLElement).querySelectorAll<HTMLTableRowElement>('[data-sj-doc]').forEach((row) => {
      const doc = row.dataset.sjDoc!;
      const detail = row.nextElementSibling as HTMLTableRowElement;
      const items = [...detail.querySelectorAll<HTMLTableRowElement>('[data-sj-item]')];
      const docMatch = Boolean(
        query &&
          (JSON.parse(doc)[0].toLowerCase().includes(query) ||
            (row.cells[1]?.textContent || '').toLowerCase().includes(query))
      );
      const productMatch = items.map((item) =>
        [item.cells[0].textContent, item.cells[1].textContent].some((value) => value?.toLowerCase().includes(query))
      );
      const dates = [
        ...(kind.value === 'receipt' ? [] : sjDates.get(doc) || []),
        ...(kind.value === 'sj' ? [] : receiptDates.get(doc) || []),
      ];
      const dateMatch =
        (!from.value && !to.value) ||
        dates.some((date) => (!from.value || date >= from.value) && (!to.value || date <= to.value));
      const wantedSup = supFilter ? supFilter.value : '';
      const rowSups = (row.dataset.sjSuppliers || '').split('|').filter(Boolean);
      const supMatch = !wantedSup || rowSups.includes(wantedSup);
      const queue = row.dataset.sjQueue as HistoryQueueFilter;
      const filterMatch = dateMatch && supMatch && (!query || docMatch || productMatch.some(Boolean));
      if (filterMatch) {
        counts[queue]++;
        counts.all++;
      }
      row.hidden = !filterMatch || (historyStatusFilter !== 'all' && queue !== historyStatusFilter);
      const button = row.querySelector('[data-sj-detail]')!;
      detail.hidden = row.hidden || button.getAttribute('aria-expanded') !== 'true';
      items.forEach((item, index) => {
        item.hidden = Boolean(query && !docMatch && !productMatch[index]);
      });
      if (!row.hidden) visible++;
    });

    statusButtons.forEach((button) => {
      const key = button.dataset.sjStatus as HistoryQueueFilter;
      const active = key === historyStatusFilter;
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', String(active));
      button.querySelector('span')!.textContent = '(' + fmtNum(counts[key]) + ')';
    });

    if (!daily.hidden) {
      daily.innerHTML =
        '<table><thead><tr><th>Tanggal</th><th>SKU</th><th>Produk</th><th class="right">Qty SJ</th><th class="right">Qty Masuk</th><th class="right">Selisih</th></tr></thead><tbody>' +
        (filteredDailyRows()
          .map(
            (row) =>
              '<tr><td class="mono">' + esc(row.date.split('-').reverse().join('/')) + '</td><td class="mono">' + esc(row.sku) + '</td><td>' + esc(row.name) + '</td><td class="right num">' + fmtNum(row.sj) + '</td><td class="right num">' + fmtNum(row.masuk) + '</td><td class="right num">' + (row.masuk > row.sj ? '+' : '') + fmtNum(row.masuk - row.sj) + '</td></tr>'
          )
          .join('') || '<tr><td colspan="6" class="muted" style="text-align:center;padding:18px">Tidak ada produk yang cocok.</td></tr>') +
        '</tbody></table>';
    }
    root.querySelector('#sj-filter-count')!.textContent = visible
      ? fmtNum(visible) + ' dokumen ditemukan'
      : 'Tidak ada dokumen yang cocok dengan filter ini.';
  }

  statusButtons.forEach((button) => {
    button.onclick = () => {
      historyStatusFilter = (button.dataset.sjStatus || 'all') as HistoryQueueFilter;
      filterDocuments();
    };
  });
  recap.onclick = () => {
    daily.hidden = !daily.hidden;
    recap.setAttribute('aria-expanded', String(!daily.hidden));
    filterDocuments();
  };
  [find, supFilter, kind, from, to].forEach((input) => input?.addEventListener('input', filterDocuments));
  supFilter?.addEventListener('change', filterDocuments);
  filterDocuments();

  (root as HTMLElement).querySelector<HTMLButtonElement>('#sj-export')!.onclick = () => {
    if (typeof XLSX === 'undefined') {
      showToast('Library Excel belum siap. Coba refresh halaman.', 'warn');
      return;
    }
    const visible = [...(root as HTMLElement).querySelectorAll<HTMLTableRowElement>('[data-sj-doc]')].filter((r) => !r.hidden);
    if (!visible.length && !filteredDailyRows().length) {
      showToast('Tidak ada dokumen yang cocok dengan filter.', 'warn');
      return;
    }
    const selected = new Map(
      visible.map((row) => [
        row.dataset.sjDoc,
        new Set(
          [...row.nextElementSibling!.querySelectorAll<HTMLTableRowElement>('[data-sj-item]')]
            .filter((item) => !item.hidden)
            .map((item) => item.cells[0].textContent || '')
        ),
      ])
    );
    const included = (key) => (row) => selected.get(key(row))?.has(normSku(row.sku || row.barcode));
    const sortDate = (a, b) => String(a.tgl || '').localeCompare(String(b.tgl || ''));
    const book = XLSX.utils.book_new();
    const sheet = (name, hdr, rows, widths) => {
      const ws = XLSX.utils.aoa_to_sheet([hdr, ...rows]);
      ws['!cols'] = widths.map((wch) => ({ wch }));
      ws['!autofilter'] = { ref: ws['!ref'] };
      XLSX.utils.book_append_sheet(book, ws, name);
    };
    sheet(
      'Surat Jalan',
      ['Receiving ID', 'Tanggal SJ', 'No. SJ', 'No. PO', 'SKU', 'Nama Barang', 'Qty SJ', 'Supplier', 'Plat', 'Pengemudi', 'Admin', 'Keterangan', 'Keterangan Produk'],
      register
        .filter(included(scopedKeyForRegister))
        .sort(sortDate)
        .map((r) => [r.receivingId || r.arrivalId || '', r.tgl, r.sjNumber || documentNumber(r), r.poNumber || r.po_delivery_number || '', r.sku, r.nama, Number(r.qty || 0), r.supplier, r.vehicle_plate_number || r.noPlat, r.driver_name || r.driver, r.created_by || '', r.ket || '', r.productNote || '']),
      [22, 14, 20, 20, 15, 40, 12, 24, 16, 20, 20, 32, 42]
    );
    sheet(
      'Barang Masuk',
      ['Receiving ID', 'Tanggal Masuk', 'No. SJ', 'No. PO', 'SKU', 'Nama Barang', 'Qty Masuk', 'Lokasi', 'Keterangan'],
      receipts.filter(r=>!r.packingLine)
        .filter(included(scopedKeyForReceipt))
        .sort(sortDate)
        .map((r) => [r.arrivalId || r.receivingId || '', r.tgl, r.sjNumber || documentNumber(r), r.poNumber || r.po_delivery_number || '', r.sku, r.nama, Number(r.qty || 0), r.lok, r.ket || '']),
      [22, 14, 20, 20, 15, 40, 12, 16, 32]
    );
    if (warehouse === 'gp1') sheet('Packingan',
      ['Tanggal SJ','No. SJ','PO','SKU','Nama Barang','Qty Packingan','PIC','Waktu (WIB)'],
      register.filter(included(scopedKeyForRegister)).filter(r=>r.gp1Packing).map(r=>[r.tgl,r.noDoc,r.poNumber,r.sku,r.nama,r.gp1Packing.qty,r.gp1Packing.by,r.gp1Packing.at]),
      [15,22,22,15,40,14,24,24]);
    const differences: unknown[][] = [];
    for (const [doc, skus] of selected) {
      for (const [sku, item] of docs.get(doc!) || []) {
        if (!skus.has(sku) || item.received === item.expected) continue;
        differences.push([
          JSON.parse(doc!)[0],
          sku,
          item.nama,
          [...(sjDates.get(doc!) || [])].sort().join(', '),
          [...(receiptDates.get(doc!) || [])].sort().join(', '),
          item.expected,
          item.received,
          Math.max(0, item.expected - item.received),
          Math.max(0, item.received - item.expected),
        ]);
      }
    }
    sheet(
      'Selisih',
      ['No. Dokumen', 'SKU', 'Nama Barang', 'Tanggal Surat Jalan', 'Tanggal Barang Masuk', 'Qty SJ', 'Qty Masuk', 'Kurang', 'Lebih'],
      differences,
      [22, 15, 45, 24, 25, 12, 13, 12, 12]
    );
    sheet(
      'Gap Produk Harian',
      ['Tanggal', 'SKU', 'Produk', 'Qty SJ', 'Qty Masuk', 'Gap (Masuk - SJ)'],
      filteredDailyRows().map((row) => [row.date, row.sku, row.name, row.sj, row.masuk, row.masuk - row.sj]),
      [16, 16, 45, 13, 13, 22]
    );
    XLSX.writeFile(book, 'Riwayat-Surat-Jalan-' + todayISO() + '.xlsx');
  };

  root.querySelectorAll('[data-sj-detail]').forEach((button) => {
    const row = button.closest('tr')!;
    row.addEventListener('click', (event) => {
      if (!(event.target as HTMLElement).closest('button')) (button as HTMLButtonElement).click();
    });
    (button as HTMLButtonElement).onclick = () => {
      const detail = row.nextElementSibling as HTMLTableRowElement;
      detail.hidden = !detail.hidden;
      button.setAttribute('aria-expanded', String(!detail.hidden));
    };
  });

  function editableDocument(doc: string) {
    if (appState.W.cur !== warehouse) return;
    const data = curData();
    const activeReg = filterActiveRecords(data.inboundRegister);
    const multiDocs = multiArrivalDocKeysFrom(activeReg);
    const match = receiptKeyFor(activeReg);
    const baseKey = extractBaseDatedKey(doc);
    const arrScope = extractArrivalIdFromScopedKey(doc);
    if (
      filterActiveRecords(data.masuk).some((r) => {
        if (!isMasukAncanthoDone(r)) return false;
        if (match(r) !== baseKey) return false;
        if (arrScope) {
          const rArr = String(r.arrivalId || r.receivingId || '').trim();
          if (rArr && rArr !== arrScope) return false;
        }
        return true;
      })
    ) {
      showToast('Dokumen ini sudah Selesai dan terkunci.', 'warn');
      return;
    }
    const lines = activeReg.filter((r) => arrivalScopedDocKey(r, multiDocs) === doc);
    if (lines.some((r) => r.forceCompleted === true)) {
      showToast('Dokumen ini sudah diselesaikan secara administratif oleh Super Admin dan terkunci.', 'warn');
      return;
    }
    if (lines.length) return { data, lines };
    showToast('Surat jalan sudah berubah. Muat ulang daftar.', 'warn');
  }

  (root as HTMLElement).querySelectorAll<HTMLButtonElement>('[data-sj-delete]').forEach((button) => {
    button.onclick = () => {
      const doc = button.dataset.sjDelete!;
      void confirmActionModal({
        title: 'Hapus Surat Jalan',
        message: 'Hapus Surat Jalan ' + label(doc) + ' beserta semua baris SKU?',
        impact: 'Transaksi Barang Masuk dan saldo stok gudang tetap tercatat.',
        impactTone: 'warn',
        confirmLabel: 'Ya, Hapus SJ',
        danger: true,
        onConfirm: () => {
          const current = editableDocument(doc);
          if (!current) return;
          for (const row of current.lines) {
            const before = { ...row };
            stampSoftDeleteMetadata(row);
            recordAuditEvent(current.data, {
              module: 'SURAT_JALAN',
              action: 'SOFT_DELETE',
              entityId: row.id,
              entityLabel: label(doc),
              summary: 'Hapus baris Surat Jalan ' + label(doc),
              before,
              after: row,
            });
          }
          writeWarehouseData(warehouse, current.data);
          renderApp();
          showToast('Surat Jalan dihapus', 'ok');
        },
      });
    };
  });

  (root as HTMLElement).querySelectorAll<HTMLButtonElement>('[data-sj-edit]').forEach((button) => {
    button.onclick = () => {
      const doc = button.dataset.sjEdit!;
      const current = editableDocument(doc);
      if (!current) return;
      const original = JSON.stringify(current.lines);
      const first = current.lines[0];
      const mounted = mountInlineContainer({
        anchor: button.closest<HTMLElement>('td') || root,
        fallbackContainer: root,
        groupScope: root,
        panelKey: 'sj-edit-' + doc,
        mode: 'block',
        toggleIfOpen: true,
      });
      if (!mounted) return;
      const dialog = mounted.panel;
      const closePanel = mounted.close;
      const attr = (value) => 'value="' + esc(value ?? '') + '"';
      const field = (name, lbl, type = 'text', attrs = '') =>
        '<label class="field">' + lbl + '<input class="input" name="' + name + '" type="' + type + '" required ' + attrs + ' /></label>';
      dialog.innerHTML =
        '<div class="app-inline-head"><h3 class="app-inline-title">Edit Surat Jalan — ' + esc(documentNumber(first)) + '</h3><button type="button" class="btn btn-sm" data-cancel>Tutup</button></div>' +
        '<form><div class="form-grid">' +
        field('doc', 'No. Surat Jalan', 'text', attr(documentNumber(first)) + ' maxlength="128"') +
        field('tgl', 'Tanggal Surat Jalan', 'date', attr(first.tgl)) +
        field('supplier', 'Supplier', 'text', attr(first.supplier)) +
        field('plate', 'Plat Kendaraan', 'text', attr(first.vehicle_plate_number || first.noPlat)) +
        '<label class="field">Nama Pengemudi (opsional)<input class="input" name="driver" type="text" maxlength="128" ' + attr(first.driver_name || first.driver) + ' /></label>' +
        '<label class="field">Keterangan (opsional)<textarea name="ket" class="input" maxlength="500">' + esc(first.ket || '') + '</textarea></label></div>' +
        '<p class="muted" style="margin:8px 0 0;font-size:12.5px">Jika nomor dokumen diubah, cocokkan juga No. Dokumen di Barang Masuk.</p>' +
        '<div class="table-wrap" style="margin:12px 0"><table><thead><tr><th>PO</th><th>SKU</th><th>Qty Surat Jalan</th><th>Aksi</th></tr></thead><tbody>' +
        current.lines
          .map(
            (row) =>
              '<tr><td class="mono">' + esc(row.poNumber || row.po_delivery_number || '—') + '</td><td>' + esc(row.sku) + ' · ' + esc(row.nama) + '</td><td><input class="input" type="number" min="1" step="1" required aria-label="Qty ' + esc(row.sku) + '" data-sj-qty ' + attr(row.qty) + '></td><td><button type="button" class="btn btn-sm btn-danger" data-remove-sku aria-pressed="false">Hapus SKU</button></td></tr>'
          )
          .join('') +
        '</tbody></table></div><div class="app-inline-actions"><button type="button" class="btn" data-cancel>Batal</button><button class="btn btn-primary" type="submit">Simpan Perubahan</button></div></form>';
      dialog.querySelectorAll<HTMLButtonElement>('[data-cancel]').forEach((b) => { b.onclick = () => closePanel(); });
      const editor = dialog.querySelector('form')!;
      const removeButtons = Array.from(dialog.querySelectorAll<HTMLButtonElement>('[data-remove-sku]'));
      const removed = new Set<number>();
      removeButtons.forEach((rmBtn, index) => {
        rmBtn.onclick = () => {
          if (!removed.delete(index)) {
            if (removed.size === removeButtons.length - 1) {
              showToast('Sisakan minimal satu SKU atau hapus dokumen.', 'warn');
              return;
            }
            removed.add(index);
          }
          const marked = removed.has(index);
          rmBtn.textContent = marked ? 'Urungkan' : 'Hapus SKU';
          rmBtn.setAttribute('aria-pressed', String(marked));
          rmBtn.closest('tr')!.querySelector<HTMLInputElement>('[data-sj-qty]')!.disabled = marked;
        };
      });
      editor.onsubmit = (event) => {
        event.preventDefault();
        const latest = editableDocument(doc);
        if (!latest || JSON.stringify(latest.lines) !== original) {
          showToast('Data berubah. Buka ulang editor.', 'warn');
          return;
        }
        const values = new FormData(editor);
        const nextDoc = documentNumber({ noDoc: values.get('doc') });
        const header = validateSuratJalanHeader({
          tgl: values.get('tgl'),
          supplier: values.get('supplier'),
          noDoc: nextDoc,
          po_delivery_number: nextDoc,
          vehicle_plate_number: values.get('plate'),
          driver_name: values.get('driver'),
        });
        if (header.ok === false) {
          showToast(header.error, 'warn');
          return;
        }
        const target = datedKey(header.data);
        const currentBaseDoc = extractBaseDatedKey(doc);
        const currentArrivalKey = getArrivalGroupKey(latest.lines[0]);
        const editingIds = new Set(latest.lines.map((r) => r.id));
        const sameArrivalOthers = filterActiveRecords(latest.data.inboundRegister).filter(
          (r) => !editingIds.has(r.id) && getArrivalGroupKey(r) === currentArrivalKey
        );
        const resolve = receiptKeyFor([...filterActiveRecords(latest.data.inboundRegister).filter((r) => !editingIds.has(r.id)), header.data]);
        if (
          target !== currentBaseDoc &&
          (sameArrivalOthers.some((r) => datedKey(r) === target) ||
            filterActiveRecords(latest.data.masuk).some((r) => {
              if (!isMasukAncanthoDone(r) || resolve(r) !== target) return false;
              const rArr = String(r.arrivalId || r.receivingId || '').trim();
              return !rArr || rArr === currentArrivalKey;
            }))
        ) {
          showToast('Nomor dokumen pada kedatangan ini sudah dipakai atau sudah Selesai.', 'warn');
          return;
        }
        const quantities = Array.from(dialog.querySelectorAll<HTMLInputElement>('[data-sj-qty]'), (input) => Number(input.value));
        if (quantities.some((qty, index) => !removed.has(index) && (!Number.isSafeInteger(qty) || qty <= 0))) {
          showToast('Qty harus bilangan bulat positif.', 'warn');
          return;
        }
        latest.lines.forEach((row, index) => {
          const before = { ...row };
          if (removed.has(index)) {
            stampSoftDeleteMetadata(row);
            recordAuditEvent(latest.data, {
              module: 'SURAT_JALAN',
              action: 'SOFT_DELETE',
              entityId: row.id,
              entityLabel: label(doc),
              summary: 'Hapus SKU ' + row.sku + ' dari Surat Jalan ' + label(doc),
              before,
              after: row,
            });
            return;
          }
          const preservedPo = row.poNumber || (row.po_delivery_number !== row.noDoc ? row.po_delivery_number : '') || nextDoc;
          Object.assign(
            row,
            buildSuratJalanRecord(
              {
                ...header.data,
                arrivalId: row.arrivalId,
                receivingId: row.receivingId,
                arrivalTime: row.arrivalTime,
                poTargetQty: row.poTargetQty,
                sjNumber: nextDoc,
                poNumber: preservedPo,
                noDoc: nextDoc,
                po_delivery_number: preservedPo,
                qty: quantities[index],
              },
              row,
              row
            ),
            { ket: String(values.get('ket') || '').trim().slice(0, 500) }
          );
          recordAuditEvent(latest.data, {
            module: 'SURAT_JALAN',
            action: 'UPDATE',
            entityId: row.id,
            entityLabel: nextDoc,
            summary: 'Koreksi Surat Jalan ' + label(doc),
            before,
            after: row,
          });
        });
        writeWarehouseData(warehouse, latest.data);
        closePanel();
        renderApp();
        showToast('Surat Jalan diperbarui', 'ok');
      };
      setTimeout(() => dialog.querySelector<HTMLInputElement>('input[name="doc"]')?.focus(), 20);
    };
  });
}

// =========================================================================
// SIMPLIFIED 2-STEP VEHICLE ARRIVAL & SURAT JALAN FORM
// =========================================================================
function renderSimplifiedCreateFormHtml(
  state: BuilderState,
  warehouseName: string,
  master: any[],
  masterByCode: Map<string, any>,
  existingRegister: any[],
  existingReceipts: any[]
): string {
  let poCount = 0;
  let skuCount = 0;
  let qtyTotal = 0;
  let invalidSkuCount = 0;
  let dupInsideDraft = false;

  const seenDraftLines = new Set<string>();
  const seenDraftSjs = new Set<string>();
  for (const sj of state.sjs) {
    const sjRef = normalizeDocRef(sj.sjNumber);
    if (sjRef) {
      if (seenDraftSjs.has(sjRef)) dupInsideDraft = true;
      seenDraftSjs.add(sjRef);
    }
    for (const po of sj.pos) {
      poCount++;
      const poRef = normalizeDocRef(po.poNumber);
      for (const it of po.items) {
        skuCount++;
        const resolved = masterByCode.get(normSku(it.sku)) || masterByCode.get(normBarcode(it.barcode || it.sku));
        if (it.sku && !resolved) invalidSkuCount++;
        const q = Number(it.qty || 0);
        if (q > 0) qtyTotal += q;
        const lk = `${sjRef}|${poRef}|${resolved ? normSku(resolved.sku) : normSku(it.sku)}`;
        if (sjRef && poRef && it.sku) {
          if (seenDraftLines.has(lk)) dupInsideDraft = true;
          seenDraftLines.add(lk);
        }
      }
    }
  }
  const plateRef = normalizeVehiclePlate(state.vehiclePlate);
  const repeatCheck = inspectRepeatedSjMatches(state, existingRegister, existingReceipts);
  const displayReceivingId = state.receivingId || state.arrivalId || generateReceivingId(state.tgl);

  let html =
    '<div class="card" id="va-builder-root" style="margin-bottom:16px;border-color:var(--accent-border)">' +
    '<div class="card-header">' +
    '<div><div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">' +
    '<h2 class="card-title" style="margin:0">' +
    (state.editingArrivalKey ? 'Edit Kedatangan (' + esc(state.vehiclePlate) + ')' : 'Buat Kedatangan & Surat Jalan') +
    '</h2>' +
    '<span class="va-rcv-badge" title="Receiving ID unik otomatis">' + esc(displayReceivingId) + '</span>' +
    '<span class="va-pill">' + esc(warehouseName) + '</span>' +
    '</div>' +
    '<p class="muted" style="margin:4px 0 0;font-size:12.5px">Isi plat mobil, supplier, nomor SJ, PO, SKU, dan Qty dokumen. Satu kedatangan dapat memuat beberapa SJ &amp; PO.</p></div>' +
    '<button type="button" class="btn btn-sm" id="va-cancel-edit-builder">Tutup</button>' +
    '</div>';

  if (state.lockedSjNumbers.length > 0) {
    html +=
      '<div class="inline-alert warn" style="margin:0 0 12px">SJ berikut sudah Selesai dan terkunci: <strong>' +
      esc(state.lockedSjNumbers.join(', ')) +
      '</strong></div>';
  }

  // STEP 1 — ESSENTIAL ARRIVAL INFO
  html +=
    '<div class="sj-form-section">' +
    '<div class="sj-form-section-title">1. Informasi Kedatangan Mobil</div>' +
    '<div class="form-grid">' +
    '<label class="field">Tanggal *<input class="input" id="va-b-tgl" type="date" value="' + esc(state.tgl || todayISO()) + '" required /></label>' +
    '<label class="field">Plat Mobil *<input class="input mono" id="va-b-plate" list="sj-plates" autocapitalize="characters" maxlength="64" placeholder="Mis. B 1234 ABC" value="' + esc(state.vehiclePlate) + '" required /></label>' +
    '<label class="field">Supplier *<input class="input" id="va-b-supplier" list="sj-suppliers" maxlength="128" placeholder="Pilih atau ketik supplier" value="' + esc(state.supplier) + '" required /></label>' +
    '<label class="field">Admin *<input class="input" id="va-b-admin" maxlength="120" value="' + esc(state.adminName) + '" required /></label>' +
    '<label class="field">Pengemudi (opsional)<input class="input" id="va-b-driver" maxlength="128" placeholder="Opsional" value="' + esc(state.driverName) + '" /></label>' +
    '<label class="field">Catatan (opsional)<input class="input" id="va-b-ket" maxlength="500" placeholder="Opsional" value="' + esc(state.ket || '') + '" /></label>' +
    '</div>' +
    (repeatCheck.plateHistoryCount > 0 && repeatCheck.lastPlateArrival && !state.editingArrivalKey
      ? '<div class="inline-alert info" style="margin:10px 0 0;font-size:12.5px">ℹ Plat <strong>' + esc(plateRef) + '</strong> pernah datang ' + fmtNum(repeatCheck.plateHistoryCount) + 'x sebelumnya (terakhir: ' + esc(repeatCheck.lastPlateArrival.receivingId) + ', ' + esc(formatDateId(repeatCheck.lastPlateArrival.tgl)) + '). Akan disimpan terpisah dengan ID <strong>' + esc(displayReceivingId) + '</strong>.</div>'
      : '') +
    '</div>';

  // STEP 2 — MULTI-SJ / MULTI-PO / MULTI-SKU
  html += '<div class="sj-form-section"><div class="sj-form-section-title">2. Dokumen Surat Jalan, PO &amp; Barang</div>';

  state.sjs.forEach((sj, si) => {
    html +=
      '<div class="va-builder-sj" data-b-sj="' + si + '">' +
      '<div class="va-builder-sj-head">' +
      '<div style="display:flex;flex-wrap:wrap;gap:10px;flex:1;min-width:220px">' +
      '<label class="field" style="flex:1;min-width:190px;margin:0">No. Surat Jalan' + (state.sjs.length > 1 ? ' #' + (si + 1) : '') + ' *<input class="input mono" data-b-sj-no="' + si + '" maxlength="128" placeholder="Mis. SJ-2026-001" value="' + esc(sj.sjNumber) + '" required /></label>' +
      '<label class="field" style="flex:1;min-width:170px;margin:0">Supplier Khusus SJ (opsional)<input class="input" list="sj-suppliers" data-b-sj-sup="' + si + '" maxlength="128" placeholder="Default: ' + esc(state.supplier || 'Supplier di atas') + '" value="' + esc(sj.supplier || '') + '" /></label>' +
      '</div>' +
      '<div style="display:flex;gap:6px;flex-wrap:wrap">' +
      '<button type="button" class="btn btn-sm" data-b-add-po="' + si + '">+ Tambah PO</button>' +
      (state.sjs.length > 1 ? '<button type="button" class="btn btn-sm btn-danger" data-b-del-sj="' + si + '">Hapus SJ</button>' : '') +
      '</div></div>';

    sj.pos.forEach((po, pi) => {
      html +=
        '<div class="va-builder-po" data-b-po="' + si + ':' + pi + '">' +
        '<div class="va-builder-po-head">' +
        '<label class="field" style="flex:1;max-width:320px;margin:0">No. PO' + (sj.pos.length > 1 ? ' #' + (pi + 1) : '') + ' *<input class="input mono" list="sj-pos" data-b-po-no="' + si + ':' + pi + '" maxlength="128" placeholder="Mis. PO-1001" value="' + esc(po.poNumber) + '" required /></label>' +
        '<div style="display:flex;gap:6px;flex-wrap:wrap">' +
        '<button type="button" class="btn btn-sm" data-b-add-item="' + si + ':' + pi + '">+ Tambah SKU</button>' +
        (sj.pos.length > 1 ? '<button type="button" class="btn btn-sm btn-danger" data-b-del-po="' + si + ':' + pi + '">Hapus PO</button>' : '') +
        '</div></div>' +
        '<div class="table-wrap"><table><thead><tr>' +
        '<th style="min-width:170px">SKU / Barcode *</th>' +
        '<th style="min-width:200px">Nama Barang</th>' +
        '<th style="width:115px">Qty SJ *</th>' +
        '<th style="min-width:160px">Catatan (opsional)</th>' +
        '<th style="width:50px" class="right"></th>' +
        '</tr></thead><tbody>';

      po.items.forEach((it, ii) => {
        const qn = Number(it.qty || 0);
        const resolved = resolveMasterProduct(it.sku || it.barcode || '', master, masterByCode);
        const nameCell =
          it.sku && !resolved
            ? '<span style="color:var(--err);font-size:11.5px">Produk tidak ditemukan di Master</span>'
            : resolved
              ? '<strong>' + esc(resolved.nama) + '</strong>' + (resolved.sku ? '<div class="muted mono" style="font-size:11px">' + esc(resolved.sku + (resolved.barcode ? ' · ' + resolved.barcode : '')) + '</div>' : '')
              : '<span class="muted" style="font-size:12px">Ketik nama produk, SKU, atau barcode</span>';

        html +=
          '<tr>' +
          '<td><input class="input" list="sj-products-bc" data-b-item-sku="' + si + ':' + pi + ':' + ii + '" placeholder="Nama produk / SKU / Barcode…" value="' + esc(it.sku || it.barcode || '') + '" /></td>' +
          '<td data-b-item-name="' + si + ':' + pi + ':' + ii + '">' + nameCell + '</td>' +
          '<td><input class="input num" type="number" min="1" step="1" data-b-item-qty="' + si + ':' + pi + ':' + ii + '" placeholder="0" value="' + (qn > 0 ? esc(String(qn)) : '') + '" /></td>' +
          '<td><input class="input" type="text" maxlength="500" aria-label="Keterangan produk" placeholder="Opsional" data-b-note="' + si + ':' + pi + ':' + ii + '" value="' + esc(it.productNote || '') + '" /></td>' +
          '<td class="right">' +
          (po.items.length > 1 ? '<button type="button" class="btn btn-sm btn-danger" data-b-del-item="' + si + ':' + pi + ':' + ii + '" title="Hapus baris">×</button>' : '') +
          '</td></tr>';
      });
      html += '</tbody></table></div></div>';
    });
    html += '</div>';
  });
  html += '</div>';

  // Only show validation/duplication alerts when actually needed (no visual noise!)
  const alertParts: string[] = [];
  if (invalidSkuCount > 0) {
    alertParts.push('<div class="inline-alert warn" style="margin:0 0 8px;font-size:12.5px">✕ ' + fmtNum(invalidSkuCount) + ' SKU belum terdaftar di Master Barang.</div>');
  }
  if (dupInsideDraft) {
    alertParts.push('<div class="inline-alert warn" style="margin:0 0 8px;font-size:12.5px">✕ Terdapat duplikat nomor SJ atau SKU di dalam form kedatangan ini.</div>');
  }
  if (repeatCheck.repeatedSjMatches.length) {
    for (const m of repeatCheck.repeatedSjMatches.slice(0, 4)) {
      alertParts.push(
        '<div class="inline-alert ' +
        (m.classification === 'EXACT_DUPLICATE_CANDIDATE' ? 'warn' : 'info') +
        '" style="margin:0 0 8px;font-size:12px">' +
        esc(m.message) +
        '</div>'
      );
    }
  }
  if (alertParts.length) {
    html += '<div style="margin-bottom:8px">' + alertParts.join('') + '</div>';
  }

  // FOOTER & SUBMISSION
  html +=
    '<div class="va-builder-footer">' +
    '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">' +
    '<button type="button" class="btn btn-sm" id="va-b-add-sj">+ Tambah SJ</button>' +
    '<span class="muted" id="va-b-live-summary" style="font-size:12.5px">Total: <strong>' + fmtNum(state.sjs.length) + ' SJ</strong> · <strong>' + fmtNum(poCount) + ' PO</strong> · <strong>' + fmtNum(skuCount) + ' SKU</strong> · <strong>' + fmtNum(qtyTotal) + ' PCS</strong></span>' +
    '</div>' +
    '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
    '<button type="button" class="btn" id="va-b-reset">Reset</button>' +
    '<button type="button" class="btn btn-primary" id="va-b-save">' + (state.editingArrivalKey ? 'Simpan Perubahan' : 'Simpan Kedatangan') + '</button>' +
    '</div></div>';

  // Keep optional Excel upload neatly tucked in a collapsible disclosure
  html +=
    '<details style="margin-top:12px;padding-top:10px;border-top:1px solid var(--border)"><summary class="btn btn-sm">Impor Surat Jalan dari Excel / CSV</summary>' +
    '<p class="muted" style="margin:8px 0;font-size:12.5px">Satu baris per No. Dokumen, tanggal SJ, dan SKU. Isi Nama Admin di kolom terakhir.</p>' +
    '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">' +
    '<button type="button" class="btn btn-sm" id="sj-bulk-template">Download Template Excel</button>' +
    '<input type="file" accept=".xlsx,.csv" id="sj-bulk-file" aria-label="File Impor Surat Jalan" />' +
    '<button type="button" class="btn btn-primary btn-sm" id="sj-bulk-save" disabled>Simpan Impor</button>' +
    '</div><p id="sj-bulk-result" role="status"></p><div class="table-wrap" id="sj-bulk-preview"></div></details>';

  html += '</div>';
  return html;
}

function bindCreateFormHandlers(
  root: HTMLElement,
  warehouse: string,
  master: any[],
  masterByCode: Map<string, any>,
  _register: any[],
  _receipts: any[]
): void {
  function syncBuilderFromDom() {
    if (!builderState) return;
    const plateEl = (root as HTMLElement).querySelector<HTMLInputElement>('#va-b-plate');
    const tglEl = (root as HTMLElement).querySelector<HTMLInputElement>('#va-b-tgl');
    const drvEl = (root as HTMLElement).querySelector<HTMLInputElement>('#va-b-driver');
    const supEl = (root as HTMLElement).querySelector<HTMLInputElement>('#va-b-supplier');
    const admEl = (root as HTMLElement).querySelector<HTMLInputElement>('#va-b-admin');
    const ketEl = (root as HTMLElement).querySelector<HTMLInputElement>('#va-b-ket');
    if (plateEl) builderState.vehiclePlate = normalizeVehiclePlate(plateEl.value);
    if (tglEl) builderState.tgl = tglEl.value;
    if (drvEl) builderState.driverName = drvEl.value.trim();
    if (supEl) builderState.supplier = supEl.value.trim();
    if (admEl) builderState.adminName = admEl.value.trim();
    if (ketEl) builderState.ket = ketEl.value.trim();

    builderState.sjs.forEach((sj, si) => {
      const sjNoEl = (root as HTMLElement).querySelector<HTMLInputElement>('[data-b-sj-no="' + si + '"]');
      const sjSupEl = (root as HTMLElement).querySelector<HTMLInputElement>('[data-b-sj-sup="' + si + '"]');
      if (sjNoEl) sj.sjNumber = sjNoEl.value.trim();
      if (sjSupEl) sj.supplier = sjSupEl.value.trim();
      sj.pos.forEach((po, pi) => {
        const poNoEl = (root as HTMLElement).querySelector<HTMLInputElement>('[data-b-po-no="' + si + ':' + pi + '"]');
        if (poNoEl) po.poNumber = poNoEl.value.trim();
        po.items.forEach((it, ii) => {
          const skuEl = (root as HTMLElement).querySelector<HTMLInputElement>('[data-b-item-sku="' + si + ':' + pi + ':' + ii + '"]');
          const noteEl = (root as HTMLElement).querySelector<HTMLInputElement | HTMLTextAreaElement>('[data-b-note="' + si + ':' + pi + ':' + ii + '"]');
          if (noteEl) it.productNote = noteEl.value.trim();
          const qtyEl = (root as HTMLElement).querySelector<HTMLInputElement>('[data-b-item-qty="' + si + ':' + pi + ':' + ii + '"]');
          if (skuEl) {
            const raw = skuEl.value.trim();
            const prod = resolveMasterProduct(raw, master, masterByCode);
            it.sku = prod ? normSku(prod.sku) : raw;
            it.barcode = prod ? normBarcode(prod.barcode) : '';
            it.nama = prod ? prod.nama : '';
          }
          if (qtyEl) {
            const qv = Number(qtyEl.value);
            it.qty = Number.isFinite(qv) && qv > 0 ? Math.floor(qv) : 0;
          }
        });
      });
    });
  }

  function updateBuilderLiveSummary() {
    let qtyCnt = 0;
    let skuCnt = 0;
    (root as HTMLElement).querySelectorAll<HTMLInputElement>('[data-b-item-qty]').forEach((inp) => {
      skuCnt++;
      const v = Number(inp.value);
      if (Number.isFinite(v) && v > 0) qtyCnt += Math.floor(v);
    });
    const poCnt = root.querySelectorAll('[data-b-po]').length;
    const sjCnt = root.querySelectorAll('[data-b-sj]').length;
    const sumEl = root.querySelector('#va-b-live-summary');
    if (sumEl) {
      sumEl.innerHTML =
        'Ringkasan: <strong>' + fmtNum(sjCnt) + ' SJ</strong> · <strong>' + fmtNum(poCnt) + ' PO</strong> · <strong>' + fmtNum(skuCnt) + ' SKU</strong> · <strong>' + fmtNum(qtyCnt) + ' PCS</strong>';
    }
  }

  (root as HTMLElement).querySelectorAll<HTMLInputElement>('[data-b-item-sku]').forEach((inp) => {
    const refreshItemName = () => {
      const key = inp.dataset.bItemSku || '';
      const raw = inp.value.trim();
      const prod = resolveMasterProduct(raw, master, masterByCode);
      const cell = root.querySelector('[data-b-item-name="' + key + '"]');
      if (cell) {
        if (!raw) cell.innerHTML = '<span class="muted" style="font-size:12px">Ketik nama produk, SKU, atau barcode</span>';
        else if (prod) cell.innerHTML = '<strong>' + esc(prod.nama) + '</strong>' + (prod.sku ? '<div class="muted mono" style="font-size:11px">' + esc(prod.sku + (prod.barcode ? ' · ' + prod.barcode : '')) + '</div>' : '');
        else cell.innerHTML = '<span style="color:var(--err);font-size:11.5px">Produk tidak ditemukan di Master</span>';
      }
    };
    inp.addEventListener('input', refreshItemName);
    inp.addEventListener('change', () => {
      const prod = resolveMasterProduct(inp.value.trim(), master, masterByCode);
      if (prod && inp.value.trim() !== normSku(prod.sku)) {
        inp.value = normSku(prod.sku);
      }
      refreshItemName();
    });
  });

  (root as HTMLElement).querySelectorAll<HTMLInputElement>('[data-b-item-qty]').forEach((inp) => {
    inp.addEventListener('input', updateBuilderLiveSummary);
  });

  const addSjBtn = (root as HTMLElement).querySelector<HTMLButtonElement>('#va-b-add-sj');
  if (addSjBtn) {
    addSjBtn.onclick = () => {
      syncBuilderFromDom();
      builderState!.sjs.push({ sjNumber: '', supplier: '', pos: [{ poNumber: '', items: [{ sku: '', barcode: '', nama: '', qty: 0 }] }] });
      renderApp();
    };
  }
  (root as HTMLElement).querySelectorAll<HTMLButtonElement>('[data-b-del-sj]').forEach((btn) => {
    btn.onclick = () => {
      syncBuilderFromDom();
      const si = Number(btn.dataset.bDelSj);
      if (builderState!.sjs.length > 1) { builderState!.sjs.splice(si, 1); renderApp(); }
    };
  });
  (root as HTMLElement).querySelectorAll<HTMLButtonElement>('[data-b-add-po]').forEach((btn) => {
    btn.onclick = () => {
      syncBuilderFromDom();
      builderState!.sjs[Number(btn.dataset.bAddPo)]?.pos.push({ poNumber: '', items: [{ sku: '', barcode: '', nama: '', qty: 0 }] });
      renderApp();
    };
  });
  (root as HTMLElement).querySelectorAll<HTMLButtonElement>('[data-b-del-po]').forEach((btn) => {
    btn.onclick = () => {
      syncBuilderFromDom();
      const [si, pi] = (btn.dataset.bDelPo || '').split(':').map(Number);
      if (builderState!.sjs[si] && builderState!.sjs[si].pos.length > 1) { builderState!.sjs[si].pos.splice(pi, 1); renderApp(); }
    };
  });
  (root as HTMLElement).querySelectorAll<HTMLButtonElement>('[data-b-add-item]').forEach((btn) => {
    btn.onclick = () => {
      syncBuilderFromDom();
      const [si, pi] = (btn.dataset.bAddItem || '').split(':').map(Number);
      builderState!.sjs[si]?.pos[pi]?.items.push({ sku: '', barcode: '', nama: '', qty: 0 });
      renderApp();
    };
  });
  (root as HTMLElement).querySelectorAll<HTMLButtonElement>('[data-b-del-item]').forEach((btn) => {
    btn.onclick = () => {
      syncBuilderFromDom();
      const [si, pi, ii] = (btn.dataset.bDelItem || '').split(':').map(Number);
      const po = builderState!.sjs[si]?.pos[pi];
      if (po && po.items.length > 1) { po.items.splice(ii, 1); renderApp(); }
    };
  });

  const resetBuilderBtn = (root as HTMLElement).querySelector<HTMLButtonElement>('#va-b-reset');
  if (resetBuilderBtn) {
    resetBuilderBtn.onclick = () => { builderState = createEmptyBuilderState(); renderApp(); };
  }
  const cancelEditBtn = (root as HTMLElement).querySelector<HTMLButtonElement>('#va-cancel-edit-builder');
  if (cancelEditBtn) {
    cancelEditBtn.onclick = () => { builderState = createEmptyBuilderState(); showCreateForm = false; renderApp(); };
  }

  // Auto-fill last known driver & supplier when a returning vehicle plate is entered (saves re-typing!)
  const plateInputEl = (root as HTMLElement).querySelector<HTMLInputElement>('#va-b-plate');
  if (plateInputEl) {
    plateInputEl.addEventListener('change', () => {
      const pNorm = normalizeVehiclePlate(plateInputEl.value);
      if (!pNorm) return;
      const latestArr = buildVehicleArrivals(_register, _receipts).find((a) => a.vehiclePlate === pNorm);
      if (!latestArr) return;
      const drvEl = (root as HTMLElement).querySelector<HTMLInputElement>('#va-b-driver');
      const supEl = (root as HTMLElement).querySelector<HTMLInputElement>('#va-b-supplier');
      if (drvEl && !drvEl.value.trim() && latestArr.driverName) drvEl.value = latestArr.driverName;
      if (supEl && !supEl.value.trim() && latestArr.suppliers[0]) supEl.value = latestArr.suppliers[0];
      syncBuilderFromDom();
      renderApp();
    });
  }

  const saveBuilderBtn = (root as HTMLElement).querySelector<HTMLButtonElement>('#va-b-save');
  if (saveBuilderBtn) {
    saveBuilderBtn.onclick = () => {
      if (isSavingArrival || warehouse !== appState.W.cur || !builderState) return;
      syncBuilderFromDom();
      const data = curData();
      const isEditing = Boolean(builderState.editingArrivalKey);
      const lockedSet = new Set(builderState.lockedSjNumbers.map(normalizeDocRef));
      const existingReg = Array.isArray(data.inboundRegister) ? data.inboundRegister : [];
      const draftPayload: VehicleArrivalDraftInput = {
        arrivalId: isEditing ? builderState.arrivalId || builderState.editingArrivalKey : undefined,
        receivingId: isEditing ? builderState.receivingId || builderState.arrivalId : builderState.receivingId,
        arrivalTime: builderState.arrivalTime || (formatWibDateTime() + ' WIB'),
        tgl: builderState.tgl,
        vehiclePlate: builderState.vehiclePlate,
        driverName: builderState.driverName,
        supplier: builderState.supplier,
        adminName: builderState.adminName,
        ket: builderState.ket,
        sjs: builderState.sjs,
      };
      const res = validateVehicleArrivalDraft(draftPayload, data.master, existingReg, data.masuk);
      if (res.ok === false) {
        showToast(res.error, 'warn');
        return;
      }
      if (isEditing && lockedSet.size > 0) {
        const collision = res.records.find((r) => lockedSet.has(normalizeDocRef(r.sjNumber || r.noDoc)));
        if (collision) {
          showToast('No. SJ "' + (collision.sjNumber || collision.noDoc) + '" sudah Selesai dan terkunci.', 'warn');
          return;
        }
      }

      const executeCommitArrival = () => {
        if (isSavingArrival || !builderState) return;
        isSavingArrival = true;
        saveBuilderBtn.disabled = true;
        try {
          const latestData = curData();
          appState.masukAdminName = builderState.adminName;
          if (!Array.isArray(latestData.inboundRegister)) latestData.inboundRegister = [];
          if (isEditing) {
            const editKey = builderState.editingArrivalKey;
            const nextById = new Map(res.records.map((r) => [r.id, r]));
            const placedIds = new Set<string>();
            for (let i = 0; i < latestData.inboundRegister.length; i++) {
              const row = latestData.inboundRegister[i];
              if (!row || row.deleted_at || getArrivalGroupKey(row) !== editKey) continue;
              const rowSj = normalizeDocRef(row.sjNumber || row.noDoc || row.po_delivery_number);
              if (lockedSet.has(rowSj)) {
                if (!row.arrivalId) row.arrivalId = res.arrivalId;
                continue;
              }
              if (nextById.has(row.id)) {
                latestData.inboundRegister[i] = nextById.get(row.id)!;
                placedIds.add(row.id);
              } else {
                stampSoftDeleteMetadata(row, { actor: builderState.adminName });
              }
            }
            for (const rec of res.records) {
              if (!placedIds.has(rec.id)) latestData.inboundRegister.push(rec);
            }
            recordAuditEvent(latestData, {
              module: 'SURAT_JALAN',
              action: 'UPDATE_VEHICLE_ARRIVAL',
              entityId: res.arrivalId,
              entityLabel: res.arrivalId + ' · ' + builderState.vehiclePlate,
              actor: builderState.adminName,
              summary: 'Perbarui kedatangan ' + res.arrivalId + ' (' + builderState.vehiclePlate + ': ' + res.summary.sjCount + ' SJ, ' + res.summary.poCount + ' PO, ' + fmtNum(res.summary.totalQty) + ' PCS)',
              after: { receivingId: res.arrivalId, arrivalId: res.arrivalId, plate: builderState.vehiclePlate, ...res.summary },
            });
          } else {
            latestData.inboundRegister.push(...res.records);
            recordAuditEvent(latestData, {
              module: 'SURAT_JALAN',
              action: 'CREATE_VEHICLE_ARRIVAL',
              entityId: res.arrivalId,
              entityLabel: res.arrivalId + ' · ' + builderState.vehiclePlate,
              actor: builderState.adminName,
              summary: 'Catat kedatangan ' + res.arrivalId + ' (' + builderState.vehiclePlate + ': ' + res.summary.sjCount + ' SJ, ' + res.summary.poCount + ' PO, ' + fmtNum(res.summary.totalQty) + ' PCS)',
              after: { receivingId: res.arrivalId, arrivalId: res.arrivalId, plate: builderState.vehiclePlate, ...res.summary },
            });
          }

          if (!Array.isArray(latestData.suppliers)) latestData.suppliers = [];
          const existingSups = new Set(getAllSuppliers(latestData));
          for (const rec of res.records) {
            const sn = normalizeSupplierName(rec.supplier);
            if (sn && !existingSups.has(sn)) {
              latestData.suppliers.push(sn);
              existingSups.add(sn);
            }
          }

          const savedKey = res.arrivalId;
          const savedPlate = builderState.vehiclePlate;
          writeWarehouseData(warehouse, latestData);
          expandedArrivalKeys.add(savedKey);
          builderState = createEmptyBuilderState();
          showCreateForm = false;
          suratJalanTab = 'aktif';
          renderApp();
          showToast((isEditing ? 'Perubahan kedatangan ' : 'Kedatangan ') + savedKey + ' (' + savedPlate + ') tersimpan (' + fmtNum(res.summary.totalQty) + ' PCS)', 'ok');
        } finally {
          isSavingArrival = false;
        }
      };

      // Check for identical SJ + PO + SKU + Qty overlap with a prior arrival -> warn & ask confirmation instead of blind reject/merge!
      const repeatCheck = inspectRepeatedSjMatches(draftPayload, existingReg, data.masuk, data.master);
      if (!isEditing && repeatCheck.hasExactDuplicateWarning) {
        const dupListHtml = repeatCheck.repeatedSjMatches
          .filter((m) => m.classification === 'EXACT_DUPLICATE_CANDIDATE')
          .map(
            (m) =>
              '<li><strong>SJ ' + esc(m.sjNumber) + '</strong> pernah dicatat pada kedatangan <strong class="mono">' + esc(m.previousReceivingId) + '</strong> (' + esc(formatDateId(m.previousTgl)) + ', Plat ' + esc(m.previousPlate) + ', PO: ' + esc(m.previousPoNumbers.join(', ')) + ', Qty SJ ' + fmtNum(m.previousTotalQty) + ', Diterima ' + fmtNum(m.previousReceivedQty) + ', Status: ' + esc(m.previousStatusLabel) + ').</li>'
          )
          .join('');
        void confirmActionModal({
          title: 'Peringatan Pemeriksaan Duplikasi Surat Jalan',
          message:
            '<p style="margin:0">Ditemukan nomor SJ dan rincian PO/SKU/Qty yang sama dengan kedatangan sebelumnya:</p>' +
            '<ul style="margin:8px 0 0 18px;font-size:13px">' + dupListHtml + '</ul>',
          isHtml: true,
          impact: 'Sistem tidak menggabungkan data ini dengan kedatangan lama. Pastikan ini bukan input ganda. Tetap simpan sebagai kedatangan baru terpisah (' + res.arrivalId + ')?',
          impactTone: 'warn',
          confirmLabel: 'Tetap Simpan Terpisah',
          onConfirm: executeCommitArrival,
        });
        return;
      }

      executeCommitArrival();
    };
  }

  // Excel upload inside Create form
  const headers = ['No. Dokumen', 'Tanggal Surat Jalan', 'Supplier', 'Plat Kendaraan', 'Nama Pengemudi', 'SKU', 'Qty', 'Nama Admin'];
  const file = root.querySelector('#sj-bulk-file') as HTMLInputElement | null;
  const saveBulkBtn = root.querySelector('#sj-bulk-save') as HTMLButtonElement | null;
  const resultEl = root.querySelector('#sj-bulk-result');
  const previewEl = root.querySelector('#sj-bulk-preview');
  let uploaded: unknown[][] = [];

  function validateUpload(data) {
    const products = new Map(filterActiveRecords(data.master).map((p) => [normSku(p.sku), p]));
    const existing = filterActiveRecords(data.inboundRegister);
    const prospective = uploaded.slice(1).map((c) => ({ noDoc: c[0], tgl: parseDate(c[1]) }));
    const match = receiptKeyFor([...existing, ...prospective]);
    const done = new Set(filterActiveRecords(data.masuk).filter(isMasukAncanthoDone).map(match));
    const byDoc = new Map<string, any[]>();
    for (const line of existing) {
      const key = datedKey(line);
      if (!byDoc.has(key)) byDoc.set(key, []);
      byDoc.get(key)!.push(line);
    }
    const seen = new Set<string>();
    const docHeaders = new Map<string, string>();
    const fallbackAdmin = ((root as HTMLElement).querySelector<HTMLInputElement>('#va-b-admin')?.value || appState.W.user || '').trim();
    return uploaded.slice(1).flatMap((cells, index) => {
      if (!cells.some((cell) => String(cell ?? '').trim())) return [];
      const [number, date, supplier, plate, driver, skuRaw, quantity] = cells;
      const noDoc = documentNumber({ noDoc: number });
      const tgl = parseDate(date);
      const doc = datedKey({ noDoc, tgl });
      const lines = byDoc.get(doc) || [];
      const admin = String(uploaded[0].length < 8 ? fallbackAdmin : cells[7] ?? '').trim();
      const sku = normSku(skuRaw);
      const qty = Number(quantity);
      const header = validateSuratJalanHeader({ tgl, supplier, po_delivery_number: noDoc, vehicle_plate_number: plate, driver_name: driver });
      const key = JSON.stringify([doc, sku]);
      let error = header.ok === false ? header.error : '';
      const signature = header.ok ? JSON.stringify(header.data) : '';
      if (!error && (!admin || admin.length > 120)) error = 'Isi Nama Admin (maks. 120 karakter)';
      if (!error && !products.has(sku)) error = 'SKU tidak ditemukan di Master Barang';
      if (!error && !(qty > 0 && Number.isSafeInteger(qty))) error = 'Qty harus bilangan bulat positif';
      if (!error && done.has(doc)) error = 'Dokumen sudah Selesai';
      if (!error && (seen.has(key) || lines.some((r) => normSku(r.sku) === sku))) error = 'No. Dokumen, tanggal dan SKU sudah ada';
      if (!error && docHeaders.has(doc) && docHeaders.get(doc) !== signature) error = 'Header berbeda untuk nomor dan tanggal sama';
      if (
        !error &&
        header.ok &&
        lines.some((r) =>
          [r.tgl, r.supplier, r.vehicle_plate_number || r.noPlat, r.driver_name || r.driver].some(
            (v, i) =>
              String(v || '').trim() !==
              [header.data.tgl, header.data.supplier, header.data.vehicle_plate_number, header.data.driver_name][i]
          )
        )
      ) {
        error = 'Header berbeda dari surat jalan yang tersimpan';
      }
      seen.add(key);
      if (header.ok && !docHeaders.has(doc)) docHeaders.set(doc, signature);
      return [{ index: index + 2, doc: noDoc, tgl, admin, driver: header.ok ? header.data.driver_name : driver, plate: header.ok ? header.data.vehicle_plate_number : plate, sku, qty, header, product: products.get(sku), error }];
    });
  }

  function paintUpload(data) {
    const rows = validateUpload(data);
    const errors = rows.filter((r) => r.error).length;
    if (saveBulkBtn) saveBulkBtn.disabled = !rows.length || errors > 0;
    if (resultEl) resultEl.textContent = rows.length + ' baris · ' + errors + ' perlu diperbaiki';
    if (previewEl) {
      previewEl.innerHTML =
        '<table><thead><tr><th>Baris</th><th>No. Dokumen</th><th>Tanggal SJ</th><th>Nama Pengemudi</th><th>No. Plat</th><th>Nama Admin</th><th>SKU</th><th>Qty</th><th>Validasi</th></tr></thead><tbody>' +
        rows
          .map(
            (r) =>
              '<tr><td>' +
              r.index +
              '</td><td class="mono">' +
              esc(r.doc) +
              '</td><td>' +
              esc(r.tgl) +
              '</td><td>' +
              esc(r.driver || '—') +
              '</td><td class="mono">' +
              esc(r.plate || '—') +
              '</td><td>' +
              esc(r.admin) +
              '</td><td class="mono">' +
              esc(r.sku) +
              '</td><td class="num">' +
              esc(r.qty) +
              '</td><td>' +
              esc(r.error || 'Siap') +
              '</td></tr>'
          )
          .join('') +
        '</tbody></table>';
    }
    return rows;
  }

  const bulkTplBtn = (root as HTMLElement).querySelector<HTMLButtonElement>('#sj-bulk-template');
  if (bulkTplBtn) {
    bulkTplBtn.onclick = () => {
      if (typeof XLSX === 'undefined') { showToast('Library Excel belum siap.', 'warn'); return; }
      const book = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([headers]), 'Surat Jalan');
      XLSX.writeFile(book, 'Template-Impor-Surat-Jalan.xlsx');
    };
  }
  if (file) {
    file.onchange = async () => {
      uploaded = [];
      if (saveBulkBtn) saveBulkBtn.disabled = true;
      if (previewEl) previewEl.innerHTML = '';
      if (resultEl) resultEl.textContent = '';
      const selected = file.files?.[0];
      if (!selected) return;
      try {
        const bytes = await selected.arrayBuffer();
        if (file.files?.[0] !== selected || !file.isConnected) return;
        const book = XLSX.read(bytes, { type: 'array', raw: true });
        const rows = XLSX.utils.sheet_to_json(book.Sheets[book.SheetNames[0]], { header: 1, blankrows: true }) as unknown[][];
        const expected = rows[0]?.length === 7 ? headers.slice(0, 7) : headers;
        if (!expected.every((title, i) => String(rows[0]?.[i] ?? '').trim().toLowerCase() === title.toLowerCase())) {
          if (resultEl) resultEl.textContent = 'Susunan kolom belum sesuai template.';
          return;
        }
        uploaded = rows;
        paintUpload(curData());
      } catch {
        if (resultEl) resultEl.textContent = 'File gagal dibaca. Gunakan template Excel atau CSV.';
      }
    };
  }
  if (saveBulkBtn) {
    saveBulkBtn.onclick = () => {
      if (warehouse !== appState.W.cur) return;
      const data = curData();
      const rows = paintUpload(data);
      if (!rows.length || rows.some((r) => r.error)) return;
      const added = rows.flatMap((row) =>
        row.header.ok && row.product
          ? [{ ...buildSuratJalanRecord({ ...row.header.data, qty: row.qty }, row.product), created_by: row.admin, updated_by: row.admin }]
          : []
      );
      if (added.length !== rows.length) return;
      data.inboundRegister = [...(data.inboundRegister || []), ...added];
      recordAuditEvent(data, {
        module: 'SURAT_JALAN',
        action: 'BULK_UPLOAD',
        entityLabel: 'Impor Surat Jalan',
        summary: 'Impor ' + added.length + ' baris Surat Jalan',
        after: { ids: added.map((r) => r.id) },
      });
      writeWarehouseData(warehouse, data);
      showCreateForm = false;
      suratJalanTab = 'aktif';
      renderApp();
      showToast(added.length + ' baris Surat Jalan disimpan', 'ok');
    };
  }
}

// Manual reconciliation links existing receipt IDs only. Never create a stock movement.
function receiptPickerData(data: any, lineId: string) {
  const arrivals = buildVehicleArrivals(data.inboundRegister, data.masuk);
  const used = new Set<string>();
  const totals = new Map<string,number>();
  const lines = arrivals.flatMap(a => a.sjs.flatMap(sj => sj.pos.flatMap(po => po.lines)));
  for (const entry of lines) {
    totals.set(entry.lineId, entry.receivedQty);
    for (const r of entry.receipts) used.add(r._allocatedFromId || r.id);
  }
  const target = lines.find(l => l.lineId === lineId);
  if (!target || target.line.forceCompleted || target.allReceiptsDone && target.receipts.length > 0) return null;
  const line = target.line;
  const candidates = filterActiveRecords(data.masuk).filter(r => {
    if (!r.id || used.has(r.id) || r.inboundLineId || isMasukAncanthoDone(r) || r.stockRemoval || !(Number(r.qty) > 0)) return false;
    if (r.arrivalId || r.receivingId || r.sjApprovalDocument || /adjustment\s*dcc/i.test(r.ket || '')) return false;
    if (!line.sku || normSku(r.sku) !== normSku(line.sku)) return false;
    if (r.barcode && line.barcode && normBarcode(r.barcode) !== normBarcode(line.barcode)) return false;
    return [r.noDoc,r.sjNumber,r.poNumber,r.po_delivery_number].every(v => {
      const ref = normalizeDocRef(v || '');
      return !ref || ref === '-' || ref === normalizeDocRef(target.sjNumber) || ref === normalizeDocRef(target.poNumber);
    });
  });
  return {target, candidates, totals};
}

function openReceiptPicker(warehouse: string, lineId: string, triggerBtn?: HTMLElement | null) {
  const allowed = () => warehouse === appState.W.cur && ['admin','super_admin'].includes(getEffectiveRole());
  if (!allowed()) return;
  const initial = receiptPickerData(curData(), lineId);
  if (!initial) return showToast('Baris SJ sudah berubah atau selesai.', 'warn');
  const {target,candidates} = initial;
  const line = target.line;
  const plate = (r:any) => normalizeVehiclePlate(r.vehicle_plate_number || r.noPlat || '');
  const sameTrip = (r:any) => r.tgl === line.tgl && plate(r) === plate(line);
  const mounted = mountInlineContainer({
    anchor: triggerBtn || null,
    fallbackContainer: document.getElementById('view-root') || document.body,
    groupScope: triggerBtn?.closest<HTMLElement>('.va-sj-block') || document.getElementById('view-root') || document.body,
    panelKey: 'pick-receipt-' + lineId,
    mode: 'table-row',
    toggleIfOpen: true,
  });
  if (!mounted) return;
  const dlg = mounted.panel;
  const closePanel = mounted.close;
  dlg.innerHTML =
    '<div class="app-inline-head">' +
    '<div><h4 class="app-inline-title">Hubungkan Barang Masuk ke Baris SJ</h4>' +
    '<p class="app-inline-sub">Pilih transaksi Barang Masuk existing yang cocok. Saldo stok tidak ditambahkan lagi.</p></div>' +
    '<button type="button" class="btn btn-sm" data-pk-cancel>Tutup</button></div>' +
    '<div class="app-inline-meta">' +
    '<span><span class="muted">SJ / PO:</span> <strong class="mono">' + esc(target.sjNumber + ' · ' + target.poNumber) + '</strong></span>' +
    '<span><span class="muted">SKU:</span> <strong class="mono">' + esc(line.sku) + '</strong></span>' +
    '<span><span class="muted">Produk:</span> <strong>' + esc(line.nama) + '</strong></span>' +
    '<span><span class="muted">Qty SJ / Aktual:</span> <strong class="num">' + fmtNum(target.expectedQty) + ' / ' + fmtNum(target.receivedQty) + ' PCS</strong></span>' +
    '</div>' +
    '<input class="input" type="search" data-pk-search placeholder="Cari tanggal, plat, petugas, lokasi atau EXP…" aria-label="Cari Barang Masuk" style="margin-bottom:8px">' +
    '<div class="table-wrap" style="max-height:260px"><table><thead><tr><th>Pilih</th><th>Tanggal</th><th>Plat</th><th>Petugas</th><th>Lokasi</th><th>EXP</th><th class="right">Qty</th></tr></thead><tbody></tbody></table></div>' +
    '<div class="app-confirm-impact is-warn" data-pk-diff-warn style="display:none">Tanggal atau nomor plat transaksi berbeda dengan kedatangan ini. Pastikan kendaraan yang dipilih benar sebelum menghubungkan.</div>' +
    '<div class="app-confirm-impact">Hanya penerimaan SKU ini yang belum terhubung dan belum selesai. Menghubungkan tidak mengubah saldo stok.</div>' +
    '<p role="status" data-pk-status style="margin:8px 0 0;font-size:12.5px;font-weight:600"></p>' +
    '<p class="app-inline-err" data-pk-err role="alert"></p>' +
    '<div class="app-inline-actions"><button type="button" class="btn" data-pk-cancel>Batal</button><button type="button" class="btn btn-primary" data-pk-save disabled>Hubungkan</button></div>';

  const cancelBtns = Array.from(dlg.querySelectorAll<HTMLButtonElement>('[data-pk-cancel]'));
  const save = dlg.querySelector<HTMLButtonElement>('[data-pk-save]')!;
  const body = dlg.querySelector('tbody')!;
  const status = dlg.querySelector<HTMLElement>('[data-pk-status]')!;
  const errEl = dlg.querySelector<HTMLElement>('[data-pk-err]')!;
  const diffWarn = dlg.querySelector<HTMLElement>('[data-pk-diff-warn]')!;
  const search = dlg.querySelector<HTMLInputElement>('[data-pk-search]')!;
  const selected = new Set<number>();
  const indexes = candidates.map((_,i)=>i).sort((a,b)=>Number(sameTrip(candidates[b]))-Number(sameTrip(candidates[a])) || b-a);
  const total = () => Array.from(selected).reduce((sum,i)=>sum+Number(candidates[i].qty),0);
  function update() {
    save.disabled = !selected.size;
    const hasDiffTrip = Array.from(selected).some((i) => !sameTrip(candidates[i]));
    diffWarn.style.display = hasDiffTrip ? '' : 'none';
    status.textContent = selected.size + ' dipilih · +' + fmtNum(total()) + ' PCS · Aktual setelah dihubungkan: ' + fmtNum(target.receivedQty+total()) + ' PCS';
  }
  function draw() {
    const query = search.value.toLowerCase().trim();
    body.innerHTML = indexes.map(i => {
      const r = candidates[i];
      const values = [r.tgl,plate(r),r.by,r.lok,r.exp,fmtNum(r.qty)];
      if (!values.join(' ').toLowerCase().includes(query)) return '';
      return '<tr><td><input type="checkbox" aria-label="Pilih penerimaan ' + (i+1) + '" value="' + i + '"' + (selected.has(i)?' checked':'') + '></td>' +
        values.map((v, idx)=>'<td' + (idx === 5 ? ' class="right num"' : '') + '>'+esc(String(v || '—'))+'</td>').join('')+'</tr>';
    }).join('') || '<tr><td colspan="7" class="muted" style="text-align:center;padding:12px">Tidak ada penerimaan yang cocok. Periksa gudang, SKU, barcode dan nomor dokumen di Barang Masuk.</td></tr>';
  }
  body.onchange = event => {
    const box = event.target as HTMLInputElement;
    if (box.checked) selected.add(Number(box.value)); else selected.delete(Number(box.value));
    errEl.textContent = '';
    update();
  };
  search.oninput = draw;
  let busy = false;
  cancelBtns.forEach((b) => { b.onclick = () => { if (!busy) closePanel(); }; });
  save.onclick = async () => {
    if (busy || !selected.size || !allowed()) return;
    const ids = Array.from(selected);
    const chosenReceiptIds = ids.map((i) => String(candidates[i].id || '')).filter(Boolean);
    const hasDiffTrip = ids.some((i) => !sameTrip(candidates[i]));
    const ok = await confirmActionModal({
      title: 'Konfirmasi Hubungkan Barang Masuk',
      message:
        'Hubungkan ' + chosenReceiptIds.length + ' penerimaan (+' + fmtNum(total()) + ' PCS) ke SJ ' + target.sjNumber + ' · ' + line.sku + '?',
      impact:
        (hasDiffTrip ? 'Perhatian: Tanggal atau plat berbeda dengan kedatangan ini. ' : '') +
        'Saldo stok gudang tidak akan ditambahkan lagi.',
      impactTone: hasDiffTrip ? 'warn' : 'info',
      confirmLabel: 'Konfirmasi Hubungkan',
    });
    if (!ok) return;
    busy = true;
    errEl.textContent = '';
    save.disabled = true;
    save.textContent = 'Menghubungkan…';
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (appState.appAuthToken) headers['X-App-Auth'] = appState.appAuthToken;
    if (appState.pinSessionToken) headers['X-Pin-Token'] = appState.pinSessionToken;
    const actorName = String(window.__sgpCloud?.getUser?.()?.displayName || appState.masukAdminName || appState.W.user || 'Admin');
    try {
      const resp = await fetch('/api/surat-jalan/link-receipt', {
        method: 'POST',
        credentials: 'include',
        headers,
        body: JSON.stringify({
          warehouseId: warehouse,
          receiptIds: chosenReceiptIds,
          targetLineId: lineId,
          actorName,
          idempotencyKey: 'lnk_pick_' + lineId + '_' + Date.now(),
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || !json?.ok) {
        errEl.textContent = String(json?.error || 'Gagal menghubungkan transaksi (HTTP ' + resp.status + ').');
        busy = false;
        save.disabled = false;
        save.textContent = 'Hubungkan';
        return;
      }
      closePanel();
      try { await pullSharedWarehouseState(true); } catch { /* SSE fallback */ }
      renderApp();
      showToast('Barang Masuk dihubungkan ke SJ ' + target.sjNumber + ' tanpa menambah stok.', 'ok');
    } catch {
      errEl.textContent = 'Gangguan koneksi saat menghubungi server. Coba lagi.';
      busy = false;
      save.disabled = false;
      save.textContent = 'Hubungkan';
    }
  };
  draw();
  update();
  setTimeout(() => search.focus(), 20);
}

// Link an existing unlinked or ambiguous Barang Masuk row to a specific open SJ line (zero stock duplication!)
function openTargetLinePickerForReceipt(warehouse: string, receiptId: string, triggerBtn?: HTMLElement | null) {
  const allowed = () => warehouse === appState.W.cur && ['admin', 'super_admin'].includes(getEffectiveRole());
  if (!allowed() || !receiptId) return;
  const dataNow = curData();
  const receipt = filterActiveRecords(dataNow.masuk).find((r) => String(r.id) === String(receiptId));
  if (!receipt || isMasukAncanthoDone(receipt) || receipt.inboundLineId) {
    showToast('Barang Masuk sudah terhubung atau selesai.', 'warn');
    return;
  }
  const rSku = normSku(receipt.sku || receipt.barcode);
  const rPlate = normalizeVehiclePlate(receipt.vehicle_plate_number || receipt.noPlat || '');
  const rTgl = parseDate(receipt.tgl) || String(receipt.tgl || '');

  const arrivals = buildVehicleArrivals(dataNow.inboundRegister, dataNow.masuk);
  const targetLines: Array<{
    arrival: VehicleArrivalSummary;
    sjNumber: string;
    poNumber: string;
    lineId: string;
    expectedQty: number;
    receivedQty: number;
    sameTrip: boolean;
    line: any;
  }> = [];

  for (const arr of arrivals) {
    if (arr.status === 'SELESAI') continue;
    for (const sj of arr.sjs) {
      if (sj.allDone || sj.forceCompleted) continue;
      for (const po of sj.pos) {
        for (const ln of po.lines) {
          if (ln.allReceiptsDone && ln.receipts.length > 0) continue;
          if (normSku(ln.line.sku || ln.line.barcode) !== rSku) continue;
          const sameTrip = Boolean(rPlate && arr.vehiclePlate === rPlate && rTgl && arr.tgl === rTgl);
          targetLines.push({
            arrival: arr,
            sjNumber: sj.sjNumber,
            poNumber: po.poNumber,
            lineId: ln.lineId,
            expectedQty: ln.expectedQty,
            receivedQty: ln.receivedQty,
            sameTrip,
            line: ln.line,
          });
        }
      }
    }
  }

  targetLines.sort(
    (a, b) =>
      Number(b.sameTrip) - Number(a.sameTrip) ||
      Number(b.expectedQty - b.receivedQty > 0) - Number(a.expectedQty - a.receivedQty > 0) ||
      b.arrival.tgl.localeCompare(a.arrival.tgl)
  );

  const mounted = mountInlineContainer({
    anchor: triggerBtn || null,
    fallbackContainer: document.getElementById('view-root') || document.body,
    groupScope: triggerBtn?.closest<HTMLElement>('.card') || document.getElementById('view-root') || document.body,
    panelKey: 'link-target-' + receiptId,
    mode: 'table-row',
    toggleIfOpen: true,
  });
  if (!mounted) return;
  const dlg = mounted.panel;
  const closePanel = mounted.close;
  dlg.innerHTML =
    '<div class="app-inline-head">' +
    '<div><h4 class="app-inline-title">Hubungkan Barang Masuk ke Surat Jalan</h4>' +
    '<p class="app-inline-sub">Pilih baris Surat Jalan tujuan dan tambahkan catatan investigasi jika diperlukan.</p></div>' +
    '<button type="button" class="btn btn-sm" data-cancel>Tutup</button></div>' +
    '<div class="app-inline-meta">' +
    '<span><span class="muted">SKU:</span> <strong class="mono">' + esc(receipt.sku || '-') + '</strong></span>' +
    '<span><span class="muted">Nama Produk:</span> <strong>' + esc(receipt.nama || '-') + '</strong></span>' +
    '<span><span class="muted">Qty Aktual:</span> <strong class="num">+' + fmtNum(receipt.qty || 0) + ' PCS</strong></span>' +
    (rPlate ? '<span><span class="muted">Plat:</span> <strong class="mono">' + esc(rPlate) + '</strong></span>' : '') +
    '<span><span class="muted">Tanggal:</span> <strong class="mono">' + esc(formatDateId(rTgl)) + '</strong></span>' +
    '</div>' +
    (targetLines.length === 0
      ? '<div class="inline-alert info" style="margin:0 0 10px">Belum ada kedatangan aktif dengan SKU <strong>' + esc(rSku) + '</strong> yang cocok. Buat kedatangan baru terlebih dahulu.</div>'
      : '<div class="table-wrap" style="max-height:260px"><table><thead><tr><th>Pilih</th><th>Receiving ID &amp; Plat</th><th>Tgl</th><th>No. SJ &amp; PO</th><th class="right">Qty SJ</th><th class="right">Aktual</th><th class="right">Setelah Dihubungkan</th></tr></thead><tbody>' +
        targetLines
          .map((t, idx) => {
            const afterQty = t.receivedQty + Number(receipt.qty || 0);
            const afterDiff = afterQty - t.expectedQty;
            const afterCls = afterDiff === 0 ? 'va-diff-ok' : afterDiff < 0 ? 'va-diff-neg' : 'va-diff-pos';
            return (
              '<tr>' +
              '<td><input type="radio" name="target-sj-line-' + esc(receiptId) + '" value="' + idx + '"' + (idx === 0 ? ' checked' : '') + ' /></td>' +
              '<td class="mono"><strong>' + esc(t.arrival.receivingId) + '</strong><div class="muted" style="font-size:11px">' + esc(t.arrival.vehiclePlate) + (t.sameTrip ? ' · Trip sama' : '') + '</div></td>' +
              '<td class="mono">' + esc(formatDateId(t.arrival.tgl)) + '</td>' +
              '<td class="mono"><strong>' + esc(t.sjNumber) + '</strong><div class="muted" style="font-size:11px">PO: ' + esc(t.poNumber) + '</div></td>' +
              '<td class="right num">' + fmtNum(t.expectedQty) + '</td>' +
              '<td class="right num">' + fmtNum(t.receivedQty) + '</td>' +
              '<td class="right num"><strong class="' + afterCls + '">' + fmtNum(afterQty) + '</strong> (' + (afterDiff > 0 ? '+' : '') + fmtNum(afterDiff) + ')</td>' +
              '</tr>'
            );
          })
          .join('') +
        '</tbody></table></div>' +
        '<label class="field" style="margin-top:10px">Catatan Investigasi / Alasan Penautan (opsional, maks. 500 karakter)' +
        '<textarea class="input" rows="2" maxlength="500" data-link-note placeholder="Contoh: Diverifikasi dengan surat jalan fisik & PIC bongkar…">' + esc(String(receipt.reconciliationNote || '')) + '</textarea>' +
        '</label>') +
    '<div class="app-confirm-impact">Menghubungkan transaksi ini tidak menambahkan stok baru dan tidak menggabungkan kedatangan berbeda.</div>' +
    '<p class="app-inline-err" role="alert" id="va-link-status"></p>' +
    '<div class="app-inline-actions">' +
    '<button type="button" class="btn" data-cancel>Batal</button>' +
    (targetLines.length > 0 ? '<button type="button" class="btn btn-primary" data-confirm>Simpan &amp; Hubungkan ke SJ</button>' : '') +
    '</div>';

  let busy = false;
  dlg.querySelectorAll<HTMLButtonElement>('[data-cancel]').forEach((b) => {
    b.onclick = () => { if (!busy) closePanel(); };
  });

  const confirmBtn = dlg.querySelector<HTMLButtonElement>('[data-confirm]');
  const noteEl = dlg.querySelector<HTMLTextAreaElement>('[data-link-note]');
  if (noteEl) setTimeout(() => noteEl.focus(), 20);
  if (confirmBtn) {
    confirmBtn.onclick = async () => {
      if (busy || !allowed()) return;
      const checked = dlg.querySelector<HTMLInputElement>('input[name="target-sj-line-' + CSS.escape(receiptId) + '"]:checked');
      if (!checked) return;
      const chosen = targetLines[Number(checked.value)];
      if (!chosen) return;
      const ok = await confirmActionModal({
        title: 'Konfirmasi Hubungkan ke Surat Jalan',
        message:
          'Hubungkan Barang Masuk ' +
          rSku +
          ' (+' +
          fmtNum(receipt.qty || 0) +
          ' PCS) ke ' +
          chosen.arrival.receivingId +
          ' / SJ ' +
          chosen.sjNumber +
          ' (PO ' +
          chosen.poNumber +
          ')?',
        impact:
          (chosen.sameTrip ? '' : 'Perhatian: Tanggal atau plat kedatangan berbeda. ') +
          'Stok gudang tidak ditambahkan lagi dan tidak menggabungkan kedatangan berbeda.',
        impactTone: chosen.sameTrip ? 'info' : 'warn',
        confirmLabel: 'Konfirmasi Hubungkan',
      });
      if (!ok) return;
      const statusEl = dlg.querySelector<HTMLElement>('#va-link-status')!;
      statusEl.textContent = '';
      busy = true;
      confirmBtn.disabled = true;
      confirmBtn.textContent = 'Menghubungkan…';
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (appState.appAuthToken) headers['X-App-Auth'] = appState.appAuthToken;
      if (appState.pinSessionToken) headers['X-Pin-Token'] = appState.pinSessionToken;
      const actorName = String(window.__sgpCloud?.getUser?.()?.displayName || appState.masukAdminName || appState.W.user || 'Admin');
      const noteText = (noteEl?.value || '').trim();
      try {
        if (noteText && noteText !== String(receipt.reconciliationNote || '').trim()) {
          await fetch('/api/surat-jalan/receipt-review', {
            method: 'POST',
            credentials: 'include',
            headers,
            body: JSON.stringify({
              warehouseId: warehouse,
              receiptId,
              status: 'open',
              note: noteText,
              actorName,
              idempotencyKey: 'lnk_note_' + receiptId + '_' + Date.now(),
            }),
          }).catch(() => null);
        }
        const resp = await fetch('/api/surat-jalan/link-receipt', {
          method: 'POST',
          credentials: 'include',
          headers,
          body: JSON.stringify({
            warehouseId: warehouse,
            receiptIds: [receiptId],
            targetLineId: chosen.lineId,
            actorName,
            idempotencyKey: 'lnk_tgt_' + receiptId + '_' + chosen.lineId + '_' + Date.now(),
          }),
        });
        const json = await resp.json().catch(() => ({}));
        if (!resp.ok || !json?.ok) {
          statusEl.textContent = String(json?.error || 'Gagal menghubungkan transaksi (HTTP ' + resp.status + ').');
          busy = false;
          confirmBtn.disabled = false;
          confirmBtn.textContent = 'Simpan & Hubungkan ke SJ';
          return;
        }
        expandedArrivalKeys.add(chosen.arrival.arrivalKey);
        closePanel();
        try { await pullSharedWarehouseState(true); } catch { /* SSE fallback */ }
        renderApp();
        showToast('Barang Masuk dihubungkan ke SJ ' + chosen.sjNumber + ' tanpa menambah stok.', 'ok');
      } catch {
        statusEl.textContent = 'Gangguan koneksi saat menghubungi server. Coba lagi.';
        busy = false;
        confirmBtn.disabled = false;
        confirmBtn.textContent = 'Simpan & Hubungkan ke SJ';
      }
    };
  }
}

// =========================================================================
// AUTO-FILL KEDATANGAN DARI BARANG MASUK TANPA SURAT JALAN (INLINE PANEL)
// =========================================================================
function computeAutoFillMissingSummary(state: AutoFillFormState): string[] {
  const missing: string[] = [];
  if (!state.sjNumber.trim()) missing.push('Nomor Surat Jalan');
  if (!state.poNumber.trim()) missing.push('Nomor PO');
  if (!state.supplier.trim()) missing.push('Supplier');
  if (!state.vehiclePlate.trim()) missing.push('Plat Mobil');
  const unverifiedLines = state.lines.filter((ln) => !(Number(ln.docQty || 0) > 0)).length;
  if (unverifiedLines > 0) {
    missing.push('Qty Dokumen SJ (' + fmtNum(unverifiedLines) + ' SKU belum diverifikasi)');
  }
  return missing;
}

function renderAutoFillArrivalPanelHtml(state: AutoFillFormState, warehouseName: string): string {
  const missing = computeAutoFillMissingSummary(state);
  const totalActual = state.lines.reduce((s, ln) => s + Number(ln.actualQty || 0), 0);
  const totalDoc = state.lines.reduce((s, ln) => s + (Number(ln.docQty || 0) > 0 ? Number(ln.docQty) : 0), 0);
  const unverifiedCount = state.lines.filter((ln) => !(Number(ln.docQty || 0) > 0)).length;

  let html =
    '<div class="card" id="va-autofill-root" style="margin-bottom:16px;border:1.5px solid var(--accent-border)">' +
    '<div class="card-header">' +
    '<div><div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">' +
    '<h2 class="card-title" style="margin:0">Buat Kedatangan dari Barang Masuk (Auto-Fill)</h2>' +
    '<span class="va-rcv-badge" title="' + (state.preview.reusedReceivingId ? 'Menggunakan Receiving ID eksisting' : 'Receiving ID unik otomatis') + '">' + esc(state.preview.receivingId) + '</span>' +
    '<span class="badge badge-info">' + (state.preview.reusedReceivingId ? 'Receiving ID Lama' : 'Receiving ID Otomatis') + '</span>' +
    '<span class="va-pill">' + esc(warehouseName) + '</span>' +
    '</div>' +
    '<p class="muted" style="margin:4px 0 0;font-size:12.5px">Tanggal, plat mobil, SKU, nama produk, dan Qty Aktual sudah terisi otomatis dari database Barang Masuk. Admin tinggal melengkapi informasi dokumen SJ tanpa input ulang produk.</p></div>' +
    '<button type="button" class="btn btn-sm" id="va-af-close-top">Tutup</button>' +
    '</div>';

  // Transaction count & stock safety banner
  html +=
    '<div class="inline-alert info" style="margin:0 0 12px;font-size:12.5px">' +
    '<strong>' + fmtNum(state.preview.totalReceipts) + ' transaksi Barang Masuk</strong> (' +
    fmtNum(state.lines.length) + ' SKU · <strong>' + fmtNum(totalActual) + ' PCS Aktual</strong>) akan dihubungkan otomatis ke kedatangan ini. ' +
    'Stok <strong>tidak bertambah ulang</strong>, tidak ada Barang Masuk baru yang dibuat, dan dokumen <strong>tetap belum DONE</strong> sampai Anda memeriksa dan menekan DONE sendiri.' +
    '</div>';

  // Live missing fields indicator
  html +=
    '<div id="va-af-missing-wrap" class="inline-alert ' + (missing.length ? 'warn' : 'ok') + '" style="margin:0 0 12px;font-size:12.5px">' +
    (missing.length
      ? '<strong>Data yang masih perlu dilengkapi:</strong> ' + esc(missing.join(' · '))
      : '<strong>Seluruh data dokumen sudah lengkap</strong> — siap disimpan lalu diperiksa sebelum DONE.') +
    '</div>';

  // Section 1: Informasi Kedatangan (Auto-filled)
  html +=
    '<div class="sj-form-section">' +
    '<div class="sj-form-section-title">1. Informasi Kedatangan (Terisi Otomatis)</div>' +
    '<div class="form-grid">' +
    '<label class="field">Tanggal Kedatangan *<input class="input" id="va-af-tgl" type="date" value="' + esc(state.tgl) + '" required /></label>' +
    '<label class="field">Plat Mobil *<input class="input mono" id="va-af-plate" list="sj-plates" autocapitalize="characters" maxlength="64" placeholder="Mis. B 1234 ABC" value="' + esc(state.vehiclePlate) + '" required /></label>' +
    '<label class="field">Supplier ' + (state.preview.supplierAutoFilled ? '<span class="badge badge-ok" style="font-size:10px;margin-left:4px">Otomatis</span>' : '*') + '<input class="input" id="va-af-supplier" list="sj-suppliers" maxlength="128" placeholder="Pilih atau ketik supplier" value="' + esc(state.supplier) + '" /></label>' +
    '<label class="field">Admin *<input class="input" id="va-af-admin" maxlength="120" value="' + esc(state.adminName) + '" required /></label>' +
    '<label class="field">Pengemudi (opsional)<input class="input" id="va-af-driver" maxlength="128" placeholder="Opsional" value="' + esc(state.driverName) + '" /></label>' +
    '<label class="field">Catatan Kedatangan (opsional)<input class="input" id="va-af-ket" maxlength="500" placeholder="Opsional" value="' + esc(state.ket) + '" /></label>' +
    '</div></div>';

  // Section 2: Lengkapi Informasi Dokumen SJ & PO
  html +=
    '<div class="sj-form-section">' +
    '<div class="sj-form-section-title">2. Lengkapi Dokumen Surat Jalan &amp; PO</div>' +
    '<div class="form-grid">' +
    '<label class="field">Nomor Surat Jalan *<input class="input mono" id="va-af-sj" maxlength="128" placeholder="Masukkan No. Surat Jalan fisik…" value="' + esc(state.sjNumber) + '" required /></label>' +
    '<label class="field">Nomor PO *<input class="input mono" id="va-af-po" list="sj-pos" maxlength="128" placeholder="Masukkan No. PO (opsional untuk Draft)" value="' + esc(state.poNumber) + '" /></label>' +
    '</div></div>';

  // Section 3: Daftar Produk Auto-Fill (Strict Qty Aktual vs Qty Dokumen SJ separation!)
  html +=
    '<div class="sj-form-section">' +
    '<div class="sj-form-section-title">3. Daftar Produk Kedatangan (Otomatis dari Barang Masuk — ' + fmtNum(state.lines.length) + ' SKU)</div>' +
    '<p class="muted" style="margin:0 0 10px;font-size:12px"><strong>Aturan Qty:</strong> Kolom <em>Qty Aktual</em> berasal dari Barang Masuk fisik dan <strong>bukan</strong> Qty Dokumen SJ. Isi <em>Qty Dokumen SJ</em> sesuai dokumen fisik, atau biarkan kosong untuk menandai sebagai <strong>Belum Diverifikasi (Data Belum Lengkap)</strong>.</p>' +
    '<div class="table-wrap"><table><thead><tr>' +
    '<th style="width:40px">No</th>' +
    '<th>SKU &amp; Barcode</th>' +
    '<th>Nama Produk</th>' +
    '<th>Lokasi &amp; Sumber</th>' +
    '<th class="right">Qty Aktual (Barang Masuk)</th>' +
    '<th style="width:145px">Qty Dokumen SJ</th>' +
    '<th class="right">Selisih</th>' +
    '<th style="min-width:140px">Catatan (opsional)</th>' +
    '</tr></thead><tbody>';

  state.lines.forEach((ln, idx) => {
    const dq = Number(ln.docQty || 0);
    const diff = ln.actualQty - dq;
    const diffHtml =
      dq <= 0
        ? '<span class="badge badge-warn">Belum diverifikasi</span>'
        : diff === 0
          ? '<span class="va-diff-ok">0 · Cocok</span>'
          : '<span class="' + (diff < 0 ? 'va-diff-neg' : 'va-diff-pos') + '">' + (diff > 0 ? '+' : '') + fmtNum(diff) + '</span>';

    html +=
      '<tr>' +
      '<td class="num">' + (idx + 1) + '</td>' +
      '<td class="mono"><strong>' + esc(ln.sku) + '</strong>' + (ln.barcode ? '<div class="muted" style="font-size:11px">' + esc(ln.barcode) + '</div>' : '') + '</td>' +
      '<td><strong>' + esc(ln.nama) + '</strong></td>' +
      '<td>' + esc(ln.locations.join(', ') || '—') + '<div class="muted" style="font-size:11px">' + fmtNum(ln.receiptCount) + ' transaksi Barang Masuk</div></td>' +
      '<td class="right num"><strong>' + fmtNum(ln.actualQty) + '</strong> <span class="muted" style="font-size:11px">PCS</span></td>' +
      '<td><input type="number" inputmode="numeric" min="0" step="1" class="input num" data-af-doc-qty="' + idx + '" placeholder="Belum diisi" value="' + (dq > 0 ? esc(String(dq)) : '') + '" aria-label="Qty Dokumen SJ untuk ' + esc(ln.sku) + '" /></td>' +
      '<td class="right num" data-af-diff="' + idx + '">' + diffHtml + '</td>' +
      '<td><input type="text" class="input" maxlength="500" data-af-note="' + idx + '" placeholder="Opsional" value="' + esc(ln.productNote || '') + '" aria-label="Catatan ' + esc(ln.sku) + '" /></td>' +
      '</tr>';
  });

  html +=
    '</tbody></table></div></div>' +
    '<div id="va-af-status" class="muted" role="status" style="margin:0 0 8px;font-size:12.5px;color:var(--err)"></div>' +
    '<div class="va-builder-footer">' +
    '<div id="va-af-summary" class="muted" style="font-size:12.5px">' +
    '<strong>' + fmtNum(state.preview.totalReceipts) + ' Transaksi</strong> · <strong>' + fmtNum(state.lines.length) + ' SKU</strong> · ' +
    'Total Aktual: <strong>' + fmtNum(totalActual) + ' PCS</strong> · ' +
    'Total Qty SJ: <strong>' + (totalDoc > 0 ? fmtNum(totalDoc) + ' PCS' : 'Belum diisi') + '</strong>' +
    (unverifiedCount > 0 ? ' · <span style="color:var(--warn-text)">' + fmtNum(unverifiedCount) + ' SKU belum diverifikasi</span>' : '') +
    '</div>' +
    '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
    '<button type="button" class="btn" id="va-af-cancel">Batal</button>' +
    '<button type="button" class="btn" id="va-af-save-draft">Simpan Draft</button>' +
    '<button type="button" class="btn btn-primary" id="va-af-save-create">Buat Kedatangan</button>' +
    '</div></div></div>';

  return html;
}

function bindAutoFillArrivalHandlers(root: HTMLElement, warehouse: string): void {
  const panel = root.querySelector<HTMLElement>('#va-autofill-root');
  if (!panel || !autoFillState) return;

  const tglEl = panel.querySelector<HTMLInputElement>('#va-af-tgl');
  const plateEl = panel.querySelector<HTMLInputElement>('#va-af-plate');
  const supEl = panel.querySelector<HTMLInputElement>('#va-af-supplier');
  const admEl = panel.querySelector<HTMLInputElement>('#va-af-admin');
  const drvEl = panel.querySelector<HTMLInputElement>('#va-af-driver');
  const ketEl = panel.querySelector<HTMLInputElement>('#va-af-ket');
  const sjEl = panel.querySelector<HTMLInputElement>('#va-af-sj');
  const poEl = panel.querySelector<HTMLInputElement>('#va-af-po');
  const missingWrap = panel.querySelector<HTMLElement>('#va-af-missing-wrap');
  const summaryEl = panel.querySelector<HTMLElement>('#va-af-summary');
  const statusEl = panel.querySelector<HTMLElement>('#va-af-status');
  const cancelBtn = panel.querySelector<HTMLButtonElement>('#va-af-cancel');
  const closeTopBtn = panel.querySelector<HTMLButtonElement>('#va-af-close-top');
  const draftBtn = panel.querySelector<HTMLButtonElement>('#va-af-save-draft');
  const createBtn = panel.querySelector<HTMLButtonElement>('#va-af-save-create');

  function syncFromDom() {
    if (!autoFillState) return;
    if (tglEl) autoFillState.tgl = tglEl.value.trim();
    if (plateEl) autoFillState.vehiclePlate = normalizeVehiclePlate(plateEl.value);
    if (supEl) autoFillState.supplier = normalizeSupplierName(supEl.value);
    if (admEl) autoFillState.adminName = admEl.value.trim();
    if (drvEl) autoFillState.driverName = drvEl.value.trim();
    if (ketEl) autoFillState.ket = ketEl.value.trim();
    if (sjEl) autoFillState.sjNumber = normalizeDocRef(sjEl.value);
    if (poEl) autoFillState.poNumber = normalizeDocRef(poEl.value);
    panel!.querySelectorAll<HTMLInputElement>('[data-af-doc-qty]').forEach((inp) => {
      const idx = Number(inp.dataset.afDocQty);
      if (autoFillState && autoFillState.lines[idx]) {
        const raw = inp.value.trim();
        const num = raw === '' ? 0 : Math.floor(Number(raw));
        autoFillState.lines[idx].docQty = Number.isFinite(num) && num > 0 ? num : 0;
      }
    });
    panel!.querySelectorAll<HTMLInputElement>('[data-af-note]').forEach((inp) => {
      const idx = Number(inp.dataset.afNote);
      if (autoFillState && autoFillState.lines[idx]) {
        autoFillState.lines[idx].productNote = inp.value.trim();
      }
    });
  }

  function updateLiveFeedback() {
    if (!autoFillState) return;
    syncFromDom();
    const missing = computeAutoFillMissingSummary(autoFillState);
    if (missingWrap) {
      missingWrap.className = 'inline-alert ' + (missing.length ? 'warn' : 'ok');
      missingWrap.innerHTML = missing.length
        ? '<strong>Data yang masih perlu dilengkapi:</strong> ' + esc(missing.join(' · '))
        : '<strong>Seluruh data dokumen sudah lengkap</strong> — siap disimpan lalu diperiksa sebelum DONE.';
    }
    let totalActual = 0;
    let totalDoc = 0;
    let unverifiedCount = 0;
    autoFillState.lines.forEach((ln, idx) => {
      totalActual += ln.actualQty;
      const dq = Number(ln.docQty || 0);
      if (dq > 0) totalDoc += dq;
      else unverifiedCount++;
      const cell = panel!.querySelector<HTMLElement>('[data-af-diff="' + idx + '"]');
      if (cell) {
        const diff = ln.actualQty - dq;
        cell.innerHTML =
          dq <= 0
            ? '<span class="badge badge-warn">Belum diverifikasi</span>'
            : diff === 0
              ? '<span class="va-diff-ok">0 · Cocok</span>'
              : '<span class="' + (diff < 0 ? 'va-diff-neg' : 'va-diff-pos') + '">' + (diff > 0 ? '+' : '') + fmtNum(diff) + '</span>';
      }
    });
    if (summaryEl) {
      summaryEl.innerHTML =
        '<strong>' + fmtNum(autoFillState.preview.totalReceipts) + ' Transaksi</strong> · <strong>' + fmtNum(autoFillState.lines.length) + ' SKU</strong> · ' +
        'Total Aktual: <strong>' + fmtNum(totalActual) + ' PCS</strong> · ' +
        'Total Qty SJ: <strong>' + (totalDoc > 0 ? fmtNum(totalDoc) + ' PCS' : 'Belum diisi') + '</strong>' +
        (unverifiedCount > 0 ? ' · <span style="color:var(--warn-text)">' + fmtNum(unverifiedCount) + ' SKU belum diverifikasi</span>' : '');
    }
  }

  [tglEl, plateEl, supEl, admEl, drvEl, ketEl, sjEl, poEl].forEach((el) => {
    el?.addEventListener('input', updateLiveFeedback);
  });
  panel.querySelectorAll<HTMLInputElement>('[data-af-doc-qty], [data-af-note]').forEach((inp) => {
    inp.addEventListener('input', updateLiveFeedback);
  });

  const closeAutoFill = () => {
    autoFillState = null;
    renderApp();
  };
  if (cancelBtn) cancelBtn.onclick = closeAutoFill;
  if (closeTopBtn) closeTopBtn.onclick = closeAutoFill;

  const submitAutoFill = async (mode: 'draft' | 'create', confirmDuplicateOverride = false) => {
    if (isSavingAutoFill || !autoFillState || warehouse !== appState.W.cur) return;
    syncFromDom();
    if (statusEl) statusEl.textContent = '';

    if (!autoFillState.tgl) {
      if (statusEl) statusEl.textContent = 'Tanggal kedatangan wajib diisi.';
      tglEl?.focus();
      return;
    }
    if (!autoFillState.sjNumber) {
      if (statusEl) statusEl.textContent = 'Nomor Surat Jalan wajib diisi.';
      sjEl?.focus();
      return;
    }
    if (mode === 'create') {
      if (!autoFillState.vehiclePlate) {
        if (statusEl) statusEl.textContent = 'Plat Mobil wajib diisi (atau gunakan Simpan Draft).';
        plateEl?.focus();
        return;
      }
      if (!autoFillState.supplier) {
        if (statusEl) statusEl.textContent = 'Supplier wajib diisi (atau gunakan Simpan Draft).';
        supEl?.focus();
        return;
      }
      if (!autoFillState.poNumber) {
        if (statusEl) statusEl.textContent = 'Nomor PO wajib diisi (atau gunakan Simpan Draft).';
        poEl?.focus();
        return;
      }
    }

    const unverifiedCount = autoFillState.lines.filter((ln) => !(Number(ln.docQty || 0) > 0)).length;
    if (mode === 'create' && unverifiedCount > 0 && !confirmDuplicateOverride) {
      void confirmActionModal({
        title: 'Qty Dokumen SJ Belum Lengkap',
        message:
          '<p style="margin:0">Sebanyak <strong>' + fmtNum(unverifiedCount) + ' SKU</strong> belum diisi Qty Dokumen SJ. ' +
          'Sistem <strong>tidak</strong> menyalin Qty Aktual Barang Masuk menjadi Qty Dokumen SJ.</p>',
        isHtml: true,
        impact: 'Dokumen akan disimpan dengan status Data Belum Lengkap (belum diverifikasi), seluruh Barang Masuk tetap dihubungkan otomatis, stok tidak berubah, dan tombol DONE tetap dikunci sampai Qty Dokumen dilengkapi.',
        impactTone: 'warn',
        confirmLabel: 'Simpan & Hubungkan Barang Masuk',
        onConfirm: () => {
          void executeAutoFillRequest(mode, false);
        },
      });
      return;
    }

    await executeAutoFillRequest(mode, confirmDuplicateOverride);
  };

  const executeAutoFillRequest = async (mode: 'draft' | 'create', confirmDuplicateOverride: boolean) => {
    if (isSavingAutoFill || !autoFillState) return;
    isSavingAutoFill = true;
    if (draftBtn) draftBtn.disabled = true;
    if (createBtn) {
      createBtn.disabled = true;
      createBtn.textContent = mode === 'draft' ? 'Menyimpan Draft…' : 'Menyimpan Kedatangan…';
    }

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (appState.appAuthToken) headers['X-App-Auth'] = appState.appAuthToken;
    if (appState.pinSessionToken) headers['X-Pin-Token'] = appState.pinSessionToken;
    const actorName =
      autoFillState.adminName ||
      String(window.__sgpCloud?.getUser?.()?.displayName || appState.masukAdminName || appState.W.user || 'Admin');

    const payload = {
      warehouseId: warehouse,
      mode,
      receivingId: autoFillState.preview.receivingId,
      arrivalTime: formatWibDateTime() + ' WIB',
      tgl: autoFillState.tgl,
      vehiclePlate: autoFillState.vehiclePlate,
      driverName: autoFillState.driverName,
      supplier: autoFillState.supplier,
      ket: autoFillState.ket,
      sjs: [
        {
          sjNumber: autoFillState.sjNumber,
          supplier: autoFillState.supplier,
          pos: [
            {
              poNumber: autoFillState.poNumber,
              items: autoFillState.lines.map((ln) => ({
                sku: ln.sku,
                barcode: ln.barcode,
                nama: ln.nama,
                docQty: Number(ln.docQty || 0),
                productNote: ln.productNote || '',
                receiptIds: ln.receiptIds,
              })),
            },
          ],
        },
      ],
      actorName,
      confirmDuplicateOverride,
      idempotencyKey: 'af_' + autoFillState.preview.receivingId + '_' + mode + '_' + Date.now(),
    };

    try {
      const resp = await fetch('/api/surat-jalan/create-from-receipts', {
        method: 'POST',
        credentials: 'include',
        headers,
        body: JSON.stringify(payload),
      });
      const json = await resp.json().catch(() => ({}));
      if (resp.status === 409 && Array.isArray(json?.conflicts) && json.conflicts.length > 0 && !confirmDuplicateOverride) {
        isSavingAutoFill = false;
        if (draftBtn) draftBtn.disabled = false;
        if (createBtn) {
          createBtn.disabled = false;
          createBtn.textContent = 'Buat Kedatangan';
        }
        const conflictListHtml = (json.conflicts as CreateArrivalFromReceiptsConflict[])
          .map((c) => '<li>' + esc(c.message) + '</li>')
          .join('');
        void confirmActionModal({
          title: 'Peringatan Potensi Bentrok / Duplikasi SJ',
          message:
            '<p style="margin:0">Sistem mendeteksi kemungkinan dokumen yang sama pada kedatangan sebelumnya:</p>' +
            '<ul style="margin:8px 0 0 18px;font-size:13px">' + conflictListHtml + '</ul>',
          isHtml: true,
          impact: 'Pastikan transaksi Barang Masuk ini memang berasal dari kedatangan terpisah. Stok tidak akan berubah dan dokumen tidak akan di-DONE otomatis.',
          impactTone: 'warn',
          confirmLabel: 'Ya, Tetap Buat Kedatangan Terpisah',
          onConfirm: () => {
            void executeAutoFillRequest(mode, true);
          },
        });
        return;
      }

      if (!resp.ok || !json?.ok) {
        if (statusEl) {
          statusEl.textContent = String(json?.error || 'Gagal menyimpan kedatangan (HTTP ' + resp.status + ').');
        }
        showToast(String(json?.error || 'Gagal menyimpan kedatangan.'), 'warn');
        return;
      }

      const createdArrId = String(json.arrivalId || autoFillState.preview.receivingId);
      const linkedCount = Number(json.linkedReceiptsCount || autoFillState.preview.totalReceipts);
      const statusText = String(json.statusLabel || 'Draft');
      appState.masukAdminName = actorName;
      autoFillState = null;
      expandedArrivalKeys.add(createdArrId);
      suratJalanTab = 'aktif';
      try {
        await pullSharedWarehouseState(true);
      } catch {
        /* SSE sync fallback */
      }
      renderApp();
      showToast(
        'Kedatangan ' + createdArrId + ' tersimpan (' + statusText + ' · ' + fmtNum(linkedCount) + ' Barang Masuk terhubung, stok tetap, belum DONE).',
        'ok'
      );
    } catch {
      if (statusEl) statusEl.textContent = 'Gangguan koneksi saat menghubungi server. Coba lagi.';
      showToast('Gangguan koneksi saat menyimpan kedatangan.', 'warn');
    } finally {
      isSavingAutoFill = false;
      if (draftBtn) draftBtn.disabled = false;
      if (createBtn) {
        createBtn.disabled = false;
        createBtn.textContent = 'Buat Kedatangan';
      }
    }
  };

  if (draftBtn) draftBtn.onclick = () => { void submitAutoFill('draft', false); };
  if (createBtn) createBtn.onclick = () => { void submitAutoFill('create', false); };
}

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
  applyLinkMasukAllocations,
  autoBuildAllocationsForArrival,
  buildPrefilledDraftFromPlateRecap,
  buildUnregisteredPlateRecaps,
  buildVehicleArrivals,
  findUnlinkedMasukCandidates,
  generateReceivingId,
  getArrivalGroupKey,
  inspectRepeatedSjMatches,
  normalizeDocRef,
  unlinkMasukFromSuratJalan,
  validateVehicleArrivalDraft,
  type ArrivalDraftSjInput,
  type LinkMasukAllocationInput,
  type VehicleArrivalDraftInput,
  type VehicleArrivalSummary,
} from '../core/vehicleArrival.ts';
import type { ForceCompleteInspection } from '../core/forceCompleteSuratJalan.ts';
import { curData, getWhMeta, pullSharedWarehouseState, writeWarehouseData } from '../core/warehouseRegistry.ts';
import { syncMasukBatchQty } from '../services/xlsxService.ts';
import { appState, renderApp } from '../state/store.ts';
import { confirmDialog, iconSvg, pageHeaderHtml, showToast } from '../ui/feedback.ts';
import { getEffectiveRole } from '../ui/rbac.ts';
import { esc, fmtNum, normBarcode, normSku, parseDate, todayISO } from '../utils/format.ts';

export function compareDocuments(data) {
  const activeRegister = filterActiveRecords(data.inboundRegister);
  const activeRegById = new Map(activeRegister.map((r) => [String(r.id || ''), r]));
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
        const lid = String(row.inboundLineId || '').trim();
        const linkedReg = lid ? activeRegById.get(lid) : undefined;
        if (linkedReg) {
          doc = arrivalScopedDocKey(linkedReg, multiDocs);
        } else {
          const base = receiptKey(row);
          const aid = String(row.arrivalId || row.receivingId || '').trim();
          if (base && aid && multiDocs.has(base)) {
            const parsed = JSON.parse(base);
            doc = JSON.stringify([parsed[0], parsed[1], aid]);
          } else {
            doc = base;
          }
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
type HistoryQueueFilter = 'pending' | 'resolved' | 'review' | 'failed' | 'all';

let suratJalanTab: SuratJalanTab = 'aktif';
let showCreateForm = false;
let activeStatusFilter = 'all';
let activeSearch = '';
let activeDateFrom = '';
let activeDateTo = '';
let doneSearch = '';
let doneDateFrom = '';
let doneDateTo = '';
let historyStatusFilter: HistoryQueueFilter = 'pending';

const expandedArrivalKeys = new Set<string>();

interface BuilderState extends VehicleArrivalDraftInput {
  editingArrivalKey: string;
  lockedSjNumbers: string[];
  prefilledFromPlate?: string;
}

let builderState: BuilderState | null = null;
let isSavingArrival = false;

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
    if (sj.hasAnyDone || sj.forceCompleted) {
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
  pending: 'Pending',
  resolved: 'Selesai',
  review: 'Perlu Tinjauan',
  failed: 'Bermasalah / Gagal',
  all: 'Semua Riwayat',
};

function formatDateId(iso: string): string {
  return String(iso || '').replace(/^(\d{4})-(\d{2})-(\d{2})$/, '$3/$2/$1') || '—';
}

function lineStatusBadge(status: 'BELUM' | 'PARSIAL' | 'COCOK' | 'LEBIH', allDone: boolean): string {
  if (allDone && status === 'COCOK') return '<span class="badge badge-ok">✓ Selesai</span>';
  switch (status) {
    case 'COCOK':
      return '<span class="badge badge-ok">Sesuai</span>';
    case 'PARSIAL':
      return '<span class="badge badge-info">Parsial</span>';
    case 'LEBIH':
      return '<span class="badge badge-err">Lebih</span>';
    default:
      return '<span class="badge badge-muted">Belum Terima</span>';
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

function buildArrivalCardsHtml(
  list: VehicleArrivalSummary[],
  opts: { allowOperationalActions: boolean; isSuperAdmin: boolean; emptyTitle: string; emptyDesc: string }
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
      arr.status === 'SELESAI' || arr.status === 'COCOK'
        ? ' is-ok'
        : arr.status === 'SELISIH'
          ? ' is-err'
          : arr.status === 'PROSES'
            ? ''
            : ' is-warn';
    const varCls =
      arr.totalVariance === 0 ? 'va-diff-ok' : arr.totalVariance < 0 ? 'va-diff-neg' : 'va-diff-pos';
    const varStr = (arr.totalVariance > 0 ? '+' : '') + fmtNum(arr.totalVariance);

    const sjSummaryChips: string[] = [];
    if (arr.sjStatusCounts.selesai > 0) sjSummaryChips.push('<span class="badge badge-ok">' + arr.sjStatusCounts.selesai + ' Selesai</span>');
    if (arr.sjStatusCounts.siapSubmit > 0) sjSummaryChips.push('<span class="badge badge-ok">' + arr.sjStatusCounts.siapSubmit + ' Siap Submit</span>');
    if (arr.sjStatusCounts.parsial > 0) sjSummaryChips.push('<span class="badge badge-info">' + arr.sjStatusCounts.parsial + ' Parsial</span>');
    if (arr.sjStatusCounts.menunggu > 0) sjSummaryChips.push('<span class="badge badge-muted">' + arr.sjStatusCounts.menunggu + ' Menunggu</span>');
    if (arr.sjStatusCounts.perluPemeriksaan > 0) sjSummaryChips.push('<span class="badge badge-err">' + arr.sjStatusCounts.perluPemeriksaan + ' Perlu Pemeriksaan</span>');

    html +=
      '<div class="va-arrival-card" data-va-card="' + esc(arr.arrivalKey) + '">' +
      '<div class="va-arrival-head" data-va-toggle="' + esc(arr.arrivalKey) + '">' +
      '<div class="va-arrival-head-left">' +
      '<div class="va-arrival-title-row">' +
      '<span class="va-plate-badge">' + esc(arr.vehiclePlate || 'TANPA PLAT') + '</span>' +
      '<span class="va-rcv-badge" title="ID Kedatangan Unik (Receiving ID)">' + esc(arr.receivingId) + '</span>' +
      '<span class="badge ' + esc(arr.statusBadgeCls) + '">' + esc(arr.statusLabel) + '</span>' +
      '<span class="va-pill is-sj">' + fmtNum(arr.totalSj) + ' SJ</span>' +
      '<span class="va-pill is-po">' + fmtNum(arr.totalPo) + ' PO</span>' +
      '<span class="va-pill">' + fmtNum(arr.totalLines) + ' SKU</span>' +
      '</div>' +
      '<div class="va-arrival-meta">' +
      '<span>Kedatangan: <strong>' + esc(arr.arrivalTime || formatDateId(arr.tgl)) + '</strong></span>' +
      '<span>Driver: <strong>' + esc(arr.driverName || '—') + '</strong></span>' +
      '<span>Supplier: <strong>' + esc(arr.suppliers.join(', ') || '—') + '</strong></span>' +
      (arr.createdBy.length ? '<span>Admin: ' + esc(arr.createdBy.join(', ')) + '</span>' : '') +
      '</div>' +
      (arr.totalSj > 1 && sjSummaryChips.length
        ? '<div class="va-status-strip"><span class="muted" style="font-size:11px">Status per SJ:</span> ' + sjSummaryChips.join(' ') + '</div>'
        : '') +
      (opts.allowOperationalActions && arr.status !== 'SELESAI' && arr.unlinkedSamePlateCount > 0
        ? '<div class="va-status-strip"><span class="va-unlinked-alert-pill" title="Ada transaksi Barang Masuk Stockkeeper dengan nomor plat sama yang belum tertaut (mis. beda tanggal SJ vs tanggal bongkar atau kedatangan ganda hari sama)">⚡ ' +
          fmtNum(arr.unlinkedSamePlateCount) +
          ' Barang Masuk plat ini (' +
          fmtNum(arr.unlinkedSamePlateQty) +
          ' PCS) belum tertaut</span></div>'
        : '') +
      '</div>' +
      '<div class="va-arrival-head-right">' +
      '<div class="va-progress-box">' +
      '<div class="va-progress-nums">' +
      '<span>Aktual <strong>' + fmtNum(arr.totalReceivedQty) + '</strong> / SJ <strong>' + fmtNum(arr.totalExpectedQty) + '</strong> PCS</span>' +
      '<span class="' + varCls + '">Sisa ' + fmtNum(arr.totalRemainingQty) + ' (' + varStr + ')</span>' +
      '</div>' +
      '<div class="va-progress-track"><div class="va-progress-fill' + fillCls + '" style="width:' + arr.progressPct + '%"></div></div>' +
      '</div>' +
      '<button type="button" class="btn btn-sm" data-va-toggle-btn="' + esc(arr.arrivalKey) + '">' +
      (isExpanded ? 'Tutup Detail' : 'Lihat Detail') +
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
            ? '<button type="button" class="btn btn-primary btn-sm" data-va-done-arrival="' + esc(arr.arrivalKey) + '">Submit Selesai (' + fmtNum(arr.readySjDocKeys.length) + ' SJ Cocok)</button>'
            : '') +
          (arr.status !== 'SELESAI'
            ? '<button type="button" class="btn btn-sm' +
              (arr.unlinkedSamePlateCount > 0 ? ' btn-link-highlight' : '') +
              '" data-va-link-arrival="' +
              esc(arr.arrivalKey) +
              '">Tautkan Barang Masuk' +
              (arr.unlinkedSamePlateCount > 0 ? ' (' + fmtNum(arr.unlinkedSamePlateCount) + ' Plat Sama)' : '') +
              '</button>'
            : '') +
          (arr.canEdit
            ? '<button type="button" class="btn btn-sm" data-va-edit-arrival="' + esc(arr.arrivalKey) + '">Edit Surat Jalan</button>'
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
        html +=
          '<div class="va-sj-block">' +
          '<div class="va-sj-head">' +
          '<div style="display:flex;flex-wrap:wrap;gap:6px 8px;align-items:center">' +
          '<span class="va-pill is-sj">SJ: ' + esc(sj.sjNumber) + '</span>' +
          '<span class="badge ' + esc(sj.sjDocStatusBadgeCls) + '">' + esc(sj.sjDocStatusLabel) + '</span>' +
          '<span class="va-pill" title="Status Penerimaan Barang">Terima: ' + esc(sj.receivingStatusLabel) + '</span>' +
          '<span class="va-pill" title="Status Transaksi Stok">Stok: ' + esc(sj.stockStatusLabel) + '</span>' +
          '<span style="font-size:12px;color:var(--text-muted)">Supplier: <strong>' + esc(sj.supplier || '—') + '</strong></span>' +
          '</div>' +
          '<div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">' +
          '<span style="font-size:12px">SJ: <strong>' + fmtNum(sj.totalExpectedQty) + '</strong> · Aktual: <strong>' + fmtNum(sj.totalReceivedQty) + '</strong> · Diproses: <strong>' + fmtNum(sj.totalProcessedQty) + '</strong> · Sisa: <strong class="' + sjVarCls + '">' + fmtNum(sj.totalRemainingQty) + '</strong></span>' +
          (opts.allowOperationalActions && sj.canSubmitDone
            ? '<button type="button" class="btn btn-primary btn-sm" data-done="' + esc(sj.datedDocKey) + '" data-done-arrival="' + esc(arr.arrivalKey) + '">Submit Selesai</button>'
            : '') +
          (opts.allowOperationalActions && opts.isSuperAdmin && !sj.allDone
            ? '<button type="button" class="btn btn-sm btn-force-complete" data-force-complete-sj="' + esc(sj.datedDocKey) + '" data-force-complete-arrival="' + esc(arr.arrivalKey) + '">Paksa Selesaikan Surat Jalan</button>'
            : '') +
          '</div></div>' +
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
          html +=
            '<div class="va-po-block">' +
            '<div class="va-po-head">' +
            '<div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center">' +
            '<span class="va-pill is-po">PO: ' + esc(po.poNumber) + '</span>' +
            '<span class="badge ' + esc(po.poMatchBadgeCls) + '">' + esc(po.poMatchLabel) + '</span>' +
            cumHtml +
            '</div>' +
            '<span class="muted" style="font-size:12px">SJ: <strong>' + fmtNum(po.totalExpectedQty) + '</strong> · Aktual: <strong>' + fmtNum(po.totalReceivedQty) + '</strong> · Diproses: <strong>' + fmtNum(po.totalProcessedQty) + '</strong> · Sisa: <strong>' + fmtNum(po.totalRemainingQty) + '</strong> PCS</span>' +
            '</div>' +
            '<div class="table-wrap"><table><thead><tr>' +
            '<th>SKU &amp; Barcode</th><th>Nama Barang</th><th class="right">Qty SJ/PO</th><th class="right">Aktual Diterima</th><th class="right">Diproses</th><th class="right">Sisa</th><th>Status</th><th>Penerimaan Stockkeeper</th>' +
            '</tr></thead><tbody>';

          for (const ln of po.lines) {
            const dCls = ln.variance === 0 ? 'va-diff-ok' : ln.variance < 0 ? 'va-diff-neg' : 'va-diff-pos';
            const receiptChips = ln.receipts.length
              ? '<div class="va-receipt-chips">' +
                ln.receipts
                  .map((r) => {
                    const canUnlink =
                      opts.allowOperationalActions &&
                      !isMasukAncanthoDone(r) &&
                      !r._allocatedFromId &&
                      Boolean(r.inboundLineId || r.noDoc);
                    return (
                      '<span class="va-receipt-chip">+' +
                      fmtNum(r.qty) +
                      ' · ' +
                      esc(r.by || '-') +
                      (r.lok ? ' · ' + esc(r.lok) : '') +
                      (r.tgl && r.tgl !== sj.tgl ? ' · ' + esc(formatDateId(r.tgl)) : '') +
                      (r.exp ? ' · Exp ' + esc(r.exp) : '') +
                      (canUnlink
                        ? ' <button type="button" class="va-unlink-btn" data-va-unlink-receipt="' +
                          esc(r.id) +
                          '" title="Lepas tautan Barang Masuk ini dari SJ (stok tidak berubah)">×</button>'
                        : '') +
                      '</span>'
                    );
                  })
                  .join('') +
                '</div>'
              : '<span class="muted" style="font-size:12px">Belum diterima Stockkeeper</span>';

            html +=
              '<tr>' +
              '<td class="mono"><strong>' + esc(ln.line.sku) + '</strong>' + (ln.line.barcode ? '<div class="muted" style="font-size:11px">' + esc(ln.line.barcode) + '</div>' : '') + '</td>' +
              '<td><strong>' + esc(ln.line.nama || ln.line.sku) + '</strong></td>' +
              '<td class="right num"><strong>' + fmtNum(ln.expectedQty) + '</strong></td>' +
              '<td class="right num"><strong>' + fmtNum(ln.receivedQty) + '</strong></td>' +
              '<td class="right num">' + fmtNum(ln.processedQty) + '</td>' +
              '<td class="right num"><span class="' + dCls + '">' + fmtNum(ln.remainingQty) + (ln.variance > 0 ? ' (+' + fmtNum(ln.variance) + ')' : '') + '</span></td>' +
              '<td>' + lineStatusBadge(ln.lineStatus, ln.allReceiptsDone) + '</td>' +
              '<td>' + receiptChips + '</td>' +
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
  const receipts = filterActiveRecords(d.masuk);
  const suppliers = getAllSuppliers(d);
  const arrivals = buildVehicleArrivals(d.inboundRegister, d.masuk);
  const unregisteredPlates = buildUnregisteredPlateRecaps(d.inboundRegister, d.masuk);
  const docs = compareDocuments(d);
  const multiArrivalDocs = multiArrivalDocKeysFrom(register);
  const registerById = new Map(register.map((r) => [String(r.id || ''), r]));
  const receiptKey = receiptKeyFor(register);
  const scopedKeyForRegister = (row: any) => arrivalScopedDocKey(row, multiArrivalDocs);
  const scopedKeyForReceipt = (row: any) => {
    const lid = String(row.inboundLineId || '').trim();
    if (lid && registerById.has(lid)) {
      return scopedKeyForRegister(registerById.get(lid)!);
    }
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
          ...po.lines.flatMap((ln) => [ln.line.sku, ln.line.barcode, ln.line.nama]),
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
    if (activeStatusFilter !== 'all' && arr.status !== activeStatusFilter) return false;
    return matchesArrivalQuery(arr, activeSearch);
  });

  const filteredCompleted = completedArrivalsAll.filter((arr) => {
    if (doneDateFrom && arr.tgl < doneDateFrom) return false;
    if (doneDateTo && arr.tgl > doneDateTo) return false;
    return matchesArrivalQuery(arr, doneSearch);
  });

  const kpiActive = activeArrivalsAll.length;
  const kpiInProgress = activeArrivalsAll.filter((a) => a.status === 'MENUNGGU' || a.status === 'PROSES').length;
  const kpiReady = activeArrivalsAll.filter((a) => a.status === 'COCOK').length;
  const kpiSelisih = activeArrivalsAll.filter((a) => a.status === 'SELISIH').length;

  const headerActions =
    suratJalanTab === 'aktif'
      ? '<button type="button" class="btn btn-primary btn-sm" id="va-toggle-create-btn">' +
        (showCreateForm ? 'Tutup Form Buat SJ' : '+ Buat Surat Jalan') +
        '</button>'
      : '<button type="button" class="btn btn-primary btn-sm" id="va-jump-create-btn">+ Buat Surat Jalan</button>';

  let html = pageHeaderHtml(
    'Surat Jalan',
    isSuperAdmin
      ? 'Kelola operasional Surat Jalan aktif, arsip selesai, riwayat lengkap, dan penyelesaian administratif Surat Jalan tertahan.'
      : 'Buat dan pantau Surat Jalan aktif, periksa kecocokan penerimaan Barang Masuk, serta telusuri riwayat dokumen.',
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

  // Shared datalists (Master SKU/Barcode, Suppliers, Known Plates, Known POs for quick follow-up entry)
  html +=
    '<datalist id="sj-products-bc">' +
    master
      .map(
        (m) =>
          '<option value="' + esc(m.sku) + '">' + esc(m.nama) + '</option>' +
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

  if (showCreateForm) {
    html += renderSimplifiedCreateFormHtml(builderState, warehouseName, masterByCode, register, receipts);
  }

  html +=
    '<div class="va-kpi-grid">' +
    '<div class="va-kpi"><div class="va-kpi-label">Surat Jalan Aktif</div><div class="va-kpi-value num">' + fmtNum(kpiActive) + '</div><div class="va-kpi-sub">Sedang berjalan</div></div>' +
    '<div class="va-kpi is-info"><div class="va-kpi-label">Menunggu / Proses</div><div class="va-kpi-value num">' + fmtNum(kpiInProgress) + '</div><div class="va-kpi-sub">Penerimaan Stockkeeper</div></div>' +
    '<div class="va-kpi is-ok"><div class="va-kpi-label">Cocok · Siap Submit</div><div class="va-kpi-value num">' + fmtNum(kpiReady) + '</div><div class="va-kpi-sub">Qty dokumen = aktual</div></div>' +
    '<div class="va-kpi is-warn"><div class="va-kpi-label">Ada Selisih</div><div class="va-kpi-value num">' + fmtNum(kpiSelisih) + '</div><div class="va-kpi-sub">Perlu pemeriksaan</div></div>' +
    '</div>';

  html +=
    '<div class="card">' +
    '<div class="toolbar">' +
    '<div class="search-wrap" style="flex:1;min-width:220px"><input id="va-arr-search" type="search" class="input" placeholder="Cari No. SJ, No. PO, SKU, plat, driver, supplier…" value="' + esc(activeSearch) + '" /></div>' +
    '<select id="va-arr-status" class="input filter-select" aria-label="Filter status aktif">' +
    '<option value="all"' + (activeStatusFilter === 'all' ? ' selected' : '') + '>Semua Aktif (' + fmtNum(activeArrivalsAll.length) + ')</option>' +
    '<option value="MENUNGGU"' + (activeStatusFilter === 'MENUNGGU' ? ' selected' : '') + '>Menunggu Penerimaan</option>' +
    '<option value="PROSES"' + (activeStatusFilter === 'PROSES' ? ' selected' : '') + '>Sedang Diterima</option>' +
    '<option value="COCOK"' + (activeStatusFilter === 'COCOK' ? ' selected' : '') + '>Cocok · Siap Submit</option>' +
    '<option value="SELISIH"' + (activeStatusFilter === 'SELISIH' ? ' selected' : '') + '>Ada Selisih</option>' +
    '</select>' +
    '<input id="va-arr-from" type="date" class="input filter-date" value="' + esc(activeDateFrom) + '" aria-label="Dari tanggal" />' +
    '<input id="va-arr-to" type="date" class="input filter-date" value="' + esc(activeDateTo) + '" aria-label="Sampai tanggal" />' +
    '<button type="button" class="btn btn-sm" id="va-arr-export-btn">' + iconSvg('download') + '<span>Export Excel</span></button>' +
    '</div>' +
    buildArrivalCardsHtml(filteredActive, {
      allowOperationalActions: true,
      isSuperAdmin,
      emptyTitle: 'Tidak ada Surat Jalan aktif yang cocok',
      emptyDesc: 'Klik "+ Buat Surat Jalan" untuk mencatat Surat Jalan baru, atau buka tab Selesai / Riwayat untuk melihat arsip.',
    }) +
    '</div>';

  // Unregistered Stockkeeper plate recap (kept cleanly for operational workflow!)
  if (unregisteredPlates.length > 0) {
    const filteredUnreg = unregisteredPlates.filter((up) => {
      if (activeDateFrom && up.tgl < activeDateFrom) return false;
      if (activeDateTo && up.tgl > activeDateTo) return false;
      if (!activeSearch.trim()) return true;
      return [up.vehiclePlate, up.tgl, up.pics.join(' '), ...up.rows.flatMap((r) => [r.sku, r.barcode, r.nama])]
        .join(' ')
        .toLowerCase()
        .includes(activeSearch.trim().toLowerCase());
    });
    if (filteredUnreg.length > 0) {
      html +=
        '<div class="card" style="margin-top:14px">' +
        '<div class="card-header">' +
        '<div><h3 class="card-title">Barang Masuk Stockkeeper Belum Terhubung Surat Jalan</h3>' +
        '<p class="muted" style="margin:2px 0 0;font-size:12.5px">Dikelompokkan berdasarkan nomor plat kendaraan agar mudah dibuatkan Surat Jalan yang sesuai.</p></div>' +
        '<span class="badge badge-info">' + fmtNum(filteredUnreg.length) + ' Mobil</span>' +
        '</div><div class="va-arrival-list">';
      for (const up of filteredUnreg) {
        html +=
          '<div class="va-sj-block"><div class="va-sj-head">' +
          '<div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">' +
          '<span class="va-plate-badge">' + esc(up.vehiclePlate) + '</span>' +
          '<span style="font-size:12.5px;color:var(--text-muted)">Tanggal: <strong>' + esc(formatDateId(up.tgl)) + '</strong></span>' +
          '<span class="va-pill">' + fmtNum(up.totalLines) + ' Input</span>' +
          '<span class="va-pill is-po">' + fmtNum(up.totalQty) + ' PCS</span>' +
          (up.pics.length ? '<span class="muted" style="font-size:12px">PIC: ' + esc(up.pics.join(', ')) + '</span>' : '') +
          '</div>' +
          '<div style="display:flex;gap:6px;flex-wrap:wrap">' +
          (activeArrivalsAll.length > 0
            ? '<button type="button" class="btn btn-sm" data-va-link-plate-to-active="' + esc(up.vehiclePlate) + '" data-va-plate-key="' + esc(up.plateKey) + '">Tautkan ke SJ Aktif</button>'
            : '') +
          '<button type="button" class="btn btn-primary btn-sm" data-va-create-from-plate="' + esc(up.vehiclePlate) + '" data-va-create-tgl="' + esc(up.tgl) + '" data-va-plate-key="' + esc(up.plateKey) + '">+ Buat SJ (Isi SKU Otomatis)</button>' +
          '</div>' +
          '</div><div class="table-wrap"><table><thead><tr><th>SKU &amp; Barcode</th><th>Nama Barang</th><th>Lokasi</th><th>Expiry</th><th class="right">Qty Aktual</th><th>PIC</th></tr></thead><tbody>' +
          up.rows
            .map(
              (r) =>
                '<tr><td class="mono"><strong>' + esc(r.sku || '-') + '</strong>' + (r.barcode ? '<div class="muted" style="font-size:11px">' + esc(r.barcode) + '</div>' : '') + '</td><td>' + esc(r.nama || '-') + '</td><td>' + esc(r.lok || '—') + '</td><td class="num">' + esc(r.exp || '—') + '</td><td class="right num"><strong>+' + fmtNum(r.qty) + '</strong></td><td>' + esc((r.by || '-') + (r.ket ? ' · ' + r.ket : '')) + '</td></tr>'
            )
            .join('') +
          '</tbody></table></div></div>';
      }
      html += '</div></div>';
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
    const forceLine = isForceClosed ? documentLines[0] : null;
    const isClosedDoc = isForceClosed || (matched && !pending);
    const plates = [...new Set(documentLines.map((r) => normalizeVehiclePlate(r.vehicle_plate_number || r.noPlat)).filter(Boolean))];
    const pos = [...new Set(documentLines.map((r) => normalizeDocRef(r.poNumber || r.po_delivery_number)).filter(Boolean))];
    const missingRegister = rows.every(([, v]) => !v.expected);
    const statusText = isForceClosed
      ? String(forceLine?.forceCompletedStatusLabel || 'Selesai Administratif')
      : supplierMismatch
        ? 'Supplier berbeda'
        : matched
          ? pending
            ? 'Cocok · Siap Submit'
            : 'Selesai'
          : missingRegister
            ? 'Belum ada Surat Jalan'
            : rows.every(([, v]) => !v.received)
              ? 'Menunggu Barang Masuk'
              : 'Selisih · ' + gapCount + ' SKU';

    const statusBadge = isForceClosed
      ? '<span class="badge ' + (forceLine?.forceCompletedType === 'ALREADY_RECEIVED' ? 'badge-info' : 'badge-warn') + '">' + esc(statusText) + '</span>'
      : matched && !pending
        ? '<span class="badge badge-ok">Selesai</span>'
        : matched && pending
          ? '<span class="badge badge-ok">Cocok · Siap Submit</span>'
          : missingRegister || supplierMismatch
            ? '<span class="badge badge-err">' + esc(statusText) + '</span>'
            : rows.every(([, v]) => !v.received)
              ? '<span class="badge badge-muted">Menunggu</span>'
              : '<span class="badge badge-warn">' + esc(statusText) + '</span>';

    const queueBucket: HistoryQueueFilter = isClosedDoc
      ? 'resolved'
      : missingRegister || supplierMismatch
        ? 'failed'
        : matched || rows.every(([, v]) => !v.received)
          ? 'pending'
          : 'review';

    const docReceivingId =
      extractArrivalIdFromScopedKey(doc) ||
      String(documentLines[0]?.receivingId || documentLines[0]?.arrivalId || '');
    const docBaseKey = extractBaseDatedKey(doc);
    html +=
      '<tr data-sj-doc="' + esc(doc) + '" data-sj-queue="' + queueBucket + '">' +
      '<td><button type="button" class="btn btn-sm" data-sj-detail aria-expanded="false">' + esc(JSON.parse(doc)[0]) + '</button>' +
      (docReceivingId ? '<div class="muted mono" style="font-size:10.5px;margin-top:2px">' + esc(docReceivingId) + '</div>' : '') +
      '</td>' +
      '<td class="mono" style="font-size:12px">' + esc(plates.join(', ') || '—') + (pos.length ? '<div class="muted" style="font-size:11px">PO: ' + esc(pos.join(', ')) + '</div>' : '') + '</td>' +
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
        : '') +
      (documentLines.length && !isClosedDoc
        ? '<div class="toolbar" style="margin-bottom:8px"><div style="display:flex;gap:6px;flex-wrap:wrap"><button type="button" class="btn btn-sm" data-sj-edit="' + esc(doc) + '">Edit SJ</button>' +
          '<button type="button" class="btn btn-sm btn-danger" data-sj-delete="' + esc(doc) + '">Hapus SJ</button></div>' +
          '<div style="display:flex;gap:6px;flex-wrap:wrap">' +
          (matched && pending ? '<button type="button" class="btn btn-primary btn-sm" data-done="' + esc(docBaseKey) + '" data-done-arrival="' + esc(docReceivingId) + '">Submit Selesai</button>' : '') +
          (isSuperAdmin ? '<button type="button" class="btn btn-sm btn-force-complete" data-force-complete-sj="' + esc(docBaseKey) + '" data-force-complete-arrival="' + esc(docReceivingId) + '">Paksa Selesaikan Surat Jalan</button>' : '') +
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
            '<tr data-sj-item><td class="mono">' + esc(sku) + '</td><td>' + esc(v.nama) + '</td><td class="right num">' + fmtNum(v.expected) + '</td><td class="right num">' + fmtNum(v.received) + '</td><td class="right num">' + (v.received > v.expected ? '+' : '') + fmtNum(v.received - v.expected) + '</td></tr>'
        )
        .join('') +
      '</tbody></table></div></td></tr>';
  }
  html += '</tbody></table></div></div>';

  root.innerHTML = html;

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
      if (!showCreateForm) builderState = createEmptyBuilderState();
      renderApp();
    };
  }
  const jumpCreateBtn = (root as HTMLElement).querySelector<HTMLButtonElement>('#va-jump-create-btn');
  if (jumpCreateBtn) {
    jumpCreateBtn.onclick = () => {
      builderState = createEmptyBuilderState();
      showCreateForm = true;
      suratJalanTab = 'aktif';
      renderApp();
    };
  }

  // =========================================================================
  // NORMAL OPERATIONAL SUBMIT DONE (SCOPED BY RECEIVING ID / ARRIVAL KEY)
  // Supports explicit inboundLineId binding (even cross-date SJ vs receiving!)
  // AND atomically materializes split Pass-3 plate allocations (zero stock drift).
  // =========================================================================
  function submitDone(selected: string[], arrivalScopeKey?: string) {
    if (warehouse !== appState.W.cur) return;
    const data = curData();
    const actor = appState.masukAdminName || appState.W.user || 'Admin Gudang';
    const cleanScope = String(arrivalScopeKey || '').trim();
    const selectedSet = new Set(selected.map(extractBaseDatedKey));

    // Step 1: Pre-verify readiness BEFORE materializing any Pass-3 virtual split allocations (_allocatedFromId)
    const preArrivals = buildVehicleArrivals(data.inboundRegister, data.masuk);
    const virtualSplitAllocs: LinkMasukAllocationInput[] = [];
    for (const arr of preArrivals) {
      if (cleanScope && arr.arrivalKey !== cleanScope) continue;
      for (const sj of arr.sjs) {
        if (!selectedSet.has(sj.datedDocKey)) continue;
        if (!sj.canSubmitDone) {
          showToast('Periksa kembali qty, supplier, atau status ' + label(sj.datedDocKey) + ' sebelum Submit Selesai.', 'warn');
          return;
        }
        for (const po of sj.pos) {
          for (const ln of po.lines) {
            for (const rec of ln.receipts) {
              if (!rec._allocatedFromId) continue;
              const qtyNum = Number(rec.qty || 0);
              if (qtyNum > 0) {
                virtualSplitAllocs.push({
                  receiptId: String(rec._allocatedFromId),
                  targetLineId: ln.lineId,
                  allocateQty: qtyNum,
                });
              }
            }
          }
        }
      }
    }
    if (virtualSplitAllocs.length > 0) {
      const splitRes = applyLinkMasukAllocations(data, virtualSplitAllocs, {
        actor,
        syncBatch: syncMasukBatchQty,
        auditSummaryPrefix: 'Alokasi otomatis saat Submit Selesai',
      });
      if (splitRes.ok === false) {
        showToast(splitRes.error, 'warn');
        return;
      }
    }

    const activeReg = filterActiveRecords(data.inboundRegister);
    const activeRegById = new Map(activeReg.map((r) => [String(r.id || ''), r]));
    const resolve = receiptKeyFor(activeReg);
    const freshArrivals = buildVehicleArrivals(data.inboundRegister, data.masuk);
    const activeMasukById = new Map(filterActiveRecords(data.masuk).map((r) => [String(r.id), r]));
    const approvals: Array<{
      doc: string;
      header: any;
      targets: any[];
      plateMatchedIds: Set<string>;
      lineMetaByReceiptId: Map<string, { sjNumber: string; poNumber: string; arrivalId: string; inboundLineId: string }>;
    }> = [];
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
    for (const row of filterActiveRecords(data.masuk)) {
      const lid = String(row.inboundLineId || '').trim();
      const linkedReg = lid ? activeRegById.get(lid) : undefined;
      if (linkedReg) {
        const doc = datedKey(linkedReg);
        if (!selectedSet.has(doc)) continue;
        if (cleanScope && getArrivalGroupKey(linkedReg) !== cleanScope) continue;
        const lines = receiptByDoc.get(doc) || [];
        lines.push(row);
        receiptByDoc.set(doc, lines);
        continue;
      }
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
              if (rec._allocatedFromId) continue;
              const rid = String(rec.id || '');
              if (!rid || existingIds.has(rid) || bucket.ids.has(rid)) continue;
              const realRow = activeMasukById.get(rid);
              if (!realRow || documentNumber(realRow)) continue;
              bucket.ids.add(rid);
              bucket.rows.push(realRow);
              bucket.meta.set(rid, {
                sjNumber: sj.sjNumber,
                poNumber: po.poNumber,
                arrivalId: arr.arrivalId || arr.receivingId || '',
                inboundLineId: ln.lineId,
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
        showToast('Periksa kembali qty, supplier, atau status ' + label(doc) + ' sebelum Submit Selesai.', 'warn');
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
    for (const { doc, header, targets, plateMatchedIds, lineMetaByReceiptId } of approvals) {
      const regLines = registerByDoc.get(doc) || [];
      for (const row of targets) {
        const before = { ...row };
        const linkedMeta = plateMatchedIds.has(String(row.id)) ? lineMetaByReceiptId.get(String(row.id)) : undefined;
        const rowSku = normSku(row.sku || row.barcode);
        const uniqueSkuLine =
          !row.inboundLineId && !linkedMeta
            ? regLines.filter((rl) => normSku(rl.sku || rl.barcode) === rowSku)
            : [];
        const inferredLine = uniqueSkuLine.length === 1 ? uniqueSkuLine[0] : undefined;
        Object.assign(row, {
          ...(linkedMeta
            ? {
                noDoc: documentNumber(header),
                sjNumber: linkedMeta.sjNumber,
                poNumber: linkedMeta.poNumber,
                arrivalId: linkedMeta.arrivalId,
                inboundLineId: linkedMeta.inboundLineId,
              }
            : inferredLine
              ? {
                  arrivalId: inferredLine.arrivalId || inferredLine.receivingId || row.arrivalId || '',
                  inboundLineId: inferredLine.id,
                  sjNumber: inferredLine.sjNumber || documentNumber(header),
                  poNumber: inferredLine.poNumber || inferredLine.po_delivery_number || header.po_delivery_number,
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
  // SUPER ADMIN ONLY: PAKSA SELESAIKAN SURAT JALAN (ADMINISTRATIVE OVERRIDE)
  // =========================================================================
  function buildSuperAdminHeaders(withJson = false): Record<string, string> {
    const h: Record<string, string> = {};
    if (withJson) h['Content-Type'] = 'application/json';
    if (appState.appAuthToken) h['X-App-Auth'] = appState.appAuthToken;
    if (appState.pinSessionToken) h['X-Pin-Token'] = appState.pinSessionToken;
    return h;
  }

  async function openForceCompleteDialog(docKey: string, arrivalId?: string) {
    if (getEffectiveRole() !== 'super_admin') {
      showToast('Fitur Paksa Selesaikan Surat Jalan hanya dapat diakses oleh Super Admin.', 'warn');
      return;
    }
    const cleanArrivalId = String(arrivalId || '').trim();
    const dialog = document.createElement('dialog');
    dialog.className = 'sj-fc-dialog';
    dialog.innerHTML =
      '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:10px">' +
      '<h2 style="margin:0;font-size:17px">Paksa Selesaikan Surat Jalan</h2>' +
      '<button type="button" class="btn btn-sm" data-fc-close>Tutup</button>' +
      '</div>' +
      '<p class="muted" style="margin:8px 0">Memeriksa kondisi transaksi Barang Masuk dan Surat Jalan di server…</p>';
    root.append(dialog);
    dialog.onclose = () => dialog.remove();
    dialog.querySelector<HTMLButtonElement>('[data-fc-close]')!.onclick = () => dialog.close();
    dialog.showModal();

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
          '<h2 style="margin:0 0 8px;font-size:17px">Paksa Selesaikan Surat Jalan</h2>' +
          '<div class="inline-alert warn">' + esc(msg) + '</div>' +
          '<div style="display:flex;justify-content:flex-end;margin-top:12px"><button type="button" class="btn" data-fc-close>Tutup</button></div>';
        dialog.querySelector<HTMLButtonElement>('[data-fc-close]')!.onclick = () => dialog.close();
        return;
      }
      inspection = json.inspection as ForceCompleteInspection;
    } catch {
      dialog.innerHTML =
        '<h2 style="margin:0 0 8px;font-size:17px">Paksa Selesaikan Surat Jalan</h2>' +
        '<div class="inline-alert warn">Gagal terhubung ke server. Periksa koneksi lalu coba lagi.</div>' +
        '<div style="display:flex;justify-content:flex-end;margin-top:12px"><button type="button" class="btn" data-fc-close>Tutup</button></div>';
      dialog.querySelector<HTMLButtonElement>('[data-fc-close]')!.onclick = () => dialog.close();
      return;
    }

    if (inspection.alreadyClosed) {
      dialog.innerHTML =
        '<h2 style="margin:0 0 8px;font-size:17px">Surat Jalan Sudah Selesai</h2>' +
        '<p class="muted">Dokumen <strong>' + esc(inspection.sjNumber) + '</strong> sudah berstatus Selesai dan terkunci.</p>' +
        '<div style="display:flex;justify-content:flex-end;margin-top:12px"><button type="button" class="btn btn-primary" data-fc-close>Tutup</button></div>';
      dialog.querySelector<HTMLButtonElement>('[data-fc-close]')!.onclick = () => dialog.close();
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

    dialog.innerHTML =
      '<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;margin-bottom:10px">' +
      '<div><h2 style="margin:0;font-size:17px">Paksa Selesaikan Surat Jalan</h2>' +
      '<div class="muted" style="font-size:12.5px;margin-top:2px">Penyelesaian Administratif Khusus Super Admin (Override Validasi Normal)</div></div>' +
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
      '<div class="sj-fc-qty-box"><label>Sudah Diterima</label><strong style="color:var(--ok-text)">' + fmtNum(inspection.qtyReceived) + '</strong></div>' +
      '<div class="sj-fc-qty-box"><label>Belum Diterima</label><strong style="color:' + (inspection.qtyUnreceived > 0 ? 'var(--warn-text)' : 'var(--text-muted)') + '">' + fmtNum(inspection.qtyUnreceived) + '</strong></div>' +
      '</div>' +
      linesTableHtml +
      receiptsTableHtml +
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
      '<span>Saya memahami bahwa <strong>Paksa Selesaikan Surat Jalan</strong> adalah penyelesaian administratif dengan override terhadap validasi normal, <strong>tidak menambahkan stok</strong>, <strong>tidak membuat transaksi Barang Masuk baru</strong>, dan dicatat permanen pada Audit Log atas nama Super Admin (<strong>' + esc(superAdminName) + '</strong>).</span>' +
      '</label>' +
      '<p id="sj-fc-err" style="color:var(--err);font-size:12.5px;margin:8px 0 0" role="alert"></p>' +
      '<div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px;flex-wrap:wrap">' +
      '<button type="button" class="btn" data-fc-close>Batal</button>' +
      '<button type="submit" class="btn btn-primary" id="sj-fc-submit">Konfirmasi Paksa Selesaikan</button>' +
      '</div></form>';

    dialog.querySelectorAll<HTMLButtonElement>('[data-fc-close]').forEach((b) => {
      b.onclick = () => dialog.close();
    });

    const form = dialog.querySelector<HTMLFormElement>('#sj-fc-form')!;
    const reasonEl = dialog.querySelector<HTMLTextAreaElement>('#sj-fc-reason')!;
    const overrideChk = dialog.querySelector<HTMLInputElement>('#sj-fc-confirm-override')!;
    const noRecChk = dialog.querySelector<HTMLInputElement>('#sj-fc-confirm-no-receipt');
    const submitBtn = dialog.querySelector<HTMLButtonElement>('#sj-fc-submit')!;
    const errEl = dialog.querySelector<HTMLElement>('#sj-fc-err')!;
    const idempotencyKey = 'fc_' + Date.now() + '_' + Math.random().toString(36).slice(2, 10);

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
      if (inspection.requiresWithoutReceiptConfirmation && !noRecChk?.checked) {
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
          submitBtn.textContent = 'Konfirmasi Paksa Selesaikan';
          return;
        }
        dialog.close();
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
        submitBtn.textContent = 'Konfirmasi Paksa Selesaikan';
      }
    };
  }

  if (isSuperAdmin) {
    (root as HTMLElement).querySelectorAll<HTMLButtonElement>('[data-force-complete-sj]').forEach((btn) => {
      btn.onclick = (ev) => {
        ev.stopPropagation();
        const dk = btn.dataset.forceCompleteSj || '';
        const aid = btn.dataset.forceCompleteArrival || '';
        if (dk) void openForceCompleteDialog(dk, aid);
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
      confirmDialog(
        'Submit Selesai Surat Jalan',
        '<p>Tandai <strong>' + fmtNum(arr.readySjDocKeys.length) + '</strong> Surat Jalan cocok pada kedatangan <strong>' + esc(arr.receivingId) + '</strong> (mobil <strong>' + esc(arr.vehiclePlate) + '</strong>) sebagai Selesai?</p>',
        () => submitDone(arr.readySjDocKeys, arr.arrivalKey),
        false
      );
    };
  });

  // =========================================================================
  // EXPLICIT RECONCILIATION DIALOG: LINK / SMART-SPLIT BARANG MASUK TO ARRIVAL
  // =========================================================================
  function openLinkMasukDialog(arrivalKey: string, initialSearch = '') {
    if (warehouse !== appState.W.cur) return;
    const dialog = document.createElement('dialog');
    dialog.className = 'va-link-dialog';
    root.append(dialog);
    dialog.onclose = () => {
      dialog.remove();
      renderApp();
    };

    let searchFilter = initialSearch;
    let samePlateOnly = false;
    const actor = appState.masukAdminName || appState.W.user || 'Admin Gudang';

    function paintLinkDialog() {
      const latestData = curData();
      const freshArrivals = buildVehicleArrivals(latestData.inboundRegister, latestData.masuk);
      const arr = freshArrivals.find((a) => a.arrivalKey === arrivalKey);
      if (!arr) {
        dialog.close();
        return;
      }

      const openNeeds: Array<{ lineId: string; sjNumber: string; poNumber: string; sku: string; nama: string; expectedQty: number; receivedQty: number; remainingQty: number }> = [];
      for (const sj of arr.sjs) {
        if (sj.allDone || sj.forceCompleted) continue;
        for (const po of sj.pos) {
          for (const ln of po.lines) {
            if (ln.remainingQty > 0) {
              openNeeds.push({
                lineId: ln.lineId,
                sjNumber: sj.sjNumber,
                poNumber: po.poNumber,
                sku: normSku(ln.line.sku),
                nama: String(ln.line.nama || ln.line.sku || ''),
                expectedQty: ln.expectedQty,
                receivedQty: ln.receivedQty,
                remainingQty: ln.remainingQty,
              });
            }
          }
        }
      }

      const allCandidates = findUnlinkedMasukCandidates(arr, latestData.inboundRegister, latestData.masuk);
      const autoPlan = autoBuildAllocationsForArrival(arr, latestData.inboundRegister, latestData.masuk);
      const autoPlanQty = autoPlan.reduce((s, p) => s + p.allocateQty, 0);

      const qNorm = searchFilter.trim().toLowerCase();
      const shown = allCandidates.filter((c) => {
        if (samePlateOnly && !c.samePlate) return false;
        if (!qNorm) return true;
        return [c.vehiclePlate, c.sku, c.barcode, c.nama, c.tgl, c.by, c.lok, c.ket]
          .join(' ')
          .toLowerCase()
          .includes(qNorm);
      });

      dialog.innerHTML =
        '<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;margin-bottom:10px">' +
        '<div><h2 style="margin:0;font-size:17px">Tautkan Barang Masuk ke Surat Jalan</h2>' +
        '<div class="muted" style="font-size:12.5px;margin-top:2px">Kedatangan <strong class="mono">' +
        esc(arr.receivingId) +
        '</strong> · Plat <strong class="mono">' +
        esc(arr.vehiclePlate || '—') +
        '</strong> · Tgl SJ <strong>' +
        esc(formatDateId(arr.tgl)) +
        '</strong>. Penautan &amp; pemecahan Qty <strong>tidak mengubah total stok gudang</strong>.</div></div>' +
        '<button type="button" class="btn btn-sm" data-va-link-close>Tutup</button>' +
        '</div>' +
        '<div class="va-link-needs-box">' +
        '<div style="font-size:12px;font-weight:700;margin-bottom:6px">Kebutuhan Sisa SKU pada Kedatangan Ini (' +
        fmtNum(openNeeds.length) +
        ' baris belum lengkap):</div>' +
        (openNeeds.length
          ? '<div class="va-link-needs-chips">' +
            openNeeds
              .map(
                (n) =>
                  '<span class="va-link-need-chip"><strong>' +
                  esc(n.sjNumber) +
                  '</strong> / ' +
                  esc(n.poNumber) +
                  ' · <span class="mono">' +
                  esc(n.sku) +
                  '</span> · Sisa <strong>' +
                  fmtNum(n.remainingQty) +
                  '</strong>/' +
                  fmtNum(n.expectedQty) +
                  '</span>'
              )
              .join('') +
            '</div>'
          : '<div style="font-size:12.5px;color:var(--ok-text);font-weight:600">✓ Seluruh baris SKU pada kedatangan ini sudah terpenuhi. Anda dapat langsung menekan Submit Selesai.</div>') +
        '</div>' +
        '<div class="toolbar" style="margin:10px 0">' +
        '<div class="search-wrap" style="flex:1;min-width:200px"><input id="va-link-search" type="search" class="input" placeholder="Cari plat, SKU, nama barang, tanggal, PIC…" value="' +
        esc(searchFilter) +
        '" /></div>' +
        '<label style="display:flex;align-items:center;gap:6px;font-size:12.5px;cursor:pointer"><input id="va-link-same-plate" type="checkbox"' +
        (samePlateOnly ? ' checked' : '') +
        ' /> Plat sama saja (' +
        esc(arr.vehiclePlate || '—') +
        ')</label>' +
        (autoPlan.length > 0
          ? '<button type="button" class="btn btn-primary btn-sm" id="va-link-auto-btn">⚡ Tautkan Otomatis (' +
            fmtNum(autoPlan.length) +
            ' Alokasi · ' +
            fmtNum(autoPlanQty) +
            ' PCS)</button>'
          : '') +
        '</div>' +
        '<div class="table-wrap" style="max-height:52vh;overflow:auto"><table><thead><tr>' +
        '<th>Tgl &amp; Plat</th><th>SKU &amp; Barang</th><th class="right">Qty Masuk</th><th>Lokasi &amp; PIC</th><th style="min-width:210px">Baris SJ / PO Tujuan</th><th style="width:92px">Qty Alokasi</th><th class="right">Aksi</th>' +
        '</tr></thead><tbody>' +
        (shown.length
          ? shown
              .map((c) => {
                const tierCls =
                  c.tier === 'SAME_PLATE_NEEDED_SKU'
                    ? 'badge-ok'
                    : c.tier === 'SAME_PLATE_OTHER_SKU'
                      ? 'badge-info'
                      : c.tier === 'NEEDED_SKU_OTHER_PLATE'
                        ? 'badge-warn'
                        : 'badge-muted';
                const diffBadge =
                  c.dateDiffDays !== null && c.dateDiffDays > 0
                    ? '<div class="muted" style="font-size:10.5px">Beda ' + c.dateDiffDays + ' hari dr tgl SJ</div>'
                    : '';
                const lineSelectHtml = c.matchingLines.length
                  ? '<select class="input" data-link-target="' +
                    esc(c.receiptId) +
                    '" style="font-size:12px;padding:4px 6px">' +
                    c.matchingLines
                      .map(
                        (ml) =>
                          '<option value="' +
                          esc(ml.lineId) +
                          '"' +
                          (ml.lineId === c.recommendedLineId ? ' selected' : '') +
                          '>' +
                          esc(ml.sjNumber) +
                          ' · ' +
                          esc(ml.poNumber) +
                          ' (Sisa ' +
                          fmtNum(ml.remainingQty) +
                          '/' +
                          fmtNum(ml.expectedQty) +
                          ')</option>'
                      )
                      .join('') +
                    '</select>'
                  : '<span class="muted" style="font-size:11.5px">SKU tidak ada di SJ ini</span>';
                return (
                  '<tr>' +
                  '<td><div class="mono" style="font-size:12px">' +
                  esc(formatDateId(c.tgl)) +
                  '</div><div><span class="va-plate-badge" style="font-size:11px;padding:1px 6px">' +
                  esc(c.vehiclePlate || 'TANPA PLAT') +
                  '</span></div>' +
                  '<div style="margin-top:3px"><span class="badge ' +
                  tierCls +
                  '" style="font-size:10.5px">' +
                  esc(c.tierLabel) +
                  '</span></div>' +
                  diffBadge +
                  '</td>' +
                  '<td><div class="mono" style="font-weight:700;font-size:12px">' +
                  esc(c.sku) +
                  '</div><div style="font-size:12.5px">' +
                  esc(c.nama) +
                  '</div>' +
                  (c.exp ? '<div class="muted" style="font-size:11px">Exp: ' + esc(c.exp) + '</div>' : '') +
                  '</td>' +
                  '<td class="right num"><strong>' +
                  fmtNum(c.qty) +
                  '</strong></td>' +
                  '<td style="font-size:12px"><div>' +
                  esc(c.lok || '—') +
                  '</div><div class="muted">' +
                  esc(c.by || '-') +
                  '</div></td>' +
                  '<td>' +
                  lineSelectHtml +
                  '</td>' +
                  '<td>' +
                  (c.matchingLines.length
                    ? '<input type="number" class="input num" min="1" max="' +
                      c.qty +
                      '" step="1" value="' +
                      c.recommendedQty +
                      '" data-link-qty="' +
                      esc(c.receiptId) +
                      '" style="width:84px;padding:4px 6px" />' +
                      (c.recommendedQty < c.qty
                        ? '<div class="muted" style="font-size:10px;margin-top:2px">Split otomatis</div>'
                        : '')
                    : '—') +
                  '</td>' +
                  '<td class="right">' +
                  (c.matchingLines.length
                    ? '<button type="button" class="btn btn-primary btn-sm" data-link-apply="' +
                      esc(c.receiptId) +
                      '">Tautkan</button>'
                    : '') +
                  '</td></tr>'
                );
              })
              .join('')
          : '<tr><td colspan="7" class="muted" style="text-align:center;padding:22px">Tidak ada Barang Masuk belum tertaut yang cocok dengan filter ini.</td></tr>') +
        '</tbody></table></div>';

      dialog.querySelector<HTMLButtonElement>('[data-va-link-close]')!.onclick = () => dialog.close();
      const sInp = dialog.querySelector<HTMLInputElement>('#va-link-search')!;
      sInp.oninput = () => {
        const pos = sInp.selectionStart || sInp.value.length;
        searchFilter = sInp.value;
        paintLinkDialog();
        const nextInp = dialog.querySelector<HTMLInputElement>('#va-link-search');
        if (nextInp) {
          nextInp.focus();
          nextInp.setSelectionRange(pos, pos);
        }
      };
      const spChk = dialog.querySelector<HTMLInputElement>('#va-link-same-plate')!;
      spChk.onchange = () => {
        samePlateOnly = spChk.checked;
        paintLinkDialog();
      };

      const autoBtn = dialog.querySelector<HTMLButtonElement>('#va-link-auto-btn');
      if (autoBtn) {
        autoBtn.onclick = () => {
          const fresh = curData();
          const res = applyLinkMasukAllocations(fresh, autoPlan, {
            actor,
            syncBatch: syncMasukBatchQty,
            auditSummaryPrefix: 'Tautkan otomatis Barang Masuk',
          });
          if (res.ok === false) {
            showToast(res.error, 'warn');
            return;
          }
          writeWarehouseData(warehouse, fresh);
          expandedArrivalKeys.add(arrivalKey);
          showToast(
            fmtNum(res.linkedCount) +
              ' alokasi (' +
              fmtNum(res.totalAllocatedQty) +
              ' PCS) berhasil ditautkan' +
              (res.splitCount > 0 ? ' dengan ' + res.splitCount + ' pecah otomatis (stok tetap)' : ''),
            'ok'
          );
          paintLinkDialog();
        };
      }

      dialog.querySelectorAll<HTMLSelectElement>('[data-link-target]').forEach((sel) => {
        sel.onchange = () => {
          const rid = sel.dataset.linkTarget || '';
          const cand = allCandidates.find((c) => c.receiptId === rid);
          const opt = cand?.matchingLines.find((ml) => ml.lineId === sel.value);
          const qInp = dialog.querySelector<HTMLInputElement>('[data-link-qty="' + rid + '"]');
          if (cand && opt && qInp) {
            qInp.value = String(opt.remainingQty > 0 ? Math.min(cand.qty, opt.remainingQty) : cand.qty);
          }
        };
      });

      dialog.querySelectorAll<HTMLButtonElement>('[data-link-apply]').forEach((btn) => {
        btn.onclick = () => {
          const rid = btn.dataset.linkApply || '';
          const sel = dialog.querySelector<HTMLSelectElement>('[data-link-target="' + rid + '"]');
          const qInp = dialog.querySelector<HTMLInputElement>('[data-link-qty="' + rid + '"]');
          if (!sel || !qInp) return;
          const targetLineId = sel.value;
          const allocateQty = Math.floor(Number(qInp.value));
          const fresh = curData();
          const res = applyLinkMasukAllocations(
            fresh,
            [{ receiptId: rid, targetLineId, allocateQty }],
            {
              actor,
              syncBatch: syncMasukBatchQty,
            }
          );
          if (res.ok === false) {
            showToast(res.error, 'warn');
            return;
          }
          writeWarehouseData(warehouse, fresh);
          expandedArrivalKeys.add(arrivalKey);
          showToast(
            'Barang Masuk (' +
              fmtNum(res.totalAllocatedQty) +
              ' PCS) ditautkan' +
              (res.splitCount > 0 ? ' · sisa tetap belum tertaut (stok tidak berubah)' : ''),
            'ok'
          );
          paintLinkDialog();
        };
      });
    }

    paintLinkDialog();
    dialog.showModal();
  }

  (root as HTMLElement).querySelectorAll<HTMLButtonElement>('[data-va-link-arrival]').forEach((btn) => {
    btn.onclick = (ev) => {
      ev.stopPropagation();
      const key = btn.dataset.vaLinkArrival || '';
      if (key) openLinkMasukDialog(key);
    };
  });

  (root as HTMLElement).querySelectorAll<HTMLButtonElement>('[data-va-unlink-receipt]').forEach((btn) => {
    btn.onclick = (ev) => {
      ev.stopPropagation();
      const rid = btn.dataset.vaUnlinkReceipt || '';
      if (!rid) return;
      confirmDialog(
        'Lepas Tautan Barang Masuk',
        '<p>Lepaskan tautan transaksi Barang Masuk ini dari Surat Jalan? Transaksi akan kembali ke daftar <strong>Belum Tertaut</strong> agar bisa dipasangkan ke SJ yang benar. <strong>Jumlah stok gudang tidak akan berubah.</strong></p>',
        () => {
          const latest = curData();
          const actor = appState.masukAdminName || appState.W.user || 'Admin Gudang';
          const res = unlinkMasukFromSuratJalan(latest, rid, actor);
          if (res.ok === false) {
            showToast(res.error, 'warn');
            return;
          }
          writeWarehouseData(warehouse, latest);
          renderApp();
          showToast('Tautan Barang Masuk dilepas (stok tidak berubah)', 'ok');
        },
        false
      );
    };
  });

  (root as HTMLElement).querySelectorAll<HTMLButtonElement>('[data-va-link-plate-to-active]').forEach((btn) => {
    btn.onclick = () => {
      const plate = btn.dataset.vaLinkPlateToActive || '';
      const samePlateActive = activeArrivalsAll.filter((a) => a.vehiclePlate === plate);
      if (samePlateActive.length === 1) {
        expandedArrivalKeys.add(samePlateActive[0].arrivalKey);
        openLinkMasukDialog(samePlateActive[0].arrivalKey, plate);
        return;
      }
      if (activeArrivalsAll.length === 1) {
        expandedArrivalKeys.add(activeArrivalsAll[0].arrivalKey);
        openLinkMasukDialog(activeArrivalsAll[0].arrivalKey, plate);
        return;
      }
      const picker = document.createElement('dialog');
      picker.className = 'card';
      picker.style.cssText = 'width:min(94vw,520px);background:var(--surface);color:var(--text);border:1px solid var(--border-strong);border-radius:var(--radius)';
      const sortedChoices = [
        ...samePlateActive,
        ...activeArrivalsAll.filter((a) => a.vehiclePlate !== plate),
      ];
      picker.innerHTML =
        '<h3 style="margin:0 0 6px">Pilih Kedatangan / Surat Jalan Tujuan</h3>' +
        '<p class="muted" style="margin:0 0 12px;font-size:12.5px">Pilih kedatangan aktif tempat menautkan Barang Masuk plat <strong class="mono">' +
        esc(plate) +
        '</strong>:</p>' +
        '<div style="display:flex;flex-direction:column;gap:8px;max-height:55vh;overflow:auto">' +
        sortedChoices
          .map(
            (a) =>
              '<button type="button" class="btn" style="justify-content:space-between;text-align:left;padding:10px 12px" data-pick-arr="' +
              esc(a.arrivalKey) +
              '"><span><strong class="mono">' +
              esc(a.receivingId) +
              '</strong> · <span class="mono">' +
              esc(a.vehiclePlate) +
              '</span> (' +
              esc(formatDateId(a.tgl)) +
              ')</span><span class="badge ' +
              esc(a.statusBadgeCls) +
              '">Sisa ' +
              fmtNum(a.totalRemainingQty) +
              ' PCS</span></button>'
          )
          .join('') +
        '</div>' +
        '<div style="display:flex;justify-content:flex-end;margin-top:12px"><button type="button" class="btn" data-pick-close>Batal</button></div>';
      root.append(picker);
      picker.onclose = () => picker.remove();
      picker.querySelector<HTMLButtonElement>('[data-pick-close]')!.onclick = () => picker.close();
      picker.querySelectorAll<HTMLButtonElement>('[data-pick-arr]').forEach((b) => {
        b.onclick = () => {
          const k = b.dataset.pickArr || '';
          picker.close();
          if (k) {
            expandedArrivalKeys.add(k);
            openLinkMasukDialog(k, plate);
          }
        };
      });
      picker.showModal();
    };
  });

  (root as HTMLElement).querySelectorAll<HTMLButtonElement>('[data-va-create-from-plate]').forEach((btn) => {
    btn.onclick = () => {
      const plateKey = btn.dataset.vaPlateKey || '';
      const matchedRecap = unregisteredPlates.find((u) => u.plateKey === plateKey);
      const signedInUser = window.__sgpCloud?.getUser?.();
      const defaultAdmin =
        String((signedInUser && signedInUser.displayName) || appState.masukAdminName || appState.W.user || '').trim() ||
        'Admin Gudang';
      if (matchedRecap) {
        const prefilled = buildPrefilledDraftFromPlateRecap(matchedRecap, defaultAdmin);
        builderState = {
          ...prefilled,
          editingArrivalKey: '',
          lockedSjNumbers: [],
          prefilledFromPlate: matchedRecap.vehiclePlate,
        };
      } else {
        builderState = createEmptyBuilderState();
        builderState.vehiclePlate = btn.dataset.vaCreateFromPlate || '';
        builderState.tgl = btn.dataset.vaCreateTgl || todayISO();
      }
      showCreateForm = true;
      suratJalanTab = 'aktif';
      renderApp();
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
      confirmDialog(
        'Hapus Surat Jalan / Kedatangan',
        '<p>Hapus seluruh dokumen Surat Jalan pada mobil <strong>' + esc(arr.vehiclePlate) + '</strong> (' + fmtNum(arr.totalSj) + ' SJ, ' + fmtNum(arr.totalLines) + ' baris SKU)? Data Barang Masuk Stockkeeper tetap tersimpan.</p>',
        () => {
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
        true
      );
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
    addSheet('Detail SJ PO SKU', detailHeaders, detailRows, detailWidths);
    addSheet('Selisih Penerimaan', detailHeaders, diffRows, detailWidths);
    XLSX.writeFile(book, filenamePrefix + '-' + todayISO() + '.xlsx');
  }

  const arrExportBtn = (root as HTMLElement).querySelector<HTMLButtonElement>('#va-arr-export-btn');
  if (arrExportBtn) arrExportBtn.onclick = () => exportArrivalsExcel(filteredActive, 'Surat-Jalan-Aktif');
  const doneExportBtn = (root as HTMLElement).querySelector<HTMLButtonElement>('#va-done-export-btn');
  if (doneExportBtn) doneExportBtn.onclick = () => exportArrivalsExcel(filteredCompleted, 'Surat-Jalan-Selesai');

  // =========================================================================
  // SIMPLIFIED 4-SECTION CREATE / EDIT FORM HANDLERS (WHEN OPEN)
  // =========================================================================
  if (showCreateForm) {
    bindCreateFormHandlers(root, warehouse, masterByCode, register, receipts);
  }

  // =========================================================================
  // TAB 3 (RIWAYAT) HANDLERS — CLEAN ADMIN EXPERIENCE (NO LEGACY BULK CONTROLS)
  // =========================================================================
  const find = (root as HTMLElement).querySelector('#sj-find') as HTMLInputElement;
  const kind = (root as HTMLElement).querySelector('#sj-date-kind') as HTMLSelectElement;
  const from = (root as HTMLElement).querySelector('#sj-date-from') as HTMLInputElement;
  const to = (root as HTMLElement).querySelector('#sj-date-to') as HTMLInputElement;
  const statusButtons = (root as HTMLElement).querySelectorAll('[data-sj-status]') as NodeListOf<HTMLButtonElement>;
  const daily = (root as HTMLElement).querySelector('#sj-daily') as HTMLElement;
  const recap = (root as HTMLElement).querySelector('#sj-recap') as HTMLButtonElement;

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
    const counts: Record<HistoryQueueFilter, number> = { pending: 0, resolved: 0, review: 0, failed: 0, all: 0 };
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
      const queue = row.dataset.sjQueue as HistoryQueueFilter;
      const filterMatch = dateMatch && (!query || docMatch || productMatch.some(Boolean));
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
    (root as HTMLElement).querySelector('#sj-filter-count')!.textContent = visible
      ? fmtNum(visible) + ' dokumen ditemukan'
      : 'Tidak ada dokumen yang cocok dengan filter ini.';
  }

  statusButtons.forEach((button) => {
    button.onclick = () => {
      historyStatusFilter = (button.dataset.sjStatus || 'pending') as HistoryQueueFilter;
      filterDocuments();
    };
  });
  recap.onclick = () => {
    daily.hidden = !daily.hidden;
    recap.setAttribute('aria-expanded', String(!daily.hidden));
    filterDocuments();
  };
  [find, kind, from, to].forEach((input) => input.addEventListener('input', filterDocuments));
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
      ['Receiving ID', 'Tanggal SJ', 'No. SJ', 'No. PO', 'SKU', 'Nama Barang', 'Qty SJ', 'Supplier', 'Plat', 'Pengemudi', 'Admin', 'Keterangan'],
      register
        .filter(included(scopedKeyForRegister))
        .sort(sortDate)
        .map((r) => [r.receivingId || r.arrivalId || '', r.tgl, r.sjNumber || documentNumber(r), r.poNumber || r.po_delivery_number || '', r.sku, r.nama, Number(r.qty || 0), r.supplier, r.vehicle_plate_number || r.noPlat, r.driver_name || r.driver, r.created_by || '', r.ket || '']),
      [22, 14, 20, 20, 15, 40, 12, 24, 16, 20, 20, 32]
    );
    sheet(
      'Barang Masuk',
      ['Receiving ID', 'Tanggal Masuk', 'No. SJ', 'No. PO', 'SKU', 'Nama Barang', 'Qty Masuk', 'Lokasi', 'Keterangan'],
      receipts
        .filter(included(scopedKeyForReceipt))
        .sort(sortDate)
        .map((r) => [r.arrivalId || r.receivingId || '', r.tgl, r.sjNumber || documentNumber(r), r.poNumber || r.po_delivery_number || '', r.sku, r.nama, Number(r.qty || 0), r.lok, r.ket || '']),
      [22, 14, 20, 20, 15, 40, 12, 16, 32]
    );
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

  (root as HTMLElement).querySelectorAll('[data-sj-detail]').forEach((button) => {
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
      if (!window.confirm('Hapus Surat Jalan ' + label(doc) + ' beserta semua baris SKU? Barang Masuk tetap tercatat.')) return;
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
    };
  });

  (root as HTMLElement).querySelectorAll<HTMLButtonElement>('[data-sj-edit]').forEach((button) => {
    button.onclick = () => {
      const doc = button.dataset.sjEdit!;
      const current = editableDocument(doc);
      if (!current) return;
      const original = JSON.stringify(current.lines);
      const first = current.lines[0];
      const dialog = document.createElement('dialog');
      dialog.className = 'card';
      dialog.style.cssText = 'width:min(94vw,760px);max-height:85vh;overflow:auto';
      const attr = (value) => 'value="' + esc(value ?? '') + '"';
      const field = (name, lbl, type = 'text', attrs = '') =>
        '<label class="field">' + lbl + '<input class="input" name="' + name + '" type="' + type + '" required ' + attrs + ' /></label>';
      dialog.innerHTML =
        '<h2>Edit Surat Jalan</h2><form><div class="form-grid">' +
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
        '</tbody></table></div><div style="display:flex;gap:8px;justify-content:flex-end"><button type="button" class="btn" data-cancel>Batal</button><button class="btn btn-primary">Simpan Perubahan</button></div></form>';
      root.append(dialog);
      dialog.onclose = () => dialog.remove();
      dialog.querySelector<HTMLButtonElement>('[data-cancel]')!.onclick = () => dialog.close();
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
        dialog.close();
        renderApp();
        showToast('Surat Jalan diperbarui', 'ok');
      };
      dialog.showModal();
    };
  });
}

// =========================================================================
// SIMPLIFIED 4-SECTION SURAT JALAN FORM (SECTION 7: A / B / C / D)
// =========================================================================
function renderSimplifiedCreateFormHtml(
  state: BuilderState,
  warehouseName: string,
  masterByCode: Map<string, any>,
  existingRegister: any[],
  existingReceipts: any[]
): string {
  let poCount = 0;
  let skuCount = 0;
  let qtyTotal = 0;
  let invalidSkuCount = 0;
  let invalidQtyCount = 0;
  let missingPoCount = 0;
  let dupInsideDraft = false;
  let existingTxMatches = 0;

  const receiptRefs = new Set(
    existingReceipts
      .flatMap((r) => [normalizeDocRef(r.sjNumber || r.noDoc), normalizeDocRef(r.poNumber || r.po_delivery_number), normalizeVehiclePlate(r.vehicle_plate_number || r.noPlat)])
      .filter(Boolean)
  );

  const seenDraftLines = new Set<string>();
  const seenDraftSjs = new Set<string>();
  for (const sj of state.sjs) {
    const sjRef = normalizeDocRef(sj.sjNumber);
    if (sjRef) {
      if (seenDraftSjs.has(sjRef)) dupInsideDraft = true;
      seenDraftSjs.add(sjRef);
    }
    if (sjRef && receiptRefs.has(sjRef)) existingTxMatches++;
    for (const po of sj.pos) {
      poCount++;
      const poRef = normalizeDocRef(po.poNumber);
      if (!poRef) missingPoCount++;
      if (poRef && receiptRefs.has(poRef)) existingTxMatches++;
      for (const it of po.items) {
        skuCount++;
        const resolved = masterByCode.get(normSku(it.sku)) || masterByCode.get(normBarcode(it.barcode || it.sku));
        if (it.sku && !resolved) invalidSkuCount++;
        const q = Number(it.qty || 0);
        if (q > 0) qtyTotal += q;
        else invalidQtyCount++;
        const lk = `${sjRef}|${poRef}|${resolved ? normSku(resolved.sku) : normSku(it.sku)}`;
        if (sjRef && poRef && it.sku) {
          if (seenDraftLines.has(lk)) dupInsideDraft = true;
          seenDraftLines.add(lk);
        }
      }
    }
  }
  const plateRef = normalizeVehiclePlate(state.vehiclePlate);
  if (plateRef && receiptRefs.has(plateRef)) existingTxMatches++;

  const repeatCheck = inspectRepeatedSjMatches(state, existingRegister, existingReceipts);
  const displayReceivingId = state.receivingId || state.arrivalId || generateReceivingId(state.tgl);

  let html =
    '<div class="card" id="va-builder-root" style="margin-bottom:16px;border-color:var(--accent-border)">' +
    '<div class="card-header">' +
    '<div><h2 class="card-title">' +
    (state.editingArrivalKey ? 'Edit Kedatangan Kendaraan (' + esc(state.vehiclePlate) + ')' : 'Catat Kedatangan Kendaraan & Surat Jalan') +
    '</h2>' +
    '<p class="muted" style="margin:2px 0 0;font-size:12.5px">Satu kedatangan kendaraan memiliki Receiving ID unik dan dapat membawa beberapa Surat Jalan &amp; PO sekaligus. Plat yang sama dapat datang kembali kapan saja tanpa menimpa histori lama.</p></div>' +
    '<button type="button" class="btn btn-sm" id="va-cancel-edit-builder">Tutup</button>' +
    '</div>';

  if (state.prefilledFromPlate && !state.editingArrivalKey) {
    html +=
      '<div class="inline-alert info" style="margin:0 0 12px;font-size:12.5px">ℹ Daftar SKU &amp; Qty awal diisi otomatis dari Barang Masuk Stockkeeper plat <strong>' +
      esc(state.prefilledFromPlate) +
      '</strong>. Silakan lengkapi <strong>No. Surat Jalan</strong>, <strong>No. PO</strong>, <strong>Supplier</strong>, serta sesuaikan Qty bila dokumen fisik berbeda.</div>';
  }

  if (state.lockedSjNumbers.length > 0) {
    html +=
      '<div class="inline-alert warn" style="margin:0 0 12px">SJ berikut sudah berstatus Selesai dan terkunci: <strong>' +
      esc(state.lockedSjNumbers.join(', ')) +
      '</strong></div>';
  }

  // SECTION A — VEHICLE ARRIVAL & RECEIVING ID INFORMATION
  html +=
    '<div class="sj-form-section">' +
    '<div class="sj-form-section-title">A. Identitas Kedatangan Kendaraan</div>' +
    '<div class="form-grid">' +
    '<label class="field">Receiving ID (Unik Otomatis)<input class="input mono" type="text" readonly value="' + esc(displayReceivingId) + '" /></label>' +
    '<label class="field">Tanggal Kedatangan / SJ *<input class="input" id="va-b-tgl" type="date" value="' + esc(state.tgl || todayISO()) + '" required /></label>' +
    '<label class="field">Waktu Kedatangan (WIB)<input class="input mono" id="va-b-arrival-time" type="text" readonly value="' + esc(state.arrivalTime || (formatWibDateTime() + ' WIB')) + '" /></label>' +
    '<label class="field">Plat Kendaraan *<input class="input mono" id="va-b-plate" list="sj-plates" autocapitalize="characters" maxlength="64" placeholder="Mis. B 1234 ABC" value="' + esc(state.vehiclePlate) + '" required /></label>' +
    '<label class="field">Nama Pengemudi (Opsional)<input class="input" id="va-b-driver" maxlength="128" placeholder="Nama driver jika tersedia" value="' + esc(state.driverName) + '" /></label>' +
    '<label class="field">Supplier / Pengirim *<input class="input" id="va-b-supplier" list="sj-suppliers" maxlength="128" placeholder="Pilih atau ketik supplier" value="' + esc(state.supplier) + '" required /></label>' +
    '<label class="field">Gudang Tujuan<input class="input" type="text" readonly value="' + esc(warehouseName) + '" /></label>' +
    '<label class="field">Admin Penginput *<input class="input" id="va-b-admin" maxlength="120" value="' + esc(state.adminName) + '" required /></label>' +
    '<label class="field span-2">Catatan (Opsional)<input class="input" id="va-b-ket" maxlength="500" placeholder="Catatan tambahan kedatangan" value="' + esc(state.ket || '') + '" /></label>' +
    '</div>' +
    (repeatCheck.plateHistoryCount > 0 && repeatCheck.lastPlateArrival && !state.editingArrivalKey
      ? '<div class="inline-alert info" style="margin:10px 0 0;font-size:12.5px">ℹ Plat <strong>' + esc(plateRef) + '</strong> pernah datang <strong>' + fmtNum(repeatCheck.plateHistoryCount) + ' kali</strong> sebelumnya (terakhir: ' + esc(repeatCheck.lastPlateArrival.receivingId) + ', ' + esc(formatDateId(repeatCheck.lastPlateArrival.tgl)) + '). Kedatangan ini akan disimpan terpisah dengan Receiving ID baru <strong>' + esc(displayReceivingId) + '</strong>.</div>'
      : '') +
    '</div>';

  // SECTION B — ITEM INFORMATION (MULTI-SJ / MULTI-PO / MULTI-SKU)
  html += '<div class="sj-form-section"><div class="sj-form-section-title">B. Nomor Surat Jalan, PO &amp; Daftar Barang</div>';

  state.sjs.forEach((sj, si) => {
    html +=
      '<div class="va-builder-sj" data-b-sj="' + si + '">' +
      '<div class="va-builder-sj-head">' +
      '<div style="display:flex;flex-wrap:wrap;gap:10px;flex:1;min-width:220px">' +
      '<label class="field" style="flex:1;min-width:190px;margin:0">Nomor Surat Jalan' + (state.sjs.length > 1 ? ' #' + (si + 1) : '') + ' *<input class="input mono" data-b-sj-no="' + si + '" maxlength="128" placeholder="Mis. SJ-2026-001" value="' + esc(sj.sjNumber) + '" required /></label>' +
      '<label class="field" style="flex:1;min-width:180px;margin:0">Supplier Khusus SJ (opsional)<input class="input" list="sj-suppliers" data-b-sj-sup="' + si + '" maxlength="128" placeholder="Default: ' + esc(state.supplier || 'Supplier di atas') + '" value="' + esc(sj.supplier || '') + '" /></label>' +
      '</div>' +
      '<div style="display:flex;gap:6px;flex-wrap:wrap">' +
      '<button type="button" class="btn btn-sm" data-b-add-po="' + si + '">+ Tambah PO</button>' +
      (state.sjs.length > 1 ? '<button type="button" class="btn btn-sm btn-danger" data-b-del-sj="' + si + '">Hapus SJ</button>' : '') +
      '</div></div>';

    sj.pos.forEach((po, pi) => {
      html +=
        '<div class="va-builder-po" data-b-po="' + si + ':' + pi + '">' +
        '<div class="va-builder-po-head">' +
        '<label class="field" style="flex:1;max-width:340px;margin:0">Nomor PO Terkait' + (sj.pos.length > 1 ? ' #' + (pi + 1) : '') + ' *<input class="input mono" list="sj-pos" data-b-po-no="' + si + ':' + pi + '" maxlength="128" placeholder="Mis. PO-1001" value="' + esc(po.poNumber) + '" required /></label>' +
        '<div style="display:flex;gap:6px;flex-wrap:wrap">' +
        '<button type="button" class="btn btn-sm" data-b-add-item="' + si + ':' + pi + '">+ Tambah SKU</button>' +
        (sj.pos.length > 1 ? '<button type="button" class="btn btn-sm btn-danger" data-b-del-po="' + si + ':' + pi + '">Hapus PO</button>' : '') +
        '</div></div>' +
        '<div class="table-wrap"><table><thead><tr>' +
        '<th style="min-width:180px">SKU / Barcode *</th>' +
        '<th style="min-width:210px">Nama Barang (Otomatis)</th>' +
        '<th style="width:120px">Qty *</th>' +
        '<th style="width:74px">Satuan</th>' +
        '<th style="width:60px" class="right">Aksi</th>' +
        '</tr></thead><tbody>';

      po.items.forEach((it, ii) => {
        const qn = Number(it.qty || 0);
        const resolved = masterByCode.get(normSku(it.sku)) || masterByCode.get(normBarcode(it.barcode || it.sku));
        const nameCell =
          it.sku && !resolved
            ? '<span style="color:var(--err);font-size:11.5px">SKU tidak ada di Master</span>'
            : resolved
              ? '<strong>' + esc(resolved.nama) + '</strong>' + (resolved.barcode ? '<div class="muted mono" style="font-size:11px">' + esc(resolved.barcode) + '</div>' : '')
              : '<span class="muted" style="font-size:12px">Pilih SKU/Barcode…</span>';

        html +=
          '<tr>' +
          '<td><input class="input mono" list="sj-products-bc" data-b-item-sku="' + si + ':' + pi + ':' + ii + '" placeholder="Ketik SKU / Barcode…" value="' + esc(it.sku || it.barcode || '') + '" /></td>' +
          '<td data-b-item-name="' + si + ':' + pi + ':' + ii + '">' + nameCell + '</td>' +
          '<td><input class="input num" type="number" min="1" step="1" data-b-item-qty="' + si + ':' + pi + ':' + ii + '" placeholder="0" value="' + (qn > 0 ? esc(String(qn)) : '') + '" /></td>' +
          '<td><span class="badge badge-neutral">PCS</span></td>' +
          '<td class="right">' +
          (po.items.length > 1 ? '<button type="button" class="btn btn-sm btn-danger" data-b-del-item="' + si + ':' + pi + ':' + ii + '" title="Hapus baris">×</button>' : '') +
          '</td></tr>';
      });
      html += '</tbody></table></div></div>';
    });
    html += '</div>';
  });
  html += '</div>';

  // SECTION C — AUTOMATIC VALIDATION SUMMARY (WITH INTELLIGENT REPEATED SJ CHECK)
  const repeatAlertsHtml = repeatCheck.repeatedSjMatches.length
    ? repeatCheck.repeatedSjMatches
        .slice(0, 4)
        .map(
          (m) =>
            '<div class="inline-alert ' +
            (m.classification === 'EXACT_DUPLICATE_CANDIDATE' ? 'warn' : 'info') +
            '" style="margin:8px 0 0;font-size:12px">' +
            esc(m.message) +
            '</div>'
        )
        .join('')
    : '';

  html +=
    '<div class="sj-form-section">' +
    '<div class="sj-form-section-title">C. Validasi Otomatis</div>' +
    '<div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">' +
    '<span class="badge ' + (missingPoCount === 0 ? 'badge-ok' : 'badge-warn') + '">' + (missingPoCount === 0 ? '✓ Referensi PO terisi' : '⚠ Lengkapi Nomor PO') + '</span>' +
    '<span class="badge ' + (invalidSkuCount === 0 ? 'badge-ok' : 'badge-err') + '">' + (invalidSkuCount === 0 ? '✓ Validasi Master SKU aman' : '✕ ' + invalidSkuCount + ' SKU belum terdaftar di Master') + '</span>' +
    '<span class="badge ' + (invalidQtyCount === 0 && qtyTotal > 0 ? 'badge-ok' : 'badge-warn') + '">' + (invalidQtyCount === 0 && qtyTotal > 0 ? '✓ Qty valid (' + fmtNum(qtyTotal) + ' PCS)' : '⚠ Lengkapi Qty > 0') + '</span>' +
    '<span class="badge ' + (!dupInsideDraft ? 'badge-ok' : 'badge-err') + '">' + (!dupInsideDraft ? '✓ Tidak ada duplikat dalam kedatangan ini' : '✕ Duplikat SJ / SKU dalam form ini') + '</span>' +
    (repeatCheck.hasExactDuplicateWarning
      ? '<span class="badge badge-warn">⚠ Nomor SJ + SKU identik ditemukan di kedatangan lain (perlu konfirmasi)</span>'
      : '') +
    (existingTxMatches > 0 ? '<span class="badge badge-info">ℹ Sudah ada Barang Masuk terkait referensi/plat ini</span>' : '') +
    '</div>' +
    repeatAlertsHtml +
    '</div>';

  // SECTION D — SUBMISSION
  html +=
    '<div class="va-builder-footer">' +
    '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">' +
    '<button type="button" class="btn btn-sm" id="va-b-add-sj">+ Tambah SJ (1 Mobil)</button>' +
    '<span class="muted" id="va-b-live-summary" style="font-size:12.5px">Ringkasan: <strong>' + fmtNum(state.sjs.length) + ' SJ</strong> · <strong>' + fmtNum(poCount) + ' PO</strong> · <strong>' + fmtNum(skuCount) + ' SKU</strong> · <strong>' + fmtNum(qtyTotal) + ' PCS</strong></span>' +
    '</div>' +
    '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
    '<button type="button" class="btn" id="va-b-reset">Reset</button>' +
    '<button type="button" class="btn btn-primary" id="va-b-save">' + (state.editingArrivalKey ? 'Simpan Perubahan' : 'Simpan Surat Jalan') + '</button>' +
    '</div></div>';

  // Keep optional Excel upload neatly tucked in a collapsible disclosure
  html +=
    '<details style="margin-top:14px;padding-top:10px;border-top:1px solid var(--border)"><summary class="btn btn-sm">Impor Surat Jalan dari Excel / CSV</summary>' +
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
          const qtyEl = (root as HTMLElement).querySelector<HTMLInputElement>('[data-b-item-qty="' + si + ':' + pi + ':' + ii + '"]');
          if (skuEl) {
            const raw = skuEl.value.trim();
            const prod = masterByCode.get(normSku(raw)) || masterByCode.get(normBarcode(raw));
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
    const poCnt = (root as HTMLElement).querySelectorAll('[data-b-po]').length;
    const sjCnt = (root as HTMLElement).querySelectorAll('[data-b-sj]').length;
    const sumEl = (root as HTMLElement).querySelector('#va-b-live-summary');
    if (sumEl) {
      sumEl.innerHTML =
        'Ringkasan: <strong>' + fmtNum(sjCnt) + ' SJ</strong> · <strong>' + fmtNum(poCnt) + ' PO</strong> · <strong>' + fmtNum(skuCnt) + ' SKU</strong> · <strong>' + fmtNum(qtyCnt) + ' PCS</strong>';
    }
  }

  (root as HTMLElement).querySelectorAll<HTMLInputElement>('[data-b-item-sku]').forEach((inp) => {
    const refreshItemName = () => {
      const key = inp.dataset.bItemSku || '';
      const raw = inp.value.trim();
      const prod = masterByCode.get(normSku(raw)) || masterByCode.get(normBarcode(raw));
      const cell = (root as HTMLElement).querySelector('[data-b-item-name="' + key + '"]');
      if (cell) {
        if (!raw) cell.innerHTML = '<span class="muted" style="font-size:12px">Pilih SKU/Barcode…</span>';
        else if (prod) cell.innerHTML = '<strong>' + esc(prod.nama) + '</strong>' + (prod.barcode ? '<div class="muted mono" style="font-size:11px">' + esc(prod.barcode) + '</div>' : '');
        else cell.innerHTML = '<span style="color:var(--err);font-size:11.5px">SKU tidak ada di Master</span>';
      }
    };
    inp.addEventListener('input', refreshItemName);
    inp.addEventListener('change', refreshItemName);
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
        confirmDialog(
          'Peringatan Pemeriksaan Duplikasi Surat Jalan',
          '<p>Ditemukan nomor SJ dan rincian PO/SKU/Qty yang sama dengan kedatangan sebelumnya:</p>' +
            '<ul style="margin:8px 0 10px 18px;font-size:13px">' + dupListHtml + '</ul>' +
            '<p>Sistem <strong>tidak menggabungkan</strong> data ini dengan kedatangan lama. Pastikan ini bukan input ganda. Tetap simpan sebagai kedatangan baru terpisah (<strong>' + esc(res.arrivalId) + '</strong>)?</p>',
          executeCommitArrival,
          false
        );
        return;
      }

      executeCommitArrival();
    };
  }

  // Excel upload inside Create form
  const headers = ['No. Dokumen', 'Tanggal Surat Jalan', 'Supplier', 'Plat Kendaraan', 'Nama Pengemudi', 'SKU', 'Qty', 'Nama Admin'];
  const file = (root as HTMLElement).querySelector('#sj-bulk-file') as HTMLInputElement | null;
  const saveBulkBtn = (root as HTMLElement).querySelector('#sj-bulk-save') as HTMLButtonElement | null;
  const resultEl = (root as HTMLElement).querySelector('#sj-bulk-result');
  const previewEl = (root as HTMLElement).querySelector('#sj-bulk-preview');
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

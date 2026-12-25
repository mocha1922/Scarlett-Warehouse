import {
  buildBulkKlopCatalog,
  evaluateBulkKlopSelection,
  type BulkKlopDocStatus,
  type BulkKlopDocumentRow,
  type BulkKlopEvaluation,
  type BulkKlopSkippedOrFailedItem,
  type BulkKlopSubmittedItem,
} from '../core/bulkKlop.ts';
import { pullSharedWarehouseState } from '../core/warehouseRegistry.ts';
import { appState, renderApp } from '../state/store.ts';
import { showToast } from '../ui/feedback.ts';
import { esc, fmtNum, todayISO } from '../utils/format.ts';

export interface BulkKlopApiResponse {
  ok: boolean;
  idempotentReplay?: boolean;
  warehouseId: string;
  revision: number;
  idempotencyKey: string;
  submittedAt: string;
  actor: string;
  succeeded: BulkKlopSubmittedItem[];
  skipped: BulkKlopSkippedOrFailedItem[];
  failed: BulkKlopSkippedOrFailedItem[];
  totalSubmittedQty: number;
  totalSubmittedReceipts: number;
  excludedBeforeSubmit?: number;
}

type BulkKlopStatusFilter =
  | 'unsubmitted'
  | 'legacy_pending'
  | 'COCOK'
  | 'SELISIH'
  | 'MENUNGGU'
  | 'BERMASALAH'
  | 'DONE'
  | 'all';

const selectedBulkKeys = new Set<string>();
const expandedBulkSkuKeys = new Set<string>();

let bkStatusFilter: BulkKlopStatusFilter = 'unsubmitted';
let bkSjFilter = '';
let bkPoFilter = '';
let bkQueryFilter = '';
let bkDateFrom = '';
let bkDateTo = '';
let bkSortOrder: 'oldest' | 'newest' = 'oldest';
let bkPage = 1;
let bkPageSize = 25;
let lastBulkResult: BulkKlopApiResponse | null = null;

function formatDateIdBk(iso: string): string {
  return String(iso || '').replace(/^(\d{4})-(\d{2})-(\d{2})$/, '$3/$2/$1') || '—';
}

function statusBadgeHtml(status: BulkKlopDocStatus): string {
  switch (status) {
    case 'COCOK':
      return '<span class="badge badge-ok">Cocok · Siap Klop</span>';
    case 'SELISIH':
      return '<span class="badge badge-warn">Selisih</span>';
    case 'MENUNGGU':
      return '<span class="badge badge-muted">Menunggu Barang Masuk</span>';
    case 'BERMASALAH':
      return '<span class="badge badge-err">Bermasalah</span>';
    case 'DONE':
      return '<span class="badge badge-ok">✓ Done</span>';
  }
}

function makeIdempotencyKey(): string {
  return 'bk_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 9);
}

async function submitBulkKlopWithRetry(payload: {
  warehouseId: string;
  documents: string[];
  actorName: string;
  idempotencyKey: string;
}): Promise<BulkKlopApiResponse> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (appState.appAuthToken) headers['X-App-Auth'] = appState.appAuthToken;
  if (appState.pinSessionToken) headers['X-Pin-Token'] = appState.pinSessionToken;

  let lastErr: Error | null = null;
  const delays = [0, 700, 1500];

  for (let attempt = 0; attempt < delays.length; attempt++) {
    if (delays[attempt] > 0) {
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
    try {
      const res = await fetch('/api/surat-jalan/bulk-klop', {
        method: 'POST',
        credentials: 'include',
        cache: 'no-store',
        headers,
        body: JSON.stringify(payload),
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok && json && json.ok) {
        return json as BulkKlopApiResponse;
      }
      const msg = String(json?.error || `HTTP ${res.status} saat proses Bulk Klop.`);
      // Retry only on transient gateway/conflict statuses; never retry 400/401/403/422
      if (res.status === 409 || res.status === 502 || res.status === 503 || res.status === 504) {
        lastErr = new Error(msg);
        continue;
      }
      throw new Error(msg);
    } catch (err) {
      lastErr = err instanceof Error ? err : new Error(String(err));
      const isNetwork = lastErr.name === 'TypeError' || /network|fetch/i.test(lastErr.message);
      if (!isNetwork && attempt === 0 && !/409|502|503|504/.test(lastErr.message)) {
        throw lastErr;
      }
    }
  }
  throw lastErr || new Error('Gagal menghubungi server untuk proses Bulk Klop.');
}

export function getBulkKlopPendingCount(d: any): number {
  const catalog = buildBulkKlopCatalog(d.inboundRegister, d.masuk, todayISO());
  return catalog.filter((doc) => doc.status !== 'DONE').length;
}

export function renderBulkKlopPanel(container: HTMLElement, d: any, warehouse: string): void {
  const catalog = buildBulkKlopCatalog(d.inboundRegister, d.masuk, todayISO());
  const validKeys = new Set(catalog.map((c) => c.docKey));
  for (const k of [...selectedBulkKeys]) {
    if (!validKeys.has(k)) selectedBulkKeys.delete(k);
  }

  // Overall KPI metrics
  const totalUnsubmitted = catalog.filter((c) => c.status !== 'DONE').length;
  const totalLegacyPending = catalog.filter((c) => c.isLegacyPending).length;
  const totalCocok = catalog.filter((c) => c.status === 'COCOK').length;
  const totalSelisih = catalog.filter((c) => c.status === 'SELISIH').length;
  const totalWaitingProblem = catalog.filter(
    (c) => c.status === 'MENUNGGU' || c.status === 'BERMASALAH'
  ).length;

  const qSj = bkSjFilter.trim().toUpperCase();
  const qPo = bkPoFilter.trim().toUpperCase();
  const qGeneral = bkQueryFilter.trim().toUpperCase();

  const filtered = catalog
    .filter((doc) => {
      if (bkStatusFilter === 'unsubmitted' && doc.status === 'DONE') return false;
      if (bkStatusFilter === 'legacy_pending' && !doc.isLegacyPending) return false;
      if (
        bkStatusFilter !== 'all' &&
        bkStatusFilter !== 'unsubmitted' &&
        bkStatusFilter !== 'legacy_pending' &&
        doc.status !== bkStatusFilter
      ) {
        return false;
      }
      if (bkDateFrom && doc.tgl && doc.tgl < bkDateFrom) return false;
      if (bkDateTo && doc.tgl && doc.tgl > bkDateTo) return false;
      if (qSj && !doc.sjNumber.toUpperCase().includes(qSj)) return false;
      if (qPo && !doc.poNumbers.some((po) => po.toUpperCase().includes(qPo))) return false;
      if (qGeneral) {
        const hay = [
          doc.sjNumber,
          doc.poNumbers.join(' '),
          doc.vehiclePlate,
          doc.driverName,
          doc.supplier,
          ...doc.lines.flatMap((ln) => [ln.sku, ln.barcode, ln.nama]),
        ]
          .join(' ')
          .toUpperCase();
        if (!hay.includes(qGeneral)) return false;
      }
      return true;
    })
    .sort((a, b) => {
      const cmp = String(a.tgl || '').localeCompare(String(b.tgl || ''));
      if (cmp !== 0) return bkSortOrder === 'oldest' ? cmp : -cmp;
      return a.sjNumber.localeCompare(b.sjNumber);
    });

  const totalPages = Math.max(1, Math.ceil(filtered.length / bkPageSize));
  if (bkPage > totalPages) bkPage = totalPages;
  if (bkPage < 1) bkPage = 1;
  const startIdx = (bkPage - 1) * bkPageSize;
  const pageRows = filtered.slice(startIdx, startIdx + bkPageSize);

  const filteredUnsubmitted = filtered.filter((c) => c.status !== 'DONE');
  const filteredCocok = filtered.filter((c) => c.status === 'COCOK');
  const filteredLegacy = filtered.filter((c) => c.isLegacyPending);

  let html = '';

  // KPI Strip
  html +=
    '<div class="va-kpi-grid">' +
    '<div class="va-kpi is-info" style="cursor:pointer" data-bk-kpi="unsubmitted">' +
    '<div class="va-kpi-label">Belum Submit</div>' +
    '<div class="va-kpi-value num">' + fmtNum(totalUnsubmitted) + '</div>' +
    '<div class="va-kpi-sub">' + fmtNum(totalLegacyPending) + ' SJ lama (&lt; hari ini)</div></div>' +
    '<div class="va-kpi is-ok" style="cursor:pointer" data-bk-kpi="COCOK">' +
    '<div class="va-kpi-label">Cocok · Siap Klop</div>' +
    '<div class="va-kpi-value num">' + fmtNum(totalCocok) + '</div>' +
    '<div class="va-kpi-sub">Valid &amp; siap submit massal</div></div>' +
    '<div class="va-kpi is-warn" style="cursor:pointer" data-bk-kpi="SELISIH">' +
    '<div class="va-kpi-label">Memiliki Selisih</div>' +
    '<div class="va-kpi-value num">' + fmtNum(totalSelisih) + '</div>' +
    '<div class="va-kpi-sub">Qty dokumen ≠ Qty aktual</div></div>' +
    '<div class="va-kpi" style="cursor:pointer" data-bk-kpi="MENUNGGU">' +
    '<div class="va-kpi-label">Menunggu / Bermasalah</div>' +
    '<div class="va-kpi-value num">' + fmtNum(totalWaitingProblem) + '</div>' +
    '<div class="va-kpi-sub">Belum terima / perlu cek</div></div>' +
    '</div>';

  // Last Bulk Submit Result Banner (separated Succeeded / Skipped / Failed)
  if (lastBulkResult) {
    const r = lastBulkResult;
    html +=
      '<div class="card" style="margin-bottom:14px;border-color:' +
      (r.failed.length > 0 ? 'var(--warn-border)' : 'var(--ok-border)') +
      '">' +
      '<div class="card-header">' +
      '<div><h3 class="card-title" style="margin:0">Hasil Bulk Klop Submit Massal' +
      (r.idempotentReplay ? ' (Replay Aman)' : '') +
      '</h3>' +
      '<p class="muted" style="margin:2px 0 0;font-size:12px">Admin: <strong>' +
      esc(r.actor) +
      '</strong> · Waktu: <span class="mono">' +
      esc(r.submittedAt) +
      ' WIB</span> · Revisi #' +
      fmtNum(r.revision) +
      '</p></div>' +
      '<button type="button" class="btn btn-sm" id="bk-dismiss-result">Tutup Laporan</button>' +
      '</div>' +
      '<div class="va-bk-result-grid">' +
      '<div class="va-bk-stat is-ok"><div class="va-bk-stat-label">Berhasil Disubmit</div><div class="va-bk-stat-val num">' +
      fmtNum(r.succeeded.length) +
      ' SJ (' +
      fmtNum(r.totalSubmittedQty) +
      ' PCS)</div></div>' +
      '<div class="va-bk-stat"><div class="va-bk-stat-label">Dilewati (Sudah Done)</div><div class="va-bk-stat-val num">' +
      fmtNum(r.skipped.length) +
      ' SJ</div></div>' +
      '<div class="va-bk-stat is-warn"><div class="va-bk-stat-label">Gagal / Belum Cocok</div><div class="va-bk-stat-val num">' +
      fmtNum(r.failed.length) +
      ' SJ</div></div>' +
      (r.excludedBeforeSubmit
        ? '<div class="va-bk-stat"><div class="va-bk-stat-label">Dikecualikan (Selisih/Bermasalah)</div><div class="va-bk-stat-val num">' +
          fmtNum(r.excludedBeforeSubmit) +
          ' SJ</div></div>'
        : '') +
      '</div>';

    if (r.succeeded.length > 0) {
      html +=
        '<details open style="margin-top:10px"><summary style="cursor:pointer;font-weight:700;font-size:12.5px;color:var(--ok-text)">✓ Berhasil Disubmit (' +
        fmtNum(r.succeeded.length) +
        ' dokumen)</summary>' +
        '<div class="table-wrap" style="margin-top:6px"><table><thead><tr><th>No. SJ</th><th>No. PO</th><th>Tanggal</th><th class="right">Baris Masuk</th><th class="right">Total Qty</th></tr></thead><tbody>' +
        r.succeeded
          .map(
            (item) =>
              '<tr><td class="mono"><strong>' +
              esc(item.sjNumber) +
              '</strong></td><td class="mono">' +
              esc(item.poNumbers.join(', ') || '—') +
              '</td><td>' +
              esc(formatDateIdBk(item.tgl)) +
              '</td><td class="right num">' +
              fmtNum(item.receiptCount) +
              '</td><td class="right num"><strong>' +
              fmtNum(item.totalQty) +
              '</strong></td></tr>'
          )
          .join('') +
        '</tbody></table></div></details>';
    }

    if (r.failed.length > 0) {
      html +=
        '<details open style="margin-top:10px"><summary style="cursor:pointer;font-weight:700;font-size:12.5px;color:var(--err-text)">⚠ Gagal / Tidak Memenuhi Validasi (' +
        fmtNum(r.failed.length) +
        ' dokumen)</summary>' +
        '<div class="table-wrap" style="margin-top:6px"><table><thead><tr><th>No. SJ</th><th>No. PO</th><th>Tanggal</th><th>Alasan</th></tr></thead><tbody>' +
        r.failed
          .map(
            (item) =>
              '<tr><td class="mono"><strong>' +
              esc(item.sjNumber) +
              '</strong></td><td class="mono">' +
              esc(item.poNumbers.join(', ') || '—') +
              '</td><td>' +
              esc(formatDateIdBk(item.tgl)) +
              '</td><td>' +
              esc(item.reason) +
              '</td></tr>'
          )
          .join('') +
        '</tbody></table></div></details>';
    }

    if (r.skipped.length > 0) {
      html +=
        '<details style="margin-top:10px"><summary style="cursor:pointer;font-weight:700;font-size:12.5px;color:var(--text-muted)">Dilewati / Sudah Done (' +
        fmtNum(r.skipped.length) +
        ' dokumen)</summary>' +
        '<div class="table-wrap" style="margin-top:6px"><table><thead><tr><th>No. SJ</th><th>Tanggal</th><th>Keterangan</th></tr></thead><tbody>' +
        r.skipped
          .map(
            (item) =>
              '<tr><td class="mono">' +
              esc(item.sjNumber) +
              '</td><td>' +
              esc(formatDateIdBk(item.tgl)) +
              '</td><td>' +
              esc(item.reason) +
              '</td></tr>'
          )
          .join('') +
        '</tbody></table></div></details>';
    }

    html += '</div>';
  }

  // Main Filter & Table Card
  html += '<div class="card">';
  html +=
    '<div class="card-header">' +
    '<div><h2 class="card-title">Bulk Klop Surat Jalan</h2>' +
    '<p class="muted" style="margin:2px 0 0;font-size:12.5px">Filter dokumen lama yang belum submit, pilih banyak Surat Jalan sekaligus dengan checklist, lalu klik <strong>Bulk Klop / Proses Massal</strong> untuk meninjau hasil pencocokan sebelum submit.</p></div>' +
    '<button type="button" class="btn btn-primary" id="bk-open-preview-btn"' +
    (selectedBulkKeys.size === 0 ? ' disabled' : '') +
    '>Bulk Klop / Proses Massal (' +
    fmtNum(selectedBulkKeys.size) +
    ')</button>' +
    '</div>';

  // Filter Grid
  html +=
    '<div class="form-grid" style="margin-bottom:12px">' +
    '<label class="field">Status Dokumen<select id="bk-f-status" class="input">' +
    '<option value="unsubmitted"' + (bkStatusFilter === 'unsubmitted' ? ' selected' : '') + '>Belum Submit (Semua) (' + fmtNum(totalUnsubmitted) + ')</option>' +
    '<option value="legacy_pending"' + (bkStatusFilter === 'legacy_pending' ? ' selected' : '') + '>SJ Lama Belum Submit (&lt; Hari Ini) (' + fmtNum(totalLegacyPending) + ')</option>' +
    '<option value="COCOK"' + (bkStatusFilter === 'COCOK' ? ' selected' : '') + '>Cocok · Siap Klop (' + fmtNum(totalCocok) + ')</option>' +
    '<option value="SELISIH"' + (bkStatusFilter === 'SELISIH' ? ' selected' : '') + '>Memiliki Selisih (' + fmtNum(totalSelisih) + ')</option>' +
    '<option value="MENUNGGU"' + (bkStatusFilter === 'MENUNGGU' ? ' selected' : '') + '>Menunggu Barang Masuk</option>' +
    '<option value="BERMASALAH"' + (bkStatusFilter === 'BERMASALAH' ? ' selected' : '') + '>Bermasalah</option>' +
    '<option value="DONE"' + (bkStatusFilter === 'DONE' ? ' selected' : '') + '>Sudah Done</option>' +
    '<option value="all"' + (bkStatusFilter === 'all' ? ' selected' : '') + '>Semua Status (' + fmtNum(catalog.length) + ')</option>' +
    '</select></label>' +
    '<label class="field">Filter Nomor SJ<input id="bk-f-sj" type="search" class="input mono" placeholder="Cari No. SJ…" value="' + esc(bkSjFilter) + '" /></label>' +
    '<label class="field">Filter Nomor PO<input id="bk-f-po" type="search" class="input mono" placeholder="Cari No. PO…" value="' + esc(bkPoFilter) + '" /></label>' +
    '<label class="field">Cari SKU / Nama Barang / Plat<input id="bk-f-q" type="search" class="input" placeholder="SKU, nama barang, plat…" value="' + esc(bkQueryFilter) + '" /></label>' +
    '<label class="field">Dari Tanggal Dokumen<input id="bk-f-from" type="date" class="input" value="' + esc(bkDateFrom) + '" /></label>' +
    '<label class="field">Sampai Tanggal Dokumen<input id="bk-f-to" type="date" class="input" value="' + esc(bkDateTo) + '" /></label>' +
    '<label class="field">Urutan Tanggal<select id="bk-f-sort" class="input">' +
    '<option value="oldest"' + (bkSortOrder === 'oldest' ? ' selected' : '') + '>Terlama Dulu (Prioritas SJ Lama)</option>' +
    '<option value="newest"' + (bkSortOrder === 'newest' ? ' selected' : '') + '>Terbaru Dulu</option>' +
    '</select></label>' +
    '<label class="field">Tampil per Halaman<select id="bk-f-pagesize" class="input">' +
    '<option value="25"' + (bkPageSize === 25 ? ' selected' : '') + '>25 dokumen</option>' +
    '<option value="50"' + (bkPageSize === 50 ? ' selected' : '') + '>50 dokumen</option>' +
    '<option value="100"' + (bkPageSize === 100 ? ' selected' : '') + '>100 dokumen</option>' +
    '</select></label>' +
    '</div>';

  // Quick Selection Toolbar
  html +=
    '<div class="toolbar" style="justify-content:space-between;align-items:center;margin-bottom:10px">' +
    '<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">' +
    '<button type="button" class="btn btn-sm" id="bk-sel-unsubmitted"' + (filteredUnsubmitted.length === 0 ? ' disabled' : '') + '>Pilih Semua Belum Submit (' + fmtNum(filteredUnsubmitted.length) + ')</button>' +
    '<button type="button" class="btn btn-sm" id="bk-sel-cocok"' + (filteredCocok.length === 0 ? ' disabled' : '') + '>Pilih Semua Cocok (' + fmtNum(filteredCocok.length) + ')</button>' +
    '<button type="button" class="btn btn-sm" id="bk-sel-legacy"' + (filteredLegacy.length === 0 ? ' disabled' : '') + '>Pilih SJ Lama (' + fmtNum(filteredLegacy.length) + ')</button>' +
    '<button type="button" class="btn btn-sm" id="bk-sel-clear"' + (selectedBulkKeys.size === 0 ? ' disabled' : '') + '>Bersihkan Pilihan</button>' +
    '<button type="button" class="btn btn-sm" id="bk-reset-filters">Reset Filter</button>' +
    '</div>' +
    '<span class="muted" style="font-size:12px">Menampilkan <strong>' +
    fmtNum(pageRows.length) +
    '</strong> dari <strong>' +
    fmtNum(filtered.length) +
    '</strong> dokumen · Dipilih: <strong>' +
    fmtNum(selectedBulkKeys.size) +
    '</strong></span>' +
    '</div>';

  // Table
  const pageSelectableKeys = pageRows.map((r) => r.docKey);
  const allPageChecked =
    pageSelectableKeys.length > 0 && pageSelectableKeys.every((k) => selectedBulkKeys.has(k));

  html +=
    '<div class="table-wrap"><table><thead><tr>' +
    '<th style="width:40px;text-align:center"><input type="checkbox" id="bk-check-page"' +
    (allPageChecked ? ' checked' : '') +
    (pageSelectableKeys.length === 0 ? ' disabled' : '') +
    ' aria-label="Pilih semua Surat Jalan di halaman ini" /></th>' +
    '<th>Nomor Surat Jalan</th>' +
    '<th>Nomor PO</th>' +
    '<th style="min-width:240px">SKU &amp; Nama Barang</th>' +
    '<th class="right">Qty SJ</th>' +
    '<th class="right">Qty Aktual</th>' +
    '<th class="right">Selisih</th>' +
    '<th>Status</th>' +
    '<th>Tanggal Dokumen</th>' +
    '</tr></thead><tbody>';

  if (pageRows.length === 0) {
    html +=
      '<tr><td colspan="9" class="muted" style="text-align:center;padding:26px">Tidak ada dokumen Surat Jalan yang sesuai filter.</td></tr>';
  } else {
    for (const doc of pageRows) {
      const isChecked = selectedBulkKeys.has(doc.docKey);
      const isExpanded = expandedBulkSkuKeys.has(doc.docKey);
      const varCls =
        doc.variance === 0 && doc.hasActual
          ? 'va-diff-ok'
          : doc.variance < 0
            ? 'va-diff-neg'
            : doc.variance > 0
              ? 'va-diff-pos'
              : 'muted';
      const previewLines = isExpanded ? doc.lines : doc.lines.slice(0, 2);
      const extraSkuCount = doc.lines.length - previewLines.length;

      html +=
        '<tr' + (isChecked ? ' class="va-row-active"' : '') + '>' +
        '<td style="text-align:center"><input type="checkbox" data-bk-check="' +
        esc(doc.docKey) +
        '"' +
        (isChecked ? ' checked' : '') +
        ' aria-label="Pilih ' + esc(doc.sjNumber) + '" /></td>' +
        '<td>' +
        '<div style="display:flex;flex-wrap:wrap;gap:5px;align-items:center">' +
        '<strong class="mono">' + esc(doc.sjNumber) + '</strong>' +
        (doc.isLegacyPending ? '<span class="badge badge-warn" style="font-size:10.5px">SJ Lama</span>' : '') +
        '</div>' +
        (doc.vehiclePlate
          ? '<div class="muted mono" style="font-size:11px;margin-top:2px">' + esc(doc.vehiclePlate) + (doc.supplier ? ' · ' + esc(doc.supplier) : '') + '</div>'
          : (doc.supplier ? '<div class="muted" style="font-size:11px;margin-top:2px">' + esc(doc.supplier) + '</div>' : '')) +
        '</td>' +
        '<td class="mono" style="font-size:12px">' +
        (doc.poNumbers.length
          ? doc.poNumbers.map((po) => '<span class="va-pill is-po" style="margin:1px 2px">' + esc(po) + '</span>').join('')
          : '<span class="muted">—</span>') +
        '</td>' +
        '<td>' +
        previewLines
          .map(
            (ln) =>
              '<div style="font-size:12px;margin-bottom:2px">' +
              '<span class="mono" style="font-weight:700">' + esc(ln.sku) + '</span> · ' +
              esc(ln.nama) +
              ' <span class="muted">(' + fmtNum(ln.expectedQty) + '/' + fmtNum(ln.actualQty) + ')</span>' +
              '</div>'
          )
          .join('') +
        (doc.lines.length > 2
          ? '<button type="button" class="btn btn-sm" style="margin-top:3px;padding:2px 8px;font-size:11px" data-bk-expand-skus="' +
            esc(doc.docKey) +
            '">' +
            (isExpanded ? 'Sembunyikan SKU' : '+ Lihat ' + fmtNum(extraSkuCount) + ' SKU lainnya') +
            '</button>'
          : '') +
        '</td>' +
        '<td class="right num"><strong>' + fmtNum(doc.expectedQty) + '</strong></td>' +
        '<td class="right num">' + (doc.hasActual ? '<strong>' + fmtNum(doc.actualQty) + '</strong>' : '<span class="muted">—</span>') + '</td>' +
        '<td class="right num"><span class="' + varCls + '">' + (doc.hasActual ? ((doc.variance > 0 ? '+' : '') + fmtNum(doc.variance)) : '—') + '</span></td>' +
        '<td>' + statusBadgeHtml(doc.status) +
        (doc.problems.length && doc.status !== 'COCOK' && doc.status !== 'DONE'
          ? '<div class="muted" style="font-size:11px;margin-top:2px;max-width:220px">' + esc(doc.problems[0]) + '</div>'
          : '') +
        '</td>' +
        '<td class="mono" style="font-size:12px">' + esc(formatDateIdBk(doc.tgl)) +
        (doc.receiptDates.length
          ? '<div class="muted" style="font-size:11px">Masuk: ' + esc(doc.receiptDates.map(formatDateIdBk).join(', ')) + '</div>'
          : '') +
        '</td>' +
        '</tr>';
    }
  }
  html += '</tbody></table></div>';

  // Pagination Bar
  if (filtered.length > 0) {
    html +=
      '<div class="toolbar" style="justify-content:space-between;align-items:center;margin-top:12px">' +
      '<span class="muted" style="font-size:12px">Halaman <strong>' +
      fmtNum(bkPage) +
      '</strong> dari <strong>' +
      fmtNum(totalPages) +
      '</strong> (' +
      fmtNum(filtered.length) +
      ' dokumen)</span>' +
      '<div style="display:flex;gap:6px">' +
      '<button type="button" class="btn btn-sm" id="bk-prev-page"' + (bkPage <= 1 ? ' disabled' : '') + '>← Sebelumnya</button>' +
      '<button type="button" class="btn btn-sm" id="bk-next-page"' + (bkPage >= totalPages ? ' disabled' : '') + '>Berikutnya →</button>' +
      '</div>' +
      '</div>';
  }

  html += '</div>';
  container.innerHTML = html;

  // Bind KPI shortcuts
  container.querySelectorAll<HTMLElement>('[data-bk-kpi]').forEach((el) => {
    el.onclick = () => {
      bkStatusFilter = (el.dataset.bkKpi || 'unsubmitted') as BulkKlopStatusFilter;
      bkPage = 1;
      renderApp();
    };
  });

  // Dismiss last result banner
  const dismissResBtn = container.querySelector<HTMLButtonElement>('#bk-dismiss-result');
  if (dismissResBtn) {
    dismissResBtn.onclick = () => {
      lastBulkResult = null;
      renderApp();
    };
  }

  // Bind Filters
  const statusEl = container.querySelector<HTMLSelectElement>('#bk-f-status');
  if (statusEl) {
    statusEl.onchange = () => {
      bkStatusFilter = statusEl.value as BulkKlopStatusFilter;
      bkPage = 1;
      renderApp();
    };
  }

  const bindTextFilter = (id: string, setter: (v: string) => void) => {
    const el = container.querySelector<HTMLInputElement>(id);
    if (!el) return;
    el.addEventListener('input', () => {
      const pos = el.selectionStart || el.value.length;
      setter(el.value);
      bkPage = 1;
      renderApp();
      const next = document.querySelector<HTMLInputElement>(id);
      if (next) {
        next.focus();
        next.setSelectionRange(pos, pos);
      }
    });
  };
  bindTextFilter('#bk-f-sj', (v) => { bkSjFilter = v; });
  bindTextFilter('#bk-f-po', (v) => { bkPoFilter = v; });
  bindTextFilter('#bk-f-q', (v) => { bkQueryFilter = v; });

  const fromEl = container.querySelector<HTMLInputElement>('#bk-f-from');
  if (fromEl) {
    fromEl.onchange = () => { bkDateFrom = fromEl.value; bkPage = 1; renderApp(); };
  }
  const toEl = container.querySelector<HTMLInputElement>('#bk-f-to');
  if (toEl) {
    toEl.onchange = () => { bkDateTo = toEl.value; bkPage = 1; renderApp(); };
  }
  const sortEl = container.querySelector<HTMLSelectElement>('#bk-f-sort');
  if (sortEl) {
    sortEl.onchange = () => { bkSortOrder = sortEl.value === 'newest' ? 'newest' : 'oldest'; bkPage = 1; renderApp(); };
  }
  const pageSizeEl = container.querySelector<HTMLSelectElement>('#bk-f-pagesize');
  if (pageSizeEl) {
    pageSizeEl.onchange = () => { bkPageSize = Number(pageSizeEl.value) || 25; bkPage = 1; renderApp(); };
  }

  // Quick Select Buttons
  const selUnsubBtn = container.querySelector<HTMLButtonElement>('#bk-sel-unsubmitted');
  if (selUnsubBtn) {
    selUnsubBtn.onclick = () => {
      filteredUnsubmitted.forEach((doc) => selectedBulkKeys.add(doc.docKey));
      renderApp();
    };
  }
  const selCocokBtn = container.querySelector<HTMLButtonElement>('#bk-sel-cocok');
  if (selCocokBtn) {
    selCocokBtn.onclick = () => {
      filteredCocok.forEach((doc) => selectedBulkKeys.add(doc.docKey));
      renderApp();
    };
  }
  const selLegacyBtn = container.querySelector<HTMLButtonElement>('#bk-sel-legacy');
  if (selLegacyBtn) {
    selLegacyBtn.onclick = () => {
      filteredLegacy.forEach((doc) => selectedBulkKeys.add(doc.docKey));
      renderApp();
    };
  }
  const selClearBtn = container.querySelector<HTMLButtonElement>('#bk-sel-clear');
  if (selClearBtn) {
    selClearBtn.onclick = () => {
      selectedBulkKeys.clear();
      renderApp();
    };
  }
  const resetFiltBtn = container.querySelector<HTMLButtonElement>('#bk-reset-filters');
  if (resetFiltBtn) {
    resetFiltBtn.onclick = () => {
      bkStatusFilter = 'unsubmitted';
      bkSjFilter = '';
      bkPoFilter = '';
      bkQueryFilter = '';
      bkDateFrom = '';
      bkDateTo = '';
      bkSortOrder = 'oldest';
      bkPage = 1;
      renderApp();
    };
  }

  // Row & Page Checkboxes
  const checkPageEl = container.querySelector<HTMLInputElement>('#bk-check-page');
  if (checkPageEl) {
    checkPageEl.onchange = () => {
      if (checkPageEl.checked) {
        pageSelectableKeys.forEach((k) => selectedBulkKeys.add(k));
      } else {
        pageSelectableKeys.forEach((k) => selectedBulkKeys.delete(k));
      }
      renderApp();
    };
  }
  container.querySelectorAll<HTMLInputElement>('[data-bk-check]').forEach((chk) => {
    chk.onchange = () => {
      const k = chk.dataset.bkCheck || '';
      if (!k) return;
      if (chk.checked) selectedBulkKeys.add(k);
      else selectedBulkKeys.delete(k);
      renderApp();
    };
  });

  // Expand SKU list inside a table row
  container.querySelectorAll<HTMLButtonElement>('[data-bk-expand-skus]').forEach((btn) => {
    btn.onclick = () => {
      const k = btn.dataset.bkExpandSkus || '';
      if (!k) return;
      if (expandedBulkSkuKeys.has(k)) expandedBulkSkuKeys.delete(k);
      else expandedBulkSkuKeys.add(k);
      renderApp();
    };
  });

  // Pagination
  const prevBtn = container.querySelector<HTMLButtonElement>('#bk-prev-page');
  if (prevBtn) {
    prevBtn.onclick = () => { if (bkPage > 1) { bkPage--; renderApp(); } };
  }
  const nextBtn = container.querySelector<HTMLButtonElement>('#bk-next-page');
  if (nextBtn) {
    nextBtn.onclick = () => { if (bkPage < totalPages) { bkPage++; renderApp(); } };
  }

  // Open Bulk Klop Preview & Validation Dialog
  const previewBtn = container.querySelector<HTMLButtonElement>('#bk-open-preview-btn');
  if (previewBtn) {
    previewBtn.onclick = () => {
      if (selectedBulkKeys.size === 0) {
        showToast('Pilih minimal 1 Surat Jalan terlebih dahulu.', 'warn');
        return;
      }
      const evaluation = evaluateBulkKlopSelection(catalog, [...selectedBulkKeys]);
      openBulkKlopPreviewDialog(container, evaluation, warehouse);
    };
  }
}

function openBulkKlopPreviewDialog(
  host: HTMLElement,
  ev: BulkKlopEvaluation,
  warehouse: string
): void {
  const signedInUser = window.__sgpCloud?.getUser?.();
  const defaultActor =
    String((signedInUser && signedInUser.displayName) || appState.masukAdminName || appState.W.user || '').trim() ||
    'Admin Gudang';

  const dialog = document.createElement('dialog');
  dialog.className = 'card va-bk-dialog';

  let activePreviewTab: 'docs' | 'pos' | 'skus' | 'issues' = 'docs';
  let currentIdemKey = makeIdempotencyKey();
  let submitting = false;

  const nonMatchedDocs: BulkKlopDocumentRow[] = [...ev.mismatchDocs, ...ev.problemDocs];

  function paintDialog() {
    const varCls =
      ev.totalVariance === 0 ? 'va-diff-ok' : ev.totalVariance < 0 ? 'va-diff-neg' : 'va-diff-pos';

    let bodyHtml =
      '<div class="card-header" style="margin-bottom:12px">' +
      '<div><h2 class="card-title" style="margin:0">Validasi &amp; Hasil Pencocokan Bulk Klop Surat Jalan</h2>' +
      '<p class="muted" style="margin:2px 0 0;font-size:12px">Periksa hasil pencocokan SJ, PO, dan SKU di bawah sebelum Submit Massal. Sistem tidak pernah mengubah Qty secara otomatis dan tidak menandai dokumen selisih/bermasalah sebagai valid.</p></div>' +
      '<button type="button" class="btn btn-sm" data-bk-close' + (submitting ? ' disabled' : '') + '>✕</button>' +
      '</div>';

    // 9 Summary Validation Metrics (Section 4)
    bodyHtml +=
      '<div class="va-bk-summary-grid">' +
      '<div class="va-bk-stat"><div class="va-bk-stat-label">Total SJ Dipilih</div><div class="va-bk-stat-val num">' + fmtNum(ev.selectedCount) + '</div></div>' +
      '<div class="va-bk-stat"><div class="va-bk-stat-label">Nomor PO Unik</div><div class="va-bk-stat-val num">' + fmtNum(ev.uniquePoCount) + '</div></div>' +
      '<div class="va-bk-stat"><div class="va-bk-stat-label">SKU Unik</div><div class="va-bk-stat-val num">' + fmtNum(ev.uniqueSkuCount) + '</div></div>' +
      '<div class="va-bk-stat"><div class="va-bk-stat-label">Total Qty Dokumen</div><div class="va-bk-stat-val num">' + fmtNum(ev.totalExpectedQty) + '</div></div>' +
      '<div class="va-bk-stat"><div class="va-bk-stat-label">Total Qty Aktual</div><div class="va-bk-stat-val num">' + fmtNum(ev.totalActualQty) + '</div></div>' +
      '<div class="va-bk-stat"><div class="va-bk-stat-label">Total Selisih</div><div class="va-bk-stat-val num ' + varCls + '">' + (ev.totalVariance > 0 ? '+' : '') + fmtNum(ev.totalVariance) + '</div></div>' +
      '<div class="va-bk-stat is-ok"><div class="va-bk-stat-label">Dokumen Cocok</div><div class="va-bk-stat-val num">' + fmtNum(ev.matchedCount) + '</div></div>' +
      '<div class="va-bk-stat is-warn"><div class="va-bk-stat-label">Dokumen Selisih</div><div class="va-bk-stat-val num">' + fmtNum(ev.mismatchCount) + '</div></div>' +
      '<div class="va-bk-stat is-err"><div class="va-bk-stat-label">Dokumen Bermasalah</div><div class="va-bk-stat-val num">' + fmtNum(ev.problemCount) + '</div></div>' +
      '</div>';

    // Sub-tabs inside preview
    bodyHtml +=
      '<div class="va-tabs" style="margin:12px 0">' +
      '<button type="button" class="btn btn-sm' + (activePreviewTab === 'docs' ? ' btn-primary' : '') + '" data-bk-ptab="docs">Per Dokumen SJ (' + fmtNum(ev.selectedCount) + ')</button>' +
      '<button type="button" class="btn btn-sm' + (activePreviewTab === 'pos' ? ' btn-primary' : '') + '" data-bk-ptab="pos">Total Per PO (' + fmtNum(ev.poTotals.length) + ')</button>' +
      '<button type="button" class="btn btn-sm' + (activePreviewTab === 'skus' ? ' btn-primary' : '') + '" data-bk-ptab="skus">Total Per SKU (' + fmtNum(ev.skuTotals.length) + ')</button>' +
      '<button type="button" class="btn btn-sm' + (activePreviewTab === 'issues' ? ' btn-primary' : '') + '" data-bk-ptab="issues">Selisih &amp; Bermasalah (' + fmtNum(nonMatchedDocs.length) + ')</button>' +
      '</div>';

    // Tab content
    bodyHtml += '<div class="table-wrap" style="max-height:320px;overflow:auto;border:1px solid var(--border);border-radius:var(--radius-sm)">';
    if (activePreviewTab === 'docs') {
      bodyHtml +=
        '<table><thead><tr><th>No. SJ</th><th>No. PO</th><th>Tanggal</th><th class="right">Qty SJ</th><th class="right">Qty Aktual</th><th class="right">Selisih</th><th>Status</th><th>Catatan Validasi</th></tr></thead><tbody>' +
        ev.documents
          .map((doc) => {
            const dCls = doc.variance === 0 && doc.hasActual ? 'va-diff-ok' : doc.variance < 0 ? 'va-diff-neg' : doc.variance > 0 ? 'va-diff-pos' : 'muted';
            return (
              '<tr><td class="mono"><strong>' + esc(doc.sjNumber) + '</strong></td>' +
              '<td class="mono">' + esc(doc.poNumbers.join(', ') || '—') + '</td>' +
              '<td class="mono">' + esc(formatDateIdBk(doc.tgl)) + '</td>' +
              '<td class="right num">' + fmtNum(doc.expectedQty) + '</td>' +
              '<td class="right num">' + (doc.hasActual ? fmtNum(doc.actualQty) : '—') + '</td>' +
              '<td class="right num"><span class="' + dCls + '">' + (doc.hasActual ? ((doc.variance > 0 ? '+' : '') + fmtNum(doc.variance)) : '—') + '</span></td>' +
              '<td>' + statusBadgeHtml(doc.status) + '</td>' +
              '<td style="font-size:12px">' + esc(doc.status === 'COCOK' ? 'Siap disubmit massal' : (doc.problems.join(' ') || doc.status)) + '</td></tr>'
            );
          })
          .join('') +
        '</tbody></table>';
    } else if (activePreviewTab === 'pos') {
      bodyHtml +=
        '<table><thead><tr><th>No. PO</th><th>SJ Asal</th><th>Tanggal</th><th class="right">Jumlah SKU</th><th class="right">Qty Dokumen</th><th class="right">Qty Aktual</th><th class="right">Selisih</th><th>Status SJ</th></tr></thead><tbody>' +
        ev.poTotals
          .map((po) => {
            const dCls = po.variance === 0 ? 'va-diff-ok' : po.variance < 0 ? 'va-diff-neg' : 'va-diff-pos';
            return (
              '<tr><td class="mono"><strong>' + esc(po.poNumber) + '</strong></td>' +
              '<td class="mono">' + esc(po.sjNumber) + '</td>' +
              '<td class="mono">' + esc(formatDateIdBk(po.tgl)) + '</td>' +
              '<td class="right num">' + fmtNum(po.skuCount) + '</td>' +
              '<td class="right num">' + fmtNum(po.expectedQty) + '</td>' +
              '<td class="right num">' + fmtNum(po.actualQty) + '</td>' +
              '<td class="right num"><span class="' + dCls + '">' + (po.variance > 0 ? '+' : '') + fmtNum(po.variance) + '</span></td>' +
              '<td>' + statusBadgeHtml(po.status) + '</td></tr>'
            );
          })
          .join('') +
        '</tbody></table>';
    } else if (activePreviewTab === 'skus') {
      bodyHtml +=
        '<table><thead><tr><th>SKU</th><th>Nama Barang</th><th>Asal SJ &amp; PO (Tidak Tergabung Tanpa Identitas)</th><th class="right">Total Qty SJ</th><th class="right">Total Qty Aktual</th><th class="right">Selisih</th></tr></thead><tbody>' +
        ev.skuTotals
          .map((sk) => {
            const dCls = sk.variance === 0 ? 'va-diff-ok' : sk.variance < 0 ? 'va-diff-neg' : 'va-diff-pos';
            const originsHtml = sk.origins
              .map(
                (o) =>
                  '<span class="va-receipt-chip mono">' +
                  esc(o.sjNumber) +
                  (o.poNumbers.length ? ' / ' + esc(o.poNumbers.join(',')) : '') +
                  ': ' +
                  fmtNum(o.expectedQty) +
                  '→' +
                  fmtNum(o.actualQty) +
                  '</span>'
              )
              .join(' ');
            return (
              '<tr><td class="mono"><strong>' + esc(sk.sku) + '</strong></td>' +
              '<td>' + esc(sk.nama) + '</td>' +
              '<td><div class="va-receipt-chips">' + originsHtml + '</div></td>' +
              '<td class="right num"><strong>' + fmtNum(sk.expectedQty) + '</strong></td>' +
              '<td class="right num"><strong>' + fmtNum(sk.actualQty) + '</strong></td>' +
              '<td class="right num"><span class="' + dCls + '">' + (sk.variance > 0 ? '+' : '') + fmtNum(sk.variance) + '</span></td></tr>'
            );
          })
          .join('') +
        '</tbody></table>';
    } else {
      if (nonMatchedDocs.length === 0) {
        bodyHtml += '<p class="muted" style="padding:20px;text-align:center;margin:0">Semua dokumen terpilih sudah cocok dan siap disubmit.</p>';
      } else {
        bodyHtml +=
          '<table><thead><tr><th>No. SJ</th><th>No. PO</th><th>Status</th><th>Detail Selisih / Masalah (Qty Tidak Diubah Otomatis)</th></tr></thead><tbody>' +
          nonMatchedDocs
            .map((doc) => {
              const skuIssues = doc.lines
                .filter((ln) => ln.variance !== 0 || ln.status !== 'COCOK')
                .map(
                  (ln) =>
                    '<div style="font-size:12px"><span class="mono"><strong>' +
                    esc(ln.sku) +
                    '</strong></span> (' +
                    esc(ln.nama) +
                    '): Dok <strong>' +
                    fmtNum(ln.expectedQty) +
                    '</strong> vs Aktual <strong>' +
                    fmtNum(ln.actualQty) +
                    '</strong> (Selisih ' +
                    (ln.variance > 0 ? '+' : '') +
                    fmtNum(ln.variance) +
                    ')</div>'
                )
                .join('');
              return (
                '<tr><td class="mono"><strong>' + esc(doc.sjNumber) + '</strong><div class="muted" style="font-size:11px">' + esc(formatDateIdBk(doc.tgl)) + '</div></td>' +
                '<td class="mono">' + esc(doc.poNumbers.join(', ') || '—') + '</td>' +
                '<td>' + statusBadgeHtml(doc.status) + '</td>' +
                '<td>' +
                (doc.problems.length ? '<div style="margin-bottom:4px;font-size:12px">' + doc.problems.map((p) => esc(p)).join('<br/>') + '</div>' : '') +
                skuIssues +
                '</td></tr>'
              );
            })
            .join('') +
          '</tbody></table>';
      }
    }
    bodyHtml += '</div>';

    // Admin actor + Footer Buttons (Section 4)
    bodyHtml +=
      '<div style="margin-top:12px;display:flex;flex-wrap:wrap;justify-content:space-between;align-items:flex-end;gap:10px">' +
      '<label class="field" style="min-width:220px;margin:0">Nama Admin Pelaksana Submit<input id="bk-actor-input" class="input" maxlength="120" value="' +
      esc(defaultActor) +
      '"' + (submitting ? ' disabled' : '') + ' /></label>' +
      '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
      '<button type="button" class="btn" data-bk-close' + (submitting ? ' disabled' : '') + '>Batalkan</button>' +
      (nonMatchedDocs.length > 0 && activePreviewTab !== 'issues'
        ? '<button type="button" class="btn" id="bk-inspect-issues-btn"' + (submitting ? ' disabled' : '') + '>Periksa Dokumen Bermasalah (' + fmtNum(nonMatchedDocs.length) + ')</button>'
        : '') +
      '<button type="button" class="btn btn-primary" id="bk-confirm-submit-btn"' +
      (ev.matchedCount === 0 || submitting ? ' disabled' : '') +
      '>' +
      (submitting
        ? 'Memproses Bulk Submit…'
        : 'Submit Dokumen yang Sudah Cocok (' + fmtNum(ev.matchedCount) + ')') +
      '</button>' +
      '</div></div>' +
      '<p id="bk-submit-error" style="color:var(--err-text);font-size:12.5px;margin:8px 0 0" role="alert"></p>';

    dialog.innerHTML = bodyHtml;

    dialog.querySelectorAll<HTMLButtonElement>('[data-bk-close]').forEach((btn) => {
      btn.onclick = () => { if (!submitting) dialog.close(); };
    });

    dialog.querySelectorAll<HTMLButtonElement>('[data-bk-ptab]').forEach((btn) => {
      btn.onclick = () => {
        activePreviewTab = (btn.dataset.bkPtab || 'docs') as typeof activePreviewTab;
        paintDialog();
      };
    });

    const inspectBtn = dialog.querySelector<HTMLButtonElement>('#bk-inspect-issues-btn');
    if (inspectBtn) {
      inspectBtn.onclick = () => {
        activePreviewTab = 'issues';
        paintDialog();
      };
    }

    const submitBtn = dialog.querySelector<HTMLButtonElement>('#bk-confirm-submit-btn');
    if (submitBtn) {
      submitBtn.onclick = async () => {
        if (submitting || ev.matchedCount === 0) return;
        const actorVal = (dialog.querySelector<HTMLInputElement>('#bk-actor-input')?.value || defaultActor).trim() || 'Admin Gudang';
        const errEl = dialog.querySelector<HTMLElement>('#bk-submit-error');
        if (errEl) errEl.textContent = '';

        submitting = true;
        paintDialog();

        try {
          const targetDocKeys = ev.matchedDocs.map((d) => d.docKey);
          const resp = await submitBulkKlopWithRetry({
            warehouseId: warehouse,
            documents: targetDocKeys,
            actorName: actorVal,
            idempotencyKey: currentIdemKey,
          });
          appState.masukAdminName = actorVal;
          // Clear successfully submitted & already-done keys from selection; keep any failed ones checked for review
          resp.succeeded.forEach((s) => selectedBulkKeys.delete(s.docKey));
          resp.skipped.forEach((s) => selectedBulkKeys.delete(s.docKey));

          lastBulkResult = {
            ...resp,
            excludedBeforeSubmit: nonMatchedDocs.length,
          };

          submitting = false;
          dialog.close();
          await pullSharedWarehouseState('manual').catch(() => {});
          showToast(
            'Bulk Klop selesai: ' +
              fmtNum(resp.succeeded.length) +
              ' SJ berhasil disubmit' +
              (resp.failed.length ? ', ' + fmtNum(resp.failed.length) + ' gagal' : ''),
            resp.failed.length > 0 ? 'warn' : 'ok'
          );
          renderApp();
        } catch (err) {
          submitting = false;
          paintDialog();
          const errOut = dialog.querySelector<HTMLElement>('#bk-submit-error');
          const message = err instanceof Error ? err.message : String(err);
          if (errOut) {
            errOut.textContent =
              'Gagal menjalankan Bulk Submit: ' +
              message +
              ' (Klik Submit lagi aman — idempotencyKey yang sama mencegah duplikasi.)';
          }
          showToast('Bulk Submit gagal: ' + message, 'err');
        }
      };
    }
  }

  host.append(dialog);
  dialog.addEventListener('close', () => dialog.remove());
  paintDialog();
  dialog.showModal();
}

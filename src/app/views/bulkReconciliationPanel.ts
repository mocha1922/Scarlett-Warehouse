import type {
  ReconciliationDocumentItem,
  ReconciliationExecutionRun,
  ReconciliationOutcomeRecord,
  ReconciliationPreviewResult,
  ReconciliationStatus,
  ReconciliationSucceededRecord,
  ReconciliationSummary,
} from '../core/bulkReconciliation.ts';
import { pullSharedWarehouseState } from '../core/warehouseRegistry.ts';
import { appState, renderApp } from '../state/store.ts';
import { showToast } from '../ui/feedback.ts';
import { getEffectiveRole } from '../ui/rbac.ts';
import { esc, fmtNum } from '../utils/format.ts';

interface RecentRunCompact {
  executionId: string;
  executedBy: string;
  executedAt: string;
  isRetry: boolean;
  batchIndex: number;
  totalBatches: number;
  selectedCount: number;
  succeededCount: number;
  skippedCount: number;
  failedCount: number;
  totalReconciledQty: number;
  totalReconciledReceipts: number;
  failedDocKeys: string[];
}

interface PreviewApiResponse extends ReconciliationPreviewResult {
  ok: boolean;
  revision: number;
  recentRuns: RecentRunCompact[];
}

interface ExecuteBatchApiResponse {
  ok: boolean;
  idempotentReplay?: boolean;
  warehouseId: string;
  revision: number;
  run: ReconciliationExecutionRun;
}

interface CombinedExecutionReport {
  executionId: string;
  executedBy: string;
  executedAt: string;
  isRetry: boolean;
  totalBatches: number;
  completedBatches: number;
  selectedCount: number;
  succeeded: ReconciliationSucceededRecord[];
  skipped: ReconciliationOutcomeRecord[];
  failed: ReconciliationOutcomeRecord[];
  totalReconciledQty: number;
  totalReconciledReceipts: number;
  revision: number;
}

const BATCH_SIZE = 50;

const selectedDocKeys = new Set<string>();
const expandedDocKeys = new Set<string>();

let filterScope: 'legacy' | 'all' = 'legacy';
let filterStatus = 'pending_all';
let filterSj = '';
let filterPo = '';
let filterSku = '';
let filterDateFrom = '';
let filterDateTo = '';
let filterSort: 'oldest' | 'newest' = 'oldest';
let currentPage = 1;
let currentPageSize = 25;

let previewLoading = false;
let previewError = '';
let cachedPreview: PreviewApiResponse | null = null;
let cachedPreviewKey = '';
let fetchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
let lastReport: CombinedExecutionReport | null = null;

function authHeaders(withJson = false): Record<string, string> {
  const h: Record<string, string> = {};
  if (withJson) h['Content-Type'] = 'application/json';
  if (appState.appAuthToken) h['X-App-Auth'] = appState.appAuthToken;
  if (appState.pinSessionToken) h['X-Pin-Token'] = appState.pinSessionToken;
  return h;
}

function fmtDateId(iso: string): string {
  return String(iso || '').replace(/^(\d{4})-(\d{2})-(\d{2})$/, '$3/$2/$1') || '—';
}

function makeKey(prefix: string): string {
  return prefix + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 9);
}

function statusBadgeHtml(status: ReconciliationStatus): string {
  switch (status) {
    case 'MATCHED':
      return '<span class="badge badge-ok">MATCHED · Eligible</span>';
    case 'PARTIALLY_MATCHED':
      return '<span class="badge badge-info">PARTIALLY_MATCHED</span>';
    case 'UNMATCHED':
      return '<span class="badge badge-muted">UNMATCHED</span>';
    case 'QUANTITY_MISMATCH':
      return '<span class="badge badge-warn">QUANTITY_MISMATCH</span>';
    case 'DUPLICATE':
      return '<span class="badge badge-err">DUPLICATE</span>';
    case 'INVALID_REFERENCE':
      return '<span class="badge badge-err">INVALID_REFERENCE</span>';
    case 'ALREADY_COMPLETED':
      return '<span class="badge badge-ok">ALREADY_COMPLETED</span>';
    case 'REQUIRES_MANUAL_REVIEW':
      return '<span class="badge badge-warn">REQUIRES_MANUAL_REVIEW</span>';
  }
}

function buildQueryKey(warehouseId: string): string {
  return [
    warehouseId,
    appState.sharedSyncState.revision || 0,
    filterScope,
    filterStatus,
    filterSj.trim(),
    filterPo.trim(),
    filterSku.trim(),
    filterDateFrom,
    filterDateTo,
    filterSort,
    currentPage,
    currentPageSize,
  ].join('|');
}

async function fetchReconciliationPreview(warehouseId: string, force = false): Promise<PreviewApiResponse> {
  const qk = buildQueryKey(warehouseId);
  if (!force && cachedPreview && cachedPreviewKey === qk) {
    return cachedPreview;
  }
  const params = new URLSearchParams({
    warehouseId,
    scope: filterScope,
    status: filterStatus,
    sj: filterSj.trim(),
    po: filterPo.trim(),
    sku: filterSku.trim(),
    dateFrom: filterDateFrom,
    dateTo: filterDateTo,
    sort: filterSort,
    page: String(currentPage),
    pageSize: String(currentPageSize),
  });
  const res = await fetch('/api/surat-jalan/reconciliation/preview?' + params.toString(), {
    method: 'GET',
    credentials: 'include',
    cache: 'no-store',
    headers: authHeaders(false),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json?.ok) {
    throw new Error(String(json?.error || `Gagal memuat data rekonsiliasi (HTTP ${res.status}).`));
  }
  cachedPreview = json as PreviewApiResponse;
  cachedPreviewKey = qk;
  return cachedPreview;
}

async function executeSingleBatchWithRetry(payload: {
  warehouseId: string;
  executionId: string;
  idempotencyKey: string;
  documents: string[];
  batchIndex: number;
  totalBatches: number;
  actorName: string;
  isRetry: boolean;
}): Promise<ExecuteBatchApiResponse> {
  const delays = [0, 700, 1600];
  let lastErr: Error | null = null;
  for (let i = 0; i < delays.length; i++) {
    if (delays[i] > 0) await new Promise((r) => setTimeout(r, delays[i]));
    try {
      const res = await fetch('/api/surat-jalan/reconciliation/execute', {
        method: 'POST',
        credentials: 'include',
        cache: 'no-store',
        headers: authHeaders(true),
        body: JSON.stringify(payload),
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok && json?.ok) return json as ExecuteBatchApiResponse;
      const msg = String(json?.error || `HTTP ${res.status} saat memproses batch ${payload.batchIndex}.`);
      if (res.status === 409 || res.status === 502 || res.status === 503 || res.status === 504) {
        lastErr = new Error(msg);
        continue;
      }
      throw new Error(msg);
    } catch (err) {
      lastErr = err instanceof Error ? err : new Error(String(err));
      const isNet = lastErr.name === 'TypeError' || /network|fetch/i.test(lastErr.message);
      if (!isNet && i === 0 && !/409|502|503|504/.test(lastErr.message)) throw lastErr;
    }
  }
  throw lastErr || new Error('Gagal menghubungi server saat Bulk Reconciliation.');
}

async function fetchExecutionRuns(warehouseId: string): Promise<ReconciliationExecutionRun[]> {
  const res = await fetch(
    '/api/surat-jalan/reconciliation/runs?warehouseId=' + encodeURIComponent(warehouseId),
    { method: 'GET', credentials: 'include', cache: 'no-store', headers: authHeaders(false) }
  );
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json?.ok) {
    throw new Error(String(json?.error || `Gagal memuat laporan eksekusi (HTTP ${res.status}).`));
  }
  return Array.isArray(json.runs) ? (json.runs as ReconciliationExecutionRun[]) : [];
}

export function invalidateBulkReconciliationCache(): void {
  cachedPreview = null;
  cachedPreviewKey = '';
}

export function renderBulkReconciliationPanel(container: HTMLElement, warehouseId: string): void {
  // Defense-in-depth Layer 1 guard: SUPER ADMIN ONLY
  if (getEffectiveRole() !== 'super_admin') {
    container.innerHTML =
      '<div class="card"><div class="inline-alert err" style="margin:0">' +
      '<strong>Akses Ditolak (403):</strong> Fitur <strong>Bulk Reconciliation Surat Jalan Lama</strong> hanya dapat diakses oleh <strong>Super Admin</strong>.' +
      '</div></div>';
    return;
  }

  const desiredKey = buildQueryKey(warehouseId);
  if ((!cachedPreview || cachedPreviewKey !== desiredKey) && !previewLoading && !previewError) {
    previewLoading = true;
    paintPanel(container, warehouseId);
    void fetchReconciliationPreview(warehouseId, true)
      .then(() => {
        previewLoading = false;
        previewError = '';
        if (container.isConnected) paintPanel(container, warehouseId);
      })
      .catch((err) => {
        previewLoading = false;
        previewError = err instanceof Error ? err.message : String(err);
        if (container.isConnected) paintPanel(container, warehouseId);
      });
    return;
  }

  paintPanel(container, warehouseId);
}

function paintPanel(container: HTMLElement, warehouseId: string): void {
  const data = cachedPreview;
  const summary: ReconciliationSummary = data?.summary || {
    totalHistorical: 0,
    totalAll: 0,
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
  const items = data?.items || [];
  const eligibleKeysAllPages = data?.eligibleDocKeys || [];
  const pagination = data?.pagination || { page: 1, pageSize: currentPageSize, totalFiltered: 0, totalPages: 1 };
  const recentRuns = data?.recentRuns || [];

  let html = '';

  // TOP SUMMARY — 5 Enterprise KPI Cards
  html +=
    '<div class="br-kpi-grid">' +
    '<button type="button" class="va-kpi br-kpi-btn" data-br-kpi="all">' +
    '<div class="va-kpi-label">Total Surat Jalan Lama</div>' +
    '<div class="va-kpi-value num">' + fmtNum(summary.totalHistorical) + '</div>' +
    '<div class="va-kpi-sub">Total semua: ' + fmtNum(summary.totalAll) + ' · Selesai: ' + fmtNum(summary.alreadyCompleted) + '</div>' +
    '</button>' +
    '<button type="button" class="va-kpi is-ok br-kpi-btn" data-br-kpi="eligible">' +
    '<div class="va-kpi-label">Eligible to Reconcile</div>' +
    '<div class="va-kpi-value num">' + fmtNum(summary.eligible) + '</div>' +
    '<div class="va-kpi-sub">Tervalidasi 100% per SKU &amp; PO</div>' +
    '</button>' +
    '<button type="button" class="va-kpi is-info br-kpi-btn" data-br-kpi="MATCHED">' +
    '<div class="va-kpi-label">Successfully Matched</div>' +
    '<div class="va-kpi-value num">' + fmtNum(summary.matched) + '</div>' +
    '<div class="va-kpi-sub">Qty dokumen = Qty aktual</div>' +
    '</button>' +
    '<button type="button" class="va-kpi is-warn br-kpi-btn" data-br-kpi="needs_review">' +
    '<div class="va-kpi-label">Needs Review</div>' +
    '<div class="va-kpi-value num">' + fmtNum(summary.needsReview) + '</div>' +
    '<div class="va-kpi-sub">Unmatched: ' + fmtNum(summary.unmatched) + ' · Selisih: ' + fmtNum(summary.quantityMismatch) + ' · Parsial: ' + fmtNum(summary.partiallyMatched) + '</div>' +
    '</button>' +
    '<button type="button" class="va-kpi br-kpi-btn br-kpi-err" data-br-kpi="failed_category">' +
    '<div class="va-kpi-label">Failed / Conflict</div>' +
    '<div class="va-kpi-value num">' + fmtNum(summary.failedCategory) + '</div>' +
    '<div class="va-kpi-sub">Duplikat: ' + fmtNum(summary.duplicate) + ' · Invalid Ref: ' + fmtNum(summary.invalidReference) + '</div>' +
    '</button>' +
    '</div>';

  // Execution Report Banner (after running a bulk job or retry)
  if (lastReport) {
    const r = lastReport;
    const failedKeys = r.failed.map((f) => f.docKey);
    html +=
      '<div class="card" style="margin-bottom:14px;border-color:' +
      (r.failed.length > 0 ? 'var(--warn-border)' : 'var(--ok-border)') +
      '">' +
      '<div class="card-header">' +
      '<div>' +
      '<h3 class="card-title">' +
      (r.isRetry ? 'Laporan Retry Bulk Reconciliation' : 'Laporan Eksekusi Bulk Reconciliation') +
      '</h3>' +
      '<p class="muted" style="margin:2px 0 0;font-size:12px">ID: <span class="mono">' +
      esc(r.executionId) +
      '</span> · Super Admin: <strong>' +
      esc(r.executedBy) +
      '</strong> · <span class="mono">' +
      esc(r.executedAt) +
      ' WIB</span> · Batch ' +
      fmtNum(r.completedBatches) +
      '/' +
      fmtNum(r.totalBatches) +
      ' · Revisi #' +
      fmtNum(r.revision) +
      '</p></div>' +
      '<div style="display:flex;gap:6px;flex-wrap:wrap">' +
      (failedKeys.length > 0
        ? '<button type="button" class="btn btn-primary btn-sm" id="br-retry-failed-btn">Retry Gagal (' +
          fmtNum(failedKeys.length) +
          ')</button>'
        : '') +
      '<button type="button" class="btn btn-sm" id="br-dismiss-report">Tutup Laporan</button>' +
      '</div></div>' +
      '<div class="va-bk-result-grid">' +
      '<div class="va-bk-stat"><div class="va-bk-stat-label">Total Dipilih</div><div class="va-bk-stat-val num">' + fmtNum(r.selectedCount) + ' SJ</div></div>' +
      '<div class="va-bk-stat is-ok"><div class="va-bk-stat-label">Berhasil Direkonsiliasi</div><div class="va-bk-stat-val num">' + fmtNum(r.succeeded.length) + ' SJ (' + fmtNum(r.totalReconciledQty) + ' PCS)</div></div>' +
      '<div class="va-bk-stat"><div class="va-bk-stat-label">Dilewati (Sudah Selesai)</div><div class="va-bk-stat-val num">' + fmtNum(r.skipped.length) + ' SJ</div></div>' +
      '<div class="va-bk-stat ' + (r.failed.length > 0 ? 'is-err' : '') + '"><div class="va-bk-stat-label">Gagal / Tidak Eligible</div><div class="va-bk-stat-val num">' + fmtNum(r.failed.length) + ' SJ</div></div>' +
      '</div>';

    if (r.succeeded.length > 0) {
      html +=
        '<details open style="margin-top:10px"><summary style="color:var(--ok-text);font-size:12.5px">✓ Berhasil Direkonsiliasi (' +
        fmtNum(r.succeeded.length) +
        ' SJ · ' +
        fmtNum(r.totalReconciledReceipts) +
        ' baris masuk)</summary>' +
        '<div class="table-wrap" style="max-height:220px;margin-top:6px"><table><thead><tr><th>No. SJ</th><th>No. PO</th><th>Tanggal</th><th class="right">SKU</th><th class="right">Total Qty</th><th>Status Akhir</th></tr></thead><tbody>' +
        r.succeeded
          .map(
            (s) =>
              '<tr><td class="mono"><strong>' + esc(s.sjNumber) + '</strong></td>' +
              '<td class="mono">' + esc(s.poNumbers.join(', ') || '—') + '</td>' +
              '<td class="mono">' + esc(fmtDateId(s.tgl)) + '</td>' +
              '<td class="right num">' + fmtNum(s.skuCount) + '</td>' +
              '<td class="right num"><strong>' + fmtNum(s.totalQty) + '</strong></td>' +
              '<td><span class="badge badge-ok">SELESAI</span></td></tr>'
          )
          .join('') +
        '</tbody></table></div></details>';
    }

    if (r.failed.length > 0) {
      html +=
        '<details open style="margin-top:10px"><summary style="color:var(--err-text);font-size:12.5px">⚠ Gagal / Membutuhkan Tinjauan Manual (' +
        fmtNum(r.failed.length) +
        ' SJ)</summary>' +
        '<div class="table-wrap" style="max-height:220px;margin-top:6px"><table><thead><tr><th>No. SJ</th><th>No. PO</th><th>Tanggal</th><th>Status</th><th>Detail Penyebab</th></tr></thead><tbody>' +
        r.failed
          .map(
            (f) =>
              '<tr><td class="mono"><strong>' + esc(f.sjNumber) + '</strong></td>' +
              '<td class="mono">' + esc(f.poNumbers.join(', ') || '—') + '</td>' +
              '<td class="mono">' + esc(fmtDateId(f.tgl)) + '</td>' +
              '<td>' + statusBadgeHtml(f.status) + '</td>' +
              '<td style="font-size:12px">' + esc(f.reason) + '</td></tr>'
          )
          .join('') +
        '</tbody></table></div></details>';
    }

    if (r.skipped.length > 0) {
      html +=
        '<details style="margin-top:10px"><summary style="color:var(--text-muted);font-size:12.5px">Dilewati / Sudah Selesai (' +
        fmtNum(r.skipped.length) +
        ' SJ)</summary>' +
        '<div class="table-wrap" style="max-height:180px;margin-top:6px"><table><thead><tr><th>No. SJ</th><th>Tanggal</th><th>Keterangan</th></tr></thead><tbody>' +
        r.skipped
          .map(
            (s) =>
              '<tr><td class="mono">' + esc(s.sjNumber) + '</td>' +
              '<td class="mono">' + esc(fmtDateId(s.tgl)) + '</td>' +
              '<td style="font-size:12px">' + esc(s.reason) + '</td></tr>'
          )
          .join('') +
        '</tbody></table></div></details>';
    }

    html += '</div>';
  }

  // MAIN WORKSPACE CARD
  html += '<div class="card">';
  html +=
    '<div class="card-header">' +
    '<div>' +
    '<h2 class="card-title">Bulk Reconciliation Surat Jalan Lama <span class="badge badge-info">Khusus Super Admin</span></h2>' +
    '<p class="muted" style="margin:2px 0 0;font-size:12.5px">Seluruh pencocokan SJ, PO, dan SKU dihitung di server (tidak terbatas halaman aktif). Hanya dokumen berstatus <strong>MATCHED</strong> yang diselesaikan otomatis — dokumen selisih, duplikat, atau belum cocok tetap aman untuk tinjauan manual.</p>' +
    '</div>' +
    '<div style="display:flex;gap:6px;flex-wrap:wrap">' +
    '<button type="button" class="btn btn-sm" id="br-refresh-btn"' + (previewLoading ? ' disabled' : '') + '>Muat Ulang Server</button>' +
    '<button type="button" class="btn btn-sm" id="br-view-runs-btn">Laporan Eksekusi (' + fmtNum(recentRuns.length) + ')</button>' +
    '</div></div>';

  // FILTERS SECTION
  html +=
    '<div class="form-grid" style="margin-bottom:12px">' +
    '<label class="field">Cakupan Dokumen<select id="br-f-scope" class="input">' +
    '<option value="legacy"' + (filterScope === 'legacy' ? ' selected' : '') + '>Surat Jalan Lama (&lt; Hari Ini) (' + fmtNum(summary.totalHistorical) + ')</option>' +
    '<option value="all"' + (filterScope === 'all' ? ' selected' : '') + '>Semua Surat Jalan Termasuk Hari Ini (' + fmtNum(summary.totalAll) + ')</option>' +
    '</select></label>' +
    '<label class="field">Status Rekonsiliasi<select id="br-f-status" class="input">' +
    '<option value="pending_all"' + (filterStatus === 'pending_all' ? ' selected' : '') + '>Belum Selesai (Semua)</option>' +
    '<option value="eligible"' + (filterStatus === 'eligible' ? ' selected' : '') + '>Eligible / MATCHED (' + fmtNum(summary.eligible) + ')</option>' +
    '<option value="needs_review"' + (filterStatus === 'needs_review' ? ' selected' : '') + '>Needs Review (' + fmtNum(summary.needsReview) + ')</option>' +
    '<option value="failed_category"' + (filterStatus === 'failed_category' ? ' selected' : '') + '>Conflict / Failed (' + fmtNum(summary.failedCategory) + ')</option>' +
    '<option value="MATCHED"' + (filterStatus === 'MATCHED' ? ' selected' : '') + '>MATCHED (' + fmtNum(summary.matched) + ')</option>' +
    '<option value="PARTIALLY_MATCHED"' + (filterStatus === 'PARTIALLY_MATCHED' ? ' selected' : '') + '>PARTIALLY_MATCHED (' + fmtNum(summary.partiallyMatched) + ')</option>' +
    '<option value="UNMATCHED"' + (filterStatus === 'UNMATCHED' ? ' selected' : '') + '>UNMATCHED (' + fmtNum(summary.unmatched) + ')</option>' +
    '<option value="QUANTITY_MISMATCH"' + (filterStatus === 'QUANTITY_MISMATCH' ? ' selected' : '') + '>QUANTITY_MISMATCH (' + fmtNum(summary.quantityMismatch) + ')</option>' +
    '<option value="DUPLICATE"' + (filterStatus === 'DUPLICATE' ? ' selected' : '') + '>DUPLICATE (' + fmtNum(summary.duplicate) + ')</option>' +
    '<option value="INVALID_REFERENCE"' + (filterStatus === 'INVALID_REFERENCE' ? ' selected' : '') + '>INVALID_REFERENCE (' + fmtNum(summary.invalidReference) + ')</option>' +
    '<option value="REQUIRES_MANUAL_REVIEW"' + (filterStatus === 'REQUIRES_MANUAL_REVIEW' ? ' selected' : '') + '>REQUIRES_MANUAL_REVIEW (' + fmtNum(summary.requiresManualReview) + ')</option>' +
    '<option value="ALREADY_COMPLETED"' + (filterStatus === 'ALREADY_COMPLETED' ? ' selected' : '') + '>ALREADY_COMPLETED (' + fmtNum(summary.alreadyCompleted) + ')</option>' +
    '<option value="all"' + (filterStatus === 'all' ? ' selected' : '') + '>Semua Status</option>' +
    '</select></label>' +
    '<label class="field">Nomor Surat Jalan<input id="br-f-sj" type="search" class="input mono" placeholder="Cari No. SJ…" value="' + esc(filterSj) + '" /></label>' +
    '<label class="field">Nomor PO<input id="br-f-po" type="search" class="input mono" placeholder="Cari No. PO…" value="' + esc(filterPo) + '" /></label>' +
    '<label class="field">SKU / Barcode / Barang<input id="br-f-sku" type="search" class="input" placeholder="Cari SKU atau nama…" value="' + esc(filterSku) + '" /></label>' +
    '<label class="field">Dari Tanggal<input id="br-f-from" type="date" class="input" value="' + esc(filterDateFrom) + '" /></label>' +
    '<label class="field">Sampai Tanggal<input id="br-f-to" type="date" class="input" value="' + esc(filterDateTo) + '" /></label>' +
    '<label class="field">Urutan &amp; Baris<div style="display:flex;gap:6px"><select id="br-f-sort" class="input" aria-label="Urutan tanggal">' +
    '<option value="oldest"' + (filterSort === 'oldest' ? ' selected' : '') + '>Terlama</option>' +
    '<option value="newest"' + (filterSort === 'newest' ? ' selected' : '') + '>Terbaru</option>' +
    '</select><select id="br-f-ps" class="input" style="max-width:86px" aria-label="Jumlah baris per halaman">' +
    '<option value="25"' + (currentPageSize === 25 ? ' selected' : '') + '>25</option>' +
    '<option value="50"' + (currentPageSize === 50 ? ' selected' : '') + '>50</option>' +
    '<option value="100"' + (currentPageSize === 100 ? ' selected' : '') + '>100</option>' +
    '</select></div></label>' +
    '</div>';

  // Error or Loading Banner
  if (previewError) {
    html +=
      '<div class="inline-alert err" style="margin-bottom:12px">' +
      esc(previewError) +
      ' <button type="button" class="btn btn-sm" id="br-retry-load" style="margin-left:8px">Coba Lagi</button></div>';
  }

  // Selection Toolbar (Select All Eligible across ALL pages!)
  html +=
    '<div class="toolbar" style="margin-bottom:10px">' +
    '<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">' +
    '<button type="button" class="btn btn-sm" id="br-select-all-eligible"' +
    (eligibleKeysAllPages.length === 0 ? ' disabled' : '') +
    '>Pilih Semua yang Eligible (' +
    fmtNum(eligibleKeysAllPages.length) +
    ')</button>' +
    '<button type="button" class="btn btn-sm" id="br-clear-selection"' +
    (selectedDocKeys.size === 0 ? ' disabled' : '') +
    '>Bersihkan Pilihan</button>' +
    '<button type="button" class="btn btn-sm" id="br-reset-filters">Reset Filter</button>' +
    '</div>' +
    '<span class="muted" style="font-size:12px">' +
    (previewLoading
      ? 'Memuat data rekonsiliasi dari server…'
      : 'Menampilkan <strong>' +
        fmtNum(items.length) +
        '</strong> dari <strong>' +
        fmtNum(pagination.totalFiltered) +
        '</strong> SJ · Eligible di filter: <strong>' +
        fmtNum(eligibleKeysAllPages.length) +
        '</strong> · Dipilih: <strong>' +
        fmtNum(selectedDocKeys.size) +
        '</strong>') +
    '</span>' +
    '</div>';

  // DATA TABLE
  const pageKeys = items.map((r) => r.docKey);
  const allPageChecked = pageKeys.length > 0 && pageKeys.every((k) => selectedDocKeys.has(k));

  html +=
    '<div class="table-wrap"><table><thead><tr>' +
    '<th style="width:40px;text-align:center"><input type="checkbox" id="br-check-page"' +
    (allPageChecked ? ' checked' : '') +
    (pageKeys.length === 0 ? ' disabled' : '') +
    ' aria-label="Pilih semua baris di halaman ini" /></th>' +
    '<th>Nomor Surat Jalan</th>' +
    '<th>Nomor PO</th>' +
    '<th class="right">Total SKU</th>' +
    '<th class="right">Total Qty</th>' +
    '<th class="right">Matched Qty</th>' +
    '<th class="right">Unmatched Qty</th>' +
    '<th>Reconciliation Status</th>' +
    '<th>Hasil Validasi &amp; Aksi</th>' +
    '</tr></thead><tbody>';

  if (previewLoading && items.length === 0) {
    html += '<tr><td colspan="9" class="muted" style="text-align:center;padding:28px">Memuat &amp; menghitung status rekonsiliasi seluruh Surat Jalan di server…</td></tr>';
  } else if (items.length === 0) {
    html += '<tr><td colspan="9" class="muted" style="text-align:center;padding:28px">Tidak ada dokumen Surat Jalan yang sesuai filter ini.</td></tr>';
  } else {
    for (const doc of items) {
      const isChecked = selectedDocKeys.has(doc.docKey);
      const isExpanded = expandedDocKeys.has(doc.docKey);
      html +=
        '<tr' + (isChecked ? ' class="va-row-active"' : '') + '>' +
        '<td style="text-align:center"><input type="checkbox" data-br-check="' + esc(doc.docKey) + '"' +
        (isChecked ? ' checked' : '') + ' aria-label="Pilih ' + esc(doc.sjNumber) + '" /></td>' +
        '<td>' +
        '<div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">' +
        '<strong class="mono">' + esc(doc.sjNumber) + '</strong>' +
        '<span class="muted mono" style="font-size:11px">' + esc(fmtDateId(doc.tgl)) + '</span>' +
        '</div>' +
        (doc.supplier || doc.vehiclePlate
          ? '<div class="muted" style="font-size:11px;margin-top:2px">' +
            esc([doc.vehiclePlate, doc.supplier].filter(Boolean).join(' · ')) +
            '</div>'
          : '') +
        '</td>' +
        '<td class="mono" style="font-size:12px">' +
        (doc.poNumbers.length
          ? doc.poNumbers.map((po) => '<span class="va-pill is-po" style="margin:1px 2px">' + esc(po) + '</span>').join('')
          : '<span class="muted">—</span>') +
        '</td>' +
        '<td class="right num"><strong>' + fmtNum(doc.skuCount) + '</strong></td>' +
        '<td class="right num"><strong>' + fmtNum(doc.totalQty) + '</strong></td>' +
        '<td class="right num"><span class="' + (doc.matchedQty > 0 ? 'va-diff-ok' : 'muted') + '">' + fmtNum(doc.matchedQty) + '</span></td>' +
        '<td class="right num"><span class="' + (doc.unmatchedQty > 0 ? 'va-diff-neg' : 'va-diff-ok') + '">' + fmtNum(doc.unmatchedQty) + '</span></td>' +
        '<td>' + statusBadgeHtml(doc.status) + '</td>' +
        '<td>' +
        '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px">' +
        '<span style="font-size:12px;color:var(--text-muted);max-width:260px">' + esc(doc.validationMessage) + '</span>' +
        '<button type="button" class="btn btn-sm" data-br-detail="' + esc(doc.docKey) + '">' +
        (isExpanded ? 'Tutup' : 'Detail SKU') +
        '</button>' +
        '</div>' +
        '</td>' +
        '</tr>';

      if (isExpanded) {
        html +=
          '<tr><td colspan="9" style="background:var(--bg);padding:12px 14px">' +
          '<div style="font-size:12px;margin-bottom:8px;display:flex;flex-wrap:wrap;gap:12px;color:var(--text-muted)">' +
          '<span>Tgl Masuk: <strong>' + esc(doc.receiptDates.map(fmtDateId).join(', ') || 'Belum ada') + '</strong></span>' +
          '<span>Baris Masuk Pending: <strong>' + fmtNum(doc.pendingReceiptCount) + '</strong></span>' +
          '<span>Baris Masuk Done: <strong>' + fmtNum(doc.doneReceiptCount) + '</strong></span>' +
          '<span>Total Aktual: <strong>' + fmtNum(doc.actualQty) + ' PCS</strong></span>' +
          '</div>' +
          (doc.issues.length
            ? '<div class="inline-alert warn" style="margin:0 0 10px;font-size:12px">' +
              doc.issues.map((m) => '<div>• ' + esc(m) + '</div>').join('') +
              '</div>'
            : '') +
          '<div class="table-wrap"><table><thead><tr>' +
          '<th>SKU &amp; Barcode</th><th>Nama Barang</th><th>PO</th>' +
          '<th class="right">Qty SJ</th><th class="right">Qty Aktual</th><th class="right">Matched</th><th class="right">Unmatched</th><th>Status SKU</th>' +
          '</tr></thead><tbody>' +
          doc.lines
            .map(
              (ln) =>
                '<tr>' +
                '<td class="mono"><strong>' + esc(ln.sku) + '</strong>' + (ln.barcode ? '<div class="muted" style="font-size:11px">' + esc(ln.barcode) + '</div>' : '') + '</td>' +
                '<td>' + esc(ln.nama) + '</td>' +
                '<td class="mono">' + esc(ln.poNumbers.join(', ') || '—') + '</td>' +
                '<td class="right num">' + fmtNum(ln.expectedQty) + '</td>' +
                '<td class="right num">' + fmtNum(ln.actualQty) + '</td>' +
                '<td class="right num">' + fmtNum(ln.matchedQty) + '</td>' +
                '<td class="right num">' + fmtNum(ln.unmatchedQty) + '</td>' +
                '<td><span class="badge ' +
                (ln.lineStatus === 'MATCHED'
                  ? 'badge-ok'
                  : ln.lineStatus === 'UNMATCHED'
                    ? 'badge-muted'
                    : ln.lineStatus === 'DUPLICATE' || ln.lineStatus === 'INVALID' || ln.lineStatus === 'EXTRA'
                      ? 'badge-err'
                      : 'badge-warn') +
                '">' + esc(ln.lineStatus) + '</span></td>' +
                '</tr>'
            )
            .join('') +
          '</tbody></table></div></td></tr>';
      }
    }
  }
  html += '</tbody></table></div>';

  // Pagination & BOTTOM ACTION BAR
  html +=
    '<div class="pagination-bar">' +
    '<div class="pagination-info muted">Halaman <strong class="num">' +
    fmtNum(pagination.page) +
    '</strong> dari <strong class="num">' +
    fmtNum(pagination.totalPages) +
    '</strong> (' +
    fmtNum(pagination.totalFiltered) +
    ' dokumen)</div>' +
    '<div class="pagination-btns">' +
    '<button type="button" class="btn btn-sm" id="br-prev-page"' + (pagination.page <= 1 ? ' disabled' : '') + '>‹ Prev</button>' +
    '<button type="button" class="btn btn-sm" id="br-next-page"' + (pagination.page >= pagination.totalPages ? ' disabled' : '') + '>Next ›</button>' +
    '</div></div>';

  html +=
    '<div class="br-bottom-bar">' +
    '<div class="br-bottom-meta">' +
    '<strong>' + fmtNum(selectedDocKeys.size) + '</strong> Surat Jalan dipilih untuk diproses' +
    (selectedDocKeys.size > BATCH_SIZE
      ? ' <span class="muted">(' + Math.ceil(selectedDocKeys.size / BATCH_SIZE) + ' batch terkontrol × maks ' + BATCH_SIZE + ' SJ)</span>'
      : '') +
    '</div>' +
    '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
    '<button type="button" class="btn" id="br-bottom-select-eligible"' +
    (eligibleKeysAllPages.length === 0 ? ' disabled' : '') +
    '>Pilih Semua yang Eligible (' + fmtNum(eligibleKeysAllPages.length) + ')</button>' +
    '<button type="button" class="btn btn-primary" id="br-execute-btn"' +
    (selectedDocKeys.size === 0 ? ' disabled' : '') +
    '>PROSES BULK RECONCILIATION (' + fmtNum(selectedDocKeys.size) + ')</button>' +
    '</div></div>';

  html += '</div>';
  container.innerHTML = html;

  // Trigger helper for server refetch
  const reloadServer = (immediate = true) => {
    if (fetchDebounceTimer) clearTimeout(fetchDebounceTimer);
    const run = () => {
      previewLoading = true;
      previewError = '';
      if (container.isConnected) paintPanel(container, warehouseId);
      void fetchReconciliationPreview(warehouseId, true)
        .then(() => {
          previewLoading = false;
          if (container.isConnected) paintPanel(container, warehouseId);
        })
        .catch((err) => {
          previewLoading = false;
          previewError = err instanceof Error ? err.message : String(err);
          if (container.isConnected) paintPanel(container, warehouseId);
        });
    };
    if (immediate) run();
    else fetchDebounceTimer = setTimeout(run, 260);
  };

  // KPI clicks
  container.querySelectorAll<HTMLElement>('[data-br-kpi]').forEach((btn) => {
    btn.onclick = () => {
      filterStatus = btn.dataset.brKpi || 'pending_all';
      currentPage = 1;
      reloadServer(true);
    };
  });

  // Dismiss report / Retry Failed
  const dismissBtn = container.querySelector<HTMLButtonElement>('#br-dismiss-report');
  if (dismissBtn) {
    dismissBtn.onclick = () => {
      lastReport = null;
      paintPanel(container, warehouseId);
    };
  }
  const retryFailedBtn = container.querySelector<HTMLButtonElement>('#br-retry-failed-btn');
  if (retryFailedBtn && lastReport && lastReport.failed.length > 0) {
    retryFailedBtn.onclick = () => {
      const failedKeys = lastReport!.failed.map((f) => f.docKey);
      openConfirmExecuteDialog(container, warehouseId, failedKeys, summary, true, () => reloadServer(true));
    };
  }

  // Refresh & View Runs History
  const refreshBtn = container.querySelector<HTMLButtonElement>('#br-refresh-btn');
  if (refreshBtn) refreshBtn.onclick = () => reloadServer(true);
  const retryLoadBtn = container.querySelector<HTMLButtonElement>('#br-retry-load');
  if (retryLoadBtn) retryLoadBtn.onclick = () => reloadServer(true);

  const runsBtn = container.querySelector<HTMLButtonElement>('#br-view-runs-btn');
  if (runsBtn) {
    runsBtn.onclick = () => openExecutionRunsDialog(container, warehouseId, summary, () => reloadServer(true));
  }

  // Filters
  const scopeEl = container.querySelector<HTMLSelectElement>('#br-f-scope');
  if (scopeEl) {
    scopeEl.onchange = () => {
      filterScope = scopeEl.value === 'all' ? 'all' : 'legacy';
      currentPage = 1;
      reloadServer(true);
    };
  }
  const statusEl = container.querySelector<HTMLSelectElement>('#br-f-status');
  if (statusEl) {
    statusEl.onchange = () => {
      filterStatus = statusEl.value || 'pending_all';
      currentPage = 1;
      reloadServer(true);
    };
  }
  const bindSearch = (id: string, setter: (v: string) => void) => {
    const inp = container.querySelector<HTMLInputElement>(id);
    if (!inp) return;
    inp.oninput = () => {
      setter(inp.value);
      currentPage = 1;
      reloadServer(false);
    };
  };
  bindSearch('#br-f-sj', (v) => { filterSj = v; });
  bindSearch('#br-f-po', (v) => { filterPo = v; });
  bindSearch('#br-f-sku', (v) => { filterSku = v; });

  const fromEl = container.querySelector<HTMLInputElement>('#br-f-from');
  if (fromEl) fromEl.onchange = () => { filterDateFrom = fromEl.value; currentPage = 1; reloadServer(true); };
  const toEl = container.querySelector<HTMLInputElement>('#br-f-to');
  if (toEl) toEl.onchange = () => { filterDateTo = toEl.value; currentPage = 1; reloadServer(true); };
  const sortEl = container.querySelector<HTMLSelectElement>('#br-f-sort');
  if (sortEl) sortEl.onchange = () => { filterSort = sortEl.value === 'newest' ? 'newest' : 'oldest'; currentPage = 1; reloadServer(true); };
  const psEl = container.querySelector<HTMLSelectElement>('#br-f-ps');
  if (psEl) psEl.onchange = () => { currentPageSize = Number(psEl.value) || 25; currentPage = 1; reloadServer(true); };

  const resetBtn = container.querySelector<HTMLButtonElement>('#br-reset-filters');
  if (resetBtn) {
    resetBtn.onclick = () => {
      filterScope = 'legacy';
      filterStatus = 'pending_all';
      filterSj = '';
      filterPo = '';
      filterSku = '';
      filterDateFrom = '';
      filterDateTo = '';
      filterSort = 'oldest';
      currentPage = 1;
      reloadServer(true);
    };
  }

  // Select All Eligible across ALL pages!
  const selectAllEligible = () => {
    for (const k of eligibleKeysAllPages) selectedDocKeys.add(k);
    showToast(fmtNum(eligibleKeysAllPages.length) + ' dokumen eligible lintas seluruh halaman dipilih.', 'ok');
    paintPanel(container, warehouseId);
  };
  const selEligTop = container.querySelector<HTMLButtonElement>('#br-select-all-eligible');
  if (selEligTop) selEligTop.onclick = selectAllEligible;
  const selEligBot = container.querySelector<HTMLButtonElement>('#br-bottom-select-eligible');
  if (selEligBot) selEligBot.onclick = selectAllEligible;

  const clearSelBtn = container.querySelector<HTMLButtonElement>('#br-clear-selection');
  if (clearSelBtn) {
    clearSelBtn.onclick = () => {
      selectedDocKeys.clear();
      paintPanel(container, warehouseId);
    };
  }

  // Page checkbox & row checkboxes
  const checkPageEl = container.querySelector<HTMLInputElement>('#br-check-page');
  if (checkPageEl) {
    checkPageEl.onchange = () => {
      if (checkPageEl.checked) pageKeys.forEach((k) => selectedDocKeys.add(k));
      else pageKeys.forEach((k) => selectedDocKeys.delete(k));
      paintPanel(container, warehouseId);
    };
  }
  container.querySelectorAll<HTMLInputElement>('[data-br-check]').forEach((chk) => {
    chk.onchange = () => {
      const k = chk.dataset.brCheck || '';
      if (!k) return;
      if (chk.checked) selectedDocKeys.add(k);
      else selectedDocKeys.delete(k);
      paintPanel(container, warehouseId);
    };
  });

  // Expand SKU details
  container.querySelectorAll<HTMLButtonElement>('[data-br-detail]').forEach((btn) => {
    btn.onclick = () => {
      const k = btn.dataset.brDetail || '';
      if (!k) return;
      if (expandedDocKeys.has(k)) expandedDocKeys.delete(k);
      else expandedDocKeys.add(k);
      paintPanel(container, warehouseId);
    };
  });

  // Pagination
  const prevBtn = container.querySelector<HTMLButtonElement>('#br-prev-page');
  if (prevBtn) prevBtn.onclick = () => { if (currentPage > 1) { currentPage--; reloadServer(true); } };
  const nextBtn = container.querySelector<HTMLButtonElement>('#br-next-page');
  if (nextBtn) nextBtn.onclick = () => { if (currentPage < pagination.totalPages) { currentPage++; reloadServer(true); } };

  // Main Execute Button
  const execBtn = container.querySelector<HTMLButtonElement>('#br-execute-btn');
  if (execBtn) {
    execBtn.onclick = () => {
      if (selectedDocKeys.size === 0) {
        showToast('Pilih minimal 1 dokumen Surat Jalan terlebih dahulu.', 'warn');
        return;
      }
      openConfirmExecuteDialog(container, warehouseId, [...selectedDocKeys], summary, false, () => reloadServer(true));
    };
  }
}

function openConfirmExecuteDialog(
  host: HTMLElement,
  warehouseId: string,
  docKeys: string[],
  summary: ReconciliationSummary,
  isRetry: boolean,
  onFinished: () => void
): void {
  const signedInUser = window.__sgpCloud?.getUser?.();
  const defaultActor =
    String((signedInUser && signedInUser.displayName) || appState.masukAdminName || appState.W.user || '').trim() ||
    'Super Admin';

  const dialog = document.createElement('dialog');
  dialog.className = 'card va-bk-dialog';

  const totalBatches = Math.max(1, Math.ceil(docKeys.length / BATCH_SIZE));
  const executionId = makeKey(isRetry ? 'recon_retry' : 'recon');

  let running = false;
  let currentBatch = 0;
  let progressText = '';
  let errorText = '';

  function paint() {
    dialog.innerHTML =
      '<div class="card-header">' +
      '<div>' +
      '<h2 class="card-title">' +
      (isRetry ? 'Konfirmasi Retry Bulk Reconciliation' : 'Konfirmasi PROSES BULK RECONCILIATION') +
      '</h2>' +
      '<p class="muted" style="margin:2px 0 0;font-size:12px">Server akan memvalidasi ulang setiap dokumen secara independen dalam batch terkontrol (maks ' +
      BATCH_SIZE +
      ' SJ/batch). Hanya dokumen yang lolos validasi <strong>MATCHED</strong> yang diselesaikan. Dokumen selisih, duplikat, atau unmatched tidak akan pernah ditandai selesai.</p>' +
      '</div>' +
      '<button type="button" class="btn btn-sm" data-br-close' + (running ? ' disabled' : '') + '>✕</button>' +
      '</div>' +
      '<div class="va-bk-summary-grid" style="margin-bottom:14px">' +
      '<div class="va-bk-stat"><div class="va-bk-stat-label">Dipilih Untuk Proses</div><div class="va-bk-stat-val num">' + fmtNum(docKeys.length) + ' SJ</div></div>' +
      '<div class="va-bk-stat is-ok"><div class="va-bk-stat-label">Eligible di Gudang</div><div class="va-bk-stat-val num">' + fmtNum(summary.eligible) + ' SJ</div></div>' +
      '<div class="va-bk-stat"><div class="va-bk-stat-label">Rencana Batch</div><div class="va-bk-stat-val num">' + fmtNum(totalBatches) + ' Batch</div></div>' +
      '<div class="va-bk-stat"><div class="va-bk-stat-label">Total Historis</div><div class="va-bk-stat-val num">' + fmtNum(summary.totalHistorical) + '</div></div>' +
      '<div class="va-bk-stat"><div class="va-bk-stat-label">Already Completed</div><div class="va-bk-stat-val num">' + fmtNum(summary.alreadyCompleted) + '</div></div>' +
      '<div class="va-bk-stat is-warn"><div class="va-bk-stat-label">Unmatched</div><div class="va-bk-stat-val num">' + fmtNum(summary.unmatched) + '</div></div>' +
      '<div class="va-bk-stat is-warn"><div class="va-bk-stat-label">Quantity Mismatch</div><div class="va-bk-stat-val num">' + fmtNum(summary.quantityMismatch) + '</div></div>' +
      '<div class="va-bk-stat is-err"><div class="va-bk-stat-label">Duplicate</div><div class="va-bk-stat-val num">' + fmtNum(summary.duplicate) + '</div></div>' +
      '<div class="va-bk-stat is-warn"><div class="va-bk-stat-label">Manual Review</div><div class="va-bk-stat-val num">' + fmtNum(summary.requiresManualReview) + '</div></div>' +
      '</div>' +
      '<label class="field" style="max-width:340px;margin-bottom:12px">Nama Super Admin Pelaksana<input id="br-actor-inp" class="input" maxlength="120" value="' +
      esc(defaultActor) +
      '"' + (running ? ' disabled' : '') + ' /></label>' +
      (running
        ? '<div class="inline-alert info" style="margin:0 0 12px">' +
          '<strong>Sedang Memproses Batch ' + fmtNum(currentBatch) + ' / ' + fmtNum(totalBatches) + '…</strong> ' +
          esc(progressText) +
          '<progress class="occupancy-progress" value="' + currentBatch + '" max="' + totalBatches + '"></progress>' +
          '</div>'
        : '') +
      (errorText
        ? '<div class="inline-alert err" role="alert" style="margin:0 0 12px">' + esc(errorText) + '</div>'
        : '') +
      '<div style="display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap">' +
      '<button type="button" class="btn" data-br-close' + (running ? ' disabled' : '') + '>Batal</button>' +
      '<button type="button" class="btn btn-primary" id="br-run-confirm"' + (running ? ' disabled' : '') + '>' +
      (running ? 'Memproses di Server…' : 'Ya, Jalankan PROSES BULK RECONCILIATION') +
      '</button>' +
      '</div>';

    dialog.querySelectorAll<HTMLButtonElement>('[data-br-close]').forEach((b) => {
      b.onclick = () => { if (!running) dialog.close(); };
    });

    const confirmBtn = dialog.querySelector<HTMLButtonElement>('#br-run-confirm');
    if (confirmBtn) {
      confirmBtn.onclick = async () => {
        if (running) return;
        const actorName = (dialog.querySelector<HTMLInputElement>('#br-actor-inp')?.value || defaultActor).trim() || 'Super Admin';
        running = true;
        errorText = '';

        const agg: CombinedExecutionReport = {
          executionId,
          executedBy: actorName,
          executedAt: '',
          isRetry,
          totalBatches,
          completedBatches: 0,
          selectedCount: docKeys.length,
          succeeded: [],
          skipped: [],
          failed: [],
          totalReconciledQty: 0,
          totalReconciledReceipts: 0,
          revision: appState.sharedSyncState.revision || 0,
        };

        try {
          for (let b = 0; b < totalBatches; b++) {
            currentBatch = b + 1;
            const slice = docKeys.slice(b * BATCH_SIZE, (b + 1) * BATCH_SIZE);
            progressText = `${fmtNum(slice.length)} dokumen pada batch ini…`;
            paint();

            const resp = await executeSingleBatchWithRetry({
              warehouseId,
              executionId,
              idempotencyKey: `${executionId}_b${currentBatch}`,
              documents: slice,
              batchIndex: currentBatch,
              totalBatches,
              actorName,
              isRetry,
            });

            agg.completedBatches = currentBatch;
            agg.executedAt = resp.run.executedAt || agg.executedAt;
            agg.revision = resp.revision || agg.revision;
            agg.succeeded.push(...resp.run.succeeded);
            agg.skipped.push(...resp.run.skipped);
            agg.failed.push(...resp.run.failed);
            agg.totalReconciledQty += resp.run.totalReconciledQty;
            agg.totalReconciledReceipts += resp.run.totalReconciledReceipts;

            // Remove completed/skipped from active selection immediately
            resp.run.succeeded.forEach((s) => selectedDocKeys.delete(s.docKey));
            resp.run.skipped.forEach((s) => selectedDocKeys.delete(s.docKey));
          }

          lastReport = agg;
          running = false;
          dialog.close();
          invalidateBulkReconciliationCache();
          await pullSharedWarehouseState('manual').catch(() => {});
          showToast(
            `Bulk Reconciliation selesai: ${fmtNum(agg.succeeded.length)} berhasil (${fmtNum(agg.totalReconciledQty)} PCS)` +
              (agg.skipped.length ? `, ${fmtNum(agg.skipped.length)} dilewati` : '') +
              (agg.failed.length ? `, ${fmtNum(agg.failed.length)} gagal` : ''),
            agg.failed.length > 0 ? 'warn' : 'ok'
          );
          onFinished();
          renderApp();
        } catch (err) {
          running = false;
          errorText =
            (err instanceof Error ? err.message : String(err)) +
            (agg.completedBatches > 0
              ? ` (${fmtNum(agg.succeeded.length)} SJ dari ${agg.completedBatches} batch sebelumnya sudah tersimpan aman. Anda dapat menjalankan ulang tanpa duplikasi.)`
              : '');
          if (agg.succeeded.length > 0 || agg.failed.length > 0) {
            lastReport = agg;
            invalidateBulkReconciliationCache();
            await pullSharedWarehouseState('manual').catch(() => {});
          }
          paint();
        }
      };
    }
  }

  host.append(dialog);
  dialog.addEventListener('close', () => dialog.remove());
  paint();
  dialog.showModal();
}

function openExecutionRunsDialog(
  host: HTMLElement,
  warehouseId: string,
  summary: ReconciliationSummary,
  onReload: () => void
): void {
  const dialog = document.createElement('dialog');
  dialog.className = 'card va-bk-dialog';
  dialog.innerHTML =
    '<div class="card-header"><h2 class="card-title">Riwayat Laporan Eksekusi Bulk Reconciliation</h2>' +
    '<button type="button" class="btn btn-sm" data-close>✕</button></div>' +
    '<p class="muted" style="margin:0">Memuat riwayat eksekusi dari server…</p>';
  host.append(dialog);
  dialog.addEventListener('close', () => dialog.remove());
  dialog.querySelector<HTMLButtonElement>('[data-close]')!.onclick = () => dialog.close();
  dialog.showModal();

  void fetchExecutionRuns(warehouseId)
    .then((runs) => {
      if (!dialog.isConnected) return;
      let inner =
        '<div class="card-header"><div><h2 class="card-title">Riwayat Laporan Eksekusi Bulk Reconciliation</h2>' +
        '<p class="muted" style="margin:2px 0 0;font-size:12px">Audit trail permanen hingga 50 eksekusi terbaru di server.</p></div>' +
        '<button type="button" class="btn btn-sm" data-close>Tutup</button></div>';

      if (runs.length === 0) {
        inner += '<p class="muted" style="margin:12px 0">Belum ada eksekusi Bulk Reconciliation pada gudang ini.</p>';
      } else {
        inner +=
          '<div class="table-wrap" style="max-height:420px"><table><thead><tr>' +
          '<th>Execution ID &amp; Waktu (WIB)</th><th>Super Admin</th><th class="right">Dipilih</th><th class="right">Berhasil</th><th class="right">Dilewati</th><th class="right">Gagal</th><th class="right">Total PCS</th><th class="right">Aksi</th>' +
          '</tr></thead><tbody>' +
          runs
            .map(
              (r, idx) =>
                '<tr>' +
                '<td class="mono" style="font-size:12px"><strong>' + esc(r.executionId) + '</strong>' +
                (r.isRetry ? ' <span class="badge badge-info">RETRY</span>' : '') +
                '<div class="muted" style="font-size:11px">' + esc(r.executedAt) + ' · Batch ' + r.batchIndex + '/' + r.totalBatches + '</div></td>' +
                '<td>' + esc(r.executedBy) + '</td>' +
                '<td class="right num">' + fmtNum(r.selectedCount) + '</td>' +
                '<td class="right num"><strong class="va-diff-ok">' + fmtNum(r.succeededCount) + '</strong></td>' +
                '<td class="right num">' + fmtNum(r.skippedCount) + '</td>' +
                '<td class="right num"><strong class="' + (r.failedCount > 0 ? 'va-diff-pos' : 'muted') + '">' + fmtNum(r.failedCount) + '</strong></td>' +
                '<td class="right num">' + fmtNum(r.totalReconciledQty) + '</td>' +
                '<td class="right">' +
                (r.failed && r.failed.length > 0
                  ? '<button type="button" class="btn btn-sm btn-primary" data-retry-run="' + idx + '">Retry Gagal (' + fmtNum(r.failed.length) + ')</button>'
                  : '<span class="muted" style="font-size:11.5px">Selesai</span>') +
                '</td></tr>'
            )
            .join('') +
          '</tbody></table></div>';
      }

      dialog.innerHTML = inner;
      dialog.querySelector<HTMLButtonElement>('[data-close]')!.onclick = () => dialog.close();
      dialog.querySelectorAll<HTMLButtonElement>('[data-retry-run]').forEach((btn) => {
        btn.onclick = () => {
          const run = runs[Number(btn.dataset.retryRun)];
          if (!run || !run.failed.length) return;
          dialog.close();
          openConfirmExecuteDialog(
            host,
            warehouseId,
            run.failed.map((f) => f.docKey),
            summary,
            true,
            onReload
          );
        };
      });
    })
    .catch((err) => {
      if (!dialog.isConnected) return;
      dialog.innerHTML =
        '<div class="card-header"><h2 class="card-title">Riwayat Laporan Eksekusi</h2><button type="button" class="btn btn-sm" data-close>Tutup</button></div>' +
        '<div class="inline-alert err">' + esc(err instanceof Error ? err.message : String(err)) + '</div>';
      dialog.querySelector<HTMLButtonElement>('[data-close]')!.onclick = () => dialog.close();
    });
}

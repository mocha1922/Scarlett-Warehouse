import './anchantoView.css';
import {
  ANCHANTO_QUANTITY_TYPE_LABELS,
  type AnchantoQuantityType,
  type AnchantoSchedulePreset,
  type ComparisonRowDTO,
  type WarehouseMappingRule,
} from '../core/anchantoComparison.ts';
import {
  cancelAnchantoJob,
  disconnectAnchantoAccount,
  fetchAnchantoComparison,
  fetchAnchantoConnection,
  fetchAnchantoExportData,
  fetchAnchantoJobs,
  fetchAnchantoReports,
  fetchAnchantoSettings,
  fetchAnchantoSkuDetail,
  reconnectAnchantoSession,
  rotateAnchantoWorkerToken,
  saveAnchantoConnection,
  saveAnchantoSettings,
  testAnchantoConnection,
  triggerAnchantoSync,
  type AnchantoComparisonResponse,
  type AnchantoConnectionResponse,
  type AnchantoReportsResponse,
  type AnchantoSettingsResponse,
  type AnchantoSyncJobDTO,
} from '../services/anchantoApi.ts';
import { subscribeSharedAnchantoRevision } from '../../warehouseRevision.ts';
import { appState, renderApp } from '../state/store.ts';
import { confirmDialog, iconSvg, pageHeaderHtml, showToast } from '../ui/feedback.ts';
import { getEffectiveRole } from '../ui/rbac.ts';
import { esc, fmtNum, todayISO } from '../utils/format.ts';

declare const XLSX: any;

export type AnchantoSection = 'connection' | 'comparison' | 'history' | 'reports' | 'settings';

let activeCompSubtab: 'dashboard' | 'detail' = 'dashboard';
let selectedSnapshotId = '';
let selectedQuantityTypeOverride = '';
let compWarehouseFilter = 'ALL';
let compStatusFilter = 'ALL';
let compDiffFilter = 'all';
let compZeroFilter = 'all';
let compSearch = '';
let compSortBy = 'abs_diff_desc';
let compPage = 1;

let historyPage = 1;
let historyStatusFilter = 'ALL';

let newlyRotatedWorkerToken = '';
let activePollTimer: ReturnType<typeof setTimeout> | null = null;
let renderSeq = 0;
let currentAnchantoRoot: HTMLElement | null = null;
let currentAnchantoSection: AnchantoSection | null = null;
let anchantoRealtimeWired = false;
let anchantoRealtimeDebounce: ReturnType<typeof setTimeout> | null = null;

function isAnchantoTabActive(): boolean {
  const t = String(appState.currentTab || '');
  return t.startsWith('anc_') && getEffectiveRole() === 'super_admin';
}

function isEditingInsideAnchantoRoot(): boolean {
  const ae = document.activeElement;
  if (!ae || !currentAnchantoRoot || !currentAnchantoRoot.contains(ae)) return false;
  const tag = String(ae.tagName || '').toUpperCase();
  if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') return false;
  // Allow search filter inputs or readonly inputs to refresh cleanly, protect credential/settings forms
  if (ae instanceof HTMLInputElement && (ae.type === 'search' || ae.readOnly)) return false;
  return true;
}

function scheduleAnchantoRealtimeRefresh(): void {
  if (!isAnchantoTabActive() || !currentAnchantoRoot || !currentAnchantoSection) return;
  if (document.hidden || isEditingInsideAnchantoRoot()) return;
  if (anchantoRealtimeDebounce) clearTimeout(anchantoRealtimeDebounce);
  anchantoRealtimeDebounce = setTimeout(() => {
    anchantoRealtimeDebounce = null;
    if (!isAnchantoTabActive() || !currentAnchantoRoot || !currentAnchantoSection) return;
    if (document.hidden || isEditingInsideAnchantoRoot()) return;
    renderAnchantoSection(currentAnchantoRoot, currentAnchantoSection);
  }, 450);
}

function ensureAnchantoRealtimeListener(): void {
  if (anchantoRealtimeWired) return;
  anchantoRealtimeWired = true;
  window.addEventListener('scarlett:domain-sync', (ev: Event) => {
    const detail = (ev as CustomEvent<{ domain?: string }>).detail;
    if (detail?.domain === 'anchanto') scheduleAnchantoRealtimeRefresh();
  });
  subscribeSharedAnchantoRevision(() => {
    scheduleAnchantoRealtimeRefresh();
  });
}

function clearPollTimer(): void {
  if (activePollTimer !== null) {
    clearTimeout(activePollTimer);
    activePollTimer = null;
  }
}

function fmtWib(iso: string | null | undefined): string {
  if (!iso) return '—';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return (
      d.toLocaleString('id-ID', {
        timeZone: 'Asia/Jakarta',
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }) + ' WIB'
    );
  } catch {
    return String(iso);
  }
}

function fmtDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${ms} ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} dtk`;
  return `${Math.floor(s / 60)}m ${s % 60}d`;
}

function connStatusBadge(status: string): string {
  switch (status) {
    case 'CONNECTED':
      return '<span class="badge badge-ok">Connected</span>';
    case 'CONFIGURED':
      return '<span class="badge badge-info">Terkonfigurasi (Belum Diverifikasi)</span>';
    case 'MFA_REQUIRED':
    case 'OTP_REQUIRED':
      return '<span class="badge badge-warn">Perlu OTP / MFA Super Admin</span>';
    case 'CAPTCHA_REQUIRED':
      return '<span class="badge badge-warn">Perlu Verifikasi CAPTCHA</span>';
    case 'AUTH_FAILED':
    case 'SESSION_EXPIRED':
      return '<span class="badge badge-err">' + esc(status.replace(/_/g, ' ')) + '</span>';
    default:
      return '<span class="badge badge-muted">Disconnected</span>';
  }
}

function jobStatusBadge(status: string): string {
  switch (status) {
    case 'COMPLETED':
      return '<span class="badge badge-ok">Success</span>';
    case 'RUNNING':
      return '<span class="badge badge-info">Running</span>';
    case 'QUEUED':
      return '<span class="badge badge-muted">Queued</span>';
    case 'WAITING_INTERVENTION':
      return '<span class="badge badge-warn">Perlu Intervensi</span>';
    case 'CANCELLED':
      return '<span class="badge badge-muted">Cancelled</span>';
    default:
      return '<span class="badge badge-err">Failed</span>';
  }
}

function compStatusBadge(status: string): string {
  switch (status) {
    case 'MATCH':
      return '<span class="badge badge-ok">MATCH</span>';
    case 'SELISIH':
      return '<span class="badge badge-warn">SELISIH</span>';
    case 'ONLY_SCARLETT':
      return '<span class="badge badge-info">ONLY SCARLETT</span>';
    case 'ONLY_ANCHANTO':
      return '<span class="badge badge-err">ONLY ANCHANTO</span>';
    default:
      return '<span class="badge badge-muted">INVALID</span>';
  }
}

function diffCellHtml(diff: number | null): string {
  if (diff === null) return '<span class="muted">—</span>';
  if (diff > 0) return '<span class="anc-diff-pos">+' + fmtNum(diff) + '</span>';
  if (diff < 0) return '<span class="anc-diff-neg">' + fmtNum(diff) + '</span>';
  return '<span class="anc-diff-zero">0</span>';
}

function guardSuperAdmin(root: HTMLElement): boolean {
  if (getEffectiveRole() !== 'super_admin') {
    root.innerHTML =
      '<div class="card"><h2 class="card-title">Akses Terbatas</h2>' +
      '<p class="muted" style="margin:6px 0 0">Fitur <strong>Anchanto Stock Comparison</strong> hanya dapat diakses oleh akun <strong>Super Admin</strong>.</p></div>';
    return false;
  }
  return true;
}

export function renderAnchantoSection(root: HTMLElement, section: AnchantoSection): void {
  clearPollTimer();
  if (!guardSuperAdmin(root)) return;
  ensureAnchantoRealtimeListener();
  currentAnchantoRoot = root;
  currentAnchantoSection = section;
  const seq = ++renderSeq;

  root.innerHTML =
    pageHeaderHtml('Anchanto Stock Comparison', 'Memuat data integrasi dan perbandingan stok…') +
    '<div class="card"><p class="muted" style="margin:0">Memuat data dari server…</p></div>';

  if (section === 'connection') {
    void loadAndPaintConnection(root, seq);
  } else if (section === 'comparison') {
    void loadAndPaintComparison(root, seq);
  } else if (section === 'history') {
    void loadAndPaintHistory(root, seq);
  } else if (section === 'reports') {
    void loadAndPaintReports(root, seq);
  } else {
    void loadAndPaintSettings(root, seq);
  }
}

// =========================================================================
// PAGE 1: ANCHANTO CONNECTION
// =========================================================================
async function loadAndPaintConnection(root: HTMLElement, seq: number): Promise<void> {
  let data: AnchantoConnectionResponse;
  try {
    data = await fetchAnchantoConnection();
  } catch (err) {
    if (seq !== renderSeq) return;
    root.innerHTML =
      pageHeaderHtml('Anchanto Connection', 'Kelola koneksi akun Anchanto dan service Playwright Worker.') +
      '<div class="card"><div class="inline-alert warn">' +
      esc(err instanceof Error ? err.message : 'Gagal memuat status koneksi Anchanto.') +
      '</div></div>';
    return;
  }
  if (seq !== renderSeq) return;

  const { connection: c, worker, schedule, activeJobs } = data;
  const hasRunningJob = activeJobs.some((j) => j.status === 'QUEUED' || j.status === 'RUNNING');
  const waitingJob = activeJobs.find((j) => j.status === 'WAITING_INTERVENTION');

  let html = pageHeaderHtml(
    'Anchanto Connection',
    'Hubungkan akun Anchanto secara aman (enkripsi AES-256-GCM di backend) dan pantau Playwright RPA Worker.',
    '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
      '<button type="button" class="btn btn-sm" id="anc-conn-refresh-btn">Refresh Status</button>' +
      '<button type="button" class="btn btn-primary btn-sm" id="anc-conn-sync-btn"' +
      (!c.hasPassword ? ' disabled' : '') +
      '>Sync Now</button>' +
      '</div>'
  );

  // Status summary bar
  html +=
    '<div class="anc-status-bar">' +
    '<div class="anc-status-pills">' +
    '<span>Koneksi: ' + connStatusBadge(c.connectionStatus) + '</span>' +
    '<span>Playwright Worker: ' +
    (worker.anyOnline
      ? '<span class="badge badge-ok">Online (' + worker.workers.filter((w) => w.online).length + ')</span>'
      : '<span class="badge badge-err">Offline</span>') +
    '</span>' +
    '<span>Session Tersimpan: ' +
    (c.hasSavedSession ? '<span class="badge badge-ok">Tersedia</span>' : '<span class="badge badge-muted">Belum Ada</span>') +
    '</span>' +
    '<span>Last Login: <strong>' + esc(fmtWib(c.lastSuccessfulLogin)) + '</strong></span>' +
    '<span>Last Sync: <strong>' + esc(fmtWib(c.lastSuccessfulSync)) + '</strong></span>' +
    '</div>' +
    '</div>';

  if (waitingJob || c.connectionStatus === 'MFA_REQUIRED' || c.connectionStatus === 'CAPTCHA_REQUIRED') {
    html +=
      '<div class="inline-alert warn" style="margin-bottom:14px">' +
      '<strong>Intervensi Resmi Super Admin Diperlukan (' +
      esc(waitingJob?.interventionReason || c.connectionStatus) +
      '):</strong> ' +
      esc(
        waitingJob?.errorMessage ||
          c.lastError ||
          'Anchanto menampilkan OTP/MFA/CAPTCHA. Sistem tidak melewati proteksi keamanan. Jalankan perintah <code>npm run interactive-login</code> pada Playwright Worker agar Super Admin menyelesaikan verifikasi secara resmi.'
      ) +
      '</div>';
  } else if (c.lastError) {
    html +=
      '<div class="inline-alert warn" style="margin-bottom:14px"><strong>Catatan Terakhir:</strong> ' +
      esc(c.lastError) +
      '</div>';
  }

  if (activeJobs.length > 0) {
    html +=
      '<div class="card" style="margin-bottom:14px;border-color:var(--accent-border)">' +
      '<div class="card-header"><h3 class="card-title">Pekerjaan Aktif (' + activeJobs.length + ')</h3></div>' +
      '<div class="table-wrap"><table><thead><tr><th>Sync ID</th><th>Tipe</th><th>Gudang</th><th>Status</th><th>Mulai</th><th class="right">Aksi</th></tr></thead><tbody>' +
      activeJobs
        .map(
          (j) =>
            '<tr><td class="mono">' +
            esc(j.id) +
            '</td><td>' +
            esc(j.jobType) +
            '</td><td>' +
            esc(j.warehouseScope) +
            '</td><td>' +
            jobStatusBadge(j.status) +
            (j.interventionReason ? ' <span class="muted">(' + esc(j.interventionReason) + ')</span>' : '') +
            '</td><td class="mono">' +
            esc(fmtWib(j.startedAt || j.createdAt)) +
            '</td><td class="right"><button type="button" class="btn btn-sm btn-danger" data-anc-cancel-job="' +
            esc(j.id) +
            '">Batalkan</button></td></tr>'
        )
        .join('') +
      '</tbody></table></div></div>';
  }

  html += '<div class="anc-conn-grid">';

  // Left: Account Credentials Form
  html +=
    '<div class="card">' +
    '<div class="card-header"><div><h2 class="card-title">Kredensial Akun Anchanto</h2>' +
    '<p class="muted" style="margin:2px 0 0;font-size:12.5px">Password dienkripsi AES-256-GCM di server dan tidak pernah dikirim ulang ke browser atau dicatat di audit log.</p></div></div>' +
    '<form id="anc-conn-form" class="form-grid" autocomplete="off">' +
    '<div class="field span-2"><label for="anc-portal-url">Portal URL Anchanto *</label>' +
    '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">' +
    '<input id="anc-portal-url" type="url" class="input mono" style="flex:1;min-width:240px" required value="' +
    esc(!c.hasPassword && (!c.portalUrl || c.portalUrl === 'https://oms.anchanto.com') ? 'https://scrwms.anchanto.com/login' : c.portalUrl || 'https://scrwms.anchanto.com/login') +
    '" placeholder="https://scrwms.anchanto.com/login" />' +
    '<button type="button" class="btn btn-sm" id="anc-use-wms-preset-btn" title="Isi URL Anchanto WMS Scarlett secara otomatis">Preset WMS Scarlett</button>' +
    '</div></div>' +
    '<label class="field">Tipe Portal' +
    '<select id="anc-portal-type" class="input">' +
    '<option value="wms"' + ((!c.hasPassword && c.portalType === 'oms') || c.portalType === 'wms' ? ' selected' : '') + '>Anchanto WMS (scrwms.anchanto.com)</option>' +
    '<option value="oms"' + (c.hasPassword && c.portalType === 'oms' ? ' selected' : '') + '>Anchanto OMS</option>' +
    '<option value="custom"' + (c.portalType === 'custom' ? ' selected' : '') + '>Custom Tenant Portal</option>' +
    '</select></label>' +
    '<label class="field">Username / Email Anchanto *' +
    '<input id="anc-username" type="text" class="input" required maxlength="254" value="' +
    esc(c.username) +
    '" placeholder="admin@perusahaan.com" /></label>' +
    '<label class="field span-2">Password Anchanto ' +
    (c.hasPassword ? '(kosongkan jika tidak mengubah password tersimpan)' : '*') +
    '<input id="anc-password" type="password" class="input" autocomplete="new-password" maxlength="256" placeholder="' +
    (c.hasPassword ? '•••••••• (Tersimpan terenkripsi di backend)' : 'Masukkan password Anchanto') +
    '"' +
    (!c.hasPassword ? ' required' : '') +
    ' /></label>' +
    '<div class="field span-2"><div style="display:flex;gap:8px;flex-wrap:wrap">' +
    '<button type="submit" class="btn btn-primary" id="anc-save-conn-btn">' +
    (c.hasPassword ? 'Update Credentials' : 'Connect Account') +
    '</button>' +
    '<button type="button" class="btn" id="anc-test-conn-btn"' +
    (!c.hasPassword ? ' disabled' : '') +
    '>Test Connection</button>' +
    '<button type="button" class="btn" id="anc-reconnect-btn"' +
    (!c.hasPassword ? ' disabled' : '') +
    '>Reconnect Session</button>' +
    (c.hasPassword
      ? '<button type="button" class="btn btn-danger" id="anc-disconnect-btn">Disconnect Account</button>'
      : '') +
    '</div></div>' +
    '</form></div>';

  // Right: Standalone Playwright RPA Worker Status & Token Setup
  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://scarlett-warehouse-kappa.vercel.app';
  html +=
    '<div class="card">' +
    '<div class="card-header"><div><h2 class="card-title">Playwright RPA Worker (Terpisah)</h2>' +
    '<p class="muted" style="margin:2px 0 0;font-size:12.5px">Browser automation dijalankan di service worker terpisah (bukan Vercel Functions) menggunakan token service-to-service.</p></div></div>' +
    '<div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:10px">' +
    '<span>Token Worker: ' +
    (c.workerTokenConfigured
      ? '<span class="badge badge-ok mono">' + esc(c.workerTokenPrefix || 'Terkonfigurasi') + '</span>'
      : '<span class="badge badge-warn">Belum Dibuat</span>') +
    '</span>' +
    '<button type="button" class="btn btn-sm" id="anc-rotate-token-btn">' +
    (c.workerTokenConfigured ? 'Rotasi Worker Token' : 'Generate Worker Token') +
    '</button>' +
    '</div>';

  if (newlyRotatedWorkerToken) {
    html +=
      '<div class="anc-token-box">' +
      '<div style="font-size:12.5px;font-weight:700;color:var(--warn-text)">Salin Token Worker Sekarang (hanya ditampilkan 1 kali):</div>' +
      '<div class="anc-code-block">' + esc(newlyRotatedWorkerToken) + '</div>' +
      '<div style="margin-top:8px;font-size:12px" class="muted">Contoh environment variable pada <code>worker/anchanto-worker/.env</code>:</div>' +
      '<div class="anc-code-block">SCARLETT_API_BASE_URL=' +
      esc(origin) +
      '\nANCHANTO_WORKER_TOKEN=' +
      esc(newlyRotatedWorkerToken) +
      '\nWORKER_ID=scarlett-anchanto-worker-1</div>' +
      '</div>';
  }

  html +=
    '<div style="margin-top:12px"><div style="font-size:12px;font-weight:700;margin-bottom:6px">Status Node Worker Terdaftar:</div>' +
    (worker.workers.length
      ? '<div class="table-wrap"><table><thead><tr><th>Worker ID</th><th>Status</th><th>Playwright</th><th>Terakhir Aktif</th></tr></thead><tbody>' +
        worker.workers
          .map(
            (w) =>
              '<tr><td class="mono">' +
              esc(w.workerId) +
              '<div class="muted" style="font-size:11px">' +
              esc(w.hostname || '-') +
              '</div></td><td>' +
              (w.online ? '<span class="badge badge-ok">' + esc(w.status) + '</span>' : '<span class="badge badge-muted">Offline</span>') +
              '</td><td class="mono">' +
              esc(w.playwrightVersion || '-') +
              '</td><td class="mono" style="font-size:11.5px">' +
              esc(fmtWib(w.lastSeenAt)) +
              '</td></tr>'
          )
          .join('') +
        '</tbody></table></div>'
      : '<div class="inline-alert info" style="margin:0;font-size:12.5px">Belum ada Playwright Worker yang terhubung. Jalankan <code>worker/anchanto-worker</code> (via Docker, Railway, Render, atau PC Gudang) dengan <code>SCARLETT_API_BASE_URL=' +
        esc(origin) +
        '</code> dan <code>ANCHANTO_WORKER_TOKEN</code>. Tidak ada data simulasi yang dibuat saat worker offline.</div>') +
    '</div>' +
    '<div style="margin-top:10px;font-size:12px" class="muted">Jadwal otomatis: <strong>' +
    (schedule.enabled ? esc(schedule.preset) + ' (berikutnya: ' + esc(fmtWib(schedule.nextSyncAt)) + ')' : 'Nonaktif') +
    '</strong> · Jenis stok aktif: <strong>' +
    esc(ANCHANTO_QUANTITY_TYPE_LABELS[schedule.quantityType]) +
    '</strong></div>' +
    '</div>';

  html += '</div>';
  root.innerHTML = html;

  const rEl = root as HTMLElement;
  rEl.querySelector<HTMLButtonElement>('#anc-conn-refresh-btn')!.onclick = () => renderAnchantoSection(root, 'connection');

  const syncBtn = rEl.querySelector<HTMLButtonElement>('#anc-conn-sync-btn');
  if (syncBtn) {
    syncBtn.onclick = async () => {
      syncBtn.disabled = true;
      try {
        const res = await triggerAnchantoSync({});
        showToast(res.message, res.workerOnline ? 'ok' : 'warn');
        renderAnchantoSection(root, 'connection');
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Gagal memicu Sync Now.', 'err');
        syncBtn.disabled = false;
      }
    };
  }

  rEl.querySelector<HTMLButtonElement>('#anc-use-wms-preset-btn')?.addEventListener('click', () => {
    const urlInp = rEl.querySelector<HTMLInputElement>('#anc-portal-url');
    const typeSel = rEl.querySelector<HTMLSelectElement>('#anc-portal-type');
    if (urlInp) urlInp.value = 'https://scrwms.anchanto.com/login';
    if (typeSel) typeSel.value = 'wms';
    showToast('Preset Portal URL Anchanto WMS Scarlett diterapkan.', 'ok');
  });

  rEl.querySelector<HTMLFormElement>('#anc-conn-form')!.onsubmit = async (ev) => {
    ev.preventDefault();
    const portalUrl = rEl.querySelector<HTMLInputElement>('#anc-portal-url')!.value.trim();
    const portalType = rEl.querySelector<HTMLSelectElement>('#anc-portal-type')!.value as 'oms' | 'wms' | 'custom';
    const username = rEl.querySelector<HTMLInputElement>('#anc-username')!.value.trim();
    const password = rEl.querySelector<HTMLInputElement>('#anc-password')!.value;
    const btn = rEl.querySelector<HTMLButtonElement>('#anc-save-conn-btn')!;
    btn.disabled = true;
    try {
      const res = await saveAnchantoConnection({ portalUrl, portalType, username, password: password || undefined });
      showToast(res.message, 'ok');
      renderAnchantoSection(root, 'connection');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Gagal menyimpan kredensial Anchanto.', 'err');
      btn.disabled = false;
    }
  };

  rEl.querySelector<HTMLButtonElement>('#anc-test-conn-btn')?.addEventListener('click', async () => {
    try {
      const res = await testAnchantoConnection();
      showToast(res.message, res.workerOnline ? 'ok' : 'warn');
      renderAnchantoSection(root, 'connection');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Gagal menguji koneksi.', 'err');
    }
  });

  rEl.querySelector<HTMLButtonElement>('#anc-reconnect-btn')?.addEventListener('click', async () => {
    try {
      const res = await reconnectAnchantoSession();
      showToast(res.message, res.workerOnline ? 'ok' : 'warn');
      renderAnchantoSection(root, 'connection');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Gagal memulai Reconnect Session.', 'err');
    }
  });

  rEl.querySelector<HTMLButtonElement>('#anc-disconnect-btn')?.addEventListener('click', () => {
    confirmDialog(
      'Putuskan Koneksi Anchanto',
      '<p>Hapus kredensial terenkripsi dan session Anchanto tersimpan? Riwayat snapshot sebelumnya tetap dipertahankan untuk kebutuhan audit.</p>',
      async () => {
        try {
          const res = await disconnectAnchantoAccount();
          showToast(res.message, 'ok');
          renderAnchantoSection(root, 'connection');
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Gagal memutuskan akun.', 'err');
        }
      },
      true
    );
  });

  rEl.querySelector<HTMLButtonElement>('#anc-rotate-token-btn')?.addEventListener('click', () => {
    confirmDialog(
      'Generate / Rotasi Worker Token',
      '<p>Membuat token autentikasi baru untuk Playwright Worker akan menonaktifkan token lama. Lanjutkan?</p>',
      async () => {
        try {
          const res = await rotateAnchantoWorkerToken();
          newlyRotatedWorkerToken = res.workerToken;
          showToast('Worker token berhasil dibuat. Salin token sekarang.', 'ok');
          renderAnchantoSection(root, 'connection');
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Gagal membuat Worker Token.', 'err');
        }
      },
      false
    );
  });

  rEl.querySelectorAll<HTMLButtonElement>('[data-anc-cancel-job]').forEach((btn) => {
    btn.onclick = async () => {
      const jid = btn.dataset.ancCancelJob || '';
      try {
        await cancelAnchantoJob(jid);
        showToast('Pekerjaan dibatalkan.', 'ok');
        renderAnchantoSection(root, 'connection');
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Gagal membatalkan job.', 'err');
      }
    };
  });

  // Gentle polling ONLY while a job is actively QUEUED or RUNNING (zero waste when idle!)
  if (hasRunningJob && appState.currentTab === 'anc_connection') {
    activePollTimer = setTimeout(() => {
      if (appState.currentTab === 'anc_connection') void loadAndPaintConnection(root, seq);
    }, 6000);
  }
}

// =========================================================================
// PAGE 2 & 3: STOCK COMPARISON — DASHBOARD + DETAIL COMPARISON TABLE
// =========================================================================
async function loadAndPaintComparison(root: HTMLElement, seq: number): Promise<void> {
  let data: AnchantoComparisonResponse;
  try {
    data = await fetchAnchantoComparison({
      snapshotId: selectedSnapshotId || undefined,
      quantityType: selectedQuantityTypeOverride || undefined,
      warehouse: compWarehouseFilter !== 'ALL' ? compWarehouseFilter : undefined,
      status: compStatusFilter !== 'ALL' ? compStatusFilter : undefined,
      diff: compDiffFilter !== 'all' ? compDiffFilter : undefined,
      zero: compZeroFilter !== 'all' ? compZeroFilter : undefined,
      q: compSearch || undefined,
      sortBy: compSortBy,
      page: compPage,
      limit: 50,
    });
  } catch (err) {
    if (seq !== renderSeq) return;
    root.innerHTML =
      pageHeaderHtml('Stock Comparison', 'Perbandingan otomatis stok Scarlett Warehouse × Anchanto.') +
      '<div class="card"><div class="inline-alert warn">' +
      esc(err instanceof Error ? err.message : 'Gagal memuat hasil Stock Comparison.') +
      '</div></div>';
    return;
  }
  if (seq !== renderSeq) return;

  const { kpi, warehouses, topDiscrepancies, trend, pagination, rows } = data;

  let html = pageHeaderHtml(
    'Stock Comparison',
    'Perbandingan otomatis per SKU dan warehouse (SELISIH = Stok Scarlett − Stok Anchanto). Data Anchanto bersifat read-only dan tidak mengubah stok utama.',
    '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
      '<button type="button" class="btn btn-sm" id="anc-comp-export-btn">' + iconSvg('download') + '<span>Export Excel</span></button>' +
      '<button type="button" class="btn btn-primary btn-sm" id="anc-comp-sync-btn">Sync Now</button>' +
      '</div>'
  );

  // Connection, Snapshot & Quantity Type Bar
  html +=
    '<div class="anc-status-bar">' +
    '<div class="anc-status-pills">' +
    '<span>Status: ' + connStatusBadge(data.connectionStatus) + '</span>' +
    '<span>Worker: ' +
    (data.workerOnline ? '<span class="badge badge-ok">Online</span>' : '<span class="badge badge-muted">Offline</span>') +
    '</span>' +
    '<span>Sync Terakhir: <strong>' + esc(fmtWib(data.lastSyncAt)) + '</strong></span>' +
    '</div>' +
    '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">' +
    '<select id="anc-snap-sel" class="input filter-select" aria-label="Pilih Snapshot Anchanto">' +
    (data.availableSnapshots.length
      ? data.availableSnapshots
          .map(
            (s) =>
              '<option value="' +
              esc(s.id) +
              '"' +
              ((selectedSnapshotId || data.snapshot?.id) === s.id ? ' selected' : '') +
              '>Snapshot ' +
              esc(fmtWib(s.capturedAt)) +
              ' (' +
              fmtNum(s.totalSkus) +
              ' SKU)</option>'
          )
          .join('')
      : '<option value="">Belum ada Snapshot Anchanto</option>') +
    '</select>' +
    '<select id="anc-qtytype-sel" class="input filter-select" aria-label="Jenis Quantity Anchanto">' +
    (['on_hand', 'available', 'reserved', 'inbound'] as AnchantoQuantityType[])
      .map(
        (qt) =>
          '<option value="' +
          qt +
          '"' +
          (data.quantityType === qt ? ' selected' : '') +
          '>' +
          esc(ANCHANTO_QUANTITY_TYPE_LABELS[qt]) +
          '</option>'
      )
      .join('') +
    '</select>' +
    '</div></div>';

  if (!data.hasSnapshot) {
    html +=
      '<div class="inline-alert info" style="margin-bottom:14px">' +
      '<strong>Belum ada Snapshot Anchanto tersimpan.</strong> Data di bawah menampilkan stok aktual Scarlett Warehouse sebagai <code>ONLY SCARLETT</code> hingga Playwright Worker menyelesaikan sinkronisasi aktual pertama dari akun Anchanto. Tidak ada data simulasi yang dibuat.' +
      '</div>';
  }

  // Clean 2-subview switch: Dashboard & Comparison Detail
  html +=
    '<div class="seg-group" role="tablist" style="margin-bottom:14px">' +
    '<button type="button" class="seg-btn' + (activeCompSubtab === 'dashboard' ? ' active' : '') + '" data-anc-subtab="dashboard">Dashboard Analitik</button>' +
    '<button type="button" class="seg-btn' + (activeCompSubtab === 'detail' ? ' active' : '') + '" data-anc-subtab="detail">Comparison Detail (' + fmtNum(pagination.total) + ')</button>' +
    '</div>';

  // 8 Main KPI Cards (always visible in Dashboard, compactly accessible)
  if (activeCompSubtab === 'dashboard') {
    html +=
      '<div class="anc-kpi-grid">' +
      '<div class="anc-kpi-card is-info"><div class="anc-kpi-label">Total SKU Compared</div><div class="anc-kpi-value">' + fmtNum(kpi.totalSkuCompared) + '</div><div class="anc-kpi-sub">Invalid diabaikan: ' + fmtNum(kpi.totalInvalid) + '</div></div>' +
      '<div class="anc-kpi-card is-ok"><div class="anc-kpi-label">Total MATCH</div><div class="anc-kpi-value">' + fmtNum(kpi.totalMatch) + '</div><div class="anc-kpi-sub">Stok Scarlett = Anchanto</div></div>' +
      '<div class="anc-kpi-card is-warn"><div class="anc-kpi-label">Total DISCREPANCY</div><div class="anc-kpi-value">' + fmtNum(kpi.totalDiscrepancy) + '</div><div class="anc-kpi-sub">Selisih / Only 1 sistem</div></div>' +
      '<div class="anc-kpi-card is-ok"><div class="anc-kpi-label">Stock Accuracy</div><div class="anc-kpi-value">' + kpi.stockAccuracyPct.toFixed(2) + '%</div><div class="anc-kpi-sub">(MATCH / Compared) × 100%</div></div>' +
      '<div class="anc-kpi-card is-info"><div class="anc-kpi-label">ONLY SCARLETT</div><div class="anc-kpi-value">' + fmtNum(kpi.onlyScarlett) + '</div><div class="anc-kpi-sub">Belum ada di Anchanto</div></div>' +
      '<div class="anc-kpi-card is-err"><div class="anc-kpi-label">ONLY ANCHANTO</div><div class="anc-kpi-value">' + fmtNum(kpi.onlyAnchanto) + '</div><div class="anc-kpi-sub">Belum ada di Scarlett</div></div>' +
      '<div class="anc-kpi-card is-ok"><div class="anc-kpi-label">Total Positive Diff</div><div class="anc-kpi-value">+' + fmtNum(kpi.totalPositiveDiff) + '</div><div class="anc-kpi-sub">Scarlett &gt; Anchanto (PCS)</div></div>' +
      '<div class="anc-kpi-card is-err"><div class="anc-kpi-label">Total Negative Diff</div><div class="anc-kpi-value">' + fmtNum(kpi.totalNegativeDiff) + '</div><div class="anc-kpi-sub">Scarlett &lt; Anchanto (PCS)</div></div>' +
      '</div>';

    // Visualizations Grid
    const maxTotalQty = Math.max(1, kpi.totalScarlettQty, kpi.totalAnchantoQty);
    const scarPct = Math.round((kpi.totalScarlettQty / maxTotalQty) * 100);
    const ancPct = Math.round((kpi.totalAnchantoQty / maxTotalQty) * 100);

    const denomStatus = Math.max(1, kpi.totalSkuCompared + kpi.totalInvalid);
    const selisihOnly = Math.max(0, kpi.totalDiscrepancy - kpi.onlyScarlett - kpi.onlyAnchanto);
    const pMatch = (kpi.totalMatch / denomStatus) * 100;
    const pSelisih = (selisihOnly / denomStatus) * 100;
    const pOnlyS = (kpi.onlyScarlett / denomStatus) * 100;
    const pOnlyA = (kpi.onlyAnchanto / denomStatus) * 100;
    const pInv = (kpi.totalInvalid / denomStatus) * 100;

    html += '<div class="anc-charts-grid">';

    // Chart 1: Scarlett vs Anchanto + Status Distribution
    html +=
      '<div class="card">' +
      '<h3 class="card-title" style="margin:0 0 12px">Perbandingan Total Stok &amp; Distribusi Status</h3>' +
      '<div class="anc-bar-list">' +
      '<div class="anc-bar-row"><div class="anc-bar-meta"><strong>Scarlett Warehouse</strong><span class="num">' + fmtNum(kpi.totalScarlettQty) + ' PCS</span></div><div class="anc-bar-track"><div class="anc-bar-fill is-info" style="width:' + scarPct + '%"></div></div></div>' +
      '<div class="anc-bar-row"><div class="anc-bar-meta"><strong>Anchanto (' + esc(data.quantityType) + ')</strong><span class="num">' + fmtNum(kpi.totalAnchantoQty) + ' PCS</span></div><div class="anc-bar-track"><div class="anc-bar-fill is-ok" style="width:' + ancPct + '%"></div></div></div>' +
      '</div>' +
      '<div style="margin-top:16px;font-size:12px;font-weight:700">Distribusi Status SKU</div>' +
      '<div class="anc-stacked-bar">' +
      (pMatch > 0 ? '<div class="anc-bar-fill is-ok" style="width:' + pMatch + '%" title="MATCH"></div>' : '') +
      (pSelisih > 0 ? '<div class="anc-bar-fill is-warn" style="width:' + pSelisih + '%" title="SELISIH"></div>' : '') +
      (pOnlyS > 0 ? '<div class="anc-bar-fill is-info" style="width:' + pOnlyS + '%" title="ONLY SCARLETT"></div>' : '') +
      (pOnlyA > 0 ? '<div class="anc-bar-fill is-err" style="width:' + pOnlyA + '%" title="ONLY ANCHANTO"></div>' : '') +
      (pInv > 0 ? '<div class="anc-bar-fill is-muted" style="width:' + pInv + '%" title="INVALID"></div>' : '') +
      '</div>' +
      '<div class="anc-legend">' +
      '<span class="anc-legend-item"><span class="anc-dot is-ok"></span>MATCH (' + fmtNum(kpi.totalMatch) + ')</span>' +
      '<span class="anc-legend-item"><span class="anc-dot is-warn"></span>SELISIH (' + fmtNum(selisihOnly) + ')</span>' +
      '<span class="anc-legend-item"><span class="anc-dot is-info"></span>ONLY SCARLETT (' + fmtNum(kpi.onlyScarlett) + ')</span>' +
      '<span class="anc-legend-item"><span class="anc-dot is-err"></span>ONLY ANCHANTO (' + fmtNum(kpi.onlyAnchanto) + ')</span>' +
      '</div></div>';

    // Chart 2: Accuracy Trend Across Periods
    html +=
      '<div class="card">' +
      '<h3 class="card-title" style="margin:0 0 8px">Tren Akurasi &amp; Discrepancy Antarperiode</h3>' +
      (trend.length
        ? '<div class="anc-trend-bars">' +
          trend
            .slice(-12)
            .map(
              (t) =>
                '<div class="anc-trend-col" title="' +
                esc(fmtWib(t.capturedAt) + ' · Akurasi ' + t.accuracyPct + '% · Discrepancy ' + t.totalDiscrepancy) +
                '">' +
                '<div class="num" style="font-size:11px;font-weight:700">' +
                t.accuracyPct.toFixed(0) +
                '%</div>' +
                '<div class="anc-trend-bar-wrap"><div class="anc-trend-bar-fill" style="height:' +
                Math.max(4, Math.min(100, Math.round(t.accuracyPct))) +
                '%"></div></div>' +
                '<div class="muted" style="font-size:10px">' +
                esc(new Date(t.capturedAt).toLocaleDateString('id-ID', { day: '2-digit', month: '2-digit' })) +
                '</div></div>'
            )
            .join('') +
          '</div>'
        : '<p class="muted" style="margin:12px 0 0;font-size:12.5px">Tren akan muncul otomatis setelah minimal 1 snapshot Anchanto berhasil disimpan.</p>') +
      '</div>';

    // Chart 3: Top Discrepancy SKUs
    const maxAbs = Math.max(1, ...topDiscrepancies.map((r) => r.absDifference));
    html +=
      '<div class="card">' +
      '<div class="card-header"><h3 class="card-title">Top SKU Selisih Terbesar</h3><button type="button" class="btn btn-sm" id="anc-jump-detail-btn">Lihat Semua</button></div>' +
      (topDiscrepancies.length
        ? '<div class="anc-bar-list">' +
          topDiscrepancies
            .slice(0, 8)
            .map(
              (r) =>
                '<div class="anc-bar-row anc-clickable-row" data-anc-sku-detail="' +
                esc(r.sku) +
                '">' +
                '<div class="anc-bar-meta"><span class="mono"><strong>' +
                esc(r.sku) +
                '</strong> · ' +
                esc(r.productName.slice(0, 32)) +
                ' ' +
                compStatusBadge(r.status) +
                '</span><span>' +
                diffCellHtml(r.difference) +
                '</span></div>' +
                '<div class="anc-bar-track"><div class="anc-bar-fill ' +
                ((r.difference ?? 0) >= 0 ? 'is-info' : 'is-err') +
                '" style="width:' +
                Math.max(4, Math.round((r.absDifference / maxAbs) * 100)) +
                '%"></div></div></div>'
            )
            .join('') +
          '</div>'
        : '<p class="muted" style="margin:0;font-size:12.5px">Tidak ada selisih stok ditemukan.</p>') +
      '</div>';

    // Chart 4: Warehouse with Highest Discrepancy
    html +=
      '<div class="card">' +
      '<h3 class="card-title" style="margin:0 0 10px">Discrepancy per Warehouse</h3>' +
      '<div class="table-wrap"><table><thead><tr><th>Warehouse</th><th class="right">SKU</th><th class="right">Match</th><th class="right">Discrepancy</th><th class="right">Akurasi</th></tr></thead><tbody>' +
      (warehouses.length
        ? warehouses
            .map(
              (w) =>
                '<tr><td><strong>' +
                esc(w.warehouseLabel) +
                '</strong></td><td class="right num">' +
                fmtNum(w.totalSku) +
                '</td><td class="right num">' +
                fmtNum(w.matchCount) +
                '</td><td class="right num"><strong style="color:' +
                (w.discrepancyCount > 0 ? 'var(--warn-text)' : 'var(--ok-text)') +
                '">' +
                fmtNum(w.discrepancyCount) +
                '</strong></td><td class="right num">' +
                w.accuracyPct.toFixed(1) +
                '%</td></tr>'
            )
            .join('')
        : '<tr><td colspan="5" class="muted" style="text-align:center;padding:18px">Belum ada data warehouse.</td></tr>') +
      '</tbody></table></div></div>';

    html += '</div>';
  } else {
    // DETAIL COMPARISON TABLE
    const quickFilters: Array<{ val: string; label: string }> = [
      { val: 'ALL', label: 'Semua Status' },
      { val: 'BOTH_SYSTEMS', label: 'Ada di Kedua Sistem (MATCH + SELISIH)' },
      { val: 'SELISIH', label: 'SELISIH' },
      { val: 'MATCH', label: 'MATCH' },
      { val: 'ONLY_SCARLETT', label: 'ONLY SCARLETT' },
      { val: 'ONLY_ANCHANTO', label: 'ONLY ANCHANTO' },
    ];
    html +=
      '<div class="card">' +
      '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px">' +
      quickFilters
        .map(
          (qf) =>
            '<button type="button" class="btn btn-sm' +
            (compStatusFilter === qf.val ? ' btn-primary' : '') +
            '" data-anc-quick-status="' +
            qf.val +
            '">' +
            qf.label +
            '</button>'
        )
        .join('') +
      '</div>' +
      '<div class="toolbar">' +
      '<div class="search-wrap" style="flex:1;min-width:200px"><input id="anc-comp-search" type="search" class="input" placeholder="Cari SKU atau nama produk…" value="' +
      esc(compSearch) +
      '" /></div>' +
      '<select id="anc-comp-wh" class="input filter-select" aria-label="Filter Warehouse">' +
      '<option value="ALL">Semua Warehouse</option>' +
      warehouses
        .map(
          (w) =>
            '<option value="' +
            esc(w.warehouseKey) +
            '"' +
            (compWarehouseFilter === w.warehouseKey ? ' selected' : '') +
            '>' +
            esc(w.warehouseLabel) +
            '</option>'
        )
        .join('') +
      '</select>' +
      '<select id="anc-comp-status" class="input filter-select" aria-label="Filter Status">' +
      '<option value="ALL"' + (compStatusFilter === 'ALL' ? ' selected' : '') + '>Semua Status</option>' +
      '<option value="BOTH_SYSTEMS"' + (compStatusFilter === 'BOTH_SYSTEMS' ? ' selected' : '') + '>Ada di Kedua Sistem (MATCH &amp; SELISIH)</option>' +
      '<option value="SELISIH"' + (compStatusFilter === 'SELISIH' ? ' selected' : '') + '>SELISIH Saja</option>' +
      '<option value="MATCH"' + (compStatusFilter === 'MATCH' ? ' selected' : '') + '>MATCH Saja</option>' +
      '<option value="ONLY_SCARLETT"' + (compStatusFilter === 'ONLY_SCARLETT' ? ' selected' : '') + '>ONLY SCARLETT</option>' +
      '<option value="ONLY_ANCHANTO"' + (compStatusFilter === 'ONLY_ANCHANTO' ? ' selected' : '') + '>ONLY ANCHANTO</option>' +
      '<option value="INVALID"' + (compStatusFilter === 'INVALID' ? ' selected' : '') + '>INVALID</option>' +
      '</select>' +
      '<select id="anc-comp-diff" class="input filter-select" aria-label="Filter Arah Selisih">' +
      '<option value="all"' + (compDiffFilter === 'all' ? ' selected' : '') + '>Semua Selisih</option>' +
      '<option value="positive"' + (compDiffFilter === 'positive' ? ' selected' : '') + '>Selisih Positif (+)</option>' +
      '<option value="negative"' + (compDiffFilter === 'negative' ? ' selected' : '') + '>Selisih Negatif (-)</option>' +
      '</select>' +
      '<select id="anc-comp-zero" class="input filter-select" aria-label="Filter Stok Nol">' +
      '<option value="all"' + (compZeroFilter === 'all' ? ' selected' : '') + '>Semua Stok</option>' +
      '<option value="zero_only"' + (compZeroFilter === 'zero_only' ? ' selected' : '') + '>Hanya Stok 0</option>' +
      '<option value="non_zero"' + (compZeroFilter === 'non_zero' ? ' selected' : '') + '>Stok Bukan 0</option>' +
      '</select>' +
      '<select id="anc-comp-sort" class="input filter-select" aria-label="Urutkan">' +
      '<option value="abs_diff_desc"' + (compSortBy === 'abs_diff_desc' ? ' selected' : '') + '>Selisih Terbesar</option>' +
      '<option value="diff_desc"' + (compSortBy === 'diff_desc' ? ' selected' : '') + '>Selisih Tertinggi (+)</option>' +
      '<option value="diff_asc"' + (compSortBy === 'diff_asc' ? ' selected' : '') + '>Selisih Terendah (-)</option>' +
      '<option value="scarlett_desc"' + (compSortBy === 'scarlett_desc' ? ' selected' : '') + '>Stok Scarlett Terbesar</option>' +
      '<option value="anchanto_desc"' + (compSortBy === 'anchanto_desc' ? ' selected' : '') + '>Stok Anchanto Terbesar</option>' +
      '<option value="sku_asc"' + (compSortBy === 'sku_asc' ? ' selected' : '') + '>SKU A-Z</option>' +
      '</select>' +
      '</div>' +
      '<div class="table-wrap"><table><thead><tr>' +
      '<th>SKU</th><th>Product Name</th><th>Warehouse</th><th class="right">Scarlett Stock</th><th class="right">Anchanto Stock</th><th class="right">Difference</th><th>Status</th>' +
      '</tr></thead><tbody>' +
      (rows.length
        ? rows
            .map(
              (r: ComparisonRowDTO) =>
                '<tr class="anc-clickable-row" data-anc-sku-detail="' +
                esc(r.sku) +
                '" data-anc-sku-wh="' +
                esc(r.warehouseKey) +
                '">' +
                '<td class="mono"><strong>' +
                esc(r.skuDisplay) +
                '</strong></td>' +
                '<td>' +
                esc(r.productName) +
                (r.invalidReason ? '<div class="muted" style="font-size:11px">' + esc(r.invalidReason) + '</div>' : '') +
                '</td>' +
                '<td>' +
                esc(r.warehouseLabel) +
                '</td>' +
                '<td class="right num">' +
                (r.scarlettStock !== null
                  ? '<strong>' +
                    fmtNum(r.scarlettStock) +
                    '</strong>' +
                    (r.scarlettBreakdown && r.scarlettBreakdown.length > 1
                      ? '<div class="muted" style="font-size:11px;font-weight:400">' +
                        r.scarlettBreakdown
                          .map((b) => esc(b.warehouseName) + ': ' + fmtNum(b.qty))
                          .join(' · ') +
                        '</div>'
                      : r.scarlettBreakdown && r.scarlettBreakdown.length === 1 && r.scarlettWarehouseId === 'ALL_SCARLETT'
                        ? '<div class="muted" style="font-size:11px;font-weight:400">' +
                          esc(r.scarlettBreakdown[0].warehouseName) +
                          '</div>'
                        : '')
                  : '<span class="muted">—</span>') +
                '</td>' +
                '<td class="right num">' +
                (r.anchantoStock !== null ? fmtNum(r.anchantoStock) : '<span class="muted">—</span>') +
                '</td>' +
                '<td class="right num">' +
                diffCellHtml(r.difference) +
                '</td>' +
                '<td>' +
                compStatusBadge(r.status) +
                '</td></tr>'
            )
            .join('')
        : '<tr><td colspan="7" class="muted" style="text-align:center;padding:24px">Tidak ada SKU yang cocok dengan filter aktif.</td></tr>') +
      '</tbody></table></div>' +
      '<div class="anc-pagination">' +
      '<span class="muted">Menampilkan halaman <strong>' +
      pagination.page +
      '</strong> dari <strong>' +
      pagination.totalPages +
      '</strong> (' +
      fmtNum(pagination.total) +
      ' SKU) · Klik baris untuk melihat detail SKU &amp; histori</span>' +
      '<div style="display:flex;gap:6px">' +
      '<button type="button" class="btn btn-sm" id="anc-page-prev"' +
      (pagination.page <= 1 ? ' disabled' : '') +
      '>Sebelumnya</button>' +
      '<button type="button" class="btn btn-sm" id="anc-page-next"' +
      (pagination.page >= pagination.totalPages ? ' disabled' : '') +
      '>Berikutnya</button>' +
      '</div></div></div>';
  }

  root.innerHTML = html;

  const rEl = root as HTMLElement;
  rEl.querySelectorAll<HTMLButtonElement>('[data-anc-subtab]').forEach((btn) => {
    btn.onclick = () => {
      activeCompSubtab = (btn.dataset.ancSubtab || 'dashboard') as 'dashboard' | 'detail';
      renderAnchantoSection(root, 'comparison');
    };
  });
  rEl.querySelector<HTMLButtonElement>('#anc-jump-detail-btn')?.addEventListener('click', () => {
    activeCompSubtab = 'detail';
    renderAnchantoSection(root, 'comparison');
  });

  rEl.querySelector<HTMLSelectElement>('#anc-snap-sel')?.addEventListener('change', (ev) => {
    selectedSnapshotId = (ev.target as HTMLSelectElement).value;
    compPage = 1;
    renderAnchantoSection(root, 'comparison');
  });
  rEl.querySelector<HTMLSelectElement>('#anc-qtytype-sel')?.addEventListener('change', (ev) => {
    selectedQuantityTypeOverride = (ev.target as HTMLSelectElement).value;
    compPage = 1;
    renderAnchantoSection(root, 'comparison');
  });

  rEl.querySelector<HTMLButtonElement>('#anc-comp-sync-btn')?.addEventListener('click', async () => {
    try {
      const res = await triggerAnchantoSync({});
      showToast(res.message, res.workerOnline ? 'ok' : 'warn');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Gagal memulai Sync Now.', 'err');
    }
  });

  rEl.querySelector<HTMLButtonElement>('#anc-comp-export-btn')?.addEventListener('click', async () => {
    if (typeof XLSX === 'undefined') {
      showToast('Library Excel belum siap. Coba refresh halaman.', 'warn');
      return;
    }
    try {
      const exp = await fetchAnchantoExportData({
        snapshotId: selectedSnapshotId || undefined,
        quantityType: selectedQuantityTypeOverride || undefined,
        warehouse: compWarehouseFilter !== 'ALL' ? compWarehouseFilter : undefined,
        status: compStatusFilter !== 'ALL' ? compStatusFilter : undefined,
        diff: compDiffFilter !== 'all' ? compDiffFilter : undefined,
        q: compSearch || undefined,
      });
      const book = XLSX.utils.book_new();
      const ws = XLSX.utils.aoa_to_sheet([
        ['SKU', 'Product Name', 'Warehouse', 'Scarlett Stock', 'Rincian Gudang Scarlett', 'Anchanto Stock', 'Difference', 'Status', 'Quantity Type', 'On Hand', 'Available', 'Reserved', 'Inbound'],
        ...exp.rows.map((r) => [
          r.skuDisplay,
          r.productName,
          r.warehouseLabel,
          r.scarlettStock ?? '',
          (r.scarlettBreakdown || []).map((b) => `${b.warehouseName}: ${b.qty}`).join(' | '),
          r.anchantoStock ?? '',
          r.difference ?? '',
          r.status,
          r.quantityType,
          r.anchantoOnHand ?? '',
          r.anchantoAvailable ?? '',
          r.anchantoReserved ?? '',
          r.anchantoInbound ?? '',
        ]),
      ]);
      ws['!cols'] = [16, 40, 28, 15, 32, 15, 13, 16, 14, 12, 12, 12, 12].map((wch) => ({ wch }));
      XLSX.utils.book_append_sheet(book, ws, 'Stock Comparison');
      XLSX.writeFile(book, 'Anchanto-Stock-Comparison-' + todayISO() + '.xlsx');
      showToast('Laporan Excel berhasil diunduh.', 'ok');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Gagal mengekspor Excel.', 'err');
    }
  });

  // Detail filters & debounced search
  let searchDebounce: ReturnType<typeof setTimeout> | null = null;
  const searchInp = rEl.querySelector<HTMLInputElement>('#anc-comp-search');
  if (searchInp) {
    searchInp.oninput = () => {
      if (searchDebounce) clearTimeout(searchDebounce);
      searchDebounce = setTimeout(() => {
        compSearch = searchInp.value;
        compPage = 1;
        renderAnchantoSection(root, 'comparison');
      }, 320);
    };
  }
  rEl.querySelector<HTMLSelectElement>('#anc-comp-wh')?.addEventListener('change', (ev) => {
    compWarehouseFilter = (ev.target as HTMLSelectElement).value;
    compPage = 1;
    renderAnchantoSection(root, 'comparison');
  });
  rEl.querySelectorAll<HTMLButtonElement>('[data-anc-quick-status]').forEach((btn) => {
    btn.onclick = () => {
      compStatusFilter = btn.dataset.ancQuickStatus || 'ALL';
      compPage = 1;
      renderAnchantoSection(root, 'comparison');
    };
  });
  rEl.querySelector<HTMLSelectElement>('#anc-comp-status')?.addEventListener('change', (ev) => {
    compStatusFilter = (ev.target as HTMLSelectElement).value;
    compPage = 1;
    renderAnchantoSection(root, 'comparison');
  });
  rEl.querySelector<HTMLSelectElement>('#anc-comp-diff')?.addEventListener('change', (ev) => {
    compDiffFilter = (ev.target as HTMLSelectElement).value;
    compPage = 1;
    renderAnchantoSection(root, 'comparison');
  });
  rEl.querySelector<HTMLSelectElement>('#anc-comp-zero')?.addEventListener('change', (ev) => {
    compZeroFilter = (ev.target as HTMLSelectElement).value;
    compPage = 1;
    renderAnchantoSection(root, 'comparison');
  });
  rEl.querySelector<HTMLSelectElement>('#anc-comp-sort')?.addEventListener('change', (ev) => {
    compSortBy = (ev.target as HTMLSelectElement).value;
    compPage = 1;
    renderAnchantoSection(root, 'comparison');
  });
  rEl.querySelector<HTMLButtonElement>('#anc-page-prev')?.addEventListener('click', () => {
    if (compPage > 1) {
      compPage -= 1;
      renderAnchantoSection(root, 'comparison');
    }
  });
  rEl.querySelector<HTMLButtonElement>('#anc-page-next')?.addEventListener('click', () => {
    if (compPage < pagination.totalPages) {
      compPage += 1;
      renderAnchantoSection(root, 'comparison');
    }
  });

  rEl.querySelectorAll<HTMLElement>('[data-anc-sku-detail]').forEach((rowEl) => {
    rowEl.onclick = () => {
      const sku = rowEl.dataset.ancSkuDetail || '';
      const wh = rowEl.dataset.ancSkuWh || '';
      if (sku) void openSkuComparisonDetailModal(root, sku, wh);
    };
  });
}

async function openSkuComparisonDetailModal(root: HTMLElement, sku: string, warehouseKey?: string): Promise<void> {
  const dialog = document.createElement('dialog');
  dialog.className = 'anc-detail-dialog';
  dialog.innerHTML =
    '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">' +
    '<h2 style="margin:0;font-size:17px">Detail Perbandingan SKU: <span class="mono">' + esc(sku) + '</span></h2>' +
    '<button type="button" class="btn btn-sm" data-anc-close>Tutup</button></div>' +
    '<p class="muted">Memuat detail SKU dan riwayat snapshot…</p>';
  root.append(dialog);
  dialog.onclose = () => dialog.remove();
  dialog.querySelector<HTMLButtonElement>('[data-anc-close]')!.onclick = () => dialog.close();
  dialog.showModal();

  try {
    const res = await fetchAnchantoSkuDetail(sku, {
      snapshotId: selectedSnapshotId || undefined,
      quantityType: selectedQuantityTypeOverride || undefined,
      warehouse: warehouseKey || undefined,
    });
    const first = res.currentRows[0];
    dialog.innerHTML =
      '<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;margin-bottom:10px">' +
      '<div><h2 style="margin:0;font-size:17px">Detail SKU <span class="mono">' + esc(res.sku) + '</span></h2>' +
      '<div class="muted" style="font-size:12.5px">' + esc(first?.productName || '-') + ' · Jenis Qty: <strong>' + esc(ANCHANTO_QUANTITY_TYPE_LABELS[res.quantityType]) + '</strong></div></div>' +
      '<button type="button" class="btn btn-sm" data-anc-close>Tutup</button></div>' +
      (first
        ? '<div class="anc-detail-grid">' +
          '<div class="anc-detail-box"><label>Stok Scarlett</label><strong>' + (first.scarlettStock !== null ? fmtNum(first.scarlettStock) : '—') + '</strong></div>' +
          '<div class="anc-detail-box"><label>Stok Anchanto (' + esc(res.quantityType) + ')</label><strong>' + (first.anchantoStock !== null ? fmtNum(first.anchantoStock) : '—') + '</strong></div>' +
          '<div class="anc-detail-box"><label>Selisih</label><strong>' + diffCellHtml(first.difference) + '</strong></div>' +
          '<div class="anc-detail-box"><label>Status</label><strong>' + compStatusBadge(first.status) + '</strong></div>' +
          '</div>' +
          '<div class="anc-detail-grid">' +
          '<div class="anc-detail-box"><label>On Hand</label><strong>' + (first.anchantoOnHand !== null ? fmtNum(first.anchantoOnHand) : '—') + '</strong></div>' +
          '<div class="anc-detail-box"><label>Available (ATP)</label><strong>' + (first.anchantoAvailable !== null ? fmtNum(first.anchantoAvailable) : '—') + '</strong></div>' +
          '<div class="anc-detail-box"><label>Reserved</label><strong>' + (first.anchantoReserved !== null ? fmtNum(first.anchantoReserved) : '—') + '</strong></div>' +
          '<div class="anc-detail-box"><label>Inbound</label><strong>' + (first.anchantoInbound !== null ? fmtNum(first.anchantoInbound) : '—') + '</strong></div>' +
          '</div>'
        : '') +
      '<h3 style="margin:14px 0 6px;font-size:14px">Rincian per Warehouse</h3>' +
      '<div class="table-wrap"><table><thead><tr><th>Warehouse</th><th class="right">Scarlett</th><th class="right">Anchanto</th><th class="right">Selisih</th><th>Status</th><th>Waktu Ambil</th></tr></thead><tbody>' +
      (res.currentRows.length
        ? res.currentRows
            .map(
              (r) =>
                '<tr><td>' +
                esc(r.warehouseLabel) +
                (r.scarlettBreakdown && r.scarlettBreakdown.length
                  ? '<div class="muted" style="font-size:11px">' +
                    r.scarlettBreakdown.map((b) => esc(b.warehouseName) + ': ' + fmtNum(b.qty)).join(' · ') +
                    '</div>'
                  : '') +
                '</td><td class="right num">' +
                (r.scarlettStock !== null ? fmtNum(r.scarlettStock) : '—') +
                '</td><td class="right num">' +
                (r.anchantoStock !== null ? fmtNum(r.anchantoStock) : '—') +
                '</td><td class="right num">' +
                diffCellHtml(r.difference) +
                '</td><td>' +
                compStatusBadge(r.status) +
                '</td><td class="mono" style="font-size:11.5px">' +
                esc(fmtWib(r.syncTimestamp)) +
                '</td></tr>'
            )
            .join('')
        : '<tr><td colspan="6" class="muted" style="text-align:center">Tidak ada data.</td></tr>') +
      '</tbody></table></div>' +
      '<h3 style="margin:14px 0 6px;font-size:14px">Riwayat Perubahan Snapshot Anchanto</h3>' +
      '<div class="table-wrap"><table><thead><tr><th>Waktu Snapshot</th><th>Warehouse</th><th class="right">On Hand</th><th class="right">Available</th><th class="right">Reserved</th><th class="right">Inbound</th></tr></thead><tbody>' +
      (res.history.length
        ? res.history
            .map(
              (h) =>
                '<tr><td class="mono" style="font-size:11.5px">' +
                esc(fmtWib(h.capturedAt)) +
                '</td><td>' +
                esc(h.warehouseName) +
                '</td><td class="right num">' +
                (h.onHandQty !== null ? fmtNum(h.onHandQty) : '—') +
                '</td><td class="right num">' +
                (h.availableQty !== null ? fmtNum(h.availableQty) : '—') +
                '</td><td class="right num">' +
                (h.reservedQty !== null ? fmtNum(h.reservedQty) : '—') +
                '</td><td class="right num">' +
                (h.inboundQty !== null ? fmtNum(h.inboundQty) : '—') +
                '</td></tr>'
            )
            .join('')
        : '<tr><td colspan="6" class="muted" style="text-align:center;padding:16px">Belum ada histori snapshot Anchanto untuk SKU ini.</td></tr>') +
      '</tbody></table></div>';
    dialog.querySelector<HTMLButtonElement>('[data-anc-close]')!.onclick = () => dialog.close();
  } catch (err) {
    dialog.innerHTML =
      '<h2 style="margin:0 0 8px;font-size:17px">Detail SKU ' + esc(sku) + '</h2>' +
      '<div class="inline-alert warn">' + esc(err instanceof Error ? err.message : 'Gagal memuat detail SKU.') + '</div>' +
      '<div style="display:flex;justify-content:flex-end;margin-top:12px"><button type="button" class="btn" data-anc-close>Tutup</button></div>';
    dialog.querySelector<HTMLButtonElement>('[data-anc-close]')!.onclick = () => dialog.close();
  }
}

// =========================================================================
// PAGE 4: SYNC HISTORY
// =========================================================================
async function loadAndPaintHistory(root: HTMLElement, seq: number): Promise<void> {
  let data: { page: number; limit: number; total: number; totalPages: number; jobs: AnchantoSyncJobDTO[] };
  try {
    data = await fetchAnchantoJobs({ page: historyPage, limit: 20, status: historyStatusFilter });
  } catch (err) {
    if (seq !== renderSeq) return;
    root.innerHTML =
      pageHeaderHtml('Sync History', 'Riwayat sinkronisasi dan snapshot historis Anchanto.') +
      '<div class="card"><div class="inline-alert warn">' +
      esc(err instanceof Error ? err.message : 'Gagal memuat riwayat sinkronisasi.') +
      '</div></div>';
    return;
  }
  if (seq !== renderSeq) return;

  let html = pageHeaderHtml(
    'Sync History',
    'Telusuri riwayat sinkronisasi Anchanto, durasi, error, dan buka kembali snapshot historis untuk perbandingan ulang.',
    '<button type="button" class="btn btn-primary btn-sm" id="anc-hist-sync-btn">Sync Now</button>'
  );

  html +=
    '<div class="card">' +
    '<div class="toolbar">' +
    '<select id="anc-hist-status" class="input filter-select">' +
    '<option value="ALL"' + (historyStatusFilter === 'ALL' ? ' selected' : '') + '>Semua Status</option>' +
    '<option value="COMPLETED"' + (historyStatusFilter === 'COMPLETED' ? ' selected' : '') + '>Success (Completed)</option>' +
    '<option value="RUNNING"' + (historyStatusFilter === 'RUNNING' ? ' selected' : '') + '>Running</option>' +
    '<option value="QUEUED"' + (historyStatusFilter === 'QUEUED' ? ' selected' : '') + '>Queued</option>' +
    '<option value="WAITING_INTERVENTION"' + (historyStatusFilter === 'WAITING_INTERVENTION' ? ' selected' : '') + '>Perlu Intervensi</option>' +
    '<option value="FAILED"' + (historyStatusFilter === 'FAILED' ? ' selected' : '') + '>Failed</option>' +
    '</select>' +
    '<button type="button" class="btn btn-sm" id="anc-hist-refresh">Refresh</button>' +
    '</div>' +
    '<div class="table-wrap"><table><thead><tr>' +
    '<th>Sync ID</th><th>Waktu</th><th>Tipe</th><th>Status</th><th class="right">Durasi</th><th class="right">SKU</th><th class="right">Warehouse</th><th class="right">Records</th><th>Error / Catatan</th><th class="right">Aksi</th>' +
    '</tr></thead><tbody>' +
    (data.jobs.length
      ? data.jobs
          .map(
            (j) =>
              '<tr><td class="mono" style="font-size:11.5px">' +
              esc(j.id) +
              '</td><td class="mono" style="font-size:11.5px">' +
              esc(fmtWib(j.createdAt)) +
              '</td><td>' +
              esc(j.jobType) +
              '</td><td>' +
              jobStatusBadge(j.status) +
              '</td><td class="right num">' +
              esc(fmtDuration(j.durationMs)) +
              '</td><td class="right num">' +
              fmtNum(j.totalSkus) +
              '</td><td class="right num">' +
              fmtNum(j.totalWarehouses) +
              '</td><td class="right num">' +
              fmtNum(j.totalRecords) +
              '</td><td style="font-size:12px;max-width:240px">' +
              (j.errorMessage ? '<span style="color:var(--err-text)">' + esc(j.errorMessage) + '</span>' : '<span class="muted">—</span>') +
              '</td><td class="right" style="white-space:nowrap">' +
              (j.snapshotId && j.status === 'COMPLETED'
                ? '<button type="button" class="btn btn-sm btn-primary" data-anc-open-snap="' + esc(j.snapshotId) + '">Bandingkan</button>'
                : j.status === 'QUEUED' || j.status === 'RUNNING' || j.status === 'WAITING_INTERVENTION'
                  ? '<button type="button" class="btn btn-sm btn-danger" data-anc-hist-cancel="' + esc(j.id) + '">Batalkan</button>'
                  : '—') +
              '</td></tr>'
          )
          .join('')
      : '<tr><td colspan="10" class="muted" style="text-align:center;padding:24px">Belum ada riwayat sinkronisasi Anchanto.</td></tr>') +
    '</tbody></table></div>' +
    '<div class="anc-pagination">' +
    '<span class="muted">Halaman ' + data.page + ' dari ' + data.totalPages + ' (' + fmtNum(data.total) + ' riwayat)</span>' +
    '<div style="display:flex;gap:6px">' +
    '<button type="button" class="btn btn-sm" id="anc-hist-prev"' + (data.page <= 1 ? ' disabled' : '') + '>Sebelumnya</button>' +
    '<button type="button" class="btn btn-sm" id="anc-hist-next"' + (data.page >= data.totalPages ? ' disabled' : '') + '>Berikutnya</button>' +
    '</div></div></div>';

  root.innerHTML = html;

  const rEl = root as HTMLElement;
  rEl.querySelector<HTMLButtonElement>('#anc-hist-refresh')!.onclick = () => renderAnchantoSection(root, 'history');
  rEl.querySelector<HTMLSelectElement>('#anc-hist-status')!.onchange = (ev) => {
    historyStatusFilter = (ev.target as HTMLSelectElement).value;
    historyPage = 1;
    renderAnchantoSection(root, 'history');
  };
  rEl.querySelector<HTMLButtonElement>('#anc-hist-sync-btn')!.onclick = async () => {
    try {
      const res = await triggerAnchantoSync({});
      showToast(res.message, res.workerOnline ? 'ok' : 'warn');
      renderAnchantoSection(root, 'history');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Gagal memulai sinkronisasi.', 'err');
    }
  };
  rEl.querySelector<HTMLButtonElement>('#anc-hist-prev')?.addEventListener('click', () => {
    if (historyPage > 1) {
      historyPage -= 1;
      renderAnchantoSection(root, 'history');
    }
  });
  rEl.querySelector<HTMLButtonElement>('#anc-hist-next')?.addEventListener('click', () => {
    if (historyPage < data.totalPages) {
      historyPage += 1;
      renderAnchantoSection(root, 'history');
    }
  });
  rEl.querySelectorAll<HTMLButtonElement>('[data-anc-open-snap]').forEach((btn) => {
    btn.onclick = () => {
      selectedSnapshotId = btn.dataset.ancOpenSnap || '';
      activeCompSubtab = 'dashboard';
      compPage = 1;
      appState.currentTab = 'anc_comparison';
      renderApp();
    };
  });
  rEl.querySelectorAll<HTMLButtonElement>('[data-anc-hist-cancel]').forEach((btn) => {
    btn.onclick = async () => {
      try {
        await cancelAnchantoJob(btn.dataset.ancHistCancel || '');
        showToast('Job dibatalkan.', 'ok');
        renderAnchantoSection(root, 'history');
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Gagal membatalkan job.', 'err');
      }
    };
  });
}

// =========================================================================
// PAGE 5: COMPARISON REPORTS
// =========================================================================
async function loadAndPaintReports(root: HTMLElement, seq: number): Promise<void> {
  let data: AnchantoReportsResponse;
  try {
    data = await fetchAnchantoReports({
      snapshotId: selectedSnapshotId || undefined,
      quantityType: selectedQuantityTypeOverride || undefined,
    });
  } catch (err) {
    if (seq !== renderSeq) return;
    root.innerHTML =
      pageHeaderHtml('Comparison Reports', 'Laporan analitik Inventory Control Scarlett × Anchanto.') +
      '<div class="card"><div class="inline-alert warn">' +
      esc(err instanceof Error ? err.message : 'Gagal memuat laporan perbandingan.') +
      '</div></div>';
    return;
  }
  if (seq !== renderSeq) return;

  const { reports, kpi } = data;
  let html = pageHeaderHtml(
    'Comparison Reports',
    'Laporan analitik selisih stok berulang, SKU eksklusif, performa warehouse, tren akurasi, dan perubahan antarperiode.',
    '<button type="button" class="btn btn-primary btn-sm" id="anc-rep-export-btn">' + iconSvg('download') + '<span>Export Multi-Sheet Excel</span></button>'
  );

  html +=
    '<div class="anc-kpi-grid">' +
    '<div class="anc-kpi-card is-ok"><div class="anc-kpi-label">Stock Accuracy</div><div class="anc-kpi-value">' + kpi.stockAccuracyPct.toFixed(2) + '%</div><div class="anc-kpi-sub">Jenis Qty: ' + esc(data.quantityType) + '</div></div>' +
    '<div class="anc-kpi-card is-warn"><div class="anc-kpi-label">SKU Berulang Selisih</div><div class="anc-kpi-value">' + fmtNum(reports.recurringDiscrepancies.length) + '</div><div class="anc-kpi-sub">Perlu audit root cause</div></div>' +
    '<div class="anc-kpi-card is-info"><div class="anc-kpi-label">Only Scarlett</div><div class="anc-kpi-value">' + fmtNum(reports.onlyScarlett.length) + '</div><div class="anc-kpi-sub">Belum terdaftar di Anchanto</div></div>' +
    '<div class="anc-kpi-card is-err"><div class="anc-kpi-label">Only Anchanto</div><div class="anc-kpi-value">' + fmtNum(reports.onlyAnchanto.length) + '</div><div class="anc-kpi-sub">Belum terdaftar di Scarlett</div></div>' +
    '</div>';

  // Section 1: Recurring Discrepancies
  html +=
    '<div class="card" style="margin-bottom:14px">' +
    '<h3 class="card-title" style="margin:0 0 10px">SKU Berulang Kali Mengalami Selisih</h3>' +
    '<div class="table-wrap"><table><thead><tr><th>SKU</th><th>Product Name</th><th>Warehouse</th><th class="right">Frekuensi</th><th class="right">Scarlett</th><th class="right">Anchanto</th><th class="right">Selisih Terbaru</th><th>Status</th></tr></thead><tbody>' +
    (reports.recurringDiscrepancies.length
      ? reports.recurringDiscrepancies
          .slice(0, 25)
          .map(
            (r) =>
              '<tr><td class="mono"><strong>' +
              esc(r.sku) +
              '</strong></td><td>' +
              esc(r.productName) +
              '</td><td>' +
              esc(r.warehouseLabel) +
              '</td><td class="right num"><strong>' +
              r.occurrenceCount +
              '/' +
              r.totalSnapshotsChecked +
              '</strong></td><td class="right num">' +
              (r.latestScarlett !== null ? fmtNum(r.latestScarlett) : '—') +
              '</td><td class="right num">' +
              (r.latestAnchanto !== null ? fmtNum(r.latestAnchanto) : '—') +
              '</td><td class="right num">' +
              diffCellHtml(r.latestDiff) +
              '</td><td>' +
              compStatusBadge(r.latestStatus) +
              '</td></tr>'
          )
          .join('')
      : '<tr><td colspan="8" class="muted" style="text-align:center;padding:18px">Belum ada SKU dengan selisih berulang.</td></tr>') +
    '</tbody></table></div></div>';

  // Section 2: Period-over-Period Changes + Highest Discrepancy Warehouses
  html += '<div class="anc-charts-grid">';
  html +=
    '<div class="card">' +
    '<h3 class="card-title" style="margin:0 0 10px">Perubahan Selisih Antarperiode</h3>' +
    '<div class="table-wrap"><table><thead><tr><th>SKU</th><th>Warehouse</th><th class="right">Selisih Lama</th><th class="right">Selisih Baru</th><th class="right">Delta</th></tr></thead><tbody>' +
    (reports.periodChanges.length
      ? reports.periodChanges
          .slice(0, 20)
          .map(
            (p) =>
              '<tr><td class="mono"><strong>' +
              esc(p.sku) +
              '</strong></td><td>' +
              esc(p.warehouseLabel) +
              '</td><td class="right num">' +
              diffCellHtml(p.previousDiff) +
              '</td><td class="right num">' +
              diffCellHtml(p.currentDiff) +
              '</td><td class="right num">' +
              diffCellHtml(p.diffDelta) +
              '</td></tr>'
          )
          .join('')
      : '<tr><td colspan="5" class="muted" style="text-align:center;padding:18px">Membutuhkan minimal 2 snapshot tersimpan untuk membandingkan antarperiode.</td></tr>') +
    '</tbody></table></div></div>';

  html +=
    '<div class="card">' +
    '<h3 class="card-title" style="margin:0 0 10px">Warehouse dengan Discrepancy Tertinggi</h3>' +
    '<div class="table-wrap"><table><thead><tr><th>Warehouse</th><th class="right">Discrepancy</th><th class="right">Positif (+)</th><th class="right">Negatif (-)</th><th class="right">Akurasi</th></tr></thead><tbody>' +
    (reports.warehouseDiscrepancies.length
      ? reports.warehouseDiscrepancies
          .map(
            (w) =>
              '<tr><td><strong>' +
              esc(w.warehouseLabel) +
              '</strong></td><td class="right num"><strong>' +
              fmtNum(w.discrepancyCount) +
              '</strong></td><td class="right num anc-diff-pos">+' +
              fmtNum(w.positiveDiff) +
              '</td><td class="right num anc-diff-neg">' +
              fmtNum(w.negativeDiff) +
              '</td><td class="right num">' +
              w.accuracyPct.toFixed(1) +
              '%</td></tr>'
          )
          .join('')
      : '<tr><td colspan="5" class="muted" style="text-align:center;padding:18px">Belum ada data warehouse.</td></tr>') +
    '</tbody></table></div></div>';
  html += '</div>';

  root.innerHTML = html;

  (root as HTMLElement).querySelector<HTMLButtonElement>('#anc-rep-export-btn')!.onclick = () => {
    if (typeof XLSX === 'undefined') {
      showToast('Library Excel belum siap.', 'warn');
      return;
    }
    const book = XLSX.utils.book_new();
    const add = (name: string, hdr: string[], rows: unknown[][]) => {
      const ws = XLSX.utils.aoa_to_sheet([hdr, ...rows]);
      XLSX.utils.book_append_sheet(book, ws, name);
    };
    add(
      'Top Selisih',
      ['SKU', 'Product Name', 'Warehouse', 'Scarlett', 'Anchanto', 'Difference', 'Status'],
      reports.topDiscrepancies.map((r) => [r.sku, r.productName, r.warehouseLabel, r.scarlettStock ?? '', r.anchantoStock ?? '', r.difference ?? '', r.status])
    );
    add(
      'Selisih Berulang',
      ['SKU', 'Product Name', 'Warehouse', 'Frekuensi', 'Total Snapshot', 'Scarlett', 'Anchanto', 'Selisih'],
      reports.recurringDiscrepancies.map((r) => [r.sku, r.productName, r.warehouseLabel, r.occurrenceCount, r.totalSnapshotsChecked, r.latestScarlett ?? '', r.latestAnchanto ?? '', r.latestDiff ?? ''])
    );
    add(
      'Only Scarlett',
      ['SKU', 'Product Name', 'Warehouse', 'Scarlett Stock'],
      reports.onlyScarlett.map((r) => [r.sku, r.productName, r.warehouseLabel, r.scarlettStock ?? ''])
    );
    add(
      'Only Anchanto',
      ['SKU', 'Product Name', 'Warehouse', 'Anchanto Stock'],
      reports.onlyAnchanto.map((r) => [r.sku, r.productName, r.warehouseLabel, r.anchantoStock ?? ''])
    );
    add(
      'Warehouse Discrepancy',
      ['Warehouse', 'Total SKU', 'Match', 'Discrepancy', 'Positive Diff', 'Negative Diff', 'Accuracy %'],
      reports.warehouseDiscrepancies.map((w) => [w.warehouseLabel, w.totalSku, w.matchCount, w.discrepancyCount, w.positiveDiff, w.negativeDiff, w.accuracyPct])
    );
    add(
      'Tren Akurasi',
      ['Snapshot ID', 'Captured At', 'Accuracy %', 'Compared', 'Match', 'Discrepancy'],
      reports.accuracyTrend.map((t) => [t.snapshotId, t.capturedAt, t.accuracyPct, t.totalCompared, t.totalMatch, t.totalDiscrepancy])
    );
    XLSX.writeFile(book, 'Anchanto-Comparison-Reports-' + todayISO() + '.xlsx');
    showToast('Laporan analitik multi-sheet berhasil diunduh.', 'ok');
  };
}

// =========================================================================
// PAGE 6: INTEGRATION SETTINGS
// =========================================================================
async function loadAndPaintSettings(root: HTMLElement, seq: number): Promise<void> {
  let data: AnchantoSettingsResponse;
  try {
    data = await fetchAnchantoSettings();
  } catch (err) {
    if (seq !== renderSeq) return;
    root.innerHTML =
      pageHeaderHtml('Integration Settings', 'Konfigurasi jenis stok Anchanto, mapping warehouse, dan jadwal sinkronisasi.') +
      '<div class="card"><div class="inline-alert warn">' +
      esc(err instanceof Error ? err.message : 'Gagal memuat pengaturan integrasi.') +
      '</div></div>';
    return;
  }
  if (seq !== renderSeq) return;

  const { settings, scarlettWarehouses, discoveredAnchantoWarehouses } = data;
  const workingMappings: WarehouseMappingRule[] = settings.warehouseMappings.length
    ? settings.warehouseMappings.map((m) => ({ ...m }))
    : [];

  function paintSettingsForm() {
    let html = pageHeaderHtml(
      'Integration Settings',
      'Atur jenis stok Anchanto yang dibandingkan, pemetaan gudang Scarlett ↔ Anchanto, jadwal sinkronisasi otomatis, dan selector opsional.'
    );

    html +=
      '<form id="anc-settings-form">' +
      '<div class="card" style="margin-bottom:14px">' +
      '<h3 class="card-title" style="margin:0 0 10px">1. Pemilihan Jenis Quantity Anchanto</h3>' +
      '<p class="muted" style="margin:0 0 10px;font-size:12.5px"><strong>Penting (Mapping Anchanto WMS):</strong> <strong>On Hand Stock</strong> = <code>Usable</code> (stok fisik layak jual di gudang), <strong>Available Stock</strong> = <code>ATP</code> (siap jual setelah dikurangi Picking/Problem Order/Blocked), <strong>Reserved Stock</strong> = alokasi (<code>Usable − ATP</code>), dan <strong>Inbound Stock</strong> = <code>Incoming</code>. Pilih jenis stok yang sesuai SOP perbandingan.</p>' +
      '<div class="form-grid">' +
      '<label class="field span-2">Jenis Stok Anchanto untuk Perbandingan *' +
      '<select id="anc-set-qty" class="input">' +
      (['on_hand', 'available', 'reserved', 'inbound'] as AnchantoQuantityType[])
        .map(
          (qt) =>
            '<option value="' + qt + '"' + (settings.quantityType === qt ? ' selected' : '') + '>' + esc(ANCHANTO_QUANTITY_TYPE_LABELS[qt]) + '</option>'
        )
        .join('') +
      '</select></label>' +
      '</div></div>';

    // Warehouse Mapping Card
    html +=
      '<div class="card" style="margin-bottom:14px">' +
      '<div class="card-header"><div><h3 class="card-title">2. Pemetaan Warehouse (Anchanto ↔ Scarlett)</h3>' +
      '<p class="muted" style="margin:2px 0 0;font-size:12.5px">Anchanto WMS menyimpan stok dalam 1 gudang gabungan (<code>Scarlett Warehouse</code>). Pilih <strong>Semua Gudang Scarlett (Gabungan Total)</strong> untuk membandingkan total gabungan seluruh gudang Scarlett (GUDANG BARU + GP1 + lainnya), atau pilih 1 gudang tertentu (bisa juga tambah beberapa baris untuk menggabungkan gudang tertentu saja).</p></div>' +
      '<button type="button" class="btn btn-sm" id="anc-add-map-btn">+ Tambah Mapping</button></div>' +
      '<datalist id="anc-discovered-wh">' +
      Array.from(new Set(['Scarlett Warehouse', ...discoveredAnchantoWarehouses]))
        .map((w) => '<option value="' + esc(w) + '">')
        .join('') +
      '</datalist>' +
      '<div class="table-wrap"><table><thead><tr><th>Nama Warehouse di Anchanto *</th><th>Gudang Scarlett Warehouse *</th><th style="width:90px">Aktif</th><th class="right" style="width:70px">Hapus</th></tr></thead><tbody>' +
      (workingMappings.length
        ? workingMappings
            .map(
              (m, idx) =>
                '<tr><td><input class="input" list="anc-discovered-wh" data-map-anc="' +
                idx +
                '" value="' +
                esc(m.anchantoWarehouse) +
                '" placeholder="Mis. Scarlett Warehouse" required /></td>' +
                '<td><select class="input" data-map-sc="' +
                idx +
                '">' +
                '<option value="ALL_SCARLETT"' +
                (m.scarlettWarehouseId === 'ALL_SCARLETT' ? ' selected' : '') +
                '>Semua Gudang Scarlett (Gabungan Total)</option>' +
                scarlettWarehouses
                  .map(
                    (sw) =>
                      '<option value="' +
                      esc(sw.id) +
                      '"' +
                      (sw.id === m.scarlettWarehouseId ? ' selected' : '') +
                      '>' +
                      esc(sw.nama) +
                      ' (' +
                      esc(sw.id) +
                      ')</option>'
                  )
                  .join('') +
                '</select></td>' +
                '<td><input type="checkbox" data-map-en="' + idx + '"' + (m.enabled !== false ? ' checked' : '') + ' /></td>' +
                '<td class="right"><button type="button" class="btn btn-sm btn-danger" data-map-del="' + idx + '">×</button></td></tr>'
            )
            .join('')
        : '<tr><td colspan="4" class="muted" style="text-align:center;padding:16px">Belum ada mapping manual. Saat Anchanto memiliki 1 gudang gabungan (<code>Scarlett Warehouse</code>), sistem otomatis membandingkannya dengan <strong>Semua Gudang Scarlett (Gabungan Total)</strong>. Tambahkan mapping manual di sini bila ingin membandingkan ke 1 gudang spesifik saja.</td></tr>') +
      '</tbody></table></div></div>';

    // Scheduled Sync Card
    html +=
      '<div class="card" style="margin-bottom:14px">' +
      '<h3 class="card-title" style="margin:0 0 10px">3. Scheduled Sync, Retry &amp; Timeout</h3>' +
      '<div class="form-grid">' +
      '<label class="field span-2" style="flex-direction:row;align-items:center;gap:8px;cursor:pointer">' +
      '<input id="anc-set-sched-en" type="checkbox"' + (settings.scheduleEnabled ? ' checked' : '') + ' />' +
      '<span><strong>Aktifkan Scheduled Sync Otomatis</strong> (dieksekusi oleh Playwright Worker sesuai jadwal)</span></label>' +
      '<label class="field">Interval Jadwal' +
      '<select id="anc-set-preset" class="input">' +
      '<option value="every_1h"' + (settings.schedulePreset === 'every_1h' ? ' selected' : '') + '>Setiap 1 jam</option>' +
      '<option value="every_3h"' + (settings.schedulePreset === 'every_3h' ? ' selected' : '') + '>Setiap 3 jam</option>' +
      '<option value="every_6h"' + (settings.schedulePreset === 'every_6h' ? ' selected' : '') + '>Setiap 6 jam</option>' +
      '<option value="every_12h"' + (settings.schedulePreset === 'every_12h' ? ' selected' : '') + '>Setiap 12 jam</option>' +
      '<option value="daily"' + (settings.schedulePreset === 'daily' ? ' selected' : '') + '>Setiap hari (24 jam)</option>' +
      '<option value="custom"' + (settings.schedulePreset === 'custom' ? ' selected' : '') + '>Custom Interval (menit)</option>' +
      '</select></label>' +
      '<label class="field">Custom Interval (menit, min. 15)' +
      '<input id="anc-set-custom-min" type="number" min="15" max="10080" class="input num" value="' + esc(String(settings.customIntervalMinutes || 360)) + '" /></label>' +
      '<label class="field">Automatic Retry (0–5 kali)' +
      '<input id="anc-set-retries" type="number" min="0" max="5" class="input num" value="' + esc(String(settings.maxRetries ?? 2)) + '" /></label>' +
      '<label class="field">Job Timeout (detik, 60–1800)' +
      '<input id="anc-set-timeout" type="number" min="60" max="1800" class="input num" value="' + esc(String(settings.jobTimeoutSeconds || 300)) + '" /></label>' +
      '</div>' +
      '<p class="muted" style="margin:8px 0 0;font-size:12px">Jadwal Sync Berikutnya: <strong>' + esc(fmtWib(settings.nextSyncAt)) + '</strong></p>' +
      '</div>';

    // Advanced selector overrides
    html +=
      '<div class="card" style="margin-bottom:14px">' +
      '<details><summary style="cursor:pointer;font-weight:700;font-size:13.5px">4. Pengaturan Lanjutan: Selector Overrides Playwright (Opsional)</summary>' +
      '<p class="muted" style="margin:8px 0;font-size:12px">Jika halaman portal Anchanto tenant Anda menggunakan selector HTML khusus, masukkan pasangan JSON key-value (mis. <code>{"inventoryUrlPath":"/inventory","nextPageButton":".next-btn"}</code>).</p>' +
      '<textarea id="anc-set-selectors" class="input mono" rows="4" style="font-size:12px">' +
      esc(JSON.stringify(settings.selectorOverrides || {}, null, 2)) +
      '</textarea></details></div>';

    html +=
      '<div style="display:flex;justify-content:flex-end;gap:8px">' +
      '<button type="submit" class="btn btn-primary" id="anc-save-settings-btn">Simpan Pengaturan</button>' +
      '</div></form>';

    root.innerHTML = html;

    const rEl = root as HTMLElement;
    function syncMappingsFromDom() {
      workingMappings.forEach((m, idx) => {
        const aInp = rEl.querySelector<HTMLInputElement>('[data-map-anc="' + idx + '"]');
        const sSel = rEl.querySelector<HTMLSelectElement>('[data-map-sc="' + idx + '"]');
        const eChk = rEl.querySelector<HTMLInputElement>('[data-map-en="' + idx + '"]');
        if (aInp) m.anchantoWarehouse = aInp.value.trim();
        if (sSel) {
          m.scarlettWarehouseId = sSel.value;
          if (sSel.value === 'ALL_SCARLETT') {
            m.scarlettWarehouseName = 'Semua Gudang Scarlett (Gabungan Total)';
          } else {
            const meta = scarlettWarehouses.find((w) => w.id === sSel.value);
            m.scarlettWarehouseName = meta?.nama || sSel.value;
          }
        }
        if (eChk) m.enabled = eChk.checked;
      });
    }

    rEl.querySelector<HTMLButtonElement>('#anc-add-map-btn')!.onclick = () => {
      syncMappingsFromDom();
      workingMappings.push({
        anchantoWarehouse: discoveredAnchantoWarehouses[0] || 'Scarlett Warehouse',
        scarlettWarehouseId: 'ALL_SCARLETT',
        scarlettWarehouseName: 'Semua Gudang Scarlett (Gabungan Total)',
        enabled: true,
      });
      paintSettingsForm();
    };

    rEl.querySelectorAll<HTMLButtonElement>('[data-map-del]').forEach((btn) => {
      btn.onclick = () => {
        syncMappingsFromDom();
        workingMappings.splice(Number(btn.dataset.mapDel), 1);
        paintSettingsForm();
      };
    });

    rEl.querySelector<HTMLFormElement>('#anc-settings-form')!.onsubmit = async (ev) => {
      ev.preventDefault();
      syncMappingsFromDom();
      let selectorOverrides: Record<string, string> = {};
      const selRaw = rEl.querySelector<HTMLTextAreaElement>('#anc-set-selectors')!.value.trim();
      if (selRaw) {
        try {
          const parsed = JSON.parse(selRaw);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('Must be JSON object');
          }
          selectorOverrides = parsed;
        } catch {
          showToast('Format JSON Selector Overrides tidak valid.', 'warn');
          return;
        }
      }

      const validMappings = workingMappings.filter((m) => m.anchantoWarehouse && m.scarlettWarehouseId);
      const saveBtn = rEl.querySelector<HTMLButtonElement>('#anc-save-settings-btn')!;
      saveBtn.disabled = true;
      try {
        const res = await saveAnchantoSettings({
          quantityType: rEl.querySelector<HTMLSelectElement>('#anc-set-qty')!.value as AnchantoQuantityType,
          warehouseMappings: validMappings,
          scheduleEnabled: rEl.querySelector<HTMLInputElement>('#anc-set-sched-en')!.checked,
          schedulePreset: rEl.querySelector<HTMLSelectElement>('#anc-set-preset')!.value as AnchantoSchedulePreset,
          customIntervalMinutes: Number(rEl.querySelector<HTMLInputElement>('#anc-set-custom-min')!.value || 360),
          maxRetries: Number(rEl.querySelector<HTMLInputElement>('#anc-set-retries')!.value || 2),
          jobTimeoutSeconds: Number(rEl.querySelector<HTMLInputElement>('#anc-set-timeout')!.value || 300),
          selectorOverrides,
        });
        showToast(res.message, 'ok');
        renderAnchantoSection(root, 'settings');
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Gagal menyimpan pengaturan.', 'err');
        saveBtn.disabled = false;
      }
    };
  }

  paintSettingsForm();
}

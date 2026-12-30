import { registerUiCacheClearer } from '../../cloudBridge.ts';
import { hasWarehouseLiveToken, isWarehouseLiveConnected } from '../../warehouseLive.ts';
import {
  broadcastLocalOvertimeRevision,
  hasRevisionChannel,
  subscribeSharedOvertimeRevision,
} from '../../warehouseRevision.ts';
import type {
  EmployeeDTO,
  MonthlyPivotReport,
  OvertimeAccessDTO,
  OvertimeDashboardDTO,
  OvertimeEmployeeRecapDTO,
  OvertimeEntryDTO,
  OvertimeTeam,
  OvertimeTeamRecapDTO,
} from '../core/overtime.ts';
import { appState } from '../state/store.ts';

export interface OvertimeSettingsDTO {
  hourlyRate: number;
  halfHourRate: number;
  revision: number;
  updatedBy: string;
  updatedAt: string;
}

export interface OvertimeAuditItem {
  id: string;
  action: string;
  entityLabel: string;
  summary: string;
  actorName: string;
  qtyDelta: number | null;
  statusLabel: string;
  before: unknown;
  after: unknown;
  overrideReason: string;
  timestampWib: string;
}

function buildHeaders(hasJsonBody = false): Record<string, string> {
  const headers: Record<string, string> = {};
  if (hasJsonBody) headers['Content-Type'] = 'application/json';
  if (appState.appAuthToken) headers['X-App-Auth'] = appState.appAuthToken;
  if (appState.pinSessionToken) headers['X-Pin-Token'] = appState.pinSessionToken;
  return headers;
}

export class OvertimeApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'include',
    cache: 'no-store',
    ...init,
    headers: {
      ...buildHeaders(Boolean(init?.body)),
      ...((init?.headers as Record<string, string>) || {}),
    },
  });
  let body: any = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (!res.ok) {
    const statusFallback: Record<number, string> = {
      400: 'Data input tidak valid. Periksa kembali kolom yang diisi.',
      401: 'Sesi login belum aktif atau sudah berakhir. Silakan login ulang.',
      403: 'Akses ditolak. Fitur ini hanya dapat digunakan oleh Super Admin.',
      404: 'Data karyawan atau transaksi tidak ditemukan.',
      409: 'Data duplikat atau terjadi konflik dengan data yang sudah ada.',
      503: 'Koneksi ke database sedang bermasalah. Coba beberapa saat lagi.',
      500: 'Terjadi kesalahan internal server saat memproses permintaan.',
    };
    const msg =
      (body && typeof body.error === 'string' && body.error.trim()) ||
      statusFallback[res.status] ||
      `Permintaan gagal (HTTP ${res.status}).`;
    throw new OvertimeApiError(msg, res.status);
  }
  return body as T;
}

function toQuery(params: Record<string, string | number | boolean | undefined | null>): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    qs.set(k, String(v));
  }
  const s = qs.toString();
  return s ? `?${s}` : '';
}

// Session-scoped cache & in-flight deduplication for /api/overtime/access (prevents 19+ redundant calls on tab switching).
const ACCESS_CACHE_TTL_MS = 5 * 60 * 1000;
let cachedAccess: { scope: string; expiresAt: number; data: OvertimeAccessDTO } | null = null;
let inflightAccess: { scope: string; promise: Promise<OvertimeAccessDTO> } | null = null;

function currentAccessScope(): string {
  return `${appState.appAuthToken || 'cookie'}|${appState.pinSessionToken || 'nopin'}`;
}

export function clearOvertimeAccessCache(): void {
  cachedAccess = null;
  inflightAccess = null;
}

registerUiCacheClearer(clearOvertimeAccessCache);

export function fetchOvertimeAccess(signal?: AbortSignal, forceRefresh = false): Promise<OvertimeAccessDTO> {
  const scope = currentAccessScope();
  if (!forceRefresh && cachedAccess && cachedAccess.scope === scope && Date.now() < cachedAccess.expiresAt) {
    return Promise.resolve({ ...cachedAccess.data });
  }
  if (!forceRefresh && inflightAccess && inflightAccess.scope === scope) {
    return inflightAccess.promise;
  }
  const p = requestJson<OvertimeAccessDTO>('/api/overtime/access', { signal })
    .then((data) => {
      cachedAccess = { scope, expiresAt: Date.now() + ACCESS_CACHE_TTL_MS, data };
      if (data.revision) broadcastLocalOvertimeRevision(data.revision);
      return data;
    })
    .finally(() => {
      if (inflightAccess?.promise === p) inflightAccess = null;
    });
  inflightAccess = { scope, promise: p };
  return p;
}

export function fetchOvertimeDashboard(
  params: { from: string; to: string; team?: string; site?: string },
  signal?: AbortSignal
): Promise<OvertimeDashboardDTO> {
  return requestJson<OvertimeDashboardDTO>('/api/overtime/dashboard' + toQuery(params), { signal });
}

export function fetchOvertimeEntries(
  params: {
    page?: number;
    limit?: number;
    from?: string;
    to?: string;
    team?: string;
    site?: string;
    employeePk?: string;
    q?: string;
    sortBy?: string;
    sortDir?: string;
  },
  signal?: AbortSignal
): Promise<{
  revision: number;
  page: number;
  limit: number;
  totalItems: number;
  totalPages: number;
  filteredHours: number;
  filteredAmount: number;
  items: OvertimeEntryDTO[];
}> {
  return requestJson('/api/overtime/entries' + toQuery(params), { signal });
}

export function createOvertimeBatch(payload: {
  overtimeDate: string;
  team?: OvertimeTeam;
  activity?: string;
  notes?: string;
  idempotencyKey: string;
  items: Array<{
    employeePk: string;
    hours: number;
    activity?: string;
    notes?: string;
    overtimeDate?: string;
  }>;
}): Promise<{
  ok: boolean;
  revision: number;
  createdCount: number;
  duplicatesSkipped: number;
  items: OvertimeEntryDTO[];
}> {
  return requestJson('/api/overtime/entries/batch', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function setOvertimeInputDone(id: string, done: boolean, updatedAt: string): Promise<{item: OvertimeEntryDTO}> {
  return requestJson(`/api/overtime/entries/${encodeURIComponent(id)}/input-done`, {
    method: 'PUT', body: JSON.stringify({done, updatedAt}),
  });
}

export function updateOvertimeEntry(
  id: string,
  payload: {
    overtimeDate?: string;
    hours?: number;
    activity?: string;
    notes?: string;
    overrideReason?: string;
  }
): Promise<{ ok: boolean; revision: number; item: OvertimeEntryDTO }> {
  return requestJson(`/api/overtime/entries/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export function deleteOvertimeEntry(id: string, reason?: string): Promise<{ ok: boolean; revision: number }> {
  return requestJson(`/api/overtime/entries/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    body: JSON.stringify({ reason: reason || '' }),
  });
}

export function fetchEmployeeRecap(
  params: { from: string; to: string; team?: string; q?: string },
  signal?: AbortSignal
): Promise<{
  revision: number;
  from: string;
  to: string;
  grandTotalHours: number;
  grandTotalAmount: number;
  items: OvertimeEmployeeRecapDTO[];
}> {
  return requestJson('/api/overtime/rekap/karyawan' + toQuery(params), { signal });
}

export function fetchTeamRecap(
  params: { from: string; to: string },
  signal?: AbortSignal
): Promise<{
  revision: number;
  from: string;
  to: string;
  grandTotalHours: number;
  grandTotalAmount: number;
  items: OvertimeTeamRecapDTO[];
}> {
  return requestJson('/api/overtime/rekap/tim' + toQuery(params), { signal });
}

export function fetchMonthlyOvertimeReport(
  params: { month: string; team?: string; site?: string },
  signal?: AbortSignal
): Promise<{
  revision: number;
  month: string;
  sites: string[];
  pivot: MonthlyPivotReport;
  entries: OvertimeEntryDTO[];
}> {
  return requestJson('/api/overtime/report/monthly' + toQuery(params), { signal });
}

export function fetchOvertimeEmployees(
  params?: { team?: string; status?: string; q?: string },
  signal?: AbortSignal
): Promise<{ revision: number; items: EmployeeDTO[] }> {
  return requestJson('/api/overtime/employees' + toQuery(params || {}), { signal });
}

export function createOvertimeEmployee(payload: {
  employeeId?: string;
  autoGenerateId?: boolean;
  fullName: string;
  position?: string;
  site?: string;
  team: OvertimeTeam;
}): Promise<{ ok: boolean; revision: number; item: EmployeeDTO }> {
  return requestJson('/api/overtime/employees', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function updateOvertimeEmployee(
  id: string,
  payload: Partial<{
    employeeId: string;
    fullName: string;
    position: string;
    site: string;
    team: OvertimeTeam;
    status: 'active' | 'inactive';
  }>
): Promise<{ ok: boolean; revision: number; item: EmployeeDTO }> {
  return requestJson(`/api/overtime/employees/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export function deactivateOvertimeEmployee(id: string): Promise<{ ok: boolean; revision: number }> {
  return requestJson(`/api/overtime/employees/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

export function importOvertimeEmployees(
  rows: Array<{ employeeId: string; fullName: string; position?: string; site?: string; team: string }>
): Promise<{ ok: boolean; revision: number; inserted: number; updated: number; skipped: number }> {
  return requestJson('/api/overtime/employees/import', {
    method: 'POST',
    body: JSON.stringify({ rows }),
  });
}

export function fetchOvertimeSettings(signal?: AbortSignal): Promise<{ settings: OvertimeSettingsDTO }> {
  return requestJson('/api/overtime/settings', { signal });
}

export function updateOvertimeSettings(
  hourlyRate: number,
  halfHourRate?: number
): Promise<{ ok: boolean; settings: OvertimeSettingsDTO }> {
  return requestJson('/api/overtime/settings', {
    method: 'PUT',
    body: JSON.stringify(halfHourRate !== undefined ? { hourlyRate, halfHourRate } : { hourlyRate }),
  });
}

export function recalculateAllOvertimeEntries(reason?: string): Promise<{
  ok: boolean;
  totalChecked: number;
  updatedCount: number;
  backedUpCount: number;
  oldGrandTotal: number;
  newGrandTotal: number;
  revision: number;
  backupTable: string;
}> {
  return requestJson('/api/overtime/recalculate-all', {
    method: 'POST',
    body: JSON.stringify({ reason: reason || '' }),
  });
}

export function fetchOvertimeAudit(
  params: { page?: number; limit?: number; action?: string },
  signal?: AbortSignal
): Promise<{
  page: number;
  limit: number;
  totalItems: number;
  totalPages: number;
  items: OvertimeAuditItem[];
}> {
  return requestJson('/api/overtime/audit' + toQuery(params), { signal });
}

// === Resource-efficient live sync watcher (zero-SSE default: piggybacks CDN-cached warehouse revision + cross-tab broadcast) ===
export function startOvertimeLiveWatcher(opts: {
  liveChannel: string | null | undefined;
  liveEnabled: boolean | undefined;
  currentRevision: number;
  onRevision: (rev: number) => void;
  onStatus?: (connected: boolean) => void;
}): () => void {
  let stopped = false;
  let lastRev = opts.currentRevision;
  let source: EventSource | null = null;
  let fallbackTimer: ReturnType<typeof setInterval> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let delay = 5000;

  const notify = (rev: number) => {
    if (stopped || rev <= lastRev) return;
    lastRev = rev;
    if (cachedAccess) cachedAccess.data.revision = Math.max(cachedAccess.data.revision, rev);
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      if (!stopped) opts.onRevision(rev);
    }, 300);
  };

  // Piggyback on the unified warehouse SSE domain stream & shared revision channel (1 SSE per browser = zero duplicate connections!).
  const unsubShared = subscribeSharedOvertimeRevision((rev) => notify(rev));

  const onDomainSync = (ev: Event) => {
    const detail = (ev as CustomEvent<{ domain?: string; revision?: number }>).detail;
    if (!detail || (detail.domain !== 'overtime' && detail.domain !== 'workforce')) return;
    if (Number.isSafeInteger(Number(detail.revision))) notify(Number(detail.revision));
  };
  window.addEventListener('scarlett:domain-sync', onDomainSync);

  const stopFallback = () => {
    if (fallbackTimer) {
      clearInterval(fallbackTimer);
      fallbackTimer = null;
    }
  };

  const pollOnce = () => {
    if (stopped || document.hidden || navigator.onLine === false) return;
    // Skip redundant call when unified SSE or shared warehouse revision channel is active!
    if (isWarehouseLiveConnected() || hasRevisionChannel()) return;
    const url = opts.liveChannel
      ? `/api/overtime/revision/${encodeURIComponent(opts.liveChannel)}`
      : '/api/overtime/revision';
    const reqInit: RequestInit = opts.liveChannel
      ? { credentials: 'omit', signal: AbortSignal.timeout(8000) }
      : {};
    void (opts.liveChannel
      ? fetch(url, reqInit).then((r) => (r.ok ? r.json() : null))
      : requestJson<{ revision: number }>(url)
    )
      .then((r) => {
        if (r && Number.isSafeInteger(Number(r.revision))) notify(Number(r.revision));
      })
      .catch(() => {});
  };

  const startFallback = () => {
    if (stopped || fallbackTimer) return;
    fallbackTimer = setInterval(pollOnce, 25000);
  };

  const closeSource = () => {
    if (source) {
      source.close();
      source = null;
    }
  };

  let bootGraceTimer: ReturnType<typeof setTimeout> | null = null;

  const openSecondaryStream = () => {
    if (stopped || document.hidden || navigator.onLine === false) return;
    if (isWarehouseLiveConnected() || hasWarehouseLiveToken()) {
      closeSource();
      stopFallback();
      opts.onStatus?.(isWarehouseLiveConnected());
      return;
    }
    if (!opts.liveEnabled || !opts.liveChannel || typeof EventSource === 'undefined') {
      opts.onStatus?.(false);
      startFallback();
      return;
    }
    closeSource();
    const es = new EventSource(`/api/overtime/live/${encodeURIComponent(opts.liveChannel)}`);
    source = es;
    es.onopen = () => {
      if (stopped || source !== es) return;
      delay = 5000;
      stopFallback();
      opts.onStatus?.(true);
    };
    es.onmessage = (ev) => {
      if (stopped || source !== es || !/^\d+$/.test(String(ev.data || ''))) return;
      const rev = Number(ev.data);
      if (Number.isSafeInteger(rev)) notify(rev);
    };
    es.addEventListener('renew', () => {
      if (stopped || source !== es) return;
      closeSource();
      retryTimer = setTimeout(connect, 200);
    });
    es.onerror = () => {
      if (stopped || source !== es) return;
      closeSource();
      opts.onStatus?.(false);
      startFallback();
      retryTimer = setTimeout(connect, delay + Math.random() * 1500);
      delay = Math.min(120000, delay * 2);
    };
  };

  const connect = () => {
    if (stopped || document.hidden || navigator.onLine === false) return;
    // Reuse unified /api/warehouse/live/:channel SSE stream whenever it is connected OR configured (token present).
    // The unified stream already listens on scarlett_domain_revision and dispatches scarlett:domain-sync,
    // so opening a second /api/overtime/live/:channel SSE stream wastes a Neon LISTEN connection & Vercel invocation!
    if (isWarehouseLiveConnected() || hasWarehouseLiveToken()) {
      if (bootGraceTimer) { clearTimeout(bootGraceTimer); bootGraceTimer = null; }
      closeSource();
      stopFallback();
      opts.onStatus?.(isWarehouseLiveConnected());
      return;
    }
    // Give the main warehouse state bootstrap a short grace window (800ms) to receive X-Warehouse-Live before opening a secondary stream.
    if (!bootGraceTimer && !source && opts.liveEnabled && opts.liveChannel && typeof EventSource !== 'undefined') {
      bootGraceTimer = setTimeout(() => {
        bootGraceTimer = null;
        openSecondaryStream();
      }, 800);
      return;
    }
    openSecondaryStream();
  };

  const onLiveStatus = () => {
    if (stopped) return;
    if (isWarehouseLiveConnected() || hasWarehouseLiveToken()) {
      if (bootGraceTimer) { clearTimeout(bootGraceTimer); bootGraceTimer = null; }
      closeSource();
      stopFallback();
      opts.onStatus?.(isWarehouseLiveConnected());
    }
  };

  const onVisibility = () => {
    if (document.hidden) {
      if (bootGraceTimer) { clearTimeout(bootGraceTimer); bootGraceTimer = null; }
      closeSource();
      stopFallback();
    } else {
      connect();
      pollOnce();
    }
  };

  window.addEventListener('scarlett:live-status', onLiveStatus);
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('online', connect);
  connect();

  return () => {
    stopped = true;
    unsubShared();
    window.removeEventListener('scarlett:domain-sync', onDomainSync);
    window.removeEventListener('scarlett:live-status', onLiveStatus);
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('online', connect);
    if (bootGraceTimer) clearTimeout(bootGraceTimer);
    if (retryTimer) clearTimeout(retryTimer);
    if (debounceTimer) clearTimeout(debounceTimer);
    stopFallback();
    closeSource();
  };
}

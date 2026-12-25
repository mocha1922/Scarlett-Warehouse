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

export function fetchOvertimeAccess(signal?: AbortSignal): Promise<OvertimeAccessDTO> {
  return requestJson<OvertimeAccessDTO>('/api/overtime/access', { signal });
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

// === Lightweight live sync watcher (SSE + hidden-aware fallback) ===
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
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      if (!stopped) opts.onRevision(rev);
    }, 300);
  };

  const stopFallback = () => {
    if (fallbackTimer) {
      clearInterval(fallbackTimer);
      fallbackTimer = null;
    }
  };

  const startFallback = () => {
    if (stopped || fallbackTimer) return;
    fallbackTimer = setInterval(() => {
      if (stopped || document.hidden || navigator.onLine === false) return;
      void requestJson<{ revision: number }>('/api/overtime/revision')
        .then((r) => notify(Number(r.revision || 0)))
        .catch(() => {});
    }, 30000);
  };

  const closeSource = () => {
    if (source) {
      source.close();
      source = null;
    }
  };

  const connect = () => {
    if (stopped || document.hidden || navigator.onLine === false) return;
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

  const onVisibility = () => {
    if (document.hidden) {
      closeSource();
      stopFallback();
    } else {
      connect();
    }
  };

  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('online', connect);
  connect();

  return () => {
    stopped = true;
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('online', connect);
    if (retryTimer) clearTimeout(retryTimer);
    if (debounceTimer) clearTimeout(debounceTimer);
    stopFallback();
    closeSource();
  };
}

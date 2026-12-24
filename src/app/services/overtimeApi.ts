import type {
  EmployeeDTO,
  MonthlyPivotReport,
  OvertimeAccessDTO,
  OvertimeDashboardDTO,
  OvertimeEntryDTO,
  OvertimeTeam,
} from '../core/overtime.ts';
import { appState } from '../state/store.ts';

export interface OvertimeGrantPublic {
  id: string;
  label: string;
  allowedTeams: OvertimeTeam[];
  isActive: boolean;
  createdBy: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface OvertimeSettingsDTO {
  hourlyRate: number;
  adminAccessEnabled: boolean;
  adminAllowedTeams: OvertimeTeam[];
  revision: number;
  updatedBy: string;
  updatedAt: string;
}

export interface OvertimeAuditItem {
  id: string;
  action: string;
  entityId: string;
  entityLabel: string;
  summary: string;
  actorName: string;
  actorRole: string;
  qtyDelta: number | null;
  statusLabel: string;
  before: unknown;
  after: unknown;
  overrideReason: string;
  timestampWib: string;
  createdAt: string;
}

// Keep dedicated PIN grant token strictly in memory (matches pinSessionToken posture).
let overtimeGrantToken = '';
let cachedAccess: OvertimeAccessDTO | null = null;
let lastAccessKey = '';

export function getOvertimeGrantToken(): string {
  return overtimeGrantToken;
}

export function setOvertimeGrantToken(token: string): void {
  overtimeGrantToken = String(token || '').trim();
  invalidateOvertimeAccessCache();
}

export function clearOvertimeSession(): void {
  overtimeGrantToken = '';
  invalidateOvertimeAccessCache();
}

export function invalidateOvertimeAccessCache(): void {
  cachedAccess = null;
  lastAccessKey = '';
}

export function getCachedOvertimeAccess(): OvertimeAccessDTO | null {
  return cachedAccess;
}

function buildHeaders(hasJsonBody = false): Record<string, string> {
  const headers: Record<string, string> = {};
  if (hasJsonBody) headers['Content-Type'] = 'application/json';
  if (appState.appAuthToken) headers['X-App-Auth'] = appState.appAuthToken;
  if (appState.pinSessionToken) headers['X-Pin-Token'] = appState.pinSessionToken;
  if (overtimeGrantToken) headers['X-Overtime-Token'] = overtimeGrantToken;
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
    const msg = (body && typeof body.error === 'string' && body.error) || `Permintaan gagal (${res.status}).`;
    if (res.status === 401 || res.status === 403) {
      if (url.startsWith('/api/overtime/access')) invalidateOvertimeAccessCache();
    }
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

export async function fetchOvertimeAccess(force = false): Promise<OvertimeAccessDTO | null> {
  if (!appState.appAuthStatusCache.authenticated) {
    invalidateOvertimeAccessCache();
    return null;
  }
  const key = [
    appState.appAuthToken || 'cookie',
    appState.pinSessionToken || 'nopin',
    appState.pinSessionRole || 'sk',
    overtimeGrantToken || 'nogrant',
  ].join('|');
  if (!force && cachedAccess && lastAccessKey === key) return cachedAccess;
  try {
    const data = await requestJson<OvertimeAccessDTO>('/api/overtime/access');
    cachedAccess = data;
    lastAccessKey = key;
    return data;
  } catch {
    return null;
  }
}

export async function verifyOvertimeGrantPin(pin: string): Promise<{
  ok: boolean;
  token: string;
  label: string;
  allowedTeams: OvertimeTeam[];
}> {
  const res = await requestJson<{
    ok: boolean;
    token: string;
    label: string;
    allowedTeams: OvertimeTeam[];
  }>('/api/overtime/pin/verify', {
    method: 'POST',
    body: JSON.stringify({ pin }),
  });
  setOvertimeGrantToken(res.token);
  await fetchOvertimeAccess(true);
  return res;
}

export function fetchOvertimeDashboard(params: {
  from: string;
  to: string;
  team?: string;
  site?: string;
  employee?: string;
  status?: string;
}): Promise<OvertimeDashboardDTO> {
  return requestJson<OvertimeDashboardDTO>('/api/overtime/dashboard' + toQuery(params));
}

export function fetchOvertimeEntries(params: {
  page?: number;
  limit?: number;
  from?: string;
  to?: string;
  team?: string;
  site?: string;
  status?: string;
  q?: string;
  sortBy?: string;
  sortDir?: string;
}): Promise<{
  revision: number;
  page: number;
  limit: number;
  totalItems: number;
  totalPages: number;
  filteredHours: number;
  filteredAmount: number;
  items: OvertimeEntryDTO[];
}> {
  return requestJson('/api/overtime/entries' + toQuery(params));
}

export function createOvertimeBatch(payload: {
  overtimeDate: string;
  team: OvertimeTeam;
  activity: string;
  notes?: string;
  submitImmediately?: boolean;
  idempotencyKey: string;
  items: Array<{
    employeePk: string;
    hours: number;
    activity?: string;
    notes?: string;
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
    ratePerHour?: number;
    overrideReason?: string;
    submitImmediately?: boolean;
  }
): Promise<{ ok: boolean; revision: number; item: OvertimeEntryDTO }> {
  return requestJson(`/api/overtime/entries/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export function transitionOvertimeStatus(
  id: string,
  action: 'SUBMIT' | 'APPROVE' | 'REJECT' | 'LOCK' | 'UNLOCK' | 'REOPEN',
  reason?: string
): Promise<{ ok: boolean; revision: number; item: OvertimeEntryDTO }> {
  return requestJson(`/api/overtime/entries/${encodeURIComponent(id)}/status`, {
    method: 'POST',
    body: JSON.stringify({ action, reason: reason || '' }),
  });
}

export function deleteOvertimeEntry(id: string, reason?: string): Promise<{ ok: boolean; revision: number }> {
  return requestJson(`/api/overtime/entries/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    body: JSON.stringify({ reason: reason || '' }),
  });
}

export function fetchMonthlyOvertimeReport(params: {
  month: string;
  team?: string;
  site?: string;
  includeDrafts?: boolean;
}): Promise<{
  revision: number;
  month: string;
  includeDrafts: boolean;
  sites: string[];
  pivot: MonthlyPivotReport;
  entries: OvertimeEntryDTO[];
}> {
  return requestJson('/api/overtime/report/monthly' + toQuery(params));
}

export function fetchOvertimeEmployees(params?: {
  team?: string;
  status?: string;
  q?: string;
}): Promise<{ revision: number; items: EmployeeDTO[] }> {
  return requestJson('/api/overtime/employees' + toQuery(params || {}));
}

export function createOvertimeEmployee(payload: {
  employeeId: string;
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

export function fetchOvertimeSettings(): Promise<{
  settings: OvertimeSettingsDTO;
  grants: OvertimeGrantPublic[];
}> {
  return requestJson('/api/overtime/settings');
}

export function updateOvertimeSettings(payload: {
  hourlyRate?: number;
  adminAccessEnabled?: boolean;
  adminAllowedTeams?: OvertimeTeam[];
}): Promise<{ ok: boolean; settings: OvertimeSettingsDTO }> {
  return requestJson('/api/overtime/settings', {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export function upsertOvertimeGrant(payload: {
  id?: string;
  label: string;
  pin?: string;
  allowedTeams: OvertimeTeam[];
  isActive: boolean;
}): Promise<{ ok: boolean; id: string; revision: number }> {
  return requestJson('/api/overtime/grants', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function deleteOvertimeGrant(id: string): Promise<{ ok: boolean; revision: number }> {
  return requestJson(`/api/overtime/grants/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

export function fetchOvertimeAudit(params: {
  page?: number;
  limit?: number;
  action?: string;
  q?: string;
}): Promise<{
  page: number;
  limit: number;
  totalItems: number;
  totalPages: number;
  items: OvertimeAuditItem[];
}> {
  return requestJson('/api/overtime/audit' + toQuery(params));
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
  let delay = 5000;

  const notify = (rev: number) => {
    if (stopped || rev <= lastRev) return;
    lastRev = rev;
    opts.onRevision(rev);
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
    stopFallback();
    closeSource();
  };
}

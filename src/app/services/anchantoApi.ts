import type {
  AnchantoQuantityType,
  AnchantoSchedulePreset,
  ComparisonKpiDTO,
  ComparisonReportsDTO,
  ComparisonRowDTO,
  WarehouseDiscrepancyDTO,
  WarehouseMappingRule,
} from '../core/anchantoComparison.ts';
import { appState } from '../state/store.ts';

export interface AnchantoConnectionInfo {
  portalUrl: string;
  portalType: 'oms' | 'wms' | 'custom';
  username: string;
  hasPassword: boolean;
  hasSavedSession: boolean;
  connectionStatus: string;
  authStatus: string;
  lastSuccessfulLogin: string | null;
  lastSuccessfulSync: string | null;
  lastError: string;
  workerTokenConfigured: boolean;
  workerTokenPrefix: string;
  updatedBy: string;
  updatedAt: string | null;
}

export interface AnchantoWorkerNode {
  workerId: string;
  hostname: string;
  version: string;
  playwrightVersion: string;
  status: string;
  online: boolean;
  currentJobId: string;
  lastSeenAt: string;
}

export interface AnchantoActiveJob {
  id: string;
  jobType: string;
  status: string;
  interventionReason: string;
  warehouseScope: string;
  startedAt: string | null;
  createdAt: string;
  errorMessage: string;
}

export interface AnchantoConnectionResponse {
  ok: true;
  connection: AnchantoConnectionInfo;
  worker: {
    anyOnline: boolean;
    workers: AnchantoWorkerNode[];
  };
  schedule: {
    enabled: boolean;
    preset: AnchantoSchedulePreset;
    nextSyncAt: string | null;
    quantityType: AnchantoQuantityType;
  };
  activeJobs: AnchantoActiveJob[];
}

export interface AnchantoSettingsDTO {
  quantityType: AnchantoQuantityType;
  warehouseMappings: WarehouseMappingRule[];
  scheduleEnabled: boolean;
  schedulePreset: AnchantoSchedulePreset;
  customCron: string;
  customIntervalMinutes: number;
  maxRetries: number;
  jobTimeoutSeconds: number;
  nextSyncAt: string | null;
  selectorOverrides: Record<string, string>;
  updatedBy: string;
  updatedAt: string | null;
}

export interface AnchantoSettingsResponse {
  ok: true;
  settings: AnchantoSettingsDTO;
  scarlettWarehouses: Array<{ id: string; nama: string }>;
  discoveredAnchantoWarehouses: string[];
}

export interface AnchantoSyncJobDTO {
  id: string;
  jobType: string;
  warehouseScope: string;
  quantityType: AnchantoQuantityType;
  status: string;
  interventionReason: string;
  triggeredBy: string;
  workerId: string;
  attempt: number;
  maxAttempts: number;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
  totalSkus: number;
  totalWarehouses: number;
  totalRecords: number;
  snapshotId: string | null;
  errorCode: string;
  errorMessage: string;
  createdAt: string;
  summaryMetrics: { kpi?: ComparisonKpiDTO } | null;
}

export interface AnchantoComparisonResponse {
  ok: true;
  hasSnapshot: boolean;
  snapshot: {
    id: string;
    syncId: string;
    capturedAt: string;
    totalRecords: number;
    totalSkus: number;
    totalWarehouses: number;
  } | null;
  availableSnapshots: Array<{
    id: string;
    syncId: string;
    capturedAt: string;
    totalSkus: number;
    totalWarehouses: number;
  }>;
  connectionStatus: string;
  authStatus: string;
  username: string;
  lastSyncAt: string | null;
  workerOnline: boolean;
  quantityType: AnchantoQuantityType;
  scarlettRevision: number;
  kpi: ComparisonKpiDTO;
  warehouses: WarehouseDiscrepancyDTO[];
  topDiscrepancies: ComparisonRowDTO[];
  trend: Array<{
    snapshotId: string;
    capturedAt: string;
    accuracyPct: number;
    totalDiscrepancy: number;
    totalPositiveDiff: number;
    totalNegativeDiff: number;
  }>;
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
  rows: ComparisonRowDTO[];
}

export interface AnchantoSkuDetailResponse {
  ok: true;
  sku: string;
  quantityType: AnchantoQuantityType;
  currentRows: ComparisonRowDTO[];
  history: Array<{
    snapshotId: string;
    capturedAt: string;
    warehouseName: string;
    onHandQty: number | null;
    availableQty: number | null;
    reservedQty: number | null;
    inboundQty: number | null;
    selectedQty: number | null;
    anchantoUpdatedAt: string;
  }>;
}

export interface AnchantoReportsResponse {
  ok: true;
  hasSnapshot: boolean;
  snapshotId: string | null;
  capturedAt: string | null;
  quantityType: AnchantoQuantityType;
  kpi: ComparisonKpiDTO;
  reports: ComparisonReportsDTO;
}

export class AnchantoApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

function buildAuthHeaders(hasJsonBody = false): Record<string, string> {
  const headers: Record<string, string> = {};
  if (hasJsonBody) headers['Content-Type'] = 'application/json';
  if (appState.appAuthToken) headers['X-App-Auth'] = appState.appAuthToken;
  if (appState.pinSessionToken) headers['X-Pin-Token'] = appState.pinSessionToken;
  return headers;
}

async function requestAnchanto<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'include',
    cache: 'no-store',
    ...init,
    headers: {
      ...buildAuthHeaders(Boolean(init?.body)),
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
    const fallback: Record<number, string> = {
      400: 'Data input tidak valid.',
      401: 'Sesi login belum aktif atau sudah berakhir.',
      403: 'Akses ditolak. Modul Anchanto Stock Comparison hanya untuk Super Admin.',
      404: 'Data tidak ditemukan.',
      409: 'Proses sinkronisasi untuk akun/gudang ini sedang berjalan.',
      429: 'Terlalu banyak permintaan. Coba beberapa saat lagi.',
      503: 'Database PostgreSQL sedang tidak tersedia.',
    };
    throw new AnchantoApiError(
      (body && typeof body.error === 'string' && body.error.trim()) ||
        fallback[res.status] ||
        `Permintaan gagal (HTTP ${res.status}).`,
      res.status
    );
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

export function fetchAnchantoConnection(): Promise<AnchantoConnectionResponse> {
  return requestAnchanto<AnchantoConnectionResponse>('/api/anchanto/connection');
}

export function saveAnchantoConnection(payload: {
  portalUrl: string;
  portalType: 'oms' | 'wms' | 'custom';
  username: string;
  password?: string;
}): Promise<{ ok: true; message: string }> {
  return requestAnchanto('/api/anchanto/connection', {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export function disconnectAnchantoAccount(): Promise<{ ok: true; message: string }> {
  return requestAnchanto('/api/anchanto/connection/disconnect', { method: 'POST' });
}

export function testAnchantoConnection(): Promise<{ ok: true; message: string; workerOnline: boolean }> {
  return requestAnchanto('/api/anchanto/connection/test', { method: 'POST' });
}

export function reconnectAnchantoSession(): Promise<{ ok: true; message: string; workerOnline: boolean }> {
  return requestAnchanto('/api/anchanto/connection/reconnect', { method: 'POST' });
}

export function rotateAnchantoWorkerToken(): Promise<{
  ok: true;
  workerToken: string;
  workerTokenPrefix: string;
  note: string;
}> {
  return requestAnchanto('/api/anchanto/worker-token/rotate', { method: 'POST' });
}

export function triggerAnchantoSync(payload?: {
  warehouseScope?: string;
  quantityType?: AnchantoQuantityType;
}): Promise<{ ok: true; message: string; workerOnline: boolean; job: { id: string } }> {
  return requestAnchanto('/api/anchanto/sync/trigger', {
    method: 'POST',
    body: JSON.stringify(payload || {}),
  });
}

export function cancelAnchantoJob(jobId: string): Promise<{ ok: true; message: string }> {
  return requestAnchanto(`/api/anchanto/sync/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' });
}

export function fetchAnchantoSettings(): Promise<AnchantoSettingsResponse> {
  return requestAnchanto<AnchantoSettingsResponse>('/api/anchanto/settings');
}

export function saveAnchantoSettings(payload: {
  quantityType: AnchantoQuantityType;
  warehouseMappings: WarehouseMappingRule[];
  scheduleEnabled: boolean;
  schedulePreset: AnchantoSchedulePreset;
  customCron?: string;
  customIntervalMinutes?: number;
  maxRetries?: number;
  jobTimeoutSeconds?: number;
  selectorOverrides?: Record<string, string>;
}): Promise<{ ok: true; nextSyncAt: string | null; message: string }> {
  return requestAnchanto('/api/anchanto/settings', {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export function fetchAnchantoJobs(params?: {
  page?: number;
  limit?: number;
  status?: string;
}): Promise<{
  ok: true;
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  jobs: AnchantoSyncJobDTO[];
}> {
  return requestAnchanto('/api/anchanto/jobs' + toQuery(params || {}));
}

export function fetchAnchantoComparison(params?: {
  snapshotId?: string;
  quantityType?: string;
  warehouse?: string;
  status?: string;
  diff?: string;
  zero?: string;
  q?: string;
  sortBy?: string;
  page?: number;
  limit?: number;
}): Promise<AnchantoComparisonResponse> {
  return requestAnchanto<AnchantoComparisonResponse>('/api/anchanto/comparison' + toQuery(params || {}));
}

export function fetchAnchantoSkuDetail(
  sku: string,
  params?: { snapshotId?: string; quantityType?: string; warehouse?: string }
): Promise<AnchantoSkuDetailResponse> {
  return requestAnchanto<AnchantoSkuDetailResponse>(
    `/api/anchanto/comparison/sku/${encodeURIComponent(sku)}` + toQuery(params || {})
  );
}

export function fetchAnchantoExportData(params?: {
  snapshotId?: string;
  quantityType?: string;
  warehouse?: string;
  status?: string;
  diff?: string;
  q?: string;
}): Promise<{
  ok: true;
  snapshotId: string | null;
  capturedAt: string | null;
  quantityType: AnchantoQuantityType;
  kpi: ComparisonKpiDTO;
  warehouses: WarehouseDiscrepancyDTO[];
  rows: ComparisonRowDTO[];
}> {
  return requestAnchanto('/api/anchanto/comparison/export' + toQuery(params || {}));
}

export function fetchAnchantoReports(params?: {
  snapshotId?: string;
  quantityType?: string;
  warehouse?: string;
}): Promise<AnchantoReportsResponse> {
  return requestAnchanto<AnchantoReportsResponse>('/api/anchanto/reports' + toQuery(params || {}));
}

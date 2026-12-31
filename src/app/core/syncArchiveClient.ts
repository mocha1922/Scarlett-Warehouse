import { appState } from '../state/store.ts';
import {
  broadcastLocalArchivesRevision,
  subscribeSharedArchivesRevision,
} from '../../warehouseRevision.ts';

export type ClientArchiveKind = 'rejected' | 'review' | 'manual_archive' | 'failed_sync';
export type ClientArchiveStatus = 'pending_review' | 'checked' | 'recovered';

export interface CloudSyncArchiveRecord {
  id: string;
  warehouseId: string;
  ownerEmail: string;
  ownerRole: 'stockkeeper' | 'admin' | 'super_admin';
  kind: ClientArchiveKind;
  status: ClientArchiveStatus;
  reason: string;
  baseRevision: number;
  serverRevision: number;
  rowCount: number;
  summaryText: string;
  delta: Record<string, unknown>;
  newRows?: string[] | null;
  sourceDevice: string;
  createdAtMs: number;
  updatedAtMs: number;
  checkedBy: string;
  checkedAtMs: number | null;
  archiveRevision: number;
}

export interface CloudArchivePageResponse {
  ok: boolean;
  changed?: boolean;
  archiveRevision: number;
  pendingCount: number;
  totalCount: number;
  totalItems: number;
  totalPages: number;
  page: number;
  limit: number;
  items: CloudSyncArchiveRecord[];
  storageMode: string;
}

export interface CloudArchiveUploadItem {
  id: string;
  warehouseId?: string;
  ownerEmail?: string;
  ownerRole?: 'stockkeeper' | 'admin' | 'super_admin';
  kind?: ClientArchiveKind;
  status?: ClientArchiveStatus;
  reason?: string;
  baseRevision?: number;
  serverRevision?: number;
  delta: Record<string, unknown>;
  newRows?: string[] | null;
  sourceDevice?: string;
  createdAtMs?: number;
  checkedBy?: string;
  checkedAtMs?: number | null;
  localStorageKey?: string;
}

export interface ArchiveSyncStats {
  cloudArchiveRevision: number;
  cloudPendingCount: number;
  cloudTotalCount: number;
  localUnsyncedCount: number;
  uploading: boolean;
  retrying: boolean;
  retryCount: number;
  lastError: string;
}

const SYNCED_CLOUD_MARKER_PREFIX = 'synced-cloud:';
const REVIEW_KEY_MARKER = 'scarlett-review:v1:';
const UPLOAD_BATCH_SIZE = 25;
const MAX_LOCAL_SYNCED_RETENTION = 40;

const memUploadQueue = new Map<string, CloudArchiveUploadItem>();
const listeners = new Set<() => void>();

let cloudArchiveRevision = 0;
let cloudPendingCount = 0;
let cloudTotalCount = 0;
let summaryEtag = '';
let uploading = false;
let lastUploadError = '';
let retryCount = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let summaryInflight: Promise<void> | null = null;
let active = false;
let unsubSharedRev: (() => void) | null = null;
let onDomainSyncListener: ((ev: Event) => void) | null = null;
let onOnlineListener: (() => void) | null = null;

function notifyListeners(): void {
  for (const cb of listeners) {
    try { cb(); } catch { /* ignore */ }
  }
}

export function subscribeArchiveSyncState(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

function getDeviceTag(): string {
  try {
    const id = localStorage.getItem('sgp-browser-id') || '';
    const kind = typeof window !== 'undefined' && window.innerWidth < 800 ? 'mobile' : 'desktop';
    return id ? `${kind}:${id.slice(0, 12)}` : kind;
  } catch {
    return 'browser';
  }
}

function buildAuthHeaders(hasBody = false): Record<string, string> {
  const headers: Record<string, string> = { 'X-Requested-With': 'XMLHttpRequest' };
  if (hasBody) headers['Content-Type'] = 'application/json';
  if (appState.appAuthToken) headers['X-App-Auth'] = appState.appAuthToken;
  if (appState.pinSessionToken) headers['X-Pin-Token'] = appState.pinSessionToken;
  return headers;
}

function sanitizeArchiveId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9:._-]/g, '_').slice(0, 140);
}

function parseLegacyReviewKey(key: string): {
  kind: ClientArchiveKind;
  ownerEmail: string;
  ownerRole: 'stockkeeper' | 'admin' | 'super_admin';
} | null {
  const isRejected = key.startsWith('rejected:' + REVIEW_KEY_MARKER);
  const isReview = key.startsWith(REVIEW_KEY_MARKER);
  if (!isRejected && !isReview) return null;
  const tail = isRejected
    ? key.slice(('rejected:' + REVIEW_KEY_MARKER).length)
    : key.slice(REVIEW_KEY_MARKER.length);
  const parts = tail.split(':');
  if (parts.length < 3) return null;
  let ownerEmail = '';
  try { ownerEmail = decodeURIComponent(parts[0] || ''); } catch { ownerEmail = parts[0] || ''; }
  const roleRaw = parts[1];
  const ownerRole: 'stockkeeper' | 'admin' | 'super_admin' =
    roleRaw === 'super_admin' || roleRaw === 'admin' ? roleRaw : 'stockkeeper';
  return {
    kind: isRejected ? 'rejected' : 'review',
    ownerEmail: ownerEmail.toLowerCase(),
    ownerRole,
  };
}

function collectUnsyncedLocalStorageArchives(): CloudArchiveUploadItem[] {
  if (typeof localStorage === 'undefined') return [];
  const out: CloudArchiveUploadItem[] = [];
  try {
    const myEmail = String(appState.appAuthEmail || '').trim().toLowerCase();
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key) continue;
      const meta = parseLegacyReviewKey(key);
      if (!meta) continue;
      if (myEmail && meta.ownerEmail && meta.ownerEmail !== myEmail) continue;
      if (localStorage.getItem(SYNCED_CLOUD_MARKER_PREFIX + key) === '1') continue;
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      let parsed: any;
      try { parsed = JSON.parse(raw); } catch { continue; }
      if (!parsed || !parsed.delta || typeof parsed.delta !== 'object') continue;
      const isChecked = localStorage.getItem('checked:' + key) === '1';
      const isRecovered = localStorage.getItem('inbound-ok:' + key) === '1';
      const status: ClientArchiveStatus = isRecovered
        ? 'recovered'
        : isChecked
        ? 'checked'
        : 'pending_review';
      const whIds = parsed.delta.warehouses ? Object.keys(parsed.delta.warehouses) : [];
      out.push({
        id: sanitizeArchiveId(key),
        warehouseId: whIds[0] || '',
        ownerEmail: meta.ownerEmail || myEmail,
        ownerRole: meta.ownerRole,
        kind: meta.kind,
        status,
        reason: String(parsed.reason || ''),
        baseRevision: Number(parsed.revision || 0) || 0,
        serverRevision: Number(parsed.serverRevision || 0) || 0,
        delta: parsed.delta,
        newRows: Array.isArray(parsed.newRows) ? parsed.newRows.slice(0, 500) : null,
        sourceDevice: getDeviceTag(),
        createdAtMs: Number(parsed.at || Date.now()) || Date.now(),
        localStorageKey: key,
      });
    }
  } catch {
    /* ignore restricted storage */
  }
  return out;
}

function pruneOldSyncedLocalStorageCopies(): void {
  if (typeof localStorage === 'undefined') return;
  try {
    const syncedKeys: Array<{ key: string; at: number }> = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key) continue;
      if (!parseLegacyReviewKey(key)) continue;
      if (localStorage.getItem(SYNCED_CLOUD_MARKER_PREFIX + key) !== '1') continue;
      let at = 0;
      try {
        const parsed = JSON.parse(localStorage.getItem(key) || 'null');
        at = Number(parsed?.at || 0);
      } catch {
        at = 0;
      }
      syncedKeys.push({ key, at });
    }
    if (syncedKeys.length <= MAX_LOCAL_SYNCED_RETENTION) return;
    // Evict oldest already-cloud-verified copies from localStorage so browser 5MB quota never blocks sync!
    syncedKeys.sort((a, b) => b.at - a.at);
    const toEvict = syncedKeys.slice(MAX_LOCAL_SYNCED_RETENTION);
    for (const item of toEvict) {
      localStorage.removeItem(item.key);
      localStorage.removeItem(SYNCED_CLOUD_MARKER_PREFIX + item.key);
      localStorage.removeItem('checked:' + item.key);
      localStorage.removeItem('inbound-ok:' + item.key);
    }
  } catch {
    /* ignore */
  }
}

export function getPendingArchiveUploadCount(): number {
  const seen = new Set<string>(memUploadQueue.keys());
  if (typeof localStorage !== 'undefined') {
    try {
      const myEmail = String(appState.appAuthEmail || '').trim().toLowerCase();
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key) continue;
        const meta = parseLegacyReviewKey(key);
        if (!meta) continue;
        if (myEmail && meta.ownerEmail && meta.ownerEmail !== myEmail) continue;
        if (localStorage.getItem(SYNCED_CLOUD_MARKER_PREFIX + key) === '1') continue;
        seen.add(sanitizeArchiveId(key));
      }
    } catch {
      /* ignore */
    }
  }
  return seen.size;
}

export function getArchiveSyncStats(): ArchiveSyncStats {
  return {
    cloudArchiveRevision,
    cloudPendingCount,
    cloudTotalCount,
    localUnsyncedCount: getPendingArchiveUploadCount(),
    uploading,
    retrying: retryTimer !== null,
    retryCount,
    lastError: lastUploadError,
  };
}

export function enqueueCloudArchive(item: Omit<CloudArchiveUploadItem, 'id'> & { id?: string }): string {
  const rawId =
    item.id ||
    item.localStorageKey ||
    `arch_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  const id = sanitizeArchiveId(rawId);
  const entry: CloudArchiveUploadItem = {
    ...item,
    id,
    sourceDevice: item.sourceDevice || getDeviceTag(),
    createdAtMs: item.createdAtMs || Date.now(),
  };
  memUploadQueue.set(id, entry);
  notifyListeners();
  if (active && appState.appAuthStatusCache.authenticated && navigator.onLine !== false) {
    void flushArchiveQueueToServer();
  }
  return id;
}

function scheduleArchiveRetry(): void {
  if (!active || !appState.appAuthStatusCache.authenticated || navigator.onLine === false) return;
  if (retryTimer !== null) return;
  retryCount += 1;
  const delayMs = Math.min(60000, 3000 * Math.pow(2, Math.min(retryCount - 1, 5))) + Math.round(Math.random() * 1200);
  notifyListeners();
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void flushArchiveQueueToServer();
  }, delayMs);
}

export async function flushArchiveQueueToServer(): Promise<boolean> {
  if (uploading) return false;
  if (!appState.appAuthStatusCache.authenticated) return false;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;

  const localItems = collectUnsyncedLocalStorageArchives();
  for (const it of localItems) {
    if (!memUploadQueue.has(it.id)) {
      memUploadQueue.set(it.id, it);
    }
  }
  if (memUploadQueue.size === 0) {
    if (lastUploadError) {
      lastUploadError = '';
      retryCount = 0;
      notifyListeners();
    }
    return true;
  }

  uploading = true;
  notifyListeners();
  let allSucceeded = true;
  try {
    // Upload in bounded chunks of 25 so even thousands of historical rejections never block UI or exceed payload limits.
    while (memUploadQueue.size > 0) {
      if (!appState.appAuthStatusCache.authenticated || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
        allSucceeded = false;
        break;
      }
      const chunk = Array.from(memUploadQueue.values()).slice(0, UPLOAD_BATCH_SIZE);
      const payloadItems = chunk.map(({ localStorageKey: _ignored, ...rest }) => rest);
      const res = await fetch('/api/sync/archives/batch', {
        method: 'POST',
        credentials: 'include',
        signal: AbortSignal.timeout(20000),
        headers: buildAuthHeaders(true),
        body: JSON.stringify({ items: payloadItems }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        lastUploadError = body.error || `Gagal menyinkronkan arsip (HTTP ${res.status})`;
        allSucceeded = false;
        if (res.status >= 500 || res.status === 429) {
          scheduleArchiveRetry();
        }
        break;
      }
      const data = (await res.json()) as {
        ok?: boolean;
        archiveRevision?: number;
        pendingCount?: number;
        totalCount?: number;
      };
      for (const sent of chunk) {
        memUploadQueue.delete(sent.id);
        if (sent.localStorageKey) {
          try {
            localStorage.setItem(SYNCED_CLOUD_MARKER_PREFIX + sent.localStorageKey, '1');
          } catch {
            /* storage full: server already persisted it, remove raw local copy safely */
            try { localStorage.removeItem(sent.localStorageKey); } catch { /* ignore */ }
          }
        }
      }
      if (typeof data.archiveRevision === 'number' && data.archiveRevision >= cloudArchiveRevision) {
        cloudArchiveRevision = data.archiveRevision;
        summaryEtag = '';
        broadcastLocalArchivesRevision(cloudArchiveRevision);
      }
      if (typeof data.pendingCount === 'number') cloudPendingCount = data.pendingCount;
      if (typeof data.totalCount === 'number') cloudTotalCount = data.totalCount;
      lastUploadError = '';
      retryCount = 0;
      pruneOldSyncedLocalStorageCopies();
      notifyListeners();
    }
  } catch (err: any) {
    lastUploadError = (err && err.message) || 'Koneksi terganggu saat mengirim arsip sinkronisasi.';
    allSucceeded = false;
    scheduleArchiveRetry();
  } finally {
    uploading = false;
    notifyListeners();
  }
  return allSucceeded;
}

export async function refreshCloudArchiveSummary(force = false): Promise<void> {
  if (!appState.appAuthStatusCache.authenticated) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
  if (summaryInflight && !force) return summaryInflight;

  const task = (async () => {
    try {
      const headers = buildAuthHeaders(false);
      if (summaryEtag && !force) headers['If-None-Match'] = summaryEtag;
      const res = await fetch('/api/sync/archives?summaryOnly=1', {
        method: 'GET',
        credentials: 'include',
        signal: AbortSignal.timeout(12000),
        headers,
      });
      if (res.status === 304) return;
      if (!res.ok) return;
      const nextEtag = res.headers.get('ETag');
      if (nextEtag) summaryEtag = nextEtag;
      const data = (await res.json()) as {
        ok?: boolean;
        archiveRevision?: number;
        pendingCount?: number;
        totalCount?: number;
      };
      if (data && data.ok) {
        const changed =
          data.archiveRevision !== cloudArchiveRevision ||
          data.pendingCount !== cloudPendingCount ||
          data.totalCount !== cloudTotalCount;
        if (typeof data.archiveRevision === 'number') cloudArchiveRevision = data.archiveRevision;
        if (typeof data.pendingCount === 'number') cloudPendingCount = data.pendingCount;
        if (typeof data.totalCount === 'number') cloudTotalCount = data.totalCount;
        if (changed) notifyListeners();
      }
    } catch {
      /* recover automatically on next tick/reconnect */
    }
  })().finally(() => {
    if (summaryInflight === task) summaryInflight = null;
  });

  summaryInflight = task;
  return task;
}

export async function fetchCloudArchivesPage(params: {
  page?: number;
  limit?: number;
  status?: string;
  warehouseId?: string;
  q?: string;
  includeDelta?: boolean;
}): Promise<CloudArchivePageResponse> {
  const sp = new URLSearchParams();
  if (params.page) sp.set('page', String(params.page));
  if (params.limit) sp.set('limit', String(params.limit));
  if (params.status && params.status !== 'all') sp.set('status', params.status);
  if (params.warehouseId && params.warehouseId !== 'all') sp.set('warehouseId', params.warehouseId);
  if (params.q) sp.set('q', params.q);
  if (params.includeDelta === false) sp.set('includeDelta', '0');

  const res = await fetch('/api/sync/archives?' + sp.toString(), {
    method: 'GET',
    credentials: 'include',
    cache: 'no-store',
    signal: AbortSignal.timeout(15000),
    headers: buildAuthHeaders(false),
  });
  const data = (await res.json().catch(() => ({}))) as CloudArchivePageResponse & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || `Gagal memuat Riwayat Penolakan & Arsip (HTTP ${res.status})`);
  }
  if (typeof data.archiveRevision === 'number') cloudArchiveRevision = data.archiveRevision;
  if (typeof data.pendingCount === 'number') cloudPendingCount = data.pendingCount;
  if (typeof data.totalCount === 'number') cloudTotalCount = data.totalCount;
  notifyListeners();
  return data;
}

export async function updateCloudArchiveStatus(
  id: string,
  status: ClientArchiveStatus
): Promise<{ ok: boolean; archiveRevision: number; item: CloudSyncArchiveRecord }> {
  const res = await fetch('/api/sync/archives/' + encodeURIComponent(id), {
    method: 'PATCH',
    credentials: 'include',
    signal: AbortSignal.timeout(15000),
    headers: buildAuthHeaders(true),
    body: JSON.stringify({ status }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    archiveRevision?: number;
    item?: CloudSyncArchiveRecord;
    error?: string;
  };
  if (!res.ok || !data.ok || !data.item) {
    throw new Error(data.error || `Gagal memperbarui status arsip (HTTP ${res.status})`);
  }
  if (typeof data.archiveRevision === 'number') {
    cloudArchiveRevision = data.archiveRevision;
    summaryEtag = '';
    broadcastLocalArchivesRevision(cloudArchiveRevision);
  }
  void refreshCloudArchiveSummary(true);
  return { ok: true, archiveRevision: cloudArchiveRevision, item: data.item };
}

export function startSyncArchiveSync(): void {
  stopSyncArchiveSync(false);
  active = true;
  unsubSharedRev = subscribeSharedArchivesRevision((rev) => {
    if (rev > cloudArchiveRevision) {
      summaryEtag = '';
      void refreshCloudArchiveSummary(true);
    }
  });
  onDomainSyncListener = (ev: Event) => {
    const detail = (ev as CustomEvent<{ domain?: string; revision?: number }>).detail;
    if (!detail || detail.domain !== 'sync_archives') return;
    summaryEtag = '';
    void refreshCloudArchiveSummary(true);
  };
  onOnlineListener = () => {
    if (!active) return;
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    void flushArchiveQueueToServer().then(() => refreshCloudArchiveSummary(true));
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('scarlett:domain-sync', onDomainSyncListener);
    window.addEventListener('online', onOnlineListener);
  }
  void flushArchiveQueueToServer().then(() => refreshCloudArchiveSummary(true));
}

export function stopSyncArchiveSync(resetState = false): void {
  active = false;
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  if (unsubSharedRev) {
    unsubSharedRev();
    unsubSharedRev = null;
  }
  if (typeof window !== 'undefined') {
    if (onDomainSyncListener) window.removeEventListener('scarlett:domain-sync', onDomainSyncListener);
    if (onOnlineListener) window.removeEventListener('online', onOnlineListener);
  }
  onDomainSyncListener = null;
  onOnlineListener = null;
  if (resetState) {
    memUploadQueue.clear();
    cloudArchiveRevision = 0;
    cloudPendingCount = 0;
    cloudTotalCount = 0;
    summaryEtag = '';
    lastUploadError = '';
    retryCount = 0;
    notifyListeners();
  }
}

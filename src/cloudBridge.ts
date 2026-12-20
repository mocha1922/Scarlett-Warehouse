import {isWarehouseLiveConnected as deviceLive} from './warehouseLive.ts';
let nextReport=0;
function deviceHeader(revision?:number|null):Record<string,string> {
  if (document.hidden || Date.now()<nextReport) return {};
  try {
    const id=localStorage.getItem('sgp-browser-id') || crypto.randomUUID();
    localStorage.setItem('sgp-browser-id',id);
    nextReport=Date.now()+300000;
    return {'X-Sync-Device':[id,innerWidth<800?'mobile':'desktop',deviceLive()?'live':'periodic',revision||0].join(':')};
  } catch { return {}; }
}
import { setWarehouseLiveToken } from './warehouseLive.ts';
import { setRevisionChannel } from './warehouseRevision.ts';
import { syncServerClockOffset } from './app/core/auditTimestamp.ts';
import type { WarehouseSnapshotDelta } from './app/core/warehouseDelta.ts';
import { auth } from './firebase.ts';
import {
  deleteRoleAssignment,
  ensureUserProfile,
  getFirestorePinStatus,
  isBootstrappedSuperAdminEmail,
  listRoleAssignments,
  pullAllWarehousesFromFirestore,
  pushWarehouseSnapshotDiffToFirestore,
  saveRoleAssignment,
  setupFirestorePins,
  signInWithGoogle,
  signOutFromFirebase,
  stopFirestoreRealtime,
  subscribeFirebaseAuthState,
  subscribeFirestoreRealtime,
  verifyFirestorePin,
  type CloudWarehouseSnapshot,
} from './firestoreSync.ts';

export type StorageMode = 'firestore' | 'postgres' | 'redis' | 'file' | 'ephemeral';

export interface OperatorUserInfo {
  email: string;
  name: string;
  role?: 'stockkeeper' | 'admin' | 'super_admin';
  source: 'firestore' | 'env' | 'stored';
  createdAt?: string;
  updatedAt?: string;
}

export interface WarehouseMetaRecord {
  id: string;
  nama: string;
  legacy?: boolean;
}

export interface SharedWarehouseStateResponse {
  changed: boolean;
  mode?: 'full' | 'delta';
  compact?: boolean;
  partialWarehouses?: boolean;
  hydratedWarehouseIds?: string[];
  revision: number;
  updatedAt: number;
  updatedBy: string;
  serverTimeMs?: number;
  warehousesMeta?: WarehouseMetaRecord[];
  warehouses?: Record<string, Record<string, unknown>>;
  delta?: WarehouseSnapshotDelta;
  auditLogsMeta?: Record<string, { total: number; returned: number }>;
  storageMode: StorageMode;
}

export interface AuditLogsQueryParams {
  warehouseId: string;
  offset?: number;
  limit?: number;
  module?: string;
  action?: string;
  actor?: string;
  from?: string;
  to?: string;
  q?: string;
}

export interface AuditLogsPageResponse {
  ok: boolean;
  revision: number;
  warehouseId: string;
  totalAll: number;
  totalFiltered: number;
  todayCount: number;
  deleteCount: number;
  modules: string[];
  actions: string[];
  actors: string[];
  offset: number;
  limit: number;
  hasMore: boolean;
  items: Array<Record<string, unknown>>;
}

export interface StockActiveQueryParams {
  warehouseId: string;
  page?: number;
  limit?: number;
  status?: string;
  category?: string;
  q?: string;
  fields?: string[];
}

export interface StockActivePageResponse {
  ok: boolean;
  revision: number;
  warehouseId: string;
  mode: string;
  cutoff: string;
  minThresh: number;
  categories: string[];
  totalItems: number;
  totalPages: number;
  page: number;
  limit: number;
  totalQty: number;
  items: Array<Record<string, unknown>>;
}

export interface AllStockSkuQueryParams {
  warehouseId: string;
  page?: number;
  limit?: number;
  status?: string;
  sort?: string;
  q?: string;
  groupKey?: string;
  includeLocations?: boolean;
  fields?: string[];
}

export interface AllStockSkuPageResponse {
  ok: boolean;
  scope: 'sku';
  revision: number;
  warehouseId: string;
  minThresh: number;
  totalItems: number;
  totalPages: number;
  page: number;
  limit: number;
  totalQty: number;
  items: Array<Record<string, unknown>>;
}

export interface AllWarehousesMatrixQueryParams {
  page?: number;
  limit?: number;
  q?: string;
}

export interface AllWarehousesMatrixPageResponse {
  ok: boolean;
  scope: 'matrix';
  revision: number;
  totalItems: number;
  totalPages: number;
  page: number;
  limit: number;
  grandTotalQty: number;
  warehouses: Array<{
    id: string;
    nama: string;
    legacy?: boolean;
    stats: { skuAktif: number; totalPcs: number; lowCount: number; minusCount: number };
  }>;
  items: Array<{ sku: string; nama: string; perWh: Record<string, number>; total: number }>;
}

export interface MasterMetaQueryParams {
  warehouseId?: string;
  include?: string[];
}

export interface MasterMetaResponse {
  ok: boolean;
  revision: number;
  warehouseId: string;
  warehousesMeta: WarehouseMetaRecord[];
  data: Record<string, unknown>;
}

export interface SaveWarehouseStateResult {
  ok: boolean;
  conflict?: boolean;
  revision: number;
  updatedAt: number;
  updatedBy: string;
  serverTimeMs?: number;
  storageMode: StorageMode;
}

const INDO_MONTHS = [
  'JANUARI',
  'FEBRUARI',
  'MARET',
  'APRIL',
  'MEI',
  'JUNI',
  'JULI',
  'AGUSTUS',
  'SEPTEMBER',
  'OKTOBER',
  'NOVEMBER',
  'DESEMBER',
];

function formatIndoDateUpper(iso: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!match) return String(iso || '').toUpperCase();
  const year = match[1];
  const monthIdx = Number(match[2]) - 1;
  const day = Number(match[3]);
  const monthName = INDO_MONTHS[monthIdx] || match[2];
  return `${day} ${monthName} ${year}`;
}

function csvSafeCell(value: unknown): string {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : '';
  }
  let text = String(value ?? '');
  if (/^[=+\-@\t\r]/.test(text) && !/^-\d+(\.\d+)?$/.test(text)) {
    text = `'${text}`;
  }
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

function generateCycleCountCsvLocally(
  lines: Array<Record<string, unknown>>,
  tgl: string,
  warehouseName?: string
): string {
  const dateLabel = formatIndoDateUpper(tgl);
  const whLabel = String(warehouseName || 'ONLINE WAREHOUSE').toUpperCase();
  const rows: string[] = [
    csvSafeCell(`${whLabel} CYCLE COUNT ${dateLabel}`),
    [
      'SKU',
      'NAMA PRODUK',
      'STOK WMS',
      'STOK FISIK',
      'SELISIH SEBELUMNYA',
      'SELISIH HARI INI',
      'TOTAL SELISIH',
    ]
      .map(csvSafeCell)
      .join(','),
  ];

  lines.forEach((ln) => {
    const wms = Number(ln.stokWms ?? ln.sysQty ?? 0);
    const hasPhys =
      ln.stokFisik !== null &&
      ln.stokFisik !== undefined &&
      ln.stokFisik !== '' &&
      Number.isFinite(Number(ln.stokFisik));
    const hasPhysAlt =
      ln.physQty !== null &&
      ln.physQty !== undefined &&
      ln.physQty !== '' &&
      Number.isFinite(Number(ln.physQty));
    const phys = hasPhys ? Number(ln.stokFisik) : hasPhysAlt ? Number(ln.physQty) : '';
    const hasPrev =
      ln.selisihSebelumnya !== null &&
      ln.selisihSebelumnya !== undefined &&
      ln.selisihSebelumnya !== '' &&
      Number.isFinite(Number(ln.selisihSebelumnya));
    const hasPrevAlt =
      ln.prevDiff !== null &&
      ln.prevDiff !== undefined &&
      ln.prevDiff !== '' &&
      Number.isFinite(Number(ln.prevDiff));
    const prevDiff = hasPrev
      ? Number(ln.selisihSebelumnya)
      : hasPrevAlt
      ? Number(ln.prevDiff)
      : '';
    const totalDiff = typeof phys === 'number' ? phys - wms : '';
    const todayDiff =
      typeof totalDiff === 'number'
        ? typeof prevDiff === 'number'
          ? totalDiff - prevDiff
          : totalDiff
        : '';

    rows.push(
      [
        String(ln.sku || ''),
        String(ln.nama || ''),
        wms,
        phys,
        prevDiff,
        todayDiff,
        totalDiff,
      ]
        .map(csvSafeCell)
        .join(',')
    );
  });

  return rows.join('\r\n');
}

function getPinSessionRoleFromToken(
  pinToken: string | null | undefined,
  expectedEmail?: string | null
): 'admin' | 'super_admin' | null {
  if (!pinToken || typeof pinToken !== 'string') return null;
  const parts = pinToken.split('.');
  if (parts.length !== 2 || !parts[0]) return null;
  try {
    let b64 = parts[0].replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4) b64 += '=';
    const obj = JSON.parse(atob(b64)) as { sub?: string; role?: string; exp?: number };
    if (!obj || typeof obj.exp !== 'number' || Date.now() > obj.exp) return null;
    if (expectedEmail && obj.sub && String(obj.sub).trim().toLowerCase() !== expectedEmail.trim().toLowerCase()) {
      return null;
    }
    if (obj.role === 'admin' || obj.role === 'super_admin') return obj.role;
    return null;
  } catch {
    return null;
  }
}

function tokenScopeKey(token: string | null | undefined, fallback: string): string {
  if (!token || typeof token !== 'string') return fallback;
  const trimmed = token.trim();
  if (!trimmed) return fallback;
  const dotIdx = trimmed.lastIndexOf('.');
  const suffix = dotIdx >= 0 && dotIdx < trimmed.length - 1 ? trimmed.slice(dotIdx + 1) : trimmed.slice(-24);
  return `${trimmed.length}:${suffix.slice(-24)}`;
}

interface RequestJsonOptions {
  useEtag?: boolean;
  dedupKey?: string;
}

const etagResponseCache = new Map<string, { etag: string; data: unknown }>();
const inflightGetMap = new Map<string, Promise<unknown>>();
const shortGetTtlCache = new Map<string, { expiresAt: number; data: unknown }>();
let pinTokenProvider: (() => string | null) | null = null;
const uiCacheClearCallbacks = new Set<() => void>();

// An expired search should neither retain its payload indefinitely nor be
// reinserted by a request that started before the next stock mutation.
let cacheGeneration = 0;
function rememberResponse(key:string,entry:{expiresAt:number;data:unknown},generation:number) {
  if (generation!==cacheGeneration) return;
  const now=Date.now();
  for (const [k,v] of shortGetTtlCache) if (v.expiresAt<=now) shortGetTtlCache.delete(k);
  if (shortGetTtlCache.size>=40) shortGetTtlCache.delete(shortGetTtlCache.keys().next().value!);
  shortGetTtlCache.set(key,entry);
}

export function registerUiCacheClearer(fn: () => void): void {
  uiCacheClearCallbacks.add(fn);
}

export function clearAllClientCaches(): void {
  cacheGeneration++;
  inflightGetMap.clear();
  etagResponseCache.clear();
  shortGetTtlCache.clear();
  for (const cb of uiCacheClearCallbacks) {
    try {
      cb();
    } catch {
      // ignore cache clearer errors
    }
  }
}

function clearBridgeCaches(prefix?: string): void {
  if (!prefix) {
    clearAllClientCaches();
    return;
  }
  cacheGeneration++;
  for (const k of inflightGetMap.keys()) if (k.includes(prefix)) inflightGetMap.delete(k);
  for (const k of etagResponseCache.keys()) {
    if (k.includes(prefix)) etagResponseCache.delete(k);
  }
  for (const k of shortGetTtlCache.keys()) {
    if (k.includes(prefix)) shortGetTtlCache.delete(k);
  }
}

async function requestJson<T>(url: string, init?: RequestInit, opts?: RequestJsonOptions): Promise<T> {
  const method = String(init?.method || 'GET').toUpperCase();
  const rawHeaders = (init?.headers || {}) as Record<string, string>;
  const authScope = tokenScopeKey(rawHeaders['X-App-Auth'], 'cookie');
  const pinScope = tokenScopeKey(rawHeaders['X-Pin-Token'], 'nopin');
  const cacheKey = `${authScope}|${pinScope}|${url}`;

  if (method === 'GET' && opts?.dedupKey) {
    const existing = inflightGetMap.get(cacheKey);
    if (existing) {
      return existing as Promise<T>;
    }
  }

  const generation=cacheGeneration;
  const runFetch = async (): Promise<T> => {
    const reqHeaders: Record<string, string> = {
      'X-Requested-With': 'XMLHttpRequest',
      ...rawHeaders,
    };
    const cachedEtag = method === 'GET' && opts?.useEtag ? etagResponseCache.get(cacheKey) : undefined;
    if (cachedEtag?.etag) {
      reqHeaders['If-None-Match'] = cachedEtag.etag;
    }

    const res = await fetch(url, {
      credentials: 'include',
      ...init,
      headers: reqHeaders,
    });

    if ((url.startsWith('/api/warehouse/state?') || url === '/api/warehouse/state') &&
        (res.ok || [304, 409, 422].includes(res.status))) {
      setRevisionChannel(res.headers.get('X-Warehouse-Channel'));
      setWarehouseLiveToken(res.headers.get('X-Warehouse-Live'));
    }
    const serverTimeHeader = res.headers.get('X-Server-Time');
    if (serverTimeHeader) {
      syncServerClockOffset(Number(serverTimeHeader));
    }

    if (res.status === 304 && cachedEtag) {
      return cachedEtag.data as T;
    }

    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (typeof data.serverTimeMs === 'number') {
      syncServerClockOffset(data.serverTimeMs);
    }

    if (!res.ok) {
      const err = new Error(
        typeof data.error === 'string' && data.error
          ? data.error
          : `Permintaan server gagal (${res.status})`
      ) as Error & {
        status?: number;
        needsSetup?: boolean;
        conflict?: boolean;
        conflictMode?: 'full' | 'delta';
        revision?: number;
        updatedAt?: number;
        updatedBy?: string;
        warehousesMeta?: WarehouseMetaRecord[];
        auditLogsMeta?: Record<string, { total: number; returned: number }>;
        delta?: WarehouseSnapshotDelta;
        latest?: unknown;
        storageMode?: string;
        missingEnvVars?: string[];
      };
      err.status = res.status;
      if (typeof data.needsSetup === 'boolean') err.needsSetup = data.needsSetup;
      if (typeof data.conflict === 'boolean') err.conflict = data.conflict;
      if (data.mode === 'full' || data.mode === 'delta') err.conflictMode = data.mode;
      if (typeof data.revision === 'number') err.revision = data.revision;
      if (typeof data.updatedAt === 'number') err.updatedAt = data.updatedAt;
      if (typeof data.updatedBy === 'string') err.updatedBy = data.updatedBy;
      if (Array.isArray(data.warehousesMeta)) err.warehousesMeta = data.warehousesMeta as WarehouseMetaRecord[];
      if (data.auditLogsMeta && typeof data.auditLogsMeta === 'object') {
        err.auditLogsMeta = data.auditLogsMeta as Record<string, { total: number; returned: number }>;
      }
      if (data.delta && typeof data.delta === 'object') err.delta = data.delta as WarehouseSnapshotDelta;
      if (data.latest && typeof data.latest === 'object') err.latest = data.latest;
      if (typeof data.storageMode === 'string') err.storageMode = data.storageMode;
      if (Array.isArray(data.missingEnvVars)) err.missingEnvVars = data.missingEnvVars as string[];
      throw err;
    }

    if (generation===cacheGeneration && method === 'GET' && opts?.useEtag) {
      const etag = res.headers.get('ETag');
      if (etag) {
        if (etagResponseCache.size >= 40) {
          const oldest = etagResponseCache.keys().next().value;
          if (oldest !== undefined) etagResponseCache.delete(oldest);
        }
        etagResponseCache.set(cacheKey, { etag, data });
      }
    }

    return data as T;
  };

  if (method === 'GET' && opts?.dedupKey) {
    const p = runFetch().finally(() => {
      if (inflightGetMap.get(cacheKey)===p) inflightGetMap.delete(cacheKey);
    });
    inflightGetMap.set(cacheKey, p);
    return p;
  }

  return runFetch();
}

function buildAuthHeaders(authToken?: string | null, pinToken?: string | null): Record<string, string> {
  const headers: Record<string, string> = {};
  if (authToken) {
    headers['X-App-Auth'] = authToken;
  }
  const resolvedPin = pinToken !== undefined ? pinToken : pinTokenProvider ? pinTokenProvider() : null;
  if (resolvedPin) {
    headers['X-Pin-Token'] = resolvedPin;
  }
  return headers;
}

export function initCloudBridge(): void {
  if (typeof window === 'undefined') return;

  let lastFirestoreSnap: CloudWarehouseSnapshot | null = null;
  let localSyncSeq = 0;

  const cloudApi = {
    getUser() {
      const u = auth.currentUser;
      if (!u) return null;
      return {
        uid: u.uid,
        email: u.email || '',
        displayName: u.displayName || u.email || 'Operator Gudang',
        emailVerified: Boolean(u.emailVerified),
        isBootstrappedSuperAdmin: isBootstrappedSuperAdminEmail(u.email),
      };
    },

    setPinTokenProvider(fn: (() => string | null) | null): void {
      pinTokenProvider = fn;
    },

    clearAllCaches(): void {
      clearAllClientCaches();
    },

    firebaseAuth: {
      signInWithGoogle,
      signOut: signOutFromFirebase,
      onAuthStateChanged: subscribeFirebaseAuthState,
      ensureProfile: ensureUserProfile,
    },

    appAuth: {
      async getStatus(authToken?: string | null): Promise<{
        configured: boolean;
        envManaged: boolean;
        authenticated: boolean;
        email: string | null;
        role: 'stockkeeper' | 'admin' | 'super_admin' | null;
        rememberDevice: boolean;
        token: string | null;
        storageMode: StorageMode;
        hasSessionSecret: boolean;
        productionEnvReady?: boolean;
        missingEnvVars?: string[];
      }> {
        type AuthStatusRes = {
          configured: boolean;
          envManaged: boolean;
          authenticated: boolean;
          email: string | null;
          role: 'stockkeeper' | 'admin' | 'super_admin' | null;
          rememberDevice: boolean;
          token: string | null;
          storageMode: StorageMode;
          hasSessionSecret: boolean;
          productionEnvReady?: boolean;
          missingEnvVars?: string[];
        };
        const generation=cacheGeneration;
        const ttlKey = `auth_status|${tokenScopeKey(authToken, 'cookie')}`;
        const hit = shortGetTtlCache.get(ttlKey);
        if (hit && Date.now() < hit.expiresAt) {
          return hit.data as AuthStatusRes;
        }
        const res = await requestJson<AuthStatusRes>(
          '/api/auth/status',
          {
            method: 'GET',
            headers: buildAuthHeaders(authToken, null),
          },
          { dedupKey: 'auth_status' }
        );
        rememberResponse(ttlKey, { expiresAt: Date.now() + 5000, data: res },generation);
        return res;
      },

      async setup(payload: {
        email: string;
        password: string;
        rememberDevice?: boolean;
      }): Promise<{
        token: string;
        email: string;
        role: 'stockkeeper' | 'admin' | 'super_admin';
        expiresAt: number;
        rememberDevice: boolean;
      }> {
        clearBridgeCaches();
        return requestJson('/api/auth/setup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
      },

      async login(payload: {
        email: string;
        password: string;
        rememberDevice?: boolean;
      }): Promise<{
        token: string;
        email: string;
        role: 'stockkeeper' | 'admin' | 'super_admin';
        expiresAt: number;
        rememberDevice: boolean;
      }> {
        clearBridgeCaches();
        return requestJson('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
      },

      async logout(): Promise<{ ok: boolean }> {
        clearBridgeCaches();
        return requestJson('/api/auth/logout', {
          method: 'POST',
        });
      },

      async listUsers(
        pinToken?: string | null,
        authToken?: string | null
      ): Promise<{
        storageMode: StorageMode;
        primaryEmail: string | null;
        primarySource: 'firestore' | 'env' | 'stored' | null;
        envUsers: OperatorUserInfo[];
        users: OperatorUserInfo[];
      }> {
        const curUser = auth.currentUser;
        if (!curUser) {
          return requestJson('/api/auth/users', {
            method: 'GET',
            headers: buildAuthHeaders(authToken, pinToken),
          });
        }
        const records = await listRoleAssignments();
        return {
          storageMode: 'firestore',
          primaryEmail: curUser?.email || null,
          primarySource: curUser?.email ? 'firestore' : null,
          envUsers: [],
          users: records.map((r) => ({
            email: r.email,
            name: r.displayName || r.email.split('@')[0],
            role: r.role,
            source: 'firestore',
            createdAt: r.createdAt,
            updatedAt: r.updatedAt,
          })),
        };
      },

      async saveUser(
        payload: {
          email: string;
          name?: string;
          password?: string;
          role?: 'stockkeeper' | 'admin' | 'super_admin';
          warehouseId?: string;
          warehouseName?: string;
        },
        pinToken?: string | null,
        authToken?: string | null
      ): Promise<{ ok: boolean; storageMode: StorageMode; users: OperatorUserInfo[] }> {
        if (!auth.currentUser) {
          return requestJson('/api/auth/users', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...buildAuthHeaders(authToken, pinToken),
            },
            body: JSON.stringify({
              email: payload.email,
              name: payload.name || '',
              password: payload.password || '',
            }),
          });
        }
        const records = await saveRoleAssignment({
          email: payload.email,
          displayName: payload.name,
          role: payload.role || 'stockkeeper',
          warehouseId: payload.warehouseId,
          warehouseName: payload.warehouseName,
        });
        return {
          ok: true,
          storageMode: 'firestore',
          users: records.map((r) => ({
            email: r.email,
            name: r.displayName || r.email.split('@')[0],
            role: r.role,
            source: 'firestore',
            createdAt: r.createdAt,
            updatedAt: r.updatedAt,
          })),
        };
      },

      async deleteUser(
        email: string,
        pinToken?: string | null,
        authToken?: string | null
      ): Promise<{ ok: boolean; storageMode: StorageMode; users: OperatorUserInfo[] }> {
        if (!auth.currentUser) {
          return requestJson('/api/auth/users', {
            method: 'DELETE',
            headers: {
              'Content-Type': 'application/json',
              ...buildAuthHeaders(authToken, pinToken),
            },
            body: JSON.stringify({ email }),
          });
        }
        const records = await deleteRoleAssignment(email);
        return {
          ok: true,
          storageMode: 'firestore',
          users: records.map((r) => ({
            email: r.email,
            name: r.displayName || r.email.split('@')[0],
            role: r.role,
            source: 'firestore',
            createdAt: r.createdAt,
            updatedAt: r.updatedAt,
          })),
        };
      },
    },

    pinAuth: {
      async getStatus(
        pinToken: string | null,
        authToken?: string | null
      ): Promise<{
        configured: boolean;
        envManaged: boolean;
        hasAdminPin: boolean;
        hasSuperAdminPin: boolean;
        sessionValid: boolean;
        sessionRole: 'admin' | 'super_admin' | null;
      }> {
        if (!auth.currentUser) {
          type PinStatusRes = {
            configured: boolean;
            envManaged: boolean;
            hasAdminPin: boolean;
            hasSuperAdminPin: boolean;
            sessionValid: boolean;
            sessionRole: 'admin' | 'super_admin' | null;
          };
          const generation=cacheGeneration;
          const ttlKey = `pin_status|${tokenScopeKey(authToken, 'cookie')}|${tokenScopeKey(pinToken, '')}`;
          const hit = shortGetTtlCache.get(ttlKey);
          if (hit && Date.now() < hit.expiresAt) {
            return hit.data as PinStatusRes;
          }
          const res = await requestJson<PinStatusRes>(
            '/api/pin/status',
            {
              method: 'GET',
              headers: buildAuthHeaders(authToken, pinToken),
            },
            { dedupKey: 'pin_status' }
          );
          rememberResponse(ttlKey, { expiresAt: Date.now() + 5000, data: res },generation);
          return res;
        }
        const st = await getFirestorePinStatus();
        const sessionRole = getPinSessionRoleFromToken(pinToken, auth.currentUser?.email);
        return {
          configured: st.configured,
          envManaged: false,
          hasAdminPin: st.hasAdminPin,
          hasSuperAdminPin: st.hasSuperAdminPin,
          sessionValid: Boolean(sessionRole),
          sessionRole,
        };
      },

      async setupPins(
        payload: { superAdminPin: string; adminPin: string; currentSuperAdminPin?: string },
        pinToken: string | null,
        authToken?: string | null
      ): Promise<{ token: string; role: 'admin' | 'super_admin'; expiresAt: number }> {
        clearBridgeCaches('pin_status');
        if (!auth.currentUser) {
          return requestJson('/api/pin/setup', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...buildAuthHeaders(authToken, pinToken),
            },
            body: JSON.stringify(payload),
          });
        }
        const sessionRole = getPinSessionRoleFromToken(pinToken, auth.currentUser?.email);
        return setupFirestorePins({
          superAdminPin: payload.superAdminPin,
          adminPin: payload.adminPin,
          currentSuperAdminPin: payload.currentSuperAdminPin,
          hasActiveSuperSession: sessionRole === 'super_admin',
        });
      },

      async verifyPin(
        targetRole: 'admin' | 'super_admin',
        pin: string,
        authToken?: string | null
      ): Promise<{ token: string; role: 'admin' | 'super_admin'; expiresAt: number }> {
        clearBridgeCaches('pin_status');
        if (!auth.currentUser) {
          return requestJson('/api/pin/verify', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...buildAuthHeaders(authToken),
            },
            body: JSON.stringify({ targetRole, pin }),
          });
        }
        return verifyFirestorePin(targetRole, pin);
      },
    },

    warehouse: {
      invalidateQueryCaches(): void {
        clearBridgeCaches('/api/warehouse/stock-active');
        clearBridgeCaches('/api/warehouse/all-stock');
        clearBridgeCaches('/api/warehouse/audit-logs');
        clearBridgeCaches('/api/warehouse/master-meta');
      },

      async getState(
        since?: number | null,
        authToken?: string | null,
        options?: { pinToken?: string | null; warehouseId?: string | null }
      ): Promise<SharedWarehouseStateResponse> {
        if (!auth.currentUser) {
          const sp = new URLSearchParams();
          sp.set('compact', '1');
          if (typeof since === 'number' && Number.isFinite(since) && since >= 0) {
            sp.set('since', String(since));
          }
          if (options?.warehouseId) {
            sp.set('warehouseId', options.warehouseId);
          }
          const stateRes = await requestJson<SharedWarehouseStateResponse>(
            `/api/warehouse/state?${sp.toString()}`,
            {
              method: 'GET',
              signal: AbortSignal.timeout(15000),
              headers: {...buildAuthHeaders(authToken, options?.pinToken),...deviceHeader(since)},
            },
            { useEtag: true, dedupKey: 'warehouse_state' }
          );
          if (stateRes && stateRes.changed) {
            clearBridgeCaches('/api/warehouse/stock-active');
            clearBridgeCaches('/api/warehouse/all-stock');
            clearBridgeCaches('/api/warehouse/audit-logs');
          }
          return stateRes;
        }
        const snap = await pullAllWarehousesFromFirestore();
        lastFirestoreSnap = JSON.parse(JSON.stringify(snap)) as CloudWarehouseSnapshot;
        localSyncSeq += 1;
        return {
          changed: true,
          mode: 'full',
          revision: localSyncSeq,
          updatedAt: Date.now(),
          updatedBy: auth.currentUser?.email || '',
          warehousesMeta: snap.warehousesMeta,
          warehouses: snap.warehouses as unknown as Record<string, Record<string, unknown>>,
          storageMode: 'firestore',
        };
      },

      async getStockActive(
        params: StockActiveQueryParams,
        authToken?: string | null
      ): Promise<StockActivePageResponse> {
        const sp = new URLSearchParams();
        sp.set('warehouseId', params.warehouseId);
        if (typeof params.page === 'number') sp.set('page', String(params.page));
        if (typeof params.limit === 'number') sp.set('limit', String(params.limit));
        if (params.status && params.status !== 'all') sp.set('status', params.status);
        if (params.category) sp.set('category', params.category);
        if (params.q) sp.set('q', params.q);
        if (params.fields && params.fields.length > 0) sp.set('fields', params.fields.join(','));
        const url = `/api/warehouse/stock-active?${sp.toString()}`;
        const generation=cacheGeneration;
        const ttlKey = `ttl:${tokenScopeKey(authToken, 'cookie')}|${tokenScopeKey(pinTokenProvider?.(), 'nopin')}|${url}`;
        const hit = shortGetTtlCache.get(ttlKey);
        if (hit && Date.now() < hit.expiresAt) {
          return hit.data as StockActivePageResponse;
        }
        const res = await requestJson<StockActivePageResponse>(
          url,
          {
            method: 'GET',
            headers: buildAuthHeaders(authToken),
          },
          { useEtag: true, dedupKey: 'stock_active' }
        );
        rememberResponse(ttlKey, { expiresAt: Date.now() + 20000, data: res },generation);
        return res;
      },

      async getAllStockSku(
        params: AllStockSkuQueryParams,
        authToken?: string | null
      ): Promise<AllStockSkuPageResponse> {
        const sp = new URLSearchParams();
        sp.set('scope', 'sku');
        sp.set('warehouseId', params.warehouseId);
        if (typeof params.page === 'number') sp.set('page', String(params.page));
        if (typeof params.limit === 'number') sp.set('limit', String(params.limit));
        if (params.status && params.status !== 'all') sp.set('status', params.status);
        if (params.sort) sp.set('sort', params.sort);
        if (params.q) sp.set('q', params.q);
        if (params.groupKey) sp.set('groupKey', params.groupKey);
        sp.set('includeLocations', params.includeLocations ? '1' : '0');
        if (params.fields && params.fields.length > 0) sp.set('fields', params.fields.join(','));
        const url = `/api/warehouse/all-stock?${sp.toString()}`;
        const generation=cacheGeneration;
        const ttlKey = `ttl:${tokenScopeKey(authToken, 'cookie')}|${tokenScopeKey(pinTokenProvider?.(), 'nopin')}|${url}`;
        const hit = shortGetTtlCache.get(ttlKey);
        if (hit && Date.now() < hit.expiresAt) {
          return hit.data as AllStockSkuPageResponse;
        }
        const res = await requestJson<AllStockSkuPageResponse>(
          url,
          {
            method: 'GET',
            headers: buildAuthHeaders(authToken),
          },
          { useEtag: true, dedupKey: 'all_stock_sku' }
        );
        rememberResponse(ttlKey, { expiresAt: Date.now() + 20000, data: res },generation);
        return res;
      },

      async getAllWarehousesMatrix(
        params: AllWarehousesMatrixQueryParams,
        authToken?: string | null
      ): Promise<AllWarehousesMatrixPageResponse> {
        const sp = new URLSearchParams();
        sp.set('scope', 'matrix');
        if (typeof params.page === 'number') sp.set('page', String(params.page));
        if (typeof params.limit === 'number') sp.set('limit', String(params.limit));
        if (params.q) sp.set('q', params.q);
        const url = `/api/warehouse/all-stock?${sp.toString()}`;
        const generation=cacheGeneration;
        const ttlKey = `ttl:${tokenScopeKey(authToken, 'cookie')}|${tokenScopeKey(pinTokenProvider?.(), 'nopin')}|${url}`;
        const hit = shortGetTtlCache.get(ttlKey);
        if (hit && Date.now() < hit.expiresAt) {
          return hit.data as AllWarehousesMatrixPageResponse;
        }
        const res = await requestJson<AllWarehousesMatrixPageResponse>(
          url,
          {
            method: 'GET',
            headers: buildAuthHeaders(authToken),
          },
          { useEtag: true, dedupKey: 'all_stock_matrix' }
        );
        rememberResponse(ttlKey, { expiresAt: Date.now() + 20000, data: res },generation);
        return res;
      },

      async getMasterMeta(
        params: MasterMetaQueryParams,
        authToken?: string | null
      ): Promise<MasterMetaResponse> {
        const sp = new URLSearchParams();
        if (params.warehouseId) sp.set('warehouseId', params.warehouseId);
        if (params.include && params.include.length > 0) sp.set('include', params.include.join(','));
        const url = `/api/warehouse/master-meta?${sp.toString()}`;
        const generation=cacheGeneration;
        const ttlKey = `ttl:${tokenScopeKey(authToken, 'cookie')}|${tokenScopeKey(pinTokenProvider?.(), 'nopin')}|${url}`;
        const hit = shortGetTtlCache.get(ttlKey);
        if (hit && Date.now() < hit.expiresAt) {
          return hit.data as MasterMetaResponse;
        }
        const res = await requestJson<MasterMetaResponse>(
          url,
          {
            method: 'GET',
            headers: buildAuthHeaders(authToken),
          },
          { useEtag: true, dedupKey: 'master_meta' }
        );
        rememberResponse(ttlKey, { expiresAt: Date.now() + 60000, data: res },generation);
        return res;
      },

      async getAuditLogs(
        params: AuditLogsQueryParams,
        authToken?: string | null
      ): Promise<AuditLogsPageResponse> {
        const sp = new URLSearchParams();
        sp.set('warehouseId', params.warehouseId);
        if (typeof params.offset === 'number') sp.set('offset', String(params.offset));
        if (typeof params.limit === 'number') sp.set('limit', String(params.limit));
        if (params.module && params.module !== 'all') sp.set('module', params.module);
        if (params.action && params.action !== 'all') sp.set('action', params.action);
        if (params.actor) sp.set('actor', params.actor);
        if (params.from) sp.set('from', params.from);
        if (params.to) sp.set('to', params.to);
        if (params.q) sp.set('q', params.q);
        return requestJson<AuditLogsPageResponse>(
          `/api/warehouse/audit-logs?${sp.toString()}`,
          {
            method: 'GET',
            headers: buildAuthHeaders(authToken),
          },
          { useEtag: true, dedupKey: 'audit_logs' }
        );
      },

      async saveState(
        payload: {
          mode?: 'full' | 'delta';
          baseRevision?: number;
          forceOverwrite?: boolean;
          warehousesMeta?: WarehouseMetaRecord[];
          warehouses?: Record<string, Record<string, unknown>>;
          delta?: WarehouseSnapshotDelta;
        },
        authToken?: string | null,
        pinToken?: string | null
      ): Promise<SaveWarehouseStateResult> {
        if (!auth.currentUser) {
          const bodyObj =
            payload.mode === 'delta' && payload.delta
              ? {
                  mode: 'delta',
                  baseRevision: Number(payload.baseRevision || 0),
                  ...(payload.forceOverwrite ? { forceOverwrite: true } : {}),
                  delta: payload.delta,
                }
              : {
                  mode: 'full',
                  baseRevision: Number(payload.baseRevision || 0),
                  ...(payload.forceOverwrite ? { forceOverwrite: true } : {}),
                  warehousesMeta: payload.warehousesMeta || [],
                  warehouses: payload.warehouses || {},
                };
          const saved = await requestJson<SaveWarehouseStateResult>('/api/warehouse/state', {
            method: 'PUT',
            headers: {
              'Content-Type': 'application/json',
              ...buildAuthHeaders(authToken, pinToken), ...deviceHeader(payload.baseRevision),
            },
            body: JSON.stringify(bodyObj),
          });
          clearBridgeCaches('/api/warehouse/');
          return saved;
        }
        const nextSnap: CloudWarehouseSnapshot = {
          warehousesMeta: (payload.warehousesMeta || []).map((m, idx) => ({
            id: m.id,
            nama: m.nama,
            legacy: Boolean(m.legacy),
            order: idx,
          })),
          warehouses: (payload.warehouses || {}) as unknown as CloudWarehouseSnapshot['warehouses'],
        };
        await pushWarehouseSnapshotDiffToFirestore(lastFirestoreSnap, nextSnap);
        lastFirestoreSnap = JSON.parse(JSON.stringify(nextSnap)) as CloudWarehouseSnapshot;
        localSyncSeq += 1;
        return {
          ok: true,
          revision: localSyncSeq,
          updatedAt: Date.now(),
          updatedBy: auth.currentUser?.email || '',
          storageMode: 'firestore',
        };
      },

      subscribeRealtime(warehouseIds: string[], onRemoteUpdate: () => void): void {
        if (!auth.currentUser) {
          stopFirestoreRealtime();
          return;
        }
        subscribeFirestoreRealtime(warehouseIds, onRemoteUpdate);
      },

      stopRealtime(): void {
        stopFirestoreRealtime();
      },
    },

    api: {
      async downloadCycleCountCsv(
        lines: Array<Record<string, unknown>>,
        tgl: string,
        warehouseName?: string
      ): Promise<string> {
        return generateCycleCountCsvLocally(lines, tgl, warehouseName);
      },
    },
  };

  (window as unknown as Record<string, unknown>).__sgpCloud = cloudApi;
}

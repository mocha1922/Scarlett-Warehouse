import type {
  AppRole,
  AuthStatusCache,
  PinStatusCache,
  ReportFilterState,
  SearchFilterState,
  SharedSyncState,
  SyncMeta,
  WarehouseRegistry,
} from '../types.ts';

export const REG_KEY = 'sgp1_W';
export const THEME_KEY = 'sgp1_theme';
export const FIELDS = [
  'master',
  'lokasi',
  'suppliers',
  'opening',
  'allstock',
  'masuk',
  'keluar',
  'pindah',
  'defect',
  'batches',
  'cycleCounts',
  'inboundRegister',
  'auditLogs',
  'lokasiMeta',
  'supplierMeta',
  'cutoff',
  'min',
  'mode',
  'cover',
  'expMonths',
] as const;

export const SYNC_META_KEY = 'sgp1_sync_meta';
export const SYNC_BASE_KEY = 'sgp1_sync_base';
export const AUTH_TOKEN_KEY = 'sgp1_auth_token';
export const AUTH_SESSION_TOKEN_KEY = 'sgp1_auth_session_token';
export const AUTH_REMEMBER_KEY = 'sgp1_auth_remember';
export const PIN_TOKEN_KEY = 'sgp1_pin_token';
export const PIN_ROLE_KEY = 'sgp1_pin_role';
export const ACTIVE_TAB_KEY = 'sgp1_active_tab';
export const SOUND_KEY = 'sgp1_sound';

export const ROLE_LABELS: Record<AppRole, string> = {
  stockkeeper: 'Stockkeeper',
  admin: 'Admin',
  super_admin: 'Super Admin',
};

export const SECONDARY_TABS = new Set([
  'defect',
  'expire',
  'cyclecount',
  'opname',
  'semua',
  'analitik',
  'cek',
  'gudang',
  'master',
  'pengaturan',
]);

export const ICONS: Record<string, string> = {
  dashboard:
    '<rect x="3" y="3" width="7" height="9" rx="1.5"/><rect x="14" y="3" width="7" height="5" rx="1.5"/><rect x="14" y="12" width="7" height="9" rx="1.5"/><rect x="3" y="16" width="7" height="5" rx="1.5"/>',
  masuk: '<path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 20h14"/>',
  inbound: '<path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>',
  keluar: '<path d="M12 15V3"/><path d="m7 8 5-5 5 5"/><path d="M5 20h14"/>',
  whatsapp:
    '<path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5Z"/>',
  shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/>',
  defect:
    '<path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
  expire: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  pindah:
    '<path d="M5 9l-3 3 3 3"/><path d="M9 5l3-3 3 3"/><path d="M15 19l-3 3-3-3"/><path d="M19 9l3 3-3 3"/><path d="M2 12h20"/><path d="M12 2v20"/>',
  opname: '<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M9 7h6"/><path d="m9 13 2 2 4-4"/>',
  combinedcyclecount: '<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M9 7h6"/><path d="m9 13 2 2 4-4"/>',
  cyclecount:
    '<circle cx="12" cy="12" r="9"/><path d="m9 12 2 2 4-4"/><path d="M12 3v2"/><path d="M12 19v2"/><path d="M3 12h2"/><path d="M19 12h2"/>',
  stok:
    '<path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/><path d="m3.3 7 8.7 5 8.7-5"/><path d="M12 22V12"/>',
  semua:
    '<path d="M12 2 2 7l10 5 10-5-10-5Z"/><path d="m2 12 10 5 10-5"/><path d="m2 17 10 5 10-5"/>',
  analitik: '<path d="M3 3v18h18"/><path d="M7 16v-4"/><path d="M12 16V8"/><path d="M17 16v-6"/>',
  cek: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/><path d="m9 12 2 2 4-4"/>',
  audit: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/>',
  lemburan: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/><path d="M16 3.5l2.5 2.5"/><path d="M8 3.5L5.5 6"/>',
  wf_dashboard: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
  wf_absensi: '<rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/><path d="m9 16 2 2 4-4"/>',
  wf_sp: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><polyline points="14 2 14 8 20 8"/><line x1="12" y1="11" x2="12" y2="15"/><line x1="12" y1="18" x2="12.01" y2="18"/>',
  wf_laporan: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="13" y2="17"/>',
  anc_connection: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
  anc_comparison: '<path d="M16 3h5v5"/><path d="M8 21H3v-5"/><path d="M21 3l-7 7"/><path d="M3 21l7-7"/><path d="M16 21h5v-5"/><path d="M21 21l-7-7"/>',
  anc_history: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/>',
  anc_reports: '<path d="M3 3v18h18"/><path d="M7 16v-4"/><path d="M12 16V8"/><path d="M17 16v-6"/>',
  anc_settings: '<circle cx="12" cy="12" r="3"/><path d="M12 1v2"/><path d="M12 21v2"/><path d="m4.22 4.22 1.42 1.42"/><path d="m18.36 18.36 1.42 1.42"/><path d="M1 12h2"/><path d="M21 12h2"/><path d="m4.22 19.78 1.42-1.42"/><path d="m18.36 5.64 1.42-1.42"/>',
  sidebarCollapse: '<rect x="3" y="3" width="18" height="18" rx="2"/><line x1="9" y1="3" x2="9" y2="21"/>',
  gudang:
    '<path d="M3 21h18"/><path d="M5 21V7l8-4v18"/><path d="M19 21V11l-6-4"/><path d="M9 9v.01"/><path d="M9 12v.01"/><path d="M9 15v.01"/>',
  master:
    '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>',
  pengaturan:
    '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"/>',
  menu: '<line x1="4" y1="6" x2="20" y2="6"/><line x1="4" y1="12" x2="20" y2="12"/><line x1="4" y1="18" x2="20" y2="18"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/>',
  moon: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>',
  autoTheme:
    '<circle cx="12" cy="12" r="9"/><path d="M12 3v18"/><path d="M12 8l5-3"/><path d="M12 13l5-3"/><path d="M12 18l5-3"/>',
  download:
    '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
  table:
    '<rect x="3" y="4" width="18" height="16" rx="2"/><line x1="3" y1="10" x2="21" y2="10"/><line x1="9" y1="10" x2="9" y2="20"/>',
};

let toastListener: ((msg: string, type?: string) => void) | null = null;
export function registerToastHandler(fn: (msg: string, type?: string) => void): void {
  toastListener = fn;
}

const WAREHOUSE_RECOVERY_KEY = 'sgp1_storage_recovery';
const warehouseFields = new Set<string>([...FIELDS, 'updatedAt']);
const warehouseCache = new Map<string, string>();
let warehouseStorage: IDBDatabase | null = null;
let storageWrites = new Map<string, string | null>();
let storageWriteScheduled = false;
let storageWarningShown = false;
let storageTransactions = 0;
const failedStorageKeys = new Set<string>();

function protectStorageWrite(event: BeforeUnloadEvent): void {
  if (storageWriteScheduled || storageTransactions > 0 || failedStorageKeys.size > 0) {
    event.preventDefault();
    event.returnValue = '';
  }
}

function refreshStorageCloseGuard(): void {
  if (storageWriteScheduled || storageTransactions > 0 || failedStorageKeys.size > 0) {
    window.addEventListener('beforeunload', protectStorageWrite);
  } else {
    window.removeEventListener('beforeunload', protectStorageWrite);
  }
}

function isWarehouseStorageKey(key: string): boolean {
  if (key === SYNC_BASE_KEY || key === SYNC_META_KEY || warehouseFields.has(key)) return true;
  if (!key.startsWith('wh_')) return false;
  return warehouseFields.has(key.slice(key.lastIndexOf('_') + 1));
}

function reportStorageError(): void {
  appState.storageQuotaError = true;
  document.getElementById('storage-banner')?.classList.add('visible');
  if (!storageWarningShown && toastListener) {
    storageWarningShown = true;
    toastListener('Perubahan belum berhasil disimpan di perangkat. Jangan tutup halaman sebelum tersinkron.', 'err');
  }
}

function queueWarehouseWrite(key: string, value: string | null): void {
  storageWrites.set(key, value);
  if (storageWriteScheduled) return;
  storageWriteScheduled = true;
  refreshStorageCloseGuard();
  queueMicrotask(() => {
    storageWriteScheduled = false;
    const writes = storageWrites;
    storageWrites = new Map();
    function fallBackToLocalStorage() {
      const recovered = new Set<string>();
      try {
        for (const key of JSON.parse(localStorage.getItem(WAREHOUSE_RECOVERY_KEY) || '[]')) recovered.add(key);
      } catch { /* No local recovery marker was available. */ }
      for (const [name, raw] of writes) {
        const desired = warehouseCache.get(name) ?? null;
        if (desired !== raw) continue;
        try {
          if (raw === null) localStorage.removeItem(name);
          else localStorage.setItem(name, raw);
          recovered.add(name);
          localStorage.setItem(WAREHOUSE_RECOVERY_KEY, JSON.stringify([...recovered]));
          failedStorageKeys.delete(name);
        } catch {
          failedStorageKeys.add(name);
          reportStorageError();
        }
      }
      refreshStorageCloseGuard();
      reportStorageError();
    }
    try {
      const tx = warehouseStorage!.transaction('cache', 'readwrite');
      storageTransactions++;
      tx.onabort = () => {
        storageTransactions--;
        fallBackToLocalStorage();
      };
      tx.oncomplete = () => {
        storageTransactions--;
        writes.forEach((raw, name) => {
          if ((warehouseCache.get(name) ?? null) === raw) failedStorageKeys.delete(name);
        });
        refreshStorageCloseGuard();
        try {
          const recovered = JSON.parse(localStorage.getItem(WAREHOUSE_RECOVERY_KEY) || '[]');
          if (!Array.isArray(recovered) || !recovered.length) return;
          const remaining = recovered.filter(name => {
            if (!writes.has(name) || (warehouseCache.get(name) ?? null) !== writes.get(name)) return true;
            localStorage.removeItem(name);
            return false;
          });
          if (remaining.length) localStorage.setItem(WAREHOUSE_RECOVERY_KEY, JSON.stringify(remaining));
          else localStorage.removeItem(WAREHOUSE_RECOVERY_KEY);
        } catch { /* The IndexedDB transaction already committed. */ }
      };
      const cache = tx.objectStore('cache');
      for (const [name, raw] of writes) {
        if (raw === null) cache.delete(name);
        else cache.put(raw, name);
      }
    } catch {
      fallBackToLocalStorage();
    }
  });
}

export async function openWarehouseStorage(): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  let database: IDBDatabase | null = null;
  try {
    database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('scarlett-warehouse-local', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('cache');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('Warehouse storage is blocked'));
    });
    const legacy = new Map<string, string>();
    let recoveryKeys: string[] = [];
    try {
      const recovery = JSON.parse(localStorage.getItem(WAREHOUSE_RECOVERY_KEY) || '[]');
      if (Array.isArray(recovery)) recoveryKeys = recovery.filter(key => typeof key === 'string' && isWarehouseStorageKey(key));
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key || !isWarehouseStorageKey(key)) continue;
        const raw = localStorage.getItem(key);
        if (raw !== null) legacy.set(key, raw);
      }
    } catch {
      // IndexedDB may still be usable when localStorage is restricted.
    }
    const db = database;
    const loaded = await new Promise<Map<string, string>>((resolve, reject) => {
      const values = new Map<string, string>();
      const tx = db.transaction('cache', 'readwrite');
      tx.oncomplete = () => resolve(values);
      tx.onabort = () => reject(tx.error);
      const cache = tx.objectStore('cache');
      const cursor = cache.openCursor();
      cursor.onsuccess = () => {
        const entry = cursor.result;
        if (entry) {
          if (typeof entry.key === 'string' && typeof entry.value === 'string') values.set(entry.key, entry.value);
          entry.continue();
          return;
        }
        for (const key of recoveryKeys) {
          const raw = legacy.get(key);
          if (raw === undefined) {
            values.delete(key);
            cache.delete(key);
          } else {
            values.set(key, raw);
            cache.put(raw, key);
          }
        }
        for (const [key, raw] of legacy) {
          if (!values.has(key)) {
            values.set(key, raw);
            cache.put(raw, key);
          }
        }
      };
    });
    for (const [key, raw] of loaded) warehouseCache.set(key, raw);
    warehouseStorage = db;
    try { localStorage.removeItem(WAREHOUSE_RECOVERY_KEY); } catch { /* Storage may be restricted. */ }
    // Retain any legacy value that differs, including data written by an older tab.
    for (const [key, raw] of legacy) {
      try {
        if (loaded.get(key) === raw && localStorage.getItem(key) === raw) localStorage.removeItem(key);
      } catch {
        break;
      }
    }
    const meta = loadInitialSyncMeta();
    const restoredBase = safeGet<any>(SYNC_BASE_KEY, null);
    const restoredIds =
      restoredBase && restoredBase.warehouses && typeof restoredBase.warehouses === 'object'
        ? Object.keys(restoredBase.warehouses)
        : [];
    const knownMetaIds =
      restoredBase && Array.isArray(restoredBase.warehousesMeta)
        ? restoredBase.warehousesMeta.map((w: any) => String(w?.id || '')).filter(Boolean)
        : [];
    Object.assign(appState.sharedSyncState, meta, {
      dirty: meta.pending,
      snapshot: restoredBase,
      lastSyncedSnapshot: restoredBase,
      ...(restoredIds.length
        ? {
            hydratedWarehouseIds: restoredIds,
            partialWarehouses: knownMetaIds.some((id: string) => !restoredIds.includes(id)),
          }
        : {}),
    });
  } catch {
    database?.close();
    // Existing browsers can continue using the legacy storage.
  }
}

export function safeGet<T = any>(key: string, fallback: T): T {
  try {
    const raw = safeGetRaw(key);
    if (raw === null || raw === undefined) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function safeGetRaw(key: string): string | null {
  if (warehouseStorage && isWarehouseStorageKey(key)) return warehouseCache.get(key) ?? null;
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function safeSet(key: string, val: unknown): boolean {
  try {
    const raw = JSON.stringify(val) ?? 'null';
    if (warehouseStorage && isWarehouseStorageKey(key)) {
      if (warehouseCache.get(key) !== raw) {
        warehouseCache.set(key, raw);
        queueWarehouseWrite(key, raw);
      }
    } else {
      localStorage.setItem(key, raw);
    }
    return true;
  } catch {
    reportStorageError();
    return false;
  }
}

export function safeSetRaw(key: string, val: string): void {
  try {
    localStorage.setItem(key, String(val));
  } catch {
    // ignore storage quota errors on raw flags
  }
}

export function safeDel(key: string): void {
  if (warehouseStorage && isWarehouseStorageKey(key)) {
    warehouseCache.delete(key);
    queueWarehouseWrite(key, null);
    return;
  }
  try {
    localStorage.removeItem(key);
  } catch {
    // ignore
  }
}

export function sessionGetRaw(key: string): string | null {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

export function sessionSetRaw(key: string, val: string | null | undefined): void {
  try {
    if (val === null || val === undefined || val === '') sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, String(val));
  } catch {
    // ignore
  }
}

function loadInitialSyncMeta(): SyncMeta {
  const m = safeGet<Partial<SyncMeta> | null>(SYNC_META_KEY, null);
  return {
    revision: m && typeof m.revision === 'number' ? m.revision : 0,
    updatedAt: m && typeof m.updatedAt === 'number' ? m.updatedAt : 0,
    updatedBy: m && typeof m.updatedBy === 'string' ? m.updatedBy : '',
    pending: Boolean(m && m.pending),
    lastSyncedAt: m && typeof m.lastSyncedAt === 'number' && Number.isFinite(m.lastSyncedAt) ? m.lastSyncedAt : 0,
    pendingMutationId: m && typeof m.pendingMutationId === 'string' ? m.pendingMutationId : '',
  };
}

function readInitialAuth() {
  safeDel(AUTH_TOKEN_KEY);
  sessionSetRaw(AUTH_SESSION_TOKEN_KEY, '');
  sessionSetRaw(PIN_TOKEN_KEY, '');
  sessionSetRaw(PIN_ROLE_KEY, '');
  return {
    rememberDevice: safeGetRaw(AUTH_REMEMBER_KEY) !== '0',
    token: '',
    email: '',
    pinToken: '',
    pinRole: null as 'admin' | 'super_admin' | null,
  };
}

const initMeta = loadInitialSyncMeta();
const initAuth = readInitialAuth();
const rawSavedTabOnBoot = sessionGetRaw(ACTIVE_TAB_KEY);
const savedTabOnBoot = rawSavedTabOnBoot === 'transfer' ? 'masuk' : rawSavedTabOnBoot;

export interface AppStateContainer {
  initialHtmlSnapshot: string;
  storageQuotaError: boolean;
  W: WarehouseRegistry;
  sharedSyncState: SharedSyncState;
  currentTab: string;
  searchState: SearchFilterState;
  stokViewTab: 'lokasi' | 'sku';
  stokFilter: string;
  stokSkuFilter: string;
  stokCategoryFilter: string;
  stokPage: number;
  stokSkuPage: number;
  stokPageSize: number;
  semuaPage: number;
  semuaPageSize: number;
  stokDataVersion: number;
  stokSkuSort: 'qty_desc' | 'qty_asc' | 'nama_asc' | 'sku_asc';
  defectFilter: string;
  expFilter: string;
  otherMenusOpen: boolean;
  inboundFilter: string;
  inboundPeriod: string;
  inboundFrom: string;
  inboundTo: string;
  inboundSearch: string;
  inboundRegisterOpen: boolean;
  suratJalanDraft: {
    adminName: string;
    tgl: string;
    supplier: string;
    po_delivery_number: string;
    vehicle_plate_number: string;
    driver_name: string;
    manualOpen: boolean;
    editRegisterIdx: number | null;
    manualProductText: string;
    manualBarcode: string;
    manualSku: string;
    manualQty: string;
  };
  masukPeriod: string;
  masukFrom: string;
  masukTo: string;
  masukStatus: string;
  keluarPeriod: string;
  keluarFrom: string;
  keluarTo: string;
  reportFilter: ReportFilterState;
  auditFilter: {
    q: string;
    module: string;
    action: string;
    actor: string;
    from: string;
    to: string;
  };
  masterSearch: string;
  lokasiSearch: string;
  masterEditIdx: number | null;
  lokasiEditIdx: number | null;
  masterInputMode: 'single' | 'bulk';
  lokasiInputMode: 'single' | 'bulk';
  rapidScanKeluar: boolean;
  lastRapidKeluarId: string;
  settingsTab: string;
  appAuthRememberDevice: boolean;
  appAuthToken: string;
  appAuthEmail: string;
  appAuthSessionRole: AppRole | null;
  appAuthStatusCache: AuthStatusCache;
  pinSessionToken: string;
  pinSessionRole: 'admin' | 'super_admin' | null;
  rolePreviewOverride: AppRole | '';
  pinStatusCache: PinStatusCache;
  authTransitionSeq: number;
  pinTransitionSeq: number;
  confirmCb: (() => void) | null;
  textModalActionCb: (() => void) | null;
  bulkTxSubmitCb: (() => void) | null;
  soundEnabled: boolean;
  scanPref: { lockLoc: boolean; lastLoc: string; autoSave: boolean };
  audioCtx: AudioContext | null;
  activeScanStream: MediaStream | null;
  activeScanRaf: number;
  activeTorchOn: boolean;
  masukRole: string;
  masukEditId: string;
  masukStockkeeperName: string;
  masukAdminName: string;
  keluarRole: string;
  keluarAdminFilter: string;
  keluarEditId: string;
  keluarStockkeeperName: string;
  keluarAdminName: string;
  opnameSelectedLoc: string;
  cycleRole: string;
  cycleAdminTab: string;
  cycleSelectedSessionId: string;
  cyclePetugasFilter: string;
  cycleAdminSearch: string;
  cyclePickerSearch: string;
  cyclePickerCat: string;
  cyclePickerFilter: string;
  cycleAssignPetugas: string;
  cycleSelectedSkus: Set<string>;
  cycleScanAutoInc: boolean;
}

export const appState: AppStateContainer = {
  initialHtmlSnapshot: '',
  storageQuotaError: false,
  W: { list: [], cur: 'gp1', user: 'Admin Gudang' },
  sharedSyncState: {
    revision: initMeta.revision,
    updatedAt: initMeta.updatedAt,
    updatedBy: initMeta.updatedBy,
    pending: initMeta.pending,
    dirty: Boolean(initMeta.pending),
    inFlight: false,
    pushing: false,
    pulling: false,
    storageMode: 'file',
    hasSessionSecret: true,
    lastError: '',
    timer: null,
    pushTimer: null,
    retryTimer: null,
    pollTimer: null,
    retryCount: 0,
    retryDelayMs: 2500,
    offlineNotified: false,
    snapshot: safeGet(SYNC_BASE_KEY, null),
    lastSyncedSnapshot: safeGet(SYNC_BASE_KEY, null),
    pendingRender: false,
    lastEditNoticeAt: 0,
    lastSyncedAt: initMeta.lastSyncedAt || 0,
    pendingMutationId: initMeta.pendingMutationId || '',
    initialCloudLoaded: false,
    partialWarehouses: false,
    hydratedWarehouseIds: [],
  },
  currentTab: savedTabOnBoot || 'masuk',
  searchState: { masuk: '', keluar: '', stok: '', stokSku: '', semua: '', pindah: '', defect: '', expire: '' },
  stokViewTab: 'lokasi',
  stokFilter: 'all',
  stokSkuFilter: 'all',
  stokCategoryFilter: '',
  stokPage: 1,
  stokSkuPage: 1,
  stokPageSize: 50,
  semuaPage: 1,
  semuaPageSize: 50,
  stokDataVersion: 0,
  stokSkuSort: 'qty_desc',
  defectFilter: 'KARANTINA',
  expFilter: 'alert',
  otherMenusOpen: false,
  inboundFilter: 'pending',
  inboundPeriod: 'all',
  inboundFrom: '',
  inboundTo: '',
  inboundSearch: '',
  inboundRegisterOpen: true,
  suratJalanDraft: {
    adminName: '',
    tgl: '',
    supplier: '',
    po_delivery_number: '',
    vehicle_plate_number: '',
    driver_name: '',
    manualOpen: false,
    editRegisterIdx: null,
    manualProductText: '',
    manualBarcode: '',
    manualSku: '',
    manualQty: '',
  },
  masukPeriod: 'all',
  masukFrom: '',
  masukTo: '',
  masukStatus: 'all',
  keluarPeriod: 'all',
  keluarFrom: '',
  keluarTo: '',
  reportFilter: { category: 'all', period: 'all', from: '', to: '', status: 'all', q: '' },
  auditFilter: { q: '', module: 'all', action: 'all', actor: '', from: '', to: '' },
  masterSearch: '',
  lokasiSearch: '',
  masterEditIdx: null,
  lokasiEditIdx: null,
  masterInputMode: 'single',
  lokasiInputMode: 'single',
  rapidScanKeluar: false,
  lastRapidKeluarId: '',
  settingsTab: 'role',
  appAuthRememberDevice: initAuth.rememberDevice,
  appAuthToken: initAuth.token,
  appAuthEmail: initAuth.email,
  appAuthSessionRole: null,
  appAuthStatusCache: { loaded: false, configured: true, envManaged: false, authenticated: false, productionEnvReady: true, missingEnvVars: [] },
  pinSessionToken: initAuth.pinToken,
  pinSessionRole: initAuth.pinRole,
  rolePreviewOverride: '',
  pinStatusCache: { loaded: false, configured: false, envManaged: false, hasAdminPin: false, hasSuperAdminPin: false },
  authTransitionSeq: 0,
  pinTransitionSeq: 0,
  confirmCb: null,
  textModalActionCb: null,
  bulkTxSubmitCb: null,
  soundEnabled: safeGet<boolean>(SOUND_KEY, true) !== false,
  scanPref: { lockLoc: false, lastLoc: '', autoSave: false },
  audioCtx: null,
  activeScanStream: null,
  activeScanRaf: 0,
  activeTorchOn: false,
  masukRole: 'stockkeeper',
  masukEditId: '',
  masukStockkeeperName: '',
  masukAdminName: '',
  keluarRole: 'stockkeeper',
  keluarAdminFilter: 'pending',
  keluarEditId: '',
  keluarStockkeeperName: '',
  keluarAdminName: '',
  opnameSelectedLoc: '',
  cycleRole: 'admin',
  cycleAdminTab: 'pantau',
  cycleSelectedSessionId: '',
  cyclePetugasFilter: 'all',
  cycleAdminSearch: '',
  cyclePickerSearch: '',
  cyclePickerCat: '',
  cyclePickerFilter: 'all',
  cycleAssignPetugas: 'Semua Petugas',
  cycleSelectedSkus: new Set<string>(),
  cycleScanAutoInc: false,
};

let appRenderer: (() => void) | null = null;
export function registerAppRenderer(fn: () => void): void {
  appRenderer = fn;
}

export function renderApp(): void {
  if (appRenderer) appRenderer();
}

import {inboundBatch,submitInbound} from './archiveInbound.ts';
import { partitionRejected, reconcileBatches, reconcileCounts, reconcileMetadataDrift, reconcileMovements, recoverableRows } from './directSync.ts';
import { reviewPrefix, saveReviewDraft, showDraftButton } from './syncReview.ts';
import {
  enqueueCloudArchive,
  flushArchiveQueueToServer,
  getArchiveSyncStats,
  startSyncArchiveSync,
  stopSyncArchiveSync,
  subscribeArchiveSyncState,
} from './syncArchiveClient.ts';
import {
  getWarehouseLiveState,
  isWarehouseLiveConnected,
  onWarehouseLiveRevision,
  triggerWarehouseLiveReconnect,
} from '../../warehouseLive.ts';
import {
  broadcastLocalWarehouseRevision,
  checkWarehouseRevision,
  hasRevisionChannel,
  setRevisionChannel,
  subscribeSharedWarehouseRevision,
} from '../../warehouseRevision.ts';
import { FIELDS, REG_KEY, SYNC_BASE_KEY, SYNC_META_KEY, appState, renderApp, safeDel, safeGet, safeGetRaw, safeSet } from '../state/store.ts';
import { syncAppAuthStatus } from '../ui/authGate.ts';
import { showToast } from '../ui/feedback.ts';
import { getEffectiveRole, openRoleModal, refreshPinStatus, waitForCloudBridge } from '../ui/rbac.ts';
import { defaultCutoffISO, normBarcode, normLoc, normSku } from '../utils/format.ts';
import { getCurrentActorName, parseWibDateTimeToMs, reconcileMutationsAndAuditLogs, trimAuditLogs } from './auditTimestamp.ts';
import { migrateLegacySuratJalanList } from './suratJalan.ts';
import { independentChanges, applyClientSnapshotDelta, clientDeltaRecordKey, computeClientSnapshotDelta, stableStringify } from './warehouseDelta.ts';

export function loadRegistry() {
  var reg = safeGet(REG_KEY, null);
  if (!reg) {
    // Cek format lama 'W' bila sudah ada
    reg = safeGet('W', null);
  }
  if (!reg || !Array.isArray(reg.list) || reg.list.length === 0) {
    reg = {
      cur: 'gp1',
      list: [{ id: 'gp1', nama: 'Scarlett GP1', legacy: true }],
      user: safeGetRaw('gp1_user') || 'Admin Gudang'
    };
    safeSet(REG_KEY, reg);
  } else {
    if (!reg.list.some(function (x) { return x.id === reg.cur; })) {
      reg.cur = reg.list[0].id;
    }
    if (typeof reg.user !== 'string' || !reg.user.trim()) reg.user = 'Admin Gudang';
  }
  return reg;
}

export function saveRegistry(syncShared?: boolean) {
  safeSet(REG_KEY, appState.W);
  if (syncShared) {
    scheduleSharedSyncPush();
  }
}

export function getWhMeta(wid) {
  var list = (appState.W && Array.isArray(appState.W.list)) ? appState.W.list : [];
  for (var i = 0; i < list.length; i++) {
    if (list[i].id === wid) return list[i];
  }
  return list[0] || { id: wid || 'gp1', nama: 'Scarlett GP1', legacy: true };
}

export function whPrefix(wid) {
  var meta = getWhMeta(wid);
  if (meta && (meta.legacy || wid === 'gp1')) return '';
  return 'wh_' + wid + '_';
}

export function defaultWhData() {
  return {
    master: [],
    lokasi: [],
    suppliers: [],
    opening: [],
    allstock: [],
    masuk: [],
    keluar: [],
    pindah: [],
    defect: [],
    batches: [],
    cycleCounts: [],
    inboundRegister: [],
    auditLogs: [],
    lokasiMeta: {},
    supplierMeta: {},
    cutoff: defaultCutoffISO(),
    min: 10,
    mode: 'mut',
    cover: 7,
    expMonths: 7
  };
}

export function readWarehouseData(wid) {
  var p = whPrefix(wid);
  var def = defaultWhData();
  var master = safeGet(p + 'master', null);
  var lokasi = safeGet(p + 'lokasi', null);
  var suppliers = safeGet(p + 'suppliers', null);
  var opening = safeGet(p + 'opening', null);
  var allstock = safeGet(p + 'allstock', null);
  var masuk = safeGet(p + 'masuk', null);
  var keluar = safeGet(p + 'keluar', null);
  var pindah = safeGet(p + 'pindah', null);
  var defect = safeGet(p + 'defect', null);
  var batches = safeGet(p + 'batches', null);
  var cycleCounts = safeGet(p + 'cycleCounts', null);
  var inboundRegister = safeGet(p + 'inboundRegister', null);
  var auditLogs = safeGet(p + 'auditLogs', null);
  var lokasiMeta = safeGet(p + 'lokasiMeta', null);
  var supplierMeta = safeGet(p + 'supplierMeta', null);
  var cutoff = safeGet(p + 'cutoff', null);
  var min = safeGet(p + 'min', null);
  var mode = safeGet(p + 'mode', null);
  var cover = safeGet(p + 'cover', null);
  var expMonths = safeGet(p + 'expMonths', null);

  return {
    master: Array.isArray(master) ? master : def.master,
    lokasi: Array.isArray(lokasi) ? lokasi : def.lokasi,
    suppliers: Array.isArray(suppliers) ? suppliers.map(function (s) { return String(s || '').trim(); }).filter(Boolean) : def.suppliers,
    opening: Array.isArray(opening) ? opening : def.opening,
    allstock: Array.isArray(allstock) ? allstock : def.allstock,
    masuk: Array.isArray(masuk) ? masuk : def.masuk,
    keluar: Array.isArray(keluar) ? keluar : def.keluar,
    pindah: Array.isArray(pindah) ? pindah : def.pindah,
    defect: Array.isArray(defect) ? defect : def.defect,
    batches: Array.isArray(batches) ? batches : def.batches,
    cycleCounts: Array.isArray(cycleCounts) ? cycleCounts : def.cycleCounts,
    inboundRegister: Array.isArray(inboundRegister) ? migrateLegacySuratJalanList(inboundRegister) : def.inboundRegister,
    auditLogs: Array.isArray(auditLogs) ? auditLogs : def.auditLogs,
    lokasiMeta: lokasiMeta && typeof lokasiMeta === 'object' && !Array.isArray(lokasiMeta) ? lokasiMeta : def.lokasiMeta,
    supplierMeta: supplierMeta && typeof supplierMeta === 'object' && !Array.isArray(supplierMeta) ? supplierMeta : def.supplierMeta,
    cutoff: typeof cutoff === 'string' && cutoff ? cutoff : def.cutoff,
    min: Number.isFinite(Number(min)) && min !== null ? Number(min) : def.min,
    mode: mode === 'all' ? 'all' : 'mut',
    cover: Number.isFinite(Number(cover)) && Number(cover) > 0 ? Number(cover) : def.cover,
    expMonths: Number.isFinite(Number(expMonths)) && Number(expMonths) > 0 ? Number(expMonths) : def.expMonths
  };
}


export function loadSyncMeta() {
  var m = safeGet(SYNC_META_KEY, null);
  if (!m || typeof m !== 'object') return { revision: 0, pending: false, lastSyncedAt: 0, pendingMutationId: '' };
  return {
    revision: Number.isFinite(Number(m.revision)) && Number(m.revision) >= 0 ? Math.floor(Number(m.revision)) : 0,
    pending: Boolean(m.pending),
    lastSyncedAt: Number.isFinite(Number(m.lastSyncedAt)) && Number(m.lastSyncedAt) > 0 ? Math.floor(Number(m.lastSyncedAt)) : 0,
    pendingMutationId: typeof m.pendingMutationId === 'string' ? m.pendingMutationId : '',
  };
}

function createClientMutationId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return 'mut_' + crypto.randomUUID().replace(/-/g, '');
    }
  } catch {
    /* fallback below */
  }
  return 'mut_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 12);
}

function formatSyncTimeWib(tsMs: number): string {
  if (!Number.isFinite(tsMs) || tsMs <= 0) return '';
  try {
    return new Intl.DateTimeFormat('id-ID', {
      timeZone: 'Asia/Jakarta',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    })
      .format(new Date(tsMs))
      .replace(/\./g, ':');
  } catch {
    const d = new Date(tsMs);
    return (
      String(d.getHours()).padStart(2, '0') +
      ':' +
      String(d.getMinutes()).padStart(2, '0') +
      ':' +
      String(d.getSeconds()).padStart(2, '0')
    );
  }
}


function archiveAccess() {
  const wid=appState.W?.cur, auth=appState.authTransitionSeq, pin=appState.pinTransitionSeq;
  const guard=()=>{
    const state=appState.sharedSyncState;
    if (!wid || auth!==appState.authTransitionSeq || pin!==appState.pinTransitionSeq || wid!==appState.W.cur ||
        !appState.appAuthStatusCache.authenticated) throw Error('Akun atau gudang berubah. Buka ulang arsip.');
    if (!navigator.onLine || state.storageMode!=='postgres' || !state.initialCloudLoaded ||
        state.pending || state.dirty || state.inFlight || conflictPaused) throw Error('Tunggu koneksi dan sinkronisasi aktif, lalu cek lagi.');
  };
  return {wid,label:appState.W?.list?.find(w=>w.id===wid)?.nama||wid,
    async read(){
      guard();
      const res=await fetch('/api/warehouse/state?compact=1&warehouseId='+encodeURIComponent(wid),{
        cache:'no-store',signal:AbortSignal.timeout(25000),
        headers:{'X-App-Auth':appState.appAuthToken||'','X-Pin-Token':appState.pinSessionToken||''}});
      if(!res.ok) throw Error('Gagal memeriksa server. Cek akun dan koneksi.');
      const data=await res.json();
      guard();
      return data;
    },
    async save(payload){
      guard();
      const result=await window.__sgpCloud.warehouse.saveState(payload,appState.appAuthToken||null,appState.pinSessionToken||undefined);
      if(result?.ok && auth===appState.authTransitionSeq && pin===appState.pinTransitionSeq)
        void pullSharedWarehouseState('revision');
      return result;
    }};
}

function countPendingLocalChanges(): number {
  const state = appState.sharedSyncState;
  if (!state.pending && !state.dirty) return 0;
  try {
    const base = state.lastSyncedSnapshot || state.snapshot || null;
    if (!base?.warehouses) return state.pending ? 1 : 0;
    const local = buildHydratedSnapshotFromLocal();
    const diff = computeClientSnapshotDelta(normalizeSnapshotForSyncBase(base), local);
    if (!diff) return state.pending ? 1 : 0;
    let total = 0;
    if (diff.warehousesMeta) total += 1;
    if (Array.isArray(diff.removedWarehouses)) total += diff.removedWarehouses.length;
    for (const patch of Object.values<any>(diff.warehouses || {})) {
      for (const [col, colPatch] of Object.entries<any>(patch.collections || {})) {
        if (col === 'auditLogs') continue;
        total += (colPatch?.upserts?.length || 0) + (colPatch?.removes?.length || 0);
      }
      for (const mapDiff of Object.values<any>(patch.metaMaps || {})) {
        total += Object.keys(mapDiff || {}).length;
      }
      total += Object.keys(patch.scalars || {}).length;
    }
    return total > 0 ? total : (state.pending ? 1 : 0);
  } catch {
    return state.pending ? 1 : 0;
  }
}

export function updateSyncStatusUI() {
  const status = document.getElementById('cloud-sync-status');
  const retry = document.getElementById('cloud-sync-retry');
  if (!status || !retry) return;

  const state = appState.sharedSyncState;
  const authenticated = appState.appAuthStatusCache.authenticated;
  showDraftButton(authenticated && appState.appAuthEmail ? reviewPrefix(appState.appAuthEmail, getEffectiveRole()) : null, archiveAccess());
  const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
  const liveConnected = isWarehouseLiveConnected();
  const liveConnState = getWarehouseLiveState();
  const syncedTime = state.lastSyncedAt > 0 ? formatSyncTimeWib(state.lastSyncedAt) : '';
  const archiveStats = getArchiveSyncStats();
  const pendingLocal = countPendingLocalChanges();
  const totalPending = pendingLocal + archiveStats.localUnsyncedCount;
  const activeRetry = state.retryTimer !== null || archiveStats.retrying;
  const totalRetryAttempts = Math.max(Number(state.retryCount || 0), Number(archiveStats.retryCount || 0));

  let kind: 'synced' | 'syncing' | 'reconnecting' | 'pending' | 'conflict' | 'error' | 'offline' = 'syncing';
  let label = 'Syncing…';
  let detail = '';

  if (offline) {
    kind = 'offline';
    label = totalPending > 0 ? `Offline · Pending (${totalPending})` : 'Offline';
    detail =
      totalPending > 0
        ? `Koneksi terputus. ${totalPending} perubahan/arsip lokal menunggu dikirim otomatis saat online.`
        : 'Perangkat sedang offline. Data akan tersinkron otomatis saat kembali online.';
  } else if (conflictPaused) {
    kind = 'conflict';
    const needsPinErr = /PIN|Admin\/Super Admin|Stockkeeper/i.test(state.lastError || '');
    label = needsPinErr
      ? 'Conflict · Perlu PIN'
      : totalPending > 0
      ? `Conflict (${totalPending})`
      : 'Conflict';
    detail =
      state.lastError ||
      'Terdapat konflik perubahan bersamaan. Klik untuk meninjau & memulihkan sinkronisasi.';
  } else if (state.inFlight || archiveStats.uploading || !state.initialCloudLoaded) {
    kind = 'syncing';
    label = totalPending > 0 ? `Syncing (${totalPending})…` : 'Syncing…';
    detail = state.initialCloudLoaded
      ? archiveStats.uploading && !state.inFlight
        ? `Menyinkronkan ${archiveStats.localUnsyncedCount} Riwayat Penolakan & Arsip ke PostgreSQL…`
        : 'Sedang menyinkronkan data dengan server PostgreSQL…'
      : 'Menghubungkan ke server PostgreSQL…';
  } else if (activeRetry) {
    kind = 'reconnecting';
    label = totalRetryAttempts > 0 ? `Retrying (${totalRetryAttempts}x)…` : 'Retrying…';
    detail =
      `Mencoba ulang sinkronisasi otomatis` +
      (totalPending > 0 ? ` (${totalPending} item menunggu)` : '') +
      (state.lastError || archiveStats.lastError ? ' · ' + (state.lastError || archiveStats.lastError) : '');
  } else if (state.lastError || archiveStats.lastError) {
    kind = 'error';
    const errText = state.lastError || archiveStats.lastError;
    label = totalPending > 0 ? `Failed (${totalPending})` : 'Failed';
    detail = errText;
  } else if (state.pending || state.dirty || totalPending > 0) {
    kind = 'pending';
    label = totalPending > 0 ? `Pending (${totalPending})` : 'Pending';
    detail =
      `${totalPending || 1} perubahan` +
      (archiveStats.localUnsyncedCount > 0 ? ` (termasuk ${archiveStats.localUnsyncedCount} arsip)` : '') +
      ' menunggu konfirmasi server PostgreSQL…';
  } else if (liveConnState === 'reconnecting') {
    kind = 'reconnecting';
    label = 'Reconnecting…';
    detail = 'Memulihkan koneksi real-time SSE ke server…' + (syncedTime ? ' · Terakhir sinkron ' + syncedTime + ' WIB' : '');
  } else if (state.lastSyncedAt > 0) {
    kind = 'synced';
    label = syncedTime ? 'Synced · ' + syncedTime : 'Synced';
    if (state.pendingRender) {
      label = 'Synced · Tunggu input';
    }
    detail =
      (liveConnected ? 'Synced (Real-time Live)' : 'Synced (Auto Sync)') +
      ' · Revisi #' +
      state.revision +
      (archiveStats.cloudTotalCount > 0 ? ` · ${archiveStats.cloudTotalCount} arsip cloud` : '') +
      (syncedTime ? ' · Terakhir ' + syncedTime + ' WIB' : '') +
      (state.pendingRender ? ' · Selesaikan input untuk memperbarui tampilan.' : ' · Klik untuk monitor & sinkronisasi.');
  } else {
    kind = 'syncing';
    label = 'Syncing…';
    detail = 'Menunggu konfirmasi sinkronisasi dari server…';
  }

  if (status.textContent !== label) status.textContent = label;
  status.className = 'sync-pill is-' + kind + (liveConnected && kind === 'synced' ? ' is-live' : '');
  status.setAttribute('data-sync-state', kind);
  status.title = detail;
  status.setAttribute('aria-label', detail);
  status.style.display = authenticated ? '' : 'none';
  retry.style.display = authenticated && !offline && Boolean(state.lastError || archiveStats.lastError) ? '' : 'none';
}

export function saveSyncPersistence(saveBase?: boolean) {
  safeSet(SYNC_META_KEY, {
    revision: appState.sharedSyncState.revision,
    pending: Boolean(appState.sharedSyncState.pending),
    lastSyncedAt: Number(appState.sharedSyncState.lastSyncedAt || 0),
    pendingMutationId: appState.sharedSyncState.pending ? String(appState.sharedSyncState.pendingMutationId || '') : '',
    updatedAt: Date.now()
  });
  if (saveBase && appState.sharedSyncState.snapshot) {
    safeSet(SYNC_BASE_KEY, appState.sharedSyncState.snapshot);
  }
  updateSyncStatusUI();
}

function normalizeWarehouseForSyncBase(rawWh: any) {
  var wh = Object.assign(defaultWhData(), rawWh || {});
  if (Array.isArray(wh.suppliers)) {
    wh.suppliers = wh.suppliers.map(function (s: any) { return String(s || '').trim(); }).filter(Boolean);
  }
  if (Array.isArray(wh.inboundRegister)) {
    wh.inboundRegister = migrateLegacySuratJalanList(wh.inboundRegister);
  }
  return wh;
}

function normalizeSnapshotForSyncBase(snap: any) {
  if (!snap || !snap.warehouses || typeof snap.warehouses !== 'object') return snap;
  var normWhs: Record<string, any> = {};
  Object.keys(snap.warehouses).forEach(function (wid) {
    normWhs[wid] = normalizeWarehouseForSyncBase(snap.warehouses[wid]);
  });
  return {
    warehousesMeta: Array.isArray(snap.warehousesMeta) ? snap.warehousesMeta : [],
    warehouses: normWhs,
  };
}

function filterDeltaToHydratedWarehouses(delta: any, allowedIds: Set<string> | null) {
  if (!delta || typeof delta !== 'object') return delta;
  if (!allowedIds || !delta.warehouses || typeof delta.warehouses !== 'object') return delta;
  var filteredWhs: Record<string, any> = {};
  Object.keys(delta.warehouses).forEach(function (wid) {
    if (allowedIds.has(wid)) filteredWhs[wid] = delta.warehouses[wid];
  });
  var out: Record<string, any> = {};
  if (delta.warehousesMeta) out.warehousesMeta = delta.warehousesMeta;
  if (delta.removedWarehouses) out.removedWarehouses = delta.removedWarehouses;
  if (Object.keys(filteredWhs).length > 0) out.warehouses = filteredWhs;
  return out;
}

function restoreBaseAuditLogsForStockkeeper(targetSnap: any, baseSnap: any) {
  if (!targetSnap?.warehouses || !baseSnap?.warehouses) return targetSnap;
  Object.keys(targetSnap.warehouses).forEach(function (wid) {
    var baseLogs = baseSnap.warehouses[wid]?.auditLogs;
    if (Array.isArray(baseLogs) && baseLogs.length > 0 && targetSnap.warehouses[wid]) {
      targetSnap.warehouses[wid] = Object.assign({}, targetSnap.warehouses[wid], {
        auditLogs: cloneJsonSafe(baseLogs),
      });
    }
  });
  return targetSnap;
}

function stripAuditMetaOnly(rec: any) {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return rec;
  var out: Record<string, unknown> = {};
  Object.keys(rec).forEach(function (k) {
    if (k === 'created_at' || k === 'created_by' || k === 'updated_at' || k === 'updated_by' || k === 'tx_at') return;
    out[k] = rec[k];
  });
  return out;
}

/**
 * Self-heals phantom audit-metadata backfill noise left in local storage by older builds
 * on collections/metaMaps that the active role cannot edit. Never drops real business edits:
 * only prunes a forbidden collection or metaMap if 100% of business fields still match baseSnap.
 */
function prunePhantomBackfillNoise(role: string, baseSnap: any, outboundSnap: any) {
  if (role === 'super_admin' || !baseSnap?.warehouses || !outboundSnap?.warehouses) return outboundSnap;
  var forbiddenCols =
    role === 'stockkeeper'
      ? ['master', 'opening', 'allstock', 'defect', 'inboundRegister']
      : ['master', 'opening', 'allstock', 'defect', 'cycleCounts'];
  var nextWhs: Record<string, any> = {};
  Object.keys(outboundSnap.warehouses).forEach(function (wid) {
    var localWh = outboundSnap.warehouses[wid];
    var baseWh = baseSnap.warehouses[wid];
    if (!localWh || !baseWh || typeof localWh !== 'object' || typeof baseWh !== 'object') {
      nextWhs[wid] = localWh;
      return;
    }
    var wh = Object.assign({}, localWh);
    forbiddenCols.forEach(function (col) {
      var bArr = Array.isArray(baseWh[col]) ? baseWh[col] : [];
      var lArr = Array.isArray(wh[col]) ? wh[col] : [];
      if (bArr.length !== lArr.length || stableStringify(bArr) === stableStringify(lArr)) return;
      var bMap = new Map<string, any>();
      bArr.forEach(function (r: any) {
        var k = clientDeltaRecordKey(col, r);
        if (k) bMap.set(k, r);
      });
      var onlyMetaNoise = lArr.every(function (r: any) {
        var k = clientDeltaRecordKey(col, r);
        var bRec = k ? bMap.get(k) : undefined;
        return Boolean(bRec) && stableStringify(stripAuditMetaOnly(r)) === stableStringify(stripAuditMetaOnly(bRec));
      });
      if (onlyMetaNoise) {
        wh[col] = cloneJsonSafe(bArr);
      }
    });
    if (stableStringify(baseWh.lokasi || []) === stableStringify(wh.lokasi || [])) {
      var bLokMeta = baseWh.lokasiMeta && typeof baseWh.lokasiMeta === 'object' ? baseWh.lokasiMeta : {};
      var lLokMeta = wh.lokasiMeta && typeof wh.lokasiMeta === 'object' ? wh.lokasiMeta : {};
      if (stableStringify(bLokMeta) !== stableStringify(lLokMeta)) {
        var baseLokSet = new Set((Array.isArray(baseWh.lokasi) ? baseWh.lokasi : []).map(normLoc).filter(Boolean));
        var allKnown = Object.keys(lLokMeta).every(function (k) {
          return Object.prototype.hasOwnProperty.call(bLokMeta, k) || baseLokSet.has(normLoc(k));
        });
        var existingUnchanged = Object.keys(bLokMeta).every(function (k) {
          return stableStringify(bLokMeta[k]) === stableStringify(lLokMeta[k]);
        });
        if (allKnown && existingUnchanged) {
          wh.lokasiMeta = cloneJsonSafe(bLokMeta);
        }
      }
    }
    if (role === 'stockkeeper' && stableStringify(baseWh.suppliers || []) === stableStringify(wh.suppliers || [])) {
      var bSupMeta = baseWh.supplierMeta && typeof baseWh.supplierMeta === 'object' ? baseWh.supplierMeta : {};
      var lSupMeta = wh.supplierMeta && typeof wh.supplierMeta === 'object' ? wh.supplierMeta : {};
      if (stableStringify(bSupMeta) !== stableStringify(lSupMeta)) {
        var baseSupSet = new Set(
          (Array.isArray(baseWh.suppliers) ? baseWh.suppliers : [])
            .map(function (s: any) { return String(s || '').trim().toUpperCase().replace(/\s+/g, ' '); })
            .filter(Boolean)
        );
        var allSupKnown = Object.keys(lSupMeta).every(function (k) {
          return Object.prototype.hasOwnProperty.call(bSupMeta, k) || baseSupSet.has(String(k || '').trim().toUpperCase().replace(/\s+/g, ' '));
        });
        var existingSupUnchanged = Object.keys(bSupMeta).every(function (k) {
          return stableStringify(bSupMeta[k]) === stableStringify(lSupMeta[k]);
        });
        if (allSupKnown && existingSupUnchanged) {
          wh.supplierMeta = cloneJsonSafe(bSupMeta);
        }
      }
    }
    nextWhs[wid] = wh;
  });
  return { warehousesMeta: outboundSnap.warehousesMeta, warehouses: nextWhs };
}

export function cloneJsonSafe(val) {
  try {
    return JSON.parse(JSON.stringify(val));
  } catch (e) {
    return val;
  }
}

export function isWarehouseHydrated(wid?: string): boolean {
  if (!appState.sharedSyncState.partialWarehouses) return true;
  var id = wid || (appState.W && appState.W.cur) || 'gp1';
  var ids = appState.sharedSyncState.hydratedWarehouseIds;
  return Array.isArray(ids) && ids.includes(id);
}

export function buildHydratedSnapshotFromLocal() {
  var metaList = appState.W.list.map(function (w) {
    return { id: w.id, nama: w.nama, legacy: Boolean(w.legacy) };
  });
  var isPartial = Boolean(appState.sharedSyncState.partialWarehouses);
  var hydratedSet = new Set(
    Array.isArray(appState.sharedSyncState.hydratedWarehouseIds)
      ? appState.sharedSyncState.hydratedWarehouseIds
      : []
  );
  var whMap = {};
  metaList.forEach(function (w) {
    if (!isPartial || hydratedSet.has(w.id)) {
      whMap[w.id] = readWarehouseData(w.id);
    }
  });
  return { warehousesMeta: metaList, warehouses: whMap };
}

export function buildSharedSnapshotFromLocal() {
  var metaList = appState.W.list.map(function (w) {
    return { id: w.id, nama: w.nama, legacy: Boolean(w.legacy) };
  });
  var whMap = {};
  metaList.forEach(function (w) {
    whMap[w.id] = readWarehouseData(w.id);
  });
  return { warehousesMeta: metaList, warehouses: whMap };
}

export function isSharedSnapshotEmpty(snap) {
  if (!snap || !Array.isArray(snap.warehousesMeta)) return true;
  if (snap.warehousesMeta.length > 1) return false;
  var firstId = snap.warehousesMeta[0] && snap.warehousesMeta[0].id;
  var wd = (firstId && snap.warehouses && snap.warehouses[firstId]) || null;
  if (!wd) return true;
  var arrayKeys = ['master', 'lokasi', 'suppliers', 'opening', 'allstock', 'masuk', 'keluar', 'pindah', 'defect', 'batches', 'cycleCounts', 'inboundRegister', 'auditLogs'];
  return arrayKeys.every(function (k) {
    return !Array.isArray(wd[k]) || wd[k].length === 0;
  });
}

const syncSafeSearchIds = new Set(['search-masuk', 'search-keluar', 'search-stok', 'search-stok-sku']);

function isIdleScanner(input: Element | null): input is HTMLInputElement {
  if (!(input instanceof HTMLInputElement) || input.value || !input.form ||
      !['in-bc', 'out-lok'].includes(input.id)) return false;
  return Array.from(input.form.elements).every(field => {
    if (field instanceof HTMLInputElement) {
      if (field.readOnly || field.disabled) return true;
      return field.type === 'checkbox' ? field.checked === field.defaultChecked : field.value === field.defaultValue;
    }
    if (field instanceof HTMLTextAreaElement) return field.value === field.defaultValue;
    if (field instanceof HTMLSelectElement) return !field.value;
    return true;
  });
}

export function isUserEditingFormInView() {
  var ae = document.activeElement;
  if (!ae) return false;
  var tag = String(ae.tagName || '').toUpperCase();
  if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') return false;
  const inModal = Boolean(ae.closest('.modal-backdrop.open, dialog[open]'));
  if (inModal) return true;
  if (isIdleScanner(ae)) return false;
  if (!ae.closest('#view-root')) return false;
  // Search controls are safe to restore after a render. Transaction forms remain protected.
  if (ae instanceof HTMLInputElement && ae.type === 'search' && syncSafeSearchIds.has(ae.id)) return false;
  return true;
}

export function triggerRenderOrDefer() {
  if (isUserEditingFormInView()) {
    appState.sharedSyncState.pendingRender = true;
    return;
  }
  const active = document.activeElement;
  const scannerId = isIdleScanner(active) ? active.id : null;
  const search = active instanceof HTMLInputElement && active.type === 'search' &&
    syncSafeSearchIds.has(active.id) && active.closest('#view-root') ? active : null;
  const searchValue = search?.value;
  const selectionStart = search?.selectionStart;
  const selectionEnd = search?.selectionEnd;

  appState.sharedSyncState.pendingRender = false;
  renderApp();

  if (scannerId) document.getElementById(scannerId)?.focus({ preventScroll: true });
  const replacement = search && document.getElementById(search.id);
  if (replacement instanceof HTMLInputElement && replacement.type === 'search' && replacement.value === searchValue) {
    replacement.focus({ preventScroll: true });
    if (selectionStart != null && selectionEnd != null) replacement.setSelectionRange(selectionStart, selectionEnd);
  }
}

export function applySharedStateLocally(remote, serverBase?: any) {
  if (!remote) return;
  if (remote.auditLogsMeta && typeof remote.auditLogsMeta === 'object') {
    appState.sharedSyncState.auditLogsMeta = remote.auditLogsMeta;
  }

  let resolvedMeta = remote.warehousesMeta;
  let resolvedWarehouses = remote.warehouses;
  let touchedIds: Set<string> | null = null;

  if (remote.mode === 'delta' && remote.delta) {
    const localSnap = buildHydratedSnapshotFromLocal();
    const applied = applyClientSnapshotDelta(
      localSnap.warehousesMeta,
      localSnap.warehouses,
      remote.delta
    );
    resolvedMeta = applied.warehousesMeta;
    resolvedWarehouses = applied.warehouses;
    touchedIds = new Set(Object.keys((remote.delta && remote.delta.warehouses) || {}));
  }

  if (!Array.isArray(resolvedMeta) || resolvedMeta.length === 0) return;
  var prevCur = appState.W.cur;
  var prevIds = appState.W.list.map(function (w) { return w.id; });
  appState.W.list = resolvedMeta.map(function (w) {
    return { id: w.id, nama: w.nama, legacy: Boolean(w.legacy) };
  });
  if (!appState.W.list.some(function (w) { return w.id === prevCur; })) {
    appState.W.cur = appState.W.list[0].id;
  }
  safeSet(REG_KEY, appState.W);

  var nextIds = new Set(appState.W.list.map(function (w) { return w.id; }));
  prevIds.forEach(function (oldId) {
    if (!nextIds.has(oldId)) {
      deleteWarehouseStorage(oldId, true);
    }
  });

  if (remote.partialWarehouses === true) {
    var nextHydratedSet = new Set(
      (appState.sharedSyncState.hydratedWarehouseIds || []).filter(function (id) { return nextIds.has(id); })
    );
    var incomingHydrated = Array.isArray(remote.hydratedWarehouseIds)
      ? remote.hydratedWarehouseIds
      : Object.keys(resolvedWarehouses || {});
    incomingHydrated.forEach(function (id) {
      if (nextIds.has(id)) nextHydratedSet.add(id);
    });
    appState.sharedSyncState.partialWarehouses = nextHydratedSet.size < nextIds.size;
    appState.sharedSyncState.hydratedWarehouseIds = Array.from(nextHydratedSet);
    if (!touchedIds) {
      touchedIds = new Set(incomingHydrated);
    }
  } else if (remote.partialWarehouses === false) {
    appState.sharedSyncState.partialWarehouses = false;
    appState.sharedSyncState.hydratedWarehouseIds = Array.from(nextIds);
  } else if (!appState.sharedSyncState.partialWarehouses) {
    appState.sharedSyncState.hydratedWarehouseIds = Array.from(nextIds);
  }

  appState.W.list.forEach(function (w) {
    if (touchedIds && !touchedIds.has(w.id)) return;
    if (remote.mode === 'delta' && appState.sharedSyncState.partialWarehouses && !isWarehouseHydrated(w.id)) return;
    if (resolvedWarehouses && !(w.id in resolvedWarehouses) && appState.sharedSyncState.partialWarehouses) return;
    var incoming = resolvedWarehouses && resolvedWarehouses[w.id];
    var mergedWh = Object.assign(defaultWhData(), incoming || {});
    writeWarehouseData(w.id, mergedWh, true);
  });

  appState.sharedSyncState.revision = Number(remote.revision || 0);
  appState.sharedSyncState.snapshot = cloneJsonSafe(buildHydratedSnapshotFromLocal());
  appState.stokDataVersion += 1;
  window.__sgpCloud?.warehouse?.invalidateQueryCaches?.();
  if (serverBase) {
    var normalizedServerBase = normalizeSnapshotForSyncBase(serverBase);
    appState.sharedSyncState.lastSyncedSnapshot = normalizedServerBase;
    safeSet(SYNC_BASE_KEY, normalizedServerBase);
  }
  saveSyncPersistence(!serverBase);
}

export function mergeArrayByKey3Way(baseArr, localArr, remoteArr, keyFn) {
  var baseMap = new Map();
  var localMap = new Map();
  var remoteMap = new Map();
  var order = [];
  var seenOrder = new Set();

  function pushOrder(k) {
    if (!seenOrder.has(k)) {
      seenOrder.add(k);
      order.push(k);
    }
  }

  (Array.isArray(baseArr) ? baseArr : []).forEach(function (item) {
    var k = keyFn(item);
    if (!k) return;
    baseMap.set(k, item);
  });
  (Array.isArray(remoteArr) ? remoteArr : []).forEach(function (item) {
    var k = keyFn(item);
    if (!k) return;
    remoteMap.set(k, item);
    pushOrder(k);
  });
  (Array.isArray(localArr) ? localArr : []).forEach(function (item) {
    var k = keyFn(item);
    if (!k) return;
    localMap.set(k, item);
    pushOrder(k);
  });

  var out = [];
  order.forEach(function (k) {
    var inBase = baseMap.has(k);
    var inLocal = localMap.has(k);
    var inRemote = remoteMap.has(k);
    var bItem = baseMap.get(k);
    var lItem = localMap.get(k);
    var rItem = remoteMap.get(k);

    if (inLocal && inRemote) {
      var lStr = stableStringify(lItem);
      var rStr = stableStringify(rItem);
      if (lStr === rStr) {
        out.push(rItem);
      } else if (inBase) {
        var bStr = stableStringify(bItem);
        if (lStr === bStr) out.push(rItem);
        else out.push(lItem);
      } else {
        out.push(lItem);
      }
    } else if (inLocal && !inRemote) {
      if (!inBase) {
        out.push(lItem);
      } else if (stableStringify(lItem) !== stableStringify(bItem)) {
        out.push(lItem);
      }
    } else if (!inLocal && inRemote) {
      if (!inBase) {
        out.push(rItem);
      } else if (stableStringify(rItem) !== stableStringify(bItem)) {
        out.push(rItem);
      }
    }
  });
  return out;
}

export function mergeWarehouseData3Way(baseWh, localWh, remoteWh) {
  var b = Object.assign(defaultWhData(), baseWh || {});
  var l = Object.assign(defaultWhData(), localWh || {});
  var r = Object.assign(defaultWhData(), remoteWh || {});
  var out = defaultWhData();

  ['masuk', 'keluar', 'pindah', 'defect', 'batches', 'cycleCounts', 'inboundRegister'].forEach(function (field) {
    out[field] = mergeArrayByKey3Way(b[field], l[field], r[field], function (it) {
      return it && it.id ? String(it.id) : JSON.stringify(it);
    });
  });

  out.master = mergeArrayByKey3Way(b.master, l.master, r.master, function (m) {
    return normSku(m && m.sku) + '|' + normBarcode(m && m.barcode);
  });

  out.lokasi = mergeArrayByKey3Way(b.lokasi, l.lokasi, r.lokasi, function (loc) {
    return normLoc(loc);
  });

  out.suppliers = mergeArrayByKey3Way(b.suppliers, l.suppliers, r.suppliers, function (sup) {
    return String(sup || '').trim().toUpperCase();
  });

  ['opening', 'allstock'].forEach(function (field) {
    out[field] = mergeArrayByKey3Way(b[field], l[field], r[field], function (it) {
      return normLoc(it && it.lok) + '|' + normSku(it && it.sku) + '|' + normBarcode(it && it.barcode);
    });
  });

  // Audit logs are append-only; union by ID across base, local, and remote so server compaction (e.g. 80 entries) never drops local history up to 1,500
  var auditUnionMap = new Map();
  [r.auditLogs, b.auditLogs, l.auditLogs].forEach(function (arr) {
    if (!Array.isArray(arr)) return;
    arr.forEach(function (entry) {
      if (entry && entry.id) {
        auditUnionMap.set(String(entry.id), entry);
      }
    });
  });
  out.auditLogs = trimAuditLogs(Array.from(auditUnionMap.values()));

  ['lokasiMeta', 'supplierMeta'].forEach(function (metaField) {
    var lm = l[metaField] && typeof l[metaField] === 'object' ? l[metaField] : {};
    var rm = r[metaField] && typeof r[metaField] === 'object' ? r[metaField] : {};
    var mergedMeta = Object.assign({}, rm);
    Object.keys(lm).forEach(function (k) {
      var lMeta = lm[k];
      var rMeta = rm[k];
      if (!rMeta) {
        mergedMeta[k] = lMeta;
      } else {
        var lMs = parseWibDateTimeToMs(lMeta && lMeta.updated_at);
        var rMs = parseWibDateTimeToMs(rMeta && rMeta.updated_at);
        mergedMeta[k] = lMs >= rMs ? lMeta : rMeta;
      }
    });
    out[metaField] = mergedMeta;
  });

  ['cutoff', 'min', 'mode', 'cover', 'expMonths'].forEach(function (scalarField) {
    out[scalarField] = l[scalarField] !== b[scalarField] ? l[scalarField] : r[scalarField];
  });

  return out;
}

export function mergeSnapshots3Way(baseSnap, localSnap, remoteSnap) {
  var baseMeta = (baseSnap && baseSnap.warehousesMeta) || [];
  var localMeta = (localSnap && localSnap.warehousesMeta) || [];
  var remoteMeta = (remoteSnap && remoteSnap.warehousesMeta) || [];
  var mergedMeta = mergeArrayByKey3Way(baseMeta, localMeta, remoteMeta, function (w) {
    return w && w.id ? String(w.id) : '';
  });
  if (!mergedMeta.length) mergedMeta = remoteMeta.length ? remoteMeta : localMeta;

  var mergedWarehouses = {};
  mergedMeta.forEach(function (meta) {
    var wid = meta.id;
    mergedWarehouses[wid] = mergeWarehouseData3Way(
      baseSnap && baseSnap.warehouses && baseSnap.warehouses[wid],
      localSnap && localSnap.warehouses && localSnap.warehouses[wid],
      remoteSnap && remoteSnap.warehouses && remoteSnap.warehouses[wid]
    );
  });

  return { warehousesMeta: mergedMeta, warehouses: mergedWarehouses };
}

export function findWarehouseSyncConflict(base, local, remote): string | null {
  const localChanges = computeClientSnapshotDelta(base, local).warehouses || {};
  const remoteChanges = computeClientSnapshotDelta(base, remote).warehouses || {};
  for (const [warehouse, localPatch] of Object.entries(localChanges)) {
    if (!remote.warehouses?.[warehouse]) continue;
    const remotePatch = remoteChanges[warehouse];
    if (!remotePatch) continue;
    const localCollections = localPatch.collections || {};
    const remoteCollections = remotePatch.collections || {};
    for (const [collection, patch] of Object.entries(localCollections)) {
      if (collection === 'auditLogs' || !remoteCollections[collection]) continue;
      const other = remoteCollections[collection];
      const remoteRecords = new Map((other.upserts || []).map(record => [clientDeltaRecordKey(collection, record), record]));
      const remoteRemovals = new Set(other.removes || []);
      const stripMeta = (r: any) => {
        if (!r || typeof r !== 'object' || Array.isArray(r)) return r;
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(r)) {
          if (k === 'tx_at' || k === 'created_at' || k === 'created_by' || k === 'updated_at' || k === 'updated_by') continue;
          out[k] = v;
        }
        return out;
      };
      for (const record of patch.upserts || []) {
        const key = clientDeltaRecordKey(collection, record);
        if (remoteRemovals.has(key) || (remoteRecords.has(key) &&
            stableStringify(stripMeta(record)) !== stableStringify(stripMeta(remoteRecords.get(key))))) return warehouse + ' / ' + collection;
      }
      if ((patch.removes || []).some(key => remoteRecords.has(key))) return warehouse + ' / ' + collection;
    }
    for (const [map, patch] of Object.entries(localPatch.metaMaps || {})) {
      const other = remotePatch.metaMaps?.[map] || {};
      if (Object.entries(patch).some(([key,value]) =>
          Object.hasOwn(other,key) && stableStringify(value) !== stableStringify(other[key]))) return warehouse + ' / ' + map;
    }
    for (const [key,value] of Object.entries(localPatch.scalars || {})) {
      const other = remotePatch.scalars || {};
      if (Object.hasOwn(other,key) && stableStringify(value) !== stableStringify(other[key])) return warehouse + ' / ' + key;
    }
    const stockCollections = ['masuk','keluar','pindah','opening','allstock'];
    const sameSku = (records, sku) => records.some(row => normSku(row?.sku || row?.barcode) === sku);
    for (const collection of ['masuk','keluar']) {
      for (const row of (localCollections[collection]?.upserts || []) as any[]) {
        if (!/^Adjustment DCC |^CYCLE COUNT /.test(String(row.ket || ''))) continue;
        // The server validates the exact location and count under its revision lock.
        if (Number.isSafeInteger(row.dccExpectedStock) && row.dccThroughDate !== undefined &&
            String(row.ket).startsWith('Adjustment DCC ') &&
            !(base.warehouses[warehouse][collection] || []).some(r=>r.id===row.id)) continue;
        const sku = normSku(row.sku || row.barcode);
        if (stockCollections.some(name => {
          const patch = remoteCollections[name];
          if (!patch) return false;
          const key = clientDeltaRecordKey(collection,row);
          const changed = (patch.upserts || []).filter(record =>
            name !== collection || clientDeltaRecordKey(name,record) !== key);
          return Boolean(patch.removes?.length) || sameSku(changed,sku);
        })) return warehouse + ' / ' + sku;
      }
    }
  }
  return null;
}

let conflictPaused = false;
let reviewRevision = 0;

async function readDuringReview() {
  const state = appState.sharedSyncState;
  const base = state.lastSyncedSnapshot;
  if (state.inFlight || !base?.warehouses || !state.revision || state.storageMode !== 'postgres') return;
  state.inFlight = true;
  const cursor = reviewRevision || state.revision;
  lastAuthenticatedReadAttemptAt = Date.now();
  try {
    const result = await window.__sgpCloud.warehouse.getState(cursor, appState.appAuthToken || null);
    if (!conflictPaused || !syncLoopActive || state.lastSyncedSnapshot !== base ||
        !result?.changed || result.revision <= cursor) return;
    // Never replace a pending draft with a full recovery snapshot.
    reviewRevision = result.revision;
    if (result.mode !== 'delta' || !result.delta) return;
    const update = independentChanges(base, buildHydratedSnapshotFromLocal(), result.delta);
    if (!update || !Object.keys(update.safe.warehouses).length) return;
    applySharedStateLocally({mode: 'delta', delta: update.safe, revision: state.revision}, update.nextBase);
    triggerRenderOrDefer();
  } catch (err) {
    if (err?.status === 401) void syncAppAuthStatus(true);
  } finally {
    state.inFlight = false;
    updateSyncStatusUI();
    drainRealtimeUpdate();
  }
}

export function scheduleSharedSyncRetry(fastConflict?: boolean) {
  if (!appState.appAuthStatusCache.authenticated || !appState.sharedSyncState.pending || navigator.onLine === false) return;
  if (appState.sharedSyncState.retryTimer) clearTimeout(appState.sharedSyncState.retryTimer);
  appState.sharedSyncState.retryCount = Number(appState.sharedSyncState.retryCount || 0) + 1;
  let waitMs: number;
  if (fastConflict) {
    waitMs = 350 + Math.round(Math.random() * 600);
  } else {
    var delay = appState.sharedSyncState.retryDelayMs;
    const jitter = Math.round(Math.random() * Math.min(5000, delay * 0.25));
    appState.sharedSyncState.retryDelayMs = Math.min(60000, Math.round(delay * 1.8));
    waitMs = delay + jitter;
  }
  appState.sharedSyncState.retryTimer = setTimeout(function () {
    appState.sharedSyncState.retryTimer = null;
    if (appState.sharedSyncState.pending && appState.appAuthStatusCache.authenticated) {
      void pushSharedWarehouseState();
    }
  }, waitMs);
  updateSyncStatusUI();
}

let realtimePending = false;
let liveRevision = 0;
function drainRealtimeUpdate() {
  const state = appState.sharedSyncState;
  if ((!realtimePending && liveRevision <= Number(reviewRevision || state.revision || 0)) ||
      document.hidden || navigator.onLine === false || !appState.appAuthStatusCache.authenticated ||
      state.inFlight) return;
  // If a pending write is sitting in retry backoff when a fresh SSE revision arrives, wake up & reconcile immediately!
  if (!conflictPaused && (state.dirty || state.pending || state.pushTimer)) {
    if (state.pending && state.retryTimer && !state.pushTimer) {
      clearTimeout(state.retryTimer);
      state.retryTimer = null;
      realtimePending = false;
      void pushSharedWarehouseState();
    }
    return;
  }
  realtimePending = false;
  liveRevision = 0;
  if (conflictPaused) void readDuringReview();
  else void pullSharedWarehouseState('realtime');
}

function refreshRealtimeSubscription() {
  var cloud = window.__sgpCloud;
  if (!cloud || !cloud.warehouse || !cloud.warehouse.subscribeRealtime) return;
  if (!appState.appAuthStatusCache.authenticated) return;
  var ids = (appState.W && Array.isArray(appState.W.list) ? appState.W.list : []).map(function (w) {
    return w.id;
  });
  cloud.warehouse.subscribeRealtime(ids, function () {
    if (!appState.appAuthStatusCache.authenticated) return;
    realtimePending = true;
    drainRealtimeUpdate();
  }, updateSyncStatusUI);
}

const POLL_BASE_MS = 20000;
const POLL_STEP_MS = 10000;
const POLL_MAX_MS = 45000;
const PULL_BACKGROUND_COOLDOWN_MS = 5000;
let adaptivePollDelayMs = POLL_BASE_MS;
let lastBackgroundPullAt = 0;
let lastAuthenticatedReadAttemptAt = 0;
const AUTHENTICATED_READ_INTERVAL_MS = 30 * 60 * 1000;
// Adaptive fallback revision polling when SSE is unavailable: 8s when active, backing off up to 25s while idle; paused completely when tab is hidden.
const REVISION_POLL_MIN_MS = 8000;
const REVISION_POLL_STEP_MS = 4000;
const REVISION_POLL_MAX_MS = 25000;
let revisionPollDelayMs = REVISION_POLL_MIN_MS;
let stopSharedRevSub: (() => void) | null = null;
let stopArchiveUiSub: (() => void) | null = null;
let sleepWatchTimer: ReturnType<typeof setInterval> | null = null;
let sleepWatchLastTick = 0;
let pollRunning = false;
let syncLoopActive = false;
export function isSharedSyncLoopActive(): boolean {
  return syncLoopActive;
}
let lastPollAt = 0;

function stripAuditLogsFromSnapshot(snap: { warehousesMeta: any[]; warehouses: Record<string, any> }) {
  var cleanWarehouses: Record<string, any> = {};
  Object.keys(snap.warehouses || {}).forEach(function (wid) {
    var wh = snap.warehouses[wid];
    if (wh && typeof wh === 'object') {
      cleanWarehouses[wid] = Object.assign({}, wh, { auditLogs: [] });
    } else {
      cleanWarehouses[wid] = wh;
    }
  });
  return {
    warehousesMeta: snap.warehousesMeta,
    warehouses: cleanWarehouses,
  };
}

let archiveBusy=false;
let archiveScan='';
let archiveFailures=0;
let archiveNextTry=0;

function uploadArchivedInbound(prefix:string,state:any):boolean {
  if(archiveBusy) return true;
  if(document.hidden || state.lastError || !state.revision || state.pushTimer || state.retryTimer ||
     Date.now()<archiveNextTry || !window.__sgpCloud?.warehouse?.saveState) return false;
  const snapshot=state.lastSyncedSnapshot;
  const ids=Object.keys(snapshot.warehouses||{}).sort();
  const keys=Object.keys(localStorage).filter(k=>k.startsWith(prefix)||k.startsWith('rejected:'+prefix));
  if(!keys.length) return false;
  const signature=JSON.stringify([prefix,ids,keys]);
  if(signature===archiveScan) return false;
  for(const wid of ids){
    const wh=snapshot.warehouses[wid];
    if(!Array.isArray(wh?.masuk)) continue;
    const {ready,complete}=inboundBatch(localStorage,prefix,wid,wh,state.revision);
    for(const key of complete){
      localStorage.setItem('inbound-ok:'+key,'1');
      localStorage.setItem('checked:'+key,'1');
    }
    if(!ready.length) continue;
    const startedAtRevision=state.revision;
    const auth=appState.authTransitionSeq,pin=appState.pinTransitionSeq;
    const active=()=>syncLoopActive && auth===appState.authTransitionSeq && pin===appState.pinTransitionSeq &&
      prefix===reviewPrefix(appState.appAuthEmail,getEffectiveRole());
    archiveBusy=true;
    let pull=false;
    void submitInbound(ready,state.revision,wid,payload=>
      window.__sgpCloud.warehouse.saveState(payload,appState.appAuthToken||null,appState.pinSessionToken||undefined)
    ).then(count=>{
      if(!active()) return;
      archiveFailures=archiveNextTry=0;
      pull=true;
      showToast(count+' transaksi Barang Masuk dari arsip tersimpan di server.','ok');
    }).catch(err=>{
      if(!active()) return;
      archiveFailures++;
      if(err?.status===409 && archiveFailures<=2) pull=true;
      else if([400,403,422].includes(err?.status)){
        archiveScan=signature;
        showToast('Sebagian arsip perlu diperiksa. Buka Arsip Lokal untuk melihat detail.','warn');
      } else {
        archiveNextTry=Date.now()+Math.min(300000,5000*2**Math.min(archiveFailures,6));
      }
    }).finally(()=>{
      archiveBusy=false;
      if(!active()) return;
      if(pull && state.revision>startedAtRevision) {
        resumeTransactions();
      } else if(pull) {
        realtimePending=true;
        drainRealtimeUpdate();
      }
    });
    return true;
  }
  archiveNextTry=0;
  archiveScan=signature;
  return false;
}

// Work from an acknowledged revision, then use the normal authenticated delta writer.
function resumeTransactions() {
  const state=appState.sharedSyncState;
  if (!syncLoopActive || !appState.appAuthEmail || !appState.appAuthStatusCache.authenticated ||
      state.storageMode!=='postgres' || !state.initialCloudLoaded || !state.lastSyncedSnapshot ||
      state.pending || state.dirty || state.inFlight || conflictPaused || navigator.onLine===false) return;
  try {
    const prefix=reviewPrefix(appState.appAuthEmail,getEffectiveRole());
    if(uploadArchivedInbound(prefix,state)) return;
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(prefix) || localStorage.getItem('checked:'+key)) continue;
      let draft;
      try { draft=JSON.parse(localStorage.getItem(key) || 'null'); } catch { continue; }
      if (!draft?.delta?.warehouses || draft.serverRevision>state.revision) continue;
      // Ordinary inbound records are handled by the batch planner, even for
      // archived keys. Do not scan the full inbound history again per row.
      if(!Object.values<any>(draft.delta.warehouses).some(p=>p.collections?.keluar || p.collections?.pindah)) continue;
      const {ready,unresolved}=recoverableRows(draft,state.lastSyncedSnapshot);
      if (!ready.length && !unresolved) { localStorage.setItem('checked:'+key,'1'); continue; }
      // A rejected batch may contain other independent inserts. Never retry a
      // single invalid row, otherwise every rejection could create another retry.
      if (!ready.length || (Array.isArray(draft.newRows) && draft.newRows.length < 2 &&
          !draft.reason?.startsWith('Perubahan bersamaan di '))) continue;
      for (const {wid,name,row} of ready) {
        if(name==='masuk') continue; // handled across archives as a single revision-checked batch
        const marker='sent:'+key+':'+JSON.stringify([wid,name,row.id]);
        if (localStorage.getItem(marker)) continue;
        const wh=readWarehouseData(wid);
        if (!Array.isArray(wh[name]) || wh[name].some(r=>r.id===row.id)) continue;
        wh[name].push(row);
        writeWarehouseData(wid,wh);
        localStorage.setItem(marker,'1');
        triggerRenderOrDefer();
        return;
      }
    }
  } catch { /* Keep the original if storage is inaccessible. */ }
}

function isolateRejectedBatch(reason: string, remote: any, owner: string, role: string): boolean {
  const state = appState.sharedSyncState;
  const base = state.lastSyncedSnapshot;
  if (!syncLoopActive || !appState.appAuthStatusCache.authenticated || !owner ||
      appState.appAuthEmail !== owner || getEffectiveRole() !== role ||
      state.storageMode !== 'postgres' || !base?.warehouses || !state.revision ||
      !remote?.warehouses || !Array.isArray(remote.warehousesMeta) ||
      !Number.isSafeInteger(remote.revision) || remote.revision < state.revision) return false;
  const local = buildHydratedSnapshotFromLocal();
  const delta = computeClientSnapshotDelta(base, local);
  const meta = list => stableStringify((list || []).map(w => [w.id, w.nama, Boolean(w.legacy)]));
  // Keep linked movements, approvals and their audit records together.
  if (!delta?.warehouses || delta.removedWarehouses?.length || delta.warehousesMeta ||
      meta(base.warehousesMeta) !== meta(remote.warehousesMeta) ||
      Object.keys(local.warehouses).some(id => !remote.warehouses[id] || !base.warehouses[id])) return false;
  const {retry,queued,rejected}=partitionRejected(delta,base,remote,reason);
  // Only rejected rows are kept as a receipt. Never feed them into the retry queue.
  if (rejected) {
    try {
      if (!saveReviewDraft(localStorage, 'rejected:'+reviewPrefix(owner,role), {
        at:Date.now(),reason,revision:state.revision,serverRevision:remote.revision,delta:rejected
      })) return false;
    } catch { return false; }
  }
  const next=retry ? applyClientSnapshotDelta(remote.warehousesMeta,remote.warehouses,retry) : remote;
  const serverBase=retry ? cloneJsonSafe({warehousesMeta:remote.warehousesMeta,warehouses:remote.warehouses}) : undefined;
  state.pending=state.dirty=Boolean(retry);
  applySharedStateLocally({
    warehousesMeta: next.warehousesMeta, warehouses: next.warehouses, revision: remote.revision,
    partialWarehouses: Boolean(state.partialWarehouses), hydratedWarehouseIds: Object.keys(local.warehouses),
    auditLogsMeta: remote.auditLogsMeta
  },serverBase);
  state.lastSyncedSnapshot = serverBase || state.snapshot;
  state.initialCloudLoaded = true;
  state.lastError = '';
  state.retryDelayMs = 2000;
  conflictPaused = false;
  reviewRevision = 0;
  realtimePending = true;
  saveSyncPersistence(!retry);
  triggerRenderOrDefer();
  if (rejected) showToast('Sebagian data ditolak. '+reason+(queued?' · '+queued+' transaksi lain sedang dikirim.':''),'warn');
  else if (!queued) showToast('Transaksi sudah tercatat di server.','ok');
  return true;
}

function pauseWarehouseConflict(message: string) {
  conflictPaused = true;
  reviewRevision = 0;
  realtimePending = true;
  if (appState.sharedSyncState.retryTimer) {
    clearTimeout(appState.sharedSyncState.retryTimer);
    appState.sharedSyncState.retryTimer = null;
  }
  appState.sharedSyncState.lastError = message;
  appState.sharedSyncState.pending = true;
  appState.sharedSyncState.dirty = false;
  saveSyncPersistence(false);
  showToast(message, 'warn');
}

// Resilient fallback when localStorage is full or remote warehousesMeta changed:
// persists rejected rows straight to PostgreSQL warehouse_sync_archives and keeps valid independent rows flowing!
function isolateRejectedViaCloudFallback(reason: string, remote: any, owner: string, role: string): boolean {
  const state = appState.sharedSyncState;
  const base = state.lastSyncedSnapshot;
  if (
    !syncLoopActive ||
    !appState.appAuthStatusCache.authenticated ||
    !owner ||
    appState.appAuthEmail !== owner ||
    getEffectiveRole() !== role ||
    !base?.warehouses ||
    !state.revision ||
    !remote?.warehouses ||
    !Array.isArray(remote.warehousesMeta) ||
    !Number.isSafeInteger(remote.revision) ||
    remote.revision < state.revision
  ) {
    return false;
  }
  const local = buildHydratedSnapshotFromLocal();
  const delta = computeClientSnapshotDelta(normalizeSnapshotForSyncBase(base), local);
  if (!delta?.warehouses || Object.keys(delta.warehouses).length === 0) return false;
  const { retry, queued, rejected } = partitionRejected(delta, base, remote, reason);
  if (rejected && Object.keys(rejected.warehouses || {}).length > 0) {
    const whIds = Object.keys(rejected.warehouses);
    enqueueCloudArchive({
      warehouseId: whIds[0] || '',
      ownerEmail: owner,
      ownerRole: (role === 'super_admin' || role === 'admin' ? role : 'stockkeeper'),
      kind: 'rejected',
      status: 'pending_review',
      reason,
      baseRevision: state.revision,
      serverRevision: remote.revision,
      delta: rejected,
      createdAtMs: Date.now(),
    });
  }
  const next = retry ? applyClientSnapshotDelta(remote.warehousesMeta, remote.warehouses, retry) : remote;
  const serverBase = retry ? cloneJsonSafe({ warehousesMeta: remote.warehousesMeta, warehouses: remote.warehouses }) : undefined;
  state.pending = state.dirty = Boolean(retry);
  applySharedStateLocally(
    {
      warehousesMeta: next.warehousesMeta,
      warehouses: next.warehouses,
      revision: remote.revision,
      partialWarehouses: Boolean(state.partialWarehouses),
      hydratedWarehouseIds: Array.from(new Set([...Object.keys(local.warehouses), ...Object.keys(remote.warehouses || {})])),
      auditLogsMeta: remote.auditLogsMeta,
    },
    serverBase
  );
  state.lastSyncedSnapshot = serverBase ? normalizeSnapshotForSyncBase(serverBase) : state.snapshot;
  state.initialCloudLoaded = true;
  state.lastError = '';
  state.retryCount = 0;
  state.retryDelayMs = 2000;
  conflictPaused = false;
  reviewRevision = 0;
  realtimePending = true;
  saveSyncPersistence(!retry);
  triggerRenderOrDefer();
  if (rejected) {
    showToast(
      'Sebagian data ditolak & diarsipkan ke cloud. ' +
        reason +
        (queued ? ' · ' + queued + ' transaksi valid lainnya langsung dikirim.' : ''),
      'warn'
    );
  }
  return true;
}

function handleRoleUnlockedEvent(): void {
  if (!syncLoopActive || !appState.appAuthStatusCache.authenticated) return;
  const state = appState.sharedSyncState;
  const hadAuthBlock = conflictPaused || Boolean(state.lastError);
  if (!state.pending && !hadAuthBlock) {
    void pullSharedWarehouseState('realtime');
    return;
  }
  conflictPaused = false;
  reviewRevision = 0;
  state.lastError = '';
  state.retryDelayMs = 2000;
  if (state.retryTimer) {
    clearTimeout(state.retryTimer);
    state.retryTimer = null;
  }
  updateSyncStatusUI();
  if (state.pending && !state.inFlight) {
    void pushSharedWarehouseState();
  } else if (!state.inFlight) {
    void pullSharedWarehouseState('realtime');
  }
}

export async function archivePendingAndPullFromServer(): Promise<boolean> {
  const state = appState.sharedSyncState;
  if (!appState.appAuthStatusCache.authenticated || state.inFlight) return false;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    showToast('Perangkat sedang offline. Sambungkan internet dahulu sebelum mengambil data server.', 'warn');
    return false;
  }
  try {
    const base = state.lastSyncedSnapshot || state.snapshot || null;
    const local = buildHydratedSnapshotFromLocal();
    const diff = base?.warehouses ? computeClientSnapshotDelta(base, local) : null;
    const hasDiff = Boolean(diff && Object.keys(diff).length > 0);
    if (hasDiff && appState.appAuthEmail) {
      const saved = saveReviewDraft(
        localStorage,
        'rejected:' + reviewPrefix(appState.appAuthEmail, getEffectiveRole()),
        {
          at: Date.now(),
          reason: state.lastError || 'Diarsipkan manual oleh pengguna saat pemulihan sinkronisasi',
          revision: state.revision,
          serverRevision: state.revision,
          delta: diff,
        }
      );
      if (!saved) {
        // Even if browser localStorage is full, persist straight to PostgreSQL cloud archive so zero data is ever lost!
        const whIds = diff?.warehouses ? Object.keys(diff.warehouses) : [];
        const effRole = getEffectiveRole();
        enqueueCloudArchive({
          warehouseId: whIds[0] || '',
          ownerEmail: appState.appAuthEmail,
          ownerRole: effRole === 'super_admin' || effRole === 'admin' ? effRole : 'stockkeeper',
          kind: 'manual_archive',
          status: 'pending_review',
          reason: state.lastError || 'Diarsipkan ke cloud saat pemulihan sinkronisasi (storage browser penuh)',
          baseRevision: state.revision,
          serverRevision: state.revision,
          delta: diff as Record<string, unknown>,
          createdAtMs: Date.now(),
        });
        await flushArchiveQueueToServer();
      }
    }
    if (state.pushTimer) {
      clearTimeout(state.pushTimer);
      state.pushTimer = null;
    }
    if (state.retryTimer) {
      clearTimeout(state.retryTimer);
      state.retryTimer = null;
    }
    conflictPaused = false;
    reviewRevision = 0;
    state.pending = false;
    state.dirty = false;
    state.pendingMutationId = '';
    state.lastError = '';
    state.retryDelayMs = 2000;
    // Force full fresh snapshot from PostgreSQL so local cache matches server 100%
    state.revision = 0;
    state.initialCloudLoaded = false;
    state.lastSyncedSnapshot = null;
    state.snapshot = null;
    state.partialWarehouses = false;
    state.hydratedWarehouseIds = [];
    saveSyncPersistence(false);
    await pullSharedWarehouseState('manual');
    showToast(
      hasDiff
        ? 'Perubahan lokal diarsipkan ke Arsip Lokal & data terbaru dari server berhasil dimuat.'
        : 'Sinkronisasi direset & data terbaru dari server berhasil dimuat.',
      'ok'
    );
    return true;
  } catch (err: any) {
    showToast((err && err.message) || 'Gagal memulihkan data dari server.', 'err');
    return false;
  }
}

export function openSyncRecoveryModal(): void {
  const state = appState.sharedSyncState;
  const existing = document.getElementById('sync-recovery-dialog') as HTMLDialogElement | null;
  if (existing) existing.remove();

  const dialog = document.createElement('dialog');
  dialog.id = 'sync-recovery-dialog';
  dialog.style.cssText =
    'color:CanvasText;background:Canvas;width:min(520px,92vw);max-height:82vh;overflow:auto;border:1px solid #8885;border-radius:14px;padding:20px;box-shadow:0 20px 50px rgba(0,0,0,.28)';

  const base = state.lastSyncedSnapshot || state.snapshot || null;
  const local = buildHydratedSnapshotFromLocal();
  const diff = base?.warehouses ? computeClientSnapshotDelta(base, local) : null;
  const pendingSummaryLines: string[] = [];
  if (diff?.warehouses) {
    for (const [wid, patch] of Object.entries(diff.warehouses)) {
      const cols = Object.entries(patch.collections || {})
        .filter(([k]) => k !== 'auditLogs')
        .map(([k, v]) => `${k}: ${(v.upserts?.length || 0) + (v.removes?.length || 0)}`);
      if (cols.length) pendingSummaryLines.push(`${getWhMeta(wid).nama} (${wid}) → ${cols.join(', ')}`);
    }
  }

  const needsPin =
    /PIN|Stockkeeper|Admin\/Super Admin|berwenang|berhak/i.test(state.lastError || '');

  const h = document.createElement('h3');
  h.textContent = 'Pemulihan Sinkronisasi Tertunda';
  h.style.margin = '0 0 8px';
  dialog.append(h);

  const errP = document.createElement('p');
  errP.style.cssText = 'margin:0 0 12px;font-size:13px;padding:10px 12px;border-radius:8px;background:rgba(220,38,38,.09);border:1px solid rgba(220,38,38,.25)';
  errP.textContent = state.lastError || 'Terdapat perubahan lokal yang belum berhasil dikirim ke server PostgreSQL.';
  dialog.append(errP);

  const archiveStats = getArchiveSyncStats();
  const syncedTime = state.lastSyncedAt > 0 ? formatSyncTimeWib(state.lastSyncedAt) : 'Belum tercatat';

  const metaP = document.createElement('p');
  metaP.style.cssText = 'margin:0 0 12px;font-size:12.5px;opacity:.85;line-height:1.5';
  metaP.textContent =
    `Role aktif: ${getEffectiveRole()} · Revisi lokal: #${state.revision} · ` +
    `Koneksi: ${isWarehouseLiveConnected() ? 'Real-time Live SSE' : 'Auto Sync'} · ` +
    `Terakhir sinkron: ${syncedTime}` +
    ` · Arsip Cloud: ${archiveStats.cloudTotalCount} (${archiveStats.cloudPendingCount} perlu ditinjau` +
    (archiveStats.localUnsyncedCount > 0 ? `, ${archiveStats.localUnsyncedCount} mengantre upload` : '') +
    ')' +
    (pendingSummaryLines.length ? ' · Pending: ' + pendingSummaryLines.join(' | ') : '');
  dialog.append(metaP);

  const actions = document.createElement('div');
  actions.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;margin-top:14px';

  const retryBtn = document.createElement('button');
  retryBtn.type = 'button';
  retryBtn.className = 'btn btn-primary';
  retryBtn.textContent = 'Coba Sinkronkan Lagi';
  retryBtn.onclick = async () => {
    dialog.close();
    await pullSharedWarehouseState('manual');
  };
  actions.append(retryBtn);

  if (needsPin) {
    const pinBtn = document.createElement('button');
    pinBtn.type = 'button';
    pinBtn.className = 'btn';
    pinBtn.textContent = 'Buka Role / Masukkan PIN';
    pinBtn.onclick = () => {
      dialog.close();
      void openRoleModal('admin');
    };
    actions.append(pinBtn);
  }

  const resetBtn = document.createElement('button');
  resetBtn.type = 'button';
  resetBtn.className = 'btn btn-danger';
  resetBtn.textContent = 'Arsipkan Lokal & Ambil Data Server';
  resetBtn.onclick = async () => {
    resetBtn.disabled = true;
    resetBtn.textContent = 'Memulihkan…';
    const ok = await archivePendingAndPullFromServer();
    if (ok) dialog.close();
    else {
      resetBtn.disabled = false;
      resetBtn.textContent = 'Arsipkan Lokal & Ambil Data Server';
    }
  };
  actions.append(resetBtn);

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'btn';
  closeBtn.textContent = 'Tutup';
  closeBtn.onclick = () => dialog.close();
  actions.append(closeBtn);

  dialog.append(actions);
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();
}

export async function pushSharedWarehouseState(
  forceInitialPush?: boolean,
  pushOpts?: { keepalive?: boolean }
) {
  if (conflictPaused) return;
  var cloud = await waitForCloudBridge(2000);
  if (!appState.appAuthStatusCache.authenticated || !cloud || !cloud.warehouse) return;
  if (!appState.sharedSyncState.initialCloudLoaded && !forceInitialPush) {
    var candidateSnap = buildSharedSnapshotFromLocal();
    if (isSharedSnapshotEmpty(candidateSnap)) {
      return;
    }
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    appState.sharedSyncState.pending = true;
    appState.sharedSyncState.dirty = true;
    saveSyncPersistence(false);
    if (!appState.sharedSyncState.offlineNotified) {
      appState.sharedSyncState.offlineNotified = true;
      showToast('Koneksi terputus — perubahan tetap tersimpan di perangkat dan akan disinkronkan otomatis saat online.', 'warn');
    }
    return;
  }
  if (appState.sharedSyncState.inFlight) {
    appState.sharedSyncState.dirty = true;
    appState.sharedSyncState.pending = true;
    saveSyncPersistence(false);
    return;
  }
  appState.sharedSyncState.inFlight = true;
  appState.sharedSyncState.dirty = false;
  if (!appState.sharedSyncState.pendingMutationId) {
    appState.sharedSyncState.pendingMutationId = createClientMutationId();
  }
  const sentMutationId = appState.sharedSyncState.pendingMutationId;
  updateSyncStatusUI();
  const ownerAtSend = appState.appAuthEmail;
  const roleAtSend = getEffectiveRole();
  const baseAtSend = appState.sharedSyncState.lastSyncedSnapshot;
  var hadPendingBefore = appState.sharedSyncState.pending;
  try {
    var baseRev = Number(appState.sharedSyncState.revision || 0);
    var baseSnap = appState.sharedSyncState.lastSyncedSnapshot || appState.sharedSyncState.snapshot || null;
    // Always restore partial warehouse scope from baseSnap BEFORE building localSnap so unhydrated warehouses never generate phantom full diffs.
    if (
      baseSnap &&
      baseSnap.warehouses &&
      (!Array.isArray(appState.sharedSyncState.hydratedWarehouseIds) ||
        appState.sharedSyncState.hydratedWarehouseIds.length === 0)
    ) {
      const baseWhIds = Object.keys(baseSnap.warehouses);
      const knownWhIds = (baseSnap.warehousesMeta || appState.W.list || []).map((w: any) => String(w?.id || '')).filter(Boolean);
      if (baseWhIds.length > 0) {
        appState.sharedSyncState.hydratedWarehouseIds = baseWhIds;
        appState.sharedSyncState.partialWarehouses = knownWhIds.some((id: string) => !baseWhIds.includes(id));
      }
    }
    var localSnap = buildHydratedSnapshotFromLocal();
    if (
      appState.sharedSyncState.partialWarehouses &&
      (forceInitialPush || baseRev <= 0 || !(baseSnap && baseSnap.warehouses)) &&
      appState.sharedSyncState.storageMode !== 'firestore' &&
      window.__sgpCloud?.warehouse?.getState
    ) {
      var fullSeedRes = await window.__sgpCloud.warehouse.getState(null, appState.appAuthToken || null);
      if (fullSeedRes && fullSeedRes.warehouses) {
        var existingHydrated = new Set(appState.sharedSyncState.hydratedWarehouseIds || []);
        Object.keys(fullSeedRes.warehouses).forEach(function (fid) {
          if (!existingHydrated.has(fid)) {
            writeWarehouseData(fid, Object.assign(defaultWhData(), fullSeedRes.warehouses[fid] || {}), true);
          }
        });
        appState.sharedSyncState.partialWarehouses = false;
        appState.sharedSyncState.hydratedWarehouseIds = appState.W.list.map(function (w) { return w.id; });
        localSnap = buildHydratedSnapshotFromLocal();
      }
    }
    var isServerStockkeeper = appState.sharedSyncState.storageMode !== 'firestore' && getEffectiveRole() === 'stockkeeper';
    var outboundSnap = isServerStockkeeper ? stripAuditLogsFromSnapshot(localSnap) : localSnap;
    var canDelta =
      !forceInitialPush &&
      baseRev > 0 &&
      Boolean(baseSnap && baseSnap.warehouses) &&
      appState.sharedSyncState.storageMode !== 'firestore';
    // Never generate phantom diffs for existing warehouses that were never hydrated into baseSnap.
    if (canDelta && baseSnap?.warehouses) {
      const existingBaseMetaIds = new Set((baseSnap.warehousesMeta || []).map((w: any) => String(w?.id || '')));
      const filteredOutboundWhs: Record<string, any> = {};
      for (const [wid, wData] of Object.entries(outboundSnap.warehouses || {})) {
        if (Object.prototype.hasOwnProperty.call(baseSnap.warehouses, wid) || !existingBaseMetaIds.has(wid)) {
          filteredOutboundWhs[wid] = wData;
        }
      }
      outboundSnap = { warehousesMeta: outboundSnap.warehousesMeta, warehouses: filteredOutboundWhs };
    }
    // Exclude audit history from both sides so a Stockkeeper save does not request audit deletions.
    var normalizedBaseSnap = canDelta ? normalizeSnapshotForSyncBase(baseSnap) : baseSnap;
    if (canDelta && normalizedBaseSnap) {
      outboundSnap = prunePhantomBackfillNoise(getEffectiveRole(), normalizedBaseSnap, outboundSnap);
    }
    var deltaBase = canDelta && isServerStockkeeper ? stripAuditLogsFromSnapshot(normalizedBaseSnap) : normalizedBaseSnap;
    var deltaPayload = canDelta ? computeClientSnapshotDelta(deltaBase, outboundSnap) : null;

    if (canDelta && deltaPayload && Object.keys(deltaPayload).length === 0) {
      appState.sharedSyncState.initialCloudLoaded = true;
      appState.sharedSyncState.pending = false;
      appState.sharedSyncState.dirty = false;
      appState.sharedSyncState.pendingMutationId = '';
      appState.sharedSyncState.retryCount = 0;
      appState.sharedSyncState.retryDelayMs = 2000;
      appState.sharedSyncState.lastError = '';
      appState.sharedSyncState.lastSyncedAt = Date.now();
      saveSyncPersistence(false);
      return;
    }

    var savePayload =
      canDelta && deltaPayload
        ? {
            mode: 'delta' as const,
            baseRevision: baseRev,
            clientMutationId: sentMutationId,
            delta: deltaPayload,
          }
        : {
            mode: 'full' as const,
            baseRevision: baseRev,
            clientMutationId: sentMutationId,
            warehousesMeta: outboundSnap.warehousesMeta,
            warehouses: outboundSnap.warehouses,
          };

    var res = await window.__sgpCloud.warehouse.saveState(
      savePayload,
      appState.appAuthToken || null,
      appState.pinSessionToken || undefined,
      pushOpts?.keepalive ? { keepalive: true } : undefined
    );

    var targetLabel = appState.sharedSyncState.storageMode === 'firestore'
      ? 'Firebase'
      : (appState.sharedSyncState.storageMode === 'postgres' ? 'Neon PostgreSQL' : 'server');

    if (res && res.ok) {
      appState.sharedSyncState.initialCloudLoaded = true;
      appState.sharedSyncState.revision = Number(res.revision || 0);
      var hydratedAllowSet =
        appState.sharedSyncState.partialWarehouses && Array.isArray(appState.sharedSyncState.hydratedWarehouseIds)
          ? new Set<string>(appState.sharedSyncState.hydratedWarehouseIds)
          : null;
      var syncedBase: any = cloneJsonSafe(outboundSnap);
      if (isServerStockkeeper && baseSnap) {
        syncedBase = restoreBaseAuditLogsForStockkeeper(syncedBase, baseSnap);
      }
      var rebasedDelta =
        res.rebased && res.serverDelta
          ? filterDeltaToHydratedWarehouses(res.serverDelta, hydratedAllowSet)
          : null;
      var committedDelta =
        res.committedDelta
          ? filterDeltaToHydratedWarehouses(res.committedDelta, hydratedAllowSet)
          : null;

      if (rebasedDelta && Object.keys(rebasedDelta).length > 0) {
        syncedBase = applyClientSnapshotDelta(syncedBase.warehousesMeta, syncedBase.warehouses, rebasedDelta);
      }
      if (committedDelta && Object.keys(committedDelta).length > 0) {
        syncedBase = applyClientSnapshotDelta(syncedBase.warehousesMeta, syncedBase.warehouses, committedDelta);
      }
      syncedBase = normalizeSnapshotForSyncBase(syncedBase);

      var shouldRenderAfterCommit = false;
      if (!appState.sharedSyncState.dirty) {
        // Apply server-rebased remote changes + authoritative server-stamped timestamps into local cache
        // so writer & PostgreSQL remain 100% byte-for-byte identical after every save!
        var touchedCommitWids = new Set<string>([
          ...Object.keys((rebasedDelta && rebasedDelta.warehouses) || {}),
          ...Object.keys((committedDelta && committedDelta.warehouses) || {}),
        ]);
        if (touchedCommitWids.size > 0) {
          var currentLocalForStamp = buildHydratedSnapshotFromLocal();
          var nextLocalForStamp: any = currentLocalForStamp;
          if (rebasedDelta && Object.keys(rebasedDelta).length > 0) {
            nextLocalForStamp = applyClientSnapshotDelta(
              nextLocalForStamp.warehousesMeta,
              nextLocalForStamp.warehouses,
              rebasedDelta
            );
            shouldRenderAfterCommit = true;
          }
          if (committedDelta && Object.keys(committedDelta).length > 0) {
            nextLocalForStamp = applyClientSnapshotDelta(
              nextLocalForStamp.warehousesMeta,
              nextLocalForStamp.warehouses,
              committedDelta
            );
          }
          touchedCommitWids.forEach(function (twid) {
            if (hydratedAllowSet && !hydratedAllowSet.has(twid)) return;
            if (nextLocalForStamp.warehouses && nextLocalForStamp.warehouses[twid]) {
              writeWarehouseData(twid, Object.assign(defaultWhData(), nextLocalForStamp.warehouses[twid]), true);
            }
          });
        }
      } else if (rebasedDelta && Object.keys(rebasedDelta).length > 0) {
        // User made a new edit while this PUT was in flight: safely merge non-conflicting remote changes without touching the new edit!
        var midFlightLocal = buildHydratedSnapshotFromLocal();
        var safeRemoteUpdate = independentChanges(outboundSnap, midFlightLocal, rebasedDelta);
        if (safeRemoteUpdate && Object.keys(safeRemoteUpdate.safe.warehouses || {}).length > 0) {
          var appliedMid = applyClientSnapshotDelta(
            midFlightLocal.warehousesMeta,
            midFlightLocal.warehouses,
            safeRemoteUpdate.safe
          );
          Object.keys(safeRemoteUpdate.safe.warehouses).forEach(function (twid) {
            if (hydratedAllowSet && !hydratedAllowSet.has(twid)) return;
            if (appliedMid.warehouses && appliedMid.warehouses[twid]) {
              writeWarehouseData(twid, Object.assign(defaultWhData(), appliedMid.warehouses[twid]), true);
            }
          });
          shouldRenderAfterCommit = true;
        }
      }

      appState.sharedSyncState.snapshot = syncedBase;
      appState.sharedSyncState.lastSyncedSnapshot = syncedBase;
      appState.sharedSyncState.pending = appState.sharedSyncState.dirty;
      if (!appState.sharedSyncState.dirty && appState.sharedSyncState.pendingMutationId === sentMutationId) {
        appState.sharedSyncState.pendingMutationId = '';
      }
      appState.sharedSyncState.retryCount = 0;
      appState.sharedSyncState.retryDelayMs = 2000;
      appState.sharedSyncState.lastError = '';
      appState.sharedSyncState.lastSyncedAt = Date.now();
      adaptivePollDelayMs = POLL_BASE_MS;
      revisionPollDelayMs = REVISION_POLL_MIN_MS;
      if (appState.sharedSyncState.revision > 0) {
        broadcastLocalWarehouseRevision(appState.sharedSyncState.revision);
      }
      if (res.storageMode) appState.sharedSyncState.storageMode = res.storageMode;
      targetLabel = appState.sharedSyncState.storageMode === 'firestore'
        ? 'Firebase'
        : (appState.sharedSyncState.storageMode === 'postgres' ? 'Neon PostgreSQL' : 'server');
      saveSyncPersistence(true);
      refreshRealtimeSubscription();
      if (shouldRenderAfterCommit) {
        triggerRenderOrDefer();
      }
      // If server confirmed an idempotent replay while newer revisions already exist, catch up immediately.
      if (res.idempotentReplay && typeof res.latestRevision === 'number' && res.latestRevision > appState.sharedSyncState.revision) {
        liveRevision = Math.max(liveRevision, res.latestRevision);
        realtimePending = true;
      }
      if (appState.sharedSyncState.offlineNotified && hadPendingBefore) {
        appState.sharedSyncState.offlineNotified = false;
        showToast('Koneksi kembali stabil — seluruh perubahan tertunda berhasil tersimpan ke ' + targetLabel + '.', 'ok');
      } else {
        appState.sharedSyncState.offlineNotified = false;
      }
    }
  } catch (err) {
    var msg = (err && err.message) || 'Gagal menyinkronkan ke server';
    appState.sharedSyncState.lastError = msg;
    var isDeltaConflict = Boolean(
      err &&
        (err.status === 409 || err.conflict) &&
        err.conflictMode === 'delta' &&
        err.delta &&
        typeof err.revision === 'number'
    );
    var isFullConflict = Boolean(
      err && (err.status === 409 || err.conflict) && err.latest && Array.isArray(err.latest.warehousesMeta)
    );
    if (err?.status === 422 || err?.status === 400) {
      if (appState.sharedSyncState.dirty) return;
      const remoteForReject = { ...baseAtSend, revision: baseRev };
      if (
        baseAtSend !== appState.sharedSyncState.lastSyncedSnapshot ||
        (!isolateRejectedBatch(msg, remoteForReject, ownerAtSend, roleAtSend) &&
          !isolateRejectedViaCloudFallback(msg, remoteForReject, ownerAtSend, roleAtSend))
      ) {
        pauseWarehouseConflict(msg);
      }
    } else if (err && err.status === 403) {
      if (getEffectiveRole() !== 'super_admin') {
        pauseWarehouseConflict('Perubahan lokal memerlukan akses Admin/Super Admin. Buka menu Role & masukkan PIN untuk melanjutkan sinkronisasi. (' + msg + ')');
      } else if (/Stockkeeper|Hanya Super Admin/i.test(msg)) {
        void refreshPinStatus();
        pauseWarehouseConflict('Sesi PIN Super Admin tidak terverifikasi di server atau sudah berakhir. Masukkan PIN Super Admin ulang lalu klik sinkronisasi. (' + msg + ')');
      } else if (
        baseAtSend !== appState.sharedSyncState.lastSyncedSnapshot ||
        (!isolateRejectedBatch(msg, { ...baseAtSend, revision: baseRev }, ownerAtSend, roleAtSend) &&
          !isolateRejectedViaCloudFallback(msg, { ...baseAtSend, revision: baseRev }, ownerAtSend, roleAtSend))
      ) {
        pauseWarehouseConflict(msg);
      }
    } else if (err && err.status === 401) {
      appState.sharedSyncState.pending = true;
      appState.sharedSyncState.dirty = false;
      saveSyncPersistence(false);
      void syncAppAuthStatus(true);
    } else if (isDeltaConflict || isFullConflict) {
      var conflictBaseSnap =
        appState.sharedSyncState.lastSyncedSnapshot ||
        appState.sharedSyncState.snapshot ||
        safeGet(SYNC_BASE_KEY, null) ||
        null;
      var remoteLatest: any = null;
      if (isFullConflict) {
        remoteLatest = err.latest;
      } else if (conflictBaseSnap && conflictBaseSnap.warehouses) {
        var appliedConflict = applyClientSnapshotDelta(
          err.warehousesMeta || conflictBaseSnap.warehousesMeta || [],
          conflictBaseSnap.warehouses || {},
          err.delta
        );
        remoteLatest = {
          revision: Number(err.revision || 0),
          updatedAt: Number(err.updatedAt || Date.now()),
          updatedBy: String(err.updatedBy || ''),
          warehousesMeta: appliedConflict.warehousesMeta,
          warehouses: appliedConflict.warehouses,
          auditLogsMeta: err.auditLogsMeta,
        };
      }
      if (!remoteLatest && isDeltaConflict && window.__sgpCloud?.warehouse?.getState) {
        // Fallback when local conflict base is missing/corrupted: fetch fresh full server snapshot instead of retrying blindly.
        try {
          var fullFallback = await window.__sgpCloud.warehouse.getState(null, appState.appAuthToken || null);
          if (fullFallback && Array.isArray(fullFallback.warehousesMeta) && fullFallback.warehouses) {
            remoteLatest = fullFallback;
          }
        } catch {
          /* fall through to retry */
        }
      }
      if (!remoteLatest) {
        appState.sharedSyncState.pending = true;
        appState.sharedSyncState.dirty = true;
        saveSyncPersistence(false);
        scheduleSharedSyncRetry();
        return;
      }
      if (remoteLatest.warehouses) {
        remoteLatest = {
          ...remoteLatest,
          ...normalizeSnapshotForSyncBase({
            warehousesMeta: remoteLatest.warehousesMeta,
            warehouses: remoteLatest.warehouses,
          }),
        };
      }
      if (conflictBaseSnap && conflictBaseSnap.warehouses) {
        conflictBaseSnap = normalizeSnapshotForSyncBase(cloneJsonSafe(conflictBaseSnap));
      }
      var localSnapConflict = buildHydratedSnapshotFromLocal();
      var hydratedSetConflict =
        appState.sharedSyncState.partialWarehouses && Array.isArray(appState.sharedSyncState.hydratedWarehouseIds)
          ? appState.sharedSyncState.hydratedWarehouseIds
          : null;
      // A partial client must never send removals for unloaded warehouses.
      if (hydratedSetConflict) {
        remoteLatest = { ...remoteLatest, warehouses: Object.fromEntries(
          Object.entries(remoteLatest.warehouses || {}).filter(([id]) => hydratedSetConflict.includes(id))
        ) };
      }
      if (conflictBaseSnap) {
        reconcileMovements(conflictBaseSnap, localSnapConflict, remoteLatest);
        reconcileBatches(conflictBaseSnap, localSnapConflict, remoteLatest);
        reconcileMetadataDrift(conflictBaseSnap, localSnapConflict, remoteLatest);
        reconcileCounts(conflictBaseSnap, localSnapConflict, remoteLatest);
      }
      const conflict = conflictBaseSnap && findWarehouseSyncConflict(conflictBaseSnap, localSnapConflict, remoteLatest);
      if (conflict) {
        if (appState.sharedSyncState.dirty) return;
        const reason = 'Perubahan bersamaan di ' + conflict;
        if (
          baseAtSend !== appState.sharedSyncState.lastSyncedSnapshot ||
          (!isolateRejectedBatch(reason, remoteLatest, ownerAtSend, roleAtSend) &&
            !isolateRejectedViaCloudFallback(reason, remoteLatest, ownerAtSend, roleAtSend))
        ) {
          pauseWarehouseConflict(reason + '. Perubahan lokal masih tersimpan.');
        }
        return;
      }
      var mergedSnap = mergeSnapshots3Way(conflictBaseSnap, localSnapConflict, remoteLatest);
      if (hydratedSetConflict) {
        var filteredMergedWarehouses: Record<string, any> = {};
        hydratedSetConflict.forEach(function (hid) {
          if (mergedSnap.warehouses[hid]) filteredMergedWarehouses[hid] = mergedSnap.warehouses[hid];
        });
        mergedSnap.warehouses = filteredMergedWarehouses;
      }
      var cleanRemoteSnap = cloneJsonSafe({
        warehousesMeta: remoteLatest.warehousesMeta,
        warehouses: remoteLatest.warehouses || {}
      });
      applySharedStateLocally({
        revision: Number(remoteLatest.revision || 0),
        partialWarehouses: Boolean(appState.sharedSyncState.partialWarehouses),
        hydratedWarehouseIds: hydratedSetConflict || (mergedSnap.warehousesMeta || []).map(function (m: any) { return m.id; }),
        auditLogsMeta: remoteLatest.auditLogsMeta,
        warehousesMeta: mergedSnap.warehousesMeta,
        warehouses: mergedSnap.warehouses
      }, cleanRemoteSnap);
      if (err.storageMode) appState.sharedSyncState.storageMode = err.storageMode;
      triggerRenderOrDefer();
      try {
        var conflictRev = Number(remoteLatest.revision || 0);
        var conflictIsServerStockkeeper = appState.sharedSyncState.storageMode !== 'firestore' && getEffectiveRole() === 'stockkeeper';
        var outboundMergedSnap = conflictIsServerStockkeeper ? stripAuditLogsFromSnapshot(mergedSnap) : mergedSnap;
        var conflictRemoteSnap = { warehousesMeta: remoteLatest.warehousesMeta, warehouses: remoteLatest.warehouses || {} };
        var conflictDelta =
          conflictRev > 0 && appState.sharedSyncState.storageMode !== 'firestore'
            ? computeClientSnapshotDelta(
                conflictIsServerStockkeeper ? stripAuditLogsFromSnapshot(conflictRemoteSnap) : conflictRemoteSnap,
                outboundMergedSnap
              )
            : null;
        if (conflictDelta && Object.keys(conflictDelta).length === 0) {
          appState.sharedSyncState.initialCloudLoaded = true;
          appState.sharedSyncState.revision = conflictRev;
          appState.sharedSyncState.snapshot = cloneJsonSafe(outboundMergedSnap);
          appState.sharedSyncState.lastSyncedSnapshot = appState.sharedSyncState.snapshot;
          appState.sharedSyncState.pending = false;
          appState.sharedSyncState.dirty = false;
          appState.sharedSyncState.pendingMutationId = '';
          appState.sharedSyncState.retryDelayMs = 2000;
          appState.sharedSyncState.lastError = '';
          appState.sharedSyncState.lastSyncedAt = Date.now();
          appState.sharedSyncState.offlineNotified = false;
          adaptivePollDelayMs = POLL_BASE_MS;
          saveSyncPersistence(true);
          refreshRealtimeSubscription();
          showToast('Data sudah digabungkan dengan pembaruan server terbaru.', 'info');
          return;
        }
        const mergedMutationId = createClientMutationId();
        appState.sharedSyncState.pendingMutationId = mergedMutationId;
        var conflictPayload = conflictDelta
          ? {
              mode: 'delta' as const,
              baseRevision: conflictRev,
              clientMutationId: mergedMutationId,
              delta: conflictDelta,
            }
          : {
              mode: 'full' as const,
              baseRevision: conflictRev,
              clientMutationId: mergedMutationId,
              warehousesMeta: outboundMergedSnap.warehousesMeta,
              warehouses: outboundMergedSnap.warehouses,
            };
        var resolvedRes = await window.__sgpCloud.warehouse.saveState(
          conflictPayload,
          appState.appAuthToken || null,
          appState.pinSessionToken || undefined
        );
        if (resolvedRes && resolvedRes.ok) {
          appState.sharedSyncState.initialCloudLoaded = true;
          appState.sharedSyncState.revision = Number(resolvedRes.revision || 0);
          var conflictHydratedSet = hydratedSetConflict ? new Set<string>(hydratedSetConflict) : null;
          var resolvedBase: any = cloneJsonSafe(outboundMergedSnap);
          if (conflictIsServerStockkeeper && cleanRemoteSnap) {
            resolvedBase = restoreBaseAuditLogsForStockkeeper(resolvedBase, cleanRemoteSnap);
          }
          var resolvedServerDelta =
            resolvedRes.rebased && resolvedRes.serverDelta
              ? filterDeltaToHydratedWarehouses(resolvedRes.serverDelta, conflictHydratedSet)
              : null;
          var resolvedCommittedDelta =
            resolvedRes.committedDelta
              ? filterDeltaToHydratedWarehouses(resolvedRes.committedDelta, conflictHydratedSet)
              : null;
          if (resolvedServerDelta && Object.keys(resolvedServerDelta).length > 0) {
            resolvedBase = applyClientSnapshotDelta(resolvedBase.warehousesMeta, resolvedBase.warehouses, resolvedServerDelta);
          }
          if (resolvedCommittedDelta && Object.keys(resolvedCommittedDelta).length > 0) {
            resolvedBase = applyClientSnapshotDelta(resolvedBase.warehousesMeta, resolvedBase.warehouses, resolvedCommittedDelta);
          }
          resolvedBase = normalizeSnapshotForSyncBase(resolvedBase);
          if (!appState.sharedSyncState.dirty && (resolvedServerDelta || resolvedCommittedDelta)) {
            var resolvedTouched = new Set<string>([
              ...Object.keys((resolvedServerDelta && resolvedServerDelta.warehouses) || {}),
              ...Object.keys((resolvedCommittedDelta && resolvedCommittedDelta.warehouses) || {}),
            ]);
            resolvedTouched.forEach(function (twid) {
              if (conflictHydratedSet && !conflictHydratedSet.has(twid)) return;
              if (resolvedBase.warehouses && resolvedBase.warehouses[twid]) {
                writeWarehouseData(twid, Object.assign(defaultWhData(), resolvedBase.warehouses[twid]), true);
              }
            });
            triggerRenderOrDefer();
          }
          appState.sharedSyncState.snapshot = resolvedBase;
          appState.sharedSyncState.lastSyncedSnapshot = resolvedBase;
          appState.sharedSyncState.pending = appState.sharedSyncState.dirty;
          if (!appState.sharedSyncState.dirty) appState.sharedSyncState.pendingMutationId = '';
          appState.sharedSyncState.retryDelayMs = 2000;
          appState.sharedSyncState.lastError = '';
          appState.sharedSyncState.lastSyncedAt = Date.now();
          appState.sharedSyncState.offlineNotified = false;
          adaptivePollDelayMs = POLL_BASE_MS;
          if (appState.sharedSyncState.revision > 0) {
            broadcastLocalWarehouseRevision(appState.sharedSyncState.revision);
          }
          if (resolvedRes.storageMode) appState.sharedSyncState.storageMode = resolvedRes.storageMode;
          saveSyncPersistence(true);
          refreshRealtimeSubscription();
          showToast('Perubahan lintas perangkat digabungkan otomatis & tersimpan.', 'info');
          return;
        }
      } catch (mergePushErr) {
        const mergeMsg = (mergePushErr && mergePushErr.message) || msg;
        appState.sharedSyncState.lastError = mergeMsg;
        if (mergePushErr?.status === 401) {
          appState.sharedSyncState.pending = true;
          appState.sharedSyncState.dirty = false;
          saveSyncPersistence(false);
          void syncAppAuthStatus(true);
          return;
        }
        if (mergePushErr?.status === 403) {
          pauseWarehouseConflict(
            getEffectiveRole() !== 'super_admin'
              ? 'Perubahan lokal memerlukan akses Admin/Super Admin. Buka menu Role & masukkan PIN untuk melanjutkan sinkronisasi. (' + mergeMsg + ')'
              : mergeMsg
          );
          return;
        }
        if (mergePushErr?.status === 422 || mergePushErr?.status === 400) {
          if (!isolateRejectedBatch(mergeMsg, remoteLatest, ownerAtSend, roleAtSend)) {
            pauseWarehouseConflict(mergeMsg);
          }
          return;
        }
        const mergeConflictAgain = Boolean(mergePushErr && (mergePushErr.status === 409 || mergePushErr.conflict));
        appState.sharedSyncState.pending = true;
        appState.sharedSyncState.dirty = true;
        saveSyncPersistence(false);
        scheduleSharedSyncRetry(mergeConflictAgain);
        return;
      }
      appState.sharedSyncState.pending = true;
      appState.sharedSyncState.dirty = true;
      saveSyncPersistence(false);
      scheduleSharedSyncRetry(true);
    } else {
      appState.sharedSyncState.pending = true;
      appState.sharedSyncState.dirty = true;
      saveSyncPersistence(false);
      scheduleSharedSyncRetry();
      if (!appState.sharedSyncState.offlineNotified) {
        appState.sharedSyncState.offlineNotified = true;
        showToast('Sinkronisasi tertunda — data tetap aman dan akan dikirim ulang otomatis.', 'warn');
      }
    }
  } finally {
    appState.sharedSyncState.inFlight = false;
    resumeTransactions();
    updateSyncStatusUI();
    drainRealtimeUpdate();
    if (appState.sharedSyncState.dirty && appState.appAuthStatusCache.authenticated && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
      if (!appState.sharedSyncState.retryTimer) {
        scheduleSharedSyncPush();
      }
    }
  }
}

export async function pullSharedWarehouseState(isInitialOrManual?: boolean | string) {
  var cloud = await waitForCloudBridge(2000);
  if (!appState.appAuthStatusCache.authenticated || !cloud || !cloud.warehouse) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    if (isInitialOrManual === 'manual') {
      showToast('Perangkat sedang offline. Data tetap tersimpan aman secara lokal.', 'warn');
    }
    return;
  }
  if (isInitialOrManual === false && Date.now() - lastBackgroundPullAt < PULL_BACKGROUND_COOLDOWN_MS) {
    return;
  }
  const state = appState.sharedSyncState;
  const canResumePending = state.initialCloudLoaded ||
    (Number(state.revision) > 0 && Boolean(state.lastSyncedSnapshot?.warehouses));
  if (state.pending && canResumePending) {
    // Always restore partial warehouse scope from lastSyncedSnapshot before pushing so unhydrated warehouses are never sent as phantom diffs.
    if (!state.initialCloudLoaded && state.lastSyncedSnapshot?.warehouses && !state.hydratedWarehouseIds.length) {
      const ids = Object.keys(state.lastSyncedSnapshot.warehouses);
      const known = (state.lastSyncedSnapshot.warehousesMeta || appState.W.list || []).map((w: any) => String(w?.id || '')).filter(Boolean);
      if (ids.length) {
        state.hydratedWarehouseIds = ids;
        state.partialWarehouses = known.some((id: string) => !ids.includes(id));
      }
    }
    if (isInitialOrManual === 'manual' || isInitialOrManual === true) {
      if (appState.sharedSyncState.pushTimer) {
        clearTimeout(appState.sharedSyncState.pushTimer);
        appState.sharedSyncState.pushTimer = null;
      }
      if (isInitialOrManual === 'manual') {
        if (state.inFlight) return;
        conflictPaused = false;
        reviewRevision = 0;
      }
      await pushSharedWarehouseState();
      if (!appState.sharedSyncState.pending) {
        var manualLabel = appState.sharedSyncState.storageMode === 'firestore'
          ? 'Firebase'
          : (appState.sharedSyncState.storageMode === 'postgres' ? 'Neon PostgreSQL' : 'server');
        if (isInitialOrManual === 'manual') showToast('Perubahan tertunda berhasil disimpan ke ' + manualLabel, 'ok');
      } else {
        if (isInitialOrManual === 'manual') {
          showToast(state.lastError || 'Perubahan lokal masih menunggu sinkronisasi.', 'warn');
          if (conflictPaused || state.lastError) openSyncRecoveryModal();
        }
        return;
      }
    } else {
      if (!appState.sharedSyncState.inFlight && !appState.sharedSyncState.pushTimer && !appState.sharedSyncState.retryTimer) {
        void pushSharedWarehouseState();
      }
      return;
    }
  }
  // Recover from boot deadlock where pending=true & dirty=true but SYNC_BASE_KEY/revision is missing:
  // fetch server baseline, 3-way merge preserving local data, then push cleanly!
  const recoveringOrphanPending = Boolean(state.pending && !canResumePending);
  if (state.inFlight || state.pushTimer || (!recoveringOrphanPending && state.dirty)) return;
  appState.sharedSyncState.inFlight = true;
  updateSyncStatusUI();
  if (isInitialOrManual === false) {
    lastBackgroundPullAt = Date.now();
  }
  try {
    var curRev = Number(appState.sharedSyncState.revision || 0);
    var isInitialBootPull = !appState.sharedSyncState.initialCloudLoaded;
    var activeWid = (appState.W && appState.W.cur) || 'gp1';
    const cached = state.lastSyncedSnapshot;
    const isServer = state.storageMode !== 'firestore';
    const hasCachedWarehouse = Boolean(cached?.warehouses &&
      Object.prototype.hasOwnProperty.call(cached.warehouses, activeWid));
    // A global cursor cannot certify a warehouse absent from the local snapshot.
    var sinceParam = recoveringOrphanPending || (isInitialBootPull && isServer && !hasCachedWarehouse)
      ? null
      : (curRev > 0 ? curRev : null);
    if (isInitialBootPull && isServer && hasCachedWarehouse) {
      const hydrated = Object.keys(cached.warehouses);
      state.hydratedWarehouseIds = hydrated;
      const knownWarehouses = (cached.warehousesMeta || []).map(warehouse => warehouse.id);
      state.partialWarehouses = knownWarehouses.some(id => !hydrated.includes(id));
    }
    var getStateOpts =
      !recoveringOrphanPending && isInitialBootPull && appState.sharedSyncState.storageMode !== 'firestore'
        ? { warehouseId: activeWid }
        : undefined;
    lastAuthenticatedReadAttemptAt = Date.now();
    var res = await window.__sgpCloud.warehouse.getState(sinceParam, appState.appAuthToken || null, getStateOpts);
    // Recover orphan pending local data cleanly by 3-way merging against fresh server snapshot (zero data loss!)
    if (recoveringOrphanPending && res && Array.isArray(res.warehousesMeta) && res.warehousesMeta.length > 0 && res.warehouses) {
      if (res.storageMode) appState.sharedSyncState.storageMode = res.storageMode;
      const localOrphan = buildSharedSnapshotFromLocal();
      const remoteOrphan = { warehousesMeta: res.warehousesMeta, warehouses: res.warehouses };
      const cleanRemote = cloneJsonSafe(remoteOrphan);
      const mergedOrphan = isSharedSnapshotEmpty(localOrphan)
        ? remoteOrphan
        : mergeSnapshots3Way({ warehousesMeta: [], warehouses: {} }, localOrphan, remoteOrphan);
      const hasOrphanDiff = stableStringify(mergedOrphan) !== stableStringify(remoteOrphan);
      state.initialCloudLoaded = true;
      state.lastError = '';
      state.pending = hasOrphanDiff;
      state.dirty = hasOrphanDiff;
      applySharedStateLocally(
        {
          revision: Number(res.revision || 0),
          partialWarehouses: false,
          hydratedWarehouseIds: res.warehousesMeta.map((w: any) => w.id),
          auditLogsMeta: res.auditLogsMeta,
          warehousesMeta: mergedOrphan.warehousesMeta,
          warehouses: mergedOrphan.warehouses,
        },
        cleanRemote
      );
      if (!hasOrphanDiff) {
        state.lastSyncedSnapshot = state.snapshot;
        state.lastSyncedAt = Date.now();
        saveSyncPersistence(true);
      }
      triggerRenderOrDefer();
      refreshRealtimeSubscription();
      scheduleNextPoll();
      return;
    }
    // A user may save while a background read is in flight. Let the
    // pending write reconcile against the server before applying remote data.
    if (state.dirty || state.pending) {
      // A late boot response must never replace transactions saved on this device.
      if (isInitialOrManual === 'manual') showToast('Masih ada transaksi lokal yang menunggu dikirim.', 'warn');
      return;
    }
    if (res && res.storageMode) {
      appState.sharedSyncState.storageMode = res.storageMode;
    }
    appState.sharedSyncState.initialCloudLoaded = true;
    if (!res) return;
    state.lastError = '';
    if (isInitialBootPull) {
      refreshRealtimeSubscription();
      scheduleNextPoll();
    }
    if (res.changed === false) {
      appState.sharedSyncState.revision = Number(res.revision || appState.sharedSyncState.revision || 0);
      appState.sharedSyncState.lastSyncedAt = Date.now();
      adaptivePollDelayMs = Math.min(POLL_MAX_MS, adaptivePollDelayMs + POLL_STEP_MS);
      saveSyncPersistence(false);
      if (isInitialOrManual === 'manual') {
        showToast('Data sudah sinkron dengan server', 'ok');
      }
      return;
    }

    adaptivePollDelayMs = POLL_BASE_MS;

    var targetCloudLabel = appState.sharedSyncState.storageMode === 'firestore'
      ? 'Firebase'
      : (appState.sharedSyncState.storageMode === 'postgres' ? 'Neon PostgreSQL' : 'server');

    if (res.mode === 'delta' && res.delta) {
      var hasDeltaKeys = Object.keys(res.delta).length > 0;
      if (!hasDeltaKeys) {
        appState.sharedSyncState.revision = Number(res.revision || appState.sharedSyncState.revision || 0);
        appState.sharedSyncState.lastSyncedAt = Date.now();
        saveSyncPersistence(false);
        if (isInitialOrManual === 'manual') {
          showToast('Data sudah sinkron dengan ' + targetCloudLabel, 'ok');
        }
        return;
      }
      appState.sharedSyncState.lastSyncedAt = Date.now();
      applySharedStateLocally(res);
      appState.sharedSyncState.lastSyncedSnapshot = appState.sharedSyncState.snapshot;
      triggerRenderOrDefer();
      refreshRealtimeSubscription();
      if (isInitialOrManual === 'manual') {
        showToast('Pembaruan terbaru dimuat dari ' + targetCloudLabel, 'ok');
      } else if (isInitialOrManual !== true) {
        showToast('Data terbaru disinkronkan dari ' + targetCloudLabel, 'info');
      }
      return;
    }

    var hasRemoteWarehouses = Array.isArray(res.warehousesMeta) && res.warehousesMeta.length > 0;
    if (!hasRemoteWarehouses) {
      if (sinceParam && isServer) {
        throw new Error('Snapshot server kosong. Data lokal dipertahankan sampai database dapat diperiksa.');
      }
      var localSnap = buildHydratedSnapshotFromLocal();
      if (!isSharedSnapshotEmpty(localSnap)) {
        appState.sharedSyncState.inFlight = false;
        await pushSharedWarehouseState(true);
        return;
      }
      appState.sharedSyncState.revision = Number(res.revision || 0);
      appState.sharedSyncState.lastSyncedAt = Date.now();
      appState.sharedSyncState.partialWarehouses = false;
      appState.sharedSyncState.hydratedWarehouseIds = appState.W.list.map(function (w) { return w.id; });
      appState.sharedSyncState.snapshot = cloneJsonSafe(localSnap);
      appState.sharedSyncState.lastSyncedSnapshot = appState.sharedSyncState.snapshot;
      saveSyncPersistence(true);
      refreshRealtimeSubscription();
      if (isInitialOrManual === 'manual') {
        showToast('Terhubung ke ' + targetCloudLabel + ' (database masih kosong)', 'info');
      }
      return;
    }

    var localBefore = res.partialWarehouses ? buildHydratedSnapshotFromLocal() : buildSharedSnapshotFromLocal();
    var remoteComparable = {
      warehousesMeta: (res.warehousesMeta || []).map(function (w) {
        return { id: w.id, nama: w.nama, legacy: Boolean(w.legacy) };
      }),
      warehouses: res.warehouses || {}
    };
    var localComparableWarehouses = res.partialWarehouses
      ? Object.fromEntries(
          Object.keys(res.warehouses || {}).map(function (k) {
            return [k, readWarehouseData(k)];
          })
        )
      : localBefore.warehouses;
    var localComparable = {
      warehousesMeta: localBefore.warehousesMeta,
      warehouses: localComparableWarehouses
    };
    var isDifferent = stableStringify(localComparable) !== stableStringify(remoteComparable);

    if (isDifferent) {
      var wasLoadedBefore = appState.sharedSyncState.revision > 0 && !isSharedSnapshotEmpty(localBefore);
      appState.sharedSyncState.lastSyncedAt = Date.now();
      applySharedStateLocally(res);
      appState.sharedSyncState.lastSyncedSnapshot = appState.sharedSyncState.snapshot;
      triggerRenderOrDefer();
      refreshRealtimeSubscription();
      if (wasLoadedBefore && isInitialOrManual !== true) {
        showToast('Data terbaru disinkronkan dari ' + targetCloudLabel, 'info');
      } else if (isInitialOrManual === 'manual') {
        showToast('Data terbaru berhasil dimuat dari ' + targetCloudLabel, 'ok');
      }
    } else {
      if (res.partialWarehouses) {
        appState.sharedSyncState.partialWarehouses = true;
        appState.sharedSyncState.hydratedWarehouseIds = Array.isArray(res.hydratedWarehouseIds)
          ? res.hydratedWarehouseIds
          : Object.keys(res.warehouses || {});
      } else {
        appState.sharedSyncState.partialWarehouses = false;
        appState.sharedSyncState.hydratedWarehouseIds = (res.warehousesMeta || []).map(function (w: any) { return w.id; });
      }
      appState.sharedSyncState.revision = Number(res.revision ?? appState.sharedSyncState.revision ?? 0);
      appState.sharedSyncState.lastSyncedAt = Date.now();
      appState.sharedSyncState.snapshot = cloneJsonSafe(buildHydratedSnapshotFromLocal());
      appState.sharedSyncState.lastSyncedSnapshot = appState.sharedSyncState.snapshot;
      saveSyncPersistence(true);
      refreshRealtimeSubscription();
      if (isInitialOrManual === 'manual') {
        showToast('Data sudah sinkron dengan ' + targetCloudLabel, 'ok');
      }
    }
  } catch (err) {
    appState.sharedSyncState.lastError = (err && err.message) || '';
    if (err && err.status === 401) {
      void syncAppAuthStatus(true);
    } else if (isInitialOrManual === 'manual') {
      showToast((err && err.message) || 'Koneksi sinkronisasi tidak stabil, data lokal tetap aman', 'warn');
    }
  } finally {
    appState.sharedSyncState.inFlight = false;
    resumeTransactions();
    updateSyncStatusUI();
    drainRealtimeUpdate();
    if (appState.sharedSyncState.dirty && !appState.sharedSyncState.retryTimer) {
      scheduleSharedSyncPush();
    }
  }
}

export async function hydrateWarehouseIfNeeded(wid?: string): Promise<boolean> {
  var targetId = wid || (appState.W && appState.W.cur) || 'gp1';
  if (!appState.sharedSyncState.partialWarehouses || isWarehouseHydrated(targetId)) {
    return true;
  }
  if (!appState.appAuthStatusCache.authenticated || appState.sharedSyncState.storageMode === 'firestore') {
    return true;
  }
  var cloud = await waitForCloudBridge(2000);
  if (!cloud || !cloud.warehouse || !cloud.warehouse.getState) return false;
  try {
    const state = appState.sharedSyncState;
    const base=state.lastSyncedSnapshot;
    const auth=appState.authTransitionSeq, pin=appState.pinTransitionSeq;
    // Allow read-only hydration of an unloaded warehouse even when another warehouse is paused in conflict review.
    const readonlyPausedSwitch = Boolean(
      conflictPaused &&
      !state.inFlight &&
      !state.dirty &&
      !state.pushTimer &&
      base?.warehouses &&
      !Object.prototype.hasOwnProperty.call(base.warehouses, targetId)
    );
    const busy=()=>state.inFlight || state.dirty || state.pushTimer ||
      (!readonlyPausedSwitch && state.pending) ||
      base!==state.lastSyncedSnapshot || auth!==appState.authTransitionSeq || pin!==appState.pinTransitionSeq;
    if (busy()) return false;
    const res = await cloud.warehouse.getState(null, appState.appAuthToken || null, { warehouseId: targetId });
    if (busy() || Number(res?.revision)<state.revision) return false;
    if (res && Array.isArray(res.warehousesMeta) && res.warehouses?.[targetId]) {
      const currentRevision = Number(state.revision || 0);
      if (readonlyPausedSwitch) {
        const incomingWh = Object.assign(defaultWhData(), res.warehouses[targetId] || {});
        writeWarehouseData(targetId, incomingWh, true);
        const nextHydrated = Array.from(new Set([...(state.hydratedWarehouseIds || []), targetId]));
        state.hydratedWarehouseIds = nextHydrated;
        state.partialWarehouses = res.warehousesMeta.some((m: any) => !nextHydrated.includes(m.id));
        if (state.lastSyncedSnapshot?.warehouses) {
          state.lastSyncedSnapshot.warehouses[targetId] = normalizeWarehouseForSyncBase(incomingWh);
          safeSet(SYNC_BASE_KEY, state.lastSyncedSnapshot);
        }
        if (state.snapshot?.warehouses) {
          state.snapshot.warehouses[targetId] = normalizeWarehouseForSyncBase(incomingWh);
        }
        triggerRenderOrDefer();
        return true;
      }
      // A single warehouse response must not skip revisions for the other warehouses.
      applySharedStateLocally(res.partialWarehouses
        ? { ...res, revision: Math.min(currentRevision, Number(res.revision || 0)) }
        : res);
      state.lastSyncedSnapshot = state.snapshot;
      resumeTransactions();
      triggerRenderOrDefer();
      if (res.partialWarehouses && Number(res.revision) > currentRevision) void pullSharedWarehouseState('revision');
      return true;
    }
  } catch {
    // ignore lazy hydration error cleanly
  }
  return false;
}

export async function hydrateAllWarehousesIfNeeded(): Promise<boolean> {
  if (!appState.sharedSyncState.partialWarehouses) return true;
  if (!appState.appAuthStatusCache.authenticated || appState.sharedSyncState.storageMode === 'firestore') {
    return true;
  }
  var cloud = await waitForCloudBridge(2000);
  if (!cloud || !cloud.warehouse || !cloud.warehouse.getState) return false;
  try {
    const state = appState.sharedSyncState;
    const base = state.lastSyncedSnapshot;
    const authSeq=appState.authTransitionSeq, pinSeq=appState.pinTransitionSeq;
    const busy = () => authSeq!==appState.authTransitionSeq || pinSeq!==appState.pinTransitionSeq || state.pending || state.inFlight || state.dirty || base !== state.lastSyncedSnapshot;
    if (busy()) return false;
    var res = await cloud.warehouse.getState(null, appState.appAuthToken || null);
    if (busy() || Number(res?.revision)<state.revision) return false;
    if (res && Array.isArray(res.warehousesMeta)) {
      applySharedStateLocally(res);
      appState.sharedSyncState.lastSyncedSnapshot = appState.sharedSyncState.snapshot;
      resumeTransactions();
      triggerRenderOrDefer();
      return true;
    }
  } catch {
    // ignore lazy hydration error cleanly
  }
  return false;
}

export function scheduleSharedSyncPush() {
  appState.sharedSyncState.dirty = true;
  appState.sharedSyncState.pending = true;
  appState.sharedSyncState.pendingMutationId = createClientMutationId();
  adaptivePollDelayMs = POLL_BASE_MS;
  saveSyncPersistence(false);
  if (!appState.appAuthStatusCache.authenticated || navigator.onLine === false) return;
  if (appState.sharedSyncState.retryTimer) {
    clearTimeout(appState.sharedSyncState.retryTimer);
    appState.sharedSyncState.retryTimer = null;
  }
  // Batch mutations from one save without resetting the deadline on each change.
  if (appState.sharedSyncState.pushTimer) return;
  appState.sharedSyncState.pushTimer = setTimeout(function () {
    appState.sharedSyncState.pushTimer = null;
    void pushSharedWarehouseState();
  }, 0);
}

export function flushSharedSyncPush(useKeepalive?: boolean) {
  if (!appState.appAuthStatusCache.authenticated || !appState.sharedSyncState.pending) return;
  if (appState.sharedSyncState.pushTimer) {
    clearTimeout(appState.sharedSyncState.pushTimer);
    appState.sharedSyncState.pushTimer = null;
  }
  if (!appState.sharedSyncState.inFlight) {
    void pushSharedWarehouseState(false, useKeepalive ? { keepalive: true } : undefined);
  }
}

export function triggerManualSyncNow() {
  if (!appState.appAuthStatusCache.authenticated) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    showToast('Perangkat sedang offline. Data lokal akan dikirim otomatis saat koneksi kembali.', 'warn');
    updateSyncStatusUI();
    return;
  }
  const state = appState.sharedSyncState;
  // When paused on a PIN/permission block, open Recovery Modal directly (with 1-click PIN unlock) instead of firing another wasted 403 PUT.
  if (
    conflictPaused &&
    getEffectiveRole() !== 'super_admin' &&
    /PIN|Admin\/Super Admin|berwenang|berhak/i.test(state.lastError || '')
  ) {
    openSyncRecoveryModal();
    return;
  }
  if (!isWarehouseLiveConnected()) {
    triggerWarehouseLiveReconnect();
  }
  void flushArchiveQueueToServer();
  void pullSharedWarehouseState('manual');
}

function handleUnsyncedBeforeUnload(event: BeforeUnloadEvent): void {
  const state = appState.sharedSyncState;
  if (
    appState.appAuthStatusCache.authenticated &&
    (state.pending || state.inFlight) &&
    !conflictPaused
  ) {
    event.preventDefault();
    event.returnValue = '';
  }
}

function clearSyncPoll() {
  const state = appState.sharedSyncState;
  if (state.pollTimer !== null) clearTimeout(state.pollTimer);
  state.pollTimer = null;
}

function scheduleNextPoll(delay?: number) {
  clearSyncPoll();
  const state = appState.sharedSyncState;
  if (!syncLoopActive || pollRunning || !appState.appAuthStatusCache.authenticated ||
      navigator.onLine === false || (state.storageMode === 'firestore' && !state.pending)) return;
  // Zero background invocations while tab is hidden (unless pending offline writes must flush).
  if (document.hidden && !state.pending) return;

  const interval = document.hidden ? 90000
    : isWarehouseLiveConnected() ? 90000
    : hasRevisionChannel() ? revisionPollDelayMs : adaptivePollDelayMs;
  const jitter = document.hidden ? 15000 : 3000;
  state.pollTimer = setTimeout(async () => {
    state.pollTimer = null;
    if (!syncLoopActive || !appState.appAuthStatusCache.authenticated || navigator.onLine === false) return;
    if (document.hidden && !state.pending) return;
    pollRunning = true;
    lastPollAt = Date.now();
    try {
      if (state.inFlight || state.pushTimer || state.retryTimer) return;
      if (conflictPaused) {
        if (lastPollAt - lastAuthenticatedReadAttemptAt >= AUTHENTICATED_READ_INTERVAL_MS ||
            await checkWarehouseRevision(reviewRevision || state.revision)) {
          if (conflictPaused && syncLoopActive) await readDuringReview();
        }
      } else if (state.pending && (state.initialCloudLoaded || (state.revision > 0 && state.lastSyncedSnapshot?.warehouses))) {
        await pushSharedWarehouseState();
      } else if (state.storageMode !== 'firestore') {
        const needsAuthRead = lastPollAt - lastAuthenticatedReadAttemptAt >= AUTHENTICATED_READ_INTERVAL_MS;
        const changed = state.pending || needsAuthRead || !hasRevisionChannel()
          || await checkWarehouseRevision(Number(state.revision || 0));
        if (changed && syncLoopActive) {
          revisionPollDelayMs = REVISION_POLL_MIN_MS;
          await pullSharedWarehouseState('revision');
        } else {
          if(archiveNextTry && Date.now()>=archiveNextTry) resumeTransactions();
          revisionPollDelayMs = Math.min(REVISION_POLL_MAX_MS, revisionPollDelayMs + REVISION_POLL_STEP_MS);
        }
      }
    } finally {
      pollRunning = false;
      scheduleNextPoll();
    }
  }, delay ?? interval + Math.round(Math.random() * jitter));
}

export function refreshSharedSyncSchedule(event: 'visibility' | 'online' | 'offline') {
  if (!syncLoopActive || !appState.appAuthStatusCache.authenticated) return;
  if (event !== 'visibility') updateSyncStatusUI();
  if (event === 'offline') {
    clearSyncPoll();
    const state = appState.sharedSyncState;
    if (state.retryTimer) clearTimeout(state.retryTimer);
    state.retryTimer = null;
    return;
  }
  if (navigator.onLine === false) return;
  if (event === 'online') {
    archiveNextTry=0;
    resumeTransactions();
    revisionPollDelayMs = REVISION_POLL_MIN_MS;
    scheduleNextPoll(0);
  } else if (document.hidden) {
    flushSharedSyncPush();
    clearSyncPoll();
    if (appState.sharedSyncState.pending) scheduleNextPoll();
  } else {
    resumeTransactions();
    // Returning to a tab shortly after a check should not create a second request.
    drainRealtimeUpdate();
    const elapsed = Date.now() - Math.max(lastPollAt, lastAuthenticatedReadAttemptAt);
    scheduleNextPoll(elapsed >= 10000 ? 0 : Math.max(0, 10000 - elapsed));
  }
}

export function startSharedSyncLoop() {
  stopSharedSyncLoop(false);
  syncLoopActive = true;
  archiveScan='';
  archiveFailures=archiveNextTry=0;
  onWarehouseLiveRevision(revision => {
    liveRevision = Math.max(liveRevision, revision);
    drainRealtimeUpdate();
  }, updateSyncStatusUI);
  stopSharedRevSub = subscribeSharedWarehouseRevision(revision => {
    if (revision > Number(appState.sharedSyncState.revision || 0)) {
      liveRevision = Math.max(liveRevision, revision);
      drainRealtimeUpdate();
    }
  });
  revisionPollDelayMs = REVISION_POLL_MIN_MS;
  lastPollAt = 0;
  lastAuthenticatedReadAttemptAt = 0;
  adaptivePollDelayMs = POLL_BASE_MS;
  sleepWatchLastTick = Date.now();
  if (sleepWatchTimer) clearInterval(sleepWatchTimer);
  // Zero-network OS sleep/wake & browser-freeze detector: if clock jumps >15s while tab is open, immediately recover SSE & reconcile.
  sleepWatchTimer = setInterval(() => {
    const now = Date.now();
    const gap = now - sleepWatchLastTick;
    sleepWatchLastTick = now;
    if (gap > 15000 && syncLoopActive && appState.appAuthStatusCache.authenticated && !document.hidden && navigator.onLine !== false) {
      triggerWarehouseLiveReconnect();
      revisionPollDelayMs = REVISION_POLL_MIN_MS;
      if (appState.sharedSyncState.pending) {
        flushSharedSyncPush();
      } else {
        scheduleNextPoll(0);
      }
    }
  }, 5000);
  window.addEventListener('beforeunload', handleUnsyncedBeforeUnload);
  window.addEventListener('scarlett:role-unlocked', handleRoleUnlockedEvent);
  stopArchiveUiSub = subscribeArchiveSyncState(updateSyncStatusUI);
  startSyncArchiveSync();
  updateSyncStatusUI();
  scheduleNextPoll();
  if (appState.sharedSyncState.pending && appState.sharedSyncState.initialCloudLoaded) {
    void pushSharedWarehouseState();
  } else {
    void pullSharedWarehouseState(true);
  }
}

export function stopSharedSyncLoop(resetState?: boolean) {
  (document.getElementById('sync-review-dialog') as HTMLDialogElement | null)?.close();
  (document.getElementById('sync-recovery-dialog') as HTMLDialogElement | null)?.close();
  syncLoopActive = false;
  realtimePending = false;
  liveRevision = 0;
  if (sleepWatchTimer) {
    clearInterval(sleepWatchTimer);
    sleepWatchTimer = null;
  }
  window.removeEventListener('beforeunload', handleUnsyncedBeforeUnload);
  window.removeEventListener('scarlett:role-unlocked', handleRoleUnlockedEvent);
  if (stopArchiveUiSub) { stopArchiveUiSub(); stopArchiveUiSub = null; }
  stopSyncArchiveSync(Boolean(resetState));
  onWarehouseLiveRevision(null);
  if (stopSharedRevSub) { stopSharedRevSub(); stopSharedRevSub = null; }
  setRevisionChannel(null);
  if (window.__sgpCloud && window.__sgpCloud.warehouse && window.__sgpCloud.warehouse.stopRealtime) {
    window.__sgpCloud.warehouse.stopRealtime();
  }
  clearSyncPoll();
  if (appState.sharedSyncState.pushTimer) {
    clearTimeout(appState.sharedSyncState.pushTimer);
    appState.sharedSyncState.pushTimer = null;
  }
  if (appState.sharedSyncState.retryTimer) {
    clearTimeout(appState.sharedSyncState.retryTimer);
    appState.sharedSyncState.retryTimer = null;
  }
  if (resetState) {
    reviewRevision = 0;
    conflictPaused = false;
    appState.sharedSyncState.revision = 0;
    appState.sharedSyncState.lastSyncedAt = 0;
    appState.sharedSyncState.pendingMutationId = '';
    appState.sharedSyncState.snapshot = null;
    appState.sharedSyncState.lastSyncedSnapshot = null;
    appState.sharedSyncState.dirty = false;
    appState.sharedSyncState.pending = false;
    appState.sharedSyncState.pendingRender = false;
    appState.sharedSyncState.retryDelayMs = 2000;
    appState.sharedSyncState.offlineNotified = false;
    appState.sharedSyncState.initialCloudLoaded = false;
    appState.sharedSyncState.partialWarehouses = false;
    appState.sharedSyncState.hydratedWarehouseIds = [];
    appState.sharedSyncState.auditLogsMeta = undefined;
    safeDel(SYNC_META_KEY);
    safeDel(SYNC_BASE_KEY);
    updateSyncStatusUI();
  }
}

export function writeWarehouseData(wid: string, data: any, skipSync?: boolean) {
  if (!skipSync) {
    var prevWh = readWarehouseData(wid);
    reconcileMutationsAndAuditLogs(wid, prevWh, data, {
      actor: getCurrentActorName()
    });
  } else {
    if (!Array.isArray(data.auditLogs)) data.auditLogs = [];
    if (!data.lokasiMeta || typeof data.lokasiMeta !== 'object') data.lokasiMeta = {};
    if (!data.supplierMeta || typeof data.supplierMeta !== 'object') data.supplierMeta = {};
  }
  var p = whPrefix(wid);
  FIELDS.forEach(function (f) {
    safeSet(p + f, data[f]);
  });
  safeSet(p + 'updatedAt', Date.now());
  appState.stokDataVersion += 1;
  window.__sgpCloud?.warehouse?.invalidateQueryCaches?.();
  if (!skipSync) {
    scheduleSharedSyncPush();
  }
}

export function deleteWarehouseStorage(wid: string, skipSync?: boolean) {
  var p = whPrefix(wid);
  FIELDS.forEach(function (f) {
    safeDel(p + f);
  });
  appState.stokDataVersion += 1;
  window.__sgpCloud?.warehouse?.invalidateQueryCaches?.();
  if (!skipSync) {
    scheduleSharedSyncPush();
  }
}

export function curData() {
  return readWarehouseData(appState.W.cur);
}

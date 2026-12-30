import { appState } from '../state/store.ts';
import { normBarcode, normLoc, normSku, uid } from '../utils/format.ts';

export const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;
export const MAX_AUDIT_LOGS = 1500;

export interface AuditLogEntry {
  id: string;
  warehouseId: string;
  module: string;
  action: string;
  entityId: string;
  entityLabel: string;
  summary: string;
  actor: string;
  role: string;
  timestamp_wib: string;
  timestamp_ms: number;
  source: 'client' | 'server';
  before: Record<string, any> | null;
  after: Record<string, any> | null;
}

export interface CatalogMetaRecord {
  created_at: string;
  created_by: string;
  updated_at: string;
  updated_by: string;
  deleted_at?: string;
  deleted_by?: string;
}

let serverClockOffsetMs = 0;

export function syncServerClockOffset(serverNowMs?: unknown): void {
  const n = Number(serverNowMs);
  if (!Number.isFinite(n) || n < 1577836800000) return;
  const nextOffset = n - Date.now();
  // Smooth small jitter (<2s) while correcting real skew immediately
  if (Math.abs(nextOffset - serverClockOffsetMs) >= 1500) {
    serverClockOffsetMs = nextOffset;
  }
}

export function getSyncedNowMs(): number {
  return Date.now() + serverClockOffsetMs;
}

function pad2(n: number): string {
  return String(Math.floor(Math.abs(n))).padStart(2, '0');
}

function toEpochMs(input?: unknown): number | null {
  if (input === undefined || input === null || input === '') return getSyncedNowMs();
  if (typeof input === 'number') {
    return Number.isFinite(input) && input > 0 ? input : null;
  }
  if (input instanceof Date) {
    const ms = input.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof input === 'object') {
    const anyObj = input as { toMillis?: () => number; seconds?: number };
    if (typeof anyObj.toMillis === 'function') {
      const ms = anyObj.toMillis();
      return Number.isFinite(ms) ? ms : null;
    }
    if (typeof anyObj.seconds === 'number' && Number.isFinite(anyObj.seconds)) {
      return anyObj.seconds * 1000;
    }
    return null;
  }
  const s = String(input).trim();
  if (!s) return null;

  const wibMatch = /^(\d{2})\/(\d{2})\/(\d{4})(?:[\s,]+(\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(s);
  if (wibMatch) {
    const d = Number(wibMatch[1]);
    const m = Number(wibMatch[2]);
    const y = Number(wibMatch[3]);
    const hh = Number(wibMatch[4] || 0);
    const mm = Number(wibMatch[5] || 0);
    const ss = Number(wibMatch[6] || 0);
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31 && hh <= 23 && mm <= 59 && ss <= 59) {
      return Date.UTC(y, m - 1, d, hh, mm, ss) - WIB_OFFSET_MS;
    }
  }

  const ymdHmMatch = /^(\d{4})-(\d{2})-(\d{2})(?:[\sT](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(s);
  if (ymdHmMatch && !/[Z+\-]\d*$/.test(s.slice(10))) {
    const y = Number(ymdHmMatch[1]);
    const m = Number(ymdHmMatch[2]);
    const d = Number(ymdHmMatch[3]);
    const hh = Number(ymdHmMatch[4] || 0);
    const mm = Number(ymdHmMatch[5] || 0);
    const ss = Number(ymdHmMatch[6] || 0);
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31 && hh <= 23 && mm <= 59 && ss <= 59) {
      return Date.UTC(y, m - 1, d, hh, mm, ss) - WIB_OFFSET_MS;
    }
  }

  const parsed = Date.parse(s);
  return Number.isFinite(parsed) ? parsed : null;
}

export function formatWibDateTime(input?: unknown): string {
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (/^\d{2}\/\d{2}\/\d{4}\s\d{2}:\d{2}:\d{2}$/.test(trimmed)) {
      return trimmed;
    }
  }
  const ms = toEpochMs(input);
  if (ms === null) return '';
  const wib = new Date(ms + WIB_OFFSET_MS);
  const dd = pad2(wib.getUTCDate());
  const mm = pad2(wib.getUTCMonth() + 1);
  const yyyy = wib.getUTCFullYear();
  const hh = pad2(wib.getUTCHours());
  const min = pad2(wib.getUTCMinutes());
  const ss = pad2(wib.getUTCSeconds());
  return `${dd}/${mm}/${yyyy} ${hh}:${min}:${ss}`;
}

export function formatWibDate(input?: unknown): string {
  const full = formatWibDateTime(input);
  return full ? full.slice(0, 10) : '';
}

export function formatWibTime(input?: unknown): string {
  const full = formatWibDateTime(input);
  return full ? full.slice(11, 19) : '';
}

export function todayWibISO(nowMs?: number): string {
  const ms = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : getSyncedNowMs();
  const wib = new Date(ms + WIB_OFFSET_MS);
  return `${wib.getUTCFullYear()}-${pad2(wib.getUTCMonth() + 1)}-${pad2(wib.getUTCDate())}`;
}

export function parseWibDateTimeToMs(val?: unknown): number {
  const ms = toEpochMs(val);
  return ms !== null && val !== undefined && val !== null && val !== '' ? ms : 0;
}

export function formatElapsedHMS(startInput: unknown, endInput?: unknown): string {
  const startMs = parseWibDateTimeToMs(startInput);
  if (!startMs) return '00:00:00';
  const endMs =
    endInput !== undefined && endInput !== null && endInput !== ''
      ? parseWibDateTimeToMs(endInput)
      : getSyncedNowMs();
  if (!endMs) return '00:00:00';
  const totalSec = Math.max(0, Math.floor((endMs - startMs) / 1000));
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  return `${String(hours).padStart(2, '0')}:${pad2(mins)}:${pad2(secs)}`;
}

export function formatLegacyOrWibTimestamp(val?: unknown, fallbackTgl?: string): string {
  if (typeof val === 'string') {
    const s = val.trim();
    if (/^\d{2}\/\d{2}\/\d{4}\s\d{2}:\d{2}:\d{2}$/.test(s)) return s;
    if (/^\d{4}-\d{2}-\d{2}\s\d{2}:\d{2}$/.test(s)) {
      const p = s.split(/[\s\-:]/);
      return `${p[2]}/${p[1]}/${p[0]} ${p[3]}:${p[4]}:00`;
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
      const p = s.split('-');
      return `${p[2]}/${p[1]}/${p[0]}`;
    }
    if (/^\d{2}:\d{2}$/.test(s) && fallbackTgl && /^\d{4}-\d{2}-\d{2}$/.test(fallbackTgl)) {
      const p = fallbackTgl.split('-');
      return `${p[2]}/${p[1]}/${p[0]} ${s}:00`;
    }
    if (/^\d{2}:\d{2}$/.test(s)) return s + ':00';
    if (s) {
      const formatted = formatWibDateTime(s);
      if (formatted) return formatted;
    }
  } else if (val instanceof Date || typeof val === 'number' || (val && typeof val === 'object')) {
    const formatted = formatWibDateTime(val);
    if (formatted) return formatted;
  }

  const f = String(fallbackTgl || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(f)) {
    const p = f.split('-');
    return `${p[2]}/${p[1]}/${p[0]}`;
  }
  return f || '-';
}

export function getRecordTxTimestamp(r: any): string {
  if (!r || typeof r !== 'object') return '-';
  const primary = r.tx_at || r.created_at || r.createdAtStr || '';
  if (primary) return formatLegacyOrWibTimestamp(primary, r.tgl || r.tglMasuk || '');
  return formatLegacyOrWibTimestamp('', r.tgl || r.tglMasuk || '');
}

export function getRecordUpdatedTimestamp(r: any): string {
  if (!r || typeof r !== 'object') return '-';
  const upd = r.updated_at || r.ancanthoAt || r.resolvedAt || r.closedAt || '';
  if (!upd) return r.created_at ? formatLegacyOrWibTimestamp(r.created_at, r.tgl || '') : '-';
  return formatLegacyOrWibTimestamp(upd, r.tgl || r.tglMasuk || '');
}

export function getRecordCreator(r: any): string {
  if (!r || typeof r !== 'object') return '-';
  return String(r.created_by || r.by || r.createdBy || '').trim() || '-';
}

export function getRecordUpdater(r: any): string {
  if (!r || typeof r !== 'object') return '-';
  return String(r.updated_by || r.ancanthoBy || r.countedBy || r.created_by || r.by || '').trim() || '-';
}

export function getCurrentActorName(preferredName?: unknown): string {
  const pref = String(preferredName ?? '').trim();
  if (pref) return pref.slice(0, 120);
  try {
    const cloudUser = typeof window !== 'undefined' && window.__sgpCloud?.getUser?.();
    if (cloudUser) {
      const name = String(cloudUser.displayName || cloudUser.email || '').trim();
      if (name) return name.slice(0, 120);
    }
  } catch {
    // ignore
  }
  const authEmail = String(appState.appAuthEmail || '').trim();
  if (authEmail) return authEmail.slice(0, 120);
  const wUser = String(appState.W?.user || '').trim();
  if (wUser) return wUser.slice(0, 120);
  return 'System';
}

export function getCurrentActorRole(): string {
  const override = String(appState.rolePreviewOverride || '').trim().toLowerCase();
  if (override === 'super_admin' || override === 'admin' || override === 'stockkeeper') return override;
  const pinRole = String(appState.pinSessionRole || '').trim().toLowerCase();
  const authRole = String(appState.appAuthSessionRole || '').trim().toLowerCase();
  if (pinRole === 'super_admin' || authRole === 'super_admin') return 'super_admin';
  if (pinRole === 'admin' || authRole === 'admin') return 'admin';
  return 'stockkeeper';
}

export function isRecordDeleted(r: any): boolean {
  return Boolean(r && typeof r === 'object' && typeof r.deleted_at === 'string' && r.deleted_at.trim() !== '');
}

export function filterActiveRecords<T = any>(list: T[] | unknown): T[] {
  if (!Array.isArray(list)) return [];
  return list.filter((item) => !isRecordDeleted(item));
}

export function stampCreateMetadata<T extends Record<string, any>>(
  obj: T,
  opts?: { actor?: unknown; nowMs?: number; timestamp?: string }
): T & Record<string, any> {
  const target = obj as Record<string, any>;
  const nowStr = (opts?.timestamp && formatWibDateTime(opts.timestamp)) || formatWibDateTime(opts?.nowMs ?? Date.now());
  const actor = getCurrentActorName(opts?.actor ?? target.created_by ?? target.by);
  const existingCreatedAt = String(target.created_at || '').trim();
  const existingCreatedBy = String(target.created_by || '').trim();
  const existingTxAt = String(target.tx_at || '').trim();

  target.tx_at = existingTxAt || existingCreatedAt || nowStr;
  target.created_at = existingCreatedAt || nowStr;
  target.created_by = existingCreatedBy || actor;
  target.updated_at = String(target.updated_at || '').trim() || target.created_at;
  target.updated_by = String(target.updated_by || '').trim() || target.created_by;
  return target as T & Record<string, any>;
}

export function stampUpdateMetadata<T extends Record<string, any>>(
  obj: T,
  prev?: any,
  opts?: { actor?: unknown; nowMs?: number; timestamp?: string }
): T & Record<string, any> {
  const target = obj as Record<string, any>;
  const nowStr = (opts?.timestamp && formatWibDateTime(opts.timestamp)) || formatWibDateTime(opts?.nowMs ?? Date.now());
  const actor = getCurrentActorName(opts?.actor);
  const baseCreatedAt = String((prev && prev.created_at) || target.created_at || '').trim();
  const baseCreatedBy = String((prev && prev.created_by) || target.created_by || (prev && prev.by) || '').trim();
  const baseTxAt = String((prev && prev.tx_at) || target.tx_at || '').trim();

  target.tx_at = baseTxAt || baseCreatedAt || nowStr;
  target.created_at = baseCreatedAt || nowStr;
  target.created_by = baseCreatedBy || actor;
  target.updated_at = nowStr;
  target.updated_by = actor;
  if (prev && prev.deleted_at && target.deleted_at === undefined) {
    target.deleted_at = prev.deleted_at;
    target.deleted_by = prev.deleted_by || '';
  }
  return target as T & Record<string, any>;
}

export function stampSoftDeleteMetadata<T extends Record<string, any>>(
  obj: T,
  opts?: { actor?: unknown; nowMs?: number; timestamp?: string }
): T & Record<string, any> {
  const target = obj as Record<string, any>;
  const nowStr = (opts?.timestamp && formatWibDateTime(opts.timestamp)) || formatWibDateTime(opts?.nowMs ?? Date.now());
  const actor = getCurrentActorName(opts?.actor);
  if (!target.created_at) {
    target.created_at = target.tx_at || nowStr;
  }
  if (!target.tx_at) {
    target.tx_at = target.created_at;
  }
  if (!target.created_by) {
    target.created_by = String(target.by || actor);
  }
  target.deleted_at = nowStr;
  target.deleted_by = actor;
  target.updated_at = nowStr;
  target.updated_by = actor;
  return target as T & Record<string, any>;
}

export function clearSoftDeleteMetadata<T extends Record<string, any>>(
  obj: T,
  opts?: { actor?: unknown; nowMs?: number; timestamp?: string }
): T & Record<string, any> {
  const target = obj as Record<string, any>;
  const nowStr = (opts?.timestamp && formatWibDateTime(opts.timestamp)) || formatWibDateTime(opts?.nowMs ?? Date.now());
  const actor = getCurrentActorName(opts?.actor);
  target.deleted_at = '';
  target.deleted_by = '';
  target.updated_at = nowStr;
  target.updated_by = actor;
  return target as T & Record<string, any>;
}

function compactSnapshotValue(val: any): any {
  if (val === undefined) return null;
  if (val === null || typeof val === 'number' || typeof val === 'boolean') return val;
  if (typeof val === 'string') return val.length > 260 ? val.slice(0, 260) + '…' : val;
  if (Array.isArray(val)) {
    if (val.length > 25) {
      return { _count: val.length, _preview: val.slice(0, 10).map(compactSnapshotValue) };
    }
    return val.map(compactSnapshotValue);
  }
  if (typeof val === 'object') {
    const out: Record<string, any> = {};
    const keys = Object.keys(val);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (k === 'items' && Array.isArray(val[k])) {
        out[k] = val[k].length > 25 ? `[${val[k].length} items]` : val[k].slice(0, 25).map(compactSnapshotValue);
      } else {
        out[k] = compactSnapshotValue(val[k]);
      }
    }
    return out;
  }
  return String(val);
}

export function createAuditLogEntry(params: {
  warehouseId?: string;
  module: string;
  action: string;
  entityId?: string;
  entityLabel?: string;
  summary: string;
  actor?: string;
  role?: string;
  nowMs?: number;
  source?: 'client' | 'server';
  before?: any;
  after?: any;
}): AuditLogEntry {
  const nowMs = typeof params.nowMs === 'number' && Number.isFinite(params.nowMs) ? params.nowMs : Date.now();
  return {
    id: 'aud_' + nowMs.toString(36) + '_' + Math.random().toString(36).slice(2, 7),
    warehouseId: String(params.warehouseId || appState.W?.cur || 'gp1'),
    module: String(params.module || 'SYSTEM').toUpperCase(),
    action: String(params.action || 'UPDATE').toUpperCase(),
    entityId: String(params.entityId || '').slice(0, 128),
    entityLabel: String(params.entityLabel || '').slice(0, 200),
    summary: String(params.summary || '').slice(0, 500),
    actor: getCurrentActorName(params.actor),
    role: String(params.role || getCurrentActorRole()).slice(0, 40),
    timestamp_wib: formatWibDateTime(nowMs),
    timestamp_ms: nowMs,
    source: params.source === 'server' ? 'server' : 'client',
    before: params.before !== undefined && params.before !== null ? compactSnapshotValue(params.before) : null,
    after: params.after !== undefined && params.after !== null ? compactSnapshotValue(params.after) : null,
  };
}

export function trimAuditLogs(logs: AuditLogEntry[]): AuditLogEntry[] {
  if (!Array.isArray(logs)) return [];
  const seen = new Set<string>();
  const unique: AuditLogEntry[] = [];
  for (let i = 0; i < logs.length; i++) {
    const entry = logs[i];
    if (!entry || !entry.id || seen.has(entry.id)) continue;
    seen.add(entry.id);
    unique.push(entry);
  }
  unique.sort((a, b) => Number(b.timestamp_ms || 0) - Number(a.timestamp_ms || 0));
  return unique.slice(0, MAX_AUDIT_LOGS);
}

export function recordAuditEvent(
  whData: any,
  params: Parameters<typeof createAuditLogEntry>[0]
): AuditLogEntry {
  if (!whData || typeof whData !== 'object') {
    return createAuditLogEntry(params);
  }
  if (!Array.isArray(whData.auditLogs)) whData.auditLogs = [];
  const entry = createAuditLogEntry({
    warehouseId: params.warehouseId || appState.W?.cur,
    ...params,
  });
  whData.auditLogs.unshift(entry);
  if (whData.auditLogs.length > MAX_AUDIT_LOGS) {
    whData.auditLogs = whData.auditLogs.slice(0, MAX_AUDIT_LOGS);
  }
  return entry;
}

const TIMESTAMP_NOISE_KEYS = new Set([
  'updated_at',
  'updated_by',
  'created_at',
  'created_by',
  'tx_at',
  'deleted_at',
  'deleted_by',
]);

function stripMetaForEquality(item: any): string {
  if (!item || typeof item !== 'object') return JSON.stringify(item);
  const clean: Record<string, any> = {};
  Object.keys(item)
    .sort()
    .forEach((k) => {
      if (!TIMESTAMP_NOISE_KEYS.has(k)) {
        clean[k] = item[k];
      }
    });
  return JSON.stringify(clean);
}

function defaultEntityKey(moduleName: string, item: any): string {
  if (!item) return '';
  if (typeof item === 'string') return item.trim().toUpperCase();
  if (item.id) return String(item.id);
  if (moduleName === 'MASTER_BARANG') {
    return normSku(item.sku) + '|' + normBarcode(item.barcode);
  }
  if (moduleName === 'STOK_AWAL' || moduleName === 'ALL_STOCK') {
    return normLoc(item.lok) + '|' + normSku(item.sku) + '|' + normBarcode(item.barcode);
  }
  return JSON.stringify(item);
}

function summarizeRecordLabel(item: any): string {
  if (!item || typeof item !== 'object') return String(item || '');
  const parts: string[] = [];
  if (item.nama) parts.push(String(item.nama));
  if (item.sku) parts.push('SKU ' + item.sku);
  if (item.po_delivery_number || item.noDoc) parts.push('SJ ' + (item.po_delivery_number || item.noDoc));
  if (item.lok) parts.push(String(item.lok));
  if (item.dari && item.ke) parts.push(`${item.dari} → ${item.ke}`);
  if (item.tgl && !parts.length) parts.push(String(item.tgl));
  return parts.join(' · ') || String(item.id || '-');
}

export function reconcileMutationsAndAuditLogs(
  wid: string,
  prevWh: any,
  nextWh: any,
  opts?: { nowMs?: number; actor?: string }
): void {
  if (!nextWh || typeof nextWh !== 'object') return;
  const nowMs = typeof opts?.nowMs === 'number' ? opts.nowMs : Date.now();
  const nowStr = formatWibDateTime(nowMs);
  const actor = getCurrentActorName(opts?.actor);
  const prev = prevWh && typeof prevWh === 'object' ? prevWh : {};

  if (!Array.isArray(nextWh.auditLogs)) nextWh.auditLogs = Array.isArray(prev.auditLogs) ? prev.auditLogs.slice() : [];
  if (!nextWh.lokasiMeta || typeof nextWh.lokasiMeta !== 'object') {
    nextWh.lokasiMeta = prev.lokasiMeta && typeof prev.lokasiMeta === 'object' ? { ...prev.lokasiMeta } : {};
  }
  if (!nextWh.supplierMeta || typeof nextWh.supplierMeta !== 'object') {
    nextWh.supplierMeta = prev.supplierMeta && typeof prev.supplierMeta === 'object' ? { ...prev.supplierMeta } : {};
  }

  const prevAuditIds = new Set<string>(
    (Array.isArray(prev.auditLogs) ? prev.auditLogs : []).map((a: any) => String(a && a.id)).filter(Boolean)
  );
  const addedExplicitLogs = nextWh.auditLogs.filter((a: any) => a && a.id && !prevAuditIds.has(String(a.id)));
  const alreadyLoggedEntityKeys = new Set<string>(
    addedExplicitLogs.map((a: any) => `${a.module}:${a.entityId}`).filter(Boolean)
  );
  const hasExplicitBatchLog = addedExplicitLogs.some((a: any) => String(a.action || '').includes('BULK') || String(a.action || '') === 'RESET_GUDANG');

  const collections: Array<{ field: string; module: string }> = [
    { field: 'masuk', module: 'BARANG_MASUK' },
    { field: 'keluar', module: 'BARANG_KELUAR' },
    { field: 'pindah', module: 'PINDAH_LOKASI' },
    { field: 'defect', module: 'DEFECT' },
    { field: 'batches', module: 'BATCH_EXPIRE' },
    { field: 'inboundRegister', module: 'SURAT_JALAN' },
    { field: 'cycleCounts', module: 'CYCLE_COUNT' },
    { field: 'master', module: 'MASTER_BARANG' },
    { field: 'opening', module: 'STOK_AWAL' },
    { field: 'allstock', module: 'ALL_STOCK' },
  ];

  collections.forEach(({ field, module }) => {
    const prevList = Array.isArray(prev[field]) ? prev[field] : [];
    const nextList = Array.isArray(nextWh[field]) ? nextWh[field] : [];
    const prevMap = new Map<string, any>();
    prevList.forEach((it: any) => {
      const k = defaultEntityKey(module, it);
      if (k) prevMap.set(k, it);
    });

    const nextMap = new Map<string, any>();
    nextList.forEach((it: any) => {
      if (!it || typeof it !== 'object') return;
      const k = defaultEntityKey(module, it);
      if (k) nextMap.set(k, it);
      const prevItem = k ? prevMap.get(k) : undefined;

      if (!prevItem) {
        stampCreateMetadata(it, {
          actor: it.created_by || it.by || it.createdBy || actor,
          nowMs,
        });
        if (!hasExplicitBatchLog && !alreadyLoggedEntityKeys.has(`${module}:${k}`) && !alreadyLoggedEntityKeys.has(`${module}:${it.id || ''}`)) {
          nextWh.auditLogs.unshift(
            createAuditLogEntry({
              warehouseId: wid,
              module,
              action: 'CREATE',
              entityId: it.id || k,
              entityLabel: summarizeRecordLabel(it),
              summary: `Menambah data ${module.toLowerCase().replace(/_/g, ' ')}: ${summarizeRecordLabel(it)}`,
              actor: it.created_by || actor,
              nowMs,
              before: null,
              after: it,
            })
          );
        }
      } else {
        const prevDel = Boolean(prevItem.deleted_at);
        const nextDel = Boolean(it.deleted_at);
        const contentChanged = stripMetaForEquality(prevItem) !== stripMetaForEquality(it);

        // CRITICAL: Never mutate/backfill untouched legacy rows in read-only or other collections
        // (e.g., master, opening, allstock, inboundRegister, defect, cycleCounts) during a write.
        // Backfilling untouched records creates phantom diffs that trigger 403 RBAC errors for Stockkeeper/Admin!
        if (!contentChanged && prevDel === nextDel) {
          return;
        }

        // Strictly enforce immutable created_at / created_by / tx_at on mutated records only
        if (prevItem.created_at) it.created_at = prevItem.created_at;
        else if (!it.created_at) it.created_at = prevItem.tx_at || nowStr;
        if (prevItem.created_by) it.created_by = prevItem.created_by;
        else if (!it.created_by) it.created_by = prevItem.by || actor;
        if (prevItem.tx_at) it.tx_at = prevItem.tx_at;
        else if (!it.tx_at) it.tx_at = it.created_at;

        if (!prevDel && nextDel) {
          if (!it.deleted_by) it.deleted_by = actor;
          it.updated_at = it.updated_at || it.deleted_at || nowStr;
          it.updated_by = it.updated_by || it.deleted_by || actor;
          if (!hasExplicitBatchLog && !alreadyLoggedEntityKeys.has(`${module}:${k}`) && !alreadyLoggedEntityKeys.has(`${module}:${it.id || ''}`)) {
            nextWh.auditLogs.unshift(
              createAuditLogEntry({
                warehouseId: wid,
                module,
                action: 'SOFT_DELETE',
                entityId: it.id || k,
                entityLabel: summarizeRecordLabel(it),
                summary: `Menghapus (soft delete) ${summarizeRecordLabel(it)}`,
                actor: it.deleted_by || actor,
                nowMs,
                before: prevItem,
                after: it,
              })
            );
          }
        } else if (prevDel && !nextDel) {
          it.updated_at = nowStr;
          it.updated_by = actor;
          if (!hasExplicitBatchLog && !alreadyLoggedEntityKeys.has(`${module}:${k}`) && !alreadyLoggedEntityKeys.has(`${module}:${it.id || ''}`)) {
            nextWh.auditLogs.unshift(
              createAuditLogEntry({
                warehouseId: wid,
                module,
                action: 'RESTORE',
                entityId: it.id || k,
                entityLabel: summarizeRecordLabel(it),
                summary: `Memulihkan data ${summarizeRecordLabel(it)}`,
                actor,
                nowMs,
                before: prevItem,
                after: it,
              })
            );
          }
        } else if (contentChanged) {
          // Stamp update unless UI already stamped in this write cycle
          if (!it.updated_at || it.updated_at === prevItem.updated_at) {
            it.updated_at = nowStr;
          }
          it.updated_by = it.updated_by && it.updated_at !== prevItem.updated_at ? it.updated_by : actor;
          if (!hasExplicitBatchLog && !alreadyLoggedEntityKeys.has(`${module}:${k}`) && !alreadyLoggedEntityKeys.has(`${module}:${it.id || ''}`)) {
            nextWh.auditLogs.unshift(
              createAuditLogEntry({
                warehouseId: wid,
                module,
                action: 'UPDATE',
                entityId: it.id || k,
                entityLabel: summarizeRecordLabel(it),
                summary: `Mengubah data ${summarizeRecordLabel(it)}`,
                actor: it.updated_by || actor,
                nowMs,
                before: prevItem,
                after: it,
              })
            );
          }
        }
      }
    });

    // Catch hard deletions if any legacy code path removed an item without soft-deleting
    prevMap.forEach((prevItem, k) => {
      if (!nextMap.has(k) && !hasExplicitBatchLog && !alreadyLoggedEntityKeys.has(`${module}:${k}`) && !alreadyLoggedEntityKeys.has(`${module}:${prevItem.id || ''}`)) {
        nextWh.auditLogs.unshift(
          createAuditLogEntry({
            warehouseId: wid,
            module,
            action: 'DELETE',
            entityId: prevItem.id || k,
            entityLabel: summarizeRecordLabel(prevItem),
            summary: `Menghapus data ${summarizeRecordLabel(prevItem)}`,
            actor,
            nowMs,
            before: prevItem,
            after: null,
          })
        );
      }
    });
  });

  // Maintain lokasiMeta ONLY for newly added or removed locations (never backfill untouched legacy locations!)
  const prevLokSet = new Set<string>((Array.isArray(prev.lokasi) ? prev.lokasi : []).map((l: any) => normLoc(l)).filter(Boolean));
  const nextLokSet = new Set<string>((Array.isArray(nextWh.lokasi) ? nextWh.lokasi : []).map((l: any) => normLoc(l)).filter(Boolean));
  nextLokSet.forEach((locKey) => {
    if (prevLokSet.has(locKey)) return;
    const curMeta = nextWh.lokasiMeta[locKey];
    if (!curMeta) {
      nextWh.lokasiMeta[locKey] = {
        created_at: nowStr,
        created_by: actor,
        updated_at: nowStr,
        updated_by: actor,
      };
    } else if (curMeta.deleted_at) {
      curMeta.deleted_at = '';
      curMeta.deleted_by = '';
      curMeta.updated_at = nowStr;
      curMeta.updated_by = actor;
    }
    if (!hasExplicitBatchLog && !alreadyLoggedEntityKeys.has(`MASTER_LOKASI:${locKey}`)) {
      nextWh.auditLogs.unshift(
        createAuditLogEntry({
          warehouseId: wid,
          module: 'MASTER_LOKASI',
          action: 'CREATE',
          entityId: locKey,
          entityLabel: locKey,
          summary: `Menambah lokasi rak ${locKey}`,
          actor,
          nowMs,
          before: null,
          after: { lokasi: locKey, ...nextWh.lokasiMeta[locKey] },
        })
      );
    }
  });
  prevLokSet.forEach((locKey) => {
    if (!nextLokSet.has(locKey)) {
      const meta = nextWh.lokasiMeta[locKey] || {
        created_at: nowStr,
        created_by: actor,
      };
      nextWh.lokasiMeta[locKey] = {
        ...meta,
        updated_at: nowStr,
        updated_by: actor,
        deleted_at: nowStr,
        deleted_by: actor,
      };
      if (!hasExplicitBatchLog && !alreadyLoggedEntityKeys.has(`MASTER_LOKASI:${locKey}`)) {
        nextWh.auditLogs.unshift(
          createAuditLogEntry({
            warehouseId: wid,
            module: 'MASTER_LOKASI',
            action: 'SOFT_DELETE',
            entityId: locKey,
            entityLabel: locKey,
            summary: `Menghapus lokasi rak ${locKey}`,
            actor,
            nowMs,
            before: { lokasi: locKey, ...meta },
            after: { lokasi: locKey, ...nextWh.lokasiMeta[locKey] },
          })
        );
      }
    }
  });

  // Maintain supplierMeta ONLY for newly added or removed suppliers (never backfill untouched legacy suppliers!)
  const normSup = (s: any) => String(s || '').trim().toUpperCase().replace(/\s+/g, ' ');
  const prevSupSet = new Set<string>((Array.isArray(prev.suppliers) ? prev.suppliers : []).map(normSup).filter(Boolean));
  const nextSupSet = new Set<string>((Array.isArray(nextWh.suppliers) ? nextWh.suppliers : []).map(normSup).filter(Boolean));
  nextSupSet.forEach((supKey) => {
    if (prevSupSet.has(supKey)) return;
    const curMeta = nextWh.supplierMeta[supKey];
    if (!curMeta) {
      nextWh.supplierMeta[supKey] = {
        created_at: nowStr,
        created_by: actor,
        updated_at: nowStr,
        updated_by: actor,
      };
    } else if (curMeta.deleted_at) {
      curMeta.deleted_at = '';
      curMeta.deleted_by = '';
      curMeta.updated_at = nowStr;
      curMeta.updated_by = actor;
    }
    if (!hasExplicitBatchLog && !alreadyLoggedEntityKeys.has(`SUPPLIER:${supKey}`)) {
      nextWh.auditLogs.unshift(
        createAuditLogEntry({
          warehouseId: wid,
          module: 'SUPPLIER',
          action: 'CREATE',
          entityId: supKey,
          entityLabel: supKey,
          summary: `Menambah supplier ${supKey}`,
          actor,
          nowMs,
          before: null,
          after: { supplier: supKey, ...nextWh.supplierMeta[supKey] },
        })
      );
    }
  });
  prevSupSet.forEach((supKey) => {
    if (!nextSupSet.has(supKey)) {
      const meta = nextWh.supplierMeta[supKey] || {
        created_at: nowStr,
        created_by: actor,
      };
      nextWh.supplierMeta[supKey] = {
        ...meta,
        updated_at: nowStr,
        updated_by: actor,
        deleted_at: nowStr,
        deleted_by: actor,
      };
      if (!hasExplicitBatchLog && !alreadyLoggedEntityKeys.has(`SUPPLIER:${supKey}`)) {
        nextWh.auditLogs.unshift(
          createAuditLogEntry({
            warehouseId: wid,
            module: 'SUPPLIER',
            action: 'SOFT_DELETE',
            entityId: supKey,
            entityLabel: supKey,
            summary: `Menghapus supplier ${supKey}`,
            actor,
            nowMs,
            before: { supplier: supKey, ...meta },
            after: { supplier: supKey, ...nextWh.supplierMeta[supKey] },
          })
        );
      }
    }
  });

  // Track scalar setting changes if prev was already populated
  const prevHasAnyData = Object.keys(prev).length > 0 && (prev.cutoff !== undefined || prev.min !== undefined);
  if (prevHasAnyData) {
    const scalarDiffs: Array<{ field: string; beforeVal: any; afterVal: any }> = [];
    ['cutoff', 'min', 'mode', 'cover', 'expMonths'].forEach((sf) => {
      if (prev[sf] !== undefined && nextWh[sf] !== prev[sf]) {
        scalarDiffs.push({ field: sf, beforeVal: prev[sf], afterVal: nextWh[sf] });
      }
    });
    if (scalarDiffs.length > 0 && !alreadyLoggedEntityKeys.has('PENGATURAN:settings') && !hasExplicitBatchLog) {
      nextWh.auditLogs.unshift(
        createAuditLogEntry({
          warehouseId: wid,
          module: 'PENGATURAN',
          action: 'UPDATE_SETTINGS',
          entityId: 'settings',
          entityLabel: 'Parameter Gudang',
          summary: 'Mengubah parameter gudang: ' + scalarDiffs.map((d) => `${d.field} (${d.beforeVal} → ${d.afterVal})`).join(', '),
          actor,
          nowMs,
          before: Object.fromEntries(scalarDiffs.map((d) => [d.field, d.beforeVal])),
          after: Object.fromEntries(scalarDiffs.map((d) => [d.field, d.afterVal])),
        })
      );
    }
  }

  nextWh.auditLogs = trimAuditLogs(nextWh.auditLogs);
}

export function syncLiveWibClockElements(): void {
  if (typeof document === 'undefined' || document.hidden) return;
  const nowMs = getSyncedNowMs();
  const wibFull = formatWibDateTime(nowMs) + ' WIB';
  const hdrClock = document.getElementById('hdr-wib-clock');
  if (hdrClock && hdrClock.textContent !== wibFull) {
    hdrClock.textContent = wibFull;
  }
  document.querySelectorAll('[data-live-wib-clock]').forEach((el) => {
    const mode = el.getAttribute('data-live-wib-clock') || 'text';
    if (mode === 'input' && 'value' in el) {
      const inp = el as HTMLInputElement;
      if (inp.value !== wibFull) inp.value = wibFull;
    } else if (el.textContent !== wibFull) {
      el.textContent = wibFull;
    }
  });
  document.querySelectorAll('[data-live-duration-start]').forEach((el) => {
    const startAttr = el.getAttribute('data-live-duration-start');
    if (!startAttr) return;
    const endAttr = el.getAttribute('data-live-duration-end');
    const prefix = el.getAttribute('data-live-duration-prefix') || '';
    const formatted = prefix + formatElapsedHMS(startAttr, endAttr || nowMs);
    if (el.textContent !== formatted) {
      el.textContent = formatted;
    }
  });
}

let wibClockTimer: ReturnType<typeof setInterval> | null = null;
let wibVisibilityListener: (() => void) | null = null;
let wibPageHideListener: (() => void) | null = null;

export function stopLiveWibClockTicker(): void {
  if (wibClockTimer !== null) {
    clearInterval(wibClockTimer);
    wibClockTimer = null;
  }
  if (typeof document !== 'undefined' && wibVisibilityListener) {
    document.removeEventListener('visibilitychange', wibVisibilityListener);
    wibVisibilityListener = null;
  }
  if (typeof window !== 'undefined' && wibPageHideListener) {
    window.removeEventListener('pagehide', wibPageHideListener);
    wibPageHideListener = null;
  }
}

export function startLiveWibClockTicker(): void {
  syncLiveWibClockElements();
  if (typeof window === 'undefined' || wibClockTimer !== null) return;
  wibClockTimer = setInterval(syncLiveWibClockElements, 1000);
  if (typeof document !== 'undefined' && !wibVisibilityListener) {
    wibVisibilityListener = () => {
      if (!document.hidden) syncLiveWibClockElements();
    };
    document.addEventListener('visibilitychange', wibVisibilityListener);
  }
  if (!wibPageHideListener) {
    wibPageHideListener = () => {
      stopLiveWibClockTicker();
    };
    window.addEventListener('pagehide', wibPageHideListener);
  }
}

// Keep uid export referenced for callers needing uniform audit IDs if needed
export { uid };

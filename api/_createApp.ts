import {
  arrivalScopedDocKey,
  datedKey,
  label as documentLabel,
  multiArrivalDocKeysFrom,
  receiptKeyFor,
} from '../src/app/core/documentDates.js';
import { applyBulkKlopSubmission } from '../src/app/core/bulkKlop.js';
import {
  executeForceCompleteSuratJalan,
  inspectSuratJalanForForceComplete,
} from '../src/app/core/forceCompleteSuratJalan.js';
import {
  executeCompleteSuratJalan,
  executeLinkReceiptToLine,
  executeReceiptReviewStatus,
  inspectSuratJalanForCompletion,
  type VarianceReasonCategory,
} from '../src/app/core/suratJalanCompletion.js';
import { executeCreateArrivalFromReceipts } from '../src/app/core/suratJalanCreateFromReceipts.js';
import {
  executeAddLineToSuratJalan,
  executeDeleteSuratJalanLine,
  executeDeleteVehicleArrival,
  executeEditSuratJalanLineQty,
  executeSaveGp1Packing,
  executeSaveVehicleArrival,
} from '../src/app/core/suratJalanLineMutations.js';
import {recordDevice,deviceReport} from './_deviceHealth.js';
import { streamRevisions } from './_revisionStream.js';
import crypto from 'node:crypto';
import { createWarehouseLiveToken, publishWarehouseRevision } from './_warehouseLive.js';
import { mountCombinedCycleCount } from './_combinedCycleCount.js';
import { mountOvertimeModule } from './_overtimeService.js';
import { mountWorkforceModule } from './_workforceService.js';
import { mountAnchantoModule } from './_anchantoService.js';
import { getCurrentSyncArchivesRevision, mountSyncArchivesRoutes } from './_syncArchives.js';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import {
  applyWarehouseDelta,
  areDeltasDisjointForRebase,
  computeSnapshotDelta,
  mergeSnapshotDeltas,
  stableStringify,
  trimAuditLogsInWarehouses,
  type DeltaLogEntry,
  type WarehouseSnapshotDelta,
} from './_delta.js';
import {
  getPostgresFallbackSeed,
  hasPostgresConfig,
  isPgLiveStreamEnabled,
  notifyWarehouseRevisionPg,
  pgCasWarehouseStateWithDelta,
  pgGetCombinedRevisions,
  pgGetJson,
  pgGetWarehouseDeltaRange,
  pgGetWarehouseMeta,
  pgSetJson,
  pgSetNxJson,
} from './_postgres.js';
import {
  ledgerError, removalError, getOrComputeWarehouseStockIndex,
  invalidateServerStockIndexCache,
  normBarcode,
  normLoc,
  normSku,
  queryAllStockSkuPage,
  queryAllWarehousesMatrixPage,
  queryStockActivePage,
} from './_stockEngine.js';

type AppRole = 'admin' | 'super_admin';
type AppAuthRole = 'stockkeeper' | AppRole;
export type StorageMode = 'postgres' | 'redis' | 'file' | 'ephemeral';

interface StoredPinRecord {
  adminHash: string;
  superAdminHash: string;
  updatedAt: string;
}

interface StoredAuthRecord {
  email: string;
  passwordHash: string;
  updatedAt: string;
}

interface StoredOperatorUser {
  email: string;
  name: string;
  passwordHash: string;
  createdAt: string;
  updatedAt: string;
}

interface EnvOperatorUser {
  email: string;
  password: string;
  name: string;
}

interface WarehouseMetaRecord {
  id: string;
  nama: string;
  legacy?: boolean;
}

interface SharedWarehouseState {
  revision: number;
  updatedAt: number;
  updatedBy: string;
  warehousesMeta: WarehouseMetaRecord[];
  warehouses: Record<string, Record<string, unknown>>;
}

interface PinSessionPayload {
  sub: string;
  role: AppRole;
  iat: number;
  exp: number;
}

interface AppAuthSessionPayload {
  sub: string;
  role: AppAuthRole;
  iat: number;
  exp: number;
  remember?: boolean;
  pwv?: string;
}

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const DEVICE_SESSION_TTL_MS = 180 * 24 * 60 * 60 * 1000;
const SLIDING_RENEWAL_INTERVAL_MS = 60 * 60 * 1000;
const RATE_WINDOW_MS = 5 * 60 * 1000;
const MAX_ATTEMPTS = 10;
const MAX_RATE_ENTRIES = 5000;

let cachedSessionSecret: Buffer | null = null;
const ephemSessionSecret = crypto.randomBytes(32);
const MAX_DELTA_LOG_ENTRIES = 300;
const stateMutationIdemCache = new Map<string, { revision: number; updatedAt: number; updatedBy: string }>();
let memoryPinStore: StoredPinRecord | null = null;
let memoryAuthStore: StoredAuthRecord | null = null;
let memoryOperatorUsers: StoredOperatorUser[] | null = null;
let memoryWarehouseState: SharedWarehouseState | null = null;
interface CachedAuditView {
  key: string;
  allSorted: Record<string, unknown>[];
  todayCount: number;
  deleteCount: number;
  modules: string[];
  actions: string[];
  actors: string[];
}
const auditIndexCache = new Map<string, CachedAuditView>();

function getOrBuildAuditView(
  revision: number,
  warehouseId: string,
  todayWib: string,
  wh: Record<string, unknown>
): CachedAuditView {
  const key = `${revision}:${warehouseId}:${todayWib}`;
  const hit = auditIndexCache.get(key);
  if (hit) return hit;

  const rawLogs = Array.isArray(wh.auditLogs) ? (wh.auditLogs as unknown[]).filter(isPlainObject) : [];
  const allSorted = rawLogs.slice().sort((a, b) => getAuditEntryMs(b) - getAuditEntryMs(a));
  const moduleSet = new Set<string>();
  const actionSet = new Set<string>();
  const actorSet = new Set<string>();
  let todayCount = 0;
  let deleteCount = 0;

  for (const l of allSorted) {
    const m = typeof l.module === 'string' ? l.module.trim() : '';
    const a = typeof l.action === 'string' ? l.action.trim() : '';
    const u = typeof l.actor === 'string' ? l.actor.trim() : '';
    if (m) moduleSet.add(m);
    if (a) actionSet.add(a);
    if (u) actorSet.add(u);
    if (typeof l.timestamp_wib === 'string' && l.timestamp_wib.startsWith(todayWib)) todayCount += 1;
    if (a === 'SOFT_DELETE' || a === 'DELETE') deleteCount += 1;
  }

  const built: CachedAuditView = {
    key,
    allSorted,
    todayCount,
    deleteCount,
    modules: Array.from(moduleSet).sort(),
    actions: Array.from(actionSet).sort(),
    actors: Array.from(actorSet).sort(),
  };
  if (auditIndexCache.size >= 4) {
    const oldest = auditIndexCache.keys().next().value;
    if (oldest !== undefined) auditIndexCache.delete(oldest);
  }
  auditIndexCache.set(key, built);
  return built;
}
let memoryWarehouseDeltas: DeltaLogEntry[] | null = null;
const failedAttempts = new Map<string, { count: number; resetAt: number }>();

let warehouseMutationQueue: Promise<unknown> = Promise.resolve();

function runWarehouseMutationSerialized<T>(fn: () => Promise<T>): Promise<T> {
  const next = warehouseMutationQueue.then(fn, fn);
  warehouseMutationQueue = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

const DEFAULT_WAREHOUSE_STATE: SharedWarehouseState = {
  revision: 0,
  updatedAt: 0,
  updatedBy: '',
  warehousesMeta: [],
  warehouses: {},
};

class AppHttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'AppHttpError';
    this.status = status;
  }
}

function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<void> | void
): RequestHandler {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

function getKvConfig(): { url: string; token: string } | null {
  const candidates: Array<{ url: string; token: string }> = [
    {
      url: String(process.env.KV_REST_API_URL || '').trim(),
      token: String(process.env.KV_REST_API_TOKEN || '').trim(),
    },
    {
      url: String(process.env.UPSTASH_REDIS_REST_URL || '').trim(),
      token: String(process.env.UPSTASH_REDIS_REST_TOKEN || '').trim(),
    },
  ];

  for (const [envKey, envVal] of Object.entries(process.env)) {
    if (!envVal) continue;
    if (envKey.endsWith('_REST_API_URL')) {
      const prefix = envKey.slice(0, -'_REST_API_URL'.length);
      if (prefix === 'KV' || prefix === 'UPSTASH_REDIS') continue;
      const tokenVal = String(process.env[`${prefix}_REST_API_TOKEN`] || '').trim();
      if (tokenVal) {
        candidates.push({ url: String(envVal).trim(), token: tokenVal });
      }
    } else if (envKey.endsWith('_REST_URL')) {
      const prefix = envKey.slice(0, -'_REST_URL'.length);
      if (prefix === 'UPSTASH_REDIS') continue;
      const tokenVal = String(process.env[`${prefix}_REST_TOKEN`] || '').trim();
      if (tokenVal) {
        candidates.push({ url: String(envVal).trim(), token: tokenVal });
      }
    }
  }

  for (const item of candidates) {
    if (!item.url || !item.token) continue;
    try {
      const parsed = new URL(item.url);
      if (parsed.protocol === 'https:') {
        return { url: parsed.toString().replace(/\/+$/, ''), token: item.token };
      }
    } catch {
      // Ignore malformed candidate URL
    }
  }
  return null;
}

function getStorageMode(): StorageMode {
  if (hasPostgresConfig()) return 'postgres';
  if (getKvConfig()) return 'redis';
  if (process.env.VERCEL) return 'ephemeral';
  return 'file';
}

function hasStrongSessionSecret(): boolean {
  const configured = String(process.env.PIN_SESSION_SECRET || process.env.SESSION_SECRET || '').trim();
  return configured.length >= 16 || hasPostgresConfig() || Boolean(getKvConfig());
}

function isStrictProductionMode(): boolean {
  return process.env.VERCEL_ENV === 'production' || process.env.REQUIRE_PRODUCTION_ENV === '1';
}

function getMissingProductionEnvVars(options?: {
  hasStoredAuth?: boolean;
  hasStoredPins?: boolean;
  forBootstrap?: boolean;
}): string[] {
  if (!isStrictProductionMode()) return [];
  const missing: string[] = [];
  const rawSecret = String(process.env.PIN_SESSION_SECRET || process.env.SESSION_SECRET || '').trim();
  if (rawSecret.length < 16) {
    missing.push('PIN_SESSION_SECRET');
  }
  if (!hasPostgresConfig() && !getKvConfig()) {
    missing.push('DATABASE_URL');
  }
  const forceAllEnv = Boolean(options?.forBootstrap) || process.env.REQUIRE_PRODUCTION_ENV === '1';
  if (forceAllEnv || !options?.hasStoredAuth) {
    const email = String(process.env.APP_LOGIN_EMAIL || '').trim();
    const pw = String(process.env.APP_LOGIN_PASSWORD || '');
    if (!email.includes('@') && !String(process.env.APP_USERS_JSON || '').trim()) {
      missing.push('APP_LOGIN_EMAIL');
    }
    if (pw.length < 6 && !String(process.env.APP_USERS_JSON || '').trim()) {
      missing.push('APP_LOGIN_PASSWORD');
    }
  }
  if (forceAllEnv || !options?.hasStoredPins) {
    const adminPin = String(process.env.ADMIN_BACKUP_PIN || '').trim();
    const superPin = String(process.env.SUPER_ADMIN_BACKUP_PIN || '').trim();
    if (adminPin.length < 4) missing.push('ADMIN_BACKUP_PIN');
    if (superPin.length < 4) missing.push('SUPER_ADMIN_BACKUP_PIN');
  }
  return Array.from(new Set(missing));
}

async function kvGetJson<T>(key: string): Promise<{ hit: boolean; value: T | null }> {
  const kv = getKvConfig();
  if (!kv) return { hit: false, value: null };
  try {
    const res = await fetch(`${kv.url}/get/${encodeURIComponent(key)}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${kv.token}`,
      },
      cache: 'no-store',
      signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(5000) : undefined,
    });
    if (!res.ok) return { hit: false, value: null };
    const payload = (await res.json()) as { result?: unknown };
    if (payload.result === null || payload.result === undefined) {
      return { hit: true, value: null };
    }
    if (typeof payload.result === 'string') {
      return { hit: true, value: JSON.parse(payload.result) as T };
    }
    return { hit: true, value: payload.result as T };
  } catch {
    return { hit: false, value: null };
  }
}

async function kvSetJson(key: string, value: unknown): Promise<boolean> {
  const kv = getKvConfig();
  if (!kv) return false;
  try {
    const res = await fetch(`${kv.url}/set/${encodeURIComponent(key)}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${kv.token}`,
        'Content-Type': 'text/plain; charset=utf-8',
      },
      body: JSON.stringify(value),
      signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(5000) : undefined,
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function kvSetNxJson(key: string, value: unknown): Promise<boolean> {
  const kv = getKvConfig();
  if (!kv) return false;
  try {
    const res = await fetch(kv.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${kv.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(['SET', key, JSON.stringify(value), 'NX']),
      signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(5000) : undefined,
    });
    if (!res.ok) return false;
    const payload = (await res.json().catch(() => ({}))) as { result?: unknown };
    return payload.result === 'OK';
  } catch {
    return false;
  }
}

async function getSessionSecretAsync(): Promise<Buffer> {
  const configured = String(process.env.PIN_SESSION_SECRET || process.env.SESSION_SECRET || '').trim();
  if (configured.length >= 16) {
    return crypto.createHash('sha256').update(configured, 'utf8').digest();
  }
  if (cachedSessionSecret) return cachedSessionSecret;

  // 1. Jika Neon/PostgreSQL terhubung, gunakan secret persisten bersama di Postgres
  if (hasPostgresConfig()) {
    const existingPg = await pgGetJson<{ hex?: string }>('sgp:system:session_secret');
    if (existingPg.hit && existingPg.value && typeof existingPg.value.hex === 'string' && /^[0-9a-f]{64}$/i.test(existingPg.value.hex)) {
      cachedSessionSecret = Buffer.from(existingPg.value.hex, 'hex');
      return cachedSessionSecret;
    }
    if (existingPg.hit) {
      const candidateHex = crypto.randomBytes(32).toString('hex');
      await pgSetNxJson('sgp:system:session_secret', { hex: candidateHex });
      const confirmPg = await pgGetJson<{ hex?: string }>('sgp:system:session_secret');
      if (confirmPg.hit && confirmPg.value && typeof confirmPg.value.hex === 'string' && /^[0-9a-f]{64}$/i.test(confirmPg.value.hex)) {
        cachedSessionSecret = Buffer.from(confirmPg.value.hex, 'hex');
        return cachedSessionSecret;
      }
      await pgSetJson('sgp:system:session_secret', { hex: candidateHex });
      cachedSessionSecret = Buffer.from(candidateHex, 'hex');
      return cachedSessionSecret;
    }
    const pgSeed = getPostgresFallbackSeed();
    if (pgSeed) {
      return crypto
        .createHmac('sha256', pgSeed)
        .update('scarlett-warehouse-pg-fallback-v1')
        .digest();
    }
  }

  // 2. Jika Redis/Vercel KV terhubung, gunakan secret persisten bersama di Redis agar semua lambda Vercel konsisten
  const kvCfg = getKvConfig();
  if (kvCfg) {
    let existingKv = await kvGetJson<{ hex?: string }>('sgp:system:session_secret');
    if (!existingKv.hit) {
      await new Promise((r) => setTimeout(r, 150));
      existingKv = await kvGetJson<{ hex?: string }>('sgp:system:session_secret');
    }
    if (existingKv.hit && existingKv.value && typeof existingKv.value.hex === 'string' && /^[0-9a-f]{64}$/i.test(existingKv.value.hex)) {
      cachedSessionSecret = Buffer.from(existingKv.value.hex, 'hex');
      return cachedSessionSecret;
    }
    if (existingKv.hit) {
      const candidateHex = crypto.randomBytes(32).toString('hex');
      await kvSetNxJson('sgp:system:session_secret', { hex: candidateHex });
      const confirmKv = await kvGetJson<{ hex?: string }>('sgp:system:session_secret');
      if (confirmKv.hit && confirmKv.value && typeof confirmKv.value.hex === 'string' && /^[0-9a-f]{64}$/i.test(confirmKv.value.hex)) {
        cachedSessionSecret = Buffer.from(confirmKv.value.hex, 'hex');
        return cachedSessionSecret;
      }
      await kvSetJson('sgp:system:session_secret', { hex: candidateHex });
      cachedSessionSecret = Buffer.from(candidateHex, 'hex');
      return cachedSessionSecret;
    }
    // Fallback deterministik berbasis KV token hanya jika koneksi Redis sempat gagal sementara
    return crypto
      .createHmac('sha256', kvCfg.token)
      .update('scarlett-warehouse-kv-fallback-v1')
      .digest();
  }

  // 2. Fallback file persisten lokal (.data / /tmp)
  const diskSecret = readJsonFromPaths<{ hex?: string }>('session-secret.json', 'sgp-session-secret.json');
  if (diskSecret && typeof diskSecret.hex === 'string' && /^[0-9a-f]{64}$/i.test(diskSecret.hex)) {
    cachedSessionSecret = Buffer.from(diskSecret.hex, 'hex');
    return cachedSessionSecret;
  }

  // 3. Jika di environment tanpa Redis dan tanpa file persisten, turunkan dari secret env server bila tersedia
  const envSeedParts = [
    String(process.env.APP_LOGIN_PASSWORD || '').trim(),
    String(process.env.APP_USERS_JSON || '').trim(),
    String(process.env.SUPER_ADMIN_BACKUP_PIN || '').trim(),
    String(process.env.ADMIN_BACKUP_PIN || '').trim(),
  ].filter(Boolean);
  if (envSeedParts.length > 0 && process.env.VERCEL) {
    cachedSessionSecret = crypto
      .createHmac('sha256', envSeedParts.join('|'))
      .update('scarlett-warehouse-session-v1')
      .digest();
    return cachedSessionSecret;
  }

  const generatedHex = crypto.randomBytes(32).toString('hex');
  writeJsonToPaths('session-secret.json', 'sgp-session-secret.json', { hex: generatedHex });
  cachedSessionSecret = Buffer.from(generatedHex, 'hex');
  return cachedSessionSecret || ephemSessionSecret;
}

function resolveDataPaths(primaryFilename: string, tmpFilename: string): [string, string] {
  const baseDir = path.resolve(process.cwd(), '.data');
  const primary = path.resolve(baseDir, primaryFilename);
  if (!primary.startsWith(baseDir + path.sep)) {
    throw new Error('Invalid storage path');
  }
  const tmpBase = path.resolve('/tmp');
  const tmpPath = path.resolve(tmpBase, tmpFilename);
  if (!tmpPath.startsWith(tmpBase + path.sep)) {
    throw new Error('Invalid temporary storage path');
  }
  return [primary, tmpPath];
}

function readJsonFromPaths<T>(primaryFilename: string, tmpFilename: string): T | null {
  const paths = resolveDataPaths(primaryFilename, tmpFilename);
  for (const filePath of paths) {
    try {
      if (!fs.existsSync(filePath)) continue;
      const raw = fs.readFileSync(filePath, 'utf8');
      return JSON.parse(raw) as T;
    } catch {
      // Ignore unreadable or non-persistent path
    }
  }
  return null;
}

function writeJsonToPaths(primaryFilename: string, tmpFilename: string, value: unknown): void {
  const [primaryPath, tmpPath] = resolveDataPaths(primaryFilename, tmpFilename);
  const serialized = JSON.stringify(value);
  try {
    fs.mkdirSync(path.dirname(primaryPath), { recursive: true });
    fs.writeFileSync(primaryPath, serialized, { mode: 0o600 });
    return;
  } catch {
    // Fallback to /tmp on read-only serverless filesystems
  }
  try {
    fs.writeFileSync(tmpPath, serialized, { mode: 0o600 });
  } catch {
    // Keep in-memory copy if filesystem is locked
  }
}

function getEnvPins(): { adminPin: string; superAdminPin: string } | null {
  const adminPin = String(process.env.ADMIN_BACKUP_PIN || '').trim();
  const superAdminPin = String(process.env.SUPER_ADMIN_BACKUP_PIN || '').trim();
  if (adminPin.length >= 4 && superAdminPin.length >= 4 && adminPin !== superAdminPin) {
    return { adminPin, superAdminPin };
  }
  return null;
}

async function readStoredPins(): Promise<StoredPinRecord | null> {
  if (hasPostgresConfig()) {
    const pgRes = await pgGetJson<Partial<StoredPinRecord>>('sgp:pin:config');
    if (!pgRes.hit) {
      throw new AppHttpError(503, 'Koneksi ke database PostgreSQL sedang bermasalah. Silakan coba lagi.');
    }
    const parsed = pgRes.value;
    if (
      parsed &&
      typeof parsed.adminHash === 'string' &&
      typeof parsed.superAdminHash === 'string' &&
      parsed.adminHash.includes(':') &&
      parsed.superAdminHash.includes(':')
    ) {
      memoryPinStore = {
        adminHash: parsed.adminHash,
        superAdminHash: parsed.superAdminHash,
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      };
      return memoryPinStore;
    }
    memoryPinStore = null;
    return null;
  }
  if (getKvConfig()) {
    const kvRes = await kvGetJson<Partial<StoredPinRecord>>('sgp:pin:config');
    if (!kvRes.hit) {
      throw new AppHttpError(503, 'Koneksi ke Redis / KV sedang bermasalah. Silakan coba lagi.');
    }
    const parsed = kvRes.value;
    if (
      parsed &&
      typeof parsed.adminHash === 'string' &&
      typeof parsed.superAdminHash === 'string' &&
      parsed.adminHash.includes(':') &&
      parsed.superAdminHash.includes(':')
    ) {
      memoryPinStore = {
        adminHash: parsed.adminHash,
        superAdminHash: parsed.superAdminHash,
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      };
      return memoryPinStore;
    }
    memoryPinStore = null;
    return null;
  }
  if (memoryPinStore) return memoryPinStore;
  const parsed = readJsonFromPaths<Partial<StoredPinRecord>>('pin-config.json', 'sgp-pin-config.json');
  if (
    parsed &&
    typeof parsed.adminHash === 'string' &&
    typeof parsed.superAdminHash === 'string' &&
    parsed.adminHash.includes(':') &&
    parsed.superAdminHash.includes(':')
  ) {
    memoryPinStore = {
      adminHash: parsed.adminHash,
      superAdminHash: parsed.superAdminHash,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
    };
    return memoryPinStore;
  }
  return null;
}

async function writeStoredPins(record: StoredPinRecord): Promise<void> {
  if (hasPostgresConfig()) {
    const ok = await pgSetJson('sgp:pin:config', record);
    if (!ok) {
      throw new AppHttpError(503, 'Gagal menyimpan PIN ke database PostgreSQL. Silakan coba lagi.');
    }
    memoryPinStore = record;
    return;
  }
  if (getKvConfig()) {
    const ok = await kvSetJson('sgp:pin:config', record);
    if (!ok) {
      throw new AppHttpError(503, 'Gagal menyimpan PIN ke Redis / KV. Silakan coba lagi.');
    }
    memoryPinStore = record;
    return;
  }
  memoryPinStore = record;
  writeJsonToPaths('pin-config.json', 'sgp-pin-config.json', record);
}

async function writeStoredPinsIfAbsent(record: StoredPinRecord): Promise<boolean> {
  if (hasPostgresConfig()) {
    const existing = await pgGetJson<Partial<StoredPinRecord>>('sgp:pin:config');
    if (!existing.hit) {
      throw new AppHttpError(503, 'Koneksi ke database PostgreSQL sedang bermasalah. Silakan coba lagi.');
    }
    if (existing.value) return false;
    const claimed = await pgSetNxJson('sgp:pin:config', record);
    if (!claimed) return false;
    memoryPinStore = record;
    return true;
  }
  if (getKvConfig()) {
    const claimed = await kvSetNxJson('sgp:pin:config', record);
    if (!claimed) return false;
    memoryPinStore = record;
    return true;
  }
  if (memoryPinStore || readJsonFromPaths<Partial<StoredPinRecord>>('pin-config.json', 'sgp-pin-config.json')) {
    return false;
  }
  memoryPinStore = record;
  writeJsonToPaths('pin-config.json', 'sgp-pin-config.json', record);
  return true;
}

function getEnvAuth(): { email: string; password: string } | null {
  const email = String(process.env.APP_LOGIN_EMAIL || '').trim().toLowerCase();
  const password = String(process.env.APP_LOGIN_PASSWORD || '').replace(/[\r\n]+/g, '');
  if (email.includes('@') && password.length >= 6) {
    return { email, password };
  }
  return null;
}

function getEnvUsers(): EnvOperatorUser[] {
  const raw = String(process.env.APP_USERS_JSON || '').trim();
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: EnvOperatorUser[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const email = String(rec.email || '').trim().toLowerCase();
      const password = String(rec.password || '').replace(/[\r\n]+/g, '');
      const name = String(rec.name || '').trim() || email.split('@')[0] || 'Operator';
      if (!email.includes('@') || password.length < 6 || seen.has(email)) continue;
      seen.add(email);
      out.push({ email, password, name });
    }
    return out;
  } catch {
    return [];
  }
}

async function readStoredAuth(): Promise<StoredAuthRecord | null> {
  if (hasPostgresConfig()) {
    const pgRes = await pgGetJson<Partial<StoredAuthRecord>>('sgp:auth:primary');
    if (!pgRes.hit) {
      throw new AppHttpError(503, 'Koneksi ke database PostgreSQL sedang bermasalah. Silakan coba lagi.');
    }
    const parsed = pgRes.value;
    if (
      parsed &&
      typeof parsed.email === 'string' &&
      parsed.email.includes('@') &&
      typeof parsed.passwordHash === 'string' &&
      parsed.passwordHash.includes(':')
    ) {
      memoryAuthStore = {
        email: parsed.email.trim().toLowerCase(),
        passwordHash: parsed.passwordHash,
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      };
      return memoryAuthStore;
    }
    memoryAuthStore = null;
    return null;
  }
  if (getKvConfig()) {
    const kvRes = await kvGetJson<Partial<StoredAuthRecord>>('sgp:auth:primary');
    if (!kvRes.hit) {
      throw new AppHttpError(503, 'Koneksi ke Redis / KV sedang bermasalah. Silakan coba lagi.');
    }
    const parsed = kvRes.value;
    if (
      parsed &&
      typeof parsed.email === 'string' &&
      parsed.email.includes('@') &&
      typeof parsed.passwordHash === 'string' &&
      parsed.passwordHash.includes(':')
    ) {
      memoryAuthStore = {
        email: parsed.email.trim().toLowerCase(),
        passwordHash: parsed.passwordHash,
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      };
      return memoryAuthStore;
    }
    memoryAuthStore = null;
    return null;
  }
  if (memoryAuthStore) return memoryAuthStore;
  const parsed = readJsonFromPaths<Partial<StoredAuthRecord>>('auth-config.json', 'sgp-auth-config.json');
  if (
    parsed &&
    typeof parsed.email === 'string' &&
    parsed.email.includes('@') &&
    typeof parsed.passwordHash === 'string' &&
    parsed.passwordHash.includes(':')
  ) {
    memoryAuthStore = {
      email: parsed.email.trim().toLowerCase(),
      passwordHash: parsed.passwordHash,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
    };
    return memoryAuthStore;
  }
  return null;
}

async function writeStoredAuthIfAbsent(record: StoredAuthRecord): Promise<boolean> {
  if (hasPostgresConfig()) {
    const existing = await pgGetJson<Partial<StoredAuthRecord>>('sgp:auth:primary');
    if (!existing.hit) {
      throw new AppHttpError(503, 'Koneksi ke database PostgreSQL sedang bermasalah. Silakan coba lagi.');
    }
    if (existing.value) return false;
    const claimed = await pgSetNxJson('sgp:auth:primary', record);
    if (!claimed) return false;
    memoryAuthStore = record;
    return true;
  }
  if (getKvConfig()) {
    const claimed = await kvSetNxJson('sgp:auth:primary', record);
    if (!claimed) return false;
    memoryAuthStore = record;
    return true;
  }
  if (memoryAuthStore || readJsonFromPaths<Partial<StoredAuthRecord>>('auth-config.json', 'sgp-auth-config.json')) {
    return false;
  }
  memoryAuthStore = record;
  writeJsonToPaths('auth-config.json', 'sgp-auth-config.json', record);
  return true;
}

function sanitizeOperatorUsers(raw: unknown): StoredOperatorUser[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: StoredOperatorUser[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Partial<StoredOperatorUser>;
    const email = typeof rec.email === 'string' ? rec.email.trim().toLowerCase() : '';
    const passwordHash = typeof rec.passwordHash === 'string' ? rec.passwordHash : '';
    if (!email.includes('@') || !passwordHash.includes(':') || seen.has(email)) continue;
    seen.add(email);
    const now = new Date().toISOString();
    out.push({
      email,
      name: typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : email.split('@')[0],
      passwordHash,
      createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : now,
      updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : now,
    });
  }
  return out;
}

async function readOperatorUsers(): Promise<StoredOperatorUser[]> {
  if (hasPostgresConfig()) {
    const pgRes = await pgGetJson<unknown>('sgp:auth:users');
    if (!pgRes.hit) {
      throw new AppHttpError(503, 'Koneksi ke database PostgreSQL sedang bermasalah. Silakan coba lagi.');
    }
    const cleaned = sanitizeOperatorUsers(pgRes.value);
    memoryOperatorUsers = cleaned;
    return cleaned;
  }
  if (getKvConfig()) {
    const kvRes = await kvGetJson<unknown>('sgp:auth:users');
    if (!kvRes.hit) {
      throw new AppHttpError(503, 'Koneksi ke Redis / KV sedang bermasalah. Silakan coba lagi.');
    }
    const cleaned = sanitizeOperatorUsers(kvRes.value);
    memoryOperatorUsers = cleaned;
    return cleaned;
  }
  if (memoryOperatorUsers) return memoryOperatorUsers;
  const fromDisk = readJsonFromPaths<unknown>('operator-users.json', 'sgp-operator-users.json');
  const cleaned = sanitizeOperatorUsers(fromDisk);
  memoryOperatorUsers = cleaned;
  return cleaned;
}

async function writeOperatorUsers(users: StoredOperatorUser[]): Promise<void> {
  if (hasPostgresConfig()) {
    const ok = await pgSetJson('sgp:auth:users', users);
    if (!ok) {
      throw new AppHttpError(503, 'Gagal menyimpan daftar operator ke database PostgreSQL.');
    }
    memoryOperatorUsers = users;
    return;
  }
  if (getKvConfig()) {
    const ok = await kvSetJson('sgp:auth:users', users);
    if (!ok) {
      throw new AppHttpError(503, 'Gagal menyimpan daftar operator ke Redis / KV.');
    }
    memoryOperatorUsers = users;
    return;
  }
  memoryOperatorUsers = users;
  writeJsonToPaths('operator-users.json', 'sgp-operator-users.json', users);
}

function sanitizeWarehouseState(raw: unknown): SharedWarehouseState {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_WAREHOUSE_STATE };
  }
  const obj = raw as Partial<SharedWarehouseState>;
  const revision =
    typeof obj.revision === 'number' && Number.isFinite(obj.revision) && obj.revision >= 0
      ? Math.floor(obj.revision)
      : 0;
  const updatedAt =
    typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) && obj.updatedAt >= 0
      ? obj.updatedAt
      : 0;
  const updatedBy = typeof obj.updatedBy === 'string' ? obj.updatedBy : '';
  const warehousesMeta: WarehouseMetaRecord[] = Array.isArray(obj.warehousesMeta)
    ? obj.warehousesMeta
        .filter((m): m is WarehouseMetaRecord => Boolean(m && typeof m.id === 'string' && typeof m.nama === 'string'))
        .map((m) => ({
          id: m.id.trim(),
          nama: m.nama.trim(),
          legacy: Boolean(m.legacy),
        }))
    : [];
  const warehouses: Record<string, Record<string, unknown>> = {};
  if (obj.warehouses && typeof obj.warehouses === 'object' && !Array.isArray(obj.warehouses)) {
    for (const [wid, wdata] of Object.entries(obj.warehouses)) {
      if (wdata && typeof wdata === 'object' && !Array.isArray(wdata)) {
        warehouses[wid] = wdata as Record<string, unknown>;
      }
    }
  }
  return { revision, updatedAt, updatedBy, warehousesMeta, warehouses };
}

async function readSharedWarehouseMeta(): Promise<{ revision: number; updatedAt: number; updatedBy: string } | null> {
  if (hasPostgresConfig()) {
    const pgMeta = await pgGetWarehouseMeta('sgp:warehouse:state');
    if (!pgMeta.hit) {
      throw new AppHttpError(503, 'Koneksi ke database PostgreSQL sedang bermasalah. Coba beberapa saat lagi.');
    }
    return {
      revision: pgMeta.revision,
      updatedAt: pgMeta.updatedAt,
      updatedBy: pgMeta.updatedBy,
    };
  }
  if (memoryWarehouseState && !getKvConfig()) {
    return {
      revision: memoryWarehouseState.revision,
      updatedAt: memoryWarehouseState.updatedAt,
      updatedBy: memoryWarehouseState.updatedBy,
    };
  }
  return null;
}

async function readSharedWarehouseState(knownRevisionOrSkip: number | boolean = false): Promise<SharedWarehouseState> {
  if (hasPostgresConfig()) {
    // Reuse warm in-memory state immediately when caller already fetched fastMeta with matching revision!
    if (
      typeof knownRevisionOrSkip === 'number' &&
      knownRevisionOrSkip > 0 &&
      memoryWarehouseState &&
      memoryWarehouseState.revision === knownRevisionOrSkip
    ) {
      return memoryWarehouseState;
    }
    if (knownRevisionOrSkip === false) {
      const pgMeta = await pgGetWarehouseMeta('sgp:warehouse:state');
      if (
        pgMeta.hit &&
        pgMeta.exists &&
        pgMeta.revision > 0 &&
        memoryWarehouseState &&
        memoryWarehouseState.revision === pgMeta.revision
      ) {
        return memoryWarehouseState;
      }
    }
    const pgRes = await pgGetJson<unknown>('sgp:warehouse:state');
    if (!pgRes.hit) {
      throw new AppHttpError(503, 'Koneksi ke database PostgreSQL sedang bermasalah. Coba beberapa saat lagi.');
    }
    const cleaned = sanitizeWarehouseState(pgRes.value);
    memoryWarehouseState = cleaned;
    return cleaned;
  }
  if (getKvConfig()) {
    const kvRes = await kvGetJson<unknown>('sgp:warehouse:state');
    if (!kvRes.hit) {
      throw new AppHttpError(503, 'Koneksi ke Redis / KV sedang bermasalah. Coba beberapa saat lagi.');
    }
    const cleaned = sanitizeWarehouseState(kvRes.value);
    memoryWarehouseState = cleaned;
    return cleaned;
  }
  if (memoryWarehouseState) return memoryWarehouseState;
  const fromDisk = readJsonFromPaths<unknown>('warehouse-state.json', 'sgp-warehouse-state.json');
  const cleaned = sanitizeWarehouseState(fromDisk);
  memoryWarehouseState = cleaned;
  return cleaned;
}

async function writeSharedWarehouseState(state: SharedWarehouseState): Promise<void> {
  if (hasPostgresConfig()) {
    const ok = await pgSetJson('sgp:warehouse:state', state);
    if (!ok) {
      throw new AppHttpError(503, 'Gagal menyimpan data gudang ke database PostgreSQL.');
    }
    memoryWarehouseState = state;
    auditIndexCache.clear();
    invalidateServerStockIndexCache();
    void notifyWarehouseRevisionPg(state.revision);
    void publishWarehouseRevision(state.revision);
    return;
  }
  if (getKvConfig()) {
    const ok = await kvSetJson('sgp:warehouse:state', state);
    if (!ok) {
      throw new AppHttpError(503, 'Gagal menyimpan data gudang ke Redis / KV.');
    }
    memoryWarehouseState = state;
    auditIndexCache.clear();
    invalidateServerStockIndexCache();
    return;
  }
  memoryWarehouseState = state;
  auditIndexCache.clear();
  invalidateServerStockIndexCache();
  writeJsonToPaths('warehouse-state.json', 'sgp-warehouse-state.json', state);
}

function sanitizeDeltaLogEntries(raw: unknown): DeltaLogEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: DeltaLogEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Partial<DeltaLogEntry>;
    if (typeof rec.revision !== 'number' || !Number.isFinite(rec.revision) || rec.revision <= 0) continue;
    if (!rec.delta || typeof rec.delta !== 'object') continue;
    out.push({
      revision: Math.floor(rec.revision),
      updatedAt: typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0,
      updatedBy: typeof rec.updatedBy === 'string' ? rec.updatedBy : '',
      delta: rec.delta,
    });
  }
  out.sort((a, b) => a.revision - b.revision);
  return out.slice(-MAX_DELTA_LOG_ENTRIES);
}

async function readWarehouseDeltas(since?: number, through?: number): Promise<DeltaLogEntry[]> {
  if (hasPostgresConfig()) {
    const pgRes = since !== undefined && through !== undefined
      ? await pgGetWarehouseDeltaRange('sgp:warehouse:deltas', since, through)
      : await pgGetJson<unknown>('sgp:warehouse:deltas');
    if (!pgRes.hit) {
      throw new AppHttpError(503, 'Koneksi ke database PostgreSQL sedang bermasalah saat membaca delta.');
    }
    const cleaned = sanitizeDeltaLogEntries(pgRes.value);
    memoryWarehouseDeltas = cleaned;
    return cleaned;
  }
  if (getKvConfig()) {
    const kvRes = await kvGetJson<unknown>('sgp:warehouse:deltas');
    if (!kvRes.hit) {
      throw new AppHttpError(503, 'Koneksi ke Redis / KV sedang bermasalah saat membaca delta.');
    }
    const cleaned = sanitizeDeltaLogEntries(kvRes.value);
    memoryWarehouseDeltas = cleaned;
    return cleaned;
  }
  if (memoryWarehouseDeltas) return memoryWarehouseDeltas;
  const fromDisk = readJsonFromPaths<unknown>('warehouse-deltas.json', 'sgp-warehouse-deltas.json');
  const cleaned = sanitizeDeltaLogEntries(fromDisk);
  memoryWarehouseDeltas = cleaned;
  return cleaned;
}

async function appendWarehouseDeltaUnsafe(entry: DeltaLogEntry): Promise<void> {
  const prev = await readWarehouseDeltas();
  const minRev = Math.max(1, entry.revision - MAX_DELTA_LOG_ENTRIES + 1);
  const filtered = prev.filter((e) => e.revision >= minRev && e.revision < entry.revision);
  filtered.push(entry);
  filtered.sort((a, b) => a.revision - b.revision);
  const next = filtered.slice(-MAX_DELTA_LOG_ENTRIES);
  if (hasPostgresConfig()) {
    const ok = await pgSetJson('sgp:warehouse:deltas', next);
    if (!ok) {
      throw new AppHttpError(503, 'Gagal menyimpan log delta ke database PostgreSQL.');
    }
    memoryWarehouseDeltas = next;
    return;
  }
  if (getKvConfig()) {
    const ok = await kvSetJson('sgp:warehouse:deltas', next);
    if (!ok) {
      throw new AppHttpError(503, 'Gagal menyimpan log delta ke Redis / KV.');
    }
    memoryWarehouseDeltas = next;
    return;
  }
  memoryWarehouseDeltas = next;
  writeJsonToPaths('warehouse-deltas.json', 'sgp-warehouse-deltas.json', next);
}

function collectContiguousDeltas(
  entries: DeltaLogEntry[],
  sinceRevision: number,
  targetRevision: number
): WarehouseSnapshotDelta[] | null {
  if (sinceRevision <= 0 || sinceRevision >= targetRevision) return null;
  if (targetRevision - sinceRevision > MAX_DELTA_LOG_ENTRIES) return null;
  const byRev = new Map<number, WarehouseSnapshotDelta>();
  for (const e of entries) {
    if (e.revision > sinceRevision && e.revision <= targetRevision) {
      byRev.set(e.revision, e.delta);
    }
  }
  const out: WarehouseSnapshotDelta[] = [];
  for (let r = sinceRevision + 1; r <= targetRevision; r++) {
    const d = byRev.get(r);
    if (!d) return null;
    out.push(d);
  }
  return out;
}

function hashSecret(secret: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(secret, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifySecretHash(secret: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, hexDigest] = parts;
  if (!salt || !hexDigest) return false;
  const expected = Buffer.from(hexDigest, 'hex');
  const actual = crypto.scryptSync(secret, salt, 64);
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(expected, actual);
}

function verifyPlainSecret(candidate: string, expected: string): boolean {
  const a = crypto.createHash('sha256').update(candidate, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

function issueSessionToken(role: AppRole, secret: Buffer, email: string): { token: string; role: AppRole; expiresAt: number } {
  const now = Date.now();
  const sub = String(email || '').trim().toLowerCase();
  const payload: PinSessionPayload = {
    sub,
    role,
    iat: now,
    exp: now + SESSION_TTL_MS,
  };
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return { token: `${body}.${sig}`, role, expiresAt: payload.exp };
}

function verifySessionToken(
  rawToken: string | null | undefined,
  secret: Buffer,
  expectedEmail?: string | null
): PinSessionPayload | null {
  if (!rawToken || typeof rawToken !== 'string') return null;
  const parts = rawToken.trim().split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  if (!body || !sig) return null;
  const expectedSig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as PinSessionPayload;
    if (
      !parsed ||
      typeof parsed.sub !== 'string' ||
      !parsed.sub.trim() ||
      (parsed.role !== 'admin' && parsed.role !== 'super_admin') ||
      typeof parsed.exp !== 'number' ||
      Date.now() > parsed.exp
    ) {
      return null;
    }
    if (expectedEmail && parsed.sub.trim().toLowerCase() !== expectedEmail.trim().toLowerCase()) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function computePasswordVersion(credentialMaterial: string): string {
  return crypto.createHash('sha256').update(`pwv:${credentialMaterial}`, 'utf8').digest('hex').slice(0, 16);
}

function issueAppAuthToken(
  email: string,
  role: AppAuthRole,
  secret: Buffer,
  rememberDevice = true,
  pwv = ''
): { token: string; email: string; role: AppAuthRole; expiresAt: number; rememberDevice: boolean } {
  const now = Date.now();
  const ttl = rememberDevice ? DEVICE_SESSION_TTL_MS : SESSION_TTL_MS;
  const payload: AppAuthSessionPayload = {
    sub: email.trim().toLowerCase(),
    role,
    iat: now,
    exp: now + ttl,
    remember: rememberDevice,
    ...(pwv ? { pwv } : {}),
  };
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(`app:${body}`).digest('base64url');
  return { token: `${body}.${sig}`, email: payload.sub, role, expiresAt: payload.exp, rememberDevice };
}

function verifyAppAuthToken(rawToken: string | null | undefined, secret: Buffer): AppAuthSessionPayload | null {
  if (!rawToken || typeof rawToken !== 'string') return null;
  const parts = rawToken.trim().split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  if (!body || !sig) return null;
  const expectedSig = crypto.createHmac('sha256', secret).update(`app:${body}`).digest('base64url');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as AppAuthSessionPayload;
    if (
      !parsed ||
      typeof parsed.sub !== 'string' ||
      !parsed.sub.includes('@') ||
      (parsed.role !== 'stockkeeper' && parsed.role !== 'admin' && parsed.role !== 'super_admin') ||
      typeof parsed.exp !== 'number' ||
      Date.now() > parsed.exp
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

const APP_AUTH_COOKIE_NAME = 'sgp_app_auth';

function parseCookies(req: Request): Record<string, string> {
  const header = String(req.headers.cookie || '');
  if (!header) return {};
  const out: Record<string, string> = {};
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function isHttpsRequest(req: Request): boolean {
  if (req.secure) return true;
  const proto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
  return proto.includes('https');
}

function setAuthCookie(res: Response, req: Request, token: string, persistent = true): void {
  const maxAgeSec = Math.floor(DEVICE_SESSION_TTL_MS / 1000);
  const https = isHttpsRequest(req);
  const parts = [
    `${APP_AUTH_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
  ];
  if (persistent) {
    parts.push(`Max-Age=${maxAgeSec}`);
    parts.push(`Expires=${new Date(Date.now() + DEVICE_SESSION_TTL_MS).toUTCString()}`);
  }
  parts.push(https ? 'SameSite=None' : 'SameSite=Lax');
  if (https) {
    parts.push('Secure');
    parts.push('Partitioned');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearAuthCookie(res: Response, req: Request): void {
  const https = isHttpsRequest(req);
  const parts = [
    `${APP_AUTH_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
    https ? 'SameSite=None' : 'SameSite=Lax',
  ];
  if (https) {
    parts.push('Secure');
    parts.push('Partitioned');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function extractBearerToken(req: Request): string | null {
  const authHeader = String(req.headers.authorization || '').trim();
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice(7).trim() || null;
  }
  return null;
}

function hasExplicitAuthOrCustomHeader(req: Request): boolean {
  return Boolean(
    (typeof req.headers['x-app-auth'] === 'string' && req.headers['x-app-auth'].trim()) ||
      extractBearerToken(req) ||
      (typeof req.headers['x-requested-with'] === 'string' && req.headers['x-requested-with'].trim())
  );
}

function isOriginSafeForCookieMutation(req: Request): boolean {
  const origin = String(req.headers.origin || '').trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
  if (origin && host) {
    try {
      return new URL(origin).host.toLowerCase() === host;
    } catch {
      return false;
    }
  }
  if (hasExplicitAuthOrCustomHeader(req)) return true;
  return !origin;
}

function extractValidAppAuthSession(req: Request, secret: Buffer): AppAuthSessionPayload | null {
  const candidates: Array<string | null> = [
    typeof req.headers['x-app-auth'] === 'string' ? req.headers['x-app-auth'].trim() : null,
    extractBearerToken(req),
    parseCookies(req)[APP_AUTH_COOKIE_NAME] || null,
  ];
  for (const cand of candidates) {
    if (!cand) continue;
    const verified = verifyAppAuthToken(cand, secret);
    if (verified) return verified;
  }
  return null;
}

function extractPinToken(req: Request): string | null {
  const custom = req.headers['x-pin-token'];
  if (typeof custom === 'string' && custom.trim()) {
    return custom.trim();
  }
  return extractBearerToken(req);
}

async function getConfiguredAccountsInfo(): Promise<{
  configured: boolean;
  envManaged: boolean;
  activeEmails: Set<string>;
  activeVersions: Map<string, string>;
}> {
  const envAuth = getEnvAuth();
  const envUsers = getEnvUsers();
  const [storedAuth, operatorUsers] = await Promise.all([readStoredAuth(), readOperatorUsers()]);
  const activeEmails = new Set<string>();
  const activeVersions = new Map<string, string>();
  if (envAuth) {
    const em = envAuth.email.toLowerCase();
    activeEmails.add(em);
    activeVersions.set(em, computePasswordVersion(envAuth.password));
  }
  for (const u of envUsers) {
    const em = u.email.toLowerCase();
    activeEmails.add(em);
    if (!activeVersions.has(em)) {
      activeVersions.set(em, computePasswordVersion(u.password));
    }
  }
  if (storedAuth) {
    const em = storedAuth.email.toLowerCase();
    activeEmails.add(em);
    if (!activeVersions.has(em)) {
      activeVersions.set(em, computePasswordVersion(storedAuth.passwordHash));
    }
  }
  for (const u of operatorUsers) {
    const em = u.email.toLowerCase();
    activeEmails.add(em);
    if (!activeVersions.has(em)) {
      activeVersions.set(em, computePasswordVersion(u.passwordHash));
    }
  }
  return {
    configured: activeEmails.size > 0,
    envManaged: Boolean(envAuth),
    activeEmails,
    activeVersions,
  };
}

function isSessionActiveForAccounts(
  rawSession: AppAuthSessionPayload | null,
  accounts: { configured: boolean; activeEmails: Set<string>; activeVersions: Map<string, string> }
): AppAuthSessionPayload | null {
  if (!rawSession) return null;
  if (!accounts.configured) return rawSession;
  const emailLower = rawSession.sub.toLowerCase();
  if (!accounts.activeEmails.has(emailLower)) return null;
  const expectedPwv = accounts.activeVersions.get(emailLower);
  if (expectedPwv && rawSession.pwv !== expectedPwv) return null;
  return rawSession;
}

async function getAppAuthSessionIfAllowed(req: Request): Promise<{ satisfied: boolean; session: AppAuthSessionPayload | null }> {
  const [accounts, secret] = await Promise.all([getConfiguredAccountsInfo(), getSessionSecretAsync()]);
  const rawSession = extractValidAppAuthSession(req, secret);
  const activeSession = isSessionActiveForAccounts(rawSession, accounts);
  if (!accounts.configured || !activeSession) {
    return { satisfied: false, session: null };
  }
  if (req.method !== 'GET' && req.method !== 'HEAD' && !isOriginSafeForCookieMutation(req)) {
    return { satisfied: false, session: null };
  }
  return { satisfied: true, session: activeSession };
}

function roleRankServer(role: AppAuthRole | null | undefined): number {
  if (role === 'super_admin') return 3;
  if (role === 'admin') return 2;
  return 1;
}

function resolveRequestRole(
  authSession: AppAuthSessionPayload | null,
  pinSession: PinSessionPayload | null
): AppAuthRole {
  const maxR = Math.max(roleRankServer(authSession?.role), roleRankServer(pinSession?.role));
  if (maxR >= 3) return 'super_admin';
  if (maxR === 2) return 'admin';
  return 'stockkeeper';
}

const SUPER_ADMIN_ONLY_COLLECTIONS = new Set([
  'master',
  'lokasi',
  'opening',
  'allstock',
  'defect',
  'cycleCounts',
]);
const ADMIN_OR_SUPER_COLLECTIONS = new Set(['suppliers', 'inboundRegister']);
const STOCKKEEPER_ALLOWED_COLLECTIONS = new Set(['masuk', 'keluar', 'pindah', 'batches']);
const ADMIN_TX_FIELDS = [
  'ancanthoDone',
  'ancanthoBy',
  'ancanthoAt',
  'ancanthoKet',
  'sjApprovalDocument',
  'sjApprovalDate',
  'inboundQty',
  'arrivalId',
  'inboundLineId',
  'sjNumber',
  'poNumber',
  'supplier',
  'po_delivery_number',
  'noDoc',
  'vehicle_plate_number',
  'noPlat',
  'driver_name',
  'driver',
] as const;

function normPlateServer(val: unknown): string {
  return String(val ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase();
}

function normUpperTextServer(val: unknown): string {
  return String(val ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase();
}

function txFieldNorm(val: unknown): string {
  if (val === null || val === undefined) return '';
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  return String(val).trim();
}

function canUpdateFieldCount(
  prev: Record<string, unknown> | undefined,
  next: Record<string, unknown>,
  locationMoves: Record<string, unknown>[] = []
) {
  if (!prev) {
    const allowed = ['id', 'tgl', 'judul', 'status', 'blindCount', 'createdBy', 'createdAt', 'closedAt',
      'items', 'created_at', 'created_by', 'updated_at', 'updated_by', 'tx_at'];
    if (!(typeof next.id === 'string' && /^cc_[a-z0-9]+_[a-z0-9]+$/.test(next.id) &&
      next.tgl === todayServerWibISO() && next.status === 'AKTIF' && next.closedAt === '' &&
      next.blindCount === false && Object.keys(next).every(key => allowed.includes(key)))) return false;
    // A first sync can include counts entered before the session reached the server.
    prev = { ...next, items: [] };
  }
  if (prev.deleted_at || prev.status === 'SELESAI' || !Array.isArray(next.items)) return false;
  const unchangedExcept = (a: Record<string, unknown>, b: Record<string, unknown>, allowed: string[]) =>
    [...new Set([...Object.keys(a), ...Object.keys(b)])].every(key =>
      allowed.includes(key) || stableStringify(a[key]) === stableStringify(b[key]));
  const stamps = ['updated_at', 'updated_by'];
  if (!unchangedExcept(prev, next, ['items', ...stamps])) return false;
  const old = new Map((Array.isArray(prev.items) ? prev.items : []).filter(isPlainObject).map(row => [row.id, row]));
  const ids = new Set();
  const countFields = ['stokFisik', 'status', 'countedBy', 'countedAt', 'catatan', 'exp', ...stamps];
  for (const row of next.items) {
    if (!isPlainObject(row) || typeof row.id !== 'string' || !row.id || ids.has(row.id)) return false;
    ids.add(row.id);
    const before = old.get(row.id);
    if (before && stableStringify(row) === stableStringify(before)) continue;
    if (row.exp != null && (typeof row.exp !== 'string' || (row.exp !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(row.exp)))) return false;
    if ((row.status === 'TERHITUNG' || row.stokFisik != null) &&
        !(typeof row.stokFisik === 'number' && Number.isFinite(row.stokFisik) && row.stokFisik >= 0)) return false;
    if (before) {
      if (before.deleted_at) return false;
      const locationChanged = stableStringify(before.lok) !== stableStringify(row.lok);
      if (locationChanged) {
        const matchesMove = locationMoves.some(move =>
          move.dari === before.lok && move.ke === row.lok && move.sku === before.sku &&
          String(move.barcode || '') === String(before.barcode || '') &&
          move.tgl === next.tgl && move.ket === 'Koreksi Lokasi DCC ' + next.tgl &&
          move.n === 1 && typeof move.qty === 'number' && Number.isSafeInteger(move.qty) && move.qty > 0
        );
        if (!matchesMove || typeof row.lok !== 'string' || !row.lok.trim() ||
            !unchangedExcept(before, row, ['lok', ...stamps])) return false;
      } else if (!unchangedExcept(before, row, countFields) ||
          (row.status !== 'TERHITUNG' && !unchangedExcept(before, row, ['exp', ...stamps]))) return false;
    } else {
      const allowed = [...countFields, 'id','lok','sku','barcode','nama','assignedTo','stokWms','selisihSebelumnya','created_at','created_by','tx_at'];
      if (Object.keys(row).some(k => !allowed.includes(k)) || !row.lok || !row.sku ||
          typeof row.stokWms !== 'number' || !Number.isFinite(row.stokWms) || row.selisihSebelumnya !== null ||
          row.assignedTo !== 'Semua Petugas' ||
          (!['MENUNGGU','TERHITUNG'].includes(String(row.status)) && !(row.status === 'BELUM' && row.stokFisik == null && row.exp !== undefined))) return false;
    }
  }
  return [...old.keys()].every(id => ids.has(id));
}

function authorizeWarehouseDelta(
  role: AppAuthRole,
  currentState: SharedWarehouseState,
  delta: WarehouseSnapshotDelta | null,
  forceOverwrite: boolean
): { ok: true } | { ok: false; status: number; error: string } {
  if (forceOverwrite && role !== 'super_admin') {
    return {
      ok: false,
      status: 403,
      error: 'Hanya Super Admin yang berhak melakukan force overwrite data gudang.',
    };
  }
  if (!delta) return { ok: true };

  if (delta.removedWarehouses && delta.removedWarehouses.length > 0 && role !== 'super_admin') {
    return {
      ok: false,
      status: 403,
      error: 'Hanya Super Admin yang berhak menghapus gudang.',
    };
  }

  if (delta.warehousesMeta !== undefined && role !== 'super_admin') {
    const isInitialDefaultSeed =
      currentState.revision === 0 &&
      currentState.warehousesMeta.length === 0 &&
      delta.warehousesMeta.length === 1 &&
      delta.warehousesMeta[0].id === 'gp1';
    if (!isInitialDefaultSeed) {
      return {
        ok: false,
        status: 403,
        error: 'Hanya Super Admin yang berhak menambah, mengubah nama, atau menghapus daftar gudang.',
      };
    }
  }

  for (const [wid, patch] of Object.entries(delta.warehouses || {})) {
    const prevWh = isPlainObject(currentState.warehouses?.[wid]) ? currentState.warehouses[wid] : {};
    const isBrandNewDefaultWh =
      currentState.revision === 0 && Object.keys(prevWh).length === 0 && wid === 'gp1';

    if (patch.scalars && Object.keys(patch.scalars).length > 0 && role !== 'super_admin') {
      const onlyInitialDefaultScalars =
        isBrandNewDefaultWh &&
        Object.entries(patch.scalars).every(([k, v]) => {
          if (k === 'min') return Number(v) === 10;
          if (k === 'mode') return v === 'mut';
          if (k === 'cover') return Number(v) === 7;
          if (k === 'expMonths') return Number(v) === 7;
          if (k === 'cutoff') return typeof v === 'string';
          return false;
        });
      if (!onlyInitialDefaultScalars) {
        return {
          ok: false,
          status: 403,
          error: 'Hanya Super Admin yang berhak mengubah konfigurasi/parameter gudang.',
        };
      }
    }

    if (patch.metaMaps) {
      if (patch.metaMaps.lokasiMeta && Object.keys(patch.metaMaps.lokasiMeta).length > 0 && role !== 'super_admin') {
        return {
          ok: false,
          status: 403,
          error: 'Hanya Super Admin yang berhak mengubah metadata lokasi rak.',
        };
      }
      if (patch.metaMaps.supplierMeta && Object.keys(patch.metaMaps.supplierMeta).length > 0 && role === 'stockkeeper') {
        return {
          ok: false,
          status: 403,
          error: 'Stockkeeper tidak berwenang mengubah data supplier.',
        };
      }
      for (const mk of Object.keys(patch.metaMaps)) {
        if (mk !== 'lokasiMeta' && mk !== 'supplierMeta' && role !== 'super_admin') {
          return {
            ok: false,
            status: 403,
            error: `Role ${role} tidak berwenang mengubah ${mk}.`,
          };
        }
      }
    }

    if (patch.collections) {
      for (const [colKey, colPatch] of Object.entries(patch.collections)) {
        if (role !== 'super_admin' && (colKey === 'masuk' || colKey === 'keluar')) {
          const changes = (colPatch.upserts || []).filter(isPlainObject);
          const ids = new Set([...changes.map(r => String(r.id)), ...(colPatch.removes || [])]);
          const old = prevWh[colKey];
          if (changes.some(r => r.stockRemoval) || (Array.isArray(old) &&
              old.some(r => r?.stockRemoval && ids.has(String(r.id))))) {
            return {ok:false, status:403, error:'Hanya Super Admin dapat menghapus stok aktif.'};
          }
        }
        if (role !== 'super_admin' && (colKey === 'inboundRegister' || colKey === 'masuk')) {
          const prevRows = Array.isArray(prevWh[colKey]) ? (prevWh[colKey] as unknown[]).filter(isPlainObject) : [];
          const prevMap = new Map(prevRows.map((r) => [String(r.id ?? ''), r]));
          const forceKeys = [
            'forceCompleted',
            'forceCompletedType',
            'forceCompletedStatusLabel',
            'forceCompletedPreviousStatus',
            'forceCompletedAt',
            'forceCompletedBy',
            'forceCompletedByEmail',
            'forceCompletedReason',
            'forceCompletedSnapshot',
            'forceCompletedAdminOverride',
          ];
          for (const rawUpsert of (colPatch.upserts || []).filter(isPlainObject)) {
            const existing = prevMap.get(String(rawUpsert.id ?? ''));
            if (colKey === 'inboundRegister' && (existing?.forceCompleted === true || existing?.sjCompleted === true)) {
              return {
                ok: false,
                status: 403,
                error: 'Surat Jalan yang sudah diselesaikan dan terkunci tidak dapat diubah.',
              };
            }
            for (const fk of forceKeys) {
              if (JSON.stringify(rawUpsert[fk] ?? null) !== JSON.stringify(existing?.[fk] ?? null)) {
                return {
                  ok: false,
                  status: 403,
                  error: 'Hanya Super Admin yang berwenang melakukan Paksa Selesaikan Surat Jalan.',
                };
              }
            }
          }
          if (colKey === 'inboundRegister') {
            for (const remId of colPatch.removes || []) {
              const existing = prevMap.get(String(remId));
              if (existing?.forceCompleted === true || existing?.sjCompleted === true) {
                return {
                  ok: false,
                  status: 403,
                  error: 'Surat Jalan yang sudah diselesaikan tidak dapat dihapus.',
                };
              }
            }
          }
        }
        if (colKey === 'auditLogs') {
          if (role === 'stockkeeper') {
            if ((colPatch.upserts && colPatch.upserts.length > 0) || (colPatch.removes && colPatch.removes.length > 0)) {
              return {
                ok: false,
                status: 403,
                error: 'Role Stockkeeper tidak berwenang mengirim atau mengubah auditLogs.',
              };
            }
            continue;
          }
          if (colPatch.removes && colPatch.removes.length > 0) {
            return {
              ok: false,
              status: 403,
              error: 'Audit log tidak dapat dihapus.',
            };
          }
          continue;
        }
        if (colKey === 'cycleCounts' && role === 'stockkeeper') {
          const sessions = Array.isArray(prevWh.cycleCounts) ? prevWh.cycleCounts.filter(isPlainObject) : [];
          const existingMoves = new Set((Array.isArray(prevWh.pindah) ? prevWh.pindah : [])
            .filter(isPlainObject).map(move => move.id));
          const locationMoves = (patch.collections.pindah?.upserts || []).filter(isPlainObject)
            .filter(move => typeof move.id === 'string' && move.id.trim() && !existingMoves.has(move.id));
          const valid = !colPatch.removes?.length && (colPatch.upserts || []).every(next =>
            isPlainObject(next) && canUpdateFieldCount(sessions.find(s => s.id === next.id), next, locationMoves));
          if (!valid) return { ok: false, status: 403, error: 'Stockkeeper hanya dapat mencatat hitungan dan temuan pada sesi aktif.' };
          continue;
        }
        if (SUPER_ADMIN_ONLY_COLLECTIONS.has(colKey) && role !== 'super_admin') {
          return {
            ok: false,
            status: 403,
            error: `Hanya Super Admin yang berhak mengubah data ${colKey}.`,
          };
        }
        if (ADMIN_OR_SUPER_COLLECTIONS.has(colKey) && role === 'stockkeeper') {
          return {
            ok: false,
            status: 403,
            error: `Role Stockkeeper tidak berwenang mengubah data ${colKey}.`,
          };
        }
        if (!STOCKKEEPER_ALLOWED_COLLECTIONS.has(colKey) && !ADMIN_OR_SUPER_COLLECTIONS.has(colKey) && role !== 'super_admin') {
          return {
            ok: false,
            status: 403,
            error: `Role ${role} tidak berwenang mengubah ${colKey}.`,
          };
        }
        if ((colKey === 'masuk' || colKey === 'keluar') && role === 'stockkeeper') {
          const prevArr = Array.isArray(prevWh[colKey]) ? (prevWh[colKey] as unknown[]).filter(isPlainObject) : [];
          const prevById = new Map<string, Record<string, unknown>>();
          for (const item of prevArr) {
            const idStr = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : '';
            if (idStr) prevById.set(idStr, item);
          }
          const activeRegisterById = new Map<string, Record<string, unknown>>();
          const activeArrivalIds = new Set<string>();
          if (colKey === 'masuk') {
            const regArr = Array.isArray(prevWh.inboundRegister)
              ? (prevWh.inboundRegister as unknown[]).filter(isPlainObject)
              : [];
            for (const reg of regArr) {
              if (reg.deleted_at) continue;
              const regId = typeof reg.id === 'string' && reg.id.trim() ? reg.id.trim() : '';
              if (regId) activeRegisterById.set(regId, reg);
              const arrId = typeof reg.arrivalId === 'string' && reg.arrivalId.trim() ? reg.arrivalId.trim() : '';
              if (arrId) activeArrivalIds.add(arrId);
            }
          }
          for (const remId of colPatch.removes || []) {
            const existing = prevById.get(String(remId));
            if (existing && existing.ancanthoDone === true) {
              return {
                ok: false,
                status: 403,
                error: 'Stockkeeper tidak dapat menghapus transaksi yang sudah disetujui Admin.',
              };
            }
          }
          for (const rawUpsert of colPatch.upserts || []) {
            if (!isPlainObject(rawUpsert)) continue;
            const idStr = typeof rawUpsert.id === 'string' && rawUpsert.id.trim() ? rawUpsert.id.trim() : '';
            const prevItem = idStr ? prevById.get(idStr) : undefined;
            if (!prevItem) {
              if (
                rawUpsert.ancanthoDone === true ||
                (rawUpsert.inboundQty !== null && rawUpsert.inboundQty !== undefined && rawUpsert.inboundQty !== '') ||
                txFieldNorm(rawUpsert.ancanthoBy) !== '' ||
                txFieldNorm(rawUpsert.ancanthoAt) !== '' ||
                txFieldNorm(rawUpsert.ancanthoKet) !== '' ||
                txFieldNorm(rawUpsert.sjApprovalDocument) !== '' ||
                txFieldNorm(rawUpsert.sjApprovalDate) !== ''
              ) {
                return {
                  ok: false,
                  status: 403,
                  error: 'Stockkeeper tidak berwenang menandai Done Ancantho atau mengisi Qty Surat Jalan.',
                };
              }
              if (colKey === 'masuk') {
                const refLineId = txFieldNorm(rawUpsert.inboundLineId);
                const refArrivalId = txFieldNorm(rawUpsert.arrivalId);
                if (refLineId) {
                  const refLine = activeRegisterById.get(refLineId);
                  if (!refLine) {
                    return {
                      ok: false,
                      status: 400,
                      error: 'Referensi baris Surat Jalan tidak ditemukan atau sudah dihapus Admin.',
                    };
                  }
                  const expectedNoDoc = normUpperTextServer(refLine.noDoc || refLine.sjNumber || refLine.po_delivery_number);
                  const expectedPo = normUpperTextServer(refLine.poNumber || refLine.po_delivery_number || refLine.noDoc);
                  const expectedPlate = normPlateServer(refLine.vehicle_plate_number || refLine.noPlat);
                  const expectedSupplier = normUpperTextServer(refLine.supplier);
                  const expectedSku = normSku(refLine.sku);
                  const actualNoDoc = normUpperTextServer(rawUpsert.noDoc);
                  const actualSku = normSku(rawUpsert.sku);
                  const actualPlate = normPlateServer(rawUpsert.vehicle_plate_number || rawUpsert.noPlat);
                  const actualSupplier = normUpperTextServer(rawUpsert.supplier);
                  const actualPo = normUpperTextServer(rawUpsert.poNumber || rawUpsert.po_delivery_number);
                  const expectedArrivalId = txFieldNorm(refLine.arrivalId);
                  const qtyNum = Number(rawUpsert.qty);
                  if (!Number.isFinite(qtyNum) || qtyNum <= 0) {
                    return {
                      ok: false,
                      status: 400,
                      error: 'Qty aktual penerimaan harus lebih dari 0.',
                    };
                  }
                  if (
                    actualSku !== expectedSku ||
                    actualNoDoc !== expectedNoDoc ||
                    (actualPlate && expectedPlate && actualPlate !== expectedPlate) ||
                    (actualSupplier && expectedSupplier && actualSupplier !== expectedSupplier) ||
                    (actualPo && expectedPo && actualPo !== expectedPo) ||
                    (refArrivalId && expectedArrivalId && refArrivalId !== expectedArrivalId)
                  ) {
                    return {
                      ok: false,
                      status: 403,
                      error: 'Stockkeeper tidak berwenang mengubah data dokumen Surat Jalan atau Qty dokumen asli.',
                    };
                  }
                } else if (refArrivalId && !activeArrivalIds.has(refArrivalId)) {
                  return {
                    ok: false,
                    status: 400,
                    error: 'Referensi kedatangan mobil tidak ditemukan.',
                  };
                }
              }
            } else {
              if (colKey === 'masuk' && prevItem.ancanthoDone === true) {
                return {
                  ok: false,
                  status: 403,
                  error: 'Stockkeeper tidak dapat mengubah transaksi Barang Masuk yang sudah disetujui Admin.',
                };
              }
              const isLinkedToArrival = Boolean(txFieldNorm(prevItem.inboundLineId));
              for (const field of ADMIN_TX_FIELDS) {
                if (
                  field === 'noDoc' &&
                  colKey === 'masuk' &&
                  prevItem.ancanthoDone !== true &&
                  !isLinkedToArrival &&
                  typeof rawUpsert.noDoc === 'string' &&
                  rawUpsert.noDoc.length <= 128
                ) {
                  continue;
                }
                if (
                  (field === 'vehicle_plate_number' || field === 'noPlat') &&
                  colKey === 'masuk' &&
                  prevItem.ancanthoDone !== true &&
                  !isLinkedToArrival &&
                  typeof rawUpsert[field] === 'string' &&
                  rawUpsert[field].trim().length > 0 &&
                  rawUpsert[field].trim().length <= 64
                ) {
                  continue;
                }
                if (txFieldNorm(rawUpsert[field]) !== txFieldNorm(prevItem[field])) {
                  return {
                    ok: false,
                    status: 403,
                    error: `Stockkeeper tidak berwenang mengubah kolom dokumen/approval admin (${field}).`,
                  };
                }
              }
            }
          }
        }
      }
    }
  }

  return { ok: true };
}

function getClientKey(req: Request): string {
  const realIp = typeof req.headers['x-real-ip'] === 'string' ? req.headers['x-real-ip'].trim() : '';
  return req.ip || realIp || req.socket?.remoteAddress || 'unknown';
}

function pruneFailedAttempts(now: number): void {
  for (const [k, entry] of failedAttempts.entries()) {
    if (now > entry.resetAt) {
      failedAttempts.delete(k);
    }
  }
  while (failedAttempts.size >= MAX_RATE_ENTRIES) {
    const oldestKey = failedAttempts.keys().next().value;
    if (oldestKey === undefined) break;
    failedAttempts.delete(oldestKey);
  }
}

function isRateLimited(key: string): boolean {
  const now = Date.now();
  const entry = failedAttempts.get(key);
  if (!entry) return false;
  if (now > entry.resetAt) {
    failedAttempts.delete(key);
    return false;
  }
  return entry.count >= MAX_ATTEMPTS;
}

function recordFailure(key: string): void {
  const now = Date.now();
  const entry = failedAttempts.get(key);
  if (!entry || now > entry.resetAt) {
    if (failedAttempts.size >= MAX_RATE_ENTRIES) {
      pruneFailedAttempts(now);
    }
    failedAttempts.set(key, { count: 1, resetAt: now + RATE_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

function clearFailures(key: string): void {
  failedAttempts.delete(key);
}

const setupPinSchema = z.object({
  superAdminPin: z.string().trim().min(4, 'PIN Super Admin minimal 4 karakter').max(24),
  adminPin: z.string().trim().min(4, 'PIN Admin minimal 4 karakter').max(24),
  currentSuperAdminPin: z.string().trim().max(24).optional(),
});

const verifyPinSchema = z.object({
  targetRole: z.enum(['admin', 'super_admin']),
  pin: z.string().trim().min(1).max(24),
});

const appAuthCredsSchema = z.object({
  email: z.string().trim().email('Format email tidak valid').max(254),
  password: z.string().min(6, 'Password minimal 6 karakter').max(128),
  rememberDevice: z.boolean().optional().default(true),
});

const appLoginSchema = z.object({
  email: z.string().trim().email('Format email tidak valid').max(254),
  password: z.string().min(1, 'Password wajib diisi').max(128),
  rememberDevice: z.boolean().optional().default(true),
});

const upsertOperatorSchema = z.object({
  email: z.string().trim().email('Format email tidak valid').max(254),
  name: z.string().trim().max(80).optional().default(''),
  password: z.string().min(6, 'Password minimal 6 karakter').max(128),
});

const deleteOperatorSchema = z.object({
  email: z.string().trim().email('Format email tidak valid').max(254),
});

const warehouseMetaSchema = z.object({
  id: z.string().trim().min(1).max(64),
  nama: z.string().trim().min(1).max(120),
  legacy: z.boolean().optional(),
});

const saveWarehouseStateSchema = z.object({
  mode: z.literal('full').optional(),
  baseRevision: z.number().int().min(0),
  warehousesMeta: z.array(warehouseMetaSchema).min(1).max(50),
  warehouses: z.record(z.string().trim().min(1).max(64), z.record(z.string(), z.unknown())),
  forceOverwrite: z.boolean().optional(),
  clientMutationId: z.string().trim().min(8).max(120).optional(),
});

const collectionPatchSchema = z.object({
  upserts: z.array(z.unknown()).optional(),
  removes: z.array(z.string().max(512)).optional(),
});

const warehousePatchSchema = z.object({
  collections: z.record(z.string().trim().min(1).max(64), collectionPatchSchema).optional(),
  metaMaps: z.record(z.string().trim().min(1).max(64), z.record(z.string(), z.unknown())).optional(),
  scalars: z.record(z.string().trim().min(1).max(64), z.unknown()).optional(),
});

const warehouseDeltaSchema = z.object({
  warehousesMeta: z.array(warehouseMetaSchema).min(1).max(50).optional(),
  removedWarehouses: z.array(z.string().trim().min(1).max(64)).optional(),
  warehouses: z.record(z.string().trim().min(1).max(64), warehousePatchSchema).optional(),
});

const saveWarehouseStateDeltaSchema = z.object({
  mode: z.literal('delta'),
  baseRevision: z.number().int().min(0),
  delta: warehouseDeltaSchema,
  forceOverwrite: z.boolean().optional(),
  clientMutationId: z.string().trim().min(8).max(120).optional(),
});

const saveWarehouseStateBodySchema = z.union([saveWarehouseStateDeltaSchema, saveWarehouseStateSchema]);

const auditLogsQuerySchema = z.object({
  warehouseId: z.string().trim().max(64).optional(),
  offset: z.coerce.number().int().min(0).max(5000).optional().default(0),
  limit: z.coerce.number().int().min(1).max(300).optional().default(100),
  module: z.string().trim().max(64).optional(),
  action: z.string().trim().max(64).optional(),
  actor: z.string().trim().max(120).optional(),
  from: z.string().trim().max(20).optional(),
  to: z.string().trim().max(20).optional(),
  q: z.string().trim().max(120).optional(),
});

const STOCK_ACTIVE_FIELD_ALLOWLIST = new Set([
  'key',
  'lok',
  'barcode',
  'sku',
  'nama',
  'kategori',
  'qty',
  'statusKey',
  'statusLabel',
  'statusCls',
  'lastAtMs',
  'lastAtWib',
  'lastBy',
  'exp',
  'expLabel',
  'expBadgeCls',
]);

const ALL_STOCK_SKU_FIELD_ALLOWLIST = new Set([
  'groupKey',
  'sku',
  'barcodes',
  'barcodeDisplay',
  'nama',
  'kategori',
  'totalQty',
  'locationCount',
  'statusKey',
  'statusLabel',
  'statusCls',
  'isInvalidSku',
  'lastAtWib',
  'lastBy',
  'locations',
]);

const stockActiveQuerySchema = z.object({
  warehouseId: z.string().trim().max(64).optional(),
  page: z.coerce.number().int().min(1).max(5000).optional().default(1),
  limit: z.coerce.number().int().min(10).max(200).optional().default(50),
  status: z.enum(['all', 'ada', 'menipis', 'kosong', 'minus']).optional().default('all'),
  category: z.string().trim().max(80).optional().default(''),
  q: z.string().trim().max(120).optional().default(''),
  fields: z.string().trim().max(400).optional(),
});

const allStockQuerySchema = z.object({
  scope: z.enum(['sku', 'matrix']).optional().default('sku'),
  warehouseId: z.string().trim().max(64).optional(),
  page: z.coerce.number().int().min(1).max(5000).optional().default(1),
  limit: z.coerce.number().int().min(10).max(200).optional().default(50),
  status: z.enum(['all', 'ada', 'menipis', 'kosong', 'minus']).optional().default('all'),
  sort: z.enum(['qty_desc', 'qty_asc', 'nama_asc', 'sku_asc']).optional().default('qty_desc'),
  q: z.string().trim().max(120).optional().default(''),
  groupKey: z.string().trim().max(120).optional(),
  includeLocations: z.enum(['0', '1', 'true', 'false']).optional().default('0'),
  fields: z.string().trim().max(400).optional(),
});

const masterMetaQuerySchema = z.object({
  warehouseId: z.string().trim().max(64).optional(),
  include: z.string().trim().max(200).optional(),
});

const csvLineSchema = z.object({
  sku: z.string().max(128).optional().default(''),
  nama: z.string().max(256).optional().default(''),
  sysQty: z.number().finite().optional(),
  stokWms: z.number().finite().optional(),
  physQty: z.number().finite().nullable().optional(),
  stokFisik: z.number().finite().nullable().optional(),
  prevDiff: z.number().finite().nullable().optional(),
  selisihSebelumnya: z.number().finite().nullable().optional(),
});

const csvExportSchema = z.object({
  lines: z.array(csvLineSchema).max(5000),
  tgl: z.string().trim().max(32).optional().default(''),
  warehouseName: z.string().trim().max(120).optional().default('ONLINE WAREHOUSE'),
});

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
    text = "'" + text;
  }
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

const SERVER_WIB_OFFSET_MS = 7 * 60 * 60 * 1000;
const SERVER_MAX_AUDIT_LOGS = 1500;
const SERVER_TX_COLLECTIONS = [
  { key: 'master', modul: 'Master Barang', idField: 'bc' },
  { key: 'masuk', modul: 'Barang Masuk', idField: 'id' },
  { key: 'keluar', modul: 'Barang Keluar', idField: 'id' },
  { key: 'pindah', modul: 'Pindah Lokasi', idField: 'id' },
  { key: 'defect', modul: 'Defect & Expire', idField: 'id' },
  { key: 'batches', modul: 'Batch Expire', idField: 'id' },
  { key: 'cycleCounts', modul: 'Cycle Count', idField: 'id' },
  { key: 'inboundRegister', modul: 'Surat Jalan', idField: 'id' },
] as const;

function pad2Server(n: number): string {
  return String(Math.floor(Math.abs(n))).padStart(2, '0');
}

export function formatServerWibDateTime(ms = Date.now()): string {
  const safeMs = Number.isFinite(ms) ? ms : Date.now();
  const wib = new Date(safeMs + SERVER_WIB_OFFSET_MS);
  const dd = pad2Server(wib.getUTCDate());
  const mm = pad2Server(wib.getUTCMonth() + 1);
  const yyyy = wib.getUTCFullYear();
  const hh = pad2Server(wib.getUTCHours());
  const min = pad2Server(wib.getUTCMinutes());
  const sec = pad2Server(wib.getUTCSeconds());
  return `${dd}/${mm}/${yyyy} ${hh}:${min}:${sec}`;
}

export function todayServerWibISO(ms = Date.now()): string {
  const safeMs = Number.isFinite(ms) ? ms : Date.now();
  const wib = new Date(safeMs + SERVER_WIB_OFFSET_MS);
  const yyyy = wib.getUTCFullYear();
  const mm = pad2Server(wib.getUTCMonth() + 1);
  const dd = pad2Server(wib.getUTCDate());
  return `${yyyy}-${mm}-${dd}`;
}

function buildAuditLogsMetaMap(
  warehouses: Record<string, Record<string, unknown>>,
  returnedCounts?: Record<string, number>
): Record<string, { total: number; returned: number }> {
  const meta: Record<string, { total: number; returned: number }> = {};
  for (const [wid, rawWh] of Object.entries(warehouses || {})) {
    const wh = isPlainObject(rawWh) ? rawWh : {};
    const total = Array.isArray(wh.auditLogs) ? wh.auditLogs.length : 0;
    const returned = returnedCounts && typeof returnedCounts[wid] === 'number' ? returnedCounts[wid] : 0;
    meta[wid] = { total, returned };
  }
  return meta;
}

function redactWarehousesAuditLogs(
  warehouses: Record<string, Record<string, unknown>>
): {
  warehouses: Record<string, Record<string, unknown>>;
  auditLogsMeta: Record<string, { total: number; returned: number }>;
} {
  const out: Record<string, Record<string, unknown>> = {};
  const auditLogsMeta: Record<string, { total: number; returned: number }> = {};
  for (const [wid, rawWh] of Object.entries(warehouses || {})) {
    const wh = isPlainObject(rawWh) ? { ...rawWh } : {};
    const total = Array.isArray(wh.auditLogs) ? wh.auditLogs.length : 0;
    wh.auditLogs = [];
    auditLogsMeta[wid] = { total, returned: 0 };
    out[wid] = wh;
  }
  return { warehouses: out, auditLogsMeta };
}

function parseServerWibTimestampToMs(val: unknown): number {
  if (typeof val !== 'string') return 0;
  const m = /^(\d{2})\/(\d{2})\/(\d{4})\s+(\d{2}):(\d{2}):(\d{2})/.exec(val.trim());
  if (!m) return 0;
  const dd = Number(m[1]);
  const mm = Number(m[2]) - 1;
  const yyyy = Number(m[3]);
  const hh = Number(m[4]);
  const min = Number(m[5]);
  const sec = Number(m[6]);
  return Date.UTC(yyyy, mm, dd, hh, min, sec) - SERVER_WIB_OFFSET_MS;
}

function getAuditEntryMs(lg: Record<string, unknown>): number {
  if (typeof lg.timestamp_ms === 'number' && Number.isFinite(lg.timestamp_ms) && lg.timestamp_ms > 0) {
    return lg.timestamp_ms;
  }
  return parseServerWibTimestampToMs(lg.timestamp_wib);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function stripAuditMetaFields(rec: Record<string, unknown>): Record<string, unknown> {
  const clone: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (
      k === 'tx_at' ||
      k === 'created_at' ||
      k === 'created_by' ||
      k === 'updated_at' ||
      k === 'updated_by' ||
      k === 'deleted_at' ||
      k === 'deleted_by'
    ) {
      continue;
    }
    clone[k] = v;
  }
  return clone;
}

function serverRecordKey(rec: Record<string, unknown>, idField: string, idx: number): string {
  const primary = rec[idField] ?? rec.id ?? rec.bc ?? rec.sku;
  if (typeof primary === 'string' && primary.trim()) return primary.trim();
  if (typeof primary === 'number') return String(primary);
  return `idx_${idx}`;
}

export function stampServerWarehouseState(
  currentWarehouses: Record<string, Record<string, unknown>>,
  incomingWarehouses: Record<string, Record<string, unknown>>,
  actorEmail: string,
  nowMs = Date.now(),
  onlyWarehouseIds?: Set<string> | string[]
): Record<string, Record<string, unknown>> {
  const wibNow = formatServerWibDateTime(nowMs);
  const out: Record<string, Record<string, unknown>> = {};
  const onlySet = onlyWarehouseIds
    ? onlyWarehouseIds instanceof Set
      ? onlyWarehouseIds
      : new Set(onlyWarehouseIds)
    : null;

  for (const [wid, rawNextWh] of Object.entries(incomingWarehouses || {})) {
    if (onlySet && !onlySet.has(wid)) {
      out[wid] = isPlainObject(rawNextWh) ? rawNextWh : {};
      continue;
    }
    const prevWh = isPlainObject(currentWarehouses?.[wid]) ? currentWarehouses[wid] : {};
    const nextWh: Record<string, unknown> = isPlainObject(rawNextWh) ? { ...rawNextWh } : {};
    const hasPrevWarehouseData = Object.keys(prevWh).length > 0;
    const serverLogs: Array<Record<string, unknown>> = [];

    for (const col of SERVER_TX_COLLECTIONS) {
      const prevArr = Array.isArray(prevWh[col.key]) ? (prevWh[col.key] as unknown[]).filter(isPlainObject) : [];
      const nextArr = Array.isArray(nextWh[col.key]) ? (nextWh[col.key] as unknown[]).filter(isPlainObject) : null;
      if (!nextArr) continue;

      const prevMap = new Map<string, Record<string, unknown>>();
      prevArr.forEach((item, idx) => {
        prevMap.set(serverRecordKey(item, col.idField, idx), item);
      });

      const stampedArr = nextArr.map((rawItem, idx) => {
        const key = serverRecordKey(rawItem, col.idField, idx);
        const prevItem = prevMap.get(key);
        const item = { ...rawItem };
        const actor = prevItem
          ? (typeof item.updated_by === 'string' && item.updated_by.trim()) || actorEmail
          : (typeof item.updated_by === 'string' && item.updated_by.trim()) ||
            (typeof item.created_by === 'string' && item.created_by.trim()) ||
            actorEmail;

        const label =
          (typeof item.sku === 'string' && item.sku.trim()) ||
          (typeof item.nama === 'string' && item.nama.trim()) ||
          (typeof item.noDoc === 'string' && item.noDoc.trim()) ||
          key;

        if (!prevItem) {
          const createdBy =
            (typeof item.created_by === 'string' && item.created_by.trim()) || actor;
          const createdAt = hasPrevWarehouseData
            ? wibNow
            : (typeof item.created_at === 'string' && item.created_at.trim()) || wibNow;
          const txAt =
            (typeof item.tx_at === 'string' && item.tx_at.trim()) || createdAt;
          item.tx_at = txAt;
          item.created_at = createdAt;
          item.created_by = createdBy;
          item.updated_at = hasPrevWarehouseData
            ? wibNow
            : (typeof item.updated_at === 'string' && item.updated_at.trim()) || createdAt;
          item.updated_by =
            (typeof item.updated_by === 'string' && item.updated_by.trim()) || createdBy;
          if (item.deleted_at) {
            item.deleted_at = wibNow;
            item.deleted_by =
              (typeof item.deleted_by === 'string' && item.deleted_by.trim()) || actor;
          }
          if (hasPrevWarehouseData) {
            serverLogs.push({
              id: `srv_${nowMs}_${Math.random().toString(36).slice(2, 7)}`,
              warehouseId: wid,
              module: col.modul,
              action: 'CREATE',
              entityId: key,
              entityLabel: label,
              summary: `[Server] Menambahkan ${col.modul}: ${label}`,
              actor: createdBy,
              role: 'operator',
              timestamp_wib: wibNow,
              timestamp_ms: nowMs,
              source: 'server',
              before: null,
              after: { ...item },
            });
          }
          return item;
        }

        // Existing record: preserve immutable created_at, created_by, tx_at
        const preservedCreatedAt =
          (typeof prevItem.created_at === 'string' && prevItem.created_at.trim()) ||
          (typeof item.created_at === 'string' && item.created_at.trim()) ||
          wibNow;
        const preservedCreatedBy =
          (typeof prevItem.created_by === 'string' && prevItem.created_by.trim()) ||
          (typeof item.created_by === 'string' && item.created_by.trim()) ||
          actorEmail;
        const preservedTxAt =
          (typeof prevItem.tx_at === 'string' && prevItem.tx_at.trim()) ||
          (typeof item.tx_at === 'string' && item.tx_at.trim()) ||
          preservedCreatedAt;

        item.tx_at = preservedTxAt;
        item.created_at = preservedCreatedAt;
        item.created_by = preservedCreatedBy;

        const wasDeleted = Boolean(prevItem.deleted_at);
        const isDeleted = Boolean(item.deleted_at);
        const payloadChanged =
          stableStringify(stripAuditMetaFields(prevItem)) !== stableStringify(stripAuditMetaFields(item));

        if (!wasDeleted && isDeleted) {
          item.deleted_at = wibNow;
          item.deleted_by =
            (typeof item.deleted_by === 'string' && item.deleted_by.trim()) || actor;
          item.updated_at = wibNow;
          item.updated_by = actor;
          serverLogs.push({
            id: `srv_${nowMs}_${Math.random().toString(36).slice(2, 7)}`,
            warehouseId: wid,
            module: col.modul,
            action: 'SOFT_DELETE',
            entityId: key,
            entityLabel: label,
            summary: `[Server] Menghapus ${col.modul}: ${label}`,
            actor: item.deleted_by as string,
            role: 'operator',
            timestamp_wib: wibNow,
            timestamp_ms: nowMs,
            source: 'server',
            before: { ...prevItem },
            after: { ...item },
          });
        } else if (wasDeleted && !isDeleted) {
          delete item.deleted_at;
          delete item.deleted_by;
          item.updated_at = wibNow;
          item.updated_by = actor;
          serverLogs.push({
            id: `srv_${nowMs}_${Math.random().toString(36).slice(2, 7)}`,
            warehouseId: wid,
            module: col.modul,
            action: 'RESTORE',
            entityId: key,
            entityLabel: label,
            summary: `[Server] Memulihkan ${col.modul}: ${label}`,
            actor,
            role: 'operator',
            timestamp_wib: wibNow,
            timestamp_ms: nowMs,
            source: 'server',
            before: { ...prevItem },
            after: { ...item },
          });
        } else if (payloadChanged) {
          item.updated_at = wibNow;
          item.updated_by = actor;
          if (wasDeleted && isDeleted) {
            item.deleted_at = prevItem.deleted_at;
            item.deleted_by = prevItem.deleted_by;
          }
          serverLogs.push({
            id: `srv_${nowMs}_${Math.random().toString(36).slice(2, 7)}`,
            warehouseId: wid,
            module: col.modul,
            action: 'UPDATE',
            entityId: key,
            entityLabel: label,
            summary: `[Server] Memperbarui ${col.modul}: ${label}`,
            actor,
            role: 'operator',
            timestamp_wib: wibNow,
            timestamp_ms: nowMs,
            source: 'server',
            before: { ...prevItem },
            after: { ...item },
          });
        } else {
          item.updated_at =
            (typeof prevItem.updated_at === 'string' && prevItem.updated_at.trim()) ||
            (typeof item.updated_at === 'string' && item.updated_at.trim()) ||
            preservedCreatedAt;
          item.updated_by =
            (typeof prevItem.updated_by === 'string' && prevItem.updated_by.trim()) ||
            (typeof item.updated_by === 'string' && item.updated_by.trim()) ||
            preservedCreatedBy;
          if (wasDeleted && isDeleted) {
            item.deleted_at = prevItem.deleted_at;
            item.deleted_by = prevItem.deleted_by;
          }
        }

        return item;
      });

      nextWh[col.key] = stampedArr;
    }

    // Merge / preserve auditLogs (append-only protection, newest-first order, cap at 1500)
    const prevLogs = Array.isArray(prevWh.auditLogs)
      ? (prevWh.auditLogs as unknown[]).filter(isPlainObject)
      : [];
    const incomingLogs = Array.isArray(nextWh.auditLogs)
      ? (nextWh.auditLogs as unknown[]).filter(isPlainObject)
      : [];
    const mergedMap = new Map<string, { item: Record<string, unknown>; seq: number }>();
    const clientCoveredKeys = new Set<string>();
    const prevLogIds = new Set<string>();

    const prevLen = prevLogs.length;
    prevLogs.forEach((lg, idx) => {
      const id = typeof lg.id === 'string' && lg.id.trim() ? lg.id.trim() : '';
      if (id) {
        mergedMap.set(id, { item: lg, seq: prevLen - idx });
        prevLogIds.add(id);
      }
    });

    const incLen = incomingLogs.length;
    incomingLogs.forEach((lg, idx) => {
      const id = typeof lg.id === 'string' && lg.id.trim() ? lg.id.trim() : '';
      if (!id) return;
      const existing = mergedMap.get(id);
      const stamped = {
        ...lg,
        timestamp_wib:
          (typeof lg.timestamp_wib === 'string' && lg.timestamp_wib.trim()) || wibNow,
        timestamp_ms:
          typeof lg.timestamp_ms === 'number' && Number.isFinite(lg.timestamp_ms) ? lg.timestamp_ms : nowMs,
        actor: (typeof lg.actor === 'string' && lg.actor.trim()) || actorEmail,
      };
      const seq = existing ? existing.seq : prevLen + 100000 + (incLen - idx);
      mergedMap.set(id, { item: stamped, seq });
      if (!prevLogIds.has(id) && typeof lg.entityId === 'string' && typeof lg.module === 'string') {
        clientCoveredKeys.add(`${lg.module}::${lg.entityId}`);
      }
    });

    const srvLen = serverLogs.length;
    serverLogs.forEach((lg, idx) => {
      const id = typeof lg.id === 'string' ? lg.id : '';
      const coverKey = `${String(lg.module || '')}::${String(lg.entityId || '')}`;
      if (id && !clientCoveredKeys.has(coverKey)) {
        mergedMap.set(id, { item: lg, seq: prevLen + 200000 + (srvLen - idx) });
      }
    });

    if (mergedMap.size > 0) {
      const combined = Array.from(mergedMap.values());
      combined.sort((a, b) => {
        const am = getAuditEntryMs(a.item);
        const bm = getAuditEntryMs(b.item);
        if (bm !== am) return bm - am;
        return b.seq - a.seq;
      });
      nextWh.auditLogs = combined.slice(0, SERVER_MAX_AUDIT_LOGS).map((x) => x.item);
    }

    out[wid] = nextWh;
  }

  return out;
}

export interface CreateAppOptions {
  now?: () => number;
}

export function createApp(options?: CreateAppOptions) {
  const getNowMs = options?.now || (() => Date.now());
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(express.json({ limit: '4mb' }));

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-Server-Time', String(Date.now()));

    const acceptEnc = String(req.headers['accept-encoding'] || '').toLowerCase();
    if (/\bgzip\b/.test(acceptEnc)) {
      const origSend = res.send.bind(res);
      res.send = ((body?: unknown) => {
        if (
          res.headersSent ||
          res.statusCode === 204 ||
          res.statusCode === 304 ||
          res.getHeader('Content-Encoding')
        ) {
          return origSend(body);
        }
        const contentType = String(res.getHeader('Content-Type') || '');
        if (!contentType || !/(json|text|javascript|csv|xml|svg)/i.test(contentType)) {
          return origSend(body);
        }
        let buf: Buffer | null = null;
        if (typeof body === 'string') {
          buf = Buffer.from(body, 'utf8');
        } else if (Buffer.isBuffer(body)) {
          buf = body;
        }
        if (!buf || buf.length < 2048) {
          return origSend(body);
        }
        // Level 2 gzip cuts Fluid Active CPU ~4x vs level 6 while preserving ~95% JSON compression ratio for FOT.
        const gz = zlib.gzipSync(buf, { level: 2 });
        if (gz.length >= buf.length) {
          return origSend(body);
        }
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Vary', 'Accept-Encoding');
        res.removeHeader('Content-Length');
        return origSend(gz);
      }) as Response['send'];
    }
    next();
  });

  app.get(
    '/api/health',
    asyncHandler(async (_req: Request, res: Response) => {
      const [storedAuth, storedPins] = await Promise.all([readStoredAuth(), readStoredPins()]);
      const missingEnvVars = getMissingProductionEnvVars({
        hasStoredAuth: Boolean(storedAuth),
        hasStoredPins: Boolean(storedPins),
      });
      res.json({
        ok: true,
        timestamp: new Date(getNowMs()).toISOString(),
        storageMode: getStorageMode(),
        hasSessionSecret: hasStrongSessionSecret(),
        productionEnvReady: missingEnvVars.length === 0,
        missingEnvVars,
      });
    })
  );

  app.get(
    '/api/auth/status',
    asyncHandler(async (req: Request, res: Response) => {
      const [accounts, storedAuth, storedPins, secret] = await Promise.all([
        getConfiguredAccountsInfo(),
        readStoredAuth(),
        readStoredPins(),
        getSessionSecretAsync(),
      ]);
      const missingEnvVars = getMissingProductionEnvVars({
        hasStoredAuth: Boolean(storedAuth),
        hasStoredPins: Boolean(storedPins),
      });
      const rawSession = extractValidAppAuthSession(req, secret);
      const session = isSessionActiveForAccounts(rawSession, accounts);

      let refreshedToken: string | null = null;
      const rememberDevice = session ? session.remember !== false : true;
      if (session && rememberDevice) {
        const shouldRenew = session.remember === undefined || getNowMs() - session.iat > SLIDING_RENEWAL_INTERVAL_MS;
        if (shouldRenew) {
          const pwv = accounts.activeVersions.get(session.sub.toLowerCase()) || '';
          const issued = issueAppAuthToken(session.sub, session.role, secret, true, pwv);
          refreshedToken = issued.token;
          setAuthCookie(res, req, issued.token, true);
        }
      }

      res.setHeader('Cache-Control', 'no-store');
      res.json({
        configured: accounts.configured,
        envManaged: accounts.envManaged,
        authenticated: Boolean(session),
        email: session?.sub ?? null,
        role: session?.role ?? null,
        rememberDevice,
        token: refreshedToken,
        storageMode: getStorageMode(),
        hasSessionSecret: hasStrongSessionSecret(),
        productionEnvReady: missingEnvVars.length === 0,
        missingEnvVars,
      });
    })
  );

  app.post(
    '/api/auth/setup',
    asyncHandler(async (req: Request, res: Response) => {
      if (!isOriginSafeForCookieMutation(req)) {
        res.status(403).json({ error: 'Permintaan lintas origin tidak diizinkan.' });
        return;
      }

      if (isStrictProductionMode() && !hasPostgresConfig() && !getKvConfig()) {
        res.status(503).json({
          error: 'Konfigurasi penyimpanan production (PostgreSQL) belum tersedia.',
        });
        return;
      }

      const envAuth = getEnvAuth();
      if (envAuth) {
        res.status(409).json({
          error: 'Akun login dikelola melalui environment variable server (APP_LOGIN_EMAIL & APP_LOGIN_PASSWORD).',
          envManaged: true,
        });
        return;
      }

      if (isStrictProductionMode() && process.env.ALLOW_BOOTSTRAP_SETUP !== '1') {
        const missingEnvVars = getMissingProductionEnvVars({ forBootstrap: true });
        res.status(403).json({
          error:
            missingEnvVars.length > 0
              ? `Pendaftaran awal dinonaktifkan di production. Lengkapi environment variable: ${missingEnvVars.join(', ')}`
              : 'Pendaftaran akun bootstrap dinonaktifkan di environment production.',
          missingEnvVars,
        });
        return;
      }

      const setupRateKey = `${getClientKey(req)}:app_setup`;
      if (isRateLimited(setupRateKey)) {
        res.status(429).json({
          error: 'Terlalu banyak percobaan setup gagal. Tunggu 5 menit sebelum mencoba lagi.',
        });
        return;
      }

      const parsed = appAuthCredsSchema.safeParse(req.body);
      if (!parsed.success) {
        recordFailure(setupRateKey);
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Email atau password tidak valid.' });
        return;
      }

      const emailLower = parsed.data.email.trim().toLowerCase();
      const passwordHash = hashSecret(parsed.data.password);
      const claimed = await writeStoredAuthIfAbsent({
        email: emailLower,
        passwordHash,
        updatedAt: new Date(getNowMs()).toISOString(),
      });
      if (!claimed) {
        recordFailure(setupRateKey);
        res.status(409).json({ error: 'Akun login awal sudah dibuat. Silakan langsung masuk.' });
        return;
      }

      clearFailures(setupRateKey);
      const secret = await getSessionSecretAsync();
      const rememberDevice = parsed.data.rememberDevice !== false;
      const issued = issueAppAuthToken(emailLower, 'stockkeeper', secret, rememberDevice, computePasswordVersion(passwordHash));
      setAuthCookie(res, req, issued.token, rememberDevice);
      res.json(issued);
    })
  );

  app.post(
    '/api/auth/login',
    asyncHandler(async (req: Request, res: Response) => {
      if (!isOriginSafeForCookieMutation(req)) {
        res.status(403).json({ error: 'Permintaan lintas origin tidak diizinkan.' });
        return;
      }

      const parsed = appLoginSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Email atau password tidak valid.' });
        return;
      }

      const rateKey = `${getClientKey(req)}:app_login`;
      if (isRateLimited(rateKey)) {
        res.status(429).json({
          error: 'Terlalu banyak percobaan login gagal. Tunggu 5 menit sebelum mencoba lagi.',
        });
        return;
      }

      const emailLower = parsed.data.email.trim().toLowerCase();
      const password = parsed.data.password;

      const envAuth = getEnvAuth();
      const envUsers = getEnvUsers();
      const storedAuth = await readStoredAuth();
      const operatorUsers = await readOperatorUsers();

      const hasAnyAccount = Boolean(envAuth || envUsers.length > 0 || storedAuth || operatorUsers.length > 0);
      if (!hasAnyAccount) {
        res.status(400).json({
          needsSetup: true,
          error: 'Akun login belum dikonfigurasi. Silakan buat akun login awal terlebih dahulu.',
        });
        return;
      }

      let matchedEmail: string | null = null;
      let matchedPwv = '';

      if (envAuth && verifyPlainSecret(emailLower, envAuth.email) && verifyPlainSecret(password, envAuth.password)) {
        matchedEmail = envAuth.email;
        matchedPwv = computePasswordVersion(envAuth.password);
      }

      if (!matchedEmail) {
        for (const u of envUsers) {
          if (verifyPlainSecret(emailLower, u.email) && verifyPlainSecret(password, u.password)) {
            matchedEmail = u.email;
            matchedPwv = computePasswordVersion(u.password);
            break;
          }
        }
      }

      if (
        !matchedEmail &&
        storedAuth &&
        verifyPlainSecret(emailLower, storedAuth.email) &&
        verifySecretHash(password, storedAuth.passwordHash)
      ) {
        matchedEmail = storedAuth.email;
        matchedPwv = computePasswordVersion(storedAuth.passwordHash);
      }

      if (!matchedEmail) {
        for (const u of operatorUsers) {
          if (verifyPlainSecret(emailLower, u.email) && verifySecretHash(password, u.passwordHash)) {
            matchedEmail = u.email;
            matchedPwv = computePasswordVersion(u.passwordHash);
            break;
          }
        }
      }

      if (!matchedEmail) {
        recordFailure(rateKey);
        res.status(401).json({ error: 'Email atau password salah.' });
        return;
      }

      clearFailures(rateKey);
      const secret = await getSessionSecretAsync();
      const rememberDevice = parsed.data.rememberDevice !== false;
      const issued = issueAppAuthToken(matchedEmail, 'stockkeeper', secret, rememberDevice, matchedPwv);
      setAuthCookie(res, req, issued.token, rememberDevice);
      res.json(issued);
    })
  );

  app.post('/api/auth/logout', (req: Request, res: Response) => {
    if (!isOriginSafeForCookieMutation(req)) {
      res.status(403).json({ error: 'Permintaan lintas origin tidak diizinkan.' });
      return;
    }
    clearAuthCookie(res, req);
    res.json({ ok: true });
  });

  app.get(
    '/api/auth/users',
    asyncHandler(async (req: Request, res: Response) => {
      const [authState, secret] = await Promise.all([getAppAuthSessionIfAllowed(req), getSessionSecretAsync()]);
      if (!authState.satisfied) {
        res.status(401).json({ error: 'Silakan masuk dengan email dan password terlebih dahulu.' });
        return;
      }
      const pinSession = verifySessionToken(extractPinToken(req), secret, authState.session?.sub);
      if (!pinSession || pinSession.role !== 'super_admin') {
        res.status(403).json({ error: 'Hanya Super Admin yang dapat mengelola daftar akun operator.' });
        return;
      }

      const envAuth = getEnvAuth();
      const envUsers = getEnvUsers();
      const primaryStored = await readStoredAuth();
      const operatorUsers = await readOperatorUsers();

      res.json({
        storageMode: getStorageMode(),
        primaryEmail: envAuth?.email || primaryStored?.email || null,
        primarySource: envAuth ? 'env' : primaryStored ? 'stored' : null,
        envUsers: envUsers.map((u) => ({ email: u.email, name: u.name, source: 'env' })),
        users: operatorUsers.map((u) => ({
          email: u.email,
          name: u.name,
          createdAt: u.createdAt,
          updatedAt: u.updatedAt,
          source: 'stored',
        })),
      });
    })
  );

  app.post(
    '/api/auth/users',
    asyncHandler(async (req: Request, res: Response) => {
      const [authState, secret] = await Promise.all([getAppAuthSessionIfAllowed(req), getSessionSecretAsync()]);
      if (!authState.satisfied) {
        res.status(401).json({ error: 'Silakan masuk dengan email dan password terlebih dahulu.' });
        return;
      }
      const pinSession = verifySessionToken(extractPinToken(req), secret, authState.session?.sub);
      if (!pinSession || pinSession.role !== 'super_admin') {
        res.status(403).json({ error: 'Hanya Super Admin yang dapat menambah atau memperbarui akun operator.' });
        return;
      }

      const parsed = upsertOperatorSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Data akun operator tidak valid.' });
        return;
      }

      const emailLower = parsed.data.email.trim().toLowerCase();
      const envAuth = getEnvAuth();
      const envUsers = getEnvUsers();
      const primaryStored = await readStoredAuth();

      if (
        (envAuth && envAuth.email === emailLower) ||
        envUsers.some((u) => u.email === emailLower) ||
        (primaryStored && primaryStored.email === emailLower)
      ) {
        res.status(409).json({ error: 'Email tersebut sudah terdaftar sebagai akun utama atau akun environment.' });
        return;
      }

      const current = await readOperatorUsers();
      const now = new Date().toISOString();
      const existingIdx = current.findIndex((u) => u.email === emailLower);
      if (existingIdx >= 0) {
        current[existingIdx] = {
          ...current[existingIdx],
          name: parsed.data.name.trim() || current[existingIdx].name || emailLower.split('@')[0],
          passwordHash: hashSecret(parsed.data.password),
          updatedAt: now,
        };
      } else {
        if (current.length >= 100) {
          res.status(400).json({ error: 'Batas maksimal 100 akun operator tercapai.' });
          return;
        }
        current.push({
          email: emailLower,
          name: parsed.data.name.trim() || emailLower.split('@')[0],
          passwordHash: hashSecret(parsed.data.password),
          createdAt: now,
          updatedAt: now,
        });
      }

      await writeOperatorUsers(current);
      res.json({
        ok: true,
        storageMode: getStorageMode(),
        users: current.map((u) => ({
          email: u.email,
          name: u.name,
          createdAt: u.createdAt,
          updatedAt: u.updatedAt,
          source: 'stored',
        })),
      });
    })
  );

  app.delete(
    '/api/auth/users',
    asyncHandler(async (req: Request, res: Response) => {
      const [authState, secret] = await Promise.all([getAppAuthSessionIfAllowed(req), getSessionSecretAsync()]);
      if (!authState.satisfied) {
        res.status(401).json({ error: 'Silakan masuk dengan email dan password terlebih dahulu.' });
        return;
      }
      const pinSession = verifySessionToken(extractPinToken(req), secret, authState.session?.sub);
      if (!pinSession || pinSession.role !== 'super_admin') {
        res.status(403).json({ error: 'Hanya Super Admin yang dapat menghapus akun operator.' });
        return;
      }

      const parsed = deleteOperatorSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Email akun yang ingin dihapus tidak valid.' });
        return;
      }

      const emailLower = parsed.data.email.trim().toLowerCase();
      const current = await readOperatorUsers();
      const next = current.filter((u) => u.email !== emailLower);
      if (next.length === current.length) {
        res.status(404).json({ error: 'Akun operator tidak ditemukan.' });
        return;
      }

      await writeOperatorUsers(next);
      res.json({
        ok: true,
        storageMode: getStorageMode(),
        users: next.map((u) => ({
          email: u.email,
          name: u.name,
          createdAt: u.createdAt,
          updatedAt: u.updatedAt,
          source: 'stored',
        })),
      });
    })
  );

  app.get(
    '/api/pin/status',
    asyncHandler(async (req: Request, res: Response) => {
      const authState = await getAppAuthSessionIfAllowed(req);
      if (!authState.satisfied) {
        res.status(401).json({ error: 'Silakan masuk dengan email dan password terlebih dahulu.' });
        return;
      }
      const envPins = getEnvPins();
      const [stored, secret] = await Promise.all([
        readStoredPins(),
        getSessionSecretAsync(),
      ]);
      const token = extractPinToken(req);
      const session = verifySessionToken(token, secret, authState.session?.sub);
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        configured: Boolean(envPins || stored),
        envManaged: Boolean(envPins),
        hasAdminPin: Boolean(envPins || stored?.adminHash),
        hasSuperAdminPin: Boolean(envPins || stored?.superAdminHash),
        sessionValid: Boolean(session),
        sessionRole: session?.role ?? null,
      });
    })
  );

  app.post(
    '/api/pin/setup',
    asyncHandler(async (req: Request, res: Response) => {
      const [authState, secret] = await Promise.all([getAppAuthSessionIfAllowed(req), getSessionSecretAsync()]);
      if (!authState.satisfied) {
        res.status(401).json({ error: 'Silakan masuk dengan email dan password terlebih dahulu.' });
        return;
      }

      if (isStrictProductionMode() && !hasPostgresConfig() && !getKvConfig()) {
        res.status(503).json({
          error: 'Konfigurasi penyimpanan production (PostgreSQL) belum tersedia.',
        });
        return;
      }

      const envPins = getEnvPins();
      if (envPins) {
        res.status(409).json({
          error: 'PIN dikelola melalui environment variable server (ADMIN_BACKUP_PIN & SUPER_ADMIN_BACKUP_PIN).',
          envManaged: true,
        });
        return;
      }

      const existing = await readStoredPins();
      if (!existing && isStrictProductionMode() && process.env.ALLOW_BOOTSTRAP_SETUP !== '1') {
        res.status(403).json({
          error: 'Pengaturan PIN awal secara terbuka dinonaktifkan di production. Konfigurasikan ADMIN_BACKUP_PIN & SUPER_ADMIN_BACKUP_PIN.',
        });
        return;
      }

      const parsed = setupPinSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Format PIN tidak valid.' });
        return;
      }

      const { superAdminPin, adminPin, currentSuperAdminPin } = parsed.data;
      if (superAdminPin === adminPin) {
        res.status(400).json({ error: 'PIN Super Admin dan PIN Admin tidak boleh sama.' });
        return;
      }

      if (existing) {
        const pinSetupRateKey = `${getClientKey(req)}:pin_setup`;
        if (isRateLimited(pinSetupRateKey)) {
          res.status(429).json({
            error: 'Terlalu banyak percobaan PIN salah. Tunggu 5 menit sebelum mencoba lagi.',
          });
          return;
        }
        const token = extractPinToken(req);
        const session = verifySessionToken(token, secret, authState.session?.sub);
        const hasValidSession = session?.role === 'super_admin';
        const hasValidCurrentPin =
          typeof currentSuperAdminPin === 'string' &&
          currentSuperAdminPin.length > 0 &&
          verifySecretHash(currentSuperAdminPin, existing.superAdminHash);

        if (!hasValidSession && !hasValidCurrentPin) {
          recordFailure(pinSetupRateKey);
          res.status(403).json({
            error: 'Masukkan PIN Super Admin lama atau aktifkan sesi Super Admin terlebih dahulu.',
          });
          return;
        }
        clearFailures(pinSetupRateKey);
      }

      const nextPinRecord: StoredPinRecord = {
        adminHash: hashSecret(adminPin),
        superAdminHash: hashSecret(superAdminPin),
        updatedAt: new Date(getNowMs()).toISOString(),
      };

      if (!existing) {
        const claimed = await writeStoredPinsIfAbsent(nextPinRecord);
        if (!claimed) {
          res.status(409).json({
            error: 'PIN sudah diatur oleh pengguna lain secara bersamaan. Masukkan PIN Super Admin yang aktif.',
          });
          return;
        }
      } else {
        await writeStoredPins(nextPinRecord);
      }

      const issued = issueSessionToken('super_admin', secret, authState.session?.sub || '');
      res.json(issued);
    })
  );

  app.post(
    '/api/pin/verify',
    asyncHandler(async (req: Request, res: Response) => {
      const [authState, secret] = await Promise.all([getAppAuthSessionIfAllowed(req), getSessionSecretAsync()]);
      if (!authState.satisfied) {
        res.status(401).json({ error: 'Silakan masuk dengan email dan password terlebih dahulu.' });
        return;
      }

      const parsed = verifyPinSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Permintaan verifikasi PIN tidak valid.' });
        return;
      }

      const { targetRole, pin } = parsed.data;
      const rateKey = `${getClientKey(req)}:${targetRole}`;
      if (isRateLimited(rateKey)) {
        res.status(429).json({
          error: 'Terlalu banyak percobaan PIN gagal. Tunggu 5 menit sebelum mencoba lagi.',
        });
        return;
      }

      const envPins = getEnvPins();
      if (envPins) {
        const ok =
          targetRole === 'super_admin'
            ? verifyPlainSecret(pin, envPins.superAdminPin)
            : verifyPlainSecret(pin, envPins.adminPin) || verifyPlainSecret(pin, envPins.superAdminPin);

        if (!ok) {
          recordFailure(rateKey);
          res.status(401).json({ error: 'PIN tidak sesuai.' });
          return;
        }

        clearFailures(rateKey);
        res.json(issueSessionToken(targetRole, secret, authState.session?.sub || ''));
        return;
      }

      const stored = await readStoredPins();
      if (!stored) {
        res.status(400).json({
          needsSetup: true,
          error: 'PIN cadangan belum diatur. Silakan lakukan pengaturan PIN awal.',
        });
        return;
      }

      const ok =
        targetRole === 'super_admin'
          ? verifySecretHash(pin, stored.superAdminHash)
          : verifySecretHash(pin, stored.adminHash) || verifySecretHash(pin, stored.superAdminHash);

      if (!ok) {
        recordFailure(rateKey);
        res.status(401).json({ error: 'PIN tidak sesuai.' });
        return;
      }

      clearFailures(rateKey);
      res.json(issueSessionToken(targetRole, secret, authState.session?.sub || ''));
    })
  );

  // A short-lived, read-only channel exposes only the shared revision.
  // Keep authenticated warehouse responses out of the shared CDN cache.
  function revisionChannel(secret: Buffer, day: number) {
    return crypto.createHmac('sha256', secret).update('warehouse-revision/' + day).digest('hex');
  }
  app.get('/api/warehouse/live/:channel', asyncHandler(async (req, res) => {
    const secret = await getSessionSecretAsync();
    const day = Math.floor(Date.now() / 86400000);
    if (![day, day - 1].some(d => req.params.channel === revisionChannel(secret, d))) {
      res.sendStatus(404);
      return;
    }
    await streamRevisions(res, async () => (await readSharedWarehouseMeta())?.revision ?? 0);
  }));

  app.get('/api/warehouse/revision/:channel', asyncHandler(async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    const day = Math.floor(Date.now() / 86400000);
    const secret = await getSessionSecretAsync();
    if (![day, day - 1].some(d => req.params.channel === revisionChannel(secret, d))) {
      res.sendStatus(404);
      return;
    }
    if (!hasPostgresConfig()) {
      res.sendStatus(503);
      return;
    }
    const combined = await pgGetCombinedRevisions('sgp:warehouse:state');
    if (!combined.hit) {
      res.sendStatus(503);
      return;
    }
    // Short CDN edge cache (3s + 2s SWR): keeps fallback sync near-realtime while absorbing multi-device bursts at edge.
    res.setHeader('Vercel-CDN-Cache-Control', 'public, s-maxage=3, stale-while-revalidate=2');
    res.json({
      revision: combined.revision,
      overtimeRevision: combined.overtimeRevision,
      anchantoRevision: combined.anchantoRevision,
      archivesRevision: combined.archivesRevision,
    });
  }));

  function attachSyncHeaders(res: Response, secret: Buffer) {
    if (!hasPostgresConfig()) return;
    const channel = revisionChannel(secret, Math.floor(Date.now() / 86400000));
    res.setHeader('X-Warehouse-Channel', channel);
    const liveToken = createWarehouseLiveToken();
    if (liveToken) res.setHeader('X-Warehouse-Live', liveToken);
    else if (isPgLiveStreamEnabled()) {
      res.setHeader('X-Warehouse-Live', 'pg-' + channel);
    }
  }

  app.get(
    '/api/sync/health',
    asyncHandler(async (req: Request, res: Response) => {
      const [authState, secret] = await Promise.all([
        getAppAuthSessionIfAllowed(req),
        getSessionSecretAsync(),
      ]);
      if (!authState.satisfied) {
        res.status(401).json({ error: 'Silakan masuk dengan email dan password terlebih dahulu.' });
        return;
      }
      res.setHeader('Cache-Control', 'private, no-store');
      attachSyncHeaders(res, secret);
      const storageMode = getStorageMode();
      const liveToken = createWarehouseLiveToken();
      const pgLive = isPgLiveStreamEnabled();
      const liveTransport = liveToken ? 'ably' : pgLive ? 'pg_sse' : 'poll';
      if (hasPostgresConfig()) {
        const combined = await pgGetCombinedRevisions('sgp:warehouse:state');
        if (!combined.hit) {
          res.status(503).json({ ok: false, error: 'Database PostgreSQL tidak dapat dijangkau.' });
          return;
        }
        res.json({
          ok: true,
          storageMode,
          liveEnabled: Boolean(liveToken || pgLive),
          liveTransport,
          revision: combined.revision,
          overtimeRevision: combined.overtimeRevision,
          anchantoRevision: combined.anchantoRevision,
          archivesRevision: combined.archivesRevision,
          maxDeltaEntries: MAX_DELTA_LOG_ENTRIES,
          serverTimeMs: getNowMs(),
        });
        return;
      }
      const [state, archivesRevision] = await Promise.all([
        readSharedWarehouseState(false),
        getCurrentSyncArchivesRevision(),
      ]);
      res.json({
        ok: true,
        storageMode,
        liveEnabled: Boolean(liveToken || pgLive),
        liveTransport,
        revision: state.revision,
        overtimeRevision: 0,
        anchantoRevision: 0,
        archivesRevision,
        maxDeltaEntries: MAX_DELTA_LOG_ENTRIES,
        serverTimeMs: getNowMs(),
      });
    })
  );

  app.get(
    '/api/warehouse/state',
    asyncHandler(async (req: Request, res: Response) => {
      const [authState, secret] = await Promise.all([
        getAppAuthSessionIfAllowed(req),
        getSessionSecretAsync(),
      ]);
      if (!authState.satisfied) {
        res.status(401).json({ error: 'Silakan masuk dengan email dan password terlebih dahulu.' });
        return;
      }

      attachSyncHeaders(res, secret);

      const pinSession = verifySessionToken(extractPinToken(req), secret, authState.session?.sub);
      const effectiveRole = resolveRequestRole(authState.session, pinSession);
      if (req.method === 'GET' && req.query.devices === '1') {
        res.set('Cache-Control','private, no-store');
        if (effectiveRole !== 'super_admin') { res.sendStatus(403); return; }
        res.json({devices:await deviceReport()});
        return;
      }
      if (req.get('X-Sync-Device') && getStorageMode()==='postgres')
        void recordDevice(req.get('X-Sync-Device'),authState.session?.sub || 'operator',effectiveRole).catch(()=>{});
      const sinceRaw = typeof req.query.since === 'string' && req.query.since !== '' ? Number(req.query.since) : NaN;
      const compact = req.query.compact === '1' || req.query.compact === 'true';
      const requestedWarehouseId =
        typeof req.query.warehouseId === 'string' && req.query.warehouseId.trim()
          ? req.query.warehouseId.trim()
          : '';
      const storageMode = getStorageMode();
      const nowMs = getNowMs();
      const fastMeta = await readSharedWarehouseMeta();
      const roleScope = effectiveRole === 'stockkeeper' ? 'sk' : 'adm';

      if (fastMeta) {
        const fastEtag = `W/"wh-rev-${fastMeta.revision}-s${Number.isFinite(sinceRaw) ? sinceRaw : 'full'}-c${compact ? 1 : 0}-w${requestedWarehouseId || 'all'}-${roleScope}"`;
        res.setHeader('ETag', fastEtag);
        res.setHeader('Cache-Control', 'private, no-cache');
        if (String(req.headers['if-none-match'] || '').trim() === fastEtag) {
          res.status(304).end();
          return;
        }
        if (Number.isFinite(sinceRaw) && sinceRaw >= 0 && sinceRaw === fastMeta.revision) {
          res.json({
            changed: false,
            revision: fastMeta.revision,
            updatedAt: fastMeta.updatedAt,
            updatedBy: fastMeta.updatedBy,
            serverTimeMs: nowMs,
            storageMode,
          });
          return;
        }
      }

      async function sendDelta(meta: Pick<SharedWarehouseState, 'revision' | 'updatedAt' | 'updatedBy'>) {
        if (!Number.isSafeInteger(sinceRaw) || sinceRaw <= 0 || sinceRaw >= meta.revision ||
            meta.revision - sinceRaw > MAX_DELTA_LOG_ENTRIES) return false;
        const deltas = await readWarehouseDeltas(sinceRaw, meta.revision);
        const sequence = collectContiguousDeltas(deltas, sinceRaw, meta.revision);
        if (sequence && sequence.length > 0) {
          const mergedDelta = redactDeltaForRole(mergeSnapshotDeltas(sequence), effectiveRole);
          res.json({
            changed: true,
            mode: 'delta',
            revision: meta.revision,
            updatedAt: meta.updatedAt,
            updatedBy: meta.updatedBy,
            serverTimeMs: nowMs,
            delta: mergedDelta,
            storageMode,
          });
          return true;
        }
        return false;
      }

      if (fastMeta && await sendDelta(fastMeta)) return;

      const state = await readSharedWarehouseState(fastMeta ? fastMeta.revision : false);
      const etag = `W/"wh-rev-${state.revision}-s${Number.isFinite(sinceRaw) ? sinceRaw : 'full'}-c${compact ? 1 : 0}-w${requestedWarehouseId || 'all'}-${roleScope}"`;
      res.setHeader('ETag', etag);
      res.setHeader('Cache-Control', 'private, no-cache');
      if (String(req.headers['if-none-match'] || '').trim() === etag) {
        res.status(304).end();
        return;
      }

      if (Number.isFinite(sinceRaw) && sinceRaw >= 0 && sinceRaw === state.revision) {
        res.json({
          changed: false,
          revision: state.revision,
          updatedAt: state.updatedAt,
          updatedBy: state.updatedBy,
          serverTimeMs: nowMs,
          storageMode,
        });
        return;
      }

      if (!fastMeta && await sendDelta(state)) return;

      if (compact) {
        const keepAudit = effectiveRole === 'stockkeeper' ? 0 : 80;
        const targetWhIds =
          requestedWarehouseId && state.warehousesMeta.some((m) => m.id === requestedWarehouseId)
            ? [requestedWarehouseId]
            : null;
        const sourceWarehouses: Record<string, Record<string, unknown>> = targetWhIds
          ? Object.fromEntries(
              targetWhIds
                .filter((wid) => isPlainObject(state.warehouses[wid]))
                .map((wid) => [wid, state.warehouses[wid]])
            )
          : state.warehouses;
        const processed =
          keepAudit === 0
            ? redactWarehousesAuditLogs(sourceWarehouses)
            : trimAuditLogsInWarehouses(sourceWarehouses, keepAudit);
        const returnedAuditCounts: Record<string, number> = {};
        for (const [wid, pMeta] of Object.entries(processed.auditLogsMeta)) {
          returnedAuditCounts[wid] = pMeta.returned;
        }
        res.json({
          changed: true,
          mode: 'full',
          compact: true,
          partialWarehouses: Boolean(targetWhIds && targetWhIds.length < state.warehousesMeta.length),
          hydratedWarehouseIds: targetWhIds || state.warehousesMeta.map((m) => m.id),
          revision: state.revision,
          updatedAt: state.updatedAt,
          updatedBy: state.updatedBy,
          serverTimeMs: nowMs,
          warehousesMeta: state.warehousesMeta,
          warehouses: processed.warehouses,
          auditLogsMeta: buildAuditLogsMetaMap(state.warehouses, returnedAuditCounts),
          storageMode,
        });
        return;
      }

      if (effectiveRole === 'stockkeeper') {
        const redacted = redactWarehousesAuditLogs(state.warehouses);
        res.json({
          changed: true,
          mode: 'full',
          revision: state.revision,
          updatedAt: state.updatedAt,
          updatedBy: state.updatedBy,
          serverTimeMs: nowMs,
          warehousesMeta: state.warehousesMeta,
          warehouses: redacted.warehouses,
          auditLogsMeta: redacted.auditLogsMeta,
          storageMode,
        });
        return;
      }

      res.json({
        changed: true,
        mode: 'full',
        revision: state.revision,
        updatedAt: state.updatedAt,
        updatedBy: state.updatedBy,
        serverTimeMs: nowMs,
        warehousesMeta: state.warehousesMeta,
        warehouses: state.warehouses,
        storageMode,
      });
    })
  );

  app.get(
    '/api/warehouse/stock-active',
    asyncHandler(async (req: Request, res: Response) => {
      const authState = await getAppAuthSessionIfAllowed(req);
      if (!authState.satisfied) {
        res.status(401).json({ error: 'Silakan masuk dengan email dan password terlebih dahulu.' });
        return;
      }

      const parsed = stockActiveQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({ error: 'Parameter query Stock Aktif tidak valid.' });
        return;
      }

      const qParams = parsed.data;
      const requestedFields = qParams.fields
        ? qParams.fields
            .split(',')
            .map((f) => f.trim())
            .filter((f) => STOCK_ACTIVE_FIELD_ALLOWLIST.has(f))
        : undefined;
      const todayWibIso = todayServerWibISO(getNowMs());
      const makeStockActiveEtag = (rev: number, wid: string) => {
        const seed = `${rev}:d${todayWibIso}:${wid}:${qParams.page}:${qParams.limit}:${qParams.status}:${qParams.category}:${qParams.q}:${requestedFields?.join(',') || ''}`;
        return `W/"stk-${crypto.createHash('sha1').update(seed).digest('hex').slice(0, 16)}"`;
      };

      const fastMeta = qParams.warehouseId ? await readSharedWarehouseMeta() : null;
      if (fastMeta && qParams.warehouseId) {
        const fastEtag = makeStockActiveEtag(fastMeta.revision, qParams.warehouseId);
        res.setHeader('ETag', fastEtag);
        res.setHeader('Cache-Control', 'private, no-cache');
        if (String(req.headers['if-none-match'] || '').trim() === fastEtag) {
          res.status(304).end();
          return;
        }
      }

      const state = await readSharedWarehouseState(fastMeta ? fastMeta.revision : false);
      const defaultWid = state.warehousesMeta[0]?.id || Object.keys(state.warehouses)[0] || 'gp1';
      const warehouseId = qParams.warehouseId || defaultWid;
      const etag = makeStockActiveEtag(state.revision, warehouseId);
      res.setHeader('ETag', etag);
      res.setHeader('Cache-Control', 'private, no-cache');
      if (String(req.headers['if-none-match'] || '').trim() === etag) {
        res.status(304).end();
        return;
      }

      const index = getOrComputeWarehouseStockIndex(state.revision, warehouseId, state.warehouses[warehouseId]);
      const paged = queryStockActivePage(index, {
        status: qParams.status,
        category: qParams.category,
        q: qParams.q,
        page: qParams.page,
        limit: qParams.limit,
        fields: requestedFields,
      });

      res.json({
        ok: true,
        revision: state.revision,
        warehouseId,
        mode: index.mode,
        cutoff: index.cutoff,
        minThresh: index.minThresh,
        categories: index.categories,
        ...paged,
      });
    })
  );

  app.get(
    '/api/warehouse/all-stock',
    asyncHandler(async (req: Request, res: Response) => {
      const [authState, secret] = await Promise.all([
        getAppAuthSessionIfAllowed(req),
        getSessionSecretAsync(),
      ]);
      if (!authState.satisfied) {
        res.status(401).json({ error: 'Silakan masuk dengan email dan password terlebih dahulu.' });
        return;
      }

      const parsed = allStockQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({ error: 'Parameter query All Stock tidak valid.' });
        return;
      }

      const qParams = parsed.data;
      const pinSession = verifySessionToken(extractPinToken(req), secret, authState.session?.sub);
      const effectiveRole = resolveRequestRole(authState.session, pinSession);
      if (qParams.scope === 'matrix' && effectiveRole !== 'super_admin') {
        res.status(403).json({
          error: 'Hanya Super Admin yang berhak mengakses ringkasan stok lintas seluruh gudang.',
        });
        return;
      }

      const includeLocations = qParams.includeLocations === '1' || qParams.includeLocations === 'true';
      const requestedFields = qParams.fields
        ? qParams.fields
            .split(',')
            .map((f) => f.trim())
            .filter((f) => ALL_STOCK_SKU_FIELD_ALLOWLIST.has(f))
        : undefined;
      const todayWibIso = todayServerWibISO(getNowMs());
      const makeAllStockEtag = (rev: number, wid: string) => {
        const seed = `${rev}:d${todayWibIso}:${qParams.scope}:${qParams.scope === 'matrix' ? 'matrix' : wid}:${qParams.page}:${qParams.limit}:${qParams.status}:${qParams.sort}:${qParams.q}:${qParams.groupKey || ''}:${includeLocations ? 1 : 0}:${requestedFields?.join(',') || ''}`;
        return `W/"ask-${crypto.createHash('sha1').update(seed).digest('hex').slice(0, 16)}"`;
      };

      const canFastMeta = Boolean(qParams.warehouseId || qParams.scope === 'matrix');
      const fastMeta = canFastMeta ? await readSharedWarehouseMeta() : null;
      if (fastMeta && canFastMeta) {
        const fastEtag = makeAllStockEtag(fastMeta.revision, qParams.warehouseId || 'matrix');
        res.setHeader('ETag', fastEtag);
        res.setHeader('Cache-Control', 'private, no-cache');
        if (String(req.headers['if-none-match'] || '').trim() === fastEtag) {
          res.status(304).end();
          return;
        }
      }

      const state = await readSharedWarehouseState(fastMeta ? fastMeta.revision : false);
      const defaultWid = state.warehousesMeta[0]?.id || Object.keys(state.warehouses)[0] || 'gp1';
      const warehouseId = qParams.warehouseId || defaultWid;
      const etag = makeAllStockEtag(state.revision, warehouseId);
      res.setHeader('ETag', etag);
      res.setHeader('Cache-Control', 'private, no-cache');
      if (String(req.headers['if-none-match'] || '').trim() === etag) {
        res.status(304).end();
        return;
      }

      if (qParams.scope === 'matrix') {
        const matrixPaged = queryAllWarehousesMatrixPage(
          state.warehousesMeta,
          state.warehouses,
          state.revision,
          {
            q: qParams.q,
            page: qParams.page,
            limit: qParams.limit,
          }
        );
        res.json({
          ok: true,
          scope: 'matrix',
          revision: state.revision,
          ...matrixPaged,
        });
        return;
      }

      const index = getOrComputeWarehouseStockIndex(state.revision, warehouseId, state.warehouses[warehouseId]);
      const paged = queryAllStockSkuPage(index, {
        status: qParams.status,
        sort: qParams.sort,
        q: qParams.q,
        page: qParams.page,
        limit: qParams.limit,
        includeLocations,
        groupKey: qParams.groupKey,
        fields: requestedFields,
      });

      res.json({
        ok: true,
        scope: 'sku',
        revision: state.revision,
        warehouseId,
        minThresh: index.minThresh,
        ...paged,
      });
    })
  );

  app.get(
    '/api/warehouse/master-meta',
    asyncHandler(async (req: Request, res: Response) => {
      const authState = await getAppAuthSessionIfAllowed(req);
      if (!authState.satisfied) {
        res.status(401).json({ error: 'Silakan masuk dengan email dan password terlebih dahulu.' });
        return;
      }

      const parsed = masterMetaQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({ error: 'Parameter query Master Meta tidak valid.' });
        return;
      }

      const fastMeta = await readSharedWarehouseMeta();
      const state = await readSharedWarehouseState(fastMeta ? fastMeta.revision : false);
      const defaultWid = state.warehousesMeta[0]?.id || Object.keys(state.warehouses)[0] || 'gp1';
      const warehouseId = parsed.data.warehouseId || defaultWid;
      const wh = isPlainObject(state.warehouses[warehouseId]) ? state.warehouses[warehouseId] : {};

      const includeRaw = (parsed.data.include || 'master,lokasi,suppliers,config')
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      const includeSet = new Set(includeRaw);

      const metaData: Record<string, unknown> = {};
      if (includeSet.has('master')) {
        metaData.master = Array.isArray(wh.master) ? wh.master : [];
      }
      if (includeSet.has('lokasi')) {
        metaData.lokasi = Array.isArray(wh.lokasi) ? wh.lokasi : [];
        metaData.lokasiMeta = isPlainObject(wh.lokasiMeta) ? wh.lokasiMeta : {};
      }
      if (includeSet.has('suppliers')) {
        metaData.suppliers = Array.isArray(wh.suppliers) ? wh.suppliers : [];
        metaData.supplierMeta = isPlainObject(wh.supplierMeta) ? wh.supplierMeta : {};
      }
      if (includeSet.has('config')) {
        metaData.cutoff = wh.cutoff;
        metaData.min = wh.min;
        metaData.mode = wh.mode;
        metaData.cover = wh.cover;
        metaData.expMonths = wh.expMonths;
      }

      // Hash strictly the master/config slice so transaction-only bumps keep yielding 304
      const sliceHash = crypto
        .createHash('sha1')
        .update(stableStringify({ warehouseId, warehousesMeta: state.warehousesMeta, metaData }))
        .digest('hex')
        .slice(0, 20);
      const etag = `W/"meta-${warehouseId}-${sliceHash}"`;
      res.setHeader('ETag', etag);
      res.setHeader('Cache-Control', 'private, no-cache');
      if (String(req.headers['if-none-match'] || '').trim() === etag) {
        res.status(304).end();
        return;
      }

      res.json({
        ok: true,
        revision: state.revision,
        warehouseId,
        warehousesMeta: state.warehousesMeta,
        data: metaData,
      });
    })
  );

  app.get(
    '/api/warehouse/audit-logs',
    asyncHandler(async (req: Request, res: Response) => {
      const [authState, secret] = await Promise.all([
        getAppAuthSessionIfAllowed(req),
        getSessionSecretAsync(),
      ]);
      if (!authState.satisfied) {
        res.status(401).json({ error: 'Silakan masuk dengan email dan password terlebih dahulu.' });
        return;
      }

      const pinSession = verifySessionToken(extractPinToken(req), secret, authState.session?.sub);
      const effectiveRole = resolveRequestRole(authState.session, pinSession);
      if (effectiveRole === 'stockkeeper') {
        res.status(403).json({
          error: 'Hanya Admin dan Super Admin yang berhak mengakses Audit Trail.',
        });
        return;
      }

      const parsed = auditLogsQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({ error: 'Parameter query audit logs tidak valid.' });
        return;
      }

      const queryParams = parsed.data;
      const nowMs = getNowMs();
      const todayWibIso = todayServerWibISO(nowMs);
      const makeAuditEtag = (rev: number, wid: string) => {
        const seed = `${rev}:d${todayWibIso}:${wid}:${queryParams.offset}:${queryParams.limit}:${queryParams.module || ''}:${queryParams.action || ''}:${queryParams.actor || ''}:${queryParams.from || ''}:${queryParams.to || ''}:${queryParams.q || ''}`;
        return `W/"aud-${crypto.createHash('sha1').update(seed).digest('hex').slice(0, 16)}"`;
      };

      const fastMeta = queryParams.warehouseId ? await readSharedWarehouseMeta() : null;
      if (fastMeta && queryParams.warehouseId) {
        const fastEtag = makeAuditEtag(fastMeta.revision, queryParams.warehouseId);
        res.setHeader('ETag', fastEtag);
        res.setHeader('Cache-Control', 'private, no-cache');
        if (String(req.headers['if-none-match'] || '').trim() === fastEtag) {
          res.status(304).end();
          return;
        }
      }

      const state = await readSharedWarehouseState(fastMeta ? fastMeta.revision : false);
      const defaultWid = state.warehousesMeta[0]?.id || Object.keys(state.warehouses)[0] || 'gp1';
      const warehouseId = queryParams.warehouseId || defaultWid;
      const etag = makeAuditEtag(state.revision, warehouseId);
      res.setHeader('ETag', etag);
      res.setHeader('Cache-Control', 'private, no-cache');
      if (String(req.headers['if-none-match'] || '').trim() === etag) {
        res.status(304).end();
        return;
      }

      const wh = isPlainObject(state.warehouses[warehouseId]) ? state.warehouses[warehouseId] : {};
      const todayWib = formatServerWibDateTime(nowMs).slice(0, 10);
      const auditView = getOrBuildAuditView(state.revision, warehouseId, todayWib, wh);
      const { allSorted, todayCount, deleteCount, modules, actions, actors } = auditView;

      const qLower = (queryParams.q || '').toLowerCase();
      const filtered = allSorted.filter((l) => {
        if (queryParams.module && queryParams.module !== 'all' && l.module !== queryParams.module) return false;
        if (queryParams.action && queryParams.action !== 'all' && l.action !== queryParams.action) return false;
        if (queryParams.actor && l.actor !== queryParams.actor) return false;
        if (queryParams.from || queryParams.to) {
          const wibStr = typeof l.timestamp_wib === 'string' ? l.timestamp_wib.trim() : '';
          const m = /^(\d{2})\/(\d{2})\/(\d{4})/.exec(wibStr);
          let isoDate = m ? `${m[3]}-${m[2]}-${m[1]}` : '';
          if (!isoDate && typeof l.timestamp_ms === 'number' && Number.isFinite(l.timestamp_ms) && l.timestamp_ms > 0) {
            const d = new Date(l.timestamp_ms + SERVER_WIB_OFFSET_MS);
            isoDate = `${d.getUTCFullYear()}-${pad2Server(d.getUTCMonth() + 1)}-${pad2Server(d.getUTCDate())}`;
          }
          if (queryParams.from && isoDate && isoDate < queryParams.from) return false;
          if (queryParams.to && isoDate && isoDate > queryParams.to) return false;
        }
        if (qLower) {
          const hay = [l.timestamp_wib, l.module, l.action, l.entityId, l.entityLabel, l.summary, l.actor, l.role, l.source]
            .map((v) => String(v ?? ''))
            .join(' ')
            .toLowerCase();
          if (!hay.includes(qLower)) return false;
        }
        return true;
      });

      const items = filtered.slice(queryParams.offset, queryParams.offset + queryParams.limit);
      res.json({
        ok: true,
        revision: state.revision,
        warehouseId,
        totalAll: allSorted.length,
        totalFiltered: filtered.length,
        todayCount,
        deleteCount,
        modules,
        actions,
        actors,
        offset: queryParams.offset,
        limit: queryParams.limit,
        hasMore: queryParams.offset + items.length < filtered.length,
        items,
      });
    })
  );

  function redactDeltaForRole(
    delta: WarehouseSnapshotDelta,
    effectiveRole: AppAuthRole
  ): WarehouseSnapshotDelta {
    if (effectiveRole !== 'stockkeeper' || !delta.warehouses) return delta;
    const cleanedWhs: Record<string, typeof delta.warehouses[string]> = {};
    for (const [wid, wp] of Object.entries(delta.warehouses)) {
      if (wp.collections && 'auditLogs' in wp.collections) {
        const { auditLogs: _omitted, ...restCols } = wp.collections;
        const nextWp = { ...wp, collections: restCols };
        if (Object.keys(restCols).length === 0) delete nextWp.collections;
        if (nextWp.collections || nextWp.metaMaps || nextWp.scalars) {
          cleanedWhs[wid] = nextWp;
        }
      } else {
        cleanedWhs[wid] = wp;
      }
    }
    const nextDelta: WarehouseSnapshotDelta = { ...delta };
    if (Object.keys(cleanedWhs).length > 0) nextDelta.warehouses = cleanedWhs;
    else delete nextDelta.warehouses;
    return nextDelta;
  }

  async function buildConflictResponsePayload(
    latestState: SharedWarehouseState,
    baseRevision: number,
    effectiveRole: AppAuthRole,
    storageMode: StorageMode
  ): Promise<Record<string, unknown>> {
    if (baseRevision > 0 && baseRevision < latestState.revision) {
      const deltas = await readWarehouseDeltas(baseRevision, latestState.revision);
      const sequence = collectContiguousDeltas(deltas, baseRevision, latestState.revision);
      if (sequence && sequence.length > 0) {
        const mergedDelta = redactDeltaForRole(mergeSnapshotDeltas(sequence), effectiveRole);
        return {
          conflict: true,
          mode: 'delta',
          error: 'Data gudang telah diperbarui oleh pengguna lain.',
          baseRevision,
          revision: latestState.revision,
          updatedAt: latestState.updatedAt,
          updatedBy: latestState.updatedBy,
          warehousesMeta: latestState.warehousesMeta,
          auditLogsMeta: buildAuditLogsMetaMap(latestState.warehouses),
          delta: mergedDelta,
          storageMode,
        };
      }
    }
    const processedLatest =
      effectiveRole === 'stockkeeper'
        ? redactWarehousesAuditLogs(latestState.warehouses)
        : trimAuditLogsInWarehouses(latestState.warehouses, 80);
    return {
      conflict: true,
      mode: 'full',
      error: 'Data gudang telah diperbarui oleh pengguna lain.',
      latest: {
        ...latestState,
        warehouses: processedLatest.warehouses,
        auditLogsMeta: processedLatest.auditLogsMeta,
      },
      storageMode,
    };
  }

  function checkLedger(previous: SharedWarehouseState['warehouses'], next: SharedWarehouseState['warehouses'], delta: WarehouseSnapshotDelta) {
    for (const [id, patch] of Object.entries(delta.warehouses || {})) {
      const before = previous[id] || {};
      const after = next[id];
      if (!after) continue;
      let changed = false;
      for (const name of ['masuk','keluar','pindah']) {
        const edit = patch.collections?.[name];
        if (!edit) continue;
        changed = true;
        const ids = new Set<string>();
        for (const row of edit.upserts || []) {
          if (!isPlainObject(row) || !row.id || ids.has(String(row.id))) return 'Transaksi tidak valid atau ID ganda.';
          ids.add(String(row.id));
          if (!row.deleted_at && (!Number.isSafeInteger(Number(row.qty)) || Number(row.qty)<=0 ||
              (name==='keluar' && !String(row.lok || '').trim()) ||
              (name==='pindah' && (!row.dari || !row.ke)))) return 'Qty atau lokasi transaksi tidak valid.';
        }
      }
      if (changed) {
        const removals = ['masuk','keluar'].flatMap(name =>
          (patch.collections?.[name]?.upserts || []).filter(isPlainObject)
            .filter(r => r.stockRemoval === true && !r.deleted_at));
        const error = (removals.length && removalError(before,after,removals)) || ledgerError(before,after);
        if (error) return error;
      }
    }
    return null;
  }

  function checkDccBalances(
    previous: SharedWarehouseState['warehouses'],
    next: SharedWarehouseState['warehouses'],
    delta: WarehouseSnapshotDelta
  ): string | null {
    for (const [warehouse, patch] of Object.entries(delta.warehouses || {})) {
      const before = previous[warehouse] || {};
      const after = next[warehouse] || {};
      const adjustments: Array<{ row: Record<string, unknown>; step: number }> = [];
      for (const collection of ['masuk', 'keluar']) {
        const upserts = patch.collections?.[collection]?.upserts || [];
        const candidates = upserts.filter(isPlainObject).filter(row => row.dccExpectedStock !== undefined);
        if (!candidates.length) continue;
        const oldRows = before[collection];
        const oldIds = new Set((Array.isArray(oldRows) ? oldRows : []).filter(isPlainObject).map(row => row.id));
        for (const row of candidates) {
          if (oldIds.has(row.id) || row.deleted_at || !String(row.ket || '').startsWith('Adjustment DCC ')) continue;
          if (typeof row.dccExpectedStock !== 'number' || !Number.isSafeInteger(row.dccExpectedStock) ||
              typeof row.qty !== 'number' || !Number.isSafeInteger(row.qty) || row.qty <= 0 ||
              typeof row.dccThroughDate !== 'string' || (row.dccThroughDate !== '' && row.dccThroughDate !== row.tgl)) {
            return 'Data saldo pembanding Cycle Count tidak valid.';
          }
          adjustments.push({ row, step: (collection === 'masuk' ? 1 : -1) * Number(row.qty) });
        }
      }
      if (!adjustments.length) continue;
      const excluded = new Set(adjustments.map(({row}) => row.id));
      const groups = new Map<string, typeof adjustments>();
      const rowKey = (row: Record<string, unknown>, loc: unknown = row.lok) =>
        JSON.stringify([normLoc(loc), normSku(row.sku || row.barcode), normBarcode(row.barcode)]);
      for (const adjustment of adjustments) {
        const key = JSON.stringify([rowKey(adjustment.row), adjustment.row.dccThroughDate]);
        const group = groups.get(key) || [];
        group.push(adjustment);
        groups.set(key, group);
      }
      const balancesByDate = new Map<string, Map<string, number>>();
      for (const {row} of adjustments) {
        const date = String(row.dccThroughDate);
        if (!balancesByDate.has(date)) balancesByDate.set(date, new Map());
        balancesByDate.get(date)!.set(rowKey(row), 0);
      }
      const isAll = after.mode === 'all';
      const cutoff = String(after.cutoff || '');
      for (const [through, balances] of balancesByDate) {
        function add(key: string, qty: number) {
          if (balances.has(key)) balances.set(key, balances.get(key)! + qty);
        }
        for (const collection of [isAll ? 'allstock' : 'opening', 'masuk', 'keluar', 'pindah']) {
          const rows = after[collection];
          if (!Array.isArray(rows)) continue;
          for (const row of rows) {
            if (!isPlainObject(row) || row.deleted_at || excluded.has(row.id)) continue;
            if (collection === 'pindah' || collection === 'masuk' || collection === 'keluar') {
              const date = String(row.tgl || '');
              if (!date || (cutoff && date < cutoff) || (through && date > through) || (isAll && row.n !== 1)) continue;
            }
            const qty = Number(row.qty || 0);
            if (collection === 'pindah') {
              add(rowKey(row,row.dari),-Math.abs(qty));
              add(rowKey(row,row.ke),Math.abs(qty));
            } else {
              add(rowKey(row),collection === 'keluar' ? -Math.abs(qty) : qty);
            }
          }
        }
      }
      for (const group of groups.values()) {
        const sample = group[0].row;
        let balance = balancesByDate.get(String(sample.dccThroughDate))!.get(rowKey(sample))!;
        const remaining = group.slice();
        while (remaining.length) {
          const index = remaining.findIndex(({row}) => row.dccExpectedStock === balance);
          if (index < 0) {
            return 'Saldo Cycle Count berubah di ' + String(sample.lok) + ' untuk SKU ' + String(sample.sku) +
              '. Periksa ulang hitungan. Data lokal masih tersimpan.';
          }
          balance += remaining.splice(index,1)[0].step;
        }
      }
    }
    return null;
  }

  function checkSuratJalanApprovals(
    previous: SharedWarehouseState['warehouses'],
    next: SharedWarehouseState['warehouses'],
    delta: WarehouseSnapshotDelta
  ): string | null {
    for (const [warehouse, patch] of Object.entries(delta.warehouses || {})) {
      const receipts = (patch.collections?.masuk?.upserts || []).filter(isPlainObject)
        .filter(row => row.ancanthoDone === true && typeof row.sjApprovalDocument === 'string' && !row.deleted_at);
      const registerEdits = (patch.collections?.inboundRegister?.upserts || []).filter(isPlainObject);
      if (!receipts.length && !registerEdits.length && !patch.collections?.inboundRegister?.removes?.length) continue;
      const before = previous[warehouse] || {};
      const after = next[warehouse] || {};
      const active = (value: unknown) => (Array.isArray(value) ? value : []).filter(isPlainObject).filter(row => !row.deleted_at);
      const packingApprovals: Record<string,unknown>[] = [];
      const priorLines = new Map(active(before.inboundRegister).map(row => [row.id,row]));
      for (const id of patch.collections?.inboundRegister?.removes || []) {
        if (priorLines.get(id)?.gp1Packing) return 'Hapus Packingan dahulu sebelum menghapus SJ.';
      }
      for (const row of registerEdits) {
        const prior = priorLines.get(row.id);
        const old = prior?.gp1Packing;
        const pack = row.gp1Packing;
        if (!pack && !old) continue;
        if (warehouse !== 'gp1' || !prior || row.deleted_at || prior.forceCompleted ||
            ['sku','barcode','tgl','noDoc','arrivalId','poNumber','qty'].some(k => prior[k] !== row[k]))
          return 'Packingan hanya untuk baris SJ GP1 aktif yang sama.';
        if (isPlainObject(old) && old.done === true && (!isPlainObject(pack) || pack.done !== true || pack.qty !== old.qty || pack.by !== old.by || pack.at !== old.at))
          return 'Packingan sudah selesai.';
        if (!pack) continue;
        if (!isPlainObject(pack) || !Number.isSafeInteger(pack.qty) || Number(pack.qty) < 1 ||
            typeof pack.by !== 'string' || !pack.by.trim() || typeof pack.at !== 'string' || typeof pack.done !== 'boolean')
          return 'Data Packingan GP1 tidak valid.';
        if (pack.done && !(isPlainObject(old) && old.done)) packingApprovals.push(row);
      }
      if (!receipts.length && !packingApprovals.length) continue;
      const oldById = new Map(active(before.masuk).map(row => [row.id, row]));
      const activeRegister = active(after.inboundRegister);
      const multiArrivalDocs = multiArrivalDocKeysFrom(activeRegister);
      const resolve = receiptKeyFor(activeRegister);
      const scopedForRegister = (row: Record<string, unknown>) => arrivalScopedDocKey(row, multiArrivalDocs);
      const scopedForReceipt = (row: Record<string, unknown>, baseKey: string) => {
        const aid = String(row.arrivalId || row.receivingId || '').trim();
        if (aid && multiArrivalDocs.has(baseKey)) {
          try {
            const p = JSON.parse(baseKey);
            return JSON.stringify([p[0], p[1], aid]);
          } catch {
            return baseKey;
          }
        }
        return baseKey;
      };
      const targetDocs = new Set<string>(packingApprovals.map(scopedForRegister));
      for (const row of receipts) {
        const prior = oldById.get(row.id);
        if (prior?.ancanthoDone === true) continue;
        const resolvedApprovedKey = resolve(row);
        const key = resolve({...row, sjApprovalDate: undefined});
        if (key !== resolvedApprovedKey) return 'Tanggal penerimaan tidak cocok dengan Surat Jalan. Periksa kembali.';
        targetDocs.add(scopedForReceipt(row, key));
      }
      if (!targetDocs.size) continue;
      const docs = new Map<string, { expected: Map<string, number>; actual: Map<string, number>; suppliers: Set<string> }>();
      for (const doc of targetDocs) docs.set(doc,{expected:new Map(),actual:new Map(),suppliers:new Set()});
      for (const [collection, side] of [['masuk','actual'],['inboundRegister','expected']] as const) {
        for (const row of active(after[collection])) {
          const docKeyVal =
            collection === 'masuk' ? scopedForReceipt(row, resolve(row)) : scopedForRegister(row);
          const details = docs.get(docKeyVal);
          if (!details) continue;
          const sku = normSku(row.sku || row.barcode);
          details[side].set(sku,(details[side].get(sku) || 0) + Number(row.qty || 0));
          if (warehouse === 'gp1' && collection === 'inboundRegister' && isPlainObject(row.gp1Packing)) {
            if (row.gp1Packing.done !== true) return 'Submit Packingan bersama SJ.';
            details.actual.set(sku,(details.actual.get(sku) || 0) + Number(row.gp1Packing.qty));
          }
          const previousReceipt = collection === 'masuk' ? oldById.get(row.id) : undefined;
          const supplier = String(previousReceipt?.supplier || row.supplier || '').trim().toUpperCase().replace(/\s+/g,' ');
          if (supplier) details.suppliers.add(supplier);
        }
      }
      for (const [doc, details] of docs) {
        if (!doc || !details.expected.size || details.actual.size !== details.expected.size ||
            details.suppliers.size > 1 ||
            [...details.expected].some(([sku, qty]) => qty <= 0 || details.actual.get(sku) !== qty)) {
          return 'Surat Jalan berubah atau memiliki selisih supplier/qty: ' + (doc ? documentLabel(doc) : '(tanpa nomor)') + '. Periksa kembali sebelum Submit Done.';
        }
      }
    }
    return null;
  }

  function prepareNextStateAndDelta(
    currentState: SharedWarehouseState,
    bodyData: z.infer<typeof saveWarehouseStateBodySchema>,
    effectiveRole: AppAuthRole,
    actorEmail: string,
    nowMs: number
  ):
    | { ok: false; status: number; error: string }
    | { ok: true; noop: true }
    | { ok: true; noop: false; nextState: SharedWarehouseState; deltaEntry: DeltaLogEntry } {
    if (bodyData.mode === 'delta') {
      const incomingDelta = bodyData.delta as WarehouseSnapshotDelta;
      const authCheck = authorizeWarehouseDelta(effectiveRole, currentState, incomingDelta, Boolean(bodyData.forceOverwrite));
      if ('error' in authCheck) {
        return { ok: false, status: authCheck.status, error: authCheck.error };
      }

      const isEmptyIncomingDelta =
        !incomingDelta.warehousesMeta &&
        (!incomingDelta.removedWarehouses || incomingDelta.removedWarehouses.length === 0) &&
        Object.keys(incomingDelta.warehouses || {}).length === 0;
      if (isEmptyIncomingDelta) {
        return { ok: true, noop: true };
      }

      const applied = applyWarehouseDelta(
        currentState.warehousesMeta,
        currentState.warehouses || {},
        incomingDelta
      );
      if (!applied.warehousesMeta.length) {
        return { ok: false, status: 400, error: 'Daftar gudang tidak boleh kosong pada sinkronisasi delta.' };
      }
      const dccError = checkDccBalances(currentState.warehouses || {}, applied.warehouses, incomingDelta) || checkLedger(currentState.warehouses || {}, applied.warehouses, incomingDelta);
      if (dccError) return { ok: false, status: 422, error: dccError };
      const sjError = checkSuratJalanApprovals(currentState.warehouses || {}, applied.warehouses, incomingDelta);
      if (sjError) return { ok: false, status: 422, error: sjError };
      const stampedWarehouses = stampServerWarehouseState(
        currentState.warehouses || {},
        applied.warehouses,
        actorEmail,
        nowMs,
        applied.touchedWarehouseIds
      );
      const nextState: SharedWarehouseState = {
        revision: currentState.revision + 1,
        updatedAt: nowMs,
        updatedBy: actorEmail,
        warehousesMeta: applied.warehousesMeta,
        warehouses: stampedWarehouses,
      };
      const deltaForClients = computeSnapshotDelta(
        currentState.warehousesMeta,
        currentState.warehouses || {},
        nextState.warehousesMeta,
        nextState.warehouses,
        { preserveAuditLogs: false }
      );
      if (!deltaForClients) {
        return { ok: true, noop: true };
      }
      return {
        ok: true,
        noop: false,
        nextState,
        deltaEntry: {
          revision: nextState.revision,
          updatedAt: nextState.updatedAt,
          updatedBy: nextState.updatedBy,
          delta: deltaForClients,
        },
      };
    }

    const fullDiff = computeSnapshotDelta(
      currentState.warehousesMeta,
      currentState.warehouses || {},
      bodyData.warehousesMeta,
      bodyData.warehouses,
      { preserveAuditLogs: true }
    );
    const authCheck = authorizeWarehouseDelta(effectiveRole, currentState, fullDiff, Boolean(bodyData.forceOverwrite));
    if ('error' in authCheck) {
      return { ok: false, status: authCheck.status, error: authCheck.error };
    }
    if (!fullDiff) {
      return { ok: true, noop: true };
    }
    const dccError = checkDccBalances(currentState.warehouses || {}, bodyData.warehouses, fullDiff) || checkLedger(currentState.warehouses || {}, bodyData.warehouses, fullDiff);
    if (dccError) return { ok: false, status: 422, error: dccError };
    const sjError = checkSuratJalanApprovals(currentState.warehouses || {}, bodyData.warehouses, fullDiff);
    if (sjError) return { ok: false, status: 422, error: sjError };

    const stampedWarehouses = stampServerWarehouseState(
      currentState.warehouses || {},
      bodyData.warehouses,
      actorEmail,
      nowMs
    );
    const nextState: SharedWarehouseState = {
      revision: currentState.revision + 1,
      updatedAt: nowMs,
      updatedBy: actorEmail,
      warehousesMeta: bodyData.warehousesMeta,
      warehouses: stampedWarehouses,
    };
    const deltaForClients = computeSnapshotDelta(
      currentState.warehousesMeta,
      currentState.warehouses || {},
      nextState.warehousesMeta,
      nextState.warehouses,
      { preserveAuditLogs: false }
    );
    if (!deltaForClients) {
      return { ok: true, noop: true };
    }
    return {
      ok: true,
      noop: false,
      nextState,
      deltaEntry: {
        revision: nextState.revision,
        updatedAt: nextState.updatedAt,
        updatedBy: nextState.updatedBy,
        delta: deltaForClients,
      },
    };
  }

  app.put(
    '/api/warehouse/state',
    asyncHandler(async (req: Request, res: Response) => {
      const [authState, secret] = await Promise.all([
        getAppAuthSessionIfAllowed(req),
        getSessionSecretAsync(),
      ]);
      if (!authState.satisfied) {
        res.status(401).json({ error: 'Silakan masuk dengan email dan password terlebih dahulu.' });
        return;
      }

      attachSyncHeaders(res, secret);

      const pinSession = verifySessionToken(extractPinToken(req), secret, authState.session?.sub);
      const effectiveRole = resolveRequestRole(authState.session, pinSession);
      if (req.get('X-Sync-Device') && getStorageMode()==='postgres')
        void recordDevice(req.get('X-Sync-Device'),authState.session?.sub || 'operator',effectiveRole).catch(()=>{});

      const parsed = saveWarehouseStateBodySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message || 'Format sinkronisasi data gudang tidak valid.',
        });
        return;
      }

      const bodyData = parsed.data;
      const baseRevision = bodyData.baseRevision;
      const forceOverwrite = Boolean(bodyData.forceOverwrite);
      const storageMode = getStorageMode();
      const actorEmail = authState.session?.sub || 'operator';
      const nowMs = getNowMs();

      if (forceOverwrite && effectiveRole !== 'super_admin') {
        res.status(403).json({
          error: 'Hanya Super Admin yang berhak melakukan force overwrite data gudang.',
        });
        return;
      }

      if (isStrictProductionMode() && !hasPostgresConfig() && !getKvConfig()) {
        res.status(503).json({
          error: 'Konfigurasi penyimpanan production (PostgreSQL) belum tersedia.',
        });
        return;
      }

      if (hasPostgresConfig()) {
        const commitCtx: {
          prepError: { status: number; error: string } | null;
          rebasedServerDelta: WarehouseSnapshotDelta | null;
          committedDeltaForClient: WarehouseSnapshotDelta | null;
        } = {
          prepError: null,
          rebasedServerDelta: null,
          committedDeltaForClient: null,
        };
        const canRebaseRequest = bodyData.mode === 'delta' && !forceOverwrite && baseRevision > 0;
        const casOutcome = await pgCasWarehouseStateWithDelta<SharedWarehouseState, DeltaLogEntry>(
          'sgp:warehouse:state',
          'sgp:warehouse:deltas',
          baseRevision,
          forceOverwrite,
          (lockedRaw, rebaseCtx) => {
            const lockedState = sanitizeWarehouseState(lockedRaw);
            if (rebaseCtx?.isRebase) {
              if (bodyData.mode !== 'delta') return { conflict: true };
              const sequence = collectContiguousDeltas(
                rebaseCtx.interveningEntries,
                rebaseCtx.expectedRevision,
                rebaseCtx.currentRevision
              );
              if (!sequence || sequence.length === 0) return { conflict: true };
              const mergedIntervening = mergeSnapshotDeltas(sequence);
              const incomingDelta = bodyData.delta as WarehouseSnapshotDelta;
              if (!areDeltasDisjointForRebase(mergedIntervening, incomingDelta)) {
                return { conflict: true };
              }
              commitCtx.rebasedServerDelta = mergedIntervening;
            }
            const prep = prepareNextStateAndDelta(lockedState, bodyData, effectiveRole, actorEmail, nowMs);
            if ('error' in prep) {
              commitCtx.prepError = { status: prep.status, error: prep.error };
              return { conflict: true };
            }
            if (!('nextState' in prep)) {
              return { noop: true };
            }
            commitCtx.committedDeltaForClient = prep.deltaEntry.delta;
            return {
              nextState: prep.nextState,
              deltaEntry: prep.deltaEntry,
              maxDeltaEntries: MAX_DELTA_LOG_ENTRIES,
            };
          },
          undefined,
          {
            clientMutationId: bodyData.clientMutationId,
            allowRebase: canRebaseRequest,
            maxDeltaEntries: MAX_DELTA_LOG_ENTRIES,
          }
        );

        if (commitCtx.prepError) {
          res.status(commitCtx.prepError.status).json({ error: commitCtx.prepError.error });
          return;
        }

        if (casOutcome.idempotentReplay) {
          const latest = sanitizeWarehouseState(casOutcome.latestState);
          const meta = casOutcome.idempotentMeta;
          res.json({
            ok: true,
            idempotentReplay: true,
            revision: meta?.revision || latest.revision,
            latestRevision: latest.revision,
            updatedAt: meta?.updatedAt || latest.updatedAt,
            updatedBy: meta?.updatedBy || latest.updatedBy,
            serverTimeMs: nowMs,
            storageMode,
          });
          return;
        }

        if (casOutcome.conflict) {
          const latestState = sanitizeWarehouseState(casOutcome.latestState || (await readSharedWarehouseState(true)));
          memoryWarehouseState = latestState;
          const conflictBody = await buildConflictResponsePayload(latestState, baseRevision, effectiveRole, storageMode);
          res.status(409).json(conflictBody);
          return;
        }

        if (!casOutcome.ok) {
          throw new AppHttpError(503, 'Gagal menyimpan data gudang secara atomik ke PostgreSQL.');
        }

        if (casOutcome.noop || !casOutcome.nextState) {
          const unchanged = sanitizeWarehouseState(casOutcome.latestState);
          res.json({
            ok: true,
            noop: true,
            ...(casOutcome.rebased && commitCtx.rebasedServerDelta
              ? { rebased: true, serverDelta: redactDeltaForRole(commitCtx.rebasedServerDelta, effectiveRole) }
              : {}),
            revision: unchanged.revision,
            updatedAt: unchanged.updatedAt,
            updatedBy: unchanged.updatedBy,
            serverTimeMs: nowMs,
            storageMode,
          });
          return;
        }

        memoryWarehouseState = casOutcome.nextState;
        auditIndexCache.clear();
        invalidateServerStockIndexCache();
        await publishWarehouseRevision(casOutcome.nextState.revision);
        res.json({
          ok: true,
          ...(casOutcome.rebased && commitCtx.rebasedServerDelta
            ? { rebased: true, serverDelta: redactDeltaForRole(commitCtx.rebasedServerDelta, effectiveRole) }
            : {}),
          ...(bodyData.mode === 'delta' && commitCtx.committedDeltaForClient
            ? { committedDelta: redactDeltaForRole(commitCtx.committedDeltaForClient, effectiveRole) }
            : {}),
          revision: casOutcome.nextState.revision,
          updatedAt: casOutcome.nextState.updatedAt,
          updatedBy: casOutcome.nextState.updatedBy,
          serverTimeMs: nowMs,
          storageMode,
        });
        return;
      }

      const serializedResult = await runWarehouseMutationSerialized(async () => {
        const currentState = await readSharedWarehouseState();
        const mutId = bodyData.clientMutationId ? bodyData.clientMutationId.trim() : '';
        if (mutId) {
          const cached = stateMutationIdemCache.get(mutId);
          if (cached) {
            return {
              status: 200,
              body: {
                ok: true,
                idempotentReplay: true,
                revision: cached.revision,
                latestRevision: currentState.revision,
                updatedAt: cached.updatedAt,
                updatedBy: cached.updatedBy,
                serverTimeMs: nowMs,
                storageMode,
              },
            };
          }
        }
        if (bodyData.mode === 'delta') {
          const preAuth = authorizeWarehouseDelta(
            effectiveRole,
            currentState,
            bodyData.delta as WarehouseSnapshotDelta,
            forceOverwrite
          );
          if ('error' in preAuth) {
            return { status: preAuth.status, body: { error: preAuth.error } };
          }
        }
        let rebasedServerDelta: WarehouseSnapshotDelta | null = null;
        if (!forceOverwrite && currentState.revision > 0 && baseRevision < currentState.revision) {
          let canRebase = false;
          if (
            bodyData.mode === 'delta' &&
            baseRevision > 0 &&
            currentState.revision - baseRevision <= MAX_DELTA_LOG_ENTRIES
          ) {
            const deltas = await readWarehouseDeltas(baseRevision, currentState.revision);
            const sequence = collectContiguousDeltas(deltas, baseRevision, currentState.revision);
            if (sequence && sequence.length > 0) {
              const mergedIntervening = mergeSnapshotDeltas(sequence);
              if (areDeltasDisjointForRebase(mergedIntervening, bodyData.delta as WarehouseSnapshotDelta)) {
                rebasedServerDelta = mergedIntervening;
                canRebase = true;
              }
            }
          }
          if (!canRebase) {
            const conflictBody = await buildConflictResponsePayload(currentState, baseRevision, effectiveRole, storageMode);
            return { status: 409, body: conflictBody };
          }
        }
        const prep = prepareNextStateAndDelta(currentState, bodyData, effectiveRole, actorEmail, nowMs);
        if ('error' in prep) {
          return { status: prep.status, body: { error: prep.error } };
        }
        if (!('nextState' in prep)) {
          return {
            status: 200,
            body: {
              ok: true,
              noop: true,
              ...(rebasedServerDelta
                ? { rebased: true, serverDelta: redactDeltaForRole(rebasedServerDelta, effectiveRole) }
                : {}),
              revision: currentState.revision,
              updatedAt: currentState.updatedAt,
              updatedBy: currentState.updatedBy,
              serverTimeMs: nowMs,
              storageMode,
            },
          };
        }
        await writeSharedWarehouseState(prep.nextState);
        await appendWarehouseDeltaUnsafe(prep.deltaEntry);
        if (mutId) {
          if (stateMutationIdemCache.size >= 500) {
            const oldest = stateMutationIdemCache.keys().next().value;
            if (oldest) stateMutationIdemCache.delete(oldest);
          }
          stateMutationIdemCache.set(mutId, {
            revision: prep.nextState.revision,
            updatedAt: prep.nextState.updatedAt,
            updatedBy: prep.nextState.updatedBy,
          });
        }
        return {
          status: 200,
          body: {
            ok: true,
            ...(rebasedServerDelta
              ? { rebased: true, serverDelta: redactDeltaForRole(rebasedServerDelta, effectiveRole) }
              : {}),
            ...(bodyData.mode === 'delta'
              ? { committedDelta: redactDeltaForRole(prep.deltaEntry.delta, effectiveRole) }
              : {}),
            revision: prep.nextState.revision,
            updatedAt: prep.nextState.updatedAt,
            updatedBy: prep.nextState.updatedBy,
            serverTimeMs: nowMs,
            storageMode,
          },
        };
      });

      res.status(serializedResult.status).json(serializedResult.body);
    })
  );

  // Bounded in-memory idempotency caches for atomic Surat Jalan endpoints
  const bulkKlopIdemCache = new Map<string, Record<string, unknown>>();
  const forceCompleteIdemCache = new Map<string, Record<string, unknown>>();
  const completeSjIdemCache = new Map<string, Record<string, unknown>>();
  const linkReceiptIdemCache = new Map<string, Record<string, unknown>>();
  const receiptReviewIdemCache = new Map<string, Record<string, unknown>>();
  const createFromReceiptsIdemCache = new Map<string, Record<string, unknown>>();
  const addLineSjIdemCache = new Map<string, Record<string, unknown>>();
  const editLineQtySjIdemCache = new Map<string, Record<string, unknown>>();
  const deleteLineSjIdemCache = new Map<string, Record<string, unknown>>();

  const bulkKlopSubmitSchema = z.object({
    warehouseId: z.string().trim().min(1).max(64).default('gp1'),
    documents: z.array(z.string().trim().min(1).max(256)).min(1).max(500),
    actorName: z.string().trim().max(120).optional().default(''),
    idempotencyKey: z.string().trim().min(8).max(120),
  });
  const forceCompleteSchema = z.object({
    warehouseId: z.string().trim().min(1).max(64).default('gp1'),
    docKey: z.string().trim().min(1).max(256),
    arrivalId: z.string().trim().max(128).optional().default(''),
    attachReceiptIds: z.array(z.string().trim().min(1).max(120)).max(50).optional().default([]),
    reason: z.string().trim().min(5).max(500),
    confirmAdministrativeOverride: z.literal(true),
    confirmWithoutReceipt: z.boolean().optional().default(false),
    actorName: z.string().trim().max(120).optional().default(''),
    idempotencyKey: z.string().trim().min(8).max(120),
  });
  const completeSjSchema = z.object({
    warehouseId: z.string().trim().min(1).max(64).default('gp1'),
    docKey: z.string().trim().min(1).max(256),
    arrivalId: z.string().trim().max(128).optional().default(''),
    reasonCategory: z
      .enum([
        '',
        'KEKURANGAN_SUPPLIER',
        'KELEBIHAN_KIRIM',
        'BARANG_RUSAK_DITOLAK',
        'PERBEDAAN_DOKUMEN',
        'TIDAK_DIKIRIM',
        'LAINNYA',
      ])
      .optional()
      .default(''),
    reason: z.string().trim().max(500).optional().default(''),
    confirmVariance: z.boolean().optional().default(false),
    actorName: z.string().trim().max(120).optional().default(''),
    idempotencyKey: z.string().trim().min(8).max(120),
  });
  const linkReceiptSchema = z.object({
    warehouseId: z.string().trim().min(1).max(64).default('gp1'),
    receiptIds: z.array(z.string().trim().min(1).max(120)).min(1).max(50),
    targetLineId: z.string().trim().min(1).max(120),
    actorName: z.string().trim().max(120).optional().default(''),
    idempotencyKey: z.string().trim().min(8).max(120),
  });
  const receiptReviewSchema = z.object({
    warehouseId: z.string().trim().min(1).max(64).default('gp1'),
    receiptId: z.string().trim().min(1).max(120),
    status: z.enum(['ignored', 'investigate', 'open']),
    note: z.string().trim().max(300).optional().default(''),
    actorName: z.string().trim().max(120).optional().default(''),
    idempotencyKey: z.string().trim().min(8).max(120),
  });
  const createFromReceiptsSchema = z.object({
    warehouseId: z.string().trim().min(1).max(64).default('gp1'),
    mode: z.enum(['draft', 'create']).default('create'),
    receivingId: z.string().trim().max(128).optional().default(''),
    arrivalTime: z.string().trim().max(128).optional().default(''),
    tgl: z.string().trim().min(8).max(32),
    vehiclePlate: z.string().trim().max(64).optional().default(''),
    driverName: z.string().trim().max(128).optional().default(''),
    supplier: z.string().trim().max(128).optional().default(''),
    ket: z.string().trim().max(500).optional().default(''),
    sjs: z
      .array(
        z.object({
          sjNumber: z.string().trim().max(128),
          supplier: z.string().trim().max(128).optional().default(''),
          pos: z
            .array(
              z.object({
                poNumber: z.string().trim().max(128).optional().default(''),
                items: z
                  .array(
                    z.object({
                      sku: z.string().trim().min(1).max(128),
                      barcode: z.string().trim().max(128).optional().default(''),
                      nama: z.string().trim().max(256).optional().default(''),
                      docQty: z.number().int().min(0).optional().default(0),
                      productNote: z.string().trim().max(500).optional().default(''),
                      receiptIds: z.array(z.string().trim().min(1).max(120)).max(200),
                    })
                  )
                  .min(1)
                  .max(300),
              })
            )
            .min(1)
            .max(50),
        })
      )
      .min(1)
      .max(20),
    actorName: z.string().trim().max(120).optional().default(''),
    confirmDuplicateOverride: z.boolean().optional().default(false),
    idempotencyKey: z.string().trim().min(8).max(120),
  });
  const addSjLineSchema = z.object({
    warehouseId: z.string().trim().min(1).max(64).default('gp1'),
    docKey: z.string().trim().min(1).max(256),
    arrivalId: z.string().trim().max(128).optional().default(''),
    poNumber: z.string().trim().min(1).max(128),
    sku: z.string().trim().min(1).max(128),
    barcode: z.string().trim().max(128).optional().default(''),
    nama: z.string().trim().max(256).optional().default(''),
    docQty: z.number().int().min(0).nullable().optional(),
    productNote: z.string().trim().max(500).optional().default(''),
    reason: z.string().trim().max(500).optional().default(''),
    actorName: z.string().trim().max(120).optional().default(''),
    idempotencyKey: z.string().trim().min(8).max(120),
  });
  const editSjLineQtySchema = z.object({
    warehouseId: z.string().trim().min(1).max(64).default('gp1'),
    lineId: z.string().trim().min(1).max(120),
    newDocQty: z.number().int().min(0).nullable(),
    reason: z.string().trim().max(500).optional().default(''),
    actorName: z.string().trim().max(120).optional().default(''),
    idempotencyKey: z.string().trim().min(8).max(120),
  });
  const deleteSjLineSchema = z.object({
    warehouseId: z.string().trim().min(1).max(64).default('gp1'),
    lineId: z.string().trim().min(1).max(120),
    reason: z.string().trim().max(500).optional().default(''),
    actorName: z.string().trim().max(120).optional().default(''),
    idempotencyKey: z.string().trim().min(8).max(120),
  });
  const saveVehicleArrivalSchema = z.object({
    warehouseId: z.string().trim().min(1).max(64).default('gp1'),
    editingArrivalKey: z.string().trim().max(160).optional().default(''),
    lockedSjNumbers: z.array(z.string().trim().max(128)).max(50).optional().default([]),
    draft: z.object({
      arrivalId: z.string().trim().max(128).optional(),
      receivingId: z.string().trim().max(128).optional(),
      arrivalTime: z.string().trim().max(128).optional(),
      tgl: z.string().trim().min(8).max(32),
      vehiclePlate: z.string().trim().max(64),
      driverName: z.string().trim().max(128).optional().default(''),
      supplier: z.string().trim().max(128),
      adminName: z.string().trim().max(120).optional().default(''),
      ket: z.string().trim().max(500).optional().default(''),
      sjs: z
        .array(
          z.object({
            sjNumber: z.string().trim().min(1).max(128),
            supplier: z.string().trim().max(128).optional().default(''),
            pos: z
              .array(
                z.object({
                  poNumber: z.string().trim().min(1).max(128),
                  items: z
                    .array(
                      z.object({
                        id: z.string().trim().max(120).optional(),
                        sku: z.string().trim().min(1).max(128),
                        barcode: z.string().trim().max(128).optional(),
                        nama: z.string().trim().max(256).optional(),
                        qty: z.number().int().min(1),
                        poTargetQty: z.number().int().min(0).optional(),
                        productNote: z.string().trim().max(500).optional(),
                      })
                    )
                    .min(1)
                    .max(300),
                })
              )
              .min(1)
              .max(50),
          })
        )
        .min(1)
        .max(25),
    }),
    actorName: z.string().trim().max(120).optional().default(''),
    idempotencyKey: z.string().trim().min(8).max(120),
  });
  const deleteVehicleArrivalSchema = z.object({
    warehouseId: z.string().trim().min(1).max(64).default('gp1'),
    arrivalKey: z.string().trim().min(1).max(160),
    reason: z.string().trim().max(500).optional().default(''),
    actorName: z.string().trim().max(120).optional().default(''),
    idempotencyKey: z.string().trim().min(8).max(120),
  });
  const saveGp1PackingSchema = z.object({
    warehouseId: z.string().trim().min(1).max(64).default('gp1'),
    lineId: z.string().trim().min(1).max(120),
    qty: z.number().int().min(0),
    actorName: z.string().trim().max(120).optional().default(''),
    idempotencyKey: z.string().trim().min(8).max(120),
  });
  const saveArrivalSjIdemCache = new Map<string, Record<string, unknown>>();
  const deleteArrivalSjIdemCache = new Map<string, Record<string, unknown>>();
  const gp1PackingSjIdemCache = new Map<string, Record<string, unknown>>();

  async function runAtomicSuratJalanMutation(
    res: Response,
    warehouseId: string,
    actorEmail: string,
    nowMs: number,
    idemCache: Map<string, Record<string, unknown>>,
    idemCacheKey: string,
    conflictLabel: string,
    mutateWarehouse: (
      nextWh: Record<string, unknown>
    ) =>
      | { ok: false; status: number; error: string; blockers?: unknown; conflicts?: unknown; code?: string; existingLineId?: string }
      | { ok: true; idempotentReplay?: boolean; [k: string]: unknown }
  ): Promise<void> {
    const cached = idemCache.get(idemCacheKey);
    if (cached) {
      res.json({ ...cached, idempotentReplay: true });
      return;
    }

    const storageMode = hasPostgresConfig() ? 'postgres' : getKvConfig() ? 'kv' : 'file';
    const prepareOnState = (state: SharedWarehouseState) => {
      const prevWh = isPlainObject(state.warehouses?.[warehouseId]) ? state.warehouses[warehouseId] : null;
      if (!prevWh) {
        return { ok: false as const, status: 404, error: `Gudang ${warehouseId} tidak ditemukan.` };
      }
      const nextWh: Record<string, unknown> = {
        ...prevWh,
        suppliers: Array.isArray(prevWh.suppliers) ? [...prevWh.suppliers] : [],
        inboundRegister: (Array.isArray(prevWh.inboundRegister) ? prevWh.inboundRegister : []).map((row) =>
          isPlainObject(row) ? { ...row } : row
        ),
        masuk: (Array.isArray(prevWh.masuk) ? prevWh.masuk : []).map((row) =>
          isPlainObject(row) ? { ...row } : row
        ),
        auditLogs: Array.isArray(prevWh.auditLogs) ? [...prevWh.auditLogs] : [],
      };
      const outcome = mutateWarehouse(nextWh);
      if (outcome.ok === false) {
        return {
          ok: false as const,
          status: outcome.status,
          error: outcome.error,
          blockers: outcome.blockers,
          conflicts: outcome.conflicts,
          code: outcome.code,
          existingLineId: outcome.existingLineId,
        };
      }
      if (outcome.idempotentReplay) {
        return {
          ok: true as const,
          noop: true as const,
          responseBody: { ...outcome, revision: state.revision },
        };
      }
      const nextWarehouses = { ...state.warehouses, [warehouseId]: nextWh };
      const deltaForClients = computeSnapshotDelta(
        state.warehousesMeta,
        state.warehouses,
        state.warehousesMeta,
        nextWarehouses,
        { preserveAuditLogs: false }
      );
      if (!deltaForClients) {
        return {
          ok: true as const,
          noop: true as const,
          responseBody: { ...outcome, revision: state.revision },
        };
      }
      const nextState: SharedWarehouseState = {
        revision: state.revision + 1,
        updatedAt: nowMs,
        updatedBy: actorEmail,
        warehousesMeta: state.warehousesMeta,
        warehouses: nextWarehouses,
      };
      const deltaEntry: DeltaLogEntry = {
        revision: nextState.revision,
        updatedAt: nextState.updatedAt,
        updatedBy: nextState.updatedBy,
        delta: deltaForClients,
      };
      return {
        ok: true as const,
        noop: false as const,
        nextState,
        deltaEntry,
        responseBody: { ...outcome, revision: nextState.revision },
      };
    };

    const rememberIdem = (body: Record<string, unknown>) => {
      if (idemCache.size >= 200) {
        const firstKey = idemCache.keys().next().value;
        if (firstKey) idemCache.delete(firstKey);
      }
      idemCache.set(idemCacheKey, body);
    };

    if (storageMode === 'postgres') {
      let lastErr: { status: number; error: string } | null = null;
      for (let attempt = 0; attempt < 4; attempt++) {
        const currentState = await readSharedWarehouseState(true);
        const outcome = prepareOnState(currentState);
        if (!outcome.ok) {
          res.status(outcome.status).json({
            error: outcome.error,
            ...(outcome.blockers ? { blockers: outcome.blockers } : {}),
            ...(outcome.conflicts ? { conflicts: outcome.conflicts } : {}),
            ...(outcome.code ? { code: outcome.code } : {}),
            ...(outcome.existingLineId ? { existingLineId: outcome.existingLineId } : {}),
          });
          return;
        }
        if (outcome.noop) {
          res.json(outcome.responseBody);
          return;
        }
        let committedBody = outcome.responseBody;
        let validationError: { status: number; error: string; blockers?: unknown; conflicts?: unknown; code?: string; existingLineId?: string } | undefined;
        const cas = await pgCasWarehouseStateWithDelta<SharedWarehouseState, DeltaLogEntry>(
          'sgp:warehouse:state',
          'sgp:warehouse:deltas',
          currentState.revision,
          false,
          (lockedRaw) => {
            const lockedOutcome = prepareOnState(sanitizeWarehouseState(lockedRaw));
            if (lockedOutcome.ok === false) {
              validationError = {
                status: lockedOutcome.status,
                error: lockedOutcome.error,
                blockers: lockedOutcome.blockers,
                conflicts: lockedOutcome.conflicts,
                code: lockedOutcome.code,
                existingLineId: lockedOutcome.existingLineId,
              };
              return { conflict: true };
            }
            committedBody = lockedOutcome.responseBody;
            if (lockedOutcome.noop) return { noop: true };
            return {
              nextState: lockedOutcome.nextState,
              deltaEntry: lockedOutcome.deltaEntry,
              maxDeltaEntries: MAX_DELTA_LOG_ENTRIES,
            };
          }
        );
        if (validationError) {
          res.status(validationError.status).json({
            error: validationError.error,
            ...(validationError.blockers ? { blockers: validationError.blockers } : {}),
            ...(validationError.conflicts ? { conflicts: validationError.conflicts } : {}),
            ...(validationError.code ? { code: validationError.code } : {}),
            ...(validationError.existingLineId ? { existingLineId: validationError.existingLineId } : {}),
          });
          return;
        }
        if (cas.conflict) {
          lastErr = {
            status: 409,
            error: `Dokumen sedang diperbarui Admin lain saat ${conflictLabel}. Silakan coba lagi.`,
          };
          continue;
        }
        if (!cas.ok || (!cas.noop && !cas.nextState)) {
          res.status(503).json({ error: 'Gagal menyimpan perubahan ke database.' });
          return;
        }
        if (cas.noop) {
          res.json(committedBody);
          return;
        }
        memoryWarehouseState = cas.nextState;
        auditIndexCache.clear();
        invalidateServerStockIndexCache();
        await publishWarehouseRevision(cas.nextState.revision);
        const finalResp = { ...committedBody, revision: cas.nextState.revision };
        rememberIdem(finalResp);
        res.json(finalResp);
        return;
      }
      res.status(lastErr?.status || 409).json({
        error: lastErr?.error || `Konflik concurrent saat ${conflictLabel}. Silakan coba ulang.`,
      });
      return;
    }

    const serialized = await runWarehouseMutationSerialized(async () => {
      const currentState = await readSharedWarehouseState();
      const outcome = prepareOnState(currentState);
      if (!outcome.ok) {
        return {
          status: outcome.status,
          body: {
            error: outcome.error,
            ...(outcome.blockers ? { blockers: outcome.blockers } : {}),
            ...(outcome.conflicts ? { conflicts: outcome.conflicts } : {}),
            ...(outcome.code ? { code: outcome.code } : {}),
            ...(outcome.existingLineId ? { existingLineId: outcome.existingLineId } : {}),
          },
        };
      }
      if (outcome.noop) return { status: 200, body: outcome.responseBody };
      await writeSharedWarehouseState(outcome.nextState);
      await appendWarehouseDeltaUnsafe(outcome.deltaEntry);
      rememberIdem(outcome.responseBody);
      return { status: 200, body: outcome.responseBody };
    });
    res.status(serialized.status).json(serialized.body);
  }

  // Strict backend RBAC guard for Surat Jalan endpoints: Stockkeeper is ALWAYS denied (403);
  // Administrative Force Complete is STRICTLY SUPER ADMIN ONLY (403 for Admin & Stockkeeper).
  app.use(
    '/api/surat-jalan',
    asyncHandler(async (req: Request, res: Response) => {
      const [authState, secret] = await Promise.all([
        getAppAuthSessionIfAllowed(req),
        getSessionSecretAsync(),
      ]);
      if (!authState.satisfied) {
        res.status(401).json({ error: 'Silakan masuk dengan email dan password terlebih dahulu.' });
        return;
      }
      const pinSession = verifySessionToken(extractPinToken(req), secret, authState.session?.sub);
      const effectiveRole = resolveRequestRole(authState.session, pinSession);
      if (effectiveRole === 'stockkeeper') {
        res.status(403).json({
          error: 'Role Stockkeeper tidak memiliki akses ke menu atau API Surat Jalan.',
        });
        return;
      }

      const actorRole: 'admin' | 'super_admin' = effectiveRole === 'super_admin' ? 'super_admin' : 'admin';
      const actorEmail = authState.session?.sub || actorRole;

      // === ADMIN & SUPER ADMIN: SELESAIKAN PENERIMAAN (NORMAL + CONFIRMED VARIANCE) ===
      if (req.method === 'GET' && req.path === '/complete/preview') {
        const warehouseId =
          typeof req.query.warehouseId === 'string' && req.query.warehouseId.trim()
            ? req.query.warehouseId.trim().slice(0, 64)
            : 'gp1';
        const docKey =
          typeof req.query.docKey === 'string' && req.query.docKey.trim()
            ? req.query.docKey.trim().slice(0, 256)
            : '';
        const arrivalId =
          typeof req.query.arrivalId === 'string' && req.query.arrivalId.trim()
            ? req.query.arrivalId.trim().slice(0, 128)
            : '';
        if (!docKey) {
          res.status(400).json({ error: 'Parameter docKey wajib diisi.' });
          return;
        }
        const state = await readSharedWarehouseState();
        const wh = isPlainObject(state.warehouses?.[warehouseId]) ? state.warehouses[warehouseId] : null;
        if (!wh) {
          res.status(404).json({ error: `Gudang ${warehouseId} tidak ditemukan.` });
          return;
        }
        const inspection = inspectSuratJalanForCompletion(wh, warehouseId, docKey, arrivalId || undefined);
        if (!inspection) {
          res.status(404).json({ error: 'Dokumen Surat Jalan tidak ditemukan pada gudang ini.' });
          return;
        }
        res.json({ ok: true, revision: state.revision, inspection });
        return;
      }

      if (req.method === 'POST' && req.path === '/complete') {
        const parsed = completeSjSchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({ error: 'Payload Selesaikan Penerimaan tidak valid.' });
          return;
        }
        const {
          warehouseId,
          docKey,
          arrivalId,
          reasonCategory,
          reason,
          confirmVariance,
          actorName,
          idempotencyKey,
        } = parsed.data;
        const nowMs = Date.now();
        const nowWib = formatServerWibDateTime(nowMs);
        await runAtomicSuratJalanMutation(
          res,
          warehouseId,
          actorEmail,
          nowMs,
          completeSjIdemCache,
          `${warehouseId}:${idempotencyKey}`,
          'Selesaikan Penerimaan',
          (nextWh) =>
            executeCompleteSuratJalan(nextWh, warehouseId, docKey, {
              arrivalId: arrivalId || undefined,
              actorName: actorName || actorEmail,
              actorEmail,
              actorRole,
              reasonCategory: (reasonCategory || '') as VarianceReasonCategory | '',
              reason,
              confirmVariance,
              idempotencyKey,
              nowWib,
              nowMs,
            })
        );
        return;
      }

      // === ADMIN & SUPER ADMIN: FITUR 1 & 2 — TAMBAH BARANG, EDIT QTY DOKUMEN, HAPUS BARIS ===
      if (req.method === 'POST' && req.path === '/lines/add') {
        const parsed = addSjLineSchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({ error: 'Data tambah barang ke Surat Jalan tidak valid.' });
          return;
        }
        const {
          warehouseId,
          docKey,
          arrivalId,
          poNumber,
          sku,
          barcode,
          nama,
          docQty,
          productNote,
          reason,
          actorName,
          idempotencyKey,
        } = parsed.data;
        const nowMs = Date.now();
        const nowWib = formatServerWibDateTime(nowMs);
        await runAtomicSuratJalanMutation(
          res,
          warehouseId,
          actorEmail,
          nowMs,
          addLineSjIdemCache,
          `${warehouseId}:${idempotencyKey}`,
          'menambah barang ke Surat Jalan',
          (nextWh) =>
            executeAddLineToSuratJalan(nextWh, warehouseId, {
              docKey,
              arrivalId: arrivalId || undefined,
              poNumber,
              sku,
              barcode,
              nama,
              docQty: docQty === undefined ? null : docQty,
              productNote,
              reason,
              actorName: actorName || actorEmail,
              actorEmail,
              actorRole,
              idempotencyKey,
              nowWib,
              nowMs,
            })
        );
        return;
      }

      if (req.method === 'POST' && req.path === '/lines/edit-qty') {
        const parsed = editSjLineQtySchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({ error: 'Data ubah Qty Dokumen tidak valid.' });
          return;
        }
        const { warehouseId, lineId, newDocQty, reason, actorName, idempotencyKey } = parsed.data;
        const nowMs = Date.now();
        const nowWib = formatServerWibDateTime(nowMs);
        await runAtomicSuratJalanMutation(
          res,
          warehouseId,
          actorEmail,
          nowMs,
          editLineQtySjIdemCache,
          `${warehouseId}:${idempotencyKey}`,
          'mengubah Qty Dokumen',
          (nextWh) =>
            executeEditSuratJalanLineQty(nextWh, warehouseId, {
              lineId,
              newDocQty,
              reason,
              actorName: actorName || actorEmail,
              actorEmail,
              actorRole,
              idempotencyKey,
              nowWib,
              nowMs,
            })
        );
        return;
      }

      if (req.method === 'POST' && req.path === '/lines/delete') {
        const parsed = deleteSjLineSchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({ error: 'Data hapus baris Surat Jalan tidak valid.' });
          return;
        }
        const { warehouseId, lineId, reason, actorName, idempotencyKey } = parsed.data;
        const nowMs = Date.now();
        const nowWib = formatServerWibDateTime(nowMs);
        await runAtomicSuratJalanMutation(
          res,
          warehouseId,
          actorEmail,
          nowMs,
          deleteLineSjIdemCache,
          `${warehouseId}:${idempotencyKey}`,
          'menghapus baris Surat Jalan',
          (nextWh) =>
            executeDeleteSuratJalanLine(nextWh, warehouseId, {
              lineId,
              reason,
              actorName: actorName || actorEmail,
              actorEmail,
              actorRole,
              idempotencyKey,
              nowWib,
              nowMs,
            })
        );
        return;
      }

      if (req.method === 'POST' && req.path === '/arrivals/save') {
        const parsed = saveVehicleArrivalSchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({ error: 'Data kedatangan Surat Jalan tidak valid.' });
          return;
        }
        const { warehouseId, editingArrivalKey, lockedSjNumbers, draft, actorName, idempotencyKey } = parsed.data;
        const nowMs = Date.now();
        const nowWib = formatServerWibDateTime(nowMs);
        await runAtomicSuratJalanMutation(
          res,
          warehouseId,
          actorEmail,
          nowMs,
          saveArrivalSjIdemCache,
          `${warehouseId}:${idempotencyKey}`,
          'menyimpan kedatangan Surat Jalan',
          (nextWh) =>
            executeSaveVehicleArrival(nextWh, warehouseId, {
              editingArrivalKey: editingArrivalKey || undefined,
              lockedSjNumbers,
              draft,
              actorName: actorName || draft.adminName || actorEmail,
              actorEmail,
              actorRole,
              idempotencyKey,
              nowWib,
              nowMs,
            })
        );
        return;
      }

      if (req.method === 'POST' && req.path === '/arrivals/delete') {
        const parsed = deleteVehicleArrivalSchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({ error: 'Data hapus kedatangan tidak valid.' });
          return;
        }
        const { warehouseId, arrivalKey, reason, actorName, idempotencyKey } = parsed.data;
        const nowMs = Date.now();
        const nowWib = formatServerWibDateTime(nowMs);
        await runAtomicSuratJalanMutation(
          res,
          warehouseId,
          actorEmail,
          nowMs,
          deleteArrivalSjIdemCache,
          `${warehouseId}:${idempotencyKey}`,
          'menghapus kedatangan Surat Jalan',
          (nextWh) =>
            executeDeleteVehicleArrival(nextWh, warehouseId, {
              arrivalKey,
              reason,
              actorName: actorName || actorEmail,
              actorEmail,
              actorRole,
              idempotencyKey,
              nowWib,
              nowMs,
            })
        );
        return;
      }

      if (req.method === 'POST' && req.path === '/gp1-packing') {
        const parsed = saveGp1PackingSchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({ error: 'Data Packingan GP1 tidak valid.' });
          return;
        }
        const { warehouseId, lineId, qty, actorName, idempotencyKey } = parsed.data;
        const nowMs = Date.now();
        const nowWib = formatServerWibDateTime(nowMs);
        await runAtomicSuratJalanMutation(
          res,
          warehouseId,
          actorEmail,
          nowMs,
          gp1PackingSjIdemCache,
          `${warehouseId}:${idempotencyKey}`,
          'menyimpan Packingan GP1',
          (nextWh) =>
            executeSaveGp1Packing(nextWh, warehouseId, {
              lineId,
              qty,
              actorName: actorName || actorEmail,
              actorEmail,
              actorRole,
              idempotencyKey,
              nowWib,
              nowMs,
            })
        );
        return;
      }

      // === ADMIN & SUPER ADMIN: AUTO-FILL BUAT KEDATANGAN DARI BARANG MASUK TANPA SJ ===
      if (req.method === 'POST' && req.path === '/create-from-receipts') {
        const parsed = createFromReceiptsSchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({ error: 'Payload Buat Kedatangan dari Barang Masuk tidak valid.' });
          return;
        }
        const {
          warehouseId,
          mode,
          receivingId,
          arrivalTime,
          tgl,
          vehiclePlate,
          driverName,
          supplier,
          ket,
          sjs,
          actorName,
          confirmDuplicateOverride,
          idempotencyKey,
        } = parsed.data;
        const nowMs = Date.now();
        const nowWib = formatServerWibDateTime(nowMs);
        await runAtomicSuratJalanMutation(
          res,
          warehouseId,
          actorEmail,
          nowMs,
          createFromReceiptsIdemCache,
          `${warehouseId}:${idempotencyKey}`,
          'membuat kedatangan dari Barang Masuk',
          (nextWh) =>
            executeCreateArrivalFromReceipts(nextWh, warehouseId, {
              mode,
              receivingId: receivingId || undefined,
              arrivalTime: arrivalTime || undefined,
              tgl,
              vehiclePlate,
              driverName,
              supplier,
              ket,
              sjs,
              actorName: actorName || actorEmail,
              actorEmail,
              actorRole,
              confirmDuplicateOverride,
              idempotencyKey,
              nowWib,
              nowMs,
            })
        );
        return;
      }

      // === ADMIN & SUPER ADMIN: ATOMIC LINK EXISTING BARANG MASUK TO SJ LINE ===
      if (req.method === 'POST' && req.path === '/link-receipt') {
        const parsed = linkReceiptSchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({ error: 'Payload penautan Barang Masuk tidak valid.' });
          return;
        }
        const { warehouseId, receiptIds, targetLineId, actorName, idempotencyKey } = parsed.data;
        const nowMs = Date.now();
        const nowWib = formatServerWibDateTime(nowMs);
        await runAtomicSuratJalanMutation(
          res,
          warehouseId,
          actorEmail,
          nowMs,
          linkReceiptIdemCache,
          `${warehouseId}:${idempotencyKey}`,
          'menghubungkan Barang Masuk',
          (nextWh) =>
            executeLinkReceiptToLine(nextWh, warehouseId, {
              receiptIds,
              targetLineId,
              actorName: actorName || actorEmail,
              actorEmail,
              actorRole,
              idempotencyKey,
              nowWib,
              nowMs,
            })
        );
        return;
      }

      // === ADMIN & SUPER ADMIN: PANEL PERLU PEMERIKSAAN (IGNORE / INVESTIGATE / RESTORE) ===
      if (req.method === 'POST' && req.path === '/receipt-review') {
        const parsed = receiptReviewSchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({ error: 'Payload status pemeriksaan transaksi tidak valid.' });
          return;
        }
        const { warehouseId, receiptId, status, note, actorName, idempotencyKey } = parsed.data;
        const nowMs = Date.now();
        const nowWib = formatServerWibDateTime(nowMs);
        await runAtomicSuratJalanMutation(
          res,
          warehouseId,
          actorEmail,
          nowMs,
          receiptReviewIdemCache,
          `${warehouseId}:${idempotencyKey}`,
          'memperbarui status pemeriksaan',
          (nextWh) =>
            executeReceiptReviewStatus(nextWh, warehouseId, {
              receiptId,
              status,
              note,
              actorName: actorName || actorEmail,
              actorEmail,
              actorRole,
              idempotencyKey,
              nowWib,
              nowMs,
            })
        );
        return;
      }

      // === SUPER ADMIN ONLY: PAKSA SELESAIKAN SURAT JALAN (ADMINISTRATIVE OVERRIDE) ===
      if (req.path === '/force-complete/preview' || req.path === '/force-complete') {
        if (effectiveRole !== 'super_admin') {
          res.status(403).json({
            error: 'Akses ditolak. Fitur Paksa Selesaikan Surat Jalan hanya diperbolehkan untuk Super Admin.',
          });
          return;
        }

        if (req.method === 'GET' && req.path === '/force-complete/preview') {
          const warehouseId =
            typeof req.query.warehouseId === 'string' && req.query.warehouseId.trim()
              ? req.query.warehouseId.trim().slice(0, 64)
              : 'gp1';
          const docKey =
            typeof req.query.docKey === 'string' && req.query.docKey.trim()
              ? req.query.docKey.trim().slice(0, 256)
              : '';
          const arrivalId =
            typeof req.query.arrivalId === 'string' && req.query.arrivalId.trim()
              ? req.query.arrivalId.trim().slice(0, 128)
              : '';
          if (!docKey) {
            res.status(400).json({ error: 'Parameter docKey wajib diisi.' });
            return;
          }
          const state = await readSharedWarehouseState();
          const wh = isPlainObject(state.warehouses?.[warehouseId]) ? state.warehouses[warehouseId] : null;
          if (!wh) {
            res.status(404).json({ error: `Gudang ${warehouseId} tidak ditemukan.` });
            return;
          }
          const inspection = inspectSuratJalanForForceComplete(wh, warehouseId, docKey, arrivalId || undefined);
          if (!inspection) {
            res.status(404).json({ error: 'Dokumen Surat Jalan tidak ditemukan pada gudang ini.' });
            return;
          }
          res.json({
            ok: true,
            revision: state.revision,
            inspection,
          });
          return;
        }

        if (req.method === 'POST' && req.path === '/force-complete') {
          const parsed = forceCompleteSchema.safeParse(req.body);
          if (!parsed.success) {
            res.status(400).json({
              error:
                'Payload Paksa Selesaikan tidak valid. Alasan penyelesaian (min. 5 karakter) dan konfirmasi override administratif wajib diisi.',
            });
            return;
          }
          const {
            warehouseId,
            docKey,
            arrivalId,
            attachReceiptIds,
            reason,
            confirmAdministrativeOverride,
            confirmWithoutReceipt,
            actorName,
            idempotencyKey,
          } = parsed.data;
          const nowMs = Date.now();
          const nowWib = formatServerWibDateTime(nowMs);
          await runAtomicSuratJalanMutation(
            res,
            warehouseId,
            actorEmail,
            nowMs,
            forceCompleteIdemCache,
            `${warehouseId}:${idempotencyKey}`,
            'Selesaikan Administratif',
            (nextWh) =>
              executeForceCompleteSuratJalan(nextWh, warehouseId, docKey, {
                arrivalId: arrivalId || undefined,
                attachReceiptIds,
                superAdminName: actorName || actorEmail,
                superAdminEmail: actorEmail,
                reason,
                confirmAdministrativeOverride,
                confirmWithoutReceipt,
                idempotencyKey,
                nowWib,
                nowMs,
              })
          );
          return;
        }
      }

      if (req.method === 'POST' && req.path === '/bulk-klop') {
        if (effectiveRole !== 'super_admin') {
          res.status(403).json({
            error: 'Akses ditolak. Proses massal Surat Jalan lama hanya diperbolehkan untuk Super Admin.',
          });
          return;
        }
        const parsed = bulkKlopSubmitSchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({
            error: 'Payload Bulk Klop tidak valid. Pilih minimal 1 dan maksimal 500 dokumen Surat Jalan.',
          });
          return;
        }
        const { warehouseId, documents, actorName, idempotencyKey } = parsed.data;
        const idemCacheKey = `${warehouseId}:${idempotencyKey}`;
        const cachedResp = bulkKlopIdemCache.get(idemCacheKey);
        if (cachedResp) {
          res.json({ ...cachedResp, idempotentReplay: true });
          return;
        }

        const actorEmail = authState.session?.sub || 'admin';
        const effectiveActor = actorName || actorEmail;
        const nowMs = Date.now();
        const nowWib = formatServerWibDateTime(nowMs);
        const todayIso = todayServerWibISO(nowMs);
        const storageMode = hasPostgresConfig() ? 'postgres' : getKvConfig() ? 'kv' : 'file';

        const runBulkOnState = (state: SharedWarehouseState) => {
          const prevWh = isPlainObject(state.warehouses?.[warehouseId]) ? state.warehouses[warehouseId] : null;
          if (!prevWh) {
            return { ok: false as const, status: 404, error: `Gudang ${warehouseId} tidak ditemukan.` };
          }
          // Persistent idempotency check inside warehouse auditLogs (survives serverless cold starts!)
          const existingAudit = (Array.isArray(prevWh.auditLogs) ? prevWh.auditLogs : []).find(
            (log) =>
              isPlainObject(log) &&
              log.action === 'BULK_KLOP_SUBMIT' &&
              (log.entity_id === idempotencyKey ||
                (isPlainObject(log.after) && log.after.idempotencyKey === idempotencyKey))
          );
          if (isPlainObject(existingAudit)) {
            const afterObj = isPlainObject(existingAudit.after) ? existingAudit.after : {};
            const replayPayload = {
              ok: true,
              idempotentReplay: true,
              warehouseId,
              revision: state.revision,
              idempotencyKey,
              submittedAt: String(afterObj.submittedAt || existingAudit.timestamp_wib || nowWib),
              actor: String(afterObj.actor || existingAudit.actor || effectiveActor),
              succeeded: [],
              skipped: documents.map((dk) => ({
                docKey: dk,
                sjNumber: dk,
                poNumbers: [],
                tgl: '',
                reason: 'Permintaan Bulk Klop dengan idempotencyKey ini sudah diproses sebelumnya.',
              })),
              failed: [],
              totalSubmittedQty: Number(afterObj.totalSubmittedQty || 0),
              totalSubmittedReceipts: Number(afterObj.totalSubmittedReceipts || 0),
            };
            return { ok: true as const, noop: true as const, responseBody: replayPayload };
          }

          // Deep-clone only the touched warehouse arrays (masuk + auditLogs) for atomic mutation
          const nextWh: Record<string, unknown> = {
            ...prevWh,
            masuk: (Array.isArray(prevWh.masuk) ? prevWh.masuk : []).map((row) =>
              isPlainObject(row) ? { ...row } : row
            ),
            auditLogs: Array.isArray(prevWh.auditLogs) ? [...prevWh.auditLogs] : [],
          };

          const applyRes = applyBulkKlopSubmission(nextWh, documents, {
            actor: effectiveActor,
            idempotencyKey,
            nowWib,
            nowMs,
            todayIso,
          });

          if (!applyRes.mutated) {
            const responseBody = {
              ok: true,
              warehouseId,
              revision: state.revision,
              idempotencyKey,
              submittedAt: nowWib,
              actor: effectiveActor,
              succeeded: applyRes.succeeded,
              skipped: applyRes.skipped,
              failed: applyRes.failed,
              totalSubmittedQty: 0,
              totalSubmittedReceipts: 0,
            };
            return { ok: true as const, noop: true as const, responseBody };
          }

          const nextWarehouses = {
            ...state.warehouses,
            [warehouseId]: nextWh,
          };
          const deltaForClients = computeSnapshotDelta(
            state.warehousesMeta,
            state.warehouses,
            state.warehousesMeta,
            nextWarehouses,
            { preserveAuditLogs: false }
          );
          if (!deltaForClients) {
            const responseBody = {
              ok: true,
              warehouseId,
              revision: state.revision,
              idempotencyKey,
              submittedAt: nowWib,
              actor: effectiveActor,
              succeeded: applyRes.succeeded,
              skipped: applyRes.skipped,
              failed: applyRes.failed,
              totalSubmittedQty: applyRes.totalSubmittedQty,
              totalSubmittedReceipts: applyRes.totalSubmittedReceipts,
            };
            return { ok: true as const, noop: true as const, responseBody };
          }

          // Run server-side Surat Jalan integrity guard as final safety invariant
          const sjInvariantErr = checkSuratJalanApprovals(state.warehouses, nextWarehouses, deltaForClients);
          if (sjInvariantErr) {
            return { ok: false as const, status: 422, error: sjInvariantErr };
          }

          const nextState: SharedWarehouseState = {
            revision: state.revision + 1,
            updatedAt: nowMs,
            updatedBy: actorEmail,
            warehousesMeta: state.warehousesMeta,
            warehouses: nextWarehouses,
          };
          const deltaEntry: DeltaLogEntry = {
            revision: nextState.revision,
            updatedAt: nextState.updatedAt,
            updatedBy: nextState.updatedBy,
            delta: deltaForClients,
          };
          const responseBody = {
            ok: true,
            warehouseId,
            revision: nextState.revision,
            idempotencyKey,
            submittedAt: nowWib,
            actor: effectiveActor,
            succeeded: applyRes.succeeded,
            skipped: applyRes.skipped,
            failed: applyRes.failed,
            totalSubmittedQty: applyRes.totalSubmittedQty,
            totalSubmittedReceipts: applyRes.totalSubmittedReceipts,
          };
          return { ok: true as const, noop: false as const, nextState, deltaEntry, responseBody };
        };

        if (storageMode === 'postgres') {
          let lastError: { status: number; error: string } | null = null;
          for (let attempt = 0; attempt < 4; attempt++) {
            const currentState = await readSharedWarehouseState(true);
            const outcome = runBulkOnState(currentState);
            if (!outcome.ok) {
              res.status(outcome.status).json({ error: outcome.error });
              return;
            }
            if (outcome.noop) {
              res.json(outcome.responseBody);
              return;
            }
            let committedBody = outcome.responseBody;
            let validationError: {status:number; error:string} | undefined;
            const cas = await pgCasWarehouseStateWithDelta<SharedWarehouseState, DeltaLogEntry>(
              'sgp:warehouse:state', 'sgp:warehouse:deltas', currentState.revision, false,
              lockedRaw => {
                const lockedOutcome = runBulkOnState(sanitizeWarehouseState(lockedRaw));
                if (lockedOutcome.ok === false) {
                  validationError = {status:lockedOutcome.status, error:lockedOutcome.error};
                  return {conflict:true};
                }
                committedBody = lockedOutcome.responseBody;
                if (lockedOutcome.noop) return {noop:true};
                return {
                  nextState: lockedOutcome.nextState,
                  deltaEntry: lockedOutcome.deltaEntry,
                  maxDeltaEntries: MAX_DELTA_LOG_ENTRIES,
                };
              }
            );
            if (validationError) {
              res.status(validationError.status).json({error:validationError.error});
              return;
            }
            if (cas.conflict) {
              lastError = { status: 409, error: 'Konflik sinkronisasi concurrent saat Bulk Klop. Silakan coba lagi.' };
              continue;
            }
            if (!cas.ok || (!cas.noop && !cas.nextState)) {
              res.status(503).json({ error: 'Gagal menyimpan perubahan ke database.' });
              return;
            }
            if (cas.noop) {
              res.json(committedBody);
              return;
            }
            memoryWarehouseState = cas.nextState;
            auditIndexCache.clear();
            invalidateServerStockIndexCache();
            await publishWarehouseRevision(cas.nextState.revision);
            const finalResp = { ...committedBody, revision: cas.nextState.revision };
            if (bulkKlopIdemCache.size >= 200) {
              const firstKey = bulkKlopIdemCache.keys().next().value;
              if (firstKey) bulkKlopIdemCache.delete(firstKey);
            }
            bulkKlopIdemCache.set(idemCacheKey, finalResp);
            res.json(finalResp);
            return;
          }
          res.status(lastError?.status || 409).json({
            error: lastError?.error || 'Konflik concurrent saat Bulk Klop. Silakan coba ulang.',
          });
          return;
        }

        const serialized = await runWarehouseMutationSerialized(async () => {
          const currentState = await readSharedWarehouseState();
          const outcome = runBulkOnState(currentState);
          if (!outcome.ok) return { status: outcome.status, body: { error: outcome.error } };
          if (outcome.noop) return { status: 200, body: outcome.responseBody };
          await writeSharedWarehouseState(outcome.nextState);
          await appendWarehouseDeltaUnsafe(outcome.deltaEntry);
          if (bulkKlopIdemCache.size >= 200) {
            const firstKey = bulkKlopIdemCache.keys().next().value;
            if (firstKey) bulkKlopIdemCache.delete(firstKey);
          }
          bulkKlopIdemCache.set(idemCacheKey, outcome.responseBody);
          return { status: 200, body: outcome.responseBody };
        });
        res.status(serialized.status).json(serialized.body);
        return;
      }

      if (req.method === 'GET' && (req.path === '/' || req.path === '' || req.path === '/arrivals')) {
        const warehouseId = typeof req.query.warehouseId === 'string' && req.query.warehouseId.trim()
          ? req.query.warehouseId.trim()
          : 'gp1';
        const state = await readSharedWarehouseState();
        const wh = isPlainObject(state.warehouses?.[warehouseId]) ? state.warehouses[warehouseId] : {};
        const reg = (Array.isArray(wh.inboundRegister) ? wh.inboundRegister : []).filter(
          (r) => isPlainObject(r) && !r.deleted_at
        );
        const masuk = (Array.isArray(wh.masuk) ? wh.masuk : []).filter(
          (r) => isPlainObject(r) && !r.deleted_at
        );
        res.json({
          ok: true,
          warehouseId,
          revision: state.revision,
          inboundRegisterCount: reg.length,
          masukCount: masuk.length,
        });
        return;
      }
      res.status(404).json({ error: 'Endpoint Surat Jalan tidak ditemukan.' });
    })
  );

  app.post(
    '/api/cycle-count/csv',
    asyncHandler(async (req: Request, res: Response) => {
      const [authState, secret] = await Promise.all([
        getAppAuthSessionIfAllowed(req),
        getSessionSecretAsync(),
      ]);
      if (!authState.satisfied) {
        res.status(401).json({ error: 'Silakan masuk dengan email dan password terlebih dahulu.' });
        return;
      }

      const pinSession = verifySessionToken(extractPinToken(req), secret, authState.session?.sub);
      const effectiveRole = resolveRequestRole(authState.session, pinSession);
      if (effectiveRole !== 'super_admin') {
        res.status(403).json({
          error: 'Hanya Super Admin yang berhak mengunduh laporan CSV Cycle Count.',
        });
        return;
      }

      const parsed = csvExportSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Payload ekspor CSV Cycle Count tidak valid.' });
        return;
      }

      const { lines, tgl, warehouseName } = parsed.data;
      const title = `STOK AKHIR ${String(warehouseName || 'ONLINE WAREHOUSE').toUpperCase()} ${formatIndoDateUpper(tgl)}`.trim();

      const csvRows: string[] = [
        [title, '', '', '', '', ''].map(csvSafeCell).join(','),
        ['SKU', 'NAMA PRODUK', 'STOK WMS', 'STOK FISIK', 'SELISIH HARI INI', 'SELISIH SEBELUMNYA'].map(csvSafeCell).join(','),
      ];

      for (const ln of lines) {
        const wms = typeof ln.stokWms === 'number' ? ln.stokWms : typeof ln.sysQty === 'number' ? ln.sysQty : 0;
        const phys = typeof ln.stokFisik === 'number' ? ln.stokFisik : typeof ln.physQty === 'number' ? ln.physQty : null;
        const prevDiff =
          typeof ln.selisihSebelumnya === 'number'
            ? ln.selisihSebelumnya
            : typeof ln.prevDiff === 'number'
              ? ln.prevDiff
              : null;
        const hasPhys = phys !== null && Number.isFinite(phys);
        const totalDiff = hasPhys ? phys - wms : null;
        const todayDiff = hasPhys && totalDiff !== null ? (prevDiff !== null ? totalDiff - prevDiff : totalDiff) : null;

        csvRows.push(
          [
            ln.sku || '',
            ln.nama || '',
            wms,
            hasPhys ? phys : '',
            todayDiff !== null ? todayDiff : '',
            prevDiff !== null ? prevDiff : '',
          ]
            .map(csvSafeCell)
            .join(',')
        );
      }

      const body = '\uFEFF' + csvRows.join('\r\n');
      const safeFileDate = String(tgl || 'report').replace(/[^a-zA-Z0-9_-]/g, '');
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="cycle-count-${safeFileDate}.csv"`);
      res.send(body);
    })
  );

  mountSyncArchivesRoutes(app, {
    authorize: async (req) => {
      const [authState, secret] = await Promise.all([
        getAppAuthSessionIfAllowed(req),
        getSessionSecretAsync(),
      ]);
      if (!authState.satisfied || !authState.session) return null;
      const pinSession = verifySessionToken(extractPinToken(req), secret, authState.session.sub);
      return {
        email: authState.session.sub,
        role: resolveRequestRole(authState.session, pinSession),
      };
    },
    storageMode: getStorageMode,
  });

  mountCombinedCycleCount(app, {
    authorize: async (req) => {
      const authState = await getAppAuthSessionIfAllowed(req);
      if (!authState.satisfied || !authState.session) return null;
      const secret = await getSessionSecretAsync();
      const pin = verifySessionToken(extractPinToken(req), secret, authState.session.sub);
      return { role: resolveRequestRole(authState.session, pin), actor: authState.session.sub };
    },
    readState: () => readSharedWarehouseState(true),
    applyAdjustment: async (request, actor, sessionId, save) => {
      let record: Parameters<typeof save>[1] | null = null;
      let error = '';
      const outcome = await pgCasWarehouseStateWithDelta<SharedWarehouseState,DeltaLogEntry>(
        'sgp:warehouse:state','sgp:warehouse:deltas',request.revision,false,(raw)=>{
          const state=sanitizeWarehouseState(raw);
          const wh=state.warehouses[request.warehouseId];
          if(!wh){error='Gudang tidak ditemukan.';return {conflict:true};}
          const index=getOrComputeWarehouseStockIndex(state.revision,request.warehouseId,wh);
          const row=index.rows.find(r=>r.key===request.key);
          if(!row||row.qty!==request.expected){error='Stok berubah. Muat ulang lokasi sebelum adjustment.';return {conflict:true};}
          const qty=request.target-row.qty;
          const dest=String(request.destination||'').trim().toUpperCase();
          const today=todayServerWibISO(getNowMs());
          if(wh.cutoff&&today<String(wh.cutoff)){error='Tanggal adjustment sebelum cutoff stok.';return {conflict:true};}
          if(qty===0||row.qty<0||request.target<0||!Number.isSafeInteger(qty)){error='Qty adjustment tidak valid.';return {conflict:true};}
          if(dest&&(qty>=0||dest===row.lok||!(Array.isArray(wh.lokasi)&&wh.lokasi.some(l=>String(l).trim().toUpperCase()===dest)))){error='Lokasi tujuan atau qty transfer tidak valid.';return {conflict:true};}
          // Existing stock engine tracks SKU/location, not independently editable batch quantities.
          // Block ambiguous batch-sensitive rows rather than silently corrupting the expiry ledger.
          const batches=Array.isArray(wh.batches)?wh.batches.filter(isPlainObject).filter(b=>!b.deleted_at&&b.status!=='HABIS'&&Number(b.qty)>0&&String(b.sku||'').trim().toUpperCase()===row.sku):[];
          if(batches.length){error='SKU memiliki catatan batch aktif. Gunakan transaksi existing dengan pemilihan batch agar expiry tetap akurat.';return {conflict:true};}
          const id='ccadj_'+crypto.randomUUID();
          const stamp=getNowMs(),timestamp=formatServerWibDateTime(stamp);
          const kind=dest?'pindah':qty>0?'masuk':'keluar';
          const tx={id,tgl:today,sku:row.sku,nama:row.nama,barcode:row.barcode,qty:Math.abs(qty),n:1,ket:'CYCLE COUNT '+sessionId+' | '+request.reason,by:actor,cycleCountId:sessionId,transactionType:dest?'CYCLE_COUNT_TRANSFER':'CYCLE_COUNT_ADJUSTMENT',created_by:actor,updated_by:actor,tx_at:timestamp,...(dest?{dari:row.lok,ke:dest}:{lok:row.lok})};
          const nextWh={...wh,[kind]:[...(Array.isArray(wh[kind])?wh[kind] as unknown[]:[]),tx]};
          const nextWarehouses=stampServerWarehouseState(state.warehouses,{...state.warehouses,[request.warehouseId]:nextWh},actor,stamp,[request.warehouseId]);
          const nextState:SharedWarehouseState={...state,warehouses:nextWarehouses,revision:state.revision+1,updatedAt:stamp,updatedBy:actor};
          const delta=computeSnapshotDelta(state.warehousesMeta,state.warehouses,nextState.warehousesMeta,nextState.warehouses,{preserveAuditLogs:false});
          if(!delta){error='Tidak ada perubahan stok.';return {conflict:true};}
          record={id,at:new Date(stamp).toISOString(),actor,warehouse:request.warehouseId,sku:row.sku,nama:row.nama,lok:row.lok,destination:dest||undefined,barcode:row.barcode,before:row.qty,after:request.target,delta:qty,reason:request.reason,kind:dest?'transfer':'adjust',area:null};
          return {nextState,deltaEntry:{revision:nextState.revision,updatedAt:stamp,updatedBy:actor,delta},maxDeltaEntries:MAX_DELTA_LOG_ENTRIES};
        },async(client)=>{if(!record)throw new Error('Adjustment missing');await save(client,record);}
      );
      if(!outcome.ok||!outcome.nextState)throw new AppHttpError(outcome.conflict?409:503,error||'Adjustment dibatalkan. Muat ulang sesi dan stok sebelum mencoba lagi.');
      memoryWarehouseState=outcome.nextState;
      auditIndexCache.clear();
      invalidateServerStockIndexCache();
      await publishWarehouseRevision(outcome.nextState.revision);
    },
  });

  mountOvertimeModule(app, {
    authorize: async (req) => {
      const [authState, secret] = await Promise.all([
        getAppAuthSessionIfAllowed(req),
        getSessionSecretAsync(),
      ]);
      if (!authState.satisfied) {
        return { authenticated: false, appSub: '', pinRole: 'stockkeeper' };
      }
      const pinSession = verifySessionToken(extractPinToken(req), secret, authState.session?.sub);
      const effectiveRole = resolveRequestRole(authState.session, pinSession);
      return {
        authenticated: true,
        appSub: authState.session?.sub || '',
        pinRole: effectiveRole,
      };
    },
    getSessionSecret: getSessionSecretAsync,
  });

  mountWorkforceModule(app, {
    authorize: async (req) => {
      const [authState, secret] = await Promise.all([
        getAppAuthSessionIfAllowed(req),
        getSessionSecretAsync(),
      ]);
      if (!authState.satisfied) {
        return { authenticated: false, appSub: '', pinRole: 'stockkeeper' };
      }
      const pinSession = verifySessionToken(extractPinToken(req), secret, authState.session?.sub);
      const effectiveRole = resolveRequestRole(authState.session, pinSession);
      return {
        authenticated: true,
        appSub: authState.session?.sub || '',
        pinRole: effectiveRole,
      };
    },
    getSessionSecret: getSessionSecretAsync,
  });

  mountAnchantoModule(app, {
    authorize: async (req) => {
      const [authState, secret] = await Promise.all([
        getAppAuthSessionIfAllowed(req),
        getSessionSecretAsync(),
      ]);
      if (!authState.satisfied) {
        return { authenticated: false, appSub: '', pinRole: 'stockkeeper' };
      }
      const pinSession = verifySessionToken(extractPinToken(req), secret, authState.session?.sub);
      const effectiveRole = resolveRequestRole(authState.session, pinSession);
      return {
        authenticated: true,
        appSub: authState.session?.sub || '',
        pinRole: effectiveRole,
      };
    },
    getSessionSecret: getSessionSecretAsync,
    readWarehouseState: () => readSharedWarehouseState(false),
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return;
    if (err instanceof AppHttpError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    const maybeHttpErr = err as { name?: string; status?: number; message?: string; code?: string } | null;
    if (
      maybeHttpErr &&
      maybeHttpErr.name === 'AppHttpError' &&
      typeof maybeHttpErr.status === 'number' &&
      maybeHttpErr.status >= 400 &&
      maybeHttpErr.status < 600 &&
      typeof maybeHttpErr.message === 'string'
    ) {
      res.status(maybeHttpErr.status).json({
        error: maybeHttpErr.message,
        ...(typeof maybeHttpErr.code === 'string' ? { code: maybeHttpErr.code } : {}),
      });
      return;
    }
    const maybeParseErr = err as { type?: string; status?: number } | null;
    if (maybeParseErr && maybeParseErr.type === 'entity.parse.failed') {
      res.status(400).json({ error: 'Format JSON permintaan tidak valid.' });
      return;
    }
    console.error('Unhandled API error:', err instanceof Error ? err.message : 'unknown');
    res.status(500).json({ error: 'Terjadi kesalahan internal server.' });
  });

  return app;
}

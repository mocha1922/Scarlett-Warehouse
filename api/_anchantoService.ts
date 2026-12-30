import crypto from 'node:crypto';
import zlib from 'node:zlib';
import type { Express, NextFunction, Request, RequestHandler, Response } from 'express';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import {
  buildComparisonReports,
  computeNextScheduledSyncAt,
  computeStockComparison,
  normalizeAnchantoQuantityType,
  normalizeAnchantoSku,
  normalizeWarehouseKey,
  parseNullableNumber,
  resolveScheduleIntervalMinutes,
  selectAnchantoQtyByType,
  type AnchantoQuantityType,
  type AnchantoSchedulePreset,
  type AnchantoSnapshotItemInput,
  type HistoricalSnapshotSummary,
  type ScarlettStockInputRow,
  type WarehouseMappingRule,
} from '../src/app/core/anchantoComparison.js';
import { ensureRelationalSchema } from './_dbSchema.js';
import { getPool, hasPostgresConfig, notifyDomainRevision, redactPgErrorMessage } from './_postgres.js';
import { getOrComputeWarehouseStockIndex } from './_stockEngine.js';
import { AppHttpError, formatServerWibDateTime } from './_storageCore.js';

export interface AnchantoAuthContext {
  authenticated: boolean;
  appSub: string;
  pinRole: 'stockkeeper' | 'admin' | 'super_admin';
}

export interface AnchantoWarehouseStateSnapshot {
  revision: number;
  warehousesMeta: Array<{ id: string; nama: string; legacy?: boolean }>;
  warehouses: Record<string, Record<string, unknown>>;
}

export interface MountAnchantoOptions {
  authorize: (req: Request) => Promise<AnchantoAuthContext>;
  getSessionSecret: () => Promise<Buffer>;
  readWarehouseState: () => Promise<AnchantoWarehouseStateSnapshot>;
}

const ANCHANTO_AUDIT_MODULE = 'Anchanto Stock Comparison';
const WORKER_ONLINE_WINDOW_MS = 90_000;
const STALE_RUNNING_JOB_MS = 15 * 60_000;

declare global {
  var _sgpAnchantoSchemaV1Promise: Promise<void> | undefined;
}

const ANCHANTO_DDL_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS anchanto_connections (
    id SMALLINT PRIMARY KEY CHECK (id = 1),
    portal_url TEXT NOT NULL DEFAULT 'https://scrwms.anchanto.com/login',
    portal_type VARCHAR(16) NOT NULL DEFAULT 'wms' CHECK (portal_type IN ('oms', 'wms', 'custom')),
    username VARCHAR(254) NOT NULL DEFAULT '',
    password_enc TEXT NOT NULL DEFAULT '',
    session_state_enc TEXT NOT NULL DEFAULT '',
    connection_status VARCHAR(32) NOT NULL DEFAULT 'DISCONNECTED',
    auth_status VARCHAR(32) NOT NULL DEFAULT 'NOT_AUTHENTICATED',
    last_login_at TIMESTAMPTZ NULL,
    last_sync_at TIMESTAMPTZ NULL,
    last_error TEXT NOT NULL DEFAULT '',
    worker_token_hash TEXT NOT NULL DEFAULT '',
    worker_token_prefix VARCHAR(24) NOT NULL DEFAULT '',
    updated_by VARCHAR(120) NOT NULL DEFAULT 'system',
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE TABLE IF NOT EXISTS anchanto_settings (
    id SMALLINT PRIMARY KEY CHECK (id = 1),
    quantity_type VARCHAR(24) NOT NULL DEFAULT 'on_hand' CHECK (quantity_type IN ('on_hand', 'available', 'reserved', 'inbound')),
    warehouse_mappings JSONB NOT NULL DEFAULT '[]'::jsonb,
    schedule_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    schedule_preset VARCHAR(24) NOT NULL DEFAULT 'every_6h',
    custom_cron VARCHAR(64) NOT NULL DEFAULT '',
    custom_interval_minutes INTEGER NOT NULL DEFAULT 360,
    max_retries INTEGER NOT NULL DEFAULT 2,
    job_timeout_seconds INTEGER NOT NULL DEFAULT 600,
    next_sync_at TIMESTAMPTZ NULL,
    selector_overrides JSONB NOT NULL DEFAULT '{}'::jsonb,
    updated_by VARCHAR(120) NOT NULL DEFAULT 'system',
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE TABLE IF NOT EXISTS anchanto_worker_heartbeats (
    worker_id VARCHAR(120) PRIMARY KEY,
    hostname VARCHAR(160) NOT NULL DEFAULT '',
    version VARCHAR(40) NOT NULL DEFAULT '',
    playwright_version VARCHAR(40) NOT NULL DEFAULT '',
    status VARCHAR(24) NOT NULL DEFAULT 'IDLE',
    current_job_id VARCHAR(80) NOT NULL DEFAULT '',
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    meta JSONB NOT NULL DEFAULT '{}'::jsonb
  )`,
  `CREATE TABLE IF NOT EXISTS anchanto_sync_jobs (
    id VARCHAR(80) PRIMARY KEY,
    job_type VARCHAR(24) NOT NULL CHECK (job_type IN ('TEST_CONNECTION', 'RECONNECT_SESSION', 'SYNC_NOW', 'SCHEDULED_SYNC')),
    warehouse_scope VARCHAR(120) NOT NULL DEFAULT 'ALL',
    quantity_type VARCHAR(24) NOT NULL DEFAULT 'on_hand',
    status VARCHAR(24) NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED', 'RUNNING', 'WAITING_INTERVENTION', 'COMPLETED', 'FAILED', 'CANCELLED')),
    intervention_reason VARCHAR(40) NOT NULL DEFAULT '',
    triggered_by VARCHAR(120) NOT NULL DEFAULT 'Super Admin',
    worker_id VARCHAR(120) NOT NULL DEFAULT '',
    attempt INTEGER NOT NULL DEFAULT 1,
    max_attempts INTEGER NOT NULL DEFAULT 3,
    started_at TIMESTAMPTZ NULL,
    finished_at TIMESTAMPTZ NULL,
    duration_ms INTEGER NULL,
    total_skus INTEGER NOT NULL DEFAULT 0,
    total_warehouses INTEGER NOT NULL DEFAULT 0,
    total_records INTEGER NOT NULL DEFAULT 0,
    snapshot_id VARCHAR(80) NULL,
    error_code VARCHAR(64) NOT NULL DEFAULT '',
    error_message TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_anchanto_jobs_created ON anchanto_sync_jobs(created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_anchanto_jobs_status ON anchanto_sync_jobs(status, created_at ASC)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_anchanto_active_job_lock
     ON anchanto_sync_jobs(job_type, warehouse_scope)
     WHERE status IN ('QUEUED', 'RUNNING', 'WAITING_INTERVENTION')`,
  `CREATE TABLE IF NOT EXISTS anchanto_snapshots (
    id VARCHAR(80) PRIMARY KEY,
    sync_id VARCHAR(80) NOT NULL UNIQUE REFERENCES anchanto_sync_jobs(id) ON DELETE RESTRICT,
    source VARCHAR(40) NOT NULL DEFAULT 'anchanto_playwright',
    quantity_type_default VARCHAR(24) NOT NULL DEFAULT 'on_hand',
    sync_status VARCHAR(24) NOT NULL DEFAULT 'IN_PROGRESS',
    total_records INTEGER NOT NULL DEFAULT 0,
    total_skus INTEGER NOT NULL DEFAULT 0,
    total_warehouses INTEGER NOT NULL DEFAULT 0,
    warehouses_captured JSONB NOT NULL DEFAULT '[]'::jsonb,
    scarlett_revision INTEGER NULL,
    summary_metrics JSONB NOT NULL DEFAULT '{}'::jsonb,
    captured_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_by VARCHAR(120) NOT NULL DEFAULT 'worker'
  )`,
  `CREATE INDEX IF NOT EXISTS idx_anchanto_snapshots_captured ON anchanto_snapshots(captured_at DESC)`,
  `CREATE TABLE IF NOT EXISTS anchanto_snapshot_items (
    id BIGSERIAL PRIMARY KEY,
    snapshot_id VARCHAR(80) NOT NULL REFERENCES anchanto_snapshots(id) ON DELETE CASCADE,
    sku_raw VARCHAR(120) NOT NULL,
    sku_norm VARCHAR(120) NOT NULL,
    product_name VARCHAR(255) NOT NULL DEFAULT '',
    warehouse_name VARCHAR(160) NOT NULL,
    warehouse_norm VARCHAR(160) NOT NULL,
    on_hand_qty NUMERIC(14,2) NULL,
    available_qty NUMERIC(14,2) NULL,
    reserved_qty NUMERIC(14,2) NULL,
    inbound_qty NUMERIC(14,2) NULL,
    selected_qty NUMERIC(14,2) NULL,
    quantity_type VARCHAR(24) NOT NULL DEFAULT 'on_hand',
    anchanto_updated_at VARCHAR(80) NOT NULL DEFAULT '',
    sync_timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    source VARCHAR(40) NOT NULL DEFAULT 'anchanto_playwright',
    sync_status VARCHAR(24) NOT NULL DEFAULT 'VALID'
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_anchanto_snap_item_unique
     ON anchanto_snapshot_items(snapshot_id, warehouse_norm, sku_norm)`,
  `CREATE INDEX IF NOT EXISTS idx_anchanto_snap_item_sku
     ON anchanto_snapshot_items(sku_norm, snapshot_id)`,
  `CREATE INDEX IF NOT EXISTS idx_anchanto_snap_item_wh
     ON anchanto_snapshot_items(snapshot_id, warehouse_norm)`,
  `CREATE OR REPLACE FUNCTION sgp_guard_anchanto_access()
   RETURNS TRIGGER AS $$
   BEGIN
     IF current_setting('app.anchanto_actor_role', true) NOT IN ('super_admin', 'anchanto_worker') THEN
       RAISE EXCEPTION 'Operasi tabel Anchanto hanya diizinkan melalui otorisasi Super Admin atau Worker terverifikasi.'
         USING ERRCODE = '42501';
     END IF;
     RETURN COALESCE(NEW, OLD);
   END;
   $$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS trg_guard_anchanto_connections ON anchanto_connections`,
  `CREATE TRIGGER trg_guard_anchanto_connections
     BEFORE INSERT OR UPDATE OR DELETE ON anchanto_connections
     FOR EACH ROW EXECUTE FUNCTION sgp_guard_anchanto_access()`,
  `DROP TRIGGER IF EXISTS trg_guard_anchanto_settings ON anchanto_settings`,
  `CREATE TRIGGER trg_guard_anchanto_settings
     BEFORE INSERT OR UPDATE OR DELETE ON anchanto_settings
     FOR EACH ROW EXECUTE FUNCTION sgp_guard_anchanto_access()`,
  `DROP TRIGGER IF EXISTS trg_guard_anchanto_jobs ON anchanto_sync_jobs`,
  `CREATE TRIGGER trg_guard_anchanto_jobs
     BEFORE INSERT OR UPDATE OR DELETE ON anchanto_sync_jobs
     FOR EACH ROW EXECUTE FUNCTION sgp_guard_anchanto_access()`,
  `DROP TRIGGER IF EXISTS trg_guard_anchanto_snapshots ON anchanto_snapshots`,
  `CREATE TRIGGER trg_guard_anchanto_snapshots
     BEFORE INSERT OR UPDATE OR DELETE ON anchanto_snapshots
     FOR EACH ROW EXECUTE FUNCTION sgp_guard_anchanto_access()`,
  `DROP TRIGGER IF EXISTS trg_guard_anchanto_items ON anchanto_snapshot_items`,
  `CREATE TRIGGER trg_guard_anchanto_items
     BEFORE INSERT OR UPDATE OR DELETE ON anchanto_snapshot_items
     FOR EACH ROW EXECUTE FUNCTION sgp_guard_anchanto_access()`,
];

// =========================================================================
// AES-256-GCM CREDENTIAL & SESSION ENCRYPTION (NEVER RETURNED TO FRONTEND)
// =========================================================================
async function deriveEncryptionKey(getSessionSecret: () => Promise<Buffer>): Promise<Buffer> {
  const dedicated = String(process.env.ANCHANTO_ENCRYPTION_KEY || '').trim();
  if (dedicated.length >= 16) {
    return crypto.createHash('sha256').update(dedicated, 'utf8').digest();
  }
  const baseSecret = await getSessionSecret();
  return crypto
    .createHmac('sha256', baseSecret)
    .update('scarlett-anchanto-credential-key-v1')
    .digest();
}

function encryptSecret(plaintext: string, key: Buffer): string {
  if (!plaintext) return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    v: 1,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: encrypted.toString('base64'),
  });
}

function decryptSecret(ciphertextJson: string, key: Buffer): string {
  if (!ciphertextJson) return '';
  try {
    const parsed = JSON.parse(ciphertextJson) as { v?: number; iv?: string; tag?: string; data?: string };
    if (!parsed?.iv || !parsed?.tag || !parsed?.data) return '';
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(parsed.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(parsed.tag, 'base64'));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(parsed.data, 'base64')),
      decipher.final(),
    ]);
    return plain.toString('utf8');
  } catch {
    return '';
  }
}

function hashWorkerToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

function timingSafeHexEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
  } catch {
    return false;
  }
}

function sanitizePortalUrl(raw: string): string {
  const trimmed = String(raw || '').trim();
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new AppHttpError(400, 'URL portal Anchanto harus menggunakan protokol https:// atau http://.');
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

// =========================================================================
// DB HELPERS & TRANSACTION WRAPPER WITH SESSION GUC ROLE GUARD
// =========================================================================
async function ensureAnchantoSchema(pool: Pool): Promise<void> {
  await ensureRelationalSchema();
  if (!globalThis._sgpAnchantoSchemaV1Promise) {
    globalThis._sgpAnchantoSchemaV1Promise = (async () => {
      for (const ddl of ANCHANTO_DDL_STATEMENTS) {
        await pool.query(ddl);
      }
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT set_config('app.anchanto_actor_role', 'super_admin', true)`);
        await client.query(
          `INSERT INTO anchanto_connections (id) VALUES (1) ON CONFLICT (id) DO NOTHING`
        );
        await client.query(
          `INSERT INTO anchanto_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING`
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    })().catch((err) => {
      globalThis._sgpAnchantoSchemaV1Promise = undefined;
      throw err;
    });
  }
  await globalThis._sgpAnchantoSchemaV1Promise;
}

function requirePool(): Pool {
  if (!hasPostgresConfig()) {
    throw new AppHttpError(503, 'Database PostgreSQL belum terkonfigurasi untuk modul Anchanto Stock Comparison.');
  }
  const pool = getPool();
  if (!pool) {
    throw new AppHttpError(503, 'Koneksi pool PostgreSQL tidak tersedia.');
  }
  return pool;
}

async function withAnchantoTx<T>(
  pool: Pool,
  actorRole: 'super_admin' | 'anchanto_worker',
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  await ensureAnchantoSchema(pool);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.anchanto_actor_role', $1, true)`, [actorRole]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function writeAnchantoAudit(
  client: PoolClient | Pool,
  params: {
    actorEmail: string;
    actorName?: string;
    actorRole?: string;
    action: string;
    entityId?: string;
    entityLabel?: string;
    summary: string;
    statusLabel?: string;
    before?: unknown;
    after?: unknown;
  }
): Promise<void> {
  const id = `anc_aud_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  await client.query(
    `INSERT INTO audit_logs (
       id, warehouse_id, actor_email, actor_name, actor_role,
       module, action, entity_id, entity_label, summary,
       status_label, before_json, after_json, source, timestamp_wib
     ) VALUES ($1, 'ALL', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12::jsonb, 'server', $13)`,
    [
      id,
      String(params.actorEmail || '').slice(0, 254),
      String(params.actorName || params.actorEmail || 'Super Admin').slice(0, 120),
      String(params.actorRole || 'super_admin').slice(0, 32),
      ANCHANTO_AUDIT_MODULE,
      params.action.slice(0, 64),
      String(params.entityId || '').slice(0, 120),
      String(params.entityLabel || '').slice(0, 200),
      params.summary,
      String(params.statusLabel || 'SELESAI').slice(0, 40),
      params.before !== undefined ? JSON.stringify(params.before) : null,
      params.after !== undefined ? JSON.stringify(params.after) : null,
      formatServerWibDateTime(),
    ]
  );
}

// =========================================================================
// RATE LIMITING FOR SENSITIVE SUPER ADMIN & WORKER OPERATIONS
// =========================================================================
const anchantoRateBuckets = new Map<string, { count: number; resetAt: number }>();

function checkAnchantoRateLimit(key: string, maxRequests: number, windowMs: number): void {
  const now = Date.now();
  const cur = anchantoRateBuckets.get(key);
  if (!cur || now > cur.resetAt) {
    if (anchantoRateBuckets.size > 500) anchantoRateBuckets.clear();
    anchantoRateBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return;
  }
  if (cur.count >= maxRequests) {
    throw new AppHttpError(429, 'Terlalu banyak permintaan dalam waktu singkat. Coba beberapa saat lagi.');
  }
  cur.count += 1;
}

// =========================================================================
// SCARLETT WAREHOUSE STOCK READER (READ-ONLY SINGLE SOURCE OF TRUTH)
// =========================================================================
function extractScarlettStockRows(state: AnchantoWarehouseStateSnapshot): {
  warehousesMeta: Array<{ id: string; nama: string }>;
  rows: ScarlettStockInputRow[];
} {
  const warehousesMeta = (state.warehousesMeta || []).map((w) => ({
    id: String(w.id),
    nama: String(w.nama || w.id),
  }));
  const rows: ScarlettStockInputRow[] = [];

  for (const wm of warehousesMeta) {
    const wh = state.warehouses?.[wm.id];
    if (!wh || typeof wh !== 'object') continue;
    const index = getOrComputeWarehouseStockIndex(state.revision, wm.id, wh);
    for (const skuRow of index.skuRows) {
      if (skuRow.isInvalidSku) continue;
      rows.push({
        sku: skuRow.sku,
        productName: skuRow.nama || skuRow.sku,
        warehouseId: wm.id,
        warehouseName: wm.nama,
        qty: Number(skuRow.totalQty || 0),
        locationCount: skuRow.locationCount,
        lastUpdated: skuRow.lastAtWib || '',
      });
    }
  }

  return { warehousesMeta, rows };
}

// =========================================================================
// VALIDATION SCHEMAS
// =========================================================================
const connectionUpdateSchema = z.object({
  portalUrl: z.string().trim().min(8).max(400),
  portalType: z.enum(['oms', 'wms', 'custom']).default('oms'),
  username: z.string().trim().min(1).max(254),
  password: z.string().max(256).optional(),
});

const warehouseMappingSchema = z.object({
  anchantoWarehouse: z.string().trim().min(1).max(160),
  scarlettWarehouseId: z.string().trim().min(1).max(64),
  scarlettWarehouseName: z.string().trim().max(160).optional().default(''),
  enabled: z.boolean().optional().default(true),
});

const settingsUpdateSchema = z.object({
  quantityType: z.enum(['on_hand', 'available', 'reserved', 'inbound']),
  warehouseMappings: z.array(warehouseMappingSchema).max(100),
  scheduleEnabled: z.boolean(),
  schedulePreset: z.enum(['every_1h', 'every_3h', 'every_6h', 'every_12h', 'daily', 'custom']),
  customCron: z.string().trim().max(64).optional().default(''),
  customIntervalMinutes: z.coerce.number().int().min(15).max(10080).optional().default(360),
  maxRetries: z.coerce.number().int().min(0).max(5).optional().default(2),
  jobTimeoutSeconds: z.coerce.number().int().min(60).max(1800).optional().default(300),
  selectorOverrides: z.record(z.string(), z.string().max(300)).optional().default({}),
});

const triggerSyncSchema = z.object({
  warehouseScope: z.string().trim().min(1).max(120).optional().default('ALL'),
  quantityType: z.enum(['on_hand', 'available', 'reserved', 'inbound']).optional(),
});

const workerHeartbeatSchema = z.object({
  workerId: z.string().trim().min(2).max(120),
  hostname: z.string().trim().max(160).optional().default(''),
  version: z.string().trim().max(40).optional().default('1.0.0'),
  playwrightVersion: z.string().trim().max(40).optional().default(''),
  status: z.enum(['IDLE', 'BUSY', 'PAUSED']).optional().default('IDLE'),
  currentJobId: z.string().trim().max(80).optional().default(''),
  meta: z.record(z.string(), z.unknown()).optional().default({}),
});

const workerBatchItemSchema = z.object({
  sku: z.string().trim().min(1).max(120),
  productName: z.string().trim().max(255).optional().default(''),
  warehouse: z.string().trim().min(1).max(160),
  onHandStock: z.union([z.number(), z.string(), z.null()]).optional().default(null),
  availableStock: z.union([z.number(), z.string(), z.null()]).optional().default(null),
  reservedStock: z.union([z.number(), z.string(), z.null()]).optional().default(null),
  inboundStock: z.union([z.number(), z.string(), z.null()]).optional().default(null),
  lastUpdated: z.string().trim().max(80).optional().default(''),
});

const workerBatchBodySchema = z.object({
  workerId: z.string().trim().min(2).max(120),
  snapshotId: z.string().trim().min(4).max(80).optional(),
  batchIndex: z.coerce.number().int().min(0).optional().default(0),
  items: z.array(workerBatchItemSchema).max(2000).optional(),
  itemsGzipBase64: z.string().max(4_000_000).optional(),
});

const workerCompleteSchema = z.object({
  workerId: z.string().trim().min(2).max(120),
  snapshotId: z.string().trim().max(80).optional(),
  warehousesCaptured: z.array(z.string().trim().max(160)).max(200).optional().default([]),
  durationMs: z.coerce.number().int().min(0).max(86_400_000).optional(),
  message: z.string().trim().max(500).optional().default(''),
});

const workerFailSchema = z.object({
  workerId: z.string().trim().min(2).max(120),
  errorCode: z.string().trim().min(1).max(64),
  errorMessage: z.string().trim().min(1).max(1000),
  interventionReason: z.enum(['', 'OTP_REQUIRED', 'MFA_REQUIRED', 'CAPTCHA_REQUIRED']).optional().default(''),
  retryable: z.boolean().optional().default(false),
  durationMs: z.coerce.number().int().min(0).max(86_400_000).optional(),
});

const workerSessionSchema = z.object({
  workerId: z.string().trim().min(2).max(120),
  storageStateJson: z.string().min(2).max(2_000_000),
  authenticatedAs: z.string().trim().max(254).optional().default(''),
});

// =========================================================================
// MAIN EXPRESS MODULE MOUNT
// =========================================================================
export function mountAnchantoModule(app: Express, options: MountAnchantoOptions): void {
  const asyncWrap =
    (fn: (req: Request, res: Response, next: NextFunction) => Promise<void>): RequestHandler =>
    (req, res, next) => {
      void fn(req, res, next).catch(next);
    };

  // STRICT LAYER 2 GUARD: SUPER ADMIN ONLY for all user-facing Anchanto endpoints
  const requireSuperAdmin = async (req: Request): Promise<AnchantoAuthContext> => {
    const ctx = await options.authorize(req);
    if (!ctx.authenticated) {
      throw new AppHttpError(401, 'Silakan login terlebih dahulu untuk mengakses Anchanto Stock Comparison.');
    }
    if (ctx.pinRole !== 'super_admin') {
      throw new AppHttpError(403, 'Akses ditolak. Modul Anchanto Stock Comparison hanya untuk Super Admin.');
    }
    return ctx;
  };

  // STRICT SERVICE-TO-SERVICE AUTH FOR STANDALONE PLAYWRIGHT WORKER
  const requireWorkerAuth = async (req: Request, pool: Pool): Promise<void> => {
    const authHdr = String(req.headers.authorization || '').trim();
    const bearer = authHdr.toLowerCase().startsWith('bearer ') ? authHdr.slice(7).trim() : '';
    const token = bearer || String(req.headers['x-anchanto-worker-token'] || '').trim();
    if (!token || token.length < 16) {
      throw new AppHttpError(401, 'Worker service token tidak ditemukan atau tidak valid.');
    }
    checkAnchantoRateLimit('worker_auth', 240, 60_000);

    const envSecret = String(process.env.ANCHANTO_WORKER_SECRET || '').trim();
    if (envSecret && envSecret.length >= 16 && timingSafeHexEqual(hashWorkerToken(token), hashWorkerToken(envSecret))) {
      return;
    }

    await ensureAnchantoSchema(pool);
    const res = await pool.query<{ worker_token_hash: string }>(
      `SELECT worker_token_hash FROM anchanto_connections WHERE id = 1 LIMIT 1`
    );
    const storedHash = String(res.rows[0]?.worker_token_hash || '').trim();
    if (storedHash && timingSafeHexEqual(hashWorkerToken(token), storedHash)) {
      return;
    }

    throw new AppHttpError(403, 'Autentikasi Playwright Worker gagal. Periksa Worker Token.');
  };

  async function loadSnapshotItems(pool: Pool, snapshotId: string): Promise<AnchantoSnapshotItemInput[]> {
    const res = await pool.query<{
      sku_raw: string;
      sku_norm: string;
      product_name: string;
      warehouse_name: string;
      warehouse_norm: string;
      on_hand_qty: string | number | null;
      available_qty: string | number | null;
      reserved_qty: string | number | null;
      inbound_qty: string | number | null;
      selected_qty: string | number | null;
      quantity_type: string;
      anchanto_updated_at: string;
      sync_timestamp: Date | string;
      source: string;
      sync_status: string;
    }>(
      `SELECT sku_raw, sku_norm, product_name, warehouse_name, warehouse_norm,
              on_hand_qty, available_qty, reserved_qty, inbound_qty, selected_qty,
              quantity_type, anchanto_updated_at, sync_timestamp, source, sync_status
       FROM anchanto_snapshot_items
       WHERE snapshot_id = $1
       ORDER BY warehouse_norm ASC, sku_norm ASC`,
      [snapshotId]
    );
    return res.rows.map((r) => ({
      skuRaw: r.sku_raw,
      skuNorm: r.sku_norm,
      productName: r.product_name,
      warehouseName: r.warehouse_name,
      warehouseNorm: r.warehouse_norm,
      onHandQty: parseNullableNumber(r.on_hand_qty),
      availableQty: parseNullableNumber(r.available_qty),
      reservedQty: parseNullableNumber(r.reserved_qty),
      inboundQty: parseNullableNumber(r.inbound_qty),
      selectedQty: parseNullableNumber(r.selected_qty),
      quantityType: normalizeAnchantoQuantityType(r.quantity_type),
      anchantoUpdatedAt: r.anchanto_updated_at || '',
      syncTimestamp: r.sync_timestamp instanceof Date ? r.sync_timestamp.toISOString() : String(r.sync_timestamp || ''),
      source: r.source,
      syncStatus: r.sync_status,
    }));
  }

  async function loadSettingsRow(pool: Pool) {
    await ensureAnchantoSchema(pool);
    const res = await pool.query<{
      quantity_type: string;
      warehouse_mappings: unknown;
      schedule_enabled: boolean;
      schedule_preset: string;
      custom_cron: string;
      custom_interval_minutes: number;
      max_retries: number;
      job_timeout_seconds: number;
      next_sync_at: Date | string | null;
      selector_overrides: unknown;
      updated_by: string;
      updated_at: Date | string;
    }>(`SELECT * FROM anchanto_settings WHERE id = 1 LIMIT 1`);
    const row = res.rows[0];
    const mappings: WarehouseMappingRule[] = Array.isArray(row?.warehouse_mappings)
      ? (row.warehouse_mappings as WarehouseMappingRule[])
      : [];
    const selectorOverrides: Record<string, string> =
      row?.selector_overrides && typeof row.selector_overrides === 'object' && !Array.isArray(row.selector_overrides)
        ? (row.selector_overrides as Record<string, string>)
        : {};
    return {
      quantityType: normalizeAnchantoQuantityType(row?.quantity_type || 'on_hand'),
      warehouseMappings: mappings,
      scheduleEnabled: Boolean(row?.schedule_enabled),
      schedulePreset: (row?.schedule_preset || 'every_6h') as AnchantoSchedulePreset,
      customCron: String(row?.custom_cron || ''),
      customIntervalMinutes: Number(row?.custom_interval_minutes || 360),
      maxRetries: Number(row?.max_retries ?? 2),
      jobTimeoutSeconds: Number(row?.job_timeout_seconds || 300),
      nextSyncAt: row?.next_sync_at ? new Date(row.next_sync_at).toISOString() : null,
      selectorOverrides,
      updatedBy: String(row?.updated_by || 'system'),
      updatedAt: row?.updated_at ? new Date(row.updated_at).toISOString() : null,
    };
  }

  async function getWorkersSummary(pool: Pool) {
    const res = await pool.query<{
      worker_id: string;
      hostname: string;
      version: string;
      playwright_version: string;
      status: string;
      current_job_id: string;
      last_seen_at: Date | string;
    }>(
      `SELECT worker_id, hostname, version, playwright_version, status, current_job_id, last_seen_at
       FROM anchanto_worker_heartbeats
       ORDER BY last_seen_at DESC
       LIMIT 10`
    );
    const now = Date.now();
    const workers = res.rows.map((w) => {
      const seenMs = new Date(w.last_seen_at).getTime();
      const online = Number.isFinite(seenMs) && now - seenMs <= WORKER_ONLINE_WINDOW_MS;
      return {
        workerId: w.worker_id,
        hostname: w.hostname,
        version: w.version,
        playwrightVersion: w.playwright_version,
        status: online ? w.status : 'OFFLINE',
        online,
        currentJobId: w.current_job_id,
        lastSeenAt: new Date(w.last_seen_at).toISOString(),
      };
    });
    return {
      anyOnline: workers.some((w) => w.online),
      workers,
    };
  }

  async function expireStaleRunningJobs(pool: Pool): Promise<void> {
    await withAnchantoTx(pool, 'anchanto_worker', async (client) => {
      await client.query(
        `UPDATE anchanto_sync_jobs
         SET status = 'FAILED',
             error_code = 'WORKER_TIMEOUT',
             error_message = 'Worker berhenti merespons melebihi batas waktu eksekusi.',
             finished_at = NOW(),
             updated_at = NOW()
         WHERE status = 'RUNNING'
           AND started_at IS NOT NULL
           AND started_at < NOW() - ($1::int * INTERVAL '1 millisecond')`,
        [STALE_RUNNING_JOB_MS]
      );
    });
  }

  // =========================================================================
  // 1. CONNECTION MANAGEMENT (SUPER ADMIN ONLY)
  // =========================================================================
  app.get(
    '/api/anchanto/connection',
    asyncWrap(async (req, res) => {
      await requireSuperAdmin(req);
      const pool = requirePool();
      await ensureAnchantoSchema(pool);

      const [connRes, workerInfo, activeJobsRes, settings] = await Promise.all([
        pool.query<{
          portal_url: string;
          portal_type: string;
          username: string;
          password_enc: string;
          session_state_enc: string;
          connection_status: string;
          auth_status: string;
          last_login_at: Date | string | null;
          last_sync_at: Date | string | null;
          last_error: string;
          worker_token_hash: string;
          worker_token_prefix: string;
          updated_by: string;
          updated_at: Date | string;
        }>(`SELECT * FROM anchanto_connections WHERE id = 1 LIMIT 1`),
        getWorkersSummary(pool),
        pool.query<{
          id: string;
          job_type: string;
          status: string;
          intervention_reason: string;
          warehouse_scope: string;
          started_at: Date | string | null;
          created_at: Date | string;
          error_message: string;
        }>(
          `SELECT id, job_type, status, intervention_reason, warehouse_scope, started_at, created_at, error_message
           FROM anchanto_sync_jobs
           WHERE status IN ('QUEUED', 'RUNNING', 'WAITING_INTERVENTION')
           ORDER BY created_at DESC
           LIMIT 5`
        ),
        loadSettingsRow(pool),
      ]);

      const c = connRes.rows[0];
      const hasEnvWorkerSecret = String(process.env.ANCHANTO_WORKER_SECRET || '').trim().length >= 16;

      // NEVER return password_enc, plaintext password, or session_state_enc to frontend!
      res.json({
        ok: true,
        connection: {
          portalUrl: c?.portal_url || 'https://oms.anchanto.com',
          portalType: c?.portal_type || 'oms',
          username: c?.username || '',
          hasPassword: Boolean(c?.password_enc),
          hasSavedSession: Boolean(c?.session_state_enc),
          connectionStatus: c?.connection_status || 'DISCONNECTED',
          authStatus: c?.auth_status || 'NOT_AUTHENTICATED',
          lastSuccessfulLogin: c?.last_login_at ? new Date(c.last_login_at).toISOString() : null,
          lastSuccessfulSync: c?.last_sync_at ? new Date(c.last_sync_at).toISOString() : null,
          lastError: c?.last_error || '',
          workerTokenConfigured: Boolean(c?.worker_token_hash) || hasEnvWorkerSecret,
          workerTokenPrefix: c?.worker_token_prefix || (hasEnvWorkerSecret ? 'ENV:ANCHANTO_WORKER_SECRET' : ''),
          updatedBy: c?.updated_by || 'system',
          updatedAt: c?.updated_at ? new Date(c.updated_at).toISOString() : null,
        },
        worker: workerInfo,
        schedule: {
          enabled: settings.scheduleEnabled,
          preset: settings.schedulePreset,
          nextSyncAt: settings.nextSyncAt,
          quantityType: settings.quantityType,
        },
        activeJobs: activeJobsRes.rows.map((j) => ({
          id: j.id,
          jobType: j.job_type,
          status: j.status,
          interventionReason: j.intervention_reason,
          warehouseScope: j.warehouse_scope,
          startedAt: j.started_at ? new Date(j.started_at).toISOString() : null,
          createdAt: new Date(j.created_at).toISOString(),
          errorMessage: j.error_message,
        })),
      });
    })
  );

  app.put(
    '/api/anchanto/connection',
    asyncWrap(async (req, res) => {
      const auth = await requireSuperAdmin(req);
      checkAnchantoRateLimit(`anc_conn_${auth.appSub}`, 20, 60_000);
      const parsed = connectionUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppHttpError(400, 'Data koneksi Anchanto tidak valid. Periksa URL portal dan username/email.');
      }
      const portalUrl = sanitizePortalUrl(parsed.data.portalUrl);
      const pool = requirePool();
      const encKey = await deriveEncryptionKey(options.getSessionSecret);

      const result = await withAnchantoTx(pool, 'super_admin', async (client) => {
        const curRes = await client.query<{
          username: string;
          password_enc: string;
          portal_url: string;
        }>(`SELECT username, password_enc, portal_url FROM anchanto_connections WHERE id = 1 FOR UPDATE`);
        const prev = curRes.rows[0];
        const rawPassword = String(parsed.data.password || '');
        const nextPasswordEnc = rawPassword
          ? encryptSecret(rawPassword, encKey)
          : prev?.password_enc || '';
        if (!nextPasswordEnc) {
          throw new AppHttpError(400, 'Password Anchanto wajib diisi saat pertama kali menghubungkan akun.');
        }

        const credsChanged =
          Boolean(rawPassword) ||
          prev?.username !== parsed.data.username ||
          prev?.portal_url !== portalUrl;

        await client.query(
          `UPDATE anchanto_connections
           SET portal_url = $1,
               portal_type = $2,
               username = $3,
               password_enc = $4,
               session_state_enc = CASE WHEN $5::boolean THEN '' ELSE session_state_enc END,
               connection_status = CASE WHEN $5::boolean THEN 'CONFIGURED' ELSE connection_status END,
               auth_status = CASE WHEN $5::boolean THEN 'PENDING_VERIFICATION' ELSE auth_status END,
               last_error = CASE WHEN $5::boolean THEN '' ELSE last_error END,
               updated_by = $6,
               updated_at = NOW()
           WHERE id = 1`,
          [portalUrl, parsed.data.portalType, parsed.data.username, nextPasswordEnc, credsChanged, auth.appSub || 'Super Admin']
        );

        await writeAnchantoAudit(client, {
          actorEmail: auth.appSub,
          action: prev?.username ? 'UPDATE_CREDENTIALS' : 'CONNECT_ACCOUNT',
          entityId: 'anchanto_connection_1',
          entityLabel: `${parsed.data.portalType.toUpperCase()} · ${parsed.data.username}`,
          summary: `Simpan kredensial terenkripsi Anchanto (${parsed.data.username} @ ${portalUrl}) — password terenkripsi AES-256-GCM`,
          after: {
            portalUrl,
            portalType: parsed.data.portalType,
            username: parsed.data.username,
            passwordUpdated: Boolean(rawPassword),
          },
        });
        return { credsChanged };
      });

      void notifyDomainRevision('anchanto', Date.now(), pool);
      res.json({
        ok: true,
        message: result.credsChanged
          ? 'Kredensial Anchanto tersimpan terenkripsi (AES-256-GCM). Jalankan Test Connection saat Playwright Worker aktif.'
          : 'Pengaturan koneksi Anchanto diperbarui.',
      });
    })
  );

  app.post(
    '/api/anchanto/connection/disconnect',
    asyncWrap(async (req, res) => {
      const auth = await requireSuperAdmin(req);
      const pool = requirePool();

      await withAnchantoTx(pool, 'super_admin', async (client) => {
        await client.query(
          `UPDATE anchanto_connections
           SET username = '',
               password_enc = '',
               session_state_enc = '',
               connection_status = 'DISCONNECTED',
               auth_status = 'NOT_AUTHENTICATED',
               last_error = '',
               updated_by = $1,
               updated_at = NOW()
           WHERE id = 1`,
          [auth.appSub || 'Super Admin']
        );
        await client.query(
          `UPDATE anchanto_sync_jobs
           SET status = 'CANCELLED',
               error_message = 'Dibatalkan karena akun Anchanto diputuskan oleh Super Admin.',
               finished_at = NOW(),
               updated_at = NOW()
           WHERE status IN ('QUEUED', 'WAITING_INTERVENTION')`
        );
        await writeAnchantoAudit(client, {
          actorEmail: auth.appSub,
          action: 'DISCONNECT_ACCOUNT',
          entityId: 'anchanto_connection_1',
          entityLabel: 'Anchanto Account',
          summary: 'Putuskan koneksi akun Anchanto & hapus kredensial/session tersimpan (snapshot historis tetap dijaga untuk audit)',
        });
      });

      void notifyDomainRevision('anchanto', Date.now(), pool);
      res.json({ ok: true, message: 'Koneksi Anchanto diputuskan dan kredensial/session telah dihapus dengan aman.' });
    })
  );

  app.post(
    '/api/anchanto/worker-token/rotate',
    asyncWrap(async (req, res) => {
      const auth = await requireSuperAdmin(req);
      checkAnchantoRateLimit(`anc_rot_${auth.appSub}`, 10, 60_000);
      const pool = requirePool();

      const rawToken = `ancw_${crypto.randomBytes(28).toString('base64url')}`;
      const tokenHash = hashWorkerToken(rawToken);
      const prefix = `${rawToken.slice(0, 12)}…`;

      await withAnchantoTx(pool, 'super_admin', async (client) => {
        await client.query(
          `UPDATE anchanto_connections
           SET worker_token_hash = $1,
               worker_token_prefix = $2,
               updated_by = $3,
               updated_at = NOW()
           WHERE id = 1`,
          [tokenHash, prefix, auth.appSub || 'Super Admin']
        );
        await writeAnchantoAudit(client, {
          actorEmail: auth.appSub,
          action: 'ROTATE_WORKER_TOKEN',
          entityId: 'anchanto_worker_token',
          entityLabel: prefix,
          summary: `Generate/rotasi token autentikasi service-to-service Playwright Worker (${prefix})`,
        });
      });

      res.json({
        ok: true,
        workerToken: rawToken,
        workerTokenPrefix: prefix,
        note: 'Salin token ini sekarang dan pasang sebagai ANCHANTO_WORKER_TOKEN pada Playwright Worker. Token tidak dapat ditampilkan ulang.',
      });
    })
  );

  async function enqueueAnchantoJob(
    pool: Pool,
    params: {
      jobType: 'TEST_CONNECTION' | 'RECONNECT_SESSION' | 'SYNC_NOW' | 'SCHEDULED_SYNC';
      warehouseScope: string;
      quantityType?: AnchantoQuantityType;
      triggeredBy: string;
      actorRole: 'super_admin' | 'anchanto_worker';
      clearSessionFirst?: boolean;
    }
  ) {
    await expireStaleRunningJobs(pool);
    const settings = await loadSettingsRow(pool);
    const workerInfo = await getWorkersSummary(pool);
    const qtyType = params.quantityType || settings.quantityType;

    const job = await withAnchantoTx(pool, params.actorRole, async (client) => {
      const connRes = await client.query<{ username: string; password_enc: string }>(
        `SELECT username, password_enc FROM anchanto_connections WHERE id = 1 LIMIT 1`
      );
      const conn = connRes.rows[0];
      if (!conn?.username || !conn?.password_enc) {
        throw new AppHttpError(400, 'Akun Anchanto belum dihubungkan. Simpan username & password Anchanto terlebih dahulu.');
      }

      if (params.clearSessionFirst) {
        await client.query(
          `UPDATE anchanto_connections
           SET session_state_enc = '',
               auth_status = 'RECONNECTING',
               last_error = '',
               updated_at = NOW()
           WHERE id = 1`
        );
      }

      const jobId = `anc_sync_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
      try {
        await client.query(
          `INSERT INTO anchanto_sync_jobs (
             id, job_type, warehouse_scope, quantity_type, status,
             triggered_by, attempt, max_attempts
           ) VALUES ($1, $2, $3, $4, 'QUEUED', $5, 1, $6)`,
          [jobId, params.jobType, params.warehouseScope, qtyType, params.triggeredBy, settings.maxRetries + 1]
        );
      } catch (err: unknown) {
        const pgErr = err as { code?: string };
        if (pgErr?.code === '23505') {
          throw new AppHttpError(
            409,
            'Sudah ada proses sinkronisasi/pengujian yang aktif untuk akun dan warehouse yang sama. Tunggu selesai atau batalkan job sebelumnya.'
          );
        }
        throw err;
      }

      await writeAnchantoAudit(client, {
        actorEmail: params.triggeredBy,
        actorRole: params.actorRole,
        action: `QUEUE_${params.jobType}`,
        entityId: jobId,
        entityLabel: `${params.jobType} · ${params.warehouseScope}`,
        summary: `Antrekan pekerjaan ${params.jobType} (${params.warehouseScope}, qty=${qtyType})`,
        statusLabel: 'QUEUED',
      });

      return { id: jobId, jobType: params.jobType, warehouseScope: params.warehouseScope, quantityType: qtyType };
    });

    void notifyDomainRevision('anchanto', Date.now(), pool);
    return { job, workerOnline: workerInfo.anyOnline };
  }

  app.post(
    '/api/anchanto/connection/test',
    asyncWrap(async (req, res) => {
      const auth = await requireSuperAdmin(req);
      checkAnchantoRateLimit(`anc_test_${auth.appSub}`, 10, 60_000);
      const pool = requirePool();
      const out = await enqueueAnchantoJob(pool, {
        jobType: 'TEST_CONNECTION',
        warehouseScope: 'ALL',
        triggeredBy: auth.appSub || 'Super Admin',
        actorRole: 'super_admin',
      });
      res.status(202).json({
        ok: true,
        ...out,
        message: out.workerOnline
          ? 'Permintaan Test Connection dikirim ke Playwright Worker.'
          : 'Permintaan Test Connection masuk antrean, tetapi Playwright Worker saat ini OFFLINE. Jalankan service worker terlebih dahulu agar login Anchanto dapat diverifikasi secara nyata.',
      });
    })
  );

  app.post(
    '/api/anchanto/connection/reconnect',
    asyncWrap(async (req, res) => {
      const auth = await requireSuperAdmin(req);
      checkAnchantoRateLimit(`anc_reconn_${auth.appSub}`, 10, 60_000);
      const pool = requirePool();
      const out = await enqueueAnchantoJob(pool, {
        jobType: 'RECONNECT_SESSION',
        warehouseScope: 'ALL',
        triggeredBy: auth.appSub || 'Super Admin',
        actorRole: 'super_admin',
        clearSessionFirst: true,
      });
      res.status(202).json({
        ok: true,
        ...out,
        message: out.workerOnline
          ? 'Session lama dihapus. Permintaan Reconnect Session dikirim ke Playwright Worker.'
          : 'Session lama dihapus & Reconnect Session masuk antrean, namun Playwright Worker sedang OFFLINE.',
      });
    })
  );

  app.post(
    '/api/anchanto/sync/trigger',
    asyncWrap(async (req, res) => {
      const auth = await requireSuperAdmin(req);
      checkAnchantoRateLimit(`anc_sync_${auth.appSub}`, 12, 60_000);
      const parsed = triggerSyncSchema.safeParse(req.body || {});
      if (!parsed.success) {
        throw new AppHttpError(400, 'Parameter sinkronisasi tidak valid.');
      }
      const pool = requirePool();
      const out = await enqueueAnchantoJob(pool, {
        jobType: 'SYNC_NOW',
        warehouseScope: parsed.data.warehouseScope,
        quantityType: parsed.data.quantityType,
        triggeredBy: auth.appSub || 'Super Admin',
        actorRole: 'super_admin',
      });
      res.status(202).json({
        ok: true,
        ...out,
        message: out.workerOnline
          ? 'Sync Now dikirim ke Playwright Worker. Data stok Anchanto aktual akan diambil otomatis.'
          : 'Sync Now masuk antrean, tetapi Playwright Worker sedang OFFLINE. Jalankan service worker agar pengambilan data Anchanto berjalan.',
      });
    })
  );

  app.post(
    '/api/anchanto/sync/:jobId/cancel',
    asyncWrap(async (req, res) => {
      const auth = await requireSuperAdmin(req);
      const jobId = String(req.params.jobId || '').trim();
      if (!jobId) throw new AppHttpError(400, 'Job ID wajib diisi.');
      const pool = requirePool();

      const updated = await withAnchantoTx(pool, 'super_admin', async (client) => {
        const r = await client.query(
          `UPDATE anchanto_sync_jobs
           SET status = 'CANCELLED',
               error_message = 'Dibatalkan manual oleh Super Admin.',
               finished_at = NOW(),
               updated_at = NOW()
           WHERE id = $1 AND status IN ('QUEUED', 'RUNNING', 'WAITING_INTERVENTION')
           RETURNING id`,
          [jobId]
        );
        if (!r.rowCount) return false;
        await writeAnchantoAudit(client, {
          actorEmail: auth.appSub,
          action: 'CANCEL_SYNC_JOB',
          entityId: jobId,
          entityLabel: jobId,
          summary: `Batalkan pekerjaan sinkronisasi Anchanto (${jobId})`,
          statusLabel: 'CANCELLED',
        });
        return true;
      });
      if (!updated) {
        throw new AppHttpError(404, 'Job tidak ditemukan atau sudah selesai.');
      }
      void notifyDomainRevision('anchanto', Date.now(), pool);
      res.json({ ok: true, message: 'Pekerjaan sinkronisasi dibatalkan.' });
    })
  );

  // =========================================================================
  // 2. INTEGRATION SETTINGS & WAREHOUSE MAPPING (SUPER ADMIN ONLY)
  // =========================================================================
  app.get(
    '/api/anchanto/settings',
    asyncWrap(async (req, res) => {
      await requireSuperAdmin(req);
      const pool = requirePool();
      const [settings, whState, capturedWhRes] = await Promise.all([
        loadSettingsRow(pool),
        options.readWarehouseState(),
        pool.query<{ wh: string }>(
          `SELECT DISTINCT warehouse_name AS wh
           FROM anchanto_snapshot_items
           ORDER BY warehouse_name ASC
           LIMIT 200`
        ),
      ]);

      res.json({
        ok: true,
        settings,
        scarlettWarehouses: (whState.warehousesMeta || []).map((w) => ({
          id: w.id,
          nama: w.nama || w.id,
        })),
        discoveredAnchantoWarehouses: capturedWhRes.rows.map((r) => r.wh),
      });
    })
  );

  app.put(
    '/api/anchanto/settings',
    asyncWrap(async (req, res) => {
      const auth = await requireSuperAdmin(req);
      const parsed = settingsUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppHttpError(400, 'Pengaturan integrasi Anchanto tidak valid.');
      }
      const d = parsed.data;
      const pool = requirePool();
      const nextSyncAt = computeNextScheduledSyncAt(
        d.scheduleEnabled,
        d.schedulePreset,
        d.customIntervalMinutes
      );

      await withAnchantoTx(pool, 'super_admin', async (client) => {
        await client.query(
          `UPDATE anchanto_settings
           SET quantity_type = $1,
               warehouse_mappings = $2::jsonb,
               schedule_enabled = $3,
               schedule_preset = $4,
               custom_cron = $5,
               custom_interval_minutes = $6,
               max_retries = $7,
               job_timeout_seconds = $8,
               next_sync_at = $9,
               selector_overrides = $10::jsonb,
               updated_by = $11,
               updated_at = NOW()
           WHERE id = 1`,
          [
            d.quantityType,
            JSON.stringify(d.warehouseMappings),
            d.scheduleEnabled,
            d.schedulePreset,
            d.customCron,
            resolveScheduleIntervalMinutes(d.schedulePreset, d.customIntervalMinutes),
            d.maxRetries,
            d.jobTimeoutSeconds,
            nextSyncAt,
            JSON.stringify(d.selectorOverrides || {}),
            auth.appSub || 'Super Admin',
          ]
        );
        await writeAnchantoAudit(client, {
          actorEmail: auth.appSub,
          action: 'UPDATE_SETTINGS',
          entityId: 'anchanto_settings_1',
          entityLabel: `Qty=${d.quantityType} · Schedule=${d.scheduleEnabled ? d.schedulePreset : 'OFF'}`,
          summary: `Perbarui pengaturan Anchanto (jenis stok=${d.quantityType}, ${d.warehouseMappings.length} mapping gudang, jadwal=${d.scheduleEnabled ? d.schedulePreset : 'nonaktif'})`,
          after: {
            quantityType: d.quantityType,
            mappingsCount: d.warehouseMappings.length,
            scheduleEnabled: d.scheduleEnabled,
            schedulePreset: d.schedulePreset,
            nextSyncAt,
          },
        });
      });

      void notifyDomainRevision('anchanto', Date.now(), pool);
      res.json({ ok: true, nextSyncAt, message: 'Pengaturan integrasi Anchanto disimpan.' });
    })
  );

  // =========================================================================
  // 3. SYNC HISTORY (SUPER ADMIN ONLY)
  // =========================================================================
  app.get(
    '/api/anchanto/jobs',
    asyncWrap(async (req, res) => {
      await requireSuperAdmin(req);
      const pool = requirePool();
      await ensureAnchantoSchema(pool);
      const page = Math.max(1, Math.floor(Number(req.query.page || 1)));
      const limit = Math.min(100, Math.max(5, Math.floor(Number(req.query.limit || 20))));
      const statusFilter = String(req.query.status || '').trim().toUpperCase();
      const offset = (page - 1) * limit;

      const hasStatusFilter = Boolean(statusFilter && statusFilter !== 'ALL');
      const where = hasStatusFilter ? `WHERE j.status = $3` : '';
      const countWhere = hasStatusFilter ? `WHERE j.status = $1` : '';
      const params: unknown[] = hasStatusFilter ? [limit, offset, statusFilter] : [limit, offset];

      const [rowsRes, countRes] = await Promise.all([
        pool.query<{
          id: string;
          job_type: string;
          warehouse_scope: string;
          quantity_type: string;
          status: string;
          intervention_reason: string;
          triggered_by: string;
          worker_id: string;
          attempt: number;
          max_attempts: number;
          started_at: Date | string | null;
          finished_at: Date | string | null;
          duration_ms: number | null;
          total_skus: number;
          total_warehouses: number;
          total_records: number;
          snapshot_id: string | null;
          error_code: string;
          error_message: string;
          created_at: Date | string;
          summary_metrics: unknown;
        }>(
          `SELECT j.*, s.summary_metrics
           FROM anchanto_sync_jobs j
           LEFT JOIN anchanto_snapshots s ON s.id = j.snapshot_id
           ${where}
           ORDER BY j.created_at DESC
           LIMIT $1 OFFSET $2`,
          params
        ),
        pool.query<{ total: string }>(
          `SELECT COUNT(*)::text AS total FROM anchanto_sync_jobs j ${countWhere}`,
          hasStatusFilter ? [statusFilter] : []
        ),
      ]);

      const total = Number(countRes.rows[0]?.total || 0);
      res.json({
        ok: true,
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
        jobs: rowsRes.rows.map((r) => ({
          id: r.id,
          jobType: r.job_type,
          warehouseScope: r.warehouse_scope,
          quantityType: r.quantity_type,
          status: r.status,
          interventionReason: r.intervention_reason,
          triggeredBy: r.triggered_by,
          workerId: r.worker_id,
          attempt: r.attempt,
          maxAttempts: r.max_attempts,
          startedAt: r.started_at ? new Date(r.started_at).toISOString() : null,
          finishedAt: r.finished_at ? new Date(r.finished_at).toISOString() : null,
          durationMs: r.duration_ms,
          totalSkus: r.total_skus,
          totalWarehouses: r.total_warehouses,
          totalRecords: r.total_records,
          snapshotId: r.snapshot_id,
          errorCode: r.error_code,
          errorMessage: r.error_message,
          createdAt: new Date(r.created_at).toISOString(),
          summaryMetrics: r.summary_metrics && typeof r.summary_metrics === 'object' ? r.summary_metrics : null,
        })),
      });
    })
  );

  // =========================================================================
  // 4. STOCK COMPARISON ENGINE + DASHBOARD + DETAIL + SKU HISTORY + REPORTS
  // =========================================================================
  async function loadTargetSnapshotAndCompare(
    pool: Pool,
    opts: { snapshotId?: string; quantityTypeOverride?: string; warehouseFilter?: string }
  ) {
    await ensureAnchantoSchema(pool);
    const [settings, whState, recentSnapsRes] = await Promise.all([
      loadSettingsRow(pool),
      options.readWarehouseState(),
      pool.query<{
        id: string;
        sync_id: string;
        captured_at: Date | string;
        quantity_type_default: string;
        total_records: number;
        total_skus: number;
        total_warehouses: number;
        summary_metrics: unknown;
      }>(
        `SELECT id, sync_id, captured_at, quantity_type_default, total_records, total_skus, total_warehouses, summary_metrics
         FROM anchanto_snapshots
         WHERE sync_status = 'COMPLETED'
         ORDER BY captured_at DESC
         LIMIT 25`
      ),
    ]);

    const quantityType = opts.quantityTypeOverride
      ? normalizeAnchantoQuantityType(opts.quantityTypeOverride)
      : settings.quantityType;

    const snapshots = recentSnapsRes.rows;
    let targetSnap = opts.snapshotId
      ? snapshots.find((s) => s.id === opts.snapshotId) || null
      : snapshots[0] || null;

    if (opts.snapshotId && !targetSnap) {
      const explicitRes = await pool.query<{
        id: string;
        sync_id: string;
        captured_at: Date | string;
        quantity_type_default: string;
        total_records: number;
        total_skus: number;
        total_warehouses: number;
        summary_metrics: unknown;
      }>(
        `SELECT id, sync_id, captured_at, quantity_type_default, total_records, total_skus, total_warehouses, summary_metrics
         FROM anchanto_snapshots WHERE id = $1 LIMIT 1`,
        [opts.snapshotId]
      );
      targetSnap = explicitRes.rows[0] || null;
    }

    const { warehousesMeta, rows: scarlettRows } = extractScarlettStockRows(whState);
    const anchantoItems = targetSnap ? await loadSnapshotItems(pool, targetSnap.id) : [];

    const comparison = computeStockComparison(scarlettRows, anchantoItems, {
      quantityType,
      warehouseMappings: settings.warehouseMappings,
      scarlettWarehousesMeta: warehousesMeta,
      warehouseFilter: opts.warehouseFilter,
    });

    const historyChronological: HistoricalSnapshotSummary[] = snapshots
      .slice()
      .reverse()
      .map((s) => {
        const sm = (s.summary_metrics && typeof s.summary_metrics === 'object'
          ? s.summary_metrics
          : {}) as Record<string, unknown>;
        const kpiObj = (sm.kpi && typeof sm.kpi === 'object' ? sm.kpi : {}) as Record<string, number>;
        return {
          snapshotId: s.id,
          syncId: s.sync_id,
          capturedAt: new Date(s.captured_at).toISOString(),
          quantityType: normalizeAnchantoQuantityType(s.quantity_type_default),
          kpi: {
            totalSkuCompared: Number(kpiObj.totalSkuCompared || 0),
            totalMatch: Number(kpiObj.totalMatch || 0),
            totalDiscrepancy: Number(kpiObj.totalDiscrepancy || 0),
            onlyScarlett: Number(kpiObj.onlyScarlett || 0),
            onlyAnchanto: Number(kpiObj.onlyAnchanto || 0),
            totalInvalid: Number(kpiObj.totalInvalid || 0),
            totalPositiveDiff: Number(kpiObj.totalPositiveDiff || 0),
            totalNegativeDiff: Number(kpiObj.totalNegativeDiff || 0),
            totalScarlettQty: Number(kpiObj.totalScarlettQty || 0),
            totalAnchantoQty: Number(kpiObj.totalAnchantoQty || 0),
            stockAccuracyPct: Number(kpiObj.stockAccuracyPct || 0),
          },
          discrepancySkuKeys: Array.isArray(sm.discrepancySkuKeys) ? (sm.discrepancySkuKeys as string[]) : [],
        };
      });

    return {
      settings,
      whState,
      warehousesMeta,
      scarlettRows,
      snapshots,
      targetSnap,
      comparison,
      historyChronological,
    };
  }

  app.get(
    '/api/anchanto/comparison',
    asyncWrap(async (req, res) => {
      await requireSuperAdmin(req);
      const pool = requirePool();
      const snapshotId = String(req.query.snapshotId || '').trim() || undefined;
      const qtyOverride = String(req.query.quantityType || '').trim() || undefined;
      const warehouseFilter = String(req.query.warehouse || '').trim() || undefined;
      const statusFilter = String(req.query.status || 'ALL').trim().toUpperCase();
      const diffFilter = String(req.query.diff || 'ALL').trim().toLowerCase(); // all | positive | negative
      const zeroFilter = String(req.query.zero || 'ALL').trim().toLowerCase(); // all | zero_only | non_zero
      const search = String(req.query.q || '').trim().toLowerCase();
      const sortBy = String(req.query.sortBy || 'abs_diff_desc').trim();
      const page = Math.max(1, Math.floor(Number(req.query.page || 1)));
      const limit = Math.min(200, Math.max(10, Math.floor(Number(req.query.limit || 50))));

      const [loaded, workerInfo, connRes] = await Promise.all([
        loadTargetSnapshotAndCompare(pool, {
          snapshotId,
          quantityTypeOverride: qtyOverride,
          warehouseFilter,
        }),
        getWorkersSummary(pool),
        pool.query<{ connection_status: string; auth_status: string; last_sync_at: Date | string | null; username: string }>(
          `SELECT connection_status, auth_status, last_sync_at, username FROM anchanto_connections WHERE id = 1 LIMIT 1`
        ),
      ]);

      let filtered = loaded.comparison.rows;
      if (statusFilter === 'BOTH_SYSTEMS') {
        filtered = filtered.filter((r) => r.status === 'MATCH' || r.status === 'SELISIH');
      } else if (statusFilter && statusFilter !== 'ALL') {
        filtered = filtered.filter((r) => r.status === statusFilter);
      }
      if (diffFilter === 'positive') {
        filtered = filtered.filter((r) => (r.difference ?? 0) > 0);
      } else if (diffFilter === 'negative') {
        filtered = filtered.filter((r) => (r.difference ?? 0) < 0);
      }
      if (zeroFilter === 'zero_only') {
        filtered = filtered.filter((r) => r.scarlettStock === 0 || r.anchantoStock === 0);
      } else if (zeroFilter === 'non_zero') {
        filtered = filtered.filter((r) => (r.scarlettStock ?? 0) !== 0 || (r.anchantoStock ?? 0) !== 0);
      }
      if (search) {
        filtered = filtered.filter(
          (r) =>
            r.sku.toLowerCase().includes(search) ||
            r.productName.toLowerCase().includes(search) ||
            r.warehouseLabel.toLowerCase().includes(search)
        );
      }

      filtered = filtered.slice().sort((a, b) => {
        switch (sortBy) {
          case 'diff_desc':
            return (b.difference ?? -Infinity) - (a.difference ?? -Infinity) || a.sku.localeCompare(b.sku);
          case 'diff_asc':
            return (a.difference ?? Infinity) - (b.difference ?? Infinity) || a.sku.localeCompare(b.sku);
          case 'scarlett_desc':
            return (b.scarlettStock ?? -Infinity) - (a.scarlettStock ?? -Infinity);
          case 'anchanto_desc':
            return (b.anchantoStock ?? -Infinity) - (a.anchantoStock ?? -Infinity);
          case 'sku_asc':
            return a.sku.localeCompare(b.sku);
          case 'abs_diff_desc':
          default:
            return b.absDifference - a.absDifference || a.sku.localeCompare(b.sku);
        }
      });

      const totalFiltered = filtered.length;
      const start = (page - 1) * limit;
      const pagedRows = filtered.slice(start, start + limit);
      const conn = connRes.rows[0];

      res.json({
        ok: true,
        hasSnapshot: Boolean(loaded.targetSnap),
        snapshot: loaded.targetSnap
          ? {
              id: loaded.targetSnap.id,
              syncId: loaded.targetSnap.sync_id,
              capturedAt: new Date(loaded.targetSnap.captured_at).toISOString(),
              totalRecords: loaded.targetSnap.total_records,
              totalSkus: loaded.targetSnap.total_skus,
              totalWarehouses: loaded.targetSnap.total_warehouses,
            }
          : null,
        availableSnapshots: loaded.snapshots.map((s) => ({
          id: s.id,
          syncId: s.sync_id,
          capturedAt: new Date(s.captured_at).toISOString(),
          totalSkus: s.total_skus,
          totalWarehouses: s.total_warehouses,
        })),
        connectionStatus: conn?.connection_status || 'DISCONNECTED',
        authStatus: conn?.auth_status || 'NOT_AUTHENTICATED',
        username: conn?.username || '',
        lastSyncAt: conn?.last_sync_at ? new Date(conn.last_sync_at).toISOString() : null,
        workerOnline: workerInfo.anyOnline,
        quantityType: loaded.comparison.quantityType,
        scarlettRevision: loaded.whState.revision,
        kpi: loaded.comparison.kpi,
        warehouses: loaded.comparison.warehouses,
        topDiscrepancies: loaded.comparison.topDiscrepancies,
        trend: loaded.historyChronological.map((h) => ({
          snapshotId: h.snapshotId,
          capturedAt: h.capturedAt,
          accuracyPct: h.kpi.stockAccuracyPct,
          totalDiscrepancy: h.kpi.totalDiscrepancy,
          totalPositiveDiff: h.kpi.totalPositiveDiff,
          totalNegativeDiff: h.kpi.totalNegativeDiff,
        })),
        pagination: {
          page,
          limit,
          total: totalFiltered,
          totalPages: Math.max(1, Math.ceil(totalFiltered / limit)),
        },
        rows: pagedRows,
      });
    })
  );

  app.get(
    '/api/anchanto/comparison/sku/:sku',
    asyncWrap(async (req, res) => {
      await requireSuperAdmin(req);
      const skuNorm = normalizeAnchantoSku(req.params.sku);
      if (!skuNorm) throw new AppHttpError(400, 'SKU tidak valid.');
      const warehouseFilter = String(req.query.warehouse || '').trim() || undefined;
      const snapshotId = String(req.query.snapshotId || '').trim() || undefined;
      const qtyOverride = String(req.query.quantityType || '').trim() || undefined;

      const pool = requirePool();
      const loaded = await loadTargetSnapshotAndCompare(pool, {
        snapshotId,
        quantityTypeOverride: qtyOverride,
        warehouseFilter,
      });

      const currentRows = loaded.comparison.rows.filter((r) => r.sku === skuNorm);

      // Historical Anchanto values for this SKU across last 15 snapshots
      const histRes = await pool.query<{
        snapshot_id: string;
        captured_at: Date | string;
        warehouse_name: string;
        on_hand_qty: string | number | null;
        available_qty: string | number | null;
        reserved_qty: string | number | null;
        inbound_qty: string | number | null;
        anchanto_updated_at: string;
      }>(
        `SELECT i.snapshot_id, s.captured_at, i.warehouse_name,
                i.on_hand_qty, i.available_qty, i.reserved_qty, i.inbound_qty, i.anchanto_updated_at
         FROM anchanto_snapshot_items i
         INNER JOIN anchanto_snapshots s ON s.id = i.snapshot_id
         WHERE i.sku_norm = $1 AND s.sync_status = 'COMPLETED'
         ORDER BY s.captured_at DESC
         LIMIT 30`,
        [skuNorm]
      );

      res.json({
        ok: true,
        sku: skuNorm,
        quantityType: loaded.comparison.quantityType,
        currentRows,
        history: histRes.rows.map((h) => ({
          snapshotId: h.snapshot_id,
          capturedAt: new Date(h.captured_at).toISOString(),
          warehouseName: h.warehouse_name,
          onHandQty: parseNullableNumber(h.on_hand_qty),
          availableQty: parseNullableNumber(h.available_qty),
          reservedQty: parseNullableNumber(h.reserved_qty),
          inboundQty: parseNullableNumber(h.inbound_qty),
          selectedQty: selectAnchantoQtyByType(
            {
              onHandQty: parseNullableNumber(h.on_hand_qty),
              availableQty: parseNullableNumber(h.available_qty),
              reservedQty: parseNullableNumber(h.reserved_qty),
              inboundQty: parseNullableNumber(h.inbound_qty),
            },
            loaded.comparison.quantityType
          ),
          anchantoUpdatedAt: h.anchanto_updated_at || '',
        })),
      });
    })
  );

  app.get(
    '/api/anchanto/comparison/export',
    asyncWrap(async (req, res) => {
      const auth = await requireSuperAdmin(req);
      const pool = requirePool();
      const snapshotId = String(req.query.snapshotId || '').trim() || undefined;
      const qtyOverride = String(req.query.quantityType || '').trim() || undefined;
      const warehouseFilter = String(req.query.warehouse || '').trim() || undefined;
      const statusFilter = String(req.query.status || 'ALL').trim().toUpperCase();
      const diffFilter = String(req.query.diff || 'ALL').trim().toLowerCase();
      const search = String(req.query.q || '').trim().toLowerCase();

      const loaded = await loadTargetSnapshotAndCompare(pool, {
        snapshotId,
        quantityTypeOverride: qtyOverride,
        warehouseFilter,
      });

      let rows = loaded.comparison.rows;
      if (statusFilter === 'BOTH_SYSTEMS') {
        rows = rows.filter((r) => r.status === 'MATCH' || r.status === 'SELISIH');
      } else if (statusFilter && statusFilter !== 'ALL') {
        rows = rows.filter((r) => r.status === statusFilter);
      }
      if (diffFilter === 'positive') rows = rows.filter((r) => (r.difference ?? 0) > 0);
      else if (diffFilter === 'negative') rows = rows.filter((r) => (r.difference ?? 0) < 0);
      if (search) {
        rows = rows.filter(
          (r) =>
            r.sku.toLowerCase().includes(search) ||
            r.productName.toLowerCase().includes(search) ||
            r.warehouseLabel.toLowerCase().includes(search)
        );
      }

      await writeAnchantoAudit(pool, {
        actorEmail: auth.appSub,
        action: 'EXPORT_COMPARISON',
        entityId: loaded.targetSnap?.id || 'no_snapshot',
        entityLabel: `${rows.length} rows`,
        summary: `Export hasil Anchanto Stock Comparison (${rows.length} baris, qty=${loaded.comparison.quantityType})`,
      });

      res.json({
        ok: true,
        snapshotId: loaded.targetSnap?.id || null,
        capturedAt: loaded.targetSnap ? new Date(loaded.targetSnap.captured_at).toISOString() : null,
        quantityType: loaded.comparison.quantityType,
        kpi: loaded.comparison.kpi,
        warehouses: loaded.comparison.warehouses,
        rows,
      });
    })
  );

  app.get(
    '/api/anchanto/reports',
    asyncWrap(async (req, res) => {
      await requireSuperAdmin(req);
      const pool = requirePool();
      const snapshotId = String(req.query.snapshotId || '').trim() || undefined;
      const qtyOverride = String(req.query.quantityType || '').trim() || undefined;
      const warehouseFilter = String(req.query.warehouse || '').trim() || undefined;

      const loaded = await loadTargetSnapshotAndCompare(pool, {
        snapshotId,
        quantityTypeOverride: qtyOverride,
        warehouseFilter,
      });

      // Find previous completed snapshot before targetSnap for period-over-period diff comparison
      let previousComparison = null;
      if (loaded.targetSnap) {
        const idx = loaded.snapshots.findIndex((s) => s.id === loaded.targetSnap!.id);
        const prevSnap = idx >= 0 ? loaded.snapshots[idx + 1] : null;
        if (prevSnap) {
          const prevItems = await loadSnapshotItems(pool, prevSnap.id);
          previousComparison = computeStockComparison(loaded.scarlettRows, prevItems, {
            quantityType: loaded.comparison.quantityType,
            warehouseMappings: loaded.settings.warehouseMappings,
            scarlettWarehousesMeta: loaded.warehousesMeta,
            warehouseFilter,
          });
        }
      }

      const reports = buildComparisonReports(
        loaded.comparison,
        loaded.historyChronological,
        previousComparison
      );

      res.json({
        ok: true,
        hasSnapshot: Boolean(loaded.targetSnap),
        snapshotId: loaded.targetSnap?.id || null,
        capturedAt: loaded.targetSnap ? new Date(loaded.targetSnap.captured_at).toISOString() : null,
        quantityType: loaded.comparison.quantityType,
        kpi: loaded.comparison.kpi,
        reports,
      });
    })
  );

  // =========================================================================
  // 5. WORKER SERVICE-TO-SERVICE API (PLAYWRIGHT WORKER ONLY)
  // =========================================================================
  app.post(
    '/api/anchanto/worker/heartbeat',
    asyncWrap(async (req, res) => {
      const pool = requirePool();
      await requireWorkerAuth(req, pool);
      const parsed = workerHeartbeatSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppHttpError(400, 'Payload heartbeat worker tidak valid.');
      }
      const d = parsed.data;
      await ensureAnchantoSchema(pool);

      await pool.query(
        `INSERT INTO anchanto_worker_heartbeats (
           worker_id, hostname, version, playwright_version, status, current_job_id, last_seen_at, meta
         ) VALUES ($1, $2, $3, $4, $5, $6, NOW(), $7::jsonb)
         ON CONFLICT (worker_id) DO UPDATE SET
           hostname = EXCLUDED.hostname,
           version = EXCLUDED.version,
           playwright_version = EXCLUDED.playwright_version,
           status = EXCLUDED.status,
           current_job_id = EXCLUDED.current_job_id,
           last_seen_at = NOW(),
           meta = EXCLUDED.meta`,
        [d.workerId, d.hostname, d.version, d.playwrightVersion, d.status, d.currentJobId, JSON.stringify(d.meta || {})]
      );

      // Check if Scheduled Sync is due and enqueue automatically (idempotent via unique active-job lock!)
      let scheduledJobId: string | null = null;
      const settings = await loadSettingsRow(pool);
      if (settings.scheduleEnabled && settings.nextSyncAt && Date.now() >= Date.parse(settings.nextSyncAt)) {
        try {
          const enq = await enqueueAnchantoJob(pool, {
            jobType: 'SCHEDULED_SYNC',
            warehouseScope: 'ALL',
            quantityType: settings.quantityType,
            triggeredBy: `scheduler:${d.workerId}`,
            actorRole: 'anchanto_worker',
          });
          scheduledJobId = enq.job.id;
          const nextRun = computeNextScheduledSyncAt(
            settings.scheduleEnabled,
            settings.schedulePreset,
            settings.customIntervalMinutes
          );
          await withAnchantoTx(pool, 'anchanto_worker', async (client) => {
            await client.query(
              `UPDATE anchanto_settings SET next_sync_at = $1, updated_at = NOW() WHERE id = 1`,
              [nextRun]
            );
          });
        } catch {
          // Ignore 409 conflict or missing credentials gracefully during heartbeat
        }
      }

      res.json({ ok: true, serverTime: new Date().toISOString(), scheduledJobId });
    })
  );

  app.post(
    '/api/anchanto/worker/jobs/claim',
    asyncWrap(async (req, res) => {
      const pool = requirePool();
      await requireWorkerAuth(req, pool);
      const workerId = String(req.body?.workerId || '').trim();
      if (!workerId) throw new AppHttpError(400, 'workerId wajib diisi.');
      await expireStaleRunningJobs(pool);

      const encKey = await deriveEncryptionKey(options.getSessionSecret);
      const claimed = await withAnchantoTx(pool, 'anchanto_worker', async (client) => {
        const nextJobRes = await client.query<{
          id: string;
          job_type: string;
          warehouse_scope: string;
          quantity_type: string;
          attempt: number;
          max_attempts: number;
        }>(
          `SELECT id, job_type, warehouse_scope, quantity_type, attempt, max_attempts
           FROM anchanto_sync_jobs
           WHERE status = 'QUEUED'
           ORDER BY created_at ASC
           FOR UPDATE SKIP LOCKED
           LIMIT 1`
        );
        const job = nextJobRes.rows[0];
        if (!job) return null;

        let snapshotId: string | null = null;
        if (job.job_type === 'SYNC_NOW' || job.job_type === 'SCHEDULED_SYNC') {
          const candidateSnapId = `anc_snap_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
          const snapRes = await client.query<{ id: string }>(
            `INSERT INTO anchanto_snapshots (id, sync_id, source, quantity_type_default, sync_status, created_by)
             VALUES ($1, $2, 'anchanto_playwright', $3, 'IN_PROGRESS', $4)
             ON CONFLICT (sync_id) DO UPDATE SET sync_status = 'IN_PROGRESS'
             RETURNING id`,
            [candidateSnapId, job.id, job.quantity_type, workerId]
          );
          snapshotId = snapRes.rows[0]?.id || candidateSnapId;
        }

        await client.query(
          `UPDATE anchanto_sync_jobs
           SET status = 'RUNNING',
               worker_id = $2,
               snapshot_id = COALESCE($3, snapshot_id),
               started_at = NOW(),
               updated_at = NOW()
           WHERE id = $1`,
          [job.id, workerId, snapshotId]
        );

        const [connRes, setRes] = await Promise.all([
          client.query<{
            portal_url: string;
            portal_type: string;
            username: string;
            password_enc: string;
            session_state_enc: string;
          }>(`SELECT portal_url, portal_type, username, password_enc, session_state_enc FROM anchanto_connections WHERE id = 1 LIMIT 1`),
          client.query<{
            warehouse_mappings: unknown;
            job_timeout_seconds: number;
            selector_overrides: unknown;
          }>(`SELECT warehouse_mappings, job_timeout_seconds, selector_overrides FROM anchanto_settings WHERE id = 1 LIMIT 1`),
        ]);
        const conn = connRes.rows[0];
        const setRow = setRes.rows[0];

        return {
          job: {
            id: job.id,
            jobType: job.job_type,
            warehouseScope: job.warehouse_scope,
            quantityType: job.quantity_type,
            snapshotId,
            attempt: job.attempt,
            maxAttempts: job.max_attempts,
            timeoutSeconds: Math.max(480, Number(setRow?.job_timeout_seconds || 600)),
          },
          credentials: {
            portalUrl: conn?.portal_url || 'https://oms.anchanto.com',
            portalType: conn?.portal_type || 'oms',
            username: conn?.username || '',
            password: decryptSecret(conn?.password_enc || '', encKey),
            storageStateJson: decryptSecret(conn?.session_state_enc || '', encKey) || null,
          },
          warehouseMappings: Array.isArray(setRow?.warehouse_mappings) ? setRow.warehouse_mappings : [],
          selectorOverrides:
            setRow?.selector_overrides && typeof setRow.selector_overrides === 'object'
              ? setRow.selector_overrides
              : {},
        };
      });

      res.json({ ok: true, claimed });
    })
  );

  app.post(
    '/api/anchanto/worker/jobs/:jobId/session',
    asyncWrap(async (req, res) => {
      const pool = requirePool();
      await requireWorkerAuth(req, pool);
      const parsed = workerSessionSchema.safeParse(req.body);
      if (!parsed.success) throw new AppHttpError(400, 'Payload session worker tidak valid.');

      const encKey = await deriveEncryptionKey(options.getSessionSecret);
      const encryptedSession = encryptSecret(parsed.data.storageStateJson, encKey);

      await withAnchantoTx(pool, 'anchanto_worker', async (client) => {
        await client.query(
          `UPDATE anchanto_connections
           SET session_state_enc = $1,
               connection_status = 'CONNECTED',
               auth_status = 'AUTHENTICATED',
               last_login_at = NOW(),
               last_error = '',
               updated_at = NOW()
           WHERE id = 1`,
          [encryptedSession]
        );
      });

      res.json({ ok: true });
    })
  );

  app.post(
    '/api/anchanto/worker/jobs/:jobId/batch',
    asyncWrap(async (req, res) => {
      const pool = requirePool();
      await requireWorkerAuth(req, pool);
      const jobId = String(req.params.jobId || '').trim();
      const parsed = workerBatchBodySchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppHttpError(400, 'Payload batch snapshot Anchanto tidak valid.');
      }

      let rawItems = parsed.data.items || [];
      if (!rawItems.length && parsed.data.itemsGzipBase64) {
        try {
          const unzipped = zlib.gunzipSync(Buffer.from(parsed.data.itemsGzipBase64, 'base64')).toString('utf8');
          const arr = JSON.parse(unzipped);
          const validated = z.array(workerBatchItemSchema).max(2000).parse(arr);
          rawItems = validated;
        } catch {
          throw new AppHttpError(400, 'Gagal mendekompresi payload gzip batch snapshot.');
        }
      }

      const out = await withAnchantoTx(pool, 'anchanto_worker', async (client) => {
        const jobRes = await client.query<{ snapshot_id: string | null; quantity_type: string; status: string }>(
          `SELECT COALESCE(s.id, j.snapshot_id) AS snapshot_id, j.quantity_type, j.status
           FROM anchanto_sync_jobs j
           LEFT JOIN anchanto_snapshots s ON s.sync_id = j.id
           WHERE j.id = $1
           LIMIT 1`,
          [jobId]
        );
        const job = jobRes.rows[0];
        if (!job || !job.snapshot_id) {
          throw new AppHttpError(404, 'Sync job atau snapshot tidak ditemukan.');
        }
        if (job.status !== 'RUNNING') {
          throw new AppHttpError(409, `Job ${jobId} tidak dalam status RUNNING (status=${job.status}).`);
        }

        const snapshotId = job.snapshot_id;
        const qtyType = normalizeAnchantoQuantityType(job.quantity_type);

        // Deduplicate within batch by (warehouseNorm, skuNorm) to prevent ON CONFLICT self-collision
        const deduped = new Map<
          string,
          {
            skuRaw: string;
            skuNorm: string;
            productName: string;
            warehouseName: string;
            warehouseNorm: string;
            onHand: number | null;
            available: number | null;
            reserved: number | null;
            inbound: number | null;
            selected: number | null;
            anchantoUpdatedAt: string;
          }
        >();

        for (const item of rawItems) {
          const skuNorm = normalizeAnchantoSku(item.sku);
          const whNorm = normalizeWarehouseKey(item.warehouse);
          if (!skuNorm || !whNorm) continue;
          const onHand = parseNullableNumber(item.onHandStock);
          const available = parseNullableNumber(item.availableStock);
          const reserved = parseNullableNumber(item.reservedStock);
          const inbound = parseNullableNumber(item.inboundStock);
          const selected = selectAnchantoQtyByType(
            { onHandQty: onHand, availableQty: available, reservedQty: reserved, inboundQty: inbound },
            qtyType
          );
          deduped.set(`${whNorm}::${skuNorm}`, {
            skuRaw: item.sku.slice(0, 120),
            skuNorm: skuNorm.slice(0, 120),
            productName: String(item.productName || '').slice(0, 255),
            warehouseName: item.warehouse.slice(0, 160),
            warehouseNorm: whNorm.slice(0, 160),
            onHand,
            available,
            reserved,
            inbound,
            selected,
            anchantoUpdatedAt: String(item.lastUpdated || '').slice(0, 80),
          });
        }

        const values: unknown[] = [];
        const placeholders: string[] = [];
        let p = 1;
        for (const row of deduped.values()) {
          placeholders.push(
            `($${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++}, 'anchanto_playwright', 'VALID')`
          );
          values.push(
            snapshotId,
            row.skuRaw,
            row.skuNorm,
            row.productName,
            row.warehouseName,
            row.warehouseNorm,
            row.onHand,
            row.available,
            row.reserved,
            row.inbound,
            row.selected,
            qtyType,
            row.anchantoUpdatedAt
          );
        }

        if (placeholders.length > 0) {
          await client.query(
            `INSERT INTO anchanto_snapshot_items (
               snapshot_id, sku_raw, sku_norm, product_name, warehouse_name, warehouse_norm,
               on_hand_qty, available_qty, reserved_qty, inbound_qty, selected_qty,
               quantity_type, anchanto_updated_at, source, sync_status
             ) VALUES ${placeholders.join(', ')}
             ON CONFLICT (snapshot_id, warehouse_norm, sku_norm) DO UPDATE SET
               product_name = EXCLUDED.product_name,
               on_hand_qty = EXCLUDED.on_hand_qty,
               available_qty = EXCLUDED.available_qty,
               reserved_qty = EXCLUDED.reserved_qty,
               inbound_qty = EXCLUDED.inbound_qty,
               selected_qty = EXCLUDED.selected_qty,
               quantity_type = EXCLUDED.quantity_type,
               anchanto_updated_at = EXCLUDED.anchanto_updated_at,
               sync_timestamp = NOW()`,
            values
          );
        }

        return { snapshotId, upserted: deduped.size };
      });

      res.json({ ok: true, ...out });
    })
  );

  app.post(
    '/api/anchanto/worker/jobs/:jobId/complete',
    asyncWrap(async (req, res) => {
      const pool = requirePool();
      await requireWorkerAuth(req, pool);
      const jobId = String(req.params.jobId || '').trim();
      const parsed = workerCompleteSchema.safeParse(req.body);
      if (!parsed.success) throw new AppHttpError(400, 'Payload complete worker tidak valid.');

      const settings = await loadSettingsRow(pool);
      const whState = await options.readWarehouseState();
      const { warehousesMeta, rows: scarlettRows } = extractScarlettStockRows(whState);

      const finalResult = await withAnchantoTx(pool, 'anchanto_worker', async (client) => {
        const jobRes = await client.query<{
          id: string;
          job_type: string;
          snapshot_id: string | null;
          quantity_type: string;
          started_at: Date | string | null;
        }>(
          `SELECT j.id, j.job_type, COALESCE(s.id, j.snapshot_id) AS snapshot_id, j.quantity_type, j.started_at
           FROM anchanto_sync_jobs j
           LEFT JOIN anchanto_snapshots s ON s.sync_id = j.id
           WHERE j.id = $1
           FOR UPDATE OF j`,
          [jobId]
        );
        const job = jobRes.rows[0];
        if (!job) throw new AppHttpError(404, 'Job tidak ditemukan.');

        const durationMs =
          parsed.data.durationMs ??
          (job.started_at ? Math.max(0, Date.now() - new Date(job.started_at).getTime()) : 0);

        let totalRecords = 0;
        let totalSkus = 0;
        let totalWarehouses = parsed.data.warehousesCaptured.length;

        if (job.snapshot_id) {
          const itemsRes = await client.query<{
            sku_raw: string;
            sku_norm: string;
            product_name: string;
            warehouse_name: string;
            warehouse_norm: string;
            on_hand_qty: string | number | null;
            available_qty: string | number | null;
            reserved_qty: string | number | null;
            inbound_qty: string | number | null;
            selected_qty: string | number | null;
            quantity_type: string;
            anchanto_updated_at: string;
            sync_timestamp: Date | string;
          }>(
            `SELECT sku_raw, sku_norm, product_name, warehouse_name, warehouse_norm,
                    on_hand_qty, available_qty, reserved_qty, inbound_qty, selected_qty,
                    quantity_type, anchanto_updated_at, sync_timestamp
             FROM anchanto_snapshot_items
             WHERE snapshot_id = $1`,
            [job.snapshot_id]
          );

          const snapItems: AnchantoSnapshotItemInput[] = itemsRes.rows.map((r) => ({
            skuRaw: r.sku_raw,
            skuNorm: r.sku_norm,
            productName: r.product_name,
            warehouseName: r.warehouse_name,
            warehouseNorm: r.warehouse_norm,
            onHandQty: parseNullableNumber(r.on_hand_qty),
            availableQty: parseNullableNumber(r.available_qty),
            reservedQty: parseNullableNumber(r.reserved_qty),
            inboundQty: parseNullableNumber(r.inbound_qty),
            selectedQty: parseNullableNumber(r.selected_qty),
            quantityType: normalizeAnchantoQuantityType(r.quantity_type),
            anchantoUpdatedAt: r.anchanto_updated_at,
            syncTimestamp: r.sync_timestamp instanceof Date ? r.sync_timestamp.toISOString() : String(r.sync_timestamp || ''),
          }));

          totalRecords = snapItems.length;
          totalSkus = new Set(snapItems.map((i) => i.skuNorm)).size;
          const whSet = new Set(snapItems.map((i) => i.warehouseName));
          for (const w of parsed.data.warehousesCaptured) if (w) whSet.add(w);
          totalWarehouses = whSet.size;

          const comp = computeStockComparison(scarlettRows, snapItems, {
            quantityType: normalizeAnchantoQuantityType(job.quantity_type),
            warehouseMappings: settings.warehouseMappings,
            scarlettWarehousesMeta: warehousesMeta,
          });

          const discrepancySkuKeys = comp.rows
            .filter((r) => r.status !== 'MATCH' && r.status !== 'INVALID')
            .map((r) => r.rowKey)
            .slice(0, 2000);

          await client.query(
            `UPDATE anchanto_snapshots
             SET sync_status = 'COMPLETED',
                 total_records = $2,
                 total_skus = $3,
                 total_warehouses = $4,
                 warehouses_captured = $5::jsonb,
                 scarlett_revision = $6,
                 summary_metrics = $7::jsonb,
                 captured_at = NOW()
             WHERE id = $1`,
            [
              job.snapshot_id,
              totalRecords,
              totalSkus,
              totalWarehouses,
              JSON.stringify([...whSet]),
              whState.revision,
              JSON.stringify({ kpi: comp.kpi, discrepancySkuKeys }),
            ]
          );

          await client.query(
            `UPDATE anchanto_connections
             SET connection_status = 'CONNECTED',
                 auth_status = 'AUTHENTICATED',
                 last_sync_at = NOW(),
                 last_error = '',
                 updated_at = NOW()
             WHERE id = 1`
          );
        } else {
          await client.query(
            `UPDATE anchanto_connections
             SET connection_status = 'CONNECTED',
                 auth_status = 'AUTHENTICATED',
                 last_login_at = NOW(),
                 last_error = '',
                 updated_at = NOW()
             WHERE id = 1`
          );
        }

        await client.query(
          `UPDATE anchanto_sync_jobs
           SET status = 'COMPLETED',
               finished_at = NOW(),
               duration_ms = $2,
               total_skus = $3,
               total_warehouses = $4,
               total_records = $5,
               error_code = '',
               error_message = '',
               updated_at = NOW()
           WHERE id = $1`,
          [jobId, durationMs, totalSkus, totalWarehouses, totalRecords]
        );

        await writeAnchantoAudit(client, {
          actorEmail: parsed.data.workerId,
          actorName: `Playwright Worker (${parsed.data.workerId})`,
          actorRole: 'anchanto_worker',
          action: `COMPLETE_${job.job_type}`,
          entityId: jobId,
          entityLabel: job.snapshot_id || jobId,
          summary: `Selesai ${job.job_type}: ${totalRecords} baris (${totalSkus} SKU, ${totalWarehouses} warehouse) dalam ${durationMs}ms`,
        });

        return { snapshotId: job.snapshot_id, totalRecords, totalSkus, totalWarehouses, durationMs };
      });

      void notifyDomainRevision('anchanto', Date.now(), pool);
      res.json({ ok: true, ...finalResult });
    })
  );

  app.post(
    '/api/anchanto/worker/jobs/:jobId/fail',
    asyncWrap(async (req, res) => {
      const pool = requirePool();
      await requireWorkerAuth(req, pool);
      const jobId = String(req.params.jobId || '').trim();
      const parsed = workerFailSchema.safeParse(req.body);
      if (!parsed.success) throw new AppHttpError(400, 'Payload fail worker tidak valid.');
      const d = parsed.data;

      const out = await withAnchantoTx(pool, 'anchanto_worker', async (client) => {
        const jobRes = await client.query<{
          id: string;
          job_type: string;
          attempt: number;
          max_attempts: number;
          snapshot_id: string | null;
        }>(`SELECT id, job_type, attempt, max_attempts, snapshot_id FROM anchanto_sync_jobs WHERE id = $1 FOR UPDATE`, [jobId]);
        const job = jobRes.rows[0];
        if (!job) throw new AppHttpError(404, 'Job tidak ditemukan.');

        const needsIntervention = Boolean(d.interventionReason);
        const shouldRetry =
          !needsIntervention &&
          d.retryable &&
          d.errorCode !== 'AUTH_FAILED' &&
          job.attempt < job.max_attempts;

        const nextStatus = needsIntervention
          ? 'WAITING_INTERVENTION'
          : shouldRetry
            ? 'QUEUED'
            : 'FAILED';
        const isTerminal = nextStatus === 'FAILED' || nextStatus === 'WAITING_INTERVENTION';

        await client.query(
          `UPDATE anchanto_sync_jobs
           SET status = $2::varchar,
               intervention_reason = $3::varchar,
               attempt = CASE WHEN $4::boolean THEN attempt + 1 ELSE attempt END,
               error_code = $5::varchar,
               error_message = $6::text,
               duration_ms = COALESCE($7::integer, duration_ms),
               finished_at = CASE WHEN $8::boolean THEN NOW() ELSE finished_at END,
               updated_at = NOW()
           WHERE id = $1`,
          [jobId, nextStatus, d.interventionReason, shouldRetry, d.errorCode, d.errorMessage, d.durationMs ?? null, isTerminal]
        );

        if (job.snapshot_id && nextStatus === 'FAILED') {
          await client.query(
            `UPDATE anchanto_snapshots SET sync_status = 'FAILED' WHERE id = $1`,
            [job.snapshot_id]
          );
        }

        const nextConnStatus =
          d.interventionReason === 'CAPTCHA_REQUIRED'
            ? 'CAPTCHA_REQUIRED'
            : d.interventionReason === 'OTP_REQUIRED' || d.interventionReason === 'MFA_REQUIRED'
              ? 'MFA_REQUIRED'
              : d.errorCode === 'AUTH_FAILED'
                ? 'AUTH_FAILED'
                : d.errorCode === 'SESSION_EXPIRED'
                  ? 'SESSION_EXPIRED'
                  : null;

        if (nextConnStatus) {
          await client.query(
            `UPDATE anchanto_connections
             SET connection_status = $1,
                 auth_status = $1,
                 last_error = $2,
                 updated_at = NOW()
             WHERE id = 1`,
            [nextConnStatus, d.errorMessage]
          );
        } else {
          await client.query(
            `UPDATE anchanto_connections SET last_error = $1, updated_at = NOW() WHERE id = 1`,
            [d.errorMessage]
          );
        }

        await writeAnchantoAudit(client, {
          actorEmail: d.workerId,
          actorName: `Playwright Worker (${d.workerId})`,
          actorRole: 'anchanto_worker',
          action: needsIntervention ? 'INTERVENTION_REQUIRED' : shouldRetry ? 'RETRY_SYNC_JOB' : 'FAIL_SYNC_JOB',
          entityId: jobId,
          entityLabel: d.errorCode,
          summary: `${job.job_type} ${nextStatus}: [${d.errorCode}] ${d.errorMessage}`,
          statusLabel: nextStatus,
        });

        return { nextStatus, retried: shouldRetry };
      });

      void notifyDomainRevision('anchanto', Date.now(), pool);
      res.json({ ok: true, ...out });
    })
  );
}

export function redactAnchantoPgError(err: unknown): string {
  return redactPgErrorMessage(err);
}

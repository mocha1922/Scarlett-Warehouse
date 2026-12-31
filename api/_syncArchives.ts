import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Express, Request, Response } from 'express';
import { z } from 'zod';
import {
  getPool,
  hasPostgresConfig,
  notifyDomainRevision,
  redactPgErrorMessage,
} from './_postgres.js';

export type SyncArchiveRole = 'stockkeeper' | 'admin' | 'super_admin';
export type SyncArchiveKind = 'rejected' | 'review' | 'manual_archive' | 'failed_sync';
export type SyncArchiveStatus = 'pending_review' | 'checked' | 'recovered';

export interface SyncArchiveRecord {
  id: string;
  warehouseId: string;
  ownerEmail: string;
  ownerRole: SyncArchiveRole;
  kind: SyncArchiveKind;
  status: SyncArchiveStatus;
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

export interface SyncArchivesAuthContext {
  email: string;
  role: SyncArchiveRole;
}

export interface MountSyncArchivesOptions {
  authorize: (req: Request) => Promise<SyncArchivesAuthContext | null>;
  storageMode: () => string;
}

const syncArchiveItemSchema = z.object({
  id: z.string().trim().min(1).max(160).optional(),
  warehouseId: z.string().trim().max(80).optional().default(''),
  ownerEmail: z.string().trim().max(160).optional(),
  ownerRole: z.enum(['stockkeeper', 'admin', 'super_admin']).optional(),
  kind: z.enum(['rejected', 'review', 'manual_archive', 'failed_sync']).optional().default('rejected'),
  status: z.enum(['pending_review', 'checked', 'recovered']).optional().default('pending_review'),
  reason: z.string().trim().max(1000).optional().default(''),
  baseRevision: z.number().int().min(0).optional().default(0),
  serverRevision: z.number().int().min(0).optional().default(0),
  delta: z.record(z.string(), z.unknown()),
  newRows: z.array(z.string().max(300)).max(500).nullable().optional(),
  sourceDevice: z.string().trim().max(120).optional().default(''),
  createdAtMs: z.number().int().min(0).optional(),
  checkedBy: z.string().trim().max(160).optional().default(''),
  checkedAtMs: z.number().int().min(0).nullable().optional(),
});

const batchUpsertSchema = z.object({
  items: z.array(syncArchiveItemSchema).min(1).max(100),
});

const patchArchiveSchema = z.object({
  status: z.enum(['pending_review', 'checked', 'recovered']),
  note: z.string().trim().max(500).optional().default(''),
});

declare global {
  var _sgpSyncArchivesSchemaPromise: Promise<void> | undefined;
}

function roleRank(role: SyncArchiveRole): number {
  if (role === 'super_admin') return 3;
  if (role === 'admin') return 2;
  return 1;
}

function statusPriority(status: SyncArchiveStatus): number {
  if (status === 'recovered') return 3;
  if (status === 'checked') return 2;
  return 1;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

export function extractArchiveSummary(
  delta: Record<string, unknown>,
  warehouseHint: string,
  reason: string
): { warehouseId: string; rowCount: number; summaryText: string } {
  const warehousesObj = isPlainObject(delta.warehouses) ? delta.warehouses : {};
  const whIds = Object.keys(warehousesObj);
  const warehouseId = (warehouseHint || whIds[0] || '').trim().slice(0, 80);

  let rowCount = 0;
  const tokens: string[] = [];
  if (whIds.length) tokens.push(whIds.join(','));
  if (reason) tokens.push(reason.slice(0, 180));

  for (const wid of whIds) {
    const patch = isPlainObject(warehousesObj[wid]) ? warehousesObj[wid] : {};
    const cols = isPlainObject(patch.collections) ? patch.collections : {};
    for (const [colKey, rawColPatch] of Object.entries(cols)) {
      if (colKey === 'auditLogs') continue;
      if (!isPlainObject(rawColPatch)) continue;
      const upserts = Array.isArray(rawColPatch.upserts) ? rawColPatch.upserts : [];
      const removes = Array.isArray(rawColPatch.removes) ? rawColPatch.removes : [];
      rowCount += upserts.length + removes.length;
      if (upserts.length || removes.length) tokens.push(colKey);
      for (let i = 0; i < Math.min(upserts.length, 6); i++) {
        const rec = upserts[i];
        if (!isPlainObject(rec)) continue;
        if (typeof rec.sku === 'string' && rec.sku.trim()) tokens.push(rec.sku.trim());
        if (typeof rec.nama === 'string' && rec.nama.trim()) tokens.push(rec.nama.trim().slice(0, 48));
        if (typeof rec.noDoc === 'string' && rec.noDoc.trim()) tokens.push(rec.noDoc.trim().slice(0, 48));
        if (typeof rec.po_delivery_number === 'string' && rec.po_delivery_number.trim()) {
          tokens.push(rec.po_delivery_number.trim().slice(0, 48));
        }
        if (typeof rec.by === 'string' && rec.by.trim()) tokens.push(rec.by.trim().slice(0, 40));
      }
    }
    const metaMaps = isPlainObject(patch.metaMaps) ? patch.metaMaps : {};
    for (const [mk, mv] of Object.entries(metaMaps)) {
      if (isPlainObject(mv)) {
        rowCount += Object.keys(mv).length;
        tokens.push(mk);
      }
    }
    const scalars = isPlainObject(patch.scalars) ? patch.scalars : {};
    const scalarKeys = Object.keys(scalars);
    if (scalarKeys.length) {
      rowCount += scalarKeys.length;
      tokens.push(...scalarKeys);
    }
  }

  if (rowCount === 0 && (Array.isArray(delta.warehousesMeta) || Array.isArray(delta.removedWarehouses))) {
    rowCount = 1;
  }

  const uniqueTokens = Array.from(new Set(tokens.map((t) => t.trim()).filter(Boolean)));
  const summaryText = uniqueTokens.join(' · ').slice(0, 600);
  return { warehouseId, rowCount, summaryText };
}

function deterministicArchiveId(
  rawId: string | undefined,
  ownerEmail: string,
  createdAtMs: number,
  reason: string,
  delta: Record<string, unknown>
): string {
  const cleaned = String(rawId || '')
    .trim()
    .replace(/[^a-zA-Z0-9:._-]/g, '_')
    .slice(0, 140);
  if (cleaned) return cleaned;
  const hash = crypto
    .createHash('sha256')
    .update(JSON.stringify([ownerEmail.toLowerCase(), createdAtMs, reason, delta]))
    .digest('hex')
    .slice(0, 28);
  return `arch_${hash}`;
}

async function ensureSyncArchivesTable(): Promise<boolean> {
  const pool = getPool();
  if (!pool) return false;
  if (!globalThis._sgpSyncArchivesSchemaPromise) {
    globalThis._sgpSyncArchivesSchemaPromise = (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS warehouse_sync_archives (
          id TEXT PRIMARY KEY,
          warehouse_id TEXT NOT NULL DEFAULT '',
          owner_email TEXT NOT NULL,
          owner_role TEXT NOT NULL,
          kind TEXT NOT NULL DEFAULT 'rejected',
          status TEXT NOT NULL DEFAULT 'pending_review',
          reason TEXT NOT NULL DEFAULT '',
          base_revision INTEGER NOT NULL DEFAULT 0,
          server_revision INTEGER NOT NULL DEFAULT 0,
          row_count INTEGER NOT NULL DEFAULT 0,
          summary_text TEXT NOT NULL DEFAULT '',
          delta_json JSONB NOT NULL,
          new_rows_json JSONB,
          source_device TEXT NOT NULL DEFAULT '',
          created_at_ms BIGINT NOT NULL,
          updated_at_ms BIGINT NOT NULL,
          checked_by TEXT NOT NULL DEFAULT '',
          checked_at_ms BIGINT,
          archive_revision BIGINT NOT NULL DEFAULT 1
        )
      `);
      await pool.query(`
        CREATE SEQUENCE IF NOT EXISTS warehouse_sync_archives_rev_seq START WITH 1 INCREMENT BY 1
      `);
      await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_sync_archives_rev
        ON warehouse_sync_archives (archive_revision DESC)
      `);
      await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_sync_archives_created
        ON warehouse_sync_archives (created_at_ms DESC)
      `);
      await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_sync_archives_owner_status
        ON warehouse_sync_archives (LOWER(owner_email), status, created_at_ms DESC)
      `);
      await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_sync_archives_wh_created
        ON warehouse_sync_archives (warehouse_id, created_at_ms DESC)
      `);
    })().catch((err) => {
      globalThis._sgpSyncArchivesSchemaPromise = undefined;
      throw err;
    });
  }
  await globalThis._sgpSyncArchivesSchemaPromise;
  return true;
}

// === File-store fallback (used in local dev & Node 22 integration tests when DATABASE_URL is absent) ===
interface FileArchiveStore {
  revision: number;
  items: SyncArchiveRecord[];
}

let fileArchiveQueue: Promise<unknown> = Promise.resolve();
function runFileArchiveSerialized<T>(fn: () => Promise<T>): Promise<T> {
  const next = fileArchiveQueue.then(fn, fn);
  fileArchiveQueue = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

function fileArchivePath(): string {
  return path.join(process.cwd(), '.sgp-sync-archives.json');
}

function readFileArchiveStore(): FileArchiveStore {
  const fp = fileArchivePath();
  try {
    if (!fs.existsSync(fp)) return { revision: 0, items: [] };
    const parsed = JSON.parse(fs.readFileSync(fp, 'utf8')) as Partial<FileArchiveStore>;
    return {
      revision: Number.isFinite(Number(parsed.revision)) ? Math.floor(Number(parsed.revision)) : 0,
      items: Array.isArray(parsed.items) ? (parsed.items as SyncArchiveRecord[]) : [],
    };
  } catch {
    return { revision: 0, items: [] };
  }
}

function writeFileArchiveStore(store: FileArchiveStore): void {
  const fp = fileArchivePath();
  const tmp = `${fp}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store), 'utf8');
  fs.renameSync(tmp, fp);
}

function canUserAccessArchive(user: SyncArchivesAuthContext, item: Pick<SyncArchiveRecord, 'ownerEmail' | 'ownerRole'>): boolean {
  if (user.role === 'super_admin') return true;
  const sameOwner = item.ownerEmail.trim().toLowerCase() === user.email.trim().toLowerCase();
  if (user.role === 'admin') {
    return sameOwner || item.ownerRole === 'stockkeeper' || item.ownerRole === 'admin';
  }
  return sameOwner && item.ownerRole === 'stockkeeper';
}

function mapPgArchiveRow(r: Record<string, unknown>, includeDelta: boolean): SyncArchiveRecord {
  const deltaRaw = r.delta_json;
  const parsedDelta =
    typeof deltaRaw === 'string'
      ? (JSON.parse(deltaRaw) as Record<string, unknown>)
      : isPlainObject(deltaRaw)
      ? deltaRaw
      : {};
  const newRowsRaw = r.new_rows_json;
  const parsedNewRows =
    typeof newRowsRaw === 'string'
      ? (JSON.parse(newRowsRaw) as string[])
      : Array.isArray(newRowsRaw)
      ? (newRowsRaw as string[])
      : null;
  return {
    id: String(r.id || ''),
    warehouseId: String(r.warehouse_id || ''),
    ownerEmail: String(r.owner_email || ''),
    ownerRole: (r.owner_role === 'super_admin' || r.owner_role === 'admin' ? r.owner_role : 'stockkeeper') as SyncArchiveRole,
    kind: (['rejected', 'review', 'manual_archive', 'failed_sync'].includes(String(r.kind))
      ? String(r.kind)
      : 'rejected') as SyncArchiveKind,
    status: (['pending_review', 'checked', 'recovered'].includes(String(r.status))
      ? String(r.status)
      : 'pending_review') as SyncArchiveStatus,
    reason: String(r.reason || ''),
    baseRevision: Number(r.base_revision || 0),
    serverRevision: Number(r.server_revision || 0),
    rowCount: Number(r.row_count || 0),
    summaryText: String(r.summary_text || ''),
    delta: includeDelta ? parsedDelta : {},
    newRows: includeDelta ? parsedNewRows : null,
    sourceDevice: String(r.source_device || ''),
    createdAtMs: Number(r.created_at_ms || 0),
    updatedAtMs: Number(r.updated_at_ms || 0),
    checkedBy: String(r.checked_by || ''),
    checkedAtMs: r.checked_at_ms !== null && r.checked_at_ms !== undefined ? Number(r.checked_at_ms) : null,
    archiveRevision: Number(r.archive_revision || 0),
  };
}

export async function getCurrentSyncArchivesRevision(): Promise<number> {
  if (hasPostgresConfig()) {
    const pool = getPool();
    if (!pool) return 0;
    try {
      await ensureSyncArchivesTable();
      const res = await pool.query<{ rev: string | number }>(
        'SELECT COALESCE(MAX(archive_revision), 0)::bigint AS rev FROM warehouse_sync_archives'
      );
      return Number(res.rows[0]?.rev || 0);
    } catch {
      return 0;
    }
  }
  return readFileArchiveStore().revision;
}

export function mountSyncArchivesRoutes(app: Express, opts: MountSyncArchivesOptions): void {
  const wrap =
    (fn: (req: Request, res: Response, user: SyncArchivesAuthContext) => Promise<void>) =>
    async (req: Request, res: Response) => {
      try {
        const user = await opts.authorize(req);
        if (!user) {
          res.status(401).json({ error: 'Silakan masuk dengan email dan password terlebih dahulu.' });
          return;
        }
        await fn(req, res, user);
      } catch (err) {
        console.error('Sync archives API error:', redactPgErrorMessage(err));
        res.status(503).json({ error: 'Layanan Riwayat Penolakan & Arsip sedang mengalami gangguan sementara.' });
      }
    };

  // GET /api/sync/archives — Paginated, RBAC-scoped, ETag-cached & incremental listing across all devices
  app.get(
    '/api/sync/archives',
    wrap(async (req, res, user) => {
      const summaryOnly = req.query.summaryOnly === '1' || req.query.summaryOnly === 'true';
      const includeDelta = req.query.includeDelta !== '0' && req.query.includeDelta !== 'false';
      const page = Math.max(1, Math.floor(Number(req.query.page) || 1));
      const limit = Math.max(1, Math.min(100, Math.floor(Number(req.query.limit) || 25)));
      const statusFilter = typeof req.query.status === 'string' ? req.query.status.trim() : 'all';
      const warehouseFilter = typeof req.query.warehouseId === 'string' ? req.query.warehouseId.trim() : '';
      const qFilter = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      const sinceRevRaw =
        typeof req.query.sinceRevision === 'string' && req.query.sinceRevision !== ''
          ? Number(req.query.sinceRevision)
          : NaN;
      const storageMode = opts.storageMode();

      if (hasPostgresConfig()) {
        const pool = getPool();
        if (!pool) {
          res.status(503).json({ error: 'Koneksi PostgreSQL tidak tersedia.' });
          return;
        }
        await ensureSyncArchivesTable();

        const roleParams: unknown[] = [];
        let roleWhere = 'TRUE';
        if (user.role === 'stockkeeper') {
          roleParams.push(user.email.toLowerCase());
          roleWhere = `LOWER(owner_email) = $${roleParams.length} AND owner_role = 'stockkeeper'`;
        } else if (user.role === 'admin') {
          roleParams.push(user.email.toLowerCase());
          roleWhere = `(LOWER(owner_email) = $${roleParams.length} OR owner_role IN ('stockkeeper', 'admin'))`;
        }

        const metaRes = await pool.query<{
          archive_revision: string | number;
          pending_count: string | number;
          total_count: string | number;
        }>(
          `SELECT
             COALESCE(MAX(archive_revision), 0)::bigint AS archive_revision,
             COUNT(*) FILTER (WHERE status = 'pending_review')::integer AS pending_count,
             COUNT(*)::integer AS total_count
           FROM warehouse_sync_archives
           WHERE ${roleWhere}`,
          roleParams
        );
        const archiveRevision = Number(metaRes.rows[0]?.archive_revision || 0);
        const pendingCount = Number(metaRes.rows[0]?.pending_count || 0);
        const totalCount = Number(metaRes.rows[0]?.total_count || 0);

        const etag = `W/"arch-${archiveRevision}-${user.role}-${summaryOnly ? 'sum' : `p${page}l${limit}s${statusFilter}w${warehouseFilter}q${qFilter.length}`}"`;
        res.setHeader('ETag', etag);
        res.setHeader('Cache-Control', 'private, no-cache');
        if (String(req.headers['if-none-match'] || '').trim() === etag) {
          res.status(304).end();
          return;
        }

        if (summaryOnly) {
          res.json({
            ok: true,
            changed: !Number.isFinite(sinceRevRaw) || archiveRevision > sinceRevRaw,
            archiveRevision,
            pendingCount,
            totalCount,
            storageMode,
          });
          return;
        }

        if (
          Number.isFinite(sinceRevRaw) &&
          sinceRevRaw >= 0 &&
          archiveRevision <= sinceRevRaw &&
          page === 1 &&
          !qFilter &&
          !warehouseFilter &&
          statusFilter === 'all'
        ) {
          res.json({
            ok: true,
            changed: false,
            archiveRevision,
            pendingCount,
            totalCount,
            storageMode,
          });
          return;
        }

        const whereParts = [roleWhere];
        const params = roleParams.slice();
        if (['pending_review', 'checked', 'recovered'].includes(statusFilter)) {
          params.push(statusFilter);
          whereParts.push(`status = $${params.length}`);
        }
        if (warehouseFilter && warehouseFilter !== 'all') {
          params.push(warehouseFilter);
          whereParts.push(`warehouse_id = $${params.length}`);
        }
        if (qFilter) {
          params.push(`%${qFilter}%`);
          const p = `$${params.length}`;
          whereParts.push(`(reason ILIKE ${p} OR summary_text ILIKE ${p} OR owner_email ILIKE ${p} OR warehouse_id ILIKE ${p})`);
        }
        if (Number.isFinite(sinceRevRaw) && sinceRevRaw > 0) {
          params.push(Math.floor(sinceRevRaw));
          whereParts.push(`archive_revision > $${params.length}`);
        }

        const whereSql = whereParts.join(' AND ');
        const countRes = await pool.query<{ cnt: string | number }>(
          `SELECT COUNT(*)::integer AS cnt FROM warehouse_sync_archives WHERE ${whereSql}`,
          params
        );
        const totalItems = Number(countRes.rows[0]?.cnt || 0);
        const totalPages = Math.max(1, Math.ceil(totalItems / limit));
        const safePage = Math.min(page, totalPages);
        const offset = (safePage - 1) * limit;

        const cols = includeDelta
          ? '*'
          : 'id, warehouse_id, owner_email, owner_role, kind, status, reason, base_revision, server_revision, row_count, summary_text, source_device, created_at_ms, updated_at_ms, checked_by, checked_at_ms, archive_revision';
        const rowsRes = await pool.query<Record<string, unknown>>(
          `SELECT ${cols}
           FROM warehouse_sync_archives
           WHERE ${whereSql}
           ORDER BY created_at_ms DESC, archive_revision DESC
           LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, limit, offset]
        );

        res.json({
          ok: true,
          changed: true,
          archiveRevision,
          pendingCount,
          totalCount,
          totalItems,
          totalPages,
          page: safePage,
          limit,
          items: rowsRes.rows.map((r) => mapPgArchiveRow(r, includeDelta)),
          storageMode,
        });
        return;
      }

      // File-backed fallback
      const store = readFileArchiveStore();
      const visible = store.items.filter((it) => canUserAccessArchive(user, it));
      const archiveRevision = visible.reduce((acc, it) => Math.max(acc, it.archiveRevision), 0) || store.revision;
      const pendingCount = visible.filter((it) => it.status === 'pending_review').length;
      const totalCount = visible.length;

      const etag = `W/"arch-${archiveRevision}-${user.role}-${summaryOnly ? 'sum' : `p${page}l${limit}s${statusFilter}w${warehouseFilter}q${qFilter.length}`}"`;
      res.setHeader('ETag', etag);
      res.setHeader('Cache-Control', 'private, no-cache');
      if (String(req.headers['if-none-match'] || '').trim() === etag) {
        res.status(304).end();
        return;
      }

      if (summaryOnly) {
        res.json({
          ok: true,
          changed: !Number.isFinite(sinceRevRaw) || archiveRevision > sinceRevRaw,
          archiveRevision,
          pendingCount,
          totalCount,
          storageMode,
        });
        return;
      }

      let filtered = visible.slice();
      if (['pending_review', 'checked', 'recovered'].includes(statusFilter)) {
        filtered = filtered.filter((it) => it.status === statusFilter);
      }
      if (warehouseFilter && warehouseFilter !== 'all') {
        filtered = filtered.filter((it) => it.warehouseId === warehouseFilter);
      }
      if (qFilter) {
        const needle = qFilter.toLowerCase();
        filtered = filtered.filter(
          (it) =>
            it.reason.toLowerCase().includes(needle) ||
            it.summaryText.toLowerCase().includes(needle) ||
            it.ownerEmail.toLowerCase().includes(needle) ||
            it.warehouseId.toLowerCase().includes(needle)
        );
      }
      if (Number.isFinite(sinceRevRaw) && sinceRevRaw > 0) {
        filtered = filtered.filter((it) => it.archiveRevision > sinceRevRaw);
      }
      filtered.sort((a, b) => (b.createdAtMs !== a.createdAtMs ? b.createdAtMs - a.createdAtMs : b.archiveRevision - a.archiveRevision));

      const totalItems = filtered.length;
      const totalPages = Math.max(1, Math.ceil(totalItems / limit));
      const safePage = Math.min(page, totalPages);
      const offset = (safePage - 1) * limit;
      const pageItems = filtered.slice(offset, offset + limit).map((it) =>
        includeDelta ? it : { ...it, delta: {}, newRows: null }
      );

      res.json({
        ok: true,
        changed: true,
        archiveRevision,
        pendingCount,
        totalCount,
        totalItems,
        totalPages,
        page: safePage,
        limit,
        items: pageItems,
        storageMode,
      });
    })
  );

  // POST /api/sync/archives/batch — Idempotent bulk upsert of rejections/legacy archives with SSE broadcast
  app.post(
    '/api/sync/archives/batch',
    wrap(async (req, res, user) => {
      const parsed = batchUpsertSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message || 'Format batch arsip sinkronisasi tidak valid.',
        });
        return;
      }

      const nowMs = Date.now();
      const storageMode = opts.storageMode();
      const normalized = parsed.data.items.map((raw) => {
        const effectiveOwnerEmail =
          user.role === 'super_admin' && raw.ownerEmail && raw.ownerEmail.includes('@')
            ? raw.ownerEmail.toLowerCase()
            : user.email.toLowerCase();
        const requestedRole = raw.ownerRole || user.role;
        const effectiveOwnerRole: SyncArchiveRole =
          roleRank(requestedRole) <= roleRank(user.role) ? requestedRole : user.role;
        const createdAtMs = raw.createdAtMs && raw.createdAtMs > 0 ? raw.createdAtMs : nowMs;
        const { warehouseId, rowCount, summaryText } = extractArchiveSummary(
          raw.delta,
          raw.warehouseId || '',
          raw.reason || ''
        );
        const id = deterministicArchiveId(raw.id, effectiveOwnerEmail, createdAtMs, raw.reason || '', raw.delta);
        return {
          id,
          warehouseId,
          ownerEmail: effectiveOwnerEmail,
          ownerRole: effectiveOwnerRole,
          kind: raw.kind as SyncArchiveKind,
          status: raw.status as SyncArchiveStatus,
          reason: raw.reason || '',
          baseRevision: raw.baseRevision || 0,
          serverRevision: raw.serverRevision || 0,
          rowCount,
          summaryText,
          delta: raw.delta,
          newRows: raw.newRows ?? null,
          sourceDevice: raw.sourceDevice || '',
          createdAtMs,
          updatedAtMs: nowMs,
          checkedBy: raw.status !== 'pending_review' ? raw.checkedBy || user.email : '',
          checkedAtMs: raw.status !== 'pending_review' ? raw.checkedAtMs ?? nowMs : null,
        };
      });

      if (hasPostgresConfig()) {
        const pool = getPool();
        if (!pool) {
          res.status(503).json({ error: 'Koneksi PostgreSQL tidak tersedia.' });
          return;
        }
        await ensureSyncArchivesTable();
        const client = await pool.connect();
        let inserted = 0;
        let updated = 0;
        let skipped = 0;
        let latestRev = 0;
        try {
          await client.query('BEGIN');
          for (const item of normalized) {
            const existingRes = await client.query<{ status: string; archive_revision: string | number }>(
              'SELECT status, archive_revision FROM warehouse_sync_archives WHERE id = $1 FOR UPDATE',
              [item.id]
            );
            if (!existingRes.rows.length) {
              const revRes = await client.query<{ rev: string | number }>(
                "SELECT nextval('warehouse_sync_archives_rev_seq') AS rev"
              );
              const rev = Number(revRes.rows[0].rev);
              latestRev = Math.max(latestRev, rev);
              await client.query(
                `INSERT INTO warehouse_sync_archives (
                  id, warehouse_id, owner_email, owner_role, kind, status, reason,
                  base_revision, server_revision, row_count, summary_text,
                  delta_json, new_rows_json, source_device, created_at_ms, updated_at_ms,
                  checked_by, checked_at_ms, archive_revision
                ) VALUES (
                  $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14,$15,$16,$17,$18,$19
                )`,
                [
                  item.id,
                  item.warehouseId,
                  item.ownerEmail,
                  item.ownerRole,
                  item.kind,
                  item.status,
                  item.reason,
                  item.baseRevision,
                  item.serverRevision,
                  item.rowCount,
                  item.summaryText,
                  JSON.stringify(item.delta),
                  item.newRows ? JSON.stringify(item.newRows) : null,
                  item.sourceDevice,
                  item.createdAtMs,
                  item.updatedAtMs,
                  item.checkedBy,
                  item.checkedAtMs,
                  rev,
                ]
              );
              inserted += 1;
            } else {
              const curStatus = existingRes.rows[0].status as SyncArchiveStatus;
              if (statusPriority(item.status) > statusPriority(curStatus)) {
                const revRes = await client.query<{ rev: string | number }>(
                  "SELECT nextval('warehouse_sync_archives_rev_seq') AS rev"
                );
                const rev = Number(revRes.rows[0].rev);
                latestRev = Math.max(latestRev, rev);
                await client.query(
                  `UPDATE warehouse_sync_archives
                   SET status = $2, checked_by = $3, checked_at_ms = $4, updated_at_ms = $5, archive_revision = $6
                   WHERE id = $1`,
                  [item.id, item.status, item.checkedBy || user.email, item.checkedAtMs ?? nowMs, nowMs, rev]
                );
                updated += 1;
              } else {
                latestRev = Math.max(latestRev, Number(existingRes.rows[0].archive_revision || 0));
                skipped += 1;
              }
            }
          }
          const totalsRes = await client.query<{
            rev: string | number;
            pending_count: string | number;
            total_count: string | number;
          }>(
            `SELECT
               COALESCE(MAX(archive_revision), 0)::bigint AS rev,
               COUNT(*) FILTER (WHERE status = 'pending_review')::integer AS pending_count,
               COUNT(*)::integer AS total_count
             FROM warehouse_sync_archives`
          );
          const finalRev = Math.max(latestRev, Number(totalsRes.rows[0]?.rev || 0));
          await client.query('COMMIT');
          if (inserted > 0 || updated > 0) {
            void notifyDomainRevision('sync_archives', finalRev, pool);
          }
          res.json({
            ok: true,
            inserted,
            updated,
            skipped,
            archiveRevision: finalRev,
            pendingCount: Number(totalsRes.rows[0]?.pending_count || 0),
            totalCount: Number(totalsRes.rows[0]?.total_count || 0),
            storageMode,
          });
          return;
        } catch (err) {
          await client.query('ROLLBACK').catch(() => {});
          throw err;
        } finally {
          client.release();
        }
      }

      // File-backed fallback
      const outcome = await runFileArchiveSerialized(async () => {
        const store = readFileArchiveStore();
        const byId = new Map<string, SyncArchiveRecord>(store.items.map((it) => [it.id, it]));
        let inserted = 0;
        let updated = 0;
        let skipped = 0;

        for (const item of normalized) {
          const existing = byId.get(item.id);
          if (!existing) {
            store.revision += 1;
            const rec: SyncArchiveRecord = { ...item, archiveRevision: store.revision };
            byId.set(item.id, rec);
            inserted += 1;
          } else if (statusPriority(item.status) > statusPriority(existing.status)) {
            store.revision += 1;
            byId.set(item.id, {
              ...existing,
              status: item.status,
              checkedBy: item.checkedBy || user.email,
              checkedAtMs: item.checkedAtMs ?? nowMs,
              updatedAtMs: nowMs,
              archiveRevision: store.revision,
            });
            updated += 1;
          } else {
            skipped += 1;
          }
        }

        if (inserted > 0 || updated > 0) {
          store.items = Array.from(byId.values());
          writeFileArchiveStore(store);
        }
        const visible = store.items.filter((it) => canUserAccessArchive(user, it));
        return {
          ok: true,
          inserted,
          updated,
          skipped,
          archiveRevision: store.revision,
          pendingCount: visible.filter((it) => it.status === 'pending_review').length,
          totalCount: visible.length,
          storageMode,
        };
      });

      res.json(outcome);
    })
  );

  // PATCH /api/sync/archives/:id — Acknowledge or mark recovered (never deletes historical archive!)
  app.patch(
    '/api/sync/archives/:id',
    wrap(async (req, res, user) => {
      const id = String(req.params.id || '').trim();
      if (!id || id.length > 160) {
        res.status(400).json({ error: 'ID arsip tidak valid.' });
        return;
      }
      const parsed = patchArchiveSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Status pembaruan arsip tidak valid.' });
        return;
      }
      const { status: nextStatus } = parsed.data;
      const nowMs = Date.now();
      const storageMode = opts.storageMode();

      if (hasPostgresConfig()) {
        const pool = getPool();
        if (!pool) {
          res.status(503).json({ error: 'Koneksi PostgreSQL tidak tersedia.' });
          return;
        }
        await ensureSyncArchivesTable();
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const curRes = await client.query<Record<string, unknown>>(
            'SELECT * FROM warehouse_sync_archives WHERE id = $1 FOR UPDATE',
            [id]
          );
          if (!curRes.rows.length) {
            await client.query('ROLLBACK');
            res.status(404).json({ error: 'Arsip tidak ditemukan.' });
            return;
          }
          const existing = mapPgArchiveRow(curRes.rows[0], false);
          if (!canUserAccessArchive(user, existing)) {
            await client.query('ROLLBACK');
            res.status(403).json({ error: 'Anda tidak berwenang memperbarui arsip ini.' });
            return;
          }
          const revRes = await client.query<{ rev: string | number }>(
            "SELECT nextval('warehouse_sync_archives_rev_seq') AS rev"
          );
          const nextRev = Number(revRes.rows[0].rev);
          const updRes = await client.query<Record<string, unknown>>(
            `UPDATE warehouse_sync_archives
             SET status = $2, checked_by = $3, checked_at_ms = $4, updated_at_ms = $5, archive_revision = $6
             WHERE id = $1
             RETURNING *`,
            [id, nextStatus, nextStatus === 'pending_review' ? '' : user.email, nextStatus === 'pending_review' ? null : nowMs, nowMs, nextRev]
          );
          await client.query('COMMIT');
          void notifyDomainRevision('sync_archives', nextRev, pool);
          res.json({
            ok: true,
            archiveRevision: nextRev,
            item: mapPgArchiveRow(updRes.rows[0], true),
            storageMode,
          });
          return;
        } catch (err) {
          await client.query('ROLLBACK').catch(() => {});
          throw err;
        } finally {
          client.release();
        }
      }

      const result = await runFileArchiveSerialized(async () => {
        const store = readFileArchiveStore();
        const idx = store.items.findIndex((it) => it.id === id);
        if (idx < 0) return { status: 404, body: { error: 'Arsip tidak ditemukan.' } };
        const existing = store.items[idx];
        if (!canUserAccessArchive(user, existing)) {
          return { status: 403, body: { error: 'Anda tidak berwenang memperbarui arsip ini.' } };
        }
        store.revision += 1;
        const nextItem: SyncArchiveRecord = {
          ...existing,
          status: nextStatus,
          checkedBy: nextStatus === 'pending_review' ? '' : user.email,
          checkedAtMs: nextStatus === 'pending_review' ? null : nowMs,
          updatedAtMs: nowMs,
          archiveRevision: store.revision,
        };
        store.items[idx] = nextItem;
        writeFileArchiveStore(store);
        return {
          status: 200,
          body: { ok: true, archiveRevision: store.revision, item: nextItem, storageMode },
        };
      });
      res.status(result.status).json(result.body);
    })
  );
}

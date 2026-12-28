import crypto from 'node:crypto';
import type { Express, NextFunction, Request, RequestHandler, Response } from 'express';
import { Client, type Pool, type PoolClient } from 'pg';
import { z } from 'zod';
import {
  DEFAULT_OVERTIME_HALF_HOUR_RATE,
  DEFAULT_OVERTIME_RATE,
  OVERTIME_TEAMS,
  buildMonthlyPivot,
  calculateOvertimeTotal,
  computeDateRangePreset,
  getCurrentWibIsoDate,
  getCurrentWibYearMonth,
  getDaysInMonth,
  isValidIsoDate,
  isValidYearMonth,
  normalizeEmployeeCode,
  normalizeIsoDateInput,
  normalizeOvertimeTeam,
  roundHours,
  roundMoney,
  type EmployeeDTO,
  type OvertimeDashboardDTO,
  type OvertimeEmployeeRecapDTO,
  type OvertimeEntryDTO,
  type OvertimeStatus,
  type OvertimeTeam,
  type OvertimeTeamRecapDTO,
} from '../src/app/core/overtime.ts';
import { getCutoffPeriodBounds, getCutoffPeriodMonthForDate } from '../src/app/core/workforce.ts';
import { ensureRelationalSchema } from './_dbSchema.js';
import { directDatabaseUrl, getPool, hasPostgresConfig, redactPgErrorMessage } from './_postgres.js';
import { AppHttpError, formatServerWibDateTime } from './_storageCore.js';

export interface OvertimeAuthContext {
  authenticated: boolean;
  appSub: string;
  pinRole: 'stockkeeper' | 'admin' | 'super_admin';
}

export interface MountOvertimeOptions {
  authorize: (req: Request) => Promise<OvertimeAuthContext>;
  getSessionSecret: () => Promise<Buffer>;
}

const OVERTIME_MODULE = 'Lemburan Inventory';
const OVERTIME_PG_CHANNEL = 'scarlett_overtime_revision';
const SUPER_ADMIN_ACTOR = 'Super Admin';

declare global {
  var _sgpOvertimeSchemaV2Promise: Promise<void> | undefined;
}

const OVERTIME_DDL_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS employees (
    id VARCHAR(64) PRIMARY KEY,
    employee_id VARCHAR(64) NOT NULL UNIQUE,
    full_name VARCHAR(160) NOT NULL,
    position VARCHAR(120) NOT NULL DEFAULT '',
    site VARCHAR(120) NOT NULL DEFAULT '',
    team VARCHAR(1) NOT NULL CHECK (team IN ('A', 'B', 'C')),
    user_id VARCHAR(64) NULL REFERENCES users(id) ON DELETE SET NULL,
    status VARCHAR(16) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
    created_by VARCHAR(120) NOT NULL DEFAULT 'system',
    updated_by VARCHAR(120) NOT NULL DEFAULT 'system',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `ALTER TABLE employees ADD COLUMN IF NOT EXISTS position VARCHAR(120) NOT NULL DEFAULT ''`,
  `ALTER TABLE employees ADD COLUMN IF NOT EXISTS site VARCHAR(120) NOT NULL DEFAULT ''`,
  `ALTER TABLE employees ADD COLUMN IF NOT EXISTS status VARCHAR(16) NOT NULL DEFAULT 'active'`,
  `ALTER TABLE employees ADD COLUMN IF NOT EXISTS user_id VARCHAR(64) NULL`,
  `ALTER TABLE employees ADD COLUMN IF NOT EXISTS created_by VARCHAR(120) NOT NULL DEFAULT 'system'`,
  `ALTER TABLE employees ADD COLUMN IF NOT EXISTS updated_by VARCHAR(120) NOT NULL DEFAULT 'system'`,
  `CREATE INDEX IF NOT EXISTS idx_employees_team_status ON employees(team, status)`,
  `CREATE INDEX IF NOT EXISTS idx_employees_site ON employees(site)`,
  `CREATE INDEX IF NOT EXISTS idx_employees_full_name ON employees(full_name)`,
  `CREATE TABLE IF NOT EXISTS overtime_settings (
    id SMALLINT PRIMARY KEY CHECK (id = 1),
    hourly_rate NUMERIC(12,2) NOT NULL DEFAULT 15000 CHECK (hourly_rate > 0),
    admin_access_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    admin_allowed_teams JSONB NOT NULL DEFAULT '[]'::jsonb,
    revision BIGINT NOT NULL DEFAULT 1,
    updated_by VARCHAR(120) NOT NULL DEFAULT 'system',
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `ALTER TABLE overtime_settings ADD COLUMN IF NOT EXISTS hourly_rate NUMERIC(12,2) NOT NULL DEFAULT 15000`,
  `ALTER TABLE overtime_settings ADD COLUMN IF NOT EXISTS half_hour_rate NUMERIC(12,2) NOT NULL DEFAULT 10000`,
  `ALTER TABLE overtime_settings ADD COLUMN IF NOT EXISTS tiered_v2_migrated_at TIMESTAMPTZ NULL`,
  `ALTER TABLE overtime_settings ADD COLUMN IF NOT EXISTS admin_access_enabled BOOLEAN NOT NULL DEFAULT FALSE`,
  `ALTER TABLE overtime_settings ADD COLUMN IF NOT EXISTS admin_allowed_teams JSONB NOT NULL DEFAULT '[]'::jsonb`,
  `ALTER TABLE overtime_settings ADD COLUMN IF NOT EXISTS revision BIGINT NOT NULL DEFAULT 1`,
  `CREATE TABLE IF NOT EXISTS overtime_entries (
    id VARCHAR(64) PRIMARY KEY,
    idempotency_key VARCHAR(120) NULL UNIQUE,
    employee_pk VARCHAR(64) NOT NULL REFERENCES employees(id) ON DELETE RESTRICT,
    employee_id_snapshot VARCHAR(64) NOT NULL,
    employee_name_snapshot VARCHAR(160) NOT NULL,
    position_snapshot VARCHAR(120) NOT NULL DEFAULT '',
    site_snapshot VARCHAR(120) NOT NULL DEFAULT '',
    team_snapshot VARCHAR(1) NOT NULL CHECK (team_snapshot IN ('A', 'B', 'C')),
    overtime_date DATE NOT NULL,
    hours NUMERIC(5,2) NOT NULL CHECK (hours > 0 AND hours <= 24),
    rate_per_hour NUMERIC(12,2) NOT NULL CHECK (rate_per_hour > 0),
    total_amount NUMERIC(14,2) NOT NULL CHECK (total_amount >= 0),
    activity TEXT NOT NULL,
    notes TEXT NOT NULL DEFAULT '',
    status VARCHAR(20) NOT NULL DEFAULT 'APPROVED' CHECK (status IN ('DRAFT', 'SUBMITTED', 'APPROVED', 'REJECTED', 'LOCKED')),
    rejection_reason TEXT NOT NULL DEFAULT '',
    submitted_at TIMESTAMPTZ NULL,
    submitted_by VARCHAR(120) NOT NULL DEFAULT '',
    approved_at TIMESTAMPTZ NULL,
    approved_by VARCHAR(120) NOT NULL DEFAULT '',
    locked_at TIMESTAMPTZ NULL,
    locked_by VARCHAR(120) NOT NULL DEFAULT '',
    created_by VARCHAR(120) NOT NULL DEFAULT 'system',
    updated_by VARCHAR(120) NOT NULL DEFAULT 'system',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at TIMESTAMPTZ NULL,
    deleted_by VARCHAR(120) NULL
  )`,
  `ALTER TABLE overtime_entries ADD COLUMN IF NOT EXISTS input_done BOOLEAN NOT NULL DEFAULT FALSE`,
  `ALTER TABLE overtime_entries ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(120) NULL`,
  `ALTER TABLE overtime_entries ADD COLUMN IF NOT EXISTS half_hour_rate_snapshot NUMERIC(12,2) NULL`,
  `ALTER TABLE overtime_entries ADD COLUMN IF NOT EXISTS notes TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE overtime_entries ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ NULL`,
  `ALTER TABLE overtime_entries ADD COLUMN IF NOT EXISTS deleted_by VARCHAR(120) NULL`,
  `CREATE INDEX IF NOT EXISTS idx_ot_entries_date_team ON overtime_entries(overtime_date DESC, team_snapshot) WHERE deleted_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_ot_entries_emp_date ON overtime_entries(employee_pk, overtime_date DESC) WHERE deleted_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_ot_entries_status_date ON overtime_entries(status, overtime_date DESC) WHERE deleted_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_ot_entries_site_date ON overtime_entries(site_snapshot, overtime_date DESC) WHERE deleted_at IS NULL`,
  `CREATE OR REPLACE FUNCTION sgp_guard_overtime_super_admin()
   RETURNS TRIGGER AS $$
   BEGIN
     IF current_setting('app.overtime_actor_role', true) IS DISTINCT FROM 'super_admin' THEN
       RAISE EXCEPTION 'Operasi tabel lemburan hanya diizinkan melalui otorisasi Super Admin.'
         USING ERRCODE = '42501';
     END IF;
     RETURN COALESCE(NEW, OLD);
   END;
   $$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS trg_guard_ot_entries_super_admin ON overtime_entries`,
  `CREATE TRIGGER trg_guard_ot_entries_super_admin
     BEFORE INSERT OR UPDATE OR DELETE ON overtime_entries
     FOR EACH ROW EXECUTE FUNCTION sgp_guard_overtime_super_admin()`,
  `DROP TRIGGER IF EXISTS trg_guard_ot_settings_super_admin ON overtime_settings`,
  `CREATE TRIGGER trg_guard_ot_settings_super_admin
     BEFORE INSERT OR UPDATE OR DELETE ON overtime_settings
     FOR EACH ROW EXECUTE FUNCTION sgp_guard_overtime_super_admin()`,
  `CREATE TABLE IF NOT EXISTS overtime_entries_backup_tiered_v1 (
    backup_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    id VARCHAR(64) PRIMARY KEY,
    employee_pk VARCHAR(64) NOT NULL,
    employee_id_snapshot VARCHAR(64) NOT NULL,
    employee_name_snapshot VARCHAR(160) NOT NULL,
    overtime_date DATE NOT NULL,
    hours NUMERIC(5,2) NOT NULL,
    old_rate_per_hour NUMERIC(12,2) NOT NULL,
    old_half_hour_rate NUMERIC(12,2) NULL,
    old_total_amount NUMERIC(14,2) NOT NULL,
    new_total_amount NUMERIC(14,2) NOT NULL
  )`,
  `DROP TRIGGER IF EXISTS trg_guard_ot_backup_super_admin ON overtime_entries_backup_tiered_v1`,
  `CREATE TRIGGER trg_guard_ot_backup_super_admin
     BEFORE INSERT OR UPDATE OR DELETE ON overtime_entries_backup_tiered_v1
     FOR EACH ROW EXECUTE FUNCTION sgp_guard_overtime_super_admin()`,
];

async function recalculateAllOvertimeEntriesInTx(
  client: PoolClient,
  opts: { rate: number; halfRate: number; actor: string; reason: string; isAutoMigration?: boolean }
): Promise<{
  totalChecked: number;
  updatedCount: number;
  backedUpCount: number;
  oldGrandTotal: number;
  newGrandTotal: number;
  revision: number;
}> {
  const rowsRes = await client.query<{
    id: string;
    employee_pk: string;
    employee_id_snapshot: string;
    employee_name_snapshot: string;
    overtime_date: Date | string;
    hours: string | number;
    rate_per_hour: string | number;
    half_hour_rate_snapshot: string | number | null;
    total_amount: string | number;
  }>(
    `SELECT id, employee_pk, employee_id_snapshot, employee_name_snapshot, overtime_date,
            hours, rate_per_hour, half_hour_rate_snapshot, total_amount
     FROM overtime_entries
     WHERE deleted_at IS NULL
     ORDER BY overtime_date ASC, created_at ASC`
  );

  let updatedCount = 0;
  let backedUpCount = 0;
  let oldGrandTotal = 0;
  let newGrandTotal = 0;

  for (const r of rowsRes.rows) {
    const hrs = roundHours(r.hours);
    const oldRate = roundMoney(Number(r.rate_per_hour || 0));
    const oldHalf =
      r.half_hour_rate_snapshot !== null && r.half_hour_rate_snapshot !== undefined
        ? roundMoney(Number(r.half_hour_rate_snapshot))
        : null;
    const oldTotal = roundMoney(Number(r.total_amount || 0));
    const newTotal = calculateOvertimeTotal(hrs, opts.rate, opts.halfRate);

    oldGrandTotal = roundMoney(oldGrandTotal + oldTotal);
    newGrandTotal = roundMoney(newGrandTotal + newTotal);

    const needsUpdate =
      Math.abs(newTotal - oldTotal) > 0.001 ||
      Math.abs(oldRate - opts.rate) > 0.001 ||
      oldHalf === null ||
      Math.abs(oldHalf - opts.halfRate) > 0.001;

    if (!needsUpdate) continue;

    // Backup original row once before modifying (ON CONFLICT DO NOTHING prevents duplicate backups).
    const bk = await client.query(
      `INSERT INTO overtime_entries_backup_tiered_v1 (
         id, employee_pk, employee_id_snapshot, employee_name_snapshot, overtime_date,
         hours, old_rate_per_hour, old_half_hour_rate, old_total_amount, new_total_amount
       ) VALUES ($1, $2, $3, $4, $5::date, $6, $7, $8, $9, $10)
       ON CONFLICT (id) DO NOTHING`,
      [
        r.id,
        r.employee_pk,
        r.employee_id_snapshot,
        r.employee_name_snapshot,
        formatDateCol(r.overtime_date),
        hrs,
        oldRate,
        oldHalf,
        oldTotal,
        newTotal,
      ]
    );
    if (bk.rowCount && bk.rowCount > 0) backedUpCount += 1;

    await client.query(
      `UPDATE overtime_entries
       SET rate_per_hour = $2,
           half_hour_rate_snapshot = $3,
           total_amount = $4,
           updated_by = $5,
           updated_at = NOW()
       WHERE id = $1`,
      [r.id, opts.rate, opts.halfRate, newTotal, opts.actor]
    );
    updatedCount += 1;
  }

  const rev = await bumpRevisionInTx(client, opts.actor);
  await insertAuditLogInTx(client, {
    action: opts.isAutoMigration ? 'RATE_RECALCULATE_MIGRATION' : 'RATE_RECALCULATE_MANUAL',
    entityId: 'overtime_entries_recalc',
    entityLabel: 'Recalculation Tarif Lembur',
    summary: `Recalculate tarif bertingkat (1j=${opts.rate}, 30m=${opts.halfRate}, floor 30m): ${updatedCount}/${rowsRes.rows.length} transaksi diperbarui (Total ${oldGrandTotal} -> ${newGrandTotal}; backup=${backedUpCount})`,
    actorName: opts.actor,
    before: { totalEntries: rowsRes.rows.length, grandTotalAmount: oldGrandTotal },
    after: {
      totalEntries: rowsRes.rows.length,
      updatedCount,
      backedUpCount,
      grandTotalAmount: newGrandTotal,
      backupTable: 'overtime_entries_backup_tiered_v1',
      ratePerHour: opts.rate,
      halfHourRate: opts.halfRate,
    },
    overrideReason: opts.reason,
  });

  return {
    totalChecked: rowsRes.rows.length,
    updatedCount,
    backedUpCount,
    oldGrandTotal,
    newGrandTotal,
    revision: rev,
  };
}

async function runOvertimeSchemaInit(pool: Pool): Promise<void> {
  await ensureRelationalSchema();
  const client = await pool.connect();
  let migratedRev: number | null = null;
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.overtime_actor_role', 'super_admin', true)`);
    for (const stmt of OVERTIME_DDL_STATEMENTS) {
      await client.query(stmt);
    }
    // Force legacy admin_access_enabled off for strict Super Admin isolation.
    await client.query(
      `INSERT INTO overtime_settings (id, hourly_rate, half_hour_rate, admin_access_enabled, admin_allowed_teams, revision, updated_by)
       VALUES (1, $1, $2, FALSE, '[]'::jsonb, 1, 'system')
       ON CONFLICT (id) DO UPDATE
         SET admin_access_enabled = FALSE,
             admin_allowed_teams = '[]'::jsonb
       WHERE overtime_settings.admin_access_enabled = TRUE`,
      [DEFAULT_OVERTIME_RATE, DEFAULT_OVERTIME_HALF_HOUR_RATE]
    );

    // One-time atomic migration: backup + recalculate ALL existing overtime entries to the new tiered 30m-floor standard.
    const migCheck = await client.query<{ tiered_v2_migrated_at: Date | null }>(
      `SELECT tiered_v2_migrated_at FROM overtime_settings WHERE id = 1 FOR UPDATE`
    );
    if (!migCheck.rows[0]?.tiered_v2_migrated_at) {
      await client.query(
        `UPDATE overtime_settings
         SET hourly_rate = $1, half_hour_rate = $2
         WHERE id = 1`,
        [DEFAULT_OVERTIME_RATE, DEFAULT_OVERTIME_HALF_HOUR_RATE]
      );
      const res = await recalculateAllOvertimeEntriesInTx(client, {
        rate: DEFAULT_OVERTIME_RATE,
        halfRate: DEFAULT_OVERTIME_HALF_HOUR_RATE,
        actor: 'System (Tiered Rate v2)',
        reason: 'Penyesuaian otomatis seluruh data lembur lama ke tarif bertingkat 30 mnt=Rp10.000 / 1 jam=Rp15.000 (sisa < 30 mnt tidak dihitung).',
        isAutoMigration: true,
      });
      await client.query(`UPDATE overtime_settings SET tiered_v2_migrated_at = NOW() WHERE id = 1`);
      migratedRev = res.revision;
      console.log(
        '[overtime] tiered_v2 migration completed:',
        JSON.stringify({
          totalChecked: res.totalChecked,
          updatedCount: res.updatedCount,
          backedUpCount: res.backedUpCount,
          oldGrandTotal: res.oldGrandTotal,
          newGrandTotal: res.newGrandTotal,
        })
      );
    }
    await client.query('COMMIT');
    if (migratedRev !== null) {
      await notifyRevision(pool, migratedRev);
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[overtime] schema init failed:', redactPgErrorMessage(err));
    throw err;
  } finally {
    client.release();
  }
}

export async function ensureOvertimePoolReady(): Promise<Pool> {
  return ensureOvertimePool();
}

async function assertOvertimePeriodUnlocked(
  client: PoolClient,
  isoDate: string,
  checkedMonths?: Set<string>
): Promise<void> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(isoDate || ''))) return;
  const ym = getCutoffPeriodMonthForDate(String(isoDate));
  if (checkedMonths && checkedMonths.has(ym)) return;
  // Safe table existence check using to_regclass() so missing table NEVER aborts the PG transaction (25P02).
  const existsRes = await client.query<{ tbl: string | null }>(
    `SELECT to_regclass('public.workforce_period_locks') AS tbl`
  );
  if (!existsRes.rows[0]?.tbl) {
    checkedMonths?.add(ym);
    return;
  }
  const res = await client.query<{ is_locked: boolean }>(
    `SELECT is_locked FROM workforce_period_locks WHERE period_month = $1 LIMIT 1`,
    [ym]
  );
  if (res.rows[0]?.is_locked) {
    const b = getCutoffPeriodBounds(ym);
    throw new AppHttpError(
      409,
      `Periode cut-off ${b.label} (${b.rangeLabel}) sudah ditutup. Buka kembali dengan alasan di Pengaturan Workforce terlebih dahulu.`
    );
  }
  checkedMonths?.add(ym);
}

async function ensureOvertimePool(): Promise<Pool> {
  if (!hasPostgresConfig()) {
    throw new AppHttpError(503, 'Modul Lemburan Inventory memerlukan koneksi Neon PostgreSQL.');
  }
  const pool = getPool();
  if (!pool) {
    throw new AppHttpError(503, 'Koneksi database PostgreSQL belum tersedia.');
  }
  if (!globalThis._sgpOvertimeSchemaV2Promise) {
    globalThis._sgpOvertimeSchemaV2Promise = runOvertimeSchemaInit(pool).catch((err) => {
      globalThis._sgpOvertimeSchemaV2Promise = undefined;
      console.error('Overtime schema init error:', redactPgErrorMessage(err));
      throw err;
    });
  }
  await globalThis._sgpOvertimeSchemaV2Promise;
  return pool;
}

// === Super Admin Database Transaction Guard (Layer 3) ===
async function withSuperAdminTx<T>(
  pool: Pool,
  actorRole: OvertimeAuthContext['pinRole'],
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  if (actorRole !== 'super_admin') {
    throw new AppHttpError(403, 'Akses ditolak: hanya Super Admin yang diizinkan mengubah data lemburan.');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.overtime_actor_role', 'super_admin', true)`);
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

// === Dedicated lightweight LISTEN/NOTIFY stream for Lemburan Inventory ===
const otSubscribers = new Set<Response>();
let otListener: Client | undefined;
let otListenReady: Promise<void> | undefined;
let otJoining: Promise<number> | undefined;
let otObserved = 0;

function otInitialRevision(current: () => Promise<number>): Promise<number> {
  if (otJoining) return otJoining;
  const pending = current().finally(() => {
    if (otJoining === pending) otJoining = undefined;
  });
  otJoining = pending;
  return pending;
}

function disconnectOtListener(client: Client): void {
  if (client !== otListener) return;
  otJoining = undefined;
  otObserved = 0;
  otListener = undefined;
  otListenReady = undefined;
  void client.end().catch(() => {});
  for (const res of otSubscribers) res.end();
  otSubscribers.clear();
}

function ensureOtListener(): Promise<void> {
  if (otListenReady) return otListenReady;
  const client = new Client({ connectionString: directDatabaseUrl(), connectionTimeoutMillis: 5000 });
  otListener = client;
  client.on('error', () => disconnectOtListener(client));
  client.on('end', () => disconnectOtListener(client));
  client.on('notification', ({ payload }) => {
    if (otListener !== client || !payload || !/^\d+$/.test(payload)) return;
    const rev = Number(payload);
    if (!Number.isSafeInteger(rev)) return;
    otObserved = Math.max(otObserved, rev);
    for (const res of otSubscribers) {
      if (!res.write(`data: ${payload}\n\n`)) res.end();
    }
  });
  otListenReady = client
    .connect()
    .then(async () => {
      await client.query(`LISTEN ${OVERTIME_PG_CHANNEL}`);
    })
    .catch((err) => {
      disconnectOtListener(client);
      throw err;
    });
  return otListenReady;
}

async function streamOvertimeRevisions(res: Response, current: () => Promise<number>): Promise<void> {
  if (res.destroyed) return;
  if (!directDatabaseUrl() || otSubscribers.size >= 100) {
    res.sendStatus(503);
    return;
  }
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'private, no-store, no-transform',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 5000\n\n');
  otSubscribers.add(res);
  const heartbeat = setInterval(() => res.write('event: heartbeat\ndata: 1\n\n'), 20000);
  const expiry = setTimeout(() => {
    res.end('event: renew\ndata: 1\n\n');
  }, 250000);
  const closed = new Promise<void>((resolve) => {
    const cleanup = () => {
      res.off('close', cleanup);
      res.off('finish', cleanup);
      clearTimeout(expiry);
      clearInterval(heartbeat);
      otSubscribers.delete(res);
      if (!otSubscribers.size && otListener) disconnectOtListener(otListener);
      resolve();
    };
    res.once('close', cleanup);
    res.once('finish', cleanup);
  });
  try {
    await ensureOtListener();
    if (!otSubscribers.has(res)) return;
    const rev = Math.max(await otInitialRevision(current), otObserved);
    if (otSubscribers.has(res)) res.write(`data: ${rev}\n\n`);
  } catch {
    res.end();
  }
  await closed;
}

function overtimeRevisionChannel(secret: Buffer, day: number): string {
  return crypto.createHmac('sha256', secret).update(`overtime-revision-sa/${day}`).digest('hex');
}

// === DB helpers & row mappers ===
async function readSettingsRow(client: Pool | PoolClient): Promise<{
  hourlyRate: number;
  halfHourRate: number;
  revision: number;
  updatedBy: string;
  updatedAt: string;
}> {
  const res = await client.query<Record<string, unknown>>(
    `SELECT hourly_rate, half_hour_rate, revision, updated_by, updated_at
     FROM overtime_settings WHERE id = 1 LIMIT 1`
  );
  if (!res.rows.length) {
    return {
      hourlyRate: DEFAULT_OVERTIME_RATE,
      halfHourRate: DEFAULT_OVERTIME_HALF_HOUR_RATE,
      revision: 1,
      updatedBy: 'system',
      updatedAt: new Date().toISOString(),
    };
  }
  const r = res.rows[0];
  const rawHalf = r.half_hour_rate !== null && r.half_hour_rate !== undefined ? Number(r.half_hour_rate) : NaN;
  return {
    hourlyRate: Number(r.hourly_rate || DEFAULT_OVERTIME_RATE),
    halfHourRate: Number.isFinite(rawHalf) && rawHalf >= 0 ? rawHalf : DEFAULT_OVERTIME_HALF_HOUR_RATE,
    revision: Number(r.revision || 1),
    updatedBy: String(r.updated_by || 'system'),
    updatedAt: r.updated_at ? new Date(String(r.updated_at)).toISOString() : new Date().toISOString(),
  };
}

async function bumpRevisionInTx(client: PoolClient, actor: string): Promise<number> {
  const res = await client.query<{ revision: string | number }>(
    `UPDATE overtime_settings
     SET revision = revision + 1, updated_by = $1, updated_at = NOW()
     WHERE id = 1
     RETURNING revision`,
    [actor]
  );
  return Number(res.rows[0]?.revision || 1);
}

async function notifyRevision(pool: Pool, revision: number): Promise<void> {
  if (process.env.WAREHOUSE_LIVE !== 'pg') return;
  if (!Number.isSafeInteger(revision) || revision <= 0) return;
  await pool.query(`SELECT pg_notify($1, $2)`, [OVERTIME_PG_CHANNEL, String(revision)]).catch(() => {});
}

async function insertAuditLogInTx(
  client: PoolClient,
  params: {
    action: string;
    entityId: string;
    entityLabel: string;
    summary: string;
    actorName: string;
    statusLabel?: string;
    qtyDelta?: number | null;
    before?: unknown;
    after?: unknown;
    overrideReason?: string;
  }
): Promise<void> {
  const nowMs = Date.now();
  const id = `act_ot_${nowMs.toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
  await client.query(
    `INSERT INTO audit_logs (
       id, warehouse_id, user_id, actor_email, actor_name, actor_role,
       module, action, entity_id, entity_label, summary,
       sku, item_name, location_code, qty_delta, status_label,
       before_json, after_json, override_reason, source, timestamp_wib, created_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb,$18::jsonb,$19,$20,$21,$22)`,
    [
      id,
      'overtime',
      null,
      '',
      params.actorName,
      'super_admin',
      OVERTIME_MODULE,
      params.action,
      params.entityId,
      params.entityLabel,
      params.summary,
      '',
      params.entityLabel,
      '',
      params.qtyDelta ?? null,
      params.statusLabel || 'SELESAI',
      params.before !== undefined ? JSON.stringify(params.before) : null,
      params.after !== undefined ? JSON.stringify(params.after) : null,
      params.overrideReason || null,
      'server',
      formatServerWibDateTime(nowMs),
      new Date(nowMs),
    ]
  );
}

function mapEmployeeRow(r: Record<string, unknown>): EmployeeDTO {
  return {
    id: String(r.id),
    employeeId: String(r.employee_id),
    fullName: String(r.full_name),
    position: String(r.position || ''),
    site: String(r.site || ''),
    team: normalizeOvertimeTeam(r.team) || 'A',
    userId: r.user_id ? String(r.user_id) : null,
    status: r.status === 'inactive' ? 'inactive' : 'active',
    createdBy: String(r.created_by || 'system'),
    updatedBy: String(r.updated_by || 'system'),
    createdAt: r.created_at ? new Date(String(r.created_at)).toISOString() : '',
    updatedAt: r.updated_at ? new Date(String(r.updated_at)).toISOString() : '',
  };
}

function formatDateCol(val: unknown): string {
  if (!val) return '';
  if (val instanceof Date && !Number.isNaN(val.getTime())) {
    return `${val.getUTCFullYear()}-${String(val.getUTCMonth() + 1).padStart(2, '0')}-${String(
      val.getUTCDate()
    ).padStart(2, '0')}`;
  }
  const s = String(val).trim();
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  return m ? m[1] : s;
}

function mapEntryRow(r: Record<string, unknown>): OvertimeEntryDTO {
  return {
    id: String(r.id),
    inputDone: r.input_done === true,
    idempotencyKey: r.idempotency_key ? String(r.idempotency_key) : null,
    employeePk: String(r.employee_pk),
    employeeId: String(r.employee_id_snapshot),
    employeeName: String(r.employee_name_snapshot),
    position: String(r.position_snapshot || ''),
    site: String(r.site_snapshot || ''),
    team: normalizeOvertimeTeam(r.team_snapshot) || 'A',
    overtimeDate: formatDateCol(r.overtime_date),
    hours: roundHours(r.hours),
    ratePerHour: roundMoney(Number(r.rate_per_hour || 0)),
    halfHourRate:
      r.half_hour_rate_snapshot !== null && r.half_hour_rate_snapshot !== undefined
        ? roundMoney(Number(r.half_hour_rate_snapshot))
        : DEFAULT_OVERTIME_HALF_HOUR_RATE,
    totalAmount: roundMoney(Number(r.total_amount || 0)),
    activity: String(r.activity || ''),
    notes: String(r.notes || ''),
    status: (String(r.status || 'APPROVED').toUpperCase() as OvertimeStatus) || 'APPROVED',
    rejectionReason: String(r.rejection_reason || ''),
    submittedAt: r.submitted_at ? new Date(String(r.submitted_at)).toISOString() : null,
    submittedBy: String(r.submitted_by || ''),
    approvedAt: r.approved_at ? new Date(String(r.approved_at)).toISOString() : null,
    approvedBy: String(r.approved_by || ''),
    lockedAt: r.locked_at ? new Date(String(r.locked_at)).toISOString() : null,
    lockedBy: String(r.locked_by || ''),
    createdBy: String(r.created_by || 'system'),
    updatedBy: String(r.updated_by || 'system'),
    createdAt: r.created_at ? new Date(String(r.created_at)).toISOString() : '',
    updatedAt: r.updated_at ? new Date(String(r.updated_at)).toISOString() : '',
  };
}

function parseOptionalTeam(raw: unknown): OvertimeTeam | null {
  const s = String(raw ?? '').trim().toUpperCase();
  if (!s || s === 'ALL') return null;
  return normalizeOvertimeTeam(s);
}

// === Validation Schemas (accepts flexible safe inputs: numeric Employee ID, DD-MM-YYYY or YYYY-MM-DD, comma/dot decimals) ===
const teamSchema = z
  .union([z.string(), z.null(), z.undefined()])
  .transform((v) => normalizeOvertimeTeam(v))
  .refine((v): v is OvertimeTeam => v === 'A' || v === 'B' || v === 'C', 'Tim harus dipilih antara A, B, atau C.');

const PLACEHOLDER_ID_RE = /^[-–—_./\s]+$/;

function isPlaceholderEmployeeId(raw: string): boolean {
  const s = raw.trim();
  return !s || PLACEHOLDER_ID_RE.test(s);
}

async function generateNextTempEmployeeId(client: PoolClient): Promise<string> {
  const res = await client.query<{ max_num: number }>(
    `SELECT COALESCE(MAX(CAST(SUBSTRING(employee_id FROM '^TEMP-([0-9]+)$') AS INTEGER)), 0)::int AS max_num
     FROM employees
     WHERE employee_id ~ '^TEMP-[0-9]+$'`
  );
  let next = Number(res.rows[0]?.max_num || 0) + 1;
  for (let i = 0; i < 20; i++) {
    const candidate = `TEMP-${String(next).padStart(3, '0')}`;
    const check = await client.query(`SELECT 1 FROM employees WHERE employee_id = $1 LIMIT 1`, [candidate]);
    if (!check.rows.length) return candidate;
    next += 1;
  }
  return `TEMP-${Date.now().toString(36).toUpperCase().slice(-6)}`;
}

const employeeIdSchema = z
  .union([z.string(), z.number()])
  .transform((v) => normalizeEmployeeCode(v))
  .refine((v) => v.length <= 64, 'Employee ID maksimal 64 karakter.');

const isoDateFieldSchema = z
  .string()
  .trim()
  .transform((v) => normalizeIsoDateInput(v))
  .refine((v) => Boolean(v), 'Tanggal lembur tidak valid (gunakan YYYY-MM-DD atau DD-MM-YYYY).');

const employeeSchema = z.object({
  employeeId: employeeIdSchema.optional().default(''),
  autoGenerateId: z.boolean().optional().default(false),
  fullName: z.string().trim().min(1, 'Nama karyawan wajib diisi.').max(160),
  position: z.string().trim().max(120).optional().default(''),
  site: z.string().trim().max(120).optional().default(''),
  team: teamSchema,
  userId: z.string().trim().max(64).nullable().optional(),
  status: z.enum(['active', 'inactive']).optional().default('active'),
});

const batchEntriesSchema = z.object({
  overtimeDate: isoDateFieldSchema,
  team: teamSchema.optional(),
  activity: z.string().trim().max(500).optional().default(''),
  notes: z.string().trim().max(1000).optional().default(''),
  idempotencyKey: z.string().trim().max(100).optional(),
  items: z
    .array(
      z.object({
        employeePk: z.string().trim().min(1, 'Karyawan wajib dipilih.').max(64),
        hours: z.union([z.number(), z.string()]),
        activity: z.string().trim().max(500).optional(),
        notes: z.string().trim().max(1000).optional(),
        overtimeDate: isoDateFieldSchema.optional(),
        idempotencyKey: z.string().trim().max(120).optional(),
      })
    )
    .min(1, 'Pilih minimal 1 karyawan.')
    .max(100, 'Maksimal 100 karyawan per sesi input.'),
});

const updateEntrySchema = z.object({
  overtimeDate: isoDateFieldSchema.optional(),
  hours: z.union([z.number(), z.string()]).optional(),
  activity: z.string().trim().min(2, 'Deskripsi pekerjaan wajib diisi.').max(500).optional(),
  notes: z.string().trim().max(1000).optional(),
  overrideReason: z.string().trim().max(500).optional(),
});

const settingsSchema = z.object({
  hourlyRate: z
    .union([z.number(), z.string()])
    .transform((v) => Number(String(v).replace(/[^\d.,-]/g, '').replace(',', '.')))
    .refine(
      (n) => Number.isFinite(n) && n > 0 && n <= 10_000_000,
      'Tarif lembur per jam harus di antara Rp1 sampai Rp10.000.000.'
    ),
  halfHourRate: z
    .union([z.number(), z.string()])
    .transform((v) => Number(String(v).replace(/[^\d.,-]/g, '').replace(',', '.')))
    .refine(
      (n) => Number.isFinite(n) && n >= 0 && n <= 10_000_000,
      'Tarif lembur 30 menit harus di antara Rp0 sampai Rp10.000.000.'
    )
    .optional(),
});

const importEmployeesSchema = z.object({
  rows: z
    .array(
      z.object({
        employeeId: z.union([z.string(), z.number(), z.null(), z.undefined()]).transform((v) => String(v ?? '').trim()).refine((v) => v.length <= 64),
        fullName: z.string().trim().min(1).max(160),
        position: z.string().trim().max(120).optional().default(''),
        site: z.string().trim().max(120).optional().default(''),
        team: z.string().trim().min(1).max(16),
      })
    )
    .min(1)
    .max(1000),
});

function mapOvertimeError(err: unknown, req: Request): { status: number; error: string; code?: string } {
  if (err instanceof AppHttpError || ((err as { name?: string })?.name === 'AppHttpError' && typeof (err as { status?: number })?.status === 'number')) {
    const e = err as { status: number; message: string; code?: string };
    return { status: e.status, error: e.message, ...(e.code ? { code: e.code } : {}) };
  }
  const pg = err as { code?: string; constraint?: string; table?: string; message?: string } | null;
  const code = typeof pg?.code === 'string' ? pg.code : '';
  const safeMsg = redactPgErrorMessage(err);
  console.error(
    `[overtime] ${req.method} ${req.path} failed`,
    JSON.stringify({ code, constraint: pg?.constraint || '', table: pg?.table || '', message: safeMsg })
  );

  if (code === '23505') {
    if (String(pg?.constraint || '').includes('employee_id')) {
      return { status: 409, error: 'Employee ID sudah terdaftar di Master Employee.', code: 'DUPLICATE_EMPLOYEE_ID' };
    }
    if (String(pg?.constraint || '').includes('idempotency')) {
      return { status: 409, error: 'Transaksi ini sudah pernah disimpan (duplikat dicegah).', code: 'DUPLICATE_ENTRY' };
    }
    return { status: 409, error: 'Data duplikat atau sudah terdaftar.', code: 'CONFLICT' };
  }
  if (code === '23503') {
    return { status: 400, error: 'Referensi data karyawan tidak ditemukan di Master Employee.', code: 'INVALID_REFERENCE' };
  }
  if (code === '23514') {
    return { status: 400, error: 'Data tidak memenuhi aturan validasi (cek Tim A/B/C, jam 0,1–24, atau tarif > 0).', code: 'CHECK_VIOLATION' };
  }
  if (code === '22P02') {
    return { status: 400, error: 'Format tanggal atau angka tidak valid.', code: 'INVALID_FORMAT' };
  }
  if (code === '22001') {
    return { status: 400, error: 'Panjang teks melebihi batas maksimal kolom database.', code: 'VALUE_TOO_LONG' };
  }
  if (code === '42501') {
    return { status: 403, error: 'Operasi database ditolak oleh proteksi Super Admin.', code: 'DB_FORBIDDEN' };
  }
  if (code === '42P01' || code === '42703') {
    // Reset cached schema init promise so the next request safely re-runs idempotent migrations.
    globalThis._sgpOvertimeSchemaV2Promise = undefined;
    return { status: 500, error: 'Struktur tabel lemburan sedang disinkronkan. Silakan coba simpan ulang.', code: 'SCHEMA_MISMATCH' };
  }
  if (
    code === '08001' ||
    code === '08006' ||
    code === '57P01' ||
    code === '53300' ||
    code === 'ECONNREFUSED' ||
    code === 'ETIMEDOUT' ||
    code === 'ENOTFOUND'
  ) {
    return { status: 503, error: 'Koneksi ke database Neon PostgreSQL sedang bermasalah. Coba beberapa saat lagi.', code: 'DB_UNAVAILABLE' };
  }
  return { status: 500, error: 'Terjadi kesalahan internal server saat memproses data lemburan.', code: 'INTERNAL_ERROR' };
}

function wrap(fn: (req: Request, res: Response, next: NextFunction) => Promise<void>): RequestHandler {
  return (req, res, next) => {
    void fn(req, res, next).catch((err) => {
      if (res.headersSent) return;
      const mapped = mapOvertimeError(err, req);
      res.status(mapped.status).json({
        error: mapped.error,
        ...(mapped.code ? { code: mapped.code } : {}),
      });
    });
  };
}

export function mountOvertimeModule(app: Express, deps: MountOvertimeOptions): void {
  // Layer 2: STRICT SUPER ADMIN ONLY authorization on every endpoint.
  async function requireSuperAdmin(
    req: Request
  ): Promise<{ auth: OvertimeAuthContext; pool: Pool; secret: Buffer; actor: string }> {
    const [auth, secret] = await Promise.all([deps.authorize(req), deps.getSessionSecret()]);
    if (!auth.authenticated) {
      throw new AppHttpError(401, 'Silakan masuk terlebih dahulu.');
    }
    if (auth.pinRole !== 'super_admin') {
      throw new AppHttpError(
        403,
        'Akses ditolak. Menu dan API Lemburan Inventory hanya dapat diakses oleh Super Admin.'
      );
    }
    const pool = await ensureOvertimePool();
    return {
      auth,
      pool,
      secret,
      actor: (auth.appSub ? `${SUPER_ADMIN_ACTOR} (${auth.appSub})` : SUPER_ADMIN_ACTOR).slice(0, 120),
    };
  }

  // 1. Access bootstrap (strictly 403 for Admin, Stockkeeper, Coordinator, etc.)
  app.get(
    '/api/overtime/access',
    wrap(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const { pool, secret } = await requireSuperAdmin(req);
      const settings = await readSettingsRow(pool);
      const liveChannel = overtimeRevisionChannel(secret, Math.floor(Date.now() / 86400000));
      // Keep PG SSE opt-in (WAREHOUSE_LIVE=pg) so idle tabs do not hold 2GB Fluid Compute instances open for 250s.
      const liveEnabled = Boolean(process.env.WAREHOUSE_LIVE === 'pg' && directDatabaseUrl());
      res.json({
        allowed: true,
        role: 'super_admin',
        hourlyRate: settings.hourlyRate,
        halfHourRate: settings.halfHourRate,
        revision: settings.revision,
        liveChannel,
        liveEnabled,
      });
    })
  );

  // 2. Revision check (CDN-cached read-only channel + authenticated fallback) & opt-in SSE stream
  app.get(
    '/api/overtime/revision/:channel',
    wrap(async (req, res) => {
      res.setHeader('Cache-Control', 'private, no-store');
      const secret = await deps.getSessionSecret();
      const day = Math.floor(Date.now() / 86400000);
      if (![day, day - 1].some((d) => req.params.channel === overtimeRevisionChannel(secret, d))) {
        res.sendStatus(404);
        return;
      }
      const pool = await ensureOvertimePool();
      const settings = await readSettingsRow(pool);
      res.setHeader('Vercel-CDN-Cache-Control', 'public, s-maxage=10, stale-while-revalidate=5');
      res.json({ revision: settings.revision });
    })
  );

  app.get(
    '/api/overtime/revision',
    wrap(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const { pool } = await requireSuperAdmin(req);
      const settings = await readSettingsRow(pool);
      res.json({ revision: settings.revision });
    })
  );

  app.get(
    '/api/overtime/live/:channel',
    wrap(async (req, res) => {
      const secret = await deps.getSessionSecret();
      const day = Math.floor(Date.now() / 86400000);
      if (![day, day - 1].some((d) => req.params.channel === overtimeRevisionChannel(secret, d))) {
        res.sendStatus(404);
        return;
      }
      const pool = await ensureOvertimePool();
      await streamOvertimeRevisions(res, async () => (await readSettingsRow(pool)).revision);
    })
  );

  // 3. Dashboard (KPIs, team comparison, daily trend, top 5 employees, recent activity)
  app.get(
    '/api/overtime/dashboard',
    wrap(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const { pool } = await requireSuperAdmin(req);
      const settings = await readSettingsRow(pool);
      const fallback = computeDateRangePreset('month', getCurrentWibIsoDate());
      const from = isValidIsoDate(String(req.query.from || '')) ? String(req.query.from) : fallback.from;
      const to = isValidIsoDate(String(req.query.to || '')) ? String(req.query.to) : fallback.to;
      const team = parseOptionalTeam(req.query.team);
      const site = String(req.query.site || '').trim();

      const conds: string[] = [
        'deleted_at IS NULL',
        'overtime_date >= $1::date',
        'overtime_date <= $2::date',
      ];
      const vals: unknown[] = [from, to];
      if (team) {
        vals.push(team);
        conds.push(`team_snapshot = $${vals.length}`);
      }
      if (site && site !== 'ALL') {
        vals.push(site);
        conds.push(`site_snapshot = $${vals.length}`);
      }
      const whereSql = conds.join(' AND ');

      const [aggRes, teamRes, trendRes, topRes, recentRes, sitesRes] = await Promise.all([
        pool.query<Record<string, unknown>>(
          `SELECT COUNT(DISTINCT employee_pk)::int AS total_emp,
                  COALESCE(SUM(hours), 0)::numeric AS total_hours,
                  COALESCE(SUM(total_amount), 0)::numeric AS total_amount,
                  COUNT(*)::int AS total_tx
           FROM overtime_entries WHERE ${whereSql}`,
          vals
        ),
        pool.query<Record<string, unknown>>(
          `SELECT team_snapshot AS team,
                  COUNT(DISTINCT employee_pk)::int AS emp_count,
                  COALESCE(SUM(hours), 0)::numeric AS total_hours,
                  COALESCE(SUM(total_amount), 0)::numeric AS total_amount,
                  COUNT(*)::int AS tx_count
           FROM overtime_entries WHERE ${whereSql}
           GROUP BY team_snapshot`,
          vals
        ),
        pool.query<Record<string, unknown>>(
          `SELECT overtime_date,
                  COALESCE(SUM(hours), 0)::numeric AS total_hours,
                  COALESCE(SUM(total_amount), 0)::numeric AS total_amount,
                  COUNT(*)::int AS tx_count
           FROM overtime_entries WHERE ${whereSql}
           GROUP BY overtime_date
           ORDER BY overtime_date ASC`,
          vals
        ),
        pool.query<Record<string, unknown>>(
          `SELECT employee_pk,
                  MAX(employee_id_snapshot) AS emp_id,
                  MAX(employee_name_snapshot) AS emp_name,
                  MAX(team_snapshot) AS team,
                  MAX(site_snapshot) AS site,
                  COUNT(DISTINCT overtime_date)::int AS total_days,
                  COALESCE(SUM(hours), 0)::numeric AS total_hours,
                  COALESCE(SUM(total_amount), 0)::numeric AS total_amount
           FROM overtime_entries WHERE ${whereSql}
           GROUP BY employee_pk
           ORDER BY total_hours DESC, total_amount DESC
           LIMIT 5`,
          vals
        ),
        pool.query<Record<string, unknown>>(
          `SELECT * FROM overtime_entries WHERE ${whereSql}
           ORDER BY overtime_date DESC, created_at DESC
           LIMIT 6`,
          vals
        ),
        pool.query<{ site: string }>(
          `SELECT DISTINCT site FROM employees WHERE site <> '' ORDER BY site ASC`
        ),
      ]);

      const byTeam: OvertimeDashboardDTO['byTeam'] = {
        A: { team: 'A', employeesCount: 0, transactionsCount: 0, totalHours: 0, totalAmount: 0 },
        B: { team: 'B', employeesCount: 0, transactionsCount: 0, totalHours: 0, totalAmount: 0 },
        C: { team: 'C', employeesCount: 0, transactionsCount: 0, totalHours: 0, totalAmount: 0 },
      };
      for (const r of teamRes.rows) {
        const t = normalizeOvertimeTeam(r.team);
        if (!t) continue;
        byTeam[t] = {
          team: t,
          employeesCount: Number(r.emp_count || 0),
          transactionsCount: Number(r.tx_count || 0),
          totalHours: roundHours(r.total_hours),
          totalAmount: roundMoney(Number(r.total_amount || 0)),
        };
      }

      const agg = aggRes.rows[0] || {};
      const payload: OvertimeDashboardDTO = {
        revision: settings.revision,
        hourlyRate: settings.hourlyRate,
        halfHourRate: settings.halfHourRate,
        from,
        to,
        totalEmployees: Number(agg.total_emp || 0),
        totalHours: roundHours(agg.total_hours),
        totalAmount: roundMoney(Number(agg.total_amount || 0)),
        totalTransactions: Number(agg.total_tx || 0),
        byTeam,
        dailyTrend: trendRes.rows.map((r) => ({
          date: formatDateCol(r.overtime_date),
          totalHours: roundHours(r.total_hours),
          totalAmount: roundMoney(Number(r.total_amount || 0)),
          transactionsCount: Number(r.tx_count || 0),
        })),
        topEmployees: topRes.rows.map((r) => ({
          employeePk: String(r.employee_pk),
          employeeId: String(r.emp_id || ''),
          employeeName: String(r.emp_name || ''),
          team: normalizeOvertimeTeam(r.team) || 'A',
          site: String(r.site || ''),
          totalDays: Number(r.total_days || 0),
          totalHours: roundHours(r.total_hours),
          totalAmount: roundMoney(Number(r.total_amount || 0)),
        })),
        recentEntries: recentRes.rows.map(mapEntryRow),
        sites: sitesRes.rows.map((r) => String(r.site)),
      };
      res.json(payload);
    })
  );

  // 4. Paginated & filtered Entries (Data Lembur)
  app.get(
    '/api/overtime/entries',
    wrap(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const { pool } = await requireSuperAdmin(req);
      const settings = await readSettingsRow(pool);
      const team = parseOptionalTeam(req.query.team);
      const from = isValidIsoDate(String(req.query.from || '')) ? String(req.query.from) : '';
      const to = isValidIsoDate(String(req.query.to || '')) ? String(req.query.to) : '';
      const site = String(req.query.site || '').trim();
      const employeePk = String(req.query.employeePk || '').trim();
      const q = String(req.query.q || '').trim().toLowerCase();
      const sortByRaw = String(req.query.sortBy || 'date').trim();
      const sortDir = String(req.query.sortDir || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
      const page = Math.max(1, Number(req.query.page || 1) || 1);
      const limit = Math.max(10, Math.min(200, Number(req.query.limit || 20) || 20));

      const sortCol =
        sortByRaw === 'hours'
          ? 'hours'
          : sortByRaw === 'total'
            ? 'total_amount'
            : sortByRaw === 'name'
              ? 'employee_name_snapshot'
              : 'overtime_date';

      const conds: string[] = ['deleted_at IS NULL'];
      const vals: unknown[] = [];
      if (team) {
        vals.push(team);
        conds.push(`team_snapshot = $${vals.length}`);
      }
      if (from) {
        vals.push(from);
        conds.push(`overtime_date >= $${vals.length}::date`);
      }
      if (to) {
        vals.push(to);
        conds.push(`overtime_date <= $${vals.length}::date`);
      }
      if (site && site !== 'ALL') {
        vals.push(site);
        conds.push(`site_snapshot = $${vals.length}`);
      }
      if (employeePk && employeePk !== 'ALL') {
        vals.push(employeePk);
        conds.push(`employee_pk = $${vals.length}`);
      }
      if (q) {
        vals.push(`%${q}%`);
        conds.push(
          `(LOWER(employee_name_snapshot) LIKE $${vals.length} OR LOWER(employee_id_snapshot) LIKE $${vals.length} OR LOWER(activity) LIKE $${vals.length} OR LOWER(site_snapshot) LIKE $${vals.length})`
        );
      }

      const whereSql = conds.join(' AND ');
      const totalsRes = await pool.query<Record<string, unknown>>(
        `SELECT COUNT(*)::int AS total_items,
                COALESCE(SUM(hours), 0)::numeric AS total_hours,
                COALESCE(SUM(total_amount), 0)::numeric AS total_amount
         FROM overtime_entries WHERE ${whereSql}`,
        vals
      );
      const totalItems = Number(totalsRes.rows[0]?.total_items || 0);
      const totalPages = Math.max(1, Math.ceil(totalItems / limit));
      const safePage = Math.min(page, totalPages);
      const offset = (safePage - 1) * limit;

      const listVals = [...vals, limit, offset];
      const listRes = await pool.query<Record<string, unknown>>(
        `SELECT * FROM overtime_entries
         WHERE ${whereSql}
         ORDER BY ${sortCol} ${sortDir}, created_at DESC
         LIMIT $${listVals.length - 1} OFFSET $${listVals.length}`,
        listVals
      );

      res.json({
        revision: settings.revision,
        page: safePage,
        limit,
        totalItems,
        totalPages,
        filteredHours: roundHours(totalsRes.rows[0]?.total_hours),
        filteredAmount: roundMoney(Number(totalsRes.rows[0]?.total_amount || 0)),
        items: listRes.rows.map(mapEntryRow),
      });
    })
  );

  // 5. Create / Bulk Create (single or editable table session, transactional & idempotent)
  app.post(
    '/api/overtime/entries/batch',
    wrap(async (req, res) => {
      const { auth, pool, actor } = await requireSuperAdmin(req);
      const parsed = batchEntriesSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Data lembur tidak valid.' });
        return;
      }
      const data = parsed.data;
      const outcome = await withSuperAdminTx(pool, auth.pinRole, async (client) => {
        const settings = await readSettingsRow(client);
        const rate = settings.hourlyRate;
        const halfRate = settings.halfHourRate;
        const empPks = Array.from(new Set(data.items.map((it) => it.employeePk)));
        const empRes = await client.query<Record<string, unknown>>(
          `SELECT * FROM employees WHERE id = ANY($1::text[])`,
          [empPks]
        );
        const empById = new Map<string, EmployeeDTO>();
        for (const r of empRes.rows) {
          const e = mapEmployeeRow(r);
          empById.set(e.id, e);
        }

        const created: OvertimeEntryDTO[] = [];
        let duplicatesSkipped = 0;
        const checkedMonths = new Set<string>();
        const seenInBatch = new Set<string>();

        for (let idx = 0; idx < data.items.length; idx++) {
          const it = data.items[idx];
          const emp = empById.get(it.employeePk);
          if (!emp) {
            throw new AppHttpError(400, `Karyawan pada baris ${idx + 1} tidak ditemukan di Master Employee.`);
          }
          if (emp.status !== 'active') {
            throw new AppHttpError(400, `Karyawan ${emp.fullName} berstatus nonaktif.`);
          }
          if (data.team && emp.team !== data.team) {
            throw new AppHttpError(
              400,
              `Karyawan ${emp.fullName} terdaftar di Tim ${emp.team}, bukan Tim ${data.team}.`
            );
          }

          const hours = roundHours(it.hours);
          if (!Number.isFinite(hours) || hours <= 0 || hours > 24) {
            throw new AppHttpError(400, `Jam lembur untuk ${emp.fullName} harus di antara 0,1 sampai 24 jam.`);
          }
          const itemActivity = String(it.activity || data.activity || '').trim();
          if (itemActivity.length < 2) {
            throw new AppHttpError(400, `Deskripsi pekerjaan untuk ${emp.fullName} wajib diisi.`);
          }
          const itemDate = it.overtimeDate || data.overtimeDate;
          const dupKey = `${emp.id}::${itemDate}`;
          if (seenInBatch.has(dupKey)) {
            throw new AppHttpError(
              400,
              `Karyawan ${emp.fullName} dipilih lebih dari sekali untuk tanggal ${itemDate}.`
            );
          }
          seenInBatch.add(dupKey);
          await assertOvertimePeriodUnlocked(client, itemDate, checkedMonths);
          const itemNotes = String(it.notes ?? data.notes ?? '').trim();
          const totalAmount = calculateOvertimeTotal(hours, rate, halfRate);
          const idempKey =
            it.idempotencyKey || (data.idempotencyKey ? `${data.idempotencyKey}:${idx}:${emp.id}` : null);
          const entryId = `ot_${Date.now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`;

          const ins = await client.query<Record<string, unknown>>(
            `INSERT INTO overtime_entries (
               id, idempotency_key, employee_pk, employee_id_snapshot, employee_name_snapshot,
               position_snapshot, site_snapshot, team_snapshot, overtime_date, hours,
               rate_per_hour, half_hour_rate_snapshot, total_amount, activity, notes, status,
               approved_at, approved_by, created_by, updated_by
             ) VALUES (
               $1, $2, $3, $4, $5,
               $6, $7, $8, $9::date, $10,
               $11, $12, $13, $14, $15, 'APPROVED',
               NOW(), $16, $16, $16
             )
             ON CONFLICT (idempotency_key) DO NOTHING
             RETURNING *`,
            [
              entryId,
              idempKey,
              emp.id,
              emp.employeeId,
              emp.fullName,
              emp.position,
              emp.site,
              emp.team,
              itemDate,
              hours,
              rate,
              halfRate,
              totalAmount,
              itemActivity,
              itemNotes,
              actor,
            ]
          );

          if (!ins.rows.length) {
            duplicatesSkipped += 1;
            continue;
          }
          const dto = mapEntryRow(ins.rows[0]);
          created.push(dto);

          await insertAuditLogInTx(client, {
            action: 'CREATE',
            entityId: dto.id,
            entityLabel: `${dto.employeeId} · ${dto.employeeName}`,
            summary: `Input lembur Tim ${dto.team} (${dto.overtimeDate}): ${dto.hours} jam — ${dto.activity}`,
            actorName: actor,
            statusLabel: dto.status,
            qtyDelta: dto.hours,
            after: dto,
          });
        }

        const newRevision = created.length > 0 ? await bumpRevisionInTx(client, actor) : settings.revision;
        return { created, duplicatesSkipped, newRevision };
      });

      if (outcome.created.length > 0) await notifyRevision(pool, outcome.newRevision);
      res.status(outcome.created.length > 0 ? 201 : 200).json({
        ok: true,
        revision: outcome.newRevision,
        createdCount: outcome.created.length,
        duplicatesSkipped: outcome.duplicatesSkipped,
        items: outcome.created,
      });
    })
  );

  // Independent of approval and payment. Do not recalculate hours or tariff here.
  app.put('/api/overtime/entries/:id/input-done', wrap(async (req, res) => {
    const { auth, pool, actor } = await requireSuperAdmin(req);
    const parsed = z.object({ done: z.boolean(), updatedAt: z.string().datetime() }).strict().safeParse(req.body);
    if (!parsed.success) throw new AppHttpError(400, 'Status input lembur tidak valid.');
    const { done, updatedAt } = parsed.data;
    const outcome = await withSuperAdminTx(pool, auth.pinRole, async client => {
      const found = await client.query<Record<string, unknown>>(
        'SELECT * FROM overtime_entries WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [req.params.id]);
      if (!found.rows.length) throw new AppHttpError(404, 'Data lembur tidak ditemukan.');
      const before = mapEntryRow(found.rows[0]);
      if (before.inputDone === done) return {item:before, revision:null};
      if (before.updatedAt !== updatedAt) throw new AppHttpError(409, 'Data lembur berubah. Periksa ulang sebelum mencentang.');
      await assertOvertimePeriodUnlocked(client, before.overtimeDate);
      const result = await client.query<Record<string, unknown>>(
        'UPDATE overtime_entries SET input_done = $1, updated_by = $2, updated_at = NOW() WHERE id = $3 RETURNING *',
        [done, actor, before.id]);
      const item = mapEntryRow(result.rows[0]);
      const revision = await bumpRevisionInTx(client, actor);
      await insertAuditLogInTx(client, {
        action:'UPDATE', entityId:item.id, entityLabel:`${item.employeeId} · ${item.employeeName}`,
        summary:`${done ? 'Done Input' : 'Batalkan Done Input'} · ${item.overtimeDate}`,
        actorName:actor, statusLabel:item.status, qtyDelta:0, before, after:item
      });
      return {item, revision};
    });
    if (outcome.revision !== null) await notifyRevision(pool, outcome.revision);
    res.json({ok:true, item:outcome.item});
  }));

  // 6. Update Entry (preserves original rate snapshot!)
  app.put(
    '/api/overtime/entries/:id',
    wrap(async (req, res) => {
      const { auth, pool, actor } = await requireSuperAdmin(req);
      const parsed = updateEntrySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Data perubahan tidak valid.' });
        return;
      }
      const data = parsed.data;
      const outcome = await withSuperAdminTx(pool, auth.pinRole, async (client) => {
        const exRes = await client.query<Record<string, unknown>>(
          `SELECT * FROM overtime_entries WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
          [req.params.id]
        );
        if (!exRes.rows.length) throw new AppHttpError(404, 'Data lembur tidak ditemukan.');
        const before = mapEntryRow(exRes.rows[0]);
        await assertOvertimePeriodUnlocked(client, before.overtimeDate);

        const nextDate = data.overtimeDate || before.overtimeDate;
        if (nextDate !== before.overtimeDate) await assertOvertimePeriodUnlocked(client, nextDate);
        const nextHours = data.hours !== undefined ? roundHours(data.hours) : before.hours;
        if (!Number.isFinite(nextHours) || nextHours <= 0 || nextHours > 24) {
          throw new AppHttpError(400, 'Jumlah jam lembur harus di antara 0,1 sampai 24 jam.');
        }
        const nextActivity = data.activity !== undefined ? data.activity : before.activity;
        const nextNotes = data.notes !== undefined ? data.notes : before.notes;
        const settings = await readSettingsRow(client);
        const nextRate = settings.hourlyRate;
        const nextHalfRate = settings.halfHourRate;
        // Single unified tiered calculation standard for both historical and new records.
        const nextTotal = calculateOvertimeTotal(nextHours, nextRate, nextHalfRate);

        const upd = await client.query<Record<string, unknown>>(
          `UPDATE overtime_entries
           SET overtime_date = $1::date,
               hours = $2,
               rate_per_hour = $3,
               half_hour_rate_snapshot = $4,
               total_amount = $5,
               activity = $6,
               notes = $7,
               updated_by = $8,
               updated_at = NOW()
           WHERE id = $9
           RETURNING *`,
          [nextDate, nextHours, nextRate, nextHalfRate, nextTotal, nextActivity, nextNotes, actor, before.id]
        );
        const updated = mapEntryRow(upd.rows[0]);
        const newRevision = await bumpRevisionInTx(client, actor);

        await insertAuditLogInTx(client, {
          action: 'UPDATE',
          entityId: updated.id,
          entityLabel: `${updated.employeeId} · ${updated.employeeName}`,
          summary: `Edit lembur Tim ${updated.team} (${updated.overtimeDate}): ${before.hours} -> ${updated.hours} jam`,
          actorName: actor,
          statusLabel: updated.status,
          qtyDelta: roundHours(updated.hours - before.hours),
          before,
          after: updated,
          overrideReason: data.overrideReason || undefined,
        });
        return { updated, newRevision };
      });

      await notifyRevision(pool, outcome.newRevision);
      res.json({ ok: true, revision: outcome.newRevision, item: outcome.updated });
    })
  );

  // 7. Soft Delete Entry
  app.delete(
    '/api/overtime/entries/:id',
    wrap(async (req, res) => {
      const { auth, pool, actor } = await requireSuperAdmin(req);
      const reason = String(req.body?.reason || req.query.reason || '').trim();
      const newRevision = await withSuperAdminTx(pool, auth.pinRole, async (client) => {
        const exRes = await client.query<Record<string, unknown>>(
          `SELECT * FROM overtime_entries WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
          [req.params.id]
        );
        if (!exRes.rows.length) throw new AppHttpError(404, 'Data lembur tidak ditemukan.');
        const before = mapEntryRow(exRes.rows[0]);
        await assertOvertimePeriodUnlocked(client, before.overtimeDate);

        await client.query(
          `UPDATE overtime_entries
           SET deleted_at = NOW(), deleted_by = $2, updated_by = $2, updated_at = NOW()
           WHERE id = $1`,
          [before.id, actor]
        );
        const rev = await bumpRevisionInTx(client, actor);

        await insertAuditLogInTx(client, {
          action: 'SOFT_DELETE',
          entityId: before.id,
          entityLabel: `${before.employeeId} · ${before.employeeName}`,
          summary: `Hapus lembur Tim ${before.team} (${before.overtimeDate}): ${before.hours} jam`,
          actorName: actor,
          statusLabel: 'DELETED',
          qtyDelta: -before.hours,
          before,
          overrideReason: reason || undefined,
        });
        return rev;
      });

      await notifyRevision(pool, newRevision);
      res.json({ ok: true, revision: newRevision });
    })
  );

  // 8. Rekap Karyawan (server-aggregated)
  app.get(
    '/api/overtime/rekap/karyawan',
    wrap(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const { pool } = await requireSuperAdmin(req);
      const settings = await readSettingsRow(pool);
      const fallback = computeDateRangePreset('month', getCurrentWibIsoDate());
      const from = isValidIsoDate(String(req.query.from || '')) ? String(req.query.from) : fallback.from;
      const to = isValidIsoDate(String(req.query.to || '')) ? String(req.query.to) : fallback.to;
      const team = parseOptionalTeam(req.query.team);
      const q = String(req.query.q || '').trim().toLowerCase();

      const conds: string[] = [
        'deleted_at IS NULL',
        'overtime_date >= $1::date',
        'overtime_date <= $2::date',
      ];
      const vals: unknown[] = [from, to];
      if (team) {
        vals.push(team);
        conds.push(`team_snapshot = $${vals.length}`);
      }
      if (q) {
        vals.push(`%${q}%`);
        conds.push(
          `(LOWER(employee_name_snapshot) LIKE $${vals.length} OR LOWER(employee_id_snapshot) LIKE $${vals.length})`
        );
      }

      const aggRes = await pool.query<Record<string, unknown>>(
        `SELECT employee_pk,
                MAX(employee_id_snapshot) AS emp_id,
                MAX(employee_name_snapshot) AS emp_name,
                MAX(position_snapshot) AS position,
                MAX(site_snapshot) AS site,
                team_snapshot AS team,
                COUNT(DISTINCT overtime_date)::int AS total_days,
                COUNT(*)::int AS total_tx,
                COALESCE(SUM(hours), 0)::numeric AS total_hours,
                COALESCE(SUM(total_amount), 0)::numeric AS total_amount
         FROM overtime_entries
         WHERE ${conds.join(' AND ')}
         GROUP BY employee_pk, team_snapshot
         ORDER BY total_hours DESC, total_amount DESC`,
        vals
      );

      const items: OvertimeEmployeeRecapDTO[] = aggRes.rows.map((r) => ({
        employeePk: String(r.employee_pk),
        employeeId: String(r.emp_id || ''),
        employeeName: String(r.emp_name || ''),
        position: String(r.position || ''),
        site: String(r.site || ''),
        team: normalizeOvertimeTeam(r.team) || 'A',
        totalDays: Number(r.total_days || 0),
        totalTransactions: Number(r.total_tx || 0),
        totalHours: roundHours(r.total_hours),
        totalAmount: roundMoney(Number(r.total_amount || 0)),
      }));

      const grandTotalHours = roundHours(items.reduce((s, r) => s + r.totalHours, 0));
      const grandTotalAmount = roundMoney(items.reduce((s, r) => s + r.totalAmount, 0));

      res.json({
        revision: settings.revision,
        from,
        to,
        grandTotalHours,
        grandTotalAmount,
        items,
      });
    })
  );

  // 9. Rekap Tim A/B/C (server-aggregated)
  app.get(
    '/api/overtime/rekap/tim',
    wrap(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const { pool } = await requireSuperAdmin(req);
      const settings = await readSettingsRow(pool);
      const fallback = computeDateRangePreset('month', getCurrentWibIsoDate());
      const from = isValidIsoDate(String(req.query.from || '')) ? String(req.query.from) : fallback.from;
      const to = isValidIsoDate(String(req.query.to || '')) ? String(req.query.to) : fallback.to;

      const teamRes = await pool.query<Record<string, unknown>>(
        `SELECT team_snapshot AS team,
                COUNT(DISTINCT employee_pk)::int AS emp_count,
                COUNT(*)::int AS tx_count,
                COUNT(DISTINCT overtime_date)::int AS active_days,
                COALESCE(SUM(hours), 0)::numeric AS total_hours,
                COALESCE(SUM(total_amount), 0)::numeric AS total_amount
         FROM overtime_entries
         WHERE deleted_at IS NULL AND overtime_date >= $1::date AND overtime_date <= $2::date
         GROUP BY team_snapshot`,
        [from, to]
      );

      const mapByTeam = new Map<OvertimeTeam, Record<string, unknown>>();
      let grandTotalAmount = 0;
      let grandTotalHours = 0;
      for (const r of teamRes.rows) {
        const t = normalizeOvertimeTeam(r.team);
        if (!t) continue;
        mapByTeam.set(t, r);
        grandTotalAmount += Number(r.total_amount || 0);
        grandTotalHours += Number(r.total_hours || 0);
      }

      const items: OvertimeTeamRecapDTO[] = OVERTIME_TEAMS.map((t) => {
        const r = mapByTeam.get(t);
        const empCount = Number(r?.emp_count || 0);
        const totalHours = roundHours(r?.total_hours || 0);
        const totalAmount = roundMoney(Number(r?.total_amount || 0));
        return {
          team: t,
          employeesCount: empCount,
          transactionsCount: Number(r?.tx_count || 0),
          activeDaysCount: Number(r?.active_days || 0),
          totalHours,
          totalAmount,
          avgHoursPerEmployee: empCount > 0 ? roundHours(totalHours / empCount) : 0,
          costSharePct: grandTotalAmount > 0 ? Math.round((totalAmount / grandTotalAmount) * 1000) / 10 : 0,
        };
      });

      res.json({
        revision: settings.revision,
        from,
        to,
        grandTotalHours: roundHours(grandTotalHours),
        grandTotalAmount: roundMoney(grandTotalAmount),
        items,
      });
    })
  );

  // 10. Laporan Bulanan (matrix pivot + detail export)
  app.get(
    '/api/overtime/report/monthly',
    wrap(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const { pool } = await requireSuperAdmin(req);
      const settings = await readSettingsRow(pool);
      const monthRaw = String(req.query.month || '').trim();
      const month = isValidYearMonth(monthRaw) ? monthRaw : getCurrentWibYearMonth();
      const team = parseOptionalTeam(req.query.team);
      const site = String(req.query.site || '').trim();
      const lastDay = getDaysInMonth(month);
      const from = `${month}-01`;
      const to = `${month}-${String(lastDay).padStart(2, '0')}`;

      const conds: string[] = [
        'deleted_at IS NULL',
        'overtime_date >= $1::date',
        'overtime_date <= $2::date',
      ];
      const vals: unknown[] = [from, to];
      if (team) {
        vals.push(team);
        conds.push(`team_snapshot = $${vals.length}`);
      }
      if (site && site !== 'ALL') {
        vals.push(site);
        conds.push(`site_snapshot = $${vals.length}`);
      }

      const [entriesRes, sitesRes] = await Promise.all([
        pool.query<Record<string, unknown>>(
          `SELECT id, employee_pk, employee_id_snapshot, employee_name_snapshot, position_snapshot,
                  site_snapshot, team_snapshot, overtime_date, hours, rate_per_hour, half_hour_rate_snapshot, total_amount,
                  activity, notes, status
           FROM overtime_entries
           WHERE ${conds.join(' AND ')}
           ORDER BY team_snapshot ASC, employee_name_snapshot ASC, overtime_date ASC`,
          vals
        ),
        pool.query<{ site: string }>(
          `SELECT DISTINCT site_snapshot AS site FROM overtime_entries
           WHERE deleted_at IS NULL AND site_snapshot <> ''
           ORDER BY site_snapshot ASC`
        ),
      ]);

      const entries = entriesRes.rows.map(mapEntryRow);
      const pivot = buildMonthlyPivot(entries, month);
      res.json({
        revision: settings.revision,
        month,
        sites: sitesRes.rows.map((r) => String(r.site)),
        pivot,
        entries,
      });
    })
  );

  // 11. Master Employees CRUD (Super Admin only)
  app.get(
    '/api/overtime/employees',
    wrap(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const { pool } = await requireSuperAdmin(req);
      const settings = await readSettingsRow(pool);
      const team = parseOptionalTeam(req.query.team);
      const status = String(req.query.status || 'active').toLowerCase();
      const q = String(req.query.q || '').trim().toLowerCase();

      const conds: string[] = [];
      const vals: unknown[] = [];
      if (team) {
        vals.push(team);
        conds.push(`team = $${vals.length}`);
      }
      if (status === 'active' || status === 'inactive') {
        vals.push(status);
        conds.push(`status = $${vals.length}`);
      }
      if (q) {
        vals.push(`%${q}%`);
        conds.push(
          `(LOWER(full_name) LIKE $${vals.length} OR LOWER(employee_id) LIKE $${vals.length} OR LOWER(site) LIKE $${vals.length})`
        );
      }

      const whereSql = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
      const listRes = await pool.query<Record<string, unknown>>(
        `SELECT * FROM employees ${whereSql} ORDER BY team ASC, full_name ASC`,
        vals
      );
      res.json({
        revision: settings.revision,
        items: listRes.rows.map(mapEmployeeRow),
      });
    })
  );

  app.post(
    '/api/overtime/employees',
    wrap(async (req, res) => {
      const { auth, pool, actor } = await requireSuperAdmin(req);
      const parsed = employeeSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Data karyawan tidak valid.' });
        return;
      }
      const d = parsed.data;
      const rawCode = normalizeEmployeeCode(d.employeeId);
      const isPlaceholder = isPlaceholderEmployeeId(rawCode);
      if (isPlaceholder && !d.autoGenerateId) {
        res.status(400).json({
          error: "Employee ID tidak boleh kosong atau hanya tanda '-'. Masukkan ID valid atau kosongkan dengan opsi ID otomatis.",
          code: 'INVALID_EMPLOYEE_ID',
        });
        return;
      }

      const outcome = await withSuperAdminTx(pool, auth.pinRole, async (client) => {
        const empCode = isPlaceholder ? await generateNextTempEmployeeId(client) : rawCode;
        const pk = `emp_${crypto.createHash('sha1').update(empCode).digest('hex').slice(0, 14)}`;
        const existing = await client.query<{ full_name: string; team: string; status: string }>(
          `SELECT full_name, team, status FROM employees WHERE employee_id = $1 LIMIT 1`,
          [empCode]
        );
        if (existing.rows.length) {
          const ex = existing.rows[0];
          throw new AppHttpError(
            409,
            `Employee ID ${empCode} sudah terdaftar atas nama ${ex.full_name} (Tim ${ex.team}, status ${ex.status}).`
          );
        }
        const ins = await client.query<Record<string, unknown>>(
          `INSERT INTO employees (id, employee_id, full_name, position, site, team, user_id, status, created_by, updated_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)
           ON CONFLICT (employee_id) DO NOTHING
           RETURNING *`,
          [pk, empCode, d.fullName, d.position, d.site, d.team, d.userId || null, d.status, actor]
        );
        if (!ins.rows.length) throw new AppHttpError(409, `Employee ID ${empCode} sudah terdaftar.`);
        const item = mapEmployeeRow(ins.rows[0]);
        const newRevision = await bumpRevisionInTx(client, actor);
        await insertAuditLogInTx(client, {
          action: 'EMPLOYEE_CREATE',
          entityId: item.id,
          entityLabel: `${item.employeeId} · ${item.fullName}`,
          summary: `Tambah karyawan ${item.fullName} (${item.employeeId}) ke Tim ${item.team}`,
          actorName: actor,
          after: item,
        });
        return { item, newRevision };
      });
      await notifyRevision(pool, outcome.newRevision);
      res.status(201).json({ ok: true, revision: outcome.newRevision, item: outcome.item });
    })
  );

  app.put(
    '/api/overtime/employees/:id',
    wrap(async (req, res) => {
      const { auth, pool, actor } = await requireSuperAdmin(req);
      const parsed = employeeSchema.partial().safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Data karyawan tidak valid.' });
        return;
      }
      const d = parsed.data;
      const outcome = await withSuperAdminTx(pool, auth.pinRole, async (client) => {
        const exRes = await client.query<Record<string, unknown>>(
          `SELECT * FROM employees WHERE id = $1 FOR UPDATE`,
          [req.params.id]
        );
        if (!exRes.rows.length) throw new AppHttpError(404, 'Karyawan tidak ditemukan.');
        const before = mapEmployeeRow(exRes.rows[0]);
        const nextEmpId = d.employeeId !== undefined ? normalizeEmployeeCode(d.employeeId) : before.employeeId;
        if (isPlaceholderEmployeeId(nextEmpId)) {
          throw new AppHttpError(400, "Employee ID tidak boleh kosong atau hanya tanda '-'.", 'INVALID_EMPLOYEE_ID');
        }
        const nextTeam = d.team || before.team;
        const upd = await client.query<Record<string, unknown>>(
          `UPDATE employees
           SET employee_id = $1, full_name = $2, position = $3, site = $4, team = $5, status = $6,
               updated_by = $7, updated_at = NOW()
           WHERE id = $8 RETURNING *`,
          [
            nextEmpId,
            d.fullName ?? before.fullName,
            d.position ?? before.position,
            d.site ?? before.site,
            nextTeam,
            d.status ?? before.status,
            actor,
            before.id,
          ]
        );
        const item = mapEmployeeRow(upd.rows[0]);
        const newRevision = await bumpRevisionInTx(client, actor);
        const transferred = before.team !== item.team;
        await insertAuditLogInTx(client, {
          action: transferred ? 'EMPLOYEE_TRANSFER_TEAM' : 'EMPLOYEE_UPDATE',
          entityId: item.id,
          entityLabel: `${item.employeeId} · ${item.fullName}`,
          summary: transferred
            ? `Pindah tim ${item.fullName}: Tim ${before.team} -> Tim ${item.team} (histori lembur aman)`
            : `Perbarui karyawan ${item.fullName} (${item.employeeId})`,
          actorName: actor,
          before,
          after: item,
        });
        return { item, newRevision };
      });
      await notifyRevision(pool, outcome.newRevision);
      res.json({ ok: true, revision: outcome.newRevision, item: outcome.item });
    })
  );

  app.delete(
    '/api/overtime/employees/:id',
    wrap(async (req, res) => {
      const { auth, pool, actor } = await requireSuperAdmin(req);
      const newRevision = await withSuperAdminTx(pool, auth.pinRole, async (client) => {
        const exRes = await client.query<Record<string, unknown>>(
          `SELECT * FROM employees WHERE id = $1 FOR UPDATE`,
          [req.params.id]
        );
        if (!exRes.rows.length) throw new AppHttpError(404, 'Karyawan tidak ditemukan.');
        const before = mapEmployeeRow(exRes.rows[0]);
        await client.query(
          `UPDATE employees SET status = 'inactive', updated_by = $2, updated_at = NOW() WHERE id = $1`,
          [before.id, actor]
        );
        const rev = await bumpRevisionInTx(client, actor);
        await insertAuditLogInTx(client, {
          action: 'EMPLOYEE_DEACTIVATE',
          entityId: before.id,
          entityLabel: `${before.employeeId} · ${before.fullName}`,
          summary: `Nonaktifkan karyawan ${before.fullName} (${before.employeeId})`,
          actorName: actor,
          before,
        });
        return rev;
      });
      await notifyRevision(pool, newRevision);
      res.json({ ok: true, revision: newRevision });
    })
  );

  app.post(
    '/api/overtime/employees/import',
    wrap(async (req, res) => {
      const { auth, pool, actor } = await requireSuperAdmin(req);
      const parsed = importEmployeesSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Format import karyawan tidak valid.' });
        return;
      }
      const outcome = await withSuperAdminTx(pool, auth.pinRole, async (client) => {
        let inserted = 0;
        let updated = 0;
        let skipped = 0;
        for (const raw of parsed.data.rows) {
          const rawEmpCode = normalizeEmployeeCode(raw.employeeId);
          const team = normalizeOvertimeTeam(raw.team);
          if (!raw.fullName.trim() || !team) {
            skipped += 1;
            continue;
          }
          const empCode = isPlaceholderEmployeeId(rawEmpCode)
            ? await generateNextTempEmployeeId(client)
            : rawEmpCode;
          const pk = `emp_${crypto.createHash('sha1').update(empCode).digest('hex').slice(0, 14)}`;
          const r = await client.query<{ is_insert: boolean }>(
            `INSERT INTO employees (id, employee_id, full_name, position, site, team, status, created_by, updated_by)
             VALUES ($1, $2, $3, $4, $5, $6, 'active', $7, $7)
             ON CONFLICT (employee_id) DO UPDATE
               SET full_name = EXCLUDED.full_name,
                   position = EXCLUDED.position,
                   site = EXCLUDED.site,
                   team = EXCLUDED.team,
                   status = 'active',
                   updated_by = EXCLUDED.updated_by,
                   updated_at = NOW()
             RETURNING (xmax = 0) AS is_insert`,
            [pk, empCode, raw.fullName.trim(), raw.position.trim(), raw.site.trim(), team, actor]
          );
          if (r.rows[0]?.is_insert) inserted += 1;
          else updated += 1;
        }
        const newRevision = await bumpRevisionInTx(client, actor);
        await insertAuditLogInTx(client, {
          action: 'EMPLOYEE_BULK_IMPORT',
          entityId: 'employees_import',
          entityLabel: 'Master Employee',
          summary: `Import karyawan: ${inserted} baru, ${updated} diperbarui, ${skipped} dilewati`,
          actorName: actor,
          after: { inserted, updated, skipped },
        });
        return { inserted, updated, skipped, newRevision };
      });
      await notifyRevision(pool, outcome.newRevision);
      res.json({
        ok: true,
        revision: outcome.newRevision,
        inserted: outcome.inserted,
        updated: outcome.updated,
        skipped: outcome.skipped,
      });
    })
  );

  // 12. Pengaturan Tarif (Super Admin only)
  app.get(
    '/api/overtime/settings',
    wrap(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const { pool } = await requireSuperAdmin(req);
      const settings = await readSettingsRow(pool);
      res.json({ settings });
    })
  );

  app.put(
    '/api/overtime/settings',
    wrap(async (req, res) => {
      const { auth, pool, actor } = await requireSuperAdmin(req);
      const parsed = settingsSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Tarif lembur tidak valid.' });
        return;
      }
      const nextRate = roundMoney(parsed.data.hourlyRate);
      const updatedSettings = await withSuperAdminTx(pool, auth.pinRole, async (client) => {
        const before = await readSettingsRow(client);
        const nextHalfRate =
          parsed.data.halfHourRate !== undefined
            ? roundMoney(parsed.data.halfHourRate)
            : before.halfHourRate;
        await client.query(
          `UPDATE overtime_settings
           SET hourly_rate = $1,
               half_hour_rate = $2,
               admin_access_enabled = FALSE,
               admin_allowed_teams = '[]'::jsonb,
               revision = revision + 1,
               updated_by = $3,
               updated_at = NOW()
           WHERE id = 1`,
          [nextRate, nextHalfRate, actor]
        );
        const after = await readSettingsRow(client);
        await insertAuditLogInTx(client, {
          action: 'RATE_CHANGE',
          entityId: 'overtime_settings',
          entityLabel: 'Tarif Lembur',
          summary: `Ubah tarif lembur: ${before.hourlyRate}/jam & ${before.halfHourRate}/30mnt -> ${nextRate}/jam & ${nextHalfRate}/30mnt (transaksi lama tidak berubah)`,
          actorName: actor,
          before,
          after,
        });
        return after;
      });
      await notifyRevision(pool, updatedSettings.revision);
      res.json({ ok: true, settings: updatedSettings });
    })
  );

  // 12B. Super Admin manual recalculation & backup endpoint for all stored overtime entries
  app.post(
    '/api/overtime/recalculate-all',
    wrap(async (req, res) => {
      const { auth, pool, actor } = await requireSuperAdmin(req);
      const reason = String(req.body?.reason || 'Sinkronisasi tarif bertingkat terbaru oleh Super Admin.').trim().slice(0, 500);
      const result = await withSuperAdminTx(pool, auth.pinRole, async (client) => {
        const settings = await readSettingsRow(client);
        return recalculateAllOvertimeEntriesInTx(client, {
          rate: settings.hourlyRate,
          halfRate: settings.halfHourRate,
          actor,
          reason,
          isAutoMigration: false,
        });
      });
      await notifyRevision(pool, result.revision);
      res.json({
        ok: true,
        ...result,
        backupTable: 'overtime_entries_backup_tiered_v1',
      });
    })
  );

  // 13. Paginated Audit Log strictly for Lemburan Inventory (fetched lazily on Settings page)
  app.get(
    '/api/overtime/audit',
    wrap(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const { pool } = await requireSuperAdmin(req);
      const page = Math.max(1, Number(req.query.page || 1) || 1);
      const limit = Math.max(10, Math.min(50, Number(req.query.limit || 15) || 15));
      const offset = (page - 1) * limit;
      const action = String(req.query.action || '').trim().toUpperCase();
      const conds: string[] = ['module = $1'];
      const vals: unknown[] = [OVERTIME_MODULE];
      if (action && action !== 'ALL') {
        vals.push(action);
        conds.push(`action = $${vals.length}`);
      }
      const whereSql = conds.join(' AND ');
      const [countRes, rowsRes] = await Promise.all([
        pool.query<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM audit_logs WHERE ${whereSql}`, vals),
        pool.query<Record<string, unknown>>(
          `SELECT id, action, entity_label, summary, actor_name, qty_delta, status_label,
                  before_json, after_json, override_reason, timestamp_wib, created_at
           FROM audit_logs
           WHERE ${whereSql}
           ORDER BY created_at DESC
           LIMIT $${vals.length + 1} OFFSET $${vals.length + 2}`,
          [...vals, limit, offset]
        ),
      ]);
      const totalItems = Number(countRes.rows[0]?.cnt || 0);
      const totalPages = Math.max(1, Math.ceil(totalItems / limit));
      res.json({
        page: Math.min(page, totalPages),
        limit,
        totalItems,
        totalPages,
        items: rowsRes.rows.map((r) => ({
          id: String(r.id),
          action: String(r.action),
          entityLabel: String(r.entity_label || ''),
          summary: String(r.summary || ''),
          actorName: String(r.actor_name || ''),
          qtyDelta: r.qty_delta !== null && r.qty_delta !== undefined ? Number(r.qty_delta) : null,
          statusLabel: String(r.status_label || ''),
          before: r.before_json,
          after: r.after_json,
          overrideReason: r.override_reason ? String(r.override_reason) : '',
          timestampWib: String(r.timestamp_wib || ''),
        })),
      });
    })
  );
}

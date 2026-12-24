import crypto from 'node:crypto';
import type { Express, NextFunction, Request, RequestHandler, Response } from 'express';
import { Client, type Pool, type PoolClient } from 'pg';
import { z } from 'zod';
import {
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
  normalizeOvertimeTeam,
  roundHours,
  roundMoney,
  sanitizeTeamsList,
  type EmployeeDTO,
  type OvertimeAccessDTO,
  type OvertimeDashboardDTO,
  type OvertimeEntryDTO,
  type OvertimeStatus,
  type OvertimeTeam,
} from '../src/app/core/overtime.ts';
import { ensureRelationalSchema } from './_dbSchema.js';
import { directDatabaseUrl, getPool, hasPostgresConfig, redactPgErrorMessage } from './_postgres.js';
import { AppHttpError, formatServerWibDateTime } from './_storageCore.js';
import { hashPasswordBcrypt, verifyPasswordAny } from './_userService.js';

export interface OvertimeAuthContext {
  authenticated: boolean;
  appSub: string;
  pinRole: 'stockkeeper' | 'admin' | 'super_admin';
}

export interface MountOvertimeOptions {
  authorize: (req: Request) => Promise<OvertimeAuthContext>;
  getSessionSecret: () => Promise<Buffer>;
  getClientKey: (req: Request) => string;
  isRateLimited: (key: string) => boolean;
  recordFailure: (key: string) => void;
  clearFailures: (key: string) => void;
}

interface OvertimeGrantTokenPayload {
  sub: string;
  grantId: string;
  tv: number;
  label: string;
  iat: number;
  exp: number;
}

interface ResolvedOvertimeAccess extends OvertimeAccessDTO {
  actorLabel: string;
  grantId: string | null;
}

const OVERTIME_MODULE = 'Lemburan Inventory';
const OVERTIME_PG_CHANNEL = 'scarlett_overtime_revision';
const OVERTIME_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

declare global {
  var _sgpOvertimeSchemaPromise: Promise<void> | undefined;
}

const OVERTIME_DDL = `
CREATE TABLE IF NOT EXISTS employees (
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
);

CREATE INDEX IF NOT EXISTS idx_employees_team_status ON employees(team, status);
CREATE INDEX IF NOT EXISTS idx_employees_site ON employees(site);
CREATE INDEX IF NOT EXISTS idx_employees_full_name ON employees(full_name);

CREATE TABLE IF NOT EXISTS overtime_settings (
  id SMALLINT PRIMARY KEY CHECK (id = 1),
  hourly_rate NUMERIC(12,2) NOT NULL DEFAULT 15000 CHECK (hourly_rate > 0),
  admin_access_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  admin_allowed_teams JSONB NOT NULL DEFAULT '[]'::jsonb,
  revision BIGINT NOT NULL DEFAULT 1,
  updated_by VARCHAR(120) NOT NULL DEFAULT 'system',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS overtime_access_grants (
  id VARCHAR(64) PRIMARY KEY,
  label VARCHAR(120) NOT NULL,
  pin_hash TEXT NOT NULL,
  allowed_teams JSONB NOT NULL DEFAULT '[]'::jsonb,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  token_version INTEGER NOT NULL DEFAULT 1,
  created_by VARCHAR(120) NOT NULL DEFAULT 'system',
  updated_by VARCHAR(120) NOT NULL DEFAULT 'system',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS overtime_entries (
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
  status VARCHAR(20) NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'SUBMITTED', 'APPROVED', 'REJECTED', 'LOCKED')),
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
);

CREATE INDEX IF NOT EXISTS idx_ot_entries_date_team ON overtime_entries(overtime_date DESC, team_snapshot) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_ot_entries_emp_date ON overtime_entries(employee_pk, overtime_date DESC) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_ot_entries_status_date ON overtime_entries(status, overtime_date DESC) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_ot_entries_site_date ON overtime_entries(site_snapshot, overtime_date DESC) WHERE deleted_at IS NULL;
`;

async function runOvertimeSchemaInit(pool: Pool): Promise<void> {
  await ensureRelationalSchema();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(OVERTIME_DDL);
    await client.query(
      `INSERT INTO overtime_settings (id, hourly_rate, admin_access_enabled, admin_allowed_teams, revision, updated_by)
       VALUES (1, $1, FALSE, '[]'::jsonb, 1, 'system')
       ON CONFLICT (id) DO NOTHING`,
      [DEFAULT_OVERTIME_RATE]
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function ensureOvertimePool(): Promise<Pool> {
  if (!hasPostgresConfig()) {
    throw new AppHttpError(503, 'Modul Lemburan Inventory memerlukan koneksi Neon PostgreSQL.');
  }
  const pool = getPool();
  if (!pool) {
    throw new AppHttpError(503, 'Koneksi database PostgreSQL belum tersedia.');
  }
  if (!globalThis._sgpOvertimeSchemaPromise) {
    globalThis._sgpOvertimeSchemaPromise = runOvertimeSchemaInit(pool).catch((err) => {
      globalThis._sgpOvertimeSchemaPromise = undefined;
      console.error('Overtime schema init error:', redactPgErrorMessage(err));
      throw err;
    });
  }
  await globalThis._sgpOvertimeSchemaPromise;
  return pool;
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
  return crypto.createHmac('sha256', secret).update(`overtime-revision/${day}`).digest('hex');
}

// === Token helpers (PIN-based, NOT bound to email list) ===
function issueOvertimeGrantToken(
  payload: Omit<OvertimeGrantTokenPayload, 'iat' | 'exp'>,
  secret: Buffer
): { token: string; expiresAt: number } {
  const now = Date.now();
  const full: OvertimeGrantTokenPayload = {
    ...payload,
    iat: now,
    exp: now + OVERTIME_TOKEN_TTL_MS,
  };
  const body = Buffer.from(JSON.stringify(full), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(`ot:${body}`).digest('base64url');
  return { token: `${body}.${sig}`, expiresAt: full.exp };
}

function verifyOvertimeGrantToken(
  rawToken: string | null | undefined,
  secret: Buffer,
  expectedSub: string
): OvertimeGrantTokenPayload | null {
  if (!rawToken || typeof rawToken !== 'string') return null;
  const parts = rawToken.trim().split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  if (!body || !sig) return null;
  const expectedSig = crypto.createHmac('sha256', secret).update(`ot:${body}`).digest('base64url');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as OvertimeGrantTokenPayload;
    if (
      !parsed ||
      typeof parsed.grantId !== 'string' ||
      !parsed.grantId ||
      typeof parsed.tv !== 'number' ||
      typeof parsed.exp !== 'number' ||
      Date.now() > parsed.exp
    ) {
      return null;
    }
    if (parsed.sub && expectedSub && parsed.sub !== expectedSub) return null;
    return parsed;
  } catch {
    return null;
  }
}

function extractOvertimeToken(req: Request): string | null {
  const hdr = req.headers['x-overtime-token'];
  return typeof hdr === 'string' && hdr.trim() ? hdr.trim() : null;
}

// === DB helpers & row mappers ===
async function readSettingsRow(client: Pool | PoolClient): Promise<{
  hourlyRate: number;
  adminAccessEnabled: boolean;
  adminAllowedTeams: OvertimeTeam[];
  revision: number;
  updatedBy: string;
  updatedAt: string;
}> {
  const res = await client.query<Record<string, unknown>>(
    `SELECT hourly_rate, admin_access_enabled, admin_allowed_teams, revision, updated_by, updated_at
     FROM overtime_settings WHERE id = 1 LIMIT 1`
  );
  if (!res.rows.length) {
    return {
      hourlyRate: DEFAULT_OVERTIME_RATE,
      adminAccessEnabled: false,
      adminAllowedTeams: [],
      revision: 1,
      updatedBy: 'system',
      updatedAt: new Date().toISOString(),
    };
  }
  const r = res.rows[0];
  return {
    hourlyRate: Number(r.hourly_rate || DEFAULT_OVERTIME_RATE),
    adminAccessEnabled: Boolean(r.admin_access_enabled),
    adminAllowedTeams: sanitizeTeamsList(r.admin_allowed_teams),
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
    actorRole: string;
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
      params.actorRole,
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
    totalAmount: roundMoney(Number(r.total_amount || 0)),
    activity: String(r.activity || ''),
    notes: String(r.notes || ''),
    status: (String(r.status || 'DRAFT').toUpperCase() as OvertimeStatus) || 'DRAFT',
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

function parseTeamFilter(raw: unknown, allowedTeams: OvertimeTeam[]): OvertimeTeam[] {
  const s = String(raw ?? '').trim().toUpperCase();
  if (!s || s === 'ALL') return allowedTeams;
  const t = normalizeOvertimeTeam(s);
  if (!t) return allowedTeams;
  if (!allowedTeams.includes(t)) {
    throw new AppHttpError(403, `Anda tidak memiliki izin akses untuk Tim ${t}.`);
  }
  return [t];
}

// === Access resolver ===
async function resolveOvertimeAccess(
  req: Request,
  pool: Pool,
  auth: OvertimeAuthContext,
  secret: Buffer
): Promise<ResolvedOvertimeAccess> {
  const settings = await readSettingsRow(pool);
  const channel = overtimeRevisionChannel(secret, Math.floor(Date.now() / 86400000));
  const liveEnabled = Boolean(directDatabaseUrl() && process.env.WAREHOUSE_LIVE !== 'off');

  if (auth.pinRole === 'super_admin') {
    return {
      allowed: true,
      mode: 'super_admin',
      label: 'Super Admin',
      actorLabel: 'Super Admin',
      grantId: null,
      role: 'super_admin',
      allowedTeams: [...OVERTIME_TEAMS],
      hourlyRate: settings.hourlyRate,
      canManageSettings: true,
      canManageEmployees: true,
      canApprove: true,
      canLock: true,
      canDeleteLocked: true,
      revision: settings.revision,
      liveChannel: channel,
      liveEnabled,
    };
  }

  // Check dedicated PIN grant token first
  const otToken = verifyOvertimeGrantToken(extractOvertimeToken(req), secret, auth.appSub);
  if (otToken) {
    const gRes = await pool.query<Record<string, unknown>>(
      `SELECT id, label, allowed_teams, is_active, token_version
       FROM overtime_access_grants
       WHERE id = $1 LIMIT 1`,
      [otToken.grantId]
    );
    if (gRes.rows.length) {
      const g = gRes.rows[0];
      const allowedTeams = sanitizeTeamsList(g.allowed_teams);
      if (Boolean(g.is_active) && Number(g.token_version) === otToken.tv && allowedTeams.length > 0) {
        const label = String(g.label || 'Admin Lemburan');
        return {
          allowed: true,
          mode: 'grant',
          label,
          actorLabel: `${label} (PIN)`,
          grantId: String(g.id),
          role: 'admin',
          allowedTeams,
          hourlyRate: settings.hourlyRate,
          canManageSettings: false,
          canManageEmployees: false,
          canApprove: false,
          canLock: false,
          canDeleteLocked: false,
          revision: settings.revision,
          liveChannel: channel,
          liveEnabled,
        };
      }
    }
  }

  // Standard Admin PIN checked against Super Admin toggle & allowed teams
  if (auth.pinRole === 'admin' && settings.adminAccessEnabled && settings.adminAllowedTeams.length > 0) {
    return {
      allowed: true,
      mode: 'admin_pin',
      label: 'Admin',
      actorLabel: 'Admin (PIN)',
      grantId: null,
      role: 'admin',
      allowedTeams: settings.adminAllowedTeams,
      hourlyRate: settings.hourlyRate,
      canManageSettings: false,
      canManageEmployees: false,
      canApprove: false,
      canLock: false,
      canDeleteLocked: false,
      revision: settings.revision,
      liveChannel: channel,
      liveEnabled,
    };
  }

  return {
    allowed: false,
    mode: 'none',
    label: '',
    actorLabel: '',
    grantId: null,
    role: auth.pinRole,
    allowedTeams: [],
    hourlyRate: settings.hourlyRate,
    canManageSettings: false,
    canManageEmployees: false,
    canApprove: false,
    canLock: false,
    canDeleteLocked: false,
    revision: settings.revision,
    liveChannel: null,
    liveEnabled: false,
  };
}

// === Validation Schemas ===
const teamSchema = z.enum(['A', 'B', 'C']);

const employeeSchema = z.object({
  employeeId: z.string().trim().min(1, 'Employee ID wajib diisi.').max(64),
  fullName: z.string().trim().min(1, 'Nama karyawan wajib diisi.').max(160),
  position: z.string().trim().max(120).optional().default(''),
  site: z.string().trim().max(120).optional().default(''),
  team: teamSchema,
  userId: z.string().trim().max(64).nullable().optional(),
  status: z.enum(['active', 'inactive']).optional().default('active'),
});

const batchEntriesSchema = z.object({
  overtimeDate: z.string().trim().refine(isValidIsoDate, 'Tanggal lembur tidak valid (YYYY-MM-DD).'),
  team: teamSchema,
  activity: z.string().trim().min(2, 'Deskripsi aktivitas lembur wajib diisi.').max(500),
  notes: z.string().trim().max(1000).optional().default(''),
  submitImmediately: z.boolean().optional().default(false),
  idempotencyKey: z.string().trim().max(100).optional(),
  items: z
    .array(
      z.object({
        employeePk: z.string().trim().min(1, 'Karyawan wajib dipilih.').max(64),
        hours: z.union([z.number(), z.string()]),
        activity: z.string().trim().max(500).optional(),
        notes: z.string().trim().max(1000).optional(),
        idempotencyKey: z.string().trim().max(120).optional(),
      })
    )
    .min(1, 'Pilih minimal 1 karyawan.')
    .max(100, 'Maksimal 100 karyawan per sesi input.'),
});

const updateEntrySchema = z.object({
  overtimeDate: z.string().trim().refine(isValidIsoDate, 'Tanggal tidak valid.').optional(),
  hours: z.union([z.number(), z.string()]).optional(),
  activity: z.string().trim().min(2).max(500).optional(),
  notes: z.string().trim().max(1000).optional(),
  ratePerHour: z.number().positive().max(10_000_000).optional(),
  overrideReason: z.string().trim().max(500).optional(),
  submitImmediately: z.boolean().optional(),
});

const statusActionSchema = z.object({
  action: z.enum(['SUBMIT', 'APPROVE', 'REJECT', 'LOCK', 'UNLOCK', 'REOPEN']),
  reason: z.string().trim().max(500).optional().default(''),
});

const settingsSchema = z.object({
  hourlyRate: z.number().positive('Tarif lembur harus lebih dari Rp0.').max(10_000_000).optional(),
  adminAccessEnabled: z.boolean().optional(),
  adminAllowedTeams: z.array(teamSchema).optional(),
});

const upsertGrantSchema = z.object({
  id: z.string().trim().max(64).optional(),
  label: z.string().trim().min(2, 'Label admin wajib diisi.').max(120),
  pin: z.string().trim().min(4, 'PIN minimal 4 karakter.').max(32).optional(),
  allowedTeams: z.array(teamSchema).min(1, 'Pilih minimal 1 tim.'),
  isActive: z.boolean().optional().default(true),
});

const verifyGrantPinSchema = z.object({
  pin: z.string().trim().min(1, 'PIN wajib diisi.').max(64),
});

const importEmployeesSchema = z.object({
  rows: z
    .array(
      z.object({
        employeeId: z.string().trim().min(1).max(64),
        fullName: z.string().trim().min(1).max(160),
        position: z.string().trim().max(120).optional().default(''),
        site: z.string().trim().max(120).optional().default(''),
        team: z.string().trim().min(1).max(16),
      })
    )
    .min(1)
    .max(1000),
});

// === Route mount ===
function wrap(fn: (req: Request, res: Response, next: NextFunction) => Promise<void>): RequestHandler {
  return (req, res, next) => {
    void fn(req, res, next).catch(next);
  };
}

export function mountOvertimeModule(app: Express, deps: MountOvertimeOptions): void {
  async function requireAuth(req: Request): Promise<{ auth: OvertimeAuthContext; secret: Buffer; pool: Pool }> {
    const [auth, secret, pool] = await Promise.all([
      deps.authorize(req),
      deps.getSessionSecret(),
      ensureOvertimePool(),
    ]);
    if (!auth.authenticated) {
      throw new AppHttpError(401, 'Silakan masuk terlebih dahulu.');
    }
    return { auth, secret, pool };
  }

  async function requireOvertimeAccess(
    req: Request,
    opts?: { superAdminOnly?: boolean }
  ): Promise<{ access: ResolvedOvertimeAccess; pool: Pool; secret: Buffer }> {
    const { auth, secret, pool } = await requireAuth(req);
    const access = await resolveOvertimeAccess(req, pool, auth, secret);
    if (!access.allowed) {
      throw new AppHttpError(403, 'Anda tidak memiliki izin mengakses menu Lemburan Inventory.');
    }
    if (opts?.superAdminOnly && access.mode !== 'super_admin') {
      throw new AppHttpError(403, 'Hanya Super Admin yang dapat melakukan tindakan ini.');
    }
    return { access, pool, secret };
  }

  // 1. Lightweight access check (called when Admin/Super Admin opens app or checks route)
  app.get(
    '/api/overtime/access',
    wrap(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const [auth, secret] = await Promise.all([deps.authorize(req), deps.getSessionSecret()]);
      if (!auth.authenticated) {
        res.status(401).json({ error: 'Silakan masuk terlebih dahulu.' });
        return;
      }
      if (!hasPostgresConfig()) {
        res.json({
          allowed: false,
          mode: 'none',
          label: '',
          role: auth.pinRole,
          allowedTeams: [],
          hourlyRate: DEFAULT_OVERTIME_RATE,
          canManageSettings: false,
          canManageEmployees: false,
          canApprove: false,
          canLock: false,
          canDeleteLocked: false,
          revision: 0,
          pgUnavailable: true,
        });
        return;
      }
      const pool = await ensureOvertimePool();
      const access = await resolveOvertimeAccess(req, pool, auth, secret);
      const { actorLabel: _a, grantId: _g, ...publicAccess } = access;
      res.json({
        ...publicAccess,
        hourlyRate: access.allowed ? access.hourlyRate : 0,
      });
    })
  );

  // 2. Verify dedicated team-scoped Lemburan Admin PIN (NO email binding)
  app.post(
    '/api/overtime/pin/verify',
    wrap(async (req, res) => {
      const { auth, secret, pool } = await requireAuth(req);
      const parsed = verifyGrantPinSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'PIN tidak valid.' });
        return;
      }
      const rateKey = `${deps.getClientKey(req)}:overtime_pin`;
      if (deps.isRateLimited(rateKey)) {
        res.status(429).json({
          error: 'Terlalu banyak percobaan PIN gagal. Tunggu 5 menit sebelum mencoba lagi.',
        });
        return;
      }
      const gRes = await pool.query<Record<string, unknown>>(
        `SELECT id, label, pin_hash, allowed_teams, token_version
         FROM overtime_access_grants
         WHERE is_active = TRUE
         ORDER BY created_at ASC`
      );
      let matched: Record<string, unknown> | null = null;
      for (const row of gRes.rows) {
        if (verifyPasswordAny(parsed.data.pin, String(row.pin_hash || ''))) {
          matched = row;
          break;
        }
      }
      if (!matched) {
        deps.recordFailure(rateKey);
        res.status(401).json({ error: 'PIN Lemburan Inventory tidak sesuai atau tidak aktif.' });
        return;
      }
      deps.clearFailures(rateKey);
      const allowedTeams = sanitizeTeamsList(matched.allowed_teams);
      if (!allowedTeams.length) {
        res.status(403).json({ error: 'PIN Lemburan ini belum memiliki izin tim.' });
        return;
      }
      const issued = issueOvertimeGrantToken(
        {
          sub: auth.appSub || '',
          grantId: String(matched.id),
          tv: Number(matched.token_version || 1),
          label: String(matched.label || 'Admin Lemburan'),
        },
        secret
      );
      res.json({
        ok: true,
        token: issued.token,
        expiresAt: issued.expiresAt,
        label: String(matched.label || 'Admin Lemburan'),
        allowedTeams,
      });
    })
  );

  // 3. Lightweight revision & SSE live sync (independent of warehouse sgp_store)
  app.get(
    '/api/overtime/revision',
    wrap(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const { access } = await requireOvertimeAccess(req);
      res.json({ revision: access.revision });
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

  // 4. Dashboard Summary (server-aggregated, team-isolated)
  app.get(
    '/api/overtime/dashboard',
    wrap(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const { access, pool } = await requireOvertimeAccess(req);
      const fallback = computeDateRangePreset('month', getCurrentWibIsoDate());
      const from = isValidIsoDate(String(req.query.from || '')) ? String(req.query.from) : fallback.from;
      const to = isValidIsoDate(String(req.query.to || '')) ? String(req.query.to) : fallback.to;
      const teams = parseTeamFilter(req.query.team, access.allowedTeams);
      const site = String(req.query.site || '').trim();
      const employeeFilter = String(req.query.employee || '').trim().toLowerCase();
      const statusFilter = String(req.query.status || '').trim().toUpperCase();

      const conds: string[] = [
        'deleted_at IS NULL',
        'overtime_date >= $1::date',
        'overtime_date <= $2::date',
        'team_snapshot = ANY($3::text[])',
      ];
      const vals: unknown[] = [from, to, teams];

      if (site && site !== 'ALL') {
        vals.push(site);
        conds.push(`site_snapshot = $${vals.length}`);
      }
      if (employeeFilter) {
        vals.push(`%${employeeFilter}%`);
        conds.push(
          `(LOWER(employee_name_snapshot) LIKE $${vals.length} OR LOWER(employee_id_snapshot) LIKE $${vals.length})`
        );
      }
      if (statusFilter && statusFilter !== 'ALL') {
        vals.push(statusFilter);
        conds.push(`status = $${vals.length}`);
      }

      const whereSql = conds.join(' AND ');
      const [aggRes, teamRes, pendingRes, sitesRes, empRes] = await Promise.all([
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
        pool.query<{ cnt: number }>(
          `SELECT COUNT(*)::int AS cnt FROM overtime_entries
           WHERE deleted_at IS NULL AND status = 'SUBMITTED' AND team_snapshot = ANY($1::text[])`,
          [access.allowedTeams]
        ),
        pool.query<{ site: string }>(
          `SELECT DISTINCT site FROM employees
           WHERE site <> '' AND team = ANY($1::text[])
           ORDER BY site ASC`,
          [access.allowedTeams]
        ),
        pool.query<Record<string, unknown>>(
          `SELECT id, employee_id, full_name, team, site
           FROM employees
           WHERE team = ANY($1::text[])
           ORDER BY full_name ASC
           LIMIT 500`,
          [access.allowedTeams]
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
        revision: access.revision,
        hourlyRate: access.hourlyRate,
        from,
        to,
        totalEmployees: Number(agg.total_emp || 0),
        totalHours: roundHours(agg.total_hours),
        totalAmount: roundMoney(Number(agg.total_amount || 0)),
        totalTransactions: Number(agg.total_tx || 0),
        pendingApprovalCount: Number(pendingRes.rows[0]?.cnt || 0),
        byTeam,
        sites: sitesRes.rows.map((r) => String(r.site)),
        employeeOptions: empRes.rows.map((r) => ({
          employeePk: String(r.id),
          employeeId: String(r.employee_id),
          fullName: String(r.full_name),
          team: normalizeOvertimeTeam(r.team) || 'A',
          site: String(r.site || ''),
        })),
      };
      res.json(payload);
    })
  );

  // 5. Paginated & filtered Entries Table
  app.get(
    '/api/overtime/entries',
    wrap(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const { access, pool } = await requireOvertimeAccess(req);
      const teams = parseTeamFilter(req.query.team, access.allowedTeams);
      const from = isValidIsoDate(String(req.query.from || '')) ? String(req.query.from) : '';
      const to = isValidIsoDate(String(req.query.to || '')) ? String(req.query.to) : '';
      const site = String(req.query.site || '').trim();
      const status = String(req.query.status || '').trim().toUpperCase();
      const q = String(req.query.q || '').trim().toLowerCase();
      const sortByRaw = String(req.query.sortBy || 'date').trim();
      const sortDir = String(req.query.sortDir || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
      const page = Math.max(1, Number(req.query.page || 1) || 1);
      const limit = Math.max(10, Math.min(200, Number(req.query.limit || 25) || 25));

      const sortCol =
        sortByRaw === 'hours'
          ? 'hours'
          : sortByRaw === 'total'
            ? 'total_amount'
            : sortByRaw === 'name'
              ? 'employee_name_snapshot'
              : 'overtime_date';

      const conds: string[] = ['deleted_at IS NULL', 'team_snapshot = ANY($1::text[])'];
      const vals: unknown[] = [teams];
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
      if (status && status !== 'ALL') {
        vals.push(status);
        conds.push(`status = $${vals.length}`);
      }
      if (q) {
        vals.push(`%${q}%`);
        conds.push(
          `(LOWER(employee_name_snapshot) LIKE $${vals.length} OR LOWER(employee_id_snapshot) LIKE $${vals.length} OR LOWER(activity) LIKE $${vals.length})`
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
        revision: access.revision,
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

  // 6. Batch Create (multi-employee session, transactional, idempotent, server-side rate!)
  app.post(
    '/api/overtime/entries/batch',
    wrap(async (req, res) => {
      const { access, pool } = await requireOvertimeAccess(req);
      const parsed = batchEntriesSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Data input lembur tidak valid.' });
        return;
      }
      const data = parsed.data;
      if (!access.allowedTeams.includes(data.team)) {
        res.status(403).json({ error: `Anda tidak memiliki izin menambah lembur untuk Tim ${data.team}.` });
        return;
      }

      const initialStatus: OvertimeStatus = data.submitImmediately ? 'SUBMITTED' : 'DRAFT';
      const client = await pool.connect();
      let newRevision = access.revision;
      const created: OvertimeEntryDTO[] = [];
      let duplicatesSkipped = 0;

      try {
        await client.query('BEGIN');
        const settings = await readSettingsRow(client);
        const rate = settings.hourlyRate;

        // Validate all referenced employees belong to Master Employee and are active + in the requested team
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

        const seenEmpInBatch = new Set<string>();
        for (let idx = 0; idx < data.items.length; idx++) {
          const it = data.items[idx];
          const emp = empById.get(it.employeePk);
          if (!emp) {
            throw new AppHttpError(400, `Karyawan pada baris ${idx + 1} tidak ditemukan di Master Employee.`);
          }
          if (emp.status !== 'active') {
            throw new AppHttpError(400, `Karyawan ${emp.fullName} sudah nonaktif.`);
          }
          if (emp.team !== data.team) {
            throw new AppHttpError(
              400,
              `Karyawan ${emp.fullName} terdaftar di Tim ${emp.team}, bukan Tim ${data.team}.`
            );
          }
          if (seenEmpInBatch.has(emp.id)) {
            throw new AppHttpError(400, `Karyawan ${emp.fullName} dipilih lebih dari sekali dalam satu sesi.`);
          }
          seenEmpInBatch.add(emp.id);

          const hours = roundHours(it.hours);
          if (!Number.isFinite(hours) || hours <= 0 || hours > 24) {
            throw new AppHttpError(400, `Jam lembur untuk ${emp.fullName} harus di antara 0,1 sampai 24 jam.`);
          }

          const totalAmount = calculateOvertimeTotal(hours, rate);
          const itemActivity = String(it.activity || data.activity).trim();
          const itemNotes = String(it.notes ?? data.notes ?? '').trim();
          const idempKey =
            it.idempotencyKey || (data.idempotencyKey ? `${data.idempotencyKey}:${idx}:${emp.id}` : null);
          const entryId = `ot_${Date.now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`;

          const ins = await client.query<Record<string, unknown>>(
            `INSERT INTO overtime_entries (
               id, idempotency_key, employee_pk, employee_id_snapshot, employee_name_snapshot,
               position_snapshot, site_snapshot, team_snapshot, overtime_date, hours,
               rate_per_hour, total_amount, activity, notes, status,
               submitted_at, submitted_by, created_by, updated_by
             ) VALUES (
               $1, $2, $3, $4, $5,
               $6, $7, $8, $9::date, $10,
               $11, $12, $13, $14, $15,
               $16, $17, $18, $18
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
              data.overtimeDate,
              hours,
              rate,
              totalAmount,
              itemActivity,
              itemNotes,
              initialStatus,
              initialStatus === 'SUBMITTED' ? new Date() : null,
              initialStatus === 'SUBMITTED' ? access.actorLabel : '',
              access.actorLabel,
            ]
          );

          if (!ins.rows.length) {
            duplicatesSkipped += 1;
            continue;
          }
          const dto = mapEntryRow(ins.rows[0]);
          created.push(dto);

          await insertAuditLogInTx(client, {
            action: initialStatus === 'SUBMITTED' ? 'CREATE_SUBMIT' : 'CREATE',
            entityId: dto.id,
            entityLabel: `${dto.employeeId} · ${dto.employeeName}`,
            summary: `Input lembur Tim ${dto.team} tanggal ${dto.overtimeDate}: ${dto.hours} jam (${dto.activity})`,
            actorName: access.actorLabel,
            actorRole: access.role,
            statusLabel: dto.status,
            qtyDelta: dto.hours,
            after: dto,
          });
        }

        if (created.length > 0) {
          newRevision = await bumpRevisionInTx(client, access.actorLabel);
        }
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }

      if (created.length > 0) await notifyRevision(pool, newRevision);
      res.status(created.length > 0 ? 201 : 200).json({
        ok: true,
        revision: newRevision,
        createdCount: created.length,
        duplicatesSkipped,
        items: created,
      });
    })
  );

  // 7. Update Entry (Admin blocked from editing Approved/Locked or manipulating rate)
  app.put(
    '/api/overtime/entries/:id',
    wrap(async (req, res) => {
      const { access, pool } = await requireOvertimeAccess(req);
      const parsed = updateEntrySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Data perubahan tidak valid.' });
        return;
      }
      const data = parsed.data;
      const client = await pool.connect();
      let updated: OvertimeEntryDTO | null = null;
      let newRevision = access.revision;

      try {
        await client.query('BEGIN');
        const exRes = await client.query<Record<string, unknown>>(
          `SELECT * FROM overtime_entries WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
          [req.params.id]
        );
        if (!exRes.rows.length) {
          throw new AppHttpError(404, 'Data lemburan tidak ditemukan.');
        }
        const before = mapEntryRow(exRes.rows[0]);
        if (!access.allowedTeams.includes(before.team)) {
          throw new AppHttpError(403, `Anda tidak memiliki izin mengubah data Tim ${before.team}.`);
        }

        if (access.mode !== 'super_admin') {
          if (before.status === 'APPROVED' || before.status === 'LOCKED') {
            throw new AppHttpError(403, 'Data yang sudah disetujui atau dikunci tidak dapat diubah oleh Admin.');
          }
          if (data.ratePerHour !== undefined) {
            throw new AppHttpError(403, 'Admin tidak diizinkan mengubah tarif lembur.');
          }
        } else {
          if (before.status === 'LOCKED') {
            throw new AppHttpError(409, 'Data sedang terkunci. Buka kunci (Unlock) terlebih dahulu untuk mengoreksi.');
          }
          if (before.status === 'APPROVED' && !String(data.overrideReason || '').trim()) {
            throw new AppHttpError(400, 'Wajib isi alasan koreksi saat mengubah data yang sudah Approved.');
          }
        }

        const nextDate = data.overtimeDate || before.overtimeDate;
        const nextHours = data.hours !== undefined ? roundHours(data.hours) : before.hours;
        if (!Number.isFinite(nextHours) || nextHours <= 0 || nextHours > 24) {
          throw new AppHttpError(400, 'Jumlah jam lembur harus di antara 0,1 sampai 24 jam.');
        }
        const nextActivity = data.activity !== undefined ? data.activity : before.activity;
        const nextNotes = data.notes !== undefined ? data.notes : before.notes;
        const nextRate =
          access.mode === 'super_admin' && data.ratePerHour !== undefined
            ? roundMoney(data.ratePerHour)
            : before.ratePerHour;
        const nextTotal = calculateOvertimeTotal(nextHours, nextRate);

        let nextStatus: OvertimeStatus = before.status;
        let nextSubmittedAt = before.submittedAt;
        let nextSubmittedBy = before.submittedBy;
        if (data.submitImmediately && (before.status === 'DRAFT' || before.status === 'REJECTED')) {
          nextStatus = 'SUBMITTED';
          nextSubmittedAt = new Date().toISOString();
          nextSubmittedBy = access.actorLabel;
        }

        const upd = await client.query<Record<string, unknown>>(
          `UPDATE overtime_entries
           SET overtime_date = $1::date,
               hours = $2,
               rate_per_hour = $3,
               total_amount = $4,
               activity = $5,
               notes = $6,
               status = $7,
               submitted_at = $8,
               submitted_by = $9,
               updated_by = $10,
               updated_at = NOW()
           WHERE id = $11
           RETURNING *`,
          [
            nextDate,
            nextHours,
            nextRate,
            nextTotal,
            nextActivity,
            nextNotes,
            nextStatus,
            nextSubmittedAt ? new Date(nextSubmittedAt) : null,
            nextSubmittedBy,
            access.actorLabel,
            before.id,
          ]
        );
        updated = mapEntryRow(upd.rows[0]);
        newRevision = await bumpRevisionInTx(client, access.actorLabel);

        await insertAuditLogInTx(client, {
          action: before.status === 'APPROVED' ? 'POST_APPROVAL_EDIT' : 'UPDATE',
          entityId: updated.id,
          entityLabel: `${updated.employeeId} · ${updated.employeeName}`,
          summary: `Edit lembur Tim ${updated.team} (${updated.overtimeDate}): ${before.hours} -> ${updated.hours} jam`,
          actorName: access.actorLabel,
          actorRole: access.role,
          statusLabel: updated.status,
          qtyDelta: roundHours(updated.hours - before.hours),
          before,
          after: updated,
          overrideReason: data.overrideReason || undefined,
        });
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }

      await notifyRevision(pool, newRevision);
      res.json({ ok: true, revision: newRevision, item: updated });
    })
  );

  // 8. Workflow Status Transition (SUBMIT / APPROVE / REJECT / LOCK / UNLOCK / REOPEN)
  app.post(
    '/api/overtime/entries/:id/status',
    wrap(async (req, res) => {
      const { access, pool } = await requireOvertimeAccess(req);
      const parsed = statusActionSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Aksi status tidak valid.' });
        return;
      }
      const { action, reason } = parsed.data;
      if (action !== 'SUBMIT' && access.mode !== 'super_admin') {
        throw new AppHttpError(403, 'Hanya Super Admin yang dapat menyetujui, menolak, atau mengunci data.');
      }

      const client = await pool.connect();
      let updated: OvertimeEntryDTO | null = null;
      let newRevision = access.revision;

      try {
        await client.query('BEGIN');
        const exRes = await client.query<Record<string, unknown>>(
          `SELECT * FROM overtime_entries WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
          [req.params.id]
        );
        if (!exRes.rows.length) {
          throw new AppHttpError(404, 'Data lemburan tidak ditemukan.');
        }
        const before = mapEntryRow(exRes.rows[0]);
        if (!access.allowedTeams.includes(before.team)) {
          throw new AppHttpError(403, `Anda tidak memiliki izin mengakses data Tim ${before.team}.`);
        }

        let nextStatus: OvertimeStatus = before.status;
        let rejReason = before.rejectionReason;
        const setParts: string[] = ['updated_by = $2', 'updated_at = NOW()'];
        const qVals: unknown[] = [before.id, access.actorLabel];

        switch (action) {
          case 'SUBMIT':
            if (before.status !== 'DRAFT' && before.status !== 'REJECTED') {
              throw new AppHttpError(409, `Data berstatus ${before.status} tidak dapat disubmit ulang.`);
            }
            nextStatus = 'SUBMITTED';
            rejReason = '';
            qVals.push(nextStatus, rejReason);
            setParts.push(
              `status = $${qVals.length - 1}`,
              `rejection_reason = $${qVals.length}`,
              `submitted_at = NOW()`,
              `submitted_by = $2`
            );
            break;
          case 'APPROVE':
            if (before.status !== 'SUBMITTED' && before.status !== 'DRAFT') {
              throw new AppHttpError(409, `Hanya data Draft atau Submitted yang dapat disetujui.`);
            }
            nextStatus = 'APPROVED';
            rejReason = '';
            qVals.push(nextStatus, rejReason);
            setParts.push(
              `status = $${qVals.length - 1}`,
              `rejection_reason = $${qVals.length}`,
              `approved_at = NOW()`,
              `approved_by = $2`
            );
            break;
          case 'REJECT':
            if (before.status === 'LOCKED') {
              throw new AppHttpError(409, 'Data sedang terkunci. Buka kunci terlebih dahulu.');
            }
            if (!reason.trim()) {
              throw new AppHttpError(400, 'Wajib sertakan alasan penolakan.');
            }
            nextStatus = 'REJECTED';
            rejReason = reason.trim();
            qVals.push(nextStatus, rejReason);
            setParts.push(`status = $${qVals.length - 1}`, `rejection_reason = $${qVals.length}`);
            break;
          case 'LOCK':
            if (before.status !== 'APPROVED') {
              throw new AppHttpError(409, 'Hanya data berstatus Approved yang dapat dikunci.');
            }
            nextStatus = 'LOCKED';
            qVals.push(nextStatus);
            setParts.push(`status = $${qVals.length}`, `locked_at = NOW()`, `locked_by = $2`);
            break;
          case 'UNLOCK':
            if (before.status !== 'LOCKED') {
              throw new AppHttpError(409, 'Data tidak sedang terkunci.');
            }
            if (!reason.trim()) {
              throw new AppHttpError(400, 'Wajib isi alasan saat membuka kunci data.');
            }
            nextStatus = 'APPROVED';
            qVals.push(nextStatus);
            setParts.push(`status = $${qVals.length}`, `locked_at = NULL`, `locked_by = ''`);
            break;
          case 'REOPEN':
            if (before.status === 'LOCKED') {
              throw new AppHttpError(409, 'Data sedang terkunci.');
            }
            if (!reason.trim()) {
              throw new AppHttpError(400, 'Wajib isi alasan saat mengembalikan ke Draft.');
            }
            nextStatus = 'DRAFT';
            qVals.push(nextStatus);
            setParts.push(`status = $${qVals.length}`);
            break;
        }

        const upd = await client.query<Record<string, unknown>>(
          `UPDATE overtime_entries SET ${setParts.join(', ')} WHERE id = $1 RETURNING *`,
          qVals
        );
        updated = mapEntryRow(upd.rows[0]);
        newRevision = await bumpRevisionInTx(client, access.actorLabel);

        await insertAuditLogInTx(client, {
          action,
          entityId: updated.id,
          entityLabel: `${updated.employeeId} · ${updated.employeeName}`,
          summary: `Status lembur ${before.status} -> ${updated.status} (Tim ${updated.team}, ${updated.overtimeDate})${reason ? ' · ' + reason : ''}`,
          actorName: access.actorLabel,
          actorRole: access.role,
          statusLabel: updated.status,
          qtyDelta: updated.hours,
          before: { status: before.status, rejectionReason: before.rejectionReason },
          after: { status: updated.status, rejectionReason: updated.rejectionReason },
          overrideReason: reason || undefined,
        });
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }

      await notifyRevision(pool, newRevision);
      res.json({ ok: true, revision: newRevision, item: updated });
    })
  );

  // 9. Soft Delete Entry
  app.delete(
    '/api/overtime/entries/:id',
    wrap(async (req, res) => {
      const { access, pool } = await requireOvertimeAccess(req);
      const reason = String(req.body?.reason || req.query.reason || '').trim();
      const client = await pool.connect();
      let newRevision = access.revision;

      try {
        await client.query('BEGIN');
        const exRes = await client.query<Record<string, unknown>>(
          `SELECT * FROM overtime_entries WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
          [req.params.id]
        );
        if (!exRes.rows.length) {
          throw new AppHttpError(404, 'Data lemburan tidak ditemukan.');
        }
        const before = mapEntryRow(exRes.rows[0]);
        if (!access.allowedTeams.includes(before.team)) {
          throw new AppHttpError(403, `Anda tidak memiliki izin menghapus data Tim ${before.team}.`);
        }
        if (access.mode !== 'super_admin' && before.status !== 'DRAFT' && before.status !== 'REJECTED') {
          throw new AppHttpError(403, 'Admin hanya dapat menghapus data berstatus Draft atau Rejected.');
        }
        if (before.status === 'LOCKED' && access.mode !== 'super_admin') {
          throw new AppHttpError(403, 'Data yang terkunci tidak dapat dihapus.');
        }

        await client.query(
          `UPDATE overtime_entries
           SET deleted_at = NOW(), deleted_by = $2, updated_by = $2, updated_at = NOW()
           WHERE id = $1`,
          [before.id, access.actorLabel]
        );
        newRevision = await bumpRevisionInTx(client, access.actorLabel);

        await insertAuditLogInTx(client, {
          action: 'SOFT_DELETE',
          entityId: before.id,
          entityLabel: `${before.employeeId} · ${before.employeeName}`,
          summary: `Hapus lembur Tim ${before.team} tanggal ${before.overtimeDate} (${before.hours} jam)`,
          actorName: access.actorLabel,
          actorRole: access.role,
          statusLabel: 'DELETED',
          qtyDelta: -before.hours,
          before,
          overrideReason: reason || undefined,
        });
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }

      await notifyRevision(pool, newRevision);
      res.json({ ok: true, revision: newRevision });
    })
  );

  // 10. Monthly Report (matrix pivot per employee & per team)
  app.get(
    '/api/overtime/report/monthly',
    wrap(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const { access, pool } = await requireOvertimeAccess(req);
      const monthRaw = String(req.query.month || '').trim();
      const month = isValidYearMonth(monthRaw) ? monthRaw : getCurrentWibYearMonth();
      const teams = parseTeamFilter(req.query.team, access.allowedTeams);
      const site = String(req.query.site || '').trim();
      const includeDrafts = String(req.query.includeDrafts || 'true').toLowerCase() !== 'false';
      const lastDay = getDaysInMonth(month);
      const from = `${month}-01`;
      const to = `${month}-${String(lastDay).padStart(2, '0')}`;

      const conds: string[] = [
        'deleted_at IS NULL',
        'overtime_date >= $1::date',
        'overtime_date <= $2::date',
        'team_snapshot = ANY($3::text[])',
      ];
      const vals: unknown[] = [from, to, teams];
      if (!includeDrafts) {
        conds.push(`status IN ('APPROVED', 'LOCKED')`);
      }
      if (site && site !== 'ALL') {
        vals.push(site);
        conds.push(`site_snapshot = $${vals.length}`);
      }

      const [entriesRes, sitesRes] = await Promise.all([
        pool.query<Record<string, unknown>>(
          `SELECT employee_pk, employee_id_snapshot, employee_name_snapshot, position_snapshot,
                  site_snapshot, team_snapshot, overtime_date, hours, rate_per_hour, total_amount,
                  activity, notes, status, id
           FROM overtime_entries
           WHERE ${conds.join(' AND ')}
           ORDER BY team_snapshot ASC, employee_name_snapshot ASC, overtime_date ASC`,
          vals
        ),
        pool.query<{ site: string }>(
          `SELECT DISTINCT site_snapshot AS site FROM overtime_entries
           WHERE deleted_at IS NULL AND site_snapshot <> '' AND team_snapshot = ANY($1::text[])
           ORDER BY site_snapshot ASC`,
          [access.allowedTeams]
        ),
      ]);

      const entries = entriesRes.rows.map(mapEntryRow);
      const pivot = buildMonthlyPivot(entries, month);
      res.json({
        revision: access.revision,
        month,
        includeDrafts,
        sites: sitesRes.rows.map((r) => String(r.site)),
        pivot,
        entries,
      });
    })
  );

  // 11. Master Employees CRUD (team-scoped read; Super Admin write)
  app.get(
    '/api/overtime/employees',
    wrap(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const { access, pool } = await requireOvertimeAccess(req);
      const teams = parseTeamFilter(req.query.team, access.allowedTeams);
      const status = String(req.query.status || 'active').toLowerCase();
      const q = String(req.query.q || '').trim().toLowerCase();

      const conds: string[] = ['team = ANY($1::text[])'];
      const vals: unknown[] = [teams];
      if (status === 'active' || status === 'inactive') {
        vals.push(status);
        conds.push(`status = $${vals.length}`);
      }
      if (q) {
        vals.push(`%${q}%`);
        conds.push(`(LOWER(full_name) LIKE $${vals.length} OR LOWER(employee_id) LIKE $${vals.length} OR LOWER(site) LIKE $${vals.length})`);
      }

      const listRes = await pool.query<Record<string, unknown>>(
        `SELECT * FROM employees WHERE ${conds.join(' AND ')} ORDER BY team ASC, full_name ASC`,
        vals
      );
      res.json({
        revision: access.revision,
        items: listRes.rows.map(mapEmployeeRow),
      });
    })
  );

  app.post(
    '/api/overtime/employees',
    wrap(async (req, res) => {
      const { access, pool } = await requireOvertimeAccess(req, { superAdminOnly: true });
      const parsed = employeeSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Data karyawan tidak valid.' });
        return;
      }
      const d = parsed.data;
      const empCode = normalizeEmployeeCode(d.employeeId);
      const pk = `emp_${crypto.createHash('sha1').update(empCode).digest('hex').slice(0, 14)}`;

      const client = await pool.connect();
      let item: EmployeeDTO | null = null;
      let newRevision = access.revision;
      try {
        await client.query('BEGIN');
        const ins = await client.query<Record<string, unknown>>(
          `INSERT INTO employees (id, employee_id, full_name, position, site, team, user_id, status, created_by, updated_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)
           ON CONFLICT (employee_id) DO NOTHING
           RETURNING *`,
          [pk, empCode, d.fullName, d.position, d.site, d.team, d.userId || null, d.status, access.actorLabel]
        );
        if (!ins.rows.length) {
          throw new AppHttpError(409, `Employee ID ${empCode} sudah terdaftar.`);
        }
        item = mapEmployeeRow(ins.rows[0]);
        newRevision = await bumpRevisionInTx(client, access.actorLabel);
        await insertAuditLogInTx(client, {
          action: 'EMPLOYEE_CREATE',
          entityId: item.id,
          entityLabel: `${item.employeeId} · ${item.fullName}`,
          summary: `Tambah karyawan ${item.fullName} (${item.employeeId}) ke Tim ${item.team}`,
          actorName: access.actorLabel,
          actorRole: access.role,
          after: item,
        });
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
      await notifyRevision(pool, newRevision);
      res.status(201).json({ ok: true, revision: newRevision, item });
    })
  );

  app.put(
    '/api/overtime/employees/:id',
    wrap(async (req, res) => {
      const { access, pool } = await requireOvertimeAccess(req, { superAdminOnly: true });
      const parsed = employeeSchema.partial().safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Data karyawan tidak valid.' });
        return;
      }
      const d = parsed.data;
      const client = await pool.connect();
      let item: EmployeeDTO | null = null;
      let newRevision = access.revision;
      try {
        await client.query('BEGIN');
        const exRes = await client.query<Record<string, unknown>>(
          `SELECT * FROM employees WHERE id = $1 FOR UPDATE`,
          [req.params.id]
        );
        if (!exRes.rows.length) {
          throw new AppHttpError(404, 'Karyawan tidak ditemukan.');
        }
        const before = mapEmployeeRow(exRes.rows[0]);
        const nextEmpId = d.employeeId ? normalizeEmployeeCode(d.employeeId) : before.employeeId;
        const nextTeam = d.team || before.team;
        const upd = await client.query<Record<string, unknown>>(
          `UPDATE employees
           SET employee_id = $1,
               full_name = $2,
               position = $3,
               site = $4,
               team = $5,
               status = $6,
               updated_by = $7,
               updated_at = NOW()
           WHERE id = $8
           RETURNING *`,
          [
            nextEmpId,
            d.fullName ?? before.fullName,
            d.position ?? before.position,
            d.site ?? before.site,
            nextTeam,
            d.status ?? before.status,
            access.actorLabel,
            before.id,
          ]
        );
        item = mapEmployeeRow(upd.rows[0]);
        newRevision = await bumpRevisionInTx(client, access.actorLabel);
        const transferred = before.team !== item.team;
        await insertAuditLogInTx(client, {
          action: transferred ? 'EMPLOYEE_TRANSFER_TEAM' : 'EMPLOYEE_UPDATE',
          entityId: item.id,
          entityLabel: `${item.employeeId} · ${item.fullName}`,
          summary: transferred
            ? `Pindah tim ${item.fullName}: Tim ${before.team} -> Tim ${item.team} (histori lembur tetap aman)`
            : `Perbarui data karyawan ${item.fullName} (${item.employeeId})`,
          actorName: access.actorLabel,
          actorRole: access.role,
          before,
          after: item,
        });
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
      await notifyRevision(pool, newRevision);
      res.json({ ok: true, revision: newRevision, item });
    })
  );

  app.delete(
    '/api/overtime/employees/:id',
    wrap(async (req, res) => {
      const { access, pool } = await requireOvertimeAccess(req, { superAdminOnly: true });
      const client = await pool.connect();
      let newRevision = access.revision;
      try {
        await client.query('BEGIN');
        const exRes = await client.query<Record<string, unknown>>(
          `SELECT * FROM employees WHERE id = $1 FOR UPDATE`,
          [req.params.id]
        );
        if (!exRes.rows.length) throw new AppHttpError(404, 'Karyawan tidak ditemukan.');
        const before = mapEmployeeRow(exRes.rows[0]);
        await client.query(
          `UPDATE employees SET status = 'inactive', updated_by = $2, updated_at = NOW() WHERE id = $1`,
          [before.id, access.actorLabel]
        );
        newRevision = await bumpRevisionInTx(client, access.actorLabel);
        await insertAuditLogInTx(client, {
          action: 'EMPLOYEE_DEACTIVATE',
          entityId: before.id,
          entityLabel: `${before.employeeId} · ${before.fullName}`,
          summary: `Nonaktifkan karyawan ${before.fullName} (${before.employeeId}) — histori lembur tetap tersimpan`,
          actorName: access.actorLabel,
          actorRole: access.role,
          before,
        });
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
      await notifyRevision(pool, newRevision);
      res.json({ ok: true, revision: newRevision });
    })
  );

  app.post(
    '/api/overtime/employees/import',
    wrap(async (req, res) => {
      const { access, pool } = await requireOvertimeAccess(req, { superAdminOnly: true });
      const parsed = importEmployeesSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Format import karyawan tidak valid.' });
        return;
      }
      const client = await pool.connect();
      let inserted = 0;
      let updated = 0;
      let skipped = 0;
      let newRevision = access.revision;

      try {
        await client.query('BEGIN');
        for (const raw of parsed.data.rows) {
          const empCode = normalizeEmployeeCode(raw.employeeId);
          const team = normalizeOvertimeTeam(raw.team);
          if (!empCode || !raw.fullName.trim() || !team) {
            skipped += 1;
            continue;
          }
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
            [pk, empCode, raw.fullName.trim(), raw.position.trim(), raw.site.trim(), team, access.actorLabel]
          );
          if (r.rows[0]?.is_insert) inserted += 1;
          else updated += 1;
        }
        newRevision = await bumpRevisionInTx(client, access.actorLabel);
        await insertAuditLogInTx(client, {
          action: 'EMPLOYEE_BULK_IMPORT',
          entityId: 'employees_import',
          entityLabel: 'Master Employee',
          summary: `Import karyawan: ${inserted} baru, ${updated} diperbarui, ${skipped} dilewati`,
          actorName: access.actorLabel,
          actorRole: access.role,
          after: { inserted, updated, skipped },
        });
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
      await notifyRevision(pool, newRevision);
      res.json({ ok: true, revision: newRevision, inserted, updated, skipped });
    })
  );

  // 12. Settings & PIN Access Grants (Super Admin only)
  app.get(
    '/api/overtime/settings',
    wrap(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const { pool } = await requireOvertimeAccess(req, { superAdminOnly: true });
      const [settings, grantsRes] = await Promise.all([
        readSettingsRow(pool),
        pool.query<Record<string, unknown>>(
          `SELECT id, label, allowed_teams, is_active, created_by, updated_by, created_at, updated_at
           FROM overtime_access_grants
           ORDER BY created_at ASC`
        ),
      ]);
      res.json({
        settings,
        grants: grantsRes.rows.map((g) => ({
          id: String(g.id),
          label: String(g.label),
          allowedTeams: sanitizeTeamsList(g.allowed_teams),
          isActive: Boolean(g.is_active),
          createdBy: String(g.created_by || ''),
          updatedBy: String(g.updated_by || ''),
          createdAt: g.created_at ? new Date(String(g.created_at)).toISOString() : '',
          updatedAt: g.updated_at ? new Date(String(g.updated_at)).toISOString() : '',
        })),
      });
    })
  );

  app.put(
    '/api/overtime/settings',
    wrap(async (req, res) => {
      const { access, pool } = await requireOvertimeAccess(req, { superAdminOnly: true });
      const parsed = settingsSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Pengaturan tidak valid.' });
        return;
      }
      const d = parsed.data;
      const client = await pool.connect();
      let updatedSettings;
      try {
        await client.query('BEGIN');
        const before = await readSettingsRow(client);
        const nextRate = d.hourlyRate !== undefined ? roundMoney(d.hourlyRate) : before.hourlyRate;
        const nextAdminEnabled =
          d.adminAccessEnabled !== undefined ? d.adminAccessEnabled : before.adminAccessEnabled;
        const nextAdminTeams =
          d.adminAllowedTeams !== undefined
            ? sanitizeTeamsList(d.adminAllowedTeams)
            : before.adminAllowedTeams;

        await client.query(
          `UPDATE overtime_settings
           SET hourly_rate = $1,
               admin_access_enabled = $2,
               admin_allowed_teams = $3::jsonb,
               revision = revision + 1,
               updated_by = $4,
               updated_at = NOW()
           WHERE id = 1`,
          [nextRate, nextAdminEnabled, JSON.stringify(nextAdminTeams), access.actorLabel]
        );
        updatedSettings = await readSettingsRow(client);
        await insertAuditLogInTx(client, {
          action: before.hourlyRate !== nextRate ? 'RATE_CHANGE' : 'SETTINGS_UPDATE',
          entityId: 'overtime_settings',
          entityLabel: 'Pengaturan Lemburan',
          summary:
            before.hourlyRate !== nextRate
              ? `Ubah tarif lembur: ${before.hourlyRate} -> ${nextRate} (transaksi lama tidak berubah)`
              : `Perbarui izin Admin Lemburan (aktif: ${nextAdminEnabled}, tim: ${nextAdminTeams.join(',') || '-'})`,
          actorName: access.actorLabel,
          actorRole: access.role,
          before,
          after: updatedSettings,
        });
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
      await notifyRevision(pool, updatedSettings.revision);
      res.json({ ok: true, settings: updatedSettings });
    })
  );

  app.post(
    '/api/overtime/grants',
    wrap(async (req, res) => {
      const { access, pool } = await requireOvertimeAccess(req, { superAdminOnly: true });
      const parsed = upsertGrantSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Data PIN admin tidak valid.' });
        return;
      }
      const d = parsed.data;
      const client = await pool.connect();
      let newRevision = access.revision;
      let grantId = d.id || `otg_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
      try {
        await client.query('BEGIN');
        if (d.id) {
          const ex = await client.query<Record<string, unknown>>(
            `SELECT * FROM overtime_access_grants WHERE id = $1 FOR UPDATE`,
            [d.id]
          );
          if (!ex.rows.length) throw new AppHttpError(404, 'Izin PIN admin tidak ditemukan.');
          const nextPinHash = d.pin ? hashPasswordBcrypt(d.pin) : String(ex.rows[0].pin_hash);
          await client.query(
            `UPDATE overtime_access_grants
             SET label = $1,
                 pin_hash = $2,
                 allowed_teams = $3::jsonb,
                 is_active = $4,
                 token_version = token_version + 1,
                 updated_by = $5,
                 updated_at = NOW()
             WHERE id = $6`,
            [d.label, nextPinHash, JSON.stringify(d.allowedTeams), d.isActive, access.actorLabel, d.id]
          );
          grantId = d.id;
        } else {
          if (!d.pin) {
            throw new AppHttpError(400, 'PIN wajib diisi untuk membuat akses baru.');
          }
          const pinHash = hashPasswordBcrypt(d.pin);
          await client.query(
            `INSERT INTO overtime_access_grants (id, label, pin_hash, allowed_teams, is_active, token_version, created_by, updated_by)
             VALUES ($1, $2, $3, $4::jsonb, $5, 1, $6, $6)`,
            [grantId, d.label, pinHash, JSON.stringify(d.allowedTeams), d.isActive, access.actorLabel]
          );
        }
        newRevision = await bumpRevisionInTx(client, access.actorLabel);
        await insertAuditLogInTx(client, {
          action: d.id ? 'GRANT_UPDATE' : 'GRANT_CREATE',
          entityId: grantId,
          entityLabel: d.label,
          summary: `${d.id ? 'Perbarui' : 'Tambah'} PIN Admin Lemburan "${d.label}" (Tim: ${d.allowedTeams.join(', ')})`,
          actorName: access.actorLabel,
          actorRole: access.role,
          after: { id: grantId, label: d.label, allowedTeams: d.allowedTeams, isActive: d.isActive },
        });
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
      await notifyRevision(pool, newRevision);
      res.json({ ok: true, id: grantId, revision: newRevision });
    })
  );

  app.delete(
    '/api/overtime/grants/:id',
    wrap(async (req, res) => {
      const { access, pool } = await requireOvertimeAccess(req, { superAdminOnly: true });
      const client = await pool.connect();
      let newRevision = access.revision;
      try {
        await client.query('BEGIN');
        const ex = await client.query<{ id: string; label: string }>(
          `DELETE FROM overtime_access_grants WHERE id = $1 RETURNING id, label`,
          [req.params.id]
        );
        if (!ex.rows.length) throw new AppHttpError(404, 'Izin PIN admin tidak ditemukan.');
        newRevision = await bumpRevisionInTx(client, access.actorLabel);
        await insertAuditLogInTx(client, {
          action: 'GRANT_DELETE',
          entityId: ex.rows[0].id,
          entityLabel: ex.rows[0].label,
          summary: `Hapus PIN Admin Lemburan "${ex.rows[0].label}"`,
          actorName: access.actorLabel,
          actorRole: access.role,
        });
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
      await notifyRevision(pool, newRevision);
      res.json({ ok: true, revision: newRevision });
    })
  );

  // 13. Paginated Audit Log strictly for Lemburan Inventory
  app.get(
    '/api/overtime/audit',
    wrap(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const { pool } = await requireOvertimeAccess(req, { superAdminOnly: true });
      const page = Math.max(1, Number(req.query.page || 1) || 1);
      const limit = Math.max(10, Math.min(100, Number(req.query.limit || 25) || 25));
      const offset = (page - 1) * limit;
      const action = String(req.query.action || '').trim().toUpperCase();
      const q = String(req.query.q || '').trim().toLowerCase();

      const conds: string[] = ['module = $1'];
      const vals: unknown[] = [OVERTIME_MODULE];
      if (action && action !== 'ALL') {
        vals.push(action);
        conds.push(`action = $${vals.length}`);
      }
      if (q) {
        vals.push(`%${q}%`);
        conds.push(
          `(LOWER(summary) LIKE $${vals.length} OR LOWER(entity_label) LIKE $${vals.length} OR LOWER(actor_name) LIKE $${vals.length})`
        );
      }

      const whereSql = conds.join(' AND ');
      const countRes = await pool.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM audit_logs WHERE ${whereSql}`,
        vals
      );
      const totalItems = Number(countRes.rows[0]?.cnt || 0);
      const totalPages = Math.max(1, Math.ceil(totalItems / limit));

      const rowsRes = await pool.query<Record<string, unknown>>(
        `SELECT id, action, entity_id, entity_label, summary, actor_name, actor_role,
                qty_delta, status_label, before_json, after_json, override_reason,
                timestamp_wib, created_at
         FROM audit_logs
         WHERE ${whereSql}
         ORDER BY created_at DESC
         LIMIT $${vals.length + 1} OFFSET $${vals.length + 2}`,
        [...vals, limit, offset]
      );

      res.json({
        page: Math.min(page, totalPages),
        limit,
        totalItems,
        totalPages,
        items: rowsRes.rows.map((r) => ({
          id: String(r.id),
          action: String(r.action),
          entityId: String(r.entity_id || ''),
          entityLabel: String(r.entity_label || ''),
          summary: String(r.summary || ''),
          actorName: String(r.actor_name || ''),
          actorRole: String(r.actor_role || ''),
          qtyDelta: r.qty_delta !== null && r.qty_delta !== undefined ? Number(r.qty_delta) : null,
          statusLabel: String(r.status_label || ''),
          before: r.before_json,
          after: r.after_json,
          overrideReason: r.override_reason ? String(r.override_reason) : '',
          timestampWib: String(r.timestamp_wib || ''),
          createdAt: r.created_at ? new Date(String(r.created_at)).toISOString() : '',
        })),
      });
    })
  );
}

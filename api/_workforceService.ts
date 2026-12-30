import crypto from 'node:crypto';
import type { Express, NextFunction, Request, RequestHandler, Response } from 'express';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import {
  OVERTIME_TEAMS,
  getCurrentWibIsoDate,
  isValidIsoDate,
  isValidYearMonth,
  normalizeIsoDateInput,
  normalizeOvertimeTeam,
  roundHours,
  roundMoney,
  type OvertimeTeam,
} from '../src/app/core/overtime.ts';
import {
  ATTENDANCE_STATUSES,
  ATTENDANCE_STATUS_META,
  DEFAULT_WORKFORCE_POLICY,
  DISCIPLINE_STAGES,
  addDaysToIso,
  evaluateAttendanceStatus,
  formatTimeHHMM,
  getCurrentCutoffPeriodMonth,
  getCutoffPeriodBounds,
  getCutoffPeriodMonthForDate,
  recommendDisciplineStage,
  type AttendanceMatrixDTO,
  type AttendanceRecordDTO,
  type AttendanceStatus,
  type DisciplineRecommendationDTO,
  type DisciplineRecordDTO,
  type DisciplineStage,
  type MatrixEmployeeRowDTO,
  type WorkforceHolidayDTO,
  type WorkforcePeriodLockDTO,
  type WorkforcePolicyDTO,
  type WorkforceShiftDTO,
} from '../src/app/core/workforce.ts';
import { ensureRelationalSchema } from './_dbSchema.js';
import { ensureOvertimePoolReady, type OvertimeAuthContext } from './_overtimeService.js';
import { isPgLiveStreamEnabled, notifyDomainRevision, redactPgErrorMessage } from './_postgres.js';
import { AppHttpError, formatServerWibDateTime } from './_storageCore.js';

export interface MountWorkforceOptions {
  authorize: (req: Request) => Promise<OvertimeAuthContext>;
  getSessionSecret: () => Promise<Buffer>;
}

const WORKFORCE_MODULE = 'Workforce Management';
const SUPER_ADMIN_ACTOR = 'Super Admin';
const WORKFORCE_PG_CHANNEL = 'scarlett_overtime_revision';

declare global {
  var _sgpWorkforceSchemaPromise: Promise<void> | undefined;
}

const WORKFORCE_DDL_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS workforce_shifts (
    id VARCHAR(64) PRIMARY KEY,
    name VARCHAR(100) NOT NULL,
    team VARCHAR(1) NULL CHECK (team IS NULL OR team IN ('A', 'B', 'C')),
    check_in_time VARCHAR(5) NOT NULL DEFAULT '08:00',
    check_out_time VARCHAR(5) NOT NULL DEFAULT '17:00',
    tolerance_minutes INTEGER NOT NULL DEFAULT 5 CHECK (tolerance_minutes >= 0 AND tolerance_minutes <= 120),
    is_default BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `ALTER TABLE employees ADD COLUMN IF NOT EXISTS shift_id VARCHAR(64) NULL`,
  `CREATE TABLE IF NOT EXISTS workforce_holidays (
    holiday_date DATE PRIMARY KEY,
    description VARCHAR(160) NOT NULL DEFAULT 'Hari Libur',
    created_by VARCHAR(120) NOT NULL DEFAULT 'system',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE TABLE IF NOT EXISTS workforce_policies (
    id SMALLINT PRIMARY KEY CHECK (id = 1),
    late_warn_threshold INTEGER NOT NULL DEFAULT 1,
    late_verbal_threshold INTEGER NOT NULL DEFAULT 2,
    late_sp1_threshold INTEGER NOT NULL DEFAULT 3,
    evaluation_days INTEGER NOT NULL DEFAULT 180,
    high_ot_daily_hours NUMERIC(5,2) NOT NULL DEFAULT 4,
    high_ot_monthly_hours NUMERIC(6,2) NOT NULL DEFAULT 40,
    revision BIGINT NOT NULL DEFAULT 1,
    updated_by VARCHAR(120) NOT NULL DEFAULT 'system',
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE TABLE IF NOT EXISTS workforce_period_locks (
    period_month VARCHAR(7) PRIMARY KEY,
    is_locked BOOLEAN NOT NULL DEFAULT FALSE,
    locked_by VARCHAR(120) NOT NULL DEFAULT '',
    locked_at TIMESTAMPTZ NULL,
    unlock_reason TEXT NOT NULL DEFAULT '',
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE TABLE IF NOT EXISTS attendance_records (
    id VARCHAR(64) PRIMARY KEY,
    employee_pk VARCHAR(64) NOT NULL REFERENCES employees(id) ON DELETE RESTRICT,
    employee_id_snapshot VARCHAR(64) NOT NULL,
    employee_name_snapshot VARCHAR(160) NOT NULL,
    position_snapshot VARCHAR(120) NOT NULL DEFAULT '',
    site_snapshot VARCHAR(120) NOT NULL DEFAULT '',
    team_snapshot VARCHAR(1) NOT NULL CHECK (team_snapshot IN ('A', 'B', 'C')),
    attendance_date DATE NOT NULL,
    shift_id VARCHAR(64) NULL,
    scheduled_in VARCHAR(5) NOT NULL DEFAULT '08:00',
    scheduled_out VARCHAR(5) NOT NULL DEFAULT '17:00',
    tolerance_minutes INTEGER NOT NULL DEFAULT 5,
    check_in_time VARCHAR(5) NULL,
    check_out_time VARCHAR(5) NULL,
    status VARCHAR(20) NOT NULL CHECK (status IN ('HADIR','TERLAMBAT','KESIANGAN','IZIN','SAKIT','CUTI','ALPHA','PULANG_AWAL','OFF','LIBUR')),
    late_minutes INTEGER NOT NULL DEFAULT 0,
    early_leave_minutes INTEGER NOT NULL DEFAULT 0,
    is_incomplete BOOLEAN NOT NULL DEFAULT FALSE,
    notes TEXT NOT NULL DEFAULT '',
    correction_reason TEXT NOT NULL DEFAULT '',
    created_by VARCHAR(120) NOT NULL DEFAULT 'system',
    updated_by VARCHAR(120) NOT NULL DEFAULT 'system',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (employee_pk, attendance_date)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_att_date_team ON attendance_records(attendance_date DESC, team_snapshot)`,
  `CREATE INDEX IF NOT EXISTS idx_att_emp_date ON attendance_records(employee_pk, attendance_date DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_att_status_date ON attendance_records(status, attendance_date DESC)`,
  `CREATE TABLE IF NOT EXISTS disciplinary_records (
    id VARCHAR(64) PRIMARY KEY,
    doc_number VARCHAR(80) NOT NULL UNIQUE,
    employee_pk VARCHAR(64) NOT NULL REFERENCES employees(id) ON DELETE RESTRICT,
    employee_id_snapshot VARCHAR(64) NOT NULL,
    employee_name_snapshot VARCHAR(160) NOT NULL,
    position_snapshot VARCHAR(120) NOT NULL DEFAULT '',
    site_snapshot VARCHAR(120) NOT NULL DEFAULT '',
    team_snapshot VARCHAR(1) NOT NULL CHECK (team_snapshot IN ('A', 'B', 'C')),
    stage VARCHAR(24) NOT NULL CHECK (stage IN ('PERINGATAN_AWAL','TEGURAN_LISAN','SP1','SP2','SP3')),
    status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','EXPIRED','CANCELLED')),
    issued_date DATE NOT NULL,
    evaluation_end_date DATE NULL,
    violation_count INTEGER NOT NULL DEFAULT 0,
    reason TEXT NOT NULL,
    evidence_note TEXT NOT NULL DEFAULT '',
    status_reason TEXT NOT NULL DEFAULT '',
    approved_by VARCHAR(120) NOT NULL DEFAULT '',
    approved_at TIMESTAMPTZ NULL,
    created_by VARCHAR(120) NOT NULL DEFAULT 'system',
    updated_by VARCHAR(120) NOT NULL DEFAULT 'system',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_disc_emp_status ON disciplinary_records(employee_pk, status, issued_date DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_disc_issued_date ON disciplinary_records(issued_date DESC)`,
  `CREATE OR REPLACE FUNCTION sgp_guard_workforce_super_admin()
   RETURNS TRIGGER AS $$
   BEGIN
     IF current_setting('app.overtime_actor_role', true) IS DISTINCT FROM 'super_admin' THEN
       RAISE EXCEPTION 'Operasi Workforce hanya diizinkan melalui otorisasi Super Admin.'
         USING ERRCODE = '42501';
     END IF;
     RETURN COALESCE(NEW, OLD);
   END;
   $$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS trg_guard_att_super_admin ON attendance_records`,
  `CREATE TRIGGER trg_guard_att_super_admin BEFORE INSERT OR UPDATE OR DELETE ON attendance_records FOR EACH ROW EXECUTE FUNCTION sgp_guard_workforce_super_admin()`,
  `DROP TRIGGER IF EXISTS trg_guard_disc_super_admin ON disciplinary_records`,
  `CREATE TRIGGER trg_guard_disc_super_admin BEFORE INSERT OR UPDATE OR DELETE ON disciplinary_records FOR EACH ROW EXECUTE FUNCTION sgp_guard_workforce_super_admin()`,
  `DROP TRIGGER IF EXISTS trg_guard_wf_policy_super_admin ON workforce_policies`,
  `CREATE TRIGGER trg_guard_wf_policy_super_admin BEFORE INSERT OR UPDATE OR DELETE ON workforce_policies FOR EACH ROW EXECUTE FUNCTION sgp_guard_workforce_super_admin()`,
  `DROP TRIGGER IF EXISTS trg_guard_wf_lock_super_admin ON workforce_period_locks`,
  `CREATE TRIGGER trg_guard_wf_lock_super_admin BEFORE INSERT OR UPDATE OR DELETE ON workforce_period_locks FOR EACH ROW EXECUTE FUNCTION sgp_guard_workforce_super_admin()`,
  `DROP TRIGGER IF EXISTS trg_guard_wf_shifts_super_admin ON workforce_shifts`,
  `CREATE TRIGGER trg_guard_wf_shifts_super_admin BEFORE INSERT OR UPDATE OR DELETE ON workforce_shifts FOR EACH ROW EXECUTE FUNCTION sgp_guard_workforce_super_admin()`,
  `DROP TRIGGER IF EXISTS trg_guard_wf_holidays_super_admin ON workforce_holidays`,
  `CREATE TRIGGER trg_guard_wf_holidays_super_admin BEFORE INSERT OR UPDATE OR DELETE ON workforce_holidays FOR EACH ROW EXECUTE FUNCTION sgp_guard_workforce_super_admin()`,
  `ALTER TABLE attendance_records DROP CONSTRAINT IF EXISTS attendance_records_status_check`,
  `ALTER TABLE attendance_records ADD CONSTRAINT attendance_records_status_check CHECK (status IN ('HADIR','TERLAMBAT','KESIANGAN','IZIN','SAKIT','CUTI','ALPHA','PULANG_AWAL','OFF','LIBUR'))`,
];

async function runWorkforceSchemaInit(pool: Pool): Promise<void> {
  await ensureRelationalSchema();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.overtime_actor_role', 'super_admin', true)`);
    for (const stmt of WORKFORCE_DDL_STATEMENTS) {
      await client.query(stmt);
    }
    await client.query(
      `INSERT INTO workforce_shifts (id, name, team, check_in_time, check_out_time, tolerance_minutes, is_default)
       VALUES ('shift_default', 'Reguler Pagi', NULL, '08:00', '17:00', 5, TRUE)
       ON CONFLICT (id) DO NOTHING`
    );
    await client.query(
      `INSERT INTO workforce_policies (id, late_warn_threshold, late_verbal_threshold, late_sp1_threshold, evaluation_days, high_ot_daily_hours, high_ot_monthly_hours)
       VALUES (1, $1, $2, $3, $4, $5, $6)
       ON CONFLICT (id) DO NOTHING`,
      [
        DEFAULT_WORKFORCE_POLICY.lateWarnThreshold,
        DEFAULT_WORKFORCE_POLICY.lateVerbalThreshold,
        DEFAULT_WORKFORCE_POLICY.lateSp1Threshold,
        DEFAULT_WORKFORCE_POLICY.evaluationDays,
        DEFAULT_WORKFORCE_POLICY.highOtDailyHours,
        DEFAULT_WORKFORCE_POLICY.highOtMonthlyHours,
      ]
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[workforce] schema init failed:', redactPgErrorMessage(err));
    throw err;
  } finally {
    client.release();
  }
}

async function ensureWorkforcePool(): Promise<Pool> {
  const pool = await ensureOvertimePoolReady();
  if (!globalThis._sgpWorkforceSchemaPromise) {
    globalThis._sgpWorkforceSchemaPromise = runWorkforceSchemaInit(pool).catch((err) => {
      globalThis._sgpWorkforceSchemaPromise = undefined;
      throw err;
    });
  }
  await globalThis._sgpWorkforceSchemaPromise;
  return pool;
}

async function withSuperAdminTx<T>(
  pool: Pool,
  actorRole: OvertimeAuthContext['pinRole'],
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  if (actorRole !== 'super_admin') {
    throw new AppHttpError(403, 'Akses ditolak: hanya Super Admin yang diizinkan.');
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

function fmtDate(val: unknown): string {
  if (!val) return '';
  if (val instanceof Date && !Number.isNaN(val.getTime())) {
    return `${val.getUTCFullYear()}-${String(val.getUTCMonth() + 1).padStart(2, '0')}-${String(
      val.getUTCDate()
    ).padStart(2, '0')}`;
  }
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(val));
  return m ? m[1] : String(val);
}

async function insertWfAuditInTx(
  client: PoolClient,
  params: {
    action: string;
    entityId: string;
    entityLabel: string;
    summary: string;
    actorName: string;
    before?: unknown;
    after?: unknown;
    reason?: string;
  }
): Promise<void> {
  const nowMs = Date.now();
  const id = `act_wf_${nowMs.toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
  await client.query(
    `INSERT INTO audit_logs (
       id, warehouse_id, user_id, actor_email, actor_name, actor_role,
       module, action, entity_id, entity_label, summary,
       sku, item_name, location_code, qty_delta, status_label,
       before_json, after_json, override_reason, source, timestamp_wib, created_at
     ) VALUES ($1,'workforce',NULL,'',$2,'super_admin',$3,$4,$5,$6,$7,'',$6,'',NULL,'SELESAI',$8::jsonb,$9::jsonb,$10,'server',$11,$12)`,
    [
      id,
      params.actorName.slice(0, 120),
      WORKFORCE_MODULE,
      params.action,
      params.entityId,
      params.entityLabel.slice(0, 200),
      params.summary,
      params.before !== undefined ? JSON.stringify(params.before) : null,
      params.after !== undefined ? JSON.stringify(params.after) : null,
      params.reason || null,
      formatServerWibDateTime(nowMs),
      new Date(nowMs),
    ]
  );
}

async function assertPeriodUnlocked(client: PoolClient, isoDate: string): Promise<void> {
  const ym = getCutoffPeriodMonthForDate(isoDate);
  const res = await client.query<{ is_locked: boolean }>(
    `SELECT is_locked FROM workforce_period_locks WHERE period_month = $1 LIMIT 1`,
    [ym]
  );
  if (res.rows[0]?.is_locked) {
    const b = getCutoffPeriodBounds(ym);
    throw new AppHttpError(
      409,
      `Periode cut-off ${b.label} (${b.rangeLabel}) sudah ditutup. Buka kembali dengan alasan terlebih dahulu untuk melakukan koreksi.`
    );
  }
}

async function notifyWorkforceRevision(pool: Pool): Promise<void> {
  try {
    const res = await pool.query<{ revision: string | number }>(
      `UPDATE overtime_settings SET revision = revision + 1 WHERE id = 1 RETURNING revision`
    );
    if (isPgLiveStreamEnabled()) {
      const rev = Number(res.rows[0]?.revision || 0);
      if (rev > 0) {
        await Promise.all([
          pool.query(`SELECT pg_notify($1, $2)`, [WORKFORCE_PG_CHANNEL, String(rev)]).catch(() => {}),
          notifyDomainRevision('workforce', rev, pool),
        ]);
      }
    }
  } catch {
    // non-fatal live notification error
  }
}

async function resolveShiftForEmployee(
  client: Pool | PoolClient,
  empShiftId: string | null,
  empTeam: OvertimeTeam
): Promise<WorkforceShiftDTO> {
  if (empShiftId) {
    const r = await client.query<Record<string, unknown>>(`SELECT * FROM workforce_shifts WHERE id = $1 LIMIT 1`, [empShiftId]);
    if (r.rows.length) return mapShift(r.rows[0]);
  }
  const t = await client.query<Record<string, unknown>>(
    `SELECT * FROM workforce_shifts WHERE team = $1 ORDER BY updated_at DESC LIMIT 1`,
    [empTeam]
  );
  if (t.rows.length) return mapShift(t.rows[0]);
  const d = await client.query<Record<string, unknown>>(
    `SELECT * FROM workforce_shifts WHERE is_default = TRUE LIMIT 1`
  );
  if (d.rows.length) return mapShift(d.rows[0]);
  return {
    id: 'shift_default',
    name: 'Reguler Pagi',
    team: null,
    checkInTime: '08:00',
    checkOutTime: '17:00',
    toleranceMinutes: 5,
    isDefault: true,
  };
}

function mapShift(r: Record<string, unknown>): WorkforceShiftDTO {
  return {
    id: String(r.id),
    name: String(r.name),
    team: r.team ? normalizeOvertimeTeam(r.team) : null,
    checkInTime: String(r.check_in_time || '08:00'),
    checkOutTime: String(r.check_out_time || '17:00'),
    toleranceMinutes: Number(r.tolerance_minutes ?? 5),
    isDefault: Boolean(r.is_default),
  };
}

function mapPolicy(r?: Record<string, unknown>): WorkforcePolicyDTO {
  if (!r) {
    return {
      ...DEFAULT_WORKFORCE_POLICY,
      revision: 1,
      updatedBy: 'system',
      updatedAt: new Date().toISOString(),
    };
  }
  return {
    lateWarnThreshold: Number(r.late_warn_threshold ?? 1),
    lateVerbalThreshold: Number(r.late_verbal_threshold ?? 2),
    lateSp1Threshold: Number(r.late_sp1_threshold ?? 3),
    evaluationDays: Number(r.evaluation_days ?? 180),
    highOtDailyHours: Number(r.high_ot_daily_hours ?? 4),
    highOtMonthlyHours: Number(r.high_ot_monthly_hours ?? 40),
    revision: Number(r.revision ?? 1),
    updatedBy: String(r.updated_by || 'system'),
    updatedAt: r.updated_at ? new Date(String(r.updated_at)).toISOString() : new Date().toISOString(),
  };
}

function mapAttendance(r: Record<string, unknown>): AttendanceRecordDTO {
  return {
    id: String(r.id),
    employeePk: String(r.employee_pk),
    employeeId: String(r.employee_id_snapshot),
    employeeName: String(r.employee_name_snapshot),
    position: String(r.position_snapshot || ''),
    site: String(r.site_snapshot || ''),
    team: normalizeOvertimeTeam(r.team_snapshot) || 'A',
    attendanceDate: fmtDate(r.attendance_date),
    shiftId: r.shift_id ? String(r.shift_id) : null,
    scheduledIn: String(r.scheduled_in || '08:00'),
    scheduledOut: String(r.scheduled_out || '17:00'),
    toleranceMinutes: Number(r.tolerance_minutes ?? 5),
    checkInTime: r.check_in_time ? String(r.check_in_time) : null,
    checkOutTime: r.check_out_time ? String(r.check_out_time) : null,
    status: (String(r.status || 'HADIR') as AttendanceStatus),
    lateMinutes: Number(r.late_minutes || 0),
    earlyLeaveMinutes: Number(r.early_leave_minutes || 0),
    isIncomplete: Boolean(r.is_incomplete),
    notes: String(r.notes || ''),
    correctionReason: String(r.correction_reason || ''),
    createdBy: String(r.created_by || ''),
    updatedBy: String(r.updated_by || ''),
    createdAt: r.created_at ? new Date(String(r.created_at)).toISOString() : '',
    updatedAt: r.updated_at ? new Date(String(r.updated_at)).toISOString() : '',
  };
}

function mapDiscipline(r: Record<string, unknown>): DisciplineRecordDTO {
  return {
    id: String(r.id),
    docNumber: String(r.doc_number),
    employeePk: String(r.employee_pk),
    employeeId: String(r.employee_id_snapshot),
    employeeName: String(r.employee_name_snapshot),
    position: String(r.position_snapshot || ''),
    site: String(r.site_snapshot || ''),
    team: normalizeOvertimeTeam(r.team_snapshot) || 'A',
    stage: String(r.stage) as DisciplineStage,
    status: (String(r.status || 'ACTIVE') as DisciplineRecordDTO['status']),
    issuedDate: fmtDate(r.issued_date),
    evaluationEndDate: r.evaluation_end_date ? fmtDate(r.evaluation_end_date) : null,
    violationCount: Number(r.violation_count || 0),
    reason: String(r.reason || ''),
    evidenceNote: String(r.evidence_note || ''),
    statusReason: String(r.status_reason || ''),
    approvedBy: String(r.approved_by || ''),
    approvedAt: r.approved_at ? new Date(String(r.approved_at)).toISOString() : null,
    createdBy: String(r.created_by || ''),
    updatedBy: String(r.updated_by || ''),
    createdAt: r.created_at ? new Date(String(r.created_at)).toISOString() : '',
    updatedAt: r.updated_at ? new Date(String(r.updated_at)).toISOString() : '',
  };
}

async function computeDisciplineRecommendations(
  pool: Pool,
  month: string
): Promise<DisciplineRecommendationDTO[]> {
  const bounds = getCutoffPeriodBounds(month);
  const from = bounds.from;
  const to = bounds.to;
  const [polRes, lateRes, discRes] = await Promise.all([
    pool.query<Record<string, unknown>>(`SELECT * FROM workforce_policies WHERE id = 1`),
    pool.query<Record<string, unknown>>(
      `SELECT employee_pk,
              MAX(employee_id_snapshot) AS emp_id,
              MAX(employee_name_snapshot) AS emp_name,
              MAX(team_snapshot) AS team,
              MAX(site_snapshot) AS site,
              COUNT(*)::int AS late_count,
              COALESCE(SUM(late_minutes), 0)::int AS total_late_min,
              ARRAY_AGG(attendance_date ORDER BY attendance_date ASC) AS late_dates
       FROM attendance_records
       WHERE attendance_date >= $1::date AND attendance_date <= $2::date
         AND (late_minutes > 0 OR status IN ('TERLAMBAT','KESIANGAN'))
         AND status NOT IN ('OFF','LIBUR','CUTI','IZIN','SAKIT')
       GROUP BY employee_pk`,
      [from, to]
    ),
    pool.query<Record<string, unknown>>(
      `SELECT employee_pk, stage, issued_date, evaluation_end_date
       FROM disciplinary_records
       WHERE status = 'ACTIVE'
         AND (evaluation_end_date IS NULL OR evaluation_end_date >= $1::date)
       ORDER BY issued_date DESC`,
      [getCurrentWibIsoDate()]
    ),
  ]);

  const policy = mapPolicy(polRes.rows[0]);
  const activeByEmp = new Map<string, { stage: DisciplineStage; issuedDate: string }>();
  const rankMap: Record<DisciplineStage, number> = {
    PERINGATAN_AWAL: 1,
    TEGURAN_LISAN: 2,
    SP1: 3,
    SP2: 4,
    SP3: 5,
  };
  for (const r of discRes.rows) {
    const pk = String(r.employee_pk);
    const st = String(r.stage) as DisciplineStage;
    const prev = activeByEmp.get(pk);
    if (!prev || rankMap[st] > rankMap[prev.stage]) {
      activeByEmp.set(pk, { stage: st, issuedDate: fmtDate(r.issued_date) });
    }
  }

  const out: DisciplineRecommendationDTO[] = [];
  for (const r of lateRes.rows) {
    const pk = String(r.employee_pk);
    const lateCount = Number(r.late_count || 0);
    const totalLateMinutes = Number(r.total_late_min || 0);
    const active = activeByEmp.get(pk) || null;
    const lateDates = Array.isArray(r.late_dates) ? r.late_dates.map(fmtDate) : [];
    const lateAfterSp = active ? lateDates.filter((d) => d > active.issuedDate).length : 0;
    const rec = recommendDisciplineStage({
      lateCountInPeriod: lateCount,
      lateCountAfterActiveSp: lateAfterSp,
      activeStage: active?.stage || null,
      policy,
    });
    if (!rec) continue;
    out.push({
      employeePk: pk,
      employeeId: String(r.emp_id || ''),
      employeeName: String(r.emp_name || ''),
      team: normalizeOvertimeTeam(r.team) || 'A',
      site: String(r.site || ''),
      lateCount,
      totalLateMinutes,
      activeStage: active?.stage || null,
      recommendedStage: rec,
      reasonSummary: active
        ? `${lateAfterSp}x terlambat setelah ${active.stage} aktif (total ${lateCount}x periode ${bounds.label}, ${totalLateMinutes} menit)`
        : `${lateCount}x terlambat pada periode ${bounds.label} (${bounds.rangeLabel}, total ${totalLateMinutes} menit)`,
    });
  }
  return out.sort((a, b) => b.lateCount - a.lateCount || b.totalLateMinutes - a.totalLateMinutes);
}

// === Error Mapper ===
function mapWfError(err: unknown, req: Request): { status: number; error: string; code?: string } {
  if (
    err instanceof AppHttpError ||
    ((err as { name?: string })?.name === 'AppHttpError' && typeof (err as { status?: number })?.status === 'number')
  ) {
    const e = err as { status: number; message: string; code?: string };
    return { status: e.status, error: e.message, ...(e.code ? { code: e.code } : {}) };
  }
  const pg = err as { code?: string; constraint?: string } | null;
  const code = String(pg?.code || '');
  console.error(
    `[workforce] ${req.method} ${req.path} failed`,
    JSON.stringify({ code, constraint: pg?.constraint || '', message: redactPgErrorMessage(err) })
  );
  if (code === '23505') return { status: 409, error: 'Data duplikat terdeteksi (absensi/dokumen sudah ada).' };
  if (code === '23503') return { status: 400, error: 'Referensi karyawan tidak ditemukan di Master Employee.' };
  if (code === '22P02' || code === '23514') return { status: 400, error: 'Format atau nilai input tidak valid.' };
  if (code === '42501') return { status: 403, error: 'Operasi database ditolak oleh proteksi Super Admin.' };
  if (code === '42P01' || code === '42703') {
    globalThis._sgpWorkforceSchemaPromise = undefined;
    return { status: 500, error: 'Tabel Workforce sedang disinkronkan. Silakan ulangi.' };
  }
  return { status: 500, error: 'Terjadi kesalahan internal server saat memproses data Workforce.' };
}

function wrap(fn: (req: Request, res: Response, next: NextFunction) => Promise<void>): RequestHandler {
  return (req, res, next) => {
    void fn(req, res, next).catch((err) => {
      if (res.headersSent) return;
      const m = mapWfError(err, req);
      res.status(m.status).json({ error: m.error, ...(m.code ? { code: m.code } : {}) });
    });
  };
}

// === Validation Schemas ===
const isoDateSchema = z
  .string()
  .trim()
  .transform((v) => normalizeIsoDateInput(v))
  .refine((v) => Boolean(v), 'Tanggal tidak valid (YYYY-MM-DD atau DD-MM-YYYY).');

const attendanceCreateSchema = z.object({
  employeePk: z.string().trim().min(1, 'Karyawan wajib dipilih.').max(64),
  attendanceDate: isoDateSchema,
  checkInTime: z.string().trim().nullable().optional(),
  checkOutTime: z.string().trim().nullable().optional(),
  status: z.enum(ATTENDANCE_STATUSES as unknown as [AttendanceStatus, ...AttendanceStatus[]]).optional(),
  notes: z.string().trim().max(500).optional().default(''),
});

const attendanceUpdateSchema = z.object({
  checkInTime: z.string().trim().nullable().optional(),
  checkOutTime: z.string().trim().nullable().optional(),
  status: z.enum(ATTENDANCE_STATUSES as unknown as [AttendanceStatus, ...AttendanceStatus[]]).optional(),
  notes: z.string().trim().max(500).optional(),
  correctionReason: z.string().trim().min(3, 'Alasan koreksi wajib diisi (min. 3 karakter).').max(500),
});

const disciplineCreateSchema = z.object({
  employeePk: z.string().trim().min(1).max(64),
  stage: z.enum(DISCIPLINE_STAGES as unknown as [DisciplineStage, ...DisciplineStage[]]),
  docNumber: z.string().trim().min(2, 'Nomor dokumen wajib diisi.').max(80).optional(),
  issuedDate: isoDateSchema,
  evaluationEndDate: isoDateSchema.nullable().optional(),
  violationCount: z.number().int().min(0).max(999).optional().default(0),
  reason: z.string().trim().min(3, 'Alasan penerbitan wajib diisi.').max(1000),
  evidenceNote: z.string().trim().max(1000).optional().default(''),
});

const disciplineUpdateSchema = z.object({
  status: z.enum(['ACTIVE', 'EXPIRED', 'CANCELLED']),
  statusReason: z.string().trim().min(3, 'Alasan perubahan/pembatalan wajib diisi.').max(500),
  evidenceNote: z.string().trim().max(1000).optional(),
});

const shiftSchema = z.object({
  id: z.string().trim().max(64).optional(),
  name: z.string().trim().min(2).max(100),
  team: z.enum(['A', 'B', 'C']).nullable().optional(),
  checkInTime: z.string().trim().transform((v) => formatTimeHHMM(v) || '').refine(Boolean, 'Format jam masuk HH:MM.'),
  checkOutTime: z.string().trim().transform((v) => formatTimeHHMM(v) || '').refine(Boolean, 'Format jam pulang HH:MM.'),
  toleranceMinutes: z.number().int().min(0).max(120),
  isDefault: z.boolean().optional().default(false),
});

const policySchema = z.object({
  lateWarnThreshold: z.number().int().min(1).max(50),
  lateVerbalThreshold: z.number().int().min(1).max(50),
  lateSp1Threshold: z.number().int().min(1).max(50),
  evaluationDays: z.number().int().min(7).max(730),
  highOtDailyHours: z.number().min(1).max(24),
  highOtMonthlyHours: z.number().min(1).max(300),
});

export function mountWorkforceModule(app: Express, deps: MountWorkforceOptions): void {
  async function requireSuperAdmin(req: Request): Promise<{ auth: OvertimeAuthContext; pool: Pool; actor: string }> {
    const auth = await deps.authorize(req);
    if (!auth.authenticated) {
      throw new AppHttpError(401, 'Silakan masuk terlebih dahulu.');
    }
    if (auth.pinRole !== 'super_admin') {
      throw new AppHttpError(403, 'Akses ditolak. Modul Workforce Management hanya untuk Super Admin.');
    }
    const pool = await ensureWorkforcePool();
    return {
      auth,
      pool,
      actor: (auth.appSub ? `${SUPER_ADMIN_ACTOR} (${auth.appSub})` : SUPER_ADMIN_ACTOR).slice(0, 120),
    };
  }

  // 1. Workforce Dashboard
  app.get(
    '/api/workforce/dashboard',
    wrap(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const { pool } = await requireSuperAdmin(req);
      const today = getCurrentWibIsoDate();
      const month = getCurrentCutoffPeriodMonth();
      const monthRange = getCutoffPeriodBounds(month);

      const [empRes, attTodayRes, holidayRes, otMonthRes, otTeamRes, polRes, highOtRes, recs] =
        await Promise.all([
          pool.query<Record<string, unknown>>(`SELECT id, employee_id, full_name, team, site, shift_id FROM employees WHERE status = 'active' ORDER BY team ASC, full_name ASC`),
          pool.query<Record<string, unknown>>(`SELECT * FROM attendance_records WHERE attendance_date = $1::date ORDER BY team_snapshot ASC, employee_name_snapshot ASC`, [today]),
          pool.query(`SELECT 1 FROM workforce_holidays WHERE holiday_date = $1::date LIMIT 1`, [today]),
          pool.query<Record<string, unknown>>(
            `SELECT COALESCE(SUM(hours), 0)::numeric AS total_hours,
                    COALESCE(SUM(total_amount), 0)::numeric AS total_amount
             FROM overtime_entries WHERE deleted_at IS NULL AND overtime_date >= $1::date AND overtime_date <= $2::date`,
            [monthRange.from, monthRange.to]
          ),
          pool.query<Record<string, unknown>>(
            `SELECT team_snapshot AS team,
                    COALESCE(SUM(hours), 0)::numeric AS total_hours,
                    COALESCE(SUM(total_amount), 0)::numeric AS total_amount
             FROM overtime_entries WHERE deleted_at IS NULL AND overtime_date >= $1::date AND overtime_date <= $2::date
             GROUP BY team_snapshot`,
            [monthRange.from, monthRange.to]
          ),
          pool.query<Record<string, unknown>>(`SELECT * FROM workforce_policies WHERE id = 1`),
          pool.query<Record<string, unknown>>(
            `SELECT employee_id_snapshot AS emp_id, employee_name_snapshot AS emp_name, team_snapshot AS team,
                    overtime_date, hours
             FROM overtime_entries
             WHERE deleted_at IS NULL AND overtime_date >= $1::date AND overtime_date <= $2::date
             ORDER BY hours DESC LIMIT 10`,
            [monthRange.from, monthRange.to]
          ),
          computeDisciplineRecommendations(pool, month),
        ]);

      const isHolidayToday = holidayRes.rows.length > 0;
      const attToday = attTodayRes.rows.map(mapAttendance);
      const attByEmp = new Map<string, AttendanceRecordDTO>();
      for (const a of attToday) attByEmp.set(a.employeePk, a);

      const presentToday = attToday.filter((a) => ['HADIR', 'TERLAMBAT', 'KESIANGAN', 'PULANG_AWAL'].includes(a.status)).length;
      const lateToday = attToday.filter((a) => a.lateMinutes > 0 || a.status === 'TERLAMBAT' || a.status === 'KESIANGAN');
      const incompleteToday = attToday.filter((a) => a.isIncomplete);
      const potentialAlpha = isHolidayToday
        ? []
        : empRes.rows
            .filter((e) => !attByEmp.has(String(e.id)))
            .slice(0, 15)
            .map((e) => ({
              employeePk: String(e.id),
              employeeId: String(e.employee_id),
              employeeName: String(e.full_name),
              team: normalizeOvertimeTeam(e.team) || 'A',
            }));

      const policy = mapPolicy(polRes.rows[0]);
      const highOtAlerts = highOtRes.rows
        .filter((r) => Number(r.hours) >= policy.highOtDailyHours)
        .map((r) => ({
          employeeId: String(r.emp_id),
          employeeName: String(r.emp_name),
          team: normalizeOvertimeTeam(r.team) || 'A',
          date: fmtDate(r.overtime_date),
          hours: roundHours(r.hours),
        }));

      const otByTeam: Record<OvertimeTeam, { totalHours: number; totalAmount: number }> = {
        A: { totalHours: 0, totalAmount: 0 },
        B: { totalHours: 0, totalAmount: 0 },
        C: { totalHours: 0, totalAmount: 0 },
      };
      for (const r of otTeamRes.rows) {
        const t = normalizeOvertimeTeam(r.team);
        if (t) otByTeam[t] = { totalHours: roundHours(r.total_hours), totalAmount: roundMoney(Number(r.total_amount || 0)) };
      }

      res.json({
        today,
        month,
        periodLabel: monthRange.label,
        periodFrom: monthRange.from,
        periodTo: monthRange.to,
        isHolidayToday,
        summary: {
          totalActiveEmployees: empRes.rows.length,
          presentToday,
          lateTodayCount: lateToday.length,
          monthOvertimeHours: roundHours(otMonthRes.rows[0]?.total_hours || 0),
        },
        monitoringToday: attToday,
        attention: {
          lateToday,
          potentialAlpha,
          incompleteToday,
          spRecommendations: recs.slice(0, 8),
          highOvertime: highOtAlerts.slice(0, 5),
        },
        overtimeSummary: {
          totalHours: roundHours(otMonthRes.rows[0]?.total_hours || 0),
          totalAmount: roundMoney(Number(otMonthRes.rows[0]?.total_amount || 0)),
          byTeam: otByTeam,
        },
      });
    })
  );

  // 2A. Matrix Attendance Spreadsheet (cut-off 21–20, loads ONLY active cut-off range!)
  app.get(
    '/api/workforce/attendance/matrix',
    wrap(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const { pool } = await requireSuperAdmin(req);
      const monthRaw = String(req.query.month || '').trim();
      const month = isValidYearMonth(monthRaw) ? monthRaw : getCurrentCutoffPeriodMonth();
      const bounds = getCutoffPeriodBounds(month);
      const from = bounds.from;
      const to = bounds.to;
      const daysInMonth = bounds.dates.length;
      const team = normalizeOvertimeTeam(req.query.team);
      const job = String(req.query.job || '').trim();
      const site = String(req.query.site || '').trim();
      const q = String(req.query.q || '').trim().toLowerCase();
      const sortByRaw = String(req.query.sortBy || 'name').trim().toLowerCase();
      const sortDir = String(req.query.sortDir || 'asc').toLowerCase() === 'desc' ? 'DESC' : 'ASC';

      const sortExpr =
        sortByRaw === 'id'
          ? 'employee_id'
          : sortByRaw === 'team'
            ? 'team'
            : sortByRaw === 'site'
              ? 'site'
              : 'full_name';

      const empConds: string[] = [`status = 'active'`];
      const empVals: unknown[] = [];
      if (team) { empVals.push(team); empConds.push(`team = $${empVals.length}`); }
      if (job && job !== 'ALL') { empVals.push(job); empConds.push(`position = $${empVals.length}`); }
      if (site && site !== 'ALL') { empVals.push(site); empConds.push(`site = $${empVals.length}`); }
      if (q) {
        empVals.push(`%${q}%`);
        empConds.push(`(LOWER(full_name) LIKE $${empVals.length} OR LOWER(employee_id) LIKE $${empVals.length})`);
      }

      const [empRes, attRes, holRes, lockRes, jobsRes, sitesRes] = await Promise.all([
        pool.query<Record<string, unknown>>(
          `SELECT id, employee_id, full_name, team, position, site, status
           FROM employees
           WHERE ${empConds.join(' AND ')}
           ORDER BY ${sortExpr} ${sortDir}, full_name ASC
           LIMIT 500`,
          empVals
        ),
        pool.query<Record<string, unknown>>(
          `SELECT id, employee_pk, attendance_date, status, check_in_time, check_out_time, late_minutes, notes
           FROM attendance_records
           WHERE attendance_date >= $1::date AND attendance_date <= $2::date`,
          [from, to]
        ),
        pool.query<Record<string, unknown>>(
          `SELECT holiday_date, description FROM workforce_holidays
           WHERE holiday_date >= $1::date AND holiday_date <= $2::date
           ORDER BY holiday_date ASC`,
          [from, to]
        ),
        pool.query<Record<string, unknown>>(
          `SELECT period_month, is_locked, locked_by, locked_at, unlock_reason FROM workforce_period_locks WHERE period_month = $1 LIMIT 1`,
          [month]
        ),
        pool.query<{ position: string }>(`SELECT DISTINCT position FROM employees WHERE status = 'active' AND position <> '' ORDER BY position ASC`),
        pool.query<{ site: string }>(`SELECT DISTINCT site FROM employees WHERE status = 'active' AND site <> '' ORDER BY site ASC`),
      ]);

      const rowMap = new Map<string, MatrixEmployeeRowDTO>();
      for (const e of empRes.rows) {
        const pk = String(e.id);
        rowMap.set(pk, {
          id: pk,
          employeeId: String(e.employee_id),
          fullName: String(e.full_name),
          team: normalizeOvertimeTeam(e.team) || 'A',
          position: String(e.position || ''),
          site: String(e.site || ''),
          status: String(e.status || 'active'),
          cells: {},
        });
      }

      for (const a of attRes.rows) {
        const row = rowMap.get(String(a.employee_pk));
        if (!row) continue;
        const dt = fmtDate(a.attendance_date);
        if (!dt || dt < from || dt > to) continue;
        const st = String(a.status || 'HADIR') as AttendanceStatus;
        row.cells[dt] = {
          id: String(a.id),
          status: st,
          code: ATTENDANCE_STATUS_META[st]?.code || st,
          checkInTime: a.check_in_time ? String(a.check_in_time) : null,
          checkOutTime: a.check_out_time ? String(a.check_out_time) : null,
          lateMinutes: Number(a.late_minutes || 0),
          notes: String(a.notes || ''),
        };
      }

      const lockRow = lockRes.rows[0];
      const lockInfo: WorkforcePeriodLockDTO | null = lockRow
        ? {
            periodMonth: String(lockRow.period_month),
            isLocked: Boolean(lockRow.is_locked),
            lockedBy: String(lockRow.locked_by || ''),
            lockedAt: lockRow.locked_at ? new Date(String(lockRow.locked_at)).toISOString() : null,
            unlockReason: String(lockRow.unlock_reason || ''),
          }
        : null;

      const payload: AttendanceMatrixDTO = {
        month,
        periodLabel: bounds.label,
        from,
        to,
        dates: bounds.dates,
        daysInMonth,
        isLocked: Boolean(lockInfo?.isLocked),
        lockInfo,
        holidays: holRes.rows.map((h) => ({ holidayDate: fmtDate(h.holiday_date), description: String(h.description || '') })),
        filterOptions: {
          jobs: jobsRes.rows.map((j) => String(j.position)),
          sites: sitesRes.rows.map((s) => String(s.site)),
        },
        rows: Array.from(rowMap.values()),
      };
      res.json(payload);
    })
  );

  // 2B. Single-cell instant upsert / clear (saves ONLY the clicked cell!)
  app.post(
    '/api/workforce/attendance/cell',
    wrap(async (req, res) => {
      const { auth, pool, actor } = await requireSuperAdmin(req);
      const cellSchema = z.object({
        employeePk: z.string().trim().min(1).max(64),
        attendanceDate: isoDateSchema,
        status: z.enum(ATTENDANCE_STATUSES as unknown as [AttendanceStatus, ...AttendanceStatus[]]).nullable(),
        checkInTime: z.string().trim().nullable().optional(),
        checkOutTime: z.string().trim().nullable().optional(),
        notes: z.string().trim().max(500).optional(),
        reason: z.string().trim().max(500).optional(),
      });
      const parsed = cellSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Data sel absensi tidak valid.' });
        return;
      }
      const d = parsed.data;
      const result = await withSuperAdminTx(pool, auth.pinRole, async (client) => {
        await assertPeriodUnlocked(client, d.attendanceDate);
        const empRes = await client.query<Record<string, unknown>>(`SELECT * FROM employees WHERE id = $1 LIMIT 1`, [d.employeePk]);
        if (!empRes.rows.length) throw new AppHttpError(404, 'Karyawan tidak ditemukan.');
        const emp = empRes.rows[0];
        const exRes = await client.query<Record<string, unknown>>(
          `SELECT * FROM attendance_records WHERE employee_pk = $1 AND attendance_date = $2::date FOR UPDATE`,
          [d.employeePk, d.attendanceDate]
        );
        const before = exRes.rows.length ? mapAttendance(exRes.rows[0]) : null;

        if (d.status === null) {
          if (before) {
            await client.query(`DELETE FROM attendance_records WHERE id = $1`, [before.id]);
            await insertWfAuditInTx(client, {
              action: 'ATTENDANCE_CLEAR',
              entityId: before.id,
              entityLabel: `${before.employeeId} · ${before.employeeName}`,
              summary: `Kosongkan absensi ${d.attendanceDate}: ${before.status} -> KOSONG`,
              actorName: actor,
              before,
              after: null,
              reason: d.reason || undefined,
            });
          }
          return { cleared: true, cell: null };
        }

        const empTeam = normalizeOvertimeTeam(emp.team) || 'A';
        const shift = await resolveShiftForEmployee(client, emp.shift_id ? String(emp.shift_id) : null, empTeam);
        const checkIn = d.checkInTime !== undefined ? formatTimeHHMM(d.checkInTime) : before?.checkInTime || null;
        const checkOut = d.checkOutTime !== undefined ? formatTimeHHMM(d.checkOutTime) : before?.checkOutTime || null;
        const evalRes = evaluateAttendanceStatus({
          explicitStatus: d.status,
          scheduledIn: shift.checkInTime,
          scheduledOut: shift.checkOutTime,
          toleranceMinutes: shift.toleranceMinutes,
          checkInTime: checkIn,
          checkOutTime: checkOut,
        });
        const finalStatus: AttendanceStatus = d.status;
        const finalNotes = d.notes !== undefined ? d.notes : before?.notes || '';
        const id = before?.id || `att_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;

        const up = await client.query<Record<string, unknown>>(
          `INSERT INTO attendance_records (
             id, employee_pk, employee_id_snapshot, employee_name_snapshot, position_snapshot, site_snapshot, team_snapshot,
             attendance_date, shift_id, scheduled_in, scheduled_out, tolerance_minutes,
             check_in_time, check_out_time, status, late_minutes, early_leave_minutes, is_incomplete,
             notes, correction_reason, created_by, updated_by
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::date,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$21)
           ON CONFLICT (employee_pk, attendance_date) DO UPDATE
             SET check_in_time = EXCLUDED.check_in_time,
                 check_out_time = EXCLUDED.check_out_time,
                 status = EXCLUDED.status,
                 late_minutes = EXCLUDED.late_minutes,
                 early_leave_minutes = EXCLUDED.early_leave_minutes,
                 is_incomplete = EXCLUDED.is_incomplete,
                 notes = EXCLUDED.notes,
                 correction_reason = EXCLUDED.correction_reason,
                 updated_by = EXCLUDED.updated_by,
                 updated_at = NOW()
           RETURNING *`,
          [
            id, String(emp.id), String(emp.employee_id), String(emp.full_name), String(emp.position || ''), String(emp.site || ''), empTeam,
            d.attendanceDate, shift.id, shift.checkInTime, shift.checkOutTime, shift.toleranceMinutes,
            checkIn, checkOut, finalStatus, evalRes.lateMinutes, evalRes.earlyLeaveMinutes, evalRes.isIncomplete,
            finalNotes, d.reason || '', actor,
          ]
        );
        const dto = mapAttendance(up.rows[0]);
        await insertWfAuditInTx(client, {
          action: before ? 'ATTENDANCE_MATRIX_UPDATE' : 'ATTENDANCE_MATRIX_SET',
          entityId: dto.id,
          entityLabel: `${dto.employeeId} · ${dto.employeeName}`,
          summary: `Absensi ${d.attendanceDate}: ${before?.status || 'KOSONG'} -> ${dto.status}${d.reason ? ' (' + d.reason + ')' : ''}`,
          actorName: actor,
          before,
          after: dto,
          reason: d.reason || undefined,
        });
        return {
          cleared: false,
          cell: {
            id: dto.id,
            status: dto.status,
            code: ATTENDANCE_STATUS_META[dto.status]?.code || dto.status,
            checkInTime: dto.checkInTime,
            checkOutTime: dto.checkOutTime,
            lateMinutes: dto.lateMinutes,
            notes: dto.notes,
          },
        };
      });
      await notifyWorkforceRevision(pool);
      res.json({ ok: true, ...result });
    })
  );

  // 2C. Transactional Bulk Fill (respects overwriteExisting = false by default!)
  app.post(
    '/api/workforce/attendance/bulk',
    wrap(async (req, res) => {
      const { auth, pool, actor } = await requireSuperAdmin(req);
      const bulkSchema = z.object({
        employeePks: z.array(z.string().trim().min(1).max(64)).min(1, 'Pilih minimal 1 karyawan.').max(500),
        dates: z.array(isoDateSchema).min(1, 'Pilih minimal 1 tanggal.').max(31),
        status: z.enum(ATTENDANCE_STATUSES as unknown as [AttendanceStatus, ...AttendanceStatus[]]).nullable(),
        overwriteExisting: z.boolean().optional().default(false),
        reason: z.string().trim().max(500).optional().default(''),
      });
      const parsed = bulkSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Payload input massal tidak valid.' });
        return;
      }
      const d = parsed.data;
      const summary = await withSuperAdminTx(pool, auth.pinRole, async (client) => {
        const checkedCutoff = new Set<string>();
        for (const dt of d.dates) {
          const cm = getCutoffPeriodMonthForDate(dt);
          if (checkedCutoff.has(cm)) continue;
          checkedCutoff.add(cm);
          await assertPeriodUnlocked(client, dt);
        }
        const uniqueEmpPks = Array.from(new Set(d.employeePks));
        const empRes = await client.query<Record<string, unknown>>(
          `SELECT * FROM employees WHERE id = ANY($1::text[]) AND status = 'active'`,
          [uniqueEmpPks]
        );
        const shiftCache = new Map<string, WorkforceShiftDTO>();
        let updatedCount = 0;
        let skippedCount = 0;

        for (const emp of empRes.rows) {
          const pk = String(emp.id);
          const empTeam = normalizeOvertimeTeam(emp.team) || 'A';
          const sKey = `${emp.shift_id || ''}:${empTeam}`;
          let shift = shiftCache.get(sKey);
          if (!shift) {
            shift = await resolveShiftForEmployee(client, emp.shift_id ? String(emp.shift_id) : null, empTeam);
            shiftCache.set(sKey, shift);
          }
          for (const dt of d.dates) {
            const ex = await client.query<{ id: string; status: string }>(
              `SELECT id, status FROM attendance_records WHERE employee_pk = $1 AND attendance_date = $2::date LIMIT 1`,
              [pk, dt]
            );
            if (ex.rows.length && !d.overwriteExisting) {
              skippedCount += 1;
              continue;
            }
            if (d.status === null) {
              if (ex.rows.length) {
                await client.query(`DELETE FROM attendance_records WHERE id = $1`, [ex.rows[0].id]);
                updatedCount += 1;
              }
              continue;
            }
            const id = ex.rows[0]?.id || `att_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
            await client.query(
              `INSERT INTO attendance_records (
                 id, employee_pk, employee_id_snapshot, employee_name_snapshot, position_snapshot, site_snapshot, team_snapshot,
                 attendance_date, shift_id, scheduled_in, scheduled_out, tolerance_minutes,
                 status, late_minutes, early_leave_minutes, is_incomplete, notes, correction_reason, created_by, updated_by
               ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::date,$9,$10,$11,$12,$13,0,0,FALSE,'',$14,$15,$15)
               ON CONFLICT (employee_pk, attendance_date) DO UPDATE
                 SET status = EXCLUDED.status,
                     correction_reason = EXCLUDED.correction_reason,
                     updated_by = EXCLUDED.updated_by,
                     updated_at = NOW()`,
              [
                id, pk, String(emp.employee_id), String(emp.full_name), String(emp.position || ''), String(emp.site || ''), empTeam,
                dt, shift.id, shift.checkInTime, shift.checkOutTime, shift.toleranceMinutes,
                d.status, d.reason || 'Input massal matriks', actor,
              ]
            );
            updatedCount += 1;
          }
        }

        await insertWfAuditInTx(client, {
          action: 'ATTENDANCE_BULK_SET',
          entityId: `bulk_${d.dates[0]}`,
          entityLabel: `${uniqueEmpPks.length} karyawan · ${d.dates.length} tanggal`,
          summary: `Input massal absensi -> ${d.status || 'KOSONG'}: ${updatedCount} disimpan, ${skippedCount} dilewati (overwrite=${d.overwriteExisting})`,
          actorName: actor,
          after: { status: d.status, updatedCount, skippedCount, dates: d.dates, overwriteExisting: d.overwriteExisting },
          reason: d.reason || undefined,
        });
        return { updatedCount, skippedCount };
      });
      await notifyWorkforceRevision(pool);
      res.json({ ok: true, ...summary });
    })
  );

  // 2. Attendance CRUD (legacy paginated list kept for compatibility)
  app.get(
    '/api/workforce/attendance',
    wrap(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const { pool } = await requireSuperAdmin(req);
      const from = isValidIsoDate(String(req.query.from || '')) ? String(req.query.from) : '';
      const to = isValidIsoDate(String(req.query.to || '')) ? String(req.query.to) : '';
      const team = normalizeOvertimeTeam(req.query.team);
      const status = String(req.query.status || '').trim().toUpperCase();
      const employeePk = String(req.query.employeePk || '').trim();
      const q = String(req.query.q || '').trim().toLowerCase();
      const page = Math.max(1, Number(req.query.page || 1) || 1);
      const limit = Math.max(10, Math.min(200, Number(req.query.limit || 25) || 25));

      const conds: string[] = [];
      const vals: unknown[] = [];
      if (from) { vals.push(from); conds.push(`attendance_date >= $${vals.length}::date`); }
      if (to) { vals.push(to); conds.push(`attendance_date <= $${vals.length}::date`); }
      if (team) { vals.push(team); conds.push(`team_snapshot = $${vals.length}`); }
      if (status && status !== 'ALL') { vals.push(status); conds.push(`status = $${vals.length}`); }
      if (employeePk && employeePk !== 'ALL') { vals.push(employeePk); conds.push(`employee_pk = $${vals.length}`); }
      if (q) {
        vals.push(`%${q}%`);
        conds.push(`(LOWER(employee_name_snapshot) LIKE $${vals.length} OR LOWER(employee_id_snapshot) LIKE $${vals.length})`);
      }
      const whereSql = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
      const countRes = await pool.query<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM attendance_records ${whereSql}`, vals);
      const totalItems = Number(countRes.rows[0]?.cnt || 0);
      const totalPages = Math.max(1, Math.ceil(totalItems / limit));
      const safePage = Math.min(page, totalPages);
      const rowsRes = await pool.query<Record<string, unknown>>(
        `SELECT * FROM attendance_records ${whereSql}
         ORDER BY attendance_date DESC, team_snapshot ASC, employee_name_snapshot ASC
         LIMIT $${vals.length + 1} OFFSET $${vals.length + 2}`,
        [...vals, limit, (safePage - 1) * limit]
      );
      res.json({ page: safePage, limit, totalItems, totalPages, items: rowsRes.rows.map(mapAttendance) });
    })
  );

  app.post(
    '/api/workforce/attendance',
    wrap(async (req, res) => {
      const { auth, pool, actor } = await requireSuperAdmin(req);
      const parsed = attendanceCreateSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Data absensi tidak valid.' });
        return;
      }
      const d = parsed.data;
      const item = await withSuperAdminTx(pool, auth.pinRole, async (client) => {
        await assertPeriodUnlocked(client, d.attendanceDate);
        const empRes = await client.query<Record<string, unknown>>(`SELECT * FROM employees WHERE id = $1 LIMIT 1`, [d.employeePk]);
        if (!empRes.rows.length) throw new AppHttpError(404, 'Karyawan tidak ditemukan di Master Employee.');
        const emp = empRes.rows[0];
        const empTeam = normalizeOvertimeTeam(emp.team) || 'A';
        const dup = await client.query(`SELECT id FROM attendance_records WHERE employee_pk = $1 AND attendance_date = $2::date LIMIT 1`, [d.employeePk, d.attendanceDate]);
        if (dup.rows.length) {
          throw new AppHttpError(409, `Absensi ${emp.full_name} tanggal ${d.attendanceDate} sudah ada. Gunakan fitur Edit/Koreksi.`);
        }

        const shift = await resolveShiftForEmployee(client, emp.shift_id ? String(emp.shift_id) : null, empTeam);
        const holidayCheck = await client.query(`SELECT 1 FROM workforce_holidays WHERE holiday_date = $1::date LIMIT 1`, [d.attendanceDate]);
        const isHoliday = holidayCheck.rows.length > 0;
        const checkIn = formatTimeHHMM(d.checkInTime);
        const checkOut = formatTimeHHMM(d.checkOutTime);
        const evalRes = evaluateAttendanceStatus({
          explicitStatus: d.status || (isHoliday ? 'LIBUR' : null),
          scheduledIn: shift.checkInTime,
          scheduledOut: shift.checkOutTime,
          toleranceMinutes: shift.toleranceMinutes,
          checkInTime: checkIn,
          checkOutTime: checkOut,
        });

        const id = `att_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
        const ins = await client.query<Record<string, unknown>>(
          `INSERT INTO attendance_records (
             id, employee_pk, employee_id_snapshot, employee_name_snapshot, position_snapshot, site_snapshot, team_snapshot,
             attendance_date, shift_id, scheduled_in, scheduled_out, tolerance_minutes,
             check_in_time, check_out_time, status, late_minutes, early_leave_minutes, is_incomplete,
             notes, created_by, updated_by
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::date,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$20)
           RETURNING *`,
          [
            id, String(emp.id), String(emp.employee_id), String(emp.full_name), String(emp.position || ''), String(emp.site || ''), empTeam,
            d.attendanceDate, shift.id, shift.checkInTime, shift.checkOutTime, shift.toleranceMinutes,
            checkIn, checkOut, evalRes.status, evalRes.lateMinutes, evalRes.earlyLeaveMinutes, evalRes.isIncomplete,
            d.notes, actor,
          ]
        );
        const dto = mapAttendance(ins.rows[0]);
        await insertWfAuditInTx(client, {
          action: 'ATTENDANCE_CREATE',
          entityId: dto.id,
          entityLabel: `${dto.employeeId} · ${dto.employeeName}`,
          summary: `Input absensi ${dto.attendanceDate}: ${dto.status} (${dto.checkInTime || '-'} / ${dto.checkOutTime || '-'})`,
          actorName: actor,
          after: dto,
        });
        return dto;
      });
      await notifyWorkforceRevision(pool);
      res.status(201).json({ ok: true, item });
    })
  );

  app.put(
    '/api/workforce/attendance/:id',
    wrap(async (req, res) => {
      const { auth, pool, actor } = await requireSuperAdmin(req);
      const parsed = attendanceUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Data koreksi tidak valid.' });
        return;
      }
      const d = parsed.data;
      const updated = await withSuperAdminTx(pool, auth.pinRole, async (client) => {
        const exRes = await client.query<Record<string, unknown>>(`SELECT * FROM attendance_records WHERE id = $1 FOR UPDATE`, [req.params.id]);
        if (!exRes.rows.length) throw new AppHttpError(404, 'Data absensi tidak ditemukan.');
        const before = mapAttendance(exRes.rows[0]);
        await assertPeriodUnlocked(client, before.attendanceDate);

        const nextIn = d.checkInTime !== undefined ? formatTimeHHMM(d.checkInTime) : before.checkInTime;
        const nextOut = d.checkOutTime !== undefined ? formatTimeHHMM(d.checkOutTime) : before.checkOutTime;
        const evalRes = evaluateAttendanceStatus({
          explicitStatus: d.status || null,
          scheduledIn: before.scheduledIn,
          scheduledOut: before.scheduledOut,
          toleranceMinutes: before.toleranceMinutes,
          checkInTime: nextIn,
          checkOutTime: nextOut,
        });
        const upd = await client.query<Record<string, unknown>>(
          `UPDATE attendance_records
           SET check_in_time = $1, check_out_time = $2, status = $3, late_minutes = $4, early_leave_minutes = $5,
               is_incomplete = $6, notes = $7, correction_reason = $8, updated_by = $9, updated_at = NOW()
           WHERE id = $10 RETURNING *`,
          [
            nextIn, nextOut, evalRes.status, evalRes.lateMinutes, evalRes.earlyLeaveMinutes,
            evalRes.isIncomplete, d.notes ?? before.notes, d.correctionReason, actor, before.id,
          ]
        );
        const dto = mapAttendance(upd.rows[0]);
        await insertWfAuditInTx(client, {
          action: 'ATTENDANCE_CORRECT',
          entityId: dto.id,
          entityLabel: `${dto.employeeId} · ${dto.employeeName}`,
          summary: `Koreksi absensi ${dto.attendanceDate}: ${before.status} -> ${dto.status} (${d.correctionReason})`,
          actorName: actor,
          before,
          after: dto,
          reason: d.correctionReason,
        });
        return dto;
      });
      await notifyWorkforceRevision(pool);
      res.json({ ok: true, item: updated });
    })
  );

  // 3. Unified Employee History (Drawer)
  app.get(
    '/api/workforce/employees/:id/history',
    wrap(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const { pool } = await requireSuperAdmin(req);
      const empRes = await pool.query<Record<string, unknown>>(`SELECT * FROM employees WHERE id = $1 LIMIT 1`, [req.params.id]);
      if (!empRes.rows.length) throw new AppHttpError(404, 'Karyawan tidak ditemukan.');
      const emp = empRes.rows[0];
      const [attRes, otRes, discRes] = await Promise.all([
        pool.query<Record<string, unknown>>(`SELECT * FROM attendance_records WHERE employee_pk = $1 ORDER BY attendance_date DESC LIMIT 60`, [req.params.id]),
        pool.query<Record<string, unknown>>(`SELECT * FROM overtime_entries WHERE employee_pk = $1 AND deleted_at IS NULL ORDER BY overtime_date DESC LIMIT 60`, [req.params.id]),
        pool.query<Record<string, unknown>>(`SELECT * FROM disciplinary_records WHERE employee_pk = $1 ORDER BY issued_date DESC LIMIT 30`, [req.params.id]),
      ]);
      res.json({
        employee: {
          id: String(emp.id),
          employeeId: String(emp.employee_id),
          fullName: String(emp.full_name),
          position: String(emp.position || ''),
          site: String(emp.site || ''),
          team: normalizeOvertimeTeam(emp.team) || 'A',
          status: String(emp.status || 'active'),
          shiftId: emp.shift_id ? String(emp.shift_id) : null,
        },
        attendance: attRes.rows.map(mapAttendance),
        overtime: otRes.rows.map((r) => ({
          id: String(r.id),
          overtimeDate: fmtDate(r.overtime_date),
          team: normalizeOvertimeTeam(r.team_snapshot) || 'A',
          hours: roundHours(r.hours),
          totalAmount: roundMoney(Number(r.total_amount || 0)),
          activity: String(r.activity || ''),
        })),
        discipline: discRes.rows.map(mapDiscipline),
      });
    })
  );

  // 4. Kedisiplinan & SP (Recommendations + Super Admin approved SP CRUD)
  app.get(
    '/api/workforce/discipline',
    wrap(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const { pool } = await requireSuperAdmin(req);
      const month = isValidYearMonth(String(req.query.month || '')) ? String(req.query.month) : getCurrentCutoffPeriodMonth();
      const bounds = getCutoffPeriodBounds(month);
      const [recs, recordsRes, polRes] = await Promise.all([
        computeDisciplineRecommendations(pool, month),
        pool.query<Record<string, unknown>>(`SELECT * FROM disciplinary_records ORDER BY issued_date DESC, created_at DESC LIMIT 100`),
        pool.query<Record<string, unknown>>(`SELECT * FROM workforce_policies WHERE id = 1`),
      ]);
      res.json({
        month,
        periodLabel: bounds.label,
        periodFrom: bounds.from,
        periodTo: bounds.to,
        policy: mapPolicy(polRes.rows[0]),
        recommendations: recs,
        records: recordsRes.rows.map(mapDiscipline),
      });
    })
  );

  app.post(
    '/api/workforce/discipline',
    wrap(async (req, res) => {
      const { auth, pool, actor } = await requireSuperAdmin(req);
      const parsed = disciplineCreateSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Data SP tidak valid.' });
        return;
      }
      const d = parsed.data;
      const item = await withSuperAdminTx(pool, auth.pinRole, async (client) => {
        const empRes = await client.query<Record<string, unknown>>(`SELECT * FROM employees WHERE id = $1 LIMIT 1`, [d.employeePk]);
        if (!empRes.rows.length) throw new AppHttpError(404, 'Karyawan tidak ditemukan.');
        const emp = empRes.rows[0];
        const polRes = await client.query<Record<string, unknown>>(`SELECT * FROM workforce_policies WHERE id = 1`);
        const policy = mapPolicy(polRes.rows[0]);
        const evalEnd = d.evaluationEndDate || addDaysToIso(d.issuedDate, policy.evaluationDays);
        const docNumber =
          d.docNumber ||
          `${d.stage}/${d.issuedDate.slice(0, 7).replace('-', '')}/${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
        const id = `sp_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
        const ins = await client.query<Record<string, unknown>>(
          `INSERT INTO disciplinary_records (
             id, doc_number, employee_pk, employee_id_snapshot, employee_name_snapshot, position_snapshot, site_snapshot, team_snapshot,
             stage, status, issued_date, evaluation_end_date, violation_count, reason, evidence_note,
             approved_by, approved_at, created_by, updated_by
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'ACTIVE',$10::date,$11::date,$12,$13,$14,$15,NOW(),$15,$15)
           RETURNING *`,
          [
            id, docNumber, String(emp.id), String(emp.employee_id), String(emp.full_name), String(emp.position || ''),
            String(emp.site || ''), normalizeOvertimeTeam(emp.team) || 'A',
            d.stage, d.issuedDate, evalEnd, d.violationCount, d.reason, d.evidenceNote, actor,
          ]
        );
        const dto = mapDiscipline(ins.rows[0]);
        await insertWfAuditInTx(client, {
          action: 'DISCIPLINE_ISSUE',
          entityId: dto.id,
          entityLabel: `${dto.docNumber} · ${dto.employeeName}`,
          summary: `Terbitkan ${dto.stage} untuk ${dto.employeeName} (${dto.docNumber}) — ${dto.reason}`,
          actorName: actor,
          after: dto,
          reason: dto.reason,
        });
        return dto;
      });
      await notifyWorkforceRevision(pool);
      res.status(201).json({ ok: true, item });
    })
  );

  app.put(
    '/api/workforce/discipline/:id',
    wrap(async (req, res) => {
      const { auth, pool, actor } = await requireSuperAdmin(req);
      const parsed = disciplineUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Perubahan SP tidak valid.' });
        return;
      }
      const d = parsed.data;
      const item = await withSuperAdminTx(pool, auth.pinRole, async (client) => {
        const exRes = await client.query<Record<string, unknown>>(`SELECT * FROM disciplinary_records WHERE id = $1 FOR UPDATE`, [req.params.id]);
        if (!exRes.rows.length) throw new AppHttpError(404, 'Dokumen SP tidak ditemukan.');
        const before = mapDiscipline(exRes.rows[0]);
        const upd = await client.query<Record<string, unknown>>(
          `UPDATE disciplinary_records
           SET status = $1, status_reason = $2, evidence_note = COALESCE($3, evidence_note), updated_by = $4, updated_at = NOW()
           WHERE id = $5 RETURNING *`,
          [d.status, d.statusReason, d.evidenceNote ?? null, actor, before.id]
        );
        const dto = mapDiscipline(upd.rows[0]);
        await insertWfAuditInTx(client, {
          action: d.status === 'CANCELLED' ? 'DISCIPLINE_CANCEL' : 'DISCIPLINE_UPDATE',
          entityId: dto.id,
          entityLabel: `${dto.docNumber} · ${dto.employeeName}`,
          summary: `Status ${dto.docNumber} ${before.status} -> ${dto.status} (${d.statusReason})`,
          actorName: actor,
          before,
          after: dto,
          reason: d.statusReason,
        });
        return dto;
      });
      await notifyWorkforceRevision(pool);
      res.json({ ok: true, item });
    })
  );

  // 5. Rekap & Laporan (4 tabs: attendance | overtime | discipline | sp)
  app.get(
    '/api/workforce/reports',
    wrap(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const { pool } = await requireSuperAdmin(req);
      const month = isValidYearMonth(String(req.query.month || '')) ? String(req.query.month) : getCurrentCutoffPeriodMonth();
      const bounds = getCutoffPeriodBounds(month);
      const from = isValidIsoDate(String(req.query.from || '')) ? String(req.query.from) : bounds.from;
      const to = isValidIsoDate(String(req.query.to || '')) ? String(req.query.to) : bounds.to;
      const team = normalizeOvertimeTeam(req.query.team);
      const type = String(req.query.type || 'attendance').toLowerCase();

      if (type === 'attendance') {
        const conds = ['attendance_date >= $1::date', 'attendance_date <= $2::date'];
        const vals: unknown[] = [from, to];
        if (team) { vals.push(team); conds.push(`team_snapshot = $${vals.length}`); }
        const r = await pool.query<Record<string, unknown>>(
          `SELECT employee_pk, MAX(employee_id_snapshot) AS emp_id, MAX(employee_name_snapshot) AS emp_name, team_snapshot AS team,
                  COUNT(*) FILTER (WHERE status IN ('HADIR','TERLAMBAT','KESIANGAN','PULANG_AWAL'))::int AS total_hadir,
                  COUNT(*) FILTER (WHERE late_minutes > 0 OR status IN ('TERLAMBAT','KESIANGAN'))::int AS total_terlambat,
                  COALESCE(SUM(late_minutes), 0)::int AS total_menit_terlambat,
                  COUNT(*) FILTER (WHERE status = 'IZIN')::int AS total_izin,
                  COUNT(*) FILTER (WHERE status = 'SAKIT')::int AS total_sakit,
                  COUNT(*) FILTER (WHERE status = 'CUTI')::int AS total_cuti,
                  COUNT(*) FILTER (WHERE status = 'ALPHA')::int AS total_alpha,
                  COUNT(*) FILTER (WHERE status = 'PULANG_AWAL' OR early_leave_minutes > 0)::int AS total_pulang_awal
           FROM attendance_records WHERE ${conds.join(' AND ')}
           GROUP BY employee_pk, team_snapshot
           ORDER BY team_snapshot ASC, MAX(employee_name_snapshot) ASC`,
          vals
        );
        res.json({ type, periodMonth: month, periodLabel: bounds.label, from, to, items: r.rows });
        return;
      }

      if (type === 'overtime') {
        const conds = ['deleted_at IS NULL', 'overtime_date >= $1::date', 'overtime_date <= $2::date'];
        const vals: unknown[] = [from, to];
        if (team) { vals.push(team); conds.push(`team_snapshot = $${vals.length}`); }
        const [empR, teamR] = await Promise.all([
          pool.query<Record<string, unknown>>(
            `SELECT employee_pk, MAX(employee_id_snapshot) AS emp_id, MAX(employee_name_snapshot) AS emp_name, team_snapshot AS team,
                    COUNT(*)::int AS total_trx, COALESCE(SUM(hours), 0)::numeric AS total_hours, COALESCE(SUM(total_amount), 0)::numeric AS total_amount
             FROM overtime_entries WHERE ${conds.join(' AND ')}
             GROUP BY employee_pk, team_snapshot ORDER BY total_hours DESC`,
            vals
          ),
          pool.query<Record<string, unknown>>(
            `SELECT team_snapshot AS team, COALESCE(SUM(hours), 0)::numeric AS total_hours, COALESCE(SUM(total_amount), 0)::numeric AS total_amount
             FROM overtime_entries WHERE ${conds.join(' AND ')} GROUP BY team_snapshot`,
            vals
          ),
        ]);
        res.json({ type, periodMonth: month, periodLabel: bounds.label, from, to, employees: empR.rows, teams: teamR.rows });
        return;
      }

      if (type === 'discipline') {
        const recs = await computeDisciplineRecommendations(pool, month);
        res.json({ type, periodMonth: month, periodLabel: bounds.label, from, to, items: team ? recs.filter((x) => x.team === team) : recs });
        return;
      }

      // type === 'sp'
      const conds = ['issued_date >= $1::date', 'issued_date <= $2::date'];
      const vals: unknown[] = [from, to];
      if (team) { vals.push(team); conds.push(`team_snapshot = $${vals.length}`); }
      const r = await pool.query<Record<string, unknown>>(
        `SELECT * FROM disciplinary_records WHERE ${conds.join(' AND ')} ORDER BY issued_date DESC`,
        vals
      );
      res.json({ type: 'sp', periodMonth: month, periodLabel: bounds.label, from, to, items: r.rows.map(mapDiscipline) });
    })
  );

  // 6. Workforce Settings (Shifts, Holidays, Policy, Monthly Locks)
  app.get(
    '/api/workforce/settings',
    wrap(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const { pool } = await requireSuperAdmin(req);
      const [shiftsRes, holRes, polRes, lockRes, histRes, otRateRes] = await Promise.all([
        pool.query<Record<string, unknown>>(`SELECT * FROM workforce_shifts ORDER BY is_default DESC, name ASC`),
        pool.query<Record<string, unknown>>(`SELECT holiday_date, description FROM workforce_holidays ORDER BY holiday_date DESC LIMIT 100`),
        pool.query<Record<string, unknown>>(`SELECT * FROM workforce_policies WHERE id = 1`),
        pool.query<Record<string, unknown>>(`SELECT * FROM workforce_period_locks ORDER BY period_month DESC LIMIT 24`),
        pool.query<Record<string, unknown>>(
          `SELECT id, entity_id, action, actor_name, summary, override_reason, timestamp_wib
           FROM audit_logs
           WHERE module = $1 AND action IN ('PERIOD_LOCK', 'PERIOD_UNLOCK')
           ORDER BY created_at DESC LIMIT 20`,
          [WORKFORCE_MODULE]
        ),
        pool.query<Record<string, unknown>>(`SELECT hourly_rate FROM overtime_settings WHERE id = 1`),
      ]);
      const shifts: WorkforceShiftDTO[] = shiftsRes.rows.map(mapShift);
      const holidays: WorkforceHolidayDTO[] = holRes.rows.map((r) => ({
        holidayDate: fmtDate(r.holiday_date),
        description: String(r.description || ''),
      }));
      const locks: WorkforcePeriodLockDTO[] = lockRes.rows.map((r) => ({
        periodMonth: String(r.period_month),
        isLocked: Boolean(r.is_locked),
        lockedBy: String(r.locked_by || ''),
        lockedAt: r.locked_at ? new Date(String(r.locked_at)).toISOString() : null,
        unlockReason: String(r.unlock_reason || ''),
      }));
      const periodHistory = histRes.rows.map((r) => ({
        id: String(r.id),
        periodMonth: String(r.entity_id || ''),
        action: String(r.action || ''),
        actorName: String(r.actor_name || ''),
        summary: String(r.summary || ''),
        reason: String(r.override_reason || ''),
        timestampWib: String(r.timestamp_wib || ''),
      }));
      res.json({
        shifts,
        holidays,
        policy: mapPolicy(polRes.rows[0]),
        locks,
        periodHistory,
        overtimeHourlyRate: Number(otRateRes.rows[0]?.hourly_rate || 15000),
      });
    })
  );

  app.post(
    '/api/workforce/shifts',
    wrap(async (req, res) => {
      const { auth, pool, actor } = await requireSuperAdmin(req);
      const parsed = shiftSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Jadwal kerja tidak valid.' });
        return;
      }
      const d = parsed.data;
      const item = await withSuperAdminTx(pool, auth.pinRole, async (client) => {
        const id = d.id || `shift_${Date.now().toString(36)}`;
        if (d.isDefault) {
          await client.query(`UPDATE workforce_shifts SET is_default = FALSE`);
        }
        const r = await client.query<Record<string, unknown>>(
          `INSERT INTO workforce_shifts (id, name, team, check_in_time, check_out_time, tolerance_minutes, is_default, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,NOW())
           ON CONFLICT (id) DO UPDATE
             SET name = EXCLUDED.name, team = EXCLUDED.team, check_in_time = EXCLUDED.check_in_time,
                 check_out_time = EXCLUDED.check_out_time, tolerance_minutes = EXCLUDED.tolerance_minutes,
                 is_default = EXCLUDED.is_default, updated_at = NOW()
           RETURNING *`,
          [id, d.name, d.team || null, d.checkInTime, d.checkOutTime, d.toleranceMinutes, d.isDefault]
        );
        const dto = mapShift(r.rows[0]);
        await insertWfAuditInTx(client, {
          action: 'SHIFT_SAVE',
          entityId: dto.id,
          entityLabel: dto.name,
          summary: `Simpan jadwal "${dto.name}" (${dto.checkInTime}-${dto.checkOutTime}, tol. ${dto.toleranceMinutes}m)`,
          actorName: actor,
          after: dto,
        });
        return dto;
      });
      res.json({ ok: true, item });
    })
  );

  app.post(
    '/api/workforce/holidays',
    wrap(async (req, res) => {
      const { auth, pool, actor } = await requireSuperAdmin(req);
      const dt = normalizeIsoDateInput(req.body?.holidayDate);
      const desc = String(req.body?.description || 'Hari Libur').trim().slice(0, 160);
      if (!dt) { res.status(400).json({ error: 'Tanggal libur tidak valid.' }); return; }
      await withSuperAdminTx(pool, auth.pinRole, async (client) => {
        await client.query(
          `INSERT INTO workforce_holidays (holiday_date, description, created_by)
           VALUES ($1::date, $2, $3)
           ON CONFLICT (holiday_date) DO UPDATE SET description = EXCLUDED.description`,
          [dt, desc, actor]
        );
        await insertWfAuditInTx(client, {
          action: 'HOLIDAY_SAVE',
          entityId: dt,
          entityLabel: dt,
          summary: `Simpan hari libur ${dt}: ${desc}`,
          actorName: actor,
        });
      });
      res.json({ ok: true });
    })
  );

  app.delete(
    '/api/workforce/holidays/:date',
    wrap(async (req, res) => {
      const { auth, pool, actor } = await requireSuperAdmin(req);
      const dt = normalizeIsoDateInput(req.params.date);
      if (!dt) { res.status(400).json({ error: 'Tanggal tidak valid.' }); return; }
      await withSuperAdminTx(pool, auth.pinRole, async (client) => {
        await client.query(`DELETE FROM workforce_holidays WHERE holiday_date = $1::date`, [dt]);
        await insertWfAuditInTx(client, {
          action: 'HOLIDAY_DELETE',
          entityId: dt,
          entityLabel: dt,
          summary: `Hapus hari libur ${dt}`,
          actorName: actor,
        });
      });
      res.json({ ok: true });
    })
  );

  app.put(
    '/api/workforce/policies',
    wrap(async (req, res) => {
      const { auth, pool, actor } = await requireSuperAdmin(req);
      const parsed = policySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Kebijakan tidak valid.' });
        return;
      }
      const d = parsed.data;
      const policy = await withSuperAdminTx(pool, auth.pinRole, async (client) => {
        const beforeRes = await client.query<Record<string, unknown>>(`SELECT * FROM workforce_policies WHERE id = 1`);
        const upd = await client.query<Record<string, unknown>>(
          `UPDATE workforce_policies
           SET late_warn_threshold = $1, late_verbal_threshold = $2, late_sp1_threshold = $3,
               evaluation_days = $4, high_ot_daily_hours = $5, high_ot_monthly_hours = $6,
               revision = revision + 1, updated_by = $7, updated_at = NOW()
           WHERE id = 1 RETURNING *`,
          [d.lateWarnThreshold, d.lateVerbalThreshold, d.lateSp1Threshold, d.evaluationDays, d.highOtDailyHours, d.highOtMonthlyHours, actor]
        );
        const after = mapPolicy(upd.rows[0]);
        await insertWfAuditInTx(client, {
          action: 'POLICY_UPDATE',
          entityId: 'workforce_policies',
          entityLabel: 'Kebijakan Workforce',
          summary: `Perbarui kebijakan keterlambatan & SP (warn ${d.lateWarnThreshold}, lisan ${d.lateVerbalThreshold}, SP1 ${d.lateSp1Threshold})`,
          actorName: actor,
          before: mapPolicy(beforeRes.rows[0]),
          after,
        });
        return after;
      });
      res.json({ ok: true, policy });
    })
  );

  app.post(
    '/api/workforce/periods/toggle',
    wrap(async (req, res) => {
      const { auth, pool, actor } = await requireSuperAdmin(req);
      const ym = String(req.body?.periodMonth || '').trim();
      const lock = Boolean(req.body?.lock);
      const reason = String(req.body?.reason || '').trim();
      if (!isValidYearMonth(ym)) { res.status(400).json({ error: 'Format periode harus YYYY-MM.' }); return; }
      if (!lock && reason.length < 3) { res.status(400).json({ error: 'Wajib isi alasan saat membuka kunci periode.' }); return; }
      const bounds = getCutoffPeriodBounds(ym);
      await withSuperAdminTx(pool, auth.pinRole, async (client) => {
        await client.query(
          `INSERT INTO workforce_period_locks (period_month, is_locked, locked_by, locked_at, unlock_reason, updated_at)
           VALUES ($1, $2, $3, $4, $5, NOW())
           ON CONFLICT (period_month) DO UPDATE
             SET is_locked = EXCLUDED.is_locked,
                 locked_by = EXCLUDED.locked_by,
                 locked_at = EXCLUDED.locked_at,
                 unlock_reason = EXCLUDED.unlock_reason,
                 updated_at = NOW()`,
          [ym, lock, actor, lock ? new Date() : null, lock ? '' : reason]
        );
        await insertWfAuditInTx(client, {
          action: lock ? 'PERIOD_LOCK' : 'PERIOD_UNLOCK',
          entityId: ym,
          entityLabel: `Periode Cut-Off ${bounds.label} (${bounds.rangeLabel})`,
          summary: lock
            ? `Tutup periode absensi & lembur ${bounds.label} (${bounds.rangeLabel})`
            : `Buka kembali periode ${bounds.label} (${bounds.rangeLabel}): ${reason}`,
          actorName: actor,
          reason: reason || undefined,
        });
      });
      await notifyWorkforceRevision(pool);
      res.json({ ok: true, periodMonth: ym, isLocked: lock });
    })
  );
}

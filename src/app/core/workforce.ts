import {
  formatMonthYearId,
  getCurrentWibIsoDate,
  isValidIsoDate,
  isValidYearMonth,
  type OvertimeTeam,
} from './overtime.ts';

const MON_SHORT_ID = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];

export interface CutoffPeriodBounds {
  periodMonth: string; // YYYY-MM (bulan tanggal akhir cut-off, mis. 2027-01 = 21 Des 2026 – 20 Jan 2027)
  from: string; // YYYY-MM-DD (tgl 21 bulan sebelumnya)
  to: string; // YYYY-MM-DD (tgl 20 bulan periode)
  dates: string[]; // urutan ISO date dari from s/d to
  label: string; // mis. "Januari 2027"
  rangeLabel: string; // mis. "21 Des 2026 – 20 Jan 2027"
}

export function shiftYearMonth(yearMonth: string, delta: number): string {
  const safe = isValidYearMonth(yearMonth) ? yearMonth : getCurrentWibIsoDate().slice(0, 7);
  const [y, m] = safe.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}`;
}

/**
 * Menentukan nama periode cut-off 21–20 dari sebuah tanggal kalender YYYY-MM-DD.
 * - Tgl 21–31 => masuk periode bulan berikutnya (contoh: 2026-12-21 => 2027-01)
 * - Tgl 1–20  => masuk periode bulan tersebut   (contoh: 2026-12-20 => 2026-12)
 */
export function getCutoffPeriodMonthForDate(isoDate: string): string {
  if (!isValidIsoDate(isoDate)) return getCurrentCutoffPeriodMonth();
  const ym = isoDate.slice(0, 7);
  const day = Number(isoDate.slice(8, 10));
  return day >= 21 ? shiftYearMonth(ym, 1) : ym;
}

/** Periode cut-off aktif berdasarkan tanggal hari ini di zona waktu Asia/Jakarta (WIB). */
export function getCurrentCutoffPeriodMonth(nowMs = Date.now()): string {
  const todayWib = getCurrentWibIsoDate(nowMs);
  return getCutoffPeriodMonthForDate(todayWib);
}

export function formatCutoffShortDate(isoDate: string): string {
  if (!isValidIsoDate(isoDate)) return isoDate;
  const m = Number(isoDate.slice(5, 7));
  const d = Number(isoDate.slice(8, 10));
  return `${d} ${MON_SHORT_ID[m - 1] || isoDate.slice(5, 7)}`;
}

export function formatCutoffRangeId(from: string, to: string): string {
  if (!isValidIsoDate(from) || !isValidIsoDate(to)) return `${from} – ${to}`;
  const fmt = (iso: string) => {
    const [y, m, d] = iso.split('-').map(Number);
    return `${d} ${MON_SHORT_ID[m - 1] || iso.slice(5, 7)} ${y}`;
  };
  return `${fmt(from)} – ${fmt(to)}`;
}

/**
 * Menghasilkan rentang tanggal cut-off 21–20 (UTC murni agar aman pergantian tahun & TZ):
 * - 2026-12 => 2026-11-21 s/d 2026-12-20
 * - 2027-01 => 2026-12-21 s/d 2027-01-20
 * - 2027-02 => 2027-01-21 s/d 2027-02-20
 */
export function getCutoffPeriodBounds(periodMonth: string): CutoffPeriodBounds {
  const safePeriod = isValidYearMonth(periodMonth) ? periodMonth : getCurrentCutoffPeriodMonth();
  const prevMonth = shiftYearMonth(safePeriod, -1);
  const from = `${prevMonth}-21`;
  const to = `${safePeriod}-20`;
  const dates: string[] = [];
  const [fy, fm, fd] = from.split('-').map(Number);
  const [ty, tm, td] = to.split('-').map(Number);
  const endMs = Date.UTC(ty, tm - 1, td);
  for (let ms = Date.UTC(fy, fm - 1, fd); ms <= endMs; ms += 86400000) {
    const dt = new Date(ms);
    dates.push(
      `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(
        dt.getUTCDate()
      ).padStart(2, '0')}`
    );
  }
  return {
    periodMonth: safePeriod,
    from,
    to,
    dates,
    label: formatMonthYearId(safePeriod),
    rangeLabel: formatCutoffRangeId(from, to),
  };
}

export type AttendanceStatus =
  | 'HADIR'
  | 'TERLAMBAT'
  | 'KESIANGAN'
  | 'IZIN'
  | 'SAKIT'
  | 'CUTI'
  | 'ALPHA'
  | 'PULANG_AWAL'
  | 'OFF'
  | 'LIBUR';

export const ATTENDANCE_STATUSES: readonly AttendanceStatus[] = [
  'HADIR',
  'TERLAMBAT',
  'KESIANGAN',
  'SAKIT',
  'IZIN',
  'CUTI',
  'ALPHA',
  'PULANG_AWAL',
  'OFF',
  'LIBUR',
] as const;

export const ATTENDANCE_STATUS_META: Record<
  AttendanceStatus,
  {
    code: string;
    label: string;
    badgeClass: string;
    cellClass: string;
    countsAsPresent: boolean;
    countsAsViolationBase: boolean;
  }
> = {
  HADIR: { code: 'H', label: 'Hadir', badgeClass: 'ot-status-ok', cellClass: 'mx-c-h', countsAsPresent: true, countsAsViolationBase: true },
  TERLAMBAT: { code: 'T', label: 'Terlambat', badgeClass: 'ot-status-warn', cellClass: 'mx-c-t', countsAsPresent: true, countsAsViolationBase: true },
  KESIANGAN: { code: 'K', label: 'Kesiangan', badgeClass: 'ot-status-warn', cellClass: 'mx-c-k', countsAsPresent: true, countsAsViolationBase: true },
  SAKIT: { code: 'S', label: 'Sakit', badgeClass: 'ot-status-info', cellClass: 'mx-c-s', countsAsPresent: false, countsAsViolationBase: false },
  IZIN: { code: 'I', label: 'Izin', badgeClass: 'ot-status-info', cellClass: 'mx-c-i', countsAsPresent: false, countsAsViolationBase: false },
  CUTI: { code: 'C', label: 'Cuti', badgeClass: 'ot-status-neutral', cellClass: 'mx-c-c', countsAsPresent: false, countsAsViolationBase: false },
  ALPHA: { code: 'A', label: 'Alpha', badgeClass: 'ot-status-err', cellClass: 'mx-c-a', countsAsPresent: false, countsAsViolationBase: true },
  PULANG_AWAL: { code: 'PA', label: 'Pulang Awal', badgeClass: 'ot-status-warn', cellClass: 'mx-c-pa', countsAsPresent: true, countsAsViolationBase: true },
  OFF: { code: 'OFF', label: 'Jadwal Libur', badgeClass: 'ot-status-neutral', cellClass: 'mx-c-off', countsAsPresent: false, countsAsViolationBase: false },
  LIBUR: { code: 'L', label: 'Libur Nasional', badgeClass: 'ot-status-neutral', cellClass: 'mx-c-l', countsAsPresent: false, countsAsViolationBase: false },
};

export interface MatrixCellDTO {
  id: string;
  status: AttendanceStatus;
  code: string;
  checkInTime: string | null;
  checkOutTime: string | null;
  lateMinutes: number;
  notes: string;
}

export interface MatrixEmployeeRowDTO {
  id: string;
  employeeId: string;
  fullName: string;
  team: OvertimeTeam;
  position: string;
  site: string;
  status: string;
  cells: Record<string, MatrixCellDTO>; // ISO date YYYY-MM-DD -> cell (mendukung cut-off 21–20 lintas bulan/tahun)
}

export interface AttendanceMatrixDTO {
  month: string; // periodMonth YYYY-MM (bulan tanggal akhir cut-off)
  periodLabel: string; // mis. "Januari 2027"
  from: string; // tgl 21 bulan sebelumnya
  to: string; // tgl 20 bulan periode
  dates: string[]; // urutan tanggal ISO cut-off
  daysInMonth: number; // jumlah hari dalam rentang cut-off (28–31)
  isLocked: boolean;
  lockInfo: WorkforcePeriodLockDTO | null;
  holidays: Array<{ holidayDate: string; description: string }>;
  filterOptions: { jobs: string[]; sites: string[] };
  rows: MatrixEmployeeRowDTO[];
}

export interface AttendanceRowTotals {
  H: number;
  T: number;
  K: number;
  S: number;
  I: number;
  C: number;
  A: number;
  PA: number;
  OFF: number;
  L: number;
  filled: number;
}

export function computeMatrixRowTotals(
  cells: Record<string | number, Pick<MatrixCellDTO, 'status'>>
): AttendanceRowTotals {
  const out: AttendanceRowTotals = { H: 0, T: 0, K: 0, S: 0, I: 0, C: 0, A: 0, PA: 0, OFF: 0, L: 0, filled: 0 };
  for (const cell of Object.values(cells || {})) {
    if (!cell?.status) continue;
    out.filled += 1;
    switch (cell.status) {
      case 'HADIR': out.H += 1; break;
      case 'TERLAMBAT': out.T += 1; break;
      case 'KESIANGAN': out.K += 1; break;
      case 'SAKIT': out.S += 1; break;
      case 'IZIN': out.I += 1; break;
      case 'CUTI': out.C += 1; break;
      case 'ALPHA': out.A += 1; break;
      case 'PULANG_AWAL': out.PA += 1; break;
      case 'OFF': out.OFF += 1; break;
      case 'LIBUR': out.L += 1; break;
    }
  }
  return out;
}

export type DisciplineStage =
  | 'PERINGATAN_AWAL'
  | 'TEGURAN_LISAN'
  | 'SP1'
  | 'SP2'
  | 'SP3';

export const DISCIPLINE_STAGES: readonly DisciplineStage[] = [
  'PERINGATAN_AWAL',
  'TEGURAN_LISAN',
  'SP1',
  'SP2',
  'SP3',
] as const;

export const DISCIPLINE_STAGE_META: Record<
  DisciplineStage,
  { label: string; rank: number; badgeClass: string }
> = {
  PERINGATAN_AWAL: { label: 'Peringatan Awal', rank: 1, badgeClass: 'ot-status-neutral' },
  TEGURAN_LISAN: { label: 'Teguran Lisan', rank: 2, badgeClass: 'ot-status-info' },
  SP1: { label: 'SP 1', rank: 3, badgeClass: 'ot-status-warn' },
  SP2: { label: 'SP 2', rank: 4, badgeClass: 'ot-status-warn' },
  SP3: { label: 'SP 3', rank: 5, badgeClass: 'ot-status-err' },
};

export type DisciplineStatus = 'ACTIVE' | 'EXPIRED' | 'CANCELLED';

export interface WorkforcePolicyDTO {
  lateWarnThreshold: number; // default 1
  lateVerbalThreshold: number; // default 2
  lateSp1Threshold: number; // default 3
  evaluationDays: number; // default 180
  highOtDailyHours: number; // default 4
  highOtMonthlyHours: number; // default 40
  revision: number;
  updatedBy: string;
  updatedAt: string;
}

export interface WorkforceShiftDTO {
  id: string;
  name: string;
  team: OvertimeTeam | null;
  checkInTime: string; // HH:MM
  checkOutTime: string; // HH:MM
  toleranceMinutes: number;
  isDefault: boolean;
}

export interface WorkforceHolidayDTO {
  holidayDate: string; // YYYY-MM-DD
  description: string;
}

export interface WorkforcePeriodLockDTO {
  periodMonth: string; // YYYY-MM
  isLocked: boolean;
  lockedBy: string;
  lockedAt: string | null;
  unlockReason: string;
}

export interface AttendanceRecordDTO {
  id: string;
  employeePk: string;
  employeeId: string;
  employeeName: string;
  position: string;
  site: string;
  team: OvertimeTeam;
  attendanceDate: string;
  shiftId: string | null;
  scheduledIn: string;
  scheduledOut: string;
  toleranceMinutes: number;
  checkInTime: string | null;
  checkOutTime: string | null;
  status: AttendanceStatus;
  lateMinutes: number;
  earlyLeaveMinutes: number;
  isIncomplete: boolean;
  notes: string;
  correctionReason: string;
  createdBy: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface DisciplineRecordDTO {
  id: string;
  docNumber: string;
  employeePk: string;
  employeeId: string;
  employeeName: string;
  position: string;
  site: string;
  team: OvertimeTeam;
  stage: DisciplineStage;
  status: DisciplineStatus;
  issuedDate: string;
  evaluationEndDate: string | null;
  violationCount: number;
  reason: string;
  evidenceNote: string;
  statusReason: string;
  approvedBy: string;
  approvedAt: string | null;
  createdBy: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface DisciplineRecommendationDTO {
  employeePk: string;
  employeeId: string;
  employeeName: string;
  team: OvertimeTeam;
  site: string;
  lateCount: number;
  totalLateMinutes: number;
  activeStage: DisciplineStage | null;
  recommendedStage: DisciplineStage;
  reasonSummary: string;
}

export const DEFAULT_WORKFORCE_POLICY: Omit<WorkforcePolicyDTO, 'revision' | 'updatedBy' | 'updatedAt'> = {
  lateWarnThreshold: 1,
  lateVerbalThreshold: 2,
  lateSp1Threshold: 3,
  evaluationDays: 180,
  highOtDailyHours: 4,
  highOtMonthlyHours: 40,
};

export function parseTimeToMinutes(value: string | null | undefined): number | null {
  if (!value) return null;
  const m = /^(\d{1,2}):(\d{2})/.exec(String(value).trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (!Number.isInteger(h) || !Number.isInteger(min) || h < 0 || h > 23 || min < 0 || min > 59) {
    return null;
  }
  return h * 60 + min;
}

export function formatTimeHHMM(value: string | null | undefined): string | null {
  const mins = parseTimeToMinutes(value);
  if (mins === null) return null;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/**
 * Lateness rule:
 *   Allowed time = scheduledIn + toleranceMinutes
 *   Example: scheduledIn 08:00, tolerance 5 min
 *     - 08:00 -> 0 min (on time)
 *     - 08:05 -> 0 min (still within tolerance)
 *     - 08:06 -> 1 min late
 *     - 08:15 -> 10 min late
 */
export function calculateLatenessMinutes(
  scheduledIn: string,
  toleranceMinutes: number,
  actualIn: string | null | undefined
): number {
  const sched = parseTimeToMinutes(scheduledIn);
  const act = parseTimeToMinutes(actualIn);
  if (sched === null || act === null) return 0;
  const tol = Math.max(0, Math.floor(Number(toleranceMinutes || 0)));
  const allowed = sched + tol;
  return act > allowed ? act - allowed : 0;
}

export function calculateEarlyDepartureMinutes(
  scheduledOut: string,
  actualOut: string | null | undefined
): number {
  const sched = parseTimeToMinutes(scheduledOut);
  const act = parseTimeToMinutes(actualOut);
  if (sched === null || act === null) return 0;
  return act < sched ? sched - act : 0;
}

export function evaluateAttendanceStatus(params: {
  explicitStatus?: AttendanceStatus | null;
  scheduledIn: string;
  scheduledOut: string;
  toleranceMinutes: number;
  checkInTime: string | null;
  checkOutTime: string | null;
}): {
  status: AttendanceStatus;
  lateMinutes: number;
  earlyLeaveMinutes: number;
  isIncomplete: boolean;
} {
  const nonWorkingStatuses: AttendanceStatus[] = ['IZIN', 'SAKIT', 'CUTI', 'OFF', 'LIBUR', 'ALPHA', 'KESIANGAN'];
  if (params.explicitStatus && nonWorkingStatuses.includes(params.explicitStatus)) {
    return {
      status: params.explicitStatus,
      lateMinutes: 0,
      earlyLeaveMinutes: 0,
      isIncomplete: false,
    };
  }

  const hasIn = Boolean(parseTimeToMinutes(params.checkInTime));
  const hasOut = Boolean(parseTimeToMinutes(params.checkOutTime));
  const lateMinutes = hasIn
    ? calculateLatenessMinutes(params.scheduledIn, params.toleranceMinutes, params.checkInTime)
    : 0;
  const earlyLeaveMinutes = hasOut
    ? calculateEarlyDepartureMinutes(params.scheduledOut, params.checkOutTime)
    : 0;
  const isIncomplete = (hasIn && !hasOut) || (!hasIn && hasOut);

  let status: AttendanceStatus = 'HADIR';
  if (lateMinutes > 0) status = 'TERLAMBAT';
  else if (earlyLeaveMinutes > 0) status = 'PULANG_AWAL';
  else if (params.explicitStatus === 'HADIR' || hasIn || hasOut) status = 'HADIR';

  return { status, lateMinutes, earlyLeaveMinutes, isIncomplete };
}

/**
 * Rule-based discipline recommendation (NEVER issues SP automatically — always requires Super Admin approval).
 */
export function recommendDisciplineStage(params: {
  lateCountInPeriod: number;
  lateCountAfterActiveSp: number;
  activeStage: DisciplineStage | null;
  policy: Pick<WorkforcePolicyDTO, 'lateWarnThreshold' | 'lateVerbalThreshold' | 'lateSp1Threshold'>;
}): DisciplineStage | null {
  if (params.activeStage === 'SP2' && params.lateCountAfterActiveSp > 0) {
    return 'SP3';
  }
  if (params.activeStage === 'SP1' && params.lateCountAfterActiveSp > 0) {
    return 'SP2';
  }
  if (params.activeStage === 'SP3') {
    return null;
  }
  if (params.lateCountInPeriod >= params.policy.lateSp1Threshold) {
    return params.activeStage === 'SP1' ? null : 'SP1';
  }
  if (params.lateCountInPeriod >= params.policy.lateVerbalThreshold) {
    return params.activeStage === 'TEGURAN_LISAN' || params.activeStage === 'SP1'
      ? null
      : 'TEGURAN_LISAN';
  }
  if (params.lateCountInPeriod >= params.policy.lateWarnThreshold) {
    return params.activeStage ? null : 'PERINGATAN_AWAL';
  }
  return null;
}

export function addDaysToIso(iso: string, days: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(
    dt.getUTCDate()
  ).padStart(2, '0')}`;
}

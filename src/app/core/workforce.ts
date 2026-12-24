import type { OvertimeTeam } from './overtime.ts';

export type AttendanceStatus =
  | 'HADIR'
  | 'TERLAMBAT'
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
  'IZIN',
  'SAKIT',
  'CUTI',
  'ALPHA',
  'PULANG_AWAL',
  'OFF',
  'LIBUR',
] as const;

export const ATTENDANCE_STATUS_META: Record<
  AttendanceStatus,
  { label: string; badgeClass: string; countsAsPresent: boolean; countsAsViolationBase: boolean }
> = {
  HADIR: { label: 'Hadir', badgeClass: 'ot-status-ok', countsAsPresent: true, countsAsViolationBase: true },
  TERLAMBAT: { label: 'Terlambat', badgeClass: 'ot-status-warn', countsAsPresent: true, countsAsViolationBase: true },
  PULANG_AWAL: { label: 'Pulang Awal', badgeClass: 'ot-status-warn', countsAsPresent: true, countsAsViolationBase: true },
  IZIN: { label: 'Izin', badgeClass: 'ot-status-info', countsAsPresent: false, countsAsViolationBase: false },
  SAKIT: { label: 'Sakit', badgeClass: 'ot-status-info', countsAsPresent: false, countsAsViolationBase: false },
  CUTI: { label: 'Cuti', badgeClass: 'ot-status-neutral', countsAsPresent: false, countsAsViolationBase: false },
  ALPHA: { label: 'Alpha', badgeClass: 'ot-status-err', countsAsPresent: false, countsAsViolationBase: true },
  OFF: { label: 'OFF', badgeClass: 'ot-status-neutral', countsAsPresent: false, countsAsViolationBase: false },
  LIBUR: { label: 'Libur', badgeClass: 'ot-status-neutral', countsAsPresent: false, countsAsViolationBase: false },
};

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
  const nonWorkingStatuses: AttendanceStatus[] = ['IZIN', 'SAKIT', 'CUTI', 'OFF', 'LIBUR', 'ALPHA'];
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

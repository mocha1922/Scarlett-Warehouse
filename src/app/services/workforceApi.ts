import type { OvertimeTeam } from '../core/overtime.ts';
import type {
  AttendanceMatrixDTO,
  AttendanceRecordDTO,
  AttendanceStatus,
  DisciplineRecommendationDTO,
  DisciplineRecordDTO,
  DisciplineStage,
  MatrixCellDTO,
  WorkforceHolidayDTO,
  WorkforcePeriodLockDTO,
  WorkforcePolicyDTO,
  WorkforceShiftDTO,
} from '../core/workforce.ts';
import { appState } from '../state/store.ts';

function buildHeaders(hasJsonBody = false): Record<string, string> {
  const headers: Record<string, string> = {};
  if (hasJsonBody) headers['Content-Type'] = 'application/json';
  if (appState.appAuthToken) headers['X-App-Auth'] = appState.appAuthToken;
  if (appState.pinSessionToken) headers['X-Pin-Token'] = appState.pinSessionToken;
  return headers;
}

async function reqJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'include',
    cache: 'no-store',
    ...init,
    headers: {
      ...buildHeaders(Boolean(init?.body)),
      ...((init?.headers as Record<string, string>) || {}),
    },
  });
  let body: any = null;
  try { body = await res.json(); } catch { body = null; }
  if (!res.ok) {
    const msg = (body && typeof body.error === 'string' && body.error.trim()) || `Permintaan gagal (HTTP ${res.status}).`;
    throw new Error(msg);
  }
  return body as T;
}

function qs(params: Record<string, string | number | undefined | null>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : '';
}

export interface WorkforceDashboardDTO {
  today: string;
  month: string;
  periodLabel: string;
  periodFrom: string;
  periodTo: string;
  isHolidayToday: boolean;
  summary: {
    totalActiveEmployees: number;
    presentToday: number;
    lateTodayCount: number;
    monthOvertimeHours: number;
  };
  monitoringToday: AttendanceRecordDTO[];
  attention: {
    lateToday: AttendanceRecordDTO[];
    potentialAlpha: Array<{ employeePk: string; employeeId: string; employeeName: string; team: OvertimeTeam }>;
    incompleteToday: AttendanceRecordDTO[];
    spRecommendations: DisciplineRecommendationDTO[];
    highOvertime: Array<{ employeeId: string; employeeName: string; team: OvertimeTeam; date: string; hours: number }>;
  };
  overtimeSummary: {
    totalHours: number;
    totalAmount: number;
    byTeam: Record<OvertimeTeam, { totalHours: number; totalAmount: number }>;
  };
}

export function fetchWorkforceDashboard(signal?: AbortSignal): Promise<WorkforceDashboardDTO> {
  return reqJson('/api/workforce/dashboard', { signal });
}

export function fetchAttendanceMatrix(
  params: { month: string; team?: string; job?: string; site?: string; q?: string; sortBy?: string; sortDir?: string },
  signal?: AbortSignal
): Promise<AttendanceMatrixDTO> {
  return reqJson('/api/workforce/attendance/matrix' + qs(params), { signal });
}

export function setAttendanceCell(payload: {
  employeePk: string;
  attendanceDate: string;
  status: AttendanceStatus | null;
  checkInTime?: string | null;
  checkOutTime?: string | null;
  notes?: string;
  reason?: string;
}): Promise<{ ok: boolean; cleared: boolean; cell: MatrixCellDTO | null }> {
  return reqJson('/api/workforce/attendance/cell', { method: 'POST', body: JSON.stringify(payload) });
}

export function bulkSetAttendance(payload: {
  employeePks: string[];
  dates: string[];
  status: AttendanceStatus | null;
  overwriteExisting: boolean;
  reason?: string;
}): Promise<{ ok: boolean; updatedCount: number; skippedCount: number }> {
  return reqJson('/api/workforce/attendance/bulk', { method: 'POST', body: JSON.stringify(payload) });
}

export function fetchAttendance(
  params: { from?: string; to?: string; team?: string; status?: string; q?: string; page?: number; limit?: number },
  signal?: AbortSignal
): Promise<{ page: number; limit: number; totalItems: number; totalPages: number; items: AttendanceRecordDTO[] }> {
  return reqJson('/api/workforce/attendance' + qs(params), { signal });
}

export function createAttendance(payload: {
  employeePk: string;
  attendanceDate: string;
  checkInTime?: string | null;
  checkOutTime?: string | null;
  status?: AttendanceStatus;
  notes?: string;
}): Promise<{ ok: boolean; item: AttendanceRecordDTO }> {
  return reqJson('/api/workforce/attendance', { method: 'POST', body: JSON.stringify(payload) });
}

export function correctAttendance(
  id: string,
  payload: {
    checkInTime?: string | null;
    checkOutTime?: string | null;
    status?: AttendanceStatus;
    notes?: string;
    correctionReason: string;
  }
): Promise<{ ok: boolean; item: AttendanceRecordDTO }> {
  return reqJson(`/api/workforce/attendance/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(payload) });
}

export function fetchEmployeeHistory(employeePk: string): Promise<{
  employee: { id: string; employeeId: string; fullName: string; position: string; site: string; team: OvertimeTeam; status: string };
  attendance: AttendanceRecordDTO[];
  overtime: Array<{ id: string; overtimeDate: string; team: OvertimeTeam; hours: number; totalAmount: number; activity: string }>;
  discipline: DisciplineRecordDTO[];
}> {
  return reqJson(`/api/workforce/employees/${encodeURIComponent(employeePk)}/history`);
}

export function fetchDiscipline(
  month: string,
  signal?: AbortSignal
): Promise<{
  month: string;
  policy: WorkforcePolicyDTO;
  recommendations: DisciplineRecommendationDTO[];
  records: DisciplineRecordDTO[];
}> {
  return reqJson('/api/workforce/discipline' + qs({ month }), { signal });
}

export function issueDiscipline(payload: {
  employeePk: string;
  stage: DisciplineStage;
  docNumber?: string;
  issuedDate: string;
  evaluationEndDate?: string | null;
  violationCount?: number;
  reason: string;
  evidenceNote?: string;
}): Promise<{ ok: boolean; item: DisciplineRecordDTO }> {
  return reqJson('/api/workforce/discipline', { method: 'POST', body: JSON.stringify(payload) });
}

export function updateDiscipline(
  id: string,
  payload: { status: 'ACTIVE' | 'EXPIRED' | 'CANCELLED'; statusReason: string; evidenceNote?: string }
): Promise<{ ok: boolean; item: DisciplineRecordDTO }> {
  return reqJson(`/api/workforce/discipline/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(payload) });
}

export function fetchWorkforceReport(
  params: { type: 'attendance' | 'overtime' | 'discipline' | 'sp'; month: string; from?: string; to?: string; team?: string },
  signal?: AbortSignal
): Promise<any> {
  return reqJson('/api/workforce/reports' + qs(params), { signal });
}

export interface WorkforcePeriodHistoryItemDTO {
  id: string;
  periodMonth: string;
  action: string;
  actorName: string;
  summary: string;
  reason: string;
  timestampWib: string;
}

export function fetchWorkforceSettings(signal?: AbortSignal): Promise<{
  shifts: WorkforceShiftDTO[];
  holidays: WorkforceHolidayDTO[];
  policy: WorkforcePolicyDTO;
  locks: WorkforcePeriodLockDTO[];
  periodHistory: WorkforcePeriodHistoryItemDTO[];
  overtimeHourlyRate: number;
}> {
  return reqJson('/api/workforce/settings', { signal });
}

export function saveWorkforceShift(payload: {
  id?: string;
  name: string;
  team?: OvertimeTeam | null;
  checkInTime: string;
  checkOutTime: string;
  toleranceMinutes: number;
  isDefault?: boolean;
}): Promise<{ ok: boolean; item: WorkforceShiftDTO }> {
  return reqJson('/api/workforce/shifts', { method: 'POST', body: JSON.stringify(payload) });
}

export function saveWorkforceHoliday(holidayDate: string, description: string): Promise<{ ok: boolean }> {
  return reqJson('/api/workforce/holidays', { method: 'POST', body: JSON.stringify({ holidayDate, description }) });
}

export function deleteWorkforceHoliday(date: string): Promise<{ ok: boolean }> {
  return reqJson(`/api/workforce/holidays/${encodeURIComponent(date)}`, { method: 'DELETE' });
}

export function saveWorkforcePolicies(payload: {
  lateWarnThreshold: number;
  lateVerbalThreshold: number;
  lateSp1Threshold: number;
  evaluationDays: number;
  highOtDailyHours: number;
  highOtMonthlyHours: number;
}): Promise<{ ok: boolean; policy: WorkforcePolicyDTO }> {
  return reqJson('/api/workforce/policies', { method: 'PUT', body: JSON.stringify(payload) });
}

export function toggleWorkforcePeriodLock(periodMonth: string, lock: boolean, reason?: string): Promise<{ ok: boolean; isLocked: boolean }> {
  return reqJson('/api/workforce/periods/toggle', { method: 'POST', body: JSON.stringify({ periodMonth, lock, reason: reason || '' }) });
}

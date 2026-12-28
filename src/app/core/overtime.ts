export type OvertimeTeam = 'A' | 'B' | 'C';

export type OvertimeStatus = 'DRAFT' | 'SUBMITTED' | 'APPROVED' | 'REJECTED' | 'LOCKED';

export const OVERTIME_TEAMS: readonly OvertimeTeam[] = ['A', 'B', 'C'] as const;

export const OVERTIME_STATUSES: readonly OvertimeStatus[] = [
  'DRAFT',
  'SUBMITTED',
  'APPROVED',
  'REJECTED',
  'LOCKED',
] as const;

export const DEFAULT_OVERTIME_RATE = 15000;
export const DEFAULT_OVERTIME_HALF_HOUR_RATE = 10000;

export const OVERTIME_ACTIVITY_PRESETS: readonly string[] = [
  'Bongkar muatan',
  'Perapihan free product',
  'Stock opname',
  'Picking dan packing',
  'Bongkar kiriman gudang',
  'Bantu operasional warehouse',
  'Aktivitas lainnya',
] as const;

export const OVERTIME_STATUS_META: Record<
  OvertimeStatus,
  { label: string; badgeClass: string; desc: string }
> = {
  DRAFT: {
    label: 'Draft',
    badgeClass: 'ot-status-neutral',
    desc: 'Tersimpan sebagai draft',
  },
  SUBMITTED: {
    label: 'Submitted',
    badgeClass: 'ot-status-info',
    desc: 'Menunggu persetujuan',
  },
  APPROVED: {
    label: 'Approved',
    badgeClass: 'ot-status-ok',
    desc: 'Disetujui Super Admin',
  },
  REJECTED: {
    label: 'Rejected',
    badgeClass: 'ot-status-err',
    desc: 'Ditolak — dapat diperbaiki',
  },
  LOCKED: {
    label: 'Locked',
    badgeClass: 'ot-status-warn',
    desc: 'Terkunci dari perubahan',
  },
};

export interface EmployeeDTO {
  id: string;
  employeeId: string;
  fullName: string;
  position: string;
  site: string;
  team: OvertimeTeam;
  userId: string | null;
  status: 'active' | 'inactive';
  createdBy: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface OvertimeEntryDTO {
  inputDone?: boolean;
  id: string;
  idempotencyKey: string | null;
  employeePk: string;
  employeeId: string;
  employeeName: string;
  position: string;
  site: string;
  team: OvertimeTeam;
  overtimeDate: string; // YYYY-MM-DD
  hours: number;
  ratePerHour: number;
  halfHourRate?: number;
  totalAmount: number;
  activity: string;
  notes: string;
  status: OvertimeStatus;
  rejectionReason: string;
  submittedAt: string | null;
  submittedBy: string;
  approvedAt: string | null;
  approvedBy: string;
  lockedAt: string | null;
  lockedBy: string;
  createdBy: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface OvertimeAccessDTO {
  allowed: true;
  role: 'super_admin';
  hourlyRate: number;
  halfHourRate?: number;
  revision: number;
  liveChannel: string | null;
  liveEnabled: boolean;
}

export interface OvertimeTeamSummary {
  team: OvertimeTeam;
  employeesCount: number;
  transactionsCount: number;
  totalHours: number;
  totalAmount: number;
}

export interface OvertimeDailyTrendPoint {
  date: string; // YYYY-MM-DD
  totalHours: number;
  totalAmount: number;
  transactionsCount: number;
}

export interface OvertimeTopEmployee {
  employeePk: string;
  employeeId: string;
  employeeName: string;
  team: OvertimeTeam;
  site: string;
  totalDays: number;
  totalHours: number;
  totalAmount: number;
}

export interface OvertimeDashboardDTO {
  revision: number;
  hourlyRate: number;
  halfHourRate?: number;
  from: string;
  to: string;
  totalEmployees: number;
  totalHours: number;
  totalAmount: number;
  totalTransactions: number;
  byTeam: Record<OvertimeTeam, OvertimeTeamSummary>;
  dailyTrend: OvertimeDailyTrendPoint[];
  topEmployees: OvertimeTopEmployee[];
  recentEntries: OvertimeEntryDTO[];
  sites: string[];
}

export interface OvertimeEmployeeRecapDTO {
  employeePk: string;
  employeeId: string;
  employeeName: string;
  position: string;
  site: string;
  team: OvertimeTeam;
  totalDays: number;
  totalTransactions: number;
  totalHours: number;
  totalAmount: number;
}

export interface OvertimeTeamRecapDTO {
  team: OvertimeTeam;
  employeesCount: number;
  transactionsCount: number;
  activeDaysCount: number;
  totalHours: number;
  totalAmount: number;
  avgHoursPerEmployee: number;
  costSharePct: number;
}

export interface MonthlyPivotEmployeeRow {
  employeePk: string;
  employeeId: string;
  employeeName: string;
  team: OvertimeTeam;
  position: string;
  site: string;
  dailyHours: Record<number, number>; // day 1..31 -> hours
  totalHours: number;
  totalAmount: number;
  entriesCount: number;
}

export interface MonthlyPivotTeamSummary {
  team: OvertimeTeam;
  employeesCount: number;
  totalHours: number;
  totalAmount: number;
  entriesCount: number;
}

export interface MonthlyPivotReport {
  month: string; // YYYY-MM
  daysInMonth: number;
  rows: MonthlyPivotEmployeeRow[];
  byTeam: Record<OvertimeTeam, MonthlyPivotTeamSummary>;
  grandTotalHours: number;
  grandTotalAmount: number;
  grandTotalEmployees: number;
  grandTotalEntries: number;
}

export function normalizeOvertimeTeam(value: unknown): OvertimeTeam | null {
  const s = String(value ?? '').trim().toUpperCase().replace(/^TIM\s+/i, '');
  if (s === 'A' || s === 'B' || s === 'C') return s;
  return null;
}

export function sanitizeTeamsList(raw: unknown): OvertimeTeam[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<OvertimeTeam>();
  for (const item of raw) {
    const t = normalizeOvertimeTeam(item);
    if (t) seen.add(t);
  }
  return OVERTIME_TEAMS.filter((t) => seen.has(t));
}

export function roundHours(value: unknown): number {
  const n = typeof value === 'string' ? Number(value.trim().replace(',', '.')) : Number(value);
  if (!Number.isFinite(n)) return NaN;
  return Math.round(n * 100) / 100;
}

export function roundMoney(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 100) / 100;
}

/**
 * Normalisasi durasi lembur berdasarkan interval 30 menit (floor / pembulatan ke bawah).
 * Sisa di bawah 30 menit (mis. 15 menit) TIDAK dihitung:
 * - 0,25 jam (15 mnt)   -> 0   jam (Rp0)
 * - 0,5  jam (30 mnt)   -> 0,5 jam (Rp10.000)
 * - 0,75 jam (45 mnt)   -> 0,5 jam (Rp10.000)
 * - 1,25 jam (1j 15m)   -> 1,0 jam (Rp15.000)
 * - 1,75 jam (1j 45m)   -> 1,5 jam (Rp25.000)
 * - 2,25 jam (2j 15m)   -> 2,0 jam (Rp30.000)
 * - 2,5  jam (2j 30m)   -> 2,5 jam (Rp40.000)
 */
export function normalizeOvertimeIntervalHours(hours: number): number {
  const h = roundHours(hours);
  if (!Number.isFinite(h) || h <= 0) return 0;
  const halfSteps = Math.floor(h * 2 + 1e-9);
  return halfSteps / 2;
}

/**
 * Perhitungan tarif lembur bertingkat:
 * - Interval 30 menit (sisa < 30 menit seperti 15 menit TIDAK dihitung)
 * - Setiap 1 jam penuh = ratePerHour (default Rp15.000)
 * - Sisa 30 menit (0,5 jam) = halfHourRate (default Rp10.000)
 * Tabel default:
 *   0,5 jam (30 mnt) = Rp10.000
 *   1,0 jam          = Rp15.000
 *   1,5 jam          = Rp25.000
 *   2,0 jam          = Rp30.000
 *   2,5 jam          = Rp40.000
 *   3,0 jam          = Rp45.000
 *   3,5 jam          = Rp55.000
 *   4,0 jam          = Rp60.000
 */
export function calculateOvertimeTotal(
  hours: number,
  ratePerHour: number = DEFAULT_OVERTIME_RATE,
  halfHourRate: number = DEFAULT_OVERTIME_HALF_HOUR_RATE
): number {
  const billableHours = normalizeOvertimeIntervalHours(hours);
  const r = Number(ratePerHour);
  const hr = Number(halfHourRate);
  if (billableHours <= 0 || !Number.isFinite(r) || r <= 0) return 0;
  const safeHalfRate = Number.isFinite(hr) && hr >= 0 ? hr : DEFAULT_OVERTIME_HALF_HOUR_RATE;
  const halfSteps = Math.round(billableHours * 2);
  const fullHours = Math.floor(halfSteps / 2);
  const hasHalfHour = halfSteps % 2 === 1;
  return roundMoney(fullHours * r + (hasHalfHour ? safeHalfRate : 0));
}

export function describeOvertimeRateBreakdown(
  hours: number,
  ratePerHour: number = DEFAULT_OVERTIME_RATE,
  halfHourRate: number = DEFAULT_OVERTIME_HALF_HOUR_RATE
): {
  actualHours: number;
  billableHours: number;
  rounded: boolean;
  fullHours: number;
  hasHalfHour: boolean;
  totalAmount: number;
  label: string;
} {
  const actual = roundHours(hours);
  const safeActual = Number.isFinite(actual) && actual > 0 ? actual : 0;
  const billableHours = normalizeOvertimeIntervalHours(safeActual);
  const halfSteps = Math.round(billableHours * 2);
  const fullHours = Math.floor(halfSteps / 2);
  const hasHalfHour = halfSteps % 2 === 1;
  const totalAmount = calculateOvertimeTotal(safeActual, ratePerHour, halfHourRate);
  const rounded = safeActual > 0 && Math.abs(billableHours - safeActual) > 1e-6;
  const parts: string[] = [];
  if (fullHours > 0) parts.push(`${fullHours} jam × ${formatRupiah(ratePerHour)}`);
  if (hasHalfHour) parts.push(`30 mnt × ${formatRupiah(halfHourRate)}`);
  const baseLabel = parts.length ? parts.join(' + ') : (safeActual > 0 ? 'Kurang dari 30 menit (tidak dihitung)' : '—');
  const label = rounded
    ? `Dihitung ${formatHours(billableHours)} jam (sisa < 30 mnt tidak dihitung) · ${baseLabel}`
    : baseLabel;
  return {
    actualHours: safeActual,
    billableHours,
    rounded,
    fullHours,
    hasHalfHour,
    totalAmount,
    label,
  };
}

export function formatRupiah(amount: unknown): string {
  const n = Number(amount || 0);
  if (!Number.isFinite(n)) return 'Rp0';
  const rounded = Math.round(n * 100) / 100;
  const hasDecimals = Math.abs(rounded - Math.round(rounded)) > 0.001;
  const formatted = Math.abs(rounded).toLocaleString('id-ID', {
    minimumFractionDigits: hasDecimals ? 2 : 0,
    maximumFractionDigits: hasDecimals ? 2 : 0,
  });
  return `${rounded < 0 ? '-' : ''}Rp${formatted}`;
}

export function formatRupiahCompact(amount: unknown): string {
  const n = Number(amount || 0);
  if (!Number.isFinite(n)) return 'Rp0';
  if (Math.abs(n) >= 1_000_000) {
    return `Rp${(n / 1_000_000).toLocaleString('id-ID', { maximumFractionDigits: 1 })}jt`;
  }
  if (Math.abs(n) >= 1_000) {
    return `Rp${(n / 1_000).toLocaleString('id-ID', { maximumFractionDigits: 0 })}rb`;
  }
  return formatRupiah(n);
}

export function formatHours(hours: unknown): string {
  const n = Number(hours || 0);
  if (!Number.isFinite(n)) return '0';
  const rounded = Math.round(n * 100) / 100;
  return rounded.toLocaleString('id-ID', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  });
}

export function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function normalizeIsoDateInput(value: unknown): string {
  const s = String(value ?? '').trim();
  if (isValidIsoDate(s)) return s;
  const dmy = /^(\d{2})[-/](\d{2})[-/](\d{4})$/.exec(s);
  if (dmy) {
    const iso = `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
    if (isValidIsoDate(iso)) return iso;
  }
  return '';
}

export function isValidYearMonth(value: string): boolean {
  if (!/^\d{4}-\d{2}$/.test(value)) return false;
  const [y, m] = value.split('-').map(Number);
  return y >= 2000 && y <= 2100 && m >= 1 && m <= 12;
}

export function getDaysInMonth(yearMonth: string): number {
  if (!isValidYearMonth(yearMonth)) return 31;
  const [y, m] = yearMonth.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

export function getCurrentWibIsoDate(nowMs = Date.now()): string {
  const d = new Date(nowMs + 7 * 3600 * 1000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(
    d.getUTCDate()
  ).padStart(2, '0')}`;
}

export function getCurrentWibYearMonth(nowMs = Date.now()): string {
  return getCurrentWibIsoDate(nowMs).slice(0, 7);
}

export function formatShortDateId(iso: string): string {
  if (!isValidIsoDate(iso)) return iso;
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
  const [y, m, d] = iso.split('-').map(Number);
  return `${d} ${months[m - 1]} ${y}`;
}

export function formatMonthYearId(ym: string): string {
  if (!isValidYearMonth(ym)) return ym;
  const months = [
    'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
    'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember',
  ];
  const [y, m] = ym.split('-').map(Number);
  return `${months[m - 1]} ${y}`;
}

export function computeDateRangePreset(
  preset: 'today' | 'week' | 'month',
  baseIso = getCurrentWibIsoDate()
): { from: string; to: string } {
  const [y, m, d] = baseIso.split('-').map(Number);
  if (preset === 'today') {
    return { from: baseIso, to: baseIso };
  }
  if (preset === 'week') {
    const dt = new Date(Date.UTC(y, m - 1, d));
    const dayOfWeek = dt.getUTCDay();
    const diffToMon = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
    const mon = new Date(Date.UTC(y, m - 1, d + diffToMon));
    const sun = new Date(Date.UTC(y, m - 1, d + diffToMon + 6));
    const fmt = (x: Date) =>
      `${x.getUTCFullYear()}-${String(x.getUTCMonth() + 1).padStart(2, '0')}-${String(
        x.getUTCDate()
      ).padStart(2, '0')}`;
    return { from: fmt(mon), to: fmt(sun) };
  }
  const ym = `${y}-${String(m).padStart(2, '0')}`;
  const lastDay = getDaysInMonth(ym);
  return {
    from: `${ym}-01`,
    to: `${ym}-${String(lastDay).padStart(2, '0')}`,
  };
}

export function buildMonthlyPivot(
  entries: ReadonlyArray<
    Pick<
      OvertimeEntryDTO,
      | 'employeePk'
      | 'employeeId'
      | 'employeeName'
      | 'team'
      | 'position'
      | 'site'
      | 'overtimeDate'
      | 'hours'
      | 'totalAmount'
    >
  >,
  month: string
): MonthlyPivotReport {
  const safeMonth = isValidYearMonth(month) ? month : getCurrentWibYearMonth();
  const daysInMonth = getDaysInMonth(safeMonth);
  const byEmployee = new Map<string, MonthlyPivotEmployeeRow>();

  const teamEmployees: Record<OvertimeTeam, Set<string>> = {
    A: new Set(),
    B: new Set(),
    C: new Set(),
  };

  const byTeam: Record<OvertimeTeam, MonthlyPivotTeamSummary> = {
    A: { team: 'A', employeesCount: 0, totalHours: 0, totalAmount: 0, entriesCount: 0 },
    B: { team: 'B', employeesCount: 0, totalHours: 0, totalAmount: 0, entriesCount: 0 },
    C: { team: 'C', employeesCount: 0, totalHours: 0, totalAmount: 0, entriesCount: 0 },
  };

  let grandTotalHours = 0;
  let grandTotalAmount = 0;
  let grandTotalEntries = 0;

  for (const entry of entries) {
    if (!String(entry.overtimeDate || '').startsWith(safeMonth + '-')) continue;
    const dayNum = Number(entry.overtimeDate.slice(8, 10));
    if (!Number.isInteger(dayNum) || dayNum < 1 || dayNum > daysInMonth) continue;

    const team: OvertimeTeam = normalizeOvertimeTeam(entry.team) || 'A';
    const empKey = `${entry.employeePk || entry.employeeId}::${team}`;
    const h = roundHours(entry.hours);
    const hrs = Number.isFinite(h) && h > 0 ? h : 0;
    const amt = roundMoney(Number(entry.totalAmount || 0));

    let row = byEmployee.get(empKey);
    if (!row) {
      row = {
        employeePk: entry.employeePk,
        employeeId: entry.employeeId,
        employeeName: entry.employeeName,
        team,
        position: entry.position,
        site: entry.site,
        dailyHours: {},
        totalHours: 0,
        totalAmount: 0,
        entriesCount: 0,
      };
      byEmployee.set(empKey, row);
    }

    row.dailyHours[dayNum] = roundHours((row.dailyHours[dayNum] || 0) + hrs);
    row.totalHours = roundHours(row.totalHours + hrs);
    row.totalAmount = roundMoney(row.totalAmount + amt);
    row.entriesCount += 1;

    teamEmployees[team].add(entry.employeePk || entry.employeeId);
    byTeam[team].totalHours = roundHours(byTeam[team].totalHours + hrs);
    byTeam[team].totalAmount = roundMoney(byTeam[team].totalAmount + amt);
    byTeam[team].entriesCount += 1;

    grandTotalHours = roundHours(grandTotalHours + hrs);
    grandTotalAmount = roundMoney(grandTotalAmount + amt);
    grandTotalEntries += 1;
  }

  for (const t of OVERTIME_TEAMS) {
    byTeam[t].employeesCount = teamEmployees[t].size;
  }

  const rows = Array.from(byEmployee.values()).sort((a, b) => {
    if (a.team !== b.team) return a.team.localeCompare(b.team);
    return a.employeeName.localeCompare(b.employeeName, 'id');
  });

  const uniqueEmpSet = new Set<string>();
  for (const r of rows) uniqueEmpSet.add(r.employeePk || r.employeeId);

  return {
    month: safeMonth,
    daysInMonth,
    rows,
    byTeam,
    grandTotalHours,
    grandTotalAmount,
    grandTotalEmployees: uniqueEmpSet.size,
    grandTotalEntries,
  };
}

export function csvSafeCell(v: unknown): string {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

export function normalizeEmployeeCode(value: unknown): string {
  return String(value ?? '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '');
}

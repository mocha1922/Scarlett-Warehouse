import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_OVERTIME_HALF_HOUR_RATE,
  DEFAULT_OVERTIME_RATE,
  buildMonthlyPivot,
  calculateOvertimeTotal,
  computeDateRangePreset,
  csvSafeCell,
  describeOvertimeRateBreakdown,
  formatHours,
  formatMonthYearId,
  formatRupiah,
  formatRupiahCompact,
  formatShortDateId,
  normalizeIsoDateInput,
  normalizeOvertimeIntervalHours,
  normalizeOvertimeTeam,
  roundHours,
  sanitizeTeamsList,
} from '../src/app/core/overtime.ts';

test('tiered overtime rate table matches specification exactly', () => {
  assert.equal(DEFAULT_OVERTIME_RATE, 15000);
  assert.equal(DEFAULT_OVERTIME_HALF_HOUR_RATE, 10000);
  assert.equal(calculateOvertimeTotal(0.5, 15000, 10000), 10000);
  assert.equal(calculateOvertimeTotal(1, 15000, 10000), 15000);
  assert.equal(calculateOvertimeTotal(1.5, 15000, 10000), 25000);
  assert.equal(calculateOvertimeTotal(2, 15000, 10000), 30000);
  assert.equal(calculateOvertimeTotal(2.5, 15000, 10000), 40000);
  assert.equal(calculateOvertimeTotal(3, 15000, 10000), 45000);
  assert.equal(calculateOvertimeTotal(3.5, 15000, 10000), 55000);
  assert.equal(calculateOvertimeTotal(4, 15000, 10000), 60000);
  assert.equal(calculateOvertimeTotal(5, 15000, 10000), 75000);
  assert.equal(calculateOvertimeTotal(8, 15000, 10000), 120000);
});

test('non-standard durations floor cleanly to 30-minute intervals (15m remainder ignored)', () => {
  assert.equal(normalizeOvertimeIntervalHours(0), 0);
  assert.equal(normalizeOvertimeIntervalHours(-2), 0);
  assert.equal(normalizeOvertimeIntervalHours(Number.NaN), 0);
  assert.equal(normalizeOvertimeIntervalHours(0.25), 0);
  assert.equal(calculateOvertimeTotal(0.25, 15000, 10000), 0);
  assert.equal(normalizeOvertimeIntervalHours(0.75), 0.5);
  assert.equal(calculateOvertimeTotal(0.75, 15000, 10000), 10000);
  // Official rule examples:
  // 1 jam 15 menit (1.25) -> 1 jam = Rp15.000
  assert.equal(normalizeOvertimeIntervalHours(1.25), 1);
  assert.equal(calculateOvertimeTotal(1.25, 15000, 10000), 15000);
  // 1 jam 45 menit (1.75) -> 1,5 jam = Rp25.000
  assert.equal(normalizeOvertimeIntervalHours(1.75), 1.5);
  assert.equal(calculateOvertimeTotal(1.75, 15000, 10000), 25000);
  // 2 jam 15 menit (2.25) -> 2 jam = Rp30.000
  assert.equal(normalizeOvertimeIntervalHours(2.25), 2);
  assert.equal(calculateOvertimeTotal(2.25, 15000, 10000), 30000);
  // 2 jam 30 menit (2.5) -> 2,5 jam = Rp40.000
  assert.equal(normalizeOvertimeIntervalHours(2.5), 2.5);
  assert.equal(calculateOvertimeTotal(2.5, 15000, 10000), 40000);
  assert.equal(calculateOvertimeTotal(0, 15000, 10000), 0);
  assert.equal(calculateOvertimeTotal(-1, 15000, 10000), 0);

  const bd = describeOvertimeRateBreakdown(1.25, 15000, 10000);
  assert.equal(bd.rounded, true);
  assert.equal(bd.billableHours, 1);
  assert.equal(bd.totalAmount, 15000);
});

test('historical transaction rate is preserved when rate changes', () => {
  const oldTxTotal = calculateOvertimeTotal(2.5, 15000, 10000);
  const newTxTotal = calculateOvertimeTotal(2.5, 20000, 12000);
  assert.equal(oldTxTotal, 40000);
  assert.equal(newTxTotal, 52000);
  const report = buildMonthlyPivot(
    [
      {
        employeePk: 'emp_1',
        employeeId: 'EMP001',
        employeeName: 'Budi',
        team: 'A',
        position: 'Operator',
        site: 'GP1',
        overtimeDate: '2026-12-05',
        hours: 2.5,
        totalAmount: oldTxTotal,
      },
      {
        employeePk: 'emp_1',
        employeeId: 'EMP001',
        employeeName: 'Budi',
        team: 'A',
        position: 'Operator',
        site: 'GP1',
        overtimeDate: '2026-12-10',
        hours: 2.5,
        totalAmount: newTxTotal,
      },
    ],
    '2026-12'
  );
  assert.equal(report.grandTotalHours, 5);
  assert.equal(report.grandTotalAmount, 92000);
});

test('monthly pivot separates teams and preserves employee history after team transfer', () => {
  const report = buildMonthlyPivot(
    [
      {
        employeePk: 'emp_1',
        employeeId: 'EMP001',
        employeeName: 'Andi',
        team: 'A',
        position: 'Picker',
        site: 'GP1',
        overtimeDate: '2026-12-02',
        hours: 2,
        totalAmount: 30000,
      },
      {
        employeePk: 'emp_1',
        employeeId: 'EMP001',
        employeeName: 'Andi',
        team: 'B',
        position: 'Picker',
        site: 'GP1',
        overtimeDate: '2026-12-15',
        hours: 3.5,
        totalAmount: 52500,
      },
      {
        employeePk: 'emp_2',
        employeeId: 'EMP002',
        employeeName: 'Siti',
        team: 'C',
        position: 'Packer',
        site: 'GB1',
        overtimeDate: '2026-12-15',
        hours: 1.5,
        totalAmount: 22500,
      },
      {
        employeePk: 'emp_2',
        employeeId: 'EMP002',
        employeeName: 'Siti',
        team: 'C',
        position: 'Packer',
        site: 'GB1',
        overtimeDate: '2026-11-30',
        hours: 4,
        totalAmount: 60000,
      },
    ],
    '2026-12'
  );

  assert.equal(report.daysInMonth, 31);
  assert.equal(report.rows.length, 3);
  assert.equal(report.grandTotalEmployees, 2);
  assert.equal(report.grandTotalEntries, 3);
  assert.equal(report.grandTotalHours, 7);
  assert.equal(report.grandTotalAmount, 105000);
  assert.equal(report.byTeam.A.totalHours, 2);
  assert.equal(report.byTeam.B.totalHours, 3.5);
  assert.equal(report.byTeam.C.totalHours, 1.5);
});

test('formatting helpers, team normalization, date presets, and csv safety', () => {
  assert.equal(normalizeOvertimeTeam('tim a'), 'A');
  assert.equal(normalizeOvertimeTeam('B'), 'B');
  assert.equal(normalizeOvertimeTeam('D'), null);
  assert.deepEqual(sanitizeTeamsList(['c', 'A', 'x', 'a']), ['A', 'C']);

  assert.equal(roundHours('2,5'), 2.5);
  assert.equal(roundHours('0.5'), 0.5);
  assert.equal(formatRupiah(37500), 'Rp37.500');
  assert.equal(formatRupiahCompact(1500000), 'Rp1,5jt');
  assert.equal(formatRupiahCompact(45000), 'Rp45rb');
  assert.equal(formatHours(2.5), '2,5');
  assert.equal(formatShortDateId('2026-12-24'), '24 Des 2026');
  assert.equal(formatMonthYearId('2026-12'), 'Desember 2026');

  const today = computeDateRangePreset('today', '2026-12-24');
  assert.deepEqual(today, { from: '2026-12-24', to: '2026-12-24' });
  const week = computeDateRangePreset('week', '2026-12-24');
  assert.deepEqual(week, { from: '2026-12-21', to: '2026-12-27' });
  const month = computeDateRangePreset('month', '2026-02-10');
  assert.deepEqual(month, { from: '2026-02-01', to: '2026-02-28' });

  assert.equal(csvSafeCell('=SUM(A1:A2)'), "'=SUM(A1:A2)");
  assert.equal(csvSafeCell('Bongkar, muatan'), '"Bongkar, muatan"');
});

test('dummy payload 80000637 AGUNG ANGGORO normalizes date and comma decimal hours accurately', () => {
  const isoDate = normalizeIsoDateInput('24-12-2026');
  assert.equal(isoDate, '2026-12-24');
  assert.equal(normalizeIsoDateInput('2026-12-24'), '2026-12-24');
  assert.equal(normalizeIsoDateInput('31-02-2026'), '');

  const hours = roundHours('2,5');
  assert.equal(hours, 2.5);
  const total = calculateOvertimeTotal(hours, 15000);
  assert.equal(total, 40000);
  assert.equal(formatRupiah(total), 'Rp40.000');

  const pivot = buildMonthlyPivot(
    [
      {
        employeePk: 'emp_80000637',
        employeeId: '80000637',
        employeeName: 'AGUNG ANGGORO',
        team: 'A',
        position: 'Stockkeeper',
        site: 'GP1',
        overtimeDate: isoDate,
        hours,
        totalAmount: total,
      },
    ],
    '2026-12'
  );
  assert.equal(pivot.grandTotalEmployees, 1);
  assert.equal(pivot.grandTotalHours, 2.5);
  assert.equal(pivot.grandTotalAmount, 40000);
  assert.equal(pivot.rows[0].dailyHours[24], 2.5);
});

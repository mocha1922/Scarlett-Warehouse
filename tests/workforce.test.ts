import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_WORKFORCE_POLICY,
  calculateEarlyDepartureMinutes,
  calculateLatenessMinutes,
  computeMatrixRowTotals,
  evaluateAttendanceStatus,
  formatTimeHHMM,
  getCurrentCutoffPeriodMonth,
  getCutoffPeriodBounds,
  getCutoffPeriodMonthForDate,
  recommendDisciplineStage,
} from '../src/app/core/workforce.ts';

test('lateness calculation matches tolerance examples precisely', () => {
  assert.equal(calculateLatenessMinutes('08:00', 5, '08:00'), 0);
  assert.equal(calculateLatenessMinutes('08:00', 5, '08:05'), 0);
  assert.equal(calculateLatenessMinutes('08:00', 5, '08:06'), 1);
  assert.equal(calculateLatenessMinutes('08:00', 5, '08:15'), 10);
  assert.equal(calculateLatenessMinutes('08:00', 5, '07:55'), 0);
  assert.equal(formatTimeHHMM('8:05'), '08:05');
});

test('attendance evaluation flags incomplete, early departure, and skips OFF/LIBUR/CUTI', () => {
  const onTime = evaluateAttendanceStatus({
    scheduledIn: '08:00',
    scheduledOut: '17:00',
    toleranceMinutes: 5,
    checkInTime: '08:04',
    checkOutTime: '17:05',
  });
  assert.equal(onTime.status, 'HADIR');
  assert.equal(onTime.lateMinutes, 0);
  assert.equal(onTime.isIncomplete, false);

  const missingOut = evaluateAttendanceStatus({
    scheduledIn: '08:00',
    scheduledOut: '17:00',
    toleranceMinutes: 5,
    checkInTime: '08:10',
    checkOutTime: null,
  });
  assert.equal(missingOut.status, 'TERLAMBAT');
  assert.equal(missingOut.lateMinutes, 5);
  assert.equal(missingOut.isIncomplete, true);

  const early = evaluateAttendanceStatus({
    scheduledIn: '08:00',
    scheduledOut: '17:00',
    toleranceMinutes: 5,
    checkInTime: '07:58',
    checkOutTime: '16:30',
  });
  assert.equal(early.status, 'PULANG_AWAL');
  assert.equal(calculateEarlyDepartureMinutes('17:00', '16:30'), 30);

  const offDay = evaluateAttendanceStatus({
    explicitStatus: 'OFF',
    scheduledIn: '08:00',
    scheduledOut: '17:00',
    toleranceMinutes: 5,
    checkInTime: '09:00',
    checkOutTime: null,
  });
  assert.equal(offDay.status, 'OFF');
  assert.equal(offDay.lateMinutes, 0);
  assert.equal(offDay.isIncomplete, false);
});

test('discipline recommendation ladder follows policy thresholds without auto-issuing', () => {
  assert.equal(
    recommendDisciplineStage({
      lateCountInPeriod: 1,
      lateCountAfterActiveSp: 0,
      activeStage: null,
      policy: DEFAULT_WORKFORCE_POLICY,
    }),
    'PERINGATAN_AWAL'
  );
  assert.equal(
    recommendDisciplineStage({
      lateCountInPeriod: 2,
      lateCountAfterActiveSp: 0,
      activeStage: null,
      policy: DEFAULT_WORKFORCE_POLICY,
    }),
    'TEGURAN_LISAN'
  );
  assert.equal(
    recommendDisciplineStage({
      lateCountInPeriod: 3,
      lateCountAfterActiveSp: 0,
      activeStage: null,
      policy: DEFAULT_WORKFORCE_POLICY,
    }),
    'SP1'
  );
  assert.equal(
    recommendDisciplineStage({
      lateCountInPeriod: 4,
      lateCountAfterActiveSp: 1,
      activeStage: 'SP1',
      policy: DEFAULT_WORKFORCE_POLICY,
    }),
    'SP2'
  );
  assert.equal(
    recommendDisciplineStage({
      lateCountInPeriod: 5,
      lateCountAfterActiveSp: 1,
      activeStage: 'SP2',
      policy: DEFAULT_WORKFORCE_POLICY,
    }),
    'SP3'
  );
});

test('matrix monthly totals include KESIANGAN and never count OFF/LIBUR as Alpha', () => {
  const totals = computeMatrixRowTotals({
    '2026-12-21': { status: 'HADIR' },
    '2026-12-22': { status: 'TERLAMBAT' },
    '2026-12-23': { status: 'KESIANGAN' },
    '2026-12-24': { status: 'SAKIT' },
    '2026-12-25': { status: 'IZIN' },
    '2026-12-26': { status: 'CUTI' },
    '2026-12-27': { status: 'PULANG_AWAL' },
    '2026-12-28': { status: 'OFF' },
    '2027-01-01': { status: 'LIBUR' },
  });
  assert.equal(totals.H, 1);
  assert.equal(totals.T, 1);
  assert.equal(totals.K, 1);
  assert.equal(totals.S, 1);
  assert.equal(totals.I, 1);
  assert.equal(totals.C, 1);
  assert.equal(totals.PA, 1);
  assert.equal(totals.OFF, 1);
  assert.equal(totals.L, 1);
  assert.equal(totals.A, 0);
  assert.equal(totals.filled, 9);
});

test('cut-off 21-20 period bounds handle year rollover and WIB active period accurately', () => {
  const dec = getCutoffPeriodBounds('2026-12');
  assert.equal(dec.from, '2026-11-21');
  assert.equal(dec.to, '2026-12-20');
  assert.equal(dec.label, 'Desember 2026');
  assert.equal(dec.dates.length, 30);

  const jan = getCutoffPeriodBounds('2027-01');
  assert.equal(jan.from, '2026-12-21');
  assert.equal(jan.to, '2027-01-20');
  assert.equal(jan.label, 'Januari 2027');
  assert.equal(jan.dates[0], '2026-12-21');
  assert.equal(jan.dates[jan.dates.length - 1], '2027-01-20');
  assert.equal(jan.dates.length, 31);

  const feb = getCutoffPeriodBounds('2027-02');
  assert.equal(feb.from, '2027-01-21');
  assert.equal(feb.to, '2027-02-20');
  assert.equal(feb.label, 'Februari 2027');
  assert.equal(feb.dates.length, 31);

  assert.equal(getCutoffPeriodMonthForDate('2026-12-20'), '2026-12');
  assert.equal(getCutoffPeriodMonthForDate('2026-12-21'), '2027-01');
  assert.equal(getCutoffPeriodMonthForDate('2027-01-20'), '2027-01');
  assert.equal(getCutoffPeriodMonthForDate('2027-01-21'), '2027-02');

  // 2026-12-24 09:00 UTC = 2026-12-24 16:00 WIB => periode Januari 2027
  assert.equal(getCurrentCutoffPeriodMonth(Date.UTC(2026, 11, 24, 9, 0, 0)), '2027-01');
  // 2026-12-20 16:59 UTC = 2026-12-20 23:59 WIB => masih Desember 2026
  assert.equal(getCurrentCutoffPeriodMonth(Date.UTC(2026, 11, 20, 16, 59, 0)), '2026-12');
  // 2026-12-20 17:00 UTC = 2026-12-21 00:00 WIB => sudah masuk Januari 2027!
  assert.equal(getCurrentCutoffPeriodMonth(Date.UTC(2026, 11, 20, 17, 0, 0)), '2027-01');
});

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_WORKFORCE_POLICY,
  calculateEarlyDepartureMinutes,
  calculateLatenessMinutes,
  computeMatrixRowTotals,
  evaluateAttendanceStatus,
  formatTimeHHMM,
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
    1: { status: 'HADIR' },
    2: { status: 'TERLAMBAT' },
    3: { status: 'KESIANGAN' },
    4: { status: 'SAKIT' },
    5: { status: 'IZIN' },
    6: { status: 'CUTI' },
    7: { status: 'PULANG_AWAL' },
    8: { status: 'OFF' },
    9: { status: 'LIBUR' },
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

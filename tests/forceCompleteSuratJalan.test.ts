import assert from 'node:assert/strict';
import test from 'node:test';
import { datedKey } from '../src/app/core/documentDates.ts';
import {
  executeForceCompleteSuratJalan,
  inspectSuratJalanForForceComplete,
} from '../src/app/core/forceCompleteSuratJalan.ts';
import { buildVehicleArrivals } from '../src/app/core/vehicleArrival.ts';

function makeBaseWh() {
  return {
    inboundRegister: [
      {
        id: 'reg_1',
        arrivalId: 'arr_old_1',
        sjNumber: 'SJ-OLD-001',
        poNumber: 'PO-04376',
        noDoc: 'SJ-OLD-001',
        po_delivery_number: 'PO-04376',
        tgl: '2026-10-15',
        supplier: 'OPTO LUMBUNG SEJAHTERA',
        vehicle_plate_number: 'B 1001 AAA',
        noPlat: 'B 1001 AAA',
        driver_name: 'Budi',
        driver: 'Budi',
        sku: 'SCR-001',
        barcode: '8997236000001',
        nama: 'Scarlett Body Lotion',
        qty: 100,
      },
      {
        id: 'reg_2',
        arrivalId: 'arr_old_1',
        sjNumber: 'SJ-OLD-001',
        poNumber: 'PO-04377',
        noDoc: 'SJ-OLD-001',
        po_delivery_number: 'PO-04377',
        tgl: '2026-10-15',
        supplier: 'OPTO LUMBUNG SEJAHTERA',
        vehicle_plate_number: 'B 1001 AAA',
        noPlat: 'B 1001 AAA',
        driver_name: 'Budi',
        driver: 'Budi',
        sku: 'SCR-002',
        barcode: '8997236000002',
        nama: 'Scarlett Serum',
        qty: 50,
      },
    ],
    masuk: [] as any[],
    auditLogs: [] as any[],
  };
}

test('Condition B (WITHOUT_RECEIPT): blocks without explicit confirmation, closes administratively without creating stock when confirmed', () => {
  const wh = makeBaseWh();
  const docKey = datedKey({ noDoc: 'SJ-OLD-001', tgl: '2026-10-15' });

  const insp = inspectSuratJalanForForceComplete(wh, 'gp1', docKey);
  assert.ok(insp);
  assert.equal(insp.condition, 'WITHOUT_RECEIPT');
  assert.equal(insp.requiresWithoutReceiptConfirmation, true);
  assert.equal(insp.qtyPo, 150);
  assert.equal(insp.qtySj, 150);
  assert.equal(insp.qtyReceived, 0);
  assert.equal(insp.qtyUnreceived, 150);

  // Must reject if confirmWithoutReceipt is false
  const blocked = executeForceCompleteSuratJalan(wh, 'gp1', docKey, {
    superAdminName: 'Super Admin Putra',
    superAdminEmail: 'owner@scarlett.id',
    reason: 'Pengiriman dibatalkan supplier pada Oktober 2026',
    confirmAdministrativeOverride: true,
    confirmWithoutReceipt: false,
    idempotencyKey: 'fc_test_b_1',
    nowWib: '26/12/2026 03:00:00',
    nowMs: 1798228800000,
  });
  assert.equal(blocked.ok, false);

  // Confirm without receipt -> closes administratively, ZERO masuk created!
  const res = executeForceCompleteSuratJalan(wh, 'gp1', docKey, {
    superAdminName: 'Super Admin Putra',
    superAdminEmail: 'owner@scarlett.id',
    reason: 'Pengiriman dibatalkan supplier pada Oktober 2026',
    confirmAdministrativeOverride: true,
    confirmWithoutReceipt: true,
    idempotencyKey: 'fc_test_b_2',
    nowWib: '26/12/2026 03:00:00',
    nowMs: 1798228800000,
  });
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.stockChanged, false);
  assert.equal(res.newReceiptsCreated, 0);
  assert.equal(wh.masuk.length, 0);
  assert.equal(res.snapshot.withoutReceiptRecorded, true);
  assert.equal(res.snapshot.qtyReceived, 0);
  assert.equal(res.snapshot.qtyUnreceived, 150);
  assert.deepEqual(res.snapshot.poNumbers, ['PO-04376', 'PO-04377']);
  assert.equal(wh.auditLogs.length, 1);
  assert.equal((wh.auditLogs[0] as any).action, 'FORCE_COMPLETE_ADMIN');
  assert.equal((wh.auditLogs[0] as any).after.superAdminName, 'Super Admin Putra');

  // Arrival now transitions to SELESAI cleanly without altering stock
  const arrivals = buildVehicleArrivals(wh.inboundRegister, wh.masuk);
  assert.equal(arrivals.length, 1);
  assert.equal(arrivals[0].status, 'SELESAI');
  assert.equal(arrivals[0].hasForceCompleted, true);
  assert.equal(arrivals[0].totalReceivedQty, 0);
});

test('Condition C (PARTIAL_RECEIPT): preserves exact partial received qty, records unreceived remainder, never inflates stock', () => {
  const wh = makeBaseWh();
  wh.masuk.push({
    id: 'm_partial_1',
    noDoc: 'SJ-OLD-001',
    sjNumber: 'SJ-OLD-001',
    poNumber: 'PO-04376',
    tgl: '2026-10-15',
    sku: 'SCR-001',
    barcode: '8997236000001',
    nama: 'Scarlett Body Lotion',
    lok: 'A-01',
    qty: 60,
    by: 'Agung',
    ancanthoDone: false,
  });
  const docKey = datedKey({ noDoc: 'SJ-OLD-001', tgl: '2026-10-15' });

  const insp = inspectSuratJalanForForceComplete(wh, 'gp1', docKey);
  assert.ok(insp);
  assert.equal(insp.condition, 'PARTIAL_RECEIPT');
  assert.equal(insp.qtySj, 150);
  assert.equal(insp.qtyReceived, 60);
  assert.equal(insp.qtyUnreceived, 90);

  const res = executeForceCompleteSuratJalan(wh, 'gp1', docKey, {
    superAdminName: 'Super Admin Putra',
    superAdminEmail: 'owner@scarlett.id',
    reason: 'Sisa 90 PCS diretur ke supplier sesuai berita acara',
    confirmAdministrativeOverride: true,
    confirmWithoutReceipt: false,
    idempotencyKey: 'fc_test_c_1',
    nowWib: '26/12/2026 03:05:00',
    nowMs: 1798229100000,
  });
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(wh.masuk.length, 1);
  assert.equal(wh.masuk[0].qty, 60); // STRICTLY preserved at 60, NOT inflated to 100 or 150!
  assert.equal(wh.masuk[0].ancanthoDone, true);
  assert.equal(res.snapshot.partialReceiptRecorded, true);
  assert.equal(res.snapshot.qtyReceived, 60);
  assert.equal(res.snapshot.qtyUnreceived, 90);

  // Double execution with new idempotencyKey must reject with 409 (already closed)
  const dup = executeForceCompleteSuratJalan(wh, 'gp1', docKey, {
    superAdminName: 'Super Admin Putra',
    superAdminEmail: 'owner@scarlett.id',
    reason: 'Percobaan ganda',
    confirmAdministrativeOverride: true,
    confirmWithoutReceipt: false,
    idempotencyKey: 'fc_test_c_2',
    nowWib: '26/12/2026 03:06:00',
    nowMs: 1798229160000,
  });
  assert.equal(dup.ok, false);
  if (!dup.ok) assert.equal(dup.status, 409);
});

test('Condition A (ALREADY_RECEIVED): verifies previous Barang Masuk and closes administratively without adding stock again', () => {
  const wh = makeBaseWh();
  wh.masuk.push(
    {
      id: 'm_full_1',
      noDoc: 'SJ-OLD-001',
      tgl: '2026-10-16', // Cross-day receipt that previously stuck normal validation
      sku: 'SCR-001',
      nama: 'Scarlett Body Lotion',
      lok: 'A-01',
      qty: 100,
      by: 'Agung',
      supplier: 'SUPPLIER LAMA', // Supplier mismatch that blocked normal submit
      ancanthoDone: false,
    },
    {
      id: 'm_full_2',
      noDoc: 'SJ-OLD-001',
      tgl: '2026-10-16',
      sku: 'SCR-002',
      nama: 'Scarlett Serum',
      lok: 'A-02',
      qty: 50,
      by: 'Agung',
      supplier: 'SUPPLIER LAMA',
      ancanthoDone: false,
    }
  );
  const docKey = datedKey({ noDoc: 'SJ-OLD-001', tgl: '2026-10-15' });

  const insp = inspectSuratJalanForForceComplete(wh, 'gp1', docKey);
  assert.ok(insp);
  assert.equal(insp.condition, 'ALREADY_RECEIVED');
  assert.equal(insp.qtyReceived, 150);
  assert.equal(insp.qtyUnreceived, 0);
  assert.equal(insp.verifiedReceipts.length, 2);

  const res = executeForceCompleteSuratJalan(wh, 'gp1', docKey, {
    superAdminName: 'Super Admin Putra',
    superAdminEmail: 'owner@scarlett.id',
    reason: 'Barang sudah diterima lengkap, hanya perbedaan penulisan nama supplier lama',
    confirmAdministrativeOverride: true,
    confirmWithoutReceipt: false,
    idempotencyKey: 'fc_test_a_1',
    nowWib: '26/12/2026 03:10:00',
    nowMs: 1798229400000,
  });
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(wh.masuk.length, 2);
  assert.equal(wh.masuk[0].qty + wh.masuk[1].qty, 150);
  assert.equal(res.reconciledReceiptsCount, 2);
  assert.equal(res.stockChanged, false);

  // Idempotent replay with same key succeeds cleanly without duplicating audit log
  const replay = executeForceCompleteSuratJalan(wh, 'gp1', docKey, {
    superAdminName: 'Super Admin Putra',
    superAdminEmail: 'owner@scarlett.id',
    reason: 'Barang sudah diterima lengkap, hanya perbedaan penulisan nama supplier lama',
    confirmAdministrativeOverride: true,
    confirmWithoutReceipt: false,
    idempotencyKey: 'fc_test_a_1',
    nowWib: '26/12/2026 03:10:05',
    nowMs: 1798229405000,
  });
  assert.equal(replay.ok, true);
  if (replay.ok) assert.equal(replay.idempotentReplay, true);
  assert.equal(wh.auditLogs.length, 1);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { datedKey } from '../src/app/core/documentDates.ts';
import {
  executeCompleteSuratJalan,
  executeLinkReceiptToLine,
  executeReceiptReviewStatus,
  inspectSuratJalanForCompletion,
} from '../src/app/core/suratJalanCompletion.ts';
import {
  executeForceCompleteSuratJalan,
  inspectSuratJalanForForceComplete,
} from '../src/app/core/forceCompleteSuratJalan.ts';
import {
  buildIgnoredReceiptsList,
  buildUnregisteredPlateRecaps,
  buildVehicleArrivals,
  validateVehicleArrivalDraft,
} from '../src/app/core/vehicleArrival.ts';

const MASTER = [
  { sku: 'SKU-A', barcode: '8990001', nama: 'Scarlett Body Lotion Jolly' },
  { sku: 'SKU-B', barcode: '8990002', nama: 'Scarlett Velvet Rouge EDP' },
  { sku: 'SKU-C', barcode: '8990003', nama: 'Scarlett Brightly Serum' },
  { sku: 'SKU-EXTRA', barcode: '8990004', nama: 'Scarlett Extra Bonus' },
];

function makeWh(inboundRegister: any[], masuk: any[]) {
  return {
    master: MASTER,
    inboundRegister,
    masuk,
    auditLogs: [] as any[],
  };
}

test('Scenarios 1-3: Normal 100% DONE, Shortage 70/100 DONE with reason, Overage 120/100 DONE with reason (zero stock change)', () => {
  // === SCENARIO 1: SJ diterima 100% ===
  const reg1 = [
    { id: 'r1', arrivalId: 'RCV-20270102-00001', receivingId: 'RCV-20270102-00001', sjNumber: 'SJ-001', noDoc: 'SJ-001', poNumber: 'PO-001', po_delivery_number: 'PO-001', tgl: '2027-01-02', supplier: 'SUPPLIER A', vehicle_plate_number: 'B 1234 ABC', sku: 'SKU-A', nama: 'Scarlett Body Lotion Jolly', qty: 100 },
  ];
  const m1 = [
    { id: 'm1', tgl: '2027-01-02', vehicle_plate_number: 'B 1234 ABC', noDoc: '', sku: 'SKU-A', nama: 'Scarlett Body Lotion Jolly', qty: 100, lok: 'A01', by: 'Agung', ancanthoDone: false },
  ];
  const wh1 = makeWh(reg1, m1);
  const dk1 = datedKey({ noDoc: 'SJ-001', tgl: '2027-01-02' });
  const insp1 = inspectSuratJalanForCompletion(wh1, 'gp1', dk1, 'RCV-20270102-00001')!;
  assert.equal(insp1.canComplete, true);
  assert.equal(insp1.hasVariance, false);
  assert.equal(insp1.qtySj, 100);
  assert.equal(insp1.qtyAktual, 100);
  assert.equal(insp1.selisih, 0);

  const res1 = executeCompleteSuratJalan(wh1, 'gp1', dk1, {
    arrivalId: 'RCV-20270102-00001',
    actorName: 'Admin Rina',
    actorEmail: 'rina@scarlett.id',
    actorRole: 'admin',
    idempotencyKey: 'sc1_done_001',
    nowWib: '02/01/2027 09:00:00',
    nowMs: 1798855200000,
  });
  assert.equal(res1.ok, true);
  if (!res1.ok) return;
  assert.equal(res1.completionType, 'NORMAL');
  assert.equal(res1.stockChanged, false);
  assert.equal(res1.newReceiptsCreated, 0);
  assert.equal(wh1.masuk.length, 1);
  assert.equal(wh1.masuk[0].qty, 100);
  assert.equal(wh1.masuk[0].ancanthoDone, true);
  assert.equal(buildVehicleArrivals(wh1.inboundRegister, wh1.masuk)[0].simpleStatus, 'SELESAI');

  // === SCENARIO 2: Barang diterima 70 dari 100 ===
  const reg2 = [{ ...reg1[0], id: 'r2', arrivalId: 'RCV-20270102-00002', receivingId: 'RCV-20270102-00002', sjNumber: 'SJ-002', noDoc: 'SJ-002' }];
  const m2 = [{ ...m1[0], id: 'm2', qty: 70, ancanthoDone: false }];
  const wh2 = makeWh(reg2, m2);
  const dk2 = datedKey({ noDoc: 'SJ-002', tgl: '2027-01-02' });
  const insp2 = inspectSuratJalanForCompletion(wh2, 'gp1', dk2, 'RCV-20270102-00002')!;
  assert.equal(insp2.canComplete, true);
  assert.equal(insp2.hasVariance, true);
  assert.equal(insp2.shortSku, 1);
  assert.equal(insp2.selisih, -30);

  // Must reject without reason/confirmation
  const bad2 = executeCompleteSuratJalan(wh2, 'gp1', dk2, {
    arrivalId: 'RCV-20270102-00002',
    actorName: 'Admin Rina',
    actorEmail: 'rina@scarlett.id',
    actorRole: 'admin',
    idempotencyKey: 'sc2_bad_001',
    nowWib: '02/01/2027 09:05:00',
    nowMs: 1798855500000,
  });
  assert.equal(bad2.ok, false);
  assert.equal(wh2.masuk[0].ancanthoDone, false);

  // Succeeds with confirmed variance reason — stock stays strictly 70!
  const ok2 = executeCompleteSuratJalan(wh2, 'gp1', dk2, {
    arrivalId: 'RCV-20270102-00002',
    actorName: 'Admin Rina',
    actorEmail: 'rina@scarlett.id',
    actorRole: 'admin',
    reasonCategory: 'KEKURANGAN_SUPPLIER',
    reason: 'Supplier hanya mengirim 70 pcs, sisa 30 pcs tidak dikirim ulang',
    confirmVariance: true,
    idempotencyKey: 'sc2_ok_001',
    nowWib: '02/01/2027 09:06:00',
    nowMs: 1798855560000,
  });
  assert.equal(ok2.ok, true);
  if (!ok2.ok) return;
  assert.equal(ok2.completionType, 'WITH_VARIANCE');
  assert.equal(wh2.masuk[0].qty, 70);
  assert.equal(wh2.masuk[0].ancanthoDone, true);
  const arr2 = buildVehicleArrivals(wh2.inboundRegister, wh2.masuk)[0];
  assert.equal(arr2.simpleStatus, 'SELESAI');
  assert.equal(arr2.hasVarianceCompleted, true);

  // === SCENARIO 3: Barang diterima 120 dari 100 ===
  const reg3 = [{ ...reg1[0], id: 'r3', arrivalId: 'RCV-20270102-00003', receivingId: 'RCV-20270102-00003', sjNumber: 'SJ-003', noDoc: 'SJ-003' }];
  const m3 = [{ ...m1[0], id: 'm3', qty: 120, ancanthoDone: false }];
  const wh3 = makeWh(reg3, m3);
  const dk3 = datedKey({ noDoc: 'SJ-003', tgl: '2027-01-02' });
  const insp3 = inspectSuratJalanForCompletion(wh3, 'gp1', dk3, 'RCV-20270102-00003')!;
  assert.equal(insp3.canComplete, true);
  assert.equal(insp3.hasVariance, true);
  assert.equal(insp3.overSku, 1);
  assert.equal(insp3.selisih, 20);

  const ok3 = executeCompleteSuratJalan(wh3, 'gp1', dk3, {
    arrivalId: 'RCV-20270102-00003',
    actorName: 'Admin Rina',
    actorEmail: 'rina@scarlett.id',
    actorRole: 'admin',
    reasonCategory: 'KELEBIHAN_KIRIM',
    reason: 'Bonus kiriman supplier 20 pcs telah diverifikasi kepala gudang',
    confirmVariance: true,
    idempotencyKey: 'sc3_ok_001',
    nowWib: '02/01/2027 09:10:00',
    nowMs: 1798855800000,
  });
  assert.equal(ok3.ok, true);
  assert.equal(wh3.inboundRegister[0].qty, 100); // Original SJ Qty NEVER mutated!
  assert.equal(wh3.masuk[0].qty, 120); // Actual received qty strictly preserved!
  assert.equal(buildVehicleArrivals(wh3.inboundRegister, wh3.masuk)[0].simpleStatus, 'SELESAI');
});

test('Scenarios 4, 5, 6, 13, 14: Unreceived blocker, SKU already in Barang Masuk linking without double stock, double-allocation block, ignore/investigate & Admin Force Complete', () => {
  // === SCENARIO 4: Barang belum diterima (0/100) ===
  const reg4 = [
    { id: 'r4', arrivalId: 'RCV-20270102-00004', receivingId: 'RCV-20270102-00004', sjNumber: 'SJ-004', noDoc: 'SJ-004', poNumber: 'PO-004', po_delivery_number: 'PO-004', tgl: '2027-01-02', supplier: 'SUPPLIER A', vehicle_plate_number: 'B 4444 DD', sku: 'SKU-A', nama: 'Scarlett Body Lotion Jolly', qty: 100 },
  ];
  const wh4 = makeWh(reg4, []);
  const dk4 = datedKey({ noDoc: 'SJ-004', tgl: '2027-01-02' });
  const insp4 = inspectSuratJalanForCompletion(wh4, 'gp1', dk4, 'RCV-20270102-00004')!;
  assert.equal(insp4.canComplete, false);
  assert.ok(insp4.blockers.some((b) => b.code === 'ALL_UNRECEIVED'));

  // Super Admin closes administratively without creating stock!
  const fc4 = executeForceCompleteSuratJalan(wh4, 'gp1', dk4, {
    arrivalId: 'RCV-20270102-00004',
    superAdminName: 'Super Admin Putra',
    superAdminEmail: 'owner@scarlett.id',
    reason: 'Pengiriman dibatalkan oleh supplier',
    confirmAdministrativeOverride: true,
    confirmWithoutReceipt: true,
    idempotencyKey: 'sc4_fc_001',
    nowWib: '02/01/2027 09:20:00',
    nowMs: 1798856400000,
  });
  assert.equal(fc4.ok, true);
  assert.equal(wh4.masuk.length, 0);
  assert.equal(buildVehicleArrivals(wh4.inboundRegister, wh4.masuk)[0].simpleStatus, 'SELESAI');

  // === SCENARIOS 5, 6, 13: SKU sudah pernah masuk (different date/plate) -> suggested (NOT auto-counted) -> linked -> ZERO duplicate stock -> blocked on 2nd SJ ===
  const reg5 = [
    { id: 'r5_a', arrivalId: 'RCV-20270102-00005', receivingId: 'RCV-20270102-00005', sjNumber: 'SJ-005', noDoc: 'SJ-005', poNumber: 'PO-005', po_delivery_number: 'PO-005', tgl: '2027-01-02', supplier: 'SUPPLIER A', vehicle_plate_number: 'B 5555 EE', sku: 'SKU-A', nama: 'Scarlett Body Lotion Jolly', qty: 100 },
    { id: 'r5_b', arrivalId: 'RCV-20270102-00006', receivingId: 'RCV-20270102-00006', sjNumber: 'SJ-006', noDoc: 'SJ-006', poNumber: 'PO-006', po_delivery_number: 'PO-006', tgl: '2027-01-02', supplier: 'SUPPLIER A', vehicle_plate_number: 'B 6666 FF', sku: 'SKU-A', nama: 'Scarlett Body Lotion Jolly', qty: 100 },
  ];
  const m5 = [
    // Entered 1 day earlier -> NOT auto-guessed, but proactively suggested!
    { id: 'm5_existing', tgl: '2027-01-01', vehicle_plate_number: 'B 5555 EE', noDoc: '', sku: 'SKU-A', nama: 'Scarlett Body Lotion Jolly', qty: 100, lok: 'A01', by: 'Agung', ancanthoDone: false },
    { id: 'm5_unrelated', tgl: '2027-01-02', vehicle_plate_number: 'B 9999 ZZ', noDoc: '', sku: 'SKU-B', nama: 'Scarlett Velvet Rouge EDP', qty: 15, lok: 'B01', by: 'Agung', ancanthoDone: false },
  ];
  const wh5 = makeWh(reg5, m5);
  const dk5 = datedKey({ noDoc: 'SJ-005', tgl: '2027-01-02' });

  // Before link: NOT auto-counted (qtyAktual = 0), but proactively suggested!
  const before5 = inspectSuratJalanForCompletion(wh5, 'gp1', dk5, 'RCV-20270102-00005')!;
  assert.equal(before5.qtyAktual, 0);
  assert.equal(before5.suggestedReceipts.length, 1);
  assert.equal(before5.suggestedReceipts[0].id, 'm5_existing');

  // Admin links existing transaction to SJ-005 (ZERO duplicate stock!)
  const link5 = executeLinkReceiptToLine(wh5, 'gp1', {
    receiptIds: ['m5_existing'],
    targetLineId: 'r5_a',
    actorName: 'Admin Rina',
    actorEmail: 'rina@scarlett.id',
    actorRole: 'admin',
    idempotencyKey: 'sc5_link_001',
    nowWib: '02/01/2027 09:30:00',
    nowMs: 1798857000000,
  });
  assert.equal(link5.ok, true);
  assert.equal(wh5.masuk.length, 2); // No new Barang Masuk created!
  assert.equal(wh5.masuk[0].qty, 100);

  // SCENARIO 13: Attempting to allocate the SAME transaction to SJ-006 MUST fail with 409!
  const doubleAlloc = executeLinkReceiptToLine(wh5, 'gp1', {
    receiptIds: ['m5_existing'],
    targetLineId: 'r5_b',
    actorName: 'Admin Rina',
    actorEmail: 'rina@scarlett.id',
    actorRole: 'admin',
    idempotencyKey: 'sc13_dup_001',
    nowWib: '02/01/2027 09:31:00',
    nowMs: 1798857060000,
  });
  assert.equal(doubleAlloc.ok, false);
  if (!doubleAlloc.ok) assert.equal(doubleAlloc.status, 409);

  // Now SJ-005 can DONE cleanly!
  const after5 = inspectSuratJalanForCompletion(wh5, 'gp1', dk5, 'RCV-20270102-00005')!;
  assert.equal(after5.canComplete, true);
  assert.equal(after5.qtyAktual, 100);
  const done5 = executeCompleteSuratJalan(wh5, 'gp1', dk5, {
    arrivalId: 'RCV-20270102-00005',
    actorName: 'Admin Rina',
    actorEmail: 'rina@scarlett.id',
    actorRole: 'admin',
    idempotencyKey: 'sc5_done_001',
    nowWib: '02/01/2027 09:32:00',
    nowMs: 1798857120000,
  });
  assert.equal(done5.ok, true);

  // Ignore / Investigate / Restore on unrelated receipt (zero stock change!)
  const invRes = executeReceiptReviewStatus(wh5, 'gp1', {
    receiptId: 'm5_unrelated',
    status: 'investigate',
    note: 'Cek retur toko',
    actorName: 'Admin Rina',
    actorEmail: 'rina@scarlett.id',
    actorRole: 'admin',
    idempotencyKey: 'sc6_inv_001',
    nowWib: '02/01/2027 09:33:00',
    nowMs: 1798857180000,
  });
  assert.equal(invRes.ok, true);
  assert.equal(wh5.masuk[1].reconciliationStatus, 'investigate');

  const ignRes = executeReceiptReviewStatus(wh5, 'gp1', {
    receiptId: 'm5_unrelated',
    status: 'ignored',
    note: 'Bukan pengiriman SJ',
    actorName: 'Admin Rina',
    actorEmail: 'rina@scarlett.id',
    actorRole: 'admin',
    idempotencyKey: 'sc6_ign_001',
    nowWib: '02/01/2027 09:34:00',
    nowMs: 1798857240000,
  });
  assert.equal(ignRes.ok, true);
  assert.equal(buildIgnoredReceiptsList(wh5.masuk).length, 1);
  assert.equal(buildUnregisteredPlateRecaps(wh5.inboundRegister, wh5.masuk).length, 0);

  // === SCENARIO 14: Old stuck SJ with historical unlinked receipt attached during Super Admin Selesaikan Administratif ===
  const reg14 = [
    { id: 'r14', arrivalId: 'RCV-20261110-00014', receivingId: 'RCV-20261110-00014', sjNumber: 'SJ-OLD-14', noDoc: 'SJ-OLD-14', poNumber: 'PO-OLD-14', po_delivery_number: 'PO-OLD-14', tgl: '2026-11-10', supplier: 'SUPPLIER A', vehicle_plate_number: 'B 1414 XX', sku: 'SKU-C', nama: 'Scarlett Brightly Serum', qty: 80 },
  ];
  const m14 = [
    { id: 'm14_hist', tgl: '2026-11-11', vehicle_plate_number: 'B 1414 XX', noDoc: '', sku: 'SKU-C', nama: 'Scarlett Brightly Serum', qty: 80, lok: 'C01', by: 'Agung', ancanthoDone: false },
  ];
  const wh14 = makeWh(reg14, m14);
  const dk14 = datedKey({ noDoc: 'SJ-OLD-14', tgl: '2026-11-10' });
  const prev14 = inspectSuratJalanForForceComplete(wh14, 'gp1', dk14, 'RCV-20261110-00014')!;
  assert.equal(prev14.suggestedReceipts?.length, 1);

  const fc14 = executeForceCompleteSuratJalan(wh14, 'gp1', dk14, {
    arrivalId: 'RCV-20261110-00014',
    attachReceiptIds: ['m14_hist'],
    superAdminName: 'Super Admin Putra',
    superAdminEmail: 'owner@scarlett.id',
    reason: 'Menautkan penerimaan historis November dan menutup SJ lama secara administratif',
    confirmAdministrativeOverride: true,
    confirmWithoutReceipt: false,
    idempotencyKey: 'sc14_fc_001',
    nowWib: '02/01/2027 09:40:00',
    nowMs: 1798857600000,
  });
  assert.equal(fc14.ok, true);
  if (!fc14.ok) return;
  assert.equal(fc14.snapshot.condition, 'ALREADY_RECEIVED');
  assert.equal(fc14.snapshot.qtyReceived, 80);
  assert.equal(wh14.masuk.length, 1);
  assert.equal(wh14.masuk[0].ancanthoDone, true);
});

test('Scenarios 7-12 & 15: Repeated plate/SJ/PO isolation, multi-SJ per truck, multi-SKU per SJ, extra SKU anomaly & GP1 Storage+Packingan', () => {
  // === SCENARIOS 7, 8, 9: Same plate, same SJ number, same PO across 2 separate arrivals ===
  const a1 = validateVehicleArrivalDraft(
    {
      tgl: '2027-01-01',
      vehiclePlate: 'B 7777 AA',
      driverName: 'Budi',
      supplier: 'SUPPLIER A',
      adminName: 'Admin',
      sjs: [{ sjNumber: 'SJ-SAME', pos: [{ poNumber: 'PO-SAME', items: [{ sku: 'SKU-A', qty: 100 }] }] }],
    },
    MASTER,
    [],
    []
  );
  assert.equal(a1.ok, true);
  if (!a1.ok) return;
  const a2 = validateVehicleArrivalDraft(
    {
      tgl: '2027-01-02',
      vehiclePlate: 'B 7777 AA',
      driverName: 'Budi',
      supplier: 'SUPPLIER A',
      adminName: 'Admin',
      sjs: [{ sjNumber: 'SJ-SAME', pos: [{ poNumber: 'PO-SAME', items: [{ sku: 'SKU-A', qty: 50 }] }] }],
    },
    MASTER,
    a1.records,
    []
  );
  assert.equal(a2.ok, true);
  if (!a2.ok) return;
  assert.notEqual(a1.arrivalId, a2.arrivalId);

  const wh789 = makeWh(
    [...a1.records, ...a2.records],
    [
      { id: 'm_a1', tgl: '2027-01-01', vehicle_plate_number: 'B 7777 AA', noDoc: '', sku: 'SKU-A', qty: 100, lok: 'A01', by: 'Agung', ancanthoDone: false },
      { id: 'm_a2', tgl: '2027-01-02', vehicle_plate_number: 'B 7777 AA', noDoc: '', sku: 'SKU-A', qty: 50, lok: 'A02', by: 'Agung', ancanthoDone: false },
    ]
  );
  const doneA1 = executeCompleteSuratJalan(wh789, 'gp1', datedKey({ noDoc: 'SJ-SAME', tgl: '2027-01-01' }), {
    arrivalId: a1.arrivalId,
    actorName: 'Admin',
    actorEmail: 'admin@scarlett.id',
    actorRole: 'admin',
    idempotencyKey: 'sc789_a1',
    nowWib: '02/01/2027 10:00:00',
    nowMs: 1798858800000,
  });
  assert.equal(doneA1.ok, true);
  const arrs789 = buildVehicleArrivals(wh789.inboundRegister, wh789.masuk);
  const rA1 = arrs789.find((x) => x.arrivalKey === a1.arrivalId)!;
  const rA2 = arrs789.find((x) => x.arrivalKey === a2.arrivalId)!;
  assert.equal(rA1.simpleStatus, 'SELESAI');
  assert.equal(rA1.totalReceivedQty, 100);
  assert.equal(rA2.simpleStatus, 'PROSES'); // Completely isolated from Arrival 1!
  assert.equal(rA2.totalReceivedQty, 50);
  assert.equal(rA2.sjs[0].pos[0].poCumulative?.totalSjQty, 150);

  // === SCENARIOS 10, 11, 12: Multi-SJ per truck, multi-SKU per SJ, plus extra SKU anomaly ===
  const mTruck = validateVehicleArrivalDraft(
    {
      tgl: '2027-01-02',
      vehiclePlate: 'B 1010 BB',
      driverName: 'Dedi',
      supplier: 'SUPPLIER A',
      adminName: 'Admin',
      sjs: [
        { sjNumber: 'SJ-T1', pos: [{ poNumber: 'PO-T1', items: [{ sku: 'SKU-A', qty: 40 }, { sku: 'SKU-B', qty: 60 }] }] },
        { sjNumber: 'SJ-T2', pos: [{ poNumber: 'PO-T2', items: [{ sku: 'SKU-C', qty: 30 }] }] },
      ],
    },
    MASTER,
    [],
    []
  );
  assert.equal(mTruck.ok, true);
  if (!mTruck.ok) return;
  const wh1012 = makeWh(mTruck.records, [
    { id: 'mt1', tgl: '2027-01-02', vehicle_plate_number: 'B 1010 BB', noDoc: '', sku: 'SKU-A', qty: 40, lok: 'A01', by: 'Agung', ancanthoDone: false },
    { id: 'mt2', tgl: '2027-01-02', vehicle_plate_number: 'B 1010 BB', noDoc: '', sku: 'SKU-B', qty: 60, lok: 'A01', by: 'Agung', ancanthoDone: false },
    { id: 'mt3', tgl: '2027-01-02', vehicle_plate_number: 'B 1010 BB', noDoc: '', sku: 'SKU-C', qty: 30, lok: 'A01', by: 'Agung', ancanthoDone: false },
    { id: 'mt_extra', tgl: '2027-01-02', vehicle_plate_number: 'B 1010 BB', noDoc: '', sku: 'SKU-EXTRA', nama: 'Scarlett Extra Bonus', qty: 5, lok: 'A01', by: 'Agung', ancanthoDone: false },
  ]);
  const inspT1 = inspectSuratJalanForCompletion(wh1012, 'gp1', datedKey({ noDoc: 'SJ-T1', tgl: '2027-01-02' }), mTruck.arrivalId)!;
  assert.equal(inspT1.totalSku, 2);
  assert.equal(inspT1.matchedSku, 2);
  assert.equal(inspT1.qtyAktual, 100);
  assert.equal(inspT1.unmatchedExtraReceipts.length, 1); // Extra SKU surfaced as anomaly!
  assert.equal(inspT1.unmatchedExtraReceipts[0].sku, 'SKU-EXTRA');
  assert.equal(inspT1.hasVariance, true); // Requires confirmation/reason because of extra SKU anomaly!

  // === SCENARIO 15: GP1 Storage (70) + Packingan (30) = Qty Aktual 100, Selisih 0 ===
  const regGp1 = [
    {
      id: 'rgp1',
      arrivalId: 'RCV-20270102-GP1',
      receivingId: 'RCV-20270102-GP1',
      sjNumber: 'SJ-GP1',
      noDoc: 'SJ-GP1',
      poNumber: 'PO-GP1',
      po_delivery_number: 'PO-GP1',
      tgl: '2027-01-02',
      supplier: 'GP1',
      vehicle_plate_number: 'B 1515 GP',
      sku: 'SKU-A',
      nama: 'Scarlett Body Lotion Jolly',
      qty: 100,
      gp1Packing: { qty: 30, by: 'Admin Rina', at: '02/01/2027 08:30:00', done: false },
    },
  ];
  const mGp1 = [
    { id: 'mgp1', tgl: '2027-01-02', vehicle_plate_number: 'B 1515 GP', noDoc: '', sku: 'SKU-A', qty: 70, lok: 'G01', by: 'Agung', ancanthoDone: false },
  ];
  const whGp1 = makeWh(regGp1, mGp1);
  const dkGp1 = datedKey({ noDoc: 'SJ-GP1', tgl: '2027-01-02' });
  const inspGp1 = inspectSuratJalanForCompletion(whGp1, 'gp1', dkGp1, 'RCV-20270102-GP1')!;
  assert.equal(inspGp1.qtySj, 100);
  assert.equal(inspGp1.qtyStorage, 70);
  assert.equal(inspGp1.qtyPackingan, 30);
  assert.equal(inspGp1.qtyAktual, 100);
  assert.equal(inspGp1.selisih, 0);
  assert.equal(inspGp1.hasVariance, false);
  assert.equal(inspGp1.canComplete, true);

  const doneGp1 = executeCompleteSuratJalan(whGp1, 'gp1', dkGp1, {
    arrivalId: 'RCV-20270102-GP1',
    actorName: 'Admin Rina',
    actorEmail: 'rina@scarlett.id',
    actorRole: 'admin',
    idempotencyKey: 'sc15_gp1_001',
    nowWib: '02/01/2027 10:15:00',
    nowMs: 1798859700000,
  });
  assert.equal(doneGp1.ok, true);
  assert.equal(whGp1.inboundRegister[0].gp1Packing.done, true);
  assert.equal(whGp1.masuk.length, 1);
  assert.equal(whGp1.masuk[0].qty, 70); // Storage stock strictly 70 — Packingan NEVER inflated storage!
});

test('Scenarios 16-20 (Live HTTP Express API): Concurrent 2 Admins DONE, multi-device consistency, failed request atomic rollback, idempotent retry, double-DONE 409 & RBAC 403', async (t) => {
  const prevCwd = process.cwd();
  const prevEnv = { ...process.env };
  const tmpDir = mkdtempSync(join(tmpdir(), 'sgp-sj-master20-'));

  process.chdir(tmpDir);
  delete process.env.DATABASE_URL;
  delete process.env.POSTGRES_URL;
  delete process.env.NEON_DATABASE_URL;
  delete process.env.POSTGRES_PRISMA_URL;
  delete process.env.DATABASE_URL_UNPOOLED;
  delete process.env.POSTGRES_URL_NON_POOLING;
  delete process.env.KV_REST_API_URL;
  delete process.env.UPSTASH_REDIS_REST_URL;
  process.env.PIN_SESSION_SECRET = 'test-sj-master20-secret-0123456789abcdef';
  process.env.APP_LOGIN_EMAIL = 'admin@scarlett.test';
  process.env.APP_LOGIN_PASSWORD = 'Password123!';
  process.env.ADMIN_BACKUP_PIN = '1122';
  process.env.SUPER_ADMIN_BACKUP_PIN = '9988';

  const { createApp } = await import('../api/_createApp.ts');
  const app = createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    process.chdir(prevCwd);
    process.env = prevEnv;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function api(
    path: string,
    opts?: { method?: string; token?: string; pinToken?: string; body?: unknown }
  ) {
    const headers: Record<string, string> = { 'X-Requested-With': 'XMLHttpRequest' };
    if (opts?.body !== undefined) headers['Content-Type'] = 'application/json';
    if (opts?.token) headers['X-App-Auth'] = opts.token;
    if (opts?.pinToken) headers['X-Pin-Token'] = opts.pinToken;
    const res = await fetch(`${baseUrl}${path}`, {
      method: opts?.method || 'GET',
      headers,
      body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, any>;
    return { status: res.status, json };
  }

  const loginRes = await api('/api/auth/login', {
    method: 'POST',
    body: { email: 'admin@scarlett.test', password: 'Password123!', rememberDevice: true },
  });
  const token = String(loginRes.json.token);
  const adminPin = String(
    (await api('/api/pin/verify', { method: 'POST', token, body: { targetRole: 'admin', pin: '1122' } })).json.token
  );
  const superPin = String(
    (await api('/api/pin/verify', { method: 'POST', token, body: { targetRole: 'super_admin', pin: '9988' } })).json.token
  );

  // Seed 2 open SJs (SJ-CONC for concurrency test, SJ-FAIL for rollback test)
  const seed = await api('/api/warehouse/state', {
    method: 'PUT',
    token,
    pinToken: superPin,
    body: {
      mode: 'full',
      baseRevision: 0,
      forceOverwrite: true,
      clientMutationId: 'mut_sj20_seed',
      warehousesMeta: [{ id: 'gp1', nama: 'Scarlett GP1', legacy: true }],
      warehouses: {
        gp1: {
          master: MASTER,
          lokasi: ['A01'],
          suppliers: ['SUPPLIER A'],
          opening: [],
          allstock: [],
          masuk: [
            { id: 'm_conc_1', tgl: '2027-01-02', vehicle_plate_number: 'B 1616 AA', noDoc: '', sku: 'SKU-A', nama: 'Scarlett Body Lotion Jolly', qty: 100, lok: 'A01', by: 'Agung', ancanthoDone: false },
            { id: 'm_fail_1', tgl: '2027-01-02', vehicle_plate_number: 'B 1818 BB', noDoc: '', sku: 'SKU-B', nama: 'Scarlett Velvet Rouge EDP', qty: 60, lok: 'A01', by: 'Agung', ancanthoDone: false },
          ],
          keluar: [],
          pindah: [],
          defect: [],
          batches: [],
          cycleCounts: [],
          inboundRegister: [
            { id: 'r_conc_1', arrivalId: 'RCV-CONC-1', receivingId: 'RCV-CONC-1', sjNumber: 'SJ-CONC', noDoc: 'SJ-CONC', poNumber: 'PO-CONC', po_delivery_number: 'PO-CONC', tgl: '2027-01-02', supplier: 'SUPPLIER A', vehicle_plate_number: 'B 1616 AA', sku: 'SKU-A', nama: 'Scarlett Body Lotion Jolly', qty: 100 },
            { id: 'r_fail_1', arrivalId: 'RCV-FAIL-1', receivingId: 'RCV-FAIL-1', sjNumber: 'SJ-FAIL', noDoc: 'SJ-FAIL', poNumber: 'PO-FAIL', po_delivery_number: 'PO-FAIL', tgl: '2027-01-02', supplier: 'SUPPLIER A', vehicle_plate_number: 'B 1818 BB', sku: 'SKU-B', nama: 'Scarlett Velvet Rouge EDP', qty: 100 },
          ],
          auditLogs: [],
          lokasiMeta: {},
          supplierMeta: {},
          cutoff: '2027-01-01',
          min: 5,
          mode: 'mut',
          cover: 7,
          expMonths: 7,
        },
      },
    },
  });
  assert.equal(seed.status, 200);
  const revAfterSeed = Number(seed.json.revision);

  const dkConc = datedKey({ noDoc: 'SJ-CONC', tgl: '2027-01-02' });
  const dkFail = datedKey({ noDoc: 'SJ-FAIL', tgl: '2027-01-02' });

  // RBAC: Stockkeeper (no PIN) MUST be rejected with 403 on ALL /api/surat-jalan endpoints!
  assert.equal((await api('/api/surat-jalan/complete/preview?warehouseId=gp1&docKey=' + encodeURIComponent(dkConc), { token })).status, 403);
  assert.equal((await api('/api/surat-jalan/complete', { method: 'POST', token, body: { warehouseId: 'gp1', docKey: dkConc, idempotencyKey: 'sk_block_01' } })).status, 403);
  // RBAC: Regular Admin MUST be rejected with 403 on Super Admin force-complete!
  assert.equal((await api('/api/surat-jalan/force-complete/preview?warehouseId=gp1&docKey=' + encodeURIComponent(dkConc), { token, pinToken: adminPin })).status, 403);

  // SCENARIO 18: Failed DONE (variance without reason) rolls back cleanly -> zero partial mutation, revision unchanged!
  const failReq = await api('/api/surat-jalan/complete', {
    method: 'POST',
    token,
    pinToken: adminPin,
    body: {
      warehouseId: 'gp1',
      docKey: dkFail,
      arrivalId: 'RCV-FAIL-1',
      actorName: 'Admin A',
      idempotencyKey: 'fail_no_reason_01',
    },
  });
  assert.equal(failReq.status, 400);
  const stateAfterFail = await api('/api/warehouse/state', { token, pinToken: adminPin });
  assert.equal(stateAfterFail.json.revision, revAfterSeed);
  assert.equal(stateAfterFail.json.warehouses.gp1.masuk[1].ancanthoDone, false);
  assert.equal(stateAfterFail.json.warehouses.gp1.inboundRegister[1].sjCompleted, undefined);

  // SCENARIO 16: Two Admins click DONE simultaneously on SJ-CONC -> EXACTLY 1 succeeds (200) & 1 rejected (409)!
  const [adm1, adm2] = await Promise.all([
    api('/api/surat-jalan/complete', {
      method: 'POST',
      token,
      pinToken: adminPin,
      body: {
        warehouseId: 'gp1',
        docKey: dkConc,
        arrivalId: 'RCV-CONC-1',
        actorName: 'Admin Satu',
        idempotencyKey: 'conc_admin_1_key',
      },
    }),
    api('/api/surat-jalan/complete', {
      method: 'POST',
      token,
      pinToken: adminPin,
      body: {
        warehouseId: 'gp1',
        docKey: dkConc,
        arrivalId: 'RCV-CONC-1',
        actorName: 'Admin Dua',
        idempotencyKey: 'conc_admin_2_key',
      },
    }),
  ]);
  const statuses = [adm1.status, adm2.status].sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 409]);
  const winnerKey = adm1.status === 200 ? 'conc_admin_1_key' : 'conc_admin_2_key';
  const winnerRev = adm1.status === 200 ? adm1.json.revision : adm2.json.revision;

  // SCENARIO 19: Retry after timeout using SAME winner idempotencyKey -> returns 200 idempotentReplay without bumping revision!
  const retryRes = await api('/api/surat-jalan/complete', {
    method: 'POST',
    token,
    pinToken: adminPin,
    body: {
      warehouseId: 'gp1',
      docKey: dkConc,
      arrivalId: 'RCV-CONC-1',
      actorName: 'Admin Satu',
      idempotencyKey: winnerKey,
    },
  });
  assert.equal(retryRes.status, 200);
  assert.equal(retryRes.json.idempotentReplay, true);

  // SCENARIO 20: Already-DONE document cannot be completed again with a new key (409)
  const repeatDone = await api('/api/surat-jalan/complete', {
    method: 'POST',
    token,
    pinToken: adminPin,
    body: {
      warehouseId: 'gp1',
      docKey: dkConc,
      arrivalId: 'RCV-CONC-1',
      actorName: 'Admin Tiga',
      idempotencyKey: 'conc_admin_3_new_key',
    },
  });
  assert.equal(repeatDone.status, 409);

  // SCENARIO 17: Different device reads latest server state -> identical DONE status, locked receipt, 1 audit log, untouched stock!
  const devB = await api('/api/warehouse/state', { token, pinToken: superPin });
  assert.equal(devB.status, 200);
  assert.equal(devB.json.revision, winnerRev);
  assert.equal(devB.json.warehouses.gp1.inboundRegister[0].sjCompleted, true);
  assert.equal(devB.json.warehouses.gp1.masuk[0].ancanthoDone, true);
  assert.equal(devB.json.warehouses.gp1.masuk[0].qty, 100);
  const doneAuditLogs = devB.json.warehouses.gp1.auditLogs.filter((l: any) => l.action === 'SUBMIT_DONE');
  assert.equal(doneAuditLogs.length, 1);
});

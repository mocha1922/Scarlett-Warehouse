import assert from 'node:assert/strict';
import test from 'node:test';
import { datedKey } from '../src/app/core/documentDates.ts';
import { inspectSuratJalanForCompletion } from '../src/app/core/suratJalanCompletion.ts';
import { buildUnregisteredPlateRecaps, buildVehicleArrivals } from '../src/app/core/vehicleArrival.ts';
import {
  buildAutoFillArrivalFromReceipts,
  executeCreateArrivalFromReceipts,
} from '../src/app/core/suratJalanCreateFromReceipts.ts';

const BASE_OPTS = {
  actorName: 'Admin Rina',
  actorEmail: 'rina@scarlett.co.id',
  actorRole: 'admin' as const,
  nowWib: '02/01/2027 04:00',
  nowMs: Date.parse('2027-01-01T21:00:00Z'),
};

test('Auto-fill aggregates multi-row multi-SKU Barang Masuk, preserves Qty Aktual separately from Qty Dokumen SJ (0), and reuses valid Receiving ID', () => {
  const masuk = [
    {
      id: 'm_1',
      tgl: '2027-01-02',
      vehicle_plate_number: 'B 9359 BXA',
      noPlat: 'B 9359 BXA',
      supplier: 'OPTO LUMBUNG SEJAHTERA',
      sku: '5000076',
      barcode: '8990001',
      nama: 'Velvet Rouge',
      lok: 'GB1A01',
      qty: 4800,
      by: 'Agung',
      ancanthoDone: false,
    },
    {
      id: 'm_2',
      tgl: '2027-01-02',
      vehicle_plate_number: 'B 9359 BXA',
      noPlat: 'B 9359 BXA',
      supplier: 'OPTO LUMBUNG SEJAHTERA',
      sku: '5000076',
      barcode: '8990001',
      nama: 'Velvet Rouge',
      lok: 'GB1A02',
      qty: 2400,
      by: 'Agung',
      ancanthoDone: false,
    },
    {
      id: 'm_3',
      tgl: '2027-01-02',
      vehicle_plate_number: 'B 9359 BXA',
      noPlat: 'B 9359 BXA',
      supplier: 'OPTO LUMBUNG SEJAHTERA',
      sku: '5000072',
      barcode: '8990002',
      nama: 'Garden of Whisper',
      lok: 'GB1B01',
      qty: 3000,
      by: 'Agung',
      ancanthoDone: false,
    },
  ];

  const recaps = buildUnregisteredPlateRecaps([], masuk);
  assert.equal(recaps.length, 1);
  assert.equal(recaps[0].reviewKind, 'NO_SJ_YET');
  assert.deepEqual(recaps[0].suppliers, ['OPTO LUMBUNG SEJAHTERA']);
  assert.deepEqual(recaps[0].locations, ['GB1A01', 'GB1A02', 'GB1B01']);

  const preview = buildAutoFillArrivalFromReceipts(recaps[0].rows, [], recaps[0].plateKey);
  assert.ok(preview);
  assert.equal(preview.tgl, '2027-01-02');
  assert.equal(preview.vehiclePlate, 'B 9359 BXA');
  assert.equal(preview.supplier, 'OPTO LUMBUNG SEJAHTERA');
  assert.equal(preview.supplierAutoFilled, true);
  assert.equal(preview.totalReceipts, 3);
  assert.equal(preview.totalSkus, 2);
  assert.equal(preview.totalActualQty, 10200);
  assert.ok(preview.receivingId.startsWith('RCV-20270102-'));

  // CRITICAL: actualQty is aggregated, docQty MUST start at 0 (NEVER copied from actualQty!)
  const sku1 = preview.lines.find((l) => l.sku === '5000076');
  const sku2 = preview.lines.find((l) => l.sku === '5000072');
  assert.ok(sku1 && sku2);
  assert.equal(sku1.actualQty, 7200);
  assert.equal(sku1.docQty, 0);
  assert.deepEqual(sku1.receiptIds, ['m_1', 'm_2']);
  assert.equal(sku2.actualQty, 3000);
  assert.equal(sku2.docQty, 0);
  assert.deepEqual(sku2.receiptIds, ['m_3']);

  // Existing unallocated receivingId on receipts should be reused cleanly
  const withOldRcv = masuk.map((m) => ({ ...m, receivingId: 'RCV-20270102-OLD01' }));
  const previewReused = buildAutoFillArrivalFromReceipts(withOldRcv, []);
  assert.ok(previewReused);
  assert.equal(previewReused.receivingId, 'RCV-20270102-OLD01');
  assert.equal(previewReused.reusedReceivingId, true);
});

test('Buat Kedatangan with verified Qty Dokumen SJ links all Barang Masuk via inboundLineId+arrivalId, computes variance, keeps stock unchanged & NOT DONE', () => {
  const wh: Record<string, unknown> = {
    inboundRegister: [],
    suppliers: [],
    auditLogs: [],
    masuk: [
      { id: 'm_a1', tgl: '2027-01-02', vehicle_plate_number: 'B 1234 XYZ', sku: 'SKU-1', nama: 'Produk 1', lok: 'A01', qty: 600, by: 'Agung', ancanthoDone: false },
      { id: 'm_a2', tgl: '2027-01-02', vehicle_plate_number: 'B 1234 XYZ', sku: 'SKU-1', nama: 'Produk 1', lok: 'A02', qty: 400, by: 'Agung', ancanthoDone: false },
      { id: 'm_a3', tgl: '2027-01-02', vehicle_plate_number: 'B 1234 XYZ', sku: 'SKU-2', nama: 'Produk 2', lok: 'B01', qty: 250, by: 'Agung', ancanthoDone: false },
    ],
  };

  const res = executeCreateArrivalFromReceipts(wh, 'gp1', {
    ...BASE_OPTS,
    mode: 'create',
    tgl: '2027-01-02',
    vehiclePlate: 'B 1234 XYZ',
    supplier: 'KALIDERES',
    sjs: [
      {
        sjNumber: 'SJ-2027-001',
        pos: [
          {
            poNumber: 'PO-2027-101',
            items: [
              { sku: 'SKU-1', nama: 'Produk 1', docQty: 1000, receiptIds: ['m_a1', 'm_a2'] },
              { sku: 'SKU-2', nama: 'Produk 2', docQty: 300, receiptIds: ['m_a3'] }, // -50 variance!
            ],
          },
        ],
      },
    ],
    idempotencyKey: 'idem_create_001',
  });

  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.linkedReceiptsCount, 3);
  assert.equal(res.createdLinesCount, 2);
  assert.equal(res.totalActualQty, 1250);
  assert.equal(res.totalDocQty, 1300);
  assert.equal(res.totalVariance, -50);
  assert.equal(res.hasUnverifiedDocQty, false);
  assert.equal(res.stockChanged, false);
  assert.equal(res.newReceiptsCreated, 0);
  assert.equal(res.autoDone, false);

  // Stock & Barang Masuk count strictly unchanged, and all 3 rows are linked & NOT done
  const masuk = wh.masuk as any[];
  assert.equal(masuk.length, 3);
  assert.equal(masuk.reduce((s, r) => s + r.qty, 0), 1250);
  for (const m of masuk) {
    assert.ok(m.inboundLineId);
    assert.equal(m.arrivalId, res.arrivalId);
    assert.equal(m.ancanthoDone, false);
  }

  // Reconciliation immediately detects variance (-50) and keeps SJ open (NOT DONE!)
  const insp = inspectSuratJalanForCompletion(wh, 'gp1', datedKey({ noDoc: 'SJ-2027-001', tgl: '2027-01-02' }), res.arrivalId);
  assert.ok(insp);
  assert.equal(insp.alreadyClosed, false);
  assert.equal(insp.qtySj, 1300);
  assert.equal(insp.qtyAktual, 1250);
  assert.equal(insp.selisih, -50);
  assert.equal(insp.readinessCategory, 'SIAP_DONE_SELISIH');

  // Unregistered panel is now empty (all 3 receipts linked!)
  assert.equal(buildUnregisteredPlateRecaps(wh.inboundRegister as any[], wh.masuk as any[]).length, 0);

  // Idempotency replay returns ok without duplicating lines
  const replay = executeCreateArrivalFromReceipts(wh, 'gp1', {
    ...BASE_OPTS,
    mode: 'create',
    tgl: '2027-01-02',
    vehiclePlate: 'B 1234 XYZ',
    supplier: 'KALIDERES',
    sjs: [
      {
        sjNumber: 'SJ-2027-001',
        pos: [{ poNumber: 'PO-2027-101', items: [{ sku: 'SKU-1', docQty: 1000, receiptIds: ['m_a1', 'm_a2'] }] }],
      },
    ],
    idempotencyKey: 'idem_create_001',
  });
  assert.equal(replay.ok, true);
  if (replay.ok) assert.equal(replay.idempotentReplay, true);
  assert.equal((wh.inboundRegister as any[]).length, 2);
});

test('Simpan Draft without Qty Dokumen SJ marks DATA_BELUM_LENGKAP (qty=0, blocks DONE) while linking Barang Masuk', () => {
  const wh: Record<string, unknown> = {
    inboundRegister: [],
    suppliers: [],
    auditLogs: [],
    masuk: [
      { id: 'm_d1', tgl: '2027-01-02', vehicle_plate_number: 'B 7777 DRF', sku: 'SKU-D1', nama: 'Draft Item', lok: 'D01', qty: 500, by: 'Agung', ancanthoDone: false },
    ],
  };

  const res = executeCreateArrivalFromReceipts(wh, 'gp1', {
    ...BASE_OPTS,
    mode: 'draft',
    tgl: '2027-01-02',
    vehiclePlate: 'B 7777 DRF',
    supplier: '',
    sjs: [
      {
        sjNumber: 'SJ-DRAFT-77',
        pos: [{ poNumber: '', items: [{ sku: 'SKU-D1', docQty: 0, receiptIds: ['m_d1'] }] }],
      },
    ],
    idempotencyKey: 'idem_draft_001',
  });

  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.hasUnverifiedDocQty, true);
  assert.equal(res.dataIncomplete, true);
  assert.equal(res.totalDocQty, 0);
  assert.equal(res.totalActualQty, 500);
  assert.ok(res.missingFields.includes('Qty Dokumen SJ'));
  assert.ok(res.missingFields.includes('Supplier'));

  const reg = (wh.inboundRegister as any[])[0];
  assert.equal(reg.qty, 0); // NEVER copied 500 into Qty SJ!
  assert.equal(reg.dataIncomplete, true);
  assert.equal(reg.draftStatus, 'DATA_BELUM_LENGKAP');

  // Must NOT auto-declare matched and must block DONE until Qty Dokumen is filled
  const insp = inspectSuratJalanForCompletion(wh, 'gp1', datedKey(reg), res.arrivalId);
  assert.ok(insp);
  assert.equal(insp.alreadyClosed, false);
  assert.equal(insp.canComplete, false);
  assert.equal(insp.readinessCategory, 'DATA_BELUM_LENGKAP');
  assert.ok(insp.blockers.some((b) => b.code === 'DATA_BELUM_LENGKAP'));

  const arrivals = buildVehicleArrivals(wh.inboundRegister as any[], wh.masuk as any[]);
  assert.equal(arrivals.length, 1);
  assert.equal(arrivals[0].totalReceivedQty, 500);
  assert.equal(arrivals[0].totalExpectedQty, 0);
  assert.equal(arrivals[0].readinessCategory, 'DATA_BELUM_LENGKAP');
});

test('Anti-duplication guards: blocks double-linked receipts, duplicate Receiving ID, cross-arrival mixing, and warns on duplicate SJ', () => {
  const wh: Record<string, unknown> = {
    inboundRegister: [
      {
        id: 'reg_exist_1',
        arrivalId: 'RCV-20270102-EXIST',
        receivingId: 'RCV-20270102-EXIST',
        sjNumber: 'SJ-EXIST-1',
        noDoc: 'SJ-EXIST-1',
        poNumber: 'PO-EXIST-1',
        tgl: '2027-01-02',
        supplier: 'GP1',
        vehicle_plate_number: 'B 8888 DUP',
        sku: 'SKU-X',
        nama: 'Produk X',
        qty: 100,
        sjCompleted: true,
      },
    ],
    suppliers: [],
    auditLogs: [],
    masuk: [
      { id: 'm_already', inboundLineId: 'reg_exist_1', arrivalId: 'RCV-20270102-EXIST', tgl: '2027-01-02', vehicle_plate_number: 'B 8888 DUP', sku: 'SKU-X', nama: 'Produk X', lok: 'X01', qty: 100, by: 'Agung', ancanthoDone: false },
      { id: 'm_free_1', tgl: '2027-01-02', vehicle_plate_number: 'B 8888 DUP', sku: 'SKU-X', nama: 'Produk X', lok: 'X02', qty: 100, by: 'Agung', ancanthoDone: false },
      { id: 'm_other_day', tgl: '2027-01-03', vehicle_plate_number: 'B 8888 DUP', sku: 'SKU-X', nama: 'Produk X', lok: 'X03', qty: 50, by: 'Agung', ancanthoDone: false },
    ],
  };

  // 1. Rejects receipt already linked to another SJ
  const doubleLink = executeCreateArrivalFromReceipts(wh, 'gp1', {
    ...BASE_OPTS,
    mode: 'create',
    tgl: '2027-01-02',
    vehiclePlate: 'B 8888 DUP',
    supplier: 'GP1',
    sjs: [{ sjNumber: 'SJ-NEW-1', pos: [{ poNumber: 'PO-1', items: [{ sku: 'SKU-X', docQty: 100, receiptIds: ['m_already'] }] }] }],
    idempotencyKey: 'idem_dbl_1',
  });
  assert.equal(doubleLink.ok, false);
  if (!doubleLink.ok) assert.equal(doubleLink.status, 409);

  // 2. Rejects duplicate Receiving ID
  const dupRcv = executeCreateArrivalFromReceipts(wh, 'gp1', {
    ...BASE_OPTS,
    mode: 'create',
    receivingId: 'RCV-20270102-EXIST',
    tgl: '2027-01-02',
    vehiclePlate: 'B 8888 DUP',
    supplier: 'GP1',
    sjs: [{ sjNumber: 'SJ-NEW-2', pos: [{ poNumber: 'PO-2', items: [{ sku: 'SKU-X', docQty: 100, receiptIds: ['m_free_1'] }] }] }],
    idempotencyKey: 'idem_dbl_2',
  });
  assert.equal(dupRcv.ok, false);
  if (!dupRcv.ok) assert.equal(dupRcv.status, 409);

  // 3. Rejects mixing receipts from different arrival dates
  const crossDay = executeCreateArrivalFromReceipts(wh, 'gp1', {
    ...BASE_OPTS,
    mode: 'create',
    tgl: '2027-01-02',
    vehiclePlate: 'B 8888 DUP',
    supplier: 'GP1',
    sjs: [{ sjNumber: 'SJ-NEW-3', pos: [{ poNumber: 'PO-3', items: [{ sku: 'SKU-X', docQty: 150, receiptIds: ['m_free_1', 'm_other_day'] }] }] }],
    idempotencyKey: 'idem_dbl_3',
  });
  assert.equal(crossDay.ok, false);
  if (!crossDay.ok) assert.equal(crossDay.status, 400);

  // 4. Detects duplicate SJ + SKU conflict and requires explicit confirmation override
  const dupSjWarn = executeCreateArrivalFromReceipts(wh, 'gp1', {
    ...BASE_OPTS,
    mode: 'create',
    tgl: '2027-01-02',
    vehiclePlate: 'B 8888 DUP',
    supplier: 'GP1',
    sjs: [{ sjNumber: 'SJ-EXIST-1', pos: [{ poNumber: 'PO-EXIST-1', items: [{ sku: 'SKU-X', docQty: 100, receiptIds: ['m_free_1'] }] }] }],
    idempotencyKey: 'idem_dbl_4',
  });
  assert.equal(dupSjWarn.ok, false);
  if (!dupSjWarn.ok) {
    assert.equal(dupSjWarn.status, 409);
    assert.ok(Array.isArray(dupSjWarn.conflicts) && dupSjWarn.conflicts.length === 1);
  }
});

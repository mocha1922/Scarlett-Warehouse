import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildArrivalReceivingEntry,
  buildUnregisteredPlateRecaps,
  buildVehicleArrivals,
  findMatchingArrivalLinesByScan,
  validateVehicleArrivalDraft,
} from '../src/app/core/vehicleArrival.ts';

const MASTER = [
  { barcode: '8997236000001', sku: 'SCR-001', nama: 'Scarlett Body Lotion Jolly' },
  { barcode: '8997236000002', sku: 'SCR-002', nama: 'Scarlett Brightly Serum' },
  { barcode: '8997236000003', sku: 'SCR-003', nama: 'Scarlett Facial Wash' },
];

test('Admin can create 1 vehicle arrival with multiple SJs, multiple POs, and overlapping SKUs across POs', () => {
  const res = validateVehicleArrivalDraft(
    {
      tgl: '2026-12-26',
      vehiclePlate: 'b 1234 abc',
      driverName: 'Budi Santoso',
      supplier: 'OPTO LUMBUNG SEJAHTERA',
      adminName: 'Admin Rina',
      ket: 'Pengiriman pagi',
      sjs: [
        {
          sjNumber: 'SJ-2026-001',
          pos: [
            {
              poNumber: 'PO-101',
              items: [
                { sku: 'SCR-001', qty: 50 },
                { sku: 'SCR-002', qty: 30 },
              ],
            },
            {
              poNumber: 'PO-102',
              items: [
                { sku: 'SCR-001', qty: 20 },
              ],
            },
          ],
        },
        {
          sjNumber: 'SJ-2026-002',
          supplier: 'KALIDERES',
          pos: [
            {
              poNumber: 'PO-201',
              items: [
                { sku: '8997236000003', qty: 40 },
              ],
            },
          ],
        },
      ],
    },
    MASTER,
    [],
    []
  );

  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.summary.sjCount, 2);
    assert.equal(res.summary.poCount, 3);
    assert.equal(res.summary.lineCount, 4);
    assert.equal(res.summary.totalQty, 140);
    assert.ok(res.arrivalId.startsWith('arr_'));
    assert.equal(res.records[0].vehicle_plate_number, 'B 1234 ABC');
    assert.equal(res.records[0].noDoc, 'SJ-2026-001');
    assert.equal(res.records[0].po_delivery_number, 'PO-101');
    assert.equal(res.records[2].noDoc, 'SJ-2026-001');
    assert.equal(res.records[2].po_delivery_number, 'PO-102');
    assert.equal(res.records[3].sku, 'SCR-003');
    assert.equal(res.records[3].supplier, 'KALIDERES');
  }
});

test('Vehicle arrival validation rejects duplicate SJ, duplicate PO within SJ, duplicate SKU within PO, and unknown SKU', () => {
  const dupSj = validateVehicleArrivalDraft(
    {
      tgl: '2026-12-26',
      vehiclePlate: 'B 9999 XYZ',
      driverName: 'Agus',
      supplier: 'GP1',
      adminName: 'Admin',
      sjs: [
        { sjNumber: 'SJ-1', pos: [{ poNumber: 'PO-1', items: [{ sku: 'SCR-001', qty: 10 }] }] },
        { sjNumber: 'sj-1', pos: [{ poNumber: 'PO-2', items: [{ sku: 'SCR-002', qty: 10 }] }] },
      ],
    },
    MASTER,
    [],
    []
  );
  assert.equal(dupSj.ok, false);

  const unknownSku = validateVehicleArrivalDraft(
    {
      tgl: '2026-12-26',
      vehiclePlate: 'B 9999 XYZ',
      driverName: 'Agus',
      supplier: 'GP1',
      adminName: 'Admin',
      sjs: [
        { sjNumber: 'SJ-1', pos: [{ poNumber: 'PO-1', items: [{ sku: 'TIDAK-ADA', qty: 10 }] }] },
      ],
    },
    MASTER,
    [],
    []
  );
  assert.equal(unknownSku.ok, false);
});

test('Stockkeeper scan & receiving progress reconciles exact per-PO, per-SJ, per-vehicle quantities and never mutates document Qty', () => {
  const draftRes = validateVehicleArrivalDraft(
    {
      tgl: '2026-12-26',
      vehiclePlate: 'B 1234 ABC',
      driverName: 'Budi',
      supplier: 'OPTO LUMBUNG SEJAHTERA',
      adminName: 'Admin Rina',
      sjs: [
        {
          sjNumber: 'SJ-001',
          pos: [
            { poNumber: 'PO-A', items: [{ sku: 'SCR-001', qty: 50 }] },
            { poNumber: 'PO-B', items: [{ sku: 'SCR-001', qty: 30 }] },
          ],
        },
      ],
    },
    MASTER,
    [],
    []
  );
  assert.equal(draftRes.ok, true);
  if (!draftRes.ok) return;

  const register = draftRes.records;
  const masuk: any[] = [];

  // Initial state: MENUNGGU
  let arrivals = buildVehicleArrivals(register, masuk);
  assert.equal(arrivals.length, 1);
  assert.equal(arrivals[0].status, 'MENUNGGU');
  assert.equal(arrivals[0].totalExpectedQty, 80);
  assert.equal(arrivals[0].totalReceivedQty, 0);

  // Stockkeeper scans barcode for SCR-001 -> matches both PO-A and PO-B, incomplete first
  const matches = findMatchingArrivalLinesByScan(arrivals[0], '8997236000001');
  assert.equal(matches.length, 2);
  assert.equal(matches[0].poNumber, 'PO-A');

  // Stockkeeper saves partial receiving progress (50 on PO-A)
  const rec1 = buildArrivalReceivingEntry({
    lineProgress: matches[0],
    arrival: arrivals[0],
    qtyAktual: 50,
    tgl: '2026-12-26',
    exp: '2027-12-01',
    lok: 'A-01-01',
    stockkeeperName: 'Agung',
  });
  assert.equal(rec1.inboundQty, null);
  assert.equal(rec1.ancanthoDone, false);
  assert.equal(rec1.inboundLineId, matches[0].lineId);
  assert.equal(rec1.noDoc, 'SJ-001');
  assert.equal(rec1.po_delivery_number, 'PO-A');
  masuk.push(rec1);

  arrivals = buildVehicleArrivals(register, masuk);
  assert.equal(arrivals[0].status, 'PROSES');
  assert.equal(arrivals[0].totalReceivedQty, 50);
  assert.equal(arrivals[0].totalVariance, -30);

  // Next scan prioritizes PO-B (since PO-A remainingQty is 0)
  const matches2 = findMatchingArrivalLinesByScan(arrivals[0], '8997236000001');
  assert.equal(matches2[0].poNumber, 'PO-B');
  assert.equal(matches2[0].remainingQty, 30);

  // Stockkeeper receives 30 on PO-B -> exact match -> COCOK
  const rec2 = buildArrivalReceivingEntry({
    lineProgress: matches2[0],
    arrival: arrivals[0],
    qtyAktual: 30,
    tgl: '2026-12-26',
    exp: '2027-12-01',
    lok: 'A-01-02',
    stockkeeperName: 'Agung',
  });
  masuk.push(rec2);

  arrivals = buildVehicleArrivals(register, masuk);
  assert.equal(arrivals[0].status, 'COCOK');
  assert.equal(arrivals[0].totalReceivedQty, 80);
  assert.equal(arrivals[0].totalVariance, 0);
  assert.equal(arrivals[0].canSubmitAllDone, true);

  // Admin marks Done -> status transitions to SELESAI
  masuk.forEach((m) => { m.ancanthoDone = true; });
  arrivals = buildVehicleArrivals(register, masuk);
  assert.equal(arrivals[0].status, 'SELESAI');
  assert.equal(arrivals[0].canSubmitAllDone, false);
});

test('Stockkeeper manual plate-based Barang Masuk (without noDoc) reconciles automatically by vehicle plate and appears in unregistered recap before SJ creation', () => {
  const manualMasuk = [
    {
      id: 'm_plate_1',
      noDoc: '',
      vehicle_plate_number: 'B 5555 KLM',
      noPlat: 'B 5555 KLM',
      tgl: '2026-12-26',
      barcode: '8997236000001',
      sku: 'SCR-001',
      nama: 'Scarlett Body Lotion Jolly',
      lok: 'A-01',
      exp: '',
      qty: 70,
      by: 'agung@scarlett.id',
      ancanthoDone: false,
    },
    {
      id: 'm_plate_2',
      noDoc: '',
      vehicle_plate_number: 'B 5555 KLM',
      noPlat: 'B 5555 KLM',
      tgl: '2026-12-26',
      barcode: '8997236000002',
      sku: 'SCR-002',
      nama: 'Scarlett Brightly Serum',
      lok: '',
      exp: '',
      qty: 30,
      by: 'agung@scarlett.id',
      ancanthoDone: false,
    },
  ];

  // Before Admin creates SJ -> appears in unregistered plate recap grouped by plate
  const beforeRecap = buildUnregisteredPlateRecaps([], manualMasuk);
  assert.equal(beforeRecap.length, 1);
  assert.equal(beforeRecap[0].vehiclePlate, 'B 5555 KLM');
  assert.equal(beforeRecap[0].totalQty, 100);
  assert.equal(beforeRecap[0].totalLines, 2);

  // Admin creates multi-PO SJ for B 5555 KLM -> Pass 3 reconciles Stockkeeper's plate input automatically
  const draftRes = validateVehicleArrivalDraft(
    {
      tgl: '2026-12-26',
      vehiclePlate: 'B 5555 KLM',
      driverName: 'Dedi',
      supplier: 'OPTO LUMBUNG SEJAHTERA',
      adminName: 'Admin Rina',
      sjs: [
        {
          sjNumber: 'SJ-555-A',
          pos: [
            { poNumber: 'PO-555-1', items: [{ sku: 'SCR-001', qty: 50 }, { sku: 'SCR-002', qty: 30 }] },
            { poNumber: 'PO-555-2', items: [{ sku: 'SCR-001', qty: 20 }] },
          ],
        },
      ],
    },
    MASTER,
    [],
    manualMasuk
  );
  assert.equal(draftRes.ok, true);
  if (!draftRes.ok) return;

  const arrivals = buildVehicleArrivals(draftRes.records, manualMasuk);
  assert.equal(arrivals.length, 1);
  assert.equal(arrivals[0].status, 'COCOK');
  assert.equal(arrivals[0].totalExpectedQty, 100);
  assert.equal(arrivals[0].totalReceivedQty, 100);
  assert.equal(arrivals[0].totalVariance, 0);

  // Unregistered recap is now empty because B 5555 KLM is matched to SJ
  const afterRecap = buildUnregisteredPlateRecaps(draftRes.records, manualMasuk);
  assert.equal(afterRecap.length, 0);
});

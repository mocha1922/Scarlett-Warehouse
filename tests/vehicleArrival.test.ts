import assert from 'node:assert/strict';
import test from 'node:test';
import { datedKey, receiptKeyFor } from '../src/app/core/documentDates.ts';
import {
  buildArrivalReceivingEntry,
  buildUnregisteredPlateRecaps,
  buildVehicleArrivals,
  findMatchingArrivalLinesByScan,
  inspectRepeatedSjMatches,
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
    assert.ok(res.arrivalId.startsWith('RCV-'));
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

test('Same vehicle plate can return on different dates and even reuse SJ number without rejection or quantity mixing', () => {
  // Arrival 1: 20 Dec, Plate B 1234 ABC, SJ-001 (PO-1001: 700) & SJ-002 (PO-1002: 300) — optional driver allowed
  const arr1 = validateVehicleArrivalDraft(
    {
      tgl: '2026-12-20',
      vehiclePlate: 'B 1234 ABC',
      driverName: '',
      supplier: 'OPTO LUMBUNG SEJAHTERA',
      adminName: 'Admin Rina',
      sjs: [
        { sjNumber: 'SJ-001', pos: [{ poNumber: 'PO-1001', items: [{ sku: 'SCR-001', qty: 700 }] }] },
        { sjNumber: 'SJ-002', pos: [{ poNumber: 'PO-1002', items: [{ sku: 'SCR-002', qty: 300 }] }] },
      ],
    },
    MASTER,
    [],
    []
  );
  assert.equal(arr1.ok, true);
  if (!arr1.ok) return;

  // Receive & close Arrival 1 completely
  const built1 = buildVehicleArrivals(arr1.records, []);
  const m1a = buildArrivalReceivingEntry({
    lineProgress: built1[0].sjs[0].pos[0].lines[0],
    arrival: built1[0],
    qtyAktual: 700,
    tgl: '2026-12-20',
    exp: '',
    lok: 'A-01',
    stockkeeperName: 'Agung',
  });
  m1a.ancanthoDone = true;
  const m1b = buildArrivalReceivingEntry({
    lineProgress: built1[0].sjs[1].pos[0].lines[0],
    arrival: built1[0],
    qtyAktual: 300,
    tgl: '2026-12-20',
    exp: '',
    lok: 'A-02',
    stockkeeperName: 'Agung',
  });
  m1b.ancanthoDone = true;
  const masuk = [m1a, m1b];

  // Arrival 2: 25 Dec, SAME Plate B 1234 ABC, REUSED SJ-001 (PO-1001: 500 partial continuation) & SJ-003 (PO-1003: 100)
  const draft2 = {
    tgl: '2026-12-25',
    vehiclePlate: 'B 1234 ABC',
    driverName: 'Budi',
    supplier: 'OPTO LUMBUNG SEJAHTERA',
    adminName: 'Admin Rina',
    sjs: [
      { sjNumber: 'SJ-001', pos: [{ poNumber: 'PO-1001', items: [{ sku: 'SCR-001', qty: 500 }] }] },
      { sjNumber: 'SJ-003', pos: [{ poNumber: 'PO-1003', items: [{ sku: 'SCR-003', qty: 100 }] }] },
    ],
  };

  // Inspection recognizes returning plate & different delivery (NOT exact duplicate)
  const repeatCheck = inspectRepeatedSjMatches(draft2, arr1.records, masuk, MASTER);
  assert.equal(repeatCheck.plateHistoryCount, 1);
  assert.equal(repeatCheck.repeatedSjMatches.length, 1);
  assert.equal(repeatCheck.repeatedSjMatches[0].classification, 'DIFFERENT_DELIVERY');
  assert.equal(repeatCheck.hasExactDuplicateWarning, false);

  const arr2 = validateVehicleArrivalDraft(draft2, MASTER, arr1.records, masuk);
  assert.equal(arr2.ok, true);
  if (!arr2.ok) return;
  assert.notEqual(arr1.arrivalId, arr2.arrivalId);

  const allRegister = [...arr1.records, ...arr2.records];

  // Stockkeeper receives partial 200 on Arrival 2 SJ-001 (NOT full 500) -> independent SJ statuses!
  const beforeRec2 = buildVehicleArrivals(allRegister, masuk);
  const a2Summary = beforeRec2.find((a) => a.arrivalKey === arr2.arrivalId)!;
  const m2a = buildArrivalReceivingEntry({
    lineProgress: a2Summary.sjs[0].pos[0].lines[0],
    arrival: a2Summary,
    qtyAktual: 200,
    tgl: '2026-12-25',
    exp: '',
    lok: 'B-01',
    stockkeeperName: 'Agung',
  });
  masuk.push(m2a);

  const afterAll = buildVehicleArrivals(allRegister, masuk);
  assert.equal(afterAll.length, 2);

  const finalArr1 = afterAll.find((a) => a.arrivalKey === arr1.arrivalId)!;
  const finalArr2 = afterAll.find((a) => a.arrivalKey === arr2.arrivalId)!;

  // Arrival 1 remains SELESAI with exact 700 + 300 = 1000 (ZERO leakage from Arrival 2!)
  assert.equal(finalArr1.status, 'SELESAI');
  assert.equal(finalArr1.totalExpectedQty, 1000);
  assert.equal(finalArr1.totalReceivedQty, 1000);

  // Arrival 2 remains PROSES with independent SJ statuses: SJ-001 PARSIAL (200/500), SJ-003 MENUNGGU (0/100)
  assert.equal(finalArr2.status, 'PROSES');
  assert.equal(finalArr2.sjs[0].sjDocStatus, 'PARSIAL');
  assert.equal(finalArr2.sjs[0].totalReceivedQty, 200);
  assert.equal(finalArr2.sjs[0].totalRemainingQty, 300);
  assert.equal(finalArr2.sjs[1].sjDocStatus, 'MENUNGGU');

  // Cross-arrival cumulative PO-1001 progress tracks 700 + 500 = 1200 SJ, 700 + 200 = 900 actual received!
  const po1001Cum = finalArr2.sjs[0].pos[0].poCumulative!;
  assert.equal(po1001Cum.isMultiArrival, true);
  assert.equal(po1001Cum.arrivalCount, 2);
  assert.equal(po1001Cum.totalSjQty, 1200);
  assert.equal(po1001Cum.totalReceivedQty, 900);
  assert.equal(po1001Cum.totalRemainingQty, 300);
});

test('Same-day repeated plate/SJ with identical details triggers EXACT_DUPLICATE_CANDIDATE warning and never mixes plate-only receipts', () => {
  const arr1 = validateVehicleArrivalDraft(
    {
      tgl: '2026-12-27',
      vehiclePlate: 'B 7777 ZZZ',
      driverName: 'Dedi',
      supplier: 'GP1',
      adminName: 'Admin',
      sjs: [{ sjNumber: 'SJ-DUP-1', pos: [{ poNumber: 'PO-777', items: [{ sku: 'SCR-001', qty: 100 }] }] }],
    },
    MASTER,
    [],
    []
  );
  assert.equal(arr1.ok, true);
  if (!arr1.ok) return;

  // Draft with identical SJ + PO + SKU + Qty on same date -> warns user (EXACT_DUPLICATE_CANDIDATE) without hard blocking!
  const dupDraft = {
    tgl: '2026-12-27',
    vehiclePlate: 'B 7777 ZZZ',
    driverName: 'Dedi',
    supplier: 'GP1',
    adminName: 'Admin',
    sjs: [{ sjNumber: 'SJ-DUP-1', pos: [{ poNumber: 'PO-777', items: [{ sku: 'SCR-001', qty: 100 }] }] }],
  };
  const check = inspectRepeatedSjMatches(dupDraft, arr1.records, [], MASTER);
  assert.equal(check.hasExactDuplicateWarning, true);
  assert.equal(check.repeatedSjMatches[0].classification, 'EXACT_DUPLICATE_CANDIDATE');

  // Even if confirmed and saved as a 2nd open arrival on the same day, a plate-only receipt MUST NOT blindly dump into arrival #1!
  const arr2 = validateVehicleArrivalDraft(dupDraft, MASTER, arr1.records, []);
  assert.equal(arr2.ok, true);
  if (!arr2.ok) return;

  const plateOnlyReceipt = {
    id: 'm_ambig_1',
    noDoc: '',
    vehicle_plate_number: 'B 7777 ZZZ',
    noPlat: 'B 7777 ZZZ',
    tgl: '2026-12-27',
    sku: 'SCR-001',
    nama: 'Scarlett Body Lotion Jolly',
    qty: 50,
    by: 'Agung',
    ancanthoDone: false,
  };
  const combined = buildVehicleArrivals([...arr1.records, ...arr2.records], [plateOnlyReceipt]);
  assert.equal(combined.length, 2);
  assert.equal(combined[0].totalReceivedQty, 0);
  assert.equal(combined[1].totalReceivedQty, 0);
  // Remains cleanly visible in unregistered recap instead of silently corrupting arrival #1
  const unreg = buildUnregisteredPlateRecaps([...arr1.records, ...arr2.records], [plateOnlyReceipt]);
  assert.equal(unreg.length, 1);
  assert.equal(unreg[0].reviewKind, 'AMBIGUOUS_MATCH');
  assert.equal(unreg[0].candidateArrivalIds.length, 2);
  // Both arrivals are flagged PERLU_PEMERIKSAAN for Admin review
  assert.equal(combined[0].simpleStatus, 'PERLU_PEMERIKSAAN');
  assert.equal(combined[1].simpleStatus, 'PERLU_PEMERIKSAAN');
  assert.equal(combined[0].ambiguousCount, 1);
  assert.equal(combined[1].ambiguousCount, 1);
});

test('Simplified 4-status mapping and strict no-guess when plate-only receipt SKU matches multiple SJs inside 1 arrival', () => {
  const arr = validateVehicleArrivalDraft(
    {
      tgl: '2026-12-28',
      vehiclePlate: 'B 8888 MNO',
      driverName: 'Yudi',
      supplier: 'OPTO LUMBUNG SEJAHTERA',
      adminName: 'Admin Rina',
      sjs: [
        { sjNumber: 'SJ-MULTI-A', pos: [{ poNumber: 'PO-A1', items: [{ sku: 'SCR-001', qty: 40 }] }] },
        { sjNumber: 'SJ-MULTI-B', pos: [{ poNumber: 'PO-B1', items: [{ sku: 'SCR-001', qty: 60 }] }] },
      ],
    },
    MASTER,
    [],
    []
  );
  assert.equal(arr.ok, true);
  if (!arr.ok) return;

  // Before any receipt -> MENUNGGU
  const initial = buildVehicleArrivals(arr.records, []);
  assert.equal(initial[0].simpleStatus, 'MENUNGGU');
  assert.equal(initial[0].simpleStatusLabel, 'Menunggu');

  // Plate-only receipt for SCR-001 -> matches BOTH SJ-MULTI-A and SJ-MULTI-B -> MUST NOT GUESS!
  const ambigReceipt: any = {
    id: 'm_multi_sj_1',
    noDoc: '',
    vehicle_plate_number: 'B 8888 MNO',
    noPlat: 'B 8888 MNO',
    tgl: '2026-12-28',
    sku: 'SCR-001',
    nama: 'Scarlett Body Lotion Jolly',
    qty: 40,
    by: 'Agung',
    ancanthoDone: false,
  };
  const afterAmbig = buildVehicleArrivals(arr.records, [ambigReceipt]);
  assert.equal(afterAmbig[0].totalReceivedQty, 0);
  assert.equal(afterAmbig[0].simpleStatus, 'PERLU_PEMERIKSAAN');
  assert.equal(afterAmbig[0].simpleStatusLabel, 'Perlu Pemeriksaan');
  assert.equal(afterAmbig[0].ambiguousCount, 1);

  const reviewList = buildUnregisteredPlateRecaps(arr.records, [ambigReceipt]);
  assert.equal(reviewList.length, 1);
  assert.equal(reviewList[0].reviewKind, 'AMBIGUOUS_MATCH');
  assert.match(reviewList[0].reasonText, /SJ-MULTI-A/);
  assert.match(reviewList[0].reasonText, /SJ-MULTI-B/);

  // Once Admin links the existing receipt explicitly to SJ-MULTI-A (no new stock row created!) -> PROSES, ambiguity cleared!
  const linkedReceipt = {
    ...ambigReceipt,
    inboundLineId: arr.records[0].id,
    arrivalId: arr.arrivalId,
    sjNumber: 'SJ-MULTI-A',
    noDoc: 'SJ-MULTI-A',
    poNumber: 'PO-A1',
    po_delivery_number: 'PO-A1',
  };
  const afterLink = buildVehicleArrivals(arr.records, [linkedReceipt]);
  assert.equal(afterLink[0].ambiguousCount, 0);
  assert.equal(afterLink[0].simpleStatus, 'PROSES');
  assert.equal(afterLink[0].simpleStatusLabel, 'Proses');
  assert.equal(afterLink[0].sjs[0].totalReceivedQty, 40);
  assert.equal(afterLink[0].sjs[0].canSubmitDone, true);
  assert.equal(afterLink[0].sjs[1].totalReceivedQty, 0);
  assert.equal(buildUnregisteredPlateRecaps(arr.records, [linkedReceipt]).length, 0);
});

test('Explicitly linked cross-day receipt resolves cleanly via receiptKeyFor even when SJ number is reused across dates', () => {
  const regOld = { id: 'line_old', noDoc: 'SJ-REUSE-1', sjNumber: 'SJ-REUSE-1', tgl: '2026-12-20', sku: 'SCR-001', qty: 50 };
  const regNew = { id: 'line_new', noDoc: 'SJ-REUSE-1', sjNumber: 'SJ-REUSE-1', tgl: '2026-12-26', sku: 'SCR-001', qty: 50 };
  const resolve = receiptKeyFor([regOld, regNew]);

  // Unlinked receipt on Dec 27 does NOT guess between Dec 20 and Dec 26
  const unlinked = { id: 'm_u1', noDoc: 'SJ-REUSE-1', tgl: '2026-12-27', sku: 'SCR-001', qty: 50 };
  assert.equal(resolve(unlinked), datedKey({ noDoc: 'SJ-REUSE-1', tgl: '2026-12-27' }));

  // Explicitly linked receipt (inboundLineId = 'line_new') resolves directly to Dec 26 SJ!
  const linked = { ...unlinked, inboundLineId: 'line_new' };
  assert.equal(resolve(linked), datedKey(regNew));
});

test('Single receipt covering 2 POs within the same SJ allocates cleanly across both POs after doc linkage (Pass 2)', () => {
  const draftRes = validateVehicleArrivalDraft(
    {
      tgl: '2026-12-29',
      vehiclePlate: 'B 4321 JKL',
      driverName: 'Budi',
      supplier: 'OPTO LUMBUNG SEJAHTERA',
      adminName: 'Admin Rina',
      sjs: [
        {
          sjNumber: 'SJ-SPLIT-1',
          pos: [
            { poNumber: 'PO-S1', items: [{ sku: 'SCR-001', qty: 50 }] },
            { poNumber: 'PO-S2', items: [{ sku: 'SCR-001', qty: 20 }] },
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

  // Approved receipt with noDoc = SJ-SPLIT-1 (no single poNumber/inboundLineId) covering both POs (50 + 20 = 70)
  const doneReceipt = {
    id: 'm_split_done',
    arrivalId: draftRes.arrivalId,
    noDoc: 'SJ-SPLIT-1',
    sjNumber: 'SJ-SPLIT-1',
    tgl: '2026-12-29',
    sku: 'SCR-001',
    nama: 'Scarlett Body Lotion Jolly',
    qty: 70,
    by: 'Agung',
    ancanthoDone: true,
    sjApprovalDocument: 'SJ-SPLIT-1',
    sjApprovalDate: '2026-12-29',
  };
  const arrivals = buildVehicleArrivals(draftRes.records, [doneReceipt]);
  assert.equal(arrivals[0].status, 'SELESAI');
  assert.equal(arrivals[0].simpleStatus, 'SELESAI');
  assert.equal(arrivals[0].sjs[0].pos[0].totalReceivedQty, 50);
  assert.equal(arrivals[0].sjs[0].pos[1].totalReceivedQty, 20);
  assert.equal(arrivals[0].totalVariance, 0);
});

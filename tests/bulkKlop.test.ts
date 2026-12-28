import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyBulkKlopSubmission,
  buildBulkKlopCatalog,
  evaluateBulkKlopSelection,
} from '../src/app/core/bulkKlop.ts';
import { datedKey } from '../src/app/core/documentDates.ts';

function sampleWarehouse() {
  const inboundRegister = [
    // SJ-OLD-1 (COCOK — legacy pending)
    { id: 'reg_1', tgl: '2026-11-10', noDoc: 'SJ-OLD-1', sjNumber: 'SJ-OLD-1', poNumber: 'PO-100', po_delivery_number: 'PO-100', supplier: 'OPTO LUMBUNG SEJAHTERA', vehicle_plate_number: 'B 1111 AA', driver_name: 'Budi', sku: 'SCR-001', barcode: '8991', nama: 'Lotion Jolly', qty: 50 },
    { id: 'reg_2', tgl: '2026-11-10', noDoc: 'SJ-OLD-1', sjNumber: 'SJ-OLD-1', poNumber: 'PO-101', po_delivery_number: 'PO-101', supplier: 'OPTO LUMBUNG SEJAHTERA', vehicle_plate_number: 'B 1111 AA', driver_name: 'Budi', sku: 'SCR-002', barcode: '8992', nama: 'Serum Brightly', qty: 30 },
    // SJ-OLD-2 (COCOK via Stockkeeper plate-only input without noDoc!)
    { id: 'reg_3', tgl: '2026-11-12', noDoc: 'SJ-OLD-2', sjNumber: 'SJ-OLD-2', poNumber: 'PO-200', po_delivery_number: 'PO-200', supplier: 'KALIDERES', vehicle_plate_number: 'B 2222 BB', driver_name: 'Agus', sku: 'SCR-001', barcode: '8991', nama: 'Lotion Jolly', qty: 40 },
    // SJ-DIFF-3 (SELISIH — actual 25 vs expected 30)
    { id: 'reg_4', tgl: '2026-11-15', noDoc: 'SJ-DIFF-3', sjNumber: 'SJ-DIFF-3', poNumber: 'PO-300', po_delivery_number: 'PO-300', supplier: 'GP1', vehicle_plate_number: 'B 3333 CC', driver_name: 'Dedi', sku: 'SCR-003', barcode: '8993', nama: 'Facial Wash', qty: 30 },
    // SJ-WAIT-4 (MENUNGGU — no actual receipts yet)
    { id: 'reg_5', tgl: '2026-11-18', noDoc: 'SJ-WAIT-4', sjNumber: 'SJ-WAIT-4', poNumber: 'PO-400', po_delivery_number: 'PO-400', supplier: 'GP1', vehicle_plate_number: 'B 4444 DD', driver_name: 'Eko', sku: 'SCR-002', barcode: '8992', nama: 'Serum Brightly', qty: 20 },
  ];

  const masuk = [
    { id: 'm_1', tgl: '2026-11-10', noDoc: 'SJ-OLD-1', poNumber: 'PO-100', po_delivery_number: 'PO-100', sku: 'SCR-001', barcode: '8991', nama: 'Lotion Jolly', qty: 50, lok: 'A-01', by: 'Agung', ancanthoDone: false },
    { id: 'm_2', tgl: '2026-11-10', noDoc: 'SJ-OLD-1', poNumber: 'PO-101', po_delivery_number: 'PO-101', sku: 'SCR-002', barcode: '8992', nama: 'Serum Brightly', qty: 30, lok: 'A-02', by: 'Agung', ancanthoDone: false },
    // Plate-only Stockkeeper manual input (noDoc empty)
    { id: 'm_3', tgl: '2026-11-12', noDoc: '', vehicle_plate_number: 'B 2222 BB', noPlat: 'B 2222 BB', sku: 'SCR-001', barcode: '8991', nama: 'Lotion Jolly', qty: 40, lok: 'B-01', by: 'Rina', ancanthoDone: false },
    // Mismatched actual qty (25 vs 30)
    { id: 'm_4', tgl: '2026-11-15', noDoc: 'SJ-DIFF-3', sku: 'SCR-003', barcode: '8993', nama: 'Facial Wash', qty: 25, lok: 'C-01', by: 'Rina', ancanthoDone: false },
  ];

  return { inboundRegister, masuk, auditLogs: [] as any[] };
}

test('Bulk Klop catalog and evaluation accurately match SJ, PO, SKU totals while preserving SJ/PO origins', () => {
  const wh = sampleWarehouse();
  const catalog = buildBulkKlopCatalog(wh.inboundRegister, wh.masuk, '2026-12-26');
  assert.equal(catalog.length, 4);
  assert.equal(catalog.every((d) => d.isLegacyPending), true);

  const evalRes = evaluateBulkKlopSelection(catalog, catalog.map((d) => d.docKey));
  assert.equal(evalRes.selectedCount, 4);
  assert.equal(evalRes.uniquePoCount, 5);
  assert.equal(evalRes.uniqueSkuCount, 3);
  assert.equal(evalRes.totalExpectedQty, 170);
  assert.equal(evalRes.totalActualQty, 145);
  assert.equal(evalRes.totalVariance, -25);
  assert.equal(evalRes.matchedCount, 2);
  assert.equal(evalRes.mismatchCount, 1);
  assert.equal(evalRes.problemCount, 1);

  // Verify SCR-001 keeps distinct origin SJs & POs (SJ-OLD-1/PO-100 and SJ-OLD-2/PO-200)
  const scr001 = evalRes.skuTotals.find((s) => s.sku === 'SCR-001');
  assert.ok(scr001);
  assert.equal(scr001!.expectedQty, 90);
  assert.equal(scr001!.actualQty, 90);
  assert.equal(scr001!.origins.length, 2);
  assert.deepEqual(
    scr001!.origins.map((o) => o.sjNumber).sort(),
    ['SJ-OLD-1', 'SJ-OLD-2']
  );
});

test('Bulk Klop submission submits ONLY valid docs atomically, isolates failed docs, never alters qty, and is idempotent on replay', () => {
  const wh = sampleWarehouse();
  const keys = [
    datedKey({ noDoc: 'SJ-OLD-1', tgl: '2026-11-10' }),
    datedKey({ noDoc: 'SJ-OLD-2', tgl: '2026-11-12' }),
    datedKey({ noDoc: 'SJ-DIFF-3', tgl: '2026-11-15' }),
    datedKey({ noDoc: 'SJ-WAIT-4', tgl: '2026-11-18' }),
  ];

  const first = applyBulkKlopSubmission(wh, keys, {
    actor: 'Admin Siti',
    idempotencyKey: 'bk_test_001',
    nowWib: '26/12/2026 01:30:00',
    nowMs: 1798223400000,
    todayIso: '2026-12-26',
  });

  assert.equal(first.mutated, true);
  assert.equal(first.succeeded.length, 2);
  assert.equal(first.failed.length, 2);
  assert.equal(first.skipped.length, 0);
  assert.equal(first.totalSubmittedQty, 120);
  assert.equal(first.totalSubmittedReceipts, 3);

  // Verify valid rows are Done and original quantities & POs are untouched
  assert.equal(wh.masuk[0].ancanthoDone, true);
  assert.equal(wh.masuk[0].po_delivery_number, 'PO-100');
  assert.equal(wh.masuk[1].ancanthoDone, true);
  assert.equal(wh.masuk[1].po_delivery_number, 'PO-101');
  assert.equal(wh.masuk[2].ancanthoDone, true);
  assert.equal(wh.masuk[2].noDoc, 'SJ-OLD-2');
  assert.equal(wh.masuk[2].qty, 40);

  // Mismatched row MUST NOT be marked Done or have its qty altered
  assert.equal(wh.masuk[3].ancanthoDone, false);
  assert.equal(wh.masuk[3].qty, 25);

  // Audit log recorded once for bulk submit
  assert.equal(wh.auditLogs.length, 1);
  assert.equal(wh.auditLogs[0].action, 'BULK_KLOP_SUBMIT');

  // Re-submitting same keys NEVER double-processes already-Done docs
  const second = applyBulkKlopSubmission(wh, keys, {
    actor: 'Admin Siti',
    idempotencyKey: 'bk_test_002',
    nowWib: '26/12/2026 01:31:00',
    nowMs: 1798223460000,
    todayIso: '2026-12-26',
  });
  assert.equal(second.mutated, false);
  assert.equal(second.succeeded.length, 0);
  assert.equal(second.skipped.length, 2);
  assert.equal(second.failed.length, 2);
  assert.equal(wh.masuk.length, 4); // Zero duplicate rows!
});

test('Bulk Klop refuses to guess when a plate-only receipt SKU matches multiple SJs on the same plate & date', () => {
  const wh = {
    inboundRegister: [
      { id: 'r1', tgl: '2026-12-01', noDoc: 'SJ-A', poNumber: 'PO-A', supplier: 'GP1', vehicle_plate_number: 'B 9000 XX', sku: 'SCR-001', qty: 10 },
      { id: 'r2', tgl: '2026-12-01', noDoc: 'SJ-B', poNumber: 'PO-B', supplier: 'GP1', vehicle_plate_number: 'B 9000 XX', sku: 'SCR-001', qty: 10 },
    ],
    masuk: [
      { id: 'm1', tgl: '2026-12-01', noDoc: '', vehicle_plate_number: 'B 9000 XX', sku: 'SCR-001', qty: 10, ancanthoDone: false },
    ],
    auditLogs: [],
  };
  const catalog = buildBulkKlopCatalog(wh.inboundRegister, wh.masuk, '2026-12-26');
  assert.equal(catalog.length, 2);
  assert.equal(catalog[0].status, 'BERMASALAH');
  assert.equal(catalog[1].status, 'BERMASALAH');
  assert.equal(catalog[0].actualQty, 0);
  assert.equal(catalog[1].actualQty, 0);
});

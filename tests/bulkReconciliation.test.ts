import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildReconciliationCatalog,
  executeBulkReconciliationBatch,
  queryBulkReconciliationPreview,
} from '../src/app/core/bulkReconciliation.ts';
import { datedKey } from '../src/app/core/documentDates.ts';

function buildRealisticHistoricalWarehouse() {
  const master = [
    { sku: 'SKU-A', barcode: '8990001', nama: 'Scarlett Body Lotion Romansa' },
    { sku: 'SKU-B', barcode: '8990002', nama: 'Scarlett Body Lotion Charming' },
    { sku: 'SKU-C', barcode: '8990003', nama: 'Scarlett Facial Wash' },
    { sku: 'SKU-D', barcode: '8990004', nama: 'Scarlett Brightly Serum' },
  ];

  const inboundRegister = [
    // 1. Multi-SKU PO/04376 (720 + 480 = 1,200) — MATCHED across split racks & PO ref typed in masuk.noDoc!
    { id: 'r1', tgl: '2026-11-10', noDoc: 'SJ-04376', sjNumber: 'SJ-04376', poNumber: 'PO/04376', po_delivery_number: 'PO/04376', supplier: 'KALIDERES', vehicle_plate_number: 'B 1001 AA', driver_name: 'Andi', sku: 'SKU-A', barcode: '8990001', nama: 'Scarlett Body Lotion Romansa', qty: 720 },
    { id: 'r2', tgl: '2026-11-10', noDoc: 'SJ-04376', sjNumber: 'SJ-04376', poNumber: 'PO/04376', po_delivery_number: 'PO/04376', supplier: 'KALIDERES', vehicle_plate_number: 'B 1001 AA', driver_name: 'Andi', sku: 'SKU-B', barcode: '8990002', nama: 'Scarlett Body Lotion Charming', qty: 480 },

    // 2. Multi-SKU PO/04377 (720 + 480 = 1,200) where actual is 700 + 500 = 1,200 -> MUST BE QUANTITY_MISMATCH (never masked by total!)
    { id: 'r3', tgl: '2026-11-11', noDoc: 'SJ-04377', sjNumber: 'SJ-04377', poNumber: 'PO/04377', po_delivery_number: 'PO/04377', supplier: 'KALIDERES', vehicle_plate_number: 'B 1002 BB', driver_name: 'Budi', sku: 'SKU-A', barcode: '8990001', nama: 'Scarlett Body Lotion Romansa', qty: 720 },
    { id: 'r4', tgl: '2026-11-11', noDoc: 'SJ-04377', sjNumber: 'SJ-04377', poNumber: 'PO/04377', po_delivery_number: 'PO/04377', supplier: 'KALIDERES', vehicle_plate_number: 'B 1002 BB', driver_name: 'Budi', sku: 'SKU-B', barcode: '8990002', nama: 'Scarlett Body Lotion Charming', qty: 480 },

    // 3. PARTIALLY_MATCHED (SKU-A matched 100%, SKU-B still unreceived)
    { id: 'r5', tgl: '2026-11-12', noDoc: 'SJ-PARTIAL', sjNumber: 'SJ-PARTIAL', poNumber: 'PO/04378', po_delivery_number: 'PO/04378', supplier: 'GP1', vehicle_plate_number: 'B 1003 CC', driver_name: 'Candra', sku: 'SKU-A', barcode: '8990001', nama: 'Scarlett Body Lotion Romansa', qty: 100 },
    { id: 'r6', tgl: '2026-11-12', noDoc: 'SJ-PARTIAL', sjNumber: 'SJ-PARTIAL', poNumber: 'PO/04378', po_delivery_number: 'PO/04378', supplier: 'GP1', vehicle_plate_number: 'B 1003 CC', driver_name: 'Candra', sku: 'SKU-B', barcode: '8990002', nama: 'Scarlett Body Lotion Charming', qty: 50 },

    // 4. UNMATCHED (no incoming receipt at all)
    { id: 'r7', tgl: '2026-11-13', noDoc: 'SJ-UNMATCHED', sjNumber: 'SJ-UNMATCHED', poNumber: 'PO/04379', po_delivery_number: 'PO/04379', supplier: 'GP1', vehicle_plate_number: 'B 1004 DD', driver_name: 'Dedi', sku: 'SKU-C', barcode: '8990003', nama: 'Scarlett Facial Wash', qty: 60 },

    // 5. DUPLICATE register rows (identical SJ + PO + SKU + qty)
    { id: 'r8', tgl: '2026-11-14', noDoc: 'SJ-DUP', sjNumber: 'SJ-DUP', poNumber: 'PO/04380', po_delivery_number: 'PO/04380', supplier: 'GP1', vehicle_plate_number: 'B 1005 EE', driver_name: 'Eko', sku: 'SKU-C', barcode: '8990003', nama: 'Scarlett Facial Wash', qty: 40 },
    { id: 'r9', tgl: '2026-11-14', noDoc: 'SJ-DUP', sjNumber: 'SJ-DUP', poNumber: 'PO/04380', po_delivery_number: 'PO/04380', supplier: 'GP1', vehicle_plate_number: 'B 1005 EE', driver_name: 'Eko', sku: 'SKU-C', barcode: '8990003', nama: 'Scarlett Facial Wash', qty: 40 },

    // 6. ALREADY_COMPLETED
    { id: 'r10', tgl: '2026-11-15', noDoc: 'SJ-DONE', sjNumber: 'SJ-DONE', poNumber: 'PO/04381', po_delivery_number: 'PO/04381', supplier: 'GP1', vehicle_plate_number: 'B 1006 FF', driver_name: 'Fajar', sku: 'SKU-D', barcode: '8990004', nama: 'Scarlett Brightly Serum', qty: 30 },

    // 7. REQUIRES_MANUAL_REVIEW (supplier mismatch)
    { id: 'r11', tgl: '2026-11-16', noDoc: 'SJ-SUP-DIFF', sjNumber: 'SJ-SUP-DIFF', poNumber: 'PO/04382', po_delivery_number: 'PO/04382', supplier: 'KALIDERES', vehicle_plate_number: 'B 1007 GG', driver_name: 'Gani', sku: 'SKU-D', barcode: '8990004', nama: 'Scarlett Brightly Serum', qty: 20 },

    // 8. INVALID_REFERENCE (qty 0)
    { id: 'r12', tgl: '2026-11-17', noDoc: 'SJ-BAD-QTY', sjNumber: 'SJ-BAD-QTY', poNumber: 'PO/04383', po_delivery_number: 'PO/04383', supplier: 'GP1', vehicle_plate_number: 'B 1008 HH', driver_name: 'Hadi', sku: 'SKU-D', barcode: '8990004', nama: 'Scarlett Brightly Serum', qty: 0 },
  ];

  const masuk = [
    // Receipts for PO/04376: legacy Stockkeeper typed PO/04376 into noDoc on next day (cross-day!) & split SKU-A across 2 racks (400 + 320 = 720)
    { id: 'm1', tgl: '2026-11-11', noDoc: 'PO/04376', sku: '', barcode: '8990001', qty: 400, lok: 'RAK-A1', by: 'Agung', ancanthoDone: false },
    { id: 'm2', tgl: '2026-11-11', noDoc: 'PO/04376', sku: 'SKU-A', barcode: '8990001', qty: 320, lok: 'RAK-A2', by: 'Agung', ancanthoDone: false },
    { id: 'm3', tgl: '2026-11-11', noDoc: 'PO/04376', sku: 'SKU-B', barcode: '8990002', qty: 480, lok: 'RAK-B1', by: 'Agung', ancanthoDone: false },

    // Receipts for PO/04377: total is 1,200 (700 + 500) -> SKU mismatch!
    { id: 'm4', tgl: '2026-11-11', noDoc: 'SJ-04377', sku: 'SKU-A', qty: 700, lok: 'RAK-A1', by: 'Agung', ancanthoDone: false },
    { id: 'm5', tgl: '2026-11-11', noDoc: 'SJ-04377', sku: 'SKU-B', qty: 500, lok: 'RAK-B1', by: 'Agung', ancanthoDone: false },

    // Receipt for SJ-PARTIAL (SKU-A only)
    { id: 'm6', tgl: '2026-11-12', noDoc: 'SJ-PARTIAL', sku: 'SKU-A', qty: 100, lok: 'RAK-A1', by: 'Agung', ancanthoDone: false },

    // Receipt for SJ-DONE (already completed)
    { id: 'm7', tgl: '2026-11-15', noDoc: 'SJ-DONE', sku: 'SKU-D', qty: 30, lok: 'RAK-D1', by: 'Agung', ancanthoDone: true, sjApprovalDocument: 'SJ-DONE', sjApprovalDate: '2026-11-15' },

    // Receipt for SJ-SUP-DIFF with conflicting supplier
    { id: 'm8', tgl: '2026-11-16', noDoc: 'SJ-SUP-DIFF', supplier: 'SINAR ALFA OMEGA', sku: 'SKU-D', qty: 20, lok: 'RAK-D1', by: 'Agung', ancanthoDone: false },
  ];

  return { master, inboundRegister, masuk, auditLogs: [] as any[], reconciliationRuns: [] as any[] };
}

test('classifies all 8 reconciliation statuses accurately including multi-SKU PO matching and SKU-level mismatch protection', () => {
  const wh = buildRealisticHistoricalWarehouse();
  const catalog = buildReconciliationCatalog(wh, 'gp1', '2026-12-26');
  const bySj = new Map(catalog.map((d) => [d.sjNumber, d]));

  // 1. Multi-SKU PO/04376 cross-day + barcode-only + split-rack receipt -> MATCHED & eligible!
  const d1 = bySj.get('SJ-04376')!;
  assert.equal(d1.status, 'MATCHED');
  assert.equal(d1.eligible, true);
  assert.equal(d1.skuCount, 2);
  assert.equal(d1.totalQty, 1200);
  assert.equal(d1.matchedQty, 1200);
  assert.equal(d1.unmatchedQty, 0);

  // 2. Multi-SKU PO/04377 total=1200 but SKU A 700/720 & SKU B 500/480 -> QUANTITY_MISMATCH (NEVER hidden by total!)
  const d2 = bySj.get('SJ-04377')!;
  assert.equal(d2.status, 'QUANTITY_MISMATCH');
  assert.equal(d2.eligible, false);
  assert.equal(d2.totalQty, 1200);
  assert.equal(d2.actualQty, 1200);
  assert.equal(d2.matchedQty, 1180);
  assert.equal(d2.unmatchedQty, 40);

  // 3. PARTIALLY_MATCHED
  assert.equal(bySj.get('SJ-PARTIAL')!.status, 'PARTIALLY_MATCHED');
  assert.equal(bySj.get('SJ-PARTIAL')!.eligible, false);

  // 4. UNMATCHED
  assert.equal(bySj.get('SJ-UNMATCHED')!.status, 'UNMATCHED');
  assert.equal(bySj.get('SJ-UNMATCHED')!.eligible, false);

  // 5. DUPLICATE
  assert.equal(bySj.get('SJ-DUP')!.status, 'DUPLICATE');
  assert.equal(bySj.get('SJ-DUP')!.eligible, false);

  // 6. ALREADY_COMPLETED
  assert.equal(bySj.get('SJ-DONE')!.status, 'ALREADY_COMPLETED');
  assert.equal(bySj.get('SJ-DONE')!.eligible, false);

  // 7. REQUIRES_MANUAL_REVIEW
  assert.equal(bySj.get('SJ-SUP-DIFF')!.status, 'REQUIRES_MANUAL_REVIEW');
  assert.equal(bySj.get('SJ-SUP-DIFF')!.eligible, false);

  // 8. INVALID_REFERENCE
  assert.equal(bySj.get('SJ-BAD-QTY')!.status, 'INVALID_REFERENCE');
  assert.equal(bySj.get('SJ-BAD-QTY')!.eligible, false);
});

test('server-side preview discovers ALL eligible historical records across pages (not restricted to page 1)', () => {
  const inboundRegister: any[] = [];
  const masuk: any[] = [];
  for (let i = 1; i <= 62; i++) {
    const sj = `SJ-HIST-${String(i).padStart(3, '0')}`;
    const po = `PO-HIST-${String(i).padStart(3, '0')}`;
    inboundRegister.push({ id: `reg_${i}`, tgl: '2026-10-01', noDoc: sj, sjNumber: sj, poNumber: po, supplier: 'GP1', sku: 'SKU-A', qty: 10 });
    masuk.push({ id: `m_${i}`, tgl: '2026-10-01', noDoc: po, sku: 'SKU-A', qty: 10, lok: 'A1', by: 'Agung', ancanthoDone: false });
  }
  const preview = queryBulkReconciliationPreview(
    { master: [{ sku: 'SKU-A', nama: 'Item A' }], inboundRegister, masuk },
    'gp1',
    { scope: 'legacy', status: 'pending_all', page: 1, pageSize: 25 },
    '2026-12-26'
  );
  assert.equal(preview.items.length, 25); // Paginated preview
  assert.equal(preview.pagination.totalFiltered, 62);
  assert.equal(preview.pagination.totalPages, 3);
  assert.equal(preview.eligibleDocKeys.length, 62); // Select All Eligible returns ALL 62 across all 3 pages!
  assert.equal(preview.summary.eligible, 62);
});

test('batch execution completes ONLY eligible MATCHED docs, preserves legacyNoDoc & qty, isolates failures, and retries safely', () => {
  const wh = buildRealisticHistoricalWarehouse();
  const keys = [
    datedKey({ noDoc: 'SJ-04376', tgl: '2026-11-10' }), // MATCHED
    datedKey({ noDoc: 'SJ-04377', tgl: '2026-11-11' }), // QUANTITY_MISMATCH
    datedKey({ noDoc: 'SJ-UNMATCHED', tgl: '2026-11-13' }), // UNMATCHED
    datedKey({ noDoc: 'SJ-DONE', tgl: '2026-11-15' }), // ALREADY_COMPLETED
  ];

  const batch1 = executeBulkReconciliationBatch(wh, 'gp1', keys, {
    executionId: 'recon_run_1',
    idempotencyKey: 'recon_run_1_b1',
    actorName: 'Super Admin Putra',
    actorEmail: 'owner@scarlett.id',
    nowWib: '26/12/2026 02:15:00',
    nowMs: 1798226100000,
    todayIso: '2026-12-26',
    batchIndex: 1,
    totalBatches: 1,
  });

  assert.equal(batch1.mutated, true);
  assert.equal(batch1.run.succeededCount, 1);
  assert.equal(batch1.run.skippedCount, 1);
  assert.equal(batch1.run.failedCount, 2);
  assert.equal(batch1.run.totalReconciledQty, 1200);
  assert.equal(batch1.run.totalReconciledReceipts, 3);

  // Original quantities & legacy PO reference preserved; zero duplicate incoming rows created!
  assert.equal(wh.masuk.length, 8);
  assert.equal(wh.masuk[0].ancanthoDone, true);
  assert.equal(wh.masuk[0].legacyNoDoc, 'PO/04376');
  assert.equal(wh.masuk[0].noDoc, 'SJ-04376');
  assert.equal(wh.masuk[0].qty, 400);
  assert.equal(wh.masuk[1].ancanthoDone, true);
  assert.equal(wh.masuk[2].ancanthoDone, true);

  // Mismatched rows remain untouched
  assert.equal(wh.masuk[3].ancanthoDone, false);
  assert.equal(wh.masuk[4].ancanthoDone, false);

  // Audit log & reconciliationRuns persisted
  assert.equal(wh.auditLogs.length, 1);
  assert.equal(wh.auditLogs[0].action, 'BULK_RECONCILIATION_EXECUTE');
  assert.equal(wh.reconciliationRuns.length, 1);

  // Simulate fixing SJ-UNMATCHED incoming receipt, then retrying ONLY failed keys from batch1
  wh.masuk.push({ id: 'm9', tgl: '2026-11-13', noDoc: 'SJ-UNMATCHED', sku: 'SKU-C', qty: 60, lok: 'C1', by: 'Agung', ancanthoDone: false });
  const retryKeys = batch1.run.failed.map((f) => f.docKey);
  const retry = executeBulkReconciliationBatch(wh, 'gp1', retryKeys, {
    executionId: 'recon_retry_2',
    idempotencyKey: 'recon_retry_2_b1',
    actorName: 'Super Admin Putra',
    actorEmail: 'owner@scarlett.id',
    nowWib: '26/12/2026 02:20:00',
    nowMs: 1798226400000,
    todayIso: '2026-12-26',
    isRetry: true,
  });

  assert.equal(retry.mutated, true);
  assert.equal(retry.run.succeededCount, 1);
  assert.equal(retry.run.succeeded[0].sjNumber, 'SJ-UNMATCHED');
  assert.equal(retry.run.failedCount, 1); // SJ-04377 still fails because mismatch wasn't fixed!
  assert.equal(retry.run.failed[0].sjNumber, 'SJ-04377');
});

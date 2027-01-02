import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { datedKey } from '../src/app/core/documentDates.ts';
import {
  executeLinkReceiptToLine,
  inspectSuratJalanForCompletion,
} from '../src/app/core/suratJalanCompletion.ts';
import {
  executeAddLineToSuratJalan,
  executeDeleteSuratJalanLine,
  executeEditSuratJalanLineQty,
  formatLineStatusIndonesian,
  previewEditSuratJalanLineQty,
  sjRequiresEditReason,
} from '../src/app/core/suratJalanLineMutations.ts';
import { buildUnregisteredPlateRecaps, buildVehicleArrivals } from '../src/app/core/vehicleArrival.ts';

const BASE_OPTS = {
  actorName: 'Admin Rina',
  actorEmail: 'rina@scarlett.co.id',
  actorRole: 'admin' as const,
  nowWib: '02/01/2027 07:15',
  nowMs: Date.parse('2027-01-02T00:15:00Z'),
};

function makeFixtureWarehouse(): Record<string, unknown> {
  return {
    master: [
      { sku: 'SKU-A', barcode: '8990001', nama: 'Scarlett Brightening Lotion' },
      { sku: 'SKU-B', barcode: '8990002', nama: 'Scarlett Velvet Rouge Parfum' },
      { sku: 'SKU-C', barcode: '8990003', nama: 'Scarlett Shower Scrub' },
    ],
    inboundRegister: [
      {
        id: 'line_a',
        arrivalId: 'RCV-20270102-A0001',
        receivingId: 'RCV-20270102-A0001',
        tgl: '2027-01-02',
        supplier: 'PT SUPPLIER UTAMA',
        sjNumber: 'SJ-2027-100',
        noDoc: 'SJ-2027-100',
        poNumber: 'PO-1001',
        po_delivery_number: 'PO-1001',
        vehicle_plate_number: 'B 1234 ABC',
        noPlat: 'B 1234 ABC',
        sku: 'SKU-A',
        barcode: '8990001',
        nama: 'Scarlett Brightening Lotion',
        qty: 100,
        created_at: '02/01/2027 07:00',
        created_by: 'Admin Rina',
      },
    ],
    masuk: [
      {
        id: 'm_a1',
        inboundLineId: 'line_a',
        arrivalId: 'RCV-20270102-A0001',
        receivingId: 'RCV-20270102-A0001',
        tgl: '2027-01-02',
        supplier: 'PT SUPPLIER UTAMA',
        sjNumber: 'SJ-2027-100',
        noDoc: 'SJ-2027-100',
        poNumber: 'PO-1001',
        po_delivery_number: 'PO-1001',
        vehicle_plate_number: 'B 1234 ABC',
        noPlat: 'B 1234 ABC',
        sku: 'SKU-A',
        barcode: '8990001',
        nama: 'Scarlett Brightening Lotion',
        lok: 'RAK-A1',
        qty: 80,
        by: 'Stockkeeper Budi',
        ancanthoDone: false,
      },
    ],
    auditLogs: [],
  };
}

function stockSnapshot(wh: Record<string, unknown>) {
  const rows = (wh.masuk as any[]).filter((r) => !r.deleted_at);
  return {
    count: rows.length,
    totalQty: rows.reduce((s, r) => s + Number(r.qty || 0), 0),
    perId: rows.map((r) => ({ id: r.id, sku: r.sku, qty: r.qty, lok: r.lok, done: r.ancanthoDone })),
  };
}

test('Fitur 1: Add line to submitted open SJ keeps same Nomor SJ, recalculates variance, leaves stock unchanged, and logs history', () => {
  const wh = makeFixtureWarehouse();
  const stockBefore = stockSnapshot(wh);
  const dk = datedKey({ noDoc: 'SJ-2027-100', tgl: '2027-01-02' });

  // Submitted SJ requires reason >= 5 chars
  const noReason = executeAddLineToSuratJalan(wh, 'gudang_baru', {
    ...BASE_OPTS,
    docKey: dk,
    arrivalId: 'RCV-20270102-A0001',
    poNumber: 'PO-1001',
    sku: 'SKU-B',
    docQty: 50,
    reason: 'ok',
    idempotencyKey: 'add_noreason_1',
  });
  assert.equal(noReason.ok, false);
  if (!noReason.ok) assert.equal(noReason.status, 400);

  // Valid add line
  const res = executeAddLineToSuratJalan(wh, 'gudang_baru', {
    ...BASE_OPTS,
    docKey: dk,
    arrivalId: 'RCV-20270102-A0001',
    poNumber: 'PO-1001',
    sku: 'SKU-B',
    docQty: 50,
    reason: 'Tambahan barang susulan di SJ fisik',
    idempotencyKey: 'add_valid_1',
  });
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.sjNumber, 'SJ-2027-100');
  assert.equal(res.poNumber, 'PO-1001');
  assert.equal(res.sku, 'SKU-B');
  assert.equal(res.docQty, 50);
  assert.equal(res.dataIncomplete, false);
  assert.equal(res.stockChanged, false);
  assert.equal(res.newReceiptsCreated, 0);
  assert.ok(res.inspection);
  assert.equal(res.inspection.totalSku, 2);
  assert.equal(res.inspection.qtySj, 150);
  assert.equal(res.inspection.qtyAktual, 80);
  assert.equal(res.inspection.selisih, -70);

  // Stock strictly unchanged
  assert.deepEqual(stockSnapshot(wh), stockBefore);

  // Audit log + lineHistory recorded
  const audit = (wh.auditLogs as any[]).find((l) => l.action === 'SJ_ADD_LINE');
  assert.ok(audit);
  assert.match(String(audit.summary), /Tambahan barang susulan/);
  const addedRow = (wh.inboundRegister as any[]).find((r) => r.id === res.lineId);
  assert.ok(addedRow);
  assert.equal(addedRow.lineHistory.length, 1);
  assert.equal(addedRow.lineHistory[0].action, 'ADD_LINE');

  // Double-click idempotency replay returns same result without duplicating line or audit log
  const replay = executeAddLineToSuratJalan(wh, 'gudang_baru', {
    ...BASE_OPTS,
    docKey: dk,
    arrivalId: 'RCV-20270102-A0001',
    poNumber: 'PO-1001',
    sku: 'SKU-B',
    docQty: 50,
    reason: 'Tambahan barang susulan di SJ fisik',
    idempotencyKey: 'add_valid_1',
  });
  assert.equal(replay.ok, true);
  if (replay.ok) {
    assert.equal(replay.idempotentReplay, true);
    assert.equal(replay.lineId, res.lineId);
  }
  assert.equal((wh.inboundRegister as any[]).length, 2);
  assert.equal((wh.auditLogs as any[]).length, 1);
});

test('Fitur 1: Duplicate (PO + SKU) rejected with 409 DUPLICATE_PO_SKU + existingLineId; same SKU on different PO is allowed', () => {
  const wh = makeFixtureWarehouse();
  const dk = datedKey({ noDoc: 'SJ-2027-100', tgl: '2027-01-02' });

  const dup = executeAddLineToSuratJalan(wh, 'gudang_baru', {
    ...BASE_OPTS,
    docKey: dk,
    arrivalId: 'RCV-20270102-A0001',
    poNumber: 'PO-1001',
    sku: 'SKU-A',
    docQty: 20,
    reason: 'Coba tambah SKU duplikat di PO sama',
    idempotencyKey: 'add_dup_1',
  });
  assert.equal(dup.ok, false);
  if (!dup.ok) {
    assert.equal(dup.status, 409);
    assert.equal(dup.code, 'DUPLICATE_PO_SKU');
    assert.equal(dup.existingLineId, 'line_a');
  }

  // Same SKU under a DIFFERENT PO in the same SJ is allowed
  const diffPo = executeAddLineToSuratJalan(wh, 'gudang_baru', {
    ...BASE_OPTS,
    docKey: dk,
    arrivalId: 'RCV-20270102-A0001',
    poNumber: 'PO-1002',
    sku: 'SKU-A',
    docQty: 30,
    reason: 'PO kedua di dalam SJ yang sama',
    idempotencyKey: 'add_diffpo_1',
  });
  assert.equal(diffPo.ok, true);
});

test('Fitur 1: Blank Qty Dokumen marks line as Data Belum Lengkap and blocks DONE with plain Indonesian reason', () => {
  const wh = makeFixtureWarehouse();
  const dk = datedKey({ noDoc: 'SJ-2027-100', tgl: '2027-01-02' });

  const res = executeAddLineToSuratJalan(wh, 'gudang_baru', {
    ...BASE_OPTS,
    docKey: dk,
    arrivalId: 'RCV-20270102-A0001',
    poNumber: 'PO-1001',
    sku: 'SKU-C',
    docQty: null,
    reason: 'Qty kertas SJ masih menunggu konfirmasi supplier',
    idempotencyKey: 'add_blank_qty',
  });
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.docQty, 0);
  assert.equal(res.dataIncomplete, true);
  assert.ok(res.inspection);
  assert.equal(res.inspection.canComplete, false);
  assert.ok(res.inspection.blockers.some((b) => b.code === 'DATA_BELUM_LENGKAP'));

  const arrivals = buildVehicleArrivals(wh.inboundRegister as any[], wh.masuk as any[]);
  assert.equal(arrivals.length, 1);
  const sj = arrivals[0].sjs[0];
  assert.equal(sj.canDoneAction, false);
  assert.match(sj.disableDoneReason, /1 baris belum punya Qty Dokumen/);
});

test('Fitur 1 (Link Receipt): Supplier conflict warns explicitly, NEVER overwrites supplier, blocks DONE, and enforces single-use', () => {
  const wh = makeFixtureWarehouse();
  (wh.masuk as any[]).push({
    id: 'm_other_sup',
    tgl: '2027-01-02',
    supplier: 'CV SUPPLIER BEDA',
    vehicle_plate_number: 'B 9999 ZZZ',
    noPlat: 'B 9999 ZZZ',
    sku: 'SKU-A',
    barcode: '8990001',
    nama: 'Scarlett Brightening Lotion',
    lok: 'RAK-A2',
    qty: 20,
    by: 'Stockkeeper Budi',
    ancanthoDone: false,
  });
  const stockBefore = stockSnapshot(wh);

  const linkRes = executeLinkReceiptToLine(wh, 'gudang_baru', {
    ...BASE_OPTS,
    receiptIds: ['m_other_sup'],
    targetLineId: 'line_a',
    idempotencyKey: 'link_sup_conflict_1',
  });
  assert.equal(linkRes.ok, true);
  if (!linkRes.ok) return;
  assert.equal(linkRes.stockChanged, false);
  assert.ok(linkRes.supplierConflictWarning);
  assert.match(linkRes.supplierConflictWarning, /CV SUPPLIER BEDA/);
  assert.match(linkRes.supplierConflictWarning, /PT SUPPLIER UTAMA/);

  // Supplier MUST NOT be silently overwritten on either SJ or receipt
  const sjLine = (wh.inboundRegister as any[]).find((r) => r.id === 'line_a');
  const rec = (wh.masuk as any[]).find((r) => r.id === 'm_other_sup');
  assert.equal(sjLine.supplier, 'PT SUPPLIER UTAMA');
  assert.equal(rec.supplier, 'CV SUPPLIER BEDA');

  // DONE is blocked by SUPPLIER_MISMATCH even though 80 + 20 = 100
  const dk = datedKey({ noDoc: 'SJ-2027-100', tgl: '2027-01-02' });
  const insp = inspectSuratJalanForCompletion(wh, 'gudang_baru', dk, 'RCV-20270102-A0001');
  assert.ok(insp);
  assert.equal(insp.canComplete, false);
  assert.ok(insp.blockers.some((b) => b.code === 'SUPPLIER_MISMATCH'));

  // Single-use: linking m_other_sup to a second SJ line MUST fail with 409
  (wh.inboundRegister as any[]).push({
    ...sjLine,
    id: 'line_other_sj',
    arrivalId: 'RCV-20270102-A0002',
    receivingId: 'RCV-20270102-A0002',
    sjNumber: 'SJ-2027-200',
    noDoc: 'SJ-2027-200',
  });
  const secondLink = executeLinkReceiptToLine(wh, 'gudang_baru', {
    ...BASE_OPTS,
    receiptIds: ['m_other_sup'],
    targetLineId: 'line_other_sj',
    idempotencyKey: 'link_single_use_reject',
  });
  assert.equal(secondLink.ok, false);
  if (!secondLink.ok) assert.equal(secondLink.status, 409);

  // Stock strictly identical
  assert.deepEqual(stockSnapshot(wh), stockBefore);
});

test('Fitur 2: Edit Qty Dokumen previews before -> after, validates integer/blank, enforces reason, never touches stock, and logs history', () => {
  const wh = makeFixtureWarehouse();
  const stockBefore = stockSnapshot(wh);

  // Live preview 100 -> 80 (Kurang 20 -> Cocok)
  const preview = previewEditSuratJalanLineQty(wh, 'gudang_baru', 'line_a', 80);
  assert.ok(preview);
  assert.equal(preview.requiresReason, true);
  assert.equal(preview.before.qtyDokumen, 100);
  assert.equal(preview.before.qtyAktual, 80);
  assert.equal(preview.before.selisih, -20);
  assert.equal(preview.before.lineStatusLabel, 'Kurang 20');
  assert.equal(preview.after.qtyDokumen, 80);
  assert.equal(preview.after.selisih, 0);
  assert.equal(preview.after.lineStatusLabel, 'Cocok');
  assert.equal(preview.after.dataIncomplete, false);

  // Reject negative & decimal
  const neg = executeEditSuratJalanLineQty(wh, 'gudang_baru', {
    ...BASE_OPTS,
    lineId: 'line_a',
    newDocQty: -5,
    reason: 'Koreksi invalid negatif',
    idempotencyKey: 'edit_neg',
  });
  assert.equal(neg.ok, false);
  if (!neg.ok) assert.equal(neg.status, 400);

  const dec = executeEditSuratJalanLineQty(wh, 'gudang_baru', {
    ...BASE_OPTS,
    lineId: 'line_a',
    newDocQty: 12.5,
    reason: 'Koreksi invalid desimal',
    idempotencyKey: 'edit_dec',
  });
  assert.equal(dec.ok, false);
  if (!dec.ok) assert.equal(dec.status, 400);

  // Reject missing reason on submitted SJ
  const noReason = executeEditSuratJalanLineQty(wh, 'gudang_baru', {
    ...BASE_OPTS,
    lineId: 'line_a',
    newDocQty: 80,
    reason: 'no',
    idempotencyKey: 'edit_noreason',
  });
  assert.equal(noReason.ok, false);
  if (!noReason.ok) assert.equal(noReason.status, 400);

  // Valid edit 100 -> 80
  const editRes = executeEditSuratJalanLineQty(wh, 'gudang_baru', {
    ...BASE_OPTS,
    lineId: 'line_a',
    newDocQty: 80,
    reason: 'Salah ketik angka kertas SJ dari 100 menjadi 80',
    idempotencyKey: 'edit_ok_80',
  });
  assert.equal(editRes.ok, true);
  if (!editRes.ok) return;
  assert.equal(editRes.oldQty, 100);
  assert.equal(editRes.newQty, 80);
  assert.equal(editRes.oldSelisih, -20);
  assert.equal(editRes.newSelisih, 0);
  assert.equal(editRes.oldStatusLabel, 'Kurang 20');
  assert.equal(editRes.newStatusLabel, 'Cocok');
  assert.equal(editRes.stockChanged, false);
  assert.deepEqual(stockSnapshot(wh), stockBefore);

  // History & audit log recorded
  const row = (wh.inboundRegister as any[]).find((r) => r.id === 'line_a');
  assert.equal(row.lineHistory.length, 1);
  assert.equal(row.lineHistory[0].oldQty, 100);
  assert.equal(row.lineHistory[0].newQty, 80);
  assert.equal(row.lineHistory[0].by, 'Admin Rina');
  assert.equal((wh.auditLogs as any[]).filter((l) => l.action === 'SJ_EDIT_QTY').length, 1);

  // Edit to blank/null -> Data Belum Lengkap (blocks DONE)
  const blankRes = executeEditSuratJalanLineQty(wh, 'gudang_baru', {
    ...BASE_OPTS,
    lineId: 'line_a',
    newDocQty: null,
    reason: 'Menunggu verifikasi ulang angka SJ dari supplier',
    idempotencyKey: 'edit_blank_1',
  });
  assert.equal(blankRes.ok, true);
  if (blankRes.ok) {
    assert.equal(blankRes.newQty, 0);
    assert.equal(blankRes.dataIncomplete, true);
    assert.equal(blankRes.newStatusLabel, 'Data Belum Lengkap');
    assert.equal(blankRes.inspection?.canComplete, false);
  }

  // Idempotent replay
  const replay = executeEditSuratJalanLineQty(wh, 'gudang_baru', {
    ...BASE_OPTS,
    lineId: 'line_a',
    newDocQty: 80,
    reason: 'Salah ketik angka kertas SJ dari 100 menjadi 80',
    idempotencyKey: 'edit_ok_80',
  });
  assert.equal(replay.ok, true);
  if (replay.ok) assert.equal(replay.idempotentReplay, true);
});

test('Fitur 2: Draft SJ does NOT require reason for edit/add, whereas submitted SJ DOES', () => {
  const draftRow = { isAutoDraft: true, draftStatus: 'DRAFT_AUTO' };
  const submittedRow = { isAutoDraft: false };
  assert.equal(sjRequiresEditReason([draftRow]), false);
  assert.equal(sjRequiresEditReason([submittedRow]), true);

  const wh = makeFixtureWarehouse();
  (wh.inboundRegister as any[])[0].isAutoDraft = true;
  (wh.inboundRegister as any[])[0].draftStatus = 'DRAFT_AUTO';
  const res = executeEditSuratJalanLineQty(wh, 'gudang_baru', {
    ...BASE_OPTS,
    lineId: 'line_a',
    newDocQty: 90,
    reason: '',
    idempotencyKey: 'draft_edit_noreason',
  });
  assert.equal(res.ok, true);
});

test('Fitur 2: Delete line soft-deletes SJ line, preserves stock, and returns linked Barang Masuk to "Barang Masuk Tanpa SJ" even when SJ has other lines', () => {
  const wh = makeFixtureWarehouse();
  // Add a second line on the same SJ so arrival stays active after deleting line_a
  (wh.inboundRegister as any[]).push({
    ...(wh.inboundRegister as any[])[0],
    id: 'line_b',
    sku: 'SKU-B',
    barcode: '8990002',
    nama: 'Scarlett Velvet Rouge Parfum',
    qty: 50,
  });
  const stockBefore = stockSnapshot(wh);

  // Guard: GP1 Packingan blocks delete until packing removed
  (wh.inboundRegister as any[])[0].gp1Packing = { qty: 10, by: 'Admin', at: '02/01/2027 07:10', done: false };
  const blockedGp1 = executeDeleteSuratJalanLine(wh, 'gp1', {
    ...BASE_OPTS,
    lineId: 'line_a',
    reason: 'Hapus baris masih ada packingan',
    idempotencyKey: 'del_gp1_block',
  });
  assert.equal(blockedGp1.ok, false);
  if (!blockedGp1.ok) assert.equal(blockedGp1.status, 409);
  delete (wh.inboundRegister as any[])[0].gp1Packing;

  // Delete line_a
  const delRes = executeDeleteSuratJalanLine(wh, 'gudang_baru', {
    ...BASE_OPTS,
    lineId: 'line_a',
    reason: 'Salah input SKU pada SJ, dipindahkan ke SJ terpisah',
    idempotencyKey: 'del_line_a_1',
  });
  assert.equal(delRes.ok, true);
  if (!delRes.ok) return;
  assert.deepEqual(delRes.unlinkedReceiptIds, ['m_a1']);
  assert.equal(delRes.unlinkedQty, 80);
  assert.equal(delRes.remainingLinesInSj, 1);
  assert.equal(delRes.stockChanged, false);
  assert.equal(delRes.newReceiptsCreated, 0);

  // Stock strictly identical
  assert.deepEqual(stockSnapshot(wh), stockBefore);

  // Linked Barang Masuk m_a1 is cleanly detached AND immediately appears in "Barang Masuk Tanpa SJ"!
  const rec = (wh.masuk as any[]).find((r) => r.id === 'm_a1');
  assert.equal(rec.inboundLineId, undefined);
  assert.equal(rec.arrivalId, undefined);
  assert.equal(rec.noDoc, '');

  const recaps = buildUnregisteredPlateRecaps(wh.inboundRegister as any[], wh.masuk as any[]);
  const noSj = recaps.filter((g) => g.reviewKind === 'NO_SJ_YET');
  assert.equal(noSj.length, 1);
  assert.equal(noSj[0].rows.some((r) => r.id === 'm_a1'), true);

  // Idempotent replay
  const delReplay = executeDeleteSuratJalanLine(wh, 'gudang_baru', {
    ...BASE_OPTS,
    lineId: 'line_a',
    reason: 'Salah input SKU pada SJ, dipindahkan ke SJ terpisah',
    idempotencyKey: 'del_line_a_1',
  });
  assert.equal(delReplay.ok, true);
  if (delReplay.ok) assert.equal(delReplay.idempotentReplay, true);
});

test('Closed (Selesai) Surat Jalan permanently rejects add line, edit qty, and delete line with 409', () => {
  const wh = makeFixtureWarehouse();
  (wh.inboundRegister as any[])[0].sjCompleted = true;
  const dk = datedKey({ noDoc: 'SJ-2027-100', tgl: '2027-01-02' });

  const addClosed = executeAddLineToSuratJalan(wh, 'gudang_baru', {
    ...BASE_OPTS,
    docKey: dk,
    arrivalId: 'RCV-20270102-A0001',
    poNumber: 'PO-1001',
    sku: 'SKU-B',
    docQty: 10,
    reason: 'Coba ubah SJ selesai',
    idempotencyKey: 'closed_add',
  });
  assert.equal(addClosed.ok, false);
  if (!addClosed.ok) assert.equal(addClosed.status, 409);

  const editClosed = executeEditSuratJalanLineQty(wh, 'gudang_baru', {
    ...BASE_OPTS,
    lineId: 'line_a',
    newDocQty: 90,
    reason: 'Coba edit SJ selesai',
    idempotencyKey: 'closed_edit',
  });
  assert.equal(editClosed.ok, false);
  if (!editClosed.ok) assert.equal(editClosed.status, 409);

  const delClosed = executeDeleteSuratJalanLine(wh, 'gudang_baru', {
    ...BASE_OPTS,
    lineId: 'line_a',
    reason: 'Coba hapus SJ selesai',
    idempotencyKey: 'closed_del',
  });
  assert.equal(delClosed.ok, false);
  if (!delClosed.ok) assert.equal(delClosed.status, 409);
});

test('Plain Indonesian status labels and 3-step UI contract exist', () => {
  assert.equal(formatLineStatusIndonesian(0, 10, false), 'Data Belum Lengkap');
  assert.equal(formatLineStatusIndonesian(10, 0, false), 'Belum Diterima');
  assert.equal(formatLineStatusIndonesian(10, 10, false), 'Cocok');
  assert.equal(formatLineStatusIndonesian(10, 8, false), 'Kurang 2');
  assert.equal(formatLineStatusIndonesian(10, 13, false), 'Lebih 3');
  assert.equal(formatLineStatusIndonesian(10, 8, true), 'Selesai');

  const uiSrc = readFileSync(join(process.cwd(), 'src/app/views/suratJalanDocuments.ts'), 'utf8');
  assert.match(uiSrc, /role === 'stockkeeper'/);
  assert.match(uiSrc, /data-w-step="1"/);
  assert.match(uiSrc, /data-w-step="2"/);
  assert.match(uiSrc, /data-w-step="3"/);
  assert.match(uiSrc, /Simpan Surat Jalan/);
  assert.match(uiSrc, /Buat SJ dari ini/);
  assert.match(uiSrc, /Barang Masuk Tanpa SJ/);
  assert.match(uiSrc, /Selesaikan Administratif/);
  assert.match(uiSrc, /Diperbarui oleh/);
  assert.match(uiSrc, /data-arr-pill=/);
  assert.match(uiSrc, /is-mobile-only/);
  // Clutter & legacy redundant buttons must stay removed
  assert.doesNotMatch(uiSrc, /data-sj-edit=/);
  assert.doesNotMatch(uiSrc, /data-sj-delete=/);
  assert.doesNotMatch(uiSrc, /id="sj-recap"/);
  assert.doesNotMatch(uiSrc, /data-qty-stepper/);
  assert.doesNotMatch(uiSrc, /data-review-investigate=/);
  assert.doesNotMatch(uiSrc, /data-review-detail=/);
});

test('Live HTTP Express API: Stockkeeper gets 403 on all SJ line endpoints; Admin atomically adds, edits qty, deletes, and preserves stock', async (t) => {
  const prevCwd = process.cwd();
  const prevEnv = { ...process.env };
  const tmpDir = mkdtempSync(join(tmpdir(), 'sgp-sj-lines-'));

  process.chdir(tmpDir);
  delete process.env.DATABASE_URL;
  delete process.env.POSTGRES_URL;
  delete process.env.NEON_DATABASE_URL;
  delete process.env.POSTGRES_PRISMA_URL;
  delete process.env.DATABASE_URL_UNPOOLED;
  delete process.env.POSTGRES_URL_NON_POOLING;
  delete process.env.KV_REST_API_URL;
  delete process.env.UPSTASH_REDIS_REST_URL;
  process.env.PIN_SESSION_SECRET = 'test-sj-lines-secret-0123456789abcdef';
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

  // Seed warehouse state
  const fixture = makeFixtureWarehouse();
  const seed = await api('/api/warehouse/state', {
    method: 'PUT',
    token,
    pinToken: superPin,
    body: {
      mode: 'full',
      baseRevision: 0,
      forceOverwrite: true,
      clientMutationId: 'mut_sj_lines_seed',
      warehousesMeta: [{ id: 'gudang_baru', nama: 'Gudang Baru', legacy: true }],
      warehouses: {
        gudang_baru: {
          ...fixture,
          lokasi: ['RAK-A1'],
          suppliers: ['PT SUPPLIER UTAMA'],
          opening: [],
          allstock: [],
          keluar: [],
          pindah: [],
          defect: [],
          batches: [],
          cycleCounts: [],
          lokasiMeta: {},
          supplierMeta: {},
        },
      },
    },
  });
  assert.equal(seed.status, 200);

  const dk = datedKey({ noDoc: 'SJ-2027-100', tgl: '2027-01-02' });

  // 1) Unauthenticated requests -> 401
  for (const ep of ['/api/surat-jalan/lines/add', '/api/surat-jalan/lines/edit-qty', '/api/surat-jalan/lines/delete']) {
    const unauth = await api(ep, { method: 'POST', body: {} });
    assert.equal(unauth.status, 401, `Unauth ${ep} must return 401`);
  }

  // 2) Stockkeeper (valid app login token, no admin/super_admin PIN) -> 403 on ALL 3 line endpoints!
  for (const ep of ['/api/surat-jalan/lines/add', '/api/surat-jalan/lines/edit-qty', '/api/surat-jalan/lines/delete']) {
    const sk = await api(ep, { method: 'POST', token, body: {} });
    assert.equal(sk.status, 403, `Stockkeeper ${ep} must return 403`);
  }

  // 3) Admin adds SKU-B to open SJ -> 200
  const addOk = await api('/api/surat-jalan/lines/add', {
    method: 'POST',
    token,
    pinToken: adminPin,
    body: {
      warehouseId: 'gudang_baru',
      docKey: dk,
      arrivalId: 'RCV-20270102-A0001',
      poNumber: 'PO-1001',
      sku: 'SKU-B',
      docQty: 40,
      reason: 'Penambahan barang susulan di SJ fisik',
      actorName: 'Admin Rina',
      idempotencyKey: 'http_add_skub_001',
    },
  });
  assert.equal(addOk.status, 200);
  assert.equal(addOk.json.ok, true);
  assert.equal(addOk.json.stockChanged, false);
  const newLineId = String(addOk.json.lineId);

  // 4) Duplicate (PO + SKU) via HTTP -> 409 with DUPLICATE_PO_SKU & existingLineId
  const addDup = await api('/api/surat-jalan/lines/add', {
    method: 'POST',
    token,
    pinToken: adminPin,
    body: {
      warehouseId: 'gudang_baru',
      docKey: dk,
      arrivalId: 'RCV-20270102-A0001',
      poNumber: 'PO-1001',
      sku: 'SKU-B',
      docQty: 10,
      reason: 'Coba tambah duplikat via HTTP',
      actorName: 'Admin Rina',
      idempotencyKey: 'http_add_skub_dup',
    },
  });
  assert.equal(addDup.status, 409);
  assert.equal(addDup.json.code, 'DUPLICATE_PO_SKU');
  assert.equal(addDup.json.existingLineId, newLineId);

  // 5) Admin edits Qty Dokumen on line_a (100 -> 80) -> 200, Cocok, stock unchanged
  const editOk = await api('/api/surat-jalan/lines/edit-qty', {
    method: 'POST',
    token,
    pinToken: adminPin,
    body: {
      warehouseId: 'gudang_baru',
      lineId: 'line_a',
      newDocQty: 80,
      reason: 'Koreksi salah ketik dokumen SJ fisik',
      actorName: 'Admin Rina',
      idempotencyKey: 'http_edit_linea_001',
    },
  });
  assert.equal(editOk.status, 200);
  assert.equal(editOk.json.oldQty, 100);
  assert.equal(editOk.json.newQty, 80);
  assert.equal(editOk.json.newStatusLabel, 'Cocok');
  assert.equal(editOk.json.stockChanged, false);

  // 6) Admin deletes line_a -> 200, unlinks m_a1 back to "Barang Masuk Tanpa SJ", stock strictly unchanged
  const delOk = await api('/api/surat-jalan/lines/delete', {
    method: 'POST',
    token,
    pinToken: adminPin,
    body: {
      warehouseId: 'gudang_baru',
      lineId: 'line_a',
      reason: 'Dipindahkan ke dokumen SJ lain',
      actorName: 'Admin Rina',
      idempotencyKey: 'http_del_linea_001',
    },
  });
  assert.equal(delOk.status, 200);
  assert.deepEqual(delOk.json.unlinkedReceiptIds, ['m_a1']);
  assert.equal(delOk.json.stockChanged, false);

  // Verify persisted warehouse state: stock still 1 row = 80 PCS
  const latest = await api('/api/warehouse/state', { token, pinToken: adminPin });
  const whAfter = latest.json.warehouses.gudang_baru;
  assert.equal(whAfter.masuk.length, 1);
  assert.equal(whAfter.masuk[0].qty, 80);
  assert.equal(whAfter.masuk[0].inboundLineId, undefined);

  // 7) Stockkeeper gets 403 on atomic arrival save, arrival delete, and GP1 packing endpoints
  for (const ep of ['/api/surat-jalan/arrivals/save', '/api/surat-jalan/arrivals/delete', '/api/surat-jalan/gp1-packing']) {
    const unauth = await api(ep, { method: 'POST', body: {} });
    assert.equal(unauth.status, 401, `Unauth ${ep} must return 401`);
    const sk = await api(ep, { method: 'POST', token, body: {} });
    assert.equal(sk.status, 403, `Stockkeeper ${ep} must return 403`);
  }

  // 8) Admin atomically saves a new vehicle arrival via /api/surat-jalan/arrivals/save -> 200, stock unchanged
  const saveArr = await api('/api/surat-jalan/arrivals/save', {
    method: 'POST',
    token,
    pinToken: adminPin,
    body: {
      warehouseId: 'gudang_baru',
      draft: {
        tgl: '2027-01-02',
        vehiclePlate: 'B 5555 XYZ',
        supplier: 'PT SUPPLIER UTAMA',
        adminName: 'Admin Rina',
        sjs: [
          {
            sjNumber: 'SJ-NEW-555',
            pos: [{ poNumber: 'PO-555', items: [{ sku: 'SKU-C', qty: 25 }] }],
          },
        ],
      },
      actorName: 'Admin Rina',
      idempotencyKey: 'http_save_arr_555',
    },
  });
  assert.equal(saveArr.status, 200);
  assert.equal(saveArr.json.ok, true);
  assert.equal(saveArr.json.stockChanged, false);
  const newArrId = String(saveArr.json.arrivalId);
  assert.match(newArrId, /^RCV-20270102-/);

  // Idempotent replay
  const saveReplay = await api('/api/surat-jalan/arrivals/save', {
    method: 'POST',
    token,
    pinToken: adminPin,
    body: {
      warehouseId: 'gudang_baru',
      draft: {
        tgl: '2027-01-02',
        vehiclePlate: 'B 5555 XYZ',
        supplier: 'PT SUPPLIER UTAMA',
        adminName: 'Admin Rina',
        sjs: [
          {
            sjNumber: 'SJ-NEW-555',
            pos: [{ poNumber: 'PO-555', items: [{ sku: 'SKU-C', qty: 25 }] }],
          },
        ],
      },
      actorName: 'Admin Rina',
      idempotencyKey: 'http_save_arr_555',
    },
  });
  assert.equal(saveReplay.status, 200);
  assert.equal(saveReplay.json.idempotentReplay, true);

  // 9) Admin atomically deletes the open arrival -> 200, stock unchanged
  const delArr = await api('/api/surat-jalan/arrivals/delete', {
    method: 'POST',
    token,
    pinToken: adminPin,
    body: {
      warehouseId: 'gudang_baru',
      arrivalKey: newArrId,
      actorName: 'Admin Rina',
      idempotencyKey: 'http_del_arr_555',
    },
  });
  assert.equal(delArr.status, 200);
  assert.equal(delArr.json.ok, true);
  assert.equal(delArr.json.stockChanged, false);
});

test('Unified matching: Same-arrival cross-SJ matching resolves sibling SJ noDoc cleanly, extra receipts are never trapped, and qtyAktual=0 always blocks DONE', () => {
  const wh: Record<string, unknown> = {
    master: [
      { sku: 'SKU-A', barcode: '8990001', nama: 'Item A' },
      { sku: 'SKU-B', barcode: '8990002', nama: 'Item B' },
      { sku: 'SKU-EXTRA', barcode: '8990099', nama: 'Item Extra' },
    ],
    inboundRegister: [
      {
        id: 'reg_sj1',
        arrivalId: 'RCV-20270102-TRUCK1',
        receivingId: 'RCV-20270102-TRUCK1',
        tgl: '2027-01-02',
        supplier: 'SUP A',
        sjNumber: 'SJ-001',
        noDoc: 'SJ-001',
        poNumber: 'PO-001',
        po_delivery_number: 'PO-001',
        vehicle_plate_number: 'B 9359 BXA',
        sku: 'SKU-A',
        nama: 'Item A',
        qty: 100,
      },
      {
        id: 'reg_sj2',
        arrivalId: 'RCV-20270102-TRUCK1',
        receivingId: 'RCV-20270102-TRUCK1',
        tgl: '2027-01-02',
        supplier: 'SUP A',
        sjNumber: 'SJ-002',
        noDoc: 'SJ-002',
        poNumber: 'PO-002',
        po_delivery_number: 'PO-002',
        vehicle_plate_number: 'B 9359 BXA',
        sku: 'SKU-B',
        nama: 'Item B',
        qty: 200,
      },
      {
        id: 'reg_other_arr',
        arrivalId: 'RCV-20270102-TRUCK2',
        receivingId: 'RCV-20270102-TRUCK2',
        tgl: '2027-01-02',
        supplier: 'SUP A',
        sjNumber: 'SJ-003',
        noDoc: 'SJ-003',
        poNumber: 'PO-003',
        po_delivery_number: 'PO-003',
        vehicle_plate_number: 'B 939 BXA',
        sku: 'SKU-EXTRA',
        nama: 'Item Extra',
        qty: 50,
      },
    ],
    masuk: [
      // Stockkeeper accidentally left SJ-001 as noDoc on SKU-B which belongs to SJ-002 on the EXACT SAME TRUCK!
      {
        id: 'm_cross_sj',
        tgl: '2027-01-02',
        noDoc: 'SJ-001',
        sku: 'SKU-B',
        nama: 'Item B',
        qty: 200,
        lok: 'A01',
        by: 'Agung',
        ancanthoDone: false,
      },
      // Extra receipt on TRUCK1 (not listed on TRUCK1, actually belongs to TRUCK2 SJ-003)
      {
        id: 'm_extra_untrapped',
        tgl: '2027-01-02',
        vehicle_plate_number: 'B 9359 BXA',
        noDoc: '',
        sku: 'SKU-EXTRA',
        nama: 'Item Extra',
        qty: 50,
        lok: 'A02',
        by: 'Agung',
        ancanthoDone: false,
      },
    ],
    auditLogs: [],
  };

  // 1) Cross-SJ on same truck matches SJ-002 100% automatically in BOTH frontend and backend!
  const dk1 = datedKey({ noDoc: 'SJ-001', tgl: '2027-01-02' });
  const dk2 = datedKey({ noDoc: 'SJ-002', tgl: '2027-01-02' });
  const insp1 = inspectSuratJalanForCompletion(wh, 'gudang_baru', dk1, 'RCV-20270102-TRUCK1')!;
  const insp2 = inspectSuratJalanForCompletion(wh, 'gudang_baru', dk2, 'RCV-20270102-TRUCK1')!;
  assert.equal(insp2.qtyAktual, 200);
  assert.equal(insp2.selisih, 0);
  assert.equal(insp2.canComplete, true);

  // 2) SJ-001 has qtyAktual=0 (only extra receipt on truck) -> MUST be blocked by ALL_UNRECEIVED on BOTH frontend and backend!
  assert.equal(insp1.qtyAktual, 0);
  assert.equal(insp1.canComplete, false);
  assert.ok(insp1.blockers.some((b) => b.code === 'ALL_UNRECEIVED'));

  const arrivals = buildVehicleArrivals(wh.inboundRegister as any[], wh.masuk as any[]);
  const uiTruck1 = arrivals.find((a) => a.arrivalKey === 'RCV-20270102-TRUCK1')!;
  const uiSj1 = uiTruck1.sjs.find((s) => s.sjNumber === 'SJ-001')!;
  const uiSj2 = uiTruck1.sjs.find((s) => s.sjNumber === 'SJ-002')!;
  assert.equal(uiSj1.canDoneAction, false);
  assert.equal(uiSj2.totalReceivedQty, 200);
  assert.equal(uiSj2.canDoneAction, true);

  // 3) Extra receipt m_extra_untrapped is NOT trapped in usedReceiptIds -> Admin can link it cleanly to reg_other_arr!
  const linkExtra = executeLinkReceiptToLine(wh, 'gudang_baru', {
    ...BASE_OPTS,
    receiptIds: ['m_extra_untrapped'],
    targetLineId: 'reg_other_arr',
    idempotencyKey: 'link_untrapped_extra_1',
  });
  assert.equal(linkExtra.ok, true);
  if (linkExtra.ok) assert.equal(linkExtra.stockChanged, false);
});

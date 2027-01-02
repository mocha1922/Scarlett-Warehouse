import assert from 'node:assert/strict';
import test from 'node:test';
import { datedKey } from '../src/app/core/documentDates.ts';
import { inspectSuratJalanForCompletion } from '../src/app/core/suratJalanCompletion.ts';
import { buildVehicleArrivals, buildUnregisteredPlateRecaps } from '../src/app/core/vehicleArrival.ts';
import {
  extractCanonicalDocCandidates,
  isGenuineExternalDocumentNumber,
  reconcileWarehouseSuratJalanDatabase,
} from '../src/app/core/suratJalanAutoReconcile.ts';

const OPTS = {
  actorName: 'Super Admin Audit',
  actorEmail: 'superadmin@scarlett.co.id',
  nowWib: '02/01/2027 09:00',
  nowMs: Date.parse('2027-01-02T02:00:00Z'),
};

test('Pass 1 & 2: Repairs orphan inboundLineId (GP1 recreated SJ) without touching qty or DONE state', () => {
  const wh: Record<string, unknown> = {
    inboundRegister: [
      {
        id: 'reg_new_1',
        arrivalId: 'RCV-20270101-NEW01',
        receivingId: 'RCV-20270101-NEW01',
        sjNumber: 'GP1/XII/27/0003',
        noDoc: 'GP1/XII/27/0003',
        poNumber: 'PO-003',
        po_delivery_number: 'PO-003',
        tgl: '2027-01-01',
        supplier: 'GP1',
        vehicle_plate_number: 'B 9359 BXA',
        noPlat: 'B 9359 BXA',
        sku: '5000076',
        barcode: '899001',
        nama: 'Velvet Rouge',
        qty: 1000,
        gp1Packing: { qty: 400, by: 'Admin', at: '01/01/2027 10:00', done: false },
      },
    ],
    masuk: [
      {
        id: 'm_orphan_1',
        inboundLineId: 'reg_deleted_old',
        arrivalId: 'RCV-20270101-OLD99',
        noDoc: 'GP1/XII/27/0003',
        tgl: '2027-01-01',
        supplier: 'GP1',
        vehicle_plate_number: 'B 9359 BXA',
        sku: '5000076',
        nama: 'Velvet Rouge',
        lok: 'A01',
        qty: 600,
        by: 'Agung',
        ancanthoDone: false,
      },
    ],
  };

  const res = reconcileWarehouseSuratJalanDatabase(wh, 'gp1', OPTS);
  assert.equal(res.mutations.repairedOrphanLinks, 1);
  assert.equal(res.invariantsVerified.stockUnchanged, true);
  assert.equal(res.invariantsVerified.zeroAutoDone, true);

  const m = (wh.masuk as any[])[0];
  assert.equal(m.inboundLineId, 'reg_new_1');
  assert.equal(m.arrivalId, 'RCV-20270101-NEW01');
  assert.equal(m.ancanthoDone, false);
  assert.equal(m.qty, 600);

  const insp = inspectSuratJalanForCompletion(wh, 'gp1', datedKey({ noDoc: 'GP1/XII/27/0003', tgl: '2027-01-01' }), 'RCV-20270101-NEW01');
  assert.ok(insp);
  assert.equal(insp.qtySj, 1000);
  assert.equal(insp.qtyStorage, 600);
  assert.equal(insp.qtyPackingan, 400);
  assert.equal(insp.qtyAktual, 1000);
  assert.equal(insp.selisih, 0);
  assert.equal(insp.readinessCategory, 'SIAP_DONE');
  assert.equal(insp.alreadyClosed, false);
});

test('Cross-date ADJUSTMENT suction bug is fixed: 2026-12-31 ADJUSTMENT rows never pollute 2027-01-02 ADJUSTMENT SJ', () => {
  const wh: Record<string, unknown> = {
    inboundRegister: [
      {
        id: 'reg_adj_1',
        arrivalId: 'RCV-20270102-UFLAJ',
        receivingId: 'RCV-20270102-UFLAJ',
        sjNumber: 'ADJUSTMENT',
        noDoc: 'ADJUSTMENT',
        poNumber: 'ADJUSTMENT',
        po_delivery_number: 'ADJUSTMENT',
        tgl: '2027-01-02',
        supplier: 'GP1',
        vehicle_plate_number: 'B 9359 BXA',
        sku: '5000030',
        nama: 'Produk Adj',
        qty: 912,
      },
    ],
    masuk: [
      {
        id: 'm_adj_match',
        noDoc: 'ADJUSTMENT',
        tgl: '2027-01-02',
        supplier: 'GP1',
        vehicle_plate_number: 'B 9359 BXA',
        sku: '5000030',
        nama: 'Produk Adj',
        lok: 'A01',
        qty: 912,
        by: 'Admin',
        ancanthoDone: false,
      },
      {
        id: 'm_adj_old_unrelated',
        noDoc: 'ADJUSTMENT',
        tgl: '2026-12-31',
        supplier: 'GP1',
        vehicle_plate_number: 'B 9721 BRV',
        sku: '9999999',
        nama: 'Produk Lain',
        lok: 'B02',
        qty: 500,
        by: 'Admin',
        ancanthoDone: false,
      },
    ],
  };

  const res = reconcileWarehouseSuratJalanDatabase(wh, 'gp1', OPTS);
  assert.equal(res.mutations.createdDraftSjsComplete, 0);
  assert.equal(res.mutations.createdDraftSjsIncomplete, 0);

  const insp = inspectSuratJalanForCompletion(wh, 'gp1', datedKey({ noDoc: 'ADJUSTMENT', tgl: '2027-01-02' }), 'RCV-20270102-UFLAJ');
  assert.ok(insp);
  assert.equal(insp.unmatchedExtraReceipts.length, 0);
  assert.equal(insp.qtyAktual, 912);
  assert.equal(insp.readinessCategory, 'SIAP_DONE');
  assert.equal(insp.canComplete, true);
  assert.equal(insp.alreadyClosed, false);
});

test('Priority 4 space-insensitive plate + multi-RCV distinct SKUs match deterministically, while shared SKU stays ambiguous', () => {
  const wh: Record<string, unknown> = {
    inboundRegister: [
      {
        id: 'reg_ccj_1',
        arrivalId: 'RCV-20261229-A1',
        receivingId: 'RCV-20261229-A1',
        sjNumber: 'PO/06353',
        noDoc: 'PO/06353',
        poNumber: 'PO/06353',
        tgl: '2026-12-29',
        supplier: 'SINAR ALFA OMEGA',
        vehicle_plate_number: 'B 9271 CCJ',
        sku: '5000076',
        nama: 'Velvet Rouge',
        qty: 15144,
      },
      {
        id: 'reg_ccj_2',
        arrivalId: 'RCV-20261229-A2',
        receivingId: 'RCV-20261229-A2',
        sjNumber: 'PO/05067',
        noDoc: 'PO/05067',
        poNumber: 'PO/05067',
        tgl: '2026-12-29',
        supplier: 'SINAR ALFA OMEGA',
        vehicle_plate_number: 'B 9271 CCJ',
        sku: '5000072',
        nama: 'Garden of Whisper',
        qty: 5000,
      },
      {
        id: 'reg_brv_1',
        arrivalId: 'RCV-20261229-B1',
        receivingId: 'RCV-20261229-B1',
        sjNumber: 'GOP/OUT/63058',
        noDoc: 'GOP/OUT/63058',
        poNumber: 'GOP/OUT/63058',
        tgl: '2026-12-29',
        supplier: 'KALIDERES',
        vehicle_plate_number: 'B 9721 BRV',
        sku: '5000037',
        nama: 'Produk BRV',
        qty: 2040,
      },
    ],
    masuk: [
      {
        id: 'm_ccj_1',
        noDoc: '',
        tgl: '2026-12-29',
        vehicle_plate_number: 'B 9271 CCJ',
        sku: '5000076',
        nama: 'Velvet Rouge',
        lok: 'GB1A01',
        qty: 10000,
        by: 'Indra',
        ancanthoDone: false,
      },
      {
        id: 'm_ccj_2',
        noDoc: '',
        tgl: '2026-12-29',
        vehicle_plate_number: 'B9271CCJ', // no spaces!
        sku: '5000076',
        nama: 'Velvet Rouge',
        lok: 'GB1A02',
        qty: 5144,
        by: 'Indra',
        ancanthoDone: false,
      },
      {
        id: 'm_brv_1',
        noDoc: '',
        tgl: '2026-12-29',
        vehicle_plate_number: 'B9721BRV', // no spaces!
        sku: '5000037',
        nama: 'Produk BRV',
        lok: 'GB1B01',
        qty: 2040,
        by: 'Indra',
        ancanthoDone: false,
      },
    ],
  };

  const res = reconcileWarehouseSuratJalanDatabase(wh, 'g_mx9u03fg', OPTS);
  assert.equal(res.mutations.plateAutoLinks, 3);
  assert.equal(res.after.readinessCounts.SIAP_DONE, 2);
  assert.equal(res.after.readinessCounts.BELUM_LENGKAP, 1);

  const arrivals = buildVehicleArrivals(wh.inboundRegister as any[], wh.masuk as any[]);
  const po6353 = arrivals.find((a) => a.arrivalKey === 'RCV-20261229-A1');
  assert.ok(po6353);
  assert.equal(po6353.totalReceivedQty, 15144);
  assert.equal(po6353.readinessCategory, 'SIAP_DONE');
});

test('Pass 3B & Pass 4: Canonical typo match + Case 4.A complete Draft SJ + Case 4.C incomplete Draft SJ (qty=0, blocks DONE) + plate-only kept without fake SJ', () => {
  const wh: Record<string, unknown> = {
    inboundRegister: [
      {
        id: 'reg_po_5972',
        tgl: '2026-12-22',
        supplier: 'SINAR ALFA OMEGA',
        noDoc: 'PO/05972',
        po_delivery_number: 'PO/05972',
        vehicle_plate_number: 'B 9999 AA',
        sku: '5000109',
        nama: 'Produk 5972',
        qty: 3744,
      },
    ],
    masuk: [
      // Typo prefix SAO/PO/05972 -> matches PO/05972 on same date & SKU
      {
        id: 'm_typo_1',
        noDoc: 'SAO/PO/05972',
        tgl: '2026-12-22',
        supplier: 'SINAR ALFA OMEGA',
        vehicle_plate_number: 'B 9999 AA',
        sku: '5000109',
        nama: 'Produk 5972',
        lok: 'GB1A01',
        qty: 3744,
        by: 'Stockkeeper',
        ancanthoDone: false,
      },
      // Case 4.A: genuine unregistered noDoc WITH valid inboundQty -> DRAFT_AUTO
      {
        id: 'm_4a_1',
        noDoc: 'SO/56642',
        tgl: '2026-12-07',
        supplier: 'KALIDERES',
        vehicle_plate_number: 'B 1111 XX',
        sku: '5000011',
        nama: 'Produk 4A',
        lok: 'GB1C01',
        qty: 1200,
        inboundQty: 1200,
        by: 'Stockkeeper',
        ancanthoDone: false,
      },
      // Case 4.C: genuine unregistered noDoc WITHOUT inboundQty -> DATA_BELUM_LENGKAP (qty = 0, NEVER 850!)
      {
        id: 'm_4c_1',
        noDoc: 'GOP/OUT/63042',
        tgl: '2026-12-28',
        supplier: 'KALIDERES',
        vehicle_plate_number: '',
        sku: '5000022',
        nama: 'Produk 4C',
        lok: 'GB1D01',
        qty: 850,
        by: 'Stockkeeper',
        ancanthoDone: false,
      },
      // Plate-only without noDoc -> MUST NOT invent fake SJ!
      {
        id: 'm_plate_only',
        noDoc: '',
        tgl: '2027-01-02',
        vehicle_plate_number: 'B 0987 BN2',
        sku: '5000099',
        nama: 'Tanpa SJ',
        lok: 'GB1E01',
        qty: 816,
        by: 'Stockkeeper',
        ancanthoDone: false,
      },
      // Internal DCC adjustment -> MUST NOT create Draft SJ!
      {
        id: 'm_dcc_internal',
        noDoc: 'DCC 18 DES 26',
        tgl: '2026-12-18',
        sku: '5000099',
        nama: 'Internal DCC',
        lok: 'GB1E01',
        qty: 50,
        by: 'Admin',
        ancanthoDone: false,
      },
    ],
  };

  const res = reconcileWarehouseSuratJalanDatabase(wh, 'g_mx9u03fg', OPTS);
  assert.equal(res.mutations.stabilizedArrivalLines, 1);
  assert.equal(res.mutations.canonicalDocMatches, 1);
  assert.equal(res.mutations.createdDraftSjsComplete, 1);
  assert.equal(res.mutations.createdDraftSjsIncomplete, 1);
  assert.equal(res.invariantsVerified.stockUnchanged, true);
  assert.equal(res.invariantsVerified.zeroAutoDone, true);

  // Verify Case 4.A Draft SJ
  const draft4A = (wh.inboundRegister as any[]).find((r) => r.noDoc === 'SO/56642');
  assert.ok(draft4A);
  assert.equal(draft4A.isAutoDraft, true);
  assert.equal(draft4A.draftStatus, 'DRAFT_AUTO');
  assert.equal(draft4A.qty, 1200);
  assert.equal(draft4A.sjCompleted, undefined);
  const insp4A = inspectSuratJalanForCompletion(wh, 'g_mx9u03fg', datedKey(draft4A), draft4A.arrivalId);
  assert.ok(insp4A);
  assert.equal(insp4A.readinessCategory, 'SIAP_DONE');
  assert.equal(insp4A.canComplete, true);
  assert.equal(insp4A.alreadyClosed, false);

  // Verify Case 4.C Draft SJ (qty MUST be 0, NOT 850, and blocks DONE!)
  const draft4C = (wh.inboundRegister as any[]).find((r) => r.noDoc === 'GOP/OUT/63042');
  assert.ok(draft4C);
  assert.equal(draft4C.isAutoDraft, true);
  assert.equal(draft4C.draftStatus, 'DATA_BELUM_LENGKAP');
  assert.equal(draft4C.dataIncomplete, true);
  assert.equal(draft4C.qty, 0);
  assert.ok(draft4C.missingFields.includes('Qty Dokumen SJ'));
  assert.ok(draft4C.missingFields.includes('Plat Mobil'));
  const insp4C = inspectSuratJalanForCompletion(wh, 'g_mx9u03fg', datedKey(draft4C), draft4C.arrivalId);
  assert.ok(insp4C);
  assert.equal(insp4C.readinessCategory, 'DATA_BELUM_LENGKAP');
  assert.equal(insp4C.canComplete, false);
  assert.ok(insp4C.blockers.some((b) => b.code === 'DATA_BELUM_LENGKAP'));
  assert.equal(insp4C.qtyAktual, 850);
  assert.equal(insp4C.qtySj, 0);

  // Plate-only row MUST remain visible in Panel Perlu Pemeriksaan (NOT turned into fake SJ)
  const unreg = buildUnregisteredPlateRecaps(wh.inboundRegister as any[], wh.masuk as any[]);
  assert.equal(unreg.length, 1);
  assert.equal(unreg[0].vehiclePlate, 'B 0987 BN2');
  assert.equal(unreg[0].reviewKind, 'NO_SJ_YET');

  // Helper checks
  assert.equal(isGenuineExternalDocumentNumber('DCC 18 DES 26'), false);
  assert.equal(isGenuineExternalDocumentNumber('WHBC'), false);
  assert.equal(isGenuineExternalDocumentNumber('ADJUSTMENT'), false);
  assert.equal(isGenuineExternalDocumentNumber('GOP/OUT/63042'), true);
  assert.ok(extractCanonicalDocCandidates('GOP/OUT/62362GB1F010').includes('GOP/OUT/62362'));
  assert.ok(extractCanonicalDocCandidates('SAO/PO/05972').includes('PO/05972'));
});

test('Pass 3C: Recovers 1-2 char plate typos on open unfulfilled SJs while NEVER reopening implicitly-closed SJs (ancanthoDone=true)', () => {
  const wh: Record<string, unknown> = {
    inboundRegister: [
      // Open Dec 31 SJ with plate typo B 9359 BXA (stockkeeper typed B 939 BXA / B 9358 BXA)
      {
        id: 'reg_dec31_open',
        arrivalId: 'legacy|2026-12-31|B 9359 BXA',
        receivingId: 'legacy|2026-12-31|B 9359 BXA',
        sjNumber: 'GOP/OUT/63432',
        noDoc: 'GOP/OUT/63432',
        poNumber: 'GOP/OUT/63432',
        tgl: '2026-12-31',
        supplier: 'KALIDERES',
        vehicle_plate_number: 'B 9359 BXA',
        noPlat: 'B 9359 BXA',
        sku: '5000076',
        nama: 'Velvet Rouge',
        qty: 1200,
      },
      // Legacy implicitly-closed Dec 29 SJ (sjCompleted unset, but existing receipt has ancanthoDone=true!)
      {
        id: 'reg_dec29_closed',
        arrivalId: 'RCV-20261229-61TG2',
        receivingId: 'RCV-20261229-61TG2',
        sjNumber: 'PO/06353',
        noDoc: 'PO/06353',
        poNumber: 'PO/06353',
        tgl: '2026-12-29',
        supplier: 'SINAR ALFA OMEGA',
        vehicle_plate_number: 'B 9271 CCJ',
        noPlat: 'B 9271 CCJ',
        sku: '5000076',
        nama: 'Velvet Rouge',
        qty: 500,
      },
    ],
    masuk: [
      // Plate typo receipts for Dec 31 open SJ
      {
        id: 'm_dec31_typo1',
        noDoc: '',
        tgl: '2026-12-31',
        vehicle_plate_number: 'B 939 BXA',
        sku: '5000076',
        nama: 'Velvet Rouge',
        lok: 'GB1A01',
        qty: 700,
        by: 'Stockkeeper',
        ancanthoDone: false,
      },
      {
        id: 'm_dec31_typo2',
        noDoc: '',
        tgl: '2026-12-31',
        vehicle_plate_number: 'B 9358 BXA',
        sku: '5000076',
        nama: 'Velvet Rouge',
        lok: 'GB1A02',
        qty: 500,
        by: 'Stockkeeper',
        ancanthoDone: false,
      },
      // Already-done receipt closing PO/06353 implicitly
      {
        id: 'm_dec29_done',
        inboundLineId: 'reg_dec29_closed',
        arrivalId: 'RCV-20261229-61TG2',
        noDoc: 'PO/06353',
        tgl: '2026-12-29',
        vehicle_plate_number: 'B 9271 CCJ',
        sku: '5000076',
        nama: 'Velvet Rouge',
        lok: 'GB1B01',
        qty: 500,
        by: 'Stockkeeper',
        ancanthoDone: true,
      },
      // Unrelated open receipt on Dec 29 with same plate B 9271 CCJ (or 1-char typo) -> MUST NOT touch closed PO/06353!
      {
        id: 'm_dec29_unrelated_same_plate',
        noDoc: '',
        tgl: '2026-12-29',
        vehicle_plate_number: 'B 9271 CCJ',
        sku: '5000076',
        nama: 'Velvet Rouge',
        lok: 'GB1B02',
        qty: 300,
        by: 'Stockkeeper',
        ancanthoDone: false,
      },
      {
        id: 'm_dec29_unrelated_typo',
        noDoc: '',
        tgl: '2026-12-29',
        vehicle_plate_number: 'B 9272 CCJ',
        sku: '5000076',
        nama: 'Velvet Rouge',
        lok: 'GB1B03',
        qty: 200,
        by: 'Stockkeeper',
        ancanthoDone: false,
      },
    ],
  };

  const res = reconcileWarehouseSuratJalanDatabase(wh, 'g_mx9u03fg', {
    ...OPTS,
    autoCreateDrafts: false,
  });

  // Closed SJ count MUST remain 1 (never reopened!)
  assert.equal(res.before.closedSjs, 1);
  assert.equal(res.after.closedSjs, 1);

  // legacy|... ID on Dec 31 SJ MUST be normalized to RCV-20261231-XXXXX
  const regOpen = (wh.inboundRegister as any[]).find((r) => r.id === 'reg_dec31_open');
  assert.ok(String(regOpen.arrivalId).startsWith('RCV-20261231-'));
  assert.equal(String(regOpen.arrivalId).startsWith('legacy|'), false);

  // Both Dec 31 plate-typo receipts MUST link to reg_dec31_open (total 1200 -> SIAP_DONE)
  assert.equal(res.mutations.plateAutoLinks, 2);
  const inspOpen = inspectSuratJalanForCompletion(
    wh,
    'g_mx9u03fg',
    datedKey(regOpen),
    regOpen.arrivalId
  );
  assert.ok(inspOpen);
  assert.equal(inspOpen.qtyAktual, 1200);
  assert.equal(inspOpen.readinessCategory, 'SIAP_DONE');
  assert.equal(inspOpen.alreadyClosed, false);

  // Closed PO/06353 MUST remain closed & untouched; unrelated Dec 29 receipts MUST remain unlinked
  const inspClosed = inspectSuratJalanForCompletion(
    wh,
    'g_mx9u03fg',
    datedKey({ noDoc: 'PO/06353', tgl: '2026-12-29' }),
    'RCV-20261229-61TG2'
  );
  assert.ok(inspClosed);
  assert.equal(inspClosed.alreadyClosed, true);
  assert.equal(inspClosed.qtyAktual, 500);
  const mSame = (wh.masuk as any[]).find((r) => r.id === 'm_dec29_unrelated_same_plate');
  const mTypo = (wh.masuk as any[]).find((r) => r.id === 'm_dec29_unrelated_typo');
  assert.equal(mSame.inboundLineId, undefined);
  assert.equal(mTypo.inboundLineId, undefined);
});

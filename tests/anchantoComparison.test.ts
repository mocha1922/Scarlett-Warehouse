import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildComparisonReports,
  computeNextScheduledSyncAt,
  computeStockComparison,
  selectAnchantoQtyByType,
  type AnchantoSnapshotItemInput,
  type HistoricalSnapshotSummary,
  type ScarlettStockInputRow,
} from '../src/app/core/anchantoComparison.ts';

test('Stock Comparison Engine computes MATCH, SELISIH (+/-), ONLY_SCARLETT, ONLY_ANCHANTO, INVALID and Accuracy % accurately', () => {
  const scarlett: ScarlettStockInputRow[] = [
    { sku: '500001', productName: 'Lotion A', warehouseId: 'gp1', warehouseName: 'GP1', qty: 100 },
    { sku: ' 500002 ', productName: 'Serum B', warehouseId: 'gp1', warehouseName: 'GP1', qty: 150 },
    { sku: '500003', productName: 'Wash C', warehouseId: 'gp1', warehouseName: 'GP1', qty: 80 },
    { sku: '500004', productName: 'Cream D', warehouseId: 'gp1', warehouseName: 'GP1', qty: 50 },
    { sku: '500006', productName: 'Zero Match Item', warehouseId: 'gp1', warehouseName: 'GP1', qty: 0 },
  ];

  const anchanto: AnchantoSnapshotItemInput[] = [
    { skuRaw: '500001', productName: 'Lotion A', warehouseName: 'Anchanto GP1', onHandQty: 100, availableQty: 90, reservedQty: 10, inboundQty: 0 },
    { skuRaw: '500002', productName: 'Serum B', warehouseName: 'Anchanto GP1', onHandQty: 120, availableQty: 110, reservedQty: 10, inboundQty: 0 },
    { skuRaw: '500003', productName: 'Wash C', warehouseName: 'Anchanto GP1', onHandQty: 100, availableQty: 95, reservedQty: 5, inboundQty: 0 },
    { skuRaw: '500005', productName: 'Toner E', warehouseName: 'Anchanto GP1', onHandQty: 70, availableQty: 70, reservedQty: 0, inboundQty: 0 },
    { skuRaw: '500006', productName: 'Zero Match Item', warehouseName: 'Anchanto GP1', onHandQty: 0, availableQty: 0, reservedQty: 0, inboundQty: 0 },
    { skuRaw: '', productName: 'Broken Row', warehouseName: 'Anchanto GP1', onHandQty: 5, availableQty: 5, reservedQty: 0, inboundQty: 0 },
  ];

  const res = computeStockComparison(scarlett, anchanto, {
    quantityType: 'on_hand',
    warehouseMappings: [
      { anchantoWarehouse: 'Anchanto GP1', scarlettWarehouseId: 'gp1', scarlettWarehouseName: 'GP1', enabled: true },
    ],
    scarlettWarehousesMeta: [{ id: 'gp1', nama: 'GP1' }],
  });

  const bySku = new Map(res.rows.filter((r) => r.status !== 'INVALID').map((r) => [r.sku, r]));
  assert.equal(bySku.get('500001')?.status, 'MATCH');
  assert.equal(bySku.get('500001')?.difference, 0);

  assert.equal(bySku.get('500002')?.status, 'SELISIH');
  assert.equal(bySku.get('500002')?.difference, 30);

  assert.equal(bySku.get('500003')?.status, 'SELISIH');
  assert.equal(bySku.get('500003')?.difference, -20);

  assert.equal(bySku.get('500004')?.status, 'ONLY_SCARLETT');
  assert.equal(bySku.get('500004')?.difference, 50);

  assert.equal(bySku.get('500005')?.status, 'ONLY_ANCHANTO');
  assert.equal(bySku.get('500005')?.difference, -70);

  // Zero stock is valid and equals MATCH (0 === 0)!
  assert.equal(bySku.get('500006')?.status, 'MATCH');
  assert.equal(bySku.get('500006')?.difference, 0);

  // KPI verification: 6 valid SKUs compared (2 MATCH, 4 DISCREPANCY), 1 INVALID excluded from denominator
  assert.equal(res.kpi.totalSkuCompared, 6);
  assert.equal(res.kpi.totalMatch, 2);
  assert.equal(res.kpi.totalDiscrepancy, 4);
  assert.equal(res.kpi.onlyScarlett, 1);
  assert.equal(res.kpi.onlyAnchanto, 1);
  assert.equal(res.kpi.totalInvalid, 1);
  assert.equal(res.kpi.totalPositiveDiff, 80); // +30 + +50
  assert.equal(res.kpi.totalNegativeDiff, -90); // -20 + -70
  assert.equal(res.kpi.stockAccuracyPct, 33.33);
});

test('Distinguishes Available Stock vs On-Hand Stock strictly and isolates same SKU across multiple warehouses', () => {
  const sampleItem: AnchantoSnapshotItemInput = {
    skuRaw: 'SKU-MULTI',
    productName: 'Multi WH Product',
    warehouseName: 'WH A',
    onHandQty: 100,
    availableQty: 85,
    reservedQty: 15,
    inboundQty: 20,
  };
  assert.equal(selectAnchantoQtyByType(sampleItem, 'on_hand'), 100);
  assert.equal(selectAnchantoQtyByType(sampleItem, 'available'), 85);
  assert.equal(selectAnchantoQtyByType(sampleItem, 'reserved'), 15);
  assert.equal(selectAnchantoQtyByType(sampleItem, 'inbound'), 20);

  // Missing availableQty MUST return null (never silently fall back to onHandQty!)
  const onlyOnHand: AnchantoSnapshotItemInput = {
    skuRaw: 'SKU-ONLY-OH',
    productName: 'Only On Hand',
    warehouseName: 'WH A',
    onHandQty: 50,
    availableQty: null,
    reservedQty: null,
    inboundQty: null,
  };
  assert.equal(selectAnchantoQtyByType(onlyOnHand, 'available'), null);

  // Same SKU across 2 distinct warehouses MUST be compared separately per warehouse
  const comp = computeStockComparison(
    [
      { sku: 'SKU-MULTI', productName: 'Multi WH Product', warehouseId: 'gp1', warehouseName: 'GP1', qty: 85 },
      { sku: 'SKU-MULTI', productName: 'Multi WH Product', warehouseId: 'gp2', warehouseName: 'GP2', qty: 40 },
    ],
    [
      { skuRaw: 'SKU-MULTI', productName: 'Multi WH Product', warehouseName: 'WH A', onHandQty: 100, availableQty: 85, reservedQty: 15, inboundQty: 0 },
      { skuRaw: 'SKU-MULTI', productName: 'Multi WH Product', warehouseName: 'WH B', onHandQty: 50, availableQty: 50, reservedQty: 0, inboundQty: 0 },
    ],
    {
      quantityType: 'available',
      warehouseMappings: [
        { anchantoWarehouse: 'WH A', scarlettWarehouseId: 'gp1', scarlettWarehouseName: 'GP1', enabled: true },
        { anchantoWarehouse: 'WH B', scarlettWarehouseId: 'gp2', scarlettWarehouseName: 'GP2', enabled: true },
      ],
    }
  );
  assert.equal(comp.rows.length, 2);
  const gp1Row = comp.rows.find((r) => r.scarlettWarehouseId === 'gp1')!;
  const gp2Row = comp.rows.find((r) => r.scarlettWarehouseId === 'gp2')!;
  assert.equal(gp1Row.status, 'MATCH'); // 85 === 85 (available)
  assert.equal(gp2Row.status, 'SELISIH'); // 40 - 50 = -10
  assert.equal(gp2Row.difference, -10);
});

test('Reports identify recurring discrepancies, period changes, and schedule next-run calculations', () => {
  const prevComp = computeStockComparison(
    [{ sku: 'SKU-REC', productName: 'Recurring Item', warehouseId: 'gp1', warehouseName: 'GP1', qty: 100 }],
    [{ skuRaw: 'SKU-REC', productName: 'Recurring Item', warehouseName: 'GP1', onHandQty: 90, availableQty: 90, reservedQty: 0, inboundQty: 0 }],
    { quantityType: 'on_hand', warehouseMappings: [], scarlettWarehousesMeta: [{ id: 'gp1', nama: 'GP1' }] }
  );
  const curComp = computeStockComparison(
    [{ sku: 'SKU-REC', productName: 'Recurring Item', warehouseId: 'gp1', warehouseName: 'GP1', qty: 100 }],
    [{ skuRaw: 'SKU-REC', productName: 'Recurring Item', warehouseName: 'GP1', onHandQty: 80, availableQty: 80, reservedQty: 0, inboundQty: 0 }],
    { quantityType: 'on_hand', warehouseMappings: [], scarlettWarehousesMeta: [{ id: 'gp1', nama: 'GP1' }] }
  );
  const hist: HistoricalSnapshotSummary[] = [
    { snapshotId: 'snap1', syncId: 'sync1', capturedAt: '2026-12-28T01:00:00Z', quantityType: 'on_hand', kpi: prevComp.kpi, discrepancySkuKeys: ['WH:gp1::SKU-REC'] },
    { snapshotId: 'snap2', syncId: 'sync2', capturedAt: '2026-12-29T01:00:00Z', quantityType: 'on_hand', kpi: curComp.kpi, discrepancySkuKeys: ['WH:gp1::SKU-REC'] },
  ];
  const reports = buildComparisonReports(curComp, hist, prevComp);
  assert.equal(reports.recurringDiscrepancies.length, 1);
  assert.equal(reports.recurringDiscrepancies[0].occurrenceCount, 2);
  assert.equal(reports.periodChanges.length, 1);
  assert.equal(reports.periodChanges[0].diffDelta, 10); // +20 - +10 = +10

  const baseMs = Date.parse('2026-12-30T00:00:00Z');
  assert.equal(computeNextScheduledSyncAt(false, 'every_1h', 60, baseMs), null);
  assert.equal(computeNextScheduledSyncAt(true, 'every_6h', 360, baseMs), '2026-12-30T06:00:00.000Z');
  assert.equal(computeNextScheduledSyncAt(true, 'custom', 45, baseMs), '2026-12-30T00:45:00.000Z');
});

test('Auto-consolidates single Anchanto WMS warehouse (Scarlett Warehouse) against all Scarlett physical warehouses with per-site breakdown', () => {
  const comp = computeStockComparison(
    [
      { sku: '5000076', productName: 'VELVET ROUGE', warehouseId: 'gudang_baru', warehouseName: 'GUDANG BARU', qty: 105936 },
      { sku: '5000076', productName: 'VELVET ROUGE', warehouseId: 'gp1', warehouseName: 'Scarlett GP1', qty: 16206 },
      { sku: '500120', productName: 'LAZULI FROST', warehouseId: 'gudang_baru', warehouseName: 'GUDANG BARU', qty: 48600 },
    ],
    [
      { skuRaw: '5000076', productName: 'VELVET ROUGE', warehouseName: 'Scarlett Warehouse', onHandQty: 122142, availableQty: 121000, reservedQty: 1142, inboundQty: 0 },
      { skuRaw: '500120', productName: 'LAZULI FROST', warehouseName: 'Scarlett Warehouse', onHandQty: 57383, availableQty: 57000, reservedQty: 383, inboundQty: 0 },
      { skuRaw: '200028', productName: 'PVC SHRINK', warehouseName: 'Scarlett Warehouse', onHandQty: 4948800, availableQty: 4948800, reservedQty: 0, inboundQty: 0 },
    ],
    {
      quantityType: 'on_hand',
      warehouseMappings: [],
      scarlettWarehousesMeta: [
        { id: 'gudang_baru', nama: 'GUDANG BARU' },
        { id: 'gp1', nama: 'Scarlett GP1' },
      ],
    }
  );

  // Must produce 3 merged SKU rows (NOT split into separate ONLY_SCARLETT + ONLY_ANCHANTO rows!)
  assert.equal(comp.rows.length, 3);
  const bySku = new Map(comp.rows.map((r) => [r.sku, r]));
  assert.equal(bySku.get('5000076')?.status, 'MATCH');
  assert.equal(bySku.get('5000076')?.scarlettStock, 122142);
  assert.equal(bySku.get('5000076')?.difference, 0);
  assert.equal(bySku.get('5000076')?.scarlettBreakdown?.length, 2);

  assert.equal(bySku.get('500120')?.status, 'SELISIH');
  assert.equal(bySku.get('500120')?.difference, -8783);

  assert.equal(bySku.get('200028')?.status, 'ONLY_ANCHANTO');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildMovementChartSvg,
  buildStockHealthDonutSvg,
  computeMovementSeries,
  computeStockHealthBreakdown,
} from '../src/app/core/dashboardCharts.ts';

test('computeMovementSeries aggregates real daily Masuk vs Keluar respecting cutoff', () => {
  const masuk = [
    { tgl: '2026-12-20', qty: 100 }, // before cutoff
    { tgl: '2026-12-24', qty: 40 },
    { tgl: '2026-12-24', qty: 15 },
    { tgl: '2026-12-26', qty: 25 },
  ];
  const keluar = [
    { tgl: '2026-12-24', qty: 10 },
    { tgl: '2026-12-25', qty: 30 },
  ];

  const series = computeMovementSeries(masuk, keluar, 7, '2026-12-21', '2026-12-26');
  assert.equal(series.windowDays, 7);
  assert.equal(series.days.length, 7);
  assert.equal(series.totalMasuk, 80);
  assert.equal(series.totalKeluar, 40);
  assert.equal(series.net, 40);
  assert.equal(series.peak, 55);
  assert.equal(series.activeDays, 3);

  const svg = buildMovementChartSvg(series);
  assert.match(svg, /<svg/);
  assert.match(svg, /var\(--ok\)/);
  assert.match(svg, /var\(--accent\)/);
});

test('buildMovementChartSvg renders clean empty state when no activity exists', () => {
  const empty = computeMovementSeries([], [], 14, '', '2026-12-26');
  const html = buildMovementChartSvg(empty);
  assert.match(html, /Belum ada transaksi Barang Masuk atau Barang Keluar/);
});

test('computeStockHealthBreakdown classifies aman, menipis, kosong, and minus accurately', () => {
  const rows = [
    { qty: 50 },
    { qty: 20 },
    { qty: 10 }, // <= 10 menipis
    { qty: 3 },  // menipis
    { qty: 0 },  // kosong
    { qty: -4 }, // minus
  ];
  const health = computeStockHealthBreakdown(rows, 10);
  assert.equal(health.total, 6);
  assert.equal(health.positiveRows, 4);
  assert.deepEqual(
    health.segments.map((s) => [s.key, s.count]),
    [
      ['aman', 2],
      ['menipis', 2],
      ['kosong', 1],
      ['minus', 1],
    ]
  );

  const donut = buildStockHealthDonutSvg(health);
  assert.match(donut, /<svg/);
  assert.match(donut, /Stok Aman/);
  assert.match(donut, /Stok Minus/);
});

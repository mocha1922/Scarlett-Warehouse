import { addDaysISO, esc, fmtNum, todayISO } from '../utils/format.ts';

export type MovementWindowDays = 7 | 14 | 30;

export interface MovementDayPoint {
  tgl: string;
  shortLabel: string;
  masuk: number;
  keluar: number;
}

export interface MovementSeries {
  windowDays: MovementWindowDays;
  days: MovementDayPoint[];
  totalMasuk: number;
  totalKeluar: number;
  net: number;
  peak: number;
  activeDays: number;
}

export interface StockHealthSegment {
  key: 'aman' | 'menipis' | 'kosong' | 'minus';
  label: string;
  count: number;
  pct: number;
  color: string;
}

export interface StockHealthBreakdown {
  total: number;
  positiveRows: number;
  segments: StockHealthSegment[];
}

function formatShortIndoDate(iso: string): string {
  const parts = String(iso || '').split('-');
  if (parts.length !== 3) return iso;
  return `${parts[2]}/${parts[1]}`;
}

export function computeMovementSeries(
  activeMasuk: Array<{ tgl?: string; qty?: number }>,
  activeKeluar: Array<{ tgl?: string; qty?: number }>,
  windowDays: MovementWindowDays = 14,
  cutoff = '',
  referenceToday?: string
): MovementSeries {
  const safeWindow: MovementWindowDays = windowDays === 7 || windowDays === 30 ? windowDays : 14;
  const today = referenceToday || todayISO();
  const startIso = addDaysISO(today, -(safeWindow - 1));

  const days: MovementDayPoint[] = [];
  const dayMap: Record<string, MovementDayPoint> = Object.create(null);

  for (let i = 0; i < safeWindow; i++) {
    const tgl = addDaysISO(startIso, i);
    const point: MovementDayPoint = {
      tgl,
      shortLabel: formatShortIndoDate(tgl),
      masuk: 0,
      keluar: 0,
    };
    days.push(point);
    dayMap[tgl] = point;
  }

  for (const row of activeMasuk || []) {
    const tgl = String(row?.tgl || '');
    if (!tgl || !dayMap[tgl]) continue;
    if (cutoff && tgl < cutoff) continue;
    const qty = Number(row?.qty || 0);
    if (Number.isFinite(qty) && qty > 0) dayMap[tgl].masuk += qty;
  }

  for (const row of activeKeluar || []) {
    const tgl = String(row?.tgl || '');
    if (!tgl || !dayMap[tgl]) continue;
    if (cutoff && tgl < cutoff) continue;
    const qty = Number(row?.qty || 0);
    if (Number.isFinite(qty) && qty > 0) dayMap[tgl].keluar += qty;
  }

  let totalMasuk = 0;
  let totalKeluar = 0;
  let peak = 0;
  let activeDays = 0;

  for (const d of days) {
    totalMasuk += d.masuk;
    totalKeluar += d.keluar;
    if (d.masuk > peak) peak = d.masuk;
    if (d.keluar > peak) peak = d.keluar;
    if (d.masuk > 0 || d.keluar > 0) activeDays++;
  }

  return {
    windowDays: safeWindow,
    days,
    totalMasuk,
    totalKeluar,
    net: totalMasuk - totalKeluar,
    peak,
    activeDays,
  };
}

export function buildMovementChartSvg(series: MovementSeries): string {
  if (!series || series.days.length === 0 || (series.totalMasuk === 0 && series.totalKeluar === 0)) {
    return (
      '<div class="viz-empty muted">' +
      'Belum ada transaksi Barang Masuk atau Barang Keluar dalam ' +
      series.windowDays +
      ' hari terakhir.' +
      '</div>'
    );
  }

  const svgW = 640;
  const svgH = 196;
  const padL = 46;
  const padR = 14;
  const padT = 14;
  const padB = 30;
  const plotW = svgW - padL - padR;
  const plotH = svgH - padT - padB;
  const count = series.days.length;
  const slotW = plotW / count;
  const barGap = count >= 30 ? 1 : 2;
  const barW = Math.max(4, Math.min(18, Math.floor((slotW - (count >= 30 ? 4 : 10)) / 2)));

  // Round max value to clean tick step
  const rawMax = Math.max(4, series.peak);
  const magnitude = Math.pow(10, Math.floor(Math.log10(rawMax)));
  const niceMax = Math.ceil(rawMax / (magnitude / 2)) * (magnitude / 2);

  const labelStep = count <= 7 ? 1 : count <= 14 ? 2 : 5;

  let out =
    '<svg viewBox="0 0 ' +
    svgW +
    ' ' +
    svgH +
    '" class="viz-svg" role="img" aria-label="Grafik tren Barang Masuk vs Barang Keluar ' +
    series.windowDays +
    ' hari terakhir">';

  // Grid lines & Y-axis ticks (4 steps)
  for (let g = 0; g <= 4; g++) {
    const ratio = g / 4;
    const y = Number((padT + plotH * ratio).toFixed(1));
    const val = Math.round(niceMax * (1 - ratio));
    out +=
      '<line x1="' +
      padL +
      '" y1="' +
      y +
      '" x2="' +
      (svgW - padR) +
      '" y2="' +
      y +
      '" stroke="var(--border)" stroke-dasharray="' +
      (g === 4 ? '' : '3 3') +
      '" />';
    out +=
      '<text x="' +
      (padL - 8) +
      '" y="' +
      (y + 3.5) +
      '" text-anchor="end" font-size="10.5" fill="var(--text-subtle)">' +
      esc(val >= 1000 ? (val / 1000).toFixed(val % 1000 === 0 ? 0 : 1) + 'k' : String(val)) +
      '</text>';
  }

  series.days.forEach((pt, idx) => {
    const cx = padL + idx * slotW + slotW / 2;
    const hIn = pt.masuk > 0 ? Math.max(2, Math.round((pt.masuk / niceMax) * plotH)) : 0;
    const hOut = pt.keluar > 0 ? Math.max(2, Math.round((pt.keluar / niceMax) * plotH)) : 0;
    const xIn = Number((cx - barW - barGap / 2).toFixed(1));
    const xOut = Number((cx + barGap / 2).toFixed(1));
    const tipText =
      pt.tgl +
      ' · Masuk ' +
      fmtNum(pt.masuk) +
      ' PCS · Keluar ' +
      fmtNum(pt.keluar) +
      ' PCS';

    // Invisible hover hit area per day slot for smooth interaction
    out +=
      '<g class="viz-bar-hit" data-viz-tip="' +
      esc(tipText) +
      '" tabindex="0" role="graphics-symbol" aria-label="' +
      esc(tipText) +
      '">' +
      '<title>' +
      esc(tipText) +
      '</title>' +
      '<rect x="' +
      Number((padL + idx * slotW).toFixed(1)) +
      '" y="' +
      padT +
      '" width="' +
      Number(slotW.toFixed(1)) +
      '" height="' +
      plotH +
      '" fill="transparent" />';

    if (hIn > 0) {
      out +=
        '<rect x="' +
        xIn +
        '" y="' +
        (padT + plotH - hIn) +
        '" width="' +
        barW +
        '" height="' +
        hIn +
        '" rx="2.5" fill="var(--ok)" />';
    }
    if (hOut > 0) {
      out +=
        '<rect x="' +
        xOut +
        '" y="' +
        (padT + plotH - hOut) +
        '" width="' +
        barW +
        '" height="' +
        hOut +
        '" rx="2.5" fill="var(--accent)" />';
    }
    out += '</g>';

    if (idx % labelStep === 0 || idx === count - 1) {
      out +=
        '<text x="' +
        Number(cx.toFixed(1)) +
        '" y="' +
        (svgH - 9) +
        '" text-anchor="middle" font-size="10" fill="var(--text-subtle)">' +
        esc(pt.shortLabel) +
        '</text>';
    }
  });

  out += '</svg>';
  return out;
}

export function computeStockHealthBreakdown(
  rows: Array<{ qty?: number }>,
  minThreshold = 10
): StockHealthBreakdown {
  const thresh = Math.max(0, Number(minThreshold || 0));
  let aman = 0;
  let menipis = 0;
  let kosong = 0;
  let minus = 0;

  for (const r of rows || []) {
    const q = Number(r?.qty || 0);
    if (q < 0) minus++;
    else if (q === 0) kosong++;
    else if (q <= thresh) menipis++;
    else aman++;
  }

  const total = aman + menipis + kosong + minus;
  const pct = (n: number) => (total > 0 ? Number(((n / total) * 100).toFixed(1)) : 0);

  return {
    total,
    positiveRows: aman + menipis,
    segments: [
      { key: 'aman', label: 'Stok Aman', count: aman, pct: pct(aman), color: 'var(--ok)' },
      { key: 'menipis', label: 'Menipis (≤ ' + fmtNum(thresh) + ')', count: menipis, pct: pct(menipis), color: 'var(--warn)' },
      { key: 'kosong', label: 'Kosong (0 PCS)', count: kosong, pct: pct(kosong), color: 'var(--border-strong)' },
      { key: 'minus', label: 'Stok Minus', count: minus, pct: pct(minus), color: 'var(--err)' },
    ],
  };
}

export function buildStockHealthDonutSvg(breakdown: StockHealthBreakdown): string {
  const size = 148;
  const cx = size / 2;
  const cy = size / 2;
  const radius = 54;
  const strokeWidth = 18;
  const circumference = 2 * Math.PI * radius;

  let offset = 0;
  let arcs = '';

  if (breakdown.total > 0) {
    for (const seg of breakdown.segments) {
      if (seg.count <= 0) continue;
      const fraction = seg.count / breakdown.total;
      const segLen = fraction * circumference;
      const gap = breakdown.segments.filter((s) => s.count > 0).length > 1 ? 2 : 0;
      const dashLen = Math.max(1.5, segLen - gap);
      arcs +=
        '<circle cx="' +
        cx +
        '" cy="' +
        cy +
        '" r="' +
        radius +
        '" fill="none" stroke="' +
        seg.color +
        '" stroke-width="' +
        strokeWidth +
        '" stroke-dasharray="' +
        dashLen.toFixed(2) +
        ' ' +
        (circumference - dashLen).toFixed(2) +
        '" stroke-dashoffset="' +
        (-offset).toFixed(2) +
        '" transform="rotate(-90 ' +
        cx +
        ' ' +
        cy +
        ')">' +
        '<title>' +
        esc(seg.label + ': ' + fmtNum(seg.count) + ' baris (' + seg.pct + '%)') +
        '</title></circle>';
      offset += segLen;
    }
  } else {
    arcs =
      '<circle cx="' +
      cx +
      '" cy="' +
      cy +
      '" r="' +
      radius +
      '" fill="none" stroke="var(--surface-2)" stroke-width="' +
      strokeWidth +
      '" />';
  }

  const svg =
    '<svg viewBox="0 0 ' +
    size +
    ' ' +
    size +
    '" width="' +
    size +
    '" height="' +
    size +
    '" role="img" aria-label="Distribusi status kesehatan stok">' +
    '<circle cx="' +
    cx +
    '" cy="' +
    cy +
    '" r="' +
    radius +
    '" fill="none" stroke="var(--surface-2)" stroke-width="' +
    strokeWidth +
    '" />' +
    arcs +
    '<text x="' +
    cx +
    '" y="' +
    (cy - 3) +
    '" text-anchor="middle" font-size="20" font-weight="700" fill="var(--text)" class="num">' +
    esc(fmtNum(breakdown.positiveRows)) +
    '</text>' +
    '<text x="' +
    cx +
    '" y="' +
    (cy + 14) +
    '" text-anchor="middle" font-size="10.5" fill="var(--text-subtle)">Baris Aktif</text>' +
    '</svg>';

  const legend = breakdown.segments
    .map(
      (seg) =>
        '<div class="viz-donut-row">' +
        '<span class="viz-donut-row-label"><span class="viz-swatch" style="background:' +
        seg.color +
        '"></span>' +
        esc(seg.label) +
        '</span>' +
        '<span class="viz-donut-row-val">' +
        fmtNum(seg.count) +
        '<span class="viz-donut-row-pct">(' +
        seg.pct +
        '%)</span></span>' +
        '</div>'
    )
    .join('');

  return '<div class="viz-donut-layout">' + svg + '<div class="viz-donut-list">' + legend + '</div></div>';
}

const SERVER_WIB_OFFSET_MS = 7 * 60 * 60 * 1000;

const INVALID_SKU_TOKENS = new Set([
  'NULL',
  'UNDEFINED',
  'NAN',
  'N/A',
  'NA',
  'NONE',
  'KOSONG',
  'TIDAK ADA',
  'INVALID',
  '-',
  '--',
]);

const MONTH_MAP: Record<string, number> = {
  JAN: 1, JANUARI: 1, JANUARY: 1,
  FEB: 2, PEB: 2, FEBRUARI: 2, FEBRUARY: 2,
  MAR: 3, MARET: 3, MARCH: 3,
  APR: 4, APRIL: 4,
  MEI: 5, MAY: 5,
  JUN: 6, JUNI: 6, JUNE: 6,
  JUL: 7, JULI: 7, JULY: 7,
  AGU: 8, AGS: 8, AUG: 8, AGUSTUS: 8, AUGUST: 8,
  SEP: 9, SEPT: 9, SEPTEMBER: 9,
  OKT: 10, OCT: 10, OKTOBER: 10, OCTOBER: 10,
  NOV: 11, NOP: 11, NOVEMBER: 11,
  DES: 12, DEC: 12, DESEMBER: 12, DECEMBER: 12,
};

export interface ServerExpInfo {
  status: string;
  isAlert: boolean;
  daysLeft: number;
  badgeCls: string;
  label: string;
}

export interface ServerActiveStockRow {
  key: string;
  lok: string;
  barcode: string;
  sku: string;
  nama: string;
  kategori: string;
  qty: number;
  statusKey: string;
  statusLabel: string;
  statusCls: string;
  lastAtMs: number;
  lastAtWib: string;
  lastBy: string;
  exp: string;
  expLabel: string;
  expBadgeCls: string;
}

export interface ServerAllStockSkuRow {
  groupKey: string;
  sku: string;
  barcodes: string[];
  barcodeDisplay: string;
  nama: string;
  kategori: string;
  totalQty: number;
  locationCount: number;
  statusKey: string;
  statusLabel: string;
  statusCls: string;
  isInvalidSku: boolean;
  lastAtWib: string;
  lastBy: string;
  locations: Array<{ lok: string; sku: string; nama: string; qty: number }>;
}

export interface CachedWarehouseStockIndex {
  revision: number;
  warehouseId: string;
  mode: string;
  cutoff: string;
  minThresh: number;
  expMonths: number;
  categories: string[];
  rows: ServerActiveStockRow[];
  skuRows: ServerAllStockSkuRow[];
  skuMap: Record<string, { sku: string; nama: string; qty: number }>;
  kpi: {
    skuAktif: number;
    totalPcs: number;
    lowCount: number;
    minusCount: number;
  };
}

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

export function normBarcode(v: unknown): string {
  const s = String(v ?? '').trim().toUpperCase().replace(/\s+/g, '');
  return s === '8997236031231NEW' ? '8997236031231' : s;
}

export function normLoc(v: unknown): string {
  return String(v ?? '').trim().toUpperCase().replace(/\s+/g, ' ');
}

export function normSku(v: unknown): string {
  return String(v ?? '').trim().toUpperCase();
}

export function stockKey(lok: string, sku: string, barcode: string): string {
  const l = normLoc(lok);
  const s = normSku(sku);
  const b = normBarcode(barcode);
  if (s === '5000054') return `${l}|${s}|${b}`;
  return `${l}|${s}`;
}

function fmtNumId(n: number): string {
  return Number(n || 0).toLocaleString('id-ID', { maximumFractionDigits: 2 });
}

function todayWibISO(nowMs = Date.now()): string {
  const d = new Date(nowMs + SERVER_WIB_OFFSET_MS);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function validYMD(y: number, m: number, d: number): string {
  if (y < 1990 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return '';
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return '';
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function parseDateIso(v: unknown): string {
  if (v === null || v === undefined || v === '') return '';
  if (typeof v === 'number' && Number.isFinite(v) && v > 1000 && v < 2958465) {
    const utc = new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 86400000);
    return validYMD(utc.getUTCFullYear(), utc.getUTCMonth() + 1, utc.getUTCDate());
  }
  const s = String(v).trim();
  if (!s) return '';
  if (/^\d{5}(\.\d+)?$/.test(s)) {
    const serial = Number(s);
    if (serial > 1000 && serial < 2958465) {
      const utc2 = new Date(Date.UTC(1899, 11, 30) + Math.round(serial) * 86400000);
      return validYMD(utc2.getUTCFullYear(), utc2.getUTCMonth() + 1, utc2.getUTCDate());
    }
  }
  const m1 = s.match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/);
  if (m1) return validYMD(+m1[1], +m1[2], +m1[3]);
  const m2 = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})/);
  if (m2) {
    let yr = +m2[3];
    if (yr < 100) yr += 2000;
    return validYMD(yr, +m2[2], +m2[1]);
  }
  const m3 = s.toUpperCase().replace(/[,]/g, ' ').match(/^(\d{1,2})[\s\-]+([A-Z]+)[\s\-]+(\d{2,4})$/);
  if (m3 && MONTH_MAP[m3[2]]) {
    let yr3 = +m3[3];
    if (yr3 < 100) yr3 += 2000;
    return validYMD(yr3, MONTH_MAP[m3[2]], +m3[1]);
  }
  return '';
}

function parseExpDate(v: unknown): string {
  const exact = parseDateIso(v);
  if (exact) return exact;
  if (v === null || v === undefined || v === '') return '';
  const s = String(v).trim().toUpperCase();
  const mYM = s.match(/^(\d{4})[-\/](\d{1,2})$/);
  if (mYM) {
    const yr1 = +mYM[1];
    const mo1 = +mYM[2];
    if (yr1 >= 1990 && yr1 <= 2100 && mo1 >= 1 && mo1 <= 12) {
      const last1 = new Date(Date.UTC(yr1, mo1, 0)).getUTCDate();
      return validYMD(yr1, mo1, last1);
    }
  }
  const mMY = s.match(/^(\d{1,2})[-\/](\d{2,4})$/);
  if (mMY) {
    const mo2 = +mMY[1];
    let yr2 = +mMY[2];
    if (yr2 < 100) yr2 += 2000;
    if (yr2 >= 1990 && yr2 <= 2100 && mo2 >= 1 && mo2 <= 12) {
      const last2 = new Date(Date.UTC(yr2, mo2, 0)).getUTCDate();
      return validYMD(yr2, mo2, last2);
    }
  }
  const mMon = s.replace(/[,]/g, ' ').match(/^([A-Z]+)[\s\-]+(\d{2,4})$/);
  if (mMon && MONTH_MAP[mMon[1]]) {
    const mo3 = MONTH_MAP[mMon[1]];
    let yr3 = +mMon[2];
    if (yr3 < 100) yr3 += 2000;
    if (yr3 >= 1990 && yr3 <= 2100) {
      const last3 = new Date(Date.UTC(yr3, mo3, 0)).getUTCDate();
      return validYMD(yr3, mo3, last3);
    }
  }
  return '';
}

function addMonthsISO(baseIso: string, months: number): string {
  const p = baseIso.split('-').map(Number);
  const target = new Date(Date.UTC(p[0], p[1] - 1 + Number(months || 0), 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  const day = Math.min(p[2], lastDay);
  return `${target.getUTCFullYear()}-${String(target.getUTCMonth() + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function daysBetweenISO(fromIso: string, toIso: string): number {
  const a = fromIso.split('-').map(Number);
  const b = toIso.split('-').map(Number);
  const t1 = Date.UTC(a[0], a[1] - 1, a[2]);
  const t2 = Date.UTC(b[0], b[1] - 1, b[2]);
  return Math.round((t2 - t1) / 86400000);
}

function formatSisaWaktu(daysLeft: number): string {
  if (daysLeft < 0) return `Lewat ${Math.abs(daysLeft)} hr`;
  if (daysLeft === 0) return 'Hari ini';
  if (daysLeft < 30) return `${daysLeft} hr`;
  const bln = Math.floor(daysLeft / 30);
  const sisaHr = daysLeft % 30;
  return sisaHr > 0 ? `${bln} bln ${sisaHr} hr` : `${bln} bln`;
}

function classifyExpiry(expIso: string, expMonths: number, todayIso: string): ServerExpInfo {
  const months = Number(expMonths || 7);
  if (!expIso) {
    return { status: 'none', isAlert: false, daysLeft: 99999, badgeCls: 'badge-neutral', label: 'Tanpa Expire' };
  }
  const daysLeft = daysBetweenISO(todayIso, expIso);
  const warnCutoff = addMonthsISO(todayIso, months);
  const critCutoff = addMonthsISO(todayIso, Math.min(3, months));
  if (expIso <= todayIso) {
    return {
      status: 'expired',
      isAlert: true,
      daysLeft,
      badgeCls: 'badge-err',
      label: daysLeft === 0 ? 'EXPIRE HARI INI' : `EXPIRED (${Math.abs(daysLeft)} hr lalu)`,
    };
  }
  if (expIso < critCutoff) {
    return {
      status: 'crit',
      isAlert: true,
      daysLeft,
      badgeCls: 'badge-err',
      label: `Kritis (< 3 Bln) · ${formatSisaWaktu(daysLeft)}`,
    };
  }
  if (expIso < warnCutoff) {
    return {
      status: 'warn',
      isAlert: true,
      daysLeft,
      badgeCls: 'badge-warn',
      label: `< ${months} Bln · ${formatSisaWaktu(daysLeft)}`,
    };
  }
  return {
    status: 'ok',
    isAlert: false,
    daysLeft,
    badgeCls: 'badge-ok',
    label: `Aman · ${formatSisaWaktu(daysLeft)}`,
  };
}

function inferProductCategory(nama: unknown, explicitKategori?: unknown): string {
  const exp = String(explicitKategori ?? '').trim().replace(/\s+/g, ' ');
  if (exp) return exp;
  const s = String(nama ?? '').toUpperCase();
  if (!s) return 'Lainnya';
  if (/SHOWER\s*SCRUB|BODY\s*WASH|SABUN/.test(s)) return 'Shower Scrub';
  if (/BODY\s*SCRUB|\bLULUR\b|\bSCRUB\b/.test(s)) return 'Body Scrub';
  if (/BODY\s*LOTION|\bLOTION\b/.test(s)) return 'Body Lotion';
  if (/BODY\s*CREAM/.test(s)) return 'Body Cream';
  if (/PARFUM|PERFUME|EAU\s*DE|FRAGRANCE|BODY\s*MIST/.test(s)) return 'Parfum';
  if (/TONER|ESSENCE|FACE\s*MIST|\bMIST\b/.test(s)) return 'Toner & Essence';
  if (/FACIAL\s*WASH|CLEANSER|MICELLAR/.test(s)) return 'Facial Wash';
  if (/SUNSCREEN|SUNBLOCK|SUN\s*GEL|\bSPF\b/.test(s)) return 'Sunscreen';
  if (/LIP\s*(?:SERUM|BALM|TINT|CREAM|OIL|MASK)/.test(s)) return 'Lip Care';
  if (/SHAMPOO|CONDITIONER|HAIR\s*(?:TONIC|SERUM|OIL|MASK)/.test(s)) return 'Hair Care';
  if (/MASKER|\bMASK\b/.test(s)) return 'Masker';
  if (/\bSERUM\b|BOOSTER/.test(s)) return 'Serum';
  if (/DAY\s*CREAM|NIGHT\s*CREAM|MOISTURIZER|GEL\s*CREAM|\bCREAM\b/.test(s)) return 'Face Cream';
  return 'Lainnya';
}

function buildMasterLookups(master: unknown[]): {
  bySku: Record<string, Record<string, unknown>>;
  byBc: Record<string, Record<string, unknown>>;
} {
  const bySku: Record<string, Record<string, unknown>> = Object.create(null);
  const byBc: Record<string, Record<string, unknown>> = Object.create(null);
  for (const raw of master) {
    if (!isPlainObj(raw) || raw.deleted_at) continue;
    const bc = normBarcode(raw.barcode);
    const sku = normSku(raw.sku);
    if (bc && !byBc[bc]) byBc[bc] = raw;
    if (sku && !bySku[sku]) bySku[sku] = raw;
  }
  return { bySku, byBc };
}

function parseWibDateTimeToMs(str: unknown): number {
  const s = String(str ?? '').trim();
  if (!s) return 0;
  const mWib = /^(\d{2})\/(\d{2})\/(\d{4})(?:[\sT]+(\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(s);
  if (mWib) {
    const d = Number(mWib[1]);
    const mo = Number(mWib[2]) - 1;
    const y = Number(mWib[3]);
    const h = Number(mWib[4] || 0);
    const mi = Number(mWib[5] || 0);
    const sec = Number(mWib[6] || 0);
    return Date.UTC(y, mo, d, h, mi, sec) - SERVER_WIB_OFFSET_MS;
  }
  const mIso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (mIso) {
    return Date.UTC(Number(mIso[1]), Number(mIso[2]) - 1, Number(mIso[3]), 0, 0, 0) - SERVER_WIB_OFFSET_MS;
  }
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : 0;
}

function getRecordUpdatedTimestamp(rec: Record<string, unknown>): string {
  const u = typeof rec.updated_at === 'string' ? rec.updated_at.trim() : '';
  if (u) return u;
  const tx = typeof rec.tx_at === 'string' ? rec.tx_at.trim() : '';
  if (tx) return tx;
  const c = typeof rec.created_at === 'string' ? rec.created_at.trim() : '';
  return c || '-';
}

function getRecordUpdater(rec: Record<string, unknown>): string {
  const ub = typeof rec.updated_by === 'string' ? rec.updated_by.trim() : '';
  if (ub) return ub;
  const cb = typeof rec.created_by === 'string' ? rec.created_by.trim() : '';
  return cb || '-';
}

function filterActiveRecords(arr: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(arr)) return [];
  return arr.filter((item): item is Record<string, unknown> => isPlainObj(item) && !item.deleted_at);
}

function getStokStatusMeta(qty: number, minThresh: number) {
  const q = Number(qty || 0);
  if (q < 0) return { key: 'minus', label: 'Minus', badgeCls: 'badge-err' };
  if (q === 0) return { key: 'kosong', label: 'Kosong', badgeCls: 'badge-neutral' };
  if (q <= Number(minThresh || 0)) return { key: 'menipis', label: 'Menipis', badgeCls: 'badge-warn' };
  return { key: 'ada', label: 'Aman', badgeCls: 'badge-ok' };
}

function isValidSkuCode(rawSku: unknown): boolean {
  const s = normSku(rawSku);
  if (!s) return false;
  if (/^[-_.\/\\]+$/.test(s)) return false;
  if (INVALID_SKU_TOKENS.has(s.toUpperCase())) return false;
  return true;
}

const stockIndexCache = new Map<string, CachedWarehouseStockIndex>();

export function invalidateServerStockIndexCache(): void {
  stockIndexCache.clear();
}

export function getOrComputeWarehouseStockIndex(
  revision: number,
  warehouseId: string,
  rawWh: Record<string, unknown> | undefined
): CachedWarehouseStockIndex {
  const todayIso = todayWibISO();
  const cacheKey = `${revision}:${warehouseId}:${todayIso}`;
  const hit = revision >= 0 && stockIndexCache.get(cacheKey);
  if (hit) return hit;

  const wh = isPlainObj(rawWh) ? rawWh : {};
  const mode = wh.mode === 'all' ? 'all' : 'mut';
  const cutoff = typeof wh.cutoff === 'string' ? wh.cutoff : '';
  const minThresh = Number.isFinite(Number(wh.min)) && wh.min !== null && wh.min !== undefined ? Number(wh.min) : 10;
  const expMonths = Number.isFinite(Number(wh.expMonths)) && Number(wh.expMonths) > 0 ? Number(wh.expMonths) : 7;

  const map: Record<
    string,
    {
      key: string;
      lok: string;
      barcode: string;
      sku: string;
      nama: string;
      qty: number;
      lastAtMs: number;
      lastAtWib: string;
      lastBy: string;
    }
  > = Object.create(null);

  const removedKeys = new Set<string>();
  const addQty = (
    lok: unknown,
    barcode: unknown,
    sku: unknown,
    nama: unknown,
    delta: unknown,
    sourceRec?: Record<string, unknown>
  ) => {
    const l = normLoc(lok);
    const s = normSku(sku);
    const b = normBarcode(barcode);
    if (!l || !s) return;
    const k = stockKey(l, s, b);
    if (!map[k]) {
      map[k] = {
        key: k,
        lok: l,
        barcode: b,
        sku: s,
        nama: String(nama ?? '').trim(),
        qty: 0,
        lastAtMs: 0,
        lastAtWib: '',
        lastBy: '',
      };
    } else {
      if (!map[k].barcode && b) map[k].barcode = b;
      if (!map[k].nama && nama) map[k].nama = String(nama).trim();
    }
    if (sourceRec?.stockRemoval === true) removedKeys.add(k);
    map[k].qty += Number(delta || 0);
    if (sourceRec) {
      const candMs = parseWibDateTimeToMs(
        sourceRec.updated_at || sourceRec.tx_at || sourceRec.created_at || sourceRec.tgl || ''
      );
      if (candMs >= (map[k].lastAtMs || 0)) {
        const updWib = getRecordUpdatedTimestamp(sourceRec);
        if (updWib && updWib !== '-') {
          map[k].lastAtMs = candMs;
          map[k].lastAtWib = updWib;
          const updBy = getRecordUpdater(sourceRec);
          if (updBy && updBy !== '-') map[k].lastBy = updBy;
        }
      }
    }
  };

  visitLedger(wh, addQty);
  for (const key of removedKeys) if (map[key]?.qty === 0) delete map[key];
  const activeMaster = filterActiveRecords(wh.master);
  const lookups = buildMasterLookups(activeMaster);

  const skuExpMap: Record<string, { exp: string; expInfo: ServerExpInfo }> = Object.create(null);
  for (const b of filterActiveRecords(wh.batches)) {
    if (b.status === 'HABIS' || !(Number(b.qty || 0) > 0)) continue;
    const expIso = parseExpDate(b.exp);
    const info = classifyExpiry(expIso, expMonths, todayIso);
    const s = normSku(b.sku);
    if (s && (!skuExpMap[s] || (expIso && (!skuExpMap[s].exp || expIso < skuExpMap[s].exp)))) {
      skuExpMap[s] = { exp: expIso, expInfo: info };
    }
  }

  const catSet = new Set<string>();
  const skuSet = new Set<string>();
  let totalPcs = 0;
  let lowCount = 0;
  let minusCount = 0;
  const skuMap: Record<string, { sku: string; nama: string; qty: number }> = Object.create(null);

  const rows: ServerActiveStockRow[] = Object.values(map)
    .map((r) => {
      const bc = normBarcode(r.barcode);
      const ns = normSku(r.sku);
      const m = (bc && lookups.byBc[bc]) || (ns && lookups.bySku[ns]) || null;
      const kategori = inferProductCategory(r.nama || (m && m.nama), m && m.kategori);
      if (kategori) catSet.add(kategori);

      if (r.qty > 0) {
        skuSet.add(r.sku);
        totalPcs += r.qty;
        if (r.qty <= minThresh) lowCount += 1;
      } else if (r.qty < 0) {
        minusCount += 1;
      }

      if (!skuMap[r.sku]) {
        skuMap[r.sku] = { sku: r.sku, nama: r.nama, qty: 0 };
      }
      skuMap[r.sku].qty += r.qty;
      if (!skuMap[r.sku].nama && r.nama) skuMap[r.sku].nama = r.nama;

      const statusMeta = getStokStatusMeta(r.qty, minThresh);
      const eb = skuExpMap[ns];

      return {
        key: r.key,
        lok: r.lok,
        barcode: r.barcode,
        sku: r.sku,
        nama: r.nama || '-',
        kategori: kategori || 'Lainnya',
        qty: r.qty,
        statusKey: statusMeta.key,
        statusLabel: statusMeta.label,
        statusCls: statusMeta.badgeCls,
        lastAtMs: r.lastAtMs,
        lastAtWib: r.lastAtWib || '-',
        lastBy: r.lastBy || '',
        exp: eb ? eb.exp : '',
        expLabel: eb ? eb.expInfo.label : '',
        expBadgeCls: eb ? eb.expInfo.badgeCls : '',
      };
    })
    .sort((a, b) => {
      const c = a.lok.localeCompare(b.lok);
      return c !== 0 ? c : (a.nama || a.sku).localeCompare(b.nama || b.sku);
    });

  // Build All Stock Per SKU grouping
  const groupMap: Record<
    string,
    {
      groupKey: string;
      sku: string;
      barcodeSet: Set<string>;
      nama: string;
      kategori: string;
      totalQty: number;
      isInvalidSku: boolean;
      lastAtMs: number;
      lastAtWib: string;
      lastBy: string;
      locMap: Record<string, { lok: string; sku: string; nama: string; qty: number }>;
    }
  > = Object.create(null);

  rows.forEach((r, idx) => {
    const ns = normSku(r.sku);
    const nb = normBarcode(r.barcode);
    const lok = normLoc(r.lok);
    const qty = Number(r.qty || 0);
    const valid = isValidSkuCode(ns);
    const gKey = valid ? `SKU:${ns}` : `INVALID:${r.key || idx}`;
    const masterHit = (valid && lookups.bySku[ns]) || (nb && lookups.byBc[nb]) || null;
    const resolvedNama = String(r.nama && r.nama !== '-' ? r.nama : (masterHit && masterHit.nama) || '').trim();
    const resolvedKat = r.kategori || inferProductCategory(resolvedNama, masterHit && masterHit.kategori);

    if (!groupMap[gKey]) {
      groupMap[gKey] = {
        groupKey: gKey,
        sku: valid ? ns : ns || '(SKU Kosong)',
        barcodeSet: new Set<string>(),
        nama: resolvedNama,
        kategori: resolvedKat,
        totalQty: 0,
        isInvalidSku: !valid,
        lastAtMs: 0,
        lastAtWib: '',
        lastBy: '',
        locMap: Object.create(null),
      };
    }

    const grp = groupMap[gKey];
    if (nb) grp.barcodeSet.add(nb);
    if (masterHit && normBarcode(masterHit.barcode) && !grp.barcodeSet.size) {
      grp.barcodeSet.add(normBarcode(masterHit.barcode));
    }
    if (!grp.nama && resolvedNama) grp.nama = resolvedNama;
    if ((!grp.kategori || grp.kategori === 'Lainnya') && resolvedKat && resolvedKat !== 'Lainnya') {
      grp.kategori = resolvedKat;
    }
    if (r.lastAtWib && r.lastAtWib !== '-' && r.lastAtMs >= grp.lastAtMs) {
      grp.lastAtMs = r.lastAtMs;
      grp.lastAtWib = r.lastAtWib;
      if (r.lastBy) grp.lastBy = r.lastBy;
    }

    grp.totalQty += qty;
    if (lok) {
      if (!grp.locMap[lok]) {
        grp.locMap[lok] = { lok, sku: grp.sku, nama: grp.nama || resolvedNama || '-', qty: 0 };
      }
      grp.locMap[lok].qty += qty;
      if ((!grp.locMap[lok].nama || grp.locMap[lok].nama === '-') && resolvedNama) {
        grp.locMap[lok].nama = resolvedNama;
      }
    }
  });

  const skuRows: ServerAllStockSkuRow[] = Object.values(groupMap).map((grp) => {
    const barcodes = Array.from(grp.barcodeSet).sort();
    const barcodeDisplay =
      barcodes.length === 0
        ? '-'
        : barcodes.length === 1
          ? barcodes[0]
          : `${barcodes[0]} (+${barcodes.length - 1})`;

    const allLocEntries = Object.values(grp.locMap).map((entry) => ({
      lok: entry.lok,
      sku: entry.sku,
      nama: entry.nama || grp.nama || '-',
      qty: entry.qty,
    }));
    const nonZeroLocs = allLocEntries.filter((locRow) => locRow.qty !== 0);
    const visibleLocs = (nonZeroLocs.length > 0 ? nonZeroLocs : allLocEntries).sort((a, b) => {
      if (b.qty !== a.qty) return b.qty - a.qty;
      return a.lok.localeCompare(b.lok);
    });
    const positiveLocCount = allLocEntries.filter((locRow) => locRow.qty > 0).length;
    const locationCount = positiveLocCount > 0 ? positiveLocCount : grp.totalQty < 0 ? nonZeroLocs.length : 0;
    const statusMeta = getStokStatusMeta(grp.totalQty, minThresh);

    return {
      groupKey: grp.groupKey,
      sku: grp.sku,
      barcodes,
      barcodeDisplay,
      nama: grp.nama || '-',
      kategori: grp.kategori || 'Lainnya',
      totalQty: grp.totalQty,
      locationCount,
      statusKey: statusMeta.key,
      statusLabel: statusMeta.label,
      statusCls: statusMeta.badgeCls,
      isInvalidSku: grp.isInvalidSku,
      lastAtWib: grp.lastAtWib || '-',
      lastBy: grp.lastBy || '',
      locations: visibleLocs,
    };
  });

  const result: CachedWarehouseStockIndex = {
    revision,
    warehouseId,
    mode,
    cutoff,
    minThresh,
    expMonths,
    categories: Array.from(catSet).sort((a, b) => a.localeCompare(b)),
    rows,
    skuRows,
    skuMap,
    kpi: {
      skuAktif: skuSet.size,
      totalPcs,
      lowCount,
      minusCount,
    },
  };

  if (revision < 0) return result;
  if (stockIndexCache.size >= 24) {
    const oldest = stockIndexCache.keys().next().value;
    if (oldest !== undefined) stockIndexCache.delete(oldest);
  }
  stockIndexCache.set(cacheKey, result);
  return result;
}

export function queryStockActivePage(
  index: CachedWarehouseStockIndex,
  params: {
    status: string;
    category: string;
    q: string;
    page: number;
    limit: number;
    fields?: string[];
  }
) {
  const rawQuery = params.q.trim().toUpperCase();
  const minThresh = index.minThresh;
  const matched = index.rows.filter((r) => {
    if (params.status === 'ada' && !(r.qty > 0)) return false;
    if (params.status === 'menipis' && !(r.qty > 0 && r.qty <= minThresh)) return false;
    if (params.status === 'kosong' && r.qty !== 0) return false;
    if (params.status === 'minus' && !(r.qty < 0)) return false;
    if (params.category && (r.kategori || 'Lainnya') !== params.category) return false;
    if (!rawQuery) return true;

    const expText = r.exp ? `${r.exp} ${r.expLabel}` : 'TANPA EXPIRE -';
    const fields = [
      r.lok,
      r.barcode,
      r.sku,
      r.nama,
      r.kategori,
      expText,
      String(r.qty),
      fmtNumId(r.qty),
      r.statusLabel,
      r.lastAtWib,
      r.lastBy,
    ];
    return fields.some((f) => String(f || '').toUpperCase().includes(rawQuery));
  });

  const totalItems = matched.length;
  const totalQty = matched.reduce((s, r) => s + r.qty, 0);
  const safeLimit = Math.max(10, Math.min(200, params.limit));
  const totalPages = Math.max(1, Math.ceil(totalItems / safeLimit));
  const currentPage = Math.min(Math.max(1, params.page), totalPages);
  const startIdx = (currentPage - 1) * safeLimit;
  const sliced = matched.slice(startIdx, startIdx + safeLimit);

  const items =
    params.fields && params.fields.length > 0
      ? sliced.map((row) => pickAllowedFields(row as unknown as Record<string, unknown>, params.fields!))
      : sliced;

  return {
    totalItems,
    totalPages,
    page: currentPage,
    limit: safeLimit,
    totalQty,
    items,
  };
}

export function queryAllStockSkuPage(
  index: CachedWarehouseStockIndex,
  params: {
    status: string;
    sort: string;
    q: string;
    page: number;
    limit: number;
    includeLocations: boolean;
    groupKey?: string;
    fields?: string[];
  }
) {
  const rawQuery = params.q.trim().toUpperCase();
  const minThresh = index.minThresh;
  const filtered = index.skuRows.filter((row) => {
    if (params.groupKey && row.groupKey !== params.groupKey) return false;
    if (params.status === 'ada' && !(row.totalQty > 0)) return false;
    if (params.status === 'menipis' && !(row.totalQty > 0 && row.totalQty <= minThresh)) return false;
    if (params.status === 'kosong' && row.totalQty !== 0) return false;
    if (params.status === 'minus' && !(row.totalQty < 0)) return false;
    if (!rawQuery) return true;
    const fields = [row.sku, row.nama, row.lastAtWib, row.lastBy].concat(row.barcodes || []);
    return fields.some((f) => String(f || '').toUpperCase().includes(rawQuery));
  });

  const sorted = filtered.slice().sort((a, b) => {
    if (params.sort === 'qty_asc') {
      if (a.totalQty !== b.totalQty) return a.totalQty - b.totalQty;
      return a.sku.localeCompare(b.sku);
    }
    if (params.sort === 'nama_asc') {
      const nc = a.nama.localeCompare(b.nama);
      return nc !== 0 ? nc : a.sku.localeCompare(b.sku);
    }
    if (params.sort === 'sku_asc') {
      return a.sku.localeCompare(b.sku);
    }
    if (b.totalQty !== a.totalQty) return b.totalQty - a.totalQty;
    return a.sku.localeCompare(b.sku);
  });

  const totalItems = sorted.length;
  const totalQty = sorted.reduce((s, r) => s + r.totalQty, 0);
  const safeLimit = Math.max(10, Math.min(200, params.limit));
  const totalPages = Math.max(1, Math.ceil(totalItems / safeLimit));
  const currentPage = Math.min(Math.max(1, params.page), totalPages);
  const startIdx = (currentPage - 1) * safeLimit;
  const sliced = sorted.slice(startIdx, startIdx + safeLimit).map((row) => {
    if (params.includeLocations) return row;
    const { locations: _omit, ...rest } = row;
    return rest;
  });

  const items =
    params.fields && params.fields.length > 0
      ? sliced.map((row) => pickAllowedFields(row as unknown as Record<string, unknown>, params.fields!))
      : sliced;

  return {
    totalItems,
    totalPages,
    page: currentPage,
    limit: safeLimit,
    totalQty,
    items,
  };
}

export function queryAllWarehousesMatrixPage(
  warehousesMeta: Array<{ id: string; nama: string; legacy?: boolean }>,
  warehouses: Record<string, Record<string, unknown>>,
  revision: number,
  params: {
    q: string;
    page: number;
    limit: number;
  }
) {
  const whSummaries = warehousesMeta.map((meta) => {
    const idx = getOrComputeWarehouseStockIndex(revision, meta.id, warehouses[meta.id]);
    return {
      meta,
      idx,
    };
  });

  const skuMatrix: Record<string, { sku: string; nama: string; perWh: Record<string, number>; total: number }> =
    Object.create(null);

  for (const wa of whSummaries) {
    for (const [sku, item] of Object.entries(wa.idx.skuMap)) {
      if (!skuMatrix[sku]) {
        skuMatrix[sku] = { sku, nama: item.nama, perWh: Object.create(null), total: 0 };
      }
      if (!skuMatrix[sku].nama && item.nama) skuMatrix[sku].nama = item.nama;
      skuMatrix[sku].perWh[wa.meta.id] = item.qty;
      skuMatrix[sku].total += item.qty;
    }
  }

  const qUpper = params.q.trim().toUpperCase();
  const matrixRows = Object.values(skuMatrix)
    .filter((r) => {
      if (!qUpper) return true;
      return `${r.sku} ${r.nama}`.toUpperCase().includes(qUpper);
    })
    .sort((a, b) => b.total - a.total);

  const totalItems = matrixRows.length;
  const grandTotalQty = matrixRows.reduce((s, r) => s + r.total, 0);
  const safeLimit = Math.max(10, Math.min(200, params.limit));
  const totalPages = Math.max(1, Math.ceil(totalItems / safeLimit));
  const currentPage = Math.min(Math.max(1, params.page), totalPages);
  const startIdx = (currentPage - 1) * safeLimit;
  const items = matrixRows.slice(startIdx, startIdx + safeLimit);

  return {
    totalItems,
    totalPages,
    page: currentPage,
    limit: safeLimit,
    grandTotalQty,
    warehouses: whSummaries.map((w) => ({
      id: w.meta.id,
      nama: w.meta.nama,
      legacy: Boolean(w.meta.legacy),
      stats: w.idx.kpi,
    })),
    items,
  };
}

function pickAllowedFields(row: Record<string, unknown>, allowed: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of allowed) {
    if (field in row) out[field] = row[field];
  }
  return out;
}

export function computeWarehouseAvailableBalances(
  rawWh: Record<string, unknown> | undefined
): {
  byLocSku: Map<string, number>;
  bySku: Map<string, number>;
  masterBySku: Map<string, { sku: string; barcode: string; nama: string }>;
  masterByBc: Map<string, { sku: string; barcode: string; nama: string }>;
  locations: string[];
} {
  const idx = getOrComputeWarehouseStockIndex(-1, '__check__', rawWh);
  const byLocSku = new Map<string, number>();
  const bySku = new Map<string, number>();
  const locSet = new Set<string>();

  for (const r of idx.rows) {
    const k = stockKey(r.lok, r.sku, r.barcode);
    byLocSku.set(k, (byLocSku.get(k) || 0) + Number(r.qty || 0));
    const ns = normSku(r.sku);
    bySku.set(ns, (bySku.get(ns) || 0) + Number(r.qty || 0));
    if (r.lok) locSet.add(normLoc(r.lok));
  }

  const wh = isPlainObj(rawWh) ? rawWh : {};
  const masterBySku = new Map<string, { sku: string; barcode: string; nama: string }>();
  const masterByBc = new Map<string, { sku: string; barcode: string; nama: string }>();
  for (const m of filterActiveRecords(wh.master)) {
    const sku = normSku(m.sku);
    const barcode = normBarcode(m.barcode);
    const nama = String(m.nama || '').trim();
    if (sku && !masterBySku.has(sku)) masterBySku.set(sku, { sku, barcode, nama });
    if (barcode && !masterByBc.has(barcode)) masterByBc.set(barcode, { sku, barcode, nama });
  }
  if (Array.isArray(wh.lokasi)) {
    for (const l of wh.lokasi) {
      const nl = normLoc(l);
      if (nl) locSet.add(nl);
    }
  }

  return {
    byLocSku,
    bySku,
    masterBySku,
    masterByBc,
    locations: Array.from(locSet).sort(),
  };
}


function visitLedger(wh: Record<string,unknown>, addQty: (...args: unknown[])=>void) {
  const mode = wh.mode === 'all' ? 'all' : 'mut';
  const cutoff = typeof wh.cutoff === 'string' ? wh.cutoff : '';
  const activeAllstock = filterActiveRecords(wh.allstock);
  const activeOpening = filterActiveRecords(wh.opening);
  const activeMasuk = filterActiveRecords(wh.masuk);
  const activeKeluar = filterActiveRecords(wh.keluar);
  const activePindah = filterActiveRecords(wh.pindah);

  if (mode === 'all') {
    for (const r of activeAllstock) addQty(r.lok, r.barcode, r.sku, r.nama, r.qty, r);
    for (const r of activeMasuk) {
      if (r.n === 1 && r.tgl && (!cutoff || String(r.tgl) >= cutoff)) addQty(r.lok, r.barcode, r.sku, r.nama, r.qty, r);
    }
    for (const r of activeKeluar) {
      if (r.n === 1 && r.tgl && (!cutoff || String(r.tgl) >= cutoff)) {
        addQty(r.lok, r.barcode, r.sku, r.nama, -Math.abs(Number(r.qty || 0)), r);
      }
    }
    for (const r of activePindah) {
      if (r.n === 1 && r.tgl && (!cutoff || String(r.tgl) >= cutoff)) {
        const q = Math.abs(Number(r.qty || 0));
        addQty(r.dari, r.barcode, r.sku, r.nama, -q, r);
        addQty(r.ke, r.barcode, r.sku, r.nama, q, r);
      }
    }
  } else {
    for (const r of activeOpening) addQty(r.lok, r.barcode, r.sku, r.nama, r.qty, r);
    for (const r of activeMasuk) {
      if (r.tgl && (!cutoff || String(r.tgl) >= cutoff)) addQty(r.lok, r.barcode, r.sku, r.nama, r.qty, r);
    }
    for (const r of activeKeluar) {
      if (r.tgl && (!cutoff || String(r.tgl) >= cutoff)) {
        addQty(r.lok, r.barcode, r.sku, r.nama, -Math.abs(Number(r.qty || 0)), r);
      }
    }
    for (const r of activePindah) {
      if (r.tgl && (!cutoff || String(r.tgl) >= cutoff)) {
        const q = Math.abs(Number(r.qty || 0));
        addQty(r.dari, r.barcode, r.sku, r.nama, -q, r);
        addQty(r.ke, r.barcode, r.sku, r.nama, q, r);
      }
    }
  }

}

// Called inside the revision transaction. Never use a cached projection here.
export function ledgerError(before: Record<string,unknown>, after: Record<string,unknown>) {
  const totals = (wh: Record<string,unknown>) => {
    const sums = new Map<string,number>();
    visitLedger(wh,(lok,bc,sku,_name,qty)=>{
      if (!normLoc(lok) || !normSku(sku)) return;
      const k = stockKey(String(lok),String(sku),String(bc ?? ''));
      sums.set(k,(sums.get(k) ?? 0)+Number(qty || 0));
    });
    return sums;
  };
  let old: Map<string,number> | undefined;
  for (const [key,qty] of totals(after)) {
    if (qty >= 0) continue;
    old ??= totals(before);
    if (!Number.isFinite(qty) || qty < (old.get(key) ?? 0))
      return 'Stok tidak cukup di '+key+' (kurang '+(-qty)+' PCS).';
  }
  return null;
}

// Validate against the revision being committed, including other movements in the patch.
export function removalError(before: Record<string,unknown>, after: Record<string,unknown>, changes: Record<string,unknown>[]) {
  const existing = new Set(['masuk','keluar'].flatMap(name => filterActiveRecords(before[name]).map(r => r.id)));
  const fresh = changes.filter(row => !existing.has(row.id));
  if (!fresh.length) return null;
  const key = (row: Record<string,unknown>) => stockKey(String(row.lok), String(row.sku), String(row.barcode || ''));
  const keys = new Set(fresh.map(key));
  const balances = (wh: Record<string,unknown>) => {
    const result = new Map<string,number>();
    visitLedger(wh,(lok,bc,sku,_name,delta) => {
      const k = stockKey(String(lok),String(sku),String(bc ?? ''));
      if (keys.has(k)) result.set(k,(result.get(k) || 0) + Number(delta));
    });
    return result;
  };
  const old = balances(before);
  const next = balances(after);
  for (const row of fresh) {
    const balance = old.get(key(row));
    if (!balance || balance !== row.removalBalance || row.qty !== Math.abs(balance) ||
        row.n !== 1 || next.get(key(row)) !== 0 || !String(row.ket || '').startsWith('Hapus Stok Aktif · ')) {
      return 'Koreksi stok ditolak. Periksa saldo terbaru di ' + row.lok + ' untuk SKU ' + row.sku + '.';
    }
  }
  return null;
}

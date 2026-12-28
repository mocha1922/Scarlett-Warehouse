import { isRecordDeleted } from './auditTimestamp.ts';
import { classifyExpiry, esc, normBarcode, normLoc, normSku, parseExpDate } from '../utils/format.ts';

export type SmartMatchTier = 1 | 2 | 3 | 4 | 5 | 6;

export interface SmartProductLocationBatch {
  exp: string;
  qty: number;
  status: string;
  label: string;
  badgeCls: string;
  isAlert: boolean;
}

export interface SmartProductLocation {
  lok: string;
  qty: number;
  barcode: string;
  fefoExp: string;
  fefoLabel: string;
  fefoBadgeCls: string;
  fefoIsAlert: boolean;
  batches: SmartProductLocationBatch[];
}

export interface SmartProductEntry {
  key: string;
  sku: string;
  barcode: string;
  barcodes: string[];
  nama: string;
  kategori: string;
  aliases: string[];
  totalStock: number;
  locationCount: number;
  locations: SmartProductLocation[];
  // Precomputed search fields
  normName: string;
  nameTokens: string[];
  collapsedTokens: string[];
  nameTrigrams: Set<string>;
  normAliases: Array<{ raw: string; norm: string; tokens: string[]; collapsed: string[]; trigrams: Set<string> }>;
  normSku: string;
  normBarcodes: string[];
}

export interface SmartSearchHit {
  entry: SmartProductEntry;
  matchTier: SmartMatchTier;
  matchLabel: string;
  relevancePct: number;
  score: number;
  matchedAlias: string | null;
}

export interface SmartSearchResponse {
  query: string;
  totalMatches: number;
  items: SmartSearchHit[];
  hasMore: boolean;
  nextOffset: number;
}

export interface SmartSearchOptions {
  limit?: number;
  offset?: number;
  onlyInStock?: boolean;
}

/**
 * Normalize product / query text: lowercase, strip diacritics, replace non-alphanumerics with single spaces.
 */
export function normalizeSearchText(raw: unknown): string {
  return String(raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

export function tokenizeSearchText(norm: string): string[] {
  if (!norm) return [];
  return norm.split(' ').filter(Boolean);
}

/**
 * Collapse consecutive repeated letters (e.g. "soffa" -> "sofa", "scaarlett" -> "scarlet")
 * to help catch double-typing typos accurately.
 */
export function collapseRepeats(word: string): string {
  return word.replace(/(.)\1+/g, '$1');
}

/**
 * Build character trigram set from normalized text (padded for boundary sensitivity).
 */
export function buildTrigrams(norm: string): Set<string> {
  const out = new Set<string>();
  if (!norm) return out;
  const padded = ` ${norm} `;
  if (padded.length < 3) {
    out.add(padded);
    return out;
  }
  for (let i = 0; i <= padded.length - 3; i++) {
    out.add(padded.slice(i, i + 3));
  }
  return out;
}

export function trigramDice(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  small.forEach((gram) => {
    if (large.has(gram)) shared++;
  });
  return (2 * shared) / (a.size + b.size);
}

/**
 * Bounded Damerau-Levenshtein distance (supports adjacent transpositions like "mnimalis" <-> "minimalis",
 * insertions like "soffa" <-> "sofa", deletions like "minmalis" <-> "minimalis", and substitutions).
 * Returns maxDist + 1 early if distance exceeds maxDist.
 */
export function damerauLevenshtein(a: string, b: string, maxDist: number): number {
  if (a === b) return 0;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > maxDist) return maxDist + 1;
  if (la === 0) return lb <= maxDist ? lb : maxDist + 1;
  if (lb === 0) return la <= maxDist ? la : maxDist + 1;

  const dp: number[][] = Array.from({ length: la + 1 }, () => new Array<number>(lb + 1).fill(0));
  for (let i = 0; i <= la; i++) dp[i][0] = i;
  for (let j = 0; j <= lb; j++) dp[0][j] = j;

  for (let i = 1; i <= la; i++) {
    let rowMin = maxDist + 1;
    for (let j = 1; j <= lb; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let val = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + cost
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        val = Math.min(val, dp[i - 2][j - 2] + cost);
      }
      dp[i][j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
  }
  return dp[la][lb];
}

function extractAliasesFromRow(row: any): string[] {
  if (!row || typeof row !== 'object') return [];
  const rawFields = [
    row.alias,
    row.aliases,
    row.altName,
    row.altNames,
    row.namaAlternatif,
    row.nama_alternatif,
    row.sinonim,
    row.keywords,
  ];
  const seen = new Set<string>();
  const result: string[] = [];
  const pushVal = (text: unknown) => {
    const clean = String(text ?? '').trim().replace(/\s+/g, ' ');
    if (!clean) return;
    const key = normalizeSearchText(clean);
    if (!key || seen.has(key)) return;
    seen.add(key);
    result.push(clean);
  };
  for (const field of rawFields) {
    if (Array.isArray(field)) {
      field.forEach(pushVal);
    } else if (typeof field === 'string' && field.trim()) {
      field.split(/[;,|/\n]+/).forEach(pushVal);
    }
  }
  return result;
}

/**
 * Build a pre-indexed product catalog aggregating ALL locations across the active warehouse.
 * Runs in-memory against already-synced warehouse state (zero extra API calls / zero Neon queries).
 */
export function buildSmartProductIndex(
  masterRaw: any[],
  stockMap: Record<string, any>,
  batchRowsRaw: any[],
  expMonths = 7
): SmartProductEntry[] {
  const activeMaster = Array.isArray(masterRaw)
    ? masterRaw.filter((m) => m && typeof m === 'object' && !isRecordDeleted(m))
    : [];

  // Detect SKUs that legitimately have multiple barcode variants (e.g. SKU 5000054)
  const skuBarcodeSet = new Map<string, Set<string>>();
  const addSkuBc = (skuRaw: unknown, bcRaw: unknown) => {
    const s = normSku(skuRaw);
    const b = normBarcode(bcRaw);
    if (!s) return;
    if (!skuBarcodeSet.has(s)) skuBarcodeSet.set(s, new Set());
    if (b) skuBarcodeSet.get(s)!.add(b);
  };
  activeMaster.forEach((m) => addSkuBc(m.sku, m.barcode));
  Object.values(stockMap || {}).forEach((r: any) => {
    if (r && Number(r.qty || 0) > 0) addSkuBc(r.sku, r.barcode);
  });

  const isMultiVariantSku = (sku: string) => (skuBarcodeSet.get(sku)?.size || 0) > 1;
  const entryKeyFor = (sku: string, barcode: string) =>
    isMultiVariantSku(sku) && barcode ? `${sku}::${barcode}` : sku;

  // Pre-index FEFO batches by (lok|sku|barcode) and (lok|sku)
  const batchesByLocSkuBc = new Map<string, SmartProductLocationBatch[]>();
  const batchesByLocSku = new Map<string, SmartProductLocationBatch[]>();
  if (Array.isArray(batchRowsRaw)) {
    for (const b of batchRowsRaw) {
      if (!b || !(Number(b.qty || 0) > 0)) continue;
      const lok = normLoc(b.lok);
      const sku = normSku(b.sku);
      const bc = normBarcode(b.barcode);
      const exp = parseExpDate(b.exp);
      if (!lok || !sku || !exp) continue;
      const ei = b.expInfo || classifyExpiry(exp, expMonths);
      const item: SmartProductLocationBatch = {
        exp,
        qty: Number(b.qty || 0),
        status: String(ei.status || 'ok'),
        label: String(ei.label || ''),
        badgeCls: String(ei.badgeCls || 'badge-ok'),
        isAlert: Boolean(ei.isAlert),
      };
      const kBc = `${lok}|${sku}|${bc}`;
      if (!batchesByLocSkuBc.has(kBc)) batchesByLocSkuBc.set(kBc, []);
      batchesByLocSkuBc.get(kBc)!.push(item);

      const kSku = `${lok}|${sku}`;
      if (!batchesByLocSku.has(kSku)) batchesByLocSku.set(kSku, []);
      batchesByLocSku.get(kSku)!.push(item);
    }
  }

  interface MutableBucket {
    key: string;
    sku: string;
    barcode: string;
    barcodes: Set<string>;
    nama: string;
    kategori: string;
    aliases: string[];
    aliasNormSet: Set<string>;
    locMap: Map<string, { lok: string; qty: number; barcode: string }>;
  }

  const buckets = new Map<string, MutableBucket>();

  function getOrCreateBucket(sku: string, barcode: string, nama: string, kategori: string, aliases: string[]): MutableBucket {
    const key = entryKeyFor(sku, barcode);
    let b = buckets.get(key);
    if (!b) {
      b = {
        key,
        sku,
        barcode,
        barcodes: new Set(barcode ? [barcode] : []),
        nama: String(nama || '').trim(),
        kategori: String(kategori || '').trim(),
        aliases: [],
        aliasNormSet: new Set(),
        locMap: new Map(),
      };
      buckets.set(key, b);
    } else {
      if (!b.barcode && barcode) b.barcode = barcode;
      if (barcode) b.barcodes.add(barcode);
      if ((!b.nama || b.nama === b.sku) && nama) b.nama = String(nama).trim();
      if (!b.kategori && kategori) b.kategori = String(kategori).trim();
    }
    for (const al of aliases) {
      const na = normalizeSearchText(al);
      if (na && na !== normalizeSearchText(b.nama) && !b.aliasNormSet.has(na)) {
        b.aliasNormSet.add(na);
        b.aliases.push(al);
      }
    }
    return b;
  }

  // 1. Seed from Master Barang (source of truth for SKU <-> Nama <-> Alias)
  for (const m of activeMaster) {
    const sku = normSku(m.sku);
    const bc = normBarcode(m.barcode);
    if (!sku) continue;
    getOrCreateBucket(sku, bc, String(m.nama || sku), String(m.kategori || ''), extractAliasesFromRow(m));
  }

  // 2. Aggregate all positive stock rows across ALL locations
  for (const row of Object.values(stockMap || {}) as any[]) {
    if (!row) continue;
    const qty = Number(row.qty || 0);
    if (!(qty > 0)) continue;
    const sku = normSku(row.sku);
    const lok = normLoc(row.lok);
    const bc = normBarcode(row.barcode);
    if (!sku || !lok) continue;
    const b = getOrCreateBucket(sku, bc, String(row.nama || sku), String(row.kategori || ''), []);
    const existingLoc = b.locMap.get(lok);
    if (existingLoc) {
      existingLoc.qty += qty;
      if (!existingLoc.barcode && bc) existingLoc.barcode = bc;
    } else {
      b.locMap.set(lok, { lok, qty, barcode: bc || b.barcode });
    }
  }

  // 3. Finalize entries with sorted locations & precomputed search structures
  const entries: SmartProductEntry[] = [];
  for (const b of buckets.values()) {
    const displayName = b.nama || b.sku;
    const locations: SmartProductLocation[] = [];
    let totalStock = 0;

    for (const locObj of b.locMap.values()) {
      if (!(locObj.qty > 0)) continue;
      totalStock += locObj.qty;
      const rawBatches =
        (locObj.barcode ? batchesByLocSkuBc.get(`${locObj.lok}|${b.sku}|${locObj.barcode}`) : undefined) ||
        batchesByLocSku.get(`${locObj.lok}|${b.sku}`) ||
        [];
      const mergedBatchesMap = new Map<string, SmartProductLocationBatch>();
      for (const bt of rawBatches) {
        const prev = mergedBatchesMap.get(bt.exp);
        if (prev) prev.qty += bt.qty;
        else mergedBatchesMap.set(bt.exp, { ...bt });
      }
      const batches = [...mergedBatchesMap.values()].sort((x, y) => x.exp.localeCompare(y.exp));
      const topBatch = batches[0] || null;
      locations.push({
        lok: locObj.lok,
        qty: locObj.qty,
        barcode: locObj.barcode || b.barcode,
        fefoExp: topBatch ? topBatch.exp : '',
        fefoLabel: topBatch ? topBatch.label : '',
        fefoBadgeCls: topBatch ? topBatch.badgeCls : '',
        fefoIsAlert: topBatch ? topBatch.isAlert : false,
        batches,
      });
    }

    // Sort locations: FEFO earliest expiry first, then highest qty, then rack code ascending
    locations.sort((a, c) => {
      if (a.fefoExp && c.fefoExp && a.fefoExp !== c.fefoExp) return a.fefoExp.localeCompare(c.fefoExp);
      if (a.fefoExp && !c.fefoExp) return -1;
      if (!a.fefoExp && c.fefoExp) return 1;
      if (c.qty !== a.qty) return c.qty - a.qty;
      return a.lok.localeCompare(c.lok);
    });

    const normName = normalizeSearchText(displayName);
    const nameTokens = tokenizeSearchText(normName);
    const collapsedTokens = nameTokens.map(collapseRepeats);
    const nameTrigrams = buildTrigrams(normName);

    const normAliases = b.aliases.map((raw) => {
      const na = normalizeSearchText(raw);
      const toks = tokenizeSearchText(na);
      return {
        raw,
        norm: na,
        tokens: toks,
        collapsed: toks.map(collapseRepeats),
        trigrams: buildTrigrams(na),
      };
    });

    entries.push({
      key: b.key,
      sku: b.sku,
      barcode: b.barcode,
      barcodes: [...b.barcodes],
      nama: displayName,
      kategori: b.kategori,
      aliases: b.aliases,
      totalStock,
      locationCount: locations.length,
      locations,
      normName,
      nameTokens,
      collapsedTokens,
      nameTrigrams,
      normAliases,
      normSku: normalizeSearchText(b.sku),
      normBarcodes: [...b.barcodes].map((code) => normalizeSearchText(code)).filter(Boolean),
    });
  }

  return entries;
}

interface TextMatchEval {
  tier: 1 | 2 | 3 | 4;
  score: number;
  relevancePct: number;
}

/**
 * Evaluate how well a normalized target string matches a normalized query.
 * Priority strictly follows:
 *  1. Exact match
 *  2. Contiguous substring / phrase match (prefix ranked higher than inner)
 *  3. All tokens match (exact or prefix) in any order
 *  4. Light typo / fuzzy match (bounded Damerau-Levenshtein + repeat-collapse + trigram)
 */
function evaluateTextMatch(
  qNorm: string,
  qTokens: string[],
  qCollapsed: string[],
  qTrigrams: Set<string>,
  targetNorm: string,
  targetTokens: string[],
  targetCollapsed: string[],
  targetTrigrams: Set<string>
): TextMatchEval | null {
  if (!qNorm || !targetNorm) return null;

  // Tier 1: Exact match
  if (targetNorm === qNorm) {
    return { tier: 1, score: 1000, relevancePct: 100 };
  }

  if (qTokens.some(token => /^\d+$/.test(token) && !targetTokens.some(t => t === token || (token.length >= 2 && t.startsWith(token))))) return null;

  // Tier 2: Contiguous phrase / substring match
  const subIdx = targetNorm.indexOf(qNorm);
  if (subIdx >= 0) {
    const startsWith = subIdx === 0;
    const wordBoundary = startsWith || targetNorm[subIdx - 1] === ' ';
    const coverage = Math.min(1, qNorm.length / Math.max(1, targetNorm.length));
    const score = (startsWith ? 920 : wordBoundary ? 875 : 835) + Math.round(coverage * 45);
    const pct = Math.min(98, Math.round((startsWith ? 93 : wordBoundary ? 89 : 85) + coverage * 5));
    return { tier: 2, score, relevancePct: pct };
  }

  // Tier 3: Multi-word out-of-order exact / prefix token match
  if (qTokens.length >= 1 && targetTokens.length >= 1) {
    let exactWordHits = 0;
    let prefixWordHits = 0;
    let orderHits = 0;
    let prevPos = -1;

    for (const qt of qTokens) {
      let bestPos = -1;
      let isExact = false;
      for (let ti = 0; ti < targetTokens.length; ti++) {
        const tt = targetTokens[ti];
        if (tt === qt) {
          bestPos = ti;
          isExact = true;
          break;
        }
        if (qt.length >= 2 && tt.startsWith(qt) && bestPos < 0) {
          bestPos = ti;
        }
      }
      if (bestPos >= 0) {
        if (isExact) exactWordHits++;
        else prefixWordHits++;
        if (bestPos > prevPos) {
          orderHits++;
          prevPos = bestPos;
        }
      }
    }

    const totalDirect = exactWordHits + prefixWordHits;
    if (totalDirect === qTokens.length) {
      const exactRatio = exactWordHits / qTokens.length;
      const orderBonus = qTokens.length > 1 ? Math.round((orderHits / qTokens.length) * 20) : 0;
      const score = 740 + Math.round(exactRatio * 60) + orderBonus;
      const pct = Math.min(92, 78 + Math.round(exactRatio * 10) + (orderBonus > 10 ? 2 : 0));
      return { tier: 3, score, relevancePct: pct };
    }
  }

  // Tier 4: Light typo / fuzzy token matching (strict accuracy guards to prevent false positives)
  let matchedWeight = 0;
  let totalExactOrPrefix = 0;
  let totalFuzzy = 0;
  let anyPureNumericFailed = false;

  for (let qi = 0; qi < qTokens.length; qi++) {
    const qt = qTokens[qi];
    const qc = qCollapsed[qi];
    const isNumeric = /^\d+$/.test(qt);

    let bestTokenScore = 0;
    let matchedFuzzyHere = false;

    for (let ti = 0; ti < targetTokens.length; ti++) {
      const tt = targetTokens[ti];
      const tc = targetCollapsed[ti];

      // Exact word match
      if (tt === qt) {
        bestTokenScore = 1.0;
        matchedFuzzyHere = false;
        break;
      }
      // Pure numbers MUST match exactly (e.g. "3" must never fuzzy-match "5")
      if (isNumeric) {
        if (tt.startsWith(qt) && qt.length >= 2) {
          bestTokenScore = Math.max(bestTokenScore, 0.85);
        }
        continue;
      }
      // Prefix match (for partial typing like "min" -> "minimalis")
      if (qt.length >= 2 && tt.startsWith(qt)) {
        bestTokenScore = Math.max(bestTokenScore, 0.9);
        matchedFuzzyHere = false;
        continue;
      }
      // Inner substring for longer tokens (>= 4 chars)
      if (qt.length >= 4 && tt.includes(qt)) {
        bestTokenScore = Math.max(bestTokenScore, 0.82);
        matchedFuzzyHere = false;
        continue;
      }
      // Collapsed repeated characters (e.g. "soffa" -> "sofa", "joolly" -> "joly" vs "jolly")
      if (qc.length >= 3 && tc === qc) {
        if (0.86 > bestTokenScore) {
          bestTokenScore = 0.86;
          matchedFuzzyHere = true;
        }
        continue;
      }
      // Bounded Damerau-Levenshtein typo tolerance scaled by token length
      if (qt.length >= 3 && tt.length >= 3) {
        const maxDist = qt.length <= 4 ? 1 : 2;
        const dist = damerauLevenshtein(qt, tt, maxDist);
        if (dist <= maxDist) {
          const maxLen = Math.max(qt.length, tt.length);
          const sim = 1 - dist / maxLen;
          // Require meaningful similarity so 3-char words don't over-match unrelated words
          if (sim >= (qt.length <= 4 ? 0.65 : 0.6)) {
            const candidate = 0.55 + sim * 0.3;
            if (candidate > bestTokenScore) {
              bestTokenScore = candidate;
              matchedFuzzyHere = true;
            }
          }
          continue;
        }
        // Also check collapsed-vs-collapsed edit distance <= 1 for double-letter + 1 typo ("soffa" / "lotioon")
        if (qc.length >= 4 && tc.length >= 4) {
          const cDist = damerauLevenshtein(qc, tc, 1);
          if (cDist <= 1) {
            const cSim = 1 - cDist / Math.max(qc.length, tc.length);
            const candidate = 0.52 + cSim * 0.28;
            if (candidate > bestTokenScore) {
              bestTokenScore = candidate;
              matchedFuzzyHere = true;
            }
          }
        }
      }
    }

    if (bestTokenScore > 0) {
      matchedWeight += bestTokenScore;
      if (matchedFuzzyHere) totalFuzzy++;
      else totalExactOrPrefix++;
    } else if (isNumeric) {
      anyPureNumericFailed = true;
    }
  }

  const matchedCount = totalExactOrPrefix + totalFuzzy;
  const minRequired = qTokens.length <= 2 ? qTokens.length : Math.ceil(qTokens.length * 0.75);

  if (matchedCount >= minRequired && !anyPureNumericFailed) {
    const avgQuality = matchedWeight / qTokens.length;
    const coverageRatio = matchedCount / qTokens.length;
    const triSim = trigramDice(qTrigrams, targetTrigrams);
    // Guard against weak single-token fuzzy noise
    if (qTokens.length === 1 && avgQuality < 0.72 && triSim < 0.38) {
      return null;
    }
    const score = Math.round(480 + avgQuality * 145 + coverageRatio * 55 + triSim * 40);
    const pct = Math.max(55, Math.min(82, Math.round(52 + avgQuality * 22 + triSim * 12)));
    return { tier: 4, score, relevancePct: pct };
  }

  // Whole-phrase trigram fallback for joined/split word typos (e.g. "bodylotion" vs "body lotion")
  if (qNorm.length >= 5) {
    const qNoSpace = qNorm.replace(/\s+/g, '');
    const tNoSpace = targetNorm.replace(/\s+/g, '');
    if (tNoSpace.includes(qNoSpace)) {
      return { tier: 4, score: 665, relevancePct: 78 };
    }
    const triSim = trigramDice(qTrigrams, targetTrigrams);
    if (triSim >= 0.48) {
      return {
        tier: 4,
        score: Math.round(470 + triSim * 200),
        relevancePct: Math.min(76, Math.round(48 + triSim * 35)),
      };
    }
  }

  return null;
}

function labelForTier(tier: SmartMatchTier): string {
  switch (tier) {
    case 1:
      return 'Cocok Persis';
    case 2:
      return 'Cocok Nama';
    case 3:
      return 'Cocok Multi-Kata';
    case 4:
      return 'Cocok Mirip';
    case 5:
      return 'Cocok Alias';
    case 6:
      return 'Cocok SKU / Barcode';
  }
}

/**
 * Search products by name (primary), fuzzy/typo tolerance, multi-word out-of-order,
 * alias fallback, and optional SKU/barcode convenience match.
 * Results are paginated via limit/offset for fast DOM rendering.
 */
export function searchSmartProducts(
  index: SmartProductEntry[],
  rawQuery: string,
  opts?: SmartSearchOptions
): SmartSearchResponse {
  const limit = Math.max(1, Math.min(50, Number(opts?.limit || 12)));
  const offset = Math.max(0, Number(opts?.offset || 0));
  const onlyInStock = Boolean(opts?.onlyInStock);

  const qNorm = normalizeSearchText(rawQuery);
  if (!qNorm) {
    return { query: '', totalMatches: 0, items: [], hasMore: false, nextOffset: 0 };
  }

  const qTokens = tokenizeSearchText(qNorm);
  const qCollapsed = qTokens.map(collapseRepeats);
  const qTrigrams = buildTrigrams(qNorm);
  const qCompact = qNorm.replace(/\s+/g, '');

  const hits: SmartSearchHit[] = [];

  for (const entry of index) {
    if (onlyInStock && entry.totalStock <= 0) continue;

    // 1..4: Evaluate Primary Product Name
    const nameEval = evaluateTextMatch(
      qNorm,
      qTokens,
      qCollapsed,
      qTrigrams,
      entry.normName,
      entry.nameTokens,
      entry.collapsedTokens,
      entry.nameTrigrams
    );

    // 5: Evaluate Alternative Names / Aliases (if present on Master)
    let bestAliasEval: { eval: TextMatchEval; raw: string } | null = null;
    for (const al of entry.normAliases) {
      const ev = evaluateTextMatch(
        qNorm,
        qTokens,
        qCollapsed,
        qTrigrams,
        al.norm,
        al.tokens,
        al.collapsed,
        al.trigrams
      );
      if (ev && (!bestAliasEval || ev.score > bestAliasEval.eval.score)) {
        bestAliasEval = { eval: ev, raw: al.raw };
      }
    }

    let chosenTier: SmartMatchTier | null = null;
    let chosenScore = 0;
    let chosenPct = 0;
    let matchedAlias: string | null = null;

    if (nameEval) {
      chosenTier = nameEval.tier;
      chosenScore = nameEval.score;
      chosenPct = nameEval.relevancePct;
    }

    // Alias contributes as Tier 5 when name didn't match (or only weakly fuzzy-matched while alias matched strongly)
    if (bestAliasEval) {
      const aliasWeightedScore = Math.round(bestAliasEval.eval.score * 0.72);
      if (!chosenTier || (chosenTier === 4 && bestAliasEval.eval.tier <= 2 && aliasWeightedScore > chosenScore)) {
        chosenTier = 5;
        chosenScore = aliasWeightedScore;
        chosenPct = Math.min(86, Math.round(bestAliasEval.eval.relevancePct * 0.88));
        matchedAlias = bestAliasEval.raw;
      }
    }

    // 6: Convenience secondary match on SKU / Barcode (never required, lower priority than name match)
    if (!chosenTier && qCompact.length >= 3) {
      const skuExact = entry.normSku === qCompact;
      const bcExact = entry.normBarcodes.some((bc) => bc === qCompact);
      const skuPart = entry.normSku.includes(qCompact);
      const bcPart = entry.normBarcodes.some((bc) => bc.includes(qCompact));
      if (skuExact || bcExact) {
        chosenTier = 6;
        chosenScore = 710;
        chosenPct = 95;
      } else if (skuPart || bcPart) {
        chosenTier = 6;
        chosenScore = 440;
        chosenPct = 68;
      }
    }

    if (chosenTier !== null) {
      // Gentle preference for items currently in stock without ever inverting match tiers
      const stockTieBreak = entry.totalStock > 0 ? 12 : 0;
      hits.push({
        entry,
        matchTier: chosenTier,
        matchLabel: labelForTier(chosenTier),
        relevancePct: chosenPct,
        score: chosenScore + stockTieBreak,
        matchedAlias,
      });
    }
  }

  // Sort strictly by Tier priority (1 > 2 > 3 > 4 > 5 > 6), then score desc, then in-stock, then name asc
  hits.sort((a, b) => {
    if (a.matchTier !== b.matchTier) return a.matchTier - b.matchTier;
    if (b.score !== a.score) return b.score - a.score;
    if ((b.entry.totalStock > 0 ? 1 : 0) !== (a.entry.totalStock > 0 ? 1 : 0)) {
      return (b.entry.totalStock > 0 ? 1 : 0) - (a.entry.totalStock > 0 ? 1 : 0);
    }
    if (b.entry.totalStock !== a.entry.totalStock) return b.entry.totalStock - a.entry.totalStock;
    return a.entry.nama.localeCompare(b.entry.nama);
  });

  const pageItems = hits.slice(offset, offset + limit);
  const nextOffset = offset + pageItems.length;

  return {
    query: rawQuery.trim(),
    totalMatches: hits.length,
    items: pageItems,
    hasMore: nextOffset < hits.length,
    nextOffset,
  };
}

/**
 * Safely escape display text and wrap matched query tokens with <mark class="ks-hl">.
 */
export function highlightMatchedTerms(displayText: string, rawQuery: string): string {
  const safe = esc(displayText);
  const tokens = tokenizeSearchText(normalizeSearchText(rawQuery)).filter((t) => t.length >= 2);
  if (!tokens.length) return safe;
  const unique = [...new Set(tokens)].sort((a, b) => b.length - a.length);
  const pattern = unique.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  if (!pattern) return safe;
  try {
    return safe.replace(new RegExp(`(${pattern})`, 'gi'), '<mark class="ks-hl">$1</mark>');
  } catch {
    return safe;
  }
}

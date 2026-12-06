import { ensureRelationalSchema, type UserRoleKey } from './_dbSchema.js';
import { getPool, hasPostgresConfig } from './_postgres.js';
import {
  formatServerWibDateTime,
  getKvConfig,
  kvGetJson,
  kvSetJson,
  makeStableId,
  parseServerWibTimestampToMs,
  readJsonFromPaths,
  SERVER_WIB_OFFSET_MS,
  writeJsonToPaths,
} from './_storageCore.js';

export interface ActivityActorContext {
  userId: string;
  email: string;
  fullName: string;
  stockkeeperName: string;
  role: UserRoleKey;
}

export interface ActivityRecordDTO {
  id: string;
  warehouseId: string;
  jenisTransaksi: string;
  module: string;
  action: string;
  sku: string;
  namaBarang: string;
  lokasi: string;
  qty: number | null;
  statusTransaksi: string;
  referenceNo: string;
  notes: string;
  actorUserId: string;
  actorName: string;
  actorEmail: string;
  actorRole: string;
  timestampWib: string;
  timestampMs: number;
  createdAtIso: string;
  source: string;
  overrideReason?: string;
  before?: unknown;
  after?: unknown;
}

const ACTIVITY_LOGS_KV_KEY = 'sgp:activity:logs_v1';
const MAX_STANDALONE_ACTIVITY_LOGS = 2000;
let memoryStandaloneActivities: ActivityRecordDTO[] | null = null;

export function resetActivityCachesForTests(): void {
  memoryStandaloneActivities = null;
}

function normalizeIsoDateFromWibOrMs(wib: string, ms: number): string {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})/.exec(String(wib || '').trim());
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  if (ms > 0) {
    const d = new Date(ms + SERVER_WIB_OFFSET_MS);
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
  }
  return '';
}

async function readStandaloneActivitiesKvOrFile(): Promise<ActivityRecordDTO[]> {
  if (getKvConfig()) {
    const res = await kvGetJson<ActivityRecordDTO[]>(ACTIVITY_LOGS_KV_KEY);
    if (res.hit && Array.isArray(res.value)) {
      memoryStandaloneActivities = res.value;
      return res.value;
    }
    return memoryStandaloneActivities || [];
  }
  if (memoryStandaloneActivities) return memoryStandaloneActivities;
  const disk = readJsonFromPaths<ActivityRecordDTO[]>('activity-logs.json', 'sgp-activity-logs.json');
  memoryStandaloneActivities = Array.isArray(disk) ? disk : [];
  return memoryStandaloneActivities;
}

async function writeStandaloneActivitiesKvOrFile(list: ActivityRecordDTO[]): Promise<void> {
  const trimmed = list.slice(0, MAX_STANDALONE_ACTIVITY_LOGS);
  if (getKvConfig()) {
    await kvSetJson(ACTIVITY_LOGS_KV_KEY, trimmed).catch(() => {});
    memoryStandaloneActivities = trimmed;
    return;
  }
  memoryStandaloneActivities = trimmed;
  writeJsonToPaths('activity-logs.json', 'sgp-activity-logs.json', trimmed);
}

export async function recordServerActivityEvent(params: {
  warehouseId?: string;
  jenisTransaksi: string;
  module: string;
  action: string;
  entityId?: string;
  entityLabel?: string;
  sku?: string;
  namaBarang?: string;
  lokasi?: string;
  qty?: number | null;
  statusTransaksi?: string;
  referenceNo?: string;
  notes?: string;
  actor: ActivityActorContext;
  overrideReason?: string;
  before?: unknown;
  after?: unknown;
  nowMs?: number;
}): Promise<ActivityRecordDTO> {
  const nowMs = params.nowMs || Date.now();
  const wib = formatServerWibDateTime(nowMs);
  const id = makeStableId('act');
  const wid = params.warehouseId || 'system';
  const displayActor = params.actor.stockkeeperName || params.actor.fullName || params.actor.email;

  const entry: ActivityRecordDTO = {
    id,
    warehouseId: wid,
    jenisTransaksi: params.jenisTransaksi,
    module: params.module,
    action: params.action,
    sku: params.sku || '',
    namaBarang: params.namaBarang || params.entityLabel || '',
    lokasi: params.lokasi || '',
    qty: typeof params.qty === 'number' && Number.isFinite(params.qty) ? params.qty : null,
    statusTransaksi: params.statusTransaksi || 'COMPLETED',
    referenceNo: params.referenceNo || params.entityId || '',
    notes: params.notes || '',
    actorUserId: params.actor.userId,
    actorName: displayActor,
    actorEmail: params.actor.email,
    actorRole: params.actor.role,
    timestampWib: wib,
    timestampMs: nowMs,
    createdAtIso: new Date(nowMs).toISOString(),
    source: 'server',
    overrideReason: params.overrideReason,
    before: params.before,
    after: params.after,
  };

  if (hasPostgresConfig()) {
    await ensureRelationalSchema().catch(() => {});
    const pool = getPool();
    if (pool) {
      await pool.query(
        `INSERT INTO audit_logs (
           id, warehouse_id, user_id, actor_email, actor_name, actor_role,
           module, action, entity_id, entity_label, summary,
           sku, item_name, location_code, qty_delta, status_label,
           before_json, after_json, override_reason, source, timestamp_wib, created_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb,$18::jsonb,$19,$20,$21,$22)
         ON CONFLICT (id) DO NOTHING`,
        [
          id,
          wid,
          params.actor.userId || null,
          params.actor.email,
          displayActor,
          params.actor.role,
          params.module,
          params.action,
          params.entityId || params.referenceNo || '',
          params.entityLabel || params.namaBarang || '',
          params.notes || '',
          params.sku || '',
          params.namaBarang || '',
          params.lokasi || '',
          entry.qty,
          entry.statusTransaksi,
          params.before !== undefined ? JSON.stringify(params.before) : null,
          params.after !== undefined ? JSON.stringify(params.after) : null,
          params.overrideReason || null,
          'server',
          wib,
          new Date(nowMs),
        ]
      ).catch(() => {});
    }
  } else {
    const existing = await readStandaloneActivitiesKvOrFile();
    await writeStandaloneActivitiesKvOrFile([entry, ...existing]);
  }

  return entry;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function buildWarehouseTransactionsAsActivities(
  warehouses: Record<string, Record<string, unknown>>,
  targetWarehouseId?: string
): ActivityRecordDTO[] {
  const out: ActivityRecordDTO[] = [];

  for (const [wid, rawWh] of Object.entries(warehouses || {})) {
    if (targetWarehouseId && targetWarehouseId !== 'all' && wid !== targetWarehouseId) continue;
    const wh = isPlainObject(rawWh) ? rawWh : {};

    const pushTx = (
      rec: Record<string, unknown>,
      jenis: string,
      moduleName: string,
      signedQty: number | null,
      lokasiOverride?: string
    ) => {
      const tsStr =
        String(rec.tx_at || rec.updated_at || rec.created_at || rec.tgl || '').trim() || '-';
      const tsMs =
        parseServerWibTimestampToMs(rec.tx_at || rec.updated_at || rec.created_at || '') ||
        (typeof rec.tgl === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(rec.tgl)
          ? parseServerWibTimestampToMs(`${rec.tgl.slice(8, 10)}/${rec.tgl.slice(5, 7)}/${rec.tgl.slice(0, 4)} 00:00:00`)
          : 0);
      const isDeleted = Boolean(rec.deleted_at);
      const actorName =
        String(rec.created_by_name || rec.by || rec.created_by || rec.updated_by || '').trim() || '-';
      const actorEmail =
        String(rec.created_by_email || rec.updated_by_email || '').trim().toLowerCase() ||
        (actorName.includes('@') ? actorName.toLowerCase() : '');
      const actorUserId = String(rec.created_by_user_id || rec.updated_by_user_id || '').trim();
      const actorRole = String(rec.created_by_role || '').trim() || 'stockkeeper';
      const status = isDeleted
        ? 'DELETED'
        : jenis === 'MASUK' && rec.ancanthoDone === true
          ? 'DONE'
          : 'COMPLETED';
      const isOpname = String(rec.ket || '').toUpperCase().includes('OPNAME');
      const isDcc = /^Adjustment DCC \d{4}-\d{2}-\d{2}$/.test(String(rec.ket || ''));
      const finalJenis = isDcc ? 'ADJUSTMENT DCC' : isOpname ? 'OPNAME' : jenis;

      out.push({
        id: `tx_${wid}_${moduleName}_${String(rec.id || rec.sku || Math.random())}`,
        warehouseId: wid,
        jenisTransaksi: finalJenis,
        module: moduleName,
        action: isDeleted ? 'SOFT_DELETE' : 'CREATE',
        sku: String(rec.sku || '').trim(),
        namaBarang: String(rec.nama || '').trim(),
        lokasi: lokasiOverride ?? String(rec.lok || '').trim(),
        qty: signedQty,
        statusTransaksi: status,
        referenceNo: String(rec.surat_jalan_no || rec.noDoc || rec.po_delivery_number || '').trim(),
        notes: String(rec.ket || '').trim(),
        actorUserId,
        actorName,
        actorEmail,
        actorRole,
        timestampWib: tsStr,
        timestampMs: tsMs,
        createdAtIso: tsMs > 0 ? new Date(tsMs).toISOString() : '',
        source: String(rec.surat_jalan_no ? 'surat_jalan' : 'warehouse'),
        overrideReason: typeof rec.override_reason === 'string' ? rec.override_reason : undefined,
        after: rec,
      });
    };

    const masuk = Array.isArray(wh.masuk) ? (wh.masuk as unknown[]).filter(isPlainObject) : [];
    for (const r of masuk) {
      pushTx(r, 'MASUK', 'Barang Masuk', Number(r.qty || 0));
    }

    const keluar = Array.isArray(wh.keluar) ? (wh.keluar as unknown[]).filter(isPlainObject) : [];
    for (const r of keluar) {
      pushTx(r, 'KELUAR', 'Barang Keluar', -Math.abs(Number(r.qty || 0)));
    }

    const pindah = Array.isArray(wh.pindah) ? (wh.pindah as unknown[]).filter(isPlainObject) : [];
    for (const r of pindah) {
      const lokText = `${String(r.dari || '-')} -> ${String(r.ke || '-')}`;
      pushTx(r, 'PINDAH_LOKASI', 'Transfer Lokasi', Number(r.qty || 0), lokText);
    }

    const defect = Array.isArray(wh.defect) ? (wh.defect as unknown[]).filter(isPlainObject) : [];
    for (const r of defect) {
      pushTx(r, 'DEFECT', 'Defect & Expire', Number(r.qty || 0));
    }

    const auditLogs = Array.isArray(wh.auditLogs) ? (wh.auditLogs as unknown[]).filter(isPlainObject) : [];
    for (const lg of auditLogs) {
      const id = String(lg.id || '').trim();
      if (!id) continue;
      const mod = String(lg.module || '').trim();
      const act = String(lg.action || '').trim();
      // Keep audit entries for UPDATE / SOFT_DELETE / RESTORE / SURAT_JALAN / ADJUST / MASTER edits
      if (act === 'CREATE' && (mod === 'Barang Masuk' || mod === 'Barang Keluar' || mod === 'Pindah Lokasi')) {
        continue;
      }
      const afterObj = isPlainObject(lg.after) ? lg.after : null;
      const beforeObj = isPlainObject(lg.before) ? lg.before : null;
      const refObj = afterObj || beforeObj || {};
      const wib = String(lg.timestamp_wib || '').trim() || '-';
      const ms =
        typeof lg.timestamp_ms === 'number' && Number.isFinite(lg.timestamp_ms)
          ? lg.timestamp_ms
          : parseServerWibTimestampToMs(wib);
      const actorName = String(lg.actor_name || lg.actor || '').trim() || '-';
      const actorEmail =
        String(lg.actor_email || '').trim().toLowerCase() ||
        (actorName.includes('@') ? actorName.toLowerCase() : '');

      out.push({
        id,
        warehouseId: wid,
        jenisTransaksi: mod.toUpperCase().replace(/\s+/g, '_') || act,
        module: mod || 'SYSTEM',
        action: act || 'EVENT',
        sku: String(refObj.sku || '').trim(),
        namaBarang: String(refObj.nama || lg.entityLabel || '').trim(),
        lokasi: String(refObj.lok || refObj.ke || '').trim(),
        qty: typeof refObj.qty === 'number' ? Number(refObj.qty) : null,
        statusTransaksi: act === 'SOFT_DELETE' ? 'DELETED' : 'LOGGED',
        referenceNo: String(refObj.surat_jalan_no || refObj.noDoc || lg.entityId || '').trim(),
        notes: String(lg.summary || '').trim(),
        actorUserId: String(lg.actor_user_id || '').trim(),
        actorName,
        actorEmail,
        actorRole: String(lg.role || '').trim() || 'operator',
        timestampWib: wib,
        timestampMs: ms,
        createdAtIso: ms > 0 ? new Date(ms).toISOString() : '',
        source: String(lg.source || 'audit'),
        overrideReason: typeof lg.override_reason === 'string' ? lg.override_reason : undefined,
        before: lg.before,
        after: lg.after,
      });
    }
  }

  return out;
}

export async function queryActivityRecords(params: {
  warehouses: Record<string, Record<string, unknown>>;
  viewerRole: UserRoleKey;
  viewerUserId: string;
  viewerEmail: string;
  viewerStockkeeperName: string;
  warehouseId?: string;
  stockkeeper?: string;
  email?: string;
  userId?: string;
  type?: string;
  sku?: string;
  nama?: string;
  lokasi?: string;
  status?: string;
  from?: string;
  to?: string;
  q?: string;
  page?: number;
  limit?: number;
}): Promise<{
  totalItems: number;
  totalPages: number;
  page: number;
  limit: number;
  stockkeepers: string[];
  types: string[];
  items: ActivityRecordDTO[];
}> {
  const standaloneList: ActivityRecordDTO[] = [];
  if (hasPostgresConfig()) {
    await ensureRelationalSchema().catch(() => {});
    const pool = getPool();
    if (pool) {
      const pgRes = await pool.query<Record<string, unknown>>(
        `SELECT id, warehouse_id, user_id, actor_email, actor_name, actor_role,
                module, action, entity_id, entity_label, summary, sku, item_name,
                location_code, qty_delta, status_label, before_json, after_json,
                override_reason, source, timestamp_wib, created_at
         FROM audit_logs
         ORDER BY created_at DESC
         LIMIT 1500`
      ).catch(() => ({ rows: [] as Record<string, unknown>[] }));

      for (const row of pgRes.rows) {
        const createdMs = row.created_at ? new Date(String(row.created_at)).getTime() : 0;
        const wib = String(row.timestamp_wib || '') || (createdMs ? formatServerWibDateTime(createdMs) : '-');
        standaloneList.push({
          id: String(row.id),
          warehouseId: String(row.warehouse_id || 'system'),
          jenisTransaksi: String(row.module || 'SYSTEM').toUpperCase().replace(/\s+/g, '_'),
          module: String(row.module || 'SYSTEM'),
          action: String(row.action || 'EVENT'),
          sku: String(row.sku || ''),
          namaBarang: String(row.item_name || row.entity_label || ''),
          lokasi: String(row.location_code || ''),
          qty: row.qty_delta !== null && row.qty_delta !== undefined ? Number(row.qty_delta) : null,
          statusTransaksi: String(row.status_label || 'COMPLETED'),
          referenceNo: String(row.entity_id || ''),
          notes: String(row.summary || ''),
          actorUserId: String(row.user_id || ''),
          actorName: String(row.actor_name || ''),
          actorEmail: String(row.actor_email || '').toLowerCase(),
          actorRole: String(row.actor_role || ''),
          timestampWib: wib,
          timestampMs: createdMs || parseServerWibTimestampToMs(wib),
          createdAtIso: createdMs ? new Date(createdMs).toISOString() : '',
          source: String(row.source || 'server'),
          overrideReason: row.override_reason ? String(row.override_reason) : undefined,
          before: row.before_json,
          after: row.after_json,
        });
      }
    }
  } else {
    const localActs = await readStandaloneActivitiesKvOrFile();
    standaloneList.push(...localActs);
  }

  const whActs = buildWarehouseTransactionsAsActivities(params.warehouses, params.warehouseId);

  const dedup = new Map<string, ActivityRecordDTO>();
  for (const item of [...standaloneList, ...whActs]) {
    if (!dedup.has(item.id)) {
      dedup.set(item.id, item);
    }
  }

  let all = Array.from(dedup.values()).sort((a, b) => (b.timestampMs || 0) - (a.timestampMs || 0));

  // Strict server-side isolation: Stockkeeper can ONLY see their own activity
  if (params.viewerRole === 'stockkeeper') {
    const vUid = params.viewerUserId.trim();
    const vEmail = params.viewerEmail.trim().toLowerCase();
    const vName = params.viewerStockkeeperName.trim().toLowerCase();
    all = all.filter((item) => {
      if (vUid && item.actorUserId && item.actorUserId === vUid) return true;
      if (vEmail && item.actorEmail && item.actorEmail.toLowerCase() === vEmail) return true;
      if (!item.actorUserId && !item.actorEmail && vName && item.actorName.toLowerCase() === vName) return true;
      return false;
    });
  }

  const stockkeeperSet = new Set<string>();
  const typeSet = new Set<string>();
  for (const item of all) {
    if (item.actorName && item.actorName !== '-') stockkeeperSet.add(item.actorName);
    if (item.jenisTransaksi) typeSet.add(item.jenisTransaksi);
  }

  const fSk = (params.stockkeeper || '').trim().toLowerCase();
  const fEmail = (params.email || '').trim().toLowerCase();
  const fUserId = (params.userId || '').trim();
  const fType = (params.type || '').trim().toUpperCase();
  const fSku = (params.sku || '').trim().toUpperCase();
  const fNama = (params.nama || '').trim().toLowerCase();
  const fLok = (params.lokasi || '').trim().toUpperCase();
  const fStatus = (params.status || '').trim().toUpperCase();
  const fQ = (params.q || '').trim().toLowerCase();

  const filtered = all.filter((item) => {
    if (params.warehouseId && params.warehouseId !== 'all' && item.warehouseId !== 'system' && item.warehouseId !== params.warehouseId) {
      return false;
    }
    if (fUserId && item.actorUserId !== fUserId) {
      // Allow fallback match if querying userId matches email linked
      if (!fEmail || item.actorEmail !== fEmail) return false;
    }
    if (fSk && fSk !== 'all' && !item.actorName.toLowerCase().includes(fSk)) return false;
    if (fEmail && !item.actorEmail.toLowerCase().includes(fEmail)) return false;
    if (fType && fType !== 'ALL' && item.jenisTransaksi !== fType) return false;
    if (fSku && !item.sku.toUpperCase().includes(fSku)) return false;
    if (fNama && !item.namaBarang.toLowerCase().includes(fNama)) return false;
    if (fLok && !item.lokasi.toUpperCase().includes(fLok)) return false;
    if (fStatus && fStatus !== 'ALL' && item.statusTransaksi.toUpperCase() !== fStatus) return false;
    if (params.from || params.to) {
      const iso = normalizeIsoDateFromWibOrMs(item.timestampWib, item.timestampMs);
      if (params.from && iso && iso < params.from) return false;
      if (params.to && iso && iso > params.to) return false;
    }
    if (fQ) {
      const hay = [
        item.timestampWib,
        item.jenisTransaksi,
        item.module,
        item.action,
        item.sku,
        item.namaBarang,
        item.lokasi,
        item.statusTransaksi,
        item.referenceNo,
        item.notes,
        item.actorName,
        item.actorEmail,
      ]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(fQ)) return false;
    }
    return true;
  });

  const safeLimit = Math.max(10, Math.min(200, params.limit || 50));
  const totalItems = filtered.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / safeLimit));
  const safePage = Math.min(Math.max(1, params.page || 1), totalPages);
  const offset = (safePage - 1) * safeLimit;
  const items = filtered.slice(offset, offset + safeLimit);

  return {
    totalItems,
    totalPages,
    page: safePage,
    limit: safeLimit,
    stockkeepers: Array.from(stockkeeperSet).sort(),
    types: Array.from(typeSet).sort(),
    items,
  };
}

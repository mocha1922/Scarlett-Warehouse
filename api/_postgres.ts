import crypto from 'node:crypto';
import { Pool, type PoolClient, type PoolConfig } from 'pg';

interface ParsedPgConfig {
  signature: string;
  poolConfig: PoolConfig;
  fallbackSeed: string;
}

declare global {
  var _sgpPgPool: Pool | undefined;
  var _sgpPgPoolSig: string | undefined;
  var _sgpPgSchemaPromise: Promise<void> | undefined;
}

function getPgEnvUrl(): string {
  const candidates = [
    process.env.DATABASE_URL,
    process.env.POSTGRES_URL,
    process.env.NEON_DATABASE_URL,
    process.env.POSTGRES_PRISMA_URL,
    process.env.DATABASE_URL_UNPOOLED,
    process.env.POSTGRES_URL_NON_POOLING,
  ];
  for (const raw of candidates) {
    const val = String(raw || '').trim();
    if (!val) continue;
    if (val.startsWith('postgres://') || val.startsWith('postgresql://')) {
      return val;
    }
  }
  return '';
}

// LISTEN needs a session connection. Only derive a direct host for Neon.
export function directDatabaseUrl() {
  const explicit = process.env.DATABASE_URL_UNPOOLED || process.env.POSTGRES_URL_NON_POOLING;
  if (explicit) return explicit;
  try {
    const url = new URL(getPgEnvUrl());
    if (!/^ep-[a-z0-9-]+\.[a-z0-9.-]+\.neon\.tech$/i.test(url.hostname)) return;
    url.hostname = url.hostname.replace(/-pooler\./i, '.');
    url.searchParams.delete('pgbouncer');
    return url.toString();
  } catch { return undefined; }
}

export type SyncDomain = 'overtime' | 'workforce' | 'anchanto' | 'sync_archives' | 'cycle_count';

export function isPgLiveStreamEnabled(): boolean {
  const raw = String(process.env.WAREHOUSE_LIVE || '').trim().toLowerCase();
  if (raw === 'off' || raw === 'false' || raw === '0' || raw === 'disabled' || raw === 'none') {
    return false;
  }
  return Boolean(directDatabaseUrl());
}

export async function notifyWarehouseRevisionPg(revision: number): Promise<void> {
  if (!isPgLiveStreamEnabled()) return;
  if (!Number.isSafeInteger(revision) || revision <= 0) return;
  const pool = getPool();
  if (!pool) return;
  await pool.query("SELECT pg_notify('scarlett_revision', $1)", [String(revision)]).catch(() => {});
}

export async function notifyDomainRevision(
  domain: SyncDomain,
  revision: number,
  poolOverride?: Pool | null
): Promise<void> {
  if (!isPgLiveStreamEnabled()) return;
  const rev = Number.isFinite(revision) && revision > 0 ? Math.floor(revision) : Date.now();
  const pool = poolOverride || getPool();
  if (!pool) return;
  const payload = JSON.stringify({ domain, revision: rev, at: Date.now() });
  await pool.query("SELECT pg_notify('scarlett_domain_revision', $1)", [payload]).catch(() => {});
}

function resolveSslOption(
  sslModeRaw: string | null,
  host: string
): boolean | { rejectUnauthorized: boolean } {
  const mode = String(sslModeRaw || '').trim().toLowerCase();
  if (mode === 'disable') return false;
  if (mode === 'no-verify') return { rejectUnauthorized: false };
  const lowerHost = host.toLowerCase();
  const isLocal =
    lowerHost === 'localhost' || lowerHost === '127.0.0.1' || lowerHost === '::1';
  if (isLocal && !mode) return false;
  return { rejectUnauthorized: true };
}

function getParsedPgConfig(): ParsedPgConfig | null {
  const rawUrl = getPgEnvUrl();
  if (rawUrl) {
    try {
      const parsed = new URL(rawUrl);
      const host = parsed.hostname;
      const database = parsed.pathname.replace(/^\/+/, '');
      const user = decodeURIComponent(parsed.username || '');
      const password = decodeURIComponent(parsed.password || '');
      const port = parsed.port ? Number(parsed.port) : 5432;
      if (host && database && user && Number.isFinite(port) && port > 0) {
        const ssl = resolveSslOption(parsed.searchParams.get('sslmode'), host);
        return {
          signature: `${host}:${port}/${database}:${user}:${String(ssl)}`,
          poolConfig: {
            host,
            port,
            user,
            password,
            database,
            ssl,
            max: 5,
            idleTimeoutMillis: 10000,
            connectionTimeoutMillis: 10000,
            query_timeout: 15000,
          },
          fallbackSeed: crypto.createHash('sha256').update(rawUrl, 'utf8').digest('hex'),
        };
      }
    } catch {
      // Ignore malformed connection URL
    }
  }

  const host = String(process.env.PGHOST || '').trim();
  const user = String(process.env.PGUSER || '').trim();
  const password = String(process.env.PGPASSWORD || '').trim();
  const database = String(process.env.PGDATABASE || '').trim();
  const port = Number(process.env.PGPORT || 5432);
  if (host && user && password && database && Number.isFinite(port) && port > 0) {
    const ssl = resolveSslOption(process.env.PGSSLMODE || null, host);
    return {
      signature: `${host}:${port}/${database}:${user}:${String(ssl)}`,
      poolConfig: {
        host,
        port,
        user,
        password,
        database,
        ssl,
        max: 5,
        idleTimeoutMillis: 10000,
        connectionTimeoutMillis: 10000,
        query_timeout: 15000,
      },
      fallbackSeed: crypto
        .createHash('sha256')
        .update(`${host}:${port}:${database}:${user}:${password}`, 'utf8')
        .digest('hex'),
    };
  }

  return null;
}

export function hasPostgresConfig(): boolean {
  return Boolean(getParsedPgConfig());
}

export function getPostgresFallbackSeed(): string {
  return getParsedPgConfig()?.fallbackSeed || '';
}

export function redactPgErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : 'unknown';
  return raw
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, 'postgres://[REDACTED]')
    .replace(/(password|pwd|secret|token)\s*=\s*[^\s;,&'"]+/gi, '$1=[REDACTED]');
}

export function getPool(): Pool | null {
  const cfg = getParsedPgConfig();
  if (!cfg) return null;
  if (!globalThis._sgpPgPool || globalThis._sgpPgPoolSig !== cfg.signature) {
    const prevPool = globalThis._sgpPgPool;
    if (prevPool) {
      void prevPool.end().catch(() => {});
    }
    const pool = new Pool(cfg.poolConfig);
    pool.on('error', (err) => {
      console.error('PostgreSQL pool error:', redactPgErrorMessage(err));
    });
    globalThis._sgpPgPool = pool;
    globalThis._sgpPgPoolSig = cfg.signature;
    globalThis._sgpPgSchemaPromise = undefined;
  }
  return globalThis._sgpPgPool;
}

export async function ensureStoreTable(pool: Pool): Promise<void> {
  if (!globalThis._sgpPgSchemaPromise) {
    globalThis._sgpPgSchemaPromise = (async () => {
      await pool.query(
        `CREATE TABLE IF NOT EXISTS sgp_store (
          key TEXT PRIMARY KEY,
          value JSONB NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`
      );
      await pool.query(
        `CREATE TABLE IF NOT EXISTS warehouse_sync_idempotency (
          mutation_id TEXT PRIMARY KEY,
          revision INTEGER NOT NULL,
          updated_at BIGINT NOT NULL DEFAULT 0,
          updated_by TEXT NOT NULL DEFAULT '',
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`
      );
      await pool.query(
        `CREATE INDEX IF NOT EXISTS idx_warehouse_sync_idem_created
         ON warehouse_sync_idempotency (created_at)`
      );
      await pool.query(`
        CREATE TABLE IF NOT EXISTS warehouse_sync_archives (
          id TEXT PRIMARY KEY,
          warehouse_id TEXT NOT NULL DEFAULT '',
          owner_email TEXT NOT NULL,
          owner_role TEXT NOT NULL,
          kind TEXT NOT NULL DEFAULT 'rejected',
          status TEXT NOT NULL DEFAULT 'pending_review',
          reason TEXT NOT NULL DEFAULT '',
          base_revision INTEGER NOT NULL DEFAULT 0,
          server_revision INTEGER NOT NULL DEFAULT 0,
          row_count INTEGER NOT NULL DEFAULT 0,
          summary_text TEXT NOT NULL DEFAULT '',
          delta_json JSONB NOT NULL,
          new_rows_json JSONB,
          source_device TEXT NOT NULL DEFAULT '',
          created_at_ms BIGINT NOT NULL,
          updated_at_ms BIGINT NOT NULL,
          checked_by TEXT NOT NULL DEFAULT '',
          checked_at_ms BIGINT,
          archive_revision BIGINT NOT NULL DEFAULT 1
        )
      `);
      await pool.query(`
        CREATE SEQUENCE IF NOT EXISTS warehouse_sync_archives_rev_seq START WITH 1 INCREMENT BY 1
      `);
      await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_sync_archives_rev
        ON warehouse_sync_archives (archive_revision DESC)
      `);
      await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_sync_archives_created
        ON warehouse_sync_archives (created_at_ms DESC)
      `);
      await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_sync_archives_owner_status
        ON warehouse_sync_archives (LOWER(owner_email), status, created_at_ms DESC)
      `);
      await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_sync_archives_wh_created
        ON warehouse_sync_archives (warehouse_id, created_at_ms DESC)
      `);
    })().catch((err) => {
      globalThis._sgpPgSchemaPromise = undefined;
      throw err;
    });
  }
  await globalThis._sgpPgSchemaPromise;
}

export async function withPgTransaction<T>(
  fn: (client: PoolClient) => Promise<T>
): Promise<{ available: boolean; result?: T; error?: unknown }> {
  const pool = getPool();
  if (!pool) return { available: false };
  let client: PoolClient;
  try {
    await ensureStoreTable(pool);
    client = await pool.connect();
  } catch (err) {
    console.error('PostgreSQL transaction connect error:', redactPgErrorMessage(err));
    return { available: false, error: err };
  }
  let inTx = false;
  try {
    await client.query('BEGIN');
    inTx = true;
    const result = await fn(client);
    await client.query('COMMIT');
    inTx = false;
    return { available: true, result };
  } catch (err) {
    if (inTx) {
      await client.query('ROLLBACK').catch(() => {});
    }
    return { available: true, error: err };
  } finally {
    client.release();
  }
}

export async function pgGetJson<T>(key: string): Promise<{ hit: boolean; value: T | null }> {
  const pool = getPool();
  if (!pool) return { hit: false, value: null };
  try {
    await ensureStoreTable(pool);
    const result = await pool.query<{ value: unknown }>(
      'SELECT value FROM sgp_store WHERE key = $1 LIMIT 1',
      [key]
    );
    if (!result.rows.length) {
      return { hit: true, value: null };
    }
    const raw = result.rows[0].value;
    if (typeof raw === 'string') {
      return { hit: true, value: JSON.parse(raw) as T };
    }
    return { hit: true, value: (raw ?? null) as T | null };
  } catch (err) {
    console.error('PostgreSQL read error:', redactPgErrorMessage(err));
    return { hit: false, value: null };
  }
}

export async function pgGetWarehouseDeltaRange(
  key: string,
  since: number,
  through: number
): Promise<{ hit: boolean; value: unknown[] | null }> {
  const pool = getPool();
  if (!pool) return { hit: false, value: null };
  try {
    await ensureStoreTable(pool);
    const result = await pool.query<{ entry: unknown }>(
      `SELECT delta.entry
       FROM sgp_store AS store
       CROSS JOIN LATERAL jsonb_array_elements(
         CASE WHEN jsonb_typeof(store.value) = 'array' THEN store.value ELSE '[]'::jsonb END
       ) AS delta(entry)
       WHERE store.key = $1
         AND jsonb_typeof(delta.entry->'revision') = 'number'
         AND delta.entry->'revision' > to_jsonb($2::bigint)
         AND delta.entry->'revision' <= to_jsonb($3::bigint)`,
      [key, since, through]
    );
    return { hit: true, value: result.rows.map(row => row.entry) };
  } catch (err) {
    console.error('PostgreSQL delta read error:', redactPgErrorMessage(err));
    return { hit: false, value: null };
  }
}

export async function pgGetCombinedRevisions(warehouseKey: string): Promise<{
  hit: boolean;
  revision: number;
  overtimeRevision: number;
  anchantoRevision: number;
  archivesRevision: number;
}> {
  const pool = getPool();
  if (!pool) return { hit: false, revision: 0, overtimeRevision: 0, anchantoRevision: 0, archivesRevision: 0 };
  try {
    await ensureStoreTable(pool);
    const result = await pool.query<{
      revision: number;
      ot_revision: number;
      anc_revision: string | number;
      arch_revision: string | number;
    }>(
      `SELECT
        COALESCE((SELECT (value->>'revision')::integer FROM sgp_store WHERE key = $1 LIMIT 1), 0) AS revision,
        CASE
          WHEN to_regclass('public.overtime_settings') IS NOT NULL
          THEN COALESCE((SELECT revision::integer FROM overtime_settings WHERE id = 1 LIMIT 1), 0)
          ELSE 0
        END AS ot_revision,
        CASE
          WHEN to_regclass('public.anchanto_connections') IS NOT NULL
            AND to_regclass('public.anchanto_sync_jobs') IS NOT NULL
            AND to_regclass('public.anchanto_settings') IS NOT NULL
          THEN GREATEST(
            COALESCE((SELECT FLOOR(EXTRACT(EPOCH FROM updated_at) * 1000)::bigint FROM anchanto_connections WHERE id = 1 LIMIT 1), 0),
            COALESCE((SELECT FLOOR(EXTRACT(EPOCH FROM MAX(updated_at)) * 1000)::bigint FROM anchanto_sync_jobs), 0),
            COALESCE((SELECT FLOOR(EXTRACT(EPOCH FROM updated_at) * 1000)::bigint FROM anchanto_settings WHERE id = 1 LIMIT 1), 0)
          )
          ELSE 0
        END AS anc_revision,
        CASE
          WHEN to_regclass('public.warehouse_sync_archives') IS NOT NULL
          THEN COALESCE((SELECT MAX(archive_revision)::bigint FROM warehouse_sync_archives), 0)
          ELSE 0
        END AS arch_revision`,
      [warehouseKey]
    );
    const row = result.rows[0];
    return {
      hit: true,
      revision: Number(row?.revision || 0),
      overtimeRevision: Number(row?.ot_revision || 0),
      anchantoRevision: Number(row?.anc_revision || 0),
      archivesRevision: Number(row?.arch_revision || 0),
    };
  } catch (err) {
    // Graceful fallback if optional domain tables (overtime_settings / anchanto_*) do not exist on a fresh DB.
    const pgCode =
      err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code || '') : '';
    if (pgCode === '42P01') {
      try {
        const fallbackRes = await pool.query<{
          revision: number;
          arch_revision: string | number;
        }>(
          `SELECT
            COALESCE((SELECT (value->>'revision')::integer FROM sgp_store WHERE key = $1 LIMIT 1), 0) AS revision,
            COALESCE((SELECT MAX(archive_revision)::bigint FROM warehouse_sync_archives), 0) AS arch_revision`,
          [warehouseKey]
        );
        const row = fallbackRes.rows[0];
        return {
          hit: true,
          revision: Number(row?.revision || 0),
          overtimeRevision: 0,
          anchantoRevision: 0,
          archivesRevision: Number(row?.arch_revision || 0),
        };
      } catch (fallbackErr) {
        console.error('PostgreSQL combined revision fallback error:', redactPgErrorMessage(fallbackErr));
        return { hit: false, revision: 0, overtimeRevision: 0, anchantoRevision: 0, archivesRevision: 0 };
      }
    }
    console.error('PostgreSQL combined revision read error:', redactPgErrorMessage(err));
    return { hit: false, revision: 0, overtimeRevision: 0, anchantoRevision: 0, archivesRevision: 0 };
  }
}

export async function pgGetWarehouseMeta(key: string): Promise<{
  hit: boolean;
  exists: boolean;
  revision: number;
  updatedAt: number;
  updatedBy: string;
}> {
  const pool = getPool();
  if (!pool) return { hit: false, exists: false, revision: 0, updatedAt: 0, updatedBy: '' };
  try {
    await ensureStoreTable(pool);
    const result = await pool.query<{
      revision: number;
      updated_at: number;
      updated_by: string;
    }>(
      `SELECT
        COALESCE((value->>'revision')::integer, 0) AS revision,
        COALESCE((value->>'updatedAt')::bigint, 0) AS updated_at,
        COALESCE(value->>'updatedBy', '') AS updated_by
       FROM sgp_store WHERE key = $1 LIMIT 1`,
      [key]
    );
    if (!result.rows.length) {
      return { hit: true, exists: false, revision: 0, updatedAt: 0, updatedBy: '' };
    }
    const row = result.rows[0];
    return {
      hit: true,
      exists: true,
      revision: Number(row.revision || 0),
      updatedAt: Number(row.updated_at || 0),
      updatedBy: String(row.updated_by || ''),
    };
  } catch (err) {
    console.error('PostgreSQL meta read error:', redactPgErrorMessage(err));
    return { hit: false, exists: false, revision: 0, updatedAt: 0, updatedBy: '' };
  }
}

export async function pgSetJson(key: string, value: unknown): Promise<boolean> {
  const pool = getPool();
  if (!pool) return false;
  try {
    await ensureStoreTable(pool);
    await pool.query(
      `INSERT INTO sgp_store (key, value, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE
       SET value = EXCLUDED.value, updated_at = NOW()`,
      [key, JSON.stringify(value)]
    );
    return true;
  } catch (err) {
    console.error('PostgreSQL write error:', redactPgErrorMessage(err));
    return false;
  }
}

export async function pgSetNxJson(key: string, value: unknown): Promise<boolean> {
  const pool = getPool();
  if (!pool) return false;
  try {
    await ensureStoreTable(pool);
    const res = await pool.query<{ key: string }>(
      `INSERT INTO sgp_store (key, value, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (key) DO NOTHING
       RETURNING key`,
      [key, JSON.stringify(value)]
    );
    return res.rows.length > 0;
  } catch (err) {
    console.error('PostgreSQL write-if-absent error:', redactPgErrorMessage(err));
    return false;
  }
}

export async function pgCasWarehouseState<T>(
  key: string,
  expectedRevision: number,
  nextValue: T
): Promise<{ ok: boolean; conflict: boolean }> {
  const pool = getPool();
  if (!pool) return { ok: false, conflict: false };
  try {
    await ensureStoreTable(pool);
    const res = await pool.query<{ key: string }>(
      `INSERT INTO sgp_store (key, value, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE
       SET value = EXCLUDED.value, updated_at = NOW()
       WHERE COALESCE((sgp_store.value->>'revision')::integer, 0) = $3
       RETURNING key`,
      [key, JSON.stringify(nextValue), expectedRevision]
    );
    if (res.rows.length > 0) {
      return { ok: true, conflict: false };
    }
    return { ok: false, conflict: true };
  } catch (err) {
    console.error('PostgreSQL CAS write error:', redactPgErrorMessage(err));
    return { ok: false, conflict: false };
  }
}

function parseJsonColumn<T>(raw: unknown): T | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }
  return raw as T;
}

export interface PgCasDeltaDecision<TState, TDeltaEntry> {
  conflict?: boolean;
  noop?: boolean;
  nextState?: TState;
  deltaEntry?: TDeltaEntry;
  maxDeltaEntries?: number;
}

export interface PgCasRebaseContext<TDeltaEntry> {
  isRebase: boolean;
  expectedRevision: number;
  currentRevision: number;
  interveningEntries: TDeltaEntry[];
}

export interface PgCasDeltaOutcome<TState> {
  ok: boolean;
  conflict: boolean;
  noop?: boolean;
  rebased?: boolean;
  idempotentReplay?: boolean;
  idempotentMeta?: { revision: number; updatedAt: number; updatedBy: string };
  latestState: TState | null;
  nextState?: TState;
}

export async function pgCasWarehouseStateWithDelta<
  TState extends { revision: number },
  TDeltaEntry extends { revision: number }
>(
  stateKey: string,
  deltasKey: string,
  expectedRevision: number,
  forceOverwrite: boolean,
  decideNext: (
    currentState: TState | null,
    rebaseCtx?: PgCasRebaseContext<TDeltaEntry>
  ) => PgCasDeltaDecision<TState, TDeltaEntry>,
  beforeCommit?: (client: PoolClient) => Promise<void>,
  options?: { clientMutationId?: string; allowRebase?: boolean; maxDeltaEntries?: number }
): Promise<PgCasDeltaOutcome<TState>> {
  const pool = getPool();
  if (!pool) return { ok: false, conflict: false, latestState: null };
  let client: PoolClient;
  try {
    await ensureStoreTable(pool);
    client = await pool.connect();
  } catch (err) {
    console.error('PostgreSQL connect error:', redactPgErrorMessage(err));
    return { ok: false, conflict: false, latestState: null };
  }
  const mutationId =
    typeof options?.clientMutationId === 'string'
      ? options.clientMutationId.trim().slice(0, 120)
      : '';
  let inTx = false;
  try {
    await client.query('BEGIN');
    inTx = true;

    const stateRes = await client.query<{ value: unknown }>(
      'SELECT value FROM sgp_store WHERE key = $1 FOR UPDATE',
      [stateKey]
    );
    const currentState = stateRes.rows.length
      ? parseJsonColumn<TState>(stateRes.rows[0].value)
      : null;
    const currentRevision =
      currentState && typeof currentState.revision === 'number' && Number.isFinite(currentState.revision)
        ? Math.floor(currentState.revision)
        : 0;

    // Server-side idempotency guard checked inside the FOR UPDATE lock:
    // if a network drop caused the client to retry an already-committed mutation, return its original revision safely.
    if (mutationId) {
      const idemRes = await client.query<{
        revision: number;
        updated_at: string | number;
        updated_by: string;
      }>(
        'SELECT revision, updated_at, updated_by FROM warehouse_sync_idempotency WHERE mutation_id = $1 LIMIT 1',
        [mutationId]
      );
      if (idemRes.rows.length > 0) {
        const row = idemRes.rows[0];
        await client.query('ROLLBACK');
        inTx = false;
        return {
          ok: true,
          conflict: false,
          idempotentReplay: true,
          idempotentMeta: {
            revision: Number(row.revision || currentRevision),
            updatedAt: Number(row.updated_at || 0),
            updatedBy: String(row.updated_by || ''),
          },
          latestState: currentState,
          nextState: currentState || undefined,
        };
      }
    }

    let rebaseCtx: PgCasRebaseContext<TDeltaEntry> = {
      isRebase: false,
      expectedRevision,
      currentRevision,
      interveningEntries: [],
    };

    if (!forceOverwrite && currentRevision !== expectedRevision) {
      const maxRebaseWindow = Math.max(1, options?.maxDeltaEntries || 300);
      const canTryRebase =
        Boolean(options?.allowRebase) &&
        expectedRevision > 0 &&
        currentRevision > expectedRevision &&
        currentRevision - expectedRevision <= maxRebaseWindow;

      if (!canTryRebase) {
        await client.query('ROLLBACK');
        inTx = false;
        return { ok: false, conflict: true, latestState: currentState };
      }

      // Read intervening deltas inside the same FOR UPDATE lock so rebase is strictly atomic.
      const deltaRes = await client.query<{ entry: unknown }>(
        `SELECT delta.entry
         FROM sgp_store AS store
         CROSS JOIN LATERAL jsonb_array_elements(
           CASE WHEN jsonb_typeof(store.value) = 'array' THEN store.value ELSE '[]'::jsonb END
         ) AS delta(entry)
         WHERE store.key = $1
           AND jsonb_typeof(delta.entry->'revision') = 'number'
           AND delta.entry->'revision' > to_jsonb($2::bigint)
           AND delta.entry->'revision' <= to_jsonb($3::bigint)`,
        [deltasKey, expectedRevision, currentRevision]
      );
      const interveningEntries = deltaRes.rows
        .map((r) => parseJsonColumn<TDeltaEntry>(r.entry))
        .filter((e): e is TDeltaEntry => Boolean(e));

      rebaseCtx = {
        isRebase: true,
        expectedRevision,
        currentRevision,
        interveningEntries,
      };
    }

    const decision = decideNext(currentState, rebaseCtx);
    if (decision.conflict) {
      await client.query('ROLLBACK');
      inTx = false;
      return { ok: false, conflict: true, latestState: currentState };
    }
    if (decision.noop || !decision.nextState) {
      await client.query('ROLLBACK');
      inTx = false;
      return {
        ok: true,
        conflict: false,
        noop: true,
        rebased: rebaseCtx.isRebase,
        latestState: currentState,
        nextState: currentState || undefined,
      };
    }

    const nextState = decision.nextState;
    // FOR UPDATE cannot lock a missing row. Only one first writer may insert.
    const write = await client.query(
      stateRes.rows.length
        ? 'UPDATE sgp_store SET value = $2::jsonb, updated_at = NOW() WHERE key = $1'
        : 'INSERT INTO sgp_store (key,value,updated_at) VALUES ($1,$2::jsonb,NOW()) ON CONFLICT (key) DO NOTHING',
      [stateKey, JSON.stringify(nextState)]
    );
    if (write.rowCount !== 1) {
      await client.query('ROLLBACK');
      inTx = false;
      return { ok: false, conflict: true, latestState: null };
    }

    if (decision.deltaEntry) {
      const maxEntries = Math.max(1, decision.maxDeltaEntries || 300);
      const revision = decision.deltaEntry.revision;
      const minRev = Math.max(1, revision - maxEntries + 1);
      // Append inside PostgreSQL so the previous log never crosses the network.
      await client.query(
        `INSERT INTO sgp_store AS store (key, value, updated_at)
         VALUES ($1, $2::jsonb, NOW())
         ON CONFLICT (key) DO UPDATE SET
           value = COALESCE((
             SELECT jsonb_agg(recent.entry ORDER BY recent.entry->'revision')
             FROM (
               SELECT previous.entry
               FROM jsonb_array_elements(
                 CASE WHEN jsonb_typeof(store.value) = 'array' THEN store.value ELSE '[]'::jsonb END
               ) AS previous(entry)
               WHERE jsonb_typeof(previous.entry->'revision') = 'number'
                 AND previous.entry->'revision' >= to_jsonb($3::bigint)
                 AND previous.entry->'revision' < to_jsonb($4::bigint)
               ORDER BY previous.entry->'revision' DESC
               LIMIT $5
             ) AS recent
           ), '[]'::jsonb) || EXCLUDED.value,
           updated_at = NOW()`,
        [deltasKey, JSON.stringify([decision.deltaEntry]), minRev, revision, maxEntries - 1]
      );
    }

    if (mutationId) {
      const stamped = nextState as { updatedAt?: unknown; updatedBy?: unknown };
      const nextUpdatedAt =
        typeof stamped.updatedAt === 'number' && Number.isFinite(stamped.updatedAt)
          ? Math.floor(stamped.updatedAt)
          : Date.now();
      const nextUpdatedBy = typeof stamped.updatedBy === 'string' ? stamped.updatedBy : '';
      await client.query(
        `INSERT INTO warehouse_sync_idempotency (mutation_id, revision, updated_at, updated_by)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (mutation_id) DO NOTHING`,
        [mutationId, nextState.revision, nextUpdatedAt, nextUpdatedBy]
      );
      if (nextState.revision % 20 === 0) {
        await client
          .query(`DELETE FROM warehouse_sync_idempotency WHERE created_at < NOW() - INTERVAL '24 hours'`)
          .catch(() => {});
      }
    }

    if (beforeCommit) await beforeCommit(client);
    // Emit PostgreSQL LISTEN/NOTIFY on every commit when PG live stream is active (shared single LISTEN per Fluid instance).
    if (isPgLiveStreamEnabled()) {
      await client.query("SELECT pg_notify('scarlett_revision', $1)", [String(nextState.revision)]);
    }
    await client.query('COMMIT');
    inTx = false;
    return { ok: true, conflict: false, rebased: rebaseCtx.isRebase, latestState: nextState, nextState };
  } catch (err) {
    if (inTx) {
      await client.query('ROLLBACK').catch(() => {});
    }
    console.error('PostgreSQL atomic CAS+delta error:', redactPgErrorMessage(err));
    return { ok: false, conflict: false, latestState: null };
  } finally {
    client.release();
  }
}



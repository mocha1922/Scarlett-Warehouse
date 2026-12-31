import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripTypeScriptTypes } from 'node:module';
import { runInNewContext } from 'node:vm';
import { isPgLiveStreamEnabled } from '../api/_postgres.ts';
import {
  getWarehouseLiveState,
  hasWarehouseLiveToken,
  isWarehouseLiveConnected,
  onWarehouseLiveRevision,
  setWarehouseLiveToken,
  triggerWarehouseLiveReconnect,
} from '../src/warehouseLive.ts';
import { areDeltasDisjointForRebase } from '../api/_delta.ts';
import { reconcileMutationsAndAuditLogs } from '../src/app/core/auditTimestamp.ts';
import { applyClientSnapshotDelta, computeClientSnapshotDelta } from '../src/app/core/warehouseDelta.ts';
import { reconcileBatches, reconcileMetadataDrift, partitionRejected } from '../src/app/core/directSync.ts';

test('isPgLiveStreamEnabled defaults ON when Neon DB is configured and respects explicit opt-out', () => {
  const prev = process.env;
  try {
    process.env = {
      DATABASE_URL: 'postgresql://user:pass@ep-demo-123-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require',
    };
    assert.equal(isPgLiveStreamEnabled(), true);

    process.env.WAREHOUSE_LIVE = 'off';
    assert.equal(isPgLiveStreamEnabled(), false);

    process.env.WAREHOUSE_LIVE = 'pg';
    assert.equal(isPgLiveStreamEnabled(), true);

    process.env = { DATABASE_URL: 'postgres://localhost/plain' };
    assert.equal(isPgLiveStreamEnabled(), false);

    process.env.DATABASE_URL_UNPOOLED = 'postgres://localhost/plain';
    assert.equal(isPgLiveStreamEnabled(), true);
  } finally {
    process.env = prev;
  }
});

test('unified SSE stream listens on warehouse + domain channels and broadcasts both over one connection', async () => {
  const source = readFileSync('api/_revisionStream.ts', 'utf8');
  const code = stripTypeScriptTypes(
    source.slice(source.indexOf('const subscribers')).replace('export async function', 'async function')
  );
  let client: any;
  const queries: string[] = [];
  class Client extends EventEmitter {
    constructor() {
      super();
      client = this;
    }
    async connect() {}
    async query(sql: string) {
      queries.push(sql);
    }
    async end() {}
  }
  class Response extends EventEmitter {
    data: string[] = [];
    set() {}
    write(v: string) {
      this.data.push(v);
      return true;
    }
    end() {
      this.emit('finish');
    }
  }
  const stream = runInNewContext(code + '\nstreamRevisions', {
    directDatabaseUrl: () => true,
    Client,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  });
  const resA = new Response();
  const resB = new Response();
  const tick = () => new Promise((r) => setImmediate(r));
  const pA = stream(resA, async () => 10);
  const pB = stream(resB, async () => 10);
  await tick();

  assert.ok(queries.includes('LISTEN scarlett_revision'));
  assert.ok(queries.includes('LISTEN scarlett_domain_revision'));

  client.emit('notification', { channel: 'scarlett_revision', payload: '11' });
  const domainPayload = JSON.stringify({ domain: 'anchanto', revision: 1700000000000, at: 1700000000000 });
  client.emit('notification', { channel: 'scarlett_domain_revision', payload: domainPayload });
  await tick();

  assert.ok(resA.data.includes('data: 11\n\n'));
  assert.ok(resB.data.includes('data: 11\n\n'));
  assert.ok(resA.data.includes(`event: domain\ndata: ${domainPayload}\n\n`));
  assert.ok(resB.data.includes(`event: domain\ndata: ${domainPayload}\n\n`));

  resA.end();
  resB.end();
  await Promise.all([pA, pB]);
});

test('warehouseLive tracks connection state, dispatches domain events, and recovers immediately on wake reconnect', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const streams: Stream[] = [];
  class Stream extends EventTarget {
    readyState = 1;
    onmessage?: (e: { data: string }) => void;
    constructor() {
      super();
      streams.push(this);
    }
    close() {
      this.readyState = 2;
    }
  }
  const win = new EventTarget();
  const doc = Object.assign(new EventTarget(), { hidden: false });
  const nav = { onLine: true };
  const globals = { window: win, document: doc, navigator: nav, EventSource: Stream };
  for (const [k, v] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, k);
    Object.defineProperty(globalThis, k, { value: v, configurable: true });
    t.after(() => {
      if (old) Object.defineProperty(globalThis, k, old);
      else Reflect.deleteProperty(globalThis, k);
    });
  }

  const domainEvents: Array<{ domain: string; revision: number }> = [];
  win.addEventListener('scarlett:domain-sync', (ev: Event) => {
    const detail = (ev as CustomEvent<{ domain: string; revision: number }>).detail;
    if (detail) domainEvents.push({ domain: detail.domain, revision: detail.revision });
  });

  const received: number[] = [];
  try {
    onWarehouseLiveRevision((r) => received.push(r));
    setWarehouseLiveToken('pg-channel123');
    assert.equal(getWarehouseLiveState(), 'connecting');
    assert.equal(isWarehouseLiveConnected(), false);

    streams[0].onmessage!({ data: '5' });
    assert.equal(getWarehouseLiveState(), 'connected');
    assert.equal(isWarehouseLiveConnected(), true);
    assert.deepEqual(received, [5]);

    const domainEv = new Event('domain') as Event & { data?: string };
    domainEv.data = JSON.stringify({ domain: 'overtime', revision: 9 });
    streams[0].dispatchEvent(domainEv);
    assert.deepEqual(domainEvents, [{ domain: 'overtime', revision: 9 }]);

    // Simulated OS wake-up forces immediate reconnect without waiting for backoff timer
    triggerWarehouseLiveReconnect();
    assert.equal(streams.length, 2);
    assert.equal(streams[0].readyState, 2);
    streams[1].onmessage!({ data: '6' });
    assert.equal(getWarehouseLiveState(), 'connected');
    assert.deepEqual(received, [5, 6]);
  } finally {
    onWarehouseLiveRevision(null);
  }
});

test('3-device HTTP integration: live delta sync, concurrent 409 merge, idempotency replay, offline recovery & RBAC', async (t) => {
  const prevCwd = process.cwd();
  const prevEnv = { ...process.env };
  const tmpDir = mkdtempSync(join(tmpdir(), 'sgp-sync-3dev-'));

  process.chdir(tmpDir);
  delete process.env.DATABASE_URL;
  delete process.env.POSTGRES_URL;
  delete process.env.NEON_DATABASE_URL;
  delete process.env.POSTGRES_PRISMA_URL;
  delete process.env.DATABASE_URL_UNPOOLED;
  delete process.env.POSTGRES_URL_NON_POOLING;
  delete process.env.KV_REST_API_URL;
  delete process.env.UPSTASH_REDIS_REST_URL;
  process.env.PIN_SESSION_SECRET = 'test-global-realtime-sync-secret-key-0123456789abcdef';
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

  async function api(path: string, opts?: { method?: string; token?: string; pinToken?: string; body?: unknown }) {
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
    return { status: res.status, headers: res.headers, json };
  }

  // Unauthenticated guard on /api/sync/health
  const unauthHealth = await api('/api/sync/health');
  assert.equal(unauthHealth.status, 401);

  // Login 3 independent devices (Device A = Admin, Device B = Admin, Device C = Stockkeeper monitor)
  const loginA = await api('/api/auth/login', {
    method: 'POST',
    body: { email: 'admin@scarlett.test', password: 'Password123!', rememberDevice: true },
  });
  assert.equal(loginA.status, 200);
  const tokenA = String(loginA.json.token);
  const pinSuper = await api('/api/pin/verify', {
    method: 'POST',
    token: tokenA,
    body: { targetRole: 'super_admin', pin: '9988' },
  });
  assert.equal(pinSuper.status, 200);
  const superPinToken = String(pinSuper.json.token);

  const health = await api('/api/sync/health', { token: tokenA });
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  assert.equal(health.json.maxDeltaEntries, 300);

  // Seed base warehouse state (Revision 1) from Device A
  const initialWh = {
    master: [{ sku: 'SKU-001', barcode: '8990001', nama: 'Scarlett Body Lotion' }],
    lokasi: ['A01', 'A02'],
    suppliers: ['PT SCARLETT'],
    opening: [{ lok: 'A01', sku: 'SKU-001', barcode: '8990001', nama: 'Scarlett Body Lotion', qty: 100 }],
    allstock: [],
    masuk: [],
    keluar: [],
    pindah: [],
    defect: [],
    batches: [],
    cycleCounts: [],
    inboundRegister: [],
    auditLogs: [],
    lokasiMeta: {},
    supplierMeta: {},
    cutoff: '2026-01-01',
    min: 10,
    mode: 'mut',
    cover: 7,
    expMonths: 7,
  };
  const seedPayload = {
    mode: 'full',
    baseRevision: 0,
    clientMutationId: 'mut_seed_00000001',
    warehousesMeta: [{ id: 'gp1', nama: 'Scarlett GP1', legacy: true }],
    warehouses: { gp1: initialWh },
  };
  const seedRes = await api('/api/warehouse/state', {
    method: 'PUT',
    token: tokenA,
    pinToken: superPinToken,
    body: seedPayload,
  });
  assert.equal(seedRes.status, 200);
  assert.equal(seedRes.json.revision, 1);

  // All 3 devices hydrate from Revision 1
  const devA = (await api('/api/warehouse/state', { token: tokenA, pinToken: superPinToken })).json;
  const devB = (await api('/api/warehouse/state', { token: tokenA, pinToken: superPinToken })).json;
  const devC = (await api('/api/warehouse/state', { token: tokenA })).json; // Stockkeeper monitor
  assert.equal(devA.revision, 1);
  assert.equal(devB.revision, 1);
  assert.equal(devC.revision, 1);

  // RBAC check: Stockkeeper (Device C) cannot forceOverwrite
  const skForce = await api('/api/warehouse/state', {
    method: 'PUT',
    token: tokenA,
    body: {
      mode: 'delta',
      baseRevision: 1,
      forceOverwrite: true,
      delta: { warehouses: { gp1: { scalars: { min: 99 } } } },
    },
  });
  assert.equal(skForce.status, 403);

  // Scenario 1 & 2: Device A and Device B concurrently create distinct inbound transactions at baseRevision 1
  const txA = {
    id: 'in_dev_a_1',
    tgl: '2026-12-30',
    sku: 'SKU-001',
    barcode: '8990001',
    nama: 'Scarlett Body Lotion',
    lok: 'A01',
    qty: 25,
    n: 1,
    ket: 'Device A Inbound',
  };
  const txB = {
    id: 'in_dev_b_1',
    tgl: '2026-12-30',
    sku: 'SKU-001',
    barcode: '8990001',
    nama: 'Scarlett Body Lotion',
    lok: 'A02',
    qty: 40,
    n: 1,
    ket: 'Device B Inbound',
  };

  // Device A commits first -> Revision 2 (returns canonical server-stamped committedDelta!)
  const resA = await api('/api/warehouse/state', {
    method: 'PUT',
    token: tokenA,
    pinToken: superPinToken,
    body: {
      mode: 'delta',
      baseRevision: 1,
      clientMutationId: 'mut_device_a_tx1',
      delta: { warehouses: { gp1: { collections: { masuk: { upserts: [txA] } } } } },
    },
  });
  assert.equal(resA.status, 200);
  assert.equal(resA.json.revision, 2);
  assert.ok(resA.json.committedDelta?.warehouses?.gp1?.collections?.masuk?.upserts?.length === 1);
  const stampedTxA = resA.json.committedDelta.warehouses.gp1.collections.masuk.upserts[0];
  assert.ok(typeof stampedTxA.created_at === 'string' && stampedTxA.created_at.length > 0);
  assert.ok(typeof stampedTxA.updated_at === 'string' && stampedTxA.updated_at.length > 0);

  // Device B submits a DISJOINT record concurrently from stale baseRevision 1 ->
  // Server-Side Safe Auto-Rebase commits atomically in 1 round-trip (200 OK, rebased: true, NO 409!)
  // and returns serverDelta containing txA + committedDelta containing server-stamped txB!
  const resBRebased = await api('/api/warehouse/state', {
    method: 'PUT',
    token: tokenA,
    pinToken: superPinToken,
    body: {
      mode: 'delta',
      baseRevision: 1,
      clientMutationId: 'mut_device_b_tx1_auto_rebased',
      delta: { warehouses: { gp1: { collections: { masuk: { upserts: [txB] } } } } },
    },
  });
  assert.equal(resBRebased.status, 200);
  assert.equal(resBRebased.json.ok, true);
  assert.equal(resBRebased.json.rebased, true);
  assert.equal(resBRebased.json.revision, 3);
  assert.ok(resBRebased.json.serverDelta?.warehouses?.gp1?.collections?.masuk?.upserts?.some((r: any) => r.id === 'in_dev_a_1'));
  assert.ok(resBRebased.json.committedDelta?.warehouses?.gp1?.collections?.masuk?.upserts?.some((r: any) => r.id === 'in_dev_b_1'));

  // Device B applies serverDelta + committedDelta locally and matches server cleanly
  const afterServerDeltaB = applyClientSnapshotDelta(devB.warehousesMeta, devB.warehouses, resBRebased.json.serverDelta);
  const afterBothB = applyClientSnapshotDelta(afterServerDeltaB.warehousesMeta, afterServerDeltaB.warehouses, resBRebased.json.committedDelta);
  assert.deepEqual(
    (afterBothB.warehouses.gp1.masuk as any[]).map((r) => r.id).sort(),
    ['in_dev_a_1', 'in_dev_b_1']
  );

  // TRUE CONFLICT PROTECTION: Two devices editing the SAME record ID (in_dev_a_1) concurrently ->
  // Server MUST still return 409 Conflict (never silently overwrite!)
  const resEditA = await api('/api/warehouse/state', {
    method: 'PUT',
    token: tokenA,
    pinToken: superPinToken,
    body: {
      mode: 'delta',
      baseRevision: 3,
      clientMutationId: 'mut_same_rec_a',
      delta: { warehouses: { gp1: { collections: { masuk: { upserts: [{ ...stampedTxA, ket: 'Edited by A' }] } } } } },
    },
  });
  assert.equal(resEditA.status, 200);
  assert.equal(resEditA.json.revision, 4);

  const resSameRecConflict = await api('/api/warehouse/state', {
    method: 'PUT',
    token: tokenA,
    pinToken: superPinToken,
    body: {
      mode: 'delta',
      baseRevision: 3,
      clientMutationId: 'mut_same_rec_b_conflict',
      delta: { warehouses: { gp1: { collections: { masuk: { upserts: [{ ...stampedTxA, ket: 'Edited by B' }] } } } } },
    },
  });
  assert.equal(resSameRecConflict.status, 409);
  assert.equal(resSameRecConflict.json.conflict, true);
  assert.equal(resSameRecConflict.json.mode, 'delta');
  assert.equal(resSameRecConflict.json.revision, 4);

  // Device C (monitor still at rev 1) pulls incremental delta (?since=1) and receives BOTH txA (edited) & txB!
  const devCDelta = await api('/api/warehouse/state?compact=1&since=1', { token: tokenA });
  assert.equal(devCDelta.status, 200);
  assert.equal(devCDelta.json.changed, true);
  assert.equal(devCDelta.json.mode, 'delta');
  assert.equal(devCDelta.json.revision, 4);
  const devCNext = applyClientSnapshotDelta(devC.warehousesMeta, devC.warehouses, devCDelta.json.delta);
  const devCIds = (devCNext.warehouses.gp1.masuk as any[]).map((r) => r.id).sort();
  assert.deepEqual(devCIds, ['in_dev_a_1', 'in_dev_b_1']);
  assert.equal((devCNext.warehouses.gp1.masuk as any[]).find((r) => r.id === 'in_dev_a_1')?.ket, 'Edited by A');

  // STOCK LEDGER GUARD DURING AUTO-REBASE:
  // Opening stock at A01 is 100 + txA 25 = 125. Device A takes 120 (leaves 5) at rev 5;
  // Device B concurrently tries to take 10 from stale rev 4 -> auto-rebase runs checkLedger on lockedState -> 422!
  const outA = {
    id: 'out_dev_a_1',
    tgl: '2026-12-30',
    sku: 'SKU-001',
    barcode: '8990001',
    nama: 'Scarlett Body Lotion',
    lok: 'A01',
    qty: 120,
    n: 1,
    ket: 'Large outbound A',
  };
  const resOutA = await api('/api/warehouse/state', {
    method: 'PUT',
    token: tokenA,
    pinToken: superPinToken,
    body: {
      mode: 'delta',
      baseRevision: 4,
      clientMutationId: 'mut_out_a_120',
      delta: { warehouses: { gp1: { collections: { keluar: { upserts: [outA] } } } } },
    },
  });
  assert.equal(resOutA.status, 200);
  assert.equal(resOutA.json.revision, 5);

  const outBOver = { ...outA, id: 'out_dev_b_over', qty: 10, ket: 'Oversell attempt B' };
  const resOutBOver = await api('/api/warehouse/state', {
    method: 'PUT',
    token: tokenA,
    pinToken: superPinToken,
    body: {
      mode: 'delta',
      baseRevision: 4,
      clientMutationId: 'mut_out_b_oversell',
      delta: { warehouses: { gp1: { collections: { keluar: { upserts: [outBOver] } } } } },
    },
  });
  assert.equal(resOutBOver.status, 422);

  // Scenario 3: Server-side clientMutationId idempotency after simulated dropped ACK
  const txIdem = {
    id: 'in_idem_001',
    tgl: '2026-12-30',
    sku: 'SKU-001',
    barcode: '8990001',
    nama: 'Scarlett Body Lotion',
    lok: 'A01',
    qty: 12,
    n: 1,
    ket: 'Idempotent tx',
  };
  const firstSend = await api('/api/warehouse/state', {
    method: 'PUT',
    token: tokenA,
    pinToken: superPinToken,
    body: {
      mode: 'delta',
      baseRevision: 5,
      clientMutationId: 'mut_idempotency_key_999',
      delta: { warehouses: { gp1: { collections: { masuk: { upserts: [txIdem] } } } } },
    },
  });
  assert.equal(firstSend.status, 200);
  assert.equal(firstSend.json.revision, 6);

  // Another device commits Revision 7 before Device A retries the dropped ACK
  const txOther = { ...txIdem, id: 'in_other_rev7', qty: 7 };
  const rev7 = await api('/api/warehouse/state', {
    method: 'PUT',
    token: tokenA,
    pinToken: superPinToken,
    body: {
      mode: 'delta',
      baseRevision: 6,
      clientMutationId: 'mut_other_rev7_key',
      delta: { warehouses: { gp1: { collections: { masuk: { upserts: [txOther] } } } } },
    },
  });
  assert.equal(rev7.status, 200);
  assert.equal(rev7.json.revision, 7);

  // Device A retries EXACT SAME request (stale baseRevision 5, same clientMutationId) -> 200 idempotentReplay!
  const retryDroppedAck = await api('/api/warehouse/state', {
    method: 'PUT',
    token: tokenA,
    pinToken: superPinToken,
    body: {
      mode: 'delta',
      baseRevision: 5,
      clientMutationId: 'mut_idempotency_key_999',
      delta: { warehouses: { gp1: { collections: { masuk: { upserts: [txIdem] } } } } },
    },
  });
  assert.equal(retryDroppedAck.status, 200);
  assert.equal(retryDroppedAck.json.ok, true);
  assert.equal(retryDroppedAck.json.idempotentReplay, true);
  assert.equal(retryDroppedAck.json.revision, 6);
  assert.equal(retryDroppedAck.json.latestRevision, 7);

  // Verify final DB state has exactly 4 unique inbound rows (no duplicates!)
  const finalFull = await api('/api/warehouse/state', { token: tokenA, pinToken: superPinToken });
  assert.equal(finalFull.status, 200);
  assert.equal(finalFull.json.revision, 7);
  const finalIds = (finalFull.json.warehouses.gp1.masuk as any[]).map((r) => r.id).sort();
  assert.deepEqual(finalIds, ['in_dev_a_1', 'in_dev_b_1', 'in_idem_001', 'in_other_rev7']);

  // Verify ETag 304 conditional request returns 304 when unchanged
  const etag = finalFull.headers.get('etag');
  assert.ok(etag);
  const condRes = await fetch(`${baseUrl}/api/warehouse/state`, {
    headers: { 'X-App-Auth': tokenA, 'X-Pin-Token': superPinToken, 'If-None-Match': etag! },
  });
  assert.equal(condRes.status, 304);

  // Scenario 4: Offline device with expired/unrecognized revision (since=0) cleanly falls back to full snapshot recovery
  const fullRecovery = await api('/api/warehouse/state?compact=1&since=0', { token: tokenA, pinToken: superPinToken });
  assert.equal(fullRecovery.status, 200);
  assert.equal(fullRecovery.json.changed, true);
  assert.equal(fullRecovery.json.mode, 'full');
  assert.equal(fullRecovery.json.revision, 7);
  assert.deepEqual(
    (fullRecovery.json.warehouses.gp1.masuk as any[]).map((r) => r.id).sort(),
    ['in_dev_a_1', 'in_dev_b_1', 'in_idem_001', 'in_other_rev7']
  );

  // Scenario 5: Stockkeeper saves Barang Masuk when legacy master/opening/lokasi/suppliers lack metadata ->
  // reconcileMutationsAndAuditLogs MUST NOT mutate untouched collections/metaMaps -> 200 OK (ZERO phantom 403!)
  const skServerBase = (await api('/api/warehouse/state', { token: tokenA })).json;
  const skLocalBefore = structuredClone(skServerBase.warehouses.gp1);
  const skLocalAfter = structuredClone(skServerBase.warehouses.gp1);
  skLocalAfter.masuk.push({
    id: 'in_sk_clean_1',
    tgl: '2026-12-30',
    sku: 'SKU-001',
    barcode: '8990001',
    nama: 'Scarlett Body Lotion',
    lok: 'A02',
    qty: 5,
    n: 1,
    ket: 'Input Stockkeeper',
    by: 'Staff Lapangan',
  });
  reconcileMutationsAndAuditLogs('gp1', skLocalBefore, skLocalAfter, { actor: 'Staff Lapangan' });
  // Untouched legacy master, opening, lokasiMeta, supplierMeta must stay completely pristine!
  assert.deepEqual(skLocalAfter.master, skLocalBefore.master);
  assert.deepEqual(skLocalAfter.opening, skLocalBefore.opening);
  assert.deepEqual(skLocalAfter.lokasiMeta, skLocalBefore.lokasiMeta);
  assert.deepEqual(skLocalAfter.supplierMeta, skLocalBefore.supplierMeta);
  // Strip auditLogs like Stockkeeper push does and send delta as Stockkeeper (NO pinToken!)
  const skDelta = computeClientSnapshotDelta(
    { warehousesMeta: skServerBase.warehousesMeta, warehouses: { gp1: { ...skLocalBefore, auditLogs: [] } } },
    { warehousesMeta: skServerBase.warehousesMeta, warehouses: { gp1: { ...skLocalAfter, auditLogs: [] } } }
  );
  assert.deepEqual(Object.keys(skDelta?.warehouses?.gp1?.collections || {}), ['masuk']);
  assert.equal(skDelta?.warehouses?.gp1?.metaMaps, undefined);
  const skPushRes = await api('/api/warehouse/state', {
    method: 'PUT',
    token: tokenA,
    body: {
      mode: 'delta',
      baseRevision: skServerBase.revision,
      clientMutationId: 'mut_sk_clean_no_403',
      delta: skDelta,
    },
  });
  assert.equal(skPushRes.status, 200);
  assert.equal(skPushRes.json.revision, 8);
});

test('areDeltasDisjointForRebase enforces strict safety boundaries', () => {
  const dA = { warehouses: { gp1: { collections: { masuk: { upserts: [{ id: 'tx_1', qty: 5 }] } } } } };
  const dB = { warehouses: { gp1: { collections: { masuk: { upserts: [{ id: 'tx_2', qty: 8 }] } } } } };
  const dSame = { warehouses: { gp1: { collections: { masuk: { upserts: [{ id: 'tx_1', qty: 9 }] } } } } };
  const dOtherWh = { warehouses: { g_baru: { collections: { masuk: { upserts: [{ id: 'tx_1', qty: 9 }] } } } } };
  const dSj = { warehouses: { gp1: { collections: { inboundRegister: { upserts: [{ id: 'sj_1', qty: 5 }] } } } } };
  const dDcc = { warehouses: { gp1: { collections: { keluar: { upserts: [{ id: 'dcc_1', dccExpectedStock: 10, qty: 2, ket: 'Adjustment DCC 2026-12-30' }] } } } } };
  const dCutoff = { warehouses: { gp1: { scalars: { cutoff: '2026-12-01' } } } };
  const dMeta = { warehousesMeta: [{ id: 'gp1', nama: 'Renamed' }] };

  assert.equal(areDeltasDisjointForRebase(dA, dB), true);
  assert.equal(areDeltasDisjointForRebase(dA, dOtherWh), true);
  assert.equal(areDeltasDisjointForRebase(dA, dSame), false);
  assert.equal(areDeltasDisjointForRebase(dA, dSj), false);
  assert.equal(areDeltasDisjointForRebase(dA, dDcc), false);
  assert.equal(areDeltasDisjointForRebase(dA, dCutoff), false);
  assert.equal(areDeltasDisjointForRebase(dA, dMeta), false);
});

test('hasWarehouseLiveToken tracks configured unified live token cleanly', (t) => {
  const streams: any[] = [];
  class Stream extends EventTarget {
    readyState = 0;
    close() { this.readyState = 2; }
    constructor() { super(); streams.push(this); }
  }
  const win = new EventTarget();
  const doc = Object.assign(new EventTarget(), { hidden: false });
  const nav = { onLine: true };
  for (const [k, v] of Object.entries({ window: win, document: doc, navigator: nav, EventSource: Stream })) {
    const old = Object.getOwnPropertyDescriptor(globalThis, k);
    Object.defineProperty(globalThis, k, { value: v, configurable: true });
    t.after(() => {
      if (old) Object.defineProperty(globalThis, k, old);
      else Reflect.deleteProperty(globalThis, k);
    });
  }
  try {
    onWarehouseLiveRevision(() => {});
    assert.equal(hasWarehouseLiveToken(), false);
    setWarehouseLiveToken('pg-unified123');
    assert.equal(hasWarehouseLiveToken(), true);
    assert.equal(isWarehouseLiveConnected(), false); // still handshaking, yet token IS configured!
  } finally {
    onWarehouseLiveRevision(null);
    assert.equal(hasWarehouseLiveToken(), false);
  }
});

test('saveState & buildAuthHeaders never drop active Admin/Super Admin X-Pin-Token when pinToken arg is null/undefined', () => {
  const bridgeSrc = readFileSync('src/cloudBridge.ts', 'utf8');
  const start = bridgeSrc.indexOf('function buildAuthHeaders(');
  const end = bridgeSrc.indexOf('export function initCloudBridge(');
  assert.ok(start >= 0 && end > start);
  const fnCode = stripTypeScriptTypes(bridgeSrc.slice(start, end));
  const buildAuthHeaders = runInNewContext(
    `const pinTokenProvider = () => 'super-admin-pin-token.sig';\n${fnCode}\nbuildAuthHeaders`,
    {}
  );
  // Undefined or null pinToken MUST fall back to active pinTokenProvider()
  assert.equal(buildAuthHeaders('auth-tok', undefined)['X-Pin-Token'], 'super-admin-pin-token.sig');
  assert.equal(buildAuthHeaders('auth-tok', null)['X-Pin-Token'], 'super-admin-pin-token.sig');
  // Explicit token overrides provider
  assert.equal(buildAuthHeaders('auth-tok', 'explicit-pin.sig')['X-Pin-Token'], 'explicit-pin.sig');
  // Explicit empty string intentionally suppresses PIN header (e.g. /api/auth/status)
  assert.equal(buildAuthHeaders('auth-tok', '')['X-Pin-Token'], undefined);

  // Verify warehouseRegistry.ts never passes literal null as the 3rd arg to saveState
  const regSrc = readFileSync('src/app/core/warehouseRegistry.ts', 'utf8');
  assert.equal(/saveState\([\s\S]{0,120},\s*null\s*,/.test(regSrc), false);
});

test('Full Auto Sync 12-scenario suite: cloud Riwayat Penolakan (1200+ items), legacy archives, mixed valid/invalid, concurrent refresh, stale rev & RBAC', async (t) => {
  const prevCwd = process.cwd();
  const prevEnv = { ...process.env };
  const tmpDir = mkdtempSync(join(tmpdir(), 'sgp-full-auto-sync-'));

  process.chdir(tmpDir);
  delete process.env.DATABASE_URL;
  delete process.env.POSTGRES_URL;
  delete process.env.NEON_DATABASE_URL;
  delete process.env.POSTGRES_PRISMA_URL;
  delete process.env.DATABASE_URL_UNPOOLED;
  delete process.env.POSTGRES_URL_NON_POOLING;
  delete process.env.KV_REST_API_URL;
  delete process.env.UPSTASH_REDIS_REST_URL;
  process.env.PIN_SESSION_SECRET = 'test-full-auto-sync-archives-secret-0123456789abcdef';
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
    opts?: { method?: string; token?: string; pinToken?: string; body?: unknown; headers?: Record<string, string> }
  ) {
    const headers: Record<string, string> = { 'X-Requested-With': 'XMLHttpRequest', ...(opts?.headers || {}) };
    if (opts?.body !== undefined) headers['Content-Type'] = 'application/json';
    if (opts?.token) headers['X-App-Auth'] = opts.token;
    if (opts?.pinToken) headers['X-Pin-Token'] = opts.pinToken;
    const res = await fetch(`${baseUrl}${path}`, {
      method: opts?.method || 'GET',
      headers,
      body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const json = res.status === 304 ? {} : ((await res.json().catch(() => ({}))) as Record<string, any>);
    return { status: res.status, headers: res.headers, json };
  }

  // Unauthenticated access to /api/sync/archives MUST return 401
  assert.equal((await api('/api/sync/archives')).status, 401);

  // Login Device A (Super Admin), Device B (Admin), Device C (New Stockkeeper Device)
  const loginRes = await api('/api/auth/login', {
    method: 'POST',
    body: { email: 'admin@scarlett.test', password: 'Password123!', rememberDevice: true },
  });
  assert.equal(loginRes.status, 200);
  const authToken = String(loginRes.json.token);
  const superPin = String(
    (await api('/api/pin/verify', { method: 'POST', token: authToken, body: { targetRole: 'super_admin', pin: '9988' } })).json.token
  );
  const adminPin = String(
    (await api('/api/pin/verify', { method: 'POST', token: authToken, body: { targetRole: 'admin', pin: '1122' } })).json.token
  );

  // Seed initial warehouse state (using forceOverwrite so module-level memory cache from prior test starts clean)
  const seed = await api('/api/warehouse/state', {
    method: 'PUT',
    token: authToken,
    pinToken: superPin,
    body: {
      mode: 'full',
      baseRevision: 0,
      forceOverwrite: true,
      clientMutationId: 'mut_full_seed_1',
      warehousesMeta: [{ id: 'gp1', nama: 'Scarlett GP1', legacy: true }],
      warehouses: {
        gp1: {
          master: [{ sku: 'SKU-100', barcode: '899100', nama: 'Scarlett Serum 100ml' }],
          lokasi: ['A01', 'A02'],
          suppliers: ['PT SCARLETT'],
          opening: [{ lok: 'A01', sku: 'SKU-100', barcode: '899100', nama: 'Scarlett Serum 100ml', qty: 50 }],
          allstock: [],
          masuk: [],
          keluar: [],
          pindah: [],
          defect: [],
          batches: [],
          cycleCounts: [],
          inboundRegister: [],
          auditLogs: [],
          lokasiMeta: {},
          supplierMeta: {},
          cutoff: '2026-01-01',
          min: 5,
          mode: 'mut',
          cover: 7,
          expMonths: 7,
        },
      },
    },
  });
  assert.equal(seed.status, 200);
  const baseRev = Number(seed.json.revision);
  assert.ok(baseRev >= 1);

  // Scenario 1 & 2: Upload 1,200 Riwayat Penolakan + old-month historical archives in chunked batches (50 per batch)
  const sixMonthsAgoMs = Date.UTC(2026, 5, 15, 8, 30, 0);
  const TOTAL_ARCHIVES = 1200;
  for (let start = 0; start < TOTAL_ARCHIVES; start += 50) {
    const items = Array.from({ length: 50 }, (_, idx) => {
      const n = start + idx + 1;
      const isLegacy = n <= 300;
      return {
        id: `rej_legacy_${n}`,
        warehouseId: 'gp1',
        ownerEmail: 'admin@scarlett.test',
        ownerRole: n % 3 === 0 ? 'super_admin' : 'stockkeeper',
        kind: isLegacy ? 'manual_archive' : 'rejected',
        status: 'pending_review',
        reason: isLegacy ? `Arsip lama bulan Juni #${String(n).padStart(4, '0')}` : `Stok tidak cukup di A01|SKU-100 (kurang ${n} PCS)`,
        baseRevision: 1,
        serverRevision: 1,
        delta: {
          warehouses: {
            gp1: {
              collections: {
                keluar: {
                  upserts: [
                    {
                      id: `rej_tx_${n}`,
                      tgl: isLegacy ? '2026-06-15' : '2026-12-31',
                      sku: 'SKU-100',
                      nama: 'Scarlett Serum 100ml',
                      lok: 'A01',
                      qty: 999,
                    },
                  ],
                },
              },
            },
          },
        },
        createdAtMs: isLegacy ? sixMonthsAgoMs + n * 1000 : Date.now() - (TOTAL_ARCHIVES - n) * 1000,
      };
    });
    const batchRes = await api('/api/sync/archives/batch', {
      method: 'POST',
      token: authToken,
      pinToken: superPin,
      body: { items },
    });
    assert.equal(batchRes.status, 200);
    assert.equal(batchRes.json.inserted, 50);
  }

  // Idempotent retry of batch 1 MUST NOT duplicate any records (0 inserted, 50 skipped!)
  const retryBatch = await api('/api/sync/archives/batch', {
    method: 'POST',
    token: authToken,
    pinToken: superPin,
    body: {
      items: [
        {
          id: 'rej_legacy_1',
          warehouseId: 'gp1',
          ownerRole: 'stockkeeper',
          kind: 'manual_archive',
          status: 'pending_review',
          reason: 'Arsip lama bulan Juni #1',
          delta: { warehouses: { gp1: { collections: { keluar: { upserts: [{ id: 'rej_tx_1', qty: 999 }] } } } } },
        },
      ],
    },
  });
  assert.equal(retryBatch.status, 200);
  assert.equal(retryBatch.json.inserted, 0);
  assert.equal(retryBatch.json.skipped, 1);

  // Scenario 8: Brand new device login sees ALL 1,200 archives paginated + searchable + RBAC-scoped!
  const saPage1 = await api('/api/sync/archives?page=1&limit=25', { token: authToken, pinToken: superPin });
  assert.equal(saPage1.status, 200);
  assert.equal(saPage1.json.totalCount, TOTAL_ARCHIVES);
  assert.equal(saPage1.json.totalPages, 48);
  assert.equal(saPage1.json.items.length, 25);

  // Search finds old-month archive #0001 cleanly
  const searchOld = await api('/api/sync/archives?q=' + encodeURIComponent('Arsip lama bulan Juni #0001') + '&limit=10', {
    token: authToken,
    pinToken: superPin,
  });
  assert.equal(searchOld.status, 200);
  assert.equal(searchOld.json.totalItems, 1);
  assert.ok(searchOld.json.items.some((x: any) => x.id === 'rej_legacy_1'));

  // Stockkeeper only sees their own stockkeeper archives (800 of 1200, NOT the 400 super_admin archives!)
  const skSummary = await api('/api/sync/archives?summaryOnly=1', { token: authToken });
  assert.equal(skSummary.status, 200);
  assert.equal(skSummary.json.totalCount, 800);
  // ETag 304 check on archive summary
  const archEtag = skSummary.headers.get('etag');
  assert.ok(archEtag);
  const skSummary304 = await api('/api/sync/archives?summaryOnly=1', {
    token: authToken,
    headers: { 'If-None-Match': archEtag! },
  });
  assert.equal(skSummary304.status, 304);

  // Stockkeeper CANNOT PATCH a super_admin archive (403!), while Super Admin CAN mark it checked (preserves row!)
  const skPatchForbidden = await api('/api/sync/archives/rej_legacy_3', {
    method: 'PATCH',
    token: authToken,
    body: { status: 'checked' },
  });
  assert.equal(skPatchForbidden.status, 403);

  const saPatchOk = await api('/api/sync/archives/rej_legacy_3', {
    method: 'PATCH',
    token: authToken,
    pinToken: superPin,
    body: { status: 'checked' },
  });
  assert.equal(saPatchOk.status, 200);
  assert.equal(saPatchOk.json.item.status, 'checked');

  // Re-uploading the already-checked item as pending_review MUST NEVER downgrade status back to pending_review!
  const noDowngrade = await api('/api/sync/archives/batch', {
    method: 'POST',
    token: authToken,
    pinToken: superPin,
    body: {
      items: [
        {
          id: 'rej_legacy_3',
          warehouseId: 'gp1',
          ownerRole: 'super_admin',
          status: 'pending_review',
          reason: 'Should not downgrade',
          delta: { warehouses: { gp1: {} } },
        },
      ],
    },
  });
  assert.equal(noDowngrade.status, 200);
  assert.equal(noDowngrade.json.skipped, 1);

  // Scenario 3 & 10: Mixed valid + invalid batch (concurrent stock shortage) ->
  // Server rejects mixed batch with 422, client partitionRejected isolates invalid deduction to cloud archive
  // while valid inbound commits cleanly to PostgreSQL!
  const validInbound = {
    id: 'in_mixed_valid_1',
    tgl: '2026-12-31',
    sku: 'SKU-100',
    barcode: '899100',
    nama: 'Scarlett Serum 100ml',
    lok: 'A02',
    qty: 20,
    n: 1,
    ket: 'Valid masuk',
  };
  const invalidOutbound = {
    id: 'out_mixed_invalid_1',
    tgl: '2026-12-31',
    sku: 'SKU-100',
    barcode: '899100',
    nama: 'Scarlett Serum 100ml',
    lok: 'A01',
    qty: 999, // exceeds opening 50!
    n: 1,
    ket: 'Oversell keluar',
  };
  const mixedDelta = {
    warehouses: {
      gp1: {
        collections: {
          masuk: { upserts: [validInbound] },
          keluar: { upserts: [invalidOutbound] },
        },
      },
    },
  };
  const mixedRes = await api('/api/warehouse/state', {
    method: 'PUT',
    token: authToken,
    pinToken: adminPin,
    body: { mode: 'delta', baseRevision: baseRev, clientMutationId: 'mut_mixed_1', delta: mixedDelta },
  });
  assert.equal(mixedRes.status, 422);

  const snapRev1 = (await api('/api/warehouse/state', { token: authToken, pinToken: adminPin })).json;
  const split = partitionRejected(mixedDelta, snapRev1, snapRev1, mixedRes.json.error);
  assert.ok(split.retry?.warehouses?.gp1?.collections?.masuk?.upserts?.some((r: any) => r.id === 'in_mixed_valid_1'));
  assert.ok(split.rejected?.warehouses?.gp1?.collections?.keluar?.upserts?.some((r: any) => r.id === 'out_mixed_invalid_1'));

  // Persist isolated invalid row to cloud archive AND commit valid row in parallel (Scenario 11: archive grows while sync runs!)
  const [archivePut, validPut] = await Promise.all([
    api('/api/sync/archives/batch', {
      method: 'POST',
      token: authToken,
      pinToken: adminPin,
      body: {
        items: [
          {
            id: 'rej_mixed_invalid_1',
            warehouseId: 'gp1',
            ownerRole: 'admin',
            kind: 'rejected',
            status: 'pending_review',
            reason: mixedRes.json.error,
            baseRevision: baseRev,
            serverRevision: baseRev,
            delta: split.rejected,
          },
        ],
      },
    }),
    api('/api/warehouse/state', {
      method: 'PUT',
      token: authToken,
      pinToken: adminPin,
      body: { mode: 'delta', baseRevision: baseRev, clientMutationId: 'mut_mixed_valid_only', delta: split.retry },
    }),
  ]);
  assert.equal(archivePut.status, 200);
  assert.equal(validPut.status, 200);
  assert.equal(validPut.json.revision, baseRev + 1);

  // Scenario 12: 5 devices refresh concurrently -> all receive identical revision + 1201 archives with zero errors!
  const concurrentBoots = await Promise.all(
    Array.from({ length: 5 }, () =>
      Promise.all([
        api('/api/warehouse/state?compact=1', { token: authToken, pinToken: superPin }),
        api('/api/sync/archives?summaryOnly=1', { token: authToken, pinToken: superPin }),
        api('/api/sync/health', { token: authToken, pinToken: superPin }),
      ])
    )
  );
  for (const [stRes, archRes, healthRes] of concurrentBoots) {
    assert.equal(stRes.status, 200);
    assert.equal(stRes.json.revision, baseRev + 1);
    assert.equal(archRes.status, 200);
    assert.equal(archRes.json.totalCount, TOTAL_ARCHIVES + 1);
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.json.revision, baseRev + 1);
    assert.ok(healthRes.json.archivesRevision >= TOTAL_ARCHIVES + 1);
  }
});

test('reconcileBatches resolves concurrent g_mx9u03fg / batches conflicts without freezing sync', () => {
  const baseBatch = {
    id: 'bat_1',
    masukId: 'in_1',
    tglMasuk: '2026-12-30',
    lok: 'A01',
    barcode: '8990001',
    sku: 'SKU-001',
    nama: 'Body Lotion',
    batch: '',
    exp: '2027-08-31',
    qty: 100,
    status: 'AKTIF',
    ket: 'Dari Barang Masuk',
    by: 'Staff A',
    created_at: '30/12/2026 16:00:00',
    updated_at: '30/12/2026 16:00:00',
  };

  // Case A: Server timestamp drift (1 second later) vs local edit
  {
    const base = { warehousesMeta: [{ id: 'g_mx9u03fg', nama: 'Gudang Baru' }], warehouses: { g_mx9u03fg: { batches: [{ ...baseBatch }], masuk: [] } } };
    const local = { warehousesMeta: [{ id: 'g_mx9u03fg', nama: 'Gudang Baru' }], warehouses: { g_mx9u03fg: { batches: [{ ...baseBatch, lok: 'B02', updated_at: '30/12/2026 16:01:00' }], masuk: [] } } };
    const remote = { warehousesMeta: [{ id: 'g_mx9u03fg', nama: 'Gudang Baru' }], warehouses: { g_mx9u03fg: { batches: [{ ...baseBatch, created_at: '30/12/2026 16:00:01', updated_at: '30/12/2026 16:00:01' }], masuk: [] } } };
    reconcileBatches(base, local, remote);
    assert.equal(local.warehouses.g_mx9u03fg.batches[0].lok, 'B02');
    assert.equal(local.warehouses.g_mx9u03fg.batches[0].created_at, '30/12/2026 16:00:01');
    assert.deepEqual(computeClientSnapshotDelta(base, remote), {});
  }

  // Case B: Concurrent defect qty deductions (100 -> 95 locally, 100 -> 97 remotely => 92 combined)
  {
    const base = { warehousesMeta: [{ id: 'g_mx9u03fg', nama: 'Gudang Baru' }], warehouses: { g_mx9u03fg: { batches: [{ ...baseBatch }], masuk: [] } } };
    const local = { warehousesMeta: [{ id: 'g_mx9u03fg', nama: 'Gudang Baru' }], warehouses: { g_mx9u03fg: { batches: [{ ...baseBatch, qty: 95, updated_at: '30/12/2026 16:02:00' }], masuk: [] } } };
    const remote = { warehousesMeta: [{ id: 'g_mx9u03fg', nama: 'Gudang Baru' }], warehouses: { g_mx9u03fg: { batches: [{ ...baseBatch, qty: 97, updated_at: '30/12/2026 16:01:30' }], masuk: [] } } };
    reconcileBatches(base, local, remote);
    assert.equal(local.warehouses.g_mx9u03fg.batches[0].qty, 92);
    assert.equal(local.warehouses.g_mx9u03fg.batches[0].status, 'AKTIF');
    assert.deepEqual(computeClientSnapshotDelta(base, remote), {});
  }

  // Case C: Disjoint field edits (local changed lok, remote changed ket) -> both preserved!
  {
    const base = { warehousesMeta: [{ id: 'g_mx9u03fg', nama: 'Gudang Baru' }], warehouses: { g_mx9u03fg: { batches: [{ ...baseBatch }], masuk: [] } } };
    const local = { warehousesMeta: [{ id: 'g_mx9u03fg', nama: 'Gudang Baru' }], warehouses: { g_mx9u03fg: { batches: [{ ...baseBatch, lok: 'C03', updated_at: '30/12/2026 16:03:00' }], masuk: [] } } };
    const remote = { warehousesMeta: [{ id: 'g_mx9u03fg', nama: 'Gudang Baru' }], warehouses: { g_mx9u03fg: { batches: [{ ...baseBatch, ket: 'Catatan Admin', updated_at: '30/12/2026 16:02:30' }], masuk: [] } } };
    reconcileBatches(base, local, remote);
    assert.equal(local.warehouses.g_mx9u03fg.batches[0].lok, 'C03');
    assert.equal(local.warehouses.g_mx9u03fg.batches[0].ket, 'Catatan Admin');
    assert.deepEqual(computeClientSnapshotDelta(base, remote), {});
  }

  // Case D: Local no-op timestamp touch vs remote real edit -> remote wins cleanly
  {
    const base = { warehousesMeta: [{ id: 'g_mx9u03fg', nama: 'Gudang Baru' }], warehouses: { g_mx9u03fg: { batches: [{ ...baseBatch }], masuk: [] } } };
    const local = { warehousesMeta: [{ id: 'g_mx9u03fg', nama: 'Gudang Baru' }], warehouses: { g_mx9u03fg: { batches: [{ ...baseBatch, updated_at: '30/12/2026 16:04:00' }], masuk: [] } } };
    const remote = { warehousesMeta: [{ id: 'g_mx9u03fg', nama: 'Gudang Baru' }], warehouses: { g_mx9u03fg: { batches: [{ ...baseBatch, status: 'HABIS', qty: 0, updated_at: '30/12/2026 16:03:50' }], masuk: [] } } };
    reconcileBatches(base, local, remote);
    assert.equal(local.warehouses.g_mx9u03fg.batches[0].status, 'HABIS');
    assert.equal(local.warehouses.g_mx9u03fg.batches[0].qty, 0);
    assert.deepEqual(computeClientSnapshotDelta(base, remote), {});
  }

  // Case E: partitionRejected carries companion new batch row together with its new masuk row
  {
    const newMasuk = { id: 'in_new', sku: 'SKU-001', lok: 'A01', qty: 10, tgl: '2026-12-30', exp: '2027-09-01' };
    const newBatch = { ...baseBatch, id: 'bat_new', masukId: 'in_new', qty: 10, exp: '2027-09-01' };
    const delta = {
      warehouses: {
        g_mx9u03fg: {
          collections: {
            masuk: { upserts: [newMasuk] },
            batches: { upserts: [newBatch] },
          },
        },
      },
    };
    const empty = { warehouses: { g_mx9u03fg: { masuk: [], batches: [] } } };
    const res = partitionRejected(delta, empty, empty, 'Perubahan bersamaan di g_mx9u03fg / batches');
    assert.deepEqual(res.retry.warehouses.g_mx9u03fg.collections.masuk.upserts, [newMasuk]);
    assert.deepEqual(res.retry.warehouses.g_mx9u03fg.collections.batches.upserts, [newBatch]);
    assert.equal(res.rejected, null);
  }

  // Case F: reconcileMetadataDrift eliminates server timestamp skew on inboundRegister / defect / master
  {
    const sjBase = { id: 'sj_1', noDoc: 'SJ-001', sku: 'SKU-001', qty: 50, created_at: '30/12/2026 16:00:00', updated_at: '30/12/2026 16:00:00' };
    const base = { warehousesMeta: [{ id: 'g_mx9u03fg', nama: 'Gudang Baru' }], warehouses: { g_mx9u03fg: { inboundRegister: [{ ...sjBase }] } } };
    const local = { warehousesMeta: [{ id: 'g_mx9u03fg', nama: 'Gudang Baru' }], warehouses: { g_mx9u03fg: { inboundRegister: [{ ...sjBase, qty: 60, updated_at: '30/12/2026 16:05:00' }] } } };
    const remote = { warehousesMeta: [{ id: 'g_mx9u03fg', nama: 'Gudang Baru' }], warehouses: { g_mx9u03fg: { inboundRegister: [{ ...sjBase, created_at: '30/12/2026 16:00:01', updated_at: '30/12/2026 16:00:01' }] } } };
    reconcileMetadataDrift(base, local, remote);
    assert.equal(local.warehouses.g_mx9u03fg.inboundRegister[0].qty, 60);
    assert.equal(local.warehouses.g_mx9u03fg.inboundRegister[0].created_at, '30/12/2026 16:00:01');
    assert.deepEqual(computeClientSnapshotDelta(base, remote), {});
  }
});

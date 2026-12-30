import 'dotenv/config';
import os from 'node:os';
import { ScarlettWorkerApiClient } from './apiClient.js';
import { runAnchantoPlaywrightJob, runInteractiveSuperAdminLogin } from './anchantoBot.js';

const WORKER_VERSION = '1.1.3-wms';
const PLAYWRIGHT_VERSION = '1.52.0';

const baseUrl = String(process.env.SCARLETT_API_BASE_URL || '').trim();
const token = String(process.env.ANCHANTO_WORKER_TOKEN || '').trim();
const workerId = String(process.env.WORKER_ID || `worker-${os.hostname()}`).trim();
const pollIntervalMs = Math.max(3000, Number(process.env.POLL_INTERVAL_MS || 10_000));
const heartbeatIntervalMs = Math.max(10_000, Number(process.env.HEARTBEAT_INTERVAL_MS || 30_000));
const batchSize = Math.min(2000, Math.max(50, Number(process.env.BATCH_SIZE || 500)));
const headless = String(process.env.PLAYWRIGHT_HEADLESS || 'true').toLowerCase() !== 'false';

if (!baseUrl || !token) {
  console.error('ERROR: SCARLETT_API_BASE_URL dan ANCHANTO_WORKER_TOKEN wajib diatur di environment.');
  process.exit(1);
}

const api = new ScarlettWorkerApiClient({ baseUrl, token, workerId });
const args = new Set(process.argv.slice(2));
const runOnce = args.has('--once');
const interactiveLogin = args.has('--interactive-login');

const shutdown = new AbortController();
let currentJobId = '';

process.on('SIGTERM', () => {
  console.log('[worker] Menerima SIGTERM — menghentikan pengambilan job baru dan menyelesaikan job aktif...');
  shutdown.abort();
});
process.on('SIGINT', () => {
  console.log('[worker] Menerima SIGINT — shutdown gracefully...');
  shutdown.abort();
});

async function sleep(ms: number): Promise<void> {
  if (shutdown.signal.aborted) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    shutdown.signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true }
    );
  });
}

async function sendHeartbeatSafe(status: 'IDLE' | 'BUSY' | 'PAUSED'): Promise<void> {
  try {
    await api.sendHeartbeat({
      hostname: os.hostname(),
      version: WORKER_VERSION,
      playwrightVersion: PLAYWRIGHT_VERSION,
      status,
      currentJobId,
      meta: { platform: os.platform(), arch: os.arch(), headless },
    });
  } catch (err) {
    console.warn('[worker] Heartbeat gagal:', err instanceof Error ? err.message : String(err));
  }
}

async function executeClaimedJob(): Promise<boolean> {
  const claimed = await api.claimNextJob();
  if (!claimed) return false;

  currentJobId = claimed.job.id;
  const startedAt = Date.now();
  console.log(`[worker] Menjalankan job ${claimed.job.id} (${claimed.job.jobType}, scope=${claimed.job.warehouseScope})`);
  await sendHeartbeatSafe('BUSY');

  try {
    if (interactiveLogin) {
      const storageStateJson = await runInteractiveSuperAdminLogin(claimed.credentials.portalUrl);
      await api.persistSession(claimed.job.id, storageStateJson, claimed.credentials.username);
      await api.completeJob(claimed.job.id, {
        snapshotId: claimed.job.snapshotId,
        warehousesCaptured: [],
        durationMs: Date.now() - startedAt,
        message: 'Session Anchanto berhasil disimpan melalui Interactive Login resmi Super Admin.',
      });
      console.log(`[worker] Interactive login sukses untuk job ${claimed.job.id}`);
      return true;
    }

    const outcome = await runAnchantoPlaywrightJob(claimed, {
      headless,
      batchSize,
      onSessionReady: async (storageStateJson) => {
        await api.persistSession(claimed.job.id, storageStateJson, claimed.credentials.username);
      },
      onBatchReady: async (batchIdx, items) => {
        const res = await api.uploadBatch(claimed.job.id, claimed.job.snapshotId, batchIdx, items);
        console.log(`[worker] Batch #${batchIdx} terkirim (${res.upserted} SKU ter-upsert)`);
      },
    });

    const durationMs = Date.now() - startedAt;
    if (outcome.ok) {
      console.log(`[worker] Job ${claimed.job.id} SELESAI (${outcome.totalItemsUploaded} baris dalam ${durationMs}ms): ${outcome.message}`);
      await api.completeJob(claimed.job.id, {
        snapshotId: claimed.job.snapshotId,
        warehousesCaptured: outcome.warehousesCaptured,
        durationMs,
        message: outcome.message,
      });
    } else {
      console.warn(`[worker] Job ${claimed.job.id} GAGAL/PAUSE [${outcome.errorCode}]: ${outcome.errorMessage}`);
      await api.failJob(claimed.job.id, {
        errorCode: outcome.errorCode,
        errorMessage: outcome.errorMessage,
        interventionReason: outcome.interventionReason || '',
        retryable: outcome.retryable,
        durationMs,
      });
    }
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const msg = err instanceof Error ? err.message : String(err);
    await api
      .failJob(claimed.job.id, {
        errorCode: 'UNHANDLED_WORKER_ERROR',
        errorMessage: msg.slice(0, 800),
        retryable: true,
        durationMs,
      })
      .catch(() => undefined);
    console.error(`[worker] Error tak terduga pada job ${claimed.job.id}:`, msg);
  } finally {
    currentJobId = '';
    await sendHeartbeatSafe('IDLE');
  }
  return true;
}

async function main(): Promise<void> {
  console.log(`[worker] Scarlett Anchanto Playwright Worker v${WORKER_VERSION} aktif (id=${workerId})`);
  await sendHeartbeatSafe('IDLE');

  if (interactiveLogin) {
    console.log('[worker] Mode --interactive-login: pastikan Anda sudah menekan "Reconnect Session" atau "Test Connection" di UI Super Admin.');
    const ran = await executeClaimedJob();
    if (!ran) {
      console.log('[worker] Belum ada job aktif. Klik "Reconnect Session" di halaman Anchanto Connection lalu jalankan ulang.');
    }
    return;
  }

  let lastHb = Date.now();
  while (!shutdown.signal.aborted) {
    try {
      if (Date.now() - lastHb >= heartbeatIntervalMs) {
        await sendHeartbeatSafe(currentJobId ? 'BUSY' : 'IDLE');
        lastHb = Date.now();
      }
      const processed = await executeClaimedJob();
      if (runOnce) break;
      if (!processed) {
        await sleep(pollIntervalMs);
      }
    } catch (err) {
      console.error('[worker] Loop error:', err instanceof Error ? err.message : String(err));
      if (runOnce) break;
      await sleep(Math.min(60_000, pollIntervalMs * 2));
    }
  }

  console.log('[worker] Shutdown bersih selesai.');
  process.exit(0);
}

void main();

import zlib from 'node:zlib';

export interface ClaimedJobPayload {
  job: {
    id: string;
    jobType: 'TEST_CONNECTION' | 'RECONNECT_SESSION' | 'SYNC_NOW' | 'SCHEDULED_SYNC';
    warehouseScope: string;
    quantityType: 'on_hand' | 'available' | 'reserved' | 'inbound';
    snapshotId: string | null;
    attempt: number;
    maxAttempts: number;
    timeoutSeconds: number;
  };
  credentials: {
    portalUrl: string;
    portalType: 'oms' | 'wms' | 'custom';
    username: string;
    password: string;
    storageStateJson: string | null;
  };
  warehouseMappings: Array<{
    anchantoWarehouse: string;
    scarlettWarehouseId: string;
    scarlettWarehouseName: string;
    enabled: boolean;
  }>;
  selectorOverrides: Record<string, string>;
}

export interface CapturedAnchantoRow {
  sku: string;
  productName: string;
  warehouse: string;
  onHandStock: number | null;
  availableStock: number | null;
  reservedStock: number | null;
  inboundStock: number | null;
  lastUpdated: string;
}

export class ScarlettWorkerApiClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly workerId: string;

  constructor(opts: { baseUrl: string; token: string; workerId: string }) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.token = opts.token.trim();
    this.workerId = opts.workerId.trim();
  }

  private async postJson<T>(path: string, body: Record<string, unknown>, retries = 2): Promise<T> {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const res = await fetch(`${this.baseUrl}${path}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.token}`,
            'X-Anchanto-Worker-Token': this.token,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(30_000),
        });
        const text = await res.text();
        let json: any = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {
          json = null;
        }
        if (!res.ok) {
          const msg = json?.error || `HTTP ${res.status}: ${text.slice(0, 200)}`;
          // Do not retry 4xx auth/validation errors
          if (res.status >= 400 && res.status < 500) {
            throw new Error(msg);
          }
          throw new Error(msg);
        }
        return json as T;
      } catch (err) {
        lastErr = err;
        if (attempt < retries) {
          await new Promise((r) => setTimeout(r, 1000 * Math.pow(2, attempt)));
        }
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  async sendHeartbeat(params: {
    hostname: string;
    version: string;
    playwrightVersion: string;
    status: 'IDLE' | 'BUSY' | 'PAUSED';
    currentJobId?: string;
    meta?: Record<string, unknown>;
  }): Promise<{ ok: boolean; scheduledJobId: string | null }> {
    return this.postJson('/api/anchanto/worker/heartbeat', {
      workerId: this.workerId,
      hostname: params.hostname,
      version: params.version,
      playwrightVersion: params.playwrightVersion,
      status: params.status,
      currentJobId: params.currentJobId || '',
      meta: params.meta || {},
    });
  }

  async claimNextJob(): Promise<ClaimedJobPayload | null> {
    const res = await this.postJson<{ ok: boolean; claimed: ClaimedJobPayload | null }>(
      '/api/anchanto/worker/jobs/claim',
      { workerId: this.workerId },
      1
    );
    return res.claimed || null;
  }

  async persistSession(jobId: string, storageStateJson: string, authenticatedAs?: string): Promise<void> {
    await this.postJson(`/api/anchanto/worker/jobs/${encodeURIComponent(jobId)}/session`, {
      workerId: this.workerId,
      storageStateJson,
      authenticatedAs: authenticatedAs || '',
    });
  }

  async uploadBatch(jobId: string, snapshotId: string | null, batchIndex: number, items: CapturedAnchantoRow[]): Promise<{ upserted: number }> {
    // Compress payload with gzip to minimize Vercel Fast Data Transfer & payload size
    const compressed = zlib.gzipSync(Buffer.from(JSON.stringify(items), 'utf8')).toString('base64');
    return this.postJson(`/api/anchanto/worker/jobs/${encodeURIComponent(jobId)}/batch`, {
      workerId: this.workerId,
      snapshotId: snapshotId || undefined,
      batchIndex,
      itemsGzipBase64: compressed,
    });
  }

  async completeJob(jobId: string, params: {
    snapshotId: string | null;
    warehousesCaptured: string[];
    durationMs: number;
    message?: string;
  }): Promise<void> {
    await this.postJson(`/api/anchanto/worker/jobs/${encodeURIComponent(jobId)}/complete`, {
      workerId: this.workerId,
      snapshotId: params.snapshotId || undefined,
      warehousesCaptured: params.warehousesCaptured,
      durationMs: params.durationMs,
      message: params.message || '',
    });
  }

  async failJob(jobId: string, params: {
    errorCode: string;
    errorMessage: string;
    interventionReason?: '' | 'OTP_REQUIRED' | 'MFA_REQUIRED' | 'CAPTCHA_REQUIRED';
    retryable?: boolean;
    durationMs?: number;
  }): Promise<void> {
    await this.postJson(`/api/anchanto/worker/jobs/${encodeURIComponent(jobId)}/fail`, {
      workerId: this.workerId,
      errorCode: params.errorCode,
      errorMessage: params.errorMessage,
      interventionReason: params.interventionReason || '',
      retryable: Boolean(params.retryable),
      durationMs: params.durationMs,
    });
  }
}

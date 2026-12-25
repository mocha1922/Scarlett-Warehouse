let revisionChannel = '';
let pendingCheck: Promise<number | null> | null = null;
let nextAllowedCheck = 0;
let busyDelayMs = 0;
let latestOvertimeRevision = 0;

const REVISION_CACHE_KEY = 'scarlett-revision-hint';
// Align cross-tab reuse window with Vercel CDN s-maxage=10 so multiple tabs share 1 edge-cached lookup.
const REVISION_CACHE_MS = 10000;
const REVISION_BC_NAME = 'scarlett:rev-poll:v1';

const warehouseListeners = new Set<(revision: number) => void>();
const overtimeListeners = new Set<(revision: number) => void>();
let revBroadcast: BroadcastChannel | null = null;

function ensureRevBroadcast(): BroadcastChannel | null {
  if (revBroadcast || typeof BroadcastChannel === 'undefined') return revBroadcast;
  try {
    revBroadcast = new BroadcastChannel(REVISION_BC_NAME);
    revBroadcast.onmessage = (ev) => {
      const msg = ev.data as { channel?: string; revision?: number; overtimeRevision?: number; at?: number } | null;
      if (!msg || typeof msg !== 'object') return;
      if (msg.channel && revisionChannel && msg.channel !== revisionChannel) return;
      if (Number.isSafeInteger(msg.revision) && (msg.revision as number) >= 0) {
        const rev = msg.revision as number;
        for (const cb of warehouseListeners) {
          try { cb(rev); } catch { /* ignore */ }
        }
      }
      if (Number.isSafeInteger(msg.overtimeRevision) && (msg.overtimeRevision as number) > latestOvertimeRevision) {
        latestOvertimeRevision = msg.overtimeRevision as number;
        for (const cb of overtimeListeners) {
          try { cb(latestOvertimeRevision); } catch { /* ignore */ }
        }
      }
    };
  } catch {
    revBroadcast = null;
  }
  return revBroadcast;
}

function publishRevisionSample(channel: string, revision: number, overtimeRevision?: number): void {
  const otRev =
    typeof overtimeRevision === 'number' && Number.isSafeInteger(overtimeRevision) && overtimeRevision >= 0
      ? overtimeRevision
      : latestOvertimeRevision;
  if (otRev > latestOvertimeRevision) {
    latestOvertimeRevision = otRev;
    for (const cb of overtimeListeners) {
      try { cb(latestOvertimeRevision); } catch { /* ignore */ }
    }
  }
  const at = Date.now();
  try {
    localStorage.setItem(
      REVISION_CACHE_KEY,
      JSON.stringify({ channel, revision, overtimeRevision: otRev, at })
    );
  } catch {
    /* Storage may be disabled. */
  }
  try {
    ensureRevBroadcast()?.postMessage({ channel, revision, overtimeRevision: otRev, at });
  } catch {
    /* BroadcastChannel optional */
  }
}

export function broadcastLocalWarehouseRevision(revision: number): void {
  if (!Number.isSafeInteger(revision) || revision <= 0) return;
  publishRevisionSample(revisionChannel, revision, latestOvertimeRevision);
}

export function broadcastLocalOvertimeRevision(overtimeRevision: number): void {
  if (!Number.isSafeInteger(overtimeRevision) || overtimeRevision <= 0) return;
  if (overtimeRevision > latestOvertimeRevision) latestOvertimeRevision = overtimeRevision;
  try {
    ensureRevBroadcast()?.postMessage({ channel: revisionChannel, overtimeRevision, at: Date.now() });
  } catch { /* ignore */ }
}

export function subscribeSharedWarehouseRevision(cb: (revision: number) => void): () => void {
  ensureRevBroadcast();
  warehouseListeners.add(cb);
  return () => { warehouseListeners.delete(cb); };
}

export function subscribeSharedOvertimeRevision(cb: (revision: number) => void): () => void {
  ensureRevBroadcast();
  overtimeListeners.add(cb);
  return () => { overtimeListeners.delete(cb); };
}

export function getLatestOvertimeRevision(): number {
  return latestOvertimeRevision;
}

export function setRevisionChannel(channel: string | null) {
  const next = channel && /^[a-f0-9]{64}$/.test(channel) ? channel : '';
  if (next === revisionChannel) return;
  revisionChannel = next;
  pendingCheck = null;
  busyDelayMs = 0;
  nextAllowedCheck = 0;
  if (next) ensureRevBroadcast();
}
export function hasRevisionChannel() { return Boolean(revisionChannel); }

function readRevisionHint(channel: string): { revision: number; overtimeRevision: number } | null {
  try {
    const entry = JSON.parse(localStorage.getItem(REVISION_CACHE_KEY) || 'null');
    const age = Date.now() - Number(entry?.at);
    if (
      entry?.channel === channel &&
      age >= 0 &&
      age < REVISION_CACHE_MS &&
      Number.isSafeInteger(entry.revision) &&
      entry.revision >= 0
    ) {
      const ot = Number.isSafeInteger(entry.overtimeRevision) && entry.overtimeRevision >= 0 ? entry.overtimeRevision : 0;
      if (ot > latestOvertimeRevision) {
        latestOvertimeRevision = ot;
        for (const cb of overtimeListeners) {
          try { cb(latestOvertimeRevision); } catch { /* ignore */ }
        }
      }
      return { revision: entry.revision, overtimeRevision: ot };
    }
  } catch { /* Storage may be disabled. */ }
  return null;
}

async function fetchRevision(channel: string): Promise<number | null> {
  try {
    const response = await fetch('/api/warehouse/revision/' + channel, { credentials: 'omit', signal: AbortSignal.timeout(8000) });
    if (channel !== revisionChannel) return null;
    if (response.ok) {
      const body = await response.json();
      const revision = Number(body?.revision);
      const overtimeRevision =
        body?.overtimeRevision !== undefined && Number.isSafeInteger(Number(body.overtimeRevision))
          ? Number(body.overtimeRevision)
          : undefined;
      if (channel !== revisionChannel) return null;
      if (Number.isSafeInteger(revision) && revision >= 0) {
        busyDelayMs = 0;
        nextAllowedCheck = 0;
        publishRevisionSample(channel, revision, overtimeRevision);
        return revision;
      }
    }
    if (response.status === 429 || response.status >= 500) {
      busyDelayMs = busyDelayMs ? Math.min(120000, busyDelayMs * 2) : 15000;
      const retryAfter = response.headers.get('Retry-After');
      const seconds = retryAfter !== null ? Number(retryAfter) : NaN;
      const advisedDelay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter || '') - Date.now();
      nextAllowedCheck = Date.now() + Math.max(busyDelayMs, Number.isFinite(advisedDelay) ? advisedDelay : 0) +
        Math.round(Math.random() * 3000);
      return null;
    }
  } catch { /* Recover through the normal authenticated sync. */ }
  if (channel === revisionChannel) setRevisionChannel(null);
  return null;
}

export async function checkWarehouseRevision(current: number): Promise<boolean> {
  if (!revisionChannel) return true;
  if (Date.now() < nextAllowedCheck) return false;
  const channel = revisionChannel;
  const hinted = readRevisionHint(channel);
  if (hinted !== null) return hinted.revision > current;
  if (!pendingCheck) {
    const request = fetchRevision(channel);
    pendingCheck = request;
    void request.finally(() => { if (pendingCheck === request) pendingCheck = null; });
  }
  const revision = await pendingCheck;
  if (channel !== revisionChannel) return !revisionChannel;
  return revision !== null && revision > current;
}

let revisionChannel = '';
let pendingCheck: Promise<number | null> | null = null;
let nextAllowedCheck = 0;
let busyDelayMs = 0;
const REVISION_CACHE_KEY = 'scarlett-revision-hint';
const REVISION_CACHE_MS = 5000;

export function setRevisionChannel(channel: string | null) {
  const next = channel && /^[a-f0-9]{64}$/.test(channel) ? channel : '';
  if (next === revisionChannel) return;
  revisionChannel = next;
  pendingCheck = null;
  busyDelayMs = 0;
  nextAllowedCheck = 0;
}
export function hasRevisionChannel() { return Boolean(revisionChannel); }

function readRevisionHint(channel: string): number | null {
  try {
    const entry = JSON.parse(localStorage.getItem(REVISION_CACHE_KEY) || 'null');
    const age = Date.now() - Number(entry?.at);
    if (entry?.channel === channel && age >= 0 && age < REVISION_CACHE_MS &&
        Number.isSafeInteger(entry.revision) && entry.revision >= 0) return entry.revision;
  } catch { /* Storage may be disabled. */ }
  return null;
}

async function fetchRevision(channel: string): Promise<number | null> {
  try {
    const response = await fetch('/api/warehouse/revision/' + channel, { credentials: 'omit', signal: AbortSignal.timeout(8000) });
    if (channel !== revisionChannel) return null;
    if (response.ok) {
      const { revision } = await response.json();
      if (channel !== revisionChannel) return null;
      if (Number.isSafeInteger(revision) && revision >= 0) {
        busyDelayMs = 0;
        nextAllowedCheck = 0;
        try {
          localStorage.setItem(REVISION_CACHE_KEY, JSON.stringify({channel, revision, at:Date.now()}));
        } catch { /* The network result is still usable. */ }
        return revision;
      }
    }
    if (response.status === 429 || response.status === 503) {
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
  if (hinted !== null) return hinted > current;
  if (!pendingCheck) {
    const request = fetchRevision(channel);
    pendingCheck = request;
    void request.finally(() => { if (pendingCheck === request) pendingCheck = null; });
  }
  const revision = await pendingCheck;
  if (channel !== revisionChannel) return !revisionChannel;
  return revision !== null && revision > current;
}

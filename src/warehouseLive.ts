import {shareRevisionStream} from './liveTabs.ts';
import {
  broadcastLocalAnchantoRevision,
  broadcastLocalArchivesRevision,
  broadcastLocalOvertimeRevision,
} from './warehouseRevision.ts';

export type WarehouseLiveConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';
export interface DomainSyncEventDetail {
  domain: 'overtime' | 'workforce' | 'anchanto' | 'sync_archives' | 'cycle_count';
  revision: number;
  at?: number;
}

const VALID_DOMAINS = new Set<string>(['overtime', 'workforce', 'anchanto', 'sync_archives', 'cycle_count']);

const DOMAIN_BC_NAME = 'scarlett:domain-live:v1';
let shared:ReturnType<typeof shareRevisionStream>=null;
let following=false;
let streamRevision:number|null=null;
const CHANNEL = 'scarlett:warehouse-revision';
let liveToken = '';
let source: EventSource | null = null;
let onRevision: ((revision: number) => void) | null = null;
let retry: ReturnType<typeof setTimeout> | undefined;
let delay = 5000;
let confirmed = false;
let liveState: WarehouseLiveConnectionState = 'disconnected';
let onStatus: (() => void) | undefined;
let watchdog: ReturnType<typeof setTimeout> | undefined;
let domainChannel: BroadcastChannel | null = null;

function emitLiveStatus() {
  onStatus?.();
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    try {
      window.dispatchEvent(
        new CustomEvent('scarlett:live-status', {
          detail: {
            connected: isWarehouseLiveConnected(),
            state: getWarehouseLiveState(),
            hasToken: Boolean(liveToken),
          },
        })
      );
    } catch { /* ignore */ }
  }
}

function setLiveState(next: WarehouseLiveConnectionState) {
  if (liveState === next) return;
  liveState = next;
  emitLiveStatus();
}

function dispatchDomainSyncEvent(detail: DomainSyncEventDetail) {
  if (!detail || typeof detail !== 'object') return;
  const rev = Number(detail.revision);
  if (!Number.isFinite(rev) || rev <= 0) return;
  if (detail.domain === 'overtime' || detail.domain === 'workforce') {
    broadcastLocalOvertimeRevision(rev);
  } else if (detail.domain === 'anchanto') {
    broadcastLocalAnchantoRevision(rev);
  } else if (detail.domain === 'sync_archives') {
    broadcastLocalArchivesRevision(rev);
  }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    try {
      window.dispatchEvent(new CustomEvent('scarlett:domain-sync', { detail: { ...detail, revision: rev } }));
    } catch { /* ignore */ }
  }
}

function ensureDomainChannel() {
  if (domainChannel || typeof BroadcastChannel !== 'function') return;
  try {
    domainChannel = new BroadcastChannel(DOMAIN_BC_NAME);
    (domainChannel as unknown as { unref?: () => void }).unref?.();
    domainChannel.onmessage = (ev) => {
      const msg = ev.data as DomainSyncEventDetail | null;
      if (!msg || typeof msg !== 'object') return;
      if (!VALID_DOMAINS.has(String(msg.domain))) return;
      dispatchDomainSyncEvent(msg);
    };
  } catch {
    domainChannel = null;
  }
}

function closeDomainChannel() {
  try { domainChannel?.close(); } catch { /* ignore */ }
  domainChannel = null;
}

export function hasWarehouseLiveToken(): boolean {
  return Boolean(liveToken);
}

export function isWarehouseLiveConnected(): boolean {
  return following || (confirmed && source?.readyState === 1);
}

export function getWarehouseLiveState(): WarehouseLiveConnectionState {
  if (isWarehouseLiveConnected()) return 'connected';
  return liveState;
}

function closeStream(nextState: WarehouseLiveConnectionState = 'disconnected') {
  clearTimeout(watchdog);
  clearTimeout(retry);
  retry = undefined;
  source?.close();
  source = null;
  streamRevision=null;
  shared?.publish(null);
  const wasConfirmed = confirmed;
  confirmed = false;
  if (liveState !== nextState) {
    liveState = nextState;
    emitLiveStatus();
  } else if (wasConfirmed) {
    emitLiveStatus();
  }
}

function connect() {
  if (!onRevision || !liveToken || source || retry || document.hidden ||
      navigator.onLine === false || typeof EventSource === 'undefined') return;
  setLiveState(liveState === 'reconnecting' ? 'reconnecting' : 'connecting');
  const url = liveToken.startsWith('pg-')
    ? '/api/warehouse/live/' + encodeURIComponent(liveToken.slice(3))
    : 'https://main.realtime.ably.net/sse?' + new URLSearchParams({
        channel: CHANNEL, v: '1.2', accessToken: liveToken, enveloped: 'false', rewind: '1',
      });
  const stream = new EventSource(url);
  source = stream;
  const reconnect = (wait: number) => {
    if (stream !== source) return;
    closeStream('reconnecting');
    retry = setTimeout(() => {
      retry = undefined;
      connect();
    }, wait);
  };
  stream.addEventListener('renew', () => reconnect(0));
  stream.onerror = () => {
    if (source !== stream) return;
    reconnect(delay + Math.random() * 1500);
    delay = Math.min(120000, delay * 2);
  };
  function armWatchdog() {
    if (source !== stream || !liveToken.startsWith('pg-')) return;
    clearTimeout(watchdog);
    watchdog = setTimeout(() => {
      reconnect(delay + Math.random() * 1500);
      delay = Math.min(120000, delay * 2);
    }, 55000);
  }
  armWatchdog();
  stream.addEventListener('heartbeat', () => {
    if(source!==stream) return;
    armWatchdog();
    shared?.publish(streamRevision);
  });
  stream.addEventListener('domain', (ev) => {
    if (source !== stream) return;
    armWatchdog();
    try {
      const raw = (ev as MessageEvent).data;
      const parsed = typeof raw === 'string' ? (JSON.parse(raw) as DomainSyncEventDetail) : null;
      if (!parsed || !VALID_DOMAINS.has(String(parsed.domain))) return;
      dispatchDomainSyncEvent(parsed);
      try { domainChannel?.postMessage(parsed); } catch { /* ignore */ }
    } catch { /* ignore malformed domain notification */ }
  });
  stream.onmessage = event => {
    if (source !== stream || !/^\d+$/.test(event.data)) return;
    const revision = Number(event.data);
    if (!Number.isSafeInteger(revision)) return;
    armWatchdog();
    streamRevision=revision;
    shared?.publish(revision);
    if (!confirmed) {
      confirmed = true;
      liveState = 'connected';
      emitLiveStatus();
    } else if (liveState !== 'connected') {
      setLiveState('connected');
    }
    delay = 5000;
    if (revision > 0) onRevision?.(revision);
  };
}

function suspend(){
  shared?.close();
  shared=null;
  closeStream('disconnected');
  if(following){ following=false; emitLiveStatus(); }
}

function resume() {
  if (document.hidden || navigator.onLine === false) { suspend(); return; }
  if (!liveToken || !onRevision || shared || source || retry) return;
  ensureDomainChannel();
  if (liveToken.startsWith('pg-') && typeof EventSource!=='undefined') {
    try {
      shared=shareRevisionStream(connect,revision=>{
        const wasFollowing=following;
        following=revision!==null;
        if (following) liveState = 'connected';
        else if (!source) liveState = 'reconnecting';
        if(wasFollowing!==following) emitLiveStatus();
        if(revision!==null && revision>0) onRevision?.(revision);
      });
    } catch { shared=null; }
  }
  if(!shared) connect();
}

export function triggerWarehouseLiveReconnect() {
  if (!onRevision || !liveToken || document.hidden || navigator.onLine === false) return;
  delay = 5000;
  suspend();
  setLiveState('reconnecting');
  resume();
}

export function setWarehouseLiveToken(token: string | null) {
  const next = onRevision ? token || '' : '';
  if (next === liveToken) return;
  suspend();
  liveToken = next;
  resume();
  emitLiveStatus();
}

export function onWarehouseLiveRevision(listener: ((revision: number) => void) | null, status?: () => void) {
  onStatus = status;
  onRevision = listener;
  for (const event of ['online', 'offline', 'pageshow']) {
    if (listener) window.addEventListener(event, resume, { passive: true });
    else window.removeEventListener(event, resume);
  }
  if (listener) {
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('pagehide', suspend);
    ensureDomainChannel();
    resume();
  } else {
    document.removeEventListener('visibilitychange', resume);
    window.removeEventListener('pagehide', suspend);
    suspend();
    closeDomainChannel();
    liveToken = '';
    delay = 5000;
  }
}

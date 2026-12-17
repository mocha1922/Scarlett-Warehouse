const CHANNEL = 'scarlett:warehouse-revision';
let liveToken = '';
let source: EventSource | null = null;
let onRevision: ((revision: number) => void) | null = null;
let retry: ReturnType<typeof setTimeout> | undefined;
let delay = 5000;
let activeUntil = 0;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
const IDLE_MS = 5 * 60 * 1000;

export function isWarehouseLiveConnected(): boolean {
  return source?.readyState === 1;
}

function closeStream() {
  clearTimeout(retry);
  retry = undefined;
  source?.close();
  source = null;
}

function connect() {
  if (!onRevision || !liveToken || source || retry || document.hidden ||
      navigator.onLine === false || Date.now() >= activeUntil || typeof EventSource === 'undefined') return;
  const url = liveToken.startsWith('pg-')
    ? '/api/warehouse/live/' + encodeURIComponent(liveToken.slice(3))
    : 'https://main.realtime.ably.net/sse?' + new URLSearchParams({
        channel: CHANNEL, v: '1.2', accessToken: liveToken, enveloped: 'false', rewind: '1',
      });
  const stream = new EventSource(url);
  source = stream;
  const reconnect = (wait: number) => {
    if (stream !== source) return;
    closeStream();
    if (Date.now() >= activeUntil) return;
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
  stream.onmessage = event => {
    if (source !== stream || !/^\d+$/.test(event.data)) return;
    const revision = Number(event.data);
    if (!Number.isSafeInteger(revision)) return;
    delay = 5000;
    if (revision > 0) onRevision?.(revision);
  };
}

function pause() {
  clearTimeout(idleTimer);
  idleTimer = undefined;
  activeUntil = 0;
  closeStream();
}

function checkIdle() {
  const remaining = activeUntil - Date.now();
  if (remaining <= 0) pause();
  else idleTimer = setTimeout(checkIdle, remaining);
}

function resume() {
  if (document.hidden || navigator.onLine === false) {
    pause();
    return;
  }
  activeUntil = Date.now() + IDLE_MS;
  if (!idleTimer) idleTimer = setTimeout(checkIdle, IDLE_MS);
  connect();
}

export function setWarehouseLiveToken(token: string | null) {
  const next = onRevision ? token || '' : '';
  if (next === liveToken) return;
  closeStream();
  liveToken = next;
  connect();
}

export function onWarehouseLiveRevision(listener: ((revision: number) => void) | null) {
  onRevision = listener;
  for (const event of ['online', 'offline', 'pageshow', 'pointerdown', 'keydown', 'scroll']) {
    if (listener) window.addEventListener(event, resume, { passive: true });
    else window.removeEventListener(event, resume);
  }
  if (listener) {
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('pagehide', pause);
    resume();
  } else {
    document.removeEventListener('visibilitychange', resume);
    window.removeEventListener('pagehide', pause);
    pause();
    liveToken = '';
    delay = 5000;
  }
}

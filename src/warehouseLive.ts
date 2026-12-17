const CHANNEL = 'scarlett:warehouse-revision';
let liveToken = '';
let source: EventSource | null = null;
let onRevision: ((revision: number) => void) | null = null;
let retry: ReturnType<typeof setTimeout> | undefined;
let delay = 5000;
let confirmed = false;
let onStatus: (() => void) | undefined;
let watchdog: ReturnType<typeof setTimeout> | undefined;

export function isWarehouseLiveConnected(): boolean {
  return confirmed && source?.readyState === 1;
}

function closeStream() {
  clearTimeout(watchdog);
  clearTimeout(retry);
  retry = undefined;
  source?.close();
  source = null;
  if (confirmed) {
    confirmed = false;
    onStatus?.();
  }
}

function connect() {
  if (!onRevision || !liveToken || source || retry || document.hidden ||
      navigator.onLine === false || typeof EventSource === 'undefined') return;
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
  stream.addEventListener('heartbeat', armWatchdog);
  stream.onmessage = event => {
    if (source !== stream || !/^\d+$/.test(event.data)) return;
    const revision = Number(event.data);
    if (!Number.isSafeInteger(revision)) return;
    armWatchdog();
    if (!confirmed) {
      confirmed = true;
      onStatus?.();
    }
    delay = 5000;
    if (revision > 0) onRevision?.(revision);
  };
}

function resume() {
  if (document.hidden || navigator.onLine === false) closeStream();
  else connect();
}

export function setWarehouseLiveToken(token: string | null) {
  const next = onRevision ? token || '' : '';
  if (next === liveToken) return;
  closeStream();
  liveToken = next;
  connect();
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
    window.addEventListener('pagehide', closeStream);
    resume();
  } else {
    document.removeEventListener('visibilitychange', resume);
    window.removeEventListener('pagehide', closeStream);
    closeStream();
    liveToken = '';
    delay = 5000;
  }
}

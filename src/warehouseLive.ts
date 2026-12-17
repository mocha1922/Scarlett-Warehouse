const CHANNEL = 'scarlett:warehouse-revision';
let liveToken = '';
let source: EventSource | null = null;
let onRevision: ((revision: number) => void) | null = null;

export function isWarehouseLiveConnected(): boolean {
  return source?.readyState === 1;
}

export function setWarehouseLiveToken(token: string | null) {
  if (typeof EventSource === 'undefined') return;
  const next = onRevision ? token || '' : '';
  if (next === liveToken && source?.readyState !== EventSource.CLOSED) return;
  liveToken = next;
  source?.close();
  source = null;
  if (!liveToken) return;

  const params = new URLSearchParams({
    channel: CHANNEL, v: '1.2', accessToken: liveToken, enveloped: 'false', rewind: '1',
  });
  const stream = new EventSource('https://main.realtime.ably.net/sse?' + params);
  source = stream;
  stream.addEventListener('message', (event: MessageEvent<string>) => {
    if (source !== stream || !/^[0-9]+$/.test(event.data)) return;
    const revision = Number(event.data);
    if (Number.isSafeInteger(revision) && revision > 0) onRevision?.(revision);
  });
}

export function onWarehouseLiveRevision(listener: ((revision: number) => void) | null) {
  onRevision = listener;
  if (!listener) setWarehouseLiveToken(null);
}

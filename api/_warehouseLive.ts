import crypto from 'node:crypto';

const CHANNEL = 'scarlett:warehouse-revision';
const TOKEN_WINDOW_SECONDS = 3600;

function getLiveKey(): string {
  const key = process.env.ABLY_API_KEY?.trim() || '';
  return /^[\w-]+\.[\w-]+:[\w-]+$/.test(key) ? key : '';
}

export function createWarehouseLiveToken(now = Date.now()): string {
  const key = getLiveKey();
  if (!key) return '';
  const [kid, secret] = key.split(':');
  const iat = Math.floor(now / 1000 / TOKEN_WINDOW_SECONDS) * TOKEN_WINDOW_SECONDS;
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const input = encode({ alg: 'HS256', typ: 'JWT', kid }) + '.' + encode({
    iat,
    exp: iat + 2 * TOKEN_WINDOW_SECONDS,
    'x-ably-capability': JSON.stringify({ [CHANNEL]: ['subscribe'] }),
  });
  return input + '.' + crypto.createHmac('sha256', secret).update(input).digest('base64url');
}

export async function publishWarehouseRevision(revision: number): Promise<void> {
  const key = getLiveKey();
  if (!key) return;
  try {
    await fetch('https://main.realtime.ably.net/channels/' + encodeURIComponent(CHANNEL) + '/messages', {
      method: 'POST',
      headers: {
        Authorization: 'Basic ' + Buffer.from(key).toString('base64'),
        'Content-Type': 'application/json',
        'X-Ably-Version': '1.2',
      },
      body: JSON.stringify({ name: 'revision', data: String(revision) }),
      signal: AbortSignal.timeout(800),
    });
  } catch {
    // The revision was already committed. Polling covers a missed notification.
  }
}

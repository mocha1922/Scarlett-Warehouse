import { Client } from 'pg';
import type { Response } from 'express';

import { directDatabaseUrl } from './_postgres.js';
export { directDatabaseUrl };

// Send observable heartbeats so a sleeping or disconnected device can recover.
// Share a single direct LISTEN connection across concurrent requests on one worker.
const subscribers = new Set<Response>();
let listener: Client | undefined;
let ready: Promise<void> | undefined;

// Coalesce simultaneous handshakes on the same LISTEN session only.
// Remember notifications arriving during the read to cover late subscribers.
let joining:Promise<number>|undefined;
let observed=0;
function initialRevision(current:()=>Promise<number>){
  if(joining) return joining;
  const pending=current().finally(()=>{ if(joining===pending) joining=undefined; });
  joining=pending;
  return pending;
}

function disconnect(client: Client) {
  if (client !== listener) return;
  joining=undefined;
  observed=0;
  listener = undefined;
  ready = undefined;
  void client.end().catch(() => {});
  for (const res of subscribers) res.end();
  subscribers.clear();
}

function listen() {
  if (ready) return ready;
  const client = new Client({ connectionString: directDatabaseUrl(), connectionTimeoutMillis: 5000 });
  listener = client;
  client.on('error', () => disconnect(client));
  client.on('end', () => disconnect(client));
  client.on('notification', ({channel, payload}) => {
    if (listener !== client || !payload) return;
    if (channel === 'scarlett_domain_revision') {
      if (payload.length > 512) return;
      for (const res of subscribers) {
        if (!res.write('event: domain\ndata: ' + payload + '\n\n')) res.end();
      }
      return;
    }
    if (!/^\d+$/.test(payload)) return;
    const revision=Number(payload);
    if(!Number.isSafeInteger(revision)) return;
    observed=Math.max(observed,revision);
    for (const res of subscribers) {
      if (!res.write('data: ' + payload + '\n\n')) res.end();
    }
  });
  ready = client.connect().then(async () => {
    await client.query('LISTEN scarlett_revision');
    await client.query('LISTEN scarlett_domain_revision');
  }).catch(err => {
    disconnect(client);
    throw err;
  });
  return ready;
}

export async function streamRevisions(res: Response, current: () => Promise<number>) {
  if (res.destroyed) return;
  if (!directDatabaseUrl() || subscribers.size >= 100) {
    res.sendStatus(503);
    return;
  }
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'private, no-store, no-transform',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 3000\n\n');
  subscribers.add(res);
  const heartbeat = setInterval(() => res.write('event: heartbeat\ndata: 1\n\n'), 20000);
  const expiry = setTimeout(() => {
    res.end('event: renew\ndata: 1\n\n');
  }, 240000);
  const closed = new Promise<void>(resolve => {
    const cleanup = () => {
      res.off('close', cleanup);
      res.off('finish', cleanup);
      clearTimeout(expiry);
      clearInterval(heartbeat);
      subscribers.delete(res);
      if (!subscribers.size && listener) disconnect(listener);
      resolve();
    };
    res.once('close', cleanup);
    res.once('finish', cleanup);
  });
  try {
    await listen();
    // Catch commits between snapshot load and LISTEN, including reconnects.
    if (!subscribers.has(res)) return;
    const revision = Math.max(await initialRevision(current),observed);
    if (subscribers.has(res)) res.write('data: ' + revision + '\n\n');
  } catch {
    res.end();
  }
  await closed;
}

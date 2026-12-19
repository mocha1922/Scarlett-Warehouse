import {getPool} from './_postgres.js';

const key='sync-device-report-v1';
export async function deviceReport() {
  const db=getPool();
  if (!db) return [];
  const {rows}=await db.query('SELECT value FROM sgp_store WHERE key=$1',[key]);
  return Object.values<any>(rows[0]?.value || {}).filter(r=>r.at>Date.now()-86400000).sort((a,b)=>b.at-a.at);
}

export async function recordDevice(header:string|undefined, user:string, role:string) {
  const db=getPool();
  if (!db || !header || !/^[a-f0-9-]{36}:(mobile|desktop):(live|periodic):\d{1,15}$/.test(header)) return;
  const [id,type,channel,revision]=header.split(':');
  const at=Date.now();
  await db.query(`INSERT INTO sgp_store(key,value) VALUES ($1,$2::jsonb)
    ON CONFLICT(key) DO UPDATE SET value=(
      SELECT jsonb_object_agg(k,v) FROM (
        SELECT k,v FROM jsonb_each(sgp_store.value || EXCLUDED.value) AS e(k,v)
        WHERE (v->>'at')::bigint > $3 ORDER BY (v->>'at')::bigint DESC LIMIT 128
      ) recent
    ),updated_at=now()`,[key,JSON.stringify({[id]:{id,type,channel,revision,user,role,at}}),at-86400000]);
}

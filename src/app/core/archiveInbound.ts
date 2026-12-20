const norm=(v:unknown)=>String(v??'').trim().toUpperCase();
const same=(a,b,fields:string[])=>fields.every(k=>norm(a[k])===norm(b[k]));
const identity=['sku','lok','tgl','qty'];
const details=[...identity,'barcode','exp','noDoc'];
export function planInbound(entries:any[],wid:string,wh:any) {
  if (!Array.isArray(wh?.masuk)) throw Error('Riwayat Barang Masuk tidak tersedia.');
  const existing=new Map<string,any>(wh.masuk.map(r=>[r.id,r]));
  const fingerprint=(r,fields)=>JSON.stringify(fields.map(k=>norm(r[k])));
  const candidates=new Map<string,any[]>();
  for (const r of wh.masuk) {
    const key=fingerprint(r,identity);
    if(!candidates.has(key)) candidates.set(key,[]);
    candidates.get(key)!.push(r);
  }
  const deletions=new Set((wh.auditLogs||[]).filter(e=>/DELETE/.test(e.action)).map(e=>e.entityId));
  const accepted=new Set<string>();
  const seen=new Map<string,any>();
  const result:any[]=[];
  for(const draft of entries){
    const collections=draft?.delta?.warehouses?.[wid]?.collections;
    const nonCreates=new Set((collections?.auditLogs?.upserts||[]).filter(e=>e.action!=='CREATE'||e.before).map(e=>e.entityId));
    const created=new Set((collections?.auditLogs?.upserts||[]).map(e=>e.entityId));
    const ids=Array.isArray(draft?.newRows)?new Set(draft.newRows):null;
    for(const row of collections?.masuk?.upserts||[]){
      if(!row?.id) continue;
      const old=existing.get(row.id);
      const prior=seen.get(row.id);
      if(prior){
        if(!same(prior.row,row,details)) prior.status='Versi arsip berbeda';
        continue;
      }
      const item={row,status:''};
      seen.set(row.id,item);result.push(item);
      const signature=fingerprint(row,details);
      if(old) item.status=old.deleted_at?'Sudah dihapus':same(old,row,details)?'Sudah masuk server':'ID sudah ada dengan data berbeda';
      else if(row.deleted_at || row.dccExpectedStock!=null || row.sjApprovalDocument || row.ancanthoDone ||
          row.linkedId || row.transferId || /^(Adjustment DCC|CYCLE COUNT)/i.test(row.ket||''))
        item.status='Transaksi terkait atau sudah diproses';
      else if(!row.sku || !row.tgl || !Number.isSafeInteger(row.qty) || row.qty<=0 ||
          (wh.cutoff && row.tgl<wh.cutoff) || (wh.mode==='all' && row.n!==1))
        item.status='Cek tanggal, periode stok, atau qty';
      else if(deletions.has(row.id) ||
          nonCreates.has(row.id) ||
          (ids && !ids.has(JSON.stringify([wid,'masuk',row.id]))) ||
          (!created.has(row.id) && !draft.newRows && (!row.created_at || row.updated_at!==row.created_at || row.tx_at!==row.created_at)))
        item.status='Perubahan lama atau asal transaksi belum jelas';
      else if(candidates.get(fingerprint(row,identity))?.some(r=> (!norm(r.noDoc)||!norm(row.noDoc)||norm(r.noDoc)===norm(row.noDoc)) &&
          (!r.exp||!row.exp||r.exp===row.exp))) item.status='Kemungkinan sudah diinput ulang';
      else if(accepted.has(signature)) item.status='Mirip dengan baris arsip lain';
      else accepted.add(signature);
    }
  }
  return result;
}

export async function submitInbound(plan:any[],revision:number,wid:string,save:Function) {
  const upserts=plan.filter(i=>!i.status).map(i=>i.row);
  if(!upserts.length || !Number.isSafeInteger(revision) || revision<=0) throw Error('Periksa ulang data server.');
  const response=await save({mode:'delta',baseRevision:revision,delta:{warehouses:{[wid]:{collections:{masuk:{upserts}}}}}});
  if(!response?.ok || !(response.revision>revision)) throw Error('Belum terkonfirmasi. Cek server lagi.');
  return upserts.length;
}

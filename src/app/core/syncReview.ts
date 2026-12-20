import {planInbound,submitInbound} from './archiveInbound.ts';
// Rejected writes stay on this device. Never acknowledge a failed backup.
export function saveReviewDraft(storage: Storage, prefix: string, draft: unknown) {
  try {
    const key = prefix + crypto.randomUUID();
    const raw = JSON.stringify(draft);
    storage.setItem(key, raw);
    return storage.getItem(key) === raw;
  } catch { return false; }
}

export function reviewPrefix(email: string, role: string) {
  return 'scarlett-review:v1:' + encodeURIComponent(email) + ':' + role + ':';
}

export function showDraftButton(prefix: string | null, access?: any) {
  const button = document.getElementById('sync-drafts') as HTMLButtonElement | null;
  if (!button) return;
  button.style.display = 'none';
  button.hidden = true;
  button.onclick = null;
  if (!prefix) return;
  try {
    const keys = Object.keys(localStorage).filter(k => k.startsWith(prefix) || k.startsWith('rejected:'+prefix));
    if (!keys.length) return;
    const pending = keys.filter(k => !localStorage.getItem('checked:' + k)).length;
    button.textContent = pending ? 'Riwayat penolakan (' + pending + ')' : 'Arsip lokal';
    button.style.display = '';
    button.hidden = false;
    button.onclick = () => {
      const dialog = document.createElement('dialog');
      dialog.style.cssText = 'color:CanvasText;background:Canvas;width:min(660px,90vw);max-height:80vh;overflow:auto;border-radius:14px;padding:20px';
      const add = (tag: string, text: string, parent: HTMLElement = dialog) => {
        const el = document.createElement(tag);
        el.textContent = text;
        parent.append(el);
        return el;
      };
      add('h2','Riwayat penolakan dan arsip lama');
      add('p','Transaksi valid dikirim otomatis. Baris yang ditolak tidak mengubah stok. Perbaiki penyebabnya sebelum input ulang.');
      add('button','Tutup').onclick = () => dialog.close();
      if(access){
        const panel=add('section','');
        panel.style.cssText='margin:14px 0;padding:12px;border:1px solid #8886;border-radius:10px';
        add('strong','Barang Masuk · '+access.label,panel);
        const check=add('button','Cek Barang Masuk',panel) as HTMLButtonElement;
        check.className='btn';check.style.margin='8px';
        const message=add('p','Barang Masuk yang valid diunggah otomatis. Cek server untuk melihat hasil atau mencoba ulang.',panel);
        message.setAttribute('role','status');
        const preview=add('div','',panel);
        check.onclick=async()=>{
          check.disabled=true;preview.replaceChildren();message.textContent='Memeriksa server…';
          try {
            const server=await access.read();
            const drafts=keys.flatMap(k=>{try{return [JSON.parse(localStorage.getItem(k)||'null')]}catch{return []}});
            const plan=planInbound(drafts,access.wid,server.warehouses?.[access.wid]);
            const choices:any[]=[];
            for(const item of plan){
              const r=item.row;
              const label=add('label','',preview);
              label.style.cssText='display:block;padding:10px 0;border-top:1px solid #8884';
              if(!item.status){
                const box=document.createElement('input');box.type='checkbox';box.checked=true;
                label.append(box);choices.push({box,item});
              }
              label.append(document.createTextNode(' '+[r.tgl,r.noDoc||'Tanpa dokumen',r.sku,r.nama,r.lok||'Tanpa lokasi',r.exp,r.qty+' PCS',item.status||'Siap upload'].filter(Boolean).join(' · ')));
            }
            message.textContent=plan.length+' baris unik · '+choices.length+' siap upload. Hapus centang jika sudah diinput ulang.';
            if(!choices.length)return;
            const upload=add('button','Upload Barang Masuk',preview) as HTMLButtonElement;
            upload.className='btn btn-primary';
            upload.onclick=async()=>{
              const selected=choices.filter(c=>c.box.checked).map(c=>c.item);
              if(!selected.length){message.textContent='Pilih minimal satu transaksi.';return;}
              check.disabled=upload.disabled=true;
              message.textContent='Mengirim ke server…';
              try {
                const count=await submitInbound(selected,server.revision,access.wid,access.save);
                preview.replaceChildren();
                message.textContent=count+' transaksi tersimpan di server. Arsip asli tetap tersedia.';
              } catch(e:any){
                message.textContent=e?.status===409?'Data server berubah. Klik Cek Barang Masuk lagi.':(e.message||'Belum terkonfirmasi.')+' Cek server lagi sebelum mengulang.';
              } finally {check.disabled=false;}
            };
          } catch(e:any){message.textContent=e.message||'Cek server gagal.';}
          finally{check.disabled=false;}
        };
      }
      for (const key of keys) {
        const raw = localStorage.getItem(key);
        if (!raw) continue;
        let draft; try {draft=JSON.parse(raw);} catch {continue;}
        if(!draft?.delta?.warehouses) continue;
        const item = add('details','');
        item.style.marginTop = '14px';
        add('summary', new Date(draft.at).toLocaleString('id-ID') + ' · ' + draft.reason, item);
        add('p', 'Gudang ' + Object.keys(draft.delta.warehouses || {}).join(', ') + ' · Revisi awal ' + draft.revision, item);
        const link = document.createElement('a');
        link.href = URL.createObjectURL(new Blob([raw], {type:'application/json'}));
        link.download = 'draf-gudang-' + draft.at + '.json';
        link.textContent = 'Unduh JSON';
        item.append(link);
        dialog.addEventListener('close', () => URL.revokeObjectURL(link.href), {once:true});
        const done = add('button',localStorage.getItem('checked:' + key) ? 'Diarsipkan' : 'Tandai selesai',item);
        done.style.marginLeft = '12px';
        done.onclick = () => {
          try {
            localStorage.setItem('checked:' + key,'1');
            done.textContent = 'Diarsipkan';
            showDraftButton(prefix,access);
          } catch { done.textContent = 'Penyimpanan penuh'; }
        };
        add('pre', JSON.stringify(draft.delta,null,2),item).style.whiteSpace = 'pre-wrap';
      }
      dialog.id = 'sync-review-dialog';
      dialog.addEventListener('close', () => dialog.remove(), {once:true});
      document.body.append(dialog);
      dialog.showModal();
    };
  } catch { /* Restricted storage: preserve pending transactions. */ }
}

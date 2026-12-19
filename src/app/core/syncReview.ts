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

export function showDraftButton(prefix: string | null) {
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
      for (const key of keys) {
        const raw = localStorage.getItem(key);
        if (!raw) continue;
        const draft = JSON.parse(raw);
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
            showDraftButton(prefix);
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

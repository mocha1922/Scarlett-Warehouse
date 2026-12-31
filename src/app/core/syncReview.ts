import { planInbound, submitInbound } from './archiveInbound.ts';
import {
  enqueueCloudArchive,
  fetchCloudArchivesPage,
  flushArchiveQueueToServer,
  getArchiveSyncStats,
  updateCloudArchiveStatus,
  type CloudSyncArchiveRecord,
} from './syncArchiveClient.ts';

// Rejected writes stay safely persisted locally AND automatically upload to PostgreSQL so all devices stay in sync.
// Never acknowledge a failed local backup in storage-only tests.
export function saveReviewDraft(storage: Storage, prefix: string, draft: unknown) {
  const key = prefix + crypto.randomUUID();
  let ok = false;
  try {
    const raw = JSON.stringify(draft);
    storage.setItem(key, raw);
    ok = storage.getItem(key) === raw;
  } catch {
    ok = false;
  }
  if (ok && typeof window !== 'undefined' && draft && typeof draft === 'object') {
    try {
      const d = draft as Record<string, any>;
      if (d.delta && typeof d.delta === 'object') {
        const isRejected = prefix.startsWith('rejected:');
        const whIds = d.delta.warehouses ? Object.keys(d.delta.warehouses) : [];
        enqueueCloudArchive({
          id: key,
          localStorageKey: key,
          warehouseId: whIds[0] || '',
          kind: isRejected ? 'rejected' : 'review',
          status: 'pending_review',
          reason: String(d.reason || ''),
          baseRevision: Number(d.revision || 0) || 0,
          serverRevision: Number(d.serverRevision || 0) || 0,
          delta: d.delta,
          newRows: Array.isArray(d.newRows) ? d.newRows : null,
          createdAtMs: Number(d.at || Date.now()) || Date.now(),
        });
      }
    } catch {
      /* never fail local save on cloud queue error */
    }
  }
  return ok;
}

export function reviewPrefix(email: string, role: string) {
  return 'scarlett-review:v1:' + encodeURIComponent(email) + ':' + role + ':';
}

function formatWibArchiveTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '-';
  try {
    return (
      new Intl.DateTimeFormat('id-ID', {
        timeZone: 'Asia/Jakarta',
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
      })
        .format(new Date(ms))
        .replace(/\./g, ':') + ' WIB'
    );
  } catch {
    return new Date(ms).toLocaleString('id-ID');
  }
}

function archiveStatusLabel(status: string): string {
  if (status === 'recovered') return 'Dipulihkan';
  if (status === 'checked') return 'Sudah Ditinjau';
  return 'Perlu Ditinjau';
}

export function showDraftButton(prefix: string | null, access?: any) {
  const button = document.getElementById('sync-drafts') as HTMLButtonElement | null;
  if (!button) return;
  button.style.display = 'none';
  button.hidden = true;
  button.onclick = null;
  if (!prefix) return;

  try {
    const localKeys = Object.keys(localStorage).filter(
      (k) => k.startsWith(prefix) || k.startsWith('rejected:' + prefix)
    );
    const localPending = localKeys.filter(
      (k) => !localStorage.getItem('checked:' + k) && localStorage.getItem('synced-cloud:' + k) !== '1'
    ).length;
    const stats = getArchiveSyncStats();
    const totalPending = stats.cloudPendingCount + localPending;
    const totalKnown = Math.max(stats.cloudTotalCount, localKeys.length);

    if (totalKnown === 0 && stats.localUnsyncedCount === 0) return;

    button.textContent =
      totalPending > 0
        ? `Riwayat penolakan (${totalPending})`
        : `Arsip sync (${totalKnown})`;
    button.title =
      `Riwayat Penolakan & Arsip Lama tersinkron ke server (${stats.cloudTotalCount} di database` +
      (stats.localUnsyncedCount > 0 ? `, ${stats.localUnsyncedCount} mengantre upload` : '') +
      ').';
    button.style.display = '';
    button.hidden = false;

    button.onclick = () => {
      const existing = document.getElementById('sync-review-dialog') as HTMLDialogElement | null;
      if (existing) existing.remove();

      const dialog = document.createElement('dialog');
      dialog.id = 'sync-review-dialog';
      dialog.style.cssText =
        'color:CanvasText;background:Canvas;width:min(760px,94vw);max-height:86vh;overflow:auto;border:1px solid #8885;border-radius:14px;padding:20px;box-shadow:0 20px 50px rgba(0,0,0,.28)';

      const add = (tag: string, text: string, parent: HTMLElement = dialog) => {
        const el = document.createElement(tag);
        el.textContent = text;
        parent.append(el);
        return el;
      };

      const headerRow = document.createElement('div');
      headerRow.style.cssText = 'display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin-bottom:8px';
      const titleWrap = document.createElement('div');
      const h2 = add('h2', 'Riwayat Penolakan & Arsip Sinkronisasi', titleWrap);
      h2.style.margin = '0 0 4px';
      const sub = add(
        'p',
        'Seluruh riwayat penolakan dan arsip lama tersimpan di PostgreSQL dan tersinkron otomatis ke semua perangkat sesuai hak akses.',
        titleWrap
      );
      sub.style.cssText = 'margin:0;font-size:12.5px;opacity:.78';
      const closeTopBtn = document.createElement('button');
      closeTopBtn.type = 'button';
      closeTopBtn.className = 'btn btn-sm';
      closeTopBtn.textContent = 'Tutup';
      closeTopBtn.onclick = () => dialog.close();
      headerRow.append(titleWrap, closeTopBtn);
      dialog.append(headerRow);

      // Live cloud archive status bar
      const statusBar = document.createElement('div');
      statusBar.style.cssText =
        'display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;margin:10px 0 12px;padding:8px 12px;border-radius:8px;background:rgba(2,132,199,.08);border:1px solid rgba(2,132,199,.22);font-size:12.5px';
      const statusText = document.createElement('span');
      const syncNowBtn = document.createElement('button');
      syncNowBtn.type = 'button';
      syncNowBtn.className = 'btn btn-sm';
      syncNowBtn.textContent = 'Sinkronkan Arsip';
      statusBar.append(statusText, syncNowBtn);
      dialog.append(statusBar);

      // Barang Masuk Recovery Panel (works across BOTH Cloud PostgreSQL archives AND local drafts!)
      if (access) {
        const panel = add('section', '');
        panel.style.cssText = 'margin:12px 0;padding:12px;border:1px solid #8885;border-radius:10px';
        add('strong', 'Pemulihan Barang Masuk · ' + access.label, panel);
        const check = add('button', 'Cek Barang Masuk', panel) as HTMLButtonElement;
        check.type = 'button';
        check.className = 'btn btn-sm';
        check.style.marginLeft = '10px';
        const message = add(
          'p',
          'Barang Masuk yang valid dikirim otomatis. Periksa arsip cloud & lokal untuk melihat baris yang masih dapat dipulihkan.',
          panel
        );
        message.style.cssText = 'margin:6px 0;font-size:12.5px;opacity:.85';
        message.setAttribute('role', 'status');
        const preview = add('div', '', panel);
        check.onclick = async () => {
          check.disabled = true;
          preview.replaceChildren();
          message.textContent = 'Memeriksa server & arsip cloud…';
          try {
            const [server, cloudPage] = await Promise.all([
              access.read(),
              fetchCloudArchivesPage({ page: 1, limit: 100, warehouseId: access.wid, includeDelta: true }).catch(() => null),
            ]);
            const localDrafts = Object.keys(localStorage)
              .filter((k) => k.startsWith(prefix) || k.startsWith('rejected:' + prefix))
              .flatMap((k) => {
                try { return [JSON.parse(localStorage.getItem(k) || 'null')]; } catch { return []; }
              })
              .filter(Boolean);
            const cloudDrafts = (cloudPage?.items || []).map((it) => ({
              at: it.createdAtMs,
              reason: it.reason,
              revision: it.baseRevision,
              serverRevision: it.serverRevision,
              delta: it.delta,
              newRows: it.newRows,
            }));
            const plan = planInbound([...cloudDrafts, ...localDrafts], access.wid, server.warehouses?.[access.wid]);
            const choices: any[] = [];
            for (const item of plan) {
              const r = item.row;
              const label = add('label', '', preview);
              label.style.cssText = 'display:block;padding:8px 0;border-top:1px solid #8884;font-size:12.5px';
              if (!item.status) {
                const box = document.createElement('input');
                box.type = 'checkbox';
                box.checked = true;
                label.append(box);
                choices.push({ box, item });
              }
              label.append(
                document.createTextNode(
                  ' ' +
                    [
                      r.tgl,
                      r.noDoc || 'Tanpa dokumen',
                      r.sku,
                      r.nama,
                      r.lok || 'Tanpa lokasi',
                      r.exp,
                      r.qty + ' PCS',
                      item.status || 'Siap upload',
                    ]
                      .filter(Boolean)
                      .join(' · ')
                )
              );
            }
            message.textContent =
              plan.length +
              ' baris unik · ' +
              choices.length +
              ' siap upload. Hapus centang jika sudah diinput ulang.';
            if (!choices.length) return;
            const upload = add('button', 'Upload Barang Masuk', preview) as HTMLButtonElement;
            upload.type = 'button';
            upload.className = 'btn btn-primary btn-sm';
            upload.style.marginTop = '8px';
            upload.onclick = async () => {
              const selected = choices.filter((c) => c.box.checked).map((c) => c.item);
              if (!selected.length) {
                message.textContent = 'Pilih minimal satu transaksi.';
                return;
              }
              check.disabled = upload.disabled = true;
              message.textContent = 'Mengirim ke server…';
              try {
                const count = await submitInbound(selected, server.revision, access.wid, access.save);
                preview.replaceChildren();
                message.textContent = count + ' transaksi tersimpan di server. Arsip asli tetap tersimpan.';
              } catch (e: any) {
                message.textContent =
                  e?.status === 409
                    ? 'Data server berubah. Klik Cek Barang Masuk lagi.'
                    : (e.message || 'Belum terkonfirmasi.') + ' Cek server lagi sebelum mengulang.';
              } finally {
                check.disabled = false;
              }
            };
          } catch (e: any) {
            message.textContent = e.message || 'Cek server gagal.';
          } finally {
            check.disabled = false;
          }
        };
      }

      // Filter & Search bar (server-side paginated to handle thousands of records smoothly!)
      const filterRow = document.createElement('div');
      filterRow.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;margin:12px 0';
      const searchInput = document.createElement('input');
      searchInput.type = 'search';
      searchInput.className = 'input';
      searchInput.placeholder = 'Cari SKU, alasan penolakan, operator, gudang…';
      searchInput.style.cssText = 'flex:1 1 220px;min-height:34px';

      const statusSel = document.createElement('select');
      statusSel.className = 'input';
      statusSel.style.cssText = 'width:auto;min-height:34px';
      [
        ['all', 'Semua Status'],
        ['pending_review', 'Perlu Ditinjau'],
        ['checked', 'Sudah Ditinjau'],
        ['recovered', 'Dipulihkan'],
      ].forEach(([val, lbl]) => {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = lbl;
        statusSel.append(opt);
      });

      filterRow.append(searchInput, statusSel);
      dialog.append(filterRow);

      const listHost = document.createElement('div');
      dialog.append(listHost);

      const pagerRow = document.createElement('div');
      pagerRow.style.cssText =
        'display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:12px;padding-top:10px;border-top:1px solid #8884;font-size:12.5px';
      const prevBtn = document.createElement('button');
      prevBtn.type = 'button';
      prevBtn.className = 'btn btn-sm';
      prevBtn.textContent = '← Sebelumnya';
      const pageInfo = document.createElement('span');
      const nextBtn = document.createElement('button');
      nextBtn.type = 'button';
      nextBtn.className = 'btn btn-sm';
      nextBtn.textContent = 'Berikutnya →';
      pagerRow.append(prevBtn, pageInfo, nextBtn);
      dialog.append(pagerRow);

      let curPage = 1;
      let totalPages = 1;
      let searchDebounce: ReturnType<typeof setTimeout> | null = null;
      const objectUrls: string[] = [];

      const renderStatusLine = () => {
        const st = getArchiveSyncStats();
        statusText.textContent =
          `Cloud PostgreSQL: ${st.cloudTotalCount} arsip (${st.cloudPendingCount} perlu ditinjau)` +
          (st.localUnsyncedCount > 0 ? ` · ${st.localUnsyncedCount} mengantre upload` : ' · Tersinkron penuh') +
          (st.lastError ? ` · ${st.lastError}` : '');
      };

      const renderCloudItems = (items: CloudSyncArchiveRecord[]) => {
        listHost.replaceChildren();
        if (!items.length) {
          const empty = add('p', 'Tidak ada Riwayat Penolakan / Arsip pada filter ini.', listHost);
          empty.style.cssText = 'opacity:.7;font-size:13px;padding:12px 0;margin:0';
          return;
        }
        for (const rec of items) {
          const card = document.createElement('details');
          card.style.cssText =
            'margin-top:10px;padding:10px 12px;border:1px solid #8884;border-radius:10px';
          const summary = document.createElement('summary');
          summary.style.cssText = 'cursor:pointer;font-size:13px;font-weight:600';
          summary.textContent =
            `${formatWibArchiveTime(rec.createdAtMs)} · [${archiveStatusLabel(rec.status)}] · ` +
            `${rec.reason || 'Arsip transaksi'}`;
          card.append(summary);

          const meta = add(
            'p',
            `Gudang: ${rec.warehouseId || '-'} · Operator: ${rec.ownerEmail} (${rec.ownerRole}) · ` +
              `${rec.rowCount} baris · Revisi #${rec.baseRevision} → #${rec.serverRevision}` +
              (rec.checkedBy ? ` · Ditinjau oleh ${rec.checkedBy}` : ''),
            card
          );
          meta.style.cssText = 'margin:6px 0;font-size:12px;opacity:.82';

          const actRow = document.createElement('div');
          actRow.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;margin:8px 0';

          const blobUrl = URL.createObjectURL(
            new Blob([JSON.stringify(rec, null, 2)], { type: 'application/json' })
          );
          objectUrls.push(blobUrl);
          const dlLink = document.createElement('a');
          dlLink.href = blobUrl;
          dlLink.download = `arsip-sync-${rec.createdAtMs}.json`;
          dlLink.className = 'btn btn-sm';
          dlLink.textContent = 'Unduh JSON';
          actRow.append(dlLink);

          const ackBtn = document.createElement('button');
          ackBtn.type = 'button';
          ackBtn.className = 'btn btn-sm';
          ackBtn.textContent = rec.status === 'pending_review' ? 'Tandai Ditinjau' : archiveStatusLabel(rec.status);
          ackBtn.disabled = rec.status !== 'pending_review';
          ackBtn.onclick = async () => {
            ackBtn.disabled = true;
            ackBtn.textContent = 'Menyimpan…';
            try {
              await updateCloudArchiveStatus(rec.id, 'checked');
              try { localStorage.setItem('checked:' + rec.id, '1'); } catch { /* ignore */ }
              ackBtn.textContent = 'Sudah Ditinjau';
              renderStatusLine();
              showDraftButton(prefix, access);
            } catch (err: any) {
              ackBtn.disabled = false;
              ackBtn.textContent = 'Tandai Ditinjau';
              meta.textContent += ' · Error: ' + ((err && err.message) || 'gagal');
            }
          };
          actRow.append(ackBtn);
          card.append(actRow);

          const pre = add('pre', JSON.stringify(rec.delta, null, 2), card);
          pre.style.cssText =
            'white-space:pre-wrap;font-size:11.5px;max-height:240px;overflow:auto;padding:8px;border-radius:6px;background:rgba(127,127,127,.08);margin:6px 0 0';
          listHost.append(card);
        }
      };

      const renderLocalFallback = () => {
        listHost.replaceChildren();
        const keysNow = Object.keys(localStorage).filter(
          (k) => k.startsWith(prefix) || k.startsWith('rejected:' + prefix)
        );
        if (!keysNow.length) {
          add('p', 'Tidak ada arsip lokal tersedia saat offline.', listHost);
          return;
        }
        for (const key of keysNow.slice(0, 50)) {
          let draft: any;
          try { draft = JSON.parse(localStorage.getItem(key) || 'null'); } catch { continue; }
          if (!draft?.delta?.warehouses) continue;
          const item = add('details', '', listHost);
          item.style.cssText = 'margin-top:10px;padding:10px;border:1px solid #8884;border-radius:8px';
          add('summary', `${formatWibArchiveTime(draft.at)} · [Lokal] · ${draft.reason}`, item);
          add('pre', JSON.stringify(draft.delta, null, 2), item).style.whiteSpace = 'pre-wrap';
        }
      };

      const loadPage = async (pageNum: number) => {
        curPage = Math.max(1, pageNum);
        renderStatusLine();
        listHost.textContent = 'Memuat Riwayat Penolakan & Arsip dari server…';
        try {
          const res = await fetchCloudArchivesPage({
            page: curPage,
            limit: 25,
            status: statusSel.value,
            q: searchInput.value.trim(),
            includeDelta: true,
          });
          curPage = res.page;
          totalPages = res.totalPages;
          pageInfo.textContent = `Halaman ${res.page} / ${res.totalPages} (${res.totalItems} arsip)`;
          prevBtn.disabled = curPage <= 1;
          nextBtn.disabled = curPage >= totalPages;
          renderStatusLine();
          renderCloudItems(res.items);
        } catch {
          pageInfo.textContent = 'Mode offline (arsip lokal)';
          prevBtn.disabled = true;
          nextBtn.disabled = true;
          renderLocalFallback();
        }
      };

      syncNowBtn.onclick = async () => {
        syncNowBtn.disabled = true;
        syncNowBtn.textContent = 'Menyinkronkan…';
        await flushArchiveQueueToServer();
        await loadPage(1);
        syncNowBtn.disabled = false;
        syncNowBtn.textContent = 'Sinkronkan Arsip';
      };

      statusSel.onchange = () => void loadPage(1);
      searchInput.oninput = () => {
        if (searchDebounce) clearTimeout(searchDebounce);
        searchDebounce = setTimeout(() => void loadPage(1), 280);
      };
      prevBtn.onclick = () => { if (curPage > 1) void loadPage(curPage - 1); };
      nextBtn.onclick = () => { if (curPage < totalPages) void loadPage(curPage + 1); };

      const onLiveArchiveEvent = (ev: Event) => {
        const detail = (ev as CustomEvent<{ domain?: string }>).detail;
        if (detail?.domain === 'sync_archives' && dialog.open) {
          void loadPage(curPage);
        }
      };
      window.addEventListener('scarlett:domain-sync', onLiveArchiveEvent);

      dialog.addEventListener(
        'close',
        () => {
          window.removeEventListener('scarlett:domain-sync', onLiveArchiveEvent);
          if (searchDebounce) clearTimeout(searchDebounce);
          objectUrls.forEach((u) => URL.revokeObjectURL(u));
          dialog.remove();
        },
        { once: true }
      );
      document.body.append(dialog);
      dialog.showModal();
      void flushArchiveQueueToServer().then(() => loadPage(1));
    };
  } catch {
    /* Restricted storage: preserve pending transactions. */
  }
}

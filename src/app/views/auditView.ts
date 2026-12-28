import {
  clearSoftDeleteMetadata,
  formatLegacyOrWibTimestamp,
  formatWibDate,
  recordAuditEvent,
  trimAuditLogs,
  type AuditLogEntry,
} from '../core/auditTimestamp.ts';
import { getWhMeta, writeWarehouseData } from '../core/warehouseRegistry.ts';
import { appState, renderApp } from '../state/store.ts';
import { confirmDialog, openCopyTSV, pageHeaderHtml, showToast } from '../ui/feedback.ts';
import { getEffectiveRole } from '../ui/rbac.ts';
import { byId } from '../utils/dom.ts';
import { esc, fmtNum, normBarcode, normLoc, normSku } from '../utils/format.ts';
import { registerUiCacheClearer } from '../../cloudBridge.ts';

interface CachedAuditPage {
  totalAll: number;
  totalFiltered: number;
  todayCount: number;
  deleteCount: number;
  modules: string[];
  actions: string[];
  actors: string[];
  items: AuditLogEntry[];
  hasMore: boolean;
  offsetLoaded: number;
}

const serverAuditPageCache = new Map<string, CachedAuditPage>();
const AUDIT_PAGE_SIZE = 150;

export function clearAuditViewCaches(): void {
  serverAuditPageCache.clear();
}

registerUiCacheClearer(clearAuditViewCaches);

function actionBadgeClass(action: string): string {
  const a = String(action || '').toUpperCase();
  if (a.includes('DELETE')) return 'badge-err';
  if (a === 'CREATE' || a === 'RESTORE' || a === 'BULK_IMPORT') return 'badge-ok';
  if (a.includes('SUBMIT') || a.includes('ADJUST') || a.includes('CLOSE')) return 'badge-warn';
  return 'badge-info';
}

function getWibIsoDateFromEntry(entry: AuditLogEntry): string {
  const s = String(entry.timestamp_wib || '').trim();
  const m = /^(\d{2})\/(\d{2})\/(\d{4})/.exec(s);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  if (typeof entry.timestamp_ms === 'number' && Number.isFinite(entry.timestamp_ms) && entry.timestamp_ms > 0) {
    const wib = new Date(entry.timestamp_ms + 7 * 60 * 60 * 1000);
    const yyyy = wib.getUTCFullYear();
    const mm = String(wib.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(wib.getUTCDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
  }
  return '';
}

function formatDiffVal(v: unknown): string {
  if (v === undefined || v === null || v === '') return '-';
  if (typeof v === 'object') {
    try {
      return JSON.stringify(v);
    } catch {
      return String(v);
    }
  }
  return String(v);
}

function openAuditDiffModal(entry: AuditLogEntry): void {
  const printBtn = byId('detail-modal-print');
  if (printBtn) {
    printBtn.style.display = 'none';
    printBtn.onclick = null;
  }
  document.body.classList.remove('printing-surat-jalan');

  const titleEl = byId('detail-modal-title');
  const bodyEl = byId('detail-modal-body');
  const modalEl = byId('detail-modal');
  if (!titleEl || !bodyEl || !modalEl) return;

  titleEl.textContent = 'Detail Riwayat Aktivitas · ' + (entry.module || 'SYSTEM');

  const beforeObj = entry.before && typeof entry.before === 'object' ? entry.before : null;
  const afterObj = entry.after && typeof entry.after === 'object' ? entry.after : null;
  const keySet = new Set<string>([
    ...(beforeObj ? Object.keys(beforeObj) : []),
    ...(afterObj ? Object.keys(afterObj) : []),
  ]);

  const changedRows: Array<{ key: string; beforeStr: string; afterStr: string; changed: boolean }> = [];
  keySet.forEach((k) => {
    const bv = beforeObj ? beforeObj[k] : undefined;
    const av = afterObj ? afterObj[k] : undefined;
    const bs = formatDiffVal(bv);
    const as = formatDiffVal(av);
    changedRows.push({
      key: k,
      beforeStr: bs,
      afterStr: as,
      changed: bs !== as,
    });
  });

  changedRows.sort((a, b) => Number(b.changed) - Number(a.changed));

  const diffTableHtml =
    changedRows.length === 0
      ? '<p class="muted" style="margin:0 0 12px;font-size:13px">Tidak ada snapshot field sebelum/sesudah untuk aktivitas ini.</p>'
      : '<div class="table-wrap" style="max-height:260px;margin-bottom:14px">' +
        '<table><thead><tr><th>Field</th><th>Sebelum Perubahan</th><th>Setelah Perubahan</th></tr></thead><tbody>' +
        changedRows
          .map((r) => {
            const rowCls = r.changed ? ' style="background:var(--warn-bg)"' : '';
            return (
              `<tr${rowCls}>` +
              `<td class="mono" style="font-size:12px"><strong>${esc(r.key)}</strong></td>` +
              `<td style="font-size:12px;word-break:break-word">${esc(r.beforeStr)}</td>` +
              `<td style="font-size:12px;word-break:break-word">${r.changed ? '<strong>' + esc(r.afterStr) + '</strong>' : esc(r.afterStr)}</td>` +
              '</tr>'
            );
          })
          .join('') +
        '</tbody></table></div>';

  const beforeJson = beforeObj ? JSON.stringify(beforeObj, null, 2) : 'null (record baru)';
  const afterJson = afterObj ? JSON.stringify(afterObj, null, 2) : 'null (record dihapus)';

  bodyEl.innerHTML =
    '<div style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:12px">' +
    `<span class="badge badge-info">${esc(entry.module)}</span>` +
    `<span class="badge ${actionBadgeClass(entry.action)}">${esc(entry.action)}</span>` +
    `<span class="badge badge-neutral">${esc(entry.source === 'server' ? 'Server Verified' : 'Client + Synced')}</span>` +
    '</div>' +
    '<div class="sj-detail-grid" style="margin-bottom:14px">' +
    `<div class="sj-detail-item"><div class="sj-detail-label">Waktu Aktivitas (WIB)</div><div class="sj-detail-val mono">${esc(formatLegacyOrWibTimestamp(entry.timestamp_wib))} WIB</div></div>` +
    `<div class="sj-detail-item"><div class="sj-detail-label">User / Pelaku</div><div class="sj-detail-val">${esc(entry.actor || '-')} (${esc(entry.role || '-')})</div></div>` +
    `<div class="sj-detail-item"><div class="sj-detail-label">Entitas / Item</div><div class="sj-detail-val">${esc(entry.entityLabel || entry.entityId || '-')}</div></div>` +
    `<div class="sj-detail-item"><div class="sj-detail-label">ID Entitas</div><div class="sj-detail-val mono">${esc(entry.entityId || '-')}</div></div>` +
    `<div class="sj-detail-item" style="grid-column:1 / -1"><div class="sj-detail-label">Ringkasan Aktivitas</div><div class="sj-detail-val">${esc(entry.summary || '-')}</div></div>` +
    '</div>' +
    '<h4 style="margin:0 0 8px;font-size:13px">Perbandingan Field Sebelum vs Sesudah</h4>' +
    diffTableHtml +
    '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:10px">' +
    '<div><div class="sj-detail-label" style="margin-bottom:4px">Snapshot Sebelum (Before)</div>' +
    `<pre class="mono" style="margin:0;padding:10px;border-radius:8px;background:var(--surface-2);border:1px solid var(--border);font-size:11.5px;max-height:200px;overflow:auto;white-space:pre-wrap;word-break:break-word">${esc(beforeJson)}</pre></div>` +
    '<div><div class="sj-detail-label" style="margin-bottom:4px">Snapshot Sesudah (After)</div>' +
    `<pre class="mono" style="margin:0;padding:10px;border-radius:8px;background:var(--surface-2);border:1px solid var(--border);font-size:11.5px;max-height:200px;overflow:auto;white-space:pre-wrap;word-break:break-word">${esc(afterJson)}</pre></div>` +
    '</div>';

  modalEl.classList.add('open');
}

function canRestoreSoftDelete(d: any, entry: AuditLogEntry): boolean {
  if (!entry || entry.action !== 'SOFT_DELETE') return false;
  const mod = String(entry.module || '').toUpperCase();
  const eid = String(entry.entityId || '');
  if (!eid) return false;

  if (mod === 'MASTER_LOKASI') {
    const locKey = normLoc(eid);
    return Boolean(locKey && !(d.lokasi || []).some((l: string) => normLoc(l) === locKey));
  }
  if (mod === 'SUPPLIER') {
    const supKey = eid.trim().toUpperCase().replace(/\s+/g, ' ');
    return Boolean(
      supKey &&
        !(d.suppliers || []).some(
          (s: string) => String(s || '').trim().toUpperCase().replace(/\s+/g, ' ') === supKey
        )
    );
  }

  const fieldMap: Record<string, string> = {
    BARANG_MASUK: 'masuk',
    BARANG_KELUAR: 'keluar',
    PINDAH_LOKASI: 'pindah',
    DEFECT: 'defect',
    BATCH_EXPIRE: 'batches',
    SURAT_JALAN: 'inboundRegister',
    CYCLE_COUNT: 'cycleCounts',
    MASTER_BARANG: 'master',
  };
  const arrName = fieldMap[mod];
  if (!arrName || !Array.isArray(d[arrName])) return false;

  return d[arrName].some((rec: any) => {
    if (!rec || !rec.deleted_at) return false;
    if (rec.id && String(rec.id) === eid) return true;
    if (mod === 'MASTER_BARANG') {
      const mk = normSku(rec.sku) + '|' + normBarcode(rec.barcode);
      return mk === eid;
    }
    return false;
  });
}

function restoreSoftDeletedEntry(d: any, entry: AuditLogEntry): boolean {
  const mod = String(entry.module || '').toUpperCase();
  const eid = String(entry.entityId || '');
  if (!eid) return false;

  if (mod === 'MASTER_LOKASI') {
    const locKey = normLoc(eid);
    if (!locKey) return false;
    if (!Array.isArray(d.lokasi)) d.lokasi = [];
    if (!d.lokasi.some((l: string) => normLoc(l) === locKey)) {
      d.lokasi.push(locKey);
    }
    if (d.lokasiMeta && d.lokasiMeta[locKey]) {
      clearSoftDeleteMetadata(d.lokasiMeta[locKey]);
    }
    recordAuditEvent(d, {
      module: mod,
      action: 'RESTORE',
      entityId: locKey,
      entityLabel: locKey,
      summary: `Memulihkan lokasi rak ${locKey}`,
      before: entry.after,
      after: { lokasi: locKey, restored: true },
    });
    return true;
  }

  if (mod === 'SUPPLIER') {
    const supKey = eid.trim().toUpperCase().replace(/\s+/g, ' ');
    if (!supKey) return false;
    if (!Array.isArray(d.suppliers)) d.suppliers = [];
    if (
      !d.suppliers.some(
        (s: string) => String(s || '').trim().toUpperCase().replace(/\s+/g, ' ') === supKey
      )
    ) {
      d.suppliers.push(supKey);
    }
    if (d.supplierMeta && d.supplierMeta[supKey]) {
      clearSoftDeleteMetadata(d.supplierMeta[supKey]);
    }
    recordAuditEvent(d, {
      module: mod,
      action: 'RESTORE',
      entityId: supKey,
      entityLabel: supKey,
      summary: `Memulihkan supplier ${supKey}`,
      before: entry.after,
      after: { supplier: supKey, restored: true },
    });
    return true;
  }

  const fieldMap: Record<string, string> = {
    BARANG_MASUK: 'masuk',
    BARANG_KELUAR: 'keluar',
    PINDAH_LOKASI: 'pindah',
    DEFECT: 'defect',
    BATCH_EXPIRE: 'batches',
    SURAT_JALAN: 'inboundRegister',
    CYCLE_COUNT: 'cycleCounts',
    MASTER_BARANG: 'master',
  };
  const arrName = fieldMap[mod];
  if (!arrName || !Array.isArray(d[arrName])) return false;

  const target = d[arrName].find((rec: any) => {
    if (!rec || !rec.deleted_at) return false;
    if (rec.id && String(rec.id) === eid) return true;
    if (mod === 'MASTER_BARANG') {
      const mk = normSku(rec.sku) + '|' + normBarcode(rec.barcode);
      return mk === eid;
    }
    return false;
  });
  if (!target) return false;

  const beforeSnap = { ...target };
  clearSoftDeleteMetadata(target);
  recordAuditEvent(d, {
    module: mod,
    action: 'RESTORE',
    entityId: eid,
    entityLabel: entry.entityLabel || eid,
    summary: `Memulihkan data ${mod.toLowerCase().replace(/_/g, ' ')}: ${entry.entityLabel || eid}`,
    before: beforeSnap,
    after: target,
  });
  return true;
}

export function renderAuditTrail(root: HTMLElement, d: any, _an: any): void {
  const f = appState.auditFilter;
  const wid = appState.W.cur;
  const rev = Number(appState.sharedSyncState.revision || 0);
  const localLogs: AuditLogEntry[] = trimAuditLogs(Array.isArray(d.auditLogs) ? d.auditLogs : []);
  const whName = getWhMeta(wid).nama;
  const todayWib = formatWibDate(Date.now());
  const serverTotalMeta = appState.sharedSyncState.auditLogsMeta?.[wid]?.total || 0;
  const canUseServerPagination =
    getEffectiveRole() !== 'stockkeeper' &&
    appState.sharedSyncState.storageMode !== 'firestore' &&
    Boolean(window.__sgpCloud?.warehouse?.getAuditLogs) &&
    rev > 0;

  const filterKey = `${wid}:${rev}:${f.module}|${f.action}|${f.actor}|${f.from}|${f.to}|${f.q}`;
  let searchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let activeFetchKey = '';

  function buildFilterKey(): string {
    return `${wid}:${rev}:${f.module}|${f.action}|${f.actor}|${f.from}|${f.to}|${f.q}`;
  }

  function mergeWithPendingLocalLogs(serverItems: AuditLogEntry[]): AuditLogEntry[] {
    if (!appState.sharedSyncState.pending || localLogs.length === 0) return serverItems;
    const seen = new Set(serverItems.map((x) => x.id));
    const extras = localLogs.filter((x) => x && x.id && !seen.has(x.id));
    return extras.concat(serverItems);
  }

  const initialCached = serverAuditPageCache.get(filterKey);
  const displayLogs = initialCached ? mergeWithPendingLocalLogs(initialCached.items) : localLogs;

  const modules = initialCached?.modules?.length
    ? initialCached.modules
    : Array.from(new Set(displayLogs.map((l) => String(l.module || '').trim()).filter(Boolean))).sort();
  const actions = initialCached?.actions?.length
    ? initialCached.actions
    : Array.from(new Set(displayLogs.map((l) => String(l.action || '').trim()).filter(Boolean))).sort();
  const actors = initialCached?.actors?.length
    ? initialCached.actors
    : Array.from(new Set(displayLogs.map((l) => String(l.actor || '').trim()).filter(Boolean))).sort();

  const kpiTotalCount = initialCached ? initialCached.totalAll : Math.max(localLogs.length, serverTotalMeta);
  const kpiTodayCount = initialCached
    ? initialCached.todayCount
    : localLogs.filter((l) => String(l.timestamp_wib || '').startsWith(todayWib)).length;
  const kpiDeleteCount = initialCached
    ? initialCached.deleteCount
    : localLogs.filter((l) => l.action === 'SOFT_DELETE' || l.action === 'DELETE').length;

  function getFilteredLogs(): AuditLogEntry[] {
    const key = buildFilterKey();
    const cached = serverAuditPageCache.get(key);
    if (cached && canUseServerPagination) {
      return mergeWithPendingLocalLogs(cached.items);
    }
    const q = String(f.q || '').trim().toLowerCase();
    return localLogs.filter((l) => {
      if (f.module && f.module !== 'all' && l.module !== f.module) return false;
      if (f.action && f.action !== 'all' && l.action !== f.action) return false;
      if (f.actor && l.actor !== f.actor) return false;
      const isoDate = getWibIsoDateFromEntry(l);
      if (f.from && isoDate && isoDate < f.from) return false;
      if (f.to && isoDate && isoDate > f.to) return false;
      if (q) {
        const hay = [
          l.timestamp_wib,
          l.module,
          l.action,
          l.entityId,
          l.entityLabel,
          l.summary,
          l.actor,
          l.role,
          l.source,
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  root.innerHTML =
    pageHeaderHtml(
      'Riwayat Aktivitas & Audit Trail',
      `Jejak otomatis seluruh input, perubahan, transaksi, dan penghapusan (standar waktu WIB / Asia/Jakarta UTC+7 · ${whName}).`,
      '<button type="button" class="btn btn-sm" id="audit-copy-tsv">Salin TSV Audit</button>' +
        '<button type="button" class="btn btn-sm" id="audit-reset-filter">Reset Filter</button>'
    ) +
    `
    <div class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label">Total Log Tersimpan</div>
        <div class="kpi-value num" id="audit-kpi-total">${fmtNum(kpiTotalCount)}</div>
        <div class="kpi-sub">Maks. 1.500 log terbaru per gudang</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Aktivitas Hari Ini (WIB)</div>
        <div class="kpi-value num" id="audit-kpi-today">${fmtNum(kpiTodayCount)}</div>
        <div class="kpi-sub">${esc(todayWib)}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Riwayat Hapus (Soft Delete)</div>
        <div class="kpi-value num" id="audit-kpi-delete">${fmtNum(kpiDeleteCount)}</div>
        <div class="kpi-sub">Dapat diaudit &amp; dipulihkan</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">User / Pelaku Tercatat</div>
        <div class="kpi-value num" id="audit-kpi-actors">${fmtNum(actors.length)}</div>
        <div class="kpi-sub">Otomatis dari akun aktif</div>
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <h2 class="card-title">Filter Jejak Aktivitas</h2>
        <span class="muted" id="audit-count-label" style="font-size:12.5px"></span>
      </div>
      <div class="filter-bar" style="margin-bottom:12px">
        <div class="search-wrap" style="flex:1 1 220px;max-width:none">
          <input id="audit-q" type="search" class="input" placeholder="Cari waktu, modul, SKU/barang, ringkasan, pelaku…" value="${esc(f.q)}" />
        </div>
        <select id="audit-mod" class="input filter-select" aria-label="Filter modul">
          <option value="all">Semua Modul</option>
          ${modules.map((m) => `<option value="${esc(m)}"${f.module === m ? ' selected' : ''}>${esc(m)}</option>`).join('')}
        </select>
        <select id="audit-act" class="input filter-select" aria-label="Filter aksi">
          <option value="all">Semua Aksi</option>
          ${actions.map((a) => `<option value="${esc(a)}"${f.action === a ? ' selected' : ''}>${esc(a)}</option>`).join('')}
        </select>
        <select id="audit-actor" class="input filter-select" aria-label="Filter pelaku">
          <option value="">Semua Pelaku</option>
          ${actors.map((u) => `<option value="${esc(u)}"${f.actor === u ? ' selected' : ''}>${esc(u)}</option>`).join('')}
        </select>
        <input id="audit-from" type="date" class="input filter-date" value="${esc(f.from)}" title="Dari Tanggal (WIB)" aria-label="Dari tanggal" />
        <input id="audit-to" type="date" class="input filter-date" value="${esc(f.to)}" title="Sampai Tanggal (WIB)" aria-label="Sampai tanggal" />
      </div>

      <div id="audit-table-wrap"></div>
    </div>
  `;

  function updateKpisAndSelects(cached: CachedAuditPage): void {
    const kTotal = byId('audit-kpi-total');
    const kToday = byId('audit-kpi-today');
    const kDel = byId('audit-kpi-delete');
    const kAct = byId('audit-kpi-actors');
    if (kTotal) kTotal.textContent = fmtNum(cached.totalAll);
    if (kToday) kToday.textContent = fmtNum(cached.todayCount);
    if (kDel) kDel.textContent = fmtNum(cached.deleteCount);
    if (kAct) kAct.textContent = fmtNum(cached.actors.length);

    const syncSelect = (id: string, defaultLabel: string, defaultVal: string, vals: string[], curVal: string) => {
      const sel = byId(id) as HTMLSelectElement | null;
      if (!sel) return;
      sel.innerHTML =
        `<option value="${esc(defaultVal)}">${esc(defaultLabel)}</option>` +
        vals.map((v) => `<option value="${esc(v)}"${curVal === v ? ' selected' : ''}>${esc(v)}</option>`).join('');
    };
    syncSelect('audit-mod', 'Semua Modul', 'all', cached.modules, f.module);
    syncSelect('audit-act', 'Semua Aksi', 'all', cached.actions, f.action);
    syncSelect('audit-actor', 'Semua Pelaku', '', cached.actors, f.actor);
  }

  async function fetchServerAuditPage(appendNextPage = false): Promise<void> {
    if (!canUseServerPagination) return;
    const key = buildFilterKey();
    const existing = serverAuditPageCache.get(key);
    const offset = appendNextPage && existing ? existing.offsetLoaded : 0;
    if (!appendNextPage && existing) {
      updateKpisAndSelects(existing);
      paintTable();
      return;
    }
    const reqTag = `${key}:${offset}`;
    if (activeFetchKey === reqTag) return;
    activeFetchKey = reqTag;

    try {
      const res = await window.__sgpCloud.warehouse.getAuditLogs(
        {
          warehouseId: wid,
          offset,
          limit: AUDIT_PAGE_SIZE,
          module: f.module,
          action: f.action,
          actor: f.actor,
          from: f.from,
          to: f.to,
          q: f.q,
        },
        appState.appAuthToken || null
      );
      if (activeFetchKey === reqTag) activeFetchKey = '';
      if (!res || !res.ok || appState.currentTab !== 'audit' || buildFilterKey() !== key) return;
      const incomingItems = (Array.isArray(res.items) ? res.items : []) as AuditLogEntry[];
      const mergedItems = appendNextPage && existing ? existing.items.concat(incomingItems) : incomingItems;
      const nextEntry: CachedAuditPage = {
        totalAll: Number(res.totalAll || mergedItems.length),
        totalFiltered: Number(res.totalFiltered || mergedItems.length),
        todayCount: Number(res.todayCount || 0),
        deleteCount: Number(res.deleteCount || 0),
        modules: Array.isArray(res.modules) ? res.modules : [],
        actions: Array.isArray(res.actions) ? res.actions : [],
        actors: Array.isArray(res.actors) ? res.actors : [],
        items: mergedItems,
        hasMore: Boolean(res.hasMore),
        offsetLoaded: offset + incomingItems.length,
      };
      if (serverAuditPageCache.size > 20) {
        const firstKey = serverAuditPageCache.keys().next().value;
        if (firstKey !== undefined) serverAuditPageCache.delete(firstKey);
      }
      serverAuditPageCache.set(key, nextEntry);
      updateKpisAndSelects(nextEntry);
      paintTable();
    } catch {
      if (activeFetchKey === reqTag) activeFetchKey = '';
    }
  }

  function paintTable(): void {
    const key = buildFilterKey();
    const cached = canUseServerPagination ? serverAuditPageCache.get(key) : undefined;
    const filtered = getFilteredLogs();
    const totalBase = cached ? cached.totalAll : Math.max(localLogs.length, serverTotalMeta);
    const totalMatch = cached ? cached.totalFiltered : filtered.length;
    const lbl = byId('audit-count-label');
    if (lbl) lbl.textContent = `Menampilkan ${fmtNum(filtered.length)} dari ${fmtNum(totalMatch)} aktivitas (total tersimpan: ${fmtNum(totalBase)})`;

    const wrap = byId('audit-table-wrap');
    if (!wrap) return;
    if (filtered.length === 0) {
      wrap.innerHTML =
        '<div class="empty-state" style="padding:28px 16px"><p>Belum ada catatan aktivitas yang cocok dengan filter saat ini.</p></div>';
      return;
    }

    const shown = cached ? filtered : filtered.slice(0, 300);
    const hasMoreServer = Boolean(cached && cached.hasMore);
    wrap.innerHTML =
      '<div class="table-wrap"><table><thead><tr>' +
      '<th>Waktu (WIB)</th><th>Modul</th><th>Aksi</th><th>Entitas / Item</th><th>Ringkasan Perubahan</th><th>User (Pelaku)</th><th class="right">Aksi</th>' +
      '</tr></thead><tbody>' +
      shown
        .map((l) => {
          const restorable = canRestoreSoftDelete(d, l);
          return (
            '<tr>' +
            `<td class="num ts-cell">${esc(l.timestamp_wib || '-')}</td>` +
            `<td><span class="badge badge-neutral">${esc(l.module)}</span></td>` +
            `<td><span class="badge ${actionBadgeClass(l.action)}">${esc(l.action)}</span></td>` +
            `<td style="max-width:200px"><strong>${esc(l.entityLabel || l.entityId || '-')}</strong>` +
            (l.entityId && l.entityLabel !== l.entityId
              ? `<div class="muted mono" style="font-size:11px">${esc(l.entityId)}</div>`
              : '') +
            '</td>' +
            `<td style="max-width:300px;font-size:12.5px">${esc(l.summary || '-')}</td>` +
            `<td><div>${esc(l.actor || '-')}</div><div class="muted" style="font-size:11px">${esc(l.role || '')}</div></td>` +
            '<td class="right" style="white-space:nowrap">' +
            `<button type="button" class="btn btn-sm" data-audit-detail="${esc(l.id)}">Detail Diff</button>` +
            (restorable
              ? ` <button type="button" class="btn btn-sm btn-primary" data-audit-restore="${esc(l.id)}">Pulihkan</button>`
              : '') +
            '</td>' +
            '</tr>'
          );
        })
        .join('') +
      '</tbody></table></div>' +
      (hasMoreServer
        ? `<div style="display:flex;justify-content:space-between;align-items:center;margin-top:10px;gap:10px;flex-wrap:wrap">` +
          `<span class="muted" style="font-size:12px">Menampilkan ${fmtNum(shown.length)} dari ${fmtNum(totalMatch)} aktivitas.</span>` +
          `<button type="button" class="btn btn-sm" id="audit-load-more">Muat ${Math.min(AUDIT_PAGE_SIZE, totalMatch - shown.length)} Log Lebih Lama</button></div>`
        : !cached && filtered.length > 300
        ? `<p class="muted" style="margin:8px 0 0;font-size:12px">Menampilkan 300 log terbaru dari ${fmtNum(filtered.length)} hasil. Gunakan filter untuk mempersempit pencarian.</p>`
        : '');

    const loadMoreBtn = byId('audit-load-more');
    if (loadMoreBtn) {
      loadMoreBtn.addEventListener('click', () => {
        loadMoreBtn.setAttribute('disabled', 'disabled');
        loadMoreBtn.textContent = 'Memuat…';
        void fetchServerAuditPage(true);
      });
    }

    wrap.querySelectorAll('[data-audit-detail]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-audit-detail') || '';
        const found = filtered.find((x) => x.id === id);
        if (found) openAuditDiffModal(found);
      });
    });

    wrap.querySelectorAll('[data-audit-restore]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-audit-restore') || '';
        const found = filtered.find((x) => x.id === id);
        if (!found) return;
        confirmDialog(
          'Pulihkan Data Terhapus?',
          `Data <strong>${esc(found.entityLabel || found.entityId)}</strong> pada modul <strong>${esc(found.module)}</strong> akan dipulihkan ke daftar aktif.`,
          () => {
            if (restoreSoftDeletedEntry(d, found)) {
              writeWarehouseData(appState.W.cur, d);
              showToast('Data berhasil dipulihkan dan dicatat di Audit Trail', 'ok');
              renderApp();
            } else {
              showToast('Data tidak ditemukan atau sudah dipulihkan sebelumnya.', 'warn');
            }
          },
          false
        );
      });
    });
  }

  byId('audit-q')?.addEventListener('input', (e) => {
    f.q = (e.target as HTMLInputElement).value;
    paintTable();
    if (canUseServerPagination) {
      if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
      searchDebounceTimer = setTimeout(() => {
        void fetchServerAuditPage(false);
      }, 250);
    }
  });
  byId('audit-mod')?.addEventListener('change', (e) => {
    f.module = (e.target as HTMLSelectElement).value;
    paintTable();
    if (canUseServerPagination) void fetchServerAuditPage(false);
  });
  byId('audit-act')?.addEventListener('change', (e) => {
    f.action = (e.target as HTMLSelectElement).value;
    paintTable();
    if (canUseServerPagination) void fetchServerAuditPage(false);
  });
  byId('audit-actor')?.addEventListener('change', (e) => {
    f.actor = (e.target as HTMLSelectElement).value;
    paintTable();
    if (canUseServerPagination) void fetchServerAuditPage(false);
  });
  byId('audit-from')?.addEventListener('change', (e) => {
    f.from = (e.target as HTMLInputElement).value;
    paintTable();
    if (canUseServerPagination) void fetchServerAuditPage(false);
  });
  byId('audit-to')?.addEventListener('change', (e) => {
    f.to = (e.target as HTMLInputElement).value;
    paintTable();
    if (canUseServerPagination) void fetchServerAuditPage(false);
  });

  byId('audit-reset-filter')?.addEventListener('click', () => {
    appState.auditFilter = { q: '', module: 'all', action: 'all', actor: '', from: '', to: '' };
    renderApp();
  });

  byId('audit-copy-tsv')?.addEventListener('click', () => {
    const filtered = getFilteredLogs();
    openCopyTSV(
      `Audit Trail · ${whName}`,
      ['Waktu (WIB)', 'Modul', 'Aksi', 'Entitas', 'ID Entitas', 'Ringkasan', 'Pelaku', 'Role', 'Sumber'],
      filtered.map((l) => [
        l.timestamp_wib,
        l.module,
        l.action,
        l.entityLabel,
        l.entityId,
        l.summary,
        l.actor,
        l.role,
        l.source,
      ])
    );
  });

  paintTable();
  if (canUseServerPagination && (serverTotalMeta > localLogs.length || f.module !== 'all' || f.action !== 'all' || f.actor || f.from || f.to || f.q)) {
    void fetchServerAuditPage(false);
  }
}

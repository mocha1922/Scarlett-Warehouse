import {
  OVERTIME_ACTIVITY_PRESETS,
  OVERTIME_STATUS_META,
  OVERTIME_TEAMS,
  calculateOvertimeTotal,
  computeDateRangePreset,
  csvSafeCell,
  formatHours,
  formatRupiah,
  getCurrentWibIsoDate,
  getCurrentWibYearMonth,
  normalizeOvertimeTeam,
  roundHours,
  type EmployeeDTO,
  type MonthlyPivotReport,
  type OvertimeAccessDTO,
  type OvertimeDashboardDTO,
  type OvertimeEntryDTO,
  type OvertimeStatus,
  type OvertimeTeam,
} from '../core/overtime.ts';
import {
  createOvertimeBatch,
  createOvertimeEmployee,
  deactivateOvertimeEmployee,
  deleteOvertimeEntry,
  deleteOvertimeGrant,
  fetchMonthlyOvertimeReport,
  fetchOvertimeAccess,
  fetchOvertimeAudit,
  fetchOvertimeDashboard,
  fetchOvertimeEmployees,
  fetchOvertimeEntries,
  fetchOvertimeSettings,
  importOvertimeEmployees,
  startOvertimeLiveWatcher,
  transitionOvertimeStatus,
  updateOvertimeEmployee,
  updateOvertimeEntry,
  updateOvertimeSettings,
  upsertOvertimeGrant,
  type OvertimeAuditItem,
  type OvertimeGrantPublic,
  type OvertimeSettingsDTO,
} from '../services/overtimeApi.ts';
import { appState } from '../state/store.ts';
import { showToast } from '../ui/feedback.ts';
import { esc } from '../utils/format.ts';
import './overtimeView.css';

type SubTab = 'dashboard' | 'entries' | 'monthly' | 'employees' | 'settings';

interface OvertimeViewState {
  subTab: SubTab;
  access: OvertimeAccessDTO | null;
  liveConnected: boolean;
  // Dashboard filters
  dashPreset: 'today' | 'week' | 'month' | 'custom';
  dashFrom: string;
  dashTo: string;
  dashTeam: string;
  dashSite: string;
  dashEmployee: string;
  dashStatus: string;
  dashboard: OvertimeDashboardDTO | null;
  // Entries filters
  entFrom: string;
  entTo: string;
  entTeam: string;
  entSite: string;
  entStatus: string;
  entQ: string;
  entSortBy: 'date' | 'hours' | 'total' | 'name';
  entSortDir: 'asc' | 'desc';
  entPage: number;
  entLimit: number;
  entriesData: {
    totalItems: number;
    totalPages: number;
    filteredHours: number;
    filteredAmount: number;
    items: OvertimeEntryDTO[];
  } | null;
  // Monthly report
  repMonth: string;
  repTeam: string;
  repSite: string;
  repIncludeDrafts: boolean;
  reportData: {
    month: string;
    sites: string[];
    pivot: MonthlyPivotReport;
    entries: OvertimeEntryDTO[];
  } | null;
  // Employees
  empTeam: string;
  empStatus: string;
  empQ: string;
  employees: EmployeeDTO[];
  // Settings & Audit
  settings: OvertimeSettingsDTO | null;
  grants: OvertimeGrantPublic[];
  auditPage: number;
  auditAction: string;
  auditQ: string;
  auditData: {
    totalItems: number;
    totalPages: number;
    items: OvertimeAuditItem[];
  } | null;
}

const initMonth = computeDateRangePreset('month', getCurrentWibIsoDate());
const state: OvertimeViewState = {
  subTab: 'dashboard',
  access: null,
  liveConnected: false,
  dashPreset: 'month',
  dashFrom: initMonth.from,
  dashTo: initMonth.to,
  dashTeam: 'ALL',
  dashSite: 'ALL',
  dashEmployee: '',
  dashStatus: 'ALL',
  dashboard: null,
  entFrom: initMonth.from,
  entTo: initMonth.to,
  entTeam: 'ALL',
  entSite: 'ALL',
  entStatus: 'ALL',
  entQ: '',
  entSortBy: 'date',
  entSortDir: 'desc',
  entPage: 1,
  entLimit: 25,
  entriesData: null,
  repMonth: getCurrentWibYearMonth(),
  repTeam: 'ALL',
  repSite: 'ALL',
  repIncludeDrafts: true,
  reportData: null,
  empTeam: 'ALL',
  empStatus: 'active',
  empQ: '',
  employees: [],
  settings: null,
  grants: [],
  auditPage: 1,
  auditAction: 'ALL',
  auditQ: '',
  auditData: null,
};

let stopWatcher: (() => void) | null = null;
let renderToken = 0;

function stopLiveWatcherIfAny(): void {
  if (stopWatcher) {
    stopWatcher();
    stopWatcher = null;
  }
}

function getOrCreateModalRoot(): HTMLElement {
  let el = document.getElementById('ot-modal-backdrop');
  if (!el) {
    el = document.createElement('div');
    el.id = 'ot-modal-backdrop';
    el.className = 'ot-modal-backdrop';
    el.addEventListener('click', (e) => {
      if (e.target === el) closeOtModal();
    });
    document.body.appendChild(el);
  }
  return el;
}

function closeOtModal(): void {
  const el = document.getElementById('ot-modal-backdrop');
  if (el) {
    el.classList.remove('open');
    el.innerHTML = '';
  }
}

function openOtModal(html: string, small = false): HTMLElement {
  const root = getOrCreateModalRoot();
  root.innerHTML = `<div class="ot-modal${small ? ' ot-modal-sm' : ''}">${html}</div>`;
  root.classList.add('open');
  root.querySelectorAll('[data-ot-close]').forEach((btn) => {
    btn.addEventListener('click', closeOtModal);
  });
  return root;
}

function statusBadge(status: OvertimeStatus): string {
  const meta = OVERTIME_STATUS_META[status] || OVERTIME_STATUS_META.DRAFT;
  return `<span class="badge ${meta.badgeClass}" title="${esc(meta.desc)}">${esc(meta.label)}</span>`;
}

function teamBadge(team: OvertimeTeam): string {
  const cls = team === 'A' ? 'badge-info' : team === 'B' ? 'badge-ok' : 'badge-warn';
  return `<span class="badge ${cls}">Tim ${esc(team)}</span>`;
}

function allowedTeamOptionsHtml(selected: string, includeAll = true): string {
  const teams = state.access?.allowedTeams || [];
  let html = includeAll && teams.length > 1 ? `<option value="ALL"${selected === 'ALL' ? ' selected' : ''}>Semua Tim (${teams.join(', ')})</option>` : '';
  for (const t of teams) {
    html += `<option value="${t}"${selected === t ? ' selected' : ''}>Tim ${t}</option>`;
  }
  return html;
}

function makeIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return 'otb_' + crypto.randomUUID();
  }
  return 'otb_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
}

// === Entry Point ===
export function renderOvertimeView(root: HTMLElement): void {
  const myToken = ++renderToken;
  root.innerHTML = `<div class="card"><p class="muted" style="margin:0">Memeriksa akses & memuat modul Lemburan Inventory…</p></div>`;

  void (async () => {
    const access = await fetchOvertimeAccess(true);
    if (myToken !== renderToken || appState.currentTab !== 'lemburan') {
      stopLiveWatcherIfAny();
      return;
    }
    if (!access || !access.allowed) {
      stopLiveWatcherIfAny();
      root.innerHTML = `<div class="empty-state"><h3>Akses Lemburan Inventory Dibatasi</h3>
        <p>Anda tidak memiliki izin untuk membuka menu ini. Hubungi Super Admin untuk pengaturan izin PIN & tim.</p></div>`;
      return;
    }
    state.access = access;
    if ((state.subTab === 'employees' || state.subTab === 'settings') && !access.canManageSettings) {
      state.subTab = 'dashboard';
    }
    if (access.allowedTeams.length === 1) {
      state.dashTeam = access.allowedTeams[0];
      state.entTeam = access.allowedTeams[0];
      state.repTeam = access.allowedTeams[0];
    }

    stopLiveWatcherIfAny();
    stopWatcher = startOvertimeLiveWatcher({
      liveChannel: access.liveChannel,
      liveEnabled: access.liveEnabled,
      currentRevision: access.revision,
      onStatus: (connected) => {
        state.liveConnected = connected;
        const dot = document.getElementById('ot-live-dot');
        const txt = document.getElementById('ot-live-txt');
        if (dot) dot.classList.toggle('connected', connected);
        if (txt) txt.textContent = connected ? 'Live Sync' : 'Auto Sync';
      },
      onRevision: () => {
        if (appState.currentTab !== 'lemburan') {
          stopLiveWatcherIfAny();
          return;
        }
        void loadActiveSubTab(root, true);
      },
    });

    await loadActiveSubTab(root, false);
  })();
}

async function loadActiveSubTab(root: HTMLElement, silent: boolean): Promise<void> {
  const access = state.access;
  if (!access || !access.allowed) return;
  if (!silent) renderShell(root, true);

  try {
    if (state.subTab === 'dashboard') {
      const dash = await fetchOvertimeDashboard({
        from: state.dashFrom,
        to: state.dashTo,
        team: state.dashTeam,
        site: state.dashSite,
        employee: state.dashEmployee,
        status: state.dashStatus,
      });
      state.dashboard = dash;
      if (state.access) state.access.hourlyRate = dash.hourlyRate;
    } else if (state.subTab === 'entries') {
      const res = await fetchOvertimeEntries({
        page: state.entPage,
        limit: state.entLimit,
        from: state.entFrom,
        to: state.entTo,
        team: state.entTeam,
        site: state.entSite,
        status: state.entStatus,
        q: state.entQ,
        sortBy: state.entSortBy,
        sortDir: state.entSortDir,
      });
      state.entriesData = res;
      state.entPage = res.page;
    } else if (state.subTab === 'monthly') {
      const res = await fetchMonthlyOvertimeReport({
        month: state.repMonth,
        team: state.repTeam,
        site: state.repSite,
        includeDrafts: state.repIncludeDrafts,
      });
      state.reportData = res;
    } else if (state.subTab === 'employees') {
      const res = await fetchOvertimeEmployees({
        team: state.empTeam,
        status: state.empStatus,
        q: state.empQ,
      });
      state.employees = res.items;
    } else if (state.subTab === 'settings') {
      const [sRes, aRes] = await Promise.all([
        fetchOvertimeSettings(),
        fetchOvertimeAudit({
          page: state.auditPage,
          limit: 20,
          action: state.auditAction,
          q: state.auditQ,
        }),
      ]);
      state.settings = sRes.settings;
      state.grants = sRes.grants;
      state.auditData = aRes;
      if (state.access) state.access.hourlyRate = sRes.settings.hourlyRate;
    }
  } catch (err: any) {
    if (!silent) showToast(err?.message || 'Gagal memuat data lemburan.', 'err');
  }

  if (appState.currentTab !== 'lemburan') {
    stopLiveWatcherIfAny();
    return;
  }
  renderShell(root, false);
}

function renderShell(root: HTMLElement, loading: boolean): void {
  const access = state.access!;
  const tabs: Array<{ id: SubTab; label: string }> = [
    { id: 'dashboard', label: 'Dashboard' },
    { id: 'entries', label: 'Detail & Rekap' },
    { id: 'monthly', label: 'Laporan Bulanan' },
  ];
  if (access.canManageEmployees) tabs.push({ id: 'employees', label: 'Master Karyawan' });
  if (access.canManageSettings) tabs.push({ id: 'settings', label: 'Pengaturan & Audit' });

  const bodyHtml = loading
    ? `<div class="card"><p class="muted" style="margin:0">Memuat data…</p></div>`
    : state.subTab === 'dashboard'
      ? renderDashboardHtml()
      : state.subTab === 'entries'
        ? renderEntriesHtml()
        : state.subTab === 'monthly'
          ? renderMonthlyHtml()
          : state.subTab === 'employees'
            ? renderEmployeesHtml()
            : renderSettingsHtml();

  root.innerHTML = `<div class="ot-shell">
    <div class="ot-topbar">
      <div class="ot-title-block">
        <h2>Lemburan Inventory</h2>
        <div class="ot-title-meta">
          <span class="badge badge-info">${esc(access.label || 'Admin')}</span>
          <span>Akses Tim: <strong>${esc(access.allowedTeams.join(', '))}</strong></span>
          <span>Tarif aktif: <strong class="num">${esc(formatRupiah(access.hourlyRate))}/jam</strong></span>
          <span><span id="ot-live-dot" class="ot-live-dot${state.liveConnected ? ' connected' : ''}"></span><span id="ot-live-txt">${state.liveConnected ? 'Live Sync' : 'Auto Sync'}</span></span>
        </div>
      </div>
      <div class="ot-actions">
        <button type="button" class="btn btn-primary" id="ot-btn-new-batch">+ Input Lembur</button>
      </div>
    </div>

    <div class="seg-group" role="tablist" aria-label="Menu Lemburan Inventory">
      ${tabs
        .map(
          (t) =>
            `<button type="button" class="seg-btn${state.subTab === t.id ? ' active' : ''}" data-ot-subtab="${t.id}">${esc(t.label)}</button>`
        )
        .join('')}
    </div>

    <div id="ot-subtab-body">${bodyHtml}</div>
  </div>`;

  // Wire shell events
  root.querySelectorAll('[data-ot-subtab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.getAttribute('data-ot-subtab') as SubTab;
      if (next && next !== state.subTab) {
        state.subTab = next;
        void loadActiveSubTab(root, false);
      }
    });
  });
  document.getElementById('ot-btn-new-batch')?.addEventListener('click', () => {
    void openBatchInputModal(root);
  });

  if (!loading) {
    if (state.subTab === 'dashboard') bindDashboardEvents(root);
    else if (state.subTab === 'entries') bindEntriesEvents(root);
    else if (state.subTab === 'monthly') bindMonthlyEvents(root);
    else if (state.subTab === 'employees') bindEmployeesEvents(root);
    else if (state.subTab === 'settings') bindSettingsEvents(root);
  }
}

// === 1. DASHBOARD ===
function renderDashboardHtml(): string {
  const d = state.dashboard;
  if (!d) return `<div class="empty-state"><h3>Belum ada data dashboard</h3><p>Pastikan koneksi Neon PostgreSQL aktif lalu muat ulang.</p></div>`;

  const maxHours = Math.max(1, d.byTeam.A.totalHours, d.byTeam.B.totalHours, d.byTeam.C.totalHours);
  const maxAmount = Math.max(1, d.byTeam.A.totalAmount, d.byTeam.B.totalAmount, d.byTeam.C.totalAmount);
  const allowedTeams = state.access?.allowedTeams || ['A', 'B', 'C'];
  const siteOpts = d.sites.map((s) => `<option value="${esc(s)}"${state.dashSite === s ? ' selected' : ''}>${esc(s)}</option>`).join('');

  return `
    <div class="card">
      <div class="ot-preset-row">
        <button type="button" class="btn btn-sm${state.dashPreset === 'today' ? ' btn-primary' : ''}" data-ot-preset="today">Hari Ini</button>
        <button type="button" class="btn btn-sm${state.dashPreset === 'week' ? ' btn-primary' : ''}" data-ot-preset="week">Minggu Ini</button>
        <button type="button" class="btn btn-sm${state.dashPreset === 'month' ? ' btn-primary' : ''}" data-ot-preset="month">Bulan Ini</button>
      </div>
      <div class="ot-filter-bar">
        <div class="field"><label>Dari Tanggal</label><input type="date" class="input" id="ot-df-from" value="${esc(state.dashFrom)}" /></div>
        <div class="field"><label>Sampai Tanggal</label><input type="date" class="input" id="ot-df-to" value="${esc(state.dashTo)}" /></div>
        <div class="field"><label>Tim</label><select class="input" id="ot-df-team">${allowedTeamOptionsHtml(state.dashTeam)}</select></div>
        <div class="field"><label>Site</label><select class="input" id="ot-df-site"><option value="ALL">Semua Site</option>${siteOpts}</select></div>
        <div class="field"><label>Status</label><select class="input" id="ot-df-status">
          <option value="ALL"${state.dashStatus === 'ALL' ? ' selected' : ''}>Semua Status</option>
          ${Object.entries(OVERTIME_STATUS_META).map(([k, m]) => `<option value="${k}"${state.dashStatus === k ? ' selected' : ''}>${esc(m.label)}</option>`).join('')}
        </select></div>
        <div class="field ot-grow"><label>Nama / ID Karyawan</label><input type="search" class="input" id="ot-df-emp" value="${esc(state.dashEmployee)}" placeholder="Cari nama atau Employee ID…" /></div>
        <div><button type="button" class="btn btn-primary" id="ot-df-apply">Terapkan</button></div>
      </div>
    </div>

    <div class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-top"><span class="kpi-label">Karyawan Lembur</span></div>
        <div class="kpi-value num">${d.totalEmployees}</div>
        <div class="kpi-sub">Periode ${esc(d.from)} s/d ${esc(d.to)}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-top"><span class="kpi-label">Total Jam Lembur</span></div>
        <div class="kpi-value num">${esc(formatHours(d.totalHours))} <span style="font-size:14px;font-weight:500">jam</span></div>
        <div class="kpi-sub">Akumulasi jam sesuai filter</div>
      </div>
      <div class="kpi-card ok">
        <div class="kpi-top"><span class="kpi-label">Total Biaya Lembur</span></div>
        <div class="kpi-value num">${esc(formatRupiah(d.totalAmount))}</div>
        <div class="kpi-sub">Tarif tersimpan per transaksi</div>
      </div>
      <div class="kpi-card${d.pendingApprovalCount > 0 && state.access?.canApprove ? ' warn' : ''}">
        <div class="kpi-top"><span class="kpi-label">Jumlah Transaksi</span>${d.pendingApprovalCount > 0 ? `<span class="kpi-tag">${d.pendingApprovalCount} menunggu</span>` : ''}</div>
        <div class="kpi-value num">${d.totalTransactions}</div>
        <div class="kpi-sub">Submitted menunggu approval: ${d.pendingApprovalCount}</div>
      </div>
    </div>

    <div class="ot-team-grid">
      ${OVERTIME_TEAMS.filter((t) => allowedTeams.includes(t))
        .map((t) => {
          const s = d.byTeam[t];
          const pct = Math.round((s.totalAmount / maxAmount) * 100);
          return `<div class="ot-team-card">
            <div class="ot-team-card-head">
              ${teamBadge(t)}
              <span class="muted" style="font-size:12px">${s.employeesCount} karyawan · ${s.transactionsCount} transaksi</span>
            </div>
            <div class="ot-team-card-val num">${esc(formatRupiah(s.totalAmount))}</div>
            <div class="ot-team-card-sub">
              <span>Total jam</span>
              <strong class="num">${esc(formatHours(s.totalHours))} jam</strong>
            </div>
            <div class="ot-bar-track"><div class="ot-bar-fill team-${t}" style="width:${pct}%"></div></div>
          </div>`;
        })
        .join('')}
    </div>

    <div class="ot-compare-grid">
      <div class="card">
        <div class="card-header"><h3 class="card-title">Perbandingan Jam Lembur Antar-Tim</h3></div>
        ${OVERTIME_TEAMS.filter((t) => allowedTeams.includes(t))
          .map((t) => {
            const s = d.byTeam[t];
            const w = Math.round((s.totalHours / maxHours) * 100);
            return `<div class="ot-compare-row">
              <div class="ot-compare-label"><span>Tim ${t}</span><strong class="num">${esc(formatHours(s.totalHours))} jam</strong></div>
              <div class="ot-bar-track"><div class="ot-bar-fill team-${t}" style="width:${w}%"></div></div>
            </div>`;
          })
          .join('')}
      </div>
      <div class="card">
        <div class="card-header"><h3 class="card-title">Perbandingan Biaya Lembur Antar-Tim</h3></div>
        ${OVERTIME_TEAMS.filter((t) => allowedTeams.includes(t))
          .map((t) => {
            const s = d.byTeam[t];
            const w = Math.round((s.totalAmount / maxAmount) * 100);
            return `<div class="ot-compare-row">
              <div class="ot-compare-label"><span>Tim ${t}</span><strong class="num">${esc(formatRupiah(s.totalAmount))}</strong></div>
              <div class="ot-bar-track"><div class="ot-bar-fill team-${t}" style="width:${w}%"></div></div>
            </div>`;
          })
          .join('')}
      </div>
    </div>
  `;
}

function bindDashboardEvents(root: HTMLElement): void {
  root.querySelectorAll('[data-ot-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = btn.getAttribute('data-ot-preset') as 'today' | 'week' | 'month';
      const r = computeDateRangePreset(p, getCurrentWibIsoDate());
      state.dashPreset = p;
      state.dashFrom = r.from;
      state.dashTo = r.to;
      void loadActiveSubTab(root, false);
    });
  });
  document.getElementById('ot-df-apply')?.addEventListener('click', () => {
    state.dashPreset = 'custom';
    state.dashFrom = (document.getElementById('ot-df-from') as HTMLInputElement).value;
    state.dashTo = (document.getElementById('ot-df-to') as HTMLInputElement).value;
    state.dashTeam = (document.getElementById('ot-df-team') as HTMLSelectElement).value;
    state.dashSite = (document.getElementById('ot-df-site') as HTMLSelectElement).value;
    state.dashStatus = (document.getElementById('ot-df-status') as HTMLSelectElement).value;
    state.dashEmployee = (document.getElementById('ot-df-emp') as HTMLInputElement).value.trim();
    void loadActiveSubTab(root, false);
  });
}

// === 2. DETAIL & REKAP TABLE ===
function renderEntriesHtml(): string {
  const ed = state.entriesData;
  const isSuper = Boolean(state.access?.canApprove);
  const items = ed?.items || [];
  const sortArrow = (col: string) =>
    state.entSortBy === col ? (state.entSortDir === 'asc' ? ' ▲' : ' ▼') : '';

  const rowsHtml = items.length
    ? items
        .map((r) => {
          const canEdit = isSuper
            ? r.status !== 'LOCKED'
            : r.status !== 'APPROVED' && r.status !== 'LOCKED';
          const canDel = isSuper ? true : r.status === 'DRAFT' || r.status === 'REJECTED';
          const btns: string[] = [];
          if (canEdit) btns.push(`<button type="button" class="btn btn-sm" data-ot-edit="${esc(r.id)}">Edit</button>`);
          if (r.status === 'DRAFT' || r.status === 'REJECTED') {
            btns.push(`<button type="button" class="btn btn-sm btn-primary" data-ot-status="${esc(r.id)}" data-act="SUBMIT">Submit</button>`);
          }
          if (isSuper && (r.status === 'SUBMITTED' || r.status === 'DRAFT')) {
            btns.push(`<button type="button" class="btn btn-sm btn-primary" data-ot-status="${esc(r.id)}" data-act="APPROVE">Approve</button>`);
          }
          if (isSuper && (r.status === 'SUBMITTED' || r.status === 'APPROVED')) {
            btns.push(`<button type="button" class="btn btn-sm" data-ot-status="${esc(r.id)}" data-act="REJECT">Reject</button>`);
          }
          if (isSuper && r.status === 'APPROVED') {
            btns.push(`<button type="button" class="btn btn-sm" data-ot-status="${esc(r.id)}" data-act="LOCK">Lock</button>`);
          }
          if (isSuper && r.status === 'LOCKED') {
            btns.push(`<button type="button" class="btn btn-sm" data-ot-status="${esc(r.id)}" data-act="UNLOCK">Unlock</button>`);
          }
          if (canDel) {
            btns.push(`<button type="button" class="btn btn-sm btn-danger" data-ot-del="${esc(r.id)}">Hapus</button>`);
          }
          return `<tr>
            <td class="mono">${esc(r.overtimeDate)}</td>
            <td class="mono">${esc(r.employeeId)}</td>
            <td><strong>${esc(r.employeeName)}</strong><div class="muted" style="font-size:11.5px">${esc(r.activity)}${r.rejectionReason ? ` · <span style="color:var(--err-text)">Ditolak: ${esc(r.rejectionReason)}</span>` : ''}</div></td>
            <td>${teamBadge(r.team)}</td>
            <td>${esc(r.position || '-')}</td>
            <td>${esc(r.site || '-')}</td>
            <td class="num" style="text-align:right"><strong>${esc(formatHours(r.hours))}</strong></td>
            <td class="num" style="text-align:right">${esc(formatRupiah(r.ratePerHour))}</td>
            <td class="num" style="text-align:right"><strong>${esc(formatRupiah(r.totalAmount))}</strong></td>
            <td>${statusBadge(r.status)}</td>
            <td><div class="ot-action-btns">${btns.join('')}</div></td>
          </tr>`;
        })
        .join('')
    : `<tr><td colspan="11" style="text-align:center;padding:24px" class="muted">Tidak ada transaksi lembur pada filter aktif.</td></tr>`;

  return `<div class="card">
    <div class="ot-filter-bar" style="margin-bottom:12px">
      <div class="field"><label>Dari Tanggal</label><input type="date" class="input" id="ot-ef-from" value="${esc(state.entFrom)}" /></div>
      <div class="field"><label>Sampai Tanggal</label><input type="date" class="input" id="ot-ef-to" value="${esc(state.entTo)}" /></div>
      <div class="field"><label>Tim</label><select class="input" id="ot-ef-team">${allowedTeamOptionsHtml(state.entTeam)}</select></div>
      <div class="field"><label>Status</label><select class="input" id="ot-ef-status">
        <option value="ALL"${state.entStatus === 'ALL' ? ' selected' : ''}>Semua</option>
        ${Object.entries(OVERTIME_STATUS_META).map(([k, m]) => `<option value="${k}"${state.entStatus === k ? ' selected' : ''}>${esc(m.label)}</option>`).join('')}
      </select></div>
      <div class="field ot-grow"><label>Cari Nama / ID / Aktivitas</label><input type="search" class="input" id="ot-ef-q" value="${esc(state.entQ)}" placeholder="Nama, Employee ID, atau aktivitas…" /></div>
      <div><button type="button" class="btn btn-primary" id="ot-ef-apply">Filter</button></div>
    </div>

    <div class="ot-subtotal-strip">
      <span>Menampilkan <strong class="num">${items.length}</strong> dari <strong class="num">${ed?.totalItems || 0}</strong> transaksi</span>
      <span>Total Jam Filter: <strong class="num">${esc(formatHours(ed?.filteredHours || 0))} jam</strong></span>
      <span>Total Biaya Filter: <strong class="num">${esc(formatRupiah(ed?.filteredAmount || 0))}</strong></span>
    </div>

    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th><button type="button" class="ot-sort-btn" data-ot-sort="date">Tanggal${sortArrow('date')}</button></th>
            <th>Employee ID</th>
            <th><button type="button" class="ot-sort-btn" data-ot-sort="name">Nama & Aktivitas${sortArrow('name')}</button></th>
            <th>Tim</th>
            <th>Jabatan</th>
            <th>Site</th>
            <th style="text-align:right"><button type="button" class="ot-sort-btn" data-ot-sort="hours">Jam${sortArrow('hours')}</button></th>
            <th style="text-align:right">Tarif/Jam</th>
            <th style="text-align:right"><button type="button" class="ot-sort-btn" data-ot-sort="total">Total${sortArrow('total')}</button></th>
            <th>Status</th>
            <th>Aksi</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>

    <div class="ot-pagination">
      <span class="muted">Halaman ${ed?.page || 1} dari ${ed?.totalPages || 1}</span>
      <div class="ot-actions">
        <button type="button" class="btn btn-sm" id="ot-ent-prev"${(ed?.page || 1) <= 1 ? ' disabled' : ''}>← Sebelumnya</button>
        <button type="button" class="btn btn-sm" id="ot-ent-next"${(ed?.page || 1) >= (ed?.totalPages || 1) ? ' disabled' : ''}>Berikutnya →</button>
      </div>
    </div>
  </div>`;
}

function bindEntriesEvents(root: HTMLElement): void {
  document.getElementById('ot-ef-apply')?.addEventListener('click', () => {
    state.entFrom = (document.getElementById('ot-ef-from') as HTMLInputElement).value;
    state.entTo = (document.getElementById('ot-ef-to') as HTMLInputElement).value;
    state.entTeam = (document.getElementById('ot-ef-team') as HTMLSelectElement).value;
    state.entStatus = (document.getElementById('ot-ef-status') as HTMLSelectElement).value;
    state.entQ = (document.getElementById('ot-ef-q') as HTMLInputElement).value.trim();
    state.entPage = 1;
    void loadActiveSubTab(root, false);
  });
  root.querySelectorAll('[data-ot-sort]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const col = btn.getAttribute('data-ot-sort') as OvertimeViewState['entSortBy'];
      if (state.entSortBy === col) state.entSortDir = state.entSortDir === 'asc' ? 'desc' : 'asc';
      else {
        state.entSortBy = col;
        state.entSortDir = 'desc';
      }
      state.entPage = 1;
      void loadActiveSubTab(root, false);
    });
  });
  document.getElementById('ot-ent-prev')?.addEventListener('click', () => {
    if (state.entPage > 1) {
      state.entPage -= 1;
      void loadActiveSubTab(root, false);
    }
  });
  document.getElementById('ot-ent-next')?.addEventListener('click', () => {
    if (state.entriesData && state.entPage < state.entriesData.totalPages) {
      state.entPage += 1;
      void loadActiveSubTab(root, false);
    }
  });

  root.querySelectorAll('[data-ot-edit]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-ot-edit') || '';
      const entry = state.entriesData?.items.find((x) => x.id === id);
      if (entry) openEditEntryModal(root, entry);
    });
  });

  root.querySelectorAll('[data-ot-status]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-ot-status') || '';
      const act = btn.getAttribute('data-act') as 'SUBMIT' | 'APPROVE' | 'REJECT' | 'LOCK' | 'UNLOCK';
      let reason = '';
      if (act === 'REJECT' || act === 'UNLOCK') {
        const promptMsg = act === 'REJECT' ? 'Alasan penolakan (wajib):' : 'Alasan membuka kunci data (wajib):';
        const val = window.prompt(promptMsg);
        if (!val || !val.trim()) return;
        reason = val.trim();
      }
      try {
        await transitionOvertimeStatus(id, act, reason);
        showToast(`Status diperbarui (${act}).`, 'ok');
        await loadActiveSubTab(root, false);
      } catch (err: any) {
        showToast(err?.message || 'Gagal memperbarui status.', 'err');
      }
    });
  });

  root.querySelectorAll('[data-ot-del]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-ot-del') || '';
      if (!window.confirm('Hapus transaksi lemburan ini? (Riwayat tetap tercatat di Audit Log.)')) return;
      try {
        await deleteOvertimeEntry(id);
        showToast('Transaksi lemburan dihapus.', 'ok');
        await loadActiveSubTab(root, false);
      } catch (err: any) {
        showToast(err?.message || 'Gagal menghapus data.', 'err');
      }
    });
  });
}

// === 3. MONTHLY REPORT ===
function renderMonthlyHtml(): string {
  const rd = state.reportData;
  const pivot = rd?.pivot;
  const days = pivot ? Array.from({ length: pivot.daysInMonth }, (_, i) => i + 1) : [];
  const allowedTeams = state.access?.allowedTeams || ['A', 'B', 'C'];
  const siteOpts = (rd?.sites || [])
    .map((s) => `<option value="${esc(s)}"${state.repSite === s ? ' selected' : ''}>${esc(s)}</option>`)
    .join('');

  return `<div class="card">
    <div class="ot-filter-bar ot-no-print" style="margin-bottom:14px">
      <div class="field"><label>Bulan Laporan</label><input type="month" class="input" id="ot-rp-month" value="${esc(state.repMonth)}" /></div>
      <div class="field"><label>Tim</label><select class="input" id="ot-rp-team">${allowedTeamOptionsHtml(state.repTeam)}</select></div>
      <div class="field"><label>Site</label><select class="input" id="ot-rp-site"><option value="ALL">Semua Site</option>${siteOpts}</select></div>
      <div class="field"><label>Cakupan Status</label><select class="input" id="ot-rp-drafts">
        <option value="true"${state.repIncludeDrafts ? ' selected' : ''}>Semua Status</option>
        <option value="false"${!state.repIncludeDrafts ? ' selected' : ''}>Hanya Approved & Locked</option>
      </select></div>
      <div class="ot-actions">
        <button type="button" class="btn btn-primary" id="ot-rp-apply">Tampilkan</button>
        <button type="button" class="btn" id="ot-rp-xlsx">Export Excel (.xlsx)</button>
        <button type="button" class="btn" id="ot-rp-csv">Export CSV</button>
        <button type="button" class="btn" id="ot-rp-print">Print</button>
      </div>
    </div>

    ${
      !pivot
        ? `<p class="muted">Memuat laporan bulanan…</p>`
        : `
      <div style="margin-bottom:12px">
        <h3 style="margin:0 0 4px">Rekap Lemburan Inventory — Bulan ${esc(pivot.month)}</h3>
        <div class="muted" style="font-size:12.5px">${pivot.grandTotalEmployees} karyawan · ${pivot.grandTotalEntries} transaksi · Total ${esc(formatHours(pivot.grandTotalHours))} jam · Total Biaya <strong>${esc(formatRupiah(pivot.grandTotalAmount))}</strong></div>
      </div>

      <div class="ot-team-grid" style="margin-bottom:14px">
        ${OVERTIME_TEAMS.filter((t) => allowedTeams.includes(t))
          .map((t) => {
            const s = pivot.byTeam[t];
            return `<div class="ot-team-card">
              <div class="ot-team-card-head">${teamBadge(t)}<span class="muted" style="font-size:12px">${s.employeesCount} karyawan</span></div>
              <div class="ot-team-card-val num">${esc(formatRupiah(s.totalAmount))}</div>
              <div class="ot-team-card-sub"><span>Jam bulanan</span><strong class="num">${esc(formatHours(s.totalHours))} jam</strong></div>
            </div>`;
          })
          .join('')}
      </div>

      <div class="ot-pivot-wrap">
        <table class="ot-pivot-table">
          <thead>
            <tr>
              <th>No</th>
              <th>Employee ID</th>
              <th style="text-align:left">Nama Karyawan</th>
              <th>Tim</th>
              <th style="text-align:left">Jabatan</th>
              <th>Site</th>
              ${days.map((d) => `<th>${d}</th>`).join('')}
              <th>Total Jam</th>
              <th>Total Nominal</th>
            </tr>
          </thead>
          <tbody>
            ${
              pivot.rows.length
                ? pivot.rows
                    .map(
                      (r, i) => `<tr>
                        <td style="text-align:center">${i + 1}</td>
                        <td class="mono">${esc(r.employeeId)}</td>
                        <td><strong>${esc(r.employeeName)}</strong></td>
                        <td style="text-align:center">${esc(r.team)}</td>
                        <td>${esc(r.position || '-')}</td>
                        <td>${esc(r.site || '-')}</td>
                        ${days
                          .map((d) => {
                            const h = r.dailyHours[d] || 0;
                            return `<td class="day-cell num${h > 0 ? ' has-hours' : ''}">${h > 0 ? esc(formatHours(h)) : ''}</td>`;
                          })
                          .join('')}
                        <td class="num" style="text-align:right"><strong>${esc(formatHours(r.totalHours))}</strong></td>
                        <td class="num" style="text-align:right"><strong>${esc(formatRupiah(r.totalAmount))}</strong></td>
                      </tr>`
                    )
                    .join('') +
                  `<tr class="ot-pivot-total">
                    <td colspan="${6 + days.length}" style="text-align:right">GRAND TOTAL (${pivot.grandTotalEmployees} karyawan)</td>
                    <td class="num" style="text-align:right">${esc(formatHours(pivot.grandTotalHours))}</td>
                    <td class="num" style="text-align:right">${esc(formatRupiah(pivot.grandTotalAmount))}</td>
                  </tr>`
                : `<tr><td colspan="${8 + days.length}" style="text-align:center;padding:20px" class="muted">Belum ada data lembur pada bulan ${esc(pivot.month)}.</td></tr>`
            }
          </tbody>
        </table>
      </div>`
    }
  </div>`;
}

function bindMonthlyEvents(root: HTMLElement): void {
  document.getElementById('ot-rp-apply')?.addEventListener('click', () => {
    state.repMonth = (document.getElementById('ot-rp-month') as HTMLInputElement).value;
    state.repTeam = (document.getElementById('ot-rp-team') as HTMLSelectElement).value;
    state.repSite = (document.getElementById('ot-rp-site') as HTMLSelectElement).value;
    state.repIncludeDrafts = (document.getElementById('ot-rp-drafts') as HTMLSelectElement).value === 'true';
    void loadActiveSubTab(root, false);
  });

  document.getElementById('ot-rp-xlsx')?.addEventListener('click', () => {
    if (!state.reportData || typeof window.XLSX === 'undefined') {
      showToast('Pustaka Excel (SheetJS) belum termuat.', 'err');
      return;
    }
    const { pivot, entries } = state.reportData;
    const days = Array.from({ length: pivot.daysInMonth }, (_, i) => i + 1);
    const wb = window.XLSX.utils.book_new();

    const matrixHeader = ['No', 'Employee ID', 'Nama', 'Tim', 'Jabatan', 'Site', ...days.map(String), 'Total Jam', 'Total Nominal (Rp)'];
    const matrixRows = pivot.rows.map((r, i) => [
      i + 1,
      r.employeeId,
      r.employeeName,
      `Tim ${r.team}`,
      r.position,
      r.site,
      ...days.map((d) => r.dailyHours[d] || ''),
      r.totalHours,
      r.totalAmount,
    ]);
    matrixRows.push([
      '',
      '',
      'GRAND TOTAL',
      '',
      '',
      '',
      ...days.map(() => ''),
      pivot.grandTotalHours,
      pivot.grandTotalAmount,
    ]);
    const ws1 = window.XLSX.utils.aoa_to_sheet([matrixHeader, ...matrixRows]);
    window.XLSX.utils.book_append_sheet(wb, ws1, 'Rekap Bulanan');

    const detailHeader = ['Tanggal', 'Employee ID', 'Nama', 'Tim', 'Jabatan', 'Site', 'Jam', 'Tarif/Jam', 'Total', 'Status', 'Aktivitas', 'Catatan'];
    const detailRows = entries.map((e) => [
      e.overtimeDate,
      e.employeeId,
      e.employeeName,
      `Tim ${e.team}`,
      e.position,
      e.site,
      e.hours,
      e.ratePerHour,
      e.totalAmount,
      e.status,
      e.activity,
      e.notes,
    ]);
    const ws2 = window.XLSX.utils.aoa_to_sheet([detailHeader, ...detailRows]);
    window.XLSX.utils.book_append_sheet(wb, ws2, 'Detail Transaksi');

    window.XLSX.writeFile(wb, `Laporan-Lemburan-${pivot.month}.xlsx`);
    showToast(`Excel Laporan Lemburan ${pivot.month} diunduh.`, 'ok');
  });

  document.getElementById('ot-rp-csv')?.addEventListener('click', () => {
    if (!state.reportData) return;
    const { pivot } = state.reportData;
    const days = Array.from({ length: pivot.daysInMonth }, (_, i) => i + 1);
    const header = ['No', 'Employee ID', 'Nama', 'Tim', 'Jabatan', 'Site', ...days.map(String), 'Total Jam', 'Total Nominal'];
    const lines = [header.map(csvSafeCell).join(',')];
    pivot.rows.forEach((r, i) => {
      lines.push(
        [
          i + 1,
          r.employeeId,
          r.employeeName,
          `Tim ${r.team}`,
          r.position,
          r.site,
          ...days.map((d) => r.dailyHours[d] || ''),
          r.totalHours,
          r.totalAmount,
        ]
          .map(csvSafeCell)
          .join(',')
      );
    });
    const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `Laporan-Lemburan-${pivot.month}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    showToast(`CSV Laporan Lemburan ${pivot.month} diunduh.`, 'ok');
  });

  document.getElementById('ot-rp-print')?.addEventListener('click', () => {
    document.body.classList.add('printing-overtime');
    const cleanup = () => {
      document.body.classList.remove('printing-overtime');
      window.removeEventListener('afterprint', cleanup);
    };
    window.addEventListener('afterprint', cleanup);
    window.print();
  });
}

// === 4. MASTER EMPLOYEES (Super Admin) ===
function renderEmployeesHtml(): string {
  const rows = state.employees.length
    ? state.employees
        .map(
          (e) => `<tr>
            <td class="mono">${esc(e.employeeId)}</td>
            <td><strong>${esc(e.fullName)}</strong></td>
            <td>${teamBadge(e.team)}</td>
            <td>${esc(e.position || '-')}</td>
            <td>${esc(e.site || '-')}</td>
            <td><span class="badge ${e.status === 'active' ? 'badge-ok' : 'badge-neutral'}">${e.status === 'active' ? 'Aktif' : 'Nonaktif'}</span></td>
            <td><div class="ot-action-btns">
              <button type="button" class="btn btn-sm" data-ot-emp-edit="${esc(e.id)}">Edit / Pindah Tim</button>
              ${
                e.status === 'active'
                  ? `<button type="button" class="btn btn-sm btn-danger" data-ot-emp-deact="${esc(e.id)}">Nonaktifkan</button>`
                  : `<button type="button" class="btn btn-sm btn-primary" data-ot-emp-act="${esc(e.id)}">Aktifkan</button>`
              }
            </div></td>
          </tr>`
        )
        .join('')
    : `<tr><td colspan="7" style="text-align:center;padding:24px" class="muted">Belum ada data karyawan. Tambah manual atau import Excel/CSV.</td></tr>`;

  return `<div class="card">
    <div class="card-header" style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:10px">
      <h3 class="card-title">Master Employee & Pembagian Tim (A / B / C)</h3>
      <div class="ot-actions">
        <button type="button" class="btn" id="ot-emp-import-btn">Import CSV / Excel</button>
        <button type="button" class="btn btn-primary" id="ot-emp-add-btn">+ Tambah Karyawan</button>
      </div>
    </div>
    <p class="muted" style="margin-top:0;font-size:12.5px">Perpindahan tim karyawan tidak mengubah histori transaksi lemburan sebelumnya.</p>
    <div class="ot-filter-bar" style="margin-bottom:12px">
      <div class="field"><label>Tim</label><select class="input" id="ot-emp-f-team">${allowedTeamOptionsHtml(state.empTeam)}</select></div>
      <div class="field"><label>Status</label><select class="input" id="ot-emp-f-status">
        <option value="active"${state.empStatus === 'active' ? ' selected' : ''}>Aktif</option>
        <option value="inactive"${state.empStatus === 'inactive' ? ' selected' : ''}>Nonaktif</option>
        <option value="all"${state.empStatus === 'all' ? ' selected' : ''}>Semua</option>
      </select></div>
      <div class="field ot-grow"><label>Cari Karyawan</label><input type="search" class="input" id="ot-emp-f-q" value="${esc(state.empQ)}" placeholder="ID, nama, atau site…" /></div>
      <div><button type="button" class="btn btn-primary" id="ot-emp-f-apply">Filter</button></div>
    </div>
    <div class="table-wrap">
      <table class="data-table">
        <thead><tr><th>Employee ID</th><th>Nama Karyawan</th><th>Tim</th><th>Jabatan</th><th>Site</th><th>Status</th><th>Aksi</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  </div>`;
}

function bindEmployeesEvents(root: HTMLElement): void {
  document.getElementById('ot-emp-f-apply')?.addEventListener('click', () => {
    state.empTeam = (document.getElementById('ot-emp-f-team') as HTMLSelectElement).value;
    state.empStatus = (document.getElementById('ot-emp-f-status') as HTMLSelectElement).value;
    state.empQ = (document.getElementById('ot-emp-f-q') as HTMLInputElement).value.trim();
    void loadActiveSubTab(root, false);
  });
  document.getElementById('ot-emp-add-btn')?.addEventListener('click', () => openEmployeeModal(root, null));
  document.getElementById('ot-emp-import-btn')?.addEventListener('click', () => openImportEmployeesModal(root));

  root.querySelectorAll('[data-ot-emp-edit]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-ot-emp-edit') || '';
      const emp = state.employees.find((x) => x.id === id) || null;
      if (emp) openEmployeeModal(root, emp);
    });
  });
  root.querySelectorAll('[data-ot-emp-deact]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-ot-emp-deact') || '';
      if (!window.confirm('Nonaktifkan karyawan ini? Histori lemburan tetap aman.')) return;
      try {
        await deactivateOvertimeEmployee(id);
        showToast('Karyawan dinonaktifkan.', 'ok');
        await loadActiveSubTab(root, false);
      } catch (err: any) {
        showToast(err?.message || 'Gagal menonaktifkan karyawan.', 'err');
      }
    });
  });
  root.querySelectorAll('[data-ot-emp-act]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-ot-emp-act') || '';
      try {
        await updateOvertimeEmployee(id, { status: 'active' });
        showToast('Karyawan diaktifkan kembali.', 'ok');
        await loadActiveSubTab(root, false);
      } catch (err: any) {
        showToast(err?.message || 'Gagal mengaktifkan karyawan.', 'err');
      }
    });
  });
}

// === 5. SETTINGS & AUDIT LOG (Super Admin) ===
function renderSettingsHtml(): string {
  const s = state.settings;
  const grants = state.grants;
  const ad = state.auditData;

  const teamChecks = (prefix: string, selected: OvertimeTeam[]) =>
    OVERTIME_TEAMS.map(
      (t) =>
        `<label class="ot-check-pill"><input type="checkbox" name="${prefix}" value="${t}"${selected.includes(t) ? ' checked' : ''} /> Tim ${t}</label>`
    ).join('');

  return `
    <div class="ot-settings-grid">
      <div class="card">
        <div class="card-header"><h3 class="card-title">Tarif Lembur Per Jam</h3></div>
        <p class="muted" style="margin-top:0;font-size:12.5px">Perubahan tarif <strong>hanya berlaku untuk transaksi baru</strong> dan tidak mengubah nominal histori sebelumnya.</p>
        <form id="ot-form-rate">
          <div class="field" style="margin-bottom:10px">
            <label for="ot-set-rate">Tarif / Jam (Rp)</label>
            <input type="number" class="input num" id="ot-set-rate" min="1" step="500" value="${s?.hourlyRate ?? 15000}" required />
          </div>
          <button type="submit" class="btn btn-primary">Simpan Tarif Lembur</button>
        </form>
      </div>

      <div class="card">
        <div class="card-header"><h3 class="card-title">Izin PIN Admin Utama</h3></div>
        <p class="muted" style="margin-top:0;font-size:12.5px">Atur apakah pengguna yang masuk dengan <strong>PIN Admin</strong> biasa boleh membuka Lemburan Inventory dan tim mana saja yang diizinkan.</p>
        <form id="ot-form-admin-access">
          <label class="ot-check-pill" style="margin-bottom:10px">
            <input type="checkbox" id="ot-set-admin-en"${s?.adminAccessEnabled ? ' checked' : ''} /> Aktifkan akses menu untuk PIN Admin
          </label>
          <div class="field" style="margin-bottom:12px">
            <label>Tim yang Diizinkan</label>
            <div class="ot-check-group">${teamChecks('ot-admin-team', s?.adminAllowedTeams || [])}</div>
          </div>
          <button type="submit" class="btn btn-primary">Simpan Izin Admin</button>
        </form>
      </div>
    </div>

    <div class="card">
      <div class="card-header" style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap">
        <h3 class="card-title">PIN Admin Lemburan per-Tim (Tanpa Email)</h3>
        <button type="button" class="btn btn-primary btn-sm" id="ot-grant-add-btn">+ Tambah PIN Tim</button>
      </div>
      <p class="muted" style="margin-top:0;font-size:12.5px">Buat PIN khusus untuk Admin Tim A, Tim B, atau Tim C agar masing-masing hanya dapat menginput dan melihat data timnya sendiri.</p>
      <div class="table-wrap">
        <table class="data-table">
          <thead><tr><th>Label</th><th>Tim Diizinkan</th><th>Status</th><th>Diperbarui</th><th>Aksi</th></tr></thead>
          <tbody>
            ${
              grants.length
                ? grants
                    .map(
                      (g) => `<tr>
                        <td><strong>${esc(g.label)}</strong></td>
                        <td>${g.allowedTeams.map((t) => teamBadge(t)).join(' ')}</td>
                        <td><span class="badge ${g.isActive ? 'badge-ok' : 'badge-neutral'}">${g.isActive ? 'Aktif' : 'Nonaktif'}</span></td>
                        <td class="mono" style="font-size:12px">${esc(g.updatedAt ? g.updatedAt.slice(0, 10) : '-')}</td>
                        <td><div class="ot-action-btns">
                          <button type="button" class="btn btn-sm" data-ot-grant-edit="${esc(g.id)}">Edit / Ganti PIN</button>
                          <button type="button" class="btn btn-sm btn-danger" data-ot-grant-del="${esc(g.id)}">Hapus</button>
                        </div></td>
                      </tr>`
                    )
                    .join('')
                : `<tr><td colspan="5" style="text-align:center;padding:18px" class="muted">Belum ada PIN Admin Lemburan khusus.</td></tr>`
            }
          </tbody>
        </table>
      </div>
    </div>

    <div class="card">
      <div class="card-header"><h3 class="card-title">Audit Log Lemburan Inventory</h3></div>
      <div class="ot-filter-bar" style="margin-bottom:12px">
        <div class="field"><label>Aksi</label><select class="input" id="ot-au-action">
          <option value="ALL"${state.auditAction === 'ALL' ? ' selected' : ''}>Semua Aksi</option>
          ${['CREATE', 'CREATE_SUBMIT', 'UPDATE', 'POST_APPROVAL_EDIT', 'SUBMIT', 'APPROVE', 'REJECT', 'LOCK', 'UNLOCK', 'SOFT_DELETE', 'RATE_CHANGE', 'SETTINGS_UPDATE', 'EMPLOYEE_TRANSFER_TEAM', 'GRANT_CREATE', 'GRANT_UPDATE']
            .map((a) => `<option value="${a}"${state.auditAction === a ? ' selected' : ''}>${a}</option>`)
            .join('')}
        </select></div>
        <div class="field ot-grow"><label>Cari</label><input type="search" class="input" id="ot-au-q" value="${esc(state.auditQ)}" placeholder="Cari ringkasan, aktor, atau karyawan…" /></div>
        <div><button type="button" class="btn btn-primary" id="ot-au-apply">Filter</button></div>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead><tr><th>Waktu (WIB)</th><th>Aktor</th><th>Aksi</th><th>Ringkasan</th><th>Detail</th></tr></thead>
          <tbody>
            ${
              ad?.items.length
                ? ad.items
                    .map(
                      (a) => `<tr>
                        <td class="mono" style="font-size:12px">${esc(a.timestampWib)}</td>
                        <td><strong>${esc(a.actorName)}</strong><div class="muted" style="font-size:11px">${esc(a.actorRole)}</div></td>
                        <td><span class="badge badge-neutral">${esc(a.action)}</span></td>
                        <td>${esc(a.summary)}${a.overrideReason ? `<div class="muted" style="font-size:11.5px">Alasan: ${esc(a.overrideReason)}</div>` : ''}</td>
                        <td><button type="button" class="btn btn-sm" data-ot-au-diff="${esc(a.id)}">Diff</button></td>
                      </tr>`
                    )
                    .join('')
                : `<tr><td colspan="5" style="text-align:center;padding:18px" class="muted">Belum ada catatan audit log.</td></tr>`
            }
          </tbody>
        </table>
      </div>
      <div class="ot-pagination">
        <span class="muted">Halaman ${ad?.page || 1} dari ${ad?.totalPages || 1} (${ad?.totalItems || 0} log)</span>
        <div class="ot-actions">
          <button type="button" class="btn btn-sm" id="ot-au-prev"${(ad?.page || 1) <= 1 ? ' disabled' : ''}>← Sebelumnya</button>
          <button type="button" class="btn btn-sm" id="ot-au-next"${(ad?.page || 1) >= (ad?.totalPages || 1) ? ' disabled' : ''}>Berikutnya →</button>
        </div>
      </div>
    </div>
  `;
}

function bindSettingsEvents(root: HTMLElement): void {
  document.getElementById('ot-form-rate')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const rate = Number((document.getElementById('ot-set-rate') as HTMLInputElement).value);
    if (!Number.isFinite(rate) || rate <= 0) return;
    try {
      await updateOvertimeSettings({ hourlyRate: rate });
      showToast(`Tarif lembur diperbarui menjadi ${formatRupiah(rate)}/jam.`, 'ok');
      await loadActiveSubTab(root, false);
    } catch (err: any) {
      showToast(err?.message || 'Gagal menyimpan tarif.', 'err');
    }
  });

  document.getElementById('ot-form-admin-access')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const enabled = (document.getElementById('ot-set-admin-en') as HTMLInputElement).checked;
    const teams = Array.from(document.querySelectorAll<HTMLInputElement>('input[name="ot-admin-team"]:checked'))
      .map((el) => normalizeOvertimeTeam(el.value))
      .filter((x): x is OvertimeTeam => Boolean(x));
    try {
      await updateOvertimeSettings({ adminAccessEnabled: enabled, adminAllowedTeams: teams });
      showToast('Izin PIN Admin utama diperbarui.', 'ok');
      await loadActiveSubTab(root, false);
    } catch (err: any) {
      showToast(err?.message || 'Gagal menyimpan izin Admin.', 'err');
    }
  });

  document.getElementById('ot-grant-add-btn')?.addEventListener('click', () => openGrantModal(root, null));
  root.querySelectorAll('[data-ot-grant-edit]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-ot-grant-edit') || '';
      const g = state.grants.find((x) => x.id === id) || null;
      if (g) openGrantModal(root, g);
    });
  });
  root.querySelectorAll('[data-ot-grant-del]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-ot-grant-del') || '';
      if (!window.confirm('Hapus PIN Admin Lemburan ini? Token aktif akan langsung tidak berlaku.')) return;
      try {
        await deleteOvertimeGrant(id);
        showToast('PIN Admin Lemburan dihapus.', 'ok');
        await loadActiveSubTab(root, false);
      } catch (err: any) {
        showToast(err?.message || 'Gagal menghapus PIN.', 'err');
      }
    });
  });

  document.getElementById('ot-au-apply')?.addEventListener('click', () => {
    state.auditAction = (document.getElementById('ot-au-action') as HTMLSelectElement).value;
    state.auditQ = (document.getElementById('ot-au-q') as HTMLInputElement).value.trim();
    state.auditPage = 1;
    void loadActiveSubTab(root, false);
  });
  document.getElementById('ot-au-prev')?.addEventListener('click', () => {
    if (state.auditPage > 1) {
      state.auditPage -= 1;
      void loadActiveSubTab(root, false);
    }
  });
  document.getElementById('ot-au-next')?.addEventListener('click', () => {
    if (state.auditData && state.auditPage < state.auditData.totalPages) {
      state.auditPage += 1;
      void loadActiveSubTab(root, false);
    }
  });
  root.querySelectorAll('[data-ot-au-diff]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-ot-au-diff') || '';
      const item = state.auditData?.items.find((x) => x.id === id);
      if (!item) return;
      openOtModal(
        `<div class="ot-modal-head"><h3>Detail Perubahan Audit Log</h3><button type="button" class="btn btn-sm" data-ot-close>Tutup</button></div>
         <div class="ot-modal-body">
           <div><strong>${esc(item.summary)}</strong><div class="muted" style="font-size:12px">${esc(item.timestampWib)} · ${esc(item.actorName)}</div></div>
           <div><strong>Sebelum:</strong><pre class="ot-diff-pre mono">${esc(JSON.stringify(item.before ?? null, null, 2))}</pre></div>
           <div><strong>Sesudah:</strong><pre class="ot-diff-pre mono">${esc(JSON.stringify(item.after ?? null, null, 2))}</pre></div>
         </div>`,
        false
      );
    });
  });
}

// === MODALS ===
async function openBatchInputModal(root: HTMLElement): Promise<void> {
  const access = state.access;
  if (!access) return;
  const idempKey = makeIdempotencyKey();
  const rate = access.hourlyRate;
  let allEmps: EmployeeDTO[] = [];
  try {
    const res = await fetchOvertimeEmployees({ status: 'active' });
    allEmps = res.items;
  } catch (err: any) {
    showToast(err?.message || 'Gagal memuat daftar karyawan.', 'err');
    return;
  }
  if (!allEmps.length) {
    showToast('Belum ada karyawan aktif di Master Employee untuk tim Anda.', 'warn');
    return;
  }

  let selectedTeam: OvertimeTeam = access.allowedTeams[0];
  let rows: Array<{ employeePk: string; hours: string }> = [{ employeePk: '', hours: '2' }];

  const modal = openOtModal(`
    <div class="ot-modal-head">
      <h3>Input Lemburan (Multi-Karyawan)</h3>
      <button type="button" class="btn btn-sm" data-ot-close>✕</button>
    </div>
    <div class="ot-modal-body">
      <div class="ot-form-grid">
        <div class="field"><label for="ot-bi-date">Tanggal Lembur</label><input type="date" class="input" id="ot-bi-date" value="${esc(getCurrentWibIsoDate())}" required /></div>
        <div class="field"><label for="ot-bi-team">Tim</label><select class="input" id="ot-bi-team">
          ${access.allowedTeams.map((t) => `<option value="${t}">Tim ${t}</option>`).join('')}
        </select></div>
      </div>
      <div class="field">
        <label for="ot-bi-activity">Deskripsi Pekerjaan / Aktivitas Lembur</label>
        <input type="text" class="input" id="ot-bi-activity" placeholder="Mis. Bongkar muatan / Stock opname" required />
        <div class="ot-chip-row">
          ${OVERTIME_ACTIVITY_PRESETS.map((p) => `<button type="button" class="ot-chip" data-ot-preset-act="${esc(p)}">${esc(p)}</button>`).join('')}
        </div>
      </div>
      <div class="field">
        <label for="ot-bi-notes">Catatan Tambahan (Opsional)</label>
        <input type="text" class="input" id="ot-bi-notes" placeholder="Catatan opsional untuk sesi ini…" />
      </div>
      <div>
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
          <strong style="font-size:13.5px">Daftar Karyawan (Tarif: ${esc(formatRupiah(rate))}/jam)</strong>
          <button type="button" class="btn btn-sm" id="ot-bi-add-row">+ Tambah Karyawan</button>
        </div>
        <div class="ot-batch-list" id="ot-bi-rows"></div>
      </div>
    </div>
    <div class="ot-modal-foot">
      <div>Total Sesi: <strong class="num" id="ot-bi-grand">0 jam · Rp0</strong></div>
      <div class="ot-actions">
        <button type="button" class="btn" data-ot-close>Batal</button>
        <button type="button" class="btn" id="ot-bi-save-draft">Simpan Draft</button>
        <button type="button" class="btn btn-primary" id="ot-bi-save-submit">Simpan & Submit</button>
      </div>
    </div>
  `);

  const rowsWrap = modal.querySelector('#ot-bi-rows') as HTMLElement;
  const teamSel = modal.querySelector('#ot-bi-team') as HTMLSelectElement;
  const grandEl = modal.querySelector('#ot-bi-grand') as HTMLElement;

  const updateTotals = () => {
    let totalH = 0;
    let totalRp = 0;
    rows.forEach((r, idx) => {
      const h = roundHours(r.hours);
      const validH = Number.isFinite(h) && h > 0 ? h : 0;
      const amt = calculateOvertimeTotal(validH, rate);
      totalH += validH;
      totalRp += amt;
      const subEl = rowsWrap.querySelector(`[data-ot-sub="${idx}"]`);
      if (subEl) subEl.textContent = formatRupiah(amt);
    });
    grandEl.textContent = `${formatHours(totalH)} jam · ${formatRupiah(totalRp)}`;
  };

  const renderRows = () => {
    const teamEmps = allEmps.filter((e) => e.team === selectedTeam);
    if (!teamEmps.length) {
      rowsWrap.innerHTML = `<div class="inline-alert warn">Belum ada karyawan aktif di Tim ${selectedTeam}.</div>`;
      grandEl.textContent = '0 jam · Rp0';
      return;
    }
    rowsWrap.innerHTML = rows
      .map((r, idx) => {
        const picked = teamEmps.find((e) => e.id === r.employeePk) || null;
        const h = roundHours(r.hours);
        const amt = Number.isFinite(h) && h > 0 ? calculateOvertimeTotal(h, rate) : 0;
        return `<div class="ot-batch-row">
          <div class="field">
            <label>Nama Karyawan</label>
            <select class="input" data-ot-emp="${idx}">
              <option value="">— Pilih Karyawan —</option>
              ${teamEmps.map((e) => `<option value="${esc(e.id)}"${e.id === r.employeePk ? ' selected' : ''}>${esc(e.fullName)} (${esc(e.employeeId)})</option>`).join('')}
            </select>
          </div>
          <div class="ot-emp-auto">${
            picked
              ? `ID: <strong class="mono">${esc(picked.employeeId)}</strong><br/>${esc(picked.position || '-')} · ${esc(picked.site || '-')}`
              : 'ID, Jabatan, Site otomatis terisi'
          }</div>
          <div class="field">
            <label>Jam (mis. 2.5)</label>
            <input type="text" inputmode="decimal" class="input num" data-ot-hrs="${idx}" value="${esc(r.hours)}" />
          </div>
          <div class="field">
            <label>Subtotal</label>
            <div class="num" style="padding:8px 0;font-weight:700" data-ot-sub="${idx}">${esc(formatRupiah(amt))}</div>
          </div>
          <button type="button" class="btn btn-sm btn-danger" data-ot-rm="${idx}"${rows.length <= 1 ? ' disabled' : ''}>✕</button>
        </div>`;
      })
      .join('');

    rowsWrap.querySelectorAll('[data-ot-emp]').forEach((el) => {
      el.addEventListener('change', () => {
        const i = Number(el.getAttribute('data-ot-emp'));
        rows[i].employeePk = (el as HTMLSelectElement).value;
        renderRows();
      });
    });
    rowsWrap.querySelectorAll('[data-ot-hrs]').forEach((el) => {
      el.addEventListener('input', () => {
        const i = Number(el.getAttribute('data-ot-hrs'));
        rows[i].hours = (el as HTMLInputElement).value;
        updateTotals();
      });
    });
    rowsWrap.querySelectorAll('[data-ot-rm]').forEach((el) => {
      el.addEventListener('click', () => {
        const i = Number(el.getAttribute('data-ot-rm'));
        if (rows.length > 1) {
          rows.splice(i, 1);
          renderRows();
        }
      });
    });
    updateTotals();
  };

  teamSel.addEventListener('change', () => {
    selectedTeam = (normalizeOvertimeTeam(teamSel.value) || 'A');
    rows = [{ employeePk: '', hours: '2' }];
    renderRows();
  });
  modal.querySelectorAll('[data-ot-preset-act]').forEach((chip) => {
    chip.addEventListener('click', () => {
      (modal.querySelector('#ot-bi-activity') as HTMLInputElement).value =
        chip.getAttribute('data-ot-preset-act') || '';
    });
  });
  modal.querySelector('#ot-bi-add-row')?.addEventListener('click', () => {
    rows.push({ employeePk: '', hours: '2' });
    renderRows();
  });

  const submitBatch = async (submitImmediately: boolean) => {
    const draftBtn = modal.querySelector('#ot-bi-save-draft') as HTMLButtonElement;
    const subBtn = modal.querySelector('#ot-bi-save-submit') as HTMLButtonElement;
    const overtimeDate = (modal.querySelector('#ot-bi-date') as HTMLInputElement).value;
    const activity = (modal.querySelector('#ot-bi-activity') as HTMLInputElement).value.trim();
    const notes = (modal.querySelector('#ot-bi-notes') as HTMLInputElement).value.trim();
    if (!overtimeDate || !activity) {
      showToast('Tanggal dan deskripsi aktivitas wajib diisi.', 'warn');
      return;
    }
    const items = rows.map((r) => ({
      employeePk: r.employeePk,
      hours: roundHours(r.hours),
    }));
    if (items.some((x) => !x.employeePk || !Number.isFinite(x.hours) || x.hours <= 0 || x.hours > 24)) {
      showToast('Pastikan setiap baris memiliki karyawan dan jam lembur valid (0,1 - 24).', 'warn');
      return;
    }
    draftBtn.disabled = true;
    subBtn.disabled = true;
    try {
      const res = await createOvertimeBatch({
        overtimeDate,
        team: selectedTeam,
        activity,
        notes,
        submitImmediately,
        idempotencyKey: idempKey,
        items,
      });
      closeOtModal();
      const extra = res.duplicatesSkipped ? ` (${res.duplicatesSkipped} duplikat dicegah)` : '';
      showToast(`${res.createdCount} transaksi lemburan disimpan${extra}.`, 'ok');
      await loadActiveSubTab(root, false);
    } catch (err: any) {
      showToast(err?.message || 'Gagal menyimpan lemburan.', 'err');
      draftBtn.disabled = false;
      subBtn.disabled = false;
    }
  };

  modal.querySelector('#ot-bi-save-draft')?.addEventListener('click', () => void submitBatch(false));
  modal.querySelector('#ot-bi-save-submit')?.addEventListener('click', () => void submitBatch(true));
  renderRows();
}

function openEditEntryModal(root: HTMLElement, entry: OvertimeEntryDTO): void {
  const isSuper = Boolean(state.access?.canApprove);
  const needsReason = isSuper && entry.status === 'APPROVED';
  const modal = openOtModal(
    `<div class="ot-modal-head"><h3>Edit Lembur — ${esc(entry.employeeName)}</h3><button type="button" class="btn btn-sm" data-ot-close>✕</button></div>
     <form id="ot-edit-form">
       <div class="ot-modal-body">
         <div class="muted" style="font-size:12.5px">Employee ID: <strong class="mono">${esc(entry.employeeId)}</strong> · Tim ${esc(entry.team)} · Tarif tersimpan: <strong>${esc(formatRupiah(entry.ratePerHour))}/jam</strong></div>
         <div class="ot-form-grid">
           <div class="field"><label>Tanggal</label><input type="date" class="input" id="ot-ed-date" value="${esc(entry.overtimeDate)}" required /></div>
           <div class="field"><label>Jam Lembur</label><input type="text" inputmode="decimal" class="input num" id="ot-ed-hrs" value="${esc(String(entry.hours))}" required /></div>
         </div>
         <div class="field"><label>Aktivitas</label><input type="text" class="input" id="ot-ed-act" value="${esc(entry.activity)}" required /></div>
         <div class="field"><label>Catatan</label><input type="text" class="input" id="ot-ed-notes" value="${esc(entry.notes)}" /></div>
         ${needsReason ? `<div class="field"><label>Alasan Koreksi Setelah Approval (Wajib)</label><input type="text" class="input" id="ot-ed-reason" required placeholder="Jelaskan alasan koreksi…" /></div>` : ''}
         <div class="inline-alert info">Perkiraan nominal baru: <strong class="num" id="ot-ed-preview">${esc(formatRupiah(entry.totalAmount))}</strong></div>
       </div>
       <div class="ot-modal-foot">
         <span></span>
         <div class="ot-actions">
           <button type="button" class="btn" data-ot-close>Batal</button>
           <button type="submit" class="btn btn-primary">Simpan Perubahan</button>
         </div>
       </div>
     </form>`,
    true
  );

  const hrsInp = modal.querySelector('#ot-ed-hrs') as HTMLInputElement;
  const preview = modal.querySelector('#ot-ed-preview') as HTMLElement;
  hrsInp.addEventListener('input', () => {
    const h = roundHours(hrsInp.value);
    preview.textContent = formatRupiah(Number.isFinite(h) && h > 0 ? calculateOvertimeTotal(h, entry.ratePerHour) : 0);
  });

  modal.querySelector('#ot-edit-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const h = roundHours(hrsInp.value);
    if (!Number.isFinite(h) || h <= 0 || h > 24) {
      showToast('Jumlah jam lembur harus 0,1 - 24 jam.', 'warn');
      return;
    }
    try {
      await updateOvertimeEntry(entry.id, {
        overtimeDate: (modal.querySelector('#ot-ed-date') as HTMLInputElement).value,
        hours: h,
        activity: (modal.querySelector('#ot-ed-act') as HTMLInputElement).value.trim(),
        notes: (modal.querySelector('#ot-ed-notes') as HTMLInputElement).value.trim(),
        overrideReason: needsReason ? (modal.querySelector('#ot-ed-reason') as HTMLInputElement).value.trim() : undefined,
      });
      closeOtModal();
      showToast('Data lemburan berhasil diperbarui.', 'ok');
      await loadActiveSubTab(root, false);
    } catch (err: any) {
      showToast(err?.message || 'Gagal memperbarui data.', 'err');
    }
  });
}

function openEmployeeModal(root: HTMLElement, emp: EmployeeDTO | null): void {
  const modal = openOtModal(
    `<div class="ot-modal-head"><h3>${emp ? 'Edit / Pindah Tim Karyawan' : 'Tambah Karyawan Baru'}</h3><button type="button" class="btn btn-sm" data-ot-close>✕</button></div>
     <form id="ot-emp-form">
       <div class="ot-modal-body">
         <div class="ot-form-grid">
           <div class="field"><label>Employee ID</label><input type="text" class="input mono" id="ot-efm-id" value="${esc(emp?.employeeId || '')}" placeholder="EMP-001" required /></div>
           <div class="field"><label>Tim</label><select class="input" id="ot-efm-team">
             ${OVERTIME_TEAMS.map((t) => `<option value="${t}"${(emp?.team || 'A') === t ? ' selected' : ''}>Tim ${t}</option>`).join('')}
           </select></div>
         </div>
         <div class="field"><label>Nama Lengkap</label><input type="text" class="input" id="ot-efm-name" value="${esc(emp?.fullName || '')}" required /></div>
         <div class="ot-form-grid">
           <div class="field"><label>Jabatan</label><input type="text" class="input" id="ot-efm-pos" value="${esc(emp?.position || '')}" placeholder="Operator / Picker" /></div>
           <div class="field"><label>Site</label><input type="text" class="input" id="ot-efm-site" value="${esc(emp?.site || '')}" placeholder="GP1 / GB1" /></div>
         </div>
       </div>
       <div class="ot-modal-foot">
         <span></span>
         <div class="ot-actions">
           <button type="button" class="btn" data-ot-close>Batal</button>
           <button type="submit" class="btn btn-primary">Simpan</button>
         </div>
       </div>
     </form>`,
    true
  );

  modal.querySelector('#ot-emp-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {
      employeeId: (modal.querySelector('#ot-efm-id') as HTMLInputElement).value.trim(),
      fullName: (modal.querySelector('#ot-efm-name') as HTMLInputElement).value.trim(),
      position: (modal.querySelector('#ot-efm-pos') as HTMLInputElement).value.trim(),
      site: (modal.querySelector('#ot-efm-site') as HTMLInputElement).value.trim(),
      team: (modal.querySelector('#ot-efm-team') as HTMLSelectElement).value as OvertimeTeam,
    };
    try {
      if (emp) await updateOvertimeEmployee(emp.id, payload);
      else await createOvertimeEmployee(payload);
      closeOtModal();
      showToast(emp ? 'Data karyawan diperbarui.' : 'Karyawan ditambahkan.', 'ok');
      await loadActiveSubTab(root, false);
    } catch (err: any) {
      showToast(err?.message || 'Gagal menyimpan karyawan.', 'err');
    }
  });
}

function openImportEmployeesModal(root: HTMLElement): void {
  const modal = openOtModal(
    `<div class="ot-modal-head"><h3>Import Master Employee (CSV / Excel)</h3><button type="button" class="btn btn-sm" data-ot-close>✕</button></div>
     <div class="ot-modal-body">
       <p class="muted" style="margin:0;font-size:12.5px">Tempel data dari Excel (tab-separated) atau CSV dengan urutan kolom: <strong>Employee ID, Nama, Jabatan, Site, Tim (A/B/C)</strong>.</p>
       <textarea class="input mono" id="ot-imp-text" rows="8" placeholder="EMP001&#9;Budi Santoso&#9;Picker&#9;GP1&#9;A&#10;EMP002&#9;Siti Rahma&#9;Packer&#9;GB1&#9;B"></textarea>
     </div>
     <div class="ot-modal-foot">
       <span></span>
       <div class="ot-actions">
         <button type="button" class="btn" data-ot-close>Batal</button>
         <button type="button" class="btn btn-primary" id="ot-imp-submit">Import Sekarang</button>
       </div>
     </div>`,
    false
  );

  modal.querySelector('#ot-imp-submit')?.addEventListener('click', async () => {
    const raw = (modal.querySelector('#ot-imp-text') as HTMLTextAreaElement).value.trim();
    if (!raw) return;
    const rows = raw
      .split(/\r?\n/)
      .map((line) => line.split(line.includes('\t') ? '\t' : ','))
      .map((cols) => ({
        employeeId: String(cols[0] || '').trim(),
        fullName: String(cols[1] || '').trim(),
        position: String(cols[2] || '').trim(),
        site: String(cols[3] || '').trim(),
        team: String(cols[4] || '').trim(),
      }))
      .filter((r) => r.employeeId && r.fullName && !/^employee\s*id$/i.test(r.employeeId));
    if (!rows.length) {
      showToast('Tidak ada baris valid untuk diimport.', 'warn');
      return;
    }
    try {
      const res = await importOvertimeEmployees(rows);
      closeOtModal();
      showToast(`Import selesai: ${res.inserted} baru, ${res.updated} diperbarui, ${res.skipped} dilewati.`, 'ok');
      await loadActiveSubTab(root, false);
    } catch (err: any) {
      showToast(err?.message || 'Gagal mengimport karyawan.', 'err');
    }
  });
}

function openGrantModal(root: HTMLElement, grant: OvertimeGrantPublic | null): void {
  const modal = openOtModal(
    `<div class="ot-modal-head"><h3>${grant ? 'Edit PIN Admin Lemburan' : 'Tambah PIN Admin Lemburan'}</h3><button type="button" class="btn btn-sm" data-ot-close>✕</button></div>
     <form id="ot-grant-form">
       <div class="ot-modal-body">
         <div class="field"><label>Label Admin</label><input type="text" class="input" id="ot-gf-label" value="${esc(grant?.label || '')}" placeholder="Mis. Admin Tim A" required /></div>
         <div class="field"><label>${grant ? 'PIN Baru (kosongkan jika tidak diubah)' : 'PIN Akses (min. 4 karakter)'}</label><input type="password" inputmode="numeric" class="input" id="ot-gf-pin" ${grant ? '' : 'required minlength="4"'} placeholder="Mis. 4821" autocomplete="new-password" /></div>
         <div class="field">
           <label>Tim yang Diizinkan</label>
           <div class="ot-check-group">
             ${OVERTIME_TEAMS.map(
               (t) =>
                 `<label class="ot-check-pill"><input type="checkbox" name="ot-gf-team" value="${t}"${(grant?.allowedTeams || []).includes(t) ? ' checked' : ''} /> Tim ${t}</label>`
             ).join('')}
           </div>
         </div>
         <label class="ot-check-pill"><input type="checkbox" id="ot-gf-active"${grant?.isActive !== false ? ' checked' : ''} /> Aktif</label>
       </div>
       <div class="ot-modal-foot">
         <span></span>
         <div class="ot-actions">
           <button type="button" class="btn" data-ot-close>Batal</button>
           <button type="submit" class="btn btn-primary">Simpan PIN</button>
         </div>
       </div>
     </form>`,
    true
  );

  modal.querySelector('#ot-grant-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const label = (modal.querySelector('#ot-gf-label') as HTMLInputElement).value.trim();
    const pin = (modal.querySelector('#ot-gf-pin') as HTMLInputElement).value.trim();
    const isActive = (modal.querySelector('#ot-gf-active') as HTMLInputElement).checked;
    const allowedTeams = Array.from(modal.querySelectorAll<HTMLInputElement>('input[name="ot-gf-team"]:checked'))
      .map((el) => normalizeOvertimeTeam(el.value))
      .filter((x): x is OvertimeTeam => Boolean(x));
    if (!allowedTeams.length) {
      showToast('Pilih minimal 1 tim.', 'warn');
      return;
    }
    try {
      await upsertOvertimeGrant({
        id: grant?.id,
        label,
        pin: pin || undefined,
        allowedTeams,
        isActive,
      });
      closeOtModal();
      showToast('PIN Admin Lemburan disimpan.', 'ok');
      await loadActiveSubTab(root, false);
    } catch (err: any) {
      showToast(err?.message || 'Gagal menyimpan PIN.', 'err');
    }
  });
}

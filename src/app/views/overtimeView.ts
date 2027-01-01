import {
  DEFAULT_OVERTIME_HALF_HOUR_RATE,
  DEFAULT_OVERTIME_RATE,
  OVERTIME_ACTIVITY_PRESETS,
  OVERTIME_TEAMS,
  calculateOvertimeTotal,
  computeDateRangePreset,
  csvSafeCell,
  describeOvertimeRateBreakdown,
  formatHours,
  formatMonthYearId,
  formatRupiah,
  formatRupiahCompact,
  formatShortDateId,
  getCurrentWibIsoDate,
  getCurrentWibYearMonth,
  normalizeOvertimeTeam,
  roundHours,
  type EmployeeDTO,
  type MonthlyPivotReport,
  type OvertimeAccessDTO,
  type OvertimeDailyTrendPoint,
  type OvertimeDashboardDTO,
  type OvertimeEmployeeRecapDTO,
  type OvertimeEntryDTO,
  type OvertimeTeam,
  type OvertimeTeamRecapDTO,
} from '../core/overtime.ts';
import {
  createOvertimeBatch,
  createOvertimeEmployee,
  deactivateOvertimeEmployee,
  deleteOvertimeEntry,
  fetchEmployeeRecap,
  fetchMonthlyOvertimeReport,
  fetchOvertimeAccess,
  fetchOvertimeAudit,
  fetchOvertimeDashboard,
  fetchOvertimeEmployees,
  fetchOvertimeEntries,
  fetchOvertimeSettings,
  fetchTeamRecap,
  importOvertimeEmployees,
  recalculateAllOvertimeEntries,
  startOvertimeLiveWatcher,
  updateOvertimeEmployee,
  updateOvertimeEntry,
  setOvertimeInputDone,
  updateOvertimeSettings,
  type OvertimeAuditItem,
  type OvertimeSettingsDTO,
} from '../services/overtimeApi.ts';
import { appState } from '../state/store.ts';
import { confirmActionModal, mountInlineContainer, showToast } from '../ui/feedback.ts';
import { getEffectiveRole } from '../ui/rbac.ts';
import { esc } from '../utils/format.ts';
import './overtimeView.css';

type SubTab = 'dashboard' | 'input' | 'data' | 'rekap_karyawan' | 'rekap_tim' | 'laporan' | 'tarif';

interface BulkRow {
  employeePk: string;
  hours: string;
  activity: string;
}

interface ViewState {
  subTab: SubTab;
  access: OvertimeAccessDTO | null;
  liveConnected: boolean;
  errorMsg: string;
  // Shared dashboard/recap period
  dashPreset: 'today' | 'week' | 'month' | 'custom';
  dashFrom: string;
  dashTo: string;
  dashTeam: string;
  dashSite: string;
  dashboard: OvertimeDashboardDTO | null;
  // Input Lembur page
  inputMode: 'single' | 'bulk';
  inputEmployees: EmployeeDTO[];
  inputDate: string;
  inputTeam: OvertimeTeam;
  inputSingleEmpPk: string;
  inputSingleHours: string;
  inputSingleActivity: string;
  inputSingleNotes: string;
  bulkDefaultActivity: string;
  bulkRows: BulkRow[];
  inputIdempKey: string;
  inputSubmitting: boolean;
  // Data Lembur
  dataFrom: string;
  dataTo: string;
  dataTeam: string;
  dataEmployeePk: string;
  dataQ: string;
  dataSortBy: 'date' | 'hours' | 'total' | 'name';
  dataSortDir: 'asc' | 'desc';
  dataPage: number;
  dataLimit: number;
  dataEmployeesList: EmployeeDTO[];
  dataResult: {
    page: number;
    totalItems: number;
    totalPages: number;
    filteredHours: number;
    filteredAmount: number;
    items: OvertimeEntryDTO[];
  } | null;
  // Rekap Karyawan
  rkFrom: string;
  rkTo: string;
  rkTeam: string;
  rkQ: string;
  rkResult: {
    grandTotalHours: number;
    grandTotalAmount: number;
    items: OvertimeEmployeeRecapDTO[];
  } | null;
  // Rekap Tim
  rtFrom: string;
  rtTo: string;
  rtResult: {
    grandTotalHours: number;
    grandTotalAmount: number;
    items: OvertimeTeamRecapDTO[];
  } | null;
  // Laporan Bulanan
  repMonth: string;
  repTeam: string;
  repSite: string;
  repResult: {
    month: string;
    sites: string[];
    pivot: MonthlyPivotReport;
    entries: OvertimeEntryDTO[];
  } | null;
  // Pengaturan Tarif & Audit
  settings: OvertimeSettingsDTO | null;
  auditPage: number;
  auditAction: string;
  auditResult: {
    page: number;
    totalItems: number;
    totalPages: number;
    items: OvertimeAuditItem[];
  } | null;
}

const initMonth = computeDateRangePreset('month', getCurrentWibIsoDate());

function freshIdempKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return 'otb_' + crypto.randomUUID();
  }
  return 'otb_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
}

const state: ViewState = {
  subTab: 'dashboard',
  access: null,
  liveConnected: false,
  errorMsg: '',
  dashPreset: 'month',
  dashFrom: initMonth.from,
  dashTo: initMonth.to,
  dashTeam: 'ALL',
  dashSite: 'ALL',
  dashboard: null,
  inputMode: 'single',
  inputEmployees: [],
  inputDate: getCurrentWibIsoDate(),
  inputTeam: 'A',
  inputSingleEmpPk: '',
  inputSingleHours: '2',
  inputSingleActivity: '',
  inputSingleNotes: '',
  bulkDefaultActivity: '',
  bulkRows: [
    { employeePk: '', hours: '2', activity: '' },
    { employeePk: '', hours: '2', activity: '' },
    { employeePk: '', hours: '2', activity: '' },
  ],
  inputIdempKey: freshIdempKey(),
  inputSubmitting: false,
  dataFrom: initMonth.from,
  dataTo: initMonth.to,
  dataTeam: 'ALL',
  dataEmployeePk: 'ALL',
  dataQ: '',
  dataSortBy: 'date',
  dataSortDir: 'desc',
  dataPage: 1,
  dataLimit: 20,
  dataEmployeesList: [],
  dataResult: null,
  rkFrom: initMonth.from,
  rkTo: initMonth.to,
  rkTeam: 'ALL',
  rkQ: '',
  rkResult: null,
  rtFrom: initMonth.from,
  rtTo: initMonth.to,
  rtResult: null,
  repMonth: getCurrentWibYearMonth(),
  repTeam: 'ALL',
  repSite: 'ALL',
  repResult: null,
  settings: null,
  auditPage: 1,
  auditAction: 'ALL',
  auditResult: null,
};

const NAV_TABS: Array<{ id: SubTab; label: string }> = [
  { id: 'dashboard', label: 'Dashboard' },
  { id: 'input', label: 'Input Lembur' },
  { id: 'data', label: 'Data Lembur' },
  { id: 'rekap_karyawan', label: 'Rekap Karyawan' },
  { id: 'rekap_tim', label: 'Rekap Tim' },
  { id: 'laporan', label: 'Laporan Bulanan' },
  { id: 'tarif', label: 'Pengaturan Tarif' },
];

let stopWatcher: (() => void) | null = null;
let activeAbort: AbortController | null = null;
let searchDebounce: ReturnType<typeof setTimeout> | null = null;
let viewSeq = 0;

function cleanupRuntime(): void {
  if (stopWatcher) {
    stopWatcher();
    stopWatcher = null;
  }
  if (activeAbort) {
    activeAbort.abort();
    activeAbort = null;
  }
  if (searchDebounce) {
    clearTimeout(searchDebounce);
    searchDebounce = null;
  }
}

function teamTag(team: OvertimeTeam): string {
  return `<span class="ot-team-tag"><span class="ot-team-dot team-${team}"></span>Tim ${esc(team)}</span>`;
}

function getModalBackdrop(): HTMLElement {
  let el = document.getElementById('ot-modal-backdrop');
  if (!el) {
    el = document.createElement('div');
    el.id = 'ot-modal-backdrop';
    el.className = 'ot-modal-backdrop';
    el.addEventListener('click', (e) => {
      if (e.target === el) closeModal();
    });
    document.body.appendChild(el);
  }
  return el;
}

function closeModal(): void {
  const el = document.getElementById('ot-modal-backdrop');
  if (el) {
    el.classList.remove('open');
    el.innerHTML = '';
  }
}

function openModal(html: string, wide = false): HTMLElement {
  const bg = getModalBackdrop();
  bg.innerHTML = `<div class="ot-modal${wide ? ' wide' : ''}">${html}</div>`;
  bg.classList.add('open');
  bg.querySelectorAll('[data-ot-close]').forEach((b) => b.addEventListener('click', closeModal));
  return bg;
}

function renderLoadingSkeleton(): string {
  return `<div class="ot-panel" style="display:flex;flex-direction:column;gap:12px">
    <div class="ot-skeleton" style="width:32%"></div>
    <div class="ot-skeleton" style="width:100%;height:38px"></div>
    <div class="ot-skeleton" style="width:100%;height:38px"></div>
    <div class="ot-skeleton" style="width:85%;height:38px"></div>
  </div>`;
}

function renderErrorState(msg: string): string {
  return `<div class="ot-state-box is-error">
    <h3>Gagal Memuat Data</h3>
    <p>${esc(msg)}</p>
    <div style="margin-top:12px"><button type="button" class="ot-btn ot-btn-sm" id="ot-retry-btn">Coba Lagi</button></div>
  </div>`;
}

function renderEmptyState(title: string, desc: string): string {
  return `<div class="ot-state-box"><h3>${esc(title)}</h3><p>${esc(desc)}</p></div>`;
}

// === Inline SVG Charts (Minimalist Enterprise, Theme-Aware) ===
function renderTeamBarChartSvg(
  data: Array<{ team: OvertimeTeam; value: number; display: string }>,
  barColorVars: Record<OvertimeTeam, string>
): string {
  const max = Math.max(...data.map((d) => d.value), 0);
  if (max <= 0) return `<div class="ot-chart-empty">Belum ada data lembur pada periode ini</div>`;

  const w = 360;
  const h = 172;
  const padL = 16;
  const padR = 16;
  const padT = 26;
  const padB = 30;
  const plotH = h - padT - padB;
  const slotW = (w - padL - padR) / data.length;
  const barW = Math.min(54, slotW * 0.56);

  const gridLines = [0, 0.5, 1]
    .map((f) => {
      const y = padT + plotH * (1 - f);
      return `<line x1="${padL}" y1="${y}" x2="${w - padR}" y2="${y}" stroke="var(--border)" stroke-width="1"${f === 0 ? '' : ' stroke-dasharray="3 3"'} />`;
    })
    .join('');

  const bars = data
    .map((d, i) => {
      const bh = Math.max(d.value > 0 ? 4 : 0, (d.value / max) * plotH);
      const x = padL + i * slotW + (slotW - barW) / 2;
      const y = padT + plotH - bh;
      const cx = x + barW / 2;
      return `<g>
        <rect x="${x}" y="${y}" width="${barW}" height="${bh}" rx="5" fill="${barColorVars[d.team]}" />
        <text x="${cx}" y="${Math.max(14, y - 7)}" text-anchor="middle" fill="var(--text)" font-size="11" font-weight="700">${esc(d.display)}</text>
        <text x="${cx}" y="${h - 10}" text-anchor="middle" fill="var(--text-subtle)" font-size="11.5" font-weight="600">Tim ${d.team}</text>
      </g>`;
    })
    .join('');

  return `<svg class="ot-svg-chart" viewBox="0 0 ${w} ${h}" role="img" aria-label="Grafik perbandingan tim">${gridLines}${bars}</svg>`;
}

function renderDailyTrendSvg(points: OvertimeDailyTrendPoint[]): string {
  if (!points.length) return `<div class="ot-chart-empty">Belum ada tren harian pada periode ini</div>`;

  const w = 760;
  const h = 175;
  const padL = 36;
  const padR = 18;
  const padT = 22;
  const padB = 30;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const maxH = Math.max(1, ...points.map((p) => p.totalHours));

  const gridLines = [0, 0.5, 1]
    .map((f) => {
      const y = padT + plotH * (1 - f);
      const val = f === 0 ? '0' : formatHours(maxH * f);
      return `<g>
        <line x1="${padL}" y1="${y}" x2="${w - padR}" y2="${y}" stroke="var(--border)" stroke-width="1"${f === 0 ? '' : ' stroke-dasharray="3 3"'} />
        <text x="${padL - 8}" y="${y + 4}" text-anchor="end" fill="var(--text-subtle)" font-size="10">${esc(val)}</text>
      </g>`;
    })
    .join('');

  const coords = points.map((p, i) => {
    const x = points.length === 1 ? padL + plotW / 2 : padL + (i / (points.length - 1)) * plotW;
    const y = padT + plotH - (p.totalHours / maxH) * plotH;
    return { x, y, p };
  });

  const linePath = coords.map((c, i) => `${i === 0 ? 'M' : 'L'}${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
  const areaPath =
    coords.length > 1
      ? `${linePath} L${coords[coords.length - 1].x.toFixed(1)},${(padT + plotH).toFixed(1)} L${coords[0].x.toFixed(1)},${(padT + plotH).toFixed(1)} Z`
      : '';

  const labelStep = Math.max(1, Math.ceil(coords.length / 8));
  const xLabels = coords
    .filter((_, i) => i % labelStep === 0 || i === coords.length - 1)
    .map(
      (c) =>
        `<text x="${c.x.toFixed(1)}" y="${h - 10}" text-anchor="middle" fill="var(--text-subtle)" font-size="10">${esc(c.p.date.slice(5))}</text>`
    )
    .join('');

  const dots = coords
    .map(
      (c) =>
        `<circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="3.5" fill="var(--accent)"><title>${esc(formatShortDateId(c.p.date))}: ${esc(formatHours(c.p.totalHours))} jam · ${esc(formatRupiah(c.p.totalAmount))}</title></circle>`
    )
    .join('');

  return `<svg class="ot-svg-chart" viewBox="0 0 ${w} ${h}" role="img" aria-label="Tren lembur harian">
    ${gridLines}
    ${areaPath ? `<path d="${areaPath}" fill="var(--accent-soft)" />` : ''}
    ${coords.length > 1 ? `<path d="${linePath}" fill="none" stroke="var(--accent)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" />` : ''}
    ${dots}
    ${xLabels}
  </svg>`;
}

// === Entry Point (Layer 1 Frontend Super Admin Guard) ===
export function renderOvertimeView(root: HTMLElement): void {
  const mySeq = ++viewSeq;
  cleanupRuntime();

  if (getEffectiveRole() !== 'super_admin') {
    root.innerHTML = `<div class="ot-state-box is-error">
      <h3>Akses Ditolak</h3>
      <p>Menu Lemburan Inventory hanya dapat diakses oleh Super Admin.</p>
    </div>`;
    return;
  }

  root.innerHTML = renderLoadingSkeleton();

  void (async () => {
    const controller = new AbortController();
    activeAbort = controller;
    try {
      const access = await fetchOvertimeAccess(controller.signal);
      if (mySeq !== viewSeq || appState.currentTab !== 'lemburan') return;
      state.access = access;
      stopWatcher = startOvertimeLiveWatcher({
        liveChannel: access.liveChannel,
        liveEnabled: access.liveEnabled,
        currentRevision: access.revision,
        onStatus: (connected) => {
          state.liveConnected = connected;
          const dot = document.getElementById('ot-live-dot');
          const txt = document.getElementById('ot-live-txt');
          if (dot) dot.classList.toggle('connected', connected);
          if (txt) txt.textContent = connected ? 'Live' : 'Auto Sync';
        },
        onRevision: () => {
          if (appState.currentTab !== 'lemburan') {
            cleanupRuntime();
            return;
          }
          void loadSubTab(root, true);
        },
      });
      await loadSubTab(root, false);
    } catch (err: any) {
      if (err?.name === 'AbortError' || mySeq !== viewSeq) return;
      root.innerHTML = renderErrorState(err?.message || 'Tidak dapat memeriksa otorisasi Lemburan Inventory.');
      document.getElementById('ot-retry-btn')?.addEventListener('click', () => renderOvertimeView(root));
    }
  })();
}

async function loadSubTab(root: HTMLElement, silent: boolean): Promise<void> {
  if (appState.currentTab !== 'lemburan' || getEffectiveRole() !== 'super_admin') {
    cleanupRuntime();
    return;
  }
  if (activeAbort) activeAbort.abort();
  const controller = new AbortController();
  activeAbort = controller;

  state.errorMsg = '';
  if (!silent) renderShell(root, true);

  try {
    if (state.subTab === 'dashboard') {
      const dash = await fetchOvertimeDashboard(
        { from: state.dashFrom, to: state.dashTo, team: state.dashTeam, site: state.dashSite },
        controller.signal
      );
      state.dashboard = dash;
      if (state.access) {
        state.access.hourlyRate = dash.hourlyRate;
        if (dash.halfHourRate !== undefined) state.access.halfHourRate = dash.halfHourRate;
      }
    } else if (state.subTab === 'input') {
      const res = await fetchOvertimeEmployees({ status: 'active' }, controller.signal);
      state.inputEmployees = res.items;
    } else if (state.subTab === 'data') {
      const [entRes, empRes] = await Promise.all([
        fetchOvertimeEntries(
          {
            page: state.dataPage,
            limit: state.dataLimit,
            from: state.dataFrom,
            to: state.dataTo,
            team: state.dataTeam,
            employeePk: state.dataEmployeePk,
            q: state.dataQ,
            sortBy: state.dataSortBy,
            sortDir: state.dataSortDir,
          },
          controller.signal
        ),
        state.dataEmployeesList.length
          ? Promise.resolve({ revision: 0, items: state.dataEmployeesList })
          : fetchOvertimeEmployees({ status: 'all' }, controller.signal),
      ]);
      state.dataResult = entRes;
      state.dataPage = entRes.page;
      state.dataEmployeesList = empRes.items;
    } else if (state.subTab === 'rekap_karyawan') {
      state.rkResult = await fetchEmployeeRecap(
        { from: state.rkFrom, to: state.rkTo, team: state.rkTeam, q: state.rkQ },
        controller.signal
      );
    } else if (state.subTab === 'rekap_tim') {
      state.rtResult = await fetchTeamRecap({ from: state.rtFrom, to: state.rtTo }, controller.signal);
    } else if (state.subTab === 'laporan') {
      state.repResult = await fetchMonthlyOvertimeReport(
        { month: state.repMonth, team: state.repTeam, site: state.repSite },
        controller.signal
      );
    } else if (state.subTab === 'tarif') {
      const [sRes, aRes] = await Promise.all([
        fetchOvertimeSettings(controller.signal),
        fetchOvertimeAudit({ page: state.auditPage, limit: 15, action: state.auditAction }, controller.signal),
      ]);
      state.settings = sRes.settings;
      state.auditResult = aRes;
      if (state.access) {
        state.access.hourlyRate = sRes.settings.hourlyRate;
        state.access.halfHourRate = sRes.settings.halfHourRate;
      }
    }
  } catch (err: any) {
    if (err?.name === 'AbortError') return;
    state.errorMsg = err?.message || 'Gagal memuat data lemburan.';
  }

  if (appState.currentTab !== 'lemburan') {
    cleanupRuntime();
    return;
  }
  renderShell(root, false);
}

function getActivePeriodLabel(): string {
  if (state.subTab === 'laporan') return formatMonthYearId(state.repMonth);
  if (state.subTab === 'data') return `${formatShortDateId(state.dataFrom)} – ${formatShortDateId(state.dataTo)}`;
  if (state.subTab === 'rekap_karyawan') return `${formatShortDateId(state.rkFrom)} – ${formatShortDateId(state.rkTo)}`;
  if (state.subTab === 'rekap_tim') return `${formatShortDateId(state.rtFrom)} – ${formatShortDateId(state.rtTo)}`;
  return `${formatShortDateId(state.dashFrom)} – ${formatShortDateId(state.dashTo)}`;
}

function renderShell(root: HTMLElement, loading: boolean): void {
  const rate = state.access?.hourlyRate ?? DEFAULT_OVERTIME_RATE;
  const halfRate = state.access?.halfHourRate ?? DEFAULT_OVERTIME_HALF_HOUR_RATE;
  const contentHtml = loading
    ? renderLoadingSkeleton()
    : state.errorMsg
      ? renderErrorState(state.errorMsg)
      : state.subTab === 'dashboard'
        ? renderDashboardPage()
        : state.subTab === 'input'
          ? renderInputPage()
          : state.subTab === 'data'
            ? renderDataPage()
            : state.subTab === 'rekap_karyawan'
              ? renderRekapKaryawanPage()
              : state.subTab === 'rekap_tim'
                ? renderRekapTimPage()
                : state.subTab === 'laporan'
                  ? renderLaporanPage()
                  : renderTarifPage();

  root.innerHTML = `<div class="ot-shell">
    <div class="ot-header">
      <div>
        <h2 class="ot-header-title">Lemburan Inventory</h2>
        <div class="ot-header-meta">
          <span>Periode: <strong>${esc(getActivePeriodLabel())}</strong></span>
          <span class="ot-meta-sep">·</span>
          <span>Tarif: <strong class="num">${esc(formatRupiah(rate))}/jam · 30 mnt ${esc(formatRupiah(halfRate))}</strong></span>
          <span class="ot-meta-sep">·</span>
          <span class="ot-live-indicator"><span id="ot-live-dot" class="ot-live-dot${state.liveConnected ? ' connected' : ''}"></span><span id="ot-live-txt">${state.liveConnected ? 'Live' : 'Auto Sync'}</span></span>
        </div>
      </div>
      <div class="ot-btn-group">
        ${state.subTab !== 'input' ? `<button type="button" class="ot-btn ot-btn-primary" id="ot-header-add">+ Tambah Lembur</button>` : ''}
      </div>
    </div>

    <div class="ot-nav-wrap">
      <nav class="ot-nav" role="tablist" aria-label="Navigasi Lemburan Inventory">
        ${NAV_TABS.map(
          (t) =>
            `<button type="button" role="tab" aria-selected="${state.subTab === t.id}" class="ot-tab${state.subTab === t.id ? ' active' : ''}" data-ot-tab="${t.id}">${esc(t.label)}</button>`
        ).join('')}
      </nav>
    </div>

    <div id="ot-page-content">${contentHtml}</div>
  </div>`;

  root.querySelectorAll('[data-ot-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.getAttribute('data-ot-tab') as SubTab;
      if (next && next !== state.subTab) {
        state.subTab = next;
        void loadSubTab(root, false);
      }
    });
  });

  document.getElementById('ot-header-add')?.addEventListener('click', () => {
    state.subTab = 'input';
    void loadSubTab(root, false);
  });

  document.getElementById('ot-retry-btn')?.addEventListener('click', () => {
    void loadSubTab(root, false);
  });

  if (!loading && !state.errorMsg) {
    if (state.subTab === 'dashboard') bindDashboardPage(root);
    else if (state.subTab === 'input') bindInputPage(root);
    else if (state.subTab === 'data') bindDataPage(root);
    else if (state.subTab === 'rekap_karyawan') bindRekapKaryawanPage(root);
    else if (state.subTab === 'rekap_tim') bindRekapTimPage(root);
    else if (state.subTab === 'laporan') bindLaporanPage(root);
    else bindTarifPage(root);
  }
}

// === PAGE 1: DASHBOARD ===
function renderDashboardPage(): string {
  const d = state.dashboard;
  if (!d) return renderEmptyState('Data Dashboard Belum Tersedia', 'Belum ada ringkasan lembur untuk ditampilkan.');

  const teamColors: Record<OvertimeTeam, string> = {
    A: 'var(--accent)',
    B: 'var(--info)',
    C: 'var(--ok)',
  };
  const maxTopH = Math.max(1, ...d.topEmployees.map((e) => e.totalHours));
  const siteOpts = d.sites
    .map((s) => `<option value="${esc(s)}"${state.dashSite === s ? ' selected' : ''}>${esc(s)}</option>`)
    .join('');

  return `
    <div class="ot-panel">
      <div class="ot-toolbar">
        <div class="ot-field compact">
          <label>Periode Cepat</label>
          <div class="ot-preset-bar">
            <button type="button" class="ot-preset-btn${state.dashPreset === 'today' ? ' active' : ''}" data-dash-preset="today">Hari Ini</button>
            <button type="button" class="ot-preset-btn${state.dashPreset === 'week' ? ' active' : ''}" data-dash-preset="week">Minggu Ini</button>
            <button type="button" class="ot-preset-btn${state.dashPreset === 'month' ? ' active' : ''}" data-dash-preset="month">Bulan Ini</button>
          </div>
        </div>
        <div class="ot-field"><label>Dari Tanggal</label><input type="date" class="ot-input" id="ot-d-from" value="${esc(state.dashFrom)}" /></div>
        <div class="ot-field"><label>Sampai Tanggal</label><input type="date" class="ot-input" id="ot-d-to" value="${esc(state.dashTo)}" /></div>
        <div class="ot-field compact"><label>Tim</label><select class="ot-select" id="ot-d-team">
          <option value="ALL"${state.dashTeam === 'ALL' ? ' selected' : ''}>Semua Tim</option>
          ${OVERTIME_TEAMS.map((t) => `<option value="${t}"${state.dashTeam === t ? ' selected' : ''}>Tim ${t}</option>`).join('')}
        </select></div>
        <div class="ot-field compact"><label>Site</label><select class="ot-select" id="ot-d-site"><option value="ALL">Semua Site</option>${siteOpts}</select></div>
        <button type="button" class="ot-btn ot-btn-primary" id="ot-d-apply">Terapkan</button>
      </div>
    </div>

    <div class="ot-kpi-grid">
      <div class="ot-kpi">
        <span class="ot-kpi-label">Total Karyawan Lembur</span>
        <div class="ot-kpi-value num">${d.totalEmployees}<span class="ot-kpi-unit">org</span></div>
        <span class="ot-kpi-foot">Karyawan unik dalam periode</span>
      </div>
      <div class="ot-kpi">
        <span class="ot-kpi-label">Total Jam Lembur</span>
        <div class="ot-kpi-value num">${esc(formatHours(d.totalHours))}<span class="ot-kpi-unit">jam</span></div>
        <span class="ot-kpi-foot">Akumulasi jam sesuai filter</span>
      </div>
      <div class="ot-kpi">
        <span class="ot-kpi-label">Total Biaya Lembur</span>
        <div class="ot-kpi-value num">${esc(formatRupiah(d.totalAmount))}</div>
        <span class="ot-kpi-foot">Berdasarkan tarif historis transaksi</span>
      </div>
      <div class="ot-kpi">
        <span class="ot-kpi-label">Total Transaksi</span>
        <div class="ot-kpi-value num">${d.totalTransactions}<span class="ot-kpi-unit">trx</span></div>
        <span class="ot-kpi-foot">Tercatat & teraudit di database</span>
      </div>
    </div>

    <div class="ot-chart-grid-2">
      <div class="ot-panel">
        <div class="ot-panel-head">
          <div><h3 class="ot-panel-title">Jam Lembur per Tim</h3><p class="ot-panel-sub">Perbandingan akumulasi jam Tim A, B, dan C</p></div>
        </div>
        ${renderTeamBarChartSvg(
          OVERTIME_TEAMS.map((t) => ({
            team: t,
            value: d.byTeam[t].totalHours,
            display: `${formatHours(d.byTeam[t].totalHours)} j`,
          })),
          teamColors
        )}
      </div>
      <div class="ot-panel">
        <div class="ot-panel-head">
          <div><h3 class="ot-panel-title">Biaya Lembur per Tim</h3><p class="ot-panel-sub">Perbandingan pengeluaran biaya Tim A, B, dan C</p></div>
        </div>
        ${renderTeamBarChartSvg(
          OVERTIME_TEAMS.map((t) => ({
            team: t,
            value: d.byTeam[t].totalAmount,
            display: formatRupiahCompact(d.byTeam[t].totalAmount),
          })),
          teamColors
        )}
      </div>
    </div>

    <div class="ot-panel">
      <div class="ot-panel-head">
        <div><h3 class="ot-panel-title">Tren Lembur Harian</h3><p class="ot-panel-sub">Total jam lembur per hari pada periode aktif</p></div>
      </div>
      ${renderDailyTrendSvg(d.dailyTrend)}
    </div>

    <div class="ot-bottom-grid">
      <div class="ot-panel">
        <div class="ot-panel-head">
          <h3 class="ot-panel-title">Aktivitas Lembur Terbaru</h3>
          <button type="button" class="ot-btn ot-btn-sm" id="ot-d-goto-data">Lihat Semua</button>
        </div>
        ${
          d.recentEntries.length
            ? `<div class="ot-table-wrap"><table class="ot-table">
                <thead><tr><th>Tanggal</th><th>Nama</th><th>Tim</th><th class="num-col">Jam</th><th class="num-col">Nominal</th></tr></thead>
                <tbody>${d.recentEntries
                  .map(
                    (e) => `<tr>
                      <td class="mono" style="white-space:nowrap">${esc(e.overtimeDate)}</td>
                      <td><strong>${esc(e.employeeName)}</strong><div class="muted" style="font-size:11.5px">${esc(e.activity)}</div></td>
                      <td>${teamTag(e.team)}</td>
                      <td class="num-col">${esc(formatHours(e.hours))} j</td>
                      <td class="num-col"><strong>${esc(formatRupiah(e.totalAmount))}</strong></td>
                    </tr>`
                  )
                  .join('')}</tbody>
              </table></div>`
            : renderEmptyState('Belum Ada Aktivitas', 'Tambahkan transaksi lembur pertama melalui tombol Tambah Lembur.')
        }
      </div>

      <div style="display:flex;flex-direction:column;gap:12px">
        <div class="ot-panel">
          <div class="ot-panel-head"><h3 class="ot-panel-title">Top 5 Karyawan (Jam Tertinggi)</h3></div>
          ${
            d.topEmployees.length
              ? `<div class="ot-rank-list">${d.topEmployees
                  .map((e, idx) => {
                    const pct = Math.round((e.totalHours / maxTopH) * 100);
                    return `<div class="ot-rank-row">
                      <div class="ot-rank-head">
                        <span><strong>${idx + 1}. ${esc(e.employeeName)}</strong> <span class="muted" style="font-size:11.5px">(${esc(e.team)})</span></span>
                        <span class="num"><strong>${esc(formatHours(e.totalHours))} j</strong> · ${esc(formatRupiah(e.totalAmount))}</span>
                      </div>
                      <div class="ot-bar-track"><div class="ot-bar-fill team-${e.team}" style="width:${pct}%"></div></div>
                    </div>`;
                  })
                  .join('')}</div>`
              : `<p class="muted" style="margin:0;font-size:12.5px">Belum ada data pada periode ini.</p>`
          }
        </div>

        <div class="ot-panel">
          <div class="ot-panel-head"><h3 class="ot-panel-title">Rekap Tim A, B, C</h3></div>
          <div class="ot-table-wrap"><table class="ot-table">
            <thead><tr><th>Tim</th><th class="num-col">Karyawan</th><th class="num-col">Jam</th><th class="num-col">Biaya</th></tr></thead>
            <tbody>${OVERTIME_TEAMS.map((t) => {
              const s = d.byTeam[t];
              return `<tr>
                <td>${teamTag(t)}</td>
                <td class="num-col">${s.employeesCount}</td>
                <td class="num-col">${esc(formatHours(s.totalHours))} j</td>
                <td class="num-col"><strong>${esc(formatRupiah(s.totalAmount))}</strong></td>
              </tr>`;
            }).join('')}</tbody>
          </table></div>
        </div>
      </div>
    </div>
  `;
}

function bindDashboardPage(root: HTMLElement): void {
  root.querySelectorAll('[data-dash-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = btn.getAttribute('data-dash-preset') as 'today' | 'week' | 'month';
      const r = computeDateRangePreset(p, getCurrentWibIsoDate());
      state.dashPreset = p;
      state.dashFrom = r.from;
      state.dashTo = r.to;
      void loadSubTab(root, false);
    });
  });
  document.getElementById('ot-d-apply')?.addEventListener('click', () => {
    state.dashPreset = 'custom';
    state.dashFrom = (document.getElementById('ot-d-from') as HTMLInputElement).value;
    state.dashTo = (document.getElementById('ot-d-to') as HTMLInputElement).value;
    state.dashTeam = (document.getElementById('ot-d-team') as HTMLSelectElement).value;
    state.dashSite = (document.getElementById('ot-d-site') as HTMLSelectElement).value;
    void loadSubTab(root, false);
  });
  document.getElementById('ot-d-goto-data')?.addEventListener('click', () => {
    state.subTab = 'data';
    void loadSubTab(root, false);
  });
}

// === PAGE 2: INPUT LEMBUR (Single + Editable Bulk Table) ===
function renderInputPage(): string {
  const rate = state.access?.hourlyRate ?? DEFAULT_OVERTIME_RATE;
  const halfRate = state.access?.halfHourRate ?? DEFAULT_OVERTIME_HALF_HOUR_RATE;
  const teamEmps = state.inputEmployees.filter((e) => e.team === state.inputTeam);

  if (!state.inputEmployees.length) {
    return `<div class="ot-panel">
      <div class="ot-state-box">
        <h3>Master Karyawan Masih Kosong</h3>
        <p>Tambahkan atau import daftar karyawan Tim A, B, dan C terlebih dahulu sebelum mencatat lembur.</p>
        <div style="margin-top:14px"><button type="button" class="ot-btn ot-btn-primary" id="ot-inp-manage-emp">+ Tambah / Import Karyawan</button></div>
      </div>
    </div>`;
  }

  const modeSwitch = `
    <div class="ot-panel-head">
      <div class="ot-preset-bar">
        <button type="button" class="ot-preset-btn${state.inputMode === 'single' ? ' active' : ''}" data-inp-mode="single">Input Satuan</button>
        <button type="button" class="ot-preset-btn${state.inputMode === 'bulk' ? ' active' : ''}" data-inp-mode="bulk">Bulk Input (Tabel)</button>
      </div>
      <div class="ot-btn-group">
        <button type="button" class="ot-btn ot-btn-sm" id="ot-inp-manage-emp">Kelola Master Karyawan</button>
      </div>
    </div>`;

  if (state.inputMode === 'single') {
    const picked = teamEmps.find((e) => e.id === state.inputSingleEmpPk) || null;
    const h = roundHours(state.inputSingleHours);
    const breakdown = describeOvertimeRateBreakdown(h, rate, halfRate);
    const estTotal = Number.isFinite(h) && h > 0 ? breakdown.totalAmount : 0;

    return `<div class="ot-panel">
      ${modeSwitch}
      <form id="ot-single-form" style="display:flex;flex-direction:column;gap:14px">
        <div class="ot-form-grid">
          <div class="ot-field">
            <label for="ot-s-date">1. Tanggal Lembur</label>
            <input type="date" class="ot-input" id="ot-s-date" value="${esc(state.inputDate)}" required />
          </div>
          <div class="ot-field">
            <label for="ot-s-team">2. Pilih Tim</label>
            <select class="ot-select" id="ot-s-team">
              ${OVERTIME_TEAMS.map((t) => `<option value="${t}"${state.inputTeam === t ? ' selected' : ''}>Tim ${t}</option>`).join('')}
            </select>
          </div>
          <div class="ot-field">
            <label for="ot-s-emp">3. Pilih Karyawan</label>
            <select class="ot-select" id="ot-s-emp" required>
              <option value="">— Pilih Karyawan Tim ${state.inputTeam} —</option>
              ${teamEmps.map((e) => `<option value="${esc(e.id)}"${e.id === state.inputSingleEmpPk ? ' selected' : ''}>${esc(e.fullName)}</option>`).join('')}
            </select>
          </div>
          <div class="ot-field">
            <label>4. Employee ID (Otomatis)</label>
            <input type="text" class="ot-input mono" value="${esc(picked?.employeeId || '')}" readonly placeholder="—" />
          </div>
          <div class="ot-field">
            <label>5. Jabatan (Otomatis)</label>
            <input type="text" class="ot-input" value="${esc(picked?.position || '')}" readonly placeholder="—" />
          </div>
          <div class="ot-field">
            <label>6. Site (Otomatis)</label>
            <input type="text" class="ot-input" value="${esc(picked?.site || '')}" readonly placeholder="—" />
          </div>
          <div class="ot-field">
            <label for="ot-s-hours">7. Jumlah Jam Lembur</label>
            <input type="text" inputmode="decimal" class="ot-input num" id="ot-s-hours" value="${esc(state.inputSingleHours)}" placeholder="Contoh: 2,5" required />
            <div class="ot-chip-row">
              ${[0.5, 1, 1.5, 2, 2.5, 3].map((dur) => `<button type="button" class="ot-chip" data-s-dur="${dur}">${formatHours(dur)} j</button>`).join('')}
            </div>
          </div>
          <div class="ot-field ot-span-2">
            <label for="ot-s-activity">8. Deskripsi Pekerjaan</label>
            <input type="text" class="ot-input" id="ot-s-activity" value="${esc(state.inputSingleActivity)}" placeholder="Mis. Bongkar muatan, Stock opname…" required />
            <div class="ot-chip-row">
              ${OVERTIME_ACTIVITY_PRESETS.map((p) => `<button type="button" class="ot-chip" data-s-preset="${esc(p)}">${esc(p)}</button>`).join('')}
            </div>
          </div>
          <div class="ot-field ot-span-full">
            <label for="ot-s-notes">Catatan Tambahan (Opsional)</label>
            <input type="text" class="ot-input" id="ot-s-notes" value="${esc(state.inputSingleNotes)}" placeholder="Catatan tambahan jika diperlukan…" />
          </div>
        </div>

        <div class="ot-total-banner">
          <div>
            <div style="font-size:12px;color:var(--text-subtle);font-weight:600">9. Total Nominal Otomatis (1 jam ${esc(formatRupiah(rate))} · 30 mnt ${esc(formatRupiah(halfRate))})</div>
            <div class="ot-total-banner-val" id="ot-s-total">${esc(formatRupiah(estTotal))}</div>
            <div style="font-size:11.5px;color:var(--text-subtle);margin-top:2px" id="ot-s-breakdown">${esc(breakdown.label)}</div>
          </div>
          <button type="submit" class="ot-btn ot-btn-primary" id="ot-s-submit"${state.inputSubmitting ? ' disabled' : ''}>Simpan Transaksi Lembur</button>
        </div>
      </form>
    </div>`;
  }

  // Editable Bulk Table
  let bulkHours = 0;
  let bulkTotal = 0;
  const rowsHtml = state.bulkRows
    .map((r, i) => {
      const picked = teamEmps.find((e) => e.id === r.employeePk) || null;
      const h = roundHours(r.hours);
      const validH = Number.isFinite(h) && h > 0 ? h : 0;
      const amt = calculateOvertimeTotal(validH, rate, halfRate);
      bulkHours += validH;
      bulkTotal += amt;
      return `<tr>
        <td style="text-align:center;color:var(--text-subtle)">${i + 1}</td>
        <td style="min-width:190px">
          <select class="ot-select" data-b-emp="${i}">
            <option value="">— Pilih Karyawan —</option>
            ${teamEmps.map((e) => `<option value="${esc(e.id)}"${e.id === r.employeePk ? ' selected' : ''}>${esc(e.fullName)}</option>`).join('')}
          </select>
        </td>
        <td class="mono" style="font-size:12px">${esc(picked?.employeeId || '-')}</td>
        <td style="font-size:12px">${esc(picked?.position || '-')}</td>
        <td style="font-size:12px">${esc(picked?.site || '-')}</td>
        <td style="width:92px"><input type="text" inputmode="decimal" class="ot-input num" data-b-hrs="${i}" value="${esc(r.hours)}" placeholder="2.5" /></td>
        <td style="min-width:190px"><input type="text" class="ot-input" data-b-act="${i}" value="${esc(r.activity)}" placeholder="${esc(state.bulkDefaultActivity || 'Deskripsi pekerjaan…')}" /></td>
        <td class="num-col"><strong data-b-sub="${i}">${esc(formatRupiah(amt))}</strong></td>
        <td style="width:46px;text-align:center"><button type="button" class="ot-btn ot-btn-sm ot-btn-danger" data-b-rm="${i}"${state.bulkRows.length <= 1 ? ' disabled' : ''}>✕</button></td>
      </tr>`;
    })
    .join('');

  return `<div class="ot-panel">
    ${modeSwitch}
    <div class="ot-toolbar" style="margin-bottom:12px">
      <div class="ot-field compact"><label>Tanggal Lembur</label><input type="date" class="ot-input" id="ot-b-date" value="${esc(state.inputDate)}" /></div>
      <div class="ot-field compact"><label>Tim</label><select class="ot-select" id="ot-b-team">
        ${OVERTIME_TEAMS.map((t) => `<option value="${t}"${state.inputTeam === t ? ' selected' : ''}>Tim ${t}</option>`).join('')}
      </select></div>
      <div class="ot-field grow"><label>Aktivitas Default (untuk baris kosong)</label><input type="text" class="ot-input" id="ot-b-defact" value="${esc(state.bulkDefaultActivity)}" placeholder="Mis. Bongkar kiriman gudang" /></div>
      <button type="button" class="ot-btn" id="ot-b-add-row">+ Tambah Baris</button>
    </div>

    ${
      !teamEmps.length
        ? renderEmptyState(`Belum Ada Karyawan di Tim ${state.inputTeam}`, 'Klik "Kelola Master Karyawan" untuk menambahkan anggota tim ini.')
        : `<div class="ot-table-wrap">
            <table class="ot-table ot-bulk-table">
              <thead>
                <tr>
                  <th style="width:40px;text-align:center">#</th>
                  <th>Karyawan</th>
                  <th>ID</th>
                  <th>Jabatan</th>
                  <th>Site</th>
                  <th>Jam</th>
                  <th>Deskripsi Pekerjaan</th>
                  <th class="num-col">Nominal</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>${rowsHtml}</tbody>
              <tfoot>
                <tr>
                  <td colspan="5" style="text-align:right">Total Sesi</td>
                  <td class="num-col" id="ot-b-tot-hrs">${esc(formatHours(bulkHours))} j</td>
                  <td></td>
                  <td class="num-col" id="ot-b-tot-amt">${esc(formatRupiah(bulkTotal))}</td>
                  <td></td>
                </tr>
              </tfoot>
            </table>
          </div>
          <div style="display:flex;justify-content:flex-end;margin-top:12px;gap:8px">
            <button type="button" class="ot-btn" id="ot-b-reset">Reset Baris</button>
            <button type="button" class="ot-btn ot-btn-primary" id="ot-b-submit"${state.inputSubmitting ? ' disabled' : ''}>Simpan Semua Baris</button>
          </div>`
    }
  </div>`;
}

function bindInputPage(root: HTMLElement): void {
  const rate = state.access?.hourlyRate ?? DEFAULT_OVERTIME_RATE;
  const halfRate = state.access?.halfHourRate ?? DEFAULT_OVERTIME_HALF_HOUR_RATE;

  root.querySelectorAll('[data-inp-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.inputMode = btn.getAttribute('data-inp-mode') as 'single' | 'bulk';
      renderShell(root, false);
    });
  });

  document.getElementById('ot-inp-manage-emp')?.addEventListener('click', () => {
    void openMasterEmployeesModal(root);
  });

  if (state.inputMode === 'single') {
    document.getElementById('ot-s-date')?.addEventListener('change', (e) => {
      state.inputDate = (e.target as HTMLInputElement).value;
    });
    document.getElementById('ot-s-team')?.addEventListener('change', (e) => {
      state.inputTeam = normalizeOvertimeTeam((e.target as HTMLSelectElement).value) || 'A';
      state.inputSingleEmpPk = '';
      renderShell(root, false);
    });
    document.getElementById('ot-s-emp')?.addEventListener('change', (e) => {
      state.inputSingleEmpPk = (e.target as HTMLSelectElement).value;
      renderShell(root, false);
    });
    const updateSinglePreview = (rawVal: string) => {
      state.inputSingleHours = rawVal;
      const h = roundHours(rawVal);
      const b = describeOvertimeRateBreakdown(h, rate, halfRate);
      const el = document.getElementById('ot-s-total');
      const bl = document.getElementById('ot-s-breakdown');
      if (el) el.textContent = formatRupiah(Number.isFinite(h) && h > 0 ? b.totalAmount : 0);
      if (bl) bl.textContent = b.label;
    };
    document.getElementById('ot-s-hours')?.addEventListener('input', (e) => {
      updateSinglePreview((e.target as HTMLInputElement).value);
    });
    root.querySelectorAll('[data-s-dur]').forEach((chip) => {
      chip.addEventListener('click', () => {
        const val = chip.getAttribute('data-s-dur') || '';
        const inp = document.getElementById('ot-s-hours') as HTMLInputElement | null;
        if (inp) inp.value = val;
        updateSinglePreview(val);
      });
    });
    document.getElementById('ot-s-activity')?.addEventListener('input', (e) => {
      state.inputSingleActivity = (e.target as HTMLInputElement).value;
    });
    document.getElementById('ot-s-notes')?.addEventListener('input', (e) => {
      state.inputSingleNotes = (e.target as HTMLInputElement).value;
    });
    root.querySelectorAll('[data-s-preset]').forEach((chip) => {
      chip.addEventListener('click', () => {
        const val = chip.getAttribute('data-s-preset') || '';
        state.inputSingleActivity = val;
        const inp = document.getElementById('ot-s-activity') as HTMLInputElement | null;
        if (inp) inp.value = val;
      });
    });

    document.getElementById('ot-single-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (state.inputSubmitting) return;
      const h = roundHours(state.inputSingleHours);
      if (!state.inputSingleEmpPk) {
        showToast('Pilih karyawan terlebih dahulu.', 'warn');
        return;
      }
      if (!Number.isFinite(h) || h <= 0 || h > 24) {
        showToast('Jam lembur harus di antara 0,1 sampai 24 jam.', 'warn');
        return;
      }
      if (state.inputSingleActivity.trim().length < 2) {
        showToast('Deskripsi pekerjaan wajib diisi.', 'warn');
        return;
      }
      state.inputSubmitting = true;
      const btn = document.getElementById('ot-s-submit') as HTMLButtonElement | null;
      if (btn) btn.disabled = true;
      try {
        const res = await createOvertimeBatch({
          overtimeDate: state.inputDate,
          team: state.inputTeam,
          activity: state.inputSingleActivity.trim(),
          notes: state.inputSingleNotes.trim(),
          idempotencyKey: state.inputIdempKey,
          items: [{ employeePk: state.inputSingleEmpPk, hours: h }],
        });
        state.inputIdempKey = freshIdempKey();
        state.inputSingleEmpPk = '';
        state.inputSingleHours = '2';
        state.inputSingleActivity = '';
        state.inputSingleNotes = '';
        if (res.createdCount === 0 && res.duplicatesSkipped > 0) {
          showToast('Transaksi sudah pernah tersimpan (duplikat dicegah).', 'warn');
        } else {
          showToast('Transaksi lembur berhasil disimpan.', 'ok');
        }
      } catch (err: any) {
        showToast(err?.message || 'Gagal menyimpan transaksi lembur.', 'err');
      } finally {
        state.inputSubmitting = false;
        renderShell(root, false);
      }
    });
    return;
  }

  // Bulk mode bindings
  const recalcBulk = () => {
    let tH = 0;
    let tA = 0;
    state.bulkRows.forEach((r, i) => {
      const h = roundHours(r.hours);
      const validH = Number.isFinite(h) && h > 0 ? h : 0;
      const amt = calculateOvertimeTotal(validH, rate, halfRate);
      tH += validH;
      tA += amt;
      const cell = root.querySelector(`[data-b-sub="${i}"]`);
      if (cell) cell.textContent = formatRupiah(amt);
    });
    const th = document.getElementById('ot-b-tot-hrs');
    const ta = document.getElementById('ot-b-tot-amt');
    if (th) th.textContent = `${formatHours(tH)} j`;
    if (ta) ta.textContent = formatRupiah(tA);
  };

  document.getElementById('ot-b-date')?.addEventListener('change', (e) => {
    state.inputDate = (e.target as HTMLInputElement).value;
  });
  document.getElementById('ot-b-team')?.addEventListener('change', (e) => {
    state.inputTeam = normalizeOvertimeTeam((e.target as HTMLSelectElement).value) || 'A';
    state.bulkRows = [
      { employeePk: '', hours: '2', activity: '' },
      { employeePk: '', hours: '2', activity: '' },
    ];
    renderShell(root, false);
  });
  document.getElementById('ot-b-defact')?.addEventListener('input', (e) => {
    state.bulkDefaultActivity = (e.target as HTMLInputElement).value;
  });
  document.getElementById('ot-b-add-row')?.addEventListener('click', () => {
    state.bulkRows.push({ employeePk: '', hours: '2', activity: '' });
    renderShell(root, false);
  });
  document.getElementById('ot-b-reset')?.addEventListener('click', () => {
    state.bulkRows = [
      { employeePk: '', hours: '2', activity: '' },
      { employeePk: '', hours: '2', activity: '' },
    ];
    state.inputIdempKey = freshIdempKey();
    renderShell(root, false);
  });
  root.querySelectorAll('[data-b-emp]').forEach((el) => {
    el.addEventListener('change', () => {
      const i = Number(el.getAttribute('data-b-emp'));
      state.bulkRows[i].employeePk = (el as HTMLSelectElement).value;
      renderShell(root, false);
    });
  });
  root.querySelectorAll('[data-b-hrs]').forEach((el) => {
    el.addEventListener('input', () => {
      const i = Number(el.getAttribute('data-b-hrs'));
      state.bulkRows[i].hours = (el as HTMLInputElement).value;
      recalcBulk();
    });
  });
  root.querySelectorAll('[data-b-act]').forEach((el) => {
    el.addEventListener('input', () => {
      const i = Number(el.getAttribute('data-b-act'));
      state.bulkRows[i].activity = (el as HTMLInputElement).value;
    });
  });
  root.querySelectorAll('[data-b-rm]').forEach((el) => {
    el.addEventListener('click', () => {
      const i = Number(el.getAttribute('data-b-rm'));
      if (state.bulkRows.length > 1) {
        state.bulkRows.splice(i, 1);
        renderShell(root, false);
      }
    });
  });

  document.getElementById('ot-b-submit')?.addEventListener('click', async () => {
    if (state.inputSubmitting) return;
    const filled = state.bulkRows.filter((r) => r.employeePk);
    if (!filled.length) {
      showToast('Pilih minimal 1 karyawan pada tabel.', 'warn');
      return;
    }
    const items = filled.map((r) => ({
      employeePk: r.employeePk,
      hours: roundHours(r.hours),
      activity: (r.activity || state.bulkDefaultActivity).trim(),
    }));
    if (items.some((it) => !Number.isFinite(it.hours) || it.hours <= 0 || it.hours > 24)) {
      showToast('Pastikan jam lembur di setiap baris valid (0,1 - 24).', 'warn');
      return;
    }
    if (items.some((it) => it.activity.length < 2)) {
      showToast('Isi deskripsi pekerjaan di setiap baris atau pada kolom Aktivitas Default.', 'warn');
      return;
    }
    state.inputSubmitting = true;
    const btn = document.getElementById('ot-b-submit') as HTMLButtonElement | null;
    if (btn) btn.disabled = true;
    try {
      const res = await createOvertimeBatch({
        overtimeDate: state.inputDate,
        team: state.inputTeam,
        activity: state.bulkDefaultActivity.trim(),
        idempotencyKey: state.inputIdempKey,
        items,
      });
      state.inputIdempKey = freshIdempKey();
      state.bulkRows = [
        { employeePk: '', hours: '2', activity: '' },
        { employeePk: '', hours: '2', activity: '' },
      ];
      state.bulkDefaultActivity = '';
      const extra = res.duplicatesSkipped ? ` (${res.duplicatesSkipped} duplikat dicegah)` : '';
      showToast(
        res.createdCount === 0 && res.duplicatesSkipped > 0
          ? 'Seluruh baris sudah pernah tersimpan sebelumnya (duplikat dicegah).'
          : `${res.createdCount} transaksi lembur berhasil disimpan${extra}.`,
        res.createdCount > 0 ? 'ok' : 'warn'
      );
    } catch (err: any) {
      showToast(err?.message || 'Gagal menyimpan bulk input.', 'err');
    } finally {
      state.inputSubmitting = false;
      renderShell(root, false);
    }
  });
}

// === PAGE 3: DATA LEMBUR (Desktop Table + Mobile Cards) ===
const savingInput = new Set<string>();

function doneCheckbox(entry: OvertimeEntryDTO) {
  return `<input type="checkbox" data-ot-done="${esc(entry.id)}"
    aria-label="Done Input ${esc(entry.employeeName)} ${esc(entry.overtimeDate)}"
    style="width:18px;height:18px;accent-color:var(--accent);cursor:pointer"
    ${entry.inputDone ? 'checked' : ''} ${savingInput.has(entry.id) ? 'disabled' : ''}>`;
}

function renderDataPage(): string {
  const dr = state.dataResult;
  const items = dr?.items || [];
  const sortInd = (c: string) => (state.dataSortBy === c ? (state.dataSortDir === 'asc' ? ' ▲' : ' ▼') : '');
  const empOpts = state.dataEmployeesList
    .map((e) => `<option value="${esc(e.id)}"${state.dataEmployeePk === e.id ? ' selected' : ''}>${esc(e.fullName)} (${esc(e.employeeId)})</option>`)
    .join('');

  return `<div class="ot-panel">
    <div class="ot-toolbar" style="margin-bottom:12px">
      <div class="ot-field compact"><label>Dari Tanggal</label><input type="date" class="ot-input" id="ot-dt-from" value="${esc(state.dataFrom)}" /></div>
      <div class="ot-field compact"><label>Sampai Tanggal</label><input type="date" class="ot-input" id="ot-dt-to" value="${esc(state.dataTo)}" /></div>
      <div class="ot-field compact"><label>Tim</label><select class="ot-select" id="ot-dt-team">
        <option value="ALL"${state.dataTeam === 'ALL' ? ' selected' : ''}>Semua Tim</option>
        ${OVERTIME_TEAMS.map((t) => `<option value="${t}"${state.dataTeam === t ? ' selected' : ''}>Tim ${t}</option>`).join('')}
      </select></div>
      <div class="ot-field"><label>Karyawan</label><select class="ot-select" id="ot-dt-emp"><option value="ALL">Semua Karyawan</option>${empOpts}</select></div>
      <div class="ot-field grow"><label>Cari</label><input type="search" class="ot-input" id="ot-dt-q" value="${esc(state.dataQ)}" placeholder="Nama, ID, site, atau deskripsi…" /></div>
    </div>

    <div class="ot-summary-strip">
      <span>Menampilkan <strong class="num">${items.length}</strong> dari <strong class="num">${dr?.totalItems || 0}</strong> transaksi</span>
      <span>Total Jam: <strong class="num">${esc(formatHours(dr?.filteredHours || 0))} jam</strong> · Total Nominal: <strong class="num">${esc(formatRupiah(dr?.filteredAmount || 0))}</strong></span>
    </div>

    ${
      !items.length
        ? renderEmptyState('Tidak Ada Data Lembur', 'Coba ubah filter tanggal, tim, atau kata kunci pencarian.')
        : `
      <div class="ot-table-wrap ot-desktop-table">
        <table class="ot-table">
          <thead>
            <tr>
              <th><button type="button" class="ot-sort-btn" data-dt-sort="date">Tanggal${sortInd('date')}</button></th>
              <th>Employee ID</th>
              <th><button type="button" class="ot-sort-btn" data-dt-sort="name">Nama${sortInd('name')}</button></th>
              <th>Tim</th>
              <th>Site</th>
              <th class="num-col"><button type="button" class="ot-sort-btn" data-dt-sort="hours">Jam${sortInd('hours')}</button></th>
              <th class="num-col"><button type="button" class="ot-sort-btn" data-dt-sort="total">Nominal${sortInd('total')}</button></th>
              <th style="text-align:center">Done Input</th>
              <th>Aksi</th>
            </tr>
          </thead>
          <tbody>
            ${items
              .map(
                (r) => `<tr>
                  <td class="mono">${esc(r.overtimeDate)}</td>
                  <td class="mono">${esc(r.employeeId)}</td>
                  <td><strong>${esc(r.employeeName)}</strong></td>
                  <td>${teamTag(r.team)}</td>
                  <td>${esc(r.site || '-')}</td>
                  <td class="num-col">${esc(formatHours(r.hours))} j</td>
                  <td class="num-col"><strong>${esc(formatRupiah(r.totalAmount))}</strong></td>
                  <td style="text-align:center">${doneCheckbox(r)}</td>
                  <td style="white-space:nowrap">
                    <div class="ot-btn-group">
                      <button type="button" class="ot-btn ot-btn-sm" data-dt-detail="${esc(r.id)}">Detail</button>
                      <button type="button" class="ot-btn ot-btn-sm" data-dt-edit="${esc(r.id)}">Edit</button>
                      <button type="button" class="ot-btn ot-btn-sm ot-btn-danger" data-dt-del="${esc(r.id)}">Hapus</button>
                    </div>
                  </td>
                </tr>`
              )
              .join('')}
          </tbody>
        </table>
      </div>

      <div class="ot-mobile-list">
        ${items
          .map(
            (r) => `<div class="ot-mobile-card">
              <div class="ot-mobile-card-top">
                <div>
                  <strong>${esc(r.employeeName)}</strong>
                  <div class="muted mono" style="font-size:11.5px">${esc(r.employeeId)} · ${esc(r.overtimeDate)}</div>
                </div>
                ${teamTag(r.team)}
              </div>
              <div class="ot-mobile-card-grid">
                <div><span class="muted">Site:</span> ${esc(r.site || '-')}</div>
                <div><span class="muted">Jam:</span> <strong class="num">${esc(formatHours(r.hours))} jam</strong></div>
                <div style="grid-column:1 / -1"><span class="muted">Nominal:</span> <strong class="num">${esc(formatRupiah(r.totalAmount))}</strong></div>
              </div>
              <label style="display:flex;align-items:center;gap:8px;padding:8px 0">${doneCheckbox(r)} Done Input</label>
              <div class="ot-btn-group">
                <button type="button" class="ot-btn ot-btn-sm" data-dt-detail="${esc(r.id)}">Detail</button>
                <button type="button" class="ot-btn ot-btn-sm" data-dt-edit="${esc(r.id)}">Edit</button>
                <button type="button" class="ot-btn ot-btn-sm ot-btn-danger" data-dt-del="${esc(r.id)}">Hapus</button>
              </div>
            </div>`
          )
          .join('')}
      </div>

      <div class="ot-pagination">
        <span>Halaman ${dr?.page || 1} dari ${dr?.totalPages || 1}</span>
        <div class="ot-btn-group">
          <button type="button" class="ot-btn ot-btn-sm" id="ot-dt-prev"${(dr?.page || 1) <= 1 ? ' disabled' : ''}>← Sebelumnya</button>
          <button type="button" class="ot-btn ot-btn-sm" id="ot-dt-next"${(dr?.page || 1) >= (dr?.totalPages || 1) ? ' disabled' : ''}>Berikutnya →</button>
        </div>
      </div>`
    }
  </div>`;
}

function bindDataPage(root: HTMLElement): void {
  root.querySelectorAll<HTMLInputElement>('[data-ot-done]').forEach(box => {
    box.onchange = async () => {
      const id = box.dataset.otDone;
      const entry = state.dataResult?.items.find(item => item.id === id);
      if (!entry || savingInput.has(id)) return;
      const done = box.checked;
      savingInput.add(id);
      const paint = (checked: boolean) => {
        root.querySelectorAll<HTMLInputElement>('[data-ot-done]').forEach(el => {
          if (el.dataset.otDone !== id) return;
          el.checked = checked;
          el.disabled = savingInput.has(id);
        });
      };
      paint(done);
      try {
        const {item} = await setOvertimeInputDone(id, done, entry.updatedAt);
        const current = state.dataResult?.items.find(row => row.id === id);
        if (current && current.updatedAt <= item.updatedAt) Object.assign(current, item);
        showToast(done ? 'Done Input tersimpan.' : 'Done Input dibatalkan.', 'ok');
      } catch (error: any) {
        showToast(error?.message || 'Gagal menyimpan status input.', 'err');
        if (box.isConnected) void loadSubTab(root, true);
      } finally {
        savingInput.delete(id);
        paint(!!state.dataResult?.items.find(row => row.id === id)?.inputDone);
      }
    };
  });
  const applyNow = () => {
    state.dataPage = 1;
    void loadSubTab(root, false);
  };
  document.getElementById('ot-dt-from')?.addEventListener('change', (e) => {
    state.dataFrom = (e.target as HTMLInputElement).value;
    applyNow();
  });
  document.getElementById('ot-dt-to')?.addEventListener('change', (e) => {
    state.dataTo = (e.target as HTMLInputElement).value;
    applyNow();
  });
  document.getElementById('ot-dt-team')?.addEventListener('change', (e) => {
    state.dataTeam = (e.target as HTMLSelectElement).value;
    applyNow();
  });
  document.getElementById('ot-dt-emp')?.addEventListener('change', (e) => {
    state.dataEmployeePk = (e.target as HTMLSelectElement).value;
    applyNow();
  });
  // Debounced search (300ms)
  document.getElementById('ot-dt-q')?.addEventListener('input', (e) => {
    state.dataQ = (e.target as HTMLInputElement).value.trim();
    if (searchDebounce) clearTimeout(searchDebounce);
    searchDebounce = setTimeout(() => {
      state.dataPage = 1;
      void loadSubTab(root, false);
    }, 300);
  });

  root.querySelectorAll('[data-dt-sort]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const col = btn.getAttribute('data-dt-sort') as ViewState['dataSortBy'];
      if (state.dataSortBy === col) state.dataSortDir = state.dataSortDir === 'asc' ? 'desc' : 'asc';
      else {
        state.dataSortBy = col;
        state.dataSortDir = 'desc';
      }
      state.dataPage = 1;
      void loadSubTab(root, false);
    });
  });

  document.getElementById('ot-dt-prev')?.addEventListener('click', () => {
    if (state.dataPage > 1) {
      state.dataPage -= 1;
      void loadSubTab(root, false);
    }
  });
  document.getElementById('ot-dt-next')?.addEventListener('click', () => {
    if (state.dataResult && state.dataPage < state.dataResult.totalPages) {
      state.dataPage += 1;
      void loadSubTab(root, false);
    }
  });

  root.querySelectorAll('[data-dt-detail]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-dt-detail') || '';
      const entry = state.dataResult?.items.find((x) => x.id === id);
      if (entry) openDetailModal(entry);
    });
  });
  root.querySelectorAll('[data-dt-edit]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-dt-edit') || '';
      const entry = state.dataResult?.items.find((x) => x.id === id);
      if (entry) openEditModal(root, entry, btn as HTMLElement);
    });
  });
  root.querySelectorAll('[data-dt-del]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-dt-del') || '';
      const entry = state.dataResult?.items.find((x) => x.id === id);
      void confirmActionModal({
        title: 'Hapus Transaksi Lembur',
        message: entry
          ? 'Hapus transaksi lembur ' + entry.employeeName + ' (' + formatShortDateId(entry.overtimeDate) + ' · ' + formatHours(entry.hours) + ' jam)?'
          : 'Hapus transaksi lembur ini?',
        impact: 'Transaksi dinonaktifkan dari rekap & total pembayaran. Histori perubahan tetap tersimpan di Audit Log.',
        impactTone: 'warn',
        confirmLabel: 'Ya, Hapus',
        danger: true,
        onConfirm: async () => {
          await deleteOvertimeEntry(id);
          showToast('Transaksi lembur dihapus.', 'ok');
          await loadSubTab(root, false);
        },
      });
    });
  });
}

// === PAGE 4: REKAP KARYAWAN ===
function renderRekapKaryawanPage(): string {
  const rk = state.rkResult;
  const items = rk?.items || [];
  return `<div class="ot-panel">
    <div class="ot-panel-head">
      <div><h3 class="ot-panel-title">Rekap Lembur per Karyawan</h3><p class="ot-panel-sub">Total hari, jam, dan biaya lembur setiap karyawan</p></div>
      <button type="button" class="ot-btn ot-btn-sm" id="ot-rk-manage-emp">Kelola Master Karyawan</button>
    </div>
    <div class="ot-toolbar" style="margin-bottom:12px">
      <div class="ot-field compact"><label>Dari Tanggal</label><input type="date" class="ot-input" id="ot-rk-from" value="${esc(state.rkFrom)}" /></div>
      <div class="ot-field compact"><label>Sampai Tanggal</label><input type="date" class="ot-input" id="ot-rk-to" value="${esc(state.rkTo)}" /></div>
      <div class="ot-field compact"><label>Tim</label><select class="ot-select" id="ot-rk-team">
        <option value="ALL"${state.rkTeam === 'ALL' ? ' selected' : ''}>Semua Tim</option>
        ${OVERTIME_TEAMS.map((t) => `<option value="${t}"${state.rkTeam === t ? ' selected' : ''}>Tim ${t}</option>`).join('')}
      </select></div>
      <div class="ot-field grow"><label>Cari Karyawan</label><input type="search" class="ot-input" id="ot-rk-q" value="${esc(state.rkQ)}" placeholder="Nama atau Employee ID…" /></div>
    </div>

    ${
      !items.length
        ? renderEmptyState('Belum Ada Rekap Karyawan', 'Tidak ada data lembur pada rentang tanggal yang dipilih.')
        : `<div class="ot-table-wrap"><table class="ot-table">
            <thead>
              <tr>
                <th>Employee ID</th>
                <th>Nama Karyawan</th>
                <th>Tim</th>
                <th class="num-col">Total Hari Lembur</th>
                <th class="num-col">Total Jam Lembur</th>
                <th class="num-col">Total Biaya</th>
              </tr>
            </thead>
            <tbody>
              ${items
                .map(
                  (r) => `<tr>
                    <td class="mono">${esc(r.employeeId)}</td>
                    <td><strong>${esc(r.employeeName)}</strong></td>
                    <td>${teamTag(r.team)}</td>
                    <td class="num-col">${r.totalDays} hari</td>
                    <td class="num-col">${esc(formatHours(r.totalHours))} jam</td>
                    <td class="num-col"><strong>${esc(formatRupiah(r.totalAmount))}</strong></td>
                  </tr>`
                )
                .join('')}
            </tbody>
            <tfoot>
              <tr>
                <td colspan="4" style="text-align:right">Grand Total (${items.length} baris)</td>
                <td class="num-col">${esc(formatHours(rk?.grandTotalHours || 0))} jam</td>
                <td class="num-col">${esc(formatRupiah(rk?.grandTotalAmount || 0))}</td>
              </tr>
            </tfoot>
          </table></div>`
    }
  </div>`;
}

function bindRekapKaryawanPage(root: HTMLElement): void {
  const apply = () => void loadSubTab(root, false);
  document.getElementById('ot-rk-from')?.addEventListener('change', (e) => {
    state.rkFrom = (e.target as HTMLInputElement).value;
    apply();
  });
  document.getElementById('ot-rk-to')?.addEventListener('change', (e) => {
    state.rkTo = (e.target as HTMLInputElement).value;
    apply();
  });
  document.getElementById('ot-rk-team')?.addEventListener('change', (e) => {
    state.rkTeam = (e.target as HTMLSelectElement).value;
    apply();
  });
  document.getElementById('ot-rk-q')?.addEventListener('input', (e) => {
    state.rkQ = (e.target as HTMLInputElement).value.trim();
    if (searchDebounce) clearTimeout(searchDebounce);
    searchDebounce = setTimeout(apply, 300);
  });
  document.getElementById('ot-rk-manage-emp')?.addEventListener('click', () => {
    void openMasterEmployeesModal(root);
  });
}

// === PAGE 5: REKAP TIM ===
function renderRekapTimPage(): string {
  const rt = state.rtResult;
  const items = rt?.items || [];
  return `
    <div class="ot-panel">
      <div class="ot-toolbar">
        <div class="ot-field compact"><label>Dari Tanggal</label><input type="date" class="ot-input" id="ot-rt-from" value="${esc(state.rtFrom)}" /></div>
        <div class="ot-field compact"><label>Sampai Tanggal</label><input type="date" class="ot-input" id="ot-rt-to" value="${esc(state.rtTo)}" /></div>
        <button type="button" class="ot-btn ot-btn-primary" id="ot-rt-apply">Terapkan</button>
      </div>
    </div>

    <div class="ot-team-grid">
      ${items
        .map(
          (t) => `<div class="ot-team-card">
            <div style="display:flex;justify-content:space-between;align-items:center">
              ${teamTag(t.team)}
              <span class="muted" style="font-size:12px">${t.costSharePct}% porsi biaya</span>
            </div>
            <div class="ot-team-card-val">${esc(formatRupiah(t.totalAmount))}</div>
            <div class="ot-bar-track"><div class="ot-bar-fill team-${t.team}" style="width:${Math.max(t.costSharePct, 0)}%"></div></div>
            <div class="ot-team-kv"><span>Total Jam</span><strong class="num">${esc(formatHours(t.totalHours))} jam</strong></div>
            <div class="ot-team-kv"><span>Karyawan Lembur</span><strong class="num">${t.employeesCount} orang</strong></div>
            <div class="ot-team-kv"><span>Transaksi</span><strong class="num">${t.transactionsCount} trx</strong></div>
            <div class="ot-team-kv"><span>Rata-rata / Karyawan</span><strong class="num">${esc(formatHours(t.avgHoursPerEmployee))} jam</strong></div>
          </div>`
        )
        .join('')}
    </div>

    <div class="ot-panel">
      <div class="ot-panel-head"><h3 class="ot-panel-title">Tabel Perbandingan Tim A, B, dan C</h3></div>
      <div class="ot-table-wrap"><table class="ot-table">
        <thead>
          <tr>
            <th>Tim</th>
            <th class="num-col">Karyawan</th>
            <th class="num-col">Hari Aktif</th>
            <th class="num-col">Transaksi</th>
            <th class="num-col">Total Jam</th>
            <th class="num-col">Rata-rata / Org</th>
            <th class="num-col">Total Biaya</th>
            <th class="num-col">Porsi</th>
          </tr>
        </thead>
        <tbody>
          ${items
            .map(
              (t) => `<tr>
                <td>${teamTag(t.team)}</td>
                <td class="num-col">${t.employeesCount}</td>
                <td class="num-col">${t.activeDaysCount}</td>
                <td class="num-col">${t.transactionsCount}</td>
                <td class="num-col">${esc(formatHours(t.totalHours))} j</td>
                <td class="num-col">${esc(formatHours(t.avgHoursPerEmployee))} j</td>
                <td class="num-col"><strong>${esc(formatRupiah(t.totalAmount))}</strong></td>
                <td class="num-col">${t.costSharePct}%</td>
              </tr>`
            )
            .join('')}
        </tbody>
        <tfoot>
          <tr>
            <td colspan="4" style="text-align:right">Total Seluruh Tim</td>
            <td class="num-col">${esc(formatHours(rt?.grandTotalHours || 0))} j</td>
            <td></td>
            <td class="num-col">${esc(formatRupiah(rt?.grandTotalAmount || 0))}</td>
            <td class="num-col">100%</td>
          </tr>
        </tfoot>
      </table></div>
    </div>
  `;
}

function bindRekapTimPage(root: HTMLElement): void {
  document.getElementById('ot-rt-apply')?.addEventListener('click', () => {
    state.rtFrom = (document.getElementById('ot-rt-from') as HTMLInputElement).value;
    state.rtTo = (document.getElementById('ot-rt-to') as HTMLInputElement).value;
    void loadSubTab(root, false);
  });
}

// === PAGE 6: LAPORAN BULANAN ===
function renderLaporanPage(): string {
  const rd = state.repResult;
  const pivot = rd?.pivot;
  const days = pivot ? Array.from({ length: pivot.daysInMonth }, (_, i) => i + 1) : [];
  const siteOpts = (rd?.sites || [])
    .map((s) => `<option value="${esc(s)}"${state.repSite === s ? ' selected' : ''}>${esc(s)}</option>`)
    .join('');

  return `<div class="ot-panel">
    <div class="ot-toolbar ot-no-print" style="margin-bottom:14px">
      <div class="ot-field compact"><label>Bulan & Tahun</label><input type="month" class="ot-input" id="ot-rp-month" value="${esc(state.repMonth)}" /></div>
      <div class="ot-field compact"><label>Tim</label><select class="ot-select" id="ot-rp-team">
        <option value="ALL"${state.repTeam === 'ALL' ? ' selected' : ''}>Semua Tim</option>
        ${OVERTIME_TEAMS.map((t) => `<option value="${t}"${state.repTeam === t ? ' selected' : ''}>Tim ${t}</option>`).join('')}
      </select></div>
      <div class="ot-field compact"><label>Site</label><select class="ot-select" id="ot-rp-site"><option value="ALL">Semua Site</option>${siteOpts}</select></div>
      <div class="ot-btn-group">
        <button type="button" class="ot-btn ot-btn-primary" id="ot-rp-apply">Tampilkan</button>
        <button type="button" class="ot-btn" id="ot-rp-xlsx">Export Excel</button>
        <button type="button" class="ot-btn" id="ot-rp-csv">Export CSV</button>
        <button type="button" class="ot-btn" id="ot-rp-print">Print</button>
      </div>
    </div>

    ${
      !pivot
        ? renderEmptyState('Belum Ada Laporan', 'Pilih bulan dan tahun untuk melihat laporan.')
        : `
      <div style="margin-bottom:12px">
        <h3 style="margin:0 0 2px;font-size:16px">Laporan Bulanan Lemburan Inventory — ${esc(formatMonthYearId(pivot.month))}</h3>
        <div class="muted" style="font-size:12.5px">Total biaya seluruh tim: <strong>${esc(formatRupiah(pivot.grandTotalAmount))}</strong> · Total jam seluruh karyawan: <strong>${esc(formatHours(pivot.grandTotalHours))} jam</strong> (${pivot.grandTotalEmployees} karyawan, ${pivot.grandTotalEntries} transaksi)</div>
      </div>

      ${
        !pivot.rows.length
          ? renderEmptyState('Tidak Ada Data Bulan Ini', `Belum ada transaksi lembur untuk periode ${formatMonthYearId(pivot.month)}.`)
          : `<div class="ot-pivot-wrap"><table class="ot-pivot-table">
              <thead>
                <tr>
                  <th>No</th>
                  <th>Employee ID</th>
                  <th class="sticky-name">Nama Karyawan</th>
                  <th>Tim</th>
                  <th>Jabatan</th>
                  <th>Site</th>
                  ${days.map((d) => `<th>${d}</th>`).join('')}
                  <th>Total Jam</th>
                  <th>Total Nominal</th>
                </tr>
              </thead>
              <tbody>
                ${pivot.rows
                  .map(
                    (r, i) => `<tr>
                      <td style="text-align:center">${i + 1}</td>
                      <td class="mono">${esc(r.employeeId)}</td>
                      <td class="sticky-name"><strong>${esc(r.employeeName)}</strong></td>
                      <td style="text-align:center">${esc(r.team)}</td>
                      <td>${esc(r.position || '-')}</td>
                      <td>${esc(r.site || '-')}</td>
                      ${days
                        .map((d) => {
                          const h = r.dailyHours[d] || 0;
                          return `<td class="day-cell${h > 0 ? ' has-hours' : ''}">${h > 0 ? esc(formatHours(h)) : ''}</td>`;
                        })
                        .join('')}
                      <td class="num" style="text-align:right"><strong>${esc(formatHours(r.totalHours))}</strong></td>
                      <td class="num" style="text-align:right"><strong>${esc(formatRupiah(r.totalAmount))}</strong></td>
                    </tr>`
                  )
                  .join('')}
                <tr class="ot-pivot-total">
                  <td colspan="${6 + days.length}" style="text-align:right">GRAND TOTAL (${pivot.grandTotalEmployees} karyawan)</td>
                  <td class="num" style="text-align:right">${esc(formatHours(pivot.grandTotalHours))}</td>
                  <td class="num" style="text-align:right">${esc(formatRupiah(pivot.grandTotalAmount))}</td>
                </tr>
              </tbody>
            </table></div>`
      }`
    }
  </div>`;
}

function bindLaporanPage(root: HTMLElement): void {
  document.getElementById('ot-rp-apply')?.addEventListener('click', () => {
    state.repMonth = (document.getElementById('ot-rp-month') as HTMLInputElement).value;
    state.repTeam = (document.getElementById('ot-rp-team') as HTMLSelectElement).value;
    state.repSite = (document.getElementById('ot-rp-site') as HTMLSelectElement).value;
    void loadSubTab(root, false);
  });

  document.getElementById('ot-rp-xlsx')?.addEventListener('click', () => {
    if (!state.repResult || typeof window.XLSX === 'undefined') {
      showToast('Pustaka Excel (SheetJS) belum termuat.', 'err');
      return;
    }
    const { pivot, entries } = state.repResult;
    const days = Array.from({ length: pivot.daysInMonth }, (_, i) => i + 1);
    const wb = window.XLSX.utils.book_new();
    const header = ['No', 'Employee ID', 'Nama', 'Tim', 'Jabatan', 'Site', ...days.map(String), 'Total Jam', 'Total Nominal (Rp)'];
    const rows = pivot.rows.map((r, i) => [
      i + 1, r.employeeId, r.employeeName, `Tim ${r.team}`, r.position, r.site,
      ...days.map((d) => r.dailyHours[d] || ''), r.totalHours, r.totalAmount,
    ]);
    rows.push(['', '', 'GRAND TOTAL', '', '', '', ...days.map(() => ''), pivot.grandTotalHours, pivot.grandTotalAmount]);
    window.XLSX.utils.book_append_sheet(wb, window.XLSX.utils.aoa_to_sheet([header, ...rows]), 'Rekap Bulanan');

    const dHeader = ['Tanggal', 'Employee ID', 'Nama', 'Tim', 'Jabatan', 'Site', 'Jam', 'Tarif/Jam', 'Total', 'Aktivitas', 'Catatan'];
    const dRows = entries.map((e) => [
      e.overtimeDate, e.employeeId, e.employeeName, `Tim ${e.team}`, e.position, e.site,
      e.hours, e.ratePerHour, e.totalAmount, e.activity, e.notes,
    ]);
    window.XLSX.utils.book_append_sheet(wb, window.XLSX.utils.aoa_to_sheet([dHeader, ...dRows]), 'Detail Transaksi');
    window.XLSX.writeFile(wb, `Laporan-Lemburan-${pivot.month}.xlsx`);
    showToast(`Excel Laporan Lemburan ${pivot.month} diunduh.`, 'ok');
  });

  document.getElementById('ot-rp-csv')?.addEventListener('click', () => {
    if (!state.repResult) return;
    const { pivot } = state.repResult;
    const days = Array.from({ length: pivot.daysInMonth }, (_, i) => i + 1);
    const header = ['No', 'Employee ID', 'Nama', 'Tim', 'Jabatan', 'Site', ...days.map(String), 'Total Jam', 'Total Nominal'];
    const lines = [header.map(csvSafeCell).join(',')];
    pivot.rows.forEach((r, i) => {
      lines.push([
        i + 1, r.employeeId, r.employeeName, `Tim ${r.team}`, r.position, r.site,
        ...days.map((d) => r.dailyHours[d] || ''), r.totalHours, r.totalAmount,
      ].map(csvSafeCell).join(','));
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

// === PAGE 7: PENGATURAN TARIF & AUDIT ===
function renderTarifPage(): string {
  const s = state.settings;
  const rate = s?.hourlyRate ?? DEFAULT_OVERTIME_RATE;
  const halfRate = s?.halfHourRate ?? DEFAULT_OVERTIME_HALF_HOUR_RATE;
  const ar = state.auditResult;
  const examples = [0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4];

  return `
    <div class="ot-settings-grid">
      <div class="ot-panel">
        <div class="ot-panel-head">
          <div><h3 class="ot-panel-title">Skema Tarif Lembur Bertingkat</h3><p class="ot-panel-sub">Menggunakan interval 30 menit (sisa kurang dari 30 menit seperti 15 menit <strong>tidak dihitung</strong>). Contoh: 1j 15m = 1 jam, 1j 45m = 1,5 jam, 2j 15m = 2 jam, 2j 30m = 2,5 jam.</p></div>
        </div>
        <form id="ot-tarif-form" style="display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap">
          <div class="ot-field grow">
            <label for="ot-tarif-inp">Tarif / 1 Jam Penuh (Rp)</label>
            <input type="number" class="ot-input num" id="ot-tarif-inp" min="1" step="500" value="${rate}" required />
          </div>
          <div class="ot-field grow">
            <label for="ot-tarif-half-inp">Tarif Tambahan 30 Menit (Rp)</label>
            <input type="number" class="ot-input num" id="ot-tarif-half-inp" min="0" step="500" value="${halfRate}" required />
          </div>
          <button type="submit" class="ot-btn ot-btn-primary">Simpan Tarif</button>
          <button type="button" class="ot-btn" id="ot-recalc-all-btn" title="Backup dan hitung ulang seluruh transaksi lembur tersimpan dengan tarif aktif">Recalculate Data Lama</button>
        </form>
        <div class="ot-rate-preview">
          ${examples
            .map(
              (h) => `<div class="ot-rate-pill"><span class="muted">${h === 0.5 ? '30 menit' : `${formatHours(h)} jam`}</span><strong class="num">${esc(formatRupiah(calculateOvertimeTotal(h, rate, halfRate)))}</strong></div>`
            )
            .join('')}
        </div>
        <div style="margin-top:10px;font-size:12px;color:var(--text-subtle)">
          Seluruh data lembur lama telah disesuaikan otomatis dengan backup permanen di tabel <code>overtime_entries_backup_tiered_v1</code> tanpa menghapus riwayat transaksi.
        </div>
      </div>

      <div class="ot-panel">
        <div class="ot-panel-head">
          <div><h3 class="ot-panel-title">Keamanan & Master Karyawan</h3><p class="ot-panel-sub">Proteksi 3 lapis aktif khusus Super Admin</p></div>
        </div>
        <div style="display:flex;flex-direction:column;gap:8px;font-size:13px;color:var(--text-muted)">
          <div>• <strong>Frontend:</strong> Menu & rute URL diblokir untuk Admin, Stockkeeper, dan role lain.</div>
          <div>• <strong>Backend / API:</strong> Semua endpoint <code>/api/overtime/*</code> mengembalikan HTTP 403 bagi non-Super Admin.</div>
          <div>• <strong>Database:</strong> Trigger PostgreSQL memblokir penulisan tanpa otorisasi Super Admin.</div>
          <div>• <strong>Sinkronisasi:</strong> Channel SSE terpisah (<code>scarlett_overtime_revision</code>), tidak mengganggu data gudang.</div>
        </div>
        <div style="margin-top:14px">
          <button type="button" class="ot-btn" id="ot-tarif-manage-emp">Kelola Master Karyawan (Tim A/B/C)</button>
        </div>
      </div>
    </div>

    <div class="ot-panel">
      <div class="ot-panel-head">
        <div><h3 class="ot-panel-title">Riwayat Audit Lemburan</h3><p class="ot-panel-sub">Catatan perubahan tarif, input, edit, hapus, dan perpindahan tim</p></div>
        <select class="ot-select" id="ot-au-action" style="width:180px">
          <option value="ALL"${state.auditAction === 'ALL' ? ' selected' : ''}>Semua Aksi</option>
          ${['CREATE', 'UPDATE', 'SOFT_DELETE', 'RATE_CHANGE', 'RATE_RECALCULATE_MIGRATION', 'RATE_RECALCULATE_MANUAL', 'EMPLOYEE_CREATE', 'EMPLOYEE_TRANSFER_TEAM', 'EMPLOYEE_BULK_IMPORT']
            .map((a) => `<option value="${a}"${state.auditAction === a ? ' selected' : ''}>${a}</option>`)
            .join('')}
        </select>
      </div>
      ${
        !ar?.items.length
          ? renderEmptyState('Belum Ada Log Audit', 'Aktivitas lemburan akan otomatis tercatat di sini.')
          : `<div class="ot-table-wrap"><table class="ot-table">
              <thead><tr><th>Waktu (WIB)</th><th>Aktor</th><th>Aksi</th><th>Ringkasan</th><th>Detail</th></tr></thead>
              <tbody>${ar.items
                .map(
                  (a) => `<tr>
                    <td class="mono" style="white-space:nowrap;font-size:12px">${esc(a.timestampWib)}</td>
                    <td style="font-size:12.5px">${esc(a.actorName)}</td>
                    <td><span class="ot-status-badge ot-status-neutral">${esc(a.action)}</span></td>
                    <td>${esc(a.summary)}</td>
                    <td><button type="button" class="ot-btn ot-btn-sm" data-au-diff="${esc(a.id)}">Diff</button></td>
                  </tr>`
                )
                .join('')}</tbody>
            </table></div>
            <div class="ot-pagination">
              <span>Halaman ${ar.page || 1} dari ${ar.totalPages || 1} (${ar.totalItems} log)</span>
              <div class="ot-btn-group">
                <button type="button" class="ot-btn ot-btn-sm" id="ot-au-prev"${state.auditPage <= 1 ? ' disabled' : ''}>← Sebelumnya</button>
                <button type="button" class="ot-btn ot-btn-sm" id="ot-au-next"${state.auditPage >= ar.totalPages ? ' disabled' : ''}>Berikutnya →</button>
              </div>
            </div>`
      }
    </div>
  `;
}

function bindTarifPage(root: HTMLElement): void {
  document.getElementById('ot-tarif-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const rate = Number((document.getElementById('ot-tarif-inp') as HTMLInputElement).value);
    const halfRate = Number((document.getElementById('ot-tarif-half-inp') as HTMLInputElement).value);
    if (!Number.isFinite(rate) || rate <= 0 || !Number.isFinite(halfRate) || halfRate < 0) return;
    try {
      await updateOvertimeSettings(rate, halfRate);
      showToast(`Tarif lembur diperbarui: ${formatRupiah(rate)}/jam & ${formatRupiah(halfRate)}/30 mnt.`, 'ok');
      await loadSubTab(root, false);
    } catch (err: any) {
      showToast(err?.message || 'Gagal menyimpan tarif.', 'err');
    }
  });
  document.getElementById('ot-recalc-all-btn')?.addEventListener('click', () => {
    void confirmActionModal({
      title: 'Hitung Ulang Seluruh Transaksi Lembur',
      message: 'Backup & hitung ulang SELURUH transaksi lembur yang tersimpan dengan tarif aktif (interval 30 menit, sisa < 30 menit tidak dihitung)?',
      impact: 'Seluruh nominal transaksi lembur, rekap karyawan, dan laporan bulanan akan diperbarui sesuai tarif aktif. Backup histori disimpan otomatis sebelum recalculation.',
      impactTone: 'warn',
      confirmLabel: 'Konfirmasi Hitung Ulang',
      onConfirm: async () => {
        const r = await recalculateAllOvertimeEntries('Recalculation manual oleh Super Admin.');
        showToast(`Selesai: ${r.updatedCount}/${r.totalChecked} transaksi diperbarui (Total ${formatRupiah(r.oldGrandTotal)} → ${formatRupiah(r.newGrandTotal)}).`, 'ok');
        await loadSubTab(root, false);
      },
    });
  });
  document.getElementById('ot-tarif-manage-emp')?.addEventListener('click', () => {
    void openMasterEmployeesModal(root);
  });
  document.getElementById('ot-au-action')?.addEventListener('change', (e) => {
    state.auditAction = (e.target as HTMLSelectElement).value;
    state.auditPage = 1;
    void loadSubTab(root, false);
  });
  document.getElementById('ot-au-prev')?.addEventListener('click', () => {
    if (state.auditPage > 1) {
      state.auditPage -= 1;
      void loadSubTab(root, false);
    }
  });
  document.getElementById('ot-au-next')?.addEventListener('click', () => {
    if (state.auditResult && state.auditPage < state.auditResult.totalPages) {
      state.auditPage += 1;
      void loadSubTab(root, false);
    }
  });
  root.querySelectorAll('[data-au-diff]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-au-diff') || '';
      const a = state.auditResult?.items.find((x) => x.id === id);
      if (!a) return;
      openModal(
        `<div class="ot-modal-head"><h3>Detail Audit Log</h3><button type="button" class="ot-btn ot-btn-sm" data-ot-close>Tutup</button></div>
         <div class="ot-modal-body">
           <div><strong>${esc(a.summary)}</strong><div class="muted" style="font-size:12px">${esc(a.timestampWib)} · ${esc(a.actorName)}</div></div>
           <div><strong>Sebelum</strong><pre class="ot-diff-pre mono">${esc(JSON.stringify(a.before ?? null, null, 2))}</pre></div>
           <div><strong>Sesudah</strong><pre class="ot-diff-pre mono">${esc(JSON.stringify(a.after ?? null, null, 2))}</pre></div>
         </div>`,
        true
      );
    });
  });
}

// === COMPACT MODALS ===
function openDetailModal(e: OvertimeEntryDTO): void {
  openModal(
    `<div class="ot-modal-head"><h3>Detail Transaksi Lembur</h3><button type="button" class="ot-btn ot-btn-sm" data-ot-close>✕</button></div>
     <div class="ot-modal-body">
       <div class="ot-detail-grid">
         <div><div class="ot-detail-label">Tanggal</div><div>${esc(formatShortDateId(e.overtimeDate))}</div></div>
         <div><div class="ot-detail-label">Employee ID</div><div class="mono">${esc(e.employeeId)}</div></div>
         <div><div class="ot-detail-label">Nama Karyawan</div><div><strong>${esc(e.employeeName)}</strong></div></div>
         <div><div class="ot-detail-label">Tim</div><div>${teamTag(e.team)}</div></div>
         <div><div class="ot-detail-label">Jabatan</div><div>${esc(e.position || '-')}</div></div>
         <div><div class="ot-detail-label">Site</div><div>${esc(e.site || '-')}</div></div>
         <div><div class="ot-detail-label">Jumlah Jam</div><div class="num"><strong>${esc(formatHours(e.hours))} jam</strong></div></div>
         <div><div class="ot-detail-label">Tarif Tersimpan</div><div class="num">${esc(formatRupiah(e.ratePerHour))}/jam · ${esc(formatRupiah(e.halfHourRate ?? DEFAULT_OVERTIME_HALF_HOUR_RATE))}/30 mnt</div></div>
         <div style="grid-column:1 / -1"><div class="ot-detail-label">Total Nominal</div><div class="num" style="font-size:18px;font-weight:700">${esc(formatRupiah(e.totalAmount))}</div></div>
         <div style="grid-column:1 / -1"><div class="ot-detail-label">Deskripsi Pekerjaan</div><div>${esc(e.activity)}</div></div>
         ${e.notes ? `<div style="grid-column:1 / -1"><div class="ot-detail-label">Catatan</div><div>${esc(e.notes)}</div></div>` : ''}
         <div><div class="ot-detail-label">Dibuat Oleh</div><div style="font-size:12px">${esc(e.createdBy)}</div></div>
         <div><div class="ot-detail-label">Diperbarui Oleh</div><div style="font-size:12px">${esc(e.updatedBy)}</div></div>
       </div>
     </div>
     <div class="ot-modal-foot"><button type="button" class="ot-btn" data-ot-close>Tutup</button></div>`
  );
}

function openEditModal(root: HTMLElement, entry: OvertimeEntryDTO, triggerEl?: HTMLElement | null): void {
  const rate = state.access?.hourlyRate ?? DEFAULT_OVERTIME_RATE;
  const halfRate = state.access?.halfHourRate ?? DEFAULT_OVERTIME_HALF_HOUR_RATE;
  const initBd = describeOvertimeRateBreakdown(entry.hours, rate, halfRate);
  const mounted = mountInlineContainer({
    anchor: triggerEl || root.querySelector('.ot-panel') || root,
    fallbackContainer: root,
    groupScope: root,
    panelKey: 'ot-edit-' + entry.id,
    mode: triggerEl?.closest('tr') ? 'table-row' : 'block',
    toggleIfOpen: true,
  });
  if (!mounted) return;
  const modal = mounted.panel;
  const closeInline = mounted.close;
  modal.innerHTML =
    `<div class="app-inline-head"><div><h4 class="app-inline-title">Edit Lembur — ${esc(entry.employeeName)}</h4><p class="app-inline-sub">ID: <span class="mono">${esc(entry.employeeId)}</span> · Tim ${esc(entry.team)} · Tarif standar: <strong>${esc(formatRupiah(rate))}/jam · ${esc(formatRupiah(halfRate))}/30 mnt</strong></p></div><button type="button" class="ot-btn ot-btn-sm" data-ot-close>Tutup</button></div>
     <form id="ot-edit-form">
       <div class="ot-form-grid-2">
         <div class="ot-field"><label>Tanggal</label><input type="date" class="ot-input" id="ot-ed-date" value="${esc(entry.overtimeDate)}" required /></div>
         <div class="ot-field"><label>Jam Lembur</label><input type="text" inputmode="decimal" class="ot-input num" id="ot-ed-hrs" value="${esc(String(entry.hours))}" required /></div>
       </div>
       <div class="ot-form-grid-2" style="margin-top:8px">
         <div class="ot-field"><label>Deskripsi Pekerjaan</label><input type="text" class="ot-input" id="ot-ed-act" value="${esc(entry.activity)}" required /></div>
         <div class="ot-field"><label>Catatan</label><input type="text" class="ot-input" id="ot-ed-notes" value="${esc(entry.notes)}" /></div>
       </div>
       <div class="ot-total-banner" style="padding:10px 12px;margin-top:10px">
         <div>
           <div style="font-size:12.5px;color:var(--text-subtle)">Nominal setelah perubahan</div>
           <div style="font-size:11px;color:var(--text-subtle)" id="ot-ed-bd">${esc(initBd.label)}</div>
         </div>
         <strong class="num" id="ot-ed-prev">${esc(formatRupiah(initBd.totalAmount))}</strong>
       </div>
       <div class="app-inline-actions">
         <button type="button" class="ot-btn" data-ot-close>Batal</button>
         <button type="submit" class="ot-btn ot-btn-primary" id="ot-ed-submit">Simpan Perubahan</button>
       </div>
     </form>`;
  modal.querySelectorAll('[data-ot-close]').forEach((b) => b.addEventListener('click', () => closeInline()));
  const hrsInp = modal.querySelector('#ot-ed-hrs') as HTMLInputElement;
  const prev = modal.querySelector('#ot-ed-prev') as HTMLElement;
  const bdEl = modal.querySelector('#ot-ed-bd') as HTMLElement;
  const submitBtn = modal.querySelector('#ot-ed-submit') as HTMLButtonElement;
  setTimeout(() => { hrsInp.focus(); hrsInp.select(); }, 20);
  hrsInp.addEventListener('input', () => {
    const h = roundHours(hrsInp.value);
    const bd = describeOvertimeRateBreakdown(h, rate, halfRate);
    prev.textContent = formatRupiah(!Number.isFinite(h) || h <= 0 ? 0 : bd.totalAmount);
    bdEl.textContent = bd.label;
  });
  let busy = false;
  modal.querySelector('#ot-edit-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (busy) return;
    const h = roundHours(hrsInp.value);
    if (!Number.isFinite(h) || h <= 0 || h > 24) {
      showToast('Jumlah jam lembur harus 0,1 - 24 jam.', 'warn');
      hrsInp.focus();
      return;
    }
    busy = true;
    submitBtn.disabled = true;
    submitBtn.textContent = 'Menyimpan…';
    try {
      await updateOvertimeEntry(entry.id, {
        overtimeDate: (modal.querySelector('#ot-ed-date') as HTMLInputElement).value,
        hours: h,
        activity: (modal.querySelector('#ot-ed-act') as HTMLInputElement).value.trim(),
        notes: (modal.querySelector('#ot-ed-notes') as HTMLInputElement).value.trim(),
      });
      closeInline();
      showToast('Transaksi lembur diperbarui.', 'ok');
      await loadSubTab(root, false);
    } catch (err: any) {
      busy = false;
      submitBtn.disabled = false;
      submitBtn.textContent = 'Simpan Perubahan';
      showToast(err?.message || 'Gagal memperbarui data.', 'err');
    }
  });
}

async function openMasterEmployeesModal(root: HTMLElement): Promise<void> {
  let list: EmployeeDTO[] = [];
  try {
    list = (await fetchOvertimeEmployees({ status: 'all' })).items;
  } catch (err: any) {
    showToast(err?.message || 'Gagal memuat Master Karyawan.', 'err');
    return;
  }
  const renderList = () => {
    const mounted = mountInlineContainer({
      anchor: root.querySelector('.ot-content') || root,
      fallbackContainer: root,
      groupScope: root,
      panelKey: 'ot-master-employees',
      mode: 'block',
      toggleIfOpen: false,
    });
    if (!mounted) return;
    const modal = mounted.panel;
    const closeInline = mounted.close;
    modal.innerHTML =
      `<div class="app-inline-head"><div><h3 class="app-inline-title">Master Karyawan (Tim A / B / C)</h3><p class="app-inline-sub">Pindah tim tidak menghapus histori lembur sebelumnya.</p></div><button type="button" class="ot-btn ot-btn-sm" data-ot-close>Tutup</button></div>
       <div class="ot-btn-group" style="justify-content:flex-end;margin-bottom:10px">
         <button type="button" class="ot-btn ot-btn-sm" id="ot-me-import">Import TSV/CSV</button>
         <button type="button" class="ot-btn ot-btn-sm ot-btn-primary" id="ot-me-add">+ Tambah Karyawan</button>
       </div>
       <div id="ot-me-subform"></div>
       <div class="ot-table-wrap" style="max-height:360px">
         <table class="ot-table">
           <thead><tr><th>ID</th><th>Nama</th><th>Tim</th><th>Jabatan</th><th>Site</th><th>Status</th><th>Aksi</th></tr></thead>
           <tbody>
             ${
               list.length
                 ? list
                     .map(
                       (e) => `<tr>
                         <td class="mono">${esc(e.employeeId)}</td>
                         <td><strong>${esc(e.fullName)}</strong></td>
                         <td>${teamTag(e.team)}</td>
                         <td>${esc(e.position || '-')}</td>
                         <td>${esc(e.site || '-')}</td>
                         <td><span class="ot-status-badge ${e.status === 'active' ? 'ot-status-ok' : 'ot-status-neutral'}">${e.status === 'active' ? 'Aktif' : 'Nonaktif'}</span></td>
                         <td style="white-space:nowrap">
                           <div class="ot-btn-group">
                             <button type="button" class="ot-btn ot-btn-sm" data-me-edit="${esc(e.id)}">Edit</button>
                             ${
                               e.status === 'active'
                                 ? `<button type="button" class="ot-btn ot-btn-sm ot-btn-danger" data-me-deact="${esc(e.id)}">Nonaktif</button>`
                                 : `<button type="button" class="ot-btn ot-btn-sm" data-me-act="${esc(e.id)}">Aktifkan</button>`
                             }
                           </div>
                         </td>
                       </tr>`
                     )
                     .join('')
                 : `<tr><td colspan="7" style="text-align:center;padding:18px" class="muted">Belum ada karyawan.</td></tr>`
             }
           </tbody>
         </table>
       </div>`;

    modal.querySelectorAll('[data-ot-close]').forEach((b) => b.addEventListener('click', () => closeInline()));
    modal.querySelector('#ot-me-add')?.addEventListener('click', () => openEmployeeFormModal(root, null));
    modal.querySelector('#ot-me-import')?.addEventListener('click', () => openImportEmployeesModal(root));
    modal.querySelectorAll('[data-me-edit]').forEach((b) => {
      b.addEventListener('click', () => {
        const emp = list.find((x) => x.id === b.getAttribute('data-me-edit')) || null;
        if (emp) openEmployeeFormModal(root, emp);
      });
    });
    modal.querySelectorAll('[data-me-deact]').forEach((b) => {
      b.addEventListener('click', async () => {
        const id = b.getAttribute('data-me-deact') || '';
        try {
          await deactivateOvertimeEmployee(id);
          list = (await fetchOvertimeEmployees({ status: 'all' })).items;
          showToast('Karyawan dinonaktifkan.', 'ok');
          renderList();
        } catch (err: any) {
          showToast(err?.message || 'Gagal menonaktifkan.', 'err');
        }
      });
    });
    modal.querySelectorAll('[data-me-act]').forEach((b) => {
      b.addEventListener('click', async () => {
        const id = b.getAttribute('data-me-act') || '';
        try {
          await updateOvertimeEmployee(id, { status: 'active' });
          list = (await fetchOvertimeEmployees({ status: 'all' })).items;
          showToast('Karyawan diaktifkan.', 'ok');
          renderList();
        } catch (err: any) {
          showToast(err?.message || 'Gagal mengaktifkan.', 'err');
        }
      });
    });
  };
  renderList();
}

function openEmployeeFormModal(root: HTMLElement, emp: EmployeeDTO | null): void {
  const host = root.querySelector<HTMLElement>('#ot-me-subform') || root.querySelector<HTMLElement>('.ot-content') || root;
  const mounted = mountInlineContainer({
    anchor: host,
    fallbackContainer: root,
    groupScope: host,
    panelKey: 'ot-emp-form-' + (emp?.id || 'new'),
    mode: 'block',
    toggleIfOpen: false,
  });
  if (!mounted) return;
  const modal = mounted.panel;
  const closeInline = mounted.close;
  modal.innerHTML =
    `<div class="app-inline-head"><h4 class="app-inline-title">${emp ? 'Edit / Pindah Tim Karyawan' : 'Tambah Karyawan Baru'}</h4><button type="button" class="ot-btn ot-btn-sm" data-ot-close>Tutup</button></div>
     <form id="ot-emp-form">
       <div class="ot-form-grid-2">
         <div class="ot-field"><label>Employee ID ${emp ? '' : '<span class="muted">(opsional)</span>'}</label><input type="text" class="ot-input mono" id="ot-ef-id" value="${esc(emp?.employeeId || '')}" ${emp ? 'required' : ''} placeholder="${emp ? '80000637' : 'Kosongkan untuk otomatis TEMP-001'}" /></div>
         <div class="ot-field"><label>Tim</label><select class="ot-select" id="ot-ef-team">
           ${OVERTIME_TEAMS.map((t) => `<option value="${t}"${(emp?.team || 'A') === t ? ' selected' : ''}>Tim ${t}</option>`).join('')}
         </select></div>
       </div>
       <div class="ot-field" style="margin-top:8px"><label>Nama Lengkap</label><input type="text" class="ot-input" id="ot-ef-name" value="${esc(emp?.fullName || '')}" required /></div>
       <div class="ot-form-grid-2" style="margin-top:8px">
         <div class="ot-field"><label>Jabatan</label><input type="text" class="ot-input" id="ot-ef-pos" value="${esc(emp?.position || '')}" placeholder="Picker / Packer" /></div>
         <div class="ot-field"><label>Site</label><input type="text" class="ot-input" id="ot-ef-site" value="${esc(emp?.site || '')}" placeholder="GP1 / GB1" /></div>
       </div>
       <div class="app-inline-actions">
         <button type="button" class="ot-btn" data-ot-close>Batal</button>
         <button type="submit" class="ot-btn ot-btn-primary" id="ot-ef-submit">Simpan</button>
       </div>
     </form>`;
  modal.querySelectorAll('[data-ot-close]').forEach((b) => b.addEventListener('click', () => closeInline()));
  setTimeout(() => (modal.querySelector('#ot-ef-name') as HTMLInputElement | null)?.focus(), 20);
  let busy = false;
  modal.querySelector('#ot-emp-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (busy) return;
    const rawId = (modal.querySelector('#ot-ef-id') as HTMLInputElement).value.trim();
    const isPlaceholder = !rawId || /^[-–—_./\s]+$/.test(rawId);
    if (emp && isPlaceholder) {
      showToast("Employee ID tidak boleh kosong atau hanya tanda '-'.", 'warn');
      return;
    }
    const payload = {
      employeeId: isPlaceholder ? '' : rawId,
      autoGenerateId: !emp && isPlaceholder,
      fullName: (modal.querySelector('#ot-ef-name') as HTMLInputElement).value.trim(),
      position: (modal.querySelector('#ot-ef-pos') as HTMLInputElement).value.trim(),
      site: (modal.querySelector('#ot-ef-site') as HTMLInputElement).value.trim(),
      team: (modal.querySelector('#ot-ef-team') as HTMLSelectElement).value as OvertimeTeam,
    };
    const btn = modal.querySelector('#ot-ef-submit') as HTMLButtonElement;
    busy = true;
    btn.disabled = true;
    btn.textContent = 'Menyimpan…';
    try {
      if (emp) {
        await updateOvertimeEmployee(emp.id, payload);
        showToast('Data karyawan diperbarui.', 'ok');
      } else {
        const res = await createOvertimeEmployee(payload);
        showToast(`Karyawan ditambahkan (ID: ${res.item.employeeId}).`, 'ok');
      }
      state.dataEmployeesList = [];
      await openMasterEmployeesModal(root);
      void loadSubTab(root, true);
    } catch (err: any) {
      busy = false;
      btn.disabled = false;
      btn.textContent = 'Simpan';
      showToast(err?.message || 'Gagal menyimpan karyawan.', 'err');
    }
  });
}

function openImportEmployeesModal(root: HTMLElement): void {
  const host = root.querySelector<HTMLElement>('#ot-me-subform') || root.querySelector<HTMLElement>('.ot-content') || root;
  const mounted = mountInlineContainer({
    anchor: host,
    fallbackContainer: root,
    groupScope: host,
    panelKey: 'ot-emp-import',
    mode: 'block',
    toggleIfOpen: false,
  });
  if (!mounted) return;
  const modal = mounted.panel;
  const closeInline = mounted.close;
  modal.innerHTML =
    `<div class="app-inline-head"><h4 class="app-inline-title">Import Karyawan (TSV / CSV)</h4><button type="button" class="ot-btn ot-btn-sm" data-ot-close>Tutup</button></div>
     <p class="muted" style="margin:0 0 8px;font-size:12.5px">Urutan kolom: <strong>Employee ID, Nama, Jabatan, Site, Tim (A/B/C)</strong></p>
     <textarea class="ot-textarea mono" id="ot-imp-area" rows="6" placeholder="EMP001&#9;Budi Santoso&#9;Picker&#9;GP1&#9;A&#10;EMP002&#9;Siti Rahma&#9;Packer&#9;GB1&#9;B"></textarea>
     <div class="app-inline-actions">
       <button type="button" class="ot-btn" data-ot-close>Batal</button>
       <button type="button" class="ot-btn ot-btn-primary" id="ot-imp-go">Import</button>
     </div>`;
  modal.querySelectorAll('[data-ot-close]').forEach((b) => b.addEventListener('click', () => closeInline()));
  setTimeout(() => (modal.querySelector('#ot-imp-area') as HTMLTextAreaElement | null)?.focus(), 20);
  let busy = false;
  modal.querySelector('#ot-imp-go')?.addEventListener('click', async () => {
    if (busy) return;
    const raw = (modal.querySelector('#ot-imp-area') as HTMLTextAreaElement).value.trim();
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
      .filter((r) => r.fullName && !/^employee\s*id$/i.test(r.employeeId) && !/^nama$/i.test(r.fullName));
    if (!rows.length) {
      showToast('Tidak ada baris valid.', 'warn');
      return;
    }
    const btn = modal.querySelector('#ot-imp-go') as HTMLButtonElement;
    busy = true;
    btn.disabled = true;
    btn.textContent = 'Mengimpor…';
    try {
      const res = await importOvertimeEmployees(rows);
      showToast(`Import selesai: ${res.inserted} baru, ${res.updated} diperbarui, ${res.skipped} dilewati.`, 'ok');
      state.dataEmployeesList = [];
      await openMasterEmployeesModal(root);
      void loadSubTab(root, true);
    } catch (err: any) {
      busy = false;
      btn.disabled = false;
      btn.textContent = 'Import';
      showToast(err?.message || 'Gagal import karyawan.', 'err');
    }
  });
}

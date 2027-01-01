import {
  OVERTIME_TEAMS,
  csvSafeCell,
  formatHours,
  formatRupiah,
  formatShortDateId,
  getCurrentWibIsoDate,
  type EmployeeDTO,
  type OvertimeTeam,
} from '../core/overtime.ts';
import {
  ATTENDANCE_STATUSES,
  ATTENDANCE_STATUS_META,
  DISCIPLINE_STAGES,
  DISCIPLINE_STAGE_META,
  formatCutoffRangeId,
  getCurrentCutoffPeriodMonth,
  getCutoffPeriodBounds,
  type AttendanceRecordDTO,
  type AttendanceStatus,
  type DisciplineRecommendationDTO,
  type DisciplineRecordDTO,
  type DisciplineStage,
} from '../core/workforce.ts';
import { registerUiCacheClearer } from '../../cloudBridge.ts';
import { fetchOvertimeAccess, fetchOvertimeEmployees, startOvertimeLiveWatcher } from '../services/overtimeApi.ts';
import { cleanupAttendanceMatrix, mountAttendanceMatrix } from './workforceMatrix.ts';
import {
  correctAttendance,
  createAttendance,
  deleteWorkforceHoliday,
  fetchAttendance,
  fetchDiscipline,
  fetchEmployeeHistory,
  fetchWorkforceDashboard,
  fetchWorkforceReport,
  fetchWorkforceSettings,
  issueDiscipline,
  saveWorkforceHoliday,
  saveWorkforcePolicies,
  saveWorkforceShift,
  toggleWorkforcePeriodLock,
  updateDiscipline,
  type WorkforceDashboardDTO,
} from '../services/workforceApi.ts';
import { appState, renderApp } from '../state/store.ts';
import { mountInlineContainer, openInlineFormPanel, showToast } from '../ui/feedback.ts';
import { getEffectiveRole } from '../ui/rbac.ts';
import { esc } from '../utils/format.ts';
import './overtimeView.css';

export type WorkforceSection = 'dashboard' | 'absensi' | 'sp' | 'laporan';
type ReportTab = 'attendance' | 'overtime' | 'discipline' | 'sp' | 'settings';

const initCutoff = getCutoffPeriodBounds(getCurrentCutoffPeriodMonth());
const wfState = {
  section: 'dashboard' as WorkforceSection,
  errorMsg: '',
  dashboard: null as WorkforceDashboardDTO | null,
  // Absensi
  attFrom: initCutoff.from,
  attTo: initCutoff.to,
  attTeam: 'ALL',
  attStatus: 'ALL',
  attQ: '',
  attPage: 1,
  attData: null as { page: number; totalItems: number; totalPages: number; items: AttendanceRecordDTO[] } | null,
  employees: [] as EmployeeDTO[],
  // SP
  spMonth: initCutoff.periodMonth,
  spData: null as Awaited<ReturnType<typeof fetchDiscipline>> | null,
  // Laporan & Settings
  repTab: 'attendance' as ReportTab,
  repMonth: initCutoff.periodMonth,
  repTeam: 'ALL',
  repResult: null as any,
  settingsData: null as Awaited<ReturnType<typeof fetchWorkforceSettings>> | null,
};

let abortCtrl: AbortController | null = null;
let searchTimer: ReturnType<typeof setTimeout> | null = null;
let stopWfWatcher: (() => void) | null = null;
let seq = 0;

// Revision-aware short section cache so switching between Workforce tabs when data is unchanged costs 0 API requests.
const WF_CACHE_TTL_MS = 60 * 1000;
let wfDataRev = 0;
const wfSectionLoadedAt = new Map<string, { rev: number; at: number }>();

function invalidateWfSectionCache(): void {
  wfSectionLoadedAt.clear();
}

registerUiCacheClearer(() => {
  wfSectionLoadedAt.clear();
  wfState.dashboard = null;
  wfState.spData = null;
  wfState.repResult = null;
  wfState.settingsData = null;
  wfState.employees = [];
});

function wfSectionCacheKey(): string {
  if (wfState.section === 'dashboard') return 'dashboard';
  if (wfState.section === 'sp') return `sp:${wfState.spMonth}`;
  if (wfState.section === 'laporan') return `laporan:${wfState.repTab}:${wfState.repMonth}:${wfState.repTeam}`;
  return wfState.section;
}

function hasFreshWfCache(key: string): boolean {
  const hit = wfSectionLoadedAt.get(key);
  if (!hit || hit.rev !== wfDataRev || Date.now() - hit.at > WF_CACHE_TTL_MS) return false;
  if (wfState.section === 'dashboard') return Boolean(wfState.dashboard);
  if (wfState.section === 'sp') return Boolean(wfState.spData);
  if (wfState.section === 'laporan') {
    return wfState.repTab === 'settings' ? Boolean(wfState.settingsData) : Boolean(wfState.repResult);
  }
  return false;
}

function clearRuntime(): void {
  cleanupAttendanceMatrix();
  if (abortCtrl) { abortCtrl.abort(); abortCtrl = null; }
  if (searchTimer) { clearTimeout(searchTimer); searchTimer = null; }
  if (stopWfWatcher) { stopWfWatcher(); stopWfWatcher = null; }
}

function teamTag(team: OvertimeTeam): string {
  return `<span class="ot-team-tag"><span class="ot-team-dot team-${team}"></span>Tim ${esc(team)}</span>`;
}

function attBadge(status: AttendanceStatus): string {
  const m = ATTENDANCE_STATUS_META[status] || ATTENDANCE_STATUS_META.HADIR;
  return `<span class="ot-status-badge ${m.badgeClass}">${esc(m.label)}</span>`;
}

function stageBadge(stage: DisciplineStage): string {
  const m = DISCIPLINE_STAGE_META[stage] || DISCIPLINE_STAGE_META.PERINGATAN_AWAL;
  return `<span class="ot-status-badge ${m.badgeClass}">${esc(m.label)}</span>`;
}

function openWfModal(html: string, wide = false): HTMLElement {
  let el = document.getElementById('ot-modal-backdrop');
  if (!el) {
    el = document.createElement('div');
    el.id = 'ot-modal-backdrop';
    el.className = 'ot-modal-backdrop';
    el.addEventListener('click', (e) => { if (e.target === el) closeWfModal(); });
    document.body.appendChild(el);
  }
  el.innerHTML = `<div class="ot-modal${wide ? ' wide' : ''}">${html}</div>`;
  el.classList.add('open');
  el.querySelectorAll('[data-ot-close]').forEach((b) => b.addEventListener('click', closeWfModal));
  return el;
}

function closeWfModal(): void {
  const el = document.getElementById('ot-modal-backdrop');
  if (el) { el.classList.remove('open'); el.innerHTML = ''; }
}

function loadingHtml(): string {
  return `<div class="ot-panel" style="display:flex;flex-direction:column;gap:12px">
    <div class="ot-skeleton" style="width:30%"></div>
    <div class="ot-skeleton" style="width:100%;height:38px"></div>
    <div class="ot-skeleton" style="width:100%;height:38px"></div>
  </div>`;
}

function errorHtml(msg: string): string {
  return `<div class="ot-state-box is-error"><h3>Gagal Memuat Data</h3><p>${esc(msg)}</p>
    <div style="margin-top:12px"><button type="button" class="ot-btn ot-btn-sm" id="wf-retry">Coba Lagi</button></div></div>`;
}

function emptyHtml(title: string, desc: string): string {
  return `<div class="ot-state-box"><h3>${esc(title)}</h3><p>${esc(desc)}</p></div>`;
}

function getMatrixCallbacks() {
  return {
    onOpenHistory: (empId: string) => void openEmployeeHistoryModal(empId),
    onOpenModal: (html: string, wide?: boolean) => openWfModal(html, wide),
    onCloseModal: () => closeWfModal(),
  };
}

export function renderWorkforceSection(root: HTMLElement, section: WorkforceSection): void {
  wfState.section = section;
  clearRuntime();

  if (getEffectiveRole() !== 'super_admin') {
    root.innerHTML = errorHtml('Modul Workforce Management hanya dapat diakses oleh Super Admin.');
    return;
  }
  void loadSection(root, false);
  // Reuse cached access + zero-SSE revision watcher (piggybacks on CDN-cached /api/warehouse/revision).
  void fetchOvertimeAccess()
    .then((acc) => {
      if (acc.revision > wfDataRev) {
        wfDataRev = acc.revision;
        invalidateWfSectionCache();
      }
      if (appState.currentTab !== `wf_${section}` && !(section === 'dashboard' && appState.currentTab === 'wf_dashboard')) return;
      if (stopWfWatcher) stopWfWatcher();
      stopWfWatcher = startOvertimeLiveWatcher({
        liveChannel: acc.liveChannel,
        liveEnabled: acc.liveEnabled,
        currentRevision: acc.revision,
        onRevision: (rev) => {
          wfDataRev = Math.max(wfDataRev, rev);
          invalidateWfSectionCache();
          if (!String(appState.currentTab || '').startsWith('wf_')) {
            clearRuntime();
            return;
          }
          if (wfState.section === 'absensi') {
            const host = root.querySelector('#wf-matrix-host') as HTMLElement | null;
            if (host) {
              mountAttendanceMatrix(host, getMatrixCallbacks(), true);
              return;
            }
          }
          void loadSection(root, true);
        },
      });
    })
    .catch(() => {});
}

async function loadSection(root: HTMLElement, forceRefresh = true): Promise<void> {
  if (wfState.section === 'absensi') {
    root.innerHTML = `<div class="ot-shell">
      <div class="ot-header">
        <div>
          <h2 class="ot-header-title">Absensi Karyawan</h2>
          <div class="ot-header-meta"><span>Tabel absensi bulanan interaktif — klik sel tanggal untuk mengisi atau mengubah status langsung</span></div>
        </div>
      </div>
      <div id="wf-matrix-host"></div>
    </div>`;
    const host = root.querySelector('#wf-matrix-host') as HTMLElement;
    mountAttendanceMatrix(host, getMatrixCallbacks());
    return;
  }

  if (forceRefresh) {
    invalidateWfSectionCache();
  }
  const cacheKey = wfSectionCacheKey();
  if (!forceRefresh && hasFreshWfCache(cacheKey)) {
    wfState.errorMsg = '';
    renderFrame(root, false);
    return;
  }

  const mySeq = ++seq;
  if (abortCtrl) abortCtrl.abort();
  const ctrl = new AbortController();
  abortCtrl = ctrl;
  wfState.errorMsg = '';
  renderFrame(root, true);

  try {
    if (wfState.section === 'dashboard') {
      wfState.dashboard = await fetchWorkforceDashboard(ctrl.signal);
    } else if (wfState.section === 'sp') {
      const [spRes, empRes] = await Promise.all([
        fetchDiscipline(wfState.spMonth, ctrl.signal),
        wfState.employees.length
          ? Promise.resolve({ revision: 0, items: wfState.employees })
          : fetchOvertimeEmployees({ status: 'active' }, ctrl.signal),
      ]);
      wfState.spData = spRes;
      wfState.employees = empRes.items;
    } else {
      if (wfState.repTab === 'settings') {
        wfState.settingsData = await fetchWorkforceSettings(ctrl.signal);
      } else {
        wfState.repResult = await fetchWorkforceReport(
          { type: wfState.repTab, month: wfState.repMonth, team: wfState.repTeam },
          ctrl.signal
        );
      }
    }
    wfSectionLoadedAt.set(cacheKey, { rev: wfDataRev, at: Date.now() });
  } catch (err: any) {
    if (err?.name === 'AbortError' || mySeq !== seq) return;
    wfState.errorMsg = err?.message || 'Gagal memuat data Workforce.';
  }

  if (mySeq !== seq) return;
  renderFrame(root, false);
}

function renderFrame(root: HTMLElement, loading: boolean): void {
  const titles: Record<WorkforceSection, { title: string; sub: string }> = {
    dashboard: { title: 'Dashboard Workforce', sub: `Monitoring kehadiran, peringatan disiplin, dan lemburan — ${formatShortDateId(getCurrentWibIsoDate())}` },
    absensi: { title: 'Absensi Karyawan', sub: 'Input manual, koreksi beralasan, deteksi keterlambatan & kelengkapan absensi' },
    sp: { title: 'Kedisiplinan & SP', sub: 'Rekomendasi otomatis berbasis aturan kebijakan — seluruh SP wajib persetujuan Super Admin' },
    laporan: { title: 'Rekap & Laporan Workforce', sub: 'Rekap absensi, lemburan, kedisiplinan, SP, serta Pengaturan Workforce' },
  };
  const h = titles[wfState.section];
  const body = loading
    ? loadingHtml()
    : wfState.errorMsg
      ? errorHtml(wfState.errorMsg)
      : wfState.section === 'dashboard'
        ? renderDashboardBody()
        : wfState.section === 'absensi'
          ? renderAbsensiBody()
          : wfState.section === 'sp'
            ? renderSpBody()
            : renderLaporanBody();

  root.innerHTML = `<div class="ot-shell">
    <div class="ot-header">
      <div>
        <h2 class="ot-header-title">${esc(h.title)}</h2>
        <div class="ot-header-meta"><span>${esc(h.sub)}</span></div>
      </div>
      <div class="ot-btn-group">
        ${wfState.section === 'absensi' ? `<button type="button" class="ot-btn ot-btn-primary" id="wf-att-add">+ Input Absensi</button>` : ''}
        ${wfState.section === 'sp' ? `<button type="button" class="ot-btn ot-btn-primary" id="wf-sp-add">+ Terbitkan Peringatan / SP</button>` : ''}
        ${wfState.section === 'dashboard' ? `<button type="button" class="ot-btn ot-btn-primary" id="wf-go-ot">Buka Lemburan</button>` : ''}
      </div>
    </div>
    <div>${body}</div>
  </div>`;

  document.getElementById('wf-retry')?.addEventListener('click', () => void loadSection(root));
  document.getElementById('wf-go-ot')?.addEventListener('click', () => { appState.currentTab = 'lemburan'; renderApp(); });

  if (!loading && !wfState.errorMsg) {
    if (wfState.section === 'dashboard') bindDashboard(root);
    else if (wfState.section === 'absensi') bindAbsensi(root);
    else if (wfState.section === 'sp') bindSp(root);
    else bindLaporan(root);
  }
}

// === 1. DASHBOARD WORKFORCE (Max 4 summary cards) ===
function renderDashboardBody(): string {
  const d = wfState.dashboard;
  if (!d) return emptyHtml('Belum Ada Data', 'Mulai dengan menambahkan Master Employee & absensi.');

  return `
    <div class="ot-kpi-grid">
      <div class="ot-kpi">
        <span class="ot-kpi-label">Total Karyawan Aktif</span>
        <div class="ot-kpi-value num">${d.summary.totalActiveEmployees}<span class="ot-kpi-unit">org</span></div>
        <span class="ot-kpi-foot">Master Employee aktif</span>
      </div>
      <div class="ot-kpi">
        <span class="ot-kpi-label">Hadir Hari Ini</span>
        <div class="ot-kpi-value num">${d.summary.presentToday}<span class="ot-kpi-unit">org</span></div>
        <span class="ot-kpi-foot">${d.isHolidayToday ? 'Hari Libur Nasional' : formatShortDateId(d.today)}</span>
      </div>
      <div class="ot-kpi">
        <span class="ot-kpi-label">Terlambat Hari Ini</span>
        <div class="ot-kpi-value num">${d.summary.lateTodayCount}<span class="ot-kpi-unit">org</span></div>
        <span class="ot-kpi-foot">Melewati toleransi jadwal</span>
      </div>
      <div class="ot-kpi">
        <span class="ot-kpi-label">Total Jam Lembur Periode Ini</span>
        <div class="ot-kpi-value num">${esc(formatHours(d.summary.monthOvertimeHours))}<span class="ot-kpi-unit">jam</span></div>
        <span class="ot-kpi-foot">Cut-Off ${esc(d.periodLabel)} (${esc(formatCutoffRangeId(d.periodFrom, d.periodTo))})</span>
      </div>
    </div>

    <div class="ot-bottom-grid" style="margin-top:16px">
      <div class="ot-panel">
        <div class="ot-panel-head">
          <h3 class="ot-panel-title">Monitoring Kehadiran Hari Ini</h3>
          <button type="button" class="ot-btn ot-btn-sm" id="wf-d-goto-att">Kelola Absensi</button>
        </div>
        ${
          d.monitoringToday.length
            ? `<div class="ot-table-wrap"><table class="ot-table">
                <thead><tr><th>Nama</th><th>Tim</th><th>Jadwal</th><th>Masuk</th><th>Pulang</th><th>Status</th></tr></thead>
                <tbody>${d.monitoringToday
                  .map(
                    (a) => `<tr>
                      <td><strong>${esc(a.employeeName)}</strong></td>
                      <td>${teamTag(a.team)}</td>
                      <td class="mono" style="font-size:12px">${esc(a.scheduledIn)}-${esc(a.scheduledOut)}</td>
                      <td class="mono">${esc(a.checkInTime || '-')}</td>
                      <td class="mono">${esc(a.checkOutTime || '-')}</td>
                      <td>${attBadge(a.status)}${a.lateMinutes > 0 ? ` <span class="muted" style="font-size:11px">(+${a.lateMinutes}m)</span>` : ''}</td>
                    </tr>`
                  )
                  .join('')}</tbody>
              </table></div>`
            : emptyHtml('Belum Ada Absensi Hari Ini', d.isHolidayToday ? 'Hari ini ditandai sebagai Hari Libur.' : 'Input kehadiran karyawan di menu Absensi Karyawan.')
        }
      </div>

      <div style="display:flex;flex-direction:column;gap:12px">
        <div class="ot-panel">
          <div class="ot-panel-head"><h3 class="ot-panel-title">Perlu Perhatian</h3></div>
          <div style="display:flex;flex-direction:column;gap:8px;font-size:13px">
            <div><span class="ot-status-badge ot-status-warn">Terlambat</span> <strong>${d.attention.lateToday.length}</strong> karyawan hari ini</div>
            <div><span class="ot-status-badge ot-status-neutral">Potensi Alpha</span> <strong>${d.attention.potentialAlpha.length}</strong> belum ada catatan hari ini</div>
            <div><span class="ot-status-badge ot-status-info">Belum Lengkap</span> <strong>${d.attention.incompleteToday.length}</strong> absensi masuk/pulang kurang</div>
            <div><span class="ot-status-badge ot-status-err">Rekomendasi SP</span> <strong>${d.attention.spRecommendations.length}</strong> menunggu review</div>
            <div><span class="ot-status-badge ot-status-neutral">Lembur Tinggi</span> <strong>${d.attention.highOvertime.length}</strong> transaksi melebihi ambang</div>
          </div>
          ${
            d.attention.spRecommendations.length
              ? `<div style="margin-top:10px;border-top:1px solid var(--border);padding-top:10px;display:flex;flex-direction:column;gap:6px">
                  ${d.attention.spRecommendations
                    .slice(0, 3)
                    .map((r) => `<div style="font-size:12px"><strong>${esc(r.employeeName)}</strong> · ${stageBadge(r.recommendedStage)} <span class="muted">(${r.lateCount}x)</span></div>`)
                    .join('')}
                  <button type="button" class="ot-btn ot-btn-sm" id="wf-d-goto-sp" style="align-self:flex-start;margin-top:4px">Tinjau di Kedisiplinan & SP</button>
                </div>`
              : ''
          }
        </div>

        <div class="ot-panel">
          <div class="ot-panel-head"><h3 class="ot-panel-title">Ringkasan Lemburan Cut-Off ${esc(d.periodLabel)}</h3></div>
          <div style="font-size:11.5px;color:var(--text-subtle);margin-bottom:6px">${esc(formatCutoffRangeId(d.periodFrom, d.periodTo))}</div>
          <div style="display:flex;justify-content:space-between;margin-bottom:10px;font-size:13px">
            <span>Total: <strong class="num">${esc(formatHours(d.overtimeSummary.totalHours))} jam</strong></span>
            <span>Biaya: <strong class="num">${esc(formatRupiah(d.overtimeSummary.totalAmount))}</strong></span>
          </div>
          <div class="ot-table-wrap"><table class="ot-table">
            <thead><tr><th>Tim</th><th class="num-col">Jam</th><th class="num-col">Biaya</th></tr></thead>
            <tbody>${OVERTIME_TEAMS.map((t) => `<tr>
              <td>${teamTag(t)}</td>
              <td class="num-col">${esc(formatHours(d.overtimeSummary.byTeam[t].totalHours))} j</td>
              <td class="num-col"><strong>${esc(formatRupiah(d.overtimeSummary.byTeam[t].totalAmount))}</strong></td>
            </tr>`).join('')}</tbody>
          </table></div>
        </div>
      </div>
    </div>
  `;
}

function bindDashboard(root: HTMLElement): void {
  root.querySelector('#wf-d-goto-att')?.addEventListener('click', () => { appState.currentTab = 'wf_absensi'; renderApp(); });
  root.querySelector('#wf-d-goto-sp')?.addEventListener('click', () => { appState.currentTab = 'wf_sp'; renderApp(); });
}

// === 2. ABSENSI KARYAWAN ===
function renderAbsensiBody(): string {
  const d = wfState.attData;
  const items = d?.items || [];
  return `<div class="ot-panel">
    <div class="ot-toolbar" style="margin-bottom:12px">
      <div class="ot-field compact"><label>Dari Tanggal</label><input type="date" class="ot-input" id="wf-af-from" value="${esc(wfState.attFrom)}" /></div>
      <div class="ot-field compact"><label>Sampai Tanggal</label><input type="date" class="ot-input" id="wf-af-to" value="${esc(wfState.attTo)}" /></div>
      <div class="ot-field compact"><label>Tim</label><select class="ot-select" id="wf-af-team">
        <option value="ALL">Semua Tim</option>
        ${OVERTIME_TEAMS.map((t) => `<option value="${t}"${wfState.attTeam === t ? ' selected' : ''}>Tim ${t}</option>`).join('')}
      </select></div>
      <div class="ot-field compact"><label>Status</label><select class="ot-select" id="wf-af-status">
        <option value="ALL">Semua Status</option>
        ${ATTENDANCE_STATUSES.map((s) => `<option value="${s}"${wfState.attStatus === s ? ' selected' : ''}>${esc(ATTENDANCE_STATUS_META[s].label)}</option>`).join('')}
      </select></div>
      <div class="ot-field grow"><label>Cari Nama / ID</label><input type="search" class="ot-input" id="wf-af-q" value="${esc(wfState.attQ)}" placeholder="Cari karyawan…" /></div>
    </div>

    ${
      !items.length
        ? emptyHtml('Belum Ada Data Absensi', 'Gunakan tombol "+ Input Absensi" untuk mencatat kehadiran karyawan.')
        : `<div class="ot-table-wrap ot-desktop-table"><table class="ot-table">
            <thead><tr><th>Tanggal</th><th>ID</th><th>Nama</th><th>Tim</th><th>Jadwal</th><th>Masuk</th><th>Pulang</th><th>Status</th><th>Aksi</th></tr></thead>
            <tbody>${items
              .map(
                (a) => `<tr>
                  <td class="mono">${esc(a.attendanceDate)}</td>
                  <td class="mono">${esc(a.employeeId)}</td>
                  <td><strong>${esc(a.employeeName)}</strong>${a.isIncomplete ? ' <span class="ot-status-badge ot-status-info">Belum Lengkap</span>' : ''}</td>
                  <td>${teamTag(a.team)}</td>
                  <td class="mono" style="font-size:12px">${esc(a.scheduledIn)}-${esc(a.scheduledOut)}</td>
                  <td class="mono">${esc(a.checkInTime || '-')}</td>
                  <td class="mono">${esc(a.checkOutTime || '-')}</td>
                  <td>${attBadge(a.status)}${a.lateMinutes > 0 ? ` <span class="muted" style="font-size:11px">+${a.lateMinutes}m</span>` : ''}</td>
                  <td><div class="ot-btn-group">
                    <button type="button" class="ot-btn ot-btn-sm" data-wf-att-edit="${esc(a.id)}">Koreksi</button>
                    <button type="button" class="ot-btn ot-btn-sm" data-wf-emp-hist="${esc(a.employeePk)}">Riwayat</button>
                  </div></td>
                </tr>`
              )
              .join('')}</tbody>
          </table></div>
          <div class="ot-mobile-list">${items
            .map(
              (a) => `<div class="ot-mobile-card">
                <div class="ot-mobile-card-top"><div><strong>${esc(a.employeeName)}</strong><div class="muted mono" style="font-size:11.5px">${esc(a.employeeId)} · ${esc(a.attendanceDate)}</div></div>${attBadge(a.status)}</div>
                <div class="ot-mobile-card-grid"><div>Masuk: <strong>${esc(a.checkInTime || '-')}</strong></div><div>Pulang: <strong>${esc(a.checkOutTime || '-')}</strong></div></div>
                <div class="ot-btn-group"><button type="button" class="ot-btn ot-btn-sm" data-wf-att-edit="${esc(a.id)}">Koreksi</button><button type="button" class="ot-btn ot-btn-sm" data-wf-emp-hist="${esc(a.employeePk)}">Riwayat</button></div>
              </div>`
            )
            .join('')}</div>
          <div class="ot-pagination">
            <span>Halaman ${d?.page || 1} dari ${d?.totalPages || 1} (${d?.totalItems || 0} data)</span>
            <div class="ot-btn-group">
              <button type="button" class="ot-btn ot-btn-sm" id="wf-att-prev"${(d?.page || 1) <= 1 ? ' disabled' : ''}>← Sebelumnya</button>
              <button type="button" class="ot-btn ot-btn-sm" id="wf-att-next"${(d?.page || 1) >= (d?.totalPages || 1) ? ' disabled' : ''}>Berikutnya →</button>
            </div>
          </div>`
    }
  </div>`;
}

function bindAbsensi(root: HTMLElement): void {
  const apply = () => { wfState.attPage = 1; void loadSection(root); };
  root.querySelector('#wf-att-add')?.addEventListener('click', () => openAttendanceModal(root, null));
  root.querySelector('#wf-af-from')?.addEventListener('change', (e) => { wfState.attFrom = (e.target as HTMLInputElement).value; apply(); });
  root.querySelector('#wf-af-to')?.addEventListener('change', (e) => { wfState.attTo = (e.target as HTMLInputElement).value; apply(); });
  root.querySelector('#wf-af-team')?.addEventListener('change', (e) => { wfState.attTeam = (e.target as HTMLSelectElement).value; apply(); });
  root.querySelector('#wf-af-status')?.addEventListener('change', (e) => { wfState.attStatus = (e.target as HTMLSelectElement).value; apply(); });
  root.querySelector('#wf-af-q')?.addEventListener('input', (e) => {
    wfState.attQ = (e.target as HTMLInputElement).value.trim();
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(apply, 300);
  });
  root.querySelector('#wf-att-prev')?.addEventListener('click', () => { if (wfState.attPage > 1) { wfState.attPage -= 1; void loadSection(root); } });
  root.querySelector('#wf-att-next')?.addEventListener('click', () => { if (wfState.attData && wfState.attPage < wfState.attData.totalPages) { wfState.attPage += 1; void loadSection(root); } });
  root.querySelectorAll('[data-wf-att-edit]').forEach((b) => {
    b.addEventListener('click', () => {
      const a = wfState.attData?.items.find((x) => x.id === b.getAttribute('data-wf-att-edit'));
      if (a) openAttendanceModal(root, a);
    });
  });
  root.querySelectorAll('[data-wf-emp-hist]').forEach((b) => {
    b.addEventListener('click', () => void openEmployeeHistoryModal(b.getAttribute('data-wf-emp-hist') || ''));
  });
}

// === 3. KEDISIPLINAN & SP ===
function renderSpBody(): string {
  const d = wfState.spData;
  if (!d) return emptyHtml('Belum Ada Data', 'Mulai dengan mencatat absensi terlebih dahulu.');
  return `
    <div class="ot-panel" style="margin-bottom:16px">
      <div class="ot-panel-head">
        <div><h3 class="ot-panel-title">Rekomendasi Otomatis (Menunggu Persetujuan Super Admin)</h3><p class="ot-panel-sub">Cut-off ${esc(getCutoffPeriodBounds(wfState.spMonth).label)} (${esc(getCutoffPeriodBounds(wfState.spMonth).rangeLabel)}) — SP tidak pernah terbit otomatis.</p></div>
        <input type="month" class="ot-input" id="wf-sp-month" value="${esc(wfState.spMonth)}" style="width:170px" />
      </div>
      ${
        d.recommendations.length
          ? `<div class="ot-table-wrap"><table class="ot-table">
              <thead><tr><th>Karyawan</th><th>Tim</th><th>Keterlambatan</th><th>Tahap Aktif</th><th>Rekomendasi</th><th>Aksi</th></tr></thead>
              <tbody>${d.recommendations
                .map(
                  (r) => `<tr>
                    <td><strong>${esc(r.employeeName)}</strong><div class="muted mono" style="font-size:11px">${esc(r.employeeId)}</div></td>
                    <td>${teamTag(r.team)}</td>
                    <td>${r.lateCount}x (${r.totalLateMinutes} mnt)</td>
                    <td>${r.activeStage ? stageBadge(r.activeStage) : '<span class="muted">-</span>'}</td>
                    <td>${stageBadge(r.recommendedStage)}</td>
                    <td><button type="button" class="ot-btn ot-btn-sm ot-btn-primary" data-wf-sp-rec="${esc(r.employeePk)}">Proses / Tinjau</button></td>
                  </tr>`
                )
                .join('')}</tbody>
            </table></div>`
          : emptyHtml('Tidak Ada Rekomendasi Pelanggaran', 'Seluruh karyawan dalam batas kebijakan keterlambatan bulan ini.')
      }
    </div>

    <div class="ot-panel">
      <div class="ot-panel-head"><h3 class="ot-panel-title">Riwayat Peringatan & Surat Peringatan (SP)</h3></div>
      ${
        d.records.length
          ? `<div class="ot-table-wrap"><table class="ot-table">
              <thead><tr><th>No. Dokumen</th><th>Karyawan</th><th>Tim</th><th>Tahapan</th><th>Tanggal</th><th>Evaluasi s/d</th><th>Status</th><th>Aksi</th></tr></thead>
              <tbody>${d.records
                .map(
                  (sp) => `<tr>
                    <td class="mono" style="font-size:12px">${esc(sp.docNumber)}</td>
                    <td><strong>${esc(sp.employeeName)}</strong><div class="muted" style="font-size:11.5px">${esc(sp.reason)}</div></td>
                    <td>${teamTag(sp.team)}</td>
                    <td>${stageBadge(sp.stage)}</td>
                    <td class="mono">${esc(sp.issuedDate)}</td>
                    <td class="mono">${esc(sp.evaluationEndDate || '-')}</td>
                    <td><span class="ot-status-badge ${sp.status === 'ACTIVE' ? 'ot-status-ok' : sp.status === 'CANCELLED' ? 'ot-status-err' : 'ot-status-neutral'}">${esc(sp.status)}</span></td>
                    <td>${sp.status === 'ACTIVE' ? `<button type="button" class="ot-btn ot-btn-sm ot-btn-danger" data-wf-sp-cancel="${esc(sp.id)}">Batalkan</button>` : '-'}</td>
                  </tr>`
                )
                .join('')}</tbody>
            </table></div>`
          : emptyHtml('Belum Ada Dokumen SP', 'Dokumen peringatan dan SP yang disetujui Super Admin akan tersimpan di sini.')
      }
    </div>
  `;
}

function bindSp(root: HTMLElement): void {
  root.querySelector('#wf-sp-month')?.addEventListener('change', (e) => {
    wfState.spMonth = (e.target as HTMLInputElement).value;
    void loadSection(root);
  });
  root.querySelector('#wf-sp-add')?.addEventListener('click', () => openIssueSpModal(root, null));
  root.querySelectorAll('[data-wf-sp-rec]').forEach((b) => {
    b.addEventListener('click', () => {
      const rec = wfState.spData?.recommendations.find((x) => x.employeePk === b.getAttribute('data-wf-sp-rec')) || null;
      openIssueSpModal(root, rec);
    });
  });
  root.querySelectorAll('[data-wf-sp-cancel]').forEach((b) => {
    b.addEventListener('click', () => {
      const id = b.getAttribute('data-wf-sp-cancel') || '';
      if (!id) return;
      openInlineFormPanel({
        anchor: b as HTMLElement,
        fallbackContainer: root,
        groupScope: root,
        panelKey: 'wf-sp-cancel-' + id,
        mode: 'table-row',
        tone: 'danger',
        danger: true,
        title: 'Batalkan Dokumen Peringatan / SP',
        impact: 'Status dokumen SP akan diubah menjadi CANCELLED dan tercatat permanen pada Audit Log.',
        impactTone: 'warn',
        fieldLabel: 'Alasan Pembatalan SP (wajib, min. 3 karakter)',
        fieldType: 'textarea',
        placeholder: 'Jelaskan alasan pembatalan SP…',
        required: true,
        minLength: 3,
        maxLength: 500,
        confirmLabel: 'Konfirmasi Batalkan SP',
        onSubmit: async (reason) => {
          await updateDiscipline(id, { status: 'CANCELLED', statusReason: reason });
          showToast('Dokumen SP dibatalkan dan tercatat di audit log.', 'ok');
          await loadSection(root);
        },
      });
    });
  });
}

// === 4. REKAP, LAPORAN & PENGATURAN WORKFORCE ===
function renderLaporanBody(): string {
  const tabs: Array<{ id: ReportTab; label: string }> = [
    { id: 'attendance', label: 'Rekap Absensi' },
    { id: 'overtime', label: 'Rekap Lemburan' },
    { id: 'discipline', label: 'Rekap Kedisiplinan' },
    { id: 'sp', label: 'Rekap SP' },
    { id: 'settings', label: 'Pengaturan Workforce' },
  ];

  let content = '';
  if (wfState.repTab === 'settings') {
    content = renderSettingsTab();
  } else {
    content = `
      <div class="ot-toolbar ot-no-print" style="margin-bottom:14px">
        <div class="ot-field compact"><label>Periode Cut-Off (21–20)</label><input type="month" class="ot-input" id="wf-rp-month" value="${esc(wfState.repMonth)}" /></div>
        <div class="ot-field compact"><label>Tim</label><select class="ot-select" id="wf-rp-team">
          <option value="ALL">Semua Tim</option>
          ${OVERTIME_TEAMS.map((t) => `<option value="${t}"${wfState.repTeam === t ? ' selected' : ''}>Tim ${t}</option>`).join('')}
        </select></div>
        <div class="ot-btn-group">
          <button type="button" class="ot-btn ot-btn-primary" id="wf-rp-apply">Tampilkan</button>
          <button type="button" class="ot-btn" id="wf-rp-xlsx">Export Excel</button>
          <button type="button" class="ot-btn" id="wf-rp-csv">Export CSV</button>
          <button type="button" class="ot-btn" id="wf-rp-print">Print</button>
        </div>
      </div>
      <div style="font-size:12px;color:var(--text-subtle);margin-bottom:10px">Periode aktif: <strong>${esc(getCutoffPeriodBounds(wfState.repMonth).label)}</strong> (${esc(getCutoffPeriodBounds(wfState.repMonth).rangeLabel)})</div>
      ${renderReportTableHtml()}
    `;
  }

  return `<div class="ot-panel">
    <div class="ot-nav-wrap ot-no-print" style="margin-bottom:14px">
      <nav class="ot-nav">
        ${tabs.map((t) => `<button type="button" class="ot-tab${wfState.repTab === t.id ? ' active' : ''}" data-wf-rtab="${t.id}">${esc(t.label)}</button>`).join('')}
      </nav>
    </div>
    ${content}
  </div>`;
}

function renderReportTableHtml(): string {
  const r = wfState.repResult;
  if (!r) return emptyHtml('Belum Ada Data', 'Pilih bulan dan tekan Tampilkan.');

  if (wfState.repTab === 'attendance') {
    const items = r.items || [];
    if (!items.length) return emptyHtml('Belum Ada Rekap Absensi', `Tidak ada data absensi untuk cut-off ${getCutoffPeriodBounds(wfState.repMonth).label} (${getCutoffPeriodBounds(wfState.repMonth).rangeLabel}).`);
    return `<div class="ot-table-wrap"><table class="ot-table">
      <thead><tr><th>ID</th><th>Nama</th><th>Tim</th><th class="num-col">Hadir</th><th class="num-col">Terlambat</th><th class="num-col">Menit</th><th class="num-col">Izin</th><th class="num-col">Sakit</th><th class="num-col">Cuti</th><th class="num-col">Alpha</th><th class="num-col">Pulang Awal</th></tr></thead>
      <tbody>${items.map((x: any) => `<tr>
        <td class="mono">${esc(x.emp_id)}</td><td><strong>${esc(x.emp_name)}</strong></td><td>${teamTag(x.team)}</td>
        <td class="num-col">${x.total_hadir}</td><td class="num-col">${x.total_terlambat}</td><td class="num-col">${x.total_menit_terlambat}</td>
        <td class="num-col">${x.total_izin}</td><td class="num-col">${x.total_sakit}</td><td class="num-col">${x.total_cuti}</td>
        <td class="num-col">${x.total_alpha}</td><td class="num-col">${x.total_pulang_awal}</td>
      </tr>`).join('')}</tbody>
    </table></div>`;
  }

  if (wfState.repTab === 'overtime') {
    const emps = r.employees || [];
    if (!emps.length) return emptyHtml('Belum Ada Rekap Lemburan', `Tidak ada data lembur untuk cut-off ${getCutoffPeriodBounds(wfState.repMonth).label} (${getCutoffPeriodBounds(wfState.repMonth).rangeLabel}).`);
    return `<div class="ot-table-wrap"><table class="ot-table">
      <thead><tr><th>ID</th><th>Nama</th><th>Tim</th><th class="num-col">Transaksi</th><th class="num-col">Total Jam</th><th class="num-col">Total Nominal</th></tr></thead>
      <tbody>${emps.map((x: any) => `<tr>
        <td class="mono">${esc(x.emp_id)}</td><td><strong>${esc(x.emp_name)}</strong></td><td>${teamTag(x.team)}</td>
        <td class="num-col">${x.total_trx}</td><td class="num-col">${esc(formatHours(x.total_hours))} j</td><td class="num-col"><strong>${esc(formatRupiah(x.total_amount))}</strong></td>
      </tr>`).join('')}</tbody>
    </table></div>`;
  }

  if (wfState.repTab === 'discipline') {
    const items = r.items || [];
    if (!items.length) return emptyHtml('Tidak Ada Pelanggaran Berulang', 'Semua karyawan berada dalam ambang normal.');
    return `<div class="ot-table-wrap"><table class="ot-table">
      <thead><tr><th>ID</th><th>Nama</th><th>Tim</th><th class="num-col">Jml Terlambat</th><th class="num-col">Menit</th><th>Rekomendasi</th></tr></thead>
      <tbody>${items.map((x: DisciplineRecommendationDTO) => `<tr>
        <td class="mono">${esc(x.employeeId)}</td><td><strong>${esc(x.employeeName)}</strong></td><td>${teamTag(x.team)}</td>
        <td class="num-col">${x.lateCount}x</td><td class="num-col">${x.totalLateMinutes} m</td><td>${stageBadge(x.recommendedStage)}</td>
      </tr>`).join('')}</tbody>
    </table></div>`;
  }

  const sps: DisciplineRecordDTO[] = r.items || [];
  if (!sps.length) return emptyHtml('Belum Ada Dokumen SP', `Tidak ada SP yang diterbitkan pada cut-off ${getCutoffPeriodBounds(wfState.repMonth).label} (${getCutoffPeriodBounds(wfState.repMonth).rangeLabel}).`);
  return `<div class="ot-table-wrap"><table class="ot-table">
    <thead><tr><th>No. Dokumen</th><th>Nama</th><th>Tim</th><th>Tahapan</th><th>Tanggal</th><th>Status</th></tr></thead>
    <tbody>${sps.map((x) => `<tr>
      <td class="mono">${esc(x.docNumber)}</td><td><strong>${esc(x.employeeName)}</strong></td><td>${teamTag(x.team)}</td>
      <td>${stageBadge(x.stage)}</td><td class="mono">${esc(x.issuedDate)}</td><td>${esc(x.status)}</td>
    </tr>`).join('')}</tbody>
  </table></div>`;
}

function renderSettingsTab(): string {
  const s = wfState.settingsData;
  if (!s) return loadingHtml();
  return `
    <div class="ot-settings-grid">
      <div class="ot-panel">
        <div class="ot-panel-head"><h3 class="ot-panel-title">Jadwal Kerja & Shift</h3></div>
        <div class="ot-table-wrap" style="margin-bottom:10px"><table class="ot-table">
          <thead><tr><th>Nama Shift</th><th>Tim</th><th>Jam</th><th>Toleransi</th></tr></thead>
          <tbody>${s.shifts.map((sh) => `<tr><td><strong>${esc(sh.name)}</strong>${sh.isDefault ? ' <span class="muted">(Default)</span>' : ''}</td><td>${sh.team ? teamTag(sh.team) : 'Semua'}</td><td class="mono">${esc(sh.checkInTime)}-${esc(sh.checkOutTime)}</td><td>${sh.toleranceMinutes} mnt</td></tr>`).join('')}</tbody>
        </table></div>
        <form id="wf-shift-form" class="ot-form-grid-2">
          <div class="ot-field"><label>Nama Shift</label><input class="ot-input" id="wf-sh-name" required placeholder="Shift Pagi" /></div>
          <div class="ot-field"><label>Tim (opsional)</label><select class="ot-select" id="wf-sh-team"><option value="">Semua Tim</option><option value="A">Tim A</option><option value="B">Tim B</option><option value="C">Tim C</option></select></div>
          <div class="ot-field"><label>Jam Masuk</label><input type="time" class="ot-input" id="wf-sh-in" value="08:00" required /></div>
          <div class="ot-field"><label>Jam Pulang</label><input type="time" class="ot-input" id="wf-sh-out" value="17:00" required /></div>
          <div class="ot-field"><label>Toleransi (menit)</label><input type="number" class="ot-input num" id="wf-sh-tol" value="5" min="0" max="120" required /></div>
          <div style="display:flex;align-items:flex-end"><button type="submit" class="ot-btn ot-btn-primary">Simpan Shift</button></div>
        </form>
      </div>

      <div class="ot-panel">
        <div class="ot-panel-head"><h3 class="ot-panel-title">Kebijakan Kedisiplinan & Lembur</h3></div>
        <form id="wf-pol-form" class="ot-form-grid-2">
          <div class="ot-field"><label>Peringatan Awal (x)</label><input type="number" class="ot-input num" id="wf-p-warn" value="${s.policy.lateWarnThreshold}" min="1" required /></div>
          <div class="ot-field"><label>Teguran Lisan (x)</label><input type="number" class="ot-input num" id="wf-p-verb" value="${s.policy.lateVerbalThreshold}" min="1" required /></div>
          <div class="ot-field"><label>Rekomendasi SP1 (x)</label><input type="number" class="ot-input num" id="wf-p-sp1" value="${s.policy.lateSp1Threshold}" min="1" required /></div>
          <div class="ot-field"><label>Masa Evaluasi (hari)</label><input type="number" class="ot-input num" id="wf-p-eval" value="${s.policy.evaluationDays}" min="7" required /></div>
          <div class="ot-field"><label>Lembur Tinggi / Hari (jam)</label><input type="number" class="ot-input num" id="wf-p-otd" value="${s.policy.highOtDailyHours}" min="1" step="0.5" required /></div>
          <div style="display:flex;align-items:flex-end"><button type="submit" class="ot-btn ot-btn-primary">Simpan Kebijakan</button></div>
        </form>
        <div style="margin-top:12px;font-size:12.5px;color:var(--text-subtle)">Tarif lembur aktif saat ini: <strong>${esc(formatRupiah(s.overtimeHourlyRate))}/jam</strong>. <button type="button" class="ot-btn ot-btn-sm" id="wf-open-ot-rate" style="margin-left:6px">Ubah Tarif</button></div>
      </div>

      <div class="ot-panel">
        <div class="ot-panel-head"><h3 class="ot-panel-title">Hari Libur</h3></div>
        <form id="wf-hol-form" style="display:flex;gap:8px;margin-bottom:10px;flex-wrap:wrap">
          <input type="date" class="ot-input" id="wf-hol-date" required style="flex:1;min-width:130px" />
          <input type="text" class="ot-input" id="wf-hol-desc" required placeholder="Keterangan libur" style="flex:2;min-width:150px" />
          <button type="submit" class="ot-btn ot-btn-primary">Tambah</button>
        </form>
        <div style="display:flex;flex-direction:column;gap:6px">
          ${s.holidays.length ? s.holidays.map((h) => `<div style="display:flex;justify-content:space-between;align-items:center;font-size:12.5px;padding:6px 8px;background:var(--surface-2);border-radius:6px"><span><strong class="mono">${esc(h.holidayDate)}</strong> · ${esc(h.description)}</span><button type="button" class="ot-btn ot-btn-sm ot-btn-danger" data-wf-hol-del="${esc(h.holidayDate)}">Hapus</button></div>`).join('') : '<span class="muted" style="font-size:12.5px">Belum ada hari libur terdaftar.</span>'}
        </div>
      </div>

      <div class="ot-panel">
        <div class="ot-panel-head"><h3 class="ot-panel-title">Closing Periode (Cut-Off 21–20)</h3></div>
        <form id="wf-lock-form" style="display:flex;gap:8px;margin-bottom:10px;flex-wrap:wrap">
          <input type="month" class="ot-input" id="wf-lock-month" value="${esc(getCurrentCutoffPeriodMonth())}" required style="flex:1" />
          <button type="submit" class="ot-btn ot-btn-primary">Tutup Periode</button>
        </form>
        <div style="display:flex;flex-direction:column;gap:6px;margin-bottom:12px">
          ${s.locks.length ? s.locks.map((l) => {
            const b = getCutoffPeriodBounds(l.periodMonth);
            return `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:12.5px;padding:6px 8px;background:var(--surface-2);border-radius:6px;flex-wrap:wrap">
              <span><strong>${esc(b.label)}</strong> <span class="muted">(${esc(b.rangeLabel)})</span> · ${l.isLocked ? '<span class="ot-status-badge ot-status-warn">Ditutup</span>' : '<span class="ot-status-badge ot-status-ok">Terbuka</span>'}${l.lockedBy ? ` <span class="muted">oleh ${esc(l.lockedBy)}</span>` : ''}</span>
              ${l.isLocked ? `<button type="button" class="ot-btn ot-btn-sm" data-wf-unlock="${esc(l.periodMonth)}">Buka Kunci</button>` : ''}
            </div>`;
          }).join('') : '<span class="muted" style="font-size:12.5px">Belum ada periode cut-off yang ditutup.</span>'}
        </div>
        ${s.periodHistory && s.periodHistory.length ? `<div style="border-top:1px solid var(--border);padding-top:10px">
          <div style="font-size:12px;font-weight:700;margin-bottom:6px">Riwayat Tutup / Buka Kembali Periode</div>
          <div style="display:flex;flex-direction:column;gap:5px;max-height:180px;overflow-y:auto">
            ${s.periodHistory.map((h) => `<div style="font-size:11.5px;color:var(--text-subtle);line-height:1.4">
              <strong style="color:var(--text)">${esc(h.action === 'PERIOD_LOCK' ? 'Ditutup' : 'Dibuka')}</strong> · ${esc(h.summary)} — <span>${esc(h.actorName)}</span> <span class="mono">(${esc(h.timestampWib)})</span>
            </div>`).join('')}
          </div>
        </div>` : ''}
      </div>
    </div>
  `;
}

function bindLaporan(root: HTMLElement): void {
  root.querySelectorAll('[data-wf-rtab]').forEach((b) => {
    b.addEventListener('click', () => {
      wfState.repTab = b.getAttribute('data-wf-rtab') as ReportTab;
      void loadSection(root);
    });
  });

  if (wfState.repTab === 'settings') {
    root.querySelector('#wf-open-ot-rate')?.addEventListener('click', () => { appState.currentTab = 'lemburan'; renderApp(); });
    root.querySelector('#wf-shift-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await saveWorkforceShift({
          name: (root.querySelector('#wf-sh-name') as HTMLInputElement).value.trim(),
          team: ((root.querySelector('#wf-sh-team') as HTMLSelectElement).value || null) as OvertimeTeam | null,
          checkInTime: (root.querySelector('#wf-sh-in') as HTMLInputElement).value,
          checkOutTime: (root.querySelector('#wf-sh-out') as HTMLInputElement).value,
          toleranceMinutes: Number((root.querySelector('#wf-sh-tol') as HTMLInputElement).value),
        });
        showToast('Jadwal shift disimpan.', 'ok');
        await loadSection(root);
      } catch (err: any) { showToast(err?.message || 'Gagal menyimpan shift.', 'err'); }
    });
    root.querySelector('#wf-pol-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await saveWorkforcePolicies({
          lateWarnThreshold: Number((root.querySelector('#wf-p-warn') as HTMLInputElement).value),
          lateVerbalThreshold: Number((root.querySelector('#wf-p-verb') as HTMLInputElement).value),
          lateSp1Threshold: Number((root.querySelector('#wf-p-sp1') as HTMLInputElement).value),
          evaluationDays: Number((root.querySelector('#wf-p-eval') as HTMLInputElement).value),
          highOtDailyHours: Number((root.querySelector('#wf-p-otd') as HTMLInputElement).value),
          highOtMonthlyHours: wfState.settingsData?.policy.highOtMonthlyHours || 40,
        });
        showToast('Kebijakan kedisiplinan disimpan.', 'ok');
        await loadSection(root);
      } catch (err: any) { showToast(err?.message || 'Gagal menyimpan kebijakan.', 'err'); }
    });
    root.querySelector('#wf-hol-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await saveWorkforceHoliday(
          (root.querySelector('#wf-hol-date') as HTMLInputElement).value,
          (root.querySelector('#wf-hol-desc') as HTMLInputElement).value.trim()
        );
        showToast('Hari libur ditambahkan.', 'ok');
        await loadSection(root);
      } catch (err: any) { showToast(err?.message || 'Gagal menambah hari libur.', 'err'); }
    });
    root.querySelectorAll('[data-wf-hol-del]').forEach((b) => {
      b.addEventListener('click', async () => {
        try { await deleteWorkforceHoliday(b.getAttribute('data-wf-hol-del') || ''); await loadSection(root); } catch (err: any) { showToast(err?.message || 'Gagal hapus.', 'err'); }
      });
    });
    root.querySelector('#wf-lock-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const ym = (root.querySelector('#wf-lock-month') as HTMLInputElement).value;
      try { await toggleWorkforcePeriodLock(ym, true); showToast(`Periode ${ym} dikunci.`, 'ok'); await loadSection(root); } catch (err: any) { showToast(err?.message || 'Gagal mengunci periode.', 'err'); }
    });
    root.querySelectorAll('[data-wf-unlock]').forEach((b) => {
      b.addEventListener('click', () => {
        const ym = b.getAttribute('data-wf-unlock') || '';
        if (!ym) return;
        openInlineFormPanel({
          anchor: b as HTMLElement,
          fallbackContainer: root,
          groupScope: root,
          panelKey: 'wf-unlock-' + ym,
          mode: 'table-row',
          tone: 'warn',
          title: `Buka Kunci Periode ${ym}`,
          impact: 'Membuka kunci mengizinkan perubahan data absensi/lembur pada periode ini dan tercatat di Audit Log.',
          impactTone: 'warn',
          fieldLabel: 'Alasan Membuka Kunci Periode (wajib, min. 3 karakter)',
          fieldType: 'textarea',
          placeholder: 'Jelaskan alasan membuka kunci periode…',
          required: true,
          minLength: 3,
          maxLength: 500,
          confirmLabel: 'Buka Kunci',
          onSubmit: async (reason) => {
            await toggleWorkforcePeriodLock(ym, false, reason);
            showToast(`Periode ${ym} dibuka kembali.`, 'ok');
            await loadSection(root);
          },
        });
      });
    });
    return;
  }

  root.querySelector('#wf-rp-apply')?.addEventListener('click', () => {
    wfState.repMonth = (root.querySelector('#wf-rp-month') as HTMLInputElement).value;
    wfState.repTeam = (root.querySelector('#wf-rp-team') as HTMLSelectElement).value;
    void loadSection(root);
  });

  const getRows = (): { header: string[]; rows: Array<Array<string | number>> } => {
    const r = wfState.repResult;
    if (!r) return { header: [], rows: [] };
    if (wfState.repTab === 'attendance') {
      return {
        header: ['Employee ID', 'Nama', 'Tim', 'Hadir', 'Terlambat', 'Menit Terlambat', 'Izin', 'Sakit', 'Cuti', 'Alpha', 'Pulang Awal'],
        rows: (r.items || []).map((x: any) => [x.emp_id, x.emp_name, `Tim ${x.team}`, x.total_hadir, x.total_terlambat, x.total_menit_terlambat, x.total_izin, x.total_sakit, x.total_cuti, x.total_alpha, x.total_pulang_awal]),
      };
    }
    if (wfState.repTab === 'overtime') {
      return {
        header: ['Employee ID', 'Nama', 'Tim', 'Transaksi', 'Total Jam', 'Total Nominal'],
        rows: (r.employees || []).map((x: any) => [x.emp_id, x.emp_name, `Tim ${x.team}`, x.total_trx, Number(x.total_hours), Number(x.total_amount)]),
      };
    }
    if (wfState.repTab === 'discipline') {
      return {
        header: ['Employee ID', 'Nama', 'Tim', 'Jml Terlambat', 'Menit', 'Rekomendasi'],
        rows: (r.items || []).map((x: DisciplineRecommendationDTO) => [x.employeeId, x.employeeName, `Tim ${x.team}`, x.lateCount, x.totalLateMinutes, x.recommendedStage]),
      };
    }
    return {
      header: ['No Dokumen', 'Employee ID', 'Nama', 'Tim', 'Tahapan', 'Tanggal', 'Status', 'Alasan'],
      rows: (r.items || []).map((x: DisciplineRecordDTO) => [x.docNumber, x.employeeId, x.employeeName, `Tim ${x.team}`, x.stage, x.issuedDate, x.status, x.reason]),
    };
  };

  root.querySelector('#wf-rp-xlsx')?.addEventListener('click', () => {
    if (typeof window.XLSX === 'undefined') { showToast('Pustaka Excel belum termuat.', 'err'); return; }
    const { header, rows } = getRows();
    const wb = window.XLSX.utils.book_new();
    window.XLSX.utils.book_append_sheet(wb, window.XLSX.utils.aoa_to_sheet([header, ...rows]), `Rekap-${wfState.repTab}`);
    window.XLSX.writeFile(wb, `Workforce-${wfState.repTab}-CutOff-${wfState.repMonth}.xlsx`);
  });
  root.querySelector('#wf-rp-csv')?.addEventListener('click', () => {
    const { header, rows } = getRows();
    const csv = '\uFEFF' + [header, ...rows].map((row) => row.map(csvSafeCell).join(',')).join('\r\n');
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8;' }));
    const a = document.createElement('a'); a.href = url; a.download = `Workforce-${wfState.repTab}-CutOff-${wfState.repMonth}.csv`; a.click(); URL.revokeObjectURL(url);
  });
  root.querySelector('#wf-rp-print')?.addEventListener('click', () => {
    document.body.classList.add('printing-overtime');
    const clean = () => { document.body.classList.remove('printing-overtime'); window.removeEventListener('afterprint', clean); };
    window.addEventListener('afterprint', clean);
    window.print();
  });
}

// === INLINE FORMS (ZERO INPUT POP-UP) ===
function openAttendanceModal(root: HTMLElement, existing: AttendanceRecordDTO | null): void {
  const mounted = mountInlineContainer({
    anchor: root.querySelector('.ot-panel') || root,
    fallbackContainer: root,
    groupScope: root,
    panelKey: 'wf-att-inline-' + (existing?.id || 'new'),
    mode: 'block',
    toggleIfOpen: true,
  });
  if (!mounted) return;
  const modal = mounted.panel;
  const closeInline = mounted.close;
  modal.innerHTML =
    `<div class="app-inline-head"><div><h4 class="app-inline-title">${existing ? `Koreksi Absensi — ${esc(existing.employeeName)}` : 'Input Absensi Manual'}</h4>${existing ? `<p class="app-inline-sub">Tanggal: <strong>${esc(existing.attendanceDate)}</strong> · Jadwal: ${esc(existing.scheduledIn)}-${esc(existing.scheduledOut)}</p>` : ''}</div><button type="button" class="ot-btn ot-btn-sm" data-ot-close>Tutup</button></div>
     <form id="wf-att-form">
       ${
         existing
           ? ''
           : `<div class="ot-form-grid-2">
               <div class="ot-field"><label>Tanggal</label><input type="date" class="ot-input" id="wf-afm-date" value="${esc(getCurrentWibIsoDate())}" required /></div>
               <div class="ot-field"><label>Karyawan</label><select class="ot-select" id="wf-afm-emp" required>
                 <option value="">— Pilih Karyawan —</option>
                 ${wfState.employees.map((e) => `<option value="${esc(e.id)}">${esc(e.fullName)} (Tim ${e.team})</option>`).join('')}
               </select></div>
             </div>`
       }
       <div class="ot-form-grid-2" style="margin-top:8px">
         <div class="ot-field"><label>Jam Masuk</label><input type="time" class="ot-input" id="wf-afm-in" value="${esc(existing?.checkInTime || '')}" /></div>
         <div class="ot-field"><label>Jam Pulang</label><input type="time" class="ot-input" id="wf-afm-out" value="${esc(existing?.checkOutTime || '')}" /></div>
       </div>
       <div class="ot-form-grid-2" style="margin-top:8px">
         <div class="ot-field"><label>Status (opsional — kosongkan untuk deteksi otomatis)</label><select class="ot-select" id="wf-afm-status">
           <option value="">Deteksi Otomatis dari Jadwal</option>
           ${ATTENDANCE_STATUSES.map((s) => `<option value="${s}"${existing?.status === s ? ' selected' : ''}>${esc(ATTENDANCE_STATUS_META[s].label)}</option>`).join('')}
         </select></div>
         <div class="ot-field"><label>Catatan</label><input class="ot-input" id="wf-afm-notes" value="${esc(existing?.notes || '')}" /></div>
       </div>
       ${existing ? `<div class="ot-field" style="margin-top:8px"><label>Alasan Koreksi (Wajib)</label><input class="ot-input" id="wf-afm-reason" required minlength="3" placeholder="Jelaskan alasan koreksi…" /></div>` : ''}
       <div class="app-inline-actions"><button type="button" class="ot-btn" data-ot-close>Batal</button><button type="submit" class="ot-btn ot-btn-primary" id="wf-afm-submit">Simpan</button></div>
     </form>`;
  modal.querySelectorAll('[data-ot-close]').forEach((b) => b.addEventListener('click', () => closeInline()));
  setTimeout(() => (modal.querySelector(existing ? '#wf-afm-in' : '#wf-afm-emp') as HTMLElement | null)?.focus(), 20);
  let busy = false;
  modal.querySelector('#wf-att-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (busy) return;
    const submitBtn = modal.querySelector('#wf-afm-submit') as HTMLButtonElement;
    busy = true;
    submitBtn.disabled = true;
    submitBtn.textContent = 'Menyimpan…';
    const checkInTime = (modal.querySelector('#wf-afm-in') as HTMLInputElement).value || null;
    const checkOutTime = (modal.querySelector('#wf-afm-out') as HTMLInputElement).value || null;
    const stVal = (modal.querySelector('#wf-afm-status') as HTMLSelectElement).value as AttendanceStatus | '';
    const notes = (modal.querySelector('#wf-afm-notes') as HTMLInputElement).value.trim();
    try {
      if (existing) {
        await correctAttendance(existing.id, {
          checkInTime, checkOutTime, status: stVal || undefined, notes,
          correctionReason: (modal.querySelector('#wf-afm-reason') as HTMLInputElement).value.trim(),
        });
        showToast('Absensi dikoreksi dan tercatat di audit log.', 'ok');
      } else {
        await createAttendance({
          employeePk: (modal.querySelector('#wf-afm-emp') as HTMLSelectElement).value,
          attendanceDate: (modal.querySelector('#wf-afm-date') as HTMLInputElement).value,
          checkInTime, checkOutTime, status: stVal || undefined, notes,
        });
        showToast('Absensi disimpan.', 'ok');
      }
      closeInline();
      await loadSection(root);
    } catch (err: any) {
      busy = false;
      submitBtn.disabled = false;
      submitBtn.textContent = 'Simpan';
      showToast(err?.message || 'Gagal menyimpan absensi.', 'err');
    }
  });
}

function openIssueSpModal(root: HTMLElement, rec: DisciplineRecommendationDTO | null): void {
  const mounted = mountInlineContainer({
    anchor: root.querySelector('.ot-panel') || root,
    fallbackContainer: root,
    groupScope: root,
    panelKey: 'wf-sp-inline-' + (rec?.employeePk || 'new'),
    mode: 'block',
    tone: 'warn',
    toggleIfOpen: true,
  });
  if (!mounted) return;
  const modal = mounted.panel;
  const closeInline = mounted.close;
  modal.innerHTML =
    `<div class="app-inline-head"><div><h4 class="app-inline-title">Terbitkan Peringatan / SP (Persetujuan Super Admin)</h4>${rec ? `<p class="app-inline-sub"><strong>${esc(rec.employeeName)}</strong> (${esc(rec.employeeId)}) · ${esc(rec.reasonSummary)}</p>` : ''}</div><button type="button" class="ot-btn ot-btn-sm" data-ot-close>Tutup</button></div>
     <form id="wf-sp-form">
       ${
         rec
           ? ''
           : `<div class="ot-field"><label>Karyawan</label><select class="ot-select" id="wf-spf-emp" required>
               <option value="">— Pilih Karyawan —</option>
               ${wfState.employees.map((e) => `<option value="${esc(e.id)}">${esc(e.fullName)} (Tim ${e.team})</option>`).join('')}
             </select></div>`
       }
       <div class="ot-form-grid-2" style="margin-top:8px">
         <div class="ot-field"><label>Tahapan</label><select class="ot-select" id="wf-spf-stage">
           ${DISCIPLINE_STAGES.map((st) => `<option value="${st}"${(rec?.recommendedStage || 'PERINGATAN_AWAL') === st ? ' selected' : ''}>${esc(DISCIPLINE_STAGE_META[st].label)}</option>`).join('')}
         </select></div>
         <div class="ot-field"><label>Tanggal Terbit</label><input type="date" class="ot-input" id="wf-spf-date" value="${esc(getCurrentWibIsoDate())}" required /></div>
       </div>
       <div class="ot-form-grid-2" style="margin-top:8px">
         <div class="ot-field"><label>Nomor Dokumen (opsional — otomatis jika kosong)</label><input class="ot-input mono" id="wf-spf-doc" placeholder="Mis. SP1/202612/001" /></div>
         <div class="ot-field"><label>Bukti / Catatan Pendukung</label><input class="ot-input" id="wf-spf-ev" placeholder="Mis. Rekap absensi bulan berjalan" /></div>
       </div>
       <div class="ot-field" style="margin-top:8px"><label>Alasan Penerbitan (Wajib)</label><textarea class="ot-textarea" id="wf-spf-reason" rows="2" required>${esc(rec?.reasonSummary || '')}</textarea></div>
       <div class="app-inline-actions"><button type="button" class="ot-btn" data-ot-close>Batal</button><button type="submit" class="ot-btn ot-btn-primary" id="wf-spf-submit">Setujui &amp; Terbitkan</button></div>
     </form>`;
  modal.querySelectorAll('[data-ot-close]').forEach((b) => b.addEventListener('click', () => closeInline()));
  setTimeout(() => (modal.querySelector(rec ? '#wf-spf-reason' : '#wf-spf-emp') as HTMLElement | null)?.focus(), 20);
  let busy = false;
  modal.querySelector('#wf-sp-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (busy) return;
    const submitBtn = modal.querySelector('#wf-spf-submit') as HTMLButtonElement;
    busy = true;
    submitBtn.disabled = true;
    submitBtn.textContent = 'Menerbitkan…';
    try {
      await issueDiscipline({
        employeePk: rec ? rec.employeePk : (modal.querySelector('#wf-spf-emp') as HTMLSelectElement).value,
        stage: (modal.querySelector('#wf-spf-stage') as HTMLSelectElement).value as DisciplineStage,
        issuedDate: (modal.querySelector('#wf-spf-date') as HTMLInputElement).value,
        docNumber: (modal.querySelector('#wf-spf-doc') as HTMLInputElement).value.trim() || undefined,
        violationCount: rec?.lateCount || 0,
        reason: (modal.querySelector('#wf-spf-reason') as HTMLTextAreaElement).value.trim(),
        evidenceNote: (modal.querySelector('#wf-spf-ev') as HTMLInputElement).value.trim(),
      });
      closeInline();
      showToast('Dokumen peringatan / SP diterbitkan.', 'ok');
      await loadSection(root);
    } catch (err: any) {
      busy = false;
      submitBtn.disabled = false;
      submitBtn.textContent = 'Setujui & Terbitkan';
      showToast(err?.message || 'Gagal menerbitkan SP.', 'err');
    }
  });
}

async function openEmployeeHistoryModal(employeePk: string): Promise<void> {
  try {
    const h = await fetchEmployeeHistory(employeePk);
    openWfModal(
      `<div class="ot-modal-head"><h3>Riwayat Karyawan — ${esc(h.employee.fullName)}</h3><button type="button" class="ot-btn ot-btn-sm" data-ot-close>Tutup</button></div>
       <div class="ot-modal-body">
         <div class="muted" style="font-size:12.5px">ID: <strong class="mono">${esc(h.employee.employeeId)}</strong> · ${teamTag(h.employee.team)} · ${esc(h.employee.position || '-')} · ${esc(h.employee.site || '-')}</div>
         <div><strong style="font-size:13px">Absensi Terbaru (${h.attendance.length})</strong>
           <div class="ot-table-wrap" style="margin-top:6px"><table class="ot-table"><thead><tr><th>Tanggal</th><th>Masuk</th><th>Pulang</th><th>Status</th></tr></thead>
           <tbody>${h.attendance.slice(0, 10).map((a) => `<tr><td class="mono">${esc(a.attendanceDate)}</td><td>${esc(a.checkInTime || '-')}</td><td>${esc(a.checkOutTime || '-')}</td><td>${attBadge(a.status)}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">Belum ada.</td></tr>'}</tbody></table></div>
         </div>
         <div><strong style="font-size:13px">Lembur Terbaru (${h.overtime.length})</strong>
           <div class="ot-table-wrap" style="margin-top:6px"><table class="ot-table"><thead><tr><th>Tanggal</th><th>Tim</th><th class="num-col">Jam</th><th class="num-col">Nominal</th></tr></thead>
           <tbody>${h.overtime.slice(0, 10).map((o) => `<tr><td class="mono">${esc(o.overtimeDate)}</td><td>Tim ${esc(o.team)}</td><td class="num-col">${esc(formatHours(o.hours))} j</td><td class="num-col">${esc(formatRupiah(o.totalAmount))}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">Belum ada.</td></tr>'}</tbody></table></div>
         </div>
         <div><strong style="font-size:13px">Riwayat SP & Peringatan (${h.discipline.length})</strong>
           <div class="ot-table-wrap" style="margin-top:6px"><table class="ot-table"><thead><tr><th>Dokumen</th><th>Tahap</th><th>Tanggal</th><th>Status</th></tr></thead>
           <tbody>${h.discipline.map((s) => `<tr><td class="mono">${esc(s.docNumber)}</td><td>${stageBadge(s.stage)}</td><td class="mono">${esc(s.issuedDate)}</td><td>${esc(s.status)}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">Belum ada.</td></tr>'}</tbody></table></div>
         </div>
       </div>`,
      true
    );
  } catch (err: any) {
    showToast(err?.message || 'Gagal memuat riwayat karyawan.', 'err');
  }
}

import {
  OVERTIME_TEAMS,
  csvSafeCell,
  getCurrentWibIsoDate,
} from '../core/overtime.ts';
import {
  ATTENDANCE_STATUSES,
  ATTENDANCE_STATUS_META,
  computeMatrixRowTotals,
  formatCutoffRangeId,
  formatCutoffShortDate,
  getCurrentCutoffPeriodMonth,
  getCutoffPeriodBounds,
  shiftYearMonth,
  type AttendanceMatrixDTO,
  type AttendanceStatus,
  type MatrixEmployeeRowDTO,
} from '../core/workforce.ts';
import {
  bulkSetAttendance,
  fetchAttendanceMatrix,
  setAttendanceCell,
  toggleWorkforcePeriodLock,
} from '../services/workforceApi.ts';
import { confirmActionModal, mountInlineContainer, openInlineFormPanel, showToast } from '../ui/feedback.ts';
import { esc } from '../utils/format.ts';
import './workforceMatrix.css';

const DOW_ID = ['Min', 'Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab'];

interface MatrixState {
  month: string; // periodMonth YYYY-MM (bulan tanggal akhir cut-off 21–20)
  activeDate: string; // ISO date YYYY-MM-DD untuk strip KPI
  team: string;
  job: string;
  site: string;
  q: string;
  sortBy: 'name' | 'id' | 'team' | 'site';
  sortDir: 'asc' | 'desc';
  selectedIds: Set<string>;
  data: AttendanceMatrixDTO | null;
  loading: boolean;
  errorMsg: string;
}

const initToday = getCurrentWibIsoDate();
const mxState: MatrixState = {
  month: getCurrentCutoffPeriodMonth(),
  activeDate: initToday,
  team: 'ALL',
  job: 'ALL',
  site: 'ALL',
  q: '',
  sortBy: 'name',
  sortDir: 'asc',
  selectedIds: new Set<string>(),
  data: null,
  loading: false,
  errorMsg: '',
};

let abortCtrl: AbortController | null = null;
let searchTimer: ReturnType<typeof setTimeout> | null = null;
let activePopover: HTMLElement | null = null;
let docClickCleanup: (() => void) | null = null;

function getDowLabel(isoDate: string): { label: string; isWeekend: boolean } {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return { label: DOW_ID[dow], isWeekend: dow === 0 || dow === 6 };
}

function getShortDateHeader(isoDate: string): string {
  return formatCutoffShortDate(isoDate).replace(' ', '-');
}

function closePopover(): void {
  if (activePopover && activePopover.parentNode) {
    activePopover.parentNode.removeChild(activePopover);
  }
  activePopover = null;
  if (docClickCleanup) {
    docClickCleanup();
    docClickCleanup = null;
  }
}

export function cleanupAttendanceMatrix(): void {
  closePopover();
  if (abortCtrl) { abortCtrl.abort(); abortCtrl = null; }
  if (searchTimer) { clearTimeout(searchTimer); searchTimer = null; }
}

function resolveActiveDate(data: AttendanceMatrixDTO): string {
  if (data.dates.includes(mxState.activeDate)) return mxState.activeDate;
  const today = getCurrentWibIsoDate();
  if (data.dates.includes(today)) return today;
  return data.to || data.dates[data.dates.length - 1] || '';
}

function computeActiveDayKpis(data: AttendanceMatrixDTO, activeDate: string): {
  totalEmployees: number;
  hadir: number;
  terlambat: number;
  tidakHadir: number;
  belumDiinput: number;
} {
  let hadir = 0;
  let terlambat = 0;
  let tidakHadir = 0;
  let belumDiinput = 0;
  for (const r of data.rows) {
    const cell = r.cells[activeDate];
    if (!cell) {
      belumDiinput += 1;
      continue;
    }
    if (cell.status === 'HADIR' || cell.status === 'PULANG_AWAL') hadir += 1;
    else if (cell.status === 'TERLAMBAT' || cell.status === 'KESIANGAN') {
      hadir += 1;
      terlambat += 1;
    } else if (cell.status === 'ALPHA' || cell.status === 'SAKIT' || cell.status === 'IZIN' || cell.status === 'CUTI') {
      tidakHadir += 1;
    }
    // OFF and LIBUR do NOT count as Alpha or tidak hadir.
  }
  return {
    totalEmployees: data.rows.length,
    hadir,
    terlambat,
    tidakHadir,
    belumDiinput,
  };
}

function renderKpiStripHtml(): string {
  const data = mxState.data;
  if (!data) return '';
  const actDate = resolveActiveDate(data);
  const kpi = computeActiveDayKpis(data, actDate);
  const dayLabel = formatCutoffShortDate(actDate);
  return `<div class="mx-kpi-grid" id="mx-kpi-grid">
    <div class="mx-kpi"><span class="mx-kpi-label">Total Karyawan</span><div class="mx-kpi-val">${kpi.totalEmployees}</div></div>
    <div class="mx-kpi"><span class="mx-kpi-label">Hadir (${esc(dayLabel)})</span><div class="mx-kpi-val" style="color:var(--ok-text)">${kpi.hadir}</div></div>
    <div class="mx-kpi"><span class="mx-kpi-label">Terlambat / Kesiangan</span><div class="mx-kpi-val" style="color:var(--warn-text)">${kpi.terlambat}</div></div>
    <div class="mx-kpi"><span class="mx-kpi-label">Tidak Hadir (A/S/I/C)</span><div class="mx-kpi-val" style="color:var(--err-text)">${kpi.tidakHadir}</div></div>
    <div class="mx-kpi"><span class="mx-kpi-label">Belum Diinput</span><div class="mx-kpi-val">${kpi.belumDiinput}</div></div>
  </div>`;
}

function renderRowHtml(r: MatrixEmployeeRowDTO, dates: string[], holidaySet: Set<string>): string {
  const totals = computeMatrixRowTotals(r.cells);
  const checked = mxState.selectedIds.has(r.id);
  const dayCells = dates
    .map((iso) => {
      const isHol = holidaySet.has(iso);
      const cell = r.cells[iso];
      const meta = cell ? ATTENDANCE_STATUS_META[cell.status] : null;
      const cls = `mx-cell-btn${meta ? ' ' + meta.cellClass : ''}${!meta && isHol ? ' mx-is-holiday' : ''}`;
      const title = cell
        ? `${r.fullName} · ${iso}: ${meta?.label || cell.status}${cell.lateMinutes ? ` (+${cell.lateMinutes}m)` : ''}${cell.notes ? ` · ${cell.notes}` : ''}`
        : `${r.fullName} · ${iso}: Belum diinput (klik untuk isi)`;
      return `<td><button type="button" class="${cls}" data-mx-cell="${esc(r.id)}|${esc(iso)}" title="${esc(title)}">${meta ? esc(meta.code) : ''}</button></td>`;
    })
    .join('');

  return `<tr data-mx-row="${esc(r.id)}">
    <td class="mx-sticky mx-col-chk"><input type="checkbox" data-mx-chk="${esc(r.id)}"${checked ? ' checked' : ''} aria-label="Pilih ${esc(r.fullName)}" /></td>
    <td class="mx-sticky mx-col-id mono" style="font-size:11.5px">${esc(r.employeeId)}</td>
    <td class="mx-sticky mx-col-pic"><button type="button" class="mx-pic-btn" data-mx-hist="${esc(r.id)}" title="Lihat riwayat ${esc(r.fullName)}">${esc(r.fullName)}</button></td>
    <td class="mx-sticky mx-col-regu" style="font-weight:700">${esc(r.team)}</td>
    <td class="mx-sticky mx-col-job"><div class="mx-ellipsis" title="${esc(r.position)}">${esc(r.position || '-')}</div></td>
    <td class="mx-sticky mx-col-site"><div class="mx-ellipsis" title="${esc(r.site)}">${esc(r.site || '-')}</div></td>
    ${dayCells}
    <td class="mx-recap-td" data-rc="${esc(r.id)}|H">${totals.H}</td>
    <td class="mx-recap-td" data-rc="${esc(r.id)}|TK">${totals.T + totals.K}</td>
    <td class="mx-recap-td" data-rc="${esc(r.id)}|S">${totals.S}</td>
    <td class="mx-recap-td" data-rc="${esc(r.id)}|I">${totals.I}</td>
    <td class="mx-recap-td" data-rc="${esc(r.id)}|C">${totals.C}</td>
    <td class="mx-recap-td" data-rc="${esc(r.id)}|A">${totals.A}</td>
    <td class="mx-recap-td" data-rc="${esc(r.id)}|PA">${totals.PA}</td>
    <td class="mx-recap-td" data-rc="${esc(r.id)}|OFF">${totals.OFF + totals.L}</td>
  </tr>`;
}

export interface MatrixHostCallbacks {
  onOpenHistory: (employeePk: string) => void;
  onOpenModal: (html: string, wide?: boolean) => HTMLElement;
  onCloseModal: () => void;
}

export function mountAttendanceMatrix(
  container: HTMLElement,
  callbacks: MatrixHostCallbacks,
  silent = false
): void {
  if (silent && activePopover) return;
  if (!silent) closePopover();
  if (abortCtrl) abortCtrl.abort();
  const ctrl = new AbortController();
  abortCtrl = ctrl;

  if (!silent) {
    mxState.loading = true;
    mxState.errorMsg = '';
    renderMatrixView(container, callbacks);
  }

  void fetchAttendanceMatrix(
    {
      month: mxState.month,
      team: mxState.team,
      job: mxState.job,
      site: mxState.site,
      q: mxState.q,
      sortBy: mxState.sortBy,
      sortDir: mxState.sortDir,
    },
    ctrl.signal
  )
    .then((data) => {
      mxState.data = data;
      mxState.loading = false;
      mxState.errorMsg = '';
      mxState.activeDate = resolveActiveDate(data);
      const visibleIds = new Set(data.rows.map((r) => r.id));
      for (const id of Array.from(mxState.selectedIds)) {
        if (!visibleIds.has(id)) mxState.selectedIds.delete(id);
      }
      renderMatrixView(container, callbacks);
    })
    .catch((err: any) => {
      if (err?.name === 'AbortError') return;
      mxState.loading = false;
      mxState.errorMsg = err?.message || 'Gagal memuat tabel absensi bulanan.';
      renderMatrixView(container, callbacks);
    });
}

function renderMatrixView(container: HTMLElement, callbacks: MatrixHostCallbacks): void {
  const prevScrollEl = container.querySelector('.mx-scroll') as HTMLElement | null;
  const prevScrollLeft = prevScrollEl ? prevScrollEl.scrollLeft : 0;
  const prevScrollTop = prevScrollEl ? prevScrollEl.scrollTop : 0;

  const data = mxState.data;
  const bounds = getCutoffPeriodBounds(mxState.month);
  const dates = data?.dates?.length ? data.dates : bounds.dates;
  const periodLabel = data?.periodLabel || bounds.label;
  const rangeLabel = data ? formatCutoffRangeId(data.from, data.to) : bounds.rangeLabel;
  const actDate = data ? resolveActiveDate(data) : dates[dates.length - 1] || '';

  const holidayMap = new Map<string, string>();
  if (data) for (const h of data.holidays) holidayMap.set(h.holidayDate, h.description);
  const holidaySet = new Set(holidayMap.keys());
  const allChecked = Boolean(data && data.rows.length > 0 && data.rows.every((r) => mxState.selectedIds.has(r.id)));

  const jobOpts = (data?.filterOptions.jobs || [])
    .map((j) => `<option value="${esc(j)}"${mxState.job === j ? ' selected' : ''}>${esc(j)}</option>`)
    .join('');
  const siteOpts = (data?.filterOptions.sites || [])
    .map((s) => `<option value="${esc(s)}"${mxState.site === s ? ' selected' : ''}>${esc(s)}</option>`)
    .join('');

  const lockBadge = data?.isLocked
    ? `<span class="ot-status-badge ot-status-warn" title="Ditutup oleh ${esc(data.lockInfo?.lockedBy || 'Super Admin')}">Periode Ditutup</span>`
    : `<span class="ot-status-badge ot-status-ok">Periode Terbuka</span>`;

  const lockMeta = data?.isLocked && data.lockInfo?.lockedBy
    ? `<span style="font-size:11.5px;color:var(--text-subtle)">Ditutup oleh <strong>${esc(data.lockInfo.lockedBy)}</strong>${data.lockInfo.lockedAt ? ` (${esc(new Date(data.lockInfo.lockedAt).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' }))} WIB)` : ''}</span>`
    : '';

  container.innerHTML = `
    <div class="ot-panel ot-no-print" style="display:flex;flex-direction:column;gap:12px">
      <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:10px">
        <div class="mx-month-nav" style="flex-wrap:wrap">
          <button type="button" class="ot-btn ot-btn-sm" id="mx-prev-mo" title="Periode cut-off sebelumnya">‹ Sebelumnya</button>
          <input type="month" class="ot-input" id="mx-month" value="${esc(mxState.month)}" style="width:155px;height:32px" title="Pilih bulan periode cut-off (21–20)" />
          <button type="button" class="ot-btn ot-btn-sm" id="mx-next-mo" title="Periode cut-off berikutnya">Berikutnya ›</button>
          <span class="ot-status-badge ot-status-info">Cut-Off ${esc(periodLabel)}: ${esc(rangeLabel)}</span>
          ${lockBadge}
          ${lockMeta}
        </div>
        <div class="ot-btn-group">
          <button type="button" class="ot-btn ot-btn-sm${data?.isLocked ? '' : ' ot-btn-danger'}" id="mx-lock-toggle-btn">${data?.isLocked ? 'Buka Kunci Periode' : 'Tutup Periode'}</button>
          <button type="button" class="ot-btn ot-btn-sm ot-btn-primary" id="mx-bulk-btn"${data?.isLocked ? ' disabled' : ''}>Isi Massal${mxState.selectedIds.size ? ` (${mxState.selectedIds.size})` : ''}</button>
          <button type="button" class="ot-btn ot-btn-sm" id="mx-xlsx-btn">Export Excel</button>
          <button type="button" class="ot-btn ot-btn-sm" id="mx-csv-btn">Export CSV</button>
          <button type="button" class="ot-btn ot-btn-sm" id="mx-print-btn">Print</button>
        </div>
      </div>

      <div class="ot-toolbar">
        <div class="ot-field grow"><label>Cari Nama / No Employee</label><input type="search" class="ot-input" id="mx-q" value="${esc(mxState.q)}" placeholder="Ketik nama atau ID karyawan…" /></div>
        <div class="ot-field compact"><label>Regu</label><select class="ot-select" id="mx-team">
          <option value="ALL"${mxState.team === 'ALL' ? ' selected' : ''}>Semua Regu</option>
          ${OVERTIME_TEAMS.map((t) => `<option value="${t}"${mxState.team === t ? ' selected' : ''}>Regu ${t}</option>`).join('')}
        </select></div>
        <div class="ot-field compact"><label>Job</label><select class="ot-select" id="mx-job"><option value="ALL">Semua Job</option>${jobOpts}</select></div>
        <div class="ot-field compact"><label>Site</label><select class="ot-select" id="mx-site"><option value="ALL">Semua Site</option>${siteOpts}</select></div>
        <div class="ot-field compact"><label>Urutkan</label><select class="ot-select" id="mx-sort">
          <option value="name:asc"${mxState.sortBy === 'name' && mxState.sortDir === 'asc' ? ' selected' : ''}>Nama (A–Z)</option>
          <option value="name:desc"${mxState.sortBy === 'name' && mxState.sortDir === 'desc' ? ' selected' : ''}>Nama (Z–A)</option>
          <option value="id:asc"${mxState.sortBy === 'id' ? ' selected' : ''}>No Employee</option>
          <option value="team:asc"${mxState.sortBy === 'team' ? ' selected' : ''}>Regu</option>
          <option value="site:asc"${mxState.sortBy === 'site' ? ' selected' : ''}>Site</option>
        </select></div>
        <div class="ot-field compact"><label>Ringkasan Tanggal</label><select class="ot-select" id="mx-active-date">
          ${dates.map((iso) => `<option value="${esc(iso)}"${iso === actDate ? ' selected' : ''}>${esc(formatCutoffShortDate(iso))}</option>`).join('')}
        </select></div>
      </div>
    </div>

    ${renderKpiStripHtml()}

    <div class="ot-panel" style="padding:12px">
      ${
        mxState.loading
          ? `<div class="ot-skeleton" style="height:260px"></div>`
          : mxState.errorMsg
            ? `<div class="ot-state-box is-error"><h3>Gagal Memuat Matriks Absensi</h3><p>${esc(mxState.errorMsg)}</p><div style="margin-top:10px"><button type="button" class="ot-btn ot-btn-sm" id="mx-retry">Coba Lagi</button></div></div>`
            : !data || !data.rows.length
              ? `<div class="ot-state-box"><h3>Belum Ada Karyawan Sesuai Filter</h3><p>Pastikan Master Employee sudah diisi di menu Lemburan Inventory atau ubah filter.</p></div>`
              : `
        <div style="margin-bottom:8px;font-size:12px;color:var(--text-subtle);display:flex;justify-content:space-between;flex-wrap:wrap;gap:6px">
          <span><strong>Absensi Cut-Off ${esc(periodLabel)} (${esc(rangeLabel)})</strong> · ${data.isLocked ? 'Periode telah ditutup (read-only). Buka kunci dengan alasan untuk mengoreksi.' : 'Klik sel tanggal untuk mengisi atau mengubah status secara langsung.'}</span>
          <span>Klik nama karyawan untuk melihat riwayat absensi, lembur & SP.</span>
        </div>
        <div class="mx-scroll">
          <table class="mx-table">
            <thead>
              <tr>
                <th class="mx-sticky mx-col-chk"><input type="checkbox" id="mx-chk-all"${allChecked ? ' checked' : ''} aria-label="Pilih semua karyawan" /></th>
                <th class="mx-sticky mx-col-id">NO EMPLOYEE</th>
                <th class="mx-sticky mx-col-pic">PIC INVENTORY</th>
                <th class="mx-sticky mx-col-regu">REGU</th>
                <th class="mx-sticky mx-col-job">JOB</th>
                <th class="mx-sticky mx-col-site">SITE</th>
                ${dates
                  .map((iso) => {
                    const dow = getDowLabel(iso);
                    const holDesc = holidayMap.get(iso);
                    const cls = [
                      dow.isWeekend ? 'mx-is-weekend' : '',
                      holDesc ? 'mx-is-holiday' : '',
                      iso === actDate ? 'mx-is-active-day' : '',
                    ].filter(Boolean).join(' ');
                    return `<th class="${cls}" title="${esc(holDesc ? `${iso} — ${holDesc}` : iso)}" data-mx-th-date="${esc(iso)}" style="cursor:pointer">${esc(getShortDateHeader(iso))}<span class="mx-day-dow">${esc(dow.label)}</span></th>`;
                  })
                  .join('')}
                <th class="mx-recap-th" title="Total Hadir">H</th>
                <th class="mx-recap-th" title="Total Terlambat + Kesiangan">T/K</th>
                <th class="mx-recap-th" title="Total Sakit">S</th>
                <th class="mx-recap-th" title="Total Izin">I</th>
                <th class="mx-recap-th" title="Total Cuti">C</th>
                <th class="mx-recap-th" title="Total Alpha">A</th>
                <th class="mx-recap-th" title="Total Pulang Awal">PA</th>
                <th class="mx-recap-th" title="Total OFF + Libur Nasional">OFF</th>
              </tr>
            </thead>
            <tbody>
              ${data.rows.map((r) => renderRowHtml(r, dates, holidaySet)).join('')}
            </tbody>
          </table>
        </div>
        <div class="mx-legend ot-no-print">
          ${ATTENDANCE_STATUSES.map((st) => {
            const m = ATTENDANCE_STATUS_META[st];
            return `<span class="mx-legend-item ${m.cellClass}">${esc(m.code)} = ${esc(m.label)}</span>`;
          }).join('')}
        </div>`
      }
    </div>
  `;

  bindMatrixEvents(container, callbacks);
  if (prevScrollLeft || prevScrollTop) {
    const nextScrollEl = container.querySelector('.mx-scroll') as HTMLElement | null;
    if (nextScrollEl) {
      nextScrollEl.scrollLeft = prevScrollLeft;
      nextScrollEl.scrollTop = prevScrollTop;
    }
  }
}

function updateRowRecapAndKpis(container: HTMLElement, row: MatrixEmployeeRowDTO): void {
  const totals = computeMatrixRowTotals(row.cells);
  const setText = (key: string, val: number) => {
    const el = container.querySelector(`[data-rc="${row.id}|${key}"]`);
    if (el) el.textContent = String(val);
  };
  setText('H', totals.H);
  setText('TK', totals.T + totals.K);
  setText('S', totals.S);
  setText('I', totals.I);
  setText('C', totals.C);
  setText('A', totals.A);
  setText('PA', totals.PA);
  setText('OFF', totals.OFF + totals.L);

  const kpiWrap = container.querySelector('#mx-kpi-grid');
  if (kpiWrap) kpiWrap.outerHTML = renderKpiStripHtml();
}

function openCellPopover(
  anchorBtn: HTMLButtonElement,
  row: MatrixEmployeeRowDTO,
  isoDate: string,
  container: HTMLElement,
  callbacks: MatrixHostCallbacks
): void {
  closePopover();
  const data = mxState.data;
  if (!data) return;
  if (data.isLocked) {
    showToast(`Periode cut-off ${data.periodLabel} (${formatCutoffRangeId(data.from, data.to)}) sudah ditutup. Klik "Buka Kunci Periode" dengan alasan untuk koreksi.`, 'warn');
    return;
  }

  const existing = row.cells[isoDate] || null;
  const pop = document.createElement('div');
  pop.className = 'mx-popover';
  pop.innerHTML = `
    <div class="mx-popover-head">
      <strong>${esc(row.fullName)}</strong>
      ${esc(row.employeeId)} · ${esc(formatCutoffShortDate(isoDate))} (${esc(getDowLabel(isoDate).label)})${existing ? ` · Saat ini: <b>${esc(existing.code)}</b>` : ''}
    </div>
    <div class="mx-popover-grid">
      ${ATTENDANCE_STATUSES.map((st) => {
        const m = ATTENDANCE_STATUS_META[st];
        return `<button type="button" class="mx-pick-btn ${m.cellClass}" data-pick-st="${st}"><span class="mx-pick-code">${esc(m.code)}</span><span>${esc(m.label)}</span></button>`;
      }).join('')}
      <button type="button" class="mx-pick-btn mx-pick-clear" data-pick-st="__CLEAR__">Kosongkan Status</button>
    </div>
  `;

  document.body.appendChild(pop);
  activePopover = pop;

  const rect = anchorBtn.getBoundingClientRect();
  const popW = 248;
  const popH = 260;
  let left = rect.left;
  let top = rect.bottom + 4;
  if (left + popW > window.innerWidth - 8) left = Math.max(8, window.innerWidth - popW - 8);
  if (top + popH > window.innerHeight - 8) top = Math.max(8, rect.top - popH - 4);
  pop.style.left = `${left}px`;
  pop.style.top = `${top}px`;

  pop.querySelectorAll('[data-pick-st]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const pickedRaw = btn.getAttribute('data-pick-st') || '';
      const nextStatus: AttendanceStatus | null = pickedRaw === '__CLEAR__' ? null : (pickedRaw as AttendanceStatus);
      closePopover();

      const prevCell = row.cells[isoDate] ? { ...row.cells[isoDate] } : null;
      anchorBtn.classList.add('saving');
      if (nextStatus === null) {
        delete row.cells[isoDate];
        anchorBtn.className = 'mx-cell-btn saving';
        anchorBtn.textContent = '';
      } else {
        const meta = ATTENDANCE_STATUS_META[nextStatus];
        row.cells[isoDate] = {
          id: prevCell?.id || 'pending',
          status: nextStatus,
          code: meta.code,
          checkInTime: prevCell?.checkInTime || null,
          checkOutTime: prevCell?.checkOutTime || null,
          lateMinutes: prevCell?.lateMinutes || 0,
          notes: prevCell?.notes || '',
        };
        anchorBtn.className = `mx-cell-btn ${meta.cellClass} saving`;
        anchorBtn.textContent = meta.code;
      }
      updateRowRecapAndKpis(container, row);

      try {
        const res = await setAttendanceCell({
          employeePk: row.id,
          attendanceDate: isoDate,
          status: nextStatus,
        });
        if (res.cleared || !res.cell) delete row.cells[isoDate];
        else row.cells[isoDate] = res.cell;
        anchorBtn.classList.remove('saving');
        updateRowRecapAndKpis(container, row);
      } catch (err: any) {
        if (prevCell) {
          row.cells[isoDate] = prevCell;
          const pm = ATTENDANCE_STATUS_META[prevCell.status];
          anchorBtn.className = `mx-cell-btn ${pm.cellClass}`;
          anchorBtn.textContent = pm.code;
        } else {
          delete row.cells[isoDate];
          anchorBtn.className = 'mx-cell-btn';
          anchorBtn.textContent = '';
        }
        updateRowRecapAndKpis(container, row);
        showToast(err?.message || 'Gagal menyimpan status absensi.', 'err');
      }
    });
  });

  const onOutside = (ev: MouseEvent) => {
    const t = ev.target as Node;
    if (activePopover && !activePopover.contains(t) && t !== anchorBtn) closePopover();
  };
  const onKey = (ev: KeyboardEvent) => {
    if (ev.key === 'Escape') closePopover();
  };
  setTimeout(() => {
    document.addEventListener('click', onOutside);
    document.addEventListener('keydown', onKey);
  }, 0);
  docClickCleanup = () => {
    document.removeEventListener('click', onOutside);
    document.removeEventListener('keydown', onKey);
  };
}

function openBulkFillModal(container: HTMLElement, callbacks: MatrixHostCallbacks): void {
  const data = mxState.data;
  if (!data || !data.rows.length) {
    showToast('Tidak ada karyawan untuk diisi massal.', 'warn');
    return;
  }
  if (data.isLocked) {
    showToast(`Periode cut-off ${data.periodLabel} sudah ditutup.`, 'warn');
    return;
  }
  const hasSelected = mxState.selectedIds.size > 0;
  const defIso = resolveActiveDate(data);

  const mounted = mountInlineContainer({
    anchor: container.querySelector('.mx-toolbar') || container,
    fallbackContainer: container,
    groupScope: container,
    panelKey: 'mx-bulk-fill-inline',
    mode: 'block',
    toggleIfOpen: true,
  });
  if (!mounted) return;
  const modal = mounted.panel;
  const closeInline = mounted.close;
  modal.innerHTML =
    `<div class="app-inline-head"><div><h4 class="app-inline-title">Isi Massal Absensi — Cut-Off ${esc(data.periodLabel)}</h4><p class="app-inline-sub">Rentang periode aktif: <strong>${esc(formatCutoffRangeId(data.from, data.to))}</strong></p></div><button type="button" class="ot-btn ot-btn-sm" data-ot-close>Tutup</button></div>
     <form id="mx-bulk-form">
       <div class="ot-form-grid-2">
         <div class="ot-field"><label>Target Karyawan</label><select class="ot-select" id="mx-bf-scope">
           ${hasSelected ? `<option value="selected">Karyawan Tercentang (${mxState.selectedIds.size} orang)</option>` : ''}
           <option value="filtered">Semua Karyawan Sesuai Filter Aktif (${data.rows.length} orang)</option>
         </select></div>
         <div class="ot-field"><label>Status yang Diterapkan</label><select class="ot-select" id="mx-bf-status">
           ${ATTENDANCE_STATUSES.map((st) => `<option value="${st}">${esc(ATTENDANCE_STATUS_META[st].code)} — ${esc(ATTENDANCE_STATUS_META[st].label)}</option>`).join('')}
           <option value="__CLEAR__">Kosongkan Status</option>
         </select></div>
       </div>
       <div class="ot-form-grid-2" style="margin-top:8px">
         <div class="ot-field"><label>Dari Tanggal</label><input type="date" class="ot-input" id="mx-bf-from" min="${esc(data.from)}" max="${esc(data.to)}" value="${esc(defIso)}" required /></div>
         <div class="ot-field"><label>Sampai Tanggal</label><input type="date" class="ot-input" id="mx-bf-to" min="${esc(data.from)}" max="${esc(data.to)}" value="${esc(defIso)}" required /></div>
       </div>
       <label style="display:flex;align-items:center;gap:8px;font-size:13px;cursor:pointer;margin-top:10px">
         <input type="checkbox" id="mx-bf-overwrite" />
         <span>Timpa sel yang <strong>sudah memiliki status</strong> (kosongkan agar hanya mengisi sel kosong)</span>
       </label>
       <div class="ot-field" style="margin-top:8px"><label>Alasan / Catatan (Opsional)</label><input class="ot-input" id="mx-bf-reason" placeholder="Mis. Jadwal OFF Regu C" /></div>
       <div class="app-inline-actions"><button type="button" class="ot-btn" data-ot-close>Batal</button><button type="submit" class="ot-btn ot-btn-primary" id="mx-bf-submit">Terapkan Massal</button></div>
     </form>`;

  modal.querySelectorAll('[data-ot-close]').forEach((b) => b.addEventListener('click', () => closeInline()));
  setTimeout(() => (modal.querySelector('#mx-bf-status') as HTMLElement | null)?.focus(), 20);

  modal.querySelector('#mx-bulk-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const scope = (modal.querySelector('#mx-bf-scope') as HTMLSelectElement).value;
    const fromIso = (modal.querySelector('#mx-bf-from') as HTMLInputElement).value;
    const toIso = (modal.querySelector('#mx-bf-to') as HTMLInputElement).value;
    const stRaw = (modal.querySelector('#mx-bf-status') as HTMLSelectElement).value;
    const overwriteExisting = (modal.querySelector('#mx-bf-overwrite') as HTMLInputElement).checked;
    const reason = (modal.querySelector('#mx-bf-reason') as HTMLInputElement).value.trim();

    if (!fromIso || !toIso || fromIso > toIso) {
      showToast('Rentang tanggal tidak valid.', 'warn');
      return;
    }
    const dates: string[] = [];
    const start = new Date(`${fromIso}T00:00:00Z`);
    const end = new Date(`${toIso}T00:00:00Z`);
    for (let dt = new Date(start); dt <= end && dates.length < 31; dt.setUTCDate(dt.getUTCDate() + 1)) {
      dates.push(dt.toISOString().slice(0, 10));
    }
    const targetIds = scope === 'selected' ? Array.from(mxState.selectedIds) : data.rows.map((r) => r.id);
    await confirmActionModal({
      title: 'Konfirmasi Isi Massal Absensi',
      message: `Terapkan status ${stRaw === '__CLEAR__' ? 'KOSONG' : stRaw} untuk ${targetIds.length} karyawan pada ${dates.length} tanggal?`,
      impact: overwriteExisting
        ? 'PERINGATAN: Status absensi yang sudah ada akan ditimpa. Riwayat perubahan tercatat di Audit Log.'
        : 'Sel yang sudah terisi tidak akan diubah; hanya sel kosong yang akan diisi.',
      impactTone: overwriteExisting ? 'warn' : 'info',
      confirmLabel: 'Terapkan Massal',
      onConfirm: async () => {
        const res = await bulkSetAttendance({
          employeePks: targetIds,
          dates,
          status: stRaw === '__CLEAR__' ? null : (stRaw as AttendanceStatus),
          overwriteExisting,
          reason,
        });
        closeInline();
        showToast(`Input massal selesai: ${res.updatedCount} disimpan, ${res.skippedCount} dilewati.`, 'ok');
        mountAttendanceMatrix(container, callbacks, true);
      },
    });
  });
}

function buildMatrixExportAoA(data: AttendanceMatrixDTO): Array<Array<string | number>> {
  const header = [
    'NO EMPLOYEE', 'PIC INVENTORY', 'REGU', 'JOB', 'SITE',
    ...data.dates.map((iso) => formatCutoffShortDate(iso)),
    'H', 'T/K', 'S', 'I', 'C', 'A', 'PA', 'OFF/L',
  ];
  const rows: Array<Array<string | number>> = [
    [`Periode Cut-Off: ${data.periodLabel} (${formatCutoffRangeId(data.from, data.to)})`],
    header,
  ];
  for (const r of data.rows) {
    const totals = computeMatrixRowTotals(r.cells);
    rows.push([
      r.employeeId, r.fullName, r.team, r.position, r.site,
      ...data.dates.map((iso) => r.cells[iso]?.code || ''),
      totals.H, totals.T + totals.K, totals.S, totals.I, totals.C, totals.A, totals.PA, totals.OFF + totals.L,
    ]);
  }
  return rows;
}

function bindMatrixEvents(container: HTMLElement, callbacks: MatrixHostCallbacks): void {
  container.querySelector('#mx-retry')?.addEventListener('click', () => mountAttendanceMatrix(container, callbacks));
  container.querySelector('#mx-prev-mo')?.addEventListener('click', () => {
    mxState.month = shiftYearMonth(mxState.month, -1);
    mountAttendanceMatrix(container, callbacks);
  });
  container.querySelector('#mx-next-mo')?.addEventListener('click', () => {
    mxState.month = shiftYearMonth(mxState.month, 1);
    mountAttendanceMatrix(container, callbacks);
  });
  container.querySelector('#mx-month')?.addEventListener('change', (e) => {
    const val = (e.target as HTMLInputElement).value;
    if (/^\d{4}-\d{2}$/.test(val)) {
      mxState.month = val;
      mountAttendanceMatrix(container, callbacks);
    }
  });
  container.querySelector('#mx-team')?.addEventListener('change', (e) => {
    mxState.team = (e.target as HTMLSelectElement).value;
    mountAttendanceMatrix(container, callbacks);
  });
  container.querySelector('#mx-job')?.addEventListener('change', (e) => {
    mxState.job = (e.target as HTMLSelectElement).value;
    mountAttendanceMatrix(container, callbacks);
  });
  container.querySelector('#mx-site')?.addEventListener('change', (e) => {
    mxState.site = (e.target as HTMLSelectElement).value;
    mountAttendanceMatrix(container, callbacks);
  });
  container.querySelector('#mx-sort')?.addEventListener('change', (e) => {
    const [by, dir] = (e.target as HTMLSelectElement).value.split(':');
    mxState.sortBy = by as MatrixState['sortBy'];
    mxState.sortDir = (dir === 'desc' ? 'desc' : 'asc');
    mountAttendanceMatrix(container, callbacks);
  });
  container.querySelector('#mx-active-date')?.addEventListener('change', (e) => {
    mxState.activeDate = (e.target as HTMLSelectElement).value;
    renderMatrixView(container, callbacks);
  });
  container.querySelector('#mx-q')?.addEventListener('input', (e) => {
    mxState.q = (e.target as HTMLInputElement).value.trim();
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => mountAttendanceMatrix(container, callbacks), 300);
  });
  container.querySelectorAll('[data-mx-th-date]').forEach((th) => {
    th.addEventListener('click', () => {
      mxState.activeDate = th.getAttribute('data-mx-th-date') || mxState.activeDate;
      renderMatrixView(container, callbacks);
    });
  });

  // Closing Periode / Buka Kunci langsung dari Matrix Attendance
  container.querySelector('#mx-lock-toggle-btn')?.addEventListener('click', () => {
    const data = mxState.data;
    if (!data) return;
    const rangeTxt = formatCutoffRangeId(data.from, data.to);
    if (!data.isLocked) {
      void confirmActionModal({
        title: `Tutup Periode Cut-Off ${data.periodLabel}`,
        message: `Tutup periode cut-off ${data.periodLabel} (${rangeTxt})?`,
        impact: 'Setelah ditutup, data absensi & lembur di rentang tanggal tersebut tidak dapat diubah tanpa membuka kunci kembali dengan alasan tercatat.',
        impactTone: 'warn',
        confirmLabel: 'Tutup Periode',
        onConfirm: async () => {
          await toggleWorkforcePeriodLock(data.month, true);
          showToast(`Periode cut-off ${data.periodLabel} ditutup.`, 'ok');
          mountAttendanceMatrix(container, callbacks, true);
        },
      });
    } else {
      openInlineFormPanel({
        anchor: container.querySelector('#mx-lock-toggle-btn') as HTMLElement | null,
        fallbackContainer: container,
        groupScope: container,
        panelKey: 'mx-unlock-period-' + data.month,
        mode: 'block',
        tone: 'warn',
        title: `Buka Kembali Periode Cut-Off ${data.periodLabel}`,
        subtitle: `Rentang: ${rangeTxt}`,
        impact: 'Membuka kunci mengizinkan koreksi absensi/lembur pada periode ini. Identitas Super Admin dan alasan tercatat di Audit Log.',
        impactTone: 'warn',
        fieldLabel: 'Alasan Membuka Kembali Periode (min. 3 karakter)',
        fieldType: 'textarea',
        placeholder: 'Contoh: Koreksi status sakit karyawan yang surat dokternya baru diterima…',
        required: true,
        minLength: 3,
        maxLength: 500,
        confirmLabel: 'Buka Kunci Periode',
        onSubmit: async (reason) => {
          await toggleWorkforcePeriodLock(data.month, false, reason);
          showToast(`Periode cut-off ${data.periodLabel} dibuka kembali.`, 'ok');
          mountAttendanceMatrix(container, callbacks, true);
        },
      });
    }
  });

  container.querySelector('#mx-chk-all')?.addEventListener('change', (e) => {
    const checked = (e.target as HTMLInputElement).checked;
    if (mxState.data) {
      for (const r of mxState.data.rows) {
        if (checked) mxState.selectedIds.add(r.id);
        else mxState.selectedIds.delete(r.id);
      }
    }
    renderMatrixView(container, callbacks);
  });
  container.querySelectorAll('[data-mx-chk]').forEach((chk) => {
    chk.addEventListener('change', () => {
      const id = chk.getAttribute('data-mx-chk') || '';
      if ((chk as HTMLInputElement).checked) mxState.selectedIds.add(id);
      else mxState.selectedIds.delete(id);
      const bulkBtn = container.querySelector('#mx-bulk-btn');
      if (bulkBtn) bulkBtn.textContent = `Isi Massal${mxState.selectedIds.size ? ` (${mxState.selectedIds.size})` : ''}`;
    });
  });

  container.querySelectorAll('[data-mx-cell]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const [empId, isoDate] = (btn.getAttribute('data-mx-cell') || '').split('|');
      const row = mxState.data?.rows.find((r) => r.id === empId);
      if (row && isoDate) openCellPopover(btn as HTMLButtonElement, row, isoDate, container, callbacks);
    });
  });

  container.querySelectorAll('[data-mx-hist]').forEach((btn) => {
    btn.addEventListener('click', () => callbacks.onOpenHistory(btn.getAttribute('data-mx-hist') || ''));
  });

  container.querySelector('#mx-bulk-btn')?.addEventListener('click', () => openBulkFillModal(container, callbacks));
  container.querySelector('#mx-xlsx-btn')?.addEventListener('click', () => {
    if (!mxState.data || typeof window.XLSX === 'undefined') {
      showToast('Pustaka Excel (SheetJS) belum termuat.', 'err');
      return;
    }
    const wb = window.XLSX.utils.book_new();
    const ws = window.XLSX.utils.aoa_to_sheet(buildMatrixExportAoA(mxState.data));
    window.XLSX.utils.book_append_sheet(wb, ws, `CutOff-${mxState.data.month}`);
    window.XLSX.writeFile(wb, `Absensi-Matrix-CutOff-${mxState.data.month}.xlsx`);
    showToast(`Excel Cut-Off ${mxState.data.periodLabel} diunduh.`, 'ok');
  });
  container.querySelector('#mx-csv-btn')?.addEventListener('click', () => {
    if (!mxState.data) return;
    const csv = '\uFEFF' + buildMatrixExportAoA(mxState.data).map((row) => row.map(csvSafeCell).join(',')).join('\r\n');
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8;' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `Absensi-Matrix-CutOff-${mxState.data.month}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    showToast(`CSV Cut-Off ${mxState.data.periodLabel} diunduh.`, 'ok');
  });
  container.querySelector('#mx-print-btn')?.addEventListener('click', () => {
    document.body.classList.add('printing-overtime');
    const clean = () => {
      document.body.classList.remove('printing-overtime');
      window.removeEventListener('afterprint', clean);
    };
    window.addEventListener('afterprint', clean);
    window.print();
  });
}

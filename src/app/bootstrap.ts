import { startLiveWibClockTicker, syncLiveWibClockElements } from './core/auditTimestamp.ts';
import { computeWarehouseAnalysis } from './core/stockEngine.ts';
import {
  curData,
  defaultWhData,
  getWhMeta,
  hydrateWarehouseIfNeeded,
  loadRegistry,
  pullSharedWarehouseState,
  saveRegistry,
  whPrefix,
} from './core/warehouseRegistry.ts';
import { registerUiCacheClearer } from '../cloudBridge.ts';
import { closeCameraScanner } from './services/scannerService.ts';
import {
  ACTIVE_TAB_KEY,
  THEME_KEY,
  appState,
  registerAppRenderer,
  safeGet,
  safeGetRaw,
  sessionSetRaw,
} from './state/store.ts';
import { initAppAuthGate } from './ui/authGate.ts';
import { closeBulkTxModal } from './ui/bulkTxModal.ts';
import { renderChrome } from './ui/chrome.ts';
import {
  applyTheme,
  closeConfirm,
  closeDetailModal,
  closeMobileDrawer,
  closeTextModal,
  cycleTheme,
  showToast,
} from './ui/feedback.ts';
import {
  closeRoleModal,
  enforceRoleRouteGuard,
  getEffectiveRole,
  getSelectableWarehouses,
  openRoleModal,
} from './ui/rbac.ts';
import { todayISO } from './utils/format.ts';
import { renderDashboard } from './views/dashboardView.ts';
import { renderInbound } from './views/inboundView.ts';
import { renderAnalitik, renderCekData, renderSemuaGudang, renderStok } from './views/inventoryViews.ts';
import { renderKeluar } from './views/keluarView.ts';
import { renderMasuk } from './views/masukView.ts';

type ViewRenderer = (root: HTMLElement, d: any, an: any) => void;

const VIEW_RENDERERS: Record<string, ViewRenderer> = {
  dashboard: (root, d, an) => renderDashboard(root, d, an),
  masuk: (root, d) => renderMasuk(root, d),
  inbound: (root, d, an) => renderInbound(root, d, an),
  keluar: (root, d, an) => renderKeluar(root, d, an),
  stok: (root, d, an) => renderStok(root, d, an),
  semua: (root) => renderSemuaGudang(root),
  analitik: (root, d, an) => renderAnalitik(root, d, an),
  cek: (root, d, an) => renderCekData(root, d, an),
};

const LAZY_VIEW_LOADERS: Record<string, () => Promise<ViewRenderer>> = {
  defect: async () => {
    const m = await import('./views/defectExpireView.ts');
    return (root, d, an) => m.renderDefect(root, d, an);
  },
  expire: async () => {
    const m = await import('./views/defectExpireView.ts');
    return (root, d, an) => m.renderExpire(root, d, an);
  },
  pindah: async () => {
    const m = await import('./views/transferPindahView.ts');
    return (root, d, an) => m.renderPindah(root, d, an);
  },
  opname: async () => {
    const m = await import('./views/opnameView.ts');
    return (root, d, an) => m.renderOpname(root, d, an);
  },
  combinedcyclecount: async () => {
    const m = await import('./views/combinedCycleCountView.ts');
    return (root) => m.renderCombinedCycleCount(root);
  },
  cyclecount: async () => {
    const m = await import('./views/cycleCountView.ts');
    return (root, d, an) => m.renderCycleCount(root, d, an);
  },
  audit: async () => {
    const m = await import('./views/auditView.ts');
    return (root, d, an) => m.renderAuditTrail(root, d, an);
  },
  lemburan: async () => {
    const m = await import('./views/overtimeView.ts');
    return (root) => m.renderOvertimeView(root);
  },
  wf_dashboard: async () => {
    const m = await import('./views/workforceView.ts');
    return (root) => m.renderWorkforceSection(root, 'dashboard');
  },
  wf_absensi: async () => {
    const m = await import('./views/workforceView.ts');
    return (root) => m.renderWorkforceSection(root, 'absensi');
  },
  wf_sp: async () => {
    const m = await import('./views/workforceView.ts');
    return (root) => m.renderWorkforceSection(root, 'sp');
  },
  wf_laporan: async () => {
    const m = await import('./views/workforceView.ts');
    return (root) => m.renderWorkforceSection(root, 'laporan');
  },
  anc_connection: async () => {
    const m = await import('./views/anchantoView.ts');
    return (root) => m.renderAnchantoSection(root, 'connection');
  },
  anc_comparison: async () => {
    const m = await import('./views/anchantoView.ts');
    return (root) => m.renderAnchantoSection(root, 'comparison');
  },
  anc_history: async () => {
    const m = await import('./views/anchantoView.ts');
    return (root) => m.renderAnchantoSection(root, 'history');
  },
  anc_reports: async () => {
    const m = await import('./views/anchantoView.ts');
    return (root) => m.renderAnchantoSection(root, 'reports');
  },
  anc_settings: async () => {
    const m = await import('./views/anchantoView.ts');
    return (root) => m.renderAnchantoSection(root, 'settings');
  },
  gudang: async () => {
    const m = await import('./views/adminViews.ts');
    return (root) => m.renderKelolaGudang(root);
  },
  master: async () => {
    const m = await import('./views/adminViews.ts');
    return (root, d) => m.renderMasterImpor(root, d);
  },
  pengaturan: async () => {
    const m = await import('./views/adminViews.ts');
    return (root, d) => m.renderPengaturan(root, d);
  },
};

let cachedAnalysisKey = '';
let cachedAnalysisValue: any = null;
let activeRenderSeq = 0;

export function clearMemoizedAnalysis(): void {
  cachedAnalysisKey = '';
  cachedAnalysisValue = null;
}

registerUiCacheClearer(clearMemoizedAnalysis);

function getMemoizedAnalysis(d: any) {
  const wid = appState.W?.cur || '';
  const updatedRaw = safeGetRaw(whPrefix(wid) + 'updatedAt') || '';
  const key = [
    wid,
    appState.stokDataVersion,
    appState.sharedSyncState.revision,
    updatedRaw,
    todayISO(),
    d.cutoff || '',
    Number(d.min || 0),
    d.mode || 'mut',
    Number(d.cover || 0),
    Number(d.expMonths || 0),
    Array.isArray(d.master) ? d.master.length : 0,
    Array.isArray(d.lokasi) ? d.lokasi.length : 0,
    Array.isArray(d.opening) ? d.opening.length : 0,
    Array.isArray(d.allstock) ? d.allstock.length : 0,
    Array.isArray(d.masuk) ? d.masuk.length : 0,
    Array.isArray(d.keluar) ? d.keluar.length : 0,
    Array.isArray(d.pindah) ? d.pindah.length : 0,
    Array.isArray(d.defect) ? d.defect.length : 0,
    Array.isArray(d.batches) ? d.batches.length : 0,
    Array.isArray(d.cycleCounts) ? d.cycleCounts.length : 0,
  ].join('|');
  if (cachedAnalysisValue && cachedAnalysisKey === key) {
    return cachedAnalysisValue;
  }
  const computed = computeWarehouseAnalysis(d);
  cachedAnalysisKey = key;
  cachedAnalysisValue = computed;
  return computed;
}

export function renderApp(): void {
  const seq = ++activeRenderSeq;
  enforceRoleRouteGuard();
  sessionSetRaw(ACTIVE_TAB_KEY, appState.currentTab);
  const options = getSelectableWarehouses();
  if (options.length && !options.some((warehouse) => warehouse.id === appState.W.cur)) {
    appState.W.cur = options[0].id;
    saveRegistry();
  }
  const d = options.length ? curData() : defaultWhData();
  const an = getMemoizedAnalysis(d);
  renderChrome(an);

  const root = document.getElementById('view-root');
  if (!root) return;
  if (!options.length) {
    root.innerHTML =
      '<div class="empty-state"><h3>Gudang Stockkeeper belum tersedia</h3>' +
      '<p>Masuk dengan akun Stockkeeper yang sudah ditetapkan gudangnya. Jika sudah masuk, periksa penetapan gudang dengan Super Admin.</p></div>';
    return;
  }

  const tab = appState.currentTab;
  const renderer = VIEW_RENDERERS[tab];
  if (renderer) {
    renderer(root, d, an);
    syncLiveWibClockElements();
    return;
  }

  const lazyLoader = LAZY_VIEW_LOADERS[tab];
  if (lazyLoader) {
    void lazyLoader().then((loadedRenderer) => {
      VIEW_RENDERERS[tab] = loadedRenderer;
      if (seq !== activeRenderSeq || appState.currentTab !== tab) return;
      const latestRoot = document.getElementById('view-root');
      if (!latestRoot) return;
      const freshOptions = getSelectableWarehouses();
      const freshD = freshOptions.length ? curData() : defaultWhData();
      const freshAn = getMemoizedAnalysis(freshD);
      loadedRenderer(latestRoot, freshD, freshAn);
      syncLiveWibClockElements();
    }).catch((err) => {
      console.error('Lazy view load error:', err);
    });
  }
}

function captureInitialHtmlSnapshot(): void {
  try {
    const docClone = document.documentElement.cloneNode(true) as HTMLElement;
    docClone
      .querySelectorAll('script[src*="@vite"], script[src*="vite/client"], style[data-vite-dev-id]')
      .forEach((n) => {
        n.parentNode?.removeChild(n);
      });
    docClone.removeAttribute('data-theme');
    appState.initialHtmlSnapshot = '<!DOCTYPE html>\n' + docClone.outerHTML;
  } catch {
    appState.initialHtmlSnapshot = '';
  }
}

function bindGlobalControls(): void {
  document.getElementById('wh-switcher')?.addEventListener('change', (e) => {
    const role = getEffectiveRole();
    const val = (e.target as HTMLSelectElement).value;
    if (val === '__manage__' && role === 'super_admin') {
      appState.currentTab = 'gudang';
    } else if (getSelectableWarehouses().some((warehouse) => warehouse.id === val)) {
      appState.W.cur = val;
      appState.keluarEditId = '';
      appState.masukEditId = '';
      appState.masterEditIdx = null;
      appState.lokasiEditIdx = null;
      appState.stokPage = 1;
      appState.stokSkuPage = 1;
      appState.scanPref.lastLoc = '';
      appState.lastRapidKeluarId = '';
      saveRegistry();
      showToast('Beralih ke ' + getWhMeta(appState.W.cur).nama);
      void hydrateWarehouseIfNeeded(val);
    }
    renderApp();
  });

  document.getElementById('theme-toggle')?.addEventListener('click', cycleTheme);

  document.getElementById('cloud-sync-retry')?.addEventListener('click', () => {
    if (!appState.appAuthStatusCache.authenticated || !appState.sharedSyncState.pending) return;
    void pullSharedWarehouseState('manual');
  });

  document.getElementById('banner-backup-btn')?.addEventListener('click', () => {
    if (getEffectiveRole() === 'super_admin') {
      appState.settingsTab = 'master';
      appState.currentTab = 'pengaturan';
      renderApp();
    } else {
      openRoleModal('super_admin');
    }
  });

  document.getElementById('role-switch-btn')?.addEventListener('click', () => {
    void openRoleModal('');
  });
  document.getElementById('role-modal-close')?.addEventListener('click', closeRoleModal);
  document.getElementById('role-modal-cancel')?.addEventListener('click', closeRoleModal);
  document.getElementById('role-modal')?.addEventListener('click', function (e) {
    if (e.target === this) closeRoleModal();
  });

  document.getElementById('confirm-close')?.addEventListener('click', closeConfirm);
  document.getElementById('confirm-cancel')?.addEventListener('click', closeConfirm);
  document.getElementById('confirm-ok')?.addEventListener('click', () => {
    const fn = appState.confirmCb;
    closeConfirm();
    if (typeof fn === 'function') fn();
  });
  document.getElementById('confirm-modal')?.addEventListener('click', function (e) {
    if (e.target === this) closeConfirm();
  });

  document.getElementById('text-modal-close')?.addEventListener('click', closeTextModal);
  document.getElementById('text-modal-cancel')?.addEventListener('click', closeTextModal);
  document.getElementById('text-modal-action')?.addEventListener('click', () => {
    if (typeof appState.textModalActionCb === 'function') appState.textModalActionCb();
  });
  document.getElementById('text-modal')?.addEventListener('click', function (e) {
    if (e.target === this) closeTextModal();
  });

  document.getElementById('scan-modal-close')?.addEventListener('click', closeCameraScanner);
  document.getElementById('scan-modal-cancel')?.addEventListener('click', closeCameraScanner);
  document.getElementById('scan-modal')?.addEventListener('click', function (e) {
    if (e.target === this) closeCameraScanner();
  });

  document.getElementById('detail-modal-close')?.addEventListener('click', closeDetailModal);
  document.getElementById('detail-modal-cancel')?.addEventListener('click', closeDetailModal);
  document.getElementById('detail-modal')?.addEventListener('click', function (e) {
    if (e.target === this) closeDetailModal();
  });

  document.getElementById('drawer-close')?.addEventListener('click', closeMobileDrawer);
  document.getElementById('mobile-drawer')?.addEventListener('click', function (e) {
    if (e.target === this) closeMobileDrawer();
  });

  document.getElementById('bulk-tx-close')?.addEventListener('click', closeBulkTxModal);
  document.getElementById('bulk-tx-cancel')?.addEventListener('click', closeBulkTxModal);
  document.getElementById('bulk-tx-submit')?.addEventListener('click', () => {
    if (typeof appState.bulkTxSubmitCb === 'function') appState.bulkTxSubmitCb();
  });
  document.getElementById('bulk-tx-modal')?.addEventListener('click', function (e) {
    if (e.target === this) closeBulkTxModal();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeConfirm();
      closeTextModal();
      closeCameraScanner();
      closeDetailModal();
      closeMobileDrawer();
      closeRoleModal();
      closeBulkTxModal();
      return;
    }
    if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const tag = ((document.activeElement && document.activeElement.tagName) || '').toUpperCase();
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      const searchInp = document.querySelector<HTMLInputElement>('#view-root input[type="search"]');
      if (searchInp) {
        e.preventDefault();
        searchInp.focus();
        searchInp.select();
      }
    }
  });

  window.addEventListener('hashchange', () => {
    enforceRoleRouteGuard();
    renderApp();
  });
  window.addEventListener('popstate', () => {
    enforceRoleRouteGuard();
    renderApp();
  });
}

let booted = false;

export function bootWarehouseApp(): void {
  if (booted) return;
  booted = true;

  captureInitialHtmlSnapshot();
  appState.W = loadRegistry();
  registerAppRenderer(renderApp);
  bindGlobalControls();
  applyTheme(safeGet(THEME_KEY, 'auto'));

  try {
    renderApp();
  } catch (bootErr) {
    console.error(bootErr);
  }

  startLiveWibClockTicker();
  void initAppAuthGate(false);
}

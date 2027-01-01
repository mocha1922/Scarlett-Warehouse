import {
  formatLegacyOrWibTimestamp,
  formatWibDate,
  formatWibTime,
  getRecordCreator,
  getRecordTxTimestamp,
  getRecordUpdatedTimestamp,
  getRecordUpdater,
  isRecordDeleted,
  parseWibDateTimeToMs,
} from '../core/auditTimestamp.ts';
import { registerToastHandler, appState, ICONS, THEME_KEY, renderApp, safeGet, safeSet } from '../state/store.ts';
import { computeWarehouseAnalysis, findMasterByBarcode, findMasterBySku } from '../core/stockEngine.ts';
import {
  addSupplierToWarehouse,
  buildSuratJalanDetailHtml,
  getAllSuppliers,
  isDefaultSupplier,
  normalizeSupplierName,
  normalizeSuratJalanRecord,
  removeSupplierFromWarehouse,
} from '../core/suratJalan.ts';
import { curData, writeWarehouseData } from '../core/warehouseRegistry.ts';
import { esc, fmtNum, normBarcode, normSku } from '../utils/format.ts';
import { byId } from '../utils/dom.ts';

export function iconSvg(name: string, cls?: string) {
  var body = ICONS[name] || '';
  return '<svg class="' + (cls || 'svg-ico') + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + body + '</svg>';
}

export function openMobileDrawer() {
  var dr = byId('mobile-drawer');
  if (dr) dr.classList.add('open');
}

export function closeMobileDrawer() {
  var dr = byId('mobile-drawer');
  if (dr) dr.classList.remove('open');
}

export function showToast(msg: string, type?: string) {
  var wrap = byId('toast-wrap');
  if (!wrap) return;
  var el = document.createElement('div');
  el.className = 'toast-pill' + (type ? ' ' + type : '');
  el.setAttribute('role', type === 'err' || type === 'warn' ? 'alert' : 'status');
  el.textContent = msg;
  wrap.appendChild(el);
  var duration = type === 'err' || type === 'warn' ? 4600 : 3200;
  setTimeout(function () {
    if (el.parentNode) el.parentNode.removeChild(el);
  }, duration);
}

export function applyTheme(mode: unknown) {
  const theme = mode === 'light' || mode === 'dark'
    ? mode
    : (window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  document.documentElement.setAttribute('data-theme', theme);
  safeSet(THEME_KEY, theme);

  const label = byId('theme-label');
  const icon = byId('theme-icon');
  const toggle = byId('theme-toggle');
  if (label) label.textContent = theme === 'dark' ? 'Gelap' : 'Terang';
  if (icon) icon.innerHTML = iconSvg(theme === 'dark' ? 'moon' : 'sun');
  if (toggle) {
    const action = theme === 'dark' ? 'Ganti ke tema terang' : 'Ganti ke tema gelap';
    toggle.setAttribute('title', action);
    toggle.setAttribute('aria-label', action);
  }
}

export function cycleTheme() {
  const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  showToast(next === 'dark' ? 'Tema Gelap aktif' : 'Tema Terang aktif');
}

export function confirmDialog(title: string, msgHtml: string, onConfirm?: (() => void) | null, isDanger?: boolean) {
  var modal = byId('confirm-modal');
  byId('confirm-title').textContent = title || 'Konfirmasi';
  byId('confirm-message').innerHTML = msgHtml;
  var okBtn = byId('confirm-ok');
  okBtn.className = isDanger ? 'btn btn-danger' : 'btn btn-primary';
  appState.confirmCb = onConfirm;
  modal.classList.add('open');
  okBtn.focus();
}

export function closeConfirm() {
  byId('confirm-modal').classList.remove('open');
  appState.confirmCb = null;
}

export interface ConfirmActionOptions {
  title: string;
  message: string;
  isHtml?: boolean;
  impact?: string;
  impactTone?: 'info' | 'warn' | 'err';
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  onConfirm?: () => void | Promise<void>;
}

/**
 * Reusable minimalist internal confirmation modal replacing window.confirm().
 * Supports data/stock impact explanation, ESC/backdrop dismiss, loading state, and double-click lock.
 */
export function confirmActionModal(opts: ConfirmActionOptions): Promise<boolean> {
  return new Promise((resolve) => {
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop open';
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');
    backdrop.style.zIndex = '1150';

    const impactCls =
      opts.impactTone === 'err'
        ? 'app-confirm-impact is-err'
        : opts.impactTone === 'warn'
          ? 'app-confirm-impact is-warn'
          : 'app-confirm-impact';

    const bodyHtml = opts.isHtml
      ? opts.message
      : '<p style="margin:0;white-space:pre-line;line-height:1.5">' + esc(opts.message) + '</p>';

    backdrop.innerHTML =
      '<div class="modal-box sm">' +
      '<div class="modal-head">' +
      '<h3 class="modal-title">' + esc(opts.title || 'Konfirmasi Tindakan') + '</h3>' +
      '<button type="button" class="btn btn-sm" data-acm-cancel>Tutup</button>' +
      '</div>' +
      '<div class="modal-body">' +
      bodyHtml +
      (opts.impact ? '<div class="' + impactCls + '">' + esc(opts.impact) + '</div>' : '') +
      '<p class="app-inline-err" data-acm-err role="alert"></p>' +
      '</div>' +
      '<div class="modal-foot">' +
      '<button type="button" class="btn" data-acm-cancel>' + esc(opts.cancelLabel || 'Batal') + '</button>' +
      '<button type="button" class="btn ' + (opts.danger ? 'btn-danger' : 'btn-primary') + '" data-acm-ok>' + esc(opts.confirmLabel || 'Konfirmasi') + '</button>' +
      '</div>' +
      '</div>';

    let settled = false;
    let busy = false;
    const okBtn = backdrop.querySelector<HTMLButtonElement>('[data-acm-ok]')!;
    const cancelBtns = Array.from(backdrop.querySelectorAll<HTMLButtonElement>('[data-acm-cancel]'));
    const errEl = backdrop.querySelector<HTMLElement>('[data-acm-err]')!;

    const cleanup = (result: boolean) => {
      if (settled) return;
      settled = true;
      document.removeEventListener('keydown', onKey);
      backdrop.remove();
      resolve(result);
    };

    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' && !busy) {
        ev.preventDefault();
        cleanup(false);
      }
    };

    backdrop.addEventListener('click', (ev) => {
      if (ev.target === backdrop && !busy) cleanup(false);
    });
    cancelBtns.forEach((b) => {
      b.onclick = () => {
        if (!busy) cleanup(false);
      };
    });

    okBtn.onclick = async () => {
      if (busy || settled) return;
      if (!opts.onConfirm) {
        cleanup(true);
        return;
      }
      busy = true;
      const prevLabel = okBtn.textContent || 'Konfirmasi';
      okBtn.disabled = true;
      okBtn.textContent = 'Memproses…';
      cancelBtns.forEach((b) => { b.disabled = true; });
      errEl.textContent = '';
      try {
        await opts.onConfirm();
        cleanup(true);
      } catch (err: any) {
        busy = false;
        okBtn.disabled = false;
        okBtn.textContent = prevLabel;
        cancelBtns.forEach((b) => { b.disabled = false; });
        errEl.textContent = String(err?.message || 'Gagal memproses tindakan. Periksa data lalu coba lagi.');
      }
    };

    document.addEventListener('keydown', onKey);
    document.body.appendChild(backdrop);
    setTimeout(() => okBtn.focus(), 15);
  });
}

export interface InlineMountResult {
  panel: HTMLElement;
  close: () => void;
}

/**
 * Mounts an inline panel either as a dedicated <tr class="app-inline-row"> directly below a table row
 * or as an inline <div class="app-inline-panel"> inside a block container.
 * Toggling the same panelKey closes the existing panel cleanly.
 */
export function mountInlineContainer(opts: {
  anchor: HTMLElement | null;
  fallbackContainer?: HTMLElement | null;
  panelKey: string;
  mode?: 'table-row' | 'block';
  tone?: 'default' | 'warn' | 'danger';
  toggleIfOpen?: boolean;
  groupScope?: HTMLElement | null;
}): InlineMountResult | null {
  const scope = opts.groupScope || opts.fallbackContainer || document.body;
  const existingSame = scope.querySelector<HTMLElement>('[data-app-inline-key="' + CSS.escape(opts.panelKey) + '"]');
  if (existingSame) {
    existingSame.remove();
    if (opts.toggleIfOpen !== false) return null;
  }
  scope.querySelectorAll<HTMLElement>('[data-app-inline-key]').forEach((el) => el.remove());

  const toneCls =
    opts.tone === 'danger' ? ' is-danger' : opts.tone === 'warn' ? ' is-warn' : '';

  const tr = opts.mode !== 'block' ? opts.anchor?.closest('tr') || null : null;
  if (tr && tr.parentElement) {
    const colCount = Math.max(
      1,
      tr.cells?.length || tr.closest('table')?.querySelectorAll('thead th').length || 6
    );
    const wrapTr = document.createElement('tr');
    wrapTr.className = 'app-inline-row';
    wrapTr.setAttribute('data-app-inline-key', opts.panelKey);
    const td = document.createElement('td');
    td.colSpan = colCount;
    const panel = document.createElement('div');
    panel.className = 'app-inline-panel' + toneCls;
    td.appendChild(panel);
    wrapTr.appendChild(td);
    tr.insertAdjacentElement('afterend', wrapTr);
    setTimeout(() => panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' }), 20);
    return {
      panel,
      close: () => wrapTr.remove(),
    };
  }

  const host = opts.anchor || opts.fallbackContainer || document.body;
  const panel = document.createElement('div');
  panel.className = 'app-inline-panel' + toneCls;
  panel.setAttribute('data-app-inline-key', opts.panelKey);
  if (opts.anchor && opts.anchor.parentElement && opts.mode === 'block') {
    opts.anchor.appendChild(panel);
  } else {
    host.prepend(panel);
  }
  setTimeout(() => panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' }), 20);
  return {
    panel,
    close: () => panel.remove(),
  };
}

export interface InlineFormOptions {
  anchor: HTMLElement | null;
  fallbackContainer?: HTMLElement | null;
  groupScope?: HTMLElement | null;
  panelKey: string;
  mode?: 'table-row' | 'block';
  tone?: 'default' | 'warn' | 'danger';
  title: string;
  subtitle?: string;
  metaItems?: Array<{ label: string; value: string; mono?: boolean }>;
  impact?: string;
  impactTone?: 'info' | 'warn' | 'err';
  fieldLabel: string;
  fieldType?: 'textarea' | 'text' | 'number' | 'select';
  placeholder?: string;
  initialValue?: string;
  required?: boolean;
  minLength?: number;
  maxLength?: number;
  options?: Array<{ value: string; label: string }>;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  validate?: (val: string) => string | null;
  onSubmit: (val: string) => void | Promise<void>;
  onCancel?: () => void;
}

/**
 * Reusable inline input form replacing window.prompt() & simple input pop-ups.
 * Auto-focuses input, validates inline, locks submit button with loading state to prevent duplicates.
 */
export function openInlineFormPanel(opts: InlineFormOptions): InlineMountResult | null {
  const mounted = mountInlineContainer({
    anchor: opts.anchor,
    fallbackContainer: opts.fallbackContainer,
    groupScope: opts.groupScope,
    panelKey: opts.panelKey,
    mode: opts.mode,
    tone: opts.tone || (opts.danger ? 'danger' : 'default'),
    toggleIfOpen: true,
  });
  if (!mounted) return null;

  const { panel, close } = mounted;
  const impactCls =
    opts.impactTone === 'err'
      ? 'app-confirm-impact is-err'
      : opts.impactTone === 'warn'
        ? 'app-confirm-impact is-warn'
        : 'app-confirm-impact';

  const metaHtml = opts.metaItems?.length
    ? '<div class="app-inline-meta">' +
      opts.metaItems
        .map(
          (m) =>
            '<span><span class="muted">' +
            esc(m.label) +
            ':</span> <strong' +
            (m.mono ? ' class="mono"' : '') +
            '>' +
            esc(m.value) +
            '</strong></span>'
        )
        .join('') +
      '</div>'
    : '';

  const fType = opts.fieldType || 'textarea';
  const maxAttr = opts.maxLength ? ' maxlength="' + opts.maxLength + '"' : '';
  const minAttr = opts.minLength ? ' minlength="' + opts.minLength + '"' : '';
  const reqAttr = opts.required ? ' required' : '';
  let inputHtml = '';
  if (fType === 'select') {
    inputHtml =
      '<select class="input" data-ifp-input' + reqAttr + '>' +
      (opts.options || [])
        .map(
          (o) =>
            '<option value="' +
            esc(o.value) +
            '"' +
            (o.value === (opts.initialValue ?? '') ? ' selected' : '') +
            '>' +
            esc(o.label) +
            '</option>'
        )
        .join('') +
      '</select>';
  } else if (fType === 'textarea') {
    inputHtml =
      '<textarea class="input" rows="3" data-ifp-input' +
      reqAttr +
      minAttr +
      maxAttr +
      ' placeholder="' +
      esc(opts.placeholder || '') +
      '">' +
      esc(opts.initialValue ?? '') +
      '</textarea>';
  } else {
    inputHtml =
      '<input class="input" type="' +
      (fType === 'number' ? 'number' : 'text') +
      '" data-ifp-input' +
      reqAttr +
      minAttr +
      maxAttr +
      (fType === 'number' ? ' inputmode="numeric" step="1"' : '') +
      ' placeholder="' +
      esc(opts.placeholder || '') +
      '" value="' +
      esc(opts.initialValue ?? '') +
      '" />';
  }

  panel.innerHTML =
    '<div class="app-inline-head">' +
    '<div><h4 class="app-inline-title">' + esc(opts.title) + '</h4>' +
    (opts.subtitle ? '<p class="app-inline-sub">' + esc(opts.subtitle) + '</p>' : '') +
    '</div>' +
    '<button type="button" class="btn btn-sm" data-ifp-cancel>Tutup</button>' +
    '</div>' +
    metaHtml +
    (opts.impact ? '<div class="' + impactCls + '" style="margin:0 0 10px">' + esc(opts.impact) + '</div>' : '') +
    '<form data-ifp-form>' +
    '<label class="field">' + esc(opts.fieldLabel) + (opts.required ? ' *' : '') + inputHtml + '</label>' +
    '<p class="app-inline-err" data-ifp-err role="alert"></p>' +
    '<div class="app-inline-actions">' +
    '<button type="button" class="btn" data-ifp-cancel>' + esc(opts.cancelLabel || 'Batal') + '</button>' +
    '<button type="submit" class="btn ' + (opts.danger ? 'btn-danger' : 'btn-primary') + '" data-ifp-submit>' + esc(opts.confirmLabel || 'Simpan') + '</button>' +
    '</div></form>';

  const form = panel.querySelector<HTMLFormElement>('[data-ifp-form]')!;
  const inputEl = panel.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>('[data-ifp-input]')!;
  const errEl = panel.querySelector<HTMLElement>('[data-ifp-err]')!;
  const submitBtn = panel.querySelector<HTMLButtonElement>('[data-ifp-submit]')!;
  const cancelBtns = Array.from(panel.querySelectorAll<HTMLButtonElement>('[data-ifp-cancel]'));

  let busy = false;
  const doClose = () => {
    if (busy) return;
    close();
    if (opts.onCancel) opts.onCancel();
  };

  cancelBtns.forEach((b) => { b.onclick = doClose; });
  panel.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      doClose();
    }
  });

  form.onsubmit = async (ev) => {
    ev.preventDefault();
    if (busy) return;
    const rawVal = inputEl.value;
    const val = fType === 'select' ? rawVal : rawVal.trim();
    errEl.textContent = '';

    if (opts.required && !val) {
      errEl.textContent = 'Kolom ini wajib diisi.';
      inputEl.focus();
      return;
    }
    if (opts.minLength && val.length > 0 && val.length < opts.minLength) {
      errEl.textContent = 'Minimal ' + opts.minLength + ' karakter.';
      inputEl.focus();
      return;
    }
    if (opts.maxLength && val.length > opts.maxLength) {
      errEl.textContent = 'Maksimal ' + opts.maxLength + ' karakter.';
      inputEl.focus();
      return;
    }
    if (opts.validate) {
      const msg = opts.validate(val);
      if (msg) {
        errEl.textContent = msg;
        inputEl.focus();
        return;
      }
    }

    busy = true;
    const prevLabel = submitBtn.textContent || 'Simpan';
    submitBtn.disabled = true;
    submitBtn.textContent = 'Menyimpan…';
    cancelBtns.forEach((b) => { b.disabled = true; });
    try {
      await opts.onSubmit(val);
      close();
    } catch (err: any) {
      busy = false;
      submitBtn.disabled = false;
      submitBtn.textContent = prevLabel;
      cancelBtns.forEach((b) => { b.disabled = false; });
      errEl.textContent = String(err?.message || 'Gagal menyimpan data. Periksa input lalu coba lagi.');
    }
  };

  setTimeout(() => {
    inputEl.focus();
    if ('select' in inputEl && typeof inputEl.select === 'function' && fType !== 'select') {
      inputEl.select();
    }
  }, 20);

  return mounted;
}


export function openTextModal(opts) {
  var modal = byId('text-modal');
  byId('text-modal-title').textContent = opts.title || 'Salin Data';
  byId('text-modal-desc').textContent = opts.desc || '';
  var area = byId('text-modal-area');
  area.value = opts.text || '';
  area.readOnly = opts.readonly !== false;
  var btn = byId('text-modal-action');
  btn.textContent = opts.actionLabel || 'Salin ke Papan Klip';
  appState.textModalActionCb = opts.onAction || function () {
    copyTextarea(area);
  };
  var waLink = byId('text-modal-wa');
  if (waLink) {
    if (opts.whatsappUrl || opts.allowWhatsapp) {
      var syncWaHref = function () {
        waLink.href = opts.whatsappUrl || ('https://wa.me/?text=' + encodeURIComponent(area.value || ''));
      };
      syncWaHref();
      waLink.style.display = 'inline-flex';
      area.oninput = opts.whatsappUrl ? null : syncWaHref;
    } else {
      waLink.style.display = 'none';
      waLink.href = '#';
      area.oninput = null;
    }
  }
  modal.classList.add('open');
  if (opts.readonly !== false) {
    area.focus();
    area.select();
  } else {
    area.focus();
  }
}

export function closeTextModal() {
  byId('text-modal').classList.remove('open');
  appState.textModalActionCb = null;
  var waLink = byId('text-modal-wa');
  if (waLink) {
    waLink.style.display = 'none';
    waLink.href = '#';
  }
  var area = byId('text-modal-area');
  if (area) area.oninput = null;
}

export function copyTextarea(area) {
  var val = area.value;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(val).then(function () {
      showToast('Berhasil disalin ke papan klip', 'ok');
    }).catch(function () {
      fallbackCopy(area);
    });
  } else {
    fallbackCopy(area);
  }
}

export function fallbackCopy(area) {
  area.select();
  area.setSelectionRange(0, area.value.length);
  try {
    document.execCommand('copy');
    showToast('Berhasil disalin ke papan klip', 'ok');
  } catch (e) {
    showToast('Pilih teks secara manual lalu tekan Ctrl+C', 'warn');
  }
}

export function toTSV(headers, rows) {
  var lines = [headers.join('\t')];
  rows.forEach(function (r) {
    lines.push(r.map(function (c) {
      return String(c == null ? '' : c).replace(/[\t\r\n]+/g, ' ');
    }).join('\t'));
  });
  return lines.join('\n');
}

export function openCopyTSV(title, headers, rows) {
  openTextModal({
    title: title,
    desc: 'Format TSV siap ditempel (Ctrl+V) langsung ke Google Sheets atau Excel (' + rows.length + ' baris).',
    text: toTSV(headers, rows),
    actionLabel: 'Salin TSV',
    readonly: true
  });
}

function resetDetailPrintBtn() {
  var printBtn = byId('detail-modal-print');
  if (printBtn) {
    printBtn.style.display = 'none';
    printBtn.onclick = null;
  }
  document.body.classList.remove('printing-surat-jalan');
}

export function closeDetailModal() {
  resetDetailPrintBtn();
  var m = byId('detail-modal');
  if (m) m.classList.remove('open');
}

export function openSkuDetailModal(sku: string, optBarcode?: string) {
  resetDetailPrintBtn();
  var d = curData();
  var an = computeWarehouseAnalysis(d);
  var ns = normSku(sku);
  var nb = normBarcode(optBarcode);
  var masterMatch = (nb && findMasterByBarcode(d.master, nb)) || findMasterBySku(d.master, ns);
  var titleEl = byId('detail-modal-title');
  var bodyEl = byId('detail-modal-body');

  var stockRows = an.rows.filter(function (r) {
    if (ns === '5000054' && nb) return normSku(r.sku) === ns && normBarcode(r.barcode) === nb;
    return normSku(r.sku) === ns;
  });
  var totalStock = stockRows.reduce(function (s, r) { return s + r.qty; }, 0);
  var nama = (masterMatch && masterMatch.nama) || (stockRows[0] && stockRows[0].nama) || ns;

  var batches = an.batchRows.filter(function (b) { return normSku(b.sku) === ns; });
  var defects = an.defectRows.filter(function (x) { return normSku(x.sku) === ns; });

  var txs: Array<Record<string, any>> = [];
  (d.masuk || []).forEach(function (r) {
    if (isRecordDeleted(r)) return;
    if (normSku(r.sku) === ns) {
      txs.push({
        tgl: r.tgl,
        txAt: getRecordTxTimestamp(r),
        updatedAt: getRecordUpdatedTimestamp(r),
        sortMs: parseWibDateTimeToMs(r.tx_at || r.created_at || r.tgl),
        jenis: 'Masuk',
        cls: 'badge-ok',
        lok: r.lok,
        qty: '+' + fmtNum(r.qty),
        ket: r.ket || '-',
        by: getRecordCreator(r),
        updBy: getRecordUpdater(r)
      });
    }
  });
  (d.keluar || []).forEach(function (r) {
    if (isRecordDeleted(r)) return;
    if (normSku(r.sku) === ns) {
      txs.push({
        tgl: r.tgl,
        txAt: getRecordTxTimestamp(r),
        updatedAt: getRecordUpdatedTimestamp(r),
        sortMs: parseWibDateTimeToMs(r.tx_at || r.created_at || r.tgl),
        jenis: 'Keluar',
        cls: 'badge-warn',
        lok: r.lok,
        qty: '-' + fmtNum(r.qty),
        ket: r.ket || '-',
        by: getRecordCreator(r),
        updBy: getRecordUpdater(r)
      });
    }
  });
  (d.pindah || []).forEach(function (r) {
    if (isRecordDeleted(r)) return;
    if (normSku(r.sku) === ns) {
      txs.push({
        tgl: r.tgl,
        txAt: getRecordTxTimestamp(r),
        updatedAt: getRecordUpdatedTimestamp(r),
        sortMs: parseWibDateTimeToMs(r.tx_at || r.created_at || r.tgl),
        jenis: 'Pindah',
        cls: 'badge-info',
        lok: r.dari + ' → ' + r.ke,
        qty: fmtNum(r.qty),
        ket: 'Mutasi Rak',
        by: getRecordCreator(r),
        updBy: getRecordUpdater(r)
      });
    }
  });
  txs.sort(function (a, b) {
    if (b.sortMs !== a.sortMs) return b.sortMs - a.sortMs;
    return String(b.tgl || '').localeCompare(String(a.tgl || ''));
  });

  titleEl.textContent = 'Kartu Stok: ' + nama + ' (' + ns + ')';
  var out = '<div style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:14px">' +
    '<span class="badge badge-info">Total Stok Bagus: ' + fmtNum(totalStock) + ' PCS</span>' +
    (stockRows.map(function (r) { return '<span class="badge ' + (r.qty < 0 ? 'badge-err' : (r.qty <= d.min ? 'badge-warn' : 'badge-ok')) + '">' + esc(r.lok) + ': ' + fmtNum(r.qty) + '</span>'; }).join('')) +
    '</div>';

  out += '<h4 style="margin:0 0 8px;font-size:13px">Batch & Tanggal Expire Aktif (' + batches.length + ')</h4>';
  if (batches.length === 0) {
    out += '<p class="muted" style="margin:0 0 14px;font-size:13px">Belum ada catatan batch expire untuk SKU ini.</p>';
  } else {
    out += '<div class="table-wrap" style="max-height:170px;margin-bottom:14px"><table><thead><tr><th>Lokasi</th><th>Batch</th><th>Tgl Expire</th><th>Status</th><th class="right">Qty</th><th>Waktu Input (WIB)</th></tr></thead><tbody>';
    batches.forEach(function (b) {
      out += '<tr><td>' + esc(b.lok || '-') + '</td><td class="mono">' + esc(b.batch || '-') + '</td><td class="num">' + esc(b.exp || '-') + '</td><td><span class="badge ' + b.expInfo.badgeCls + '">' + esc(b.expInfo.label) + '</span></td><td class="right num">' + fmtNum(b.qty) + '</td><td class="num" style="font-size:12px">' + esc(getRecordTxTimestamp(b)) + '</td></tr>';
    });
    out += '</tbody></table></div>';
  }

  out += '<h4 style="margin:0 0 8px;font-size:13px">Catatan Barang Defect (' + defects.length + ')</h4>';
  if (defects.length === 0) {
    out += '<p class="muted" style="margin:0 0 14px;font-size:13px">Tidak ada riwayat defect untuk produk ini.</p>';
  } else {
    out += '<div class="table-wrap" style="max-height:160px;margin-bottom:14px"><table><thead><tr><th>Waktu (WIB)</th><th>Lokasi</th><th>Kategori</th><th>Status</th><th class="right">Qty</th><th>Dibuat Oleh</th><th>Keterangan</th></tr></thead><tbody>';
    defects.slice().reverse().forEach(function (df) {
      out += '<tr><td class="num" style="font-size:12px">' + esc(getRecordTxTimestamp(df)) + '</td><td>' + esc(df.lok || '-') + '</td><td>' + esc(df.kategori) + '</td><td><span class="badge ' + (df.status === 'KARANTINA' ? 'badge-err' : 'badge-neutral') + '">' + esc(df.status) + '</span></td><td class="right num">' + fmtNum(df.qty) + '</td><td>' + esc(getRecordCreator(df)) + '</td><td>' + esc(df.ket || '-') + '</td></tr>';
    });
    out += '</tbody></table></div>';
  }

  out += '<h4 style="margin:0 0 8px;font-size:13px">Riwayat Pergerakan Terakhir (' + txs.length + ')</h4>';
  if (txs.length === 0) {
    out += '<p class="muted" style="margin:0;font-size:13px">Belum ada transaksi pergerakan tercatat.</p>';
  } else {
    out += '<div class="table-wrap" style="max-height:210px"><table><thead><tr><th>Waktu Transaksi (WIB)</th><th>Jenis</th><th>Lokasi</th><th class="right">Qty</th><th>Dibuat Oleh</th><th>Terakhir Diubah</th><th>Keterangan</th></tr></thead><tbody>';
    txs.slice(0, 25).forEach(function (t) {
      out += '<tr><td class="num" style="font-size:12px;white-space:nowrap">' + esc(t.txAt || t.tgl || '-') + '</td><td><span class="badge ' + t.cls + '">' + esc(t.jenis) + '</span></td><td>' + esc(t.lok) + '</td><td class="right num">' + esc(t.qty) + '</td><td>' + esc(t.by) + '</td><td class="num" style="font-size:12px">' + esc(t.updatedAt) + '</td><td>' + esc(t.ket) + '</td></tr>';
    });
    out += '</tbody></table></div>';
  }

  bodyEl.innerHTML = out;
  byId('detail-modal').classList.add('open');
}

export function openTransactionDetailModal(
  record: Record<string, any>,
  opts?: { title?: string; moduleLabel?: string; extraFields?: Array<{ label: string; value: string; mono?: boolean }> }
) {
  resetDetailPrintBtn();
  var titleEl = byId('detail-modal-title');
  var bodyEl = byId('detail-modal-body');
  if (!titleEl || !bodyEl || !record) return;

  var modLabel = (opts && opts.moduleLabel) || 'TRANSAKSI GUDANG';
  var txFull = getRecordTxTimestamp(record);
  var rawForSplit = record.tx_at || record.created_at || '';
  var txDate = rawForSplit ? formatWibDate(rawForSplit) : formatLegacyOrWibTimestamp('', record.tgl || record.tglMasuk || '');
  var txTime = rawForSplit ? (formatWibTime(rawForSplit) + ' WIB') : '-';
  var createdAtFull = record.created_at ? formatLegacyOrWibTimestamp(record.created_at, record.tgl || record.tglMasuk || '') : txFull;
  var createdBy = getRecordCreator(record);
  var updatedAtFull = getRecordUpdatedTimestamp(record);
  var updatedBy = getRecordUpdater(record);

  var infoCard = function (label: string, value: string, mono?: boolean) {
    return '<div class="sj-detail-item">' +
      '<div class="sj-detail-label">' + esc(label) + '</div>' +
      '<div class="sj-detail-val' + (mono ? ' mono' : '') + '">' + esc(value || '-') + '</div>' +
      '</div>';
  };

  titleEl.textContent = (opts && opts.title) || ('Detail ' + modLabel + ': ' + (record.nama || record.sku || record.lok || record.id || '-'));

  var coreItems: Array<{ label: string; value: string; mono?: boolean }> = [];
  if (record.id) coreItems.push({ label: 'ID Record', value: String(record.id), mono: true });
  if (record.tgl || record.tglMasuk) coreItems.push({ label: 'Tanggal Dokumen', value: String(record.tgl || record.tglMasuk), mono: true });
  if (record.barcode) coreItems.push({ label: 'Barcode', value: String(record.barcode), mono: true });
  if (record.sku) coreItems.push({ label: 'SKU', value: String(record.sku), mono: true });
  if (record.nama) coreItems.push({ label: 'Nama Produk', value: String(record.nama) });
  if (record.kategori) coreItems.push({ label: 'Kategori', value: String(record.kategori) });
  if (record.lok) coreItems.push({ label: 'Lokasi Rak', value: String(record.lok) });
  if (record.dari || record.ke) coreItems.push({ label: 'Mutasi Lokasi', value: (record.dari || '-') + ' → ' + (record.ke || '-') });
  if (record.qty !== undefined && record.qty !== null && record.qty !== '') coreItems.push({ label: 'Qty', value: fmtNum(record.qty) + ' PCS', mono: true });
  if (record.exp) coreItems.push({ label: 'Expiry Date', value: String(record.exp), mono: true });
  if (record.batch) coreItems.push({ label: 'Kode Batch', value: String(record.batch), mono: true });
  if (record.supplier) coreItems.push({ label: 'Supplier', value: String(record.supplier) });
  if (record.po_delivery_number || record.noDoc) coreItems.push({ label: 'No. PO / Surat Jalan', value: String(record.po_delivery_number || record.noDoc), mono: true });
  if (record.vehicle_plate_number || record.noPlat) coreItems.push({ label: 'Plat Nomor Kendaraan', value: String(record.vehicle_plate_number || record.noPlat), mono: true });
  if (record.driver_name || record.driver) coreItems.push({ label: 'Nama Driver', value: String(record.driver_name || record.driver) });
  if (record.status) coreItems.push({ label: 'Status', value: String(record.status) });
  if (typeof record.ancanthoDone === 'boolean') {
    coreItems.push({
      label: 'Status Ancantho',
      value: record.ancanthoDone
        ? ('DONE oleh ' + (record.ancanthoBy || '-') + (record.ancanthoAt ? ' (' + formatLegacyOrWibTimestamp(record.ancanthoAt, record.tgl || '') + ')' : ''))
        : 'MENUNGGU VERIFIKASI ADMIN'
    });
  }
  if (record.ket || record.ancanthoKet) {
    coreItems.push({ label: 'Keterangan', value: [record.ket, record.ancanthoKet].filter(Boolean).join(' · ') });
  }
  if (opts && Array.isArray(opts.extraFields)) {
    opts.extraFields.forEach(function (ef) { coreItems.push(ef); });
  }

  var html = '<div style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:12px">' +
    '<span class="badge badge-info">' + esc(modLabel) + '</span>' +
    (record.deleted_at
      ? '<span class="badge badge-err">Dihapus (Soft Delete): ' + esc(formatLegacyOrWibTimestamp(record.deleted_at)) + ' oleh ' + esc(record.deleted_by || '-') + '</span>'
      : '<span class="badge badge-ok">Record Aktif</span>') +
    '</div>' +
    '<h4 style="margin:0 0 8px;font-size:13px">Jejak Waktu &amp; Audit Otomatis (WIB / UTC+7)</h4>' +
    '<div class="sj-detail-grid" style="margin-bottom:14px">' +
    infoCard('Tanggal Transaksi', txDate, true) +
    infoCard('Jam Transaksi', txTime, true) +
    infoCard('Waktu Transaksi Lengkap', txFull, true) +
    infoCard('Dibuat Oleh (Created By)', createdBy) +
    infoCard('Waktu Dibuat (Created At)', createdAtFull, true) +
    infoCard('Terakhir Diubah (Updated At)', updatedAtFull, true) +
    infoCard('Diubah Oleh (Updated By)', updatedBy) +
    (record.deleted_at ? infoCard('Dihapus Pada (Deleted At)', formatLegacyOrWibTimestamp(record.deleted_at) + ' oleh ' + (record.deleted_by || '-'), true) : '') +
    '</div>' +
    '<h4 style="margin:0 0 8px;font-size:13px">Rincian Data</h4>' +
    '<div class="sj-detail-grid">' +
    coreItems.map(function (c) { return infoCard(c.label, c.value, c.mono); }).join('') +
    '</div>';

  bodyEl.innerHTML = html;
  byId('detail-modal').classList.add('open');
}

export interface SkuLocationBreakdownData {
  sku: string;
  barcodes: string[];
  nama: string;
  totalQty: number;
  locationCount: number;
  statusLabel: string;
  statusCls: string;
  isInvalidSku?: boolean;
  locations: Array<{ lok: string; sku: string; nama: string; qty: number }>;
}

export function openSkuLocationBreakdownModal(item: SkuLocationBreakdownData, allowFullHistory?: boolean) {
  resetDetailPrintBtn();
  var titleEl = byId('detail-modal-title');
  var bodyEl = byId('detail-modal-body');
  if (!titleEl || !bodyEl) return;

  var bcText = item.barcodes.length ? item.barcodes.join(', ') : '-';
  titleEl.textContent = 'Detail Stok Per Lokasi: ' + (item.nama || item.sku || 'SKU');

  var out = '<div style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:14px">' +
    '<span class="badge badge-info">SKU: <span class="mono">' + esc(item.sku || '-') + '</span></span>' +
    '<span class="badge badge-neutral">Barcode: <span class="mono">' + esc(bcText) + '</span></span>' +
    '<span class="badge ' + esc(item.statusCls) + '">' + esc(item.statusLabel) + ' · Total: ' + fmtNum(item.totalQty) + ' PCS</span>' +
    '<span class="badge badge-neutral">' + fmtNum(item.locationCount) + ' Lokasi Aktif</span>' +
    '</div>';

  if (!item.locations || item.locations.length === 0) {
    out += '<p class="muted" style="margin:0 0 12px;font-size:13px">Tidak ada rincian stok lokasi untuk SKU ini.</p>';
  } else {
    out += '<div class="table-wrap" style="max-height:360px"><table><thead><tr>' +
      '<th>Lokasi</th><th>SKU</th><th>Nama Barang</th><th class="right">Stok</th>' +
      '</tr></thead><tbody>';
    item.locations.forEach(function (locRow) {
      out += '<tr>' +
        '<td><span class="masuk-loc-pill">' + esc(locRow.lok) + '</span></td>' +
        '<td class="mono">' + esc(locRow.sku || '-') + '</td>' +
        '<td>' + esc(locRow.nama || item.nama || '-') + '</td>' +
        '<td class="right num"><strong>' + fmtNum(locRow.qty) + '</strong></td>' +
        '</tr>';
    });
    out += '</tbody></table></div>';
  }

  if (allowFullHistory && !item.isInvalidSku && item.sku) {
    out += '<div style="margin-top:14px;display:flex;justify-content:flex-end">' +
      '<button type="button" class="btn btn-sm" id="detail-open-full-history">Lihat Kartu Stok &amp; Riwayat Lengkap</button>' +
      '</div>';
  }

  bodyEl.innerHTML = out;
  var fullBtn = byId('detail-open-full-history');
  if (fullBtn) {
    fullBtn.addEventListener('click', function () {
      openSkuDetailModal(item.sku, item.barcodes[0] || '');
    });
  }
  byId('detail-modal').classList.add('open');
}

export function openSuratJalanDetailModal(targetRow: any, allRegisterRows: any[], warehouseName: string) {
  var titleEl = byId('detail-modal-title');
  var bodyEl = byId('detail-modal-body');
  var printBtn = byId('detail-modal-print');
  if (!titleEl || !bodyEl) return;

  var normalized = normalizeSuratJalanRecord(targetRow);
  var refLabel = normalized.po_delivery_number || normalized.noDoc || '-';
  titleEl.textContent = 'Detail Surat Jalan: ' + refLabel;
  bodyEl.innerHTML = buildSuratJalanDetailHtml(normalized, allRegisterRows || [], warehouseName);

  if (printBtn) {
    printBtn.style.display = 'inline-flex';
    printBtn.onclick = function () {
      document.body.classList.add('printing-surat-jalan');
      var cleaned = false;
      var cleanup = function () {
        if (cleaned) return;
        cleaned = true;
        document.body.classList.remove('printing-surat-jalan');
        window.removeEventListener('afterprint', cleanup);
      };
      window.addEventListener('afterprint', cleanup);
      try {
        window.print();
      } finally {
        setTimeout(cleanup, 1200);
      }
    };
  }
  byId('detail-modal').classList.add('open');
}

export function openSupplierManagerModal(opts?: {
  onSelectNewSupplier?: (supplier: string) => void;
}) {
  resetDetailPrintBtn();
  var modal = byId('detail-modal');
  var titleEl = byId('detail-modal-title');
  var bodyEl = byId('detail-modal-body');
  if (!modal || !titleEl || !bodyEl) return;

  titleEl.textContent = 'Tambah & Kelola Supplier';

  function renderModalContent() {
    var dNow = curData();
    var allSuppliers = getAllSuppliers(dNow);
    var customSet = new Set(
      (Array.isArray(dNow.suppliers) ? dNow.suppliers : []).map(normalizeSupplierName)
    );

    var supMetaMap = (dNow && dNow.supplierMeta && typeof dNow.supplierMeta === 'object') ? dNow.supplierMeta : {};
    var rowsHtml = allSuppliers.map(function (sup, idx) {
      var isBuiltIn = isDefaultSupplier(sup);
      var isCustom = !isBuiltIn && customSet.has(normalizeSupplierName(sup));
      var meta = supMetaMap[normalizeSupplierName(sup)] || null;
      return '<tr>' +
        '<td class="num">' + (idx + 1) + '</td>' +
        '<td><strong>' + esc(sup) + '</strong></td>' +
        '<td>' + (isBuiltIn ? '<span class="badge badge-neutral">Bawaan</span>' : (isCustom ? '<span class="badge badge-info">Tambahan</span>' : '<span class="badge badge-neutral">Riwayat</span>')) + '</td>' +
        '<td class="num" style="font-size:12px">' + esc(meta && meta.created_at ? meta.created_at : '-') + '</td>' +
        '<td>' + esc(meta && meta.created_by ? meta.created_by : '-') + '</td>' +
        '<td class="right">' +
        (isCustom
          ? '<button type="button" class="btn btn-sm btn-danger" data-modal-del-supplier="' + esc(sup) + '">Hapus</button>'
          : '<span class="muted" style="font-size:11.5px">-</span>') +
        '</td>' +
        '</tr>';
    }).join('');

    bodyEl.innerHTML =
      '<form id="form-modal-add-supplier" novalidate style="margin-bottom:14px">' +
      '<div class="field" style="margin-bottom:8px">' +
      '<label for="sup-modal-input">Nama Supplier Baru <span style="color:var(--accent)">*</span></label>' +
      '<div class="scan-row">' +
      '<input id="sup-modal-input" type="text" class="input" maxlength="128" placeholder="Contoh: PT MAJU BERSAMA" autocomplete="off" required />' +
      '<button type="submit" class="btn btn-primary">Tambah Supplier</button>' +
      '</div>' +
      '</div>' +
      '<p class="form-hint" style="margin:0">Nama supplier otomatis dirapikan ke huruf besar dan langsung muncul di pilihan Supplier Surat Jalan.</p>' +
      '</form>' +
      '<div class="table-wrap" style="max-height:300px">' +
      '<table><thead><tr><th style="width:44px">No</th><th>Nama Supplier</th><th>Jenis</th><th>Waktu Dibuat (WIB)</th><th>Dibuat Oleh</th><th class="right">Aksi</th></tr></thead>' +
      '<tbody>' + rowsHtml + '</tbody></table></div>';

    var form = byId('form-modal-add-supplier');
    var inp = byId('sup-modal-input') as HTMLInputElement | null;
    if (form) {
      form.addEventListener('submit', function (e) {
        e.preventDefault();
        var latest = curData();
        var res = addSupplierToWarehouse(latest, inp ? inp.value : '');
        if (res.ok === false) {
          showToast(res.error, 'warn');
          if (inp) inp.focus();
          return;
        }
        writeWarehouseData(appState.W.cur, latest);
        showToast('Supplier "' + res.supplier + '" berhasil ditambahkan', 'ok');
        if (opts && typeof opts.onSelectNewSupplier === 'function') {
          closeDetailModal();
          opts.onSelectNewSupplier(res.supplier);
          return;
        }
        renderApp();
        renderModalContent();
      });
    }

    bodyEl.querySelectorAll('[data-modal-del-supplier]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var targetSup = btn.getAttribute('data-modal-del-supplier') || '';
        if (!targetSup) return;
        var latest = curData();
        var res = removeSupplierFromWarehouse(latest, targetSup);
        if (res.ok === false) {
          showToast(res.error, 'warn');
          return;
        }
        writeWarehouseData(appState.W.cur, latest);
        showToast('Supplier "' + res.supplier + '" dihapus dari daftar tambahan', 'ok');
        renderApp();
        renderModalContent();
      });
    });

    if (inp) setTimeout(function () { inp.focus(); }, 20);
  }

  renderModalContent();
  modal.classList.add('open');
}

export function pageHeaderHtml(title: string, desc?: string, actionsHtml?: string) {
  return '<div class="page-head"><div><h1 class="page-title">' + esc(title) + '</h1><p class="page-desc">' + esc(desc) + '</p></div>' +
    (actionsHtml ? '<div class="page-actions">' + actionsHtml + '</div>' : '') + '</div>';
}


registerToastHandler(showToast);

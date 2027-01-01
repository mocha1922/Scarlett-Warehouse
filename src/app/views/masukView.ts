import './vehicleArrival.css';
import {
  filterActiveRecords,
  formatLegacyOrWibTimestamp,
  formatWibDateTime,
  getRecordCreator,
  getRecordTxTimestamp,
  getRecordUpdatedTimestamp,
  recordAuditEvent,
  stampCreateMetadata,
  stampUpdateMetadata,
} from '../core/auditTimestamp.ts';
import { getMasukInboundMatch, isMasukAncanthoDone } from '../core/cycleCountEngine.ts';
import { computeWarehouseAnalysis, findMasterByBarcode, findMasterBySku } from '../core/stockEngine.ts';
import { normalizeVehiclePlate } from '../core/suratJalan.ts';
import {
  buildArrivalReceivingEntry,
  buildVehicleArrivals,
  findMatchingArrivalLinesByScan,
  type VehicleArrivalLineProgress,
  type VehicleArrivalSummary,
} from '../core/vehicleArrival.ts';
import { curData, getWhMeta, saveRegistry, writeWarehouseData } from '../core/warehouseRegistry.ts';
import { openCameraScanner, playBeep } from '../services/scannerService.ts';
import { buildInboundWhatsappSlip, openWhatsappSlipModal, removeTxSafely } from '../services/transactionService.ts';
import { exportFilteredInboundExcel, syncMasukBatchQty } from '../services/xlsxService.ts';
import { SOUND_KEY, appState, renderApp, safeSet } from '../state/store.ts';
import { openBulkTxModal } from '../ui/bulkTxModal.ts';
import { iconSvg, mountInlineContainer, openCopyTSV, openInlineFormPanel, openTransactionDetailModal, pageHeaderHtml, showToast } from '../ui/feedback.ts';
import { getEffectiveRole } from '../ui/rbac.ts';
import {
  classifyExpiry,
  esc,
  fmtNum,
  getPeriodFileSlug,
  getPeriodLabel,
  matchesDatePeriod,
  normBarcode,
  normLoc,
  normSku,
  parseExpDate,
  parseQty,
  todayISO,
  uid,
} from '../utils/format.ts';
import { byId, debounceFn, targetEl } from '../utils/dom.ts';

// === HALAMAN 2: BARANG MASUK ===
// - Role STOCKKEEPER: Input manual sederhana (PIC otomatis akun login, Nomor Plat Mobil wajib & bertahan per sesi, Barcode/Scan Kamera, SKU, Nama, Lokasi opsional, Expiry opsional, Qty wajib, Keterangan opsional). Tanpa tab Kedatangan Mobil, tanpa No. Dokumen, tanpa field Waktu Input Otomatis pada form.
// - Role ADMIN / SUPER ADMIN: Workflow penuh (Penerimaan Kedatangan Mobil + Input Manual + Bulk Masuk + Bulk Edit + Export).

let masukMode: 'arrival' | 'manual' | null = null;
let selectedArrivalKey = '';
let selectedLineId = '';
let arrivalSearchSk = '';
let showCompletedArrivalsSk = false;
let multiMatchLineIds: string[] = [];

// Retains the active vehicle plate across multiple SKU entries during one Stockkeeper session.
let sessionVehiclePlate = '';
let lastSubmitFingerprint = '';
let lastSubmitAtMs = 0;

function openExpiryPicker(event: MouseEvent) {
  const input = event.currentTarget as HTMLInputElement;
  try {
    input.showPicker?.();
  } catch {
    // Some browser contexts only allow the native control to open itself.
  }
}

function resolveLoggedInAccountPic(): string {
  const cloudUser = window.__sgpCloud?.getUser?.();
  const fromCloud = String((cloudUser && (cloudUser.displayName || cloudUser.email)) || '').trim();
  const fromAuth = String(appState.appAuthEmail || '').trim();
  const fromW = String(appState.W.user || '').trim();
  if (fromCloud) return fromCloud;
  if (fromAuth) return fromAuth;
  if (fromW && fromW !== 'Admin Gudang') return fromW;
  return fromW || 'Stockkeeper';
}

function isValidVehiclePlateInput(plate: string): boolean {
  const p = normalizeVehiclePlate(plate);
  return p.length >= 2 && p.length <= 64 && /[A-Z0-9]{2,}/.test(p.replace(/\s+/g, ''));
}

function formatDateIdSk(iso: string): string {
  return String(iso || '').replace(/^(\d{4})-(\d{2})-(\d{2})$/, '$3/$2/$1') || '—';
}

function skLineStatusBadge(ln: VehicleArrivalLineProgress): string {
  if (ln.allReceiptsDone && ln.lineStatus === 'COCOK') {
    return '<span class="badge badge-ok">✓ Done (Terkunci)</span>';
  }
  switch (ln.lineStatus) {
    case 'COCOK':
      return '<span class="badge badge-ok">Sesuai</span>';
    case 'PARSIAL':
      return '<span class="badge badge-info">Parsial</span>';
    case 'LEBIH':
      return '<span class="badge badge-err">Lebih</span>';
    default:
      return '<span class="badge badge-muted">Belum Terima</span>';
  }
}

function findLineInArrival(arrival: VehicleArrivalSummary | null, lineId: string): VehicleArrivalLineProgress | null {
  if (!arrival || !lineId) return null;
  for (const sj of arrival.sjs) {
    for (const po of sj.pos) {
      for (const ln of po.lines) {
        if (ln.lineId === lineId) return ln;
      }
    }
  }
  return null;
}

function openEditPicModal(root: HTMLElement, rowId: string, isSkRole: boolean, triggerEl?: HTMLElement | null): void {
  const warehouse = appState.W.cur;
  const current = curData();
  const target = filterActiveRecords(current.masuk).find((r: any) => String(r.id) === String(rowId));
  if (!target) {
    showToast('Baris barang masuk tidak ditemukan.', 'warn');
    return;
  }
  if (isSkRole && isMasukAncanthoDone(target)) {
    showToast('Transaksi sudah disetujui Admin dan terkunci.', 'warn');
    return;
  }
  const currentPic = String(target.by || getRecordCreator(target) || '').trim();
  const plateStr = target.vehicle_plate_number || target.noPlat
    ? normalizeVehiclePlate(target.vehicle_plate_number || target.noPlat)
    : '';
  openInlineFormPanel({
    anchor: triggerEl || null,
    fallbackContainer: root,
    groupScope: root,
    panelKey: 'edit-pic-' + rowId,
    mode: 'table-row',
    title: 'Ubah PIC Stockkeeper / Nama Penginput',
    metaItems: [
      { label: 'SKU', value: String(target.sku || '-'), mono: true },
      { label: 'Produk', value: String(target.nama || target.sku || '-') },
      { label: 'Qty', value: '+' + fmtNum(target.qty) + ' PCS', mono: true },
      ...(plateStr ? [{ label: 'Plat', value: plateStr, mono: true }] : []),
    ],
    impact: 'Mengubah nama PIC tidak memengaruhi saldo stok dan tercatat otomatis di Audit Log.',
    fieldLabel: 'Nama PIC Stockkeeper',
    fieldType: 'text',
    placeholder: 'Ketik nama PIC Stockkeeper…',
    initialValue: currentPic,
    required: true,
    maxLength: 120,
    confirmLabel: 'Simpan PIC',
    onSubmit: (nextPic) => {
      if (warehouse !== appState.W.cur) return;
      const latest = curData();
      const row = filterActiveRecords(latest.masuk).find((r: any) => String(r.id) === String(rowId));
      if (!row) {
        showToast('Data sudah berubah. Coba ulangi.', 'warn');
        renderApp();
        return;
      }
      if (isSkRole && isMasukAncanthoDone(row)) {
        showToast('Transaksi sudah disetujui Admin dan terkunci.', 'warn');
        renderApp();
        return;
      }
      const prevPic = String(row.by || getRecordCreator(row) || '').trim();
      if (nextPic === prevPic) return;
      const before = { ...row };
      row.by = nextPic;
      stampUpdateMetadata(row, before, { actor: nextPic });
      recordAuditEvent(latest, {
        module: 'BARANG_MASUK',
        action: 'UPDATE_PIC',
        entityId: row.id,
        entityLabel: (row.sku || '') + ' · ' + (row.nama || ''),
        actor: nextPic,
        summary: 'Ubah PIC Stockkeeper: ' + (prevPic || '-') + ' → ' + nextPic,
        before,
        after: row,
      });
      writeWarehouseData(warehouse, latest);
      showToast('PIC Stockkeeper diperbarui menjadi ' + nextPic, 'ok');
      renderApp();
    },
  });
}

// =========================================================================
// TAMPILAN SEDERHANA KHUSUS STOCKKEEPER
// =========================================================================
function renderStockkeeperMasuk(root: HTMLElement, d: any) {
  const activeMaster = filterActiveRecords(d.master);
  const locOpts = (d.lokasi || []).map((l: string) => '<option value="' + esc(l) + '">').join('');
  const bcOpts = activeMaster
    .map((m: any) => '<option value="' + esc(m.barcode) + '">' + esc(m.sku + ' — ' + m.nama) + '</option>')
    .join('');
  const expMonths = Number(d.expMonths || 7);

  const allMasuk = filterActiveRecords(d.masuk).slice().reverse();
  let editItem = appState.masukEditId
    ? allMasuk.find((x: any) => x.id === appState.masukEditId) || null
    : null;
  if (editItem && isMasukAncanthoDone(editItem)) editItem = null;
  if (appState.masukEditId && !editItem) appState.masukEditId = '';

  const loggedInPic = resolveLoggedInAccountPic();
  const defaultPic = editItem
    ? (editItem.by || loggedInPic)
    : (appState.masukStockkeeperName || loggedInPic);
  const defaultPlate = editItem
    ? normalizeVehiclePlate(editItem.vehicle_plate_number || editItem.noPlat || '')
    : sessionVehiclePlate;
  const defaultBc = editItem ? (editItem.barcode || editItem.sku || '') : '';
  const defaultSku = editItem ? (editItem.sku || '') : '';
  const defaultNama = editItem ? (editItem.nama || '') : '';
  const defaultLok = editItem ? (editItem.lok || '') : '';
  const defaultExp = editItem ? parseExpDate(editItem.exp || '') : '';
  const defaultQty = editItem ? String(editItem.qty || '') : '';
  const defaultKet = editItem ? (editItem.ket || '') : '';
  const isEditingArrivalLinked = Boolean(editItem && editItem.inboundLineId);
  const latestEditableRow = allMasuk.find((r: any) => !isMasukAncanthoDone(r)) || null;

  let html = pageHeaderHtml(
    'Barang Masuk',
    'Masukkan nomor plat mobil, scan atau ketik barcode/SKU, lalu isi Qty dan simpan barang masuk.'
  );

  html +=
    '<datalist id="dl-lokasi">' + locOpts + '</datalist>' +
    '<datalist id="dl-master-bc">' + bcOpts + '</datalist>';

  // FORM INPUT SEDERHANA STOCKKEEPER (EXACT ORDER 1..10)
  html +=
    '<div class="card' + (editItem ? ' masuk-edit-card' : '') + '">' +
    '<div class="card-header">' +
    '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">' +
    '<h2 class="card-title">' + (editItem ? 'Edit Barang Masuk' : 'Input Barang Masuk') + '</h2>' +
    (editItem ? '<span class="badge badge-warn">Mode Edit</span>' : '') +
    '</div>' +
    '<div>' +
    (!editItem && latestEditableRow
      ? '<button type="button" class="btn btn-sm" id="in-edit-last-btn">Edit Input Terakhir</button>'
      : '') +
    '</div>' +
    '</div>' +
    '<form id="form-masuk-sk" class="form-grid" autocomplete="off">' +
    // 1. PIC Stockkeeper (dapat diketik sendiri / diubah, default akun yang login)
    '<div class="field"><label for="sk-pic">PIC Stockkeeper *</label>' +
    '<input id="sk-pic" type="text" class="input" maxlength="120" value="' + esc(defaultPic) + '" placeholder="Ketik nama PIC Stockkeeper" required /></div>' +
    // 2. Nomor Plat Mobil (wajib, dipertahankan selama sesi)
    '<div class="field"><label for="sk-plate">Nomor Plat Mobil *</label>' +
    '<input id="sk-plate" type="text" class="input mono" maxlength="64" autocapitalize="characters" enterkeyhint="next" placeholder="Mis. B 1234 ABC" value="' +
    esc(defaultPlate) +
    '" required' + (isEditingArrivalLinked ? ' readonly' : '') + ' />' +
    (!editItem
      ? '<div class="muted" style="font-size:11px;margin-top:3px">Nomor plat dipertahankan selama sesi input mobil yang sama.</div>'
      : '') +
    '</div>' +
    // 3. Barcode (scan kamera atau ketik manual)
    '<div class="field span-2"><label for="sk-bc">Barcode *</label>' +
    '<div class="scan-row">' +
    '<input id="sk-bc" type="text" class="input mono" list="dl-master-bc" value="' + esc(defaultBc) +
    '" placeholder="Scan kamera atau ketik barcode / SKU…" autocapitalize="characters" enterkeyhint="next" autocomplete="off" required' +
    (isEditingArrivalLinked ? ' readonly' : '') + ' />' +
    '<button type="button" class="btn" id="sk-cam-btn" title="Scan dengan kamera"' +
    (isEditingArrivalLinked ? ' disabled' : '') + '>Scan Kamera</button>' +
    '</div></div>' +
    // 4. SKU (otomatis dari Master Barang)
    '<div class="field"><label for="sk-sku">SKU *</label>' +
    '<input id="sk-sku" type="text" class="input mono" value="' + esc(defaultSku) +
    '" placeholder="Otomatis dari Master Barang" required' + (isEditingArrivalLinked ? ' readonly' : '') + ' /></div>' +
    // 5. Nama Barang (otomatis dari Master Barang)
    '<div class="field"><label for="sk-nama">Nama Barang *</label>' +
    '<input id="sk-nama" type="text" class="input" value="' + esc(defaultNama) +
    '" placeholder="Otomatis dari Master Barang" required' + (isEditingArrivalLinked ? ' readonly' : '') + ' /></div>' +
    // 6. Lokasi (opsional)
    '<div class="field"><label for="sk-lok">Lokasi (opsional)</label>' +
    '<input id="sk-lok" type="text" class="input" list="dl-lokasi" value="' + esc(defaultLok) +
    '" autocapitalize="characters" enterkeyhint="next" placeholder="Kosongkan jika belum ditentukan" autocomplete="off" /></div>' +
    // 7. Expiry Date (opsional)
    '<div class="field"><label for="sk-exp">Expiry Date (opsional)</label>' +
    '<input id="sk-exp" type="date" class="input" value="' + esc(defaultExp) + '" /></div>' +
    // 8. Qty (wajib diisi)
    '<div class="field"><label for="sk-qty">Qty *</label>' +
    '<input id="sk-qty" type="text" inputmode="decimal" enterkeyhint="done" class="input num" value="' + esc(defaultQty) +
    '" placeholder="0" required /></div>' +
    // 9. Keterangan (opsional)
    '<div class="field"><label for="sk-ket">Keterangan (opsional)</label>' +
    '<input id="sk-ket" type="text" class="input" maxlength="500" value="' + esc(defaultKet) +
    '" placeholder="Catatan tambahan (opsional)" /></div>' +
    // 10. Tombol Simpan Barang Masuk
    '<div class="field span-2"><div style="display:flex;gap:8px;flex-wrap:wrap">' +
    '<button type="submit" class="btn btn-primary" id="sk-submit-btn">' +
    (editItem ? 'Simpan Perubahan' : 'Simpan Barang Masuk') +
    '</button>' +
    (editItem ? '<button type="button" class="btn" id="sk-cancel-edit-btn">Batal</button>' : '') +
    '</div></div>' +
    '</form>' +
    '<div id="sk-warn" class="muted" style="font-size:12px;margin-top:6px"></div>' +
    '<div id="sk-exp-warn" style="margin-top:6px"></div>' +
    '</div>';

  // RIWAYAT INPUT STOCKKEEPER
  const q = appState.searchState.masuk.trim().toUpperCase();
  const rowsSk = allMasuk.filter((r: any) => {
    if (!matchesDatePeriod(r.tgl, appState.masukPeriod, appState.masukFrom, appState.masukTo)) return false;
    const done = isMasukAncanthoDone(r);
    if (appState.masukStatus === 'pending' && done) return false;
    if (appState.masukStatus === 'done' && !done) return false;
    if (!q) return true;
    return [
      r.vehicle_plate_number,
      r.noPlat,
      r.by,
      getRecordCreator(r),
      r.barcode,
      r.sku,
      r.nama,
      r.lok,
      r.exp,
      r.ket,
      r.tgl,
      getRecordTxTimestamp(r),
    ]
      .join(' ')
      .toUpperCase()
      .includes(q);
  });
  const shownSk = rowsSk.slice(0, 100);
  const masukPeriodLabel = getPeriodLabel(appState.masukPeriod, appState.masukFrom, appState.masukTo);

  html +=
    '<div class="card">' +
    '<div class="card-header">' +
    '<h2 class="card-title">Riwayat Input Stockkeeper</h2>' +
    '<span class="muted" style="font-size:12px">' + shownSk.length + '/' + rowsSk.length + ' transaksi · ' + esc(masukPeriodLabel) + '</span>' +
    '</div>' +
    '<div class="toolbar">' +
    '<div class="search-wrap" style="flex:1;min-width:220px"><input id="search-masuk" type="search" class="input" placeholder="Cari nomor plat mobil, SKU, barcode, atau nama barang…" value="' +
    esc(appState.searchState.masuk) +
    '" /><span class="search-kbd">/</span></div>' +
    '<select id="masuk-period-filt" class="input filter-select" aria-label="Filter Periode Barang Masuk">' +
    '<option value="all"' + (appState.masukPeriod === 'all' ? ' selected' : '') + '>Semua Waktu</option>' +
    '<option value="today"' + (appState.masukPeriod === 'today' ? ' selected' : '') + '>Hari Ini</option>' +
    '<option value="week"' + (appState.masukPeriod === 'week' ? ' selected' : '') + '>7 Hari Terakhir</option>' +
    '<option value="month"' + (appState.masukPeriod === 'month' ? ' selected' : '') + '>Bulan Ini</option>' +
    '<option value="prev_month"' + (appState.masukPeriod === 'prev_month' ? ' selected' : '') + '>Bulan Lalu</option>' +
    '<option value="custom"' + (appState.masukPeriod === 'custom' ? ' selected' : '') + '>Rentang Tanggal</option>' +
    '</select>' +
    (appState.masukPeriod === 'custom'
      ? '<input id="masuk-from" type="date" class="input filter-date" value="' + esc(appState.masukFrom || '') + '" aria-label="Dari tanggal" />' +
        '<input id="masuk-to" type="date" class="input filter-date" value="' + esc(appState.masukTo || '') + '" aria-label="Sampai tanggal" />'
      : '') +
    '<select id="masuk-status-filt" class="input filter-select" aria-label="Filter Status">' +
    '<option value="all"' + (appState.masukStatus === 'all' ? ' selected' : '') + '>Semua Status</option>' +
    '<option value="pending"' + (appState.masukStatus === 'pending' ? ' selected' : '') + '>Menunggu Admin</option>' +
    '<option value="done"' + (appState.masukStatus === 'done' ? ' selected' : '') + '>Sudah Done</option>' +
    '</select>' +
    '</div>' +
    '<div class="table-wrap"><table><thead><tr>' +
    '<th>Nomor Plat Mobil</th>' +
    '<th>PIC Stockkeeper</th>' +
    '<th>Barcode / SKU</th>' +
    '<th>Nama Barang</th>' +
    '<th>Lokasi</th>' +
    '<th>Expiry Date</th>' +
    '<th class="right">Qty</th>' +
    '<th>Waktu Transaksi</th>' +
    '<th>Status</th>' +
    '<th>Keterangan</th>' +
    '<th class="right">Aksi</th>' +
    '</tr></thead><tbody>';

  if (shownSk.length === 0) {
    html += '<tr><td colspan="11" class="muted" style="text-align:center;padding:24px">Belum ada riwayat transaksi barang masuk.</td></tr>';
  } else {
    shownSk.forEach((r: any) => {
      const isDone = isMasukAncanthoDone(r);
      const isEditingRow = Boolean(editItem && editItem.id === r.id);
      const plateStr = normalizeVehiclePlate(r.vehicle_plate_number || r.noPlat || '');
      let expBadge = '';
      if (r.exp) {
        const ei = classifyExpiry(r.exp, expMonths);
        expBadge = ' <span class="badge ' + ei.badgeCls + '">' + esc(ei.label) + '</span>';
      }
      const txTime = getRecordTxTimestamp(r);
      const creator = r.by || getRecordCreator(r);

      html +=
        '<tr' + (isEditingRow ? ' class="tr-highlight"' : '') + '>' +
        '<td>' + (plateStr ? '<span class="va-plate-badge">' + esc(plateStr) + '</span>' : '<span class="muted">—</span>') + '</td>' +
        '<td><div class="va-pic-cell"><strong>' + esc(creator) + '</strong>' +
        (!isDone
          ? '<button type="button" class="btn btn-sm va-pic-edit-btn" data-edit-pic="' + esc(r.id) + '" title="Ubah nama PIC Stockkeeper">Ubah PIC</button>'
          : '') +
        '</div></td>' +
        '<td class="mono"><div style="font-weight:700;font-size:12px">' + esc(r.sku || '-') + '</div>' +
        (r.barcode ? '<div class="muted" style="font-size:11.5px">' + esc(r.barcode) + '</div>' : '') + '</td>' +
        '<td>' + esc(r.nama || '-') + '</td>' +
        '<td>' +
        (r.lok
          ? '<span class="masuk-loc-pill">' + esc(r.lok) + '</span>'
          : '<form data-assign-lokasi="' + esc(r.id) + '" style="display:flex;gap:4px;align-items:center">' +
            '<input class="input" name="lokasi" list="dl-lokasi" aria-label="Lokasi barang" placeholder="Lokasi" style="min-width:92px" required />' +
            '<button class="btn btn-sm" type="submit">Simpan</button></form>') +
        '</td>' +
        '<td class="num">' + (r.exp ? esc(r.exp) + expBadge : '<span class="muted">-</span>') + '</td>' +
        '<td class="right num"><strong>+' + fmtNum(r.qty) + '</strong></td>' +
        '<td class="mono ts-cell">' + esc(txTime) + '</td>' +
        '<td>' +
        (isDone
          ? '<span class="badge badge-ok">✓ Done</span>'
          : '<span class="badge badge-warn">Menunggu Admin</span>') +
        '</td>' +
        '<td>' + esc(r.ket || '') + '</td>' +
        '<td class="right" style="white-space:nowrap">' +
        '<button type="button" class="btn btn-sm" data-detail-masuk="' + esc(r.id) + '">Detail</button> ' +
        (isDone
          ? '<span class="muted" style="font-size:11.5px">Terkunci</span>'
          : '<button type="button" class="btn btn-sm" data-edit-masuk="' + esc(r.id) + '">Edit</button> ' +
            '<button type="button" class="btn btn-sm btn-danger" data-del-masuk="' + esc(r.id) + '">Hapus</button>') +
        '</td>' +
        '</tr>';
    });
  }
  html += '</tbody></table></div></div>';

  root.innerHTML = html;

  // Bind Stockkeeper form controls
  const picEl = byId<HTMLInputElement>('sk-pic')!;
  const plateEl = byId<HTMLInputElement>('sk-plate')!;
  const bcEl = byId<HTMLInputElement>('sk-bc')!;
  const skuEl = byId<HTMLInputElement>('sk-sku')!;
  const namaEl = byId<HTMLInputElement>('sk-nama')!;
  const lokEl = byId<HTMLInputElement>('sk-lok')!;
  const expEl = byId<HTMLInputElement>('sk-exp')!;
  const qtyEl = byId<HTMLInputElement>('sk-qty')!;
  const ketEl = byId<HTMLInputElement>('sk-ket')!;
  const warnEl = byId<HTMLElement>('sk-warn')!;
  const expWarnEl = byId<HTMLElement>('sk-exp-warn')!;
  const submitBtn = byId<HTMLButtonElement>('sk-submit-btn')!;

  picEl.addEventListener('input', () => {
    if (!editItem) appState.masukStockkeeperName = picEl.value;
  });

  plateEl.addEventListener('blur', () => {
    const norm = normalizeVehiclePlate(plateEl.value);
    plateEl.value = norm;
    if (!editItem) sessionVehiclePlate = norm;
  });
  plateEl.addEventListener('input', () => {
    if (!editItem) sessionVehiclePlate = normalizeVehiclePlate(plateEl.value);
  });
  plateEl.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      plateEl.value = normalizeVehiclePlate(plateEl.value);
      if (!editItem) sessionVehiclePlate = plateEl.value;
      bcEl.focus();
    }
  });

  function checkInputExpiry() {
    const ev = parseExpDate(expEl.value);
    if (!ev) {
      expWarnEl.innerHTML = '';
      return null;
    }
    const info = classifyExpiry(ev, expMonths);
    if (info.isAlert) {
      expWarnEl.innerHTML =
        '<div class="inline-alert ' + (info.status === 'ok' ? 'ok' : info.status === 'warn' ? 'warn' : 'err') + '">' +
        '⚠️ <strong>DETEKSI EXPIRE &lt; ' + expMonths + ' BULAN:</strong> ' + esc(info.label) + ' (' + esc(ev) + ').' +
        '</div>';
    } else {
      expWarnEl.innerHTML = '<div class="inline-alert ok">✅ Masa expire aman (' + esc(info.label) + ').</div>';
    }
    return info;
  }

  function lookupBarcode() {
    const code = normBarcode(bcEl.value);
    const product = findMasterByBarcode(activeMaster, code) || findMasterBySku(activeMaster, code);
    if (product) {
      skuEl.value = normSku(product.sku);
      namaEl.value = product.nama || '';
      warnEl.textContent = '';
    } else if (!editItem) {
      skuEl.value = '';
      namaEl.value = '';
      warnEl.textContent = code
        ? 'Barcode belum ada di Master Barang. Isi SKU dan Nama Barang secara manual.'
        : '';
    }
    return product;
  }

  checkInputExpiry();
  expEl.addEventListener('click', openExpiryPicker);
  expEl.addEventListener('input', checkInputExpiry);
  bcEl.addEventListener('input', lookupBarcode);

  function handleBarcodeScanComplete() {
    const product = lookupBarcode();
    playBeep(Boolean(product));
    (product ? qtyEl : skuEl).focus();
  }

  byId('sk-cam-btn')?.addEventListener('click', () => {
    openCameraScanner((code: string) => {
      bcEl.value = code;
      handleBarcodeScanComplete();
    });
  });

  bcEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleBarcodeScanComplete();
    }
  });

  const editLastBtn = byId('in-edit-last-btn');
  if (editLastBtn && latestEditableRow) {
    editLastBtn.addEventListener('click', () => {
      appState.masukEditId = latestEditableRow.id;
      renderApp();
      setTimeout(() => {
        const qInp = byId<HTMLInputElement>('sk-qty');
        if (qInp) {
          qInp.focus();
          qInp.select();
        }
      }, 20);
    });
  }

  const cancelEditBtn = byId('sk-cancel-edit-btn');
  if (cancelEditBtn) {
    cancelEditBtn.addEventListener('click', () => {
      appState.masukEditId = '';
      renderApp();
    });
  }

  let isSubmitting = false;
  byId('form-masuk-sk')!.addEventListener('submit', (e) => {
    e.preventDefault();
    if (isSubmitting) return;

    const picName = picEl.value.trim().slice(0, 120);
    const plate = normalizeVehiclePlate(plateEl.value);
    const bc = normBarcode(bcEl.value);
    const sku = normSku(skuEl.value);
    const nama = namaEl.value.trim();
    const lok = normLoc(lokEl.value);
    const exp = expEl.value ? parseExpDate(expEl.value) : '';
    const qty = parseQty(qtyEl.value);
    const ket = ketEl.value.trim().slice(0, 500);

    if (!picName) {
      playBeep(false);
      showToast('Nama PIC Stockkeeper wajib diisi', 'warn');
      picEl.focus();
      return;
    }

    if (!isValidVehiclePlateInput(plate)) {
      playBeep(false);
      showToast('Nomor Plat Mobil wajib diisi dengan format yang valid (contoh: B 1234 ABC)', 'warn');
      plateEl.focus();
      return;
    }
    if (!bc && !sku) {
      playBeep(false);
      showToast('Barcode atau SKU wajib diisi', 'warn');
      bcEl.focus();
      return;
    }
    if (!sku || !nama) {
      playBeep(false);
      showToast('SKU dan Nama Barang wajib terisi', 'warn');
      (!sku ? skuEl : namaEl).focus();
      return;
    }
    if (!(qty > 0)) {
      playBeep(false);
      showToast('Qty harus lebih dari 0', 'warn');
      qtyEl.focus();
      return;
    }

    // Prevent rapid double-click duplicate transactions
    const fp = JSON.stringify([editItem ? editItem.id : 'new', plate, bc || sku, sku, qty, lok, exp, ket]);
    const nowMs = Date.now();
    if (!editItem && fp === lastSubmitFingerprint && nowMs - lastSubmitAtMs < 800) {
      return;
    }

    isSubmitting = true;
    submitBtn.disabled = true;
    lastSubmitFingerprint = fp;
    lastSubmitAtMs = nowMs;

    try {
      appState.masukStockkeeperName = picName;
      if (!editItem) sessionVehiclePlate = plate;

      const dNow = curData();
      if (editItem) {
        const idx = (dNow.masuk || []).findIndex((x: any) => x.id === editItem!.id);
        if (idx < 0) {
          showToast('Baris barang masuk sudah tidak tersedia', 'warn');
          appState.masukEditId = '';
          renderApp();
          return;
        }
        const target = dNow.masuk[idx];
        if (isMasukAncanthoDone(target)) {
          showToast('Transaksi sudah disetujui Admin dan terkunci', 'warn');
          appState.masukEditId = '';
          renderApp();
          return;
        }
        const beforeSnap = Object.assign({}, target);
        if (target.inboundLineId) {
          Object.assign(target, { by: picName, lok, exp, qty, ket });
        } else {
          Object.assign(target, {
            by: picName,
            vehicle_plate_number: plate,
            noPlat: plate,
            barcode: bc || sku,
            sku,
            nama,
            lok,
            exp,
            qty,
            ket,
          });
        }
        stampUpdateMetadata(target, beforeSnap, { actor: picName });
        if (exp) {
          syncMasukBatchQty(dNow, target);
        } else {
          dNow.batches = (dNow.batches || []).filter((b: any) => b.masukId !== target.id);
        }
        recordAuditEvent(dNow, {
          module: 'BARANG_MASUK',
          action: 'UPDATE',
          entityId: target.id,
          entityLabel: plate + ' · ' + target.sku,
          actor: picName,
          summary: 'Edit Barang Masuk [' + plate + '] ' + (target.nama || target.sku) + ' (Qty ' + fmtNum(target.qty) + ')',
          before: beforeSnap,
          after: target,
        });
        writeWarehouseData(appState.W.cur, dNow);
        appState.masukEditId = '';
        playBeep(true);
        showToast('Perubahan barang masuk disimpan', 'ok');
        renderApp();
        return;
      }

      const createdRow = stampCreateMetadata(
        {
          id: uid(),
          noDoc: '',
          vehicle_plate_number: plate,
          noPlat: plate,
          tgl: todayISO(),
          barcode: bc || sku,
          sku,
          nama,
          lok,
          qty,
          inboundQty: null,
          batch: '',
          exp,
          ket,
          by: picName,
          n: 1,
          ancanthoDone: false,
          ancanthoBy: '',
          ancanthoKet: '',
          ancanthoAt: '',
        },
        { actor: picName }
      );
      dNow.masuk.push(createdRow);

      let expAlertHit = false;
      if (exp) {
        syncMasukBatchQty(dNow, createdRow);
        expAlertHit = classifyExpiry(exp, dNow.expMonths || 7).isAlert;
      }
      recordAuditEvent(dNow, {
        module: 'BARANG_MASUK',
        action: 'CREATE',
        entityId: createdRow.id,
        entityLabel: plate + ' · ' + createdRow.sku,
        actor: picName,
        summary: 'Input Barang Masuk [' + plate + '] ' + createdRow.nama + ' (+' + fmtNum(qty) + ' PCS)',
        after: createdRow,
      });

      writeWarehouseData(appState.W.cur, dNow);
      if (expAlertHit) {
        playBeep(false);
        showToast('Tersimpan [' + plate + '] (+' + fmtNum(qty) + ' PCS) — PERHATIAN: Expire < ' + (dNow.expMonths || 7) + ' bulan!', 'warn');
      } else {
        playBeep(true);
        showToast('Barang masuk tersimpan [' + plate + '] (+' + fmtNum(qty) + ' PCS)', 'ok');
      }
      renderApp();
      setTimeout(() => {
        const nextBc = byId<HTMLInputElement>('sk-bc');
        if (nextBc) nextBc.focus();
      }, 20);
    } finally {
      isSubmitting = false;
      submitBtn.disabled = false;
    }
  });

  // Bind Stockkeeper Riwayat actions
  root.querySelectorAll('form[data-assign-lokasi]').forEach((form: any) => {
    form.addEventListener('submit', (event: Event) => {
      event.preventDefault();
      const lokasi = normLoc(form.elements.lokasi.value);
      if (!lokasi) { showToast('Isi lokasi dulu', 'warn'); return; }
      const current = curData();
      const row = filterActiveRecords(current.masuk).find((item: any) => item.id === form.dataset.assignLokasi);
      if (!row || normLoc(row.lok)) {
        showToast('Data sudah berubah. Cek kembali baris ini.', 'warn');
        renderApp();
        return;
      }
      if (isMasukAncanthoDone(row)) {
        showToast('Transaksi sudah terkunci oleh Admin.', 'warn');
        renderApp();
        return;
      }
      const before = Object.assign({}, row);
      row.lok = lokasi;
      stampUpdateMetadata(row, before, { actor: loggedInPic });
      if (row.exp) syncMasukBatchQty(current, row);
      recordAuditEvent(current, {
        module: 'BARANG_MASUK',
        action: 'UPDATE',
        entityId: row.id,
        entityLabel: row.sku,
        actor: loggedInPic,
        summary: 'Isi lokasi barang masuk: ' + lokasi,
        before,
        after: row,
      });
      writeWarehouseData(appState.W.cur, current);
      showToast('Lokasi tersimpan: ' + lokasi, 'ok');
      renderApp();
    });
  });

  root.querySelectorAll('[data-edit-pic]').forEach((b) => {
    b.addEventListener('click', () => {
      const id = b.getAttribute('data-edit-pic');
      if (id) openEditPicModal(root, id, true, b as HTMLElement);
    });
  });

  root.querySelectorAll('[data-detail-masuk]').forEach((b) => {
    b.addEventListener('click', () => {
      const id = b.getAttribute('data-detail-masuk');
      const row = allMasuk.find((x: any) => x.id === id);
      if (row) openTransactionDetailModal(row, { moduleLabel: 'BARANG MASUK' });
    });
  });

  root.querySelectorAll('[data-edit-masuk]').forEach((b) => {
    b.addEventListener('click', () => {
      appState.masukEditId = b.getAttribute('data-edit-masuk') || '';
      renderApp();
      window.scrollTo({ top: 0, behavior: 'smooth' });
      setTimeout(() => {
        const qInp = byId<HTMLInputElement>('sk-qty');
        if (qInp) {
          qInp.focus();
          qInp.select();
        }
      }, 30);
    });
  });

  root.querySelectorAll('[data-del-masuk]').forEach((b) => {
    b.addEventListener('click', () => {
      const id = b.getAttribute('data-del-masuk');
      if (appState.masukEditId === id) appState.masukEditId = '';
      removeTxSafely('masuk', id);
    });
  });

  const searchIn = byId<HTMLInputElement>('search-masuk');
  if (searchIn) {
    const applyMasukSearch = debounceFn(() => {
      const wasFocused = document.activeElement && document.activeElement.id === 'search-masuk';
      renderApp();
      if (wasFocused) {
        const s = byId<HTMLInputElement>('search-masuk');
        if (s) { s.focus(); s.setSelectionRange(s.value.length, s.value.length); }
      }
    }, 220);
    searchIn.addEventListener('input', (e) => {
      appState.searchState.masuk = targetEl(e).value;
      applyMasukSearch();
    });
  }

  const masukPeriodEl = byId<HTMLSelectElement>('masuk-period-filt');
  if (masukPeriodEl) {
    masukPeriodEl.addEventListener('change', () => {
      appState.masukPeriod = masukPeriodEl.value || 'all';
      renderApp();
    });
  }
  const masukStatusEl = byId<HTMLSelectElement>('masuk-status-filt');
  if (masukStatusEl) {
    masukStatusEl.addEventListener('change', () => {
      appState.masukStatus = masukStatusEl.value || 'all';
      renderApp();
    });
  }
  const masukFromEl = byId<HTMLInputElement>('masuk-from');
  if (masukFromEl) {
    masukFromEl.addEventListener('change', () => {
      appState.masukFrom = masukFromEl.value || '';
      renderApp();
    });
  }
  const masukToEl = byId<HTMLInputElement>('masuk-to');
  if (masukToEl) {
    masukToEl.addEventListener('change', () => {
      appState.masukTo = masukToEl.value || '';
      renderApp();
    });
  }
}

// =========================================================================
// MAIN RENDERER (ROUTING BERDASARKAN ROLE)
// =========================================================================
export function renderMasuk(root, d) {
  if (getEffectiveRole() === 'stockkeeper') {
    renderStockkeeperMasuk(root, d);
    return;
  }

  // === ADMIN & SUPER ADMIN VIEW (WORKFLOW LENGKAP TETAP UTUH) ===
  var activeMaster = filterActiveRecords(d.master);
  var locOpts = d.lokasi.map(function (l) { return '<option value="' + esc(l) + '">'; }).join('');
  var bcOpts = activeMaster.map(function (m) { return '<option value="' + esc(m.barcode) + '">' + esc(m.sku + ' — ' + m.nama) + '</option>'; }).join('');
  var expMonths = Number(d.expMonths || 7);

  var allMasuk = filterActiveRecords(d.masuk).slice().reverse();

  var arrivals = buildVehicleArrivals(d.inboundRegister, d.masuk);
  var activeArrivalsCount = arrivals.filter(function (a) { return a.status !== 'SELESAI'; }).length;

  var q = appState.searchState.masuk.trim().toUpperCase();
  var editItem = appState.masukEditId ? allMasuk.find(function (x) { return x.id === appState.masukEditId; }) : null;
  if (appState.masukEditId && !editItem) appState.masukEditId = '';

  if (editItem) {
    masukMode = 'manual';
  } else if (masukMode === null) {
    masukMode = arrivals.length > 0 ? 'arrival' : 'manual';
  }

  var selectedArrival = selectedArrivalKey
    ? arrivals.find(function (a) { return a.arrivalKey === selectedArrivalKey; }) || null
    : null;
  if (selectedArrivalKey && !selectedArrival) {
    selectedArrivalKey = '';
    selectedLineId = '';
    multiMatchLineIds = [];
  }
  var selectedLine = findLineInArrival(selectedArrival, selectedLineId);
  if (selectedLineId && !selectedLine) {
    selectedLineId = '';
  }

  var headerActions = '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
    '<button type="button" class="btn btn-primary btn-sm" id="open-bulk-masuk-btn">' + iconSvg('table') + '<span>Bulk Masuk</span></button>' +
    '<button type="button" class="btn btn-wa btn-sm" id="masuk-wa-btn">' + iconSvg('whatsapp') + '<span>Slip WA</span></button>' +
    '</div>';

  var html = pageHeaderHtml(
    'Barang Masuk',
    'Monitoring input barang masuk Stockkeeper, input penerimaan kedatangan mobil, atau input manual.',
    headerActions
  );

  html += '<div class="va-tabs" role="tablist" aria-label="Mode Barang Masuk">' +
    '<button type="button" class="btn' + (masukMode === 'arrival' ? ' btn-primary' : '') + '" data-masuk-mode="arrival">' +
    'Penerimaan Kedatangan Mobil (' + fmtNum(activeArrivalsCount) + ' Aktif)' +
    '</button>' +
    '<button type="button" class="btn' + (masukMode === 'manual' ? ' btn-primary' : '') + '" data-masuk-mode="manual">' +
    (editItem ? 'Edit Barang Masuk' : 'Input Manual Barang Masuk') +
    '</button>' +
    '</div>';

  html += '<datalist id="dl-lokasi">' + locOpts + '</datalist>' +
    '<datalist id="dl-master-bc">' + bcOpts + '</datalist>';

  if (masukMode === 'arrival') {
    if (!selectedArrival) {
      var qTruck = arrivalSearchSk.trim().toLowerCase();
      var visibleTrucks = arrivals.filter(function (a) {
        if (!showCompletedArrivalsSk && a.status === 'SELESAI') return false;
        if (!qTruck) return true;
        var hay = [
          a.vehiclePlate,
          a.driverName,
          a.tgl,
          a.suppliers.join(' '),
          ...a.sjs.flatMap(function (sj) {
            return [
              sj.sjNumber,
              ...sj.pos.flatMap(function (po) {
                return [
                  po.poNumber,
                  ...po.lines.flatMap(function (ln) { return [ln.line.sku, ln.line.barcode, ln.line.nama]; }),
                ];
              }),
            ];
          }),
        ].join(' ').toLowerCase();
        return hay.includes(qTruck);
      });

      html += '<div class="card">' +
        '<div class="card-header">' +
        '<div><h2 class="card-title">Daftar Kedatangan Mobil</h2>' +
        '<p class="muted" style="margin:2px 0 0;font-size:12.5px">Pilih nomor plat kendaraan untuk melihat seluruh SJ, PO, SKU, Qty dokumen, serta progres input Stockkeeper.</p></div>' +
        '</div>' +
        '<div class="toolbar">' +
        '<div class="search-wrap" style="flex:1;min-width:220px"><input id="va-sk-truck-search" type="search" class="input" placeholder="Cari nomor plat, driver, No. SJ, No. PO, SKU…" value="' + esc(arrivalSearchSk) + '" /></div>' +
        '<label style="display:inline-flex;align-items:center;gap:6px;font-size:12.5px;font-weight:600;cursor:pointer"><input id="va-sk-show-done" type="checkbox"' + (showCompletedArrivalsSk ? ' checked' : '') + ' /> Tampilkan Mobil Selesai (Done)</label>' +
        '</div>';

      if (visibleTrucks.length === 0) {
        html += '<div class="empty-state" style="padding:26px 14px">' +
          '<h3>' + (arrivals.length === 0 ? 'Belum ada kedatangan mobil terdaftar' : 'Tidak ada kedatangan mobil yang sesuai filter') + '</h3>' +
          '<p class="muted">' + (arrivals.length === 0
            ? 'Buat kedatangan mobil di menu Surat Jalan, atau gunakan tab Input Manual Barang Masuk.'
            : 'Aktifkan "Tampilkan Mobil Selesai" atau ubah kata kunci pencarian.') + '</p>' +
          '</div>';
      } else {
        html += '<div class="va-sk-grid">';
        visibleTrucks.forEach(function (arr) {
          var fillCls = arr.status === 'SELESAI' || arr.status === 'COCOK'
            ? ' is-ok'
            : arr.status === 'SELISIH'
              ? ' is-err'
              : arr.status === 'PROSES'
                ? ''
                : ' is-warn';
          html += '<button type="button" class="va-sk-truck-card" data-sk-open-arrival="' + esc(arr.arrivalKey) + '">' +
            '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">' +
            '<span class="va-plate-badge">' + esc(arr.vehiclePlate || 'TANPA PLAT') + '</span>' +
            '<span class="badge ' + esc(arr.statusBadgeCls) + '">' + esc(arr.statusLabel) + '</span>' +
            '</div>' +
            '<div style="display:flex;flex-wrap:wrap;gap:6px">' +
            '<span class="va-pill is-sj">' + fmtNum(arr.totalSj) + ' SJ</span>' +
            '<span class="va-pill is-po">' + fmtNum(arr.totalPo) + ' PO</span>' +
            '<span class="va-pill">' + fmtNum(arr.totalLines) + ' SKU</span>' +
            '</div>' +
            '<div class="muted" style="font-size:12.5px">' +
            'Tgl: <strong>' + esc(formatDateIdSk(arr.tgl)) + '</strong> · Driver: <strong>' + esc(arr.driverName || '—') + '</strong>' +
            '<div style="margin-top:2px">Supplier: ' + esc(arr.suppliers.join(', ') || '—') + '</div>' +
            '</div>' +
            '<div class="va-progress-box" style="width:100%">' +
            '<div class="va-progress-nums">' +
            '<span>Aktual <strong>' + fmtNum(arr.totalReceivedQty) + '</strong> / Dok <strong>' + fmtNum(arr.totalExpectedQty) + '</strong> PCS</span>' +
            '<span><strong>' + arr.progressPct + '%</strong></span>' +
            '</div>' +
            '<div class="va-progress-track"><div class="va-progress-fill' + fillCls + '" style="width:' + arr.progressPct + '%"></div></div>' +
            '</div>' +
            '</button>';
        });
        html += '</div>';
      }
      html += '</div>';
    } else {
      var arr = selectedArrival;
      var skNameDefault = appState.masukStockkeeperName || appState.W.user || '';
      var lokDefault = appState.scanPref.lockLoc ? appState.scanPref.lastLoc : '';
      var fillClsDet = arr.status === 'SELESAI' || arr.status === 'COCOK'
        ? ' is-ok'
        : arr.status === 'SELISIH'
          ? ' is-err'
          : arr.status === 'PROSES'
            ? ''
            : ' is-warn';

      html += '<div class="card" style="margin-bottom:14px">' +
        '<div class="toolbar" style="justify-content:space-between;align-items:center;margin-bottom:10px">' +
        '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">' +
        '<button type="button" class="btn btn-sm" id="va-sk-back-btn">← Pilih Mobil Lain</button>' +
        '<span class="va-plate-badge">' + esc(arr.vehiclePlate || 'TANPA PLAT') + '</span>' +
        '<span class="badge ' + esc(arr.statusBadgeCls) + '">' + esc(arr.statusLabel) + '</span>' +
        '<span class="va-pill is-sj">' + fmtNum(arr.totalSj) + ' SJ</span>' +
        '<span class="va-pill is-po">' + fmtNum(arr.totalPo) + ' PO</span>' +
        '<span class="va-pill">' + fmtNum(arr.totalLines) + ' SKU</span>' +
        '</div>' +
        '<div class="va-progress-box">' +
        '<div class="va-progress-nums">' +
        '<span>Aktual <strong>' + fmtNum(arr.totalReceivedQty) + '</strong> / Dok <strong>' + fmtNum(arr.totalExpectedQty) + '</strong> PCS</span>' +
        '<span><strong>' + arr.progressPct + '%</strong></span>' +
        '</div>' +
        '<div class="va-progress-track"><div class="va-progress-fill' + fillClsDet + '" style="width:' + arr.progressPct + '%"></div></div>' +
        '</div>' +
        '</div>' +
        '<div class="va-arrival-meta">' +
        '<span>Tanggal: <strong>' + esc(formatDateIdSk(arr.tgl)) + '</strong></span>' +
        '<span>Driver: <strong>' + esc(arr.driverName || '—') + '</strong></span>' +
        '<span>Supplier: <strong>' + esc(arr.suppliers.join(', ') || '—') + '</strong></span>' +
        (arr.ket ? '<span>Catatan Admin: ' + esc(arr.ket) + '</span>' : '') +
        '</div>' +
        '</div>';

      html += '<div class="va-scan-panel">' +
        '<div class="card-header" style="margin-bottom:10px">' +
        '<div><h3 class="card-title" style="margin:0">Scan Barang &amp; Input Qty Aktual</h3>' +
        '<p class="muted" style="margin:2px 0 0;font-size:12px">Scan barcode barang atau klik tombol <strong>Input Aktual</strong> pada baris SJ/PO di bawah.</p></div>' +
        '<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">' +
        '<label style="display:inline-flex;align-items:center;gap:5px;font-size:12.5px;font-weight:600;cursor:pointer"><input id="va-sk-lock-loc" type="checkbox"' + (appState.scanPref.lockLoc ? ' checked' : '') + ' /> Kunci Lokasi</label>' +
        '<label style="display:inline-flex;align-items:center;gap:5px;font-size:12.5px;font-weight:600;cursor:pointer"><input id="va-sk-sound-chk" type="checkbox"' + (appState.soundEnabled ? ' checked' : '') + ' /> Beep</label>' +
        '</div>' +
        '</div>' +
        '<div class="form-grid">' +
        '<div class="field"><label for="va-sk-pic">PIC Penerima *</label><input id="va-sk-pic" type="text" class="input" value="' + esc(skNameDefault) + '" placeholder="Nama petugas penerima" required /></div>' +
        '<div class="field"><label for="va-sk-tgl">Tanggal Penerimaan *</label><input id="va-sk-tgl" type="date" class="input" value="' + esc(todayISO()) + '" required /></div>' +
        '<div class="field span-2"><label for="va-sk-scan">Scan Barcode / Ketik SKU pada Mobil ' + esc(arr.vehiclePlate) + '</label>' +
        '<div class="scan-row">' +
        '<input id="va-sk-scan" type="text" class="input mono" placeholder="Scan barcode atau ketik SKU lalu tekan Enter…" autocapitalize="characters" enterkeyhint="search" autocomplete="off" />' +
        '<button type="button" class="btn" id="va-sk-cam-btn" title="Scan dengan kamera HP">Kamera</button>' +
        '<button type="button" class="btn btn-primary" id="va-sk-find-btn">Cari</button>' +
        '</div></div>' +
        '</div>';

      if (multiMatchLineIds.length > 1) {
        var matchObjs = multiMatchLineIds
          .map(function (id) { return findLineInArrival(arr, id); })
          .filter(Boolean) as VehicleArrivalLineProgress[];
        if (matchObjs.length > 1) {
          html += '<div style="margin-top:10px;display:flex;flex-wrap:wrap;gap:6px;align-items:center">' +
            '<span class="muted" style="font-size:12px">SKU ada di beberapa SJ/PO, pilih target:</span>' +
            matchObjs.map(function (m) {
              var active = m.lineId === selectedLineId ? ' btn-primary' : '';
              return '<button type="button" class="btn btn-sm' + active + '" data-sk-pick-line="' + esc(m.lineId) + '">' +
                esc(m.sjNumber) + ' / ' + esc(m.poNumber) + ' (Sisa ' + fmtNum(m.remainingQty) + ')' +
                '</button>';
            }).join('') +
            '</div>';
        }
      }

      if (selectedLine) {
        var isLineLocked = selectedLine.allReceiptsDone && selectedLine.lineStatus === 'COCOK';
        html += '<div class="va-selected-doc-box">' +
          '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">' +
          '<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">' +
          '<span class="va-pill is-sj">SJ: ' + esc(selectedLine.sjNumber) + '</span>' +
          '<span class="va-pill is-po">PO: ' + esc(selectedLine.poNumber) + '</span>' +
          skLineStatusBadge(selectedLine) +
          '</div>' +
          '<button type="button" class="btn btn-sm" id="va-sk-clear-line">Tutup Form Baris</button>' +
          '</div>' +
          '<div class="va-selected-doc-grid">' +
          '<div class="va-selected-doc-item"><label>SKU</label><strong class="mono">' + esc(selectedLine.line.sku) + '</strong></div>' +
          '<div class="va-selected-doc-item"><label>Barcode</label><strong class="mono">' + esc(selectedLine.line.barcode || '—') + '</strong></div>' +
          '<div class="va-selected-doc-item"><label>Nama Barang</label><strong>' + esc(selectedLine.line.nama || selectedLine.line.sku) + '</strong></div>' +
          '<div class="va-selected-doc-item"><label>Qty Dokumen</label><span class="va-pill is-readonly">' + fmtNum(selectedLine.expectedQty) + ' PCS</span></div>' +
          '<div class="va-selected-doc-item"><label>Sudah Diterima</label><strong>' + fmtNum(selectedLine.receivedQty) + ' PCS</strong></div>' +
          '<div class="va-selected-doc-item"><label>Sisa Target</label><strong>' + fmtNum(selectedLine.remainingQty) + ' PCS</strong></div>' +
          '</div>' +
          '</div>';

        if (isLineLocked) {
          html += '<div class="inline-alert ok">Baris SKU ini sudah cocok dan ditandai <strong>Done</strong>.</div>';
        } else {
          html += '<form id="va-sk-receive-form" class="form-grid">' +
            '<div class="field"><label for="va-sk-qty">Qty Aktual Diterima *</label>' +
            '<input id="va-sk-qty" type="text" inputmode="decimal" enterkeyhint="done" class="input num" value="' + (selectedLine.remainingQty > 0 ? esc(String(selectedLine.remainingQty)) : '') + '" placeholder="Masukkan jumlah aktual" required /></div>' +
            '<div class="field"><label for="va-sk-exp">Expiry Date (opsional)</label>' +
            '<input id="va-sk-exp" type="date" class="input" value="" /></div>' +
            '<div class="field"><label for="va-sk-lok">Lokasi Rak (opsional)</label>' +
            '<input id="va-sk-lok" type="text" class="input" list="dl-lokasi" value="' + esc(lokDefault) + '" autocapitalize="characters" placeholder="Mis. A-01-01" autocomplete="off" /></div>' +
            '<div class="field"><label for="va-sk-ket">Catatan Penerimaan (opsional)</label>' +
            '<input id="va-sk-ket" type="text" class="input" maxlength="500" placeholder="Mis. Kondisi karton baik / parsial" /></div>' +
            '<div class="field span-2"><div style="display:flex;gap:8px;flex-wrap:wrap">' +
            '<button type="submit" class="btn btn-primary">Simpan Progres Penerimaan</button>' +
            '</div></div>' +
            '</form>' +
            '<div id="va-sk-exp-warn"></div>';
        }
      }
      html += '</div>';

      html += '<div class="card">';
      html += '<div class="card-header"><h3 class="card-title">Daftar Surat Jalan (SJ) &amp; PO pada Mobil ' + esc(arr.vehiclePlate) + '</h3>' +
        '<span class="muted" style="font-size:12px">Klik Input Aktual pada baris mana pun untuk mencatat Qty aktual</span></div>';

      arr.sjs.forEach(function (sj) {
        html += '<div class="va-sj-block">' +
          '<div class="va-sj-head">' +
          '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">' +
          '<span class="va-pill is-sj">SJ: ' + esc(sj.sjNumber) + '</span>' +
          '<span class="muted" style="font-size:12.5px">Supplier: <strong>' + esc(sj.supplier || '—') + '</strong></span>' +
          '</div>' +
          '<span style="font-size:12.5px">Aktual <strong>' + fmtNum(sj.totalReceivedQty) + '</strong> / Dok <strong>' + fmtNum(sj.totalExpectedQty) + '</strong> PCS</span>' +
          '</div>';

        sj.pos.forEach(function (po) {
          html += '<div class="va-po-block">' +
            '<div class="va-po-head">' +
            '<span class="va-pill is-po">PO: ' + esc(po.poNumber) + '</span>' +
            '<span class="muted" style="font-size:12px">Aktual <strong>' + fmtNum(po.totalReceivedQty) + '</strong> / Dok <strong>' + fmtNum(po.totalExpectedQty) + '</strong> PCS</span>' +
            '</div>' +
            '<div class="table-wrap"><table><thead><tr>' +
            '<th>SKU &amp; Barcode</th>' +
            '<th>Nama Barang</th>' +
            '<th class="right">Qty Dokumen</th>' +
            '<th class="right">Qty Aktual</th>' +
            '<th class="right">Sisa / Selisih</th>' +
            '<th>Status</th>' +
            '<th class="right">Aksi</th>' +
            '</tr></thead><tbody>';

          po.lines.forEach(function (ln) {
            var isSelected = ln.lineId === selectedLineId;
            var isLocked = ln.allReceiptsDone && ln.lineStatus === 'COCOK';
            var diffCls = ln.variance === 0 ? 'va-diff-ok' : ln.variance < 0 ? 'va-diff-neg' : 'va-diff-pos';
            var chipsHtml = ln.receipts.length
              ? '<div class="va-receipt-chips">' +
                ln.receipts.map(function (r) {
                  return '<span class="va-receipt-chip">+' + fmtNum(r.qty) + (r.lok ? ' · ' + esc(r.lok) : '') + (r.exp ? ' · ' + esc(r.exp) : '') + '</span>';
                }).join('') + '</div>'
              : '';
            html += '<tr' + (isSelected ? ' class="va-row-active"' : '') + '>' +
              '<td class="mono"><div style="font-weight:700">' + esc(ln.line.sku) + '</div><div class="muted" style="font-size:11.5px">' + esc(ln.line.barcode || '—') + '</div></td>' +
              '<td><strong>' + esc(ln.line.nama || ln.line.sku) + '</strong>' + chipsHtml + '</td>' +
              '<td class="right num"><span class="va-pill is-readonly">' + fmtNum(ln.expectedQty) + '</span></td>' +
              '<td class="right num"><strong>' + fmtNum(ln.receivedQty) + '</strong></td>' +
              '<td class="right num"><span class="' + diffCls + '">' + (ln.variance > 0 ? '+' : '') + fmtNum(ln.variance) + '</span></td>' +
              '<td>' + skLineStatusBadge(ln) + '</td>' +
              '<td class="right" style="white-space:nowrap">' +
              (isLocked
                ? '<span class="muted" style="font-size:11.5px">Terkunci</span>'
                : '<button type="button" class="btn btn-sm' + (isSelected ? ' btn-primary' : '') + '" data-sk-pick-line="' + esc(ln.lineId) + '">' +
                  (ln.receivedQty > 0 ? 'Tambah Aktual' : 'Input Aktual') +
                  '</button>') +
              '</td>' +
              '</tr>';
          });
          html += '</tbody></table></div></div>';
        });
        html += '</div>';
      });
      html += '</div>';
    }
  } else {
    var defaultSk = editItem ? (editItem.by || '') : (appState.masukStockkeeperName || appState.W.user || '');
    var defaultPlateAdmin = editItem ? normalizeVehiclePlate(editItem.vehicle_plate_number || editItem.noPlat || '') : sessionVehiclePlate;
    var defaultBc = editItem ? (editItem.barcode || editItem.sku || '') : '';
    var defaultLok = editItem ? (editItem.lok || '') : ((appState.scanPref.lockLoc) ? appState.scanPref.lastLoc : '');
    var defaultExp = editItem ? (editItem.exp || '') : '';
    var defaultQty = editItem ? String(editItem.qty || '') : '';
    var isEditingArrivalLinked = Boolean(editItem && editItem.inboundLineId);
    var latestRow = allMasuk[0] || null;
    var editTxWib = editItem ? getRecordTxTimestamp(editItem) : '';
    html += '<div class="card' + (editItem ? ' masuk-edit-card' : '') + '">' +
      '<div class="card-header">' +
      '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">' +
      '<h2 class="card-title">' + (editItem ? 'Edit Barang Masuk Sebelumnya' : 'Input Manual Barang Masuk') + '</h2>' +
      (editItem ? '<span class="badge badge-warn">Sedang Edit (' + esc(editTxWib) + ')</span>' : '') +
      (isEditingArrivalLinked ? '<span class="va-pill is-sj">Terhubung Kedatangan Mobil (' + esc(editItem.vehicle_plate_number || editItem.noPlat || '') + ')</span>' : '') +
      '</div>' +
      '<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">' +
      (!editItem && latestRow ? '<button type="button" class="btn btn-sm" id="in-edit-last-btn">Edit Input Terakhir</button>' : '') +
      '<label style="display:inline-flex;align-items:center;gap:5px;font-size:12.5px;font-weight:600;cursor:pointer"><input id="in-lock-loc" type="checkbox"' + (appState.scanPref.lockLoc ? ' checked' : '') + ' /> Kunci Lokasi</label>' +
      '<label style="display:inline-flex;align-items:center;gap:5px;font-size:12.5px;font-weight:600;cursor:pointer"><input id="in-sound-chk" type="checkbox"' + (appState.soundEnabled ? ' checked' : '') + ' /> Beep</label>' +
      '</div></div>' +
      '<form id="form-masuk" class="form-grid">' +
      '<div class="field"><label for="in-sk-name">PIC Penerima</label><input id="in-sk-name" type="text" class="input" value="' + esc(defaultSk) + '" placeholder="Mis. Budi / Rina" required /></div>' +
      '<div class="field"><label for="in-plate">Nomor Plat Mobil</label><input id="in-plate" class="input mono" maxlength="64" autocapitalize="characters" placeholder="Mis. B 1234 ABC" value="' + esc(defaultPlateAdmin) + '" /></div>' +
      '<div class="field"><label for="in-doc">No. Dokumen (opsional)</label><input id="in-doc" class="input" maxlength="128"' + (isEditingArrivalLinked ? ' readonly' : '') + ' value="' + esc(editItem ? editItem.noDoc || editItem.po_delivery_number || '' : '') + '" /></div>' +
      '<div class="field"><label for="in-tgl">Tanggal</label><input id="in-tgl" class="input" type="date" required value="' + esc(editItem ? editItem.tgl : todayISO()) + '" /></div>' +
      '<div class="field span-2"><label for="in-bc">Barcode</label><div class="scan-row"><input id="in-bc" type="text" class="input mono" list="dl-master-bc" value="' + esc(defaultBc) + '" placeholder="Scan / ketik barcode produk…" autocapitalize="characters" enterkeyhint="next" autocomplete="off" required' + (isEditingArrivalLinked ? ' readonly' : '') + ' /><button type="button" class="btn" id="in-cam-btn" title="Scan dengan kamera HP"' + (isEditingArrivalLinked ? ' disabled' : '') + '>Kamera</button></div></div>' +
      '<div class="field"><label for="in-sku">SKU</label><input id="in-sku" class="input mono" required' + (isEditingArrivalLinked ? ' readonly' : '') + ' value="' + esc(editItem ? editItem.sku : '') + '" /></div>' +
      '<div class="field"><label for="in-product">Nama Barang</label><input id="in-product" class="input" required' + (isEditingArrivalLinked ? ' readonly' : '') + ' value="' + esc(editItem ? editItem.nama : '') + '" /></div>' +
      '<div class="field"><label for="in-lok">Lokasi (opsional)</label><input id="in-lok" type="text" class="input" list="dl-lokasi" value="' + esc(defaultLok) + '" autocapitalize="characters" enterkeyhint="next" placeholder="Bisa diisi nanti" autocomplete="off" /></div>' +
      '<div class="field"><label for="in-exp">Expiry Date (opsional)</label><input id="in-exp" type="date" class="input" value="' + esc(parseExpDate(defaultExp)) + '" /></div>' +
      '<div class="field"><label for="in-qty">Qty</label><input id="in-qty" type="text" inputmode="decimal" enterkeyhint="done" class="input num" value="' + esc(defaultQty) + '" placeholder="0" required /></div>' +
      '<div class="field span-2"><label for="in-ket">Keterangan (opsional)</label><input id="in-ket" class="input" maxlength="500" value="' + esc(editItem ? editItem.ket || '' : '') + '" /></div>' +
      '<div class="field"><div style="display:flex;gap:8px;flex-wrap:wrap">' +
      '<button type="submit" class="btn btn-primary">' + (editItem ? 'Simpan Perubahan' : 'Simpan Barang Masuk') + '</button>' +
      (editItem ? '<button type="button" class="btn" id="in-cancel-edit-btn">Batal</button>' : '') +
      '</div></div>' +
      '</form>' +
      '<div id="in-warn"></div>' +
      '<div id="in-exp-warn"></div>' +
      '</div>';
  }

  // RIWAYAT ADMIN / SUPER ADMIN
  var rowsSk = allMasuk.filter(function (r) {
    if (!matchesDatePeriod(r.tgl, appState.masukPeriod, appState.masukFrom, appState.masukTo)) return false;
    var done = isMasukAncanthoDone(r);
    if (appState.masukStatus === 'pending' && done) return false;
    if (appState.masukStatus === 'done' && !done) return false;
    if (!q) return true;
    return [
      r.noDoc,
      r.sjNumber,
      r.poNumber,
      r.po_delivery_number,
      r.vehicle_plate_number,
      r.noPlat,
      r.tgl,
      r.ket,
      r.by,
      getRecordCreator(r),
      getRecordTxTimestamp(r),
      getRecordUpdatedTimestamp(r),
      r.barcode,
      r.sku,
      r.nama,
      r.lok,
      r.exp,
      r.ancanthoBy,
      r.ancanthoAt,
      r.ancanthoKet,
    ].join(' ').toUpperCase().indexOf(q) >= 0;
  });
  var shownSk = rowsSk.slice(0, 100);
  var masukPeriodLabel = getPeriodLabel(appState.masukPeriod, appState.masukFrom, appState.masukTo);

  html += '<div class="card"><div class="card-header"><h2 class="card-title">Riwayat Input Barang Masuk</h2><span class="muted" style="font-size:12px">Klik Edit jika ada salah input (' + shownSk.length + '/' + rowsSk.length + ' baris · ' + esc(masukPeriodLabel) + ')</span></div>' +
    '<div class="toolbar">' +
    '<div class="search-wrap"><input id="search-masuk" type="search" class="input" placeholder="Cari nomor plat, stockkeeper, SJ, PO, barcode, produk, lokasi…" value="' + esc(appState.searchState.masuk) + '" /><span class="search-kbd">/</span></div>' +
    '<select id="masuk-period-filt" class="input filter-select" aria-label="Filter Periode Barang Masuk">' +
    '<option value="all"' + (appState.masukPeriod === 'all' ? ' selected' : '') + '>Semua Waktu</option>' +
    '<option value="month"' + (appState.masukPeriod === 'month' ? ' selected' : '') + '>Bulan Ini</option>' +
    '<option value="today"' + (appState.masukPeriod === 'today' ? ' selected' : '') + '>Hari Ini</option>' +
    '<option value="week"' + (appState.masukPeriod === 'week' ? ' selected' : '') + '>7 Hari Terakhir</option>' +
    '<option value="prev_month"' + (appState.masukPeriod === 'prev_month' ? ' selected' : '') + '>Bulan Lalu</option>' +
    '<option value="custom"' + (appState.masukPeriod === 'custom' ? ' selected' : '') + '>Rentang Tanggal</option>' +
    '</select>' +
    (appState.masukPeriod === 'custom'
      ? '<input id="masuk-from" type="date" class="input filter-date" value="' + esc(appState.masukFrom || '') + '" aria-label="Dari tanggal" />' +
        '<input id="masuk-to" type="date" class="input filter-date" value="' + esc(appState.masukTo || '') + '" aria-label="Sampai tanggal" />'
      : '') +
    '<select id="masuk-status-filt" class="input filter-select" aria-label="Filter Status Ancantho">' +
    '<option value="all"' + (appState.masukStatus === 'all' ? ' selected' : '') + '>Semua Status</option>' +
    '<option value="pending"' + (appState.masukStatus === 'pending' ? ' selected' : '') + '>Menunggu Admin</option>' +
    '<option value="done"' + (appState.masukStatus === 'done' ? ' selected' : '') + '>Sudah Done</option>' +
    '</select>' +
    '<button type="button" class="btn btn-primary btn-sm" id="masuk-export-xlsx-btn">' + iconSvg('download') + '<span>Download Excel (.xlsx)</span></button>' +
    '<button type="button" class="btn btn-sm" id="copy-masuk-btn">Salin ke Sheets</button>' +
    '</div>' +
    '<button type="button" id="masuk-bulk-edit" class="btn btn-primary btn-sm" disabled>Bulk Edit (0)</button>' +
    '<div class="table-wrap"><table><thead><tr><th><input type="checkbox" id="masuk-check-all" aria-label="Pilih semua baris yang tampil"></th><th>Plat &amp; Waktu (WIB)</th><th>PIC</th><th>Barcode / Produk</th><th>Lokasi</th><th>Expiry Date</th><th class="right">Qty Aktual</th><th class="right">Stock Inbound</th><th>Status &amp; Diubah (WIB)</th><th>Keterangan</th><th class="right">Aksi</th></tr></thead><tbody>';

  if (shownSk.length === 0) {
    html += '<tr><td colspan="11" class="muted" style="text-align:center;padding:24px">Belum ada data input barang masuk.</td></tr>';
  } else {
    shownSk.forEach(function (r) {
      var isDone = isMasukAncanthoDone(r);
      var im = getMasukInboundMatch(r);
      var isEditingRow = editItem && editItem.id === r.id;
      var expBadge = '';
      if (r.exp) {
        var ei = classifyExpiry(r.exp, expMonths);
        expBadge = ' <span class="badge ' + ei.badgeCls + '">' + esc(ei.label) + '</span>';
      }
      var txTime = getRecordTxTimestamp(r);
      var creator = r.by || getRecordCreator(r);
      var updatedTime = getRecordUpdatedTimestamp(r);
      var plateTag = normalizeVehiclePlate(r.vehicle_plate_number || r.noPlat || '');
      var sjTag = r.sjNumber || r.noDoc || r.po_delivery_number || '';
      var poTag = r.poNumber && r.poNumber !== sjTag ? r.poNumber : '';
      html += '<tr' + (isEditingRow ? ' class="tr-highlight"' : '') + '>' +
        '<td><input type="checkbox" data-masuk-check="' + esc(r.id) + '" aria-label="Pilih ' + esc(r.sku) + '"></td>' +
        '<td class="mono ts-cell">' +
        (plateTag ? '<div style="margin-bottom:3px"><span class="va-plate-badge">' + esc(plateTag) + '</span></div>' : '') +
        esc(txTime) +
        (sjTag ? '<div>' + esc(sjTag) + (poTag ? ' · PO ' + esc(poTag) : '') + '</div>' : '') +
        '</td>' +
        '<td><div class="va-pic-cell"><strong>' + esc(creator) + '</strong>' +
        '<button type="button" class="btn btn-sm va-pic-edit-btn" data-edit-pic-admin="' + esc(r.id) + '" title="Ubah nama PIC Stockkeeper">Ubah PIC</button>' +
        '</div></td>' +
        '<td><div class="mono" style="font-size:12px">' + esc(r.barcode || r.sku || '-') + '</div><div style="font-size:12.5px">' + esc(r.nama || '-') + '</div></td>' +
        '<td>' + (r.lok ? '<span class="masuk-loc-pill">' + esc(r.lok) + '</span>' :
          '<form data-assign-lokasi="' + esc(r.id) + '"><input class="input" name="lokasi" list="dl-lokasi" aria-label="Lokasi barang" placeholder="Pilih lokasi" required />' +
          '<button class="btn btn-sm" type="submit">Simpan Lokasi</button></form>') + '</td>' +
        '<td class="num">' + (r.exp ? (esc(r.exp) + expBadge) : '<span class="muted">-</span>') + '</td>' +
        '<td class="right num"><strong>+' + fmtNum(r.qty) + '</strong></td>' +
        '<td class="right num">' + (im.hasInbound ? ('<strong>' + fmtNum(im.inboundQty) + '</strong>') : '<span class="muted">-</span>') + '</td>' +
        '<td><div style="display:flex;flex-wrap:wrap;gap:4px;align-items:center">' +
        (im.hasInbound ? '<span class="badge ' + im.cls + '">' + esc(im.label) + '</span>' : '') +
        (isDone
          ? '<span class="badge badge-ok">✓ Done</span>'
          : '<span class="badge badge-warn">Menunggu Admin</span>') +
        '</div>' +
        (isDone && r.ancanthoBy ? '<div class="muted" style="font-size:11px;margin-top:2px">' + esc(r.ancanthoBy) + '</div>' : '') +
        (isDone && r.ancanthoAt ? '<div class="muted mono" style="font-size:11px;margin-top:1px">Done: ' + esc(formatLegacyOrWibTimestamp(r.ancanthoAt, r.tgl || '')) + '</div>' : '') +
        '<div class="muted mono" style="font-size:11px;margin-top:2px">Ubah: ' + esc(updatedTime) + '</div></td>' +
        '<td>' + esc(r.ket || '') + '</td>' +
        '<td class="right" style="white-space:nowrap">' +
        '<button type="button" class="btn btn-sm" data-detail-masuk="' + esc(r.id) + '">Detail</button> ' +
        '<button type="button" class="btn btn-sm" data-edit-masuk="' + esc(r.id) + '">Edit</button> ' +
        '<button type="button" class="btn btn-sm btn-danger" data-del-masuk="' + esc(r.id) + '">Hapus</button>' +
        '</td></tr>';
    });
  }
  html += '</tbody></table></div></div>';

  root.innerHTML = html;

  // MODE SWITCHER HANDLERS (ADMIN/SUPER ADMIN)
  (root as HTMLElement).querySelectorAll<HTMLButtonElement>('[data-masuk-mode]').forEach(function (btn) {
    btn.onclick = function () {
      var target = btn.dataset.masukMode as 'arrival' | 'manual';
      if (target === 'arrival') appState.masukEditId = '';
      masukMode = target;
      renderApp();
    };
  });

  if (masukMode === 'arrival') {
    var truckSearchEl = byId<HTMLInputElement>('va-sk-truck-search');
    if (truckSearchEl) {
      truckSearchEl.addEventListener('input', function () {
        arrivalSearchSk = truckSearchEl!.value;
        var pos = truckSearchEl!.selectionStart || arrivalSearchSk.length;
        renderApp();
        var next = byId<HTMLInputElement>('va-sk-truck-search');
        if (next) { next.focus(); next.setSelectionRange(pos, pos); }
      });
    }

    var showDoneChk = byId<HTMLInputElement>('va-sk-show-done');
    if (showDoneChk) {
      showDoneChk.addEventListener('change', function () {
        showCompletedArrivalsSk = showDoneChk!.checked;
        renderApp();
      });
    }

    (root as HTMLElement).querySelectorAll<HTMLButtonElement>('[data-sk-open-arrival]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        selectedArrivalKey = btn.dataset.skOpenArrival || '';
        selectedLineId = '';
        multiMatchLineIds = [];
        renderApp();
        setTimeout(function () {
          var scanInp = byId<HTMLInputElement>('va-sk-scan');
          if (scanInp) scanInp.focus();
        }, 30);
      });
    });

    var backTruckBtn = byId<HTMLButtonElement>('va-sk-back-btn');
    if (backTruckBtn) {
      backTruckBtn.addEventListener('click', function () {
        selectedArrivalKey = '';
        selectedLineId = '';
        multiMatchLineIds = [];
        renderApp();
      });
    }

    var skPicEl = byId<HTMLInputElement>('va-sk-pic');
    if (skPicEl) {
      skPicEl.addEventListener('input', function () {
        appState.masukStockkeeperName = skPicEl!.value;
      });
    }

    var skLockLocEl = byId<HTMLInputElement>('va-sk-lock-loc');
    if (skLockLocEl) {
      skLockLocEl.addEventListener('change', function () {
        appState.scanPref.lockLoc = skLockLocEl!.checked;
        var lokValEl = byId<HTMLInputElement>('va-sk-lok');
        if (lokValEl) appState.scanPref.lastLoc = normLoc(lokValEl.value);
      });
    }

    var skSoundEl = byId<HTMLInputElement>('va-sk-sound-chk');
    if (skSoundEl) {
      skSoundEl.addEventListener('change', function () {
        appState.soundEnabled = skSoundEl!.checked;
        safeSet(SOUND_KEY, appState.soundEnabled);
      });
    }

    var runScanLookup = function (rawCode: string) {
      if (!selectedArrival) return;
      var code = String(rawCode || '').trim();
      if (!code) return;
      var matches = findMatchingArrivalLinesByScan(selectedArrival, code);
      if (matches.length === 0) {
        playBeep(false);
        showToast('Barcode / SKU "' + code + '" tidak ada pada dokumen mobil ' + selectedArrival.vehiclePlate, 'warn');
        return;
      }
      playBeep(true);
      multiMatchLineIds = matches.map(function (m) { return m.lineId; });
      selectedLineId = matches[0].lineId;
      renderApp();
      setTimeout(function () {
        var qInp = byId<HTMLInputElement>('va-sk-qty');
        if (qInp) { qInp.focus(); qInp.select(); }
      }, 25);
    };

    var skScanEl = byId<HTMLInputElement>('va-sk-scan');
    if (skScanEl) {
      skScanEl.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          runScanLookup(skScanEl!.value);
        }
      });
    }
    var skFindBtn = byId<HTMLButtonElement>('va-sk-find-btn');
    if (skFindBtn && skScanEl) {
      skFindBtn.addEventListener('click', function () {
        runScanLookup(skScanEl!.value);
      });
    }
    var skCamBtn = byId<HTMLButtonElement>('va-sk-cam-btn');
    if (skCamBtn) {
      skCamBtn.addEventListener('click', function () {
        openCameraScanner(function (code) {
          var inp = byId<HTMLInputElement>('va-sk-scan');
          if (inp) inp.value = code;
          runScanLookup(code);
        });
      });
    }

    (root as HTMLElement).querySelectorAll<HTMLButtonElement>('[data-sk-pick-line]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        selectedLineId = btn.dataset.skPickLine || '';
        renderApp();
        setTimeout(function () {
          var qInp = byId<HTMLInputElement>('va-sk-qty');
          if (qInp) { qInp.focus(); qInp.select(); }
        }, 25);
      });
    });

    var clearLineBtn = byId<HTMLButtonElement>('va-sk-clear-line');
    if (clearLineBtn) {
      clearLineBtn.addEventListener('click', function () {
        selectedLineId = '';
        multiMatchLineIds = [];
        renderApp();
      });
    }

    var skExpEl = byId<HTMLInputElement>('va-sk-exp');
    var skExpWarnEl = byId<HTMLElement>('va-sk-exp-warn');
    if (skExpEl) {
      skExpEl.addEventListener('click', openExpiryPicker);
      skExpEl.addEventListener('input', function () {
        var ev = parseExpDate(skExpEl!.value);
        if (!skExpWarnEl) return;
        if (!ev) { skExpWarnEl.innerHTML = ''; return; }
        var info = classifyExpiry(ev, expMonths);
        if (info.isAlert) {
          skExpWarnEl.innerHTML = '<div class="inline-alert ' + (info.status === 'ok' ? 'ok' : (info.status === 'warn' ? 'warn' : 'err')) + '">' +
            '⚠️ <strong>DETEKSI EXPIRE &lt; ' + expMonths + ' BULAN:</strong> ' + esc(info.label) + ' (' + esc(ev) + ').' +
            '</div>';
        } else {
          skExpWarnEl.innerHTML = '<div class="inline-alert ok">✅ Masa expire aman (' + esc(info.label) + ').</div>';
        }
      });
    }

    var receiveForm = byId<HTMLFormElement>('va-sk-receive-form');
    if (receiveForm && selectedArrival && selectedLine) {
      receiveForm.addEventListener('submit', function (ev) {
        ev.preventDefault();
        var skName = String(byId<HTMLInputElement>('va-sk-pic')?.value || '').trim();
        var tglVal = String(byId<HTMLInputElement>('va-sk-tgl')?.value || todayISO()).trim();
        var qtyVal = parseQty(byId<HTMLInputElement>('va-sk-qty')?.value || '');
        var expVal = byId<HTMLInputElement>('va-sk-exp')?.value ? parseExpDate(byId<HTMLInputElement>('va-sk-exp')?.value || '') : '';
        var lokVal = normLoc(byId<HTMLInputElement>('va-sk-lok')?.value || '');
        var ketVal = String(byId<HTMLInputElement>('va-sk-ket')?.value || '').trim();

        if (!skName) { playBeep(false); showToast('PIC wajib diisi', 'warn'); byId('va-sk-pic')?.focus(); return; }
        if (!(qtyVal > 0)) { playBeep(false); showToast('Qty aktual harus lebih dari 0', 'warn'); byId('va-sk-qty')?.focus(); return; }

        var dNow = curData();
        var freshArrivals = buildVehicleArrivals(dNow.inboundRegister, dNow.masuk);
        var freshArrival = freshArrivals.find(function (a) { return a.arrivalKey === selectedArrival!.arrivalKey; }) || null;
        var freshLine = findLineInArrival(freshArrival, selectedLine!.lineId);
        if (!freshArrival || !freshLine) {
          showToast('Dokumen Surat Jalan pada mobil ini telah berubah. Daftar dimuat ulang.', 'warn');
          renderApp();
          return;
        }
        if (freshLine.allReceiptsDone && freshLine.lineStatus === 'COCOK') {
          showToast('Baris ini sudah disetujui Done.', 'warn');
          renderApp();
          return;
        }

        appState.masukStockkeeperName = skName;
        appState.W.user = skName;
        saveRegistry();
        if (appState.scanPref.lockLoc) appState.scanPref.lastLoc = lokVal;

        var createdRow = buildArrivalReceivingEntry({
          lineProgress: freshLine,
          arrival: freshArrival,
          qtyAktual: qtyVal,
          tgl: tglVal,
          exp: expVal,
          lok: lokVal,
          ket: ketVal,
          stockkeeperName: skName,
        });
        dNow.masuk.push(createdRow);

        var expAlertHit = false;
        if (expVal) {
          syncMasukBatchQty(dNow, createdRow);
          expAlertHit = classifyExpiry(expVal, dNow.expMonths || 7).isAlert;
        }

        recordAuditEvent(dNow, {
          module: 'BARANG_MASUK',
          action: 'CREATE',
          entityId: createdRow.id,
          entityLabel: (createdRow.vehicle_plate_number || '') + ' · ' + createdRow.sjNumber + ' · ' + createdRow.sku,
          actor: skName,
          summary:
            'Penerimaan mobil ' +
            (createdRow.vehicle_plate_number || '-') +
            ' (' +
            createdRow.sjNumber +
            ' / ' +
            createdRow.poNumber +
            ') · ' +
            createdRow.nama +
            ' (+' +
            fmtNum(qtyVal) +
            ' PCS)',
          after: createdRow,
        });

        writeWarehouseData(appState.W.cur, dNow);
        selectedLineId = '';
        multiMatchLineIds = [];

        if (expAlertHit) {
          playBeep(false);
          showToast(
            'Progres tersimpan (+' + fmtNum(qtyVal) + ' PCS · ' + freshLine.sjNumber + ' / ' + freshLine.poNumber + ') — PERHATIAN: Expire < ' + (dNow.expMonths || 7) + ' bulan!',
            'warn'
          );
        } else {
          playBeep(true);
          showToast(
            'Progres penerimaan tersimpan (+' + fmtNum(qtyVal) + ' PCS · ' + freshLine.sjNumber + ' / ' + freshLine.poNumber + ')',
            'ok'
          );
        }
        renderApp();
        setTimeout(function () {
          var nextScan = byId<HTMLInputElement>('va-sk-scan');
          if (nextScan) nextScan.focus();
        }, 25);
      });
    }
  }

  // BULK EDIT (ADMIN / SUPER ADMIN)
  const checks = Array.from(root.querySelectorAll('[data-masuk-check]')) as HTMLInputElement[];
  const selectAll = byId<HTMLInputElement>('masuk-check-all')!;
  const bulkEdit = byId<HTMLButtonElement>('masuk-bulk-edit')!;
  function updateBulkSelection() {
    const count = checks.filter((c) => c.checked).length;
    bulkEdit.disabled = count === 0;
    bulkEdit.textContent = 'Bulk Edit (' + count + ')';
    selectAll.checked = count > 0 && count === checks.length;
    selectAll.indeterminate = count > 0 && count < checks.length;
  }
  selectAll.disabled = checks.length === 0;
  selectAll.onchange = () => {
    checks.forEach((c) => { c.checked = selectAll.checked; });
    updateBulkSelection();
  };
  checks.forEach((c) => { c.onchange = updateBulkSelection; });
  bulkEdit.onclick = () => {
    const ids = new Set(checks.filter((c) => c.checked).map((c) => c.dataset.masukCheck));
    const rows = shownSk.filter((r) => ids.has(r.id));
    if (!rows.length) return;
    const warehouse = appState.W.cur;
    const cardHost = bulkEdit.closest<HTMLElement>('.card') || root;
    const mounted = mountInlineContainer({
      anchor: cardHost,
      fallbackContainer: root,
      groupScope: root,
      panelKey: 'masuk-bulk-edit',
      mode: 'block',
      toggleIfOpen: false,
    });
    if (!mounted) return;
    const dialog = mounted.panel;
    const closePanel = mounted.close;
    const input = (name, value, attrs = '', prior = '') =>
      '<td><input class="input" style="min-width:8rem" aria-label="' + name + '" name="' + name +
      '" value="' + esc(value ?? '') + '" ' + attrs + '>' + prior + '</td>';
    dialog.innerHTML =
      '<div class="app-inline-head">' +
      '<div><h3 class="app-inline-title">Bulk Edit Barang Masuk (' + fmtNum(rows.length) + ' baris)</h3>' +
      '<p class="app-inline-sub">Ubah nominal Qty, PIC, plat, lokasi, expiry, atau keterangan langsung di tabel ini lalu simpan.</p></div>' +
      '<button type="button" class="btn btn-sm" data-cancel>Tutup</button></div>' +
      '<form><div class="table-wrap" style="max-height:360px"><table><thead><tr>' +
      '<th>Barang</th><th>PIC Stockkeeper</th><th>Plat Mobil</th><th>No. Dokumen</th><th>Tanggal Masuk</th><th>Lokasi</th><th>Expiry Date</th><th>Qty</th><th>Keterangan</th></tr></thead><tbody>' +
      rows.map((r) => '<tr><td>' + esc(r.nama) + '<br><span class="mono muted">' + esc(r.sku) + '</span></td>' +
        input('PIC', r.by || getRecordCreator(r), 'maxlength="120"') +
        input('Plat', r.vehicle_plate_number || r.noPlat || '', 'maxlength="64"') +
        input('Dokumen', r.noDoc || r.po_delivery_number, 'maxlength="128"' + (r.inboundLineId ? ' disabled title="Terhubung ke Surat Jalan"' : '')) +
        input('Tanggal', r.tgl, 'type="date"') +
        input('Lokasi', r.lok, 'list="dl-lokasi"', '<small>Awal: ' + esc(r.lok || 'Belum diisi') + '</small>') +
        input('Expiry', parseExpDate(r.exp), 'type="date"') +
        input('Qty', r.qty, 'inputmode="decimal"', '<small>Awal: ' + fmtNum(r.qty) + '</small>') +
        input('Keterangan', r.ket, 'maxlength="500"') +
        '</tr>').join('') + '</tbody></table></div>' +
      '<div class="app-inline-actions"><button type="button" class="btn" data-cancel>Batal</button>' +
      '<button type="submit" class="btn btn-primary">Simpan Perubahan</button></div></form>';
    dialog.querySelectorAll<HTMLInputElement>('input[name="Expiry"]').forEach((inp) => {
      inp.addEventListener('click', openExpiryPicker);
    });
    dialog.querySelectorAll('[data-cancel]').forEach((b) => b.addEventListener('click', () => closePanel()));
    dialog.querySelector('form')!.onsubmit = (event) => {
      event.preventDefault();
      if (warehouse !== appState.W.cur) return;
      const current = curData();
      const active = new Map(filterActiveRecords(current.masuk).map((r) => [r.id, r]));
      const edits = Array.from(dialog.querySelectorAll('tbody tr')).map((tr, i) => {
        const keys = ['by', 'vehicle_plate_number', 'noDoc', 'tgl', 'lok', 'exp', 'qty', 'ket'];
        const convert = [
          (v) => v.trim().slice(0, 120),
          normalizeVehiclePlate,
          (v) => v.trim(),
          (v) => v,
          normLoc,
          (v) => (v ? parseExpDate(v) : ''),
          (v) => Number(v.trim().replace(',', '.')),
          (v) => v.trim(),
        ];
        const patch: Record<string, any> = {};
        Array.from(tr.querySelectorAll('input')).forEach((el, index) => {
          if (el.disabled) return;
          if (el.value !== el.defaultValue) patch[keys[index]] = convert[index](el.value);
        });
        const original = rows[i];
        return { original, target: active.get(original.id), patch };
      });
      if (edits.some(({ original, target }) => !target || JSON.stringify(original) !== JSON.stringify(target))) {
        showToast('Ada baris yang berubah. Buka ulang Bulk Edit.', 'warn');
        return;
      }
      if (edits.some(({ patch }) => ('qty' in patch && (!(patch.qty > 0) || !Number.isFinite(patch.qty))) ||
        ['tgl', 'by'].some((key) => key in patch && !patch[key]))) {
        showToast('Qty harus lebih dari 0, serta PIC dan tanggal tidak boleh kosong.', 'warn');
        return;
      }
      let count = 0;
      for (const { target, patch } of edits) {
        if (target.inboundLineId) delete patch.noDoc;
        if ('vehicle_plate_number' in patch) patch.noPlat = patch.vehicle_plate_number;
        if (patch.noDoc === (target.noDoc || target.po_delivery_number || '')) delete patch.noDoc;
        if (Object.entries(patch).every(([k, v]) => (target[k] ?? '') === v)) continue;
        const before = { ...target };
        Object.assign(target, patch);
        stampUpdateMetadata(target, before);
        if (target.exp && ['tgl', 'lok', 'exp', 'qty'].some((key) => key in patch)) syncMasukBatchQty(current, target);
        recordAuditEvent(current, {
          module: 'BARANG_MASUK',
          action: 'UPDATE',
          entityId: target.id,
          entityLabel: target.sku,
          summary: 'Bulk Edit Barang Masuk',
          before,
          after: target,
        });
        count++;
      }
      if (count) writeWarehouseData(warehouse, current);
      closePanel();
      renderApp();
      showToast(count ? count + ' baris Barang Masuk diperbarui' : 'Tidak ada perubahan', 'ok');
    };
    setTimeout(() => dialog.querySelector<HTMLInputElement>('input[name="Qty"]')?.focus(), 20);
  };

  if (masukMode === 'manual') {
    var skNameEl = byId<HTMLInputElement>('in-sk-name')!;
    var plateAdminEl = byId<HTMLInputElement>('in-plate')!;
    var bcEl = byId<HTMLInputElement>('in-bc')!;
    var productEl = byId<HTMLInputElement>('in-product')!;
    var skuEl = byId<HTMLInputElement>('in-sku')!;
    var lokEl = byId<HTMLInputElement>('in-lok')!;
    var expEl = byId<HTMLInputElement>('in-exp')!;
    var qtyEl = byId<HTMLInputElement>('in-qty')!;
    var warnEl = byId<HTMLElement>('in-warn')!;
    var expWarnEl = byId<HTMLElement>('in-exp-warn')!;
    var lockChk = byId<HTMLInputElement>('in-lock-loc')!;
    var soundChk = byId<HTMLInputElement>('in-sound-chk')!;

    skNameEl.addEventListener('input', function () {
      if (!editItem) appState.masukStockkeeperName = skNameEl.value;
    });
    plateAdminEl.addEventListener('blur', function () {
      plateAdminEl.value = normalizeVehiclePlate(plateAdminEl.value);
      if (!editItem) sessionVehiclePlate = plateAdminEl.value;
    });
    lockChk.addEventListener('change', function () {
      appState.scanPref.lockLoc = lockChk.checked;
      appState.scanPref.lastLoc = normLoc(lokEl.value);
    });
    soundChk.addEventListener('change', function () {
      appState.soundEnabled = soundChk.checked;
      safeSet(SOUND_KEY, appState.soundEnabled);
    });
    function checkInputExpiryAdmin() {
      var ev = parseExpDate(expEl.value);
      if (!ev) { expWarnEl.innerHTML = ''; return null; }
      var info = classifyExpiry(ev, expMonths);
      if (info.isAlert) {
        expWarnEl.innerHTML = '<div class="inline-alert ' + (info.status === 'ok' ? 'ok' : (info.status === 'warn' ? 'warn' : 'err')) + '">' +
          '⚠️ <strong>DETEKSI EXPIRE &lt; ' + expMonths + ' BULAN:</strong> ' + esc(info.label) + ' (' + esc(ev) + '). Otomatis masuk pantauan <strong>Monitor Expire</strong>.' +
          '</div>';
      } else {
        expWarnEl.innerHTML = '<div class="inline-alert ok">✅ Masa expire aman (' + esc(info.label) + ').</div>';
      }
      return info;
    }

    function lookupBarcodeAdmin() {
      var barcode = normBarcode(bcEl.value);
      var product = findMasterByBarcode(activeMaster, barcode) || findMasterBySku(activeMaster, barcode);
      skuEl.value = product ? normSku(product.sku) : '';
      productEl.value = product ? (product.nama || '') : '';
      warnEl.textContent = barcode && !product ? 'Barcode belum ada di Master Barang. Isi SKU dan Nama Barang secara manual.' : '';
      return product;
    }

    checkInputExpiryAdmin();
    expEl.addEventListener('click', openExpiryPicker);
    expEl.addEventListener('input', checkInputExpiryAdmin);
    bcEl.addEventListener('input', lookupBarcodeAdmin);

    function handleBarcodeScanCompleteAdmin() {
      var product = lookupBarcodeAdmin();
      playBeep(Boolean(product));
      (product ? lokEl : skuEl).focus();
    }

    byId('in-cam-btn')?.addEventListener('click', function () {
      openCameraScanner(function (code) {
        bcEl.value = code;
        handleBarcodeScanCompleteAdmin();
      });
    });
    bcEl.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        handleBarcodeScanCompleteAdmin();
      }
    });

    var latestRowManual = allMasuk[0] || null;
    var editLastBtn = byId('in-edit-last-btn');
    if (editLastBtn && latestRowManual) {
      editLastBtn.addEventListener('click', function () {
        appState.masukEditId = latestRowManual!.id;
        renderApp();
        setTimeout(function () {
          var qEl = byId<HTMLInputElement>('in-qty');
          if (qEl) { qEl.focus(); qEl.select(); }
        }, 20);
      });
    }

    var cancelEditBtn = byId('in-cancel-edit-btn');
    if (cancelEditBtn) {
      cancelEditBtn.addEventListener('click', function () {
        appState.masukEditId = '';
        renderApp();
      });
    }

    byId('form-masuk')!.addEventListener('submit', function (e) {
      e.preventDefault();
      var skName = String(skNameEl.value || '').trim();
      var plate = normalizeVehiclePlate(plateAdminEl.value);
      var bc = normBarcode(bcEl.value);
      var noDoc = byId<HTMLInputElement>('in-doc')!.value.trim();
      var lok = normLoc(lokEl.value);
      var exp = expEl.value ? parseExpDate(expEl.value) : '';
      var qty = parseQty(qtyEl.value);

      if (!skName) { playBeep(false); showToast('PIC wajib diisi', 'warn'); skNameEl.focus(); return; }
      if (!bc) { playBeep(false); showToast('Barcode wajib diisi', 'warn'); bcEl.focus(); return; }
      if (!(qty > 0)) { playBeep(false); showToast('Qty harus lebih dari 0', 'warn'); qtyEl.focus(); return; }

      appState.masukStockkeeperName = skName;
      appState.W.user = skName;
      saveRegistry();
      if (!editItem && plate) sessionVehiclePlate = plate;
      if (appState.scanPref.lockLoc) appState.scanPref.lastLoc = lok;

      var dNow = curData();
      var sku = normSku(skuEl.value);
      var nama = productEl.value.trim();
      var tgl = byId<HTMLInputElement>('in-tgl')!.value;
      var ket = byId<HTMLInputElement>('in-ket')!.value.trim();
      if (!sku || !nama || !tgl) {
        showToast('Tanggal, SKU, dan Nama Barang wajib diisi', 'warn');
        return;
      }

      if (editItem) {
        var idx = (dNow.masuk || []).findIndex(function (x) { return x.id === editItem!.id; });
        if (idx >= 0) {
          var target = dNow.masuk[idx];
          var beforeSnap = Object.assign({}, target);
          if (target.inboundLineId) {
            Object.assign(target, { tgl: tgl, by: skName, ket: ket, lok: lok, exp: exp, qty: qty });
          } else {
            Object.assign(target, {
              noDoc,
              vehicle_plate_number: plate,
              noPlat: plate,
              tgl: tgl,
              by: skName,
              barcode: bc,
              sku: sku,
              nama: nama,
              ket: ket,
            });
            target.lok = lok;
            target.exp = exp;
            target.qty = qty;
          }
          stampUpdateMetadata(target, beforeSnap, { actor: skName });

          if (exp) {
            syncMasukBatchQty(dNow, target);
          } else {
            dNow.batches = (dNow.batches || []).filter(function (b) { return b.masukId !== target.id; });
          }
          recordAuditEvent(dNow, {
            module: 'BARANG_MASUK',
            action: 'UPDATE',
            entityId: target.id,
            entityLabel: (target.sku || '') + ' · ' + (target.nama || ''),
            actor: skName,
            summary: 'Edit Barang Masuk ' + (target.nama || target.sku) + ' (' + target.lok + ', Qty ' + target.qty + ')',
            before: beforeSnap,
            after: target,
          });
          writeWarehouseData(appState.W.cur, dNow);
          appState.masukEditId = '';
          playBeep(true);
          showToast('Perubahan barang masuk disimpan (' + (target.updated_at || formatWibDateTime()) + ' WIB)', 'ok');
          renderApp();
          return;
        }
        showToast('Baris barang masuk sudah tidak tersedia', 'warn');
        return;
      }

      var newId = uid();
      var createdRow = stampCreateMetadata({
        id: newId,
        noDoc,
        vehicle_plate_number: plate,
        noPlat: plate,
        tgl: tgl,
        barcode: bc,
        sku: sku,
        nama: nama,
        lok: lok,
        qty: qty,
        inboundQty: null,
        batch: '',
        exp: exp,
        ket: ket,
        by: skName,
        n: 1,
        ancanthoDone: false,
        ancanthoBy: '',
        ancanthoKet: '',
        ancanthoAt: '',
      }, { actor: skName });
      dNow.masuk.push(createdRow);

      var expAlertHit = false;
      if (exp) {
        syncMasukBatchQty(dNow, createdRow);
        expAlertHit = classifyExpiry(exp, dNow.expMonths || 7).isAlert;
      }
      recordAuditEvent(dNow, {
        module: 'BARANG_MASUK',
        action: 'CREATE',
        entityId: createdRow.id,
        entityLabel: (createdRow.sku || '') + ' · ' + (createdRow.nama || ''),
        actor: skName,
        summary: 'Input Barang Masuk ' + createdRow.nama + ' (' + (plate || createdRow.lok || '-') + ', +' + createdRow.qty + ')',
        after: createdRow,
      });

      writeWarehouseData(appState.W.cur, dNow);
      if (expAlertHit) {
        playBeep(false);
        showToast('Tersimpan (+' + fmtNum(qty) + ' PCS) — PERHATIAN: Expire < ' + (dNow.expMonths || 7) + ' bulan!', 'warn');
      } else {
        playBeep(true);
        showToast('Barang masuk dicatat oleh ' + skName + ' (+' + fmtNum(qty) + ' PCS)', 'ok');
      }
      renderApp();
      setTimeout(function () {
        var nextBc = byId('in-bc');
        if (nextBc) nextBc.focus();
      }, 20);
    });
  }

  root.querySelectorAll('form[data-assign-lokasi]').forEach(function (form: any) {
    form.addEventListener('submit', function (event: Event) {
      event.preventDefault();
      var lokasi = normLoc(form.elements.lokasi.value);
      if (!lokasi) { showToast('Isi lokasi dulu', 'warn'); return; }
      var current = curData();
      var row = filterActiveRecords(current.masuk).find(function (item) {
        return item.id === form.dataset.assignLokasi;
      });
      if (!row || normLoc(row.lok)) {
        showToast('Data sudah berubah. Cek kembali baris ini.', 'warn');
        renderApp();
        return;
      }
      var before = Object.assign({}, row);
      row.lok = lokasi;
      stampUpdateMetadata(row, before);
      if (row.exp) syncMasukBatchQty(current, row);
      recordAuditEvent(current, {
        module: 'BARANG_MASUK',
        action: 'UPDATE',
        entityId: row.id,
        entityLabel: row.sku,
        summary: 'Isi lokasi barang masuk: ' + lokasi,
        before: before,
        after: row,
      });
      writeWarehouseData(appState.W.cur, current);
      showToast('Lokasi tersimpan: ' + lokasi, 'ok');
      renderApp();
    });
  });

  root.querySelectorAll('[data-edit-pic-admin]').forEach(function (b) {
    b.addEventListener('click', function () {
      var id = b.getAttribute('data-edit-pic-admin');
      if (id) openEditPicModal(root, id, false, b as HTMLElement);
    });
  });

  root.querySelectorAll('[data-detail-masuk]').forEach(function (b) {
    b.addEventListener('click', function () {
      var id = b.getAttribute('data-detail-masuk');
      var row = allMasuk.find(function (x) { return x.id === id; });
      if (row) openTransactionDetailModal(row, { moduleLabel: 'BARANG MASUK' });
    });
  });

  root.querySelectorAll('[data-edit-masuk]').forEach(function (b) {
    b.addEventListener('click', function () {
      appState.masukEditId = b.getAttribute('data-edit-masuk') || '';
      masukMode = 'manual';
      renderApp();
      window.scrollTo({ top: 0, behavior: 'smooth' });
      setTimeout(function () {
        var qEl = byId<HTMLInputElement>('in-qty');
        if (qEl) { qEl.focus(); qEl.select(); }
      }, 30);
    });
  });

  root.querySelectorAll('[data-del-masuk]').forEach(function (b) {
    b.addEventListener('click', function () {
      var id = b.getAttribute('data-del-masuk');
      if (appState.masukEditId === id) appState.masukEditId = '';
      removeTxSafely('masuk', id);
    });
  });

  var bulkMasukBtn = byId('open-bulk-masuk-btn');
  if (bulkMasukBtn) {
    bulkMasukBtn.addEventListener('click', function () {
      openBulkTxModal('masuk');
    });
  }

  var waBtn = byId('masuk-wa-btn');
  if (waBtn) {
    waBtn.addEventListener('click', function () {
      var dNow = curData();
      openWhatsappSlipModal(
        'Slip Barang Masuk & Inbound — WhatsApp',
        'Ringkasan input Barang Masuk yang siap dikirim ke grup / Admin Ancantho.',
        buildInboundWhatsappSlip(dNow, computeWarehouseAnalysis(dNow))
      );
    });
  }

  var searchIn = byId<HTMLInputElement>('search-masuk');
  if (searchIn) {
    var applyMasukSearch = debounceFn(function () {
      var wasFocused = document.activeElement && document.activeElement.id === 'search-masuk';
      renderApp();
      if (wasFocused) {
        var s = byId<HTMLInputElement>('search-masuk');
        if (s) { s.focus(); s.setSelectionRange(s.value.length, s.value.length); }
      }
    }, 220);
    searchIn.addEventListener('input', function (e) {
      appState.searchState.masuk = targetEl(e).value;
      applyMasukSearch();
    });
  }

  var masukPeriodEl = byId<HTMLSelectElement>('masuk-period-filt');
  if (masukPeriodEl) {
    masukPeriodEl.addEventListener('change', function () {
      appState.masukPeriod = masukPeriodEl!.value || 'all';
      renderApp();
    });
  }
  var masukStatusEl = byId<HTMLSelectElement>('masuk-status-filt');
  if (masukStatusEl) {
    masukStatusEl.addEventListener('change', function () {
      appState.masukStatus = masukStatusEl!.value || 'all';
      renderApp();
    });
  }
  var masukFromEl = byId<HTMLInputElement>('masuk-from');
  if (masukFromEl) {
    masukFromEl.addEventListener('change', function () {
      appState.masukFrom = masukFromEl!.value || '';
      renderApp();
    });
  }
  var masukToEl = byId<HTMLInputElement>('masuk-to');
  if (masukToEl) {
    masukToEl.addEventListener('change', function () {
      appState.masukTo = masukToEl!.value || '';
      renderApp();
    });
  }

  var masukExportBtn = byId('masuk-export-xlsx-btn');
  if (masukExportBtn) {
    masukExportBtn.addEventListener('click', function () {
      exportFilteredInboundExcel(
        getWhMeta(appState.W.cur).nama,
        rowsSk,
        {
          label: masukPeriodLabel,
          slug: getPeriodFileSlug(appState.masukPeriod, appState.masukFrom, appState.masukTo),
        }
      );
    });
  }

  var copyBtn = byId('copy-masuk-btn');
  if (copyBtn) {
    copyBtn.addEventListener('click', function () {
      openCopyTSV(
        'Salin Barang Masuk',
        ['Waktu (WIB)', 'Dibuat Oleh', 'Tanggal', 'Plat', 'No. SJ', 'No. PO', 'Barcode', 'SKU', 'Nama Barang', 'Lokasi', 'Expiry Date', 'Qty', 'Terakhir Diubah (WIB)', 'Keterangan'],
        rowsSk.map(function (r) {
          return [
            getRecordTxTimestamp(r),
            r.by || getRecordCreator(r),
            r.tgl,
            r.vehicle_plate_number || r.noPlat || '',
            r.sjNumber || r.noDoc || '',
            r.poNumber || r.po_delivery_number || '',
            r.barcode,
            r.sku,
            r.nama,
            r.lok,
            r.exp,
            r.qty,
            getRecordUpdatedTimestamp(r),
            r.ket || '',
          ];
        })
      );
    });
  }
}

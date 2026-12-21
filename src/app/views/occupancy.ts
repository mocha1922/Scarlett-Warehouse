import { esc, fmtNum, normLoc } from '../utils/format.ts';

type Stock = { lok: string; sku: string; barcode?: string; nama?: string; qty: number };
type Filter = 'filled' | 'empty' | 'total';
let view = { warehouse: '', filter: null as Filter | null, query: '' };

export function groupLocations(master: string[], rows: Stock[]) {
  const locations = new Map<string, Stock[]>();
  for (const raw of master) {
    const code = normLoc(raw);
    if (code) locations.set(code, []);
  }
  for (const row of rows) {
    if (row.qty !== 0) locations.get(row.lok)?.push(row);
  }
  return [...locations].sort(([a], [b]) => a.localeCompare(b, 'id', { numeric: true }))
    .map(([code, items]) => ({
      code, items,
      filled: items.some(item => item.qty > 0),
      minus: items.some(item => item.qty < 0),
      search: [code, ...items.map(i => [i.sku, i.nama, i.barcode].join(' '))].join(' ').toLowerCase(),
    }));
}

export function bindOccupancy(root: HTMLElement, warehouse: string, master: string[], rows: Stock[]) {
  const panel = root.querySelector<HTMLElement>('#capacity-list');
  if (!panel) return;
  if (warehouse !== view.warehouse) view = { warehouse, filter: null, query: '' };
  const buttons = root.querySelectorAll<HTMLButtonElement>('[data-capacity]');
  let locations: ReturnType<typeof groupLocations>;

  function renderList() {
    locations ??= groupLocations(master, rows);
    const q = view.query.trim().toLowerCase();
    const matches = locations.filter(l =>
      (view.filter === 'total' || l.filled === (view.filter === 'filled')) && l.search.includes(q));
    panel.querySelector('output').textContent = fmtNum(matches.length) + ' lokasi';
    const results = panel.querySelector<HTMLElement>('.capacity-results');
    results.scrollTop = 0;
    if (!matches.length) {
      results.innerHTML = '<p class="muted">Tidak ada lokasi yang cocok.</p>';
      return;
    }
    const body = matches.map(l => {
      const status = l.filled ? 'Terisi' : 'Kosong';
      const items = l.items.length ? l.items : [null];
      return items.map(item => `
        <tr>
          <td><strong>${esc(l.code)}</strong></td>
          <td><span class="badge ${l.filled ? 'badge-ok' : 'badge-neutral'}">${status}</span></td>
          <td>${esc(item?.sku || '—')}</td>
          <td>${esc(item?.nama || '—')}</td>
          <td class="right num">${item && item.qty < 0
            ? '<span class="badge badge-err">Perlu cek · ' + fmtNum(item.qty) + '</span>'
            : fmtNum(item?.qty ?? 0)}</td>
        </tr>`).join('');
    }).join('');
    results.innerHTML = '<table aria-label="Stok per lokasi"><thead><tr>' +
      '<th>Lokasi</th><th>Status</th><th>SKU</th><th>Nama barang</th><th class="right">Qty (PCS)</th>' +
      '</tr></thead><tbody>' + body + '</tbody></table>';
  }

  function show(filter: Filter | null) {
    view.filter = filter;
    buttons.forEach(b => b.setAttribute('aria-expanded', String(b.dataset.capacity === filter)));
    panel.hidden = !filter;
    if (!filter) {
      panel.replaceChildren();
      view.query = '';
      return;
    }
    const title = { filled: 'Lokasi Terisi', empty: 'Lokasi Kosong', total: 'Semua Lokasi' }[filter];
    panel.innerHTML = '<div class="card-header"><h2 class="card-title">' + title +
      '</h2><button type="button" class="btn btn-sm">Tutup</button></div>' +
      '<input class="input" id="capacity-query" type="search" aria-label="Cari lokasi atau produk" placeholder="Cari lokasi, SKU, barcode, atau nama barang">' +
      '<output></output><div class="capacity-results table-wrap"></div>';
    panel.querySelector('button').onclick = () => {
      root.querySelector<HTMLButtonElement>('[data-capacity="' + filter + '"]')?.focus();
      show(null);
    };
    const input = panel.querySelector('input');
    input.value = view.query;
    input.oninput = () => {
      view.query = input.value;
      renderList();
    };
    renderList();
  }

  buttons.forEach(b => {
    b.disabled = !master.length;
    b.onclick = () => {
      const filter = b.dataset.capacity as Filter;
      view.query = '';
      show(view.filter === filter ? null : filter);
      if (!panel.hidden) panel.scrollIntoView({ block: 'nearest' });
    };
  });
  if (view.filter) show(view.filter);
}

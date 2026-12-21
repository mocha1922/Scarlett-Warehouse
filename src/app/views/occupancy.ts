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
    panel.querySelector('.capacity-results').innerHTML = matches.map(l =>
      '<article><strong>' + esc(l.code) + '</strong> · ' + (l.filled ? 'Terisi' : 'Kosong') +
      (l.minus ? '<div class="badge badge-warning">Perlu cek · stok minus</div>' : '') +
      l.items.map(i => '<div class="capacity-product"><span>' + esc(i.sku) + ' · ' + esc(i.nama) +
        '</span><b class="num">' + fmtNum(i.qty) + ' PCS</b></div>').join('') + '</article>'
    ).join('') || '<p class="muted">Tidak ada lokasi yang cocok.</p>';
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
      '<output></output><div class="capacity-results"></div>';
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

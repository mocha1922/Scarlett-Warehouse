import crypto from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { ensureStoreTable, getPool, redactPgErrorMessage } from './_postgres.js';

export type UserRoleKey = 'super_admin' | 'admin' | 'stockkeeper';

export const DEFAULT_PERMISSIONS: ReadonlyArray<{
  code: string;
  label: string;
  category: string;
}> = [
  { code: 'dashboard.view', label: 'Lihat Dashboard Ringkasan', category: 'Dashboard' },
  { code: 'inventory.read', label: 'Lihat Stok Aktif & Produk', category: 'Inventory' },
  { code: 'inventory.inbound', label: 'Input Barang Masuk', category: 'Inventory' },
  { code: 'inventory.outbound', label: 'Input Barang Keluar', category: 'Inventory' },
  { code: 'inventory.transfer', label: 'Transfer Lokasi Rak', category: 'Inventory' },
  { code: 'inventory.adjustment', label: 'Adjustment & Defect Stok', category: 'Inventory' },
  { code: 'opname.execute', label: 'Eksekusi Stock Opname', category: 'Opname' },
  { code: 'master.manage', label: 'Kelola Master Data & Lokasi', category: 'Master' },
  { code: 'surat_jalan.read_own', label: 'Lihat Surat Jalan Ditugaskan / Dibuat', category: 'Surat Jalan' },
  { code: 'surat_jalan.read_all', label: 'Lihat Semua Surat Jalan', category: 'Surat Jalan' },
  { code: 'surat_jalan.create', label: 'Buat & Edit Surat Jalan Draft', category: 'Surat Jalan' },
  { code: 'surat_jalan.process', label: 'Proses & Selesaikan Surat Jalan', category: 'Surat Jalan' },
  { code: 'surat_jalan.cancel', label: 'Batalkan Surat Jalan', category: 'Surat Jalan' },
  { code: 'surat_jalan.print', label: 'Cetak / Export Surat Jalan PDF', category: 'Surat Jalan' },
  { code: 'activity.read_own', label: 'Lihat Riwayat Aktivitas Sendiri', category: 'Activity' },
  { code: 'activity.read_all', label: 'Pantau Seluruh Aktivitas & Audit Trail', category: 'Activity' },
  { code: 'users.read', label: 'Lihat Daftar Pengguna', category: 'Users' },
  { code: 'users.manage_stockkeeper', label: 'Kelola Akun Stockkeeper', category: 'Users' },
  { code: 'users.manage_all', label: 'Kelola Semua Role & Hak Akses', category: 'Users' },
  { code: 'transactions.override_actor', label: 'Override PIC Transaksi dengan Alasan', category: 'Security' },
];

export const ROLE_PERMISSION_DEFAULTS: Record<UserRoleKey, string[]> = {
  super_admin: DEFAULT_PERMISSIONS.map((p) => p.code),
  admin: [
    'dashboard.view',
    'inventory.read',
    'inventory.inbound',
    'inventory.outbound',
    'inventory.transfer',
    'inventory.adjustment',
    'opname.execute',
    'surat_jalan.read_all',
    'surat_jalan.create',
    'surat_jalan.process',
    'surat_jalan.cancel',
    'surat_jalan.print',
    'activity.read_own',
    'activity.read_all',
    'users.read',
    'users.manage_stockkeeper',
    'transactions.override_actor',
  ],
  stockkeeper: [
    'dashboard.view',
    'inventory.read',
    'inventory.inbound',
    'inventory.outbound',
    'inventory.transfer',
    'opname.execute',
    'surat_jalan.read_own',
    'surat_jalan.process',
    'surat_jalan.print',
    'activity.read_own',
  ],
};

export function getPermissionsForRole(role: UserRoleKey, overrides?: string[] | null): string[] {
  const base = new Set(ROLE_PERMISSION_DEFAULTS[role] || ROLE_PERMISSION_DEFAULTS.stockkeeper);
  if (Array.isArray(overrides)) {
    for (const p of overrides) {
      if (typeof p === 'string' && p.trim()) {
        base.add(p.trim());
      }
    }
  }
  return Array.from(base);
}

declare global {
  var _sgpPgRelationalPromise: Promise<void> | undefined;
}

const RELATIONAL_DDL = `
CREATE TABLE IF NOT EXISTS roles (
  id SERIAL PRIMARY KEY,
  name VARCHAR(32) NOT NULL UNIQUE,
  display_name VARCHAR(64) NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS permissions (
  id SERIAL PRIMARY KEY,
  code VARCHAR(80) NOT NULL UNIQUE,
  label VARCHAR(120) NOT NULL,
  category VARCHAR(40) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS role_permissions (
  role_id INTEGER NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  permission_id INTEGER NOT NULL REFERENCES permissions(id) ON DELETE CASCADE,
  PRIMARY KEY (role_id, permission_id)
);

CREATE TABLE IF NOT EXISTS users (
  id VARCHAR(64) PRIMARY KEY,
  full_name VARCHAR(120) NOT NULL,
  email VARCHAR(254) NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role VARCHAR(32) NOT NULL REFERENCES roles(name),
  stockkeeper_name VARCHAR(120) NOT NULL DEFAULT '',
  status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  assigned_warehouses JSONB NOT NULL DEFAULT '[]'::jsonb,
  custom_permissions JSONB NOT NULL DEFAULT '[]'::jsonb,
  token_version INTEGER NOT NULL DEFAULT 1,
  last_login_at TIMESTAMPTZ NULL,
  created_by VARCHAR(120) NOT NULL DEFAULT 'system',
  updated_by VARCHAR(120) NOT NULL DEFAULT 'system',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_users_role_status ON users(role, status);
CREATE INDEX IF NOT EXISTS idx_users_stockkeeper_name ON users(stockkeeper_name);

CREATE TABLE IF NOT EXISTS user_sessions (
  id VARCHAR(64) PRIMARY KEY,
  user_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email VARCHAR(254) NOT NULL,
  token_version INTEGER NOT NULL DEFAULT 1,
  ip_address VARCHAR(120) NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  revoked_at TIMESTAMPTZ NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_user_sessions_user_id ON user_sessions(user_id, revoked_at);
CREATE INDEX IF NOT EXISTS idx_user_sessions_expires_at ON user_sessions(expires_at);

CREATE TABLE IF NOT EXISTS audit_logs (
  id VARCHAR(80) PRIMARY KEY,
  warehouse_id VARCHAR(64) NOT NULL DEFAULT 'gp1',
  user_id VARCHAR(64) NULL,
  actor_email VARCHAR(254) NOT NULL DEFAULT '',
  actor_name VARCHAR(120) NOT NULL DEFAULT '',
  actor_role VARCHAR(32) NOT NULL DEFAULT 'stockkeeper',
  module VARCHAR(64) NOT NULL,
  action VARCHAR(64) NOT NULL,
  entity_id VARCHAR(120) NOT NULL DEFAULT '',
  entity_label VARCHAR(200) NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  sku VARCHAR(80) NOT NULL DEFAULT '',
  item_name VARCHAR(200) NOT NULL DEFAULT '',
  location_code VARCHAR(80) NOT NULL DEFAULT '',
  qty_delta NUMERIC(14,2) NULL,
  status_label VARCHAR(40) NOT NULL DEFAULT 'SELESAI',
  before_json JSONB NULL,
  after_json JSONB NULL,
  override_reason TEXT NULL,
  source VARCHAR(32) NOT NULL DEFAULT 'server',
  timestamp_wib VARCHAR(32) NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_wh_created ON audit_logs(warehouse_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_user ON audit_logs(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_actor_email ON audit_logs(actor_email, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_sku ON audit_logs(sku);

CREATE TABLE IF NOT EXISTS surat_jalan_sequences (
  seq_key VARCHAR(48) PRIMARY KEY,
  last_seq INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS surat_jalan (
  id VARCHAR(64) PRIMARY KEY,
  warehouse_id VARCHAR(64) NOT NULL DEFAULT 'gp1',
  sj_number VARCHAR(64) NOT NULL UNIQUE,
  jenis VARCHAR(16) NOT NULL CHECK (jenis IN ('OUT', 'IN')),
  tanggal_sj DATE NOT NULL,
  nomor_po VARCHAR(120) NOT NULL DEFAULT '',
  no_sj_supplier VARCHAR(120) NOT NULL DEFAULT '',
  supplier_or_tujuan VARCHAR(200) NOT NULL DEFAULT '',
  assigned_user_id VARCHAR(64) NULL,
  assigned_name VARCHAR(120) NOT NULL DEFAULT '',
  driver_name VARCHAR(120) NOT NULL DEFAULT '',
  vehicle_plate VARCHAR(64) NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  status VARCHAR(24) NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'READY', 'IN_TRANSIT', 'COMPLETED', 'CANCELLED')),
  cancel_reason TEXT NOT NULL DEFAULT '',
  total_items INTEGER NOT NULL DEFAULT 0,
  total_qty NUMERIC(14,2) NOT NULL DEFAULT 0,
  stock_posted_at TIMESTAMPTZ NULL,
  stock_post_revision INTEGER NULL,
  created_by_user_id VARCHAR(64) NOT NULL DEFAULT '',
  created_by_name VARCHAR(120) NOT NULL DEFAULT '',
  created_by_email VARCHAR(254) NOT NULL DEFAULT '',
  updated_by_user_id VARCHAR(64) NOT NULL DEFAULT '',
  updated_by_name VARCHAR(120) NOT NULL DEFAULT '',
  processed_by_user_id VARCHAR(64) NULL,
  processed_by_name VARCHAR(120) NOT NULL DEFAULT '',
  completed_at TIMESTAMPTZ NULL,
  cancelled_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_surat_jalan_wh_status ON surat_jalan(warehouse_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_surat_jalan_assigned ON surat_jalan(assigned_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_surat_jalan_tanggal ON surat_jalan(tanggal_sj DESC);

CREATE TABLE IF NOT EXISTS surat_jalan_items (
  id VARCHAR(64) PRIMARY KEY,
  surat_jalan_id VARCHAR(64) NOT NULL REFERENCES surat_jalan(id) ON DELETE CASCADE,
  line_no INTEGER NOT NULL DEFAULT 1,
  barcode VARCHAR(80) NOT NULL DEFAULT '',
  sku VARCHAR(80) NOT NULL,
  nama_barang VARCHAR(220) NOT NULL DEFAULT '',
  lokasi VARCHAR(80) NOT NULL DEFAULT '',
  qty NUMERIC(14,2) NOT NULL CHECK (qty > 0),
  satuan VARCHAR(24) NOT NULL DEFAULT 'PCS',
  exp_date VARCHAR(20) NOT NULL DEFAULT '',
  keterangan TEXT NOT NULL DEFAULT '',
  available_qty_snapshot NUMERIC(14,2) NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sj_items_sj_id ON surat_jalan_items(surat_jalan_id, line_no);
CREATE INDEX IF NOT EXISTS idx_sj_items_sku ON surat_jalan_items(sku);

CREATE TABLE IF NOT EXISTS surat_jalan_status_history (
  id VARCHAR(64) PRIMARY KEY,
  surat_jalan_id VARCHAR(64) NOT NULL REFERENCES surat_jalan(id) ON DELETE CASCADE,
  from_status VARCHAR(24) NULL,
  to_status VARCHAR(24) NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  actor_user_id VARCHAR(64) NOT NULL DEFAULT '',
  actor_name VARCHAR(120) NOT NULL DEFAULT '',
  actor_email VARCHAR(254) NOT NULL DEFAULT '',
  actor_role VARCHAR(32) NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sj_history_sj_id ON surat_jalan_status_history(surat_jalan_id, created_at ASC);

CREATE TABLE IF NOT EXISTS stock_transactions (
  id VARCHAR(80) PRIMARY KEY,
  warehouse_id VARCHAR(64) NOT NULL DEFAULT 'gp1',
  tx_type VARCHAR(32) NOT NULL,
  reference_type VARCHAR(40) NOT NULL DEFAULT '',
  reference_id VARCHAR(80) NOT NULL DEFAULT '',
  reference_no VARCHAR(80) NOT NULL DEFAULT '',
  barcode VARCHAR(80) NOT NULL DEFAULT '',
  sku VARCHAR(80) NOT NULL,
  nama_barang VARCHAR(220) NOT NULL DEFAULT '',
  lokasi VARCHAR(80) NOT NULL DEFAULT '',
  lokasi_tujuan VARCHAR(80) NOT NULL DEFAULT '',
  qty NUMERIC(14,2) NOT NULL,
  direction VARCHAR(16) NOT NULL CHECK (direction IN ('IN', 'OUT', 'TRANSFER', 'ADJUST')),
  status VARCHAR(24) NOT NULL DEFAULT 'COMPLETED',
  notes TEXT NOT NULL DEFAULT '',
  created_by_user_id VARCHAR(64) NOT NULL DEFAULT '',
  created_by_name VARCHAR(120) NOT NULL DEFAULT '',
  created_by_email VARCHAR(254) NOT NULL DEFAULT '',
  created_by_role VARCHAR(32) NOT NULL DEFAULT 'stockkeeper',
  override_reason TEXT NOT NULL DEFAULT '',
  tx_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_stock_tx_wh_created ON stock_transactions(warehouse_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_stock_tx_ref ON stock_transactions(reference_type, reference_id);
CREATE INDEX IF NOT EXISTS idx_stock_tx_user ON stock_transactions(created_by_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_stock_tx_sku ON stock_transactions(sku);
`;

async function seedRolesAndPermissions(client: PoolClient): Promise<void> {
  // Fast-path: avoid 70+ individual INSERT round-trips to Neon on every cold start once seeded.
  const expectedRpCount = Object.values(ROLE_PERMISSION_DEFAULTS).reduce((sum, arr) => sum + arr.length, 0);
  const counts = await client.query<{ rc: number; pc: number; rpc: number }>(
    `SELECT
       (SELECT COUNT(*)::int FROM roles) AS rc,
       (SELECT COUNT(*)::int FROM permissions) AS pc,
       (SELECT COUNT(*)::int FROM role_permissions) AS rpc`
  );
  const c = counts.rows[0];
  if (
    c &&
    c.rc >= 3 &&
    c.pc >= DEFAULT_PERMISSIONS.length &&
    c.rpc >= expectedRpCount
  ) {
    return;
  }

  const rolesData: Array<{ name: UserRoleKey; display: string; desc: string }> = [
    { name: 'super_admin', display: 'Super Admin', desc: 'Akses penuh sistem, master data, user & audit.' },
    { name: 'admin', display: 'Admin Gudang', desc: 'Kelola stockkeeper, surat jalan, dan pemantauan stok.' },
    { name: 'stockkeeper', display: 'Stockkeeper', desc: 'Operasional barang masuk/keluar, pindah lokasi, opname & SJ ditugaskan.' },
  ];

  const roleIdByName = new Map<string, number>();
  for (const r of rolesData) {
    const res = await client.query<{ id: number }>(
      `INSERT INTO roles (name, display_name, description)
       VALUES ($1, $2, $3)
       ON CONFLICT (name) DO UPDATE SET display_name = EXCLUDED.display_name, updated_at = NOW()
       RETURNING id`,
      [r.name, r.display, r.desc]
    );
    roleIdByName.set(r.name, res.rows[0].id);
  }

  const permIdByCode = new Map<string, number>();
  for (const p of DEFAULT_PERMISSIONS) {
    const res = await client.query<{ id: number }>(
      `INSERT INTO permissions (code, label, category)
       VALUES ($1, $2, $3)
       ON CONFLICT (code) DO UPDATE SET label = EXCLUDED.label, category = EXCLUDED.category
       RETURNING id`,
      [p.code, p.label, p.category]
    );
    permIdByCode.set(p.code, res.rows[0].id);
  }

  for (const [roleName, codes] of Object.entries(ROLE_PERMISSION_DEFAULTS)) {
    const roleId = roleIdByName.get(roleName);
    if (!roleId) continue;
    for (const code of codes) {
      const permId = permIdByCode.get(code);
      if (!permId) continue;
      await client.query(
        `INSERT INTO role_permissions (role_id, permission_id)
         VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [roleId, permId]
      );
    }
  }
}

async function backfillLegacyAuthUsers(client: PoolClient): Promise<void> {
  const storeRes = await client.query<{ key: string; value: unknown }>(
    `SELECT key, value FROM sgp_store WHERE key IN ('sgp:auth:primary', 'sgp:auth:users')`
  );
  const parseJson = (raw: unknown) => {
    if (typeof raw === 'string') {
      try {
        return JSON.parse(raw);
      } catch {
        return null;
      }
    }
    return raw;
  };

  for (const row of storeRes.rows) {
    const val = parseJson(row.value);
    if (row.key === 'sgp:auth:primary' && val && typeof val === 'object') {
      const p = val as { email?: string; passwordHash?: string };
      const email = String(p.email || '').trim().toLowerCase();
      const passwordHash = String(p.passwordHash || '');
      if (email.includes('@') && passwordHash) {
        const uid = `usr_${crypto.createHash('sha1').update(email).digest('hex').slice(0, 16)}`;
        await client.query(
          `INSERT INTO users (id, full_name, email, password_hash, role, stockkeeper_name, status, created_by, updated_by)
           VALUES ($1, $2, $3, $4, 'super_admin', $5, 'active', 'migration', 'migration')
           ON CONFLICT (email) DO NOTHING`,
          [uid, email.split('@')[0] || 'Primary Admin', email, passwordHash, 'Admin Utama']
        );
      }
    }
    if (row.key === 'sgp:auth:users' && Array.isArray(val)) {
      for (const item of val) {
        if (!item || typeof item !== 'object') continue;
        const u = item as { email?: string; name?: string; passwordHash?: string; role?: string; status?: string };
        const email = String(u.email || '').trim().toLowerCase();
        const passwordHash = String(u.passwordHash || '');
        if (!email.includes('@') || !passwordHash) continue;
        const name = String(u.name || '').trim() || email.split('@')[0];
        const role: UserRoleKey =
          u.role === 'super_admin' || u.role === 'admin' ? u.role : 'stockkeeper';
        const status = u.status === 'inactive' ? 'inactive' : 'active';
        const uid = `usr_${crypto.createHash('sha1').update(email).digest('hex').slice(0, 16)}`;
        await client.query(
          `INSERT INTO users (id, full_name, email, password_hash, role, stockkeeper_name, status, created_by, updated_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'migration', 'migration')
           ON CONFLICT (email) DO NOTHING`,
          [uid, name, email, passwordHash, role, role === 'stockkeeper' ? name : '', status]
        );
      }
    }
  }
}

async function runSchemaInit(pool: Pool): Promise<void> {
  await ensureStoreTable(pool);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(RELATIONAL_DDL);
    await seedRolesAndPermissions(client);
    await backfillLegacyAuthUsers(client);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function ensureRelationalSchema(): Promise<boolean> {
  const pool = getPool();
  if (!pool) return false;
  if (!globalThis._sgpPgRelationalPromise) {
    globalThis._sgpPgRelationalPromise = runSchemaInit(pool).catch((err) => {
      globalThis._sgpPgRelationalPromise = undefined;
      console.error('PostgreSQL relational schema init error:', redactPgErrorMessage(err));
      throw err;
    });
  }
  await globalThis._sgpPgRelationalPromise;
  return true;
}

export function resetRelationalSchemaCacheForTests(): void {
  globalThis._sgpPgRelationalPromise = undefined;
}

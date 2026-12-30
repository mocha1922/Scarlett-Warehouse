import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import type { CapturedAnchantoRow, ClaimedJobPayload } from './apiClient.js';

export type BotOutcome =
  | {
      ok: true;
      storageStateJson: string;
      warehousesCaptured: string[];
      totalItemsUploaded: number;
      message: string;
    }
  | {
      ok: false;
      errorCode: string;
      errorMessage: string;
      interventionReason?: '' | 'OTP_REQUIRED' | 'MFA_REQUIRED' | 'CAPTCHA_REQUIRED';
      retryable: boolean;
    };

export interface AnchantoSelectors {
  emailInput: string;
  passwordInput: string;
  submitButton: string;
  inventoryUrlPath: string;
  inventoryNavLink: string;
  warehouseSelect: string;
  tableContainer: string;
  tableHeaderCells: string;
  tableRows: string;
  nextPageButton: string;
}

const DEFAULT_SELECTORS: AnchantoSelectors = {
  emailInput:
    'input[type="email"], input[name*="email" i], input[name*="user" i], input[id*="email" i], input[placeholder*="email" i]',
  passwordInput: 'input[type="password"], input[name*="pass" i], input[id*="pass" i]',
  submitButton:
    'button[type="submit"], input[type="submit"], button:has-text("Sign In"), button:has-text("Login"), button:has-text("Log In")',
  inventoryUrlPath: '/inventory',
  inventoryNavLink:
    'a[href*="inventory" i], nav a:has-text("Inventory"), [role="menuitem"]:has-text("Inventory"), a:has-text("Stock")',
  warehouseSelect:
    'select[name*="warehouse" i], [data-testid*="warehouse" i], [aria-label*="warehouse" i]',
  tableContainer: 'table, [role="grid"], .ant-table, .MuiDataGrid-root',
  tableHeaderCells: 'table thead th, [role="columnheader"]',
  tableRows: 'table tbody tr, [role="rowgroup"] [role="row"]',
  nextPageButton:
    'button[aria-label*="next" i]:not([disabled]), a[aria-label*="next" i], li.next:not(.disabled) a, .ant-pagination-next:not(.ant-pagination-disabled) button, button:has-text("Next"):not([disabled])',
};

function mergeSelectors(overrides?: Record<string, string>): AnchantoSelectors {
  const merged = { ...DEFAULT_SELECTORS };
  if (overrides && typeof overrides === 'object') {
    for (const k of Object.keys(DEFAULT_SELECTORS) as Array<keyof AnchantoSelectors>) {
      const val = overrides[k];
      if (typeof val === 'string' && val.trim()) {
        merged[k] = val.trim();
      }
    }
  }
  return merged;
}

/**
 * Detect CAPTCHA, anti-bot gates, or OTP/MFA prompts.
 * STRICT COMPLIANCE: NEVER bypasses or solves CAPTCHA/MFA — stops immediately and requests Super Admin intervention.
 */
async function detectSecurityChallenge(
  page: Page
): Promise<{ reason: 'CAPTCHA_REQUIRED' | 'OTP_REQUIRED' | 'MFA_REQUIRED'; message: string } | null> {
  const checks = await page.evaluate(() => {
    const bodyText = (document.body?.innerText || '').toLowerCase();
    const hasCaptchaIframe = Boolean(
      document.querySelector(
        'iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="turnstile"], .g-recaptcha, .h-captcha, #cf-challenge-running'
      )
    );
    const hasCaptchaText =
      bodyText.includes('verify you are human') ||
      bodyText.includes('i am not a robot') ||
      bodyText.includes('cloudflare') && bodyText.includes('checking your browser');

    const hasOtpInput = Boolean(
      document.querySelector(
        'input[autocomplete="one-time-code"], input[name*="otp" i], input[id*="otp" i], input[name*="mfa" i], input[name*="2fa" i], input[placeholder*="otp" i]'
      )
    );
    const hasMfaText =
      bodyText.includes('two-factor') ||
      bodyText.includes('2-step verification') ||
      bodyText.includes('enter verification code') ||
      bodyText.includes('authenticator app') ||
      bodyText.includes('one-time password');

    return { hasCaptchaIframe, hasCaptchaText, hasOtpInput, hasMfaText };
  });

  if (checks.hasCaptchaIframe || checks.hasCaptchaText) {
    return {
      reason: 'CAPTCHA_REQUIRED',
      message:
        'Anchanto menampilkan verifikasi keamanan / CAPTCHA. Worker berhenti secara otomatis (tidak melewati proteksi keamanan). Jalankan interactive-login oleh Super Admin untuk menyimpan session resmi.',
    };
  }
  if (checks.hasOtpInput) {
    return {
      reason: 'OTP_REQUIRED',
      message:
        'Anchanto meminta kode OTP. Worker berhenti untuk intervensi resmi Super Admin melalui interactive-login.',
    };
  }
  if (checks.hasMfaText) {
    return {
      reason: 'MFA_REQUIRED',
      message:
        'Anchanto meminta verifikasi Multi-Factor Authentication (MFA). Jalankan interactive-login oleh Super Admin.',
    };
  }
  return null;
}

function parseNumberCell(raw: string): number | null {
  const cleaned = String(raw || '')
    .replace(/[^\d.,-]/g, '')
    .replace(/,/g, '')
    .trim();
  if (!cleaned || cleaned === '-') return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

interface ColumnIndices {
  sku: number;
  productName: number;
  warehouse: number;
  onHand: number;
  available: number;
  reserved: number;
  inbound: number;
  lastUpdated: number;
}

function mapTableHeaders(headers: string[]): ColumnIndices {
  const norm = headers.map((h) => h.replace(/\s+/g, ' ').trim().toLowerCase());
  const find = (patterns: RegExp[]) => norm.findIndex((h) => patterns.some((p) => p.test(h)));

  return {
    sku: find([/^sku$/, /seller\s*sku/, /merchant\s*sku/, /product\s*sku/, /\bsku\b/, /item\s*code/]),
    productName: find([/product\s*name/, /item\s*name/, /product\s*title/, /^name$/, /^product$/]),
    warehouse: find([/^warehouse$/, /warehouse\s*name/, /fulfillment\s*center/, /location/, /facility/]),
    onHand: find([/on[\s-]*hand/, /physical\s*stock/, /total\s*stock/, /total\s*qty/, /stock\s*on\s*hand/]),
    available: find([/available(\s*to\s*purchase|\s*stock|\s*qty)?/, /\batp\b/, /sellable/]),
    reserved: find([/reserved/, /buffer/, /allocated/, /committed/, /on[\s-]*hold/]),
    inbound: find([/inbound/, /incoming/, /in[\s-]*transit/]),
    lastUpdated: find([/last\s*updated/, /updated\s*at/, /modified/, /sync\s*time/]),
  };
}

async function isOnLoginPage(page: Page, selectors: AnchantoSelectors): Promise<boolean> {
  const url = page.url().toLowerCase();
  if (url.includes('/login') || url.includes('/signin') || url.includes('/sign-in') || url.includes('/auth')) {
    return true;
  }
  const hasPass = (await page.locator(selectors.passwordInput).count()) > 0;
  return hasPass;
}

async function performLogin(
  page: Page,
  claimed: ClaimedJobPayload,
  selectors: AnchantoSelectors
): Promise<{ ok: true } | { ok: false; errorCode: string; errorMessage: string; interventionReason?: '' | 'OTP_REQUIRED' | 'MFA_REQUIRED' | 'CAPTCHA_REQUIRED' }> {
  const { portalUrl, username, password } = claimed.credentials;
  await page.goto(portalUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  await page.waitForTimeout(1500);

  const preChallenge = await detectSecurityChallenge(page);
  if (preChallenge) {
    return {
      ok: false,
      errorCode: preChallenge.reason,
      errorMessage: preChallenge.message,
      interventionReason: preChallenge.reason,
    };
  }

  // If saved storageState already keeps us authenticated, skip credential entry!
  if (!(await isOnLoginPage(page, selectors))) {
    return { ok: true };
  }

  if (!username || !password) {
    return {
      ok: false,
      errorCode: 'AUTH_FAILED',
      errorMessage: 'Kredensial Anchanto tidak lengkap di backend.',
    };
  }

  const emailLoc = page.locator(selectors.emailInput).first();
  const passLoc = page.locator(selectors.passwordInput).first();
  const submitLoc = page.locator(selectors.submitButton).first();

  if ((await emailLoc.count()) === 0 || (await passLoc.count()) === 0) {
    return {
      ok: false,
      errorCode: 'SELECTOR_CHANGED',
      errorMessage:
        'Halaman login Anchanto tidak menampilkan kolom email/password yang dikenali. Perbarui Selector Overrides di Integration Settings bila struktur portal berubah.',
    };
  }

  await emailLoc.fill(username);
  await passLoc.fill(password);
  await Promise.all([
    page.waitForLoadState('networkidle', { timeout: 25_000 }).catch(() => undefined),
    submitLoc.click(),
  ]);
  await page.waitForTimeout(2000);

  const postChallenge = await detectSecurityChallenge(page);
  if (postChallenge) {
    return {
      ok: false,
      errorCode: postChallenge.reason,
      errorMessage: postChallenge.message,
      interventionReason: postChallenge.reason,
    };
  }

  if (await isOnLoginPage(page, selectors)) {
    const errSnippet = await page
      .evaluate(() => {
        const el = document.querySelector('[role="alert"], .error, .alert-danger, .ant-message-error, .MuiAlert-standardError');
        return (el?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 220);
      })
      .catch(() => '');
    return {
      ok: false,
      errorCode: 'AUTH_FAILED',
      errorMessage: errSnippet
        ? `Login Anchanto ditolak: ${errSnippet}`
        : 'Login Anchanto gagal. Periksa kembali username/email, password, atau portal URL.',
    };
  }

  return { ok: true };
}

async function navigateToInventory(page: Page, claimed: ClaimedJobPayload, selectors: AnchantoSelectors): Promise<boolean> {
  // 1. Try clicking visible Inventory navigation link first
  const navLink = page.locator(selectors.inventoryNavLink).first();
  if ((await navLink.count()) > 0 && (await navLink.isVisible().catch(() => false))) {
    await Promise.all([
      page.waitForLoadState('networkidle', { timeout: 25_000 }).catch(() => undefined),
      navLink.click(),
    ]);
    await page.waitForTimeout(1500);
    if ((await page.locator(selectors.tableContainer).count()) > 0) return true;
  }

  // 2. Fallback: direct URL path relative to portal origin
  const origin = new URL(claimed.credentials.portalUrl).origin;
  const invUrl = selectors.inventoryUrlPath.startsWith('http')
    ? selectors.inventoryUrlPath
    : `${origin}${selectors.inventoryUrlPath.startsWith('/') ? '' : '/'}${selectors.inventoryUrlPath}`;
  await page.goto(invUrl, { waitUntil: 'domcontentloaded', timeout: 40_000 });
  await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => undefined);
  await page.waitForTimeout(1500);
  return (await page.locator(selectors.tableContainer).count()) > 0;
}

async function readCurrentTableRows(
  page: Page,
  selectors: AnchantoSelectors,
  fallbackWarehouse: string
): Promise<{ headers: string[]; colMap: ColumnIndices; rows: CapturedAnchantoRow[] }> {
  // Trigger lazy-loaded rows by gently scrolling table container to bottom
  await page
    .evaluate((containerSel) => {
      const el = document.querySelector(containerSel);
      if (el && el.scrollHeight > el.clientHeight) {
        el.scrollTop = el.scrollHeight;
      }
      window.scrollTo(0, document.body.scrollHeight);
    }, selectors.tableContainer)
    .catch(() => undefined);
  await page.waitForTimeout(600);

  const raw = await page.evaluate(
    ({ headerSel, rowSel }) => {
      const headers = Array.from(document.querySelectorAll(headerSel)).map((th) =>
        (th.textContent || '').replace(/\s+/g, ' ').trim()
      );
      const rows = Array.from(document.querySelectorAll(rowSel))
        .map((tr) =>
          Array.from(tr.querySelectorAll('td, [role="gridcell"], [role="cell"]')).map((td) =>
            (td.textContent || '').replace(/\s+/g, ' ').trim()
          )
        )
        .filter((cells) => cells.length >= 2);
      return { headers, rows };
    },
    { headerSel: selectors.tableHeaderCells, rowSel: selectors.tableRows }
  );

  const colMap = mapTableHeaders(raw.headers);
  const parsedRows: CapturedAnchantoRow[] = [];

  for (const cells of raw.rows) {
    const sku = (colMap.sku >= 0 ? cells[colMap.sku] : cells[0]) || '';
    if (!sku || sku.toLowerCase() === 'sku') continue;
    const productName = (colMap.productName >= 0 ? cells[colMap.productName] : cells[1] || '') || '';
    const warehouse =
      (colMap.warehouse >= 0 ? cells[colMap.warehouse] : '') || fallbackWarehouse || 'Anchanto Default';
    const onHandStock = colMap.onHand >= 0 ? parseNumberCell(cells[colMap.onHand] || '') : null;
    const availableStock = colMap.available >= 0 ? parseNumberCell(cells[colMap.available] || '') : null;
    const reservedStock = colMap.reserved >= 0 ? parseNumberCell(cells[colMap.reserved] || '') : null;
    const inboundStock = colMap.inbound >= 0 ? parseNumberCell(cells[colMap.inbound] || '') : null;
    const lastUpdated = colMap.lastUpdated >= 0 ? cells[colMap.lastUpdated] || '' : '';

    // Never fabricate stock values if table structure didn't contain recognizable stock columns
    if (onHandStock === null && availableStock === null && reservedStock === null && inboundStock === null) {
      continue;
    }

    parsedRows.push({
      sku: sku.trim(),
      productName: productName.trim(),
      warehouse: warehouse.trim(),
      onHandStock,
      availableStock,
      reservedStock,
      inboundStock,
      lastUpdated: lastUpdated.trim(),
    });
  }

  return { headers: raw.headers, colMap, rows: parsedRows };
}

export async function runAnchantoPlaywrightJob(
  claimed: ClaimedJobPayload,
  callbacks: {
    headless: boolean;
    batchSize: number;
    onSessionReady: (storageStateJson: string) => Promise<void>;
    onBatchReady: (batchIndex: number, items: CapturedAnchantoRow[]) => Promise<void>;
  }
): Promise<BotOutcome> {
  const selectors = mergeSelectors(claimed.selectorOverrides);
  const timeoutMs = Math.max(60, claimed.job.timeoutSeconds || 300) * 1000;
  const deadline = Date.now() + timeoutMs;

  let browser: Browser | null = null;
  let context: BrowserContext | null = null;

  try {
    browser = await chromium.launch({
      headless: callbacks.headless,
      args: ['--disable-dev-shm-usage', '--no-sandbox'],
    });

    let parsedStorageState: Parameters<Browser['newContext']>[0]['storageState'] = undefined;
    if (claimed.credentials.storageStateJson && claimed.job.jobType !== 'RECONNECT_SESSION') {
      try {
        parsedStorageState = JSON.parse(claimed.credentials.storageStateJson);
      } catch {
        parsedStorageState = undefined;
      }
    }

    context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      storageState: parsedStorageState,
    });
    const page = await context.newPage();
    page.setDefaultTimeout(25_000);

    // 1. Login / Verify existing session
    const loginRes = await performLogin(page, claimed, selectors);
    if (loginRes.ok === false) {
      return {
        ok: false,
        errorCode: loginRes.errorCode,
        errorMessage: loginRes.errorMessage,
        interventionReason: loginRes.interventionReason,
        retryable: loginRes.errorCode === 'NETWORK_ERROR',
      };
    }

    // Persist refreshed legitimate Playwright storageState (encrypted in backend!)
    const nextStorageState = JSON.stringify(await context.storageState());
    await callbacks.onSessionReady(nextStorageState);

    if (claimed.job.jobType === 'TEST_CONNECTION' || claimed.job.jobType === 'RECONNECT_SESSION') {
      return {
        ok: true,
        storageStateJson: nextStorageState,
        warehousesCaptured: [],
        totalItemsUploaded: 0,
        message: 'Koneksi dan autentikasi akun Anchanto berhasil diverifikasi.',
      };
    }

    // 2. Navigate to Inventory page
    const reachedInventory = await navigateToInventory(page, claimed, selectors);
    if (!reachedInventory) {
      return {
        ok: false,
        errorCode: 'SELECTOR_CHANGED',
        errorMessage:
          'Berhasil login ke Anchanto tetapi tabel Inventory tidak ditemukan. Periksa URL halaman Inventory atau Selector Overrides di Integration Settings.',
        retryable: false,
      };
    }

    // 3. Determine warehouse scopes to iterate (if native select dropdown exists)
    const fallbackWh =
      claimed.job.warehouseScope && claimed.job.warehouseScope !== 'ALL'
        ? claimed.job.warehouseScope
        : claimed.warehouseMappings.find((m) => m.enabled)?.anchantoWarehouse || 'Anchanto Default';

    const warehousesCaptured = new Set<string>();
    let buffer: CapturedAnchantoRow[] = [];
    let batchIndex = 0;
    let totalItemsUploaded = 0;

    const flushBuffer = async (force = false) => {
      if (buffer.length === 0) return;
      if (!force && buffer.length < callbacks.batchSize) return;
      const chunk = buffer.splice(0, buffer.length);
      await callbacks.onBatchReady(batchIndex++, chunk);
      totalItemsUploaded += chunk.length;
    };

    // 4. Paginate through all inventory pages with cycle detection & strict deadline guard
    const seenPageSignatures = new Set<string>();
    const MAX_PAGES = 500;

    for (let pageNo = 1; pageNo <= MAX_PAGES; pageNo++) {
      if (Date.now() > deadline) {
        return {
          ok: false,
          errorCode: 'TIMEOUT',
          errorMessage: `Pengambilan data Anchanto melebihi batas waktu ${claimed.job.timeoutSeconds} detik pada halaman ${pageNo}.`,
          retryable: true,
        };
      }

      const challenge = await detectSecurityChallenge(page);
      if (challenge) {
        return {
          ok: false,
          errorCode: challenge.reason,
          errorMessage: challenge.message,
          interventionReason: challenge.reason,
          retryable: false,
        };
      }

      const { headers, colMap, rows } = await readCurrentTableRows(page, selectors, fallbackWh);
      if (pageNo === 1 && headers.length > 0 && colMap.onHand < 0 && colMap.available < 0 && colMap.reserved < 0 && colMap.inbound < 0) {
        return {
          ok: false,
          errorCode: 'SELECTOR_CHANGED',
          errorMessage: `Header tabel Inventory Anchanto (${headers.slice(0, 8).join(', ')}) tidak memuat kolom On Hand / Available / Reserved Stock yang dikenali. Sesuaikan Selector Overrides.`,
          retryable: false,
        };
      }

      const sig = rows
        .slice(0, 5)
        .map((r) => `${r.warehouse}:${r.sku}:${r.onHandStock}:${r.availableStock}`)
        .join('|');
      if (sig && seenPageSignatures.has(sig)) {
        break; // Reached repeated final page
      }
      if (sig) seenPageSignatures.add(sig);

      for (const row of rows) {
        warehousesCaptured.add(row.warehouse);
        buffer.push(row);
      }
      await flushBuffer(false);

      // Check Next Page button
      const nextBtn = page.locator(selectors.nextPageButton).first();
      const canNext =
        (await nextBtn.count()) > 0 &&
        (await nextBtn.isVisible().catch(() => false)) &&
        (await nextBtn.isEnabled().catch(() => false));
      if (!canNext) break;

      await Promise.all([
        page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => undefined),
        nextBtn.click(),
      ]);
      await page.waitForTimeout(1000);
    }

    await flushBuffer(true);

    if (totalItemsUploaded === 0) {
      return {
        ok: false,
        errorCode: 'EMPTY_INVENTORY',
        errorMessage:
          'Tabel Inventory Anchanto terbaca kosong (0 SKU). Pastikan akun memiliki izin membaca gudang yang dipilih atau periksa Selector Overrides.',
        retryable: false,
      };
    }

    const finalState = JSON.stringify(await context.storageState());
    await callbacks.onSessionReady(finalState);

    return {
      ok: true,
      storageStateJson: finalState,
      warehousesCaptured: [...warehousesCaptured],
      totalItemsUploaded,
      message: `Berhasil mengambil ${totalItemsUploaded} baris stok dari ${warehousesCaptured.size} warehouse Anchanto.`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      errorCode: /timeout/i.test(msg) ? 'TIMEOUT' : 'PLAYWRIGHT_ERROR',
      errorMessage: `Kegagalan otomatisasi browser Playwright: ${msg.slice(0, 600)}`,
      retryable: true,
    };
  } finally {
    if (context) await context.close().catch(() => undefined);
    if (browser) await browser.close().catch(() => undefined);
  }
}

/**
 * Official Super Admin Interactive Login helper:
 * Launches a visible browser window so Super Admin signs in manually (including OTP/MFA/CAPTCHA),
 * then returns the verified Playwright storageState JSON for encrypted backend persistence.
 */
export async function runInteractiveSuperAdminLogin(portalUrl: string): Promise<string> {
  const browser = await chromium.launch({ headless: false });
  const context = await browser.newContext({ viewport: { width: 1366, height: 860 } });
  const page = await context.newPage();
  try {
    console.log(`[interactive-login] Membuka ${portalUrl} — silakan login & selesaikan OTP/CAPTCHA secara manual.`);
    await page.goto(portalUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    console.log('[interactive-login] Menunggu autentikasi selesai (maksimal 5 menit)...');
    const deadline = Date.now() + 5 * 60_000;
    while (Date.now() < deadline) {
      await page.waitForTimeout(2000);
      const onLogin = await isOnLoginPage(page, DEFAULT_SELECTORS);
      const challenge = await detectSecurityChallenge(page);
      if (!onLogin && !challenge) {
        await page.waitForTimeout(2000);
        const stateJson = JSON.stringify(await context.storageState());
        console.log('[interactive-login] Autentikasi terdeteksi selesai! Menyimpan session terenkripsi...');
        return stateJson;
      }
    }
    throw new Error('Batas waktu interactive-login (5 menit) terlewati sebelum login selesai.');
  } finally {
    await context.close().catch(() => undefined);
    await browser.close().catch(() => undefined);
  }
}

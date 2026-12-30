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

const DESKTOP_CHROME_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36';

const DEFAULT_SELECTORS: AnchantoSelectors = {
  // Anchanto WMS (scrwms.anchanto.com Angular reactive form) prioritized, followed by OMS/generic fallbacks
  emailInput:
    'input[formcontrolname="email_id"], input[aria-label="Email ID"], input[name="email"], input[type="email"], input[name*="email" i], input[name*="user" i], input[id*="email" i], input[placeholder*="email" i]',
  passwordInput:
    'input[formcontrolname="password"], input#password, input[type="password"], input[name*="pass" i], input[id*="pass" i]',
  submitButton:
    'form button.btn-red, form button:text-is("SUBMIT"), button[type="submit"]:not(.sso-link):not(:has-text("SSO")), input[type="submit"], button:has-text("Log In"):not(:has-text("SSO")), button:has-text("Login"):not(:has-text("SSO")), button:has-text("Sign In"):not(:has-text("SSO"))',
  inventoryUrlPath: '/inventory',
  inventoryNavLink:
    'a[data-role="link"][data-nav="Inventory"], a[href="/inventory"], a[href*="inventory" i], nav a:has-text("Inventory"), [role="menuitem"]:has-text("Inventory"), a:has-text("Stock")',
  warehouseSelect:
    'div.menu-list-item ng-select[bindlabel="attributes.name"][bindvalue="id"], select[name*="warehouse" i], [data-testid*="warehouse" i], [aria-label*="warehouse" i]',
  tableContainer: 'table.main-table, table, [role="grid"], .ant-table, .MuiDataGrid-root',
  tableHeaderCells: 'table.main-table thead tr#ngtable-row th, table thead th, [role="columnheader"]',
  tableRows: 'table.main-table tbody tr, table tbody tr, [role="rowgroup"] [role="row"]',
  nextPageButton:
    'div.pagination-right-side ul.pagination li.page-item:not(.disabled) a.page-link[aria-label="Next"], button[aria-label*="next" i]:not([disabled]), a[aria-label*="next" i]:not([aria-disabled="true"]), li.next:not(.disabled) a, .ant-pagination-next:not(.ant-pagination-disabled) button, button:has-text("Next"):not([disabled])',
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

function isAnchantoWmsPortal(portalUrl: string, portalType?: string): boolean {
  if (portalType === 'wms') return true;
  return /wms/i.test(portalUrl);
}

/**
 * Safe, zero-secret page diagnostic snapshot for worker troubleshooting logs.
 * NEVER reads input values, cookies, localStorage, sessionStorage, or authorization headers.
 */
async function logPageDiag(page: Page, stage: string, selectors: AnchantoSelectors): Promise<void> {
  try {
    const info = await page.evaluate(
      ({ invSel, tblSel, rowSel }) => {
        const title = document.title || '';
        const headings = Array.from(document.querySelectorAll('h1, h2, h3, h4, .modal-title'))
          .map((el) => (el.textContent || '').replace(/\s+/g, ' ').trim())
          .filter(Boolean)
          .slice(0, 5);
        const bodySample = (document.body?.innerText || '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 240);
        const hasPasswordInput = Boolean(document.querySelector('input[type="password"]'));
        const hasAppMenu = Boolean(document.querySelector('.primary-menu, app-menu, a[data-nav="Inventory"]'));
        const invLinks = document.querySelectorAll('a[data-nav="Inventory"], a[href*="/inventory"]').length;
        const tables = document.querySelectorAll('table').length;
        const mainTableRows = document.querySelectorAll('table.main-table tbody tr').length;
        const dialogs = document.querySelectorAll('[role="dialog"], ngb-modal-window, .modal.show').length;
        const lsKeyCount = (() => {
          try {
            return window.localStorage.length;
          } catch {
            return -1;
          }
        })();
        const ssKeyCount = (() => {
          try {
            return window.sessionStorage.length;
          } catch {
            return -1;
          }
        })();
        return {
          title,
          headings,
          bodySample,
          hasPasswordInput,
          hasAppMenu,
          invLinks,
          tables,
          mainTableRows,
          dialogs,
          lsKeyCount,
          ssKeyCount,
          invSelLen: invSel.length,
          tblSelLen: tblSel.length,
          rowSelLen: rowSel.length,
        };
      },
      {
        invSel: selectors.inventoryNavLink,
        tblSel: selectors.tableContainer,
        rowSel: selectors.tableRows,
      }
    );
    console.log(
      `[worker][diag][${stage}] url=${page.url()} | title="${info.title}" | appMenu=${info.hasAppMenu} invLinks=${info.invLinks} tables=${info.tables} mainRows=${info.mainTableRows} dialogs=${info.dialogs} passInput=${info.hasPasswordInput} ls=${info.lsKeyCount} ss=${info.ssKeyCount} | headings=${JSON.stringify(info.headings)} | text="${info.bodySample}"`
    );
  } catch (err) {
    console.log(`[worker][diag][${stage}] url=${page.url()} (diag err: ${err instanceof Error ? err.message : String(err)})`);
  }
}

/**
 * Dismiss Anchanto WMS cookie consent modal (<app-cookie-consent> / ngb-modal-window.cookie-consent-sheet).
 * Without choosing a cookie preference, Anchanto WMS keeps the login SUBMIT button disabled.
 */
async function dismissCookieConsentIfPresent(page: Page): Promise<boolean> {
  const modal = page
    .locator(
      'ngb-modal-window.cookie-consent-sheet, ngb-modal-window[aria-labelledby="cookieConsentTitle"], app-cookie-consent'
    )
    .first();

  if ((await modal.count().catch(() => 0)) === 0) return false;
  if (!(await modal.isVisible().catch(() => false))) return false;

  const rejectBtn = modal.locator('button:has-text("Reject optional cookies")').first();
  const acceptBtn = modal.locator('button:has-text("Accept optional cookies")').first();

  if ((await rejectBtn.count()) > 0 && (await rejectBtn.isVisible().catch(() => false))) {
    await rejectBtn.click({ timeout: 8_000 }).catch(() => undefined);
  } else if ((await acceptBtn.count()) > 0 && (await acceptBtn.isVisible().catch(() => false))) {
    await acceptBtn.click({ timeout: 8_000 }).catch(() => undefined);
  } else {
    return false;
  }

  await modal.waitFor({ state: 'hidden', timeout: 8_000 }).catch(() => undefined);
  await page.waitForTimeout(400);
  return true;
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
      (bodyText.includes('cloudflare') && bodyText.includes('checking your browser'));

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
    onHand: find([/on[\s-]*hand/, /physical\s*stock/, /total\s*stock/, /total\s*qty/, /stock\s*on\s*hand/, /\busable\b/]),
    available: find([/available(\s*to\s*purchase|\s*stock|\s*qty)?/, /\batp\b/, /sellable/]),
    reserved: find([/reserved/, /buffer/, /allocated/, /committed/, /on[\s-]*hold/]),
    inbound: find([/inbound/, /incoming/, /in[\s-]*transit/]),
    lastUpdated: find([/last\s*updated/, /updated\s*at/, /modified/, /sync\s*time/]),
  };
}

async function isOnLoginPage(page: Page, selectors: AnchantoSelectors): Promise<boolean> {
  const url = page.url().toLowerCase();
  if (
    url.includes('/login') ||
    url.includes('/sso-login') ||
    url.includes('/signin') ||
    url.includes('/sign-in') ||
    url.includes('/auth')
  ) {
    return true;
  }
  const hasPass = (await page.locator(selectors.passwordInput).count()) > 0;
  return hasPass;
}

/**
 * Evaluate comma-separated selectors in STRICT PRIORITY ORDER (instead of DOM document order),
 * preventing an earlier non-primary button (like "Sign in with SSO") from shadowing the real SUBMIT button.
 */
async function resolveFirstByPriority(page: Page, selectorList: string) {
  const parts = selectorList
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const sel of parts) {
    const loc = page.locator(sel).first();
    if ((await loc.count().catch(() => 0)) > 0) {
      return loc;
    }
  }
  return page.locator(selectorList).first();
}

async function hasAuthenticatedAppShell(page: Page, selectors: AnchantoSelectors): Promise<boolean> {
  if (await isOnLoginPage(page, selectors)) return false;
  const appShell = page.locator(
    `a[data-role="link"][data-nav="Inventory"], .primary-menu, app-menu, table.main-table, ${selectors.inventoryNavLink}`
  );
  return (await appShell.count().catch(() => 0)) > 0;
}

async function performLogin(
  page: Page,
  claimed: ClaimedJobPayload,
  selectors: AnchantoSelectors,
  hasRestoredSession: boolean
): Promise<
  | { ok: true }
  | {
      ok: false;
      errorCode: string;
      errorMessage: string;
      interventionReason?: '' | 'OTP_REQUIRED' | 'MFA_REQUIRED' | 'CAPTCHA_REQUIRED';
    }
> {
  const { portalUrl, portalType, username, password } = claimed.credentials;
  const wmsPortal = isAnchantoWmsPortal(portalUrl, portalType);
  const origin = new URL(portalUrl).origin;

  // If we have a saved session on Anchanto WMS and portalUrl points to /login, test /dashboard/operational-view first.
  // If session is valid (in cookies/localStorage), app shell loads; if session expired (or token lived in sessionStorage),
  // Angular bounces to /login (or fails to render app shell) and we proceed cleanly to credential login!
  const entryUrl =
    hasRestoredSession && wmsPortal && /\/login\/?$/i.test(new URL(portalUrl).pathname)
      ? `${origin}/dashboard/operational-view`
      : portalUrl;

  console.log(
    `[worker][diag] performLogin start: portalType=${portalType} wms=${wmsPortal} hasRestoredSession=${hasRestoredSession} entryUrl=${entryUrl}`
  );

  await page.goto(entryUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  // Wait for Angular/SPA shell past splash screen
  await page
    .locator(
      `ngb-modal-window.cookie-consent-sheet, input[formcontrolname="email_id"], input[type="password"], a[data-role="link"][data-nav="Inventory"], .primary-menu, table.main-table`
    )
    .first()
    .waitFor({ state: 'attached', timeout: 25_000 })
    .catch(() => undefined);
  await page.waitForTimeout(1500);

  await dismissCookieConsentIfPresent(page);
  await logPageDiag(page, 'after-entry', selectors);

  const preChallenge = await detectSecurityChallenge(page);
  if (preChallenge) {
    return {
      ok: false,
      errorCode: preChallenge.reason,
      errorMessage: preChallenge.message,
      interventionReason: preChallenge.reason,
    };
  }

  // Only skip credential login if we positively confirm the authenticated app shell (or non-login non-WMS app)
  if (await hasAuthenticatedAppShell(page, selectors)) {
    console.log('[worker][diag] Restored session verified active (app shell present).');
    return { ok: true };
  }

  // If restored session check didn't land on /login OR app shell, navigate explicitly to login portalUrl
  if (!(await isOnLoginPage(page, selectors))) {
    if (wmsPortal || hasRestoredSession) {
      const loginUrl = /\/login\/?$/i.test(new URL(portalUrl).pathname) ? portalUrl : `${origin}/login`;
      console.log(`[worker][diag] App shell belum muncul pada ${page.url()}, membuka halaman login ${loginUrl}...`);
      await page.goto(loginUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
      await page
        .locator(`ngb-modal-window.cookie-consent-sheet, ${selectors.emailInput}, a[data-role="link"][data-nav="Inventory"]`)
        .first()
        .waitFor({ state: 'attached', timeout: 20_000 })
        .catch(() => undefined);
      await page.waitForTimeout(1200);
      await dismissCookieConsentIfPresent(page);
      await logPageDiag(page, 'after-login-goto', selectors);

      if (await hasAuthenticatedAppShell(page, selectors)) {
        return { ok: true };
      }
    } else {
      return { ok: true };
    }
  }

  if (!username || !password) {
    return {
      ok: false,
      errorCode: 'AUTH_FAILED',
      errorMessage: 'Kredensial Anchanto tidak lengkap di backend.',
    };
  }

  const emailLoc = await resolveFirstByPriority(page, selectors.emailInput);
  const passLoc = await resolveFirstByPriority(page, selectors.passwordInput);
  const submitLoc = await resolveFirstByPriority(page, selectors.submitButton);

  if ((await emailLoc.count()) === 0 || (await passLoc.count()) === 0 || (await submitLoc.count()) === 0) {
    await logPageDiag(page, 'missing-login-inputs', selectors);
    return {
      ok: false,
      errorCode: 'SELECTOR_CHANGED',
      errorMessage:
        'Halaman login Anchanto tidak menampilkan kolom email/password/tombol SUBMIT yang dikenali. Perbarui Selector Overrides di Integration Settings bila struktur portal berubah.',
    };
  }

  const submitBtnText = ((await submitLoc.textContent().catch(() => '')) || '').replace(/\s+/g, ' ').trim();
  console.log(`[worker][diag] Filling credentials & targeting submit button="${submitBtnText}"`);

  await emailLoc.click({ timeout: 10_000 }).catch(() => undefined);
  await emailLoc.fill(username);
  await passLoc.click({ timeout: 10_000 }).catch(() => undefined);
  await passLoc.fill(password);
  await passLoc.blur().catch(() => undefined);

  // Check cookie modal again in case it rendered lazily after initial load
  await dismissCookieConsentIfPresent(page);

  // Wait up to 8s for Angular form validation & cookie-consent gate to enable SUBMIT button
  const enableDeadline = Date.now() + 8_000;
  while (Date.now() < enableDeadline) {
    if (await submitLoc.isEnabled().catch(() => false)) break;
    await dismissCookieConsentIfPresent(page);
    await page.waitForTimeout(300);
  }

  if (!(await submitLoc.isEnabled().catch(() => false))) {
    await logPageDiag(page, 'submit-disabled', selectors);
    return {
      ok: false,
      errorCode: 'AUTH_FAILED',
      errorMessage:
        'Tombol SUBMIT login Anchanto tetap nonaktif (kemungkinan cookie consent belum diterima atau format email/password ditolak validasi form).',
    };
  }

  await submitLoc.click();

  // Wait for either URL to leave /login (and NOT /sso-login) OR an error alert/challenge to appear
  await Promise.race([
    page
      .waitForURL((u) => !/\/(login|sso-login|signin|sign-in)/i.test(u.pathname), { timeout: 30_000 })
      .catch(() => undefined),
    page
      .locator('[role="alert"], .toast-error, .alert-danger, .ant-message-error, .error-message')
      .first()
      .waitFor({ state: 'visible', timeout: 15_000 })
      .catch(() => undefined),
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
    await logPageDiag(page, 'still-on-login', selectors);
    const errSnippet = await page
      .evaluate(() => {
        const el = document.querySelector(
          '[role="alert"], .toast-error, .toast-message, .error, .alert-danger, .ant-message-error, .MuiAlert-standardError'
        );
        return (el?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 220);
      })
      .catch(() => '');
    return {
      ok: false,
      errorCode: 'AUTH_FAILED',
      errorMessage: errSnippet
        ? `Login Anchanto ditolak: ${errSnippet}`
        : `Login Anchanto gagal (tetap di ${page.url()}). Periksa kembali username/email, password, atau portal URL.`,
    };
  }

  // Let post-login Angular shell settle so cookies + localStorage tokens are fully persisted
  await page
    .locator(`a[data-role="link"][data-nav="Inventory"], .primary-menu, app-menu, table.main-table, nav`)
    .first()
    .waitFor({ state: 'attached', timeout: 20_000 })
    .catch(() => undefined);
  await page.waitForTimeout(1000);
  await logPageDiag(page, 'after-submit', selectors);

  if (wmsPortal && !(await hasAuthenticatedAppShell(page, selectors))) {
    return {
      ok: false,
      errorCode: 'AUTH_FAILED',
      errorMessage: `Login Anchanto belum mencapai dashboard WMS (URL: ${page.url()}). Periksa kredensial atau apakah akun memerlukan verifikasi tambahan.`,
    };
  }

  return { ok: true };
}

async function waitForInventoryTableReady(page: Page, selectors: AnchantoSelectors, timeoutMs = 25_000): Promise<boolean> {
  try {
    await page.locator(selectors.tableRows).first().waitFor({ state: 'visible', timeout: timeoutMs });
    return true;
  } catch {
    return (await page.locator(selectors.tableContainer).count()) > 0;
  }
}

async function navigateToInventory(
  page: Page,
  claimed: ClaimedJobPayload,
  selectors: AnchantoSelectors
): Promise<boolean> {
  const wmsPortal = isAnchantoWmsPortal(claimed.credentials.portalUrl, claimed.credentials.portalType);
  const origin = new URL(claimed.credentials.portalUrl).origin;

  // 1. Try clicking visible primary sidebar Inventory link (a[data-role="link"][data-nav="Inventory"])
  const navLink = await resolveFirstByPriority(page, selectors.inventoryNavLink);
  if ((await navLink.count()) > 0 && (await navLink.isVisible().catch(() => false))) {
    console.log('[worker][diag] Clicking sidebar Inventory navLink...');
    const productsResp = wmsPortal
      ? page.waitForResponse((r) => r.url().includes('/api/v1/products') && r.status() === 200, { timeout: 25_000 }).catch(() => null)
      : Promise.resolve(null);
    await navLink.click().catch(() => undefined);
    await productsResp;
    await page.waitForTimeout(1200);
    await logPageDiag(page, 'after-nav-click', selectors);
    if (await waitForInventoryTableReady(page, selectors, 20_000)) return true;
  }

  // 2. Fallback: direct URL path relative to portal origin
  const candidates = wmsPortal
    ? Array.from(
        new Set([
          selectors.inventoryUrlPath.startsWith('http')
            ? selectors.inventoryUrlPath
            : `${origin}${selectors.inventoryUrlPath.startsWith('/') ? '' : '/'}${selectors.inventoryUrlPath}`,
          `${origin}/inventory/1/product/all`,
        ])
      )
    : [
        selectors.inventoryUrlPath.startsWith('http')
          ? selectors.inventoryUrlPath
          : `${origin}${selectors.inventoryUrlPath.startsWith('/') ? '' : '/'}${selectors.inventoryUrlPath}`,
      ];

  for (const invUrl of candidates) {
    console.log(`[worker][diag] Navigating directly to inventory candidate: ${invUrl}`);
    const productsResp2 = wmsPortal
      ? page.waitForResponse((r) => r.url().includes('/api/v1/products') && r.status() === 200, { timeout: 25_000 }).catch(() => null)
      : Promise.resolve(null);
    await page.goto(invUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await productsResp2;
    await page.waitForTimeout(1500);
    await logPageDiag(page, 'after-inv-goto', selectors);

    // If Anchanto redirected back to /login (e.g., sessionStorage-only token expired), re-login right here!
    if (await isOnLoginPage(page, selectors)) {
      console.log('[worker][diag] Redirected to /login during navigateToInventory; retrying fresh login...');
      const relogin = await performLogin(page, claimed, selectors, false);
      if (!relogin.ok) return false;
      const navAfterRelogin = page.locator(selectors.inventoryNavLink).first();
      if ((await navAfterRelogin.count()) > 0 && (await navAfterRelogin.isVisible().catch(() => false))) {
        const resp3 = wmsPortal
          ? page.waitForResponse((r) => r.url().includes('/api/v1/products') && r.status() === 200, { timeout: 25_000 }).catch(() => null)
          : Promise.resolve(null);
        await navAfterRelogin.click().catch(() => undefined);
        await resp3;
        await page.waitForTimeout(1200);
        await logPageDiag(page, 'after-relogin-nav', selectors);
        if (await waitForInventoryTableReady(page, selectors, 20_000)) return true;
      }
      continue;
    }

    if (await waitForInventoryTableReady(page, selectors, 25_000)) return true;
  }

  return false;
}

async function readActiveWmsWarehouseName(page: Page): Promise<string> {
  return page
    .evaluate(() => {
      const sel = document.querySelector('div.menu-list-item ng-select[bindlabel="attributes.name"][bindvalue="id"]');
      if (!sel) return '';
      const valLabel = (sel.querySelector('.ng-value-label, .ng-value')?.textContent || '').replace(/\s+/g, ' ').trim();
      if (valLabel) return valLabel;
      const container = sel.closest('div.menu-list-item, li');
      if (!container) return '';
      return (container.textContent || '')
        .replace(/Select\s+Warehouse/gi, '')
        .replace(/\s+/g, ' ')
        .trim();
    })
    .catch(() => '');
}

/**
 * Anchanto WMS: Discover concrete warehouse options from the Inventory secondary sidebar ng-select
 * (`div.menu-list-item ng-select[bindlabel="attributes.name"][bindvalue="id"]`).
 */
async function discoverAnchantoWmsWarehouses(
  page: Page,
  requestedScope: string
): Promise<{ activeName: string; targets: string[]; hasSwitcher: boolean }> {
  const switcher = page
    .locator('div.menu-list-item ng-select[bindlabel="attributes.name"][bindvalue="id"]')
    .first();
  if ((await switcher.count().catch(() => 0)) === 0) {
    return { activeName: '', targets: [], hasSwitcher: false };
  }

  const activeName = await readActiveWmsWarehouseName(page);

  const container = switcher.locator('.ng-select-container').first();
  if (!(await container.isVisible().catch(() => false))) {
    return { activeName, targets: activeName ? [activeName] : [], hasSwitcher: true };
  }

  try {
    await container.click({ timeout: 4_000 });
    await page.locator('ng-dropdown-panel .ng-option').first().waitFor({ state: 'visible', timeout: 4_000 });
    const allOptions = await page
      .locator('ng-dropdown-panel .ng-option')
      .allTextContents()
      .then((arr) =>
        arr
          .map((t) => t.replace(/\s+/g, ' ').trim())
          .filter(Boolean)
      );
    // Close dropdown cleanly without mutating current selection
    await page.keyboard.press('Escape').catch(() => undefined);
    await page.waitForTimeout(200);

    const concrete = allOptions.filter((o) => o.toLowerCase() !== 'all warehouses');
    if (concrete.length === 0) {
      return { activeName, targets: activeName ? [activeName] : [], hasSwitcher: true };
    }

    if (requestedScope && requestedScope !== 'ALL') {
      const wanted = requestedScope.trim().toLowerCase();
      const matched = concrete.filter(
        (w) => w.toLowerCase() === wanted || w.toLowerCase().includes(wanted) || wanted.includes(w.toLowerCase())
      );
      return { activeName, targets: matched.length ? matched : [concrete[0]], hasSwitcher: true };
    }

    return { activeName, targets: concrete, hasSwitcher: true };
  } catch {
    await page.keyboard.press('Escape').catch(() => undefined);
    return { activeName, targets: activeName ? [activeName] : [], hasSwitcher: true };
  }
}

async function selectAnchantoWmsWarehouse(page: Page, targetWarehouse: string): Promise<string> {
  const switcher = page
    .locator('div.menu-list-item ng-select[bindlabel="attributes.name"][bindvalue="id"]')
    .first();
  if ((await switcher.count().catch(() => 0)) === 0) return targetWarehouse;

  const current = await readActiveWmsWarehouseName(page);

  if (current && current.toLowerCase() === targetWarehouse.toLowerCase()) {
    return current;
  }

  try {
    await switcher.locator('.ng-select-container').first().click({ timeout: 4_000 });
    await page.locator('ng-dropdown-panel .ng-option').first().waitFor({ state: 'visible', timeout: 4_000 });
    const options = page.locator('ng-dropdown-panel .ng-option');
    const count = await options.count();
    for (let i = 0; i < count; i++) {
      const opt = options.nth(i);
      const txt = ((await opt.textContent({ timeout: 2_000 }).catch(() => '')) || '').replace(/\s+/g, ' ').trim();
      if (txt.toLowerCase() === targetWarehouse.toLowerCase()) {
        const respWait = page
          .waitForResponse((r) => r.url().includes('/api/v1/products') && r.status() === 200, { timeout: 25_000 })
          .catch(() => null);
        await opt.click();
        await respWait;
        await page.waitForTimeout(600);
        return txt;
      }
    }
    await page.keyboard.press('Escape').catch(() => undefined);
  } catch {
    await page.keyboard.press('Escape').catch(() => undefined);
  }

  return current || targetWarehouse;
}

/**
 * Anchanto WMS: Increase "Item Per Page" from default 10 to 200 (20x faster: ~11 pages instead of ~218 pages).
 */
async function setAnchantoWmsPageSize(page: Page, preferredSizes: number[] = [200, 100, 50]): Promise<number | null> {
  const pageSizeSelect = page.locator('div.box.foot div.pagination-left-side ng-select').first();
  if ((await pageSizeSelect.count().catch(() => 0)) === 0) return null;

  const currentVal = await page
    .evaluate(() => {
      const sel = document.querySelector('div.box.foot div.pagination-left-side ng-select');
      const txt = (sel?.querySelector('.ng-value-label, .ng-value')?.textContent || sel?.textContent || '').trim();
      const m = txt.match(/\d+/);
      return m ? Number(m[0]) : 0;
    })
    .catch(() => 0);
  if (currentVal >= preferredSizes[0]) return currentVal;

  try {
    await pageSizeSelect.scrollIntoViewIfNeeded().catch(() => undefined);
    await pageSizeSelect.locator('.ng-select-container').first().click({ timeout: 4_000 });
    await page.locator('ng-dropdown-panel .ng-option').first().waitFor({ state: 'visible', timeout: 4_000 });

    const options = page.locator('ng-dropdown-panel .ng-option');
    const count = await options.count();
    const available: Array<{ idx: number; size: number }> = [];
    for (let i = 0; i < count; i++) {
      const txt = ((await options.nth(i).textContent({ timeout: 2_000 }).catch(() => '')) || '').trim();
      const num = Number(txt);
      if (Number.isFinite(num) && num > 0) available.push({ idx: i, size: num });
    }

    let chosen: { idx: number; size: number } | undefined;
    for (const pref of preferredSizes) {
      chosen = available.find((a) => a.size === pref);
      if (chosen) break;
    }
    if (!chosen && available.length > 0) {
      chosen = available.sort((a, b) => b.size - a.size)[0];
    }

    if (!chosen || chosen.size === currentVal) {
      await page.keyboard.press('Escape').catch(() => undefined);
      return currentVal || null;
    }

    const respWait = page
      .waitForResponse((r) => r.url().includes('/api/v1/products') && r.status() === 200, { timeout: 30_000 })
      .catch(() => null);
    await options.nth(chosen.idx).click();
    await respWait;

    // Wait for DOM rows to update past 10 rows (unless total products <= 10)
    const waitStart = Date.now();
    while (Date.now() - waitStart < 10_000) {
      const rowCount = await page.evaluate(() => document.querySelectorAll('table.main-table tbody tr').length).catch(() => 0);
      if (rowCount > 10) break;
      await page.waitForTimeout(250);
    }
    await page.waitForTimeout(250);
    console.log(`[worker] Anchanto WMS Item Per Page diatur ke ${chosen.size}`);
    return chosen.size;
  } catch (err) {
    await page.keyboard.press('Escape').catch(() => undefined);
    console.warn(
      '[worker] Gagal mengubah Item Per Page, melanjutkan dengan ukuran default:',
      err instanceof Error ? err.message : String(err)
    );
    return currentVal || null;
  }
}

/**
 * Anchanto WMS specialized table parser for `table.main-table` where all stock metrics live inside
 * the `Product Status` cell (`div.section-block div.section-block-first` with `.section-block-title` & `.section-block-value`).
 *
 * Verified live mapping on https://scrwms.anchanto.com/inventory/1/product/all:
 * - On Hand Stock  = Usable (physical usable stock in warehouse)
 * - Available      = ATP (Available To Purchase / sellable stock)
 * - Reserved       = max(Usable - ATP, Usable Blocked + Picking + Problem Order)
 * - Inbound        = Incoming
 */
async function readAnchantoWmsRows(
  page: Page,
  activeWarehouse: string
): Promise<{ detected: boolean; totalHint: string; rows: CapturedAnchantoRow[] }> {
  const extracted = await page.evaluate(() => {
    const table = document.querySelector('table.main-table');
    if (!table)
      return {
        detected: false,
        totalHint: '',
        items: [] as Array<{ sku: string; productName: string; metrics: Record<string, string>; rawStatusText: string }>,
      };

    const headers = Array.from(table.querySelectorAll('thead tr#ngtable-row th, thead th')).map((th) =>
      (th.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase()
    );
    const hasProductStatusCol = headers.some((h) => h.includes('product status'));
    const hasMetricBlocks = Boolean(table.querySelector('tbody td .section-block-first'));

    if (!hasProductStatusCol && !hasMetricBlocks) {
      return { detected: false, totalHint: '', items: [] };
    }

    const rawSkuIdx = headers.findIndex((h) => h === 'sku' || /\bsku\b/.test(h));
    const nameIdx = headers.findIndex((h) => h.includes('product name') || h === 'name');
    const statusIdx = headers.findIndex((h) => h.includes('product status'));

    const effectiveSkuIdx = rawSkuIdx >= 0 ? rawSkuIdx : 1;
    const effectiveNameIdx = nameIdx >= 0 ? nameIdx : 2;
    const effectiveStatusIdx = statusIdx >= 0 ? statusIdx : 4;

    const totalHint = (document.querySelector('span.orders-main-count')?.textContent || '')
      .replace(/\s+/g, ' ')
      .trim();

    const trList = Array.from(table.querySelectorAll('tbody tr'));
    const items: Array<{ sku: string; productName: string; metrics: Record<string, string>; rawStatusText: string }> = [];

    for (const tr of trList) {
      const tds = Array.from(tr.querySelectorAll('td'));
      if (tds.length < 5) continue;

      const skuTd = tds[effectiveSkuIdx];
      const nameTd = tds[effectiveNameIdx];
      const statusTd = tds[effectiveStatusIdx];
      if (!skuTd || !statusTd) continue;

      const sku = (
        skuTd.querySelector('button.button-as-div span')?.textContent ||
        skuTd.textContent ||
        ''
      )
        .replace(/\s+/g, ' ')
        .trim();
      if (!sku) continue;

      const productName = (
        nameTd?.querySelector('button.button-as-div span')?.textContent ||
        nameTd?.textContent ||
        ''
      )
        .replace(/\s+/g, ' ')
        .trim();

      const metrics: Record<string, string> = {};
      const blocks = Array.from(statusTd.querySelectorAll('.section-block-first'));
      for (const blk of blocks) {
        const label = (blk.querySelector('.section-block-title')?.textContent || '')
          .replace(/\s+/g, ' ')
          .trim()
          .toLowerCase();
        const val = (blk.querySelector('.section-block-value')?.textContent || '')
          .replace(/\s+/g, ' ')
          .trim();
        if (label) metrics[label] = val;
      }

      const rawStatusText = (statusTd.textContent || '').replace(/\s+/g, ' ').trim();
      items.push({ sku, productName, metrics, rawStatusText });
    }

    return { detected: true, totalHint, items };
  });

  if (!extracted.detected) {
    return { detected: false, totalHint: '', rows: [] };
  }

  const metricRegexExtract = (rawText: string, labelPattern: string): number | null => {
    const re = new RegExp(`(?:^|\\s)${labelPattern}\\s*[:·-]?\\s*(-?[\\d,]+(?:\\.\\d+)?)`, 'i');
    const m = rawText.match(re);
    return m ? parseNumberCell(m[1]) : null;
  };

  const rows: CapturedAnchantoRow[] = [];
  for (const item of extracted.items) {
    const getMetric = (key: string, fallbackPattern: string): number | null => {
      if (key in item.metrics) {
        const v = parseNumberCell(item.metrics[key]);
        if (v !== null) return v;
      }
      return metricRegexExtract(item.rawStatusText, fallbackPattern);
    };

    const incoming = getMetric('incoming', 'Incoming');
    const atp = getMetric('atp', 'ATP');
    const usable = getMetric('usable', 'Usable(?!\\s+Blocked)');
    const usableBlocked = getMetric('usable blocked', 'Usable\\s+Blocked');
    const picking = getMetric('picking', 'Picking');
    const problemOrder = getMetric('problem order', 'Problem\\s+Order');

    if (usable === null && atp === null && incoming === null) {
      continue;
    }

    const hasAllocComponents = usableBlocked !== null || picking !== null || problemOrder !== null;
    const allocSum = (usableBlocked ?? 0) + (picking ?? 0) + (problemOrder ?? 0);
    let reservedStock: number | null = null;
    if (usable !== null && atp !== null) {
      const delta = Math.max(0, Math.round((usable - atp) * 100) / 100);
      reservedStock = Math.max(delta, allocSum);
    } else if (hasAllocComponents) {
      reservedStock = allocSum;
    }

    rows.push({
      sku: item.sku,
      productName: item.productName,
      warehouse: activeWarehouse || 'Scarlett Warehouse',
      onHandStock: usable,
      availableStock: atp,
      reservedStock,
      inboundStock: incoming,
      lastUpdated: '',
    });
  }

  return { detected: true, totalHint: extracted.totalHint, rows };
}

async function readCurrentTableRows(
  page: Page,
  selectors: AnchantoSelectors,
  fallbackWarehouse: string
): Promise<{ isWmsGrid: boolean; totalHint: string; headers: string[]; colMap: ColumnIndices; rows: CapturedAnchantoRow[] }> {
  // 1. First try Anchanto WMS specialized parser (`table.main-table` with Product Status blocks)
  const wmsResult = await readAnchantoWmsRows(page, fallbackWarehouse);
  if (wmsResult.detected) {
    return {
      isWmsGrid: true,
      totalHint: wmsResult.totalHint,
      headers: ['SKU', 'Product Name', 'Product Status (Usable / ATP / Incoming / Reserved)'],
      colMap: { sku: 1, productName: 2, warehouse: -1, onHand: 4, available: 4, reserved: 4, inbound: 4, lastUpdated: -1 },
      rows: wmsResult.rows,
    };
  }

  // 2. Fallback: Generic OMS / standard HTML table parser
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

  return { isWmsGrid: false, totalHint: '', headers: raw.headers, colMap, rows: parsedRows };
}

async function getActivePaginationPageNumber(page: Page): Promise<string> {
  return page
    .evaluate(() =>
      (
        document.querySelector('div.pagination-right-side ul.pagination li.page-item.active a.page-link')?.textContent ||
        ''
      )
        .replace(/\s+/g, ' ')
        .trim()
    )
    .catch(() => '');
}

async function canClickNextPage(
  page: Page,
  selectors: AnchantoSelectors
): Promise<{ canNext: boolean; locator: ReturnType<Page['locator']> }> {
  const nextBtn = page.locator(selectors.nextPageButton).first();
  if ((await nextBtn.count().catch(() => 0)) === 0) {
    return { canNext: false, locator: nextBtn };
  }
  const visible = await nextBtn.isVisible().catch(() => false);
  const enabled = await nextBtn.isEnabled().catch(() => false);
  const ariaDisabled = await nextBtn.getAttribute('aria-disabled').catch(() => null);
  const parentDisabled = await nextBtn
    .evaluate((el) => Boolean(el.closest('li.disabled, .disabled')))
    .catch(() => false);

  return {
    canNext: visible && enabled && ariaDisabled !== 'true' && !parentDisabled,
    locator: nextBtn,
  };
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
      userAgent: DESKTOP_CHROME_UA,
      locale: 'en-US',
      storageState: parsedStorageState,
    });
    const page = await context.newPage();
    page.setDefaultTimeout(25_000);

    // Log safe API status diagnostics (URL path + HTTP status only — never headers/tokens/bodies)
    page.on('response', (resp) => {
      try {
        const u = new URL(resp.url());
        if (u.hostname.includes('anchanto.com') && (u.pathname.includes('/api/') || resp.status() >= 400)) {
          if (resp.status() >= 400 || u.pathname.includes('/products') || u.pathname.includes('/sign') || u.pathname.includes('/login') || u.pathname.includes('/auth')) {
            console.log(`[worker][api] ${resp.status()} ${u.hostname}${u.pathname}`);
          }
        }
      } catch {
        // ignore invalid URLs
      }
    });

    // 1. Login / Verify existing session
    const loginRes = await performLogin(page, claimed, selectors, Boolean(parsedStorageState));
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
      await logPageDiag(page, 'inventory-not-found', selectors);
      return {
        ok: false,
        errorCode: 'SELECTOR_CHANGED',
        errorMessage:
          `Berhasil login ke Anchanto tetapi tabel Inventory tidak ditemukan (URL terakhir: ${page.url()}). Periksa URL halaman Inventory atau Selector Overrides di Integration Settings.`,
        retryable: false,
      };
    }

    // 3. Determine warehouse scopes to iterate
    const fallbackWh =
      claimed.job.warehouseScope && claimed.job.warehouseScope !== 'ALL'
        ? claimed.job.warehouseScope
        : claimed.warehouseMappings.find((m) => m.enabled)?.anchantoWarehouse || 'Scarlett Warehouse';

    const wmsWhInfo = await discoverAnchantoWmsWarehouses(page, claimed.job.warehouseScope || 'ALL');
    const warehouseTargets =
      wmsWhInfo.hasSwitcher && wmsWhInfo.targets.length > 0
        ? wmsWhInfo.targets
        : [wmsWhInfo.activeName || fallbackWh];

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

    const MAX_PAGES = 600;

    for (const targetWh of warehouseTargets) {
      const activeWhName = wmsWhInfo.hasSwitcher
        ? await selectAnchantoWmsWarehouse(page, targetWh)
        : targetWh;

      // Speedup for Anchanto WMS: switch from 10 items/page -> 200 items/page (~20x faster)
      await setAnchantoWmsPageSize(page, [200, 100, 50]);

      const seenPageSignatures = new Set<string>();
      let warehouseAccum = 0;

      for (let pageNo = 1; pageNo <= MAX_PAGES; pageNo++) {
        if (Date.now() > deadline) {
          return {
            ok: false,
            errorCode: 'TIMEOUT',
            errorMessage: `Pengambilan data Anchanto melebihi batas waktu ${claimed.job.timeoutSeconds} detik pada halaman ${pageNo} (${activeWhName}).`,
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

        const { isWmsGrid, totalHint, headers, colMap, rows } = await readCurrentTableRows(
          page,
          selectors,
          activeWhName
        );

        if (
          pageNo === 1 &&
          !isWmsGrid &&
          headers.length > 0 &&
          colMap.onHand < 0 &&
          colMap.available < 0 &&
          colMap.reserved < 0 &&
          colMap.inbound < 0
        ) {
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
        warehouseAccum += rows.length;
        console.log(
          `[worker] [${activeWhName}] Halaman ${pageNo} terbaca: ${rows.length} SKU (akumulasi: ${warehouseAccum}${totalHint ? ` / ${totalHint}` : ''})`
        );
        await flushBuffer(false);

        // Check Next Page button
        const { canNext, locator: nextBtn } = await canClickNextPage(page, selectors);
        if (!canNext) break;

        const prevPageLabel = await getActivePaginationPageNumber(page);
        const prevFirstSku = rows[0]?.sku || '';

        const nextApiResp = isWmsGrid
          ? page
              .waitForResponse((r) => r.url().includes('/api/v1/products') && r.status() === 200, { timeout: 25_000 })
              .catch(() => null)
          : Promise.resolve(null);

        await nextBtn.scrollIntoViewIfNeeded().catch(() => undefined);
        await nextBtn.click();

        if (isWmsGrid) {
          await nextApiResp;
          // Fast single-evaluate check until new page DOM rows render (first SKU changes)
          const changeDeadline = Date.now() + 12_000;
          while (Date.now() < changeDeadline) {
            const snap = await page
              .evaluate(() => {
                const activePage = (
                  document.querySelector('div.pagination-right-side ul.pagination li.page-item.active a.page-link')
                    ?.textContent || ''
                )
                  .replace(/\s+/g, ' ')
                  .trim();
                const firstRow = document.querySelector('table.main-table tbody tr');
                const td1 = firstRow?.querySelectorAll('td')?.[1];
                const firstSku = (td1?.querySelector('button.button-as-div span')?.textContent || td1?.textContent || '')
                  .replace(/\s+/g, ' ')
                  .trim();
                return { activePage, firstSku };
              })
              .catch(() => ({ activePage: '', firstSku: '' }));
            if (
              prevFirstSku
                ? Boolean(snap.firstSku && snap.firstSku !== prevFirstSku)
                : Boolean(prevPageLabel && snap.activePage && snap.activePage !== prevPageLabel)
            ) {
              break;
            }
            await page.waitForTimeout(200);
          }
          await page.waitForTimeout(200);
        } else {
          await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => undefined);
          await page.waitForTimeout(1000);
        }
      }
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
      message: `Berhasil mengambil ${totalItemsUploaded} baris stok dari ${warehousesCaptured.size} warehouse Anchanto (${[...warehousesCaptured].join(', ')}).`,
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
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, userAgent: DESKTOP_CHROME_UA });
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

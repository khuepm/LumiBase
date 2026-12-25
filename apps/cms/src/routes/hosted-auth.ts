import { FREE_DOMAIN_SUFFIX } from '@lumibase/contracts/schemas';
import { sites } from '@lumibase/database';
import { eq } from 'drizzle-orm';
import { Hono, type Context } from 'hono';
import type { AppEnv } from '../env';
import { scopedDbFor, systemDbFor } from '../middleware/db';
import { prepareSiteDatabase } from '../middleware/db-routing';
import { loadHostedPagesPolicy, type HostedPagesPolicy } from '../services/auth/hosted-pages-settings';
import { HOSTED_AUTH_BASE_PATH, originOf, type HostedAuthPage } from '../services/auth/hosted-pages-url';
import { resolveHostSite } from '../services/domains/host-cache';
import { lookupActiveDomainSite } from '../services/domains/host-lookup';
import { allowUnauthenticatedLookup } from '../services/domains/host-lookup-brake';
import { isPlatformHost, isPlausibleHostname } from '../services/domains/platform-hosts';
import { siteExists } from '../services/domains/site-exists-cache';
import { isValidSiteId } from '../services/identifier-guard';
import { HOSTED_AUTH_SCRIPT } from './hosted-auth-script';

/**
 * Hosted auth pages (`auth.hostedPages`): the email-verification and
 * password-reset pages for a site that has no web frontend of its own, such
 * as a desktop app. PUBLIC on purpose: the person arriving from an email has
 * no session. Mounted at `/api/v1/hosted-auth` on the top-level app, before
 * the authenticated `api` mount, so it is served wherever the API is, including
 * a site's free `*.lumibase.dev` subdomain (the Worker route is
 * `*.lumibase.dev/api/*`).
 *
 * The pages hold no logic of their own. A same-origin script reads the token
 * from the URL fragment and calls the existing public endpoints
 * (`POST /api/v1/auth/verify-email`, `POST /api/v1/auth/reset-password`) with
 * `X-Lumi-Site`, so every rule, rate limit and audit of those endpoints applies
 * unchanged. The server only decides which site the page belongs to and
 * whether that site has turned the pages on.
 *
 * - `GET /verify-email?site=<id>#token=…`
 * - `GET /reset-password?site=<id>#token=…`
 * - `GET /hosted-auth.js` — the page script (no inline script: CSP `script-src 'self'`).
 */
export const hostedAuthRouter = new Hono<AppEnv>();

type Lang = 'en' | 'vi';

const TEXT = {
  en: {
    verifyTitle: 'Confirm your email',
    verifyWorking: 'Confirming your email…',
    verifyDone: 'Your email is confirmed. You can now sign in.',
    verifyAlready: 'Your email was already confirmed. You can sign in.',
    resetTitle: 'Choose a new password',
    resetIntro: 'Enter a new password for your account.',
    password: 'New password',
    confirm: 'Repeat the new password',
    submit: 'Save password',
    saving: 'Saving…',
    resetDone: 'Your password has been changed. Sign in with the new password.',
    mismatch: 'The two passwords do not match.',
    invalidLink: 'This link is invalid or has expired. Request a new one from the app.',
    disabled: 'This account is not active.',
    rateLimited: 'Too many attempts. Wait a moment and try again.',
    failed: 'Something went wrong. Try again.',
    retry: 'Try again',
    openApp: 'Open {app}',
    closeTab: 'You can close this tab.',
    notFoundTitle: 'Page not available',
    notFound: 'This page is not available for this site.',
    badSiteTitle: 'Link not valid',
    badSite: 'This link does not belong to this address.',
  },
  vi: {
    verifyTitle: 'Xác nhận email',
    verifyWorking: 'Đang xác nhận email…',
    verifyDone: 'Email của bạn đã được xác nhận. Giờ bạn có thể đăng nhập.',
    verifyAlready: 'Email của bạn đã được xác nhận trước đó. Bạn có thể đăng nhập.',
    resetTitle: 'Đặt mật khẩu mới',
    resetIntro: 'Nhập mật khẩu mới cho tài khoản của bạn.',
    password: 'Mật khẩu mới',
    confirm: 'Nhập lại mật khẩu mới',
    submit: 'Lưu mật khẩu',
    saving: 'Đang lưu…',
    resetDone: 'Mật khẩu đã được đổi. Hãy đăng nhập bằng mật khẩu mới.',
    mismatch: 'Hai mật khẩu không khớp.',
    invalidLink: 'Liên kết không hợp lệ hoặc đã hết hạn. Hãy yêu cầu liên kết mới từ ứng dụng.',
    disabled: 'Tài khoản này không hoạt động.',
    rateLimited: 'Thử quá nhiều lần. Hãy đợi một lát rồi thử lại.',
    failed: 'Đã có lỗi. Hãy thử lại.',
    retry: 'Thử lại',
    openApp: 'Mở {app}',
    closeTab: 'Bạn có thể đóng tab này.',
    notFoundTitle: 'Trang không khả dụng',
    notFound: 'Trang này không được bật cho site này.',
    badSiteTitle: 'Liên kết không hợp lệ',
    badSite: 'Liên kết này không thuộc địa chỉ này.',
  },
} as const;

type Strings = { [K in keyof (typeof TEXT)['en']]: string };

const HEX_COLOR = /^#[0-9a-f]{3}(?:[0-9a-f]{3})?$/i;

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** JSON for an inert `<script type="application/json">` block. */
function jsonForHtml(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function langOf(defaultLanguage: string | null | undefined): Lang {
  return (defaultLanguage ?? '').toLowerCase().startsWith('vi') ? 'vi' : 'en';
}

/** `returnUrl` with `event=…` added; null when the site set none. */
export function returnLink(returnUrl: string | null, event: 'email_verified' | 'password_reset'): string | null {
  if (!returnUrl) return null;
  try {
    const url = new URL(returnUrl);
    url.searchParams.set('event', event);
    return url.toString();
  } catch {
    return null;
  }
}

function shell(opts: { lang: Lang; title: string; brandColor: string; body: string }): string {
  return `<!doctype html><html lang="${opts.lang}"><head><meta charset="utf-8">`
    + `<meta name="viewport" content="width=device-width, initial-scale=1">`
    + `<meta name="robots" content="noindex, nofollow">`
    + `<title>${escapeHtml(opts.title)}</title>`
    + `<style>`
    + `:root{--brand:${opts.brandColor}}`
    + `body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;background:#f6f7f9;color:#1f2329;line-height:1.5}`
    + `main{max-width:26rem;margin:4rem auto;padding:2rem;background:#fff;border-radius:12px;box-shadow:0 1px 3px rgba(0,0,0,.08)}`
    + `.site{font-size:.875rem;color:#5c6370;margin:0 0 .25rem}`
    + `h1{font-size:1.25rem;margin:0 0 1rem}`
    + `label{display:block;font-size:.875rem;margin:.75rem 0 .25rem}`
    + `input{width:100%;box-sizing:border-box;padding:.6rem .7rem;border:1px solid #cdd1d8;border-radius:8px;font:inherit}`
    + `button,.btn{display:inline-block;margin-top:1rem;padding:.6rem 1rem;border:0;border-radius:8px;background:var(--brand);color:#fff;font:inherit;text-decoration:none;cursor:pointer}`
    + `button[disabled]{opacity:.6;cursor:default}`
    + `.msg{margin:1rem 0 0}.err{color:#b42318}.muted{color:#5c6370;font-size:.875rem}`
    + `[hidden]{display:none!important}`
    + `@media (prefers-color-scheme:dark){body{background:#15171a;color:#e6e8eb}main{background:#1e2125}.site,.muted{color:#9aa1ab}input{background:#15171a;color:inherit;border-color:#3a3f46}.err{color:#f97066}}`
    + `</style></head><body><main>${opts.body}</main></body></html>`;
}

function htmlResponse(c: Context<AppEnv>, html: string, status: 200 | 400 | 404 | 429): Response {
  c.header('Cache-Control', 'no-store');
  c.header('X-Robots-Tag', 'noindex, nofollow');
  return c.html(html, status);
}

function messagePage(c: Context<AppEnv>, lang: Lang, title: string, message: string, status: 400 | 404 | 429): Response {
  const body = `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`;
  return htmlResponse(c, shell({ lang, title, brandColor: '#2f6feb', body }), status);
}

/** Lower-cased host without port. */
function requestHost(c: Context<AppEnv>): string {
  return (c.req.header('host') ?? '').split(':')[0]?.toLowerCase() ?? '';
}

type SiteResolution =
  | { ok: true; siteId: string; byHost: boolean }
  | { ok: false; reason: 'mismatch' | 'unknown' };

/**
 * Hosts that serve every site, where `?site=` picks the page's site: the
 * instance's public origin (`LUMIBASE_PUBLIC_URL`, the origin an email links
 * to when the site has no domain of its own), the shared API host on the free
 * domain suffix (`api.lumibase.dev`) and a local development host.
 *
 * Named explicitly rather than "any host that is not a site domain": a host
 * the lookup cannot place (a database that cannot be read, a domain row the
 * lookup does not see) must not fall through to whatever site the query names.
 */
function isSharedHost(c: Context<AppEnv>, host: string): boolean {
  if (LOCAL_HOSTS.has(host)) return true;
  // Platform hosts (reserved labels under the free suffix, the public and
  // Studio URLs) are named by configuration and never route to a site.
  if (host && isPlatformHost(host, c.env)) return true;
  const suffix = (c.env?.LUMIBASE_FREE_DOMAIN_SUFFIX ?? FREE_DOMAIN_SUFFIX).trim().toLowerCase();
  if (suffix && host === `api.${suffix}`) return true;
  const proc = typeof process !== 'undefined' ? process.env : undefined;
  const origin = originOf(c.env?.LUMIBASE_PUBLIC_URL || proc?.LUMIBASE_PUBLIC_URL);
  return origin !== null && new URL(origin).hostname.toLowerCase() === host;
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);

/**
 * The site a page belongs to: the host's own site when the host is a site
 * domain, otherwise `?site=` on a shared host ({@link isSharedHost}: the
 * shared API host, the instance's public origin and the other platform hosts,
 * which never route to a site). A host that routes to one site never serves
 * another site's page, whatever the query says, and a host that is neither
 * serves no page.
 */
async function resolvePageSite(c: Context<AppEnv>): Promise<SiteResolution> {
  const querySite = c.req.query('site') ?? '';
  const host = requestHost(c);
  const cache = c.get('runtime')?.cache;
  let hostSite: string | null = null;
  if (host && cache && isPlausibleHostname(host) && !isPlatformHost(host, c.env)) {
    hostSite = await resolveHostSite(
      cache,
      host,
      (h) => lookupActiveDomainSite(systemDbFor(c), h, c.env),
      () => allowUnauthenticatedLookup(c),
    );
  }
  if (hostSite) {
    if (querySite && querySite !== hostSite) return { ok: false, reason: 'mismatch' };
    return { ok: true, siteId: hostSite, byHost: true };
  }
  if (!isSharedHost(c, host)) return { ok: false, reason: 'unknown' };
  if (querySite && isValidSiteId(querySite)) return { ok: true, siteId: querySite, byHost: false };
  return { ok: false, reason: 'unknown' };
}

interface SiteView {
  siteId: string;
  name: string;
  lang: Lang;
  brandColor: string;
  policy: HostedPagesPolicy;
}

async function loadSiteView(c: Context<AppEnv>, siteId: string): Promise<SiteView | null> {
  await prepareSiteDatabase(c, siteId);
  const db = scopedDbFor(c, siteId);
  const [site] = await db
    .select({ name: sites.name, displayTitle: sites.displayTitle, defaultLanguage: sites.defaultLanguage, branding: sites.branding })
    .from(sites)
    .where(eq(sites.id, siteId))
    .limit(1);
  if (!site) return null;
  const policy = await loadHostedPagesPolicy(db, siteId);
  const brand = (site.branding as { brandColor?: unknown } | null)?.brandColor;
  return {
    siteId,
    name: policy.appName ?? site.displayTitle ?? site.name,
    lang: langOf(site.defaultLanguage),
    brandColor: typeof brand === 'string' && HEX_COLOR.test(brand) ? brand : '#2f6feb',
    policy,
  };
}

function pageBody(page: HostedAuthPage, view: SiteView, t: Strings): { title: string; body: string } {
  const event = page === 'verify-email' ? 'email_verified' : 'password_reset';
  const open = returnLink(view.policy.returnUrl, event);
  const config = {
    page,
    site: view.siteId,
    apiBase: '/api/v1',
    text: t,
  };
  const done = `<div id="lb-done" hidden><p id="lb-done-text" class="msg"></p>`
    + (open
      // A function replacement: `$&` or `$'` in the name stays literal.
      ? `<a class="btn" href="${escapeHtml(open)}">${escapeHtml(t.openApp.replace('{app}', () => view.name))}</a>`
      : '')
    + `<p class="muted">${escapeHtml(t.closeTab)}</p></div>`;
  const title = page === 'verify-email' ? t.verifyTitle : t.resetTitle;
  const content = page === 'verify-email'
    ? `<p id="lb-status">${escapeHtml(t.verifyWorking)}</p>`
    : `<form id="lb-form" novalidate><p>${escapeHtml(t.resetIntro)}</p>`
      + `<label for="lb-password">${escapeHtml(t.password)}</label>`
      + `<input id="lb-password" name="password" type="password" autocomplete="new-password" required>`
      + `<label for="lb-confirm">${escapeHtml(t.confirm)}</label>`
      + `<input id="lb-confirm" name="confirm" type="password" autocomplete="new-password" required>`
      + `<button id="lb-submit" type="submit">${escapeHtml(t.submit)}</button></form>`;
  const body = `<p class="site">${escapeHtml(view.name)}</p><h1>${escapeHtml(title)}</h1>`
    + content
    + `<p id="lb-error" class="msg err" role="alert" hidden></p>`
    + (page === 'verify-email' ? `<button id="lb-retry" type="button" hidden>${escapeHtml(t.retry)}</button>` : '')
    + done
    + `<script type="application/json" id="lb-config">${jsonForHtml(config)}</script>`
    + `<script src="${HOSTED_AUTH_BASE_PATH}/hosted-auth.js" defer></script>`;
  return { title: `${title} · ${view.name}`, body };
}

async function servePage(c: Context<AppEnv>, page: HostedAuthPage): Promise<Response> {
  const resolved = await resolvePageSite(c);
  if (!resolved.ok) {
    return messagePage(c, 'en', TEXT.en.badSiteTitle, TEXT.en.badSite, 400);
  }
  const notFound = () => messagePage(c, 'en', TEXT.en.notFoundTitle, TEXT.en.notFound, 404);
  if (!resolved.byHost) {
    // `?site=` is the caller's choice: a per-IP budget and the cached
    // existence check keep made-up ids from reaching a site database.
    if (!(await allowUnauthenticatedLookup(c))) {
      return messagePage(c, 'en', TEXT.en.badSiteTitle, TEXT.en.rateLimited, 429);
    }
    if (!(await siteExists(systemDbFor(c), c.get('runtime')?.cache, resolved.siteId))) return notFound();
  }
  // Database errors are not caught: they answer 5xx, not a misleading 404.
  const view = await loadSiteView(c, resolved.siteId);
  // An unknown site and a site with the pages off answer alike, in English,
  // so the answer does not reveal which site ids exist.
  if (!view || !view.policy.enabled) return notFound();
  const t = TEXT[view.lang];
  const { title, body } = pageBody(page, view, t);
  return htmlResponse(c, shell({ lang: view.lang, title, brandColor: view.brandColor, body }), 200);
}

hostedAuthRouter.get('/verify-email', (c) => servePage(c, 'verify-email'));
hostedAuthRouter.get('/reset-password', (c) => servePage(c, 'reset-password'));
hostedAuthRouter.get('/hosted-auth.js', (c) => {
  c.header('Content-Type', 'application/javascript; charset=utf-8');
  c.header('Cache-Control', 'public, max-age=300');
  return c.body(HOSTED_AUTH_SCRIPT);
});

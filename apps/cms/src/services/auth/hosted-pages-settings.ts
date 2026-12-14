/**
 * Hosted auth pages (#hosted-auth): the site setting `auth.hostedPages`.
 *
 * A site whose end users have no web frontend of their own (a desktop or
 * mobile app) still gets email links that work. With the setting on, the
 * verification and password-reset emails point at pages this instance serves
 * on the site's own host (its primary domain or free `*.lumibase.dev`
 * subdomain), instead of `${siteUrl}/verify-email` / `/reset-password`:
 *
 *   {
 *     "enabled": true,
 *     "returnUrl": "wordai://auth/callback",   // optional: "Open the app" button
 *     "appName": "WordAI"                     // optional: label on the pages
 *   }
 *
 * `returnUrl` is checked against an allowlist: an `https:` URL, `http:` on
 * loopback only, or an app's own URL scheme in authority form
 * (`wordai://auth/callback`), which is how a desktop app is reopened after the
 * person finishes in the browser. Browser-internal, script-capable and OS
 * handler schemes (`javascript:`, `file:`, `ms-msdt:`, `search-ms:`,
 * `intent:` …) never qualify as app schemes. The pages add
 * `event=email_verified` or `event=password_reset` to it and never a token:
 * the app signs in through the normal API afterwards.
 *
 * Validated on write (`settings-write-guard.ts`) and again on read, where
 * anything invalid reads as disabled: the emails then fall back to `siteUrl`,
 * exactly as before this setting existed.
 */
import { and, eq } from 'drizzle-orm';
import { scopeSite, settings, type Database } from '@lumibase/database';

export const HOSTED_PAGES_SETTING_KEY = 'auth.hostedPages';

export interface HostedPagesPolicy {
  enabled: boolean;
  /** Normalized return URL, or null for no "Open the app" button. */
  returnUrl: string | null;
  /** Display name on the pages; null = the site's display title. */
  appName: string | null;
}

export const HOSTED_PAGES_OFF: HostedPagesPolicy = Object.freeze({
  enabled: false,
  returnUrl: null,
  appName: null,
}) as HostedPagesPolicy;

const KNOWN_KEYS = new Set(['enabled', 'returnUrl', 'appName']);
const MAX_RETURN_URL = 512;
const MAX_APP_NAME = 60;
/**
 * An app scheme is a custom scheme used in authority form (`name://…`) or a
 * reverse-DNS private-use scheme (`com.example.app:/…`), the shapes desktop
 * and mobile apps register. These names fit that shape but
 * belong to browsers or operating systems, so they never qualify.
 */
const SYSTEM_SCHEMES = new Set([
  'javascript', 'data', 'vbscript', 'file', 'blob', 'about', 'filesystem', 'chrome',
  'chrome-extension', 'moz-extension', 'edge', 'opera', 'view-source', 'ftp', 'ws', 'wss',
  'mailto', 'tel', 'sms', 'intent', 'android-app', 'search', 'search-ms', 'shell', 'res',
  'jar', 'smb', 'nfs', 'afp', 'telnet', 'ssh', 'ldap', 'ldaps', 'gopher', 'resource',
]);
/** OS protocol-handler families (`ms-msdt:`, `ms-settings:`, `x-apple-…:`). */
const SYSTEM_SCHEME_PREFIXES = ['ms-', 'microsoft-', 'windows-', 'x-apple', 'x-help', 'itms', 'apple-'];
/** Custom scheme name: letters first, 2–40 characters. */
const APP_SCHEME = /^[a-z][a-z0-9+.-]{1,39}$/;

function isAppScheme(scheme: string, raw: string): boolean {
  if (!APP_SCHEME.test(scheme)) return false;
  if (SYSTEM_SCHEMES.has(scheme)) return false;
  if (SYSTEM_SCHEME_PREFIXES.some((p) => scheme.startsWith(p))) return false;
  const rest = raw.slice(scheme.length + 1);
  // `name://…`, or a reverse-DNS private-use scheme (`com.example.app:/cb`, RFC 8252 §7.1).
  return rest.startsWith('//') || (scheme.includes('.') && rest.startsWith('/'));
}
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

export type HostedPagesValidation =
  | { ok: true; policy: HostedPagesPolicy }
  | { ok: false; problem: string };

/** Normalize a return URL, or null when it is not allowed. */
export function normalizeReturnUrl(raw: string): string | null {
  const value = raw.trim();
  if (!value || value.length > MAX_RETURN_URL || !SCHEME.test(value)) return null;
  // Control characters and whitespace have no place in a link we render.
  if (/[\x00-\x20\x7f]/.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const scheme = url.protocol.toLowerCase().replace(/:$/, '');
  if (scheme === 'https' || scheme === 'http') {
    if (scheme === 'http' && !LOOPBACK.has(url.hostname)) return null;
    if (url.username || url.password) return null;
  } else if (!isAppScheme(scheme, value.toLowerCase())) {
    return null;
  }
  url.hash = '';
  return url.toString();
}

/** Strict validation, used on write. */
export function validateHostedPagesSetting(value: unknown): HostedPagesValidation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, problem: 'auth.hostedPages must be an object.' };
  }
  const v = value as Record<string, unknown>;
  for (const key of Object.keys(v)) {
    if (!KNOWN_KEYS.has(key)) return { ok: false, problem: `auth.hostedPages: unknown field "${key}".` };
  }
  if (typeof v.enabled !== 'boolean') {
    return { ok: false, problem: 'auth.hostedPages.enabled must be a boolean.' };
  }
  let returnUrl: string | null = null;
  if (v.returnUrl !== undefined && v.returnUrl !== null) {
    returnUrl = typeof v.returnUrl === 'string' ? normalizeReturnUrl(v.returnUrl) : null;
    if (!returnUrl) {
      return {
        ok: false,
        problem: 'auth.hostedPages.returnUrl must be an https URL (http on loopback only) or an app URL scheme such as "myapp://callback".',
      };
    }
  }
  let appName: string | null = null;
  if (v.appName !== undefined && v.appName !== null) {
    const cleaned = typeof v.appName === 'string' ? v.appName.replace(/[\x00-\x1f\x7f]/g, '').trim() : '';
    if (!cleaned || cleaned.length > MAX_APP_NAME) {
      return { ok: false, problem: `auth.hostedPages.appName must be 1–${MAX_APP_NAME} characters.` };
    }
    appName = cleaned;
  }
  return { ok: true, policy: { enabled: v.enabled, returnUrl, appName } };
}

/** Lenient read: absent or invalid reads as disabled. */
export function parseHostedPagesSetting(value: unknown): HostedPagesPolicy {
  if (value === undefined || value === null) return HOSTED_PAGES_OFF;
  const result = validateHostedPagesSetting(value);
  return result.ok ? result.policy : HOSTED_PAGES_OFF;
}

/**
 * Read the policy. A read failure reads as disabled: the email then carries
 * the `siteUrl` link (or the bare token), which is what the site had before.
 */
export async function loadHostedPagesPolicy(db: Database, siteId: string | undefined): Promise<HostedPagesPolicy> {
  if (!siteId) return HOSTED_PAGES_OFF;
  try {
    const [row] = await db
      .select({ value: settings.value })
      .from(settings)
      .where(and(scopeSite(settings.siteId, siteId), eq(settings.key, HOSTED_PAGES_SETTING_KEY)))
      .limit(1);
    return parseHostedPagesSetting(row?.value);
  } catch {
    return HOSTED_PAGES_OFF;
  }
}

/**
 * Server selection for the desktop/mobile shell's onboarding.
 *
 * The bundled Studio in the shell has no co-located backend, so the user has
 * to point it at a LumiBase CMS before anything else works. This module owns
 * the three pieces the onboarding needs:
 *
 * - `normalizeServerUrl` turns what the user typed into an origin (plus an
 *   optional path prefix) or rejects it.
 * - `probeLumiBaseServer` checks that the address is actually a LumiBase CMS,
 *   not merely "something answered". A login wall in front of the server (an
 *   access gateway, SSO proxy, basic auth) or an unrelated site used to pass
 *   the old `status < 500` probe and leave the user on a broken Studio.
 * - A short list of recently used servers, so switching back is one click.
 *
 * Contract C7 (`apps/shell/README.md`): the probe hits `GET {origin}/health`,
 * which is public and unauthenticated on every LumiBase CMS.
 */

export const RECENT_SERVERS_KEY = 'lumibase.shell.recentServers';
const MAX_RECENT_SERVERS = 5;
export const PROBE_TIMEOUT_MS = 6000;

export type NormalizeResult =
  | { ok: true; url: string }
  | { ok: false; reason: 'empty' | 'invalid' | 'unsupported-scheme' };

/**
 * `cms.example.com` → `https://cms.example.com`. Keeps a path prefix (a CMS
 * mounted under `/lumibase`), drops a trailing slash, and refuses anything
 * that is not plain http(s) or carries a query/fragment.
 */
export function normalizeServerUrl(input: string): NormalizeResult {
  const trimmed = input.trim();
  if (!trimmed) return { ok: false, reason: 'empty' };

  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);
  if (hasScheme && !/^https?:\/\//i.test(trimmed)) {
    return { ok: false, reason: 'unsupported-scheme' };
  }

  let parsed: URL;
  try {
    parsed = new URL(hasScheme ? trimmed : `https://${trimmed}`);
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  if (!parsed.hostname || parsed.search || parsed.hash || parsed.username || parsed.password) {
    return { ok: false, reason: 'invalid' };
  }

  const path = parsed.pathname.replace(/\/+$/, '');
  return { ok: true, url: `${parsed.protocol}//${parsed.host}${path}` };
}

export type ProbeResult =
  | { ok: true; status: 'healthy' | 'degraded' }
  | {
      ok: false;
      /**
       * - `unreachable`: network error. Offline, wrong host, TLS failure, or the
       *   server does not allow the shell origin via CORS — the webview cannot
       *   tell these apart.
       * - `timeout`: no answer within `PROBE_TIMEOUT_MS`.
       * - `protected`: 401/403 on a public endpoint — a gateway or proxy is
       *   asking for credentials before the CMS is reached.
       * - `not-lumibase`: something answered, but not with a LumiBase health
       *   document (an HTML page, a redirect to a login form, 404…).
       * - `server-error`: the CMS answered 5xx.
       */
      reason: 'unreachable' | 'timeout' | 'protected' | 'not-lumibase' | 'server-error';
      httpStatus?: number;
    };

const HEALTH_STATUSES = new Set(['healthy', 'degraded', 'ok']);

export async function probeLumiBaseServer(
  url: string,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<ProbeResult> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, options.timeoutMs ?? PROBE_TIMEOUT_MS);

  try {
    const res = await fetchImpl(`${url}/health`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      credentials: 'omit',
      // A gateway answering with a redirect to its login page is a "protected"
      // server, not a healthy one; do not follow it to a 200 HTML page.
      redirect: 'manual',
      signal: controller.signal,
    });

    if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
      return { ok: false, reason: 'protected', httpStatus: res.status || undefined };
    }
    if (res.status === 401 || res.status === 403) {
      return { ok: false, reason: 'protected', httpStatus: res.status };
    }
    if (res.status >= 500) {
      return { ok: false, reason: 'server-error', httpStatus: res.status };
    }
    if (!res.ok) {
      return { ok: false, reason: 'not-lumibase', httpStatus: res.status };
    }

    let body: unknown;
    try {
      body = await res.json();
    } catch {
      return { ok: false, reason: 'not-lumibase', httpStatus: res.status };
    }
    const status = (body as { status?: unknown } | null)?.status;
    if (typeof status !== 'string' || !HEALTH_STATUSES.has(status)) {
      return { ok: false, reason: 'not-lumibase', httpStatus: res.status };
    }
    return { ok: true, status: status === 'degraded' ? 'degraded' : 'healthy' };
  } catch {
    return { ok: false, reason: timedOut ? 'timeout' : 'unreachable' };
  } finally {
    clearTimeout(timer);
  }
}

/** Most-recent-first list of servers the user connected to successfully. */
export function getRecentServers(): string[] {
  try {
    const raw = globalThis.localStorage?.getItem(RECENT_SERVERS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === 'string' && v.length > 0).slice(0, MAX_RECENT_SERVERS);
  } catch {
    return [];
  }
}

export function rememberServer(url: string): void {
  try {
    const next = [url, ...getRecentServers().filter((s) => s !== url)].slice(0, MAX_RECENT_SERVERS);
    globalThis.localStorage?.setItem(RECENT_SERVERS_KEY, JSON.stringify(next));
  } catch {
    // No persistent storage — the list is a convenience only.
  }
}

export function forgetServer(url: string): void {
  try {
    const next = getRecentServers().filter((s) => s !== url);
    globalThis.localStorage?.setItem(RECENT_SERVERS_KEY, JSON.stringify(next));
  } catch {
    // ignore
  }
}

/**
 * The origin the shell webview serves the SPA from (`tauri://localhost` on
 * macOS/Linux/iOS, `https://tauri.localhost` / `http://tauri.localhost` on
 * Windows/Android). A self-hosted CMS has to list it in
 * `CORS_ALLOWED_ORIGINS`, so the onboarding shows the exact value.
 */
export function shellOrigin(): string {
  try {
    const origin = globalThis.location?.origin;
    // Non-special schemes can report an opaque origin ("null").
    if (origin && origin !== 'null') return origin;
    const protocol = globalThis.location?.protocol;
    const host = globalThis.location?.host;
    return protocol && host ? `${protocol}//${host}` : 'tauri://localhost';
  } catch {
    return 'tauri://localhost';
  }
}

/**
 * Whether the CMS still runs the first-run wizard. `null` when the answer is
 * unavailable (older server, transient error): the router's own setup gate
 * then decides, so onboarding never blocks on it.
 */
export async function fetchServerSetupState(
  url: string,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<'initialized' | 'uninitialized' | null> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? PROBE_TIMEOUT_MS);
  try {
    const res = await fetchImpl(`${url}/api/v1/setup/state`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      credentials: 'omit',
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { state?: unknown } | null;
    return body?.state === 'initialized' || body?.state === 'uninitialized' ? body.state : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ── Admin path per server ──────────────────────────────────────────────────
//
// Once a CMS is initialized its Studio answers only under the private admin
// path chosen in setup; `/` is a deliberate "Not found" so a probing bot
// learns nothing. A browser user bookmarks the admin URL; the shell always
// opens at `/`, so it has to remember the path itself — per server, because
// two servers have two different paths. It is the user's own secret, kept on
// their device, never sent anywhere but to the server it belongs to.

export const SHELL_ADMIN_PATHS_KEY = 'lumibase.shell.adminPaths';

/** Same shape the CMS enforces (`apps/cms/src/modules/setup/path-validator.ts`). */
const ADMIN_PATH_SHAPE = /^\/[a-z0-9][a-z0-9-]{2,62}[a-z0-9]$/;

/**
 * Accept what a user is likely to paste: `/lumi-7f3a`, `lumi-7f3a`, or the
 * whole admin URL saved at the end of setup (`https://cms.example.com/lumi-7f3a/login`).
 * Returns the `/slug` form or `null`.
 */
export function normalizeAdminPath(input: string): string | null {
  let raw = input.trim();
  if (!raw) return null;
  if (/^https?:\/\//i.test(raw)) {
    try {
      raw = new URL(raw).pathname;
    } catch {
      return null;
    }
  }
  const first = raw.replace(/^\/+/, '').split(/[/?#]/)[0]?.toLowerCase() ?? '';
  const candidate = `/${first}`;
  return ADMIN_PATH_SHAPE.test(candidate) ? candidate : null;
}

function readAdminPaths(): Record<string, string> {
  try {
    const raw = globalThis.localStorage?.getItem(SHELL_ADMIN_PATHS_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [server, path] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof path === 'string' && ADMIN_PATH_SHAPE.test(path)) out[server] = path;
    }
    return out;
  } catch {
    return {};
  }
}

export function getShellAdminPath(server: string): string | null {
  if (!server) return null;
  return readAdminPaths()[server] ?? null;
}

export function setShellAdminPath(server: string, adminPath: string | null): void {
  if (!server) return;
  try {
    const all = readAdminPaths();
    if (adminPath && ADMIN_PATH_SHAPE.test(adminPath)) all[server] = adminPath;
    else delete all[server];
    globalThis.localStorage?.setItem(SHELL_ADMIN_PATHS_KEY, JSON.stringify(all));
  } catch {
    // ignore
  }
}

/**
 * The server's real admin path, readable only with a session
 * (`GET /api/v1/me/admin-path`). Used right after sign-in in the shell to
 * correct a mistyped path from onboarding. `null` on any failure.
 */
export async function fetchSignedInAdminPath(
  base: string,
  token: string,
  site: string,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<string | null> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? PROBE_TIMEOUT_MS);
  try {
    const res = await fetchImpl(`${base}/api/v1/me/admin-path`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
        ...(site ? { 'X-Lumi-Site': site } : {}),
      },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { data?: { adminPath?: unknown } } | null;
    const path = body?.data?.adminPath;
    return typeof path === 'string' && ADMIN_PATH_SHAPE.test(path) ? path : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

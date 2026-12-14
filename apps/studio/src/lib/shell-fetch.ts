import { getApiBaseUrl } from './api-base';
import { isDesktopShell } from './shell';

/**
 * Routes root-relative `/api/…` and `/health` requests to the CMS origin.
 *
 * Studio code should build CMS URLs with `getApiBaseUrl()`, but a number of
 * call sites (the login and MFA forms, recovery, Mission Control, several
 * settings pages) still call `fetch('/api/v1/…')` root-relative. That only
 * reaches the CMS when the page and the CMS share an origin (Docker, the dev
 * proxy). Two deployments do not:
 *
 * - the desktop/mobile shell (contract C2, `apps/studio/NATIVE_HOST_CONTRACT.md`),
 *   served from `tauri://localhost`, where those requests never leave the
 *   webview and sign-in fails;
 * - the standalone Studio on Cloudflare Pages, built with `VITE_API_URL`,
 *   where they land on the Studio's own domain and fail authentication.
 *
 * In either case this rewrites them (string, `URL` or `Request`) to
 * `getApiBaseUrl()`. Absolute URLs to other hosts are untouched. Same-origin
 * deployments install nothing.
 */

export function rewriteShellApiUrl(url: string, base: string, pageOrigin: string): string | null {
  if (!base) return null;
  let path: string;
  if (url.startsWith('/') && !url.startsWith('//')) {
    path = url;
  } else if (pageOrigin && pageOrigin !== 'null' && url.startsWith(`${pageOrigin}/`)) {
    path = url.slice(pageOrigin.length);
  } else {
    return null;
  }
  if (path === '/health' || path.startsWith('/health/') || path.startsWith('/health?') || path.startsWith('/api/')) {
    return `${base}${path}`;
  }
  return null;
}

/**
 * Whether root-relative API calls need rewriting: always in the shell (its
 * server can change at runtime), otherwise only when the CMS is on another
 * origin than the page.
 */
export function apiRewriteNeeded(base: string, pageOrigin: string, shell: boolean): boolean {
  if (shell) return true;
  if (!base) return false;
  try {
    return new URL(base).origin !== pageOrigin;
  } catch {
    return false;
  }
}

let installed = false;

export function installShellApiFetch(): void {
  if (installed || typeof globalThis.fetch !== 'function') return;
  if (!apiRewriteNeeded(getApiBaseUrl(), globalThis.location?.origin ?? '', isDesktopShell())) return;
  installed = true;
  const original = globalThis.fetch.bind(globalThis);
  const pageOrigin = globalThis.location?.origin ?? '';

  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const base = getApiBaseUrl();
    if (typeof input === 'string' || input instanceof URL) {
      const target = rewriteShellApiUrl(String(input), base, pageOrigin);
      return original(target ?? input, init);
    }
    const target = rewriteShellApiUrl(input.url, base, pageOrigin);
    return original(target ? new Request(target, input) : input, init);
  }) as typeof fetch;
}

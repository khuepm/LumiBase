import { getApiBaseUrl } from './api-base';
import { isDesktopShell } from './shell';

/**
 * Safety net for contract C2 (`apps/studio/NATIVE_HOST_CONTRACT.md`) inside the shell.
 *
 * Studio code should build CMS URLs with `getApiBaseUrl()`, but a number of
 * call sites (the login and MFA forms, recovery, several settings pages)
 * still call `fetch('/api/v1/…')` root-relative. In a browser that is the
 * same origin as the CMS, or the dev proxy. In the shell the page origin is
 * `tauri://localhost`, so those requests never leave the webview: sign-in
 * fails even though the server was picked correctly.
 *
 * Inside the shell only, this rewrites root-relative `/api/…` and `/health`
 * requests (string, `URL` or `Request`) to the server chosen in onboarding.
 * Absolute URLs to other hosts are untouched. In a browser nothing is
 * installed.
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

let installed = false;

export function installShellApiFetch(): void {
  if (installed || !isDesktopShell() || typeof globalThis.fetch !== 'function') return;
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

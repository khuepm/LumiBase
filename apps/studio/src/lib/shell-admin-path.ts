/**
 * Admin path remembered per server by the desktop/mobile shell. Split from
 * `shell-server.ts` because the router reads it on every boot, so it ships in
 * the initial bundle; the onboarding code stays lazy.
 */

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
export const ADMIN_PATH_SHAPE = /^\/[a-z0-9][a-z0-9-]{2,62}[a-z0-9]$/;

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

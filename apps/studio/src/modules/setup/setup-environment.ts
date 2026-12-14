import { getApiBaseUrl } from '@/lib/api-base';
import { isDesktopShell } from '@/lib/shell';
import { getShellAdminPath } from '@/lib/shell-admin-path';

type SetupRuntimeEnv = Pick<
  ImportMetaEnv,
  'PROD' | 'VITE_LUMIBASE_ALLOW_ADMIN_PATH_REDIRECT' | 'VITE_LUMIBASE_RELEASE_CHANNEL'
>;

export function shouldAutoRedirectToAdmin(env: SetupRuntimeEnv = import.meta.env): boolean {
  const releaseChannel = env.VITE_LUMIBASE_RELEASE_CHANNEL?.trim().toLowerCase();
  const allowRedirectOverride =
    env.VITE_LUMIBASE_ALLOW_ADMIN_PATH_REDIRECT?.trim().toLowerCase() === 'true';

  return allowRedirectOverride || (env.PROD !== true && releaseChannel !== 'production');
}

/**
 * The admin path the router may send the user to on its own, or `null`.
 *
 * In a browser this is the path from the setup wizard's session, and only
 * where auto-redirect is allowed (dev, or an explicit opt-in): a production
 * host keeps `/` a blank "Not found" so the private path is never revealed.
 *
 * In the desktop/mobile shell the SPA is local — nothing is served to a
 * probing bot — and the app always opens at `/`, so it uses the path the user
 * entered during onboarding (or chose in setup on this device) for the server
 * it is connected to.
 */
export function resolveAutoAdminPath(
  storeAdminPath: string | null,
  env: SetupRuntimeEnv = import.meta.env,
): string | null {
  if (isDesktopShell()) {
    return getShellAdminPath(getApiBaseUrl()) ?? storeAdminPath ?? null;
  }
  return storeAdminPath && shouldAutoRedirectToAdmin(env) ? storeAdminPath : null;
}

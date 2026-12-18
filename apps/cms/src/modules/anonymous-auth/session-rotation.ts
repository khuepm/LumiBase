/**
 * Session rotation when a guest (anonymous) account is upgraded in place.
 *
 * The upgrade bumps `users.token_version`, which kills the guest's access
 * JWTs — but `/auth/refresh` signs a new one with the CURRENT version, so a
 * refresh token left alive would carry the guest session (the token a shared
 * device, a kiosk or a leaked guest link may hold) into the now-full account.
 * Every refresh token of the account is therefore revoked, on every site and
 * database, before the upgrade hands back a fresh session for the same id.
 */
import type { Context } from 'hono';
import type { AppEnv } from '../../env';
import { revokeAllRefreshTokensEverywhere } from '../../services/auth/refresh-token';
import { sessionDatabases } from '../../services/auth/session-databases';
import { emitAuthEvent } from '../../services/auth/auth-events';

export async function endGuestSessions(c: Context<AppEnv>, userId: string): Promise<void> {
  for (const db of await sessionDatabases(c, userId, c.get('siteId'))) {
    await revokeAllRefreshTokensEverywhere(db, userId);
  }
  // The account's credentials changed (it gained an address / a sign-in method).
  emitAuthEvent(c, { type: 'session.revoked', userId, scope: 'all', reason: 'factor_changed' });
}

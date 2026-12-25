/**
 * Sensitive actions a guest (anonymous) account may not use.
 *
 * `withAuth` marks the principal `isAnonymousAccount` from the `users` row on
 * every request (not from a token claim), so the restriction lifts the moment
 * the account is upgraded and cannot be dropped by replaying an older token.
 *
 * Refused with `403 ANONYMOUS_ACCOUNT_RESTRICTED`:
 *   - credentials and second factors: change password, TOTP, recovery codes,
 *     passkeys;
 *   - API keys and organizations (both can outlive the guest and act for it);
 *   - the personal-data export (a guest has no verified address to bind it to).
 *
 * What a guest MAY do: everything its frontend role allows on content, read
 * its own profile / sessions / consents, delete itself, and upgrade
 * (`/me/anonymous/upgrade/*`, `/me/identities/:provider/link` + `/complete`).
 */
import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from '../../env';

/** Path prefixes (exact segment boundary) refused to a guest account. */
export const ANONYMOUS_RESTRICTED_PREFIXES: readonly string[] = [
  '/api/v1/me/change-password',
  '/api/v1/me/tfa',
  '/api/v1/me/passkeys',
  '/api/v1/me/passkey-options',
  '/api/v1/me/data-export',
  '/api/v1/api-keys',
  '/api/v1/orgs',
];

export function isAnonymousRestrictedPath(path: string): boolean {
  return ANONYMOUS_RESTRICTED_PREFIXES.some((p) => path === p || path.startsWith(`${p}/`));
}

export const withAnonymousAccountGuard = (): MiddlewareHandler<AppEnv> => async (c, next) => {
  if (c.get('auth')?.isAnonymousAccount && isAnonymousRestrictedPath(c.req.path)) {
    return c.json(
      {
        errors: [
          {
            code: 'ANONYMOUS_ACCOUNT_RESTRICTED',
            message: 'Guest accounts cannot do this. Upgrade the account (add an email, a password or a sign-in provider) first.',
          },
        ],
      },
      403,
    );
  }
  return next();
};

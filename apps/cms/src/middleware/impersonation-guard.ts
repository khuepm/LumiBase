/**
 * Impersonation guard (#1250, item 24).
 *
 * A host that wraps the CMS can let support staff act AS an end user: it mints
 * (through a trusted external issuer) an access token for the
 * account that carries an RFC 8693 `act` claim naming the real actor. Such a
 * token may read and use the account, but never change what only its owner may
 * change: the password, second factors, linked identities, sessions, consents,
 * the account's existence, a copy of its data and new API key secrets. Those routes answer
 * `403 IMPERSONATION_FORBIDDEN` (with the `action` refused) before their
 * handler runs.
 *
 * Any `act` claim that is not `null` counts, whatever its shape: an odd value
 * fails closed. Core itself never mints `act`, and an auth hook cannot add it
 * (`RESERVED_TOKEN_CLAIMS`): the hook is not told which session it renews, so
 * a refreshed token would lose it.
 *
 * Email change is on the issue's list too; core has no self-service route for
 * it today. A route added for it belongs in {@link IMPERSONATION_REFUSED_ROUTES}.
 */

import type { Context, Hono, MiddlewareHandler } from 'hono';
import type { AppEnv, AuthPrincipal } from '../env';

export const IMPERSONATION_FORBIDDEN = 'IMPERSONATION_FORBIDDEN';

export type ImpersonationRefusedAction =
  | 'password'
  | 'mfa'
  | 'linked_identities'
  | 'sessions'
  | 'consents'
  | 'account_deletion'
  | 'data_export'
  | 'api_keys';

export interface ImpersonationRefusedRoute {
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** Path under `/api/v1`, in Hono syntax. */
  readonly path: string;
  readonly action: ImpersonationRefusedAction;
}

/** The self-service routes an impersonation token never reaches. */
export const IMPERSONATION_REFUSED_ROUTES: readonly ImpersonationRefusedRoute[] = [
  { method: 'POST', path: '/me/change-password', action: 'password' },

  { method: 'POST', path: '/me/tfa/setup', action: 'mfa' },
  { method: 'POST', path: '/me/tfa/confirm', action: 'mfa' },
  { method: 'POST', path: '/me/tfa/recovery-codes', action: 'mfa' },
  { method: 'DELETE', path: '/me/tfa', action: 'mfa' },
  { method: 'POST', path: '/me/passkeys/registration-options', action: 'mfa' },
  { method: 'POST', path: '/me/passkeys', action: 'mfa' },
  { method: 'PATCH', path: '/me/passkeys/:id', action: 'mfa' },
  { method: 'DELETE', path: '/me/passkeys/:id', action: 'mfa' },
  { method: 'POST', path: '/me/passkeys/recovery-codes', action: 'mfa' },

  { method: 'POST', path: '/me/identities/complete', action: 'linked_identities' },
  { method: 'POST', path: '/me/identities/passkey-options', action: 'linked_identities' },
  { method: 'POST', path: '/me/identities/:provider/link', action: 'linked_identities' },
  { method: 'DELETE', path: '/me/identities/:id', action: 'linked_identities' },

  { method: 'DELETE', path: '/me/sessions/:id', action: 'sessions' },
  { method: 'DELETE', path: '/me/sessions', action: 'sessions' },

  { method: 'PUT', path: '/me/consents/:type', action: 'consents' },
  { method: 'PUT', path: '/me/restriction', action: 'consents' },

  { method: 'POST', path: '/me/delete/passkey-options', action: 'account_deletion' },
  { method: 'POST', path: '/me/delete', action: 'account_deletion' },
  // Member Portal: leaving the site removes the member record and its access.
  { method: 'DELETE', path: '/portal/me', action: 'account_deletion' },

  { method: 'GET', path: '/me/data-export', action: 'data_export' },
  { method: 'GET', path: '/me/security-history/export', action: 'data_export' },

  // A new or rotated API key is a credential without `act` that outlives the
  // impersonation (relevant when the account is a site administrator).
  { method: 'POST', path: '/api-keys', action: 'api_keys' },
  { method: 'POST', path: '/api-keys/:id/rotate', action: 'api_keys' },
];

/** True when the principal's token carries an `act` claim (RFC 8693 §4.1). */
export function isImpersonated(principal: AuthPrincipal | undefined): boolean {
  const act = principal?.raw?.act;
  return act !== undefined && act !== null;
}

/** The `403` body of a refusal. */
export function impersonationForbiddenBody(action: ImpersonationRefusedAction) {
  return {
    errors: [
      {
        code: IMPERSONATION_FORBIDDEN,
        message: 'This action is not available while acting as another user.',
        action,
      },
    ],
  };
}

/** Middleware refusing `action` to an impersonation token. */
export function refuseImpersonation(action: ImpersonationRefusedAction): MiddlewareHandler<AppEnv> {
  return async (c: Context<AppEnv>, next) => {
    if (isImpersonated(c.get('auth'))) return c.json(impersonationForbiddenBody(action), 403);
    await next();
  };
}

/**
 * Put the guard in front of every route of {@link IMPERSONATION_REFUSED_ROUTES}
 * on the authenticated `api` app. Call it after the auth chain and before the
 * routers are mounted: Hono runs handlers in registration order.
 */
export function mountImpersonationGuard(api: Hono<AppEnv>): void {
  for (const route of IMPERSONATION_REFUSED_ROUTES) {
    api.on(route.method, route.path, refuseImpersonation(route.action));
  }
}

/**
 * Self-service account deletion (#1049). Mounted at `/api/v1/me/delete`.
 *
 *   GET  /api/v1/me/delete                  preflight: what re-auth is needed, what blocks it
 *   POST /api/v1/me/delete/passkey-options  start a passkey step-up ceremony bound to the caller
 *   POST /api/v1/me/delete                  delete the account (body: AccountDeletionRequestSchema)
 *
 * POST, not `DELETE /me`: the request carries secrets, and a body on DELETE is
 * dropped by some proxies and clients.
 *
 * Re-authentication, decided by the account (never by what the body offers):
 *
 *   - password account        → current password, plus one enrolled second
 *                               factor (TOTP code, recovery code or passkey);
 *   - no password, passkey(s) → a passkey assertion with user verification
 *                               (PIN / biometric) — the account's only first
 *                               factor; a recovery code alone is not enough;
 *   - no password, no passkey → refused, `409 REAUTH_UNAVAILABLE`. An SSO /
 *                               Cloudflare Access account has nothing it can
 *                               re-prove here, and a live session alone is not
 *                               re-authentication. Its owner asks an admin
 *                               (or the IdP de-provisions it via SCIM).
 *
 * Checks run cheapest-and-least-destructive first: email confirmation, then
 * the last-owner / last-admin guards (409), then the password, then the
 * second factor — so a recovery code is only spent when deletion can proceed.
 * Every attempt draws from the caller's TOTP verify budget, so a stolen access
 * token cannot be used to brute-force the password through this endpoint.
 */

import { Hono, type Context } from 'hono';
import type { z } from 'zod';
import type { AuthenticationResponseJSON } from '@simplewebauthn/server';
import { AccountDeletionRequestSchema, type AccountDeletionPreflight } from '@lumibase/contracts/schemas';
import type { AppEnv } from '../env';
import { systemDbFor } from '../middleware/db';
import { AuditLogger } from '../modules/audit/logger';
import { extractClientIp } from '../modules/login-guard/ip-extract';
import { checkTotpVerifyRateLimit } from '../modules/mfa/rate-limit';
import { countUnusedRecoveryCodes, loadStaffSecondFactors, methodsOf, type UserSecondFactors } from '../modules/mfa/tfa-state';
import { TotpError, verifyUserRecoveryCode, verifyUserTotpCode } from '../modules/mfa/totp-service';
import {
  beginPasskeyAuthentication,
  consumeCeremony,
  countSitePasskeys,
  PasskeyError,
  verifyPasskeyAssertion,
} from '../modules/mfa/passkey-service';
import { resolveWebAuthnRp, webAuthnEnvFrom, type WebAuthnEnv } from '../modules/mfa/webauthn-config';
import { verifyPassword } from '../services/auth/password';
import { frontendPasskeysEnabled, frontendPolicyFor, resolveFrontendRp } from '../services/auth/frontend-mfa-settings';
import { isFrontendAudience } from '../services/auth/token-audience';
import { clearRefreshCookie } from './auth';
import {
  AccountNoLongerActiveError,
  emailConfirmationMatches,
  executeAccountDeletion,
  findDeletionBlockers,
  loadDeletionAccount,
} from '../services/account-deletion';

export const accountDeletionRouter = new Hono<AppEnv>();

type Ctx = Context<AppEnv>;

const BLOCKER_MESSAGES: Record<string, string> = {
  LAST_ORGANIZATION_OWNER:
    'You are the last owner of an organization. Make another member an owner, then try again.',
  LAST_SITE_ADMIN:
    'You are the last administrator of a site. Give another member the administrator role, then try again.',
  LAST_INSTANCE_ADMIN:
    'You are the instance bootstrap admin and no other active administrator exists. Add one, then try again.',
};

const err = (code: string, message: string, extra: Record<string, unknown> = {}) => ({
  errors: [{ code, message, ...extra }],
});

async function readJsonBody<S extends z.ZodType>(
  c: Ctx,
  schema: S,
): Promise<{ ok: true; data: z.infer<S> } | { ok: false; res: Response }> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return { ok: false, res: c.json(err('VALIDATION', 'Body must be valid JSON.'), 400) };
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return {
      ok: false,
      res: c.json({ errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message })) }, 400),
    };
  }
  return { ok: true, data: parsed.data };
}

/** The caller's user id, or null for API keys and principals with no user row. */
function selfUserId(c: Ctx): string | null {
  const auth = c.get('auth');
  if (!auth?.userId || auth.apiKeyId) return null;
  return auth.userId;
}

/**
 * The factors the caller can present here: TOTP plus the passkeys the step-up
 * ceremony offers in this realm (this site's frontend passkeys for a frontend
 * session on a site with them, staff passkeys otherwise). Counting passkeys the
 * ceremony cannot offer would leave the account unable to confirm (#145).
 */
async function deletionFactors(c: Ctx, userId: string): Promise<UserSecondFactors> {
  const db = systemDbFor(c);
  const staff = await loadStaffSecondFactors(db, userId);
  if (!isFrontendAudience(c.get('auth')?.raw?.aud)) return staff;
  const loaded = await frontendPolicyFor(c);
  if (!loaded.ok || !frontendPasskeysEnabled(loaded.policy)) return staff;
  // Site-bound passkeys are the site's data: read them where the passkey
  // routes write them, on the request db the resolver chose (#1110).
  return { totp: staff.totp, passkeys: await countSitePasskeys(c.get('db'), userId, c.get('siteId')) };
}

const NO_USER = err('UNAUTHENTICATED', 'Account deletion is only available to a signed-in user.');

accountDeletionRouter.get('/', async (c) => {
  const userId = selfUserId(c);
  if (!userId) return c.json(NO_USER, 401);
  const db = systemDbFor(c);
  const account = await loadDeletionAccount(db, userId);
  if (!account) return c.json(NO_USER, 401);

  const factors = await deletionFactors(c, userId);
  const data: AccountDeletionPreflight = {
    email: account.email,
    password: account.passwordHash !== null,
    secondFactors: methodsOf(factors),
    recoveryCodes: (await countUnusedRecoveryCodes(db, userId)) > 0,
    blockers: await findDeletionBlockers(db, account),
    reauthAvailable: account.passwordHash !== null || factors.passkeys > 0,
  };
  return c.json({ data });
});

accountDeletionRouter.post('/passkey-options', async (c) => {
  const userId = selfUserId(c);
  if (!userId) return c.json(NO_USER, 401);
  // A frontend session on a site with frontend passkeys (#145) confirms with a
  // passkey bound to this site, on the site's own relying party.
  if (isFrontendAudience(c.get('auth')?.raw?.aud)) {
    const loaded = await frontendPolicyFor(c);
    if (!loaded.ok) return loaded.res;
    if (frontendPasskeysEnabled(loaded.policy)) {
      const siteRp = resolveFrontendRp(loaded.policy);
      if (!siteRp) {
        return c.json(err('WEBAUTHN_NOT_CONFIGURED', 'Passkeys are not configured for this site.'), 503);
      }
      try {
        const result = await beginPasskeyAuthentication(c.get('db'), c.get('runtime').cache, {
          kind: 'stepup',
          rp: siteRp,
          userId,
          siteId: c.get('siteId'),
          realm: 'frontend',
        });
        return c.json({ data: result });
      } catch (e) {
        if (e instanceof PasskeyError) return c.json(err(e.code, e.message), 409);
        throw e;
      }
    }
  }
  const rp = resolveWebAuthnRp(
    webAuthnEnvFrom(c.env as Partial<WebAuthnEnv> | undefined),
    c.req.url,
    c.req.header('origin'),
  );
  if (!rp) {
    return c.json(err('WEBAUTHN_NOT_CONFIGURED', 'Passkeys are not available from this origin.'), 503);
  }
  try {
    const result = await beginPasskeyAuthentication(systemDbFor(c), c.get('runtime').cache, {
      kind: 'stepup',
      rp,
      userId,
      siteId: c.get('siteId'),
    });
    return c.json({ data: result });
  } catch (e) {
    if (e instanceof PasskeyError) return c.json(err(e.code, e.message), 409);
    throw e;
  }
});

accountDeletionRouter.post('/', async (c) => {
  const userId = selfUserId(c);
  if (!userId) return c.json(NO_USER, 401);

  const read = await readJsonBody(c, AccountDeletionRequestSchema);
  if (!read.ok) return read.res;
  const input = read.data;

  const ip = extractClientIp(c);
  const rate = await checkTotpVerifyRateLimit(c.get('runtime')?.rateLimiter, userId, ip);
  if (!rate.allowed) {
    return c.json(
      err('RATE_LIMITED', 'Too many attempts. Try again later.', { retryAfterSeconds: rate.retryAfterSeconds }),
      429,
    );
  }

  const db = systemDbFor(c);
  const account = await loadDeletionAccount(db, userId);
  if (!account) return c.json(NO_USER, 401);
  if (account.status !== 'active') {
    return c.json(err('ACCOUNT_NOT_ACTIVE', 'This account is not active.'), 409);
  }

  if (!emailConfirmationMatches(account, input.confirmEmail)) {
    return c.json(
      err('EMAIL_CONFIRMATION_MISMATCH', 'Type the email address of this account to confirm.'),
      400,
    );
  }

  const factors = await deletionFactors(c, userId);
  const methods = methodsOf(factors);
  const hasPassword = account.passwordHash !== null;
  if (!hasPassword && factors.passkeys === 0) {
    return c.json(
      err(
        'REAUTH_UNAVAILABLE',
        'This account signs in through an external identity provider and cannot re-authenticate here. Ask an administrator to remove it.',
      ),
      409,
    );
  }

  const blockers = await findDeletionBlockers(db, account);
  if (blockers.length > 0) {
    return c.json(
      {
        errors: blockers.map((b) => ({
          code: b.code,
          message: BLOCKER_MESSAGES[b.code] ?? 'This account cannot be deleted yet.',
          ids: b.ids,
        })),
      },
      409,
    );
  }

  // ── First factor ────────────────────────────────────────────────────────
  if (hasPassword) {
    if (!input.password) return c.json(err('PASSWORD_REQUIRED', 'Enter your current password.'), 400);
    if (!(await verifyPassword(input.password, account.passwordHash!))) {
      return c.json(err('INVALID_CREDENTIALS', 'Current password is incorrect.'), 401);
    }
  }

  // ── Second factor (or, without a password, the passkey as the only factor) ──
  let factorUsed: 'totp' | 'recovery_code' | 'webauthn' | null = null;
  if (!hasPassword || methods.length > 0) {
    const passkeyOnly = !hasPassword;
    if (input.passkey) {
      const ceremony = await consumeCeremony(c.get('runtime').cache, input.passkey.ceremonyId);
      if (!ceremony || ceremony.kind !== 'stepup' || ceremony.userId !== userId || ceremony.siteId !== c.get('siteId')) {
        return c.json(err('CEREMONY_EXPIRED', 'This passkey request expired. Start again.'), 401);
      }
      const result = await verifyPasskeyAssertion(
        // A frontend ceremony checks a site-bound passkey, on the site's db (#1110).
        ceremony.realm === 'frontend' ? c.get('db') : db,
        ceremony,
        input.passkey.response as unknown as AuthenticationResponseJSON,
      );
      if (!result.ok || result.userId !== userId) {
        return c.json(err('INVALID_PASSKEY', 'Passkey verification failed.'), 401);
      }
      factorUsed = 'webauthn';
    } else if (passkeyOnly) {
      return c.json(
        err('PASSKEY_REQUIRED', 'Confirm with one of your passkeys.', { methods: ['webauthn'] }),
        401,
      );
    } else if (input.code || input.recoveryCode) {
      let ok: boolean;
      try {
        ok = input.recoveryCode
          ? await verifyUserRecoveryCode(db, userId, input.recoveryCode, ip)
          : await verifyUserTotpCode(db, c.get('runtime').keys, userId, input.code!);
      } catch (e) {
        if (e instanceof TotpError) return c.json(err(e.code, e.message), 409);
        throw e;
      }
      if (!ok) return c.json(err('INVALID_CODE', 'Invalid verification code.'), 401);
      factorUsed = input.recoveryCode ? 'recovery_code' : 'totp';
    } else {
      return c.json(
        err('SECOND_FACTOR_REQUIRED', 'Confirm with your second factor.', { methods }),
        401,
      );
    }
  }

  let result: Awaited<ReturnType<typeof executeAccountDeletion>>;
  try {
    result = await executeAccountDeletion(db, userId);
  } catch (e) {
    if (e instanceof AccountNoLongerActiveError) {
      return c.json(err('ACCOUNT_NOT_ACTIVE', 'This account is not active.'), 409);
    }
    throw e;
  }
  clearRefreshCookie(c);

  await new AuditLogger({ db: c.get('db'), siteId: c.get('siteId') }).write({
    event: 'account_deleted',
    actorEmail: account.email,
    targetEmail: account.email,
    ip,
    userAgent: c.req.header('user-agent') ?? null,
    requestId: c.get('requestId') ?? null,
    metadata: {
      userId,
      siteId: c.get('siteId'),
      selfService: true,
      reauth: { password: hasPassword, factor: factorUsed },
      revokedRefreshTokens: result.revokedRefreshTokens,
      removedPasskeys: result.removedPasskeys,
      removedTotp: result.removedTotp,
      removedRecoveryCodes: result.removedRecoveryCodes,
      revokedApiKeys: result.revokedApiKeys,
    },
  });

  return c.json({ data: { status: 'deleted' } });
});

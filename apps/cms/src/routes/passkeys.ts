/**
 * Passkeys (WebAuthn) — #735.
 *
 * Public (no session yet, listed in the `withAuth` / `site-membership` /
 * `studio-access` public sets like `/auth/verify-totp`):
 *
 *   POST /auth/passkey/options  { challengeToken? }
 *   POST /auth/passkey/verify   { ceremonyId, response, challengeToken? }
 *
 * With `challengeToken` (from `POST /auth/login` → `mfa_required`) the passkey
 * is the **second factor** and the session carries `amr: ['pwd','webauthn']`.
 * Without it the ceremony is a **passwordless, usernameless** staff sign-in
 * with a discoverable credential, user verification required, and the session
 * carries `amr: ['webauthn']`. Both set `tfaVerified: true`, so an
 * `enforceTfa` policy is satisfied, and both mint the session through
 * `completePasswordLoginSession` (same `sid` / refresh family as #730).
 *
 * Authenticated (`/me/passkeys*`): list, register (password step-up, like TOTP
 * setup), rename, remove (password step-up), regenerate recovery codes.
 */

import { Hono, type Context } from 'hono';
import { and, eq } from 'drizzle-orm';
import type { z } from 'zod';
import { userSites, users } from '@lumibase/database';
import {
  PasskeyLoginOptionsSchema,
  PasskeyLoginVerifySchema,
  PasskeyRegisterSchema,
  PasskeyRegistrationOptionsSchema,
  PasskeyRenameSchema,
  PasskeyStepUpSchema,
} from '@lumibase/contracts/schemas';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import type { AppEnv } from '../env';
import { extractClientIp } from '../modules/login-guard/ip-extract';
import { recordLoginSuccess } from '../modules/login-guard/hooks';
import { AuditLogger } from '../modules/audit/logger';
import { completeMfaChallenge, takeMfaChallengeAttempt, verifyStepUpPassword, replaceRecoveryCodes } from '../modules/mfa/totp-service';
import {
  beginPasskeyAuthentication,
  beginPasskeyRegistration,
  consumeCeremony,
  deletePasskey,
  finishPasskeyRegistration,
  listPasskeys,
  PasskeyError,
  renamePasskey,
  verifyPasskeyAssertion,
  type CeremonyRecord,
  type PasskeyAuthResult,
} from '../modules/mfa/passkey-service';
import { countUnusedRecoveryCodes, loadSecondFactors, loadStaffSecondFactors } from '../modules/mfa/tfa-state';
import { checkPasskeyOptionsRateLimit, checkPasskeyVerifyRateLimit } from '../modules/mfa/rate-limit';
import { resolveWebAuthnRp, webAuthnEnvFrom, type WebAuthnEnv, type WebAuthnRp } from '../modules/mfa/webauthn-config';
import { challengeAmr, verifyMfaChallengeToken } from '../services/auth/mfa-challenge';
import { finishFederatedChallenge } from '../modules/social-auth/second-factor';
import {
  accountPoolId,
  isPooledAccount,
  poolClaim,
  resolveRealmPool,
  tokenPoolMatches,
} from '../services/auth/identity-pool';
import { completePasswordLoginSession, resolveLoginAudience, upgradeSessionAfterFirstFactor } from '../services/auth/login-session';
import { emitAuthEvent } from '../services/auth/auth-events';
import { revokeAllRefreshTokens, revokeOtherSessions } from '../services/auth/refresh-token';
import { TOKEN_AUDIENCE, isFrontendAudience } from '../services/auth/token-audience';
import { systemDbFor } from '../middleware/db';
import { organizationRoleExpression, organizationRoleForSite } from '../services/organization-access';
import { resolveTokenRealm } from '../services/auth/token-realm';
import {
  frontendPasskeysEnabled,
  frontendPolicyFor,
  resolveFrontendRp,
  type FrontendMfaPolicy,
} from '../services/auth/frontend-mfa-settings';

export const passkeyAuthRouter = new Hono<AppEnv>();
export const passkeyMeRouter = new Hono<AppEnv>();

type Ctx = Context<AppEnv>;

const INVALID_TOKEN = { errors: [{ code: 'INVALID_TOKEN', message: 'Invalid or expired challenge token.' }] };
const INVALID_PASSKEY = { errors: [{ code: 'INVALID_PASSKEY', message: 'Passkey verification failed.' }] };
const CEREMONY_EXPIRED = {
  errors: [{ code: 'CEREMONY_EXPIRED', message: 'This passkey request expired. Start again.' }],
};

async function parseBody<S extends z.ZodType>(
  c: Ctx,
  schema: S,
): Promise<{ ok: true; data: z.infer<S> } | { ok: false; res: Response }> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return { ok: false, res: c.json({ errors: [{ code: 'VALIDATION', message: 'Body must be valid JSON.' }] }, 400) };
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

function rpFor(c: Ctx): WebAuthnRp | null {
  return resolveWebAuthnRp(
    webAuthnEnvFrom(c.env as Partial<WebAuthnEnv> | undefined),
    c.req.url,
    c.req.header('origin'),
  );
}

/**
 * The site relying party for a frontend ceremony (#145), or the response to
 * send: 503 when the policy cannot be read or names no usable origin, 403
 * `refusal` when the site has not turned frontend passkeys on.
 */
async function frontendRpFor(
  c: Ctx,
  refusal: { code: string; message: string },
): Promise<{ ok: true; rp: WebAuthnRp; policy: FrontendMfaPolicy } | { ok: false; res: Response }> {
  const loaded = await frontendPolicyFor(c);
  if (!loaded.ok) return loaded;
  if (!frontendPasskeysEnabled(loaded.policy)) return { ok: false, res: c.json({ errors: [refusal] }, 403) };
  const rpName = webAuthnEnvFrom(c.env as Partial<WebAuthnEnv> | undefined).WEBAUTHN_RP_NAME?.trim() || undefined;
  const rp = resolveFrontendRp(loaded.policy, rpName);
  if (!rp) {
    return {
      ok: false,
      res: c.json(
        {
          errors: [{
            code: 'WEBAUTHN_NOT_CONFIGURED',
            message: 'Passkeys are not configured for this site. Set auth.frontendMfa.origins (and rpId).',
          }],
        },
        503,
      ),
    };
  }
  return { ok: true, rp, policy: loaded.policy };
}

const MFA_NOT_SUPPORTED = {
  code: 'MFA_NOT_SUPPORTED',
  message: 'Two-factor authentication is not enabled for this login type.',
};
const PASSKEY_NOT_ENABLED = {
  code: 'PASSKEY_NOT_ENABLED',
  message: 'Passkeys are not enabled for this site.',
};

function notConfigured(c: Ctx) {
  return c.json(
    {
      errors: [{
        code: 'WEBAUTHN_NOT_CONFIGURED',
        message: 'Passkeys are not available from this origin. Set WEBAUTHN_ORIGINS / WEBAUTHN_RP_ID on the server.',
      }],
    },
    503,
  );
}

function rateLimited(c: Ctx, retryAfterSeconds: number | undefined) {
  return c.json(
    { errors: [{ code: 'RATE_LIMITED', message: 'Too many passkey attempts. Try again later.', retryAfterSeconds }] },
    429,
  );
}

function jwtSecretOf(c: Ctx): string | undefined {
  return c.env?.JWT_SECRET || process.env.JWT_SECRET;
}

/** Audit a failed assertion. Counter regression gets its own event: it is a cloned-key signal. */
async function auditAssertionFailure(
  c: Ctx,
  siteId: string,
  result: Extract<PasskeyAuthResult, { ok: false }>,
  flow: 'mfa' | 'login',
): Promise<void> {
  const audit = new AuditLogger({ db: c.get('db'), siteId });
  const ip = extractClientIp(c);
  if (result.reason === 'counter_regression') {
    await audit.write({
      event: 'passkey_counter_regression',
      actorEmail: null,
      metadata: {
        userId: result.userId ?? null,
        passkeyId: result.passkeyId ?? null,
        storedCounter: result.storedCounter ?? null,
        receivedCounter: result.receivedCounter ?? null,
        flow,
      },
      requestId: c.get('requestId'),
      ip,
    });
    return;
  }
  await audit.write({
    event: flow === 'mfa' ? 'mfa_verify_failed' : 'passkey_login_failed',
    actorEmail: null,
    metadata: { userId: result.userId ?? null, passkeyId: result.passkeyId ?? null, method: 'webauthn', reason: result.reason },
    requestId: c.get('requestId'),
    ip,
  });
}

// ── Authentication ceremonies ──────────────────────────────────────────────

passkeyAuthRouter.post('/passkey/options', async (c) => {
  const parsed = await parseBody(c, PasskeyLoginOptionsSchema);
  if (!parsed.ok) return parsed.res;

  const ip = extractClientIp(c);
  const rate = await checkPasskeyOptionsRateLimit(c.get('runtime').rateLimiter, ip);
  if (!rate.allowed) return rateLimited(c, rate.retryAfterSeconds);

  const rp = rpFor(c);
  const siteId = c.get('siteId');
  const cache = c.get('runtime').cache;
  try {
    if (parsed.data.challengeToken) {
      const jwtSecret = jwtSecretOf(c);
      if (!rp && !jwtSecret) return notConfigured(c);
      if (!jwtSecret) {
        return c.json({ errors: [{ code: 'AUTH_NOT_CONFIGURED', message: 'JWT_SECRET configuration missing.' }] }, 500);
      }
      const claims = await verifyMfaChallengeToken(parsed.data.challengeToken, jwtSecret);
      // A frontend challenge on a site with `auth.frontendMfa` on (#145) runs
      // against the site's own RP; every other one against the instance RP,
      // exactly as before.
      let frontend = !!claims && claims.siteId === siteId && claims.loginAudience === TOKEN_AUDIENCE.frontend;
      if (frontend) {
        const loaded = await frontendPolicyFor(c);
        if (!loaded.ok) return loaded.res;
        frontend = loaded.policy.mode !== 'off';
      }
      if (!frontend && !rp) return notConfigured(c);
      if (!claims || claims.siteId !== siteId) return c.json(INVALID_TOKEN, 401);
      if (frontend) {
        const site = await frontendRpFor(c, MFA_NOT_SUPPORTED);
        if (!site.ok) return site.res;
        const result = await beginPasskeyAuthentication(c.get('db'), cache, {
          kind: 'mfa',
          rp: site.rp,
          userId: claims.userId,
          siteId,
          jti: claims.jti,
          realm: 'frontend',
        });
        return c.json({ data: result });
      }
      const result = await beginPasskeyAuthentication(c.get('db'), cache, {
        kind: 'mfa',
        rp: rp!,
        userId: claims.userId,
        siteId,
        jti: claims.jti,
      });
      return c.json({ data: result });
    }
    // Identity pools (#1202): on a site with its own pool a request naming no
    // realm is the frontend one; elsewhere no realm is the Studio, as before.
    const requested = await resolveRealmPool(c.get('db'), siteId, parsed.data.realm);
    if (parsed.data.realm === 'frontend' || requested.realm === 'frontend') {
      // Passwordless sign-in to this site's frontend with a site passkey.
      const site = await frontendRpFor(c, PASSKEY_NOT_ENABLED);
      if (!site.ok) return site.res;
      const result = await beginPasskeyAuthentication(c.get('db'), cache, {
        kind: 'login',
        rp: site.rp,
        siteId,
        realm: 'frontend',
      });
      return c.json({ data: result });
    }
    if (!rp) return notConfigured(c);
    const result = await beginPasskeyAuthentication(c.get('db'), cache, { kind: 'login', rp, siteId });
    return c.json({ data: result });
  } catch (err) {
    if (err instanceof PasskeyError) {
      return c.json({ errors: [{ code: err.code, message: err.message }] }, 409);
    }
    throw err;
  }
});

passkeyAuthRouter.post('/passkey/verify', async (c) => {
  const parsed = await parseBody(c, PasskeyLoginVerifySchema);
  if (!parsed.ok) return parsed.res;
  const jwtSecret = jwtSecretOf(c);
  if (!jwtSecret) {
    return c.json({ errors: [{ code: 'AUTH_NOT_CONFIGURED', message: 'JWT_SECRET configuration missing.' }] }, 500);
  }
  return parsed.data.challengeToken
    ? verifySecondFactor(c, jwtSecret, parsed.data.challengeToken, parsed.data.ceremonyId, parsed.data.response)
    : verifyPasswordless(c, parsed.data.ceremonyId, parsed.data.response);
});

type CredentialJson = z.infer<typeof PasskeyLoginVerifySchema>['response'];

async function verifySecondFactor(
  c: Ctx,
  jwtSecret: string,
  challengeToken: string,
  ceremonyId: string,
  response: CredentialJson,
) {
  const siteId = c.get('siteId');
  const claims = await verifyMfaChallengeToken(challengeToken, jwtSecret);
  if (!claims || claims.siteId !== siteId) return c.json(INVALID_TOKEN, 401);

  const ip = extractClientIp(c);
  const rate = await checkPasskeyVerifyRateLimit(c.get('runtime').rateLimiter, ip, claims.userId);
  if (!rate.allowed) return rateLimited(c, rate.retryAfterSeconds);

  const cache = c.get('runtime').cache;
  const ceremony = await consumeCeremony(cache, ceremonyId);
  if (
    !ceremony
    || ceremony.kind !== 'mfa'
    || ceremony.userId !== claims.userId
    || ceremony.jti !== claims.jti
    || ceremony.siteId !== siteId
    // A site-RP ceremony only answers a frontend challenge (#145).
    || (ceremony.realm === 'frontend' && claims.loginAudience !== TOKEN_AUDIENCE.frontend)
  ) {
    return c.json(CEREMONY_EXPIRED, 401);
  }
  // One attempt of the challenge (#1250, item 10), exactly like
  // `/auth/verify-totp`: a failed assertion does not spend it (the ceremony
  // above is single-use; begin another one), a verified one does.
  if (!(await takeMfaChallengeAttempt(cache, claims.jti))) return c.json(INVALID_TOKEN, 401);

  const db = c.get('db');
  const result = await verifyPasskeyAssertion(db, ceremony, response as unknown as AuthenticationResponseJSON);
  if (!result.ok) {
    await auditAssertionFailure(c, siteId, { ...result, userId: result.userId ?? claims.userId }, 'mfa');
    return c.json(INVALID_PASSKEY, 401);
  }
  if (!(await completeMfaChallenge(cache, claims.jti))) return c.json(INVALID_TOKEN, 401);

  const [user] = await db.select().from(users).where(eq(users.id, claims.userId)).limit(1);
  // The challenge is bound to the account's identity pool (#1202).
  if (user && !tokenPoolMatches(claims.poolId, user)) return c.json(INVALID_TOKEN, 401);
  if (!user || user.status !== 'active') {
    return c.json({ errors: [{ code: 'ACCOUNT_DISABLED', message: 'This account is not active.' }] }, 403);
  }
  if (claims.loginAudience !== TOKEN_AUDIENCE.studio) {
    // Frontend: only on the site RP, and only while the site still has
    // frontend passkeys on (#145).
    let allowed = false;
    if (claims.loginAudience === TOKEN_AUDIENCE.frontend && ceremony.realm === 'frontend') {
      const loaded = await frontendPolicyFor(c);
      if (!loaded.ok) return loaded.res;
      allowed = frontendPasskeysEnabled(loaded.policy);
    }
    if (!allowed) return c.json({ errors: [MFA_NOT_SUPPORTED] }, 403);
  }

  const federated = await finishFederatedChallenge(c, claims, user);
  if (federated) return federated;

  return completePasswordLoginSession(c, {
    user,
    siteId,
    audience: claims.loginAudience,
    tfaVerified: true,
    amr: challengeAmr(claims, 'webauthn'),
    onAuthorized: async () => {
      await recordLoginSuccess(db, {
        userId: user.id,
        email: user.email.toLowerCase(),
        ...poolClaim(accountPoolId(user)),
        ip,
        userAgent: c.req.header('user-agent') ?? null,
        attempt: {},
        anomalyScore: 0,
        anomalyTriggered: false,
        baselineWarmup: false,
      });
    },
  });
}

async function verifyPasswordless(c: Ctx, ceremonyId: string, response: CredentialJson) {
  const siteId = c.get('siteId');
  const ip = extractClientIp(c);
  const rate = await checkPasskeyVerifyRateLimit(c.get('runtime').rateLimiter, ip);
  if (!rate.allowed) return rateLimited(c, rate.retryAfterSeconds);

  const ceremony = await consumeCeremony(c.get('runtime').cache, ceremonyId);
  if (!ceremony || ceremony.kind !== 'login' || ceremony.siteId !== siteId) {
    return c.json(CEREMONY_EXPIRED, 401);
  }
  if (ceremony.realm === 'frontend') return verifyFrontendPasswordless(c, ceremony, response, ip);

  const db = c.get('db');
  const result = await verifyPasskeyAssertion(db, ceremony, response as unknown as AuthenticationResponseJSON);
  if (!result.ok) {
    await auditAssertionFailure(c, siteId, result, 'login');
    return c.json(INVALID_PASSKEY, 401);
  }

  const [user] = await db.select().from(users).where(eq(users.id, result.userId)).limit(1);
  if (!user || user.status !== 'active') {
    return c.json({ errors: [{ code: 'ACCOUNT_DISABLED', message: 'This account is not active.' }] }, 403);
  }
  // A lockout set by password brute force (or an anomaly lock) is not lifted
  // by switching to a passkey — the recovery link is the way out.
  if (user.lockedUntil && user.lockedUntil.getTime() > Date.now()) {
    return c.json({ errors: [{ code: 'ACCOUNT_LOCKED', message: 'This account is temporarily locked.' }] }, 423);
  }

  // A Studio passkey never signs in an end user of a pooled site (#1202).
  if (isPooledAccount(user)) {
    return c.json(
      { errors: [{ code: 'PASSKEY_STUDIO_ONLY', message: 'Passkey sign-in is available for Studio accounts only.' }] },
      403,
    );
  }

  // Same tenant + realm rules as `/auth/login`.
  const [membership] = await systemDbFor(c)
    .select({ roleId: userSites.roleId, organizationRole: organizationRoleExpression(user.id, siteId) })
    .from(userSites)
    .where(and(eq(userSites.userId, user.id), eq(userSites.siteId, siteId)))
    .limit(1);
  const inherited = !user.isBootstrap && (membership?.organizationRole === 'owner' || membership?.organizationRole === 'admin'
    || (!membership && await organizationRoleForSite(systemDbFor(c), user.id, siteId)));
  if (!membership && !user.isBootstrap && !inherited) {
    return c.json(
      { errors: [{ code: 'TENANT_ACCESS_DENIED', message: 'This account is not a member of the selected site.' }] },
      403,
    );
  }
  const audience = inherited
    ? TOKEN_AUDIENCE.studio
    : await resolveLoginAudience(db, user, siteId, membership?.roleId);
  // Passkeys are a staff sign-in; subscribers keep their own login flow.
  if (audience !== TOKEN_AUDIENCE.studio) {
    return c.json(
      { errors: [{ code: 'PASSKEY_STUDIO_ONLY', message: 'Passkey sign-in is available for Studio accounts only.' }] },
      403,
    );
  }

  return completePasswordLoginSession(c, {
    user,
    siteId,
    audience,
    tfaVerified: true,
    amr: ['webauthn'],
    tokenRoles: user.isBootstrap || inherited ? ['admin'] : [membership?.roleId ?? 'member'],
    onAuthorized: async () => {
      await recordLoginSuccess(db, {
        userId: user.id,
        email: user.email.toLowerCase(),
        ...poolClaim(accountPoolId(user)),
        ip,
        userAgent: c.req.header('user-agent') ?? null,
        attempt: {},
        anomalyScore: 0,
        anomalyTriggered: false,
        baselineWarmup: false,
      });
    },
  });
}

/**
 * Passwordless sign-in to a site's frontend with a passkey registered on that
 * site (#145). The assertion only matches this site's passkeys on this site's
 * RP (see `passkeyInRealm`), and the session is always `frontend`: an account
 * with Studio access on this site is refused here and signs in through the
 * Studio instead, so a frontend passkey never yields a Studio token.
 */
async function verifyFrontendPasswordless(
  c: Ctx,
  ceremony: CeremonyRecord,
  response: CredentialJson,
  ip: string,
) {
  const siteId = c.get('siteId');
  const loaded = await frontendPolicyFor(c);
  if (!loaded.ok) return loaded.res;
  if (!frontendPasskeysEnabled(loaded.policy)) return c.json({ errors: [PASSKEY_NOT_ENABLED] }, 403);

  const db = c.get('db');
  const result = await verifyPasskeyAssertion(db, ceremony, response as unknown as AuthenticationResponseJSON);
  if (!result.ok) {
    await auditAssertionFailure(c, siteId, result, 'login');
    return c.json(INVALID_PASSKEY, 401);
  }

  const [user] = await db.select().from(users).where(eq(users.id, result.userId)).limit(1);
  if (!user || user.status !== 'active') {
    return c.json({ errors: [{ code: 'ACCOUNT_DISABLED', message: 'This account is not active.' }] }, 403);
  }
  if (user.lockedUntil && user.lockedUntil.getTime() > Date.now()) {
    return c.json({ errors: [{ code: 'ACCOUNT_LOCKED', message: 'This account is temporarily locked.' }] }, 423);
  }
  // On a site with its own identity pool the frontend realm is that pool's
  // end users only (#1202).
  const pool = await resolveRealmPool(db, siteId, 'frontend');
  const realm = pool.pooled && accountPoolId(user) !== pool.poolId ? null : await resolveTokenRealm(c, user, siteId);
  if (!realm) {
    return c.json(
      { errors: [{ code: 'TENANT_ACCESS_DENIED', message: 'This account is not a member of the selected site.' }] },
      403,
    );
  }
  if (realm.audience !== TOKEN_AUDIENCE.frontend) {
    return c.json(
      { errors: [{ code: 'PASSKEY_REALM_MISMATCH', message: 'This account signs in through the Studio.' }] },
      403,
    );
  }

  return completePasswordLoginSession(c, {
    user,
    siteId,
    audience: TOKEN_AUDIENCE.frontend,
    tfaVerified: true,
    amr: ['webauthn'],
    tokenRoles: realm.roles,
    onAuthorized: async () => {
      await recordLoginSuccess(db, {
        userId: user.id,
        email: user.email.toLowerCase(),
        ...poolClaim(accountPoolId(user)),
        ip,
        userAgent: c.req.header('user-agent') ?? null,
        attempt: {},
        anomalyScore: 0,
        anomalyTriggered: false,
        baselineWarmup: false,
      });
    },
  });
}

// ── Self-service management ────────────────────────────────────────────────

function requireUser(c: Ctx): { userId: string; email: string | null; sid: string | null } | null {
  const auth = c.get('auth');
  if (!auth?.userId) return null;
  return {
    userId: auth.userId,
    email: auth.email ?? null,
    sid: typeof auth.raw?.sid === 'string' ? auth.raw.sid : null,
  };
}

const UNAUTHORIZED = { errors: [{ code: 'UNAUTHORIZED', message: 'Authentication required.' }] };
const BAD_PASSWORD = { errors: [{ code: 'INVALID_CREDENTIALS', message: 'Password verification failed.' }] };

/**
 * Where a new passkey is registered (#145). A Studio session, or a frontend
 * session on a site with `auth.frontendMfa` off: the instance RP, a staff
 * passkey (as before). A frontend session on a site that turned frontend MFA
 * on: the site RP, a passkey bound to this site, or 403 when the site keeps
 * passkeys off.
 */
async function registrationRp(
  c: Ctx,
): Promise<{ ok: true; rp: WebAuthnRp; realm?: 'frontend' } | { ok: false; res: Response }> {
  if (isFrontendAudience(c.get('auth')?.raw?.aud)) {
    const loaded = await frontendPolicyFor(c);
    if (!loaded.ok) return loaded;
    if (loaded.policy.mode !== 'off') {
      const site = await frontendRpFor(c, PASSKEY_NOT_ENABLED);
      if (!site.ok) return site;
      return { ok: true, rp: site.rp, realm: 'frontend' };
    }
  }
  const rp = rpFor(c);
  return rp ? { ok: true, rp } : { ok: false, res: notConfigured(c) };
}

passkeyMeRouter.get('/passkeys', async (c) => {
  const me = requireUser(c);
  if (!me) return c.json(UNAUTHORIZED, 401);
  const db = c.get('db');
  const passkeys = await listPasskeys(db, me.userId);
  const factors = await loadSecondFactors(db, me.userId);
  const recoveryCodesRemaining = factors.totp || factors.passkeys > 0
    ? await countUnusedRecoveryCodes(db, me.userId)
    : 0;
  return c.json({
    data: {
      passkeys,
      recoveryCodesRemaining,
      totpEnabled: factors.totp,
      // So the UI can explain why the add button is missing instead of failing.
      available: (await registrationRp(c)).ok,
    },
  });
});

passkeyMeRouter.post('/passkeys/registration-options', async (c) => {
  const me = requireUser(c);
  if (!me) return c.json(UNAUTHORIZED, 401);
  const parsed = await parseBody(c, PasskeyRegistrationOptionsSchema);
  if (!parsed.ok) return parsed.res;

  const db = c.get('db');
  if (!(await verifyStepUpPassword(db, me.userId, parsed.data.password))) return c.json(BAD_PASSWORD, 401);

  const target = await registrationRp(c);
  if (!target.ok) return target.res;
  const { rp, realm } = target;

  const [user] = await db
    .select({ email: users.email, firstName: users.firstName, lastName: users.lastName })
    .from(users)
    .where(eq(users.id, me.userId))
    .limit(1);
  const userName = user?.email ?? me.email ?? me.userId;
  const displayName = [user?.firstName, user?.lastName].filter(Boolean).join(' ') || userName;
  try {
    const result = await beginPasskeyRegistration(db, c.get('runtime').cache, {
      userId: me.userId,
      userName,
      displayName,
      rp,
      ...(realm === 'frontend' ? { realm, siteId: c.get('siteId') } : {}),
    });
    return c.json({ data: result });
  } catch (err) {
    if (err instanceof PasskeyError) {
      return c.json({ errors: [{ code: err.code, message: err.message }] }, 409);
    }
    throw err;
  }
});

passkeyMeRouter.post('/passkeys', async (c) => {
  const me = requireUser(c);
  if (!me) return c.json(UNAUTHORIZED, 401);
  const parsed = await parseBody(c, PasskeyRegisterSchema);
  if (!parsed.ok) return parsed.res;

  const db = c.get('db');
  try {
    const result = await finishPasskeyRegistration(db, c.get('runtime').cache, {
      userId: me.userId,
      ceremonyId: parsed.data.ceremonyId,
      response: parsed.data.response as unknown as RegistrationResponseJSON,
      ...(parsed.data.name ? { name: parsed.data.name } : {}),
    });
    // First second factor = security boundary (#730 parity with TOTP): every
    // other session was opened with the password alone and is signed out.
    const revokedSessions = result.firstFactor && me.sid
      ? await revokeOtherSessions(db, c.get('siteId'), me.userId, me.sid)
      : 0;
    const audit = new AuditLogger({ db, siteId: c.get('siteId') });
    await audit.write({
      event: 'passkey_registered',
      actorEmail: me.email,
      metadata: {
        userId: me.userId,
        passkeyId: result.passkey.id,
        backedUp: result.passkey.backedUp,
        firstFactor: result.firstFactor,
        revokedOtherSessions: revokedSessions,
      },
      requestId: c.get('requestId'),
      ip: extractClientIp(c),
    });
    emitAuthEvent(c, { type: 'mfa.enrolled', userId: me.userId, method: 'webauthn' });
    if (revokedSessions > 0) {
      emitAuthEvent(c, { type: 'session.revoked', userId: me.userId, scope: 'others', reason: 'factor_changed' });
    }
    // Same as TOTP confirmation (#1048): the first factor was just proved on
    // this device, so the session is upgraded instead of being locked out by
    // `enforceTfa` with the recovery codes still on screen.
    const auth = c.get('auth');
    const session = result.firstFactor && auth ? await upgradeSessionAfterFirstFactor(c, auth, 'webauthn') : null;
    return c.json({ data: { passkey: result.passkey, recoveryCodes: result.recoveryCodes, session } }, 201);
  } catch (err) {
    if (err instanceof PasskeyError) {
      const status = err.code === 'CEREMONY_EXPIRED' ? 410 : err.code === 'PASSKEY_EXISTS' ? 409 : 400;
      return c.json({ errors: [{ code: err.code, message: err.message }] }, status);
    }
    throw err;
  }
});

passkeyMeRouter.patch('/passkeys/:id', async (c) => {
  const me = requireUser(c);
  if (!me) return c.json(UNAUTHORIZED, 401);
  const parsed = await parseBody(c, PasskeyRenameSchema);
  if (!parsed.ok) return parsed.res;
  const updated = await renamePasskey(c.get('db'), me.userId, c.req.param('id'), parsed.data.name);
  if (!updated) return c.json({ errors: [{ code: 'NOT_FOUND', message: 'Passkey not found.' }] }, 404);
  return c.json({ data: updated });
});

passkeyMeRouter.delete('/passkeys/:id', async (c) => {
  const me = requireUser(c);
  if (!me) return c.json(UNAUTHORIZED, 401);
  const parsed = await parseBody(c, PasskeyStepUpSchema);
  if (!parsed.ok) return parsed.res;

  const db = c.get('db');
  if (!(await verifyStepUpPassword(db, me.userId, parsed.data.password))) return c.json(BAD_PASSWORD, 401);

  const passkeyId = c.req.param('id');
  const outcome = await deletePasskey(db, me.userId, passkeyId);
  if (!outcome.deleted) return c.json({ errors: [{ code: 'NOT_FOUND', message: 'Passkey not found.' }] }, 404);

  // Removing the last second factor is a downgrade: same treatment as
  // disabling TOTP — every session, this one included, is signed out.
  if (!outcome.anyFactorLeft) {
    const [row] = await db.select({ tokenVersion: users.tokenVersion }).from(users).where(eq(users.id, me.userId)).limit(1);
    await db
      .update(users)
      .set({ tokenVersion: (row?.tokenVersion ?? 0) + 1, updatedAt: new Date() })
      .where(eq(users.id, me.userId));
    await revokeAllRefreshTokens(db, c.get('siteId'), me.userId);
    emitAuthEvent(c, { type: 'session.revoked', userId: me.userId, scope: 'all', reason: 'factor_changed' });
  }

  const audit = new AuditLogger({ db, siteId: c.get('siteId') });
  await audit.write({
    event: 'passkey_removed',
    actorEmail: me.email,
    metadata: { userId: me.userId, passkeyId, lastFactor: !outcome.anyFactorLeft },
    requestId: c.get('requestId'),
    ip: extractClientIp(c),
  });
  return c.json({ data: { deleted: true, signedOut: !outcome.anyFactorLeft } });
});

/**
 * Regenerate recovery codes for a passkey user. TOTP users have
 * `POST /me/tfa/recovery-codes` (password + live code); here the live second
 * factor is the session itself — it must have been opened with a passkey.
 */
passkeyMeRouter.post('/passkeys/recovery-codes', async (c) => {
  const me = requireUser(c);
  if (!me) return c.json(UNAUTHORIZED, 401);
  const parsed = await parseBody(c, PasskeyStepUpSchema);
  if (!parsed.ok) return parsed.res;

  // Recovery codes also answer Studio TOTP challenges, so only a staff passkey
  // session may mint them, never one opened with a site's frontend passkey.
  const amr = c.get('auth')?.raw?.amr;
  if (!Array.isArray(amr) || !amr.includes('webauthn') || isFrontendAudience(c.get('auth')?.raw?.aud)) {
    return c.json(
      { errors: [{ code: 'PASSKEY_SESSION_REQUIRED', message: 'Sign in with a passkey to regenerate recovery codes.' }] },
      403,
    );
  }
  const db = c.get('db');
  if (!(await verifyStepUpPassword(db, me.userId, parsed.data.password))) return c.json(BAD_PASSWORD, 401);
  const factors = await loadStaffSecondFactors(db, me.userId);
  if (factors.passkeys === 0) {
    return c.json({ errors: [{ code: 'NO_PASSKEY', message: 'This account has no passkey.' }] }, 409);
  }
  const recoveryCodes = await replaceRecoveryCodes(db, me.userId);
  return c.json({ data: { recoveryCodes } });
});

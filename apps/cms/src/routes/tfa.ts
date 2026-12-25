import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { users } from '@lumibase/database';
import type { AppEnv } from '../env';
import {
  TotpConfirmSchema,
  TotpDisableSchema,
  TotpRegenerateRecoverySchema,
  TotpSetupSchema,
  TotpVerifyLoginSchema,
} from '@lumibase/contracts/schemas';
import { extractClientIp } from '../modules/login-guard/ip-extract';
import { recordLoginSuccess } from '../modules/login-guard/hooks';
import { accountPoolId, poolClaim, tokenPoolMatches } from '../services/auth/identity-pool';
import { AuditLogger } from '../modules/audit/logger';
import {
  beginTotpSetup,
  confirmTotpSetup,
  disableUserTotp,
  getTotpStatus,
  regenerateRecoveryCodes,
  verifyStepUpPassword,
  verifyUserRecoveryCode,
  verifyUserTotpCode,
  completeMfaChallenge,
  takeMfaChallengeAttempt,
  TotpError,
} from '../modules/mfa/totp-service';
import { checkTotpVerifyRateLimit } from '../modules/mfa/rate-limit';
import {
  challengeAmr,
  signMfaChallengeToken,
  verifyMfaChallengeToken,
} from '../services/auth/mfa-challenge';
import { finishFederatedChallenge } from '../modules/social-auth/second-factor';
import { emitAuthEvent } from '../services/auth/auth-events';
import { revokeAllRefreshTokens, revokeOtherSessions } from '../services/auth/refresh-token';
import { TOKEN_AUDIENCE } from '../services/auth/token-audience';
import { frontendMfaEnabled, frontendPolicyFor } from '../services/auth/frontend-mfa-settings';
import { completePasswordLoginSession, upgradeSessionAfterFirstFactor } from '../services/auth/login-session';
import { loadSecondFactors } from '../modules/mfa/tfa-state';
import { detectNewDevice, scheduleNewDeviceNotice } from '../modules/security-history/new-device';
import type { LoginAttemptDraft } from '../modules/anomaly/types';

export const tfaAuthRouter = new Hono<AppEnv>();
export const tfaMeRouter = new Hono<AppEnv>();

tfaAuthRouter.post('/verify-totp', async (c) => {
  const jwtSecret = c.env.JWT_SECRET || process.env.JWT_SECRET;
  if (!jwtSecret) {
    return c.json({ errors: [{ code: 'AUTH_NOT_CONFIGURED', message: 'JWT_SECRET configuration missing.' }] }, 500);
  }

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ errors: [{ code: 'VALIDATION', message: 'Body must be valid JSON.' }] }, 400);
  }

  const parsed = TotpVerifyLoginSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message })) },
      400,
    );
  }

  const claims = await verifyMfaChallengeToken(parsed.data.challengeToken, jwtSecret);
  if (!claims) {
    return c.json({ errors: [{ code: 'INVALID_TOKEN', message: 'Invalid or expired challenge token.' }] }, 401);
  }

  if (claims.siteId !== c.get('siteId')) {
    return c.json({ errors: [{ code: 'INVALID_TOKEN', message: 'Invalid or expired challenge token.' }] }, 401);
  }

  const cache = c.get('runtime').cache;
  // One attempt of the challenge (#1250, item 10): a wrong code leaves it
  // usable until its attempts run out; a right one spends it below.
  if (!(await takeMfaChallengeAttempt(cache, claims.jti))) {
    return c.json({ errors: [{ code: 'INVALID_TOKEN', message: 'Invalid or expired challenge token.' }] }, 401);
  }

  const db = c.get('db');
  const ip = extractClientIp(c);
  const rate = await checkTotpVerifyRateLimit(c.get('runtime').rateLimiter, claims.userId, ip);
  if (!rate.allowed) {
    return c.json(
      {
        errors: [{
          code: 'RATE_LIMITED',
          message: 'Too many verification attempts. Try again later.',
          retryAfterSeconds: rate.retryAfterSeconds,
        }],
      },
      429,
    );
  }

  const keys = c.get('runtime').keys;
  let verified = false;
  try {
    if (parsed.data.code) {
      verified = await verifyUserTotpCode(db, keys, claims.userId, parsed.data.code);
    } else if (parsed.data.recoveryCode) {
      verified = await verifyUserRecoveryCode(db, claims.userId, parsed.data.recoveryCode, ip);
    }
  } catch (err) {
    if (err instanceof TotpError) {
      // The factor itself cannot be used (no TOTP enrolled, say): retrying
      // with this challenge cannot succeed. Say why, and point at the path
      // that still works.
      return c.json({ errors: [{ code: err.code, message: err.message }] }, 409);
    }
    throw err;
  }

  const audit = new AuditLogger({ db, siteId: claims.siteId });
  if (!verified) {
    await audit.write({
      event: 'mfa_verify_failed',
      actorEmail: null,
      metadata: { userId: claims.userId },
      requestId: c.get('requestId'),
      ip,
    });
    return c.json({ errors: [{ code: 'INVALID_CODE', message: 'Invalid verification code.' }] }, 401);
  }
  // Exactly one right answer opens a session per challenge.
  if (!(await completeMfaChallenge(cache, claims.jti))) {
    return c.json({ errors: [{ code: 'INVALID_TOKEN', message: 'Invalid or expired challenge token.' }] }, 401);
  }

  const [user] = await db.select().from(users).where(eq(users.id, claims.userId)).limit(1);
  // The challenge is bound to the account's identity pool (#1202).
  if (user && !tokenPoolMatches(claims.poolId, user)) {
    return c.json({ errors: [{ code: 'INVALID_TOKEN', message: 'Invalid or expired challenge token.' }] }, 401);
  }
  if (!user || user.status !== 'active') {
    return c.json({ errors: [{ code: 'ACCOUNT_DISABLED', message: 'This account is not active.' }] }, 403);
  }

  const userAgent = c.req.header('user-agent') ?? null;
  const attempt: LoginAttemptDraft = {};
  // New-device check (#739) before the success hook updates the baseline.
  const newDevice = await detectNewDevice(
    db,
    claims.userId,
    userAgent,
    c.req.header('accept-language') ?? '',
    attempt,
  );

  // A Studio challenge, or a frontend one on a site that turned
  // `auth.frontendMfa` on (#145). Anything else issues no session.
  if (claims.loginAudience !== TOKEN_AUDIENCE.studio) {
    let allowed = false;
    if (claims.loginAudience === TOKEN_AUDIENCE.frontend) {
      const loaded = await frontendPolicyFor(c, claims.siteId);
      if (!loaded.ok) return loaded.res;
      // A social sign-in challenges an enrolled TOTP whatever the site mode
      // (`modules/social-auth/second-factor.ts`).
      allowed = frontendMfaEnabled(loaded.policy) || claims.firstFactor === 'fed';
    }
    if (!allowed) {
      return c.json({ errors: [{ code: 'MFA_NOT_SUPPORTED', message: 'Two-factor authentication is not enabled for this login type.' }] }, 403);
    }
  }

  const federated = await finishFederatedChallenge(c, claims, user);
  if (federated) return federated;

  const response = await completePasswordLoginSession(c, {
    user,
    siteId: claims.siteId,
    audience: claims.loginAudience,
    tfaVerified: true,
    amr: challengeAmr(claims, 'totp'),
    onAuthorized: async () => {
      await recordLoginSuccess(db, {
        userId: claims.userId,
        email: user.email.toLowerCase(),
        ...poolClaim(accountPoolId(user)),
        ip,
        userAgent,
        attempt,
        anomalyScore: 0,
        anomalyTriggered: false,
        baselineWarmup: false,
        method: 'totp',
      }, {
        // `login_success` audit entry, so TOTP sign-ins appear in the user's
        // security history like password sign-ins do (#739).
        notify: { audit, requestId: c.get('requestId') },
      });
    },
  });
  if (response.status === 200) {
    scheduleNewDeviceNotice(c, newDevice, {
      siteId: claims.siteId,
      userId: user.id,
      email: user.email,
      audience: claims.loginAudience,
      ip,
      userAgent,
      countryCode: null,
    });
  }
  return response;
});

tfaMeRouter.get('/tfa', async (c) => {
  const auth = c.get('auth');
  const userId = auth?.userId;
  if (!userId) {
    return c.json({ errors: [{ code: 'UNAUTHORIZED', message: 'Authentication required.' }] }, 401);
  }
  const status = await getTotpStatus(c.get('db'), userId);
  return c.json({ data: status });
});

tfaMeRouter.post('/tfa/setup', async (c) => {
  const auth = c.get('auth');
  const userId = auth?.userId;
  if (!userId) {
    return c.json({ errors: [{ code: 'UNAUTHORIZED', message: 'Authentication required.' }] }, 401);
  }

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ errors: [{ code: 'VALIDATION', message: 'Body must be valid JSON.' }] }, 400);
  }
  const parsed = TotpSetupSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message })) },
      400,
    );
  }

  const ok = await verifyStepUpPassword(c.get('db'), userId, parsed.data.password);
  if (!ok) {
    return c.json({ errors: [{ code: 'INVALID_CREDENTIALS', message: 'Password verification failed.' }] }, 401);
  }

  try {
    const issuer = process.env.LUMIBASE_TOTP_ISSUER || 'LumiBase';
    const result: { secret: string; otpauthUrl: string } = await beginTotpSetup(
      c.get('db'),
      c.get('runtime').cache,
      c.get('runtime').keys,
      userId,
      auth.email ?? userId,
      issuer,
    );
    return c.json({ data: result });
  } catch (err) {
    if (err instanceof TotpError) {
      // A deployment missing its encryption key is not the caller's fault and
      // is fixable, so it reads as "unavailable", not "conflict".
      const status = err.code === 'ENCRYPTION_NOT_CONFIGURED' ? 503 : 409;
      return c.json({ errors: [{ code: err.code, message: err.message }] }, status);
    }
    throw err;
  }
});

tfaMeRouter.post('/tfa/confirm', async (c) => {
  const auth = c.get('auth');
  const userId = auth?.userId;
  if (!userId) {
    return c.json({ errors: [{ code: 'UNAUTHORIZED', message: 'Authentication required.' }] }, 401);
  }

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ errors: [{ code: 'VALIDATION', message: 'Body must be valid JSON.' }] }, 400);
  }
  const parsed = TotpConfirmSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message })) },
      400,
    );
  }

  // Read before enrolling: only a FIRST factor upgrades this session (below).
  const factorsBefore = await loadSecondFactors(c.get('db'), userId);
  const firstFactor = !factorsBefore.totp && factorsBefore.passkeys === 0;

  try {
    const result = await confirmTotpSetup(
      c.get('db'),
      c.get('runtime').cache,
      c.get('runtime').keys,
      userId,
      parsed.data.secret,
      parsed.data.code,
    );
    // Enrolment is a security boundary (#730): any session opened before the
    // second factor existed was authenticated with the password alone, so it
    // is signed out. The device that just enrolled keeps its session. A
    // legacy token without `sid` cannot be told apart from the others, so
    // nothing is revoked for it rather than signing the enroller out mid-flow.
    const sid = typeof auth.raw?.sid === 'string' ? auth.raw.sid : null;
    const revokedSessions = sid
      ? await revokeOtherSessions(c.get('db'), c.get('siteId'), userId, sid)
      : 0;
    const audit = new AuditLogger({ db: c.get('db'), siteId: c.get('siteId') });
    await audit.write({
      event: 'mfa_enrolled',
      actorEmail: auth.email ?? null,
      metadata: { userId, revokedOtherSessions: revokedSessions },
      requestId: c.get('requestId'),
      ip: extractClientIp(c),
    });
    emitAuthEvent(c, { type: 'mfa.enrolled', userId, method: 'totp' });
    if (revokedSessions > 0) {
      emitAuthEvent(c, { type: 'session.revoked', userId, scope: 'others', reason: 'factor_changed' });
    }
    // The code just verified proves the factor on this device, so this
    // session is now TFA-verified (#1048): a fresh token pair, same `sid`,
    // so `enforceTfa` does not lock the user out while the recovery codes are
    // still on screen. Only for a first factor: a session that skipped an
    // existing factor must not earn `tfaVerified` by adding another one.
    // `session` is null when the session cannot be upgraded (legacy token).
    const session = firstFactor ? await upgradeSessionAfterFirstFactor(c, auth, 'totp') : null;
    return c.json({ data: { ...result, session } });
  } catch (err) {
    if (err instanceof TotpError) {
      // 410: start again; 409: another setup replaced this one; else 400 as before.
      const status = err.code === 'SETUP_EXPIRED' ? 410 : err.code === 'SETUP_SUPERSEDED' ? 409 : 400;
      return c.json({ errors: [{ code: err.code, message: err.message }] }, status);
    }
    throw err;
  }
});

tfaMeRouter.post('/tfa/recovery-codes', async (c) => {
  const auth = c.get('auth');
  const userId = auth?.userId;
  if (!userId) {
    return c.json({ errors: [{ code: 'UNAUTHORIZED', message: 'Authentication required.' }] }, 401);
  }

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ errors: [{ code: 'VALIDATION', message: 'Body must be valid JSON.' }] }, 400);
  }
  const parsed = TotpRegenerateRecoverySchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message })) },
      400,
    );
  }

  const ok = await verifyStepUpPassword(c.get('db'), userId, parsed.data.password);
  if (!ok) {
    return c.json({ errors: [{ code: 'INVALID_CREDENTIALS', message: 'Password verification failed.' }] }, 401);
  }

  let codeOk: boolean;
  try {
    codeOk = await verifyUserTotpCode(c.get('db'), c.get('runtime').keys, userId, parsed.data.code);
  } catch (err) {
    if (err instanceof TotpError) {
      // Deliberately NOT accepting a recovery code here: minting fresh codes
      // for an enrollment that can no longer produce a valid TOTP code would
      // just extend the lockout. Disable and re-enroll instead.
      return c.json({ errors: [{ code: err.code, message: err.message }] }, 409);
    }
    throw err;
  }
  if (!codeOk) {
    return c.json({ errors: [{ code: 'INVALID_CODE', message: 'Invalid verification code.' }] }, 401);
  }

  try {
    const recoveryCodes = await regenerateRecoveryCodes(c.get('db'), userId);
    return c.json({ data: { recoveryCodes } });
  } catch (err) {
    if (err instanceof TotpError) {
      return c.json({ errors: [{ code: err.code, message: err.message }] }, 409);
    }
    throw err;
  }
});

tfaMeRouter.delete('/tfa', async (c) => {
  const auth = c.get('auth');
  const userId = auth?.userId;
  if (!userId) {
    return c.json({ errors: [{ code: 'UNAUTHORIZED', message: 'Authentication required.' }] }, 401);
  }

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ errors: [{ code: 'VALIDATION', message: 'Body must be valid JSON.' }] }, 400);
  }
  const parsed = TotpDisableSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message })) },
      400,
    );
  }

  const ok = await verifyStepUpPassword(c.get('db'), userId, parsed.data.password);
  if (!ok) {
    return c.json({ errors: [{ code: 'INVALID_CREDENTIALS', message: 'Password verification failed.' }] }, 401);
  }

  // A recovery code is accepted here on purpose: when the key that wrapped this
  // seed is gone, a TOTP code can never be verified again, and refusing the
  // recovery code would leave the user unable to remove the dead factor.
  let codeOk: boolean;
  try {
    codeOk = parsed.data.recoveryCode
      ? await verifyUserRecoveryCode(
          c.get('db'),
          userId,
          parsed.data.recoveryCode,
          extractClientIp(c),
        )
      : await verifyUserTotpCode(c.get('db'), c.get('runtime').keys, userId, parsed.data.code!);
  } catch (err) {
    if (err instanceof TotpError) {
      return c.json({ errors: [{ code: err.code, message: err.message }] }, 409);
    }
    throw err;
  }
  if (!codeOk) {
    return c.json({ errors: [{ code: 'INVALID_CODE', message: 'Invalid verification code.' }] }, 401);
  }

  await disableUserTotp(c.get('db'), userId);

  const [userRow] = await c.get('db')
    .select({ tokenVersion: users.tokenVersion })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  const nextVersion = (userRow?.tokenVersion ?? 0) + 1;
  await c.get('db')
    .update(users)
    .set({ tokenVersion: nextVersion, updatedAt: new Date() })
    .where(eq(users.id, userId));
  await revokeAllRefreshTokens(c.get('db'), c.get('siteId'), userId);
  emitAuthEvent(c, { type: 'session.revoked', userId, scope: 'all', reason: 'factor_changed' });

  const audit = new AuditLogger({ db: c.get('db'), siteId: c.get('siteId') });
  await audit.write({
    event: 'mfa_disabled',
    actorEmail: auth.email ?? null,
    metadata: { userId },
    requestId: c.get('requestId'),
    ip: extractClientIp(c),
  });

  return c.json({ data: { disabled: true } });
});

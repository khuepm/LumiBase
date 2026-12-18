/**
 * Emailed codes and sign-in links for the frontend realm (#145).
 *
 * Second factor of a password sign-in (`methods` contains `email_otp`):
 *
 *   POST /auth/email-otp/send     { challengeToken }        → 202, code emailed
 *   POST /auth/verify-email-otp   { challengeToken, code }  → session, amr ['pwd','otp']
 *
 * Passwordless, on a site whose `auth.frontendMfa` has `emailOtp: true`:
 *
 *   POST /auth/otp/request        { email }                 → 202 always
 *   POST /auth/otp/verify         { email, code }           → frontend session, amr ['email_otp']
 *   POST /auth/magic-link/request { email, redirectUrl }    → 202 always
 *   POST /auth/magic-link/verify  { token }                 → frontend session, amr ['email_link']
 *
 * Every session is minted by `completePasswordLoginSession`, so the auth hooks
 * run and the sign-in is recorded only once they let it through. Passwordless
 * sessions are always `frontend` and are not TFA-verified (one factor: the
 * mailbox). They are given only to an active, unlocked member of this site
 * whose role has no Studio access and who has no second factor enrolled: an
 * account with a TOTP or a passkey signs in with it, not around it.
 *
 * All six paths are public (listed in the `withAuth`, `site-membership` and
 * `studio-access` public sets, like `/auth/verify-totp`).
 */
import { Hono, type Context } from 'hono';
import { eq } from 'drizzle-orm';
import type { z } from 'zod';
import { users } from '@lumibase/database';
import { markEmailVerified } from '../services/auth/email-verified';
import {
  EmailOtpSendSchema,
  EmailOtpVerifySchema,
  MagicLinkLoginRequestSchema,
  MagicLinkLoginVerifySchema,
  PasswordlessOtpRequestSchema,
  PasswordlessOtpVerifySchema,
} from '@lumibase/contracts/schemas';
import type { AppEnv } from '../env';
import { runDetached } from '../lib/detached';
import { extractClientIp } from '../modules/login-guard/ip-extract';
import { enforceCaptcha } from '../services/auth/captcha-guard';
import { recordLoginSuccess } from '../modules/login-guard/hooks';
import { normalizeEmail } from '../modules/login-guard/email-normalize';
import {
  DEFAULT_IDENTITY_POOL_ID,
  accountPoolId,
  findUserByEmail,
  poolClaim,
  resolveRealmPool,
  tokenPoolMatches,
  type AuthRealm,
} from '../services/auth/identity-pool';
import { AuditLogger } from '../modules/audit/logger';
import { completeMfaChallenge, takeMfaChallengeAttempt } from '../modules/mfa/totp-service';
import { loadSecondFactors } from '../modules/mfa/tfa-state';
import {
  checkEmailOtpSendIpRateLimit,
  checkEmailOtpSendRateLimit,
  checkEmailOtpSendSubjectRateLimit,
  checkEmailOtpVerifyRateLimit,
} from '../modules/mfa/rate-limit';
import { sendLoginCodeEmail, sendLoginLinkEmail } from '../modules/email/login-code';
import { detectNewDevice, scheduleNewDeviceNotice } from '../modules/security-history/new-device';
import type { LoginAttemptDraft } from '../modules/anomaly/types';
import { withResultParams } from '../modules/social-auth/redirect';
import { challengeAmr, verifyMfaChallengeToken, sha256Hex, type MfaChallengeClaims } from '../services/auth/mfa-challenge';
import { finishFederatedChallenge } from '../modules/social-auth/second-factor';
import { completePasswordLoginSession } from '../services/auth/login-session';
import { emitAuthEvent } from '../services/auth/auth-events';
import { TOKEN_AUDIENCE } from '../services/auth/token-audience';
import { resolveTokenRealm } from '../services/auth/token-realm';
import { accountReach } from '../services/auth/account-reach';
import { systemDbFor } from '../middleware/db';
import { countSitePasskeys } from '../modules/mfa/passkey-service';
import {
  frontendMethods,
  frontendPolicyFor,
  isFrontendOriginUrl,
  offersEmailOtp,
  passwordlessEnabled,
  type FrontendMfaPolicy,
} from '../services/auth/frontend-mfa-settings';
import {
  EMAIL_OTP_TTL_SECONDS,
  issueEmailOtp,
  passwordlessOtpKey,
  secondFactorOtpKey,
  verifyEmailOtp,
} from '../services/auth/email-otp';
import { LOGIN_LINK_PARAM, consumeLoginLink, issueLoginLink } from '../services/auth/login-link';

export const frontendOtpAuthRouter = new Hono<AppEnv>();

type Ctx = Context<AppEnv>;
type UserRow = typeof users.$inferSelect;

const INVALID_TOKEN = { errors: [{ code: 'INVALID_TOKEN', message: 'Invalid or expired challenge token.' }] };
const INVALID_CODE = { errors: [{ code: 'INVALID_CODE', message: 'Invalid or expired verification code.' }] };
const MFA_NOT_SUPPORTED = {
  errors: [{ code: 'MFA_NOT_SUPPORTED', message: 'Two-factor authentication is not enabled for this login type.' }],
};
const PASSWORDLESS_DISABLED = {
  errors: [{ code: 'PASSWORDLESS_DISABLED', message: 'Passwordless sign-in is not enabled for this site.' }],
};
const MAGIC_LINK_INVALID = {
  errors: [{ code: 'MAGIC_LINK_INVALID', message: 'This link is invalid, expired or already used.' }],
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

function jwtSecretOf(c: Ctx): string | undefined {
  return c.env?.JWT_SECRET || process.env.JWT_SECRET;
}

function notConfigured(c: Ctx) {
  return c.json({ errors: [{ code: 'AUTH_NOT_CONFIGURED', message: 'JWT_SECRET configuration missing.' }] }, 500);
}

function rateLimited(c: Ctx, retryAfterSeconds: number | undefined) {
  return c.json(
    { errors: [{ code: 'RATE_LIMITED', message: 'Too many attempts. Try again later.', retryAfterSeconds }] },
    429,
  );
}

/** The generic answer of every passwordless request, whatever happened. */
function requested(c: Ctx) {
  return c.json({ data: { status: 'requested' } }, 202);
}

// ── Second factor ─────────────────────────────────────────────────────────

/**
 * Whether the emailed code may answer this challenge: only for an account with
 * nothing enrolled — the same rule that decides whether `email_otp` is in the
 * challenge's `methods`. Checked by both endpoints, because the token itself
 * does not say which methods were offered. An enrolled TOTP or passkey is never
 * replaced by a code sent to the mailbox; after a social sign-in the provider
 * has usually proved that very mailbox, so any enrolled factor counts (as in
 * `decideFederatedSignIn`); after a password, the factors the frontend
 * challenge can offer count (as in `frontendMethods`).
 */
async function emailOtpAnswers(
  c: Ctx,
  policy: FrontendMfaPolicy,
  claims: Pick<MfaChallengeClaims, 'userId' | 'firstFactor'>,
): Promise<boolean> {
  const db = c.get('db');
  const factors = await loadSecondFactors(db, claims.userId);
  if (claims.firstFactor === 'fed') return !factors.totp && factors.passkeys === 0;
  const sitePasskeys = policy.passkeys ? await countSitePasskeys(db, claims.userId, c.get('siteId')) : 0;
  return frontendMethods({ policy, totp: factors.totp, sitePasskeys }).includes('email_otp');
}

frontendOtpAuthRouter.post('/email-otp/send', async (c) => {
  const jwtSecret = jwtSecretOf(c);
  if (!jwtSecret) return notConfigured(c);
  const parsed = await parseBody(c, EmailOtpSendSchema);
  if (!parsed.ok) return parsed.res;

  const siteId = c.get('siteId');
  const claims = await verifyMfaChallengeToken(parsed.data.challengeToken, jwtSecret);
  if (!claims || claims.siteId !== siteId) return c.json(INVALID_TOKEN, 401);
  if (claims.loginAudience !== TOKEN_AUDIENCE.frontend) return c.json(MFA_NOT_SUPPORTED, 403);

  const loaded = await frontendPolicyFor(c, siteId);
  if (!loaded.ok) return loaded.res;
  if (!offersEmailOtp(loaded.policy)) return c.json(MFA_NOT_SUPPORTED, 403);
  if (!(await emailOtpAnswers(c, loaded.policy, claims))) return c.json(MFA_NOT_SUPPORTED, 403);

  const ip = extractClientIp(c);
  const rate = await checkEmailOtpSendRateLimit(c.get('runtime').rateLimiter, ip, `mfa:${claims.userId}`);
  if (!rate.allowed) return rateLimited(c, rate.retryAfterSeconds);

  const db = c.get('db');
  const [user] = await db.select().from(users).where(eq(users.id, claims.userId)).limit(1);
  // The challenge is bound to the account's identity pool (#1202).
  if (user && !tokenPoolMatches(claims.poolId, user)) return c.json(INVALID_TOKEN, 401);
  if (!user || user.status !== 'active') {
    return c.json({ errors: [{ code: 'ACCOUNT_DISABLED', message: 'This account is not active.' }] }, 403);
  }

  const code = await issueEmailOtp(c.get('runtime').cache, secondFactorOtpKey(claims.jti), jwtSecret, user.id);
  // The second factor of an account that reaches beyond the site: never
  // through this site's template, which its admin edits.
  const builtInOnly = (await accountReach(systemDbFor(c), user, siteId)) === 'instance';
  runDetached(c, sendLoginCodeEmail({ db, siteId, env: c.env, email: user.email, code, builtInOnly }));
  return c.json({ data: { status: 'sent', expiresIn: EMAIL_OTP_TTL_SECONDS } }, 202);
});

frontendOtpAuthRouter.post('/verify-email-otp', async (c) => {
  const jwtSecret = jwtSecretOf(c);
  if (!jwtSecret) return notConfigured(c);
  const parsed = await parseBody(c, EmailOtpVerifySchema);
  if (!parsed.ok) return parsed.res;

  const siteId = c.get('siteId');
  const claims = await verifyMfaChallengeToken(parsed.data.challengeToken, jwtSecret);
  if (!claims || claims.siteId !== siteId) return c.json(INVALID_TOKEN, 401);

  // One attempt of the challenge (#1250, item 10), exactly like
  // `/auth/verify-totp`: a wrong code does not spend it, a right one does.
  const cache = c.get('runtime').cache;
  if (!(await takeMfaChallengeAttempt(cache, claims.jti))) return c.json(INVALID_TOKEN, 401);

  const ip = extractClientIp(c);
  const rate = await checkEmailOtpVerifyRateLimit(c.get('runtime').rateLimiter, ip, claims.userId);
  if (!rate.allowed) return rateLimited(c, rate.retryAfterSeconds);

  if (claims.loginAudience !== TOKEN_AUDIENCE.frontend) return c.json(MFA_NOT_SUPPORTED, 403);
  const loaded = await frontendPolicyFor(c, siteId);
  if (!loaded.ok) return loaded.res;
  if (!offersEmailOtp(loaded.policy)) return c.json(MFA_NOT_SUPPORTED, 403);
  // A factor enrolled after the code was sent still wins.
  if (!(await emailOtpAnswers(c, loaded.policy, claims))) return c.json(MFA_NOT_SUPPORTED, 403);

  const db = c.get('db');
  const audit = new AuditLogger({ db, siteId });
  const result = await verifyEmailOtp(cache, secondFactorOtpKey(claims.jti), parsed.data.code, jwtSecret);
  if (!result.ok || result.userId !== claims.userId) {
    await audit.write({
      event: 'mfa_verify_failed',
      actorEmail: null,
      metadata: { userId: claims.userId, method: 'email_otp' },
      requestId: c.get('requestId'),
      ip,
    });
    emitAuthEvent(c, { type: 'user.login_failed', userId: claims.userId, reason: 'invalid_credentials' });
    return c.json(INVALID_CODE, 401);
  }
  if (!(await completeMfaChallenge(cache, claims.jti))) return c.json(INVALID_TOKEN, 401);

  const [user] = await db.select().from(users).where(eq(users.id, claims.userId)).limit(1);
  if (user && !tokenPoolMatches(claims.poolId, user)) return c.json(INVALID_TOKEN, 401);
  if (!user || user.status !== 'active') {
    return c.json({ errors: [{ code: 'ACCOUNT_DISABLED', message: 'This account is not active.' }] }, 403);
  }

  const federated = await finishFederatedChallenge(c, claims, user);
  if (federated) return federated;

  const userAgent = c.req.header('user-agent') ?? null;
  const attempt: LoginAttemptDraft = {};
  const newDevice = await detectNewDevice(db, user.id, userAgent, c.req.header('accept-language') ?? '', attempt);
  const response = await completePasswordLoginSession(c, {
    user,
    siteId,
    audience: TOKEN_AUDIENCE.frontend,
    tfaVerified: true,
    amr: challengeAmr(claims, 'otp'),
    onAuthorized: async () => {
      // The emailed second-factor code came to the mailbox (#1250, item 4).
      await markEmailVerified(db, user.id, user.email);
      await recordLoginSuccess(db, {
        userId: user.id,
        email: user.email.toLowerCase(),
        ...poolClaim(accountPoolId(user)),
        ip,
        userAgent,
        attempt,
        anomalyScore: 0,
        anomalyTriggered: false,
        baselineWarmup: false,
        method: 'email_otp',
      }, { notify: { audit, requestId: c.get('requestId') } });
    },
  });
  if (response.status === 200) {
    scheduleNewDeviceNotice(c, newDevice, {
      siteId,
      userId: user.id,
      email: user.email,
      audience: TOKEN_AUDIENCE.frontend,
      ip,
      userAgent,
      countryCode: null,
    });
  }
  return response;
});

// ── Passwordless ──────────────────────────────────────────────────────────

/** The site's passwordless switch, or the response to send. */
async function passwordlessPolicy(c: Ctx): Promise<{ ok: true; policy: FrontendMfaPolicy } | { ok: false; res: Response }> {
  const loaded = await frontendPolicyFor(c);
  if (!loaded.ok) return loaded;
  if (!passwordlessEnabled(loaded.policy)) return { ok: false, res: c.json(PASSWORDLESS_DISABLED, 404) };
  return loaded;
}

/**
 * Identity pool a passwordless request reads (#1202): the site's end-user pool
 * on a pooled site (realm `frontend`, the default), the default pool elsewhere.
 */
async function requestPool(c: Ctx, realm: AuthRealm | undefined): Promise<string> {
  return (await resolveRealmPool(c.get('db'), c.get('siteId'), realm)).poolId;
}

async function findAccount(c: Ctx, email: string, poolId: string): Promise<UserRow | null> {
  return (await findUserByEmail(c.get('db'), poolId, email)) ?? null;
}

type Eligibility =
  | { ok: true; roles: string[] }
  | { ok: false; status: 403 | 423; code: string; message: string };

/**
 * May this account get a passwordless frontend session on this site? Active,
 * not locked, a member whose role has no Studio access, no second factor
 * enrolled (that account signs in with its factor, not around it), and an
 * account of this site alone.
 *
 * An account that reaches beyond the site (another site, an organization, the
 * bootstrap account: `accountReach` = `instance`) never signs in here without
 * its password. The code goes out through this site's own template and the
 * link to an origin this site's admin lists, so that admin could read either;
 * the session would then be the account's everywhere — it can link a social
 * identity, which signs in on its other sites, where `/auth/refresh` resolves
 * the Studio realm. Same rule as the password reset, whose site-delivered link
 * is only for `site` accounts.
 */
async function passwordlessEligibility(c: Ctx, user: UserRow): Promise<Eligibility> {
  if (user.status !== 'active') return { ok: false, status: 403, code: 'ACCOUNT_DISABLED', message: 'This account is not active.' };
  if (user.lockedUntil && user.lockedUntil.getTime() > Date.now()) {
    return { ok: false, status: 423, code: 'ACCOUNT_LOCKED', message: 'This account is temporarily locked.' };
  }
  const realm = await resolveTokenRealm(c, user, c.get('siteId'));
  if (!realm) {
    return { ok: false, status: 403, code: 'TENANT_ACCESS_DENIED', message: 'This account is not a member of the selected site.' };
  }
  if (realm.audience !== TOKEN_AUDIENCE.frontend) {
    return { ok: false, status: 403, code: 'PASSWORDLESS_NOT_ALLOWED', message: 'This account signs in through the Studio.' };
  }
  if ((await accountReach(systemDbFor(c), user, c.get('siteId'))) === 'instance') {
    return {
      ok: false,
      status: 403,
      code: 'PASSWORDLESS_NOT_ALLOWED',
      message: 'This account is used on more than this site. Sign in with your password.',
    };
  }
  const factors = await loadSecondFactors(c.get('db'), user.id);
  if (factors.totp || factors.passkeys > 0) {
    return {
      ok: false,
      status: 403,
      code: 'PASSWORDLESS_NOT_ALLOWED',
      message: 'This account has a second factor. Sign in with your password or passkey.',
    };
  }
  return { ok: true, roles: realm.roles };
}

/** Mint the passwordless session through the single sign-in gate. */
async function passwordlessSession(
  c: Ctx,
  user: UserRow,
  roles: string[],
  kind: 'email_otp' | 'magic_link',
): Promise<Response> {
  const db = c.get('db');
  const siteId = c.get('siteId');
  const ip = extractClientIp(c);
  const userAgent = c.req.header('user-agent') ?? null;
  const audit = new AuditLogger({ db, siteId });
  const attempt: LoginAttemptDraft = {};
  const newDevice = await detectNewDevice(db, user.id, userAgent, c.req.header('accept-language') ?? '', attempt);
  const response = await completePasswordLoginSession(c, {
    user,
    siteId,
    audience: TOKEN_AUDIENCE.frontend,
    tokenRoles: roles,
    amr: [kind === 'email_otp' ? 'email_otp' : 'email_link'],
    onAuthorized: async () => {
      // The code or link came to the mailbox (#1250, item 4).
      await markEmailVerified(db, user.id, user.email);
      await recordLoginSuccess(db, {
        userId: user.id,
        email: user.email.toLowerCase(),
        ...poolClaim(accountPoolId(user)),
        ip,
        userAgent,
        attempt,
        anomalyScore: 0,
        anomalyTriggered: false,
        baselineWarmup: false,
        method: kind,
      }, { notify: { audit, requestId: c.get('requestId') } });
    },
  });
  if (response.status === 200) {
    scheduleNewDeviceNotice(c, newDevice, {
      siteId,
      userId: user.id,
      email: user.email,
      audience: TOKEN_AUDIENCE.frontend,
      ip,
      userAgent,
      countryCode: null,
    });
  }
  return response;
}

/**
 * Shared front half of both passwordless requests: switch, per-IP budget, then
 * the account (null when nothing should be sent). The per-address budget is
 * spent silently, so a throttled address reads like an unknown one.
 */
async function passwordlessRequestTarget(
  c: Ctx,
  email: string,
  poolId: string,
  captchaAction: 'otp_request' | 'magic_link',
): Promise<{ ok: true; user: UserRow | null } | { ok: false; res: Response }> {
  const ip = extractClientIp(c);
  const siteId = c.get('siteId');
  const limiter = c.get('runtime').rateLimiter;
  // Over the per-IP budget: say so (it names no account). Over the
  // per-address one: answer like every other request, and send nothing.
  const ipRate = await checkEmailOtpSendIpRateLimit(limiter, ip);
  if (!ipRate.allowed) return { ok: false, res: rateLimited(c, ipRate.retryAfterSeconds) };
  // Bot protection (#1261), when the site turned it on: after the cheap
  // per-IP budget, before anything reads the address or the account.
  const captcha = await enforceCaptcha(c, captchaAction);
  if (!captcha.ok) return { ok: false, res: captcha.res };
  const addressKey = (await sha256Hex(`${siteId}:${normalizeEmail(email)}`)).slice(0, 32);
  const addressRate = await checkEmailOtpSendSubjectRateLimit(limiter, `login:${addressKey}`);
  if (!addressRate.allowed) return { ok: true, user: null };
  const user = await findAccount(c, email, poolId);
  if (!user) return { ok: true, user: null };
  const eligible = await passwordlessEligibility(c, user);
  return { ok: true, user: eligible.ok ? user : null };
}

frontendOtpAuthRouter.post('/otp/request', async (c) => {
  const gate = await passwordlessPolicy(c);
  if (!gate.ok) return gate.res;
  const jwtSecret = jwtSecretOf(c);
  if (!jwtSecret) return notConfigured(c);
  const parsed = await parseBody(c, PasswordlessOtpRequestSchema);
  if (!parsed.ok) return parsed.res;

  const poolId = await requestPool(c, parsed.data.realm);
  const target = await passwordlessRequestTarget(c, parsed.data.email, poolId, 'otp_request');
  if (!target.ok) return target.res;
  if (target.user) {
    const siteId = c.get('siteId');
    const key = await passwordlessOtpKey(siteId, target.user.id, poolId);
    const code = await issueEmailOtp(c.get('runtime').cache, key, jwtSecret, target.user.id);
    runDetached(c, sendLoginCodeEmail({ db: c.get('db'), siteId, env: c.env, email: target.user.email, code }));
  }
  return requested(c);
});

frontendOtpAuthRouter.post('/otp/verify', async (c) => {
  const gate = await passwordlessPolicy(c);
  if (!gate.ok) return gate.res;
  const jwtSecret = jwtSecretOf(c);
  if (!jwtSecret) return notConfigured(c);
  const parsed = await parseBody(c, PasswordlessOtpVerifySchema);
  if (!parsed.ok) return parsed.res;

  const ip = extractClientIp(c);
  const siteId = c.get('siteId');
  const addressKey = (await sha256Hex(`${siteId}:${normalizeEmail(parsed.data.email)}`)).slice(0, 32);
  const rate = await checkEmailOtpVerifyRateLimit(c.get('runtime').rateLimiter, ip, `login:${addressKey}`);
  if (!rate.allowed) return rateLimited(c, rate.retryAfterSeconds);

  const poolId = await requestPool(c, parsed.data.realm);
  const user = await findAccount(c, parsed.data.email, poolId);
  // Unknown address and wrong code answer alike.
  if (!user) return c.json(INVALID_CODE, 401);
  const key = await passwordlessOtpKey(siteId, user.id, poolId);
  const result = await verifyEmailOtp(c.get('runtime').cache, key, parsed.data.code, jwtSecret);
  if (!result.ok || result.userId !== user.id) {
    // Accounts are instance-wide: only a member's failure is this site's to log.
    if ((await passwordlessEligibility(c, user)).ok) await new AuditLogger({ db: c.get('db'), siteId }).write({
      event: 'login_failed',
      actorEmail: null,
      metadata: { userId: user.id, method: 'email_otp', reason: result.ok ? 'user_mismatch' : result.reason },
      requestId: c.get('requestId'),
      ip,
    });
    emitAuthEvent(c, { type: 'user.login_failed', userId: user.id, reason: 'invalid_credentials' });
    return c.json(INVALID_CODE, 401);
  }

  // Checked again: the account may have changed since the code was sent.
  const eligible = await passwordlessEligibility(c, user);
  if (!eligible.ok) return c.json({ errors: [{ code: eligible.code, message: eligible.message }] }, eligible.status);
  return passwordlessSession(c, user, eligible.roles, 'email_otp');
});

frontendOtpAuthRouter.post('/magic-link/request', async (c) => {
  const gate = await passwordlessPolicy(c);
  if (!gate.ok) return gate.res;
  const parsed = await parseBody(c, MagicLinkLoginRequestSchema);
  if (!parsed.ok) return parsed.res;
  // Only to the site's own frontend: never an origin the caller picks.
  if (!isFrontendOriginUrl(gate.policy, parsed.data.redirectUrl)) {
    return c.json(
      { errors: [{ code: 'REDIRECT_NOT_ALLOWED', message: 'redirectUrl must be on one of the site origins in auth.frontendMfa.' }] },
      400,
    );
  }

  const poolId = await requestPool(c, parsed.data.realm);
  const target = await passwordlessRequestTarget(c, parsed.data.email, poolId, 'magic_link');
  if (!target.ok) return target.res;
  if (target.user) {
    const siteId = c.get('siteId');
    const token = await issueLoginLink(c.get('runtime').cache, siteId, target.user.id, Date.now(), poolId);
    const link = withResultParams(parsed.data.redirectUrl, { [LOGIN_LINK_PARAM]: token });
    runDetached(c, sendLoginLinkEmail({ db: c.get('db'), siteId, env: c.env, email: target.user.email, link }));
  }
  return requested(c);
});

frontendOtpAuthRouter.post('/magic-link/verify', async (c) => {
  const gate = await passwordlessPolicy(c);
  if (!gate.ok) return gate.res;
  const parsed = await parseBody(c, MagicLinkLoginVerifySchema);
  if (!parsed.ok) return parsed.res;

  const ip = extractClientIp(c);
  const rate = await checkEmailOtpVerifyRateLimit(c.get('runtime').rateLimiter, ip);
  if (!rate.allowed) return rateLimited(c, rate.retryAfterSeconds);

  const siteId = c.get('siteId');
  const poolId = await requestPool(c, parsed.data.realm);
  const userId = await consumeLoginLink(c.get('runtime').cache, siteId, parsed.data.token, Date.now(), poolId);
  if (!userId) return c.json(MAGIC_LINK_INVALID, 401);

  const [user] = await c.get('db').select().from(users).where(eq(users.id, userId)).limit(1);
  if (!user || !tokenPoolMatches(poolId === DEFAULT_IDENTITY_POOL_ID ? undefined : poolId, user)) {
    return c.json(MAGIC_LINK_INVALID, 401);
  }
  const eligible = await passwordlessEligibility(c, user);
  if (!eligible.ok) return c.json({ errors: [{ code: eligible.code, message: eligible.message }] }, eligible.status);
  return passwordlessSession(c, user, eligible.roles, 'magic_link');
});

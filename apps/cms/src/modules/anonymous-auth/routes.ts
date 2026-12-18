/**
 * Anonymous (guest) accounts — routes.
 *
 * Public, mounted at `/api/v1/auth/anonymous` (bypassed by `withAuth`):
 *   POST /                       { captchaToken? } → frontend session of a NEW guest account
 *
 * Signed-in, mounted at `/api/v1/me/anonymous`:
 *   GET  /                       { isAnonymous, expiresAt }
 *   POST /upgrade/email          { email, password? } → 202, a code is emailed to `email`
 *   POST /upgrade/email/verify   { code }             → the SAME account, now regular; new session
 *
 * Social upgrade reuses the identity link flow (`POST /me/identities/:provider/link`
 * then `/complete`): completing a link on a guest account upgrades it in place.
 *
 * Sign-up: only when the site setting `auth.anonymous.enabled` is true;
 * rate-limited per client IP (`maxPerIpPerHour`); the deployment's
 * `beforeSignUp` auth hook runs with `method: 'anonymous'` and the client's
 * `captchaToken` (the CAPTCHA hook point) and may refuse.
 *
 * Upgrade by email: the answer to `/upgrade/email` is the same `202` whether
 * or not the address is free — when another account owns it no code is sent,
 * so the guest cannot learn that it exists, and `/verify` fails like a wrong
 * code. A password, when chosen, must pass the password policy and is hashed
 * before it is held (10 minutes, with the code) in the runtime cache.
 */

import { Hono, type Context } from 'hono';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { users } from '@lumibase/database';
import { formatSafeError } from '@lumibase/contracts/utils';
import type { AppEnv } from '../../env';
import { runDetached } from '../../lib/detached';
import { AuditLogger } from '../audit/logger';
import { noteRequestMembers } from '../account-filter/service';
import { extractClientIp } from '../login-guard/ip-extract';
import { checkIpRateLimit } from '../auth/registration-guard';
import { sendLoginCodeEmail } from '../email/login-code';
import { ensureSubscriberRole } from '../../services/auth/frontend-role';
import { emitAuthEvent } from '../../services/auth/auth-events';
import { checkSignUp, hookRefusalResponse } from '../../services/auth/auth-hooks';
import { completePasswordLoginSession } from '../../services/auth/login-session';
import { TOKEN_AUDIENCE } from '../../services/auth/token-audience';
import { accountPoolId, resolveRealmPool } from '../../services/auth/identity-pool';
import { EMAIL_OTP_TTL_SECONDS, issueEmailOtp, verifyEmailOtp } from '../../services/auth/email-otp';
import { checkNewPassword, passwordPolicyErrorBody } from '../../services/auth/password-policy';
import { hashPassword, targetPasswordPolicy } from '../../services/auth/password';
import { isPlaceholderEmail } from '../../services/auth/placeholder-email';
import { loadAnonymousPolicy } from './settings';
import { createAnonymousAccount, emailTakenByAnother, upgradeAnonymousWithEmail } from './service';
import { endGuestSessions } from './session-rotation';

export const anonymousAuthRouter = new Hono<AppEnv>();
export const anonymousMeRouter = new Hono<AppEnv>();

type Ctx = Context<AppEnv>;

const UPGRADE_START_LIMIT = { maxPerWindow: 10, windowSeconds: 3600 };

function err(c: Ctx, status: 400 | 401 | 403 | 404 | 409 | 429 | 500 | 503, code: string, message: string) {
  return c.json({ errors: [{ code, message }] }, status);
}

async function audit(c: Ctx, event: string, metadata: Record<string, unknown>, actorEmail: string | null = null) {
  await new AuditLogger({ db: c.get('db'), siteId: c.get('siteId') }).write({
    event,
    actorEmail,
    ip: extractClientIp(c) ?? null,
    userAgent: c.req.header('user-agent') ?? null,
    requestId: c.get('requestId') ?? null,
    metadata: { siteId: c.get('siteId'), ...metadata },
  });
}

function jwtSecretOf(c: Ctx): string | null {
  return c.env?.JWT_SECRET || process.env.JWT_SECRET || null;
}

const SignUpSchema = z.object({ captchaToken: z.string().max(4096).optional() }).strict();

// ── public: create a guest account ───────────────────────────────────────

anonymousAuthRouter.post('/', async (c) => {
  const db = c.get('db');
  const siteId = c.get('siteId');
  const policy = await loadAnonymousPolicy(db, siteId);
  if (!policy.enabled) return err(c, 404, 'ANONYMOUS_DISABLED', 'Guest accounts are not enabled for this site.');

  const raw = await c.req.json().catch(() => ({}));
  const parsed = SignUpSchema.safeParse(raw ?? {});
  if (!parsed.success) return err(c, 400, 'VALIDATION', 'Body may only carry captchaToken (a string).');

  const verdict = await checkIpRateLimit(c.get('runtime').cache, 'anonymous-signup', siteId, extractClientIp(c), {
    maxPerWindow: policy.maxPerIpPerHour,
    windowSeconds: 3600,
  });
  if (!verdict.allowed) {
    return c.json(
      {
        errors: [
          { code: 'RATE_LIMITED', message: 'Too many guest accounts from this network. Try again later.', retryAfterSeconds: verdict.retryAfterSeconds },
        ],
      },
      429,
    );
  }

  // CAPTCHA / bot-check hook point: the deployment's `beforeSignUp` hook
  // receives the client's token and refuses the sign-up when it is invalid.
  const refusal = await checkSignUp(c, {
    email: '',
    firstName: null,
    lastName: null,
    method: 'anonymous',
    captchaToken: parsed.data.captchaToken ?? null,
  });
  if (refusal) return hookRefusalResponse(c, refusal, 'SIGN_UP_DENIED');

  try {
    const { poolId } = await resolveRealmPool(db, siteId, 'frontend');
    const roleId = await ensureSubscriberRole(db, siteId);
    const user = await createAnonymousAccount(db, { siteId, poolId, roleId, ttlHours: policy.ttlHours });
    // A new membership: the account filter must know before the hourly sweep (#1183).
    await noteRequestMembers(c, [user.id]);
    await audit(c, 'anonymous_account_created', { userId: user.id, expiresAt: user.anonymousExpiresAt?.toISOString() ?? null });
    emitAuthEvent(c, { type: 'user.created', userId: user.id, method: 'anonymous' });
    return completePasswordLoginSession(c, { user, siteId, audience: TOKEN_AUDIENCE.frontend, amr: ['anon'] });
  } catch (e) {
    console.error('[anonymous-auth] sign-up failed', formatSafeError(e));
    return err(c, 500, 'INTERNAL', 'The guest account could not be created.');
  }
});

// ── signed-in: status and upgrade ────────────────────────────────────────

async function currentUser(c: Ctx) {
  const userId = c.get('auth')?.userId;
  if (!userId) return null;
  const [row] = await c.get('db').select().from(users).where(eq(users.id, userId)).limit(1);
  return row ?? null;
}

anonymousMeRouter.get('/', async (c) => {
  const user = await currentUser(c);
  if (!user) return err(c, 401, 'UNAUTHENTICATED', 'Sign in first.');
  return c.json({ data: { isAnonymous: user.isAnonymous, expiresAt: user.anonymousExpiresAt?.toISOString() ?? null } });
});

const pendingKey = (siteId: string, userId: string) => `anon-upgrade:${siteId}:${userId}:pending`;

/**
 * The code's cache key (and so its MAC) is bound to the ADDRESS it was sent
 * to, not only to the guest: the pending address and the code are two cache
 * entries, and two interleaved `/upgrade/email` calls could otherwise leave
 * the code sent to one address next to a pending record naming another —
 * letting a guest take an address it never received a code for.
 */
async function upgradeKey(siteId: string, userId: string, email: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(email.trim().toLowerCase()));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `anon-upgrade:${siteId}:${userId}:${hex}`;
}

interface PendingUpgrade {
  email: string;
  passwordHash: string | null;
}

const UpgradeStartSchema = z
  .object({
    email: z.string().trim().email().max(320),
    password: z.string().min(1).max(1024).optional(),
  })
  .strict();

const UpgradeVerifySchema = z.object({ code: z.string().trim().regex(/^\d{6}$/) }).strict();

anonymousMeRouter.post('/upgrade/email', async (c) => {
  const user = await currentUser(c);
  if (!user) return err(c, 401, 'UNAUTHENTICATED', 'Sign in first.');
  if (!user.isAnonymous) return err(c, 409, 'NOT_ANONYMOUS', 'This account is not a guest account.');
  const parsed = UpgradeStartSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return err(c, 400, 'VALIDATION', 'email (a valid address) is required; password is optional.');
  const email = parsed.data.email;
  if (isPlaceholderEmail(email)) return err(c, 400, 'VALIDATION', 'Use a real email address.');
  const jwtSecret = jwtSecretOf(c);
  if (!jwtSecret) return err(c, 500, 'AUTH_NOT_CONFIGURED', 'JWT_SECRET configuration missing.');

  const siteId = c.get('siteId');
  const cache = c.get('runtime').cache;
  const ip = extractClientIp(c);
  // Per guest AND per network: a code is an email sent to an arbitrary address.
  for (const key of [`user:${user.id}`, ip]) {
    const verdict = await checkIpRateLimit(cache, 'anonymous-upgrade', siteId, key, UPGRADE_START_LIMIT);
    if (!verdict.allowed) return err(c, 429, 'RATE_LIMITED', 'Too many upgrade attempts. Try again later.');
  }

  let passwordHash: string | null = null;
  if (parsed.data.password !== undefined) {
    const failure = await checkNewPassword(c, parsed.data.password, { userInputs: [email], poolId: accountPoolId(user) });
    if (failure) return c.json(passwordPolicyErrorBody(failure), 400);
    passwordHash = await hashPassword(parsed.data.password, targetPasswordPolicy(c.env as unknown as Record<string, unknown>));
  }

  const accepted = c.json({ data: { status: 'code_sent', expiresIn: EMAIL_OTP_TTL_SECONDS } }, 202);
  // Taken by another account: same answer, nothing sent (no existence leak).
  if (await emailTakenByAnother(c.get('db'), accountPoolId(user), email, user.id)) {
    await audit(c, 'anonymous_upgrade_refused', { userId: user.id, method: 'email', reason: 'email_taken' });
    await cache.delete(pendingKey(siteId, user.id));
    return accepted;
  }
  const code = await issueEmailOtp(cache, await upgradeKey(siteId, user.id, email), jwtSecret, user.id);
  const pending: PendingUpgrade = { email, passwordHash };
  await cache.set(pendingKey(siteId, user.id), JSON.stringify(pending), { ttl: EMAIL_OTP_TTL_SECONDS });
  runDetached(c, sendLoginCodeEmail({ db: c.get('db'), siteId, env: c.env, email, code, builtInOnly: false }));
  return accepted;
});

function readPending(raw: unknown): PendingUpgrade | null {
  let v: unknown = raw;
  if (typeof raw === 'string') {
    try {
      v = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!v || typeof v !== 'object') return null;
  const r = v as Record<string, unknown>;
  if (typeof r.email !== 'string') return null;
  return { email: r.email, passwordHash: typeof r.passwordHash === 'string' ? r.passwordHash : null };
}

anonymousMeRouter.post('/upgrade/email/verify', async (c) => {
  const user = await currentUser(c);
  if (!user) return err(c, 401, 'UNAUTHENTICATED', 'Sign in first.');
  if (!user.isAnonymous) return err(c, 409, 'NOT_ANONYMOUS', 'This account is not a guest account.');
  const parsed = UpgradeVerifySchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return err(c, 400, 'VALIDATION', 'code (6 digits) is required.');
  const jwtSecret = jwtSecretOf(c);
  if (!jwtSecret) return err(c, 500, 'AUTH_NOT_CONFIGURED', 'JWT_SECRET configuration missing.');

  const siteId = c.get('siteId');
  const cache = c.get('runtime').cache;
  const invalid = () => err(c, 400, 'UPGRADE_CODE_INVALID', 'This code is invalid or has expired. Request a new one.');
  const pending = readPending(await cache.get<unknown>(pendingKey(siteId, user.id)));
  if (!pending) return invalid();
  // Checked under the pending ADDRESS's key: a code sent to another address never matches.
  const result = await verifyEmailOtp(cache, await upgradeKey(siteId, user.id, pending.email), parsed.data.code, jwtSecret);
  if (!result.ok) {
    if (result.reason === 'unavailable') return err(c, 503, 'UPGRADE_UNAVAILABLE', 'The code could not be checked. Try again shortly.');
    return invalid();
  }
  if (result.userId !== user.id) return invalid();
  await cache.delete(pendingKey(siteId, user.id));

  const refused = () =>
    err(c, 409, 'UPGRADE_REFUSED', 'This guest account cannot be upgraded with these details. If you already have an account, sign in to it instead.');
  if (await emailTakenByAnother(c.get('db'), accountPoolId(user), pending.email, user.id)) return refused();
  const upgraded = await upgradeAnonymousWithEmail(c.get('db'), { userId: user.id, email: pending.email, passwordHash: pending.passwordHash });
  if (!upgraded.ok) {
    if (upgraded.reason === 'email_taken') return refused();
    return err(c, 409, 'NOT_ANONYMOUS', 'This account is not a guest account.');
  }
  await audit(
    c,
    'anonymous_account_upgraded',
    { userId: user.id, method: pending.passwordHash ? 'password' : 'email_otp' },
    upgraded.user.email,
  );
  emitAuthEvent(c, { type: 'user.verified', userId: user.id });
  // `tokenVersion` was bumped; end the guest's sessions (refresh tokens
  // included), then hand back a fresh session for the upgraded account.
  await endGuestSessions(c, user.id);
  return completePasswordLoginSession(c, {
    user: upgraded.user,
    siteId,
    audience: TOKEN_AUDIENCE.frontend,
    amr: pending.passwordHash ? ['pwd', 'email_otp'] : ['email_otp'],
  });
});

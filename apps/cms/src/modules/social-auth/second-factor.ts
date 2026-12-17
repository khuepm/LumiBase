/**
 * Second factor for social sign-in and for linking a provider.
 *
 * A social provider proves control of a mailbox / provider account: a first
 * factor, like a password. An account that has enrolled a second factor keeps
 * it, whichever first factor opened the sign-in:
 *
 *   - **Sign-in** (`/auth/social/exchange`): an account with an enrolled TOTP
 *     or passkey — or any account on a site whose `auth.frontendMfa.mode` is
 *     `required` — gets the same `mfa_required` answer the password sign-in
 *     gives (same challenge token, 5-minute TTL, single-use `jti`, same verify
 *     endpoints and rate limits). The token carries `firstFactor: 'fed'`, so
 *     the session opened after the factor reads `amr: ['fed', <factor>]`.
 *   - **Automatic link** to an existing account by a verified email: nothing is
 *     written until the factor is verified. The pending link is held in the
 *     cache under the challenge `jti` and applied by the verify endpoint.
 *   - **Linking from the account** (`/me/identities/:provider/link`): an
 *     account with a factor proves it again (step-up) at the start of the flow;
 *     `complete` refuses a flow that carries no step-up while a factor exists.
 *
 * Accounts with no factor, on sites that do not require one, are unaffected.
 */

import type { Context } from 'hono';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { AuthenticationResponseJSON } from '@simplewebauthn/server';
import { userPasskeys, type Database } from '@lumibase/database';
import { AccountDeletionPasskeySchema } from '@lumibase/contracts/schemas';
import type { AppEnv } from '../../env';
import { AuditLogger } from '../audit/logger';
import { extractClientIp } from '../login-guard/ip-extract';
import { countSitePasskeys, consumeCeremony, verifyPasskeyAssertion, beginPasskeyAuthentication, PasskeyError } from '../mfa/passkey-service';
import { loadSecondFactors } from '../mfa/tfa-state';
import { checkTotpVerifyRateLimit } from '../mfa/rate-limit';
import { TotpError, verifyUserRecoveryCode, verifyUserTotpCode } from '../mfa/totp-service';
import { resolveWebAuthnRp, webAuthnEnvFrom, type WebAuthnEnv } from '../mfa/webauthn-config';
import {
  FrontendPolicyUnavailableError,
  frontendPasskeysEnabled,
  loadFrontendMfaPolicy,
  offersEmailOtp,
  resolveFrontendRp,
  type FrontendFactorMethod,
} from '../../services/auth/frontend-mfa-settings';
import { signMfaChallengeToken, type MfaChallengeClaims } from '../../services/auth/mfa-challenge';
import { TOKEN_AUDIENCE } from '../../services/auth/token-audience';
import { accountPoolId, poolClaim } from '../../services/auth/identity-pool';
import { ensureSubscriberRole } from '../../services/auth/frontend-role';
import { SocialAuthError } from './errors';
import { drizzleIdentityRepo, type AccountRow } from './identity-service';
import type { SocialProfile, SocialProvider } from './providers';

type Ctx = Context<AppEnv>;

export type FederatedStep =
  | { action: 'issue' }
  | { action: 'challenge'; methods: FrontendFactorMethod[] }
  /** A factor is needed but none can be presented on this site. */
  | { action: 'refuse' };

const MFA_REQUIRED = 'Multi-factor authentication is required to complete login.';

async function policyOf(c: Ctx) {
  try {
    return await loadFrontendMfaPolicy(c.get('db'), c.get('siteId'));
  } catch (err) {
    if (err instanceof FrontendPolicyUnavailableError) {
      throw new SocialAuthError(
        'AUTH_POLICY_UNAVAILABLE',
        503,
        'The sign-in policy for this site could not be read. Try again shortly.',
      );
    }
    throw err;
  }
}

/**
 * What a social sign-in of `user` does next. A social session is always the
 * frontend audience, so the factors offered are the ones a frontend challenge
 * can verify: TOTP (and its recovery codes), this site's passkeys when the site
 * has frontend passkeys on, and the emailed code only as the fallback for an
 * account with nothing enrolled on a site that requires a factor.
 *
 * Stricter than the password path on purpose: an enrolled factor is asked for
 * whatever the site mode, because the provider assertion is the only other
 * proof. A factor that cannot be presented here (a Studio-only passkey) fails
 * closed with `MFA_REQUIRED` — sign in with the password instead.
 */
export async function decideFederatedSignIn(c: Ctx, user: AccountRow): Promise<FederatedStep> {
  const db = c.get('db');
  const policy = await policyOf(c);
  const factors = await loadSecondFactors(db, user.id);
  // Every passkey, staff or site-bound: an enrolled factor either way.
  const anyPasskeys = factors.passkeys;
  const sitePasskeys = frontendPasskeysEnabled(policy) ? await countSitePasskeys(db, user.id, c.get('siteId')) : 0;

  const enrolled = factors.totp || anyPasskeys > 0;
  if (!enrolled && policy.mode !== 'required') return { action: 'issue' };

  const methods: FrontendFactorMethod[] = [];
  if (factors.totp) methods.push('totp');
  if (sitePasskeys > 0) methods.push('webauthn');
  if (!enrolled && offersEmailOtp(policy)) methods.push('email_otp');
  return methods.length > 0 ? { action: 'challenge', methods } : { action: 'refuse' };
}

// ── pending automatic link ────────────────────────────────────────────────

interface PendingLink {
  siteId: string;
  userId: string;
  provider: SocialProvider;
  profile: SocialProfile;
}

const PENDING_TTL_SECONDS = 5 * 60;
const pendingKey = (siteId: string, jti: string) => `social-auth:${siteId}:pending-link:${jti}`;

/**
 * Answer a social sign-in with the password flow's `mfa_required` body. With
 * `pendingLink`, the identity is attached only once the factor is verified.
 */
export async function federatedChallengeResponse(
  c: Ctx,
  user: AccountRow,
  methods: FrontendFactorMethod[],
  pendingLink: Omit<PendingLink, 'siteId' | 'userId'> | null,
): Promise<Response> {
  const jwtSecret = c.env?.JWT_SECRET || process.env.JWT_SECRET;
  if (!jwtSecret) {
    return c.json({ errors: [{ code: 'AUTH_NOT_CONFIGURED', message: 'JWT_SECRET configuration missing.' }] }, 500);
  }
  const siteId = c.get('siteId');
  const challenge = await signMfaChallengeToken(
    {
      userId: user.id,
      siteId,
      loginAudience: TOKEN_AUDIENCE.frontend,
      firstFactor: 'fed',
      ...poolClaim(accountPoolId(user)),
    },
    jwtSecret,
  );
  if (pendingLink) {
    const record: PendingLink = { siteId, userId: user.id, ...pendingLink };
    await c.get('runtime').cache.set(pendingKey(siteId, challenge.jti), JSON.stringify(record), { ttl: PENDING_TTL_SECONDS });
  }
  return c.json({
    data: {
      status: 'mfa_required',
      challengeToken: challenge.token,
      expiresIn: challenge.expiresInSeconds,
      methods,
    },
  });
}

/** `401 MFA_REQUIRED`: same answer the password path gives with no presentable factor. */
export function federatedRefusal(c: Ctx): Response {
  return c.json({ errors: [{ code: 'MFA_REQUIRED', message: MFA_REQUIRED }] }, 401);
}

/**
 * Called by every challenge-verify endpoint once the factor is proved, before
 * the session is minted. For a `fed` challenge that held back an automatic
 * link, attach the identity now. Returns an error response, or null to go on.
 */
export async function finishFederatedChallenge(
  c: Ctx,
  claims: MfaChallengeClaims,
  user: AccountRow,
): Promise<Response | null> {
  if (claims.firstFactor !== 'fed') return null;
  const cache = c.get('runtime').cache;
  const key = pendingKey(claims.siteId, claims.jti);
  const pending = await cache.get<PendingLink>(key);
  if (!pending) return null;
  await cache.delete(key);
  if (pending.userId !== user.id || pending.siteId !== claims.siteId) return null;

  const db = c.get('db');
  const repo = drizzleIdentityRepo(db, (siteId) => ensureSubscriberRole(db, siteId), accountPoolId(user));
  const existing = await repo.findIdentity(pending.profile.issuer, pending.profile.subject);
  if (existing && existing.userId !== user.id) {
    return c.json(
      { errors: [{ code: 'IDENTITY_CONFLICT', message: 'This sign-in was linked concurrently. Try again.' }] },
      409,
    );
  }
  if (!existing) {
    if (!(await repo.insertIdentity(user.id, pending.profile))) {
      return c.json(
        { errors: [{ code: 'IDENTITY_CONFLICT', message: 'This sign-in was linked concurrently. Try again.' }] },
        409,
      );
    }
    await repo.fillMissingProfile(user.id, pending.profile);
    await new AuditLogger({ db, siteId: claims.siteId }).write({
      event: 'social_identity_linked',
      actorEmail: user.email,
      ip: extractClientIp(c) ?? null,
      userAgent: c.req.header('user-agent') ?? null,
      requestId: c.get('requestId') ?? null,
      metadata: { siteId: claims.siteId, provider: pending.provider, userId: user.id, via: 'linked', automatic: true },
    });
  }
  try {
    await repo.ensureMembership(user.id, claims.siteId);
  } catch (err) {
    if (err instanceof SocialAuthError) {
      return c.json({ errors: [{ code: err.code, message: err.message }] }, err.status);
    }
    throw err;
  }
  return null;
}

// ── step-up for linking from the account ──────────────────────────────────

function isFrontendSession(c: Ctx): boolean {
  return c.get('auth')?.raw?.aud === TOKEN_AUDIENCE.frontend;
}

/**
 * Factors the signed-in caller can prove for a link step-up: TOTP, plus the
 * passkeys the step-up ceremony can offer in this realm (this site's passkeys
 * for a frontend session on a site with them; staff passkeys otherwise).
 * `enrolled` counts every factor, so a factor that cannot be presented here
 * still blocks a link rather than being skipped.
 */
export async function linkStepUpFactors(
  c: Ctx,
  userId: string,
): Promise<{ enrolled: boolean; methods: Array<'totp' | 'webauthn'>; siteRealm: boolean }> {
  const db = c.get('db');
  const factors = await loadSecondFactors(db, userId);
  const anyPasskeys = factors.passkeys;
  let usablePasskeys = 0;
  let siteRealm = false;
  if (isFrontendSession(c)) {
    const policy = await policyOf(c);
    if (frontendPasskeysEnabled(policy)) {
      siteRealm = true;
      usablePasskeys = await countSitePasskeys(db, userId, c.get('siteId'));
    }
  }
  if (!siteRealm) {
    const [row] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(userPasskeys)
      .where(and(eq(userPasskeys.userId, userId), isNull(userPasskeys.siteId)));
    usablePasskeys = row?.n ?? 0;
  }
  const methods: Array<'totp' | 'webauthn'> = [];
  if (factors.totp) methods.push('totp');
  if (usablePasskeys > 0) methods.push('webauthn');
  return { enrolled: factors.totp || anyPasskeys > 0, methods, siteRealm };
}

export interface StepUpProof {
  code?: unknown;
  recoveryCode?: unknown;
  passkey?: unknown;
}

/**
 * Verify the step-up proof sent with `POST /me/identities/:provider/link`.
 * Returns the factor used (`null` when the account has none), or throws.
 */
export async function verifyLinkStepUp(c: Ctx, userId: string, proof: StepUpProof): Promise<string | null> {
  const { enrolled, methods } = await linkStepUpFactors(c, userId);
  if (!enrolled) return null;
  if (methods.length === 0) {
    throw new SocialAuthError(
      'STEP_UP_UNAVAILABLE',
      403,
      'Your second factor cannot be used here. Link this provider from a session where you can confirm it.',
    );
  }

  const ip = extractClientIp(c);
  const rate = await checkTotpVerifyRateLimit(c.get('runtime').rateLimiter, userId, ip);
  if (!rate.allowed) {
    throw new SocialAuthError('RATE_LIMITED', 429, 'Too many verification attempts. Try again later.');
  }

  const db = c.get('db');
  const code = typeof proof.code === 'string' && proof.code ? proof.code : null;
  const recoveryCode = typeof proof.recoveryCode === 'string' && proof.recoveryCode ? proof.recoveryCode : null;

  if (proof.passkey !== undefined && proof.passkey !== null && methods.includes('webauthn')) {
    // Same shape the account-deletion step-up takes (`{ ceremonyId, response }`).
    const parsed = AccountDeletionPasskeySchema.safeParse(proof.passkey);
    if (!parsed.success) {
      throw new SocialAuthError('VALIDATION', 400, 'passkey must be { ceremonyId, response } from a WebAuthn assertion.');
    }
    const passkey = parsed.data;
    const ceremony = await consumeCeremony(c.get('runtime').cache, passkey.ceremonyId);
    if (!ceremony || ceremony.kind !== 'stepup' || ceremony.userId !== userId || ceremony.siteId !== c.get('siteId')) {
      throw new SocialAuthError('CEREMONY_EXPIRED', 401, 'This passkey request expired. Start again.');
    }
    const result = await verifyPasskeyAssertion(db, ceremony, passkey.response as unknown as AuthenticationResponseJSON);
    if (!result.ok || result.userId !== userId) {
      throw new SocialAuthError('INVALID_PASSKEY', 401, 'Passkey verification failed.');
    }
    return 'webauthn';
  }
  if ((code || recoveryCode) && methods.includes('totp')) {
    let ok: boolean;
    try {
      ok = recoveryCode
        ? await verifyUserRecoveryCode(db, userId, recoveryCode, ip)
        : await verifyUserTotpCode(db, c.get('runtime').keys, userId, code!);
    } catch (err) {
      if (err instanceof TotpError) throw new SocialAuthError(err.code, 409, err.message);
      throw err;
    }
    if (!ok) throw new SocialAuthError('INVALID_CODE', 401, 'Invalid verification code.');
    return recoveryCode ? 'recovery_code' : 'totp';
  }
  throw Object.assign(
    new SocialAuthError('SECOND_FACTOR_REQUIRED', 401, 'Confirm with your second factor to link another sign-in method.'),
    { methods },
  );
}

/** `POST /me/identities/passkey-options`: a step-up ceremony for the link. */
export async function linkStepUpPasskeyOptions(c: Ctx, userId: string): Promise<unknown> {
  const { siteRealm } = await linkStepUpFactors(c, userId);
  const cache = c.get('runtime').cache;
  try {
    if (siteRealm) {
      const rp = resolveFrontendRp(await policyOf(c));
      if (!rp) throw new SocialAuthError('WEBAUTHN_NOT_CONFIGURED', 503, 'Passkeys are not configured for this site.');
      return await beginPasskeyAuthentication(c.get('db'), cache, {
        kind: 'stepup',
        rp,
        userId,
        siteId: c.get('siteId'),
        realm: 'frontend',
      });
    }
    const rp = resolveWebAuthnRp(
      webAuthnEnvFrom(c.env as Partial<WebAuthnEnv> | undefined),
      c.req.url,
      c.req.header('origin'),
    );
    if (!rp) throw new SocialAuthError('WEBAUTHN_NOT_CONFIGURED', 503, 'Passkeys are not available from this origin.');
    return await beginPasskeyAuthentication(c.get('db'), cache, { kind: 'stepup', rp, userId, siteId: c.get('siteId') });
  } catch (err) {
    if (err instanceof PasskeyError) throw new SocialAuthError(err.code, 409, err.message);
    throw err;
  }
}

/** Whether the account has any second factor now (checked again at `complete`). */
export async function hasEnrolledFactor(db: Database, userId: string): Promise<boolean> {
  const factors = await loadSecondFactors(db, userId);
  return factors.totp || factors.passkeys > 0;
}

/**
 * Business logic for optional per-user TOTP 2FA.
 */

import { and, eq, isNull, sql } from 'drizzle-orm';
import {
  userTotpCredentials,
  userTotpRecoveryCodes,
  users,
  type Database,
} from '@lumibase/database';
import { CounterUnavailableError, type CacheProvider, type KeyProvider } from '@lumibase/runtime';
import { hashPassword, verifyPassword } from '../../services/auth/password';
import { encryptTotpSecret, decryptTotpSecret } from '../../services/auth/totp-vault';
import {
  buildOtpAuthUri,
  generateRecoveryCode,
  generateTotpSecret,
  normalizeRecoveryCode,
  verifyTotpCode,
} from '../../services/auth/totp';
import { loadSecondFactors, syncUserTfaState } from './tfa-state';

const PENDING_SETUP_TTL = 600;
const CHALLENGE_CONSUMED_TTL = 600;

type Db = Database;

export interface TotpStatus {
  enabled: boolean;
  enrolledAt: string | null;
  recoveryCodesRemaining: number;
}

export class TotpError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'TotpError';
  }
}

function alreadyEnabled(): TotpError {
  return new TotpError('TFA_ALREADY_ENABLED', 'Two-factor authentication is already enabled.');
}

/**
 * `KeyProvider` reports a missing key by throwing a plain `Error`, which would
 * otherwise reach the global error boundary as an opaque `500` — the operator
 * sees "Internal Server Error" with no hint that `ENCRYPTION_KEY` is the
 * problem, and the user cannot tell a misconfigured deployment from a broken
 * feature. Translate it into a `TotpError` the routes can map to a real status.
 *
 * Two distinct causes, deliberately two codes:
 *
 *   - `ENCRYPTION_NOT_CONFIGURED` — no active key at all, so nobody can enroll.
 *     A deployment-level mistake; fix the env and retry.
 *   - `TFA_KEY_UNAVAILABLE` — the key that wrapped *this* seed is gone, usually
 *     because a rotation retired it. Everyone else may be fine; this user's
 *     factor is unusable until the key returns or they re-enroll.
 *
 * See `docs/en/operations/encryption-keys.md`.
 */
async function withKeyErrors<T>(
  op: () => Promise<T>,
  code: 'ENCRYPTION_NOT_CONFIGURED' | 'TFA_KEY_UNAVAILABLE',
  message: string,
): Promise<T> {
  try {
    return await op();
  } catch (err) {
    if (err instanceof TotpError) throw err;
    if (err instanceof Error && /no encryption key configured/i.test(err.message)) {
      throw new TotpError(code, message);
    }
    throw err;
  }
}

export async function getTotpStatus(db: Db, userId: string): Promise<TotpStatus> {
  const cred = await loadCredential(db, userId);
  if (!cred?.verifiedAt) {
    return { enabled: false, enrolledAt: null, recoveryCodesRemaining: 0 };
  }
  const [countRow] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(userTotpRecoveryCodes)
    .where(and(eq(userTotpRecoveryCodes.userId, userId), isNull(userTotpRecoveryCodes.usedAt)));
  return {
    enabled: true,
    enrolledAt: cred.verifiedAt.toISOString(),
    recoveryCodesRemaining: countRow?.count ?? 0,
  };
}

export async function isUserTotpEnabled(db: Db, userId: string): Promise<boolean> {
  const cred = await loadCredential(db, userId);
  return !!cred?.verifiedAt;
}

export async function beginTotpSetup(
  db: Db,
  cache: CacheProvider,
  keys: KeyProvider,
  userId: string,
  email: string,
  issuer: string,
): Promise<{ secret: string; otpauthUrl: string }> {
  const existing = await loadCredential(db, userId);
  if (existing?.verifiedAt) {
    throw alreadyEnabled();
  }

  const secret = generateTotpSecret();
  const encrypted = await withKeyErrors(
    () => encryptTotpSecret(keys, userId, secret),
    'ENCRYPTION_NOT_CONFIGURED',
    'Two-factor enrollment requires ENCRYPTION_KEY to be configured on this deployment.',
  );
  await cache.set(
    pendingSetupKey(userId),
    JSON.stringify({ secretEnc: encrypted.ciphertext, secretKeyId: encrypted.keyId }),
    { ttl: PENDING_SETUP_TTL },
  );

  return {
    secret,
    otpauthUrl: buildOtpAuthUri({ issuer, accountName: email, secret }),
  };
}

export async function confirmTotpSetup(
  db: Db,
  cache: CacheProvider,
  keys: KeyProvider,
  userId: string,
  secret: string,
  code: string,
): Promise<{ recoveryCodes: string[] }> {
  // `CacheProvider.set` takes an already-serialized string, but `get` returns
  // the value JSON-parsed — so this is the pending record itself, not a string.
  const pending = await cache.get<{ secretEnc: string; secretKeyId: string }>(
    pendingSetupKey(userId),
  );
  if (!pending) {
    // A retry after a lost response finds the setup consumed: say it worked
    // rather than claiming it expired (#1191).
    if (await isUserTotpEnabled(db, userId)) throw alreadyEnabled();
    throw new TotpError('SETUP_EXPIRED', 'Setup session expired. Start again from Settings.');
  }

  // Only the latest setup is stored. Without this check, confirming with the
  // secret of an earlier one (another tab) would pass the code check yet save
  // the other secret, locking the user out at the next sign-in (#1191).
  const pendingSecret = await withKeyErrors(
    () => decryptTotpSecret(keys, userId, pending.secretEnc),
    'TFA_KEY_UNAVAILABLE',
    `The encryption key that protects this setup (${pending.secretKeyId}) is not configured.`,
  );
  if (pendingSecret !== secret) {
    throw new TotpError(
      'SETUP_SUPERSEDED',
      'Setup was started again somewhere else, so this secret is no longer valid. Start again.',
    );
  }

  const verify = await verifyTotpCode(pendingSecret, code);
  if (!verify.valid) {
    throw new TotpError('INVALID_CODE', 'Invalid verification code.');
  }

  const codes = await mintRecoveryCodes(8);
  const now = new Date();

  await db.transaction(async (tx) => {
    const enrolled = await tx
      .insert(userTotpCredentials)
      .values({
        userId,
        secretCiphertext: pending.secretEnc,
        secretKeyId: pending.secretKeyId,
        lastUsedStep: verify.step ?? null,
        enrolledAt: now,
        verifiedAt: now,
        lastUsedAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: userTotpCredentials.userId,
        set: {
          secretCiphertext: pending.secretEnc,
          secretKeyId: pending.secretKeyId,
          lastUsedStep: verify.step ?? null,
          enrolledAt: now,
          verifiedAt: now,
          lastUsedAt: now,
          updatedAt: now,
        },
        setWhere: isNull(userTotpCredentials.verifiedAt),
      })
      .returning({ userId: userTotpCredentials.userId });
    // A concurrent confirm won. Replacing its recovery codes here would kill
    // the set that request is about to show (#1191).
    if (enrolled.length === 0) throw alreadyEnabled();

    await tx.delete(userTotpRecoveryCodes).where(eq(userTotpRecoveryCodes.userId, userId));
    await tx
      .insert(userTotpRecoveryCodes)
      .values(codes.map((item) => ({ userId, codeHash: item.hash })));
  });
  // `users.tfa` covers every method (TOTP + passkeys, #735), so it is
  // recomputed from the factor tables rather than overwritten with TOTP-only state.
  await syncUserTfaState(db, userId);

  await cache.delete(pendingSetupKey(userId));
  return { recoveryCodes: codes.map((c) => c.plain) };
}

export async function verifyUserTotpCode(
  db: Db,
  keys: KeyProvider,
  userId: string,
  code: string,
): Promise<boolean> {
  const cred = await loadCredential(db, userId);
  if (!cred?.verifiedAt) return false;

  const secret = await withKeyErrors(
    () => decryptTotpSecret(keys, userId, cred.secretCiphertext),
    'TFA_KEY_UNAVAILABLE',
    `The encryption key that protects this enrollment (${cred.secretKeyId}) is not configured, so authenticator codes cannot be checked. Use a recovery code.`,
  );
  const result = await verifyTotpCode(secret, code, {
    digits: cred.digits,
    period: cred.periodSeconds,
    lastUsedStep: cred.lastUsedStep,
  });
  if (!result.valid || result.step == null) return false;

  await db
    .update(userTotpCredentials)
    .set({
      lastUsedStep: result.step,
      lastUsedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(userTotpCredentials.userId, userId));
  return true;
}

export async function verifyUserRecoveryCode(
  db: Db,
  userId: string,
  recoveryCode: string,
  ip: string,
): Promise<boolean> {
  const normalized = normalizeRecoveryCode(recoveryCode);
  const rows = await db
    .select()
    .from(userTotpRecoveryCodes)
    .where(and(eq(userTotpRecoveryCodes.userId, userId), isNull(userTotpRecoveryCodes.usedAt)));

  for (const row of rows) {
    const ok = await verifyPassword(normalized, row.codeHash);
    if (!ok) continue;

    const now = new Date();
    const updated = await db
      .update(userTotpRecoveryCodes)
      .set({ usedAt: now, usedFromIp: ip })
      .where(and(eq(userTotpRecoveryCodes.id, row.id), isNull(userTotpRecoveryCodes.usedAt)))
      .returning({ id: userTotpRecoveryCodes.id });
    if (updated.length === 0) return false;

    await syncUserTfaState(db, userId);
    return true;
  }
  return false;
}

export async function disableUserTotp(db: Db, userId: string): Promise<void> {
  // Recovery codes are shared with passkeys (#735): they go only when no
  // other second factor is left, or a passkey-only user would be stranded.
  const factors = await loadSecondFactors(db, userId);
  await db.transaction(async (tx) => {
    if (factors.passkeys === 0) {
      await tx.delete(userTotpRecoveryCodes).where(eq(userTotpRecoveryCodes.userId, userId));
    }
    await tx.delete(userTotpCredentials).where(eq(userTotpCredentials.userId, userId));
  });
  await syncUserTfaState(db, userId);
}

export async function regenerateRecoveryCodes(db: Db, userId: string): Promise<string[]> {
  const cred = await loadCredential(db, userId);
  if (!cred?.verifiedAt) {
    throw new TotpError('TFA_NOT_ENABLED', 'Two-factor authentication is not enabled.');
  }
  return replaceRecoveryCodes(db, userId);
}

/**
 * Replace the user's recovery codes without checking which factor they hold.
 * Callers gate it: TOTP regeneration on a live code, passkey regeneration on a
 * passkey-verified session (#735).
 */
export async function replaceRecoveryCodes(db: Db, userId: string): Promise<string[]> {
  const codes = await mintRecoveryCodes(8);
  await db.transaction(async (tx) => {
    await tx.delete(userTotpRecoveryCodes).where(eq(userTotpRecoveryCodes.userId, userId));
    await tx
      .insert(userTotpRecoveryCodes)
      .values(codes.map((item) => ({ userId, codeHash: item.hash })));
  });
  await syncUserTfaState(db, userId);
  return codes.map((c) => c.plain);
}

export async function consumeMfaChallengeJti(cache: CacheProvider, jti: string): Promise<boolean> {
  const key = challengeConsumedKey(jti);
  const existing = await cache.get(key);
  if (existing) return false;
  await cache.set(key, '1', { ttl: CHALLENGE_CONSUMED_TTL });
  return true;
}

/**
 * Second-factor attempts one MFA challenge (one password leg) allows (#1250,
 * item 10). A wrong code no longer spends the challenge; the fifth wrong one
 * does. The per-user and per-IP verify rate limits still apply on top.
 */
export const MFA_CHALLENGE_MAX_ATTEMPTS = 5;

/**
 * Take one second-factor attempt of challenge `jti`. `false` once the
 * challenge was completed or its attempts are used up: the client must sign
 * in again. Counts atomically (`increment`). A deployment with no counter
 * ({@link CounterUnavailableError}) falls back to the single-use rule
 * ({@link consumeMfaChallengeJti}); a counter that fails refuses the attempt.
 */
export async function takeMfaChallengeAttempt(
  cache: CacheProvider,
  jti: string,
  maxAttempts: number = MFA_CHALLENGE_MAX_ATTEMPTS,
): Promise<boolean> {
  if (await cache.get(challengeConsumedKey(jti))) return false;
  let attempt: number;
  try {
    attempt = await cache.increment(challengeAttemptsKey(jti), 1, { ttl: CHALLENGE_CONSUMED_TTL });
  } catch (err) {
    // No counter on this deployment (Workers without the counter Durable
    // Object): one attempt per challenge, as before #1250.
    if (isCounterUnavailable(err)) return consumeMfaChallengeJti(cache, jti);
    // The counter exists but failed (Redis down or reconnecting). Its get/set
    // fail the same way and are swallowed — a miss and a no-op — so the
    // single-use rule would let every attempt through. Refuse instead.
    return false;
  }
  if (attempt > maxAttempts) {
    await cache.set(challengeConsumedKey(jti), '1', { ttl: CHALLENGE_CONSUMED_TTL });
    return false;
  }
  return true;
}

/**
 * Spend challenge `jti` once its second factor verified: exactly one caller
 * wins, so two right codes sent together open one session, not two. Call it
 * after the factor is checked and before the session is issued.
 */
export async function completeMfaChallenge(cache: CacheProvider, jti: string): Promise<boolean> {
  let claims: number;
  try {
    claims = await cache.increment(challengeClaimKey(jti), 1, { ttl: CHALLENGE_CONSUMED_TTL });
  } catch (err) {
    // No counter on this deployment: the attempt was already single-use
    // (`takeMfaChallengeAttempt` fell back the same way).
    if (isCounterUnavailable(err)) {
      await cache.set(challengeConsumedKey(jti), '1', { ttl: CHALLENGE_CONSUMED_TTL });
      return true;
    }
    // The counter failed: no claim can be proven, so no session.
    return false;
  }
  await cache.set(challengeConsumedKey(jti), '1', { ttl: CHALLENGE_CONSUMED_TTL });
  return claims === 1;
}

export async function verifyStepUpPassword(db: Db, userId: string, password: string): Promise<boolean> {
  const [user] = await db
    .select({ passwordHash: users.passwordHash })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!user?.passwordHash) return false;
  return verifyPassword(password, user.passwordHash);
}

async function loadCredential(db: Db, userId: string) {
  const [row] = await db
    .select()
    .from(userTotpCredentials)
    .where(eq(userTotpCredentials.userId, userId))
    .limit(1);
  return row ?? null;
}

async function mintRecoveryCodes(count: number): Promise<Array<{ plain: string; hash: string }>> {
  const out: Array<{ plain: string; hash: string }> = [];
  for (let i = 0; i < count; i++) {
    const plain = generateRecoveryCode();
    const hash = await hashPassword(normalizeRecoveryCode(plain));
    out.push({ plain, hash });
  }
  return out;
}

function pendingSetupKey(userId: string): string {
  return `totp-pending:${userId}`;
}

function challengeConsumedKey(jti: string): string {
  return `mfa-challenge:${jti}`;
}

function isCounterUnavailable(err: unknown): boolean {
  return err instanceof CounterUnavailableError || (err instanceof Error && err.name === 'CounterUnavailableError');
}

function challengeAttemptsKey(jti: string): string {
  return `mfa-challenge:${jti}:attempts`;
}

function challengeClaimKey(jti: string): string {
  return `mfa-challenge:${jti}:claimed`;
}

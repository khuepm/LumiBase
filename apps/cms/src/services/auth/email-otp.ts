/**
 * Emailed one-time codes (#145): the `email_otp` second factor of a frontend
 * login, and the passwordless frontend sign-in code.
 *
 * Stored in `runtime.cache` (no table), never in clear:
 *
 *   - the record holds an HMAC-SHA256 of the code keyed with `JWT_SECRET`, so
 *     a cache dump alone does not reveal it;
 *   - it lives {@link EMAIL_OTP_TTL_SECONDS} (10 minutes) and its own
 *     `expiresAt` is checked too, for a backend that keeps keys longer;
 *   - every check spends one of {@link EMAIL_OTP_MAX_ATTEMPTS} attempts through
 *     an atomic `increment`, so parallel guesses cannot share one count; the
 *     last failed attempt deletes the code;
 *   - a right code is claimed once (atomic claim, then delete), so two
 *     requests carrying it cannot both sign in.
 *
 * Issuing a new code for the same key replaces the old one and resets its
 * attempts; the send endpoints are rate limited per user and per IP, which
 * bounds the guesses an attacker gets per address.
 */
import type { CacheProvider } from '@lumibase/runtime';

export const EMAIL_OTP_TTL_SECONDS = 10 * 60;
export const EMAIL_OTP_MAX_ATTEMPTS = 5;
export const EMAIL_OTP_LENGTH = 6;

interface EmailOtpRecord {
  mac: string;
  expiresAt: number;
  userId: string;
}

export type EmailOtpResult =
  | { ok: true; userId: string }
  | { ok: false; reason: 'missing' | 'expired' | 'invalid' | 'locked' | 'unavailable' };

/** Six uniformly random digits (rejection sampling, no modulo bias). */
export function generateEmailOtp(): string {
  const limit = 4_294_000_000; // largest multiple of 10^6 below 2^32
  const buf = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(buf);
    const n = buf[0]!;
    if (n < limit) return String(n % 1_000_000).padStart(EMAIL_OTP_LENGTH, '0');
  }
}

function hex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function macOf(secret: string, key: string, code: string): Promise<string> {
  const k = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return hex(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(`${key}\u0000${code}`)));
}

async function sha256Hex(value: string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Second factor: one code per login challenge (`jti`). */
export function secondFactorOtpKey(jti: string): string {
  return `email-otp:mfa:${jti}`;
}

/**
 * Passwordless: one code per site, identity pool and address (the address is
 * hashed). The default pool keeps the pre-#1202 key; another pool's code lives
 * under its own key, so a code issued for one population never verifies an
 * account of another (#1202).
 */
export async function passwordlessOtpKey(siteId: string, emailLower: string, poolId = '__default__'): Promise<string> {
  const scope = poolId === '__default__' ? `${siteId}:${emailLower}` : `${siteId}:${poolId}:${emailLower}`;
  return `email-otp:login:${siteId}:${(await sha256Hex(scope)).slice(0, 40)}`;
}

const attemptsKey = (key: string) => `${key}:attempts`;
const claimKey = (key: string) => `${key}:claimed`;

function readRecord(raw: unknown): EmailOtpRecord | null {
  let value: unknown = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object') return null;
  const r = value as Record<string, unknown>;
  if (typeof r.mac !== 'string' || typeof r.expiresAt !== 'number' || typeof r.userId !== 'string') return null;
  return { mac: r.mac, expiresAt: r.expiresAt, userId: r.userId };
}

/** Store a fresh code under `key` for `userId` and return it (to be emailed). */
export async function issueEmailOtp(
  cache: CacheProvider,
  key: string,
  secret: string,
  userId: string,
  now = Date.now(),
): Promise<string> {
  const code = generateEmailOtp();
  const record: EmailOtpRecord = {
    mac: await macOf(secret, key, code),
    expiresAt: now + EMAIL_OTP_TTL_SECONDS * 1000,
    userId,
  };
  await cache.delete(attemptsKey(key));
  await cache.delete(claimKey(key));
  await cache.set(key, JSON.stringify(record), { ttl: EMAIL_OTP_TTL_SECONDS });
  return code;
}

/**
 * Check `code` against the record under `key`. Spends an attempt whatever the
 * outcome; a right code is single use. Fails closed when the cache cannot count.
 */
export async function verifyEmailOtp(
  cache: CacheProvider,
  key: string,
  code: string,
  secret: string,
  now = Date.now(),
): Promise<EmailOtpResult> {
  const record = readRecord(await cache.get<unknown>(key));
  if (!record) return { ok: false, reason: 'missing' };
  if (record.expiresAt <= now) {
    await cache.delete(key);
    return { ok: false, reason: 'expired' };
  }
  let attempt: number;
  try {
    attempt = await cache.increment(attemptsKey(key), 1, { ttl: EMAIL_OTP_TTL_SECONDS });
  } catch {
    return { ok: false, reason: 'unavailable' };
  }
  if (attempt > EMAIL_OTP_MAX_ATTEMPTS) {
    await cache.delete(key);
    return { ok: false, reason: 'locked' };
  }
  const expected = await macOf(secret, key, code.trim());
  if (!constantTimeEqual(expected, record.mac)) {
    if (attempt >= EMAIL_OTP_MAX_ATTEMPTS) await cache.delete(key);
    return { ok: false, reason: 'invalid' };
  }
  let claims: number;
  try {
    claims = await cache.increment(claimKey(key), 1, { ttl: EMAIL_OTP_TTL_SECONDS });
  } catch {
    return { ok: false, reason: 'unavailable' };
  }
  await cache.delete(key);
  if (claims !== 1) return { ok: false, reason: 'missing' };
  return { ok: true, userId: record.userId };
}

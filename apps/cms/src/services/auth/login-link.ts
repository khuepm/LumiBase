/**
 * One-time sign-in links for the frontend realm (#145).
 *
 * The link carries 32 random bytes; the cache keeps only their SHA-256 (so a
 * cache dump cannot be replayed as links), bound to the site and the user, for
 * {@link LOGIN_LINK_TTL_SECONDS}. Redeeming claims the token once (atomic
 * `increment`, then delete), so two requests with one link mint one session.
 *
 * Unlike the Members Portal magic link (`modules/members/portal.ts`) this one
 * never creates an account or a member: it signs an existing, active member of
 * the site in, nothing else.
 */
import type { CacheProvider } from '@lumibase/runtime';

export const LOGIN_LINK_TTL_SECONDS = 15 * 60;
export const LOGIN_LINK_PARAM = 'token';

interface LoginLinkRecord {
  userId: string;
  siteId: string;
  expiresAt: number;
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return toBase64Url(new Uint8Array(digest));
}

const recordKey = (siteId: string, hash: string) => `auth-login-link:${siteId}:${hash}`;
const claimKey = (siteId: string, hash: string) => `auth-login-link-used:${siteId}:${hash}`;

/** Mint a link token for `userId` on `siteId`; returns the raw token. */
export async function issueLoginLink(
  cache: CacheProvider,
  siteId: string,
  userId: string,
  now = Date.now(),
): Promise<string> {
  const token = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const record: LoginLinkRecord = { userId, siteId, expiresAt: now + LOGIN_LINK_TTL_SECONDS * 1000 };
  await cache.set(recordKey(siteId, await hashToken(token)), JSON.stringify(record), { ttl: LOGIN_LINK_TTL_SECONDS });
  return token;
}

/**
 * Redeem a link token on `siteId`, at most once. Returns the user id, or null
 * for an unknown, expired, already used or other-site token. Fails closed when
 * the cache cannot count.
 */
export async function consumeLoginLink(
  cache: CacheProvider,
  siteId: string,
  token: string,
  now = Date.now(),
): Promise<string | null> {
  if (!token || token.length > 200) return null;
  const hash = await hashToken(token);
  const raw = await cache.get<unknown>(recordKey(siteId, hash));
  let value: unknown = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object') return null;
  const record = value as Partial<LoginLinkRecord>;
  let claims: number;
  try {
    claims = await cache.increment(claimKey(siteId, hash), 1, { ttl: LOGIN_LINK_TTL_SECONDS });
  } catch {
    return null;
  }
  await cache.delete(recordKey(siteId, hash));
  if (claims !== 1) return null;
  if (record.siteId !== siteId || typeof record.userId !== 'string') return null;
  if (typeof record.expiresAt !== 'number' || record.expiresAt <= now) return null;
  return record.userId;
}

import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { SignJWT } from 'jose';
import type { Database } from '@lumibase/database';
import type { AppEnv } from '../../../env';
import { withAuth } from '../../../middleware/auth';
import { assertSettingWritable, SettingWriteError } from '../../../services/settings-write-guard';
import { isAnonymousRestrictedPath, withAnonymousAccountGuard } from '../guard';
import { ANONYMOUS_OFF, parseAnonymousSetting, validateAnonymousSetting } from '../settings';

/**
 * Guest accounts: the opt-in setting, `withAuth` reading the guest flag and
 * lifetime from the user ROW (never from the token), and the guard that keeps
 * guests away from sensitive actions.
 */

const SECRET = 'anon-guard-test-secret';

async function frontendToken(userId: string) {
  return new SignJWT({ userId, email: 'anon-x@no-email.lumibase.invalid', roles: ['subscriber'], siteId: 'site-a' })
    .setProtectedHeader({ alg: 'HS256' })
    .setAudience('frontend')
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(new TextEncoder().encode(SECRET));
}

function selectOnlyDb(rows: unknown[][]): Database {
  const queue = [...rows];
  const fluent = { from: () => fluent, where: () => fluent, limit: () => Promise.resolve(queue.shift() ?? []) };
  return { select: () => fluent } as unknown as Database;
}

function app(userRow: Record<string, unknown>) {
  const a = new Hono<AppEnv>();
  a.use('*', async (c, next) => {
    c.set('db', selectOnlyDb([[userRow], [{ roleId: 'subscriber' }]]));
    c.set('siteId', 'site-a');
    await next();
  });
  a.use('*', withAuth());
  a.use('*', withAnonymousAccountGuard());
  a.all('*', (c) => c.json({ data: { anonymous: c.get('auth')?.isAnonymousAccount ?? false } }));
  return a;
}

async function call(a: Hono<AppEnv>, path: string, method = 'GET') {
  const token = await frontendToken('u-anon');
  return a.request(path, { method, headers: { Authorization: `Bearer ${token}` } }, { JWT_SECRET: SECRET });
}

const guestRow = (over: Record<string, unknown> = {}) => ({
  id: 'u-anon',
  status: 'active',
  isBootstrap: false,
  tokenVersion: 0,
  isAnonymous: true,
  anonymousExpiresAt: new Date(Date.now() + 3600_000),
  ...over,
});

describe('withAuth + guest guard', () => {
  it('marks a guest principal from the user row and lets it read content', async () => {
    const res = await call(app(guestRow()), '/api/v1/items/posts');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { anonymous: true } });
  });

  it.each([
    ['POST', '/api/v1/me/change-password'],
    ['POST', '/api/v1/me/tfa/setup'],
    ['POST', '/api/v1/me/passkeys/registration-options'],
    ['POST', '/api/v1/me/passkey-options'],
    ['GET', '/api/v1/me/data-export'],
    ['POST', '/api/v1/api-keys'],
  ])('refuses a guest: %s %s', async (method, path) => {
    const res = await call(app(guestRow()), path, method);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { errors: Array<{ code: string }> }).errors[0]!.code).toBe('ANONYMOUS_ACCOUNT_RESTRICTED');
  });

  it('organizations stay out of reach (already refused to frontend tokens; the guard is a second wall)', async () => {
    expect((await call(app(guestRow()), '/api/v1/orgs', 'POST')).status).toBe(403);
    expect(isAnonymousRestrictedPath('/api/v1/orgs/o1/sites')).toBe(true);
  });

  it('lets a guest reach its upgrade and identity-link endpoints', async () => {
    for (const path of ['/api/v1/me/anonymous/upgrade/email', '/api/v1/me/identities/google/link', '/api/v1/me/identities/complete']) {
      expect((await call(app(guestRow()), path, 'POST')).status).toBe(200);
    }
  });

  it('the restriction lifts as soon as the row is no longer a guest (same token)', async () => {
    const res = await call(app(guestRow({ isAnonymous: false, anonymousExpiresAt: null })), '/api/v1/me/change-password', 'POST');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { anonymous: false } });
  });

  it('a guest past its lifetime is signed out before the cleanup job runs', async () => {
    const res = await call(app(guestRow({ anonymousExpiresAt: new Date(Date.now() - 1000) })), '/api/v1/items/posts');
    expect(res.status).toBe(401);
  });

  it('matches whole path segments only', () => {
    expect(isAnonymousRestrictedPath('/api/v1/api-keys')).toBe(true);
    expect(isAnonymousRestrictedPath('/api/v1/api-keys/k1')).toBe(true);
    expect(isAnonymousRestrictedPath('/api/v1/api-keysmith')).toBe(false);
    expect(isAnonymousRestrictedPath('/api/v1/me/anonymous')).toBe(false);
  });
});

describe('auth.anonymous setting', () => {
  it('is opt-in: absent or invalid reads as disabled', () => {
    expect(parseAnonymousSetting(undefined)).toEqual(ANONYMOUS_OFF);
    expect(parseAnonymousSetting({ enabled: 'yes' })).toEqual(ANONYMOUS_OFF);
    expect(parseAnonymousSetting({ enabled: true, ttlHours: 0 })).toEqual(ANONYMOUS_OFF);
    expect(parseAnonymousSetting({ enabled: true })).toEqual({ enabled: true, ttlHours: 168, maxPerIpPerHour: 10 });
  });

  it('is validated strictly on write through the settings store', () => {
    expect(validateAnonymousSetting({ enabled: true, ttlHours: 24, maxPerIpPerHour: 3 }).ok).toBe(true);
    for (const bad of [{ enabled: true, extra: 1 }, { enabled: true, ttlHours: 5000 }, { enabled: true, maxPerIpPerHour: 0 }, []]) {
      expect(() => assertSettingWritable('auth.anonymous', bad)).toThrow(SettingWriteError);
    }
    expect(() => assertSettingWritable('auth.anonymous', { enabled: false })).not.toThrow();
  });
});

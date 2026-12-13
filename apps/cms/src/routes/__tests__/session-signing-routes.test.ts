import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { decodeProtectedHeader } from 'jose';
import { users, type Database } from '@lumibase/database';
import { EnvSigningKeyProvider } from '@lumibase/runtime';
import type { AppEnv, AuthPrincipal } from '../../env';

/**
 * Every route that hands out a session signs through `session-token.ts`, and an
 * unusable signing key is refused BEFORE a refresh token is spent or created:
 * failing afterwards would sign the user out over an operator's typo.
 */

const h = vi.hoisted(() => ({ rotate: vi.fn(), issue: vi.fn(), stepUp: vi.fn() }));

vi.mock('../../services/auth/refresh-token', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/auth/refresh-token')>();
  return { ...actual, rotateRefreshToken: h.rotate, issueRefreshToken: h.issue, stepUpSessionFamily: h.stepUp };
});

const { authRouter } = await import('../auth');
const { completePasswordLoginSession, upgradeSessionAfterFirstFactor } = await import(
  '../../services/auth/login-session'
);
const { verifySessionToken } = await import('../../services/auth/session-token');

const JWT_SECRET = 'test-secret-for-session-signing-0123456789';
const key = JSON.stringify(
  generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' }),
);
const GOOD = new EnvSigningKeyProvider({ TOKEN_SIGNING_KEY_k1: key, TOKEN_SIGNING_ACTIVE_KEY_ID: 'k1' });
const BROKEN = new EnvSigningKeyProvider({ TOKEN_SIGNING_ACTIVE_KEY_ID: 'k1' });

const user = { id: 'usr_1', email: 'a@example.test', status: 'active', isBootstrap: true, tokenVersion: 2 };
const db = {
  select: () => ({
    from: (table: unknown) => ({
      where: () => ({ limit: () => Promise.resolve(table === users ? [user] : []) }),
    }),
  }),
} as unknown as Database;

function request(path: string, signingKeys: EnvSigningKeyProvider) {
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.set('db', db);
    c.set('siteId', 'site-a');
    c.set('runtime', { cache: {}, signingKeys } as never);
    await next();
  });
  app.route('/auth', authRouter);
  // The shared path of TOTP, passkey, social and portal sign-in.
  app.post('/second-factor', (c) =>
    completePasswordLoginSession(c, {
      user: user as never, siteId: 'site-a', audience: 'studio', tfaVerified: true, amr: ['pwd', 'totp'],
    }),
  );
  app.post('/upgrade', async (c) => {
    const auth = { type: 'user', userId: 'usr_1', roles: ['admin'], raw: { sid: 'fam_1', siteId: 'site-a' } };
    return c.json({ data: await upgradeSessionAfterFirstFactor(c, auth as unknown as AuthPrincipal, 'totp') });
  });
  return app.request(
    path,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ refreshToken: 'rt_1' }) },
    { JWT_SECRET } as never,
  );
}

beforeEach(() => {
  const expiresAt = new Date(Date.now() + 60_000);
  h.rotate.mockReset().mockResolvedValue({
    ok: true, userId: 'usr_1', audience: 'studio', token: 'rt_2', expiresAt, familyId: 'fam_1', amr: null,
  });
  h.issue.mockReset().mockResolvedValue({ token: 'rt_2', expiresAt });
  h.stepUp.mockReset().mockResolvedValue({ token: 'rt_2', expiresAt, audience: 'studio', amr: ['pwd', 'totp'] });
});

describe('routes that hand out a session', () => {
  it.each(['/auth/refresh', '/second-factor', '/upgrade'])('%s signs with the active key', async (path) => {
    const res = await request(path, GOOD);
    expect(res.status).toBe(200);
    const { token } = ((await res.json()) as { data: { token: string } }).data;
    expect(decodeProtectedHeader(token)).toMatchObject({ alg: 'ES256', kid: 'k1' });
    await expect(verifySessionToken(token, { secret: JWT_SECRET, signingKeys: GOOD })).resolves.toMatchObject({
      userId: 'usr_1',
      siteId: 'site-a',
    });
  });

  it.each(['/auth/login', '/auth/refresh', '/second-factor', '/upgrade'])(
    '%s touches no refresh token when the active key is unusable',
    async (path) => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      const res = await request(path, BROKEN);
      if (path === '/upgrade') expect(await res.json()).toEqual({ data: null });
      else expect(res.status).toBe(500);
      expect(h.rotate).not.toHaveBeenCalled();
      expect(h.issue).not.toHaveBeenCalled();
      expect(h.stepUp).not.toHaveBeenCalled();
      log.mockRestore();
    },
  );

  it('leaves no second session signer behind', () => {
    for (const file of ['routes/auth.ts', 'services/auth/login-session.ts']) {
      expect(readFileSync(resolve(__dirname, '../..', file), 'utf8')).not.toMatch(/SignJWT/);
    }
  });
});

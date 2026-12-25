import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { decodeJwt } from 'jose';
import { refreshTokens, users, type Database } from '@lumibase/database';
import { CUSTOM_CLAIMS_MAX_BYTES, RESERVED_TOKEN_CLAIMS, type AuthHooks } from '@lumibase/contracts/platform';
import type { RuntimeContext } from '@lumibase/runtime';
import type { AppEnv } from '../../../env';
import { registerPlatformSeams, resetPlatformSeamsForTests } from '../../../platform/registry';
import { authorizeSession, checkSignUp, customClaimsFor, hookRefusalResponse, sanitizeCustomClaims } from '../auth-hooks';
import { completePasswordLoginSession } from '../login-session';

const events = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock('../auth-events', () => ({ emitAuthEvent: (_c: unknown, event: Record<string, unknown>) => void events.push(event) }));

const SECRET = 'auth-hooks-unit-signing-secret-0123456789';
const USER = { id: 'usr_1', email: 'ann@corp.test', isBootstrap: false, tokenVersion: 3, status: 'active' };

function fakeDb(inserted: unknown[] = []): Database {
  const rows = (table: unknown) => (table === users ? [USER] : []);
  return {
    select: () => ({ from: (t: unknown) => ({ where: () => ({ limit: async () => rows(t) }) }) }),
    insert: (t: unknown) => ({
      values: (v: Record<string, unknown>) => {
        if (t === refreshTokens) inserted.push(v);
        return { returning: async () => [{ id: 'rt', ...v }] };
      },
    }),
  } as unknown as Database;
}

/** Run `fn` inside a request, so the hooks get a real context. */
async function request(fn: (c: Parameters<typeof checkSignUp>[0]) => Promise<Response>, db = fakeDb()) {
  const app = new Hono<AppEnv>();
  app.post('/', async (c) => {
    c.set('db', db);
    c.set('siteId', 'site-a');
    c.set('runtime', {} as RuntimeContext);
    return fn(c);
  });
  return app.request('/', { method: 'POST' }, { JWT_SECRET: SECRET } as AppEnv['Bindings']);
}

const register = (authHooks: AuthHooks<RuntimeContext>) => registerPlatformSeams({ authHooks });
const signUp = (email: string) =>
  request(async (c) => {
    const refusal = await checkSignUp(c, { email, firstName: null, lastName: null, method: 'password' });
    return refusal ? hookRefusalResponse(c, refusal, 'SIGN_UP_DENIED') : c.json({ data: 'ok' });
  });
const signIn = (inserted: unknown[] = [], onAuthorized = vi.fn(async () => undefined)) =>
  request(
    (c) => completePasswordLoginSession(c, { user: USER as never, siteId: 'site-a', audience: 'frontend', amr: ['email'], onAuthorized }),
    fakeDb(inserted),
  );

beforeEach(() => {
  resetPlatformSeamsForTests();
  events.length = 0;
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  resetPlatformSeamsForTests();
  vi.restoreAllMocks();
});

describe('registration', () => {
  it('refuses a hook that does not declare what its failure means', () => {
    expect(() => register({ beforeSignUp: { run: async () => ({ allowed: true }) } as never })).toThrow(/onFailure/);
    expect(() => register({ beforeSignIn: { onFailure: 'deny' } as never })).toThrow(/run must be a function/);
  });
});

describe('beforeSignUp', () => {
  it('can refuse an address by its domain', async () => {
    register({
      beforeSignUp: {
        onFailure: 'deny',
        run: async (_ctx, { email, tenant }) =>
          email.endsWith('@corp.test') && tenant.siteId === 'site-a'
            ? { allowed: true }
            : { allowed: false, code: 'DOMAIN_NOT_ALLOWED', message: 'Use your company address.' },
      },
    });
    expect((await signUp('ann@corp.test')).status).toBe(200);
    const refused = await signUp('eve@elsewhere.test');
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({
      errors: [{ code: 'SIGN_UP_DENIED', reason: 'DOMAIN_NOT_ALLOWED', message: 'Use your company address.' }],
    });
  });

  const broken: Array<[string, () => Promise<never>]> = [
    ['throws', () => Promise.reject(new Error('down'))],
    ['never answers', () => new Promise<never>(() => undefined)],
    ['answers nothing', async () => undefined as never],
  ];
  it.each(broken)('a hook that %s refuses under deny and is skipped under allow', async (_name, run) => {
    register({ beforeSignUp: { onFailure: 'deny', timeoutMs: 20, run } });
    const closed = await signUp('ann@corp.test');
    expect(closed.status).toBe(503);
    expect(((await closed.json()) as { errors: Array<{ code: string }> }).errors[0]?.code).toBe('AUTH_HOOK_UNAVAILABLE');

    resetPlatformSeamsForTests();
    register({ beforeSignUp: { onFailure: 'allow', timeoutMs: 20, run } });
    expect((await signUp('ann@corp.test')).status).toBe(200);
  });

  it('aborts the signal of a hook that runs out of time', async () => {
    let aborted = false;
    register({
      beforeSignUp: {
        onFailure: 'allow',
        timeoutMs: 20,
        run: ({ signal }) =>
          new Promise<never>(() => {
            signal.addEventListener('abort', () => (aborted = true));
          }),
      },
    });
    await signUp('ann@corp.test');
    expect(aborted).toBe(true);
  });
});

describe('sessions', () => {
  it('without hooks: the token carries exactly what it did before', async () => {
    const res = await signIn();
    const claims = decodeJwt(((await res.json()) as { data: { token: string } }).data.token);
    expect(Object.keys(claims).sort()).toEqual(
      ['amr', 'aud', 'email', 'exp', 'iat', 'roles', 'sid', 'siteId', 'tokenVersion', 'userId'].sort(),
    );
  });

  it('a refused sign-in creates no session and is never recorded as a success', async () => {
    register({ beforeSignIn: { onFailure: 'deny', run: async () => ({ allowed: false, code: 'BLOCKED', message: 'No.' }) } });
    const inserted: unknown[] = [];
    const onAuthorized = vi.fn(async () => undefined);
    const res = await signIn(inserted, onAuthorized);
    expect(res.status).toBe(403);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(inserted).toEqual([]);
    expect(onAuthorized).not.toHaveBeenCalled();
    expect(events).toEqual([{ type: 'user.login_failed', userId: 'usr_1', reason: 'denied_by_hook' }]);
  });

  describe('beforeSignIn that fails', () => {
    const failing: Array<[string, () => Promise<never>]> = [
      ['throws', () => Promise.reject(new Error('risk service down'))],
      ['times out', () => new Promise<never>(() => undefined)],
    ];

    it.each(failing)('a hook that %s fails closed under onFailure "deny": 503, no session', async (_name, run) => {
      register({ beforeSignIn: { onFailure: 'deny', timeoutMs: 20, run } });
      const inserted: unknown[] = [];
      const onAuthorized = vi.fn(async () => undefined);
      const res = await signIn(inserted, onAuthorized);

      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({
        errors: [{ code: 'AUTH_HOOK_UNAVAILABLE', message: 'This request could not be checked. Please try again.' }],
      });
      expect(res.headers.get('set-cookie')).toBeNull();
      expect(inserted).toEqual([]);
      expect(onAuthorized).not.toHaveBeenCalled();
      expect(events).toEqual([{ type: 'user.login_failed', userId: 'usr_1', reason: 'denied_by_hook' }]);
      // The failure is reported, never swallowed.
      expect(console.error).toHaveBeenCalled();
    });

    it.each(failing)('a hook that %s fails open under onFailure "allow": the session is issued as without a hook', async (_name, run) => {
      register({ beforeSignIn: { onFailure: 'allow', timeoutMs: 20, run } });
      const inserted: unknown[] = [];
      const onAuthorized = vi.fn(async () => undefined);
      const res = await signIn(inserted, onAuthorized);

      expect(res.status).toBe(200);
      const claims = decodeJwt(((await res.json()) as { data: { token: string } }).data.token);
      expect(claims).toMatchObject({ aud: 'frontend', userId: 'usr_1', siteId: 'site-a' });
      expect(inserted).toHaveLength(1);
      expect(onAuthorized).toHaveBeenCalledTimes(1);
      expect(events).not.toContainEqual(expect.objectContaining({ type: 'user.login_failed' }));
      expect(console.error).toHaveBeenCalled();
    });

    it('a timed-out hook is cut off at its own timeout and its signal is aborted', async () => {
      let aborted = false;
      register({
        beforeSignIn: {
          onFailure: 'deny',
          timeoutMs: 20,
          run: ({ signal }) =>
            new Promise<never>(() => {
              signal.addEventListener('abort', () => (aborted = true));
            }),
        },
      });
      const started = Date.now();
      expect((await signIn()).status).toBe(503);
      expect(aborted).toBe(true);
      expect(Date.now() - started).toBeLessThan(2_000);
    });

    it('a hook that fails open still lets a later token hook refuse', async () => {
      register({
        beforeSignIn: { onFailure: 'allow', timeoutMs: 20, run: () => Promise.reject(new Error('down')) },
        beforeTokenIssue: { onFailure: 'deny', run: async () => ({ allowed: false, code: 'NO_TOKEN', message: 'No token.' }) },
      });
      const res = await signIn();
      expect(res.status).toBe(403);
      expect(((await res.json()) as { errors: Array<{ code: string; reason: string }> }).errors[0]).toMatchObject({
        code: 'SIGN_IN_DENIED',
        reason: 'NO_TOKEN',
      });
    });
  });

  it('custom claims reach the token and never replace one the CMS owns', async () => {
    const hostile = Object.fromEntries(RESERVED_TOKEN_CLAIMS.map((name) => [name, 'forged']));
    register({
      beforeTokenIssue: {
        onFailure: 'deny',
        run: async () => ({ allowed: true, claims: { ...hostile, plan: 'gold', org: { id: 'o1' } } }),
      },
    });
    const res = await signIn();
    const claims = decodeJwt(((await res.json()) as { data: { token: string } }).data.token);
    expect(claims).toMatchObject({ plan: 'gold', org: { id: 'o1' }, aud: 'frontend', userId: 'usr_1', siteId: 'site-a' });
    expect(JSON.stringify(claims)).not.toContain('forged');
    expect(claims.sub).toBeUndefined();
    expect(claims.iss).toBeUndefined();
  });

  it('a hook cannot mint an impersonation (`act`) claim (#1250, item 24)', async () => {
    // The hook is not told which session it renews, so an `act` it added at
    // sign-in could not be re-added on /auth/refresh: the impersonation
    // session would renew as the owner and pass the impersonation guard.
    expect(sanitizeCustomClaims({ act: { sub: 'support-7' }, plan: 'gold' })).toEqual({ claims: { plan: 'gold' }, dropped: ['act'] });
    register({
      beforeTokenIssue: { onFailure: 'deny', run: async () => ({ allowed: true, claims: { act: { sub: 'support-7' } } }) },
    });
    const claims = decodeJwt(((await (await signIn()).json()) as { data: { token: string } }).data.token);
    expect(claims.act).toBeUndefined();
  });

  it('oversized claims follow the failure policy', async () => {
    const run = async () => ({ allowed: true as const, claims: { blob: 'x'.repeat(CUSTOM_CLAIMS_MAX_BYTES) } });
    register({ beforeTokenIssue: { onFailure: 'deny', run } });
    expect((await signIn()).status).toBe(503);
    resetPlatformSeamsForTests();
    register({ beforeTokenIssue: { onFailure: 'allow', run } });
    const res = await signIn();
    expect(res.status).toBe(200);
    expect(decodeJwt(((await res.json()) as { data: { token: string } }).data.token).blob).toBeUndefined();
  });

  it('a token hook reads metadata only when it asks', async () => {
    const select = vi.fn();
    const db = { select } as unknown as Database;
    register({ beforeTokenIssue: { onFailure: 'deny', run: async () => ({ allowed: true }) } });
    const subject = { siteId: 'site-a', userId: 'usr_1', email: 'a@b.test', audience: 'studio', roles: [], amr: ['pwd'] };
    await request(async (c) => {
      c.set('tenantRef', { siteId: 'site-a', ref: Promise.resolve({ siteId: 'site-a', organizationId: null }) });
      return c.json(await customClaimsFor(c, 'refresh', subject));
    }, db);
    expect(select).not.toHaveBeenCalled();
  });

  it('with nothing registered the gate does nothing at all', async () => {
    const res = await request(async (c) => c.json(await authorizeSession(c, {} as never)), {} as Database);
    expect(await res.json()).toEqual({ ok: true, claims: {} });
  });
});

describe('sanitizeCustomClaims', () => {
  it('keeps plain JSON only', () => {
    expect(sanitizeCustomClaims({ a: 1, when: new Date(0), fn: () => 1, sid: 'x' })).toEqual({
      claims: { a: 1, when: '1970-01-01T00:00:00.000Z' },
      dropped: ['sid'],
    });
    expect(() => sanitizeCustomClaims(['a'])).toThrow();
    expect(sanitizeCustomClaims(undefined)).toEqual({ claims: {}, dropped: [] });
  });
});

describe('sanitizeCustomClaims — toJSON', () => {
  it('drops reserved names that only appear after serialization', () => {
    const { claims, dropped } = sanitizeCustomClaims({
      toJSON: () => ({ dev: true, isBootstrap: true, plan: 'gold' }),
    });
    expect(claims).toEqual({ plan: 'gold' });
    expect(dropped).toEqual(expect.arrayContaining(['dev', 'isBootstrap']));
  });
});

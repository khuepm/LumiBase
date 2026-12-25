import { describe, expect, it, beforeEach } from 'vitest';
import { Hono } from 'hono';
import type { Database } from '@lumibase/database';

import type { AppEnv } from '../../../env';
import { withAuditContext } from '../../../middleware/audit-context';
import { STANDARD_LOCKOUT_POLICY, type LockoutPolicy } from '../../setup/policy-codec';
import type { CounterStore } from '../counter';
import {
  CLIENT_IP_FORWARDING_SECRET_ENV,
  FORWARDED_CLIENT_IP_HEADER,
  FORWARDED_CLIENT_IP_SIGNATURE_HEADER,
  forwardClientIp,
  signForwardedClientIp,
  verifySignedForwardedIp,
  withForwardedClientIp,
} from '../forwarded-ip';
import { extractClientIp } from '../ip-extract';
import { loginGuardMiddleware } from '../middleware';

/**
 * Trusted client-IP forwarding (#1250, item 15). Behind a gateway every
 * request arrives from the gateway's address; only an authenticated caller —
 * in process, or with a valid signature — may name the end user's address,
 * and then every per-IP brake keys on it. Anyone else's claim is ignored.
 */

const SECRET = 's'.repeat(40);
const GATEWAY = '10.20.30.40';
const ALICE = '203.0.113.7';
const BOB = '198.51.100.9';
const URL_LOGIN = 'http://cms.test/auth/login';

/** Every select answers no row; `execute` (policy loader) answers none either. */
function emptyDb(): Database {
  const chain: Record<string, unknown> = {};
  chain.from = () => chain;
  chain.where = () => chain;
  chain.limit = async () => [];
  chain.then = (resolve: (v: unknown[]) => unknown) => resolve([]);
  return { select: () => chain, execute: async () => [] } as unknown as Database;
}

const policy: LockoutPolicy = { ...STANDARD_LOCKOUT_POLICY, ipMaxFailedAttempts: 3 } as LockoutPolicy;

/** Failed attempts per IP, as the handler records them. */
let failures: string[];

const counter: CounterStore = {
  async ipFailedCount(ip) {
    return failures.filter((f) => f === ip).length;
  },
  async userFailedCount() {
    return 0;
  },
};

/** The login brake behind a gateway at {@link GATEWAY}: every attempt fails. */
function gatewayApp(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use('*', withForwardedClientIp());
  app.use('*', async (c, next) => {
    c.set('db', emptyDb());
    await next();
  });
  const fromGateway = { getRemoteAddress: () => GATEWAY };
  app.use('/auth/login', loginGuardMiddleware({ counterStore: () => counter, loadPolicy: async () => policy, ipExtraction: fromGateway }));
  app.post('/auth/login', (c) => {
    failures.push(extractClientIp(c, fromGateway));
    return c.json({ errors: [{ code: 'INVALID_CREDENTIALS' }] }, 401);
  });
  return app;
}

const configured = { [CLIENT_IP_FORWARDING_SECRET_ENV]: SECRET } as unknown as AppEnv['Bindings'];

async function login(app: Hono<AppEnv>, headers: Record<string, string> = {}, env = configured): Promise<{ status: number; code?: string }> {
  const res = await app.request(
    URL_LOGIN,
    { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ email: 'a@example.test', password: 'x' }) },
    env,
  );
  const body = (await res.json()) as { errors?: Array<{ code: string }> };
  return { status: res.status, code: body.errors?.[0]?.code };
}

const signedFor = (ip: string, overrides: { url?: string; method?: string; secret?: string; now?: number } = {}) =>
  signForwardedClientIp({ secret: overrides.secret ?? SECRET, ip, method: overrides.method ?? 'POST', url: overrides.url ?? URL_LOGIN, ...(overrides.now !== undefined ? { now: overrides.now } : {}) });

beforeEach(() => {
  failures = [];
});

describe('trusted client-IP forwarding — the login brake behind a gateway', () => {
  it('a forwarded IP from a trusted (signed) caller drives the brake', async () => {
    const app = gatewayApp();
    for (let i = 0; i < 3; i++) expect((await login(app, await signedFor(ALICE))).status).toBe(401);
    expect(failures).toEqual([ALICE, ALICE, ALICE]);
    expect(await login(app, await signedFor(ALICE))).toEqual({ status: 429, code: 'IP_BLOCKED' });
  });

  it('two end users behind one gateway do not block each other', async () => {
    const app = gatewayApp();
    for (let i = 0; i < 3; i++) await login(app, await signedFor(ALICE));
    expect((await login(app, await signedFor(ALICE))).code).toBe('IP_BLOCKED');
    // Bob comes through the same gateway and is not blocked by Alice.
    expect(await login(app, await signedFor(BOB))).toEqual({ status: 401, code: 'INVALID_CREDENTIALS' });
    expect(failures.filter((f) => f === GATEWAY)).toHaveLength(0);
  });

  it('the same header from an untrusted caller is ignored', async () => {
    const app = gatewayApp();
    // A plain header, no signature.
    for (let i = 0; i < 3; i++) await login(app, { [FORWARDED_CLIENT_IP_HEADER]: ALICE });
    expect(failures).toEqual([GATEWAY, GATEWAY, GATEWAY]);
    // The gateway address is blocked, whatever end user a header names.
    expect((await login(app, { [FORWARDED_CLIENT_IP_HEADER]: BOB })).code).toBe('IP_BLOCKED');
  });

  it('a signature made with another secret, for another route, or stale, is ignored', async () => {
    const app = gatewayApp();
    await login(app, await signedFor(ALICE, { secret: 'x'.repeat(40) }));
    await login(app, await signedFor(ALICE, { url: 'http://cms.test/auth/register' }));
    await login(app, await signedFor(ALICE, { now: Math.floor(Date.now() / 1000) - 3600 }));
    expect(failures).toEqual([GATEWAY, GATEWAY, GATEWAY]);
  });

  it('a signed header is ignored while no secret (or a short one) is configured', async () => {
    const app = gatewayApp();
    await login(app, await signedFor(ALICE), {} as AppEnv['Bindings']);
    const short = { [CLIENT_IP_FORWARDING_SECRET_ENV]: 'short' } as unknown as AppEnv['Bindings'];
    await login(app, await signForwardedClientIp({ secret: 'short', ip: ALICE, method: 'POST', url: URL_LOGIN }), short);
    expect(failures).toEqual([GATEWAY, GATEWAY]);
  });

  it('in process: a Request registered with forwardClientIp is keyed on the end user', async () => {
    const app = gatewayApp();
    const request = (ip?: string) => {
      const req = new Request(URL_LOGIN, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'a@example.test', password: 'x' }),
      });
      return ip ? forwardClientIp(req, ip) : req;
    };
    await app.fetch(request(ALICE), {});
    await app.fetch(request(`::ffff:${BOB}`), {});
    await app.fetch(request(), {});
    expect(failures).toEqual([ALICE, BOB, GATEWAY]);
    expect(() => forwardClientIp(request(), 'not-an-ip')).toThrow(TypeError);
  });
});

describe('every brake reads the forwarded address', () => {
  it('extractClientIp and the audit context (c.get("ip")) both return it', async () => {
    const app = new Hono<AppEnv>();
    app.use('*', withForwardedClientIp());
    app.use('*', withAuditContext());
    app.post('*', (c) => c.json({ extracted: extractClientIp(c, { getRemoteAddress: () => GATEWAY }), ctx: c.get('ip') }));
    for (const path of ['/auth/register', '/auth/forgot-password', '/auth/email-otp/send', '/auth/magic-link', '/auth/verify-totp']) {
      const url = `http://cms.test${path}`;
      const res = await app.request(url, { method: 'POST', headers: await signedFor(ALICE, { url }) }, configured);
      expect(await res.json()).toEqual({ extracted: ALICE, ctx: ALICE });
    }
  });
});

describe('verifySignedForwardedIp', () => {
  const now = 1_800_000_000;
  const base = { secret: SECRET, method: 'POST', url: URL_LOGIN, now };

  it('accepts its own signature within the skew window and canonicalises the address', async () => {
    const headers = await signForwardedClientIp({ ...base, ip: '2001:DB8:0:0:0:0:0:1' });
    expect(headers[FORWARDED_CLIENT_IP_HEADER]).toBe('2001:db8::1');
    const verdict = await verifySignedForwardedIp({
      ...base,
      now: now + 59,
      ip: headers[FORWARDED_CLIENT_IP_HEADER],
      signature: headers[FORWARDED_CLIENT_IP_SIGNATURE_HEADER],
    });
    expect(verdict).toEqual({ ok: true, ip: '2001:db8::1' });
  });

  it('names why a claim is ignored', async () => {
    const headers = await signForwardedClientIp({ ...base, ip: ALICE });
    const ip = headers[FORWARDED_CLIENT_IP_HEADER];
    const signature = headers[FORWARDED_CLIENT_IP_SIGNATURE_HEADER];
    expect(await verifySignedForwardedIp({ ...base, secret: undefined, ip, signature })).toEqual({ ok: false, reason: 'not_configured' });
    expect(await verifySignedForwardedIp({ ...base, ip, signature: undefined })).toEqual({ ok: false, reason: 'malformed' });
    expect(await verifySignedForwardedIp({ ...base, ip, signature: 'v1=zz' })).toEqual({ ok: false, reason: 'malformed' });
    expect(await verifySignedForwardedIp({ ...base, ip: 'unknown', signature })).toEqual({ ok: false, reason: 'not_an_ip' });
    expect(await verifySignedForwardedIp({ ...base, now: now + 61, ip, signature })).toEqual({ ok: false, reason: 'expired' });
    expect(await verifySignedForwardedIp({ ...base, ip: BOB, signature })).toEqual({ ok: false, reason: 'bad_signature' });
    expect(await verifySignedForwardedIp({ ...base, method: 'GET', ip, signature })).toEqual({ ok: false, reason: 'bad_signature' });
    expect(await verifySignedForwardedIp({ ...base, url: `${URL_LOGIN}?x=1`, ip, signature })).toEqual({ ok: false, reason: 'bad_signature' });
  });
});

describe('adversarial forwarding attempts (independent review of #1251)', () => {
  it('an injected second X-LumiBase-Client-IP (a gateway that appends) fails closed to the peer address', async () => {
    const app = gatewayApp();
    const signed = await signedFor(ALICE);
    const headers = new Headers({ 'content-type': 'application/json' });
    headers.append(FORWARDED_CLIENT_IP_HEADER, BOB);
    for (const [k, v] of Object.entries(signed)) headers.append(k, v);
    await app.request(URL_LOGIN, { method: 'POST', headers, body: '{}' }, configured);
    // "BOB, ALICE" is not an IP: neither address is taken from the header.
    expect(failures).toEqual([GATEWAY]);
  });

  it('a timestamp too far in the future is refused like a stale one', async () => {
    const app = gatewayApp();
    await login(app, await signedFor(ALICE, { now: Math.floor(Date.now() / 1000) + 3600 }));
    expect(failures).toEqual([GATEWAY]);
  });

  it('a signature for the same path on another host is still that path (the host is not signed), but not for a sibling path', async () => {
    const app = gatewayApp();
    await login(app, await signedFor(ALICE, { url: 'http://other-host.test/auth/login' }));
    await login(app, await signedFor(ALICE, { url: 'http://cms.test/auth/login/' }));
    await login(app, await signedFor(ALICE, { url: 'http://cms.test/AUTH/login' }));
    expect(failures).toEqual([ALICE, GATEWAY, GATEWAY]);
  });

  it('a clone of a registered Request carries no registration (fails closed to the peer address)', async () => {
    const app = gatewayApp();
    const original = forwardClientIp(
      new Request(URL_LOGIN, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }),
      ALICE,
    );
    await app.fetch(new Request(original), {});
    expect(failures).toEqual([GATEWAY]);
  });
});

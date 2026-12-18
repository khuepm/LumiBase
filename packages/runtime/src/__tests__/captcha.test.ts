import { describe, expect, it, vi } from 'vitest';
import {
  CAPTCHA_SECRET_ENV_PREFIX,
  MemoryCacheProvider,
  StaticCaptchaVerifier,
  NoopCaptchaVerifier,
  TURNSTILE_SITEVERIFY_URL,
  TurnstileCaptchaVerifier,
  cacheTokenClaim,
  captchaSecretResolver,
  isCaptchaSecretBoundToSite,
  isCaptchaSecretRef,
  type CaptchaVerifyInput,
} from '../index';

/**
 * The captcha capability (#1261): a `CaptchaVerifier` behind the
 * runtime, a Cloudflare Turnstile implementation and a no-op / static one for
 * tests. No real Turnstile call is made: `fetch` is injected everywhere.
 */

const SECRET_REF = 'LUMIBASE_CAPTCHA_SECRET';
const SECRET = 'turnstile-secret-for-tests-only';

function input(over: Partial<CaptchaVerifyInput> = {}): CaptchaVerifyInput {
  return {
    token: 'tok-1',
    secretRef: SECRET_REF,
    expectedAction: 'login',
    remoteIp: '203.0.113.7',
    allowedHostnames: [],
    siteId: 'site_a',
    ...over,
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function verifier(fetchImpl: typeof fetch, over: Partial<ConstructorParameters<typeof TurnstileCaptchaVerifier>[0]> = {}) {
  return new TurnstileCaptchaVerifier({
    fetch: fetchImpl,
    resolveSecret: (ref, siteId) => (ref === SECRET_REF && siteId === 'site_a' ? SECRET : undefined),
    timeoutMs: 200,
    ...over,
  });
}

describe('captcha secret references', () => {
  it('accepts only LUMIBASE_CAPTCHA_SECRET and LUMIBASE_CAPTCHA_SECRET_<SUFFIX>', () => {
    expect(CAPTCHA_SECRET_ENV_PREFIX).toBe('LUMIBASE_CAPTCHA_SECRET');
    expect(isCaptchaSecretRef('LUMIBASE_CAPTCHA_SECRET')).toBe(true);
    expect(isCaptchaSecretRef('LUMIBASE_CAPTCHA_SECRET_SHOP_2')).toBe(true);
    // Any other variable could be another secret of the instance; it must
    // never be sent to a third party.
    expect(isCaptchaSecretRef('JWT_SECRET')).toBe(false);
    expect(isCaptchaSecretRef('LUMIBASE_CAPTCHA_SECRETX')).toBe(false);
    expect(isCaptchaSecretRef('LUMIBASE_CAPTCHA_SECRET_')).toBe(false);
    expect(isCaptchaSecretRef('lumibase_captcha_secret')).toBe(false);
  });

  it('resolves a reference from env and refuses everything else', () => {
    const resolve = captchaSecretResolver({ LUMIBASE_CAPTCHA_SECRET: 'a', JWT_SECRET: 'b', LUMIBASE_CAPTCHA_SECRET_X: '' });
    expect(resolve('LUMIBASE_CAPTCHA_SECRET', 'site_a')).toBe('a');
    expect(resolve('JWT_SECRET', 'site_a')).toBeUndefined();
    expect(resolve('LUMIBASE_CAPTCHA_SECRET_X', 'site_a')).toBeUndefined();
  });

  // Review of #1263 (owner decision): a named secret belongs to the sites the
  // operator lists in `<NAME>_SITES`, so one tenant cannot verify against (or
  // spend) another tenant's widget by naming its variable.
  it('binds a named secret to the sites listed in <NAME>_SITES', () => {
    const resolve = captchaSecretResolver({
      LUMIBASE_CAPTCHA_SECRET_SHOP: 'shop-secret',
      LUMIBASE_CAPTCHA_SECRET_SHOP_SITES: ' site_a , site_b ',
      LUMIBASE_CAPTCHA_SECRET_UNBOUND: 'unbound-secret',
    });
    expect(resolve('LUMIBASE_CAPTCHA_SECRET_SHOP', 'site_a')).toBe('shop-secret');
    expect(resolve('LUMIBASE_CAPTCHA_SECRET_SHOP', 'site_b')).toBe('shop-secret');
    expect(resolve('LUMIBASE_CAPTCHA_SECRET_SHOP', 'site_c')).toBeUndefined();
    // No `_SITES` list: a named secret is usable by no site.
    expect(resolve('LUMIBASE_CAPTCHA_SECRET_UNBOUND', 'site_a')).toBeUndefined();
  });

  it('keeps the unnamed secret operator-wide unless LUMIBASE_CAPTCHA_SECRET_SITES narrows it', () => {
    expect(captchaSecretResolver({ LUMIBASE_CAPTCHA_SECRET: 'a' })('LUMIBASE_CAPTCHA_SECRET', 'any_site')).toBe('a');
    // An empty list (docker compose passes unset variables as "") is no list.
    expect(captchaSecretResolver({ LUMIBASE_CAPTCHA_SECRET: 'a', LUMIBASE_CAPTCHA_SECRET_SITES: ' ' })('LUMIBASE_CAPTCHA_SECRET', 'any_site')).toBe('a');
    const narrowed = captchaSecretResolver({ LUMIBASE_CAPTCHA_SECRET: 'a', LUMIBASE_CAPTCHA_SECRET_SITES: 'site_a' });
    expect(narrowed('LUMIBASE_CAPTCHA_SECRET', 'site_a')).toBe('a');
    expect(narrowed('LUMIBASE_CAPTCHA_SECRET', 'site_b')).toBeUndefined();
  });

  it('never treats a sites list as a secret', () => {
    expect(isCaptchaSecretRef('LUMIBASE_CAPTCHA_SECRET_SITES')).toBe(false);
    expect(isCaptchaSecretRef('LUMIBASE_CAPTCHA_SECRET_SHOP_SITES')).toBe(false);
    const resolve = captchaSecretResolver({ LUMIBASE_CAPTCHA_SECRET_SHOP_SITES: 'site_a', LUMIBASE_CAPTCHA_SECRET_SHOP_SITES_SITES: 'site_a' });
    expect(resolve('LUMIBASE_CAPTCHA_SECRET_SHOP_SITES', 'site_a')).toBeUndefined();
  });

  it('isCaptchaSecretBoundToSite answers the same question without reading the secret', () => {
    const env = { LUMIBASE_CAPTCHA_SECRET_SHOP_SITES: 'site_a' };
    expect(isCaptchaSecretBoundToSite(env, 'LUMIBASE_CAPTCHA_SECRET_SHOP', 'site_a')).toBe(true);
    expect(isCaptchaSecretBoundToSite(env, 'LUMIBASE_CAPTCHA_SECRET_SHOP', 'site_b')).toBe(false);
    expect(isCaptchaSecretBoundToSite(env, 'LUMIBASE_CAPTCHA_SECRET_OTHER', 'site_a')).toBe(false);
    expect(isCaptchaSecretBoundToSite({}, 'LUMIBASE_CAPTCHA_SECRET', 'site_a')).toBe(true);
    expect(isCaptchaSecretBoundToSite(env, 'JWT_SECRET', 'site_a')).toBe(false);
  });
});

describe('TurnstileCaptchaVerifier', () => {
  it('posts secret, response, remoteip and an idempotency key to siteverify, and passes a matching answer', async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      json({ success: true, action: 'login', hostname: 'shop.example.com', challenge_ts: '2026-12-17T00:00:00Z' }));
    const verdict = await verifier(fetchImpl as unknown as typeof fetch).verify(input({ allowedHostnames: ['shop.example.com'] }));
    expect(verdict).toEqual({ outcome: 'pass', action: 'login', hostname: 'shop.example.com' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe(TURNSTILE_SITEVERIFY_URL);
    expect(init?.method).toBe('POST');
    const body = new URLSearchParams(String(init?.body));
    expect(body.get('secret')).toBe(SECRET);
    expect(body.get('response')).toBe('tok-1');
    expect(body.get('remoteip')).toBe('203.0.113.7');
    expect(body.get('idempotency_key')).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('omits remoteip when the client IP is unknown', async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => json({ success: true, action: 'login', hostname: 'a' }));
    await verifier(fetchImpl as unknown as typeof fetch).verify(input({ remoteIp: 'unknown' }));
    expect(new URLSearchParams(String(fetchImpl.mock.calls[0]![1]?.body)).has('remoteip')).toBe(false);
  });

  it('fails a token issued for another action', async () => {
    const fetchImpl = vi.fn(async () => json({ success: true, action: 'register', hostname: 'a' }));
    const verdict = await verifier(fetchImpl as unknown as typeof fetch).verify(input());
    expect(verdict).toMatchObject({ outcome: 'fail', reason: 'action_mismatch' });
  });

  it('fails a token solved on a hostname outside the allowlist, and ignores the hostname when the list is empty', async () => {
    const fetchImpl = vi.fn(async () => json({ success: true, action: 'login', hostname: 'evil.example' }));
    const v = verifier(fetchImpl as unknown as typeof fetch);
    expect(await v.verify(input({ allowedHostnames: ['shop.example.com'] }))).toMatchObject({ outcome: 'fail', reason: 'hostname_mismatch' });
    expect(await v.verify(input({ token: 'tok-2' }))).toMatchObject({ outcome: 'pass' });
  });

  it.each([
    [['invalid-input-response'], 'invalid'],
    [['missing-input-response'], 'invalid'],
    [['bad-request'], 'invalid'],
    [['timeout-or-duplicate'], 'expired_or_duplicate'],
  ])('maps %j to fail/%s', async (codes, reason) => {
    const fetchImpl = vi.fn(async () => json({ success: false, 'error-codes': codes }));
    expect(await verifier(fetchImpl as unknown as typeof fetch).verify(input())).toMatchObject({ outcome: 'fail', reason });
  });

  it.each([
    [['invalid-input-secret'], 'misconfigured'],
    [['missing-input-secret'], 'misconfigured'],
    [['internal-error'], 'upstream'],
  ])('maps %j to unavailable/%s (the site policy decides)', async (codes, reason) => {
    const fetchImpl = vi.fn(async () => json({ success: false, 'error-codes': codes }));
    expect(await verifier(fetchImpl as unknown as typeof fetch).verify(input())).toMatchObject({ outcome: 'unavailable', reason });
  });

  it('is unavailable (misconfigured) without a resolvable secret, and never calls out', async () => {
    const fetchImpl = vi.fn();
    const v = verifier(fetchImpl as unknown as typeof fetch);
    expect(await v.verify(input({ secretRef: 'LUMIBASE_CAPTCHA_SECRET_MISSING' }))).toMatchObject({ outcome: 'unavailable', reason: 'misconfigured' });
    expect(await v.verify(input({ secretRef: 'JWT_SECRET' }))).toMatchObject({ outcome: 'unavailable', reason: 'misconfigured' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('retries a network failure once with the same idempotency key', async () => {
    const keys: string[] = [];
    let calls = 0;
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      keys.push(new URLSearchParams(String(init?.body)).get('idempotency_key') ?? '');
      calls += 1;
      if (calls === 1) throw new TypeError('fetch failed');
      return json({ success: true, action: 'login', hostname: 'a' });
    });
    expect(await verifier(fetchImpl as unknown as typeof fetch).verify(input())).toMatchObject({ outcome: 'pass' });
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  it('retries a 5xx once, then reports the outage', async () => {
    const fetchImpl = vi.fn(async () => new Response('bad gateway', { status: 502 }));
    expect(await verifier(fetchImpl as unknown as typeof fetch).verify(input())).toMatchObject({ outcome: 'unavailable', reason: 'upstream' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('times out instead of hanging', async () => {
    const fetchImpl = vi.fn((_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      }));
    const v = verifier(fetchImpl as unknown as typeof fetch, { timeoutMs: 20 });
    expect(await v.verify(input())).toMatchObject({ outcome: 'unavailable', reason: 'timeout' });
  });

  it('refuses a replayed token without calling siteverify (single use)', async () => {
    const fetchImpl = vi.fn(async () => json({ success: true, action: 'login', hostname: 'a' }));
    const v = verifier(fetchImpl as unknown as typeof fetch, { claim: cacheTokenClaim(new MemoryCacheProvider()) });
    expect(await v.verify(input())).toMatchObject({ outcome: 'pass' });
    expect(await v.verify(input())).toMatchObject({ outcome: 'fail', reason: 'expired_or_duplicate' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('still verifies when the replay store is down (siteverify is authoritative)', async () => {
    const fetchImpl = vi.fn(async () => json({ success: true, action: 'login', hostname: 'a' }));
    const v = verifier(fetchImpl as unknown as typeof fetch, { claim: async () => { throw new Error('cache down'); } });
    expect(await v.verify(input())).toMatchObject({ outcome: 'pass' });
  });

  it('a site the secret is not bound to is misconfigured, and nothing is sent', async () => {
    const fetchImpl = vi.fn();
    const v = verifier(fetchImpl as unknown as typeof fetch);
    expect(await v.verify(input({ siteId: 'site_other' }))).toMatchObject({ outcome: 'unavailable', reason: 'misconfigured' });
    expect(await v.probe(SECRET_REF, 'site_other')).toBe('down');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects an oversized token as invalid without calling out', async () => {
    const fetchImpl = vi.fn();
    const v = verifier(fetchImpl as unknown as typeof fetch);
    expect(await v.verify(input({ token: 'x'.repeat(2049) }))).toMatchObject({ outcome: 'fail', reason: 'invalid' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('probe: a well-formed refusal means up, an outage or a bad secret means down', async () => {
    const up = verifier((async () => json({ success: false, 'error-codes': ['invalid-input-response'] })) as unknown as typeof fetch);
    expect(await up.probe(SECRET_REF, 'site_a')).toBe('up');
    const down = verifier((async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch);
    expect(await down.probe(SECRET_REF, 'site_a')).toBe('down');
    const badSecret = verifier((async () => json({ success: false, 'error-codes': ['invalid-input-secret'] })) as unknown as typeof fetch);
    expect(await badSecret.probe(SECRET_REF, 'site_a')).toBe('down');
  });
});

describe('test verifiers', () => {
  it('NoopCaptchaVerifier passes everything and is always up', async () => {
    const v = new NoopCaptchaVerifier();
    expect(await v.verify(input())).toEqual({ outcome: 'pass', action: 'login', hostname: null });
    expect(await v.probe()).toBe('up');
  });

  it('StaticCaptchaVerifier answers from a table and records calls', async () => {
    const v = new StaticCaptchaVerifier({ good: { outcome: 'pass', action: 'login', hostname: null } }, { outcome: 'fail', reason: 'invalid', errorCodes: [] });
    expect((await v.verify(input({ token: 'good' }))).outcome).toBe('pass');
    expect((await v.verify(input({ token: 'bad' }))).outcome).toBe('fail');
    expect(v.calls.map((call) => call.token)).toEqual(['good', 'bad']);
  });
});

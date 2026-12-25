import { describe, expect, it } from 'vitest';
import { MemoryCacheProvider, MemoryRateLimiter, StaticCaptchaVerifier, type CaptchaVerdict } from '@lumibase/runtime';
import {
  CAPTCHA_ACTIONS,
  CAPTCHA_OFF,
  DEFAULT_DEGRADED_LIMIT,
  parseCaptchaSetting,
  publicCaptchaConfig,
  validateCaptchaSetting,
  type CaptchaPolicy,
} from '../captcha-settings';
import { evaluateCaptcha, type CaptchaDecision, type CaptchaEvaluationInput } from '../captcha-guard';
import { assertSettingWritable, SettingWriteError } from '../../settings-write-guard';

/**
 * Bot protection on the end-user auth endpoints (#1261): the site
 * setting `auth.captcha` and the decision every protected endpoint takes.
 * The provider is a static stub; no network call is made.
 */

const ON: CaptchaPolicy = {
  enabled: true,
  provider: 'turnstile',
  siteKey: '0x4AAAAAAA-test',
  secretRef: 'LUMIBASE_CAPTCHA_SECRET',
  endpoints: [...CAPTCHA_ACTIONS],
  hostnames: ['shop.example.com'],
  failurePolicy: 'fail_open_with_stricter_limits',
  degradedLimit: { maxPerWindow: 2, windowSeconds: 600 },
};

const PASS: CaptchaVerdict = { outcome: 'pass', action: 'login', hostname: 'shop.example.com' };
const DOWN: CaptchaVerdict = { outcome: 'unavailable', reason: 'timeout', errorCodes: [] };

function deps(over: Partial<CaptchaEvaluationInput> = {}): CaptchaEvaluationInput {
  return {
    policy: ON,
    action: 'login',
    token: 'good',
    siteId: 'site_captcha',
    ip: '203.0.113.9',
    verifier: new StaticCaptchaVerifier({ good: PASS, down: DOWN }),
    runtime: { cache: new MemoryCacheProvider(), rateLimiter: new MemoryRateLimiter() },
    ...over,
  };
}

function refusal(decision: CaptchaDecision) {
  if (decision.kind !== 'refuse') throw new Error(`expected a refusal, got ${decision.kind}`);
  return decision;
}

describe('auth.captcha setting', () => {
  it('validates a complete value and fills the defaults', () => {
    const checked = validateCaptchaSetting({ enabled: true, provider: 'turnstile', siteKey: '0x4AAAAAAA-test' });
    expect(checked).toEqual({
      ok: true,
      policy: {
        enabled: true,
        provider: 'turnstile',
        siteKey: '0x4AAAAAAA-test',
        secretRef: 'LUMIBASE_CAPTCHA_SECRET',
        endpoints: [...CAPTCHA_ACTIONS],
        hostnames: [],
        failurePolicy: 'fail_open_with_stricter_limits',
        degradedLimit: DEFAULT_DEGRADED_LIMIT,
      },
    });
  });

  it.each([
    [{ enabled: true, provider: 'turnstile' }, 'siteKey'],
    [{ enabled: true, provider: 'recaptcha', siteKey: 'k' }, 'provider'],
    [{ enabled: true, provider: 'turnstile', siteKey: 'k', secretRef: 'JWT_SECRET' }, 'secretRef'],
    [{ enabled: true, provider: 'turnstile', siteKey: 'k', secret: 'raw-secret' }, 'unknown field'],
    [{ enabled: true, provider: 'turnstile', siteKey: 'k', endpoints: ['reset_password'] }, 'endpoints'],
    [{ enabled: true, provider: 'turnstile', siteKey: 'k', hostnames: ['https://a.example'] }, 'hostnames'],
    [{ enabled: true, provider: 'turnstile', siteKey: 'k', failurePolicy: 'fail_open' }, 'failurePolicy'],
    [{ enabled: true, provider: 'turnstile', siteKey: 'k', degradedLimit: { maxPerWindow: 0, windowSeconds: 60 } }, 'degradedLimit'],
    [{ enabled: 'yes' }, 'enabled'],
  ])('refuses %j (%s)', (value, problem) => {
    const checked = validateCaptchaSetting(value);
    expect(checked.ok).toBe(false);
    if (!checked.ok) expect(checked.problem).toContain(problem);
  });

  it('a disabled value needs no site key', () => {
    expect(validateCaptchaSetting({ enabled: false }).ok).toBe(true);
  });

  it('reads absent or invalid values as off', () => {
    expect(parseCaptchaSetting(undefined)).toBe(CAPTCHA_OFF);
    expect(parseCaptchaSetting({ enabled: true })).toBe(CAPTCHA_OFF);
  });

  it('is validated by the settings write guard', () => {
    expect(() => assertSettingWritable('auth.captcha', { enabled: true, provider: 'turnstile', siteKey: 'k', secretRef: 'JWT_SECRET' }))
      .toThrow(SettingWriteError);
    expect(() => assertSettingWritable('auth.captcha', { enabled: true, provider: 'turnstile', siteKey: 'k' })).not.toThrow();
  });

  // Review of #1263 (owner decision): a named secret is bound to the sites in
  // `<NAME>_SITES`. Refused on write with one message, whether the variable
  // exists, is bound elsewhere or has no list, and without echoing its name.
  it('the write guard refuses a named secret the site is not bound to, with one uniform message', () => {
    const value = { enabled: true, provider: 'turnstile', siteKey: 'k', secretRef: 'LUMIBASE_CAPTCHA_SECRET_SHOP' };
    const bound = { LUMIBASE_CAPTCHA_SECRET_SHOP: 's', LUMIBASE_CAPTCHA_SECRET_SHOP_SITES: 'site_a' };
    expect(() => assertSettingWritable('auth.captcha', value, { captchaBinding: { siteId: 'site_a', env: bound } })).not.toThrow();
    const messages = [
      { siteId: 'site_b', env: bound },
      { siteId: 'site_a', env: { LUMIBASE_CAPTCHA_SECRET_SHOP: 's' } },
      { siteId: 'site_a', env: {} },
    ].map((captchaBinding) => {
      try {
        assertSettingWritable('auth.captcha', value, { captchaBinding });
        return 'accepted';
      } catch (err) {
        expect(err).toBeInstanceOf(SettingWriteError);
        return (err as Error).message;
      }
    });
    expect(messages).not.toContain('accepted');
    expect(new Set(messages).size).toBe(1);
    expect(messages[0]).not.toContain('LUMIBASE_CAPTCHA_SECRET');
    // The unnamed default stays usable by every site.
    expect(() => assertSettingWritable('auth.captcha', { ...value, secretRef: 'LUMIBASE_CAPTCHA_SECRET' }, { captchaBinding: { siteId: 'site_b', env: {} } }))
      .not.toThrow();
  });

  it('exposes only the site key and the actions per endpoint to the public', () => {
    expect(publicCaptchaConfig(ON)).toEqual({
      provider: 'turnstile',
      siteKey: '0x4AAAAAAA-test',
      actions: {
        register: 'register',
        login: 'login',
        forgot_password: 'forgot_password',
        otp_request: 'otp_request',
        magic_link: 'magic_link',
        resend_verification: 'resend_verification',
      },
    });
    expect(publicCaptchaConfig({ ...ON, endpoints: ['register'] })?.actions).toEqual({ register: 'register' });
    expect(publicCaptchaConfig(CAPTCHA_OFF)).toBeNull();
    expect(JSON.stringify(publicCaptchaConfig(ON))).not.toContain('LUMIBASE_CAPTCHA_SECRET');
  });
});

describe('evaluateCaptcha', () => {
  it('is off when the site has not turned captcha on, or not for this endpoint', async () => {
    expect(await evaluateCaptcha(deps({ policy: CAPTCHA_OFF, token: undefined }))).toEqual({ kind: 'off' });
    expect(await evaluateCaptcha(deps({ policy: { ...ON, endpoints: ['register'] }, token: undefined }))).toEqual({ kind: 'off' });
  });

  it('passes a good token, with the trusted IP, the expected action and the hostname allowlist', async () => {
    const verifier = new StaticCaptchaVerifier({ good: PASS });
    expect(await evaluateCaptcha(deps({ verifier }))).toEqual({ kind: 'passed' });
    expect(verifier.calls[0]).toEqual({
      token: 'good',
      secretRef: 'LUMIBASE_CAPTCHA_SECRET',
      expectedAction: 'login',
      remoteIp: '203.0.113.9',
      allowedHostnames: ['shop.example.com'],
      siteId: 'site_captcha',
    });
  });

  it('refuses a missing token with 403 CAPTCHA_REQUIRED while the provider is up', async () => {
    const r = refusal(await evaluateCaptcha(deps({ token: undefined })));
    expect(r).toMatchObject({ status: 403, code: 'CAPTCHA_REQUIRED' });
  });

  it('refuses a rejected token with 403 CAPTCHA_INVALID and the reason', async () => {
    const r = refusal(await evaluateCaptcha(deps({ token: 'forged' })));
    expect(r).toMatchObject({ status: 403, code: 'CAPTCHA_INVALID', reason: 'invalid' });
  });

  it('refuses a token that is not a string', async () => {
    expect(refusal(await evaluateCaptcha(deps({ token: { forged: true } })))).toMatchObject({ code: 'CAPTCHA_INVALID' });
  });

  describe('provider outage', () => {
    it('fail_closed: 503 CAPTCHA_UNAVAILABLE', async () => {
      const r = refusal(await evaluateCaptcha(deps({ policy: { ...ON, failurePolicy: 'fail_closed' }, token: 'down' })));
      expect(r).toMatchObject({ status: 503, code: 'CAPTCHA_UNAVAILABLE' });
      expect(r.retryAfterSeconds).toBeGreaterThan(0);
    });

    it('fail_open_with_stricter_limits (default): admits under the degraded per-IP limit, then 429', async () => {
      const runtime = { cache: new MemoryCacheProvider(), rateLimiter: new MemoryRateLimiter() };
      const run = () => evaluateCaptcha(deps({ token: 'down', runtime }));
      expect(await run()).toEqual({ kind: 'degraded' });
      expect(await run()).toEqual({ kind: 'degraded' });
      const r = refusal(await run());
      expect(r).toMatchObject({ status: 429, code: 'RATE_LIMITED' });
      // Another IP still gets in: an outage does not lock out every sign-in.
      expect(await evaluateCaptcha(deps({ token: 'down', runtime, ip: '198.51.100.1' }))).toEqual({ kind: 'degraded' });
    });

    it('the degraded budget is per endpoint and per site', async () => {
      const runtime = { cache: new MemoryCacheProvider(), rateLimiter: new MemoryRateLimiter() };
      for (let i = 0; i < 2; i += 1) await evaluateCaptcha(deps({ token: 'down', runtime }));
      expect(refusal(await evaluateCaptcha(deps({ token: 'down', runtime }))).code).toBe('RATE_LIMITED');
      expect(await evaluateCaptcha(deps({ token: 'down', runtime, action: 'register' }))).toEqual({ kind: 'degraded' });
      expect(await evaluateCaptcha(deps({ token: 'down', runtime, siteId: 'site_other' }))).toEqual({ kind: 'degraded' });
    });

    it('a missing token while the provider is down follows the failure policy (the widget cannot load either)', async () => {
      const verifier = new StaticCaptchaVerifier({});
      verifier.health = 'down';
      expect(await evaluateCaptcha(deps({ token: undefined, verifier }))).toEqual({ kind: 'degraded' });
      expect(refusal(await evaluateCaptcha(deps({ token: undefined, verifier, policy: { ...ON, failurePolicy: 'fail_closed' } }))))
        .toMatchObject({ status: 503, code: 'CAPTCHA_UNAVAILABLE' });
    });

    it('remembers an observed outage, so a missing token right after it is not refused as CAPTCHA_REQUIRED', async () => {
      const runtime = { cache: new MemoryCacheProvider(), rateLimiter: new MemoryRateLimiter() };
      const verifier = new StaticCaptchaVerifier({ down: DOWN });
      expect(await evaluateCaptcha(deps({ token: 'down', runtime, verifier }))).toEqual({ kind: 'degraded' });
      expect(await evaluateCaptcha(deps({ token: undefined, runtime, verifier }))).toEqual({ kind: 'degraded' });
    });

    // Review of #1263: Workers KV refuses an `expirationTtl` under 60 s, and
    // `CloudflareCacheProvider.set` swallows that error. A 30 s memo was
    // therefore never stored on Cloudflare: every token-less request probed the
    // provider (one outbound siteverify per anonymous POST), and during an
    // outage each one waited for the probe to time out.
    it('remembers the provider state on a cache with the Workers KV minimum TTL (one probe per window)', async () => {
      const memory = new MemoryCacheProvider();
      const kvLike = Object.assign(Object.create(memory) as MemoryCacheProvider, {
        set: async (key: string, value: string, opts?: { ttl?: number }) => {
          if (opts?.ttl !== undefined && opts.ttl < 60) return; // KV: refused, swallowed by the provider
          await memory.set(key, value, opts);
        },
      });
      const runtime = { cache: kvLike, rateLimiter: new MemoryRateLimiter() };
      let probes = 0;
      const verifier = new StaticCaptchaVerifier({});
      verifier.probe = async () => {
        probes += 1;
        return 'up';
      };
      for (let i = 0; i < 3; i += 1) {
        expect(refusal(await evaluateCaptcha(deps({ token: undefined, runtime, verifier }))).code).toBe('CAPTCHA_REQUIRED');
      }
      expect(probes).toBe(1);
    });

    it('the remembered provider state is per site: one site\'s misconfigured secret does not mark another down', async () => {
      const runtime = { cache: new MemoryCacheProvider(), rateLimiter: new MemoryRateLimiter() };
      const verifier = new StaticCaptchaVerifier({ bad: { outcome: 'unavailable', reason: 'misconfigured', errorCodes: [] } });
      // Site B names a secret it is not bound to: an outage for B only.
      expect(await evaluateCaptcha(deps({ token: 'bad', runtime, verifier, siteId: 'site_b' }))).toEqual({ kind: 'degraded' });
      // Site A, same secret name, provider up: a missing token is still required.
      expect(refusal(await evaluateCaptcha(deps({ token: undefined, runtime, verifier, siteId: 'site_a' }))).code).toBe('CAPTCHA_REQUIRED');
    });

    it('passes the site to the verifier, so the secret binding is checked at verify time', async () => {
      const verifier = new StaticCaptchaVerifier({ good: PASS });
      await evaluateCaptcha(deps({ verifier, siteId: 'site_x' }));
      expect(verifier.calls[0]?.siteId).toBe('site_x');
    });

    it('a runtime without a verifier is an outage, not a bypass', async () => {
      expect(await evaluateCaptcha(deps({ verifier: undefined }))).toEqual({ kind: 'degraded' });
      expect(refusal(await evaluateCaptcha(deps({ verifier: undefined, policy: { ...ON, failurePolicy: 'fail_closed' } }))).code)
        .toBe('CAPTCHA_UNAVAILABLE');
    });

    it('an unreadable setting applies the stricter limits instead of opening or closing the door', async () => {
      const runtime = { cache: new MemoryCacheProvider(), rateLimiter: new MemoryRateLimiter() };
      const out: string[] = [];
      for (let i = 0; i < DEFAULT_DEGRADED_LIMIT.maxPerWindow + 1; i += 1) {
        const d = await evaluateCaptcha(deps({ policy: 'unreadable', token: undefined, runtime }));
        out.push(d.kind === 'refuse' ? d.code : d.kind);
      }
      expect(out.slice(0, -1).every((k) => k === 'degraded')).toBe(true);
      expect(out.at(-1)).toBe('RATE_LIMITED');
    });
  });

  it('defers instead of refusing a token-less staff-realm request (decided once the account is known)', async () => {
    expect(await evaluateCaptcha(deps({ token: undefined, deferWithoutToken: true }))).toEqual({ kind: 'deferred' });
    // A token is still checked when one is sent.
    expect(refusal(await evaluateCaptcha(deps({ token: 'forged', deferWithoutToken: true }))).code).toBe('CAPTCHA_INVALID');
    expect(await evaluateCaptcha(deps({ policy: CAPTCHA_OFF, token: undefined, deferWithoutToken: true }))).toEqual({ kind: 'off' });
    // A staff-realm request never spends the degraded budget, even when the
    // setting cannot be read: Studio sign-in stays exactly as before.
    expect(await evaluateCaptcha(deps({ policy: 'unreadable', token: undefined, deferWithoutToken: true }))).toEqual({ kind: 'off' });
  });
});

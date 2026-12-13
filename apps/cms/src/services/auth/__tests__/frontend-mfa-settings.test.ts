import { describe, expect, it } from 'vitest';
import { settings, type Database } from '@lumibase/database';
import { createMiniDb } from '../../../test-utils/mini-drizzle-db';
import {
  FRONTEND_MFA_OFF,
  FrontendPolicyUnavailableError,
  decideFrontendLogin,
  frontendMethods,
  isFrontendOriginUrl,
  loadFrontendMfaPolicy,
  offersEmailOtp,
  parseFrontendMfaSetting,
  passwordlessEnabled,
  resolveFrontendRp,
  validateFrontendMfaSetting,
  type FrontendMfaPolicy,
} from '../frontend-mfa-settings';
import { assertSettingWritable, SettingWriteError } from '../../settings-write-guard';

const policy = (p: Partial<FrontendMfaPolicy>): FrontendMfaPolicy => ({ ...FRONTEND_MFA_OFF, ...p });

describe('auth.frontendMfa parse', () => {
  it.each([undefined, null, 'required', 42, [], {}, { mode: 'always' }, { mode: 'required', extra: true }])(
    'absent or malformed %j reads as off',
    (value) => {
      expect(parseFrontendMfaSetting(value)).toEqual(FRONTEND_MFA_OFF);
    },
  );

  it('reads a full setting and normalizes origins', () => {
    expect(parseFrontendMfaSetting({
      mode: 'optional',
      passkeys: true,
      emailOtp: true,
      origins: ['https://shop.example.com/', 'https://www.example.com'],
      rpId: 'Example.com',
    })).toEqual({
      mode: 'optional',
      passkeys: true,
      emailOtp: true,
      passwordless: false,
      origins: ['https://shop.example.com', 'https://www.example.com'],
      rpId: 'example.com',
    });
  });

  it.each([
    [{ mode: 'optional', origins: ['http://shop.example.com'] }, 'https'],
    [{ mode: 'optional', origins: ['https://shop.example.com/path'] }, 'origin'],
    [{ mode: 'optional', origins: ['https://evil.test'], rpId: 'example.com' }, 'RP ID'],
    [{ mode: 'optional', origins: ['https://a.example.com', 'https://b.other.com'] }, 'RP ID'],
    [{ mode: 'optional', passkeys: true }, 'origin'],
    [{ mode: 'optional', emailOtp: 'yes' }, 'boolean'],
    [{ mode: 'optional', rpId: 'not a host' }, 'host'],
  ])('refuses %j', (value, hint) => {
    const r = validateFrontendMfaSetting(value);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problem).toContain(hint);
  });

  it('allows http on loopback, like the Studio RP', () => {
    expect(validateFrontendMfaSetting({ mode: 'optional', passkeys: true, origins: ['http://localhost:3000'] }).ok).toBe(true);
  });

  it('is validated on write through the settings store', () => {
    expect(() => assertSettingWritable('auth.frontendMfa', { mode: 'bogus' })).toThrow(SettingWriteError);
    try {
      assertSettingWritable('auth.frontendMfa', { mode: 'bogus' });
    } catch (err) {
      expect((err as SettingWriteError).code).toBe('SETTING_INVALID');
      expect((err as SettingWriteError).status).toBe(400);
    }
    expect(() => assertSettingWritable('auth.frontendMfa', { mode: 'required', emailOtp: true })).not.toThrow();
    // Other keys are untouched by the new rule.
    expect(() => assertSettingWritable('auth.registration', { anything: 1 })).not.toThrow();
  });
});

describe('loadFrontendMfaPolicy', () => {
  it('reads the site row, scoped by site', async () => {
    const mini = createMiniDb();
    mini.seed(settings, [
      { siteId: 'site-a', key: 'auth.frontendMfa', value: { mode: 'required' } },
      { siteId: 'site-b', key: 'auth.frontendMfa', value: { mode: 'risk' } },
    ]);
    expect((await loadFrontendMfaPolicy(mini.db as Database, 'site-a')).mode).toBe('required');
    expect((await loadFrontendMfaPolicy(mini.db as Database, 'site-c')).mode).toBe('off');
  });

  it('a read failure throws (the frontend path answers 503)', async () => {
    const db = { select: () => { throw new Error('db down'); } } as unknown as Database;
    await expect(loadFrontendMfaPolicy(db, 'site-a')).rejects.toBeInstanceOf(FrontendPolicyUnavailableError);
  });
});

describe('site relying party', () => {
  it('defaults the RP ID to the host of the first origin', () => {
    expect(resolveFrontendRp(policy({ mode: 'optional', passkeys: true, origins: ['https://shop.example.com'] }))).toEqual({
      rpId: 'shop.example.com',
      rpName: 'LumiBase',
      origins: ['https://shop.example.com'],
    });
  });

  it('uses an explicit RP ID shared by every origin', () => {
    const rp = resolveFrontendRp(
      policy({ mode: 'optional', origins: ['https://shop.example.com', 'https://example.com'], rpId: 'example.com' }),
      'Shop',
    );
    expect(rp).toEqual({ rpId: 'example.com', rpName: 'Shop', origins: ['https://shop.example.com', 'https://example.com'] });
  });

  it('is unresolvable with no origin, or an origin off the RP ID', () => {
    expect(resolveFrontendRp(policy({ mode: 'optional' }))).toBeNull();
    // Built by hand (the validator would refuse it): fail closed, never guess.
    expect(resolveFrontendRp(policy({ mode: 'optional', origins: ['https://a.test', 'https://b.test'] }))).toBeNull();
  });

  it('accepts a redirect only on a configured origin', () => {
    const p = policy({ mode: 'optional', emailOtp: true, origins: ['https://shop.example.com'] });
    expect(isFrontendOriginUrl(p, 'https://shop.example.com/account?x=1')).toBe(true);
    expect(isFrontendOriginUrl(p, 'https://evil.test/account')).toBe(false);
    expect(isFrontendOriginUrl(p, 'https://user:pw@shop.example.com/')).toBe(false);
    expect(isFrontendOriginUrl(p, 'javascript:alert(1)')).toBe(false);
  });
});

describe('frontend login decision', () => {
  const none = { totp: false, sitePasskeys: 0, anomalyTriggered: false };

  it('off: always issues, offers nothing', () => {
    expect(decideFrontendLogin({ policy: FRONTEND_MFA_OFF, ...none, totp: true, anomalyTriggered: true })).toEqual({ action: 'issue' });
    expect(frontendMethods({ policy: FRONTEND_MFA_OFF, totp: true, sitePasskeys: 2 })).toEqual([]);
  });

  it('optional: challenges only a user with a TOTP or a site passkey', () => {
    const p = policy({ mode: 'optional', passkeys: true, emailOtp: true, origins: ['https://shop.example.com'] });
    expect(decideFrontendLogin({ policy: p, ...none })).toEqual({ action: 'issue' });
    expect(decideFrontendLogin({ policy: p, ...none, totp: true })).toEqual({ action: 'challenge', methods: ['totp'] });
    expect(decideFrontendLogin({ policy: p, ...none, sitePasskeys: 1 })).toEqual({ action: 'challenge', methods: ['webauthn'] });
    // Passkeys off for the site: a site passkey is not a factor.
    expect(decideFrontendLogin({ policy: { ...p, passkeys: false }, ...none, sitePasskeys: 1 })).toEqual({ action: 'issue' });
  });

  it('required: always challenges, and email OTP is always offered', () => {
    const p = policy({ mode: 'required' });
    expect(offersEmailOtp(p)).toBe(true);
    expect(decideFrontendLogin({ policy: p, ...none })).toEqual({ action: 'challenge', methods: ['email_otp'] });
    expect(decideFrontendLogin({ policy: p, ...none, totp: true })).toEqual({ action: 'challenge', methods: ['totp'] });
  });

  it('risk: challenges only when the anomaly detector triggered', () => {
    const p = policy({ mode: 'risk', emailOtp: true });
    expect(decideFrontendLogin({ policy: p, ...none, totp: true })).toEqual({ action: 'issue' });
    expect(decideFrontendLogin({ policy: p, ...none, anomalyTriggered: true })).toEqual({ action: 'challenge', methods: ['email_otp'] });
    // Triggered, no factor and no email code: refused, never issued.
    expect(decideFrontendLogin({ policy: { ...p, emailOtp: false }, ...none, anomalyTriggered: true })).toEqual({ action: 'refuse' });
  });

  it('passwordless is its own switch, and only with mode optional', () => {
    expect(passwordlessEnabled(policy({ mode: 'optional', emailOtp: true }))).toBe(false);
    expect(passwordlessEnabled(policy({ mode: 'optional', passwordless: true }))).toBe(true);
    for (const mode of ['required', 'risk', 'off']) {
      expect(validateFrontendMfaSetting({ mode, passwordless: true }).ok).toBe(false);
    }
  });
});

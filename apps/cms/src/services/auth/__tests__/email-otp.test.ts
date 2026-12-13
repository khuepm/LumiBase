import { describe, expect, it } from 'vitest';
import { MemoryCacheProvider, type CacheProvider } from '@lumibase/runtime';
import {
  EMAIL_OTP_MAX_ATTEMPTS,
  EMAIL_OTP_TTL_SECONDS,
  generateEmailOtp,
  issueEmailOtp,
  passwordlessOtpKey,
  secondFactorOtpKey,
  verifyEmailOtp,
} from '../email-otp';
import { consumeLoginLink, issueLoginLink, LOGIN_LINK_TTL_SECONDS } from '../login-link';

const SECRET = 'otp-test-secret-0123456789';
const KEY = secondFactorOtpKey('jti-1');

function wrong(code: string): string {
  return code === '000000' ? '111111' : '000000';
}

describe('email OTP store', () => {
  it('generates six digits', () => {
    for (let i = 0; i < 50; i++) expect(generateEmailOtp()).toMatch(/^\d{6}$/);
  });

  it('never stores the code in clear', async () => {
    const cache = new MemoryCacheProvider();
    const code = await issueEmailOtp(cache, KEY, SECRET, 'usr_1');
    const raw = await cache.get<unknown>(KEY);
    expect(JSON.stringify(raw)).not.toContain(code);
  });

  it('a right code verifies once (single use)', async () => {
    const cache = new MemoryCacheProvider();
    const code = await issueEmailOtp(cache, KEY, SECRET, 'usr_1');
    expect(await verifyEmailOtp(cache, KEY, code, SECRET)).toEqual({ ok: true, userId: 'usr_1' });
    expect(await verifyEmailOtp(cache, KEY, code, SECRET)).toEqual({ ok: false, reason: 'missing' });
  });

  it('two concurrent redemptions: one wins', async () => {
    const cache = new MemoryCacheProvider();
    const code = await issueEmailOtp(cache, KEY, SECRET, 'usr_1');
    const results = await Promise.all([verifyEmailOtp(cache, KEY, code, SECRET), verifyEmailOtp(cache, KEY, code, SECRET)]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
  });

  it('expires after 10 minutes', async () => {
    expect(EMAIL_OTP_TTL_SECONDS).toBe(600);
    const cache = new MemoryCacheProvider();
    const now = Date.now();
    const code = await issueEmailOtp(cache, KEY, SECRET, 'usr_1', now);
    expect(await verifyEmailOtp(cache, KEY, code, SECRET, now + 600_001)).toEqual({ ok: false, reason: 'expired' });
  });

  it(`locks after ${EMAIL_OTP_MAX_ATTEMPTS} attempts, even for the right code`, async () => {
    const cache = new MemoryCacheProvider();
    const code = await issueEmailOtp(cache, KEY, SECRET, 'usr_1');
    for (let i = 0; i < EMAIL_OTP_MAX_ATTEMPTS - 1; i++) {
      expect(await verifyEmailOtp(cache, KEY, wrong(code), SECRET)).toEqual({ ok: false, reason: 'invalid' });
    }
    // The fifth wrong guess spends the last attempt and deletes the code.
    expect(await verifyEmailOtp(cache, KEY, wrong(code), SECRET)).toEqual({ ok: false, reason: 'invalid' });
    expect((await verifyEmailOtp(cache, KEY, code, SECRET)).ok).toBe(false);
  });

  it('a code is bound to its key and its secret', async () => {
    const cache = new MemoryCacheProvider();
    const code = await issueEmailOtp(cache, KEY, SECRET, 'usr_1');
    expect((await verifyEmailOtp(cache, secondFactorOtpKey('jti-2'), code, SECRET)).ok).toBe(false);
    expect(await verifyEmailOtp(cache, KEY, code, 'another-secret')).toEqual({ ok: false, reason: 'invalid' });
  });

  it('a new code replaces the old one and resets the attempts', async () => {
    const cache = new MemoryCacheProvider();
    const first = await issueEmailOtp(cache, KEY, SECRET, 'usr_1');
    await verifyEmailOtp(cache, KEY, wrong(first), SECRET);
    const second = await issueEmailOtp(cache, KEY, SECRET, 'usr_1');
    if (first !== second) expect((await verifyEmailOtp(cache, KEY, first, SECRET)).ok).toBe(false);
    const third = await issueEmailOtp(cache, KEY, SECRET, 'usr_1');
    expect(await verifyEmailOtp(cache, KEY, third, SECRET)).toEqual({ ok: true, userId: 'usr_1' });
  });

  it('fails closed when the cache cannot count', async () => {
    const cache = new MemoryCacheProvider();
    const code = await issueEmailOtp(cache, KEY, SECRET, 'usr_1');
    const broken = Object.assign(Object.create(cache) as CacheProvider, {
      increment: () => Promise.reject(new Error('down')),
    });
    expect(await verifyEmailOtp(broken, KEY, code, SECRET)).toEqual({ ok: false, reason: 'unavailable' });
  });

  it('passwordless keys are per site', async () => {
    expect(await passwordlessOtpKey('site-a', 'usr_1')).not.toBe(await passwordlessOtpKey('site-b', 'usr_1'));
  });
});

describe('login link store', () => {
  it('redeems once, on its own site only', async () => {
    const cache = new MemoryCacheProvider();
    const token = await issueLoginLink(cache, 'site-a', 'usr_1');
    expect(await consumeLoginLink(cache, 'site-b', token)).toBeNull();
    expect(await consumeLoginLink(cache, 'site-a', token)).toBe('usr_1');
    expect(await consumeLoginLink(cache, 'site-a', token)).toBeNull();
  });

  it('expires', async () => {
    const cache = new MemoryCacheProvider();
    const now = Date.now();
    const token = await issueLoginLink(cache, 'site-a', 'usr_1', now);
    expect(await consumeLoginLink(cache, 'site-a', token, now + LOGIN_LINK_TTL_SECONDS * 1000 + 1)).toBeNull();
  });
});

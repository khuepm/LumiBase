import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { MemoryRateLimiter } from '@lumibase/runtime';

import {
  checkRecoveryRateLimit,
  recoveryRateLimitHeaders,
  __resetRecoveryRateLimitForTests,
  RECOVERY_RATE_LIMIT,
  RECOVERY_RATE_WINDOW_SECONDS,
  RECOVERY_RATE_LIMIT_CODE,
  RECOVERY_MAIL_LIMIT,
  RECOVERY_MAIL_WINDOW_SECONDS,
  RECOVERY_UNRESOLVED_WINDOW_SECONDS,
  takeRecoveryMail,
} from '../rate-limit';

const IP = '203.0.113.7';
const OTHER_IP = '198.51.100.42';

let now = 1_000_000;
let limiter: MemoryRateLimiter;

beforeEach(() => {
  __resetRecoveryRateLimitForTests();
  now = 1_000_000;
  limiter = new MemoryRateLimiter(undefined, () => now);
});

afterEach(() => {
  __resetRecoveryRateLimitForTests();
});

describe('checkRecoveryRateLimit — budget within a window (Req 14.8)', () => {
  it('allows the first 3 requests with remaining counting down 2, 1, 0', async () => {
    const first = await checkRecoveryRateLimit(limiter, IP);
    expect(first.allowed).toBe(true);
    expect(first.remaining).toBe(2);
    expect(first.retryAfterSeconds).toBeUndefined();

    const second = await checkRecoveryRateLimit(limiter, IP);
    expect(second.allowed).toBe(true);
    expect(second.remaining).toBe(1);

    const third = await checkRecoveryRateLimit(limiter, IP);
    expect(third.allowed).toBe(true);
    expect(third.remaining).toBe(0);
  });

  it('denies the 4th request with retryAfterSeconds', async () => {
    await checkRecoveryRateLimit(limiter, IP);
    await checkRecoveryRateLimit(limiter, IP);
    await checkRecoveryRateLimit(limiter, IP);

    const fourth = await checkRecoveryRateLimit(limiter, IP);
    expect(fourth.allowed).toBe(false);
    expect(fourth.remaining).toBe(0);
    expect(fourth.retryAfterSeconds).toBeGreaterThan(0);
    expect(fourth.retryAfterSeconds).toBeLessThanOrEqual(RECOVERY_RATE_WINDOW_SECONDS);
  });

  it('never allows more than RECOVERY_RATE_LIMIT requests in one window', async () => {
    let allowedCount = 0;
    for (let i = 0; i < 10; i += 1) {
      if ((await checkRecoveryRateLimit(limiter, IP)).allowed) allowedCount += 1;
    }
    expect(allowedCount).toBe(RECOVERY_RATE_LIMIT);
  });
});

describe('checkRecoveryRateLimit — per-IP isolation (Req 14.8)', () => {
  it('tracks budgets independently per IP', async () => {
    await checkRecoveryRateLimit(limiter, IP);
    await checkRecoveryRateLimit(limiter, IP);
    await checkRecoveryRateLimit(limiter, IP);
    expect((await checkRecoveryRateLimit(limiter, IP)).allowed).toBe(false);

    const other = await checkRecoveryRateLimit(limiter, OTHER_IP);
    expect(other.allowed).toBe(true);
    expect(other.remaining).toBe(2);
  });
});

describe('checkRecoveryRateLimit — window reset (Req 14.8)', () => {
  it('opens a fresh window after RECOVERY_RATE_WINDOW_SECONDS elapses', async () => {
    await checkRecoveryRateLimit(limiter, IP);
    await checkRecoveryRateLimit(limiter, IP);
    await checkRecoveryRateLimit(limiter, IP);
    expect((await checkRecoveryRateLimit(limiter, IP)).allowed).toBe(false);

    now += RECOVERY_RATE_WINDOW_SECONDS * 1000 + 1;
    const reopened = await checkRecoveryRateLimit(limiter, IP);
    expect(reopened.allowed).toBe(true);
    expect(reopened.remaining).toBe(2);
  });
});

describe('checkRecoveryRateLimit — SHARED counter across endpoints (Req 14.8)', () => {
  it('combines /recover and /forgot-path into one budget', async () => {
    const recover1 = await checkRecoveryRateLimit(limiter, IP);
    const forgot1 = await checkRecoveryRateLimit(limiter, IP);
    const recover2 = await checkRecoveryRateLimit(limiter, IP);
    expect(recover1.allowed).toBe(true);
    expect(forgot1.allowed).toBe(true);
    expect(recover2.allowed).toBe(true);

    const forgot2 = await checkRecoveryRateLimit(limiter, IP);
    expect(forgot2.allowed).toBe(false);
  });
});

describe('checkRecoveryRateLimit — an IPv6 client counts by its /64', () => {
  it('gives every address of one /64 the same budget', async () => {
    for (let i = 1; i <= RECOVERY_RATE_LIMIT; i += 1) {
      expect((await checkRecoveryRateLimit(limiter, `2001:db8:1:2::${i.toString(16)}`)).allowed).toBe(true);
    }
    // A fresh /128 of the same end site is not a fresh budget.
    expect((await checkRecoveryRateLimit(limiter, '2001:db8:1:2:aaaa:bbbb:cccc:dddd')).allowed).toBe(false);
    // Another /64 is another client.
    expect((await checkRecoveryRateLimit(limiter, '2001:db8:1:3::1')).allowed).toBe(true);
  });
});

describe('checkRecoveryRateLimit — clients with no resolvable address', () => {
  it('a burst from anyone holds the shared bucket for a minute, not an hour', async () => {
    const results = [];
    for (let i = 0; i < 5; i += 1) results.push((await checkRecoveryRateLimit(limiter, 'unknown')).allowed);
    expect(results).toEqual([true, false, false, false, false]);
    const denied = await checkRecoveryRateLimit(limiter, 'unknown');
    expect(denied.retryAfterSeconds).toBeLessThanOrEqual(RECOVERY_UNRESOLVED_WINDOW_SECONDS);

    // The admin, one minute later, is let through: the burst bought no more than that.
    now += RECOVERY_UNRESOLVED_WINDOW_SECONDS * 1000 + 1;
    expect((await checkRecoveryRateLimit(limiter, 'unknown')).allowed).toBe(true);
  });

  it('requests to the step that needs no secret take nothing from the steps that do', async () => {
    for (let i = 0; i < 5; i += 1) await checkRecoveryRateLimit(limiter, 'unknown', 'forgot-path');
    expect((await checkRecoveryRateLimit(limiter, 'unknown', 'recover')).allowed).toBe(true);
    expect((await checkRecoveryRateLimit(limiter, 'unknown', 'reset-password')).allowed).toBe(true);
    // Each step is still one bucket for everyone without an address.
    expect((await checkRecoveryRateLimit(limiter, 'unknown', 'recover')).allowed).toBe(false);
  });

  it('is still bounded over an hour', async () => {
    let allowed = 0;
    // Ten requests every second for an hour.
    for (let second = 0; second < RECOVERY_RATE_WINDOW_SECONDS; second += 1) {
      now += 1000;
      for (let i = 0; i < 10; i += 1) if ((await checkRecoveryRateLimit(limiter, 'unknown')).allowed) allowed += 1;
    }
    expect(allowed).toBeLessThanOrEqual(RECOVERY_RATE_WINDOW_SECONDS / RECOVERY_UNRESOLVED_WINDOW_SECONDS);
  });

  it('does not touch the budget of a client whose address is known', async () => {
    for (let i = 0; i < 5; i += 1) await checkRecoveryRateLimit(limiter, 'unknown');
    expect((await checkRecoveryRateLimit(limiter, IP)).remaining).toBe(RECOVERY_RATE_LIMIT - 1);
  });
});

describe('takeRecoveryMail — bound on the mail, not on the caller', () => {
  it('allows RECOVERY_MAIL_LIMIT a day for one admin and then refuses', async () => {
    const taken = [];
    for (let i = 0; i < RECOVERY_MAIL_LIMIT + 3; i += 1) taken.push(await takeRecoveryMail(limiter, 'usr_boot'));
    expect(taken.filter(Boolean)).toHaveLength(RECOVERY_MAIL_LIMIT);
    expect(taken.slice(RECOVERY_MAIL_LIMIT)).toEqual([false, false, false]);

    now += RECOVERY_MAIL_WINDOW_SECONDS * 1000 + 1;
    expect(await takeRecoveryMail(limiter, 'usr_boot')).toBe(true);
  });

  it('refuses when the limiter cannot answer', async () => {
    const down = { consume: async () => Promise.reject(new Error('redis is down')) };
    expect(await takeRecoveryMail(down, 'usr_boot')).toBe(false);
    // A count kept by one instance bounds nothing where there are many.
    const local = { consume: async () => ({ allowed: true, remaining: 2, resetAt: 0, perInstance: true as const }) };
    expect(await takeRecoveryMail(local, 'usr_boot')).toBe(false);
  });
});

describe('recoveryRateLimitHeaders', () => {
  it('builds Retry-After header bag', () => {
    expect(recoveryRateLimitHeaders(120)).toEqual({ 'Retry-After': '120' });
  });

  it('exports the shared error code constant', () => {
    expect(RECOVERY_RATE_LIMIT_CODE).toBe('RATE_LIMITED');
  });
});

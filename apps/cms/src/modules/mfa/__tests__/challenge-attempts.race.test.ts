import { describe, expect, it } from 'vitest';
import { CounterUnavailableError, MemoryCacheProvider } from '@lumibase/runtime';
import type { CacheProvider } from '@lumibase/runtime';

import {
  MFA_CHALLENGE_MAX_ATTEMPTS,
  completeMfaChallenge,
  takeMfaChallengeAttempt,
} from '../totp-service';

/**
 * MFA challenge attempts under concurrency (#1250, item 10; independent
 * review of #1251). The per-challenge budget and the one-session claim must
 * hold when requests for one challenge arrive together, whichever factor
 * endpoint each one hits (they share the challenge's keys).
 */

describe('MFA challenge attempts under concurrency', () => {
  it('parallel attempts on one challenge never exceed the budget', async () => {
    const cache = new MemoryCacheProvider();
    const verdicts = await Promise.all(Array.from({ length: 20 }, () => takeMfaChallengeAttempt(cache, 'jti-a')));
    expect(verdicts.filter(Boolean)).toHaveLength(MFA_CHALLENGE_MAX_ATTEMPTS);
    // Spent once the budget is gone.
    expect(await takeMfaChallengeAttempt(cache, 'jti-a')).toBe(false);
  });

  it('two right answers sent together open at most one session', async () => {
    const cache = new MemoryCacheProvider();
    expect(await takeMfaChallengeAttempt(cache, 'jti-b')).toBe(true);
    expect(await takeMfaChallengeAttempt(cache, 'jti-b')).toBe(true);
    const claims = await Promise.all([completeMfaChallenge(cache, 'jti-b'), completeMfaChallenge(cache, 'jti-b')]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    // A completed challenge takes no further attempt, from any factor endpoint.
    expect(await takeMfaChallengeAttempt(cache, 'jti-b')).toBe(false);
  });

  it('challenges are counted independently', async () => {
    const cache = new MemoryCacheProvider();
    for (let i = 0; i < MFA_CHALLENGE_MAX_ATTEMPTS; i++) await takeMfaChallengeAttempt(cache, 'jti-c');
    expect(await takeMfaChallengeAttempt(cache, 'jti-c')).toBe(false);
    expect(await takeMfaChallengeAttempt(cache, 'jti-d')).toBe(true);
  });

  /** A memory cache whose counter (and, optionally, get/set) behave as given. */
  function cacheWith(overrides: Partial<Record<'increment' | 'get' | 'set', (...args: unknown[]) => Promise<unknown>>>): CacheProvider {
    const memory = new MemoryCacheProvider();
    return new Proxy(memory, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && prop in overrides) return overrides[prop as keyof typeof overrides];
        const value = Reflect.get(target, prop, receiver) as unknown;
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    }) as CacheProvider;
  }

  it('a deployment without a counter falls back to one attempt per challenge', async () => {
    // Workers without the counter Durable Object: `increment` is absent by design.
    const noCounter = cacheWith({ increment: async () => { throw new CounterUnavailableError(); } });
    expect(await takeMfaChallengeAttempt(noCounter, 'jti-e')).toBe(true);
    expect(await completeMfaChallenge(noCounter, 'jti-e')).toBe(true);
    expect(await takeMfaChallengeAttempt(noCounter, 'jti-e')).toBe(false);
  });

  it('a counter that fails (Redis unreachable or reconnecting) refuses: no attempt, no session', async () => {
    // RedisCacheProvider while Redis is down: `increment` throws, while `get`
    // swallows the error into a miss and `set` swallows it into a no-op. The
    // single-use fallback then let every attempt and every right answer through.
    const down = cacheWith({
      increment: async () => { throw new Error("Stream isn't writeable and enableOfflineQueue options is false"); },
      get: async () => null,
      set: async () => undefined,
    });
    const verdicts = await Promise.all(Array.from({ length: 20 }, () => takeMfaChallengeAttempt(down, 'jti-f')));
    expect(verdicts.filter(Boolean)).toHaveLength(0);
    expect(await completeMfaChallenge(down, 'jti-f')).toBe(false);
  });
});

/** The Docker runtime's cache (Redis INCRBY). Skipped without REDIS_URL. */
describe.skipIf(!process.env.REDIS_URL)('MFA challenge attempts under concurrency — Redis', () => {
  it('parallel attempts and parallel right answers on one challenge', async () => {
    const { RedisCacheProvider } = await import('@lumibase/runtime/docker');
    const cache = new RedisCacheProvider(process.env.REDIS_URL!);
    // A connected client, as in a running server (lazyConnect connects on first use).
    await cache.get('warm-up');
    const jti = `race-${crypto.randomUUID()}`;
    const verdicts = await Promise.all(Array.from({ length: 20 }, () => takeMfaChallengeAttempt(cache, jti)));
    expect(verdicts.filter(Boolean)).toHaveLength(MFA_CHALLENGE_MAX_ATTEMPTS);

    const jti2 = `race-${crypto.randomUUID()}`;
    expect(await takeMfaChallengeAttempt(cache, jti2)).toBe(true);
    const claims = await Promise.all(Array.from({ length: 5 }, () => completeMfaChallenge(cache, jti2)));
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(await takeMfaChallengeAttempt(cache, jti2)).toBe(false);
  });
});

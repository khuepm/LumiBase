import { describe, expect, it } from 'vitest';

import {
  AuthRealmSchema,
  DEFAULT_PASSWORD_POLICY,
  IdentityPoolPolicySchema,
  mergeLockoutPolicy,
  mergePasswordPolicy,
  mergeTtlSeconds,
  parseIdentityPoolPolicy,
  type PasswordPolicy,
} from '../index';

const instance: PasswordPolicy = { ...DEFAULT_PASSWORD_POLICY, minLength: 12, requireSpecial: false, minStrength: 2 };

describe('identity pool policy (#1202)', () => {
  it('no pool policy leaves the instance policy untouched', () => {
    expect(mergePasswordPolicy(instance, {})).toBe(instance);
    expect(mergePasswordPolicy(instance, null)).toBe(instance);
    const lockout = { userMaxFailedAttempts: 5, userLockoutDurationSeconds: 900, ipMaxFailedAttempts: 20 };
    expect(mergeLockoutPolicy(lockout, undefined)).toBe(lockout);
    expect(mergeTtlSeconds(3600, undefined)).toBe(3600);
  });

  it('a pool can only tighten the password policy', () => {
    const merged = mergePasswordPolicy(instance, {
      password: { minLength: 8, requireSpecial: true, requireDigit: false, minStrength: 4, breachCheck: true },
    });
    expect(merged.minLength).toBe(12); // looser value ignored
    expect(merged.requireSpecial).toBe(true); // stricter value applied
    expect(merged.requireDigit).toBe(instance.requireDigit); // cannot be switched off
    expect(merged.minStrength).toBe(4);
    expect(merged.breachCheck).toBe(true);
    expect(mergePasswordPolicy(instance, { password: { minLength: 20 } }).minLength).toBe(20);
  });

  it('a pool can only tighten lockout and session lifetimes', () => {
    const lockout = { userMaxFailedAttempts: 5, userLockoutDurationSeconds: 900, ipMaxFailedAttempts: 20 };
    expect(mergeLockoutPolicy(lockout, { lockout: { userMaxFailedAttempts: 10, userLockoutDurationSeconds: 60 } }))
      .toEqual(lockout);
    expect(mergeLockoutPolicy(lockout, { lockout: { userMaxFailedAttempts: 3, userLockoutDurationSeconds: 3600 } }))
      .toEqual({ ...lockout, userMaxFailedAttempts: 3, userLockoutDurationSeconds: 3600 });
    expect(mergeTtlSeconds(3600, 600)).toBe(600);
    expect(mergeTtlSeconds(600, 3600)).toBe(600);
  });

  it('rejects unknown keys and out-of-range values; a malformed stored row means no override', () => {
    expect(IdentityPoolPolicySchema.safeParse({ password: { minLength: 4 } }).success).toBe(false);
    expect(IdentityPoolPolicySchema.safeParse({ lockout: { userMaxFailedAttempts: 1 } }).success).toBe(false);
    expect(IdentityPoolPolicySchema.safeParse({ other: true }).success).toBe(false);
    expect(parseIdentityPoolPolicy({ password: { minLength: 4 } })).toEqual({});
    expect(parseIdentityPoolPolicy(null)).toEqual({});
  });

  it('names exactly two realms', () => {
    expect(AuthRealmSchema.options).toEqual(['studio', 'frontend']);
  });
});

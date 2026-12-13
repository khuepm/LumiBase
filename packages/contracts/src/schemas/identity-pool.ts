import { z } from 'zod';

import {
  PASSWORD_POLICY_MIN_LENGTH_CEILING,
  PASSWORD_POLICY_MIN_LENGTH_FLOOR,
  type PasswordPolicy,
} from './password-policy';

/**
 * Identity pools (#1202): separate end-user populations on one instance.
 *
 * A pool may carry its own password, lockout and session rules. Every rule is
 * optional and is merged with the instance policy as the STRICTER of the two,
 * so a pool can only ever tighten what the instance enforces:
 *
 *   - password: the larger `minLength` / `minStrength`; a `require*` or
 *     `breachCheck` flag is on when either side turns it on;
 *   - lockout: the smaller failure threshold, the longer lockout;
 *   - session: the shorter frontend access/refresh lifetime.
 */

/** Well-known id of the default pool (seeded by migration 0080). */
export const DEFAULT_IDENTITY_POOL_ID = '__default__';

/** Realm a public auth request names. Without one, a pooled site means `frontend`. */
export const AuthRealmSchema = z.enum(['studio', 'frontend']);
export type AuthRealm = z.infer<typeof AuthRealmSchema>;

export const IdentityPoolPasswordPolicySchema = z
  .object({
    minLength: z.number().int().min(PASSWORD_POLICY_MIN_LENGTH_FLOOR).max(PASSWORD_POLICY_MIN_LENGTH_CEILING),
    requireLowercase: z.boolean(),
    requireUppercase: z.boolean(),
    requireDigit: z.boolean(),
    requireSpecial: z.boolean(),
    minStrength: z.number().int().min(0).max(4),
    breachCheck: z.boolean(),
  })
  .partial()
  .strict();

export const IdentityPoolLockoutPolicySchema = z
  .object({
    /** Same bounds as the instance lockout policy. */
    userMaxFailedAttempts: z.number().int().min(3).max(20),
    userLockoutDurationSeconds: z.number().int().min(60).max(86_400),
  })
  .partial()
  .strict();

export const IdentityPoolSessionPolicySchema = z
  .object({
    /** Frontend access-token lifetime, seconds (1 minute .. 30 days). */
    accessTtlSeconds: z.number().int().min(60).max(30 * 86_400),
    /** Frontend refresh-token lifetime, seconds (5 minutes .. 1 year). */
    refreshTtlSeconds: z.number().int().min(300).max(365 * 86_400),
  })
  .partial()
  .strict();

export const IdentityPoolPolicySchema = z
  .object({
    password: IdentityPoolPasswordPolicySchema.optional(),
    lockout: IdentityPoolLockoutPolicySchema.optional(),
    session: IdentityPoolSessionPolicySchema.optional(),
  })
  .strict();
export type IdentityPoolPolicy = z.infer<typeof IdentityPoolPolicySchema>;

export const CreateIdentityPoolSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    policy: IdentityPoolPolicySchema.default({}),
  })
  .strict();

export const UpdateIdentityPoolSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    policy: IdentityPoolPolicySchema.optional(),
  })
  .strict();

export const SetSiteIdentityPoolSchema = z
  .object({
    /** Null (or the default pool id) puts the site's end users back in the default pool. */
    poolId: z.string().min(1).nullable(),
  })
  .strict();

/** Parse a stored pool policy; a malformed row is treated as "no override". */
export function parseIdentityPoolPolicy(raw: unknown): IdentityPoolPolicy {
  const parsed = IdentityPoolPolicySchema.safeParse(raw ?? {});
  return parsed.success ? parsed.data : {};
}

/** Instance password policy tightened by a pool's overrides. Never looser. */
export function mergePasswordPolicy(instance: PasswordPolicy, pool: IdentityPoolPolicy | null | undefined): PasswordPolicy {
  const p = pool?.password;
  if (!p) return instance;
  return {
    minLength: Math.max(instance.minLength, p.minLength ?? instance.minLength),
    requireLowercase: instance.requireLowercase || p.requireLowercase === true,
    requireUppercase: instance.requireUppercase || p.requireUppercase === true,
    requireDigit: instance.requireDigit || p.requireDigit === true,
    requireSpecial: instance.requireSpecial || p.requireSpecial === true,
    minStrength: Math.max(instance.minStrength, p.minStrength ?? instance.minStrength),
    breachCheck: instance.breachCheck || p.breachCheck === true,
  };
}

/** The per-account lockout fields of an instance lockout policy. */
export interface AccountLockoutRules {
  readonly userMaxFailedAttempts: number;
  readonly userLockoutDurationSeconds: number;
}

/** Instance lockout policy tightened by a pool's overrides. Other fields pass through. */
export function mergeLockoutPolicy<T extends AccountLockoutRules>(instance: T, pool: IdentityPoolPolicy | null | undefined): T {
  const l = pool?.lockout;
  if (!l) return instance;
  return {
    ...instance,
    userMaxFailedAttempts: Math.min(instance.userMaxFailedAttempts, l.userMaxFailedAttempts ?? instance.userMaxFailedAttempts),
    userLockoutDurationSeconds: Math.max(
      instance.userLockoutDurationSeconds,
      l.userLockoutDurationSeconds ?? instance.userLockoutDurationSeconds,
    ),
  };
}

/** The shorter of an instance lifetime (seconds) and a pool's override. */
export function mergeTtlSeconds(instanceSeconds: number, poolSeconds: number | undefined): number {
  return poolSeconds === undefined ? instanceSeconds : Math.min(instanceSeconds, poolSeconds);
}

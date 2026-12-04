import { describe, it, expect } from 'vitest';
import { completeBodySchema } from '../routes';
import { STANDARD_LOCKOUT_POLICY } from '../policy-codec';

/**
 * `policy` is optional in the setup-complete body: when omitted, the schema
 * applies the "Standard" lockout preset so callers don't have to spell out
 * every field. When provided, the explicit value wins.
 */
const validBody = {
  account: {
    email: 'admin@example.com',
    password: 'Sup3rSecret!Pass',
    firstName: 'Ada',
    lastName: 'Lovelace',
  },
  adminPath: 'control',
};

describe('completeBodySchema — optional lockout policy', () => {
  it('applies the Standard preset when policy is omitted', () => {
    const parsed = completeBodySchema.parse(validBody);
    expect(parsed.policy).toEqual({
      ...STANDARD_LOCKOUT_POLICY,
      notifyChannels: [...STANDARD_LOCKOUT_POLICY.notifyChannels],
    });
  });

  it('returns a fresh notifyChannels array (not a reference to the frozen preset)', () => {
    const a = completeBodySchema.parse(validBody);
    const b = completeBodySchema.parse(validBody);
    expect(a.policy.notifyChannels).not.toBe(STANDARD_LOCKOUT_POLICY.notifyChannels);
    expect(a.policy.notifyChannels).not.toBe(b.policy.notifyChannels);
  });

  it('keeps an explicitly provided policy', () => {
    const explicit = {
      ...STANDARD_LOCKOUT_POLICY,
      userMaxFailedAttempts: 9,
      notifyChannels: ['email', 'webhook'] as const,
    };
    const parsed = completeBodySchema.parse({ ...validBody, policy: explicit });
    expect(parsed.policy.userMaxFailedAttempts).toBe(9);
    expect(parsed.policy.notifyChannels).toEqual(['email', 'webhook']);
  });

  it('defaults loginStallMs when a wizard policy omits it', () => {
    const { loginStallMs: _omitted, ...wizardPolicy } = STANDARD_LOCKOUT_POLICY;
    const parsed = completeBodySchema.parse({
      ...validBody,
      policy: { ...wizardPolicy, notifyChannels: ['email'] },
    });
    expect(parsed.policy.loginStallMs).toBe(STANDARD_LOCKOUT_POLICY.loginStallMs);
  });
});

describe('completeBodySchema — invite roles (#1042)', () => {
  it('accepts owner, admin and member invites', () => {
    const parsed = completeBodySchema.parse({
      ...validBody,
      invites: [
        { email: 'owner@example.com', role: 'owner' },
        { email: 'admin@example.com', role: 'admin' },
        { email: 'member@example.com', role: 'member' },
      ],
    });
    expect(parsed.invites?.map((i) => i.role)).toEqual(['owner', 'admin', 'member']);
  });

  it('still defaults an invite without a role to member', () => {
    const parsed = completeBodySchema.parse({ ...validBody, invites: [{ email: 'x@example.com' }] });
    expect(parsed.invites?.[0]?.role).toBe('member');
  });

  it('rejects a role setup cannot grant', () => {
    for (const role of ['billing', 'superadmin']) {
      const result = completeBodySchema.safeParse({ ...validBody, invites: [{ email: 'x@example.com', role }] });
      expect(result.success).toBe(false);
    }
  });
});

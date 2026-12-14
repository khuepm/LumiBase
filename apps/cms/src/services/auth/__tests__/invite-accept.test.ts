import { describe, expect, it } from 'vitest';

import { signInviteAcceptToken, verifyInviteAcceptToken } from '../invite-accept';
import { signPasswordResetToken } from '../password-reset';
import { isPendingInvitePlaceholder } from '../../../modules/email-identity/invite';

const SECRET = 'invite-accept-unit-test-only';

describe('invite accept token', () => {
  it('round-trips the user and site', async () => {
    const token = await signInviteAcceptToken({ userId: 'u1', siteId: 's1' }, SECRET);
    expect(await verifyInviteAcceptToken(token, SECRET)).toEqual({ userId: 'u1', siteId: 's1' });
  });

  it('carries the beyond-site marker only when minted with it', async () => {
    const wide = await signInviteAcceptToken({ userId: 'u1', siteId: 's1', beyondSite: true }, SECRET);
    expect(await verifyInviteAcceptToken(wide, SECRET)).toEqual({ userId: 'u1', siteId: 's1', beyondSite: true });
    const narrow = await signInviteAcceptToken({ userId: 'u1', siteId: 's1', beyondSite: false }, SECRET);
    expect(await verifyInviteAcceptToken(narrow, SECRET)).toEqual({ userId: 'u1', siteId: 's1' });
  });

  it('rejects another secret, another audience and garbage', async () => {
    const token = await signInviteAcceptToken({ userId: 'u1', siteId: 's1' }, SECRET);
    expect(await verifyInviteAcceptToken(token, 'other-secret')).toBeNull();
    const reset = await signPasswordResetToken({ userId: 'u1', siteId: 's1' }, SECRET);
    expect(await verifyInviteAcceptToken(reset, SECRET)).toBeNull();
    expect(await verifyInviteAcceptToken('not-a-jwt', SECRET)).toBeNull();
  });
});

describe('isPendingInvitePlaceholder', () => {
  it('matches only an invited, passwordless account without an external login', () => {
    expect(isPendingInvitePlaceholder({ status: 'invited', hasPassword: false, externalId: null })).toBe(true);
    expect(isPendingInvitePlaceholder({ status: 'invited', hasPassword: false, externalId: 'shadow_x' })).toBe(true);
    expect(isPendingInvitePlaceholder({ status: 'invited', hasPassword: true, externalId: null })).toBe(false);
    expect(isPendingInvitePlaceholder({ status: 'invited', hasPassword: false, externalId: 'okta|123' })).toBe(false);
    expect(isPendingInvitePlaceholder({ status: 'active', hasPassword: false, externalId: null })).toBe(false);
  });
});

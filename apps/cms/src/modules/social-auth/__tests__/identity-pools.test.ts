import { describe, expect, it, vi } from 'vitest';
import { userIdentities, users, type Database } from '@lumibase/database';

import { createMiniDb, type MiniDb } from '../../../test-utils/mini-drizzle-db';

// The in-memory DB cannot evaluate the canonical-email OR; the lookup keeps
// its pool-confined shape (the real SQL is asserted in identity-pool.test.ts).
vi.mock('../../email-identity/service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../email-identity/service')>();
  const { users: u } = await import('@lumibase/database');
  const { and: andOp, eq: eqOp } = await import('drizzle-orm');
  return {
    ...actual,
    emailLookup: async (_db: unknown, email: string, poolId: string) => ({
      mode: 'exact',
      where: andOp(eqOp(u.email, email.trim().toLowerCase()), eqOp(u.poolId, poolId)),
    }),
  };
});

const { drizzleIdentityRepo } = await import('../identity-service');

/**
 * #1202 — social sign-in and linking never cross an identity pool: the
 * `(issuer, subject)` lookup, the email auto-link candidate and new accounts
 * are all confined to the pool the repo was opened for.
 */

const ISSUER = 'https://accounts.google.com';

function seeded(): MiniDb {
  const mini = createMiniDb();
  mini.seed(users, [
    { id: 'staff', poolId: '__default__', email: 'alice@example.test', status: 'active' },
    { id: 'end_p1', poolId: 'pool_1', email: 'alice@example.test', status: 'active' },
  ]);
  mini.seed(userIdentities, [
    { userId: 'end_p1', poolId: 'pool_1', issuer: ISSUER, subject: 'g-123', emailAtLink: 'alice@example.test' },
  ]);
  return mini;
}

const repo = (mini: MiniDb, poolId?: string) =>
  drizzleIdentityRepo(mini.db as Database, async () => 'role_sub', poolId);

describe('drizzleIdentityRepo is confined to its pool', () => {
  it('finds the identity only in the pool it was linked in', async () => {
    const mini = seeded();
    expect((await repo(mini, 'pool_1').findIdentity(ISSUER, 'g-123'))?.userId).toBe('end_p1');
    expect(await repo(mini, 'pool_2').findIdentity(ISSUER, 'g-123')).toBeNull();
    // The default pool (staff, and every site without a pool) does not see it either.
    expect(await repo(mini).findIdentity(ISSUER, 'g-123')).toBeNull();
  });

  it('the email auto-link candidate is the account of this pool only', async () => {
    const mini = seeded();
    expect((await repo(mini, 'pool_1').findUserByEmail('alice@example.test'))?.id).toBe('end_p1');
    expect((await repo(mini).findUserByEmail('Alice@Example.test'))?.id).toBe('staff');
    expect(await repo(mini, 'pool_2').findUserByEmail('alice@example.test')).toBeNull();
  });

  it('creates new accounts in the pool; the default pool leaves the column to its default', async () => {
    const mini = seeded();
    const profile = { issuer: ISSUER, subject: 'g-9', email: 'new@example.test', emailVerified: true, firstName: null, lastName: null, avatar: null };
    const pooled = await repo(mini, 'pool_2').createAccount({ siteId: 'site-p2', profile } as never);
    expect(pooled?.poolId).toBe('pool_2');
    const plain = await repo(mini).createAccount({ siteId: 'site-a', profile: { ...profile, subject: 'g-10', email: 'other@example.test' } } as never);
    expect(plain?.poolId).toBe('__default__');
  });
});

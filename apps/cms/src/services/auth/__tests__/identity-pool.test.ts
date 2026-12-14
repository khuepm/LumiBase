import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { identityPools, roles, sites, type Database } from '@lumibase/database';

import { createMiniDb } from '../../../test-utils/mini-drizzle-db';
import { userEmailCondition } from '../../../modules/email-identity/service';
import { passwordlessOtpKey } from '../email-otp';
import {
  DEFAULT_IDENTITY_POOL_ID,
  capTtl,
  isPooledAccount,
  loadPoolPolicy,
  poolAttemptKey,
  poolClaim,
  poolColumn,
  poolForSiteRole,
  poolSessionLimits,
  realmAllowsPool,
  resolvePoolForSite,
  resolveRealmPool,
  tokenPoolMatches,
} from '../identity-pool';

/** #1202 — realm/pool resolution and the default-pool invariants. */

function db(): Database {
  const mini = createMiniDb();
  mini.seed(identityPools, [
    { id: DEFAULT_IDENTITY_POOL_ID, name: 'Default', policy: {} },
    { id: 'pool_1', name: 'Shop', policy: { session: { accessTtlSeconds: 600 } } },
  ]);
  mini.seed(sites, [
    { id: 'plain', organizationId: 'o', name: 'Plain', endUserPoolId: null },
    { id: 'shop', organizationId: 'o', name: 'Shop', endUserPoolId: 'pool_1' },
  ]);
  mini.seed(roles, [
    { id: 'editor', siteId: 'shop', appAccess: true },
    { id: 'member', siteId: 'shop', appAccess: false },
  ]);
  return mini.db as Database;
}

describe('resolveRealmPool', () => {
  it('a site without a pool reads the default pool whatever the realm (unchanged behaviour)', async () => {
    const d = db();
    for (const realm of [undefined, 'studio', 'frontend'] as const) {
      expect(await resolveRealmPool(d, 'plain', realm)).toEqual({ poolId: DEFAULT_IDENTITY_POOL_ID, pooled: false, realm: null });
    }
    expect(await resolveRealmPool(d, undefined, 'frontend')).toMatchObject({ pooled: false });
    expect(await resolvePoolForSite(d, 'plain')).toBeNull();
  });

  it('a pooled site: no realm and frontend read the site pool, studio reads the default pool', async () => {
    const d = db();
    expect(await resolveRealmPool(d, 'shop', undefined)).toEqual({ poolId: 'pool_1', pooled: true, realm: 'frontend' });
    expect(await resolveRealmPool(d, 'shop', 'frontend')).toMatchObject({ poolId: 'pool_1' });
    expect(await resolveRealmPool(d, 'shop', 'studio')).toEqual({ poolId: DEFAULT_IDENTITY_POOL_ID, pooled: true, realm: 'studio' });
  });

  it('fails closed when the site row cannot be read', async () => {
    const broken = { select: () => { throw new Error('down'); } } as unknown as Database;
    await expect(resolveRealmPool(broken, 'shop', undefined)).rejects.toThrow('down');
  });

  it('realmAllowsPool: a named realm must resolve to the token pool', async () => {
    const d = db();
    expect(await realmAllowsPool(d, 'shop', undefined, 'pool_1')).toBe(true);
    expect(await realmAllowsPool(d, 'shop', 'frontend', 'pool_1')).toBe(true);
    expect(await realmAllowsPool(d, 'shop', 'studio', 'pool_1')).toBe(false);
    expect(await realmAllowsPool(d, 'plain', 'studio', DEFAULT_IDENTITY_POOL_ID)).toBe(true);
  });
});

describe('default pool leaves every artefact as it was', () => {
  it('token claim, insert column, attempt key and OTP key', async () => {
    expect(poolClaim(DEFAULT_IDENTITY_POOL_ID)).toEqual({});
    expect(poolColumn(DEFAULT_IDENTITY_POOL_ID)).toEqual({});
    expect(poolAttemptKey(DEFAULT_IDENTITY_POOL_ID, 'a@x.test')).toBe('a@x.test');
    expect(await passwordlessOtpKey('s', 'a@x.test')).toBe(await passwordlessOtpKey('s', 'a@x.test', DEFAULT_IDENTITY_POOL_ID));
    // The pre-#1202 key, byte for byte: in-flight codes survive the upgrade.
    const legacy = createHash('sha256').update('s:a@x.test').digest('hex').slice(0, 40);
    expect(await passwordlessOtpKey('s', 'a@x.test')).toBe(`email-otp:login:s:${legacy}`);
  });

  it('a pool qualifies each of them', async () => {
    expect(poolClaim('pool_1')).toEqual({ poolId: 'pool_1' });
    expect(poolColumn('pool_1')).toEqual({ poolId: 'pool_1' });
    expect(poolAttemptKey('pool_1', 'a@x.test')).toBe('pool:pool_1:a@x.test');
    expect(await passwordlessOtpKey('s', 'a@x.test', 'pool_1')).not.toBe(await passwordlessOtpKey('s', 'a@x.test'));
  });

  it('a token without a pool claim matches only a default-pool account', () => {
    expect(tokenPoolMatches(undefined, { poolId: DEFAULT_IDENTITY_POOL_ID })).toBe(true);
    expect(tokenPoolMatches(undefined, {})).toBe(true);
    expect(tokenPoolMatches(undefined, { poolId: 'pool_1' })).toBe(false);
    expect(tokenPoolMatches('pool_1', { poolId: 'pool_1' })).toBe(true);
    expect(tokenPoolMatches('pool_1', { poolId: 'pool_2' })).toBe(false);
    expect(isPooledAccount({ poolId: DEFAULT_IDENTITY_POOL_ID })).toBe(false);
    expect(isPooledAccount({ poolId: 'pool_1' })).toBe(true);
  });

  it('every email lookup is confined to its pool', () => {
    const q = new PgDialect().sqlToQuery(userEmailCondition('a@x.test', 'exact', 'pool_1'));
    expect(q.sql).toContain('"pool_id" = $1');
    expect(q.params[0]).toBe('pool_1');
  });
});

describe('pool policy', () => {
  it('session caps apply only to the pool that sets them, and only shorten', async () => {
    const d = db();
    expect(await poolSessionLimits(d, DEFAULT_IDENTITY_POOL_ID)).toEqual({});
    expect(await poolSessionLimits(d, 'pool_1')).toEqual({ accessTtlSeconds: 600 });
    expect(await loadPoolPolicy(d, 'unknown')).toEqual({});
    expect(capTtl('15m', 600)).toBe('600s');
    expect(capTtl('5m', 600)).toBe('5m');
    expect(capTtl('15m', undefined)).toBe('15m');
  });
});

describe('poolForSiteRole', () => {
  it('end-user roles on a pooled site go to the site pool; staff and no-role go to the default pool', async () => {
    const d = db();
    expect(await poolForSiteRole(d, 'shop', 'member')).toBe('pool_1');
    expect(await poolForSiteRole(d, 'shop', 'editor')).toBe(DEFAULT_IDENTITY_POOL_ID);
    expect(await poolForSiteRole(d, 'shop', null)).toBe(DEFAULT_IDENTITY_POOL_ID);
    expect(await poolForSiteRole(d, 'plain', 'member')).toBe(DEFAULT_IDENTITY_POOL_ID);
  });
});

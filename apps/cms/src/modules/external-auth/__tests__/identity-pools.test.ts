import { beforeEach, describe, expect, it, vi } from 'vitest';
import { roles, sites, userSites, users, type Database } from '@lumibase/database';
import { createMiniDb, type MiniDb } from '../../../test-utils/mini-drizzle-db';
import type { TrustedIssuer, VerifiedPrincipalDraft } from '../verifier';

/**
 * #1202 review — an external issuer of a site with its own identity pool.
 *
 * The pool of a JIT principal follows the role it maps to, as an admin invite
 * does: a Studio role (or no role) is staff in the default pool, so the
 * existing staff row is matched by `external_id`; only a role without Studio
 * access puts the principal in the site's pool. A pooled account never holds a
 * Studio-capable membership.
 */

vi.mock('../../audit/logger', () => ({
  AuditLogger: class {
    write() {
      return Promise.resolve();
    }
  },
}));

const { provisionExternalUser } = await import('../adapter');

const issuer: TrustedIssuer = {
  id: 'iss_1',
  issuer: 'https://idp.example.com/',
  jwksUri: 'https://idp.example.com/jwks',
  discoveryUrl: null,
  audience: 'lumibase-api',
  algorithms: ['RS256'],
  claimMapping: { email: 'email', roles: 'roles', externalId: 'sub' },
  roleMapping: {},
  defaultRoleId: null,
  jitProvisioning: true,
  clockSkewSeconds: 60,
};
const draft = (externalId: string): VerifiedPrincipalDraft => ({
  externalId,
  email: `${externalId}@corp.example`,
  rawRoles: [],
  payload: {},
  issuerConfig: issuer,
});
const meta = { ip: null, userAgent: null, requestId: null };

let mini: MiniDb;

/** The mini DB plus `execute` (the guarded membership insert; not under test here). */
function db(): Database {
  const handle: Record<string, unknown> = { ...(mini.db as object), execute: async () => [] };
  handle.transaction = async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(handle);
  return handle as unknown as Database;
}

beforeEach(() => {
  mini = createMiniDb();
  mini.seed(sites, [{ id: 'site-p1', organizationId: 'org', name: 'P1', endUserPoolId: 'pool_1' }]);
  mini.seed(roles, [
    { id: 'role_editor', siteId: 'site-p1', appAccess: true },
    { id: 'role_sub', siteId: 'site-p1', appAccess: false },
  ]);
  mini.seed(users, [
    { id: 'staff', poolId: '__default__', externalId: 'idp|staff', email: 'staff@corp.example', status: 'active' },
  ]);
  mini.seed(userSites, [{ userId: 'staff', siteId: 'site-p1', roleId: 'role_editor' }]);
});

describe('external issuer on a pooled site (#1202)', () => {
  it('a principal mapped to a Studio role matches the existing default-pool staff row, no duplicate', async () => {
    const result = await provisionExternalUser(db(), 'site-p1', draft('idp|staff'), ['role_editor'], meta);
    expect(result).toEqual({ userId: 'staff' });
    expect(mini.rows(users).filter((u) => u.externalId === 'idp|staff')).toHaveLength(1);
  });

  it('a new principal mapped to a Studio role is created in the default pool, never the site pool', async () => {
    const result = await provisionExternalUser(db(), 'site-p1', draft('idp|new-editor'), ['role_editor'], meta);
    expect(result).toMatchObject({ created: true });
    const created = mini.rows(users).find((u) => u.externalId === 'idp|new-editor')!;
    expect(created.poolId).toBe('__default__');
  });

  it('a principal with no mapped role is staff-pool (default), as an invite without a role is', async () => {
    await provisionExternalUser(db(), 'site-p1', draft('idp|norole'), [], meta);
    expect(mini.rows(users).find((u) => u.externalId === 'idp|norole')!.poolId).toBe('__default__');
  });

  it('a principal mapped to a role without Studio access lands in the site pool', async () => {
    await provisionExternalUser(db(), 'site-p1', draft('idp|reader'), ['role_sub'], meta);
    expect(mini.rows(users).find((u) => u.externalId === 'idp|reader')!.poolId).toBe('pool_1');
  });
});

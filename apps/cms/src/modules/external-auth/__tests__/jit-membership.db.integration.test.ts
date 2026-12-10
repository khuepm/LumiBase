import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { organizations, roles, sites, userSites, users, type Database } from '@lumibase/database';
import { AccessService } from '../../../services/access-service';
import { provisionExternalUser } from '../adapter';
import type { TrustedIssuer, VerifiedPrincipalDraft } from '../verifier';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';

/**
 * External-JWT JIT must not override what a site admin decided about a member:
 *  (a) an existing membership's role is never rewritten by a later login, and
 *  (b) a membership an admin removed is not re-created by the next login.
 */

// Own organization: the migration-seeded `default` org is not guaranteed to
// exist, other DB suites TRUNCATE lumibase_organizations.
const ORG = 'org_extauth_jit_it';
const SITE = 'site_extauth_jit_it';
const EXT = 'ext-jit-1';

const issuer: TrustedIssuer = {
  id: 'iss_jit',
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

const draft: VerifiedPrincipalDraft = {
  externalId: EXT,
  email: 'jit-member@example.com',
  rawRoles: [],
  payload: {},
  issuerConfig: issuer,
};

const meta = { ip: null, userAgent: null, requestId: null };

describe.skipIf(!hasDbIntegrationUrl)('External JWT JIT — membership is admin-owned after creation', () => {
  let db: Database;
  let viewerRoleId = '';
  let editorRoleId = '';

  beforeAll(async () => {
    db = await connectDbIntegration('external-auth-jit');
    await db.delete(users).where(eq(users.externalId, EXT));
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.delete(organizations).where(eq(organizations.id, ORG));
    await db.insert(organizations).values({ id: ORG, slug: ORG, name: 'ExtAuth JIT IT' });
  });

  afterAll(async () => {
    if (!db) return;
    await db.delete(users).where(eq(users.externalId, EXT)).catch(() => undefined);
    await db.delete(sites).where(eq(sites.id, SITE)).catch(() => undefined);
    await db.delete(organizations).where(eq(organizations.id, ORG)).catch(() => undefined);
  });

  beforeEach(async () => {
    await db.delete(users).where(eq(users.externalId, EXT));
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.insert(sites).values({
      organizationId: ORG,
      id: SITE,
      name: 'ExtAuth JIT IT',
    });
    const [viewer] = await db
      .insert(roles)
      .values({ siteId: SITE, name: 'Viewer', systemKey: 'viewer', adminAccess: false, appAccess: true })
      .returning({ id: roles.id });
    const [editor] = await db
      .insert(roles)
      .values({ siteId: SITE, name: 'Editor', systemKey: 'editor', adminAccess: false, appAccess: true })
      .returning({ id: roles.id });
    viewerRoleId = viewer!.id;
    editorRoleId = editor!.id;
  });

  async function membershipRole(userId: string): Promise<string | null | undefined> {
    const [row] = await db
      .select({ roleId: userSites.roleId })
      .from(userSites)
      .where(and(eq(userSites.siteId, SITE), eq(userSites.userId, userId)))
      .limit(1);
    return row ? row.roleId : undefined;
  }

  it('first login JIT-creates the user and a membership with the mapped role', async () => {
    const out = await provisionExternalUser(db, SITE, draft, [viewerRoleId], meta);
    expect('userId' in out).toBe(true);
    if (!('userId' in out)) return;
    expect(await membershipRole(out.userId)).toBe(viewerRoleId);
  });

  it('(a) a later login does not overwrite a role the admin assigned', async () => {
    const first = await provisionExternalUser(db, SITE, draft, [viewerRoleId], meta);
    if (!('userId' in first)) throw new Error('provisioning failed');

    // Admin promotes the member.
    await new AccessService({ db, siteId: SITE }).updateUser(first.userId, { roleId: editorRoleId });

    // Next login still maps to the issuer default (viewer).
    const again = await provisionExternalUser(db, SITE, draft, [viewerRoleId], meta);
    expect(again).toEqual({ userId: first.userId });
    expect(await membershipRole(first.userId)).toBe(editorRoleId);
  });

  it('(a) a later login does not upgrade a role the admin lowered', async () => {
    const first = await provisionExternalUser(db, SITE, draft, [editorRoleId], meta);
    if (!('userId' in first)) throw new Error('provisioning failed');
    await new AccessService({ db, siteId: SITE }).updateUser(first.userId, { roleId: viewerRoleId });

    await provisionExternalUser(db, SITE, draft, [editorRoleId], meta);
    expect(await membershipRole(first.userId)).toBe(viewerRoleId);
  });

  it('(b) a membership the admin removed is not re-created by the next login', async () => {
    const first = await provisionExternalUser(db, SITE, draft, [viewerRoleId], meta);
    if (!('userId' in first)) throw new Error('provisioning failed');

    await new AccessService({ db, siteId: SITE }).removeUser(first.userId);
    expect(await membershipRole(first.userId)).toBeUndefined();

    const again = await provisionExternalUser(db, SITE, draft, [viewerRoleId], meta);
    expect(again).toEqual({ error: '403', code: 'MEMBERSHIP_REMOVED' });
    expect(await membershipRole(first.userId)).toBeUndefined();
  });

  it('(b) once an admin re-adds the member, login works again with the admin-chosen role', async () => {
    const first = await provisionExternalUser(db, SITE, draft, [viewerRoleId], meta);
    if (!('userId' in first)) throw new Error('provisioning failed');
    await new AccessService({ db, siteId: SITE }).removeUser(first.userId);

    // Admin re-adds directly (invite / access import / SCIM all write user_sites).
    await db.insert(userSites).values({ userId: first.userId, siteId: SITE, roleId: editorRoleId });

    const again = await provisionExternalUser(db, SITE, draft, [viewerRoleId], meta);
    expect(again).toEqual({ userId: first.userId });
    expect(await membershipRole(first.userId)).toBe(editorRoleId);
  });

  it('an existing account with no membership here is not added when the issuer has JIT off', async () => {
    const first = await provisionExternalUser(db, SITE, draft, [viewerRoleId], meta);
    if (!('userId' in first)) throw new Error('provisioning failed');
    await db.delete(userSites).where(and(eq(userSites.siteId, SITE), eq(userSites.userId, first.userId)));

    const noJit = { ...draft, issuerConfig: { ...issuer, jitProvisioning: false } };
    const again = await provisionExternalUser(db, SITE, noJit, [viewerRoleId], meta);
    expect(again).toEqual({ error: '403', code: 'USER_NOT_PROVISIONED' });
    expect(await membershipRole(first.userId)).toBeUndefined();
  });
});

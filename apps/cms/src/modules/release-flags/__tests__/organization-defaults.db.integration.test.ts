import { SignJWT } from 'jose';
import { Hono } from 'hono';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { apiKeys, auditLog, organizationMembers, organizations, settings, sites, users, type Database } from '@lumibase/database';
import { MemoryCacheProvider } from '@lumibase/runtime';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import type { AppEnv } from '../../../env';
import { withTenant } from '../../../middleware/tenant';
import { withAuth } from '../../../middleware/auth';
import { withSiteMembership } from '../../../middleware/site-membership';
import { withStudioAccess } from '../../../middleware/studio-access';
import { withControlPlaneAccessGuard } from '../../../middleware/control-plane-access-guard';
import { orgsRouter } from '../../../routes/orgs';
import { provisionSite } from '../../../services/site-provisioning';
import { createPlaintextToken } from '../../../services/api-key-token';
import { releaseFlagsRouter } from '../routes';
import { resetReleaseFlagStateForTests } from '../service';

/**
 * Organization defaults for release flags (#869 task 13) on real Postgres,
 * through the production middleware chain: who may read and change them, that
 * they reach only the organization's own sites, that a site's own choice and
 * the release gate still win, and that both write paths refresh the cache.
 */

const A = 'org_rf_a', B = 'org_rf_b', SA = 'site_rf_a', SB = 'site_rf_b';
const OWNER = 'usr_rf_owner', BILLING = 'usr_rf_billing', MEMBER = 'usr_rf_member', OTHER = 'usr_rf_other';
const FLAG = 'content-environments';
const secret = 'release-flags-organization-test-secret';

type Json = { data?: any; errors?: Array<{ code: string; key?: string }> };

describe.skipIf(!hasDbIntegrationUrl)('release flags — organization defaults (real PostgreSQL)', () => {
  let db: Database, app: Hono<AppEnv>, cache: MemoryCacheProvider;
  const tokens: Record<string, string> = {};
  let released = true;

  const jwt = (userId: string, audience = 'studio') =>
    new SignJWT({ userId, siteId: SA, tokenVersion: 0 }).setProtectedHeader({ alg: 'HS256' })
      .setAudience(audience).setIssuedAt().setExpirationTime('1h').sign(new TextEncoder().encode(secret));

  async function request(path: string, token: string, method = 'GET', body?: unknown, site?: string) {
    const res = await app.request(`/api/v1${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        ...(site ? { 'X-Lumi-Site': site } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }, {
      JWT_SECRET: secret,
      LUMIBASE_RELEASE_FLAGS: released ? `${FLAG}=on` : '',
    } as AppEnv['Bindings']);
    return { status: res.status, body: (await res.json()) as Json };
  }

  /** What a site admin of `site` sees for the flag. */
  async function siteState(site: string) {
    const { body } = await request('/release-flags', tokens.owner!, 'GET', undefined, site);
    return (body.data as Array<Record<string, unknown>>).find((f) => f.key === FLAG);
  }

  async function cleanup() {
    await db.delete(settings).where(inArray(settings.siteId, [SA, SB]));
    await db.delete(apiKeys).where(inArray(apiKeys.organizationId, [A, B]));
    await db.delete(apiKeys).where(inArray(apiKeys.siteId, [SA, SB]));
    await db.delete(sites).where(inArray(sites.organizationId, [A, B]));
    await db.delete(organizations).where(inArray(organizations.id, [A, B]));
    await db.delete(users).where(inArray(users.id, [OWNER, BILLING, MEMBER, OTHER]));
  }

  beforeAll(async () => {
    db = await connectDbIntegration('release-flags-organization');
    app = new Hono<AppEnv>();
    app.use('*', async (c, next) => { c.set('db', db); c.set('runtime', { cache } as never); await next(); });
    app.use('*', withTenant(), withAuth(), withSiteMembership(), withStudioAccess(), withControlPlaneAccessGuard());
    app.route('/api/v1/orgs', orgsRouter);
    app.route('/api/v1/release-flags', releaseFlagsRouter);
  });

  beforeEach(async () => {
    resetReleaseFlagStateForTests();
    cache = new MemoryCacheProvider();
    released = true;
    await cleanup();
    await db.insert(organizations).values([
      { id: A, slug: A, name: 'RF A', settings: { billing: { plan: 'team' } } },
      { id: B, slug: B, name: 'RF B' },
    ]);
    await db.insert(users).values([OWNER, BILLING, MEMBER, OTHER].map((id) => ({ id, email: `${id}@example.test`, status: 'active' })));
    await db.insert(organizationMembers).values([
      { userId: OWNER, organizationId: A, role: 'owner' },
      { userId: BILLING, organizationId: A, role: 'billing' },
      { userId: MEMBER, organizationId: A, role: 'member' },
      { userId: OTHER, organizationId: B, role: 'owner' },
    ]);
    await provisionSite(db, { id: SA, name: 'RF A', organizationId: A });
    await provisionSite(db, { id: SB, name: 'RF B', organizationId: B });
    const org = await createPlaintextToken({ scope: 'organization' });
    const site = await createPlaintextToken();
    await db.insert(apiKeys).values([
      { id: 'key_rf_org', name: 'rf org', scope: 'organization', organizationId: A, prefix: org.prefix, tokenHash: org.tokenHash },
      { id: 'key_rf_site', name: 'rf site', siteId: SA, prefix: site.prefix, tokenHash: site.tokenHash },
    ]);
    tokens.orgKey = org.token;
    tokens.siteKey = site.token;
    [tokens.owner, tokens.billing, tokens.member, tokens.other] = await Promise.all([
      jwt(OWNER), jwt(BILLING), jwt(MEMBER), jwt(OTHER),
    ]);
  });

  afterAll(async () => {
    if (!db) return;
    await cleanup();
    await db.delete(auditLog).where(and(isNull(auditLog.siteId), eq(auditLog.event, 'release_flags.organization_updated')));
  });

  it('owners read every defaultable flag; legacy switches are not offered', async () => {
    const { status, body } = await request(`/orgs/${A}/release-flags`, tokens.owner!);
    expect(status).toBe(200);
    const keys = (body.data as Array<{ key: string }>).map((f) => f.key);
    // Every dark/beta flag a site may toggle (#853 content-environments, #854 co-editing, E06 flows.mail, #870 forms).
    expect([...keys].sort()).toEqual(['co-editing', FLAG, 'flows.mail', 'forms']);
    expect((body.data as Array<{ key: string }>).find((f) => f.key === FLAG)).toMatchObject({ key: FLAG, released: true, releasedBy: 'env', siteDefault: false, organizationValue: null });
  });

  it('members without settings rights see released flags only', async () => {
    released = false;
    expect((await request(`/orgs/${A}/release-flags`, tokens.member!)).body.data).toEqual([]);
    expect((await request(`/orgs/${A}/release-flags`, tokens.owner!)).body.data).toHaveLength(4);
    released = true;
    resetReleaseFlagStateForTests();
    expect((await request(`/orgs/${A}/release-flags`, tokens.member!)).body.data).toHaveLength(1);
  });

  it('only owners and admins, as people, may write; other organizations and site keys are refused', async () => {
    const put = (token: string, org = A) => request(`/orgs/${org}/release-flags`, token, 'PUT', { flags: { [FLAG]: true } });
    expect((await put(tokens.billing!)).status).toBe(403);
    expect((await put(tokens.member!)).status).toBe(403);
    // An organization key may read organization settings but never change them.
    expect((await request(`/orgs/${A}/release-flags`, tokens.orgKey!)).status).toBe(200);
    expect((await put(tokens.orgKey!)).status).toBe(403);
    expect((await put(tokens.siteKey!)).status).toBe(403);
    expect((await put(tokens.other!)).status).toBe(404);
    expect((await put(tokens.owner!, B)).status).toBe(404);
    const [row] = await db.select({ settings: organizations.settings }).from(organizations).where(eq(organizations.id, A));
    expect(row!.settings).toEqual({ billing: { plan: 'team' } });
  });

  it('validates keys and refuses legacy switches', async () => {
    const put = (flags: unknown) => request(`/orgs/${A}/release-flags`, tokens.owner!, 'PUT', { flags });
    expect((await put({ nope: true })).body.errors?.[0]).toMatchObject({ code: 'UNKNOWN_FLAG', key: 'nope' });
    expect((await put({ 'content-os.mcp': true })).body.errors?.[0]).toMatchObject({
      code: 'NOT_ORGANIZATION_DEFAULT', key: 'content-os.mcp',
    });
    expect((await put({})).status).toBe(400);
    expect((await put({ [FLAG]: 'yes' })).status).toBe(400);
  });

  it("a default reaches the organization's sites that never chose, and no other site", async () => {
    expect(await siteState(SA)).toMatchObject({ enabled: false, enabledBy: 'site-default' });

    const put = await request(`/orgs/${A}/release-flags`, tokens.owner!, 'PUT', { flags: { [FLAG]: true } });
    expect(put.status).toBe(200);
    expect(put.body.data.stored).toEqual({ [FLAG]: true });
    const [row] = await db.select({ settings: organizations.settings }).from(organizations).where(eq(organizations.id, A));
    expect(row!.settings).toEqual({ billing: { plan: 'team' }, releaseFlags: { [FLAG]: true } });

    // Same shared cache: the write went through to it.
    expect(await siteState(SA)).toMatchObject({ enabled: true, enabledBy: 'organization', organizationValue: true });
    const other = await request('/release-flags', tokens.other!, 'GET', undefined, SB);
    expect((other.body.data as Array<Record<string, unknown>>).find((f) => f.key === FLAG))
      .toMatchObject({ enabled: false, enabledBy: 'site-default', organizationValue: null });

    const audit = await db.select().from(auditLog)
      .where(and(isNull(auditLog.siteId), eq(auditLog.event, 'release_flags.organization_updated')));
    expect(audit.some((r) => (r.metadata as Record<string, unknown>).organizationId === A)).toBe(true);
  });

  it("the site's own choice and the release gate still win", async () => {
    await request(`/orgs/${A}/release-flags`, tokens.owner!, 'PUT', { flags: { [FLAG]: true } });
    await request('/release-flags/site', tokens.owner!, 'PUT', { flags: { [FLAG]: false } }, SA);
    expect(await siteState(SA)).toMatchObject({ enabled: false, enabledBy: 'site', organizationValue: true });

    await request('/release-flags/site', tokens.owner!, 'PUT', { flags: { [FLAG]: null } }, SA);
    expect(await siteState(SA)).toMatchObject({ enabled: true, enabledBy: 'organization' });

    released = false;
    resetReleaseFlagStateForTests();
    expect(await siteState(SA)).toMatchObject({ released: false, enabled: false, enabledBy: 'release' });
  });

  it('null clears a default, and a generic PATCH of settings refreshes the cache', async () => {
    await request(`/orgs/${A}/release-flags`, tokens.owner!, 'PUT', { flags: { [FLAG]: true } });
    expect(await siteState(SA)).toMatchObject({ enabledBy: 'organization' });

    const cleared = await request(`/orgs/${A}/release-flags`, tokens.owner!, 'PUT', { flags: { [FLAG]: null } });
    expect(cleared.body.data.stored).toEqual({});
    expect(await siteState(SA)).toMatchObject({ enabledBy: 'site-default' });

    const patched = await request(`/orgs/${A}`, tokens.owner!, 'PATCH', { settings: { releaseFlags: { [FLAG]: true } } });
    expect(patched.status).toBe(200);
    expect(await siteState(SA)).toMatchObject({ enabled: true, enabledBy: 'organization' });
  });

  it('refuses a default for a switch only a person may loosen on the site itself', async () => {
    const res = await request(`/orgs/${A}/release-flags`, tokens.owner!, 'PUT', { flags: { 'feature-lifecycle.agent-writes': true } });
    expect(res.status).toBe(400);
    const { body } = await request('/release-flags', tokens.owner!, 'GET', undefined, SA);
    expect((body.data as Array<{ key: string }>).find((f) => f.key === 'feature-lifecycle.agent-writes')).toMatchObject({
      enabled: false, organizationValue: null, humanOnly: true,
    });
  });
});

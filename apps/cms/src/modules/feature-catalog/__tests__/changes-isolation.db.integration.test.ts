import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { featureChanges, organizations, schema, type Database } from '@lumibase/database';
import { createSiteScopedSql } from '@lumibase/runtime';
import { connectDbIntegration, dbIntegrationUrl, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import { createRlsTestDatabase, type RlsTestDatabase } from '../../../test-utils/rls-roles';
import { provisionSite } from '../../../services/site-provisioning';

/**
 * `lumibase_feature_changes` under real row-level security, plus the
 * constraints the change service relies on. The request connection is a
 * NOBYPASSRLS role, so the queries here deliberately do NOT filter on site_id:
 * the policy alone has to hide the other site.
 */

const A = 'site_fc_rls_a', B = 'site_fc_rls_b';

describe.skipIf(!hasDbIntegrationUrl)('feature change history — isolation and constraints', () => {
  let fx: RlsTestDatabase, ownerSql: ReturnType<typeof postgres>, appSql: ReturnType<typeof postgres>;
  let owner: Database;
  const scoped = (site: string) => drizzle(createSiteScopedSql(appSql, site), { schema }) as unknown as Database;
  const row = (siteId: string, patch: Partial<typeof featureChanges.$inferInsert> = {}): typeof featureChanges.$inferInsert => ({
    id: uuidv7(),
    siteId,
    featureKey: 'content-os-mcp',
    kind: 'change',
    source: 'rest_catalog',
    targets: [{ type: 'flag', key: 'content-os.mcp', before: null, after: true }],
    actorType: 'user',
    ...patch,
  });
  /** SQLSTATE of a refused statement. */
  const refused = async (run: PromiseLike<unknown>) =>
    Promise.resolve(run).then(() => 'accepted', (err: { code?: string; cause?: { code?: string } }) => err.cause?.code ?? err.code);

  beforeAll(async () => {
    await connectDbIntegration('feature-changes-rls');
    fx = await createRlsTestDatabase(dbIntegrationUrl!);
    ownerSql = postgres(fx.ownerUrl, { max: 2, prepare: false, onnotice: () => {} });
    appSql = postgres(fx.appUrl, { max: 2, prepare: false, onnotice: () => {} });
    owner = drizzle(ownerSql, { schema }) as unknown as Database;
    const [org] = await owner.select({ id: organizations.id }).from(organizations).where(eq(organizations.slug, 'default'));
    await provisionSite(owner, { id: A, name: 'A', organizationId: org!.id });
    await provisionSite(owner, { id: B, name: 'B', organizationId: org!.id });
    await owner.insert(featureChanges).values([row(A), row(B)]);
  }, 60_000);

  afterAll(async () => {
    await appSql?.end({ timeout: 1 });
    await ownerSql?.end({ timeout: 1 });
    await fx?.drop();
  });

  it('a site reads only its own rows', async () => {
    expect((await scoped(A).select().from(featureChanges)).map((r) => r.siteId)).toEqual([A]);
    expect((await scoped(B).select().from(featureChanges)).map((r) => r.siteId)).toEqual([B]);
    // No scope at all: nothing.
    expect(await (drizzle(appSql, { schema }) as unknown as Database).select().from(featureChanges)).toEqual([]);
  });

  it('a site cannot append a row to another site', async () => {
    expect(await refused(scoped(A).insert(featureChanges).values(row(B)))).toBe('42501');
    expect(await refused(scoped(A).insert(featureChanges).values(row(A)))).toBe('accepted');
  });

  it('refuses unknown kinds, sources and actors, and a rollback that names nothing', async () => {
    for (const patch of [
      { kind: 'migrated' as never },
      { source: 'sql' as never },
      { actorType: 'agent' as never },
      { kind: 'rollback' as const },
      { revertsChangeId: 'x' },
    ]) {
      expect(await refused(owner.insert(featureChanges).values(row(A, patch))), JSON.stringify(patch)).toBe('23514');
    }
  });

  it('accepts one rollback per change and site', async () => {
    const rollback = (site: string) =>
      owner.insert(featureChanges).values(row(site, { kind: 'rollback', revertsChangeId: 'chg_1' }));
    expect(await refused(rollback(A))).toBe('accepted');
    expect(await refused(rollback(A))).toBe('23505');
    expect(await refused(rollback(B))).toBe('accepted');
  });

  it('keeps null and absent apart in a config target', async () => {
    const id = uuidv7();
    await owner.insert(featureChanges).values(row(A, {
      id,
      targets: [{ type: 'config', id: 'ttlHours', settingsKey: 'approvals', field: 'ttlHours', after: null }],
    }));
    const [stored] = await owner.select().from(featureChanges).where(eq(featureChanges.id, id));
    expect(stored!.targets[0]).toHaveProperty('after', null);
    expect(stored!.targets[0]).not.toHaveProperty('before');
  });
});

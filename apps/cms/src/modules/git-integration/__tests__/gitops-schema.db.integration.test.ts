import { sql, and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  aiApprovals,
  collections,
  fields,
  gitIntegrations,
  gitProvenance,
  sites,
  users,
  type Database,
} from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import { recordProvenance } from '../provenance';
import {
  GITOPS_SCHEMA_PATH,
  GitOpsApprovalStore,
  GitOpsSchemaService,
  gitopsSchemaImporter,
  planSchemaFromRepo,
} from '../gitops-schema';

/**
 * #348 acceptance against a real database: a repo commit that adds a field to
 * `posts` produces a pending approval; approving it applies the field and
 * writes provenance; syncing the same commit again changes nothing. The Git
 * provider is a fake — no network.
 */
const SITE = 'site_gitops_schema_it';
const OTHER = 'site_gitops_schema_it_b';
const INTEGRATION = 'gi_gitops_schema_it';
const USER = 'u_gitops_schema_it';

const file = (extraFields: object[] = []) =>
  JSON.stringify({
    version: 'lumibase.config@v1',
    collections: [{ name: 'posts' }],
    fields: [{ collection: 'posts', field: 'title', type: 'string', interface: 'input' }, ...extraFields],
    relations: [],
  });

describe.skipIf(!hasDbIntegrationUrl)('GitOps schema apply — DB integration', () => {
  let db: Database;
  const repo = { owner: 'acme', repo: 'site' };
  const requestedBy = { kind: 'principal' as const, ref: { type: 'user' as const, siteId: SITE, userId: 'u_req' } };

  const serviceFor = (siteId: string) =>
    new GitOpsSchemaService({
      store: new GitOpsApprovalStore({ db, siteId }),
      importer: gitopsSchemaImporter(db, siteId),
      recordProvenance: (row) =>
        recordProvenance(db, { siteId, integrationId: INTEGRATION, changeType: 'schema', ...row }),
      requesterCapabilities: async () => ['admin'],
    });

  const plan = (raw: string, siteId = SITE) =>
    planSchemaFromRepo(
      { getFileContents: async (_r, path) => (path === GITOPS_SCHEMA_PATH ? raw : null) },
      repo,
      gitopsSchemaImporter(db, siteId),
      'sha_add_subtitle',
    );

  const cleanup = async () => {
    for (const id of [SITE, OTHER]) await db.delete(sites).where(eq(sites.id, id)).catch(() => undefined);
    await db.delete(users).where(eq(users.id, USER)).catch(() => undefined);
  };

  beforeAll(async () => {
    db = await connectDbIntegration('gitops-schema');
  });
  afterAll(async () => {
    if (db) await cleanup();
  });

  beforeEach(async () => {
    await cleanup();
    for (const id of [SITE, OTHER]) {
      await db.insert(sites).values({
        organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`,
        id,
        name: id,
      });
    }
    await db.insert(users).values({ id: USER, email: 'gitops-schema-it@example.dev' });
    await db.insert(gitIntegrations).values({
      id: INTEGRATION,
      siteId: SITE,
      provider: 'github',
      repoFullName: 'acme/site',
      displayName: 'acme/site',
      authMethod: 'pat',
    });
    const [coll] = await db
      .insert(collections)
      .values({ siteId: SITE, name: 'posts', label: 'Posts' })
      .returning({ id: collections.id });
    await db.insert(fields).values({
      siteId: SITE,
      collectionId: coll!.id,
      name: 'title',
      type: 'string',
      interface: 'input',
      note: 'set in Studio',
    });
  });

  it('the unchanged repo state is clean (undeclared Studio properties are kept)', async () => {
    const p = await plan(file());
    expect(p.errors).toEqual([]);
    expect(p.valid).toBe(true);
    expect(p.clean).toBe(true);
  });

  it('add field → approval → apply + provenance → re-sync is a no-op', async () => {
    const svc = serviceFor(SITE);
    const withSubtitle = file([{ collection: 'posts', field: 'subtitle', type: 'string', interface: 'input' }]);

    const proposed = await svc.propose(await plan(withSubtitle), {
      integrationId: INTEGRATION,
      commitSha: 'sha_add_subtitle',
      requestedBy,
    });
    expect(proposed).toMatchObject({ status: 'pending_approval', duplicate: false });
    const approvalId = (proposed as { approvalId: string }).approvalId;

    // Nothing applied yet.
    const before = await db.select({ name: fields.name }).from(fields).where(eq(fields.siteId, SITE));
    expect(before.map((f) => f.name)).toEqual(['title']);

    // The other site sees no approval.
    const other = await db.select().from(aiApprovals).where(eq(aiApprovals.siteId, OTHER));
    expect(other).toHaveLength(0);

    const decided = await svc.decide(INTEGRATION, approvalId, 'approved', {
      kind: 'human',
      userId: USER,
      capabilities: ['admin'],
    });
    expect(decided.status).toBe('approved');

    const after = await db.select({ name: fields.name, note: fields.note }).from(fields).where(eq(fields.siteId, SITE));
    expect(after.map((f) => f.name).sort()).toEqual(['subtitle', 'title']);
    expect(after.find((f) => f.name === 'title')?.note).toBe('set in Studio');

    const prov = await db
      .select()
      .from(gitProvenance)
      .where(and(eq(gitProvenance.siteId, SITE), eq(gitProvenance.changeType, 'schema')));
    expect(prov.map((r) => [r.commitSha, r.collection])).toEqual([['sha_add_subtitle', 'posts']]);

    // Re-sync of the same commit: clean, no new approval.
    const again = await svc.propose(await plan(withSubtitle), {
      integrationId: INTEGRATION,
      commitSha: 'sha_add_subtitle',
      requestedBy,
    });
    expect(again).toEqual({ status: 'clean' });
    const approvals = await db.select().from(aiApprovals).where(eq(aiApprovals.siteId, SITE));
    expect(approvals).toHaveLength(1);
  });
});

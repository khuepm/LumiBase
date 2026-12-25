import { and, eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { settings, sites, type Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import { resetReleaseFlagStateForTests } from '../../release-flags/service';
import { FEATURE_CATALOG } from '../registry';
import { FeatureCatalogService } from '../service';

/** Reading the catalog for a site. The connection bypasses RLS, so only the site filter separates the two sites. */

const A = 'site_fc_read_a', B = 'site_fc_read_b';

describe.skipIf(!hasDbIntegrationUrl)('FeatureCatalogService — read', () => {
  let db: Database;
  const service = (siteId: string, conn: Database = db) =>
    new FeatureCatalogService({ db: conn, systemDb: db, siteId, cache: null, env: {} });
  const store = (siteId: string, key: string, value: unknown) =>
    db.insert(settings).values({ siteId, key, value, scope: 'site' })
      .onConflictDoUpdate({ target: [settings.siteId, settings.key], set: { value } });

  beforeAll(async () => {
    db = await connectDbIntegration('feature-catalog-read');
    const org = sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`;
    await db.insert(sites).values([A, B].map((id) => ({ id, name: id, organizationId: org }))).onConflictDoNothing();
  });
  afterAll(async () => {
    if (db) await db.delete(sites).where(inArray(sites.id, [A, B]));
  });
  beforeEach(async () => {
    resetReleaseFlagStateForTests();
    await db.delete(settings).where(inArray(settings.siteId, [A, B]));
  });

  it('a new site has every declared feature, with nothing chosen', async () => {
    const features = await service(A).list();
    expect(features.map((f) => f.key)).toEqual([...FEATURE_CATALOG.keys()]);
    for (const feature of features) {
      // Only the two features without a main switch are on.
      expect(feature.enabled, feature.key).toBe(feature.flag === null);
      for (const flag of [feature.flag, ...feature.subFlags]) if (flag) expect(flag).toMatchObject({ enabled: false, siteValue: null });
      for (const field of feature.config) expect(field.isDefault).toBe(true);
    }
  });

  it('shows what the site stored, and never another site', async () => {
    await store(A, 'contentOs', { mcp: true, agentReviewMinConfidence: 0.95 });
    await store(A, 'release.flags', { 'feature-lifecycle.agent-writes': true });
    const pick = async (site: string) => {
      const features = new Map((await service(site).list()).map((f) => [f.key, f]));
      return {
        mcp: features.get('content-os-mcp')!.enabled,
        confidence: features.get('content-os-agent-review')!.config[0],
        agentWrites: features.get('feature-lifecycle')!.subFlags[0],
      };
    };
    expect(await pick(A)).toMatchObject({
      mcp: true,
      confidence: { value: 0.95, isDefault: false },
      // Chosen by the site, but the deployment has not released it.
      agentWrites: { siteValue: true, released: false, enabled: false, humanOnly: true, agentProposable: false },
    });
    expect(await pick(B)).toMatchObject({
      mcp: false, confidence: { value: 0.8, isDefault: true }, agentWrites: { siteValue: null },
    });
  });

  it('shows a stored value as it is: null is a value, a wrong one is not hidden', async () => {
    await store(A, 'contentOs', { agentReviewMinConfidence: null });
    expect((await service(A).get('content-os-agent-review')).config[0]).toMatchObject({ value: null, isDefault: false });
    await store(A, 'contentOs', { agentReviewMinConfidence: 'high' });
    expect((await service(A).get('content-os-agent-review')).config[0]).toMatchObject({ value: 'high', isDefault: false });
    await store(A, 'contentOs', ['not an object']);
    expect((await service(A).get('content-os-agent-review')).config[0]).toMatchObject({ value: 0.8, isDefault: true });
  });

  it('reads the site connection once however many features there are', async () => {
    const counted = Object.create(db) as Database;
    const select = vi.fn(db.select.bind(db));
    Object.defineProperty(counted, 'select', { value: select });
    await service(A, counted).list();
    expect(select).toHaveBeenCalledTimes(1);
  });

  it('get() adds the schema of each field and the checks; an unknown key is FEATURE_NOT_FOUND', async () => {
    const detail = await service(A).get('ai-decisions');
    expect(detail.config[0]!.schema).toMatchObject({ type: 'boolean' });
    expect(detail.checks).toEqual([expect.objectContaining({ id: 'optedIn', phases: ['preflight', 'verify'] })]);
    expect(JSON.parse(JSON.stringify(detail))).toMatchObject({ key: 'ai-decisions', flag: null, enabled: true });
    await expect(service(A).get('nope')).rejects.toMatchObject({ code: 'FEATURE_NOT_FOUND', status: 404 });
    await expect(service(A).get('__proto__')).rejects.toMatchObject({ code: 'FEATURE_NOT_FOUND' });
  });

  it('writes nothing', async () => {
    await service(A).list();
    expect(await db.select().from(settings).where(and(eq(settings.siteId, A)))).toEqual([]);
  });

  it('verifies every feature that is on in one go, with the findings of each verify', async () => {
    const env = { LUMIBASE_RELEASE_FLAGS: 'forms=on,flows.mail=on,content-environments=on' };
    await store(A, 'release.flags', { forms: true, 'flows.mail': true, 'content-environments': true });
    await store(A, 'contentOs', { mcp: true });
    await store(A, 'aiDecisions', { enabled: 'yes' });
    const now = new Date();
    for (const probeProvider of [undefined, async () => false]) {
      const one = new FeatureCatalogService({ db, systemDb: db, siteId: A, cache: null, env, probeProvider, now: () => now });
      const all = await one.verifyEnabled();
      const enabled = (await one.list()).filter((f) => f.enabled).map((f) => f.key);
      expect([...all.keys()]).toEqual(enabled);
      expect(enabled).toEqual(expect.arrayContaining(['forms', 'flows', 'content-os-mcp']));
      expect([...all.values()].flat().length).toBeGreaterThan(0);
      for (const key of enabled) expect(all.get(key), key).toEqual((await one.verify(key)).findings);
    }
    const late = await service(A).verifyEnabled({ totalLimitMs: 0 });
    expect(late.get('flows')!.some((f) => f.code === 'CHECK_ERROR' && f.data?.reason === 'timeout')).toBe(true);
  });
});

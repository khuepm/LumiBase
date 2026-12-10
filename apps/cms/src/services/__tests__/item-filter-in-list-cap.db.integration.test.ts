import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { collections, fields, items, sites, type Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { itemServiceForSystem } from '../item-service-factory';
import { MAX_FILTER_IN_VALUES } from '../item-service';

/**
 * `_in` / `_nin` filter lists are caller-supplied and become one bound
 * parameter per value. An unbounded list is refused as INVALID_FILTER (400)
 * instead of reaching PostgreSQL (65,535 bind parameters at most per statement).
 */
const SITE = 'site_in_cap';

describe.skipIf(!hasDbIntegrationUrl)('item filter _in / _nin list cap — DB integration', () => {
  let db: Database;

  beforeAll(async () => {
    db = await connectDbIntegration('item-filter-in-cap');
  });
  afterAll(async () => {
    if (db) await db.delete(sites).where(eq(sites.id, SITE)).catch(() => undefined);
  });
  beforeEach(async () => {
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.insert(sites).values({ organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id: SITE, name: 'In cap' });
    const [coll] = await db.insert(collections).values({ siteId: SITE, name: 'tags', label: 'Tags' }).returning();
    await db.insert(fields).values([
      { siteId: SITE, collectionId: coll!.id, name: 'name', type: 'string', interface: 'input' },
      { siteId: SITE, collectionId: coll!.id, name: 'rank', type: 'integer', interface: 'input' },
    ]);
    await db.insert(items).values([
      { siteId: SITE, collectionId: coll!.id, status: 'published', data: { name: 'a', rank: 1 } },
      { siteId: SITE, collectionId: coll!.id, status: 'published', data: { name: 'b', rank: 2 } },
    ]);
  });

  const service = () => itemServiceForSystem({ db, siteId: SITE }, 'test-fixture' as never);
  const huge = (n: number, f: (i: number) => unknown) => Array.from({ length: n }, (_, i) => f(i));

  for (const op of ['_in', '_nin'] as const) {
    it(`refuses an oversized ${op} list on a text field with INVALID_FILTER`, async () => {
      await expect(service().list('tags', { filter: { name: { [op]: huge(70_000, (i) => `v${i}`) } } }))
        .rejects.toMatchObject({ code: 'INVALID_FILTER', status: 400 });
    });

    it(`refuses an oversized ${op} list on a typed field with INVALID_FILTER`, async () => {
      await expect(service().list('tags', { filter: { rank: { [op]: huge(70_000, (i) => i) } } }))
        .rejects.toMatchObject({ code: 'INVALID_FILTER', status: 400 });
    });
  }

  it('accepts a list at the cap (positive control)', async () => {
    const values = huge(MAX_FILTER_IN_VALUES, (i) => (i === 0 ? 'a' : `v${i}`));
    const result = await service().list('tags', { filter: { name: { _in: values } } });
    expect((result as { data: Array<{ data?: { name?: string }; name?: string }> }).data).toHaveLength(1);
    const typed = await service().list('tags', { filter: { rank: { _nin: huge(MAX_FILTER_IN_VALUES, (i) => i + 2) } } });
    expect((typed as { data: unknown[] }).data).toHaveLength(1);
  });
});

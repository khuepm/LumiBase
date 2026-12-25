import { collections, contentDrifts, contentIntents, flows, formDefinitions, formSubmissions, items, settings, sites, type Database } from '@lumibase/database';
import { MemoryCacheProvider, MemoryRateLimiter, type RuntimeContext } from '@lumibase/runtime';
import { inArray, sql } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import { rememberReleaseEnv } from '../../release-flags/gate';
import { resetReleaseFlagStateForTests } from '../../release-flags/service';
import { resetReadProbesForTests } from '../probes/read';
import { SiteDoctorService, type SiteDoctorDeps } from '../service';

/** Sites, broken things and a service for the tests of the site doctor. */

export async function seedSites(db: Database, ids: readonly string[]): Promise<void> {
  const organizationId = sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`;
  await db.insert(sites).values(ids.map((id) => ({ id, name: id, organizationId })) as never).onConflictDoNothing();
}

/** Back to sites with nothing in them. */
export async function cleanSites(db: Database, ids: readonly string[]): Promise<void> {
  await db.delete(sites).where(inArray(sites.id, [...ids]));
  await seedSites(db, ids);
  resetReleaseFlagStateForTests();
  resetReadProbesForTests();
  rememberReleaseEnv({});
}

export async function dropDoctorSites(db: Database | undefined, ids: readonly string[]): Promise<void> {
  rememberReleaseEnv(null);
  if (db) await db.delete(sites).where(inArray(sites.id, [...ids]));
}

export const testRuntime = (over: Partial<RuntimeContext> = {}): RuntimeContext =>
  ({
    runtime: 'docker',
    cache: new MemoryCacheProvider(),
    rateLimiter: new MemoryRateLimiter(),
    keys: { listKeys: async () => [] },
    storage: { list: async () => ({ keys: [] }) },
    search: { getIndex: async () => ({ numberOfDocuments: 0 }) },
    queue: { getStatus: async () => null },
    ...over,
  }) as unknown as RuntimeContext;

export const doctorFor = (db: Database, siteId: string, over: Partial<SiteDoctorDeps> = {}) =>
  new SiteDoctorService({ db, systemDb: db, siteId, env: {}, runtime: testRuntime(), ...over });

export const store = (db: Database, siteId: string, key: string, value: unknown) =>
  db.insert(settings).values({ siteId, key, value, scope: 'site' }).onConflictDoUpdate({ target: [settings.siteId, settings.key], set: { value } });

/** Switch flags on for a site, on a deployment that has released them. */
export async function switchOn(db: Database, siteId: string, ...flags: string[]): Promise<Record<string, string>> {
  const env = { LUMIBASE_RELEASE_FLAGS: flags.map((flag) => `${flag}=on`).join(',') };
  rememberReleaseEnv(env);
  await store(db, siteId, 'release.flags', Object.fromEntries(flags.map((flag) => [flag, true])));
  return env;
}

export async function insertIntent(db: Database, siteId: string, over: Partial<typeof contentIntents.$inferInsert> = {}): Promise<string> {
  const [row] = await db
    .insert(contentIntents)
    .values({ siteId, name: `intent-${nanoid()}`, collection: 'posts', rules: [{ type: 'required_fields', fields: ['title'] }], schedule: '0 * * * *', budget: {}, ...over })
    .returning({ id: contentIntents.id });
  return row!.id;
}

export async function insertDrifts(db: Database, siteId: string, intentId: string, byStatus: Record<string, number>): Promise<void> {
  const collectionId = nanoid();
  await db.insert(collections).values({ siteId, id: collectionId, name: `c_${collectionId}` } as typeof collections.$inferInsert);
  const rows = Object.entries(byStatus).flatMap(([status, n]) =>
    Array.from({ length: n }, (_, i) => {
      const itemId = `${intentId}-${status}-${i}`;
      return { siteId, intentId, itemId, ruleType: 'required_fields', ruleKey: 'title', status, fingerprint: itemId };
    }),
  );
  if (rows.length === 0) return;
  await db.insert(items).values(rows.map(({ itemId: id }) => ({ siteId, id, collectionId })));
  await db.insert(contentDrifts).values(rows);
}

/** Something wrong for every source that reads the site. The flow and form carry text that must stay on the site. */
export async function breakSite(db: Database, siteId: string, secret = 'canary'): Promise<void> {
  const legacy = {
    entry: 'c',
    nodes: [
      { id: 'c', key: 'condition', options: { path: `input.${secret}`, op: 'eq', value: true }, next: 'm', onError: 'm' },
      { id: 'm', key: 'mail', options: { to: `${secret}@x.example`, subject: secret } },
    ],
  };
  await db.insert(flows).values({ siteId, name: secret, triggerType: 'manual', status: 'active', triggerOptions: {}, graph: legacy } as typeof flows.$inferInsert);
  const [form] = await db
    .insert(formDefinitions)
    .values({ siteId, key: 'contact', name: secret, status: 'active', fields: [], settings: { notifyEmails: [`${secret}@x.example`], requireChallenge: true } } as unknown as typeof formDefinitions.$inferInsert)
    .returning({ id: formDefinitions.id });
  await db.insert(formSubmissions).values({
    siteId, formId: form!.id, data: { note: secret }, createdAt: new Date(Date.now() - 3_600_000), routeAfter: new Date(Date.now() - 3_600_000),
  } as unknown as typeof formSubmissions.$inferInsert);
  const intentId = await insertIntent(db, siteId, { name: secret });
  await insertDrifts(db, siteId, intentId, { open: 3, resolved: 1 });
  await store(db, siteId, 'aiDecisions', { enabled: secret });
}

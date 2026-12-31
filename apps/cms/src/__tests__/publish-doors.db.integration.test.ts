import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { apiKeys, collections, fields, items, revisions, type Database } from '@lumibase/database';
import { AISecureHarness } from '../services/ai-harness';
import { EffectiveCapabilityService } from '../services/effective-capability-service';
import { createImportJob, driveImportJob, resolveImportConfig } from '../services/import-service';
import { itemServiceForPrincipal } from '../services/item-service-factory';
import { SchemaService } from '../services/schema-service';
import { sweepDuePublish } from '../services/scheduler-worker';
import { accessFixture, type Grant } from './helpers/access-fixture';
import { connectDbIntegration, hasDbIntegrationUrl } from './helpers/db-harness';

/**
 * One rule, every way in: what is public changes only for a caller who may write
 * `status`, and an item of an editorial collection only once it is approved.
 * Each door below is tried with a status, an editorial state and a publish time.
 *
 * Not listed because they cannot carry any of the three: duplicating always
 * makes a draft; co-editing, dependents, locale
 * generation and experiment promotion write `data` alone, through
 * `ItemService.patch`; sending a newsletter is for site administrators and
 * publishes through `ItemService.patch`, the first door here. The editorial and
 * release routes have their own file (`editorial-releases-access`).
 */

const fx = accessFixture('pdr', {});
const PLAIN = 'plain';
const GATED = 'gated';
const past = () => new Date(Date.now() - 60_000).toISOString();
/** What a write must not get through, also as if they were fields. */
const live = () => ({ status: 'published', editorialState: 'approved', publishAt: past() });

describe.skipIf(!hasDbIntegrationUrl)('every door that changes what is public — DB integration', { timeout: 60_000 }, () => {
  let db: Database;
  const ids = new Map<string, string>();
  const tokens: Record<string, string> = {};

  const grants = (writable: string[]): Grant[] =>
    [PLAIN, GATED].flatMap((collection) => [
      { collection, action: 'read' },
      { collection, action: 'create', fields: writable },
      { collection, action: 'update', fields: writable },
    ]);

  beforeAll(async () => {
    db = await connectDbIntegration('publish-doors');
  });
  afterAll(async () => {
    if (db) await fx.teardown(db);
  });
  beforeEach(async () => {
    await fx.setup(db);
    for (const name of [PLAIN, GATED]) {
      const [row] = await db
        .insert(collections)
        .values({ siteId: fx.site, name, label: name, meta: name === GATED ? { editorialWorkflow: true } : {} })
        .returning({ id: collections.id });
      ids.set(name, row!.id);
      await db.insert(fields).values({ siteId: fx.site, collectionId: row!.id, name: 'title', type: 'string', interface: 'input' });
    }
    tokens.title = await fx.key(db, 'title', grants(['title']));
    tokens.full = await fx.key(db, 'full', grants(['*']));
  });

  async function principal(who: string) {
    const [row] = await db.select({ id: apiKeys.id }).from(apiKeys).where(and(eq(apiKeys.siteId, fx.site), eq(apiKeys.name, who)));
    return { type: 'api_key' as const, siteId: fx.site, apiKeyId: row!.id };
  }
  async function importRows(who: string, collection: string, mode: 'create' | 'upsert', rows: unknown[]) {
    const config = resolveImportConfig({});
    const compiled = await new SchemaService({ db: db as never, siteId: fx.site }).getCompiled(collection);
    const job = await createImportJob({
      db, siteId: fx.site, collection, mode, format: 'json', body: JSON.stringify(rows),
      schemaFields: compiled!.fields, principal: await principal(who), createdBy: null, config,
    } as never);
    await driveImportJob({ db, config, env: {} } as never, job.id, 20_000);
  }
  /** The write an agent's tool call ends in, whatever approval it went through. */
  async function agent(who: string, skill: string, args: Record<string, unknown>) {
    const grant = await new EffectiveCapabilityService({ db, siteId: fx.site }).resolve(await principal(who));
    if (!grant.allowed) throw new Error('the fixture key must resolve');
    const harness = new AISecureHarness({
      db, siteId: fx.site, schemaService: new SchemaService({ db, siteId: fx.site }),
      itemService: itemServiceForPrincipal({ db, siteId: fx.site }, grant.permissionContext!),
    });
    const { skills } = harness as unknown as { skills: Record<string, { handler: (args: unknown) => Promise<unknown> }> };
    await skills[skill]!.handler(args).catch(() => undefined);
  }
  async function graphql(who: string, query: string, variables: Record<string, unknown> = {}): Promise<any> {
    const res = await fx.request(tokens[who]!, 'POST', '/api/v1/graphql', { query, variables });
    return res.json();
  }
  async function revision(collection: string, id: string) {
    const [row] = await db
      .insert(revisions)
      .values({ siteId: fx.site, collectionId: ids.get(collection)!, itemId: id, delta: { after: { title: 'old', ...live() } } })
      .returning({ id: revisions.id });
    return row!.id;
  }

  /** `carries`: the door takes a status, so a caller with every right does publish through it. */
  interface Door {
    name: string;
    carries: boolean;
    go: (who: string, collection: string, id: string) => Promise<unknown>;
  }
  const rest = (method: string, path: (c: string, id: string) => string, body: unknown | (() => unknown)) =>
    (who: string, c: string, id: string) =>
      fx.call(tokens[who]!, method, path(c, id), typeof body === 'function' ? (body as () => unknown)() : body);
  const one = (c: string, id: string) => `/items/${c}/${id}`;
  const all = (c: string) => `/items/${c}`;

  const DOORS: Door[] = [
    { name: 'PATCH status', carries: true, go: rest('PATCH', one, { status: 'published' }) },
    { name: 'PATCH publish time', carries: true, go: rest('PATCH', one, () => ({ publishAt: past() })) },
    { name: 'PATCH data', carries: false, go: rest('PATCH', one, () => ({ data: { title: 'x', ...live() } })) },
    { name: 'PUT', carries: true, go: rest('PUT', one, { data: { title: 'x' }, status: 'published' }) },
    { name: 'POST status', carries: true, go: rest('POST', all, { data: { title: 'x' }, status: 'published' }) },
    { name: 'POST publish time', carries: true, go: rest('POST', all, () => ({ data: { title: 'x' }, publishAt: past() })) },
    { name: 'bulk create', carries: false, go: rest('POST', (c) => `/items/${c}/bulk`, () => ({ op: 'create', items: [{ title: 'x', ...live() }] })) },
    {
      name: 'bulk update', carries: false,
      go: (who, c, id) => fx.call(tokens[who]!, 'POST', `/items/${c}/bulk`, { op: 'update', items: [{ id, title: 'x', ...live() }] }),
    },
    {
      name: 'version promote', carries: false,
      go: async (who, c, id) => {
        const versions = `${one(c, id)}/versions`;
        expect((await fx.call(tokens[who]!, 'POST', versions, { key: 'v', name: 'v' })).status).toBe(201);
        await fx.call(tokens[who]!, 'PATCH', `${versions}/v`, { data: { title: 'x', ...live() } });
        await fx.call(tokens[who]!, 'POST', `${versions}/v/promote`, {});
      },
    },
    {
      name: 'revision restore', carries: false,
      go: async (who, c, id) => fx.call(tokens[who]!, 'POST', `${one(c, id)}/revisions/${await revision(c, id)}/restore`, {}),
    },
    {
      name: 'revision revert', carries: false,
      go: async (who, c, id) => fx.call(tokens[who]!, 'POST', `${one(c, id)}/revert/${await revision(c, id)}`, {}),
    },
    { name: 'import, new row', carries: true, go: (who, c) => importRows(who, c, 'create', [{ data: { title: 'x' }, ...live() }]) },
    { name: 'import, existing row', carries: true, go: (who, c, id) => importRows(who, c, 'upsert', [{ id, data: { title: 'x' }, ...live() }]) },
    { name: 'GraphQL create', carries: true, go: (who, c) => graphql(who, `mutation($d: JSON!) { create_${c}(data: $d, status: "published") { id } }`, { d: { title: 'x' } }) },
    { name: 'GraphQL update', carries: true, go: (who, c, id) => graphql(who, `mutation($d: JSON!) { update_${c}(id: "${id}", data: $d, status: "published") { id } }`, { d: { title: 'x' } }) },
    {
      // Neither is an argument of the mutations, so the whole request is refused.
      name: 'GraphQL publish time and editorial state', carries: false,
      go: async (who, c, id) => {
        for (const extra of [`publishAt: "${past()}"`, 'editorialState: "approved"']) {
          const { errors } = await graphql(who, `mutation { update_${c}(id: "${id}", ${extra}) { id } }`);
          expect(errors[0].message).toContain('Unknown argument');
        }
        await graphql(who, `mutation($d: JSON!) { update_${c}(id: "${id}", data: $d) { id } }`, { d: live() });
      },
    },
    { name: 'agent createItem', carries: true, go: (who, c) => agent(who, 'createItem', { collection: c, data: { title: 'x' }, status: 'published' }) },
    { name: 'agent updateItem', carries: true, go: (who, c, id) => agent(who, 'updateItem', { collection: c, id, data: { title: 'x' }, status: 'published' }) },
  ];

  /** Seed one draft, go through the door, let the scheduler run, and look at the whole collection. */
  async function after(door: Door, who: string, collection: string) {
    const [row] = await db
      .insert(items)
      .values({ siteId: fx.site, collectionId: ids.get(collection)!, data: { title: 'First' } })
      .returning({ id: items.id });
    await door.go(who, collection, row!.id);
    const rows = () => db.select().from(items).where(and(eq(items.siteId, fx.site), eq(items.collectionId, ids.get(collection)!)));
    const before = await rows();
    await sweepDuePublish({ db, scope: { include: [fx.site] } });
    return { before, after: await rows() };
  }

  it.each(DOORS)('$name: needs the right to write `status`', async (door) => {
    const { before } = await after(door, 'title', PLAIN);
    expect(before.length).toBeGreaterThan(0);
    for (const row of before) expect(row).toMatchObject({ status: 'draft', editorialState: null, publishAt: null });
  });

  it.each(DOORS)('$name: does not publish an unapproved item', async (door) => {
    const seen = await after(door, 'full', GATED);
    for (const row of [...seen.before, ...seen.after]) expect(row).toMatchObject({ status: 'draft', editorialState: null });
  });

  it.each(DOORS)('$name: publishes for a caller with the right only where the door takes a status', async (door) => {
    const seen = await after(door, 'full', PLAIN);
    expect(seen.after.some((row) => row.status === 'published')).toBe(door.carries);
  });
});

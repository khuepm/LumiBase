import { Hono } from 'hono';
import { and, asc, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { cdcChangeEvents, items, roles, settings, sites, type Database } from '@lumibase/database';
import type { AppEnv } from '../../../../env';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../../__tests__/helpers/db-harness';
import { ConfigExportService } from '../../../../services/config-export-service';
import { ConfigImportService } from '../../../../services/config-import-service';
import { DependentsService } from '../../../../services/dependents-service';
import { EditorialService } from '../../../../services/editorial-service';
import { ItemService } from '../../../../services/item-service';
import { SchemaService } from '../../../../services/schema-service';
import { runSchedulerTick } from '../../../../services/scheduler-worker';
import { languagesRouter } from '../../../../routes/languages';
import { releaseFlagsRouter } from '../../../release-flags/routes';
import { emitSettingSaved } from '../settings-events';

/**
 * Which writes must reach the Change Feed. Every case changes a row through a
 * production path other than a plain create, update or delete call, and asks
 * whether a consumer that only reads the feed would end up with the right
 * content.
 *
 * "Req" is `.kiro/specs/cdc-extension-integration/requirements.md`; "R" is
 * `.kiro/specs/cdc-feed-roadmap/requirements.md`. Skips without DATABASE_URL.
 */

const SITE = 'site_feed_capture_cases';
const ROLE = 'role_feed_capture_cases';

describe.skipIf(!hasDbIntegrationUrl)('Change Feed capture cases', () => {
  let db: Database;

  beforeAll(async () => {
    db = await connectDbIntegration('feed-capture-cases');
  });

  afterAll(async () => {
    if (!db) return;
    await db.delete(sites).where(eq(sites.id, SITE)).catch(() => undefined);
  });

  beforeEach(async () => {
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.insert(sites).values({
      organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`,
      id: SITE,
      name: SITE,
    });
    await db.insert(roles).values({ id: ROLE, siteId: SITE, name: 'admin', adminAccess: true } as never);
    await db.insert(settings).values({
      siteId: SITE, key: 'cdc_feed', value: { enabled: true, retentionDays: 7 }, scope: 'site',
    });
  });

  const schema = () => new SchemaService({ db, siteId: SITE });
  const itemService = () =>
    new ItemService({
      db,
      siteId: SITE,
      permissionCtx: { siteId: SITE, userId: null, roleId: ROLE, user: { roles: ['admin'] }, ip: null, headers: {}, apiKey: null } as never,
    });
  const clearFeed = () => db.delete(cdcChangeEvents).where(eq(cdcChangeEvents.siteId, SITE));
  const feed = () =>
    db
      .select()
      .from(cdcChangeEvents)
      .where(eq(cdcChangeEvents.siteId, SITE))
      .orderBy(asc(cdcChangeEvents.occurredAt), asc(cdcChangeEvents.id));
  const names = async () => (await feed()).map((event) => `${event.resource}.${event.operation}:${event.itemId}`);

  async function post(): Promise<string> {
    await schema().createCollection({ name: 'posts' });
    await schema().createField('posts', { name: 'title', type: 'string', interface: 'input' });
    const { id } = await itemService().create('posts', { data: { title: 'hello' } });
    await clearFeed();
    return id;
  }
  const setItem = (id: string, values: Partial<typeof items.$inferInsert>) =>
    db.update(items).set(values).where(and(eq(items.siteId, SITE), eq(items.id, id)));
  const status = async (id: string) =>
    (await db.select({ status: items.status }).from(items).where(and(eq(items.siteId, SITE), eq(items.id, id))))[0]!.status;

  it('TC18 a scheduled publish reaches the feed (Req 1.2)', async () => {
    const id = await post();
    await setItem(id, { status: 'draft', publishAt: new Date(Date.now() - 1_000) });
    await runSchedulerTick({ db, scope: { include: [SITE] } });
    expect(await status(id)).toBe('published');
    expect(await names()).toEqual([`item.update:${id}`]);
  });

  it('TC19 a scheduled unpublish reaches the feed (Req 1.2)', async () => {
    const id = await post();
    await setItem(id, { status: 'published', unpublishAt: new Date(Date.now() - 1_000) });
    await runSchedulerTick({ db, scope: { include: [SITE] } });
    expect(await status(id)).not.toBe('published');
    expect(await names()).toEqual([`item.update:${id}`]);
  });

  it('TC20 an editorial workflow step reaches the feed (Req 1.2)', async () => {
    const id = await post();
    await setItem(id, { status: 'draft', editorialState: 'draft' });
    // Who submits has to be named since 2.7.0: here a system flow.
    const caller = { items: itemService(), principal: null, isEndUser: false, isPerson: false, email: null };
    await new EditorialService({ db, siteId: SITE, caller }).submitReview('posts', id);
    expect(await names()).toEqual([`item.update:${id}`]);
  });

  it('TC21 publishing an item says that its status changed (Req 1.1, changedFields)', async () => {
    const id = await post();
    await setItem(id, { status: 'draft' });
    await itemService().patch('posts', id, { status: 'published' });
    const [event] = await feed();
    expect(event).toMatchObject({ operation: 'update', itemId: id });
    expect(event!.changedFields).toContain('status');
  });

  it('TC22 a permanent delete reaches the feed as a delete (Req 1.2)', async () => {
    const id = await post();
    expect(await itemService().hardDelete('posts', id)).toBe(true);
    expect(await names()).toEqual([`item.delete:${id}`]);
  });

  it('TC23 items whose relation is cleared by a delete reach the feed (Req 1.2)', async () => {
    await schema().createCollection({ name: 'authors' });
    await schema().createField('authors', { name: 'name', type: 'string', interface: 'input' });
    await schema().createCollection({ name: 'books' });
    await schema().createField('books', { name: 'author', type: 'string', interface: 'm2o' });
    const relation = await schema().createRelation({
      manyCollection: 'books', manyField: 'author', oneCollection: 'authors', type: 'm2o', onDelete: 'set null',
    } as never);
    const author = await itemService().create('authors', { data: { name: 'Ada' } });
    const book = await itemService().create('books', { data: { author: author.id } });
    await clearFeed();
    const result = await new DependentsService({ db, siteId: SITE, permissions: null } as never).applyResolution(
      'authors', author.id, 'set_null', (relation as { id: string }).id,
    );
    expect(result.affected).toBe(1);
    expect(await names()).toEqual([`item.update:${book.id}`]);
  });

  it('TC24 a collection created with its fields in one schema save is announced (Req 1.2, collections.*)', async () => {
    await schema().updateSchema('events', { name: 'events', fields: [{ name: 'title', type: 'string', interface: 'input' }] } as never);
    expect(await schema().getCompiled('events')).toBeTruthy();
    const created = (await feed()).filter((event) => event.resource === 'collection' && event.operation === 'create');
    expect(created).toHaveLength(1);
  });

  it('TC25 settings written by a config import reach the feed (R2.2)', async () => {
    const { contentHash: _hash, checksum: _sum, ...manifest } = (await new ConfigExportService({ db, siteId: SITE }).export()) as unknown as Record<string, unknown> & { settings: unknown[] };
    await clearFeed();
    await new ConfigImportService({ db, siteId: SITE }).apply(
      { ...manifest, settings: [...manifest.settings, { key: 'theme', value: { mode: 'dark' }, scope: 'site' }] } as never,
      'merge',
    );
    expect(await db.select().from(settings).where(and(eq(settings.siteId, SITE), eq(settings.key, 'theme')))).toHaveLength(1);
    expect((await feed()).filter((event) => event.resource === 'setting').map((event) => event.itemId)).toEqual(['theme']);
  });

  it('TC26 two quick saves on a dedicated settings endpoint give two events, in order (#1317, R2.1)', async () => {
    const pending: Promise<unknown>[] = [];
    // The real connection, 20 ms further away: the row is read again late.
    const distant = {
      insert: db.insert.bind(db),
      select: (columns: never) => ({
        from: (table: never) => ({
          where: (condition: never) => ({
            limit: async (count: number) => {
              await new Promise((resolve) => setTimeout(resolve, 20));
              return db.select(columns).from(table).where(condition).limit(count);
            },
          }),
        }),
      }),
    } as unknown as Database;
    const app = new Hono<AppEnv>();
    // Same shape as PUT /uploads/policy: write the row, then report it.
    app.put('/policy/:value', async (c) => {
      const value = { maxBytes: Number(c.req.param('value')) };
      c.set('siteId', SITE);
      c.set('db', distant);
      c.set('runtime', {} as never);
      await db
        .insert(settings)
        .values({ siteId: SITE, key: 'upload_policy', value, scope: 'site' })
        .onConflictDoUpdate({ target: [settings.siteId, settings.key], set: { value } });
      await emitSettingSaved(c, 'upload_policy', SITE);
      return c.json({ data: value });
    });
    const executionCtx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException: () => undefined };
    const expected: number[] = [];
    for (let value = 1; value <= 3; value++) {
      expect((await app.request(`/policy/${value}`, { method: 'PUT' }, {}, executionCtx as never)).status).toBe(200);
      expected.push(value);
    }
    await Promise.all(pending);
    const values = (await feed()).map((event) => (event.payload as { value: { maxBytes: number } }).value.maxBytes);
    expect(values).toEqual(expected);
  });

  it('a full schema save announces only what it changed', async () => {
    const body = { name: 'events', fields: [
      { name: 'title', type: 'string', interface: 'input' },
      { name: 'place', type: 'string', interface: 'input' },
    ] };
    await schema().updateSchema('events', body as never);
    await clearFeed();
    await schema().updateSchema('events', { ...body, fields: [body.fields[0], { ...body.fields[1], label: 'Venue' }] } as never);
    expect(await names()).toEqual(['field.update:place']);
  });

  it('a config import that removes a setting says so, and stays silent about the unchanged ones', async () => {
    await db.insert(settings).values({ siteId: SITE, key: 'theme', value: { mode: 'dark', accent: 'red' }, scope: 'site' });
    const { contentHash: _hash, checksum: _sum, ...manifest } = (await new ConfigExportService({ db, siteId: SITE }).export()) as unknown as Record<string, unknown> & { settings: { key: string }[] };
    const importer = new ConfigImportService({ db, siteId: SITE });
    await clearFeed();
    await importer.apply(manifest as never, 'replace-all');
    expect(await names()).toEqual([]);
    await importer.apply({ ...manifest, settings: manifest.settings.filter((row) => row.key !== 'theme') } as never, 'replace-all');
    expect(await names()).toEqual(['setting.delete:theme']);
  });

  it('language changes reach the feed as a settings update', async () => {
    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('siteId', SITE);
      c.set('db', db);
      c.set('auth', { userId: null, roles: ['admin'], raw: {} } as never);
      c.set('permissionCtx' as never, { siteId: SITE, userId: null, roleId: ROLE, user: { roles: ['admin'] }, ip: null, headers: {}, apiKey: null } as never);
      await next();
    });
    app.route('/languages', languagesRouter);
    const response = await app.request('/languages', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: 'vi', name: 'Tiếng Việt' }),
    });
    expect(response.status, await response.clone().text()).toBe(201);
    const events = await feed();
    expect(events.map((event) => `${event.resource}.${event.operation}`)).toEqual(['setting.update']);
  });

  it('a release flag choice reaches the feed once, and repeating it says nothing', async () => {
    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('siteId', SITE);
      c.set('db', db);
      c.set('auth', { email: 'dev@feed.test', roles: ['admin'], raw: { dev: true } } as never);
      c.set('runtime', {} as never);
      await next();
    });
    app.route('/release-flags', releaseFlagsRouter);
    const choose = () =>
      app.request('/release-flags/site', {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ flags: { 'content-environments': true } }),
      }, {});
    const response = await choose();
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await names()).toEqual(['setting.update:release.flags']);
    expect((await choose()).status).toBe(200);
    expect(await names()).toEqual(['setting.update:release.flags']);
  });
});

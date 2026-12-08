import { and, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  agentMemory,
  agentRuns,
  apiKeys,
  auditLog,
  collections,
  environments,
  extensions,
  fields,
  files,
  items,
  organizations,
  permissions as permissionsTable,
  policies,
  pushSubscriptions,
  relations,
  revisions,
  rolePolicies,
  roles,
  settings,
  sites,
  userSites,
  users,
  webhooks,
  type Database,
} from '@lumibase/database';
import { MemoryCacheProvider } from '@lumibase/runtime';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import type { AppEnv, AuthPrincipal } from '../../../env';
import { createWebhookEnvelopeSender, type DispatchableSubscription } from '../../../modules/cdc/change-feed/dispatcher';
import { emitAgentNotification } from '../../../modules/notifications/agent-notifications';
import { sendWebPush } from '../../../modules/notifications/web-push';
import { AuditLogger } from '../../../modules/audit/logger';
import { environmentsRouter } from '../../../routes/environments';
import { filesRouter } from '../../../routes/files';
import { __resetPermissionProcessCacheForTests } from '../../permission-service';
import { guardedFetch } from '../../ssrf-guard';
import { MemoryStorage } from '../../files/__tests__/memory-repo';
import { ItemService } from '../../item-service';
import { SchemaService } from '../../schema-service';
import { sweepDuePublish, sweepDueUnpublish, sweepRetention } from '../../scheduler-worker';
import { promoteContent } from '../content-promote';
import { envHarness, keyProvider } from './helpers';

vi.mock('../../ssrf-guard', async (orig) => ({ ...(await orig<object>()), guardedFetch: vi.fn(async () => new Response('ok', { status: 200 })) }));
vi.mock('../../../modules/notifications/web-push', async (orig) => ({ ...(await orig<object>()), sendWebPush: vi.fn(async () => ({ ok: true, status: 201 })) }));

/**
 * Gate checklist of #853 (tasks.md GB / GD / cross-site security) that the
 * per-phase suites did not already prove: relations of every kind resolve in
 * the environment, scheduled sweeps and retention stay on their own site,
 * envelope encryption survives the fork, no side effect leaves an
 * environment, a file deleted or replaced in an environment never touches the
 * origin's object, excluded tables stay empty, a promote is bounded by the
 * caller's origin permissions / editorial gate / pins, and the route guards
 * of the cross-site checklist hold.
 */

const ORIGIN = 'site_env_gates_origin';
const OTHER = 'site_env_gates_other';
const ADMIN = 'usr_env_gates_admin';
const READER = 'usr_env_gates_reader';
const ROLE = 'role_env_gates_reader';

describe.skipIf(!hasDbIntegrationUrl)('Content Environments — gate checklist (DB integration)', () => {
  let db: Database;
  const h = envHarness(() => db, ORIGIN, ADMIN);
  const other = envHarness(() => db, OTHER, ADMIN);
  const svc = (siteId: string) => new ItemService({ db, siteId, keyProvider });
  const row = async (siteId: string, id: string) => (await db.select().from(items).where(and(eq(items.siteId, siteId), eq(items.id, id))))[0];
  const envRow = async (id: string) => (await db.select().from(environments).where(eq(environments.id, id)))[0]!;

  beforeAll(async () => {
    db = await connectDbIntegration('environments-gates');
  });
  afterAll(async () => {
    if (!db) return;
    await other.cleanup();
    await h.cleanup();
    await db.delete(users).where(eq(users.id, READER)).catch(() => undefined);
    await db.delete(organizations).where(eq(organizations.slug, 'env-gates-other')).catch(() => undefined);
  });

  beforeEach(async () => {
    vi.mocked(guardedFetch).mockClear();
    vi.mocked(sendWebPush).mockClear();
    __resetPermissionProcessCacheForTests();
    await other.reset();
    await h.reset();
    const s = new SchemaService({ db, siteId: ORIGIN });
    await s.createCollection({ name: 'authors', label: 'Authors', primaryKeyType: 'string' });
    await s.createField('authors', { name: 'name', type: 'string', interface: 'input' });
    await s.createCollection({ name: 'posts', label: 'Posts', primaryKeyType: 'string' });
    await s.createField('posts', { name: 'title', type: 'string', interface: 'input' });
    await s.createField('posts', { name: 'author', type: 'string', interface: 'select-dropdown-m2o' });
    await s.createField('posts', { name: 'note', type: 'string', interface: 'input', encrypted: true });
    await s.createCollection({ name: 'tags', label: 'Tags', primaryKeyType: 'string' });
    await s.createField('tags', { name: 'label', type: 'string', interface: 'input' });
    // m2m junction and m2a junction.
    await s.createCollection({ name: 'posts_tags', label: 'Posts tags', primaryKeyType: 'string' });
    await s.createField('posts_tags', { name: 'posts_id', type: 'string', interface: 'input' });
    await s.createField('posts_tags', { name: 'tags_id', type: 'string', interface: 'input' });
    await s.createCollection({ name: 'quotes', label: 'Quotes', primaryKeyType: 'string' });
    await s.createField('quotes', { name: 'text', type: 'string', interface: 'input' });
    await s.createCollection({ name: 'posts_blocks', label: 'Posts blocks', primaryKeyType: 'string' });
    await s.createField('posts_blocks', { name: 'posts_id', type: 'string', interface: 'input' });
    await s.createField('posts_blocks', { name: 'item', type: 'string', interface: 'input' });
    await s.createField('posts_blocks', { name: 'collection', type: 'string', interface: 'input' });
    await db.insert(relations).values([
      // m2o posts.author → authors, with its o2m alias authors.posts.
      { siteId: ORIGIN, manyCollection: 'posts', manyField: 'author', oneCollection: 'authors', oneField: 'posts', type: 'm2o' },
      // m2m posts ↔ tags through posts_tags.
      { siteId: ORIGIN, manyCollection: 'posts_tags', manyField: 'posts_id', oneCollection: 'posts', oneField: 'tags', junctionCollection: 'posts_tags', junctionManyField: 'posts_id', junctionOneField: 'tags_id', type: 'm2m' },
      { siteId: ORIGIN, manyCollection: 'posts_tags', manyField: 'tags_id', oneCollection: 'tags', type: 'm2o' },
      // m2a posts → (quotes | tags) through posts_blocks.
      { siteId: ORIGIN, manyCollection: 'posts_blocks', manyField: 'posts_id', oneCollection: 'posts', oneField: 'blocks', type: 'm2o' },
      { siteId: ORIGIN, manyCollection: 'posts_blocks', manyField: 'item', oneCollection: 'quotes', type: 'm2a', meta: { oneAllowedCollections: ['quotes', 'tags'], oneCollectionField: 'collection' } },
    ]);
    const o = svc(ORIGIN);
    await o.create('authors', { data: { id: 'ada', name: 'Ada' } });
    await o.create('tags', { data: { id: 'news', label: 'news' } });
    await o.create('quotes', { data: { id: 'q1', text: 'to be' } });
    await o.create('posts', { data: { id: 'hello', title: 'Hello', author: 'ada', note: 'secret-note' } });
    await o.create('posts_tags', { data: { id: 'pt1', posts_id: 'hello', tags_id: 'news' } });
    await o.create('posts_blocks', { data: { id: 'pb1', posts_id: 'hello', item: 'q1', collection: 'quotes' } });
    await o.create('posts_blocks', { data: { id: 'pb2', posts_id: 'hello', item: 'news', collection: 'tags' } });
  });

  // ── GB ──────────────────────────────────────────────────────────────────

  it('GB: fork `all` copies every row in scope and every m2o/o2m/m2m/m2a reference resolves in the environment', async () => {
    const env = await h.fork('rel');
    const count = async (site: string) => {
      const out: Record<string, number> = {};
      for (const [name, t] of Object.entries({ collections, fields, relations })) {
        out[name] = (await db.select({ n: sql<number>`count(*)::int` }).from(t).where(eq(t.siteId, site)))[0]!.n;
      }
      const perColl = await db
        .select({ name: collections.name, n: sql<number>`count(*)::int` })
        .from(items)
        .innerJoin(collections, and(eq(collections.id, items.collectionId), eq(collections.siteId, items.siteId)))
        .where(eq(items.siteId, site))
        .groupBy(collections.name);
      for (const r of perColl) out[`items:${r.name}`] = r.n;
      return out;
    };
    expect(await count(env.siteId)).toEqual(await count(ORIGIN));

    // Every reference names an item that exists in the environment itself.
    const exists = async (collection: string, id: unknown) =>
      (
        await db
          .select({ id: items.id })
          .from(items)
          .innerJoin(collections, and(eq(collections.id, items.collectionId), eq(collections.siteId, items.siteId)))
          .where(and(eq(items.siteId, env.siteId), eq(collections.name, collection), eq(items.id, String(id))))
      ).length === 1;
    const data = async (id: string) => (await row(env.siteId, id))!.data as Record<string, unknown>;
    expect(await exists('authors', (await data('hello')).author)).toBe(true); // m2o (and its o2m alias)
    const pt = await data('pt1');
    expect(await exists('posts', pt.posts_id)).toBe(true); // m2m, both sides
    expect(await exists('tags', pt.tags_id)).toBe(true);
    for (const id of ['pb1', 'pb2']) {
      const pb = await data(id);
      expect(await exists('posts', pb.posts_id)).toBe(true); // m2a: the item in the collection it names
      expect(await exists(String(pb.collection), pb.item)).toBe(true);
    }
    const childRelations = await db.select().from(relations).where(eq(relations.siteId, env.siteId));
    expect(childRelations.map((r) => r.type).sort()).toEqual(['m2a', 'm2m', 'm2o', 'm2o', 'm2o']);
    // The environment's ItemService reads the relation like the origin's.
    expect((await svc(env.siteId).detail('posts', 'hello')).data).toMatchObject({ author: 'ada' });
  });

  it('GB canary: scheduled publish / unpublish and retention on the environment item never touch the origin item with the same id', async () => {
    const env = await h.fork('sched');
    const snap = async () => {
      const r = (await row(ORIGIN, 'hello'))!;
      return { data: r.data, status: r.status, version: r.version, updatedAt: r.updatedAt, deletedAt: r.deletedAt };
    };
    const before = await snap();
    const past = new Date(Date.now() - 60_000);
    await db.update(items).set({ publishAt: past }).where(and(eq(items.siteId, env.siteId), eq(items.id, 'hello')));
    await sweepDuePublish({ db });
    expect((await row(env.siteId, 'hello'))!.status).toBe('published');
    expect(await snap()).toEqual(before);

    await db.update(items).set({ unpublishAt: past }).where(and(eq(items.siteId, env.siteId), eq(items.id, 'hello')));
    await sweepDueUnpublish({ db });
    expect((await row(env.siteId, 'hello'))!.status).not.toBe('published');
    expect(await snap()).toEqual(before);

    await db.insert(settings).values({ siteId: env.siteId, key: 'retention.policies', value: { policies: [{ collection: 'posts', maxAgeDays: 0, action: 'hard_delete' }] } });
    await sweepRetention({ db }, new Date(Date.now() + 60_000));
    expect(await row(env.siteId, 'hello')).toBeUndefined();
    expect(await snap()).toEqual(before);
  });

  it('GB: a field encrypted in envelope mode is readable in the environment after the fork', async () => {
    await db.insert(settings).values({ siteId: ORIGIN, key: 'encryption.envelope', value: { enabled: true, migration: { direction: null, status: 'idle', cursor: null, processed: 0, startedAt: null, updatedAt: null } } });
    await svc(ORIGIN).create('posts', { data: { id: 'env-mode', title: 'E', note: 'enveloped' } });
    const origin = (await row(ORIGIN, 'env-mode'))!;
    expect(origin.dekWrapped).toBeTruthy(); // really envelope mode
    const env = await h.fork('envelope');
    const child = (await row(env.siteId, 'env-mode'))!;
    expect(JSON.stringify(child.data)).not.toContain('enveloped');
    const plain = await svc(env.siteId).decryptStoredData('posts', 'env-mode', child.data as Record<string, unknown>, child.dekWrapped);
    expect(plain.note).toBe('enveloped');
    // The shared-mode item too.
    const hello = (await row(env.siteId, 'hello'))!;
    expect((await svc(env.siteId).decryptStoredData('posts', 'hello', hello.data as Record<string, unknown>, hello.dekWrapped)).note).toBe('secret-note');
  });

  it('GB: writing in the environment sends 0 webhooks, 0 pushes, starts 0 agent runs and 0 extensions (the origin is the positive control)', async () => {
    const hookOf = async (site: string) => {
      const [w] = await db.insert(webhooks).values({ siteId: site, name: `hook-${site}`, url: 'https://hooks.example/x', secret: 's3cret', status: 'active' }).returning();
      return w!;
    };
    const originHook = await hookOf(ORIGIN);
    const env = await h.fork('quiet');
    // Even an environment admin re-arming a webhook with a secret does not make it deliver.
    const envHook = await hookOf(env.siteId);
    const sub = (site: string, webhookId: string): DispatchableSubscription => ({
      id: `sub-${site}`, siteId: site, name: 'sub', kind: 'webhook', collections: ['posts'], operations: ['update'] as DispatchableSubscription['operations'],
      payloadMode: 'reference', cursor: null, consecutiveFailures: 0, webhookId, extensionName: null,
    });
    await svc(env.siteId).patch('posts', 'hello', { data: { title: 'env write' } });
    const sender = createWebhookEnvelopeSender(db);
    const refused = await sender.deliver(sub(env.siteId, envHook.id), []);
    expect(refused.ok).toBe(false);
    expect(guardedFetch).not.toHaveBeenCalled();
    expect((await sender.deliver(sub(ORIGIN, originHook.id), [])).ok).toBe(true);
    expect(guardedFetch).toHaveBeenCalledTimes(1);

    // Push: counted at the transport.
    const vapid = { publicKey: 'x', privateKey: 'y', subject: 'mailto:ops@x.dev' } as Parameters<typeof emitAgentNotification>[0]['vapid'];
    for (const site of [ORIGIN, env.siteId]) {
      await db.insert(pushSubscriptions).values({ siteId: site, userId: ADMIN, endpoint: `https://push.example/${site}`, p256dh: 'p', auth: 'a' });
    }
    const note = { kind: 'run' as const, severity: 'info' as const, title: 't', body: 'b', entityId: 'hello' };
    await emitAgentNotification({ db, siteId: env.siteId, vapid }, note);
    expect(sendWebPush).not.toHaveBeenCalled();
    await emitAgentNotification({ db, siteId: ORIGIN, vapid }, note);
    expect(sendWebPush).toHaveBeenCalledTimes(1);

    // No agent run and no extension exists in the environment after the fork and the write.
    expect((await db.select().from(agentRuns).where(eq(agentRuns.siteId, env.siteId))).length).toBe(0);
    expect((await db.select().from(extensions).where(eq(extensions.siteId, env.siteId))).length).toBe(0);
  });

  it('GB: deleting or replacing a file in the environment never touches the object the origin uses; deleting the environment keeps every origin file', async () => {
    const storage = new MemoryStorage();
    await storage.put('shared/cover.png', Buffer.from('origin-bytes'), { contentType: 'image/png' });
    await db.insert(files).values({ siteId: ORIGIN, filenameDisk: 'shared/cover.png', filenameDownload: 'cover.png', mime: 'image/png', filesize: 12 });
    await db.insert(files).values({ siteId: ORIGIN, filenameDisk: 'shared/logo.png', filenameDownload: 'logo.png', mime: 'image/png', filesize: 12 });
    await storage.put('shared/logo.png', Buffer.from('logo-bytes'), { contentType: 'image/png' });
    const env = await h.fork('media');
    const childFiles = await db.select().from(files).where(eq(files.siteId, env.siteId));
    const cover = childFiles.find((f) => f.filenameDisk === 'shared/cover.png')!;
    const logo = childFiles.find((f) => f.filenameDisk === 'shared/logo.png')!;

    const app = new Hono<AppEnv>();
    const who: AuthPrincipal = { type: 'user', userId: ADMIN, email: `${ADMIN}@x.dev`, roles: [], raw: {} };
    app.use('*', async (c, next) => {
      c.set('db', db);
      c.set('siteId', env.siteId);
      c.set('auth', who);
      c.set('runtime', { cache: new MemoryCacheProvider(), keys: keyProvider, storage } as unknown as AppEnv['Variables']['runtime']);
      await next();
    });
    app.route('/files', filesRouter);

    const del = await app.request(`/files/${cover.id}?confirm=true`, { method: 'DELETE' });
    expect(del.status).toBe(200);
    expect(await db.select().from(files).where(eq(files.id, cover.id))).toEqual([]);
    expect(await storage.get('shared/cover.png')).toBeTruthy();

    const put = await app.request(`/files/${logo.id}/content`, { method: 'PUT', headers: { 'content-type': 'image/png' }, body: Buffer.from('env-bytes') });
    expect(put.status).toBeLessThan(300);
    const [replaced] = await db.select().from(files).where(eq(files.id, logo.id));
    expect(replaced!.filenameDisk.startsWith(`sites/${env.siteId}/files/`)).toBe(true);
    const originLogo = await storage.get('shared/logo.png');
    expect(Buffer.from(await new Response(originLogo!.body as BodyInit).arrayBuffer()).toString()).toBe('logo-bytes');

    expect((await h.call('DELETE', '/environments/media')).status).toBe(200);
    const originFiles = await db.select().from(files).where(eq(files.siteId, ORIGIN));
    expect(originFiles).toHaveLength(2);
    for (const f of originFiles) expect(await storage.get(f.filenameDisk)).toBeTruthy();
  });

  it('GB: excluded tables (API keys, secrets, sessions, audit, revisions, agent memory, trust ledger…) are empty in the environment', async () => {
    await db.insert(apiKeys).values({ siteId: ORIGIN, name: 'prod key', prefix: 'lb_gates', tokenHash: 'hash-env-gates', createdBy: ADMIN } as typeof apiKeys.$inferInsert);
    await db.insert(agentMemory).values({ siteId: ORIGIN, scope: 'site', sourceType: 'note', content: 'remember' });
    expect((await db.select().from(revisions).where(eq(revisions.siteId, ORIGIN))).length).toBeGreaterThan(0);
    await new AuditLogger({ db, siteId: ORIGIN }).write({ event: 'settings_updated', requestId: null, metadata: {} });
    expect((await db.select().from(auditLog).where(eq(auditLog.siteId, ORIGIN))).length).toBeGreaterThan(0);
    const env = await h.fork('excluded');

    // Every table with a site_id: what the child holds is the fork's copy list, nothing else.
    const tables = (await db.execute(sql`
      select c.table_name as t from information_schema.columns c
      join information_schema.tables x on x.table_name = c.table_name and x.table_schema = c.table_schema and x.table_type = 'BASE TABLE'
      where c.table_schema = 'public' and c.column_name = 'site_id' order by 1
    `)) as unknown as Array<{ t: string }>;
    const populated: string[] = [];
    for (const { t } of tables) {
      const [r] = (await db.execute(sql`select count(*)::int as n from ${sql.identifier(t)} where site_id = ${env.siteId}`)) as unknown as Array<{ n: number }>;
      if (r!.n > 0) populated.push(t);
    }
    const COPIED = new Set([
      'lumibase_collections', 'lumibase_fields', 'lumibase_relations', 'lumibase_items', 'lumibase_files', 'lumibase_settings',
      'lumibase_roles', 'lumibase_policies', 'lumibase_permissions', 'lumibase_user_sites', 'lumibase_webhooks', 'lumibase_flows',
      'lumibase_environment_lineage', 'lumibase_folders', 'lumibase_presets', 'lumibase_translations', 'lumibase_operations',
    ]);
    expect(populated.filter((t) => !COPIED.has(t))).toEqual([]);
    for (const t of ['lumibase_api_keys', 'lumibase_agent_tool_secrets', 'lumibase_preview_secrets', 'lumibase_refresh_tokens', 'lumibase_review_sessions', 'lumibase_upload_sessions', 'lumibase_audit_log', 'lumibase_revisions', 'lumibase_agent_memory', 'lumibase_agent_autonomy_grants']) {
      expect(populated).not.toContain(t);
    }
  });

  // ── GD: a promote is an ordinary write of the caller in the origin ─────────

  async function memberWithoutWrite() {
    await db.insert(users).values({ id: READER, email: 'env-gates-reader@x.dev', status: 'active' }).onConflictDoNothing();
    await db.insert(roles).values({ id: ROLE, siteId: ORIGIN, name: 'reader', adminAccess: false, appAccess: true });
    await db.insert(userSites).values({ userId: READER, siteId: ORIGIN, roleId: ROLE });
    const [policy] = await db.insert(policies).values({ siteId: ORIGIN, name: 'read posts', adminAccess: false, appAccess: true }).returning();
    await db.insert(permissionsTable).values(['posts', 'authors'].map((collection) => ({ siteId: ORIGIN, policyId: policy!.id, collection, action: 'read', fields: ['*'] })));
    await db.insert(rolePolicies).values({ roleId: ROLE, policyId: policy!.id, priority: 0 });
  }

  it('GD / security: a user who may edit the environment but not write the origin promotes nothing', async () => {
    await memberWithoutWrite();
    const env = await h.fork('noperm');
    // Admin of the environment.
    const [envAdminRole] = await db.select().from(roles).where(and(eq(roles.siteId, env.siteId), eq(roles.adminAccess, true))).limit(1);
    await db.insert(userSites).values({ userId: READER, siteId: env.siteId, roleId: envAdminRole!.id }).onConflictDoNothing();
    await svc(env.siteId).patch('posts', 'hello', { data: { title: 'env edit' } });
    await svc(env.siteId).create('posts', { data: { id: 'brand-new', title: 'New' } });
    const before = await db.select({ id: items.id, data: items.data, version: items.version }).from(items).where(eq(items.siteId, ORIGIN));

    // Route: the origin's site-admin gate refuses outright.
    const reader: AuthPrincipal = { type: 'user', userId: READER, email: 'env-gates-reader@x.dev', roles: [], raw: {} };
    const res = await h.app(ORIGIN, reader).request('/environments/noperm/promote/content', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ dryRun: false }) });
    expect(res.status).toBe(403);

    // Service: even with the route bypassed, every item is refused by the caller's own origin RBAC.
    const result = await promoteContent(
      {
        db,
        systemDb: db,
        userId: READER,
        keyProvider,
        originItems: () => new ItemService({ db, siteId: ORIGIN, keyProvider, userId: READER, permissionCtx: { userId: READER, siteId: ORIGIN, roleId: ROLE, ip: null, headers: {} } }),
      },
      await envRow(env.id),
      { dryRun: false },
    );
    const written = (result.outcomes ?? []).filter((o) => ['promoted', 'created', 'deleted'].includes(o.outcome));
    expect(written).toEqual([]);
    expect((result.outcomes ?? []).filter((o) => o.outcome === 'failed').map((o) => o.reason)).toEqual(expect.arrayContaining(['FORBIDDEN']));
    expect(await db.select({ id: items.id, data: items.data, version: items.version }).from(items).where(eq(items.siteId, ORIGIN))).toEqual(before);
  });

  it('GD: the origin editorial gate and pinned fields hold for a promote as for a normal write', async () => {
    const env = await h.fork('gates');
    await svc(env.siteId).create('posts', { data: { id: 'live-now', title: 'Live' }, status: 'published' });
    await svc(env.siteId).patch('posts', 'hello', { data: { title: 'agent title' } });
    // The origin turns its editorial workflow on and a human pins `title`.
    const [posts] = await db.select().from(collections).where(and(eq(collections.siteId, ORIGIN), eq(collections.name, 'posts')));
    await db.update(collections).set({ meta: { ...(posts!.meta as object), editorialWorkflow: true } }).where(eq(collections.id, posts!.id));
    await db.update(items).set({ pinnedFields: ['title'] }).where(and(eq(items.siteId, ORIGIN), eq(items.id, 'hello')));
    const before = await db.select({ id: items.id, data: items.data, version: items.version }).from(items).where(eq(items.siteId, ORIGIN));

    // Run by an agent principal: pins bind it exactly as they bind the agent's own writes.
    const result = await promoteContent(
      { db, systemDb: db, userId: ADMIN, keyProvider, originItems: () => new ItemService({ db, siteId: ORIGIN, keyProvider, provenance: { authorType: 'agent' } }) },
      await envRow(env.id),
      { dryRun: false },
    );
    const reason = (id: string) => result.outcomes!.find((o) => o.itemId === id)?.reason;
    expect(reason('live-now')).toBe('EDITORIAL_GATE_REQUIRED');
    expect(reason('hello')).toBe('PINNED_BY_HUMAN');
    expect(await db.select({ id: items.id, data: items.data, version: items.version }).from(items).where(eq(items.siteId, ORIGIN))).toEqual(before);

    // Positive control: a human promote of the same pinned item goes through (pins bind agents only).
    const human = await h.call('POST', '/environments/gates/promote/content', { dryRun: false, items: [{ collection: 'posts', itemId: 'hello' }] });
    expect(human.status).toBe(200);
    expect(((await row(ORIGIN, 'hello'))!.data as Record<string, unknown>).title).toBe('agent title');
  });

  it('GD: after a promote no environment id is left in any origin item data', async () => {
    const env = await h.fork('scan');
    const e = svc(env.siteId);
    await e.create('authors', { data: { id: 'grace', name: 'Grace' } });
    await e.create('posts', { data: { id: 'p-new', title: 'New', author: 'grace' } });
    await db.insert(files).values({ siteId: env.siteId, filenameDisk: `sites/${env.siteId}/files/1_env.png`, filenameDownload: 'env.png', mime: 'image/png', filesize: 1 });
    const res = await h.call('POST', '/environments/scan/promote/content', { dryRun: false });
    expect(res.status).toBe(200);
    const envOnlyIds = new Set([env.siteId, env.id, ...(await db.select({ id: files.id }).from(files).where(eq(files.siteId, env.siteId))).map((f) => f.id)]);
    for (const f of await db.select({ id: files.id }).from(files).where(eq(files.siteId, ORIGIN))) envOnlyIds.delete(f.id);
    const originData = JSON.stringify((await db.select({ data: items.data }).from(items).where(eq(items.siteId, ORIGIN))).map((r) => r.data));
    for (const id of envOnlyIds) expect(originData).not.toContain(id);
    expect(((await row(ORIGIN, 'p-new'))!.data as Record<string, unknown>).author).toBe('grace');
  });

  // ── Cross-site security checklist ────────────────────────────────────────

  it('security: no route accepts a second siteId; the pair is loaded from `environments` of the context site', async () => {
    await h.fork('strict');
    for (const [path, body] of [
      ['/environments', { key: 'x2', name: 'x', siteId: OTHER }],
      ['/environments/strict/promote/content', { dryRun: true, siteId: OTHER }],
      ['/environments/strict/promote/schema', { dryRun: true, originSiteId: OTHER }],
      ['/environments/strict/merge', { dryRun: true, environmentSiteId: OTHER }],
    ] as const) {
      const res = await h.call('POST', path, body);
      expect(res.status, path).toBe(400);
    }
  });

  it('security: promote / merge / revert / detail with another origin\'s key is 404 (no existence leak)', async () => {
    await other.fork('theirs');
    const runs = await db.select({ id: environments.id }).from(environments).where(eq(environments.siteId, OTHER));
    expect(runs).toHaveLength(1);
    for (const [method, path] of [
      ['GET', '/environments/theirs'],
      ['POST', '/environments/theirs/promote/content'],
      ['POST', '/environments/theirs/promote/schema'],
      ['POST', '/environments/theirs/merge'],
      ['GET', '/environments/theirs/merge-runs'],
      ['POST', '/environments/theirs/merge-runs/any/revert'],
      ['DELETE', '/environments/theirs'],
    ] as const) {
      const res = await h.call(method, path, method === 'POST' ? { dryRun: true } : undefined);
      expect(res.status, `${method} ${path}`).toBe(404);
    }
    expect((await db.select().from(environments).where(eq(environments.siteId, OTHER))).length).toBe(1);
  });

  it('security: an environment whose site moved to another organization is refused by the service', async () => {
    const env = await h.fork('moved');
    const [org] = await db.insert(organizations).values({ slug: 'env-gates-other', name: 'Other org' } as typeof organizations.$inferInsert).returning();
    await db.update(sites).set({ organizationId: org!.id }).where(eq(sites.id, env.siteId));
    for (const path of ['/environments/moved/promote/content', '/environments/moved/merge', '/environments/moved/promote/schema']) {
      const res = await h.call('POST', path, { dryRun: true });
      expect(res.status, path).toBe(403);
      expect(res.json.errors![0]!.code).toBe('ENVIRONMENT_ORGANIZATION_MISMATCH');
    }
  });

  it('security: an API key — even one with schema:write and admin — is refused on every /environments route', async () => {
    await h.fork('keyed');
    const key: AuthPrincipal = { type: 'api_key', userId: ADMIN, apiKeyId: 'key-env-gates', roles: ['admin'], capabilities: ['schema:write'], raw: {} } as AuthPrincipal;
    for (const [method, path] of [
      ['GET', '/environments'],
      ['POST', '/environments'],
      ['GET', '/environments/keyed'],
      ['DELETE', '/environments/keyed'],
      ['POST', '/environments/keyed/retry'],
      ['POST', '/environments/keyed/promote/schema'],
      ['POST', '/environments/keyed/promote/content'],
      ['POST', '/environments/keyed/merge'],
      ['GET', '/environments/keyed/merge-runs'],
      ['GET', '/environments/keyed/merge-runs/x'],
      ['POST', '/environments/keyed/merge-runs/x/revert'],
    ] as const) {
      const res = await h.app(ORIGIN, key).request(path, { method, headers: { 'content-type': 'application/json' }, body: method === 'POST' ? '{}' : undefined });
      expect(res.status, `${method} ${path}`).toBe(403);
    }
    expect((await db.select().from(environments).where(eq(environments.siteId, ORIGIN))).length).toBe(1);
  });
});

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { eq, inArray, sql } from 'drizzle-orm';
import { MemoryCacheProvider } from '@lumibase/runtime';
import {
  collections,
  comments,
  fields,
  members,
  permissions,
  policies,
  roles,
  sites,
  userPolicies,
  userSites,
  users,
  type Database,
} from '@lumibase/database';
import type { AppEnv, AuthPrincipal } from '../../../env';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import { enablePublicAccess } from '../../../services/auth/public-role';
import { ItemService } from '../../../services/item-service';
import { commentsAdminRouter, portalCommentsRouter } from '../routes';
import { CommentService, initialStatus, screenComment } from '../service';

/**
 * Reader comments (#725, epic #672 N09) on real PostgreSQL: access modes,
 * the item read check, screening holds flagged content, moderation, author
 * edits, isolation between sites and members' comments leaving with them.
 */

const A = 'site_comments_a';
const B = 'site_comments_b';
const ADMIN = 'usr_comments_admin';
const ALICE = 'usr_comments_alice';
const BOB = 'usr_comments_bob';

describe('comment screening', () => {
  const settings = { blockedTerms: ['casino'], maxLinks: 1 };
  it('holds blocked terms and link floods, and treats the honeypot as spam', () => {
    expect(screenComment({ body: 'Nice post' }, settings)).toEqual({ spam: false, flags: [] });
    expect(screenComment({ body: 'Visit my CASINO' }, settings).flags).toEqual(['blocked_term']);
    expect(screenComment({ body: 'http://a.x and https://b.x' }, settings).flags).toEqual(['too_many_links']);
    expect(screenComment({ body: 'hi', website: 'http://spam' }, settings)).toEqual({ spam: true, flags: ['honeypot'] });
  });
  it('publishes only unflagged comments, and nothing when every comment is reviewed', () => {
    expect(initialStatus('flagged', { spam: false, flags: [] })).toBe('approved');
    expect(initialStatus('none', { spam: false, flags: ['blocked_term'] })).toBe('pending');
    expect(initialStatus('all', { spam: false, flags: [] })).toBe('pending');
    expect(initialStatus('none', { spam: true, flags: ['honeypot'] })).toBe('spam');
  });
});

describe.skipIf(!hasDbIntegrationUrl)('comments — DB integration', () => {
  let db: Database;
  let postId = '';
  let draftId = '';
  let aliceMember = '';
  let cache = new MemoryCacheProvider();

  const principals = {
    admin: (): AuthPrincipal => ({ type: 'user', userId: ADMIN, email: 'admin@c.test', roles: [], raw: {} }),
    alice: (): AuthPrincipal => ({ type: 'user', userId: ALICE, email: 'alice@c.test', roles: [], isFrontendUser: true, raw: { aud: 'frontend' } }),
    bob: (): AuthPrincipal => ({ type: 'user', userId: BOB, email: 'bob@c.test', roles: [], isFrontendUser: true, raw: { aud: 'frontend' } }),
  };

  function call(siteId: string, auth: AuthPrincipal | null, method: string, path: string, body?: unknown, ip = '203.0.113.7') {
    const root = new Hono<AppEnv>();
    root.use('*', async (c, next) => {
      c.set('db', db);
      c.set('siteId', siteId);
      c.set('runtime', { cache } as never);
      if (auth) c.set('auth', auth);
      await next();
    });
    root.route('/api/v1/portal/comments', portalCommentsRouter);
    root.route('/api/v1/comments', commentsAdminRouter);
    return Promise.resolve(root
      .request(path, {
        method,
        headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }, { JWT_SECRET: 'comments-test-secret' }))
      .then(async (res: Response) => ({ status: res.status, body: (await res.json()) as any }));
  }

  const settings = (siteId: string, patch: Record<string, unknown>) => new CommentService({ db, siteId }).updateSettings(patch);
  const list = (auth: AuthPrincipal | null, item = postId) => call(A, auth, 'GET', `/api/v1/portal/comments?collection=posts&item=${item}`);
  const post = (auth: AuthPrincipal | null, body: Record<string, unknown>, ip?: string) =>
    call(A, auth, 'POST', '/api/v1/portal/comments', { collection: 'posts', itemId: postId, ...body }, ip);

  beforeAll(async () => {
    db = await connectDbIntegration('comments');
  });

  const cleanup = async () => {
    await db.delete(sites).where(inArray(sites.id, [A, B]));
    await db.delete(users).where(inArray(users.id, [ADMIN, ALICE, BOB]));
  };
  afterAll(async () => {
    if (db) await cleanup().catch(() => undefined);
  });

  beforeEach(async () => {
    await cleanup();
    // Schema caches hold collection ids; every test recreates the sites.
    cache = new MemoryCacheProvider();
    const org = sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`;
    await db.insert(users).values([
      { id: ADMIN, email: 'admin@c.test', status: 'active' },
      { id: ALICE, email: 'alice@c.test', status: 'active' },
      { id: BOB, email: 'bob@c.test', status: 'active' },
    ]);
    for (const siteId of [A, B]) {
      await db.insert(sites).values({ organizationId: org, id: siteId, name: siteId });
      const [coll] = await db.insert(collections).values({ siteId, name: 'posts', label: 'Posts' }).returning({ id: collections.id });
      await db.insert(fields).values([
        { siteId, collectionId: coll!.id, name: 'title', type: 'string', interface: 'input' },
        { siteId, collectionId: coll!.id, name: 'visibility', type: 'string', interface: 'input' },
      ]);
    }
    const [role] = await db.insert(roles).values({ siteId: A, name: 'Admin', adminAccess: true, appAccess: true }).returning({ id: roles.id });
    await db.insert(userSites).values({ userId: ADMIN, siteId: A, roleId: role!.id });

    // Members read public posts only (row rule), like a tier policy would grant.
    const [readerPolicy] = await db.insert(policies).values({ siteId: A, name: 'Readers' }).returning({ id: policies.id });
    await db.insert(permissions).values({
      siteId: A, policyId: readerPolicy!.id, collection: 'posts', action: 'read', fields: ['*'],
      permissions: { visibility: { _eq: 'public' } },
    });
    await db.insert(userPolicies).values([
      { userId: ALICE, siteId: A, policyId: readerPolicy!.id },
      { userId: BOB, siteId: A, policyId: readerPolicy!.id },
    ]);
    const [alice] = await db.insert(members).values({ siteId: A, userId: ALICE, email: 'alice@c.test', emailLower: 'alice@c.test', name: 'Alice', status: 'paid' }).returning({ id: members.id });
    await db.insert(members).values({ siteId: A, userId: BOB, email: 'bob@c.test', emailLower: 'bob@c.test', name: 'Bob', status: 'free' });
    aliceMember = alice!.id;

    const items = new ItemService({ db, siteId: A, userId: ADMIN });
    postId = ((await items.create('posts', { data: { title: 'Hello', visibility: 'public' } })) as { id: string }).id;
    draftId = ((await items.create('posts', { data: { title: 'Secret', visibility: 'private' } })) as { id: string }).id;
    await settings(A, { enabled: true, collections: ['posts'], access: 'members', moderation: 'flagged', blockedTerms: ['casino'] });
  });

  it('is closed until the site opens comments on the collection', async () => {
    await settings(A, { enabled: false });
    expect((await list(principals.alice())).body.errors[0].code).toBe('COMMENTS_DISABLED');
    await settings(A, { enabled: true, collections: ['pages'] });
    expect((await post(principals.alice(), { body: 'hi' })).status).toBe(404);
  });

  it('a member comment shows at once; a flagged one is held and visible only to its author', async () => {
    const ok = await post(principals.alice(), { body: 'Great read' });
    expect(ok).toMatchObject({ status: 201, body: { data: { authorName: 'Alice', mine: true, status: 'approved' } } });
    const held = await post(principals.alice(), { body: 'Try my casino' });
    expect(held.body.data.status).toBe('pending');

    const forAlice = (await list(principals.alice())).body.data;
    expect(forAlice.map((c: any) => c.body)).toEqual(['Great read', 'Try my casino']);
    const forBob = (await list(principals.bob())).body.data;
    expect(forBob.map((c: any) => c.body)).toEqual(['Great read']);
    expect(forBob[0]).not.toHaveProperty('status');
  });

  it('never opens a thread on an item the reader cannot read', async () => {
    expect((await list(principals.alice(), draftId)).status).toBe(404);
    expect((await call(A, principals.alice(), 'POST', '/api/v1/portal/comments', { collection: 'posts', itemId: draftId, body: 'x' })).status).toBe(404);
    // Anonymous readers need the site's public access.
    expect((await list(null)).status).toBe(401);
  });

  it('enforces the access mode: members, paid, then open with a name', async () => {
    expect((await post(null, { body: 'anon' })).status).toBe(401);
    await settings(A, { access: 'paid' });
    expect((await post(principals.bob(), { body: 'free member' })).body.errors[0].code).toBe('PAID_MEMBERS_ONLY');
    expect((await post(principals.alice(), { body: 'paid member' })).status).toBe(201);

    await settings(A, { access: 'open' });
    const { policyId } = await enablePublicAccess(db, A);
    await db.insert(permissions).values({ siteId: A, policyId, collection: 'posts', action: 'read', fields: ['*'], permissions: { visibility: { _eq: 'public' } } });
    cache = new MemoryCacheProvider();
    expect((await post(null, { body: 'no name' })).body.errors[0].code).toBe('VALIDATION');
    const anon = await post(null, { body: 'Hi from a visitor', name: 'Visitor' });
    expect(anon).toMatchObject({ status: 201, body: { data: { authorName: 'Visitor', mine: false } } });
    expect((await list(null)).body.data.map((c: any) => c.authorName)).toContain('Visitor');
    // Honeypot: answered like a success, never shown, never stored.
    const bot = await post(null, { body: 'buy now', name: 'Bot', website: 'http://spam.example' });
    expect(bot.status).toBe(201);
    // The fake answer looks like a real one (same id shape), so a bot cannot tell.
    expect(bot.body.data.id).toMatch(/^[A-Za-z0-9_-]{21}$/);
    expect(anon.body.data.id).toMatch(/^[A-Za-z0-9_-]{21}$/);
    expect((await list(null)).body.data.some((c: any) => c.authorName === 'Bot')).toBe(false);
    expect(await db.select().from(comments).where(eq(comments.authorName, 'Bot'))).toEqual([]);
    const [stored] = await db.select({ ipHash: comments.ipHash }).from(comments).where(eq(comments.authorName, 'Visitor'));
    expect(stored!.ipHash).toMatch(/^[0-9a-f]{64}$/);
    expect(stored!.ipHash).not.toContain('203.0.113.7');
  });

  it('bounds anonymous comments: a burst on one item is held, the site has an hourly cap and a pending-queue cap', async () => {
    await settings(A, { access: 'open' });
    const [coll] = await db.select({ id: collections.id }).from(collections).where(eq(collections.siteId, A));
    const conf = await new CommentService({ db, siteId: A }).settings();
    const anon = (i: number) => ({ member: null, ipHash: `ip-${i}` });
    const input = (i: number) => ({ collection: 'posts', itemId: postId, body: `Visitor note ${i}`, name: `V${i}` });
    const statusOf = async (id: string) => (await db.select({ s: comments.status }).from(comments).where(eq(comments.id, id)))[0]!.s;

    // Per item: past the burst limit, anonymous comments wait for review.
    const item = new CommentService({ db, siteId: A, limits: { perItemHourly: 3, perSiteHourly: 100, pendingCap: 100 } });
    const statuses = [];
    for (let i = 0; i < 5; i += 1) statuses.push(await statusOf((await item.create(coll!.id, input(i), anon(i), conf)).id));
    expect(statuses).toEqual(['approved', 'approved', 'approved', 'pending', 'pending']);

    // Per site per hour: refused.
    const site = new CommentService({ db, siteId: A, limits: { perItemHourly: 100, perSiteHourly: 6, pendingCap: 100 } });
    await site.create(coll!.id, input(10), anon(10), conf);
    await expect(site.create(coll!.id, input(11), anon(11), conf)).rejects.toMatchObject({ status: 429 });

    // Pending queue full: refused, and members are not affected.
    const queue = new CommentService({ db, siteId: A, limits: { perItemHourly: 100, perSiteHourly: 100, pendingCap: 2 } });
    await expect(queue.create(coll!.id, input(20), anon(20), { ...conf, moderation: 'all' })).rejects.toMatchObject({ status: 429 });
    const member = { member: { id: aliceMember, name: 'Alice', email: 'alice@c.test', status: 'paid' }, ipHash: 'ip-m' };
    expect((await queue.create(coll!.id, { ...input(21), name: undefined }, member, { ...conf, moderation: 'all' })).status).toBe('pending');
  });

  it('anonymous caps are set per site and hold under concurrent requests (no overshoot)', async () => {
    const saved = await settings(A, { access: 'open', anonymousPerSiteHourly: 4, anonymousPerItemHourly: 2, anonymousPendingCap: 50 });
    expect(saved).toMatchObject({ anonymousPerSiteHourly: 4, anonymousPerItemHourly: 2, anonymousPendingCap: 50 });
    const [coll] = await db.select({ id: collections.id }).from(collections).where(eq(collections.siteId, A));
    const svc = new CommentService({ db, siteId: A });
    const conf = await svc.settings();
    expect(conf.anonymousPerSiteHourly).toBe(4);
    const anon = (i: number) => ({ member: null, ipHash: `ip-c${i}` });
    const input = (i: number) => ({ collection: 'posts', itemId: postId, body: `Concurrent note ${i}`, name: `C${i}` });

    const results = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => svc.create(coll!.id, input(i), anon(i), conf)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(4);
    expect(results.filter((r) => r.status === 'rejected').every((r) => (r as PromiseRejectedResult).reason?.status === 429)).toBe(true);
    const stored = await db.select({ status: comments.status }).from(comments).where(eq(comments.siteId, A));
    expect(stored).toHaveLength(4);
    // Per-item burst under concurrency: exactly two published, the rest held.
    expect(stored.filter((r) => r.status === 'approved')).toHaveLength(2);
    expect(stored.filter((r) => r.status === 'pending')).toHaveLength(2);

    // 0 = no cap; the bounds validate.
    expect((await call(A, principals.admin(), 'PUT', '/api/v1/comments/settings', { anonymousPerSiteHourly: -1 })).status).toBe(400);
    await settings(A, { anonymousPerSiteHourly: 0 });
    await svc.create(coll!.id, input(50), anon(50), await svc.settings());
  });

  it('caps a chunked comment body while reading it', async () => {
    let pulled = 0;
    const chunk = new Uint8Array(64 * 1024).fill(32);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled >= 10 * 1024 * 1024) return controller.close();
        pulled += chunk.length;
        controller.enqueue(chunk);
      },
    });
    const root = new Hono<AppEnv>();
    root.use('*', async (c, next) => {
      c.set('db', db);
      c.set('siteId', A);
      c.set('runtime', { cache } as never);
      await next();
    });
    root.route('/api/v1/portal/comments', portalCommentsRouter);
    const res = await root.request(new Request('http://x/api/v1/portal/comments', { method: 'POST', body: stream, headers: { 'content-type': 'application/json' }, duplex: 'half' } as RequestInit), undefined, { JWT_SECRET: 'comments-test-secret' });
    expect(res.status).toBe(413);
    expect(pulled).toBeLessThanOrEqual(256 * 1024);
  });

  it('holds a repeated comment and every comment when moderation is "all"', async () => {
    await post(principals.alice(), { body: 'Same words' });
    expect((await post(principals.alice(), { body: 'Same words' })).body.data.status).toBe('pending');
    await settings(A, { moderation: 'all' });
    expect((await post(principals.bob(), { body: 'Fresh' })).body.data.status).toBe('pending');
  });

  it('staff moderate the queue; an approved reply threads under its parent', async () => {
    const held = (await post(principals.bob(), { body: 'casino?' })).body.data;
    const queue = await call(A, principals.admin(), 'GET', '/api/v1/comments?status=pending');
    expect(queue.body.data.map((c: any) => c.id)).toEqual([held.id]);
    expect(queue.body.data[0]).toMatchObject({ flags: ['blocked_term'], memberEmail: 'bob@c.test' });
    expect(queue.body.meta.counts.pending).toBe(1);

    expect((await call(A, principals.alice(), 'GET', '/api/v1/comments')).status).toBe(403);
    expect((await call(A, principals.admin(), 'POST', '/api/v1/comments/moderate', { ids: [held.id], status: 'approved' })).body.data.updated).toBe(1);
    expect((await list(principals.alice())).body.data.map((c: any) => c.id)).toContain(held.id);

    const reply = await post(principals.alice(), { body: 'Reply', parentId: held.id });
    expect(reply.body.data.parentId).toBe(held.id);
    // A reply to a held or foreign comment is refused.
    const other = (await post(principals.bob(), { body: 'casino again' })).body.data;
    expect((await post(principals.alice(), { body: 'x', parentId: other.id })).body.errors[0].code).toBe('PARENT_NOT_FOUND');
  });

  it('authors edit within the window (screened again) and delete their own comments only', async () => {
    const mine = (await post(principals.alice(), { body: 'Typo hre' })).body.data;
    const edited = await call(A, principals.alice(), 'PATCH', `/api/v1/portal/comments/${mine.id}`, { body: 'Typo here' });
    expect(edited.body.data).toMatchObject({ body: 'Typo here', status: 'approved' });
    expect(edited.body.data.editedAt).toBeTruthy();
    const flagged = await call(A, principals.alice(), 'PATCH', `/api/v1/portal/comments/${mine.id}`, { body: 'now casino' });
    expect(flagged.body.data.status).toBe('pending');

    expect((await call(A, principals.bob(), 'PATCH', `/api/v1/portal/comments/${mine.id}`, { body: 'hijack' })).status).toBe(404);
    expect((await call(A, principals.bob(), 'DELETE', `/api/v1/portal/comments/${mine.id}`)).status).toBe(404);
    expect((await call(A, principals.alice(), 'DELETE', `/api/v1/portal/comments/${mine.id}`)).status).toBe(200);

    await settings(A, { editWindowMinutes: 0 });
    const late = (await post(principals.alice(), { body: 'Final' })).body.data;
    expect((await call(A, principals.alice(), 'PATCH', `/api/v1/portal/comments/${late.id}`, { body: 'Changed' })).body.errors[0].code).toBe('EDIT_WINDOW_CLOSED');
  });

  it("is isolated per site and a member's comments leave with the member", async () => {
    await post(principals.alice(), { body: 'On site A' });
    await settings(B, { enabled: true, collections: ['posts'] });
    expect((await call(B, principals.admin(), 'GET', '/api/v1/comments?status=approved')).status).toBe(403);
    expect((await new CommentService({ db, siteId: B }).queue({ status: 'approved' })).length).toBe(0);

    await db.delete(members).where(eq(members.id, aliceMember));
    expect((await db.select().from(comments).where(eq(comments.siteId, A))).length).toBe(0);
  });
});

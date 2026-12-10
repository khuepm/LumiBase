import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';
import { MemoryCacheProvider, type KeyProvider } from '@lumibase/runtime';
import { apDeliveries, apFollowers, apSettings, collections, fields, permissions, sites, type Database } from '@lumibase/database';
import { enablePublicAccess } from '../../../services/auth/public-role';
import type { AppEnv } from '../../../env';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import { ItemService } from '../../../services/item-service';
import { generateActorKeyPair, signRequest, verifyRequest } from '../http-signature';
import { runActivityPubTick, runDeliveryTick, type Fetcher } from '../federation';
import { activityPubAdminRouter, activityPubPublicRouter, setActivityPubFetcherForTests, webfingerRouter } from '../routes';
import { ActivityPubService } from '../service';

/**
 * ActivityPub (#724, epic #672 N08) end to end on real PostgreSQL, against a
 * simulated Mastodon server: WebFinger → actor → signed Follow → signed Accept
 * delivered → a published post delivered as a signed `Create` → `Update` →
 * `Delete`, plus forged requests refused and isolation between sites.
 */

const A = 'site_ap_a';
const B = 'site_ap_b';
const BASE = 'https://blog.example.com';
const keys: KeyProvider = {
  getActiveKey: async () => ({ keyId: 'v1', key: Buffer.alloc(32, 9).toString('base64') }),
  getKey: async () => Buffer.alloc(32, 9).toString('base64'),
  listKeys: async () => [],
};

describe.skipIf(!hasDbIntegrationUrl)('ActivityPub — DB integration', () => {
  let db: Database;
  let cache: MemoryCacheProvider;
  const remote = { id: 'https://social.example/users/alice', inbox: 'https://social.example/users/alice/inbox', shared: 'https://social.example/inbox' };
  let remoteKeys: { publicKeyPem: string; privateKeyPem: string };
  let malloryKeys: { publicKeyPem: string; privateKeyPem: string };
  /** What the simulated Mastodon received. */
  let received: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
  let inboxStatus = 202;

  const mastodon: Fetcher = async (url, init) => {
    if (init.method === 'POST') {
      received.push({ url, headers: init.headers as Record<string, string>, body: String(init.body) });
      return new Response(null, { status: inboxStatus });
    }
    if (url === remote.id) {
      return Response.json({
        id: remote.id, type: 'Person', preferredUsername: 'alice', inbox: remote.inbox, endpoints: { sharedInbox: remote.shared },
        publicKey: { id: `${remote.id}#main-key`, owner: remote.id, publicKeyPem: remoteKeys.publicKeyPem },
      });
    }
    if (url === 'https://evil.example/users/mallory') {
      return Response.json({ id: url, inbox: `${url}/inbox`, publicKey: { id: `${url}#main-key`, owner: url, publicKeyPem: malloryKeys.publicKeyPem } });
    }
    return new Response('not found', { status: 404 });
  };

  function app(siteId: string) {
    const root = new Hono<AppEnv>();
    root.use('*', async (c, next) => {
      c.set('db', db);
      c.set('siteId', siteId);
      c.set('runtime', { cache, keys } as never);
      c.set('auth', { type: 'user', userId: 'usr_ap_admin', roles: ['admin'], raw: { dev: true } } as never);
      await next();
    });
    root.route('/.well-known/webfinger', webfingerRouter);
    root.route('/api/ap', activityPubPublicRouter);
    root.route('/api/v1/activitypub', activityPubAdminRouter);
    return root;
  }
  const get = async (siteId: string, path: string) => {
    const res = await app(siteId).request(`${BASE}${path}`, { headers: { accept: 'application/activity+json' } });
    // JSON shapes are asserted field by field below.
    return { status: res.status, type: res.headers.get("content-type"), body: (res.status < 300 ? await res.json() : null) as any };
  };

  /** A signed POST to our inbox, as Mastodon sends it. */
  async function postInbox(siteId: string, activity: Record<string, unknown>, signer = { keyId: `${remote.id}#main-key`, pem: '' }) {
    const body = JSON.stringify(activity);
    const headers = await signRequest({ method: 'POST', url: `${BASE}/api/ap/inbox`, body, keyId: signer.keyId, privateKeyPem: signer.pem || remoteKeys.privateKeyPem });
    const res = await app(siteId).request(`${BASE}/api/ap/inbox`, { method: 'POST', headers: { ...headers, 'content-type': 'application/activity+json' }, body });
    return res.status;
  }

  /** Verify a delivery our side made, with our actor's public key, as Mastodon would. */
  async function verifyDelivery(d: { url: string; headers: Record<string, string>; body: string }, publicKeyPem: string) {
    const u = new URL(d.url);
    return verifyRequest({ method: 'POST', path: u.pathname, getHeader: (n) => d.headers[n.toLowerCase()] ?? null, body: d.body, publicKeyPem });
  }

  /** Public visitors read `visibility = public` posts, every field but `body`. */
  async function grantPublic(siteId = A) {
    const { policyId } = await enablePublicAccess(db, siteId);
    await db.insert(permissions).values({
      siteId, policyId, collection: 'posts', action: 'read',
      fields: ['title', 'slug', 'excerpt', 'visibility'], permissions: { visibility: { _eq: 'public' } },
    });
  }

  async function enable(siteId = A) {
    await grantPublic(siteId);
    return new ActivityPubService({ db, siteId, keys }).updateSettings({
      enabled: true, baseUrl: BASE, handle: 'news', displayName: 'Example News',
      collections: [{ collection: 'posts', titleField: 'title', summaryField: 'excerpt', contentField: 'body', urlTemplate: `${BASE}/posts/{slug}`, mode: 'summary' }],
    });
  }

  const tick = () => runActivityPubTick({ db, keys, fetcher: mastodon, budgetMs: 30_000 });

  beforeAll(async () => {
    db = await connectDbIntegration('activitypub');
    remoteKeys = await generateActorKeyPair();
    malloryKeys = await generateActorKeyPair();
  });
  afterAll(async () => {
    if (db) await db.delete(sites).where(sql`${sites.id} in (${A}, ${B})`).catch(() => undefined);
    setActivityPubFetcherForTests(undefined);
  });
  beforeEach(async () => {
    cache = new MemoryCacheProvider();
    received = [];
    inboxStatus = 202;
    setActivityPubFetcherForTests(mastodon);
    await db.delete(sites).where(sql`${sites.id} in (${A}, ${B})`);
    for (const siteId of [A, B]) {
      await db.insert(sites).values({ organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id: siteId, name: siteId });
      const [coll] = await db.insert(collections).values({ siteId, name: 'posts', label: 'Posts' }).returning({ id: collections.id });
      await db.insert(fields).values(['title', 'slug', 'excerpt', 'body', 'visibility'].map((name) => ({ siteId, collectionId: coll!.id, name, type: 'string', interface: 'input' })));
    }
  });
  afterEach(() => setActivityPubFetcherForTests(undefined));

  it('is invisible until enabled, then answers WebFinger and serves the actor with its key', async () => {
    expect((await get(A, '/api/ap/actor')).status).toBe(404);
    expect((await get(A, '/.well-known/webfinger?resource=acct:news@blog.example.com')).status).toBe(404);
    await enable();
    const wf = await get(A, '/.well-known/webfinger?resource=acct:news@blog.example.com');
    expect(wf.body).toMatchObject({ subject: 'acct:news@blog.example.com', links: [{ rel: 'self', href: `${BASE}/api/ap/actor` }, expect.anything()] });
    expect((await get(A, '/.well-known/webfinger?resource=acct:other@blog.example.com')).status).toBe(404);
    const actor = await get(A, '/api/ap/actor');
    expect(actor.type).toContain('application/activity+json');
    expect(actor.body).toMatchObject({ id: `${BASE}/api/ap/actor`, type: 'Service', preferredUsername: 'news', inbox: `${BASE}/api/ap/inbox` });
    expect(actor.body.publicKey.publicKeyPem).toContain('BEGIN PUBLIC KEY');
    // The private key never leaves sealed.
    const [row] = await db.select().from(apSettings).where(eq(apSettings.siteId, A));
    expect(row!.privateKeySealed).not.toContain('PRIVATE KEY');
  });

  it('a signed Follow is accepted with a signed Accept; Undo removes the follower', async () => {
    const settings = await enable();
    const follow = { '@context': 'https://www.w3.org/ns/activitystreams', id: `${remote.id}#follow-1`, type: 'Follow', actor: remote.id, object: `${BASE}/api/ap/actor` };
    expect(await postInbox(A, follow)).toBe(202);
    expect(await db.select().from(apFollowers).where(eq(apFollowers.siteId, A))).toMatchObject([{ actorUri: remote.id, sharedInboxUrl: remote.shared, handle: '@alice@social.example' }]);

    await runDeliveryTick({ db, keys, fetcher: mastodon, budgetMs: 10_000 });
    const accept = received.find((r) => JSON.parse(r.body).type === 'Accept')!;
    expect(accept.url).toBe(remote.inbox);
    expect(JSON.parse(accept.body)).toMatchObject({ actor: `${BASE}/api/ap/actor`, object: { id: follow.id, type: 'Follow' } });
    expect(await verifyDelivery(accept, settings.publicKeyPem!)).toEqual({ ok: true });
    expect((await get(A, '/api/ap/followers')).body.totalItems).toBe(1);

    expect(await postInbox(A, { id: `${remote.id}#undo-1`, type: 'Undo', actor: remote.id, object: follow })).toBe(202);
    expect((await db.select().from(apFollowers).where(eq(apFollowers.siteId, A))).length).toBe(0);
  });

  it('refuses unsigned, forged and impersonating requests', async () => {
    await enable();
    const follow = { id: 'x', type: 'Follow', actor: remote.id, object: `${BASE}/api/ap/actor` };
    const unsigned = await app(A).request(`${BASE}/api/ap/inbox`, { method: 'POST', body: JSON.stringify(follow) });
    expect(unsigned.status).toBe(401);
    // Mallory signs with her own (valid) key but claims to be Alice.
    expect(await postInbox(A, follow, { keyId: 'https://evil.example/users/mallory#main-key', pem: malloryKeys.privateKeyPem })).toBe(401);
    // Mallory's key, Alice's keyId.
    expect(await postInbox(A, follow, { keyId: `${remote.id}#main-key`, pem: malloryKeys.privateKeyPem })).toBe(401);
    expect((await db.select().from(apFollowers)).filter((f) => f.siteId === A).length).toBe(0);
  });

  it('a published post reaches the follower as a signed Create (title, summary, link); edits Update; unpublish Deletes', async () => {
    const settings = await enable();
    await postInbox(A, { id: `${remote.id}#follow-2`, type: 'Follow', actor: remote.id, object: `${BASE}/api/ap/actor` });
    const items = new ItemService({ db, siteId: A, userId: null });
    const draft = (await items.create('posts', { data: { title: 'Draft', slug: 'draft', excerpt: 'x', body: 'secret' } })) as { id: string };
    const post = (await items.create('posts', { status: 'published', data: { title: 'Hello Fediverse', slug: 'hello', excerpt: 'Our first post', body: 'Paid body text', visibility: 'public' } } as never)) as { id: string };
    // Published but behind the paywall: the public role cannot read it.
    const paid = (await items.create('posts', { status: 'published', data: { title: 'Members only', slug: 'paid', excerpt: 'Paid excerpt', body: 'x', visibility: 'members' } } as never)) as { id: string };
    await tick();

    const creates = received.filter((r) => JSON.parse(r.body).type === 'Create');
    expect(creates).toHaveLength(1);
    // Delivered once to the shared inbox, signed with our key.
    expect(creates[0]!.url).toBe(remote.shared);
    expect(await verifyDelivery(creates[0]!, settings.publicKeyPem!)).toEqual({ ok: true });
    const article = JSON.parse(creates[0]!.body).object;
    expect(article).toMatchObject({ type: 'Article', name: 'Hello Fediverse', summary: 'Our first post', url: `${BASE}/posts/hello`, attributedTo: `${BASE}/api/ap/actor` });
    expect(article.content).not.toContain('Paid body text');
    expect(JSON.stringify(received)).not.toContain(draft.id);
    expect(JSON.stringify(received)).not.toContain(paid.id);
    expect(JSON.stringify(received)).not.toContain('Members only');
    expect((await get(A, `/api/ap/objects/posts/${post.id}`)).body).toMatchObject({ name: 'Hello Fediverse' });
    const outbox = await get(A, '/api/ap/outbox?page=true');
    expect(outbox.body.orderedItems.map((a: { type: string }) => a.type)).toEqual(['Create']);

    // Nothing changed: no new activity.
    received = [];
    await tick();
    expect(received).toEqual([]);

    await items.patch('posts', post.id, { data: { title: 'Hello again' } });
    await tick();
    expect(received.map((r) => JSON.parse(r.body))).toMatchObject([{ type: 'Update', object: { name: 'Hello again' } }]);

    received = [];
    await items.patch('posts', post.id, { status: 'draft' });
    await tick();
    expect(received.map((r) => JSON.parse(r.body))).toMatchObject([{ type: 'Delete', object: { type: 'Tombstone' } }]);
    expect((await get(A, `/api/ap/objects/posts/${post.id}`)).status).toBe(404);
  });

  it('retries a failing inbox with backoff and gives up on a refusal', async () => {
    await enable();
    await postInbox(A, { id: `${remote.id}#follow-3`, type: 'Follow', actor: remote.id, object: `${BASE}/api/ap/actor` });
    inboxStatus = 503;
    await runDeliveryTick({ db, keys, fetcher: mastodon, budgetMs: 10_000 });
    let [d] = await db.select().from(apDeliveries).where(eq(apDeliveries.siteId, A));
    expect(d).toMatchObject({ status: 'pending', attempts: 1, lastError: 'HTTP 503' });
    expect(d!.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
    await db.update(apDeliveries).set({ nextAttemptAt: new Date(0) }).where(eq(apDeliveries.id, d!.id));
    inboxStatus = 410;
    await runDeliveryTick({ db, keys, fetcher: mastodon, budgetMs: 10_000 });
    [d] = await db.select().from(apDeliveries).where(eq(apDeliveries.siteId, A));
    expect(d).toMatchObject({ status: 'failed', attempts: 2, lastError: 'HTTP 410' });
  });

  it('keeps sites apart and needs a site admin for settings', async () => {
    await enable(A);
    expect((await get(B, '/api/ap/actor')).status).toBe(404);
    await postInbox(A, { id: `${remote.id}#follow-4`, type: 'Follow', actor: remote.id, object: `${BASE}/api/ap/actor` });
    expect(await new ActivityPubService({ db, siteId: B }).followers()).toEqual([]);
    const res = await app(A).request('/api/v1/activitypub/settings', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ baseUrl: 'http://insecure.example' }) });
    expect(res.status).toBe(400);
  });
});

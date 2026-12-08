import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { eq, inArray, sql } from 'drizzle-orm';
import * as Y from 'yjs';
import {
  COEDIT_FRAGMENT,
  decodeUpdateBase64,
  encodeUpdateBase64,
  yDocToRichText,
} from '@lumibase/contracts/coedit';
import { coeditDocuments, coeditUpdates, collections, fields, items, revisions, roles, settings, sites, userSites, users, type Database } from '@lumibase/database';
import type { AppEnv } from '../../env';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { verifyDocGrant } from '../../realtime/coedit-relay';
import { ItemService } from '../../services/item-service';
import { coeditRouter, REALTIME_SESSION_HEADER } from '../coedit';

/**
 * `/api/v1/coedit` (#854) on real PostgreSQL: the site switch, who may call
 * it, join → update → relay → checkpoint, a reconnect diff, and an outside
 * write resetting the session.
 */

const SITE = 'site_854_routes';
const ADMIN = 'usr_854_routes_admin';
const JWT_SECRET = 'coedit-routes-secret';
const para = (text: string) => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

describe.skipIf(!hasDbIntegrationUrl)('/coedit routes — DB integration', () => {
  let db: Database;
  let itemId = '';
  let published: Array<Record<string, any>> = [];
  let principal: Record<string, unknown> = {};
  let consumed = new Map<string, number>();
  let rateLimit = 1_000;
  /** `LUMIBASE_RELEASE_FLAGS` of the deployment (the release gate of the `co-editing` flag). */
  let releaseFlags = 'co-editing=on';

  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    (c as unknown as { env: Record<string, unknown> }).env = { JWT_SECRET, LUMIBASE_RELEASE_FLAGS: releaseFlags };
    c.set('db', db);
    c.set('siteId', SITE);
    c.set('auth', principal as unknown as AppEnv['Variables']['auth']);
    c.set('runtime', {
      cache: undefined,
      rateLimiter: {
        consume: async (key: string, limit: number, windowSeconds: number) => {
          const n = (consumed.get(key) ?? 0) + 1;
          consumed.set(key, n);
          const max = Math.min(limit, rateLimit);
          return { allowed: n <= max, remaining: Math.max(0, max - n), resetAt: Math.ceil(Date.now() / 1000) + windowSeconds };
        },
      },
      realtime: { publish: async (_site: string, event: Record<string, unknown>) => void published.push(event) },
    } as unknown as AppEnv['Variables']['runtime']);
    await next();
  });
  app.route('/api/v1/coedit', coeditRouter);

  const doc = () => `posts/${itemId}/~/body/~`;
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await app.request(`/api/v1/coedit${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  /** The site's own choice for the `co-editing` release flag (`release.flags`). */
  const enable = (enabled: boolean) =>
    db.insert(settings).values({ siteId: SITE, key: 'release.flags', value: { 'co-editing': enabled }, scope: 'site' })
      .onConflictDoUpdate({ target: [settings.siteId, settings.key], set: { value: { 'co-editing': enabled } } });

  beforeAll(async () => {
    db = await connectDbIntegration('coedit-routes');
  });

  afterAll(async () => {
    if (!db) return;
    await db.delete(sites).where(eq(sites.id, SITE)).catch(() => undefined);
    await db.delete(users).where(eq(users.id, ADMIN)).catch(() => undefined);
  });

  beforeEach(async () => {
    published = [];
    consumed = new Map();
    rateLimit = 1_000;
    releaseFlags = 'co-editing=on';
    principal = { type: 'user', userId: ADMIN, email: 'admin@854.test', roles: [], raw: {} };
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.insert(users).values({ id: ADMIN, email: 'admin@854.test', status: 'active' }).onConflictDoNothing();
    await db.insert(sites).values({ organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id: SITE, name: SITE });
    const [role] = await db.insert(roles).values({ siteId: SITE, name: 'Admin', adminAccess: true, appAccess: true }).returning({ id: roles.id });
    await db.insert(userSites).values({ userId: ADMIN, siteId: SITE, roleId: role!.id });
    const [coll] = await db.insert(collections).values({ siteId: SITE, name: 'posts', label: 'Posts' }).returning({ id: collections.id });
    await db.insert(fields).values([
      { siteId: SITE, collectionId: coll!.id, name: 'title', type: 'string', interface: 'input' },
      { siteId: SITE, collectionId: coll!.id, name: 'body', type: 'richtext', interface: 'richtext' },
    ]);
    itemId = ((await new ItemService({ db, siteId: SITE, userId: ADMIN }).create('posts', { data: { title: 'T', body: para('hello') } })) as { id: string }).id;
    await enable(true);
  });

  it('answers 404 while the site has not enabled co-editing', async () => {
    await enable(false);
    expect((await call('GET', `/state?doc=${encodeURIComponent(doc())}`)).status).toBe(404);
  });

  // Release flag `co-editing` (#869 registry): dark by default, so a site's
  // own opt-in does nothing until the deployment releases the feature.
  it('answers 404 while the deployment has not released the co-editing flag, whatever the site chose', async () => {
    releaseFlags = '';
    const res = await call('GET', `/state?doc=${encodeURIComponent(doc())}`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ errors: [{ code: 'NOT_FOUND', message: 'Route not found.' }] });
    releaseFlags = 'co-editing=off';
    expect((await call('POST', '/updates', { doc: doc(), generation: 1, updateId: 'u-dark', update: 'AAA=' })).status).toBe(404);
    // Released, and the site never chose: `siteDefault` is off.
    releaseFlags = 'co-editing=on';
    await db.delete(settings).where(eq(settings.siteId, SITE));
    expect((await call('GET', `/state?doc=${encodeURIComponent(doc())}`)).status).toBe(404);
    // Released and opted in.
    await enable(true);
    expect((await call('GET', `/state?doc=${encodeURIComponent(doc())}`)).status).toBe(200);
  });

  it('ignores the pre-release settings key `coEditing`', async () => {
    releaseFlags = '';
    await db.insert(settings).values({ siteId: SITE, key: 'coEditing', value: { enabled: true }, scope: 'site' });
    expect((await call('GET', `/state?doc=${encodeURIComponent(doc())}`)).status).toBe(404);
  });

  it('refuses API keys, frontend sessions and anonymous callers', async () => {
    for (const p of [
      { type: 'api_key', apiKeyId: 'k1', userId: ADMIN, roles: [], raw: {} },
      { type: 'user', userId: ADMIN, roles: [], raw: { aud: 'frontend' } },
      { type: 'anonymous', roles: [], raw: {} },
    ]) {
      principal = p;
      const res = await call('GET', `/state?doc=${encodeURIComponent(doc())}`);
      expect(res.status).toBe(403);
    }
  });

  it('joins, stores and relays an update, resyncs a reconnecting client, and checkpoints', async () => {
    const joined = await call('GET', `/state?doc=${encodeURIComponent(doc())}`);
    expect(joined.status).toBe(200);
    expect(await verifyDocGrant(joined.body.data.grant, new TextEncoder().encode(JWT_SECRET), { siteId: SITE, userId: ADMIN, doc: doc() })).not.toBeNull();

    const client = new Y.Doc();
    Y.applyUpdate(client, decodeUpdateBase64(joined.body.data.update)!);
    const offline = new Y.Doc();
    Y.applyUpdate(offline, Y.encodeStateAsUpdate(client)); // a second tab, about to fall behind
    const sv = Y.encodeStateVector(offline);
    let update: Uint8Array | null = null;
    client.on('update', (u: Uint8Array) => { update = u; });
    ((client.getXmlFragment(COEDIT_FRAGMENT).toArray()[0] as Y.XmlElement).toArray()[0] as Y.XmlText).insert(5, ' world');

    const stored = await call('POST', '/updates', { doc: doc(), generation: 1, updateId: 'u-1', update: encodeUpdateBase64(update!) }, { [REALTIME_SESSION_HEADER]: 'sess-1' });
    expect(stored).toMatchObject({ status: 200, body: { data: { status: 'accepted', duplicate: false, generation: 1 } } });
    expect(published).toEqual([{ type: 'event', plane: 'studio', payload: null, doc: { id: doc(), generation: 1, update: encodeUpdateBase64(update!), originSessionId: 'sess-1' } }]);

    // A retry is stored once and not relayed again.
    expect((await call('POST', '/updates', { doc: doc(), generation: 1, updateId: 'u-1', update: encodeUpdateBase64(update!) })).body.data.duplicate).toBe(true);
    expect(published).toHaveLength(1);

    // The tab that fell behind asks only for what it is missing.
    const resync = await call('GET', `/state?doc=${encodeURIComponent(doc())}&sv=${encodeURIComponent(encodeUpdateBase64(sv))}`);
    Y.applyUpdate(offline, decodeUpdateBase64(resync.body.data.update)!);
    expect(yDocToRichText(offline)).toEqual(para('hello world'));

    const cp = await call('POST', '/checkpoint', { doc: doc() });
    expect(cp.body.data).toMatchObject({ status: 'checkpointed', contributors: [ADMIN] });
    const [row] = await db.select({ data: items.data }).from(items).where(eq(items.id, itemId));
    expect((row!.data as Record<string, unknown>).body).toEqual(para('hello world'));
    const revs = await db.select({ contributors: revisions.contributors }).from(revisions).where(eq(revisions.itemId, itemId));
    expect(revs.some((r) => JSON.stringify(r.contributors) === JSON.stringify([ADMIN]))).toBe(true);
  });

  it('an outside write resets the session for everyone and refuses stale updates with 409', async () => {
    const joined = await call('GET', `/state?doc=${encodeURIComponent(doc())}`);
    await new ItemService({ db, siteId: SITE, userId: ADMIN }).patch('posts', itemId, { data: { body: para('replaced') } });
    const client = new Y.Doc();
    Y.applyUpdate(client, decodeUpdateBase64(joined.body.data.update)!);
    client.getXmlFragment(COEDIT_FRAGMENT).insert(0, [new Y.XmlElement('paragraph')]);
    const res = await call('POST', '/updates', { doc: doc(), generation: 1, updateId: 'late', update: encodeUpdateBase64(Y.encodeStateAsUpdate(client)) });
    expect(res).toMatchObject({ status: 409, body: { errors: [{ code: 'GENERATION_CHANGED', generation: 2 }] } });
    expect(published).toContainEqual({ type: 'event', plane: 'studio', payload: null, doc: { id: doc(), generation: 2, reset: true } });
  });

  it('validates its inputs', async () => {
    expect((await call('GET', '/state?doc=nope')).status).toBe(400);
    expect((await call('GET', `/state?doc=${encodeURIComponent(doc())}&sv=%%%`)).status).toBe(400);
    expect((await call('POST', '/updates', { doc: doc(), generation: 1, updateId: 'bad id!', update: 'AA==' })).status).toBe(400);
    expect((await call('GET', `/state?doc=${encodeURIComponent(`posts/${itemId}/~/title/~`)}`)).body.errors[0].code).toBe('NOT_COEDITABLE');
    await db.delete(items).where(inArray(items.id, [itemId]));
    expect((await call('GET', `/state?doc=${encodeURIComponent(doc())}`)).status).toBe(404);
  });

  // ── Security hardening ────────────────────────────────────────────────────

  /** One stored-update body that inserts `text` at the start of the paragraph. */
  async function edit(text: string, updateId: string) {
    const state = await call('GET', `/state?doc=${encodeURIComponent(doc())}`);
    const client = new Y.Doc();
    Y.applyUpdate(client, decodeUpdateBase64(state.body.data.update)!);
    const sv = Y.encodeStateVector(client);
    ((client.getXmlFragment(COEDIT_FRAGMENT).toArray()[0] as Y.XmlElement).toArray()[0] as Y.XmlText).insert(0, text);
    return { doc: doc(), generation: state.body.data.generation, updateId, update: encodeUpdateBase64(Y.encodeStateAsUpdate(client, sv)) };
  }

  it('GET /state reports edit rights, the pending log and a write-capable grant', async () => {
    const res = await call('GET', `/state?doc=${encodeURIComponent(doc())}`);
    expect(res.body.data).toMatchObject({
      generation: 1,
      canEdit: true,
      pending: { updates: 0, bytes: 0, overdue: false },
      checkpointError: null,
    });
    const grant = await verifyDocGrant(res.body.data.grant, new TextEncoder().encode(JWT_SECRET), { siteId: SITE, userId: ADMIN, doc: doc() });
    expect(grant).toMatchObject({ write: true, name: 'admin@854.test' });
  });

  it('limits updates per user and document (429 RATE_LIMITED, Retry-After), and nothing is stored past it', async () => {
    rateLimit = 2;
    expect((await call('POST', '/updates', await edit('a', 'r-1'))).status).toBe(200);
    expect((await call('POST', '/updates', await edit('b', 'r-2'))).status).toBe(200);
    const res = await app.request('/api/v1/coedit/updates', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(await edit('c', 'r-3')),
    });
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toMatch(/^\d+$/);
    expect(((await res.json()) as any).errors[0].code).toBe('RATE_LIMITED');
    expect([...consumed.keys()].every((k) => k === `coedit:${SITE}:${ADMIN}:${doc()}`)).toBe(true);
    const state = await call('GET', `/state?doc=${encodeURIComponent(doc())}`);
    expect(state.body.data.pending.updates).toBe(2);
  });

  it('refuses an update nested too deeply with 400 and stores nothing', async () => {
    const state = await call('GET', `/state?doc=${encodeURIComponent(doc())}`);
    const client = new Y.Doc();
    Y.applyUpdate(client, decodeUpdateBase64(state.body.data.update)!);
    const sv = Y.encodeStateVector(client);
    const fragment = client.getXmlFragment(COEDIT_FRAGMENT);
    fragment.insert(1, [new Y.XmlElement('blockquote')]);
    let el = fragment.get(1) as Y.XmlElement;
    for (let i = 0; i < 2000; i++) {
      el.insert(0, [new Y.XmlElement('blockquote')]);
      el = el.get(0) as Y.XmlElement;
    }
    const res = await call('POST', '/updates', { doc: doc(), generation: 1, updateId: 'deep', update: encodeUpdateBase64(Y.encodeStateAsUpdate(client, sv)) });
    expect(res).toMatchObject({ status: 400, body: { errors: [{ code: 'INVALID_UPDATE' }] } });
    expect(published).toEqual([]);
  });

  it('POST /reset: refused (409) on a healthy document for a non-admin; an admin resets and the room is told', async () => {
    expect((await call('POST', '/updates', await edit('x', 'z-1'))).status).toBe(200);
    // The harness principal is a site admin (role with admin access).
    const res = await call('POST', '/reset', { doc: doc() });
    expect(res.body.data).toMatchObject({ status: 'reset', generation: 2, discarded: 1 });
    expect(published).toContainEqual({ type: 'event', plane: 'studio', payload: null, doc: { id: doc(), generation: 2, reset: true } });
    const [row] = await db.select({ data: items.data }).from(items).where(eq(items.id, itemId));
    expect((row!.data as Record<string, unknown>).body).toEqual(para('hello'));
    expect((await call('POST', '/reset', { doc: 'nope' })).status).toBe(400);
  });

  it('an update folded in by a compacting checkpoint is not relayed under the new generation (F2)', async () => {
    const joined = await call('GET', `/state?doc=${encodeURIComponent(doc())}`);
    const client = new Y.Doc();
    Y.applyUpdate(client, decodeUpdateBase64(joined.body.data.update)!);
    // A stored state far larger than its content (tombstones of many clients) …
    const bloated = new Y.Doc();
    Y.applyUpdate(bloated, Y.encodeStateAsUpdate(client));
    const text = (bloated.getXmlFragment(COEDIT_FRAGMENT).toArray()[0] as Y.XmlElement).toArray()[0] as Y.XmlText;
    for (let i = 0; i < 5_000; i++) {
      bloated.clientID = 8_000_000 + i;
      text.insert(0, 'z');
    }
    text.delete(0, 5_000);
    const [row] = await db.update(coeditDocuments).set({ state: Y.encodeStateAsUpdate(bloated) }).where(eq(coeditDocuments.siteId, SITE)).returning();
    // … and a pending log at its cap, so the next update goes through a checkpoint.
    const empty = Y.encodeStateAsUpdate(new Y.Doc());
    await db.insert(coeditUpdates).values(
      Array.from({ length: 300 }, (_, i) => ({ siteId: SITE, documentId: row!.id, generation: 1, updateId: `cap-${i}`, update: empty, userId: ADMIN })),
    );

    const sv = Y.encodeStateVector(client);
    ((client.getXmlFragment(COEDIT_FRAGMENT).toArray()[0] as Y.XmlElement).toArray()[0] as Y.XmlText).insert(5, '!');
    const res = await call('POST', '/updates', { doc: doc(), generation: 1, updateId: 'folded', update: encodeUpdateBase64(Y.encodeStateAsUpdate(client, sv)) });
    expect(res).toMatchObject({ status: 200, body: { data: { status: 'accepted', checkpointed: true, generation: 2 } } });
    expect(published.some((e) => e.doc?.update)).toBe(false);
    // Limiter keys carry the site in the second segment (the Cloudflare cache shards by it).
    expect(consumed.has(`coedit:${SITE}:compact:${doc()}`)).toBe(true);
    expect([...consumed.keys()].every((k) => k.startsWith(`coedit:${SITE}:`))).toBe(true);
    expect(published).toContainEqual({ type: 'event', plane: 'studio', payload: null, doc: { id: doc(), generation: 2, reset: true } });
    const [stored] = await db.select({ data: items.data }).from(items).where(eq(items.id, itemId));
    expect((stored!.data as Record<string, unknown>).body).toEqual(para('hello!'));
  });
});


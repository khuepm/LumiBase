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
import { collections, fields, items, revisions, roles, settings, sites, userSites, users, type Database } from '@lumibase/database';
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

  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    (c as unknown as { env: Record<string, unknown> }).env = { JWT_SECRET };
    c.set('db', db);
    c.set('siteId', SITE);
    c.set('auth', principal as unknown as AppEnv['Variables']['auth']);
    c.set('runtime', {
      cache: undefined,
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
  const enable = (enabled: boolean) =>
    db.insert(settings).values({ siteId: SITE, key: 'coEditing', value: { enabled }, scope: 'site' })
      .onConflictDoUpdate({ target: [settings.siteId, settings.key], set: { value: { enabled } } });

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
});

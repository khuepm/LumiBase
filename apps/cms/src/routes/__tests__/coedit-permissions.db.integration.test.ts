import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { and, eq, sql } from 'drizzle-orm';
import * as Y from 'yjs';
import { COEDIT_FRAGMENT, COEDIT_LIMITS, decodeUpdateBase64, encodeUpdateBase64 } from '@lumibase/contracts/coedit';
import type { RealtimeEvent } from '@lumibase/contracts';
import {
  activity,
  coeditDocuments,
  coeditUpdates,
  collections,
  fields,
  items,
  permissions,
  policies,
  roles,
  settings,
  sites,
  userPolicies,
  userSites,
  users,
  type Database,
} from '@lumibase/database';
import type { AppEnv } from '../../env';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { CoEditRelay, REGRANT_GRACE_MS, encodeAwarenessEntry } from '../../realtime/coedit-relay';
import { ItemService } from '../../services/item-service';
import { bumpPermissionVersion } from '../../services/permission-invalidation';
import { SchemaService } from '../../services/schema-service';
import { coeditRouter, REALTIME_SESSION_HEADER } from '../coedit';

/**
 * Field permissions inside a co-editing session (#916, epic #854 CE4), with
 * two participants of different permissions on real PostgreSQL.
 *
 * Nothing about authorization is stubbed: permissions are policy rows read by
 * the `PermissionService` the REST item API uses, the routes are the real
 * `/api/v1/coedit` router, and what the CMS publishes goes through a real
 * `CoEditRelay` to one realtime session per participant. Each test then looks
 * at everything the restricted participant's session received.
 */

const SITE = 'site_916_perms';
const ANA = 'usr_916_ana'; // admin: full access
const BEN = 'usr_916_ben'; // restricted by policy
const JWT_SECRET = 'coedit-916-secret';
const SECRET_TEXT = 'TOPSECRET-916';
const para = (text: string) => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

type Session = { sessionId: string; plane: 'studio'; userId: string; inbox: Array<Record<string, any>> };

describe.skipIf(!hasDbIntegrationUrl)('co-editing field permissions — two participants (#916)', () => {
  let db: Database;
  let itemId = '';
  let collectionId = '';
  let benPolicy = '';
  let principal: Record<string, unknown> = {};
  let published: RealtimeEvent[] = [];
  const clock = { now: Date.now() };
  let relay: CoEditRelay<Session>;
  let sessions: Session[] = [];

  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    (c as unknown as { env: Record<string, unknown> }).env = { JWT_SECRET, LUMIBASE_RELEASE_FLAGS: 'co-editing=on' };
    c.set('db', db);
    c.set('siteId', SITE);
    c.set('auth', principal as unknown as AppEnv['Variables']['auth']);
    c.set('runtime', {
      cache: undefined,
      rateLimiter: undefined,
      realtime: {
        publish: async (_site: string, event: RealtimeEvent) => {
          published.push(event);
          relay.deliver(event, sessions);
        },
      },
    } as unknown as AppEnv['Variables']['runtime']);
    await next();
  });
  app.route('/api/v1/coedit', coeditRouter);
  // The mutation every permission change ends with (roles, policies, permission rows, bindings).
  app.post('/permissions-changed', async (c) => {
    await bumpPermissionVersion(c);
    return c.json({ data: null });
  });

  const as = (userId: string) => {
    principal = { type: 'user', userId, email: `${userId}@916.test`, roles: [], raw: {} };
  };
  const docOf = (field: string) => `posts/${itemId}/~/${field}/~`;
  const call = async (userId: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    as(userId);
    const res = await app.request(`/api/v1/coedit${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  const state = (userId: string, field: string) => call(userId, 'GET', `/state?doc=${encodeURIComponent(docOf(field))}`);
  const session = (sessionId: string, userId: string): Session => {
    const s: Session = { sessionId, plane: 'studio', userId, inbox: [] };
    sessions.push(s);
    return s;
  };
  /** `GET /state`, then join the room with the grant it returned. */
  const join = async (s: Session, field: string) => {
    const res = await state(s.userId, field);
    if (res.status === 200) await relay.onMessage(s, { type: 'doc.join', doc: docOf(field), grant: res.body.data.grant });
    return res;
  };
  /** An update body inserting `text` at the start of the field, as `userId` sees it. */
  const edit = async (userId: string, field: string, text: string, updateId: string) => {
    const res = await state(userId, field);
    const client = new Y.Doc();
    Y.applyUpdate(client, decodeUpdateBase64(res.body.data.update)!);
    const sv = Y.encodeStateVector(client);
    ((client.getXmlFragment(COEDIT_FRAGMENT).toArray()[0] as Y.XmlElement).toArray()[0] as Y.XmlText).insert(0, text);
    return { doc: docOf(field), generation: res.body.data.generation, updateId, update: encodeUpdateBase64(Y.encodeStateAsUpdate(client, sv)) };
  };
  const awareness = (clientId: number) =>
    encodeUpdateBase64(encodeAwarenessEntry({ clientId, clock: 1, state: { user: { color: '#2563eb' }, cursor: null } }));
  /** Ben's permission rows: `fields` whitelists for read and update on `posts`. */
  const grantBen = async (read: string[], update: string[]) => {
    await db.delete(permissions).where(and(eq(permissions.siteId, SITE), eq(permissions.policyId, benPolicy)));
    await db.insert(permissions).values([
      { siteId: SITE, policyId: benPolicy, collection: 'posts', action: 'read', fields: read },
      { siteId: SITE, policyId: benPolicy, collection: 'posts', action: 'update', fields: update },
    ]);
  };
  const activityOf = (action: string) =>
    db.select().from(activity).where(and(eq(activity.siteId, SITE), eq(activity.action, action)));
  /** Everything a session received, as text: no frame may carry what it must not see. */
  const received = (s: Session) => JSON.stringify(s.inbox);
  /** The text a base64 Yjs update inserts. */
  const textOf = (update: string) => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, decodeUpdateBase64(update)!);
    return JSON.stringify(doc.getXmlFragment(COEDIT_FRAGMENT).toJSON());
  };

  beforeAll(async () => {
    db = await connectDbIntegration('coedit-permissions');
  });

  afterAll(async () => {
    if (!db) return;
    await db.delete(sites).where(eq(sites.id, SITE)).catch(() => undefined);
    await db.delete(users).where(sql`${users.id} in (${ANA}, ${BEN})`).catch(() => undefined);
  });

  beforeEach(async () => {
    published = [];
    sessions = [];
    clock.now = Date.now();
    relay = new CoEditRelay<Session>({
      siteIdOf: () => SITE,
      secret: () => new TextEncoder().encode(JWT_SECRET),
      send: (s, data) => s.inbox.push(data),
      now: () => clock.now,
    });
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.insert(users).values([
      { id: ANA, email: `${ANA}@916.test`, status: 'active' },
      { id: BEN, email: `${BEN}@916.test`, status: 'active' },
    ]).onConflictDoNothing();
    await db.insert(sites).values({ organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id: SITE, name: SITE });
    const [admin] = await db.insert(roles).values({ siteId: SITE, name: 'Admin', adminAccess: true, appAccess: true }).returning({ id: roles.id });
    const [editor] = await db.insert(roles).values({ siteId: SITE, name: 'Editor', adminAccess: false, appAccess: true }).returning({ id: roles.id });
    await db.insert(userSites).values([
      { userId: ANA, siteId: SITE, roleId: admin!.id },
      { userId: BEN, siteId: SITE, roleId: editor!.id },
    ]);
    const [policy] = await db.insert(policies).values({ siteId: SITE, name: 'Ben' }).returning({ id: policies.id });
    benPolicy = policy!.id;
    await db.insert(userPolicies).values({ userId: BEN, siteId: SITE, policyId: benPolicy });
    const [coll] = await db.insert(collections).values({ siteId: SITE, name: 'posts', label: 'Posts' }).returning({ id: collections.id });
    collectionId = coll!.id;
    await db.insert(fields).values([
      { siteId: SITE, collectionId, name: 'title', type: 'string', interface: 'input' },
      { siteId: SITE, collectionId, name: 'body', type: 'richtext', interface: 'richtext' },
      { siteId: SITE, collectionId, name: 'x', type: 'richtext', interface: 'richtext' },
    ]);
    itemId = ((await new ItemService({ db, siteId: SITE, userId: ANA }).create('posts', { data: { title: 'T', body: para('hello'), x: para('internal') } })) as { id: string }).id;
    await db.insert(settings).values({ siteId: SITE, key: 'release.flags', value: { 'co-editing': true }, scope: 'site' })
      .onConflictDoUpdate({ target: [settings.siteId, settings.key], set: { value: { 'co-editing': true } } });
  });

  it('a participant without read access to field x never receives it: no state, no grant, no update, no cursor', async () => {
    await grantBen(['*', '-x'], ['*', '-x']);
    const ana = session('s-ana', ANA);
    const ben = session('s-ben', BEN);

    // Ben is in the same item's session through the field he may read.
    expect((await join(ben, 'body')).status).toBe(200);
    const anaJoin = await join(ana, 'x');
    expect(anaJoin.status).toBe(200);
    await join(ana, 'body');

    // No state and no grant for x …
    const refused = await state(BEN, 'x');
    expect(refused.status).toBe(403);
    expect(JSON.stringify(refused.body)).not.toContain('internal');
    expect(refused.body.data).toBeUndefined();
    // … and nobody else's grant opens it: Ana's is hers, a fresh one for Ana is not Ben's.
    const anaGrant = (await state(ANA, 'x')).body.data.grant;
    await relay.onMessage(ben, { type: 'doc.join', doc: docOf('x'), grant: anaGrant });
    expect(ben.inbox.at(-1)).toMatchObject({ type: 'doc.error', doc: docOf('x'), code: 'DOC_FORBIDDEN' });
    // A read of x by state vector (a "reconnect") is refused the same way.
    as(BEN);
    const sv = encodeUpdateBase64(Y.encodeStateVector(new Y.Doc()));
    expect((await app.request(`/api/v1/coedit/state?doc=${encodeURIComponent(docOf('x'))}&sv=${encodeURIComponent(sv)}`)).status).toBe(403);

    // Ana types into x and moves her cursor there; she also types into body.
    const secretEdit = await edit(ANA, 'x', SECRET_TEXT, 'x-1');
    expect((await call(ANA, 'POST', '/updates', secretEdit, { [REALTIME_SESSION_HEADER]: 's-ana' })).status).toBe(200);
    await relay.onMessage(ana, { type: 'doc.awareness', doc: docOf('x'), update: awareness(7) });
    const bodyEdit = await edit(ANA, 'body', 'shared ', 'b-1');
    expect((await call(ANA, 'POST', '/updates', bodyEdit, { [REALTIME_SESSION_HEADER]: 's-ana' })).status).toBe(200);
    expect((await call(ANA, 'POST', '/checkpoint', { doc: docOf('x') })).status).toBe(200);

    // The update of x was relayed (to nobody else, here): the test is not vacuous.
    expect(published.some((e) => e.doc?.id === docOf('x') && e.doc.update === secretEdit.update)).toBe(true);
    // Ben received the body update and nothing about x: no frame names the
    // document, carries the update, or decodes to the text.
    const frames = ben.inbox.filter((f) => f.type !== 'doc.error');
    expect(frames.map((f) => f.type)).toEqual(['doc.joined', 'doc.update']);
    expect(frames[1]).toMatchObject({ doc: docOf('body'), update: bodyEdit.update });
    expect(ben.inbox.filter((f) => f.doc === docOf('x') && f.type !== 'doc.error')).toEqual([]);
    expect(received(ben)).not.toContain(secretEdit.update);
    for (const f of ben.inbox) if (typeof f.update === 'string' && f.type === 'doc.update') expect(textOf(f.update)).not.toContain(SECRET_TEXT);
    // His own view of the field he may read does not contain x either.
    expect(textOf((await state(BEN, 'body')).body.data.update)).not.toContain(SECRET_TEXT);
    // He cannot write x.
    expect((await call(BEN, 'POST', '/updates', { ...secretEdit, updateId: 'x-ben' })).status).toBe(403);
    expect((await call(BEN, 'POST', '/checkpoint', { doc: docOf('x') })).status).toBe(403);
    expect((await call(BEN, 'POST', '/reset', { doc: docOf('x') })).status).toBe(403);
  });

  it('an update to a field without update permission is refused and recorded; the other collaborator is unaffected', async () => {
    await grantBen(['*'], ['*', '-body']);
    const ana = session('s-ana', ANA);
    const ben = session('s-ben', BEN);
    await join(ana, 'body');
    const benJoin = await join(ben, 'body');
    // A reader: sees the field, is told he cannot edit it, and gets a read-only grant.
    expect(benJoin.body.data).toMatchObject({ canEdit: false });
    expect(textOf(benJoin.body.data.update)).toContain('hello');

    const forged = await edit(BEN, 'body', 'ben was here ', 'ben-1');
    const refused = await call(BEN, 'POST', '/updates', forged, { [REALTIME_SESSION_HEADER]: 's-ben' });
    expect(refused).toMatchObject({ status: 403, body: { errors: [{ code: 'FORBIDDEN' }] } });
    // Not stored, not relayed.
    expect(await db.select().from(coeditUpdates).where(eq(coeditUpdates.siteId, SITE))).toEqual([]);
    expect(published).toEqual([]);
    expect(ana.inbox.filter((f) => f.type === 'doc.update')).toEqual([]);
    // Recorded, without the content of the refused update.
    const denied = await activityOf('coedit.denied');
    expect(denied).toHaveLength(1);
    expect(denied[0]).toMatchObject({ userId: BEN, collection: 'posts', itemId, payload: { field: 'body', operation: 'update' } });
    expect(JSON.stringify(denied[0])).not.toContain('ben was here');
    expect(JSON.stringify(denied[0])).not.toContain(forged.update);
    // A reader's cursor is not shown to anyone.
    await relay.onMessage(ben, { type: 'doc.awareness', doc: docOf('body'), update: awareness(9) });
    expect(ben.inbox.at(-1)).toMatchObject({ type: 'doc.error', code: 'DOC_READ_ONLY' });
    expect(ana.inbox.filter((f) => f.type === 'doc.awareness')).toEqual([]);

    // Ana keeps editing; her update is stored, relayed to Ben (he may read), and checkpoints.
    const anaEdit = await edit(ANA, 'body', 'ana: ', 'ana-1');
    expect((await call(ANA, 'POST', '/updates', anaEdit, { [REALTIME_SESSION_HEADER]: 's-ana' })).status).toBe(200);
    expect(ben.inbox.at(-1)).toMatchObject({ type: 'doc.update', doc: docOf('body'), update: anaEdit.update });
    expect((await call(ANA, 'POST', '/checkpoint', { doc: docOf('body') })).body.data).toMatchObject({ status: 'checkpointed', contributors: [ANA] });
    const [stored] = await db.select({ data: items.data }).from(items).where(and(eq(items.siteId, SITE), eq(items.id, itemId)));
    expect(JSON.stringify((stored!.data as Record<string, unknown>).body)).toContain('ana: hello');
    expect(JSON.stringify((stored!.data as Record<string, unknown>).body)).not.toContain('ben was here');
  });

  it('read access revoked mid-session: the room stops relaying within the regrant grace, and renewal is refused', async () => {
    await grantBen(['*'], ['*']);
    const ana = session('s-ana', ANA);
    const ben = session('s-ben', BEN);
    await join(ana, 'body');
    expect((await join(ben, 'body')).body.data.canEdit).toBe(true);

    const first = await edit(ANA, 'body', 'one ', 'a-1');
    await call(ANA, 'POST', '/updates', first, { [REALTIME_SESSION_HEADER]: 's-ana' });
    expect(ben.inbox.at(-1)).toMatchObject({ type: 'doc.update', update: first.update });

    // An admin removes Ben's access to the field; the mutation invalidates permissions.
    await grantBen(['*', '-body'], ['*', '-body']);
    as(ANA);
    await app.request('/permissions-changed', { method: 'POST' });
    expect(published.at(-1)).toMatchObject({ doc: { regrant: true } });
    // Both are asked to renew now. Ana does; Ben's renewal is refused.
    expect(ben.inbox.at(-1)).toMatchObject({ type: 'doc.error', doc: docOf('body'), code: 'DOC_GRANT_RENEW' });
    expect(ana.inbox.at(-1)).toMatchObject({ type: 'doc.error', doc: docOf('body'), code: 'DOC_GRANT_RENEW' });
    expect((await join(ana, 'body')).status).toBe(200);
    expect((await state(BEN, 'body')).status).toBe(403);
    // His writes are refused from the first request after the change.
    expect((await call(BEN, 'POST', '/updates', await edit(ANA, 'body', 'ben ', 'ben-2'))).status).toBe(403);

    // Once the grace has passed (far sooner than the grant's own minute) nothing reaches him.
    expect(REGRANT_GRACE_MS).toBeLessThan(COEDIT_LIMITS.grantTtlSeconds * 1000);
    clock.now += REGRANT_GRACE_MS + 1;
    const before = ben.inbox.length;
    const second = await edit(ANA, 'body', 'two ', 'a-2');
    await call(ANA, 'POST', '/updates', second, { [REALTIME_SESSION_HEADER]: 's-other-tab' });
    expect(ben.inbox.slice(before)).toEqual([expect.objectContaining({ type: 'doc.error', code: 'DOC_GRANT_EXPIRED' })]);
    expect(received(ben)).not.toContain(second.update);
    // Ana, who renewed, still receives the field (her other tab sent it).
    expect(ana.inbox.at(-1)).toMatchObject({ type: 'doc.update', update: second.update });
    // And the old grant cannot be replayed to get back in.
    await relay.onMessage(ben, { type: 'doc.awareness', doc: docOf('body'), update: awareness(9) });
    expect(ben.inbox.at(-1)).toMatchObject({ type: 'doc.error', code: 'DOC_NOT_JOINED' });
  });

  it('without the regrant signal, a revoked participant still lapses with the grant (one permission-cache TTL)', async () => {
    await grantBen(['*'], ['*']);
    const ben = session('s-ben', BEN);
    await join(ben, 'body');
    await grantBen(['*', '-body'], ['*', '-body']);
    expect((await state(BEN, 'body')).status).toBe(403); // the renewal Studio would attempt
    // Grants are signed on the real clock, in whole seconds: move the room past the expiry.
    clock.now = Date.now() + COEDIT_LIMITS.grantTtlSeconds * 1000 + 1_000;
    const next = await edit(ANA, 'body', 'late ', 'a-9');
    await call(ANA, 'POST', '/updates', next);
    expect(received(ben)).not.toContain(next.update);
    expect(ben.inbox.at(-1)).toMatchObject({ type: 'doc.error', code: 'DOC_GRANT_EXPIRED' });
  });

  it('a field given a sensitivity class mid-session leaves co-editing and its plaintext history is removed', async () => {
    const ana = session('s-ana', ANA);
    await join(ana, 'x');
    const pendingEdit = await edit(ANA, 'x', SECRET_TEXT, 'x-1');
    expect((await call(ANA, 'POST', '/updates', pendingEdit)).status).toBe(200);
    expect(await db.select().from(coeditDocuments).where(eq(coeditDocuments.siteId, SITE))).toHaveLength(1);

    await new SchemaService({ db, siteId: SITE }).updateField('posts', 'x', { classification: 'internal' });

    // The rows that held the value and its history in clear are gone, and that is recorded.
    expect(await db.select().from(coeditDocuments).where(eq(coeditDocuments.siteId, SITE))).toEqual([]);
    expect(await db.select().from(coeditUpdates).where(eq(coeditUpdates.siteId, SITE))).toEqual([]);
    const purged = await activityOf('coedit.purged');
    expect(purged).toHaveLength(1);
    expect(purged[0]!.payload).toMatchObject({ field: 'x', reason: 'field-protected', documents: 1, discarded: 1, contributors: [ANA] });
    expect(JSON.stringify(purged[0])).not.toContain(SECRET_TEXT);
    // Nobody co-edits it any more, whatever their access: no state, no grant, no update.
    expect(await state(ANA, 'x')).toMatchObject({ status: 400, body: { errors: [{ code: 'NOT_COEDITABLE' }] } });
    expect((await call(ANA, 'POST', '/updates', { ...pendingEdit, updateId: 'x-2' })).status).toBe(400);
    expect(await db.select().from(coeditDocuments).where(eq(coeditDocuments.siteId, SITE))).toEqual([]);
  });

  it('an encrypted field is never co-edited, and a document left from before it was encrypted is purged on first touch', async () => {
    await join(session('s-ana', ANA), 'x');
    await call(ANA, 'POST', '/updates', await edit(ANA, 'x', SECRET_TEXT, 'x-1'));
    // Encrypted by a path that does not go through `SchemaService.updateField`.
    await db.update(fields).set({ encrypted: true }).where(and(eq(fields.siteId, SITE), eq(fields.collectionId, collectionId), eq(fields.name, 'x')));
    await new SchemaService({ db, siteId: SITE }).invalidate('posts');

    expect(await state(ANA, 'x')).toMatchObject({ status: 400, body: { errors: [{ code: 'NOT_COEDITABLE' }] } });
    expect(await db.select().from(coeditDocuments).where(eq(coeditDocuments.siteId, SITE))).toEqual([]);
    expect(await db.select().from(coeditUpdates).where(eq(coeditUpdates.siteId, SITE))).toEqual([]);
    expect(await activityOf('coedit.purged')).toHaveLength(1);
    // The body field of the same item is still co-edited.
    expect((await state(ANA, 'body')).status).toBe(200);
  });
});

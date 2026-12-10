import { and, eq, sql } from 'drizzle-orm';
import fc from 'fast-check';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { COEDIT_FRAGMENT, yDocToRichText, type CoEditDocKey } from '@lumibase/contracts/coedit';
import type { RichTextDocument } from '@lumibase/contracts/richtext';
import {
  coeditDocuments,
  coeditUpdates,
  collections,
  contentVersions,
  fields,
  items,
  revisions,
  sites,
  users,
  type Database,
} from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { CoEditService, CoEditError } from '../coedit-service';
import { ContentVersionService } from '../content-version-service';
import { ItemService } from '../item-service';
import type { PermissionService } from '../permission-service';
import { SchemaService } from '../schema-service';

/**
 * Field-scoped co-editing (#854 CE2/CE4/CE6) against REAL PostgreSQL:
 * persistence, idempotent updates, convergence, one revision per checkpoint
 * naming every contributor, outside writes starting a new generation, field
 * permissions and content versions.
 */

const SITE = 'site_854_coedit';
const OTHER_SITE = 'site_854_other';
const POSTS = 'posts';
const ALICE = 'usr_854_alice';
const BOB = 'usr_854_bob';

const para = (text: string): RichTextDocument => ({
  type: 'doc',
  version: 1,
  content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
});

/** A permission stand-in: every field readable/updatable except those listed. */
function permissions(opts: { noRead?: string[]; noUpdate?: string[] } = {}): PermissionService {
  return {
    canAccess: async (_collection: string, action: string) => {
      const hidden = action === 'read' ? opts.noRead ?? [] : action === 'update' ? opts.noUpdate ?? [] : [];
      return { fields: ['*', ...hidden.map((f) => `-${f}`)], rule: null, presets: {}, validation: {}, sources: [] };
    },
    whereFor: () => undefined,
  } as unknown as PermissionService;
}

describe.skipIf(!hasDbIntegrationUrl)('#854 co-editing — DB integration', () => {
  let db: Database;
  let itemId = '';

  const service = (userId: string, perms = permissions(), siteId = SITE) =>
    new CoEditService({
      db,
      siteId,
      userId,
      permissions: perms,
      schema: new SchemaService({ db, siteId }),
      itemsFor: (tx) => new ItemService({ db: tx, siteId, userId }),
      versionsFor: (tx) =>
        new ContentVersionService({ db: tx, siteId, userId, items: new ItemService({ db: tx, siteId, userId }) }),
    });

  const key = (patch: Partial<CoEditDocKey> = {}): CoEditDocKey => ({
    collection: POSTS,
    itemId,
    field: 'body',
    version: null,
    locale: null,
    ...patch,
  });

  /** A client replica: joins with `open`, edits locally, sends its updates. */
  async function replica(svc: CoEditService, k = key()) {
    const snapshot = await svc.open(k);
    const doc = new Y.Doc();
    Y.applyUpdate(doc, snapshot.state);
    const outbox: Uint8Array[] = [];
    doc.on('update', (u: Uint8Array, origin: unknown) => {
      if (origin !== 'remote') outbox.push(u);
    });
    let seq = 0;
    return {
      doc,
      generation: snapshot.generation,
      text: () => doc.getXmlFragment(COEDIT_FRAGMENT).toArray()[0] as Y.XmlElement,
      insert(at: number, value: string) {
        const p = doc.getXmlFragment(COEDIT_FRAGMENT).toArray()[0] as Y.XmlElement;
        (p.toArray()[0] as Y.XmlText).insert(at, value);
      },
      async flush(as = svc) {
        const sent = outbox.splice(0);
        for (const update of sent) {
          await as.apply(k, { generation: snapshot.generation, updateId: `${doc.clientID}-${seq++}`, update });
        }
        return sent;
      },
      receive(updates: Uint8Array[]) {
        for (const u of updates) Y.applyUpdate(doc, u, 'remote');
      },
    };
  }

  const storedBody = async () => {
    const [row] = await db.select({ data: items.data }).from(items).where(eq(items.id, itemId));
    return (row!.data as Record<string, unknown>).body as RichTextDocument;
  };

  beforeAll(async () => {
    db = await connectDbIntegration('coedit-service');
  });

  afterAll(async () => {
    if (!db) return;
    await db.delete(sites).where(sql`${sites.id} in (${SITE}, ${OTHER_SITE})`).catch(() => undefined);
    await db.delete(users).where(sql`${users.id} in (${ALICE}, ${BOB})`).catch(() => undefined);
  });

  beforeEach(async () => {
    await db.delete(sites).where(sql`${sites.id} in (${SITE}, ${OTHER_SITE})`);
    await db.delete(users).where(sql`${users.id} in (${ALICE}, ${BOB})`);
    await db.insert(users).values([
      { id: ALICE, email: 'alice@854.test', status: 'active' },
      { id: BOB, email: 'bob@854.test', status: 'active' },
    ]);
    for (const id of [SITE, OTHER_SITE]) {
      await db.insert(sites).values({
        organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`,
        id,
        name: id,
      });
      const [coll] = await db.insert(collections).values({ siteId: id, name: POSTS, label: 'Posts' }).returning({ id: collections.id });
      await db.insert(fields).values([
        { siteId: id, collectionId: coll!.id, name: 'title', type: 'string', interface: 'input' },
        { siteId: id, collectionId: coll!.id, name: 'body', type: 'richtext', interface: 'richtext' },
        { siteId: id, collectionId: coll!.id, name: 'notes', type: 'richtext', interface: 'richtext' },
      ]);
    }
    const created = (await new ItemService({ db, siteId: SITE, userId: ALICE }).create(POSTS, {
      data: { title: 'T', body: para('hello') },
    })) as { id: string };
    itemId = created.id;
  });

  it('seeds the document from the stored value and persists acknowledged updates', async () => {
    const a = await replica(service(ALICE));
    expect(yDocToRichText(a.doc)).toEqual(await storedBody());
    a.insert(5, ' world');
    await a.flush();

    // A fresh service (another process / restarted room) sees the acknowledged edit.
    const reopened = await service(BOB).open(key());
    const fresh = new Y.Doc();
    Y.applyUpdate(fresh, reopened.state);
    expect(yDocToRichText(fresh)).toEqual(para('hello world'));
    // Not yet checkpointed: the stored item is untouched until then.
    expect(await storedBody()).toEqual(para('hello'));
  });

  it('stores a retried update once', async () => {
    const svc = service(ALICE);
    const a = await replica(svc);
    a.insert(0, '>');
    const [update] = await a.flush();
    const again = await svc.apply(key(), { generation: a.generation, updateId: `${a.doc.clientID}-0`, update: update! });
    expect(again).toMatchObject({ status: 'accepted', duplicate: true });
    const rows = await db.select().from(coeditUpdates);
    expect(rows.filter((r) => r.siteId === SITE)).toHaveLength(1);
  });

  it('converges two editors and checkpoints once, naming every contributor', async () => {
    const alice = service(ALICE);
    const bob = service(BOB);
    const a = await replica(alice);
    const b = await replica(bob);
    a.insert(0, 'A');
    b.insert(5, 'B');
    const fromA = await a.flush();
    const fromB = await b.flush();
    a.receive(fromB);
    b.receive(fromA);
    expect(yDocToRichText(a.doc)).toEqual(yDocToRichText(b.doc));

    const before = (await db.select().from(revisions).where(eq(revisions.itemId, itemId))).length;
    const result = await alice.checkpoint(key());
    expect(result).toMatchObject({ status: 'checkpointed', contributors: [ALICE, BOB] });
    expect(await storedBody()).toEqual(yDocToRichText(a.doc));

    const revs = await db.select().from(revisions).where(eq(revisions.itemId, itemId));
    expect(revs).toHaveLength(before + 1);
    const latest = revs.sort((x, y) => +x.createdAt - +y.createdAt).at(-1)!;
    expect(latest.userId).toBe(ALICE);
    expect(latest.contributors).toEqual([ALICE, BOB]);
    // Folded updates are gone; a second checkpoint has nothing to do.
    expect(await alice.checkpoint(key())).toMatchObject({ status: 'idle' });
  });

  it('converges for random interleavings of two editors through the server (property)', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.record({ who: fc.constantFrom(0, 1), at: fc.nat(), text: fc.stringMatching(/^[a-z]{1,3}$/) }), { minLength: 1, maxLength: 8 }),
        async (ops) => {
          await db.delete(coeditDocuments).where(eq(coeditDocuments.siteId, SITE));
          await db.update(items).set({ data: { title: 'T', body: para('hello') } }).where(eq(items.id, itemId));
          const svcs = [service(ALICE), service(BOB)];
          const peers = [await replica(svcs[0]!), await replica(svcs[1]!)];
          const sent: Uint8Array[][] = [[], []];
          for (const op of ops) {
            const peer = peers[op.who]!;
            peer.insert(op.at % (((peer.text().toArray()[0] as Y.XmlText).length) + 1), op.text);
            sent[op.who]!.push(...(await peer.flush()));
          }
          peers[0]!.receive(sent[1]!);
          peers[1]!.receive(sent[0]!);
          await svcs[1]!.checkpoint(key());
          const stored = await storedBody();
          expect(yDocToRichText(peers[0]!.doc)).toEqual(stored);
          expect(yDocToRichText(peers[1]!.doc)).toEqual(stored);
        },
      ),
      { numRuns: 15 },
    );
  });

  it('an outside write of the field starts a new generation and refuses stale work', async () => {
    const svc = service(ALICE);
    const a = await replica(svc);
    a.insert(0, 'stale ');
    // An API writer (or an approved agent change) replaces the field.
    await new ItemService({ db, siteId: SITE, userId: BOB }).patch(POSTS, itemId, { data: { body: para('replaced') } });

    const result = await svc.checkpoint(key()).catch((e) => e);
    expect(result).toMatchObject({ status: 'generation-changed', generation: 2 });
    await expect(
      svc.apply(key(), { generation: a.generation, updateId: 'late', update: Y.encodeStateAsUpdate(a.doc) }),
    ).rejects.toMatchObject({ code: 'GENERATION_CHANGED', status: 409, generation: 2 });
    // The outside value wins and the new generation is seeded from it.
    expect(await storedBody()).toEqual(para('replaced'));
    const b = await replica(service(BOB));
    expect(b.generation).toBe(2);
    expect(yDocToRichText(b.doc)).toEqual(para('replaced'));
  });

  it('an outside write of another field does not disturb the session', async () => {
    const svc = service(ALICE);
    const a = await replica(svc);
    a.insert(5, '!');
    await a.flush();
    await new ItemService({ db, siteId: SITE, userId: BOB }).patch(POSTS, itemId, { data: { title: 'New title' } });
    expect(await svc.checkpoint(key())).toMatchObject({ status: 'checkpointed', generation: 1 });
    const [row] = await db.select({ data: items.data }).from(items).where(eq(items.id, itemId));
    expect(row!.data).toMatchObject({ title: 'New title', body: para('hello!') });
  });

  it('enforces field read and update access (CE4)', async () => {
    await expect(service(BOB, permissions({ noRead: ['body'] })).open(key())).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const readOnly = service(BOB, permissions({ noUpdate: ['body'] }));
    const snapshot = await readOnly.open(key());
    const doc = new Y.Doc();
    Y.applyUpdate(doc, snapshot.state);
    ((doc.getXmlFragment(COEDIT_FRAGMENT).toArray()[0] as Y.XmlElement).toArray()[0] as Y.XmlText).insert(0, 'x');
    await expect(
      readOnly.apply(key(), { generation: 1, updateId: 'u1', update: Y.encodeStateAsUpdate(doc) }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect((await db.select().from(coeditUpdates).where(eq(coeditUpdates.siteId, SITE))).length).toBe(0);
  });

  it('refuses non rich-text fields, unknown fields, other sites and foreign root types', async () => {
    await expect(service(ALICE).open(key({ field: 'title' }))).rejects.toMatchObject({ code: 'NOT_COEDITABLE' });
    await expect(service(ALICE).open(key({ field: 'nope' }))).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(service(ALICE).open(key({ locale: 'vi' }))).rejects.toMatchObject({ code: 'NOT_COEDITABLE' });
    // The item belongs to SITE: the other site cannot reach it.
    await expect(service(ALICE, permissions(), OTHER_SITE).open(key())).rejects.toBeInstanceOf(CoEditError);

    const svc = service(ALICE);
    await svc.open(key());
    const evil = new Y.Doc();
    evil.getMap('smuggled').set('x', 'y');
    await expect(
      svc.apply(key(), { generation: 1, updateId: 'evil', update: Y.encodeStateAsUpdate(evil) }),
    ).rejects.toMatchObject({ code: 'INVALID_UPDATE' });
    await expect(
      svc.apply(key(), { generation: 1, updateId: 'junk', update: new Uint8Array([1, 2, 3, 250, 251]) }),
    ).rejects.toMatchObject({ code: 'INVALID_UPDATE' });
  });

  it('co-edits a content version without touching the item (CE6)', async () => {
    await new ContentVersionService({
      db, siteId: SITE, userId: ALICE, items: new ItemService({ db, siteId: SITE, userId: ALICE }),
    }).create(POSTS, itemId, 'draft-2', 'Draft 2');
    const svc = service(ALICE);
    const k = key({ version: 'draft-2' });
    const a = await replica(svc, k);
    a.insert(0, 'v2 ');
    await a.flush();
    expect(await svc.checkpoint(k)).toMatchObject({ status: 'checkpointed' });
    const [version] = await db
      .select({ data: contentVersions.data })
      .from(contentVersions)
      .where(and(eq(contentVersions.itemId, itemId), eq(contentVersions.key, 'draft-2')));
    expect((version!.data as Record<string, unknown>).body).toEqual(para('v2 hello'));
    expect(await storedBody()).toEqual(para('hello'));
  });

  it('an agent write during a session is an outside write: new generation, agent provenance (CE6)', async () => {
    const svc = service(ALICE);
    const a = await replica(svc);
    a.insert(0, 'human ');
    await a.flush();
    // The harness writes as an agent through ItemService, never through the session.
    const agent = new ItemService({ db, siteId: SITE, userId: null, provenance: { authorType: 'agent', model: 'test-model' } });
    await agent.patch(POSTS, itemId, { data: { body: para('agent text') } });

    const result = await svc.checkpoint(key());
    expect(result).toMatchObject({ status: 'generation-changed', generation: 2 });
    expect(await storedBody()).toEqual(para('agent text'));
    const revs = await db.select().from(revisions).where(eq(revisions.itemId, itemId));
    const latest = revs.sort((x, y) => +x.createdAt - +y.createdAt).at(-1)!;
    expect(latest).toMatchObject({ authorType: 'agent', model: 'test-model', contributors: null });
    // The human's pending (stale) update was not merged into the agent's value.
    expect((await db.select().from(coeditUpdates).where(eq(coeditUpdates.siteId, SITE))).length).toBe(0);
  });

  it('publishing during a session publishes the last checkpoint, never half-merged state (CE6)', async () => {
    const svc = service(ALICE);
    const a = await replica(svc);
    a.insert(5, ' draft-in-progress');
    await a.flush();
    // A release (or a manual publish) changes status: it carries items.data as checkpointed.
    await new ItemService({ db, siteId: SITE, userId: BOB }).patch(POSTS, itemId, { status: 'published' });
    const [published] = await db.select({ data: items.data, status: items.status }).from(items).where(eq(items.id, itemId));
    expect(published!.status).toBe('published');
    expect((published!.data as Record<string, unknown>).body).toEqual(para('hello'));
    // The session continues: the publish did not touch the field, so no new generation.
    expect(await svc.checkpoint(key())).toMatchObject({ status: 'checkpointed', generation: 1 });
    expect(await storedBody()).toEqual(para('hello draft-in-progress'));
  });
});

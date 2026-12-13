import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { COEDIT_FRAGMENT, yDocToRichText, type CoEditDocKey } from '@lumibase/contracts/coedit';
import type { RichTextDocument } from '@lumibase/contracts/richtext';
import {
  activity,
  revisions,
  coeditDocuments,
  coeditUpdates,
  collections,
  fields,
  items,
  sites,
  users,
  type Database,
} from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { CoEditService, EMPTY_UPDATE } from '../coedit-service';
import { ContentVersionService } from '../content-version-service';
import { ItemService, ItemServiceError } from '../item-service';
import type { PermissionService } from '../permission-service';
import { SchemaService } from '../schema-service';

/**
 * Resource bounds of field co-editing (#854 security hardening), on REAL
 * PostgreSQL: the pending op-log cannot grow without bound when checkpoints
 * fail, a document that cannot be projected is refused before it is stored,
 * a failing checkpoint is reported instead of swallowed, a stuck document can
 * be reset, and a read does not create rows. Positive controls check that
 * normal editing (several editors, checkpoints, a healing edit) still works.
 */

const SITE = 'site_854_limits';
const POSTS = 'posts';
const ALICE = 'usr_854_lim_alice';
const BOB = 'usr_854_lim_bob';
/** Larger than every cap the old and new code could have. */
const FLOOD = 520;

const para = (text: string): RichTextDocument => ({
  type: 'doc',
  version: 1,
  content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
});

function permissions(opts: { noUpdate?: boolean; admin?: boolean } = {}): PermissionService {
  return {
    canAccess: async (_collection: string, action: string) =>
      action === 'update' && opts.noUpdate ? null : { fields: ['*'], rule: null, presets: {}, validation: {}, sources: [] },
    whereFor: () => undefined,
    bundle: async () => ({ admin: opts.admin ?? false }),
  } as unknown as PermissionService;
}

/** An item write path whose validation refuses any body containing `BAD` (a site validation rule). */
function rejectingItems(tx: Database, userId: string): ItemService {
  const real = new ItemService({ db: tx, siteId: SITE, userId });
  const patch = real.patch.bind(real);
  real.patch = (async (...args: Parameters<ItemService['patch']>) => {
    if (JSON.stringify(args[2]).includes('BAD')) throw new ItemServiceError('VALIDATION_FAILED', 'Body must not contain BAD.', 400);
    return patch(...args);
  }) as ItemService['patch'];
  return real;
}

it('EMPTY_UPDATE is the encoding of an empty Yjs update', () => {
  expect(Array.from(EMPTY_UPDATE)).toEqual(Array.from(Y.encodeStateAsUpdate(new Y.Doc())));
});

describe.skipIf(!hasDbIntegrationUrl)('#854 co-editing resource bounds — DB integration', () => {
  let db: Database;
  let itemId = '';

  let compactionAllowed = true;
  const service = (
    userId: string,
    opts: { perms?: PermissionService; rejecting?: boolean; now?: () => number } = {},
  ) =>
    new CoEditService({
      mayCompact: async () => compactionAllowed,
      db,
      siteId: SITE,
      userId,
      permissions: opts.perms ?? permissions(),
      schema: new SchemaService({ db, siteId: SITE }),
      itemsFor: (tx) => (opts.rejecting ? rejectingItems(tx, userId) : new ItemService({ db: tx, siteId: SITE, userId })),
      versionsFor: (tx) =>
        new ContentVersionService({ db: tx, siteId: SITE, userId, items: new ItemService({ db: tx, siteId: SITE, userId }) }),
      ...(opts.now ? { now: opts.now } : {}),
    });

  const key = (): CoEditDocKey => ({ collection: POSTS, itemId, field: 'body', version: null, locale: null });

  /** A client replica that edits the first paragraph's text. */
  async function replica(svc: CoEditService, gc = true) {
    const snapshot = await svc.open(key());
    const doc = new Y.Doc({ gc });
    Y.applyUpdate(doc, snapshot.state);
    let seq = 0;
    const textNode = () => (doc.getXmlFragment(COEDIT_FRAGMENT).toArray()[0] as Y.XmlElement).toArray()[0] as Y.XmlText;
    /** Run `edit` and send what it produced. */
    const edit = async (fn: (text: Y.XmlText) => void, as = svc) => {
      const sv = Y.encodeStateVector(doc);
      fn(textNode());
      const update = Y.encodeStateAsUpdate(doc, sv);
      return as.apply(key(), { generation: snapshot.generation, updateId: `${doc.clientID}-${seq++}`, update });
    };
    return { doc, generation: snapshot.generation, edit, textNode };
  }

  const pendingRows = async () => (await db.select().from(coeditUpdates).where(eq(coeditUpdates.siteId, SITE))).length;
  const pendingBytes = async () =>
    (await db.select().from(coeditUpdates).where(eq(coeditUpdates.siteId, SITE))).reduce((n, r) => n + r.update.byteLength, 0);
  const storedBody = async () => {
    const [row] = await db.select({ data: items.data }).from(items).where(eq(items.id, itemId));
    return (row!.data as Record<string, unknown>).body as RichTextDocument;
  };

  beforeAll(async () => {
    db = await connectDbIntegration('coedit-limits');
  });

  afterAll(async () => {
    if (!db) return;
    await db.delete(sites).where(eq(sites.id, SITE)).catch(() => undefined);
    await db.delete(users).where(sql`${users.id} in (${ALICE}, ${BOB})`).catch(() => undefined);
  });

  beforeEach(async () => {
    compactionAllowed = true;
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.delete(users).where(sql`${users.id} in (${ALICE}, ${BOB})`);
    await db.insert(users).values([
      { id: ALICE, email: 'alice@854lim.test', status: 'active' },
      { id: BOB, email: 'bob@854lim.test', status: 'active' },
    ]);
    await db.insert(sites).values({
      organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`,
      id: SITE,
      name: SITE,
    });
    const [coll] = await db.insert(collections).values({ siteId: SITE, name: POSTS, label: 'Posts' }).returning({ id: collections.id });
    await db.insert(fields).values([
      { siteId: SITE, collectionId: coll!.id, name: 'body', type: 'richtext', interface: 'richtext' },
    ]);
    const created = (await new ItemService({ db, siteId: SITE, userId: ALICE }).create(POSTS, {
      data: { body: para('hello') },
    })) as { id: string };
    itemId = created.id;
  });

  // ── Finding 1 (depth sub-item): un-projectable documents ───────────────

  it('refuses an update nested past the depth limit before storing it, and the document still checkpoints', async () => {
    const svc = service(ALICE);
    const a = await replica(svc);
    const sv = Y.encodeStateVector(a.doc);
    const fragment = a.doc.getXmlFragment(COEDIT_FRAGMENT);
    fragment.insert(1, [new Y.XmlElement('blockquote')]);
    let el = fragment.get(1) as Y.XmlElement;
    for (let i = 0; i < 2000; i++) {
      el.insert(0, [new Y.XmlElement('blockquote')]);
      el = el.get(0) as Y.XmlElement;
    }
    const deep = Y.encodeStateAsUpdate(a.doc, sv);
    expect(deep.byteLength).toBeLessThan(256 * 1024); // within the per-update size limit
    // The projection itself overflows the stack on this document.
    expect(() => yDocToRichText(a.doc)).toThrow(RangeError);

    await expect(svc.apply(key(), { generation: 1, updateId: 'deep', update: deep })).rejects.toMatchObject({
      code: 'INVALID_UPDATE',
      status: 400,
    });
    expect(await pendingRows()).toBe(0);

    // Positive control: a normal edit is stored and checkpoints.
    const b = await replica(service(BOB));
    await b.edit((t) => t.insert(5, '!'));
    expect(await service(BOB).checkpoint(key())).toMatchObject({ status: 'checkpointed' });
    expect(await storedBody()).toEqual(para('hello!'));
  });

  it('refuses an update that adds more nodes than the node limit', async () => {
    const svc = service(ALICE);
    const a = await replica(svc);
    const fragment = a.doc.getXmlFragment(COEDIT_FRAGMENT);
    const batch = (id: string) => {
      const sv = Y.encodeStateVector(a.doc);
      a.doc.transact(() => {
        for (let i = 0; i < 5_500; i++) {
          const p = new Y.XmlElement('paragraph');
          p.insert(0, [new Y.XmlText('x')]);
          fragment.insert(fragment.length, [p]);
        }
      });
      const update = Y.encodeStateAsUpdate(a.doc, sv);
      expect(update.byteLength).toBeLessThan(256 * 1024);
      return svc.apply(key(), { generation: 1, updateId: id, update });
    };
    // The limit is on the whole document: the first half fits, the second does not.
    await expect(batch('wide-1')).resolves.toMatchObject({ status: 'accepted' });
    await expect(batch('wide-2')).rejects.toMatchObject({ code: 'INVALID_UPDATE' });
    expect(await pendingRows()).toBe(1);
  });

  // ── Finding 1: hard caps while checkpoints fail ─────────────────────────

  /** Fold a replica back in step after its document moved to a new generation (compaction). */
  async function rejoin(r: Awaited<ReturnType<typeof replica>>, svc: CoEditService) {
    return replica(svc).then((fresh) => Object.assign(r, fresh));
  }

  it('at the count cap with a failing checkpoint the document is compacted, not frozen, and the failure is reported', async () => {
    const svc = service(ALICE, { rejecting: true });
    const a = await replica(svc);
    await a.edit((t) => t.insert(0, 'BAD '));
    let reported: unknown = null;
    let maxPending = 0;
    for (let i = 0; i < FLOOD; i++) {
      const outcome = await a.edit((t) => t.insert(t.length, 'x')).catch(async (err: { code?: string }) => {
        if (err.code !== 'GENERATION_CHANGED') throw err;
        await rejoin(a, svc);
        return a.edit((t) => t.insert(t.length, 'x'));
      });
      reported ??= (outcome as { checkpointError?: unknown }).checkpointError ?? null;
      maxPending = Math.max(maxPending, await pendingRows());
    }
    expect(reported).toMatchObject({ code: 'VALIDATION' });
    expect(maxPending).toBeLessThanOrEqual(300);
    // Nothing reached the item, and nothing typed is lost.
    expect(await storedBody()).toEqual(para('hello'));
    const view = new Y.Doc();
    Y.applyUpdate(view, (await svc.open(key())).state);
    expect(yDocToRichText(view)).toEqual(para('BAD hello' + 'x'.repeat(FLOOD)));
  }, 120_000);

  it('at the byte cap with a failing checkpoint the document is compacted; the item gets everything once it accepts', async () => {
    const svc = service(ALICE, { rejecting: true });
    const a = await replica(svc);
    await a.edit((t) => t.insert(0, 'BAD '));
    const chunk = 'y'.repeat(200 * 1024);
    for (let i = 0; i < 5; i++) await a.edit((t) => t.insert(t.length, chunk));
    // Bob's update is the one that reaches the cap.
    const b = await replica(service(BOB, { rejecting: true }));
    const outcome = await b.edit((t) => t.insert(t.length, chunk));
    expect(outcome).toMatchObject({
      status: 'accepted',
      checkpointError: { code: 'VALIDATION', contributors: [ALICE, BOB] },
    });
    expect(await pendingBytes()).toBeLessThanOrEqual(1024 * 1024);
    // Once the item accepts again, one checkpoint stores it and names both.
    const c = await replica(service(BOB));
    await c.edit((t) => t.delete(0, 4));
    expect(await service(BOB).checkpoint(key())).toMatchObject({ status: 'checkpointed' });
    expect(await storedBody()).toEqual(para('hello' + chunk.repeat(6)));
    const revs = await db.select().from(revisions).where(eq(revisions.itemId, itemId));
    const latest = revs.sort((x, y) => +x.createdAt - +y.createdAt).at(-1)!;
    expect(latest.contributors).toEqual(expect.arrayContaining([ALICE, BOB]));
  }, 120_000);

  it('a document filled with history while the checkpoint fails stays usable for another non-admin editor, and no text is lost', async () => {
    const svc = service(ALICE, { rejecting: true });
    const a = await replica(svc);
    await a.edit((t) => t.insert(0, 'BAD keep '));
    // The cheapest fills: one client inserting and deleting thousands of
    // characters, including JSON-escaped ones whose JSON is larger than their Yjs encoding.
    for (let i = 0; i < 30; i++) {
      const fill = (t: Y.XmlText) => {
        const n = 8_000;
        t.doc!.clientID = 4_000_000 + i; // one client per update, a new one each time (a reload)
        t.doc!.transact(() => {
          for (let k = 0; k < n; k++) t.insert(0, i % 2 ? '"' : 'z');
        });
        t.doc!.transact(() => t.delete(0, n));
      };
      await a.edit(fill).catch(async (err: { code?: string }) => {
        if (err.code !== 'GENERATION_CHANGED') throw err;
        await rejoin(a, svc);
        return a.edit(fill);
      });
    }
    const [row] = await db.select().from(coeditDocuments).where(eq(coeditDocuments.siteId, SITE));
    expect(row!.state.byteLength).toBeLessThanOrEqual(2 * 1024 * 1024);
    const b = await replica(service(BOB, { rejecting: true }));
    await expect(b.edit((t) => t.insert(t.length, ' bob'))).resolves.toMatchObject({ status: 'accepted' });
    const view = new Y.Doc();
    Y.applyUpdate(view, (await service(BOB).open(key())).state);
    expect(yDocToRichText(view)).toEqual(para('BAD keep hello bob'));
  }, 180_000);

  it('an overdue, failing checkpoint does not block the other editors: it is reported, and the caps still hold', async () => {
    let clock = Date.now();
    const now = () => clock;
    const a = await replica(service(ALICE, { rejecting: true, now }));
    expect(await a.edit((t) => t.insert(0, 'BAD '))).toMatchObject({ status: 'accepted', checkpointed: false });
    clock += 70_000; // every checkpoint since failed
    const b = await replica(service(BOB, { rejecting: true, now }));
    const outcome = await b.edit((t) => t.insert(t.length, '?'));
    expect(outcome).toMatchObject({ status: 'accepted', checkpointed: false, checkpointError: { code: 'VALIDATION' } });
    expect(await pendingRows()).toBe(2);
    // The edit that fixes it is folded in by the checkpoint it triggers.
    expect(await b.edit((t) => t.delete(0, 4))).toMatchObject({ status: 'accepted', checkpointed: true });
    expect(await pendingRows()).toBe(0);
    expect(await storedBody()).toEqual(para('hello?'));
  });

  it('a stuck document can be reset to its last checkpoint by an editor; not while it is healthy', async () => {
    let clock = Date.now();
    const now = () => clock;
    const alice = service(ALICE, { rejecting: true, now });
    const a = await replica(alice);
    await a.edit((t) => t.insert(0, 'BAD '));

    // Healthy (not overdue, under the caps): only an admin may discard pending edits.
    await expect(service(BOB, { now }).reset(key())).rejects.toMatchObject({ code: 'RESET_NOT_ALLOWED', status: 409 });
    await expect(service(BOB, { now, perms: permissions({ noUpdate: true }) }).reset(key())).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });

    clock += 70_000;
    // Stuck, but the pending work is Alice's: Bob may not discard it …
    await expect(service(BOB, { now }).reset(key())).rejects.toMatchObject({ code: 'RESET_NOT_ALLOWED', status: 409 });
    expect(await pendingRows()).toBe(1);
    // … its author may, and the discard is recorded.
    const result = await service(ALICE, { now }).reset(key());
    expect(result).toMatchObject({ status: 'reset', generation: 2, discarded: 1 });
    const [audit] = await db.select().from(activity).where(eq(activity.siteId, SITE)).then((rows) => rows.filter((r) => r.action === 'coedit.reset'));
    expect(audit).toMatchObject({ userId: ALICE, collection: POSTS, itemId });
    expect(audit!.payload).toMatchObject({ field: 'body', discarded: 1, authors: [ALICE], generation: 2 });
    expect(await pendingRows()).toBe(0);
    expect(await storedBody()).toEqual(para('hello'));
    // Editing continues on the new generation.
    const b = await replica(service(BOB, { now }));
    expect(b.generation).toBe(2);
    await b.edit((t) => t.insert(5, '.'));
    expect(await service(BOB, { now }).checkpoint(key())).toMatchObject({ status: 'checkpointed' });
    expect(await storedBody()).toEqual(para('hello.'));
  });

  it('an admin may reset a healthy document', async () => {
    const a = await replica(service(ALICE));
    await a.edit((t) => t.insert(0, 'x'));
    expect(await service(BOB, { perms: permissions({ admin: true }) }).reset(key())).toMatchObject({ status: 'reset', discarded: 1 });
    const rows = (await db.select().from(activity).where(eq(activity.siteId, SITE))).filter((r) => r.action === 'coedit.reset');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ userId: BOB, payload: expect.objectContaining({ authors: [ALICE], admin: true }) });
  });

  // ── Review 2, item 4: validation before storing; attribution ───────────

  // ── Review 3, B1: transient states are not refused per update ──────────

  it('a required field can be cleared and retyped (the empty state is never refused per update)', async () => {
    await db.update(fields).set({ required: true }).where(eq(fields.siteId, SITE));
    const a = await replica(service(ALICE));
    // Select all, delete: the projection is empty for a moment.
    const fragment = a.doc.getXmlFragment(COEDIT_FRAGMENT);
    const sv = Y.encodeStateVector(a.doc);
    fragment.delete(0, fragment.length);
    await expect(
      service(ALICE).apply(key(), { generation: a.generation, updateId: 'clear', update: Y.encodeStateAsUpdate(a.doc, sv) }),
    ).resolves.toMatchObject({ status: 'accepted' });
    const sv2 = Y.encodeStateVector(a.doc);
    const p = new Y.XmlElement('paragraph');
    p.insert(0, [new Y.XmlText('retyped')]);
    fragment.insert(0, [p]);
    await expect(
      service(ALICE).apply(key(), { generation: a.generation, updateId: 'retype', update: Y.encodeStateAsUpdate(a.doc, sv2) }),
    ).resolves.toMatchObject({ status: 'accepted' });
    expect(await service(ALICE).checkpoint(key())).toMatchObject({ status: 'checkpointed' });
    expect(await storedBody()).toEqual(para('retyped'));
  });

  it('a stored value that already breaks a rule can be repaired step by step', async () => {
    const a = await replica(service(ALICE));
    await a.edit((t) => t.insert(5, ' world, long'));
    await service(ALICE).checkpoint(key());
    // The rule is tightened afterwards.
    await db.update(fields).set({ options: { maxLength: 8 } }).where(eq(fields.siteId, SITE));
    // Each step is still too long, but none is refused …
    for (let i = 0; i < 3; i++) {
      await expect(a.edit((t) => t.delete(t.length - 2, 2))).resolves.toMatchObject({ status: 'accepted' });
    }
    // … and once it fits, the checkpoint stores it.
    await a.edit((t) => t.delete(5, t.length - 5));
    expect(await service(ALICE).checkpoint(key())).toMatchObject({ status: 'checkpointed' });
    expect(await storedBody()).toEqual(para('hello'));
  });

  /** Store `body` directly (as an older rule allowed it) and set the field's options. */
  async function storeWithOptions(body: RichTextDocument, options: Record<string, unknown>) {
    await db.update(items).set({ data: { body } }).where(eq(items.id, itemId));
    await db.update(fields).set({ options }).where(eq(fields.siteId, SITE));
  }

  // ── Review 5, item 3: option rules belong to the checkpoint only ────────

  it('edits inside a legacy violation are accepted: Enter, typing, un-bolding part of a disallowed bold run', async () => {
    await storeWithOptions(
      { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'legacy bold', marks: ['bold'] }] }] } as RichTextDocument,
      { marks: ['italic'] },
    );
    const a = await replica(service(ALICE));
    // Typing an unmarked character inside the run (splits it).
    await expect(a.edit((t) => t.insert(3, 'x', {}))).resolves.toMatchObject({ status: 'accepted' });
    // Un-bolding part of it.
    await expect(a.edit((t) => t.format(0, 2, { bold: null }))).resolves.toMatchObject({ status: 'accepted' });
    // Enter: a new paragraph carrying the rest of the bold run.
    await expect(
      a.edit(() => {
        const fragment = a.doc.getXmlFragment(COEDIT_FRAGMENT);
        const p = new Y.XmlElement('paragraph');
        p.insert(0, [new Y.XmlText('tail')]);
        fragment.insert(fragment.length, [p]);
        (p.get(0) as Y.XmlText).format(0, 4, { bold: {} });
      }),
    ).resolves.toMatchObject({ status: 'accepted' });
  });

  it('a new disallowed block is accepted by the update; the checkpoint refuses and says why; nothing is lost; the fix is stored', async () => {
    await db.update(fields).set({ options: { blocks: ['heading'] } }).where(eq(fields.siteId, SITE));
    const a = await replica(service(ALICE));
    await expect(
      a.edit(() => {
        const fragment = a.doc.getXmlFragment(COEDIT_FRAGMENT);
        const quote = new Y.XmlElement('blockquote');
        const p = new Y.XmlElement('paragraph');
        p.insert(0, [new Y.XmlText('quoted')]);
        quote.insert(0, [p]);
        fragment.insert(fragment.length, [quote]);
      }),
    ).resolves.toMatchObject({ status: 'accepted', itemBehind: true });
    await expect(service(ALICE).checkpoint(key())).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });
    expect(await storedBody()).toEqual(para('hello'));
    // The author's state says why, and the text is still there.
    const view = new Y.Doc();
    Y.applyUpdate(view, (await service(ALICE).open(key())).state);
    expect(JSON.stringify(yDocToRichText(view))).toContain('quoted');
    // Remove the block: the next checkpoint stores the rest.
    await a.edit(() => a.doc.getXmlFragment(COEDIT_FRAGMENT).delete(1, 1));
    expect(await service(ALICE).checkpoint(key())).toMatchObject({ status: 'checkpointed' });
    expect(await storedBody()).toEqual(para('hello'));
  });

  // ── Review 5, item 2: whether the item is behind comes from the server ──

  it('every update outcome says whether the item is behind the co-edited content', async () => {
    const a = await replica(service(ALICE));
    expect(await a.edit((t) => t.insert(5, '!'))).toMatchObject({ itemBehind: true, checkpointed: false });
    expect(await service(ALICE).checkpoint(key())).toMatchObject({ status: 'checkpointed' });
    const state = await service(ALICE).open(key());
    expect(state.pending.updates).toBe(0);
  });

  it('a compaction while the item refuses reports the failure and that the item is behind; /state keeps saying so', async () => {
    const a = await replica(service(ALICE, { rejecting: true }));
    await a.edit((t) => t.insert(0, 'BAD '));
    const chunk = 'y'.repeat(200 * 1024);
    for (let i = 0; i < 5; i++) await a.edit((t) => t.insert(t.length, chunk));
    const outcome = await a.edit((t) => t.insert(t.length, chunk));
    expect(outcome).toMatchObject({ status: 'accepted', itemBehind: true, checkpointError: { code: 'VALIDATION' } });
    expect((await service(BOB).open(key())).pending.updates).toBeGreaterThan(0);
  });

  // ── Review 2, item 3: a document cannot be filled up and locked ────────

  /** `count` one-character items, each from its own client, inserted then deleted (they never merge). */
  function bloat(doc: Y.Doc, count: number, firstClient: number): void {
    const text = (doc.getXmlFragment(COEDIT_FRAGMENT).toArray()[0] as Y.XmlElement).toArray()[0] as Y.XmlText;
    const own = doc.clientID;
    for (let i = 0; i < count; i++) {
      doc.clientID = firstClient + i;
      text.insert(0, 'z');
    }
    doc.clientID = own;
    text.delete(0, count);
  }

  it('refuses an update carrying many clients’ items, so one editor cannot fill the document', async () => {
    const svc = service(ALICE);
    const snapshot = await svc.open(key());
    const base = new Y.Doc();
    Y.applyUpdate(base, snapshot.state);
    let rejected: unknown = null;
    for (let i = 0; i < 40 && !rejected; i++) {
      const sv = Y.encodeStateVector(base);
      bloat(base, 4_000, 1_000_000 + i * 10_000);
      const bomb = Y.encodeStateAsUpdate(base, sv);
      try {
        await svc.apply(key(), { generation: snapshot.generation, updateId: `bomb-${i}`, update: bomb });
      } catch (err) {
        rejected = err;
      }
    }
    expect(rejected).toMatchObject({ code: 'INVALID_UPDATE' });
    // Everyone else can still type.
    const b = await replica(service(BOB));
    await expect(b.edit((t) => t.insert(0, 'ok '))).resolves.toMatchObject({ status: 'accepted' });
  }, 180_000);

  it('a checkpoint compacts a state far larger than its content (new generation), and editing continues', async () => {
    const a = await replica(service(ALICE));
    await a.edit((t) => t.insert(5, '!'));
    await service(ALICE).checkpoint(key());
    // A bloated stored state (tombstones from many clients), as an older server could have kept.
    const bloated = new Y.Doc();
    Y.applyUpdate(bloated, a.doc ? Y.encodeStateAsUpdate(a.doc) : new Uint8Array());
    bloat(bloated, 5_000, 5_000_000);
    const state = Y.encodeStateAsUpdate(bloated);
    expect(state.byteLength).toBeGreaterThan(64 * 1024);
    await db.update(coeditDocuments).set({ state }).where(eq(coeditDocuments.siteId, SITE));

    const b = await replica(service(BOB));
    await b.edit((t) => t.insert(0, '>'));
    const result = await service(BOB).checkpoint(key());
    expect(result).toMatchObject({ status: 'checkpointed', generation: 2 });
    expect(await storedBody()).toEqual(para('>hello!'));
    const [row] = await db.select().from(coeditDocuments).where(eq(coeditDocuments.siteId, SITE));
    expect(row!.state.byteLength).toBeLessThan(4 * 1024);
    const c = await replica(service(ALICE));
    expect(c.generation).toBe(2);
    await expect(c.edit((t) => t.insert(0, '#'))).resolves.toMatchObject({ status: 'accepted' });
  });

  it('a document at its size limit refuses growth but still accepts an update that shrinks it', async () => {
    const a = await replica(service(ALICE));
    // Three UTF-8 bytes per character: the size limit is reached well below the field's character limit.
    const chunk = '€'.repeat(80_000);
    let full: unknown = null;
    for (let i = 0; i < 12 && !full; i++) {
      try {
        await a.edit((t) => t.insert(t.length, chunk));
      } catch (err) {
        full = err;
        const t = a.textNode();
        t.delete(t.length - chunk.length, chunk.length);
      }
    }
    expect(full).toMatchObject({ code: 'TOO_LARGE', status: 413 });
    // Delete one chunk and add a little in the same update: smaller than before, still over nothing.
    await expect(
      a.edit((t) => {
        t.delete(0, chunk.length);
        t.insert(0, 'room again');
      }),
    ).resolves.toMatchObject({ status: 'accepted' });
  }, 120_000);

  /** One client prepending `count` characters and deleting them: history the content never shows. */
  function historyOnly(t: Y.XmlText, count: number): void {
    const doc = t.doc!;
    // Yjs picks a random client id and encodes a small one in fewer bytes: below
    // 2^28 (1 run in 16) 210 000 entries lose 210 KB and stay under the limit.
    const own = doc.clientID;
    doc.clientID = 4_000_000_000;
    doc.transact(() => {
      for (let i = 0; i < count; i++) t.insert(0, 'z');
    });
    doc.transact(() => t.delete(0, count));
    doc.clientID = own;
  }

  it('an update growing a document full of history past its limit is accepted through a compaction', async () => {
    const a = await replica(service(ALICE));
    await a.edit((t) => t.insert(5, ' kept'));
    // 1.9 MB of history on top of a few bytes of content.
    const heavy = new Y.Doc();
    Y.applyUpdate(heavy, Y.encodeStateAsUpdate(a.doc));
    const ht = (heavy.getXmlFragment(COEDIT_FRAGMENT).toArray()[0] as Y.XmlElement).toArray()[0] as Y.XmlText;
    historyOnly(ht, 210_000);
    await db.update(coeditDocuments).set({ state: Y.encodeStateAsUpdate(heavy) }).where(eq(coeditDocuments.siteId, SITE));
    const b = await replica(service(BOB, { rejecting: true }));
    const big = 'b'.repeat(200 * 1024);
    await expect(b.edit((t) => t.insert(t.length, big))).resolves.toMatchObject({ status: 'accepted', generation: 2 });
    const view = new Y.Doc();
    Y.applyUpdate(view, (await service(BOB).open(key())).state);
    expect(yDocToRichText(view)).toEqual(para('hello kept' + big));
  }, 120_000);

  it('compaction by ratio happens only when the compaction gate allows it', async () => {
    const a = await replica(service(ALICE));
    await a.edit((t) => t.insert(5, '!'));
    await service(ALICE).checkpoint(key());
    const bloated = new Y.Doc();
    Y.applyUpdate(bloated, Y.encodeStateAsUpdate(a.doc));
    bloat(bloated, 5_000, 5_000_000);
    await db.update(coeditDocuments).set({ state: Y.encodeStateAsUpdate(bloated) }).where(eq(coeditDocuments.siteId, SITE));

    compactionAllowed = false;
    const b = await replica(service(BOB));
    await b.edit((t) => t.insert(0, '>'));
    expect(await service(BOB).checkpoint(key())).toMatchObject({ status: 'checkpointed', generation: 1 });
    compactionAllowed = true;
    await b.edit((t) => t.insert(0, '>'));
    expect(await service(BOB).checkpoint(key())).toMatchObject({ status: 'checkpointed', generation: 2 });
  });

  it('a state close to the size limit is compacted whatever the ratio, so a large document cannot be locked', async () => {
    const a = await replica(service(ALICE));
    // Real content: about 400 KB.
    for (let i = 0; i < 2; i++) await a.edit((t) => t.insert(t.length, 'c'.repeat(200 * 1024)));
    await service(ALICE).checkpoint(key());
    // Plus 1.2 MB of history (an older server, or many small additions): over 75 % of the limit, under 8x the content.
    const heavy = new Y.Doc();
    Y.applyUpdate(heavy, Y.encodeStateAsUpdate(a.doc));
    const t = (heavy.getXmlFragment(COEDIT_FRAGMENT).toArray()[0] as Y.XmlElement).toArray()[0] as Y.XmlText;
    historyOnly(t, 140_000);
    const state = Y.encodeStateAsUpdate(heavy);
    expect(state.byteLength).toBeGreaterThan(1.5 * 1024 * 1024);
    await db.update(coeditDocuments).set({ state }).where(eq(coeditDocuments.siteId, SITE));

    compactionAllowed = false; // the rate gate does not apply near the limit
    const b = await replica(service(BOB));
    await b.edit((x) => x.insert(0, '>'));
    expect(await service(BOB).checkpoint(key())).toMatchObject({ status: 'checkpointed', generation: 2 });
    const [row] = await db.select().from(coeditDocuments).where(eq(coeditDocuments.siteId, SITE));
    expect(row!.state.byteLength).toBeLessThan(600 * 1024);
  }, 120_000);

  it('a checkpoint that folds in an incoming update checks that update like apply does (F6)', async () => {
    const a = await replica(service(ALICE));
    const sv = Y.encodeStateVector(a.doc);
    bloat(a.doc, 50, 7_000_000);
    await expect(
      service(ALICE).checkpoint(key(), { generation: a.generation, updateId: 'via-include', update: Y.encodeStateAsUpdate(a.doc, sv) }),
    ).rejects.toMatchObject({ code: 'INVALID_UPDATE' });
    expect(await pendingRows()).toBe(0);
  });

  // ── Review 2, item 2: no spurious generation bumps under concurrency ────

  it('reads and checkpoints racing each other never start a new generation or lose pending work', async () => {
    const reader = service(BOB, { perms: permissions({ noUpdate: true }) });
    const a = await replica(service(ALICE));
    let expected = 'hello';
    for (let i = 0; i < 25; i++) {
      await a.edit((t) => t.insert(t.length, String(i % 10)));
      expected += String(i % 10);
      const results = await Promise.all([
        service(ALICE).checkpoint(key()),
        reader.open(key()),
        service(BOB).open(key()),
        reader.open(key()),
      ]);
      for (const r of results) expect(r.generation).toBe(1);
    }
    await service(ALICE).checkpoint(key());
    expect(await storedBody()).toEqual(para(expected));
  });


  // ── Finding 2: an idle document with old pending updates ───────────────

  it('an editor opening an idle document with overdue pending updates checkpoints them first', async () => {
    let clock = Date.now();
    const now = () => clock;
    const a = await replica(service(ALICE, { now }));
    await a.edit((t) => t.insert(5, ' idle'));
    expect(await storedBody()).toEqual(para('hello'));
    clock += 70_000;
    // A reader does not write …
    await service(BOB, { now, perms: permissions({ noUpdate: true }) }).open(key());
    expect(await storedBody()).toEqual(para('hello'));
    // … an editor joining folds the pending work into the item.
    await service(BOB, { now }).open(key());
    expect(await storedBody()).toEqual(para('hello idle'));
    expect(await pendingRows()).toBe(0);
  });

  // ── Finding 6: a read creates no rows ───────────────────────────────────

  it('a reader opening a document creates no row and reloads once an editor created it', async () => {
    const reader = service(BOB, { perms: permissions({ noUpdate: true }) });
    const seen = await reader.open(key());
    expect(seen).toMatchObject({ generation: 0, canEdit: false });
    for (let i = 0; i < 3; i++) await reader.open(key());
    expect(await db.select().from(coeditDocuments).where(eq(coeditDocuments.siteId, SITE))).toHaveLength(0);
    const viewer = new Y.Doc();
    Y.applyUpdate(viewer, seen.state);
    expect(yDocToRichText(viewer)).toEqual(para('hello'));

    // An editor's join creates the document (generation 1) …
    const a = await replica(service(ALICE));
    expect(a.generation).toBe(1);
    await a.edit((t) => t.insert(5, ' there'));
    expect(await db.select().from(coeditDocuments).where(eq(coeditDocuments.siteId, SITE))).toHaveLength(1);
    // … so the reader sees a new generation and loads it whole.
    const after = await reader.open(key());
    expect(after.generation).toBe(1);
    const fresh = new Y.Doc();
    Y.applyUpdate(fresh, after.state);
    expect(yDocToRichText(fresh)).toEqual(para('hello there'));
  });

  it('a reader on the unstored seed that renews (state vector) gets nothing new while the value is unchanged', async () => {
    const reader = service(BOB, { perms: permissions({ noUpdate: true }) });
    const first = await reader.open(key());
    const viewer = new Y.Doc();
    Y.applyUpdate(viewer, first.state);
    for (let i = 0; i < 3; i++) {
      // Grant renewal / reconnect: the provider asks for what it is missing.
      const renewed = await reader.open(key(), Y.encodeStateVector(viewer));
      expect(renewed.generation).toBe(0);
      Y.applyUpdate(viewer, renewed.diff!);
    }
    expect(yDocToRichText(viewer)).toEqual(para('hello'));
    // The seed is the same bytes every time for the same value.
    expect(Buffer.from((await reader.open(key())).state).equals(Buffer.from(first.state))).toBe(true);
  });

  it('an unstored seed of another value never extends a reader’s old seed', async () => {
    const reader = service(BOB, { perms: permissions({ noUpdate: true }) });
    const first = await reader.open(key());
    // An outside write while nobody edits the field (still no row).
    await new ItemService({ db, siteId: SITE, userId: ALICE }).patch(POSTS, itemId, { data: { body: para('replaced') } });
    const second = await reader.open(key());
    expect(second.generation).toBe(0);
    // Different value → different seed client: the state vectors do not overlap.
    const a = new Y.Doc();
    Y.applyUpdate(a, first.state);
    const b = new Y.Doc();
    Y.applyUpdate(b, second.state);
    expect([...Y.decodeStateVector(Y.encodeStateVector(a)).keys()]).not.toEqual([...Y.decodeStateVector(Y.encodeStateVector(b)).keys()]);
  });

  it('an outside write that drops unsaved updates is recorded in the activity log (F3)', async () => {
    const a = await replica(service(ALICE));
    await a.edit((t) => t.insert(0, 'unsaved '));
    await new ItemService({ db, siteId: SITE, userId: BOB }).patch(POSTS, itemId, { data: { body: para('outside') } });
    expect((await service(BOB).open(key())).generation).toBe(2);
    const rows = (await db.select().from(activity).where(eq(activity.siteId, SITE))).filter((r) => r.action === 'coedit.reseed');
    expect(rows).toHaveLength(1);
    // What was discarded: the updates, their size and whose they were.
    expect(rows[0]!.payload).toMatchObject({ field: 'body', discarded: 1, contributors: [ALICE], generation: 2 });
    expect((rows[0]!.payload as { discardedBytes: number }).discardedBytes).toBeGreaterThan(0);
  });

  // ── Positive control: normal collaborative editing is unaffected ───────

  it('two editors typing many small edits stay well inside the caps and checkpoint as usual', async () => {
    const a = await replica(service(ALICE));
    const b = await replica(service(BOB));
    for (let i = 0; i < 150; i++) {
      const outcome = await (i % 2 ? b : a).edit((t) => t.insert(t.length, String(i % 10)));
      expect(outcome.status).toBe('accepted');
    }
    // The count-based checkpoint ran on the way: pending stays below the soft threshold.
    expect(await pendingRows()).toBeLessThan(100);
    expect(await service(ALICE).checkpoint(key())).toMatchObject({ status: expect.stringMatching(/checkpointed|idle/) });
    expect(await pendingRows()).toBe(0);
  });
});

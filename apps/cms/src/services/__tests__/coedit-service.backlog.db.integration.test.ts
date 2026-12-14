import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import type { RichTextDocument } from '@lumibase/contracts/richtext';
import { coeditDocuments, coeditUpdates, collections, fields, items, sites, users, type Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';

/**
 * Size limits, recovery compaction and races of field co-editing (#854
 * backlog), on REAL PostgreSQL. The limits are shrunk (a mutable copy of
 * `COEDIT_LIMITS`) so each bound is reached with a few bytes; each test sets
 * the ones it needs.
 */

const limits = vi.hoisted(() => ({ current: {} as Record<string, number> }));
vi.mock('@lumibase/contracts/coedit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@lumibase/contracts/coedit')>();
  limits.current = { ...actual.COEDIT_LIMITS };
  return { ...actual, COEDIT_LIMITS: limits.current };
});

const { COEDIT_FRAGMENT, COEDIT_LIMITS, createCoEditDoc, yDocToRichText } = await import('@lumibase/contracts/coedit');
type CoEditDocKey = import('@lumibase/contracts/coedit').CoEditDocKey;
const { CoEditService } = await import('../coedit-service');
const { ContentVersionService } = await import('../content-version-service');
const { ItemService } = await import('../item-service');
const { SchemaService } = await import('../schema-service');
type PermissionService = import('../permission-service').PermissionService;

const SITE = 'site_854_backlog';
const POSTS = 'posts';
const ALICE = 'usr_854_bl_alice';
const BOB = 'usr_854_bl_bob';
const DEFAULTS = { ...COEDIT_LIMITS };

const doc = (...texts: string[]): RichTextDocument => ({
  type: 'doc',
  version: 1,
  content: texts.map((text) => ({ type: 'paragraph', content: [{ type: 'text', text }] })),
});

function permissions(onCall?: () => Promise<void>): PermissionService {
  return {
    canAccess: async () => {
      await onCall?.();
      return { fields: ['*'], rule: null, presets: {}, validation: {}, sources: [] };
    },
    whereFor: () => undefined,
    bundle: async () => ({ admin: false }),
  } as unknown as PermissionService;
}

describe.skipIf(!hasDbIntegrationUrl)('#854 co-editing backlog (limits, recovery, races) — DB integration', () => {
  let db: Database;
  let itemId = '';
  let recoverAllowed = true;
  let recoverCalls = 0;

  const service = (userId: string, perms = permissions()) =>
    new CoEditService({
      mayCompact: async () => false,
      mayRecover: async () => {
        recoverCalls += 1;
        return recoverAllowed ? { allowed: true } : { allowed: false, retryAfter: 42 };
      },
      db,
      siteId: SITE,
      userId,
      permissions: perms,
      schema: new SchemaService({ db, siteId: SITE }),
      itemsFor: (tx) => new ItemService({ db: tx, siteId: SITE, userId }),
      versionsFor: (tx) =>
        new ContentVersionService({ db: tx, siteId: SITE, userId, items: new ItemService({ db: tx, siteId: SITE, userId }) }),
    });
  const key = (): CoEditDocKey => ({ collection: POSTS, itemId, field: 'body', version: null, locale: null });

  /** A client replica of the document as `svc` sees it. */
  async function replica(svc: InstanceType<typeof CoEditService>) {
    const snapshot = await svc.open(key());
    const ydoc = createCoEditDoc();
    Y.applyUpdate(ydoc, snapshot.state);
    let seq = 0;
    const text = (i = 0) => (ydoc.getXmlFragment(COEDIT_FRAGMENT).get(i) as Y.XmlElement).get(0) as Y.XmlText;
    /** The update `fn` produces (not sent). */
    const make = (fn: () => void) => {
      const sv = Y.encodeStateVector(ydoc);
      fn();
      return { generation: snapshot.generation, updateId: `${ydoc.clientID}-${seq++}`, update: Y.encodeStateAsUpdate(ydoc, sv) };
    };
    /** History only: many clients each type a character and delete it (tombstones never merge). */
    const history = (clients: number) =>
      make(() => {
        const own = ydoc.clientID;
        for (let i = 0; i < clients; i++) {
          ydoc.clientID = 7_000_000 + seq * 10_000 + i;
          text().insert(0, 'x');
          text().delete(0, 1);
        }
        ydoc.clientID = own;
      });
    return { ydoc, snapshot, text, make, history };
  }

  const setBody = (value: RichTextDocument) => new ItemService({ db, siteId: SITE, userId: ALICE }).patch(POSTS, itemId, { data: { body: value } });
  const storedState = async () => (await db.select().from(coeditDocuments).where(eq(coeditDocuments.siteId, SITE)))[0];
  const pendingRows = async () => (await db.select().from(coeditUpdates).where(eq(coeditUpdates.siteId, SITE))).length;

  beforeAll(async () => {
    db = await connectDbIntegration('coedit-backlog');
  });

  afterAll(async () => {
    Object.assign(limits.current, DEFAULTS);
    if (!db) return;
    await db.delete(sites).where(eq(sites.id, SITE)).catch(() => undefined);
    await db.delete(users).where(sql`${users.id} in (${ALICE}, ${BOB})`).catch(() => undefined);
  });

  beforeEach(async () => {
    Object.assign(limits.current, DEFAULTS, { maxClientsPerUpdate: 100_000 });
    recoverAllowed = true;
    recoverCalls = 0;
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.delete(users).where(sql`${users.id} in (${ALICE}, ${BOB})`);
    await db.insert(users).values([
      { id: ALICE, email: 'alice@854bl.test', status: 'active' },
      { id: BOB, email: 'bob@854bl.test', status: 'active' },
    ]);
    await db.insert(sites).values({ organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id: SITE, name: SITE });
    const [coll] = await db.insert(collections).values({ siteId: SITE, name: POSTS, label: 'Posts' }).returning({ id: collections.id });
    await db.insert(fields).values({ siteId: SITE, collectionId: coll!.id, name: 'body', type: 'richtext', interface: 'richtext' });
    itemId = ((await new ItemService({ db, siteId: SITE, userId: ALICE }).create(POSTS, { data: { body: doc('hello') } })) as { id: string }).id;
  });

  // ── tooLarge: compare content, not history ─────────────────────────────

  it('accepts a delete from a stored value that is over the size limit by content alone, and refuses growth', async () => {
    await setBody(doc('a'.repeat(900)));
    limits.current.maxDocBytes = 600; // the stored content alone is larger
    const a = await replica(service(ALICE));
    // Positive control: growing it is refused.
    await expect(service(ALICE).apply(key(), a.make(() => a.text().insert(0, 'more')))).rejects.toMatchObject({ code: 'TOO_LARGE', status: 413 });
    const b = await replica(service(BOB));
    const outcome = await service(BOB).apply(key(), b.make(() => b.text().delete(0, 5)));
    expect(outcome).toMatchObject({ status: 'accepted' });
    expect(await service(BOB).checkpoint(key())).toMatchObject({ status: 'checkpointed' });
    const [item] = await db.select({ data: items.data }).from(items).where(eq(items.id, itemId));
    expect((item!.data as Record<string, unknown>).body).toEqual(doc('a'.repeat(895)));
  });

  // ── Structure limits: fall back instead of refusing every update ───────

  it('declines to co-edit a field whose stored value is over the structure limits, creating nothing', async () => {
    limits.current.maxNodes = 10;
    await setBody(doc(...Array.from({ length: 8 }, (_, i) => `p${i}`))); // 16 nodes
    await expect(service(ALICE).open(key())).rejects.toMatchObject({ code: 'NOT_COEDITABLE', status: 409 });
    expect(await storedState()).toBeUndefined();
    // Positive control: within the limits it co-edits.
    await setBody(doc('p0', 'p1'));
    expect((await service(ALICE).open(key())).generation).toBe(1);
  });

  it('answers NOT_COEDITABLE (not INVALID_UPDATE) when an outside write took an open document over the structure limits', async () => {
    limits.current.maxNodes = 10;
    const a = await replica(service(ALICE));
    const update = a.make(() => a.text().insert(0, 'x'));
    await setBody(doc(...Array.from({ length: 8 }, (_, i) => `p${i}`)));
    // The outside write is seen first (new generation), so retry on it.
    await expect(service(ALICE).apply(key(), update)).rejects.toMatchObject({ code: 'GENERATION_CHANGED' });
    await expect(service(ALICE).apply(key(), { ...update, generation: 2 })).rejects.toMatchObject({ code: 'NOT_COEDITABLE', status: 409 });
    await expect(service(ALICE).open(key())).rejects.toMatchObject({ code: 'NOT_COEDITABLE' });
  });

  // ── Race: TOO_LARGE between deciding to fold and folding ───────────────

  it('compacts instead of answering TOO_LARGE when another transaction grew the document while an update was being folded', async () => {
    limits.current.maxPendingUpdates = 1;
    limits.current.compactNearLimitFraction = 100; // no compaction by a checkpoint itself
    const bob = await replica(service(BOB));
    await service(BOB).apply(key(), bob.make(() => bob.text().insert(5, '!'))); // pending log now full
    const alice = await replica(service(ALICE));
    const mine = alice.make(() => alice.text().insert(0, 'Alice says: '));
    const heavy = bob.history(120);
    // Size the document so Bob's history fits, and Alice's text on top does not.
    const probe = createCoEditDoc();
    Y.applyUpdate(probe, Y.encodeStateAsUpdate(bob.ydoc));
    const withHeavy = Y.encodeStateAsUpdate(probe).byteLength;
    Y.applyUpdate(probe, mine.update);
    const withBoth = Y.encodeStateAsUpdate(probe).byteLength;
    limits.current.maxDocBytes = withHeavy + 4;
    expect(withBoth).toBeGreaterThan(limits.current.maxDocBytes);

    // Bob's update lands between Alice's fold decision and her checkpoint.
    let calls = 0;
    const racing = permissions(async () => {
      if (++calls === 3) await service(BOB).apply(key(), heavy);
    });
    const outcome = await service(ALICE, racing).apply(key(), mine);
    expect(calls).toBeGreaterThanOrEqual(3);
    expect(outcome).toMatchObject({ status: 'accepted', generation: 2, itemBehind: true });
    const state = (await storedState())!;
    const ydoc = createCoEditDoc();
    Y.applyUpdate(ydoc, state.state);
    expect(yDocToRichText(ydoc)).toEqual(doc('Alice says: hello!'));
  });

  // ── Recovery compaction is rate-limited ────────────────────────────────

  it('rate-limits recovery compaction: 429 with retryAfter, nothing stored, then accepted when allowed', async () => {
    const a = await replica(service(ALICE));
    const heavy = a.history(150);
    const probe = createCoEditDoc();
    Y.applyUpdate(probe, Y.encodeStateAsUpdate(a.ydoc));
    limits.current.maxDocBytes = Y.encodeStateAsUpdate(probe).byteLength - 8; // this update needs a compaction
    recoverAllowed = false;
    await expect(service(ALICE).apply(key(), heavy)).rejects.toMatchObject({ code: 'RATE_LIMITED', status: 429, retryAfter: 42 });
    expect(await pendingRows()).toBe(0);
    expect((await storedState())!.generation).toBe(1);
    recoverAllowed = true;
    expect(await service(ALICE).apply(key(), heavy)).toMatchObject({ status: 'accepted', generation: 2 });
    expect(recoverCalls).toBe(2);
  });

  // ── Compaction on the due-checkpoint path ──────────────────────────────

  it('returns the new generation when the due checkpoint compacted the document', async () => {
    limits.current.checkpointPendingUpdates = 1; // every update is due
    limits.current.compactNearLimitFraction = 0; // and every checkpoint that frees room compacts
    const a = await replica(service(ALICE));
    const outcome = await service(ALICE).apply(key(), a.history(40));
    expect(outcome).toMatchObject({ status: 'accepted', checkpointed: true });
    expect(outcome.generation).toBe((await storedState())!.generation);
    expect(outcome.generation).toBe(2);
  });
});

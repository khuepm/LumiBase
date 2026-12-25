import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { COEDIT_FRAGMENT, COEDIT_LIMITS, createCoEditDoc, yDocToRichText, type CoEditDocKey } from '@lumibase/contracts/coedit';
import type { RichTextDocument } from '@lumibase/contracts/richtext';
import {
  activity,
  coeditDocuments,
  coeditUpdates,
  collections,
  contentVersions,
  fields,
  items,
  sites,
  users,
  type Database,
} from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { COEDIT_IDLE_RETENTION_DAYS, sweepCoEditRetention } from '../coedit-retention';
import { CoEditService } from '../coedit-service';
import { ContentVersionService } from '../content-version-service';
import { ItemService } from '../item-service';
import type { PermissionService } from '../permission-service';
import { SchemaService } from '../schema-service';

/**
 * Retention of co-editing data (#854), on real PostgreSQL: idle documents
 * whose target is gone are removed, idle documents whose history outgrew
 * their content are re-seeded as a new generation, and nothing anyone typed
 * that can still be stored is ever dropped.
 */

const SITE = 'site_854_retention';
const POSTS = 'posts';
const ALICE = 'usr_854_ret_alice';
const DAY = 86_400_000;

const para = (text: string): RichTextDocument => ({
  type: 'doc',
  version: 1,
  content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
});

const permissions = {
  canAccess: async () => ({ fields: ['*'], rule: null, presets: {}, validation: {}, sources: [] }),
  whereFor: () => undefined,
  bundle: async () => ({ admin: false }),
} as unknown as PermissionService;

describe.skipIf(!hasDbIntegrationUrl)('#854 co-editing retention — DB integration', () => {
  let db: Database;
  let itemId = '';
  let collectionId = '';

  const service = () =>
    new CoEditService({
      mayCompact: async () => false,
      db,
      siteId: SITE,
      userId: ALICE,
      permissions,
      schema: new SchemaService({ db, siteId: SITE }),
      itemsFor: (tx) => new ItemService({ db: tx, siteId: SITE, userId: ALICE }),
      versionsFor: (tx) =>
        new ContentVersionService({ db: tx, siteId: SITE, userId: ALICE, items: new ItemService({ db: tx, siteId: SITE, userId: ALICE }) }),
    });
  const key = (over: Partial<CoEditDocKey> = {}): CoEditDocKey => ({ collection: POSTS, itemId, field: 'body', version: null, locale: null, ...over });

  const docRow = async (field = 'body') =>
    (await db.select().from(coeditDocuments).where(and(eq(coeditDocuments.siteId, SITE), eq(coeditDocuments.field, field))))[0];
  /** Make the document (and its pending updates) look untouched for `days`. */
  const age = async (days: number) => {
    await db.execute(sql`UPDATE lumibase_coedit_documents SET updated_at = now() - make_interval(days => ${days}) WHERE site_id = ${SITE}`);
    await db.execute(sql`UPDATE lumibase_coedit_updates SET created_at = now() - make_interval(days => ${days}) WHERE site_id = ${SITE}`);
  };
  /** Pad the stored state with tombstones of many clients (content unchanged). */
  const padHistory = async () => {
    const row = (await docRow())!;
    const doc = createCoEditDoc();
    Y.applyUpdate(doc, row.state);
    const text = (doc.getXmlFragment(COEDIT_FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlText;
    for (let i = 0; i < 4_500; i++) {
      // A new client each time: tombstones of different clients never merge.
      doc.clientID = 1_000_000 + i;
      text.insert(0, 'x');
      text.delete(0, 1);
    }
    const state = Y.encodeStateAsUpdate(doc);
    expect(state.byteLength).toBeGreaterThan(COEDIT_LIMITS.compactAboveBytes);
    await db.update(coeditDocuments).set({ state }).where(eq(coeditDocuments.id, row.id));
    return state.byteLength;
  };
  /** One acknowledged, not yet checkpointed edit by Alice (appends `suffix`). */
  const pendingEdit = async (suffix: string) => {
    const svc = service();
    const snap = await svc.open(key());
    const doc = createCoEditDoc();
    Y.applyUpdate(doc, snap.state);
    const sv = Y.encodeStateVector(doc);
    const text = (doc.getXmlFragment(COEDIT_FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlText;
    text.insert(text.length, suffix);
    await svc.apply(key(), { generation: snap.generation, updateId: `edit-${suffix}`, update: Y.encodeStateAsUpdate(doc, sv) });
  };
  const sweep = (now = new Date()) => sweepCoEditRetention({ db }, now);
  const pendingRows = async () => (await db.select().from(coeditUpdates).where(eq(coeditUpdates.siteId, SITE))).length;

  beforeAll(async () => {
    db = await connectDbIntegration('coedit-retention');
  });

  afterAll(async () => {
    if (!db) return;
    await db.delete(sites).where(eq(sites.id, SITE)).catch(() => undefined);
    await db.delete(users).where(eq(users.id, ALICE)).catch(() => undefined);
  });

  beforeEach(async () => {
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.insert(users).values({ id: ALICE, email: 'alice@854ret.test', status: 'active' }).onConflictDoNothing();
    await db.insert(sites).values({
      organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`,
      id: SITE,
      name: SITE,
    });
    const [coll] = await db.insert(collections).values({ siteId: SITE, name: POSTS, label: 'Posts' }).returning({ id: collections.id });
    collectionId = coll!.id;
    await db.insert(fields).values({ siteId: SITE, collectionId, name: 'body', type: 'richtext', interface: 'richtext' });
    itemId = ((await new ItemService({ db, siteId: SITE, userId: ALICE }).create(POSTS, { data: { body: para('hello') } })) as { id: string }).id;
    await service().open(key()); // creates the document (generation 1)
  });

  it('re-seeds an idle document whose history outgrew its content, keeping the row and moving the generation on', async () => {
    const before = await padHistory();
    await age(COEDIT_IDLE_RETENTION_DAYS + 1);
    expect(await sweep()).toEqual({ expired: 0, reseeded: 1, purged: 0 });
    const row = (await docRow())!;
    expect(row.generation).toBe(2);
    expect(row.state.byteLength).toBeLessThan(before / 10);
    const ydoc = createCoEditDoc();
    Y.applyUpdate(ydoc, row.state);
    expect(yDocToRichText(ydoc)).toEqual(para('hello'));
    // The next editor joins the new generation and keeps working.
    expect((await service().open(key())).generation).toBe(2);
    await pendingEdit('!');
    expect(await service().checkpoint(key())).toMatchObject({ status: 'checkpointed', generation: 2 });
    const [item] = await db.select({ data: items.data }).from(items).where(eq(items.id, itemId));
    expect((item!.data as Record<string, unknown>).body).toEqual(para('hello!'));
  });

  it('keeps documents that are recent, small, or still hold pending updates', async () => {
    // Recent (positive control for the window).
    await padHistory();
    await age(COEDIT_IDLE_RETENTION_DAYS - 1);
    expect(await sweep()).toEqual({ expired: 0, reseeded: 0, purged: 0 });
    // Idle but small: nothing to gain.
    await db.delete(coeditDocuments).where(eq(coeditDocuments.siteId, SITE));
    await service().open(key());
    await age(COEDIT_IDLE_RETENTION_DAYS + 1);
    expect(await sweep()).toEqual({ expired: 0, reseeded: 0, purged: 0 });
    expect((await docRow())!.generation).toBe(1);
  });

  it('never drops pending updates of a live document, however old', async () => {
    await pendingEdit(' world');
    await padHistory();
    await age(365);
    expect(await sweep()).toEqual({ expired: 0, reseeded: 0, purged: 0 });
    expect(await pendingRows()).toBe(1);
    expect(await service().checkpoint(key())).toMatchObject({ status: 'checkpointed' });
    const [item] = await db.select({ data: items.data }).from(items).where(eq(items.id, itemId));
    expect((item!.data as Record<string, unknown>).body).toEqual(para('hello world'));
  });

  it('removes the documents of a field that became encrypted or classified on the next pass, however recent (#916)', async () => {
    await pendingEdit(' secret');
    // Protected by a path that does not purge (a direct write): the sweep is the safety net.
    await db.update(fields).set({ classification: 'internal' }).where(and(eq(fields.siteId, SITE), eq(fields.name, 'body')));
    expect(await sweep()).toEqual({ expired: 0, reseeded: 0, purged: 1 });
    expect(await docRow()).toBeUndefined();
    expect(await pendingRows()).toBe(0);
    const logged = await db.select().from(activity).where(and(eq(activity.siteId, SITE), eq(activity.action, 'coedit.purged')));
    expect(logged).toHaveLength(1);
    expect(logged[0]!.payload).toMatchObject({ field: 'body', reason: 'field-protected', documents: 1, discarded: 1 });
    expect(await sweep()).toEqual({ expired: 0, reseeded: 0, purged: 0 });
  });

  it('removes an idle document whose field is gone, and records the updates it could not store', async () => {
    await pendingEdit(' lost');
    await db.update(fields).set({ type: 'text' }).where(and(eq(fields.siteId, SITE), eq(fields.name, 'body')));
    await age(COEDIT_IDLE_RETENTION_DAYS - 1);
    expect(await sweep()).toEqual({ expired: 0, reseeded: 0, purged: 0 }); // not idle yet
    await age(COEDIT_IDLE_RETENTION_DAYS + 1);
    expect(await sweep()).toEqual({ expired: 1, reseeded: 0, purged: 0 });
    expect(await docRow()).toBeUndefined();
    expect(await pendingRows()).toBe(0);
    const logged = await db.select().from(activity).where(and(eq(activity.siteId, SITE), eq(activity.action, 'coedit.expired')));
    expect(logged).toHaveLength(1);
    expect(logged[0]!.payload).toMatchObject({ field: 'body', reason: 'field-gone', discarded: 1 });
  });

  it('removes an idle document of a content version that no longer exists', async () => {
    const versions = new ContentVersionService({ db, siteId: SITE, userId: ALICE, items: new ItemService({ db, siteId: SITE, userId: ALICE }) });
    await versions.create(POSTS, itemId, 'draft-2', 'Draft 2');
    await service().open(key({ version: 'draft-2' }));
    expect(await db.select().from(coeditDocuments).where(eq(coeditDocuments.siteId, SITE))).toHaveLength(2);
    await db.delete(contentVersions).where(and(eq(contentVersions.siteId, SITE), eq(contentVersions.key, 'draft-2')));
    await age(COEDIT_IDLE_RETENTION_DAYS + 1);
    expect(await sweep()).toEqual({ expired: 1, reseeded: 0, purged: 0 });
    const left = await db.select().from(coeditDocuments).where(eq(coeditDocuments.siteId, SITE));
    expect(left.map((r) => r.versionKey)).toEqual(['']);
  });

  it('removes the idle document of a trashed item only when nothing is pending', async () => {
    await pendingEdit('?');
    await db.update(items).set({ deletedAt: new Date(Date.now() - 40 * DAY) }).where(eq(items.id, itemId));
    await age(COEDIT_IDLE_RETENTION_DAYS + 1);
    // Pending work: kept, so restoring the item lets the next checkpoint store it.
    expect(await sweep()).toEqual({ expired: 0, reseeded: 0, purged: 0 });
    expect(await pendingRows()).toBe(1);
    await db.delete(coeditUpdates).where(eq(coeditUpdates.siteId, SITE));
    expect(await sweep()).toEqual({ expired: 1, reseeded: 0, purged: 0 });
    expect(await docRow()).toBeUndefined();
  });
});

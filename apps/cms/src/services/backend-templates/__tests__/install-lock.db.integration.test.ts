import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import {
  backendTemplateInstallations,
  backendTemplateRevisions,
  collections,
  fields,
  sites,
  users,
  type Database,
} from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import { SchemaService, SchemaServiceError } from '../../schema-service';
import { BackendTemplateCatalogService } from '../catalog-service';
import { BackendTemplatePlanner } from '../planner';
import { BackendTemplateInstaller, InstallError, type InstallStep } from '../installer';

/**
 * #1366 — ordinary schema writes racing a template install, against REAL
 * PostgreSQL. The installer re-checks the target fingerprint under
 * `pg_advisory_xact_lock('backend-template-install:<site>')`; these cases show
 * what that check is worth when a SchemaService write lands during the install.
 *
 * Each race parks the install transaction right after a step (via `onStep`),
 * i.e. after the fingerprint re-check, starts a schema write on another
 * connection, and lets the install go on. The invariants:
 *
 * - the install and the write are ordered: the write never commits inside the
 *   install's window, so the install commits on exactly the schema it was
 *   approved for (the bound `targetFingerprint`);
 * - a name both want is won by one side, and the loser gets a typed 409
 *   (`COLLECTION_EXISTS` / `NAME_CONFLICT`), never a raw unique violation.
 */

const A = 'site_1366_a';
const B = 'site_1366_b';
const ADMIN = 'usr_1366_admin';
/** How long a write may run before we call it "not blocked by the install". */
const SETTLE_MS = 400;

const blog = {
  formatVersion: 'lumibase.template@v1',
  slug: 'blog',
  displayName: 'Blog',
  templateVersion: '1.0.0',
  compatibility: { cmsVersionRange: '>=2.0.0', storageModes: ['jsonb'] },
  config: {
    version: 'lumibase.config@v1',
    collections: [{ name: 'writers', label: 'Writers' }, { name: 'articles', label: 'Articles' }],
    fields: [
      { collection: 'writers', field: 'name', type: 'string', interface: 'input', required: true },
      { collection: 'articles', field: 'title', type: 'string', interface: 'input', required: true },
      { collection: 'articles', field: 'writer', type: 'string', interface: 'input' },
    ],
    relations: [{ manyCollection: 'articles', manyField: 'writer', oneCollection: 'writers', type: 'm2o' }],
  },
};

type Settled<T> = { done: false } | { done: true; ok: true; value: T } | { done: true; ok: false; error: unknown };

/** Starts `work` and lets the caller look at whether it has settled yet. */
function track<T>(work: () => Promise<T>): { state: () => Settled<T>; promise: Promise<Settled<T>> } {
  let state: Settled<T> = { done: false };
  const promise = work().then(
    (value) => (state = { done: true, ok: true, value }),
    (error: unknown) => (state = { done: true, ok: false, error }),
  );
  return { state: () => state, promise };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(!hasDbIntegrationUrl)('#1366 schema writes vs. template install — DB integration', () => {
  let db: Database;

  beforeAll(async () => {
    db = await connectDbIntegration('backend-template-install-lock');
  });
  const cleanup = async () => {
    await db.delete(backendTemplateRevisions).where(sql`${backendTemplateRevisions.siteId} IN (${A}, ${B})`);
    await db.delete(sites).where(sql`${sites.id} IN (${A}, ${B})`);
    await db.delete(users).where(eq(users.id, ADMIN));
  };
  afterAll(async () => {
    if (db) await cleanup().catch(() => undefined);
  });

  beforeEach(async () => {
    await cleanup();
    const org = sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`;
    await db.insert(sites).values([{ organizationId: org, id: A, name: '1366 A' }, { organizationId: org, id: B, name: '1366 B' }]);
    await db.insert(users).values({ id: ADMIN, email: 'admin-1366@example.dev' });
    const catalog = new BackendTemplateCatalogService({ db, siteId: A, userId: ADMIN });
    await catalog.publish((await catalog.createDraft(blog)).id);
    const schemaB = new SchemaService({ db, siteId: B });
    await schemaB.createCollection({ name: 'notes' } as never);
    await schemaB.createField('notes', { name: 'text', type: 'string', interface: 'input' } as never);
  });

  const planner = () => new BackendTemplatePlanner({ db, siteId: B, userId: ADMIN, dbForSite: () => db, canReadSourceCatalog: async () => true, cmsVersion: '2.2.0' });
  const plan = async () =>
    (await planner().plan({ template: { source: 'site', sourceSiteId: A, slug: 'blog', version: '1.0.0' } as never, targetSiteId: B })).plan;
  const schema = () => new SchemaService({ db, siteId: B });
  const names = async () => (await db.select({ name: collections.name }).from(collections).where(eq(collections.siteId, B))).map((r) => r.name).sort();
  const fieldNames = async (collection: string) => {
    const [col] = await db.select().from(collections).where(and(eq(collections.siteId, B), eq(collections.name, collection)));
    if (!col) return [];
    return (await db.select({ name: fields.name }).from(fields).where(eq(fields.collectionId, col.id))).map((f) => f.name).sort();
  };

  /**
   * Runs an install that parks after `at` while `write` runs on another
   * connection. Returns the install result and what the write did while the
   * install was parked.
   */
  async function race<T>(at: InstallStep, write: () => Promise<T>) {
    const p = await plan();
    let concurrent: ReturnType<typeof track<T>> | null = null;
    let settledDuringInstall: Settled<T> = { done: false };
    const install = track(() =>
      new BackendTemplateInstaller({
        db,
        siteId: B,
        userId: ADMIN,
        authorize: async () => true,
        authorizeSource: async () => true,
        onStep: async (step) => {
          if (step === at) {
            concurrent = track(write);
            await sleep(SETTLE_MS);
            settledDuringInstall = concurrent.state();
          }
        },
      }).install({ planId: p.id, idempotencyKey: `race-${at}` }),
    );
    const installed = await install.promise;
    const wrote = await concurrent!.promise;
    return { plan: p, installed, wrote, settledDuringInstall };
  }

  it('an unrelated field write during the install waits for it: the install commits on the approved schema', async () => {
    const { plan: p, installed, wrote, settledDuringInstall } = await race('fields', () =>
      schema().createField('notes', { name: 'extra', type: 'string', interface: 'input' } as never));

    // The write did not commit while the install was between its fingerprint
    // check and its commit…
    expect(settledDuringInstall.done).toBe(false);
    // …so the install committed on the schema the plan was bound to, and the
    // write landed after it.
    expect(installed).toMatchObject({ done: true, ok: true });
    expect(wrote).toMatchObject({ done: true, ok: true });
    expect(await names()).toEqual(['articles', 'notes', 'writers']);
    expect(await fieldNames('notes')).toEqual(['extra', 'text']);
    const [row] = await db.select().from(backendTemplateInstallations).where(eq(backendTemplateInstallations.siteId, B));
    expect(row).toMatchObject({ planId: p.id, status: 'completed' });
  });

  it('an unrelated collection write during the install waits for it', async () => {
    const { installed, wrote, settledDuringInstall } = await race('collections', () => schema().createCollection({ name: 'pages' } as never));
    expect(settledDuringInstall.done).toBe(false);
    expect(installed).toMatchObject({ done: true, ok: true });
    expect(wrote).toMatchObject({ done: true, ok: true });
    expect(await names()).toEqual(['articles', 'notes', 'pages', 'writers']);
  });

  it('a write of a collection the install is creating loses with COLLECTION_EXISTS, not a raw unique violation', async () => {
    const { installed, wrote, settledDuringInstall } = await race('collections', () => schema().createCollection({ name: 'writers' } as never));
    expect(settledDuringInstall.done).toBe(false);
    expect(installed).toMatchObject({ done: true, ok: true });
    expect(wrote.done && !wrote.ok).toBe(true);
    const error = (wrote as { error: unknown }).error;
    expect(error).toBeInstanceOf(SchemaServiceError);
    expect(error).toMatchObject({ code: 'COLLECTION_EXISTS', status: 409 });
    // One `writers`, the template's, with the template's field.
    expect(await names()).toEqual(['articles', 'notes', 'writers']);
    expect(await fieldNames('writers')).toEqual(['name']);
  });

  it('a field write on a collection the install is creating sees it only after commit', async () => {
    const { installed, wrote, settledDuringInstall } = await race('fields', () =>
      schema().createField('writers', { name: 'bio', type: 'text', interface: 'textarea' } as never));
    expect(settledDuringInstall.done).toBe(false);
    expect(installed).toMatchObject({ done: true, ok: true });
    // Ordered after the install, the write finds the committed collection.
    expect(wrote).toMatchObject({ done: true, ok: true });
    expect(await fieldNames('writers')).toEqual(['bio', 'name']);
  });

  it('a schema write that commits first makes the install STALE_PLAN under the lock, with nothing written', async () => {
    const p = await plan();
    // A write holding the lock: the install queues behind it, then sees the
    // changed fingerprint.
    await schema().createField('notes', { name: 'first', type: 'string', interface: 'input' } as never);
    await expect(new BackendTemplateInstaller({ db, siteId: B, authorize: async () => true, authorizeSource: async () => true })
      .install({ planId: p.id, idempotencyKey: 'after-write' })).rejects.toMatchObject({ code: 'STALE_PLAN' });
    expect(await names()).toEqual(['notes']);
  });

  it('many concurrent schema writes and one install: every outcome is typed and the result is consistent', async () => {
    const p = await plan();
    const writes = [
      () => schema().createCollection({ name: 'writers' } as never),
      () => schema().createCollection({ name: 'articles' } as never),
      () => schema().createCollection({ name: 'pages' } as never),
      () => schema().createField('notes', { name: 'n1', type: 'string', interface: 'input' } as never),
      () => schema().createField('notes', { name: 'n2', type: 'string', interface: 'input' } as never),
      () => schema().updateField('notes', 'text', { note: 'changed' } as never),
    ].map((w) => w().then(() => 'ok' as const, (e: unknown) => e));
    const installed = await new BackendTemplateInstaller({ db, siteId: B, authorize: async () => true, authorizeSource: async () => true })
      .install({ planId: p.id, idempotencyKey: 'storm' })
      .then(() => 'installed' as const, (e: unknown) => e);
    const outcomes = await Promise.all(writes);

    // Every failure is a typed, expected conflict.
    for (const outcome of [installed, ...outcomes]) {
      if (outcome === 'ok' || outcome === 'installed') continue;
      const typed = outcome instanceof InstallError || outcome instanceof SchemaServiceError || (outcome as { code?: string }).code === 'STALE_PLAN';
      expect(typed, String(outcome)).toBe(true);
    }
    const [row] = await db.select().from(backendTemplateInstallations).where(eq(backendTemplateInstallations.siteId, B));
    const list = await names();
    if (installed === 'installed') {
      // The template's two collections are the template's, whole.
      expect(row).toMatchObject({ status: 'completed' });
      expect(await fieldNames('writers')).toEqual(['name']);
      expect(await fieldNames('articles')).toEqual(['title', 'writer']);
    } else {
      expect(row).toBeUndefined();
    }
    // Never two of a name.
    expect(new Set(list).size).toBe(list.length);
  });
});

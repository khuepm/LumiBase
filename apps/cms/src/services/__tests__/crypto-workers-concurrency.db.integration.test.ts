import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { collections, fields, items, sites, type Database } from '@lumibase/database';
import { EnvKeyProvider, type KeyProvider } from '@lumibase/runtime';
import { ItemService } from '../item-service';
import { rewrapBatch, runRewrap } from '../rewrap-worker';
import { migrateBatch, runEnvelopeMigration } from '../envelope-migration-worker';
import { readEnvelopeSetting, writeEnvelopeSetting } from '../crypto/envelope-settings';
import { parseEnvelope } from '../crypto/envelope-codec';
import { REWRITE_MAX_ATTEMPTS } from '../crypto/item-rewrite';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';

/**
 * The rewrap and envelope-migration workers read an item, re-encrypt it in
 * memory and write it back. A `PATCH` that lands between the read and the
 * write must not be lost: the worker's write is conditional on the version it
 * read, retries on a fresh read, and yields (`done: false`) when the row keeps
 * changing. The worker never bumps `version` itself.
 *
 * The concurrent `PATCH` is injected from inside the worker's own key lookup
 * (`getKey`), which runs after the worker's SELECT and before its UPDATE.
 */

const SITE = 'site_crypto_workers_race_it';
const COLLECTION = 'patients';
const KEY_V0 = Buffer.alloc(32, 31).toString('base64');
const KEY_V1 = Buffer.alloc(32, 32).toString('base64');

/** Run `hook` inside `getKey` — once, or on every call when `always`. */
function racingKeys(inner: KeyProvider, hook: () => Promise<void>, always = false) {
  let fired = 0;
  const keys: KeyProvider = {
    getActiveKey: () => inner.getActiveKey(),
    listKeys: () => inner.listKeys(),
    async getKey(keyId) {
      if (always || fired === 0) {
        fired += 1;
        await hook();
      }
      return inner.getKey(keyId);
    },
  };
  return { keys, fired: () => fired };
}

describe.skipIf(!hasDbIntegrationUrl)('Crypto workers vs concurrent PATCH — DB integration', () => {
  let db: Database;
  const v0 = new EnvKeyProvider(new Map([['v0', KEY_V0]]), 'v0');
  const rotated = new EnvKeyProvider(new Map([['v0', KEY_V0], ['v1', KEY_V1]]), 'v1');
  const svc = (keyProvider: KeyProvider) => new ItemService({ db, siteId: SITE, keyProvider });

  beforeAll(async () => {
    db = await connectDbIntegration('crypto-workers-race');
  });

  afterAll(async () => {
    if (!db) return;
    await db.delete(sites).where(eq(sites.id, SITE)).catch(() => undefined);
  });

  beforeEach(async () => {
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.insert(sites).values({
      organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`,
      id: SITE,
      name: 'Crypto workers race IT',
    });
    const [coll] = await db
      .insert(collections)
      .values({ siteId: SITE, name: COLLECTION, label: 'Patients' })
      .returning({ id: collections.id });
    await db.insert(fields).values([
      { siteId: SITE, collectionId: coll!.id, name: 'name', type: 'string', interface: 'input' },
      {
        siteId: SITE,
        collectionId: coll!.id,
        name: 'ssn',
        type: 'string',
        interface: 'input',
        encrypted: true,
        classification: 'phi',
      },
    ]);
  });

  async function raw(id: string) {
    const [row] = await db.select().from(items).where(eq(items.id, id));
    return row!;
  }
  async function plain(keys: KeyProvider) {
    const out = await svc(keys).exportSubject(COLLECTION, {});
    return out.records[0]!.data as Record<string, unknown>;
  }
  const patchName = (keys: KeyProvider, id: string, name: string) => async () => {
    await svc(keys).patch(COLLECTION, id, { data: { name } });
  };

  describe('rewrap worker', () => {
    it('keeps a PATCH that lands between its read and its write', async () => {
      const item = await svc(v0).create(COLLECTION, { data: { name: 'A', ssn: 's-1' } });
      const before = (await raw(item.id)).version;
      const race = racingKeys(rotated, patchName(rotated, item.id, 'edited'));

      const res = await rewrapBatch({ db, siteId: SITE, keyProvider: race.keys });

      expect(race.fired()).toBe(1);
      expect(res.conflicts).toBe(0);
      const after = await raw(item.id);
      // The PATCH survived; only the PATCH bumped the version.
      expect((after.data as Record<string, unknown>).name).toBe('edited');
      expect(after.version).toBe(before + 1);
      // The PATCH wrote with the active key, so the record ends up on v1.
      expect(parseEnvelope((after.data as Record<string, string>).ssn!).keyId).toBe('v1');
      expect(await plain(rotated)).toMatchObject({ name: 'edited', ssn: 's-1' });
    });

    it('does not bump version when it rewraps without contention', async () => {
      const item = await svc(v0).create(COLLECTION, { data: { name: 'A', ssn: 's-2' } });
      const before = (await raw(item.id)).version;

      const res = await rewrapBatch({ db, siteId: SITE, keyProvider: rotated });

      expect(res.rewrapped).toBe(1);
      const after = await raw(item.id);
      expect(after.version).toBe(before);
      expect(parseEnvelope((after.data as Record<string, string>).ssn!).keyId).toBe('v1');
    });

    it('yields (done: false) on a row that keeps changing, then finishes once it settles', async () => {
      const item = await svc(v0).create(COLLECTION, { data: { name: 'A', ssn: 's-3' } });
      // Every PATCH re-writes the row on v0, so it always needs a rewrap.
      let n = 0;
      const race = racingKeys(
        rotated,
        async () => {
          n += 1;
          await svc(v0).patch(COLLECTION, item.id, { data: { name: `edit-${n}` } });
        },
        true,
      );

      const res = await rewrapBatch({ db, siteId: SITE, keyProvider: race.keys });
      expect(res).toMatchObject({ conflicts: 1, rewrapped: 0, nextCursor: null });
      expect(n).toBe(REWRITE_MAX_ATTEMPTS);
      expect((await raw(item.id)).data).toMatchObject({ name: `edit-${n}` });
      expect((await runRewrap({ db, siteId: SITE, keyProvider: race.keys }, { maxBatches: 5 })).done).toBe(false);

      // Edits stop → the next run rewraps the row and keeps the last edit.
      const done = await runRewrap({ db, siteId: SITE, keyProvider: rotated });
      expect(done).toMatchObject({ done: true, rewrapped: 1 });
      expect(await plain(rotated)).toMatchObject({ name: `edit-${n}`, ssn: 's-3' });
    });
  });

  describe('envelope migration worker', () => {
    async function startMigration(enabled: boolean, direction: 'to_envelope' | 'to_shared') {
      const base = await readEnvelopeSetting(db, SITE);
      await writeEnvelopeSetting(db, SITE, {
        ...base,
        enabled,
        migration: { ...base.migration, direction, status: 'running', cursor: null, processed: 0 },
      });
    }

    it('keeps a PATCH that lands between its read and its write (to_envelope)', async () => {
      const item = await svc(v0).create(COLLECTION, { data: { name: 'A', ssn: 's-4' } });
      const before = (await raw(item.id)).version;
      await startMigration(true, 'to_envelope');
      const race = racingKeys(v0, patchName(v0, item.id, 'edited'));

      const res = await migrateBatch({ db, siteId: SITE, keyProvider: race.keys }, 'to_envelope');

      expect(race.fired()).toBe(1);
      expect(res.conflicts).toBe(0);
      const after = await raw(item.id);
      expect((after.data as Record<string, unknown>).name).toBe('edited');
      expect(after.version).toBe(before + 1);
      expect(after.dekWrapped).toBeTruthy();
      expect(await plain(v0)).toMatchObject({ name: 'edited', ssn: 's-4' });
    });

    it('keeps a PATCH that lands between its read and its write (to_shared)', async () => {
      await startMigration(true, 'to_envelope');
      const item = await svc(v0).create(COLLECTION, { data: { name: 'A', ssn: 's-5' } });
      expect((await raw(item.id)).dekWrapped).toBeTruthy();
      await startMigration(false, 'to_shared');
      const before = (await raw(item.id)).version;
      const race = racingKeys(v0, patchName(v0, item.id, 'edited'));

      const res = await migrateBatch({ db, siteId: SITE, keyProvider: race.keys }, 'to_shared');

      expect(race.fired()).toBe(1);
      expect(res.conflicts).toBe(0);
      const after = await raw(item.id);
      expect((after.data as Record<string, unknown>).name).toBe('edited');
      expect(after.version).toBe(before + 1);
      expect(after.dekWrapped).toBeNull();
      expect(await plain(v0)).toMatchObject({ name: 'edited', ssn: 's-5' });
    });

    it('does not bump version when it migrates without contention', async () => {
      const item = await svc(v0).create(COLLECTION, { data: { name: 'A', ssn: 's-6' } });
      const before = (await raw(item.id)).version;
      await startMigration(true, 'to_envelope');

      const res = await runEnvelopeMigration({ db, siteId: SITE, keyProvider: v0 });

      expect(res).toMatchObject({ done: true, migrated: 1 });
      const after = await raw(item.id);
      expect(after.version).toBe(before);
      expect(after.dekWrapped).toBeTruthy();
    });

    it('persists a resumable cursor and reports done: false while a row keeps changing', async () => {
      const item = await svc(v0).create(COLLECTION, { data: { name: 'A', ssn: 's-7' } });
      await startMigration(true, 'to_envelope');
      // A raw content write: bumps the version, leaves the row in shared mode,
      // so it still needs migrating after each edit.
      let n = 0;
      const race = racingKeys(
        v0,
        async () => {
          n += 1;
          await db
            .update(items)
            .set({ data: { ...((await raw(item.id)).data as Record<string, unknown>), name: `edit-${n}` }, version: sql`${items.version} + 1` })
            .where(eq(items.id, item.id));
        },
        true,
      );

      const res = await runEnvelopeMigration({ db, siteId: SITE, keyProvider: race.keys });
      expect(res).toMatchObject({ done: false, migrated: 0 });
      const mid = await readEnvelopeSetting(db, SITE);
      expect(mid.migration).toMatchObject({ status: 'running', cursor: null });
      expect((await raw(item.id)).dekWrapped).toBeNull();

      // Edits stop → the next run resumes, migrates the row, keeps the edit.
      const done = await runEnvelopeMigration({ db, siteId: SITE, keyProvider: v0 });
      expect(done).toMatchObject({ done: true, migrated: 1 });
      expect((await readEnvelopeSetting(db, SITE)).migration.status).toBe('completed');
      expect(await plain(v0)).toMatchObject({ name: `edit-${n}`, ssn: 's-7' });
    });
  });
});

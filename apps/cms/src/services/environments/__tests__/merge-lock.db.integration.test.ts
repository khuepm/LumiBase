import { and, eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { environmentMergeRuns, environments, items, type Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import { ItemService } from '../../item-service';
import { SchemaService } from '../../schema-service';
import { promoteContent, type ContentPromoteDeps } from '../content-promote';
import { acquireMergeLock, releaseMergeLock, startMergeHeartbeat } from '../lock';
import { mergeContent, revertMergeRun } from '../merge';
import { envHarness, keyProvider } from './helpers';

/**
 * Finding 5 (#853 security hardening): dry runs are bounded per site, and a
 * promote whose lock was taken over (stale after 15 min) stops writing at its
 * next item instead of racing the run that took the lock.
 */

const ORIGIN = 'site_env_lock_origin';
const ADMIN = 'usr_env_lock_admin';

describe.skipIf(!hasDbIntegrationUrl)('Content Environments — merge lock and dry-run bound (DB integration)', () => {
  let db: Database;
  let env: Record<string, string> = {};
  const h = envHarness(() => db, ORIGIN, ADMIN, () => env);
  const svc = (siteId: string) => new ItemService({ db, siteId, keyProvider });

  beforeAll(async () => {
    db = await connectDbIntegration('environments-lock');
  });
  afterAll(async () => {
    if (db) await h.cleanup();
  });
  beforeEach(async () => {
    env = {};
    await h.reset();
    const s = new SchemaService({ db, siteId: ORIGIN });
    await s.createCollection({ name: 'posts', label: 'Posts', primaryKeyType: 'string' });
    await s.createField('posts', { name: 'title', type: 'string', interface: 'input' });
    for (const id of ['a', 'b', 'c']) await svc(ORIGIN).create('posts', { data: { id, title: id } });
  });

  it('bounds concurrent dry runs per site; a finished dry run frees its slot', async () => {
    env.ENVIRONMENTS_MAX_CONCURRENT_DRY_RUNS = '1';
    await h.fork('stage');
    const runs = await Promise.all(Array.from({ length: 6 }, () => h.call('POST', '/environments/stage/merge', { dryRun: true })));
    const ok = runs.filter((r) => r.status === 200).length;
    const busy = runs.filter((r) => r.status === 429);
    expect(ok).toBeGreaterThanOrEqual(1);
    expect(busy.length).toBeGreaterThanOrEqual(1);
    expect(busy.every((r) => r.json.errors?.[0]?.code === 'ENVIRONMENT_DRY_RUN_BUSY')).toBe(true);
    // Positive control: sequential dry runs all pass.
    for (let i = 0; i < 3; i++) expect((await h.call('POST', '/environments/stage/promote/content', { dryRun: true })).status).toBe(200);
  });

  it('a run whose lock was taken over stops writing at its next item', async () => {
    const e = await h.fork('stage');
    for (const id of ['a', 'b', 'c']) await svc(e.siteId).patch('posts', id, { data: { title: `${id}-env` } });
    let writes = 0;
    const deps: ContentPromoteDeps = {
      db,
      systemDb: db,
      userId: ADMIN,
      keyProvider,
      originItems: () => {
        const s = svc(ORIGIN);
        const patch = s.patch.bind(s);
        s.patch = (async (...args: Parameters<ItemService['patch']>) => {
          const out = await patch(...args);
          writes++;
          if (writes === 1) {
            // The run stalls past STALE_MERGE_MS; another promote takes the lock.
            await db.execute(sql`update lumibase_environments set updated_at = now() - interval '16 minutes' where id = ${e.id}`);
            const [row] = await db.select().from(environments).where(eq(environments.id, e.id));
            await acquireMergeLock(db, row!);
          }
          return out;
        }) as ItemService['patch'];
        return s;
      },
    };
    const [row] = await db.select().from(environments).where(eq(environments.id, e.id));
    await expect(promoteContent(deps, row!, { dryRun: false })).rejects.toMatchObject({ code: 'MERGE_LOCK_LOST' });
    expect(writes).toBe(1);
    const titles = (await db.select({ id: items.id, data: items.data }).from(items).where(eq(items.siteId, ORIGIN))).map((r) => (r.data as { title: string }).title).sort();
    expect(titles.filter((t) => t.endsWith('-env'))).toHaveLength(1);
    // The taken-over run did not release the new holder's lock.
    const [after] = await db.select().from(environments).where(and(eq(environments.id, e.id)));
    expect(after!.status).toBe('merging');
    // It records what it wrote before it stopped (finding 6 of the review).
    const [run] = await db.select().from(environmentMergeRuns).where(and(eq(environmentMergeRuns.siteId, ORIGIN), eq(environmentMergeRuns.environmentId, e.id)));
    expect(run!.status).toBe('failed');
    expect(run!.counts).toMatchObject({ promoted: 1 });
  });

  it('a merge stopped half way lists what it wrote, and that part can be undone', async () => {
    const e = await h.fork('stage');
    for (const id of ['a', 'b', 'c']) await svc(e.siteId).patch('posts', id, { data: { title: `${id}-env` } });
    let writes = 0;
    const deps: ContentPromoteDeps = {
      db,
      systemDb: db,
      userId: ADMIN,
      keyProvider,
      originItems: () => {
        const s = svc(ORIGIN);
        const patch = s.patch.bind(s);
        s.patch = (async (...args: Parameters<ItemService['patch']>) => {
          const out = await patch(...args);
          writes++;
          if (writes === 1) {
            await db.execute(sql`update lumibase_environments set updated_at = now() - interval '16 minutes' where id = ${e.id}`);
            const [row] = await db.select().from(environments).where(eq(environments.id, e.id));
            await acquireMergeLock(db, row!);
          }
          return out;
        }) as ItemService['patch'];
        return s;
      },
    };
    const [row] = await db.select().from(environments).where(eq(environments.id, e.id));
    await expect(mergeContent(deps, row!, { dryRun: false })).rejects.toMatchObject({ code: 'MERGE_LOCK_LOST' });
    const [run] = await db.select().from(environmentMergeRuns).where(and(eq(environmentMergeRuns.siteId, ORIGIN), eq(environmentMergeRuns.environmentId, e.id)));
    expect(run!.status).toBe('failed');
    const written = (run!.outcomes as Array<{ itemId: string; outcome: string; revert?: unknown }>).filter((o) => o.outcome === 'promoted' || o.outcome === 'merged');
    expect(written).toHaveLength(1);
    expect(written[0]!.revert).toBeTruthy();

    // The holder that took over finished; undo the failed run's partial write.
    await db.update(environments).set({ status: 'ready', leaseOwner: null }).where(eq(environments.id, e.id));
    const [ready] = await db.select().from(environments).where(eq(environments.id, e.id));
    const undone = await revertMergeRun(deps, ready!, run!.id);
    expect(undone.counts.reverted).toBe(1);
    const titles = (await db.select({ data: items.data }).from(items).where(eq(items.siteId, ORIGIN))).map((r) => (r.data as { title: string }).title);
    expect(titles.filter((t) => t.endsWith('-env'))).toHaveLength(0);
  });

  it('positive control: an uncontended apply writes every item and releases the lock', async () => {
    const e = await h.fork('stage');
    for (const id of ['a', 'b', 'c']) await svc(e.siteId).patch('posts', id, { data: { title: `${id}-env` } });
    const res = await h.call('POST', '/environments/stage/promote/content', { dryRun: false });
    expect(res.status).toBe(200);
    expect((res.json.data as { counts: Record<string, number> }).counts.promoted).toBe(3);
    const [after] = await db.select().from(environments).where(eq(environments.id, e.id));
    expect(after!.status).toBe('ready');
    expect(after!.leaseOwner).toBeNull();
  });

  it('a sibling environment taking over a stale lock stops the old run too (lock is per origin)', async () => {
    const a = await h.fork('stage');
    const b = await h.fork('other');
    for (const id of ['a', 'b', 'c']) await svc(a.siteId).patch('posts', id, { data: { title: `${id}-env` } });
    let writes = 0;
    let takeover: unknown = null;
    const deps: ContentPromoteDeps = {
      db,
      systemDb: db,
      userId: ADMIN,
      keyProvider,
      originItems: () => {
        const s = svc(ORIGIN);
        const patch = s.patch.bind(s);
        s.patch = (async (...args: Parameters<ItemService['patch']>) => {
          const out = await patch(...args);
          writes++;
          if (writes === 1) {
            // Run on A stalls past STALE_MERGE_MS; a promote of sibling B starts.
            await db.execute(sql`update lumibase_environments set updated_at = now() - interval '16 minutes' where id = ${a.id}`);
            const [rowB] = await db.select().from(environments).where(eq(environments.id, b.id));
            takeover = await acquireMergeLock(db, rowB!).catch((err: unknown) => err);
          }
          return out;
        }) as ItemService['patch'];
        return s;
      },
    };
    const [rowA] = await db.select().from(environments).where(eq(environments.id, a.id));
    await expect(promoteContent(deps, rowA!, { dryRun: false })).rejects.toMatchObject({ code: 'MERGE_LOCK_LOST' });
    expect(takeover).toMatchObject({ token: expect.any(String) });
    expect(writes).toBe(1);
    const [afterB] = await db.select().from(environments).where(eq(environments.id, b.id));
    expect(afterB!.status).toBe('merging');
  });

  it('two environments of one origin acquiring at once: exactly one gets the lock', async () => {
    const a = await h.fork('stage');
    const b = await h.fork('other');
    for (let round = 0; round < 5; round++) {
      await db.update(environments).set({ status: 'ready', leaseOwner: null }).where(inArray(environments.id, [a.id, b.id]));
      const rows = await db.select().from(environments).where(inArray(environments.id, [a.id, b.id]));
      const results = await Promise.allSettled(rows.map((r) => acquireMergeLock(db, r)));
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    }
  });

  it('undo of a fenced merge never erases a write made after it (version captured at write time)', async () => {
    const e = await h.fork('stage');
    for (const id of ['a', 'b', 'c']) await svc(e.siteId).patch('posts', id, { data: { title: `${id}-env` } });
    let writes = 0;
    let touched = '';
    const deps: ContentPromoteDeps = {
      db,
      systemDb: db,
      userId: ADMIN,
      keyProvider,
      originItems: () => {
        const s = svc(ORIGIN);
        const patch = s.patch.bind(s);
        s.patch = (async (...args: Parameters<ItemService['patch']>) => {
          const out = await patch(...args);
          writes++;
          if (writes === 1) {
            touched = args[1];
            // Run A stalls; B takes the lock over and writes the same item.
            await db.execute(sql`update lumibase_environments set updated_at = now() - interval '16 minutes' where id = ${e.id}`);
            const [row] = await db.select().from(environments).where(eq(environments.id, e.id));
            await acquireMergeLock(db, row!);
            await svc(ORIGIN).patch('posts', touched, { data: { title: 'written-by-B' } });
          }
          return out;
        }) as ItemService['patch'];
        return s;
      },
    };
    const [row] = await db.select().from(environments).where(eq(environments.id, e.id));
    await expect(mergeContent(deps, row!, { dryRun: false })).rejects.toMatchObject({ code: 'MERGE_LOCK_LOST' });
    const [run] = await db.select().from(environmentMergeRuns).where(and(eq(environmentMergeRuns.siteId, ORIGIN), eq(environmentMergeRuns.environmentId, e.id)));
    await db.update(environments).set({ status: 'ready', leaseOwner: null }).where(eq(environments.id, e.id));
    const [ready] = await db.select().from(environments).where(eq(environments.id, e.id));
    const undone = await revertMergeRun(deps, ready!, run!.id);
    expect(undone.counts.reverted ?? 0).toBe(0);
    expect(undone.outcomes.find((o) => o.itemId === touched)).toMatchObject({ outcome: 'conflict', reason: 'ORIGIN_CHANGED' });
    const [x] = await db.select({ data: items.data }).from(items).where(and(eq(items.siteId, ORIGIN), eq(items.id, touched)));
    expect((x!.data as { title: string }).title).toBe('written-by-B');
  });

  it('the heartbeat keeps a planning run fresh, and stops after its maximum age', async () => {
    const e = await h.fork('stage');
    const [row] = await db.select().from(environments).where(eq(environments.id, e.id));
    const lock = await acquireMergeLock(db, row!);
    lock.stopHeartbeat?.();
    const age = async () => {
      const [r] = (await db.execute(sql`select extract(epoch from (now() - updated_at)) as s from lumibase_environments where id = ${e.id}`)) as unknown as Array<{ s: number }>;
      return Number(r!.s);
    };
    await db.execute(sql`update lumibase_environments set updated_at = now() - interval '10 minutes' where id = ${e.id}`);
    const stop = startMergeHeartbeat(db, row!, lock, 30, 10_000);
    await new Promise((r) => setTimeout(r, 200));
    expect(await age()).toBeLessThan(5);
    stop();

    await db.execute(sql`update lumibase_environments set updated_at = now() - interval '10 minutes' where id = ${e.id}`);
    const expired = startMergeHeartbeat(db, row!, lock, 30, 0);
    await new Promise((r) => setTimeout(r, 200));
    expect(await age()).toBeGreaterThan(500);
    expired();
    await releaseMergeLock(db, row!, {}, lock);
  });
});

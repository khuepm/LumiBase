import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { environmentMergeRuns, type Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import { ItemService } from '../../item-service';
import { SchemaService } from '../../schema-service';
import { envHarness, keyProvider } from './helpers';
import { DEFAULT_ENVIRONMENT_LIMITS } from '../limits';
import { runMergeRetentionTick } from '../merge';

/**
 * Finding 4 (#853 security hardening): merge runs keep per-item undo data
 * (`revert.before`, `prevBase.snapshot`) in `outcomes`. Only the newest
 * `ENVIRONMENTS_MERGE_UNDO_KEEP_RUNS` runs, younger than
 * `ENVIRONMENTS_MERGE_UNDO_RETENTION_DAYS`, keep it; the run list is paged and
 * never ships undo data.
 */

const ORIGIN = 'site_env_retention_origin';
const ADMIN = 'usr_env_retention_admin';

type Run = { id: string; kind: string; status: string; revertible?: boolean; plan: Record<string, unknown>; outcomes: Array<{ revertible?: boolean }> };

describe.skipIf(!hasDbIntegrationUrl)('Content Environments — merge undo retention (DB integration)', () => {
  let db: Database;
  let env: Record<string, string> = {};
  const h = envHarness(() => db, ORIGIN, ADMIN, () => env);
  const svc = (siteId: string) => new ItemService({ db, siteId, keyProvider });
  const storedOutcomes = async (id: string) =>
    ((await db.select({ outcomes: environmentMergeRuns.outcomes }).from(environmentMergeRuns).where(and(eq(environmentMergeRuns.siteId, ORIGIN), eq(environmentMergeRuns.id, id))))[0]!.outcomes as Array<{ revert?: unknown }>);

  async function mergeOnce(envSite: string, title: string): Promise<string> {
    await svc(envSite).patch('posts', 'hello', { data: { title } });
    const res = await h.call('POST', '/environments/stage/merge', { dryRun: false });
    expect(res.status).toBe(200);
    return (res.json.data as { mergeRunId: string }).mergeRunId;
  }

  beforeAll(async () => {
    db = await connectDbIntegration('environments-retention');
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
    await svc(ORIGIN).create('posts', { data: { id: 'hello', title: 'Hello' } });
  });

  it('keeps undo data for the newest N runs only; an expired run refuses undo', async () => {
    env.ENVIRONMENTS_MERGE_UNDO_KEEP_RUNS = '1';
    const e = await h.fork('stage');
    const first = await mergeOnce(e.siteId, 'one');
    expect((await storedOutcomes(first)).some((o) => o.revert)).toBe(true);
    const second = await mergeOnce(e.siteId, 'two');

    expect((await storedOutcomes(first)).some((o) => o.revert)).toBe(false);
    expect((await storedOutcomes(second)).some((o) => o.revert)).toBe(true);

    const expired = await h.call('POST', `/environments/stage/merge-runs/${first}/revert`, {});
    expect(expired.status).toBe(409);
    expect(expired.json.errors?.[0]?.code).toBe('NOT_REVERTIBLE');

    // Positive control: the newest run still undoes.
    const undo = await h.call('POST', `/environments/stage/merge-runs/${second}/revert`, {});
    expect(undo.status).toBe(200);
    expect((undo.json.data as { counts: Record<string, number> }).counts.reverted).toBe(1);
  });

  it('drops undo data older than the retention window', async () => {
    env.ENVIRONMENTS_MERGE_UNDO_RETENTION_DAYS = '30';
    const e = await h.fork('stage');
    const old = await mergeOnce(e.siteId, 'old');
    await db.execute(sql`update lumibase_environment_merge_runs set started_at = now() - interval '40 days' where id = ${old}`);
    // Undo of a run past the window is refused even before the next prune.
    const tooOld = await h.call('POST', `/environments/stage/merge-runs/${old}/revert`, {});
    expect(tooOld.status).toBe(409);
    await mergeOnce(e.siteId, 'new');
    expect((await storedOutcomes(old)).some((o) => o.revert)).toBe(false);
  });

  it('lists runs a page at a time, newest first, without undo data', async () => {
    const e = await h.fork('stage');
    const ids = [await mergeOnce(e.siteId, 'a'), await mergeOnce(e.siteId, 'b'), await mergeOnce(e.siteId, 'c')];
    const page1 = await h.call('GET', '/environments/stage/merge-runs?limit=2');
    expect(page1.status).toBe(200);
    const runs1 = page1.json.data as Run[];
    expect(runs1.map((r) => r.id)).toEqual([ids[2], ids[1]]);
    // Summary rows: no per-item plan or outcomes in the list (finding 4 follow-up).
    expect(runs1[0]).toMatchObject({ kind: 'merge', revertible: true });
    expect(runs1[0]).not.toHaveProperty('outcomes');
    expect(runs1[0]!.plan).not.toHaveProperty('items');
    const one = await h.call('GET', `/environments/stage/merge-runs/${ids[2]}`);
    expect(one.status).toBe(200);
    expect((one.json.data as Run).outcomes[0]).toMatchObject({ revertible: true });
    expect((one.json.data as Run).plan).toHaveProperty('items');
    expect(JSON.stringify(one.json.data)).not.toContain('prevBase');
    expect((await h.call('GET', '/environments/stage/merge-runs/nope')).status).toBe(404);
    expect(JSON.stringify(runs1)).not.toContain('"before"');
    expect(JSON.stringify(runs1)).not.toContain('prevBase');
    const cursor = (page1.json as { meta?: { nextCursor?: string | null } }).meta?.nextCursor;
    expect(cursor).toBe(ids[1]);
    const page2 = await h.call('GET', `/environments/stage/merge-runs?limit=2&before=${cursor}`);
    expect((page2.json.data as Run[]).map((r) => r.id)).toEqual([ids[0]]);
    expect((page2.json as { meta?: { nextCursor?: string | null } }).meta?.nextCursor).toBeNull();
    expect((await h.call('GET', '/environments/stage/merge-runs?limit=0')).status).toBe(400);
  });

  it('the scheduled tick prunes undo data of an idle environment and deletes runs past row retention', async () => {
    const e = await h.fork('stage');
    const older = await mergeOnce(e.siteId, 'one');
    const newer = await mergeOnce(e.siteId, 'two');
    expect((await storedOutcomes(older)).some((o) => o.revert)).toBe(true);
    // No further merge on this environment: only the tick can prune.
    await runMergeRetentionTick(db, { ...DEFAULT_ENVIRONMENT_LIMITS, mergeUndoKeepRuns: 1 });
    expect((await storedOutcomes(older)).some((o) => o.revert)).toBe(false);
    expect((await storedOutcomes(newer)).some((o) => o.revert)).toBe(true);

    await db.execute(sql`update lumibase_environment_merge_runs set started_at = now() - interval '400 days' where id = ${older}`);
    await runMergeRetentionTick(db, { ...DEFAULT_ENVIRONMENT_LIMITS, mergeRunRetentionDays: 365 });
    const left = (await db.select({ id: environmentMergeRuns.id }).from(environmentMergeRuns).where(eq(environmentMergeRuns.siteId, ORIGIN))).map((r) => r.id);
    expect(left).toContain(newer);
    expect(left).not.toContain(older);
  });

  it('a run is read only through its own environment and origin', async () => {
    const e = await h.fork('stage');
    await h.fork('other');
    const id = await mergeOnce(e.siteId, 'x');
    expect((await h.call('GET', `/environments/stage/merge-runs/${id}`)).status).toBe(200);
    expect((await h.call('GET', `/environments/other/merge-runs/${id}`)).status).toBe(404);
    // From another site (here the environment's own child site), the key does not resolve.
    expect((await h.call('GET', `/environments/stage/merge-runs/${id}`, undefined, e.siteId)).status).toBe(404);
  });

  it('marks abandoned running runs failed, then deletes them past row retention (in batches)', async () => {
    const e = await h.fork('stage');
    const id = await mergeOnce(e.siteId, 'x');
    await db.execute(sql`update lumibase_environment_merge_runs set status = 'running', started_at = now() - interval '2 days' where id = ${id}`);
    const first = await runMergeRetentionTick(db, DEFAULT_ENVIRONMENT_LIMITS);
    expect(first.abandoned).toBeGreaterThanOrEqual(1);
    const [row] = await db.select().from(environmentMergeRuns).where(eq(environmentMergeRuns.id, id));
    expect(row).toMatchObject({ status: 'failed', error: 'abandoned' });
    await db.execute(sql`update lumibase_environment_merge_runs set started_at = now() - interval '400 days' where id = ${id}`);
    await runMergeRetentionTick(db, DEFAULT_ENVIRONMENT_LIMITS);
    expect(await db.select().from(environmentMergeRuns).where(eq(environmentMergeRuns.id, id))).toHaveLength(0);
  });
});

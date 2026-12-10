import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { environmentMergeRuns, environments, items, revisions, userSites, type Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import { ItemService } from '../../item-service';
import { SchemaService } from '../../schema-service';
import { driveApply, runEnvironmentApplyTick, SYNC_APPLY_MAX_WRITES } from '../apply-job';
import { promoteContent, type ContentPromoteDeps } from '../content-promote';
import { envHarness, keyProvider } from './helpers';

/**
 * Content apply as a lease + tick job (#853 follow-up of PR #1105, gate GD
 * "kill mid-way then re-run"): a large promote / merge answers 202 and is
 * finished by the tick; a worker that dies between an item write and saving
 * its chunk never writes that item twice nor duplicates its revision; the
 * lock still answers ENVIRONMENT_BUSY; a revoked principal stops the job;
 * custom merge values are never stored in clear.
 */

const ORIGIN = 'site_env_applyjob_origin';
const ADMIN = 'usr_env_applyjob_admin';
const IDS = ['p1', 'p2', 'p3', 'p4', 'p5'];

type Run = typeof environmentMergeRuns.$inferSelect;

describe.skipIf(!hasDbIntegrationUrl)('Content Environments — apply job (DB integration)', () => {
  let db: Database;
  let limits: Record<string, string> = {};
  const h = envHarness(() => db, ORIGIN, ADMIN, () => limits);
  const svc = (siteId: string) => new ItemService({ db, siteId, keyProvider });
  const runOf = async (id: string): Promise<Run> => (await db.select().from(environmentMergeRuns).where(and(eq(environmentMergeRuns.siteId, ORIGIN), eq(environmentMergeRuns.id, id))))[0]!;
  const envRow = async (id: string) => (await db.select().from(environments).where(eq(environments.id, id)))[0]!;
  const tick = () => runEnvironmentApplyTick({ db, keyProvider }, { budgetMs: 30_000 });
  const settle = async (runId: string) => {
    for (let i = 0; i < 50; i++) {
      const run = await runOf(runId);
      if (run.status !== 'running') return run;
      // Let the detached first drive release its lease, then resume like the cron would.
      await db.update(environmentMergeRuns).set({ leaseUntil: new Date(0) }).where(and(eq(environmentMergeRuns.siteId, ORIGIN), eq(environmentMergeRuns.id, runId), sql`${environmentMergeRuns.leaseOwner} is null`));
      await tick();
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('apply did not finish');
  };
  const revisionsOf = async (runId: string, itemId: string) =>
    db
      .select({ id: revisions.id })
      .from(revisions)
      .where(and(eq(revisions.siteId, ORIGIN), eq(revisions.itemId, itemId), sql`${revisions.sources} @> ${JSON.stringify([{ mergeRunId: runId }])}::jsonb`));

  beforeAll(async () => {
    db = await connectDbIntegration('environments-apply-job');
  });
  afterAll(async () => {
    if (db) await h.cleanup();
  });
  beforeEach(async () => {
    limits = { ENVIRONMENTS_SYNC_APPLY_MAX_WRITES: '2' };
    await h.reset();
    const s = new SchemaService({ db, siteId: ORIGIN });
    await s.createCollection({ name: 'posts', label: 'Posts', primaryKeyType: 'string' });
    await s.createField('posts', { name: 'title', type: 'string', interface: 'input' });
    await s.createField('posts', { name: 'note', type: 'string', interface: 'input', encrypted: true });
    for (const id of IDS) await svc(ORIGIN).create('posts', { data: { id, title: id, note: `n-${id}` } });
  });

  it('a large promote answers 202 and the tick finishes it: every item once, lock released', async () => {
    const e = await h.fork('big');
    for (const id of IDS) await svc(e.siteId).patch('posts', id, { data: { title: `${id}-env` } });

    const res = await h.call('POST', '/environments/big/promote/content', { dryRun: false });
    expect(res.status).toBe(202);
    const data = res.json.data as { async: boolean; mergeRunId: string; status: string; progress: { done: number; total: number } };
    expect(data).toMatchObject({ async: true, status: 'running', progress: { done: 0, total: 5 } });
    // A second apply on the same origin meanwhile is refused.
    const busy = await h.call('POST', '/environments/big/promote/content', { dryRun: false });
    expect(busy.status).toBe(409);
    expect(busy.json.errors?.[0]?.code).toBe('ENVIRONMENT_BUSY');

    const run = await settle(data.mergeRunId);
    expect(run.status).toBe('succeeded');
    expect(run.counts).toMatchObject({ promoted: 5 });
    expect(run.job).toBeNull();
    for (const id of IDS) {
      expect((await revisionsOf(run.id, id)).length).toBe(1);
      const [row] = await db.select().from(items).where(and(eq(items.siteId, ORIGIN), eq(items.id, id)));
      expect(row!.data).toMatchObject({ title: `${id}-env` });
    }
    const after = await envRow(e.id);
    expect(after.status).toBe('ready');
    expect(after.leaseOwner).toBeNull();
    expect(after.mergedAt).toBeTruthy();

    const detail = await h.call('GET', `/environments/big/merge-runs/${run.id}`);
    expect(detail.json.data).toMatchObject({ status: 'succeeded', progress: { done: 5, total: 5 } });
  });

  it('a worker that dies after a write resumes without writing twice or duplicating revisions', async () => {
    const e = await h.fork('crash');
    for (const id of IDS) await svc(e.siteId).patch('posts', id, { data: { title: `${id}-env`, note: `secret-${id}` } });
    let writes = 0;
    let dead = false;
    const deps: ContentPromoteDeps = {
      db,
      systemDb: db,
      userId: ADMIN,
      keyProvider,
      principal: { type: 'user', siteId: ORIGIN, userId: ADMIN },
      syncApplyMaxWrites: 0,
      originItems: ({ environmentId, mergeRunId }) => {
        const s = new ItemService({ db, siteId: ORIGIN, keyProvider, provenance: { authorType: 'human', sources: [{ type: 'environment', environmentId, mergeRunId }] } });
        const patch = s.patch.bind(s);
        s.patch = (async (...args: Parameters<ItemService['patch']>) => {
          // The process dies after its 2nd write: the 3rd call never returns.
          if (writes >= 2) {
            dead = true;
            return new Promise(() => undefined);
          }
          const out = await patch(...args);
          writes++;
          return out;
        }) as ItemService['patch'];
        return s;
      },
    };
    const versionsBefore = new Map((await db.select({ id: items.id, version: items.version }).from(items).where(eq(items.siteId, ORIGIN))).map((v) => [v.id, v.version]));
    const started = await promoteContent(deps, await envRow(e.id), { dryRun: false });
    expect(started.async).toBe(true);
    void driveApply(deps, await envRow(e.id), started.mergeRunId!, { budgetMs: 60_000 });
    for (let i = 0; i < 200 && !dead; i++) await new Promise((r) => setTimeout(r, 20));
    expect(dead).toBe(true);
    const mid = await runOf(started.mergeRunId!);
    expect(mid.inFlight).toBe(true);
    expect(mid.cursor).toBe(0);

    // Its lease expires; the tick resumes the chunk in recovery mode.
    await db.update(environmentMergeRuns).set({ leaseUntil: new Date(Date.now() - 1_000) }).where(eq(environmentMergeRuns.id, started.mergeRunId!));
    await tick();
    const run = await runOf(started.mergeRunId!);
    expect(run.status).toBe('succeeded');
    const outcomes = run.outcomes as Array<{ itemId: string; outcome: string }>;
    expect(outcomes.filter((o) => o.outcome === 'promoted').map((o) => o.itemId).sort()).toEqual(IDS);
    for (const id of IDS) expect((await revisionsOf(run.id, id)).length).toBe(1);
    // Every origin version moved exactly once.
    const versions = await db.select({ id: items.id, version: items.version }).from(items).where(eq(items.siteId, ORIGIN));
    for (const v of versions) expect(v.version).toBe(versionsBefore.get(v.id)! + 1);
    const [p1] = await db.select().from(items).where(and(eq(items.siteId, ORIGIN), eq(items.id, 'p1')));
    expect(await svc(ORIGIN).decryptStoredData('posts', 'p1', p1!.data as Record<string, unknown>, p1!.dekWrapped)).toMatchObject({ title: 'p1-env', note: 'secret-p1' });
    expect((await envRow(e.id)).status).toBe('ready');
  });

  it('a merge with custom values runs in the background; the values are never stored in clear', async () => {
    const e = await h.fork('merge');
    for (const id of IDS) await svc(e.siteId).patch('posts', id, { data: { title: `${id}-env` } });
    await svc(ORIGIN).patch('posts', 'p1', { data: { title: 'p1-origin' } });
    const custom = 'custom-title-c0ffee';
    const res = await h.call('POST', '/environments/merge/merge', { dryRun: false, resolutions: { 'posts/p1': { title: { custom } } } });
    expect(res.status).toBe(202);
    const runId = (res.json.data as { mergeRunId: string }).mergeRunId;
    const stored = await runOf(runId);
    if (stored.job) expect(JSON.stringify(stored.job)).not.toContain(custom);
    const run = await settle(runId);
    expect(run.status).toBe('succeeded');
    expect(run.counts).toMatchObject({ promoted: 4, merged: 1 });
    const [p1] = await db.select().from(items).where(and(eq(items.siteId, ORIGIN), eq(items.id, 'p1')));
    expect(p1!.data).toMatchObject({ title: custom });
    // Undo data was captured by the background writes too.
    expect((run.outcomes as Array<{ revert?: unknown }>).every((o) => o.revert)).toBe(true);
  });

  it('a revoked principal stops the job: failed, lock released, nothing more written', async () => {
    const e = await h.fork('revoked');
    for (const id of IDS) await svc(e.siteId).patch('posts', id, { data: { title: `${id}-env` } });
    const deps: ContentPromoteDeps = {
      db,
      systemDb: db,
      userId: ADMIN,
      keyProvider,
      principal: { type: 'user', siteId: ORIGIN, userId: ADMIN },
      syncApplyMaxWrites: 0,
      originItems: () => svc(ORIGIN),
    };
    const started = await promoteContent(deps, await envRow(e.id), { dryRun: false });
    await db.delete(userSites).where(and(eq(userSites.siteId, ORIGIN), eq(userSites.userId, ADMIN)));
    await tick();
    const run = await runOf(started.mergeRunId!);
    expect(run.status).toBe('failed');
    expect(run.error).toMatch(/^PRINCIPAL_DENIED/);
    expect((await envRow(e.id)).status).toBe('ready');
    const titles = (await db.select({ data: items.data }).from(items).where(eq(items.siteId, ORIGIN))).map((r) => (r.data as { title: string }).title);
    expect(titles.some((t) => t.endsWith('-env'))).toBe(false);
  });

  it('an item edited in the environment after the plan is skipped, not written', async () => {
    const e = await h.fork('moved');
    for (const id of IDS) await svc(e.siteId).patch('posts', id, { data: { title: `${id}-env` } });
    const deps: ContentPromoteDeps = {
      db,
      systemDb: db,
      userId: ADMIN,
      keyProvider,
      principal: { type: 'user', siteId: ORIGIN, userId: ADMIN },
      syncApplyMaxWrites: 0,
      originItems: () => svc(ORIGIN),
    };
    const started = await promoteContent(deps, await envRow(e.id), { dryRun: false });
    await svc(e.siteId).patch('posts', 'p3', { data: { title: 'p3-later' } });
    await driveApply(deps, await envRow(e.id), started.mergeRunId!, { budgetMs: 60_000 });
    const run = await runOf(started.mergeRunId!);
    expect((run.outcomes as Array<{ itemId: string; outcome: string; reason?: string }>).find((o) => o.itemId === 'p3')).toMatchObject({ outcome: 'skipped', reason: 'ENVIRONMENT_CHANGED' });
    const [p3] = await db.select().from(items).where(and(eq(items.siteId, ORIGIN), eq(items.id, 'p3')));
    expect(p3!.data).toMatchObject({ title: 'p3' });
  });

  it('small applies stay synchronous (200 with every outcome)', async () => {
    limits = {};
    expect(SYNC_APPLY_MAX_WRITES).toBe(100);
    const e = await h.fork('small');
    await svc(e.siteId).patch('posts', 'p1', { data: { title: 'p1-env' } });
    const res = await h.call('POST', '/environments/small/promote/content', { dryRun: false });
    expect(res.status).toBe(200);
    expect(res.json.data).toMatchObject({ counts: { promoted: 1 } });
    expect((res.json.data as { async?: boolean }).async).toBeUndefined();
  });
});

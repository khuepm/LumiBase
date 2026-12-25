import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { auditLog, environmentMergeRuns, environments, items, revisions, type Database } from '@lumibase/database';
import { mergeContent } from '../merge';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import { ItemService } from '../../item-service';
import { SchemaService } from '../../schema-service';
import { envHarness, keyProvider } from './helpers';

/**
 * Three-way merge and undo on real Postgres (#853 Phase E, tasks 8–9, gate GE):
 * fields only one side changed merge without asking; a field both changed is
 * never written without a resolution, and one unresolved conflict means zero
 * writes (422); no base means every difference is a conflict; an undo restores
 * the origin exactly while nobody edited it since, and refuses item by item
 * when someone did.
 */

const ORIGIN = 'site_env_merge_origin';
const ADMIN = 'usr_env_merge_admin';

type Change = { key: string; field: string; locale?: string; origin?: unknown; env?: unknown; redacted?: string };
type PlanItem = { itemId: string; action: string; reason?: string; auto?: Change[]; conflicts?: Change[]; unresolved?: string[]; itemConflict?: string };
type Outcome = { itemId: string; outcome: string; reason?: string; revisionId?: string | null; revertible?: boolean };
type Result = { plan: { items: PlanItem[]; unresolved: number }; outcomes?: Outcome[]; mergeRunId?: string };

describe.skipIf(!hasDbIntegrationUrl)('Content Environments — three-way merge (DB integration)', () => {
  let db: Database;
  const h = envHarness(() => db, ORIGIN, ADMIN);
  const svc = (siteId: string) => new ItemService({ db, siteId, keyProvider });
  const row = async (siteId: string, id: string) => (await db.select().from(items).where(and(eq(items.siteId, siteId), eq(items.id, id))))[0];
  const plain = async (siteId: string, collection: string, id: string) => {
    const r = (await row(siteId, id))!;
    return svc(siteId).decryptStoredData(collection, id, r.data as Record<string, unknown>, r.dekWrapped);
  };
  const merge = async (key: string, body: Record<string, unknown>) => {
    const res = await h.call('POST', `/environments/${key}/merge`, body);
    return { status: res.status, data: res.json.data as Result, errors: res.json.errors };
  };
  const revert = async (key: string, runId: string) => h.call('POST', `/environments/${key}/merge-runs/${runId}/revert`, {});
  const item = (r: Result, id: string) => r.plan.items.find((i) => i.itemId === id)!;
  const outcomeOf = (r: Result, id: string) => r.outcomes!.find((o) => o.itemId === id);

  beforeAll(async () => {
    db = await connectDbIntegration('environments-merge');
  });
  afterAll(async () => {
    if (db) await h.cleanup();
  });
  beforeEach(async () => {
    await h.reset();
    // The origin translates into en + vi (#1164); a fork copies the setting.
    await db.execute(
      sql`INSERT INTO lumibase_settings (id, site_id, key, value) VALUES ('set_env_merge_loc', ${ORIGIN}, 'locales', ${JSON.stringify({ supported: ['en', 'vi'] })}::jsonb) ON CONFLICT DO NOTHING`,
    );
    const s = new SchemaService({ db, siteId: ORIGIN });
    await s.createCollection({ name: 'posts', label: 'Posts', primaryKeyType: 'string' });
    await s.createField('posts', { name: 'title', type: 'string', interface: 'input' });
    await s.createField('posts', { name: 'body', type: 'text', interface: 'input-multiline' });
    await s.createField('posts', { name: 'tags', type: 'json', interface: 'tags' });
    await s.createField('posts', { name: 'note', type: 'string', interface: 'input', encrypted: true });
    await s.createField('posts', { name: 'headline', type: 'json', interface: 'translatable-text' });
    const o = svc(ORIGIN);
    await o.create('posts', { data: { id: 'hello', title: 'Hello', body: 'b0', tags: ['a'], note: 'n0', headline: { en: 'Hi', vi: 'Chào' } } });
    await o.create('posts', { data: { id: 'bye', title: 'Bye', body: 'b0' } });
  });

  it('merges fields changed on different sides without asking; the base becomes the environment snapshot', async () => {
    const env = await h.fork('disjoint');
    await svc(env.siteId).patch('posts', 'hello', { data: { title: 'Env title', note: 'n-env', headline: { en: 'Hi', vi: 'Xin chào' } } });
    await svc(ORIGIN).patch('posts', 'hello', { data: { body: 'origin body', headline: { en: 'Hello there', vi: 'Chào' } } });

    const dry = await merge('disjoint', { dryRun: true });
    expect(dry.status).toBe(200);
    const p = item(dry.data, 'hello');
    expect(p.action).toBe('merge');
    expect(p.conflicts).toEqual([]);
    expect(p.auto!.map((a) => a.key).sort()).toEqual(['headline:vi', 'note', 'title']);
    expect(p.auto!.find((a) => a.key === 'note')).toMatchObject({ redacted: 'encrypted' });
    expect(p.auto!.find((a) => a.key === 'note')).not.toHaveProperty('env');

    const apply = await merge('disjoint', { dryRun: false });
    expect(apply.status).toBe(200);
    expect(outcomeOf(apply.data, 'hello')).toMatchObject({ outcome: 'merged', revertible: true });
    expect(await plain(ORIGIN, 'posts', 'hello')).toMatchObject({
      title: 'Env title',
      body: 'origin body',
      note: 'n-env',
      headline: { en: 'Hello there', vi: 'Xin chào' },
    });
    // Provenance names the environment and the run (Req 12.3).
    const [rev] = await db.select().from(revisions).where(and(eq(revisions.siteId, ORIGIN), eq(revisions.id, outcomeOf(apply.data, 'hello')!.revisionId!)));
    expect(rev!.sources).toEqual([{ type: 'environment', environmentId: env.id, mergeRunId: apply.data.mergeRunId }]);
    expect((await db.select().from(auditLog).where(and(eq(auditLog.siteId, ORIGIN), eq(auditLog.event, 'environment_merged')))).length).toBe(1);

    // The environment snapshot is the new base: origin-only changes are not
    // mistaken for something the environment wants undone.
    const again = await merge('disjoint', { dryRun: true });
    expect(again.data.plan.items.filter((i) => i.action !== 'unchanged' && i.action !== 'origin-only')).toEqual([]);
  });

  it('a field both sides changed is never written without a resolution: 422 and zero writes', async () => {
    const env = await h.fork('both');
    await svc(env.siteId).patch('posts', 'hello', { data: { title: 'Env title' } });
    await svc(env.siteId).patch('posts', 'bye', { data: { title: 'Env bye' } });
    await svc(ORIGIN).patch('posts', 'hello', { data: { title: 'Origin title' } });

    const dry = await merge('both', { dryRun: true });
    expect(item(dry.data, 'hello')).toMatchObject({ action: 'conflict', unresolved: ['title'] });
    expect(item(dry.data, 'hello').conflicts![0]).toMatchObject({ key: 'title', origin: 'Origin title', env: 'Env title' });

    const revBefore = (await db.select().from(revisions).where(eq(revisions.siteId, ORIGIN))).length;
    const refused = await merge('both', { dryRun: false });
    expect(refused.status).toBe(422);
    expect(refused.errors![0]).toMatchObject({ code: 'UNRESOLVED_CONFLICTS' });
    // Zero writes: not even the clean promote of `bye`.
    expect((await row(ORIGIN, 'bye'))!.data).toMatchObject({ title: 'Bye' });
    expect((await row(ORIGIN, 'hello'))!.data).toMatchObject({ title: 'Origin title' });
    expect((await db.select().from(revisions).where(eq(revisions.siteId, ORIGIN))).length).toBe(revBefore);
    expect(await db.select().from(environmentMergeRuns).where(eq(environmentMergeRuns.environmentId, env.id))).toEqual([]);

    const custom = await merge('both', { dryRun: false, resolutions: { 'posts/hello': { title: { custom: 'Both titles' } } } });
    expect(custom.status).toBe(200);
    expect(outcomeOf(custom.data, 'hello')).toMatchObject({ outcome: 'merged' });
    expect(outcomeOf(custom.data, 'bye')).toMatchObject({ outcome: 'promoted' });
    expect((await row(ORIGIN, 'hello'))!.data).toMatchObject({ title: 'Both titles' });
  });

  it('keeping the origin settles the conflict without writing', async () => {
    const env = await h.fork('keep');
    await svc(env.siteId).patch('posts', 'hello', { data: { title: 'Env title' } });
    await svc(ORIGIN).patch('posts', 'hello', { data: { title: 'Origin title' } });
    const { version } = (await row(ORIGIN, 'hello'))!;
    const res = await merge('keep', { dryRun: false, resolutions: { 'posts/hello': { title: 'origin' } } });
    expect(res.status).toBe(200);
    expect(outcomeOf(res.data, 'hello')).toMatchObject({ outcome: 'merged', reason: 'NOTHING_TO_WRITE', revertible: false });
    expect((await row(ORIGIN, 'hello'))!.version).toBe(version);
  });

  it('item-level conflicts: an environment delete of an item the origin changed needs a choice', async () => {
    const env = await h.fork('itemlevel');
    await svc(env.siteId).softDelete('posts', 'bye');
    await svc(ORIGIN).patch('posts', 'bye', { data: { title: 'Origin bye' } });
    const dry = await merge('itemlevel', { dryRun: true });
    expect(item(dry.data, 'bye')).toMatchObject({ itemConflict: 'ENV_DELETED_ORIGIN_CHANGED', unresolved: ['$item'] });
    const res = await merge('itemlevel', { dryRun: false, resolutions: { 'posts/bye': { $item: 'environment' } } });
    expect(outcomeOf(res.data, 'bye')).toMatchObject({ outcome: 'deleted' });
    expect((await row(ORIGIN, 'bye'))!.deletedAt).toBeTruthy();
  });

  it('without a base every difference is a conflict', async () => {
    const env = await h.fork('nobase');
    await svc(env.siteId).patch('posts', 'hello', { data: { title: 'Env title' } });
    await svc(ORIGIN).patch('posts', 'hello', { data: { body: 'origin body' } });
    await db.execute(`UPDATE lumibase_environment_lineage SET base_hash = NULL, base_snapshot = NULL WHERE environment_id = '${env.id}'` as never);
    const dry = await merge('nobase', { dryRun: true });
    const p = item(dry.data, 'hello');
    expect(p.action).toBe('conflict');
    expect(p.conflicts!.map((c) => c.key).sort()).toEqual(['body', 'title']);
    expect(p.conflicts!.every((c) => (c as { reason?: string }).reason === 'BASE_MISSING')).toBe(true);
  });

  it('undo restores the origin exactly; an item edited since is a conflict and is left alone', async () => {
    const env = await h.fork('undo');
    await svc(env.siteId).patch('posts', 'hello', { data: { title: 'Env title', note: 'n-env' } });
    await svc(env.siteId).patch('posts', 'bye', { data: { title: 'Env bye' } });
    await svc(env.siteId).create('posts', { data: { id: 'fresh', title: 'Fresh' } });
    await svc(ORIGIN).patch('posts', 'hello', { data: { body: 'origin body' } });
    const before = await plain(ORIGIN, 'posts', 'hello');
    const beforeBye = await plain(ORIGIN, 'posts', 'bye');

    const run = await merge('undo', { dryRun: false });
    expect(run.status).toBe(200);
    expect(outcomeOf(run.data, 'fresh')).toMatchObject({ outcome: 'created' });
    // Someone edits `bye` after the merge: its undo must not clobber that.
    await svc(ORIGIN).patch('posts', 'bye', { data: { body: 'edited after' } });

    const undo = await revert('undo', run.data.mergeRunId!);
    expect(undo.status).toBe(200);
    const outcomes = (undo.json.data as { outcomes: Outcome[] }).outcomes;
    expect(outcomes.find((o) => o.itemId === 'hello')).toMatchObject({ outcome: 'reverted' });
    expect(outcomes.find((o) => o.itemId === 'bye')).toMatchObject({ outcome: 'conflict', reason: 'ORIGIN_CHANGED' });
    expect(outcomes.find((o) => o.itemId === 'fresh')).toMatchObject({ outcome: 'reverted' });

    const after = await plain(ORIGIN, 'posts', 'hello');
    expect({ ...after, id: undefined }).toEqual({ ...before, id: undefined });
    expect(await plain(ORIGIN, 'posts', 'bye')).toMatchObject({ ...beforeBye, title: 'Env bye', body: 'edited after' });
    expect((await row(ORIGIN, 'fresh'))!.deletedAt).toBeTruthy();

    const runs = await db.select().from(environmentMergeRuns).where(eq(environmentMergeRuns.environmentId, env.id));
    expect(runs.find((r) => r.id === run.data.mergeRunId)!.status).toBe('reverted');
    expect(runs.find((r) => r.kind === 'revert')).toBeTruthy();
    // A run is undone once.
    expect((await revert('undo', run.data.mergeRunId!)).status).toBe(409);

    // The listing never exposes undo data (previous values, sealed secrets).
    const list = await h.call('GET', '/environments/undo/merge-runs');
    expect(JSON.stringify(list.json.data)).not.toContain('beforeSealed');
    expect(JSON.stringify(list.json.data)).not.toContain('"before"');
  });

  it('a dry run reads which fields the caller may see in one batch, not one detail per conflict', async () => {
    const env = await h.fork('batch');
    for (const id of ['hello', 'bye']) {
      await svc(env.siteId).patch('posts', id, { data: { body: `${id}-env` } });
      await svc(ORIGIN).patch('posts', id, { data: { body: `${id}-origin` } });
    }
    const detail = vi.spyOn(ItemService.prototype, 'detail');
    const batch = vi.spyOn(ItemService.prototype, 'readableFieldNames');
    try {
      const dry = await merge('batch', { dryRun: true });
      expect(dry.status).toBe(200);
      expect(item(dry.data, 'hello').conflicts!.map((c) => c.key)).toEqual(['body']);
      expect(item(dry.data, 'bye').conflicts!.map((c) => c.key)).toEqual(['body']);
      expect(detail).not.toHaveBeenCalled();
      expect(batch).toHaveBeenCalledTimes(1);
      expect(batch.mock.calls[0]![1]).toEqual(expect.arrayContaining(['hello', 'bye']));
    } finally {
      detail.mockRestore();
      batch.mockRestore();
    }
  });

  it('a field the caller may not read shows that it differs, never its values', async () => {
    const env = await h.fork('masked');
    await svc(env.siteId).patch('posts', 'hello', { data: { body: 'env body', title: 'env title' } });
    await svc(ORIGIN).patch('posts', 'hello', { data: { body: 'origin body', title: 'origin title' } });
    const [row] = await db.select().from(environments).where(eq(environments.id, env.id));
    const dry = await mergeContent(
      {
        db,
        systemDb: db,
        userId: ADMIN,
        keyProvider,
        originItems: () => {
          const s = svc(ORIGIN);
          // The caller's role masks everything but `title`.
          s.readableFieldNames = async (_c, ids) => new Map(ids.map((id) => [id, new Set(['title'])]));
          return s;
        },
      },
      row!,
      { dryRun: true },
    );
    const conflicts = dry.plan.items.find((i) => i.itemId === 'hello')!.conflicts!;
    expect(conflicts.find((c) => c.key === 'body')).toMatchObject({ key: 'body', redacted: 'hidden' });
    expect(JSON.stringify(conflicts.find((c) => c.key === 'body'))).not.toContain('origin body');
    expect(conflicts.find((c) => c.key === 'title')).toMatchObject({ origin: 'origin title', env: 'env title' });
  });
});

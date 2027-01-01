import { and, asc, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { featureChanges, organizations, schema, settings, type Database } from '@lumibase/database';
import { createSiteScopedSql, type CacheProvider } from '@lumibase/runtime';
import { connectDbIntegration, dbIntegrationUrl, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import { provisionSite } from '../../../services/site-provisioning';
import { createRlsTestDatabase, type RlsTestDatabase } from '../../../test-utils/rls-roles';
import { defineReleaseFlags, type ReleaseFlagDefinition } from '../../release-flags/registry';
import { loadSiteReleaseValues, resetReleaseFlagStateForTests, siteReleaseCacheKey } from '../../release-flags/service';
import { defineFeatureCatalog } from '../catalog';
import { FeatureChangeService, lockFeatureChanges, type FeatureActor, type FeatureApplyInput, type FeatureChangeDeps } from '../change-service';
import type { CmsFeatureDescriptor } from '../types';

/**
 * Applying, recording and undoing feature changes, in a database of its own so
 * a test can take the history table away or make its insert fail for real.
 */

const A = 'site_fc_change_a', B = 'site_fc_change_b';
const PERSON: FeatureActor = { type: 'user', userId: 'u1', human: true };
const API_KEY: FeatureActor = { type: 'api_key', apiKeyId: 'k1', human: false };

const flag = (key: string, patch: Partial<ReleaseFlagDefinition> = {}): ReleaseFlagDefinition => ({
  key, description: 'd', stage: 'ga', siteToggle: true, siteDefault: false, owner: '#1', removeBy: '2099-01-01', ...patch,
});
const registry = defineReleaseFlags([
  flag('old', { siteSetting: { key: 'legacy', field: 'on' } }),
  flag('old.gate', { siteSetting: { key: 'legacy', field: 'gate' }, humanOnly: true }),
  flag('new'), flag('other'), flag('dark', { stage: 'dark' }), flag('gate', { humanOnly: true }),
]);
let duringChecks: (() => Promise<void>) | null = null;
const feature = (key: string, patch: Partial<CmsFeatureDescriptor> = {}): CmsFeatureDescriptor => ({
  key, title: 't', description: 'd', owner: '#1', schemaVersion: 3, docs: 'x.md',
  config: [], dependsOn: [], requires: {}, checks: [], disable: { effect: 'stops', retainsData: true }, ...patch,
});
const catalog = defineFeatureCatalog([
  feature('old', {
    flag: 'old', subFlags: ['old.gate'],
    config: [
      { id: 'limit', settingsKey: 'legacy', field: 'limit', schema: z.number().min(1).nullable(), default: 10, description: 'd', agentProposable: true },
      { id: 'guard', settingsKey: 'legacy', field: 'guard', schema: z.number(), default: 1, description: 'd', agentProposable: false },
    ],
    cacheKeys: (siteId) => [`own:${siteId}`],
  }),
  feature('new', {
    flag: 'new',
    checks: [{
      id: 'own', title: 't', phases: ['preflight'],
      run: async () => {
        await duringChecks?.();
        return { status: 'pass' };
      },
    }],
  }),
  feature('strict', { flag: 'other', checks: [{ id: 'no', title: 't', phases: ['preflight'], run: async ({ proposed }) => (proposed.other ? { status: 'fail', code: 'NO', message: 'm' } : { status: 'pass' }) }] }),
  feature('dark', { flag: 'dark' }),
  feature('gate', { flag: 'gate' }),
], registry);

function memoryCache() {
  const data = new Map<string, unknown>();
  const cache = {
    get: vi.fn(async (key: string) => data.get(key) ?? null),
    set: vi.fn(async (key: string, value: string) => void data.set(key, JSON.parse(value))),
    delete: vi.fn(async (key: string) => void data.delete(key)),
  };
  return { data, ...cache, provider: cache as unknown as CacheProvider };
}

describe.skipIf(!hasDbIntegrationUrl)('FeatureChangeService', () => {
  let fx: RlsTestDatabase, ownerSql: ReturnType<typeof postgres>, appSql: ReturnType<typeof postgres>, db: Database;
  const service = (deps: Partial<FeatureChangeDeps> = {}) =>
    new FeatureChangeService({ db, systemDb: db, siteId: A, cache: null, env: {}, catalog, registry, cmsVersion: '9.9.9', ...deps });
  const change = (featureKey: string, input: Partial<FeatureApplyInput>, deps?: Partial<FeatureChangeDeps>) =>
    service(deps).apply({ featureKey, source: 'rest_catalog', actor: PERSON, ...input });
  const stored = async (key: string, site = A) =>
    (await db.select().from(settings).where(and(eq(settings.siteId, site), eq(settings.key, key))))[0]?.value;
  const store = (key: string, value: unknown, conn: Database = db) =>
    conn.insert(settings).values({ siteId: A, key, value, scope: 'site' })
      .onConflictDoUpdate({ target: [settings.siteId, settings.key], set: { value } });
  const rows = (site = A) => db.select().from(featureChanges).where(eq(featureChanges.siteId, site)).orderBy(asc(featureChanges.id));
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  beforeAll(async () => {
    await connectDbIntegration('feature-changes');
    fx = await createRlsTestDatabase(dbIntegrationUrl!);
    ownerSql = postgres(fx.ownerUrl, { max: 6, prepare: false, onnotice: () => {} });
    appSql = postgres(fx.appUrl, { max: 2, prepare: false, onnotice: () => {} });
    db = drizzle(ownerSql, { schema }) as unknown as Database;
    const [org] = await db.select({ id: organizations.id }).from(organizations).where(eq(organizations.slug, 'default'));
    for (const id of [A, B]) await provisionSite(db, { id, name: id, organizationId: org!.id });
    await db.execute(sql`ALTER TABLE lumibase_feature_changes ADD CONSTRAINT test_refuse CHECK (reason IS DISTINCT FROM 'refuse')`);
  }, 60_000);
  afterAll(async () => {
    await appSql?.end({ timeout: 1 });
    await ownerSql?.end({ timeout: 1 });
    await fx?.drop();
  });
  beforeEach(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    duringChecks = null;
    resetReleaseFlagStateForTests();
    await db.delete(settings);
    await db.delete(featureChanges);
  });
  afterEach(() => vi.restoreAllMocks());

  describe('apply', () => {
    it('writes a switch where the feature reads it, leaves its neighbours, and records before and after', async () => {
      await store('legacy', { on: false, untouched: [1] });
      const result = await change('old', { flags: { old: true }, reason: 'because', approvalId: 'ap1', requestedBy: { agent: 'mcp', userId: 'u9' } });
      expect(result.feature).toMatchObject({ key: 'old', enabled: true });
      await change('new', { flags: { new: true } });
      await change('new', { flags: { new: null } });
      expect(await stored('legacy')).toEqual({ on: true, untouched: [1] });
      expect(await stored('release.flags')).toEqual({});
      const history = await rows();
      expect(history.map((r) => r.targets)).toEqual([
        [{ type: 'flag', key: 'old', before: false, after: true }],
        [{ type: 'flag', key: 'new', before: null, after: true }],
        [{ type: 'flag', key: 'new', before: true, after: null }],
      ]);
      expect(history[0]).toMatchObject({
        id: result.change.id, siteId: A, featureKey: 'old', kind: 'change', source: 'rest_catalog', reason: 'because', approvalId: 'ap1',
        actorType: 'user', actorUserId: 'u1', requestedByAgent: 'mcp', requestedByUserId: 'u9', descriptorSchemaVersion: 3, cmsVersion: '9.9.9',
      });
      expect(await rows(B)).toEqual([]);
      expect(await stored('legacy', B)).toBeUndefined();
    });

    it('sets, nulls and unsets a config field; null is a value', async () => {
      const targets = async () => (await rows()).at(-1)!.targets[0];
      const at = { type: 'config', id: 'limit', settingsKey: 'legacy', field: 'limit' };
      await change('old', { config: { limit: 5 } });
      expect(await targets()).toEqual({ ...at, after: 5 });
      await change('old', { config: { limit: null } });
      expect(await targets()).toEqual({ ...at, before: 5, after: null });
      expect(await stored('legacy')).toEqual({ limit: null });
      await change('old', { unset: ['limit'] });
      expect(await targets()).toEqual({ ...at, before: null });
      expect(await stored('legacy')).toEqual({});
    });

    it.each([
      ['a value its schema refuses', 'old', { config: { limit: 0 } }, 'CONFIG_INVALID'],
      ['a feature the deployment has not released', 'dark', { flags: { dark: true } }, 'FLAG_NOT_RELEASED'],
      ['a name the feature does not have', 'old', { flags: { new: true } }, 'UNKNOWN_TARGET'],
      ['a failing check of the feature', 'strict', { flags: { other: true } }, 'NO'],
    ])('refuses %s and writes nothing', async (_name, key, input, code) => {
      await expect(change(key, input)).rejects.toMatchObject({
        code: 'PREFLIGHT_FAILED', status: 409, meta: { findings: expect.arrayContaining([expect.objectContaining({ code, severity: 'blocker' })]) },
      });
      expect(await db.select().from(settings)).toEqual([]);
      expect(await rows()).toEqual([]);
    });

    it('NO_CHANGE when nothing would be different', async () => {
      await store('legacy', { on: true });
      await expect(change('old', { flags: { old: true } })).rejects.toMatchObject({ code: 'NO_CHANGE', status: 409 });
      await expect(change('old', {})).rejects.toMatchObject({ code: 'NO_CHANGE' });
      expect(await rows()).toEqual([]);
    });

    it('records only the targets that really changed', async () => {
      await store('legacy', { on: true });
      await change('old', { flags: { old: true }, config: { limit: 4 } });
      expect((await rows())[0]!.targets).toEqual([expect.objectContaining({ id: 'limit' })]);
    });
  });

  describe('a change based on old values', () => {
    it('is refused by its fingerprint', async () => {
      const input = { config: { limit: 5 } };
      const { fingerprint } = await service().preflight('old', input);
      await change('old', { flags: { old: true } }); // another target: still good
      await change('old', { ...input, expectedFingerprint: fingerprint });
      await expect(change('old', { config: { limit: 6 }, expectedFingerprint: fingerprint })).rejects.toMatchObject({ code: 'STALE_PROPOSAL', status: 409 });
      expect(await stored('legacy')).toEqual({ on: true, limit: 5 });
    });

    it('is refused when a value moves between the checks and the lock', async () => {
      await store('release.flags', { new: false });
      duringChecks = async () => void (await store('release.flags', { new: null }));
      await expect(change('new', { flags: { new: true } })).rejects.toMatchObject({ code: 'STALE_PROPOSAL' });
      expect(await stored('release.flags')).toEqual({ new: null });
      expect(await rows()).toEqual([]);
    });
  });

  describe('two at once', () => {
    it('into two fields of one object: both arrive, both are recorded', async () => {
      await Promise.all([change('old', { flags: { old: true } }), change('old', { config: { limit: 7 } })]);
      expect(await stored('legacy')).toEqual({ on: true, limit: 7 });
      expect(await rows()).toHaveLength(2);
    });

    it('waits for whoever holds the lock of the site, but not of another site', async () => {
      let settled = false;
      let waiting!: Promise<unknown>;
      await db.transaction(async (tx) => {
        await lockFeatureChanges(tx as unknown as Database, A);
        waiting = change('old', { config: { limit: 5 } }).then((r) => r, (e) => e).finally(() => (settled = true));
        await change('old', { config: { limit: 1 } }, { siteId: B });
        await pause(300);
        expect(settled).toBe(false);
        await store('legacy', { limit: 9 }, tx as unknown as Database);
      });
      expect(await waiting).toMatchObject({ code: 'STALE_PROPOSAL' });
      expect(await stored('legacy')).toEqual({ limit: 9 });
    });

    it('waits for a writer that only holds the row', async () => {
      await store('legacy', { limit: 1 });
      let waiting!: Promise<unknown>;
      await db.transaction(async (tx) => {
        await store('legacy', { limit: 2 }, tx as unknown as Database);
        waiting = change('old', { config: { limit: 5 } }).then((r) => r, (e) => e);
        await pause(300);
      });
      expect(await waiting).toMatchObject({ code: 'STALE_PROPOSAL' });
      expect(await stored('legacy')).toEqual({ limit: 2 });
    });
  });

  describe('history and value belong together', () => {
    it('a change that cannot be recorded is not made, and the cache never sees it', async () => {
      const cache = memoryCache();
      const announced = vi.fn();
      await expect(change('new', { flags: { new: true }, reason: 'refuse' }, { cache: cache.provider, onSettingChange: announced, audit: announced }))
        .rejects.toMatchObject({ code: 'HISTORY_UNAVAILABLE', status: 503 });
      expect(await db.select().from(settings)).toEqual([]);
      expect(cache.set.mock.calls.filter(([key]) => key === siteReleaseCacheKey(A))).toEqual([]);
      expect(announced).not.toHaveBeenCalled();
    });

    it('a change that fails to commit leaves no history of something that never happened', async () => {
      await db.execute(sql`CREATE FUNCTION fail_at_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no'; END $$`);
      await db.execute(sql`CREATE CONSTRAINT TRIGGER fail_at_commit AFTER INSERT OR UPDATE ON lumibase_settings
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fail_at_commit()`);
      try {
        await expect(change('new', { flags: { new: true } })).rejects.toThrow();
        expect(await rows()).toEqual([]);
        expect(await stored('release.flags')).toBeUndefined();
      } finally {
        await db.execute(sql`DROP FUNCTION fail_at_commit() CASCADE`);
      }
    });

    it('without the history table only the route that predates it still writes', async () => {
      await db.execute(sql`ALTER TABLE lumibase_feature_changes RENAME TO away`);
      try {
        await expect(change('new', { flags: { new: true } })).rejects.toMatchObject({ code: 'HISTORY_UNAVAILABLE' });
        expect(await stored('release.flags')).toBeUndefined();
        await service().applyFlags({ new: true }, { actor: PERSON });
        expect(await stored('release.flags')).toEqual({ new: true });
      } finally {
        await db.execute(sql`ALTER TABLE away RENAME TO lumibase_feature_changes`);
      }
    });
  });

  it('after the commit: cache rewritten, own cache keys dropped, event and audit sent; a failure there changes nothing', async () => {
    const cache = memoryCache();
    cache.data.set(`own:${A}`, 1);
    await loadSiteReleaseValues(db, cache.provider, A, registry);
    const events: unknown[] = [], audits: unknown[] = [];
    const deps = { cache: cache.provider, onSettingChange: (e: unknown) => void events.push(e), audit: async (...a: unknown[]) => void audits.push(a) };
    const { change: row } = await change('old', { flags: { old: true }, config: { limit: 3 } }, deps);
    expect(await loadSiteReleaseValues(db, cache.provider, A, registry)).toEqual({ old: true });
    expect(cache.data.has(`own:${A}`)).toBe(false);
    expect(events).toEqual([{ key: 'legacy', operation: 'update', value: { on: true, limit: 3 } }]);
    expect(audits).toEqual([['feature.change_applied', { changeId: row.id, featureKey: 'old', source: 'rest_catalog' }]]);

    const broken = { ...deps, onSettingChange: () => { throw new Error('x'); }, audit: async () => { throw new Error('y'); } };
    await expect(change('old', { config: { limit: 4 } }, broken)).resolves.toMatchObject({ change: { featureKey: 'old' } });
  });

  describe('what only a person may change', () => {
    it('an API key may tighten a gate but not loosen it', async () => {
      await expect(change('gate', { flags: { gate: true }, actor: API_KEY })).rejects.toMatchObject({ code: 'HUMAN_REQUIRED', status: 403 });
      expect(await stored('release.flags')).toBeUndefined();
      await change('gate', { flags: { gate: true } });
      await change('gate', { flags: { gate: false }, actor: API_KEY });
      expect((await rows()).at(-1)).toMatchObject({ actorType: 'api_key', actorApiKeyId: 'k1' });
      await expect(service().applyFlags({ gate: true, new: true }, { actor: API_KEY })).rejects.toMatchObject({ code: 'HUMAN_REQUIRED' });
      expect(await stored('release.flags')).toEqual({ gate: false });
    });

    it('an API key may change a guarded config field in no direction', async () => {
      await store('legacy', { guard: 5 });
      for (const input of [{ config: { guard: 9 } }, { config: { guard: 1 } }, { unset: ['guard'] }]) {
        await expect(change('old', { ...input, actor: API_KEY }), JSON.stringify(input)).rejects.toMatchObject({ code: 'HUMAN_REQUIRED' });
      }
      await change('old', { config: { limit: 2 }, actor: API_KEY });
      await change('old', { config: { guard: 9 } });
    });

    it('an agent may change neither, in no direction, even when a person approved', async () => {
      await store('release.flags', { gate: true });
      await store('legacy', { guard: 5 });
      for (const [key, input] of [
        ['gate', { flags: { gate: false } }], ['gate', { flags: { gate: null } }],
        ['old', { flags: { 'old.gate': true } }], ['old', { config: { guard: 9 } }],
      ] as const) {
        await expect(change(key, { ...input, source: 'agent_approval' }), JSON.stringify(input)).rejects.toMatchObject({ code: 'HUMAN_ONLY_SWITCH', status: 403 });
      }
      await change('new', { flags: { new: true }, source: 'agent_approval' });
    });
  });

  describe('applyFlags', () => {
    it('writes all or nothing, one row per feature, and accepts a repeated choice', async () => {
      const results = await service().applyFlags({ old: true, 'old.gate': true, new: true }, { actor: PERSON });
      expect(results.map((r) => [r.feature.key, r.change.source, r.change.targets.length])).toEqual([['old', 'rest_flags', 2], ['new', 'rest_flags', 1]]);
      expect(await service().applyFlags({ old: true, new: true }, { actor: PERSON })).toEqual([]);
      expect(await rows()).toHaveLength(2);
    });
    it('keeps what the route did before: no preflight', async () => {
      await service().applyFlags({ dark: true, other: true }, { actor: PERSON });
      expect(await stored('release.flags')).toEqual({ dark: true, other: true });
    });
  });

  describe('rollback', () => {
    const undo = (id: string, deps?: Partial<FeatureChangeDeps>, origin: Partial<FeatureApplyInput> = {}) =>
      service(deps).rollback(id, { source: 'rest_catalog', actor: PERSON, reason: 'undo', ...origin });

    it('restores every value, absent ones too, as a new row, and can itself be undone', async () => {
      await store('legacy', { limit: null, keep: 1 });
      const { change: made } = await change('old', { flags: { old: true }, config: { limit: 5, guard: 2 } });
      const { change: undone } = await undo(made.id);
      expect(await stored('legacy')).toEqual({ limit: null, keep: 1 });
      expect(undone).toMatchObject({ kind: 'rollback', revertsChangeId: made.id, reason: 'undo' });
      await undo(undone.id);
      expect(await stored('legacy')).toEqual({ on: true, limit: 5, guard: 2, keep: 1 });
      expect(await rows()).toHaveLength(3);
    });

    it('is refused once a value has moved on', async () => {
      const { change: made } = await change('old', { flags: { old: true }, config: { limit: 5 } });
      await change('old', { config: { limit: 6 } });
      await expect(undo(made.id)).rejects.toMatchObject({ code: 'ROLLBACK_CONFLICT', status: 409, meta: { targets: ['limit'] } });
      expect(await stored('legacy')).toEqual({ on: true, limit: 6 });
    });

    it('happens once, also when two people ask at the same moment', async () => {
      const { change: made } = await change('new', { flags: { new: true } });
      const results = await Promise.allSettled([undo(made.id), undo(made.id)]);
      expect(results.map((r) => (r.status === 'fulfilled' ? 'done' : r.reason.code)).sort()).toEqual(['ALREADY_ROLLED_BACK', 'done']);
      // Even after the value has come back to where the change left it.
      await change('new', { flags: { new: true } });
      await expect(undo(made.id)).rejects.toMatchObject({ code: 'ALREADY_ROLLED_BACK' });
    });

    it('does not find the change of another site', async () => {
      const { change: made } = await change('new', { flags: { new: true } });
      const unknown = await undo('nope').catch((e) => e);
      expect(await undo(made.id, { siteId: B }).catch((e) => e)).toEqual(unknown);
      expect(unknown).toMatchObject({ code: 'CHANGE_NOT_FOUND', status: 404 });
    });

    it('still switches off what the deployment has withdrawn since, and does not switch it back on', async () => {
      const { change: on } = await change('new', { flags: { new: true } });
      const env = { LUMIBASE_RELEASE_FLAGS: 'new=off' };
      const { change: off } = await undo(on.id, { env });
      expect(await stored('release.flags')).toEqual({});
      await expect(undo(off.id, { env })).rejects.toMatchObject({ code: 'PREFLIGHT_FAILED' });
    });

    it('is not held up by the feature its own checks', async () => {
      await service().applyFlags({ other: true }, { actor: PERSON });
      const { change: off } = await change('strict', { flags: { other: false } });
      await undo(off.id);
      expect(await stored('release.flags')).toEqual({ other: true });
    });

    it('does not get an API key or an agent past a gate', async () => {
      await change('gate', { flags: { gate: true } });
      const { change: off } = await change('gate', { flags: { gate: false } });
      await expect(undo(off.id, {}, { actor: API_KEY })).rejects.toMatchObject({ code: 'HUMAN_REQUIRED' });
      await expect(undo(off.id, {}, { source: 'agent_approval' })).rejects.toMatchObject({ code: 'HUMAN_ONLY_SWITCH' });
    });
  });

  it('history: newest first, by feature, page by page, own site only', async () => {
    for (const limit of [1, 2, 3]) await change('old', { config: { limit } });
    await change('new', { flags: { new: true } });
    await change('new', { flags: { new: true } }, { siteId: B });
    const all = await rows();
    const first = await service().history({ limit: 3 });
    expect(first.changes.map((r) => r.id)).toEqual(all.map((r) => r.id).reverse().slice(0, 3));
    const second = await service().history({ limit: 3, cursor: first.nextCursor! });
    expect(second).toMatchObject({ changes: [{ id: all[0]!.id }], nextCursor: null });
    expect((await service().history({ limit: 9, feature: 'old' })).changes).toHaveLength(3);
  });

  it('works on a row-level-security connection', async () => {
    const scoped = drizzle(createSiteScopedSql(appSql, A), { schema }) as unknown as Database;
    const { change: made } = await change('new', { flags: { new: true } }, { db: scoped });
    await service({ db: scoped }).rollback(made.id, { source: 'rest_catalog', actor: PERSON });
    await expect(change('new', { flags: { new: true }, reason: 'refuse' }, { db: scoped })).rejects.toMatchObject({ code: 'HISTORY_UNAVAILABLE' });
    expect(await stored('release.flags')).toEqual({});
    expect(await rows()).toHaveLength(2);
  });
});

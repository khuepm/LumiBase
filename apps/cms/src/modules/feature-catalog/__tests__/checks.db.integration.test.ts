import { count, eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { FeatureCheckOutcome, FeatureRuntimeProvider } from '@lumibase/contracts/feature-catalog';
import { auditLog, featureChanges, migrationJournal, settings, sites, type Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import { defineReleaseFlags, type ReleaseFlagDefinition } from '../../release-flags/registry';
import { resetReleaseFlagStateForTests } from '../../release-flags/service';
import * as upgrade from '../../upgrade/service';
import { defineFeatureCatalog } from '../catalog';
import type { FeatureChangeInput } from '../change';
import { FeatureCatalogService } from '../service';
import type { CmsFeatureDescriptor } from '../types';

const A = 'site_fc_check_a', B = 'site_fc_check_b';
const NEWEST = migrationJournal.at(-1)!.tag;

const flag = (key: string, patch: Partial<ReleaseFlagDefinition> = {}): ReleaseFlagDefinition => ({
  key, description: 'd', stage: 'ga', siteToggle: true, siteDefault: false, owner: '#1', removeBy: '2099-01-01', ...patch,
});
const registry = defineReleaseFlags([
  flag('base'), flag('mail'), flag('mail.extra'), flag('dark', { stage: 'dark' }), flag('gate', { humanOnly: true }),
  flag('fixed', { siteToggle: false }),
]);
const feature = (key: string, patch: Partial<CmsFeatureDescriptor> = {}): CmsFeatureDescriptor => ({
  key, title: 't', description: 'd', owner: '#1', schemaVersion: 1, docs: 'x.md',
  config: [], dependsOn: [], requires: {}, checks: [], disable: { effect: 'stops', retainsData: true }, ...patch,
});
const check = (id: string, run: CmsFeatureDescriptor['checks'][number]['run']): CmsFeatureDescriptor['checks'][number] => ({
  id, title: id, phases: ['preflight', 'verify'], run,
});
const mail = feature('mail', {
  flag: 'mail',
  subFlags: ['mail.extra'],
  dependsOn: [{ feature: 'base', reason: 'r' }],
  requires: {
    migrations: [NEWEST],
    env: [{ name: 'FC_TEST_KEY', when: 'enabled', reason: 'r' }],
    providers: ['search'],
  },
  config: [
    { id: 'limit', settingsKey: 'mail', field: 'limit', schema: z.number().min(1).nullable(), default: 10, description: 'd', agentProposable: true },
    { id: 'guard', settingsKey: 'mail', field: 'guard', schema: z.boolean(), default: true, description: 'd', agentProposable: false },
  ],
});
const NEEDS = ['DEPENDENCY_DISABLED', 'ENV_MISSING', 'MIGRATION_PENDING', 'PROVIDER_MISSING'];

describe.skipIf(!hasDbIntegrationUrl)('feature checks', () => {
  let db: Database;
  let provider: boolean | null = true;
  const make = (features: CmsFeatureDescriptor[], opts: { site?: string; env?: Record<string, unknown> } = {}) =>
    new FeatureCatalogService({
      db, systemDb: db, siteId: opts.site ?? A, cache: null, env: opts.env ?? {},
      catalog: defineFeatureCatalog(features, registry), registry,
      probeProvider: async (_name: FeatureRuntimeProvider) => provider,
    });
  const mailService = (env: Record<string, unknown> = {}) => make([feature('base', { flag: 'base' }), mail], { env });
  const store = (site: string, key: string, value: unknown) =>
    db.insert(settings).values({ siteId: site, key, value, scope: 'site' })
      .onConflictDoUpdate({ target: [settings.siteId, settings.key], set: { value } });
  const severities = (findings: readonly { code: string; severity: string }[], codes = NEEDS) =>
    Object.fromEntries(findings.filter((f) => codes.includes(f.code)).map((f) => [f.code, f.severity]).sort());
  const codes = async (service: FeatureCatalogService, key: string, change?: FeatureChangeInput, agent = false) =>
    (await service.preflight(key, change, { agent })).findings.map((f) => f.code);
  const migrations = (pending: string[] | null) =>
    vi.spyOn(upgrade, 'readMigrationStatus').mockResolvedValue(pending && { pending, databaseAhead: false });

  beforeAll(async () => {
    db = await connectDbIntegration('feature-catalog-checks');
    const org = sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`;
    await db.insert(sites).values([A, B].map((id) => ({ id, name: id, organizationId: org }))).onConflictDoNothing();
  });
  afterAll(async () => {
    if (db) await db.delete(sites).where(inArray(sites.id, [A, B]));
  });
  beforeEach(async () => {
    vi.restoreAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    provider = true;
    resetReleaseFlagStateForTests();
    await db.delete(settings).where(inArray(settings.siteId, [A, B]));
  });

  describe('what a feature needs', () => {
    const broken = () => { migrations([NEWEST]); provider = false; return mailService(); };
    const all = (severity: string) => Object.fromEntries(NEEDS.map((code) => [code, severity]));

    it('blocks switching the feature on', async () => {
      const result = await broken().preflight('mail', { flags: { mail: true } });
      expect(result.ok).toBe(false);
      expect(severities(result.findings)).toEqual(all('blocker'));
    });

    it('blocks switching on a secondary switch while the feature is already on', async () => {
      await store(A, 'release.flags', { mail: true });
      expect(severities((await broken().preflight('mail', { flags: { 'mail.extra': true } })).findings)).toEqual(all('blocker'));
    });

    it('never blocks switching off, forgetting the choice or fixing the config', async () => {
      await store(A, 'release.flags', { mail: true });
      await store(A, 'mail', { limit: 5 });
      for (const change of [{ flags: { mail: false } }, { flags: { mail: null } }]) {
        const result = await broken().preflight('mail', change);
        expect(result, JSON.stringify(change)).toMatchObject({ ok: true, effective: { enabled: false } });
        expect(severities(result.findings)).toEqual({});
      }
      for (const change of [{ config: { limit: 7 } }, { unset: ['limit'] }]) {
        const result = await broken().preflight('mail', change);
        expect(result.ok, JSON.stringify(change)).toBe(true);
        expect(severities(result.findings)).toEqual(all('warning'));
      }
    });

    it('fails verify while the feature is on, and says nothing is there to verify while it is off', async () => {
      expect(await broken().verify('mail')).toMatchObject({ ok: true, findings: [{ code: 'FEATURE_DISABLED_NOTHING_TO_VERIFY', severity: 'info' }] });
      await store(A, 'release.flags', { mail: true });
      const result = await broken().verify('mail');
      expect(result.ok).toBe(false);
      expect(severities(result.findings)).toEqual(all('blocker'));
    });

    it('reports nothing once everything is there', async () => {
      migrations([]);
      await store(A, 'release.flags', { base: true });
      expect(await mailService({ FC_TEST_KEY: 'x' }).preflight('mail', { flags: { mail: true } })).toMatchObject({ ok: true, findings: [] });
    });

    it('does not block on what it cannot determine', async () => {
      migrations(null);
      provider = null;
      await store(A, 'release.flags', { base: true });
      const result = await mailService({ FC_TEST_KEY: 'x' }).preflight('mail', { flags: { mail: true } });
      expect(result.ok).toBe(true);
      expect(result.findings.map((f) => [f.code, f.severity])).toEqual([
        ['MIGRATION_STATE_UNKNOWN', 'warning'], ['PROVIDER_STATE_UNKNOWN', 'warning'],
      ]);
    });

    it('reads the real migration state', async () => {
      await store(A, 'release.flags', { base: true });
      expect(await codes(mailService({ FC_TEST_KEY: 'x' }), 'mail', { flags: { mail: true } })).toEqual([]);
    });

    it('names a missing variable and never shows the value of one', async () => {
      const env = { FC_TEST_KEY: '  ', FC_OTHER: 'supersecret' };
      const looking = feature('looking', { checks: [check('sees', async (ctx) => ({ status: 'info', code: 'SEEN', message: String(ctx.hasEnv('FC_OTHER')) }))] });
      const service = make([feature('base', { flag: 'base' }), mail, looking], { env });
      const seen = JSON.stringify([await service.preflight('mail', { flags: { mail: true } }), await service.preflight('looking')]);
      expect(seen).toContain('FC_TEST_KEY');
      expect(seen).toContain('"message":"true"');
      expect(seen).not.toContain('supersecret');
    });
  });

  it('warns about features that need the one being switched off', async () => {
    await store(A, 'release.flags', { base: true, mail: true });
    const result = await mailService({ FC_TEST_KEY: 'x' }).preflight('base', { flags: { base: false } });
    expect(result).toMatchObject({ ok: true, findings: [{ code: 'DEPENDENT_ENABLED', severity: 'warning', data: { feature: 'mail' } }] });
    await store(A, 'release.flags', { base: true });
    expect(await codes(mailService(), 'base', { flags: { base: false } })).toEqual([]);
  });

  describe('the change itself', () => {
    const service = () => make([
      feature('dark', { flag: 'dark' }), feature('gate', { flag: 'gate' }), feature('fixed', { flag: 'fixed' }),
      feature('plain', { config: mail.config }),
    ]);

    it('FLAG_NOT_RELEASED only when switching on', async () => {
      expect(await codes(service(), 'dark', { flags: { dark: true } })).toEqual(['FLAG_NOT_RELEASED']);
      await store(A, 'release.flags', { dark: true });
      expect(await codes(service(), 'dark', { flags: { dark: false } })).toEqual([]);
      expect(await codes(service(), 'dark', { flags: { dark: null } })).toEqual([]);
    });

    it('UNKNOWN_TARGET, FLAG_NOT_SITE_TOGGLE, NO_CHANGE', async () => {
      expect(await codes(service(), 'plain', { flags: { dark: true }, config: { nope: 1 }, unset: ['zip'] })).toEqual(Array(3).fill('UNKNOWN_TARGET'));
      expect(await codes(service(), 'fixed', { flags: { fixed: true } })).toEqual(['FLAG_NOT_SITE_TOGGLE']);
      expect(await codes(service(), 'gate', { flags: { gate: null } })).toEqual(['NO_CHANGE']);
      expect(await codes(service(), 'plain', {})).toEqual(['NO_CHANGE']);
      expect(await codes(service(), 'plain', { unset: ['limit'] })).toEqual(['NO_CHANGE']);
    });

    it('an agent may touch neither direction of what only a person may change', async () => {
      await store(A, 'mail', { guard: true });
      for (const [key, change] of [
        ['gate', { flags: { gate: true } }], ['gate', { flags: { gate: false } }],
        ['plain', { config: { guard: false } }], ['plain', { unset: ['guard'] }],
      ] as const) {
        expect(await codes(service(), key, change, true), JSON.stringify(change)).toContain('HUMAN_ONLY_SWITCH');
        expect(await codes(service(), key, change), JSON.stringify(change)).not.toContain('HUMAN_ONLY_SWITCH');
      }
      expect(await codes(service(), 'plain', { config: { limit: 3 } }, true)).toEqual([]);
    });

    it('CONFIG_INVALID blocks the field being set; another wrong field only warns, but fails verify', async () => {
      const bad = await service().preflight('plain', { config: { limit: 0 } });
      expect(bad).toMatchObject({ ok: false, findings: [{ code: 'CONFIG_INVALID', severity: 'blocker', target: 'limit' }] });
      await store(A, 'mail', { limit: 'lots', guard: true });
      expect(await service().preflight('plain', { config: { guard: false } })).toMatchObject({
        ok: true, findings: [{ code: 'CONFIG_INVALID', severity: 'warning', target: 'limit' }],
      });
      const verified = await service().verify('plain');
      expect(verified).toMatchObject({ ok: false, findings: [{ code: 'CONFIG_INVALID', severity: 'blocker' }] });
      expect(JSON.stringify(verified)).not.toContain('lots');
      expect(await service().preflight('plain', { unset: ['limit'] })).toMatchObject({ ok: true, findings: [], effective: { config: { limit: 10 } } });
      expect(await service().preflight('plain', { config: { limit: null } })).toMatchObject({ ok: true, effective: { config: { limit: null } } });
    });

    it('refuses a field that is both set and unset', async () => {
      await expect(service().preflight('plain', { config: { limit: 1 }, unset: ['limit'] })).rejects.toMatchObject({ code: 'VALIDATION', status: 400 });
    });
  });

  describe('checks a feature brings', () => {
    const run = (checks: CmsFeatureDescriptor['checks'], site = A) => make([feature('own', { checks })], { site });
    const pass = async (): Promise<FeatureCheckOutcome> => ({ status: 'pass' });

    it('cannot write', async () => {
      const id = 'fc_check_write';
      const service = run([check('writes', async (ctx) => {
        await ctx.db.insert(settings).values({ siteId: A, key: id, value: 1, scope: 'site' });
        return { status: 'pass' };
      })]);
      expect((await service.preflight('own')).findings).toMatchObject([{ code: 'CHECK_ERROR', severity: 'warning', data: { reason: 'error' } }]);
      expect(await db.select().from(settings).where(eq(settings.key, id))).toEqual([]);
    });

    it('that fail, hide why, block verify, and leave the next check unharmed', async () => {
      const service = run([
        check('badSql', async (ctx) => { await ctx.db.execute(sql`SELECT 1/0`); return { status: 'pass' }; }),
        check('throws', async () => { throw new Error('secret=abc'); }),
        check('works', async (ctx) => { await ctx.db.execute(sql`SELECT 1`); return { status: 'fail', code: 'REAL', message: 'm' }; }),
      ]);
      const { ok, findings } = await service.verify('own');
      expect(ok).toBe(false);
      expect(findings.map((f) => [f.check, f.code, f.severity])).toEqual([
        ['badSql', 'CHECK_ERROR', 'blocker'], ['throws', 'CHECK_ERROR', 'blocker'], ['works', 'REAL', 'blocker'],
      ]);
      expect(JSON.stringify(findings)).not.toContain('abc');
      expect((await service.preflight('own')).findings.map((f) => f.severity)).toEqual(['warning', 'warning', 'blocker']);
    });

    it('that hang are cut off after two seconds, in a query or outside one, and give the connection back', async () => {
      const started = Date.now();
      const { findings } = await run([
        check('slowSql', async (ctx) => { await ctx.db.execute(sql`SELECT pg_sleep(6)`); return { status: 'pass' }; }),
        check('never', () => new Promise(() => {})),
        check('works', pass),
      ]).preflight('own');
      expect(findings.map((f) => [f.check, f.code])).toEqual([['slowSql', 'CHECK_ERROR'], ['never', 'CHECK_ERROR']]);
      expect(Date.now() - started).toBeLessThan(5_500);
      await vi.waitFor(async () => {
        const [row] = (await db.execute(sql`
          SELECT count(*)::int AS open FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid()
            AND (state LIKE 'idle in transaction%' OR query LIKE '%pg_sleep(6)%' AND state = 'active')`)) as unknown as { open: number }[];
        expect(row!.open).toBe(0);
      }, { timeout: 3_000 });
    }, 15_000);

    it('run only in the phases they name', async () => {
      const service = run([{ ...check('late', async () => ({ status: 'info', code: 'LATE', message: 'm' })), phases: ['verify'] }]);
      expect((await service.preflight('own')).findings).toEqual([]);
      expect((await service.verify('own')).findings).toMatchObject([{ code: 'LATE', severity: 'info' }]);
    });

    it('see the state after the change, of their own site', async () => {
      await store(B, 'mail', { limit: 99 });
      const seen: unknown[] = [];
      const own = feature('own', {
        flag: 'mail', config: mail.config,
        checks: [check('looks', async ({ siteId, config, proposed, flags }) => {
          seen.push({ siteId, config, proposed, was: flags.get('mail')!.enabled });
          return { status: 'pass' };
        })],
      });
      await make([own]).preflight('own', { flags: { mail: true }, config: { limit: 3 } });
      expect(seen).toEqual([{ siteId: A, config: { limit: 3, guard: true }, proposed: { mail: true }, was: false }]);
    });
  });

  describe('the fingerprint', () => {
    const service = (site = A) => make([feature('plain', { flag: 'mail', config: mail.config })], { site });
    const print = async (change: FeatureChangeInput, site?: string) => (await service(site).preflight('plain', change)).fingerprint;

    it('follows the current values of the targets, not their order, their new values or anything else', async () => {
      const first = await print({ flags: { mail: true }, config: { limit: 1, guard: false } });
      expect(first).toMatch(/^[0-9a-f]{64}$/);
      expect(await print({ config: { guard: true, limit: 2 }, flags: { mail: false } })).toBe(first);
      expect(await print({ flags: { mail: true }, config: { limit: 1 } })).not.toBe(first);
      expect(await print({ flags: { mail: true }, config: { limit: 1, guard: false } }, B)).not.toBe(first);
      await store(A, 'mail', { other: 1 });
      expect(await print({ flags: { mail: true }, config: { limit: 1, guard: false } })).toBe(first);
      await store(A, 'mail', { limit: null });
      // Stored null is not the same as nothing stored.
      expect(await print({ flags: { mail: true }, config: { limit: 1, guard: false } })).not.toBe(first);
    });
  });

  it('preflight and verify write nothing', async () => {
    const counts = () => Promise.all([settings, featureChanges, auditLog].map(async (table) =>
      (await db.select({ n: count() }).from(table).where(inArray(table.siteId, [A, B])))[0]!.n));
    const before = await counts();
    await mailService().preflight('mail', { flags: { mail: true }, config: { limit: 2 } });
    await mailService().verify('mail');
    expect(await counts()).toEqual(before);
  });
});

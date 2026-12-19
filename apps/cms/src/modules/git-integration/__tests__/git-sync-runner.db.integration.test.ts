import { sql, and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { agentIncidents, auditLog, gitCiRuns, gitIntegrations, sites, type Database } from '@lumibase/database';
import { MemoryCacheProvider, type StorageProvider } from '@lumibase/runtime';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import { AUTONOMY_LEVELS, AutonomyService } from '../../../services/autonomy-service';
import { KillSwitchService } from '../../../services/kill-switch-service';
import { LoadGuardService } from '../../../services/load-guard-service';
import { GIT_PR_CAPABILITY, GIT_SYNC_ROLE, ensureGitSyncAutonomyBaseline } from '../autonomy';
import type { CiFailure, FixModel } from '../git-sync-agent';
import { MAX_FIX_ATTEMPTS, resetFixAttempts, runGitSyncFix } from '../git-sync-runner';
import { FakeGitProvider } from './fake-git-provider';

/**
 * #351 acceptance against a real database, fake Git host and scripted model:
 * a failed run on an opted-in integration yields a draft fix PR; the gates
 * (opt-in, redelivery, kill switch, autonomy, repeated failure → incident,
 * write budget, no model) hold.
 */
const SITE = 'site_git_sync_agent_it';
const INTEGRATION = 'gi_git_sync_agent_it';

class MemoryStorage implements StorageProvider {
  readonly objects = new Map<string, Buffer>();
  async put(key: string, data: ReadableStream | Buffer) {
    this.objects.set(key, data as Buffer);
  }
  async get(key: string) {
    const body = this.objects.get(key);
    return body ? { key, body, size: body.length } : null;
  }
  async delete(key: string) {
    this.objects.delete(key);
  }
  async list() {
    return { keys: [...this.objects.keys()] };
  }
}

const fixModel = (): FixModel & { calls: number } => {
  const m = {
    calls: 0,
    async complete() {
      m.calls++;
      return {
        text: JSON.stringify({
          action: 'propose_fix',
          title: 'Fix sum',
          summary: 'sum subtracted',
          files: [{ path: 'src/sum.ts', content: 'export const sum = (a, b) => a + b;\n' }],
        }),
        costUsd: 0.01,
      };
    },
  };
  return m;
};

describe.skipIf(!hasDbIntegrationUrl)('git-sync fix loop — DB integration', () => {
  let db: Database;
  let git: FakeGitProvider;
  let cache: MemoryCacheProvider;
  let storage: MemoryStorage;
  let model: ReturnType<typeof fixModel>;
  let guard: LoadGuardService;
  let runSeq = 0;
  let writesPerMinute: number | undefined;

  const row = async () =>
    (await db.select().from(gitIntegrations).where(eq(gitIntegrations.id, INTEGRATION)))[0]!;
  const failure = (overrides: Partial<CiFailure> = {}): CiFailure => ({
    providerRunId: String(++runSeq),
    headSha: git.branches.get('main')!.sha,
    headBranch: 'main',
    jobKey: 'CI@main',
    ...overrides,
  });
  const run = async (f: CiFailure = failure(), resolveModel: () => Promise<FixModel | null> = async () => model) =>
    runGitSyncFix(
      { db, cache, storage, siteId: SITE, row: await row(), resolveProvider: async () => git, resolveModel, loadGuard: guard, writesPerMinute },
      f,
    );
  const audits = (event: string) =>
    db.select().from(auditLog).where(and(eq(auditLog.siteId, SITE), eq(auditLog.event, event)));

  beforeAll(async () => {
    db = await connectDbIntegration('git-sync-agent');
  });
  afterAll(async () => {
    if (db) await db.delete(sites).where(eq(sites.id, SITE)).catch(() => undefined);
  });

  beforeEach(async () => {
    git = new FakeGitProvider('main', { 'src/sum.ts': 'export const sum = (a, b) => a - b;\n' });
    git.logs.set('1', 'FAIL src/sum.test.ts expected 3, received -1\nGITHUB_TOKEN=ghs_abcdefghijklmnopqrstuvwxyz012345');
    cache = new MemoryCacheProvider();
    storage = new MemoryStorage();
    model = fixModel();
    guard = new LoadGuardService();
    runSeq = 0;
    writesPerMinute = undefined;
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.insert(sites).values({
      organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`,
      id: SITE,
      name: 'git-sync agent',
    });
    await db.insert(gitIntegrations).values({
      id: INTEGRATION,
      siteId: SITE,
      provider: 'github',
      repoFullName: 'acme/site',
      displayName: 'acme/site',
      authMethod: 'pat',
      status: 'connected',
      syncConfig: { ciFix: true },
    });
    await ensureGitSyncAutonomyBaseline(db, SITE);
  });

  it('a failed run → masked log stored → draft fix PR, audited with actor system', async () => {
    await db.insert(gitCiRuns).values({ siteId: SITE, integrationId: INTEGRATION, providerRunId: '1', status: 'failure' });
    const out = await run();
    expect(out).toMatchObject({ status: 'proposed', branch: 'lumibase/fix-ci-1', prNumber: 1 });
    expect(git.prs[0]).toMatchObject({ base: 'main', draft: true });
    expect(git.branches.get('main')!.files.get('src/sum.ts')).toContain('a - b');
    // The stored copy is kept for the log viewer; logRef points at it.
    const [ci] = await db.select().from(gitCiRuns).where(eq(gitCiRuns.siteId, SITE));
    expect(ci!.logRef).toBeTruthy();
    const [entry] = await audits('git_sync_fix_proposed');
    expect(entry!.metadata).toMatchObject({ actor: 'system', agentRole: GIT_SYNC_ROLE, prNumber: 1, providerRunId: '1' });
    expect(JSON.stringify(entry!.metadata)).not.toContain('ghs_');
  });

  it('does nothing unless the integration opts in, and ignores its own fix branches', async () => {
    await db.update(gitIntegrations).set({ syncConfig: {} }).where(eq(gitIntegrations.id, INTEGRATION));
    expect(await run()).toEqual({ status: 'skipped', reason: 'disabled' });
    await db.update(gitIntegrations).set({ syncConfig: { ciFix: true } }).where(eq(gitIntegrations.id, INTEGRATION));
    expect(await run(failure({ headBranch: 'lumibase/fix-ci-1' }))).toEqual({ status: 'skipped', reason: 'own_branch' });
    expect(model.calls).toBe(0);
  });

  it('a redelivered run is handled once', async () => {
    const f = failure();
    expect((await run(f)).status).toBe('proposed');
    expect(await run(f)).toEqual({ status: 'skipped', reason: 'duplicate' });
    expect(git.prs).toHaveLength(1);
  });

  it('respects the kill switch and the autonomy grant', async () => {
    await new KillSwitchService({ db, siteId: SITE }).freeze('role', { targetRole: GIT_SYNC_ROLE, reason: 'test' });
    expect(await run()).toEqual({ status: 'skipped', reason: 'frozen' });
    await new KillSwitchService({ db, siteId: SITE }).lift('role', { targetRole: GIT_SYNC_ROLE, actor: null });
    await new AutonomyService({ db, siteId: SITE }).setGrant(GIT_SYNC_ROLE, GIT_PR_CAPABILITY, AUTONOMY_LEVELS.SHADOW);
    expect(await run()).toEqual({ status: 'skipped', reason: 'autonomy' });
    expect(model.calls).toBe(0);
    expect(await audits('git_sync_fix_skipped')).toHaveLength(2);
  });

  it(`after ${MAX_FIX_ATTEMPTS} attempts on one job it opens an incident instead of retrying; a green run resets`, async () => {
    writesPerMinute = 100;
    for (let i = 0; i < MAX_FIX_ATTEMPTS; i++) expect((await run()).status).toBe('proposed');
    const incident = await run();
    expect(incident.status).toBe('incident');
    expect(await run()).toEqual({ status: 'skipped', reason: 'incident_open' });
    const rows = await db.select().from(agentIncidents).where(eq(agentIncidents.siteId, SITE));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ agentRole: GIT_SYNC_ROLE, capability: null });
    // The grant was not demoted.
    expect(await new AutonomyService({ db, siteId: SITE }).getGrantLevel(GIT_SYNC_ROLE, GIT_PR_CAPABILITY)).toBe(AUTONOMY_LEVELS.PROPOSE);
    // Another job is unaffected; a green run clears the count.
    expect((await run(failure({ jobKey: 'Lint@main' }))).status).toBe('proposed');
    await resetFixAttempts(cache, SITE, INTEGRATION, 'CI@main');
    expect((await run()).status).toBe('proposed');
  });

  it('honours the per-site write budget and needs a configured model', async () => {
    guard = new LoadGuardService();
    expect((await run()).status).toBe('proposed');
    expect((await run(failure({ jobKey: 'B@main' }))).status).toBe('proposed');
    expect(await run(failure({ jobKey: 'C@main' }))).toEqual({ status: 'skipped', reason: 'rate_limited' });
    guard = new LoadGuardService();
    expect(await run(failure({ jobKey: 'D@main' }), async () => null)).toEqual({ status: 'skipped', reason: 'no_model' });
  });
});

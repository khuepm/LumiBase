import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@lumibase/database';
import type { Bindings } from '../env';
import { ROUTED_DOCKER_CRON_TASKS } from '../platform/routing-coverage';

/**
 * Every periodic sweep is registered on both runtimes.
 *
 * The other cron tests read the sources of `serve.ts` and `cloudflare.ts`, or
 * run the parity map on its own. None of them notices a sweep that is no longer
 * scheduled. This one starts the real Docker worker process and calls the real
 * Workers `scheduled` handler, with the sweep functions replaced by spies, and
 * expects each sweep to be called once, on the cadence it documents, with the
 * site scope of the database pass it runs in.
 */

/** What the fake database pass hands to a sweep. */
const SCOPE = { include: ['site_sched'] };
const systemDb = { marker: 'system-db' } as unknown as Database;
const passDb = { marker: 'pass-db' } as unknown as Database;

interface SweepRow {
  /** Module (relative to this file) and exported function that does the work. */
  module: string;
  fn: string;
  /** Docker: node-cron expression, leader-lock task and database-pass name. */
  docker: { cron: string; task: string; pass: string } | null;
  /** Workers: Cron Trigger and database-pass name. */
  workers: { cron: string; pass: string } | null;
}

const MINUTE = '* * * * *';
const FIVE = '*/5 * * * *';
const HOUR = '0 * * * *';

const row = (
  module: string,
  fn: string,
  docker: [cron: string, task: string, pass?: string] | null,
  workers: [cron: string, pass: string] | null,
): SweepRow => ({
  module,
  fn,
  docker: docker && { cron: docker[0], task: docker[1], pass: docker[2] ?? docker[1] },
  workers: workers && { cron: workers[0], pass: workers[1] },
});

const SWEEPS: SweepRow[] = [
  // Approvals and agent runs
  row('../services/approval-claim-sweeper', 'sweepExpiredApprovals', [FIVE, 'approval-expiry-sweep'], [FIVE, 'approval-expiry-sweep']),
  row('../services/approval-claim-sweeper', 'sweepStaleApprovalClaims', [FIVE, 'approval-claim-sweep'], [FIVE, 'approval-claim-sweep']),
  row('../services/agent-run-service', 'sweepStaleRuns', [FIVE, 'agent-run-stale-sweep'], [FIVE, 'agent-run-sweep']),
  row('../services/agent-question-service', 'sweepExpiredQuestions', [FIVE, 'agent-question-sweep'], [FIVE, 'agent-question-sweep']),
  row('../services/veto-commit-worker', 'sweepDueVetoCommits', [FIVE, 'veto-sweep'], [FIVE, 'veto-sweep']),
  row('../services/goal-dispatch-service', 'runGoalDispatchTick', [MINUTE, 'goal-dispatch'], [MINUTE, 'goal-dispatch']),
  row('../services/flow-run-service', 'sweepInterruptedFlowRuns', ['51 * * * *', 'flow-run-sweep'], [HOUR, 'flow-run-sweep']),
  // Workers runs due schedule flows inside `runSchedulerTick`.
  row('../services/flow-scheduler', 'runDueScheduledFlows', [MINUTE, 'flow-schedule'], null),
  // Content
  row('../services/scheduler-worker', 'runSchedulerTick', [MINUTE, 'content-scheduler'], [MINUTE, 'content-scheduler']),
  row('../services/scheduler-worker', 'sweepRetention', ['17 * * * *', 'retention-sweep'], [HOUR, 'retention-sweep']),
  row('../services/revision-retention', 'sweepRevisionRetention', ['23 * * * *', 'revision-retention'], [HOUR, 'revision-retention']),
  row('../services/coedit-retention', 'sweepCoEditRetention', ['29 * * * *', 'coedit-retention'], [HOUR, 'coedit-retention']),
  row('../services/import-service', 'runImportTick', [MINUTE, 'import-resume'], [MINUTE, 'import']),
  row('../services/locale-generation-service', 'runLocaleJobTick', [MINUTE, 'locale-generation-resume'], [MINUTE, 'locale-generation']),
  row('../services/environments/fork', 'runEnvironmentForkTick', [MINUTE, 'environment-fork-resume', 'environments'], [MINUTE, 'environments']),
  row('../modules/content-integrity/digest', 'runWeeklyContentDigest', [HOUR, 'audit-rotation', 'content-digest'], [HOUR, 'content-digest']),
  // Files and media
  row('../services/files/orphan-sweep', 'runScheduledOrphanSweep', [HOUR, 'audit-rotation', 'orphan-sweep'], [HOUR, 'orphan-sweep']),
  row('../services/files/tus/expiry', 'sweepExpiredUploads', ['41 * * * *', 'upload-expiry'], [HOUR, 'upload-expiry']),
  row('../modules/video/sweeper', 'sweepVideos', [FIVE, 'video-sweep'], [FIVE, 'video-sweep']),
  row('../modules/malware-scan/sweeper', 'sweepPendingScans', [FIVE, 'malware-scan-sweep'], [FIVE, 'malware-scan-sweep']),
  // Delivery and integrations
  row('../services/deployment/status-poller', 'sweepAllSites', ['*/30 * * * * *', 'deployment-poll'], [MINUTE, 'deployment-poll']),
  row('../services/backend-templates/installer', 'reconcileBackendTemplateInstallations', [FIVE, 'backend-template-effects-sweep'], [FIVE, 'backend-template-effects-sweep']),
  row('../modules/forms/routing', 'sweepFormRouting', [MINUTE, 'form-routing'], [MINUTE, 'form-routing']),
  row('../modules/members/tick', 'runMembersTick', [MINUTE, 'members-tick', 'members'], [MINUTE, 'members']),
  row('../modules/activitypub/federation', 'runActivityPubTick', [MINUTE, 'activitypub-tick', 'activitypub'], [MINUTE, 'activitypub']),
  row('../modules/git-integration/preview', 'runScheduledPreviewSweep', [HOUR, 'audit-rotation', 'preview-sweep'], [HOUR, 'preview-sweep']),
  // Docker sweeps the change feed from its queue worker, not from node-cron.
  row('../modules/cdc/change-feed/dispatcher', 'runCdcDispatchSweep', null, [MINUTE, 'cdc-dispatch']),
  // Accounts, audit, usage
  row('../modules/account-filter/sweep', 'sweepAccountFilters', ['37 * * * *', 'account-filter'], [HOUR, 'account-filter']),
  row('../modules/audit/scheduled', 'runScheduledRotation', [HOUR, 'audit-rotation'], [HOUR, 'audit-rotation']),
  row('../services/auth/refresh-token', 'runScheduledRefreshTokenPrune', [HOUR, 'audit-rotation', 'refresh-token-prune'], [HOUR, 'refresh-token-prune']),
  row('../services/review-run-retention', 'runScheduledReviewRunPurge', [HOUR, 'audit-rotation', 'review-run-purge'], [HOUR, 'review-run-purge']),
  row('../modules/pageviews/scheduled', 'runScheduledPageviewFlush', [FIVE, 'pageview-flush'], [FIVE, 'pageview-flush']),
];

const spies = new Map<string, ReturnType<typeof vi.fn>>();
const passes: string[] = [];
const dockerTasks: { cron: string; callback: () => unknown }[] = [];
const dockerJobs = new Map<string, { cron: string; run: () => Promise<void> }>();
/** Leader-lock name → job body, filled by the `leaderLockedCallback` stub. */
const lockedJobs = new Map<() => void, { task: string; run: () => Promise<void> }>();

/** A provider that accepts any registration call and does nothing. */
const inert = (): unknown => new Proxy({}, { get: (_target, key) => (key === 'then' ? undefined : () => undefined) });

const runtime = {
  runtime: 'docker',
  database: { hasSystemConnection: () => false, getSystemConnection: () => ({}), getConnection: () => ({}), close: async () => {} },
  cache: inert(), edgeCache: inert(), search: inert(), queue: inert(), keys: inert(),
  storage: inert(), realtime: inert(), rateLimiter: inert(), clamd: undefined,
};

function mockModules(): void {
  const byModule = new Map<string, string[]>();
  for (const { module, fn } of SWEEPS) byModule.set(module, [...(byModule.get(module) ?? []), fn]);
  for (const [module, fns] of byModule) {
    for (const fn of fns) spies.set(fn, vi.fn());
    vi.doMock(module, async (importOriginal) => ({
      ...(await importOriginal<Record<string, unknown>>()),
      ...Object.fromEntries(fns.map((fn) => [fn, spies.get(fn)!])),
    }));
  }
  // One pass per tag, with a database and a scope the entrypoint must forward.
  vi.doMock('../platform/database', async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    attachSiteDatabases: vi.fn(),
    forEachSiteDatabase: async (_db: Database, run: (pass: unknown) => Promise<unknown>, options: { tag?: string } = {}) => {
      passes.push(options.tag ?? '');
      return [await run({ db: passDb, scope: SCOPE, isDefault: false })];
    },
  }));
  vi.doMock('../index', () => ({ default: { fetch: vi.fn() } }));
  // Control-plane work that would otherwise reach the fake database.
  vi.doMock('../modules/activation/telemetry', () => ({ runScheduledTelemetry: vi.fn(async () => undefined) }));
  vi.doMock('../modules/anonymous-auth/service', () => ({ runScheduledAnonymousCleanup: vi.fn(async () => undefined) }));

  // Docker entry
  vi.doMock('node-cron', () => ({
    default: {
      schedule: (cron: string, callback: () => unknown) => {
        dockerTasks.push({ cron, callback });
        return { stop: vi.fn() };
      },
    },
  }));
  vi.doMock('@lumibase/runtime/node', () => ({
    createRuntime: () => runtime,
    leaderLockedCallback: (task: string, _ttl: number, run: () => Promise<void>) => {
      const callback = () => void run();
      lockedJobs.set(callback, { task, run });
      return callback;
    },
  }));
  vi.doMock('drizzle-orm/postgres-js', async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    drizzle: () => systemDb,
  }));
  vi.doMock('../worker-health', () => ({ startWorkerHealthServer: vi.fn() }));
  vi.doMock('../observability/node', () => ({ bootstrapNodeObservability: async () => ({ shutdown: async () => {} }) }));

  // Workers entry
  vi.doMock('@sentry/cloudflare', () => ({ withSentry: (_options: unknown, handler: unknown) => handler }));
  vi.doMock('../cloudflare-system-db', () => ({ createCloudflareSystemDb: () => ({ db: systemDb }) }));
  vi.doMock('../realtime/site-room', () => ({ SiteRoom: class {} }));
  vi.doMock('../pageviews/counter-do', () => ({ PageviewCounter: class {} }));
  vi.doMock('../membership-filter/filter-do', () => ({ MembershipFilter: class {} }));
}

/** The sweep ran once, on the pass database, and received the pass scope. */
function expectSweptOnce(fn: string, pass: string): void {
  expect(passes.filter((tag) => tag === pass), `database passes named ${pass}`).toHaveLength(1);
  const spy = spies.get(fn)!;
  expect(spy, fn).toHaveBeenCalledOnce();
  const args = spy.mock.calls[0]! as unknown[];
  const fields = args.flatMap((arg) => (arg && typeof arg === 'object' ? [arg, ...Object.values(arg)] : [arg]));
  expect(fields, `${fn} receives the site scope`).toContainEqual(SCOPE);
  if (fn !== 'runCdcDispatchSweep') expect(fields, `${fn} receives the pass database`).toContain(passDb);
}

const originalEnv = { ...process.env };
let sigtermBefore: unknown[] = [];

beforeAll(async () => {
  sigtermBefore = process.listeners('SIGTERM');
  for (const key of ['REDIS_URL', 'DATABASE_URL', 'LUMIBASE_DB_RLS', 'LUMIBASE_RELEASE_MANIFEST_URL', 'NODE_ENV']) delete process.env[key];
  process.env.LUMIBASE_PROCESS_ROLE = 'worker';
  process.env.LUMIBASE_REALTIME_TRANSPORT = 'memory';
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  mockModules();
  const { startNodeServer } = await import('../node');
  await startNodeServer();
  for (const { cron, callback } of dockerTasks) {
    const job = lockedJobs.get(callback as () => void);
    if (job) dockerJobs.set(job.task, { cron, run: job.run });
  }
}, 120_000);

afterAll(() => {
  for (const listener of process.listeners('SIGTERM')) {
    if (!sigtermBefore.includes(listener)) process.removeListener('SIGTERM', listener);
  }
  process.env = originalEnv;
  vi.restoreAllMocks();
});

beforeEach(() => {
  passes.length = 0;
  for (const spy of spies.values()) spy.mockReset().mockImplementation(async () => []);
  // Two ticks read a counter off their summary.
  spies.get('runGoalDispatchTick')!.mockImplementation(async () => ({ dispatched: 0, blocked: 0, completed: 0 }));
  spies.get('reconcileBackendTemplateInstallations')!.mockImplementation(async () => ({ scanned: 0 }));
});

describe('Docker: the worker process registers every sweep with node-cron', () => {
  it('this table covers every site-scoped cron task', () => {
    const covered = new Set(SWEEPS.flatMap((sweep) => (sweep.docker ? [sweep.docker.task] : [])));
    expect([...covered].sort()).toEqual([...ROUTED_DOCKER_CRON_TASKS].sort());
    expect([...dockerJobs.keys()].sort()).toEqual([...ROUTED_DOCKER_CRON_TASKS].sort());
  });

  // @covers approval-integrity 2.4
  it.each(SWEEPS.filter((sweep) => sweep.docker).map((sweep) => ({ fn: sweep.fn, ...sweep.docker! })))(
    '$task runs $fn on "$cron", once per database, with its site scope',
    async ({ fn, cron, task, pass }) => {
      const job = dockerJobs.get(task);
      expect(job, `cron task ${task} is registered`).toBeDefined();
      expect(job!.cron).toBe(cron);
      await job!.run();
      // `audit-rotation` starts several sweeps in the background. Wait for all of them, or a late one is counted in the
      // next test.
      const sameTask = SWEEPS.filter((sweep) => sweep.docker?.task === task);
      await vi.waitFor(() => {
        for (const sweep of sameTask) expect(spies.get(sweep.fn)!, sweep.fn).toHaveBeenCalled();
      });
      expectSweptOnce(fn, pass);
    },
  );
});

describe('Workers: the scheduled handler runs every sweep', () => {
  // @covers approval-integrity 2.4
  it.each(SWEEPS.filter((sweep) => sweep.workers).map((sweep) => ({ fn: sweep.fn, ...sweep.workers! })))(
    '$pass runs $fn on "$cron", once per database, with its site scope',
    async ({ fn, cron, pass }) => {
      const { default: worker } = await import('../cloudflare');
      const pending: Promise<unknown>[] = [];
      const ctx = { waitUntil: (work: Promise<unknown>) => void pending.push(work), passThroughOnException: () => {} };
      await worker.scheduled!({ cron, scheduledTime: 0, noRetry: () => {} } as never, {} as Bindings, ctx as never);
      await Promise.all(pending);
      expectSweptOnce(fn, pass);
    },
  );
});

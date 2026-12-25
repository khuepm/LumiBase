import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WORKER_QUEUE_CONSUMERS } from '../cloudflare-queue';
import {
  CONTROL_PLANE_CRON_WORK,
  CONTROL_PLANE_TABLES,
  CONTROL_PLANE_CRON_TASKS,
  ROUTED_DOCKER_CRON_TASKS,
  UNROUTED_QUEUE_CONSUMERS,
  unroutedDatabasePathsMessage,
  warnUnroutedDatabasePaths,
} from '../platform/routing-coverage';

/**
 * Database resolver seam (#1110) — path inventory, as source scans.
 *
 * The behaviour is proven in `middleware/__tests__/db-routing.test.ts`,
 * `platform/__tests__/database-background.test.ts` and
 * `database-routing.app.test.ts`. These scans keep the INVENTORY honest: which
 * paths consult the resolver, and which deliberately do not. A path that is
 * not routed stays on the default database on purpose (it has no single site,
 * or it scans every site); routing one of them means moving it from the
 * "not routed" lists below to the routed ones, with a behavioural test.
 */

const CMS_SRC = resolve(__dirname, '..');

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name === '__tests__' || name === 'test-utils') continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.ts$/.test(name) && !/\.test\.ts$/.test(name) && !name.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

/** Source without comments. */
function code(file: string): string {
  return readFileSync(file, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
}

const rel = (file: string) => relative(CMS_SRC, file).split('\\').join('/');
const read = (name: string) => code(join(CMS_SRC, name));

/** The argument text of the first `name(` call in `src` (balanced parentheses). */
function callArgs(src: string, name: string): string {
  const start = src.indexOf(`${name}(`);
  expect(start, `${name}( not found`).toBeGreaterThanOrEqual(0);
  let depth = 0;
  for (let i = start + name.length; i < src.length; i += 1) {
    if (src[i] === '(') depth += 1;
    else if (src[i] === ')') {
      depth -= 1;
      if (depth === 0) return src.slice(start + name.length + 1, i);
    }
  }
  throw new Error(`unbalanced call to ${name}`);
}

describe('request path — who may ask the resolver', () => {
  it('only middleware/db-routing.ts calls the resolver', () => {
    const callers = walk(CMS_SRC)
      .filter((file) => /platform\(\)\.database\b/.test(code(file)))
      .map(rel);
    expect(callers).toEqual(['middleware/db-routing.ts']);
  });

  it('db-routing.ts decides but never builds a client, and has no path back to the default database', () => {
    const src = read('middleware/db-routing.ts');
    for (const token of ['drizzle(', 'createDb(', 'getConnection(', 'getSystemConnection(', "c.get('db')", 'runtime.database']) {
      expect(src, token).not.toContain(token);
    }
  });

  it('the system and organization helpers serve the control plane: no routing call in their bodies', () => {
    const src = read('middleware/db.ts');
    const body = (name: string, next: string) => src.slice(src.indexOf(name), src.indexOf(next));
    const notRouted = [
      body('export const withSystemDb', 'export function systemDbFor'),
      src.slice(src.indexOf('export function organizationScopedDbFor')),
    ];
    for (const fn of notRouted) {
      expect(fn.length).toBeGreaterThan(100);
      expect(fn).not.toMatch(/databaseRoutingEnabled|resolveSiteDatabase|resolvedSiteDatabase|routedDbFor|handleSql/);
    }
    // systemDbFor only checks that it does not hand back a request db that sits
    // on a routed database; it never asks the resolver.
    const systemDb = body('export function systemDbFor', 'export function scopedDbFor');
    expect(systemDb).not.toMatch(/resolveSiteDatabase|resolvedSiteDatabase|routedDbFor|handleSql/);
    expect(systemDb).toContain("(requestRoute.get(c) ?? 'default') === 'default'");
    // …while the site-carrying entry points are.
    expect(body('export const withDb', 'export const withSystemDb')).toContain('resolveSiteDatabase(c, routedSiteId)');
    expect(body('export function scopedDbFor', 'function routedDbFor')).toContain('routedDbFor(c, siteId, mode, current)');
    expect(body('export async function systemDbForSite', 'function handleSystemDb')).toContain('resolveSiteDatabase(c, siteId)');
  });
});

/**
 * System-role statements on one site's DATA (not the control plane) go to that
 * site's database through `systemDbForSite` / `systemDbsForSites` (B249).
 */
const SITE_DATA_SYSTEM_CALLERS: Record<string, string> = {
  'middleware/auth.ts': 'systemDbForSite(c, row.siteId)',
  'routes/files.ts': 'systemDbForSite(c, payload.siteId)',
  'modules/security-history/routes.ts': 'systemDbsForSites(c, [...ids])',
  'services/auth/session-databases.ts': 'systemDbsForSites(c, [siteId,',
  // Count dimensions (#1113): the gate's lock, count and write are site data.
  'platform/quota.ts': 'systemDbForSite(c, siteId)',
};

describe('request path — system-role statements on site data are routed (B249)', () => {
  it('the site-data callers use the routed helpers', () => {
    for (const [file, call] of Object.entries(SITE_DATA_SYSTEM_CALLERS)) {
      expect(read(file), file).toContain(call);
    }
  });

  it('no other file calls systemDbForSite / systemDbsForSites', () => {
    const callers = walk(CMS_SRC)
      .filter((file) => rel(file) !== 'middleware/db.ts' && /systemDbsForSites\(|systemDbForSite\(/.test(code(file)))
      .map(rel)
      .sort();
    expect(callers).toEqual(Object.keys(SITE_DATA_SYSTEM_CALLERS).sort());
  });

  it('new-site provisioning writes the site extensions on the resolved database', () => {
    expect(read('services/site-provisioning.ts')).toMatch(/backgroundSiteDb\(\{ db, runtime, env: [^}]+\}\)\(siteId\)/);
  });

  it('a password reset or change revokes sessions on every database the account can have one on', () => {
    const src = read('routes/auth.ts');
    expect(src.match(/await sessionDatabases\(c, user\.id, siteId\)/g)).toHaveLength(2);
    expect(src).not.toContain('revokeAllRefreshTokensEverywhere(systemDbFor(c)');
  });

  it('environments are refused for a site on another database before any handler runs', () => {
    const src = read('routes/environments.ts');
    const guard = src.indexOf("resolveSiteDatabase(c, c.get('siteId'))) !== 'default'");
    expect(guard).toBeGreaterThan(0);
    expect(guard).toBeLessThan(src.search(/environmentsRouter\.(get|post|put|patch|delete)\(/));
  });

  it('the control-plane list names real tables', () => {
    const schemaDir = resolve(CMS_SRC, '../../../packages/database/src/schema');
    const schemaSrc = readdirSync(schemaDir)
      .filter((name) => name.endsWith('.ts'))
      .map((name) => readFileSync(join(schemaDir, name), 'utf8'))
      .join('\n');
    for (const table of CONTROL_PLANE_TABLES) expect(schemaSrc, table).toContain(`'${table}'`);
  });
});

/**
 * Every non-test file that calls `scopedDbFor(` (other than its definition).
 *
 * - `prepared`: the handler learns the site, awaits
 *   `prepareSiteDatabase(c, siteId)`, then calls `scopedDbFor`. Routed.
 * - `request-site`: only ever asks for the request's own site, which `withDb`
 *   already resolved. Routed.
 * - `unprepared`: hands `scopedDbFor` to a service as a synchronous callback
 *   for sites discovered inside the service. With a resolver registered such a
 *   call for a site that was not resolved in the request is refused with 503
 *   (never the default database); without one it behaves as before.
 */
const SCOPED_DB_CALLERS: Record<string, { class: 'prepared' | 'request-site' | 'unprepared'; note?: string }> = {
  'routes/deliver.ts': { class: 'prepared' },
  'routes/preview-delivery.ts': { class: 'prepared' },
  'routes/email-public.ts': { class: 'prepared' },
  'routes/hosted-auth.ts': { class: 'prepared', note: 'hosted auth pages: prepareSiteDatabase for the page site, then scopedDbFor' },
  'routes/video-public.ts': { class: 'prepared' },
  'middleware/environment-noindex.ts': { class: 'prepared' },
  'modules/members/email-public-routes.ts': { class: 'prepared' },
  'modules/pageviews/routes.ts': { class: 'prepared' },
  'modules/commerce/webhook.ts': { class: 'prepared' },
  'modules/chat-agent/routes.ts': { class: 'prepared' },
  'modules/experiments/beacon.ts': { class: 'prepared' },
  'modules/activation/delivery-mark.ts': { class: 'prepared' },
  'modules/git-integration/webhook/handler.ts': {
    class: 'prepared',
    note: 'the webhook site is prepared; the PreviewEnvManager `scopedDb` callback is for that same site',
  },
  'platform/request.ts': { class: 'prepared', note: 'site → organization lookup for the other seams' },
  'routes/deployments.ts': {
    class: 'request-site',
    note: 'helpers default to the request site (resolved by withDb); the provider webhook prepares the site from its path first',
  },
  'routes/shares.ts': {
    class: 'prepared',
    note: 'B250: a site-bound token names its site; the share row site is prepared before the scoped read (database-routing-b246.app.test.ts)',
  },
  'routes/backend-templates.ts': {
    class: 'prepared',
    note: 'B250: the source site of a cross-site template is prepared before its catalog and admin check (database-routing-b246.app.test.ts)',
  },
};

describe('request path — every scopedDbFor caller is classified', () => {
  const callers = new Map<string, string>();
  for (const file of walk(CMS_SRC)) {
    const name = rel(file);
    if (name === 'middleware/db.ts') continue;
    const src = code(file);
    if (src.includes('scopedDbFor(')) callers.set(name, src);
  }

  it('no unclassified caller, no stale entry', () => {
    expect([...callers.keys()].sort()).toEqual(Object.keys(SCOPED_DB_CALLERS).sort());
  });

  it('prepared callers await prepareSiteDatabase before each direct scopedDbFor(c, …)', () => {
    for (const [name, entry] of Object.entries(SCOPED_DB_CALLERS)) {
      if (entry.class !== 'prepared') continue;
      const src = callers.get(name)!;
      const prepares = src.match(/await prepareSiteDatabase\(c, /g)?.length ?? 0;
      expect(prepares, name).toBeGreaterThan(0);
      // The statement right before each non-callback call is the preparation.
      const direct = [...src.matchAll(/^([ \t]*)(?!.*=>).*\bscopedDbFor\(c, ([^)]+)\)/gm)];
      for (const call of direct) {
        const before = src.slice(0, call.index).trimEnd().split('\n').pop() ?? '';
        expect(before.trim(), `${name}: scopedDbFor(c, ${call[2]}) is not prepared`).toBe(
          `await prepareSiteDatabase(c, ${call[2]});`,
        );
      }
    }
  });

  it('the deployment webhook prepares its path site before the first read', () => {
    const src = callers.get('routes/deployments.ts')!;
    const prepare = src.indexOf('await prepareSiteDatabase(c, siteId);');
    expect(prepare).toBeGreaterThan(0);
    expect(src.indexOf('await webhookSecret(c, providerKey, siteId)')).toBeGreaterThan(prepare);
  });

  it('unprepared callers do not prepare (moving one to "prepared" needs its own test)', () => {
    for (const [name, entry] of Object.entries(SCOPED_DB_CALLERS)) {
      if (entry.class !== 'unprepared') continue;
      expect(callers.get(name)!, name).not.toContain('prepareSiteDatabase(');
    }
  });
});

/**
 * Queue consumers that route per site: `jobDbFor(deps.db, siteId)` in the
 * consumer, before the job's first statement. Exactly the consumers both
 * runtimes run. `file` is where the registration and its job handler live.
 */
const ROUTED_QUEUE_CONSUMERS: Record<string, string> = {
  registerAgentRunWorker: 'services/agent-run-worker.ts',
  registerFlowRunsWorker: 'services/flow-run-service.ts',
  registerFlowEventWorker: 'services/flow-dispatch.ts',
  registerContentIndexingWorker: 'services/content-indexing-worker.ts',
  registerRevalidationWorker: 'services/content-invalidation.ts',
  registerEnvelopeMigrationWorker: 'services/envelope-migration-worker.ts',
};

/**
 * Queue consumers only Docker runs (B248). Each resolves per job, or — for a
 * job that carries no site — runs once per database. `pattern` is the routing
 * call its registration must contain.
 */
const DOCKER_ONLY_CONSUMERS: Record<string, { file: string; pattern: RegExp }> = {
  registerAuditLogWorker: { file: 'modules/audit/worker.ts', pattern: /await jobDbFor\(db, job\.data\.siteId\)/ },
  registerVetoCommitWorker: { file: 'services/veto-commit-worker.ts', pattern: /await jobDbFor\(deps\.db, [\w.]*siteId\)/ },
  registerStatusPoller: { file: 'services/deployment/status-poller.ts', pattern: /await jobDbFor\(deps\.db, [\w.]*siteId\)/ },
  registerSchedulerWorker: { file: 'services/scheduler-worker.ts', pattern: /forEachSiteDatabase\(\s*deps\.db,/ },
  registerCdcDispatchWorker: { file: 'modules/cdc/change-feed/dispatcher.ts', pattern: /await jobDbFor\(defaultDb, siteId\)[\s\S]*forEachSiteDatabase\(/ },
};

describe('queue path — which consumers resolve per site', () => {
  const serve = read('serve.ts');

  it('the routed list is exactly the consumers both runtimes run', () => {
    expect(Object.keys(ROUTED_QUEUE_CONSUMERS).sort()).toEqual(
      Object.values(WORKER_QUEUE_CONSUMERS).map((c) => c.dockerRegistration).sort(),
    );
  });

  it('every routed consumer resolves the job db from the job site', () => {
    for (const [name, file] of Object.entries(ROUTED_QUEUE_CONSUMERS)) {
      const src = read(file);
      expect(src, name).toContain(`export function ${name}(`);
      expect(src, `${file} must call jobDbFor(deps.db, <job site>)`).toMatch(/await jobDbFor\(deps\.db, [\w.]*siteId\)/);
    }
  });

  it('every Docker-only consumer routes too (B248)', () => {
    for (const [name, { file, pattern }] of Object.entries(DOCKER_ONLY_CONSUMERS)) {
      const src = read(file);
      expect(src, name).toContain(`export function ${name}(`);
      expect(src, `${file}: ${name}`).toMatch(pattern);
    }
    expect(Object.keys(UNROUTED_QUEUE_CONSUMERS)).toEqual([]);
  });

  it('serve.ts hands the CDC worker the default db and a per-database deps builder', () => {
    const args = callArgs(serve, 'registerCdcDispatchWorker');
    expect(args).toContain('db: rotatorDb');
    expect(args).toContain('forDatabase: cdcDepsFor');
  });

  it('every register*Worker / register*Poller call in serve.ts is classified', () => {
    const registered = [...new Set([...serve.matchAll(/\b(register\w+(?:Worker|Poller))\(/g)].map((m) => m[1]!))];
    const known = new Set<string>([
      ...Object.keys(ROUTED_QUEUE_CONSUMERS),
      ...Object.keys(DOCKER_ONLY_CONSUMERS),
      ...Object.keys(UNROUTED_QUEUE_CONSUMERS),
    ]);
    expect(registered.filter((name) => !known.has(name))).toEqual([]);
    expect(registered.length).toBe(known.size);
  });

  it('jobDbFor is called only by the routed consumers, the Workers envelope handler and the retrieval indexer', () => {
    const callers = walk(CMS_SRC)
      .filter((file) => rel(file) !== 'platform/database.ts' && code(file).includes('jobDbFor('))
      .map(rel)
      .sort();
    const docker = Object.values(DOCKER_ONLY_CONSUMERS)
      .filter(({ pattern }) => pattern.source.includes('jobDbFor'))
      .map(({ file }) => file);
    expect(callers).toEqual([...Object.values(ROUTED_QUEUE_CONSUMERS), ...docker, 'cloudflare-envelope-queue.ts', 'services/retrieval-indexer.ts'].sort());
    // The content-indexing job hands retrieval the site's own indexer, never the default one.
    expect(read('services/content-indexing-worker.ts')).toMatch(/await retrieval\.forSite\(target\.siteId\)/);
  });
});

describe('both entrypoints make their system db routable', () => {
  it('Docker: serve.ts attaches the lookup to the system db before any consumer or cron', () => {
    const serve = read('serve.ts');
    const attach = serve.indexOf('attachSiteDatabases({ db: rotatorDb, runtime });');
    expect(attach).toBeGreaterThan(0);
    for (const name of [...Object.keys(ROUTED_QUEUE_CONSUMERS), ...Object.keys(DOCKER_ONLY_CONSUMERS)]) {
      expect(serve.indexOf(`${name}(`), name).toBeGreaterThan(attach);
    }
    expect(serve.indexOf('cron.schedule(')).toBeGreaterThan(attach);
  });

  it('Workers: openWorkerQueueResources attaches it to the per-batch db', () => {
    expect(read('cloudflare-queue-common.ts')).toContain('attachSiteDatabases({ db, runtime, env: workerEnv });');
  });

  it('Workers: the scheduled handler attaches it to the per-invocation db', () => {
    const src = read('cloudflare.ts');
    const attach = src.indexOf('attachSiteDatabases({ db, runtime, env: env as unknown as Record<string, unknown> });');
    expect(attach).toBeGreaterThan(0);
    expect(src.indexOf('runWorkerSweeps(')).toBeGreaterThan(attach);
  });

  it('Workers: the envelope handler, which calls the job function directly, routes it', () => {
    expect(read('cloudflare-envelope-queue.ts')).toContain('db: await jobDbFor(db, data.siteId)');
  });

  it('attachSiteDatabases has exactly those three callers', () => {
    const callers = walk(CMS_SRC)
      .filter((file) => !rel(file).startsWith('platform/') && code(file).includes('attachSiteDatabases('))
      .map(rel)
      .sort();
    expect(callers).toEqual(['cloudflare-queue-common.ts', 'cloudflare.ts', 'serve.ts']);
  });
});

/** The text of the leader-locked callback named `name` in serve.ts. */
function cronTaskBody(serve: string, name: string): string {
  const start = serve.indexOf(`leaderLockedCallback(\n      '${name}'`);
  expect(start, name).toBeGreaterThan(0);
  return callArgs(serve.slice(start), 'leaderLockedCallback');
}

describe('cron path — every sweep runs once per database (B247)', () => {
  const serve = read('serve.ts');

  it('ROUTED_DOCKER_CRON_TASKS is exactly the leader-locked cron tasks in serve.ts', () => {
    const names = [...serve.matchAll(/leaderLockedCallback\(\s*'([\w-]+)'/g)].map((m) => m[1]!);
    expect(names.length).toBe(serve.match(/cron\.schedule\(/g)!.length);
    expect([...ROUTED_DOCKER_CRON_TASKS, ...CONTROL_PLANE_CRON_TASKS].sort()).toEqual([...new Set(names)].sort());
  });

  it('Docker: every cron task runs its site work through perDatabase, never on rotatorDb directly', () => {
    for (const name of ROUTED_DOCKER_CRON_TASKS) {
      const body = cronTaskBody(serve, name);
      expect(body, name).toContain('perDatabase(');
      // rotatorDb only for the control-plane work named in CONTROL_PLANE_CRON_WORK.
      const direct = [...body.matchAll(/(\w+)\(\{?\s*(?:db: )?rotatorDb\b/g)].map((m) => m[1]!);
      expect(direct.filter((fn) => !(fn in CONTROL_PLANE_CRON_WORK)), name).toEqual([]);
    }
  });

  it('Docker: no cron task passes a shared deps object that still carries the default db', () => {
    for (const name of ROUTED_DOCKER_CRON_TASKS) {
      const body = cronTaskBody(serve, name);
      for (const deps of ['vetoWorkerDeps', 'schedulerDeps', 'importDeps', 'goalDispatchDeps', 'deployPollerDeps']) {
        if (body.includes(deps)) expect(body, `${name}: ${deps}`).toContain(`...${deps}, db: pass.db`);
      }
    }
  });

  it('Workers: every parity sweep runs through perDatabase and forwards the pass scope', () => {
    const parity = read('cloudflare-cron-parity.ts');
    expect(parity).toContain('guarded(tag, () => perDatabase(tag, sweep, deps))');
    const sweeps = [...parity.matchAll(/const (\w+): Sweep = async \(\{([^}]*)\}\)/g)];
    expect(sweeps.length).toBeGreaterThanOrEqual(11);
    for (const [, name, params] of sweeps) expect(params, name).toContain('scope');
  });

  it('Workers: the scheduled handler sends its own sweeps through perDatabase too', () => {
    const src = read('cloudflare.ts');
    for (const fn of [
      'runScheduledPageviewFlush',
      'sweepStaleApprovalClaims',
      'sweepStaleRuns',
      'sweepExpiredQuestions',
      'runScheduledRotation',
      'runScheduledRefreshTokenPrune',
      'runScheduledOrphanSweep',
      'runScheduledPreviewSweep',
      'runWeeklyContentDigest',
      'runScheduledReviewRunPurge',
      'runImportTick',
      'runLocaleJobTick',
      'runEnvironmentForkTick',
      'runActivityPubTick',
    ]) {
      expect(src, fn).toMatch(new RegExp(`${fn}\\(\\s*(?:\\{\\s*)?(?:db: )?pass\\.db|${fn}\\((?:\\{ \\.\\.\\.)?localeJobDeps\\(pass\\.db`));
    }
    // The pass scope, narrowed to the sites accepting writes when a tenant
    // state guard is registered (#1106); `pass.scope` itself otherwise.
    expect(src).toMatch(
      /runMembersTick\(\s*\{ \.\.\.membersTickDeps\(pass\.db, env, runtime\.keys\), scope: await openSiteScope\(tenantGate, 'write', db, pass\.scope\) \}/,
    );
    // Only control-plane work runs on the bare default db.
    const bare = [...src.matchAll(/(\w+)\(\{?\s*(?:db,|db\))/g)].map((m) => m[1]!);
    expect(bare.filter((fn) => fn !== 'attachSiteDatabases' && !(fn in CONTROL_PLANE_CRON_WORK))).toEqual([]);
  });
});

describe('startup notice', () => {
  it('serve.ts logs it after attaching the lookup, gated on the database seam', () => {
    const serve = read('serve.ts');
    const attach = serve.indexOf('attachSiteDatabases({ db: rotatorDb, runtime });');
    const warn = serve.indexOf(
      "warnUnroutedDatabasePaths({ registered: isPlatformSeamRegistered('database'), runtime: 'docker' });",
    );
    expect(warn).toBeGreaterThan(attach);
  });

  it('the Workers scheduled handler logs it once per isolate, gated on the database seam', () => {
    const src = read('cloudflare.ts');
    expect(src).toContain("registered: isPlatformSeamRegistered('database'),");
    expect(src).toContain("runtime: 'cloudflare',");
    expect(src).toMatch(/if \(!unroutedCronWarned\)/);
  });

  it('names the control-plane tables and cron work that stay on the default database', () => {
    for (const runtime of ['docker', 'cloudflare'] as const) {
      const msg = unroutedDatabasePathsMessage(runtime);
      for (const name of [...CONTROL_PLANE_TABLES, ...Object.keys(CONTROL_PLANE_CRON_WORK)]) expect(msg).toContain(name);
      expect(msg).not.toMatch(/PARTIAL/);
    }
  });

  it('logs only when a database resolver is registered', () => {
    const warned: string[] = [];
    const logger = { warn: (m: string) => warned.push(m) };
    expect(warnUnroutedDatabasePaths({ registered: false, runtime: 'docker', logger })).toBe(false);
    expect(warned).toEqual([]);
    expect(warnUnroutedDatabasePaths({ registered: true, runtime: 'cloudflare', logger })).toBe(true);
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain('on cloudflare');
  });
});

describe('everything else that obtains a database handle is NOT routed (pinned)', () => {
  it('probes, ops capture, startup checks and Durable Objects never reference the routing modules', () => {
    const files = [
      'routes/health.ts',
      'config/db-rls-startup.ts',
      'modules/ops/capture.ts',
      'modules/ops/diagnostics.ts',
      'modules/ops/routes.ts',
      'cloudflare-system-db.ts',
      'realtime/site-room.ts',
      'pageviews/counter-do.ts',
    ];
    for (const name of files) {
      expect(read(name), name).not.toMatch(/db-routing|platform\/database|jobDbFor/);
    }
  });

  it('the Durable Objects hold no database handle at all', () => {
    for (const name of ['realtime/site-room.ts', 'pageviews/counter-do.ts']) {
      expect(read(name), name).not.toMatch(/drizzle\(|createDb\(|getConnection\(|getSystemConnection\(|HYPERDRIVE/);
    }
  });
});

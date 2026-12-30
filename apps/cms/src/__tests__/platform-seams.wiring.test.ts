import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Platform extension points — wiring tripwires.
 *
 * Source-level on purpose, like `security-guards.wiring.test.ts`: booting the
 * full app needs live services, and each rule here is one a refactor could
 * break while every behavioural test of the pieces keeps passing.
 */

const srcRoot = resolve(__dirname, '..');
const appRoot = resolve(srcRoot, '..');
const read = (rel: string) => readFileSync(resolve(srcRoot, rel), 'utf8');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'node_modules' ? [] : sourceFiles(path);
    return /\.tsx?$/.test(name) ? [path] : [];
  });
}

describe('platform seams — the stock build registers nothing', () => {
  it('no file outside tests calls registerPlatformSeams', () => {
    const callers = sourceFiles(srcRoot)
      .filter((file) => !file.includes('__tests__') && !file.includes('test-utils'))
      .filter((file) => relative(srcRoot, file) !== join('platform', 'registry.ts'))
      .filter((file) => /\bregisterPlatformSeams\s*\(/.test(
        // Calls only: strip comments so the usage examples in doc blocks do not count.
        readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ''),
      ))
      .map((file) => relative(srcRoot, file));

    expect(callers, 'core must run on the built-in defaults; registration belongs to a wrapping entry').toEqual([]);
  });

  it('the registry does not read seams at module load', () => {
    // A module-scope `platform()` would seal the registry before a wrapping
    // entry's own module body runs, and its registration would then throw.
    for (const file of sourceFiles(srcRoot).filter((f) => !f.includes('__tests__'))) {
      const code = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
      for (const line of code.split('\n')) {
        if (/\bplatform\(\)/.test(line) && /^(const|let|var|export const)\s/.test(line)) {
          throw new Error(`${relative(srcRoot, file)} reads platform() at module scope: ${line.trim()}`);
        }
      }
    }
  });
});

describe('platform seams — entitlement check mounts (index.ts)', () => {
  const source = read('index.ts');

  it('mounts withEntitlement on the authenticated chain, after the guard chain', () => {
    const chain = source.indexOf("api.use('*', withTenant(),");
    const mount = source.indexOf("api.use('*', withEntitlement({ dimension: ENTITLEMENT_DIMENSIONS.apiRequests, surface: apiSurface }));");
    const firstRoute = source.indexOf("api.route('/orgs', orgsRouter);");
    expect(chain).toBeGreaterThan(-1);
    expect(mount).toBeGreaterThan(chain);
    // Before any route is attached, so every authenticated route sits behind it.
    expect(firstRoute).toBeGreaterThan(mount);
  });

  it('mounts withEntitlement on the delivery surface, after its rate limiter', () => {
    const limiter = source.indexOf("app.use('/api/v1/deliver/*', withDb(), withDeliverRateLimit());");
    const mount = source.indexOf("app.use('/api/v1/deliver/*', withEntitlement({");
    const router = source.indexOf("app.route('/api/v1/deliver', deliverRouter);");
    expect(limiter).toBeGreaterThan(-1);
    expect(mount).toBeGreaterThan(limiter);
    expect(router).toBeGreaterThan(mount);
    expect(source.slice(mount, router)).toContain('siteId: deliverPathSiteId');
  });
});

describe('platform seams — site → organization cache invalidation', () => {
  it('routes/orgs.ts invalidates after site delete and site transfer', () => {
    const source = read('routes/orgs.ts');
    const handler = (marker: string) => {
      const start = source.indexOf(marker);
      expect(start, marker).toBeGreaterThan(-1);
      return source.slice(start, source.indexOf('\n});', start));
    };
    for (const marker of [
      "orgsRouter.delete('/:orgId/sites/:siteId'",
      "orgsRouter.post('/:orgId/sites/:siteId/transfer'",
    ]) {
      const body = handler(marker);
      const commit = body.indexOf('executeOrganizationMutation(');
      const invalidate = body.indexOf('invalidateSiteOrganization(');
      expect(invalidate, `${marker} must invalidate the cached owner`).toBeGreaterThan(-1);
      // After the transaction: invalidating first lets a concurrent reader put
      // the pre-commit owner straight back.
      expect(invalidate).toBeGreaterThan(commit);
    }
  });

  it('the approval path invalidates for both operations it can execute', () => {
    const source = read('services/organization-harness.ts');
    expect(source).toMatch(/operation === 'transfer_site'[^\n]*transferredSiteId = /);
    expect(source).toMatch(/for \(const siteId of \[deletedSiteId, transferredSiteId\]\)[\s\S]{0,120}invalidateSiteOrganization\(/);
  });

  it('site provisioning clears a negative entry for the new site', () => {
    expect(read('services/site-provisioning.ts')).toContain('invalidateSiteOrganization(runtime.cache, siteId)');
  });

  it('nothing else writes sites.organization_id', () => {
    // If a new writer appears, it must invalidate too — extend the tests above.
    const writers = sourceFiles(srcRoot)
      .filter((file) => !file.includes('__tests__'))
      .filter((file) => /\.(update|delete)\(sites\)/.test(readFileSync(file, 'utf8')))
      .filter((file) => {
        const code = readFileSync(file, 'utf8');
        return /\.delete\(sites\)/.test(code) || /update\(sites\)\s*\.set\(\{[^}]*organizationId/.test(code);
      })
      .map((file) => relative(srcRoot, file));
    expect(writers.sort()).toEqual([
      join('services', 'environments', 'environment-service.ts'),
      join('services', 'organization-operations.ts'),
    ]);
  });

  it('deleting a Content Environment invalidates the child site after the delete (#853)', () => {
    const source = read('services/environments/environment-service.ts');
    const start = source.indexOf('async delete(key: string)');
    expect(start).toBeGreaterThan(-1);
    const body = source.slice(start, source.indexOf('\n  }\n', start));
    const del = body.indexOf('.delete(sites)');
    expect(del).toBeGreaterThan(-1);
    expect(body.indexOf('invalidateSiteOrganization(', del)).toBeGreaterThan(del);
  });
});

describe('platform seams — package entry points', () => {
  const pkg = JSON.parse(readFileSync(resolve(appRoot, 'package.json'), 'utf8')) as {
    exports: Record<string, string>;
  };

  it('exports the app, both runtime entries, the registry and the identity service', () => {
    expect(Object.keys(pkg.exports)).toEqual(
      expect.arrayContaining(['.', './app', './cloudflare', './node', './platform', './identity']),
    );
    expect(pkg.exports['./identity']).toBe('./src/platform/identity/index.ts');
  });

  it('every exported path exists', () => {
    for (const [name, target] of Object.entries(pkg.exports)) {
      expect(existsSync(resolve(appRoot, target)), `${name} → ${target}`).toBe(true);
    }
  });

  it('the Workers entry still exports the handler and every Durable Object', () => {
    const entry = read('cloudflare.ts');
    expect(entry).toMatch(/export default Sentry\.withSentry\(/);
    expect(entry).toContain("export { SiteRoom } from './realtime/site-room';");
    expect(entry).toContain("export { PageviewCounter } from './pageviews/counter-do';");
    expect(entry).toContain("export { MembershipFilter } from './membership-filter/filter-do';");
  });

  it('the contracts package exports the seam contracts', () => {
    const contracts = JSON.parse(
      readFileSync(resolve(appRoot, '../../packages/contracts/package.json'), 'utf8'),
    ) as { exports: Record<string, string>; publishConfig: { exports: Record<string, unknown> } };
    expect(contracts.exports['./platform']).toBe('./src/platform/index.ts');
    expect(contracts.publishConfig.exports['./platform']).toBeDefined();
  });
});

describe('platform seams — usage emitter mount (index.ts)', () => {
  const source = read('index.ts');

  it('mounts withUsage globally, directly after withRuntime and before any router', () => {
    const runtime = source.indexOf("app.use('*', withRuntime());");
    const usage = source.indexOf("app.use('*', withUsage());");
    const cors = source.indexOf("cors({");
    const firstRoute = source.search(/\bapp\.route\(/);
    expect(runtime).toBeGreaterThan(-1);
    expect(usage).toBeGreaterThan(runtime);
    // Nothing but comments between the two mounts.
    expect(source.slice(runtime, usage).replace(/\/\/.*$/gm, '').trim()).toBe("app.use('*', withRuntime());");
    expect(cors).toBeGreaterThan(usage);
    expect(firstRoute).toBeGreaterThan(usage);
  });

  it('hands the drain to waitUntil instead of awaiting it on the response', () => {
    const middleware = read('middleware/usage.ts').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    expect(middleware).toContain('(drain) => runDetached(c, drain)');
    expect(middleware).not.toMatch(/await\s+drain/);
  });

  it('both agent-run consumers pass the runtime so queued runs report usage', () => {
    expect(read('cloudflare-agent-queue.ts')).toMatch(/env: workerEnv, runtime,/);
    expect(read('serve.ts')).toMatch(/registerAgentRunWorker\(\{[\s\S]*?\n\s+runtime,\n\s+\}\);/);
  });
});

describe('platform seams — tenant state mounts (index.ts)', () => {
  const source = read('index.ts');

  it('mounts withTenantState directly after withSiteMembership on the authenticated chain', () => {
    const chain = source.match(/api\.use\('\*',\s*withTenant\(\),[^\n]*\);/)?.[0] ?? '';
    // After membership: the caller is known, so the mode and its reasonCode
    // are told to members only (#1106 review, finding 3). Before the rate
    // limiter: a refused request costs no counter.
    expect(chain).toContain('withTenantExists(), withAiIpRateLimit(), withAuth(), withSiteMembership(), withTenantState(), withRateLimit(),');
  });

  /**
   * Every public (pre-auth) mount that serves or changes one site, and how
   * tenant state gates it. A new public surface must be added here, or to
   * UNGATED_PUBLIC with the reason the docs give.
   */
  const GATED_PUBLIC: Record<string, string> = {
    "app.use('/api/v1/deliver/*', withDeliveryTenantState(deliverPathSiteId));": 'read',
    // Forms (#870) are registered by exact path and method, not with `app.route`.
    "app.get('/api/v1/forms/:formId/public', withTenant(), withDb(), withTenantExists(), withPublicTenantState((c) => c.get('siteId'), 'read'), getPublicForm);": 'read',
    "app.post('/api/v1/forms/:formId/submissions', withTenant(), withDb(), withTenantExists(), withPublicTenantState((c) => c.get('siteId'), 'write'), postSubmission);": 'write',
    "app.use('/api/v1/chat-agent/slack/:siteId/*', withPublicTenantState(pathParamSiteId('siteId'), 'write'));": 'write',
    "app.use('/api/v1/chat-agent/webhook/:siteId/*', withPublicTenantState(pathParamSiteId('siteId'), 'write'));": 'write',
    "app.use('/api/v1/integrations/git/webhook/:provider/:siteId/*', withPublicTenantState(pathParamSiteId('siteId'), 'write'));": 'write',
    "app.use('/api/v1/pageviews/:site_id/hit', withPublicTenantState(pathParamSiteId('site_id'), 'read'));": 'read',
    "app.use('/api/v1/commerce-webhooks/:site_id/:provider', withPublicTenantState(pathParamSiteId('site_id'), 'write'));": 'write',
    "app.use('/api/v1/experiment-events/:site_id', withPublicTenantState(pathParamSiteId('site_id'), 'read'));": 'read',
    "app.use('/.well-known/webfinger', withPublicTenantState(hostSiteId, 'read'));": 'read',
    "app.use('/.well-known/webfinger/*', withPublicTenantState(hostSiteId, 'read'));": 'read',
    "app.use('/api/ap/*', withPublicTenantState(hostSiteId, readOrWriteByMethod));": 'read (GET) / write (POST)',
  };
  /** Public surfaces gated inside their router or handler, where the site is learned. */
  const GATED_IN_HANDLER: Record<string, string[]> = {
    'routes/deployments.ts': [
      "deploymentsWebhookRouter.post('/:provider/:siteId', withPublicTenantState(pathParamSiteId('siteId'), 'maintain'),",
      "deploymentsWebhookRouter.post('/:provider', withTenant(), withPublicTenantState((c) => c.get('siteId'), 'maintain'),",
    ],
    'routes/video-public.ts': [
      "if (!(await publicSiteServed(c, target.siteId, 'maintain'))) return tenantNotFound(c);",
      "if (!(await publicSiteServed(c, claims.siteId, 'read'))) return gone();",
    ],
    'routes/shares.ts': ["siteServed: (siteId) => publicSiteServed(c, siteId, 'read'),"],
    'routes/files.ts': ['const tenantRefusal = await signedUploadTenantRefusal(c, payload.siteId);'],
    'middleware/organization-access-guard.ts': ['const refusal = await organizationTenantStateRefusal(c);'],
    // `org:*` tools name their organization in the body, not through the site.
    'routes/mcp.ts': ['const refusal = await organizationToolTenantRefusal(c, target);'],
  };
  /** Public mounts left ungated on purpose; each is listed in the docs' mode table. */
  const UNGATED_PUBLIC = [
    "app.route('/api/v1/utils', publicUtilsRouter);",
    "app.route('/api/v1/system', systemRouter);",
    "app.route('/metrics', metricsRouter);",
    "app.route('/api/v1/ops', opsRouter);",
    "app.route('/health', healthRouter);",
    "app.route('/test-auth', testAuthRouter);",
    "app.route('/api/v1/setup', setupRouter);",
    "app.route('/api/v1/admin/security', recoveryRouter);",
    "app.route('/scim/v2', scimRouter);",
    "app.route('/api/v1/email', emailPublicRouter);",
    "app.route('/.well-known/oauth-protected-resource', protectedResourceRouter);",
    // Member mail links: a recipient's one-click unsubscribe (RFC 8058) must
    // work in every mode, like the CAN-SPAM route above; open and click only
    // record what was already sent.
    "app.route('/api/v1/portal/email', memberEmailPublicRouter);",
    // Pages only: their script calls `/api/v1/auth/*`, which every mode serves.
    "app.route('/api/v1/hosted-auth', hostedAuthRouter);",
    // Instance-level public keys: no tenant, no database.
    "app.route('/.well-known/jwks.json', jwksRouter);",
    // Instance plane (#1108): instance credential, creates an organization
    // and its first site, so there is no tenant whose state to ask yet.
    "app.route('/api/v1/instance', instanceRouter);",
  ];

  it('every public mount is gated with its kind, or listed as ungated', () => {
    for (const mount of Object.keys(GATED_PUBLIC)) expect(source, mount).toContain(mount);
    for (const mount of UNGATED_PUBLIC) expect(source, mount).toContain(mount);
    for (const [file, lines] of Object.entries(GATED_IN_HANDLER)) {
      const text = read(file);
      for (const line of lines) expect(text, `${file}: ${line}`).toContain(line);
    }
    // Every `app.route` before the authenticated `api` mount is classified.
    const apiMount = source.indexOf("app.route('/api/v1', api);");
    const publicRoutes = [...source.slice(0, apiMount).matchAll(/^app\.route\('([^']+)'/gm)].map((m) => m[1]!);
    const gatedPrefixes = [
      '/api/v1/deliver', '/api/v1/chat-agent', '/api/v1/integrations/git', '/api/v1/pageviews',
      '/api/v1/commerce-webhooks', '/api/v1/experiment-events', '/api/v1/deployments/webhook',
      '/api/v1/video', '/api/v1/shares', '/.well-known/webfinger', '/api/ap',
    ];
    const ungatedPrefixes = UNGATED_PUBLIC.map((mount) => /'([^']+)'/.exec(mount)![1]!);
    const unclassified = publicRoutes.filter(
      (path) => !gatedPrefixes.some((p) => path.startsWith(p)) && !ungatedPrefixes.includes(path),
    );
    expect(unclassified, 'classify the new public mount').toEqual([]);
  });

  it('mounts withDeliveryTenantState on delivery after withDb, before anything counts or serves the site', () => {
    const db = source.indexOf("app.use('/api/v1/deliver/*', withDb(), withDeliverRateLimit());");
    const mount = source.indexOf("app.use('/api/v1/deliver/*', withDeliveryTenantState(deliverPathSiteId));");
    const entitlement = source.indexOf("app.use('/api/v1/deliver/*', withEntitlement({");
    const milestone = source.indexOf("app.use('/api/v1/deliver/*', withDeliveryMilestone(deliverPathSiteId));");
    const preview = source.indexOf("app.route('/api/v1/deliver/preview', previewDeliveryRouter);");
    expect(db).toBeGreaterThan(-1);
    expect(mount).toBeGreaterThan(db);
    for (const later of [entitlement, milestone, preview]) expect(later).toBeGreaterThan(mount);
  });

  it('every middleware and helper is a pass-through before anything else when no guard is registered', () => {
    const middleware = read('middleware/tenant-state.ts').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    const bodies = middleware.split('return async (c, next) => {').slice(1);
    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      expect(body.trimStart().startsWith("if (!isPlatformSeamRegistered('tenantState')) return next();")).toBe(true);
    }
    for (const helper of ['organizationTenantStateRefusal', 'organizationToolTenantRefusal', 'signedUploadTenantRefusal', 'publicSiteServed']) {
      const body = middleware.split(`export async function ${helper}(`)[1]?.split('{').slice(1).join('{') ?? '';
      expect(body.trimStart().startsWith("if (!isPlatformSeamRegistered('tenantState')) return"), helper).toBe(true);
    }
  });
});

describe('platform seams — tenant state gate on background work', () => {
  const serve = read('serve.ts');
  const cron = read('cloudflare-cron-parity.ts');
  const worker = read('cloudflare.ts');

  /** Queue consumers that work for the site named in the job. */
  const GATED_CONSUMERS = [
    'registerAgentRunWorker',
    'registerContentIndexingWorker',
    'registerRevalidationWorker',
    'registerCdcDispatchWorker',
    'registerFlowEventWorker',
    'registerFlowRunsWorker',
    'registerEnvelopeMigrationWorker',
  ];
  /** Consumers registered with a shared deps object; the object carries the gate. */
  const GATED_CONSUMER_DEPS: Record<string, string> = {
    registerVetoCommitWorker: 'vetoWorkerDeps',
    registerSchedulerWorker: 'schedulerDeps',
    registerStatusPoller: 'deployPollerDeps',
  };
  /** Consumers that run in every mode, with the reason. */
  const UNGATED_CONSUMERS: Record<string, string> = {
    // Audit rows are evidence of what happened, including on a suspended site
    // (sign-in stays available there). Dropping them would lose the record.
    registerAuditLogWorker: 'audit rows are written in every mode',
  };

  it('every Docker queue consumer is gated or listed as running in every mode', () => {
    const registered = [...new Set([...serve.matchAll(/\b(register\w+(?:Worker|Poller))\(/g)].map((m) => m[1]!))];
    expect(registered.length).toBeGreaterThan(5);
    const classified = [...GATED_CONSUMERS, ...Object.keys(GATED_CONSUMER_DEPS), ...Object.keys(UNGATED_CONSUMERS)];
    expect(registered.filter((name) => !classified.includes(name)), 'classify the new consumer').toEqual([]);
  });

  it('serve.ts passes the gate to every gated consumer', () => {
    for (const name of GATED_CONSUMERS) {
      const call = new RegExp(`\\b${name}\\(\\{[\\s\\S]*?\\n?\\s*\\}\\);`).exec(serve)?.[0] ?? '';
      expect(call, name).toMatch(/\btenantGate\b/);
    }
    for (const [name, deps] of Object.entries(GATED_CONSUMER_DEPS)) {
      expect(serve, name).toContain(`${name}(${deps});`);
      expect(new RegExp(`const ${deps} = \\{[^;]*\\btenantGate\\b[^;]*\\};`).test(serve), deps).toBe(true);
    }
  });

  it('every Workers queue consumer takes the gate from the shared batch resources', () => {
    // Memoised per batch: each site is asked about once per kind (#1106 review, finding 8).
    expect(read('cloudflare-queue-common.ts')).toContain('tenantGate: memoisedSiteWorkGate(siteWorkGate({ runtime, db }))');
    const uses: Record<string, number> = {
      'cloudflare-agent-queue.ts': 1,
      'cloudflare-flow-queue.ts': 2,
      'cloudflare-content-queue.ts': 2,
      'cloudflare-envelope-queue.ts': 1,
    };
    for (const [file, consumers] of Object.entries(uses)) {
      const opened = [...read(file).matchAll(/const \{[^}]*\btenantGate\b[^}]*\} = openWorkerQueueResources\(/g)];
      expect(opened, file).toHaveLength(consumers);
    }
  });

  /** Sweeps that work for one site at a time: each must receive the gate. */
  const GATED_SWEEPS: Record<string, string> = {
    'content-scheduler': 'runSchedulerTick',
    'goal-dispatch': 'runGoalDispatchTick',
    'deployment-poll': 'sweepAllSites',
    'cdc-dispatch': 'runCdcDispatchSweep',
    'veto-sweep': 'sweepDueVetoCommits',
    'backend-template-effects-sweep': 'reconcileBackendTemplateInstallations',
    'retention-sweep': 'sweepRetention',
    'revision-retention': 'sweepRevisionRetention',
    'form-routing': 'sweepFormRouting',
  };
  /**
   * Sweeps that run in every mode: they only scan, expire or quarantine what
   * already exists and produce nothing a tenant sees. Adding one here needs a
   * reason a reviewer can check.
   */
  const UNGATED_SWEEPS: Record<string, string> = {
    'video-sweep': 'settles pipeline state of assets that already exist',
    'malware-scan-sweep': 'a security control; pending files are scanned in every mode',
    'upload-expiry': 'releases storage held by abandoned uploads',
    'coedit-retention': 'prunes co-editing update history past its retention; nothing a tenant sees changes',
    'flow-run-sweep': 'marks runs whose worker died as ended; executes nothing',
    'account-filter': 'rebuilds an instance-level account-existence filter; acts for no site',
  };

  it('every Workers cron sweep is gated or listed as running in every mode', async () => {
    const { MINUTE_SWEEPS, FIVE_MINUTE_SWEEPS, HOURLY_SWEEPS } = await import('../cloudflare-cron-parity');
    const sweeps = Object.keys({ ...MINUTE_SWEEPS, ...FIVE_MINUTE_SWEEPS, ...HOURLY_SWEEPS });
    const classified = [...Object.keys(GATED_SWEEPS), ...Object.keys(UNGATED_SWEEPS)];
    expect(sweeps.filter((tag) => !classified.includes(tag)), 'classify the new sweep').toEqual([]);
    expect(classified.filter((tag) => !sweeps.includes(tag)), 'stale classification').toEqual([]);
  });

  it('both entry points hand the gate to every gated sweep', () => {
    const code = (source: string) => source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    for (const [tag, fn] of Object.entries(GATED_SWEEPS)) {
      // The gate is the first key where the object also holds a callback.
      const workerCall = new RegExp(`\\b${fn}\\(\\{(\\s*tenantGate,|[^;]*\\btenantGate\\b[^;]*\\}\\))`).test(code(cron));
      expect(workerCall, `${tag}: cloudflare-cron-parity.ts`).toBe(true);
      // Docker passes either an inline object or a deps constant that carries it.
      const inline = new RegExp(`\\b${fn}\\(\\{[^;]*\\btenantGate\\b[^;]*\\}\\)`).test(code(serve));
      const viaDeps = [...code(serve).matchAll(new RegExp(`\\b${fn}\\((?:\\{ \\.\\.\\.)?(\\w+)\\b`, 'g'))].some((m) =>
        new RegExp(`const ${m[1]} = \\{[^;]*\\btenantGate\\b[^;]*\\};`).test(serve));
      const viaRegistration = fn === 'runCdcDispatchSweep'
        && /registerCdcDispatchWorker\(\{\s*queue: runtime\.queue,\s*tenantGate,/.test(serve);
      expect(inline || viaDeps || viaRegistration, `${tag}: serve.ts`).toBe(true);
    }
  });

  it('the 2.5.0 ticks run on the pass scope narrowed to sites accepting writes, on both entry points', () => {
    for (const [source, controlDb] of [[serve, 'rotatorDb'], [worker, 'db']] as const) {
      const narrowed = `scope: await openSiteScope(tenantGate, 'write', ${controlDb}, pass.scope)`;
      for (const fn of ['runEnvironmentForkTick', 'runMembersTick', 'runActivityPubTick']) {
        const call = new RegExp(`\\b${fn}\\([\\s\\S]*?\\n\\s*\\)`).exec(source)?.[0] ?? '';
        expect(call, fn).toContain(narrowed);
      }
    }
  });

  it('the job ticks outside the sweep tables receive the gate on both entry points', () => {
    for (const source of [serve, worker]) {
      expect(source).toMatch(/runLocaleJobTick\(\{ \.\.\.localeJobDeps\([^)]*\), tenantGate \}/);
      expect(source).toMatch(/runWeeklyContentDigest\(\{[^}]*\btenantGate\b[^}]*\}\)/);
    }
    expect(serve).toMatch(/const importDeps = \{[^;]*\btenantGate\b[^;]*\};/);
    expect(worker).toMatch(/runImportTick\(\s*\{[^;]*?\btenantGate\b/);
    expect(serve).toMatch(/runDueScheduledFlows\(\{[^}]*\btenantGate\b[^}]*\}\)/);
  });

  it('builds the gate once per process on Docker and once per invocation on Workers', () => {
    expect(serve.match(/siteWorkGate\(/g)).toHaveLength(1);
    expect(worker.match(/siteWorkGate\(/g)).toHaveLength(1);
  });
});

describe('platform seams — identity service surface (@lumibase/cms/identity)', () => {
  // A host compiles against these names. Changing one (or a signature in
  // `@lumibase/contracts/platform` → `identity.ts`) is a new version: bump
  // IDENTITY_SERVICE_VERSION, then update the pins below and the docs.
  it('pins the runtime exports and the version', async () => {
    const surface = await import('../platform/identity');
    expect(Object.keys(surface).sort()).toEqual([
      'CLIENT_IP_FORWARDING_SECRET_ENV',
      'FORWARDED_CLIENT_IP_HEADER',
      'FORWARDED_CLIENT_IP_SIGNATURE_HEADER',
      'FORWARDED_IP_MAX_SKEW_SECONDS',
      'IDENTITY_SERVICE_VERSION',
      'SUSPENSION_SOURCES',
      'forwardClientIp',
      'identityErrorBody',
      'identityService',
      'signForwardedClientIp',
    ]);
    expect(surface.IDENTITY_SERVICE_VERSION).toBe(3);
  });

  it('pins the operations of a service', () => {
    const contract = readFileSync(resolve(appRoot, '../../packages/contracts/src/platform/identity.ts'), 'utf8');
    const ops = (name: string) => {
      const start = contract.indexOf(`export interface ${name} {`);
      expect(start, name).toBeGreaterThan(-1);
      const body = contract.slice(start, contract.indexOf('\n}', start));
      return [...body.matchAll(/^  (\w+)\(/gm)].map((m) => m[1]);
    };
    expect(ops('IdentityPoolOperations')).toEqual(['list', 'get', 'create', 'update', 'detach']);
    expect(ops('IdentityUserOperations')).toEqual([
      'provision', 'get', 'findByEmail', 'disable', 'enable', 'changeRole', 'revokeSessions', 'delete', 'hardDelete',
      'setInitialPassword',
    ]);
  });

  it('the facade stays a facade: no CF binding, no own user table, no new token signing', () => {
    const code = read('platform/identity/index.ts').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    expect(code).not.toMatch(/c\.env\.(DB|KV|R2|QUEUE|CACHE)\b/);
    expect(code).not.toMatch(/pgTable\(|signSessionToken|SignJWT/);
  });
});

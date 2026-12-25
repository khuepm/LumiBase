import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { TenantMode, TenantRef, TenantState, TenantStateGuard } from '@lumibase/contracts/platform';
import type { Database } from '@lumibase/database';
import { MemoryCacheProvider, type Job, type QueueProvider, type RuntimeContext } from '@lumibase/runtime';
import type { AppEnv } from '../../env';
import { readOrWriteByMethod, withDeliveryTenantState, withTenantState } from '../../middleware/tenant-state';
import { withTenantExists } from '../../middleware/tenant-exists';
import { deliverPathSiteId } from '../../modules/activation/delivery-mark';
import { CDC_DISPATCH_QUEUE, registerCdcDispatchWorker } from '../../modules/cdc/change-feed/dispatcher';
import { AGENT_RUNS_QUEUE, registerAgentRunWorker } from '../../services/agent-run-worker';
import { CONTENT_INDEXING_QUEUE, registerContentIndexingWorker } from '../../services/content-indexing-worker';
import { REVALIDATION_DISPATCH_QUEUE, registerRevalidationWorker } from '../../services/content-invalidation';
import { ENVELOPE_MIGRATION_QUEUE, registerEnvelopeMigrationWorker } from '../../services/envelope-migration-worker';
import { FLOW_EVENTS_QUEUE, registerFlowEventWorker } from '../../services/flow-dispatch';
import { FLOW_RUNS_QUEUE, registerFlowRunsWorker } from '../../services/flow-run-service';
import { VETO_COMMITS_QUEUE, registerVetoCommitWorker } from '../../services/veto-commit-worker';
import { siteOwnerDb } from '../../test-utils/site-owner-db';
import { DEFAULT_PLATFORM_SEAMS, defaultTenantStateGuard } from '../defaults';
import { isPlatformSeamRegistered, platform, registerPlatformSeams, resetPlatformSeamsForTests } from '../registry';
import {
  backgroundTenantState,
  batchForOpenSites,
  openSiteScope,
  sitePass,
  siteWorkGate,
  TENANT_STATE_TIMEOUT_MS,
  tenantStateFor,
  type SiteWorkGate,
  type SiteWorkKind,
} from '../tenant-state';
import type { CmsSeamContext } from '../types';

/**
 * Tenant state guard seam.
 *
 * What these tests pin down:
 *  1. nothing registered → every mount and every gate is invisible: same
 *     response, no lookup, the same shared constants;
 *  2. the mode × method × surface matrix (REST, GraphQL, MCP, delivery, queue
 *     consumers), written out here rather than derived from the code under test;
 *  3. a suspended site and an unknown site cannot be told apart on delivery;
 *  4. a guard that throws or answers nonsense never restricts anything.
 */

const OWNERS = { site_a: 'org_1', site_b: 'org_2' };
const ENV = {} as AppEnv['Bindings'];
const MODES: TenantMode[] = ['active', 'read_only', 'suspended'];

afterEach(() => {
  resetPlatformSeamsForTests();
  vi.restoreAllMocks();
});

interface GuardCall {
  ctx: CmsSeamContext;
  tenant: TenantRef;
}

/** A guard answering from a per-site table; sites it does not list are `active`. */
function guardFor(states: Record<string, TenantState | (() => unknown)>) {
  const calls: GuardCall[] = [];
  const guard: TenantStateGuard<RuntimeContext> = {
    getState: async (ctx, tenant) => {
      calls.push({ ctx, tenant });
      const answer = states[tenant.siteId ?? ''];
      if (typeof answer === 'function') return answer() as TenantState;
      return answer ?? { mode: 'active' };
    },
  };
  return { guard, calls };
}

interface Harness {
  app: Hono<AppEnv>;
  lookups: string[];
  cacheReads: () => number;
  handlerRuns: () => number;
}

/**
 * The two mounts as `index.ts` wires them: `withTenantExists` then
 * `withTenantState` on the authenticated chain, `withDeliveryTenantState` on
 * delivery. The delivery handler answers an unknown site the way the real
 * routes do — differently from the middleware — so a test can tell which of
 * the two produced a 404.
 */
function buildApp(options: { mounted?: boolean } = {}): Harness {
  const { db, lookups } = siteOwnerDb(OWNERS);
  const cache = new MemoryCacheProvider();
  const getEntry = vi.spyOn(cache, 'getEntry');
  const runtime = { cache } as unknown as RuntimeContext;
  let runs = 0;

  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.set('requestId', 'req_test');
    c.set('runtime', runtime);
    c.set('db', db);
    await next();
  });
  if (options.mounted !== false) {
    app.use('/api/v1/deliver/*', withDeliveryTenantState(deliverPathSiteId));
  }
  app.all('/api/v1/deliver/page/:site_id/:slug', (c) => {
    runs += 1;
    c.header('Cache-Control', 'public, max-age=60');
    if (!(c.req.param('site_id') in OWNERS)) return c.json({ error: 'Page not found.' }, 404);
    return c.json({ data: { slug: c.req.param('slug') } });
  });
  const api = new Hono<AppEnv>();
  api.use('*', async (c, next) => {
    const siteId = c.req.header('x-lumi-site');
    if (siteId) c.set('siteId', siteId);
    await next();
  });
  api.use('*', withTenantExists());
  // Stands in for `withAuth` + `withSiteMembership`, which run before the
  // tenant state check: a member unless the test says otherwise.
  api.use('*', async (c, next) => {
    const principal = c.req.header('x-test-principal') ?? 'member';
    if (principal === 'member') c.set('auth', { type: 'user', userId: 'u1', roles: [] } as unknown as AppEnv['Variables']['auth']);
    if (principal === 'anonymous') c.set('auth', { type: 'anonymous', roles: ['public'] } as unknown as AppEnv['Variables']['auth']);
    await next();
  });
  if (options.mounted !== false) api.use('*', withTenantState());
  api.all('*', (c) => {
    runs += 1;
    return c.json({ data: { served: true } });
  });
  app.route('/api/v1', api);
  return { app, lookups, cacheReads: () => getEntry.mock.calls.length, handlerRuns: () => runs };
}

function request(
  app: Hono<AppEnv>,
  method: string,
  path: string,
  siteId?: string,
  principal: 'member' | 'anonymous' | 'none' = 'member',
) {
  const headers: Record<string, string> = { 'x-test-principal': principal };
  if (siteId) headers['x-lumi-site'] = siteId;
  return app.request(path, { method, headers }, ENV);
}

async function snapshot(res: Response) {
  return { status: res.status, headers: [...res.headers.entries()].sort(), body: await res.text() };
}

// ─── 1. Nothing registered ────────────────────────────────────────────────────

describe('tenant state — nothing registered', () => {
  it('the default guard answers active with one shared, already-settled value', async () => {
    expect(isPlatformSeamRegistered('tenantState')).toBe(false);
    expect(platform().tenantState).toBe(defaultTenantStateGuard);
    expect(DEFAULT_PLATFORM_SEAMS.tenantState).toBe(defaultTenantStateGuard);
    const ctx: CmsSeamContext = { runtime: {} as RuntimeContext, requestId: null };
    const first = defaultTenantStateGuard.getState(ctx, { siteId: 'site_a', organizationId: 'org_1' });
    const second = defaultTenantStateGuard.getState(ctx, { siteId: 'site_b', organizationId: null });
    expect(first).toBe(second);
    expect(await first).toEqual({ mode: 'active' });
  });

  it('the mounts change no response: status, headers and body match an app without them', async () => {
    const requests: [string, string, string | undefined][] = [
      ['GET', '/api/v1/items/posts', 'site_a'],
      ['POST', '/api/v1/items/posts', 'site_a'],
      ['DELETE', '/api/v1/items/posts/1', 'site_a'],
      ['POST', '/api/v1/graphql', 'site_a'],
      ['POST', '/api/v1/mcp', 'site_a'],
      ['GET', '/api/v1/items/posts', 'site_missing'],
      ['GET', '/api/v1/deliver/page/site_a/home', undefined],
      ['GET', '/api/v1/deliver/page/site_missing/home', undefined],
      ['GET', '/api/v1/deliver/page/not%20an%20id/home', undefined],
    ];
    for (const [method, path, siteId] of requests) {
      const mounted = await snapshot(await request(buildApp().app, method, path, siteId));
      const bare = await snapshot(await request(buildApp({ mounted: false }).app, method, path, siteId));
      expect(mounted, `${method} ${path}`).toEqual(bare);
    }
  });

  it('the mounts cost no lookup: no site → organization query, no cache read of their own', async () => {
    const mounted = buildApp();
    const bare = buildApp({ mounted: false });
    for (const harness of [mounted, bare]) {
      await request(harness.app, 'POST', '/api/v1/items/posts', 'site_a');
      await request(harness.app, 'GET', '/api/v1/deliver/page/site_a/home');
    }
    expect(mounted.lookups).toEqual(bare.lookups);
    expect(mounted.cacheReads()).toBe(bare.cacheReads());
  });

  it('the request helper and the background gate answer without touching the database', async () => {
    const db = new Proxy({}, { get: () => { throw new Error('database touched'); } }) as Database;
    const runtime = { cache: new MemoryCacheProvider() } as unknown as RuntimeContext;
    const gate = siteWorkGate({ runtime, db });
    // One shared constant: nothing is allocated per entry point or per batch.
    expect(siteWorkGate({ runtime, db })).toBe(gate);
    for (const kind of ['write', 'maintain'] as const) expect(await gate.allows('site_a', kind)).toBe(true);
    expect(await backgroundTenantState({ runtime, db, siteId: 'site_a' })).toEqual({ mode: 'active' });
    let reads = 0;
    const rows = await batchForOpenSites(gate, 'write', async (excluded) => {
      reads += 1;
      expect(excluded).toEqual([]);
      return [{ siteId: 'site_a' }];
    });
    expect(rows).toEqual([{ siteId: 'site_a' }]);
    expect(reads).toBe(1);
  });
});

// ─── 2. Matrix: mode × method × surface ───────────────────────────────────────

const API_SURFACES = {
  rest: '/api/v1/items/posts',
  graphql: '/api/v1/graphql',
  mcp: '/api/v1/mcp',
} as const;
const METHODS = ['GET', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
const SAFE = new Set<string>(['GET', 'HEAD', 'OPTIONS']);

/** The expected outcome, stated independently of the implementation. */
function expectedApiStatus(mode: TenantMode, method: string): { status: number; code?: string } {
  if (mode === 'active') return { status: 200 };
  if (mode === 'suspended') return { status: 403, code: 'TENANT_SUSPENDED' };
  return SAFE.has(method) ? { status: 200 } : { status: 403, code: 'TENANT_READ_ONLY' };
}

describe('tenant state — authenticated API matrix (REST, GraphQL, MCP)', () => {
  for (const mode of MODES) {
    for (const [surface, path] of Object.entries(API_SURFACES)) {
      for (const method of METHODS) {
        const expected = expectedApiStatus(mode, method);
        it(`${mode} · ${surface} · ${method} → ${expected.status}${expected.code ? ` ${expected.code}` : ''}`, async () => {
          registerPlatformSeams({ tenantState: guardFor({ site_a: { mode } }).guard });
          const harness = buildApp();
          const res = await request(harness.app, method, path, 'site_a');
          expect(res.status).toBe(expected.status);
          expect(harness.handlerRuns()).toBe(expected.status === 200 ? 1 : 0);
          if (expected.code && method !== 'HEAD') {
            const body = await res.json() as { errors: { code: string; message: string }[] };
            expect(body.errors).toHaveLength(1);
            expect(body.errors[0]!.code).toBe(expected.code);
            expect(Object.keys(body.errors[0]!).sort()).toEqual(['code', 'message']);
          }
        });
      }
    }
  }

  it('one refusal shape on every surface, with the guard\'s reasonCode when it gave one', async () => {
    registerPlatformSeams({
      tenantState: guardFor({ site_a: { mode: 'read_only', reasonCode: 'maintenance' } }).guard,
    });
    const bodies = new Set<string>();
    for (const path of Object.values(API_SURFACES)) {
      bodies.add(await (await request(buildApp().app, 'POST', path, 'site_a')).text());
    }
    expect([...bodies]).toEqual([
      JSON.stringify({
        errors: [{
          code: 'TENANT_READ_ONLY',
          message: 'This site is read-only; changes are not accepted.',
          reasonCode: 'maintenance',
        }],
      }),
    ]);
  });

  it('never echoes a reasonCode that is not a short identifier', async () => {
    for (const reasonCode of ['<script>alert(1)</script>', 'x'.repeat(65), '', 42 as unknown as string]) {
      resetPlatformSeamsForTests();
      registerPlatformSeams({ tenantState: guardFor({ site_a: { mode: 'suspended', reasonCode } }).guard });
      const res = await request(buildApp().app, 'GET', '/api/v1/items/posts', 'site_a');
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ errors: [{ code: 'TENANT_SUSPENDED', message: 'This site is suspended.' }] });
    }
  });
});

describe('tenant state — routes that stay available', () => {
  // [path, method, served while read_only, served while suspended]
  const cases: [string, string, boolean, boolean][] = [
    ['/api/v1/auth/login', 'POST', true, true],
    ['/api/v1/auth/refresh', 'POST', true, true],
    ['/api/v1/auth/logout', 'POST', true, true],
    ['/api/v1/auth/forgot-password', 'POST', true, true],
    ['/api/v1/auth/reset-password', 'POST', true, true],
    // Under `/auth`, but they add someone to the site rather than sign an
    // existing account in: a self-registration creates a subscriber account
    // and membership, a site invite creates a membership. Writes like any other.
    ['/api/v1/auth/register', 'POST', false, false],
    ['/api/v1/auth/register/', 'POST', false, false],
    ['/api/v1/auth/site-invite', 'POST', false, false],
    ['/api/v1/me/data-export', 'GET', true, true],
    ['/api/v1/me', 'GET', true, false],
    ['/api/v1/me', 'PATCH', true, false],
    ['/api/v1/me/tfa/enroll', 'POST', true, false],
    // Look-alikes of the exempt prefixes are not exempt.
    ['/api/v1/authz', 'POST', false, false],
    ['/api/v1/media', 'POST', false, false],
    ['/api/v1/me-too', 'POST', false, false],
    ['/api/v1/items/auth', 'POST', false, false],
  ];
  for (const [path, method, whileReadOnly, whileSuspended] of cases) {
    it(`${method} ${path}: read_only ${whileReadOnly ? 'served' : 'refused'}, suspended ${whileSuspended ? 'served' : 'refused'}`, async () => {
      for (const [mode, served] of [['read_only', whileReadOnly], ['suspended', whileSuspended]] as const) {
        resetPlatformSeamsForTests();
        registerPlatformSeams({ tenantState: guardFor({ site_a: { mode } }).guard });
        const res = await request(buildApp().app, method, path, 'site_a');
        expect(res.status, mode).toBe(served ? 200 : 403);
      }
    });
  }
});

describe('tenant state — delivery matrix', () => {
  for (const mode of MODES) {
    for (const method of ['GET', 'HEAD'] as const) {
      const served = mode !== 'suspended';
      it(`${mode} · delivery · ${method} → ${served ? 200 : '404 TENANT_NOT_FOUND'}`, async () => {
        registerPlatformSeams({ tenantState: guardFor({ site_a: { mode } }).guard });
        const harness = buildApp();
        const res = await request(harness.app, method, '/api/v1/deliver/page/site_a/home');
        expect(res.status).toBe(served ? 200 : 404);
        expect(harness.handlerRuns()).toBe(served ? 1 : 0);
        if (!served && method === 'GET') {
          expect(await res.json()).toEqual({ errors: [{ code: 'TENANT_NOT_FOUND', message: 'Unknown site.' }] });
        }
      });
    }
  }
});

// ─── Queue consumers ──────────────────────────────────────────────────────────

class WorkStarted extends Error {}

/**
 * A database that proves the consumer started working: any use of it is
 * recorded, then throws. Recorded as well as thrown because some consumers
 * catch their own failures (the veto worker turns one into a retry).
 */
function tripwireDb(): { db: Database; touched: () => boolean } {
  let touched = false;
  const db = new Proxy({}, { get: () => { touched = true; throw new WorkStarted(); } }) as Database;
  return { db, touched: () => touched };
}

function captureQueue() {
  const handlers = new Map<string, (job: Job<unknown>) => Promise<void>>();
  const queue = {
    enqueue: async () => 'job_1',
    process: (name: string, handler: (job: Job<unknown>) => Promise<void>) => { handlers.set(name, handler); },
    getStatus: async () => null,
  } as unknown as QueueProvider;
  return { queue, handlers };
}

function gateIn(mode: TenantMode): SiteWorkGate {
  const { db } = siteOwnerDb(OWNERS);
  const runtime = { cache: new MemoryCacheProvider() } as unknown as RuntimeContext;
  return siteWorkGate({ runtime, db });
}

interface ConsumerCase {
  queue: string;
  kind: SiteWorkKind;
  jobName: string;
  data: Record<string, unknown>;
  /** Registers the real consumer; resolves `true` once the job reached its work. */
  register: (queue: QueueProvider, tenantGate: SiteWorkGate) => { worked: () => boolean; stop?: () => void };
}

const tripwired = (register: (db: Database) => void) => {
  const { db, touched } = tripwireDb();
  register(db);
  return { worked: touched };
};

const CONSUMERS: ConsumerCase[] = [
  {
    queue: AGENT_RUNS_QUEUE, kind: 'write', jobName: 'execute',
    data: { siteId: 'site_a', goalId: 'g1', runId: 'r1', skillName: 'noop', arguments: {} },
    register: (queue, tenantGate) => tripwired((db) => registerAgentRunWorker({ db, queue, tenantGate, env: {} })),
  },
  {
    queue: FLOW_RUNS_QUEUE, kind: 'write', jobName: 'flow:run',
    data: { siteId: 'site_a', flowId: 'f1', runId: 'r1' },
    register: (queue, tenantGate) => tripwired((db) => registerFlowRunsWorker({ db, queue, tenantGate })),
  },
  {
    queue: FLOW_EVENTS_QUEUE, kind: 'write', jobName: 'flow:event',
    data: { siteId: 'site_a', flowId: 'f1' },
    register: (queue, tenantGate) => tripwired((db) => registerFlowEventWorker({ db, queue, tenantGate })),
  },
  {
    queue: VETO_COMMITS_QUEUE, kind: 'write', jobName: 'commit',
    data: { siteId: 'site_a', approvalId: 'a1' },
    register: (queue, tenantGate) => tripwired((db) => registerVetoCommitWorker({ db, queue, tenantGate })),
  },
  {
    queue: CONTENT_INDEXING_QUEUE, kind: 'maintain', jobName: 'search:index',
    data: { siteId: 'site_a', collection: 'posts', id: 'i1', data: {} },
    register: (queue, tenantGate) =>
      tripwired((db) => registerContentIndexingWorker({ db, queue, search: {} as never, tenantGate })),
  },
  {
    queue: REVALIDATION_DISPATCH_QUEUE, kind: 'maintain', jobName: 'dispatch',
    data: { siteId: 'site_a', collection: 'posts' },
    register: (queue, tenantGate) => tripwired((db) => registerRevalidationWorker({ db, queue, tenantGate })),
  },
  {
    queue: ENVELOPE_MIGRATION_QUEUE, kind: 'maintain', jobName: 'migrate',
    data: { siteId: 'site_a' },
    register: (queue, tenantGate) =>
      tripwired((db) => registerEnvelopeMigrationWorker({ db, queue, keyProvider: {} as never, tenantGate })),
  },
  {
    queue: CDC_DISPATCH_QUEUE, kind: 'maintain', jobName: 'dispatch',
    data: { siteId: 'site_a' },
    register: (queue, tenantGate) => {
      let dispatched = false;
      const stop = registerCdcDispatchWorker({
        queue,
        tenantGate,
        subscriptions: { listActiveSiteIds: async () => [] } as never,
        buildDispatcher: () => ({ dispatchSite: async () => { dispatched = true; } }) as never,
        sweepIntervalMs: 3_600_000,
      });
      return { worked: () => dispatched, stop };
    },
  },
];

/** The expected outcome, stated independently of the implementation. */
const WORK_RUNS: Record<SiteWorkKind, Record<TenantMode, boolean>> = {
  write: { active: true, read_only: false, suspended: false },
  maintain: { active: true, read_only: true, suspended: false },
};

describe('tenant state — queue consumer matrix', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  async function deliver(consumer: ConsumerCase, tenantGate: SiteWorkGate | undefined) {
    const { queue, handlers } = captureQueue();
    const registered = consumer.register(queue, tenantGate as SiteWorkGate);
    const handler = handlers.get(consumer.queue);
    expect(handler, `${consumer.queue} registered a handler`).toBeDefined();
    let started = false;
    try {
      await handler!({ id: 'job_1', name: consumer.jobName, data: consumer.data, status: 'active' });
    } catch (err) {
      // Anything thrown came from the work itself: the gate never rejects.
      started = true;
      if (!(err instanceof WorkStarted)) expect(String(err)).not.toMatch(/tenant/i);
    }
    registered.stop?.();
    return started || registered.worked();
  }

  for (const consumer of CONSUMERS) {
    for (const mode of MODES) {
      const runs = WORK_RUNS[consumer.kind][mode];
      it(`${mode} · ${consumer.queue} → ${runs ? 'runs' : 'skipped'}`, async () => {
        registerPlatformSeams({ tenantState: guardFor({ site_a: { mode } }).guard });
        expect(await deliver(consumer, gateIn(mode))).toBe(runs);
      });
    }

    it(`${consumer.queue} runs without a gate, and with the default one`, async () => {
      expect(await deliver(consumer, undefined)).toBe(true);
      expect(await deliver(consumer, gateIn('active'))).toBe(true);
    });
  }

  it('a skipped job is acknowledged (the handler resolves) and logged without its payload', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    registerPlatformSeams({ tenantState: guardFor({ site_a: { mode: 'suspended' } }).guard });
    const consumer = CONSUMERS[0]!;
    const { queue, handlers } = captureQueue();
    consumer.register(queue, gateIn('suspended'));
    await expect(
      handlers.get(consumer.queue)!({ id: 'job_1', name: consumer.jobName, data: consumer.data, status: 'active' }),
    ).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![1]).toEqual({ queue: AGENT_RUNS_QUEUE, siteId: 'site_a', kind: 'write' });
  });

  it('asks about the job\'s own site, with its organization and no request id', async () => {
    const { guard, calls } = guardFor({ site_b: { mode: 'suspended' } });
    registerPlatformSeams({ tenantState: guard });
    const gate = gateIn('active');
    expect(await gate.allows('site_a', 'write')).toBe(true);
    expect(await gate.allows('site_b', 'write')).toBe(false);
    expect(calls.map((call) => call.tenant)).toEqual([
      { siteId: 'site_a', organizationId: 'org_1' },
      { siteId: 'site_b', organizationId: 'org_2' },
    ]);
    expect(calls.every((call) => call.ctx.requestId === null)).toBe(true);
  });
});

// ─── 3. Suspended ≡ unknown on delivery ───────────────────────────────────────

describe('tenant state — a suspended site is indistinguishable from an unknown one on delivery', () => {
  const paths = (siteId: string) => [
    `/api/v1/deliver/page/${siteId}/home`,
    `/api/v1/deliver/llms.txt/${siteId}`,
    `/api/v1/deliver/preview/${siteId}/items/posts`,
  ];

  for (const method of ['GET', 'HEAD', 'POST'] as const) {
    it(`${method}: same status, same headers, same body`, async () => {
      registerPlatformSeams({
        tenantState: guardFor({ site_a: { mode: 'suspended', reasonCode: 'abuse' } }).guard,
      });
      const suspendedPaths = paths('site_a');
      const unknownPaths = paths('site_zz');
      for (let i = 0; i < suspendedPaths.length; i += 1) {
        // Separate apps: neither answer can be shaped by the other's cache entry.
        const suspended = await snapshot(await request(buildApp().app, method, suspendedPaths[i]!));
        const unknown = await snapshot(await request(buildApp().app, method, unknownPaths[i]!));
        expect(suspended.status).toBe(404);
        expect(suspended).toEqual(unknown);
        if (method !== 'HEAD') {
          expect(JSON.parse(suspended.body)).toEqual({
            errors: [{ code: 'TENANT_NOT_FOUND', message: 'Unknown site.' }],
          });
        }
        // Nothing about the state reaches the client.
        expect(JSON.stringify(suspended)).not.toMatch(/suspend|abuse|TENANT_SUSPENDED/i);
      }
    });
  }

  it('stays identical on a repeat request, once both answers come from the cache', async () => {
    registerPlatformSeams({ tenantState: guardFor({ site_a: { mode: 'suspended' } }).guard });
    const harness = buildApp();
    const first = {
      suspended: await snapshot(await request(harness.app, 'GET', '/api/v1/deliver/page/site_a/home')),
      unknown: await snapshot(await request(harness.app, 'GET', '/api/v1/deliver/page/site_zz/home')),
    };
    const second = {
      suspended: await snapshot(await request(harness.app, 'GET', '/api/v1/deliver/page/site_a/home')),
      unknown: await snapshot(await request(harness.app, 'GET', '/api/v1/deliver/page/site_zz/home')),
    };
    expect(first.suspended).toEqual(first.unknown);
    expect(second.suspended).toEqual(second.unknown);
    expect(second.suspended).toEqual(first.suspended);
    expect(harness.handlerRuns()).toBe(0);
  });

  it('the route handler never runs for either, so nothing route-specific can leak', async () => {
    registerPlatformSeams({ tenantState: guardFor({ site_a: { mode: 'suspended' } }).guard });
    const harness = buildApp();
    await request(harness.app, 'GET', '/api/v1/deliver/page/site_a/home');
    await request(harness.app, 'GET', '/api/v1/deliver/page/site_zz/home');
    expect(harness.handlerRuns()).toBe(0);
  });

  it('the guard is never asked about a site that does not exist', async () => {
    const { guard, calls } = guardFor({});
    registerPlatformSeams({ tenantState: guard });
    await request(buildApp().app, 'GET', '/api/v1/deliver/page/site_zz/home');
    expect(calls).toEqual([]);
  });

  it('leaves a malformed id and an unreadable path to the route', async () => {
    registerPlatformSeams({ tenantState: guardFor({}).guard });
    const harness = buildApp();
    const res = await request(harness.app, 'GET', '/api/v1/deliver/page/not%20an%20id/home');
    expect(await res.json()).toEqual({ error: 'Page not found.' });
    expect(harness.handlerRuns()).toBe(1);
    expect(harness.lookups).toEqual([]);
  });
});

// ─── 4. Asking the guard ──────────────────────────────────────────────────────

describe('tenant state — asking the guard', () => {
  it('asks once per request and hands the handler the same state', async () => {
    const { guard, calls } = guardFor({ site_a: { mode: 'read_only', reasonCode: 'migration' } });
    registerPlatformSeams({ tenantState: guard });
    const { db } = siteOwnerDb(OWNERS);
    const runtime = { cache: new MemoryCacheProvider() } as unknown as RuntimeContext;
    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('requestId', 'req_test');
      c.set('runtime', runtime);
      c.set('db', db);
      c.set('siteId', 'site_a');
      await next();
    });
    app.use('*', withTenantState());
    app.get('*', async (c) => {
      const first = await tenantStateFor(c);
      const second = await tenantStateFor(c);
      return c.json({ data: { state: first, same: first === second } });
    });
    const res = await app.request('/api/v1/items/posts', {}, ENV);
    expect(await res.json()).toEqual({
      data: { state: { mode: 'read_only', reasonCode: 'migration' }, same: true },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.tenant).toEqual({ siteId: 'site_a', organizationId: 'org_1' });
    expect(calls[0]!.ctx.requestId).toBe('req_test');
    expect(calls[0]!.ctx.runtime).toBe(runtime);
  });

  it('a request with no site is not put to the guard', async () => {
    const { guard, calls } = guardFor({});
    registerPlatformSeams({ tenantState: guard });
    const harness = buildApp();
    const res = await request(harness.app, 'POST', '/api/v1/orgs');
    expect(res.status).toBe(200);
    expect(calls).toEqual([]);
  });

  it('a site in one mode does not affect another site', async () => {
    registerPlatformSeams({ tenantState: guardFor({ site_a: { mode: 'suspended' } }).guard });
    const harness = buildApp();
    expect((await request(harness.app, 'POST', '/api/v1/items/posts', 'site_a')).status).toBe(403);
    expect((await request(harness.app, 'POST', '/api/v1/items/posts', 'site_b')).status).toBe(200);
    expect((await request(harness.app, 'GET', '/api/v1/deliver/page/site_a/home')).status).toBe(404);
    expect((await request(harness.app, 'GET', '/api/v1/deliver/page/site_b/home')).status).toBe(200);
  });

  describe('fails open', () => {
    const broken: [string, () => unknown][] = [
      ['throws', () => { throw new Error('state store down'); }],
      ['answers null', () => null],
      ['answers an unknown mode', () => ({ mode: 'frozen' })],
      ['answers a bare string', () => 'suspended'],
    ];
    for (const [label, answer] of broken) {
      it(`a guard that ${label} restricts nothing, and the failure is logged`, async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        registerPlatformSeams({ tenantState: guardFor({ site_a: answer }).guard });
        const harness = buildApp();
        expect((await request(harness.app, 'DELETE', '/api/v1/items/posts/1', 'site_a')).status).toBe(200);
        expect((await request(harness.app, 'GET', '/api/v1/deliver/page/site_a/home')).status).toBe(200);
        expect(await gateIn('active').allows('site_a', 'write')).toBe(true);
        expect(error).toHaveBeenCalledTimes(3);
        expect(error.mock.calls[0]![1]).toMatchObject({ seam: 'tenantState', operation: 'getState' });
      });
    }

    it('a guard that never answers restricts nothing once TENANT_STATE_TIMEOUT_MS has passed', async () => {
      vi.useFakeTimers();
      try {
        const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        registerPlatformSeams({ tenantState: { getState: () => new Promise<TenantState>(() => undefined) } });
        const harness = buildApp();
        const write = request(harness.app, 'DELETE', '/api/v1/items/posts/1', 'site_a');
        const delivery = request(harness.app, 'GET', '/api/v1/deliver/page/site_a/home');
        const work = gateIn('active').allows('site_a', 'write');
        await vi.advanceTimersByTimeAsync(TENANT_STATE_TIMEOUT_MS);
        expect((await write).status).toBe(200);
        expect((await delivery).status).toBe(200);
        expect(await work).toBe(true);
        expect(error).toHaveBeenCalledTimes(3);
        expect(error.mock.calls[0]![1]).toMatchObject({ seam: 'tenantState', operation: 'getState' });
        // No timer outlives an answered request.
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('a guard that answers in time leaves no timer behind', async () => {
      vi.useFakeTimers();
      try {
        registerPlatformSeams({ tenantState: guardFor({ site_a: { mode: 'read_only' } }).guard });
        expect(await gateIn('read_only').allows('site_a', 'write')).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

// ─── Sweep helpers ────────────────────────────────────────────────────────────

describe('tenant state — sweep helpers', () => {
  const closed = (sites: string[]): SiteWorkGate => ({
    allows: vi.fn(async (siteId: string) => !sites.includes(siteId)),
  });

  it('sitePass asks about each site once per pass', async () => {
    const gate = closed(['site_b']);
    const open = sitePass(gate, 'write');
    expect(await Promise.all(['site_a', 'site_b', 'site_a', 'site_b'].map(open))).toEqual([true, false, true, false]);
    expect(gate.allows).toHaveBeenCalledTimes(2);
    expect(await sitePass(undefined, 'write')('site_b')).toBe(true);
  });

  it('batchForOpenSites re-reads without closed sites, so they cannot hold the batch', async () => {
    // Two due rows per site, batch of two, ordered so the closed sites come first.
    const due = ['site_x', 'site_x', 'site_y', 'site_y', 'site_a', 'site_a'].map((siteId, n) => ({ siteId, n }));
    const reads: string[][] = [];
    const rows = await batchForOpenSites(closed(['site_x', 'site_y']), 'write', async (excluded) => {
      reads.push([...excluded]);
      return due.filter((row) => !excluded.includes(row.siteId)).slice(0, 2);
    });
    expect(rows.map((row) => row.siteId)).toEqual(['site_a', 'site_a']);
    expect(reads).toEqual([[], ['site_x'], ['site_x', 'site_y']]);
  });

  it('batchForOpenSites stops re-reading after a few rounds and still returns no closed row', async () => {
    let reads = 0;
    const rows = await batchForOpenSites(closed(['s0', 's1', 's2', 's3', 's4', 's5']), 'write', async (excluded) => {
      reads += 1;
      return [{ siteId: `s${excluded.length}` }, { siteId: 'site_a' }];
    });
    expect(reads).toBe(4);
    expect(rows).toEqual([{ siteId: 'site_a' }]);
  });

  /** A control db whose site table holds `ids`; counts the statements sent. */
  function siteTable(ids: string[]) {
    let selects = 0;
    const db = {
      select: () => {
        selects += 1;
        return { from: () => ({ where: async () => ids.map((id) => ({ id })) }) };
      },
    } as unknown as Database;
    return { db, selects: () => selects };
  }

  it('openSiteScope: without a gate the pass scope is returned as is, without a statement', async () => {
    const untouchable = new Proxy({}, { get: () => { throw new Error('database touched'); } }) as Database;
    const scope = { exclude: ['site_r'] };
    expect(await openSiteScope(undefined, 'write', untouchable, scope)).toBe(scope);
    expect(await openSiteScope(undefined, 'write', untouchable, undefined)).toBeUndefined();
    const runtime = { cache: new MemoryCacheProvider() } as unknown as RuntimeContext;
    const ungated = siteWorkGate({ runtime, db: untouchable });
    expect(await openSiteScope(ungated, 'write', untouchable, scope)).toBe(scope);
  });

  it('openSiteScope: an unscoped pass leaves out the closed sites', async () => {
    const table = siteTable(['site_a', 'site_b', 'site_c']);
    expect(await openSiteScope(closed(['site_b']), 'write', table.db, undefined)).toEqual({ exclude: ['site_b'] });
    expect(table.selects()).toBe(1);
  });

  it('openSiteScope: a default-database pass keeps its exclusions and adds the closed sites', async () => {
    const table = siteTable(['site_a', 'site_b']);
    expect(await openSiteScope(closed(['site_b']), 'write', table.db, { exclude: ['site_r'] })).toEqual({
      exclude: ['site_r', 'site_b'],
    });
  });

  it('openSiteScope: a routed pass narrows its include list without reading the site table', async () => {
    const table = siteTable([]);
    const gate = closed(['site_b']);
    expect(await openSiteScope(gate, 'write', table.db, { include: ['site_a', 'site_b'] })).toEqual({ include: ['site_a'] });
    expect(table.selects()).toBe(0);
    expect(gate.allows).toHaveBeenCalledTimes(2);
  });

  it('openSiteScope: nothing closed returns the same scope', async () => {
    const scope = { exclude: ['site_r'] };
    expect(await openSiteScope(closed([]), 'write', siteTable(['site_a']).db, scope)).toBe(scope);
  });
});

describe('tenant state — ActivityPub surface kind', () => {
  it('reads are `read`, the inbox POST is `write`', () => {
    const kindOf = (method: string) => readOrWriteByMethod({ req: { method } } as unknown as Parameters<typeof readOrWriteByMethod>[0]);
    expect(['GET', 'HEAD', 'OPTIONS', 'get'].map(kindOf)).toEqual(['read', 'read', 'read', 'read']);
    expect(['POST', 'PUT', 'DELETE'].map(kindOf)).toEqual(['write', 'write', 'write']);
  });
});

// ─── 5. Review follow-ups (#1106) ─────────────────────────────────────────────

describe('tenant state — who is told the mode (finding 3)', () => {
  const unknownSite = async (method: string, principal: 'anonymous' | 'none') =>
    snapshot(await request(buildApp().app, method, '/api/v1/items/posts', 'site_zz', principal));

  for (const principal of ['anonymous', 'none'] as const) {
    it(`a suspended site reads as unknown to a caller who is not established (${principal})`, async () => {
      registerPlatformSeams({ tenantState: guardFor({ site_a: { mode: 'suspended', reasonCode: 'abuse' } }).guard });
      for (const method of ['GET', 'POST']) {
        const suspended = await snapshot(await request(buildApp().app, method, '/api/v1/items/posts', 'site_a', principal));
        expect(suspended.status).toBe(404);
        expect(suspended).toEqual(await unknownSite(method, principal));
        expect(suspended.body).not.toMatch(/suspend|abuse/i);
      }
    });

    it(`a read_only refusal carries no reasonCode for a caller who is not established (${principal})`, async () => {
      registerPlatformSeams({ tenantState: guardFor({ site_a: { mode: 'read_only', reasonCode: 'maintenance' } }).guard });
      const res = await request(buildApp().app, 'POST', '/api/v1/items/posts', 'site_a', principal);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({
        errors: [{ code: 'TENANT_READ_ONLY', message: 'This site is read-only; changes are not accepted.' }],
      });
    });
  }

  it('a member is told the mode and the reasonCode', async () => {
    registerPlatformSeams({ tenantState: guardFor({ site_a: { mode: 'suspended', reasonCode: 'abuse' } }).guard });
    const res = await request(buildApp().app, 'GET', '/api/v1/items/posts', 'site_a', 'member');
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      errors: [{ code: 'TENANT_SUSPENDED', message: 'This site is suspended.', reasonCode: 'abuse' }],
    });
  });
});

describe('tenant state — realtime tickets (finding 6)', () => {
  for (const path of ['/api/v1/realtime/ticket', '/api/v1/realtime/audience-ticket']) {
    it(`POST ${path}: served while read_only, refused while suspended`, async () => {
      registerPlatformSeams({ tenantState: guardFor({ site_a: { mode: 'read_only' } }).guard });
      expect((await request(buildApp().app, 'POST', path, 'site_a')).status).toBe(200);
      resetPlatformSeamsForTests();
      registerPlatformSeams({ tenantState: guardFor({ site_a: { mode: 'suspended' } }).guard });
      expect((await request(buildApp().app, 'POST', path, 'site_a')).status).toBe(403);
    });
  }
  it('other realtime writes are still refused while read_only', async () => {
    registerPlatformSeams({ tenantState: guardFor({ site_a: { mode: 'read_only' } }).guard });
    expect((await request(buildApp().app, 'POST', '/api/v1/realtime/ticket/extra', 'site_a')).status).toBe(403);
  });
});

/** A guard keyed by organization for organization-only refs. */
function orgGuard(states: Record<string, TenantState>) {
  const calls: TenantRef[] = [];
  const guard: TenantStateGuard<RuntimeContext> = {
    getState: async (_ctx, tenant) => {
      calls.push(tenant);
      if (tenant.siteId) return { mode: 'active' };
      return states[tenant.organizationId ?? ''] ?? { mode: 'active' };
    },
  };
  return { guard, calls };
}

describe('tenant state — organization plane (finding 4)', () => {
  const ORG_KEY = { type: 'api_key', apiKeyId: 'k1', apiKey: { scope: 'organization', organizationId: 'org_1' }, roles: [] };

  async function orgApp() {
    const { withOrganizationAccessGuard } = await import('../../middleware/organization-access-guard');
    const { db } = siteOwnerDb(OWNERS);
    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('requestId', 'req_test');
      c.set('runtime', { cache: new MemoryCacheProvider() } as unknown as RuntimeContext);
      c.set('db', db);
      c.set('auth', ORG_KEY as unknown as AppEnv['Variables']['auth']);
      await next();
    });
    app.use('/api/v1/mcp', withTenantState());
    app.all('/api/v1/mcp', (c) => c.json({ data: { served: true } }));
    app.all('/api/v1/orgs/:orgId/sites', withOrganizationAccessGuard('org:read' as never), (c) => c.json({ data: { served: true } }));
    return app;
  }

  for (const [mode, method, status] of [
    ['active', 'POST', 200],
    ['read_only', 'GET', 200],
    ['read_only', 'POST', 403],
    ['suspended', 'GET', 403],
  ] as const) {
    it(`${mode} organization · ${method} /orgs/:orgId/sites → ${status}`, async () => {
      const { guard, calls } = orgGuard({ org_1: { mode, reasonCode: 'billing' } });
      registerPlatformSeams({ tenantState: guard });
      const res = await (await orgApp()).request('/api/v1/orgs/org_1/sites', { method }, ENV);
      expect(res.status).toBe(status);
      expect(calls).toEqual([{ siteId: null, organizationId: 'org_1' }]);
      if (status === 403) expect(((await res.json()) as { errors: { reasonCode?: string }[] }).errors[0]!.reasonCode).toBe('billing');
    });
  }

  it('organization MCP with an organization key and no site asks about the key\'s organization', async () => {
    const { guard, calls } = orgGuard({ org_1: { mode: 'suspended' } });
    registerPlatformSeams({ tenantState: guard });
    const res = await (await orgApp()).request('/api/v1/mcp', { method: 'POST' }, ENV);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { errors: { code: string }[] }).errors[0]!.code).toBe('TENANT_SUSPENDED');
    expect(calls).toEqual([{ siteId: null, organizationId: 'org_1' }]);
  });

  it('nothing is asked with no guard registered', async () => {
    const res = await (await orgApp()).request('/api/v1/orgs/org_1/sites', { method: 'POST' }, ENV);
    expect(res.status).toBe(200);
  });
});

describe('tenant state — public surfaces (finding 1)', () => {
  const KINDS = ['read', 'maintain', 'write'] as const;
  /** The expected outcome, stated independently of the implementation. */
  const SERVED: Record<(typeof KINDS)[number], Record<TenantMode, number>> = {
    read: { active: 200, read_only: 200, suspended: 404 },
    maintain: { active: 200, read_only: 200, suspended: 404 },
    write: { active: 200, read_only: 403, suspended: 404 },
  };

  async function publicApp(kind: (typeof KINDS)[number]) {
    const { withPublicTenantState, pathParamSiteId } = await import('../../middleware/tenant-state');
    const { db } = siteOwnerDb(OWNERS);
    const app = new Hono<AppEnv>();
    let runs = 0;
    app.use('*', async (c, next) => {
      c.set('requestId', 'req_test');
      c.set('runtime', { cache: new MemoryCacheProvider() } as unknown as RuntimeContext);
      c.set('db', db);
      await next();
    });
    // Mounted the way index.ts mounts them: a path parameter on `app.use`.
    app.use('/hook/:siteId/*', withPublicTenantState(pathParamSiteId('siteId'), kind));
    app.post('/hook/:siteId/:integrationId/events', (c) => { runs += 1; return c.json({ data: 'ok' }); });
    return { app, runs: () => runs };
  }

  for (const kind of KINDS) {
    for (const mode of MODES) {
      const expected = SERVED[kind][mode];
      it(`${mode} · ${kind} surface → ${expected}`, async () => {
        registerPlatformSeams({ tenantState: guardFor({ site_a: { mode, reasonCode: 'abuse' } }).guard });
        const { app, runs } = await publicApp(kind);
        const res = await app.request('/hook/site_a/int_1/events', { method: 'POST' }, ENV);
        expect(res.status).toBe(expected);
        expect(runs()).toBe(expected === 200 ? 1 : 0);
        const body = await res.text();
        // Unauthenticated: never the reasonCode, and suspended ≡ unknown.
        expect(body).not.toMatch(/abuse/);
        if (expected === 404) {
          const unknown = await (await publicApp(kind)).app.request('/hook/site_zz/int_1/events', { method: 'POST' }, ENV);
          expect(body).toBe(await unknown.text());
        }
      });
    }
  }

  it('publicSiteServed answers true without a lookup when nothing is registered', async () => {
    const { publicSiteServed } = await import('../../middleware/tenant-state');
    const app = new Hono<AppEnv>();
    app.get('*', async (c) => c.json({ served: await publicSiteServed(c, 'site_a', 'read') }));
    expect(await (await app.request('/x', {}, ENV)).json()).toEqual({ served: true });
  });
});

describe('tenant state — signed byte upload (finding 5)', () => {
  async function uploadApp() {
    const { signedUploadTenantRefusal } = await import('../../middleware/tenant-state');
    const { db } = siteOwnerDb(OWNERS);
    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('requestId', 'req_test');
      c.set('runtime', { cache: new MemoryCacheProvider() } as unknown as RuntimeContext);
      c.set('db', db);
      await next();
    });
    app.put('/api/v1/files/upload/:key', async (c) => (await signedUploadTenantRefusal(c, 'site_a')) ?? c.json({ data: 'stored' }));
    return app;
  }
  for (const [mode, status] of [['active', 200], ['read_only', 403], ['suspended', 403]] as const) {
    it(`${mode} → ${status}`, async () => {
      registerPlatformSeams({ tenantState: guardFor({ site_a: { mode } }).guard });
      expect((await (await uploadApp()).request('/api/v1/files/upload/k', { method: 'PUT' }, ENV)).status).toBe(status);
    });
  }
});

describe('tenant state — memoised batch gate (finding 8)', () => {
  it('asks about each site and kind once', async () => {
    const { memoisedSiteWorkGate } = await import('../tenant-state');
    const allows = vi.fn(async () => true);
    const gate = memoisedSiteWorkGate({ allows });
    for (const siteId of ['site_a', 'site_a', 'site_b', 'site_a']) await gate.allows(siteId, 'write');
    await gate.allows('site_a', 'maintain');
    expect(allows).toHaveBeenCalledTimes(3);
  });

  it('returns the shared ungated constant unchanged', async () => {
    const { memoisedSiteWorkGate } = await import('../tenant-state');
    const runtime = { cache: new MemoryCacheProvider() } as unknown as RuntimeContext;
    const ungated = siteWorkGate({ runtime, db: {} as Database });
    expect(memoisedSiteWorkGate(ungated)).toBe(ungated);
  });
});

describe('tenant state — auth path matching', () => {
  it('a trailing slash does not lift a site-scoped auth write out of read_only', async () => {
    const { modeAllowsApiRequest } = await import('../tenant-state');
    expect(modeAllowsApiRequest('read_only', 'POST', '/api/v1/auth/register')).toBe(false);
    expect(modeAllowsApiRequest('read_only', 'POST', '/api/v1/auth/register///')).toBe(false);
    expect(modeAllowsApiRequest('read_only', 'POST', '/api/v1/auth/login')).toBe(true);
  });

  it('answers in linear time on a long slash run (no polynomial regex on the path)', async () => {
    const { modeAllowsApiRequest } = await import('../tenant-state');
    const hostile = `/api/v1/auth/${'/'.repeat(50_000)}a`;
    const started = performance.now();
    expect(modeAllowsApiRequest('read_only', 'POST', hostile)).toBe(true);
    expect(performance.now() - started).toBeLessThan(250);
  });
});

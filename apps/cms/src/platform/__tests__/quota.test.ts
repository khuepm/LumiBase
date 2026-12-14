import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import {
  ENTITLEMENT_WARNING_HEADER,
  entitlementDenialBody,
  entitlementWarningHeader,
  type AuthorizeDecision,
  type AuthorizeRequest,
  type EntitlementResolver,
} from '@lumibase/contracts/platform';
import type { Database } from '@lumibase/database';
import { MemoryCacheProvider, type RuntimeContext } from '@lumibase/runtime';
import type { AppEnv } from '../../env';
import { withEntitlementWarnings } from '../../middleware/entitlement';
import { unlimitedSnapshot } from '../defaults';
import { registerPlatformSeams, resetPlatformSeamsForTests } from '../registry';
import { NO_QUOTA, QUOTA_AUTHORIZE_TIMEOUT_MS, QuotaExceededError, quotaGate, quotaGateFor, type QuotaCheck } from '../quota';

/**
 * Count-dimension gate (#1113), without a database: what the gate asks, what
 * it refuses with, and that with nothing registered it does nothing at all.
 * `quota-dimensions.db.integration.test.ts` drives every call site against
 * PostgreSQL.
 */

afterEach(() => {
  resetPlatformSeamsForTests();
  vi.restoreAllMocks();
});

const untouchable = new Proxy({}, {
  get: () => { throw new Error('database touched'); },
}) as Database;

/** A transaction stand-in that records the statements sent to it. */
function recordingDb() {
  const statements: string[] = [];
  const tx = { execute: async () => { statements.push('lock'); return []; } };
  const db = { transaction: async <T>(fn: (t: unknown) => Promise<T>) => fn(tx) } as unknown as Database;
  return { db, statements };
}

function resolverAnswering(answer: (req: AuthorizeRequest) => AuthorizeDecision | Promise<AuthorizeDecision>) {
  const asked: AuthorizeRequest[] = [];
  const resolver: EntitlementResolver<RuntimeContext> = {
    resolve: async (_ctx, organizationId) => unlimitedSnapshot(organizationId),
    authorize: async (_ctx, req) => { asked.push(req); return answer(req); },
  };
  return { resolver, asked };
}

const ctx = { runtime: { cache: new MemoryCacheProvider() } as unknown as RuntimeContext, requestId: 'req_1' };

function check(count = 3): QuotaCheck & { counted: () => number } {
  let counted = 0;
  return {
    dimension: 'sites',
    siteId: null,
    organizationId: 'org_1',
    count: async () => { counted += 1; return count; },
    counted: () => counted,
  };
}

describe('quota gate — nothing registered', () => {
  it('is the shared NO_QUOTA constant: the write runs on the caller\'s handle, nothing is counted or asked', async () => {
    const gate = quotaGate({ ctx, surface: 'rest', systemDb: () => untouchable, organizationOf: () => { throw new Error('looked up'); } });
    expect(gate).toBe(NO_QUOTA);
    const c = check();
    const write = vi.fn(async (tx: Database | null) => tx);
    expect(await gate.admit(c, write)).toBeNull();
    expect(write).toHaveBeenCalledTimes(1);
    await gate.checkOn(untouchable, c);
    expect(c.counted()).toBe(0);
  });

  it('the request helper returns the same constant without reading the context', () => {
    const c = new Proxy({}, { get: () => { throw new Error('context read'); } }) as never;
    expect(quotaGateFor(c, 'rest')).toBe(NO_QUOTA);
  });

  it('withEntitlementWarnings is a pass-through: same response, no header', async () => {
    const app = new Hono<AppEnv>();
    app.use('*', withEntitlementWarnings());
    app.get('/x', (c) => c.json({ data: 1 }));
    const res = await app.request('/x');
    expect(res.status).toBe(200);
    expect(res.headers.get(ENTITLEMENT_WARNING_HEADER)).toBeNull();
    expect(await res.json()).toEqual({ data: 1 });
  });
});

describe('quota gate — a resolver registered', () => {
  it('locks, counts on the transaction, asks with current and amount, then writes on the same transaction', async () => {
    const { resolver, asked } = resolverAnswering(() => ({ allowed: true }));
    registerPlatformSeams({ entitlements: resolver });
    const { db, statements } = recordingDb();
    const gate = quotaGate({ ctx, surface: 'mcp', systemDb: () => db, organizationOf: async () => 'org_1' });
    const order: string[] = [];
    const c: QuotaCheck = {
      dimension: 'storage.bytes', amount: 400, siteId: 'site_a',
      count: async (tx) => { order.push(`count:${tx === undefined ? 'none' : 'tx'}`); return 700; },
    };
    await gate.admit(c, async (tx) => { order.push(tx ? 'write:tx' : 'write:own'); });
    expect(statements).toEqual(['lock']);
    expect(order).toEqual(['count:tx', 'write:tx']);
    expect(asked).toEqual([{
      tenant: { siteId: 'site_a', organizationId: 'org_1' }, dimension: 'storage.bytes', amount: 400, surface: 'mcp', current: 700,
    }]);
  });

  it('a refusal rejects with the shared body, current from the count when the resolver leaves it out', async () => {
    const { resolver } = resolverAnswering((req) => ({
      allowed: false, code: 'LIMIT_EXCEEDED', dimension: req.dimension, limit: 3, retryable: false, upgradeUrl: 'https://u.test',
    }));
    registerPlatformSeams({ entitlements: resolver });
    const gate = quotaGate({ ctx, surface: 'rest', systemDb: () => recordingDb().db, organizationOf: async () => 'org_1' });
    const write = vi.fn(async () => 'written');
    const err = await gate.admit(check(3), write).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(QuotaExceededError);
    expect(write).not.toHaveBeenCalled();
    expect((err as QuotaExceededError).status).toBe(403);
    expect((err as QuotaExceededError).body()).toEqual({
      errors: [{ code: 'LIMIT_EXCEEDED', dimension: 'sites', limit: 3, retryable: false, current: 3, upgradeUrl: 'https://u.test' }],
    });
  });

  it('a resolver that throws, or answers nonsense, never refuses (fail open)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const answer of [() => { throw new Error('down'); }, () => ({ nonsense: true }) as unknown as AuthorizeDecision]) {
      resetPlatformSeamsForTests();
      registerPlatformSeams({ entitlements: resolverAnswering(answer).resolver });
      const gate = quotaGate({ ctx, surface: 'rest', systemDb: () => recordingDb().db, organizationOf: async () => 'org_1' });
      expect(await gate.admit(check(), async () => 'written')).toBe('written');
    }
  });

  it('a resolver that never answers is abandoned after QUOTA_AUTHORIZE_TIMEOUT_MS: the lock is not held indefinitely (fail open)', async () => {
    vi.useFakeTimers();
    try {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      registerPlatformSeams({ entitlements: resolverAnswering(() => new Promise<AuthorizeDecision>(() => undefined)).resolver });
      const gate = quotaGate({ ctx, surface: 'rest', systemDb: () => recordingDb().db, organizationOf: async () => 'org_1' });
      let settled: unknown = 'pending';
      void gate.admit(check(), async () => 'written').then((v) => { settled = v; });
      await vi.advanceTimersByTimeAsync(QUOTA_AUTHORIZE_TIMEOUT_MS - 1);
      expect(settled).toBe('pending');
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe('written');
      expect(errors).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a warning is relayed and refuses nothing', async () => {
    const { resolver } = resolverAnswering((req) => ({ allowed: true, warning: { code: 'LIMIT_APPROACHING', dimension: req.dimension, limit: 5, current: 4 } }));
    registerPlatformSeams({ entitlements: resolver });
    const warnings: unknown[] = [];
    const gate = quotaGate({
      ctx, surface: 'rest', systemDb: () => recordingDb().db, organizationOf: async () => 'org_1', onWarning: (w) => warnings.push(w),
    });
    expect(await gate.admit(check(4), async () => 'written')).toBe('written');
    expect(warnings).toEqual([{ code: 'LIMIT_APPROACHING', dimension: 'sites', limit: 5, current: 4 }]);
  });

  it('the request gate sends warnings in X-Lumi-Entitlement-Warning', async () => {
    const { resolver } = resolverAnswering((req) => ({ allowed: true, warning: { code: 'LIMIT_APPROACHING', dimension: req.dimension, limit: 5, current: 4 } }));
    registerPlatformSeams({ entitlements: resolver });
    const { db } = recordingDb();
    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => { c.set('db', db); c.set('systemDb', db); c.set('runtime', ctx.runtime); await next(); });
    app.use('*', withEntitlementWarnings());
    app.post('/x', async (c) => {
      await quotaGateFor(c, 'rest').admit(check(4), async () => undefined);
      return c.json({ data: 1 }, 201);
    });
    const res = await app.request('/x', { method: 'POST' });
    expect(res.status).toBe(201);
    expect(res.headers.get(ENTITLEMENT_WARNING_HEADER)).toBe('sites; code=LIMIT_APPROACHING; limit=5; current=4');
  });

  it('a site without an organization is locked and counted on its own', async () => {
    const { resolver, asked } = resolverAnswering(() => ({ allowed: true }));
    registerPlatformSeams({ entitlements: resolver });
    const gate = quotaGate({ ctx, surface: 'rest', systemDb: () => recordingDb().db, organizationOf: async () => null });
    await gate.admit({ dimension: 'hostnames', siteId: 'site_lone', count: async (_db, tenant) => (tenant.organizationId ? 9 : 1) }, async () => undefined);
    expect(asked[0]).toMatchObject({ tenant: { siteId: 'site_lone', organizationId: null }, current: 1 });
  });
});

describe('contracts', () => {
  it('a request-dimension refusal body is unchanged (no current, no upgradeUrl)', () => {
    expect(entitlementDenialBody({ allowed: false, code: 'LIMIT_EXCEEDED', dimension: 'api.requests', limit: 10, retryable: true })).toEqual({
      errors: [{ code: 'LIMIT_EXCEEDED', dimension: 'api.requests', limit: 10, retryable: true }],
    });
  });

  it('the warning header drops entries a resolver could use to inject header syntax', () => {
    expect(entitlementWarningHeader([
      { code: 'LIMIT_APPROACHING', dimension: 'seats', limit: 10, current: 9 },
      { code: 'x\r\nSet-Cookie: a=b', dimension: 'sites' },
      { code: 'OK', dimension: 'sites; evil' },
    ])).toBe('seats; code=LIMIT_APPROACHING; limit=10; current=9');
    expect(entitlementWarningHeader([])).toBeNull();
  });
});

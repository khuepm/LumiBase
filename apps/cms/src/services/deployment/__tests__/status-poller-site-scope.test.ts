import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inArray } from 'drizzle-orm';
import { deployments, type Database } from '@lumibase/database';
import type { KeyProvider, QueueProvider, RuntimeContext } from '@lumibase/runtime';
import { isDatabaseUnavailableError } from '../../../middleware/db-routing';
import { attachSiteDatabases } from '../../../platform/database';
import { registerPlatformSeams, resetPlatformSeamsForTests } from '../../../platform/registry';
import type { SiteScope } from '../../../platform/site-scope';
import { DEPLOYMENT_POLL_QUEUE, registerStatusPoller, sweepAllSites } from '../status-poller';
import {
  applyScopeTerm,
  scriptedDatabase,
  sentTo,
  type Responder,
  type ScriptedStatement,
} from '../../__tests__/fixtures/scripted-sql';

/**
 * Deployment status poller and the database resolver seam (#1110): the
 * cross-site sweep only sweeps the sites of its pass, and a queued job of one
 * site runs on that site's database or fails.
 */

const SITES = ['site-a', 'site-b', 'site-c'];
const keys = {} as KeyProvider;
const runtime = { cache: undefined } as unknown as RuntimeContext;

const isDiscovery = (text: string) => text.startsWith('select distinct "site_id" from "lumibase_deployments"');
const respond: Responder = (text, params) =>
  isDiscovery(text) ? applyScopeTerm(text, params, 'lumibase_deployments', SITES, (s) => s).map((s) => [s]) : [];

/** Sites whose pending deployments were looked up (the per-site sweep). */
function sweptSites(log: ScriptedStatement[]): string[] {
  const out = new Set<string>();
  for (const s of log) {
    if (isDiscovery(s.text)) continue;
    for (const p of s.params) if (typeof p === 'string' && SITES.includes(p)) out.add(p);
  }
  return [...out].sort();
}

beforeEach(() => {
  resetPlatformSeamsForTests();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  resetPlatformSeamsForTests();
  vi.restoreAllMocks();
});

describe('sweepAllSites — scoped site discovery', () => {
  const cases: Array<[string, SiteScope | undefined, string[]]> = [
    ['unscoped: every site with a pending deployment, as before', undefined, SITES],
    ['include: only the listed sites', { include: ['site-b'] }, ['site-b']],
    ['exclude: every site but the listed ones', { exclude: ['site-a', 'site-c'] }, ['site-b']],
  ];
  for (const [label, scope, expected] of cases) {
    it(label, async () => {
      const log: ScriptedStatement[] = [];
      const { db } = scriptedDatabase(log, 'default', respond);
      const result = await sweepAllSites({ db, keys, ...(scope ? { scope } : {}) });
      expect(result.errors).toBe(0);
      expect(sweptSites(log)).toEqual(expected);
    });
  }

  it('unscoped: the discovery statement is the one it always was', async () => {
    const log: ScriptedStatement[] = [];
    const { db } = scriptedDatabase(log, 'default', respond);
    await sweepAllSites({ db, keys });
    const before = db
      .selectDistinct({ siteId: deployments.siteId })
      .from(deployments)
      .where(inArray(deployments.status, ['queued', 'building']))
      .toSQL();
    expect(log[0]).toMatchObject({ text: before.sql, params: before.params });
  });
});

describe('registerStatusPoller — a job runs on its site database', () => {
  let log: ScriptedStatement[];
  let defaultDb: Database;

  beforeEach(() => {
    log = [];
    defaultDb = scriptedDatabase(log, 'default').db;
  });

  const runJob = (siteId: string) => {
    const handlers = new Map<string, (job: { data: { siteId: string } }) => Promise<void>>();
    const queue = {
      process: (name: string, h: (job: { data: { siteId: string } }) => Promise<void>) => void handlers.set(name, h),
    } as unknown as QueueProvider;
    registerStatusPoller({ db: defaultDb, keys, queue });
    return handlers.get(DEPLOYMENT_POLL_QUEUE)!({ data: { siteId } });
  };

  it('nothing registered: the default database, as before', async () => {
    attachSiteDatabases({ db: defaultDb, runtime });
    await runJob('site-a');
    expect(sentTo(log, 'default').length).toBeGreaterThan(0);
  });

  it('a routed site: every statement goes to its own database', async () => {
    const dbA = scriptedDatabase(log, 'db-a');
    registerPlatformSeams({
      database: { resolve: (_ctx, tenant) => (tenant.siteId === 'site-a' ? dbA : 'default') },
    });
    attachSiteDatabases({ db: defaultDb, runtime });
    await runJob('site-a');
    expect(sentTo(log, 'db-a').length).toBeGreaterThan(0);
    expect(sentTo(log, 'default')).toHaveLength(0);
    await runJob('site-b');
    expect(sentTo(log, 'default').length).toBeGreaterThan(0);
  });

  it('a throwing resolver rejects the job with zero statements on the default database', async () => {
    registerPlatformSeams({
      database: {
        resolve: () => {
          throw new Error('lookup down');
        },
      },
    });
    attachSiteDatabases({ db: defaultDb, runtime });
    const err = await runJob('site-a').then(
      () => null,
      (e: unknown) => e,
    );
    expect(isDatabaseUnavailableError(err)).toBe(true);
    expect(log).toHaveLength(0);
  });
});

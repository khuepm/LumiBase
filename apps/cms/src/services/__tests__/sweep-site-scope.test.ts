import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { settings, type Database } from '@lumibase/database';
import type { QueueProvider, RuntimeContext } from '@lumibase/runtime';
import { isDatabaseUnavailableError } from '../../middleware/db-routing';
import { attachSiteDatabases } from '../../platform/database';
import { registerPlatformSeams, resetPlatformSeamsForTests } from '../../platform/registry';
import type { SiteScope } from '../../platform/site-scope';
import { registerSchedulerWorker, runSchedulerTick, SCHEDULER_QUEUE, sweepRetention } from '../scheduler-worker';
import { runDueScheduledFlows } from '../flow-scheduler';
import { runGoalDispatchTick } from '../goal-dispatch-service';
import { processVetoCommitJob, sweepDueVetoCommits } from '../veto-commit-worker';
import {
  applyScopeTerm,
  hasScopeTerm,
  scriptedDatabase,
  sentTo,
  type Responder,
  type ScriptedStatement,
} from './fixtures/scripted-sql';

/**
 * Site scope on the cross-site sweeps (#1110). One pass of a sweep runs on one
 * database and may only act on that database's sites. The fake database
 * answers each discovery statement with rows of three sites, keeping only the
 * rows the statement's own site-scope term admits; what the sweep then does
 * (the sites named by its follow-up statements or enqueued jobs) is what the
 * tests assert.
 */

const SITES = ['site-a', 'site-b', 'site-c'];
const now = new Date('2026-07-06T12:00:00.000Z');
const past = '2026-07-06T11:00:00.000Z';

interface Discovery {
  /** Recognises the discovery statement by its SQL text. */
  match: (text: string) => boolean;
  table: string;
  /** One array row per site, in the statement's field order. */
  row: (siteId: string) => unknown[];
}

function harness(discoveries: Discovery[], extra: Responder = () => []) {
  const log: ScriptedStatement[] = [];
  const discoveryAt = new Set<number>();
  const respond: Responder = (text, params) => {
    const d = discoveries.find((x) => x.match(text));
    if (!d) return extra(text, params);
    discoveryAt.add(log.length - 1);
    return applyScopeTerm(text, params, d.table, SITES, (s) => s).map((s) => d.row(s));
  };
  const handle = scriptedDatabase(log, 'default', respond);
  return {
    db: handle.db,
    log,
    discoveryTexts: () => log.filter((_, i) => discoveryAt.has(i)).map((s) => s.text),
    /** Sites named by any statement that is not a discovery statement. */
    acted: () => {
      const out = new Set<string>();
      log.forEach((s, i) => {
        if (discoveryAt.has(i)) return;
        for (const p of s.params) if (typeof p === 'string' && SITES.includes(p)) out.add(p);
      });
      return [...out].sort();
    },
  };
}

const SCOPES: Array<[string, SiteScope | undefined, string[]]> = [
  ['unscoped: every site, as before', undefined, SITES],
  ['include: only the listed sites', { include: ['site-a', 'site-c'] }, ['site-a', 'site-c']],
  ['exclude: every site but the listed ones', { exclude: ['site-b'] }, ['site-a', 'site-c']],
  ['empty include: no site at all', { include: [] }, []],
];

function fakeQueue() {
  const enqueued: Array<{ name: string; data: { siteId?: string } }> = [];
  const handlers = new Map<string, (job: { id: string; name: string; data: unknown }) => Promise<void>>();
  const queue = {
    enqueue: async (name: string, _job: string, data: { siteId?: string }) => {
      enqueued.push({ name, data });
      return 'job-1';
    },
    process: (name: string, handler: (job: { id: string; name: string; data: unknown }) => Promise<void>) =>
      void handlers.set(name, handler),
  } as unknown as QueueProvider;
  return { queue, enqueued, handlers };
}

beforeEach(() => {
  resetPlatformSeamsForTests();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  resetPlatformSeamsForTests();
  vi.restoreAllMocks();
});

// ── scheduler-worker: runSchedulerTick ──────────────────────────────────────

const publishDiscovery: Discovery = {
  match: (t) => t.startsWith('select "id", "site_id", "collection_id" from "lumibase_items"') && t.includes('order by "lumibase_items"."publish_at"'),
  table: 'lumibase_items',
  row: (s) => [`pub-${s}`, s, 'c1'],
};
const unpublishDiscovery: Discovery = {
  match: (t) => t.startsWith('select "id", "site_id", "collection_id" from "lumibase_items"') && t.includes('order by "lumibase_items"."unpublish_at"'),
  table: 'lumibase_items',
  row: (s) => [`unpub-${s}`, s, 'c1'],
};
const releaseDiscovery: Discovery = {
  match: (t) => t.startsWith('select "id", "site_id", "maintenance_window", "scheduled_by_principal", "updated_at" from "lumibase_releases"'),
  table: 'lumibase_releases',
  row: (s) => [`rel-${s}`, s, null, null, past],
};
const flowDiscovery: Discovery = {
  match: (t) => t.startsWith('select "id", "site_id", "name"') && t.includes('from "lumibase_flows"'),
  table: 'lumibase_flows',
  // id, site_id, name, description, status, trigger_type, trigger_options, graph,
  // next_run_at, accountability, created_at, updated_at
  row: (s) => [`flow-${s}`, s, 'f', null, 'active', 'schedule', { cron: '*/5 * * * *' }, {}, past, null, past, past],
};
/** The conditional advance of `next_run_at` reports the flow as advanced. */
const advanceFlows: Responder = (text, params) =>
  text.startsWith('update "lumibase_flows"') ? [[params.find((p) => typeof p === 'string' && p.startsWith('flow-'))]] : [];

describe('runSchedulerTick — scoped discovery (publish, unpublish, releases, scheduled flows)', () => {
  for (const [label, scope, expected] of SCOPES) {
    it(label, async () => {
      const h = harness([publishDiscovery, unpublishDiscovery, releaseDiscovery, flowDiscovery], advanceFlows);
      const { queue, enqueued } = fakeQueue();
      const result = await runSchedulerTick({ db: h.db, queue, ...(scope ? { scope } : {}) }, now);

      expect(h.discoveryTexts()).toHaveLength(4);
      for (const text of h.discoveryTexts()) expect(hasScopeTerm(text, text.match(/from "(\w+)"/)![1]!)).toBe(!!scope);
      expect(result.published).toBe(expected.length);
      expect(result.unpublished).toBe(expected.length);
      expect(result.flowsEnqueued).toBe(expected.length);
      // Every follow-up statement (item flips, release loads, flow advances)
      // names only in-scope sites, and only in-scope flows are enqueued.
      expect(h.acted()).toEqual(expected);
      expect(enqueued.map((j) => j.data.siteId).sort()).toEqual(expected);
    });
  }

  it('unscoped and `{ exclude: [] }` send byte-identical statements', async () => {
    const a = harness([publishDiscovery, unpublishDiscovery, releaseDiscovery, flowDiscovery], advanceFlows);
    const b = harness([publishDiscovery, unpublishDiscovery, releaseDiscovery, flowDiscovery], advanceFlows);
    await runSchedulerTick({ db: a.db, queue: fakeQueue().queue }, now);
    await runSchedulerTick({ db: b.db, queue: fakeQueue().queue, scope: { exclude: [] } }, now);
    expect(b.discoveryTexts()).toEqual(a.discoveryTexts());
    expect(a.discoveryTexts().some((t) => t.includes('site_id" in') || t.includes('site_id" not in'))).toBe(false);
  });
});

describe('runDueScheduledFlows — scoped discovery', () => {
  for (const [label, scope, expected] of SCOPES) {
    it(label, async () => {
      const h = harness([flowDiscovery], advanceFlows);
      const { queue, enqueued } = fakeQueue();
      const n = await runDueScheduledFlows({ db: h.db, queue, ...(scope ? { scope } : {}) }, now);
      expect(n).toBe(expected.length);
      expect(enqueued.map((j) => j.data.siteId).sort()).toEqual(expected);
      expect(h.acted()).toEqual(expected);
    });
  }
});

// ── scheduler-worker: sweepRetention ────────────────────────────────────────

const retentionDiscovery: Discovery = {
  match: (t) => t.startsWith('select "site_id", "value" from "lumibase_settings"'),
  table: 'lumibase_settings',
  row: (s) => [s, { policies: [{ collection: 'logs', maxAgeDays: 30, action: 'archive' }] }],
};

/** Form submissions past their form's retention (#923): one delete that answers the sites it touched. */
const formRetention: Discovery = {
  match: (t) => t.startsWith('delete from "lumibase_form_submissions"'),
  table: 'lumibase_form_submissions',
  row: (s) => [s, `form-${s}`],
};

describe('sweepRetention — scoped policy discovery', () => {
  for (const [label, scope, expected] of SCOPES) {
    it(label, async () => {
      const h = harness([retentionDiscovery, formRetention]);
      await sweepRetention({ db: h.db, ...(scope ? { scope } : {}) }, now);
      // The per-site collection lookup is the first thing done for a site.
      expect(h.acted()).toEqual(expected);
      expect(h.discoveryTexts()).toHaveLength(2);
    });

    it(`form submissions — ${label}`, async () => {
      const h = harness([{ ...retentionDiscovery, row: (s) => [s, { policies: [] }] }, formRetention]);
      await sweepRetention({ db: h.db, ...(scope ? { scope } : {}) }, now);
      expect(hasScopeTerm(h.discoveryTexts()[1]!, formRetention.table)).toBe(!!scope);
      // The audit entry is written for the sites whose rows went.
      expect(h.acted()).toEqual(expected);
    });
  }

  it('unscoped: the policy query is the one it always was', async () => {
    const h = harness([retentionDiscovery]);
    await sweepRetention({ db: h.db }, now);
    const before = h.db
      .select({ siteId: settings.siteId, value: settings.value })
      .from(settings)
      .where(eq(settings.key, 'retention.policies'))
      .toSQL();
    expect(h.log[0]).toMatchObject({ text: before.sql, params: before.params });
  });
});

// ── goal-dispatch-service: runGoalDispatchTick ──────────────────────────────

const goalDiscovery: Discovery = {
  match: (t) => t.startsWith('select "site_id", min("dispatch_attempted_at") from "lumibase_agent_goals"'),
  table: 'lumibase_agent_goals',
  row: (s) => [s, null],
};

describe('runGoalDispatchTick — scoped tenant discovery', () => {
  for (const [label, scope, expected] of SCOPES) {
    it(label, async () => {
      const h = harness([goalDiscovery]);
      await runGoalDispatchTick({ db: h.db, now: () => now, ...(scope ? { scope } : {}) });
      expect(h.discoveryTexts()).toHaveLength(1);
      expect(h.acted()).toEqual(expected);
    });
  }

  it('`{ exclude: [] }` adds nothing to the tenant query', async () => {
    const a = harness([goalDiscovery]);
    const b = harness([goalDiscovery]);
    await runGoalDispatchTick({ db: a.db, now: () => now });
    await runGoalDispatchTick({ db: b.db, now: () => now, scope: { exclude: [] } });
    expect(b.discoveryTexts()).toEqual(a.discoveryTexts());
    expect(a.discoveryTexts()[0]).not.toMatch(/"lumibase_agent_goals"\."site_id" (not )?in \(/);
  });
});

// ── veto-commit-worker: sweepDueVetoCommits ────────────────────────────────

const vetoDiscovery: Discovery = {
  match: (t) => t.startsWith('select "id", "site_id" from "lumibase_agent_approvals"'),
  table: 'lumibase_agent_approvals',
  row: (s) => [`appr-${s}`, s],
};

describe('sweepDueVetoCommits — scoped due-approval discovery', () => {
  for (const [label, scope, expected] of SCOPES) {
    it(label, async () => {
      const h = harness([vetoDiscovery]);
      const n = await sweepDueVetoCommits({ db: h.db, ...(scope ? { scope } : {}) }, now);
      expect(n).toBe(expected.length);
      expect(h.acted()).toEqual(expected);
    });
  }
});

// ── Routing: queue consumers and the scheduler tick (#1110) ────────────────

const runtime = { cache: undefined } as unknown as RuntimeContext;

describe('routing per site database', () => {
  let log: ScriptedStatement[];
  let defaultDb: Database;
  let resolverCalls: number;

  /** Default db answers the site registry; every database answers due items. */
  const dueItems: Responder = (text, params) => {
    if (text.startsWith('select "id" from "lumibase_sites"')) return SITES.map((s) => [s]);
    for (const d of [publishDiscovery, vetoDiscovery]) {
      if (d.match(text)) return applyScopeTerm(text, params, d.table, SITES, (s) => s).map((s) => d.row(s));
    }
    return [];
  };

  beforeEach(() => {
    log = [];
    resolverCalls = 0;
    defaultDb = scriptedDatabase(log, 'default', dueItems).db;
  });

  const routeSiteA = () => {
    const dbA = scriptedDatabase(log, 'db-a', dueItems);
    registerPlatformSeams({
      database: {
        resolve: (_ctx, tenant) => {
          resolverCalls += 1;
          return tenant.siteId === 'site-a' ? dbA : 'default';
        },
      },
    });
  };
  const failEverySite = () =>
    registerPlatformSeams({
      database: {
        resolve: () => {
          resolverCalls += 1;
          throw new Error('lookup down');
        },
      },
    });

  /** Sites whose items were flipped to published on `database`. */
  const publishedOn = (database: string) =>
    sentTo(log, database)
      .filter((s) => s.text.startsWith('update "lumibase_items"'))
      .flatMap((s) => s.params.filter((p): p is string => typeof p === 'string' && SITES.includes(p)))
      .sort();

  describe('registerSchedulerWorker: one tick per database', () => {
    const tick = async () => {
      const { queue, handlers } = fakeQueue();
      registerSchedulerWorker({ db: defaultDb, queue });
      await handlers.get(SCHEDULER_QUEUE)!({ id: 'j', name: 'tick', data: {} });
    };

    it('nothing registered: one unscoped tick on the default database, as before', async () => {
      attachSiteDatabases({ db: defaultDb, runtime });
      await tick();
      expect(publishedOn('default')).toEqual(SITES);
      expect(log.some((s) => s.text.includes('lumibase_sites'))).toBe(false);
      expect(log.every((s) => s.database === 'default')).toBe(true);
    });

    it('a routed site is published on its own database only', async () => {
      routeSiteA();
      attachSiteDatabases({ db: defaultDb, runtime });
      await tick();
      expect(publishedOn('db-a')).toEqual(['site-a']);
      expect(publishedOn('default')).toEqual(['site-b', 'site-c']);
    });

    it('a site whose resolution fails is acted on nowhere (no fallback)', async () => {
      failEverySite();
      attachSiteDatabases({ db: defaultDb, runtime });
      await tick();
      expect(publishedOn('default')).toEqual([]);
    });
  });

  describe('processVetoCommitJob: the job runs on its site database', () => {
    it('nothing registered: the default database, as before', async () => {
      attachSiteDatabases({ db: defaultDb, runtime });
      await processVetoCommitJob({ db: defaultDb }, { siteId: 'site-a', approvalId: 'appr-1' }).catch(() => undefined);
      expect(sentTo(log, 'default').length).toBeGreaterThan(0);
      expect(sentTo(log, 'db-a')).toHaveLength(0);
    });

    it('a routed site: every statement goes to its database', async () => {
      routeSiteA();
      attachSiteDatabases({ db: defaultDb, runtime });
      await processVetoCommitJob({ db: defaultDb }, { siteId: 'site-a', approvalId: 'appr-1' }).catch(() => undefined);
      expect(sentTo(log, 'db-a').length).toBeGreaterThan(0);
      expect(sentTo(log, 'default')).toHaveLength(0);
    });

    it('a throwing resolver rejects the job with zero statements on the default database', async () => {
      failEverySite();
      attachSiteDatabases({ db: defaultDb, runtime });
      const err = await processVetoCommitJob({ db: defaultDb }, { siteId: 'site-a', approvalId: 'appr-1' }).then(
        () => null,
        (e: unknown) => e,
      );
      expect(isDatabaseUnavailableError(err)).toBe(true);
      expect(log).toHaveLength(0);
    });

    it('the sweep commits on the pass database without asking the resolver again', async () => {
      routeSiteA();
      attachSiteDatabases({ db: defaultDb, runtime });
      // The default database's pass: `defaultDb` is attached, so a per-job
      // lookup would consult the resolver once per approval.
      const n = await sweepDueVetoCommits({ db: defaultDb, scope: { exclude: ['site-a'] } }, now);
      expect(n).toBe(2);
      expect(resolverCalls).toBe(0);
      expect(log.every((s) => s.database === 'default')).toBe(true);
    });
  });
});

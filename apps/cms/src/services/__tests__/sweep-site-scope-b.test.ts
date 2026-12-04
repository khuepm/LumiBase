import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { AnyColumn, SQL } from 'drizzle-orm';
import {
  agentApprovals,
  agentRuns,
  backendTemplateInstallations,
  collections,
  importJobs,
  localeGenerationJobs,
  type Database,
} from '@lumibase/database';
import { siteScopeWhere, type SiteScope } from '../../platform/site-scope';
import { sweepStaleApprovalClaims } from '../approval-claim-sweeper';
import { sweepStaleRuns } from '../agent-run-service';
import { sweepExpiredQuestions } from '../agent-question-service';
import { reconcileBackendTemplateInstallations } from '../backend-templates/installer';
import { sweepRevisionRetention } from '../revision-retention';
import { DEFAULT_IMPORT_CONFIG, runImportTick, type ImportStepDeps } from '../import-service';
import { DEFAULT_LOCALE_JOB_CONFIG, runLocaleJobTick, type LocaleJobDeps } from '../locale-generation-service';

/**
 * #1110 — every cross-site sweep restricts its DISCOVERY query to the pass's
 * `SiteScope`, and emits exactly the old statement when unscoped.
 *
 * The scope lives in SQL (`site_id in (...)` / `not in (...)`), so a fake that
 * replays rows cannot show a row being filtered. Instead a recording fake
 * captures each `.where(...)` the sweep builds and renders it with the real
 * Postgres dialect: the scoped term is asserted to be the unscoped statement
 * plus exactly one site predicate, and the unscoped statement to carry none.
 * Discovery returns no rows, so no follow-up statement runs.
 */

const dialect = new PgDialect();

interface Recorder {
  db: Database;
  wheres: Array<{ sql: string; params: unknown[] }>;
}

function recordingDb(): Recorder {
  const wheres: Recorder['wheres'] = [];
  const chain = (): unknown => {
    const target = (() => undefined) as unknown as Record<string | symbol, unknown>;
    const proxy: unknown = new Proxy(target, {
      get(_t, prop) {
        if (prop === 'then') {
          return (resolve: (rows: unknown[]) => void) => resolve([]);
        }
        return (...args: unknown[]) => {
          if (prop === 'where' && args[0]) {
            const q = dialect.sqlToQuery(args[0] as SQL);
            wheres.push({ sql: q.sql, params: q.params });
          }
          return proxy;
        };
      },
      apply() {
        return proxy;
      },
    });
    return proxy;
  };
  const db = new Proxy({} as Record<string, unknown>, {
    get() {
      return () => chain();
    },
  }) as unknown as Database;
  return { db, wheres };
}

type Sweep = (db: Database, scope?: SiteScope) => Promise<unknown>;

const now = new Date('2026-12-01T00:00:00Z');

/**
 * `andWrapped`: the unscoped WHERE is already an `and(...)` of several terms,
 * so the scope term joins it; otherwise the scoped WHERE wraps the old one.
 */
const sweeps: Array<{ name: string; table: string; column: AnyColumn; andWrapped: boolean; run: Sweep }> = [
  {
    name: 'sweepStaleApprovalClaims',
    column: agentApprovals.siteId,
    andWrapped: true,
    table: 'lumibase_agent_approvals',
    run: (db, scope) => sweepStaleApprovalClaims(scope ? { db, scope } : { db }, now),
  },
  {
    name: 'sweepStaleRuns',
    column: agentRuns.siteId,
    andWrapped: false,
    table: 'lumibase_agent_runs',
    run: (db, scope) => sweepStaleRuns(scope ? { db, scope, now: () => now } : { db, now: () => now }),
  },
  {
    name: 'sweepExpiredQuestions',
    column: agentApprovals.siteId,
    andWrapped: true,
    table: 'lumibase_agent_approvals',
    run: (db, scope) => sweepExpiredQuestions(scope ? { db, scope, now: () => now } : { db, now: () => now }),
  },
  {
    name: 'reconcileBackendTemplateInstallations',
    column: backendTemplateInstallations.siteId,
    andWrapped: true,
    table: 'lumibase_backend_template_installations',
    run: (db, scope) =>
      reconcileBackendTemplateInstallations(scope ? { db, scope, now: () => now } : { db, now: () => now }),
  },
  {
    name: 'sweepRevisionRetention',
    column: collections.siteId,
    andWrapped: false,
    table: 'lumibase_collections',
    run: (db, scope) => sweepRevisionRetention(scope ? { db, scope } : { db }, now),
  },
  {
    name: 'runImportTick',
    column: importJobs.siteId,
    andWrapped: true,
    table: 'lumibase_import_jobs',
    run: (db, scope) => {
      const deps = { db, config: DEFAULT_IMPORT_CONFIG, now: () => now } as unknown as ImportStepDeps;
      return runImportTick(deps, scope ? { scope } : {});
    },
  },
  {
    name: 'runLocaleJobTick',
    column: localeGenerationJobs.siteId,
    andWrapped: true,
    table: 'lumibase_locale_generation_jobs',
    run: (db, scope) => {
      const deps = { db, config: DEFAULT_LOCALE_JOB_CONFIG } as unknown as LocaleJobDeps;
      return runLocaleJobTick(deps, scope ? { budgetMs: 1000, scope } : { budgetMs: 1000 });
    },
  },
];

async function discoveryWhere(run: Sweep, scope?: SiteScope): Promise<{ sql: string; params: unknown[] }> {
  const rec = recordingDb();
  await run(rec.db, scope);
  expect(rec.wheres).toHaveLength(1);
  return rec.wheres[0]!;
}

/**
 * The scoped statement must be the unscoped one plus exactly the term
 * `siteScopeWhere` renders for `scope`, its placeholders numbered after the
 * unscoped ones.
 */
function expectScoped(
  scoped: { sql: string; params: unknown[] },
  unscoped: { sql: string; params: unknown[] },
  column: AnyColumn,
  andWrapped: boolean,
  scope: SiteScope,
): void {
  const term = dialect.sqlToQuery(siteScopeWhere(column, scope)!);
  const n = unscoped.params.length;
  const termSql = term.sql.replace(/\$(\d+)/g, (_m, d: string) => `$${Number(d) + n}`);
  const expected = andWrapped
    ? `${unscoped.sql.slice(0, -1)} and ${termSql})`
    : `(${unscoped.sql} and ${termSql})`;
  expect(scoped.sql).toBe(expected);
  expect(scoped.params).toEqual([...unscoped.params, ...term.params]);
}

describe('#1110 cross-site sweeps honour SiteScope on discovery (approvals, runs, questions, templates, retention, imports, locale jobs)', () => {
  // runLocaleJobTick reads the wall clock for its lease cutoff; pin it so two
  // renders of the same statement carry the same parameters.
  beforeAll(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
  });
  afterAll(() => {
    vi.useRealTimers();
  });

  for (const { name, table, column, andWrapped, run } of sweeps) {
    describe(name, () => {
      it('unscoped: emits no site predicate (statement unchanged)', async () => {
        const unscoped = await discoveryWhere(run);
        expect(unscoped.sql).not.toContain(`"${table}"."site_id"`);
        // `{ exclude: [] }` adds nothing either: same bytes, same params.
        expect(await discoveryWhere(run, { exclude: [] })).toEqual(unscoped);
      });

      it('include: restricts discovery to the included sites', async () => {
        const scope: SiteScope = { include: ['site_a', 'site_b'] };
        const unscoped = await discoveryWhere(run);
        const scoped = await discoveryWhere(run, scope);
        expect(scoped.sql).toContain(`"${table}"."site_id" in (`);
        expect(scoped.params).toEqual(expect.arrayContaining(['site_a', 'site_b']));
        expectScoped(scoped, unscoped, column, andWrapped, scope);
      });

      it('include: [] matches nothing', async () => {
        const scope: SiteScope = { include: [] };
        const unscoped = await discoveryWhere(run);
        const scoped = await discoveryWhere(run, scope);
        expect(scoped.sql).toMatch(/ and false\)$/);
        expectScoped(scoped, unscoped, column, andWrapped, scope);
      });

      it('exclude: keeps excluded sites out of discovery', async () => {
        const scope: SiteScope = { exclude: ['site_routed'] };
        const unscoped = await discoveryWhere(run);
        const scoped = await discoveryWhere(run, scope);
        expect(scoped.sql).toContain(`"${table}"."site_id" not in (`);
        expect(scoped.params).toContain('site_routed');
        expectScoped(scoped, unscoped, column, andWrapped, scope);
      });
    });
  }
});

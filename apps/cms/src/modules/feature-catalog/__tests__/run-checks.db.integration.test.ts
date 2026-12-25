import { settings, sites, type Database } from '@lumibase/database';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import { runChecks, type RunnableCheck } from '../checks';

/** The engine on its own: checks that belong to no feature. */
const SITE = 'site_run_checks';

describe.skipIf(!hasDbIntegrationUrl)('runChecks', () => {
  let db: Database;
  const run = (checks: RunnableCheck<{ siteId: string }>[], limits: { limitMs?: number; totalLimitMs?: number } = {}) =>
    runChecks({ checks, db, context: { siteId: SITE }, errorSeverity: 'warning', label: 'test', ...limits });
  const pass: RunnableCheck<{ siteId: string }> = { id: 'pass', run: async () => ({ status: 'pass' }) };
  const warn: RunnableCheck<{ siteId: string }> = {
    id: 'warn', run: async (ctx) => ({ status: 'warn', code: 'SEEN', message: 'm', data: { siteId: ctx.siteId } }),
  };
  const hang: RunnableCheck<{ siteId: string }> = { id: 'hang', run: () => new Promise(() => {}) };

  beforeAll(async () => {
    db = await connectDbIntegration('run-checks');
    await db.insert(sites).values({ id: SITE, name: SITE, organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')` as never }).onConflictDoNothing();
  });
  afterAll(async () => {
    if (db) await db.delete(sites).where(eq(sites.id, SITE));
  });

  it('refuses a write and still runs the next check', async () => {
    const write: RunnableCheck<{ siteId: string }> = {
      id: 'write',
      run: async (ctx) => {
        await ctx.db.insert(settings).values({ siteId: SITE, key: 'run.checks', value: {}, scope: 'site' });
        return { status: 'pass' };
      },
    };
    expect(await run([write, pass, warn])).toEqual([
      { code: 'CHECK_ERROR', severity: 'warning', message: 'The check could not be completed.', check: 'write', data: { reason: 'error' } },
      { code: 'SEEN', severity: 'warning', message: 'm', check: 'warn', data: { siteId: SITE } },
    ]);
    expect(await db.select().from(settings).where(and(eq(settings.siteId, SITE), eq(settings.key, 'run.checks')))).toEqual([]);
  });

  it('gives up on a check that hangs and still runs the next one', async () => {
    const findings = await run([hang, warn], { limitMs: 100 });
    expect(findings.map((f) => [f.check, f.code, f.data?.reason])).toEqual([['hang', 'CHECK_ERROR', 'timeout'], ['warn', 'SEEN', undefined]]);
  });

  it('reports every check left when the total time is spent', async () => {
    const findings = await run([hang, warn, pass], { limitMs: 100, totalLimitMs: 100 });
    expect(findings.map((f) => [f.check, f.data?.reason])).toEqual([['hang', 'timeout'], ['warn', 'timeout'], ['pass', 'timeout']]);
  });
});

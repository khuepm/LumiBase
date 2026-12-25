import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono, type Context } from 'hono';
import { sql } from 'drizzle-orm';
import type { EntitlementResolver } from '@lumibase/contracts/platform';
import type { RuntimeContext } from '@lumibase/runtime';
import type { AppEnv } from '../../env';
import { appErrorHandler } from '../../lib/app-error-handler';
import { withDb } from '../../middleware/db';
import { withLogger } from '../../middleware/logger';
import { unlimitedSnapshot } from '../defaults';
import { registerPlatformSeams, resetPlatformSeamsForTests } from '../registry';
import { quotaGateFor } from '../quota';
import { recordingDatabase, statementsOn, type RecordingDatabase, type Statement } from './fixtures/recording-sql';

/**
 * Count dimensions (#1113) with a database resolver (#1110): the gate's
 * transaction — lock, count and the write itself — must run on the database
 * that serves the site, never on the default one. A site-data row written on
 * the default database is lost to the site.
 */

const PROD = { LUMIBASE_ENV: 'production' };

const allowAll: EntitlementResolver<RuntimeContext> = {
  resolve: async (_ctx, organizationId) => unlimitedSnapshot(organizationId),
  authorize: async () => ({ allowed: true }),
};

describe('quota gate on a routed site', () => {
  let log: Statement[];
  let main: RecordingDatabase;
  let dbA: RecordingDatabase;

  beforeEach(() => {
    resetPlatformSeamsForTests();
    log = [];
    main = recordingDatabase(log, 'default', { system: true });
    dbA = recordingDatabase(log, 'db-a', { system: true });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    resetPlatformSeamsForTests();
    vi.restoreAllMocks();
  });

  function app(probe: (c: Context<AppEnv>) => Promise<unknown>) {
    const a = new Hono<AppEnv>();
    a.use('*', withLogger());
    a.use('*', async (c, next) => {
      c.set('runtime', { database: main } as unknown as AppEnv['Variables']['runtime']);
      c.set('siteId', 'site-a');
      await next();
    });
    a.use('*', withDb());
    a.get('*', async (c) => {
      await probe(c);
      return c.json({ data: 'ok' });
    });
    a.onError(appErrorHandler);
    return a;
  }

  it('locks, counts and writes on the site\'s database', async () => {
    registerPlatformSeams({
      entitlements: allowAll,
      database: { resolve: (_ctx, tenant) => (tenant.siteId === 'site-a' ? dbA : 'default') },
    });
    const res = await app((c) => quotaGateFor(c, 'rest').admit(
      {
        dimension: 'hostnames',
        siteId: 'site-a',
        organizationId: 'org_1',
        count: async (db) => { await db.execute(sql`select 'count'`); return 0; },
      },
      async (tx) => { await tx!.execute(sql`select 'write'`); },
    )).request('/', {}, PROD);
    expect(res.status).toBe(200);

    const onA = statementsOn(log, 'db-a').map((s) => s.text);
    expect(onA.some((t) => t.includes('pg_advisory_xact_lock'))).toBe(true);
    expect(onA).toContain("select 'count'");
    expect(onA).toContain("select 'write'");
    const onDefault = statementsOn(log, 'default').map((s) => s.text);
    expect(onDefault.some((t) => t.includes('pg_advisory_xact_lock') || t.includes("'write'") || t.includes("'count'"))).toBe(false);
  });
});

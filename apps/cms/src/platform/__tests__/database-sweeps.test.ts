import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { schema, type Database } from '@lumibase/database';
import type { QueueProvider, RuntimeContext } from '@lumibase/runtime';
import { drizzle } from 'drizzle-orm/postgres-js';
import { PgDialect } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { auditLog } from '@lumibase/database';
import { AUDIT_LOG_QUEUE, registerAuditLogWorker, type AuditQueueJob } from '../../modules/audit/worker';
import { isDatabaseUnavailableError } from '../../middleware/db-routing';
import { attachSiteDatabases, forEachSiteDatabase, groupSitesByDatabase, type SiteDatabasePass } from '../database';
import { registerPlatformSeams, resetPlatformSeamsForTests } from '../registry';
import { filterSiteScope, inSiteScope, siteScopeWhere } from '../site-scope';
import { recordingDatabase, statementsOn, type RecordingDatabase, type Statement } from './fixtures/recording-sql';

/**
 * Cross-site work, one pass per database (#1110, B243/B244): the cron sweeps
 * and the audit-log consumer. Instrumented fake databases: the assertions are
 * about where statements were sent and which sites each pass was given.
 */

const runtime = { cache: undefined } as unknown as RuntimeContext;
const dbOver = (client: unknown) => drizzle(client as never, { schema }) as unknown as Database;

/** The registry read on the default database answers four sites. */
const REGISTRY = ['site-a', 'site-b', 'site-c', 'site-d'];
const answerRegistry = (text: string) => (/from "lumibase_sites"/.test(text) ? REGISTRY.map((id) => [id]) : undefined);

describe('per-database passes (forEachSiteDatabase)', () => {
  let log: Statement[];
  let main: RecordingDatabase;
  let dbA: RecordingDatabase;
  let dbB: RecordingDatabase;
  let defaultDb: Database;
  let errors: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetPlatformSeamsForTests();
    log = [];
    main = recordingDatabase(log, 'default', { system: true, answer: answerRegistry });
    dbA = recordingDatabase(log, 'db-a', { system: true });
    dbB = recordingDatabase(log, 'db-b', { system: true });
    defaultDb = dbOver(main.system);
    errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    resetPlatformSeamsForTests();
    vi.restoreAllMocks();
  });

  /** a → db A, b → db B, c → default, d → resolver throws. */
  const routeSites = () =>
    registerPlatformSeams({
      database: {
        resolve: (_ctx, tenant) => {
          if (tenant.siteId === 'site-d') throw new Error('postgres://user:secret@host/db is down');
          return tenant.siteId === 'site-a' ? dbA : tenant.siteId === 'site-b' ? dbB : 'default';
        },
      },
    });

  const collect = async (db: Database) => {
    const passes: SiteDatabasePass[] = [];
    await forEachSiteDatabase(db, async (pass) => {
      passes.push(pass);
      await pass.db.execute(sql`select 'sweep'`);
    });
    return passes;
  };

  it('nothing registered: one pass on the same db, unscoped, and no extra statement', async () => {
    attachSiteDatabases({ db: defaultDb, runtime });
    const passes = await collect(defaultDb);
    expect(passes).toEqual([{ db: defaultDb, scope: undefined, isDefault: true }]);
    expect(log.map((s) => s.text)).toEqual(["select 'sweep'"]);
  });

  it('a db no entrypoint attached: one unscoped pass even with a resolver', async () => {
    routeSites();
    const passes = await collect(defaultDb);
    expect(passes).toHaveLength(1);
    expect(passes[0]!.scope).toBeUndefined();
    expect(log.map((s) => s.text)).toEqual(["select 'sweep'"]);
  });

  it('routed: one pass per database; the default pass excludes routed and unresolvable sites', async () => {
    routeSites();
    attachSiteDatabases({ db: defaultDb, runtime });
    const passes = await collect(defaultDb);

    expect(passes).toHaveLength(3);
    const [first, second, third] = passes;
    expect(first!.isDefault).toBe(true);
    expect(first!.db).toBe(defaultDb);
    expect(first!.scope && 'exclude' in first!.scope ? [...first!.scope.exclude].sort() : null).toEqual([
      'site-a',
      'site-b',
      'site-d',
    ]);
    expect(second!.scope).toEqual({ include: ['site-a'] });
    expect(third!.scope).toEqual({ include: ['site-b'] });

    // Each pass's statement went to its own database, on the system role.
    expect(statementsOn(log, 'db-a')).toMatchObject([{ role: 'system', text: "select 'sweep'" }]);
    expect(statementsOn(log, 'db-b')).toMatchObject([{ role: 'system', text: "select 'sweep'" }]);
    const onDefault = statementsOn(log, 'default').map((s) => s.text);
    expect(onDefault[0]).toMatch(/from "lumibase_sites"/);
    expect(onDefault.slice(1)).toEqual(["select 'sweep'"]);

    // The unresolvable site is logged, without the connection string.
    const logged = JSON.stringify(errors.mock.calls);
    expect(logged).toContain('site-d');
    expect(logged).not.toContain('secret');
  });

  it('a site whose resolution fails is in no pass at all (fail closed)', async () => {
    routeSites();
    attachSiteDatabases({ db: defaultDb, runtime });
    const passes = await collect(defaultDb);
    for (const pass of passes) expect(inSiteScope('site-d', pass.scope)).toBe(false);
    // …while every resolvable site is in exactly one pass.
    for (const site of ['site-a', 'site-b', 'site-c']) {
      expect(passes.filter((pass) => inSiteScope(site, pass.scope))).toHaveLength(1);
    }
  });

  it('a failing pass does not stop the others; the first failure is rethrown after all ran', async () => {
    routeSites();
    attachSiteDatabases({ db: defaultDb, runtime });
    const ran: boolean[] = [];
    const err = await forEachSiteDatabase(defaultDb, async (pass) => {
      ran.push(pass.isDefault);
      if (pass.isDefault) throw new Error('default pass broke');
      return 'ok';
    }).catch((e: unknown) => e);
    expect((err as Error).message).toBe('default pass broke');
    expect(ran).toEqual([true, false, false]);
  });

  it('groupSitesByDatabase groups by handle and reports unresolvable sites', async () => {
    routeSites();
    attachSiteDatabases({ db: defaultDb, runtime });
    const { groups, unavailable } = await groupSitesByDatabase(defaultDb, ['site-a', 'site-c', 'site-a', 'site-d', 'site-b']);
    expect(unavailable).toEqual(['site-d']);
    expect(groups.map((g) => [g.isDefault, g.siteIds])).toEqual([
      [true, ['site-c']],
      [false, ['site-a']],
      [false, ['site-b']],
    ]);
  });
});

describe('site scope helpers', () => {
  const dialect = new PgDialect();
  const render = (scope: Parameters<typeof siteScopeWhere>[1]) => {
    const term = siteScopeWhere(auditLog.siteId, scope);
    return term ? dialect.sqlToQuery(term) : undefined;
  };

  it('unscoped and an empty exclude add nothing', () => {
    expect(render(undefined)).toBeUndefined();
    expect(render({ exclude: [] })).toBeUndefined();
  });

  it('include renders IN; an empty include matches nothing', () => {
    expect(render({ include: ['a', 'b'] })).toMatchObject({ sql: '"lumibase_audit_log"."site_id" in ($1, $2)', params: ['a', 'b'] });
    expect(render({ include: [] })!.sql).toBe('false');
  });

  it('exclude keeps NULL-site rows (the default database owns them)', () => {
    expect(render({ exclude: ['x'] })!.sql).toBe(
      '("lumibase_audit_log"."site_id" is null or "lumibase_audit_log"."site_id" not in ($1))',
    );
    expect(inSiteScope(null, { exclude: ['x'] })).toBe(true);
    expect(inSiteScope(null, { include: ['x'] })).toBe(false);
  });

  it('filterSiteScope returns the same array when unscoped', () => {
    const rows = [{ siteId: 'a' }, { siteId: 'b' }];
    expect(filterSiteScope(rows, undefined)).toBe(rows);
    expect(filterSiteScope(rows, { exclude: ['a'] })).toEqual([{ siteId: 'b' }]);
  });
});

describe('audit-log consumer: one batcher per database (B244)', () => {
  type Handler = (job: { id: string; name: string; data: unknown }) => Promise<void>;
  let log: Statement[];
  let main: RecordingDatabase;
  let dbA: RecordingDatabase;
  let defaultDb: Database;
  let handler: Handler;

  const job = (siteId: string): { id: string; name: string; data: AuditQueueJob } => ({
    id: `j-${siteId}`,
    name: 'audit',
    data: { kind: 'audit', siteId, entry: { event: 'login_success' } as AuditQueueJob['entry'] } as AuditQueueJob,
  });

  beforeEach(() => {
    resetPlatformSeamsForTests();
    log = [];
    main = recordingDatabase(log, 'default', { system: true });
    dbA = recordingDatabase(log, 'db-a', { system: true });
    defaultDb = dbOver(main.system);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    attachSiteDatabases({ db: defaultDb, runtime });
  });
  afterEach(() => {
    resetPlatformSeamsForTests();
    vi.restoreAllMocks();
  });

  function register() {
    const queue = {
      process: (name: string, h: Handler) => {
        if (name === AUDIT_LOG_QUEUE) handler = h;
      },
      enqueue: async () => 'job-1',
    } as unknown as QueueProvider;
    return registerAuditLogWorker({ db: defaultDb, queue })!;
  }

  const inserts = (database: string) =>
    statementsOn(log, database).filter((s) => s.text.startsWith('insert into "lumibase_audit_log"'));

  it('nothing registered: every row is batched into the one default batcher', async () => {
    const batcher = register();
    await handler(job('site-a'));
    await handler(job('site-c'));
    await batcher.flush();
    expect(inserts('default')).toHaveLength(1);
    expect(inserts('default')[0]!.params).toEqual(expect.arrayContaining(['site-a', 'site-c']));
    expect(inserts('db-a')).toHaveLength(0);
  });

  it('routed: a routed site\'s row is inserted on its database, never mixed into the default batch', async () => {
    registerPlatformSeams({ database: { resolve: (_c, t) => (t.siteId === 'site-a' ? dbA : 'default') } });
    vi.useFakeTimers();
    try {
      const batcher = register();
      await handler(job('site-a'));
      await handler(job('site-c'));
      await batcher.flush();
      await vi.advanceTimersByTimeAsync(2_000);
    } finally {
      vi.useRealTimers();
    }
    expect(inserts('db-a')).toHaveLength(1);
    expect(inserts('db-a')[0]!.params).toContain('site-a');
    expect(inserts('db-a')[0]!.params).not.toContain('site-c');
    expect(inserts('default')).toHaveLength(1);
    expect(inserts('default')[0]!.params).not.toContain('site-a');
  });

  it('fail closed: an unresolvable site rejects the job (the queue retries) and nothing is written', async () => {
    registerPlatformSeams({
      database: {
        resolve: () => {
          throw new Error('lookup down');
        },
      },
    });
    const batcher = register();
    const err = await handler(job('site-a')).catch((e: unknown) => e);
    expect(isDatabaseUnavailableError(err)).toBe(true);
    await batcher.flush();
    expect(log).toHaveLength(0);
  });
});

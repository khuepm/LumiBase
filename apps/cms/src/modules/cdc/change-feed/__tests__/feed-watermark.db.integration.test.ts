import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { schema, type Database } from '@lumibase/database';
import { decodeCdcCursor } from '@lumibase/contracts/schemas';
import { connectDbIntegration, dbIntegrationUrl, hasDbIntegrationUrl } from '../../../../__tests__/helpers/db-harness';
import { createRlsTestDatabase, type RlsTestDatabase } from '../../../../test-utils/rls-roles';
import { DrizzleCdcEventStore, FeedReader, WatermarkCache, WATERMARK_MAX_HOLD_S } from '../feed-reader';
import { OutboxWriter, type OutboxMutationInput } from '../outbox-writer';

/**
 * The feed watermark of migration 0095, on real connections and in real time.
 *
 * The suite builds its own database with `rls-policies.sql` applied. Events
 * are written by a NOSUPERUSER NOBYPASSRLS role that has no UPDATE grant on
 * the outbox, the way a request writes them; they are read on the system
 * role, the way the dispatcher reads them. Two cases keep a transaction open
 * for longer than the reader's limit and so take about a minute each.
 *
 * Skips without DATABASE_URL.
 */

const A = 'wm_site_a';
const B = 'wm_site_b';
const C = 'wm_site_c';
const ALL = [A, B, C];
const SYSTEM = { type: 'system' as const };
const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const mutation = (itemId: string): OutboxMutationInput => ({
  collection: 'posts',
  itemId,
  operation: 'create',
  payload: { title: itemId },
});

type Sql = postgres.Sql;

describe.skipIf(!hasDbIntegrationUrl)('Change Feed watermark (migration 0095)', () => {
  let fx: RlsTestDatabase;
  let harness: Database;
  let owner: Sql;
  let appSql: Sql;
  let sysSql: Sql;
  let appDb: Database;
  let sysDb: Database;

  beforeAll(async () => {
    harness = await connectDbIntegration('feed-watermark');
    fx = await createRlsTestDatabase(dbIntegrationUrl!);
    owner = postgres(fx.ownerUrl, { max: 1, prepare: false, onnotice: () => {} });
    appSql = postgres(fx.appUrl, { max: 6, prepare: false });
    sysSql = postgres(fx.sysUrl, { max: 6, prepare: false });
    appDb = drizzle(appSql, { schema }) as unknown as Database;
    sysDb = drizzle(sysSql, { schema }) as unknown as Database;

    const appRole = new URL(fx.appUrl).username;
    await owner.unsafe(`REVOKE UPDATE ON lumibase_cdc_change_events FROM ${appRole}`);
    // A commit that takes as long as `test.slow_commit` says, after the feed's
    // own commit trigger has run (triggers fire in name order).
    await owner.unsafe(`
      CREATE FUNCTION zz_test_slow_commit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF coalesce(current_setting('test.slow_commit', true), '') <> '' THEN
          PERFORM pg_sleep(current_setting('test.slow_commit')::double precision);
          PERFORM set_config('test.slow_commit', '', true);
        END IF;
        RETURN NULL;
      END $$;
      CREATE CONSTRAINT TRIGGER zz_test_slow_commit AFTER INSERT ON lumibase_cdc_change_events
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zz_test_slow_commit();
    `);
    for (const site of ALL) {
      await sysSql`INSERT INTO lumibase_sites (organization_id, id, name)
        VALUES ((SELECT id FROM lumibase_organizations WHERE slug = 'default'), ${site}, ${site})`;
      await sysSql`INSERT INTO lumibase_settings (id, site_id, key, value, scope)
        VALUES (${`set_feed_${site}`}, ${site}, 'cdc_feed', ${JSON.stringify({ enabled: true, retentionDays: 7 })}::jsonb, 'site')`;
    }
  }, 180_000);

  afterAll(async () => {
    await appSql?.end({ timeout: 5 });
    await sysSql?.end({ timeout: 5 });
    await owner?.end({ timeout: 5 });
    await fx?.drop();
    await (harness as unknown as { $client?: Sql })?.$client?.end({ timeout: 5 });
  }, 60_000);

  beforeEach(async () => {
    await sysSql`DELETE FROM lumibase_cdc_change_events`;
  });

  const writer = (on: Database, siteId: string) =>
    new OutboxWriter({ db: on, siteId, getSensitiveFields: async () => new Set<string>(), auditWarn: () => undefined });

  /** A request's transaction: the app role, scoped to one site. */
  const appTransaction = <T>(siteId: string, run: (tx: Database) => Promise<T>) =>
    appDb.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.site_id', ${siteId}, true)`);
      return run(tx as unknown as Database);
    });

  /** A consumer of one site: every poll looks the watermark up afresh. */
  function consumer(siteId: string) {
    const reader = new FeedReader({
      store: new DrizzleCdcEventStore(sysDb, new WatermarkCache(0)),
      siteId,
      retentionDays: 7,
    });
    let cursor = null as ReturnType<typeof decodeCdcCursor>;
    const seen: Array<{ itemId: string; occurredAt: Date }> = [];
    return {
      seen,
      items: () => seen.map((event) => event.itemId),
      async poll() {
        const page = await reader.read(cursor, {}, 100);
        seen.push(...page.events.map((event) => ({ itemId: event.itemId, occurredAt: event.occurredAt })));
        if (page.nextCursor) cursor = decodeCdcCursor(page.nextCursor);
        return page.events.map((event) => event.itemId);
      },
    };
  }

  it(
    'a transaction open past the limit stops holding its site back, and its events still arrive in order',
    async () => {
      const feed = consumer(A);
      let committedAt = 0;
      const open = appTransaction(A, async (tx) => {
        const outbox = writer(tx, A);
        expect((await outbox.write(mutation('slow_1'), SYSTEM, 'api')).written).toBe(true);
        await outbox.write(mutation('slow_2'), SYSTEM, 'api');
        await wait((WATERMARK_MAX_HOLD_S + 7) * 1_000);
        committedAt = Date.now();
      });
      const startedAt = Date.now();
      await wait(1_200);
      await writer(sysDb, A).write(mutation('meanwhile'), SYSTEM, 'api');

      await wait(8_000);
      expect(await feed.poll()).toEqual([]); // inside the limit: the site waits
      // The lock is named after a whole second, so "past the limit" is certain
      // only two seconds after it.
      await wait(Math.max(0, startedAt + (WATERMARK_MAX_HOLD_S + 3) * 1_000 - Date.now()));
      expect(await feed.poll()).toEqual(['meanwhile']); // past it: the consumer reads on

      await open;
      await wait(2_500);
      await feed.poll();
      expect(feed.items()).toEqual(['meanwhile', 'slow_1', 'slow_2']);
      // Stamped again when the transaction committed.
      expect(feed.seen[1]!.occurredAt.getTime()).toBeGreaterThanOrEqual(committedAt - 1_000);
    },
    120_000,
  );

  it(
    'a transaction of 30 to 60 seconds and a slow commit lose nothing either',
    async () => {
      // Site B: open for 33 seconds, so still inside the reader's limit.
      const startedAt = Date.now();
      const feedB = consumer(B);
      let writtenB = 0;
      const openB = appTransaction(B, async (tx) => {
        const outbox = writer(tx, B);
        await outbox.write(mutation('b_1'), SYSTEM, 'api');
        await outbox.write(mutation('b_2'), SYSTEM, 'api');
        writtenB = Date.now();
        await wait(33_000);
      });

      // Site C: commits at once, but the commit takes 68 seconds to finish.
      const feedC = consumer(C);
      const openC = appTransaction(C, async (tx) => {
        await tx.execute(sql`SELECT set_config('test.slow_commit', '68', true)`);
        await writer(tx, C).write(mutation('c_slow'), SYSTEM, 'api');
      });

      await wait(1_200);
      await writer(sysDb, B).write(mutation('b_meanwhile'), SYSTEM, 'api');
      await writer(sysDb, C).write(mutation('c_meanwhile'), SYSTEM, 'api');

      await wait(27_000);
      expect(await feedB.poll()).toEqual([]);
      await openB;
      await wait(2_500);
      await feedB.poll();
      expect(feedB.items()).toEqual(['b_meanwhile', 'b_1', 'b_2']);
      expect(feedB.seen[1]!.occurredAt.getTime() - writtenB).toBeGreaterThan(30_000);

      // 64 seconds in: the write lock of site C is past the limit, the commit
      // is not finished. The consumer must not read past the event in flight.
      await wait(Math.max(0, startedAt + 64_000 - Date.now()));
      expect(await feedC.poll()).toEqual([]);
      await openC;
      await wait(2_500);
      await feedC.poll();
      expect(feedC.items()).toEqual(['c_slow', 'c_meanwhile']);
    },
    120_000,
  );

  it('a transaction that writes to two sites holds both back, and no other site', async () => {
    for (const site of ALL) await writer(sysDb, site).write(mutation(`before_${site}`), SYSTEM, 'api');
    await wait(1_200);
    await sysDb.transaction(async (tx) => {
      await writer(tx as unknown as Database, A).write(mutation('open_a'), SYSTEM, 'api');
      await writer(tx as unknown as Database, B).write(mutation('open_b'), SYSTEM, 'api');
      await wait(1_200);
      for (const site of ALL) await writer(sysDb, site).write(mutation(`after_${site}`), SYSTEM, 'api');
      await wait(2_500);
      expect(await consumer(A).poll()).toEqual([`before_${A}`]);
      expect(await consumer(B).poll()).toEqual([`before_${B}`]);
      expect(await consumer(C).poll()).toEqual([`before_${C}`, `after_${C}`]);

      // One write lock per site and the one lock of the previous release.
      const locks = (await tx.execute(sql`
        SELECT count(*)::int AS n FROM pg_locks
        WHERE locktype = 'advisory' AND objsubid = 2 AND pid = pg_backend_pid()
      `)) as unknown as Array<{ n: number }>;
      expect(locks[0]!.n).toBe(3);
    });
    await wait(2_500);
    expect(await consumer(A).poll()).toEqual([`before_${A}`, 'open_a', `after_${A}`]);
  });

  it('an event the transaction deleted again does not fail a commit that stamps again', async () => {
    await appTransaction(A, async (tx) => {
      await writer(tx, A).write(mutation('kept'), SYSTEM, 'api');
      await writer(tx, A).write(mutation('deleted'), SYSTEM, 'api');
      await tx.execute(sql`DELETE FROM lumibase_cdc_change_events WHERE site_id = ${A} AND item_id = 'deleted'`);
      // As if the first event had been written 90 seconds ago.
      await tx.execute(sql`
        SELECT set_config('lumibase.cdc_feed_first',
          (current_setting('lumibase.cdc_feed_first')::bigint - 90000)::text, true)
      `);
    });
    await wait(2_500);
    expect(await consumer(A).poll()).toEqual(['kept']);
  });

  it('a transaction that fires the commit trigger early and then stays open keeps its site waiting', async () => {
    await writer(sysDb, A).write(mutation('before'), SYSTEM, 'api');
    await wait(1_200);
    await appTransaction(A, async (tx) => {
      await writer(tx, A).write(mutation('first'), SYSTEM, 'api');
      await tx.execute(sql`SET CONSTRAINTS ALL IMMEDIATE`);
      // Written after the trigger fired, to a second site as well.
      await writer(tx, A).write(mutation('second'), SYSTEM, 'api');
      const commitLocks = (await tx.execute(sql`
        SELECT count(*)::int AS n FROM pg_locks
        WHERE locktype = 'advisory' AND objsubid = 2 AND pid = pg_backend_pid() AND objid::bigint >= 1073741824
      `)) as unknown as Array<{ n: number }>;
      expect(commitLocks[0]!.n).toBe(1);
      await wait(100);
      await writer(sysDb, A).write(mutation('after'), SYSTEM, 'api');
      await wait(2_500);
      expect(await consumer(A).poll()).toEqual(['before']);
    });
    await wait(2_500);
    expect(await consumer(A).poll()).toEqual(['before', 'first', 'second', 'after']);
  });

  it('a second site written after the commit trigger fired is held as well', async () => {
    for (const site of [A, B]) await writer(sysDb, site).write(mutation(`before_${site}`), SYSTEM, 'api');
    await wait(1_200);
    await sysDb.transaction(async (tx) => {
      await writer(tx as unknown as Database, A).write(mutation('in_a'), SYSTEM, 'api');
      await tx.execute(sql`SET CONSTRAINTS ALL IMMEDIATE`);
      await writer(tx as unknown as Database, B).write(mutation('in_b'), SYSTEM, 'api');
      const commitLocks = (await tx.execute(sql`
        SELECT count(*)::int AS n FROM pg_locks
        WHERE locktype = 'advisory' AND objsubid = 2 AND pid = pg_backend_pid() AND objid::bigint >= 1073741824
      `)) as unknown as Array<{ n: number }>;
      expect(commitLocks[0]!.n).toBe(2);
      await wait(100);
      await writer(sysDb, B).write(mutation('after_b'), SYSTEM, 'api');
      await wait(2_500);
      expect(await consumer(B).poll()).toEqual([`before_${B}`]);
    });
    await wait(2_500);
    expect(await consumer(B).poll()).toEqual([`before_${B}`, 'in_b', 'after_b']);
  });

  it('rolling back the savepoint of the first event leaves the later ones protected', async () => {
    await writer(sysDb, A).write(mutation('before'), SYSTEM, 'api');
    await wait(1_200);
    await appTransaction(A, async (tx) => {
      await (tx as unknown as { transaction: (run: (inner: Database) => Promise<void>) => Promise<void> })
        .transaction(async (inner) => {
          await writer(inner, A).write(mutation('rolled_back'), SYSTEM, 'api');
          throw new Error('roll back the savepoint');
        })
        .catch(() => undefined);
      const afterRollback = (await tx.execute(sql`
        SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND objsubid = 2 AND pid = pg_backend_pid()
      `)) as unknown as Array<{ n: number }>;
      expect(afterRollback[0]!.n).toBe(0); // the locks went with the savepoint

      await writer(tx, A).write(mutation('kept'), SYSTEM, 'api');
      await wait(100);
      await writer(sysDb, A).write(mutation('after'), SYSTEM, 'api');
      await wait(2_500);
      expect(await consumer(A).poll()).toEqual(['before']);
    });
    await wait(2_500);
    expect(await consumer(A).poll()).toEqual(['before', 'kept', 'after']);
  });

  it('the function that stamps again at commit cannot be used on any other table or by any other role', async () => {
    const appRole = new URL(fx.appUrl).username;
    const [privilege] = await owner<{ app: boolean; everyone: boolean }[]>`
      SELECT has_function_privilege(${appRole}, 'lumibase_cdc_restamp_event()', 'EXECUTE') AS app,
             EXISTS (
               SELECT 1 FROM pg_proc p, aclexplode(p.proacl) AS acl
               WHERE p.proname = 'lumibase_cdc_restamp_event' AND acl.grantee = 0
             ) AS everyone`;
    expect(privilege).toEqual({ app: false, everyone: false });

    // The app role cannot attach it to a table of its own.
    const attach = appSql.begin(async (tx) => {
      await tx.unsafe(`CREATE TEMP TABLE own_events (id text, site_id text, occurred_at timestamp(3))`);
      await tx.unsafe(`
        CREATE CONSTRAINT TRIGGER borrowed AFTER INSERT ON own_events
          DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lumibase_cdc_restamp_event()`);
    });
    await expect(attach).rejects.toMatchObject({ code: '42501' });

    // And where it is attached elsewhere by its owner, it refuses to run.
    const misuse = owner.begin(async (tx) => {
      await tx.unsafe(`CREATE TEMP TABLE other_events (id text, site_id text, occurred_at timestamp(3))`);
      await tx.unsafe(`
        CREATE CONSTRAINT TRIGGER borrowed AFTER INSERT ON other_events
          DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lumibase_cdc_restamp_event()`);
      await tx.unsafe(`INSERT INTO other_events VALUES ('e', 's', now())`);
      await tx.unsafe(`SET CONSTRAINTS ALL IMMEDIATE`);
    });
    await expect(misuse).rejects.toMatchObject({ code: '42501' });
  });

  // ── Rolling upgrade ──────────────────────────────────────────────────

  it('a reader of the previous release still waits for a transaction written after the migration', async () => {
    // The lookup of the previous release, as merged in #1350.
    const previousReleaseLookup = async () =>
      ((await sysDb.execute(sql`
        SELECT min(objid::bigint)::int AS second FROM pg_locks
        WHERE locktype = 'advisory' AND classid = 1667522659::oid AND objsubid = 2
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
      `)) as unknown as Array<{ second: number | null }>)[0]!.second;

    expect(await previousReleaseLookup()).toBeNull();
    await appTransaction(A, async (tx) => {
      await writer(tx, A).write(mutation('open'), SYSTEM, 'api');
      const second = await previousReleaseLookup();
      expect(second).not.toBeNull();
      const stamped = (await tx.execute(sql`
        SELECT floor(extract(epoch FROM occurred_at))::int - 1767225600 AS second
        FROM lumibase_cdc_change_events WHERE site_id = ${A}
      `)) as unknown as Array<{ second: number }>;
      expect(second!).toBeLessThanOrEqual(stamped[0]!.second);
    });
    expect(await previousReleaseLookup()).toBeNull();
  });

  it('on a database without the migration, the lock of the previous release holds the reader with no time limit', async () => {
    // Back to the state of migration 0094: its function as the column default, no triggers.
    const sql0094 = readFileSync(
      resolve(__dirname, '../../../../../../../packages/database/drizzle/0094_cdc_feed_no_lost_events.sql'),
      'utf8',
    );
    const createFunction = sql0094.split('--> statement-breakpoint')[0]!;
    await owner.unsafe(createFunction);
    await owner.unsafe(`
      ALTER TABLE lumibase_cdc_change_events ALTER COLUMN occurred_at SET DEFAULT lumibase_cdc_event_time();
      ALTER TABLE lumibase_cdc_change_events DISABLE TRIGGER lumibase_cdc_stamp_event;
      ALTER TABLE lumibase_cdc_change_events DISABLE TRIGGER lumibase_cdc_restamp_event;
    `);
    try {
      await writer(sysDb, A).write(mutation('before'), SYSTEM, 'api');
      await wait(1_200);
      await sysDb.transaction(async (tx) => {
        await writer(tx as unknown as Database, A).write(mutation('open'), SYSTEM, 'api');
        await wait(100);
        await writer(sysDb, A).write(mutation('after'), SYSTEM, 'api');
        await wait(2_500);
        expect(await consumer(A).poll()).toEqual(['before']);
      });
      // A lock of that release that is older than the limit still counts:
      // nothing stamps its events again at commit.
      await sysDb.transaction(async (tx) => {
        await tx.execute(sql`
          SELECT pg_advisory_xact_lock_shared(
            1667522659,
            (floor(extract(epoch FROM clock_timestamp())) - 1767225600 - ${WATERMARK_MAX_HOLD_S + 30}::int)::int
          )
        `);
        expect(await consumer(A).poll()).toEqual([]);
      });
      expect(await consumer(A).poll()).toEqual(['before', 'open', 'after']);
    } finally {
      await owner.unsafe(`
        ALTER TABLE lumibase_cdc_change_events ALTER COLUMN occurred_at DROP DEFAULT;
        ALTER TABLE lumibase_cdc_change_events ENABLE TRIGGER lumibase_cdc_stamp_event;
        ALTER TABLE lumibase_cdc_change_events ENABLE TRIGGER lumibase_cdc_restamp_event;
        DROP FUNCTION lumibase_cdc_event_time();
      `);
    }
    // With the migration in, the same old lock of the previous release is ignored.
    await sysDb.transaction(async (tx) => {
      await tx.execute(sql`
        SELECT pg_advisory_xact_lock_shared(
          1667522659,
          (floor(extract(epoch FROM clock_timestamp())) - 1767225600 - ${WATERMARK_MAX_HOLD_S + 30}::int)::int
        )
      `);
      expect(await consumer(A).poll()).toEqual(['before', 'open', 'after']);
    });
  }, 30_000);

  it('the migration gives up instead of queueing behind an open event-writing transaction', async () => {
    const sql0095 = readFileSync(
      resolve(__dirname, '../../../../../../../packages/database/drizzle/0095_cdc_feed_per_site_watermark.sql'),
      'utf8',
    );
    const tableChange = sql0095.split('--> statement-breakpoint').find((part) => part.includes('lock_timeout'))!;
    let failure: unknown = null;
    await sysDb.transaction(async (tx) => {
      await writer(tx as unknown as Database, A).write(mutation('open'), SYSTEM, 'api');
      await owner.begin((migration) => migration.unsafe(tableChange)).catch((err: unknown) => (failure = err));
    });
    expect(String((failure as Error | null)?.message)).toContain('Run the migration again');
    // Nothing was changed: events are still stamped.
    expect((await writer(sysDb, A).write(mutation('next'), SYSTEM, 'api')).written).toBe(true);
    await owner.begin((migration) => migration.unsafe(tableChange));
  }, 30_000);
});

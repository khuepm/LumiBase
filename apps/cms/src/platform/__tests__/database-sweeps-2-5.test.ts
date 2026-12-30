import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { schema, type Database } from '@lumibase/database';
import type { RuntimeContext } from '@lumibase/runtime';
import { drizzle } from 'drizzle-orm/postgres-js';
import { isDatabaseUnavailableError } from '../../middleware/db-routing';
import { runActivityPubTick } from '../../modules/activitypub/federation';
import { runMembersTick } from '../../modules/members/tick';
import { sweepCoEditRetention } from '../../services/coedit-retention';
import { sweepInterruptedFlowRuns } from '../../services/flow-run-service';
import { runEnvironmentForkTick } from '../../services/environments/fork';
import { createRetrievalIndexer } from '../../services/retrieval-indexer';
import { attachSiteDatabases } from '../database';
import { registerPlatformSeams, resetPlatformSeamsForTests } from '../registry';
import type { SiteScope } from '../site-scope';
import { recordingDatabase, type Statement } from './fixtures/recording-sql';

/**
 * The sweeps that arrived with members, ActivityPub, environments and
 * co-editing (#1110). Discovery finds no rows here, so every statement seen is
 * a cross-site discovery query: each must carry the pass's site restriction.
 * An unrestricted one would act on the stale copy of a site served elsewhere.
 */
const runtime = { cache: undefined } as unknown as RuntimeContext;
const dbOver = (client: unknown) => drizzle(client as never, { schema }) as unknown as Database;

const SWEEPS: Record<string, { queries: number; run: (db: Database, scope?: SiteScope) => Promise<unknown> }> = {
  members: {
    queries: 5,
    run: (db, scope) => runMembersTick({ db, emailService: null, secret: null, linkBase: null, scope }, { budgetMs: 60_000 }),
  },
  activitypub: { queries: 2, run: (db, scope) => runActivityPubTick({ db, budgetMs: 60_000, scope }) },
  environments: { queries: 5, run: (db, scope) => runEnvironmentForkTick({ db }, { budgetMs: 60_000, scope }) },
  'flow-run-sweep': { queries: 1, run: (db, scope) => sweepInterruptedFlowRuns({ db, scope }) },
  'coedit-retention': { queries: 2, run: (db, scope) => sweepCoEditRetention({ db, scope }) },
};

describe('2.5.0 sweeps honour the pass scope in every discovery query', () => {
  for (const [name, { queries, run }] of Object.entries(SWEEPS)) {
    const record = async (scope?: SiteScope) => {
      const log: Statement[] = [];
      await run(dbOver(recordingDatabase(log, 'db', { system: true }).system), scope);
      return log;
    };

    it(`${name}: unscoped, no site restriction`, async () => {
      const log = await record();
      expect(log).toHaveLength(queries);
      for (const s of log) expect(s.text).not.toMatch(/"?site_id"? (not )?in \(/);
    });

    it(`${name}: include`, async () => {
      const log = await record({ include: ['only-site'] });
      expect(log).toHaveLength(queries);
      for (const s of log) {
        expect(s.text).toMatch(/"?site_id"? in \(\$/);
        expect(s.params).toContain('only-site');
      }
    });

    it(`${name}: exclude`, async () => {
      const log = await record({ exclude: ['gone-site'] });
      expect(log).toHaveLength(queries);
      for (const s of log) {
        expect(s.text).toMatch(/"?site_id"? not in \(\$/);
        expect(s.params).toContain('gone-site');
      }
    });
  }
});

describe('retrieval indexer', () => {
  beforeEach(resetPlatformSeamsForTests);
  afterEach(resetPlatformSeamsForTests);

  it("runs on the site's own database, and refuses a site whose database cannot be resolved", async () => {
    const log: Statement[] = [];
    const defaultDb = dbOver(recordingDatabase(log, 'default', { system: true }).system);
    const routed = recordingDatabase(log, 'db-a', { system: true });
    attachSiteDatabases({ db: defaultDb, runtime });
    const indexer = createRetrievalIndexer({ db: defaultDb, env: {} });
    expect(await indexer.forSite!('site-a')).toBe(indexer);

    registerPlatformSeams({
      database: {
        resolve: (_ctx, { siteId }) => {
          if (siteId === 'site-down') throw new Error('down');
          return siteId === 'site-a' ? routed : 'default';
        },
      },
    });
    expect(await indexer.forSite!('site-c')).toBe(indexer);
    const own = await indexer.forSite!('site-a');
    await own.policyFor('site-a');
    await own.embeddingCache!.prune('site-a', 'posts', 'item-1', []);
    await own.vectorStore!.removeItem('site-a', 'posts', 'item-1');
    expect(log.length).toBeGreaterThan(0);
    expect(new Set(log.map((s) => s.database))).toEqual(new Set(['db-a']));
    expect(isDatabaseUnavailableError(await indexer.forSite!('site-down').catch((e: unknown) => e))).toBe(true);
  });
});

import { and, inArray, lt, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { videoAssets, type Database } from '@lumibase/database';
import type { SiteScope } from '../../../platform/site-scope';
import type { VideoProvider } from '../provider';
import { SUBMIT_GRACE_MS, sweepVideos } from '../sweeper';

/**
 * #1110: the video backstop runs once per database. Its only cross-site read
 * is the stale-asset query; everything after it works per row's site.
 */
const NOW = new Date('2026-11-18T12:00:00Z');
const dialect = new PgDialect();

async function staleQuery(scope?: SiteScope) {
  let where: SQL | undefined;
  const db = {
    select: () => ({
      from: () => ({
        where: (cond: SQL) => {
          where = cond;
          return { orderBy: () => ({ limit: async () => [] }) };
        },
      }),
    }),
  } as unknown as Database;
  const summary = await sweepVideos({ db, provider: { name: 'fake' } as VideoProvider, now: () => NOW, scope });
  expect(summary).toEqual({ submitted: 0, polled: 0, requeued: 0, timedOut: 0, errors: 0 });
  return dialect.sqlToQuery(where!);
}

describe('sweepVideos scope (#1110)', () => {
  it('unscoped: the legacy WHERE', async () => {
    const before = new Date(NOW.getTime() - SUBMIT_GRACE_MS);
    expect(await staleQuery()).toEqual(
      dialect.sqlToQuery(and(inArray(videoAssets.status, ['uploaded', 'processing']), lt(videoAssets.updatedAt, before))!),
    );
  });

  it('include: only the routed sites', async () => {
    const q = await staleQuery({ include: ['s1', 's2'] });
    expect(q.sql).toMatch(/"site_id" in \(\$\d+, \$\d+\)/);
    expect(q.params).toEqual(expect.arrayContaining(['s1', 's2']));
  });

  it('exclude: every site but the routed ones', async () => {
    const q = await staleQuery({ exclude: ['s9'] });
    expect(q.sql).toMatch(/"site_id" not in \(\$\d+\)/);
    expect(q.params).toContain('s9');
  });

  it('include with no sites matches nothing', async () => {
    expect((await staleQuery({ include: [] })).sql).toContain('false');
  });
});

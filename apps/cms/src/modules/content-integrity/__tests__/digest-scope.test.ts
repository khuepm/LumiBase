import { getTableName, type SQL, type Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import type { Database } from '@lumibase/database';
import type { SiteScope } from '../../../platform/site-scope';
import { runWeeklyContentDigest } from '../digest';

/**
 * #1110: the weekly digest runs once per database. A pass only looks at the
 * sites its database serves; the registry read itself is unchanged.
 */
const dialect = new PgDialect();

/** Registry of `siteIds`; every site's policy is off, so the loop stops after the settings read. */
function fakeDb(siteIds: string[]) {
  const settingsFor: string[] = [];
  const db = {
    select: () => ({
      from: (table: Table) => {
        const name = getTableName(table);
        const rows = name === 'lumibase_sites' ? siteIds.map((id) => ({ id })) : [];
        return Object.assign(Promise.resolve(rows), {
          where: (cond: SQL) => ({
            limit: async () => {
              if (name === 'lumibase_settings') {
                const site = dialect.sqlToQuery(cond).params.find((p) => typeof p === 'string' && siteIds.includes(p));
                settingsFor.push(String(site));
              }
              return [{ value: { enabled: false } }];
            },
          }),
        });
      },
    }),
  };
  return { db: db as unknown as Database, settingsFor };
}

async function run(scope?: SiteScope) {
  const f = fakeDb(['a', 'b', 'c']);
  const result = await runWeeklyContentDigest({ db: f.db, now: Date.UTC(2026, 11, 1), scope });
  return { result, settingsFor: f.settingsFor };
}

describe('runWeeklyContentDigest scope (#1110)', () => {
  it('unscoped: every site in the registry', async () => {
    const r = await run();
    expect(r.result).toEqual({ sent: 0 });
    expect(r.settingsFor).toEqual(['a', 'b', 'c']);
  });

  it('include: only the routed sites', async () => {
    expect((await run({ include: ['b'] })).settingsFor).toEqual(['b']);
  });

  it('exclude: every site but the routed ones', async () => {
    expect((await run({ exclude: ['b'] })).settingsFor).toEqual(['a', 'c']);
  });
});

import { describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import type { Database } from '@lumibase/database';
import type { SiteWorkGate } from '../../platform/tenant-state';

/**
 * Veto sweep × tenant state (#1106 review, finding 2).
 *
 * A closed site's approvals stay `pending` and due. Read as "the 100 oldest due
 * approvals", a closed site with ≥100 of them would take the whole batch on
 * every pass and no other site's veto commit would ever run. The sweep must
 * read past closed sites, and ask about each site once per pass.
 */

const committed: { siteId: string; approvalId: string }[] = [];

vi.mock('../veto-service', () => ({
  VETO_COMMIT_MAX_ATTEMPTS: 5,
  VetoService: class {
    constructor(private readonly deps: { siteId: string }) {}
    async commit(approvalId: string) {
      committed.push({ siteId: this.deps.siteId, approvalId });
      return { outcome: 'committed' };
    }
    async recordCommitFailure() {}
  },
}));
vi.mock('../item-service-factory', () => ({ itemServiceForSystem: () => ({}) }));

const { sweepDueVetoCommits, VETO_SWEEP_BATCH } = await import('../veto-commit-worker');

const dialect = new PgDialect();

/**
 * A database holding due approvals, oldest first. It applies the sweep's
 * `NOT IN (…)` exclusion by reading the rendered query's parameters, so the
 * test checks the SQL the sweep actually builds rather than a stub's guess.
 */
function dueApprovals(rows: { id: string; siteId: string }[]) {
  const wheres: { sql: string; params: unknown[] }[] = [];
  const db = {
    select: () => {
      let where: SQL | undefined;
      const chain = {
        from: () => chain,
        where: (cond: SQL) => { where = cond; return chain; },
        orderBy: () => chain,
        limit: async (n: number) => {
          const query = dialect.sqlToQuery(where!);
          wheres.push(query);
          const excluded = /not in/i.test(query.sql)
            ? new Set(query.params.filter((p) => typeof p === 'string' && p.startsWith('site_')))
            : new Set<unknown>();
          return rows.filter((row) => !excluded.has(row.siteId)).slice(0, n);
        },
      };
      return chain;
    },
  } as unknown as Database;
  return { db, wheres };
}

describe('sweepDueVetoCommits — tenant state', () => {
  it('a closed site with a full batch of due approvals does not starve another site', async () => {
    committed.length = 0;
    const rows = [
      ...Array.from({ length: VETO_SWEEP_BATCH + 20 }, (_, n) => ({ id: `closed_${n}`, siteId: 'site_closed' })),
      { id: 'open_1', siteId: 'site_open' },
      { id: 'open_2', siteId: 'site_open' },
    ];
    const { db, wheres } = dueApprovals(rows);
    const allows = vi.fn(async (siteId: string) => siteId !== 'site_closed');
    const gate: SiteWorkGate = { allows };

    const count = await sweepDueVetoCommits({ db, tenantGate: gate });

    expect(committed).toEqual([
      { siteId: 'site_open', approvalId: 'open_1' },
      { siteId: 'site_open', approvalId: 'open_2' },
    ]);
    expect(count).toBe(2);
    // The first read is filled by the closed site; the second leaves it out.
    expect(wheres).toHaveLength(2);
    expect(wheres[0]!.sql).not.toMatch(/not in/i);
    expect(wheres[1]!.sql).toMatch(/not in/i);
    expect(wheres[1]!.params).toContain('site_closed');
    // Each site asked about once per pass, not once per approval (finding 8).
    expect(allows.mock.calls.map(([siteId]) => siteId).sort()).toEqual(['site_closed', 'site_open']);
  });

  it('without a gate it reads once and commits in order, as before', async () => {
    committed.length = 0;
    const { db, wheres } = dueApprovals([
      { id: 'a1', siteId: 'site_a' },
      { id: 'b1', siteId: 'site_b' },
    ]);
    expect(await sweepDueVetoCommits({ db })).toBe(2);
    expect(committed.map((c) => c.approvalId)).toEqual(['a1', 'b1']);
    expect(wheres).toHaveLength(1);
    expect(wheres[0]!.sql).not.toMatch(/not in/i);
  });
});

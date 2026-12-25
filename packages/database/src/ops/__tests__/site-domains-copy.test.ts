import { describe, expect, it } from 'vitest';
import { planSiteDomainCopy, type SiteDomainRow, type SourceRow } from '../site-domains-copy';

const T0 = new Date('2026-12-01T00:00:00Z');
const T1 = new Date('2026-12-02T00:00:00Z');

function row(over: Partial<SiteDomainRow> & Pick<SiteDomainRow, 'id' | 'siteId' | 'hostname'>): SiteDomainRow {
  return {
    kind: 'subdomain',
    isPrimary: false,
    status: 'active',
    statusReason: null,
    cfHostnameId: null,
    sslStatus: null,
    verification: {},
    verifiedAt: T0,
    createdAt: T0,
    updatedAt: T0,
    ...over,
  };
}

const src = (source: string, r: SiteDomainRow): SourceRow => ({ source, row: r });
const sites = (...ids: string[]) => new Set(ids);

describe('planSiteDomainCopy', () => {
  it('inserts a routed site’s rows with every column kept, hostname lowercased', () => {
    const r = row({ id: 'd1', siteId: 'a', hostname: 'A.lumibase.dev', isPrimary: true, verification: { records: [1] } });
    const plan = planSiteDomainCopy([src('db-a', r)], { rows: [], siteIds: sites('a') });
    expect(plan.inserts).toEqual([{ ...r, hostname: 'a.lumibase.dev' }]);
    expect(plan.entries).toEqual([{ action: 'insert', source: 'db-a', row: plan.inserts[0], demotedPrimary: false }]);
  });

  it('leaves a hostname the default database already has for the same site', () => {
    const plan = planSiteDomainCopy(
      [src('db-a', row({ id: 'd1', siteId: 'a', hostname: 'a.lumibase.dev' }))],
      { rows: [{ id: 'other-id', siteId: 'a', hostname: 'a.lumibase.dev', isPrimary: false }], siteIds: sites('a') },
    );
    expect(plan.inserts).toEqual([]);
    expect(plan.entries[0]?.action).toBe('present');
  });

  it('never overwrites a hostname that belongs to another site on the default database', () => {
    const plan = planSiteDomainCopy(
      [src('db-b', row({ id: 'd2', siteId: 'b', hostname: 'a.lumibase.dev' }))],
      { rows: [{ id: 'd1', siteId: 'a', hostname: 'a.lumibase.dev', isPrimary: false }], siteIds: sites('a', 'b') },
    );
    expect(plan.inserts).toEqual([]);
    expect(plan.entries[0]).toMatchObject({ action: 'conflict', reason: expect.stringContaining('site a') });
  });

  it('copies neither side of a hostname two sites claim', () => {
    const plan = planSiteDomainCopy(
      [
        src('db-a', row({ id: 'd1', siteId: 'a', hostname: 'x.example.com' })),
        src('db-b', row({ id: 'd2', siteId: 'b', hostname: 'X.example.com' })),
      ],
      { rows: [], siteIds: sites('a', 'b') },
    );
    expect(plan.inserts).toEqual([]);
    expect(plan.entries.map((e) => e.action)).toEqual(['conflict', 'conflict']);
  });

  it('keeps one row when the same site lists a hostname twice: active first, then newest', () => {
    const stale = row({ id: 'd1', siteId: 'a', hostname: 'a.example.com', status: 'active', updatedAt: T0 });
    const newerFailed = row({ id: 'd2', siteId: 'a', hostname: 'a.example.com', status: 'failed', updatedAt: T1 });
    const plan = planSiteDomainCopy([src('old', stale), src('new', newerFailed)], { rows: [], siteIds: sites('a') });
    expect(plan.inserts.map((r) => r.id)).toEqual(['d1']);
    expect(plan.entries).toContainEqual(expect.objectContaining({ action: 'duplicate', source: 'new', keptFrom: 'old' }));

    const newerActive = row({ id: 'd3', siteId: 'a', hostname: 'a.example.com', status: 'active', updatedAt: T1 });
    expect(planSiteDomainCopy([src('old', stale), src('new', newerActive)], { rows: [], siteIds: sites('a') }).inserts.map((r) => r.id)).toEqual(['d3']);
  });

  it('skips a row whose site is not in the default lumibase_sites', () => {
    const plan = planSiteDomainCopy([src('db-a', row({ id: 'd1', siteId: 'a', hostname: 'a.lumibase.dev' }))], { rows: [], siteIds: sites() });
    expect(plan.inserts).toEqual([]);
    expect(plan.entries[0]?.action).toBe('missing-site');
  });

  it('reports an id already used on the default database instead of colliding', () => {
    const plan = planSiteDomainCopy(
      [src('db-a', row({ id: 'd1', siteId: 'a', hostname: 'new.lumibase.dev' }))],
      { rows: [{ id: 'd1', siteId: 'c', hostname: 'c.lumibase.dev', isPrimary: false }], siteIds: sites('a') },
    );
    expect(plan.inserts).toEqual([]);
    expect(plan.entries[0]).toMatchObject({ action: 'conflict', reason: expect.stringContaining('id already used') });
  });

  it('inserts a second primary for a site as non-primary', () => {
    const plan = planSiteDomainCopy(
      [
        src('db-a', row({ id: 'd1', siteId: 'a', hostname: 'one.example.com', isPrimary: true })),
        src('db-a', row({ id: 'd2', siteId: 'b', hostname: 'two.example.com', isPrimary: true })),
      ],
      { rows: [{ id: 'd0', siteId: 'a', hostname: 'zero.example.com', isPrimary: true }], siteIds: sites('a', 'b') },
    );
    expect(plan.inserts.map((r) => [r.id, r.isPrimary])).toEqual([['d1', false], ['d2', true]]);
    expect(plan.entries[0]).toMatchObject({ action: 'insert', demotedPrimary: true });
  });

  it('is idempotent: a second run over the result finds every row present', () => {
    const rows = [
      row({ id: 'd1', siteId: 'a', hostname: 'a.lumibase.dev', isPrimary: true }),
      row({ id: 'd2', siteId: 'b', hostname: 'b.example.com' }),
    ];
    const sourcesIn = rows.map((r) => src('db', r));
    const first = planSiteDomainCopy(sourcesIn, { rows: [], siteIds: sites('a', 'b') });
    const second = planSiteDomainCopy(sourcesIn, { rows: first.inserts, siteIds: sites('a', 'b') });
    expect(second.inserts).toEqual([]);
    expect(second.entries.every((e) => e.action === 'present')).toBe(true);
  });
});

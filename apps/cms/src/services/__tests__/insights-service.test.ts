import type { Database } from '@lumibase/database';
import type { PanelQuery } from '@lumibase/contracts';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import { InsightsService, InsightsServiceError } from '../insights-service';
import type { CompiledPermission } from '../permission-service';
import type { SchemaService } from '../schema-service';

/** Build a fake DB whose item SELECT resolves to the given JSONB data rows. */
function fakeDb(dataRows: Record<string, unknown>[], seen: SQL[] = []): Database {
  const chain = {
    from: () => chain,
    where: (clause: SQL) => {
      seen.push(clause);
      return Promise.resolve(dataRows.map((data) => ({ data })));
    },
  };
  return { select: () => chain } as unknown as Database;
}

function readPerm(overrides: Partial<CompiledPermission> = {}): CompiledPermission {
  return {
    collection: 'orders',
    action: 'read',
    rule: null,
    fields: ['*'],
    presets: {},
    validation: {},
    sources: [],
    ...overrides,
  };
}

/** Permissions double: `perm` is what `canAccess(…, 'read')` grants (null = denied). */
function fakePermissions(perm: CompiledPermission | null = readPerm(), rule: SQL | undefined = undefined) {
  return {
    canAccess: vi.fn(async () => perm),
    whereFor: vi.fn(() => rule),
  };
}

/**
 * Fake DB for the materialized path: the `materialized_collections` lookup
 * (`select().from().where().limit()`) resolves `matRow`; `execute()` resolves
 * the mat table's `{ data }` rows.
 */
function fakeMatDb(matRow: { id: string } | null, dataRows: Record<string, unknown>[]): Database {
  const chain = {
    from: () => chain,
    where: () => chain,
    limit: () => Promise.resolve(matRow ? [matRow] : []),
  };
  return {
    select: () => chain,
    execute: () => Promise.resolve({ rows: dataRows.map((data) => ({ data })) }),
  } as unknown as Database;
}

/** Fake SchemaService exposing a collection + a fixed field whitelist. */
function fakeSchema(opts: { collection?: { id: string } | null; fields?: string[] }): SchemaService {
  return {
    getCollection: async () => opts.collection === undefined ? { id: 'coll_1' } : opts.collection,
    listFields: async () => (opts.fields ?? ['amount', 'category']).map((name) => ({ name })),
  } as unknown as SchemaService;
}

function svc(dataRows: Record<string, unknown>[], schemaOpts: Parameters<typeof fakeSchema>[0] = {}) {
  return new InsightsService({
    db: fakeDb(dataRows),
    siteId: 'site_1',
    schema: fakeSchema(schemaOpts),
    permissions: fakePermissions(),
  });
}

describe('InsightsService.runPanel — aggregates', () => {
  it('count returns the row count', async () => {
    const res = await svc([{ amount: 1 }, { amount: 2 }, { amount: 3 }]).runPanel({
      collection: 'orders',
      aggregate: 'count',
    } as PanelQuery);
    expect(res.data.value).toBe(3);
    expect(res.meta.rowCount).toBe(3);
  });

  it('sum adds a numeric field', async () => {
    const res = await svc([{ amount: 10 }, { amount: 5 }, { amount: 'x' }]).runPanel({
      collection: 'orders',
      aggregate: 'sum',
      field: 'amount',
    } as PanelQuery);
    expect(res.data.value).toBe(15); // non-numeric ignored
  });

  it('groupBy returns a sorted series', async () => {
    const res = await svc([
      { amount: 10, category: 'a' },
      { amount: 5, category: 'b' },
      { amount: 20, category: 'a' },
    ]).runPanel({ collection: 'orders', aggregate: 'sum', field: 'amount', groupBy: 'category' } as PanelQuery);
    expect(res.data.series).toEqual([
      { label: 'a', value: 30 },
      { label: 'b', value: 5 },
    ]);
  });

  it('applies a condition-rule filter via evaluateRule', async () => {
    const res = await svc([
      { amount: 10, category: 'a' },
      { amount: 5, category: 'b' },
    ]).runPanel({
      collection: 'orders',
      aggregate: 'count',
      filter: { category: { _eq: 'a' } },
    } as PanelQuery);
    expect(res.data.value).toBe(1);
  });
});

describe('InsightsService.runPanel — security', () => {
  it('rejects a field outside the whitelist (injection attempt)', async () => {
    await expect(
      svc([{ amount: 1 }], { fields: ['amount'] }).runPanel({
        collection: 'orders',
        aggregate: 'sum',
        field: 'id); DROP TABLE items;--',
      } as PanelQuery),
    ).rejects.toMatchObject({ code: 'INVALID_FIELD' });
  });

  it('rejects a groupBy outside the whitelist', async () => {
    await expect(
      svc([{ amount: 1 }], { fields: ['amount'] }).runPanel({
        collection: 'orders',
        aggregate: 'count',
        groupBy: 'secret_column',
      } as PanelQuery),
    ).rejects.toBeInstanceOf(InsightsServiceError);
  });

  it('rejects a filter key outside the whitelist', async () => {
    await expect(
      svc([{ amount: 1 }], { fields: ['amount'] }).runPanel({
        collection: 'orders',
        aggregate: 'count',
        filter: { _and: [{ injected_field: { _eq: 1 } }] },
      } as PanelQuery),
    ).rejects.toMatchObject({ code: 'INVALID_FIELD' });
  });

  it('404s when the collection does not exist in this site', async () => {
    await expect(
      svc([], { collection: null }).runPanel({ collection: 'ghost', aggregate: 'count' } as PanelQuery),
    ).rejects.toMatchObject({ code: 'INVALID_COLLECTION', status: 404 });
  });

  it('allows system fields (status) in filters', async () => {
    const res = await svc([
      { amount: 1, status: 'published' },
      { amount: 1, status: 'draft' },
    ]).runPanel({
      collection: 'orders',
      aggregate: 'count',
      filter: { status: { _eq: 'published' } },
    } as PanelQuery);
    expect(res.data.value).toBe(1);
  });
});

describe('InsightsService.runPanel — materialized source (Req 9)', () => {
  it('reads from the mat table and applies the same whitelist + filter + aggregate', async () => {
    const db = fakeMatDb({ id: 'mat_meta_1' }, [
      { amount: 10, category: 'a' },
      { amount: 5, category: 'b' },
      { amount: 20, category: 'a' },
    ]);
    const service = new InsightsService({ db, siteId: 'site_1', schema: fakeSchema({}), permissions: fakePermissions() });
    const res = await service.runPanel(
      { collection: 'orders', aggregate: 'sum', field: 'amount', groupBy: 'category' } as PanelQuery,
      undefined,
      { source: 'materialized' },
    );
    expect(res.data.series).toEqual([
      { label: 'a', value: 30 },
      { label: 'b', value: 5 },
    ]);
  });

  it('still enforces the field whitelist on the materialized path', async () => {
    const db = fakeMatDb({ id: 'mat_meta_1' }, [{ amount: 1 }]);
    const service = new InsightsService({ db, siteId: 'site_1', schema: fakeSchema({ fields: ['amount'] }), permissions: fakePermissions() });
    await expect(
      service.runPanel(
        { collection: 'orders', aggregate: 'sum', field: 'secret' } as PanelQuery,
        undefined,
        { source: 'materialized' },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_FIELD' });
  });

  it('404s when the collection has no materialized projection', async () => {
    const db = fakeMatDb(null, []);
    const service = new InsightsService({ db, siteId: 'site_1', schema: fakeSchema({}), permissions: fakePermissions() });
    await expect(
      service.runPanel({ collection: 'orders', aggregate: 'count' } as PanelQuery, undefined, { source: 'materialized' }),
    ).rejects.toMatchObject({ code: 'NO_MATERIALIZED_SOURCE', status: 404 });
  });
});

/**
 * A panel query is a read of the collection: it returns only what the caller
 * could read through `/items` (no `read` → 403; the row rule narrows the rows;
 * a field outside the permission's field list cannot be grouped, aggregated,
 * filtered or date-ranged on).
 */
describe('InsightsService.runPanel — caller permissions', () => {
  const secrets = [{ ssn: '123-45-6789', amount: 1 }];

  function withPerms(permissions: ReturnType<typeof fakePermissions>, seen: SQL[] = [], fields = ['ssn', 'amount']) {
    return new InsightsService({ db: fakeDb(secrets, seen), siteId: 'site_1', schema: fakeSchema({ fields }), permissions });
  }

  it('refuses a caller without read on the collection, before any row is loaded', async () => {
    const seen: SQL[] = [];
    const permissions = fakePermissions(null);
    await expect(
      withPerms(permissions, seen).runPanel({ collection: 'customers', aggregate: 'count', groupBy: 'ssn' } as PanelQuery),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(permissions.canAccess).toHaveBeenCalledWith('customers', 'read');
    expect(seen).toHaveLength(0);
  });

  it.each([
    ['groupBy', { aggregate: 'count', groupBy: 'ssn' }],
    ['field', { aggregate: 'max', field: 'ssn' }],
    ['filter', { aggregate: 'count', filter: { ssn: { _starts_with: '123' } } }],
    ['dateRange', { aggregate: 'count', dateRange: { field: 'ssn', preset: 'last_7_days' } }],
  ])('refuses a field the permission hides, named by %s', async (_label, query) => {
    const permissions = fakePermissions(readPerm({ fields: ['*', '-ssn'] }));
    await expect(
      withPerms(permissions).runPanel({ collection: 'customers', ...query } as PanelQuery),
    ).rejects.toMatchObject({ code: 'INVALID_FIELD' });
  });

  it('still aggregates the fields the permission exposes', async () => {
    const res = await withPerms(fakePermissions(readPerm({ fields: ['amount'] }))).runPanel({
      collection: 'customers',
      aggregate: 'sum',
      field: 'amount',
    } as PanelQuery);
    expect(res.data.value).toBe(1);
  });

  it('narrows the rows with the same row rule as /items', async () => {
    const seen: SQL[] = [];
    const perm = readPerm({ rule: { user_created: { _eq: '$CURRENT_USER' } } });
    const permissions = fakePermissions(perm, sql`ROW_RULE_SENTINEL`);
    await withPerms(permissions, seen).runPanel({ collection: 'customers', aggregate: 'count' } as PanelQuery);
    expect(permissions.whereFor).toHaveBeenCalledWith(perm);
    expect(new PgDialect().sqlToQuery(seen[0]!).sql).toContain('ROW_RULE_SENTINEL');
  });

  it('reads the item store, not the whole projection, when the caller is limited to some rows', async () => {
    const seen: SQL[] = [];
    const db = fakeDb([{ amount: 2 }], seen) as Database & { execute?: unknown };
    db.execute = vi.fn();
    const permissions = fakePermissions(readPerm({ rule: { status: { _eq: 'published' } } }), sql`ROW_RULE_SENTINEL`);
    const service = new InsightsService({ db, siteId: 'site_1', schema: fakeSchema({}), permissions });
    const res = await service.runPanel({ collection: 'orders', aggregate: 'count' } as PanelQuery, undefined, {
      source: 'materialized',
    });
    expect(res.data.value).toBe(1);
    expect(db.execute).not.toHaveBeenCalled();
    expect(new PgDialect().sqlToQuery(seen[0]!).sql).toContain('ROW_RULE_SENTINEL');
  });
});

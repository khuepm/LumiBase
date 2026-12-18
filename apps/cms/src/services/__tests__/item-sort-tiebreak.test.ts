import { PgDialect } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { buildSort } from '../item-service';

/**
 * Sort tie-breaker (#1256 TB02 / AC02): every ORDER BY ends in the unique id,
 * so rows with equal sort values keep one order across offset pages.
 */
const dialect = new PgDialect();
const text = (sort?: string[]) =>
  buildSort(sort).map((s) => dialect.sqlToQuery(sql`${s}`).sql);

describe('buildSort tie-breaker', () => {
  it('appends the id to a field sort', () => {
    const order = text(['-priority']);
    expect(order).toHaveLength(2);
    expect(order[1]).toMatch(/"id" asc$/);
  });

  it('appends it to the default order and to a multi-field sort', () => {
    const fallback = text();
    expect(fallback[0]).toMatch(/"updated_at" desc$/);
    expect(fallback[1]).toMatch(/"id" asc$/);
    expect(text(['status', '-updated_at'])).toHaveLength(3);
  });

  it('does not repeat the id when the caller already sorts by it', () => {
    expect(text(['-id'])).toHaveLength(1);
    expect(text(['status', 'id'])).toHaveLength(2);
  });

  it('breaks sort ties by creation, like the manual order and the reorder service', () => {
    const order = text(['sort']);
    expect(order).toHaveLength(3);
    expect(order[0]).toMatch(/"sort" asc$/);
    expect(order[1]).toMatch(/"created_at" asc$/);
    expect(order[2]).toMatch(/"id" asc$/);
  });
});

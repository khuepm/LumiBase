import { PgDialect } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { activityOrder } from '../activity';

const dialect = new PgDialect();
const render = (sort: string | undefined) =>
  dialect.sqlToQuery(sql.join(activityOrder(sort), sql`, `)).sql;

describe('activity log sort (#1256 TB08)', () => {
  it('defaults to newest first with an id tie-breaker', () => {
    expect(render(undefined)).toBe('"lumibase_activity"."created_at" desc, "lumibase_activity"."id" desc');
  });

  it('sorts by created_at both ways', () => {
    expect(render('created_at')).toBe('"lumibase_activity"."created_at" asc, "lumibase_activity"."id" asc');
    expect(render('-created_at')).toBe('"lumibase_activity"."created_at" desc, "lumibase_activity"."id" desc');
  });

  it('breaks ties on another column by newest entry, then id', () => {
    expect(render('-action')).toBe(
      '"lumibase_activity"."action" desc, "lumibase_activity"."created_at" desc, "lumibase_activity"."id" desc',
    );
    expect(render('user_id')).toMatch(/^"lumibase_activity"."user_id" asc, /);
  });

  it('ignores columns outside the list, including prototype keys', () => {
    for (const bad of ['payload', 'user_agent', '__proto__', 'constructor', '-toString', 'action;drop']) {
      expect(render(bad)).toBe('"lumibase_activity"."created_at" desc, "lumibase_activity"."id" desc');
    }
  });
});

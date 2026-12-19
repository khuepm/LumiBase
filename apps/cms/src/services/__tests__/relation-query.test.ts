import { PgDialect } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { buildFilter, buildSort } from '../item-service';
import { relationHop, type RelationHops } from '../relation-query';

/** SQL shape of one m2o hop (#1256 TB07). */
const dialect = new PgDialect();
const render = (q: ReturnType<typeof sql>) => dialect.sqlToQuery(q);

const hops: RelationHops = new Map([
  [
    'author',
    {
      base: 'author',
      siteId: 'site-1',
      relatedCollectionId: 'col_people',
      types: new Map([['age', 'integer'], ['name', 'string']]),
      scope: (t) => sql`${t.data}->>'team' <> 'secret'`,
    },
  ],
]);

describe('relation hops', () => {
  it('splits a key on a relation base only', () => {
    expect(relationHop('author.name', hops)?.rest).toBe('name');
    expect(relationHop('author.address.city', hops)?.rest).toBe('address.city');
    expect(relationHop('meta.tag', hops)).toBeNull();
    expect(relationHop('author', hops)).toBeNull();
    expect(relationHop('author.name', undefined)).toBeNull();
  });

  it('filters through an IN subquery on the related collection, with its row rule', () => {
    const q = render(buildFilter({ 'author.age': { _gt: 10 } }, new Map(), undefined, 0, hops)!);
    expect(q.sql).toContain('"lumibase_items"."data"->>$1 in (select "lumibase_items"."id" from "lumibase_items" where');
    expect(q.sql).toContain(`"lumibase_items"."data"->>'team' <> 'secret'`);
    // Typed by the related schema: `age` is numeric there.
    expect(q.sql).toContain('::numeric');
    expect(q.params).toEqual(expect.arrayContaining(['author', 'site-1', 'col_people']));
  });

  it('keeps one hop: the inner filter does not cross another relation', () => {
    const q = render(buildFilter({ 'author.author.name': { _eq: 'x' } }, new Map(), undefined, 0, hops)!);
    // `author.name` inside the related item is a JSON path there, not a second hop.
    expect(q.sql.match(/in \(select/g)).toHaveLength(1);
    expect(q.sql).toContain('#>>');
  });

  it('sorts by a correlated subquery on an alias, the row rule on the alias', () => {
    const [first, tie] = buildSort(['-author.age'], new Map(), hops).map((s) => render(sql`${s}`).sql);
    expect(first).toContain('from "lumibase_items" "lb_related" where');
    expect(first).toContain('"lb_related"."id" = "lumibase_items"."data"->>');
    expect(first).toContain(`"lb_related"."data"->>'team' <> 'secret'`);
    expect(first).toMatch(/limit 1\) desc$/);
    expect(tie).toMatch(/"id" asc$/);
  });

  it('leaves dotted keys JSON paths without hops', () => {
    expect(render(buildFilter({ 'author.name': { _eq: 'x' } })!).sql).not.toContain('in (select');
  });
});

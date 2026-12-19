import { and, eq, getTableName, isNull, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { items } from '@lumibase/database';
import type { ItemsTable } from './permission-dsl';

/**
 * Sort and filter through one many-to-one relation (epic #1256, TB07).
 *
 * A key `author.name` on a collection whose `author` field is the foreign key
 * of an m2o relation compares the related item's `name`. Exactly one hop: the
 * rest of the key is read inside the related item (a field, a structural
 * column or a JSON path), never through a second relation.
 *
 * The related collection is read like any list of it would be: only live rows
 * of this site, under the caller's `read` row rule for that collection and the
 * request's publication cohort. Field access is checked before any query runs
 * (`ItemService.list`), so a sort or filter cannot reveal a value the caller
 * could not read through the related collection itself.
 */

export interface RelationHopTarget {
  /** The m2o foreign-key field on the listed collection. */
  base: string;
  siteId: string;
  relatedCollectionId: string;
  /** Field name → schema type of the related collection (cast rule). */
  types: ReadonlyMap<string, string>;
  /** Row rule + publication cohort of the related collection, over table `t`. */
  scope: (t: ItemsTable) => SQL | undefined;
}

/** Relation hops by base field, for the keys of one list request. */
export type RelationHops = ReadonlyMap<string, RelationHopTarget>;

/** `author.name` → the hop and the key inside the related item; null when `key` is no relation path. */
export function relationHop(key: string, hops: RelationHops | undefined): { hop: RelationHopTarget; rest: string } | null {
  if (!hops) return null;
  const dot = key.indexOf('.');
  if (dot <= 0) return null;
  const hop = hops.get(key.slice(0, dot));
  const rest = key.slice(dot + 1);
  return hop && rest ? { hop, rest } : null;
}

/** Live rows of the related collection in this site, under its row rule and cohort. */
export function relatedRows(hop: RelationHopTarget, t: ItemsTable): SQL | undefined {
  return and(
    eq(t.siteId, hop.siteId),
    eq(t.collectionId, hop.relatedCollectionId),
    isNull(t.deletedAt),
    hop.scope(t),
  );
}

/**
 * Filter clause: the item's foreign key is the id of a related item that
 * matches `inner`. A non-correlated `IN (subquery)` over the items table
 * itself, so `inner` and the row rule are the same SQL a list of the related
 * collection would run. Items without a related item (or whose related item
 * the caller cannot see) never match.
 */
export function relationFilterClause(hop: RelationHopTarget, inner: SQL): SQL {
  return sql`${items.data}->>${hop.base} in (select ${items.id} from ${items} where ${and(relatedRows(hop, items), inner)})`;
}

// Typed as the items table: an alias has the same columns and renders them
// qualified by its own name (`"lb_related"."data"`).
const RELATED_NAME = 'lb_related';
const RELATED = alias(items, RELATED_NAME) as unknown as ItemsTable;

/**
 * Sort expression: the related item's value, as a correlated scalar subquery
 * on an alias of the items table (NULL when there is none or it is hidden).
 * `expr` builds the value from the alias. A self-contained fallback for
 * `buildSort` callers; `ItemService.list` joins the values instead
 * (`relatedSortValues` — about 20× faster on 100k rows, see the TB07 PR).
 */
export function relationSortExpression(hop: RelationHopTarget, expr: (t: ItemsTable) => SQL): SQL {
  return sql`(select ${expr(RELATED)} from ${sql.identifier(getTableName(items))} ${sql.identifier(RELATED_NAME)} where ${and(
    relatedRows(hop, RELATED),
    sql`${RELATED.id} = ${items.data}->>${hop.base}`,
  )} limit 1)`;
}

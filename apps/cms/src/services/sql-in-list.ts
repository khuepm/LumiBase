import { sql, type SQL } from 'drizzle-orm';

/**
 * `expr IN (…)` / `expr NOT IN (…)` with one bound parameter per value.
 *
 * `= any(${array})` does not work here: the driver binds a JS array as a
 * parenthesised list (`any(($1, $2))`, SQLSTATE 42809) and a one-element array
 * as a scalar (`any(($1))`, 22P02), so every `_in` filter or row rule failed on
 * PostgreSQL. An empty list matches nothing (`_in`) or everything (`_nin`),
 * as `= any('{}')` / `<> all('{}')` would.
 */
export function sqlInList(expr: SQL, values: readonly unknown[], negate: boolean): SQL {
  if (values.length === 0) return negate ? sql`true` : sql`false`;
  const list = sql.join(values.map((v) => sql`${v}`), sql`, `);
  return negate ? sql`${expr} not in (${list})` : sql`${expr} in (${list})`;
}

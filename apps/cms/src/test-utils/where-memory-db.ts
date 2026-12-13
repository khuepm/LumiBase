import { getTableColumns, getTableName, is, SQL, type Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import type { Database } from '@lumibase/database';

/**
 * In-memory Drizzle fake that EVALUATES `where` clauses.
 *
 * The other route fakes answer by table and ignore the predicate, which hides
 * exactly the bug class tenancy tests look for: a query missing its `site_id`
 * condition returns the same rows either way. Here each condition is compiled
 * by the real Postgres dialect and applied to the stored rows.
 *
 * Supports conjunctions of `=`, `<>`, `in`, `not in`, `is null`, plus the
 * e-mail lookup of `userEmailCondition`. Anything else throws, so a new query
 * shape fails loudly instead of matching everything.
 */

export type MemoryRow = Record<string, unknown>;

const dialect = new PgDialect();

/** Row property holding `table.column` (Drizzle keys rows by property name). */
function propertyOf(table: Table, column: string): string {
  const entry = Object.entries(getTableColumns(table)).find(([, c]) => c.name === column);
  if (!entry) throw new Error(`where-memory-db: no column ${column} on ${getTableName(table)}`);
  return entry[0];
}

function stripParens(text: string): string {
  return text.startsWith('(') && text.endsWith(')') ? text.slice(1, -1) : text;
}

function matches(table: Table, row: MemoryRow, where: SQL | undefined): boolean {
  if (!where) return true;
  const query = dialect.sqlToQuery(where);
  const param = (token: string): unknown => query.params[Number(token.slice(1)) - 1];

  // `userEmailCondition`: identity pool (#1202), then the canonical match, or
  // lower(email) for legacy rows. Params: [poolId, canonical, lower(email)].
  if (query.sql.includes('"email_canonical" is null')) {
    return (row.poolId ?? '__default__') === query.params[0]
      && String(row.email).toLowerCase() === query.params[1];
  }

  return stripParens(query.sql)
    .split(' and ')
    .every((clause) => {
      const m = /^"[^"]+"\."([^"]+)" (=|<>|in|not in|is null)(?: (.+))?$/.exec(clause);
      if (!m) throw new Error(`where-memory-db: unsupported condition: ${clause}`);
      const value = row[propertyOf(table, m[1]!)] ?? null;
      const rhs = m[3] ?? '';
      const list = (): unknown[] => stripParens(rhs).split(', ').map(param);
      switch (m[2]) {
        case '=':
          return value !== null && value === param(rhs);
        case '<>':
          return value !== null && value !== param(rhs);
        case 'in':
          return list().includes(value);
        case 'not in':
          return !list().includes(value);
        default:
          return value === null;
      }
    });
}

/**
 * Rows without `pool_id` get the column default, as Postgres would: every
 * account (and identity) written without a pool is in the default pool (#1202).
 */
function withPoolDefault(table: Table, row: MemoryRow): MemoryRow {
  const pool = getTableColumns(table).poolId;
  if (pool && row.poolId === undefined) row.poolId = (pool as { default?: unknown }).default;
  return row;
}

export class WhereMemoryDb {
  private readonly tables = new Map<string, MemoryRow[]>();

  rows(table: Table): MemoryRow[] {
    const name = getTableName(table);
    const existing = this.tables.get(name);
    if (existing) return existing;
    const created: MemoryRow[] = [];
    this.tables.set(name, created);
    return created;
  }

  seed(table: Table, ...rows: MemoryRow[]): void {
    this.rows(table).push(...rows.map((row) => withPoolDefault(table, row)));
  }

  private project(table: Table, row: MemoryRow, fields?: Record<string, unknown>): MemoryRow {
    if (!fields) return { ...row };
    return Object.fromEntries(
      Object.entries(fields).map(([key, field]) => [
        key,
        is(field, SQL) ? null : (row[propertyOf(table, (field as { name: string }).name)] ?? null),
      ]),
    );
  }

  asDatabase(): Database {
    const select = (fields?: Record<string, unknown>) => ({
      from: (table: Table) => {
        let where: SQL | undefined;
        let max = Infinity;
        const run = (): MemoryRow[] =>
          this.rows(table)
            .filter((row) => matches(table, row, where))
            .slice(0, max)
            .map((row) => this.project(table, row, fields));
        const chain = {
          where: (condition?: SQL) => ((where = condition), chain),
          limit: (n: number) => ((max = n), chain),
          then: (ok: (rows: MemoryRow[]) => unknown, fail?: (err: unknown) => unknown) =>
            Promise.resolve().then(run).then(ok, fail),
        };
        return chain;
      },
    });

    const update = (table: Table) => ({
      set: (patch: MemoryRow) => ({
        where: (condition?: SQL) => {
          const hit = this.rows(table).filter((row) => matches(table, row, condition));
          for (const row of hit) {
            for (const [key, value] of Object.entries(patch)) {
              // The only SQL expression these writes use is `column + 1`.
              row[key] = is(value, SQL) ? Number(row[key] ?? 0) + 1 : value;
            }
          }
          return Object.assign(Promise.resolve(), {
            returning: (fields?: Record<string, unknown>) =>
              Promise.resolve(hit.map((row) => this.project(table, row, fields))),
          });
        },
      }),
    });

    const insert = (table: Table) => ({
      values: (row: MemoryRow) => {
        this.seed(table, { ...row });
        return Promise.resolve();
      },
    });

    return { select, update, insert } as unknown as Database;
  }
}

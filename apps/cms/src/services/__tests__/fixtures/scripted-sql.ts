import { schema, type Database } from '@lumibase/database';
import type { DatabaseHandle } from '@lumibase/contracts/platform';
import { drizzle } from 'drizzle-orm/postgres-js';

/**
 * A scripted stand-in for a postgres.js client (#1110 site-scope tests).
 *
 * Every statement drizzle sends is logged with the database it went to, and
 * answered by `respond(text, params)` — array rows, in the order of the
 * statement's selected fields, as postgres.js `.values()` returns them. Nothing
 * connects; the SQL text is the real text drizzle renders.
 */
export interface ScriptedStatement {
  database: string;
  text: string;
  params: unknown[];
}

export type Responder = (text: string, params: unknown[]) => unknown[][];

function client(log: ScriptedStatement[], database: string, respond: Responder): unknown {
  const run = (text: string, params: unknown[] = []) => {
    log.push({ database, text, params });
    const rows = respond(text, params);
    return Object.assign(Promise.resolve(rows as unknown[]), { values: () => Promise.resolve(rows as unknown[]) });
  };
  const make = (): unknown => {
    const tagged = (strings: unknown, ...values: unknown[]) =>
      Array.isArray(strings) ? run(strings.join('?'), values) : undefined;
    return Object.assign(tagged, {
      options: { parsers: {}, serializers: {} },
      unsafe: run,
      begin: async (a: unknown, b?: unknown) => {
        const cb = (typeof a === 'function' ? a : b) as (tx: unknown) => unknown;
        log.push({ database, text: 'BEGIN', params: [] });
        const tx = make() as { savepoint?: unknown };
        tx.savepoint = async (inner: (sp: unknown) => unknown) => inner(make());
        return cb(tx);
      },
    });
  };
  return make();
}

export interface ScriptedDatabase extends DatabaseHandle {
  name: string;
  client: unknown;
  db: Database;
}

/** One scripted database: usable directly as a drizzle db, or as a resolver handle. */
export function scriptedDatabase(log: ScriptedStatement[], name: string, respond: Responder = () => []): ScriptedDatabase {
  const c = client(log, name, respond);
  return {
    name,
    client: c,
    db: drizzle(c as never, { schema }) as unknown as Database,
    getConnection: () => c,
    getSystemConnection: () => c,
    hasSystemConnection: () => true,
  };
}

export const sentTo = (log: ScriptedStatement[], database: string) => log.filter((s) => s.database === database);

function placeholders(list: string, params: unknown[]): unknown[] {
  return [...list.matchAll(/\$(\d+)/g)].map((m) => params[Number(m[1]) - 1]);
}

/**
 * What Postgres would keep of `rows` under the site-scope term of `text`, if
 * any: `"<table>"."site_id" in (…)`, `not in (…)`, or the `false` of an empty
 * include. A minimal evaluator for exactly the term `siteScopeWhere` emits, so
 * a test can assert behaviour (which sites were acted on) rather than text.
 */
export function applyScopeTerm<T>(
  text: string,
  params: unknown[],
  table: string,
  rows: T[],
  siteIdOf: (row: T) => string,
): T[] {
  const col = `"${table}"."site_id"`;
  const notIn = text.match(new RegExp(`${escape(col)} not in \\(([^)]*)\\)`));
  if (notIn) {
    const out = new Set(placeholders(notIn[1]!, params));
    return rows.filter((r) => !out.has(siteIdOf(r)));
  }
  const inList = text.match(new RegExp(`${escape(col)} in \\(([^)]*)\\)`));
  if (inList) {
    const keep = new Set(placeholders(inList[1]!, params));
    return rows.filter((r) => keep.has(siteIdOf(r)));
  }
  if (/ and false\b/.test(text)) return [];
  return rows;
}

function escape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\"]/g, '\\$&');
}

/** Whether `text` carries a site-scope term on `table` at all. */
export function hasScopeTerm(text: string, table: string): boolean {
  return new RegExp(`"${table}"\\."site_id" (not )?in \\(`).test(text) || / and false\b/.test(text);
}

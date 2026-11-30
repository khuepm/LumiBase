/**
 * Guarded postgres.js client: runs a guard as the first statement of every
 * transaction, on the transaction's own connection.
 *
 * Used by the CMS when a database resolver asks for fencing: before any read
 * or write reaches a target, the target gets the chance to refuse it (for
 * example because the tenant has moved). The guard must run inside the same
 * transaction as the work so that a lock it takes is held until commit.
 *
 * `createGuardedSql(inner, guard)` returns a client drizzle can use in place
 * of `inner`:
 *
 *  - a single statement (tagged template, `unsafe`) runs as
 *    `BEGIN; <guard>; <statement>; COMMIT` on one connection, with the guard
 *    told whether the statement reads or writes;
 *  - `begin(cb)` runs the guard (as a write) before `cb`;
 *  - every API that would run SQL outside such a transaction (`reserve`,
 *    `listen`, `notify`, `subscribe`, `file`, top-level `savepoint`, cursors
 *    and streams) throws instead.
 *
 * `inner` may itself be a site-scoped client (`createSiteScopedSql`); its
 * `begin` sets the scope and then calls back here, so the order inside the
 * transaction is: scope, guard, statement. Markers of the inner client (site
 * scope) stay readable through this one.
 *
 * Read/write classification is by statement text: a statement that starts
 * with `SELECT` and takes no row lock is a read, anything else (including
 * `WITH`, whose CTEs may modify data) is a write. A `SELECT` that calls a
 * function with side effects is therefore classified as a read.
 *
 * Worker-safe: `postgres` is imported as a type only.
 */
import type postgres from 'postgres';
import { ScopedQuery } from './scoped-sql';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnySql = postgres.Sql<any>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyTx = postgres.TransactionSql<any>;

export type GuardedAccess = 'read' | 'write';

/** Called with the transaction handle before the transaction's first statement. */
export type StatementGuard = (tx: unknown, access: GuardedAccess) => Promise<void>;

export const GUARDED_SQL: unique symbol = Symbol.for('lumibase.guardedSql');

const UNSUPPORTED_CLIENT_MEMBERS = new Set(['reserve', 'listen', 'notify', 'subscribe', 'savepoint', 'file']);

function unsupported(name: string): never {
  throw new Error(
    `GUARDED_SQL_UNSUPPORTED: ${name} is not available on a guarded client; ` +
      'it would run SQL outside the guarded transaction.',
  );
}

const LEADING_NOISE = /^(?:\s+|--[^\n]*\n|\/\*[\s\S]*?\*\/)*/;
const ROW_LOCK = /\bfor\s+(?:update|no\s+key\s+update|share|key\s+share)\b/i;

/** `read` for a plain `SELECT`, `write` for everything else. */
export function classifyStatement(text: string): GuardedAccess {
  const body = text.replace(LEADING_NOISE, '');
  if (/^select\b/i.test(body) && !ROW_LOCK.test(body)) return 'read';
  return 'write';
}

function runGuarded<T>(
  inner: AnySql,
  guard: StatementGuard,
  access: GuardedAccess,
  run: (tx: AnyTx) => PromiseLike<T>,
): Promise<T> {
  // Boxed for the same reason as in scoped-sql: keep RowList `.count`.
  return (
    inner.begin(async (tx) => {
      await guard(tx, access);
      const r = await run(tx);
      return { r };
    }) as unknown as Promise<{ r: T }>
  ).then((box) => box.r);
}

/** Wrap `inner` so every statement and transaction calls `guard` first. */
export function createGuardedSql<S extends AnySql>(inner: S, guard: StatementGuard): S {
  if (typeof guard !== 'function') throw new TypeError('createGuardedSql: guard must be a function');

  const unsafe = (query: string, params?: unknown[], options?: unknown) =>
    new ScopedQuery((mode) =>
      runGuarded(inner, guard, classifyStatement(query), (tx) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const q = (tx.unsafe as any)(query, params, options);
        return mode === 'values' ? q.values() : q;
      }),
    );

  const begin = (optionsOrCb: unknown, maybeCb?: unknown) => {
    const hasOptions = typeof optionsOrCb !== 'function';
    const cb = (hasOptions ? maybeCb : optionsOrCb) as (tx: AnyTx) => unknown;
    if (typeof cb !== 'function') throw new TypeError('begin: a callback is required');
    const guarded = async (tx: AnyTx) => {
      await guard(tx, 'write');
      const x = cb(tx);
      return Array.isArray(x) ? Promise.all(x) : x;
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const b = inner.begin as any;
    return hasOptions ? b(optionsOrCb, guarded) : b(guarded);
  };

  const target = function guardedSql() {} as unknown as S;

  return new Proxy(target, {
    apply(_t, _this, args: unknown[]) {
      const [first, ...rest] = args;
      if (Array.isArray(first) && Array.isArray((first as { raw?: unknown }).raw)) {
        const text = (first as readonly string[]).join('$');
        return new ScopedQuery((mode) =>
          runGuarded(inner, guard, classifyStatement(text), (tx) => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const q = (tx as any)(first, ...rest);
            return mode === 'values' ? q.values() : q;
          }),
        );
      }
      // Fragment helpers (`sql('identifier')`) run nothing.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (inner as any)(...args);
    },
    get(_t, prop) {
      if (prop === GUARDED_SQL) return true;
      if (prop === 'unsafe') return unsafe;
      if (prop === 'begin') return begin;
      if (typeof prop === 'string' && UNSUPPORTED_CLIENT_MEMBERS.has(prop)) {
        return () => unsupported(`sql.${prop}()`);
      }
      return Reflect.get(inner, prop);
    },
    set(_t, prop, value) {
      return Reflect.set(inner, prop, value);
    },
    has(_t, prop) {
      return prop === GUARDED_SQL || Reflect.has(inner, prop);
    },
  });
}

/** True when `x` is a client returned by `createGuardedSql`. */
export function isGuardedSql(x: unknown): boolean {
  return (
    (typeof x === 'function' || (typeof x === 'object' && x !== null)) &&
    (x as Record<symbol, unknown>)[GUARDED_SQL] === true
  );
}

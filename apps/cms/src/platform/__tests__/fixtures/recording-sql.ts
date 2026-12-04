import type { DatabaseHandle } from '@lumibase/contracts/platform';

/**
 * Instrumented stand-ins for postgres.js clients. Nothing connects: every
 * statement drizzle (or the site-scoped client) would send is appended to a
 * shared log with the name of the database it was sent to, and answers with no
 * rows. That is enough to prove WHERE a statement went; it proves nothing
 * about what a real Postgres would do with it.
 */
export interface Statement {
  database: string;
  role: 'app' | 'system';
  text: string;
  params: unknown[];
}

export interface RecordingDatabase extends DatabaseHandle {
  name: string;
  app: unknown;
  system: unknown;
  /** How often a connection was asked for (before any statement). */
  connectionRequests: number;
}

/**
 * Optional canned answers: rows as value arrays (what drizzle reads through
 * `.values()`), by statement text. Unanswered statements get no rows.
 */
export type Answer = (text: string) => unknown[][] | undefined;

function client(log: Statement[], database: string, role: 'app' | 'system', answer?: Answer): unknown {
  const run = (text: string, params: unknown[] = []) => {
    log.push({ database, role, text, params });
    const rows = answer?.(text) ?? [];
    return Object.assign(Promise.resolve(rows as unknown[]), { values: () => Promise.resolve(rows as unknown[]) });
  };
  const make = (): unknown => {
    const tagged = (strings: unknown, ...values: unknown[]) =>
      Array.isArray(strings) ? run(strings.join('?'), values) : undefined;
    return Object.assign(tagged, {
      label: `${database}:${role}`,
      options: { parsers: {}, serializers: {} },
      unsafe: run,
      begin: async (a: unknown, b?: unknown) => {
        const cb = (typeof a === 'function' ? a : b) as (tx: unknown) => unknown;
        log.push({ database, role, text: 'BEGIN', params: [] });
        const tx = make() as { savepoint?: unknown };
        tx.savepoint = async (inner: (sp: unknown) => unknown) => inner(make());
        return cb(tx);
      },
    });
  };
  return make();
}

/** One fake database with an app and (optionally) a dedicated system client. */
export function recordingDatabase(
  log: Statement[],
  name: string,
  opts: { system?: boolean; answer?: Answer } = {},
): RecordingDatabase {
  const app = client(log, name, 'app', opts.answer);
  const system = opts.system ? client(log, name, 'system', opts.answer) : app;
  const db: RecordingDatabase = {
    name,
    app,
    system,
    connectionRequests: 0,
    getConnection: () => {
      db.connectionRequests += 1;
      return app;
    },
    getSystemConnection: () => {
      db.connectionRequests += 1;
      return system;
    },
    hasSystemConnection: () => Boolean(opts.system),
  };
  return db;
}

export const statementsOn = (log: Statement[], database: string) => log.filter((s) => s.database === database);

/** Sites named by the `app.site_id` scope statements sent to `database`. */
export function scopedSitesOn(log: Statement[], database: string): string[] {
  return statementsOn(log, database)
    .filter((s) => s.text.includes("set_config('app.site_id'"))
    .map((s) => String(s.params[0]));
}

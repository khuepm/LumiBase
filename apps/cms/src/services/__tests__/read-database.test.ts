import { describe, expect, it } from 'vitest';
import { drizzle } from 'drizzle-orm/postgres-js';
import { items, schema, type Database } from '@lumibase/database';
import { createSiteScopedSql, scopedSiteIdOf } from '@lumibase/runtime';
import { dbClientOf } from '../../middleware/db';
import { ReadReplicaWriteError, toReadDatabase, type ReadDatabase } from '../read-database';

/** A client that records statements; nothing connects. */
function recordingSql() {
  const statements: string[] = [];
  const query = (text: string) => {
    statements.push(text);
    return Object.assign(Promise.resolve([]), { values: () => Promise.resolve([]) });
  };
  const sql = Object.assign(() => Promise.resolve([]), {
    options: { parsers: {}, serializers: {} },
    unsafe: query,
    begin: async () => {
      statements.push('begin');
    },
  });
  return { sql, statements };
}

// A worker, sweep or write service: takes the write-capable database.
const worker = (_db: Database) => undefined;

describe('ReadDatabase (#930)', () => {
  it('runs a select on the replica client', async () => {
    const { sql, statements } = recordingSql();
    const readDb = toReadDatabase(drizzle(sql as never, { schema }) as unknown as Database);
    await readDb.select({ id: items.id }).from(items);
    expect(statements).toEqual([expect.stringMatching(/^select /)]);
  });

  it('refuses every other member with a clear error, before any statement is sent', () => {
    const { sql, statements } = recordingSql();
    const readDb = toReadDatabase(drizzle(sql as never, { schema }) as unknown as Database) as unknown as Database;
    const attempts: Array<() => unknown> = [
      () => readDb.insert(items).values({} as never),
      () => readDb.update(items).set({ status: 'x' }),
      () => readDb.delete(items),
      () => readDb.transaction(async () => undefined),
      () => readDb.execute('select 1' as never),
    ];
    for (const attempt of attempts) {
      expect(attempt).toThrow(ReadReplicaWriteError);
      expect(attempt).toThrow(/read replica connection/);
    }
    expect(statements).toEqual([]);
  });

  it('keeps the site scope visible to withRls', () => {
    const scopedSql = createSiteScopedSql(recordingSql().sql as never, 'site-a');
    const readDb = toReadDatabase(drizzle(scopedSql, { schema }) as unknown as Database);
    expect(scopedSiteIdOf(dbClientOf(readDb))).toBe('site-a');
  });

  it('is not assignable to the Database that workers take (checked by tsc)', () => {
    const compileOnly = (readDb: ReadDatabase, db: Database) => {
      // @ts-expect-error a read replica must not reach code that may write
      worker(readDb);
      // @ts-expect-error the primary is not a replica: only toReadDatabase() makes one
      const notAReplica: ReadDatabase = db;
      return notAReplica;
    };
    expect(compileOnly).toBeTypeOf('function');
  });
});

import { describe, expect, it } from 'vitest';
import { classifyStatement, createGuardedSql, isGuardedSql, type GuardedAccess } from '../guarded-sql';
import { createSiteScopedSql, isSiteScopedSql, scopedSiteIdOf } from '../scoped-sql';

/** Minimal fake postgres.js client: records statements with their transaction id. */
function makeFakeSql() {
  const events: string[] = [];
  let txSeq = 0;
  const lazy = (record: () => string) => {
    let p: Promise<unknown> | undefined;
    const run = () => (p ??= Promise.resolve().then(() => {
      events.push(record());
      const rows = [{ id: 'r1' }] as unknown[] & { count: number };
      rows.count = 1;
      return rows;
    }));
    const q = {
      values: () => q,
      then: (a?: (v: unknown) => unknown, b?: (e: unknown) => unknown) => run().then(a, b),
    };
    return q;
  };
  const makeTx = (id: number) => {
    const tx = ((strings: TemplateStringsArray) => lazy(() => `${id}:${strings.join('?')}`)) as unknown as Record<string, unknown>;
    tx.unsafe = (text: string) => lazy(() => `${id}:${text}`);
    return tx;
  };
  const base = ((strings: TemplateStringsArray) => lazy(() => `pool:${strings.join('?')}`)) as unknown as Record<string, unknown>;
  base.unsafe = () => {
    throw new Error('unguarded unsafe must not be called');
  };
  base.begin = async (a: unknown, b?: unknown) => {
    const cb = (typeof a === 'function' ? a : b) as (tx: unknown) => unknown;
    const id = ++txSeq;
    events.push(`${id}:BEGIN`);
    try {
      const r = await cb(makeTx(id));
      events.push(`${id}:COMMIT`);
      return r;
    } catch (e) {
      events.push(`${id}:ROLLBACK`);
      throw e;
    }
  };
  base.reserve = async () => ({});
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { base: base as any, events };
}

function recordingGuard(events: string[], fail?: Error) {
  const calls: GuardedAccess[] = [];
  const guard = async (tx: unknown, access: GuardedAccess) => {
    calls.push(access);
    await (tx as (s: TemplateStringsArray) => PromiseLike<unknown>)(Object.assign(['guard'], { raw: ['guard'] }) as unknown as TemplateStringsArray);
    if (fail) throw fail;
  };
  return { guard, calls };
}

describe('createGuardedSql', () => {
  it('runs the guard first, in the same transaction as the statement', async () => {
    const { base, events } = makeFakeSql();
    const { guard, calls } = recordingGuard(events);
    const sql = createGuardedSql(base, guard);

    const rows = await sql.unsafe('select * from t');
    expect((rows as unknown as { count: number }).count).toBe(1);
    await sql`update t set x = ${1}`;

    expect(events).toEqual(['1:BEGIN', '1:guard', '1:select * from t', '1:COMMIT', '2:BEGIN', '2:guard', '2:update t set x = ?', '2:COMMIT']);
    expect(calls).toEqual(['read', 'write']);
  });

  it('guards begin() as a write, before the callback', async () => {
    const { base, events } = makeFakeSql();
    const { guard, calls } = recordingGuard(events);
    const sql = createGuardedSql(base, guard);
    await sql.begin(async (tx: { unsafe: (t: string) => PromiseLike<unknown> }) => tx.unsafe('select 1'));
    expect(events).toEqual(['1:BEGIN', '1:guard', '1:select 1', '1:COMMIT']);
    expect(calls).toEqual(['write']);
  });

  it('rolls back and never runs the statement when the guard throws', async () => {
    const { base, events } = makeFakeSql();
    const { guard } = recordingGuard(events, new Error('stale'));
    const sql = createGuardedSql(base, guard);
    await expect(sql.unsafe('insert into t values (1)')).rejects.toThrow('stale');
    expect(events).toEqual(['1:BEGIN', '1:guard', '1:ROLLBACK']);
  });

  it('refuses APIs that would bypass the guard', () => {
    const { base } = makeFakeSql();
    const sql = createGuardedSql(base, async () => undefined);
    expect(() => sql.reserve()).toThrow(/GUARDED_SQL_UNSUPPORTED/);
  });

  it('composes over a site-scoped client: scope, guard, statement; markers stay visible', async () => {
    const { base, events } = makeFakeSql();
    const { guard } = recordingGuard(events);
    const sql = createGuardedSql(createSiteScopedSql(base, 'site_a'), guard);
    expect(isGuardedSql(sql)).toBe(true);
    expect(isSiteScopedSql(sql)).toBe(true);
    expect(scopedSiteIdOf(sql)).toBe('site_a');
    await sql.unsafe('select 1');
    expect(events).toEqual(['1:BEGIN', "1:SELECT set_config('app.site_id', ?, true)", '1:guard', '1:select 1', '1:COMMIT']);
  });
});

describe('classifyStatement', () => {
  it.each([
    ['select 1', 'read'],
    ['  /* c */ SELECT * from t', 'read'],
    ['select * from t for update', 'write'],
    ['with x as (delete from t returning *) select * from x', 'write'],
    ['insert into t values (1)', 'write'],
    ['update t set a = 1', 'write'],
  ] as const)('%s → %s', (text, access) => {
    expect(classifyStatement(text)).toBe(access);
  });
});

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { agentGoals, sites, type Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { stampDeferredUntil } from '../goal-deferral';
import { GoalDispatchService } from '../goal-dispatch-service';

/**
 * `setGoalMetadata` merges in SQL (security hardening, agent budgets, round 3).
 *
 * The worker stamps `metadata.deferredUntil` / `deferredStreak` on a goal
 * (`stampDeferredUntil`) while the dispatcher writes other keys of the same
 * `metadata`. A read-modify-write in the dispatcher wrote back the copy it read
 * BEFORE the stamp, so the stamp was lost and the goal was re-dispatched
 * without waiting out its backoff. The interleave is forced here: the worker's
 * stamp lands between the dispatcher's read and its write.
 */

const SITE = 'site_goal_meta_atomic';

type MetadataWriter = {
  setGoalMetadata(goalId: string, patch: Record<string, unknown>, db?: Database): Promise<void>;
};

/** `db` whose first `update(...).set(...).where(...)` runs `before` just before it executes. */
function stampBeforeFirstUpdate(db: Database, before: () => Promise<void>): Database {
  let fired = false;
  return new Proxy(db, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      if (prop !== 'update') return (value as (...args: unknown[]) => unknown).bind(target);
      return (table: unknown) => {
        const builder = (value as (t: unknown) => { set(v: unknown): { where(...w: unknown[]): PromiseLike<unknown> } }).call(target, table);
        return {
          set(values: unknown) {
            const setBuilder = builder.set(values);
            return {
              where(...conditions: unknown[]) {
                const query = setBuilder.where(...conditions);
                return {
                  then<A, B>(onFulfilled?: (v: unknown) => A | PromiseLike<A>, onRejected?: (e: unknown) => B | PromiseLike<B>) {
                    const first = fired ? Promise.resolve() : ((fired = true), before());
                    return first.then(() => query).then(onFulfilled, onRejected);
                  },
                };
              },
            };
          },
        };
      };
    },
  }) as Database;
}

describe.skipIf(!hasDbIntegrationUrl)('goal metadata writes are atomic — DB integration', () => {
  let db: Database;

  beforeAll(async () => {
    db = await connectDbIntegration('goal-metadata-atomic');
  });
  afterAll(async () => {
    if (db) await db.delete(sites).where(eq(sites.id, SITE)).catch(() => undefined);
  });
  beforeEach(async () => {
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.insert(sites).values({ organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id: SITE, name: SITE });
  });

  async function goalWith(metadata: Record<string, unknown>): Promise<string> {
    const [goal] = await db.insert(agentGoals).values({ siteId: SITE, title: 'g', status: 'in_progress', metadata }).returning({ id: agentGoals.id });
    return goal!.id;
  }

  async function metadataOf(goalId: string): Promise<Record<string, unknown>> {
    const [row] = await db.select({ metadata: agentGoals.metadata }).from(agentGoals).where(eq(agentGoals.id, goalId));
    return row!.metadata as Record<string, unknown>;
  }

  it('a dispatcher write does not lose the worker stamp that lands between its read and its write', async () => {
    const goalId = await goalWith({ collection: 'articles' });
    const until = new Date(Date.now() + 10 * 60_000);
    const racing = stampBeforeFirstUpdate(db, () => stampDeferredUntil(db, SITE, goalId, until, 3));
    const service = new GoalDispatchService({ db: racing, siteId: SITE }) as unknown as MetadataWriter;

    await service.setGoalMetadata(goalId, { blockedReason: 'DRIFT_MISSING' });

    const metadata = await metadataOf(goalId);
    expect(metadata['blockedReason']).toBe('DRIFT_MISSING');
    expect(metadata['collection']).toBe('articles');
    expect(metadata['deferredUntil']).toBe(until.toISOString());
    expect(metadata['deferredStreak']).toBe(3);
  });

  it('merges keys and removes the ones patched to null, keeping the rest', async () => {
    const goalId = await goalWith({ collection: 'articles', deferredUntil: 'x', deferredStreak: 2, repairPhase: 'drafting' });
    const service = new GoalDispatchService({ db, siteId: SITE }) as unknown as MetadataWriter;

    await service.setGoalMetadata(goalId, { deferredStreak: null, deferredUntil: null, repairPhase: 'promoting', draft: { n: 1 } });

    expect(await metadataOf(goalId)).toEqual({ collection: 'articles', repairPhase: 'promoting', draft: { n: 1 } });
  });

  it('writes only its own site\'s goal', async () => {
    const goalId = await goalWith({ collection: 'articles' });
    const other = new GoalDispatchService({ db, siteId: 'site_goal_meta_other' }) as unknown as MetadataWriter;

    await other.setGoalMetadata(goalId, { blockedReason: 'X' });

    expect(await metadataOf(goalId)).toEqual({ collection: 'articles' });
  });
});

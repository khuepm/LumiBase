import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { cdcChangeEvents, sites, type Database } from '@lumibase/database';
import { decodeCdcCursor } from '@lumibase/contracts/schemas';
import { DrizzleCdcEventStore, FeedReader } from '../feed-reader';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../../__tests__/helpers/db-harness';

/**
 * QA 2026-12-19, RT-02: the feed cursor carries milliseconds, but
 * `occurred_at` used to keep Postgres' microseconds. Comparing the stored
 * value against the cursor's millisecond `Date` made the cursor event look
 * "later than itself", so every poll re-sent it. Paging one event at a time
 * must return each event exactly once. Skips without DATABASE_URL.
 */

const SITE = 'site_feed_cursor_precision_it';

describe.skipIf(!hasDbIntegrationUrl)('Change Feed cursor precision', () => {
  let db: Database;

  beforeAll(async () => {
    db = await connectDbIntegration('feed-cursor-precision');
  });

  afterAll(async () => {
    if (!db) return;
    await db.delete(sites).where(eq(sites.id, SITE)).catch(() => undefined);
  });

  beforeEach(async () => {
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.insert(sites).values({
      organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`,
      id: SITE,
      name: SITE,
    });
  });

  async function insert(id: string, occurredAt: string) {
    await db.insert(cdcChangeEvents).values({
      id,
      siteId: SITE,
      collection: 'posts',
      itemId: id,
      operation: 'create',
      actorType: 'system',
      source: 'system',
      occurredAt: sql`${occurredAt}::timestamp`,
    });
  }

  async function drain(limit: number) {
    const reader = new FeedReader({
      store: new DrizzleCdcEventStore(db),
      siteId: SITE,
      retentionDays: 36_500,
      safetyLagMs: 0,
    });
    const seen: string[] = [];
    let cursor = null;
    for (let i = 0; i < 20; i++) {
      const page = await reader.read(cursor, {}, limit);
      seen.push(...page.events.map((e) => e.id));
      if (!page.nextCursor) break;
      cursor = decodeCdcCursor(page.nextCursor);
      if (!page.hasMore) {
        // One more poll from the final cursor must be empty: this is the
        // re-send the QA run saw.
        const again = await reader.read(cursor, {}, limit);
        seen.push(...again.events.map((e) => e.id));
        break;
      }
    }
    return seen;
  }

  it('stores occurred_at at millisecond precision', async () => {
    await insert('evt_a', '2026-12-19 10:00:00.123456');
    const [row] = await db.execute<{ us: string }>(
      sql`SELECT to_char(occurred_at, 'US') AS us FROM lumibase_cdc_change_events WHERE id = 'evt_a'`,
    );
    expect(Number(row!.us) % 1000).toBe(0);
  });

  it('returns each event once when paging one at a time', async () => {
    await insert('evt_1', '2026-12-19 10:00:00.100250');
    await insert('evt_2', '2026-12-19 10:00:00.200700');
    await insert('evt_3', '2026-12-19 10:00:00.300999');
    expect(await drain(1)).toEqual(['evt_1', 'evt_2', 'evt_3']);
  });

  it('keeps events that share a millisecond, ordered by id', async () => {
    // Same millisecond; the earlier microsecond has the larger id. Ordering
    // by (microseconds, id) while the cursor compares (milliseconds, id)
    // would skip evt_b after evt_z.
    await insert('evt_z', '2026-12-19 10:00:00.500100');
    await insert('evt_b', '2026-12-19 10:00:00.500400');
    expect(await drain(1)).toEqual(['evt_b', 'evt_z']);
  });
});

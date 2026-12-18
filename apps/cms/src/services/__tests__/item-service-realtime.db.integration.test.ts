import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { collections, fields, sites, type Database } from '@lumibase/database';
import type { RealtimeEventLike, RealtimeProvider } from '@lumibase/runtime';
import { ItemService } from '../item-service';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';

/**
 * A studio realtime broadcast reaches every session subscribed to the
 * collection, and the hub cannot check permissions. So the envelope itself
 * (`payload`) must never carry `row.data`; row content exists only inside
 * `masked.variants`, one per permission group (#353). With no group registered
 * the only variant is the admin group's — nobody else is listed, so nobody
 * else is served. Skips without DATABASE_URL (runs in CI).
 *
 * **Validates: realtime-subscriptions Req 2 (fan-out masking — no row content
 * outside a permission group's own variant).** The per-group behaviour is in
 * `realtime/__tests__/masked-fanout.db.integration.test.ts`.
 */

const SITE = 'site_rt_it';

class CapturingRealtime implements RealtimeProvider {
  public events: RealtimeEventLike[] = [];
  async publish(_siteId: string, event: RealtimeEventLike): Promise<void> {
    this.events.push(event);
  }
  isAvailable(): boolean {
    return true;
  }
}

describe.skipIf(!hasDbIntegrationUrl)('ItemService realtime broadcast — envelope carries no row data', () => {
  let db: Database;

  beforeAll(async () => {
    db = await connectDbIntegration('item-service-realtime');
  });

  afterAll(async () => {
    if (!db) return;
    await db.delete(sites).where(eq(sites.id, SITE)).catch(() => undefined);
  });

  beforeEach(async () => {
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.insert(sites).values({ organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id: SITE, name: 'RT IT' });
    const collId = (
      await db.insert(collections).values({ siteId: SITE, name: 'secrets', label: 'Secrets' }).returning({ id: collections.id })
    )[0]!.id;
    await db.insert(fields).values([
      { siteId: SITE, collectionId: collId, name: 'title', type: 'string', interface: 'input' },
      { siteId: SITE, collectionId: collId, name: 'salary', type: 'number', interface: 'input' },
    ]);
  });

  it('keeps row data out of the envelope; only the admin group has a variant when no group is registered', async () => {
    const realtime = new CapturingRealtime();
    const svc = new ItemService({ db, siteId: SITE, realtime });

    const created = (await svc.create('secrets', { data: { title: 'A', salary: 999999 } })) as { id: string };
    await svc.patch('secrets', created.id, { data: { salary: 111 } });

    expect(realtime.events.length).toBeGreaterThanOrEqual(2);
    for (const ev of realtime.events) {
      const { masked, ...envelope } = ev;
      expect(envelope.plane).toBe('studio');
      expect(envelope.collection).toBe('secrets');
      expect(envelope.itemId).toBe(created.id);
      // No field values in the envelope a session could be handed directly.
      expect(envelope.payload ?? null).toBeNull();
      expect(JSON.stringify(envelope)).not.toContain('999999');
      expect(JSON.stringify(envelope)).not.toContain('salary');
      // Row content is addressed to a permission group, and only the built-in
      // admin group exists here.
      expect(Object.keys(masked?.groups ?? {})).toEqual(['*']);
    }
  });
});

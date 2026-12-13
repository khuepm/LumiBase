import { describe, expect, it } from 'vitest';
import { EventEnvelopeSchema } from '@lumibase/contracts/schemas';
import { AUTH_EVENT_TYPES, authEventCollection } from '@lumibase/contracts/platform';
import { buildEnvelope } from '../modules/cdc/change-feed/dispatcher';
import { InMemoryCdcEventStore, type StoredChangeEvent } from '../modules/cdc/change-feed/feed-reader';

/** Auth events in the change feed: opt-in by name, and a typed envelope. */
const event = (id: string, over: Partial<StoredChangeEvent>): StoredChangeEvent => ({
  id,
  siteId: 's1',
  resource: 'item',
  collection: 'posts',
  itemId: 'i1',
  operation: 'create',
  payload: null,
  changedFields: null,
  schemaVersion: 1,
  actorType: 'user',
  actorId: 'u1',
  source: 'system',
  occurredAt: new Date(1_000),
  ...over,
});
const auth = event('a1', { resource: 'auth', collection: 'auth:user.created', itemId: 'u1' });

describe('auth events in the change feed', () => {
  const store = new InMemoryCdcEventStore([event('p1', {}), auth]);
  const list = (collections?: string[]) =>
    store.listAfter('s1', null, { collections }, 10, new Date(2_000)).then((rows) => rows.map((r) => r.id));

  it('a consumer of "all collections" does not receive them', async () => {
    expect(await list()).toEqual(['p1']);
    expect(await list([])).toEqual(['p1']);
  });

  it('a consumer that names the event does', async () => {
    expect(await list(['auth:user.created'])).toEqual(['a1']);
    expect(await list(['auth:user.login'])).toEqual([]);
  });

  it('every type has an envelope the published schema accepts', () => {
    for (const type of AUTH_EVENT_TYPES) {
      const envelope = buildEnvelope({ ...auth, collection: authEventCollection(type) }, 'reference');
      expect(envelope.type).toBe(`auth.${type}`);
      expect(EventEnvelopeSchema.safeParse(envelope).success).toBe(true);
    }
  });
});

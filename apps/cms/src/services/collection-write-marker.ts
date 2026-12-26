/**
 * "This collection was just written" (#872, ADR-872).
 *
 * The read-your-writes marker in `read-routing.ts` follows the principal that
 * wrote. A write also tells other parties to read again: ISR revalidation, a
 * webhook, a realtime event. Their read carries another principal, or none, so
 * it would reach a replica that has not replayed the write yet, and a frontend
 * would rebuild its page from the old row and keep it.
 *
 * So every item write also marks its site and collection, before anything is
 * dispatched. While the mark is live, every item read of that collection uses
 * the primary, whoever asks. `ItemService` writes it, so that writes made by a
 * queue worker or a cron sweep are covered as well as HTTP requests.
 *
 * Only a cache with strong reads (Redis) can carry the mark. Workers KV cannot:
 * a key written in one place may stay invisible elsewhere for a minute. There a
 * consumer that reads right after a write sends `X-LumiBase-Read-After`.
 *
 * Worker-safe: no Node built-ins.
 */
import type { CacheProvider } from '@lumibase/runtime';
import { resolveReadReplicaConfig, type ReadReplicaEnv } from '../config/read-replica';

/** One instance marks a collection at most this often; added to the window. */
const REMARK_INTERVAL_MS = 1_000;

/** Epoch ms until which this process reads the primary: a mark could not be stored. */
let unrecordedUntil = 0;

export const collectionWriteUnrecordedUntil = (): number => unrecordedUntil;

/** Test-only. */
export function resetCollectionWriteMarkers(): void {
  unrecordedUntil = 0;
}

const markerKey = (siteId: string, collection: string) => `db:ryw:col:${siteId}:${collection}`;

export interface CollectionWriteMarker {
  /** Call after the write is committed and before anybody is told about it. */
  mark(collection: string): Promise<void>;
}

/** Never throws: the write is already committed. */
export function createCollectionWriteMarker(deps: {
  cache?: CacheProvider;
  siteId: string;
  env?: ReadReplicaEnv;
}): CollectionWriteMarker {
  const lastMarked = new Map<string, number>();
  return {
    async mark(collection) {
      const { cache } = deps;
      if (!cache?.strongReads) return;
      const now = Date.now();
      // A bulk write calls this once per row.
      if (now - (lastMarked.get(collection) ?? 0) < REMARK_INTERVAL_MS) return;
      const windowMs = resolveReadReplicaConfig(deps.env).readYourWritesMs + REMARK_INTERVAL_MS;
      const until = now + windowMs;
      const key = markerKey(deps.siteId, collection);
      try {
        await cache.set(key, String(until), { ttl: Math.ceil(windowMs / 1000) + 1 });
        // `set` fails soft, so read it back before relying on it.
        if ((await cache.getEntry<number>(key)).state === 'hit') {
          lastMarked.set(collection, now);
          return;
        }
      } catch {
        /* handled below */
      }
      // Other processes cannot see this write. This one at least stops using the replica.
      unrecordedUntil = Math.max(unrecordedUntil, until);
    },
  };
}

/** Was the collection written within the window? `unavailable`: the cache could not say. */
export async function recentCollectionWrite(
  cache: CacheProvider | undefined,
  siteId: string,
  collection: string,
  now: number,
): Promise<'none' | 'recent' | 'unavailable'> {
  if (!cache?.strongReads) return 'none';
  const entry = await cache.getEntry<number>(markerKey(siteId, collection)).catch(() => ({ state: 'unavailable' as const }));
  if (entry.state === 'unavailable') return 'unavailable';
  return entry.state === 'hit' && !(Number(entry.value) <= now) ? 'recent' : 'none';
}

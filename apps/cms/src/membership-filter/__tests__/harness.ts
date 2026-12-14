import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { CloudflareMembershipFilter } from '@lumibase/runtime';
import { FilterStore, handleFilterRequest, type FilterSql } from '../filter-store';

/**
 * The Cloudflare adapter over real `FilterStore`s on Node's SQLite. `evict()`
 * drops every object's memory and keeps its storage, as Workers does when idle.
 */
export function cloudflareFilter(opts: { maxShardBits?: number; clock?: { now: number } } = {}) {
  const storage = new Map<string, DatabaseSync>();
  const live = new Map<string, FilterStore>();
  const requests: string[] = [];
  const storeFor = (name: string): FilterStore => {
    let store = live.get(name);
    if (!store) {
      const sql: FilterSql = {
        exec<T extends Record<string, unknown>>(query: string, ...bindings: unknown[]) {
          let db = storage.get(name);
          if (!db) storage.set(name, (db = new DatabaseSync(':memory:')));
          const rows = db.prepare(query).all(...(bindings as SQLInputValue[])) as T[];
          return { toArray: () => rows };
        },
      };
      store = new FilterStore(sql, async () => void storage.delete(name), () => opts.clock?.now ?? Date.now());
      live.set(name, store);
    }
    return store;
  };
  const filter = new CloudflareMembershipFilter(
    {
      idFromName: (name: string) => name,
      get: (id: unknown) => ({
        fetch: (input: string, init?: RequestInit) => {
          requests.push(`${String(id)} ${new URL(input).pathname}`);
          return handleFilterRequest(storeFor(String(id)), new Request(input, init));
        },
      }),
    },
    opts.maxShardBits,
  );
  return { filter, requests, storage, evict: () => live.clear() };
}

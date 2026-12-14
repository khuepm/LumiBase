/**
 * MembershipFilter — Durable Object holding Bloom filter bits for the runtime's
 * membership capability (#1183). Logic and protocol live in `filter-store.ts`.
 *
 * IMPORTANT: this file imports `cloudflare:workers` and must never be pulled
 * into the Node/Docker bundle (same rule as `realtime/site-room.ts`).
 */
import { DurableObject } from 'cloudflare:workers';
import { FilterStore, handleFilterRequest, type FilterSql } from './filter-store';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export class MembershipFilter extends DurableObject<any> {
  private readonly store: FilterStore;

  constructor(ctx: DurableObjectState, env: unknown) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    super(ctx, env as any);
    this.store = new FilterStore(this.ctx.storage.sql as unknown as FilterSql, () => this.ctx.storage.deleteAll());
  }

  async fetch(request: Request): Promise<Response> {
    return handleFilterRequest(this.store, request);
  }
}

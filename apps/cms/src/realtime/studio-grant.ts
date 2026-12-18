/**
 * Studio subscription grant — computes the collection allowlist embedded in a
 * studio realtime ticket.
 *
 * Mirrors `audience-grant.ts`: the authz decision is made at TICKET ISSUANCE
 * (the HTTP route has DB + PermissionService context), and the hub — SiteRoom
 * DO on Cloudflare, in-process hub on Docker — enforces the SIGNED allowlist
 * on every `subscribe` without needing a database connection. Tickets live
 * 1 minute, so permission changes propagate within that window (same staleness
 * bound as the permission KV cache).
 */

import type { CacheProvider } from '@lumibase/runtime';
import type { Database } from '@lumibase/database';
import type { MagicContext } from '../services/permission-dsl';
import { PermissionService, type PermissionBundle } from '../services/permission-service';
import {
  ADMIN_GROUP,
  RealtimePermissionGroupStore,
  fingerprintGroup,
  groupPermissionsOf,
} from './permission-groups';

/**
 * Collections the principal may subscribe to. Admin-bypass principals get the
 * `*` wildcard; everyone else gets the exact set of collections their compiled
 * bundle grants `read` on. An empty result means "no subscriptions allowed"
 * (fail-closed at the hub).
 */
export function readableCollections(bundle: Pick<PermissionBundle, 'admin' | 'byKey'>): string[] {
  if (bundle.admin) return ['*'];
  const out = new Set<string>();
  for (const key of Object.keys(bundle.byKey)) {
    // Keys are `${collection}::${action}` — match the exact `read` action
    // ("read_decrypted" must not grant a subscription by itself).
    if (key.endsWith('::read')) out.add(key.slice(0, -'::read'.length));
  }
  return [...out].sort();
}

/**
 * Resolve — and, for a non-admin principal, store — the permission group a
 * studio ticket carries (#353). The group is what the publisher masks item
 * events for; the ticket only names it. Admin-bypass principals share the
 * built-in `*` group and store nothing.
 *
 * `ctx` must be the context the bundle was compiled under (it supplies the
 * values `$CURRENT_USER…` and friends are frozen to).
 */
export async function registerStudioGroup(input: {
  db: Database;
  cache?: CacheProvider | null;
  siteId: string;
  bundle: Pick<PermissionBundle, 'admin' | 'byKey'>;
  ctx: MagicContext;
  /** Called with the permission version as soon as it is known. */
  onVersion?: (permVersion: number) => void;
}): Promise<{ group: string; permVersion: number }> {
  const permVersion = await PermissionService.currentVersion(input.cache, input.siteId);
  input.onVersion?.(permVersion);
  if (input.bundle.admin) return { group: ADMIN_GROUP, permVersion };
  const perms = groupPermissionsOf(input.bundle, input.ctx);
  const group = await fingerprintGroup(perms);
  await new RealtimePermissionGroupStore(input.db, input.siteId).register(group, permVersion, perms);
  return { group, permVersion };
}

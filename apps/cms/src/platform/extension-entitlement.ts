import type { Context } from 'hono';
import {
  selfHostedEntitlement,
  stateFromGrant,
  stateFromSnapshotLimits,
  unavailableEntitlement,
  type ExtensionEntitlementScope,
  type ExtensionEntitlementState,
  type TenantRef,
} from '@lumibase/contracts/platform';
import type { AppEnv } from '../env';
import { isPlatformSeamRegistered, platform } from './registry';
import { reportSeamFailure, seamContextFor, tenantRefFor } from './request';
import type { CmsSeamContext } from './types';

/**
 * Extension entitlements on the CMS side (#664). The semantics are in
 * `@lumibase/contracts/platform` (`extension-entitlement.ts`); this file only
 * asks the registered resolver and memoises the answer.
 *
 * Unlike the request gates in `./request`, a failing resolver does NOT fall
 * back to the permissive default here: it yields `unavailable`, which grants
 * nothing. Paid features must not unlock because the authority is down. The
 * extension itself still runs (only `revoked`/`expired` disable it), so the
 * outage costs paid features, not the site.
 *
 * Cached per request only: every request asks again, so a revocation takes
 * effect on the next request. Any longer-lived cache (and offline grace) is
 * the resolver's business.
 */

/** Resolve one extension's entitlement. Never throws. */
export async function resolveExtensionEntitlement(
  ctx: CmsSeamContext,
  tenant: TenantRef,
  extension: string,
  now: number = Date.now(),
): Promise<ExtensionEntitlementState> {
  const siteId = tenant.siteId;
  if (!siteId) {
    // Extensions only run for a site; with none there is nothing to scope to.
    return unavailableEntitlement({ siteId: '', extension }, 'NO_SITE');
  }
  const scope: ExtensionEntitlementScope = { siteId, extension };
  if (!isPlatformSeamRegistered('entitlements')) return selfHostedEntitlement(scope);

  const resolver = platform().entitlements;
  try {
    if (typeof resolver.extension === 'function') {
      const grant = await resolver.extension(ctx, { tenant, extension });
      if (grant === null) return stateFromSnapshotLimits({}, scope);
      const state = stateFromGrant(grant, scope, now);
      if (!state) throw new TypeError('EntitlementResolver.extension returned a malformed grant');
      return state;
    }
    const snapshot = await resolver.resolve(ctx, tenant.organizationId);
    if (!snapshot || typeof snapshot !== 'object' || typeof snapshot.limits !== 'object' || snapshot.limits === null) {
      throw new TypeError('EntitlementResolver.resolve returned a malformed snapshot');
    }
    return stateFromSnapshotLimits(snapshot.limits, scope);
  } catch (err) {
    reportSeamFailure('entitlements', 'extension', ctx.requestId, err);
    return unavailableEntitlement(scope, 'RESOLVER_FAILED');
  }
}

/** Resolves an extension's entitlement for one fixed site, memoised per extension. */
export type ExtensionEntitlementLookup = (extension: string) => Promise<ExtensionEntitlementState>;

/**
 * The entitlement of `extension` for this request's site, asked once per
 * request and per extension (`extensionEntitlements` on the context).
 *
 * @param siteId the site, when it is not the request's own (`withTenant`).
 */
export function extensionEntitlementFor(
  c: Context<AppEnv>,
  extension: string,
  siteId?: string | null,
): Promise<ExtensionEntitlementState> {
  const resolvedSiteId = siteId ?? c.get('siteId') ?? null;
  let memo = c.get('extensionEntitlements');
  if (!memo) {
    memo = new Map();
    c.set('extensionEntitlements', memo);
  }
  const key = `${resolvedSiteId ?? ''}\u0000${extension}`;
  const hit = memo.get(key);
  if (hit) return hit;
  const pending = (async () => {
    // No I/O at all when nothing is registered: skip the organization lookup.
    if (!isPlatformSeamRegistered('entitlements')) {
      return resolvedSiteId
        ? selfHostedEntitlement({ siteId: resolvedSiteId, extension })
        : unavailableEntitlement({ siteId: '', extension }, 'NO_SITE');
    }
    const tenant = resolvedSiteId
      ? await tenantRefFor(c, resolvedSiteId)
      : { siteId: null, organizationId: null };
    return resolveExtensionEntitlement(seamContextFor(c), tenant, extension);
  })();
  memo.set(key, pending);
  return pending;
}

/** {@link extensionEntitlementFor} bound to a request, for services that take a lookup. */
export function extensionEntitlementLookup(c: Context<AppEnv>, siteId?: string | null): ExtensionEntitlementLookup {
  return (extension) => extensionEntitlementFor(c, extension, siteId);
}

/**
 * The lookup used where no request context was handed down (an import job
 * building its own ItemService). Self-hosted answers as usual; with a
 * resolver registered it answers `unavailable` (`NO_REQUEST_CONTEXT`) rather
 * than guess: paid features stay locked, the extension still runs.
 */
export function contextlessExtensionEntitlementLookup(siteId: string): ExtensionEntitlementLookup {
  return (extension) =>
    Promise.resolve(
      isPlatformSeamRegistered('entitlements')
        ? unavailableEntitlement({ siteId, extension }, 'NO_REQUEST_CONTEXT')
        : selfHostedEntitlement({ siteId, extension }),
    );
}

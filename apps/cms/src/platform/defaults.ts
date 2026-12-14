import type {
  AIProviderResolver,
  AuthHooks,
  AuthorizeDecision,
  DatabaseResolver,
  EntitlementResolver,
  EntitlementSnapshot,
  ExternalActionToolSource,
  FeatureGate,
  LimitValue,
  TenantState,
  TenantStateGuard,
  UsageEmitter,
} from '@lumibase/contracts/platform';
import type { RuntimeContext } from '@lumibase/runtime';
import type { PlatformSeams } from './types';

/**
 * Built-in defaults: what every seam does when nothing is registered. They
 * perform no I/O and hold no state, so an instance that registers nothing pays
 * nothing for the extension points.
 */

/**
 * A limits table in which every key reads `'unlimited'`. A proxy rather than a
 * finite object because the dimension names are open: no list of keys could be
 * complete. It has no own keys, so it serialises as `{}`.
 */
const UNLIMITED_LIMITS: Readonly<Record<string, LimitValue>> = new Proxy(
  Object.freeze({}) as Record<string, LimitValue>,
  { get: (_target, key) => (typeof key === 'string' ? 'unlimited' : undefined) },
);

const ALLOWED: AuthorizeDecision = Object.freeze({ allowed: true });

/** A snapshot that limits nothing. Also what a failing resolver falls back to. */
export function unlimitedSnapshot(organizationId: string | null): EntitlementSnapshot {
  return { organizationId, limits: UNLIMITED_LIMITS, resolvedAt: Date.now() };
}

/** Decision used by the default resolver and when a resolver fails. */
export function allowedDecision(): AuthorizeDecision {
  return ALLOWED;
}

export const defaultEntitlementResolver: EntitlementResolver<RuntimeContext> = {
  resolve: (_ctx, organizationId) => Promise.resolve(unlimitedSnapshot(organizationId)),
  authorize: () => Promise.resolve(ALLOWED),
};

const FLUSHED: Promise<void> = Promise.resolve();

/**
 * Usage default: drops everything. The call sites check registration before
 * building an event (`./usage`), so in practice this is never even reached.
 */
export const defaultUsageEmitter: UsageEmitter<RuntimeContext> = {
  emit: () => undefined,
  flush: () => FLUSHED,
};

/** No tools: the CMS itself registers no external-action tool. */
export const defaultExternalActionToolSource: ExternalActionToolSource = Object.freeze({
  tools: () => [],
});

const ACTIVE: TenantState = Object.freeze({ mode: 'active' });
const ACTIVE_ANSWER: Promise<TenantState> = Promise.resolve(ACTIVE);

/** State used by the default guard and when a guard fails. */
export function activeTenantState(): TenantState {
  return ACTIVE;
}

/**
 * Tenant state default: every site is `active`. One shared, already-settled
 * answer — no lookup, no allocation. The call sites check registration first
 * (`./tenant-state`, `middleware/tenant-state.ts`), so this is rarely reached.
 */
export const defaultTenantStateGuard: TenantStateGuard<RuntimeContext> = Object.freeze({
  getState: () => ACTIVE_ANSWER,
});

const NO_FEATURES: readonly string[] = Object.freeze([]);
const NO_FEATURES_ANSWER: Promise<readonly string[]> = Promise.resolve(NO_FEATURES);
const NOT_ENABLED: Promise<boolean> = Promise.resolve(false);

/** List used by the default gate and when a gate fails. */
export function noFeatures(): readonly string[] {
  return NO_FEATURES;
}

/**
 * Feature gate default: no additional features. The CMS ships none of its own
 * behind the gate, so "nothing listed" is the complete, correct answer for a
 * standard build.
 */
export const defaultFeatureGate: FeatureGate<RuntimeContext> = Object.freeze({
  list: () => NO_FEATURES_ANSWER,
  isEnabled: () => NOT_ENABLED,
});
/**
 * Never consulted: with no resolver registered, model calls resolve from
 * instance configuration in `services/ai-provider-resolution.ts`, which checks
 * registration first. Reaching it is a wiring bug, so it says so.
 */
export const defaultAIProviderResolver: AIProviderResolver<RuntimeContext> = {
  resolve: () => Promise.reject(new Error('AI provider resolution uses instance configuration when no resolver is registered.')),
};
/** Always the runtime's own database. No lookup, no I/O. */
export const defaultDatabaseResolver: DatabaseResolver<RuntimeContext> = Object.freeze({
  resolve: () => 'default' as const,
});

/** No hook: every sign-up, sign-in and token proceeds unchanged. */
export const defaultAuthHooks: AuthHooks<RuntimeContext> = Object.freeze({});

export const DEFAULT_PLATFORM_SEAMS: PlatformSeams = Object.freeze({
  entitlements: defaultEntitlementResolver,
  usage: defaultUsageEmitter,
  externalActions: defaultExternalActionToolSource,
  tenantState: defaultTenantStateGuard,
  features: defaultFeatureGate,
  aiProviders: defaultAIProviderResolver,
  authHooks: defaultAuthHooks,
  database: defaultDatabaseResolver,
});

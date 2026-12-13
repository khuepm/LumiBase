import type {
  AIProviderResolver,
  AuthHooks,
  DatabaseResolver,
  EntitlementResolver,
  ExternalActionToolSource,
  SeamContext,
  UsageEmitter,
} from '@lumibase/contracts/platform';
import type { RuntimeContext } from '@lumibase/runtime';

/** Seam context as the CMS passes it: the runtime handle is a `RuntimeContext`. */
export type CmsSeamContext = SeamContext<RuntimeContext>;

/**
 * Every extension point the CMS exposes. `platform()` always returns a complete
 * set: whatever the deployment entry did not register is the built-in default.
 */
export interface PlatformSeams {
  entitlements: EntitlementResolver<RuntimeContext>;
  usage: UsageEmitter<RuntimeContext>;
  /**
   * External-action tools supplied from outside the CMS. Read once, inside
   * `registerPlatformSeams()`, and loaded into the process-wide registry.
   */
  externalActions: ExternalActionToolSource;
  /**
   * Which provider, model and credential serve each model call (ADR-016,
   * #1035). Unlike the other seams, a failure here is never replaced by the
   * default: a resolver that throws aborts the call, so traffic cannot move to
   * a different provider or credential silently. Unregistered, every call
   * resolves from instance configuration exactly as before.
   */
  aiProviders: AIProviderResolver<RuntimeContext>;
  /**
   * Hooks before sign-up, before sign-in and before an access token is signed.
   * Each declares what its own failure does; see `services/auth/auth-hooks.ts`.
   */
  authHooks: AuthHooks<RuntimeContext>;
  /**
   * Which database serves a site. Unlike the seams above it fails closed: see
   * `./database` and `middleware/db-routing.ts`.
   */
  database: DatabaseResolver<RuntimeContext>;
}

export type PlatformSeamName = keyof PlatformSeams;

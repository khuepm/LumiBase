import type {
  FeatureCheckPhase,
  FeatureDescriptor,
  FeatureRuntimeProvider,
  JsonValue,
} from '@lumibase/contracts/feature-catalog';
import type { Database } from '@lumibase/database';
import type { ReleaseFlagState } from '../release-flags/resolver';

/** What a feature-specific check may look at. Everything here is read-only. */
export interface FeatureCheckContext {
  readonly siteId: string;
  /**
   * The site's connection, inside a `READ ONLY` transaction. Row-level security
   * is optional on a deployment, so every query still filters on `siteId`.
   */
  readonly db: Database;
  readonly phase: FeatureCheckPhase;
  /** State of every release flag for this site, before any change. */
  readonly flags: ReadonlyMap<string, ReleaseFlagState>;
  /**
   * This feature's config values by field `id`: current ones, or the ones after
   * the change being preflighted. An absent field shows the declared `default`.
   */
  readonly config: Readonly<Record<string, JsonValue>>;
  /** This feature's switches (flag key → enabled), after the change being preflighted. */
  readonly proposed: Readonly<Record<string, boolean>>;
  /** Whether a non-empty environment variable of this name exists. Never its value. */
  readonly hasEnv: (name: string) => boolean;
  /**
   * Whether the provider is configured on this deployment (not whether it is
   * reachable). Async because the runtime always constructs a provider object,
   * so configuration has to be asked for, e.g. whether `keys` has an active key.
   */
  readonly hasProvider: (name: FeatureRuntimeProvider) => Promise<boolean>;
  readonly now: Date;
}

export type CmsFeatureDescriptor = FeatureDescriptor<FeatureCheckContext>;

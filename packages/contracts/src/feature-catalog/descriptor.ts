import type { z } from 'zod';

/**
 * `FeatureDescriptor` — how one CMS feature describes its own operation to
 * people and agents (`.kiro/specs/feature-lifecycle`, E01).
 *
 * A feature here is something with an operating life cycle on a site: switched
 * on and off, configured, checked. It is unrelated to the platform list of
 * features a deployment adds on top of the CMS.
 *
 * The descriptor is code, reviewed like code. It never holds a secret, and it
 * never declares a config field for one.
 */

/** Any JSON value. JSON has no `undefined`: an absent field is modelled as absent, not as `null`. */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

/** Lower-case words joined by `-`. No dot: dots belong to release-flag keys. */
export const FEATURE_KEY_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
/** `id` of a config field or of a check: camelCase. */
export const FEATURE_MEMBER_ID_PATTERN = /^[a-z][A-Za-z0-9]*$/;
/** `code` of a finding: SCREAMING_SNAKE_CASE. */
export const FEATURE_FINDING_CODE_PATTERN = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/;

export const FEATURE_CHECK_PHASES = ['preflight', 'verify'] as const;
export type FeatureCheckPhase = (typeof FEATURE_CHECK_PHASES)[number];

export type FeatureFindingSeverity = 'blocker' | 'warning' | 'info';

/** Who can fix what a finding reports. `operator` = whoever controls the deployment. */
export type FeatureRemediationActor = 'agent' | 'site_admin' | 'operator';

export const FEATURE_RUNTIME_PROVIDERS = ['cache', 'queue', 'search', 'storage', 'keys'] as const;
export type FeatureRuntimeProvider = (typeof FEATURE_RUNTIME_PROVIDERS)[number];

export interface FeatureRemediation {
  readonly actor: FeatureRemediationActor;
  readonly hint: string;
}

export interface FeatureFinding {
  /** Stable, {@link FEATURE_FINDING_CODE_PATTERN}. Renaming one is a breaking change. */
  readonly code: string;
  readonly severity: FeatureFindingSeverity;
  /** One English sentence. No secret, no environment value, no site-provided text. */
  readonly message: string;
  /** `id` of the check that produced it; engine checks are prefixed `core.`. */
  readonly check: string;
  /** The release-flag key or config field `id` it is about. */
  readonly target?: string;
  readonly data?: { readonly [key: string]: JsonValue };
  readonly remediation?: FeatureRemediation;
}

/** Result of one feature-specific check. `pass` produces no finding. */
export type FeatureCheckOutcome =
  | { readonly status: 'pass' }
  | {
      /** `fail` → blocker, `warn` → warning, `info` → info. */
      readonly status: 'fail' | 'warn' | 'info';
      readonly code: string;
      readonly message: string;
      readonly target?: string;
      readonly data?: { readonly [key: string]: JsonValue };
      readonly remediation?: FeatureRemediation;
    };

export interface FeatureCheck<TContext> {
  readonly id: string;
  readonly title: string;
  readonly phases: readonly FeatureCheckPhase[];
  /**
   * READ ONLY: the engine runs it in a `READ ONLY` transaction with a 2 s
   * limit. It must not call out to the network. A throw or a timeout becomes a
   * `CHECK_ERROR` finding that carries no detail.
   */
  readonly run: (ctx: TContext) => Promise<FeatureCheckOutcome>;
}

export interface FeatureConfigField {
  /** Name used in a change's `config`; unique in the feature. */
  readonly id: string;
  /** `lumibase_settings.key`. Not `release.flags`, not `environment` / `environment.*`. */
  readonly settingsKey: string;
  /** A TOP-LEVEL field of that object. Writes merge this field and leave its siblings alone. */
  readonly field: string;
  /**
   * Checked before every write; the JSON Schema agents see is generated from
   * it, so it must be representable as one (no transform, no custom type).
   *
   * If `null` is a meaningful value (for example "never expires"), make the
   * schema `.nullable()`. `null` is then stored like any other value. Removing
   * the field, so the reader falls back to `default`, is a separate operation.
   */
  readonly schema: z.ZodType;
  /** What the feature's reader uses when the field is absent. Shown, never written. */
  readonly default: JsonValue;
  readonly description: string;
  /** `false`: only a signed-in person may change it. An agent cannot propose either direction. */
  readonly agentProposable: boolean;
}

export interface FeatureEnvRequirement {
  /** The NAME of the variable. Findings report the name, never the value. */
  readonly name: string;
  /** `enabled`: only checked when the feature is, or is about to be, on. */
  readonly when: 'always' | 'enabled';
  readonly reason: string;
}

export interface FeatureRequirements {
  /** Tags from `packages/database/drizzle/meta/_journal.json`, e.g. `0098_feature_changes`. */
  readonly migrations?: readonly string[];
  readonly env?: readonly FeatureEnvRequirement[];
  /** Runtime providers that must be configured (not necessarily reachable) on the deployment. */
  readonly providers?: readonly FeatureRuntimeProvider[];
}

export interface FeatureDependency {
  /** Key of the feature that must be on first. */
  readonly feature: string;
  readonly reason: string;
}

export interface FeatureDisableBehaviour {
  /** What stops when the feature is switched off. */
  readonly effect: string;
  /**
   * Always `true`: switching a feature off must not lose data. A feature that
   * cannot promise that does not belong in the catalog yet.
   */
  readonly retainsData: true;
  /** What keeps running while it is off, if anything. */
  readonly stillRuns?: string;
}

export interface FeatureDescriptor<TContext = unknown> {
  /** Stable; matches {@link FEATURE_KEY_PATTERN}. */
  readonly key: string;
  readonly title: string;
  /** One or two sentences: what the feature does. */
  readonly description: string;
  /** Owning issue or spec, e.g. `#1116` or `.kiro/specs/feature-lifecycle`. */
  readonly owner: string;
  /** Version of the SHAPE of this feature's configuration. Starts at 1; raise it when a field changes meaning. */
  readonly schemaVersion: number;
  /** Docs page relative to `docs/en/`, containing the "Agent runbook" section. */
  readonly docs: string;
  /**
   * The main switch, a release-flag key: the feature is `enabled` when this
   * flag is enabled for the site. Absent → always on (it only has
   * configuration or secondary switches).
   */
  readonly flag?: string;
  /** Secondary switches, each a release-flag key. They never decide `enabled`. */
  readonly subFlags?: readonly string[];
  readonly config: readonly FeatureConfigField[];
  readonly dependsOn: readonly FeatureDependency[];
  readonly requires: FeatureRequirements;
  readonly checks: readonly FeatureCheck<TContext>[];
  readonly disable: FeatureDisableBehaviour;
  /** Per-site cache keys the feature keeps; deleted after every committed change. */
  readonly cacheKeys?: (siteId: string) => readonly string[];
}

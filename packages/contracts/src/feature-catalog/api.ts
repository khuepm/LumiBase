import { z } from 'zod';
import type {
  FeatureCheckPhase,
  FeatureDependency,
  FeatureDisableBehaviour,
  FeatureFinding,
  FeatureRequirements,
  JsonValue,
} from './descriptor';

/** Requests and responses of `/api/v1/system/feature-catalog`. */

const flags = z.record(z.string().min(1).max(200), z.boolean().nullable());
const config = z.record(z.string().min(1).max(100), z.json());
const fingerprint = z.string().regex(/^[0-9a-f]{64}$/, 'Use the fingerprint a preflight returned.');
export const FeatureChangeReasonSchema = z.string().trim().min(1).max(500);

export const FeatureChangeInputSchema = z
  .object({
    /** Release-flag key → on, off, or `null` to forget the site's choice. */
    flags: flags.optional(),
    /** Config field id → new value. */
    config: config.optional(),
    /** Config field ids to remove, so the feature uses the declared default again. */
    unset: z.array(z.string().min(1).max(100)).max(100).optional(),
  })
  .strict();

export const FeaturePreflightRequestSchema = z.object({ change: FeatureChangeInputSchema.optional() }).strict();

export const FeatureChangeRequestSchema = FeatureChangeInputSchema.extend({
  reason: FeatureChangeReasonSchema,
  expectedFingerprint: fingerprint.optional(),
}).strict();

export const FeatureRollbackRequestSchema = z.object({ reason: FeatureChangeReasonSchema }).strict();

export const FeatureHistoryQuerySchema = z.object({
  feature: z.string().min(1).max(100).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  /** `meta.nextCursor` of the page before. */
  cursor: z.uuid().optional(),
});

export interface FeatureSwitchView {
  readonly key: string;
  readonly description: string;
  readonly stage: 'dark' | 'beta' | 'ga';
  /** Released on this deployment. */
  readonly released: boolean;
  readonly releasedBy: 'env' | 'manifest' | 'stage';
  /** In effect on the site. */
  readonly enabled: boolean;
  readonly enabledBy: 'release' | 'site' | 'organization' | 'site-default';
  /** The site's stored choice, `null` when it never chose. */
  readonly siteValue: boolean | null;
  readonly organizationValue: boolean | null;
  /** Site admins may change it. */
  readonly siteToggle: boolean;
  /** Loosens the approval gate: only a signed-in person may switch it on. */
  readonly humanOnly: boolean;
  readonly agentProposable: boolean;
}

export interface FeatureConfigView {
  readonly id: string;
  readonly description: string;
  /** The stored value as it is, valid or not, or the declared default when nothing is stored. */
  readonly value: JsonValue;
  /** Nothing is stored for the field. */
  readonly isDefault: boolean;
  readonly agentProposable: boolean;
}

export interface FeatureView {
  readonly key: string;
  readonly title: string;
  readonly description: string;
  readonly owner: string;
  readonly schemaVersion: number;
  readonly docs: string;
  readonly enabled: boolean;
  /** `null`: the feature has no main switch and is always on. */
  readonly flag: FeatureSwitchView | null;
  readonly subFlags: readonly FeatureSwitchView[];
  readonly config: readonly FeatureConfigView[];
  readonly dependsOn: readonly FeatureDependency[];
  readonly disable: FeatureDisableBehaviour;
}

export interface FeatureDetail extends Omit<FeatureView, 'config'> {
  /** With the JSON Schema a new value has to match. */
  readonly config: readonly (FeatureConfigView & { readonly schema: unknown })[];
  readonly requires: FeatureRequirements;
  readonly checks: readonly { readonly id: string; readonly title: string; readonly phases: readonly FeatureCheckPhase[] }[];
}

export interface FeaturePreflightResult {
  /** No finding is a blocker. */
  readonly ok: boolean;
  readonly findings: readonly FeatureFinding[];
  /** Send it back with the change: it is refused if a value it is about has changed since. */
  readonly fingerprint: string;
  /** The feature after the change. */
  readonly effective: {
    readonly enabled: boolean;
    /** Switches as they take effect. */
    readonly flags: Readonly<Record<string, boolean>>;
    readonly config: Readonly<Record<string, JsonValue>>;
  };
}

export interface FeatureVerifyResult {
  readonly ok: boolean;
  readonly findings: readonly FeatureFinding[];
  readonly checkedAt: string;
}

/** One switch or config field of a change. An absent `before`/`after` means nothing was stored. */
export type FeatureChangeTargetView =
  | { readonly type: 'flag'; readonly key: string; readonly before: boolean | null; readonly after: boolean | null }
  | {
      readonly type: 'config';
      readonly id: string;
      readonly settingsKey: string;
      readonly field: string;
      readonly before?: JsonValue;
      readonly after?: JsonValue;
    };

/** A row of the history, as `GET …/changes` returns it. */
export interface FeatureChangeView {
  readonly id: string;
  readonly featureKey: string;
  readonly kind: 'change' | 'rollback';
  readonly source: 'agent_approval' | 'rest_catalog' | 'rest_flags' | 'settings_api';
  readonly targets: readonly FeatureChangeTargetView[];
  readonly reason: string | null;
  readonly actorType: 'user' | 'api_key';
  readonly requestedByAgent: string | null;
  readonly revertsChangeId: string | null;
  readonly createdAt: string;
}

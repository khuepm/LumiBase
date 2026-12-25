import type {
  FeatureFinding,
  FeatureRemediationActor,
} from '../feature-catalog/descriptor';
import type { SloReport } from './slo';

/**
 * Site doctor (`.kiro/specs/site-doctor`, E10): one answer to "is this site
 * healthy, what is missing, who can fix it". A finding is the feature
 * catalog's `FeatureFinding` plus where it comes from and what to do next.
 */

export const DOCTOR_CAPABILITIES = ['llm', 'queue', 'search', 'email', 'storage', 'cache'] as const;
export type DoctorCapability = (typeof DOCTOR_CAPABILITIES)[number];

/**
 * What is known about a capability. Only a real call that succeeded makes it
 * `verified`; `configured` means the configuration was seen and nothing more.
 */
export type DoctorEvidence = 'not_configured' | 'unknown' | 'configured' | 'verified' | 'failed';

export interface CapabilityStatus {
  readonly capability: DoctorCapability;
  readonly evidence: DoctorEvidence;
  /** When the call was made. Only with `verified` or `failed`. */
  readonly verifiedAt?: string;
  readonly verifiedBy?: 'read_probe' | 'active_probe';
  /** `available`: a person can run a probe that costs money or has a side effect. */
  readonly probe: 'none' | 'available';
}

/**
 * Where a finding comes from: `platform`, `flows`, `forms`, `intents`, the
 * verify of one catalog feature, or a source another module registered.
 */
export type DoctorSource =
  | 'platform'
  | 'flows'
  | 'forms'
  | 'intents'
  | 'catalog'
  | `feature:${string}`
  | `module:${string}`;

export interface DoctorNextStep {
  readonly actor: FeatureRemediationActor;
  readonly hint: string;
  /** Only when `actor` is `agent`: the skill to propose the fix with. */
  readonly skill?: string;
  /** Docs page relative to `docs/en/`. */
  readonly docs?: string;
}

export interface DoctorFinding extends Omit<FeatureFinding, 'remediation'> {
  /**
   * `<area>:<CODE>[:<subject>]`, the same for the same problem in every
   * report, whichever source saw it. The area is a feature key, `platform`,
   * `intents` or `module:<name>`.
   */
  readonly id: string;
  readonly source: DoctorSource;
  readonly nextStep: DoctorNextStep;
  /** Notifications for this code are switched off on the site. */
  readonly muted?: true;
}

export interface DoctorReport {
  /** `complete` and no blocker. */
  readonly ok: boolean;
  /** Every source answered in full. */
  readonly complete: boolean;
  readonly checkedAt: string;
  readonly capabilities: readonly CapabilityStatus[];
  readonly findings: readonly DoctorFinding[];
  /** `null`: the intents could not be read (then `complete` is false). */
  readonly slo: SloReport | null;
  readonly alerts: {
    readonly enabled: boolean;
    readonly open: number;
    readonly lastSweepAt: string | null;
  };
}

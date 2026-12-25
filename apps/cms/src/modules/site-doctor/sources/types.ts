import type { FeatureFinding, FeatureFindingSeverity, FeatureRemediation } from '@lumibase/contracts/feature-catalog';
import type { CapabilityStatus, DoctorNextStep, SloReport } from '@lumibase/contracts/site-doctor';
import type { Database } from '@lumibase/database';
import type { RuntimeContext } from '@lumibase/runtime';
import type { FeatureCatalogService } from '../../feature-catalog/service';

/**
 * How a module reports to the site doctor: define a source, add it to
 * `registry.ts`. The doctor runs it, gives every finding an id and a next step,
 * filters its data, and alerts on it.
 */

/** What the doctor knows about a finding code. */
export interface DoctorCodeSpec {
  /** Absent: the source decides. */
  readonly severity?: FeatureFindingSeverity;
  /** Used when the finding has no `remediation`; `skill` and `docs` always come from here. */
  readonly nextStep: DoctorNextStep;
  /** The only keys of `data` that leave the server. */
  readonly dataKeys: readonly string[];
}

export interface DoctorSourceContext {
  /**
   * The site's connection inside a READ ONLY transaction, or the system
   * connection for an `operator` source.
   */
  readonly db: Database;
  /** `null` for an `operator` source. */
  readonly siteId: string | null;
  readonly env: Readonly<Record<string, unknown>>;
  readonly runtime?: RuntimeContext;
  readonly now: Date;
  /** Absent in a sweep or a queued run. */
  readonly request?: { readonly clientIp: string };
}

/**
 * One problem, not one record: a source with many records of the same problem
 * reports it once, with a count in `data`. `target` tells two findings with the
 * same code apart; without it (or `data.name`, `data.provider`, `data.feature`)
 * the second one is dropped.
 */
export type SourceFinding = Omit<FeatureFinding, 'remediation'> & { readonly remediation?: FeatureRemediation };

export interface DoctorSourceDefinition<TContext extends DoctorSourceContext = DoctorSourceContext> {
  /** `module:<name>`; the names without a prefix are the doctor's own. */
  readonly id: string;
  /**
   * `operator`: about the whole deployment. Never runs for a site, so nothing
   * it finds can reach a site report, an agent or an alert.
   */
  readonly audience: 'site' | 'operator';
  /** Every code the source can report, `CHECK_ERROR` aside. */
  readonly codes: Readonly<Record<string, DoctorCodeSpec>>;
  /** Milliseconds; default {@link SOURCE_LIMIT_MS}. */
  readonly limitMs?: number;
  /** `false`: skipped without a finding, for a feature that is off. */
  readonly applies?: (ctx: TContext) => Promise<boolean>;
  /**
   * Read-only. May throw: that becomes a `CHECK_ERROR` finding. A source that
   * could only look at a part returns a `CHECK_ERROR` finding itself; either
   * way the report is incomplete and alerts of the source stay as they are.
   */
  readonly collect: (ctx: TContext) => Promise<readonly SourceFinding[]>;
}

export const SOURCE_LIMIT_MS = 3_000;
/** What a source reports beyond this is dropped, and the report is incomplete. */
export const SOURCE_MAX_FINDINGS = 50;

/** What the doctor's own sources get on top. */
export interface CoreSourceContext extends DoctorSourceContext {
  readonly siteId: string;
  readonly features: FeatureCatalogService;
  readonly slo: () => Promise<SloReport>;
  readonly capabilities: () => Promise<readonly CapabilityFact[]>;
}

/** A capability and the finding it gives, if any. */
export interface CapabilityFact {
  readonly status: CapabilityStatus;
  readonly findings: readonly SourceFinding[];
}

export interface CoreSourceFinding extends SourceFinding {
  /** The feature it is about, when the source covers several. */
  readonly feature?: string;
}

export interface CoreSourceDefinition extends DoctorSourceDefinition<CoreSourceContext> {
  /** Runs outside the read-only transaction: it opens its own, or reads no table. */
  readonly ownConnection?: true;
  readonly collect: (ctx: CoreSourceContext) => Promise<readonly CoreSourceFinding[]>;
}

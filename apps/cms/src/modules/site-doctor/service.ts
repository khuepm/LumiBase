import type { DoctorFinding, DoctorReport, DoctorSource, SloReport } from '@lumibase/contracts/site-doctor';
import { formatSafeError } from '@lumibase/contracts/utils';
import type { Database } from '@lumibase/database';
import type { RuntimeContext } from '@lumibase/runtime';
import { sloReport } from '../../services/intent-slo';
import { CheckTimeout, runReadOnly } from '../feature-catalog/checks';
import { runtimeProviderProbe } from '../feature-catalog/provider-probe';
import { FeatureCatalogService } from '../feature-catalog/service';
import { capabilityFacts } from './capabilities';
import { UNKNOWN_CODE } from './codes';
import { SiteDoctorError } from './errors';
import { readSiteDoctorSettings, type SiteDoctorSettings } from './settings';
import { DOCTOR_SOURCES, type DoctorSourceRegistry } from './sources/registry';
import { SOURCE_LIMIT_MS, SOURCE_MAX_FINDINGS, type CoreSourceContext, type CoreSourceDefinition, type CoreSourceFinding } from './sources/types';

export interface SiteDoctorDeps {
  /** The site's connection. */
  readonly db: Database;
  /** Reads the accepted release manifest and the organization's defaults. */
  readonly systemDb: Database;
  readonly siteId: string;
  readonly env: Readonly<Record<string, unknown>>;
  readonly runtime?: RuntimeContext;
  /** Absent in a sweep or a queued run. */
  readonly clientIp?: string;
  readonly now?: () => Date;
  readonly registry?: DoctorSourceRegistry;
}

/** The report, and what only the server needs to know about it. */
export interface SiteDoctorInspection {
  readonly report: DoctorReport;
  /**
   * Areas that were not checked in full: that a finding is missing from one of
   * these does not mean the problem is gone.
   */
  readonly incompleteAreas: ReadonlySet<string>;
  readonly settings: SiteDoctorSettings;
}

const SEVERITY_ORDER = { blocker: 0, warning: 1, info: 2 } as const;
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The first part of a finding's id: two sources that look at one feature share it. */
const areaOf = (sourceId: string, finding: CoreSourceFinding) => finding.feature ?? sourceId;

/** What tells two findings with one code apart. Read before the data is filtered. */
function subjectOf({ code, check, target, data }: CoreSourceFinding): string | undefined {
  if (code === 'CHECK_ERROR') return check;
  if (target !== undefined) return target;
  return [data?.name, data?.provider, data?.feature].find((value) => typeof value === 'string');
}

const checkError = (check: string, reason: string, message = 'The check could not be completed.'): CoreSourceFinding => ({
  code: 'CHECK_ERROR', severity: 'warning', check, message, data: { reason },
});

/** One read-only answer to "is this site healthy, what is missing, who can fix it". */
export class SiteDoctorService {
  constructor(private readonly deps: SiteDoctorDeps) {}

  async report(): Promise<DoctorReport> {
    return (await this.inspect()).report;
  }

  async inspect(): Promise<SiteDoctorInspection> {
    const { db, siteId } = this.deps;
    const now = this.deps.now?.() ?? new Date();
    const registry = this.deps.registry ?? DOCTOR_SOURCES;
    const settings = await runReadOnly(db, SOURCE_LIMIT_MS, (tx) => readSiteDoctorSettings(tx, siteId)).catch((err: unknown) => {
      console.error('[site-doctor] site database not readable', { siteId, error: formatSafeError(err) });
      throw new SiteDoctorError('SITE_DOCTOR_UNAVAILABLE', 'The database of the site cannot be read.');
    });

    const slo = runReadOnly(db, SOURCE_LIMIT_MS, (tx) => sloReport(tx, siteId, settings.sloThreshold));
    const capabilities = capabilityFacts(this.deps);
    // The sources await both and report a failure; nobody else has to.
    slo.catch(() => {});
    capabilities.catch(() => {});
    const context = this.context(now, { slo: () => slo, capabilities: () => capabilities });

    // Filtered before anything runs: an operator source must never see a site's request.
    const sources = registry.sources.filter((source) => source.audience === 'site');
    const collected = await Promise.all(sources.map(async (source) => ({ source, findings: await this.collect(source, context) })));

    const findings = new Map<string, DoctorFinding>();
    const incompleteAreas = new Set<string>();
    for (const { source, findings: found } of collected) {
      for (const finding of found) {
        const area = areaOf(source.id, finding);
        if (finding.code === 'CHECK_ERROR') {
          incompleteAreas.add(area);
          // The source as a whole failed: any feature may have findings nobody saw.
          if (area === 'catalog') for (const key of context.features.keys()) incompleteAreas.add(key);
        }
        const described = this.describe(registry, settings, source.id, area, finding);
        if (!findings.has(described.id)) findings.set(described.id, described);
      }
    }
    const sorted = [...findings.values()].sort(
      (a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || byText(a.source, b.source) || byText(a.id, b.id),
    );
    const complete = incompleteAreas.size === 0;
    const report: DoctorReport = {
      ok: complete && !sorted.some((finding) => finding.severity === 'blocker'),
      complete,
      checkedAt: now.toISOString(),
      capabilities: await capabilities.then((facts) => facts.map(({ status }) => status), () => []),
      findings: sorted,
      slo: await slo.catch((): SloReport | null => null),
      alerts: { enabled: false, open: 0, lastSweepAt: null },
    };
    return { report, incompleteAreas, settings };
  }

  private context(now: Date, facts: Pick<CoreSourceContext, 'slo' | 'capabilities'>): CoreSourceContext {
    const deps = this.deps;
    const { db, siteId, env, runtime, clientIp } = deps;
    return {
      db, siteId, env, runtime, now, ...facts,
      ...(clientIp === undefined ? {} : { request: { clientIp } }),
      features: new FeatureCatalogService({
        db,
        get systemDb() {
          return deps.systemDb;
        },
        siteId,
        cache: runtime?.cache,
        env,
        probeProvider: runtime && runtimeProviderProbe(runtime, env),
        now: () => now,
      }),
    };
  }

  /** Never rejects: a source that throws or hangs is one finding, and the others still count. */
  private async collect(source: CoreSourceDefinition, context: CoreSourceContext): Promise<readonly CoreSourceFinding[]> {
    const limitMs = source.limitMs ?? SOURCE_LIMIT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new CheckTimeout()), limitMs);
    });
    const work = (async () => {
      if (source.applies && !(await source.applies(context))) return [];
      return source.ownConnection
        ? source.collect(context)
        : runReadOnly(context.db, limitMs, (tx) => source.collect({ ...context, db: tx }));
    })();
    // The loser of the race may still reject; nobody is waiting for it.
    work.catch(() => {});
    try {
      const findings = await Promise.race([work, timeout]);
      if (findings.length <= SOURCE_MAX_FINDINGS) return findings;
      return [
        ...findings.slice(0, SOURCE_MAX_FINDINGS),
        checkError(`${source.id}.collect`, 'truncated', 'The source has more findings than are shown.'),
      ];
    } catch (err) {
      const reason = err instanceof CheckTimeout ? 'timeout' : 'error';
      console.warn('[site-doctor] source failed', { siteId: this.deps.siteId, source: source.id, reason, error: formatSafeError(err) });
      return [checkError(`${source.id}.collect`, reason)];
    } finally {
      clearTimeout(timer);
    }
  }

  private describe(
    registry: DoctorSourceRegistry,
    settings: SiteDoctorSettings,
    sourceId: string,
    area: string,
    finding: CoreSourceFinding,
  ): DoctorFinding {
    const { code, message, check, target, remediation } = finding;
    const known = Object.hasOwn(registry.codes, code) ? registry.codes[code] : undefined;
    if (!known) console.warn('[site-doctor] unknown finding code', { source: sourceId, code });
    const spec = known ?? UNKNOWN_CODE;
    const subject = subjectOf(finding);
    const data = Object.entries(finding.data ?? {}).filter(([key]) => spec.dataKeys.includes(key));
    return {
      id: [area, code, ...(subject === undefined ? [] : [subject])].join(':'),
      source: (finding.feature === undefined ? sourceId : `feature:${finding.feature}`) as DoctorSource,
      code,
      severity: spec.severity ?? finding.severity,
      message,
      check,
      ...(target === undefined ? {} : { target }),
      ...(data.length === 0 ? {} : { data: Object.fromEntries(data) }),
      // A remediation written for this case beats the general one, but only
      // the spec names a skill, and only for an agent.
      nextStep: known && remediation
        ? { ...(remediation.actor === spec.nextStep.actor ? spec.nextStep : {}), actor: remediation.actor, hint: remediation.hint }
        : spec.nextStep,
      ...(settings.mutedCodes.includes(code) ? { muted: true as const } : {}),
    };
  }
}

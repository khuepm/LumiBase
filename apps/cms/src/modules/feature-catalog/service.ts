import type {
  FeatureCheckPhase,
  FeatureDetail,
  FeatureFinding,
  FeaturePreflightResult,
  FeatureRuntimeProvider,
  FeatureSwitchView,
  FeatureVerifyResult,
  FeatureView,
} from '@lumibase/contracts/feature-catalog';
import { settings, type Database } from '@lumibase/database';
import type { CacheProvider } from '@lumibase/runtime';
import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { RELEASE_FLAGS, type ReleaseFlagDefinition } from '../release-flags/registry';
import { pickReleaseEnv } from '../release-flags/gate';
import { loadInstanceReleaseInputs, type InstanceReleaseInputs } from '../release-flags/service';
import { readMigrationStatus } from '../upgrade/service';
import { managedSettingsKeys, type FeatureCatalog } from './catalog';
import {
  changeFingerprint,
  changeTargets,
  snapshotOf,
  storedValue,
  withTargets,
  type FeatureChangeInput,
  type FeatureSnapshot,
  type StoredSettings,
} from './change';
import {
  CHECKS_TOTAL_LIMIT_MS,
  configValues,
  coreFindings,
  customFindings,
  isFeatureEnabled,
  switchValues,
  type FeatureRequirementFacts,
} from './checks';
import { FeatureCatalogError } from './errors';
import type { ProviderProbe } from './provider-probe';
import { FEATURE_CATALOG } from './registry';
import type { CmsFeatureDescriptor } from './types';

export interface FeatureCatalogDeps {
  /** The site's connection. */
  readonly db: Database;
  /** Reads the accepted release manifest and the organization's defaults. */
  readonly systemDb: Database;
  readonly siteId: string;
  readonly cache?: CacheProvider | null;
  readonly env: Readonly<Record<string, unknown>>;
  /** Whether a runtime provider is configured. Absent → unknown. */
  readonly probeProvider?: ProviderProbe;
  readonly now?: () => Date;
  readonly catalog?: FeatureCatalog;
  readonly registry?: ReadonlyMap<string, ReleaseFlagDefinition>;
}

/** What a decision depends on besides the site's settings. */
export interface FeatureInstanceInputs {
  readonly release: InstanceReleaseInputs;
  readonly facts: FeatureRequirementFacts;
}

const isOk = (findings: readonly FeatureFinding[]) => findings.every((finding) => finding.severity !== 'blocker');

/** Reads the feature catalog together with the state of one site. */
export class FeatureCatalogService {
  protected readonly catalog: FeatureCatalog;
  protected readonly registry: ReadonlyMap<string, ReleaseFlagDefinition>;

  constructor(protected readonly deps: FeatureCatalogDeps) {
    this.catalog = deps.catalog ?? FEATURE_CATALOG;
    this.registry = deps.registry ?? RELEASE_FLAGS;
  }

  /** The key of every feature, on or off. */
  keys(): string[] {
    return [...this.catalog.keys()];
  }

  async list(): Promise<FeatureView[]> {
    const snapshot = await this.snapshot();
    return [...this.catalog.values()].map((feature) => this.view(feature, snapshot));
  }

  async get(key: string): Promise<FeatureDetail> {
    const feature = this.feature(key);
    const view = this.view(feature, await this.snapshot());
    return {
      ...view,
      config: view.config.map((field, index) => ({
        ...field,
        schema: z.toJSONSchema(feature.config[index]!.schema, { io: 'input' }),
      })),
      requires: feature.requires,
      checks: feature.checks.map(({ id, title, phases }) => ({ id, title, phases })),
    };
  }

  /** Check a change without making it; without a change, check what the feature needs. Read-only. */
  async preflight(key: string, change?: FeatureChangeInput, opts: { agent?: boolean } = {}): Promise<FeaturePreflightResult> {
    const feature = this.feature(key);
    const parsed = change && changeTargets(feature, change, this.registry);
    const targets = parsed?.targets ?? [];
    const [instance, settingsNow] = await Promise.all([this.instanceInputs(feature), this.readSettings(this.deps.db)]);
    const current = snapshotOf(settingsNow, instance.release, this.registry);
    const proposed = snapshotOf(withTargets(settingsNow, targets), instance.release, this.registry);
    const findings = [
      ...coreFindings({ feature, catalog: this.catalog, phase: 'preflight', current, proposed, change: parsed, facts: instance.facts, agent: opts.agent }),
      ...(await this.customFindings(feature, 'preflight', current, proposed)),
    ];
    return {
      ok: isOk(findings),
      findings,
      fingerprint: await changeFingerprint({ siteId: this.deps.siteId, feature: key, settings: settingsNow, targets }),
      effective: {
        enabled: isFeatureEnabled(feature, proposed.flags),
        flags: switchValues(feature, proposed),
        config: configValues(feature, proposed),
      },
    };
  }

  /** Whether the feature works as it is set up now. A feature that is off has nothing to verify. Read-only. */
  async verify(key: string): Promise<FeatureVerifyResult> {
    const feature = this.feature(key);
    const [instance, settingsNow] = await Promise.all([this.instanceInputs(feature), this.readSettings(this.deps.db)]);
    const current = snapshotOf(settingsNow, instance.release, this.registry);
    const findings: FeatureFinding[] = isFeatureEnabled(feature, current.flags)
      ? await this.verifyFindings(feature, current, instance.facts)
      : [{ code: 'FEATURE_DISABLED_NOTHING_TO_VERIFY', severity: 'info', check: 'core.enabled', message: 'The feature is off, so there is nothing to verify.' }];
    return { ok: isOk(findings), findings, checkedAt: this.now().toISOString() };
  }

  /**
   * The findings `verify` gives for every feature that is on, from one reading
   * of the settings and the deployment. What `totalLimitMs` leaves no time for
   * is a `CHECK_ERROR` of its feature. Read-only.
   */
  async verifyEnabled(opts: { totalLimitMs?: number } = {}): Promise<ReadonlyMap<string, readonly FeatureFinding[]>> {
    const deadline = Date.now() + (opts.totalLimitMs ?? CHECKS_TOTAL_LIMIT_MS);
    const features = [...this.catalog.values()];
    const [instance, settingsNow] = await Promise.all([this.instanceInputs(...features), this.readSettings(this.deps.db)]);
    const current = snapshotOf(settingsNow, instance.release, this.registry);
    const result = new Map<string, readonly FeatureFinding[]>();
    for (const feature of features) {
      if (!isFeatureEnabled(feature, current.flags)) continue;
      result.set(feature.key, await this.verifyFindings(feature, current, instance.facts, deadline - Date.now()));
    }
    return result;
  }

  private async verifyFindings(
    feature: CmsFeatureDescriptor,
    current: FeatureSnapshot,
    facts: FeatureRequirementFacts,
    totalLimitMs?: number,
  ): Promise<FeatureFinding[]> {
    return [
      ...coreFindings({ feature, catalog: this.catalog, phase: 'verify', current, proposed: current, facts }),
      ...(await this.customFindings(feature, 'verify', current, current, totalLimitMs)),
    ];
  }

  /** Whether a release flag is in effect on the site. */
  async isFlagEnabled(key: string): Promise<boolean> {
    return (await this.snapshot()).flags.get(key)?.enabled === true;
  }

  protected async snapshot(): Promise<FeatureSnapshot> {
    const [release, stored] = await Promise.all([this.releaseInputs(), this.readSettings(this.deps.db)]);
    return snapshotOf(stored, release, this.registry);
  }

  protected now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  protected feature(key: string): CmsFeatureDescriptor {
    const feature = this.catalog.get(key);
    if (!feature) throw new FeatureCatalogError('FEATURE_NOT_FOUND', 'No feature has this key.');
    return feature;
  }

  /**
   * Every settings object the catalog reads, in one uncached query, so a
   * reader never sees a switch from before a change next to a config value
   * from after it.
   */
  protected async readSettings(db: Database, opts: { forUpdate?: boolean } = {}): Promise<StoredSettings> {
    const query = db
      .select({ key: settings.key, value: settings.value })
      .from(settings)
      .where(
        and(eq(settings.siteId, this.deps.siteId), inArray(settings.key, [...managedSettingsKeys(this.catalog, this.registry)])),
      )
      // One order for everybody who locks several rows.
      .orderBy(settings.key);
    const rows = await (opts.forUpdate ? query.for('update') : query);
    return new Map(rows.map((row) => [row.key, row.value]));
  }

  protected releaseInputs(): Promise<InstanceReleaseInputs> {
    const { systemDb, cache, siteId, env } = this.deps;
    return loadInstanceReleaseInputs({ systemDb, cache, siteId, env: pickReleaseEnv(env), registry: this.registry });
  }

  /** Only asks for what the features declare they need. */
  protected async instanceInputs(...features: CmsFeatureDescriptor[]): Promise<FeatureInstanceInputs> {
    const migrations = features.flatMap(({ requires }) => requires.migrations ?? []);
    const env = features.flatMap(({ requires }) => requires.env ?? []);
    const providers = new Set(features.flatMap(({ requires }) => requires.providers ?? []));
    const [release, migrationStatus, probed] = await Promise.all([
      this.releaseInputs(),
      migrations.length > 0 ? readMigrationStatus(this.deps.systemDb) : null,
      Promise.all([...providers].map(async (name) => [name, await this.probe(name)] as const)),
    ]);
    return {
      release,
      facts: {
        pendingMigrations: migrationStatus?.pending ?? null,
        missingEnv: env.map(({ name }) => name).filter((name) => !this.hasEnv(name)),
        providers: new Map(probed),
      },
    };
  }

  protected customFindings(
    feature: CmsFeatureDescriptor,
    phase: FeatureCheckPhase,
    current: FeatureSnapshot,
    proposed: FeatureSnapshot,
    totalLimitMs?: number,
  ): Promise<FeatureFinding[]> {
    return customFindings({
      feature,
      totalLimitMs,
      db: this.deps.db,
      context: {
        siteId: this.deps.siteId,
        phase,
        flags: current.flags,
        config: configValues(feature, proposed),
        proposed: switchValues(feature, proposed),
        hasEnv: (name) => this.hasEnv(name),
        hasProvider: async (name) => (await this.probe(name)) === true,
        now: this.now(),
      },
    });
  }

  private async probe(name: FeatureRuntimeProvider): Promise<boolean | null> {
    return (await this.deps.probeProvider?.(name)) ?? null;
  }

  /** Bindings first, then `process.env`, like the release variables. */
  private hasEnv(name: string): boolean {
    const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
    return [this.deps.env[name], proc?.[name]].some((value) => typeof value === 'string' && value.trim() !== '');
  }

  protected view(feature: CmsFeatureDescriptor, snapshot: FeatureSnapshot): FeatureView {
    const flag = feature.flag === undefined ? null : this.switchView(feature.flag, snapshot);
    return {
      key: feature.key,
      title: feature.title,
      description: feature.description,
      owner: feature.owner,
      schemaVersion: feature.schemaVersion,
      docs: feature.docs,
      enabled: isFeatureEnabled(feature, snapshot.flags),
      flag,
      subFlags: (feature.subFlags ?? []).map((key) => this.switchView(key, snapshot)),
      config: feature.config.map((field) => {
        const stored = storedValue(snapshot.settings, field);
        return {
          id: field.id,
          description: field.description,
          value: stored === undefined ? field.default : stored,
          isDefault: stored === undefined,
          agentProposable: field.agentProposable,
        };
      }),
      dependsOn: feature.dependsOn,
      disable: feature.disable,
    };
  }

  private switchView(key: string, snapshot: FeatureSnapshot): FeatureSwitchView {
    const def = this.registry.get(key)!;
    const humanOnly = def.humanOnly === true;
    return {
      ...snapshot.flags.get(key)!,
      description: def.description,
      siteToggle: def.siteToggle,
      humanOnly,
      agentProposable: def.siteToggle && !humanOnly,
    };
  }
}

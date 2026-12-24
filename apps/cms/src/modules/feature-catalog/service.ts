import type {
  FeatureCheckPhase,
  FeatureFinding,
  FeatureRuntimeProvider,
  JsonValue,
} from '@lumibase/contracts/feature-catalog';
import { settings, type Database } from '@lumibase/database';
import type { CacheProvider } from '@lumibase/runtime';
import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { RELEASE_FLAGS, type ReleaseFlagDefinition } from '../release-flags/registry';
import type { ReleaseFlagState } from '../release-flags/resolver';
import { loadInstanceReleaseInputs, releaseEnvFromRecord, type InstanceReleaseInputs } from '../release-flags/service';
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

export interface FeatureSwitchView extends ReleaseFlagState {
  readonly description: string;
  /** Site admins may change it. */
  readonly siteToggle: boolean;
  /** Loosens the approval gate: only a signed-in person may switch it on. */
  readonly humanOnly: boolean;
  readonly agentProposable: boolean;
}

export interface FeatureConfigView {
  readonly id: string;
  readonly description: string;
  /** The stored value as it is, valid or not, or the declared default when the field is absent. */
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
  readonly dependsOn: CmsFeatureDescriptor['dependsOn'];
  readonly disable: CmsFeatureDescriptor['disable'];
}

export interface FeatureDetail extends Omit<FeatureView, 'config'> {
  /** With the JSON Schema a new value has to match. */
  readonly config: readonly (FeatureConfigView & { readonly schema: unknown })[];
  readonly requires: CmsFeatureDescriptor['requires'];
  readonly checks: readonly { readonly id: string; readonly title: string; readonly phases: readonly FeatureCheckPhase[] }[];
}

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

export interface FeatureEffective {
  readonly enabled: boolean;
  /** Switches as they take effect. */
  readonly flags: Readonly<Record<string, boolean>>;
  readonly config: Readonly<Record<string, JsonValue>>;
}

export interface PreflightResult {
  /** No finding is a blocker. */
  readonly ok: boolean;
  readonly findings: readonly FeatureFinding[];
  /** Send it back with the change: it is refused if a value it is about has changed since. */
  readonly fingerprint: string;
  /** The feature after the change. */
  readonly effective: FeatureEffective;
}

export interface VerifyResult {
  readonly ok: boolean;
  readonly findings: readonly FeatureFinding[];
  readonly checkedAt: string;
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
  async preflight(key: string, change?: FeatureChangeInput, opts: { agent?: boolean } = {}): Promise<PreflightResult> {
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
  async verify(key: string): Promise<VerifyResult> {
    const feature = this.feature(key);
    const [instance, settingsNow] = await Promise.all([this.instanceInputs(feature), this.readSettings(this.deps.db)]);
    const current = snapshotOf(settingsNow, instance.release, this.registry);
    const findings: FeatureFinding[] = isFeatureEnabled(feature, current.flags)
      ? [
          ...coreFindings({ feature, catalog: this.catalog, phase: 'verify', current, proposed: current, facts: instance.facts }),
          ...(await this.customFindings(feature, 'verify', current, current)),
        ]
      : [{ code: 'FEATURE_DISABLED_NOTHING_TO_VERIFY', severity: 'info', check: 'core.enabled', message: 'The feature is off, so there is nothing to verify.' }];
    return { ok: isOk(findings), findings, checkedAt: this.now().toISOString() };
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
    return loadInstanceReleaseInputs({ systemDb, cache, siteId, env: releaseEnvFromRecord(env), registry: this.registry });
  }

  /** Only asks for what the feature declares it needs. */
  protected async instanceInputs(feature: CmsFeatureDescriptor): Promise<FeatureInstanceInputs> {
    const { migrations, env, providers } = feature.requires;
    const [release, migrationStatus, probed] = await Promise.all([
      this.releaseInputs(),
      migrations?.length ? readMigrationStatus(this.deps.systemDb) : null,
      Promise.all((providers ?? []).map(async (name) => [name, await this.probe(name)] as const)),
    ]);
    return {
      release,
      facts: {
        pendingMigrations: migrationStatus?.pending ?? null,
        missingEnv: (env ?? []).map(({ name }) => name).filter((name) => !this.hasEnv(name)),
        providers: new Map(probed),
      },
    };
  }

  protected customFindings(
    feature: CmsFeatureDescriptor,
    phase: FeatureCheckPhase,
    current: FeatureSnapshot,
    proposed: FeatureSnapshot,
  ): Promise<FeatureFinding[]> {
    return customFindings({
      feature,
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

import type { FeatureCheckPhase, JsonValue } from '@lumibase/contracts/feature-catalog';
import { settings, type Database } from '@lumibase/database';
import type { CacheProvider } from '@lumibase/runtime';
import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { RELEASE_FLAGS, type ReleaseFlagDefinition } from '../release-flags/registry';
import type { ReleaseFlagState } from '../release-flags/resolver';
import { evaluateReleaseFlags, releaseEnvFromRecord } from '../release-flags/service';
import { asRecord, composeSiteValues } from '../release-flags/storage';
import { managedSettingsKeys, type FeatureCatalog } from './catalog';
import { FEATURE_CATALOG } from './registry';
import type { CmsFeatureDescriptor } from './types';

export type FeatureCatalogErrorCode = 'FEATURE_NOT_FOUND';

export class FeatureCatalogError extends Error {
  constructor(
    readonly code: FeatureCatalogErrorCode,
    message: string,
    readonly status: 404,
  ) {
    super(message);
    this.name = 'FeatureCatalogError';
  }
}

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
  readonly catalog?: FeatureCatalog;
  readonly registry?: ReadonlyMap<string, ReleaseFlagDefinition>;
}

/** What a site has stored and what the release flags make of it, read at one moment. */
export interface FeatureSnapshot {
  /** Stored objects by settings key. */
  readonly settings: ReadonlyMap<string, unknown>;
  readonly flags: ReadonlyMap<string, ReleaseFlagState>;
}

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

  protected feature(key: string): CmsFeatureDescriptor {
    const feature = this.catalog.get(key);
    if (!feature) throw new FeatureCatalogError('FEATURE_NOT_FOUND', 'No feature has this key.', 404);
    return feature;
  }

  /**
   * One uncached settings query serves both the switches and the config, so a
   * reader never sees a switch from before a change next to a config value
   * from after it.
   */
  protected async snapshot(): Promise<FeatureSnapshot> {
    const { db, systemDb, siteId, cache, env } = this.deps;
    const rows = await db
      .select({ key: settings.key, value: settings.value })
      .from(settings)
      .where(and(eq(settings.siteId, siteId), inArray(settings.key, [...managedSettingsKeys(this.catalog, this.registry)])));
    const stored = new Map<string, unknown>(rows.map((row) => [row.key, row.value]));
    const flags = await evaluateReleaseFlags({
      db,
      systemDb,
      cache,
      siteId,
      env: releaseEnvFromRecord(env),
      registry: this.registry,
      siteValues: composeSiteValues(stored, this.registry),
    });
    return { settings: stored, flags };
  }

  private view(feature: CmsFeatureDescriptor, snapshot: FeatureSnapshot): FeatureView {
    const flag = feature.flag === undefined ? null : this.switchView(feature.flag, snapshot);
    return {
      key: feature.key,
      title: feature.title,
      description: feature.description,
      owner: feature.owner,
      schemaVersion: feature.schemaVersion,
      docs: feature.docs,
      enabled: flag?.enabled ?? true,
      flag,
      subFlags: (feature.subFlags ?? []).map((key) => this.switchView(key, snapshot)),
      config: feature.config.map((field) => {
        const object = asRecord(snapshot.settings.get(field.settingsKey));
        const isDefault = !Object.hasOwn(object, field.field);
        return {
          id: field.id,
          description: field.description,
          value: isDefault ? field.default : (object[field.field] as JsonValue),
          isDefault,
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

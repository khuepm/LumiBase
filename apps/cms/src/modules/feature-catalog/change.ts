import type { FeatureConfigField, JsonValue } from '@lumibase/contracts/feature-catalog';
import { SITE_RELEASE_FLAGS_SETTINGS_KEY, type ReleaseFlagDefinition } from '../release-flags/registry';
import type { ReleaseFlagState } from '../release-flags/resolver';
import { resolveReleaseFlags, type InstanceReleaseInputs } from '../release-flags/service';
import { asRecord, composeSiteValues } from '../release-flags/storage';
import { canonicalJson, sha256Hex } from '../../services/environments/base';
import { featureFlagKeys } from './catalog';
import { FeatureCatalogError } from './errors';
import type { CmsFeatureDescriptor } from './types';

/** What somebody wants to change on one feature. */
export interface FeatureChangeInput {
  /** Release-flag key → on, off, or `null` to forget the site's choice. */
  readonly flags?: Readonly<Record<string, boolean | null>>;
  /** Config field id → new value. `null` is a value, allowed where the field's schema allows it. */
  readonly config?: Readonly<Record<string, JsonValue>>;
  /** Config field ids to remove, so the feature falls back to the declared default. */
  readonly unset?: readonly string[];
}

/** One field of one settings object a change writes. `value` absent → remove the field. */
export type FeatureTarget = {
  readonly settingsKey: string;
  readonly field: string;
  /** The release-flag key or the config field id. */
  readonly id: string;
  readonly value?: JsonValue;
} & ({ readonly type: 'flag'; readonly def: ReleaseFlagDefinition } | { readonly type: 'config'; readonly config: FeatureConfigField });

/** Stored settings objects by settings key. */
export type StoredSettings = ReadonlyMap<string, unknown>;

/** What a site has stored and what the release flags make of it, read at one moment. */
export interface FeatureSnapshot {
  readonly settings: StoredSettings;
  readonly flags: ReadonlyMap<string, ReleaseFlagState>;
}

/** Turn a change into targets. Names that are not part of the feature are returned, not thrown. */
export function changeTargets(
  feature: CmsFeatureDescriptor,
  change: FeatureChangeInput,
  registry: ReadonlyMap<string, ReleaseFlagDefinition>,
): { targets: FeatureTarget[]; unknown: string[] } {
  const targets: FeatureTarget[] = [];
  const unknown: string[] = [];
  const ownFlags = featureFlagKeys(feature);
  for (const [key, value] of Object.entries(change.flags ?? {})) {
    if (!ownFlags.includes(key)) {
      unknown.push(key);
      continue;
    }
    targets.push(flagTarget(registry.get(key)!, value));
  }
  const configTarget = (id: string, value: { value: JsonValue } | Record<never, never>) => {
    const config = feature.config.find((field) => field.id === id);
    if (!config) unknown.push(id);
    else targets.push({ type: 'config', id, config, settingsKey: config.settingsKey, field: config.field, ...value });
  };
  for (const [id, value] of Object.entries(change.config ?? {})) configTarget(id, { value });
  for (const id of new Set(change.unset ?? [])) {
    if (Object.hasOwn(change.config ?? {}, id)) {
      throw new FeatureCatalogError('VALIDATION', 'A config field cannot be both set and unset in one change.');
    }
    configTarget(id, {});
  }
  return { targets, unknown };
}

/** Everything of a feature that lives in one settings object, with the values `settings` holds. */
export function targetsStoredIn(
  feature: CmsFeatureDescriptor,
  settingsKey: string,
  settings: StoredSettings,
  registry: ReadonlyMap<string, ReleaseFlagDefinition>,
): FeatureTarget[] {
  const targets: FeatureTarget[] = [
    ...featureFlagKeys(feature).map((key) => flagTarget(registry.get(key)!, null)),
    ...feature.config.map((config): FeatureTarget => ({ type: 'config', id: config.id, config, settingsKey: config.settingsKey, field: config.field })),
  ];
  return targets
    .filter((target) => target.settingsKey === settingsKey)
    .map((target) => {
      const value = storedValue(settings, target);
      return value === undefined ? target : { ...target, value };
    });
}

function flagTarget(def: ReleaseFlagDefinition, value: boolean | null): FeatureTarget {
  return {
    type: 'flag',
    id: def.key,
    def,
    settingsKey: def.siteSetting?.key ?? SITE_RELEASE_FLAGS_SETTINGS_KEY,
    field: def.siteSetting?.field ?? def.key,
    ...(value === null ? {} : { value }),
  };
}

/**
 * The value stored for a target, exactly as stored; `undefined` when the field
 * is absent. Not what the feature's reader makes of it: history and rollback
 * must compare and restore what is really there.
 */
export function storedValue(settings: StoredSettings, target: Pick<FeatureTarget, 'settingsKey' | 'field'>): JsonValue | undefined {
  const object = asRecord(settings.get(target.settingsKey));
  return Object.hasOwn(object, target.field) ? (object[target.field] as JsonValue) : undefined;
}

export function sameValue(a: JsonValue | undefined, b: JsonValue | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return canonicalJson(a) === canonicalJson(b);
}

/** Targets whose stored value the change would really alter. */
export function changedTargets(settings: StoredSettings, targets: readonly FeatureTarget[]): FeatureTarget[] {
  return targets.filter((target) => !sameValue(storedValue(settings, target), target.value));
}

/** The settings as they would be stored after the change. */
export function withTargets(settings: StoredSettings, targets: readonly FeatureTarget[]): StoredSettings {
  const next = new Map(settings);
  for (const { settingsKey, field, value } of targets) {
    const { [field]: _old, ...rest } = asRecord(next.get(settingsKey));
    next.set(settingsKey, value === undefined ? rest : { ...rest, [field]: value });
  }
  return next;
}

export function snapshotOf(
  settings: StoredSettings,
  instance: InstanceReleaseInputs,
  registry: ReadonlyMap<string, ReleaseFlagDefinition>,
): FeatureSnapshot {
  return { settings, flags: resolveReleaseFlags({ ...instance, siteValues: composeSiteValues(settings, registry) }, registry) };
}

/**
 * Identifies the current values of the targets a change touches. A proposal
 * carries it, so it stops being valid once one of those values changes. Bound
 * to the site and the feature: useless anywhere else.
 */
export function changeFingerprint(args: {
  siteId: string;
  feature: string;
  settings: StoredSettings;
  targets: readonly FeatureTarget[];
}): Promise<string> {
  const targets = args.targets
    .map((target) => {
      const current = storedValue(args.settings, target);
      // An absent field has no `c`, which is not the same as `c: null`.
      return { t: target.type, k: target.id, ...(current === undefined ? {} : { c: current }) };
    })
    .sort((a, b) => (`${a.t} ${a.k}` < `${b.t} ${b.k}` ? -1 : 1));
  return sha256Hex(canonicalJson({ v: 1, site: args.siteId, feature: args.feature, targets }));
}

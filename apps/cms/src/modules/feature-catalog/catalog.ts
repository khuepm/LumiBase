import { RELEASE_FLAGS, siteSettingsKeysOf, type ReleaseFlagDefinition } from '../release-flags/registry';
import { defineFeature } from './define';
import type { CmsFeatureDescriptor } from './types';

/** Descriptors by feature key, in declaration order. */
export type FeatureCatalog = ReadonlyMap<string, CmsFeatureDescriptor>;

/** The feature's switches: its main flag first, then the secondary ones. */
export function featureFlagKeys(feature: CmsFeatureDescriptor): readonly string[] {
  return [...(feature.flag === undefined ? [] : [feature.flag]), ...(feature.subFlags ?? [])];
}

/**
 * Assemble descriptors into a catalog and check the rules one descriptor
 * cannot check alone. Throws on the first problem, at import: a flag or a
 * setting with two owners would be written, recorded and rolled back twice.
 */
export function defineFeatureCatalog(
  descriptors: readonly CmsFeatureDescriptor[],
  registry: ReadonlyMap<string, ReleaseFlagDefinition> = RELEASE_FLAGS,
): FeatureCatalog {
  const catalog = new Map<string, CmsFeatureDescriptor>();
  const flagOwner = new Map<string, string>();
  const locationOwner = new Map<string, string>();
  for (const def of registry.values()) {
    if (def.siteSetting) locationOwner.set(location(def.siteSetting.key, def.siteSetting.field), `release flag "${def.key}"`);
  }

  for (const feature of descriptors.map(defineFeature)) {
    if (catalog.has(feature.key)) throw new Error(`Feature "${feature.key}" is declared twice.`);
    for (const flag of featureFlagKeys(feature)) {
      if (!registry.has(flag)) throw new Error(`Feature "${feature.key}" names unknown release flag "${flag}".`);
      const owner = flagOwner.get(flag);
      if (owner) throw new Error(`Release flag "${flag}" belongs to both feature "${owner}" and feature "${feature.key}".`);
      flagOwner.set(flag, feature.key);
    }
    for (const field of feature.config) {
      const at = location(field.settingsKey, field.field);
      const owner = locationOwner.get(at);
      if (owner) {
        throw new Error(
          `Feature "${feature.key}" config field "${field.id}" uses ${field.settingsKey}.${field.field}, which belongs to ${owner}.`,
        );
      }
      locationOwner.set(at, `feature "${feature.key}"`);
    }
    catalog.set(feature.key, feature);
  }
  assertDependencies(catalog);
  return catalog;
}

const location = (settingsKey: string, field: string) => `${settingsKey}\u0000${field}`;

/** Every dependency exists and none leads back to where it started. */
function assertDependencies(catalog: FeatureCatalog): void {
  const done = new Set<string>();
  const visit = (key: string, path: readonly string[]): void => {
    if (path.includes(key)) {
      throw new Error(`Features depend on each other in a circle: ${[...path.slice(path.indexOf(key)), key].join(' → ')}.`);
    }
    if (done.has(key)) return;
    for (const { feature } of catalog.get(key)!.dependsOn) {
      if (!catalog.has(feature)) throw new Error(`Feature "${key}" depends on unknown feature "${feature}".`);
      visit(feature, [...path, key]);
    }
    done.add(key);
  };
  for (const key of catalog.keys()) visit(key, []);
}

/** The feature a release flag belongs to. */
export function featureOwningFlag(catalog: FeatureCatalog, flag: string): CmsFeatureDescriptor | undefined {
  for (const feature of catalog.values()) if (featureFlagKeys(feature).includes(flag)) return feature;
  return undefined;
}

/**
 * Every settings key that holds a feature's switch or configuration. The
 * generic agent settings skills refuse these keys.
 */
export function managedSettingsKeys(
  catalog: FeatureCatalog,
  registry: ReadonlyMap<string, ReleaseFlagDefinition> = RELEASE_FLAGS,
): ReadonlySet<string> {
  const keys = new Set(siteSettingsKeysOf(registry));
  for (const feature of catalog.values()) for (const field of feature.config) keys.add(field.settingsKey);
  return keys;
}

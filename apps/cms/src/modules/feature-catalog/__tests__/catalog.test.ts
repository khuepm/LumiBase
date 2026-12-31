import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { defineReleaseFlags, type ReleaseFlagDefinition } from '../../release-flags/registry';
import { defineFeatureCatalog, featureOwningFlag, managedSettingsKeys } from '../catalog';
import type { CmsFeatureDescriptor } from '../types';

const flag = (key: string, patch: Partial<ReleaseFlagDefinition> = {}): ReleaseFlagDefinition => ({
  key, description: 'd', stage: 'ga', siteToggle: true, siteDefault: false, owner: '#1', removeBy: '2099-01-01', ...patch,
});
const registry = defineReleaseFlags([
  flag('one'),
  flag('two'),
  flag('old', { siteSetting: { key: 'legacy', field: 'on' } }),
]);
const feature = (key: string, patch: Partial<CmsFeatureDescriptor> = {}): CmsFeatureDescriptor => ({
  key, title: 't', description: 'd', owner: '#1', schemaVersion: 1, docs: 'x.md',
  config: [], dependsOn: [], requires: {}, checks: [], disable: { effect: 'stops', retainsData: true }, ...patch,
});
const config = (settingsKey: string, field: string): CmsFeatureDescriptor['config'] => [
  { id: 'limit', settingsKey, field, schema: z.number(), default: 1, description: 'd', agentProposable: true },
];
const needs = (...keys: string[]) => keys.map((key) => ({ feature: key, reason: 'r' }));

describe('defineFeatureCatalog', () => {
  it.each<[string, CmsFeatureDescriptor[], RegExp]>([
    ['a repeated key', [feature('a'), feature('a')], /"a" is declared twice/],
    ['an unknown main flag', [feature('a', { flag: 'nope' })], /"a" names unknown release flag "nope"/],
    ['an unknown secondary flag', [feature('a', { subFlags: ['nope'] })], /unknown release flag "nope"/],
    ['a flag with two owners', [feature('a', { flag: 'one' }), feature('b', { subFlags: ['one'] })], /"one" belongs to both feature "a" and feature "b"/],
    ['a setting with two owners', [feature('a', { config: config('k', 'f') }), feature('b', { config: config('k', 'f') })], /k\.f, which belongs to feature "a"/],
    ['a setting that is a flag', [feature('a', { config: config('legacy', 'on') })], /legacy\.on, which belongs to release flag "old"/],
    ['an unknown dependency', [feature('a', { dependsOn: needs('zz') })], /"a" depends on unknown feature "zz"/],
    [
      'a circle of dependencies',
      [feature('a', { dependsOn: needs('b') }), feature('b', { dependsOn: needs('c') }), feature('c', { dependsOn: needs('b') })],
      /circle: b → c → b/,
    ],
    ['a descriptor that is wrong on its own', [feature('a', { config: config('release.flags', 'f') })], /may not use the settings key/],
  ])('refuses %s', (_name, descriptors, message) => {
    expect(() => defineFeatureCatalog(descriptors, registry)).toThrow(message);
  });

  it('accepts shared settings objects and shared dependencies', () => {
    const catalog = defineFeatureCatalog(
      [
        feature('top', { dependsOn: needs('left', 'right') }),
        feature('left', { flag: 'one', config: config('legacy', 'x'), dependsOn: needs('base') }),
        feature('right', { subFlags: ['two'], config: config('legacy', 'y'), dependsOn: needs('base') }),
        feature('base'),
      ],
      registry,
    );
    expect([...catalog.keys()]).toEqual(['top', 'left', 'right', 'base']);
    expect(featureOwningFlag(catalog, 'two')?.key).toBe('right');
    expect(featureOwningFlag(catalog, 'old')).toBeUndefined();
  });

  it('manages the settings keys of flags and of config fields', () => {
    const catalog = defineFeatureCatalog([feature('a', { config: config('mail', 'limit') })], registry);
    expect([...managedSettingsKeys(catalog, registry)].sort()).toEqual(['legacy', 'mail', 'release.flags']);
  });
});

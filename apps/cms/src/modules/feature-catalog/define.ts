import {
  FEATURE_CHECK_PHASES,
  FEATURE_KEY_PATTERN,
  FEATURE_MEMBER_ID_PATTERN,
  FEATURE_RUNTIME_PROVIDERS,
} from '@lumibase/contracts/feature-catalog';
import { z } from 'zod';
import type { CmsFeatureDescriptor } from './types';

/** Settings keys no config field may use: flag choices and platform-owned keys. */
function isForbiddenSettingsKey(key: string): boolean {
  return key === 'release.flags' || key === 'environment' || key.startsWith('environment.');
}

/**
 * Validate one descriptor on its own and freeze it. Throws on the first
 * problem: a malformed descriptor is a programming error and must fail at
 * import. Rules that need the other descriptors or the release-flag registry
 * (unknown flag, dependency cycle, two owners of one setting) are checked when
 * the catalog is assembled.
 */
export function defineFeature(descriptor: CmsFeatureDescriptor): CmsFeatureDescriptor {
  const fail = (problem: string): never => {
    throw new Error(`Feature "${descriptor.key}" ${problem}`);
  };
  const text = (name: string, value: string) => {
    if (!value.trim()) fail(`needs a non-empty ${name}.`);
  };
  const unique = (name: string, values: readonly string[]) => {
    const seen = new Set<string>();
    for (const value of values) {
      if (seen.has(value)) fail(`declares ${name} "${value}" twice.`);
      seen.add(value);
    }
  };
  const memberId = (name: string, id: string) => {
    if (!FEATURE_MEMBER_ID_PATTERN.test(id)) fail(`has ${name} "${id}" that does not match ${FEATURE_MEMBER_ID_PATTERN}.`);
  };

  if (!FEATURE_KEY_PATTERN.test(descriptor.key)) fail(`must have a key matching ${FEATURE_KEY_PATTERN}.`);
  text('title', descriptor.title);
  text('description', descriptor.description);
  text('owner', descriptor.owner);
  text('docs', descriptor.docs);
  text('disable.effect', descriptor.disable.effect);
  if (!Number.isInteger(descriptor.schemaVersion) || descriptor.schemaVersion < 1) {
    fail('needs an integer schemaVersion of at least 1.');
  }
  // The type already says `true`; this catches a cast.
  if ((descriptor.disable.retainsData as unknown) !== true) fail('must set disable.retainsData to true.');

  unique('flag', [...(descriptor.flag === undefined ? [] : [descriptor.flag]), ...(descriptor.subFlags ?? [])]);

  unique('config field', descriptor.config.map((field) => field.id));
  unique('config location', descriptor.config.map((field) => `${field.settingsKey} → ${field.field}`));
  for (const field of descriptor.config) {
    memberId('config field', field.id);
    text(`settingsKey for config field "${field.id}"`, field.settingsKey);
    text(`field for config field "${field.id}"`, field.field);
    text(`description for config field "${field.id}"`, field.description);
    if (isForbiddenSettingsKey(field.settingsKey)) {
      fail(`config field "${field.id}" may not use the settings key "${field.settingsKey}".`);
    }
    if (!field.schema.safeParse(field.default).success) {
      fail(`config field "${field.id}" has a default its own schema rejects.`);
    }
    try {
      z.toJSONSchema(field.schema, { io: 'input' });
    } catch {
      fail(`config field "${field.id}" has a schema that cannot be written as JSON Schema.`);
    }
  }

  unique('check', descriptor.checks.map((check) => check.id));
  for (const check of descriptor.checks) {
    memberId('check', check.id);
    text(`title for check "${check.id}"`, check.title);
    if (check.phases.length === 0 || check.phases.some((phase) => !FEATURE_CHECK_PHASES.includes(phase))) {
      fail(`check "${check.id}" needs at least one phase out of ${FEATURE_CHECK_PHASES.join(', ')}.`);
    }
  }

  unique('dependency', descriptor.dependsOn.map((dependency) => dependency.feature));
  if (descriptor.dependsOn.some((dependency) => dependency.feature === descriptor.key)) fail('depends on itself.');
  for (const provider of descriptor.requires.providers ?? []) {
    if (!FEATURE_RUNTIME_PROVIDERS.includes(provider)) fail(`requires unknown provider "${provider}".`);
  }

  const frozenList = <T extends object>(items: readonly T[]): readonly T[] =>
    Object.freeze(items.map((item) => Object.freeze({ ...item })));
  const { migrations, env, providers } = descriptor.requires;
  return Object.freeze({
    ...descriptor,
    ...(descriptor.subFlags ? { subFlags: Object.freeze([...descriptor.subFlags]) } : {}),
    config: frozenList(descriptor.config),
    dependsOn: frozenList(descriptor.dependsOn),
    checks: frozenList(descriptor.checks),
    requires: Object.freeze({
      ...(migrations ? { migrations: Object.freeze([...migrations]) } : {}),
      ...(env ? { env: frozenList(env) } : {}),
      ...(providers ? { providers: Object.freeze([...providers]) } : {}),
    }),
    disable: Object.freeze({ ...descriptor.disable }),
  });
}

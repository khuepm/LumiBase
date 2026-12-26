import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HUMAN_ONLY_FLAG_KEYS } from '@lumibase/contracts/feature-catalog';
import { migrationJournal } from '@lumibase/database';
import { DEFAULT_REVIEW_MIN_CONFIDENCE } from '../../../services/reviewer-service';
import { RELEASE_FLAGS } from '../../release-flags/registry';
import { featureFlagKeys, featureOwningFlag, managedSettingsKeys } from '../catalog';
import { FEATURE_CATALOG } from '../registry';

const srcRoot = resolve(__dirname, '../../..');
const registryFile = resolve(__dirname, '../registry.ts');

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === '__tests__' ? [] : files(path);
    return [path];
  });
}
const importsOf = (file: string) =>
  [...readFileSync(file, 'utf8').matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map((match) => match[1]!);
const isDescriptor = (file: string) => /(?:^|[\\/])(?:feature|[^\\/]+)\.descriptor\.ts$/.test(file);
const descriptorFiles = files(srcRoot).filter(isDescriptor);

describe('the feature registry', () => {
  it('imports every descriptor file in the source tree', () => {
    const imported = importsOf(registryFile)
      .filter((path) => path.startsWith('.'))
      .map((path) => `${resolve(dirname(registryFile), path)}.ts`);
    expect(descriptorFiles.length).toBeGreaterThanOrEqual(8);
    expect(descriptorFiles.filter((file) => !imported.includes(file)).map((file) => relative(srcRoot, file).split(sep).join('/'))).toEqual([]);
    // Imported is not enough: it also has to be passed to the catalog.
    expect(FEATURE_CATALOG.size).toBe(descriptorFiles.length);
  });

  // Written out, not derived: a feature that was never described, or was dropped, shows here.
  // @covers feature-lifecycle 1.7
  it('describes exactly these features', () => {
    expect([...FEATURE_CATALOG.keys()].sort()).toEqual([
      'agent-runs',
      'ai-decisions',
      'approvals',
      'co-editing',
      'content-environments',
      'content-os-agent-review',
      'content-os-mcp',
      'content-os-reconciler',
      'content-os-veto-window',
      'feature-lifecycle',
      'flows',
      'forms',
    ]);
  });

  it('points every feature to a page that exists in both languages', () => {
    const missing = [...FEATURE_CATALOG.values()].flatMap(({ docs }) =>
      ['en', 'vi'].map((locale) => `docs/${locale}/${docs}`).filter((path) => !existsSync(resolve(srcRoot, '../../..', path))),
    );
    expect(missing).toEqual([]);
  });

  it('leaves starting an upgrade to its route', () => {
    const users = files(srcRoot).filter((file) => file.endsWith('.ts') && /\brequestUpgrade\b/.test(readFileSync(file, 'utf8')));
    expect(users.map((file) => relative(srcRoot, file).split(sep).join('/')).sort()).toEqual(['modules/upgrade/routes.ts', 'modules/upgrade/service.ts']);
  });

  it('gives every release flag exactly one feature', () => {
    const owned = [...FEATURE_CATALOG.values()].flatMap(featureFlagKeys);
    expect([...owned].sort()).toEqual([...RELEASE_FLAGS.keys()].sort());
    expect(featureOwningFlag(FEATURE_CATALOG, 'content-os.mcp')?.key).toBe('content-os-mcp');
  });

  it('tells agents about every switch that only a person may change', () => {
    const humanOnly = [...RELEASE_FLAGS.values()].filter((def) => def.humanOnly).map((def) => def.key);
    expect([...HUMAN_ONLY_FLAG_KEYS].sort()).toEqual(humanOnly.sort());
  });

  it('keeps descriptors free of routers, the agent harness and the registry (no import cycle)', () => {
    for (const file of descriptorFiles) {
      expect(importsOf(file).filter((path) => /routes?(?:$|\/)|harness|(?:^|\/)registry$|(?:^|\/)service$/.test(path)), file).toEqual([]);
    }
  });

  it('keeps the settings of flags out of reach of the generic agent skills', () => {
    expect([...managedSettingsKeys(FEATURE_CATALOG)]).toEqual(expect.arrayContaining(['release.flags', 'contentOs', 'aiDecisions']));
  });

  // `configService:` is how a harness receives it; the other callers only handle deployment settings.
  it('reaches every agent settings service, so a feature that brings its own settings key is covered too', () => {
    const builders = files(srcRoot).filter((file) => file.endsWith('.ts') && /configService: new ConfigService\(/.test(readFileSync(file, 'utf8')));
    expect(builders.length).toBeGreaterThanOrEqual(2);
    for (const file of builders) {
      expect(readFileSync(file, 'utf8'), file).toContain('managedKeys: managedSettingsKeys(FEATURE_CATALOG)');
    }
  });

  it('names only migrations that exist (a typo would never be reported as pending)', () => {
    const known = migrationJournal.map((entry) => entry.tag);
    const named = [...FEATURE_CATALOG.values()].flatMap((feature) => feature.requires.migrations ?? []);
    expect(named.length).toBeGreaterThan(0);
    expect(named.filter((tag) => !known.includes(tag))).toEqual([]);
  });

  it('shows the default the agent reviewer really uses, and lets no agent propose it', () => {
    const [field] = FEATURE_CATALOG.get('content-os-agent-review')!.config;
    expect(field).toMatchObject({ default: DEFAULT_REVIEW_MIN_CONFIDENCE, agentProposable: false });
  });
});

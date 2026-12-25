import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { managedSettingsKeys } from '../modules/feature-catalog/catalog';
import { FEATURE_CATALOG } from '../modules/feature-catalog/registry';

/**
 * Every place that writes `lumibase_settings` directly.
 *
 * Settings hold the switches that decide how closely people watch agents
 * (`contentOs.agentReview`, …). A new writer is a new way to change them, so it
 * has to be looked at: either it writes a fixed key of its own, or it applies
 * the rules in `services/settings-write-guard.ts` and
 * `modules/release-flags/human-only.ts`. Then add it here with the reason.
 */
const WRITERS: Readonly<Record<string, string>> = {
  'modules/release-flags/service.ts': 'the merge writer behind release flags and the feature catalog',
  'modules/setup/service.ts': 'first-run setup, fixed keys',
  'routes/admin.ts': 'POST /admin/restore, applies assertSettingWritable',
  'routes/preview.ts': 'fixed key: preview configuration',
  'routes/settings.ts': 'POST and DELETE /settings, applies assertSettingWritable',
  'services/agent-receipts-service.ts': 'fixed key: agent receipt alerts',
  'services/approval-policy-service.ts': 'fixed key: agentApprovals; reached only by a signed-in admin or an approved human-only skill',
  'services/auth/password-policy.ts': 'fixed key: password policy',
  'services/config-import-service.ts': 'config import, applies assertSettingWritable',
  'services/config-service.ts': 'agent skills; refuses catalog-managed keys',
  'services/crypto/envelope-settings.ts': 'fixed key: envelope encryption',
  'services/environments/environment-service.ts': 'fixed key: environment marker',
  'services/environments/fork.ts': 'copies a site into its own child environment, never wider than the origin',
  'services/files/dam-settings.ts': 'fixed key: files.dam',
  'services/language-registry.ts': 'fixed key: languages',
  'services/openapi/openapi-config.ts': 'fixed key: openapi',
  'services/upload-policy-service.ts': 'fixed key: upload policy',
};

const srcRoot = resolve(__dirname, '..');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === '__tests__' ? [] : sourceFiles(path);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

const WRITE = /\.(?:insert|update|delete)\(\s*(?:schema\.)?settings(?:Table)?\s*\)|(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+"?lumibase_settings\b/i;

describe('writers of lumibase_settings', () => {
  it('are exactly the reviewed ones', () => {
    const found = sourceFiles(srcRoot)
      .filter((file) => WRITE.test(readFileSync(file, 'utf8')))
      .map((file) => relative(srcRoot, file).split(sep).join('/'))
      .sort();
    expect(found).toEqual(Object.keys(WRITERS).sort());
  });

  it('with a fixed key of their own never name a key the feature catalog manages', () => {
    const fixed = Object.entries(WRITERS).filter(([, reason]) => reason.includes('fixed key'));
    expect(fixed.length).toBeGreaterThan(5);
    const managed = [...managedSettingsKeys(FEATURE_CATALOG)];
    for (const [file] of fixed) {
      const source = readFileSync(join(srcRoot, file), 'utf8');
      const named = managed.filter((key) => source.includes(`'${key}'`) || source.includes(`"${key}"`));
      expect(named, file).toEqual([]);
      expect(source, file).not.toMatch(/SITE_RELEASE_FLAGS(?:_SETTINGS)?_KEY|DECISION_SETTINGS_KEY/);
    }
  });

  it('the pattern catches each form of write', () => {
    for (const write of [
      'await tx.insert(settings).values(x)', 'db\n .update(settingsTable)', 'db.delete( settings )',
      'sql`UPDATE lumibase_settings SET value = 1`', 'sql`insert into "lumibase_settings" (id)`',
    ]) expect(WRITE.test(write), write).toBe(true);
    expect(WRITE.test('db.select().from(settings)')).toBe(false);
  });
});

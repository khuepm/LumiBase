import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Feature gate — architecture rule.
 *
 * The feature gate lists features a deployment adds on top of the CMS. No
 * built-in behaviour may depend on it, now or later: everything that ships in
 * this repository is ungated. The only built-in reader is the discovery
 * endpoint, which reports the list and decides nothing.
 *
 * Source-level on purpose. A behavioural test can show that today's routes
 * ignore the gate; only a scan fails the build on the day someone wraps a
 * built-in feature in `featureEnabledFor(...)`.
 *
 * If this test fails: do not add the file to the allow-list. A built-in
 * feature that should be switchable per site belongs to release flags
 * (`modules/release-flags`) or to permissions, not to this gate.
 */

const srcRoot = resolve(__dirname, '..');
const studioRoot = resolve(srcRoot, '../../studio/src');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      return name === 'node_modules' || name === '__tests__' || name === 'test-utils' || name === 'test'
        ? []
        : sourceFiles(path);
    }
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

/** Source without comments, so prose about the gate does not count as a use. */
const code = (file: string) => readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
const posix = (root: string, file: string) => relative(root, file).split(sep).join('/');

/** Every way CMS code can reach the gate. */
const CMS_GATE_REFERENCES = [
  /\bFeatureGate\b/,
  /\bdefaultFeatureGate\b/,
  /\blistFeaturesFor\b/,
  /\bfeatureEnabledFor\b/,
  /\bplatform\(\)\s*\.\s*features\b/,
  // `platform()['features']`, and destructuring `const { features } = platform()`.
  /\bplatform\(\)\s*\[\s*['"`]features['"`]\s*\]/,
  /\{[^}]*\bfeatures\b[^}]*\}\s*=\s*platform\(\)/,
  /isPlatformSeamRegistered\(\s*['"`]features['"`]\s*\)/,
  /platform\/features['"]/,
  // Calling the discovery endpoint from inside the CMS.
  /system\/features/,
];

/** The seam itself: contract binding, default, registry and helpers. */
const CMS_SEAM_FILES = [
  'platform/types.ts',
  'platform/defaults.ts',
  'platform/features.ts',
  'platform/index.ts',
];
/** The one built-in reader. */
const DISCOVERY_ENDPOINT = 'routes/system-features.ts';

describe('feature gate — no built-in CMS behaviour depends on it', () => {
  const referencing = sourceFiles(srcRoot)
    .filter((file) => CMS_GATE_REFERENCES.some((pattern) => pattern.test(code(file))))
    .map((file) => posix(srcRoot, file))
    .sort();

  it('scans the whole CMS source tree (non-vacuous)', () => {
    const all = sourceFiles(srcRoot).map((file) => posix(srcRoot, file));
    expect(all.length).toBeGreaterThan(300);
    expect(all.some((file) => file.startsWith('routes/'))).toBe(true);
    expect(all.some((file) => file.startsWith('services/'))).toBe(true);
    expect(all.some((file) => file.startsWith('modules/'))).toBe(true);
    expect(all.some((file) => file.startsWith('middleware/'))).toBe(true);
  });

  it('only the seam and the discovery endpoint reference the gate', () => {
    expect(referencing).toEqual([...CMS_SEAM_FILES, DISCOVERY_ENDPOINT].sort());
  });

  it('no route, service, module or middleware other than the discovery endpoint references it', () => {
    const builtIn = referencing.filter((file) => /^(routes|services|modules|middleware|graphql)\//.test(file));
    expect(builtIn).toEqual([DISCOVERY_ENDPOINT]);
  });

  it('the patterns do catch a use (the endpoint and the helpers are found by them)', () => {
    expect(referencing).toContain(DISCOVERY_ENDPOINT);
    expect(CMS_GATE_REFERENCES.some((p) => p.test("if (await featureEnabledFor(c, 'x')) {}"))).toBe(true);
    expect(CMS_GATE_REFERENCES.some((p) => p.test("await platform().features.isEnabled(ctx, t, 'x')"))).toBe(true);
    expect(CMS_GATE_REFERENCES.some((p) => p.test("import { listFeaturesFor } from '../platform/features';"))).toBe(true);
    for (const use of [
      'const { features } = platform();',
      'const { tenantState, features: gate } = platform();',
      "await platform()['features'].list(ctx, t)",
      "if (isPlatformSeamRegistered('features')) {}",
      "await fetch(base + '/api/v1/system/features')",
    ]) {
      expect(CMS_GATE_REFERENCES.some((p) => p.test(use)), use).toBe(true);
    }
    // …and do not flag a plain use of another seam.
    expect(CMS_GATE_REFERENCES.some((p) => p.test('const { tenantState } = platform();'))).toBe(false);
  });

  it('the discovery endpoint only reports: it lists, and decides nothing', () => {
    const endpoint = code(resolve(srcRoot, DISCOVERY_ENDPOINT));
    expect(endpoint).toContain('listFeaturesFor(c)');
    expect(endpoint).not.toMatch(/featureEnabledFor|isEnabled/);
    expect(endpoint.match(/systemFeaturesRouter\.(get|post|put|patch|delete|all|use)\(/g)).toEqual([
      'systemFeaturesRouter.get(',
    ]);
  });

  it('the endpoint is mounted on the authenticated chain, not on a public mount', () => {
    const index = code(resolve(srcRoot, 'index.ts'));
    expect(index.match(/systemFeaturesRouter\b/g)).toHaveLength(2); // import + one mount
    expect(index).toContain("api.route('/system', systemFeaturesRouter);");
    expect(index).not.toMatch(/app\.route\([^)]*systemFeaturesRouter/);
    // After the guard chain, so tenant, principal and membership are settled.
    expect(index.indexOf("api.route('/system', systemFeaturesRouter);"))
      .toBeGreaterThan(index.indexOf("api.use('*', withTenant(),"));
  });
});

/** Every way Studio code can reach the feature list. */
const STUDIO_FEATURE_REFERENCES = [
  /\buseEnabledFeatures\b/,
  /\bfeaturesQueryOptions\b/,
  /\bFeatureSlot\b/,
  /\bregisterFeatureSlot\b/,
  /system\/features/,
  /\bFEATURES_QUERY_KEY\b/,
  /['"`]system-features['"`]/,
  /lib\/feature-slots['"]/,
];
/** The slot mechanism, and the one place that mounts its outlets. */
const STUDIO_ALLOWED = ['components/app-shell.tsx', 'lib/feature-slots.tsx'];

describe('feature gate — no built-in Studio UI depends on it', () => {
  const referencing = sourceFiles(studioRoot)
    .filter((file) => STUDIO_FEATURE_REFERENCES.some((pattern) => pattern.test(code(file))))
    .map((file) => posix(studioRoot, file))
    .sort();

  it('only the slot mechanism and the shell outlets reference the feature list', () => {
    expect(sourceFiles(studioRoot).length).toBeGreaterThan(100);
    expect(referencing).toEqual(STUDIO_ALLOWED);
  });

  it('the patterns catch a direct request and a reuse of the query key', () => {
    for (const use of [
      "await getApiClient().rawRequest('/api/v1/system/features')",
      'queryClient.invalidateQueries({ queryKey: FEATURES_QUERY_KEY })',
      "queryClient.getQueryData(['system-features'])",
    ]) {
      expect(STUDIO_FEATURE_REFERENCES.some((p) => p.test(use)), use).toBe(true);
    }
  });

  it('the shell only mounts outlets: it never reads the list or registers a slot itself', () => {
    const shell = code(resolve(studioRoot, 'components/app-shell.tsx'));
    expect(shell).toMatch(/<FeatureSlot\b/);
    expect(shell).not.toMatch(/useEnabledFeatures|featuresQueryOptions|registerFeatureSlot|system\/features/);
  });

  it('nothing in Studio registers a slot: the stock build has no optional surface', () => {
    const callers = sourceFiles(studioRoot)
      .filter((file) => posix(studioRoot, file) !== 'lib/feature-slots.tsx')
      .filter((file) => /\bregisterFeatureSlot\s*\(/.test(code(file)))
      .map((file) => posix(studioRoot, file));
    expect(callers).toEqual([]);
  });
});

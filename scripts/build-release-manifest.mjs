#!/usr/bin/env node
// Generates apps/docs/public/releases.json — the manifest Studio fetches from
// https://docs.lumibase.dev/releases.json for its opt-in "check for updates",
// and the CMS for its upgrade preflight.
//
// The file is git-TRACKED. `minimumSafeUpgradeVersion` is hand-set at release
// time. `migrationWarning` and `schema` are computed from the migrations of the
// release (packages/database/migration-policy.json), but only for a new version
// or with `--release`: `docs:build` runs this from `main` all the time, where
// migrations of the *next* release already sit, and must not rewrite what the
// current one says. So a plain run on a released version changes nothing.
// `LUMIBASE_MIGRATION_WARNING=true` raises the warning; nothing lowers it.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DRIZZLE_DIR, readJournal, readPolicy } from './check-migrations.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
export const MANIFEST_PATH = path.join(REPO_ROOT, 'apps/docs/public/releases.json');

/** What upgrading from the Baseline to this tree does to the schema. */
export function describeSchema(tags, policy) {
  const { baseline, exceptions } = policy;
  const range = tags.slice(tags.indexOf(baseline.lastTag) + 1);
  const inRange = exceptions.filter((exception) => range.includes(exception.tag));
  return {
    from: range[0] ?? null,
    to: range.at(-1) ?? null,
    count: range.length,
    /** The previous release keeps working on the new schema, so replicas can be replaced one by one. */
    rollingSafe: inRange.every((exception) => exception.safeBecause !== 'not-safe'),
    /** The only version the two fields above speak about. */
    rollbackTo: baseline.release,
    exceptions: inRange.map(({ tag, rule }) => ({ tag, rule })),
  };
}

/**
 * @param {object} input
 * @param {string} input.version
 * @param {object} input.previous the committed `stable` channel, or {}
 * @param {string} input.changelog
 * @param {string[]} input.tags journal tags
 * @param {object} input.policy
 * @param {boolean} [input.release] compute even if the version is unchanged
 * @param {Record<string, string | undefined>} [input.env]
 * @param {string} [input.today]
 */
export function buildManifest({ version, previous, changelog, tags, policy, release = false, env = {}, today = '' }) {
  // releaseDate precedence: matching CHANGELOG heading → committed value → today.
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const heading = changelog.match(new RegExp(`^## \\[${escaped}\\] - (\\d{4}-\\d{2}-\\d{2})`, 'm'));

  // Once the Baseline is this version, its own range is gone: keep what it said.
  const compute = policy.baseline.release !== version && (release || previous.version !== version);
  const schema = compute ? describeSchema(tags, policy) : previous.version === version ? previous.schema : undefined;
  const warned = compute ? schema.exceptions.length > 0 : (previous.migrationWarning ?? false);

  const channel = {
    version,
    releaseDate: heading?.[1] || previous.releaseDate || today,
    changelogUrl: `https://github.com/khuepm/lumibase/releases/tag/v${version}`,
    minimumSafeUpgradeVersion: env.LUMIBASE_MIN_SAFE_UPGRADE || previous.minimumSafeUpgradeVersion || '0.0.0',
    migrationWarning: warned || env.LUMIBASE_MIGRATION_WARNING === 'true',
    upgradeGuideUrl: 'https://docs.lumibase.dev/upgrade',
    ...(schema ? { schema } : {}),
  };
  // One stable release stream for now; `edge` mirrors stable until a prerelease channel exists.
  return { stable: channel, edge: channel };
}

const readOr = (file, fallback) => {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return fallback;
  }
};

export const readManifest = () => JSON.parse(readOr(MANIFEST_PATH, '{}'));

function main() {
  const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const version = (process.env.LUMIBASE_VERSION || pkg.version).replace(/^v/, '');
  const manifest = buildManifest({
    version,
    previous: readManifest().stable ?? {},
    changelog: readOr(path.join(REPO_ROOT, 'CHANGELOG.md'), ''),
    tags: readJournal(DRIZZLE_DIR).map((entry) => entry.tag),
    policy: readPolicy(),
    release: process.argv.includes('--release'),
    env: process.env,
    today: new Date().toISOString().slice(0, 10),
  });
  mkdirSync(path.dirname(MANIFEST_PATH), { recursive: true });
  writeFileSync(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(
    `[release-manifest] wrote apps/docs/public/releases.json for v${version} (${manifest.stable.releaseDate}).`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();

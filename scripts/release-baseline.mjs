#!/usr/bin/env node
/**
 * Move the migration Baseline to a release that has just been tagged:
 *
 *   pnpm db:release-baseline 2.8.0
 *
 * Reads the journal and the SQL files *at the tag*, so migrations merged after
 * it stay unreleased however late this runs. It pins the content hash of every
 * migration the release ships and sets `baseline` in
 * packages/database/migration-policy.json. Commit the result.
 *
 * Not part of the release commit itself: the tag does not exist yet there, and
 * the CI step that runs the previous release's code (scripts/schema-compat.mjs)
 * has to be able to fetch it. `--ref <git ref>` reads another ref than the tag.
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { POLICY_PATH, REPO_ROOT } from './check-migrations.mjs';

const DRIZZLE = 'packages/database/drizzle';

/**
 * @param {object} policy the current policy
 * @param {string} version the released version, without `v`
 * @param {(file: string) => string | Buffer} readAtRef content of a repo file in the released tree
 */
export function advanceBaseline(policy, version, readAtRef) {
  const shipped = JSON.parse(String(readAtRef('package.json'))).version;
  if (shipped !== version) throw new Error(`the released tree says version ${shipped}, not ${version}`);
  const tags = JSON.parse(String(readAtRef(`${DRIZZLE}/meta/_journal.json`))).entries.map((entry) => entry.tag);
  const released = {};
  for (const tag of tags) {
    const hash = crypto.createHash('sha256').update(readAtRef(`${DRIZZLE}/${tag}.sql`)).digest('hex');
    if (policy.released[tag] && policy.released[tag] !== hash) {
      throw new Error(`${tag} was released with other content; v${version} must not have shipped it edited`);
    }
    released[tag] = hash;
  }
  const lost = Object.keys(policy.released).filter((tag) => !(tag in released));
  if (lost.length > 0) throw new Error(`v${version} lacks released migrations: ${lost.join(', ')}`);
  return { ...policy, baseline: { release: version, ref: `v${version}`, lastTag: tags.at(-1) }, released };
}

function main() {
  const [version, flag, value] = process.argv.slice(2);
  if (!/^\d+\.\d+\.\d+$/.test(version ?? '') || (flag !== undefined && (flag !== '--ref' || !value))) {
    console.error('Usage: pnpm db:release-baseline <x.y.z> [--ref <git ref>]');
    process.exit(2);
  }
  const ref = value ?? `v${version}`;
  const readAtRef = (file) =>
    execFileSync('git', ['show', `${ref}:${file}`], { cwd: REPO_ROOT, maxBuffer: 64 * 1024 * 1024 });
  const policy = JSON.parse(fs.readFileSync(POLICY_PATH, 'utf8'));
  const next = advanceBaseline(policy, version, readAtRef);
  fs.writeFileSync(POLICY_PATH, `${JSON.stringify(next, null, 2)}\n`);
  console.log(`[db:release-baseline] Baseline is v${version}, ending at ${next.baseline.lastTag}.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();

#!/usr/bin/env node
/**
 * Everything about migrations that can be checked without a database
 * (`pnpm db:check [--json]`, part of `check:all`):
 *
 * - lint: unreleased migrations are additive (scripts/check-migrations.mjs);
 * - snapshot: the Drizzle snapshot matches schema.ts;
 * - manifest: releases.json describes the migrations of the version in
 *   package.json while its release is being prepared or was just tagged.
 *
 * Also reports `unreleased`: what upgrading from the last release to this tree
 * does to the schema, in the shape of `schema` in releases.json.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeSchema, readManifest } from './build-release-manifest.mjs';
import { DRIZZLE_DIR, formatReport, lintRepo, PolicyError, readJournal, readPolicy, REPO_ROOT } from './check-migrations.mjs';

/**
 * Between the version bump and the move of the Baseline, `releases.json` and
 * the tree must agree. They stop agreeing when a migration joins the release
 * late, or when one for the next release lands before the Baseline moved.
 */
export function manifestProblem(version, channel, policy, unreleased) {
  if (policy.baseline.release === version || channel?.version !== version) return null;
  if (JSON.stringify(channel.schema) === JSON.stringify(unreleased)) return null;
  return (
    `releases.json does not describe the migrations of v${version}. ` +
    `Before its tag: \`pnpm db:release-manifest\`. After it: \`pnpm db:release-baseline ${version}\`.`
  );
}

function main() {
  const json = process.argv.includes('--json');
  let lint;
  let unreleased;
  let problem;
  try {
    lint = lintRepo();
    const policy = readPolicy();
    unreleased = describeSchema(readJournal(DRIZZLE_DIR).map((entry) => entry.tag), policy);
    const { version } = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    problem = manifestProblem(version, readManifest().stable, policy, unreleased);
  } catch (error) {
    if (!(error instanceof PolicyError)) throw error;
    console.error(json ? JSON.stringify({ ok: false, error: error.message }) : `[db:check] ${error.message}`);
    process.exitCode = 2;
    return;
  }
  const run = spawnSync('pnpm', ['--silent', '--filter', '@lumibase/database', 'snapshot:check'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  const snapshot = { ok: run.status === 0, output: `${run.stdout ?? ''}${run.stderr ?? ''}`.trim() };
  const ok = lint.ok && snapshot.ok && !problem;
  if (json) {
    console.log(JSON.stringify({ ok, unreleased, lint, snapshot, manifest: { ok: !problem, problem } }, null, 2));
  } else {
    console.log(formatReport(lint));
    console.log(snapshot.output);
    if (problem) console.log(`[db:check] ${problem}`);
    const { count, rollingSafe, rollbackTo, exceptions } = unreleased;
    console.log(
      `[db:check] ${ok ? 'OK' : 'FAILED'}: ${count} migration(s) since v${rollbackTo}, ` +
        `${exceptions.length} exception(s), ${rollingSafe ? 'safe' : 'NOT safe'} for a rolling upgrade.`,
    );
  }
  process.exitCode = ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();

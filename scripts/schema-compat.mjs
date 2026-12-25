#!/usr/bin/env node
/**
 * Does the previous release run on this schema, and does this code run on the
 * previous one? (`pnpm db:compat`; the last step of CI's e2e-golden-path job)
 *
 * A. Old code, new schema: a rolling upgrade, or an app rollback.
 *    Migrate with this tree, start the Baseline's own migration runner (it must
 *    exit 0 and change nothing), run the Baseline's golden path, then this
 *    tree's golden path on the database the Baseline just wrote to.
 * B. New code, old schema: the window before the migrations are applied.
 *    Migrate to the Baseline's last migration, run this tree's golden path,
 *    apply the rest and run it again.
 *
 * The golden path covers setup, sign-in, collections, items, publishing and the
 * isolation of two sites. It does not cover flows, agents, forms, realtime,
 * workers, Studio, Cloudflare Workers or the image and chart of the Baseline,
 * and the two versions run in turn, not at the same time.
 *
 * Needs DATABASE_URL (a role with CREATEDB) and REDIS_URL. Works in databases of
 * its own and in Redis databases 13 and 14. The Baseline is `baseline.ref` of
 * packages/database/migration-policy.json; COMPAT_BASE_REF overrides it.
 */
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify, stripVTControlCharacters } from 'node:util';
import { DRIZZLE_DIR, readJournal, readPolicy, REPO_ROOT } from './check-migrations.mjs';

const exec = promisify(execFile);
const GOLDEN_PATH = 'src/__tests__/golden-path.e2e.test.ts';

/** Why a golden path run does not count as a pass, or null. The suite returns early without a database. */
export function goldenPathProblem(code, output) {
  const text = stripVTControlCharacters(output);
  if (code !== 0) return `exit code ${code}`;
  if (/\bSkipping\b/.test(text)) return 'the suite skipped itself';
  const summary = /^\s*Tests\s+(.*)$/m.exec(text)?.[1] ?? '';
  if (!/\b[1-9]\d* passed\b/.test(summary)) return 'no test passed';
  if (/\b(?:failed|skipped|todo)\b/.test(summary)) return `not every test ran: ${summary}`;
  return null;
}

/** The connection string with another database (Postgres name, Redis number). */
export function withDatabase(url, name) {
  const target = new URL(url);
  target.pathname = `/${name}`;
  return target.toString();
}

/** Run a command, collect its output, never throw. */
function run(command, args, { cwd, env = {} }) {
  return new Promise((resolve) => {
    const merged = { ...process.env, MIGRATE_TARGET: '', FORCE_MIGRATE: '', ...env };
    delete merged.MIGRATIONS_FOLDER;
    const child = spawn(command, args, { cwd, env: merged, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    child.on('error', (error) => resolve({ code: 1, output: `${output}${error.message}` }));
    child.on('close', (code) => resolve({ code: code ?? 1, output }));
  });
}

async function phase(title, action) {
  const started = Date.now();
  const { problem, output } = await action();
  console.log(`[db:compat] ${problem ? 'FAIL' : 'ok  '} ${title} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
  if (problem) throw new Error(`${title}: ${problem}\n${output}`);
}

const goldenPath = (cwd, env) => async () => {
  const { code, output } = await run('pnpm', ['--filter', '@lumibase/cms', 'exec', 'vitest', '--run', GOLDEN_PATH], { cwd, env });
  return { problem: goldenPathProblem(code, output), output };
};

const migrate = (cwd, env) => async () => {
  const { code, output } = await run('pnpm', ['--filter', '@lumibase/database', 'migrate'], { cwd, env });
  return { problem: code === 0 ? null : `exit code ${code}`, output };
};

/**
 * Commit of a tag or branch on origin, fetched if this clone lacks it. Never
 * shortens local history: `--depth` does that in a full clone, and in a shallow
 * one for a commit that is already here.
 */
export async function fetchRef(ref, cwd = REPO_ROOT) {
  const git = async (...args) => (await exec('git', args, { cwd })).stdout.trim();
  const names = [`refs/tags/${ref}^{}`, `refs/tags/${ref}`, `refs/heads/${ref}`]; // ^{}: the commit of an annotated tag
  const remote = new Map(
    (await git('ls-remote', 'origin', ...names)).split('\n').map((line) => line.split('\t').reverse()),
  );
  const name = names.find((candidate) => remote.has(candidate));
  if (!name) throw new Error(`origin has no tag or branch ${ref}`);
  const commit = remote.get(name);
  const present = await git('cat-file', '-e', `${commit}^{commit}`).then(() => true, () => false);
  if (!present) {
    const shallow = (await git('rev-parse', '--is-shallow-repository')) === 'true';
    await git('fetch', '--no-tags', ...(shallow ? ['--depth', '1'] : []), 'origin', commit);
  }
  return commit;
}

async function checkoutBaseline(ref, dir) {
  await exec('git', ['worktree', 'add', '--detach', dir, await fetchRef(ref)], { cwd: REPO_ROOT });
  const { code, output } = await run('pnpm', ['install', '--frozen-lockfile', '--ignore-scripts', '--prefer-offline'], { cwd: dir });
  return { problem: code === 0 ? null : `install failed (${code})`, output };
}

async function main() {
  const { DATABASE_URL, REDIS_URL } = process.env;
  if (!DATABASE_URL || !REDIS_URL) throw new Error('DATABASE_URL and REDIS_URL are required.');
  const { baseline } = readPolicy();
  const override = process.env.COMPAT_BASE_REF?.trim();
  const ref = override || baseline.ref;

  const driver = createRequire(path.join(REPO_ROOT, 'packages/database/package.json'))('postgres');
  const postgres = driver.default ?? driver;
  const admin = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
  const suffix = crypto.randomBytes(4).toString('hex');
  const databases = { a: `lumibase_compat_a_${suffix}`, b: `lumibase_compat_b_${suffix}` };
  const parent = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'lumibase-compat-'));
  const previous = path.join(parent, 'previous');
  const started = Date.now();

  try {
    await admin`SELECT 1`;
    await phase(`fetch and install the previous release (${ref})`, () => checkoutBaseline(ref, previous));
    const lastTag = readJournal(path.join(previous, 'packages/database/drizzle')).at(-1).tag;
    if (!override && lastTag !== baseline.lastTag) {
      throw new Error(`${ref} ends at ${lastTag}, but migration-policy.json says ${baseline.lastTag}`);
    }
    const ahead = readJournal(DRIZZLE_DIR).length - readJournal(path.join(previous, 'packages/database/drizzle')).length;
    console.log(`[db:compat] ${ref} ends at ${lastTag}; this tree has ${ahead} newer migration(s).`);

    for (const name of Object.values(databases)) await admin.unsafe(`CREATE DATABASE "${name}"`);
    const envFor = (name, redis) => ({
      DATABASE_URL: withDatabase(DATABASE_URL, name),
      REDIS_URL: withDatabase(REDIS_URL, redis),
      JWT_SECRET: process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex'),
    });
    const a = envFor(databases.a, 13);
    const b = envFor(databases.b, 14);

    const oldCodeNewSchema = async () => {
      await phase('A1 migrate with this tree', migrate(REPO_ROOT, a));
      const client = postgres(a.DATABASE_URL, { max: 1 });
      const history = () => client`SELECT id, hash FROM drizzle.__drizzle_migrations ORDER BY id`;
      try {
        const before = JSON.stringify(await history());
        await phase('A2 the previous release starts its migration runner', async () => {
          const result = await migrate(previous, a)();
          if (!result.problem && JSON.stringify(await history()) !== before) result.problem = 'it changed the migration history';
          return result;
        });
      } finally {
        await client.end();
      }
      await phase('A3 golden path of the previous release', goldenPath(previous, a));
      await phase('A4 golden path of this tree on the same database', goldenPath(REPO_ROOT, a));
    };
    const newCodeOldSchema = async () => {
      await phase(`B1 migrate to ${lastTag}`, migrate(REPO_ROOT, { ...b, MIGRATE_TARGET: lastTag }));
      await phase('B2 golden path of this tree on the previous schema', goldenPath(REPO_ROOT, b));
      await phase('B3 apply the newer migrations', migrate(REPO_ROOT, b));
      await phase('B4 golden path of this tree after the upgrade', goldenPath(REPO_ROOT, b));
    };
    const failures = (await Promise.allSettled([oldCodeNewSchema(), newCodeOldSchema()])).filter((r) => r.status === 'rejected');
    if (failures.length > 0) throw new Error(failures.map((failure) => failure.reason.message).join('\n\n'));
    console.log(`[db:compat] OK in ${((Date.now() - started) / 1000).toFixed(0)}s.`);
  } finally {
    for (const name of Object.values(databases)) {
      await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(() => {});
    }
    await admin.end();
    await exec('git', ['worktree', 'remove', '--force', previous], { cwd: REPO_ROOT }).catch(() => {});
    fs.rmSync(parent, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`[db:compat] ${error.message}`);
    process.exitCode = 1;
  });
}

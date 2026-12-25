import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fetchRef, goldenPathProblem, withDatabase } from '../schema-compat.mjs';

const summary = (tests) => ` Test Files  1 passed (1)\n      Tests  ${tests}\n`;

test('a golden path run counts only when every test ran and passed', () => {
  assert.equal(goldenPathProblem(0, summary('\u001b[32m1 passed\u001b[39m (1)')), null);
  assert.match(goldenPathProblem(1, summary('1 failed (1)')), /exit code 1/);
  assert.match(goldenPathProblem(0, summary('1 skipped (1)')), /no test passed/);
  assert.match(goldenPathProblem(0, summary('1 passed | 1 skipped (2)')), /not every test ran/);
  assert.match(goldenPathProblem(0, `Skipping golden path: no database\n${summary('1 passed (1)')}`), /skipped itself/);
  assert.match(goldenPathProblem(0, 'No test files found'), /no test passed/);
});

test('switches the database and keeps credentials and options', () => {
  assert.equal(withDatabase('postgresql://u:p%40@h:5432/x?sslmode=disable', 'y'), 'postgresql://u:p%40@h:5432/y?sslmode=disable');
  assert.equal(withDatabase('redis://localhost:6379', 13), 'redis://localhost:6379/13');
});

test('fetches the previous release without shortening the history of the clone', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumibase-fetch-ref-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const origin = path.join(dir, 'origin');
  const git = (cwd, ...args) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  git(dir, 'init', '-q', '-b', 'main', origin);
  for (const n of [1, 2, 3, 4, 5]) {
    git(origin, 'commit', '-q', '--allow-empty', '--no-verify', '-m', `c${n}`);
    if (n === 1) git(origin, 'tag', 'v0');
    if (n === 4) git(origin, 'tag', '-a', 'v1', '-m', 'v1');
  }
  const released = git(origin, 'rev-parse', 'v1^{commit}');

  for (const [name, options, commits] of [['full', [], '5'], ['shallow', ['--depth', '4'], '4']]) {
    const clone = path.join(dir, name);
    git(dir, 'clone', '-q', '--no-tags', ...options, `file://${origin}`, clone);
    assert.equal(await fetchRef('v1', clone), released, name);
    const older = await fetchRef('v0', clone);
    assert.equal(git(clone, 'cat-file', '-t', older), 'commit');
    assert.equal(git(clone, 'rev-list', '--count', 'HEAD'), commits, name);
  }
  await assert.rejects(fetchRef('v9', path.join(dir, 'full')), /no tag or branch v9/);
});

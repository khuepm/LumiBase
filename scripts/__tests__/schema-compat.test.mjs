import assert from 'node:assert/strict';
import test from 'node:test';
import { goldenPathProblem, withDatabase } from '../schema-compat.mjs';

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

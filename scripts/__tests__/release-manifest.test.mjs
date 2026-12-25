import assert from 'node:assert/strict';
import test from 'node:test';
import { buildManifest, describeSchema } from '../build-release-manifest.mjs';
import { manifestProblem } from '../db-check.mjs';

const tags = ['0000_a', '0001_b', '0002_c'];
const policy = (exceptions = [], release = '1.0.0', lastTag = '0000_a') => ({ baseline: { release, lastTag }, exceptions });
const previous = { version: '1.0.0', releaseDate: '2026-01-01', minimumSafeUpgradeVersion: '0.9.0', migrationWarning: false };
const build = (input = {}) =>
  buildManifest({ version: '1.1.0', previous, changelog: '## [1.1.0] - 2026-02-02\n', tags, policy: policy(), ...input }).stable;
const exception = (safeBecause, tag = '0002_c') => ({ tag, rule: 'DROP_OBJECT', safeBecause });

test('a release without exceptions is rolling safe and carries no warning', () => {
  const channel = build();
  assert.equal(channel.migrationWarning, false);
  assert.equal(channel.releaseDate, '2026-02-02');
  assert.equal(channel.minimumSafeUpgradeVersion, '0.9.0');
  assert.deepEqual(channel.schema, { from: '0001_b', to: '0002_c', count: 2, rollingSafe: true, rollbackTo: '1.0.0', exceptions: [] });
});

test('an exception raises the warning; only not-safe ends rolling safety', () => {
  const explained = build({ policy: policy([exception('The old code never reads it.')]) });
  assert.equal(explained.migrationWarning, true);
  assert.equal(explained.schema.rollingSafe, true);
  assert.deepEqual(explained.schema.exceptions, [{ tag: '0002_c', rule: 'DROP_OBJECT' }]);
  assert.equal(build({ policy: policy([exception('not-safe')]) }).schema.rollingSafe, false);
  // One of an earlier release does not count.
  assert.equal(build({ policy: policy([exception('not-safe', '0000_a')]) }).migrationWarning, false);
});

test('the environment can raise the warning but not lower it', () => {
  const risky = policy([exception('The old code never reads it.')]);
  assert.equal(build({ env: { LUMIBASE_MIGRATION_WARNING: 'true' } }).migrationWarning, true);
  assert.equal(build({ policy: risky, env: { LUMIBASE_MIGRATION_WARNING: 'false' } }).migrationWarning, true);
});

test('no migrations', () => {
  assert.deepEqual(describeSchema(['0000_a'], policy()), {
    from: null, to: null, count: 0, rollingSafe: true, rollbackTo: '1.0.0', exceptions: [],
  });
});

test('a docs build after the release does not rewrite what the release said', () => {
  const released = build();
  const later = [...tags, '0003_next_release'];
  // Baseline not moved yet, and moved.
  assert.deepEqual(build({ previous: released, tags: later }), released);
  assert.deepEqual(build({ previous: released, tags: later, policy: policy([], '1.1.0', '0002_c') }), released);
  assert.deepEqual(build({ previous: released, tags: later, policy: policy([], '1.1.0', '0002_c'), release: true }), released);
  // --release recomputes while the version is still in preparation.
  assert.equal(build({ previous: released, tags: later, release: true }).schema.count, 3);
});

test('db:check notices a manifest that no longer matches the tree', () => {
  const channel = build();
  const now = describeSchema(tags, policy());
  const grown = describeSchema([...tags, '0003_late'], policy());
  assert.equal(manifestProblem('1.1.0', channel, policy(), now), null);
  assert.match(manifestProblem('1.1.0', channel, policy(), grown), /db:release-baseline 1\.1\.0/);
  // During development the version is still the released one.
  assert.equal(manifestProblem('1.0.0', previous, policy(), grown), null);
});

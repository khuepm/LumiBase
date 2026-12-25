/**
 * The test case catalog (`pnpm test:catalog`) is only worth having while it is
 * true. These cases pin what `--check` must refuse: a listed test that is gone,
 * a criterion nobody accounted for, and a "planned" case on a shipped epic.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { expandRefs, loadCatalog, parseRequirements, parseTasks, parseTestFile, query, runCommand } from '../test-catalog.mjs';

const REQUIREMENTS = `# Requirements

## Glossary

1. Not a criterion: it is outside a requirement.

### Requirement 1: Runs once (B166)

**User Story:** …

#### Acceptance Criteria

1. THE worker SHALL claim the run
   with one statement.
2. A redelivered job SHALL be dropped.
2a. A deferred job SHALL keep its identity.

## Requirement 2 — History

1. A change SHALL keep the state before it.
`;

// Spelled in two parts so that this file is not itself read as a tagged test.
const TAG = '@' + 'covers';

const TEST_FILE = `import { describe, it } from 'vitest';
describe('runs', () => {
  it('claims a run once', () => {});
  it.each<[string, number]>([
    ['a', 1],
  ])('drops %s', () => {});
  // ${TAG} demo 1.2a
  it("keeps its identity, isn't lost", () => {});
  it.todo('later');
});
`;

function repo(catalog, { requirements = REQUIREMENTS, tests = { 'apps/cms/src/__tests__/runs.test.ts': TEST_FILE }, tasks = '' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'test-catalog-'));
  const write = (file, text) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  write('.kiro/specs/demo/requirements.md', requirements);
  write('.kiro/specs/demo/tasks.md', tasks);
  write('.kiro/specs/demo/test-catalog.json', JSON.stringify(catalog));
  write('.kiro/steering/out-of-scope-backlog.md', '| B166 | 2026-01-01 · demo | bug | `runs.ts` | A run executes twice. |\n');
  write('apps/cms/package.json', JSON.stringify({ name: '@lumibase/cms' }));
  for (const [file, text] of Object.entries(tests)) write(file, text);
  return root;
}

const COMPLETE = {
  epic: 'E99',
  release: '0.0.0',
  status: 'shipped',
  files: { runs: 'apps/cms/src/__tests__/runs.test.ts' },
  requirements: {
    '1.1': { tests: ['runs :: claims a run once'] },
    '1.2': { tests: ['runs :: drops %s'], gaps: ['No case for two consumers.'] },
    '2.1': { noTest: 'Reviewed by hand.' },
  },
};

function withRepo(catalog, options, body) {
  const root = repo(catalog, options);
  try {
    return body(root, loadCatalog(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('reads requirements under either heading level, with lettered criteria and wrapped lines', () => {
  const parsed = parseRequirements(REQUIREMENTS);
  assert.deepEqual(parsed.map((r) => [r.id, r.title]), [['1', 'Runs once (B166)'], ['2', 'History']]);
  assert.deepEqual(parsed[0].criteria.map((c) => c.id), ['1.1', '1.2', '1.2a']);
  assert.equal(parsed[0].criteria[0].text, 'THE worker SHALL claim the run with one statement.');
});

test('expands ranges of criteria the way tasks.md writes them', () => {
  assert.deepEqual(expandRefs('2.1–2.3, 2.7'), ['2.1', '2.2', '2.3', '2.7']);
  assert.deepEqual(expandRefs('R5.1–R5.3'), ['5.1', '5.2', '5.3']);
  assert.deepEqual(expandRefs('1.9b'), ['1.9b']);
});

test('reads tasks, their state and the criteria they name', () => {
  const tasks = parseTasks('### Slice 2 (Req 2.1)\n\n- [x] 2.1 claim\n  - _Requirements: 1.1–1.2_\n- [ ] 2.2 sweep\n');
  assert.deepEqual(tasks.map((t) => [t.done, t.refs.sort()]), [[true, ['1.1', '1.2', '2.1']], [false, ['2.1']]]);
});

test('finds test titles behind each-tables and generics, and the @covers comment above a test', () => {
  const parsed = parseTestFile(TEST_FILE);
  assert.deepEqual(parsed.titles.map((t) => t.title), ['runs', 'claims a run once', 'drops %s', "keeps its identity, isn't lost", 'later']);
  assert.deepEqual(parsed.covers, [{ epic: 'demo', refs: ['1.2a'], title: "keeps its identity, isn't lost" }]);
});

test('a complete catalog passes, and a tagged test counts without being listed', () => {
  withRepo(COMPLETE, {}, (root, catalog) => {
    assert.deepEqual(catalog.problems, []);
    const tagged = catalog.epics[0].requirements[0].criteria[2];
    assert.deepEqual(tagged.tests.map((t) => [t.title, t.source]), [["keeps its identity, isn't lost", 'tag']]);
  });
});

test('refuses a listed test file or test name that no longer exists', () => {
  const stale = structuredClone(COMPLETE);
  stale.requirements['1.1'].tests = ['runs :: claims a run twice', 'apps/cms/src/__tests__/gone.test.ts'];
  withRepo(stale, {}, (root, catalog) => {
    assert.equal(catalog.problems.length, 2);
    assert.match(catalog.problems[0], /1\.1: no test or describe named "claims a run twice"/);
    assert.match(catalog.problems[1], /1\.1: test file not found: apps\/cms\/src\/__tests__\/gone\.test\.ts/);
  });
});

test('refuses a criterion with neither a test nor a stated reason, and one that the spec does not have', () => {
  const thin = structuredClone(COMPLETE);
  delete thin.requirements['2.1'];
  thin.requirements['9.9'] = { noTest: 'x' };
  withRepo(thin, {}, (root, catalog) => {
    assert.deepEqual(catalog.problems.map((p) => p.replace(/^.*json: /, '')).sort(), [
      '"9.9" is not an acceptance criterion of requirements.md',
      '2.1 has no test, no planned case, no gap and no reason (noTest)',
    ]);
  });
});

test('planned cases stand in for tests only until the epic ships', () => {
  const planned = structuredClone(COMPLETE);
  planned.requirements['2.1'] = { planned: ['PATCH a flow → one revision holding the state before'] };
  withRepo({ ...planned, status: 'planned' }, {}, (root, catalog) => assert.deepEqual(catalog.problems, []));
  withRepo({ ...planned, status: 'shipped' }, {}, (root, catalog) => assert.match(catalog.problems[0], /2\.1 has no test/));
});

test('refuses a @covers comment that names an unknown epic or criterion', () => {
  const tests = { 'apps/cms/src/__tests__/runs.test.ts': `${TEST_FILE}\n// ${TAG} demo 7.7\nit('x', () => {});\n// ${TAG} nowhere 1.1\nit('y', () => {});\n` };
  withRepo(COMPLETE, { tests }, (root, catalog) => {
    assert.equal(catalog.problems.filter((p) => /@covers/.test(p)).length, 2);
  });
});

test('answers by epic, criterion, backlog id and text, with the command that runs the tests', () => {
  withRepo(COMPLETE, {}, (root, catalog) => {
    assert.deepEqual(query(catalog, ['E99', '1']).hits.map((h) => h.id), ['1.1', '1.2', '1.2a']);
    assert.deepEqual(query(catalog, ['demo', '2.1']).hits.map((h) => h.noTest), ['Reviewed by hand.']);
    const byBacklog = query(catalog, ['B166']);
    assert.deepEqual(byBacklog.hits.map((h) => h.id), ['1.1', '1.2', '1.2a']);
    assert.equal(byBacklog.backlog[0].text, 'A run executes twice.');
    assert.deepEqual(query(catalog, ['two consumers']).hits.map((h) => h.id), ['1.2']);
    assert.equal(
      runCommand(root, 'apps/cms/src/__tests__/runs.test.ts', 'drops %s'),
      'pnpm -F @lumibase/cms exec vitest run src/__tests__/runs.test.ts -t "drops"',
    );
  });
});

test('the catalogs of this repository are complete and name tests that exist', () => {
  const catalog = loadCatalog();
  assert.deepEqual(catalog.problems, []);
  assert.ok(catalog.epics.length >= 5);
});

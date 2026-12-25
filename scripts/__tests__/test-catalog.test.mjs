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

import { expandRefs, loadCatalog, parseRequirements, parseTasks, parseTestFile, query, runCommand, testNeeds, titlePattern } from '../test-catalog.mjs';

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
  if (requirements !== null) write('.kiro/specs/demo/requirements.md', requirements);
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
    '1.2': { tests: ['runs :: drops %s'], gaps: ['No case for two consumers. [owner: someone]'] },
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
  // A heading that names criteria and has no checkbox is a task of its own, with the tests it asks for.
  const headed = parseTasks('### T3 — Health probe (R3)\n- **File:** x\n- **Test:** (a) 50 calls, 0 jobs\n- **Xong khi:** green\n');
  assert.deepEqual(headed.map((t) => [t.done, t.refs, t.tests]), [[null, ['3'], ['(a) 50 calls, 0 jobs']]]);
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

test('reads the other heading styles, and a requirement without numbered criteria as one criterion', () => {
  const parsed = parseRequirements('### R1 — Scope\n\n1. First.\n\n**R3 — Probe is read-only.** It writes no job.\nOld data is cleaned once.\n\n### Requirement 5b — Erasure\n\n1. Gone.\n');
  assert.deepEqual(parsed.map((r) => [r.id, r.criteria.map((c) => c.id)]), [['1', ['1.1']], ['3', ['3']], ['5b', ['5b.1']]]);
  assert.equal(parsed[1].criteria[0].text, 'Probe is read-only. It writes no job. Old data is cleaned once.');
});

test('until an epic ships, a task that names a criterion is its planned case; a catalog ahead of its spec is not checked', () => {
  const ahead = { epic: 'E98', release: '0.0.0', status: 'building', requirements: {} };
  withRepo(ahead, { tasks: '### S1 (Req 1)\n- [ ] claim\n  - Test: two consumers, one run\n### S2\n- [ ] history\n  - _Requirements: 2.1_\n' }, (root, catalog) => {
    assert.deepEqual(catalog.problems, []);
    assert.deepEqual(catalog.epics[0].requirements[0].criteria[0].tasks[0].tests, ['two consumers, one run']);
  });
  withRepo({ ...ahead, status: 'shipped' }, { tasks: '### S1 (Req 1, 2.1)\n- [x] all\n' }, (root, catalog) => assert.equal(catalog.problems.length, 3));
  withRepo(ahead, { requirements: null }, (root, catalog) => {
    assert.deepEqual(catalog.problems, []);
    assert.equal(catalog.epics[0].specMissing, true);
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
      "pnpm -F @lumibase/cms exec vitest run src/__tests__/runs.test.ts -t 'drops .*'",
    );
  });
});

test('a test name becomes a literal pattern with its placeholders left open', () => {
  assert.equal(titlePattern('refuses $label (path "%s", %o) [1+1]'), 'refuses .* \\(path ".*", .*\\) \\[1\\+1\\]');
  assert.equal(titlePattern('keeps the newest ${KEPT}'), 'keeps the newest .*');
});

test('names the runner and the services a test needs', () => {
  assert.equal(runCommand('/x', 'scripts/__tests__/a.test.mjs', "isn't lost"), "node --test --test-name-pattern='isn'\\''t lost' scripts/__tests__/a.test.mjs");
  assert.match(runCommand('/x', 'e2e/a.spec.ts', 'opens', "import { test } from '@playwright/test';"), /playwright test e2e\/a\.spec\.ts -g 'opens' --trace off$/);
  assert.deepEqual(testNeeds('a.db.integration.test.ts', 'process.env.REDIS_URL'), ['Postgres (DATABASE_URL)', 'Redis (REDIS_URL)']);
  assert.deepEqual(testNeeds('a.test.ts', ''), []);
});

test('answers for a file: its own tests, the tests that import it, and the tasks that name it', () => {
  const tests = {
    'apps/cms/src/__tests__/runs.test.ts': `import { claim } from '../services/runs';\n${TEST_FILE}`,
    'apps/cms/src/services/runs.ts': 'export const claim = 1;\n',
  };
  const tasks = '### S2\n- [x] history\n  - File: `apps/cms/src/services/history.ts`\n  - _Requirements: 2.1_\n';
  withRepo(COMPLETE, { tests, tasks }, (root, catalog) => {
    assert.deepEqual(query(catalog, ['apps/cms/src/services/runs.ts']).hits.map((h) => [h.id, h.why]), [
      ['1.1', 'exercised by its tests'], ['1.2', 'exercised by its tests'], ['1.2a', 'exercised by its tests'],
    ]);
    assert.deepEqual(query(catalog, ['apps/cms/src/__tests__/runs.test.ts']).hits.map((h) => h.why), ['test', 'test', 'test']);
    assert.deepEqual(query(catalog, ['apps/cms/src/services/history.ts']).hits.map((h) => [h.id, h.why]), [['2.1', 'named by its task']]);
  });
});

test('answers for a release flag or feature only when the source declares it, and suggests what a miss may have meant', () => {
  const tests = {
    'apps/cms/src/__tests__/runs.test.ts': TEST_FILE,
    'apps/cms/src/modules/release-flags/registry.ts': "export const flags = [{ key: 'runs.once' }];\n",
    'apps/cms/src/modules/runs/feature.descriptor.ts': "export const featureDescriptor = { key: 'runs' };\n",
  };
  withRepo({ ...COMPLETE, flags: ['runs.once'], features: ['runs'] }, { tests }, (root, catalog) => {
    assert.deepEqual(catalog.problems, []);
    assert.equal(query(catalog, ['runs.once']).hits.length, 4);
    assert.deepEqual(query(catalog, ['dem0']).suggestions, ['demo']);
  });
  withRepo({ ...COMPLETE, flags: ['runs.twice'], features: ['walks'] }, { tests }, (root, catalog) => {
    assert.deepEqual(catalog.problems.map((p) => p.replace(/^.*json: /, '')), [
      'flag "runs.twice" is not declared in apps/cms/src/modules/release-flags/registry.ts',
      'feature "walks" is not declared by a feature descriptor',
    ]);
  });
});

test('a gap needs a backlog id or an owner, and noTest a reason', () => {
  const loose = structuredClone(COMPLETE);
  loose.requirements['1.2'].gaps = ['No case for two consumers.', 'Tracked. (B166)'];
  loose.requirements['2.1'] = { noTest: 'n/a' };
  withRepo(loose, {}, (root, catalog) => {
    assert.deepEqual(catalog.problems.map((p) => p.replace(/^.*json: /, '').slice(0, 39)), [
      '1.2: a gap needs a backlog id (B123) or',
      '2.1: noTest needs a reason',
    ]);
  });
});

test('the catalogs of this repository are complete and name tests that exist', () => {
  const catalog = loadCatalog();
  assert.deepEqual(catalog.problems, []);
  assert.ok(catalog.epics.length >= 5);
});

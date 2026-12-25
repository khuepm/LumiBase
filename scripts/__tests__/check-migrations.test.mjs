import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DRIZZLE_DIR, lintMigrations, lintRepo, readJournal, readPolicy, splitStatements } from '../check-migrations.mjs';
import { advanceBaseline } from '../release-baseline.mjs';

const tmpDirs = [];
test.after(() => tmpDirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

const BASE_SQL = `
CREATE TABLE "lumibase_things" ("id" text PRIMARY KEY, "name" text NOT NULL, "owner" text);
CREATE INDEX "things_name_idx" ON "lumibase_things" ("name");
CREATE FUNCTION lumibase_touch() RETURNS trigger AS $$ BEGIN RETURN NEW; END $$ LANGUAGE plpgsql;
`;

/** A journal with one released migration and the given unreleased ones. */
function repo(...unreleased) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lb-lint-'));
  tmpDirs.push(dir);
  fs.mkdirSync(path.join(dir, 'meta'));
  const files = { '0000_base': BASE_SQL };
  unreleased.forEach((sql, i) => (files[`000${i + 1}_next`] = sql));
  for (const [tag, sql] of Object.entries(files)) fs.writeFileSync(path.join(dir, `${tag}.sql`), sql);
  fs.writeFileSync(
    path.join(dir, 'meta/_journal.json'),
    JSON.stringify({ entries: Object.keys(files).map((tag, idx) => ({ idx, tag, when: idx + 1 })) }),
  );
  const policy = { version: 1, baseline: { release: '1.0.0', ref: 'v1.0.0', lastTag: '0000_base' }, released: {}, exceptions: [] };
  const readAtRef = (file) =>
    file === 'package.json' ? '{"version":"1.0.0"}'
    : file.endsWith('_journal.json') ? JSON.stringify({ entries: [{ tag: '0000_base' }] })
    : fs.readFileSync(path.join(dir, path.basename(file)));
  return { dir, policy: advanceBaseline(policy, '1.0.0', readAtRef) };
}

const lint = ({ dir, policy }, options = {}) => lintMigrations({ drizzleDir: dir, policy, ...options });
const rules = (...sql) => lint(repo(...sql)).findings.map((f) => f.rule);

// --- the repository itself --------------------------------------------------

test('the repository is clean', () => {
  const result = lintRepo();
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.findings.filter((f) => !f.excepted), []);
});

/** Classify one real, released migration as if it were new. */
function asUnreleased(tag) {
  const tags = readJournal(DRIZZLE_DIR).map((e) => e.tag);
  const policy = { ...readPolicy(), baseline: { release: 'x', ref: 'x', lastTag: tags.at(-1) }, exceptions: [] };
  const counts = {};
  for (const f of lintMigrations({ drizzleDir: DRIZZLE_DIR, policy, treatAsUnreleased: [tag] }).findings) {
    counts[f.rule] = (counts[f.rule] ?? 0) + 1;
  }
  return counts;
}

for (const [tag, expected] of Object.entries({
  '0024_organizations': { ALTER_COLUMN_NULLABILITY: 2, CONSTRAINT_ON_EXISTING: 1 },
  '0065_ap_drop_inbox_pending': { DROP_OBJECT: 1, DATA_REWRITE: 1 },
  '0070_item_reference_fks': { DYNAMIC_SQL: 2, UNCLASSIFIED: 3 },
  '0072_environment_merge': { DROP_OBJECT: 2, CONSTRAINT_ON_EXISTING: 2 },
  '0080_identity_pools': {
    ALTER_COLUMN_DEFAULT: 1,
    ALTER_COLUMN_NULLABILITY: 2,
    CONSTRAINT_ON_EXISTING: 3,
    DROP_OBJECT: 4,
    FUNCTION_REPLACED: 2,
    RENAME: 4,
    TRIGGER_ON_EXISTING: 4,
    UNIQUE_ON_EXISTING: 5,
  },
  '0092_cdc_occurred_at_millis': { ALTER_COLUMN_TYPE: 2 },
  // The migrations of v2.7.0: additive, except a CHECK on an existing table.
  '0094_forms': {},
  '0095_feature_changes': {},
  '0096_agent_run_contract': { CONSTRAINT_ON_EXISTING: 1 },
  '0097_flow_revisions_mail_sends': {},
})) {
  test(`real migration ${tag}`, () => assert.deepEqual(asUnreleased(tag), expected));
}

// --- splitting --------------------------------------------------------------

test('splits outside strings, comments, quoted names and dollar quotes', () => {
  const parts = splitStatements(`
    SELECT 'a;b', "x;y", E'it\\'s;', $a$ ; $b$ ; $b$ ; $a$; -- DROP TABLE a;
    /* DROP TABLE b; /* nested */ ; */ SELECT 2
    --> statement-breakpoint
  `);
  assert.equal(parts.length, 2);
  assert.equal(parts[1].masked, 'SELECT 2');
  assert.match(parts[0].text, /'a;b'/);
  assert.doesNotMatch(parts[0].masked, /a;b/);
});

test('an unterminated string is a finding, not a pass', () => {
  assert.deepEqual(rules(`INSERT INTO lumibase_things (id, name) VALUES ('a, b);`), ['UNCLASSIFIED']);
});

test('keywords in comments and strings are ignored', () => {
  assert.deepEqual(rules(`-- DROP TABLE lumibase_things;\nCOMMENT ON TABLE lumibase_things IS 'DROP TABLE x; REVOKE';`), []);
});

test('statements inside DO are classified like the others', () => {
  const wrap = (sql) => `DO $x$ BEGIN\n IF NOT EXISTS (SELECT 1) THEN ${sql}; END IF;\nEXCEPTION WHEN duplicate_object THEN null; END $x$;`;
  assert.deepEqual(rules(wrap('ALTER TABLE lumibase_things ADD COLUMN extra text')), []);
  assert.deepEqual(rules(wrap('ALTER TABLE lumibase_things DROP COLUMN name')), ['DROP_OBJECT']);
  assert.deepEqual(rules(wrap(`EXECUTE 'DROP TABLE lumibase_things'`)), ['DYNAMIC_SQL']);
});

// --- one case per rule, and its additive neighbour ----------------------------

const T = 'lumibase_things';
const NEW = `CREATE TABLE "lumibase_new" ("id" text PRIMARY KEY, "thing_id" text REFERENCES "public"."${T}"("id") ON DELETE cascade);`;

for (const [name, sql, expected] of [
  ['drop table', `DROP TABLE IF EXISTS ${T};`, ['DROP_OBJECT']],
  ['drop among several actions', `ALTER TABLE ${T} ADD COLUMN a text, DROP COLUMN name;`, ['DROP_OBJECT']],
  ['drop constraint', `ALTER TABLE ${T} DROP CONSTRAINT x;`, ['DROP_OBJECT']],
  ['drop of a released index that is recreated', `DROP INDEX IF EXISTS things_name_idx; CREATE INDEX things_name_idx ON ${T} (name, id);`, ['DROP_OBJECT']],
  ['drop + create of an object new in this file', `DROP INDEX IF EXISTS new_idx; CREATE INDEX new_idx ON ${T} (name);`, []],
  ['rename table', `ALTER TABLE ${T} RENAME TO other;`, ['RENAME']],
  ['rename index', `ALTER INDEX things_name_idx RENAME TO other;`, ['RENAME']],
  ['column type', `ALTER TABLE ${T} ALTER COLUMN name TYPE varchar(20);`, ['ALTER_COLUMN_TYPE']],
  ['set not null', `ALTER TABLE ${T} ALTER owner SET NOT NULL;`, ['ALTER_COLUMN_NULLABILITY']],
  ['set not null on a column added here', `ALTER TABLE ${T} ADD COLUMN a text; ALTER TABLE ${T} ALTER COLUMN a SET NOT NULL;`, ['ALTER_COLUMN_NULLABILITY']],
  ['default', `ALTER TABLE ${T} ALTER COLUMN owner SET DEFAULT 'x';`, ['ALTER_COLUMN_DEFAULT']],
  ['nullable column', `ALTER TABLE ${T} ADD COLUMN IF NOT EXISTS a text;`, []],
  ['required column with default', `ALTER TABLE ${T} ADD COLUMN a text DEFAULT 'x' NOT NULL;`, []],
  ['required column', `ALTER TABLE ${T} ADD COLUMN a text NOT NULL;`, ['ADD_COLUMN_REQUIRED']],
  ['required column with DEFAULT NULL', `ALTER TABLE ${T} ADD a text NOT NULL DEFAULT NULL;`, ['ADD_COLUMN_REQUIRED']],
  ['check', `ALTER TABLE ${T} ADD CONSTRAINT c CHECK (name <> '');`, ['CONSTRAINT_ON_EXISTING']],
  ['check NOT VALID still binds new writes', `ALTER TABLE ${T} ADD CONSTRAINT c CHECK (name <> '') NOT VALID;`, ['CONSTRAINT_ON_EXISTING']],
  ['foreign key on an existing column', `ALTER TABLE ${T} ADD FOREIGN KEY (owner) REFERENCES ${T}(id) ON DELETE CASCADE;`, ['CONSTRAINT_ON_EXISTING']],
  ['foreign key on a new column', `ALTER TABLE ${T} ADD COLUMN p text; ALTER TABLE ${T} ADD CONSTRAINT f FOREIGN KEY (p) REFERENCES ${T}(id) ON DELETE set null;`, []],
  ['foreign key on a new column with a default', `ALTER TABLE ${T} ADD COLUMN p text DEFAULT 'x' REFERENCES ${T}(id) ON DELETE cascade;`, ['CONSTRAINT_ON_EXISTING']],
  ['unique index on existing columns', `CREATE UNIQUE INDEX u ON ${T} (name);`, ['UNIQUE_ON_EXISTING']],
  ['unique index with a new nullable column', `ALTER TABLE ${T} ADD COLUMN k text; CREATE UNIQUE INDEX u ON ${T} (name, k) WHERE k IS NOT NULL;`, []],
  ['unique index on a new column with a default', `ALTER TABLE ${T} ADD COLUMN k text DEFAULT ''; CREATE UNIQUE INDEX u ON ${T} (k);`, ['UNIQUE_ON_EXISTING']],
  ['unique index, nulls not distinct', `ALTER TABLE ${T} ADD COLUMN k text; CREATE UNIQUE INDEX u ON ${T} (k) NULLS NOT DISTINCT;`, ['UNIQUE_ON_EXISTING']],
  ['inline unique with a default', `ALTER TABLE ${T} ADD COLUMN k text DEFAULT 'x' UNIQUE;`, ['UNIQUE_ON_EXISTING']],
  ['index', `CREATE INDEX CONCURRENTLY IF NOT EXISTS i ON ${T} USING btree (lower(name));`, []],
  ['index expression with a cast', `CREATE INDEX i ON ${T} ((name::int));`, ['UNCLASSIFIED']],
  ['new table', NEW, []],
  ['new table that blocks deletes of its parent', `CREATE TABLE lumibase_new (id text, thing_id text REFERENCES ${T}(id));`, ['FK_BLOCKS_DELETE']],
  ['anything on a new table', `${NEW} ALTER TABLE lumibase_new ADD CONSTRAINT c CHECK (id <> ''); CREATE UNIQUE INDEX u ON lumibase_new (thing_id); ALTER TABLE lumibase_new ENABLE ROW LEVEL SECURITY;`, []],
  ['IF NOT EXISTS does not make a released table new', `CREATE TABLE IF NOT EXISTS ${T} (id text); CREATE UNIQUE INDEX u ON ${T} (name);`, ['UNIQUE_ON_EXISTING']],
  ['IF NOT EXISTS does not make a released column new', `ALTER TABLE ${T} ADD COLUMN IF NOT EXISTS owner text; CREATE UNIQUE INDEX u ON ${T} (owner);`, ['UNIQUE_ON_EXISTING']],
  ['trigger', `CREATE TRIGGER t BEFORE INSERT ON ${T} FOR EACH ROW EXECUTE FUNCTION f();`, ['TRIGGER_ON_EXISTING']],
  ['new function', `CREATE FUNCTION f() RETURNS int AS $$ SELECT 1; DROP TABLE x; $$ LANGUAGE sql;`, []],
  ['replaced function', `CREATE OR REPLACE FUNCTION public.lumibase_touch() RETURNS trigger AS $$ $$ LANGUAGE plpgsql;`, ['FUNCTION_REPLACED']],
  ['fill a new column', `ALTER TABLE ${T} ADD COLUMN a text; UPDATE ${T} t SET a = (SELECT name FROM ${T} x WHERE x.id = t.id) WHERE a IS NULL;`, []],
  ['rewrite an existing column', `ALTER TABLE ${T} ADD COLUMN a text; UPDATE ${T} SET a = name, name = '';`, ['DATA_REWRITE']],
  ['insert', `INSERT INTO ${T} (id, name) VALUES ('a', 'b') ON CONFLICT DO NOTHING;`, []],
  ['upsert', `INSERT INTO ${T} (id, name) VALUES ('a', 'b') ON CONFLICT (id) DO UPDATE SET name = 'b';`, ['DATA_REWRITE']],
  ['delete', `DELETE FROM ${T} WHERE id = 'a';`, ['DATA_DELETE']],
  ['delete hidden in a CTE', `WITH d AS (DELETE FROM ${T} RETURNING *) SELECT * FROM d;`, ['UNCLASSIFIED']],
  ['truncate', `TRUNCATE ${T};`, ['DATA_DELETE']],
  ['rls', `ALTER TABLE ${T} ENABLE ROW LEVEL SECURITY; CREATE POLICY p ON ${T} USING (true);`, ['RLS_ON_EXISTING', 'RLS_ON_EXISTING']],
  ['revoke', `REVOKE SELECT ON ${T} FROM app;`, ['REVOKE']],
  ['unknown statement', `ALTER TYPE mood ADD VALUE 'ok';`, ['UNCLASSIFIED']],
  ['function call', `SELECT lumibase_do_anything();`, ['UNCLASSIFIED']],
]) {
  test(`rule: ${name}`, () => assert.deepEqual(rules(sql), expected));
}

test('a table created by an earlier unreleased migration is new to the previous release', () => {
  assert.deepEqual(rules(NEW, 'CREATE UNIQUE INDEX u ON lumibase_new (thing_id);'), []);
});

// --- released migrations ------------------------------------------------------

test('a released migration cannot be edited, lost or left without a hash', () => {
  const edited = repo();
  fs.appendFileSync(path.join(edited.dir, '0000_base.sql'), ' ');
  assert.deepEqual(lint(edited).problems.map((p) => p.rule), ['RELEASED_MIGRATION_EDITED']);
  assert.equal(lint(edited).ok, false);

  const lost = repo();
  fs.rmSync(path.join(lost.dir, '0000_base.sql'));
  assert.deepEqual(lint(lost).problems.map((p) => p.rule), ['RELEASED_MIGRATION_MISSING']);

  const unhashed = repo();
  unhashed.policy.released = {};
  assert.deepEqual(lint(unhashed).problems.map((p) => p.rule), ['RELEASED_MIGRATION_MISSING']);
});

test('an unknown baseline is a broken policy, not a finding', () => {
  const broken = repo();
  broken.policy.baseline = { ...broken.policy.baseline, lastTag: '0042_nope' };
  assert.throws(() => lint(broken), { code: 'BASELINE_UNKNOWN' });
});

test('moving the baseline refuses an edited migration and a wrong version', () => {
  const { policy, dir } = repo();
  const read = (sql, version = '1.1.0') => (file) =>
    file === 'package.json' ? JSON.stringify({ version })
    : file.endsWith('_journal.json') ? fs.readFileSync(path.join(dir, 'meta/_journal.json'))
    : sql;
  assert.throws(() => advanceBaseline(policy, '1.1.0', read('SELECT 1')), /other content/);
  assert.throws(() => advanceBaseline(policy, '1.1.0', read(BASE_SQL, '1.0.9')), /says version 1\.0\.9/);
  assert.equal(advanceBaseline(policy, '1.1.0', read(BASE_SQL)).baseline.ref, 'v1.1.0');
});

// --- exceptions -----------------------------------------------------------------

function withException(sql, change = {}) {
  const target = repo(sql);
  const [finding] = lint(target).findings;
  target.policy.exceptions = [
    {
      tag: finding.tag,
      rule: finding.rule,
      statement: finding.statementHash,
      reason: 'The check only names a column that is new here.',
      safeBecause: 'The previous release leaves that column NULL.',
      approvedBy: 'khuepm',
      addedIn: '1.1.0',
      ...change,
    },
  ];
  return target;
}
const CHECK = `ALTER TABLE ${T} ADD CONSTRAINT c CHECK (name <> '');`;

test('an exception covers exactly the statement it names', () => {
  const target = withException(CHECK);
  assert.equal(lint(target).ok, true);

  // Formatting and comments do not change the hash; the content of a string does.
  fs.writeFileSync(path.join(target.dir, '0001_next.sql'), `-- why\n${CHECK.replace(' ADD', '\n  ADD')}`);
  assert.equal(lint(target).ok, true);
  fs.writeFileSync(path.join(target.dir, '0001_next.sql'), CHECK.replace("''", "'x'"));
  const changed = lint(target);
  assert.equal(changed.ok, false);
  assert.deepEqual(changed.problems.map((p) => p.rule), ['EXCEPTION_UNUSED']);
});

test('an exception needs every field and real reasons', () => {
  for (const change of [{ reason: 'because' }, { safeBecause: 'fine' }, { approvedBy: '' }, { rule: 'NOPE' }]) {
    const result = lint(withException(CHECK, change));
    assert.deepEqual(result.problems.map((p) => p.rule), ['EXCEPTION_INVALID'], JSON.stringify(change));
    assert.equal(result.ok, false);
  }
});

test('a not-safe exception needs an upgrade note', () => {
  const target = withException(CHECK, { safeBecause: 'not-safe' });
  assert.deepEqual(lint(target, { changelog: '## [Unreleased]\n' }).problems.map((p) => p.rule), ['EXCEPTION_INVALID']);
  const old = '## [Unreleased]\n\n## [0.9.0]\n0001_next';
  assert.equal(lint(target, { changelog: old, releaseVersion: '1.1.0' }).ok, false);
  assert.equal(lint(target, { changelog: '## [Unreleased]\n- `0001_next` stops the app.\n' }).ok, true);
});

test('no environment variable turns the lint off', () => {
  const source = fs.readFileSync(new URL('../check-migrations.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /process\.env/);
});

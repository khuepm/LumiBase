#!/usr/bin/env node
/**
 * Additive-only lint for unreleased migrations (`pnpm db:lint`).
 *
 * During a rolling upgrade, and after an app rollback, the code of the previous
 * release (the Baseline) runs on the new schema. This check refuses a migration
 * that could break it. It needs no database.
 *
 * - It is an allowlist: a statement it does not recognise is a finding
 *   (`UNCLASSIFIED`), never a pass.
 * - Only migrations after `baseline.lastTag` are classified. Released ones are
 *   pinned by content hash instead: editing one makes every database that
 *   already applied it refuse to migrate (packages/database/src/migration-guard.ts).
 * - The only way past a finding is an Exception in
 *   `packages/database/migration-policy.json`, reviewed with the PR. There is no
 *   flag, environment variable or SQL comment that turns a rule off.
 *
 * It guards against mistakes, not against someone who wants to get past it. What
 * it cannot see is listed in packages/database/README.md.
 *
 * Exit codes: 0 clean, 1 findings, 2 broken policy or journal.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(import.meta.dirname, '..');
export const DRIZZLE_DIR = path.join(REPO_ROOT, 'packages/database/drizzle');
export const POLICY_PATH = path.join(REPO_ROOT, 'packages/database/migration-policy.json');
const CHANGELOG_PATH = path.join(REPO_ROOT, 'CHANGELOG.md');

/** Broken input (policy, journal): exit code 2, not a finding. */
export class PolicyError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}

const EXPAND = 'expand/contract: ';
/** One line per rule on how to rewrite the change. */
export const HINTS = {
  DROP_OBJECT: `${EXPAND}stop using it in this release, drop it in the next one.`,
  RENAME: `${EXPAND}add the new name, write both, move readers, drop the old name one release later.`,
  ALTER_COLUMN_TYPE: `${EXPAND}add a new column of the new type, fill it, move readers, drop the old one later.`,
  ALTER_COLUMN_NULLABILITY: `${EXPAND}make the code write a value first; tighten the column one release later.`,
  ALTER_COLUMN_DEFAULT: `${EXPAND}rows the previous release inserts take this default; change it one release later.`,
  ADD_COLUMN_REQUIRED: 'add it nullable or with a constant DEFAULT: the previous release does not write it.',
  CONSTRAINT_ON_EXISTING:
    'make the code obey it in this release and add it in the next. NOT VALID does not help: it still checks new writes.',
  UNIQUE_ON_EXISTING:
    'include a new nullable column without DEFAULT in the key, or add the index one release after the code obeys it.',
  FK_BLOCKS_DELETE:
    'use ON DELETE CASCADE or SET NULL: the previous release deletes the parent row without knowing this table.',
  TRIGGER_ON_EXISTING: 'it also runs for writes of the previous release; do the work in code, or explain it in an Exception.',
  FUNCTION_REPLACED: 'create a function under a new name: existing triggers and defaults call this one.',
  DATA_REWRITE: `${EXPAND}write to a new column; the previous release still reads the old values.`,
  DATA_DELETE: 'delete the rows one release after the code stops reading them.',
  RLS_ON_EXISTING: 'the previous release may not set the scope and would see no rows.',
  REVOKE: 'revoke one release after the code stops needing it.',
  DYNAMIC_SQL: 'write the statements out: EXECUTE cannot be classified.',
  UNCLASSIFIED: 'not a form this lint knows to be additive. Rewrite it, or add an Exception that explains it.',
};

// ---------------------------------------------------------------------------
// Splitting
// ---------------------------------------------------------------------------

/**
 * Split SQL into statements at `;` outside comments, strings, quoted names and
 * dollar quotes. Each statement has:
 * - `text`: comments removed and whitespace collapsed, strings kept (hashed and shown);
 * - `masked`: the same with string contents replaced by `'?'` and dollar-quoted
 *   bodies by `$?$`, so keywords inside them are never matched;
 * - `bodies`: the dollar-quoted bodies in order.
 * `complete` is false when a string, comment or dollar quote never ends.
 */
export function splitStatements(sql) {
  const statements = [];
  let text = '';
  let masked = '';
  let bodies = [];
  let complete = true;
  let i = 0;

  const flush = () => {
    if (masked.trim()) statements.push({ text: text.trim(), masked: masked.trim(), bodies, complete: true });
    text = '';
    masked = '';
    bodies = [];
  };
  const space = () => {
    if (!text.endsWith(' ')) text += ' ';
    if (!masked.endsWith(' ')) masked += ' ';
  };

  while (i < sql.length) {
    const c = sql[i];
    if (c === '-' && sql[i + 1] === '-') {
      const end = sql.indexOf('\n', i);
      i = end < 0 ? sql.length : end;
      space();
    } else if (c === '/' && sql[i + 1] === '*') {
      let depth = 1; // Postgres block comments nest.
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql.startsWith('/*', i)) (depth += 1), (i += 2);
        else if (sql.startsWith('*/', i)) (depth -= 1), (i += 2);
        else i += 1;
      }
      if (depth > 0) complete = false;
      space();
    } else if (c === "'" || c === '"') {
      const escapes = c === "'" && /(^|[^\w$])[eE]$/.test(masked);
      let j = i + 1;
      let closed = false;
      while (j < sql.length) {
        if (escapes && sql[j] === '\\') j += 2;
        else if (sql[j] === c && sql[j + 1] === c) j += 2;
        else if (sql[j] === c) {
          closed = true;
          j += 1;
          break;
        } else j += 1;
      }
      if (!closed) complete = false;
      const literal = sql.slice(i, j);
      text += literal;
      masked += c === "'" ? "'?'" : literal;
      i = j;
    } else if (c === '$' && !/[\w$]$/.test(masked) && /^\$(?:[A-Za-z_]\w*)?\$/.test(sql.slice(i, i + 80))) {
      const tag = /^\$(?:[A-Za-z_]\w*)?\$/.exec(sql.slice(i, i + 80))[0];
      const end = sql.indexOf(tag, i + tag.length);
      if (end < 0) complete = false;
      const stop = end < 0 ? sql.length : end;
      bodies.push(sql.slice(i + tag.length, stop));
      text += sql.slice(i, end < 0 ? sql.length : end + tag.length);
      masked += '$?$';
      i = end < 0 ? sql.length : end + tag.length;
    } else if (c === ';') {
      flush();
      i += 1;
    } else if (/\s/.test(c)) {
      space();
      i += 1;
    } else {
      text += c;
      masked += c;
      i += 1;
    }
  }
  flush();
  if (!complete && statements.length > 0) statements.at(-1).complete = false;
  return statements;
}

/** Split at commas outside parentheses and quoted names. Takes masked text. */
function splitTopLevel(masked) {
  const parts = [];
  let depth = 0;
  let quoted = false;
  let from = 0;
  for (let i = 0; i < masked.length; i += 1) {
    const c = masked[i];
    if (c === '"') quoted = !quoted;
    if (quoted) continue;
    if (c === '(') depth += 1;
    else if (c === ')') depth -= 1;
    else if (c === ',' && depth === 0) {
      parts.push(masked.slice(from, i).trim());
      from = i + 1;
    }
  }
  parts.push(masked.slice(from).trim());
  return parts.filter(Boolean);
}

/** The text without anything in parentheses. */
function outsideParens(masked) {
  let depth = 0;
  let out = '';
  for (const c of masked) {
    if (c === '(') depth += 1;
    else if (c === ')') depth -= 1;
    else if (depth === 0) out += c;
  }
  return out;
}

/** Contents of the parenthesised group that starts at `open`, and what follows. */
function parenGroup(masked, open) {
  let depth = 0;
  for (let i = open; i < masked.length; i += 1) {
    if (masked[i] === '(') depth += 1;
    else if (masked[i] === ')' && (depth -= 1) === 0) {
      return { inner: masked.slice(open + 1, i), after: masked.slice(i + 1).trim() };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------

const ID = '(?:"(?:[^"]|"")+"|[A-Za-z_][\\w$]*)';
const NAME = `${ID}(?:\\s*\\.\\s*${ID})*`;
const re = (source) => new RegExp(`^${source.replaceAll(' ', '\\s+')}`, 'i');

/** Canonical name: unquoted parts lower-cased, `public.` dropped. */
function canon(name) {
  const parts = name.match(new RegExp(ID, 'g')) ?? [name];
  const clean = parts.map((p) => (p.startsWith('"') ? p.slice(1, -1).replaceAll('""', '"') : p.toLowerCase()));
  if (clean.length > 1 && clean[0] === 'public') clean.shift();
  return clean.join('.');
}

const CREATE_TABLE = re(`CREATE (?:UNLOGGED )?TABLE (?:IF NOT EXISTS )?(${NAME})\\s*\\(`);
const CREATE_INDEX = re(
  `CREATE (UNIQUE )?INDEX (?:CONCURRENTLY )?(?:IF NOT EXISTS )?(?:(?!ON\\b)(${NAME}) )?ON (?:ONLY )?(${NAME})\\s*(?:USING ${ID}\\s*)?\\(`,
);
const CREATE_FUNCTION = re(`CREATE (?:OR REPLACE )?FUNCTION (${NAME})\\s*\\(`);
const CREATE_TRIGGER = re(`CREATE (?:OR REPLACE )?(?:CONSTRAINT )?TRIGGER (${ID}) .*? ON (${NAME})`);
const CREATE_POLICY = re(`CREATE POLICY (${ID}) ON (${NAME})`);
const ALTER_TABLE = re(`ALTER TABLE (?:IF EXISTS )?(?:ONLY )?(${NAME}) `);
const ADD_CONSTRAINT = re(`ADD (?:CONSTRAINT (${ID}) )?(?=(?:CHECK|UNIQUE|PRIMARY|FOREIGN|EXCLUDE)\\b)`);
const ADD_COLUMN = re(`ADD (?:COLUMN )?(IF NOT EXISTS )?(${ID}) `);

/** Column names a CREATE TABLE body declares, and its raw items. */
function tableItems(masked) {
  const match = CREATE_TABLE.exec(masked);
  if (!match) return null;
  const group = parenGroup(masked, match[0].length - 1);
  if (!group) return null;
  const items = splitTopLevel(group.inner);
  const columns = items
    .filter((item) => !/^(?:CONSTRAINT|CHECK|UNIQUE|PRIMARY|FOREIGN|EXCLUDE|LIKE)\b/i.test(item))
    .map((item) => canon(new RegExp(`^${ID}`).exec(item)?.[0] ?? item));
  return { table: canon(match[1]), items, columns, after: group.after };
}

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

const NOOP = /^(?:BEGIN|COMMIT|END|END IF|NULL|RAISE NOTICE\b.*)$/i;
/** plpgsql control words that may stand in front of a statement in a DO body. */
const CONTROL = /^(?:BEGIN|ELSE|EXCEPTION|(?:IF|ELSIF|ELSEIF|WHEN)\b.*?\bTHEN)(?:\s+|$)/i;

/** Statements of a file in order, with the contents of DO bodies in place. */
export function flatten(sql) {
  const out = [];
  splitStatements(sql).forEach((statement, index) => {
    if (!/^DO\b/i.test(statement.masked) || !statement.complete || statement.bodies.length !== 1) {
      out.push({ ...statement, index: index + 1, inDo: false });
      return;
    }
    for (const inner of splitStatements(statement.bodies[0])) {
      let { text, masked } = inner;
      // Control words contain no strings unless a condition does, so cut both
      // versions by keyword and keep them in step.
      for (let match = CONTROL.exec(masked); match; match = CONTROL.exec(masked)) {
        masked = masked.slice(match[0].length);
        const own = CONTROL.exec(text);
        text = own ? text.slice(own[0].length) : text;
      }
      if (masked) out.push({ ...inner, text, masked, index: index + 1, inDo: true });
    }
  });
  return out;
}

/** What a list of migrations creates. */
function collect(files) {
  const context = { tables: new Map(), functions: new Set(), text: '' };
  const columnsOf = (table) => {
    if (!context.tables.has(table)) context.tables.set(table, new Set());
    return context.tables.get(table);
  };
  for (const { statements, sql } of files) {
    context.text += `${sql}\n`;
    for (const { masked } of statements) {
      const created = tableItems(masked);
      if (created) created.columns.forEach((column) => columnsOf(created.table).add(column));
      const fn = CREATE_FUNCTION.exec(masked);
      if (fn) context.functions.add(canon(fn[1]));
      const alter = ALTER_TABLE.exec(masked);
      if (alter) {
        for (const action of splitTopLevel(masked.slice(alter[0].length))) {
          if (ADD_CONSTRAINT.test(action)) continue;
          const column = ADD_COLUMN.exec(action);
          if (column) columnsOf(canon(alter[1])).add(canon(column[2]));
        }
      }
    }
  }
  return context;
}

const mentions = (text, name) =>
  new RegExp(`(^|[^\\w$])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\w$])`, 'i').test(text);

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

/** A column the previous release leaves NULL when it inserts a row. */
function columnShape(definition) {
  const flat = outsideParens(definition);
  const identity = /\bGENERATED\b.*\bAS\s+IDENTITY\b/i.test(flat);
  const generated = /\bGENERATED\b/i.test(flat) && !identity;
  const hasDefault = (/\bDEFAULT\b/i.test(flat) && !/\bDEFAULT\s+NULL\b/i.test(flat)) || identity;
  const notNull = /\bNOT\s+NULL\b/i.test(flat);
  return { flat, generated, hasDefault, notNull, leftNull: !generated && !hasDefault && !notNull };
}

/** `REFERENCES existing …` that stops the previous release from deleting the parent. */
function blocksParentDelete(masked, ctx) {
  const references = new RegExp(`\\bREFERENCES\\s+(${NAME})`, 'gi');
  for (const match of masked.matchAll(references)) {
    const parent = canon(match[1]);
    if (ctx.newTables.has(parent)) continue;
    if (!/\bON\s+DELETE\s+(?:CASCADE|SET\s+NULL)\b/i.test(masked.slice(match.index))) return true;
  }
  return false;
}

function addColumn(table, action, ctx) {
  const [, ifNotExists, rawName] = ADD_COLUMN.exec(action);
  const name = canon(rawName);
  const definition = action.slice(ADD_COLUMN.exec(action)[0].length);
  const shape = columnShape(definition);
  if (ctx.newTables.has(table)) return blocksParentDelete(definition, ctx) ? ['FK_BLOCKS_DELETE'] : [];
  // Already there: a no-op, and not a new column for the rules below.
  if (ifNotExists && ctx.prior.tables.get(table)?.has(name)) return [];

  const rules = [];
  // A generated NOT NULL column rejects a row whose expression is NULL.
  if (shape.notNull && !shape.hasDefault) rules.push('ADD_COLUMN_REQUIRED');
  if (/\b(?:CHECK|PRIMARY\s+KEY)\b/i.test(shape.flat)) rules.push('CONSTRAINT_ON_EXISTING');
  if (/\bUNIQUE\b/i.test(shape.flat) && (!shape.leftNull || /\bNULLS\s+NOT\s+DISTINCT\b/i.test(shape.flat))) {
    rules.push('UNIQUE_ON_EXISTING');
  }
  if (/\bREFERENCES\b/i.test(shape.flat)) {
    if (!shape.leftNull) rules.push('CONSTRAINT_ON_EXISTING');
    if (blocksParentDelete(definition, ctx)) rules.push('FK_BLOCKS_DELETE');
  }
  if (!ctx.added.has(table)) ctx.added.set(table, new Map());
  ctx.added.get(table).set(name, shape);
  return rules;
}

function addConstraint(table, action, ctx) {
  const definition = action.slice(ADD_CONSTRAINT.exec(action)[0].length);
  const isForeignKey = /^FOREIGN\b/i.test(definition);
  if (!ctx.newTables.has(table)) {
    if (!isForeignKey) return ['CONSTRAINT_ON_EXISTING'];
    const open = definition.indexOf('(');
    const columns = splitTopLevel(parenGroup(definition, open)?.inner ?? '').map(canon);
    // MATCH SIMPLE: one NULL column is enough for the row to pass.
    const passes = columns.some((column) => ctx.added.get(table)?.get(column)?.leftNull);
    if (!passes || /\bMATCH\s+FULL\b/i.test(definition)) return ['CONSTRAINT_ON_EXISTING'];
  }
  return isForeignKey && blocksParentDelete(definition, ctx) ? ['FK_BLOCKS_DELETE'] : [];
}

function alterTableAction(table, action, ctx) {
  const isNew = ctx.newTables.has(table);
  if (/^RENAME\b/i.test(action)) return ['RENAME'];
  if (/^DROP\b/i.test(action)) return ['DROP_OBJECT'];
  if (/^(?:ENABLE|FORCE)\s+ROW\s+LEVEL\s+SECURITY$/i.test(action)) return isNew ? [] : ['RLS_ON_EXISTING'];
  if (/^VALIDATE\s+CONSTRAINT\b/i.test(action)) return [];
  if (ADD_CONSTRAINT.test(action)) return addConstraint(table, action, ctx);
  if (ADD_COLUMN.test(action)) return addColumn(table, action, ctx);

  const column = re(`ALTER (?:COLUMN )?(${ID}) (.*)$`).exec(action);
  if (!column) return ['UNCLASSIFIED'];
  if (isNew) return [];
  const isAdded = ctx.added.get(table)?.has(canon(column[1])) ?? false;
  const change = column[2];
  if (/^(?:SET\s+DATA\s+)?TYPE\b/i.test(change)) return isAdded ? [] : ['ALTER_COLUMN_TYPE'];
  if (/^DROP\s+NOT\s+NULL$/i.test(change)) return isAdded ? [] : ['ALTER_COLUMN_NULLABILITY'];
  // On a new column too: the previous release does not write it.
  if (/^SET\s+NOT\s+NULL$/i.test(change)) return ['ALTER_COLUMN_NULLABILITY'];
  if (/^(?:SET|DROP)\s+DEFAULT\b/i.test(change)) return ['ALTER_COLUMN_DEFAULT'];
  return ['UNCLASSIFIED'];
}

function createIndex(match, masked, ctx) {
  const table = canon(match[3]);
  if (ctx.newTables.has(table)) return [];
  const group = parenGroup(masked, match[0].length - 1);
  if (!group) return ['UNCLASSIFIED'];
  if (!match[1]) {
    // A cast or division in an index expression can fail for a value the
    // previous release writes; a plain column cannot.
    return /::|\bCAST\b|\//i.test(group.inner) ? ['UNCLASSIFIED'] : [];
  }
  if (/\bNULLS\s+NOT\s+DISTINCT\b/i.test(group.after)) return ['UNIQUE_ON_EXISTING'];
  // Unique keys with a NULL never collide, so one key column that the previous
  // release leaves NULL makes its rows safe.
  const safe = splitTopLevel(group.inner).some((item) => {
    const column = new RegExp(`^(${ID})(?:\\s+(?:ASC|DESC))?(?:\\s+NULLS\\s+(?:FIRST|LAST))?$`, 'i').exec(item);
    return column && ctx.added.get(table)?.get(canon(column[1]))?.leftNull;
  });
  return safe ? [] : ['UNIQUE_ON_EXISTING'];
}

function updateRules(masked, ctx) {
  const match = re(`UPDATE (?:ONLY )?(${NAME}) (?:(?:AS )?(?!SET\\b)${ID} )?SET (.*)$`).exec(masked);
  if (!match) return ['UNCLASSIFIED'];
  const table = canon(match[1]);
  if (ctx.newTables.has(table)) return [];
  const added = ctx.added.get(table);
  // Assignments end at the first top-level FROM, WHERE or RETURNING; mask the
  // parentheses so a subquery's own FROM does not count.
  let depth = 0;
  let end = match[2].length;
  for (let i = 0; i < match[2].length; i += 1) {
    if (match[2][i] === '(') depth += 1;
    else if (match[2][i] === ')') depth -= 1;
    else if (depth === 0 && /^\s(?:FROM|WHERE|RETURNING)\b/i.test(match[2].slice(i, i + 12))) {
      end = i;
      break;
    }
  }
  const targets = splitTopLevel(match[2].slice(0, end)).flatMap((assignment) => {
    const left = assignment.split('=')[0].trim();
    return left.startsWith('(') ? left.slice(1, -1).split(',').map((part) => part.trim()) : [left];
  });
  return targets.every((column) => new RegExp(`^${ID}$`).test(column) && added?.has(canon(column)))
    ? []
    : ['DATA_REWRITE'];
}

/** `DROP … IF EXISTS x` right before the file creates `x` for the first time. */
function isRecreatedHere(statement, position, statements, ctx) {
  const match = re(`DROP (TRIGGER|INDEX|FUNCTION|POLICY) IF EXISTS (${NAME})`).exec(statement.masked);
  if (!match) return false;
  const name = canon(match[2]);
  if (mentions(ctx.prior.text, name)) return false;
  const creates = {
    TRIGGER: (m) => CREATE_TRIGGER.exec(m)?.[1],
    INDEX: (m) => CREATE_INDEX.exec(m)?.[2],
    FUNCTION: (m) => CREATE_FUNCTION.exec(m)?.[1],
    POLICY: (m) => CREATE_POLICY.exec(m)?.[1],
  }[match[1].toUpperCase()];
  return statements.slice(position + 1).some(({ masked }) => {
    const created = creates(masked);
    return created !== undefined && canon(created) === name;
  });
}

const SAFE_SETTINGS = re('SET (?:LOCAL |SESSION )?(?:lock_timeout|statement_timeout|client_min_messages)\\b');

/** Rule codes for one statement; empty when it is additive. */
function classify(statement, position, statements, ctx) {
  const { masked, complete, inDo } = statement;
  if (!complete) return ['UNCLASSIFIED'];
  if (NOOP.test(masked)) return [];
  if (inDo && /\bEXECUTE\b(?!\s+(?:FUNCTION|PROCEDURE)\b)/i.test(masked)) return ['DYNAMIC_SQL'];

  if (/^REVOKE\b/i.test(masked)) return ['REVOKE'];
  if (/^DROP\b/i.test(masked)) return isRecreatedHere(statement, position, statements, ctx) ? [] : ['DROP_OBJECT'];
  if (/^ALTER\b.*\bRENAME\b/i.test(outsideParens(masked)) && !ALTER_TABLE.test(masked)) return ['RENAME'];

  const alter = ALTER_TABLE.exec(masked);
  if (alter) {
    const table = canon(alter[1]);
    return splitTopLevel(masked.slice(alter[0].length)).flatMap((action) => alterTableAction(table, action, ctx));
  }

  const table = tableItems(masked);
  if (table) {
    // PARTITION OF / INHERITS would tie it to an existing table.
    if (table.after) return ['UNCLASSIFIED'];
    if (!ctx.newTables.has(table.table)) return []; // IF NOT EXISTS on a known table: a no-op.
    return table.items.some((item) => blocksParentDelete(item, ctx)) ? ['FK_BLOCKS_DELETE'] : [];
  }

  const index = CREATE_INDEX.exec(masked);
  if (index) return createIndex(index, masked, ctx);
  const fn = CREATE_FUNCTION.exec(masked);
  if (fn) return ctx.prior.functions.has(canon(fn[1])) ? ['FUNCTION_REPLACED'] : [];
  const trigger = CREATE_TRIGGER.exec(masked);
  if (trigger) return ctx.newTables.has(canon(trigger[2])) ? [] : ['TRIGGER_ON_EXISTING'];
  const policy = CREATE_POLICY.exec(masked);
  if (policy) return ctx.newTables.has(canon(policy[2])) ? [] : ['RLS_ON_EXISTING'];

  const insert = re(`INSERT INTO (${NAME})`).exec(masked);
  if (insert) {
    if (/\b(?:DELETE\s+FROM|TRUNCATE)\b|(?<!\bDO\s)(?<!\bFOR\s)\bUPDATE\b/i.test(masked)) return ['UNCLASSIFIED'];
    const overwrites = /\bON\s+CONFLICT\b.*\bDO\s+UPDATE\b/i.test(masked);
    return overwrites && !ctx.newTables.has(canon(insert[1])) ? ['DATA_REWRITE'] : [];
  }
  if (/^UPDATE\b/i.test(masked)) return updateRules(masked, ctx);
  const remove = re(`(?:DELETE FROM|TRUNCATE(?: TABLE)?) (?:ONLY )?(${NAME})`).exec(masked);
  if (remove) {
    const only = !splitTopLevel(masked).slice(1).length; // TRUNCATE a, b
    return only && ctx.newTables.has(canon(remove[1])) ? [] : ['DATA_DELETE'];
  }

  if (/^(?:CREATE\s+EXTENSION\s+IF\s+NOT\s+EXISTS|COMMENT\s+ON|GRANT)\b/i.test(masked)) return [];
  if (SAFE_SETTINGS.test(masked)) return [];
  return ['UNCLASSIFIED'];
}

// ---------------------------------------------------------------------------
// Policy
// ---------------------------------------------------------------------------

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

export function readJournal(drizzleDir) {
  const file = path.join(drizzleDir, 'meta', '_journal.json');
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')).entries;
  } catch (error) {
    throw new PolicyError('JOURNAL_UNREADABLE', `${file}: ${error.message}`);
  }
}

export function readPolicy(file = POLICY_PATH) {
  let policy;
  try {
    policy = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new PolicyError('POLICY_UNREADABLE', `${file}: ${error.message}`);
  }
  const { version, baseline, released, exceptions } = policy;
  const isText = (value) => typeof value === 'string' && value.length > 0;
  if (version !== 1) throw new PolicyError('POLICY_INVALID', 'version must be 1');
  if (![baseline?.release, baseline?.ref, baseline?.lastTag].every(isText)) {
    throw new PolicyError('POLICY_INVALID', 'baseline needs release, ref and lastTag');
  }
  if (!released || typeof released !== 'object' || Array.isArray(released) || !Array.isArray(exceptions)) {
    throw new PolicyError('POLICY_INVALID', 'released must be an object and exceptions an array');
  }
  return policy;
}

const EXCEPTION_FIELDS = ['tag', 'rule', 'statement', 'reason', 'safeBecause', 'approvedBy', 'addedIn'];

function exceptionProblem(exception, changelog, releaseVersion) {
  const missing = EXCEPTION_FIELDS.filter((field) => typeof exception?.[field] !== 'string' || !exception[field].trim());
  if (missing.length > 0) return `missing ${missing.join(', ')}`;
  if (!(exception.rule in HINTS)) return `unknown rule ${exception.rule}`;
  if (exception.reason.trim().length < 20) return 'reason must be at least 20 characters';
  if (exception.safeBecause === 'not-safe') {
    const sections = changelog.split(/^## \[/m).filter((s) => s.startsWith('Unreleased]') || s.startsWith(`${releaseVersion}]`));
    if (!sections.some((section) => section.includes(exception.tag))) {
      return `safeBecause is "not-safe": name ${exception.tag} in an upgrade note under [Unreleased] in CHANGELOG.md`;
    }
  } else if (exception.safeBecause.trim().length < 20) {
    return 'safeBecause must be at least 20 characters, or "not-safe"';
  }
  return null;
}

// ---------------------------------------------------------------------------
// Lint
// ---------------------------------------------------------------------------

/**
 * @param {object} options
 * @param {string} options.drizzleDir
 * @param {object} options.policy parsed policy (see readPolicy)
 * @param {string[]} [options.treatAsUnreleased] tests only: classify exactly these tags
 * @param {string} [options.changelog]
 * @param {string} [options.releaseVersion] version in the root package.json
 */
export function lintMigrations({ drizzleDir, policy, treatAsUnreleased, changelog = '', releaseVersion = '' }) {
  const tags = readJournal(drizzleDir).map((entry) => entry.tag);
  const { baseline, released, exceptions } = policy;
  const last = tags.indexOf(baseline.lastTag);
  if (last < 0) throw new PolicyError('BASELINE_UNKNOWN', `${baseline.lastTag} is not in the journal`);

  const problems = [];
  const problem = (tag, rule, message) => problems.push({ tag, rule, message });
  const read = (tag) => {
    try {
      return fs.readFileSync(path.join(drizzleDir, `${tag}.sql`), 'utf8');
    } catch {
      return null;
    }
  };
  const load = (tag) => {
    const sql = read(tag) ?? '';
    return { tag, sql, statements: flatten(sql) };
  };

  const releasedTags = tags.slice(0, last + 1);
  for (const tag of releasedTags) {
    const sql = read(tag);
    if (sql === null) problem(tag, 'RELEASED_MIGRATION_MISSING', 'the file of a released migration is gone; restore it');
    else if (!released[tag]) problem(tag, 'RELEASED_MIGRATION_MISSING', 'no hash in migration-policy.json');
    else if (released[tag] !== sha256(sql)) {
      problem(tag, 'RELEASED_MIGRATION_EDITED', 'a released migration never changes; add a new one instead');
    }
  }
  for (const tag of Object.keys(released)) {
    if (!releasedTags.includes(tag)) {
      problem(tag, 'RELEASED_MIGRATION_MISSING', 'has a hash but is not in the journal up to the baseline');
    }
  }

  const unreleased = treatAsUnreleased ?? tags.slice(last + 1);
  for (const tag of unreleased) {
    if (read(tag) === null) throw new PolicyError('MIGRATION_UNREADABLE', `${tag}.sql is in the journal but not on disk`);
  }
  // "Existing" means what the Baseline has: its code has never seen a table or
  // column that a later, still unreleased migration created.
  const before = tags.slice(0, tags.indexOf(unreleased[0]));
  const prior = unreleased.length > 0 ? collect(before.map(load)) : null;
  const files = unreleased.map(load);
  const newTables = new Set(
    files.flatMap(({ statements }) => statements.map(({ masked }) => tableItems(masked)?.table)).filter(Boolean),
  );
  for (const table of prior?.tables.keys() ?? []) newTables.delete(table);
  const ctx = { prior, newTables, added: new Map() };

  const findings = files.flatMap(({ tag, statements }) =>
    statements.flatMap((statement, position) =>
      [...new Set(classify(statement, position, statements, ctx))].map((rule) => ({
        tag,
        index: statement.index,
        rule,
        statementHash: sha256(statement.text),
        excerpt: statement.text.slice(0, 160),
        excepted: false,
      })),
    ),
  );

  for (const exception of exceptions) {
    const at = tags.indexOf(exception?.tag);
    const invalid = exceptionProblem(exception, changelog, releaseVersion);
    if (at >= 0 && at <= last && !treatAsUnreleased) continue; // history of an earlier release
    if (invalid) {
      problem(exception?.tag ?? '?', 'EXCEPTION_INVALID', invalid);
      continue;
    }
    const covered = findings.filter(
      (f) => f.tag === exception.tag && f.rule === exception.rule && f.statementHash === exception.statement,
    );
    if (covered.length === 0) {
      problem(exception.tag, 'EXCEPTION_UNUSED', `no ${exception.rule} finding has statement ${exception.statement}`);
    }
    for (const finding of covered) finding.excepted = true;
  }

  return {
    baseline,
    unreleased,
    findings,
    problems,
    ok: problems.length === 0 && findings.every((finding) => finding.excepted),
  };
}

export function lintRepo() {
  const root = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  return lintMigrations({
    drizzleDir: DRIZZLE_DIR,
    policy: readPolicy(),
    changelog: fs.readFileSync(CHANGELOG_PATH, 'utf8'),
    releaseVersion: root.version,
  });
}

export function formatReport(result) {
  const lines = [];
  for (const { tag, rule, message } of result.problems) lines.push(`${tag}  ${rule}  ${message}`);
  for (const finding of result.findings) {
    const { tag, index, rule, statementHash, excerpt, excepted } = finding;
    lines.push(`${tag}  #${index}  ${rule}  ${excepted ? '(exception)  ' : ''}statement=${statementHash}`);
    lines.push(`  ${excerpt}`);
    if (!excepted) lines.push(`  → ${HINTS[rule]}`);
  }
  const count = `${result.unreleased.length} unreleased migration(s) after ${result.baseline.lastTag} (v${result.baseline.release})`;
  lines.push(
    result.ok
      ? `[db:lint] OK: ${count}.`
      : `[db:lint] FAILED: ${count}. Rewrite the statement, or add an Exception (packages/database/README.md).`,
  );
  return lines.join('\n');
}

function main() {
  const json = process.argv.includes('--json');
  try {
    const result = lintRepo();
    console.log(json ? JSON.stringify(result, null, 2) : formatReport(result));
    process.exitCode = result.ok ? 0 : 1;
  } catch (error) {
    if (!(error instanceof PolicyError)) throw error;
    console.error(json ? JSON.stringify({ ok: false, error: error.message }) : `[db:lint] ${error.message}`);
    process.exitCode = 2;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();

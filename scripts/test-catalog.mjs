#!/usr/bin/env node
/**
 * Test case catalog: which tests prove which requirement of a spec.
 *
 *   pnpm test:catalog                       epics and their coverage
 *   pnpm test:catalog flows-reliability     one epic (slug or id, e.g. E06)
 *   pnpm test:catalog E06 2.4               one requirement or acceptance criterion
 *   pnpm test:catalog B166                  a backlog id
 *   pnpm test:catalog flows.mail            a release flag or a feature of the feature catalog
 *   pnpm test:catalog apps/cms/src/services/flow-mail.ts
 *                                           a source or test file: what concerns it
 *   pnpm test:catalog "webhook token"       free text over requirements and test names
 *   pnpm test:catalog E06 --gaps            only what is missing
 *   pnpm test:catalog E06 2 --commands      only the commands that run those tests
 *   pnpm test:catalog ... --json            machine-readable
 *   pnpm test:catalog:check                 fail on a stale or incomplete catalog
 *
 * Derived, never typed by hand: requirement ids and text (requirements.md),
 * tasks and their state (tasks.md), backlog rows (out-of-scope-backlog.md),
 * test names (parsed from the test files) and the command that runs them.
 *
 * Typed by hand, in `.kiro/specs/<epic>/test-catalog.json`: which test proves
 * which acceptance criterion, what is known to be missing, and why a criterion
 * has no test. A test can also say so itself with a comment above it:
 *
 *   // @covers flows-reliability 2.1, 2.3
 *   it('a redelivered job runs once', ...)
 *
 * Format of test-catalog.json:
 *   { "epic": "E06", "release": "2.7.0", "status": "shipped" | "building" | "planned",
 *     "features": ["<feature catalog key>"], "flags": ["<release flag key>"],
 *     "files": { "<alias>": "<repo-relative test file>" },
 *     "requirements": { "<ac>[, <ac>…]": {
 *        "tests":   ["<alias or file> :: <test or describe title>", "<alias or file>"],
 *        "planned": ["<case that is not written yet: input → expected result>"],
 *        "gaps":    ["<what no test proves> (B123)" or "… [owner: <who closes it>]"],
 *        "noTest":  "<why this criterion has no automated test>" } } }
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SPECS = join('.kiro', 'specs');
const BACKLOG = join('.kiro', 'steering', 'out-of-scope-backlog.md');
const CATALOG = 'test-catalog.json';
const TEST_FILE = /\.(test|spec)\.(ts|tsx|mts|mjs|js)$/;
/** Where release flags and feature catalog keys are declared (`key: '<id>'`). */
const FLAG_REGISTRY = 'apps/cms/src/modules/release-flags/registry.ts';
const FEATURE_SOURCES = /(^|\/)[\w-]*\.?descriptor\.ts$/;
const GAP_OWNER = /\bB\d{2,4}\b|\[owner: [^\]]+\]/;
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', '.turbo', '.next', 'build', 'out', 'coverage', '.wrangler']);

// ── requirements.md ─────────────────────────────────────────────────────────

/**
 * Requirements with their numbered criteria. Headings as the specs write them:
 * `## Requirement 3 — title`, `### Requirement 5b: title`, `### R3 — title`,
 * `**R3 — title.** text`. A requirement without numbered criteria is one
 * criterion, named like the requirement.
 */
export function parseRequirements(markdown) {
  const requirements = [];
  let current = null;
  let criterion = null;
  for (const line of markdown.split('\n')) {
    const heading =
      /^#{2,4}\s+(?:(?:Requirement|Yêu cầu)\s+|R(?=\d))(\d+[a-z]?)\s*(?:[—–:·-]\s*(.*))?$/.exec(line) ??
      /^\*\*R(\d+[a-z]?)\s*[—–-]\s*(.*?)\*\*\s*(.*)$/.exec(line);
    if (heading) {
      current = { id: heading[1], title: (heading[2] ?? '').replace(/\.$/, '').trim(), body: (heading[3] ?? '').trim(), criteria: [] };
      requirements.push(current);
      criterion = null;
      continue;
    }
    if (/^#{1,3}\s/.test(line)) { current = null; criterion = null; continue; }
    if (!current) continue;
    const item = /^(\d+[a-z]?)\.\s+(.*)$/.exec(line);
    if (item) {
      criterion = { id: `${current.id}.${item[1]}`, text: item[2].trim() };
      current.criteria.push(criterion);
    } else if (criterion && /^\s+\S/.test(line)) {
      criterion.text += ` ${line.trim()}`;
    } else if (line.trim() !== '') {
      criterion = null;
      if (current.criteria.length === 0 && !/^#|^\*\*User Story|^\|/.test(line)) current.body += ` ${line.trim()}`;
    }
  }
  for (const requirement of requirements) {
    if (requirement.criteria.length === 0) {
      requirement.criteria.push({ id: requirement.id, text: `${requirement.title}. ${requirement.body}`.replace(/\s+/g, ' ').trim() });
    }
    delete requirement.body;
  }
  return requirements;
}

/** `2.1–2.3, 2.7`, `R5.1–R5.6`, `Req 1.13` → ['2.1','2.2','2.3','2.7'] */
export function expandRefs(text) {
  const out = new Set();
  const re = /\bR?(\d+[a-z]?)\.(\d+)([a-z]?)(?:\s*[–-]\s*R?(?:(\d+[a-z]?)\.)?(\d+)\b)?/g;
  let m;
  while ((m = re.exec(text))) {
    const [, req, from, suffix, toReq, to] = m;
    if (to && (!toReq || toReq === req) && Number(to) > Number(from) && Number(to) - Number(from) < 60) {
      for (let i = Number(from); i <= Number(to); i += 1) out.add(`${req}.${i}`);
    } else {
      out.add(`${req}.${from}${suffix}`);
    }
  }
  // `R3`, `R12–R14`: a requirement named as a whole.
  for (const whole of text.matchAll(/\bR(\d+[a-z]?)(?![\d.]|\.\d)(?:\s*[–-]\s*R?(\d+)\b(?!\.\d))?/g)) {
    if (whole[2] && Number(whole[2]) > Number.parseInt(whole[1], 10) && Number(whole[2]) - Number.parseInt(whole[1], 10) < 40) {
      for (let i = Number.parseInt(whole[1], 10); i <= Number(whole[2]); i += 1) out.add(String(i));
    } else out.add(whole[1]);
  }
  return [...out];
}

/**
 * Tasks of tasks.md with the criteria they name and the tests they ask for.
 * A task is a checkbox line, or a heading that names criteria (`### T1 — … (R1)`).
 * A heading passes its criteria on to the checkboxes below it.
 */
export function parseTasks(markdown) {
  const tasks = [];
  let section = null;
  let task = null;
  const refsIn = (text) => {
    const marked = [...text.matchAll(/(?:_Requirements?:|\bReq(?:uirements?)?\.?:?\s*(?=\d)|\bR(?=\d))([^_\n;)]*)/g)]
      .map((m) => m[0].replace(/^(?:_Requirements?:|Req(?:uirements?)?\.?:?)\s*/, 'R'))
      .join(' ; ');
    return expandRefs(marked.replace(/,\s*(?=\d)/g, ', R'));
  };
  const note = (target, line) => {
    for (const ref of refsIn(line)) target.refs.add(ref);
    for (const m of line.matchAll(/`((?:apps|packages|scripts|docs)\/[\w@./-]+\.[a-z]+)/g)) target.files.add(m[1]);
    const asked = /\*{0,2}Tests?\b[^:*]*:?\*{0,2}:?\s*(.+)$/.exec(line);
    if (asked && /^\s*[-*]?\s*\*{0,2}Tests?\b/.test(line)) target.tests.push(asked[1].trim());
  };
  for (const line of markdown.split('\n')) {
    const h = /^#{2,4}\s+(.*)$/.exec(line);
    if (h) {
      section = { done: null, title: h[1].trim(), section: '', refs: new Set(refsIn(h[1])), tests: [], files: new Set(), heading: true };
      tasks.push(section);
      task = null;
      continue;
    }
    const box = /^\s*- \[( |x|X)\]\s+(.*)$/.exec(line);
    if (box) {
      task = { done: box[1] !== ' ', title: box[2].replace(/\*\*/g, '').trim(), section: section?.title ?? '', refs: new Set(section?.refs ?? []), tests: [], files: new Set() };
      note(task, box[2]);
      tasks.push(task);
    } else if (task && /^\s+\S/.test(line)) {
      note(task, line);
    } else if (!task && section && line.trim() !== '') {
      note(section, line);
    } else if (line.trim() !== '' && !/^\s/.test(line)) {
      task = null;
      if (section) note(section, line);
    }
  }
  // A heading counts as a task only when it names criteria and holds no checkbox of its own.
  const withBoxes = new Set(tasks.filter((t) => !t.heading).map((t) => t.section));
  return tasks
    .filter((t) => !t.heading || (t.refs.size > 0 && !withBoxes.has(t.title)))
    .map(({ heading, ...t }) => ({ ...t, refs: [...t.refs], files: [...t.files] }));
}

// ── test files ──────────────────────────────────────────────────────────────

/** Titles of describe / it / test, and `@covers <epic> <criteria>` comments above them. */
export function parseTestFile(source) {
  const titles = [];
  const covers = [];
  const head = /(^|[^\w.$])(describe|it|test)((?:\.[a-zA-Z]+)*)(?=[(<`])/g;
  let m;
  while ((m = head.exec(source))) {
    let at = m.index + m[0].length;
    // `it.each<[A, B]>([...])('title'`, `it.each(rows)('title'`, `it.skipIf(x)('title'`:
    // step over generics and every argument list that is not the title.
    for (let hop = 0; hop < 4; hop += 1) {
      if (source[at] === '<') at = skipAngles(source, at);
      if (source[at] === '`') at = skipString(source, at);
      if (source[at] !== '(') break;
      const title = /^\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1\s*[,)]/.exec(source.slice(at, at + 2000));
      if (title && !(hop === 0 && /\.(each|skipIf|runIf|for)$/.test(m[3]))) {
        titles.push({ kind: m[2] === 'describe' ? 'describe' : 'test', title: unescape(title[2]), index: m.index, todo: /\.(todo|skip)\b/.test(m[3]) });
        break;
      }
      at = skipParens(source, at);
    }
  }
  const tag = /@covers\s+([a-z0-9-]+)\s+([0-9][0-9a-z.,\s–-]*)/g;
  while ((m = tag.exec(source))) {
    const next = titles.find((t) => t.index > m.index);
    if (next) covers.push({ epic: m[1], refs: expandRefs(m[2]), title: next.title });
  }
  return { titles, covers };
}

function skipString(source, at) {
  const quote = source[at];
  let i = at + 1;
  while (i < source.length && source[i] !== quote) i += source[i] === '\\' ? 2 : 1;
  return i + 1;
}

function skipParens(source, at) {
  let depth = 0;
  let i = at;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "'" || ch === '"' || ch === '`') { i = skipString(source, i); continue; }
    if (ch === '/' && source[i + 1] === '/') { i = source.indexOf('\n', i); if (i < 0) return source.length; continue; }
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    if (ch === ')' || ch === ']' || ch === '}') { depth -= 1; if (depth === 0) return i + 1; }
    i += 1;
  }
  return i;
}

function skipAngles(source, at) {
  let depth = 0;
  let i = at;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "'" || ch === '"') { i = skipString(source, i); continue; }
    if (ch === '<') depth += 1;
    if (ch === '>' && source[i - 1] !== '=') { depth -= 1; if (depth === 0) return i + 1; }
    i += 1;
  }
  return i;
}

function unescape(text) {
  return text.replace(/\\(['"`\\])/g, '$1');
}

function walk(dir, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(join(dir, entry.name), out);
    } else if (TEST_FILE.test(entry.name)) {
      out.push(join(dir, entry.name));
    }
  }
  return out;
}

/** A test title as the pattern a runner filters by: placeholders are open, the rest is literal. */
export function titlePattern(title) {
  return title
    .split(/%[a-zA-Z#%]|\$\{[^}]*\}|\$[A-Za-z_][\w.]*/)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
}

const shellQuote = (text) => `'${text.replace(/'/g, `'\\''`)}'`;

/** What a test file runs under, read from its name and imports. */
export function testKind(file, source = '') {
  if (/from ['"]@playwright\/test['"]/.test(source)) return 'playwright';
  if (/from ['"]node:test['"]/.test(source) || /^scripts\//.test(file)) return 'node';
  return 'vitest';
}

/** Services a test needs running, with the variables that point to them. */
export function testNeeds(file, source = '') {
  const needs = [];
  if (/\.integration\.test\.|\.e2e\.test\./.test(file) || /process\.env\.DATABASE_URL/.test(source)) needs.push('Postgres (DATABASE_URL)');
  if (/process\.env\.REDIS_URL/.test(source)) needs.push('Redis (REDIS_URL)');
  return needs;
}

/** The command that runs one test file, and one test of it. */
export function runCommand(root, file, title, source = '') {
  const posix = file.split(sep).join('/');
  const kind = testKind(posix, source);
  const pattern = title ? shellQuote(titlePattern(title)) : null;
  if (kind === 'node') return `node --test${pattern ? ` --test-name-pattern=${pattern}` : ''} ${posix}`;
  let dir = dirname(join(root, file));
  while (dir.startsWith(root) && !existsSync(join(dir, 'package.json'))) dir = dirname(dir);
  let pkg = null;
  try { pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).name; } catch { /* no package */ }
  const inPackage = pkg && dir !== root;
  const rel = inPackage ? relative(dir, join(root, file)).split(sep).join('/') : posix;
  const prefix = inPackage ? `pnpm -F ${pkg} exec` : 'pnpm exec';
  if (kind === 'playwright') return `${prefix} playwright test ${rel}${pattern ? ` -g ${pattern}` : ''} --trace off`;
  return `${prefix} vitest run ${rel}${pattern ? ` -t ${pattern}` : ''}`;
}

/** Relative imports of a test file, as repository paths: the sources it exercises directly. */
export function importedSources(root, file, source) {
  const found = new Set();
  const from = dirname(join(root, file));
  for (const m of source.matchAll(/(?:from\s+|import\s*\(\s*|vi\.mock\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g)) {
    const base = resolve(from, m[1]);
    for (const candidate of [base, `${base}.ts`, `${base}.tsx`, `${base}.mjs`, join(base, 'index.ts')]) {
      if (existsSync(candidate) && statSync(candidate).isFile()) { found.add(relative(root, candidate).split(sep).join('/')); break; }
    }
  }
  return [...found];
}

// ── the catalog ─────────────────────────────────────────────────────────────

function readText(path) {
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
}

export function parseBacklog(markdown) {
  const rows = new Map();
  for (const line of markdown.split('\n')) {
    const m = /^\|\s*(B\d+)\s*\|([^|]*)\|([^|]*)\|([^|]*)\|(.*)\|\s*$/.exec(line);
    if (m) rows.set(m[1], { id: m[1], source: m[2].trim(), type: m[3].trim(), where: m[4].trim(), text: m[5].trim() });
  }
  return rows;
}

/** Everything known about every epic that has a test-catalog.json. */
export function loadCatalog(root = DEFAULT_ROOT) {
  const problems = [];
  const specsDir = join(root, SPECS);
  const slugs = existsSync(specsDir)
    ? readdirSync(specsDir).filter((slug) => existsSync(join(specsDir, slug, CATALOG))).sort()
    : [];
  const parsedFiles = new Map();
  const parsed = (file) => {
    if (!parsedFiles.has(file)) {
      const abs = join(root, file);
      parsedFiles.set(file, existsSync(abs) && statSync(abs).isFile() ? describeTestFile(file, readFileSync(abs, 'utf8')) : null);
    }
    return parsedFiles.get(file);
  };
  const describeTestFile = (file, source) => ({
    ...parseTestFile(source),
    source,
    needs: testNeeds(file, source),
    imports: importedSources(root, file, source),
  });
  const declared = (pattern) => {
    const keys = new Set();
    const visit = (dir) => {
      if (!existsSync(dir)) return;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const abs = join(dir, entry.name);
        if (entry.isDirectory()) { if (!SKIP_DIRS.has(entry.name) && entry.name !== '__tests__') visit(abs); continue; }
        const rel = relative(root, abs).split(sep).join('/');
        if (!pattern(rel)) continue;
        for (const m of readFileSync(abs, 'utf8').matchAll(/\bkey:\s*'([a-z][a-z0-9.-]*)'/g)) keys.add(m[1]);
      }
    };
    visit(join(root, 'apps', 'cms', 'src', 'modules'));
    return keys;
  };
  const flagKeys = declared((rel) => rel === FLAG_REGISTRY);
  const featureKeys = declared((rel) => FEATURE_SOURCES.test(rel));

  // `@covers` comments, wherever a test file has one.
  const tagged = new Map();
  for (const abs of walk(root, [])) {
    const source = readFileSync(abs, 'utf8');
    if (!source.includes('@covers')) continue;
    const file = relative(root, abs).split(sep).join('/');
    const result = describeTestFile(file, source);
    parsedFiles.set(file, result);
    for (const cover of result.covers) {
      for (const ref of cover.refs) {
        const key = `${cover.epic} ${ref}`;
        tagged.set(key, [...(tagged.get(key) ?? []), { file, title: cover.title, source: 'tag' }]);
      }
    }
  }

  const epics = slugs.map((slug) => {
    const dir = join(specsDir, slug);
    const where = `${SPECS}/${slug}/${CATALOG}`.split(sep).join('/');
    let raw;
    try {
      raw = JSON.parse(readFileSync(join(dir, CATALOG), 'utf8'));
    } catch (error) {
      problems.push(`${where}: not valid JSON (${error.message})`);
      raw = {};
    }
    const status = raw.status ?? 'shipped';
    if (!['shipped', 'building', 'planned'].includes(status)) problems.push(`${where}: status "${status}" is not shipped, building or planned`);
    if (!/^E\d+$/.test(raw.epic ?? '')) problems.push(`${where}: "epic" must be an id like E06`);
    const specHere = existsSync(join(dir, 'requirements.md'));
    const requirements = parseRequirements(readText(join(dir, 'requirements.md')));
    // A catalog may be written ahead of a spec that still lives on its own branch.
    if (!specHere && status !== 'shipped') {
      return { slug, epic: raw.epic ?? null, release: raw.release ?? null, status, requirements: [], features: raw.features ?? [], flags: raw.flags ?? [], openTasks: 0, tasks: 0, specMissing: true };
    }
    if (requirements.length === 0) problems.push(`${where}: no requirement heading found in requirements.md`);
    const tasksText = readText(join(dir, 'tasks.md'));
    const tasks = parseTasks(tasksText);
    for (const key of raw.flags ?? []) if (!flagKeys.has(key)) problems.push(`${where}: flag "${key}" is not declared in ${FLAG_REGISTRY}`);
    for (const key of raw.features ?? []) if (!featureKeys.has(key)) problems.push(`${where}: feature "${key}" is not declared by a feature descriptor`);
    const known = new Set(requirements.flatMap((r) => r.criteria.map((c) => c.id)));

    const entries = new Map();
    for (const [key, value] of Object.entries(raw.requirements ?? {})) {
      for (const id of key.split(',').map((part) => part.trim()).filter(Boolean)) {
        if (!known.has(id)) { problems.push(`${where}: "${id}" is not an acceptance criterion of requirements.md`); continue; }
        if (entries.has(id)) problems.push(`${where}: "${id}" is listed twice`);
        entries.set(id, value);
      }
    }

    const resolveTest = (text, id) => {
      const [left, ...rest] = String(text).split(' :: ');
      const title = rest.length ? rest.join(' :: ').trim() : null;
      const file = (raw.files ?? {})[left.trim()] ?? left.trim();
      const result = parsed(file);
      if (!result) { problems.push(`${where}: ${id}: test file not found: ${file}`); return { file, title, missing: true }; }
      if (title && !result.titles.some((t) => t.title === title)) {
        problems.push(`${where}: ${id}: no test or describe named "${title}" in ${file}`);
        return { file, title, missing: true };
      }
      return { file, title, source: 'catalog' };
    };

    for (const requirement of requirements) {
      for (const criterion of requirement.criteria) {
        const entry = entries.get(criterion.id) ?? {};
        const tests = (entry.tests ?? []).map((text) => resolveTest(text, criterion.id));
        for (const extra of tagged.get(`${slug} ${criterion.id}`) ?? []) {
          if (!tests.some((t) => t.file === extra.file && t.title === extra.title)) tests.push(extra);
        }
        criterion.tests = tests.map((t) => {
          const facts = parsedFiles.get(t.file);
          return {
            file: t.file, title: t.title, source: t.source, ...(t.missing ? { missing: true } : {}),
            needs: facts?.needs ?? [],
            exercises: facts?.imports ?? [],
            command: runCommand(root, t.file, t.title, facts?.source),
            fileCommand: runCommand(root, t.file, null, facts?.source),
          };
        });
        criterion.planned = entry.planned ?? [];
        criterion.gaps = entry.gaps ?? [];
        for (const gap of criterion.gaps) {
          if (!GAP_OWNER.test(gap)) problems.push(`${where}: ${criterion.id}: a gap needs a backlog id (B123) or "[owner: …]": "${gap.slice(0, 60)}…"`);
        }
        if (entry.noTest !== undefined && String(entry.noTest).trim().length < 10) problems.push(`${where}: ${criterion.id}: noTest needs a reason`);
        criterion.noTest = entry.noTest ?? null;
        criterion.backlog = [...new Set(`${requirement.title} ${criterion.text} ${criterion.gaps.join(' ')}`.match(/\bB\d{2,4}\b/g) ?? [])];
        criterion.tasks = tasks
          .filter((t) => t.refs.includes(criterion.id) || t.refs.includes(requirement.id))
          .map(({ done, title, tests: asked, files }) => ({ done, title, tests: asked, files }));
        const stated = criterion.tests.length > 0 || criterion.noTest || criterion.gaps.length > 0;
        // Until an epic ships, the tests its tasks ask for are its planned cases.
        const plannedOk = status !== 'shipped' && (criterion.planned.length > 0 || criterion.tasks.length > 0);
        if (!stated && !plannedOk) {
          problems.push(`${where}: ${criterion.id} has no test, no planned case, no gap and no reason (noTest)`);
        }
      }
    }
    for (const [key, target] of tagged) {
      const [epic, id] = key.split(' ');
      if (epic === slug && !known.has(id)) problems.push(`${target[0].file}: @covers ${slug} ${id}: no such acceptance criterion`);
    }
    return {
      slug, epic: raw.epic ?? null, release: raw.release ?? null, status, requirements,
      features: raw.features ?? [], flags: raw.flags ?? [],
      openTasks: tasks.filter((t) => t.done === false).length, tasks: tasks.length,
    };
  });

  for (const key of tagged.keys()) {
    const epic = key.split(' ')[0];
    if (!slugs.includes(epic)) problems.push(`${tagged.get(key)[0].file}: @covers names "${epic}", which has no ${CATALOG}`);
  }
  return { epics, problems, backlog: parseBacklog(readText(join(root, BACKLOG))) };
}

// ── queries ─────────────────────────────────────────────────────────────────

const isPath = (word) => /[\\/]/.test(word) && /\.[a-z]{2,4}$/.test(word);

/** Why a criterion concerns a file: one of its tests is that file, exercises it, or a task names it. */
function concerns(criterion, path) {
  const hit = (candidate) => candidate === path || candidate.endsWith(`/${path}`) || path.endsWith(`/${candidate}`);
  if (criterion.tests.some((t) => hit(t.file))) return 'test';
  if (criterion.tests.some((t) => t.exercises.some(hit))) return 'exercised by its tests';
  if (criterion.tasks.some((t) => t.files.some(hit))) return 'named by its task';
  if (criterion.text.includes(path.split('/').slice(-2).join('/'))) return 'named in the requirement';
  return null;
}

export function query(catalog, terms) {
  const words = terms.map((word) => (isPath(word) ? word.split(sep).join('/').replace(/^\.\//, '') : word));
  let epics = catalog.epics;
  const named = words.length ? epics.filter((e) => e.slug === words[0] || (e.epic ?? '').toLowerCase() === words[0].toLowerCase()) : [];
  if (named.length) { epics = named; words.shift(); }
  // A release flag or feature key names the epics that own it.
  const owned = words.filter((word) => catalog.epics.some((e) => e.flags.includes(word) || e.features.includes(word)));
  if (owned.length) epics = epics.filter((e) => owned.every((word) => e.flags.includes(word) || e.features.includes(word)));
  const hits = [];
  const push = (epic, requirement, criterion, why) => hits.push({
    epic: epic.slug, epicId: epic.epic, release: epic.release, status: epic.status,
    requirement: requirement.id, requirementTitle: requirement.title, ...criterion, ...(why ? { why } : {}),
  });
  for (const epic of epics) {
    for (const requirement of epic.requirements) {
      for (const criterion of requirement.criteria) {
        let why = null;
        const matches = words.every((word) => {
          if (owned.includes(word)) return true;
          if (isPath(word)) { why = concerns(criterion, word); return why !== null; }
          if (/^R?\d+[a-z]?$/.test(word)) return requirement.id === word.replace(/^R/, '');
          if (/^R?\d+[a-z]?\.\d+[a-z]?$/.test(word)) return criterion.id === word.replace(/^R/, '');
          if (/^B\d+$/i.test(word)) return criterion.backlog.includes(word.toUpperCase());
          const haystack = [requirement.title, criterion.text, ...criterion.tests.map((t) => `${t.file} ${t.title ?? ''}`), ...criterion.gaps, ...criterion.planned].join('\n').toLowerCase();
          return haystack.includes(word.toLowerCase());
        });
        if (matches) push(epic, requirement, criterion, why);
      }
    }
  }
  // With a flag or feature, the criteria that name it come first; the rest of the epic follows.
  if (owned.length) {
    const names = (hit) => owned.some((word) => `${hit.requirementTitle} ${hit.text}`.includes(word));
    hits.sort((a, b) => Number(names(b)) - Number(names(a)));
  }
  const backlog = words.filter((word) => /^B\d+$/i.test(word)).map((word) => catalog.backlog.get(word.toUpperCase()) ?? { id: word.toUpperCase(), text: '(not in out-of-scope-backlog.md)' });
  return { hits, backlog, suggestions: hits.length === 0 && backlog.every((row) => !row.where) ? closest(catalog, terms) : [] };
}

/** What an unanswered query may have meant: epics, flags, features and criteria that look like it. */
export function closest(catalog, terms) {
  const known = [];
  for (const epic of catalog.epics) {
    known.push(epic.slug, epic.epic ?? '', ...epic.flags, ...epic.features);
    for (const requirement of epic.requirements) for (const criterion of requirement.criteria) known.push(`${epic.epic} ${criterion.id}`);
  }
  const distance = (a, b) => {
    const row = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i += 1) {
      let previous = row[0];
      row[0] = i;
      for (let j = 1; j <= b.length; j += 1) {
        const current = row[j];
        row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
        previous = current;
      }
    }
    return row[b.length];
  };
  const asked = terms.join(' ').toLowerCase();
  return [...new Set(known.filter(Boolean))]
    .map((id) => ({ id, score: id.toLowerCase().includes(asked) || asked.includes(id.toLowerCase()) ? 0 : distance(asked, id.toLowerCase()) }))
    .filter((entry) => entry.score <= Math.max(2, Math.floor(asked.length / 3)))
    .sort((a, b) => a.score - b.score)
    .slice(0, 8)
    .map((entry) => entry.id);
}

function summary(epic) {
  const all = epic.requirements.flatMap((r) => r.criteria);
  return {
    epic: epic.epic, slug: epic.slug, release: epic.release, status: epic.status,
    criteria: all.length,
    tested: all.filter((c) => c.tests.length > 0).length,
    planned: all.filter((c) => c.tests.length === 0 && (c.planned.length > 0 || (epic.status !== 'shipped' && c.tasks.length > 0))).length,
    specOnThisBranch: !epic.specMissing,
    noTest: all.filter((c) => c.tests.length === 0 && c.noTest).length,
    gaps: all.reduce((n, c) => n + c.gaps.length, 0),
    features: epic.features, flags: epic.flags,
    openTasks: epic.openTasks,
  };
}

function clip(text, max) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** One command per test file; narrowed to a test only when a single one of that file is meant. */
function fileCommands(tests) {
  const byFile = new Map();
  for (const test of tests) byFile.set(test.file, [...(byFile.get(test.file) ?? []), test]);
  return [...byFile.values()].map((list) => {
    const titles = new Set(list.map((t) => t.title));
    return titles.size === 1 ? list[0].command : list[0].fileCommand;
  });
}

function printHits(result, options) {
  const lines = [];
  for (const row of result.backlog) lines.push(`${row.id}  ${clip(row.text, 300)}${row.where ? `\n      where: ${row.where}` : ''}`, '');
  let hits = result.hits;
  if (options.gaps) hits = hits.filter((h) => h.gaps.length > 0 || (h.tests.length === 0));
  if (options.commands) {
    return fileCommands(hits.flatMap((h) => h.tests)).join('\n');
  }
  let lastEpic = null;
  for (const hit of hits) {
    if (hit.epic !== lastEpic) { lines.push(`# ${hit.epicId} ${hit.epic} (${hit.release}, ${hit.status})`); lastEpic = hit.epic; }
    lines.push(`${hit.id}  [Requirement ${hit.requirement}${hit.requirementTitle ? ` — ${hit.requirementTitle}` : ''}]${hit.why ? `  (${hit.why})` : ''}`);
    lines.push(`  ${options.full ? hit.text : clip(hit.text, 260)}`);
    for (const test of hit.tests) lines.push(`  test: ${test.file}${test.title ? ` :: ${test.title}` : ''}`);
    for (const command of fileCommands(hit.tests)) lines.push(`  run:  ${command}`);
    const needs = [...new Set(hit.tests.flatMap((t) => t.needs))];
    if (needs.length) lines.push(`  needs: ${needs.join(', ')} — without it these tests skip themselves`);
    for (const planned of hit.planned) lines.push(`  planned: ${planned}`);
    if (hit.status !== 'shipped') {
      for (const task of hit.tasks) for (const asked of task.tests) lines.push(`  planned (tasks.md, ${clip(task.title, 50)}): ${options.full ? asked : clip(asked, 400)}`);
    }
    if (hit.noTest) lines.push(`  no test: ${hit.noTest}`);
    for (const gap of hit.gaps) lines.push(`  GAP: ${gap}`);
    for (const task of hit.tasks.filter((t) => t.done === false)) lines.push(`  open task: ${clip(task.title, 140)}`);
    lines.push('');
  }
  if (hits.length === 0 && result.backlog.every((row) => !row.where)) {
    lines.push(result.suggestions.length ? `Nothing matches. Closest: ${result.suggestions.join(', ')}` : 'Nothing matches. Run `pnpm test:catalog` for the list of epics.');
  }
  return lines.join('\n');
}

export function main(argv, root = DEFAULT_ROOT) {
  const flags = new Set(argv.filter((a) => a.startsWith('--')));
  const terms = argv.filter((a) => !a.startsWith('--'));
  const catalog = loadCatalog(root);
  const json = flags.has('--json');

  if (flags.has('--check')) {
    if (json) console.log(JSON.stringify({ ok: catalog.problems.length === 0, problems: catalog.problems, epics: catalog.epics.map(summary) }, null, 2));
    else if (catalog.problems.length) console.error(`test catalog: ${catalog.problems.length} problem(s)\n${catalog.problems.map((p) => `  - ${p}`).join('\n')}`);
    else console.log(`test catalog ok: ${catalog.epics.length} epic(s), ${catalog.epics.reduce((n, e) => n + summary(e).criteria, 0)} acceptance criteria`);
    return catalog.problems.length ? 1 : 0;
  }
  if (terms.length === 0) {
    const rows = catalog.epics.map(summary);
    if (json) console.log(JSON.stringify(rows, null, 2));
    else {
      console.log('epic  slug                         release  status    criteria  tested  planned  no-test       gaps  open-tasks');
      for (const r of rows.filter((row) => !row.specOnThisBranch)) console.log(`(${r.epic} ${r.slug}: its spec is not on this branch yet, so the catalog is not checked)`);
      for (const r of rows.filter((row) => row.specOnThisBranch)) console.log(`${(r.epic ?? '?').padEnd(5)} ${r.slug.padEnd(28)} ${(r.release ?? '').padEnd(8)} ${r.status.padEnd(9)} ${String(r.criteria).padStart(8)}  ${String(r.tested).padStart(6)}  ${String(r.planned).padStart(7)}  ${String(r.noTest).padStart(7)}  ${String(r.gaps).padStart(9)}  ${String(r.openTasks).padStart(10)}`);
      console.log('\npnpm test:catalog [<epic>] [<requirement> | <criterion> | <backlog id> | <flag or feature> | <file path> | <text>] [--gaps] [--commands] [--full] [--json]');
    }
    return 0;
  }
  const result = query(catalog, terms);
  if (json) console.log(JSON.stringify(result, null, 2));
  else console.log(printHits(result, { gaps: flags.has('--gaps'), commands: flags.has('--commands'), full: flags.has('--full') }));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv.slice(2)));
}

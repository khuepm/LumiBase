#!/usr/bin/env node
/**
 * Test case catalog: which tests prove which requirement of a spec.
 *
 *   pnpm test:catalog                       epics and their coverage
 *   pnpm test:catalog flows-reliability     one epic (slug or id, e.g. E06)
 *   pnpm test:catalog E06 2.4               one requirement or acceptance criterion
 *   pnpm test:catalog B166                  a backlog id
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
 *     "files": { "<alias>": "<repo-relative test file>" },
 *     "requirements": { "<ac>[, <ac>…]": {
 *        "tests":   ["<alias or file> :: <test or describe title>", "<alias or file>"],
 *        "planned": ["<case that is not written yet: input → expected result>"],
 *        "gaps":    ["<what no test proves>"],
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
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', '.turbo', '.next', 'build', 'out', 'coverage', '.wrangler']);

// ── requirements.md ─────────────────────────────────────────────────────────

/** `## Requirement 3 — title`, `### Requirement 3: title` → requirements with numbered criteria. */
export function parseRequirements(markdown) {
  const requirements = [];
  let current = null;
  let criterion = null;
  for (const line of markdown.split('\n')) {
    const heading = /^#{2,4}\s+(?:Requirement|Yêu cầu)\s+(\d+)\s*(?:[—–:·-]\s*(.*))?$/.exec(line);
    if (heading) {
      current = { id: heading[1], title: (heading[2] ?? '').trim(), criteria: [] };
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
    } else if (line.trim() === '' ) {
      // a blank line keeps the criterion open for an indented continuation
    } else {
      criterion = null;
    }
  }
  return requirements;
}

/** `2.1–2.3, 2.7`, `R5.1–R5.6`, `Req 1.13` → ['2.1','2.2','2.3','2.7'] */
export function expandRefs(text) {
  const out = new Set();
  const re = /\bR?(\d+)\.(\d+)([a-z]?)(?:\s*[–-]\s*R?(?:(\d+)\.)?(\d+)\b)?/g;
  let m;
  while ((m = re.exec(text))) {
    const [, req, from, suffix, toReq, to] = m;
    if (to && (!toReq || toReq === req) && Number(to) > Number(from) && Number(to) - Number(from) < 60) {
      for (let i = Number(from); i <= Number(to); i += 1) out.add(`${req}.${i}`);
    } else {
      out.add(`${req}.${from}${suffix}`);
    }
  }
  return [...out];
}

/** Checkbox lines of tasks.md with the criteria they (or their heading) name. */
export function parseTasks(markdown) {
  const tasks = [];
  let headingRefs = [];
  let heading = '';
  let task = null;
  const refsIn = (text) => {
    const marked = [...text.matchAll(/(?:_Requirements?:|\bReq(?:uirements?)?\.?:?|\bR(?=\d+\.\d))([^_\n;)]*)/g)].map((m) => m[0]).join(' ');
    return expandRefs(marked);
  };
  for (const line of markdown.split('\n')) {
    const h = /^#{2,4}\s+(.*)$/.exec(line);
    if (h) { heading = h[1].trim(); headingRefs = refsIn(heading); task = null; continue; }
    const box = /^\s*- \[( |x|X)\]\s+(.*)$/.exec(line);
    if (box) {
      task = { done: box[1] !== ' ', title: box[2].replace(/\*\*/g, '').trim(), section: heading, refs: new Set([...headingRefs, ...refsIn(box[2])]) };
      tasks.push(task);
    } else if (task && /^\s+\S/.test(line)) {
      for (const ref of refsIn(line)) task.refs.add(ref);
    }
  }
  return tasks.map((t) => ({ ...t, refs: [...t.refs] }));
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

/** The command that runs one test file, and one test of it. */
export function runCommand(root, file, title) {
  const posix = file.split(sep).join('/');
  if (posix.startsWith('scripts/')) return `node --test ${posix}`;
  let dir = dirname(join(root, file));
  while (dir.startsWith(root) && !existsSync(join(dir, 'package.json'))) dir = dirname(dir);
  let pkg = null;
  try { pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).name; } catch { /* no package */ }
  const rel = relative(dir, join(root, file)).split(sep).join('/');
  const filter = title ? ` -t ${JSON.stringify(title.replace(/[%$]\S*/g, ' ').replace(/\s+/g, ' ').trim())}` : '';
  const needsDb = /\.integration\.test\./.test(posix) ? 'DATABASE_URL=… ' : '';
  return pkg && dir !== root ? `${needsDb}pnpm -F ${pkg} exec vitest run ${rel}${filter}` : `${needsDb}pnpm exec vitest run ${posix}${filter}`;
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
      parsedFiles.set(file, existsSync(abs) && statSync(abs).isFile() ? parseTestFile(readFileSync(abs, 'utf8')) : null);
    }
    return parsedFiles.get(file);
  };

  // `@covers` comments, wherever a test file has one.
  const tagged = new Map();
  for (const abs of walk(root, [])) {
    const source = readFileSync(abs, 'utf8');
    if (!source.includes('@covers')) continue;
    const file = relative(root, abs).split(sep).join('/');
    const result = parseTestFile(source);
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
    const requirements = parseRequirements(readText(join(dir, 'requirements.md')));
    if (requirements.length === 0) problems.push(`${where}: no "Requirement N" heading found in requirements.md`);
    const tasks = parseTasks(readText(join(dir, 'tasks.md')));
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
        criterion.tests = tests.map((t) => ({ ...t, command: runCommand(root, t.file, t.title), fileCommand: runCommand(root, t.file, null) }));
        criterion.planned = entry.planned ?? [];
        criterion.gaps = entry.gaps ?? [];
        criterion.noTest = entry.noTest ?? null;
        criterion.backlog = [...new Set(`${requirement.title} ${criterion.text} ${criterion.gaps.join(' ')}`.match(/\bB\d{2,4}\b/g) ?? [])];
        criterion.tasks = tasks.filter((t) => t.refs.includes(criterion.id)).map(({ done, title }) => ({ done, title }));
        const stated = criterion.tests.length > 0 || criterion.noTest || criterion.gaps.length > 0;
        const plannedOk = status !== 'shipped' && criterion.planned.length > 0;
        if (!stated && !plannedOk) {
          problems.push(`${where}: ${criterion.id} has no test, no planned case, no gap and no reason (noTest)`);
        }
      }
    }
    for (const [key, target] of tagged) {
      const [epic, id] = key.split(' ');
      if (epic === slug && !known.has(id)) problems.push(`${target[0].file}: @covers ${slug} ${id}: no such acceptance criterion`);
    }
    return { slug, epic: raw.epic ?? null, release: raw.release ?? null, status, requirements, openTasks: tasks.filter((t) => !t.done).length, tasks: tasks.length };
  });

  for (const key of tagged.keys()) {
    const epic = key.split(' ')[0];
    if (!slugs.includes(epic)) problems.push(`${tagged.get(key)[0].file}: @covers names "${epic}", which has no ${CATALOG}`);
  }
  return { epics, problems, backlog: parseBacklog(readText(join(root, BACKLOG))) };
}

// ── queries ─────────────────────────────────────────────────────────────────

export function query(catalog, terms) {
  const words = [...terms];
  let epics = catalog.epics;
  const named = words.length ? epics.filter((e) => e.slug === words[0] || (e.epic ?? '').toLowerCase() === words[0].toLowerCase()) : [];
  if (named.length) { epics = named; words.shift(); }
  const hits = [];
  const backlogIds = [];
  const push = (epic, requirement, criterion) => hits.push({ epic: epic.slug, epicId: epic.epic, release: epic.release, status: epic.status, requirement: requirement.id, requirementTitle: requirement.title, ...criterion });
  for (const epic of epics) {
    for (const requirement of epic.requirements) {
      for (const criterion of requirement.criteria) {
        const matches = words.every((word) => {
          if (/^\d+$/.test(word)) return requirement.id === word;
          if (/^\d+\.\d+[a-z]?$/.test(word)) return criterion.id === word;
          if (/^B\d+$/i.test(word)) return criterion.backlog.includes(word.toUpperCase());
          const haystack = [requirement.title, criterion.text, ...criterion.tests.map((t) => `${t.file} ${t.title ?? ''}`), ...criterion.gaps, ...criterion.planned].join('\n').toLowerCase();
          return haystack.includes(word.toLowerCase());
        });
        if (matches) push(epic, requirement, criterion);
      }
    }
  }
  for (const word of words) if (/^B\d+$/i.test(word)) backlogIds.push(word.toUpperCase());
  return { hits, backlog: backlogIds.map((id) => catalog.backlog.get(id) ?? { id, text: '(not in out-of-scope-backlog.md)' }) };
}

function summary(epic) {
  const all = epic.requirements.flatMap((r) => r.criteria);
  return {
    epic: epic.epic, slug: epic.slug, release: epic.release, status: epic.status,
    criteria: all.length,
    tested: all.filter((c) => c.tests.length > 0).length,
    planned: all.filter((c) => c.tests.length === 0 && c.planned.length > 0).length,
    noTest: all.filter((c) => c.tests.length === 0 && c.noTest).length,
    withGaps: all.filter((c) => c.gaps.length > 0).length,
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
    lines.push(`${hit.id}  [Requirement ${hit.requirement}${hit.requirementTitle ? ` — ${hit.requirementTitle}` : ''}]`);
    lines.push(`  ${options.full ? hit.text : clip(hit.text, 260)}`);
    for (const test of hit.tests) lines.push(`  test: ${test.file}${test.title ? ` :: ${test.title}` : ''}`);
    for (const command of fileCommands(hit.tests)) lines.push(`  run:  ${command}`);
    for (const planned of hit.planned) lines.push(`  planned: ${planned}`);
    if (hit.noTest) lines.push(`  no test: ${hit.noTest}`);
    for (const gap of hit.gaps) lines.push(`  GAP: ${gap}`);
    for (const task of hit.tasks.filter((t) => !t.done)) lines.push(`  open task: ${clip(task.title, 140)}`);
    lines.push('');
  }
  if (hits.length === 0 && result.backlog.length === 0) lines.push('Nothing matches. Run `pnpm test:catalog` for the list of epics.');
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
      console.log('epic  slug                         release  status    criteria  tested  planned  no-test  with-gaps  open-tasks');
      for (const r of rows) console.log(`${(r.epic ?? '?').padEnd(5)} ${r.slug.padEnd(28)} ${(r.release ?? '').padEnd(8)} ${r.status.padEnd(9)} ${String(r.criteria).padStart(8)}  ${String(r.tested).padStart(6)}  ${String(r.planned).padStart(7)}  ${String(r.noTest).padStart(7)}  ${String(r.withGaps).padStart(9)}  ${String(r.openTasks).padStart(10)}`);
      console.log('\npnpm test:catalog <epic> [<requirement>|<criterion>|<backlog id>|<text>] [--gaps] [--commands] [--full] [--json]');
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

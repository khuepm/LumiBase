#!/usr/bin/env node
// Verify that a doc's code-facing claims still hold against the source tree.
//
// WHY THIS EXISTS
// ---------------
// `sync.mjs` and `stamp-pair.mjs` only ever compare *hashes* between the en/vi
// pair. A pair can therefore be stamped "in sync" while both sides confidently
// document a file, endpoint or env var the code no longer has — the two
// translations agree with each other and are wrong together. Hash equality is
// not correctness, and nothing should be marked as a full match on hash alone.
//
// This script is the missing half: it extracts the claims a doc makes about the
// repository and checks each one.
//
//   1. file references  — `apps/cms/src/middleware/auth.ts` must exist
//   2. env vars         — `LUMIBASE_FOO` must be read somewhere in the source
//   3. API routes       — `GET /api/v1/items/...` must have a matching mount
//
// DESIGN NOTE: precision over recall. A verifier that cries wolf gets ignored,
// so a claim is only asserted when it is unambiguously about THIS repo. Anything
// that could legitimately point outside it — a user's Next.js app (`app/page.tsx`),
// an IDE config (`.cursor/mcp.json`), a generated artifact (`./lumibase-types.ts`),
// a URL path — is skipped rather than guessed at. Skipped claims are counted and
// reported so the blind spot stays visible instead of reading as a pass.
//
// Usage:
//   node scripts/docs-i18n/verify-code-refs.mjs                 # every doc
//   node scripts/docs-i18n/verify-code-refs.mjs features/x.md   # one rel (both locales)
//   node scripts/docs-i18n/verify-code-refs.mjs --json          # machine-readable
//
// Exit code: 0 = no findings, 1 = findings, 2 = bad usage.
//
// LIBRARY USE (#756)
// ------------------
// The checks are also exported for the drift gate and the self-heal fixers
// (`gate-code-drift.mjs`, `self-heal.mjs`). They run the SAME checks against a
// pluggable source tree — the working copy (`fsTree`) or a git revision
// (`gitTree` in `git-tree.mjs`) — so "stale at the PR head but fine at its base"
// is computed by this file and cannot drift from what `stamp-pair --verified`
// enforces. Every finding carries the 1-based line it occurs on, so CI can point
// at it.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOCALES, DOCS_ROOT, REPO_ROOT } from './config.mjs';

/** Top-level dirs that make a path reference unambiguously about this repo. */
const REPO_ROOTS = [
  'apps/',
  'packages/',
  'scripts/',
  'docs/',
  'docker/',
  '.github/',
  '.kiro/',
  'e2e/',
];

/** Source trees searched for env-var reads and route mounts. */
export const SOURCE_DIRS = ['apps', 'packages', 'scripts', 'docker', '.github'];
export const SOURCE_EXTS = ['.ts', '.tsx', '.mjs', '.js', '.yml', '.yaml', '.toml', '.json', '.sh', '.example'];
export const SKIP_DIRS = new Set(['node_modules', 'dist', '.turbo', 'build', '.next', 'coverage']);

/**
 * Env-var families the docs are expected to keep honest. Deliberately an
 * allowlist: a bare `[A-Z_]+` pattern would match prose acronyms and SQL
 * keywords inside code fences and drown the real findings.
 */
export const ENV_PATTERN =
  /`(LUMIBASE_[A-Z0-9_]+|VAPID_[A-Z0-9_]+|CF_ACCESS_[A-Z0-9_]+|STUDIO_[A-Z0-9_]+|FRONTEND_[A-Z0-9_]+|REFRESH_COOKIE_[A-Z0-9_]+|ANTHROPIC_[A-Z0-9_]+|GITHUB_[A-Z0-9_]+|GITLAB_[A-Z0-9_]+|CLOUDFLARE_[A-Z0-9_]+|WORKERS_AI_[A-Z0-9_]+|VERTEX_[A-Z0-9_]+|OPENAI_API_KEY|GEMINI_API_KEY|NVIDIA_[A-Z0-9_]+|JWT_SECRET|ENCRYPTION_KEY|DATABASE_URL|CORS_ALLOWED_ORIGINS|METRICS_TOKEN|SENTRY_[A-Z0-9_]+|CDC_[A-Z0-9_]+|KAFKA_[A-Z0-9_]+|DEBEZIUM_[A-Z0-9_]+|AIRBYTE_[A-Z0-9_]+|MATERIALIZED_[A-Z0-9_]+|CLICKHOUSE_[A-Z0-9_]+|MEILISEARCH_[A-Z0-9_]+|SOURCE_DATABASE_URL|LOGTO_[A-Z0-9_]+|S3_[A-Z0-9_]+)`/g;

const FILE_REF_PATTERN = /`([a-zA-Z0-9_./@-]+\.(?:ts|tsx|mjs|sql|yaml|yml))`/g;

const ROUTE_PATTERN = /(?:GET|POST|PATCH|PUT|DELETE)\s+(\/api\/v1\/[A-Za-z0-9/_:{}.-]+)/g;

/**
 * Routes written relative to the API root — docs frequently show
 * `POST /access/grants` rather than the full `/api/v1/...`. Excluding `/api/`
 * keeps this from double-matching {@link ROUTE_PATTERN}. Without this pattern a
 * doc that documents its endpoints in the shorter form yields zero assertable
 * claims and passes verification without anything actually being checked.
 */
const API_RELATIVE_ROUTE_PATTERN =
  /(?:^|\s|`)(?:GET|POST|PATCH|PUT|DELETE)\s+(\/(?!api\/)[a-z][A-Za-z0-9/_:{}.-]*)/g;

/**
 * Routes in markdown tables — `| \`POST\` | \`/api/v1/x\` |`. The method and the
 * path sit in separate backtick spans, so neither pattern above sees them, which
 * left the largest API doc in the repo (`api/hono-api-spec.md`, ~156 routes in
 * table form) almost entirely unchecked.
 */
const TABLE_ROUTE_PATTERN =
  /`(?:GET|POST|PATCH|PUT|DELETE)`\s*\|\s*`(\/[A-Za-z0-9/_:{}.-]+)`/g;

/**
 * Routes written as a full URL, which is how every runbook shows them — inside a
 * `curl` invocation: `curl -X POST https://your-cms-host/api/v1/cdc/pipelines`.
 * The method sits behind `-X` and the path behind a hostname, so none of the
 * patterns above match. Without this the entire `docs/cdc/` tree (8 files, all
 * of it curl runbooks) reported zero assertable claims.
 *
 * `$VAR` path segments are shell variables standing in for an id; `checkRoute`
 * already drops non-literal segments, and `$` is admitted here only so the match
 * does not truncate mid-path and lose the segments after it.
 */
const URL_ROUTE_PATTERN =
  /https?:\/\/[^/\s'"]+(\/api\/v1\/[A-Za-z0-9/_:{}.$-]+)/g;

/** Example values in docs — an ID stands in for real data, not a real mount. */
const EXAMPLE_ID = /(?:^|\/)(?:[a-z]{2,4}_[A-Za-z0-9]{6,}|\d{4,})(?:\/|$)/;

/**
 * The source tree the claims are checked against. `fsTree` reads the working
 * copy; `gitTree` (git-tree.mjs) reads a committed revision with the same shape:
 *   exists(rel)  — a file or directory exists at this repo-relative path
 *   corpus()     — concatenated text of every source file (env reads, mounts)
 */
export function fsTree(root = REPO_ROOT) {
  let sourceCorpus = null;
  return {
    root,
    exists: (rel) => fs.existsSync(path.join(root, rel)),
    corpus() {
      if (sourceCorpus != null) return sourceCorpus;
      const parts = [];
      for (const base of SOURCE_DIRS) {
        const abs = path.join(root, base);
        if (!fs.existsSync(abs)) continue;
        walk(abs, (file) => {
          if (!SOURCE_EXTS.includes(path.extname(file))) return;
          try {
            parts.push(fs.readFileSync(file, 'utf8'));
          } catch {
            /* unreadable file — nothing to assert from it */
          }
        });
      }
      sourceCorpus = parts.join('\n');
      return sourceCorpus;
    },
  };
}

export function walk(dir, onFile) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(path.join(dir, entry.name), onFile);
    } else if (entry.isFile()) {
      onFile(path.join(dir, entry.name));
    }
  }
}

/**
 * Per-doc opt-out for references that are deliberately aspirational.
 *
 * Plan and design docs legitimately name things that do not exist yet — "Create
 * a helper at `apps/cms/src/services/realtime-config.ts`", or an env var the
 * feature will read once built. Those are not stale claims, and rewriting them
 * to satisfy a checker would damage correct documentation.
 *
 * Rather than have the verifier guess at English ("Create" vs "See"), the doc
 * declares them:
 *
 *   <!-- verify-code-refs: planned apps/cms/src/x.ts LUMIBASE_FOO -->
 *
 * Declared claims are counted as `planned` and reported separately — visible,
 * never silently passing. Making the intent explicit in the doc also tells the
 * reader the thing is unbuilt, which is the more useful outcome.
 */
const PLANNED_DIRECTIVE = /<!--\s*verify-code-refs:\s*planned\s+([^>]+?)\s*-->/g;

export function readPlannedClaims(raw) {
  const planned = new Set();
  PLANNED_DIRECTIVE.lastIndex = 0;
  let m;
  while ((m = PLANNED_DIRECTIVE.exec(raw)) !== null) {
    for (const token of m[1].split(/\s+/)) {
      if (token) planned.add(token);
    }
  }
  return planned;
}

/** Strip fenced code blocks that are illustrative output rather than claims. */
export function stripIgnorableFences(body) {
  // Keep the text — we still want refs inside shell/ts examples — but drop
  // blocks explicitly marked as output or as a user-side file tree. The block
  // is blanked down to its newlines rather than removed, so a match offset in
  // the stripped text maps to the same line of the original file.
  return body.replace(/```(?:text|txt|tree|output)\n[\s\S]*?```/g, (block) =>
    block.replace(/[^\n]/g, ''),
  );
}

/**
 * A path reference is only asserted when it is repo-rooted. Relative refs are
 * resolved against a small set of plausible bases first; if one hits, the claim
 * is satisfied. Otherwise it is SKIPPED, not failed — `app/page.tsx` in a
 * Next.js integration guide is about the reader's project, not ours.
 */
export const RELATIVE_BASES = [
  'packages/database/',
  'apps/cms/src/',
  'apps/studio/src/',
  'packages/',
  'apps/',
];

/** True when a file claim is written repo-rooted (`apps/…`, `scripts/…`). */
export function isRepoRooted(ref) {
  return REPO_ROOTS.some((r) => ref.startsWith(r));
}

function checkFileRef(ref, tree) {
  if (/^(?:https?:|\/|@)/.test(ref) || ref.startsWith('./')) return { verdict: 'skip' };
  if (isRepoRooted(ref)) {
    return tree.exists(ref)
      ? { verdict: 'ok' }
      : { verdict: 'fail', detail: 'file does not exist' };
  }
  for (const base of RELATIVE_BASES) {
    if (tree.exists(base + ref)) return { verdict: 'ok' };
  }
  return { verdict: 'skip' };
}

function checkEnvVar(name, tree) {
  return tree.corpus().includes(name)
    ? { verdict: 'ok' }
    : { verdict: 'fail', detail: 'not read anywhere in apps/, packages/, scripts/, docker/' };
}

/** Literal path segments of a route claim — what a mount has to contain. */
export function routeSegments(route) {
  return route
    .replace(/^\/api\/v1\//, '/')
    .split('/')
    .filter((s) => s && !s.startsWith(':') && !s.startsWith('{') && !s.startsWith('$'));
}

function checkRoute(route, tree) {
  if (EXAMPLE_ID.test(route)) return { verdict: 'skip' };
  const segments = routeSegments(route);
  if (segments.length === 0) return { verdict: 'skip' };
  // Match the mount prefix, not the full path: routers register `/items` and
  // handlers add `/:collection`, so the full string never appears verbatim.
  const head = segments.slice(0, 2);
  const missing = head.filter((s) => !tree.corpus().includes(s));
  return missing.length === 0
    ? { verdict: 'ok' }
    : { verdict: 'fail', detail: `no mount found for "${missing.join('/')}"`, missing };
}

const CHECKS = [
  { kind: 'file', pattern: FILE_REF_PATTERN },
  { kind: 'env', pattern: ENV_PATTERN },
  { kind: 'route', pattern: ROUTE_PATTERN },
  { kind: 'route', pattern: API_RELATIVE_ROUTE_PATTERN },
  { kind: 'route', pattern: TABLE_ROUTE_PATTERN },
  { kind: 'route', pattern: URL_ROUTE_PATTERN },
];

const RUNNERS = { file: checkFileRef, env: checkEnvVar, route: checkRoute };

/** 1-based line number of a character offset. */
function lineAt(text, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) if (text.charCodeAt(i) === 10) line += 1;
  return line;
}

/**
 * Every claim a doc makes, once per (kind, claim), with every line it occurs
 * on. Shared by the verifier, the changed-file -> doc mapping and the fixers,
 * so the three agree on what a "claim" is.
 * @returns {{ kind: 'file'|'env'|'route', claim: string, lines: number[] }[]}
 */
export function extractClaims(raw) {
  const body = stripIgnorableFences(raw);
  const byKey = new Map();
  for (const { kind, pattern } of CHECKS) {
    pattern.lastIndex = 0;
    let m;
    while ((m = pattern.exec(body)) !== null) {
      const claim = m[1];
      const key = `${kind}:${claim}`;
      const line = lineAt(body, m.index + m[0].indexOf(claim));
      const existing = byKey.get(key);
      if (existing) {
        if (!existing.lines.includes(line)) existing.lines.push(line);
      } else {
        byKey.set(key, { kind, claim, lines: [line] });
      }
    }
  }
  for (const c of byKey.values()) c.lines.sort((a, b) => a - b);
  return [...byKey.values()];
}

/**
 * Verify a doc's raw text against a source tree. Each finding carries `line`
 * (first occurrence) and `lines` (every occurrence), 1-based against the raw
 * file including its front matter.
 */
export function verifyText(raw, tree = defaultTree()) {
  const plannedClaims = readPlannedClaims(raw);
  const findings = [];
  let checked = 0;
  let skipped = 0;
  let planned = 0;

  for (const c of extractClaims(raw)) {
    const { verdict, detail, missing } = RUNNERS[c.kind](c.claim, tree);
    if (verdict === 'skip') {
      skipped += 1;
      continue;
    }
    if (verdict === 'fail' && plannedClaims.has(c.claim)) {
      planned += 1;
      continue;
    }
    checked += 1;
    if (verdict === 'fail') {
      const finding = { kind: c.kind, claim: c.claim, detail, line: c.lines[0], lines: c.lines };
      if (missing) finding.missing = missing;
      findings.push(finding);
    }
  }
  return { findings, checked, skipped, planned };
}

let cachedDefaultTree = null;
function defaultTree() {
  cachedDefaultTree ??= fsTree(REPO_ROOT);
  return cachedDefaultTree;
}

/** Verify one doc file. Returns { findings, checked, skipped, planned }. */
export function verifyDoc(absPath, tree = defaultTree()) {
  return verifyText(fs.readFileSync(absPath, 'utf8'), tree);
}

/**
 * A doc with zero assertable claims cannot be *confirmed* by this script — it
 * merely has nothing this tooling knows how to test. Reporting that as a clean
 * pass is the exact failure mode the verifier exists to prevent, so callers get
 * an explicit `unverifiable` signal to act on (human review) instead of a green
 * light. `stampVerified` refuses to write a code-verified marker in this case.
 */
export function isUnverifiable(result) {
  return result.checked === 0;
}

/** Every doc rel present in at least one locale. */
export function allRels(docsRoot = DOCS_ROOT) {
  const rels = new Set();
  for (const locale of LOCALES) {
    const root = path.join(docsRoot, locale);
    if (!fs.existsSync(root)) continue;
    walk(root, (file) => {
      if (file.endsWith('.md')) rels.add(path.relative(root, file));
    });
  }
  return [...rels].sort();
}

function main() {
  const ARGS = process.argv.slice(2);
  const AS_JSON = ARGS.includes('--json');
  const RELS = ARGS.filter((a) => !a.startsWith('--'));

  const targets = RELS.length > 0 ? RELS : allRels();
  const results = [];

  for (const rel of targets) {
    for (const locale of LOCALES) {
      const abs = path.join(DOCS_ROOT, locale, rel);
      if (!fs.existsSync(abs)) continue;
      const { findings, checked, skipped, planned } = verifyDoc(abs);
      results.push({ rel, locale, checked, skipped, planned, findings });
    }
  }

  const withFindings = results.filter((r) => r.findings.length > 0);
  const unverifiable = results.filter((r) => isUnverifiable(r));
  const totalFindings = withFindings.reduce((n, r) => n + r.findings.length, 0);
  const totalChecked = results.reduce((n, r) => n + r.checked, 0);
  const totalSkipped = results.reduce((n, r) => n + r.skipped, 0);
  const totalPlanned = results.reduce((n, r) => n + (r.planned ?? 0), 0);

  if (AS_JSON) {
    console.log(
      JSON.stringify(
        {
          docs: results.length,
          claimsChecked: totalChecked,
          claimsSkipped: totalSkipped,
          claimsPlanned: totalPlanned,
          findings: totalFindings,
          unverifiable: unverifiable.map((r) => `docs/${r.locale}/${r.rel}`),
          results: withFindings,
        },
        null,
        2,
      ),
    );
  } else {
    console.log(
      `[verify-code-refs] docs=${results.length} claims=${totalChecked} skipped=${totalSkipped} ` +
        `planned=${totalPlanned} findings=${totalFindings} unverifiable=${unverifiable.length}`,
    );
    for (const r of withFindings) {
      console.log(`\n  docs/${r.locale}/${r.rel}`);
      for (const f of r.findings) console.log(`    :${f.line} [${f.kind}] ${f.claim} — ${f.detail}`);
    }
    if (totalFindings === 0) console.log('  no stale code references found');
    if (unverifiable.length > 0 && RELS.length > 0) {
      console.log(
        `\n  NOTE: ${unverifiable.length} doc(s) make no claim this tooling can test — ` +
          'that is not a pass. They need human review before being marked verified:',
      );
      for (const r of unverifiable) console.log(`    docs/${r.locale}/${r.rel}`);
    }
  }

  process.exit(totalFindings > 0 ? 1 : 0);
}

// Only run as a CLI when invoked directly, so the checks above can be imported
// by the drift gate, the self-heal fixers and the tests without side effects.
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main();
}

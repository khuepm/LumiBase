import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Tripwire for the document-embedding budget (security hardening of the
 * governed retrieval indexer): every paid document-embedding call is charged
 * to the site's embedding quota before the provider is called
 * (`services/embedding-quota.ts`).
 *
 * Pins:
 *  1. the only place that resolves a `document-embedding` provider is the
 *     retrieval indexer, and it wraps that provider with `withEmbeddingQuota`;
 *  2. the only places that resolve ANY embedding provider are listed, so a new
 *     embedding call site fails here until it is budgeted and listed. Query
 *     embedding (`retrieval-service.ts`) is listed as not yet budgeted: it is
 *     part of the #1125 reconciliation (every paid call behind a budget);
 *  3. embedding providers are only constructed by the provider seam.
 */
function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...listSourceFiles(full));
      continue;
    }
    if (!entry.endsWith('.ts')) continue;
    if (/(?:\.test\.|\.spec\.)/.test(entry) || full.includes(`${sep}__tests__${sep}`)) continue;
    out.push(full);
  }
  return out;
}

const srcRoot = resolve(__dirname, '..');
const sources = listSourceFiles(srcRoot).map((file) => ({
  rel: relative(srcRoot, file).split(sep).join('/'),
  source: readFileSync(file, 'utf8'),
}));

/** Comments are not calls; strip them so a doc mention does not count. */
const code = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
const codeFilesMatching = (pattern: RegExp) =>
  sources.filter((file) => pattern.test(code(file.source))).map((file) => file.rel).sort();

describe('document embedding budget wiring', () => {
  it('only the retrieval indexer resolves a document embedder, and it is budgeted', () => {
    expect(codeFilesMatching(/['"]document-embedding['"]\s*\)/)).toEqual(['services/retrieval-indexer.ts']);
    const indexer = code(sources.find((f) => f.rel === 'services/retrieval-indexer.ts')!.source);
    const resolveAt = indexer.indexOf("resolveEmbedding(scope, 'document-embedding')");
    expect(resolveAt).toBeGreaterThan(-1);
    const after = indexer.slice(resolveAt);
    // The embedder the indexer hands out is the budgeted wrapper, nothing else.
    expect(after).toMatch(/return withEmbeddingQuota\(\{[\s\S]*?embed: \(texts: string\[\]\) => provider\.embed\(texts\)[\s\S]*?\}, budget\);/);
    expect(after.match(/provider\.embed\(/g)).toHaveLength(1);
  });

  it('every embedding resolution call site is listed', () => {
    expect(codeFilesMatching(/\bresolveEmbedding(Provider)?\s*\(/)).toEqual([
      'services/ai-provider-resolution.ts',
      'services/retrieval-indexer.ts',
      // Query embedding, one text per retrieval request: not budgeted yet (#1125 reconciliation).
      'services/retrieval-service.ts',
    ]);
  });

  it('embedding providers are only built by the provider seam', () => {
    expect(codeFilesMatching(/\bcreateEmbeddingProvider\s*\(/)).toEqual([
      'services/ai-provider-resolution.ts',
      'services/embedding-service.ts',
    ]);
    expect(codeFilesMatching(/\bnew\s+(OpenAI|WorkersAI|Voyage|Echo)EmbeddingProvider\s*\(/)).toEqual(['services/embedding-service.ts']);
  });
});

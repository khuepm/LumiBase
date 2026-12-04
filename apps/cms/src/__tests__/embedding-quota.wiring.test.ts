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
 *  2. the only places that resolve ANY embedding provider are listed, and each
 *     wraps what it resolved with `withEmbeddingQuota`: the indexer (document
 *     embedding) and `RetrievalService` (query embedding);
 *  3. every `.embed(` call in production code is pinned: a new one fails here
 *     until it is budgeted and listed;
 *  4. embedding providers are only constructed by the provider seam.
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
      'services/retrieval-service.ts',
    ]);
  });

  it('query embedding is budgeted before the provider is called', () => {
    const service = code(sources.find((f) => f.rel === 'services/retrieval-service.ts')!.source);
    expect(service).toMatch(/withEmbeddingQuota\(\{[\s\S]*?embed: \(texts: string\[\], options\?: EmbedOptions\) => provider\.embed\(texts, options\)[\s\S]*?\}, embeddingBudgetForJob\(\{[\s\S]*?operation: 'query-embedding'/);
    expect(service.match(/\.embed\(/g)).toHaveLength(2); // the wrapped provider and the budgeted call
    expect(service).toMatch(/await budgeted\.embed\(\[query\]/);
  });

  it('every .embed( call in production code is pinned', () => {
    const counts = Object.fromEntries(sources
      .map((f) => [f.rel, (code(f.source).match(/\.embed\(/g) ?? []).length] as const)
      .filter(([, n]) => n > 0));
    expect(counts).toEqual({
      // The provider seam: calls the vendor client inside the wrapper it hands out.
      'services/ai-provider-resolution.ts': 1,
      // The budget wrapper itself: the inner call after the reservation.
      'services/embedding-quota.ts': 1,
      // The indexer's batches go through the budgeted embedder (`embedChunksWithinBudget`).
      'services/retrieval-index.ts': 1,
      // Wrapped in `withEmbeddingQuota` (test 1).
      'services/retrieval-indexer.ts': 1,
      'services/retrieval-service.ts': 2,
    });
  });

  it('every .rerank( call in production code is pinned (reranking is not budgeted yet)', () => {
    const counts = Object.fromEntries(sources
      .map((f) => [f.rel, (code(f.source).match(/\.rerank\(/g) ?? []).length] as const)
      .filter(([, n]) => n > 0));
    expect(counts).toEqual({
      'services/ai-provider-resolution.ts': 1,
      // `this.rerank(` (the method) and the provider call inside it. Follow-up: charge it.
      'services/retrieval-service.ts': 2,
    });
  });

  it('embedding providers are only built by the provider seam', () => {
    expect(codeFilesMatching(/\bcreateEmbeddingProvider\s*\(/)).toEqual([
      'services/ai-provider-resolution.ts',
      'services/embedding-service.ts',
    ]);
    expect(codeFilesMatching(/\bnew\s+(OpenAI|WorkersAI|Voyage|Echo)EmbeddingProvider\s*\(/)).toEqual(['services/embedding-service.ts']);
  });
});

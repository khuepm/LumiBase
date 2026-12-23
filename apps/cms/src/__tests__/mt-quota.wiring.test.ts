import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Tripwire for the machine-translation budget (`services/mt-quota.ts`).
 *
 * DeepL spends an instance credential shared by every site. Every DeepL
 * provider is built in `buildMtProviders` and wrapped with `withMtQuota`
 * there; every caller of `buildMtProviders` hands it a site budget (or `null`,
 * which offers no DeepL at all). A new MT provider class, a new DeepL call
 * site or a caller without a budget fails here until it is wired and listed.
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
const code = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
const sources = listSourceFiles(srcRoot).map((file) => ({
  rel: relative(srcRoot, file).split(sep).join('/'),
  source: code(readFileSync(file, 'utf8')),
}));
const filesMatching = (pattern: RegExp) => sources.filter((file) => pattern.test(file.source)).map((file) => file.rel).sort();
const sourceOf = (rel: string) => sources.find((file) => file.rel === rel)!.source;

describe('machine translation budget wiring', () => {
  it('MT provider classes are the known two, both in machine-translation.ts', () => {
    expect(filesMatching(/\bimplements\s+MtProvider\b/)).toEqual(['services/machine-translation.ts']);
    const classes = [...sourceOf('services/machine-translation.ts').matchAll(/class\s+(\w+)\s+implements\s+MtProvider/g)].map((m) => m[1]);
    // DeepLProvider: charged by withMtQuota. LlmMtProvider: wraps a provider
    // from resolveBudgetedConfiguredLLM, charged to the generation quota.
    expect(classes.sort()).toEqual(['DeepLProvider', 'LlmMtProvider']);
  });

  it('DeepL is reached only through the budgeted builder', () => {
    expect(filesMatching(/\bnew\s+DeepLProvider\s*\(/)).toEqual(['services/machine-translation.ts']);
    expect(filesMatching(/api(?:-free)?\.deepl\.com/)).toEqual(['services/machine-translation.ts']);
    const builder = sourceOf('services/machine-translation.ts');
    const constructions = [...builder.matchAll(/new\s+DeepLProvider\s*\(/g)];
    expect(constructions).toHaveLength(1);
    expect(builder).toMatch(/withMtQuota\(new DeepLProvider\(deeplKey, input\.fetchImpl\), input\.mtBudget\)/);
  });

  it('every caller of buildMtProviders passes a site budget', () => {
    const callers = filesMatching(/\bbuildMtProviders\s*\(\s*\{/).filter((rel) => rel !== 'services/machine-translation.ts');
    expect(callers).toEqual(['routes/locale-generation.ts', 'routes/translation-memory.ts', 'services/flow-translate.ts']);
    for (const rel of callers) {
      for (const call of sourceOf(rel).matchAll(/buildMtProviders\(\s*\{([\s\S]*?)\}\s*\)/g)) {
        expect({ rel, call: call[1]!.replace(/\s+/g, ' ') }).toEqual({ rel, call: expect.stringMatching(/mtBudget: (?:mtBudgetFor(?:Request|Job)\(|null)/) });
      }
    }
  });

  it('the MT ledger uses the runtime counter, never the rate limiter', () => {
    const ledger = sourceOf('services/mt-quota.ts');
    expect(ledger).toMatch(/takeQuotaCounters\(/);
    expect(ledger).not.toMatch(/rateLimiter|RateLimiter|consumeRateLimit/);
  });
});

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Tripwire for the AI generation quota (security hardening F3): every paid
 * generation call is charged to the site's quota before the provider is
 * called (`services/generation-quota.ts`).
 *
 * Enforcement sits in a provider wrapper (`withGenerationQuota`). Request and
 * job code gets its provider from the single resolution path (#1035) through
 * `resolveBudgetedConfiguredLLM` / `resolveBudgetedLLMProvider`
 * (`services/ai-provider-resolution.ts`), which resolve the route and then wrap
 * it; `createBudgetedLLMProvider` / `createConfiguredBudgetedLLM` remain for
 * instance-configuration callers. The unbudgeted factories still exist,
 * because the decision path has its own quota (`DecisionQuotaLedger`) and must
 * not be charged twice. So the scan pins:
 *
 *  1. who may call the UNBUDGETED factories (`createLLMProvider`,
 *     `createConfiguredLLMProvider`) and the unbudgeted resolvers
 *     (`resolveConfiguredLLM`, `resolveLLMProvider`): their own module, the
 *     budgeted wrappers, the resolution path and the decision provider —
 *     nothing else;
 *  2. who may call a provider (`.chat(` / `completeWithInstructions(`) at all:
 *     a fixed list, each with the reason its provider is budgeted. A new model
 *     call site fails here until it is wired and listed;
 *  3. that provider classes are only constructed inside `llm-provider.ts`.
 *
 * The dynamic-import form (`await import('../services/llm-provider')`) is a
 * plain call after the import, so the same patterns catch it.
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

const filesMatching = (pattern: RegExp) => sources.filter((file) => pattern.test(file.source)).map((file) => file.rel).sort();

/** Comments are not calls; strip them so a doc mention does not count. */
const code = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
const codeFilesMatching = (pattern: RegExp) =>
  sources.filter((file) => pattern.test(code(file.source))).map((file) => file.rel).sort();

describe('AI generation quota wiring (F3)', () => {
  it('only the budgeted wrappers and the decision path build an unbudgeted provider', () => {
    expect(codeFilesMatching(/\bcreateLLMProvider\s*\(/)).toEqual([
      // Resolution path (#1035): wrapped in resolveBudgetedLLMProvider; the
      // unbudgeted resolveLLMProvider is pinned to this module below.
      'services/ai-provider-resolution.ts',
      'services/generation-quota.ts',
      'services/llm-provider.ts',
    ]);
    expect(codeFilesMatching(/\bcreateConfiguredLLMProvider\s*\(/)).toEqual([
      'services/ai-provider-resolution.ts',
      // Decision mode: charged to the decision quota, never to this one.
      'services/decision-provider.ts',
      'services/generation-quota.ts',
      'services/llm-provider.ts',
    ]);
    // The unbudgeted resolvers are only called by their budgeted wrappers.
    expect(codeFilesMatching(/\bresolveConfiguredLLM\s*\(|\bresolveLLMProvider\s*\(/)).toEqual([
      'services/ai-provider-resolution.ts',
    ]);
    const resolution = code(sources.find((file) => file.rel === 'services/ai-provider-resolution.ts')!.source);
    expect(resolution).toMatch(/resolveBudgetedConfiguredLLM[\s\S]*?withGenerationQuota\(configured\.provider, budget\)/);
    expect(resolution).toMatch(/resolveBudgetedLLMProvider[\s\S]*?withGenerationQuota\(provider, budget\)/);
  });

  it('every model call site is a known, budgeted one', () => {
    const callers = codeFilesMatching(/\.chat\s*\(|\bcompleteWithInstructions\s*\(/);
    expect(callers).toEqual([
      // Harness generation skills; `llm` comes from resolveBudgetedConfiguredLLM
      // in every harness built with one (routes/ai.ts, routes/mcp.ts, the workers).
      'services/ai-harness.ts',
      // Async Copilot worker: resolveBudgetedLLMProvider(…, generationBudgetForJob(…)).
      'services/ai-chat-run-worker.ts',
      // Constitution compile / LLM judge: `llm` from routes/agent.ts or the harness.
      'services/constitution-service.ts',
      // Decision mode (LLMDecisionProvider): charged to the decision quota.
      'services/decision-provider.ts',
      // The wrapper itself.
      'services/generation-quota.ts',
      // Intent compile: `llm` from routes/intents.ts, routes/ai.ts or routes/mcp.ts.
      'services/intent-service.ts',
      'services/llm-provider.ts',
      // Machine translation (#1164): the provider comes from resolveBudgetedConfiguredLLM in
      // routes/translation-memory.ts, routes/locale-generation.ts and services/flow-translate.ts.
      'services/machine-translation.ts',
      // Synchronous Copilot turn: resolveBudgetedLLMProvider(…, generationBudget).
      'routes/ai.ts',
      // git-sync CI fix loop (#351): `llmFixModel` wraps the provider the
      // webhook handler resolves with resolveBudgetedConfiguredLLM(…,
      // generationBudgetForJob(…)) — pinned below.
      'modules/git-integration/git-sync-agent.ts',
    ].sort());
    const handler = code(sources.find((file) => file.rel === 'modules/git-integration/webhook/handler.ts')!.source);
    expect(handler).toMatch(/resolveBudgetedConfiguredLLM\(\s*backgroundAiScope\([\s\S]*?generationBudgetForJob\(/);
    expect(handler).toMatch(/llmFixModel\(llm\.provider, llm\.pricing\)/);
  });

  it('services that receive a provider get it from the budgeted factory', () => {
    // Every file that passes `llm:` into a harness / IntentService /
    // ConstitutionService builds it with the budgeted resolver.
    const passesLlm = codeFilesMatching(/\bllm:\s*(?:await\s+)?(?:create|resolve)\w*\(/);
    for (const rel of passesLlm) {
      const source = code(sources.find((file) => file.rel === rel)!.source);
      const factories = [...source.matchAll(/\bllm:\s*(?:await\s+)?((?:create|resolve)\w*)\(/g)].map((match) => match[1]);
      expect({ rel, factories: [...new Set(factories)] }).toEqual({ rel, factories: ['resolveBudgetedConfiguredLLM'] });
    }
    expect(passesLlm).toEqual(expect.arrayContaining([
      'routes/agent.ts',
      'routes/ai.ts',
      'services/agent-run-worker.ts',
      'services/ai-chat-run-worker.ts',
    ]));
    // Intents resolve the provider only for `/compile` and hand it to the
    // service builder (`service(c, llm)`), never an unbudgeted one.
    const intents = code(sources.find((file) => file.rel === 'routes/intents.ts')!.source);
    expect(intents).toMatch(/service\(c, await resolveBudgetedConfiguredLLM\(aiScopeFor\(c\), generationBudgetForRequest\(c\)\)\)/);
    expect(intents).not.toMatch(/\bresolveConfiguredLLM\s*\(|\bcreate(?:Configured)?(?:Budgeted)?LLM(?:Provider)?\s*\(/);
    // MCP and the approval-execution harness bind it to a local first.
    for (const rel of ['routes/mcp.ts', 'routes/ai.ts']) {
      expect(code(sources.find((file) => file.rel === rel)!.source)).toMatch(
        /const llm = await resolveBudgetedConfiguredLLM\(/,
      );
    }
  });

  it('provider classes are constructed only in llm-provider.ts', () => {
    expect(
      filesMatching(/\bnew\s+(?:OpenAI|Anthropic|Gemini|Nvidia|Vertex|WorkersAI)Provider\s*\(/),
    ).toEqual(['services/llm-provider.ts']);
  });

  it('the generation ledger uses the runtime counter directly, never the rate limiter', () => {
    const ledger = code(sources.find((file) => file.rel === 'services/generation-quota.ts')!.source);
    const core = code(sources.find((file) => file.rel === 'services/quota-ledger.ts')!.source);
    expect(core).toMatch(/cache\.increment\(/);
    for (const source of [ledger, core]) {
      expect(source).not.toMatch(/rateLimiter|RateLimiter|consumeRateLimit/);
    }
  });
});

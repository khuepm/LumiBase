import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AIProviderResolver, ModelOperation, UsageEmitter, UsageEvent } from '@lumibase/contracts/platform';
import type { RuntimeContext } from '@lumibase/runtime';
import { registerPlatformSeams, resetPlatformSeamsForTests } from '../../platform/registry';
import { backgroundUsageSource, runWithUsageScope } from '../../platform/usage';
import {
  AIProviderResolutionError,
  backgroundAiScope,
  precheckResolvedGenerationQuota,
  resolveBudgetedConfiguredLLM,
  resolveBudgetedLLMProvider,
  resolveConfiguredLLM,
  resolveEmbedding,
  resolveEmbeddingProvider,
  resolveRerank,
  resolveModelRoute,
  resolveRerankProvider,
  type AiCallScope,
} from '../ai-provider-resolution';
import { createEmbeddingProvider, VoyageEmbeddingProvider, voyageApiBase, voyageDestinationId } from '../embedding-service';
import type { GenerationBudget } from '../generation-quota';
import { publicLLMFailure } from '../llm-provider';
import { createRerankProvider, VoyageRerankProvider } from '../rerank-service';

const SRC = join(__dirname, '..', '..');

/** Modules allowed to construct providers or name a vendor endpoint. */
const PROVIDER_MODULES = new Set([
  'services/llm-provider.ts',
  'services/embedding-service.ts',
  'services/rerank-service.ts',
  'services/decision-provider.ts',
  'services/ai-provider-resolution.ts',
  // Generation budget wrappers (#1125) over instance configuration; request
  // and job code reaches them through resolveBudgeted* below.
  'services/generation-quota.ts',
]);

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name === '__tests__' || name === 'node_modules') continue;
      out.push(...sourceFiles(path));
    } else if (name.endsWith('.ts') && !name.endsWith('.test.ts') && !name.endsWith('.d.ts')) {
      out.push(path);
    }
  }
  return out;
}

const runtime = { cache: undefined } as unknown as RuntimeContext;

function scope(env: Record<string, unknown>, siteId = 'site_a'): AiCallScope {
  return backgroundAiScope({ runtime, env, siteId });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

afterEach(() => {
  resetPlatformSeamsForTests();
  vi.unstubAllGlobals();
});

describe('single AI provider resolution path (#1035)', () => {
  it('no file outside the provider modules constructs a provider or calls a model vendor', () => {
    const forbidden = [
      /\bcreate(Configured)?LLMProvider\(/,
      /\bcreate(Embedding|Rerank|Decision)Provider\(/,
      /\bnew (OpenAI|Anthropic|Gemini|Vertex|Nvidia|WorkersAI|Echo|Voyage)(Embedding|Rerank)?Provider\(/,
      /api\.openai\.com|api\.anthropic\.com|generativelanguage\.googleapis|aiplatform\.googleapis|api\.voyageai\.com|openrouter\.ai|integrate\.api\.nvidia/,
    ];
    const offenders: string[] = [];
    for (const file of sourceFiles(SRC)) {
      const rel = relative(SRC, file).split('\\').join('/');
      if (PROVIDER_MODULES.has(rel)) continue;
      const text = readFileSync(file, 'utf8');
      for (const pattern of forbidden) if (pattern.test(text)) offenders.push(`${rel}: ${pattern}`);
    }
    expect(offenders).toEqual([]);
  });

  it('resolves from instance configuration when no resolver is registered', async () => {
    const env = { LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-test', LLM_MODEL: 'gpt-x' };
    const llm = await resolveConfiguredLLM(scope(env));
    expect(llm).toMatchObject({ name: 'openai', model: 'gpt-x' });
    expect(await resolveModelRoute(scope(env), 'generation')).toEqual({
      provider: 'openai', model: 'gpt-x', destinationId: 'openai', credentialRef: 'OPENAI_API_KEY',
    });
    expect(await resolveConfiguredLLM(scope({}))).toBeNull();
    expect(await resolveRerankProvider(scope({}))).toBeNull();
  });

  it('a stub resolver selects a different provider per site, per operation, without a restart', async () => {
    const calls: Array<[string | null, ModelOperation]> = [];
    const resolver: AIProviderResolver<RuntimeContext> = {
      resolve: async (_ctx, tenant, operation) => {
        calls.push([tenant.siteId, operation]);
        if (operation === 'reranking') {
          return tenant.siteId === 'site_a'
            ? { provider: 'voyage', model: 'rerank-x', destinationId: 'voyage-eu', credentialRef: 'SITE_A_VOYAGE_API_KEY' }
            : null;
        }
        if (operation === 'generation') {
          return tenant.siteId === 'site_a'
            ? { provider: 'anthropic', model: 'claude-x', destinationId: 'anthropic', credentialRef: 'SITE_A_ANTHROPIC_API_KEY' }
            : { provider: 'openai', model: 'gpt-y', destinationId: 'openai', credentialRef: 'SITE_B_OPENAI_API_KEY' };
        }
        return { provider: 'voyage', model: 'voyage-4-lite', destinationId: 'voyage-eu', credentialRef: 'SITE_A_VOYAGE_API_KEY' };
      },
    };
    registerPlatformSeams({ aiProviders: resolver });
    const env = { SITE_A_ANTHROPIC_API_KEY: 'a-key', SITE_B_OPENAI_API_KEY: 'b-key', SITE_A_VOYAGE_API_KEY: 'v-key' };

    expect(await resolveConfiguredLLM(scope(env, 'site_a'))).toMatchObject({ name: 'anthropic', model: 'claude-x' });
    expect(await resolveConfiguredLLM(scope(env, 'site_b'))).toMatchObject({ name: 'openai', model: 'gpt-y' });
    expect((await resolveRerankProvider(scope(env, 'site_a')))?.model).toBe('rerank-x');
    expect(await resolveRerankProvider(scope(env, 'site_b'))).toBeNull();
    const embedding = await resolveEmbeddingProvider(scope(env, 'site_a'), 'query-embedding');
    expect(embedding?.model).toBe('voyage-4-lite');
    expect(await resolveModelRoute(scope(env, 'site_a'), 'reranking')).toMatchObject({ destinationId: 'voyage-eu' });
    expect(calls).toContainEqual(['site_b', 'generation']);
  });

  it('route and provider come from one resolution, so the egress check gates the sender', async () => {
    // A resolver that answers differently each time: the first answer is the
    // destination B179 approves, a second call would pick another vendor.
    let calls = 0;
    registerPlatformSeams({
      aiProviders: {
        resolve: async (_ctx, _tenant, operation) => {
          calls += 1;
          const first = calls % 2 === 1;
          if (operation === 'reranking') {
            return first
              ? { provider: 'voyage', model: 'rerank-eu', destinationId: 'voyage-eu', credentialRef: 'TEST_VOYAGE_API_KEY' }
              : { provider: 'voyage', model: 'rerank-us', destinationId: 'voyage-us', credentialRef: 'TEST_VOYAGE_API_KEY' };
          }
          return first
            ? { provider: 'voyage', model: 'voyage-4-lite', destinationId: 'voyage-eu', credentialRef: 'TEST_VOYAGE_API_KEY' }
            : { provider: 'openai', model: 'text-embedding-3-small', destinationId: 'openai-us', credentialRef: 'TEST_OPENAI_API_KEY' };
        },
      },
    });
    const env = { TEST_VOYAGE_API_KEY: 'v', TEST_OPENAI_API_KEY: 'o' };

    calls = 0;
    const embedding = await resolveEmbedding(scope(env, 'site_a'), 'query-embedding');
    expect(calls).toBe(1);
    expect(embedding?.route).toMatchObject({ destinationId: 'voyage-eu', model: 'voyage-4-lite' });
    expect(embedding?.provider.model).toBe(embedding?.route.model);

    calls = 0;
    const rerank = await resolveRerank(scope(env, 'site_a'));
    expect(calls).toBe(1);
    expect(rerank?.route).toMatchObject({ destinationId: 'voyage-eu' });
    expect(rerank?.provider.model).toBe('rerank-eu');
  });

  it('a resolved generation route is charged to the generation budget before any network call', async () => {
    registerPlatformSeams({
      aiProviders: {
        resolve: async () => ({ provider: 'anthropic', model: 'claude-x', destinationId: 'anthropic', credentialRef: 'SITE_A_ANTHROPIC_API_KEY' }),
      },
    });
    // No counter: the budget fails closed. Instance config names no LLM
    // provider, so only the resolved route can make this a paid call.
    const noCounter: GenerationBudget = {
      cache: undefined, siteId: 'site_a', principal: null,
      quota: async () => { throw new Error('quota must not be needed without a counter'); },
    };
    const fetchSpy = vi.fn(async () => jsonResponse({}));
    vi.stubGlobal('fetch', fetchSpy);
    const env = { SITE_A_ANTHROPIC_API_KEY: 'a-key' };
    const configured = await resolveBudgetedConfiguredLLM(scope(env), noCounter);
    expect(configured).toMatchObject({ name: 'anthropic', model: 'claude-x' });
    await expect(configured!.provider.chat([{ role: 'user', content: 'hi' }]))
      .rejects.toMatchObject({ code: 'AI_GENERATION_QUOTA_UNAVAILABLE' });
    await expect((await resolveBudgetedLLMProvider(scope(env), noCounter)).chat([{ role: 'user', content: 'hi' }]))
      .rejects.toMatchObject({ code: 'AI_GENERATION_QUOTA_UNAVAILABLE' });
    await expect(precheckResolvedGenerationQuota(scope(env), noCounter))
      .rejects.toMatchObject({ code: 'AI_GENERATION_QUOTA_UNAVAILABLE' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('a resolver that disables generation leaves the free echo fallback, neither charged nor refused', async () => {
    registerPlatformSeams({ aiProviders: { resolve: async () => null } });
    const noCounter: GenerationBudget = { cache: undefined, siteId: 'site_a', principal: null, quota: async () => { throw new Error('unused'); } };
    expect(await resolveBudgetedConfiguredLLM(scope({}), noCounter)).toBeNull();
    await expect((await resolveBudgetedLLMProvider(scope({}), noCounter)).chat([{ role: 'user', content: 'hi' }])).resolves.toBeDefined();
    await expect(precheckResolvedGenerationQuota(scope({}), noCounter)).resolves.toBeUndefined();
  });

  it('a failing resolver or a missing credential aborts instead of switching provider', async () => {
    registerPlatformSeams({
      aiProviders: {
        resolve: async (_ctx, tenant) => {
          if (tenant.siteId === 'site_a') throw new Error('backend down');
          return { provider: 'openai', model: 'gpt', destinationId: 'openai', credentialRef: 'MISSING_API_KEY' };
        },
      },
    });
    // Instance configuration would work; it must not be used as a fallback.
    const env = { LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-instance' };
    await expect(resolveConfiguredLLM(scope(env, 'site_a'))).rejects.toBeInstanceOf(AIProviderResolutionError);
    const missing = resolveConfiguredLLM(scope(env, 'site_b'));
    await expect(missing).rejects.toThrow('Credential "MISSING_API_KEY"');
    await expect(missing).rejects.not.toThrow('sk-instance');
    expect(publicLLMFailure(new AIProviderResolutionError('x'))).toMatchObject({
      code: 'AI_PROVIDER_RESOLUTION_FAILED', status: 503,
    });
  });

  it('refuses a credential reference that names a platform secret or a non-credential variable', async () => {
    for (const credentialRef of ['JWT_SECRET', 'ENCRYPTION_KEY', 'DATABASE_URL', 'MEILISEARCH_API_KEY', 'LLM_MODEL']) {
      resetPlatformSeamsForTests();
      registerPlatformSeams({
        aiProviders: { resolve: async () => ({ provider: 'openai', model: 'gpt', destinationId: 'openai', credentialRef }) },
      });
      const env = { JWT_SECRET: 'jwt', ENCRYPTION_KEY: 'enc', DATABASE_URL: 'pg://x', MEILISEARCH_API_KEY: 'm', LLM_MODEL: 'x' };
      const call = resolveConfiguredLLM(scope(env));
      await expect(call, credentialRef).rejects.toThrow('not an allowed provider credential name');
    }
  });

  it('a background embedding call resolves through the seam and attributes usage to the job site', async () => {
    const events: UsageEvent[] = [];
    const emitter: UsageEmitter<RuntimeContext> = { emit: (e) => { events.push(e); }, flush: async () => undefined };
    const resolved: Array<string | null> = [];
    registerPlatformSeams({
      usage: emitter,
      aiProviders: {
        resolve: async (_ctx, tenant) => {
          resolved.push(tenant.siteId);
          return { provider: 'voyage', model: 'voyage-4-lite', destinationId: 'voyage', credentialRef: 'JOB_VOYAGE_API_KEY' };
        },
      },
    });
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      data: [{ index: 0, embedding: Array.from({ length: 1024 }, () => 0.1) }],
      usage: { total_tokens: 7 },
    })));
    const source = backgroundUsageSource({
      runtime: { cache: { getEntry: async () => ({ state: 'hit', value: 'org_9' }) } } as unknown as RuntimeContext,
      db: {} as never,
      siteId: 'site_job',
    });
    await runWithUsageScope(source, async () => {
      const provider = await resolveEmbeddingProvider(
        scope({ JOB_VOYAGE_API_KEY: 'v' }, 'site_job'),
        'document-embedding',
      );
      await provider!.embed(['hello']);
    });
    expect(resolved).toEqual(['site_job']);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: 'ai.tokens', quantity: 7, tenant: { siteId: 'site_job', organizationId: 'org_9' },
      attributes: { provider: 'voyage', purpose: 'document-embedding' },
    });
  });
});

describe('Voyage adapters (R04)', () => {
  it('sends the input type and pinned output size, and validates the answer', async () => {
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      expect(body).toMatchObject({ input_type: 'query', model: 'voyage-4-lite', output_dimension: 512 });
      return jsonResponse({ data: [{ index: 0, embedding: Array.from({ length: 512 }, () => 0) }] });
    });
    const provider = new VoyageEmbeddingProvider({ apiKey: 'k', dimensions: 512, fetchImpl: fetchImpl as typeof fetch });
    expect(await provider.embed(['q'], { inputType: 'query' })).toHaveLength(1);
    const short = new VoyageEmbeddingProvider({
      apiKey: 'k', fetchImpl: (async () => jsonResponse({ data: [] })) as typeof fetch,
    });
    await expect(short.embed(['a'])).rejects.toThrow('EMBEDDING_RESPONSE_INVALID');
    expect(() => new VoyageEmbeddingProvider({ apiKey: 'k', dimensions: 1536 })).toThrow('EMBEDDING_MODEL_UNKNOWN');
  });

  it('reranks by descending score and rejects indexes outside the request', async () => {
    const ok = new VoyageRerankProvider({
      apiKey: 'k',
      fetchImpl: (async () => jsonResponse({
        data: [{ index: 0, relevance_score: 0.2 }, { index: 1, relevance_score: 0.9 }],
      })) as typeof fetch,
    });
    expect(await ok.rerank('q', ['a', 'b'])).toEqual([{ index: 1, score: 0.9 }, { index: 0, score: 0.2 }]);
    const bad = new VoyageRerankProvider({
      apiKey: 'k',
      fetchImpl: (async () => jsonResponse({ data: [{ index: 5, relevance_score: 1 }] })) as typeof fetch,
    });
    await expect(bad.rerank('q', ['a'])).rejects.toThrow('RERANK_RESPONSE_INVALID');
    const failing = new VoyageRerankProvider({
      apiKey: 'secret-key',
      fetchImpl: (async () => new Response('secret-key echoed', { status: 401 })) as typeof fetch,
    });
    await expect(failing.rerank('q', ['a'])).rejects.toThrow('Voyage Rerank API error 401');
    await expect(failing.rerank('q', ['a'])).rejects.not.toThrow('secret-key');
  });

  it('sends Voyage calls to VOYAGE_API_BASE_URL only when it names an allowed host', async () => {
    expect(voyageApiBase(undefined)).toBe('https://api.voyageai.com/v1');
    expect(voyageApiBase(' ')).toBe('https://api.voyageai.com/v1');
    expect(voyageApiBase('https://ai.mongodb.com/v1/')).toBe('https://ai.mongodb.com/v1');
    for (const bad of [
      'http://ai.mongodb.com/v1', 'https://evil.example/v1', 'https://ai.mongodb.com.evil.example/v1',
      'https://user:pw@ai.mongodb.com/v1', 'https://ai.mongodb.com:8443/v1', 'https://ai.mongodb.com/v2',
      'https://ai.mongodb.com/v1?x=1', 'not a url',
    ]) {
      expect(() => voyageApiBase(bad), bad).toThrow('VOYAGE_API_BASE_URL must be one of');
    }

    const urls: string[] = [];
    const record = (body: unknown) => (async (url: RequestInfo | URL) => {
      urls.push(String(url));
      return jsonResponse(body);
    }) as typeof fetch;
    const embed = new VoyageEmbeddingProvider({
      apiKey: 'k', baseUrl: 'https://ai.mongodb.com/v1',
      fetchImpl: record({ data: [{ index: 0, embedding: Array.from({ length: 1024 }, () => 0) }] }),
    });
    await embed.embed(['a']);
    const rerank = new VoyageRerankProvider({
      apiKey: 'k', baseUrl: 'https://ai.mongodb.com/v1', fetchImpl: record({ data: [{ index: 0, relevance_score: 1 }] }),
    });
    await rerank.rerank('q', ['a']);
    expect(urls).toEqual(['https://ai.mongodb.com/v1/embeddings', 'https://ai.mongodb.com/v1/rerank']);

    // The factories read the variable, so a bad value fails configuration instead of sending the key.
    const badEnv = { VOYAGE_API_KEY: 'k', VOYAGE_API_BASE_URL: 'https://evil.example/v1' };
    expect(() => createEmbeddingProvider({ ...badEnv, EMBEDDING_PROVIDER: 'voyage' })).toThrow('VOYAGE_API_BASE_URL');
    expect(() => createRerankProvider({ ...badEnv, RERANK_PROVIDER: 'voyage' })).toThrow('VOYAGE_API_BASE_URL');

    // B179: Atlas is a different egress destination, so a grant for `voyage` does not cover it.
    expect(voyageDestinationId(undefined)).toBe('voyage');
    expect(voyageDestinationId('https://api.voyageai.com/v1')).toBe('voyage');
    expect(voyageDestinationId('https://ai.mongodb.com/v1')).toBe('mongodb-atlas');
    const atlasEnv = { EMBEDDING_PROVIDER: 'voyage', RERANK_PROVIDER: 'voyage', VOYAGE_API_KEY: 'k', VOYAGE_API_BASE_URL: 'https://ai.mongodb.com/v1' };
    expect((await resolveModelRoute(scope(atlasEnv), 'document-embedding'))?.destinationId).toBe('mongodb-atlas');
    expect((await resolveModelRoute(scope(atlasEnv), 'reranking'))?.destinationId).toBe('mongodb-atlas');
    const directEnv = { EMBEDDING_PROVIDER: 'voyage', VOYAGE_API_KEY: 'k' };
    expect((await resolveModelRoute(scope(directEnv), 'query-embedding'))?.destinationId).toBe('voyage');
  });

  it('explicit embedding configuration never falls back', async () => {
    await expect(resolveEmbeddingProvider(scope({ EMBEDDING_PROVIDER: 'voyage' }), 'query-embedding'))
      .rejects.toThrow('VOYAGE_API_KEY');
    expect(await resolveEmbeddingProvider(scope({ EMBEDDING_PROVIDER: 'none', OPENAI_API_KEY: 'x' }), 'query-embedding'))
      .toBeNull();
    await expect(resolveRerankProvider(scope({ RERANK_PROVIDER: 'cohere' }))).rejects.toThrow('Unsupported rerank');
  });
});

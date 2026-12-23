/**
 * Single AI provider resolution path (ADR-016 decision 3, #1035).
 *
 * Every model call in the CMS — generation, decisions, document and query
 * embedding, reranking — gets its provider here and nowhere else. The
 * architecture test `ai-provider-resolution.arch.test.ts` fails when a file
 * outside the provider modules constructs a provider or calls a vendor.
 *
 * Two paths:
 *
 *  - **No resolver registered** (every stock build): the call resolves from
 *    instance configuration exactly as before — same variables, same models,
 *    no added I/O.
 *  - **Resolver registered** (`registerPlatformSeams({ aiProviders })`): the
 *    resolver returns a route per tenant and operation. The route names the
 *    provider and model and a `credentialRef`, the name of the instance secret
 *    to use; the secret itself is read only here, after resolution. `null`
 *    disables the operation. A resolver that throws, or a route whose
 *    credential is missing, aborts the call with {@link AIProviderResolutionError}
 *    — there is no silent switch to another provider or credential.
 *
 * This module chooses provider, model and credential only. Whether content may
 * be sent there is the B179 data-egress policy (`retrieval-egress.ts`), checked
 * by the caller on the route's `destinationId` and the actual payload.
 */

import type { ModelOperation, ModelRoute, TenantRef } from '@lumibase/contracts/platform';
import { USAGE_KINDS } from '@lumibase/contracts/platform';
import type { Database } from '@lumibase/database';
import type { RuntimeContext } from '@lumibase/runtime';
import type { Context } from 'hono';
import type { AppEnv } from '../env';
import { isPlatformSeamRegistered, platform } from '../platform/registry';
import { seamContextFor, tenantRefFor } from '../platform/request';
import type { CmsSeamContext } from '../platform/types';
import { recordUsage, usageEnabled } from '../platform/usage';
import { createDecisionProvider, type ConfiguredDecisionProvider } from './decision-provider';
import { siteOrganizationId } from './domains/site-organization-cache';
import {
  createEmbeddingProvider,
  voyageDestinationId,
  type EmbedOptions,
  type EmbeddingProvider,
} from './embedding-service';
import {
  AIProviderResolutionError,
  createConfiguredLLMProvider,
  createLLMProvider,
  hasConfiguredLLMProvider,
  type ConfiguredLLM,
  type LLMProvider,
} from './llm-provider';
import {
  precheckGenerationQuota,
  withGenerationQuota,
  type GenerationBudget,
} from './generation-quota';
import { createRerankProvider, type RerankProvider } from './rerank-service';

/** Where a model call happens: configuration, seam context and tenant. */
export interface AiCallScope {
  /** Instance configuration (Workers bindings or `process.env`). */
  env: Record<string, unknown>;
  ctx: CmsSeamContext;
  /** Lazy: only a registered resolver needs the tenant. */
  tenant(): Promise<TenantRef>;
}

/** Scope of a request. */
export function aiScopeFor(c: Context<AppEnv>): AiCallScope {
  return {
    env: (c.env ?? {}) as unknown as Record<string, unknown>,
    ctx: seamContextFor(c),
    tenant: () => tenantRefFor(c),
  };
}

/** Scope of a queue consumer or cron job serving one site. */
export function backgroundAiScope(input: {
  /**
   * The job's runtime handle. Queue consumers that are handed only a cache
   * pass `{ cache }`; a resolver must not assume more than that in a job.
   */
  runtime: Partial<RuntimeContext>;
  env: Record<string, unknown> | undefined;
  siteId: string | null;
  db?: Database;
}): AiCallScope {
  let tenant: Promise<TenantRef> | undefined;
  return {
    env: input.env ?? {},
    ctx: { runtime: input.runtime as RuntimeContext, requestId: null },
    tenant: () => {
      tenant ??= (async () => {
        let organizationId: string | null = null;
        if (input.siteId && input.db) {
          try {
            organizationId = await siteOrganizationId(input.db, input.runtime?.cache, input.siteId);
          } catch {
            organizationId = null;
          }
        }
        return { siteId: input.siteId, organizationId };
      })();
      return tenant;
    },
  };
}

export { AIProviderResolutionError };

/** Instance secret each provider reads its credential from. */
const CREDENTIAL_VARIABLES: Readonly<Record<string, string>> = {
  openai: 'OPENAI_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
  claude: 'ANTHROPIC_API_KEY',
  gemini: 'GEMINI_API_KEY',
  nvidia: 'NVIDIA_API_KEY',
  vertex: 'VERTEX_ACCESS_TOKEN',
  'workers-ai': 'WORKERS_AI_API_TOKEN',
  voyage: 'VOYAGE_API_KEY',
};

/**
 * Names a resolver's `credentialRef` may use: one of the built-in provider
 * credentials, or a deployment-named key that ends in `_API_KEY`, `_API_TOKEN`
 * or `_ACCESS_TOKEN` (e.g. `SITE_A_VOYAGE_API_KEY`). Platform secrets are refused
 * even when their name would match.
 */
const PLATFORM_SECRETS = new Set([
  'JWT_SECRET', 'ENCRYPTION_KEY', 'DATABASE_URL', 'CF_ACCESS_AUDIENCE', 'CF_ACCESS_CERTS_URL',
  'MEILISEARCH_API_KEY', 'LOGTO_APP_SECRET', 'RESEND_API_KEY', 'CLOUDFLARE_API_TOKEN',
]);

export function isProviderCredentialName(name: string): boolean {
  if (PLATFORM_SECRETS.has(name)) return false;
  if (Object.values(CREDENTIAL_VARIABLES).includes(name)) return true;
  return /^[A-Z][A-Z0-9_]*_(API_KEY|API_TOKEN|ACCESS_TOKEN)$/.test(name);
}

/** Configuration keys a route sets, per operation. */
const ROUTE_KEYS: Readonly<Record<ModelOperation, { provider: string; model: string }>> = {
  generation: { provider: 'LLM_PROVIDER', model: 'LLM_MODEL' },
  'document-embedding': { provider: 'EMBEDDING_PROVIDER', model: 'EMBEDDING_MODEL' },
  'query-embedding': { provider: 'EMBEDDING_PROVIDER', model: 'EMBEDDING_MODEL' },
  reranking: { provider: 'RERANK_PROVIDER', model: 'RERANK_MODEL' },
};

function stringEnv(env: Record<string, unknown>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) if (typeof value === 'string') out[key] = value;
  return out;
}

/** The route a registered resolver chose, or `null` (disabled). Throws on failure. */
async function registeredRoute(scope: AiCallScope, operation: ModelOperation): Promise<ModelRoute | null> {
  let route: ModelRoute | null;
  try {
    route = await platform().aiProviders.resolve(scope.ctx, await scope.tenant(), operation);
  } catch (err) {
    throw new AIProviderResolutionError(`AI provider resolution failed for ${operation}.`, { cause: err });
  }
  if (route === null) return null;
  if (!route || !route.provider?.trim() || !route.model?.trim() || !route.destinationId?.trim()
    || !route.credentialRef?.trim()) {
    throw new AIProviderResolutionError(`AI provider resolver returned an incomplete route for ${operation}.`);
  }
  return route;
}

/**
 * The configuration a provider factory sees for one call: instance
 * configuration, with the route's provider, model and credential laid over it
 * when a resolver is registered. `null`: the operation is disabled.
 */
async function effectiveEnv(
  scope: AiCallScope,
  operation: ModelOperation,
): Promise<EffectiveEnv | null> {
  const env = stringEnv(scope.env);
  if (!isPlatformSeamRegistered('aiProviders')) return { env, route: null };
  const route = await registeredRoute(scope, operation);
  if (!route) return null;
  const credentialVariable = CREDENTIAL_VARIABLES[route.provider];
  if (!credentialVariable) {
    throw new AIProviderResolutionError(`AI provider "${route.provider}" is not supported for ${operation}.`);
  }
  if (!isProviderCredentialName(route.credentialRef)) {
    // A resolver may only point at a provider credential, never at a platform
    // secret (JWT_SECRET, ENCRYPTION_KEY, DATABASE_URL, …): its value is sent
    // to the provider as the API key.
    throw new AIProviderResolutionError(`Credential reference "${route.credentialRef}" is not an allowed provider credential name.`);
  }
  const credential = env[route.credentialRef];
  if (!credential) {
    // Name the reference, never a value.
    throw new AIProviderResolutionError(`Credential "${route.credentialRef}" for ${operation} is not configured.`);
  }
  const keys = ROUTE_KEYS[operation];
  return {
    route,
    env: { ...env, [keys.provider]: route.provider, [keys.model]: route.model, [credentialVariable]: credential },
  };
}

/**
 * The route a call will use: provider, model and destination, for the B179
 * check before dispatch. On the default path the destination is the provider
 * name and `credentialRef` the instance variable it reads. `null`: disabled.
 */
export async function resolveModelRoute(scope: AiCallScope, operation: ModelOperation): Promise<ModelRoute | null> {
  const resolved = await effectiveEnv(scope, operation);
  return resolved ? routeFrom(resolved, operation) : null;
}

type EffectiveEnv = { env: Record<string, string | undefined>; route: ModelRoute | null };

/** Egress destination (B179) of an instance-configured provider: where the payload actually goes. */
function destinationOf(provider: string, env: Record<string, string | undefined>): string {
  return provider === 'voyage' ? voyageDestinationId(env.VOYAGE_API_BASE_URL) : provider;
}

/** The route one resolution chose (no further resolver call). */
function routeFrom(resolved: EffectiveEnv, operation: ModelOperation): ModelRoute | null {
  if (resolved.route) return resolved.route;
  const env = resolved.env;
  const keys = ROUTE_KEYS[operation];
  let provider = env[keys.provider]?.trim();
  if (operation === 'document-embedding' || operation === 'query-embedding') {
    const embedding = createEmbeddingProvider(env);
    if (!embedding) return null;
    provider ||= embedding.model === 'echo' ? 'echo' : env.LLM_PROVIDER === 'workers-ai' ? 'workers-ai' : 'openai';
    return { provider, model: embedding.model, destinationId: destinationOf(provider, env), credentialRef: CREDENTIAL_VARIABLES[provider] ?? '' };
  }
  if (operation === 'reranking') {
    const rerank = createRerankProvider(env);
    if (!rerank || !provider) return null;
    return { provider, model: rerank.model, destinationId: destinationOf(provider, env), credentialRef: CREDENTIAL_VARIABLES[provider] ?? '' };
  }
  const configured = createConfiguredLLMProvider(env);
  if (!configured) return null;
  return {
    provider: configured.name,
    model: configured.model,
    destinationId: configured.name,
    credentialRef: CREDENTIAL_VARIABLES[configured.name] ?? '',
  };
}

/** Generation with a real provider, or `null` (LLM_NOT_CONFIGURED). */
export async function resolveConfiguredLLM(scope: AiCallScope): Promise<ConfiguredLLM | null> {
  const resolved = await effectiveEnv(scope, 'generation');
  return resolved ? createConfiguredLLMProvider(resolved.env) : null;
}

/** Generation, falling back to the echo provider when nothing is configured (chat preview path). */
export async function resolveLLMProvider(scope: AiCallScope): Promise<LLMProvider> {
  const resolved = await effectiveEnv(scope, 'generation');
  return createLLMProvider(resolved?.env ?? { ...stringEnv(scope.env), LLM_PROVIDER: 'echo' });
}

/** The decision provider; its `llm` mode generates through the resolved route. */
export async function resolveDecisionProvider(scope: AiCallScope): Promise<ConfiguredDecisionProvider | null> {
  const env = stringEnv(scope.env);
  if (env.DECISION_PROVIDER !== 'llm') return createDecisionProvider(env);
  const resolved = await effectiveEnv(scope, 'generation');
  return resolved ? createDecisionProvider(resolved.env) : null;
}

/**
 * {@link resolveConfiguredLLM} charged to a generation budget: every `chat` is
 * reserved against the site's (and principal's) generation quota first.
 */
export async function resolveBudgetedConfiguredLLM(
  scope: AiCallScope,
  budget: GenerationBudget,
): Promise<ConfiguredLLM | null> {
  const configured = await resolveConfiguredLLM(scope);
  return configured ? { ...configured, provider: withGenerationQuota(configured.provider, budget) } : null;
}

/**
 * {@link resolveLLMProvider} charged to a generation budget. The echo fallback
 * (nothing configured, or the resolver disabled generation) calls no model and
 * is neither charged nor refused.
 */
export async function resolveBudgetedLLMProvider(
  scope: AiCallScope,
  budget: GenerationBudget,
): Promise<LLMProvider> {
  const resolved = await effectiveEnv(scope, 'generation');
  if (!resolved) return createLLMProvider({ ...stringEnv(scope.env), LLM_PROVIDER: 'echo' });
  const provider = createLLMProvider(resolved.env);
  return hasConfiguredLLMProvider(resolved.env) ? withGenerationQuota(provider, budget) : provider;
}

/**
 * Generation-quota pre-check on the provider the call will actually resolve
 * to (a registered resolver may route a site whose instance configuration has
 * no `LLM_PROVIDER`). No-op when generation resolves to nothing.
 */
export async function precheckResolvedGenerationQuota(scope: AiCallScope, budget: GenerationBudget): Promise<void> {
  const resolved = await effectiveEnv(scope, 'generation');
  if (resolved) await precheckGenerationQuota(resolved.env, budget);
}

function reportTokens(provider: string, model: string, purpose: ModelOperation, tokens: number): void {
  if (!usageEnabled() || !tokens) return;
  recordUsage({
    kind: USAGE_KINDS.aiTokens,
    quantity: tokens,
    unit: 'tokens',
    attributes: { provider, model, direction: 'input', purpose },
  });
}

/** Document or query embedding, or `null` when embeddings are disabled. */
export async function resolveEmbeddingProvider(
  scope: AiCallScope,
  operation: 'document-embedding' | 'query-embedding',
): Promise<EmbeddingProvider | null> {
  const resolved = await effectiveEnv(scope, operation);
  return resolved ? embeddingFrom(resolved, operation) : null;
}

/**
 * Route and embedding provider from ONE resolution. Use this whenever the
 * route's destination gates the payload (B179): the destination checked and
 * the provider that sends are then the same decision, even when a registered
 * resolver would answer differently on a second call.
 */
export async function resolveEmbedding(
  scope: AiCallScope,
  operation: 'document-embedding' | 'query-embedding',
): Promise<{ route: ModelRoute; provider: EmbeddingProvider } | null> {
  const resolved = await effectiveEnv(scope, operation);
  if (!resolved) return null;
  const route = routeFrom(resolved, operation);
  const provider = route ? embeddingFrom(resolved, operation) : null;
  return route && provider ? { route, provider } : null;
}

function embeddingFrom(
  resolved: EffectiveEnv,
  operation: 'document-embedding' | 'query-embedding',
): EmbeddingProvider | null {
  const provider = createEmbeddingProvider(resolved.env);
  if (!provider) return null;
  const name = resolved.route?.provider ?? resolved.env.EMBEDDING_PROVIDER ?? resolved.env.LLM_PROVIDER ?? 'unknown';
  const inputType = operation === 'query-embedding' ? 'query' : 'document';
  let lastUsageTokens: number | undefined;
  return {
    model: provider.model,
    dimensions: provider.dimensions,
    // What the provider reported for the last call (the budget settles with it).
    get lastUsageTokens() { return lastUsageTokens; },
    async embed(texts: string[], options?: EmbedOptions) {
      lastUsageTokens = undefined;
      const vectors = await provider.embed(texts, { inputType, ...options });
      const tokens = provider.lastUsageTokens ?? 0;
      lastUsageTokens = tokens > 0 ? tokens : undefined;
      reportTokens(name, provider.model, operation, tokens);
      return vectors;
    },
  };
}

/** Reranking, or `null` when it is disabled. */
export async function resolveRerankProvider(scope: AiCallScope): Promise<RerankProvider | null> {
  const resolved = await effectiveEnv(scope, 'reranking');
  return resolved ? rerankFrom(resolved) : null;
}

/** Route and rerank provider from ONE resolution — see {@link resolveEmbedding}. */
export async function resolveRerank(scope: AiCallScope): Promise<{ route: ModelRoute; provider: RerankProvider } | null> {
  const resolved = await effectiveEnv(scope, 'reranking');
  if (!resolved) return null;
  const route = routeFrom(resolved, 'reranking');
  const provider = route ? rerankFrom(resolved) : null;
  return route && provider ? { route, provider } : null;
}

function rerankFrom(resolved: EffectiveEnv): RerankProvider | null {
  const provider = createRerankProvider(resolved.env);
  if (!provider) return null;
  const name = resolved.route?.provider ?? resolved.env.RERANK_PROVIDER ?? 'unknown';
  let lastUsageTokens: number | undefined;
  return {
    model: provider.model,
    // What the provider reported for the last call (the rerank budget settles with it).
    get lastUsageTokens() { return lastUsageTokens; },
    async rerank(query, documents, topK) {
      lastUsageTokens = undefined;
      const results = await provider.rerank(query, documents, topK);
      const tokens = provider.lastUsageTokens ?? 0;
      lastUsageTokens = tokens > 0 ? tokens : undefined;
      reportTokens(name, provider.model, 'reranking', tokens);
      return results;
    },
  };
}

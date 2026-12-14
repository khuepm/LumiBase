/**
 * Embedding Service — POST-GA Task #3.
 *
 * Provides vector embedding generation for RAG (Retrieval Augmented
 * Generation) in AI skills. Supports OpenAI embeddings and Workers AI
 * embeddings, with an explicit echo provider for testing.
 *
 * Status (#581 audit): nothing in the CMS calls this module or reads/writes
 * `lumibase_ai_embeddings` yet. The `aiContentAssist` "RAG" context is a live
 * `ItemService.list` sample, not a vector search. The primitives below fail
 * loudly on a model/dimension mismatch so that whoever wires them later cannot
 * silently compare vectors from two models.
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Retrieval models embed a query and a document differently (ADR-016).
 * Providers that make no such distinction ignore it.
 */
export type EmbeddingInputType = 'query' | 'document';

export interface EmbedOptions {
  inputType?: EmbeddingInputType;
}

export interface EmbeddingProvider {
  /** Generate embeddings for an array of texts. */
  embed(texts: string[], options?: EmbedOptions): Promise<number[][]>;
  /** Dimension of the output vectors. */
  dimensions: number;
  /** Model id the vectors came from; store it next to every vector. */
  model: string;
  /** Input tokens the provider reported for its last call; absent when it reports none. */
  readonly lastUsageTokens?: number;
}

/**
 * Checks a provider response: one finite vector of `dimensions` numbers per
 * input text. A short, empty or wrong-sized answer throws instead of reaching
 * storage or a similarity score.
 */
export function assertEmbeddings(
  vectors: unknown,
  expectedCount: number,
  dimensions: number,
  source: string,
): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== expectedCount) {
    const got = Array.isArray(vectors) ? vectors.length : typeof vectors;
    throw new Error(`EMBEDDING_RESPONSE_INVALID: ${source} returned ${got} vectors for ${expectedCount} inputs`);
  }
  vectors.forEach((vector, index) => {
    if (!Array.isArray(vector) || vector.length !== dimensions) {
      const got = Array.isArray(vector) ? vector.length : typeof vector;
      throw new Error(
        `EMBEDDING_DIMENSION_MISMATCH: ${source} vector ${index} has ${got} dimensions, expected ${dimensions}`,
      );
    }
    if (!vector.every((n) => typeof n === 'number' && Number.isFinite(n))) {
      throw new Error(`EMBEDDING_RESPONSE_INVALID: ${source} vector ${index} has a non-finite value`);
    }
  });
  return vectors as number[][];
}

export interface EmbeddingProviderEnv {
  /**
   * Embedding provider, configured separately from generation (ADR-016).
   * `none` disables embeddings. Unset keeps the pre-ADR-016 selection from
   * `LLM_PROVIDER`.
   */
  EMBEDDING_PROVIDER?: string;
  EMBEDDING_MODEL?: string;
  /** Output size for providers that support several (Voyage). */
  EMBEDDING_DIMENSIONS?: string;
  VOYAGE_API_KEY?: string;
  /** Voyage endpoint; see {@link voyageApiBase}. Unset: Voyage AI itself. */
  VOYAGE_API_BASE_URL?: string;
  LLM_PROVIDER?: string;
  LUMIBASE_ENV?: string;
  OPENAI_API_KEY?: string;
  WORKERS_AI_ACCOUNT_ID?: string;
  WORKERS_AI_API_TOKEN?: string;
}

// ---------------------------------------------------------------------------
// Cosine Similarity
// ---------------------------------------------------------------------------

/**
 * Computes cosine similarity between two vectors.
 * Returns a value between -1 and 1, where 1 = identical direction.
 *
 * Vectors of different lengths come from different models (or a truncated
 * response) and have no meaningful similarity, so this throws
 * `EMBEDDING_DIMENSION_MISMATCH` instead of returning 0. A silent 0 would rank
 * the item as merely "unrelated" and hide a mixed index.
 */
export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) {
    throw new Error(`EMBEDDING_DIMENSION_MISMATCH: cannot compare ${a.length}- and ${b.length}-dimension vectors`);
  }

  let dotProduct = 0;
  let normA = 0;
  let normB = 0;

  for (let i = 0; i < a.length; i++) {
    dotProduct += a[i]! * b[i]!;
    normA += a[i]! * a[i]!;
    normB += b[i]! * b[i]!;
  }

  const denominator = Math.sqrt(normA) * Math.sqrt(normB);
  if (denominator === 0) return 0;
  return dotProduct / denominator;
}

// ---------------------------------------------------------------------------
// OpenAI Embedding Provider
// ---------------------------------------------------------------------------

/** Native output size of the OpenAI embedding models this provider accepts. */
export const OPENAI_EMBEDDING_DIMENSIONS: Readonly<Record<string, number>> = {
  'text-embedding-3-small': 1536,
  'text-embedding-3-large': 3072,
  'text-embedding-ada-002': 1536,
};

export class OpenAIEmbeddingProvider implements EmbeddingProvider {
  readonly dimensions: number;
  readonly model: string;
  /** Tokens reported by the last call (`usage.prompt_tokens`), for usage reporting and the budget. */
  lastUsageTokens = 0;
  private readonly apiKey: string;

  constructor(apiKey: string, model = 'text-embedding-3-small') {
    const dimensions = OPENAI_EMBEDDING_DIMENSIONS[model];
    if (dimensions === undefined) {
      // A hardcoded 1536 for every model made `dimensions` wrong for -large.
      throw new Error(`EMBEDDING_MODEL_UNKNOWN: no known dimension for OpenAI model "${model}"`);
    }
    this.apiKey = apiKey;
    this.model = model;
    this.dimensions = dimensions;
  }

  async embed(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];

    const res = await fetch('https://api.openai.com/v1/embeddings', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: this.model,
        input: texts,
      }),
    });

    if (!res.ok) {
      const err = await res.text().catch(() => 'Unknown error');
      throw new Error(`OpenAI Embeddings API error ${res.status}: ${err}`);
    }

    const data = (await res.json()) as {
      data: Array<{ embedding: number[]; index: number }>;
      usage?: { prompt_tokens?: number; total_tokens?: number };
    };
    this.lastUsageTokens = Number(data?.usage?.prompt_tokens ?? data?.usage?.total_tokens) || 0;

    // Sort by index to maintain order
    const vectors = Array.isArray(data?.data)
      ? [...data.data].sort((a, b) => a.index - b.index).map((d) => d.embedding)
      : undefined;
    return assertEmbeddings(vectors, texts.length, this.dimensions, `openai:${this.model}`);
  }
}

// ---------------------------------------------------------------------------
// Workers AI Embedding Provider
// ---------------------------------------------------------------------------

export class WorkersAIEmbeddingProvider implements EmbeddingProvider {
  readonly dimensions = 768;
  readonly model: string;
  private readonly accountId: string;
  private readonly apiToken: string;

  constructor(opts: {
    accountId: string;
    apiToken: string;
    model?: string;
  }) {
    this.accountId = opts.accountId;
    this.apiToken = opts.apiToken;
    this.model = opts.model ?? '@cf/baai/bge-base-en-v1.5';
  }

  async embed(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];

    const url = `https://api.cloudflare.com/client/v4/accounts/${this.accountId}/ai/run/${this.model}`;

    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiToken}`,
      },
      body: JSON.stringify({ text: texts }),
    });

    if (!res.ok) {
      const err = await res.text().catch(() => 'Unknown error');
      throw new Error(`Workers AI Embeddings error ${res.status}: ${err}`);
    }

    const data = (await res.json()) as {
      result?: { data?: number[][] };
    };

    // `?? []` used to turn a malformed answer into "no vectors" for N inputs.
    return assertEmbeddings(data.result?.data, texts.length, this.dimensions, `workers-ai:${this.model}`);
  }
}

// ---------------------------------------------------------------------------
// Voyage AI Embedding Provider (ADR-016, R04)
// ---------------------------------------------------------------------------

export const VOYAGE_API_BASE = 'https://api.voyageai.com/v1';
/**
 * Hosts a Voyage key may be sent to: Voyage AI, and MongoDB Atlas, which
 * issues keys for the same models under "AI Model APIs". An Atlas-issued key
 * is refused by api.voyageai.com, so such a deployment sets
 * `VOYAGE_API_BASE_URL=https://ai.mongodb.com/v1`. Any other host is refused:
 * the key and the content would leave for an endpoint nobody reviewed.
 */
export const VOYAGE_API_HOSTS: readonly string[] = ['api.voyageai.com', 'ai.mongodb.com'];

/**
 * The B179 egress destination of a Voyage call. Atlas serves the same models,
 * but the content then goes to MongoDB, so a transfer grant for `voyage` does
 * not cover it: the site needs a grant naming `mongodb-atlas`.
 */
export function voyageDestinationId(baseUrl: string | undefined): 'voyage' | 'mongodb-atlas' {
  return new URL(voyageApiBase(baseUrl)).hostname === 'ai.mongodb.com' ? 'mongodb-atlas' : 'voyage';
}

/** The Voyage API base for a `VOYAGE_API_BASE_URL` value (`https://<allowed host>/v1`). */
export function voyageApiBase(value: string | undefined): string {
  const raw = value?.trim();
  if (!raw) return VOYAGE_API_BASE;
  let url: URL | undefined;
  try {
    url = new URL(raw);
  } catch {
    url = undefined;
  }
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash
    || !VOYAGE_API_HOSTS.includes(url.hostname) || (url.pathname !== '/v1' && url.pathname !== '/v1/')) {
    throw new Error(`VOYAGE_API_BASE_URL must be one of ${VOYAGE_API_HOSTS.map((h) => `https://${h}/v1`).join(', ')}`);
  }
  return `${url.origin}/v1`;
}
export const VOYAGE_DEFAULT_EMBEDDING_MODEL = 'voyage-4-lite';
/** Output sizes the Voyage 4 series accepts (`output_dimension`). */
export const VOYAGE_EMBEDDING_DIMENSIONS: readonly number[] = [256, 512, 1024, 2048];

export interface VoyageEmbeddingOptions {
  apiKey: string;
  model?: string;
  dimensions?: number;
  /** `VOYAGE_API_BASE_URL`; validated by {@link voyageApiBase}. */
  baseUrl?: string;
  /** Test hook. */
  fetchImpl?: typeof fetch;
}

export class VoyageEmbeddingProvider implements EmbeddingProvider {
  readonly dimensions: number;
  readonly model: string;
  /** Tokens reported by the last call, for usage reporting. */
  lastUsageTokens = 0;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: VoyageEmbeddingOptions) {
    const dimensions = opts.dimensions ?? 1024;
    if (!VOYAGE_EMBEDDING_DIMENSIONS.includes(dimensions)) {
      throw new Error(`EMBEDDING_MODEL_UNKNOWN: Voyage does not offer ${dimensions}-dimension output`);
    }
    this.apiKey = opts.apiKey;
    this.baseUrl = voyageApiBase(opts.baseUrl);
    this.model = opts.model ?? VOYAGE_DEFAULT_EMBEDDING_MODEL;
    this.dimensions = dimensions;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async embed(texts: string[], options: EmbedOptions = {}): Promise<number[][]> {
    if (texts.length === 0) return [];
    const res = await this.fetchImpl(`${this.baseUrl}/embeddings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify({
        input: texts,
        model: this.model,
        input_type: options.inputType ?? 'document',
        output_dimension: this.dimensions,
      }),
    });
    if (!res.ok) {
      // The body can echo the request; report the status only.
      throw new Error(`Voyage Embeddings API error ${res.status}`);
    }
    const data = (await res.json()) as {
      data?: Array<{ embedding: number[]; index: number }>;
      usage?: { total_tokens?: number };
    };
    this.lastUsageTokens = Number(data?.usage?.total_tokens) || 0;
    const vectors = Array.isArray(data?.data)
      ? [...data.data].sort((a, b) => a.index - b.index).map((d) => d.embedding)
      : undefined;
    return assertEmbeddings(vectors, texts.length, this.dimensions, `voyage:${this.model}`);
  }
}

// ---------------------------------------------------------------------------
// Echo Embedding Provider (testing / no-op)
// ---------------------------------------------------------------------------

export class EchoEmbeddingProvider implements EmbeddingProvider {
  readonly dimensions = 8;
  readonly model = 'echo';

  async embed(texts: string[]): Promise<number[][]> {
    // Return deterministic pseudo-embeddings based on text hash
    return texts.map((text) => {
      const hash = simpleHash(text);
      return Array.from({ length: this.dimensions }, (_, i) =>
        Math.sin(hash * (i + 1)) * 0.5 + 0.5,
      );
    });
  }
}

function simpleHash(str: string): number {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const chr = str.charCodeAt(i);
    hash = ((hash << 5) - hash + chr) | 0;
  }
  return hash;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/** A null provider means this deployment has embeddings disabled. */
export function createEmbeddingProvider(env: EmbeddingProviderEnv): EmbeddingProvider | null {
  const explicit = env.EMBEDDING_PROVIDER?.trim();
  if (explicit) return createExplicitEmbeddingProvider(explicit, env);
  return createLegacyEmbeddingProvider(env);
}

function parseDimensions(value: string | undefined): number | undefined {
  if (!value?.trim()) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new Error('EMBEDDING_DIMENSIONS must be a positive integer');
  return n;
}

/** `EMBEDDING_PROVIDER` set: no fallback to any other provider (ADR-016). */
function createExplicitEmbeddingProvider(name: string, env: EmbeddingProviderEnv): EmbeddingProvider | null {
  switch (name) {
    case 'none':
      return null;
    case 'voyage':
      if (!env.VOYAGE_API_KEY) throw new Error('Embedding configuration requires VOYAGE_API_KEY');
      return new VoyageEmbeddingProvider({
        apiKey: env.VOYAGE_API_KEY,
        ...(env.VOYAGE_API_BASE_URL ? { baseUrl: env.VOYAGE_API_BASE_URL } : {}),
        ...(env.EMBEDDING_MODEL ? { model: env.EMBEDDING_MODEL } : {}),
        ...(parseDimensions(env.EMBEDDING_DIMENSIONS) !== undefined
          ? { dimensions: parseDimensions(env.EMBEDDING_DIMENSIONS)! } : {}),
      });
    case 'openai':
      if (!env.OPENAI_API_KEY) throw new Error('Embedding configuration requires OPENAI_API_KEY');
      return new OpenAIEmbeddingProvider(env.OPENAI_API_KEY, env.EMBEDDING_MODEL || undefined);
    case 'workers-ai':
      if (!env.WORKERS_AI_ACCOUNT_ID || !env.WORKERS_AI_API_TOKEN) {
        throw new Error('Embedding configuration requires WORKERS_AI_ACCOUNT_ID and WORKERS_AI_API_TOKEN');
      }
      return new WorkersAIEmbeddingProvider({
        accountId: env.WORKERS_AI_ACCOUNT_ID,
        apiToken: env.WORKERS_AI_API_TOKEN,
        ...(env.EMBEDDING_MODEL ? { model: env.EMBEDDING_MODEL } : {}),
      });
    case 'echo':
      if (env.LUMIBASE_ENV === 'development' || env.LUMIBASE_ENV === 'test') return new EchoEmbeddingProvider();
      throw new Error('Echo embeddings require a development or test environment');
    default:
      throw new Error('Unsupported embedding provider configuration');
  }
}

/** Pre-ADR-016 selection from `LLM_PROVIDER`, kept for existing deployments. */
function createLegacyEmbeddingProvider(env: EmbeddingProviderEnv): EmbeddingProvider | null {
  switch (env.LLM_PROVIDER) {
    case 'openai':
      if (!env.OPENAI_API_KEY) {
        throw new Error('Embedding configuration requires OPENAI_API_KEY');
      }
      return new OpenAIEmbeddingProvider(env.OPENAI_API_KEY);

    case 'workers-ai':
      if (!env.WORKERS_AI_ACCOUNT_ID || !env.WORKERS_AI_API_TOKEN) {
        throw new Error('Embedding configuration requires WORKERS_AI_ACCOUNT_ID and WORKERS_AI_API_TOKEN');
      }
      return new WorkersAIEmbeddingProvider({
        accountId: env.WORKERS_AI_ACCOUNT_ID,
        apiToken: env.WORKERS_AI_API_TOKEN,
      });

    case 'echo':
      if (env.LUMIBASE_ENV === 'development' || env.LUMIBASE_ENV === 'test') {
        return new EchoEmbeddingProvider();
      }
      throw new Error('Echo embeddings require a development or test environment');

    case undefined:
    case 'anthropic':
    case 'claude':
    case 'gemini':
    case 'nvidia':
    case 'vertex':
      // Preserve the existing OpenAI embedding path for generation-only providers.
      return env.OPENAI_API_KEY ? new OpenAIEmbeddingProvider(env.OPENAI_API_KEY) : null;

    default:
      throw new Error('Unsupported embedding provider configuration');
  }
}

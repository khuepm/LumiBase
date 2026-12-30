import type {
  SearchProvider,
  SearchResult,
  SearchOptions,
  SearchIndexSettings,
} from '../../interfaces';

/**
 * MeiliSearch Cloud-backed SearchProvider for Cloudflare Workers.
 * Uses native fetch API (available in Workers runtime) to call MeiliSearch REST API.
 */
export class CloudflareSearchProvider implements SearchProvider {
  private host: string;
  private apiKey: string;

  constructor(host: string, apiKey: string) {
    // Search is optional: when MEILISEARCH_HOST/_API_KEY are unset the binding
    // values arrive as undefined. Tolerate that here rather than throwing in
    // the constructor — otherwise createCloudflareRuntime() crashes and every
    // request (including /health) 500s, taking down database/cache/storage
    // along with search. An empty host leaves every call to fail at fetch
    // time, which the health probe correctly reports as "unhealthy".
    const safeHost = host ?? '';
    // Strip trailing slashes without a regex: `/\/+$/` backtracks
    // polynomially on adversarial input like "http://h/////…". A linear
    // scan from the end is ReDoS-proof.
    let end = safeHost.length;
    while (end > 0 && safeHost.charCodeAt(end - 1) === 47 /* '/' */) end--;
    this.host = safeHost.slice(0, end);
    this.apiKey = apiKey ?? '';
  }

  async index(collection: string, documents: Record<string, unknown>[]): Promise<void> {
    const response = await fetch(
      `${this.host}/indexes/${encodeURIComponent(collection)}/documents`,
      {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(documents),
      },
    );

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`MeiliSearch index error (${response.status}): ${error}`);
    }
  }

  async search<T = Record<string, unknown>>(
    collection: string,
    query: string,
    options?: SearchOptions,
  ): Promise<SearchResult<T>> {
    const body: Record<string, unknown> = { q: query };

    if (options?.filter) body.filter = options.filter;
    if (options?.sort) body.sort = options.sort;
    if (options?.limit !== undefined) body.limit = options.limit;
    if (options?.offset !== undefined) body.offset = options.offset;
    if (options?.attributesToRetrieve) body.attributesToRetrieve = options.attributesToRetrieve;
    if (options?.attributesToSearchOn) body.attributesToSearchOn = options.attributesToSearchOn;
    if (options?.vector) body.vector = options.vector;
    if (options?.hybrid) body.hybrid = options.hybrid;
    if (options?.showRankingScore) body.showRankingScore = true;

    const response = await fetch(
      `${this.host}/indexes/${encodeURIComponent(collection)}/search`,
      {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(body),
      },
    );

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`MeiliSearch search error (${response.status}): ${error}`);
    }

    const result = (await response.json()) as {
      hits: T[];
      estimatedTotalHits?: number;
      processingTimeMs: number;
    };

    return {
      hits: result.hits,
      totalHits: result.estimatedTotalHits ?? 0,
      processingTimeMs: result.processingTimeMs,
    };
  }

  async delete(collection: string, documentIds: string[]): Promise<void> {
    const response = await fetch(
      `${this.host}/indexes/${encodeURIComponent(collection)}/documents/delete-batch`,
      {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(documentIds),
      },
    );

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`MeiliSearch delete error (${response.status}): ${error}`);
    }
  }

  async documentIds(collection: string, options: { offset: number; limit: number }): Promise<{ ids: string[]; total: number }> {
    const response = await fetch(
      `${this.host}/indexes/${encodeURIComponent(collection)}/documents?fields=id&offset=${options.offset}&limit=${options.limit}`,
      { method: 'GET', headers: this.headers() },
    );

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`MeiliSearch documentIds error (${response.status}): ${error}`);
    }

    const page = (await response.json()) as { results: Array<{ id: unknown }>; total: number };
    return { ids: page.results.map((doc) => String(doc.id)), total: page.total };
  }

  async getIndex(collection: string): Promise<{ numberOfDocuments: number }> {
    const response = await fetch(
      `${this.host}/indexes/${encodeURIComponent(collection)}/stats`,
      {
        method: 'GET',
        headers: this.headers(),
      },
    );

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`MeiliSearch getIndex error (${response.status}): ${error}`);
    }

    const stats = (await response.json()) as { numberOfDocuments: number };
    return { numberOfDocuments: stats.numberOfDocuments };
  }

  async configureIndex(collection: string, settings: SearchIndexSettings): Promise<void> {
    const response = await fetch(
      `${this.host}/indexes/${encodeURIComponent(collection)}/settings`,
      {
        method: 'PATCH',
        headers: this.headers(),
        body: JSON.stringify(settings),
      },
    );

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`MeiliSearch configureIndex error (${response.status}): ${error}`);
    }
  }

  private headers(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${this.apiKey}`,
    };
  }
}

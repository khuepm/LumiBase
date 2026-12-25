export interface SearchResult<T = Record<string, unknown>> {
  hits: T[];
  totalHits: number;
  processingTimeMs: number;
}

export interface SearchOptions {
  filter?: string;
  sort?: string[];
  limit?: number;
  offset?: number;
  attributesToRetrieve?: string[];
  /**
   * Match the query against these attributes only (leaf paths, e.g.
   * `_l10n.vi.title`). A name the index does not have is ignored. A parent
   * path does not cover its nested attributes.
   */
  attributesToSearchOn?: string[];
  /**
   * Query vector for semantic or hybrid search against a user-provided
   * embedder. The caller computes it (ADR-016: vectors never come from an
   * engine-side embedder that would bypass the egress policy).
   */
  vector?: number[];
  /** Hybrid ranking: which embedder, and the weight of the semantic side (0–1). */
  hybrid?: { embedder: string; semanticRatio: number };
  /** Return the engine's ranking score on each hit (`_rankingScore`). */
  showRankingScore?: boolean;
}

/**
 * Index-level settings applied to a search index. Mirrors the subset of
 * MeiliSearch settings LumiBase configures; providers map these onto their
 * backend's native settings API.
 */
export interface SearchIndexSettings {
  searchableAttributes?: string[];
  filterableAttributes?: string[];
  sortableAttributes?: string[];
  displayedAttributes?: string[];
  stopWords?: string[];
  typoTolerance?: {
    enabled?: boolean;
    minWordSizeForTypos?: { oneTypo?: number; twoTypos?: number };
  };
  /** Vector stores. Only user-provided vectors: the CMS embeds, the engine stores. */
  embedders?: Record<string, { source: 'userProvided'; dimensions: number }>;
}

export interface SearchProvider {
  index(collection: string, documents: Record<string, unknown>[]): Promise<void>;
  search<T = Record<string, unknown>>(collection: string, query: string, options?: SearchOptions): Promise<SearchResult<T>>;
  delete(collection: string, documentIds: string[]): Promise<void>;
  getIndex(collection: string): Promise<{ numberOfDocuments: number }>;
  /**
   * A page of the ids of every document in the index, and how many documents
   * it holds. Reads the engine's document listing, not a search, so it has no
   * ceiling on `offset` (Meilisearch serves at most 1000 results per query by
   * default). Optional: without it a caller cannot enumerate the index.
   */
  documentIds?(collection: string, options: { offset: number; limit: number }): Promise<{ ids: string[]; total: number }>;
  /**
   * Apply index-level settings (searchable attributes, stop words, typo
   * tolerance, …). Idempotent — safe to call on every index bootstrap.
   */
  configureIndex(collection: string, settings: SearchIndexSettings): Promise<void>;
}

/**
 * Build the physical search-index name for a tenant + collection.
 *
 * Search indexes are shared infrastructure (a single MeiliSearch instance
 * serves every site), so the tenant boundary MUST live in the index name.
 * Every index/search/delete call goes through this helper so a tenant can
 * never read or write another tenant's index.
 */
export function searchIndexName(siteId: string, collection: string): string {
  return `${siteId}__${collection}`;
}

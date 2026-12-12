import type { SearchIndexSettings, SearchOptions, SearchProvider, SearchResult } from '@lumibase/runtime';

/**
 * In-memory stand-in for the Meilisearch adapters, for retrieval tests.
 *
 * Supports exactly what the retrieval code sends: term-overlap ranking on
 * `text`, the filters `item = "…"`, `field IN […]` and `status IN […]` joined by AND, limit/offset,
 * `attributesToRetrieve` and `_rankingScore`. Anything else in a filter
 * throws, so a test cannot pass on a filter the real engine would reject.
 */
export class MemorySearch implements SearchProvider {
  readonly indexes = new Map<string, Map<string, Record<string, unknown>>>();
  readonly settings = new Map<string, SearchIndexSettings>();
  readonly calls: Array<{ op: string; index: string; options?: SearchOptions }> = [];
  failNextIndex = false;

  private docs(index: string): Map<string, Record<string, unknown>> {
    let docs = this.indexes.get(index);
    if (!docs) {
      docs = new Map();
      this.indexes.set(index, docs);
    }
    return docs;
  }

  async index(index: string, documents: Record<string, unknown>[]): Promise<void> {
    this.calls.push({ op: 'index', index });
    // Meilisearch infers the primary key from attribute names; mirror its refusal.
    for (const doc of documents) {
      const candidates = Object.keys(doc).filter((k) => /id$/i.test(k));
      if (candidates.length !== 1) throw new Error(`primary key inference failed: ${candidates.join(', ')}`);
    }
    if (this.failNextIndex) {
      this.failNextIndex = false;
      throw new Error('engine unavailable');
    }
    for (const doc of documents) this.docs(index).set(String(doc.id), structuredClone(doc));
  }

  async delete(index: string, ids: string[]): Promise<void> {
    this.calls.push({ op: 'delete', index });
    for (const id of ids) this.docs(index).delete(id);
  }

  async getIndex(index: string): Promise<{ numberOfDocuments: number }> {
    return { numberOfDocuments: this.docs(index).size };
  }

  async configureIndex(index: string, settings: SearchIndexSettings): Promise<void> {
    this.calls.push({ op: 'configure', index });
    this.settings.set(index, settings);
  }

  async search<T = Record<string, unknown>>(index: string, query: string, options: SearchOptions = {}): Promise<SearchResult<T>> {
    this.calls.push({ op: 'search', index, options });
    const predicate = parseFilter(options.filter);
    const terms = tokens(query);
    const scored: Array<{ doc: Record<string, unknown>; score: number }> = [];
    for (const doc of this.docs(index).values()) {
      if (!predicate(doc)) continue;
      if (terms.length === 0) {
        scored.push({ doc, score: 1 });
        continue;
      }
      const words = new Set(tokens(String(doc.text ?? '')));
      const overlap = terms.filter((t) => words.has(t)).length;
      if (overlap > 0) scored.push({ doc, score: overlap / terms.length });
    }
    scored.sort((a, b) => b.score - a.score || String(a.doc.id).localeCompare(String(b.doc.id)));
    const offset = options.offset ?? 0;
    const page = scored.slice(offset, offset + (options.limit ?? 20));
    const hits = page.map(({ doc, score }) => {
      const out: Record<string, unknown> = {};
      const keys = options.attributesToRetrieve ?? Object.keys(doc);
      for (const key of keys) if (key in doc) out[key] = doc[key];
      if (options.showRankingScore) out._rankingScore = score;
      return out as T;
    });
    return { hits, totalHits: scored.length, processingTimeMs: 0 };
  }
}

export function tokens(text: string): string[] {
  return text.toLowerCase().normalize('NFC').split(/[^\p{L}\p{N}]+/u).filter((t) => t.length > 1);
}

function parseFilter(filter: string | undefined): (doc: Record<string, unknown>) => boolean {
  if (!filter) return () => true;
  const parts = filter.split(' AND ').map(parseCondition);
  return (doc) => parts.every((p) => p(doc));
}

function parseCondition(condition: string): (doc: Record<string, unknown>) => boolean {
  const eq = /^item = "((?:[^"\\]|\\.)*)"$/.exec(condition);
  if (eq) {
    const value = eq[1]!.replace(/\\(.)/g, '$1');
    return (doc) => doc.item === value;
  }
  const inList = /^(field|status) IN \[(.*)\]$/.exec(condition);
  if (inList) {
    const attribute = inList[1]!;
    const values = [...inList[2]!.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!.replace(/\\(.)/g, '$1'));
    return (doc) => values.includes(String(doc[attribute]));
  }
  throw new Error(`MemorySearch: unsupported filter ${condition}`);
}

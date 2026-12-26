import { Hono } from 'hono';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { collections, fields, items, settings, sites, type Database } from '@lumibase/database';
import { EnvKeyProvider, searchIndexName, type QueueProvider, type SearchOptions, type SearchProvider } from '@lumibase/runtime';
import type { AppEnv } from '../env';
import { connectDbIntegration, hasDbIntegrationUrl } from './helpers/db-harness';
import { searchRouter } from '../routes/search';
import { itemServiceForPrincipal, itemServiceForSystem } from '../services/item-service-factory';
import type { MagicContext } from '../services/permission-dsl';
import { PermissionService, type CompiledPermission } from '../services/permission-service';
import { SchemaService } from '../services/schema-service';
import { dbCurrentItemReader, processSearchIndexJob, searchSnapshotHash, type SearchIndexJob } from '../services/content-indexing-worker';

/** Encrypted fields are not part of the search document, and search never returns them (E16 slice 1.7). */

const SITE = 'site_e16_encrypted';
const KEY = Buffer.alloc(32, 43).toString('base64');
const SECRET = 'confidential-value';

type Doc = Record<string, unknown>;

class MemorySearch implements SearchProvider {
  readonly docs = new Map<string, Map<string, Doc>>();
  readonly calls: Array<{ index: string; options: SearchOptions }> = [];
  of(index: string) {
    let docs = this.docs.get(index);
    if (!docs) this.docs.set(index, (docs = new Map()));
    return docs;
  }
  async index(index: string, documents: Doc[]) {
    for (const doc of documents) this.of(index).set(String(doc.id), structuredClone(doc));
  }
  async delete(index: string, ids: string[]) {
    for (const id of ids) this.of(index).delete(id);
  }
  async search<T = Doc>(index: string, query: string, options: SearchOptions = {}) {
    if (query) this.calls.push({ index, options });
    const hits = query ? [...this.of(index).values()] : [];
    return { hits: structuredClone(hits) as T[], totalHits: hits.length, processingTimeMs: 0 };
  }
  async getIndex(index: string) {
    return { numberOfDocuments: this.of(index).size };
  }
  async configureIndex() {}
}

describe.skipIf(!hasDbIntegrationUrl)('search and encrypted fields (real PostgreSQL)', () => {
  let db: Database;
  let search: MemorySearch;
  let collectionId: string;
  const keyProvider = new EnvKeyProvider(new Map([['v0', KEY]]), 'v0');

  const document = (id: string, collection = 'patients') => search.of(searchIndexName(SITE, collection)).get(id);
  const expectClean = (doc: Doc | undefined, title = 'ann') => {
    expect(doc).toBeDefined();
    expect(doc).toMatchObject({ title, _title: title });
    expect(JSON.stringify(doc)).not.toContain('ssn');
    expect(JSON.stringify(doc)).not.toContain(SECRET);
    expect(JSON.stringify(doc)).not.toContain('***');
  };
  const DATA = { ssn: SECRET, title: 'ann' };
  const system = (deps: Doc = { search }) =>
    itemServiceForSystem({ db, siteId: SITE, keyProvider, ...deps }, 'background-worker');

  /** Who reads: `fields` of the read grant, and whether `read_decrypted` is granted. */
  const as = (over: { fields?: readonly string[]; decrypts?: boolean }) =>
    vi.spyOn(PermissionService.prototype, 'canAccess').mockImplementation(async (collection, action) =>
      String(action) === 'read_decrypted' && !over.decrypts
        ? null
        : ({
            collection, action, rule: null, fields: [...(over.fields ?? ['*'])], presets: {}, validation: {},
            sources: [{ policyId: 'p', policyName: 'P' }],
          } as unknown as CompiledPermission));
  const READERS = [
    ['an administrator', { decrypts: true }],
    ['a reader without read_decrypted', { decrypts: false }],
    ['a reader limited to named fields', { fields: ['title', 'ssn'], decrypts: true }],
  ] as const;

  const request = async (query: string) => {
    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.env = {} as never;
      c.set('db', db as never);
      c.set('siteId', SITE);
      c.set('auth', { userId: 'reader', roles: [], raw: {} } as never);
      c.set('runtime', { search } as never);
      await next();
    });
    app.route('/search', searchRouter);
    const res = await app.request(`/search?q=x${query}`);
    return { status: res.status, body: (await res.json()) as { data: Doc[]; meta: Doc; errors?: Array<{ code: string }> } };
  };

  beforeAll(async () => {
    db = await connectDbIntegration('search-encrypted-fields');
  });
  beforeEach(async () => {
    search = new MemorySearch();
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.insert(sites).values({
      organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id: SITE, name: SITE,
    });
    await db.insert(settings).values({
      siteId: SITE,
      key: 'locales',
      value: { version: 1, languages: [{ code: 'en', name: 'en', direction: 'ltr', enabled: true, fallback: [] }], supported: ['en'] },
    });
    const [patients] = await db.insert(collections).values({ siteId: SITE, name: 'patients' }).returning();
    collectionId = patients!.id;
    await db.insert(fields).values([
      { siteId: SITE, collectionId, name: 'ssn', type: 'string', interface: 'input', encrypted: true },
      { siteId: SITE, collectionId, name: 'title', type: 'string', interface: 'input' },
    ]);
  });
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => {
    if (db) await db.delete(sites).where(eq(sites.id, SITE)).catch(() => undefined);
  });

  it('is left out of the document whoever writes the item, and on a reindex', async () => {
    const written = ((await system().create('patients', { data: DATA })) as { id: string }).id;
    expectClean(document(written));
    await system().patch('patients', written, { data: { title: 'eve' } });
    expectClean(document(written), 'eve');

    for (const decrypts of [true, false]) {
      as({ decrypts });
      const principal = itemServiceForPrincipal({ db, siteId: SITE, search, keyProvider }, {
        userId: null, siteId: SITE, roleId: null, user: null, ip: null, headers: {}, apiKey: null,
      } as unknown as MagicContext);
      const own = (await principal.create('patients', { data: DATA })) as { id: string };
      expectClean(document(own.id));
      vi.restoreAllMocks();
    }

    search.docs.clear();
    await system().reindexSearch('patients');
    expectClean(document(written), 'eve');
  });

  it('is left out of the documents of a bulk write', async () => {
    await system().bulk('patients', 'create', [{ ...DATA }, { ...DATA }]);
    const docs = [...search.of(searchIndexName(SITE, 'patients')).values()];
    expect(docs).toHaveLength(2);
    docs.forEach((doc) => expectClean(doc));
  });

  it('a reindex goes past an item whose key was destroyed', async () => {
    await db.insert(settings).values({ siteId: SITE, key: 'encryption.envelope', value: { enabled: true } });
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push(((await system().create('patients', { data: DATA })) as { id: string }).id);
    await db.update(items).set({ dekWrapped: null }).where(and(eq(items.siteId, SITE), eq(items.id, ids.sort()[0]!)));
    search.docs.clear();
    expect(await system().reindexSearch('patients')).toMatchObject({ indexed: 3, nextCursor: null });
    ids.forEach((id) => expectClean(document(id)));
  });

  it('is left out of an index job, and taken out of a job queued with it', async () => {
    const jobs: SearchIndexJob[] = [];
    const queue = {
      enqueue: async (_queue: string, name: string, data: SearchIndexJob) => {
        if (name === 'search:index') jobs.push(data);
        return 'job';
      },
    } as unknown as QueueProvider;
    const { id } = (await system({ queue }).create('patients', { data: DATA })) as { id: string };
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.data).toEqual({ title: 'ann' });

    const queuedBefore: SearchIndexJob = {
      ...jobs[0]!,
      data: DATA,
      l10n: { defaultLanguage: 'en', languages: [{ code: 'en', chain: ['en'] }], fields: ['ssn'], blocks: [], templates: {}, plain: ['ssn', 'title'] },
    };
    await processSearchIndexJob(search, queuedBefore, new Set(), dbCurrentItemReader(db));
    expectClean(document(id));
  });

  it('is taken out of a job queued before an item lost its key', async () => {
    await db.insert(settings).values({ siteId: SITE, key: 'encryption.envelope', value: { enabled: true } });
    const { id } = (await system().create('patients', { data: DATA })) as { id: string };
    const [row] = await db.select().from(items).where(and(eq(items.siteId, SITE), eq(items.id, id)));
    // As earlier versions queued it: the value in `data`, no `envelope` marker.
    const job: SearchIndexJob = { siteId: SITE, collection: 'patients', id, data: DATA, dataHash: await searchSnapshotHash(row!.data) };
    await system().cryptoShred('patients', id);
    expect(document(id)).toBeUndefined();
    await processSearchIndexJob(search, job, new Set(), dbCurrentItemReader(db));
    expectClean(document(id));
  });

  it('is left out of search in a language', async () => {
    const [notes] = await db.insert(collections).values({ siteId: SITE, name: 'notes' }).returning();
    await db.insert(fields).values([
      { siteId: SITE, collectionId: notes!.id, name: 'ssn', type: 'string', interface: 'input', encrypted: true },
      { siteId: SITE, collectionId: notes!.id, name: 'title', type: 'string', interface: 'input', translatable: true },
    ]);
    const { id } = (await system().create('notes', { data: { ssn: SECRET, title: { en: 'ann' } } })) as { id: string };
    const doc = document(id, 'notes');
    expect(doc).toMatchObject({ _title: 'ann', _l10n: { en: { title: 'ann' } }, _flat: {} });
    expect(JSON.stringify(doc)).not.toMatch(/ssn|confidential/);
    as({ decrypts: true });
    const { body } = await request('&collection=notes&locale=en');
    expect(search.calls.at(-1)!.options.attributesToSearchOn).toEqual(['_l10n.en.title']);
    expect(body.data).toMatchObject([{ id, title: 'ann', _title: 'ann' }]);
  });

  describe('a document indexed with the value', () => {
    const indexed = async () => {
      const { id } = (await system().create('patients', { data: DATA })) as { id: string };
      await search.index(searchIndexName(SITE, 'patients'), [{ id, ...DATA, _collection: 'patients', _title: SECRET }]);
      return id;
    };
    it.each(READERS)('is returned without it to %s', async (_who, over) => {
      const id = await indexed();
      as(over);
      for (const scope of ['&collection=patients', '']) {
        const { status, body } = await request(scope);
        expect(status).toBe(200);
        expect(body.data).toEqual([{ id, title: 'ann', _collection: 'patients', _title: 'ann' }]);
        expect(body.meta.totalHits).toBe(1);
      }
    });

    it.each(READERS)('cannot be filtered or sorted on by %s', async (_who, over) => {
      await indexed();
      as(over);
      for (const clause of [`filter=${encodeURIComponent('ssn = "x"')}`, 'sort=ssn:asc', `filter=${encodeURIComponent('_flat.ssn = "x"')}`]) {
        const { status, body } = await request(`&collection=patients&${clause}`);
        expect(status).toBe(403);
        expect(body.errors![0]!.code).toBe('FIELD_FORBIDDEN');
        expect((await request(`&${clause}`)).body).toMatchObject({ data: [], meta: { collections: [] } });
      }
      expect(search.calls).toHaveLength(0);
    });
  });

  it('an item is not indexed while the schema of its collection is unavailable', async () => {
    const { id } = (await system().create('patients', { data: DATA })) as { id: string };
    search.docs.clear();
    // There when the call starts, gone when the item is indexed.
    const compiled = await new SchemaService({ db, siteId: SITE }).getCompiled('patients');
    vi.spyOn(SchemaService.prototype, 'getCompiled').mockResolvedValue(null).mockResolvedValueOnce(compiled);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await system().reindexSearch('patients')).toMatchObject({ indexed: 0, failed: 1 });
    expect(document(id)).toBeUndefined();
  });

  it('a collection without encrypted fields keeps its documents and hits', async () => {
    const [posts] = await db.insert(collections).values({ siteId: SITE, name: 'posts' }).returning();
    await db.insert(fields).values([
      { siteId: SITE, collectionId: posts!.id, name: 'ssn', type: 'string', interface: 'input' },
      { siteId: SITE, collectionId: posts!.id, name: 'title', type: 'string', interface: 'input' },
    ]);
    const { id } = (await system().create('posts', { data: DATA })) as { id: string };
    expect(document(id, 'posts')).toMatchObject({ ...DATA, _title: 'ann' });
    as({ decrypts: true });
    const { body } = await request('&collection=posts&sort=ssn:asc');
    expect(body.data).toMatchObject([{ id, ...DATA, _title: 'ann' }]);
  });
});

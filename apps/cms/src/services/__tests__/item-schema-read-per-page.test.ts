import { describe, expect, it } from 'vitest';
import { ItemService, type ItemRow } from '../item-service';
import { CryptoService } from '../crypto-service';
import type { LocaleRead } from '../locale-resolution';

/**
 * Reading a page of items must read the collection's compiled schema a fixed
 * number of times, not once per row: `getCompiled` is a cache round trip, so a
 * per-row read turns a 200-item page into hundreds of them.
 */

const ENCRYPTION_KEY = 'v8/w2R+g2g/v8/w2R+g2g/v8/w2R+g2g/v8/w2R+g2g=';
const SITE_ID = 'site-1';

const FIELDS = [
  { name: 'title', type: 'string', translatable: true },
  { name: 'secret', type: 'string', encrypted: true },
  { name: 'author_id', type: 'string' },
];

const baseRow: ItemRow = {
  id: 'item-1',
  siteId: SITE_ID,
  collectionId: 'collection-posts',
  status: 'published',
  data: {},
  sort: 1,
  userCreated: 'user-1',
  userUpdated: 'user-2',
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-02T00:00:00.000Z'),
  deletedAt: null,
};

async function encryptedRows(collection: string, count: number): Promise<ItemRow[]> {
  const crypto = CryptoService.fromKey(ENCRYPTION_KEY);
  const rows: ItemRow[] = [];
  for (let i = 0; i < count; i += 1) {
    const id = `${collection}-${i}`;
    rows.push({
      ...baseRow,
      id,
      collectionId: `collection-${collection}`,
      data: {
        title: { en: `Title ${i}`, vi: `Tiêu đề ${i}` },
        secret: await crypto.encrypt(`secret-${i}`, { siteId: SITE_ID, collection, field: 'secret', recordId: id }),
        author_id: 'authors-0',
      },
    });
  }
  return rows;
}

/** A query builder that resolves the next queued result wherever the chain ends. */
function makeQueuedDb(results: unknown[][]) {
  return {
    select() {
      const chain = {
        from: () => chain,
        where: () => chain,
        orderBy: () => chain,
        limit: () => chain,
        offset: () => chain,
        then: (resolve: (rows: unknown[]) => unknown, reject?: (err: unknown) => unknown) =>
          Promise.resolve(results.shift() ?? []).then(resolve, reject),
      };
      return chain;
    },
  };
}

interface Internals {
  list: ItemService['list'];
  expandRelationFields: (
    collectionName: string,
    rows: ItemRow[],
    fields: string[],
    deep?: undefined,
    read?: LocaleRead | null,
  ) => Promise<ItemRow[]>;
  resolveCollection: (name: string) => Promise<Record<string, unknown>>;
  perm: () => Promise<{ fields: string[] }>;
  schemaService: { getCompiled: (name: string) => Promise<{ id: string; name: string; fields: typeof FIELDS }> };
}

function makeService(results: unknown[][]) {
  const service = new ItemService({
    db: makeQueuedDb(results) as never,
    siteId: SITE_ID,
    encryptionKey: ENCRYPTION_KEY,
  }) as unknown as Internals;
  const schemaReads: string[] = [];
  service.resolveCollection = async (name) => ({ id: `collection-${name}`, name, meta: null, fieldTypes: new Map() });
  // `read_decrypted` is granted, so encrypted fields come back in clear.
  service.perm = async () => ({ fields: ['*'] });
  service.schemaService = {
    getCompiled: async (name) => {
      schemaReads.push(name);
      return { id: `collection-${name}`, name, fields: FIELDS };
    },
  };
  return { service, schemaReads };
}

const viRead = (): LocaleRead => ({ locale: 'vi', chain: ['vi', 'en'], fallbacks: new Map() });

describe('ItemService schema reads per page', () => {
  it('list() decrypts every row with a schema read count independent of the page size', async () => {
    const counts: number[] = [];
    for (const size of [2, 8]) {
      const rows = await encryptedRows('posts', size);
      const { service, schemaReads } = makeService([rows]);

      const result = await service.list('posts', { withTotal: false });

      expect(result.data).toHaveLength(size);
      expect((result.data as ItemRow[]).map((r) => r.data?.secret)).toEqual(rows.map((_, i) => `secret-${i}`));
      counts.push(schemaReads.length);
    }
    expect(counts[1]).toBe(counts[0]);
  });

  it('related rows are decrypted and flattened with a schema read count independent of their number', async () => {
    const relation = {
      siteId: SITE_ID,
      manyCollection: 'comments',
      manyField: 'author_id',
      oneCollection: 'posts',
      type: 'o2m',
      aliasField: null,
    };
    const counts: number[] = [];
    for (const size of [2, 8]) {
      const related = await encryptedRows('comments', size);
      const { service, schemaReads } = makeService([[relation], related]);
      const parent: ItemRow = { ...baseRow, id: 'authors-0', data: {} };

      const [expanded] = await service.expandRelationFields('posts', [parent], ['comments.*'], undefined, viRead());

      const children = expanded!.data!.comments as Array<Record<string, unknown>>;
      expect(children).toHaveLength(size);
      // Every related row is both decrypted and read in the requested language.
      expect(children.map((c) => c.secret)).toEqual(related.map((_, i) => `secret-${i}`));
      expect(children.map((c) => c.title)).toEqual(related.map((_, i) => `Tiêu đề ${i}`));
      counts.push(schemaReads.length);
    }
    expect(counts[1]).toBe(counts[0]);
  });

  it('processCrypto still reads the schema itself when the caller passes none', async () => {
    const [row] = await encryptedRows('posts', 1);
    const { service, schemaReads } = makeService([]);
    const processCrypto = (service as unknown as {
      processCrypto: (c: string, d: unknown, m: 'decrypt', id: string, internal: boolean) => Promise<Record<string, unknown>>;
    }).processCrypto.bind(service);

    const out = await processCrypto('posts', row!.data, 'decrypt', row!.id, true);

    expect(out.secret).toBe('secret-0');
    expect(schemaReads).toEqual(['posts']);
  });
});

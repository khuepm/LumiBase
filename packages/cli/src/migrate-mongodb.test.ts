import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  buildMigrationPlan,
  MongoExportError,
  parseMongoExport,
  transformContext,
  transformEntry,
  type SourceExport,
  type SourceField,
} from '@lumibase/contracts/migrate';
import { migrateCommand } from './commands/migrate';
import { loadMongoSource, parseFieldKinds, readMongoDatabase, readMongoExportDir, redactMongoUri } from './commands/migrate-mongodb';
import { CliError } from './errors';
import { parseArgs } from './utils/args';

/** MongoDB source for `lumibase migrate` — adapter (contracts) and CLI. */

const DIR = resolve(__dirname, '../test/fixtures/mongodb-payload');
const collections = () => readMongoExportDir(DIR);

const field = (src: SourceExport, ct: string, id: string): SourceField | undefined =>
  src.contentTypes.find((c) => c.id === ct)?.fields.find((f) => f.id === id);

describe('parseMongoExport — Payload-like export', () => {
  const src = parseMongoExport({ collections: collections() }, { assetBaseUrl: 'https://cms.example.com/' });

  it('skips housekeeping collections and turns upload collections into assets', () => {
    expect(src.source).toBe('mongodb');
    expect(src.contentTypes.map((c) => c.id)).toEqual(['authors', 'posts', 'users']);
    expect(src.warnings.some((w) => w.includes('_posts_versions, payload-preferences'))).toBe(true);
    expect(src.locales).toEqual([{ code: 'en', default: true }]);
  });

  it('infers scalar kinds, required and display field', () => {
    const k = (id: string) => field(src, 'posts', id)?.kind;
    expect(k('title')).toBe('shortText');
    expect(k('excerpt')).toBe('longText'); // newline
    expect(k('views')).toBe('integer');
    expect(k('rating')).toBe('number'); // 4.5 alongside ints
    expect(k('featured')).toBe('boolean');
    expect(k('publishedAt')).toBe('date');
    expect(k('location')).toBe('location');
    expect(k('tags')).toBe('shortTextList');
    expect(field(src, 'posts', 'title')?.required).toBe(true);
    expect(field(src, 'posts', 'heroImage')?.required).toBe(false);
    expect(src.contentTypes.find((c) => c.id === 'posts')?.displayField).toBe('title');
    // Internal and status fields are not content.
    for (const skipped of ['_id', '__v', '_status']) expect(field(src, 'posts', skipped)).toBeUndefined();
  });

  it('keeps int and double apart in canonical Extended JSON', () => {
    expect(field(src, 'authors', 'age')?.kind).toBe('integer');
    expect(field(src, 'authors', 'score')?.kind).toBe('number'); // $numberDouble "1.0"
    expect(field(src, 'authors', 'followers')?.kind).toBe('number'); // beyond int32
    expect(field(src, 'authors', 'joinedAt')?.kind).toBe('date');
    expect(src.warnings.some((w) => w.startsWith('authors.followers holds 64-bit integers'))).toBe(true);
  });

  it('resolves ObjectId references to entry and asset links', () => {
    expect(field(src, 'posts', 'author')).toMatchObject({ kind: 'entryLink', linkContentTypes: ['authors'] });
    expect(field(src, 'posts', 'coAuthors')).toMatchObject({ kind: 'entryLinks', linkContentTypes: ['authors'] });
    expect(field(src, 'posts', 'related')).toMatchObject({ kind: 'entryLinks', linkContentTypes: ['posts'] });
    expect(field(src, 'posts', 'heroImage')?.kind).toBe('assetLink');
    expect(field(src, 'posts', 'gallery')?.kind).toBe('assetLinks');
    expect(src.warnings.some((w) => w.startsWith('posts.author') && w.includes('has 1 reference(s) that match no migrated document'))).toBe(true);
  });

  it('stores rich text, nested objects and mixed types as object with a warning', () => {
    expect(field(src, 'posts', 'body')?.kind).toBe('object');
    expect(field(src, 'posts', 'meta')?.kind).toBe('object');
    expect(field(src, 'posts', 'extra')?.kind).toBe('object');
    expect(src.warnings).toContain('posts.body is Lexical rich text, which is not converted; stored as JSON. Convert it after the import.');
    expect(src.warnings).toContain('posts.meta is a nested object; stored as JSON.');
    expect(src.warnings).toContain('posts.extra has mixed types (int, string); stored as JSON.');
    const p1 = src.entries.find((e) => e.id === '65a000000000000000000001')!;
    expect((p1.fields.body!.en as { root: { type: string } }).root.type).toBe('root');
  });

  it('derives status from _status or a status field, else published', () => {
    const status = (id: string) => src.entries.find((e) => e.id === id)?.status;
    expect(status('65a000000000000000000001')).toBe('published');
    expect(status('65a000000000000000000002')).toBe('draft');
    expect(status('65a000000000000000000003')).toBe('published');
    expect(status('65a0000000000000000000a2')).toBe('archived');
    expect(field(src, 'authors', 'status')).toBeUndefined();
  });

  it('never migrates credential fields', () => {
    expect(src.contentTypes.find((c) => c.id === 'users')?.fields.map((f) => f.id)).toEqual(['email']);
    expect(src.warnings).toContain('users: credential field(s) hash, loginAttempts, salt are never migrated.');
  });

  it('builds assets, resolving relative URLs against the base', () => {
    expect(src.assets).toHaveLength(2);
    const hero = src.assets.find((a) => a.id === '65a0000000000000000000f1')!;
    expect(hero.title).toEqual({ en: 'Hero image' });
    expect(hero.file.en).toEqual({
      url: 'https://cms.example.com/api/media/file/hero.jpg',
      fileName: 'hero.jpg',
      contentType: 'image/jpeg',
      size: 1234,
      width: 800,
      height: 600,
    });
  });

  it('warns about relative upload URLs without a base', () => {
    const bare = parseMongoExport({ collections: collections() });
    expect(bare.assets.find((a) => a.id === '65a0000000000000000000f1')?.file).toEqual({});
    expect(bare.warnings.some((w) => w.startsWith('media: 1 upload(s) have no absolute URL'))).toBe(true);
  });

  it('transforms into LumiBase items with links, files and typed values', () => {
    const plan = buildMigrationPlan(src, []);
    const posts = plan.collections.find((c) => c.source === 'posts')!;
    expect(posts.fields.find((f) => f.source === 'author')).toMatchObject({ storage: 'link', options: { collection: 'authors' } });
    const ctx = transformContext(src, plan, new Map([['65a0000000000000000000f1', 'key/hero.jpg']]));
    const out = transformEntry(src.entries.find((e) => e.id === '65a000000000000000000001')!, ctx)!;
    expect(out.item.data).toMatchObject({
      title: 'Hello Mongo',
      author: '65a0000000000000000000a1',
      co_authors: ['65a0000000000000000000a2'],
      related: ['65a000000000000000000002'],
      hero_image: 'key/hero.jpg',
      gallery: ['key/hero.jpg'],
      views: 10,
      published_at: '2024-01-02T03:04:05.000Z',
      location: { type: 'Point', coordinates: [105.85, 21.03] },
      tags: ['news', 'tech'],
    });
    const orphan = transformEntry(src.entries.find((e) => e.id === '65a000000000000000000003')!, ctx)!;
    expect(orphan.item.data.author).toBeNull();
  });
});

describe('parseMongoExport — options', () => {
  it('applies include, exclude, overrides and the sample cap', () => {
    const src = parseMongoExport(
      { collections: collections() },
      {
        include: ['posts', 'authors', 'nope'],
        exclude: ['authors'],
        fieldKinds: { 'posts.title': 'longText', 'posts.body': 'richText', 'posts.ghost': 'object' },
        sampleSize: 1,
        locale: 'vi',
      },
    );
    expect(src.contentTypes.map((c) => c.id)).toEqual(['posts']);
    expect(field(src, 'posts', 'title')?.kind).toBe('longText');
    expect(field(src, 'posts', 'body')?.kind).toBe('object');
    expect(src.warnings).toContain('Collection nope was requested but is not in the export.');
    expect(src.warnings).toContain('posts.body: richText cannot be inferred from MongoDB values; override ignored.');
    expect(src.warnings).toContain('Override posts.ghost names a field that is not in posts; ignored.');
    expect(src.warnings).toContain('posts: schema inferred from the first 1 of 3 documents.');
    // Authors are excluded, so the reference cannot resolve: kept as hex ids.
    expect(field(src, 'posts', 'author')?.kind).toBe('shortText');
    expect(src.entries[0]!.fields.author).toEqual({ vi: '65a0000000000000000000a1' });
    // Every document is imported, not only the sample.
    expect(src.entries).toHaveLength(3);
  });

  it('rejects input that is not { collections }', () => {
    expect(() => parseMongoExport([])).toThrow(MongoExportError);
    expect(() => parseMongoExport({ collections: { posts: {} } })).toThrow(MongoExportError);
  });
});

describe('migrate mongodb CLI helpers', () => {
  it('redacts connection strings', () => {
    const msg = redactMongoUri('connect to mongodb+srv://bob:s3cret@db.example.net/cms?x=1 failed');
    expect(msg).not.toContain('s3cret');
    expect(msg).not.toContain('bob');
  });

  it('parses --field-kind', () => {
    expect(parseFieldKinds('posts.a=longText, authors.b=object')).toEqual({ 'posts.a': 'longText', 'authors.b': 'object' });
    expect(() => parseFieldKinds('posts=longText')).toThrow(CliError);
    expect(() => parseFieldKinds('posts.a=richText')).toThrow(CliError);
  });

  it('refuses a connection string as a flag', async () => {
    const args = parseArgs(['migrate', 'mongodb', '--uri', 'mongodb://u:p@h/db']);
    await expect(loadMongoSource(args, { cwd: DIR, env: {} })).rejects.toThrow(/not accepted/);
  });

  it('asks for --dir or MONGODB_URI', async () => {
    await expect(loadMongoSource(parseArgs(['migrate', 'mongodb']), { cwd: DIR, env: {} })).rejects.toThrow(/MONGODB_URI/);
  });
});

describe('lumibase migrate mongodb --dir (dry run)', () => {
  it('prints the plan and writes nothing', async () => {
    const requests: string[] = [];
    const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
      requests.push(`${init?.method ?? 'GET'} ${String(input)}`);
      return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const out: string[] = [];
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      out.push(String(chunk));
      return true;
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const code = await migrateCommand(
        parseArgs(['migrate', 'mongodb', '--dir', '.', '--json', '--asset-base-url', 'https://cms.example.com']),
        { cwd: DIR, env: { LUMIBASE_URL: 'https://cms.test', LUMIBASE_SITE_ID: 's1', LUMIBASE_TOKEN: 't' }, fetcher },
      );
      expect(code).toBe(0);
    } finally {
      write.mockRestore();
      logSpy.mockRestore();
    }
    const plan = JSON.parse(out.join('')) as { source: string; sourceId: string; counts: Record<string, number>; collections: Array<{ name: string }> };
    expect(plan.source).toBe('mongodb');
    expect(plan.sourceId).toBe(DIR);
    expect(plan.counts).toMatchObject({ contentTypes: 3, entries: 6, assets: 2 });
    expect(plan.collections.map((c) => c.name)).toEqual(['authors', 'posts', 'users']);
    expect(requests.every((r) => r.startsWith('GET '))).toBe(true);
  });
});

/**
 * Live MongoDB: runs only when MONGODB_URI is set, e.g.
 * `docker run -d --name mig-mongo -p 27018:27017 mongo:8` then
 * `MONGODB_URI=mongodb://127.0.0.1:27018 pnpm -F lumibase test`.
 */
const LIVE_URI = process.env.MONGODB_URI;
describe.skipIf(!LIVE_URI)('readMongoDatabase (live MongoDB)', () => {
  const db = `lumibase_migrate_test_${process.pid}`;
  beforeAll(async () => {
    const { MongoClient, ObjectId, Double, Int32 } = await import('mongodb');
    const client = new MongoClient(LIVE_URI!);
    await client.connect();
    const author = new ObjectId();
    const media = new ObjectId();
    await client.db(db).collection('authors').insertOne({ _id: author, name: 'Lan', age: new Int32(30), score: new Double(1) });
    await client.db(db).collection('media').insertOne({ _id: media, filename: 'a.png', mimeType: 'image/png', url: 'https://x.test/a.png' });
    await client.db(db).collection('posts').insertMany([
      { title: 'One', _status: 'published', author, cover: media, publishedAt: new Date('2024-05-01T00:00:00Z') },
      { title: 'Two', _status: 'draft', author, publishedAt: new Date('2024-06-01T00:00:00Z') },
    ]);
    await client.close();
  });
  afterAll(async () => {
    const { MongoClient } = await import('mongodb');
    const client = new MongoClient(LIVE_URI!);
    await client.connect();
    await client.db(db).dropDatabase();
    await client.close();
  });

  it('reads canonical Extended JSON that the adapter infers correctly', async () => {
    const read = await readMongoDatabase({ uri: LIVE_URI!, db, batchSize: 1 });
    expect(Object.keys(read.collections).sort()).toEqual(['authors', 'media', 'posts']);
    const src = parseMongoExport(read, { sourceId: read.db });
    expect(field(src, 'authors', 'age')?.kind).toBe('integer');
    expect(field(src, 'authors', 'score')?.kind).toBe('number');
    expect(field(src, 'posts', 'author')).toMatchObject({ kind: 'entryLink', linkContentTypes: ['authors'] });
    expect(field(src, 'posts', 'cover')?.kind).toBe('assetLink');
    expect(field(src, 'posts', 'publishedAt')?.kind).toBe('date');
    expect(src.entries.filter((e) => e.contentType === 'posts').map((e) => e.status).sort()).toEqual(['draft', 'published']);
    expect(src.assets).toHaveLength(1);
  });
});

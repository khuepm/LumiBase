import { describe, it, expect, vi, beforeEach } from 'vitest';

// ─── Mock ioredis ───────────────────────────────────────────────────────────

const mockRedis = {
  status: 'ready',
  connect: vi.fn(),
  get: vi.fn(),
  set: vi.fn(),
  setex: vi.fn(),
  del: vi.fn(),
  sadd: vi.fn(),
  smembers: vi.fn(),
  expire: vi.fn(),
  quit: vi.fn(),
  pipeline: vi.fn(),
  multi: vi.fn(),
  zrange: vi.fn(),
  eval: vi.fn(),
};

function mockMulti(results: Array<[Error | null, unknown]> = []) {
  const chain = {
    zadd: vi.fn().mockReturnThis(),
    zremrangebyrank: vi.fn().mockReturnThis(),
    expire: vi.fn().mockReturnThis(),
    zrange: vi.fn().mockReturnThis(),
    del: vi.fn().mockReturnThis(),
    exec: vi.fn().mockResolvedValue(results),
  };
  mockRedis.multi.mockReturnValue(chain);
  return chain;
}

function mockPipeline() {
  const chain = {
    set: vi.fn().mockReturnThis(),
    setex: vi.fn().mockReturnThis(),
    sadd: vi.fn().mockReturnThis(),
    expire: vi.fn().mockReturnThis(),
    exec: vi.fn().mockResolvedValue([]),
  };
  mockRedis.pipeline.mockReturnValue(chain);
  return chain;
}

// Use `function` (not arrow) for classes instantiated with `new`: vitest 4
// invokes the mock implementation as a constructor, and arrow functions are
// not constructable ("... is not a constructor").
vi.mock('ioredis', () => ({
  default: vi.fn(function () {
    return mockRedis;
  }),
}));

// ─── Mock @aws-sdk/client-s3 ────────────────────────────────────────────────

const mockS3Send = vi.fn();

vi.mock('@aws-sdk/client-s3', () => ({
  S3Client: vi.fn(function () {
    return { send: mockS3Send };
  }),
  PutObjectCommand: vi.fn(function (input: unknown) {
    return { _type: 'PutObject', input };
  }),
  GetObjectCommand: vi.fn(function (input: unknown) {
    return { _type: 'GetObject', input };
  }),
  DeleteObjectCommand: vi.fn(function (input: unknown) {
    return { _type: 'DeleteObject', input };
  }),
  ListObjectsV2Command: vi.fn(function (input: unknown) {
    return { _type: 'ListObjectsV2', input };
  }),
  CreateMultipartUploadCommand: vi.fn(function (input: unknown) {
    return { _type: 'CreateMultipartUpload', input };
  }),
  UploadPartCommand: vi.fn(function (input: unknown) {
    return { _type: 'UploadPart', input };
  }),
  CompleteMultipartUploadCommand: vi.fn(function (input: unknown) {
    return { _type: 'CompleteMultipartUpload', input };
  }),
  AbortMultipartUploadCommand: vi.fn(function (input: unknown) {
    return { _type: 'AbortMultipartUpload', input };
  }),
}));

// ─── Mock meilisearch ───────────────────────────────────────────────────────

const mockIndex = {
  addDocuments: vi.fn(),
  search: vi.fn(),
  deleteDocuments: vi.fn(),
  getStats: vi.fn(),
  getDocuments: vi.fn(),
};

const mockMeiliClient = {
  index: vi.fn(() => mockIndex),
};

// meilisearch >=0.50 renamed the client export to `Meilisearch` (lowercase s).
vi.mock('meilisearch', () => ({
  Meilisearch: vi.fn(function () {
    return mockMeiliClient;
  }),
}));

// ─── Import adapters after mocks ────────────────────────────────────────────

import { RedisCacheProvider } from '../adapters/docker/cache';
import { S3StorageProvider, s3StorageConfigFromEnv } from '../adapters/docker/storage';
import { S3Client } from '@aws-sdk/client-s3';
import { MeiliSearchProvider } from '../adapters/docker/search';

// ═══════════════════════════════════════════════════════════════════════════════
// Redis Cache Provider Tests
// ═══════════════════════════════════════════════════════════════════════════════

describe('RedisCacheProvider', () => {
  let provider: RedisCacheProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    mockRedis.status = 'ready';
    provider = new RedisCacheProvider('redis://localhost:6379');
  });

  describe('get', () => {
    it('should return parsed JSON value when key exists', async () => {
      mockRedis.get.mockResolvedValue(JSON.stringify({ name: 'test' }));

      const result = await provider.get<{ name: string }>('my-key');

      expect(mockRedis.get).toHaveBeenCalledWith('my-key');
      expect(result).toEqual({ name: 'test' });
    });

    it('should return null when key does not exist', async () => {
      mockRedis.get.mockResolvedValue(null);

      const result = await provider.get('nonexistent');

      expect(mockRedis.get).toHaveBeenCalledWith('nonexistent');
      expect(result).toBeNull();
    });

    it('getEntry distinguishes miss, negative, and hit', async () => {
      mockRedis.get.mockResolvedValueOnce(null);
      expect(await provider.getEntry('a')).toEqual({ state: 'miss' });

      mockRedis.get.mockResolvedValueOnce(JSON.stringify({ __lumi: 'neg', v: 1 }));
      expect(await provider.getEntry('b')).toEqual({ state: 'negative' });

      mockRedis.get.mockResolvedValueOnce(JSON.stringify({ ok: true }));
      expect(await provider.getEntry<{ ok: boolean }>('c')).toEqual({
        state: 'hit',
        value: { ok: true },
      });
    });

    it('getEntry reports unavailable when Redis throws', async () => {
      mockRedis.get.mockRejectedValueOnce(new Error('down'));
      expect(await provider.getEntry('x')).toEqual({ state: 'unavailable' });
    });

    it('setNegative writes the envelope sentinel', async () => {
      const pipe = mockPipeline();
      await provider.setNegative('neg-key', { ttl: 30 });
      expect(pipe.setex).toHaveBeenCalledWith(
        'neg-key',
        30,
        JSON.stringify({ __lumi: 'neg', v: 1 }),
      );
    });

    it('should handle string values stored as JSON', async () => {
      mockRedis.get.mockResolvedValue(JSON.stringify('hello'));

      const result = await provider.get<string>('str-key');

      expect(result).toBe('hello');
    });

    it('returns a plain (non-JSON) string as stored', async () => {
      // `set` takes a string; site ids, tokens and lock markers are stored bare.
      mockRedis.get.mockResolvedValue('__default__');

      expect(await provider.get<string>('site-exists:__default__')).toBe('__default__');
      mockRedis.get.mockResolvedValue('locked');
      expect(await provider.getEntry<string>('lock')).toEqual({ state: 'hit', value: 'locked' });
    });

    it('should handle numeric values stored as JSON', async () => {
      mockRedis.get.mockResolvedValue(JSON.stringify(42));

      const result = await provider.get<number>('num-key');

      expect(result).toBe(42);
    });

    it('should handle array values stored as JSON', async () => {
      mockRedis.get.mockResolvedValue(JSON.stringify([1, 2, 3]));

      const result = await provider.get<number[]>('arr-key');

      expect(result).toEqual([1, 2, 3]);
    });

    it('should connect lazy Redis clients before reading', async () => {
      mockRedis.status = 'wait';
      mockRedis.connect.mockResolvedValue(undefined);
      mockRedis.get.mockResolvedValue(JSON.stringify('ready'));

      const result = await provider.get<string>('lazy-key');

      expect(mockRedis.connect).toHaveBeenCalled();
      expect(mockRedis.get).toHaveBeenCalledWith('lazy-key');
      expect(result).toBe('ready');
    });
  });

  describe('set', () => {
    it('should set value without TTL using set command', async () => {
      const pipe = mockPipeline();

      await provider.set('key1', 'value1');

      expect(pipe.set).toHaveBeenCalledWith('key1', 'value1');
      expect(pipe.setex).not.toHaveBeenCalled();
      expect(pipe.exec).toHaveBeenCalled();
    });

    it('should set value with TTL using setex command', async () => {
      const pipe = mockPipeline();

      await provider.set('key2', 'value2', { ttl: 60 });

      expect(pipe.setex).toHaveBeenCalledWith('key2', 60, 'value2');
      expect(pipe.set).not.toHaveBeenCalled();
      expect(pipe.exec).toHaveBeenCalled();
    });

    it('should use set when options object has no ttl', async () => {
      const pipe = mockPipeline();

      await provider.set('key3', 'value3', {});

      expect(pipe.set).toHaveBeenCalledWith('key3', 'value3');
      expect(pipe.setex).not.toHaveBeenCalled();
    });

    it('should use set when ttl is 0 (falsy)', async () => {
      const pipe = mockPipeline();

      await provider.set('key4', 'value4', { ttl: 0 });

      expect(pipe.set).toHaveBeenCalledWith('key4', 'value4');
      expect(pipe.setex).not.toHaveBeenCalled();
    });

    it('indexes tags via SADD on the tag set', async () => {
      const pipe = mockPipeline();

      await provider.set('entry', 'payload', { ttl: 120, tags: ['items:site-a:posts'] });

      expect(pipe.setex).toHaveBeenCalledWith('entry', 120, 'payload');
      expect(pipe.sadd).toHaveBeenCalledWith('lumi:tag:items:site-a:posts', 'entry');
      expect(pipe.expire).toHaveBeenCalledWith('lumi:tag:items:site-a:posts', 120);
    });
  });

  describe('delete', () => {
    it('should delete the key using del command', async () => {
      mockRedis.del.mockResolvedValue(1);

      await provider.delete('key-to-delete');

      expect(mockRedis.del).toHaveBeenCalledWith('key-to-delete');
    });
  });

  // #864 — the edge URL index needs adds that commute, not get + set.
  describe('member sets', () => {
    it('adds with ZADD, trims to the newest `limit` and refreshes the TTL in one MULTI', async () => {
      const tx = mockMulti([[null, 1], [null, 0], [null, 1]]);

      await provider.addMember('edgeurls:deliver:site-a', 'https://acme.test/a', { ttl: 300, limit: 200 });

      expect(mockRedis.multi).toHaveBeenCalledTimes(1);
      expect(tx.zadd).toHaveBeenCalledWith('lumi:set:edgeurls:deliver:site-a', expect.any(Number), 'https://acme.test/a');
      expect(tx.zremrangebyrank).toHaveBeenCalledWith('lumi:set:edgeurls:deliver:site-a', 0, -201);
      expect(tx.expire).toHaveBeenCalledWith('lumi:set:edgeurls:deliver:site-a', 300);
      expect(tx.exec).toHaveBeenCalledTimes(1);
      // No read of the old value: nothing to race against.
      expect(mockRedis.get).not.toHaveBeenCalled();
      expect(mockRedis.set).not.toHaveBeenCalled();
    });

    it('rejects when a command inside the MULTI fails', async () => {
      mockMulti([[new Error('WRONGTYPE'), null]]);

      await expect(provider.addMember('k', 'm')).rejects.toThrow('WRONGTYPE');
    });

    it('reads the newest `limit` members without deleting, and ack removes only unchanged scores', async () => {
      mockRedis.zrange.mockResolvedValueOnce(['https://acme.test/b', '1700000000001', 'https://acme.test/c', '1700000000002']);
      mockRedis.eval.mockResolvedValueOnce(2);

      const batch = await provider.readMembers('edgeurls:deliver:site-a', { limit: 2 });

      expect(batch.members).toEqual(['https://acme.test/b', 'https://acme.test/c']);
      expect(mockRedis.zrange).toHaveBeenCalledWith('lumi:set:edgeurls:deliver:site-a', -2, '-1', 'WITHSCORES');
      expect(mockRedis.del).not.toHaveBeenCalled();
      expect(mockRedis.eval).not.toHaveBeenCalled();

      await batch.ack();

      expect(mockRedis.eval).toHaveBeenCalledWith(
        expect.stringContaining('ZSCORE'),
        1,
        'lumi:set:edgeurls:deliver:site-a',
        'https://acme.test/b',
        '1700000000001',
        'https://acme.test/c',
        '1700000000002',
      );
    });

    it('acks only the given subset, ignoring members it did not read', async () => {
      mockRedis.zrange.mockResolvedValueOnce(['https://acme.test/b', '1700000000001', 'https://acme.test/c', '1700000000002']);
      const batch = await provider.readMembers('edgeurls:deliver:site-a', { limit: 2 });

      await batch.ack(['https://acme.test/c', 'https://acme.test/never-read']);

      expect(mockRedis.eval).toHaveBeenCalledWith(
        expect.stringContaining('ZSCORE'),
        1,
        'lumi:set:edgeurls:deliver:site-a',
        'https://acme.test/c',
        '1700000000002',
      );
    });

    it('an empty subset acks nothing', async () => {
      mockRedis.zrange.mockResolvedValueOnce(['https://acme.test/b', '1700000000001']);
      const batch = await provider.readMembers('k');

      await batch.ack([]);

      expect(mockRedis.eval).not.toHaveBeenCalled();
    });
  });

  describe('close', () => {
    it('should call quit on the Redis client', async () => {
      mockRedis.quit.mockResolvedValue('OK');

      await provider.close();

      expect(mockRedis.quit).toHaveBeenCalled();
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// S3 Storage Provider Tests
// ═══════════════════════════════════════════════════════════════════════════════

describe('S3StorageProvider', () => {
  let provider: S3StorageProvider;

  const config = {
    endpoint: 'http://localhost:9000',
    accessKeyId: 'minioadmin',
    secretAccessKey: 'minioadmin',
    bucket: 'test-bucket',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new S3StorageProvider(config);
  });

  describe('client configuration (#1162)', () => {
    it('keeps the historical defaults: us-east-1 and path-style', () => {
      expect(S3Client).toHaveBeenLastCalledWith(
        expect.objectContaining({ region: 'us-east-1', forcePathStyle: true, endpoint: config.endpoint }),
      );
    });

    it('passes region and forcePathStyle through to the S3 client', () => {
      new S3StorageProvider({ ...config, region: 'us-phoenix-1', forcePathStyle: false });
      expect(S3Client).toHaveBeenLastCalledWith(
        expect.objectContaining({ region: 'us-phoenix-1', forcePathStyle: false }),
      );
    });
  });

  describe('put', () => {
    it('should upload a Buffer to S3', async () => {
      mockS3Send.mockResolvedValue({});
      const data = Buffer.from('hello world');

      await provider.put('test-key', data);

      expect(mockS3Send).toHaveBeenCalledWith(
        expect.objectContaining({
          input: {
            Bucket: 'test-bucket',
            Key: 'test-key',
            Body: data,
            Metadata: undefined,
          },
        }),
      );
    });

    it('should upload with metadata', async () => {
      mockS3Send.mockResolvedValue({});
      const data = Buffer.from('content');
      const metadata = { 'content-type': 'text/plain' };

      await provider.put('meta-key', data, metadata);

      expect(mockS3Send).toHaveBeenCalledWith(
        expect.objectContaining({
          input: {
            Bucket: 'test-bucket',
            Key: 'meta-key',
            Body: data,
            Metadata: metadata,
          },
        }),
      );
    });

    it('maps contentType onto the native ContentType field', async () => {
      mockS3Send.mockResolvedValue({});
      const data = Buffer.from('img');

      await provider.put('photo.png', data, { contentType: 'image/png' });

      expect(mockS3Send).toHaveBeenCalledWith(
        expect.objectContaining({
          input: {
            Bucket: 'test-bucket',
            Key: 'photo.png',
            Body: data,
            Metadata: { contentType: 'image/png' },
            ContentType: 'image/png',
          },
        }),
      );
    });
  });

  describe('get', () => {
    it('should return StorageObject when key exists', async () => {
      const bodyContent = Buffer.from('file content');
      mockS3Send.mockResolvedValue({
        Body: {
          transformToByteArray: vi.fn().mockResolvedValue(new Uint8Array(bodyContent)),
        },
        ContentType: 'text/plain',
        ContentLength: bodyContent.length,
        Metadata: { custom: 'value' },
      });

      const result = await provider.get('existing-key');

      expect(result).not.toBeNull();
      expect(result!.key).toBe('existing-key');
      expect(result!.contentType).toBe('text/plain');
      expect(result!.size).toBe(bodyContent.length);
      expect(result!.metadata).toEqual({ custom: 'value' });
      expect(Buffer.from(result!.body as Buffer)).toEqual(bodyContent);
    });

    it('should return null when response body is empty', async () => {
      mockS3Send.mockResolvedValue({
        Body: null,
      });

      const result = await provider.get('empty-body-key');

      expect(result).toBeNull();
    });

    it('should return null when key does not exist (NoSuchKey error)', async () => {
      const error = new Error('NoSuchKey');
      error.name = 'NoSuchKey';
      mockS3Send.mockRejectedValue(error);

      const result = await provider.get('nonexistent-key');

      expect(result).toBeNull();
    });

    it('should throw for non-NoSuchKey errors', async () => {
      const error = new Error('AccessDenied');
      error.name = 'AccessDenied';
      mockS3Send.mockRejectedValue(error);

      await expect(provider.get('forbidden-key')).rejects.toThrow('AccessDenied');
    });
  });

  describe('delete', () => {
    it('should send DeleteObjectCommand', async () => {
      mockS3Send.mockResolvedValue({});

      await provider.delete('key-to-delete');

      expect(mockS3Send).toHaveBeenCalledWith(
        expect.objectContaining({
          input: {
            Bucket: 'test-bucket',
            Key: 'key-to-delete',
          },
        }),
      );
    });
  });

  describe('list', () => {
    it('should return all keys with given prefix', async () => {
      mockS3Send.mockResolvedValue({
        Contents: [{ Key: 'prefix/file1.txt' }, { Key: 'prefix/file2.txt' }],
        IsTruncated: false,
      });

      const result = await provider.list('prefix/');

      expect(result.keys).toEqual(['prefix/file1.txt', 'prefix/file2.txt']);
    });

    it('should return empty array when no objects match', async () => {
      mockS3Send.mockResolvedValue({
        Contents: undefined,
        IsTruncated: false,
      });

      const result = await provider.list('empty-prefix/');

      expect(result.keys).toEqual([]);
    });

    it('should handle pagination with continuation tokens', async () => {
      mockS3Send
        .mockResolvedValueOnce({
          Contents: [{ Key: 'a/1.txt' }, { Key: 'a/2.txt' }],
          IsTruncated: true,
          NextContinuationToken: 'token-1',
        })
        .mockResolvedValueOnce({
          Contents: [{ Key: 'a/3.txt' }],
          IsTruncated: false,
        });

      const result = await provider.list('a/');

      expect(result.keys).toEqual(['a/1.txt', 'a/2.txt', 'a/3.txt']);
      expect(mockS3Send).toHaveBeenCalledTimes(2);
    });

    it('should skip objects without Key property', async () => {
      mockS3Send.mockResolvedValue({
        Contents: [{ Key: 'valid.txt' }, { Key: undefined }, { Key: 'also-valid.txt' }],
        IsTruncated: false,
      });

      const result = await provider.list();

      expect(result.keys).toEqual(['valid.txt', 'also-valid.txt']);
    });

    it('should list all objects when no prefix is provided', async () => {
      mockS3Send.mockResolvedValue({
        Contents: [{ Key: 'file1.txt' }, { Key: 'dir/file2.txt' }],
        IsTruncated: false,
      });

      const result = await provider.list();

      expect(result.keys).toEqual(['file1.txt', 'dir/file2.txt']);
      expect(mockS3Send).toHaveBeenCalledWith(
        expect.objectContaining({
          input: expect.objectContaining({
            Bucket: 'test-bucket',
            Prefix: undefined,
          }),
        }),
      );
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// MeiliSearch Provider Tests
// ═══════════════════════════════════════════════════════════════════════════════

describe('MeiliSearchProvider', () => {
  let provider: MeiliSearchProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new MeiliSearchProvider('http://localhost:7700', 'test-api-key');
  });

  it('lists the ids of an index from its documents, not from a search', async () => {
    mockIndex.getDocuments.mockResolvedValue({ results: [{ id: 'a' }, { id: 7 }], total: 1202, offset: 1200, limit: 500 });
    expect(await provider.documentIds('site__posts', { offset: 1200, limit: 500 })).toEqual({ ids: ['a', '7'], total: 1202 });
    expect(mockMeiliClient.index).toHaveBeenCalledWith('site__posts');
    expect(mockIndex.getDocuments).toHaveBeenCalledWith({ offset: 1200, limit: 500, fields: ['id'] });
    expect(mockIndex.search).not.toHaveBeenCalled();
  });

  describe('index', () => {
    it('should add documents to the specified collection index', async () => {
      mockIndex.addDocuments.mockResolvedValue({ taskUid: 1 });
      const documents = [
        { id: '1', title: 'First' },
        { id: '2', title: 'Second' },
      ];

      await provider.index('articles', documents);

      expect(mockMeiliClient.index).toHaveBeenCalledWith('articles');
      expect(mockIndex.addDocuments).toHaveBeenCalledWith(documents);
    });

    it('should handle empty documents array', async () => {
      mockIndex.addDocuments.mockResolvedValue({ taskUid: 2 });

      await provider.index('articles', []);

      expect(mockIndex.addDocuments).toHaveBeenCalledWith([]);
    });
  });

  describe('search', () => {
    it('should search with default options', async () => {
      mockIndex.search.mockResolvedValue({
        hits: [{ id: '1', title: 'Result' }],
        estimatedTotalHits: 1,
        processingTimeMs: 5,
      });

      const result = await provider.search('articles', 'test query');

      expect(mockMeiliClient.index).toHaveBeenCalledWith('articles');
      expect(mockIndex.search).toHaveBeenCalledWith('test query', {
        filter: undefined,
        sort: undefined,
        limit: 20,
        offset: 0,
        attributesToRetrieve: undefined,
      });
      expect(result).toEqual({
        hits: [{ id: '1', title: 'Result' }],
        totalHits: 1,
        processingTimeMs: 5,
      });
    });

    it('should pass custom search options', async () => {
      mockIndex.search.mockResolvedValue({
        hits: [],
        estimatedTotalHits: 0,
        processingTimeMs: 2,
      });

      const options = {
        filter: 'status = published',
        sort: ['createdAt:desc'],
        limit: 10,
        offset: 5,
        attributesToRetrieve: ['id', 'title'],
      };

      await provider.search('articles', 'query', options);

      expect(mockIndex.search).toHaveBeenCalledWith('query', {
        filter: 'status = published',
        sort: ['createdAt:desc'],
        limit: 10,
        offset: 5,
        attributesToRetrieve: ['id', 'title'],
      });
    });

    it('should handle null estimatedTotalHits', async () => {
      mockIndex.search.mockResolvedValue({
        hits: [{ id: '1' }],
        estimatedTotalHits: undefined,
        processingTimeMs: 3,
      });

      const result = await provider.search('articles', 'query');

      expect(result.totalHits).toBe(0);
    });

    it('should return typed results', async () => {
      interface Article {
        id: string;
        title: string;
        body: string;
      }

      mockIndex.search.mockResolvedValue({
        hits: [{ id: '1', title: 'Hello', body: 'World' }],
        estimatedTotalHits: 1,
        processingTimeMs: 1,
      });

      const result = await provider.search<Article>('articles', 'hello');

      expect(result.hits[0]!.title).toBe('Hello');
      expect(result.hits[0]!.body).toBe('World');
    });
  });

  describe('delete', () => {
    it('should delete documents by IDs from the collection', async () => {
      mockIndex.deleteDocuments.mockResolvedValue({ taskUid: 3 });

      await provider.delete('articles', ['id-1', 'id-2', 'id-3']);

      expect(mockMeiliClient.index).toHaveBeenCalledWith('articles');
      expect(mockIndex.deleteDocuments).toHaveBeenCalledWith(['id-1', 'id-2', 'id-3']);
    });

    it('should handle empty documentIds array', async () => {
      mockIndex.deleteDocuments.mockResolvedValue({ taskUid: 4 });

      await provider.delete('articles', []);

      expect(mockIndex.deleteDocuments).toHaveBeenCalledWith([]);
    });
  });

  describe('getIndex', () => {
    it('should return the number of documents in the index', async () => {
      mockIndex.getStats.mockResolvedValue({ numberOfDocuments: 42 });

      const result = await provider.getIndex('articles');

      expect(mockMeiliClient.index).toHaveBeenCalledWith('articles');
      expect(result).toEqual({ numberOfDocuments: 42 });
    });

    it('should return zero when index is empty', async () => {
      mockIndex.getStats.mockResolvedValue({ numberOfDocuments: 0 });

      const result = await provider.getIndex('empty-collection');

      expect(result).toEqual({ numberOfDocuments: 0 });
    });
  });
});

describe('S3StorageProvider multipart (#704)', () => {
  const provider = new S3StorageProvider({ endpoint: 'http://minio:9000', accessKeyId: 'a', secretAccessKey: 'b', bucket: 'media' });

  beforeEach(() => vi.clearAllMocks());

  it('creates, uploads parts, completes in part order and aborts', async () => {
    mockS3Send.mockResolvedValueOnce({ UploadId: 'up-1' });
    expect(await provider.createMultipart('k.mp4', { contentType: 'video/mp4' })).toEqual({ uploadId: 'up-1' });
    expect(mockS3Send.mock.calls[0]![0]).toEqual({
      _type: 'CreateMultipartUpload',
      input: { Bucket: 'media', Key: 'k.mp4', Metadata: { contentType: 'video/mp4' }, ContentType: 'video/mp4' },
    });

    mockS3Send.mockResolvedValueOnce({ ETag: '"e2"' });
    const pool = new Uint8Array([9, 9, 1, 2, 3, 9]);
    const part = await provider.uploadPart('k.mp4', 'up-1', 2, pool.subarray(2, 5));
    expect(part).toEqual({ partNumber: 2, etag: '"e2"' });
    const sent = mockS3Send.mock.calls[1]![0] as { input: { Body: Buffer; PartNumber: number; UploadId: string } };
    // Only the view's bytes are sent, not the whole backing buffer.
    expect([...sent.input.Body]).toEqual([1, 2, 3]);
    expect(sent.input).toMatchObject({ PartNumber: 2, UploadId: 'up-1' });

    mockS3Send.mockResolvedValueOnce({});
    await provider.completeMultipart('k.mp4', 'up-1', [{ partNumber: 2, etag: '"e2"' }, { partNumber: 1, etag: '"e1"' }]);
    expect((mockS3Send.mock.calls[2]![0] as { input: { MultipartUpload: unknown } }).input.MultipartUpload).toEqual({
      Parts: [{ PartNumber: 1, ETag: '"e1"' }, { PartNumber: 2, ETag: '"e2"' }],
    });

    mockS3Send.mockResolvedValueOnce({});
    await provider.abortMultipart('k.mp4', 'up-1');
    expect(mockS3Send.mock.calls[3]![0]).toEqual({ _type: 'AbortMultipartUpload', input: { Bucket: 'media', Key: 'k.mp4', UploadId: 'up-1' } });
  });

  it('refuses a missing UploadId / ETag instead of continuing with undefined', async () => {
    mockS3Send.mockResolvedValueOnce({});
    await expect(provider.createMultipart('k')).rejects.toThrow(/UploadId/);
    mockS3Send.mockResolvedValueOnce({});
    await expect(provider.uploadPart('k', 'u', 1, new Uint8Array([1]))).rejects.toThrow(/ETag/);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// S3 config from env (#1162)
// ═══════════════════════════════════════════════════════════════════════════════

describe('s3StorageConfigFromEnv', () => {
  it('defaults to MinIO-compatible settings when nothing is set', () => {
    expect(s3StorageConfigFromEnv({})).toEqual({
      endpoint: 'http://localhost:9000',
      accessKeyId: '',
      secretAccessKey: '',
      bucket: 'lumibase-media',
      region: 'us-east-1',
      forcePathStyle: true,
    });
  });

  it('reads S3_REGION for providers that verify the SigV4 region (OCI, regional AWS)', () => {
    const cfg = s3StorageConfigFromEnv({
      S3_ENDPOINT: 'https://ns.compat.objectstorage.us-phoenix-1.oraclecloud.com',
      S3_ACCESS_KEY: 'ak',
      S3_SECRET_KEY: 'sk',
      S3_BUCKET: 'media',
      S3_REGION: ' us-phoenix-1 ',
    });
    expect(cfg).toMatchObject({
      endpoint: 'https://ns.compat.objectstorage.us-phoenix-1.oraclecloud.com',
      accessKeyId: 'ak',
      secretAccessKey: 'sk',
      bucket: 'media',
      region: 'us-phoenix-1',
      forcePathStyle: true,
    });
  });

  it('falls back to us-east-1 when S3_REGION is empty', () => {
    expect(s3StorageConfigFromEnv({ S3_REGION: '' }).region).toBe('us-east-1');
  });

  it.each(['false', 'FALSE', '0', 'no', 'off'])('turns path-style off for S3_FORCE_PATH_STYLE=%s', (value) => {
    expect(s3StorageConfigFromEnv({ S3_FORCE_PATH_STYLE: value }).forcePathStyle).toBe(false);
  });

  it.each(['true', '1', 'yes', ''])('keeps path-style on for S3_FORCE_PATH_STYLE=%s', (value) => {
    expect(s3StorageConfigFromEnv({ S3_FORCE_PATH_STYLE: value }).forcePathStyle).toBe(true);
  });
});

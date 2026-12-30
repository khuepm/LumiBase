import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  CloudflareCacheProvider,
  type KVNamespace,
} from "../adapters/cloudflare/cache";
import {
  CloudflareStorageProvider,
  type R2Bucket,
} from "../adapters/cloudflare/storage";
import { CloudflareSearchProvider } from "../adapters/cloudflare/search";

// ─── Mock KVNamespace ────────────────────────────────────────────────────────

function createMockKV(): KVNamespace {
  const store = new Map<string, { value: string; expirationTtl?: number }>();

  return {
    get: vi.fn(async (key: string, _type?: string) => {
      const entry = store.get(key);
      if (!entry) return null;
      try {
        return JSON.parse(entry.value);
      } catch {
        return entry.value;
      }
    }),
    put: vi.fn(
      async (
        key: string,
        value: string,
        options?: { expirationTtl?: number },
      ) => {
        store.set(key, { value, expirationTtl: options?.expirationTtl });
      },
    ),
    delete: vi.fn(async (key: string) => {
      store.delete(key);
    }),
  } as unknown as KVNamespace;
}

// ─── Mock R2Bucket ───────────────────────────────────────────────────────────

interface MockR2Object {
  key: string;
  body: ReadableStream;
  size: number;
  httpMetadata?: { contentType?: string };
  customMetadata?: Record<string, string>;
}

function createMockR2Bucket(): R2Bucket {
  const store = new Map<
    string,
    { data: Buffer; metadata?: Record<string, string>; httpMetadata?: { contentType?: string } }
  >();

  return {
    put: vi.fn(
      async (
        key: string,
        value: ReadableStream | ArrayBuffer | Buffer | string | null,
        options?: { customMetadata?: Record<string, string>; httpMetadata?: { contentType?: string } },
      ) => {
        let buffer: Buffer;
        if (Buffer.isBuffer(value)) {
          buffer = value;
        } else if (value instanceof ArrayBuffer) {
          buffer = Buffer.from(value);
        } else if (typeof value === "string") {
          buffer = Buffer.from(value);
        } else if (value === null) {
          buffer = Buffer.alloc(0);
        } else {
          // ReadableStream — collect chunks
          const reader = (value as ReadableStream).getReader();
          const chunks: Uint8Array[] = [];
          let done = false;
          while (!done) {
            const result = await reader.read();
            done = result.done;
            if (result.value) chunks.push(result.value);
          }
          buffer = Buffer.concat(chunks);
        }
        store.set(key, {
          data: buffer,
          metadata: options?.customMetadata,
          httpMetadata: options?.httpMetadata,
        });
      },
    ),
    get: vi.fn(async (key: string): Promise<MockR2Object | null> => {
      const entry = store.get(key);
      if (!entry) return null;
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(entry.data);
          controller.close();
        },
      });
      return {
        key,
        body: stream,
        size: entry.data.length,
        httpMetadata: entry.httpMetadata,
        customMetadata: entry.metadata,
      };
    }),
    delete: vi.fn(async (key: string | string[]) => {
      const keys = Array.isArray(key) ? key : [key];
      for (const k of keys) {
        store.delete(k);
      }
    }),
    list: vi.fn(
      async (options?: {
        prefix?: string;
        limit?: number;
        cursor?: string;
      }) => {
        const prefix = options?.prefix ?? "";
        const matchingKeys = Array.from(store.keys()).filter((k) =>
          k.startsWith(prefix),
        );
        return {
          objects: matchingKeys.map((k) => ({ key: k })),
          truncated: false,
          cursor: undefined,
        };
      },
    ),
  } as unknown as R2Bucket;
}

// ─── CloudflareCacheProvider Tests ───────────────────────────────────────────

describe("CloudflareCacheProvider", () => {
  let kv: KVNamespace;
  let cache: CloudflareCacheProvider;

  beforeEach(() => {
    kv = createMockKV();
    cache = new CloudflareCacheProvider(kv);
  });

  describe("get", () => {
    it("should return null for a non-existent key", async () => {
      const result = await cache.get("missing-key");
      expect(result).toBeNull();
      expect(kv.get).toHaveBeenCalledWith("missing-key", "text");
    });

    it("should return the stored value for an existing key", async () => {
      await cache.set("my-key", JSON.stringify({ hello: "world" }));
      const result = await cache.get<{ hello: string }>("my-key");
      expect(result).toEqual({ hello: "world" });
    });

    it("should return a string value", async () => {
      await cache.set("str-key", JSON.stringify("simple-string"));
      const result = await cache.get("str-key");
      expect(result).toBe("simple-string");
    });
  });

  describe("set", () => {
    it("should store a value without TTL", async () => {
      await cache.set("key1", "value1");
      expect(kv.put).toHaveBeenCalledWith("key1", "value1", undefined);
    });

    it("should store a value with TTL", async () => {
      await cache.set("key2", "value2", { ttl: 300 });
      expect(kv.put).toHaveBeenCalledWith("key2", "value2", {
        expirationTtl: 300,
      });
    });

    it("should not pass expirationTtl when ttl is not provided in options", async () => {
      await cache.set("key3", "value3", {});
      expect(kv.put).toHaveBeenCalledWith("key3", "value3", undefined);
    });
  });

  describe("delete", () => {
    it("should delete an existing key", async () => {
      await cache.set("to-delete", "some-value");
      await cache.delete("to-delete");
      expect(kv.delete).toHaveBeenCalledWith("to-delete");
      const result = await cache.get("to-delete");
      expect(result).toBeNull();
    });

    it("should not throw when deleting a non-existent key", async () => {
      await expect(cache.delete("non-existent")).resolves.toBeUndefined();
    });
  });
});

// ─── CloudflareStorageProvider Tests ─────────────────────────────────────────

describe("CloudflareStorageProvider", () => {
  let bucket: R2Bucket;
  let storage: CloudflareStorageProvider;

  beforeEach(() => {
    bucket = createMockR2Bucket();
    storage = new CloudflareStorageProvider(bucket);
  });

  describe("put", () => {
    it("should store data without metadata", async () => {
      const data = Buffer.from("hello world");
      await storage.put("file.txt", data);
      expect(bucket.put).toHaveBeenCalledWith(
        "file.txt",
        data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
        {},
      );
    });

    it("should store data with metadata", async () => {
      const data = Buffer.from("content");
      const metadata = { author: "test", type: "document" };
      await storage.put("doc.pdf", data, metadata);
      expect(bucket.put).toHaveBeenCalledWith(
        "doc.pdf",
        data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
        { customMetadata: metadata },
      );
    });

    it("maps contentType onto native httpMetadata so it round-trips on get", async () => {
      const data = Buffer.from("img");
      await storage.put("photo.png", data, { contentType: "image/png" });
      expect(bucket.put).toHaveBeenCalledWith(
        "photo.png",
        data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
        { customMetadata: { contentType: "image/png" }, httpMetadata: { contentType: "image/png" } },
      );

      const result = await storage.get("photo.png");
      expect(result!.contentType).toBe("image/png");
    });
  });

  describe("get", () => {
    it("should return null for a non-existent key", async () => {
      const result = await storage.get("missing-file");
      expect(result).toBeNull();
    });

    it("should return a StorageObject for an existing key", async () => {
      const data = Buffer.from("file content");
      await storage.put("existing.txt", data);

      const result = await storage.get("existing.txt");
      expect(result).not.toBeNull();
      expect(result!.key).toBe("existing.txt");
      expect(result!.size).toBe(data.length);
    });

    it("should return the correct body as a ReadableStream", async () => {
      const data = Buffer.from("stream content");
      await storage.put("stream.txt", data);

      const result = await storage.get("stream.txt");
      expect(result).not.toBeNull();

      // Read the stream
      const reader = (result!.body as ReadableStream).getReader();
      const { value } = await reader.read();
      expect(Buffer.from(value!)).toEqual(data);
    });

    it("should return metadata when stored", async () => {
      const data = Buffer.from("meta content");
      const metadata = { category: "images" };
      await storage.put("meta.txt", data, metadata);

      const result = await storage.get("meta.txt");
      expect(result).not.toBeNull();
      expect(result!.metadata).toEqual(metadata);
    });
  });

  describe("delete", () => {
    it("should delete an existing object", async () => {
      const data = Buffer.from("to delete");
      await storage.put("delete-me.txt", data);
      await storage.delete("delete-me.txt");

      expect(bucket.delete).toHaveBeenCalledWith("delete-me.txt");
      const result = await storage.get("delete-me.txt");
      expect(result).toBeNull();
    });

    it("should not throw when deleting a non-existent key", async () => {
      await expect(storage.delete("non-existent")).resolves.toBeUndefined();
    });
  });

  describe("list", () => {
    it("should return an empty list when no objects exist", async () => {
      const result = await storage.list();
      expect(result).toEqual({ keys: [] });
    });

    it("should return all keys when no prefix is specified", async () => {
      await storage.put("a.txt", Buffer.from("a"));
      await storage.put("b.txt", Buffer.from("b"));
      await storage.put("c.txt", Buffer.from("c"));

      const result = await storage.list();
      expect(result.keys).toHaveLength(3);
      expect(result.keys).toContain("a.txt");
      expect(result.keys).toContain("b.txt");
      expect(result.keys).toContain("c.txt");
    });

    it("should filter keys by prefix", async () => {
      await storage.put("images/photo1.jpg", Buffer.from("p1"));
      await storage.put("images/photo2.jpg", Buffer.from("p2"));
      await storage.put("docs/readme.md", Buffer.from("readme"));

      const result = await storage.list("images/");
      expect(result.keys).toHaveLength(2);
      expect(result.keys).toContain("images/photo1.jpg");
      expect(result.keys).toContain("images/photo2.jpg");
    });

    it("should return empty list for a prefix with no matches", async () => {
      await storage.put("images/photo.jpg", Buffer.from("photo"));

      const result = await storage.list("videos/");
      expect(result).toEqual({ keys: [] });
    });

    it("should handle pagination (truncated results)", async () => {
      // Override the mock to simulate pagination
      const paginatedBucket = {
        ...bucket,
        list: vi
          .fn()
          .mockResolvedValueOnce({
            objects: [{ key: "file1.txt" }, { key: "file2.txt" }],
            truncated: true,
            cursor: "cursor-1",
          })
          .mockResolvedValueOnce({
            objects: [{ key: "file3.txt" }],
            truncated: false,
            cursor: undefined,
          }),
        put: bucket.put,
        get: bucket.get,
        delete: bucket.delete,
      } as unknown as R2Bucket;

      const paginatedStorage = new CloudflareStorageProvider(paginatedBucket);
      const result = await paginatedStorage.list();

      expect(result.keys).toEqual(["file1.txt", "file2.txt", "file3.txt"]);
      expect(paginatedBucket.list).toHaveBeenCalledTimes(2);
      // Second call should include the cursor
      expect(paginatedBucket.list).toHaveBeenCalledWith({
        prefix: undefined,
        cursor: "cursor-1",
        limit: 1000,
      });
    });
  });
});

describe("CloudflareSearchProvider — documentIds", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("lists the ids of an index from its documents, not from a search", async () => {
    const fetchMock = vi.fn(async () => Response.json({ results: [{ id: "a" }, { id: 7 }], total: 1202 }));
    vi.stubGlobal("fetch", fetchMock);
    const provider = new CloudflareSearchProvider("https://search.example.com/", "key");
    expect(await provider.documentIds("site__posts", { offset: 1200, limit: 500 })).toEqual({ ids: ["a", "7"], total: 1202 });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://search.example.com/indexes/site__posts/documents?fields=id&offset=1200&limit=500",
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("fails with the engine's answer", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response('{"code":"index_not_found"}', { status: 404 })));
    const provider = new CloudflareSearchProvider("https://search.example.com", "key");
    await expect(provider.documentIds("site__posts", { offset: 0, limit: 1 })).rejects.toThrow("index_not_found");
  });
});

describe("CloudflareSearchProvider — host normalization", () => {
  // `host` is private; read it via an index cast for the assertion.
  const hostOf = (h: string) =>
    (new CloudflareSearchProvider(h, "key") as unknown as { host: string }).host;

  it("strips a single trailing slash", () => {
    expect(hostOf("https://search.example.com/")).toBe("https://search.example.com");
  });

  it("strips many trailing slashes without a regex (ReDoS-proof)", () => {
    expect(hostOf("https://search.example.com/////")).toBe("https://search.example.com");
  });

  it("leaves a host with no trailing slash untouched", () => {
    expect(hostOf("https://search.example.com")).toBe("https://search.example.com");
  });

  it("does not strip slashes inside the host/path, only the tail", () => {
    expect(hostOf("https://h.example.com/base/")).toBe("https://h.example.com/base");
  });

  it("normalizes a long all-slashes tail correctly", () => {
    expect(hostOf("/".repeat(100_000))).toBe("");
    expect(hostOf("https://h" + "/".repeat(100_000))).toBe("https://h");
  });

  // The ReDoS guard. Two things were wrong with the earlier version of this
  // test, and both matter:
  //
  //  1. It timed inputs ending in slashes. `/\/+$/` matches those greedily at
  //     the anchor and never backtracks — measured 0.4ms against the very
  //     input the test used, *faster* than the linear scan it was defending.
  //     So the test would have passed with the vulnerable regex in place.
  //     Catastrophic backtracking needs a non-slash character AFTER the run,
  //     so the engine retries the whole run from every offset.
  //  2. It asserted an absolute `< 100ms`, which the linear scan itself can
  //     exceed on a loaded machine (observed 133ms in CI) — flaky in the one
  //     direction that costs a CI cycle, blind in the direction that matters.
  //
  // The assertion is now relative: normalizing an adversarial host must not
  // cost dramatically more than normalizing a benign host of the same length.
  // Ambient load scales both measurements, so the ratio holds regardless of
  // how busy the machine is. Measured separation is ~4 orders of magnitude
  // (linear scan ≈ 0x, backtracking regex ≈ 36,000x), so the 100x threshold
  // is nowhere near either side.
  it("is ReDoS-proof: an adversarial slash run costs no more than a benign one", () => {
    const RUN = 50_000;
    const adversarial = "https://h" + "/".repeat(RUN) + "x";
    const benign = "https://h" + "x".repeat(RUN) + "x";

    // Neither input ends in a slash, so nothing is stripped from either.
    expect(hostOf(adversarial)).toBe(adversarial);
    expect(hostOf(benign)).toBe(benign);

    const median = (input: string) => {
      const runs = Array.from({ length: 5 }, () => {
        const start = performance.now();
        hostOf(input);
        return performance.now() - start;
      }).sort((a, b) => a - b);
      return runs[2]!;
    };

    // Floor the denominator: both are sub-millisecond with the linear scan, and
    // dividing by a value that close to zero would make the ratio meaningless.
    const ratio = median(adversarial) / Math.max(median(benign), 0.05);
    expect(ratio).toBeLessThan(100);
  });
});

describe("CloudflareCacheProvider.drainSite", () => {
  it("drains only pageview counters, leaving quota and rate-limit counters intact", async () => {
    const fetchMock = vi.fn(async (_url: string) =>
      new Response(JSON.stringify({ counters: [], uniques: [] })),
    );
    const namespace = {
      idFromName: vi.fn((name: string) => name),
      get: vi.fn(() => ({ fetch: fetchMock })),
    };
    const cache = new CloudflareCacheProvider(
      createMockKV(),
      namespace as unknown as ConstructorParameters<typeof CloudflareCacheProvider>[1],
    );

    await cache.drainSite("site_1");

    expect(namespace.idFromName).toHaveBeenCalledWith("site_1");
    const url = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(url.pathname).toBe("/drain");
    // `pv` covers `pv:` and `pvu:` (LIKE 'pv%'); `dq:` and `rl:` never match.
    expect(url.searchParams.get("prefix")).toBe("pv");
  });

  it("forwards the increment TTL so the DO can expire non-pageview counters", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      new Response(JSON.stringify({ value: 1 })),
    );
    const namespace = {
      idFromName: vi.fn((name: string) => name),
      get: vi.fn(() => ({ fetch: fetchMock })),
    };
    const cache = new CloudflareCacheProvider(
      createMockKV(),
      namespace as unknown as ConstructorParameters<typeof CloudflareCacheProvider>[1],
    );

    await cache.increment("rl:site_1:user_1", 1, { ttl: 60 });
    await cache.increment("rl:site_1:user_1", 1);

    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({ key: "rl:site_1:user_1", by: 1, ttl: 60 });
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({ key: "rl:site_1:user_1", by: 1 });
  });
});

describe('CloudflareStorageProvider multipart (#704)', () => {
  function bucketWithMultipart() {
    const uploads = new Map<string, { key: string; parts: Map<number, Uint8Array>; done?: Uint8Array; aborted?: boolean }>();
    let seq = 0;
    const handle = (key: string, uploadId: string) => {
      const u = uploads.get(uploadId)!;
      return {
        key,
        uploadId,
        uploadPart: async (n: number, value: ArrayBuffer) => {
          u.parts.set(n, new Uint8Array(value));
          return { partNumber: n, etag: `etag-${n}` };
        },
        complete: async (parts: Array<{ partNumber: number }>) => {
          const chunks = parts.map((p) => u.parts.get(p.partNumber)!);
          u.done = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
          let o = 0;
          for (const c of chunks) {
            u.done.set(c, o);
            o += c.length;
          }
        },
        abort: async () => {
          u.aborted = true;
        },
      };
    };
    const bucket = {
      ...createMockR2Bucket(),
      createMultipartUpload: vi.fn(async (key: string) => {
        const uploadId = `u${++seq}`;
        uploads.set(uploadId, { key, parts: new Map() });
        return handle(key, uploadId);
      }),
      resumeMultipartUpload: vi.fn((key: string, uploadId: string) => handle(key, uploadId)),
    } as unknown as R2Bucket;
    return { bucket, uploads };
  }

  it('resumes the upload by id for each part (stateless across requests) and completes in order', async () => {
    const { bucket, uploads } = bucketWithMultipart();
    const storage = new CloudflareStorageProvider(bucket);
    const { uploadId } = await storage.createMultipart('v.mp4', { contentType: 'video/mp4' });
    expect(bucket.createMultipartUpload).toHaveBeenCalledWith('v.mp4', {
      customMetadata: { contentType: 'video/mp4' },
      httpMetadata: { contentType: 'video/mp4' },
    });
    const pool = new Uint8Array([0, 4, 5, 6, 0]);
    await storage.uploadPart('v.mp4', uploadId, 2, pool.subarray(1, 4));
    await storage.uploadPart('v.mp4', uploadId, 1, new Uint8Array([1, 2, 3]));
    await storage.completeMultipart('v.mp4', uploadId, [{ partNumber: 2, etag: 'etag-2' }, { partNumber: 1, etag: 'etag-1' }]);
    expect([...uploads.get(uploadId)!.done!]).toEqual([1, 2, 3, 4, 5, 6]);
    expect(bucket.resumeMultipartUpload).toHaveBeenCalledTimes(3);
  });

  it('aborts, and refuses cleanly on a binding without multipart', async () => {
    const { bucket, uploads } = bucketWithMultipart();
    const storage = new CloudflareStorageProvider(bucket);
    const { uploadId } = await storage.createMultipart('x');
    await storage.abortMultipart('x', uploadId);
    expect(uploads.get(uploadId)!.aborted).toBe(true);
    const plain = new CloudflareStorageProvider(createMockR2Bucket());
    await expect(plain.createMultipart('x')).rejects.toThrow(/multipart/);
  });
});

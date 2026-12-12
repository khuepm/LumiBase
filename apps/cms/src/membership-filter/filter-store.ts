/**
 * Storage logic for the `MembershipFilter` Durable Object (#1183), free of
 * `cloudflare:workers` so it runs under Node tests (as `counter-store.ts` does).
 *
 * One class plays two roles, chosen by the object's name in the runtime adapter:
 * - directory: which generation is live and which is being built;
 * - shard: one generation's bit array.
 *
 * A shard being built lives in memory only and is written to SQLite by `seal`.
 * If the object is evicted before that, its bits are gone and it answers 410, so
 * the rebuild fails and restarts; it can never be committed with bits missing.
 * After `seal`, every add is persisted before it is acknowledged.
 */
import { bitPosition, popcount } from '@lumibase/runtime';

export interface FilterSql {
  exec<T extends Record<string, unknown>>(query: string, ...bindings: unknown[]): { toArray(): T[] };
}

const CHUNK_BYTES = 16 * 1024;

interface Generation {
  id: string;
  shards: number;
  capacity: number;
  errorRate: number;
  tag: string;
  startedAt: number;
}

interface Directory {
  live: (Generation & { syncedAt: number }) | null;
  building: Generation | null;
}

interface Shard {
  bits: number;
  hashes: number;
  data: Uint8Array;
  sealed: boolean;
}

export class FilterStore {
  private shard: Shard | null = null;

  constructor(
    private readonly sql: FilterSql,
    /** Drops the object's whole storage (`ctx.storage.deleteAll`). */
    private readonly wipe: () => Promise<void>,
    private readonly now: () => number = Date.now,
  ) {}

  // ── Directory ────────────────────────────────────────────────────────────

  directory(): Directory {
    return this.readMeta<Directory>('directory') ?? { live: null, building: null };
  }

  begin(generation: Omit<Generation, 'startedAt'>, leaseMs: number): { started: boolean; replaced: Generation | null } {
    const dir = this.directory();
    const now = this.now();
    if (dir.building && now - dir.building.startedAt < leaseMs) return { started: false, replaced: null };
    this.writeMeta('directory', { ...dir, building: { ...generation, startedAt: now } });
    return { started: true, replaced: dir.building };
  }

  commit(id: string): { committed: boolean; replaced: Generation | null } {
    const { live, building } = this.directory();
    if (building?.id !== id) return { committed: false, replaced: null };
    this.writeMeta('directory', { live: { ...building, syncedAt: building.startedAt }, building: null });
    return { committed: true, replaced: live };
  }

  abort(id: string): { replaced: Generation | null } {
    const dir = this.directory();
    if (dir.building?.id !== id) return { replaced: null };
    this.writeMeta('directory', { ...dir, building: null });
    return { replaced: dir.building };
  }

  synced(syncedAt: number): void {
    const dir = this.directory();
    if (dir.live) this.writeMeta('directory', { ...dir, live: { ...dir.live, syncedAt } });
  }

  // ── Shard ────────────────────────────────────────────────────────────────

  init(bits: number, hashes: number): void {
    this.shard = { bits, hashes, data: new Uint8Array(Math.ceil(bits / 8)), sealed: false };
  }

  /** `words` holds `[h1, h2]` pairs. False when this shard has no bits. */
  add(words: Uint32Array): boolean {
    const shard = this.loadShard();
    if (!shard) return false;
    const dirty = new Set<number>();
    for (let w = 0; w + 1 < words.length; w += 2) {
      for (let i = 0; i < shard.hashes; i += 1) {
        const bit = bitPosition(words[w]!, words[w + 1]!, i, shard.bits);
        const byte = Math.floor(bit / 8);
        const mask = 1 << (bit % 8);
        if ((shard.data[byte]! & mask) === 0) {
          shard.data[byte]! |= mask;
          dirty.add(Math.floor(byte / CHUNK_BYTES));
        }
      }
    }
    if (shard.sealed) for (const chunk of dirty) this.writeChunk(shard, chunk);
    return true;
  }

  check(words: Uint32Array): Uint8Array | null {
    const shard = this.loadShard();
    if (!shard) return null;
    const out = new Uint8Array(words.length / 2);
    for (let n = 0; n < out.length; n += 1) {
      let present = 1;
      for (let i = 0; i < shard.hashes && present; i += 1) {
        const bit = bitPosition(words[n * 2]!, words[n * 2 + 1]!, i, shard.bits);
        if ((shard.data[Math.floor(bit / 8)]! & (1 << (bit % 8))) === 0) present = 0;
      }
      out[n] = present;
    }
    return out;
  }

  /** Persist a built shard. Synchronous, so the object commits it as one write. */
  seal(): boolean {
    const shard = this.loadShard();
    if (!shard) return false;
    if (shard.sealed) return true;
    const chunks = Math.ceil(shard.data.length / CHUNK_BYTES);
    this.ensureTables();
    for (let chunk = 0; chunk < chunks; chunk += 1) this.writeChunk(shard, chunk);
    this.writeMeta('shard', { bits: shard.bits, hashes: shard.hashes, chunks });
    shard.sealed = true;
    return true;
  }

  fillRatio(): number | null {
    const shard = this.loadShard();
    return shard ? popcount(shard.data) / shard.bits : null;
  }

  async destroy(): Promise<void> {
    this.shard = null;
    await this.wipe();
  }

  private loadShard(): Shard | null {
    if (this.shard) return this.shard;
    const meta = this.readMeta<{ bits: number; hashes: number; chunks: number }>('shard');
    if (!meta) return null;
    const data = new Uint8Array(Math.ceil(meta.bits / 8));
    const rows = this.sql.exec<{ id: number; data: ArrayBuffer | Uint8Array }>(`SELECT id, data FROM chunks;`).toArray();
    // A missing chunk would read as zero bits, i.e. false "absent" answers.
    if (rows.length !== meta.chunks) return null;
    for (const row of rows) data.set(new Uint8Array(row.data), row.id * CHUNK_BYTES);
    this.shard = { bits: meta.bits, hashes: meta.hashes, data, sealed: true };
    return this.shard;
  }

  private writeChunk(shard: Shard, chunk: number): void {
    const bytes = shard.data.slice(chunk * CHUNK_BYTES, (chunk + 1) * CHUNK_BYTES);
    this.sql.exec(
      `INSERT INTO chunks (id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data;`,
      chunk,
      bytes,
    );
  }

  // Tables are created on first write, so reading an unknown object leaves no storage behind.
  private ensureTables(): void {
    this.sql.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS chunks (id INTEGER PRIMARY KEY, data BLOB NOT NULL);`);
  }

  private readMeta<T>(key: string): T | null {
    const table = this.sql.exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta';`).toArray();
    if (table.length === 0) return null;
    const [row] = this.sql.exec<{ value: string }>(`SELECT value FROM meta WHERE key = ?;`, key).toArray();
    return row ? (JSON.parse(row.value) as T) : null;
  }

  private writeMeta(key: string, value: unknown): void {
    this.ensureTables();
    this.sql.exec(
      `INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value;`,
      key,
      JSON.stringify(value),
    );
  }
}

const gone = () => new Response('Gone', { status: 410 });
const ok = () => Response.json({ ok: true });

/** Internal protocol spoken by `CloudflareMembershipFilter`. 410 = this shard has no bits. */
export async function handleFilterRequest(store: FilterStore, request: Request): Promise<Response> {
  const path = new URL(request.url).pathname;
  switch (path) {
    case '/dir/get':
      return Response.json(store.directory());
    case '/dir/begin': {
      const { generation, leaseMs } = (await request.json()) as {
        generation: Omit<Generation, 'startedAt'>;
        leaseMs: number;
      };
      return Response.json(store.begin(generation, leaseMs));
    }
    case '/dir/commit':
      return Response.json(store.commit(((await request.json()) as { id: string }).id));
    case '/dir/abort':
      return Response.json(store.abort(((await request.json()) as { id: string }).id));
    case '/dir/synced':
      store.synced(((await request.json()) as { syncedAt: number }).syncedAt);
      return ok();
    case '/shard/init': {
      const { bits, hashes } = (await request.json()) as { bits: number; hashes: number };
      store.init(bits, hashes);
      return ok();
    }
    case '/shard/add':
      return store.add(new Uint32Array(await request.arrayBuffer())) ? ok() : gone();
    case '/shard/check': {
      const result = store.check(new Uint32Array(await request.arrayBuffer()));
      return result ? new Response(result as Uint8Array<ArrayBuffer>) : gone();
    }
    case '/shard/seal':
      return store.seal() ? ok() : gone();
    case '/shard/fill': {
      const fillRatio = store.fillRatio();
      return fillRatio === null ? gone() : Response.json({ fillRatio });
    }
    case '/shard/destroy':
      await store.destroy();
      return ok();
    default:
      return new Response('Not found', { status: 404 });
  }
}

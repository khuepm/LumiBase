import { bloomParameters, hashMember } from '../../bloom';
import {
  MembershipRebuildLostError,
  type MembershipCheck,
  type MembershipFilterInfo,
  type MembershipFilterProvider,
  type MembershipFilterSpec,
} from '../../interfaces';
import type { DurableObjectNamespaceLike } from './realtime';

/**
 * Largest bit array one Durable Object holds: 2^27 bits = 16 MiB. An isolate has
 * 128 MB, and a live shard and its replacement may share one.
 */
export const MAX_SHARD_BITS = 2 ** 27;

/** One generation's geometry. Immutable once created. */
interface Generation extends MembershipFilterSpec {
  id: string;
  shards: number;
  startedAt: number;
}

interface Directory {
  live: (Generation & { syncedAt: number }) | null;
  building: Generation | null;
}

/**
 * Bloom filter on Durable Objects (#1183).
 *
 * A directory object per key names the live and building generations; each
 * generation's bits live in one or more shard objects. Durable Objects are
 * strongly consistent, so a finished `add` is visible to the next check (KV's
 * ~60 s propagation would show up as false "absent" answers).
 *
 * Members are hashed here and only hashes are sent: the objects never see or
 * store the member strings. A shard that no longer has its bits answers 410,
 * which becomes `null` on a check and a lost rebuild on a build.
 */
export class CloudflareMembershipFilter implements MembershipFilterProvider {
  constructor(
    private readonly namespace: DurableObjectNamespaceLike,
    private readonly maxShardBits: number = MAX_SHARD_BITS,
  ) {}

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async add(key: string, members: readonly string[]): Promise<void> {
    if (members.length === 0) return;
    const { live, building } = await this.directory(key);
    // A shard that is gone (410) belongs to a generation swapped out since the
    // directory was read. Its replacement began before that read or after the
    // caller's commit, so it already holds these members.
    await Promise.all([live, building].map((gen) => (gen ? this.write(key, gen, members) : undefined)));
  }

  async mightContain(key: string, members: readonly string[]): Promise<MembershipCheck | null> {
    const { live } = await this.directory(key);
    if (!live) return null;
    const results = new Array<boolean>(members.length).fill(true);
    const replies = await Promise.all(
      [...this.route(live, members)].map(async ([shard, part]) => {
        const res = await this.shard(key, live.id, shard, 'check', part.body);
        if (res.status === 410) return false;
        const bits = new Uint8Array(await expectOk(res).arrayBuffer());
        if (bits.length !== part.indexes.length) throw new Error('membership filter: short reply');
        part.indexes.forEach((index, i) => { results[index] = bits[i] === 1; });
        return true;
      }),
    );
    if (replies.includes(false)) return null;
    return { tag: live.tag, syncedAt: live.syncedAt, mightContain: results };
  }

  async info(key: string): Promise<MembershipFilterInfo | null> {
    const { live } = await this.directory(key);
    if (!live) return null;
    const ratios: number[] = [];
    for (let shard = 0; shard < live.shards; shard += 1) {
      const res = await this.shard(key, live.id, shard, 'fill');
      if (res.status === 410) return null;
      ratios.push(((await expectOk(res).json()) as { fillRatio: number }).fillRatio);
    }
    return {
      capacity: live.capacity,
      errorRate: live.errorRate,
      tag: live.tag,
      builtFrom: live.startedAt,
      syncedAt: live.syncedAt,
      fillRatio: ratios.reduce((sum, r) => sum + r, 0) / ratios.length,
    };
  }

  async beginRebuild(key: string, spec: MembershipFilterSpec, opts: { leaseMs: number }): Promise<string | null> {
    const { bits, hashes } = bloomParameters(spec.capacity, spec.errorRate);
    const shards = Math.ceil(bits / this.maxShardBits);
    const id = crypto.randomUUID();
    const generation = { id, shards, capacity: spec.capacity, errorRate: spec.errorRate, tag: spec.tag };
    // Shards first: once the directory names this generation, `add` writes to it.
    for (let shard = 0; shard < shards; shard += 1) {
      expectOk(await this.shard(key, id, shard, 'init', JSON.stringify({ bits: Math.ceil(bits / shards), hashes })));
    }
    const { started, replaced } = (await this.call(key, 'dir/begin', { generation, leaseMs: opts.leaseMs })) as {
      started: boolean;
      replaced: Generation | null;
    };
    if (!started) {
      await this.destroy(key, { id, shards });
      return null;
    }
    if (replaced) await this.destroy(key, replaced);
    return id;
  }

  async addToRebuild(key: string, token: string, members: readonly string[]): Promise<void> {
    const { building } = await this.directory(key);
    if (building?.id !== token) throw new MembershipRebuildLostError();
    if (!(await this.write(key, building, members))) throw new MembershipRebuildLostError();
  }

  async commitRebuild(key: string, token: string): Promise<void> {
    const { building } = await this.directory(key);
    if (building?.id !== token) throw new MembershipRebuildLostError();
    for (let shard = 0; shard < building.shards; shard += 1) {
      const res = await this.shard(key, token, shard, 'seal');
      if (res.status === 410) throw new MembershipRebuildLostError();
      expectOk(res);
    }
    const { committed, replaced } = (await this.call(key, 'dir/commit', { id: token })) as {
      committed: boolean;
      replaced: Generation | null;
    };
    if (!committed) throw new MembershipRebuildLostError();
    if (replaced) await this.destroy(key, replaced);
  }

  async abortRebuild(key: string, token: string): Promise<void> {
    const { replaced } = (await this.call(key, 'dir/abort', { id: token })) as { replaced: Generation | null };
    if (replaced) await this.destroy(key, replaced);
  }

  async markSynced(key: string, syncedAt: number): Promise<void> {
    await this.call(key, 'dir/synced', { syncedAt });
  }

  private stub(name: string) {
    return this.namespace.get(this.namespace.idFromName(name));
  }

  private async call(key: string, path: string, body: unknown): Promise<unknown> {
    return expectOk(await this.stub(key).fetch(`https://internal/${path}`, { method: 'POST', body: JSON.stringify(body) })).json();
  }

  private async directory(key: string): Promise<Directory> {
    return (await this.call(key, 'dir/get', {})) as Directory;
  }

  private shard(key: string, generation: string, shard: number, op: string, body?: string | ArrayBuffer): Promise<Response> {
    return this.stub(`${key}#${generation}#${shard}`).fetch(`https://internal/shard/${op}`, {
      method: 'POST',
      ...(body === undefined ? {} : { body }),
    });
  }

  /** False when a shard has lost its bits. */
  private async write(key: string, gen: Generation, members: readonly string[]): Promise<boolean> {
    const written = await Promise.all(
      [...this.route(gen, members)].map(async ([shard, part]) => {
        const res = await this.shard(key, gen.id, shard, 'add', part.body);
        if (res.status === 410) return false;
        expectOk(res);
        return true;
      }),
    );
    return !written.includes(false);
  }

  /** Group members by shard, as packed `[h1, h2]` pairs. */
  private route(gen: Generation, members: readonly string[]): Map<number, { indexes: number[]; body: ArrayBuffer }> {
    const groups = new Map<number, { indexes: number[]; words: number[] }>();
    members.forEach((member, index) => {
      const [h1, h2, spread] = hashMember(member);
      const shard = spread % gen.shards;
      let group = groups.get(shard);
      if (!group) groups.set(shard, (group = { indexes: [], words: [] }));
      group.indexes.push(index);
      group.words.push(h1, h2);
    });
    return new Map(
      [...groups].map(([shard, { indexes, words }]) => [
        shard,
        { indexes, body: new Uint32Array(words).buffer as ArrayBuffer },
      ]),
    );
  }

  private async destroy(key: string, gen: { id: string; shards: number }): Promise<void> {
    // Best effort: an orphaned shard is unreachable and only costs storage.
    await Promise.allSettled(
      Array.from({ length: gen.shards }, (_, shard) => this.shard(key, gen.id, shard, 'destroy')),
    );
  }
}

function expectOk(res: Response): Response {
  if (!res.ok) throw new Error(`membership filter: durable object answered ${res.status}`);
  return res;
}

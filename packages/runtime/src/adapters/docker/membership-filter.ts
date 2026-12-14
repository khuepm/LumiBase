import type Redis from 'ioredis';
import { bloomParameters } from '../../bloom';
import {
  MembershipRebuildLostError,
  type MembershipCheck,
  type MembershipFilterInfo,
  type MembershipFilterProvider,
  type MembershipFilterSpec,
} from '../../interfaces';

const PREFIX = 'lumi:bf:';
/** Members per script call; Lua's `unpack` is limited to roughly 8000 values. */
const CHUNK = 2_000;
/** Generations expire so a deleted site or a disabled feature does not hold memory forever. */
const GENERATION_TTL_S = 7 * 24 * 60 * 60;
const UNAVAILABLE_RECHECK_MS = 60_000;

/*
 * Layout: `lumi:bf:{key}` is a hash naming the live and building generations;
 * `lumi:bf:{key}:<token>` holds one generation's filter.
 *
 * Reads and writes go through scripts because two Bloom command defaults are
 * unsafe here: BF.MEXISTS on a missing key answers 0 ("absent") for everything,
 * and BF.MADD on a missing key silently creates a small filter. Each script
 * therefore resolves the pointer and checks EXISTS in the same atomic step.
 */
const ADD = `
for _, field in ipairs({'live', 'building'}) do
  local gen = redis.call('HGET', KEYS[1], field)
  if gen and redis.call('EXISTS', KEYS[1] .. ':' .. gen) == 1 then
    redis.call('BF.MADD', KEYS[1] .. ':' .. gen, unpack(ARGV))
  end
end
return 1`;

const CHECK = `
local meta = redis.call('HMGET', KEYS[1], 'live', 'tag', 'syncedAt')
if not meta[1] or redis.call('EXISTS', KEYS[1] .. ':' .. meta[1]) == 0 then return false end
return {meta[1], meta[2], meta[3], redis.call('BF.MEXISTS', KEYS[1] .. ':' .. meta[1], unpack(ARGV))}`;

const BEGIN = `
local startedAt = redis.call('HGET', KEYS[1], 'buildingAt')
if startedAt and tonumber(ARGV[2]) - tonumber(startedAt) < tonumber(ARGV[3]) then return 0 end
local old = redis.call('HGET', KEYS[1], 'building')
if old then redis.call('UNLINK', KEYS[1] .. ':' .. old) end
redis.call('BF.RESERVE', KEYS[1] .. ':' .. ARGV[1], ARGV[4], ARGV[5])
redis.call('EXPIRE', KEYS[1] .. ':' .. ARGV[1], ARGV[7])
redis.call('HSET', KEYS[1], 'building', ARGV[1], 'buildingAt', ARGV[2],
  'buildingErrorRate', ARGV[4], 'buildingCapacity', ARGV[5], 'buildingTag', ARGV[6])
return 1`;

const ADD_TO_REBUILD = `
local token = table.remove(ARGV, 1)
if redis.call('HGET', KEYS[1], 'building') ~= token
  or redis.call('EXISTS', KEYS[1] .. ':' .. token) == 0 then return 0 end
redis.call('BF.MADD', KEYS[1] .. ':' .. token, unpack(ARGV))
return 1`;

const COMMIT = `
if redis.call('HGET', KEYS[1], 'building') ~= ARGV[1]
  or redis.call('EXISTS', KEYS[1] .. ':' .. ARGV[1]) == 0 then return 0 end
local b = redis.call('HMGET', KEYS[1], 'live', 'buildingAt', 'buildingErrorRate', 'buildingCapacity', 'buildingTag')
redis.call('HSET', KEYS[1], 'live', ARGV[1], 'builtFrom', b[2], 'syncedAt', b[2],
  'errorRate', b[3], 'capacity', b[4], 'tag', b[5])
redis.call('HDEL', KEYS[1], 'building', 'buildingAt', 'buildingErrorRate', 'buildingCapacity', 'buildingTag')
redis.call('EXPIRE', KEYS[1] .. ':' .. ARGV[1], ARGV[2])
if b[1] then redis.call('UNLINK', KEYS[1] .. ':' .. b[1]) end
return 1`;

const ABORT = `
if redis.call('HGET', KEYS[1], 'building') ~= ARGV[1] then return 0 end
redis.call('UNLINK', KEYS[1] .. ':' .. ARGV[1])
redis.call('HDEL', KEYS[1], 'building', 'buildingAt', 'buildingErrorRate', 'buildingCapacity', 'buildingTag')
return 1`;

const MARK_SYNCED = `
if redis.call('HEXISTS', KEYS[1], 'live') == 0 then return 0 end
redis.call('HSET', KEYS[1], 'syncedAt', ARGV[1])
return 1`;

const INFO = `
local m = redis.call('HMGET', KEYS[1], 'live', 'tag', 'syncedAt', 'builtFrom', 'capacity', 'errorRate')
if not m[1] or redis.call('EXISTS', KEYS[1] .. ':' .. m[1]) == 0 then return false end
return {m[1], m[2], m[3], m[4], m[5], m[6], redis.call('BF.INFO', KEYS[1] .. ':' .. m[1], 'ITEMS')}`;

/**
 * Redis Bloom adapter (#1183): `BF.*` ships with Redis 8 and Redis Stack. Plain
 * Redis 7 lacks it, so {@link isAvailable} is false there and callers use the
 * database.
 *
 * The filter keeps Redis' default scaling: past `capacity` it grows instead of
 * rejecting adds, because a rejected add would become a false "absent".
 */
export class RedisMembershipFilter implements MembershipFilterProvider {
  private available: boolean | undefined;
  private checkedAt = 0;

  constructor(
    private readonly client: Redis,
    private readonly now: () => number = Date.now,
  ) {}

  private async script(script: string, key: string, ...args: Array<string | number>): Promise<unknown> {
    if (this.client.status === 'wait') await this.client.connect();
    return this.client.eval(script, 1, `${PREFIX}{${key}}`, ...args);
  }

  async isAvailable(): Promise<boolean> {
    if (this.available) return true;
    if (this.available === false && this.now() - this.checkedAt < UNAVAILABLE_RECHECK_MS) return false;
    try {
      if (this.client.status === 'wait') await this.client.connect();
      const reply = (await this.client.call('COMMAND', 'INFO', 'BF.RESERVE')) as unknown[] | null;
      this.available = Array.isArray(reply) && Array.isArray(reply[0]);
    } catch {
      this.available = false;
    }
    this.checkedAt = this.now();
    return this.available;
  }

  async add(key: string, members: readonly string[]): Promise<void> {
    for (const part of chunks(members)) await this.script(ADD, key, ...part);
  }

  async mightContain(key: string, members: readonly string[]): Promise<MembershipCheck | null> {
    const results: boolean[] = [];
    let generation: string | undefined;
    let tag = '';
    let syncedAt = 0;
    for (const part of chunks(members)) {
      const reply = (await this.script(CHECK, key, ...part)) as [string, string, string, number[]] | null;
      // A swap between chunks could mix two generations with different tags.
      if (!reply || (generation !== undefined && reply[0] !== generation)) return null;
      generation = reply[0];
      tag = reply[1];
      syncedAt = Number(reply[2]);
      for (const bit of reply[3]) results.push(Number(bit) !== 0);
    }
    if (generation === undefined || results.length !== members.length) return null;
    return { tag, syncedAt, mightContain: results };
  }

  async info(key: string): Promise<MembershipFilterInfo | null> {
    const reply = (await this.script(INFO, key)) as
      | [string, string, string, string, string, string, unknown]
      | null;
    if (!reply) return null;
    const items = Number(Array.isArray(reply[6]) ? reply[6][reply[6].length - 1] : reply[6]);
    const capacity = Number(reply[4]);
    const errorRate = Number(reply[5]);
    const { bits, hashes } = bloomParameters(capacity, errorRate);
    return {
      tag: reply[1],
      syncedAt: Number(reply[2]),
      builtFrom: Number(reply[3]),
      capacity,
      errorRate,
      fillRatio: 1 - Math.exp((-hashes * items) / bits),
    };
  }

  async beginRebuild(key: string, spec: MembershipFilterSpec, opts: { leaseMs: number }): Promise<string | null> {
    const token = crypto.randomUUID();
    const started = await this.script(
      BEGIN, key, token, this.now(), opts.leaseMs, spec.errorRate, spec.capacity, spec.tag, GENERATION_TTL_S,
    );
    return Number(started) === 1 ? token : null;
  }

  async addToRebuild(key: string, token: string, members: readonly string[]): Promise<void> {
    for (const part of chunks(members)) {
      if (Number(await this.script(ADD_TO_REBUILD, key, token, ...part)) !== 1) throw new MembershipRebuildLostError();
    }
  }

  async commitRebuild(key: string, token: string): Promise<void> {
    if (Number(await this.script(COMMIT, key, token, GENERATION_TTL_S)) !== 1) throw new MembershipRebuildLostError();
  }

  async abortRebuild(key: string, token: string): Promise<void> {
    await this.script(ABORT, key, token);
  }

  async markSynced(key: string, syncedAt: number): Promise<void> {
    await this.script(MARK_SYNCED, key, syncedAt);
  }
}

function* chunks(members: readonly string[]): Generator<readonly string[]> {
  for (let i = 0; i < members.length; i += CHUNK) yield members.slice(i, i + CHUNK);
}

/**
 * Redis pub/sub transport for the Docker realtime hub (#354).
 *
 * Why Redis pub/sub rather than Postgres `LISTEN/NOTIFY`:
 * - Redis is already a hard dependency of the Docker runtime (cache, BullMQ,
 *   rate limiter, cron leader lock); no new moving part.
 * - `NOTIFY` payloads are capped at 8000 bytes and need a dedicated, non-pooled
 *   Postgres connection per replica held in LISTEN mode — through PgBouncer in
 *   transaction mode it does not work at all. Realtime traffic would also share
 *   the database's connection budget and WAL-adjacent locking.
 * - Both are at-most-once with no replay, so neither gives a durability
 *   guarantee the other lacks; the durable path stays the Change Feed.
 *
 * Wire format — one channel per site, `<prefix><siteId>`:
 *   {"v":1,"o":"<origin nodeId>","s":"<siteId>","k":"event"|"peer","d":<data>}
 * The receiver trusts the CHANNEL for the site, rejects a body whose `s`
 * disagrees, and drops its own messages (`o` === own node id).
 *
 * Backpressure: both connections run with `enableOfflineQueue: false`, so while
 * Redis is down a publish fails at once and is counted as dropped — nothing is
 * buffered. Reconnects use capped exponential backoff with jitter; on every
 * `ready` the subscriber re-subscribes the sites it currently needs, and the
 * hub is told those sites `resumed` (a gap in remote events is possible) so it
 * can send its sessions a resync hint.
 *
 * The subscriber connection is opened lazily, on the first `subscribeSite`: a
 * process that never serves a WebSocket (the worker role) only holds the
 * publisher connection.
 */
import Redis from 'ioredis';
import type { RealtimeTransportStatus } from '../../interfaces/realtime';
import type { RealtimeEnvelope, RealtimeTransport, RealtimeTransportSink } from './realtime';

export const DEFAULT_REALTIME_CHANNEL_PREFIX = 'lumi:realtime:site:';
/** Messages above this size are not published (and rejected on receipt). */
export const DEFAULT_REALTIME_MAX_MESSAGE_BYTES = 512 * 1024;

/** The subset of an ioredis client the transport uses (injectable for tests). */
export interface RealtimePubSubClient {
  readonly status: string;
  publish(channel: string, message: string): Promise<unknown>;
  subscribe(...channels: string[]): Promise<unknown>;
  unsubscribe(...channels: string[]): Promise<unknown>;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  quit(): Promise<unknown>;
  disconnect(): void;
  /**
   * Open a client created with `lazyConnect` (status `wait`). Optional: a
   * client without it is expected to connect on its own.
   */
  connect?(): Promise<unknown>;
}

export interface RedisRealtimeTransportOptions {
  /** Client used for PUBLISH. */
  publisher: RealtimePubSubClient;
  /** Dedicated client in subscriber mode. Must not be shared. */
  subscriber: RealtimePubSubClient;
  channelPrefix?: string;
  maxMessageBytes?: number;
  logger?: Pick<Console, 'warn' | 'info'>;
}

type State = RealtimeTransportStatus['state'];

export class RedisRealtimeTransport implements RealtimeTransport {
  private readonly publisher: RealtimePubSubClient;
  private readonly subscriber: RealtimePubSubClient;
  private readonly prefix: string;
  private readonly maxBytes: number;
  private readonly logger: Pick<Console, 'warn' | 'info'>;
  private readonly sites = new Set<string>();
  /** Sites whose channel is subscribed on the current subscriber connection. */
  private readonly readySites = new Set<string>();
  /** Sites that lost their subscription and are owed a `resumed` ready. */
  private readonly gapSites = new Set<string>();
  private subscriberEverReady = false;
  private nodeId = '';
  private sink: RealtimeTransportSink | undefined;
  private closed = false;
  private lastState: State = 'connecting';
  private counters = { publishedRemote: 0, receivedRemote: 0, droppedPublishes: 0, rejectedMessages: 0 };

  constructor(options: RedisRealtimeTransportOptions) {
    this.publisher = options.publisher;
    this.subscriber = options.subscriber;
    this.prefix = options.channelPrefix ?? DEFAULT_REALTIME_CHANNEL_PREFIX;
    this.maxBytes = options.maxMessageBytes ?? DEFAULT_REALTIME_MAX_MESSAGE_BYTES;
    this.logger = options.logger ?? console;
  }

  start(nodeId: string, sink: RealtimeTransportSink): void {
    this.nodeId = nodeId;
    this.sink = sink;
    this.subscriber.on('message', (channel, message) => this.onMessage(String(channel), String(message)));
    this.subscriber.on('ready', () => {
      this.subscriberEverReady = true;
      this.resubscribeAll();
      this.observeState();
    });
    // A dropped subscriber connection loses every subscription: whatever other
    // nodes publish until the resubscribe completes is never received.
    this.subscriber.on('close', () => this.markGap());
    // A publisher that comes up after the subscriber can now send what the
    // sites' owners wanted to send (presence sync requests).
    this.publisher.on('ready', () => this.notifyReady([...this.sites]));
    for (const client of [this.publisher, this.subscriber]) {
      // ioredis emits 'error' on every failed connect attempt; without a
      // listener that would crash the process. State changes are logged below.
      client.on('error', () => this.observeState());
      client.on('close', () => this.observeState());
      client.on('ready', () => this.observeState());
    }
    if (this.subscriber.status === 'ready') {
      this.subscriberEverReady = true;
      this.resubscribeAll();
    }
  }

  publish(siteId: string, envelope: RealtimeEnvelope): void {
    if (this.closed) return;
    let body: string;
    try {
      body = JSON.stringify({ v: 1, o: this.nodeId, s: siteId, k: envelope.kind, d: envelope.data });
    } catch {
      this.counters.droppedPublishes++;
      return;
    }
    if (Buffer.byteLength(body) > this.maxBytes || this.publisher.status !== 'ready') {
      // Never queue: an unreachable Redis must not grow memory without bound.
      this.counters.droppedPublishes++;
      this.observeState();
      return;
    }
    this.counters.publishedRemote++;
    this.publisher.publish(this.channelOf(siteId), body).catch(() => {
      this.counters.publishedRemote--;
      this.counters.droppedPublishes++;
      this.observeState();
    });
  }

  subscribeSite(siteId: string): void {
    this.sites.add(siteId);
    if (this.subscriber.status === 'wait') {
      // Lazy subscriber: first site served by this process. `ready` follows.
      this.subscriber.connect?.().catch(() => {});
      return;
    }
    // Sessions that arrive while a once-connected subscriber is down have
    // already missed remote events by the time it comes back.
    if (this.subscriber.status !== 'ready' && this.subscriberEverReady) this.gapSites.add(siteId);
    if (this.subscriber.status === 'ready') {
      // A failure here is repaired by the resubscribe on the next `ready`.
      this.subscriber
        .subscribe(this.channelOf(siteId))
        .then(() => this.notifyReady([siteId]))
        .catch(() => {});
    }
  }

  unsubscribeSite(siteId: string): void {
    this.sites.delete(siteId);
    this.readySites.delete(siteId);
    this.gapSites.delete(siteId);
    if (this.subscriber.status === 'ready') {
      this.subscriber.unsubscribe(this.channelOf(siteId)).catch(() => {});
    }
  }

  status(): Omit<RealtimeTransportStatus, 'nodeId'> {
    return { transport: 'redis', state: this.currentState(), ...this.counters };
  }

  async close(): Promise<void> {
    this.closed = true;
    this.sites.clear();
    this.readySites.clear();
    this.gapSites.clear();
    // A lazy subscriber that never connected has nothing to QUIT (and a QUIT
    // would open the connection first).
    if (this.subscriber.status === 'wait') this.subscriber.disconnect();
    await Promise.allSettled([
      this.publisher.quit(),
      this.subscriber.status === 'wait' || this.subscriber.status === 'end' ? Promise.resolve() : this.subscriber.quit(),
    ]);
  }

  private channelOf(siteId: string): string {
    return `${this.prefix}${siteId}`;
  }

  private resubscribeAll(): void {
    if (this.sites.size === 0) return;
    const sites = [...this.sites];
    this.subscriber
      .subscribe(...sites.map((s) => this.channelOf(s)))
      .then(() => this.notifyReady(sites))
      .catch(() => {});
  }

  /** Move every subscribed site to the gap set (subscriber connection lost). */
  private markGap(): void {
    if (this.closed) return;
    for (const siteId of this.readySites) this.gapSites.add(siteId);
    this.readySites.clear();
  }

  /**
   * Tell the hub these sites can exchange messages now (both links up).
   * `resumed` is set once for a site after it lost its subscription.
   */
  private notifyReady(sites: string[]): void {
    if (this.closed || this.publisher.status !== 'ready' || this.subscriber.status !== 'ready') return;
    for (const siteId of sites) {
      if (!this.sites.has(siteId)) continue;
      const resumed = this.gapSites.delete(siteId);
      this.readySites.add(siteId);
      this.sink?.siteReady?.(siteId, { resumed });
    }
  }

  private currentState(): State {
    const p = this.publisher.status;
    // An idle lazy subscriber (no site served yet) is not a fault.
    const s = this.subscriber.status === 'wait' ? 'ready' : this.subscriber.status;
    if (p === 'ready' && s === 'ready') return 'connected';
    if (this.lastState === 'connecting' && (p === 'connecting' || p === 'connect' || p === 'wait')) {
      return 'connecting';
    }
    return 'disconnected';
  }

  /** Log every connected ↔ disconnected transition once — loud, not silent. */
  private observeState(): void {
    if (this.closed) return;
    const state = this.currentState();
    if (state === this.lastState) return;
    const prev = this.lastState;
    this.lastState = state;
    if (state === 'disconnected') {
      this.logger.warn(
        '[realtime/redis] Redis pub/sub unreachable — cross-replica realtime is DOWN; ' +
          'events still reach sessions on this replica, cross-replica events are dropped until it reconnects',
      );
    } else if (state === 'connected' && prev !== 'connecting') {
      this.logger.info('[realtime/redis] Redis pub/sub reconnected — cross-replica realtime restored');
    }
  }

  private onMessage(channel: string, message: string): void {
    if (!this.sink || this.closed || !channel.startsWith(this.prefix)) return;
    const siteId = channel.slice(this.prefix.length);
    if (Buffer.byteLength(message) > this.maxBytes) {
      this.counters.rejectedMessages++;
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(message);
    } catch {
      this.counters.rejectedMessages++;
      return;
    }
    const m = parsed as { v?: unknown; o?: unknown; s?: unknown; k?: unknown; d?: unknown };
    if (
      m === null ||
      typeof m !== 'object' ||
      m.v !== 1 ||
      typeof m.o !== 'string' ||
      // Site isolation: the body must name the channel's site.
      m.s !== siteId ||
      (m.k !== 'event' && m.k !== 'peer') ||
      (m.k === 'event' && !isEventLike(m.d))
    ) {
      this.counters.rejectedMessages++;
      return;
    }
    // Only sites this node still serves (an unsubscribe can race a message).
    if (!this.sites.has(siteId)) return;
    if (m.o === this.nodeId) return; // skip-echo (the hub checks again)
    this.counters.receivedRemote++;
    this.sink.receive(siteId, m.o, { kind: m.k, data: m.d });
  }
}

function isEventLike(d: unknown): boolean {
  if (d === null || typeof d !== 'object') return false;
  const e = d as { type?: unknown; plane?: unknown };
  return (e.type === 'event' || e.type === 'notification') && (e.plane === 'studio' || e.plane === 'public');
}

/** Capped exponential backoff with jitter for ioredis `retryStrategy`. */
export function realtimeRetryDelay(times: number, baseMs = 200, maxMs = 10_000): number {
  const exp = Math.min(maxMs, baseMs * 2 ** Math.max(0, times - 1));
  return Math.round(exp / 2 + Math.random() * (exp / 2));
}

export interface RealtimeTransportEnvOptions {
  logger?: Pick<Console, 'warn' | 'info'>;
  /**
   * Override client construction (tests). `lazy` is `true` for the subscriber,
   * which the transport opens with `connect()` on the first site subscription.
   */
  createClient?: (url: string, lazy: boolean) => RealtimePubSubClient;
}

/**
 * Choose the realtime transport from the environment:
 *
 * - `LUMIBASE_REALTIME_TRANSPORT=memory` → in-process only (one replica).
 * - `LUMIBASE_REALTIME_TRANSPORT=redis` → Redis; warns loudly when `REDIS_URL`
 *   is missing and falls back to in-process.
 * - unset / `auto` → Redis when `REDIS_URL` is set, otherwise in-process.
 *
 * Returns `null` when the hub should stay in-process.
 */
export function createRealtimeTransportFromEnv(
  env: Record<string, string | undefined>,
  options: RealtimeTransportEnvOptions = {},
): RedisRealtimeTransport | null {
  const logger = options.logger ?? console;
  const mode = (env.LUMIBASE_REALTIME_TRANSPORT || 'auto').toLowerCase();
  const url = env.REDIS_URL;
  if (mode === 'memory') {
    logger.info('[realtime] transport=memory — realtime fan-out is in-process (single replica only)');
    return null;
  }
  if (mode !== 'auto' && mode !== 'redis') {
    logger.warn(`[realtime] Invalid LUMIBASE_REALTIME_TRANSPORT="${mode}" — expected auto|redis|memory; using auto`);
  }
  if (!url) {
    const msg =
      '[realtime] REDIS_URL unset — realtime fan-out is in-process; with more than one replica, ' +
      'clients connected to another replica will miss events';
    if (mode === 'redis') logger.warn(msg);
    else logger.info(msg);
    return null;
  }
  const make =
    options.createClient ??
    ((u: string, lazy: boolean) =>
      new Redis(u, {
        enableOfflineQueue: false,
        maxRetriesPerRequest: 0,
        autoResubscribe: false,
        lazyConnect: lazy,
        retryStrategy: (times: number) => realtimeRetryDelay(times),
      }) as unknown as RealtimePubSubClient);
  return new RedisRealtimeTransport({
    publisher: make(url, false),
    // Opened on the first site subscription (see `subscribeSite`).
    subscriber: make(url, true),
    channelPrefix: env.LUMIBASE_REALTIME_CHANNEL_PREFIX || DEFAULT_REALTIME_CHANNEL_PREFIX,
    logger,
  });
}

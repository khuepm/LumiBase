/**
 * Postgres `LISTEN/NOTIFY` transport for the Docker realtime hub (#354).
 *
 * The fallback for deployments that run several replicas without Redis. It
 * implements the same {@link RealtimeTransport} contract as the Redis
 * transport, so the hub, presence sync and the resync hint work unchanged.
 *
 * Channels — one per site, `lumi_rt_<hash>`. A channel name is an SQL
 * identifier (63 bytes at most) and site ids are free-form, so the name is a
 * hash of `<prefix><siteId>`; the receiver knows which site it listened for and
 * rejects a body that names another one.
 *
 * Payload limit — `NOTIFY` refuses payloads of 8000 bytes or more. A message
 * that fits is sent inline:
 *   {"v":1,"o":"<origin nodeId>","s":"<siteId>","k":"event"|"peer","d":<data>}
 * A larger one is written to `lumibase_realtime_relay` and only a reference
 * travels on the channel:
 *   {"v":1,"o":"<origin>","s":"<siteId>","k":"event"|"peer","ref":"<row id>"}
 * The insert and the `pg_notify` run in ONE transaction: Postgres delivers a
 * notification at commit, so a listener can never see a reference before its
 * row. Rows are short-lived (pruned per site on the next large publish).
 *
 * Connections — `LISTEN` needs a session of its own, so postgres.js holds one
 * dedicated connection for it; publishes use a small pool. Neither works
 * through a pooler in transaction mode (PgBouncer): point
 * `LUMIBASE_REALTIME_DATABASE_URL` at a direct connection in that setup.
 *
 * Reconnects — postgres.js re-issues every `LISTEN` with backoff when the
 * listening connection drops. Notifications sent in between are lost (the
 * transport is at-most-once, like Redis pub/sub), so the first `LISTEN` that
 * succeeds afterwards reports the site as `resumed` and the hub sends its
 * sessions a resync hint.
 *
 * Ordering — a site's publishes are sent one after another and its incoming
 * messages are delivered in arrival order, so a replica sees one publisher's
 * events for a site in the order they were published.
 *
 * Backpressure — nothing is buffered without bound: at most
 * `maxPendingPublishes` publishes may be in flight; beyond that, and whenever
 * a send fails, the message is dropped and counted.
 */
import { createHash, randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import type { RealtimeTransportStatus } from '../../interfaces/realtime';
import { setSiteScopeInTransaction } from '../../scoped-sql';
import type { RealtimeEnvelope, RealtimeTransport, RealtimeTransportSink } from './realtime';

export const DEFAULT_PG_REALTIME_CHANNEL_PREFIX = 'lumi:realtime:site:';
/** Largest body sent inline. `NOTIFY` fails at 8000 bytes; leave headroom. */
export const PG_NOTIFY_MAX_INLINE_BYTES = 7600;
/** Messages above this size are not published (and rejected on receipt). */
export const DEFAULT_PG_REALTIME_MAX_MESSAGE_BYTES = 512 * 1024;
/** Relay rows older than this are removed on the next large publish of the site. */
export const PG_RELAY_TTL_SECONDS = 60;

const RELAY_TABLE = 'lumibase_realtime_relay';

export interface PostgresRealtimeTransportOptions {
  /**
   * postgres.js client used for `LISTEN`, `pg_notify` and the relay table. Must
   * be a direct connection (or a session-mode pooler).
   */
  sql: postgres.Sql;
  /** End `sql` on `close()`. Default `true`. */
  ownsSql?: boolean;
  channelPrefix?: string;
  maxInlineBytes?: number;
  maxMessageBytes?: number;
  /** Publishes allowed in flight before new ones are dropped. Default 256. */
  maxPendingPublishes?: number;
  /** Delay before a failed first `LISTEN` or connectivity probe is retried. */
  retryDelayMs?: (attempt: number) => number;
  logger?: Pick<Console, 'warn' | 'info'>;
}

type State = RealtimeTransportStatus['state'];

interface SiteListener {
  /** Bumped on unsubscribe, so a late callback of an old listen is ignored. */
  token: number;
  listening: boolean;
  everListened: boolean;
  unlisten?: () => Promise<void>;
  retry?: ReturnType<typeof setTimeout>;
  /** Serializes deliveries of the site, so a referenced message keeps its place. */
  chain: Promise<void>;
}

interface WireMessage {
  v: 1;
  o: string;
  s: string;
  k: 'event' | 'peer';
  d?: unknown;
  ref?: string;
}

export class PostgresRealtimeTransport implements RealtimeTransport {
  private readonly sql: postgres.Sql;
  private readonly ownsSql: boolean;
  private readonly prefix: string;
  private readonly maxInline: number;
  private readonly maxBytes: number;
  private readonly maxPending: number;
  private readonly retryDelay: (attempt: number) => number;
  private readonly logger: Pick<Console, 'warn' | 'info'>;
  private readonly sites = new Map<string, SiteListener>();
  /** Tail of each site's in-flight publishes (keeps a site's order). */
  private readonly sendChains = new Map<string, Promise<void>>();
  private nodeId = '';
  private sink: RealtimeTransportSink | undefined;
  private closed = false;
  private tokens = 0;
  private pending = 0;
  /** Result of the last statement sent on the publish pool. */
  private publisherUp: boolean | null = null;
  private probeTimer: ReturnType<typeof setTimeout> | undefined;
  private lastState: State = 'connecting';
  private counters = { publishedRemote: 0, receivedRemote: 0, droppedPublishes: 0, rejectedMessages: 0 };

  constructor(options: PostgresRealtimeTransportOptions) {
    this.sql = options.sql;
    this.ownsSql = options.ownsSql ?? true;
    this.prefix = options.channelPrefix ?? DEFAULT_PG_REALTIME_CHANNEL_PREFIX;
    this.maxInline = Math.min(options.maxInlineBytes ?? PG_NOTIFY_MAX_INLINE_BYTES, 7900);
    this.maxBytes = options.maxMessageBytes ?? DEFAULT_PG_REALTIME_MAX_MESSAGE_BYTES;
    this.maxPending = options.maxPendingPublishes ?? 256;
    this.retryDelay = options.retryDelayMs ?? pgRealtimeRetryDelay;
    this.logger = options.logger ?? console;
  }

  start(nodeId: string, sink: RealtimeTransportSink): void {
    this.nodeId = nodeId;
    this.sink = sink;
    this.probe(0);
  }

  publish(siteId: string, envelope: RealtimeEnvelope): void {
    if (this.closed) return;
    let body: string;
    try {
      body = JSON.stringify({ v: 1, o: this.nodeId, s: siteId, k: envelope.kind, d: envelope.data } satisfies WireMessage);
    } catch {
      this.counters.droppedPublishes++;
      return;
    }
    const bytes = Buffer.byteLength(body);
    // Never queue without bound: an unreachable database must not grow memory.
    if (bytes > this.maxBytes || this.pending >= this.maxPending || this.publisherUp === false) {
      this.counters.droppedPublishes++;
      // A publish is also the cheapest moment to notice the database is back.
      if (this.publisherUp === false && this.pending === 0) this.probe(0);
      return;
    }
    this.pending++;
    this.counters.publishedRemote++;
    // One site's messages are sent one after another: two statements on two
    // pooled connections could otherwise commit, and be notified, out of order.
    const previous = this.sendChains.get(siteId) ?? Promise.resolve();
    const send = previous.then(() =>
      bytes <= this.maxInline ? this.sendInline(siteId, body) : this.sendReference(siteId, envelope.kind, body),
    );
    const settled = send.then(
      () => {},
      () => {},
    );
    this.sendChains.set(siteId, settled);
    void settled.then(() => {
      if (this.sendChains.get(siteId) === settled) this.sendChains.delete(siteId);
    });
    send.then(
      () => {
        this.pending--;
        this.setPublisher(true);
      },
      () => {
        this.pending--;
        this.counters.publishedRemote--;
        this.counters.droppedPublishes++;
        this.setPublisher(false);
      },
    );
  }

  subscribeSite(siteId: string): void {
    if (this.closed || this.sites.has(siteId)) return;
    const entry: SiteListener = { token: ++this.tokens, listening: false, everListened: false, chain: Promise.resolve() };
    this.sites.set(siteId, entry);
    this.listen(siteId, entry, 0);
  }

  unsubscribeSite(siteId: string): void {
    const entry = this.sites.get(siteId);
    if (!entry) return;
    this.sites.delete(siteId);
    entry.token = -1;
    if (entry.retry) clearTimeout(entry.retry);
    void entry.unlisten?.().catch(() => {});
  }

  status(): Omit<RealtimeTransportStatus, 'nodeId'> {
    return { transport: 'postgres', state: this.currentState(), ...this.counters };
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.probeTimer) clearTimeout(this.probeTimer);
    const entries = [...this.sites.values()];
    this.sites.clear();
    for (const entry of entries) {
      entry.token = -1;
      if (entry.retry) clearTimeout(entry.retry);
    }
    await Promise.allSettled(entries.map((e) => e.unlisten?.()));
    if (this.ownsSql) await this.sql.end({ timeout: 2 }).catch(() => {});
  }

  /** `NOTIFY` channel of a site: a fixed-length identifier, whatever the id. */
  channelOf(siteId: string): string {
    return `lumi_rt_${createHash('sha256').update(`${this.prefix}${siteId}`).digest('hex').slice(0, 40)}`;
  }

  // ─── Publishing ───────────────────────────────────────────────────────────

  private async sendInline(siteId: string, body: string): Promise<void> {
    await this.sql.notify(this.channelOf(siteId), body);
  }

  /**
   * Store the body and notify its reference, atomically. `app.site_id` is set
   * for the transaction so the statements pass the table's `site_isolation`
   * policy on a role that is subject to RLS.
   */
  private async sendReference(siteId: string, kind: RealtimeEnvelope['kind'], body: string): Promise<void> {
    const id = randomUUID();
    const reference = JSON.stringify({ v: 1, o: this.nodeId, s: siteId, k: kind, ref: id } satisfies WireMessage);
    const channel = this.channelOf(siteId);
    await this.sql.begin(async (tx) => {
      await setSiteScopeInTransaction(tx, siteId);
      await tx`delete from ${tx(RELAY_TABLE)} where site_id = ${siteId} and created_at < now() - make_interval(secs => ${PG_RELAY_TTL_SECONDS})`;
      await tx`insert into ${tx(RELAY_TABLE)} (id, site_id, origin, body) values (${id}, ${siteId}, ${this.nodeId}, ${body})`;
      await tx`select pg_notify(${channel}, ${reference})`;
    });
  }

  // ─── Listening ────────────────────────────────────────────────────────────

  private listen(siteId: string, entry: SiteListener, attempt: number): void {
    const token = entry.token;
    const current = () => !this.closed && this.sites.get(siteId) === entry && entry.token === token;
    this.sql
      .listen(
        this.channelOf(siteId),
        (payload) => {
          if (current()) this.onNotify(siteId, entry, payload);
        },
        () => {
          // First LISTEN and every re-LISTEN after the connection dropped.
          if (!current()) return;
          const resumed = entry.everListened;
          entry.listening = true;
          entry.everListened = true;
          this.observeState();
          this.sink?.siteReady?.(siteId, { resumed });
        },
        () => {
          // The listening connection is gone; postgres.js retries with backoff.
          if (!current()) return;
          entry.listening = false;
          this.observeState();
        },
      )
      .then(
        (result) => {
          const unlisten = (result as { unlisten?: () => Promise<void> }).unlisten;
          if (current()) entry.unlisten = unlisten;
          else void unlisten?.().catch(() => {});
        },
        () => {
          // The first LISTEN failed (database down at subscribe time): postgres.js
          // does not retry that one, so we do.
          if (!current()) return;
          entry.listening = false;
          // Sessions are already waiting: what other replicas publish meanwhile is lost.
          entry.everListened = true;
          this.observeState();
          entry.retry = setTimeout(() => {
            entry.retry = undefined;
            if (current()) this.listen(siteId, entry, attempt + 1);
          }, this.retryDelay(attempt + 1));
          entry.retry.unref?.();
        },
      );
  }

  private onNotify(siteId: string, entry: SiteListener, payload: string): void {
    const message = this.parse(siteId, payload);
    if (!message) {
      this.counters.rejectedMessages++;
      return;
    }
    if (message.o === this.nodeId) return; // skip-echo (the hub checks again)
    entry.chain = entry.chain
      .then(async () => {
        const resolved = message.ref === undefined ? message : await this.resolveReference(siteId, message);
        if (!resolved) {
          this.counters.rejectedMessages++;
          return;
        }
        if (this.closed || this.sites.get(siteId) !== entry) return;
        this.counters.receivedRemote++;
        this.sink?.receive(siteId, resolved.o, { kind: resolved.k, data: resolved.d });
      })
      .catch(() => {
        this.counters.rejectedMessages++;
      });
  }

  /** Load the stored body a reference points at; `null` when gone or invalid. */
  private async resolveReference(siteId: string, reference: WireMessage): Promise<WireMessage | null> {
    const rows = await this.sql.begin(async (tx) => {
      await setSiteScopeInTransaction(tx, siteId);
      return tx<{ body: string }[]>`select body from ${tx(RELAY_TABLE)} where id = ${reference.ref ?? ''} and site_id = ${siteId} limit 1`;
    });
    const body = rows[0]?.body;
    if (typeof body !== 'string') return null;
    const stored = this.parse(siteId, body);
    // The row must be the message the reference announced: same origin and
    // kind, and a body of its own (never another reference).
    if (!stored || stored.ref !== undefined || stored.o !== reference.o || stored.k !== reference.k) return null;
    return stored;
  }

  private parse(siteId: string, raw: string): WireMessage | null {
    if (Buffer.byteLength(raw) > this.maxBytes) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    if (parsed === null || typeof parsed !== 'object') return null;
    const m = parsed as Partial<WireMessage>;
    if (m.v !== 1 || typeof m.o !== 'string') return null;
    // Site isolation: the body must name the site this channel was listened for.
    if (m.s !== siteId) return null;
    if (m.k !== 'event' && m.k !== 'peer') return null;
    if (m.ref !== undefined) return typeof m.ref === 'string' && m.ref.length <= 64 ? (m as WireMessage) : null;
    if (m.k === 'event' && !isEventLike(m.d)) return null;
    return m as WireMessage;
  }

  // ─── State ────────────────────────────────────────────────────────────────

  /** Check the publish pool; on failure keep checking with backoff. */
  private probe(attempt: number): void {
    if (this.closed || this.probeTimer) return;
    this.sql`select 1`.then(
      () => this.setPublisher(true),
      () => {
        this.setPublisher(false);
        if (this.closed) return;
        this.probeTimer = setTimeout(() => {
          this.probeTimer = undefined;
          this.probe(attempt + 1);
        }, this.retryDelay(attempt + 1));
        this.probeTimer.unref?.();
      },
    );
  }

  private setPublisher(up: boolean): void {
    if (this.closed) return;
    const was = this.publisherUp;
    this.publisherUp = up;
    if (!up && was !== false) this.probe(0);
    this.observeState();
  }

  private currentState(): State {
    if (this.publisherUp === null) return 'connecting';
    if (!this.publisherUp) return 'disconnected';
    for (const entry of this.sites.values()) {
      if (!entry.listening) return entry.everListened ? 'disconnected' : 'connecting';
    }
    return 'connected';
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
        '[realtime/postgres] LISTEN/NOTIFY link is down — cross-replica realtime is DOWN; ' +
          'events still reach sessions on this replica, cross-replica events are dropped until it reconnects',
      );
    } else if (state === 'connected' && prev === 'disconnected') {
      this.logger.info('[realtime/postgres] LISTEN/NOTIFY link restored — cross-replica realtime is back');
    }
  }
}

function isEventLike(d: unknown): boolean {
  if (d === null || typeof d !== 'object') return false;
  const e = d as { type?: unknown; plane?: unknown };
  return (e.type === 'event' || e.type === 'notification') && (e.plane === 'studio' || e.plane === 'public');
}

/** Capped exponential backoff with jitter. */
export function pgRealtimeRetryDelay(attempt: number, baseMs = 250, maxMs = 10_000): number {
  const exp = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.round(exp / 2 + Math.random() * (exp / 2));
}

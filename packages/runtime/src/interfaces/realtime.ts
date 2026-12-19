/**
 * Realtime provider — runtime-agnostic fan-out for WebSocket events.
 *
 * ADR-002: business logic (ItemService, notification services) must publish
 * through this interface and never touch a `DurableObjectNamespace` directly.
 *
 * - Cloudflare adapter → forwards to the `SiteRoom` Durable Object stub.
 * - Docker adapter     → in-process pub/sub hub backing a Node WebSocket server;
 *                        with `REDIS_URL` set it also fans out across replicas
 *                        over Redis pub/sub (#354), otherwise single-node.
 *
 * The event shape is kept structural here (`RealtimeEventLike`) so the runtime
 * package does not need to depend on `@lumibase/contracts`. The canonical schema
 * lives in `@lumibase/contracts` (`realtimeEventSchema`) and is structurally
 * compatible with this type.
 */

/** Which realtime plane an event belongs to (see @lumibase/contracts protocol). */
export type RealtimePlane = 'studio' | 'public';

/** Recipient selector — OR-combined; empty means broadcast-by-collection. */
export interface RealtimeTargetLike {
  userId?: string;
  subjectId?: string;
  channel?: string;
}

/** Structural mirror of `@lumibase/contracts` `RealtimeEvent`. */
export interface RealtimeEventLike {
  type: 'event' | 'notification';
  plane: RealtimePlane;
  target?: RealtimeTargetLike;
  collection?: string;
  action?: 'create' | 'update' | 'delete';
  itemId?: string;
  payload: unknown;
  actorUserId?: string;
  /** Per-permission-group variants (#353); see `realtimeEventSchema.masked`. */
  masked?: {
    pv: number;
    variants: Array<{ action: 'create' | 'update' | 'delete'; payload: unknown }>;
    groups: Record<string, number>;
  };
  /** Co-editing frame (#854); see `realtimeEventSchema.doc` in @lumibase/contracts. */
  doc?: { id?: string; generation: number; update?: string; reset?: boolean; regrant?: boolean; originSessionId?: string };
}

/**
 * Cross-node transport state of a realtime hub (#354). Docker only — the
 * Cloudflare `SiteRoom` is already the single fan-out point and reports none.
 */
export interface RealtimeTransportStatus {
  /**
   * `in-process`: this process only. `redis` / `postgres`: fan-out across
   * replicas over Redis pub/sub or Postgres `LISTEN/NOTIFY`.
   */
  transport: 'in-process' | 'redis' | 'postgres';
  /** `local` for in-process; otherwise the state of the transport's link. */
  state: 'local' | 'connecting' | 'connected' | 'disconnected';
  /** This hub's node identity (used for skip-echo). */
  nodeId: string;
  /** Envelopes sent to other nodes. */
  publishedRemote: number;
  /** Envelopes received from other nodes (after skip-echo). */
  receivedRemote: number;
  /** Cross-node publishes dropped (transport down or message too large). */
  droppedPublishes: number;
  /** Received messages rejected (malformed, oversized, wrong channel). */
  rejectedMessages: number;
}

export interface RealtimeProvider {
  /**
   * Fan-out an event to the realtime hub for a site. Non-critical: callers rely
   * on this never throwing into the mutation path — adapters log and swallow
   * transport errors.
   */
  publish(siteId: string, event: RealtimeEventLike): Promise<void>;

  /**
   * Whether realtime fan-out is actually wired for this runtime. `false` means
   * publish() is a no-op (e.g. Cloudflare without the SITE_ROOM binding).
   */
  isAvailable(): boolean;

  /**
   * Cross-node transport state, for health checks. Optional: only the Docker
   * provider implements it.
   */
  transportStatus?(): RealtimeTransportStatus;
}

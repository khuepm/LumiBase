import { agentRuns, type Database } from '@lumibase/database';
import { and, asc, eq, sql } from 'drizzle-orm';
import { canonicalize } from './constitution-service';

/**
 * Server-initiated half of the MCP Streamable HTTP transport (#347): the SSE
 * stream behind `GET /api/v1/mcp`.
 *
 * ── The Workers story: a per-request stream over database state ─────────────
 * The stream is NOT backed by the realtime hub (SiteRoom Durable Object /
 * in-process Node hub). Each open stream re-reads two pieces of tenant state
 * every {@link MCP_STREAM_POLL_MS} and emits a notification when they moved:
 *
 *   • the site's tool registry fingerprint → `notifications/tools/list_changed`
 *   • the caller's prompt list fingerprint → `notifications/prompts/list_changed`
 *   • the caller's resource list fingerprint → `notifications/resources/list_changed`
 *   • `agent_runs` of this caller that changed  → `notifications/progress`
 *
 * Why not the hub: a push from the hub needs (a) a second SSE implementation
 * per runtime, (b) multi-node fan-out on Docker, which the in-process hub does
 * not have yet — a stream on node B would silently miss a change made through
 * node A — and (c) an MCP-specific event log to replay from for
 * `Last-Event-ID`. Reading state has none of these needs: it runs the same on
 * Workers and on any number of Docker nodes, it sees changes made by any path
 * (another node, a migration, a direct row edit), and it keeps the "no
 * MCP-specific tables" invariant.
 *
 * ── Resumption ──────────────────────────────────────────────────────────────
 * Because events are derived from state, the event id is simply the cursor the
 * stream had reached: the registry fingerprint it last reported and the
 * `updated_at` high-water mark of the runs it has reported. `Last-Event-ID`
 * hands that cursor back and the stream continues from it — a registry change
 * or a run transition that happened while the client was away is reported on
 * reconnect. What is NOT replayed: intermediate states. A registry that
 * changed twice reports once; a run that moved twice reports its current
 * status. Both notifications mean "re-read", so nothing is lost by that.
 *
 * ── Limits ──────────────────────────────────────────────────────────────────
 *   • Latency is the poll interval (5 s), not push.
 *   • A stream closes itself after {@link MCP_STREAM_MAX_MS} (5 min); the
 *     client reconnects with `Last-Event-ID`. This bounds how long a revoked
 *     token keeps a stream and how much one Workers request can cost.
 *   • Each open stream costs two small queries per interval.
 *   • The cursor is client-supplied and untrusted: it only selects which of the
 *     caller's own notifications are re-sent; authorization is re-derived from
 *     the token on every connection.
 */

export const MCP_STREAM_POLL_MS = 5_000;
export const MCP_STREAM_MAX_MS = 5 * 60_000;
/** A cursor older than this is treated as "now": no flood from an ancient id. */
export const MCP_STREAM_MAX_LOOKBACK_MS = 24 * 60 * 60_000;
/** Most run transitions reported by one poll. */
export const MCP_STREAM_RUN_BATCH = 100;

const TERMINAL_RUN_STATUSES = new Set(['succeeded', 'failed', 'cancelled']);

// ── Cursor (the SSE event id) ────────────────────────────────────────────────

export interface McpStreamCursor {
  /** Registry fingerprint last reported; `null` before the first read. */
  tools: string | null;
  /**
   * Prompt-list fingerprint last reported; `null` before the first read, and
   * after resuming from a version-1 cursor (issued before prompts were
   * watched), which therefore takes the current list as its baseline.
   */
  prompts: string | null;
  /**
   * Resource-list fingerprint last reported (#1363); `null` before the first
   * read, and after resuming from a cursor issued before resources were
   * watched (version 1 or 2), which takes the current list as its baseline.
   */
  resources: string | null;
  /** High-water mark (epoch ms) of reported run changes. */
  runs: number;
}

export type ReportedCursor = McpStreamCursor & { tools: string; prompts: string; resources: string };

const CURSOR_V1 = /^1-([0-9a-f]{16})-(\d{1,15})$/;
const CURSOR_V2 = /^2-([0-9a-f]{16})-([0-9a-f]{16})-(\d{1,15})$/;
const CURSOR_V3 = /^3-([0-9a-f]{16})-([0-9a-f]{16})-([0-9a-f]{16})-(\d{1,15})$/;

export function encodeCursor(cursor: ReportedCursor): string {
  return `3-${cursor.tools}-${cursor.prompts}-${cursor.resources}-${cursor.runs}`;
}

/** `null` for anything that is not a cursor this server issued the shape of. */
export function decodeCursor(raw: string | null | undefined): (McpStreamCursor & { tools: string }) | null {
  const value = typeof raw === 'string' ? raw.trim() : '';
  const v3 = CURSOR_V3.exec(value);
  if (v3) {
    const runs = Number(v3[4]);
    return Number.isSafeInteger(runs) ? { tools: v3[1]!, prompts: v3[2]!, resources: v3[3]!, runs } : null;
  }
  const v2 = CURSOR_V2.exec(value);
  if (v2) {
    const runs = Number(v2[3]);
    return Number.isSafeInteger(runs) ? { tools: v2[1]!, prompts: v2[2]!, resources: null, runs } : null;
  }
  const v1 = CURSOR_V1.exec(value);
  if (!v1) return null;
  const runs = Number(v1[2]);
  return Number.isSafeInteger(runs) ? { tools: v1[1]!, prompts: null, resources: null, runs } : null;
}

// ── Registry fingerprint ─────────────────────────────────────────────────────

/** The fields of a tool whose change a client should re-list for. */
export interface FingerprintedTool {
  name: string;
  description: string;
  enabled: boolean;
  inputSchema?: Record<string, unknown>;
  riskPolicy?: { level: string };
}

const byName = <T extends { name: string }>(a: T, b: T) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

async function fingerprint(state: unknown): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalize(state)));
  return [...new Uint8Array(digest).slice(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Order-independent 64-bit fingerprint of a tool registry's visible state. */
export async function toolRegistryFingerprint(tools: readonly FingerprintedTool[]): Promise<string> {
  return fingerprint(
    [...tools].sort(byName).map((tool) => ({
      name: tool.name,
      description: tool.description,
      enabled: tool.enabled,
      inputSchema: tool.inputSchema ?? {},
      risk: tool.riskPolicy?.level ?? 'safe',
    })),
  );
}

/** The fields of a listed prompt whose change a client should re-list for. */
export interface FingerprintedPrompt {
  name: string;
  title?: string;
  description?: string;
  arguments?: ReadonlyArray<{ name: string; description?: string; required?: boolean }>;
}

/**
 * Order-independent 64-bit fingerprint of the prompt list one caller is
 * offered — exactly what `prompts/list` returns to it. A prompt body edit is
 * not a list change (`prompts/get` reads it fresh); a prompt appearing,
 * disappearing (archived, shared or unshared, a capability gained or lost) or
 * changing its listed arguments is.
 */
export async function promptListFingerprint(prompts: readonly FingerprintedPrompt[]): Promise<string> {
  return fingerprint(
    [...prompts].sort(byName).map((prompt) => ({
      name: prompt.name,
      title: prompt.title ?? null,
      description: prompt.description ?? null,
      arguments: (prompt.arguments ?? []).map((a) => ({ name: a.name, description: a.description ?? null, required: a.required ?? false })),
    })),
  );
}

/** The fields of a listed resource whose change a client should re-list for. */
export interface FingerprintedResource {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
}

/**
 * Order-independent 64-bit fingerprint of the resource list one caller is
 * offered — what `resources/list` returns to it (#1363). A collection added,
 * removed or renamed, an extension resource appearing or disappearing, or the
 * caller gaining or losing the capability a resource needs moves it. A change
 * to a resource's body does not: that is `notifications/resources/updated`.
 */
export async function resourceListFingerprint(resources: readonly FingerprintedResource[]): Promise<string> {
  return fingerprint(
    [...resources]
      .sort((a, b) => (a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : 0))
      .map((resource) => ({
        uri: resource.uri,
        name: resource.name,
        title: resource.title ?? null,
        description: resource.description ?? null,
        mimeType: resource.mimeType ?? null,
      })),
  );
}

// ── Run progress ─────────────────────────────────────────────────────────────

/** What a `tools/call` records on its run so the stream can report it (#347). */
export interface McpRunWatch {
  /** The client's `_meta.progressToken`, echoed on every progress notification. */
  progressToken: string | number;
  /** Stable key of the principal that made the call; see {@link mcpPrincipalKey}. */
  principal: string;
}

/** `user:<id>` / `api_key:<id>`; `null` for a principal with no stable identity. */
export function mcpPrincipalKey(
  ref: { type: 'user'; userId: string } | { type: 'api_key'; apiKeyId: string } | { type: string } | null,
): string | null {
  if (!ref) return null;
  if (ref.type === 'user' && 'userId' in ref) return `user:${ref.userId}`;
  if (ref.type === 'api_key' && 'apiKeyId' in ref) return `api_key:${ref.apiKeyId}`;
  return null;
}

/** A client `_meta.progressToken` worth storing: a short string or a safe integer. */
export function parseProgressToken(body: unknown): string | number | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const request = body as { method?: unknown; params?: { _meta?: { progressToken?: unknown } } };
  if (request.method !== 'tools/call') return null;
  const token = request.params?._meta?.progressToken;
  if (typeof token === 'string') return token.length > 0 && token.length <= 200 ? token : null;
  return typeof token === 'number' && Number.isSafeInteger(token) ? token : null;
}

export interface RunChange {
  runId: string;
  status: string;
  progressToken: string | number;
  startedAt: Date;
  updatedAt: Date;
  finishedAt: Date | null;
}

/**
 * Runs this principal started through `tools/call` with a progress token that
 * changed after `sinceMs`, oldest change first. Compared at millisecond
 * precision because the cursor travels as epoch ms: a microsecond tail on
 * `updated_at` must not make a reported run look new forever.
 */
export async function runChangesSince(
  db: Database,
  siteId: string,
  principal: string,
  sinceMs: number,
): Promise<RunChange[]> {
  const rows = await db
    .select({
      id: agentRuns.id,
      status: agentRuns.status,
      metrics: agentRuns.metrics,
      startedAt: agentRuns.startedAt,
      updatedAt: agentRuns.updatedAt,
      finishedAt: agentRuns.finishedAt,
    })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.siteId, siteId),
        sql`${agentRuns.metrics} -> 'mcp' ->> 'principal' = ${principal}`,
        sql`date_trunc('milliseconds', ${agentRuns.updatedAt}) > ${new Date(sinceMs).toISOString()}::timestamp`,
      ),
    )
    .orderBy(asc(agentRuns.updatedAt))
    .limit(MCP_STREAM_RUN_BATCH);
  const changes: RunChange[] = [];
  for (const row of rows) {
    const token = (row.metrics as { mcp?: { progressToken?: unknown } } | null)?.mcp?.progressToken;
    if (typeof token !== 'string' && typeof token !== 'number') continue;
    changes.push({
      runId: row.id,
      status: row.status,
      progressToken: token,
      startedAt: row.startedAt,
      updatedAt: row.updatedAt,
      finishedAt: row.finishedAt,
    });
  }
  return changes;
}

// ── Poll step (pure over its source) ─────────────────────────────────────────

export interface McpStreamSource {
  toolsFingerprint(): Promise<string>;
  /** The caller's prompt-list fingerprint (see {@link promptListFingerprint}). */
  promptsFingerprint(): Promise<string>;
  /** The caller's resource-list fingerprint (see {@link resourceListFingerprint}). */
  resourcesFingerprint(): Promise<string>;
  runChanges(sinceMs: number): Promise<RunChange[]>;
}

export interface McpNotification {
  jsonrpc: '2.0';
  method: string;
  params?: Record<string, unknown>;
}

export interface McpStreamEvent {
  /** The cursor after this event — what `Last-Event-ID` will carry. */
  id: string;
  message: McpNotification;
}

function progressNotification(change: RunChange): McpNotification {
  // MCP requires `progress` to increase with every notification of a token:
  // milliseconds from the run's start to this change does, and needs no counter.
  const progress = Math.max(0, change.updatedAt.getTime() - change.startedAt.getTime());
  const terminal = TERMINAL_RUN_STATUSES.has(change.status);
  return {
    jsonrpc: '2.0',
    method: 'notifications/progress',
    params: {
      progressToken: change.progressToken,
      progress,
      // `progress === total` is how a client reads "finished".
      ...(terminal ? { total: progress } : {}),
      message: change.status,
      _meta: {
        'lumibase/run': {
          runId: change.runId,
          status: change.status,
          ...(change.finishedAt ? { finishedAt: change.finishedAt.toISOString() } : {}),
        },
      },
    },
  };
}

/**
 * One poll: what to send for the state as it is now, and the cursor after it.
 * A `cursor.tools` of `null` is a fresh stream — the current fingerprint
 * becomes the baseline and is not reported as a change.
 */
export async function pollMcpStream(
  source: McpStreamSource,
  cursor: McpStreamCursor,
): Promise<{ events: McpStreamEvent[]; cursor: ReportedCursor }> {
  const events: McpStreamEvent[] = [];
  const [tools, prompts, resources] = await Promise.all([
    source.toolsFingerprint(), source.promptsFingerprint(), source.resourcesFingerprint(),
  ]);
  const next: ReportedCursor = {
    tools: cursor.tools ?? tools,
    prompts: cursor.prompts ?? prompts,
    resources: cursor.resources ?? resources,
    runs: cursor.runs,
  };
  if (next.tools !== tools) {
    next.tools = tools;
    events.push({ id: encodeCursor(next), message: { jsonrpc: '2.0', method: 'notifications/tools/list_changed' } });
  }
  if (next.prompts !== prompts) {
    next.prompts = prompts;
    events.push({ id: encodeCursor(next), message: { jsonrpc: '2.0', method: 'notifications/prompts/list_changed' } });
  }
  if (next.resources !== resources) {
    next.resources = resources;
    events.push({ id: encodeCursor(next), message: { jsonrpc: '2.0', method: 'notifications/resources/list_changed' } });
  }
  for (const change of await source.runChanges(cursor.runs)) {
    next.runs = Math.max(next.runs, change.updatedAt.getTime());
    events.push({ id: encodeCursor(next), message: progressNotification(change) });
  }
  return { events, cursor: next };
}

// ── SSE framing and the stream itself ────────────────────────────────────────

const encoder = new TextEncoder();

export function sseEvent(event: McpStreamEvent): Uint8Array {
  return encoder.encode(`event: message\nid: ${event.id}\ndata: ${JSON.stringify(event.message)}\n\n`);
}

/**
 * Gives the client the cursor when there is nothing to report yet. It is a
 * real event with empty `data`: SSE parsers, those of the MCP SDKs included,
 * drop a block without a `data` line together with its `id`, so a client that
 * lost the connection before its first notification had nothing to resume
 * from. The event name keeps older SDKs from parsing it as a message.
 */
export function sseCursor(cursor: ReportedCursor): Uint8Array {
  return encoder.encode(`event: cursor\nid: ${encodeCursor(cursor)}\ndata:\n\n`);
}

/** A comment keeps intermediaries from timing a quiet connection out. */
const SSE_KEEP_ALIVE = encoder.encode(': keep-alive\n\n');

export interface McpStreamOptions {
  source: McpStreamSource;
  /** Raw `Last-Event-ID` header, if any. */
  lastEventId?: string | null;
  /** Aborts when the client disconnects. */
  signal?: AbortSignal;
  pollMs?: number;
  maxMs?: number;
  now?: () => number;
  /** Resolves after `ms`, or early when `signal` aborts. Injected by tests. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

/** The cursor a connection starts from: the client's, if it is usable. */
export function initialCursor(lastEventId: string | null | undefined, now: number): McpStreamCursor {
  const resumed = decodeCursor(lastEventId);
  if (!resumed || resumed.runs > now || now - resumed.runs > MCP_STREAM_MAX_LOOKBACK_MS) {
    return { tools: null, prompts: null, resources: null, runs: now };
  }
  return resumed;
}

const timing = { pollMs: MCP_STREAM_POLL_MS, maxMs: MCP_STREAM_MAX_MS };

/** Test seam: shorten (or, with no argument, restore) the stream's timing. */
export function __setMcpStreamTimingForTests(next?: { pollMs?: number; maxMs?: number }): void {
  timing.pollMs = next?.pollMs ?? MCP_STREAM_POLL_MS;
  timing.maxMs = next?.maxMs ?? MCP_STREAM_MAX_MS;
}

export function createMcpEventStream(options: McpStreamOptions): ReadableStream<Uint8Array> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const pollMs = options.pollMs ?? timing.pollMs;
  const maxMs = options.maxMs ?? timing.maxMs;
  const stop = new AbortController();
  options.signal?.addEventListener('abort', () => stop.abort(), { once: true });
  if (options.signal?.aborted) stop.abort();

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const startedAt = now();
      let cursor = initialCursor(options.lastEventId, startedAt);
      // The cursor moves only with an event, so one that carries it is enough.
      let cursorSent = false;
      // Tell the client how long to wait before reconnecting after we close.
      controller.enqueue(encoder.encode(`retry: ${pollMs}\n\n`));
      try {
        while (!stop.signal.aborted) {
          const polled = await pollMcpStream(options.source, cursor);
          if (stop.signal.aborted) break;
          cursor = polled.cursor;
          for (const event of polled.events) controller.enqueue(sseEvent(event));
          if (polled.events.length === 0) controller.enqueue(cursorSent ? SSE_KEEP_ALIVE : sseCursor(polled.cursor));
          cursorSent = true;
          if (now() - startedAt >= maxMs) break;
          await sleep(pollMs, stop.signal);
        }
      } catch (err) {
        // A failed read ends this stream; the client reconnects from its cursor.
        console.error('[mcp] event stream ended on error', err instanceof Error ? err.message : String(err));
      } finally {
        stop.abort();
        try {
          controller.close();
        } catch {
          // Already closed by a client cancel.
        }
      }
    },
    cancel() {
      stop.abort();
    },
  });
}

// ── 2026-07-28: `subscriptions/listen` ───────────────────────────────────────

/**
 * The notification types a client may opt in to (`SubscriptionFilter`). The
 * list-changed types are honoured (`resourcesListChanged` since #1363).
 * `resourceSubscriptions` is honoured for the URIs the caller may read
 * (`services/mcp-resource-watch.ts`, #1363); the route works that subset out,
 * since it needs the caller's grant.
 */
export interface McpSubscriptionFilter {
  toolsListChanged?: boolean;
  promptsListChanged?: boolean;
  resourcesListChanged?: boolean;
  resourceSubscriptions?: string[];
}

/** What a listen stream agreed to send. */
export interface McpAgreedSubscriptions {
  toolsListChanged?: true;
  promptsListChanged?: true;
  resourcesListChanged?: true;
  /** The watched URIs the caller may read, in the order requested. */
  resourceSubscriptions?: string[];
}

/** The subset of `requested` this server agrees to honour. */
export function agreedSubscriptions(
  requested: unknown,
  supported: { tools: boolean; prompts: boolean; resources?: boolean },
): McpAgreedSubscriptions {
  const filter = requested !== null && typeof requested === 'object' && !Array.isArray(requested)
    ? (requested as McpSubscriptionFilter)
    : {};
  return {
    ...(filter.toolsListChanged === true && supported.tools ? { toolsListChanged: true as const } : {}),
    ...(filter.promptsListChanged === true && supported.prompts ? { promptsListChanged: true as const } : {}),
    ...(filter.resourcesListChanged === true && supported.resources === true ? { resourcesListChanged: true as const } : {}),
  };
}

export interface McpListenSource {
  toolsFingerprint(): Promise<string>;
  promptsFingerprint(): Promise<string>;
  /** Needed only when `resourcesListChanged` was agreed. */
  resourcesFingerprint?(): Promise<string>;
  /**
   * Fingerprint of one watched resource as the caller sees it, `null` when it
   * may not read it now. Needed only when `resourceSubscriptions` was agreed.
   */
  resourceVersion?(uri: string): Promise<string | null>;
}

export interface McpListenOptions {
  /** JSON-RPC id of the `subscriptions/listen` request: the subscription id. */
  id: string | number;
  agreed: McpAgreedSubscriptions;
  /** Version of each agreed URI when it was agreed: the baseline of the first poll. */
  resourceBaseline?: ReadonlyMap<string, string>;
  source: McpListenSource;
  /** `_meta` keys added to the closing result (`serverInfo`). */
  resultMeta?: Record<string, unknown>;
  signal?: AbortSignal;
  pollMs?: number;
  maxMs?: number;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

const SUBSCRIPTION_ID = 'io.modelcontextprotocol/subscriptionId';

function sseData(message: unknown): Uint8Array {
  return encoder.encode(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
}

/**
 * The response stream of a 2026-07-28 `subscriptions/listen` request.
 *
 * Same state-reading design as the legacy GET stream above (5 s poll, closes
 * itself after 5 minutes), with the revision's framing:
 *
 *   1. `notifications/subscriptions/acknowledged` first, with the agreed subset;
 *   2. `notifications/tools/list_changed` / `notifications/prompts/list_changed`
 *      / `notifications/resources/list_changed` only for the types agreed to,
 *      and `notifications/resources/updated` (`params.uri`) for an agreed URI
 *      whose content, as the caller reads it, changed — each carrying
 *      `_meta["io.modelcontextprotocol/subscriptionId"]`;
 *   3. at its lifetime, the listen request's result —
 *      `{ resultType: "complete", _meta: { subscriptionId } }` — then close.
 *
 * There are no event ids: the revision has no `Last-Event-ID`. A client that
 * reconnects re-lists, which a list-changed notification would ask for anyway.
 * Progress is not sent here; the revision delivers it only on the response
 * stream of the request it belongs to.
 */
export function createMcpListenStream(options: McpListenOptions): ReadableStream<Uint8Array> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const pollMs = options.pollMs ?? timing.pollMs;
  const maxMs = options.maxMs ?? timing.maxMs;
  const stop = new AbortController();
  options.signal?.addEventListener('abort', () => stop.abort(), { once: true });
  if (options.signal?.aborted) stop.abort();
  const meta = { [SUBSCRIPTION_ID]: options.id };
  const notify = (method: string) => sseData({ jsonrpc: '2.0', method, params: { _meta: meta } });

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const startedAt = now();
      controller.enqueue(sseData({
        jsonrpc: '2.0',
        method: 'notifications/subscriptions/acknowledged',
        params: { notifications: options.agreed, _meta: meta },
      }));
      let tools: string | null = null;
      let prompts: string | null = null;
      let resources: string | null = null;
      const readResources = options.agreed.resourcesListChanged ? options.source.resourcesFingerprint : undefined;
      const watched = options.source.resourceVersion ? options.agreed.resourceSubscriptions ?? [] : [];
      const versions = new Map<string, string | null>(watched.map((uri) => [uri, options.resourceBaseline?.get(uri) ?? null]));
      let ended = true;
      try {
        while (!stop.signal.aborted) {
          const [nextTools, nextPrompts, nextResources] = await Promise.all([
            options.agreed.toolsListChanged ? options.source.toolsFingerprint() : Promise.resolve(null),
            options.agreed.promptsListChanged ? options.source.promptsFingerprint() : Promise.resolve(null),
            readResources ? readResources.call(options.source) : Promise.resolve(null),
          ]);
          if (stop.signal.aborted) break;
          let sent = false;
          if (tools !== null && nextTools !== tools) {
            controller.enqueue(notify('notifications/tools/list_changed'));
            sent = true;
          }
          if (prompts !== null && nextPrompts !== prompts) {
            controller.enqueue(notify('notifications/prompts/list_changed'));
            sent = true;
          }
          if (resources !== null && nextResources !== resources) {
            controller.enqueue(notify('notifications/resources/list_changed'));
            sent = true;
          }
          tools = nextTools;
          prompts = nextPrompts;
          resources = nextResources;
          for (const uri of watched) {
            const next = await options.source.resourceVersion!(uri);
            if (stop.signal.aborted) break;
            const previous = versions.get(uri) ?? null;
            // Only a change between two readable states is reported: a resource
            // the caller cannot read (now or before) says nothing.
            if (previous !== null && next !== null && next !== previous) {
              controller.enqueue(sseData({ jsonrpc: '2.0', method: 'notifications/resources/updated', params: { uri, _meta: meta } }));
              sent = true;
            }
            versions.set(uri, next);
          }
          if (stop.signal.aborted) break;
          if (!sent) controller.enqueue(encoder.encode(':\n\n'));
          if (now() - startedAt >= maxMs) break;
          await sleep(pollMs, stop.signal);
        }
      } catch (err) {
        // A failed read ends the subscription without a result: an abrupt end.
        ended = false;
        console.error('[mcp] listen stream ended on error', err instanceof Error ? err.message : String(err));
      } finally {
        if (ended && !options.signal?.aborted) {
          // Graceful teardown: the listen request's own result closes it.
          controller.enqueue(sseData({
            jsonrpc: '2.0',
            id: options.id,
            result: { resultType: 'complete', _meta: { ...options.resultMeta, ...meta } },
          }));
        }
        stop.abort();
        try {
          controller.close();
        } catch {
          // Already closed by a client cancel.
        }
      }
    },
    cancel() {
      stop.abort();
    },
  });
}

import { LumiError, type LumiClient } from "../client";
import type { CdcEventEnvelope, CdcFeedPage, CdcOperation, CdcPayloadMode } from "../types";

/**
 * Follow the Change Feed as it happens.
 *
 * Opens `GET /api/v1/cdc/stream` (Server-Sent Events) and yields each event.
 * When the stream is not available — an older server, a proxy that strips or
 * buffers event streams, a runtime without streaming `fetch` — it falls back
 * to long-polling `GET /api/v1/cdc/events?wait=…` on its own, from the same
 * cursor, so the caller's loop does not change.
 *
 * Delivery is at-least-once on both transports: after a reconnect the server
 * resumes after the last cursor this generator reported, and an event that was
 * in flight can arrive again. `event.id` is the idempotency key.
 *
 * The generator ends only when `signal` aborts or the feed reports the cursor
 * expired (`LumiError` 410; the body carries `earliestCursor`).
 */
export interface CdcFollowParams {
  /** Resume after this cursor (from `onCursor`, an ack, or `meta.nextCursor`). */
  cursor?: string;
  /** Without a cursor: replay the retained feed first (default) or start at the head. Stream only. */
  from?: "earliest" | "now";
  collections?: string[];
  operations?: CdcOperation[];
  /** `snapshot` (default) includes the masked row; `reference` leaves it out. Stream only. */
  payload?: CdcPayloadMode;
  signal?: AbortSignal;
  /**
   * Called with the cursor to resume from once the events before it were
   * yielded: after every event on the stream, after every page while polling.
   * Persist it to survive a restart.
   */
  onCursor?: (cursor: string) => void;
  /** Called when the transport changes, with the reason for a fallback. */
  onTransport?: (transport: "stream" | "poll", reason?: string) => void;
  /** `auto` (default) tries the stream first; `poll` never opens one. */
  transport?: "auto" | "poll";
  /** Long-poll budget in seconds while polling (server caps at 25). */
  pollWait?: number;
  /** Delay before reconnecting after a dropped connection, in ms. */
  retryDelayMs?: number;
  /** Test seam. */
  sleep?: (ms: number) => Promise<void>;
}

interface SseFrame {
  id?: string;
  event: string;
  data: string;
}

/** Incremental SSE parser: feed it text chunks, get complete frames back. */
export function createSseParser(): (chunk: string) => SseFrame[] {
  let buffer = "";
  return (chunk) => {
    buffer += chunk.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    const frames: SseFrame[] = [];
    let boundary = buffer.indexOf("\n\n");
    while (boundary !== -1) {
      const block = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      boundary = buffer.indexOf("\n\n");
      let id: string | undefined;
      let event = "message";
      const data: string[] = [];
      let seen = false;
      for (const line of block.split("\n")) {
        if (line === "" || line.startsWith(":")) continue;
        const colon = line.indexOf(":");
        const field = colon === -1 ? line : line.slice(0, colon);
        const value = colon === -1 ? "" : line.slice(colon + 1).replace(/^ /, "");
        if (field === "id") id = value;
        else if (field === "event") event = value;
        else if (field === "data") data.push(value);
        else continue;
        seen = true;
      }
      // A block of comments or `retry:` alone is not an event.
      if (seen && (data.length > 0 || event !== "message")) frames.push({ id, event, data: data.join("\n") });
    }
    return frames;
  };
}

function query(params: CdcFollowParams, cursor: string | undefined, extra: Record<string, string>): string {
  const qs = new URLSearchParams();
  if (cursor) qs.set("cursor", cursor);
  if (params.collections?.length) qs.set("collections", params.collections.join(","));
  if (params.operations?.length) qs.set("operations", params.operations.join(","));
  for (const [key, value] of Object.entries(extra)) qs.set(key, value);
  const s = qs.toString();
  return s ? `?${s}` : "";
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Statuses that mean "this server or path has no stream", not "this request is wrong". */
const NO_STREAM_STATUSES = new Set([404, 405, 406, 501]);

export function followCdcEvents(params: CdcFollowParams = {}) {
  return async function* (client: LumiClient): AsyncGenerator<CdcEventEnvelope, void, void> {
    const sleep = params.sleep ?? defaultSleep;
    const retryDelayMs = params.retryDelayMs ?? 2_000;
    const aborted = () => params.signal?.aborted === true;
    let cursor = params.cursor;
    let transport: "stream" | "poll" = params.transport === "poll" ? "poll" : "stream";
    let announced: "stream" | "poll" | null = null;
    /** Consecutive stream connections that failed before delivering anything. */
    let streamFailures = 0;

    const announce = (reason?: string) => {
      if (announced === transport) return;
      announced = transport;
      params.onTransport?.(transport, reason);
    };
    const advance = (next: string | null | undefined) => {
      if (!next || next === cursor) return;
      cursor = next;
      params.onCursor?.(next);
    };
    const fallBack = (reason: string) => {
      transport = "poll";
      announce(reason);
    };

    while (!aborted()) {
      if (transport === "stream") {
        let res: Response;
        try {
          res = await client.rawFetch(
            `/api/v1/cdc/stream${query(params, cursor, {
              // `from` only matters before the first cursor exists.
              ...(!cursor && params.from ? { from: params.from } : {}),
              ...(params.payload ? { payload: params.payload } : {}),
            })}`,
            { headers: { accept: "text/event-stream" }, signal: params.signal },
          );
        } catch (err) {
          if (aborted()) return;
          if (err instanceof LumiError) {
            if (NO_STREAM_STATUSES.has(err.status)) {
              fallBack(`stream endpoint answered ${err.status}`);
              continue;
            }
            // 400/401/403/410/429…: polling would fail the same way.
            throw err;
          }
          // Network error: a blip, or a network that cannot hold a stream.
          streamFailures += 1;
          if (streamFailures >= 2) {
            fallBack("stream connection failed twice");
            continue;
          }
          await sleep(retryDelayMs);
          continue;
        }

        const contentType = res.headers.get("content-type") ?? "";
        if (!res.body || !contentType.includes("text/event-stream")) {
          await res.body?.cancel().catch(() => undefined);
          fallBack(res.body ? `unexpected content type "${contentType}"` : "response has no readable body");
          continue;
        }
        announce();

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        const parse = createSseParser();
        let delivered = false;
        const failure: { error: { code?: string; earliestCursor?: string | null } | null } = { error: null };
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            let ended = false;
            for (const frame of parse(decoder.decode(value, { stream: true }))) {
              if (frame.event === "change") {
                const event = JSON.parse(frame.data) as CdcEventEnvelope;
                delivered = true;
                yield event;
                advance(frame.id ?? event.cursor);
              } else if (frame.event === "end") {
                // Planned end of a stream's lifetime: reconnect at once.
                ended = true;
              } else if (frame.event === "error") {
                failure.error = JSON.parse(frame.data || "{}") as typeof failure.error;
                ended = true;
              }
            }
            if (ended) break;
          }
        } catch (err) {
          if (aborted()) return;
          void err; // dropped mid-stream: reconnect from the cursor below
        } finally {
          await reader.cancel().catch(() => undefined);
        }
        if (aborted()) return;
        const serverError = failure.error;
        if (serverError?.code === "CURSOR_EXPIRED") {
          throw new LumiError(410, {
            errors: [{ code: "CURSOR_EXPIRED", message: "Cursor predates the retention floor", earliestCursor: serverError.earliestCursor ?? null }],
          });
        }
        if (delivered) {
          streamFailures = 0;
        } else {
          // A stream that keeps closing without a single event is being cut by
          // something in between; a few idle lifetimes in a row are normal.
          streamFailures += serverError ? 1 : 0;
          if (streamFailures >= 2) {
            fallBack("stream kept failing");
            continue;
          }
        }
        if (serverError) await sleep(retryDelayMs);
        continue;
      }

      // ── Long-poll ──────────────────────────────────────────────────────
      announce();
      let page: CdcFeedPage;
      try {
        const res = await client.rawRequest<CdcEventEnvelope[]>(
          `/api/v1/cdc/events${query(params, cursor, { wait: String(params.pollWait ?? 25) })}`,
          { signal: params.signal },
        );
        page = { data: res.data, meta: (res.meta as CdcFeedPage["meta"]) ?? { nextCursor: null, hasMore: false } };
      } catch (err) {
        if (aborted()) return;
        if (err instanceof LumiError) throw err;
        await sleep(retryDelayMs);
        continue;
      }
      for (const event of page.data) {
        if (aborted()) return;
        yield event;
      }
      advance(page.meta.nextCursor);
    }
  };
}

import { toWebSocketBase } from '@lumibase/sdk';
import { getActiveSite, getApiClient } from '@/lib/api';
import { getApiBaseUrl } from '@/lib/api-base';
import type { CoEditChannel, CoEditServerFrame } from './provider';

/**
 * The realtime connection co-editing uses (#854 CE5): one socket per site
 * for every open co-edited field, reconnecting with backoff. The ticket is
 * fetched through `getApiClient()` so the base URL and bearer token follow
 * the shell contract (DoD §2d).
 */
export class CoEditSocket implements CoEditChannel {
  private ws: WebSocket | null = null;
  private session: string | null = null;
  private readonly handlers = new Map<string, Set<(frame: CoEditServerFrame) => void>>();
  private readonly openHandlers = new Set<() => void>();
  private readonly closeHandlers = new Set<() => void>();
  private backoff = 0;
  private closed = false;
  private users = 0;

  constructor(private readonly siteId: string) {}

  sessionId(): string | null {
    return this.session;
  }

  send(frame: Record<string, unknown>): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.session) return false;
    this.ws.send(JSON.stringify(frame));
    return true;
  }

  subscribe(doc: string, handler: (frame: CoEditServerFrame) => void): () => void {
    let set = this.handlers.get(doc);
    if (!set) this.handlers.set(doc, (set = new Set()));
    set.add(handler);
    return () => {
      set!.delete(handler);
      if (set!.size === 0) this.handlers.delete(doc);
    };
  }

  onOpen(handler: () => void): () => void {
    this.openHandlers.add(handler);
    return () => this.openHandlers.delete(handler);
  }

  onClose(handler: () => void): () => void {
    this.closeHandlers.add(handler);
    return () => this.closeHandlers.delete(handler);
  }

  /** Reference-counted: the socket opens with the first user and closes with the last. */
  retain(): void {
    this.users += 1;
    if (this.users === 1) {
      this.closed = false;
      void this.connect();
    }
  }

  release(): void {
    this.users = Math.max(0, this.users - 1);
    if (this.users > 0) return;
    this.closed = true;
    this.ws?.close(1000, 'no co-edited fields open');
    this.ws = null;
    this.session = null;
  }

  private async connect(): Promise<void> {
    if (this.closed) return;
    try {
      const res = await getApiClient().rawRequest<{ ticket: string }>('/api/v1/realtime/ticket', { method: 'POST' });
      if (this.closed) return;
      const url = `${toWebSocketBase(getApiBaseUrl())}/api/v1/realtime?ticket=${encodeURIComponent(res.data.ticket)}&siteId=${encodeURIComponent(this.siteId)}`;
      const ws = new WebSocket(url);
      this.ws = ws;
      ws.onmessage = (event) => this.onMessage(event.data);
      ws.onclose = () => {
        if (this.ws === ws) {
          const wasOpen = this.session !== null;
          this.ws = null;
          this.session = null;
          if (wasOpen) for (const handler of this.closeHandlers) handler();
        }
        this.reconnect();
      };
    } catch {
      this.reconnect();
    }
  }

  private reconnect(): void {
    if (this.closed) return;
    this.backoff = Math.min(15_000, this.backoff ? this.backoff * 2 : 500);
    setTimeout(() => void this.connect(), this.backoff);
  }

  private onMessage(data: unknown): void {
    let msg: { type?: string; sessionId?: string; doc?: string };
    try {
      msg = JSON.parse(String(data));
    } catch {
      return;
    }
    if (msg.type === 'welcome' && typeof msg.sessionId === 'string') {
      this.session = msg.sessionId;
      this.backoff = 0;
      for (const handler of this.openHandlers) handler();
      return;
    }
    if (msg.type === 'ping') {
      this.send({ type: 'pong' });
      return;
    }
    if (typeof msg.type === 'string' && msg.type.startsWith('doc.') && typeof msg.doc === 'string') {
      for (const handler of this.handlers.get(msg.doc) ?? []) handler(msg as CoEditServerFrame);
    }
  }
}

const sockets = new Map<string, CoEditSocket>();

/** The co-editing socket of the active site. */
export function coEditSocket(siteId = getActiveSite()): CoEditSocket {
  let socket = sockets.get(siteId);
  if (!socket) sockets.set(siteId, (socket = new CoEditSocket(siteId)));
  return socket;
}

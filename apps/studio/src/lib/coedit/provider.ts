import * as Y from 'yjs';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate, removeAwarenessStates } from 'y-protocols/awareness';
import {
  COEDIT_FRAGMENT,
  decodeUpdateBase64,
  encodeUpdateBase64,
  writePmJsonToFragment,
  yDocToRichText,
} from '@lumibase/contracts/coedit';
import { richTextToEditorJson, type RichTextDocument } from '@lumibase/contracts/richtext';

/**
 * One co-edited rich-text field in Studio (#854 CE5).
 *
 * Sync model, matching the CMS (`/api/v1/coedit`) and the realtime relay:
 *
 *  - Local edits are batched and POSTed; an edit counts as saved once the CMS
 *    acknowledged it (it is then durable). A batch keeps its id until it is
 *    acknowledged, so a retry after a dropped response is stored once.
 *  - Collaborators' stored updates arrive over the socket (`doc.update`).
 *  - Offline, edits stay in the local document and the unacknowledged queue.
 *    On reconnect the provider asks for what it is missing (its state vector)
 *    and resends its queue — Yjs makes both idempotent, so nothing is lost or
 *    duplicated.
 *  - When the field was replaced outside the session (a new generation), the
 *    provider loads the new document and keeps the editor's previous text as
 *    `stale` so the editor can choose to apply it again or drop it.
 *  - Awareness (cursors, selections, names) is relayed over the socket only.
 */

export type CoEditStatus = 'connecting' | 'synced' | 'saving' | 'offline' | 'stale' | 'error';

export interface CoEditState {
  readonly generation: number;
  readonly update: string;
  readonly stateVector: string;
  readonly grant: string;
  readonly grantExpiresAt: string;
}

export interface CoEditTransport {
  getState(doc: string, stateVector?: string): Promise<CoEditState>;
  postUpdate(
    body: { doc: string; generation: number; updateId: string; update: string },
    sessionId: string | null,
  ): Promise<{ generation: number; duplicate: boolean; checkpointed: boolean }>;
  checkpoint(doc: string): Promise<unknown>;
}

/** Messages a provider exchanges over the realtime socket. */
export type CoEditServerFrame =
  | { type: 'doc.joined'; doc: string; expiresAt: string }
  | { type: 'doc.update'; doc: string; generation: number; update: string }
  | { type: 'doc.reset'; doc: string; generation: number }
  | { type: 'doc.awareness'; doc: string; update: string }
  | { type: 'doc.error'; doc: string; code: string; message: string };

export interface CoEditChannel {
  /** Current realtime session id (`welcome`), `null` while disconnected. */
  sessionId(): string | null;
  /** Send a frame; `false` when the socket is not open. */
  send(frame: Record<string, unknown>): boolean;
  /** Frames for `doc`. Returns an unsubscribe function. */
  subscribe(doc: string, handler: (frame: CoEditServerFrame) => void): () => void;
  /** Called on every (re)connect after `welcome`. Returns an unsubscribe function. */
  onOpen(handler: () => void): () => void;
}

export interface CoEditProviderOptions {
  readonly doc: string;
  readonly transport: CoEditTransport;
  readonly channel: CoEditChannel;
  readonly user?: { name: string; color: string };
  /** Batch window for local edits (ms). */
  readonly flushDelayMs?: number;
  /** Checkpoint after this long without local edits (ms); 0 disables. */
  readonly idleCheckpointMs?: number;
  readonly timers?: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout };
  readonly now?: () => number;
}

/** Origin of every change the provider applies, so it is never sent back. */
const REMOTE = Symbol('coedit-remote');
const GRANT_RENEW_MARGIN_MS = 15_000;
const MAX_BACKOFF_MS = 15_000;

interface Batch {
  readonly id: string;
  readonly update: Uint8Array;
}

function randomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return Array.from(bytes, (b) => b.toString(36).padStart(2, '0')).join('').slice(0, 20);
}

function errorCode(err: unknown): { status?: number; code?: string; generation?: number } {
  const e = err as { status?: number; body?: { errors?: Array<{ code?: string; generation?: number }> } } | null;
  const first = e?.body?.errors?.[0];
  return { status: e?.status, code: first?.code, generation: first?.generation };
}

export class CoEditProvider {
  ydoc: Y.Doc;
  awareness: Awareness;
  generation = 0;
  status: CoEditStatus = 'connecting';
  /** The editor's text from before an outside replacement, until resolved. */
  stale: RichTextDocument | null = null;
  /** Bumped whenever `ydoc` is replaced (new generation): re-key the editor on it. */
  epoch = 0;

  private readonly listeners = new Set<() => void>();
  private queue: Uint8Array[] = [];
  private inflight: Batch | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private renewTimer: ReturnType<typeof setTimeout> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private awarenessTimer: ReturnType<typeof setTimeout> | null = null;
  private backoff = 0;
  private destroyed = false;
  private dirtySinceCheckpoint = false;
  private readonly unsubscribe: Array<() => void> = [];
  private readonly timers: NonNullable<CoEditProviderOptions['timers']>;

  constructor(private readonly opts: CoEditProviderOptions) {
    this.timers = opts.timers ?? { setTimeout, clearTimeout };
    this.ydoc = new Y.Doc();
    this.awareness = new Awareness(this.ydoc);
    this.attach();
    this.unsubscribe.push(opts.channel.subscribe(opts.doc, (frame) => this.onFrame(frame)));
    this.unsubscribe.push(opts.channel.onOpen(() => void this.sync()));
    if (opts.user) this.awareness.setLocalStateField('user', opts.user);
    void this.sync();
  }

  get doc(): string {
    return this.opts.doc;
  }

  /** Subscribe to status/document changes (React `useSyncExternalStore`). */
  on(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  private setStatus(status: CoEditStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.emit();
  }

  /** Whether local edits are still waiting for the CMS to store them. */
  get hasUnsavedEdits(): boolean {
    return this.inflight !== null || this.queue.length > 0;
  }

  // ── Wiring of the current document ─────────────────────────────────────

  private readonly onLocalUpdate = (update: Uint8Array, origin: unknown) => {
    if (origin === REMOTE || this.destroyed) return;
    this.queue.push(update);
    this.dirtySinceCheckpoint = true;
    this.scheduleFlush(this.opts.flushDelayMs ?? 150);
    this.scheduleIdleCheckpoint();
  };

  private readonly onAwarenessUpdate = (
    { added, updated, removed }: { added: number[]; updated: number[]; removed: number[] },
    origin: unknown,
  ) => {
    if (origin === REMOTE) return;
    const changed = [...added, ...updated, ...removed];
    if (!changed.includes(this.ydoc.clientID) || this.awarenessTimer) return;
    // Throttled: the room allows a bounded number of frames per second.
    this.awarenessTimer = this.timers.setTimeout(() => {
      this.awarenessTimer = null;
      this.opts.channel.send({
        type: 'doc.awareness',
        doc: this.opts.doc,
        update: encodeUpdateBase64(encodeAwarenessUpdate(this.awareness, [this.ydoc.clientID])),
      });
    }, 100);
  };

  private attach(): void {
    this.ydoc.on('update', this.onLocalUpdate);
    this.awareness.on('update', this.onAwarenessUpdate);
  }

  private detach(): void {
    this.ydoc.off('update', this.onLocalUpdate);
    this.awareness.off('update', this.onAwarenessUpdate);
  }

  // ── Server → client ────────────────────────────────────────────────────

  private applyRemote(base64: string): void {
    const update = decodeUpdateBase64(base64);
    if (update) Y.applyUpdate(this.ydoc, update, REMOTE);
  }

  private onFrame(frame: CoEditServerFrame): void {
    if (this.destroyed) return;
    switch (frame.type) {
      case 'doc.update':
        if (frame.generation === this.generation) this.applyRemote(frame.update);
        else if (frame.generation > this.generation) void this.reset();
        return;
      case 'doc.reset':
        if (frame.generation > this.generation) void this.reset();
        return;
      case 'doc.awareness': {
        const update = decodeUpdateBase64(frame.update);
        if (update) applyAwarenessUpdate(this.awareness, update, REMOTE);
        return;
      }
      case 'doc.error':
        // A lapsed grant: renew it (and resync) right away.
        if (frame.code === 'DOC_GRANT_EXPIRED') void this.sync();
        return;
    }
  }

  // ── Sync, join, renew ──────────────────────────────────────────────────

  /** Load what is missing, (re)join the room, resend unacknowledged edits. */
  async sync(): Promise<void> {
    if (this.destroyed) return;
    let state: CoEditState;
    try {
      const sv = this.generation ? encodeUpdateBase64(Y.encodeStateVector(this.ydoc)) : undefined;
      state = await this.opts.transport.getState(this.opts.doc, sv);
    } catch (err) {
      const { status } = errorCode(err);
      this.setStatus(status && status < 500 ? 'error' : 'offline');
      if (!status || status >= 500) this.scheduleRetry(() => void this.sync());
      return;
    }
    if (this.destroyed) return;
    if (this.generation && state.generation !== this.generation) {
      await this.reset(state);
      return;
    }
    this.generation = state.generation;
    this.applyRemote(state.update);
    this.opts.channel.send({ type: 'doc.join', doc: this.opts.doc, grant: state.grant });
    this.scheduleRenew(state.grantExpiresAt);
    this.backoff = 0;
    if (this.hasUnsavedEdits) void this.flush();
    else this.setStatus(this.stale ? 'stale' : 'synced');
  }

  private scheduleRenew(expiresAt: string): void {
    if (this.renewTimer) this.timers.clearTimeout(this.renewTimer);
    const now = this.opts.now?.() ?? Date.now();
    const delay = Math.max(1_000, Date.parse(expiresAt) - now - GRANT_RENEW_MARGIN_MS);
    this.renewTimer = this.timers.setTimeout(() => void this.sync(), delay);
  }

  private scheduleRetry(fn: () => void): void {
    this.backoff = Math.min(MAX_BACKOFF_MS, this.backoff ? this.backoff * 2 : 1_000);
    this.timers.setTimeout(() => {
      if (!this.destroyed) fn();
    }, this.backoff);
  }

  /**
   * The field was replaced outside the session: load the new generation into
   * a fresh document and keep what this editor had, if it had unsaved or
   * diverging work, as `stale` for an explicit decision.
   */
  private async reset(state?: CoEditState): Promise<void> {
    const previous = yDocToRichText(this.ydoc);
    const hadWork = this.hasUnsavedEdits || this.dirtySinceCheckpoint;
    let next = state;
    if (!next) {
      try {
        next = await this.opts.transport.getState(this.opts.doc);
      } catch {
        this.setStatus('offline');
        this.scheduleRetry(() => void this.reset());
        return;
      }
    }
    this.detach();
    this.awareness.destroy();
    this.queue = [];
    this.inflight = null;
    this.ydoc = new Y.Doc();
    this.awareness = new Awareness(this.ydoc);
    if (this.opts.user) this.awareness.setLocalStateField('user', this.opts.user);
    this.generation = next.generation;
    Y.applyUpdate(this.ydoc, decodeUpdateBase64(next.update)!, REMOTE);
    this.attach();
    this.dirtySinceCheckpoint = false;
    this.stale = hadWork && JSON.stringify(previous) !== JSON.stringify(yDocToRichText(this.ydoc)) ? previous : null;
    this.epoch += 1;
    this.opts.channel.send({ type: 'doc.join', doc: this.opts.doc, grant: next.grant });
    this.scheduleRenew(next.grantExpiresAt);
    this.setStatus(this.stale ? 'stale' : 'synced');
    this.emit();
  }

  /** Apply the stale text again, as a new edit on top of the current document. */
  applyStale(): void {
    if (!this.stale) return;
    const stale = this.stale;
    this.stale = null;
    writePmJsonToFragment(this.ydoc.getXmlFragment(COEDIT_FRAGMENT), richTextToEditorJson(stale));
    this.setStatus(this.hasUnsavedEdits ? 'saving' : 'synced');
    this.emit();
  }

  /** Drop the stale text. */
  discardStale(): void {
    this.stale = null;
    this.setStatus(this.hasUnsavedEdits ? 'saving' : 'synced');
    this.emit();
  }

  // ── Client → server ────────────────────────────────────────────────────

  private scheduleFlush(delay: number): void {
    if (this.flushTimer) return;
    this.flushTimer = this.timers.setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, delay);
  }

  private scheduleIdleCheckpoint(): void {
    const ms = this.opts.idleCheckpointMs ?? 20_000;
    if (!ms) return;
    if (this.idleTimer) this.timers.clearTimeout(this.idleTimer);
    this.idleTimer = this.timers.setTimeout(() => {
      this.idleTimer = null;
      void this.checkpoint().catch(() => undefined);
    }, ms);
  }

  /** Send queued edits; resolves once the queue is empty or sending failed. */
  async flush(): Promise<void> {
    while (!this.destroyed || this.hasUnsavedEdits) {
      if (!this.inflight) {
        if (this.queue.length === 0) break;
        // Coalesce everything queued into one update with one id.
        this.inflight = { id: randomId(), update: Y.mergeUpdates(this.queue) };
        this.queue = [];
      }
      const batch = this.inflight;
      this.setStatus('saving');
      try {
        await this.opts.transport.postUpdate(
          { doc: this.opts.doc, generation: this.generation, updateId: batch.id, update: encodeUpdateBase64(batch.update) },
          this.opts.channel.sessionId(),
        );
        if (this.inflight === batch) this.inflight = null;
        this.backoff = 0;
      } catch (err) {
        const { status, code, generation } = errorCode(err);
        if (code === 'GENERATION_CHANGED' && (generation ?? 0) > this.generation) {
          await this.reset();
          return;
        }
        if (!status || status >= 500 || status === 429) {
          // Offline or a server hiccup: keep the batch (same id) and retry.
          this.setStatus('offline');
          this.scheduleRetry(() => void this.flush());
          return;
        }
        // Refused for good (no access any more, invalid): stop, keep the text local.
        this.inflight = null;
        this.queue = [];
        this.setStatus('error');
        return;
      }
      if (this.destroyed && !this.hasUnsavedEdits) break;
    }
    if (!this.hasUnsavedEdits) this.setStatus(this.stale ? 'stale' : 'synced');
  }

  /** Store everything sent so far in the item (one revision). */
  async checkpoint(): Promise<void> {
    await this.flush();
    if (this.hasUnsavedEdits || !this.dirtySinceCheckpoint) return;
    await this.opts.transport.checkpoint(this.opts.doc);
    this.dirtySinceCheckpoint = false;
  }

  /** Leave: send what is left, checkpoint, stop relaying. */
  async destroy(): Promise<void> {
    if (this.destroyed) return;
    if (this.flushTimer) this.timers.clearTimeout(this.flushTimer);
    if (this.renewTimer) this.timers.clearTimeout(this.renewTimer);
    if (this.idleTimer) this.timers.clearTimeout(this.idleTimer);
    if (this.awarenessTimer) this.timers.clearTimeout(this.awarenessTimer);
    this.flushTimer = this.renewTimer = this.idleTimer = this.awarenessTimer = null;
    try {
      await this.checkpoint();
    } catch {
      // Stored updates stay pending; the next editor's checkpoint folds them in.
    }
    this.destroyed = true;
    removeAwarenessStates(this.awareness, [this.ydoc.clientID], 'local');
    this.opts.channel.send({
      type: 'doc.awareness',
      doc: this.opts.doc,
      update: encodeUpdateBase64(encodeAwarenessUpdate(this.awareness, [this.ydoc.clientID])),
    });
    this.opts.channel.send({ type: 'doc.leave', doc: this.opts.doc });
    for (const off of this.unsubscribe) off();
    this.detach();
    this.awareness.destroy();
    this.listeners.clear();
  }
}

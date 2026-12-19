import * as Y from 'yjs';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate, removeAwarenessStates } from 'y-protocols/awareness';
import {
  COEDIT_FRAGMENT,
  createCoEditDoc,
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
 *  - When only the realtime socket is down (HTTP still works), edits are
 *    still stored as they are typed; collaborators' updates are fetched over
 *    HTTP every few seconds until the socket is back (`reconnecting`), so the
 *    field keeps merging, a little later and without cursors.
 *  - Offline, edits stay in the local document and the unacknowledged queue.
 *    On reconnect the provider asks for what it is missing (its state vector)
 *    and resends its queue — Yjs makes both idempotent, so nothing is lost or
 *    duplicated.
 *  - When the field was replaced outside the session (a new generation), the
 *    provider loads the new document and keeps the editor's previous text as
 *    `stale` so the editor can choose to apply it again or drop it.
 *  - Awareness (cursors, selections, names) is relayed over the socket only,
 *    and only by someone who may change the field; the room stamps the name.
 *  - When the CMS cannot store the field in the item (a validation rule, a
 *    pin, a hook keeps refusing the checkpoint) it keeps accepting edits and
 *    says so (`checkpointError`): the provider shows `blocked` with the
 *    reason. (`CHECKPOINT_FAILING` from an older CMS is retried the same way.)
 *    `resetDocument()` discards what was never stored in the item (unsaved
 *    local text is kept as stale).
 *  - A reader joining a field nobody edited yet is served generation 0 (not
 *    stored); once the document exists it reloads it whole.
 *  - A field whose stored value is over the co-editing structure limits
 *    (`NOT_COEDITABLE`, REST allows more) is not co-edited: the provider
 *    stops (`unsupported`) and tells its owner, which edits the field with
 *    the normal save instead. The editor's text is in the form value already.
 */

export type CoEditStatus =
  | 'connecting'
  | 'synced'
  /** Saved over HTTP, but the realtime socket is down: remote edits arrive by polling. */
  | 'reconnecting'
  | 'saving'
  | 'offline'
  | 'throttled'
  | 'stale'
  | 'locked'
  | 'blocked'
  | 'unsupported'
  | 'error';

/** Text this editor had not saved when its document was replaced, kept until the editor decides. */
export interface StaleText {
  readonly doc: RichTextDocument;
  /** Why the CMS refused it, when it did (validation, size); `null` for a replacement. */
  readonly reason: string | null;
}

/**
 * Undecided captures before the editor is locked. Nothing is ever dropped:
 * at the cap the field stops taking local edits (`locked`) until the editor
 * applies or discards a version.
 */
export const MAX_STALE = 10;

export interface CoEditState {
  readonly generation: number;
  readonly update: string;
  readonly stateVector: string;
  readonly grant: string;
  readonly grantExpiresAt: string;
  /** Whether this user may change the field (older servers omit it: assume yes). */
  readonly canEdit?: boolean;
  /** The pending log: `updates > 0` means the item is behind the co-edited content. */
  readonly pending?: { readonly updates: number; readonly bytes: number; readonly overdue: boolean };
  /** Set when the CMS could not store the field in the item. */
  readonly checkpointError?: { code: string; message: string } | null;
}

export interface CoEditTransport {
  getState(doc: string, stateVector?: string): Promise<CoEditState>;
  postUpdate(
    body: { doc: string; generation: number; updateId: string; update: string },
    sessionId: string | null,
  ): Promise<{
    generation: number;
    duplicate: boolean;
    checkpointed: boolean;
    checkpointError?: { code: string; message: string };
    /** The item does not hold everything yet (server's view; older servers omit it). */
    itemBehind?: boolean;
  }>;
  checkpoint(doc: string): Promise<unknown>;
  /** Drop what was never stored in the item (`POST /api/v1/coedit/reset`). */
  reset(doc: string): Promise<unknown>;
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
  /** Called when an open connection is lost. Returns an unsubscribe function. */
  onClose?(handler: () => void): () => void;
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
  /**
   * The CMS will not co-edit this field (`NOT_COEDITABLE`: its stored value is
   * over the structure limits). The owner switches the field to the normal save.
   */
  readonly onNotCoEditable?: (reason: string) => void;
}

/** Origin of every change the provider applies, so it is never sent back. */
const REMOTE = Symbol('coedit-remote');
const GRANT_RENEW_MARGIN_MS = 15_000;
/** Generation of a seed the CMS serves to a reader without storing it. */
const UNSTORED = 0;
const MAX_BACKOFF_MS = 15_000;
/** How often collaborators' updates are fetched over HTTP while the socket is down. */
const LIVE_POLL_MS = 5_000;

interface Batch {
  readonly id: string;
  readonly update: Uint8Array;
}

function randomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return Array.from(bytes, (b) => b.toString(36).padStart(2, '0')).join('').slice(0, 20);
}

function errorCode(err: unknown): { status?: number; code?: string; generation?: number; reason?: string; retryAfter?: number } {
  const e = err as {
    status?: number;
    retryAfter?: number | null;
    body?: { errors?: Array<{ code?: string; generation?: number; message?: string; reason?: { message?: string } }> };
  } | null;
  const first = e?.body?.errors?.[0];
  return {
    status: e?.status,
    code: first?.code,
    generation: first?.generation,
    reason: first?.reason?.message ?? first?.message,
    retryAfter: typeof e?.retryAfter === 'number' && Number.isFinite(e.retryAfter) ? e.retryAfter : undefined,
  };
}

export class CoEditProvider {
  ydoc: Y.Doc;
  awareness: Awareness;
  generation = 0;
  status: CoEditStatus = 'connecting';
  /**
   * Every capture of unsaved text not decided on yet, oldest first: each
   * reset (outside write, compaction, a refused edit) that would drop
   * unacknowledged text adds one, so text typed after an earlier banner is
   * never lost to a later reset.
   */
  staleTexts: StaleText[] = [];
  /** Bumped whenever `ydoc` is replaced (new generation): re-key the editor on it. */
  epoch = 0;
  /** Reason to attach to the next capture (the edit the CMS just refused). */
  private nextStaleReason: string | null = null;
  /** Seconds the server asked to wait (`throttled`), else `null`. */
  retryAfter: number | null = null;
  /**
   * The item does not hold all of the co-edited content yet, as the server
   * reports it (`pending.updates` of `/state`, `itemBehind` of an update) —
   * not a local flag, since a compaction moves to a new generation while the
   * item still holds none of it. Counts as unsaved work: kept on a
   * replacement, checkpointed on idle and on leaving.
   */
  itemBehind = false;
  /** Why the CMS refuses edits to this field (`blocked`), else `null`. */
  blockedReason: string | null = null;
  /** Whether this user may change the field; a reader sends no awareness. Known once loaded. */
  canEdit = false;
  /** Why the CMS will not co-edit this field (`unsupported`), else `null`. */
  notCoEditableReason: string | null = null;

  private readonly listeners = new Set<() => void>();
  private queue: Uint8Array[] = [];
  private inflight: Batch | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private renewTimer: ReturnType<typeof setTimeout> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private awarenessTimer: ReturnType<typeof setTimeout> | null = null;
  private backoff = 0;
  private destroyed = false;
  /** A state was loaded (generation 0 is a real, unstored generation). */
  private loaded = false;
  /** The full state last served for generation 0 (unstored seed). */
  private unstoredUpdate: string | null = null;
  private dirtySinceCheckpoint = false;
  /** The socket was open at least once for this field (so losing it is worth saying). */
  private wasLive = false;
  private grantExpiresAt: string | null = null;
  private readonly unsubscribe: Array<() => void> = [];
  private readonly timers: NonNullable<CoEditProviderOptions['timers']>;

  constructor(private readonly opts: CoEditProviderOptions) {
    // Unbound wrappers: a browser's `setTimeout` throws "Illegal invocation"
    // when called as a method of another object (`this.timers.setTimeout`).
    this.timers = opts.timers ?? {
      setTimeout: ((handler: () => void, ms?: number) => setTimeout(handler, ms)) as typeof setTimeout,
      clearTimeout: (id) => clearTimeout(id),
    };
    this.ydoc = createCoEditDoc();
    this.awareness = new Awareness(this.ydoc);
    this.attach();
    this.unsubscribe.push(opts.channel.subscribe(opts.doc, (frame) => this.onFrame(frame)));
    this.unsubscribe.push(opts.channel.onOpen(() => void this.sync()));
    const offClose = opts.channel.onClose?.(() => this.onChannelClosed());
    if (offClose) this.unsubscribe.push(offClose);
    if (opts.user) this.awareness.setLocalStateField('user', opts.user);
    void this.sync();
  }

  get doc(): string {
    return this.opts.doc;
  }

  /** The oldest undecided capture (what the banner shows), or `null`. */
  get stale(): RichTextDocument | null {
    return this.staleTexts[0]?.doc ?? null;
  }

  /** Why the CMS refused the text the banner shows, when it did. */
  get refusedReason(): string | null {
    return this.staleTexts[0]?.reason ?? null;
  }

  /** Too many undecided versions: the field takes no local edits until one is applied or discarded. */
  get locked(): boolean {
    return this.staleTexts.length >= MAX_STALE;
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
    if (origin === REMOTE || this.destroyed || this.notCoEditableReason !== null) return;
    this.queue.push(update);
    this.dirtySinceCheckpoint = true;
    this.scheduleFlush(this.opts.flushDelayMs ?? 150);
    this.scheduleIdleCheckpoint();
  };

  private readonly onAwarenessUpdate = (
    { added, updated, removed }: { added: number[]; updated: number[]; removed: number[] },
    origin: unknown,
  ) => {
    if (origin === REMOTE || !this.canEdit) return;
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
        // A lapsed grant, or permissions of the site changed and the room
        // wants a fresh one (#916): renew it (and resync) right away. When
        // this user lost access the renewal is refused and co-editing stops.
        if (frame.code === 'DOC_GRANT_EXPIRED' || frame.code === 'DOC_GRANT_RENEW') void this.sync();
        return;
    }
  }

  // ── Sync, join, renew ──────────────────────────────────────────────────

  /** Load what is missing, (re)join the room, resend unacknowledged edits. */
  async sync(): Promise<void> {
    if (this.destroyed) return;
    let state: CoEditState;
    try {
      // Generation 0 is an unstored seed: always load it whole (below), never merge.
      const sv = this.loaded && this.generation !== UNSTORED ? encodeUpdateBase64(Y.encodeStateVector(this.ydoc)) : undefined;
      state = await this.opts.transport.getState(this.opts.doc, sv);
    } catch (err) {
      const { status, code, reason } = errorCode(err);
      if (code === 'NOT_COEDITABLE') {
        this.fallBack(reason);
        return;
      }
      this.setStatus(status && status < 500 ? 'error' : 'offline');
      if (!status || status >= 500) this.scheduleRetry(() => void this.sync());
      return;
    }
    if (this.destroyed) return;
    if (this.loaded && state.generation !== this.generation) {
      await this.reset(state);
      return;
    }
    if (this.loaded && state.generation === UNSTORED && state.update !== this.unstoredUpdate) {
      // A seed of another value (the field was replaced while nobody edited
      // it): replace, never merge two seeds.
      await this.reset(state);
      return;
    }
    if (state.generation === UNSTORED) this.unstoredUpdate = state.update;
    this.loaded = true;
    this.generation = state.generation;
    this.canEdit = state.canEdit !== false;
    if (state.pending) this.itemBehind = state.pending.updates > 0;
    this.blockedReason = state.checkpointError?.message ?? (this.itemBehind ? this.blockedReason : null);
    this.applyRemote(state.update);
    if (this.opts.channel.send({ type: 'doc.join', doc: this.opts.doc, grant: state.grant })) this.wasLive = true;
    this.sendAwareness();
    this.scheduleRenew(state.grantExpiresAt);
    this.backoff = 0;
    // Reconnected: send now, unless the server itself asked to wait (429).
    if (this.retryAfter === null) this.notBefore = 0;
    if (this.hasUnsavedEdits) void this.flush();
    else this.setStatus(this.idleStatus());
  }

  private idleStatus(): CoEditStatus {
    if (this.locked) return 'locked';
    if (this.blockedReason) return 'blocked';
    if (this.stale) return 'stale';
    return this.wasLive && this.opts.channel.sessionId() === null ? 'reconnecting' : 'synced';
  }

  /** Whether the realtime socket is open now. */
  get live(): boolean {
    return this.opts.channel.sessionId() !== null;
  }

  private scheduleRenew(expiresAt: string): void {
    this.grantExpiresAt = expiresAt;
    if (this.renewTimer) this.timers.clearTimeout(this.renewTimer);
    const now = this.opts.now?.() ?? Date.now();
    let delay = Math.max(1_000, Date.parse(expiresAt) - now - GRANT_RENEW_MARGIN_MS);
    // No socket: nothing is pushed to us, so ask for what we are missing.
    if (!this.live) delay = Math.min(delay, LIVE_POLL_MS);
    this.renewTimer = this.timers.setTimeout(() => void this.sync(), delay);
  }

  /** The socket dropped while HTTP may still work: say so and start polling. */
  private onChannelClosed(): void {
    if (this.destroyed || !this.loaded || this.notCoEditableReason !== null) return;
    if (this.grantExpiresAt) this.scheduleRenew(this.grantExpiresAt);
    if (this.status === 'synced') this.setStatus(this.idleStatus());
  }

  /**
   * Stop co-editing this field and hand it back to the normal save (its text
   * is in the form value). Used by the owner when the realtime channel is
   * unavailable: without it the field is not edited together.
   */
  stopCoEditing(reason: string): void {
    this.fallBack(reason);
  }

  /** Run `fn` after the (growing) backoff, at least `atLeastMs`; returns the delay. */
  private scheduleRetry(fn: () => void, atLeastMs = 0): number {
    this.backoff = Math.min(MAX_BACKOFF_MS, this.backoff ? this.backoff * 2 : 1_000);
    const delay = Math.max(this.backoff, atLeastMs);
    this.timers.setTimeout(() => {
      if (!this.destroyed) fn();
    }, delay);
    return delay;
  }

  /**
   * The field was replaced outside the session: load the new generation into
   * a fresh document and keep what this editor had, if it had unsaved or
   * diverging work, as `stale` for an explicit decision.
   */
  private resetting: Promise<void> | null = null;

  private reset(state?: CoEditState): Promise<void> {
    // One at a time: a reset frame and our own request may both ask for it.
    this.resetting ??= this.doReset(state).finally(() => {
      this.resetting = null;
    });
    return this.resetting;
  }

  private async doReset(state?: CoEditState): Promise<void> {
    let next = state;
    if (!next) {
      try {
        next = await this.opts.transport.getState(this.opts.doc);
      } catch (err) {
        const { code, reason } = errorCode(err);
        if (code === 'NOT_COEDITABLE') {
          this.fallBack(reason);
          return;
        }
        this.setStatus('offline');
        this.scheduleRetry(() => void this.reset());
        return;
      }
    }
    // Taken after the round trip, so keystrokes typed meanwhile are kept.
    const previous = yDocToRichText(this.ydoc);
    // The server's word counts too: after a compaction the item holds none
    // of the acknowledged text, though this client has nothing unsent.
    const hadWork = this.hasUnsavedEdits || this.dirtySinceCheckpoint || this.itemBehind;
    this.detach();
    this.awareness.destroy();
    this.queue = [];
    this.inflight = null;
    this.ydoc = createCoEditDoc();
    this.awareness = new Awareness(this.ydoc);
    if (this.opts.user) this.awareness.setLocalStateField('user', this.opts.user);
    this.generation = next.generation;
    this.unstoredUpdate = next.generation === UNSTORED ? next.update : null;
    this.loaded = true;
    this.canEdit = next.canEdit !== false;
    if (next.pending) this.itemBehind = next.pending.updates > 0;
    // A reason reported with the update that caused this reset stays while the item is behind.
    this.blockedReason = next.checkpointError?.message ?? (this.itemBehind ? this.blockedReason : null);
    Y.applyUpdate(this.ydoc, decodeUpdateBase64(next.update)!, REMOTE);
    this.attach();
    this.dirtySinceCheckpoint = false;
    // Kept until the editor applies or discards it: a later reset (another
    // outside write, a compaction) never replaces or drops text the editor
    // has not decided on yet.
    const reason = this.nextStaleReason;
    this.nextStaleReason = null;
    const last = this.staleTexts.at(-1);
    if (
      hadWork &&
      JSON.stringify(previous) !== JSON.stringify(yDocToRichText(this.ydoc)) &&
      JSON.stringify(previous) !== JSON.stringify(last?.doc)
    ) {
      // Never dropped: at MAX_STALE the field is locked (no new local edits),
      // so only server-driven captures can still arrive, and those are kept too.
      this.staleTexts.push({ doc: previous, reason });
    }
    this.epoch += 1;
    this.opts.channel.send({ type: 'doc.join', doc: this.opts.doc, grant: next.grant });
    this.sendAwareness();
    this.scheduleRenew(next.grantExpiresAt);
    this.setStatus(this.idleStatus());
    this.emit();
  }

  /**
   * Discard what was never stored in the item, for everyone: the way out of
   * `blocked`. The CMS allows it only for a stuck document (or an admin);
   * the new generation arrives as a reset, which keeps this editor's unsaved
   * text as `stale`.
   */
  async resetDocument(): Promise<void> {
    const before = this.generation;
    await this.opts.transport.reset(this.opts.doc);
    if (this.resetting) await this.resetting;
    else if (this.generation === before) await this.reset();
  }

  /** Send this editor's awareness state now (after joining). */
  private sendAwareness(): void {
    if (!this.canEdit || this.destroyed) return;
    this.opts.channel.send({
      type: 'doc.awareness',
      doc: this.opts.doc,
      update: encodeUpdateBase64(encodeAwarenessUpdate(this.awareness, [this.ydoc.clientID])),
    });
  }

  /** Apply the stale text again, as a new edit on top of the current document. */
  applyStale(): void {
    const stale = this.staleTexts.shift()?.doc;
    if (!stale) return;
    writePmJsonToFragment(this.ydoc.getXmlFragment(COEDIT_FRAGMENT), richTextToEditorJson(stale));
    this.setStatus(this.hasUnsavedEdits ? 'saving' : this.idleStatus());
    this.emit();
  }

  /** Drop the stale text. */
  discardStale(): void {
    this.staleTexts.shift();
    this.setStatus(this.hasUnsavedEdits ? 'saving' : this.idleStatus());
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

  /** The running send loop: there is never more than one (see {@link flush}). */
  private flushing: Promise<void> | null = null;
  /**
   * No update is sent before this time (ms): the server's `Retry-After`, or
   * the backoff after a failure. Typing meanwhile only queues; the scheduled
   * retry sends everything at once.
   */
  private notBefore = 0;
  /** Leaving: one last attempt, whatever `notBefore` says. */
  private leaving = false;

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  /**
   * Send queued edits; resolves once the queue is empty or sending failed.
   * Single-flight: a call while a loop runs joins it, so a batch is never
   * POSTed twice at once (a flush timer, a retry, a reconnect and a checkpoint
   * may all ask at the same time).
   */
  flush(): Promise<void> {
    this.flushing ??= this.sendLoop().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  /** Hold sending until `ms` from now, and come back then. */
  private holdFor(ms: number): void {
    this.notBefore = Math.max(this.notBefore, this.now() + ms);
  }

  private async sendLoop(): Promise<void> {
    const wait = this.notBefore - this.now();
    if (wait > 0 && !this.leaving) {
      // Throttled or backing off: what was typed waits for the retry already scheduled.
      if (this.hasUnsavedEdits) this.scheduleFlush(wait);
      return;
    }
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
        const outcome = await this.opts.transport.postUpdate(
          { doc: this.opts.doc, generation: this.generation, updateId: batch.id, update: encodeUpdateBase64(batch.update) },
          this.opts.channel.sessionId(),
        );
        if (this.inflight === batch) this.inflight = null;
        this.backoff = 0;
        this.notBefore = 0;
        this.retryAfter = null;
        if (outcome.itemBehind !== undefined) this.itemBehind = outcome.itemBehind;
        this.blockedReason = outcome.checkpointError?.message ?? (this.itemBehind ? this.blockedReason : null);
        if (outcome.generation > this.generation) {
          // Folded in by a compaction: load the new generation (text typed
          // meanwhile is kept as stale, never dropped).
          await this.reset();
          return;
        }
      } catch (err) {
        const { status, code, generation, reason, retryAfter } = errorCode(err);
        if (code === 'GENERATION_CHANGED') {
          if ((generation ?? 0) > this.generation) {
            await this.reset();
            return;
          }
          // Late answer for a generation this editor already reloaded: that
          // batch was kept as stale by the reset; what was typed since stays queued.
          if (this.inflight === batch) this.inflight = null;
          continue;
        }
        if (code === 'CHECKPOINT_FAILING') {
          // Kept (same id) and retried: an edit that fixes the cause, or a
          // reset, unblocks the field.
          this.blockedReason = reason ?? 'The item refuses these edits.';
          this.setStatus('blocked');
          this.emit();
          this.holdFor(this.scheduleRetry(() => void this.flush()));
          return;
        }
        if (status === 429) {
          // Slowed down by the server: keep the batch, say so, and send it
          // again only after the wait the server asked for.
          this.retryAfter = retryAfter ?? 5;
          this.setStatus('throttled');
          this.emit();
          this.holdFor(this.scheduleRetry(() => void this.flush(), this.retryAfter * 1000));
          return;
        }
        if (!status || status >= 500) {
          // Offline or a server hiccup: keep the batch (same id) and retry.
          this.setStatus('offline');
          this.holdFor(this.scheduleRetry(() => void this.flush()));
          return;
        }
        if (code === 'VALIDATION' || code === 'TOO_LARGE' || code === 'INVALID_UPDATE') {
          // The edit itself is refused (the field's validation, the size or
          // shape limits). Resync to what the CMS holds and keep this
          // editor's text as stale, with the reason, for an explicit decision.
          this.inflight = null;
          this.queue = [];
          this.nextStaleReason = reason ?? 'The change was refused.';
          await this.reset();
          return;
        }
        if (code === 'NOT_COEDITABLE') {
          this.fallBack(reason);
          return;
        }
        // Refused for good (no access any more): stop, keep the text local.
        this.inflight = null;
        this.queue = [];
        this.setStatus('error');
        return;
      }
      if (this.destroyed && !this.hasUnsavedEdits) break;
    }
    if (!this.hasUnsavedEdits) {
      this.setStatus(this.idleStatus());
      this.emit();
    }
  }

  /** Store everything sent so far in the item (one revision). */
  async checkpoint(): Promise<void> {
    if (this.notCoEditableReason !== null) return;
    await this.flush();
    if (this.hasUnsavedEdits || (!this.dirtySinceCheckpoint && !this.itemBehind)) return;
    try {
      await this.opts.transport.checkpoint(this.opts.doc);
    } catch (err) {
      const { status, reason } = errorCode(err);
      if (!status || status >= 500) throw err;
      // The item refuses (validation, a pin, a hook): nothing is lost — the
      // content stays in the co-editing document — and the reason is shown.
      this.blockedReason = reason ?? 'The item refuses these edits.';
      this.setStatus(this.idleStatus());
      this.emit();
      return;
    }
    this.dirtySinceCheckpoint = false;
    this.itemBehind = false;
    this.blockedReason = null;
    if (!this.hasUnsavedEdits) this.setStatus(this.idleStatus());
    this.emit();
  }

  /**
   * Stop co-editing this field for good: nothing more is sent (the text is in
   * the form value, which the normal save stores) and the owner is told.
   */
  private fallBack(reason: string | undefined): void {
    if (this.notCoEditableReason !== null) return;
    this.notCoEditableReason = reason ?? 'This field cannot be co-edited.';
    this.queue = [];
    this.inflight = null;
    this.dirtySinceCheckpoint = false;
    this.itemBehind = false;
    for (const timer of [this.flushTimer, this.renewTimer, this.idleTimer]) if (timer) this.timers.clearTimeout(timer);
    this.flushTimer = this.renewTimer = this.idleTimer = null;
    this.setStatus('unsupported');
    this.emit();
    this.opts.onNotCoEditable?.(this.notCoEditableReason);
  }

  /** Leave: send what is left, checkpoint, stop relaying. */
  async destroy(): Promise<void> {
    if (this.destroyed) return;
    if (this.flushTimer) this.timers.clearTimeout(this.flushTimer);
    if (this.renewTimer) this.timers.clearTimeout(this.renewTimer);
    if (this.idleTimer) this.timers.clearTimeout(this.idleTimer);
    if (this.awarenessTimer) this.timers.clearTimeout(this.awarenessTimer);
    this.flushTimer = this.renewTimer = this.idleTimer = this.awarenessTimer = null;
    this.leaving = true;
    try {
      await this.checkpoint();
    } catch {
      // Stored updates stay pending; the next editor's checkpoint folds them in.
    }
    removeAwarenessStates(this.awareness, [this.ydoc.clientID], 'local');
    this.sendAwareness();
    this.destroyed = true;
    this.opts.channel.send({ type: 'doc.leave', doc: this.opts.doc });
    for (const off of this.unsubscribe) off();
    this.detach();
    this.awareness.destroy();
    this.listeners.clear();
  }
}

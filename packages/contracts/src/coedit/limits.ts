/**
 * Bounds of the co-editing channel (#854 CE3). Shared by the CMS and Studio.
 *
 * Memory budget. Every request that touches a document (`/updates`,
 * `/checkpoint`, `GET /state`) decodes the checkpoint state plus every pending
 * update inside one transaction. Measured on yjs 13.6: an adversarial update
 * (many one-character items that cannot merge) costs about 20 bytes of heap
 * per encoded byte; ordinary typing far less. With the caps below the worst
 * case is `maxDocBytes + maxPendingBytes` ≈ 3 MB encoded ≈ 60 MB of heap,
 * inside a 128 MB Workers isolate with room for the request itself.
 */
export const COEDIT_LIMITS = {
  /** Largest single update (base64-decoded bytes) a client may send. */
  maxUpdateBytes: 256 * 1024,
  /** Largest encoded document state the server keeps for one field. */
  maxDocBytes: 2 * 1024 * 1024,
  /**
   * Pending (not yet checkpointed) updates of one document. Past this an
   * update is folded in by a checkpoint; when the item refuses that
   * checkpoint, the state is compacted to its content instead.
   */
  maxPendingUpdates: 300,
  /** Same as {@link maxPendingUpdates}, for the encoded bytes of the pending updates. */
  maxPendingBytes: 1024 * 1024,
  /** A checkpoint is due once this many updates are pending. */
  checkpointPendingUpdates: 100,
  /** A checkpoint is due once the pending updates hold this many bytes. */
  checkpointPendingBytes: 256 * 1024,
  /** A checkpoint runs at most this long after the first pending update. */
  checkpointAfterMs: 10_000,
  /**
   * A pending update older than this means checkpoints keep failing (or no
   * editor came back): reported as `overdue`, checkpointed when an editor
   * opens the document, and it lets the sole author of the pending work reset
   * it. It never blocks anyone's updates.
   */
  checkpointOverdueMs: 60_000,
  /** Updates one user may send to one document per minute. */
  maxUpdatesPerUserPerMinute: 300,
  /**
   * Clients whose items one update may carry. A Studio editor writes as one
   * client (a new one only after reloading); items of many clients never
   * merge — about 17 bytes each even once deleted — so one update carrying
   * thousands of them could fill a document in a few requests.
   */
  maxClientsPerUpdate: 8,
  /** A checkpoint compacts the state (new generation, fresh seed) once it exceeds this … */
  compactAboveBytes: 64 * 1024,
  /** … and this many times the size of a fresh seed of the same content … */
  compactRatio: 8,
  /** … at most this often per document (every editor reloads) … */
  compactEverySeconds: 600,
  /** … but always once the state passes this fraction of `maxDocBytes` (and compaction frees room). */
  compactNearLimitFraction: 0.75,
  /**
   * Recovery compactions (a full document, or a pending log at its cap whose
   * checkpoint fails) of one document at most this often; an update that
   * would need one sooner is answered `429` with `Retry-After` and resent.
   */
  recoveryCompactEverySeconds: 60,
  /** Deepest element nesting a document may reach (ProseMirror content is shallow). */
  maxDepth: 64,
  /** Most elements and text nodes a document may hold. */
  maxNodes: 20_000,
  /** Lifetime of a doc grant; a client refreshes it before it lapses. */
  grantTtlSeconds: 60,
  /** Largest decoded awareness state (JSON) the relay forwards. */
  maxAwarenessStateBytes: 2048,
  /** Sessions of one user that may follow one document at once (tabs, devices). */
  maxSessionsPerUserPerDoc: 8,
  /** Sessions that may follow one document at once. */
  maxMembersPerDoc: 64,
} as const;

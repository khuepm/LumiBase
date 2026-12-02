/** Bounds of the co-editing channel (#854 CE3). Shared by the CMS and Studio. */
export const COEDIT_LIMITS = {
  /** Largest single update (base64-decoded bytes) a client may send. */
  maxUpdateBytes: 256 * 1024,
  /** Largest encoded document state the server keeps for one field. */
  maxDocBytes: 4 * 1024 * 1024,
  /** Pending (not yet checkpointed) updates before a checkpoint is forced. */
  maxPendingUpdates: 500,
  /** A checkpoint runs at most this long after the first pending update. */
  checkpointAfterMs: 10_000,
  /** Lifetime of a doc grant; a client refreshes it before it lapses. */
  grantTtlSeconds: 60,
} as const;

/**
 * SDK commands for field co-editing (#854): `/api/v1/coedit/{state,updates,
 * checkpoint,reset}`. Command factories `(client) => Promise<T>`, like the
 * rest of the REST module.
 *
 * These routes are for a signed-in person in Studio (or another editor UI):
 * API keys, frontend sessions and anonymous callers get `403 FORBIDDEN`. They
 * answer `404 NOT_FOUND`, like an unknown route, while the release flag
 * `co-editing` is off for the site.
 *
 * Yjs updates and state vectors travel base64-encoded
 * (`encodeUpdateBase64` / `decodeUpdateBase64` in `@lumibase/contracts/coedit`);
 * `doc` is `formatCoEditDocKey(...)`: `collection/item/version|~/field/locale|~`.
 */

import { LumiError, type LumiClient, type LumiErrorBody } from "../client";

/** Size of a document's pending (not yet checkpointed) updates. */
export interface CoEditPending {
  readonly updates: number;
  readonly bytes: number;
  /** A checkpoint is overdue. */
  readonly overdue: boolean;
}

/** Why the CMS could not store the co-edited content in the item. */
export interface CoEditCheckpointError {
  readonly code: string;
  readonly message: string;
  readonly contributors?: readonly string[];
}

/** `GET /api/v1/coedit/state`. */
export interface CoEditState {
  readonly doc: string;
  /** `0`: an unstored seed served to a reader; it reloads once the document exists. */
  readonly generation: number;
  readonly canEdit: boolean;
  readonly pending: CoEditPending;
  readonly checkpointError: CoEditCheckpointError | null;
  /** Base64 Yjs update: the whole document, or what the given state vector misses. */
  readonly update: string;
  readonly stateVector: string;
  /** Doc grant for the realtime room (`doc.join`), and when it lapses. */
  readonly grant: string;
  readonly grantExpiresAt: string;
}

/** `POST /api/v1/coedit/updates` body. */
export interface CoEditUpdateInput {
  readonly doc: string;
  readonly generation: number;
  /** Client-chosen id (`[A-Za-z0-9_-]{1,64}`): a retried POST is stored once. */
  readonly updateId: string;
  /** Base64 Yjs update. */
  readonly update: string;
}

/** `POST /api/v1/coedit/updates` result. */
export interface CoEditUpdateResult {
  readonly status: "accepted";
  readonly duplicate: boolean;
  /** Higher than the one sent: a compaction folded the update in; reload that generation. */
  readonly generation: number;
  readonly checkpointed: boolean;
  readonly checkpointError?: CoEditCheckpointError;
  /** The item does not hold everything yet: treat as unsaved work. */
  readonly itemBehind: boolean;
}

/** `POST /api/v1/coedit/checkpoint` result. */
export type CoEditCheckpointResult =
  | { readonly status: "idle"; readonly generation: number }
  | {
      readonly status: "checkpointed";
      readonly generation: number;
      readonly contributors: readonly string[];
      readonly itemVersion: number | null;
    }
  | { readonly status: "generation-changed"; readonly generation: number };

/** `POST /api/v1/coedit/reset` result. */
export type CoEditResetResult =
  | { readonly status: "idle"; readonly generation: number }
  | { readonly status: "reset"; readonly generation: number; readonly discarded: number };

/** Header carrying the caller's realtime session id, so its own update is not relayed back to it. */
export const COEDIT_SESSION_HEADER = "X-Lumi-Realtime-Session";

/**
 * Every `errors[0].code` the co-editing routes return, carried on
 * `LumiError.body`. Read it with {@link coEditErrorCode}.
 */
export const COEDIT_ERROR_CODES = [
  "VALIDATION",
  "FORBIDDEN",
  "NOT_FOUND",
  /** Not a rich-text field, a sensitive one, or a stored value over the co-editing structure limits: use the normal save. */
  "NOT_COEDITABLE",
  /** The field was replaced outside the session; `errors[0].generation` is the new one. */
  "GENERATION_CHANGED",
  "INVALID_UPDATE",
  "TOO_LARGE",
  "CHECKPOINT_CONFLICT",
  "CHECKPOINT_REFUSED",
  "RESET_NOT_ALLOWED",
  /** Slow down: `LumiError.retryAfter` says for how long. */
  "RATE_LIMITED",
  "AUTH_NOT_CONFIGURED",
] as const;

export type CoEditErrorCode = (typeof COEDIT_ERROR_CODES)[number];

const KNOWN_CODES: ReadonlySet<string> = new Set(COEDIT_ERROR_CODES);

/**
 * The typed `errors[0].code` of a rejected co-editing call, or `null` when
 * `err` is not a `LumiError` with a known code.
 */
export function coEditErrorCode(err: unknown): CoEditErrorCode | null {
  if (!(err instanceof LumiError)) return null;
  const code: unknown = (err.body as LumiErrorBody | undefined)?.errors?.[0]?.code;
  return typeof code === "string" && KNOWN_CODES.has(code) ? (code as CoEditErrorCode) : null;
}

/**
 * Join or resync a co-edited field: the document (or, with `stateVector`,
 * only what it is missing) and a 60-second doc grant for the realtime room.
 */
export function getCoEditState(doc: string, options: { stateVector?: string } = {}) {
  return async (client: LumiClient): Promise<CoEditState> => {
    const query = new URLSearchParams({ doc, ...(options.stateVector ? { sv: options.stateVector } : {}) });
    return (await client.rawRequest<CoEditState>(`/api/v1/coedit/state?${query}`)).data;
  };
}

/** Store one Yjs update; the CMS relays it to the other editors once stored. */
export function postCoEditUpdate(input: CoEditUpdateInput, options: { sessionId?: string | null } = {}) {
  return async (client: LumiClient): Promise<CoEditUpdateResult> =>
    (
      await client.rawRequest<CoEditUpdateResult>("/api/v1/coedit/updates", {
        method: "POST",
        headers: options.sessionId ? { [COEDIT_SESSION_HEADER]: options.sessionId } : undefined,
        body: JSON.stringify(input),
      })
    ).data;
}

/** Fold the pending updates into the item (one revision listing every contributor). */
export function checkpointCoEdit(doc: string) {
  return async (client: LumiClient): Promise<CoEditCheckpointResult> =>
    (await client.rawRequest<CoEditCheckpointResult>("/api/v1/coedit/checkpoint", { method: "POST", body: JSON.stringify({ doc }) }))
      .data;
}

/** Drop what was never stored in the item and re-seed from the stored value (stuck document, or an admin). */
export function resetCoEdit(doc: string) {
  return async (client: LumiClient): Promise<CoEditResetResult> =>
    (await client.rawRequest<CoEditResetResult>("/api/v1/coedit/reset", { method: "POST", body: JSON.stringify({ doc }) })).data;
}

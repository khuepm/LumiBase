/**
 * Marketplace version lifecycle (#646, epic #643 M03): yank, unpublish,
 * deprecate.
 *
 * Rules (kept here, enforced by `routes/marketplace-lifecycle.ts`):
 *  - A published version is immutable and its number is never reused: a yank
 *    or unpublish only sets a flag, the row (and its `published_at`) stays, so
 *    the (slug, version) unique index and slug ownership keep holding.
 *  - Yank hides ONE version from catalogs, /updates offers and new installs.
 *    Sites that already installed it keep running it.
 *  - Unpublish hides the WHOLE listing, and only inside a short window after
 *    the listing's first publish; afterwards versions are yanked one by one.
 *  - Only the slug owner may change state. Ownership is proven per request by
 *    an Ed25519 signature, made with a key of the owning publisher, over a
 *    canonical action message (below) — never by a client claim.
 */

import { z } from 'zod';
import { sha256Hex, verifyBundle } from '@lumibase/contracts/extensions';
import type { ExtensionRow } from './marketplace-catalog';
import type { ExtensionVerifierService } from './extension-verifier';

export type LifecycleAction = 'yank' | 'unpublish' | 'deprecate';

export const DEFAULT_UNPUBLISH_WINDOW_HOURS = 72;
/** A signed action proof is valid this long around its `issuedAt`. */
export const PROOF_MAX_SKEW_MS = 5 * 60 * 1000;

/**
 * The exact UTF-8 bytes a publisher signs to authorise an action:
 * `lumibase-marketplace-action/v1\n<action>\n<slug>\n<version|*>\n<issuedAt>`.
 * `version` is `*` for listing-level actions (unpublish, deprecate).
 */
export function actionMessage(action: LifecycleAction, slug: string, version: string | null, issuedAt: string): string {
  return `lumibase-marketplace-action/v1\n${action}\n${slug}\n${version ?? '*'}\n${issuedAt}`;
}

/** Proof fields every lifecycle body carries. */
export const proofFields = {
  publisherKeyId: z.string().min(1).max(200),
  signature: z.string().min(1).max(2048),
  signatureAlg: z.literal('ed25519').default('ed25519'),
  issuedAt: z.string().datetime(),
};

export const yankSchema = z.object({
  ...proofFields,
  reason: z.string().trim().min(1).max(500),
  /** Force `enabled=false` on every site running the yanked version (security yank). */
  disableInstalled: z.boolean().optional(),
});

export const unpublishSchema = z.object({ ...proofFields });

export const deprecateSchema = z.object({
  ...proofFields,
  message: z.string().trim().min(1).max(500).optional(),
  replacedBy: z.string().regex(/^[a-z0-9-]+$/).max(120).optional(),
  /** Remove the notice instead of setting one. */
  clear: z.boolean().optional(),
});

export type ProofFailure = 'expired' | 'invalid';

/** Verify the signed action proof. Returns null when valid. */
export async function verifyActionProof(
  verifier: ExtensionVerifierService,
  action: LifecycleAction,
  slug: string,
  version: string | null,
  proof: { publisherKeyId: string; signature: string; issuedAt: string },
  now: Date = new Date(),
): Promise<ProofFailure | null> {
  if (Math.abs(now.getTime() - new Date(proof.issuedAt).getTime()) > PROOF_MAX_SKEW_MS) return 'expired';
  const bytes = new TextEncoder().encode(actionMessage(action, slug, version, proof.issuedAt));
  const result = await verifyBundle(
    bytes,
    {
      sha256: await sha256Hex(bytes),
      signature: proof.signature,
      keyId: proof.publisherKeyId,
      alg: 'ed25519',
    },
    (id) => verifier.resolveKey(id),
  );
  return result.ok ? null : 'invalid';
}

/** Unpublish window in ms (`MARKETPLACE_UNPUBLISH_WINDOW_HOURS`, default 72h; invalid -> default). */
export function unpublishWindowMs(raw: string | undefined): number {
  const hours = Number(raw);
  return (Number.isFinite(hours) && hours >= 0 && raw !== undefined && raw !== '' ? hours : DEFAULT_UNPUBLISH_WINDOW_HOURS) * 3_600_000;
}

/** Earliest publish time of the listing, or null when nothing was ever published. */
export function firstPublishedAt(rows: readonly Pick<ExtensionRow, 'publishedAt'>[]): Date | null {
  let first: Date | null = null;
  for (const r of rows) if (r.publishedAt && (!first || r.publishedAt < first)) first = r.publishedAt;
  return first;
}

export function withinUnpublishWindow(first: Date | null, windowMs: number, now: Date = new Date()): boolean {
  return first !== null && now.getTime() - first.getTime() <= windowMs;
}

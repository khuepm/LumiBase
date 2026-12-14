import type { ItemRow } from '@lumibase/sdk';
import { mergeDrafts, type MergeResult } from './stale-merge';

/**
 * The save lost a race: the item changed after the draft was loaded, and the
 * server refused the write with 412 PRECONDITION_FAILED (`If-Match`).
 */
export function isPreconditionFailed(err: unknown): boolean {
  const e = err as { status?: number; body?: { errors?: Array<{ code?: string }> } } | null;
  return e?.status === 412 && e.body?.errors?.[0]?.code === 'PRECONDITION_FAILED';
}

type Data = Record<string, unknown>;

/** What the editor loaded: the base of the three-way merge (#685). */
export interface SaveBase {
  readonly version: number | undefined;
  readonly data: Data;
  readonly publishAt: string | null;
  readonly unpublishAt: string | null;
}

/** What the editor wants to save. */
export interface SaveChanges {
  readonly data: Data;
  readonly publishAt: string | null;
  readonly unpublishAt: string | null;
}

export interface SaveOutcome {
  readonly saved: ItemRow;
  /** Set when the save was retried over a newer version (#854): what was folded in. */
  readonly merged: MergeResult | null;
}

const SCHEDULE = ['publishAt', 'unpublishAt'] as const;

/**
 * Save with `If-Match` on the base version. When that loses a race to an edit
 * of *other* fields (#854 — independent concurrent edits merge instead of
 * rejecting), fold the newer version into the draft with {@link mergeDrafts}
 * and retry once on the newer version. Anything both sides changed
 * differently — a field or a schedule date — is not retried: the 412 surfaces
 * and the editor reconciles it explicitly (#685 banner). A second race also
 * surfaces, so a busy item never loops.
 */
export async function saveMergingIndependentEdits(
  base: SaveBase,
  changes: SaveChanges,
  read: () => Promise<ItemRow>,
  write: (changes: SaveChanges, ifMatch: number | undefined) => Promise<ItemRow>,
): Promise<SaveOutcome> {
  try {
    return { saved: await write(changes, base.version), merged: null };
  } catch (error) {
    if (!isPreconditionFailed(error) || base.version === undefined) throw error;
    const latest = await read();
    if (latest.version === undefined || latest.version <= base.version) throw error;
    const result = mergeDrafts(base.data, changes.data, (latest.data ?? {}) as Data);
    if (result.conflicts.length > 0) throw error;
    const schedule = { publishAt: changes.publishAt, unpublishAt: changes.unpublishAt };
    for (const key of SCHEDULE) {
      const theirs = latest[key] ?? null;
      const mine = changes[key];
      if (theirs === base[key] || theirs === mine) continue;
      if (mine !== base[key]) throw error; // both changed it differently
      schedule[key] = theirs; // only they changed it
    }
    const retried = { data: result.data, ...schedule };
    return { saved: await write(retried, latest.version), merged: result };
  }
}

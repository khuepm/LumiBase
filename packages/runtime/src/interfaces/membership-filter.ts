/**
 * Optional runtime capability: approximate set membership (a Bloom filter) with
 * rebuild-and-swap (#1183).
 *
 * `false` from {@link MembershipFilterProvider.mightContain} means "never
 * added"; `true` means "maybe", and the caller confirms it against the source
 * of truth. Every operation that cannot give that guarantee (no filter, a filter
 * evicted or swapped away mid-call) answers `null` or throws, never `false`.
 *
 * Plain Bloom rather than cuckoo: adds are idempotent and commute, so retries
 * and concurrent writers cannot corrupt the filter. Removed members stay until
 * the next rebuild and cost one extra lookup.
 */
export interface MembershipFilterSpec {
  /** Distinct members the filter is sized for. */
  capacity: number;
  /** Target false-positive rate at `capacity`, in (0, 1). */
  errorRate: number;
  /** Opaque description of how keys were derived; compared by the caller. */
  tag: string;
}

export interface MembershipFilterInfo extends MembershipFilterSpec {
  /** Epoch ms the live filter's rebuild began: it holds every member committed before this. */
  builtFrom: number;
  /** Epoch ms up to which the source of truth is known to be reflected. */
  syncedAt: number;
  /** Share of bits set, 0..1 (0.5 at `capacity`). Redis reports an estimate. */
  fillRatio: number;
}

export interface MembershipCheck {
  tag: string;
  syncedAt: number;
  /** One entry per requested member, in order. */
  mightContain: boolean[];
}

export interface MembershipFilterProvider {
  /** False when the backend lacks the primitive (a Redis without Bloom commands). Never throws. */
  isAvailable(): Promise<boolean>;
  /** Add to the live filter and to a rebuild in progress. No-op when neither exists. */
  add(key: string, members: readonly string[]): Promise<void>;
  /** `null` when there is no usable live filter. */
  mightContain(key: string, members: readonly string[]): Promise<MembershipCheck | null>;
  info(key: string): Promise<MembershipFilterInfo | null>;
  /**
   * Start an empty filter beside the live one. Returns its token, or `null`
   * while another rebuild younger than `leaseMs` holds the key. Read the source
   * of truth only after this resolves: from here on `add` writes both filters.
   */
  beginRebuild(key: string, spec: MembershipFilterSpec, opts: { leaseMs: number }): Promise<string | null>;
  /** Rejects with {@link MembershipRebuildLostError} when the rebuild is gone. */
  addToRebuild(key: string, token: string, members: readonly string[]): Promise<void>;
  /** Swap the rebuild in as the live filter and drop the old one. */
  commitRebuild(key: string, token: string): Promise<void>;
  abortRebuild(key: string, token: string): Promise<void>;
  /** Record that members committed before `syncedAt` are all in the live filter. */
  markSynced(key: string, syncedAt: number): Promise<void>;
}

/** The rebuild was superseded, evicted or aborted; start a new one. */
export class MembershipRebuildLostError extends Error {
  constructor() {
    super('membership filter rebuild no longer exists');
    this.name = 'MembershipRebuildLostError';
  }
}

/** True when the runtime carries the optional membership-filter capability. */
export function hasMembershipFilter<T extends object>(
  runtime: T | null | undefined,
): runtime is T & { membershipFilter: MembershipFilterProvider } {
  const candidate = (runtime as { membershipFilter?: Partial<MembershipFilterProvider> } | null | undefined)
    ?.membershipFilter;
  return typeof candidate?.mightContain === 'function' && typeof candidate.add === 'function';
}

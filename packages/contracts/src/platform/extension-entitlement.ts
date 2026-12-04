/**
 * Extension entitlements: contracts (#664, M21).
 *
 * An extension can learn at run time whether it may unlock its paid features
 * on the site it is running for, without shipping a secret in its bundle. The
 * host answers from the entitlements seam ({@link EntitlementResolver}) and
 * hands the answer to the extension as plain data. The same data crosses the
 * out-of-process host boundary unchanged, which is why everything here is
 * serialisable and the methods are added by {@link bindExtensionEntitlement}
 * on whichever side of the boundary reads it.
 *
 * Semantics, fixed for every host:
 *
 *  - Nothing registered means nothing changes: with no entitlements resolver
 *    (a self-hosted instance) every extension is `active`, source
 *    `self-hosted`, and every key reads `'unlimited'`. That is the seam's
 *    documented default ("unlimited").
 *  - Once a resolver is registered, extension keys are grants, not limits.
 *    A key the resolver does not list is NOT granted (`has()` is false,
 *    `limit()` is 0). This deliberately differs from `limitFor`, where an
 *    unlisted key is unlimited: a paid feature must be granted explicitly.
 *  - A resolver that throws or answers with something malformed yields
 *    status `unavailable`: nothing is granted (fail closed), but the host does
 *    not disable the extension, so its free tier keeps working through a
 *    resolver outage. Grace while offline is the resolver's job (it answers
 *    `grace`), as for every other seam.
 *  - `revoked` and `expired` disable the extension: the host does not call its
 *    handlers. Nothing else does.
 *
 * Pure types and pure functions; no runtime dependency.
 */

import type { LimitValue, TenantRef } from './index';

/** Where the extension stands on this site. */
export type ExtensionEntitlementStatus =
  /** Entitled. */
  | 'active'
  /** Entitled on a cached answer while the authority is unreachable. */
  | 'grace'
  /** Not entitled (never bought, or the free tier). The extension still runs. */
  | 'none'
  /** The entitlement ended. The host does not call the extension. */
  | 'expired'
  /** The entitlement was withdrawn (refund, abuse). The host does not call the extension. */
  | 'revoked'
  /** The resolver failed. Nothing is granted; the extension still runs. */
  | 'unavailable';

/**
 * Who answered: the host with no resolver registered, the operator's resolver,
 * or the extension itself from a signed license key (`verifyLicenseKey`).
 */
export type ExtensionEntitlementSource = 'self-hosted' | 'platform' | 'license-key';

/** What the answer is about. An entitlement never describes another site. */
export interface ExtensionEntitlementScope {
  siteId: string;
  /** Extension name as installed (`extensions.name`). */
  extension: string;
}

/** The answer as data: what the host injects and what crosses process boundaries. */
export interface ExtensionEntitlementState {
  /** Shape version. */
  v: 1;
  status: ExtensionEntitlementStatus;
  source: ExtensionEntitlementSource;
  scope: ExtensionEntitlementScope;
  /** Plan or tier name chosen by the authority (`free`, `pro`, …); `null` when none. */
  tier: string | null;
  /** ISO-8601 instant the entitlement ends; `null` when it does not. */
  expiresAt: string | null;
  /**
   * Granted keys with their values, without the `extensions.<name>.` prefix.
   * `0` means not granted. Ignored when {@link unrestricted} is true.
   */
  limits: Readonly<Record<string, LimitValue>>;
  /** Every key is granted and unlimited (self-hosted, no resolver). */
  unrestricted: boolean;
  /** Machine-readable reason for a status other than `active`, e.g. `RESOLVER_FAILED`. */
  reason: string | null;
}

/** The view an extension handler receives: the data plus two read helpers. */
export interface ExtensionEntitlement extends Readonly<ExtensionEntitlementState> {
  /** True while the status is `active` or `grace`. */
  readonly entitled: boolean;
  /** Whether `feature` is granted. Unknown keys are false; so is everything when not entitled. */
  has(feature: string): Promise<boolean>;
  /** The granted value of `dimension`; 0 when not granted or not entitled. */
  limit(dimension: string): Promise<LimitValue>;
}

// ─── Resolver side ────────────────────────────────────────────────────────────

/** Input of {@link ExtensionEntitlementCapableResolver.extension}. */
export interface ExtensionEntitlementRequest {
  tenant: TenantRef;
  /** Extension name as installed. */
  extension: string;
}

/** What a resolver answers for one extension on one site. */
export interface ExtensionEntitlementGrant {
  status: Exclude<ExtensionEntitlementStatus, 'unavailable'>;
  tier?: string | null;
  /** ISO-8601. An `active` grant past this instant is read as `expired`; `grace` is not. */
  expiresAt?: string | null;
  /** Granted keys (no prefix). Unlisted keys are not granted. */
  limits?: Readonly<Record<string, LimitValue>>;
}

/** Statuses under which the extension's paid keys are readable. */
const ENTITLED: ReadonlySet<ExtensionEntitlementStatus> = new Set(['active', 'grace']);
/** Statuses under which the host does not call the extension at all. */
const DISABLED: ReadonlySet<ExtensionEntitlementStatus> = new Set(['expired', 'revoked']);
const STATUSES: ReadonlySet<string> = new Set(['active', 'grace', 'none', 'expired', 'revoked', 'unavailable']);
const SOURCES: ReadonlySet<string> = new Set(['self-hosted', 'platform', 'license-key']);

/** Snapshot key prefix of an extension's grants: `extensions.<name>`. */
export function extensionEntitlementKey(extension: string): string {
  return `extensions.${extension}`;
}

export function isEntitledStatus(status: ExtensionEntitlementStatus): boolean {
  return ENTITLED.has(status);
}

/** Whether the host must skip the extension's handlers. */
export function isDisablingStatus(status: ExtensionEntitlementStatus): boolean {
  return DISABLED.has(status);
}

/** The self-hosted answer: active, unrestricted. */
export function selfHostedEntitlement(scope: ExtensionEntitlementScope): ExtensionEntitlementState {
  return { v: 1, status: 'active', source: 'self-hosted', scope, tier: null, expiresAt: null, limits: {}, unrestricted: true, reason: null };
}

/** The fail-closed answer: nothing granted, `reason` says why. */
export function unavailableEntitlement(
  scope: ExtensionEntitlementScope,
  reason: string,
  source: ExtensionEntitlementSource = 'platform',
): ExtensionEntitlementState {
  return { v: 1, status: 'unavailable', source, scope, tier: null, expiresAt: null, limits: {}, unrestricted: false, reason };
}

function isLimitValue(value: unknown): value is LimitValue {
  return value === 'unlimited' || (typeof value === 'number' && Number.isFinite(value) && value >= 0);
}

function cleanLimits(raw: unknown): Record<string, LimitValue> | null {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out: Record<string, LimitValue> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!isLimitValue(value)) return null;
    out[key] = value;
  }
  return out;
}

function isoOrNull(raw: unknown): string | null | undefined {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string' || Number.isNaN(Date.parse(raw))) return undefined;
  return new Date(raw).toISOString();
}

/**
 * Turn a resolver's grant into the state the host injects. Returns `null` when
 * the grant is malformed (the caller then answers {@link unavailableEntitlement}).
 * An `active` grant whose `expiresAt` has passed reads as `expired`.
 */
export function stateFromGrant(
  grant: unknown,
  scope: ExtensionEntitlementScope,
  now: number = Date.now(),
): ExtensionEntitlementState | null {
  if (!grant || typeof grant !== 'object') return null;
  const g = grant as Record<string, unknown>;
  if (typeof g.status !== 'string' || !STATUSES.has(g.status) || g.status === 'unavailable') return null;
  const limits = cleanLimits(g.limits);
  const expiresAt = isoOrNull(g.expiresAt);
  if (!limits || expiresAt === undefined) return null;
  if (g.tier !== undefined && g.tier !== null && typeof g.tier !== 'string') return null;
  let status = g.status as ExtensionEntitlementStatus;
  let reason: string | null = status === 'active' ? null : status.toUpperCase();
  // `grace` is the resolver saying "past due, still honoured", so only an
  // `active` grant is expired by the clock.
  if (status === 'active' && expiresAt !== null && Date.parse(expiresAt) <= now) {
    status = 'expired';
    reason = 'EXPIRED';
  }
  return {
    v: 1,
    status,
    source: 'platform',
    scope,
    tier: (g.tier as string | null | undefined) ?? null,
    expiresAt,
    limits,
    unrestricted: false,
    reason,
  };
}

/**
 * Derive an extension's state from a plain entitlement snapshot, for resolvers
 * that do not implement `extension()`. The extension is `active` when the
 * snapshot lists `extensions.<name>` with a non-zero value, and `none`
 * otherwise; its keys are the listed `extensions.<name>.<key>` entries. Only
 * the snapshot's own keys count, so a snapshot that limits nothing grants
 * nothing here.
 */
export function stateFromSnapshotLimits(
  limits: Readonly<Record<string, LimitValue>>,
  scope: ExtensionEntitlementScope,
): ExtensionEntitlementState {
  const root = extensionEntitlementKey(scope.extension);
  const prefix = `${root}.`;
  const granted: Record<string, LimitValue> = {};
  for (const key of Object.keys(limits)) {
    const value = limits[key];
    if (key.startsWith(prefix) && isLimitValue(value)) granted[key.slice(prefix.length)] = value;
  }
  const rootValue = Object.hasOwn(limits, root) ? limits[root] : undefined;
  const active = rootValue !== undefined && isLimitValue(rootValue) && rootValue !== 0;
  return {
    v: 1,
    status: active ? 'active' : 'none',
    source: 'platform',
    scope,
    tier: null,
    expiresAt: null,
    limits: granted,
    unrestricted: false,
    reason: active ? null : 'NOT_ENTITLED',
  };
}

/**
 * Validate state that arrived from elsewhere (IPC, a header, an API response).
 * Anything malformed is `null`; callers treat that as not entitled.
 */
export function parseExtensionEntitlementState(raw: unknown): ExtensionEntitlementState | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as Record<string, unknown>;
  const scope = s.scope as Record<string, unknown> | null | undefined;
  if (s.v !== 1) return null;
  if (typeof s.status !== 'string' || !STATUSES.has(s.status)) return null;
  if (typeof s.source !== 'string' || !SOURCES.has(s.source)) return null;
  if (!scope || typeof scope !== 'object' || typeof scope.siteId !== 'string' || typeof scope.extension !== 'string') return null;
  const limits = cleanLimits(s.limits);
  const expiresAt = isoOrNull(s.expiresAt);
  if (!limits || expiresAt === undefined) return null;
  if (s.tier !== null && typeof s.tier !== 'string') return null;
  if (s.reason !== null && typeof s.reason !== 'string') return null;
  if (typeof s.unrestricted !== 'boolean') return null;
  return {
    v: 1,
    status: s.status as ExtensionEntitlementStatus,
    source: s.source as ExtensionEntitlementSource,
    scope: { siteId: scope.siteId, extension: scope.extension },
    tier: s.tier as string | null,
    expiresAt,
    limits,
    unrestricted: s.unrestricted,
    reason: s.reason as string | null,
  };
}

/** The serialisable part of a bound entitlement (drops the methods). */
export function toExtensionEntitlementState(e: ExtensionEntitlementState): ExtensionEntitlementState {
  return {
    v: 1,
    status: e.status,
    source: e.source,
    scope: { siteId: e.scope.siteId, extension: e.scope.extension },
    tier: e.tier,
    expiresAt: e.expiresAt,
    limits: { ...e.limits },
    unrestricted: e.unrestricted,
    reason: e.reason,
  };
}

/** Synchronous read of one key under the rules above. */
export function entitlementLimit(state: ExtensionEntitlementState, key: string): LimitValue {
  if (!ENTITLED.has(state.status)) return 0;
  if (state.unrestricted) return 'unlimited';
  return Object.hasOwn(state.limits, key) ? state.limits[key]! : 0;
}

/** Add `entitled`, `has()` and `limit()` to a state. The result is frozen. */
export function bindExtensionEntitlement(state: ExtensionEntitlementState): ExtensionEntitlement {
  const data = toExtensionEntitlementState(state);
  return Object.freeze({
    ...data,
    limits: Object.freeze(data.limits),
    scope: Object.freeze(data.scope),
    entitled: ENTITLED.has(data.status),
    has: (feature: string) => Promise.resolve(entitlementLimit(data, feature) !== 0),
    limit: (dimension: string) => Promise.resolve(entitlementLimit(data, dimension)),
  });
}

/** Error body when the host refuses to run an extension (`revoked`/`expired`). */
export interface ExtensionEntitlementDeniedBody {
  errors: [
    {
      code: 'EXTENSION_NOT_ENTITLED';
      message: string;
      extension: string;
      status: ExtensionEntitlementStatus;
      retryable: false;
    },
  ];
}

export function extensionEntitlementDeniedBody(state: ExtensionEntitlementState): ExtensionEntitlementDeniedBody {
  return {
    errors: [
      {
        code: 'EXTENSION_NOT_ENTITLED',
        message: `Extension "${state.scope.extension}" is disabled on this site: its entitlement is ${state.status}.`,
        extension: state.scope.extension,
        status: state.status,
        retryable: false,
      },
    ],
  };
}

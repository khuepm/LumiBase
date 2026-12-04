/**
 * Runtime entitlements for extensions (#664, M21).
 *
 * The host tells an extension, on every call, whether it may unlock its paid
 * features on the site it runs for: `ctx.entitlement` on hooks and MCP tools,
 * a request header on endpoints, `getUiEntitlement()` in the Studio. Nothing
 * secret ships in the bundle.
 *
 * Structurally identical to `ExtensionEntitlementState` in
 * `@lumibase/contracts/platform` (this SDK stays dependency-free); a parity
 * test in the CMS keeps the two in step.
 *
 * Fail closed everywhere: an absent `ctx.entitlement` (older CMS), malformed
 * data, or a method that throws all read as "not entitled". Use
 * {@link entitlementOf} instead of touching `ctx.entitlement` directly and a
 * bundle runs unchanged on old and new hosts.
 */

export type ExtensionEntitlementStatus = 'active' | 'grace' | 'none' | 'expired' | 'revoked' | 'unavailable';
export type ExtensionEntitlementSource = 'self-hosted' | 'platform' | 'license-key';
export type EntitlementLimitValue = number | 'unlimited';

export interface ExtensionEntitlementScope {
  siteId: string;
  extension: string;
}

export interface ExtensionEntitlementState {
  v: 1;
  status: ExtensionEntitlementStatus;
  source: ExtensionEntitlementSource;
  scope: ExtensionEntitlementScope;
  /** Plan or tier (`free`, `pro`, …), for one bundle that serves several tiers. */
  tier: string | null;
  /** ISO-8601; `null` when it does not end. */
  expiresAt: string | null;
  /** Granted keys; `0` means not granted. Ignored when `unrestricted`. */
  limits: Readonly<Record<string, EntitlementLimitValue>>;
  /** Every key granted, unlimited (self-hosted CMS with no entitlements resolver). */
  unrestricted: boolean;
  /** Why the status is not `active`, e.g. `NOT_ENTITLED`, `RESOLVER_FAILED`. */
  reason: string | null;
}

export interface ExtensionEntitlement extends Readonly<ExtensionEntitlementState> {
  /** True while the status is `active` or `grace`. */
  readonly entitled: boolean;
  /** Whether `feature` is granted. Unknown keys are false. */
  has(feature: string): Promise<boolean>;
  /** Granted value of `dimension`; 0 when not granted. */
  limit(dimension: string): Promise<EntitlementLimitValue>;
}

const STATUSES: ReadonlySet<string> = new Set(['active', 'grace', 'none', 'expired', 'revoked', 'unavailable']);
const SOURCES: ReadonlySet<string> = new Set(['self-hosted', 'platform', 'license-key']);

function isLimitValue(value: unknown): value is EntitlementLimitValue {
  return value === 'unlimited' || (typeof value === 'number' && Number.isFinite(value) && value >= 0);
}

function cleanLimits(raw: unknown): Record<string, EntitlementLimitValue> | null {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out: Record<string, EntitlementLimitValue> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!isLimitValue(value)) return null;
    out[key] = value;
  }
  return out;
}

/** Validate entitlement data from the host. Malformed → `null`. */
export function parseEntitlementState(raw: unknown): ExtensionEntitlementState | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as Record<string, unknown>;
  const scope = s.scope as Record<string, unknown> | null | undefined;
  if (s.v !== 1) return null;
  if (typeof s.status !== 'string' || !STATUSES.has(s.status)) return null;
  if (typeof s.source !== 'string' || !SOURCES.has(s.source)) return null;
  if (!scope || typeof scope !== 'object' || typeof scope.siteId !== 'string' || typeof scope.extension !== 'string') return null;
  const limits = cleanLimits(s.limits);
  if (!limits) return null;
  if (s.expiresAt !== null && (typeof s.expiresAt !== 'string' || Number.isNaN(Date.parse(s.expiresAt)))) return null;
  if (s.tier !== null && typeof s.tier !== 'string') return null;
  if (s.reason !== null && typeof s.reason !== 'string') return null;
  if (typeof s.unrestricted !== 'boolean') return null;
  return {
    v: 1,
    status: s.status as ExtensionEntitlementStatus,
    source: s.source as ExtensionEntitlementSource,
    scope: { siteId: scope.siteId, extension: scope.extension },
    tier: s.tier as string | null,
    expiresAt: s.expiresAt as string | null,
    limits,
    unrestricted: s.unrestricted,
    reason: s.reason as string | null,
  };
}

/** A state that grants nothing, with `reason` saying why. */
export function unavailableState(
  scope: ExtensionEntitlementScope,
  reason: string,
  source: ExtensionEntitlementSource = 'platform',
): ExtensionEntitlementState {
  return { v: 1, status: 'unavailable', source, scope, tier: null, expiresAt: null, limits: {}, unrestricted: false, reason };
}

function limitOf(state: ExtensionEntitlementState, key: string): EntitlementLimitValue {
  if (state.status !== 'active' && state.status !== 'grace') return 0;
  if (state.unrestricted) return 'unlimited';
  return Object.hasOwn(state.limits, key) ? state.limits[key]! : 0;
}

/** Add `entitled`, `has()` and `limit()` to validated data. Frozen. */
export function bindEntitlement(state: ExtensionEntitlementState): ExtensionEntitlement {
  const data: ExtensionEntitlementState = { ...state, scope: Object.freeze({ ...state.scope }), limits: Object.freeze({ ...state.limits }) };
  return Object.freeze({
    ...data,
    entitled: data.status === 'active' || data.status === 'grace',
    has: (feature: string) => Promise.resolve(limitOf(data, feature) !== 0),
    limit: (dimension: string) => Promise.resolve(limitOf(data, dimension)),
  });
}

/**
 * The entitlement a handler can rely on, from its `ctx`. Fail closed:
 *
 *  - no `ctx.entitlement` (a CMS without #664) → `unavailable`, reason `HOST_UNSUPPORTED`;
 *  - data that does not validate → `unavailable`, reason `MALFORMED`.
 *
 * The returned `has()`/`limit()` are computed from the validated data and
 * never throw.
 *
 * `fallback.extension` names the extension in the fallback scope.
 */
export function entitlementOf(
  ctx: { readonly entitlement?: unknown; readonly siteId?: string } | null | undefined,
  fallback: { extension?: string; reason?: string } = {},
): ExtensionEntitlement {
  const scope = { siteId: typeof ctx?.siteId === 'string' ? ctx.siteId : '', extension: fallback.extension ?? '' };
  const raw = ctx?.entitlement;
  if (raw === undefined || raw === null) return bindEntitlement(unavailableState(scope, fallback.reason ?? 'HOST_UNSUPPORTED'));
  const state = parseEntitlementState(raw);
  if (!state) return bindEntitlement(unavailableState(scope, 'MALFORMED'));
  // Rebuilt from the validated data rather than calling the host's methods:
  // the answer depends on nothing else, and nothing here can throw.
  return bindEntitlement(state);
}

/** Thrown by {@link requireEntitlement}. */
export class EntitlementError extends Error {
  readonly code = 'ENTITLEMENT_REQUIRED' as const;
  constructor(
    readonly extension: string,
    readonly feature: string,
    readonly status: ExtensionEntitlementStatus,
    readonly reason: string | null,
  ) {
    super(
      `Extension "${extension || 'unknown'}" is not entitled to "${feature}" on this site (status: ${status}${reason ? `, reason: ${reason}` : ''}).`,
    );
    this.name = 'EntitlementError';
  }
}

/** Throw {@link EntitlementError} unless `feature` is granted. */
export async function requireEntitlement(entitlement: ExtensionEntitlement, feature: string): Promise<void> {
  if (!(await entitlement.has(feature))) {
    throw new EntitlementError(entitlement.scope.extension, feature, entitlement.status, entitlement.reason);
  }
}

/** Header the host sets on requests to endpoint extensions. */
export const ENTITLEMENT_HEADER = 'x-lumi-extension-entitlement';

function base64UrlToBytes(value: string): Uint8Array {
  const b64 = value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '=');
  return Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * The entitlement of an endpoint extension, from the request the host
 * forwarded (`c.req.raw` in a Hono handler). Fails closed like {@link entitlementOf}.
 */
export function entitlementFromRequest(request: { headers: { get(name: string): string | null } }, extension = ''): ExtensionEntitlement {
  const header = request.headers.get(ENTITLEMENT_HEADER);
  if (!header) return entitlementOf(undefined, { extension });
  try {
    const json: unknown = JSON.parse(new TextDecoder().decode(base64UrlToBytes(header)));
    return entitlementOf({ entitlement: json }, { extension });
  } catch {
    return entitlementOf({ entitlement: 'malformed' }, { extension });
  }
}

// ─── Bring-your-own-license (phase 1) ─────────────────────────────────────────

/**
 * Signed license keys an extension owner issues offline, with the Ed25519 key
 * pair from `lumibase-ext keygen` (the bundle-signing toolchain). Format:
 *
 *     lbl1.<base64url(JSON payload)>.<base64url(Ed25519 signature)>
 *
 * The signature covers the UTF-8 bytes of `lbl1.<base64url(JSON payload)>`.
 * `lumibase-ext license` produces keys; the extension ships only the PUBLIC
 * key and verifies with {@link verifyLicenseKey}. The site admin pastes the
 * key into the extension's config (`licenseKey`).
 */
export interface LicensePayload {
  v: 1;
  /** Extension name the key is for. */
  ext: string;
  /** Licensee, for the owner's records. */
  sub?: string;
  tier?: string;
  /** Sites the key is valid on; absent = any site. */
  sites?: string[];
  /** ISO-8601 expiry; absent = perpetual. */
  exp?: string;
  /** ISO-8601 issue time. */
  iat: string;
  /** Granted keys; absent = the whole extension (every key unlimited). */
  limits?: Record<string, EntitlementLimitValue>;
}

export const LICENSE_KEY_PREFIX = 'lbl1';

export interface VerifyLicenseKeyOptions {
  /** Owner's Ed25519 public key, SPKI PEM (`<id>.pub.pem` from `lumibase-ext keygen`). */
  publicKey: string;
  /** This extension's name; a key for another extension is refused. */
  extension: string;
  /** The site the extension runs for (`ctx.siteId`); checked against `sites`. */
  siteId: string;
  /** Clock override (epoch ms), for tests. */
  now?: number;
}

function pemToDer(pem: string): Uint8Array {
  const body = pem.replace(/-----BEGIN [^-]+-----/g, '').replace(/-----END [^-]+-----/g, '').replace(/\s+/g, '');
  return Uint8Array.from(atob(body), (ch) => ch.charCodeAt(0));
}

function copyBuffer(bytes: Uint8Array): ArrayBuffer {
  const out = new Uint8Array(bytes.byteLength);
  out.set(bytes);
  return out.buffer;
}

function parsePayload(raw: unknown): LicensePayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as Record<string, unknown>;
  if (p.v !== 1 || typeof p.ext !== 'string' || typeof p.iat !== 'string') return null;
  if (p.sub !== undefined && typeof p.sub !== 'string') return null;
  if (p.tier !== undefined && typeof p.tier !== 'string') return null;
  if (p.sites !== undefined && (!Array.isArray(p.sites) || !p.sites.every((x) => typeof x === 'string'))) return null;
  if (p.exp !== undefined && (typeof p.exp !== 'string' || Number.isNaN(Date.parse(p.exp)))) return null;
  if (p.limits !== undefined && !cleanLimits(p.limits)) return null;
  return p as unknown as LicensePayload;
}

/**
 * Verify a license key offline and turn it into an entitlement with source
 * `license-key`. Never throws; a key that is missing, malformed, signed by
 * another key, for another extension or another site grants nothing
 * (`none`, with a `LICENSE_*` reason). A key past `exp` is `expired`.
 *
 * Prefer the host's `ctx.entitlement` when the site runs a marketplace that
 * issues entitlements; a license key is for sites that do not.
 */
export async function verifyLicenseKey(
  licenseKey: unknown,
  options: VerifyLicenseKeyOptions,
): Promise<ExtensionEntitlement> {
  const scope = { siteId: options.siteId, extension: options.extension };
  const none = (reason: string): ExtensionEntitlement =>
    bindEntitlement({ v: 1, status: 'none', source: 'license-key', scope, tier: null, expiresAt: null, limits: {}, unrestricted: false, reason });
  if (typeof licenseKey !== 'string' || licenseKey.trim() === '') return none('LICENSE_MISSING');
  const parts = licenseKey.trim().split('.');
  if (parts.length !== 3 || parts[0] !== LICENSE_KEY_PREFIX) return none('LICENSE_MALFORMED');
  const [prefix, body, signature] = parts as [string, string, string];

  let payload: LicensePayload | null;
  let valid = false;
  try {
    payload = parsePayload(JSON.parse(new TextDecoder().decode(base64UrlToBytes(body))));
    const key = await crypto.subtle.importKey('spki', copyBuffer(pemToDer(options.publicKey)), { name: 'Ed25519' }, false, ['verify']);
    valid = await crypto.subtle.verify(
      { name: 'Ed25519' },
      key,
      copyBuffer(base64UrlToBytes(signature)),
      copyBuffer(new TextEncoder().encode(`${prefix}.${body}`)),
    );
  } catch {
    return none('LICENSE_MALFORMED');
  }
  if (!valid) return none('LICENSE_BAD_SIGNATURE');
  if (!payload) return none('LICENSE_MALFORMED');
  if (payload.ext !== options.extension) return none('LICENSE_WRONG_EXTENSION');
  if (payload.sites && !payload.sites.includes(options.siteId)) return none('LICENSE_WRONG_SITE');

  const now = options.now ?? Date.now();
  const expiresAt = payload.exp ? new Date(payload.exp).toISOString() : null;
  const expired = expiresAt !== null && Date.parse(expiresAt) <= now;
  return bindEntitlement({
    v: 1,
    status: expired ? 'expired' : 'active',
    source: 'license-key',
    scope,
    tier: payload.tier ?? null,
    expiresAt,
    limits: payload.limits ?? {},
    unrestricted: payload.limits === undefined,
    reason: expired ? 'EXPIRED' : null,
  });
}

/** Encode a payload + signature into a key. For tooling (`lumibase-ext license`). */
export function encodeLicenseKey(payload: LicensePayload, sign: (message: Uint8Array) => Uint8Array): string {
  const body = bytesToBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const signed = `${LICENSE_KEY_PREFIX}.${body}`;
  return `${signed}.${bytesToBase64Url(sign(new TextEncoder().encode(signed)))}`;
}

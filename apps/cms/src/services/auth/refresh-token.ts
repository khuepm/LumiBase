/**
 * Rotating, revocable refresh tokens (see `schema/access.ts:refreshTokens`).
 *
 * The login access JWT is a short working credential; this refresh token is
 * the longer-lived, server-side-tracked secret that silently renews it via
 * `POST /auth/refresh`. Security model:
 *
 *   - **Hashed at rest** — only `sha256(plaintext)` is stored; the plaintext
 *     is handed to the client once (login/refresh) and never persisted.
 *   - **One-time use / rotation** — every refresh revokes the presented row
 *     and issues a new one in the same `familyId`.
 *   - **Reuse detection** — presenting an already-revoked token is the
 *     classic stolen-token signal, so the entire `familyId` is revoked,
 *     logging out both the attacker and the legitimate holder (who must
 *     re-authenticate).
 *   - **Grace window** — the one exception: a token rotated a few seconds
 *     ago (`FRONTEND_REFRESH_REUSE_GRACE_SECONDS`, default 10), presented again by
 *     the same client while its successor is still unused, gets that same
 *     successor back, once. Two tabs or two serverless instances refreshing
 *     together no longer sign the user out. The successor's secret is derived
 *     from the presented token with a server key (HMAC), so it can be handed
 *     out again without ever being stored.
 *
 * Web Crypto only (`crypto.subtle` / `randomUUID` / `getRandomValues`) so it
 * runs unchanged on both Cloudflare Workers and Node.
 */

import { refreshTokens, type Database } from '@lumibase/database';
import { and, eq, gt, inArray, isNull, lt, min, ne, or, sql } from 'drizzle-orm';
import { TOKEN_AUDIENCE, refreshTtlFor, ttlToSeconds } from './token-audience';
import { siteScopeWhere, type SiteScope } from '../../platform/site-scope';

/** Entropy of the raw refresh secret. 32 bytes = 256 bits. */
const TOKEN_BYTES = 32;

const textEncoder = new TextEncoder();

function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function toHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** sha256(plaintext) hex — the stored lookup key. */
export async function hashRefreshToken(plaintext: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(plaintext));
  return toHex(new Uint8Array(digest));
}

function newSecret(): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(TOKEN_BYTES)));
}

/** Purpose label of the successor subkey ({@link deriveSuccessorSecret}). */
const SUCCESSOR_KEY_LABEL = 'lumibase:refresh-successor:v1';

async function hmacSha256(key: Uint8Array<ArrayBuffer>, message: string): Promise<Uint8Array<ArrayBuffer>> {
  const cryptoKey = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, textEncoder.encode(message)));
}

/**
 * The successor secret of a rotation: HMAC-SHA256(subkey, presented token),
 * where subkey = HMAC-SHA256(server key, "lumibase:refresh-successor:v1").
 * Deterministic so the grace window can hand the same successor to a
 * second, concurrent caller without storing the plaintext; unpredictable
 * without the server key, so holding an old token alone does not reveal its
 * successor. The server key (`JWT_SECRET`) also keys HS256 tokens, OTP
 * records and other HMACs, so it is never the HMAC key here itself: the
 * purpose subkey keeps any other HMAC over `JWT_SECRET` from doubling as an
 * oracle for successor secrets.
 */
export async function deriveSuccessorSecret(serverKey: string, presented: string): Promise<string> {
  const subkey = await hmacSha256(textEncoder.encode(serverKey), SUCCESSOR_KEY_LABEL);
  return toBase64Url(await hmacSha256(subkey, presented));
}

export interface RefreshTtlEnv {
  STUDIO_REFRESH_TTL?: string;
  FRONTEND_REFRESH_TTL?: string;
}

/** Header a client echoes to drive cookie-based refresh/logout (CSRF brake). */
export const REFRESH_CSRF_HEADER = 'x-lumibase-refresh';

/**
 * CSRF decision for the refresh/logout endpoints. A cookie is an ambient
 * credential (CSRF-reachable under `SameSite=None`), so it additionally
 * requires a custom header that a cross-site simple request cannot set. A
 * body-supplied token is explicit and exempt.
 */
export function refreshCsrfOk(
  source: 'body' | 'cookie' | 'none',
  headerValue: string | undefined,
): boolean {
  if (source !== 'cookie') return true;
  return (headerValue ?? '').trim().length > 0;
}

export interface RefreshCookieEnv {
  /** `Lax` (default) | `Strict` | `None`. `None` is required for cross-site. */
  REFRESH_COOKIE_SAMESITE?: string;
  /** Cookie `Domain`, e.g. `.example.com` to share across subdomains. */
  REFRESH_COOKIE_DOMAIN?: string;
  /** `"false"` allows the cookie over plain http (local dev only). */
  REFRESH_COOKIE_SECURE?: string;
}

export interface RefreshCookieSettings {
  sameSite: 'Lax' | 'Strict' | 'None';
  secure: boolean;
  domain?: string;
}

/**
 * Resolve the cross-domain cookie attributes from env. Defaults to the
 * safe same-site posture (`Lax`, `Secure`, no explicit domain). Browsers
 * reject `SameSite=None` without `Secure`, so `None` always forces
 * `secure: true` regardless of the override.
 */
export function refreshCookieSettings(env?: RefreshCookieEnv): RefreshCookieSettings {
  const raw = env?.REFRESH_COOKIE_SAMESITE?.trim().toLowerCase();
  const sameSite: RefreshCookieSettings['sameSite'] =
    raw === 'none' ? 'None' : raw === 'strict' ? 'Strict' : 'Lax';

  // Default secure=true; only an explicit "false" (dev over http) disables
  // it — but SameSite=None mandates Secure, so it wins.
  let secure = env?.REFRESH_COOKIE_SECURE?.trim().toLowerCase() !== 'false';
  if (sameSite === 'None') secure = true;

  const domain = env?.REFRESH_COOKIE_DOMAIN?.trim();
  return { sameSite, secure, ...(domain ? { domain } : {}) };
}

export interface IssuedRefreshToken {
  /** Row id of the inserted token. */
  id: string;
  /** Plaintext secret — return to the client, never log or store. */
  token: string;
  expiresAt: Date;
  familyId: string;
}

interface IssueArgs {
  siteId: string;
  userId: string;
  audience: string;
  /** Reuse the chain id on rotation; omit to start a new family at login. */
  familyId?: string;
  ip?: string | null;
  userAgent?: string | null;
  /**
   * Authentication methods the login proved (#987). Stored on the row and
   * copied on every rotation so `/refresh` can keep `tfaVerified`.
   */
  amr?: readonly string[] | null;
  /**
   * Upper bound on the lifetime, seconds (#1202: an identity pool's session
   * policy). Only ever shortens the instance lifetime.
   */
  maxTtlSeconds?: number;
  /** Plaintext to use instead of a random one (rotation's derived successor). */
  secret?: string;
}

/**
 * Second-factor methods that make a session TFA-verified. Kept in step with
 * `isSessionTfaVerified` in `middleware/studio-access.ts`.
 */
const SECOND_FACTOR_METHODS = new Set(['mfa', 'otp', 'totp', 'webauthn']);

/**
 * Normalise an `amr` list for storage: strings only, de-duplicated, capped.
 * Returns `null` for an empty or missing list so single-factor families keep
 * the column NULL.
 */
export function normalizeAmr(amr: unknown): string[] | null {
  if (!Array.isArray(amr)) return null;
  const out: string[] = [];
  for (const value of amr) {
    if (typeof value !== 'string' || value.length === 0 || value.length > 32) continue;
    if (!out.includes(value)) out.push(value);
    if (out.length >= 8) break;
  }
  return out.length > 0 ? out : null;
}

/** True when `amr` records a second factor (TOTP, OTP, WebAuthn, MFA). */
export function amrHasSecondFactor(amr: unknown): boolean {
  return Array.isArray(amr) && amr.some((value) => SECOND_FACTOR_METHODS.has(String(value)));
}

/**
 * Insert a fresh refresh-token row and return its plaintext. Used by login
 * (new family) and rotation (same family). `db` may be a transaction.
 */
export async function issueRefreshToken(
  db: Database,
  args: IssueArgs,
  env: RefreshTtlEnv | undefined,
): Promise<IssuedRefreshToken> {
  const token = args.secret ?? newSecret();
  const tokenHash = await hashRefreshToken(token);
  const familyId = args.familyId ?? crypto.randomUUID();
  const instanceTtl = ttlToSeconds(refreshTtlFor(args.audience, env));
  const ttlSeconds = args.maxTtlSeconds !== undefined ? Math.min(instanceTtl, args.maxTtlSeconds) : instanceTtl;
  const expiresAt = new Date(Date.now() + ttlSeconds * 1000);

  const [row] = await db
    .insert(refreshTokens)
    .values({
      siteId: args.siteId,
      userId: args.userId,
      audience: args.audience,
      tokenHash,
      familyId,
      expiresAt,
      lastIp: args.ip ?? null,
      lastUserAgent: args.userAgent ?? null,
      amr: normalizeAmr(args.amr),
    })
    .returning({ id: refreshTokens.id });

  return { id: row!.id, token, expiresAt, familyId };
}

/**
 * Revoke every still-live token in a family. Shared by rotation's
 * reuse-detection paths and {@link revokeRefreshToken}. Accepts a tx or db.
 */
async function revokeFamily(
  db: Database,
  siteId: string,
  familyId: string,
): Promise<void> {
  await db
    .update(refreshTokens)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(refreshTokens.siteId, siteId),
        eq(refreshTokens.familyId, familyId),
        isNull(refreshTokens.revokedAt),
      ),
    );
}

export type RefreshOutcome =
  | {
      ok: true;
      userId: string;
      audience: string;
      token: string;
      expiresAt: Date;
      /** Session (rotation family) id — carried as the access JWT's `sid`. */
      familyId: string;
      /** Authentication methods recorded on the family (#987); `null` if none. */
      amr: string[] | null;
      /**
       * True when the presented token had just been rotated and this is the
       * grace answer: `token` is the successor already handed out once.
       */
      grace?: boolean;
      /** Grace answers only: age of the rotation, database clock, whole ms. */
      graceAgeMs?: number;
    }
  | {
      ok: false;
      reason: 'invalid' | 'expired' | 'reuse';
      /** Owner of the reused token's family (reuse only) — for the audit trail. */
      userId?: string;
    };

/**
 * Verify + rotate a presented refresh token within a transaction. On
 * reuse (an already-revoked token) the whole family is revoked.
 */
export async function rotateRefreshToken(
  db: Database,
  args: {
    rawToken: string;
    siteId: string;
    ip?: string | null;
    userAgent?: string | null;
    /**
     * Lifetime cap for the successor of a FRONTEND token (#1202: the session
     * policy of the site's identity pool). Studio tokens keep the instance TTL.
     */
    frontendMaxTtlSeconds?: number;
    /**
     * Refresh grace window, seconds (0 or absent = off): one number for every
     * realm, or one per token audience (an audience not listed has none).
     * Needs `graceKey`: without a server key the successor is random and
     * cannot be re-issued.
     */
    graceSeconds?: number | Partial<Record<string, number>>;
    /** Server key the successor secret is derived with (the JWT secret). */
    graceKey?: string;
  },
  env: RefreshTtlEnv | undefined,
): Promise<RefreshOutcome> {
  const tokenHash = await hashRefreshToken(args.rawToken);
  /** The window for a token of `audience`, ms; 0 = strict reuse detection. */
  function graceMsFor(audience: string): number {
    if (!args.graceKey) return 0;
    const seconds = typeof args.graceSeconds === 'number' ? args.graceSeconds : args.graceSeconds?.[audience];
    return seconds && seconds > 0 ? seconds * 1000 : 0;
  }

  /**
   * The grace answer for a token that is already rotated, or null when the
   * presentation is reuse. Every condition must hold:
   *   - the token was retired by a rotation (it has a successor), not by a
   *     sign-out or a family revoke, less than the window ago;
   *   - its grace was not used yet (claimed atomically below: once per
   *     rotation);
   *   - the successor is in the same family and still live and unused;
   *   - the caller is the client the successor was issued to (same
   *     User-Agent; the IP is not compared, serverless egress varies);
   *   - the successor's secret is the one derived from this token, which also
   *     rules out a successor minted with a random secret (step-up, or a
   *     rotation made without the grace key).
   */
  type TokenRow = typeof refreshTokens.$inferSelect;
  async function graceAnswer(tx: Database, row: TokenRow): Promise<RefreshOutcome | null> {
    const graceMs = graceMsFor(row.audience);
    if (!graceMs || !args.graceKey || !row.replacedBy || !row.revokedAt || row.graceUsedAt) return null;
    const [successor] = await tx
      .select()
      .from(refreshTokens)
      .where(
        and(
          eq(refreshTokens.id, row.replacedBy),
          eq(refreshTokens.siteId, args.siteId),
          eq(refreshTokens.familyId, row.familyId),
        ),
      )
      .limit(1)
      // Locked: a sign-out, revoke or rotation of the successor that has not
      // committed yet is waited for, then read, so a successor being revoked
      // right now is never handed out (and signed into an access token).
      .for('update');
    if (!successor || successor.revokedAt || successor.expiresAt.getTime() <= Date.now()) return null;
    // The window is measured with the database clock, on both ends: the
    // rotation stamped `revoked_at` with it (see the claim below), and the age
    // is read here, after the lock above was granted. App instances (several
    // serverless isolates, several Node replicas) may disagree on the time;
    // the database is the one clock they share. `clock_timestamp()`, not
    // `now()`: `now()` is the transaction's start, which falls before a wait
    // for the lock and would stretch the window by that wait.
    const [aged] = await tx
      .select({ ageMs: sql<number>`extract(epoch from ((clock_timestamp() at time zone 'UTC') - ${refreshTokens.revokedAt})) * 1000` })
      .from(refreshTokens)
      .where(eq(refreshTokens.id, row.id))
      .limit(1);
    const ageMs = Number(aged?.ageMs);
    if (!aged || !Number.isFinite(ageMs) || ageMs > graceMs) return null;
    if ((successor.lastUserAgent ?? null) !== (args.userAgent ?? null)) return null;
    const token = await deriveSuccessorSecret(args.graceKey, args.rawToken);
    if ((await hashRefreshToken(token)) !== successor.tokenHash) return null;
    const marked = await tx
      .update(refreshTokens)
      .set({ graceUsedAt: new Date() })
      .where(and(eq(refreshTokens.id, row.id), isNull(refreshTokens.graceUsedAt)))
      .returning({ id: refreshTokens.id });
    if (marked.length === 0) return null;
    return {
      ok: true,
      userId: successor.userId,
      audience: successor.audience,
      token,
      expiresAt: successor.expiresAt,
      familyId: successor.familyId,
      amr: normalizeAmr(successor.amr),
      grace: true,
      graceAgeMs: Math.max(0, Math.round(ageMs)),
    };
  }

  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(refreshTokens)
      .where(and(eq(refreshTokens.tokenHash, tokenHash), eq(refreshTokens.siteId, args.siteId)))
      .limit(1);

    if (!row) return { ok: false, reason: 'invalid' } as const;

    // Reuse of an already-dead token → revoke the whole chain (theft
    // response), unless it is the grace re-presentation of a fresh rotation.
    if (row.revokedAt) {
      const grace = await graceAnswer(tx as unknown as Database, row);
      if (grace) return grace;
      await revokeFamily(tx, args.siteId, row.familyId);
      return { ok: false, reason: 'reuse', userId: row.userId } as const;
    }

    if (row.expiresAt.getTime() <= Date.now()) {
      await tx
        .update(refreshTokens)
        .set({ revokedAt: new Date() })
        .where(eq(refreshTokens.id, row.id));
      return { ok: false, reason: 'expired' } as const;
    }

    // Atomically CLAIM this row (M1): the conditional `revoked_at IS NULL`
    // makes rotation single-winner. Two concurrent `/refresh` calls with the
    // same token both pass the SELECT above, but the second UPDATE blocks on
    // the first's row lock and then matches zero rows once it commits — so
    // only one caller rotates. The loser is a parallel use of a live token:
    // the same client racing itself gets the winner's successor (grace
    // window, re-read after the winner committed); anything else is the
    // classic stolen-token-alongside-the-victim signal → revoke the family
    // and report reuse instead of minting a second live successor.
    const claimed = await tx
      .update(refreshTokens)
      // Database clock (UTC wall time, like every `timestamp` column here):
      // the grace window is measured against it.
      .set({ revokedAt: sql`(clock_timestamp() at time zone 'UTC')` })
      .where(and(eq(refreshTokens.id, row.id), isNull(refreshTokens.revokedAt)))
      .returning({ id: refreshTokens.id });

    if (claimed.length === 0) {
      const [current] = await tx.select().from(refreshTokens).where(eq(refreshTokens.id, row.id)).limit(1);
      const grace = current ? await graceAnswer(tx as unknown as Database, current) : null;
      if (grace) return grace;
      await revokeFamily(tx, args.siteId, row.familyId);
      return { ok: false, reason: 'reuse', userId: row.userId } as const;
    }

    // Mint the successor in the same family and record the lineage.
    const next = await issueRefreshToken(
      tx as unknown as Database,
      {
        siteId: args.siteId,
        userId: row.userId,
        audience: row.audience,
        familyId: row.familyId,
        ip: args.ip,
        userAgent: args.userAgent,
        amr: row.amr ?? null,
        ...(args.frontendMaxTtlSeconds !== undefined && row.audience === TOKEN_AUDIENCE.frontend
          ? { maxTtlSeconds: args.frontendMaxTtlSeconds }
          : {}),
        // Derived, so the grace window can hand it to a concurrent caller.
        ...(graceMsFor(row.audience) && args.graceKey ? { secret: await deriveSuccessorSecret(args.graceKey, args.rawToken) } : {}),
      },
      env,
    );

    await tx
      .update(refreshTokens)
      .set({ replacedBy: next.id })
      .where(eq(refreshTokens.id, row.id));

    return {
      ok: true,
      userId: row.userId,
      audience: row.audience,
      token: next.token,
      expiresAt: next.expiresAt,
      familyId: row.familyId,
      amr: normalizeAmr(row.amr),
    } as const;
  });
}

/**
 * Who a presented refresh token belongs to, without consuming it. Only for a
 * check that must run before the rotation; {@link rotateRefreshToken} is what
 * decides whether the token is good.
 */
export async function peekRefreshToken(
  db: Database,
  rawToken: string,
  siteId: string,
): Promise<{ userId: string; amr: string[] | null } | null> {
  const [row] = await db
    .select({ userId: refreshTokens.userId, amr: refreshTokens.amr })
    .from(refreshTokens)
    .where(
      and(
        eq(refreshTokens.tokenHash, await hashRefreshToken(rawToken)),
        eq(refreshTokens.siteId, siteId),
        isNull(refreshTokens.revokedAt),
        gt(refreshTokens.expiresAt, new Date()),
      ),
    )
    .limit(1);
  return row ? { userId: row.userId, amr: normalizeAmr(row.amr) } : null;
}

export interface SteppedUpFamily {
  token: string;
  expiresAt: Date;
  familyId: string;
  audience: string;
  amr: string[];
}

/**
 * Record a second factor on a live session (#1048). The user enrolled their
 * first factor from this session and proved it there (a valid TOTP code, or a
 * completed WebAuthn registration), so the session is now as strong as a
 * second-factor login. The family's live row is rotated, exactly like
 * `/auth/refresh` does it, into a successor that carries `amr` with the new
 * method, so every later renewal stays TFA-verified.
 *
 * Same family on purpose: the session id (`sid`) the device already holds
 * stays live, `revokeOtherSessions` keeps it, and nothing else about the
 * session changes. Returns null when the family has no live row (an expired
 * or already-revoked session): the caller then leaves the session as it is.
 */
export async function stepUpSessionFamily(
  db: Database,
  args: {
    siteId: string;
    userId: string;
    familyId: string;
    /** Methods the session already proved, from the access token. */
    priorAmr: readonly string[];
    method: 'totp' | 'webauthn';
    ip?: string | null;
    userAgent?: string | null;
  },
  env: RefreshTtlEnv | undefined,
): Promise<SteppedUpFamily | null> {
  return db.transaction(async (tx) => {
    const claimed = await tx
      .update(refreshTokens)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(refreshTokens.siteId, args.siteId),
          eq(refreshTokens.userId, args.userId),
          eq(refreshTokens.familyId, args.familyId),
          isNull(refreshTokens.revokedAt),
          gt(refreshTokens.expiresAt, new Date()),
        ),
      )
      .returning({ id: refreshTokens.id, audience: refreshTokens.audience, amr: refreshTokens.amr });
    const current = claimed[0];
    if (!current) return null;

    const amr = normalizeAmr([...(current.amr ?? args.priorAmr), args.method]) ?? [args.method];
    const next = await issueRefreshToken(
      tx as unknown as Database,
      {
        siteId: args.siteId,
        userId: args.userId,
        audience: current.audience,
        familyId: args.familyId,
        ip: args.ip,
        userAgent: args.userAgent,
        amr,
      },
      env,
    );
    await tx
      .update(refreshTokens)
      .set({ replacedBy: next.id })
      .where(and(eq(refreshTokens.siteId, args.siteId), inArray(refreshTokens.id, claimed.map((r) => r.id))));

    return { token: next.token, expiresAt: next.expiresAt, familyId: args.familyId, audience: current.audience, amr };
  });
}

/**
 * Revoke the family of the presented token (logout). Idempotent; a missing
 * or already-revoked token is a no-op. Returns true when something was
 * revoked.
 */
export async function revokeRefreshToken(
  db: Database,
  rawToken: string,
  siteId: string,
): Promise<boolean> {
  const tokenHash = await hashRefreshToken(rawToken);
  const [row] = await db
    .select({ familyId: refreshTokens.familyId })
    .from(refreshTokens)
    .where(and(eq(refreshTokens.tokenHash, tokenHash), eq(refreshTokens.siteId, siteId)))
    .limit(1);
  if (!row) return false;

  const revoked = await db
    .update(refreshTokens)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(refreshTokens.siteId, siteId),
        eq(refreshTokens.familyId, row.familyId),
        isNull(refreshTokens.revokedAt),
      ),
    )
    .returning({ id: refreshTokens.id });
  return revoked.length > 0;
}

/**
 * Revoke every active refresh token for a user on EVERY site.
 *
 * For events that change the instance-global credential (password reset or
 * change). `tokenVersion` only kills access JWTs: `/auth/refresh` signs the new
 * one with the current version, so a refresh token left alive on another site
 * would carry a stolen session past the password change.
 *
 * @param systemDb cross-site write: pass each database of `sessionDatabases(c, …)`, never just the default one.
 */
export async function revokeAllRefreshTokensEverywhere(systemDb: Database, userId: string): Promise<void> {
  await systemDb
    .update(refreshTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(refreshTokens.userId, userId), isNull(refreshTokens.revokedAt)));
}

/**
 * Revoke every active refresh token for a user on one site — e.g. "sign out
 * everywhere", or an account that lost access to the site. A changed password
 * needs {@link revokeAllRefreshTokensEverywhere}.
 */
export async function revokeAllRefreshTokens(
  db: Database,
  siteId: string,
  userId: string,
): Promise<void> {
  await db
    .update(refreshTokens)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(refreshTokens.siteId, siteId),
        eq(refreshTokens.userId, userId),
        isNull(refreshTokens.revokedAt),
      ),
    );
}

/**
 * Mint a new session id. A session is one refresh-token rotation family:
 * the id is chosen BEFORE the access JWT is signed so the JWT can carry it
 * as `sid`, then passed to {@link issueRefreshToken} as the `familyId`.
 */
export function newSessionId(): string {
  return crypto.randomUUID();
}

/**
 * True while the session (rotation family) still holds a live refresh
 * token. Rotation swaps the live row inside one transaction, so a healthy
 * session never reads as dead mid-rotation; revocation (one session,
 * "sign out other devices", reuse detection, password reset) leaves no live
 * row, which is what lets the auth middleware reject that session's access
 * JWT immediately instead of at its `exp` (#730).
 *
 * Keyed by the family id alone: it is a random UUID minted server-side and
 * never accepted from a client except through a signed JWT.
 */
export async function isSessionLive(db: Database, familyId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: refreshTokens.id })
    .from(refreshTokens)
    .where(
      and(
        eq(refreshTokens.familyId, familyId),
        isNull(refreshTokens.revokedAt),
        gt(refreshTokens.expiresAt, new Date()),
      ),
    )
    .limit(1);
  return Boolean(row);
}

export interface SessionSummary {
  /** Live refresh-token row id. Changes on every rotation. */
  id: string;
  /** Stable session id (rotation family). Matches the access JWT's `sid`. */
  sessionId: string;
  audience: string;
  /** Earliest retained token of the session — when the sign-in happened. */
  startedAt: Date;
  /** Last rotation (silent refresh) or the sign-in itself. */
  lastSeenAt: Date;
  /** @deprecated alias of `lastSeenAt`, kept for existing clients. */
  createdAt: Date;
  expiresAt: Date;
  lastIp: string | null;
  lastUserAgent: string | null;
}

/**
 * List a user's active sessions (live refresh tokens) on a site, newest
 * activity first. Never exposes the token hash — only safe display
 * metadata.
 */
export async function listUserSessions(
  db: Database,
  siteId: string,
  userId: string,
): Promise<SessionSummary[]> {
  const rows = await db
    .select({
      id: refreshTokens.id,
      familyId: refreshTokens.familyId,
      audience: refreshTokens.audience,
      createdAt: refreshTokens.createdAt,
      expiresAt: refreshTokens.expiresAt,
      lastIp: refreshTokens.lastIp,
      lastUserAgent: refreshTokens.lastUserAgent,
    })
    .from(refreshTokens)
    .where(
      and(
        eq(refreshTokens.siteId, siteId),
        eq(refreshTokens.userId, userId),
        isNull(refreshTokens.revokedAt),
        gt(refreshTokens.expiresAt, new Date()),
      ),
    );
  if (rows.length === 0) return [];

  // Sign-in time = oldest row still retained for the family. Rotated rows
  // keep their own `expiresAt`, so for a session older than the refresh TTL
  // this is the oldest *retained* rotation rather than the exact sign-in.
  const families = [...new Set(rows.map((r) => r.familyId))];
  const starts = await db
    .select({ familyId: refreshTokens.familyId, startedAt: min(refreshTokens.createdAt) })
    .from(refreshTokens)
    .where(and(eq(refreshTokens.siteId, siteId), inArray(refreshTokens.familyId, families)))
    .groupBy(refreshTokens.familyId);
  const startedBy = new Map(starts.map((s) => [s.familyId, s.startedAt]));

  return rows
    .map((r) => ({
      id: r.id,
      sessionId: r.familyId,
      audience: r.audience,
      startedAt: startedBy.get(r.familyId) ?? r.createdAt,
      lastSeenAt: r.createdAt,
      createdAt: r.createdAt,
      expiresAt: r.expiresAt,
      lastIp: r.lastIp,
      lastUserAgent: r.lastUserAgent,
    }))
    .sort((a, b) => b.lastSeenAt.getTime() - a.lastSeenAt.getTime());
}

/**
 * Revoke one of a user's sessions (scoped to site + user so a caller can
 * only revoke their own). `sessionId` may be the stable session id
 * (`familyId`, preferred — survives rotation) or the live row id returned by
 * older clients. Returns the revoked session's family id, or null when no
 * live row matched.
 */
export async function revokeSessionById(
  db: Database,
  siteId: string,
  userId: string,
  sessionId: string,
): Promise<string | null> {
  const revoked = await db
    .update(refreshTokens)
    .set({ revokedAt: new Date() })
    .where(
      and(
        or(eq(refreshTokens.id, sessionId), eq(refreshTokens.familyId, sessionId)),
        eq(refreshTokens.siteId, siteId),
        eq(refreshTokens.userId, userId),
        isNull(refreshTokens.revokedAt),
      ),
    )
    .returning({ familyId: refreshTokens.familyId });
  return revoked[0]?.familyId ?? null;
}

/**
 * Revoke every live session of a user on a site EXCEPT `keepSessionId`
 * ("sign out other devices", and the follow-up to TOTP enrolment). Returns
 * how many live tokens were revoked.
 */
export async function revokeOtherSessions(
  db: Database,
  siteId: string,
  userId: string,
  keepSessionId: string,
): Promise<number> {
  const revoked = await db
    .update(refreshTokens)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(refreshTokens.siteId, siteId),
        eq(refreshTokens.userId, userId),
        ne(refreshTokens.familyId, keepSessionId),
        isNull(refreshTokens.revokedAt),
      ),
    )
    .returning({ id: refreshTokens.id });
  return revoked.length;
}

/**
 * Delete refresh-token rows that have passed their natural expiry. Revoked
 * rows keep their original `expiresAt`, so they linger until then — which
 * preserves reuse-detection for a token's whole intended lifetime, then are
 * swept here. Returns the deleted count. Best-effort by the caller.
 */
export async function pruneRefreshTokens(
  db: Database,
  before: Date = new Date(),
  scope?: SiteScope,
): Promise<number> {
  const deleted = await db
    .delete(refreshTokens)
    .where(and(lt(refreshTokens.expiresAt, before), siteScopeWhere(refreshTokens.siteId, scope)))
    .returning({ id: refreshTokens.id });
  return deleted.length;
}

/**
 * Scheduled-cron wrapper for {@link pruneRefreshTokens} — mirrors the audit
 * rotator glue. NEVER throws: a cron tick (or Workers `scheduled` handler)
 * must not surface a runtime error.
 */
export async function runScheduledRefreshTokenPrune(
  db: Database,
  options: { scope?: SiteScope } = {},
): Promise<{ deleted: number }> {
  try {
    // Tokens are per site (`site_id`), written on the site's database: one
    // prune per database pass (#1110); unscoped without a resolver.
    const deleted = await pruneRefreshTokens(db, new Date(), options.scope);
    console.log(`[lumibase-cms] refresh-token prune removed ${deleted} expired row(s).`);
    return { deleted };
  } catch (err) {
    console.error('[lumibase-cms] refresh-token prune failed:', err);
    return { deleted: 0 };
  }
}

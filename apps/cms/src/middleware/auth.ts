import { classifyTokenPrefix } from '@lumibase/contracts';
import { isOrganizationPath, isMcpPath, organizationRoleForSite, organizationRoleExpression, siteAdministratorRoleExpression } from '../services/organization-access';
import { auditSecurityGuardDenied } from './security-audit';
import type { MiddlewareHandler } from 'hono';
import { DEFAULT_IDENTITY_POOL_ID, apiKeys, users, userSites, type Database } from '@lumibase/database';
import { and, eq, sql } from 'drizzle-orm';
import { systemDbFor, systemDbForSite } from './db';
import { isDatabaseUnavailableError } from './db-routing';
import { isSessionLive } from '../services/auth/refresh-token';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { claimsOwnSigningKey, acceptsHs256Sessions, verifySessionToken } from '../services/auth/session-token';
import type { AppEnv, AuthPrincipal } from '../env';
import { runDetached } from '../lib/detached';
import { AuditLogger } from '../modules/audit/logger';
import { tryExternalJwt } from '../modules/external-auth/adapter';
import { externalPrincipalRaw } from '../modules/external-auth/principal-raw';
import { formatSafeError } from '@lumibase/contracts/utils';
import { TOKEN_AUDIENCE, audienceValues } from '../services/auth/token-audience';
import { resolvePublicRoleIdCached } from '../services/auth/public-role';
import {
  checkOrigin,
  isPublishablePrefix,
  readAllowedOrigins,
} from '../services/api-key-publishable';
import { mergeRequestContext } from './request-context';
import { mcpResourceContext } from './mcp-oauth';
import { isSocialAuthPublicPath } from '../modules/social-auth/paths';
import { isPortalCommentAnonymousPost, isPortalPublicPath } from '../modules/members/portal-paths';
import { scopesFromClaims } from '../services/mcp-oauth';

const JWKS_CACHE = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

/**
 * Debounce window (seconds) for the API-key `lastUsedAt` touch
 * (high-load-cache-readiness Req 3). Under read load, every API-key request
 * previously issued an `UPDATE api_keys` — turning a read into a write and
 * hammering the row. We now only touch when the stored `lastUsedAt` is older
 * than this interval, and the write is scheduled OFF the response path.
 */
const DEFAULT_APIKEY_TOUCH_INTERVAL_SECONDS = 60;

export function apiKeyTouchIntervalMs(env: Partial<AppEnv['Bindings']> | undefined): number {
  const raw = env?.LUMIBASE_APIKEY_TOUCH_INTERVAL ?? process.env.LUMIBASE_APIKEY_TOUCH_INTERVAL;
  const seconds = Number(raw);
  const resolved = Number.isFinite(seconds) && seconds >= 0 ? seconds : DEFAULT_APIKEY_TOUCH_INTERVAL_SECONDS;
  return resolved * 1000;
}

/** True when the key's last touch is stale enough to warrant a fresh write. */
export function shouldTouchApiKey(lastUsedAt: Date | null | undefined, now: Date, intervalMs: number): boolean {
  if (intervalMs === 0) return true;
  if (!lastUsedAt) return true;
  return now.getTime() - lastUsedAt.getTime() >= intervalMs;
}

const getJwks = (certsUrl: string) => {
  let jwks = JWKS_CACHE.get(certsUrl);
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(certsUrl));
    JWKS_CACHE.set(certsUrl, jwks);
  }
  return jwks;
};

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function apiKeySnapshot(row: typeof apiKeys.$inferSelect): Record<string, unknown> {
  return {
    id: row.id,
    siteId: row.siteId,
    scope: row.scope ?? 'site',
    organizationId: row.organizationId ?? null,
    name: row.name,
    prefix: row.prefix,
    description: row.description,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    rotatedAt: row.rotatedAt?.toISOString() ?? null,
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    metadata: row.metadata,
    agentScope: row.agentScope ?? null,
  };
}

async function auditApiKeyUseDenied(
  c: Parameters<MiddlewareHandler<AppEnv>>[0],
  row: typeof apiKeys.$inferSelect,
  reason: 'site_mismatch' | 'revoked' | 'expired' | 'origin_not_allowed' | 'site_scoped_credential_on_org_plane' | 'site_not_in_organization' | 'scope_prefix_mismatch',
): Promise<void> {
  // Record the denial against the key's OWN site, not the requested one.
  //
  // For a `site_mismatch` the requested site id is attacker-controlled and may
  // not exist at all; `audit_log.site_id` has an FK to `sites.id`, so writing
  // it there would be rejected. The key's site is always a real tenant, and it
  // is also the tenant that actually needs to see this event — someone is using
  // their key against another site. The requested id is still preserved in
  // `metadata.requestedSiteId` below, where no FK applies.
  //
  // The write goes through the system connection (B130): the key's site
  // differs from the request's site scope, so under LUMIBASE_DB_RLS=enforce
  // the scoped request db would fail the policy's WITH CHECK.
  //
  // The row belongs to the key's site, so it goes to that site's database
  // (#1110). If that database cannot be resolved the row is dropped with a
  // logged error — never written to the default database — and the request
  // is still denied below.
  let auditDb: Database;
  try {
    auditDb = row.siteId ? await systemDbForSite(c, row.siteId) : systemDbFor(c);
  } catch (err) {
    if (!isDatabaseUnavailableError(err)) throw err;
    console.error('[auth] api_key_use_denied audit row dropped: the key site database is unavailable', {
      requestId: c.get('requestId'),
    });
    return;
  }
  await new AuditLogger({ db: auditDb, siteId: row.siteId }).write({
    event: 'api_key_use_denied',
    actorEmail: null,
    ip: c.get('ip') ?? null,
    userAgent: c.get('userAgent') ?? c.req.header('user-agent') ?? null,
    requestId: c.get('requestId') ?? null,
    metadata: {
      apiKeyId: row.id,
      apiKeyName: row.name,
      organizationId: row.organizationId ?? null,
      prefix: row.prefix,
      siteId: row.siteId,
      requestedSiteId: c.get('siteId'),
      reason,
    },
  });
}

/**
 * Auth Middleware supporting Cloudflare Access JWT (for Admin Studio)
 * and Custom JWT (for Frontend Users).
 *
 * Dev mode (`LUMIBASE_DEV_AUTH=true`): accepts tokens starting with `dev:`.
 * E.g., `Bearer dev:admin@lumibase.dev:admin`
 */
export const withAuth = (): MiddlewareHandler<AppEnv> => async (c, next) => {
  const path = c.req.path;
  // Public, self-authenticating auth routes. These carry their own
  // credential (login body, refresh token, or a single-purpose emailed
  // JWT) and MUST NOT require a prior session — `withAuth` skips them.
  // `/register` is public self-service (ADR-010): safe because the role is
  // resolved server-side to a zero-privilege `subscriber` and the account
  // starts `invited` until email verification. See `routes/auth.ts`.
  if (
    path === '/api/v1/auth/register' ||
    path === '/api/v1/auth/verify-email' ||
    path === '/api/v1/auth/resend-verification' ||
    path === '/api/v1/auth/forgot-password' ||
    path === '/api/v1/auth/reset-password' ||
    path === '/api/v1/auth/accept-invite' ||
    path === '/api/v1/auth/password-policy' ||
    path === '/api/v1/auth/refresh' ||
    path === '/api/v1/auth/logout' ||
    path === '/api/v1/auth/login' ||
    path === '/api/v1/auth/verify-totp' ||
    path === '/api/v1/auth/passkey/options' ||
    path === '/api/v1/auth/passkey/verify' ||
    // Frontend email codes and sign-in links (#145): carry a challenge token,
    // an emailed code or a one-time link token.
    path === '/api/v1/auth/email-otp/send' ||
    path === '/api/v1/auth/verify-email-otp' ||
    path === '/api/v1/auth/otp/request' ||
    path === '/api/v1/auth/otp/verify' ||
    path === '/api/v1/auth/magic-link/request' ||
    path === '/api/v1/auth/magic-link/verify' ||
    // Anonymous (guest) sign-up: rate-limited per IP, opt-in per site.
    path === '/api/v1/auth/anonymous' ||
    // Social login (#736): start / provider callback / one-time code exchange.
    // Self-authenticating via server-side state + PKCE; see modules/social-auth.
    isSocialAuthPublicPath(path) ||
    // Member Portal (epic #672): catalog, signup-card copy, magic-link request
    // and redeem. Exact paths; each handler is safe with `auth === undefined`
    // (portal switch, per-IP brake, single-use hashed token).
    isPortalPublicPath(path) ||
    // Reader comments (#725): an anonymous post on an `open` site. Only
    // without a credential; the handler runs the item check as `public`.
    isPortalCommentAnonymousPost(path, c.req.method, !!c.req.header('authorization')) ||
    path === '/api/v1/realtime' ||
    path.startsWith('/api/v1/files/upload/') ||
    // Flow webhook trigger authenticates with a per-flow token inside the
    // route (constant-time compare) — external callers have no CMS session.
    /^\/api\/v1\/flows\/[^/]+\/trigger$/.test(path)
  ) {
    return next();
  }

  const authHeader = c.req.header('authorization') ?? '';
  const [scheme, token] = authHeader.split(' ');

  // 1. Dev Mode Auth (local development only).
  // Fall back to process.env so the Node.js / Docker serve path works
  // (c.env is only populated in Cloudflare Workers mode). The bypass must
  // also be gated to an explicit development runtime so an inherited
  // LUMIBASE_DEV_AUTH flag cannot enable forged principals in production.
  const devAuthFlagEnabled =
    c.env?.LUMIBASE_DEV_AUTH === 'true' || process.env.LUMIBASE_DEV_AUTH === 'true';
  const developmentRuntime =
    c.env?.LUMIBASE_ENV === 'development' ||
    process.env.LUMIBASE_ENV === 'development' ||
    process.env.NODE_ENV === 'development';
  const productionRuntime =
    c.env?.LUMIBASE_ENV === 'production' ||
    process.env.LUMIBASE_ENV === 'production' ||
    process.env.NODE_ENV === 'production';
  const devAuthEnabled = devAuthFlagEnabled && developmentRuntime && !productionRuntime;
  if (devAuthEnabled) {
    const devToken = token || authHeader;
    if (devToken && devToken.startsWith('dev:')) {
      const parts = devToken.slice(4).split(':'); // dev:<email>:<role>
      const email = parts[0] || 'dev@lumibase.dev';
      const role = parts[1] || 'admin';
      const principal: AuthPrincipal = {
        email,
        externalId: `dev_${email}`,
        roles: [role],
        raw: { dev: true },
      };
      c.set('auth', principal);
      return next();
    }
  }

  // 2. Cloudflare Access Assertion (Admin flow)
  const cfAccessAssertion = c.req.header('cf-access-jwt-assertion');
  if (cfAccessAssertion) {
    const certsUrl = c.env.CF_ACCESS_CERTS_URL;
    const audience = c.env.CF_ACCESS_AUDIENCE;

    if (!certsUrl || !audience) {
      return c.json(
        { errors: [{ code: 'AUTH_NOT_CONFIGURED', message: 'CF_ACCESS_CERTS_URL/AUDIENCE missing.' }] },
        500,
      );
    }

    try {
      const { payload } = await jwtVerify(cfAccessAssertion, getJwks(certsUrl), {
        audience,
        algorithms: ['RS256'],
      });

      const email = typeof payload.email === 'string' ? payload.email : undefined;
      const requestSiteId = c.get('siteId');
      const orgPath = isOrganizationPath(path);

      // Map the Access identity to a real user + site role from the DB instead
      // of trusting the edge assertion for authorization (CWE-302). A verified
      // Access token proves identity; it does NOT grant admin. The user must
      // exist, be active, and either be the bootstrap admin or hold a membership
      // in the requested site — the role comes from that membership.
      if (!email) {
        return c.json(
          { errors: [{ code: 'UNAUTHENTICATED', message: 'Cloudflare Access token has no email.' }] },
          401,
        );
      }

      const [user] = await c
        .get('db')
        .select({
          id: users.id,
          externalId: users.externalId,
          email: users.email,
          status: users.status,
          isBootstrap: users.isBootstrap,
        })
        .from(users)
        // Cloudflare Access gates the Studio: staff, so the default identity
        // pool (#1202) — never an end-user account of a pooled site.
        .where(and(sql`lower(${users.email}) = ${email.toLowerCase()}`, eq(users.poolId, DEFAULT_IDENTITY_POOL_ID)))
        .limit(1);

      if (!user || user.status !== 'active') {
        return c.json(
          { errors: [{ code: 'UNAUTHENTICATED', message: 'Cloudflare Access user is not provisioned.' }] },
          401,
        );
      }

      const [membership] = orgPath ? [] : await systemDbFor(c)
        .select({ roleId: userSites.roleId, organizationRole: organizationRoleExpression(user.id, requestSiteId) })
        .from(userSites)
        .where(and(eq(userSites.userId, user.id), eq(userSites.siteId, requestSiteId)))
        .limit(1);

      const inherited = !orgPath && !membership
        ? await organizationRoleForSite(systemDbFor(c), user.id, requestSiteId) : null;
      if (!orgPath && !membership && !user.isBootstrap && !inherited) {
        return c.json(
          { errors: [{ code: 'UNAUTHENTICATED', message: 'Cloudflare Access user is not a member of the selected site.' }] },
          401,
        );
      }

      mergeRequestContext(c, {
        user: {
          id: user.id,
          externalId: String(payload.sub),
          email,
          isBootstrap: user.isBootstrap,
        },
        organizationRole: membership?.organizationRole ?? (inherited || null),
        membership: membership ? { roleId: membership.roleId ?? null } : null,
      });

      const principal: AuthPrincipal = {
        userId: user.id,
        externalId: String(payload.sub),
        email,
        roles: user.isBootstrap ? ['admin'] : [membership?.roleId ?? 'member'],
        raw: payload as Record<string, unknown>,
      };
      c.set('auth', principal);
      // Request_Context_Bundle (Req 10; design §6.4): cache the `users` row +
      // membership just resolved so `withSiteMembership` reuses them instead of
      // re-querying for the same request.
      return next();
    } catch (err) {
      console.warn('[withAuth] CF Access verification failed:', formatSafeError(err));
      return c.json(
        { errors: [{ code: 'UNAUTHENTICATED', message: 'Invalid Cloudflare Access token.' }] },
        401,
      );
    }
  }

  // 3. Custom JWT Auth (Frontend Users flow)
  const bearerToken =
    scheme?.toLowerCase() === 'bearer' && token ? token : undefined;

  if (bearerToken) {
    // Every API key is minted with a `lbk_`, `lbk_pub_` or `lbo_` prefix
    // (`createPlaintextToken`, since the first key), so a token without one —
    // a session JWT — cannot match a row. Skipping the lookup saves a database
    // round trip on every Studio request.
    const [apiKey] = classifyTokenPrefix(bearerToken) === 'unknown'
      ? []
      : await (isOrganizationPath(path) || classifyTokenPrefix(bearerToken) === 'organization' ? systemDbFor(c) : c.get('db'))
        .select()
        .from(apiKeys)
        .where(eq(apiKeys.tokenHash, await sha256Hex(bearerToken)))
        .limit(1);

    if (apiKey) {
      const now = new Date();
      // Fail-closed tenant scoping: a token that belongs to another site is
      // never accepted here. We fetch by token hash (a 256-bit unguessable
      // value) and then reject + audit any cross-tenant use before the key
      // can yield a principal.
      if (apiKey.scope !== 'organization' && !isOrganizationPath(path) && apiKey.siteId !== c.get('siteId')) {
        await auditApiKeyUseDenied(c, apiKey, 'site_mismatch');
        return c.json(
          { errors: [{ code: 'UNAUTHENTICATED', message: 'Invalid bearer token.' }] },
          401,
        );
      }
      if (apiKey.revokedAt) {
        await auditApiKeyUseDenied(c, apiKey, 'revoked');
        return c.json(
          { errors: [{ code: 'UNAUTHENTICATED', message: 'API key is expired or revoked.' }] },
          401,
        );
      }
      if (apiKey.expiresAt && apiKey.expiresAt <= now) {
        await auditApiKeyUseDenied(c, apiKey, 'expired');
        return c.json(
          { errors: [{ code: 'UNAUTHENTICATED', message: 'API key is expired or revoked.' }] },
          401,
        );
      }

      if (isOrganizationPath(path) && apiKey.scope !== 'organization') {
        await auditApiKeyUseDenied(c, apiKey, 'site_scoped_credential_on_org_plane');
        return c.json({ errors: [{ code: 'ORGANIZATION_FORBIDDEN' }] }, 403);
      }
      if (apiKey.scope === 'organization') {
        if (classifyTokenPrefix(bearerToken) !== 'organization') {
          await auditApiKeyUseDenied(c, apiKey, 'scope_prefix_mismatch');
          return c.json({ errors: [{ code: 'UNAUTHENTICATED' }] }, 401);
        }
        if (!isOrganizationPath(path) && !(isMcpPath(path) && !c.get('siteId'))) {
          const { sites } = await import('@lumibase/database');
          const [site] = await systemDbFor(c).select({ organizationId: sites.organizationId })
            .from(sites).where(eq(sites.id, c.get('siteId'))).limit(1);
          if (!site || site.organizationId !== apiKey.organizationId) {
            await auditApiKeyUseDenied(c, apiKey, 'site_not_in_organization');
            return c.json({ errors: [{ code: 'SITE_NOT_IN_ORGANIZATION' }] }, 403);
          }
        }
      }

      // Origin allowlist for publishable (client-embeddable) keys. Scoped to
      // publishable keys only: a secret key is used server-to-server where no
      // `Origin` exists, so applying this there would reject every caller.
      //
      // This is not a confidentiality control — a publishable key is public by
      // construction. It stops another *website* from using the key in a
      // browser, which is the failure mode operators actually hit. See
      // `services/api-key-publishable.ts` for the full verdict semantics.
      if (isPublishablePrefix(apiKey.prefix)) {
        const verdict = checkOrigin(
          c.req.header('origin'),
          c.req.header('referer'),
          readAllowedOrigins(apiKey.metadata),
        );
        if (verdict === 'denied') {
          await auditApiKeyUseDenied(c, apiKey, 'origin_not_allowed');
          return c.json(
            {
              errors: [
                {
                  code: 'ORIGIN_NOT_ALLOWED',
                  message: 'This key is not allowed for the requesting origin.',
                },
              ],
            },
            403,
          );
        }
      }

      // Debounced, off-path last-used touch (Req 3): skip the write entirely
      // when the stored timestamp is still within the interval, and never let
      // it block the response. Last-write-wins on these stats columns makes a
      // race between concurrent instances harmless.
      if (shouldTouchApiKey(apiKey.lastUsedAt, now, apiKeyTouchIntervalMs(c.env))) {
        const db = c.get('db');
        const touch = Promise.resolve(
          db
            .update(apiKeys)
            .set({
              lastUsedAt: now,
              lastUsedIp: c.get('ip') ?? null,
              lastUsedUserAgent: c.get('userAgent') ?? c.req.header('user-agent') ?? null,
            })
            .where(eq(apiKeys.id, apiKey.id)),
        ).then(
          () => undefined,
          (err: unknown) => {
            console.warn('[withAuth] api-key lastUsed touch failed', formatSafeError(err));
          },
        );
        runDetached(c, touch);
      }

      const snapshot = apiKeySnapshot({ ...apiKey, lastUsedAt: now });
      const principal: AuthPrincipal = {
        type: 'api_key',
        apiKeyId: apiKey.id,
        apiKey: snapshot,
        roles: [],
        raw: { apiKey: snapshot },
      };
      c.set('auth', principal);
      return next();
    }

    // 3b. External JWT (trusted issuer JWKS). Sits between API-key and the
    // internal custom JWT. `skip` → the token isn't for any trusted issuer of
    // this site, so fall through to the custom-JWT branch; `rejected` →
    // fail-closed (the issuer matched but the token is invalid / unauthorized).
    // Our own ES256 tokens carry an `iss` too, so they are recognised first.
    const ext = (await claimsOwnSigningKey(c, bearerToken))
      ? ({ kind: 'skip' } as const)
      : await tryExternalJwt(c, bearerToken);
    if (ext.kind === 'authenticated') {
      const principal: AuthPrincipal = {
        type: 'user',
        userId: ext.userId,
        externalId: ext.externalId,
        email: ext.email,
        roles: ext.roleIds,
        externalIssuer: String(ext.payload.iss ?? '') || 'unknown',
        // Never the payload verbatim: LumiBase-reserved markers (`dev`,
        // `isBootstrap`, `tfaVerified`, …) are dropped so an external issuer
        // cannot assert them. See `external-auth/principal-raw.ts`.
        raw: externalPrincipalRaw(ext.payload),
      };
      // On the MCP resource the verifier has already required `aud` to contain
      // the resource URI, so this is an OAuth access token for MCP (#346): carry
      // its scopes so the route can narrow the RBAC capability set.
      const mcp = mcpResourceContext(c);
      if (mcp) {
        const claims = ext.payload as Record<string, unknown>;
        const clientId = typeof claims.azp === 'string' ? claims.azp : typeof claims.client_id === 'string' ? claims.client_id : undefined;
        principal.oauth = {
          issuer: String(ext.payload.iss ?? ''),
          resource: mcp.resource,
          scopes: scopesFromClaims(claims),
          ...(clientId ? { clientId } : {}),
        };
        // Built field by field, never spread from the token (ported from #805):
        // guards elsewhere read `raw.dev` and `raw.isBootstrap`, and a claim
        // minted by an outside authorization server must not set them. `aud` is
        // kept as verified (it already matched the issuer's configured audience
        // and this resource) so audience walls such as `frontend` still apply.
        principal.raw = {
          mcpOAuth: true,
          iss: principal.oauth.issuer,
          sub: typeof claims.sub === 'string' ? claims.sub : undefined,
          aud: claims.aud,
        };
      }
      c.set('auth', principal);
      return next();
    }
    if (ext.kind === 'rejected') {
      // Generic outward code; the specific reason is for server logs only.
      const outward = ext.status === 403 ? 'FORBIDDEN' : 'UNAUTHENTICATED';
      console.warn('[withAuth] external JWT rejected:', ext.code, ext.reason);
      // Audit the denial with the classification code only — never the token,
      // claims, or the server-side reason string (best-effort; never throws).
      await new AuditLogger({ db: c.get('db'), siteId: c.get('siteId') }).write({
        event: 'external_auth_denied',
        actorEmail: null,
        ip: c.get('ip') ?? null,
        userAgent: c.get('userAgent') ?? null,
        requestId: c.get('requestId') ?? null,
        metadata: { code: ext.code, status: ext.status },
      });
      return c.json({ errors: [{ code: outward, message: ext.status === 403 ? 'Access denied.' : 'Authentication required.' }] }, ext.status);
    }
    // ext.kind === 'skip' → continue to custom JWT below.

    // Fall back to process.env for Node.js / Docker serve mode.
    const jwtSecret = c.env.JWT_SECRET || process.env.JWT_SECRET;
    if (!jwtSecret) {
      return c.json(
        { errors: [{ code: 'AUTH_NOT_CONFIGURED', message: 'JWT_SECRET configuration missing.' }] },
        500,
      );
    }

    try {
      const payload = await verifySessionToken(bearerToken, {
        secret: jwtSecret,
        signingKeys: c.get('runtime')?.signingKeys,
        acceptHs256: acceptsHs256Sessions(c.env),
      });
      const tokenSiteId = typeof payload.siteId === 'string' ? payload.siteId : null;
      const requestSiteId = c.get('siteId');
      const orgPath = isOrganizationPath(path);
      const studioSession = audienceValues(payload.aud).includes(TOKEN_AUDIENCE.studio);
      if (orgPath && !studioSession) {
        await auditSecurityGuardDenied(c, 'organization_access_denied', { reason: 'site_scoped_credential_on_org_plane' });
        return c.json({ errors: [{ code: 'ORGANIZATION_FORBIDDEN' }] }, 403);
      }
      if (!orgPath && (!tokenSiteId || tokenSiteId !== requestSiteId) && !studioSession) {
        return c.json(
          { errors: [{ code: 'UNAUTHENTICATED', message: 'Invalid bearer token.' }] },
          401,
        );
      }

      const userId = String(payload.userId);
      // Per-session revocation (#730): a login/refresh token carries `sid`,
      // its refresh-token family. Once that session is revoked ("sign out
      // this device", "sign out other devices", reuse detection) it has no
      // live refresh row and its access token dies now, not at `exp`.
      // System handle: a Studio token may act on a sibling site whose RLS
      // scope would hide the family row; the random `sid` is the only key.
      // Tokens minted before `sid` existed skip the check until they expire.
      const sessionId = typeof payload.sid === 'string' ? payload.sid : null;
      // The family row is the token site's data, on that site's database
      // when a resolver routes it (#1110); an unresolvable site is a 503.
      const sessionDb = () => (tokenSiteId ? systemDbForSite(c, tokenSiteId) : systemDbFor(c));
      // The user row, the session family and the site membership do not
      // depend on each other, so they are read together: one database round
      // trip instead of three on every authenticated request. The checks
      // below still run in the original order and fail the same way; a
      // rejected token only costs reads that are then discarded.
      const [[user], sessionLive, [membership]] = await Promise.all([
        c
          .get('db')
          .select({
            id: users.id,
            externalId: users.externalId,
            email: users.email,
            status: users.status,
            isBootstrap: users.isBootstrap,
            tokenVersion: users.tokenVersion,
            isAnonymous: users.isAnonymous,
            anonymousExpiresAt: users.anonymousExpiresAt,
          })
          .from(users)
          .where(eq(users.id, userId))
          .limit(1),
        sessionId ? (async () => isSessionLive(await sessionDb(), sessionId))() : Promise.resolve(true),
        orgPath
          ? Promise.resolve([])
          : systemDbFor(c)
            .select({
              roleId: userSites.roleId,
              organizationRole: organizationRoleExpression(userId, requestSiteId),
              administratorRoleId: siteAdministratorRoleExpression(requestSiteId),
            })
            .from(userSites)
            .where(and(eq(userSites.userId, userId), eq(userSites.siteId, requestSiteId)))
            .limit(1),
      ]);
      if (!user || user.status !== 'active') {
        return c.json(
          { errors: [{ code: 'UNAUTHENTICATED', message: 'Invalid bearer token.' }] },
          401,
        );
      }
      // A guest account past its lifetime is over, before the cleanup job runs.
      if (user.isAnonymous && user.anonymousExpiresAt && user.anonymousExpiresAt.getTime() <= Date.now()) {
        return c.json(
          { errors: [{ code: 'UNAUTHENTICATED', message: 'This guest session has expired.' }] },
          401,
        );
      }

      // Token revocation (CWE-613/620): a token is only valid while its embedded
      // tokenVersion matches the user's current one. A password change/reset
      // bumps the stored version, instantly invalidating every prior token.
      const tokenVersion = typeof payload.tokenVersion === 'number' ? payload.tokenVersion : 0;
      if (tokenVersion !== (user.tokenVersion ?? 0)) {
        return c.json(
          { errors: [{ code: 'UNAUTHENTICATED', message: 'Session expired. Please sign in again.' }] },
          401,
        );
      }

      if (!sessionLive) {
        return c.json(
          { errors: [{ code: 'UNAUTHENTICATED', message: 'Session revoked. Please sign in again.' }] },
          401,
        );
      }

      const inherited = !orgPath && studioSession && (!membership || tokenSiteId !== requestSiteId)
        ? await organizationRoleForSite(systemDbFor(c), user.id, requestSiteId) : null;
      if ((!orgPath && tokenSiteId !== requestSiteId && !inherited) || (!orgPath && !membership && !user.isBootstrap && !inherited)) {
        return c.json(
          { errors: [{ code: 'UNAUTHENTICATED', message: 'Invalid bearer token.' }] },
          401,
        );
      }

      if (inherited) c.set('siteAdminVia', 'organization');

      // The `aud` claim records the realm the token was minted for
      // (`studio` vs `frontend`). `isFrontendUser` tracks it for the
      // `/me` surface; `withStudioAccess` enforces the hard wall using
      // the same claim carried on `raw`.
      mergeRequestContext(c, {
        user: {
          id: user.id,
          externalId: null,
          email: typeof payload.email === 'string' ? payload.email : user.id,
          isBootstrap: user.isBootstrap,
        },
        organizationRole: membership?.organizationRole ?? (inherited || null),
        membership: membership ? { roleId: membership.roleId ?? null } : null,
        ...(membership ? { siteAdministratorRoleId: membership.administratorRoleId ?? null } : {}),
      });

      const principal: AuthPrincipal = {
        userId,
        email: typeof payload.email === 'string' ? payload.email : undefined,
        roles: user.isBootstrap ? ['admin'] : [membership?.roleId ?? 'member'],
        isFrontendUser: !audienceValues(payload.aud).includes(TOKEN_AUDIENCE.studio),
        ...(user.isAnonymous ? { isAnonymousAccount: true } : {}),
        raw: payload as Record<string, unknown>,
      };
      c.set('auth', principal);
      // Request_Context_Bundle (Req 10; design §6.4): cache the `users` row +
      // membership just resolved so `withSiteMembership` reuses them instead of
      // re-querying for the same request.
      return next();
    } catch (err) {
      console.warn('[withAuth] Custom JWT verification failed:', formatSafeError(err));
      return c.json(
        { errors: [{ code: 'UNAUTHENTICATED', message: 'Invalid bearer token.' }] },
        401,
      );
    }
  }

  // 4. Anonymous (`public` realm). No credential was presented at all.
  //
  // Historically this was an unconditional 401. It still is unless BOTH hold:
  // the request is a read on an allow-listed content path, AND the site has
  // explicitly enabled public access (which is what creates the `public`
  // role). Resolving to a real role — rather than skipping the permission
  // layer — keeps row filters and field masks in force for anonymous callers.
  if (await allowsAnonymous(c)) {
    const publicRoleId = await resolvePublicRoleIdCached(
      c.get('db'),
      c.get('siteId'),
      c.get('runtime')?.cache,
    );
    if (publicRoleId) {
      const principal: AuthPrincipal = {
        type: 'anonymous',
        roleId: publicRoleId,
        roles: [publicRoleId],
        raw: { anonymous: true },
      };
      c.set('auth', principal);
      return next();
    }
  }

  return c.json(
    { errors: [{ code: 'UNAUTHENTICATED', message: 'Authentication required.' }] },
    401,
  );
};

/**
 * Content paths an unauthenticated caller may reach once a site enables
 * public access.
 *
 * Deliberately an allowlist, not a denylist: every other route keeps its
 * pre-existing 401. Studio management paths are excluded here AND blocked
 * again by `withStudioAccess` (an anonymous principal has no `userId`), so
 * neither guard is load-bearing alone.
 *
 * `/graphql` is listed separately below: its operations arrive over POST, so
 * it cannot be covered by the read-method rule. It is safe for anonymous
 * callers because the handler serves them a read-only schema (no Mutation, no
 * Subscription) and refuses non-query operations at validation (#356).
 */
const ANONYMOUS_ALLOWED_PREFIXES = [
  '/api/v1/items',
  '/api/v1/search',
  '/api/v1/media',
  '/api/v1/files',
  // Live OpenAPI document (#745). Still 404s unless the site enabled it AND
  // listed the `public` realm; the anonymous caller then sees only what the
  // `public` role may read.
  '/api/v1/openapi.json',
  // Reader comments (#725): the thread of an item the `public` role may read.
  '/api/v1/portal/comments',
];

/** Only side-effect-free methods are ever eligible for the anonymous realm. */
const ANONYMOUS_ALLOWED_METHODS = new Set(['GET', 'HEAD']);

/**
 * GraphQL endpoint for the public realm (#356). POST is how operations are
 * sent; the read-only guarantee is the schema's, not the method's.
 */
const ANONYMOUS_GRAPHQL_PATH = '/api/v1/graphql';
const ANONYMOUS_GRAPHQL_METHODS = new Set(['GET', 'POST']);

async function allowsAnonymous(c: Parameters<MiddlewareHandler<AppEnv>>[0]): Promise<boolean> {
  if (!c.get('siteId') || !c.get('db')) return false;
  const path = c.req.path;
  const method = c.req.method.toUpperCase();
  if (path === ANONYMOUS_GRAPHQL_PATH) return ANONYMOUS_GRAPHQL_METHODS.has(method);
  if (!ANONYMOUS_ALLOWED_METHODS.has(method)) return false;
  return ANONYMOUS_ALLOWED_PREFIXES.some(
    (prefix) => path === prefix || path.startsWith(`${prefix}/`),
  );
}

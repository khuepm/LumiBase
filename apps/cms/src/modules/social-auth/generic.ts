/**
 * Generic OpenID Connect / OAuth 2.0 social providers, configured without code.
 *
 * A site admin adds a provider (Microsoft, Facebook, LINE, Zalo, a company
 * IdP…) as DATA: an issuer + discovery URL or explicit endpoints, scopes, a
 * claim mapping and a few protocol switches. This module turns that data into
 * the same two operations the built-in providers expose:
 *
 *   - {@link buildGenericAuthorizationUrl}: authorization endpoint with our
 *     `state`, an OIDC `nonce` and a PKCE S256 challenge (on by default).
 *   - {@link resolveGenericProfile}: exchange the code, then
 *       * `oidc`: verify the ID token (signature against the issuer's JWKS, or
 *         the client secret for an HS* algorithm the admin allowed; `iss`;
 *         `aud` = our client id; `azp` when several audiences; `exp`; `nonce`).
 *         The userinfo endpoint is only read when configured, and its `sub`
 *         must equal the ID token's.
 *       * `oauth2`: no ID token, so the userinfo endpoint is the profile.
 *     Claims are read through the configured mapping (dot paths, e.g.
 *     `picture.data.url`).
 *
 * Security rules that are not configurable:
 *   - every endpoint is `https`, outside private/loopback/metadata ranges, and
 *     is re-checked against DNS at call time (SSRF guard); redirects are not
 *     followed;
 *   - `alg: none` is never accepted and an ID token is never trusted unsigned;
 *   - a discovery document must name the configured issuer;
 *   - an email is reported as verified ONLY when the mapped `email_verified`
 *     claim says so — or the admin marked the provider `trustEmail` (off by
 *     default), which is the explicit "this provider only releases verified
 *     addresses" switch.
 */

import { jwtVerify, type JWTHeaderParameters, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import { z } from 'zod';
import { resolveAndValidateOutboundUrl, validateOutboundUrl } from '../../services/ssrf-guard';
import { readCappedText } from '../../services/read-capped-body';
import { SocialAuthError } from './errors';
import { timingSafeEqual } from './pkce';
import type { ProviderDeps, SocialProfile } from './providers';

export const GENERIC_KINDS = ['oidc', 'oauth2'] as const;
export type GenericKind = (typeof GENERIC_KINDS)[number];

export const TOKEN_AUTH_METHODS = ['client_secret_post', 'client_secret_basic', 'client_secret_header', 'none'] as const;
export type TokenAuthMethod = (typeof TOKEN_AUTH_METHODS)[number];

/** Asymmetric algorithms an ID token may be signed with, plus HS256 (client-secret MAC, opt-in). */
export const ID_TOKEN_ALGS = ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512', 'EdDSA', 'HS256'] as const;

/** Placeholder a multi-tenant issuer may carry (Microsoft `common`): replaced by the token's `tid`. */
export const TENANT_PLACEHOLDER = '{tenantid}';

/** Authorization parameters the CMS owns; a config can never override them. */
const RESERVED_AUTH_PARAMS = new Set([
  'client_id',
  'redirect_uri',
  'response_type',
  'scope',
  'state',
  'nonce',
  'code_challenge',
  'code_challenge_method',
  'response_mode',
]);

const CLAIM_PATH = /^[A-Za-z0-9_:-]+(\.[A-Za-z0-9_:-]+){0,4}$/;
const HEADER_NAME = /^[A-Za-z0-9-_]{1,64}$/;
const PARAM_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

const claimPath = z.string().trim().regex(CLAIM_PATH, 'must be a claim name or dot path (a.b.c)').max(160);

export const claimMappingSchema = z
  .object({
    subject: claimPath.default('sub'),
    email: claimPath.nullable().default('email'),
    emailVerified: claimPath.nullable().default('email_verified'),
    name: claimPath.nullable().default('name'),
    givenName: claimPath.nullable().default('given_name'),
    familyName: claimPath.nullable().default('family_name'),
    picture: claimPath.nullable().default('picture'),
  })
  .strict();

export type ClaimMapping = z.infer<typeof claimMappingSchema>;

const httpsUrl = z.string().trim().max(2048);

/** What an admin may send for a generic provider (validated again by {@link checkGenericConfig}). */
export const genericConfigInputSchema = z
  .object({
    kind: z.enum(GENERIC_KINDS),
    /** OIDC: the expected `iss` (derived from `discoveryUrl` when omitted). OAuth2: canonical issuer stored on identities. */
    issuer: httpsUrl.optional(),
    discoveryUrl: httpsUrl.nullable().optional(),
    authorizationEndpoint: httpsUrl.nullable().optional(),
    tokenEndpoint: httpsUrl.nullable().optional(),
    userinfoEndpoint: httpsUrl.nullable().optional(),
    jwksUri: httpsUrl.nullable().optional(),
    scopes: z.array(z.string().trim().min(1).max(128).regex(/^[\x21\x23-\x5B\x5D-\x7E]+$/)).max(20).optional(),
    claims: claimMappingSchema.partial().optional(),
    pkce: z.boolean().optional(),
    tokenAuthMethod: z.enum(TOKEN_AUTH_METHODS).optional(),
    tokenSecretHeader: z.string().regex(HEADER_NAME).nullable().optional(),
    clientIdParam: z.string().regex(PARAM_NAME).optional(),
    userinfoAuth: z.enum(['bearer', 'header', 'query']).optional(),
    userinfoTokenParam: z.string().regex(PARAM_NAME).nullable().optional(),
    idTokenAlgs: z.array(z.enum(ID_TOKEN_ALGS)).min(1).max(ID_TOKEN_ALGS.length).optional(),
    useUserinfo: z.boolean().optional(),
    trustEmail: z.boolean().optional(),
    emailOptional: z.boolean().optional(),
    authorizationParams: z.record(z.string().regex(PARAM_NAME), z.string().max(256)).optional(),
  })
  .strict();

export type GenericConfigInput = z.infer<typeof genericConfigInputSchema>;

/** Stored, fully-defaulted generic configuration (the `generic_config` column). */
export interface GenericProviderConfig {
  kind: GenericKind;
  issuer: string;
  discoveryUrl: string | null;
  authorizationEndpoint: string | null;
  tokenEndpoint: string | null;
  userinfoEndpoint: string | null;
  jwksUri: string | null;
  scopes: string[];
  claims: ClaimMapping;
  pkce: boolean;
  tokenAuthMethod: TokenAuthMethod;
  tokenSecretHeader: string | null;
  clientIdParam: string;
  userinfoAuth: 'bearer' | 'header' | 'query';
  userinfoTokenParam: string | null;
  idTokenAlgs: string[];
  useUserinfo: boolean;
  trustEmail: boolean;
  emailOptional: boolean;
  authorizationParams: Record<string, string>;
}

function configError(message: string): SocialAuthError {
  return new SocialAuthError('INVALID_PROVIDER_CONFIG', 400, message);
}

/** https, no credentials, not private/loopback/metadata. Literal check; DNS is re-checked at call time. */
function assertEndpoint(field: string, value: string | null | undefined): string | null {
  if (value === null || value === undefined || value === '') return null;
  let url: URL;
  try {
    url = new URL(value.replace(TENANT_PLACEHOLDER, 'tenant'));
  } catch {
    throw configError(`${field} is not a valid URL.`);
  }
  if (url.protocol !== 'https:') throw configError(`${field} must be an https URL.`);
  const verdict = validateOutboundUrl(url.href);
  if (!verdict.allowed) throw configError(`${field}: ${verdict.reason}`);
  if (url.hash) throw configError(`${field} must not carry a fragment.`);
  return value;
}

/**
 * Merge `input` over `base` (a preset or the stored config), fill defaults and
 * check the result is a usable, safe provider. Throws `INVALID_PROVIDER_CONFIG`.
 */
/** A stored config or a preset: anything {@link checkGenericConfig} merges the admin's input over. */
export type GenericConfigBase = Partial<Omit<GenericProviderConfig, 'claims'>> & { claims?: Partial<ClaimMapping> };

export function checkGenericConfig(input: GenericConfigInput, base: GenericConfigBase = {}): GenericProviderConfig {
  const pick = <K extends keyof GenericProviderConfig>(k: K, fallback: GenericProviderConfig[K]): GenericProviderConfig[K] => {
    const v = (input as Partial<GenericProviderConfig>)[k];
    if (v !== undefined) return v as GenericProviderConfig[K];
    const b = base[k];
    return b !== undefined ? (b as GenericProviderConfig[K]) : fallback;
  };
  const kind = input.kind;
  const discoveryUrl = assertEndpoint('discoveryUrl', pick('discoveryUrl', null));
  let issuer = (input.issuer ?? base.issuer ?? '').trim();
  if (!issuer && discoveryUrl) {
    issuer = discoveryUrl.replace(/\/\.well-known\/openid-configuration\/?$/, '');
  }
  if (!issuer) throw configError('issuer is required (or a discoveryUrl ending in /.well-known/openid-configuration).');
  assertEndpoint('issuer', issuer);

  const cfg: GenericProviderConfig = {
    kind,
    // Kept exactly as configured: `iss` is compared verbatim.
    issuer,
    discoveryUrl,
    authorizationEndpoint: assertEndpoint('authorizationEndpoint', pick('authorizationEndpoint', null)),
    tokenEndpoint: assertEndpoint('tokenEndpoint', pick('tokenEndpoint', null)),
    userinfoEndpoint: assertEndpoint('userinfoEndpoint', pick('userinfoEndpoint', null)),
    jwksUri: assertEndpoint('jwksUri', pick('jwksUri', null)),
    scopes: pick('scopes', kind === 'oidc' ? ['openid', 'email', 'profile'] : []),
    claims: claimMappingSchema.parse({ ...(base.claims ?? {}), ...(input.claims ?? {}) }),
    pkce: pick('pkce', true),
    tokenAuthMethod: pick('tokenAuthMethod', 'client_secret_post'),
    tokenSecretHeader: pick('tokenSecretHeader', null),
    clientIdParam: pick('clientIdParam', 'client_id'),
    userinfoAuth: pick('userinfoAuth', 'bearer'),
    userinfoTokenParam: pick('userinfoTokenParam', null),
    idTokenAlgs: pick('idTokenAlgs', ['RS256', 'ES256']),
    useUserinfo: pick('useUserinfo', kind === 'oauth2'),
    trustEmail: pick('trustEmail', false),
    emailOptional: pick('emailOptional', false),
    authorizationParams: pick('authorizationParams', {}),
  };

  if (kind === 'oidc') {
    if (!cfg.scopes.includes('openid')) throw configError('An OIDC provider must request the "openid" scope.');
    if (!cfg.discoveryUrl && (!cfg.authorizationEndpoint || !cfg.tokenEndpoint || !cfg.jwksUri)) {
      throw configError('An OIDC provider needs a discoveryUrl, or authorizationEndpoint + tokenEndpoint + jwksUri.');
    }
  } else {
    if (!cfg.authorizationEndpoint || !cfg.tokenEndpoint || !cfg.userinfoEndpoint) {
      throw configError('An OAuth 2.0 provider needs authorizationEndpoint, tokenEndpoint and userinfoEndpoint.');
    }
    cfg.useUserinfo = true;
  }
  if (cfg.useUserinfo && !cfg.userinfoEndpoint && !cfg.discoveryUrl) {
    throw configError('useUserinfo needs a userinfoEndpoint (or a discoveryUrl that names one).');
  }
  if (issuer.includes(TENANT_PLACEHOLDER) && kind !== 'oidc') {
    throw configError(`Only an OIDC issuer may carry ${TENANT_PLACEHOLDER}.`);
  }
  if (cfg.tokenAuthMethod === 'none' && !cfg.pkce) {
    throw configError('tokenAuthMethod "none" (public client) requires PKCE.');
  }
  if (cfg.tokenAuthMethod === 'client_secret_header' && !cfg.tokenSecretHeader) {
    throw configError('tokenAuthMethod "client_secret_header" needs tokenSecretHeader.');
  }
  if (cfg.userinfoAuth !== 'bearer' && !cfg.userinfoTokenParam) {
    throw configError(`userinfoAuth "${cfg.userinfoAuth}" needs userinfoTokenParam.`);
  }
  for (const key of Object.keys(cfg.authorizationParams)) {
    if (RESERVED_AUTH_PARAMS.has(key) || key === cfg.clientIdParam) {
      throw configError(`authorizationParams may not set "${key}"; the CMS sets it.`);
    }
  }
  return cfg;
}

/** Lenient read of a stored config: null when the row is unusable (the provider then reads as not configured). */
export function parseStoredGenericConfig(value: unknown): GenericProviderConfig | null {
  if (!value || typeof value !== 'object') return null;
  const parsed = genericConfigInputSchema.safeParse(value);
  if (!parsed.success) return null;
  try {
    return checkGenericConfig(parsed.data);
  } catch {
    return null;
  }
}

/** Whether the client secret is needed to talk to the token endpoint or to verify an HS* ID token. */
export function genericNeedsSecret(cfg: GenericProviderConfig): boolean {
  return cfg.tokenAuthMethod !== 'none' || cfg.idTokenAlgs.some((a) => a.startsWith('HS'));
}

// ── runtime ───────────────────────────────────────────────────────────────

export interface GenericRuntimeConfig {
  provider: string;
  /** Site that configured the provider: part of every identity key it asserts. */
  siteId: string;
  clientId: string;
  clientSecret: string | null;
  generic: GenericProviderConfig;
  apple?: undefined;
}

interface ResolvedEndpoints {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  userinfoEndpoint: string | null;
  jwksUri: string | null;
}

const DISCOVERY_TTL_MS = 60 * 60 * 1000;
const discoveryCache = new Map<string, { at: number; doc: Record<string, unknown> }>();
const FETCH_TIMEOUT_MS = 10_000;

/** Test hook: forget cached discovery documents. */
export function clearDiscoveryCache(): void {
  discoveryCache.clear();
}

function upstreamError(message: string): SocialAuthError {
  return new SocialAuthError('SOCIAL_PROVIDER_ERROR', 502, message);
}

/** SSRF-guarded fetch of an admin-configured URL: DNS re-checked, redirects refused. */
async function providerFetch(deps: ProviderDeps, url: string, init: RequestInit): Promise<Response> {
  const verdict = await resolveAndValidateOutboundUrl(url, { resolve: deps.resolveHost });
  if (!verdict.allowed || verdict.url?.protocol !== 'https:') {
    throw upstreamError('The sign-in provider endpoint is not allowed.');
  }
  try {
    return await deps.fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch {
    throw upstreamError('The sign-in provider could not be reached.');
  }
}

/** Largest provider response (discovery, token, userinfo) read: 1 MiB. */
const MAX_PROVIDER_RESPONSE_BYTES = 1024 * 1024;

/**
 * A provider response's JSON, capped while streaming (the endpoints are site
 * admin data, so a hostile one could answer with an endless body). Null when
 * it is too large or not JSON.
 */
async function readProviderJson(res: Response): Promise<unknown> {
  if (Number(res.headers.get('content-length') ?? 0) > MAX_PROVIDER_RESPONSE_BYTES) return null;
  const text = await readCappedText(res.body, MAX_PROVIDER_RESPONSE_BYTES).catch(() => null);
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

async function discover(cfg: GenericProviderConfig, deps: ProviderDeps): Promise<Record<string, unknown>> {
  const url = cfg.discoveryUrl!;
  const hit = discoveryCache.get(url);
  // The cache is shared by every site naming this URL: the issuer check is per config, on every read.
  if (hit && Date.now() - hit.at < DISCOVERY_TTL_MS) {
    if (hit.doc.issuer !== cfg.issuer) throw upstreamError('The provider discovery document names a different issuer.');
    return hit.doc;
  }
  const res = await providerFetch(deps, url, { headers: { Accept: 'application/json' } });
  const doc = (await readProviderJson(res)) as Record<string, unknown> | null;
  if (!res.ok || !doc || typeof doc !== 'object') throw upstreamError('The provider discovery document could not be read.');
  // OIDC Discovery §4.3: the document's issuer MUST equal the issuer it was fetched for.
  if (doc.issuer !== cfg.issuer) throw upstreamError('The provider discovery document names a different issuer.');
  discoveryCache.set(url, { at: Date.now(), doc });
  return doc;
}

function docUrl(doc: Record<string, unknown>, key: string): string | null {
  const v = doc[key];
  if (typeof v !== 'string' || !v) return null;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' && validateOutboundUrl(u.href).allowed ? u.href : null;
  } catch {
    return null;
  }
}

/** Explicit endpoints win over discovered ones. */
export async function resolveEndpoints(cfg: GenericProviderConfig, deps: ProviderDeps): Promise<ResolvedEndpoints> {
  const doc = cfg.discoveryUrl ? await discover(cfg, deps) : {};
  const authorizationEndpoint = cfg.authorizationEndpoint ?? docUrl(doc, 'authorization_endpoint');
  const tokenEndpoint = cfg.tokenEndpoint ?? docUrl(doc, 'token_endpoint');
  const userinfoEndpoint = cfg.userinfoEndpoint ?? docUrl(doc, 'userinfo_endpoint');
  const jwksUri = cfg.jwksUri ?? docUrl(doc, 'jwks_uri');
  if (!authorizationEndpoint || !tokenEndpoint) throw upstreamError('The provider does not publish usable endpoints.');
  if (cfg.kind === 'oidc' && !jwksUri && !cfg.idTokenAlgs.every((a) => a.startsWith('HS'))) {
    throw upstreamError('The provider does not publish a JWKS.');
  }
  return { authorizationEndpoint, tokenEndpoint, userinfoEndpoint, jwksUri };
}

export interface GenericAuthorizationParams {
  callbackUri: string;
  state: string;
  nonce: string;
  codeChallenge: string;
}

export async function buildGenericAuthorizationUrl(
  cfg: GenericRuntimeConfig,
  params: GenericAuthorizationParams,
  deps: ProviderDeps,
): Promise<string> {
  const g = cfg.generic;
  const ep = await resolveEndpoints(g, deps);
  const url = new URL(ep.authorizationEndpoint);
  for (const [k, v] of Object.entries(g.authorizationParams)) url.searchParams.set(k, v);
  url.searchParams.set(g.clientIdParam, cfg.clientId);
  url.searchParams.set('redirect_uri', params.callbackUri);
  url.searchParams.set('response_type', 'code');
  if (g.scopes.length) url.searchParams.set('scope', g.scopes.join(' '));
  url.searchParams.set('state', params.state);
  if (g.kind === 'oidc') url.searchParams.set('nonce', params.nonce);
  if (g.pkce) {
    url.searchParams.set('code_challenge', params.codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
  }
  return url.toString();
}

function rejected(): SocialAuthError {
  return new SocialAuthError(
    'SOCIAL_CODE_REJECTED',
    401,
    'The sign-in provider rejected the authorization code. Start the sign-in again.',
  );
}

function notConfigured(provider: string): SocialAuthError {
  return new SocialAuthError('SOCIAL_PROVIDER_NOT_CONFIGURED', 503, `Sign in with ${provider} is not configured for this site.`);
}

async function exchangeCode(
  cfg: GenericRuntimeConfig,
  ep: ResolvedEndpoints,
  input: { code: string; callbackUri: string; codeVerifier: string },
  deps: ProviderDeps,
): Promise<Record<string, unknown>> {
  const g = cfg.generic;
  const form: Record<string, string> = {
    grant_type: 'authorization_code',
    code: input.code,
    redirect_uri: input.callbackUri,
  };
  if (g.pkce) form.code_verifier = input.codeVerifier;
  const headers: Record<string, string> = {
    'Content-Type': 'application/x-www-form-urlencoded',
    Accept: 'application/json',
  };
  if (g.tokenAuthMethod !== 'none' && !cfg.clientSecret) throw notConfigured(cfg.provider);
  switch (g.tokenAuthMethod) {
    case 'client_secret_basic': {
      // RFC 6749 §2.3.1: form-urlencode each part before base64.
      const enc = (v: string) => encodeURIComponent(v).replace(/%20/g, '+');
      headers.Authorization = `Basic ${btoa(`${enc(cfg.clientId)}:${enc(cfg.clientSecret!)}`)}`;
      break;
    }
    case 'client_secret_header':
      form[g.clientIdParam] = cfg.clientId;
      headers[g.tokenSecretHeader!] = cfg.clientSecret!;
      break;
    case 'client_secret_post':
      form[g.clientIdParam] = cfg.clientId;
      form.client_secret = cfg.clientSecret!;
      break;
    case 'none':
      form[g.clientIdParam] = cfg.clientId;
      break;
  }
  const res = await providerFetch(deps, ep.tokenEndpoint, {
    method: 'POST',
    headers,
    body: new URLSearchParams(form).toString(),
  });
  const body = (await readProviderJson(res)) as Record<string, unknown> | null;
  // Some token endpoints answer 200 with `{ error }` (GitHub-style, or Zalo's numeric codes).
  if (!res.ok || !body || (body.error !== undefined && body.error !== null && body.error !== 0)) throw rejected();
  return body;
}

async function verifyGenericIdToken(
  cfg: GenericRuntimeConfig,
  ep: ResolvedEndpoints,
  idToken: unknown,
  nonce: string,
  deps: ProviderDeps,
): Promise<JWTPayload> {
  const g = cfg.generic;
  if (typeof idToken !== 'string' || !idToken) throw upstreamError('The provider returned no ID token.');
  const invalid = (msg = 'The provider ID token could not be verified.') =>
    new SocialAuthError('SOCIAL_ID_TOKEN_INVALID', 401, msg);
  let remote: JWTVerifyGetKey | null = null;
  if (ep.jwksUri) {
    const verdict = await resolveAndValidateOutboundUrl(ep.jwksUri, { resolve: deps.resolveHost });
    if (!verdict.allowed) throw upstreamError('The provider JWKS endpoint is not allowed.');
    remote = deps.jwks(ep.jwksUri);
  }
  const secret = cfg.clientSecret;
  const getKey = async (header: JWTHeaderParameters, token: Parameters<JWTVerifyGetKey>[1]) => {
    if (header.alg?.startsWith('HS')) {
      // OIDC Core §10.1: an HS* ID token is a MAC keyed with the client secret.
      if (!secret) throw invalid();
      return new TextEncoder().encode(secret);
    }
    if (!remote) throw invalid();
    return remote(header, token);
  };
  const templated = g.issuer.includes(TENANT_PLACEHOLDER);
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(idToken, getKey, {
      ...(templated ? {} : { issuer: g.issuer }),
      audience: cfg.clientId,
      algorithms: g.idTokenAlgs,
      // OIDC Core §2: `exp` and `iat` are REQUIRED (jose only checks them when present).
      requiredClaims: ['exp', 'iat', 'sub'],
      clockTolerance: 60,
    }));
  } catch (err) {
    if (err instanceof SocialAuthError) throw err;
    throw invalid();
  }
  if (templated) {
    const tid = typeof payload.tid === 'string' ? payload.tid : '';
    if (!tid || !/^[A-Za-z0-9-]{1,64}$/.test(tid) || payload.iss !== g.issuer.replace(TENANT_PLACEHOLDER, tid)) {
      throw invalid();
    }
  }
  // OIDC Core §3.1.3.7: with several audiences, `azp` must be us.
  if (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== cfg.clientId) throw invalid();
  if (payload.azp !== undefined && payload.azp !== cfg.clientId) throw invalid();
  const tokenNonce = typeof payload.nonce === 'string' ? payload.nonce : '';
  if (!tokenNonce || !timingSafeEqual(tokenNonce, nonce)) throw invalid('The provider ID token was not issued for this sign-in.');
  if (!payload.sub) throw invalid('The provider ID token has no subject.');
  return payload;
}

async function fetchUserinfo(
  cfg: GenericRuntimeConfig,
  endpoint: string,
  accessToken: string,
  deps: ProviderDeps,
): Promise<Record<string, unknown>> {
  const g = cfg.generic;
  const url = new URL(endpoint);
  const headers: Record<string, string> = { Accept: 'application/json', 'User-Agent': 'LumiBase-CMS' };
  if (g.userinfoAuth === 'bearer') headers.Authorization = `Bearer ${accessToken}`;
  else if (g.userinfoAuth === 'header') headers[g.userinfoTokenParam!] = accessToken;
  else url.searchParams.set(g.userinfoTokenParam!, accessToken);
  const res = await providerFetch(deps, url.toString(), { headers });
  const body = (await readProviderJson(res)) as Record<string, unknown> | null;
  if (!res.ok || !body || typeof body !== 'object' || Array.isArray(body)) {
    throw upstreamError('The provider userinfo endpoint answered with an error.');
  }
  // Some OAuth APIs answer 200 with `{ error }` (Zalo, Facebook Graph).
  if (body.error !== undefined && body.error !== 0) throw upstreamError('The provider userinfo endpoint answered with an error.');
  return body;
}

/** Read a dot path (`picture.data.url`) from claims. */
export function readClaim(claims: Record<string, unknown>, path: string | null): unknown {
  if (!path) return undefined;
  let cur: unknown = claims;
  for (const part of path.split('.')) {
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function claimText(claims: Record<string, unknown>, path: string | null, max = 320): string | null {
  const v = readClaim(claims, path);
  if (typeof v === 'string' && v.trim()) return v.trim().slice(0, max);
  return null;
}

function claimIsTrue(value: unknown): boolean {
  return value === true || value === 'true';
}

function splitFullName(full: string | null): { firstName: string | null; lastName: string | null } {
  if (!full) return { firstName: null, lastName: null };
  const parts = full.split(/\s+/);
  const first = parts.shift() ?? null;
  return { firstName: first, lastName: parts.length ? parts.join(' ') : null };
}

/** Separator between the verified issuer and the namespace of a generic identity key. */
export const GENERIC_IDENTITY_NAMESPACE = '#lumibase:';

/**
 * Identity key (`user_identities.issuer`) of a generic provider: the verified
 * issuer plus `#lumibase:<siteId>:<providerId>`.
 *
 * A generic provider is whatever a site admin configured — its issuer string,
 * endpoints and keys included — so it could otherwise claim Google's issuer
 * (or another site's IdP) and sign tokens for any `sub`, matching an existing
 * identity of that issuer in a shared identity pool. A real issuer never has a
 * fragment (and `checkGenericConfig` refuses one), so a namespaced key can
 * never equal a built-in's or another site's.
 */
export function genericIdentityIssuer(siteId: string, provider: string, issuer: string): string {
  return `${issuer}${GENERIC_IDENTITY_NAMESPACE}${siteId}:${provider}`;
}

/** The issuer part of an identity key (drops a generic namespace). */
export function displayIssuer(issuer: string): string {
  const at = issuer.indexOf(GENERIC_IDENTITY_NAMESPACE);
  return at === -1 ? issuer : issuer.slice(0, at);
}

/** Map provider claims to a {@link SocialProfile} through the configured mapping. */
export function mapGenericProfile(
  cfg: GenericRuntimeConfig,
  issuer: string,
  claims: Record<string, unknown>,
): SocialProfile {
  const m = cfg.generic.claims;
  const rawSub = readClaim(claims, m.subject);
  const subject = typeof rawSub === 'number' && Number.isFinite(rawSub) ? String(rawSub) : typeof rawSub === 'string' ? rawSub.trim() : '';
  if (!subject || subject.length > 255) throw upstreamError('The provider did not return a stable user id.');
  const rawEmail = claimText(claims, m.email);
  const email = rawEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail) ? rawEmail : null;
  const asserted = claimIsTrue(readClaim(claims, m.emailVerified));
  const name = splitFullName(claimText(claims, m.name, 200));
  const picture = claimText(claims, m.picture, 2048);
  return {
    provider: cfg.provider,
    issuer: genericIdentityIssuer(cfg.siteId, cfg.provider, issuer),
    subject,
    email,
    // Verified ONLY on the provider's own assertion, or the explicit trust switch.
    emailVerified: !!email && (asserted || cfg.generic.trustEmail),
    firstName: claimText(claims, m.givenName, 100) ?? name.firstName,
    lastName: claimText(claims, m.familyName, 100) ?? name.lastName,
    avatar: picture && /^https:\/\//.test(picture) ? picture : null,
    emailOptional: cfg.generic.emailOptional,
  };
}

export async function resolveGenericProfile(
  cfg: GenericRuntimeConfig,
  input: { code: string; callbackUri: string; codeVerifier: string; nonce: string },
  deps: ProviderDeps,
): Promise<SocialProfile> {
  const g = cfg.generic;
  const ep = await resolveEndpoints(g, deps);
  const token = await exchangeCode(cfg, ep, input, deps);
  const accessToken = typeof token.access_token === 'string' ? token.access_token : '';

  let claims: Record<string, unknown> = {};
  let issuer = g.issuer;
  if (g.kind === 'oidc') {
    const idClaims = await verifyGenericIdToken(cfg, ep, token.id_token, input.nonce, deps);
    claims = { ...idClaims };
    issuer = String(idClaims.iss);
  }
  if (g.useUserinfo) {
    if (!ep.userinfoEndpoint) throw upstreamError('The provider has no userinfo endpoint.');
    if (!accessToken) throw upstreamError('The provider returned no access token.');
    const info = await fetchUserinfo(cfg, ep.userinfoEndpoint, accessToken, deps);
    if (g.kind === 'oidc') {
      // OIDC Core §5.3.2: the userinfo `sub` MUST match the ID token's.
      // A response without `sub` is bound to nothing but the access token: refused too.
      if (info.sub === undefined || info.sub === null || String(info.sub) !== String(claims.sub)) {
        throw new SocialAuthError('SOCIAL_ID_TOKEN_INVALID', 401, 'The provider userinfo does not belong to the signed-in user.');
      }
      // The signed ID token wins; userinfo only fills what it lacks.
      claims = { ...info, ...claims };
    } else {
      claims = info;
    }
  }
  return mapGenericProfile(cfg, issuer, claims);
}

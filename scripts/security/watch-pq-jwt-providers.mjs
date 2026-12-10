#!/usr/bin/env node
/**
 * Watch the OIDC / JWT providers LumiBase verifies tokens from for
 * post-quantum signature support (ML-DSA, FIPS 204).
 *
 *   node scripts/security/watch-pq-jwt-providers.mjs [--json] [--fail-on-pq]
 *
 * For every provider in `pq-jwt-providers.json` it reads the OIDC discovery
 * document (`id_token_signing_alg_values_supported`) and the JWKS (`alg` /
 * `kty` of each key) and reports any post-quantum algorithm. Today none of
 * them publishes one; the day one does, the hard-coded allowlist named in the
 * provider's `allowlist` field is what has to be extended — a JWT verifier
 * only accepts the algorithms it lists, so nothing switches by itself. A
 * provider with `jwksUriEnv` has a tenant-specific JWKS (a Cloudflare Access
 * team) and is checked only when that variable is set.
 *
 * Exit codes: 0 — checked (also when a provider was unreachable: that is
 * reported, not failed, so a provider outage does not page anyone);
 * 3 — `--fail-on-pq` and at least one provider publishes a post-quantum
 * algorithm (the scheduled workflow turns that into an issue).
 *
 * External issuers that operators configure themselves (Auth0, Okta, Entra,
 * Keycloak, …) are not listed here: their allowlist is per-site data
 * (`auth_external_issuers.algorithms`), which already accepts `ML-DSA-*` on a
 * runtime that can verify it.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** JOSE names of the post-quantum signature algorithms (ML-DSA, SLH-DSA, FN-DSA). */
export const PQ_ALG_RE = /^(ML-DSA|SLH-DSA|FN-DSA)(-|$)/i;
/** JWK key type of ML-DSA / SLH-DSA keys ("Algorithm Key Pair"). */
export const PQ_KTY = 'AKP';

/**
 * What one provider publishes. `discovery` and `jwks` are the parsed JSON
 * documents (or null when not fetched).
 */
export function analyseProvider(discovery, jwks) {
  const advertised = Array.isArray(discovery?.id_token_signing_alg_values_supported)
    ? discovery.id_token_signing_alg_values_supported.filter((a) => typeof a === 'string')
    : [];
  const keys = Array.isArray(jwks?.keys) ? jwks.keys.filter((k) => k && typeof k === 'object') : [];
  const keyAlgs = [...new Set(keys.map((k) => (typeof k.alg === 'string' ? k.alg : `(${k.kty ?? '?'})`)))];
  const pq = new Set(advertised.filter((a) => PQ_ALG_RE.test(a)));
  for (const k of keys) {
    if (typeof k.alg === 'string' && PQ_ALG_RE.test(k.alg)) pq.add(k.alg);
    else if (k.kty === PQ_KTY) pq.add(typeof k.alg === 'string' ? k.alg : PQ_KTY);
  }
  return { advertised, keyAlgs, postQuantum: [...pq].sort() };
}

async function fetchJson(url, fetchImpl) {
  const res = await fetchImpl(url, {
    headers: { accept: 'application/json', 'user-agent': 'pq-jwt-watch' },
    signal: AbortSignal.timeout(15_000),
    redirect: 'error',
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/** Check every provider; never throws — a failed fetch becomes `error`. */
export async function checkProviders(providers, fetchImpl = fetch) {
  const results = [];
  for (const provider of providers) {
    const result = { id: provider.id, name: provider.name, allowlist: provider.allowlist, advertised: [], keyAlgs: [], postQuantum: [] };
    if (provider.jwksUriEnv && !provider.jwksUri && !process.env[provider.jwksUriEnv]) {
      // Tenant-specific endpoint (e.g. a Cloudflare Access team's certs URL).
      results.push({ ...result, skipped: `${provider.jwksUriEnv} is not set` });
      continue;
    }
    try {
      const discovery = provider.discoveryUrl ? await fetchJson(provider.discoveryUrl, fetchImpl) : null;
      const jwksUrl = provider.jwksUri ?? (provider.jwksUriEnv && process.env[provider.jwksUriEnv]) ?? discovery?.jwks_uri;
      if (typeof jwksUrl !== 'string' || !jwksUrl.startsWith('https://')) throw new Error('no https jwks_uri');
      Object.assign(result, analyseProvider(discovery, await fetchJson(jwksUrl, fetchImpl)));
    } catch (err) {
      result.error = err instanceof Error ? err.message : String(err);
    }
    results.push(result);
  }
  return results;
}

export function renderMarkdown(results) {
  const lines = [
    '| Provider | ID token algorithms advertised | JWKS key algorithms | Post-quantum |',
    '|---|---|---|---|',
  ];
  for (const r of results) {
    lines.push(
      r.skipped
        ? `| ${r.name} | — | — | not checked: ${r.skipped} |`
        : r.error
        ? `| ${r.name} | — | — | unreachable: ${r.error} |`
        : `| ${r.name} | ${r.advertised.join(', ') || '—'} | ${r.keyAlgs.join(', ') || '—'} | ${r.postQuantum.join(', ') || 'none'} |`,
    );
  }
  const found = results.filter((r) => r.postQuantum.length > 0);
  if (found.length > 0) {
    lines.push('', 'Post-quantum algorithms are now published. Extend the allowlist of each provider below, after checking that every runtime LumiBase ships on can verify the algorithm (`apps/cms/src/modules/external-auth/pq-support.ts`):', '');
    for (const r of found) lines.push(`- **${r.name}** → ${r.postQuantum.join(', ')} — allowlist: \`${r.allowlist}\``);
  }
  return `${lines.join('\n')}\n`;
}

export function loadProviders() {
  return JSON.parse(readFileSync(new URL('./pq-jwt-providers.json', import.meta.url), 'utf8')).providers;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const flags = new Set(process.argv.slice(2));
  const results = await checkProviders(loadProviders());
  process.stdout.write(flags.has('--json') ? `${JSON.stringify(results, null, 2)}\n` : renderMarkdown(results));
  if (flags.has('--fail-on-pq') && results.some((r) => r.postQuantum.length > 0)) process.exit(3);
}

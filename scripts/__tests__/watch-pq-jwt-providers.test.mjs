import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  analyseProvider,
  checkProviders,
  loadProviders,
  renderMarkdown,
} from '../security/watch-pq-jwt-providers.mjs';

const json = (body) => ({ ok: true, status: 200, json: async () => body });
const fakeFetch = (routes) => async (url) => {
  if (!(url in routes)) return { ok: false, status: 404, json: async () => ({}) };
  if (routes[url] instanceof Error) throw routes[url];
  return json(routes[url]);
};

test('a classical provider reports no post-quantum algorithm', () => {
  const r = analyseProvider(
    { id_token_signing_alg_values_supported: ['RS256', 'ES256'] },
    { keys: [{ kty: 'RSA', alg: 'RS256' }, { kty: 'EC' }] },
  );
  assert.deepEqual(r.advertised, ['RS256', 'ES256']);
  assert.deepEqual(r.keyAlgs, ['RS256', '(EC)']);
  assert.deepEqual(r.postQuantum, []);
});

test('ML-DSA is detected in the discovery document, a key alg, or an AKP key', () => {
  assert.deepEqual(analyseProvider({ id_token_signing_alg_values_supported: ['RS256', 'ML-DSA-65'] }, { keys: [] }).postQuantum, ['ML-DSA-65']);
  assert.deepEqual(analyseProvider(null, { keys: [{ kty: 'AKP', alg: 'ML-DSA-87' }] }).postQuantum, ['ML-DSA-87']);
  assert.deepEqual(analyseProvider(null, { keys: [{ kty: 'AKP' }] }).postQuantum, ['AKP']);
  assert.deepEqual(analyseProvider({ id_token_signing_alg_values_supported: ['SLH-DSA-SHA2-128s'] }, null).postQuantum, ['SLH-DSA-SHA2-128s']);
  // Malformed documents are tolerated, never reported as post-quantum.
  assert.deepEqual(analyseProvider({ id_token_signing_alg_values_supported: 'ML-DSA-65' }, { keys: 'x' }).postQuantum, []);
});

test('checkProviders follows jwks_uri, survives an outage and skips an unset tenant endpoint', async () => {
  const providers = [
    { id: 'a', name: 'A', discoveryUrl: 'https://a.example/.well-known/openid-configuration', allowlist: 'a.ts' },
    { id: 'b', name: 'B', discoveryUrl: 'https://b.example/.well-known/openid-configuration', allowlist: 'b.ts' },
    { id: 'c', name: 'C', jwksUriEnv: 'PQ_WATCH_TEST_UNSET_VARIABLE', allowlist: 'c.ts' },
    { id: 'd', name: 'D', discoveryUrl: 'https://d.example/.well-known/openid-configuration', allowlist: 'd.ts' },
  ];
  const results = await checkProviders(
    providers,
    fakeFetch({
      'https://a.example/.well-known/openid-configuration': {
        jwks_uri: 'https://a.example/jwks',
        id_token_signing_alg_values_supported: ['RS256', 'ML-DSA-65'],
      },
      'https://a.example/jwks': { keys: [{ kty: 'RSA', alg: 'RS256' }, { kty: 'AKP', alg: 'ML-DSA-65' }] },
      'https://b.example/.well-known/openid-configuration': new Error('fetch failed'),
      // A discovery document must not redirect the JWKS fetch to plain http.
      'https://d.example/.well-known/openid-configuration': { jwks_uri: 'http://d.example/jwks' },
    }),
  );
  assert.deepEqual(results.map((r) => r.postQuantum), [['ML-DSA-65'], [], [], []]);
  assert.equal(results[1].error, 'fetch failed');
  assert.match(results[2].skipped, /PQ_WATCH_TEST_UNSET_VARIABLE is not set/);
  assert.equal(results[3].error, 'no https jwks_uri');

  const md = renderMarkdown(results);
  assert.match(md, /\| A \| RS256, ML-DSA-65 \| RS256, ML-DSA-65 \| ML-DSA-65 \|/);
  assert.match(md, /unreachable: fetch failed/);
  assert.match(md, /\*\*A\*\* → ML-DSA-65 — allowlist: `a.ts`/);
  assert.doesNotMatch(renderMarkdown(results.slice(1)), /Extend the allowlist/);
});

test('every listed provider names the allowlist to extend and an https endpoint', () => {
  const providers = loadProviders();
  assert.ok(providers.length >= 3);
  for (const p of providers) {
    assert.ok(p.id && p.name && p.allowlist, JSON.stringify(p));
    const url = p.discoveryUrl ?? p.jwksUri;
    assert.ok(p.jwksUriEnv || (typeof url === 'string' && url.startsWith('https://')), p.id);
  }
  assert.equal(new Set(providers.map((p) => p.id)).size, providers.length);
});

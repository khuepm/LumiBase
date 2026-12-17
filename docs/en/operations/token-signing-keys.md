---
version: 4
lastUpdated: 2026-12-17T04:55:08.284Z
sourceLang: en
contentHash: a9ad35d1cf787993
codeVerified: 2026-12-17T04:55:08.284Z
codeVerifiedHash: a9ad35d1cf787993
codeVerifiedClaims: 8
---

# Token signing keys

By default a session token is signed with HS256 over `JWT_SECRET`. Only a holder of that secret can verify it, and whoever can verify it can also forge it. To let another service verify LumiBase sessions, sign them with an asymmetric key instead: LumiBase keeps the private half and publishes the public half at `/.well-known/jwks.json`.

This is opt-in. Without the variables below nothing changes, and the endpoint answers `404`.

## What it covers

- **Covered:** the access tokens of the `studio` and `frontend` realms, from every sign-in path (password, second factor, passkey, social sign-in, members portal, frontend email code and magic link), from `/api/v1/auth/refresh`, and when a session is upgraded after its first second factor. Claims added by an `authHooks.beforeTokenIssue` hook are signed with the rest of the token.
- **Not covered:** single-purpose tokens (email links, MFA challenge, email codes, uploads, realtime tickets, previews). Only LumiBase reads them, so they stay HS256 and `JWT_SECRET` is still required.

## Variables

| Variable | Meaning |
|----------|---------|
| `TOKEN_SIGNING_KEY_<id>` | An EC P-256 key as a JWK JSON string. `<id>` becomes the `kid`. A key that only verifies may leave out the private `d` |
| `TOKEN_SIGNING_KEY_<id>_FILE` | Read that key from a file instead (Docker secrets). The direct variable wins |
| `TOKEN_SIGNING_ACTIVE_KEY_ID` | Which key signs. Unset: none does, and configured keys are only published |
| `SESSION_TOKEN_HS256` | `accept` (default): HS256 session tokens still verify. `reject`: only ES256 sessions verify. `reject` needs an active key |
| `LUMIBASE_PUBLIC_URL` | Its origin becomes the `iss` claim. Set it: without it the tokens carry no `iss` |

Generate a key and store it as a secret. Never commit it or print it in a log:

```bash
node -e "const {privateKey}=require('node:crypto').generateKeyPairSync('ec',{namedCurve:'P-256'});process.stdout.write(JSON.stringify(privateKey.export({format:'jwk'})))"
```

On Cloudflare, use `wrangler secret put TOKEN_SIGNING_KEY_k1`. On Docker Compose, the production file passes a fixed list of variables, so add yours to the `cms` service in an override file.

With `NODE_ENV=production`, the Node server refuses to start when a key is malformed, when its halves do not match, or when the active id has no private key. Workers has no startup check: there, an unusable active key makes sign-in and refresh answer `500 AUTH_NOT_CONFIGURED`. LumiBase never falls back to HS256 in that case.

## Turn it on

1. Set `TOKEN_SIGNING_KEY_k1` and `LUMIBASE_PUBLIC_URL`, then deploy. The key is published but signs nothing yet.
2. Wait until every node runs the new configuration and five minutes have passed (the cache lifetime of the key set).
3. Set `TOKEN_SIGNING_ACTIVE_KEY_ID=k1` and deploy.

Nobody is signed out: HS256 sessions issued earlier stay valid until they expire.

4. Close the migration window: once the longest session TTL has passed since step 3, set `SESSION_TOKEN_HS256=reject` and deploy.

Until step 4, anyone holding `JWT_SECRET` can still mint a valid session, because HS256 sessions keep verifying. `JWT_SECRET` stays on the server for single-purpose tokens, so do not skip this step. Changing `JWT_SECRET` ends earlier HS256 sessions but does not close the window, and it also invalidates pending email links.

To turn it off, first set `SESSION_TOKEN_HS256=accept`, then unset `TOKEN_SIGNING_ACTIVE_KEY_ID` but keep the key until its tokens have expired.

## Rotate

| Step | Configuration | Effect |
|------|---------------|--------|
| 1. Publish | Add `TOKEN_SIGNING_KEY_k2`, keep `k1` active | Every verifier learns `k2` |
| 2. Switch | `TOKEN_SIGNING_ACTIVE_KEY_ID=k2`, after the same wait as above | New tokens use `k2`; `k1` tokens still verify |
| 3. Retire | Optionally reduce `TOKEN_SIGNING_KEY_k1` to its public part | `k1` can no longer sign |
| 4. Remove | Delete `TOKEN_SIGNING_KEY_k1` | `k1` tokens are rejected |

Wait at least the longest access-token lifetime between steps 2 and 4: `12h` by default (`STUDIO_SESSION_TTL`; frontend tokens live `15m`, `FRONTEND_SESSION_TTL`). For 30 days after an upgrade from v2.5 or earlier, frontend tokens issued under the old `30d` default may still be in use, so wait that long, or accept that they are rejected and their holders renew through the refresh token. Never reuse an id for a different key.

## A key leaked

Anyone with the private key can create a session for any user on any site. Skip the waiting: in one deploy, add a new key, make it active and **delete** the leaked one. Its access tokens are rejected as soon as each node restarts; clients get a new one from their refresh token, which does not depend on this key. Other services may accept the old key until their cached key set expires.

## Verifying in another service

Pin the algorithm, the issuer and the audience. With `jose`:

```ts
import { createRemoteJWKSet, jwtVerify } from 'jose';

const jwks = createRemoteJWKSet(new URL('https://cms.example.com/.well-known/jwks.json'));

const { payload } = await jwtVerify(token, jwks, {
  algorithms: ['ES256'],
  issuer: 'https://cms.example.com',
  audience: 'frontend',
});
if (payload.siteId !== EXPECTED_SITE_ID) throw new Error('Token is for another site');
```

> **Always check `siteId`.** The keys belong to the deployment, not to a site. On a multi-site deployment, a valid signature only proves that *some* site there issued the token.

> **Verifying offline does not see revocation.** LumiBase rejects a token as soon as its session is revoked, the password changes or the user is suspended. A service that only checks the signature accepts it until `exp`, which for a frontend token is `15m` by default (`FRONTEND_SESSION_TTL`, `60` seconds to `30d`); the refresh token renews it. Tokens issued before an upgrade from v2.5 or earlier keep the `30d` lifetime they were signed with.

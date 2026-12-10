---
title: Cryptography inventory and post-quantum readiness
sourceLang: en
version: 1
lastUpdated: 2026-12-10T16:31:34.501Z
contentHash: cc306b4a3b6976f0
codeVerified: 2026-12-10T16:31:34.501Z
codeVerifiedHash: cc306b4a3b6976f0
codeVerifiedClaims: 36
---

# Cryptography inventory and post-quantum readiness

> Where LumiBase uses cryptography, what a quantum computer changes for each use, and what is enforced today. Three things are enforced or available now: a 256-bit key-encryption key, checked password-hashing settings and TLS on internal hops; hybrid signatures for extensions and release flags; and a watch on the OIDC/JWT providers.

## What a quantum computer changes

- **Symmetric keys and hashes lose half their strength** (Grover's algorithm). AES-256 and SHA-256 stay safe; AES-128 drops to about 64 bits. The remedy is key size, and it is cheap: use 256-bit keys.
- **RSA and elliptic-curve signatures and key exchange break entirely** (Shor's algorithm). The remedy is a post-quantum algorithm. LumiBase uses ML-DSA-65 (FIPS 204) for signatures, combined with the classical algorithm so that a flaw in either one alone is not enough.
- **Timing differs by use.** Encrypted data captured today can be decrypted later, so confidentiality has to be fixed first. A signature only has to hold until it is checked, so signatures can move when both sides support the new algorithm, but long-lived signing keys (extensions, release flags) should move early because a forged signature there runs code.

## Inventory

| Use | Algorithm | Where | Quantum exposure | Status |
|---|---|---|---|---|
| Field, secret and TOTP-seed encryption (key-encryption key) | AES-GCM, key from `ENCRYPTION_KEY` | `apps/cms/src/services/crypto-service.ts` | Halved key strength | **Enforced:** the active key must be 256-bit |
| Password hashing | scrypt (Node/Docker default), PBKDF2-SHA256 (Workers default) | `apps/cms/src/services/auth/password.ts` | None beyond halved strength | **Enforced:** scheme and cost are validated at start |
| Session and internal tokens | HS256 with `JWT_SECRET` | `apps/cms/src/middleware/auth.ts` | Halved key strength | `lumibase doctor --security` requires 32+ characters |
| CMS to database, Redis, object storage, search, image proxy | TLS | `apps/cms/src/config/production.ts` | Recorded traffic can be decrypted later | **Enforced on request:** `LUMIBASE_INTERNAL_TLS` |
| Extension bundle signatures | Ed25519, or Ed25519 + ML-DSA-65 | `packages/contracts/src/extensions/signature.ts` | Forgery once Ed25519 breaks | **Hybrid available** |
| Release-flag manifests | Ed25519, or Ed25519 + ML-DSA-65 | `apps/cms/src/modules/release-flags/manifest.ts` | Forgery once Ed25519 breaks | **Hybrid available** |
| External JWT issuers (your IdP) | `RS*`, `ES*`, `ML-DSA-*` | `packages/contracts/src/schemas/external-issuer.ts` | Forgery once RSA/ECDSA break | ML-DSA accepted where the runtime can verify it |
| Social sign-in ID tokens (Google, Apple) | RS256, ES256 | `apps/cms/src/modules/social-auth/providers.ts` | Forgery once RSA/ECDSA break | **Watched:** the provider decides |
| Cloudflare Access assertion | RS256 | `apps/cms/src/middleware/auth.ts` | Forgery once RSA breaks | **Watched:** the provider decides |
| ActivityPub HTTP signatures | RSA-SHA256 | `apps/cms/src/modules/activitypub/http-signature.ts` | Forgery once RSA breaks | Fixed by the protocol |
| Web Push (VAPID) | ES256, ECDH P-256 | `apps/cms/src/modules/notifications/web-push.ts` | Forgery and decryption once ECC breaks | Fixed by the protocol |

TLS between visitors and LumiBase is terminated by your edge (Cloudflare, a load balancer or a reverse proxy), not by the CMS. Whether that hop uses a post-quantum key exchange is a setting of that product.

## Enforced configuration

These checks run in `validateProductionConfig` when `NODE_ENV` or `LUMIBASE_ENV` is `production` on Node/Docker. The Docker entrypoint applies the key check before it migrates, and `lumibase doctor --security` reports all of them, also for Cloudflare Workers projects.

### The active encryption key is 256-bit

The key that new data is encrypted under must decode to 32 bytes. The active key is the one named by `ENCRYPTION_ACTIVE_KEY_ID`; without that variable it is the only configured key, or `ENCRYPTION_KEY` (key id `v0`) when there are several. A 128 or 192-bit key is still accepted as a retired key, so old data stays readable, and the CMS logs a warning for it at start.

Every `create-lumibase` template, the Helm chart and the one-click templates already generate a 256-bit key. If a deployment was given a shorter one, do not replace it in place, because the data encrypted under it would become unreadable. Rotate instead:

```bash
openssl rand -base64 32
```

1. Set the output as `ENCRYPTION_KEY_v1` and set `ENCRYPTION_ACTIVE_KEY_ID=v1`. Keep `ENCRYPTION_KEY` unchanged.
2. Restart. New data is encrypted under `v1`; old data is still read with the old key.
3. Keep the old key configured for as long as any data references it. Item fields can be re-wrapped under the new key; TOTP two-factor seeds cannot, so read [Encryption keys](../operations/encryption-keys.md) before you remove a key.

| Finding in `lumibase doctor --security` | Meaning |
|---|---|
| `encryption-key-short` | The active key is 128 or 192-bit. Critical in production on Node/Docker. |
| `encryption-key-retired-short` | A retired key is shorter than 256-bit. Remove it once nothing references it. |

### Password hashing settings are validated

`PASSWORD_HASH_SCHEME` must be `scrypt` or `pbkdf2`, and `PASSWORD_PBKDF2_ITERATIONS` must be an integer from 100000 to 2000000. Before this check a typo such as `argon2` did not fail: the hasher fell back to the default and the operator believed another policy was in force. Leaving both unset is the recommended configuration: scrypt on Node/Docker, PBKDF2 on Cloudflare Workers.

| Finding | Meaning |
|---|---|
| `password-hash-scheme-invalid` | The scheme is not `scrypt` or `pbkdf2`. |
| `password-pbkdf2-iterations-invalid` | The iteration count is out of range or not an integer. |
| `password-hash-not-memory-hard` | `pbkdf2` was chosen on Node/Docker, where scrypt is available. |

### TLS on internal hops

`DATABASE_URL` has always needed `sslmode=require` or stricter in production. `LUMIBASE_INTERNAL_TLS` extends the same idea to the other hops:

| Hop | Variable | Counts as TLS |
|---|---|---|
| System database role | `DATABASE_SYSTEM_URL` | `sslmode=require`, `verify-ca` or `verify-full` |
| Redis | `REDIS_URL` | `rediss://` |
| Object storage | `S3_ENDPOINT` | `https://` |
| Search | `MEILISEARCH_HOST` | `https://` |
| Image proxy | `IMGPROXY_URL` | `https://` |

| `LUMIBASE_INTERNAL_TLS` | Behaviour |
|---|---|
| `warn` (default) | The CMS starts and logs one warning per hop without TLS. |
| `enforce` | The CMS refuses to start while any hop has no TLS. |
| `off` | No check. Use it when you accept a private network. |

A hop that is not configured, or that points at `localhost`, `127.0.0.1` or `::1`, is never reported. `DATABASE_SSL_MODE=disable` also covers `DATABASE_SYSTEM_URL`.

The default is `warn`, not `enforce`, because the bundled Docker Compose and Helm stacks run these services inside one private network without TLS. Set `enforce` when the services are managed or reachable across hosts. The doctor findings are `internal-tls-plaintext`, `internal-tls-not-enforced` and `internal-tls-invalid`.

## Hybrid signatures

The algorithm `ed25519+ml-dsa-65` signs with Ed25519 **and** ML-DSA-65. A signature verifies only when both parts verify, so it stays unforgeable while either algorithm holds.

- **Public key:** one string with two `PUBLIC KEY` PEM blocks, Ed25519 and ML-DSA-65, in either order.
- **Signature:** base64 of the 64-byte Ed25519 signature followed by the 3309-byte ML-DSA-65 signature.
- **Message:** both parts sign a fixed prefix followed by the message, so the Ed25519 part cannot be cut out and presented as a plain `ed25519` signature.
- **No downgrade:** a key that carries an ML-DSA block accepts hybrid signatures only. A plain Ed25519 signature under that key is refused (`hybrid-required` for a bundle, `BAD_SIGNATURE` for a manifest).

A CMS older than this feature cannot read a hybrid key or signature. Publish a hybrid key under a **new key id**, next to the Ed25519 key, and switch the signer only when the instances that verify have upgraded. Replacing an Ed25519 key with a hybrid one under the same id withdraws everything the old key signed.

### Extensions

```bash
lumibase-ext keygen --key-id acme-2027 --hybrid
lumibase-ext sign --bundle ./dist/index.mjs --key ./keys/acme-2027.key.pem --key-id acme-2027
lumibase-ext verify --bundle ./dist/index.mjs --pub ./keys/acme-2027.pub.pem
```

`sign` picks the algorithm from the key: a hybrid key writes `"signatureAlg": "ed25519+ml-dsa-65"` in the sidecar. Register the two-block public key in `MARKETPLACE_PUBLIC_KEYS` or the publisher-keys table exactly like an Ed25519 key, and pass `signatureAlg` unchanged when you publish or install.

### Release flags

```bash
node scripts/release-flags/manifest.mjs keygen --out ./keys --key-id lumibase-release-v2 --hybrid
node scripts/release-flags/manifest.mjs sign --key ./keys/lumibase-release-v2.private.pem --key-id lumibase-release-v2 --flags content-environments=on
```

The envelope gains `"alg": "ed25519+ml-dsa-65"`. The script uses ML-DSA from Node's own crypto module, so hybrid keys need Node 24.7 or newer; the release workflow already runs Node 24. See [Release flags](../features/release-flags.md) for the channel runbook.

## OIDC / JWT providers

A JWT verifier accepts only the algorithms it lists, so nothing switches to a post-quantum algorithm by itself.

- **External issuers you configure** accept `ML-DSA-44`, `ML-DSA-65` and `ML-DSA-87` in `algorithms` today. The CMS stores such a list only when its runtime can verify the algorithm (Node 24.7 or newer); otherwise it answers `422 ALGORITHM_UNSUPPORTED_ON_RUNTIME` instead of saving a configuration that would reject every token. List the new algorithm next to the old one, for example `["RS256", "ML-DSA-65"]`, while your IdP rotates its keys, then remove the old one.
- **Providers with a hard-coded list** (Google and Apple sign-in, Cloudflare Access) sign with RS256 or ES256 only. The workflow `.github/workflows/pq-jwt-watch.yml` reads their discovery documents and key sets twice a month and opens an issue when one of them publishes a post-quantum algorithm.

```bash
node scripts/security/watch-pq-jwt-providers.mjs
```

When the watch reports a provider:

1. Confirm in the provider's documentation that ID tokens are signed with the new algorithm, not only that a key was published.
2. Check that every runtime LumiBase ships on verifies it (`apps/cms/src/modules/external-auth/pq-support.ts` holds the probe).
3. Add the algorithm to the allowlist the report names, keeping the classical one until the provider retires it.
4. Add the provider's new endpoints to `scripts/security/pq-jwt-providers.json` if they changed.

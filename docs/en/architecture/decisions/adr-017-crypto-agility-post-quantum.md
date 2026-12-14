---
version: 4
lastUpdated: 2026-12-12T16:15:37.908Z
sourceLang: en
contentHash: ec858d98b503e3c9
codeVerified: 2026-12-13T05:53:28.408Z
codeVerifiedHash: ec858d98b503e3c9
codeVerifiedClaims: 36
---

# ADR-017: Crypto-agility and post-quantum readiness

**Date:** 2026-12-10  
**Status:** Accepted

## Context

A cryptographically relevant quantum computer breaks the public-key algorithms
in use today (RSA, ECDSA, ECDH, Ed25519) with Shor's algorithm. Symmetric
ciphers and hashes are only weakened by Grover's algorithm: a 256-bit key keeps
about 128 bits of security, a 128-bit key about 64. NIST published the first
post-quantum standards in August 2024 — FIPS 203 (ML-KEM, key encapsulation),
FIPS 204 (ML-DSA, signatures) and FIPS 205 (SLH-DSA, hash-based signatures) —
and its draft transition guidance (NIST IR 8547) proposes deprecating RSA and
elliptic-curve algorithms after 2030 and disallowing them after 2035.

Two threats follow, with different deadlines:

- **Harvest now, decrypt later.** Traffic or ciphertext protected by a
  classical key exchange can be recorded today and decrypted once a quantum
  computer exists. This matters now for anything that must stay confidential
  for years.
- **Signature forgery.** Only possible once such a computer exists, but a trust
  root that lives for years (an extension publisher key) needs a migration path
  before that day, not after.

What LumiBase uses today:

| Use | Algorithm | Where | Quantum exposure |
| --- | --- | --- | --- |
| Field and secret encryption at rest | AES-GCM; per-record DEK is 256-bit, wrapped by a symmetric KEK | `apps/cms/src/services/crypto-service.ts`, `apps/cms/src/services/crypto/envelope-encryption.ts`, `apps/cms/src/services/crypto/sealed-secret.ts` | Low with a 256-bit KEK. `validateProductionConfig` (`apps/cms/src/config/production.ts`) also accepts 128- and 192-bit keys |
| Session and single-purpose tokens | HS256 over `JWT_SECRET` | `apps/cms/src/services/auth/session-token.ts` | Low (symmetric) |
| Session tokens, when a signing key is configured | ES256 (see the [amendment](#amendment-2026-12-12-asymmetric-session-tokens)) | `apps/cms/src/services/auth/session-token.ts` | **Broken by Shor**; opt-in, short-lived |
| Webhook and request signatures | HMAC-SHA256 | `apps/cms/src/modules/commerce/signature.ts`, `apps/cms/src/modules/chat-agent/signatures.ts` | Low (symmetric) |
| Password hashing | scrypt on Node, PBKDF2-SHA256 on Workers | `apps/cms/src/services/auth/password.ts` | Low; the limit is offline guessing, not quantum |
| Extension bundle signatures | Ed25519, detached, plus SHA-256 of the bundle | `packages/contracts/src/extensions/signature.ts` | **Broken by Shor** |
| Release-flag manifests | Ed25519 | `apps/cms/src/modules/release-flags/manifest.ts` | **Broken by Shor** |
| External issuer JWTs | RS256/384/512, ES256/384/512 | `EXTERNAL_JWT_ALGORITHMS` in `packages/contracts/src/schemas/external-issuer.ts` | **Broken by Shor**; set by the issuer |
| Web push | ECDH P-256 + HKDF (RFC 8291) | `apps/cms/src/modules/notifications/web-push.ts` | **Broken by Shor**; set by the browser push services |
| Transport (TLS) | Whatever the edge, proxy and database connection negotiate | Outside the code base | Harvest-now-decrypt-later applies here |

When this ADR was written no post-quantum algorithm was implemented anywhere
in the repository; item 3 of the decision has since added the first one for
extension bundles (see [Follow-up work](#follow-up-work)).

Some of the agility this needs already exists:

- Ciphertext carries a key version: `formatEnvelope` / `parseEnvelope` in
  `apps/cms/src/services/crypto/envelope-codec.ts` write `{keyId}:{body}`, and
  `rewrapBatch` (`apps/cms/src/services/rewrap-worker.ts`) re-encrypts rows
  under a new key.
- Bundle signatures carry an algorithm: `SignatureAlg` and the
  `signature_alg` column. `verifyBundle` refuses anything it does not implement
  with `unsupported-alg` instead of passing it.
- Password hashes carry their scheme and cost, and are re-hashed on login when
  the policy changes.

And some is missing:

- `releaseManifestEnvelopeSchema` has `keyId`, `payload` and `signature`, but no
  algorithm field: the verifier assumes Ed25519.
- `KeyMeta.algo` in `packages/runtime/src/interfaces/keys.ts` is the literal
  `'AES-GCM'`, and the envelope prefix identifies a key, not an algorithm.
- Nothing states a minimum key size, or what a new asymmetric use must do.

## Options

| Option | What it means | Cost |
| --- | --- | --- |
| A. Do nothing until a standard forces it | Keep today's algorithms | None now; a rushed migration of every signed artefact and trust root later, with no way to run old and new side by side |
| B. Replace classical algorithms with post-quantum ones | ML-DSA only for signatures | Trust rests on algorithms with a few years of public analysis; neither runtime exposes them through Web Crypto on every supported version |
| C. Crypto-agility first, hybrid where LumiBase owns both ends | Every artefact names its algorithm; signatures LumiBase issues and verifies move to classical + post-quantum together | Larger signatures and keys; one more dependency until Web Crypto covers both runtimes |

## Decision

Option C. This ADR sets rules; it does not ship an algorithm. Each numbered
item that changes behaviour lands as its own change.

1. **Every ciphertext, signature and password hash names how it was made.**
   Any new format carries an algorithm identifier and a key identifier next to
   the bytes. A verifier or decryptor holds an explicit allowlist and fails
   closed on an identifier it does not implement — the existing
   `unsupported-alg` behaviour in `verifyBundle` is the model. The release-flag
   manifest envelope gains an optional algorithm field that defaults to
   Ed25519, so existing manifests stay valid.

2. **256-bit floor for new symmetric keys.** New `ENCRYPTION_KEY_<id>` keys
   are 256-bit. Production validation moves from accepting 128/192/256-bit keys
   to warning on anything below 256 for an existing key and rejecting it for an
   active one, after a release in which it only warns. Existing data needs no
   format change: rotate to a 256-bit key and run the rewrap worker.

3. **Hybrid signatures where LumiBase controls signer and verifier.** Extension
   bundles and release-flag manifests add a hybrid algorithm: Ed25519 **and**
   ML-DSA-65 over the same bytes, valid only when both verify. An attacker then
   has to break both, so a flaw in the newer algorithm does not make things
   worse than today. Ed25519-only signatures keep verifying; a deployment opts
   into requiring hybrid through policy, the same way
   `LUMIBASE_EXT_SIGNATURE_POLICY` opts into requiring a signature at all.

4. **No new classical-only asymmetric use.** Encryption at rest stays
   symmetric. If a feature ever needs asymmetric key wrapping or key agreement
   that LumiBase defines, it uses a hybrid KEM (X25519 + ML-KEM-768) from the
   start.

5. **Protocols owned by someone else follow their owner.** External issuer
   JWTs, social sign-in, Git provider app tokens and web push use the
   algorithms those parties define. LumiBase does not invent variants. The
   allowlists (`EXTERNAL_JWT_ALGORITHMS`) are the single place to add a
   post-quantum JOSE algorithm once issuers support one.

6. **Transport is a deployment requirement, documented rather than coded.**
   The harvest-now-decrypt-later exposure is in TLS. The deployment guides gain
   a checklist: post-quantum hybrid key exchange on client → edge, edge →
   origin, CMS → PostgreSQL and CMS → Redis, per runtime.

7. **Post-quantum primitives come from an audited library until Web Crypto
   provides them on both runtimes.** The implementation must run unchanged on
   Cloudflare Workers and Node (ADR-002), so no native module. Extension
   bundles use `@noble/post-quantum`, loaded on demand by `verifyBundle` so a
   deployment with no hybrid key never evaluates it.

Unchanged by this ADR: HS256 session tokens (still the default; see the
amendment below), HMAC webhook signatures and
password hashing are symmetric or hash-based and stay as they are.

## Amendment 2026-12-12: asymmetric session tokens

A deployment may sign its session tokens with ES256, so that another service can
verify them from a published key set instead of holding `JWT_SECRET`.

This is a new classical-only signature, which item 4 rules out for formats
LumiBase defines. It is allowed here because:

- **The format is not ours.** The verifiers are third-party JOSE libraries. They
  support ES256; a hybrid or post-quantum algorithm would leave the token
  unverifiable for them, which defeats the purpose (item 5).
- **There is nothing to harvest.** Forging a token needs a quantum computer
  while its key is still trusted. Keys rotate and tokens expire, unlike the
  extension trust root.
- **It can be replaced.** Each token names its `alg` and `kid` (item 1). The
  verifier maps a configured `kid` to one algorithm and refuses the rest, so a
  post-quantum JOSE algorithm can be added next to ES256 and rotated in.

HS256 stays the default, and single-purpose tokens stay HS256.

## Consequences

**Positive**

- Algorithms can be added and retired per artefact without a flag day: old and
  new verify side by side, and the identifier says which is which.
- The extension trust root, the longest-lived asymmetric key LumiBase owns,
  gets a migration path before it is needed.
- Stored data is covered by key rotation that already exists; no new storage
  format.

**Negative**

- An ML-DSA-65 signature is about 3.3 KB and a public key about 2 KB, against
  64 and 32 bytes for Ed25519. For bundles this fits the existing text columns. The manifest envelope's 512-character signature
  limit and the publisher-key storage must grow.
- One more dependency in the verification path of the Worker bundle, counted
  against the bundle budget, until Web Crypto support makes it removable.
- Signing tools (`packages/extension-cli`) and publishers must hold two keys.

**Not solved here**

- Third-party protocols stay classical until their owners move.
- Transport security depends on how each deployment is configured; the code
  cannot enforce it.
- Post-quantum cryptography does not address implementation bugs, leaked keys
  or weak passwords, which remain the more likely way in.

## Follow-up work

Each item is a separate change and goes through the normal feature process.

1. Algorithm field on the release-flag manifest envelope (item 1).
2. 256-bit floor in production validation, warn first (item 2).
3. Hybrid signature algorithm for extension bundles and manifests, including
   the signing CLI (items 3 and 7). **Extension bundles: done** — algorithm
   `ed25519+ml-dsa-65`, encoded by `packages/contracts/src/extensions/hybrid.ts`
   and produced by `lumibase-ext keygen --hybrid` / `sign`. A publisher key
   that carries an ML-DSA-65 half only verifies hybrid signatures, so the
   post-quantum half cannot be stripped; that per-key rule stands in for the
   deployment-wide policy of item 3, which is not built. Release-flag
   manifests: not started.
4. Transport checklist in the deployment guides (item 6).

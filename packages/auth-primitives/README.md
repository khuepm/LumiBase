# @lumibase/auth-primitives

Password hashing and TOTP for your own login code. Works without LumiBase.

Built on Web Crypto, so the same code runs on Node, Cloudflare Workers, Deno
and Bun. One dependency: `@noble/hashes`, used for scrypt where the runtime has
no native implementation.

## Passwords

```ts
import {
  hashPassword,
  passwordNeedsRehash,
  targetPasswordPolicy,
  verifyPassword,
} from '@lumibase/auth-primitives/password';

const policy = targetPasswordPolicy();           // scrypt on Node, PBKDF2 on Workers
const stored = await hashPassword(password, policy);

// On login:
if (!(await verifyPassword(password, stored))) return invalidCredentials();
if (passwordNeedsRehash(stored, policy)) await save(await hashPassword(password, policy));
```

- **Formats.** `scrypt$<N>$<r>$<p>$<saltHex>$<hashHex>` and
  `pbkdf2$<iterations>$<saltHex>$<hashHex>` (PBKDF2-SHA256). The cost is stored
  in the hash, so a hash made on one runtime verifies on another.
- **Policy.** `targetPasswordPolicy(env?)` reads `PASSWORD_HASH_SCHEME`
  (`scrypt` or `pbkdf2`) from the object you pass, or from `process.env`.
  Unset, it picks scrypt (N=2^15, r=8, p=3) on Node and PBKDF2 on Cloudflare
  Workers, where scrypt runs in JavaScript. `PASSWORD_PBKDF2_ITERATIONS` raises
  the PBKDF2 cost on Node (100,000 to 2,000,000); on Workers it stays at
  100,000, the most Workers' Web Crypto accepts.
- **Call `hashPassword` with a policy.** Without a second argument it uses
  PBKDF2 at 100,000 iterations.
- **`verifyPassword`** returns `false` for a malformed hash instead of
  throwing, and compares in constant time.
- **`passwordNeedsRehash`** is true when the stored hash uses another scheme
  than the policy, or a lower cost.

## TOTP

```ts
import {
  buildOtpAuthUri,
  generateRecoveryCode,
  generateTotpSecret,
  verifyTotpCode,
} from '@lumibase/auth-primitives/totp';

const secret = generateTotpSecret();            // 160-bit, base32
const uri = buildOtpAuthUri({ issuer: 'Acme', accountName: user.email, secret }); // render as a QR code

const result = await verifyTotpCode(secret, code, { lastUsedStep: user.lastTotpStep });
if (result.valid) await saveLastTotpStep(user, result.step); // refuses a replay of the same code
```

RFC 6238 with HMAC-SHA1, 6 digits and a 30-second period by default (`digits`,
`period`), accepting one step either side of now (`window`). Pass
`lastUsedStep` and store the returned `step`: a code at or before that step is
refused, so a code cannot be used twice. The comparison is constant-time.

`generateRecoveryCode()` returns a code shaped `XXXXXXXX-XXXXXXXX`, drawn without
modulo bias from an alphabet with no look-alike characters;
`normalizeRecoveryCode(input)` trims, upper-cases and removes spaces before you
compare. `base32Encode` and `base32Decode` are exported too.

Store the TOTP secret encrypted and recovery codes hashed; this package does
neither for you.

## License

Apache-2.0

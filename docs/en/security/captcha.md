---
sourceLang: en
version: 3
lastUpdated: 2026-12-17T06:53:52.540Z
contentHash: 873aedfb606c5667
codeVerified: 2026-12-17T06:53:52.540Z
codeVerifiedHash: 873aedfb606c5667
codeVerifiedClaims: 26
---

# Bot protection (captcha) for end-user sign-up and sign-in

> **Audience:** operators who want a site's end users (the `frontend` realm) to
> pass a captcha before LumiBase creates an account, checks a password or sends
> an email. Staff sign-in to Studio is out of scope and never challenged.

## What it protects

When a site turns captcha on, these public endpoints require a widget token in
the JSON body field `captchaToken`. Each endpoint has its own **action**; a
token rendered for one action is refused by the others.

| Endpoint | Endpoint id = action |
|---|---|
| `POST /api/v1/auth/register` | `register` |
| `POST /api/v1/auth/login` | `login` |
| `POST /api/v1/auth/forgot-password` | `forgot_password` |
| `POST /api/v1/auth/otp/request` (passwordless email code) | `otp_request` |
| `POST /api/v1/auth/magic-link/request` | `magic_link` |
| `POST /api/v1/auth/resend-verification` (sends the verification email again) | `resend_verification` |

LumiBase has no anonymous sign-up endpoint, so there is nothing else to cover.
Token-consuming endpoints (`verify-email`, `reset-password`, `otp/verify`,
`magic-link/verify`) and the second-factor steps are not challenged: they
already need a secret the visitor received by email or holds on a device.

The supported provider is **Cloudflare Turnstile**. It is an HTTPS API, so the
same verifier runs on Cloudflare Workers and in Docker.

## Configure a site

1. In the Cloudflare dashboard, create a Turnstile widget for the frontend's
   hostnames. Note its **site key** (public) and **secret key**.
2. Give the deployment the secret as an environment variable or Worker secret
   named `LUMIBASE_CAPTCHA_SECRET`, or `LUMIBASE_CAPTCHA_SECRET_<NAME>` when
   sites need different widgets:
   - Docker: set `LUMIBASE_CAPTCHA_SECRET` in `docker/.env` (see
     `docker/.env.example`); `docker/docker-compose.yml` passes it to the CMS.
     A `LUMIBASE_CAPTCHA_SECRET_<NAME>` variable must be added to the CMS
     service's `environment` list the same way.
   - Workers: `wrangler secret put LUMIBASE_CAPTCHA_SECRET`.
   - Bind each named secret to its sites (see [Secrets and sites](#secrets-and-sites)):
     `LUMIBASE_CAPTCHA_SECRET_<NAME>_SITES=site_a,site_b`.
3. In Studio, open **Settings → Bot protection** (site admins only), turn
   protection on, paste the site key, and choose the endpoints and the
   failure policy.

The page writes the site setting `auth.captcha`:

```json
{
  "enabled": true,
  "provider": "turnstile",
  "siteKey": "0x4AAAAAAA...",
  "secretRef": "LUMIBASE_CAPTCHA_SECRET",
  "endpoints": ["register", "login", "forgot_password", "otp_request", "magic_link", "resend_verification"],
  "hostnames": ["shop.example.com"],
  "failurePolicy": "fail_open_with_stricter_limits",
  "degradedLimit": { "maxPerWindow": 5, "windowSeconds": 600 }
}
```

- `secretRef` names the variable; the secret itself never enters the settings
  table. Only `LUMIBASE_CAPTCHA_SECRET` and `LUMIBASE_CAPTCHA_SECRET_<NAME>`
  are accepted, because the value is sent to the provider: a site admin cannot
  point it at another secret of the instance, and only a secret bound to the
  site can be used (see below).
- `endpoints` defaults to all six. `hostnames` is optional; when set, a token
  solved on another hostname is refused.
- The value is validated when written (`settings-write-guard.ts`) and again
  when read, where an invalid value reads as off.

The same value can be written with `POST /api/v1/settings` (`key:
"auth.captcha"`). It holds no secret, so a settings export carries it safely.

### Secrets and sites

The operator decides which site may use which secret, so on a multi-tenant
instance one site cannot verify against (or spend) another tenant's widget by
naming its variable:

| Secret | Usable by |
|---|---|
| `LUMIBASE_CAPTCHA_SECRET` (unnamed) | Every site, unless `LUMIBASE_CAPTCHA_SECRET_SITES` lists site ids; then only those. |
| `LUMIBASE_CAPTCHA_SECRET_<NAME>` | Only the site ids listed (comma-separated) in `LUMIBASE_CAPTCHA_SECRET_<NAME>_SITES`. Without that list, no site. |

An empty list counts as no list, and a name ending in `_SITES` is never a
secret. The binding is checked when the setting is written (the settings API,
the AI and MCP config tools, config import and backup restore refuse it with
`400 SETTING_INVALID` and one message that never names the variable) and again
on every verification: for a site that is not bound, the secret is treated as
missing (an outage for that site alone, see below) and nothing is sent to the
provider.

## Frontend integration

A sign-up or sign-in page reads the configuration from the public endpoint it
already calls for the password rules:

```http
GET /api/v1/auth/password-policy
X-Lumi-Site: <site>
```

```json
{
  "data": {
    "minLength": 12,
    "captcha": {
      "provider": "turnstile",
      "siteKey": "0x4AAAAAAA...",
      "actions": { "register": "register", "login": "login" }
    }
  }
}
```

`captcha` is `null` when the site has no captcha, and always `null` for
`?realm=studio`. Only the endpoints listed in `actions` need a token. Render the
Turnstile widget with `siteKey` and that action, then send the token:

```ts
import { createLumiClient, getPasswordPolicy, login } from "@lumibase/sdk";

const lumi = createLumiClient({ url, siteId, token: "" });
const { captcha } = await lumi.request(getPasswordPolicy());
// render Turnstile with captcha.siteKey and captcha.actions.login → token
await lumi.request(login({ email, password, captchaToken: token }));
```

`register` takes `captchaToken` the same way,
`forgotPassword(email, realm, { captchaToken })` as a third argument and
`resendVerification(email, { captchaToken })` as a second one. A token is single use: render a new one
(`turnstile.reset()`) before retrying a refused request.

## How a token is checked

The CMS reaches the verifier through the runtime (`c.get('runtime').captcha`,
a `CaptchaVerifier`), never through a Cloudflare binding. Both runtime factories
wire the Turnstile implementation (`packages/runtime/src/adapters/captcha/`):

- The token is sent to Turnstile's `siteverify` over HTTPS with the secret and
  `remoteip`, the client IP the CMS trusts (`extractClientIp`: the edge's
  `CF-Connecting-IP` on Workers, the socket peer or `X-Forwarded-For` behind
  `LUMIBASE_TRUSTED_PROXIES` on Docker). An unknown IP is left out.
- **Single use:** the token's SHA-256 is claimed in the runtime cache for its
  300-second lifetime before `siteverify` is called, so a replay is refused
  without a network call. Turnstile also refuses a reused token; its answer
  stays authoritative when the cache is down.
- **Idempotency:** each verification carries an `idempotency_key`. A network
  error or a 5xx is retried once with the same key.
- **Action and hostname:** the answer must name the endpoint's action and, when
  `hostnames` is set, one of those hostnames.
- Each attempt times out after 3 seconds.

## Answers

The gate runs before any account is read, so its answer never depends on the
email. Behind it each endpoint keeps its own uniform answer (the same `202` for
known and unknown addresses, the same `401` for a wrong password and an unknown
account).

| Status | `code` | When |
|---|---|---|
| `403` | `CAPTCHA_REQUIRED` | No token, and the provider is up. |
| `403` | `CAPTCHA_INVALID` | The token was refused; `reason` is `invalid`, `expired_or_duplicate`, `action_mismatch` or `hostname_mismatch`. |
| `503` | `CAPTCHA_UNAVAILABLE` | The provider cannot answer and the policy is `fail_closed` (`retry-after` set). |
| `429` | `RATE_LIMITED` | The provider cannot answer and the stricter limit is spent. |

## When the provider cannot answer

A timeout, a network error, a 5xx, the provider's `internal-error`, a missing or
refused secret, and a runtime without a verifier all count as an outage. The
site's `failurePolicy` decides:

- `fail_open_with_stricter_limits` (default): the request goes on, within
  `degradedLimit` requests per IP, per endpoint and per site, then `429`. A
  captcha outage never locks out every sign-in.
- `fail_closed`: `503 CAPTCHA_UNAVAILABLE` until the provider answers again.

A request without a token is refused with `CAPTCHA_REQUIRED` only while the
provider is up: during an outage the widget cannot produce a token either, so
the failure policy applies instead. The CMS remembers the provider's state for
60 seconds per site, the shortest TTL Workers KV keeps (a failed verification
marks it down; otherwise one cheap probe), so
a stream of token-less requests costs at most one probe per window. If the
`auth.captcha` setting itself cannot be read, the stricter default limit
applies.

Each outage is logged as `[captcha] provider unavailable` with the site, the
endpoint and the reason, never the token or the secret.

## Staff sign-in, Studio and the desktop and mobile apps

Staff sign-in is out of scope. Studio and the native desktop and mobile shell
sign in with `realm: "studio"` and send no token; such a request is not
challenged and never calls the provider, whatever the failure policy.

Naming the staff realm is no way around the captcha for an end user: on a site
without its own identity pool, `realm: "studio"` reaches the same accounts, so
a token-less staff-realm sign-in is answered exactly like a wrong password, and
counted as a failed attempt, unless the account turns out to be staff of this
site. That covers an end user (a `frontend` token), an account that is not a
member of the site and an account that is not active: a correct password is
never confirmed to a request that skipped the captcha. With a valid token that
end user signs in as before.
`forgot-password` is challenged whatever the realm: Studio does not call it.

## Combining with auth hooks

Disposable-email blocking and per-domain sign-up limits belong in the
`beforeSignUp` auth hook (see
[Platform extension points → Auth hooks](../architecture/platform-extension-points.md#auth-hooks)),
not in the captcha. On `POST /auth/register` the captcha runs first, so the
hook only sees requests that passed it (or were admitted under the failure
policy), and a hook denial is answered as before (`403 SIGN_UP_DENIED` with the
hook's `reason`). Combine them like this:

- Captcha: is a human in front of the form?
- `beforeSignUp`: is this address acceptable (disposable domains, per-domain
  quotas, allowlists)?
- Per-IP brakes and the login guard keep counting either way.

## Testing

No test calls Turnstile. `@lumibase/runtime` exports `NoopCaptchaVerifier`
(passes everything) and `StaticCaptchaVerifier` (answers from a table), and
the Turnstile class takes an injected `fetch`. Cloudflare also publishes test
site keys and secrets that always pass or always fail, for trying a frontend
against a real widget.

## Related docs

- [Anti-abuse mechanisms](./anti-abuse.md)
- [User management and auth realms](./user-management.md)
- [Password policy](./password-policy.md)
- [Platform extension points](../architecture/platform-extension-points.md)

# @lumibase/ssrf-guard

SSRF guard for server-side fetches. Use it wherever your server requests a URL
that a user, a tenant or a remote server chose: webhooks, URL imports, OAuth
discovery, link previews, redirects.

Zero dependencies, no Node built-ins: the same code runs on Node, Cloudflare
Workers, Deno and Bun.

```ts
import { guardedFetch, OutboundBlockedError, validateOutboundUrl } from '@lumibase/ssrf-guard';

// Cheap, synchronous check of the URL as written (e.g. when saving a webhook).
const verdict = validateOutboundUrl(input);
if (!verdict.allowed) throw new Error(verdict.reason);

// A drop-in `fetch` that validates the request and every redirect hop.
try {
  const res = await guardedFetch(input, { method: 'POST', body });
} catch (err) {
  if (err instanceof OutboundBlockedError) { /* refused: err.message says why */ }
  throw err;
}
```

## What it refuses

- Anything but `http:` and `https:`, and URLs with embedded credentials.
- `localhost` (with or without a trailing dot) and loopback addresses.
- Private, reserved and link-local IP literals, including IPv6 forms that
  embed an IPv4 address.
- Cloud metadata endpoints of AWS, GCP, Azure, Oracle and Alibaba Cloud, over
  IPv4 and IPv6 (`169.254.169.254`, `fd00:ec2::254`,
  `metadata.google.internal`, …). The operator allowlist never lifts these.
- A redirect to any of the above: `guardedFetch` follows redirects by hand (at
  most `maxRedirects`, default 5), validates each hop, and drops
  `Authorization`, `Cookie` and `Proxy-Authorization` on a cross-origin hop.

## DNS rebinding

A public hostname can resolve to a private address. Catching that needs a DNS
lookup, and closing the gap between the check and the connection needs control
of the connect address. Both are runtime capabilities, so you supply them once
at start as a `PinnedOutboundTransport`:

```ts
import { configureOutboundGuard, outboundGuardMode } from '@lumibase/ssrf-guard';

configureOutboundGuard({
  transport: {
    resolve: (hostname) => lookupAllAddresses(hostname),          // A and AAAA
    fetch: (url, init, addresses) => fetchPinnedTo(url, init, addresses), // never follows a redirect
  },
  // Private destinations the operator allows: hostnames, `*.suffix`, IPs, CIDRs.
  allowPrivateHosts: process.env.OUTBOUND_ALLOW_PRIVATE_HOSTS,
});

outboundGuardMode(); // 'pinned' with a transport, 'literal-only' without
```

Without a transport the guard runs in `literal-only` mode: every check above
still applies to the URL as written, but hostnames are not resolved. That is
the only mode available on Cloudflare Workers, which has no DNS API and no
control of the connect address. To resolve without pinning, pass a `resolve`
function in the options of `resolveAndValidateOutboundUrl` or `guardedFetch`.

An invalid `allowPrivateHosts` entry throws, so a typo fails the start instead
of silently allowing nothing or everything.

## API

| Export | Purpose |
|---|---|
| `validateOutboundUrl(url, options?)` | Synchronous check of the URL as written |
| `resolveAndValidateOutboundUrl(url, options?)` | The same, plus a check of every resolved address |
| `guardedFetch(url, init?, options?)` | `fetch` with every hop validated; throws `OutboundBlockedError` |
| `configureOutboundGuard({ transport, allowPrivateHosts })` | Process-wide transport and allowlist |
| `outboundGuardMode()` | `'pinned'` or `'literal-only'` |
| `parseOutboundAllowlist(raw)` | Parse an allowlist string; throws on an invalid entry |
| `isBlockedOutboundAddress(ip, …)` / `isPrivateOrLoopback(ip)` | Address-level checks |

## License

Apache-2.0

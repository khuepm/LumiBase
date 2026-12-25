import { lookup as dnsLookup } from 'node:dns/promises';
import type { LookupAddress, LookupOptions } from 'node:dns';
import { isIP } from 'node:net';
import { Agent, fetch as undiciFetch, type RequestInit as UndiciRequestInit } from 'undici';
import type { PinnedOutboundTransport } from '../../interfaces/outbound';

/**
 * Node implementation of {@link PinnedOutboundTransport}: undici's own `fetch`
 * (the implementation behind Node's global `fetch`) with a dispatcher whose
 * connector answers DNS with the vetted addresses only. Everything above the
 * socket — request/response parsing, default headers, decoding, timeouts,
 * aborts, TLS — is fetch's; only the connect address is chosen here. The
 * hostname stays on the request, so `Host`, TLS SNI and certificate
 * verification all use the URL's name.
 *
 * Each request gets its own `Agent`, closed once the response is done, so a
 * socket opened to one vetted address can never answer a request pinned to
 * another (a shared pool is keyed by origin, not by address).
 *
 * Node-only (imports `node:*` and `undici`): reached from `serve.ts` through
 * `@lumibase/runtime/docker`, never from the Worker bundle.
 */

/** The timeouts Node's global `fetch` uses (undici's defaults), in ms. */
export const PINNED_FETCH_DEFAULTS = Object.freeze({
  connectTimeout: 10_000,
  headersTimeout: 300_000,
  bodyTimeout: 300_000,
});

export interface NodePinnedTransportOptions {
  /** TCP + TLS handshake limit. Default {@link PINNED_FETCH_DEFAULTS}. */
  connectTimeout?: number;
  /** Limit for the response headers after the request is sent. */
  headersTimeout?: number;
  /** Limit between two body chunks. */
  bodyTimeout?: number;
  /** Trusted CA certificates replacing the default store (tests). */
  ca?: string | Buffer | Array<string | Buffer>;
}

/** Node's global fetch identifies as `node`; undici's package as `undici`. Keep what callers had. */
const DEFAULT_USER_AGENT = 'node';
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

/**
 * Each returned wrapper keeps the undici `Response` it was built from alive.
 * undici registers every response body with a FinalizationRegistry that
 * cancels the stream once the response object is collected; dropped, a GC
 * between this function returning and the caller reading the body turns a 200
 * into `TypeError: Body is unusable`.
 */
const ORIGINALS = new WeakMap<Response, object>();

/** The URL parser's spelling of an IP literal, so `0:0::1` and `::1` compare equal. */
function canonicalIp(address: string, family: number): string {
  try {
    return new URL(`http://${family === 6 ? `[${address}]` : address}/`).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return address.toLowerCase();
  }
}

export function createNodePinnedTransport(options: NodePinnedTransportOptions = {}): PinnedOutboundTransport {
  return {
    resolve: async (hostname) => (await dnsLookup(hostname, { all: true, verbatim: true })).map((r) => r.address),
    fetch: (url, init, addresses) => pinnedFetch(url, init, addresses, options),
  };
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/**
 * One request to `url`, connected only to `addresses` (in order; Node's
 * happy-eyeballs tries the next one when a connect fails). Redirects are
 * returned, never followed.
 */
export async function pinnedFetch(
  url: URL,
  init: RequestInit,
  addresses: string | readonly string[],
  options: NodePinnedTransportOptions = {},
): Promise<Response> {
  const pinned: LookupAddress[] = (typeof addresses === 'string' ? [addresses] : [...addresses])
    .map((address) => ({ address, family: isIP(address) }));
  if (pinned.length === 0 || pinned.some((p) => p.family === 0)) throw new TypeError('Pinned address is not an IP literal.');
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new TypeError('Only http and https are supported.');
  // A literal-IP host is connected to directly (no lookup), so it must itself be pinned.
  const literalHost = url.hostname.replace(/^\[|\]$/g, '');
  const literalFamily = isIP(literalHost);
  if (literalFamily !== 0) {
    const host = canonicalIp(literalHost, literalFamily);
    if (!pinned.some((p) => canonicalIp(p.address, p.family) === host)) {
      throw new TypeError(`URL host ${url.hostname} is not one of the pinned addresses.`);
    }
  }

  const headers = new Headers(init.headers);
  if (!headers.has('user-agent')) headers.set('user-agent', DEFAULT_USER_AGENT);
  // The undici package does not recognise Node's global FormData (another
  // class) and would send "[object FormData]": encode it as the global fetch
  // does, multipart bytes plus a content-type with the boundary.
  let body = init.body;
  if (body instanceof FormData) {
    const encoded = new Response(body);
    if (!headers.has('content-type')) headers.set('content-type', encoded.headers.get('content-type') ?? 'multipart/form-data');
    body = new Uint8Array(await encoded.arrayBuffer());
  }

  const lookup = (_hostname: string, lookupOptions: LookupOptions, callback: LookupCallback): void => {
    const first = pinned[0]!;
    if (lookupOptions?.all) callback(null, pinned);
    else callback(null, first.address, first.family);
  };
  const agent = new Agent({
    connect: {
      lookup,
      timeout: options.connectTimeout ?? PINNED_FETCH_DEFAULTS.connectTimeout,
      ...(options.ca ? { ca: options.ca } : {}),
    },
    headersTimeout: options.headersTimeout ?? PINNED_FETCH_DEFAULTS.headersTimeout,
    bodyTimeout: options.bodyTimeout ?? PINNED_FETCH_DEFAULTS.bodyTimeout,
  });

  let res: Awaited<ReturnType<typeof undiciFetch>>;
  try {
    // The DOM `RequestInit` and undici's describe the same object; their TS
    // types differ only in nominal body/signal/headers classes.
    res = await undiciFetch(url.href, {
      ...(init as unknown as UndiciRequestInit),
      body: body as unknown as UndiciRequestInit['body'],
      headers: headers as unknown as UndiciRequestInit['headers'],
      redirect: 'manual',
      dispatcher: agent,
    });
  } catch (err) {
    void agent.destroy().catch(() => undefined);
    throw err;
  }
  // Graceful: the socket closes once this response's body has been read
  // (or cancelled, or hit bodyTimeout).
  void agent.close().catch(() => undefined);

  // undici hands back any 3-digit status; `new Response()` (here and in every
  // caller that re-wraps one) refuses those outside 200-599.
  if (res.status < 200 || res.status > 599) {
    await res.body?.cancel().catch(() => undefined);
    throw new TypeError('fetch failed', { cause: new Error(`Invalid HTTP status ${res.status}.`) });
  }

  // Re-wrap as the global Response so `instanceof Response` (Hono, callers)
  // holds; the body stream is the same node:stream/web class either way.
  const resBody = NULL_BODY_STATUSES.has(res.status) ? null : (res.body as unknown as ReadableStream<Uint8Array> | null);
  const out = new Response(resBody, {
    status: res.status,
    statusText: res.statusText,
    // Iteration yields each Set-Cookie on its own, so none are merged.
    headers: [...res.headers],
  });
  Object.defineProperty(out, 'url', { value: res.url });
  ORIGINALS.set(out, res);
  return out;
}

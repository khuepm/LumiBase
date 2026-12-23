import { lookup as dnsLookup } from 'node:dns/promises';
import type { LookupAddress, LookupOptions } from 'node:dns';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { Readable, pipeline } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import type { PinnedOutboundTransport } from '../../interfaces/outbound';

/**
 * Node implementation of {@link PinnedOutboundTransport}: `node:http(s)` with a
 * `lookup` that answers with the vetted address only, so the socket goes to
 * exactly the IP the SSRF guard checked. The hostname is left on the request,
 * so `Host`, TLS SNI and certificate verification all use the URL's name.
 *
 * Node-only (imports `node:*`): reached from `serve.ts` through
 * `@lumibase/runtime/docker`, never from the Worker bundle.
 */

/** Headers the transport sets itself; a caller's value is not forwarded. */
const HOP_HEADERS = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive', 'upgrade']);
/** Statuses whose response never has a body (the Response constructor refuses one). */
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

export function createNodePinnedTransport(): PinnedOutboundTransport {
  return {
    resolve: async (hostname) => (await dnsLookup(hostname, { all: true, verbatim: true })).map((r) => r.address),
    fetch: pinnedFetch,
  };
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/**
 * One request to `url`, connected only to `addresses` (in order; with Node's
 * happy-eyeballs the other family is still tried when the first fails).
 * Redirects are returned, never followed.
 */
export async function pinnedFetch(url: URL, init: RequestInit, addresses: string | readonly string[]): Promise<Response> {
  const pinned = (typeof addresses === 'string' ? [addresses] : [...addresses]).map((address) => ({ address, family: isIP(address) }));
  if (pinned.length === 0 || pinned.some((p) => p.family === 0)) throw new TypeError('Pinned address is not an IP literal.');
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new TypeError('Only http and https are supported.');

  // `Request` serialises every BodyInit (string, bytes, URLSearchParams, Blob,
  // FormData) and normalises headers exactly as `fetch` would.
  const method = (init.method ?? 'GET').toUpperCase();
  const prepared = new Request(url, { method, headers: init.headers, body: init.body ?? null });
  const body = prepared.body ? Buffer.from(await prepared.arrayBuffer()) : undefined;
  const headers: Record<string, string> = {};
  prepared.headers.forEach((value, key) => {
    if (!HOP_HEADERS.has(key)) headers[key] = value;
  });
  if (!('accept-encoding' in headers)) headers['accept-encoding'] = 'gzip, deflate, br';
  if (body) headers['content-length'] = String(body.byteLength);

  const lookup = (_hostname: string, options: LookupOptions, callback: LookupCallback): void => {
    const first = pinned[0]!;
    if (options?.all) callback(null, pinned);
    else callback(null, first.address, first.family);
  };
  const hostname = url.hostname.replace(/^\[/, '').replace(/\]$/, '');
  const isHttps = url.protocol === 'https:';
  const signal = init.signal ?? undefined;
  if (signal?.aborted) throw signal.reason ?? new DOMException('This operation was aborted', 'AbortError');

  return new Promise<Response>((resolve, reject) => {
    const req = (isHttps ? httpsRequest : httpRequest)(
      {
        protocol: url.protocol,
        hostname,
        port: url.port || undefined,
        path: `${url.pathname}${url.search}`,
        method,
        headers,
        lookup: lookup as never,
        ...(signal ? { signal } : {}),
        // SNI must be a name, never an IP literal.
        ...(isHttps && isIP(hostname) === 0 ? { servername: hostname } : {}),
      },
      (res) => resolve(toResponse(res, method)),
    );
    req.on('error', (err) => reject(signal?.aborted ? (signal.reason ?? err) : err));
    req.end(body);
  });
}

function toResponse(res: IncomingMessage, method: string): Response {
  const status = res.statusCode ?? 502;
  const headers = new Headers();
  for (const [key, value] of Object.entries(res.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) for (const v of value) headers.append(key, v);
    else headers.set(key, String(value));
  }
  if (method === 'HEAD' || NULL_BODY_STATUSES.has(status)) {
    res.resume();
    return new Response(null, { status, statusText: res.statusMessage ?? '', headers });
  }
  // `fetch` decodes these transparently; so does this transport.
  const encoding = String(res.headers['content-encoding'] ?? '').trim().toLowerCase();
  const decoder =
    encoding === 'gzip' || encoding === 'x-gzip' ? createGunzip()
      : encoding === 'deflate' ? createInflate()
        : encoding === 'br' ? createBrotliDecompress()
          : null;
  let stream: Readable = res;
  if (decoder) {
    stream = pipeline(res, decoder, () => undefined);
    headers.delete('content-encoding');
    headers.delete('content-length');
  }
  // node:stream/web and DOM ReadableStream types differ only in BYOB reader typings.
  return new Response(Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>, {
    status,
    statusText: res.statusMessage ?? '',
    headers,
  });
}

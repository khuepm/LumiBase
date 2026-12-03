/**
 * Node transport for {@link fetchBundle} (#647). Registered by `serve.ts` only,
 * so it never reaches the Workers bundle.
 *
 * `fetch` resolves DNS again after the pre-connect check in `bundle-fetch.ts`,
 * which leaves a DNS-rebinding window (TTL-0 answer: public at check, private
 * at connect). This transport closes it: `https.request` is given a `lookup`
 * that resolves the name itself and refuses to hand any non-public address to
 * the socket — the address checked is the address connected to.
 *
 * It asks for `Accept-Encoding: identity` and does not decode; an encoded
 * body is refused rather than inflated.
 */

import type { LookupAddress, LookupAllOptions, LookupOneOptions } from 'node:dns';
import { BundleFetchError, type BundleTransport } from './bundle-fetch';
import { isPublicIpAddress } from './bundle-ip';

type DnsLookupAll = (
  hostname: string,
  options: LookupAllOptions,
  callback: (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
) => void;

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void;

/**
 * A `net.connect` `lookup` that only ever yields public addresses. Exported for
 * tests (the DNS function is injectable).
 */
export function publicOnlyLookup(dnsLookup: DnsLookupAll) {
  return (hostname: string, options: LookupOneOptions | LookupAllOptions | number, callback: LookupCallback): void => {
    const family = typeof options === 'number' ? options : (options.family ?? 0);
    const wantAll = typeof options === 'object' && options.all === true;
    dnsLookup(hostname, { all: true, family: family as 0 | 4 | 6 }, (err, addresses) => {
      if (err) return callback(err, wantAll ? [] : '', 0);
      const refused = addresses.find((a) => !isPublicIpAddress(a.address));
      if (refused || addresses.length === 0) {
        const e = new BundleFetchError(
          'BUNDLE_SSRF_BLOCKED',
          `Bundle host "${hostname}" resolved to a non-public address at connect time.`,
        ) as BundleFetchError & NodeJS.ErrnoException;
        return callback(e, wantAll ? [] : '', 0);
      }
      if (wantAll) return callback(null, addresses);
      const first = addresses[0]!;
      return callback(null, first.address, first.family);
    });
  };
}

export async function createNodeBundleTransport(): Promise<BundleTransport> {
  const httpsMod = 'node:https';
  const dnsMod = 'node:dns';
  const streamMod = 'node:stream';
  const https = (await import(/* @vite-ignore */ httpsMod)) as typeof import('node:https');
  const dns = (await import(/* @vite-ignore */ dnsMod)) as typeof import('node:dns');
  const stream = (await import(/* @vite-ignore */ streamMod)) as typeof import('node:stream');
  const lookup = publicOnlyLookup(dns.lookup as unknown as DnsLookupAll);

  return (url, init) =>
    new Promise<Response>((resolve, reject) => {
      const req = https.request(
        url,
        {
          method: 'GET',
          headers: init.headers,
          lookup: lookup as unknown as NonNullable<import('node:https').RequestOptions['lookup']>,
          signal: init.signal,
        },
        (res) => {
          const encoding = String(res.headers['content-encoding'] ?? 'identity').toLowerCase();
          if (encoding !== 'identity' && encoding !== '') {
            res.destroy();
            reject(new BundleFetchError('BUNDLE_CONTENT_ENCODING', `Bundle was sent with Content-Encoding "${encoding}".`));
            return;
          }
          const headers = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (v === undefined) continue;
            headers.set(k, Array.isArray(v) ? v.join(', ') : String(v));
          }
          // Pull-based (backpressure): the socket is read only as fast as
          // fetchBundle consumes, and cancelling the stream destroys it.
          const body = stream.Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>;
          const status = res.statusCode ?? 502;
          const nullBody = status === 204 || status === 304;
          resolve(new Response(nullBody ? null : body, { status, headers }));
        },
      );
      // The lookup's own BundleFetchError surfaces here unchanged.
      req.on('error', reject);
      req.end();
    });
}

/**
 * Outbound HTTP with a pinned address (SSRF / DNS-rebinding defence).
 *
 * The SSRF guard resolves a hostname, vets EVERY address, then must connect to
 * one of the addresses it vetted. A plain `fetch(url)` resolves the name again,
 * and a rebinding DNS server can answer differently the second time. A
 * transport connects to the address it is given, with the URL's hostname kept
 * as the `Host` header and the TLS SNI / certificate name.
 *
 * Node/Docker provides one (`createNodePinnedTransport` in
 * `@lumibase/runtime/docker`). Cloudflare Workers has no DNS API and no way to
 * choose the connect address, so there is none there: the guard applies its
 * literal URL checks only.
 */
export interface PinnedOutboundTransport {
  /** Every address the hostname resolves to (A and AAAA). Throws when it does not resolve. */
  resolve(hostname: string): Promise<string[]>;
  /**
   * One request to `url`, connecting only to `addresses` (IP literals the
   * caller vetted, tried in order, both families allowed). Never follows a
   * redirect: a 3xx is returned as is.
   */
  fetch(url: URL, init: RequestInit, addresses: readonly string[]): Promise<Response>;
}

import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pinnedFetch } from '../adapters/docker/pinned-fetch';

/**
 * The Node pinned transport connects to the address it is given, not to what
 * the hostname resolves to. `pinned.invalid` does not resolve at all (RFC 6761
 * `.invalid`), so a request that reaches the in-process server proves the
 * socket went to the vetted IP. Nothing leaves the machine.
 */
let server: Server;
let port = 0;
const seen: { headers: IncomingHttpHeaders; method?: string; url?: string; body: string }[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => { body += c.toString(); });
    req.on('end', () => {
      seen.push({ headers: req.headers, method: req.method, url: req.url, body });
      if (req.url === '/redirect') {
        res.writeHead(302, { location: 'http://169.254.169.254/' });
        res.end();
      } else if (req.url === '/gzip') {
        res.writeHead(200, { 'content-encoding': 'gzip', 'content-type': 'text/plain' });
        res.end(gzipSync('decoded body'));
      } else if (req.url === '/empty') {
        res.writeHead(204);
        res.end();
      } else {
        res.writeHead(201, { 'content-type': 'application/json', 'set-cookie': ['a=1', 'b=2'] });
        res.end('{"ok":true}');
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe('pinnedFetch (Node)', () => {
  it('connects to the pinned address and keeps the URL hostname as Host', async () => {
    const res = await pinnedFetch(
      new URL(`http://pinned.invalid:${port}/path?q=1`),
      { method: 'POST', headers: { 'content-type': 'application/json', 'x-a': '1', host: 'evil.example' }, body: '{"a":1}' },
      '127.0.0.1',
    );
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ ok: true });
    expect(res.headers.get('set-cookie')).toContain('a=1');
    const last = seen.at(-1)!;
    expect(last.headers.host).toBe(`pinned.invalid:${port}`);
    expect(last.headers['x-a']).toBe('1');
    expect(last.method).toBe('POST');
    expect(last.url).toBe('/path?q=1');
    expect(last.body).toBe('{"a":1}');
  });

  it('returns a redirect instead of following it', async () => {
    const res = await pinnedFetch(new URL(`http://pinned.invalid:${port}/redirect`), {}, '127.0.0.1');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('http://169.254.169.254/');
  });

  it('decodes a gzip body like fetch does, and handles a null-body status', async () => {
    const gz = await pinnedFetch(new URL(`http://pinned.invalid:${port}/gzip`), {}, '127.0.0.1');
    expect(await gz.text()).toBe('decoded body');
    const empty = await pinnedFetch(new URL(`http://pinned.invalid:${port}/empty`), {}, '127.0.0.1');
    expect(empty.status).toBe(204);
  });

  it('uses only the pinned addresses, trying the next when one refuses', async () => {
    // 127.0.0.2 is loopback too but nothing listens there: the second vetted address is used.
    const res = await pinnedFetch(new URL(`http://pinned.invalid:${port}/multi`), {}, ['127.0.0.2', '127.0.0.1']);
    expect(res.status).toBe(201);
    expect(seen.at(-1)!.url).toBe('/multi');
  });

  it('refuses a non-IP pin and honours an aborted signal', async () => {
    await expect(pinnedFetch(new URL(`http://pinned.invalid:${port}/`), {}, 'pinned.invalid')).rejects.toThrow(/IP literal/);
    await expect(pinnedFetch(new URL(`http://pinned.invalid:${port}/`), {}, [])).rejects.toThrow(/IP literal/);
    await expect(
      pinnedFetch(new URL(`http://pinned.invalid:${port}/`), { signal: AbortSignal.abort(new Error('stop')) }, '127.0.0.1'),
    ).rejects.toThrow(/stop/);
  });
});

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { createServer as createNetServer, type AddressInfo, type Server as NetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PINNED_FETCH_DEFAULTS, pinnedFetch } from '../adapters/docker/pinned-fetch';

/**
 * Transport edge cases the round-1 hand-written client got wrong: malformed
 * responses (an uncaught throw took the process down), default request
 * headers, timeouts, empty gzip bodies, stream request bodies, aborts, TLS name
 * checks and socket reuse across vetted addresses. Every server is local
 * (127.0.0.x); `*.invalid` names never resolve, so a response proves pinning.
 */

const uncaught: unknown[] = [];
const onUncaught = (err: unknown) => { uncaught.push(err); };

/** Raw TCP server: answers each request path with the bytes in `RAW`. */
const RAW: Record<string, string> = {
  '/999': 'HTTP/1.1 999 x\r\ncontent-length: 2\r\n\r\nok',
  '/1xx-only': 'HTTP/1.1 100 Continue\r\n\r\n',
  '/garbage': 'garbage\r\n\r\n',
  '/empty-gzip': 'HTTP/1.1 200 OK\r\ncontent-encoding: gzip\r\ncontent-length: 0\r\n\r\n',
};
let raw: NetServer;
let rawPort = 0;

/** HTTP server; `/hang` never answers, `/slow-body` sends one byte then stalls. */
let http: Server;
let httpPort = 0;
const seen: { headers: IncomingHttpHeaders; body: string }[] = [];

/** Two servers on the same port, different loopback addresses: `/who` names the one reached. */
let whoA: Server;
let whoB: Server;
let whoPort = 0;
/**
 * False where 127.0.0.2 cannot be bound. Linux routes all of 127.0.0.0/8 to
 * loopback; macOS only has 127.0.0.1 until someone runs
 * `sudo ifconfig lo0 alias 127.0.0.2`. Only the one test that needs a second
 * address is skipped there — CI must have it, so there the bind error is fatal.
 */
let secondLoopback = true;

let tls: HttpsServer;
let tlsPort = 0;
let ca = '';
let certDir = '';

function listen(server: Server | HttpsServer | NetServer, host: string, port = 0): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve((server.address() as AddressInfo).port));
  });
}

beforeAll(async () => {
  process.on('uncaughtException', onUncaught);

  raw = createNetServer((socket) => {
    socket.on('error', () => undefined);
    socket.once('data', (chunk: Buffer) => {
      const path = chunk.toString('latin1').split(' ')[1] ?? '/';
      socket.end(RAW[path] ?? 'HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\n\r\n');
    });
  });
  rawPort = await listen(raw, '127.0.0.1');

  http = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => { body += c.toString(); });
    req.on('end', () => {
      seen.push({ headers: req.headers, body });
      if (req.url === '/hang') return;
      if (req.url === '/slow-body') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.write('a');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
  });
  httpPort = await listen(http, '127.0.0.1');

  const who = (name: string) => createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain', connection: 'keep-alive' });
    res.end(name);
  });
  whoA = who('A');
  whoB = who('B');
  whoPort = await listen(whoA, '127.0.0.1');
  try {
    await listen(whoB, '127.0.0.2', whoPort);
  } catch (err) {
    if (process.env.CI || (err as NodeJS.ErrnoException).code !== 'EADDRNOTAVAIL') throw err;
    secondLoopback = false;
  }

  // A throwaway self-signed certificate for `localhost`, made for this run.
  certDir = mkdtempSync(join(tmpdir(), 'pinned-tls-'));
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', join(certDir, 'key.pem'), '-out', join(certDir, 'cert.pem'), '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost',
  ], { stdio: 'ignore' });
  ca = readFileSync(join(certDir, 'cert.pem'), 'utf8');
  tls = createHttpsServer({ key: readFileSync(join(certDir, 'key.pem')), cert: ca }, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('secure');
  });
  tlsPort = await listen(tls, '127.0.0.1');
});

afterAll(async () => {
  process.off('uncaughtException', onUncaught);
  for (const s of [raw, http, whoA, whoB, tls]) {
    (s as Server).closeAllConnections?.();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  rmSync(certDir, { recursive: true, force: true });
});

const rawUrl = (path: string) => new URL(`http://pinned.invalid:${rawPort}${path}`);
const httpUrl = (path: string) => new URL(`http://pinned.invalid:${httpPort}${path}`);

describe('pinnedFetch: malformed responses never escape the promise', () => {
  it.each(['/999', '/1xx-only', '/garbage'])('%s rejects and the process survives', async (path) => {
    await expect(pinnedFetch(rawUrl(path), {}, '127.0.0.1')).rejects.toThrow();
    // Give a stray callback a turn to throw.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(uncaught).toEqual([]);
  });
});

describe('pinnedFetch: fetch semantics', () => {
  it('sends the same default headers as the global fetch', async () => {
    await fetch(`http://127.0.0.1:${httpPort}/global`);
    const native = { ...seen.at(-1)!.headers };
    await (await pinnedFetch(httpUrl('/pinned'), {}, '127.0.0.1')).text();
    const pinned = { ...seen.at(-1)!.headers };
    delete native.host;
    delete pinned.host;
    expect(pinned).toEqual(native);
    expect(pinned['user-agent']).toBeTruthy();
    expect(pinned.accept).toBe('*/*');
  });

  it('keeps a caller User-Agent', async () => {
    await (await pinnedFetch(httpUrl('/ua'), { headers: { 'user-agent': 'LumiBase/1' } }, '127.0.0.1')).text();
    expect(seen.at(-1)!.headers['user-agent']).toBe('LumiBase/1');
  });

  it('decodes an empty gzip body to an empty string', async () => {
    const res = await pinnedFetch(rawUrl('/empty-gzip'), {}, '127.0.0.1');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('');
  });

  it('sends a ReadableStream request body (duplex: half)', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('chunk-1;'));
        controller.enqueue(new TextEncoder().encode('chunk-2'));
        controller.close();
      },
    });
    const init = { method: 'POST', body, duplex: 'half' } as RequestInit;
    const res = await pinnedFetch(httpUrl('/stream'), init, '127.0.0.1');
    expect(res.status).toBe(200);
    await res.text();
    expect(seen.at(-1)!.body).toBe('chunk-1;chunk-2');
  });

  it('returns a global Response (Hono and instanceof checks keep working)', async () => {
    const res = await pinnedFetch(httpUrl('/class'), {}, '127.0.0.1');
    expect(res).toBeInstanceOf(Response);
    expect(res.headers).toBeInstanceOf(Headers);
    expect(res.url).toBe(httpUrl('/class').href);
    await res.text();
  });

  it('an abort mid-body surfaces as AbortError, a timeout signal as TimeoutError', async () => {
    const controller = new AbortController();
    const res = await pinnedFetch(httpUrl('/slow-body'), { signal: controller.signal }, '127.0.0.1');
    const reading = res.text();
    controller.abort();
    await expect(reading).rejects.toMatchObject({ name: 'AbortError' });

    await expect(
      pinnedFetch(httpUrl('/hang'), { signal: AbortSignal.timeout(100) }, '127.0.0.1'),
    ).rejects.toMatchObject({ name: 'TimeoutError' });
  });
});

describe('pinnedFetch: timeouts without a caller signal', () => {
  it('defaults to undici/global fetch timeouts (never unbounded)', () => {
    expect(PINNED_FETCH_DEFAULTS).toEqual({ connectTimeout: 10_000, headersTimeout: 300_000, bodyTimeout: 300_000 });
  });

  it('gives up waiting for headers', async () => {
    await expect(pinnedFetch(httpUrl('/hang'), {}, '127.0.0.1', { headersTimeout: 200 }))
      .rejects.toMatchObject({ cause: { code: 'UND_ERR_HEADERS_TIMEOUT' } });
  }, 3_000);

  it('gives up waiting for the body', async () => {
    const res = await pinnedFetch(httpUrl('/slow-body'), {}, '127.0.0.1', { bodyTimeout: 200 });
    await expect(res.text()).rejects.toThrow();
  }, 3_000);
});

describe('pinnedFetch: TLS', () => {
  it('verifies the certificate against the URL hostname, not the pinned IP', async () => {
    const res = await pinnedFetch(new URL(`https://localhost:${tlsPort}/`), {}, '127.0.0.1', { ca });
    expect(await res.text()).toBe('secure');
  });

  it('refuses a certificate for another name', async () => {
    await expect(pinnedFetch(new URL(`https://pinned.invalid:${tlsPort}/`), {}, '127.0.0.1', { ca }))
      .rejects.toMatchObject({ cause: { code: 'ERR_TLS_CERT_ALTNAME_INVALID' } });
  });

  it('refuses an untrusted certificate', async () => {
    await expect(pinnedFetch(new URL(`https://localhost:${tlsPort}/`), {}, '127.0.0.1')).rejects.toThrow();
  });
});

describe('pinnedFetch: connections', () => {
  it('never reuses a socket across differently vetted addresses', async (ctx) => {
    if (!secondLoopback) ctx.skip('127.0.0.2 is not bindable on this host (macOS: sudo ifconfig lo0 alias 127.0.0.2)');
    const url = new URL(`http://pinned.invalid:${whoPort}/who`);
    expect(await (await pinnedFetch(url, {}, '127.0.0.1')).text()).toBe('A');
    expect(await (await pinnedFetch(url, {}, '127.0.0.2')).text()).toBe('B');
    expect(await (await pinnedFetch(url, {}, '127.0.0.1')).text()).toBe('A');
  });
});

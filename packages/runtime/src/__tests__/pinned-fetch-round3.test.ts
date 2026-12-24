import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pinnedFetch } from '../adapters/docker/pinned-fetch';

/**
 * Round-3 review findings on the Node pinned transport: the unread body must
 * survive a garbage collection, a global `FormData` body must go out as
 * multipart, and a literal-IP URL must be one of the pinned addresses. Every
 * server is local (127.0.0.1); `*.invalid` names never resolve.
 *
 * The GC test needs `globalThis.gc`: `vitest.config.ts` starts the workers
 * with `--expose-gc`, and the test fails (not skips) without it.
 */

let server: Server;
let port = 0;
const seen: { headers: IncomingHttpHeaders; body: string }[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => { body += c.toString('latin1'); });
    req.on('end', () => {
      seen.push({ headers: req.headers, body });
      res.writeHead(200, { 'content-type': 'text/plain' });
      // Large enough that the body is still streaming when the wrapper is returned.
      res.end(req.url === '/big' ? 'x'.repeat(256 * 1024) : 'ok');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(() => new Promise<void>((resolve) => {
  server.closeAllConnections();
  server.close(() => resolve());
}));

const url = (path: string) => new URL(`http://pinned.invalid:${port}${path}`);
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('pinnedFetch: the unread body survives garbage collection', () => {
  it('reads every body after forced GCs between the fetch and the read', async () => {
    const gc = (globalThis as { gc?: () => void }).gc;
    // Loud, not skipped: the config must expose gc for this test to mean anything.
    expect(typeof gc, 'run vitest with --expose-gc (packages/runtime/vitest.config.ts execArgv)').toBe('function');
    for (let i = 0; i < 20; i++) {
      const res = await pinnedFetch(url('/big'), {}, '127.0.0.1');
      expect(res.status).toBe(200);
      // undici's FinalizationRegistry callbacks run on a later turn after the GC.
      for (let j = 0; j < 3; j++) {
        gc!();
        await turn();
      }
      expect((await res.text()).length).toBe(256 * 1024);
    }
  }, 30_000);
});

describe('pinnedFetch: FormData body', () => {
  it('sends a global FormData as multipart/form-data with its boundary', async () => {
    const form = new FormData();
    form.append('field', 'value-1');
    form.append('file', new Blob(['file-bytes'], { type: 'text/plain' }), 'a.txt');
    const res = await pinnedFetch(url('/form'), { method: 'POST', body: form }, '127.0.0.1');
    await res.text();
    const last = seen.at(-1)!;
    const type = String(last.headers['content-type']);
    expect(type).toMatch(/^multipart\/form-data; boundary=/);
    const boundary = type.split('boundary=')[1]!;
    expect(last.body).toContain(`--${boundary}`);
    expect(last.body).toContain('name="field"');
    expect(last.body).toContain('value-1');
    expect(last.body).toContain('filename="a.txt"');
    expect(last.body).toContain('file-bytes');
    expect(last.body).not.toContain('[object FormData]');
  });

  it('keeps a caller content-type for a non-FormData body', async () => {
    const res = await pinnedFetch(url('/json'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"a":1}' }, '127.0.0.1');
    await res.text();
    expect(seen.at(-1)!.headers['content-type']).toBe('application/json');
    expect(seen.at(-1)!.body).toBe('{"a":1}');
  });
});

describe('pinnedFetch: a literal-IP URL must be pinned', () => {
  it('throws when the URL host is an IP that is not in the pins', async () => {
    const before = seen.length;
    await expect(pinnedFetch(new URL(`http://127.0.0.1:${port}/literal`), {}, '127.0.0.2')).rejects.toThrow(/not one of the pinned addresses/);
    await expect(pinnedFetch(new URL(`http://[::1]:${port}/literal`), {}, ['127.0.0.1'])).rejects.toThrow(/not one of the pinned addresses/);
    await expect(pinnedFetch(new URL(`http://[::1]:${port}/literal`), {}, '0:0:0:0:0:0:0:2')).rejects.toThrow(/not one of the pinned addresses/);
    expect(seen.length).toBe(before);
  });

  it('positive control: a literal-IP URL among the pins is fetched', async () => {
    const res = await pinnedFetch(new URL(`http://127.0.0.1:${port}/literal`), {}, ['127.0.0.2', '127.0.0.1']);
    expect(await res.text()).toBe('ok');
  });
});

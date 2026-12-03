import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CliError } from '../manifest';
import { pack } from '../pack';
import { publish, type PublishDeps } from '../publish';
import { sign } from '../sign';

/** A real HTTP server stands in for the CMS and the bundle host. */

interface Recorded {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: Record<string, unknown> | null;
}

let server: Server;
let base: string;
let requests: Recorded[] = [];
let bundleBytes = 'export default 1;';
let publishReply: { status: number; body: unknown } = { status: 201, body: { data: {} } };
let root: string;
let privateKeyPath: string;

function startServer(): Promise<void> {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      requests.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: raw ? (JSON.parse(raw) as Record<string, unknown>) : null });
      if (req.url === '/bundle.js') {
        res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(bundleBytes);
      } else if (req.url === '/api/v1/marketplace/publish' && req.method === 'POST') {
        res.writeHead(publishReply.status, { 'Content-Type': 'application/json' }).end(JSON.stringify(publishReply.body));
      } else {
        res.writeHead(404).end();
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      resolve();
    });
  });
}

interface Project {
  dir: string;
  args: Map<string, string | boolean>;
}

/** An extension dir with a built bundle + signature sidecar, and the args to publish it. */
async function project(over: { version?: string; name?: string; pkgVersion?: string } = {}): Promise<Project> {
  const dir = mkdtempSync(join(root, 'ext-'));
  mkdirSync(join(dir, 'dist'));
  writeFileSync(join(dir, 'dist/index.js'), bundleBytes);
  writeFileSync(
    join(dir, 'lumibase-extension.json'),
    JSON.stringify({
      name: over.name ?? 'acme-seo',
      version: over.version ?? '1.2.3',
      type: 'hook',
      entry: './dist/index.js',
      capabilities: ['items:read:posts'],
      description: 'SEO helpers',
      license: 'MIT',
      marketplace: { category: 'seo', tags: ['seo'], publisherName: 'Acme' },
    }),
  );
  if (over.pkgVersion) writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', version: over.pkgVersion }));
  await sign(new Map<string, string | boolean>([['bundle', join(dir, 'dist/index.js')], ['key', privateKeyPath], ['key-id', 'acme-1']]));
  return {
    dir,
    args: new Map<string, string | boolean>([
      ['api', base],
      ['token', 'staff-token'],
      ['site', 'site_1'],
      ['bundle-url', `${base}/bundle.js`],
      ['manifest', join(dir, 'lumibase-extension.json')],
      ['sig', join(dir, 'dist/index.js.sig.json')],
    ]),
  };
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  const d: PublishDeps = { fetch: globalThis.fetch, out: (l) => out.push(l), err: (l) => err.push(l) };
  return { d, out, err };
}

const posts = () => requests.filter((r) => r.method === 'POST');

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'lumibase-ext-publish-'));
  const { privateKey } = generateKeyPairSync('ed25519');
  privateKeyPath = join(root, 'acme-1.key.pem');
  writeFileSync(privateKeyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }));
  await startServer();
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  requests = [];
  bundleBytes = 'export default 1;';
  publishReply = { status: 201, body: { data: {} } };
});

describe('lumibase-ext publish', () => {
  it('publishes: builds the body from manifest + sidecar, sends staff token and site, prints the listing URL', async () => {
    const p = await project();
    const { d, out } = capture();
    await publish(p.args, d);

    expect(posts()).toHaveLength(1);
    const req = posts()[0]!;
    expect(req.headers.authorization).toBe('Bearer staff-token');
    expect(req.headers['x-lumi-site']).toBe('site_1');
    expect(req.body).toMatchObject({
      name: 'acme-seo',
      version: '1.2.3',
      type: 'hook',
      marketplaceSlug: 'acme-seo',
      publisher: 'Acme',
      bundleUrl: `${base}/bundle.js`,
      signatureAlg: 'ed25519',
      publisherKeyId: 'acme-1',
      capabilities: ['items:read:posts'],
      manifest: { marketplace: { description: 'SEO helpers', category: 'seo', tags: ['seo'], licenseType: 'MIT' } },
    });
    expect(req.body!.bundleSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(typeof req.body!.signature).toBe('string');
    expect(out.join('\n')).toContain('Published acme-seo@1.2.3');
    expect(out.join('\n')).toContain(`${base}/api/v1/public/marketplace/extensions/acme-seo`);
  });

  it('signs in-process with --key/--key-id and passes --pricing-json through', async () => {
    const p = await project();
    p.args.delete('sig');
    p.args.set('key', privateKeyPath);
    p.args.set('key-id', 'acme-1');
    p.args.set('pricing-json', '{"model":"free"}');
    await publish(p.args, capture().d);
    expect(posts()[0]!.body).toMatchObject({ publisherKeyId: 'acme-1', manifest: { marketplace: { pricing: { model: 'free' } } } });
  });

  it('re-running an already published version is a clear no-op message (server 200)', async () => {
    const p = await project();
    publishReply = { status: 200, body: { data: {} } };
    const { d, out } = capture();
    await publish(p.args, d);
    expect(out.join('\n')).toContain('already published');
  });

  it('--dry-run does the local + remote checks but sends no publish request', async () => {
    const p = await project();
    p.args.set('dry-run', true);
    const { d, out } = capture();
    await publish(p.args, d);
    expect(posts()).toHaveLength(0);
    expect(requests.map((r) => r.url)).toEqual(['/bundle.js']);
    expect(out.join('\n')).toContain('Dry run');
    expect(out.join('\n')).toContain('"marketplaceSlug": "acme-seo"');
    expect(out.join('\n')).not.toContain('staff-token');
  });

  it('fails early, before the API, when the file at --bundle-url is not the signed bundle', async () => {
    const p = await project();
    bundleBytes = 'export default "tampered";';
    await expect(publish(p.args, capture().d)).rejects.toThrow(/does not match the signed bundle/);
    expect(posts()).toHaveLength(0);
  });

  it('fails early when the sidecar belongs to a different build than the local bundle', async () => {
    const p = await project();
    writeFileSync(join(p.dir, 'dist/index.js'), 'export default 2;');
    await expect(publish(p.args, capture().d)).rejects.toThrow(/different bundle/);
    expect(posts()).toHaveLength(0);
  });

  it('refuses an API key (lbk_) locally with a staff-token hint, without any request', async () => {
    const p = await project();
    p.args.set('token', 'lbk_abc');
    await expect(publish(p.args, capture().d)).rejects.toThrow(/staff user token/);
    expect(requests).toHaveLength(0);
  });

  it('explains a server 403 and the reserved lumibase-* namespace', async () => {
    const p = await project();
    publishReply = { status: 403, body: { errors: [{ code: 'FORBIDDEN', message: 'Action "extensions:configure" is not allowed.' }] } };
    await expect(publish(p.args, capture().d)).rejects.toThrow(/FORBIDDEN[\s\S]*extensions:configure/);

    const r = await project({ name: 'lumibase-seo' });
    publishReply = { status: 400, body: { errors: [{ code: 'RESERVED_NAMESPACE', message: 'lumibase-* requires an official signature' }] } };
    await expect(publish(r.args, capture().d)).rejects.toThrow(/RESERVED_NAMESPACE[\s\S]*reserved for official/);
  });

  it('tells the author to bump the version on 409 VERSION_IMMUTABLE', async () => {
    const p = await project();
    publishReply = { status: 409, body: { errors: [{ code: 'VERSION_IMMUTABLE', message: 'immutable' }] } };
    await expect(publish(p.args, capture().d)).rejects.toThrow(/Bump "version"/);
  });

  it('on a network error says re-running is safe', async () => {
    const p = await project();
    const { d } = capture();
    const failing: PublishDeps = {
      ...d,
      fetch: ((input: string | URL | Request, init?: RequestInit) => {
        if (init?.method === 'POST') return Promise.reject(new Error('socket hang up'));
        return globalThis.fetch(input, init);
      }) as typeof fetch,
    };
    await expect(publish(p.args, failing)).rejects.toThrow(/safe to run the same command again/);
  });

  it('warns on a manifest/package.json/--tag version mismatch; --strict fails', async () => {
    const p = await project({ pkgVersion: '9.9.9' });
    p.args.set('tag', 'v1.2.4');
    const { d, err } = capture();
    await publish(p.args, d);
    expect(err.join('\n')).toMatch(/package\.json version 9\.9\.9/);
    expect(err.join('\n')).toMatch(/differs from tag v1\.2\.4/);

    requests = [];
    p.args.set('strict', true);
    await expect(publish(p.args, capture().d)).rejects.toThrow(/--strict/);
    expect(posts()).toHaveLength(0);
  });

  it('validates flags with CliError (missing --api, plain http to a remote host)', async () => {
    const p = await project();
    p.args.delete('api');
    await expect(publish(p.args, capture().d)).rejects.toBeInstanceOf(CliError);
    p.args.set('api', 'http://cms.example.com');
    await expect(publish(p.args, capture().d)).rejects.toThrow(/https/);
  });
});

describe('lumibase-ext pack', () => {
  it('prints the entry path and sha256', async () => {
    const p = await project();
    const lines: string[] = [];
    await pack(new Map([['manifest', join(p.dir, 'lumibase-extension.json')]]), (l) => lines.push(l));
    expect(lines.join('\n')).toMatch(/acme-seo@1\.2\.3 \(hook\)/);
    expect(lines.join('\n')).toMatch(/sha256 {2}[0-9a-f]{64}/);
  });

  it('fails when entry does not point at a real file', async () => {
    const dir = mkdtempSync(join(root, 'bad-'));
    writeFileSync(join(dir, 'lumibase-extension.json'), JSON.stringify({ name: 'x', version: '1.0.0', type: 'hook', entry: './dist/missing.js' }));
    await expect(pack(new Map([['manifest', join(dir, 'lumibase-extension.json')]]), () => {})).rejects.toThrow(/does not point to a file/);
  });
});

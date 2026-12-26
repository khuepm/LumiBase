import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppEnv, AuthPrincipal } from '../../env';
import { memberRbac, selectForRbac, type FakePrincipalRbac } from '../../test-utils/rbac-principal-db';

/**
 * `lumibase://` resources on the real route (#344): a `resources/read` is the
 * harness call a `tools/call` would make — same skill arguments, same
 * RBAC-derived capability set, same approval provenance — and OAuth scopes
 * narrow it the same way.
 */

vi.mock('../../services/feature-flags', () => ({
  getContentOsFlags: vi.fn().mockResolvedValue({ mcp: true, vetoWindow: false }),
}));

const harnessExecute = vi.fn();
vi.mock('../../services/ai-harness', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/ai-harness')>();
  return { ...actual, AISecureHarness: class { execute = harnessExecute; } };
});

const { mcpRouter } = await import('../mcp');

function buildApp(auth: AuthPrincipal, rbac: FakePrincipalRbac): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.set('auth', auth);
    c.set('siteId', 'site_1');
    c.set('requestId', 'req_1');
    c.set('db', { insert: () => ({ values: vi.fn().mockResolvedValue(undefined) }), select: selectForRbac(rbac) } as never);
    c.set('runtime', { cache: undefined, search: {} as never, queue: undefined } as never);
    c.env = {} as never;
    await next();
  });
  app.route('/api/v1/mcp', mcpRouter);
  return app;
}

const MEMBER: AuthPrincipal = { userId: 'u1', email: 'member@example.com', roles: ['role_member'], raw: {} };
const READER = memberRbac('u1', [{ collection: 'posts', action: 'read' }]);

async function call(method: string, params?: Record<string, unknown>, auth = MEMBER, rbac = READER) {
  const res = await buildApp(auth, rbac).request('/api/v1/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }),
  });
  return { status: res.status, headers: res.headers, body: (await res.json()) as Record<string, unknown> };
}

/** A 2026-07-28 request: `_meta` version plus the mirrored headers. */
async function modern(method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  const name = method === 'resources/read' ? params.uri : params.name;
  const res = await buildApp(MEMBER, READER).request('/api/v1/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': method,
      ...(typeof name === 'string' ? { 'mcp-name': name } : {}),
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 7, method,
      params: { ...params, _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} } },
    }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe('MCP lumibase:// resources', () => {
  beforeEach(() => {
    harnessExecute.mockReset();
    harnessExecute.mockResolvedValue({ status: 'executed', data: { item: { id: 'i1', data: { title: 'Hello' } } } });
  });

  it('initialize advertises the resources capability, with list changes on the site plane (#1363)', async () => {
    const { body } = await call('initialize');
    const result = body.result as { capabilities: Record<string, unknown> };
    expect(result.capabilities.resources).toEqual({ listChanged: true });
  });

  it('resources/read on an item URI runs getItem through the harness with the token capabilities', async () => {
    const uri = 'lumibase://site_1/items/posts/i1';
    const { status, body } = await call('resources/read', { uri });
    expect(status).toBe(200);
    const [, , capabilities] = harnessExecute.mock.calls[0]!;
    expect(harnessExecute).toHaveBeenCalledTimes(1);
    expect(harnessExecute).toHaveBeenCalledWith(
      'getItem',
      { collection: 'posts', id: 'i1' },
      expect.any(Array),
      undefined,
      expect.objectContaining({ requestId: 'req_1', requestedByPrincipal: expect.objectContaining({ kind: 'principal' }) }),
    );
    // The capability set is the member's RBAC bundle — not admin, not empty.
    expect(capabilities).toContain('items:read');
    expect(capabilities).not.toContain('admin');
    const contents = (body.result as { contents: Array<{ uri: string; mimeType: string; text: string }> }).contents;
    expect(contents).toEqual([
      { uri, mimeType: 'application/json', text: JSON.stringify({ item: { id: 'i1', data: { title: 'Hello' } } }) },
    ]);
  });

  it('maps the schema and constitution URIs to their read skills', async () => {
    await call('resources/read', { uri: 'lumibase://site_1/collections/posts/schema' });
    await call('resources/read', { uri: 'lumibase://site_1/constitution/active' });
    expect(harnessExecute.mock.calls.map(([skill, args]) => [skill, args])).toEqual([
      ['getCollection', { collection: 'posts' }],
      ['getActiveConstitution', {}],
    ]);
  });

  it('a read the harness denies answers "Unknown resource", like a missing one', async () => {
    harnessExecute.mockResolvedValue({ status: 'denied', message: 'Insufficient capabilities' });
    const denied = await call('resources/read', { uri: 'lumibase://site_1/items/posts/i1' });
    harnessExecute.mockResolvedValue({ status: 'denied', message: 'NOT_FOUND: Item "nope" not found.' });
    const missing = await call('resources/read', { uri: 'lumibase://site_1/items/posts/nope' });
    expect((denied.body.error as { code: number }).code).toBe(-32602);
    expect((missing.body.error as { code: number }).code).toBe(-32602);
    expect((denied.body.error as { message: string }).message).toBe('Unknown resource: lumibase://site_1/items/posts/i1');
  });

  it('a URI for another site never reaches the harness', async () => {
    const { body } = await call('resources/read', { uri: 'lumibase://site_2/items/posts/i1' });
    expect((body.error as { code: number }).code).toBe(-32602);
    expect(harnessExecute).not.toHaveBeenCalled();
  });

  it('resources/templates/list hides templates the caller has no capability for', async () => {
    const { body } = await call('resources/templates/list');
    const templates = (body.result as { resourceTemplates: Array<{ uriTemplate: string }> }).resourceTemplates;
    // READER holds items:read but no schema:read.
    expect(templates.map((t) => t.uriTemplate)).toEqual([
      'lumibase://site_1/items/{collection}/{id}',
      'lumibase://site_1/constitution/active',
    ]);
  });

  it('an OAuth token without a read scope gets a step-up challenge instead of content', async () => {
    const oauth = { ...MEMBER, oauth: { scopes: [] as string[] } } as AuthPrincipal;
    const { status, body } = await call('resources/read', { uri: 'lumibase://site_1/items/posts/i1' }, oauth);
    expect(status).toBe(403);
    expect((body.errors as Array<{ code: string }>)[0]?.code).toBe('INSUFFICIENT_SCOPE');
    expect(harnessExecute).not.toHaveBeenCalled();
  });
});

describe('MCP resources on the 2026-07-28 revision', () => {
  beforeEach(() => {
    harnessExecute.mockReset();
    harnessExecute.mockResolvedValue({ status: 'executed', data: { item: { id: 'i1', data: { title: 'Hello' } } } });
  });

  it('server/discover lists the modern revision and the resources capability', async () => {
    const { status, body } = await modern('server/discover');
    expect(status).toBe(200);
    const result = body.result as Record<string, unknown>;
    expect(result.supportedVersions).toEqual(['2026-07-28']);
    // `subscribe` is modern only: resource subscriptions are a subscriptions/listen filter (#1363).
    expect((result.capabilities as Record<string, unknown>).resources).toEqual({ listChanged: true, subscribe: true });
    expect(result).toMatchObject({ resultType: 'complete', cacheScope: 'private', ttlMs: expect.any(Number) });
    expect((result._meta as Record<string, unknown>)['io.modelcontextprotocol/serverInfo']).toMatchObject({ name: 'lumibase-mcp' });
  });

  it('resources/read is the same governed read, with resultType and a zero TTL', async () => {
    const uri = 'lumibase://site_1/items/posts/i1';
    const { status, body } = await modern('resources/read', { uri });
    expect(status).toBe(200);
    expect(harnessExecute).toHaveBeenCalledWith('getItem', { collection: 'posts', id: 'i1' }, expect.any(Array), undefined, expect.any(Object));
    expect(body.result).toMatchObject({ resultType: 'complete', ttlMs: 0, cacheScope: 'private', contents: [{ uri }] });
  });

  it('list results carry cache hints scoped to the caller', async () => {
    const { body } = await modern('resources/templates/list');
    expect(body.result).toMatchObject({ resultType: 'complete', ttlMs: 30_000, cacheScope: 'private' });
  });

  it('a cross-site URI is still refused on the modern revision, without reaching the harness', async () => {
    const { status, body } = await modern('resources/read', { uri: 'lumibase://site_2/items/posts/i1' });
    expect(status).toBe(200);
    expect((body.error as { code: number }).code).toBe(-32602);
    expect(harnessExecute).not.toHaveBeenCalled();
  });

  it('an Mcp-Name that differs from params.uri is a 400 HeaderMismatch and reads nothing', async () => {
    const { status, body } = await modern('resources/read', { uri: 'lumibase://site_1/items/posts/i1' }, { 'mcp-name': 'lumibase://site_1/items/posts/other' });
    expect(status).toBe(400);
    expect((body.error as { code: number }).code).toBe(-32020);
    expect(harnessExecute).not.toHaveBeenCalled();
  });

  it('accepts a Base64-sentinel Mcp-Name', async () => {
    const uri = 'lumibase://site_1/items/posts/i1';
    const encoded = `=?base64?${btoa(uri)}?=`;
    const { status } = await modern('resources/read', { uri }, { 'mcp-name': encoded });
    expect(status).toBe(200);
  });

  it('an unsupported _meta version is a 400 with the supported list', async () => {
    const res = await buildApp(MEMBER, READER).request('/api/v1/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'mcp-protocol-version': '2099-01-01', 'mcp-method': 'resources/list' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'resources/list', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2099-01-01' } } }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: number; data: unknown } };
    expect(body.error).toMatchObject({ code: -32022, data: { supported: ['2026-07-28'], requested: '2099-01-01' } });
  });

  it('an unknown method is a 404 with a JSON-RPC body', async () => {
    const { status, body } = await modern('ping');
    expect(status).toBe(404);
    expect((body.error as { code: number }).code).toBe(-32601);
  });

  it('legacy requests keep their shape: no resultType, no cache hints', async () => {
    const { body } = await call('resources/templates/list');
    expect(body.result).not.toHaveProperty('resultType');
    expect(body.result).not.toHaveProperty('ttlMs');
  });
});

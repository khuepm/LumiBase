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

describe('MCP lumibase:// resources', () => {
  beforeEach(() => {
    harnessExecute.mockReset();
    harnessExecute.mockResolvedValue({ status: 'executed', data: { item: { id: 'i1', data: { title: 'Hello' } } } });
  });

  it('initialize advertises the resources capability', async () => {
    const { body } = await call('initialize');
    const result = body.result as { capabilities: Record<string, unknown> };
    expect(result.capabilities.resources).toEqual({ listChanged: false });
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

import type { Context } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import type { AppEnv, AuthPrincipal } from '../../env';
import {
  admitsAgentScopedRequest,
  AGENT_SCOPED_CREDENTIALS_FLAG,
  AGENT_SCOPED_ROUTES,
  agentNameForScope,
  agentScopeOf,
  matchAgentScopedRoute,
  runAccessFor,
  runAccessForTransport,
  type AgentScopedRoute,
} from '../agent-scoped-credential';

// The most dangerous answer: every principal resolves as an administrator, so a
// scoped key that reached the administrator branch would show.
vi.mock('../governed-capabilities', () => ({ resolveRequestCapabilities: async () => ({ controlPlaneAdmin: true }) }));

const ID = '[A-Za-z0-9_-]{1,64}';
const ROUTES: AgentScopedRoute[] = [
  { method: 'GET', pattern: /^\/api\/v1\/agent\/runs$/, op: 'list' },
  { method: 'GET', pattern: new RegExp(`^/api/v1/agent/runs/${ID}$`), op: 'read' },
];

const key = (apiKey: Record<string, unknown> = {}, auth: Partial<AuthPrincipal> = {}): AuthPrincipal => ({
  type: 'api_key',
  apiKeyId: 'key_1',
  roles: [],
  raw: {},
  apiKey: { scope: 'site', prefix: 'lbk_abc', agentScope: 'orchestra', metadata: {}, ...apiKey },
  ...auth,
});

describe('agentScopeOf (#1116)', () => {
  it('reads the scope of a site key that has one', () => {
    expect(agentScopeOf(key())).toBe('orchestra');
    expect(agentNameForScope('orchestra')).toBe('ext:orchestra');
  });

  it.each<[string, AuthPrincipal | undefined]>([
    ['no principal', undefined],
    ['a user session', key({}, { type: 'user' })],
    ['an anonymous principal', key({}, { type: 'anonymous' })],
    ['a principal without a key id', key({}, { apiKeyId: undefined })],
    ['a principal that is also a user', key({}, { userId: 'usr_1' })],
    ['an organization key', key({ scope: 'organization' })],
    ['a publishable key', key({ prefix: 'lbk_pub_abc' })],
    ['a key with no recorded prefix', key({ prefix: undefined })],
    ['a key without a scope', key({ agentScope: null })],
    ['a malformed scope', key({ agentScope: 'Orchestra' })],
    ['a scope with a trailing newline', key({ agentScope: 'orchestra\n' })],
    ['a scope only in metadata', key({ agentScope: null, metadata: { agentScope: 'evil', agent_scope: 'evil' } })],
  ])('is null for %s', (_name, auth) => {
    expect(agentScopeOf(auth)).toBeNull();
  });
});

describe('matchAgentScopedRoute (#1116)', () => {
  it('matches a listed method and path only', () => {
    expect(matchAgentScopedRoute('GET', '/api/v1/agent/runs', ROUTES)?.op).toBe('list');
    expect(matchAgentScopedRoute('GET', '/api/v1/agent/runs/run_1-a', ROUTES)?.op).toBe('read');
  });

  it.each([
    ['GET', '/api/v1/agent/runs/'],
    ['GET', '/api/v1/agent/runs/x/'],
    ['GET', '/api/v1/agent/runs/x/retry'],
    ['GET', '/api/v1/agent//runs'],
    ['GET', '//api/v1/agent/runs'],
    ['GET', '/api/v1/agent/runs/a%2Fb'],
    ['GET', '/api/v1/agent/runs/..'],
    ['GET', '/api/v1/agent/runs/x\n'],
    ['GET', '/api/v1/agent/runs?x=1'],
    ['GET', '/api/v1/agent/RUNS'],
    ['GET', '/x/api/v1/agent/runs'],
    ['GET', `/api/v1/agent/runs/${'a'.repeat(65)}`],
    ['get', '/api/v1/agent/runs'],
    ['HEAD', '/api/v1/agent/runs'],
    ['OPTIONS', '/api/v1/agent/runs'],
    ['POST', '/api/v1/agent/runs'],
  ])('refuses %s %j', (method, path) => {
    expect(matchAgentScopedRoute(method, path, ROUTES)).toBeNull();
  });
});

describe('admission (#1116)', () => {
  const context = (options: { path?: string; access?: { admin: boolean } | null; flags?: unknown; auth?: AuthPrincipal } = {}) => {
    const values: Record<string, unknown> = {
      auth: options.auth ?? key(),
      access: options.access === null ? undefined : (options.access ?? { admin: false }),
      releaseFlags: options.flags ?? new Map([[AGENT_SCOPED_CREDENTIALS_FLAG, { enabled: true }]]),
    };
    return {
      req: { method: 'GET', path: options.path ?? '/api/v1/agent/__test' },
      get: (name: string) => values[name],
    } as unknown as Context<AppEnv>;
  };
  // The table is closed at compile time; the test adds one row while it runs.
  const table = AGENT_SCOPED_ROUTES as AgentScopedRoute[];
  const withRoute = async (check: () => Promise<void>) => {
    table.push({ method: 'GET', pattern: /^\/api\/v1\/agent\/__test$/, op: 'test' });
    try {
      await check();
    } finally {
      table.pop();
    }
  };

  it('admits a scoped key on a listed route while the flag is on', () =>
    withRoute(async () => {
      expect(await admitsAgentScopedRequest(context())).toBe(true);
      expect(await runAccessFor(context())).toEqual({ kind: 'agent', scope: 'orchestra', apiKeyId: 'key_1' });
    }));

  it.each<[string, Parameters<typeof context>[0]]>([
    ['an unlisted route', { path: '/api/v1/agent/__other' }],
    ['an administrator grant', { access: { admin: true } }],
    ['no compiled access', { access: null }],
    ['the flag off', { flags: new Map([[AGENT_SCOPED_CREDENTIALS_FLAG, { enabled: false }]]) }],
    ['an unknown flag', { flags: new Map() }],
    ['a flag that cannot be read', { flags: { get: () => { throw new Error('store down'); } } }],
    ['a malformed scope', { auth: key({ agentScope: 'NOT-VALID' }) }],
  ])('refuses %s, and never falls back to the administrator branch', (_name, options) =>
    withRoute(async () => {
      expect(await admitsAgentScopedRequest(context(options))).toBe(false);
      expect(await runAccessFor(context(options))).toBeNull();
    }));

  it('gives an ordinary administrator the whole site', async () => {
    expect(await runAccessFor(context({ auth: { type: 'user', userId: 'usr_1', roles: [], raw: {} } }))).toEqual({ kind: 'admin' });
  });

  it('drops only the route condition for another transport', async () => {
    const mcp = '/api/v1/mcp';
    expect(await runAccessFor(context({ path: mcp }))).toBeNull();
    expect(await runAccessForTransport(context({ path: mcp }))).toMatchObject({ kind: 'agent', scope: 'orchestra' });
    expect(await runAccessForTransport(context({ path: mcp, access: { admin: true } }))).toBeNull();
    expect(await runAccessForTransport(context({ path: mcp, flags: new Map() }))).toBeNull();
  });
});

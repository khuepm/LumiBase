// @vitest-environment jsdom
/**
 * Settings → Developer → Connect your app. The page reads domains and API keys
 * through the SDK client and the API origin through `getApiBaseUrl()` (DoD
 * §2d, shell contracts C2/C6); it never handles tokens itself.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ApiKeyResource, DomainResource } from '@lumibase/sdk';
import type { ReactNode } from 'react';

const domainsList = vi.fn();
const keysList = vi.fn();
const keysCreate = vi.fn();
vi.mock('@/lib/api', () => ({
  getApiClient: () => ({
    domains: { list: domainsList },
    apiKeys: { list: keysList, create: keysCreate },
  }),
  getActiveSite: () => 'site_a',
}));
vi.mock('@/lib/api-base', () => ({ getApiBaseUrl: () => 'https://cms.example.test' }));
vi.mock('@tanstack/react-router', () => ({
  Link: (props: { to: string; className?: string; children?: ReactNode }) => (
    <a href={props.to} className={props.className}>
      {props.children}
    </a>
  ),
}));

import { ConnectAppPage, activeDomains, keyHasNoAccess, usablePublishableKeys } from '../connect-app-page';
import { buildConnectSnippets } from '../connect-snippets';

function domain(overrides: Partial<DomainResource>): DomainResource {
  return {
    id: 'dom_1',
    hostname: 'api.acme.test',
    kind: 'custom',
    isPrimary: false,
    status: 'active',
    statusReason: null,
    sslStatus: 'active',
    verification: { records: [] },
    verifiedAt: '2026-11-01T00:00:00.000Z',
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    ...overrides,
  };
}

function key(overrides: Partial<ApiKeyResource>): ApiKeyResource {
  return {
    id: 'key_1',
    siteId: 'site_a',
    name: 'Web app',
    description: null,
    prefix: 'lbk_pub_abcd',
    createdBy: null,
    rotatedAt: null,
    rotatedBy: null,
    expiresAt: null,
    revokedAt: null,
    revokedBy: null,
    lastUsedAt: null,
    lastUsedIp: null,
    lastUsedUserAgent: null,
    metadata: {},
    publishable: true,
    allowedOrigins: [],
    roles: [],
    policies: [],
    ...overrides,
  } as ApiKeyResource;
}

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ConnectAppPage />
    </QueryClientProvider>,
  );
}

function snippetText(): string {
  return Array.from(document.querySelectorAll('pre')).map((p) => p.textContent ?? '').join('\n');
}

beforeEach(() => {
  domainsList.mockReset();
  keysList.mockReset();
  keysCreate.mockReset();
});
afterEach(() => cleanup());

describe('buildConnectSnippets', () => {
  it('omits siteId for a host-resolved target', () => {
    const s = buildConnectSnippets({ url: 'https://api.acme.test/', apiKey: 'lbk_pub_x' });
    expect(s.javascript).toContain("createClient({ url: 'https://api.acme.test', apiKey: 'lbk_pub_x' })");
    expect(s.javascript).not.toContain('siteId');
    expect(s.curl).not.toContain('X-Lumi-Site');
  });

  it('names the site for a shared API host', () => {
    const s = buildConnectSnippets({ url: 'https://cms.example.test', apiKey: 'lbk_pub_x', siteId: 'site_a' });
    expect(s.javascript).toContain("siteId: 'site_a'");
    expect(s.curl).toContain("-H 'X-Lumi-Site: site_a'");
  });

  it('quotes values safely', () => {
    const s = buildConnectSnippets({ url: 'https://h.test', apiKey: "a'b" });
    expect(s.javascript).toContain("apiKey: 'a\\'b'");
    expect(s.curl).toContain(`'Authorization: Bearer a'\\''b'`);
  });
});

describe('helpers', () => {
  it('keeps active domains only, primary first', () => {
    const list = activeDomains([
      domain({ id: 'a', hostname: 'b.test' }),
      domain({ id: 'b', hostname: 'pending.test', status: 'verifying' }),
      domain({ id: 'c', hostname: 'primary.test', isPrimary: true }),
    ]);
    expect(list.map((d) => d.hostname)).toEqual(['primary.test', 'b.test']);
  });

  it('a key with no role and no policy has no access', () => {
    expect(keyHasNoAccess({ roles: [], policies: [] })).toBe(true);
    expect(keyHasNoAccess({ roles: [{ roleId: 'r', priority: 0 }], policies: [] })).toBe(false);
    expect(keyHasNoAccess({ roles: [], policies: [{ policyId: 'p', priority: 0 }] })).toBe(false);
  });

  it('keeps usable publishable keys only', () => {
    const now = Date.parse('2026-11-29T00:00:00.000Z');
    const list = usablePublishableKeys(
      [
        key({ id: 'ok' }),
        key({ id: 'secret', publishable: false }),
        key({ id: 'revoked', revokedAt: '2026-11-01T00:00:00.000Z' }),
        key({ id: 'expired', expiresAt: '2026-11-02T00:00:00.000Z' }),
      ],
      now,
    );
    expect(list.map((k) => k.id)).toEqual(['ok']);
  });
});

describe('ConnectAppPage', () => {
  it('defaults to a verified domain and a host-resolved snippet', async () => {
    domainsList.mockResolvedValue({ data: [domain({ isPrimary: true })] });
    keysList.mockResolvedValue({ data: [key({})] });
    renderPage();

    await waitFor(() => expect(snippetText()).toContain("url: 'https://api.acme.test'"));
    expect(snippetText()).toContain("apiKey: 'lbk_pub_abcd…'");
    expect(snippetText()).not.toContain('siteId');
  });

  it('falls back to the shared API URL with the site id when domains fail to load', async () => {
    domainsList.mockRejectedValue(new Error('forbidden'));
    keysList.mockResolvedValue({ data: [] });
    renderPage();

    expect(await screen.findByText('Domains could not be loaded; showing the shared API URL.')).toBeTruthy();
    expect(snippetText()).toContain("url: 'https://cms.example.test'");
    expect(snippetText()).toContain("siteId: 'site_a'");
    expect(snippetText()).toContain("apiKey: 'lbk_pub_…'");
  });

  it('creates a publishable key and puts the full token in the snippet', async () => {
    domainsList.mockResolvedValue({ data: [domain({})] });
    keysList.mockResolvedValue({ data: [] });
    keysCreate.mockImplementation(async () => {
      keysList.mockResolvedValue({ data: [key({ id: 'key_new', name: 'Mobile', prefix: 'lbk_pub_new1' })] });
      return { data: { ...key({ id: 'key_new', name: 'Mobile', prefix: 'lbk_pub_new1' }), token: 'lbk_pub_new1_full' } };
    });
    renderPage();

    fireEvent.change(await screen.findByLabelText('Key name'), { target: { value: 'Mobile' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create key' }));

    await waitFor(() => expect(snippetText()).toContain("apiKey: 'lbk_pub_new1_full'"));
    expect(keysCreate).toHaveBeenCalledWith({ name: 'Mobile', publishable: true, allowedOrigins: [] });
    expect(screen.getByRole('status').textContent).toContain('Key created');
    // A new key is unbound: the page says it cannot read yet and where to grant access.
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('has no role or policy yet');
    expect(alert.textContent).toContain('403');
    expect(alert.querySelector('a')?.getAttribute('href')).toBe('/access/api-keys');
  });

  it('shows no access warning for a key that already has a policy', async () => {
    domainsList.mockResolvedValue({ data: [domain({})] });
    keysList.mockResolvedValue({ data: [key({ policies: [{ policyId: 'pol_read', priority: 0 }] })] });
    renderPage();

    await waitFor(() => expect(snippetText()).toContain("apiKey: 'lbk_pub_abcd…'"));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('warns for an existing key with no role or policy', async () => {
    domainsList.mockResolvedValue({ data: [domain({})] });
    keysList.mockResolvedValue({ data: [key({})] });
    renderPage();

    expect((await screen.findByRole('alert')).textContent).toContain('cannot read anything');
  });
});

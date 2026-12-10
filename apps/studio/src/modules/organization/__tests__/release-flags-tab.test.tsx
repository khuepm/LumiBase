// @vitest-environment jsdom
/**
 * Organization → Release flags (#869 task 13): owners and admins set a
 * default for the organization's sites, other roles read it.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Organization, OrganizationReleaseFlag } from '@/lib/organization-api';
import { OrganizationReleaseFlags } from '../release-flags-tab';

const flag = (over: Partial<OrganizationReleaseFlag> = {}): OrganizationReleaseFlag => ({
  key: 'content-environments',
  description: 'Fork a site.',
  stage: 'dark',
  released: true,
  releasedBy: 'manifest',
  siteDefault: false,
  organizationValue: null,
  owner: '#853',
  removeBy: '2027-06-30',
  ...over,
});

const org = (role: Organization['role']): Organization => ({ id: 'org-1', name: 'Org', slug: 'org', role, settings: {} });

function renderTab(role: Organization['role'], flags: OrganizationReleaseFlag[]) {
  const api = { releaseFlags: { list: vi.fn().mockResolvedValue(flags), save: vi.fn().mockResolvedValue({}) } };
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <OrganizationReleaseFlags org={org(role)} api={api} scope={['test']} errorMessage={() => 'failed'} />
    </QueryClientProvider>,
  );
  return api;
}

afterEach(() => cleanup());

describe('OrganizationReleaseFlags', () => {
  it('lets an owner set and clear a default', async () => {
    const api = renderTab('owner', [flag()]);
    const toggle = (await screen.findByLabelText(/Default content-environments/)) as HTMLInputElement;
    expect(screen.getByText(/No organization default \(sites get off\)/)).toBeTruthy();
    fireEvent.click(toggle);
    await waitFor(() => expect(api.releaseFlags.save).toHaveBeenCalledWith('org-1', { 'content-environments': true }));
    expect(api.releaseFlags.list).toHaveBeenCalledWith('org-1');
  });

  it('offers to clear an existing default', async () => {
    const api = renderTab('admin', [flag({ organizationValue: true })]);
    fireEvent.click(await screen.findByText('Clear default'));
    await waitFor(() => expect(api.releaseFlags.save).toHaveBeenCalledWith('org-1', { 'content-environments': null }));
  });

  it('is read-only for members and billing', async () => {
    renderTab('billing', [flag({ organizationValue: true })]);
    const toggle = (await screen.findByLabelText(/Default content-environments/)) as HTMLInputElement;
    expect(toggle.disabled).toBe(true);
    expect(toggle.checked).toBe(true);
    expect(screen.queryByText('Clear default')).toBeNull();
  });
});

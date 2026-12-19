// @vitest-environment jsdom
/**
 * Users page (#1067): members who outrank a site administrator (organization
 * owner/admin, bootstrap) show their organization role and offer no edit or
 * remove action; a refused change shows the API's message.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';

const list = vi.fn();
const update = vi.fn();
vi.mock('@/lib/api', () => ({
  getApiClient: () => ({
    users: { list, update, delete: vi.fn(), invite: vi.fn() },
    roles: { list: async () => ({ data: [{ id: 'role-admin', name: 'Administrator' }, { id: 'role-member', name: 'Member' }] }) },
  }),
}));

import { UsersPage } from '../users-page';

const base = { firstName: null, lastName: null, avatar: null, status: 'active', lastSeenAt: null, joinedAt: '2026-11-01' };

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <UsersPage />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  list.mockReset();
  update.mockReset();
  list.mockResolvedValue({
    data: [
      { ...base, id: 'u-owner', email: 'owner@example.test', roleId: 'role-admin', organizationRole: 'owner', manageable: false },
      { ...base, id: 'u-member', email: 'member@example.test', roleId: 'role-member', organizationRole: null, manageable: true },
    ],
  });
});
afterEach(() => cleanup());

describe('UsersPage delegation', () => {
  it('marks organization owners and offers no actions on members the caller cannot manage', async () => {
    renderPage();
    const ownerRow = (await screen.findByText('owner@example.test')).closest('tr')!;
    expect(within(ownerRow).getByText('Organization owner')).toBeTruthy();
    expect(within(ownerRow).getByText('Managed by organization')).toBeTruthy();
    expect(within(ownerRow).queryAllByRole('button')).toHaveLength(0);

    const memberRow = screen.getByText('member@example.test').closest('tr')!;
    expect(within(memberRow).queryByText('Organization owner')).toBeNull();
    expect(within(memberRow).getAllByRole('button')).toHaveLength(2);
  });

  it('shows the API message when a change is refused', async () => {
    update.mockRejectedValue(new Error('This user also belongs to other sites.'));
    renderPage();
    const memberRow = (await screen.findByText('member@example.test')).closest('tr')!;
    fireEvent.click(within(memberRow).getAllByRole('button')[0]!);
    fireEvent.click(await screen.findByRole('button', { name: 'Save' }));
    expect((await screen.findByRole('alert')).textContent).toContain('also belongs to other sites');
  });
});

describe('UsersPage sortable headers (#1256 TB08)', () => {
  const emails = () =>
    screen.getAllByRole('row').slice(1).map((r) => within(r).queryByText(/@example\.test$/)?.textContent);

  it('sorts the loaded users by a header click and exposes the direction', async () => {
    renderPage();
    await screen.findByText('member@example.test');
    // Default: name (falling back to email) ascending.
    expect(emails()).toEqual(['member@example.test', 'owner@example.test']);
    expect(screen.getByRole('columnheader', { name: /User/ }).getAttribute('aria-sort')).toBe('ascending');

    fireEvent.click(screen.getByRole('button', { name: 'Role' }));
    expect(screen.getByRole('columnheader', { name: /Role/ }).getAttribute('aria-sort')).toBe('ascending');
    expect(emails()).toEqual(['owner@example.test', 'member@example.test']); // Administrator < Member

    fireEvent.click(screen.getByRole('button', { name: 'Role' }));
    expect(screen.getByRole('columnheader', { name: /Role/ }).getAttribute('aria-sort')).toBe('descending');
    expect(emails()).toEqual(['member@example.test', 'owner@example.test']);
    // Actions is not a sort control.
    expect(screen.queryByRole('button', { name: 'Actions' })).toBeNull();
  });
});


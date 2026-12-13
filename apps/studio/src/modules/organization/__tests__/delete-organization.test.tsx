// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { OrganizationSite } from '@/lib/organization-api';

vi.mock('@/lib/api', () => ({
  getActiveSite: () => '__default__',
  getApiClient: () => ({ orgs: {} }),
  getSessionGeneration: () => 0,
}));

import { DeleteOrganization } from '../page';

const site = (id: string, name: string): OrganizationSite => ({
  id,
  name,
  organizationId: 'org_a',
});

function show(
  sites: OrganizationSite[] | undefined,
  { canTransfer = false, busy = false } = {},
) {
  const remove = vi.fn(),
    openSites = vi.fn();
  render(
    <DeleteOrganization
      sites={sites}
      canTransfer={canTransfer}
      busy={busy}
      remove={remove}
      openSites={openSites}
    />,
  );
  return { remove, openSites };
}
const deleteButton = () =>
  screen.getByRole('button', { name: 'Delete organization' });

afterEach(cleanup);

describe('DeleteOrganization (#1054)', () => {
  it('names the blocking sites, explains the disabled button and links to Sites', () => {
    const { openSites } = show([
      site('__default__', 'LumiBase'),
      site('adoseapp', 'AdoseApp'),
      site('genuisapp', 'GenuisApp'),
    ]);
    const reason =
      'This organization still has 3 sites: LumiBase, AdoseApp, GenuisApp. You own no other organization to move them to, so they must be deleted in Sites first.';
    expect(deleteButton()).toBeDisabled();
    expect(deleteButton()).toHaveAccessibleDescription(reason);
    expect(deleteButton()).toHaveAttribute('title', reason);
    expect(screen.getByText(/Password sign-in needs at least one site/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Go to Sites' }));
    expect(openSites).toHaveBeenCalledOnce();
  });

  it('suggests moving sites when another owned organization exists, and caps the list', () => {
    show(
      Array.from({ length: 7 }, (_, i) => site(`s${i}`, `Site ${i}`)),
      { canTransfer: true },
    );
    expect(deleteButton()).toHaveAccessibleDescription(
      'This organization still has 7 sites: Site 0, Site 1, Site 2, Site 3, Site 4 and 2 more. Move or delete them in Sites before deleting the organization.',
    );
    expect(screen.queryByText(/Password sign-in/)).not.toBeInTheDocument();
  });

  it('uses the singular for one site', () => {
    show([site('__default__', 'LumiBase')], { canTransfer: true });
    expect(deleteButton()).toHaveAccessibleDescription(
      'This organization still has 1 site: LumiBase. Move or delete it in Sites before deleting the organization.',
    );
  });

  it('stays disabled while sites are loading, without a Sites link', () => {
    show(undefined);
    expect(deleteButton()).toBeDisabled();
    expect(deleteButton()).toHaveAccessibleDescription(
      'Checking which sites this organization still has…',
    );
    expect(screen.queryByRole('button', { name: 'Go to Sites' })).not.toBeInTheDocument();
  });

  it('enables delete once the organization has no sites', () => {
    const { remove } = show([]);
    expect(deleteButton()).toBeEnabled();
    expect(deleteButton()).not.toHaveAttribute('title');
    expect(screen.queryByRole('button', { name: 'Go to Sites' })).not.toBeInTheDocument();
    fireEvent.click(deleteButton());
    expect(remove).toHaveBeenCalledOnce();
  });
});

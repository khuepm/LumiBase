// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { Organization } from '@/lib/organization-api';

vi.mock('@/lib/api', () => ({
  getActiveSite: () => 'site_1',
  getApiClient: () => ({ orgs: {} }),
  getSessionGeneration: () => 0,
}));

import { TransferSite } from '../page';

const current: Organization = {
  id: 'org_a',
  name: 'Default',
  slug: 'default',
  role: 'owner',
  settings: {},
};
const site = { id: 'adoseapp', name: 'AdoseApp' };

function show(organizations: Organization[], onTransfer = vi.fn()) {
  render(
    <TransferSite
      site={site}
      currentOrgId={current.id}
      organizations={organizations}
      busy={false}
      onTransfer={onTransfer}
    />,
  );
  return onTransfer;
}

afterEach(cleanup);

describe('TransferSite ("Move to…")', () => {
  it('replaces the dropdown with a path to add an organization when there is only one', () => {
    show([current]);
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Transfer' })).not.toBeInTheDocument();
    expect(screen.getByText(/only organization/)).toBeInTheDocument();
    expect(
      screen.getByRole('link', { name: 'Create an organization' }),
    ).toHaveAttribute('href', expect.stringContaining('#1b-organizations'));
  });

  it('shows a disabled "No item" entry when the caller owns no other organization', () => {
    show([current, { ...current, id: 'org_b', name: 'Shared', role: 'admin' }]);
    const select = screen.getByRole('combobox', { name: 'Destination for AdoseApp' });
    expect(select).toBeDisabled();
    const options = within(select).getAllByRole('option');
    expect(options).toHaveLength(1);
    expect(options[0]).toHaveTextContent('No item');
    expect(options[0]).toBeDisabled();
    expect(select).toHaveAccessibleDescription(
      'You must own the destination organization to move a site there.',
    );
    expect(screen.queryByRole('button', { name: 'Transfer' })).not.toBeInTheDocument();
  });

  it('lists only owned destinations and transfers to the chosen one', () => {
    const owned = { ...current, id: 'org_c', name: 'GenuisOrg' };
    const onTransfer = show([
      current,
      owned,
      { ...current, id: 'org_b', name: 'Shared', role: 'member' },
    ]);
    const select = screen.getByRole('combobox', { name: 'Destination for AdoseApp' });
    expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual([
      'Move to…',
      'GenuisOrg',
    ]);
    fireEvent.change(select, { target: { value: 'org_c' } });
    fireEvent.click(screen.getByRole('button', { name: 'Transfer' }));
    expect(onTransfer).toHaveBeenCalledWith(owned);
  });
});

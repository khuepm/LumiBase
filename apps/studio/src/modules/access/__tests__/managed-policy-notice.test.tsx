// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: ReactNode }) => <a href="#">{children}</a>,
  useNavigate: () => vi.fn(),
  useParams: () => ({ id: 'pol_flags' }),
}));
vi.mock('@/components/lazy-monaco-editor', () => ({ default: () => null }));

import { ManagedPolicyNotice } from '../policy-detail';

describe('ManagedPolicyNotice (#358)', () => {
  it('shows the flags read-only and sends the user to the role', () => {
    render(
      <ManagedPolicyNotice
        policy={{ name: 'Role flags: Editors', adminAccess: false, appAccess: true }}
        roleId="role_editors"
      />,
    );
    expect(screen.getByText('Role flags: Editors')).toBeTruthy();
    expect(screen.getByText('Open the role')).toBeTruthy();
    expect(screen.getAllByText(/^(On|Off)$/).map((n) => n.textContent)).toEqual(['Off', 'On']);
    // No editor controls on a managed policy.
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByText('Delete')).toBeNull();
    expect(screen.queryByText('Add permission')).toBeNull();
  });
});

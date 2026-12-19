// @vitest-environment jsdom
import type { RoleDetail, RoleResource } from '@lumibase/sdk';
import { fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { RoleInheritancePanel } from '../role-detail';

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: ReactNode }) => <a href="#">{children}</a>,
  useNavigate: () => vi.fn(),
  useParams: () => ({ id: 'role_child' }),
}));

const base: RoleResource = {
  id: 'role_child',
  siteId: 'site_1',
  key: null,
  systemKey: null,
  name: 'Child',
  description: null,
  icon: null,
  parentId: null,
  adminAccess: false,
  appAccess: false,
};

const detail = (extra: Partial<RoleDetail> = {}): RoleDetail => ({
  ...base,
  policies: [],
  users: [],
  inherited: [],
  inheritance: { status: 'ok' },
  ...extra,
});

const props = {
  policyNames: new Map([['pol_read', 'Readers']]),
  onChange: vi.fn(),
  saving: false,
  error: null,
};

describe('RoleInheritancePanel', () => {
  it('lists the other roles as parent choices and reports the pick', () => {
    const onChange = vi.fn();
    render(
      <RoleInheritancePanel
        {...props}
        onChange={onChange}
        role={detail()}
        roles={[base, { ...base, id: 'role_parent', name: 'Parent' }]}
      />,
    );
    expect(screen.queryByRole('option', { name: 'Child' })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Parent role'), { target: { value: 'role_parent' } });
    expect(onChange).toHaveBeenCalledWith('role_parent');
    fireEvent.change(screen.getByLabelText('Parent role'), { target: { value: '' } });
    expect(onChange).toHaveBeenCalledWith(null);
  });

  it('never renders an empty dropdown: no other role shows a disabled entry and a way to add one', () => {
    render(<RoleInheritancePanel {...props} role={detail()} roles={[base]} />);
    const none = screen.getByRole('option', { name: /No item/ });
    expect(none).toBeDisabled();
    expect(screen.getByText('Create a role')).toBeInTheDocument();
  });

  it('shows which ancestor contributes which policy, and that flags do not inherit', () => {
    render(
      <RoleInheritancePanel
        {...props}
        role={detail({
          parentId: 'role_parent',
          inherited: [{ roleId: 'role_parent', name: 'Parent', depth: 1, policies: [{ policyId: 'pol_read', priority: 0 }] }],
        })}
        roles={[base, { ...base, id: 'role_parent', name: 'Parent' }]}
      />,
    );
    expect(screen.getByText('Readers')).toBeInTheDocument();
    expect(screen.getByText('level 1')).toBeInTheDocument();
    expect(screen.getByText(/Admin access and App access are never inherited/)).toBeInTheDocument();
  });

  it('says so when the tree is refused instead of looking inherited', () => {
    render(
      <RoleInheritancePanel
        {...props}
        role={detail({ parentId: 'role_parent', inheritance: { status: 'cycle' } })}
        roles={[base, { ...base, id: 'role_parent', name: 'Parent' }]}
      />,
    );
    expect(screen.getByRole('alert')).toHaveTextContent(/inherits nothing/);
  });

  it('offers no parent picker on the public role', () => {
    render(
      <RoleInheritancePanel
        {...props}
        role={detail({ systemKey: 'public' })}
        roles={[base, { ...base, id: 'role_parent', name: 'Parent' }]}
      />,
    );
    expect(screen.queryByLabelText('Parent role')).not.toBeInTheDocument();
    expect(screen.getByText(/cannot inherit/)).toBeInTheDocument();
  });
});

// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const logout = vi.fn(async () => undefined);
vi.mock('@/lib/api', () => ({ logout: () => logout() }));

import { NoAccessPage } from '../no-access-page';

/** QA 2026-12-19 AZ-03: an account without Studio access gets an explanation and a way out. */
describe('NoAccessPage', () => {
  afterEach(() => {
    cleanup();
    logout.mockClear();
  });

  it('explains the refusal and signs out to the prefixed login', async () => {
    const assign = vi.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...window.location, pathname: '/admin-a7f3c1/no-access', assign },
    });
    render(<NoAccessPage />);
    expect(screen.getByRole('heading', { name: 'No access to Studio' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/admin-a7f3c1/login'));
    expect(logout).toHaveBeenCalledTimes(1);
  });
});

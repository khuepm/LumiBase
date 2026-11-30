// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

import { AcceptInvitePage } from '../accept-invite-page';

/** Invited teammates set their first password from the invite email link. */

function fill(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

beforeEach(() => {
  window.history.replaceState({}, '', '/accept-invite?token=tok-123');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('AcceptInvitePage', () => {
  it('posts the token and password, then links to the admin login', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ data: { status: 'accepted', adminPath: '/lumi-abc123' } }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    render(<AcceptInvitePage />);
    fill('First name', 'Ada');
    fill('Password', 'Correct-Horse-Battery-9');
    fill('Confirm password', 'Correct-Horse-Battery-9');
    fireEvent.click(screen.getByRole('button', { name: /Activate account/ }));

    const link = await screen.findByRole('link', { name: /Go to sign in/ });
    expect(link.getAttribute('href')).toBe('/lumi-abc123/login');
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/v1/auth/accept-invite');
    expect(JSON.parse(init.body as string)).toEqual({
      token: 'tok-123',
      password: 'Correct-Horse-Battery-9',
      firstName: 'Ada',
    });
  });

  it('refuses mismatched passwords without calling the API', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    render(<AcceptInvitePage />);
    fill('Password', 'Correct-Horse-Battery-9');
    fill('Confirm password', 'Different-Horse-Battery-9');
    fireEvent.click(screen.getByRole('button', { name: /Activate account/ }));

    expect(screen.getByRole('alert').textContent).toMatch(/do not match/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shows the server message for a used or expired link', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({ errors: [{ code: 'INVALID_TOKEN', message: 'This invitation link is invalid, expired or already used.' }] }),
          { status: 400 },
        ),
      ),
    );

    render(<AcceptInvitePage />);
    fill('Password', 'Correct-Horse-Battery-9');
    fill('Confirm password', 'Correct-Horse-Battery-9');
    fireEvent.click(screen.getByRole('button', { name: /Activate account/ }));

    expect((await screen.findByRole('alert')).textContent).toMatch(/already used/);
  });

  it('explains a link without a token', () => {
    window.history.replaceState({}, '', '/accept-invite');
    render(<AcceptInvitePage />);
    expect(screen.getByRole('alert').textContent).toMatch(/incomplete/);
    expect(screen.queryByRole('button', { name: /Activate account/ })).toBeNull();
  });
});

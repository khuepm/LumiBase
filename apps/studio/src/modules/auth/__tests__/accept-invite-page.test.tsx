// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

import { getActiveSite } from '@/lib/api';
import { setRuntimeApiBaseUrl } from '@/lib/api-base';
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
  setRuntimeApiBaseUrl(null);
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

  it('names the site of the invitation, which a new browser does not know', async () => {
    const token = `h.${btoa(JSON.stringify({ sub: 'u1', siteId: 'acme' })).replace(/=+$/, '')}.s`;
    window.history.replaceState({}, '', `/accept-invite?token=${token}`);
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ data: { status: 'accepted', adminPath: null } }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    render(<AcceptInvitePage />);
    fill('Password', 'Correct-Horse-Battery-9');
    fill('Confirm password', 'Correct-Horse-Battery-9');
    fireEvent.click(screen.getByRole('button', { name: /Activate account/ }));

    await screen.findByRole('link', { name: /Go to sign in/ });
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(new Headers(init.headers).get('X-Lumi-Site')).toBe('acme');
    expect(getActiveSite()).toBe('acme');

    // The consent link for an existing account needs it as well.
    cleanup();
    window.history.replaceState({}, '', `/accept-invite?mode=join&token=${token}`);
    render(<AcceptInvitePage />);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    const [, join] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(new Headers(join.headers).get('X-Lumi-Site')).toBe('acme');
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

  it('calls the configured API origin on a split-origin deployment', async () => {
    setRuntimeApiBaseUrl('https://api.example.test');
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ data: { status: 'accepted', adminPath: null } }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    render(<AcceptInvitePage />);
    fill('Password', 'Correct-Horse-Battery-9');
    fill('Confirm password', 'Correct-Horse-Battery-9');
    fireEvent.click(screen.getByRole('button', { name: /Activate account/ }));

    await screen.findByRole('link', { name: /Go to sign in/ });
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://api.example.test/api/v1/auth/accept-invite');
  });
});

describe('AcceptInvitePage — join a site (existing account)', () => {
  beforeEach(() => {
    window.history.replaceState({}, '', '/accept-invite?mode=join&token=join-1');
  });

  function respond(...bodies: Array<[unknown, number]>) {
    const fetchMock = vi.fn();
    for (const [body, status] of bodies) {
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));
    }
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('previews on load and joins only when the owner confirms', async () => {
    const fetchMock = respond(
      [{ data: { siteName: 'Acme Docs', email: 'owner@example.test' } }, 200],
      [{ data: { status: 'joined', siteName: 'Acme Docs', adminPath: '/lumi-abc123' } }, 200],
    );

    render(<AcceptInvitePage />);
    const button = await screen.findByRole('button', { name: /Join Acme Docs/ });
    expect(screen.queryByLabelText('Password')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse((fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string)).toEqual({
      token: 'join-1',
      action: 'preview',
    });

    fireEvent.click(button);
    const link = await screen.findByRole('link', { name: /Go to sign in/ });
    expect(link.getAttribute('href')).toBe('/lumi-abc123/login');
    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(url).toBe('/api/v1/auth/site-invite');
    expect(JSON.parse(init.body as string)).toEqual({ token: 'join-1', action: 'accept' });
  });

  it('shows the server message for an invalid link and offers no join button', async () => {
    respond([{ errors: [{ code: 'INVALID_TOKEN', message: 'This invitation link is invalid or expired.' }] }, 400]);

    render(<AcceptInvitePage />);
    expect((await screen.findByRole('alert')).textContent).toMatch(/invalid or expired/);
    expect(screen.queryByRole('button')).toBeNull();
  });
});

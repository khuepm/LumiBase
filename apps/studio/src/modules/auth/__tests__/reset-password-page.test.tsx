// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

import { setRuntimeApiBaseUrl } from '@/lib/api-base';
import { ResetPasswordPage } from '../reset-password-page';

/** Multi-site accounts reset their password here, never on a site's own URL. */

function submit(password: string, confirm = password) {
  fireEvent.change(screen.getByLabelText('New password'), { target: { value: password } });
  fireEvent.change(screen.getByLabelText('Confirm password'), { target: { value: confirm } });
  fireEvent.click(screen.getByRole('button', { name: /Set new password/ }));
}

beforeEach(() => {
  window.history.replaceState({}, '', '/reset-password?site=site_b&token=tok-123');
});

afterEach(() => {
  cleanup();
  setRuntimeApiBaseUrl(null);
  vi.unstubAllGlobals();
});

describe('ResetPasswordPage', () => {
  it('posts the token with the site it is bound to', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: { status: 'reset' } }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    render(<ResetPasswordPage />);
    submit('Correct-Horse-Battery-9');

    expect(await screen.findByText(/Your password is changed/)).toBeTruthy();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/v1/auth/reset-password');
    expect((init.headers as Record<string, string>)['X-Lumi-Site']).toBe('site_b');
    expect(JSON.parse(init.body as string)).toEqual({ token: 'tok-123', password: 'Correct-Horse-Battery-9', realm: 'studio' });
  });

  it('calls the CMS origin when the Studio is hosted on another one', async () => {
    setRuntimeApiBaseUrl('https://api.example.test');
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: { status: 'reset' } }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    render(<ResetPasswordPage />);
    submit('Correct-Horse-Battery-9');

    expect(await screen.findByText(/Your password is changed/)).toBeTruthy();
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://api.example.test/api/v1/auth/reset-password');
  });

  it('refuses mismatched passwords without calling the API', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    render(<ResetPasswordPage />);
    submit('Correct-Horse-Battery-9', 'Different-Horse-Battery-9');

    expect(screen.getByRole('alert').textContent).toMatch(/do not match/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shows the server message for a used or expired link', async () => {
    const body = { errors: [{ code: 'INVALID_TOKEN', message: 'Reset link is invalid or has expired.' }] };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status: 400 })));

    render(<ResetPasswordPage />);
    submit('Correct-Horse-Battery-9');

    expect((await screen.findByRole('alert')).textContent).toMatch(/has expired/);
  });

  it('explains a link without a token', () => {
    window.history.replaceState({}, '', '/reset-password?site=site_b');
    render(<ResetPasswordPage />);
    expect(screen.getByRole('alert').textContent).toMatch(/incomplete/);
  });
});

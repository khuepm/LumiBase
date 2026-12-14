// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Link,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import enBundle from '@/locales/en/security.json';
import viBundle from '@/locales/vi/security.json';

/**
 * Settings → Security, TOTP section:
 *   - #1047: setup renders a locally drawn QR code from `otpauthUrl`, keeps the
 *     secret as a copyable fallback, and folds the raw URI away.
 *   - #1048: confirming enrolment adopts the TFA-verified session the server
 *     returns and never navigates away while the recovery codes are shown; a
 *     `403 TFA_REQUIRED` on the status read offers "sign in again with 2FA".
 *   - #1191: confirming shows a wait state, sends one request, and leaving
 *     before the recovery codes are saved has to be confirmed.
 */

// The other sections have their own tests; keep this one about TOTP.
vi.mock('../passkeys-section', () => ({ PasskeysSection: () => null }));
vi.mock('../sessions-section', () => ({ SESSIONS_QUERY_KEY: ['me-sessions'], SessionsSection: () => null }));
vi.mock('../change-password-section', () => ({ ChangePasswordSection: () => null }));
vi.mock('../delete-account-section', () => ({ DeleteAccountSection: () => null }));
vi.mock('../security-history-section', () => ({
  SECURITY_HISTORY_QUERY_KEY: ['me-security-history'],
  SecurityHistorySection: () => null,
}));

const OTPAUTH = 'otpauth://totp/LumiBase:admin%40example.test?secret=JBSWY3DPEHPK3PXP&issuer=LumiBase';

let assign: ReturnType<typeof vi.fn>;
let fetchMock: ReturnType<typeof vi.fn>;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const disabled = () => jsonResponse(200, { data: { enabled: false, enrolledAt: null, recoveryCodesRemaining: 0 } });

async function renderPage() {
  const api = await import('@/lib/api');
  const { SecuritySettingsPage } = await import('../security-page');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const root = createRootRoute({ component: () => <><Link to={'/other' as string}>Other page</Link><Outlet /></> });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: '/', component: SecuritySettingsPage }),
      createRoute({ getParentRoute: () => root, path: '/other', component: () => <p>Another screen</p> }),
    ]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  return api;
}

async function startSetup() {
  fireEvent.change(await screen.findByLabelText('Confirm password to begin setup'), { target: { value: 'pw' } });
  fireEvent.click(screen.getByRole('button', { name: 'Enable 2FA' }));
}

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  window.history.replaceState(null, '', '/admin-a7f3c1/settings/security');
  assign = vi.fn();
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { ...window.location, pathname: '/admin-a7f3c1/settings/security', search: '', assign },
  });
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('TOTP setup QR code (#1047)', () => {
  it('draws the QR code locally and keeps the secret as a fallback', async () => {
    fetchMock
      .mockResolvedValueOnce(disabled())
      .mockResolvedValueOnce(jsonResponse(200, { data: { secret: 'JBSWY3DPEHPK3PXP', otpauthUrl: OTPAUTH } }));
    await renderPage();
    await startSetup();

    const qr = await screen.findByRole('img', { name: 'QR code to scan with your authenticator app' });
    const src = qr.getAttribute('src') ?? '';
    expect(src.startsWith('data:image/svg+xml')).toBe(true);
    expect(decodeURIComponent(src)).toContain('<svg');
    // Encoded in the browser: the only requests are the two API calls.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [input] of fetchMock.mock.calls) expect(String(input)).toContain('/api/v1/me/tfa');

    expect(screen.getByTestId('totp-secret')).toHaveTextContent('JBSWY3DPEHPK3PXP');
    expect(screen.getByRole('button', { name: 'Copy secret' })).toBeInTheDocument();
    // The raw URI is folded away behind a disclosure.
    const uri = screen.getByText(OTPAUTH);
    expect(uri.closest('details')).not.toBeNull();
    expect(uri.closest('details')).not.toHaveAttribute('open');
  });
});

describe('TOTP enrolment keeps the session usable (#1048)', () => {
  it('stores the upgraded session and does not redirect while recovery codes are shown', async () => {
    fetchMock
      .mockResolvedValueOnce(disabled())
      .mockResolvedValueOnce(jsonResponse(200, { data: { secret: 'JBSWY3DPEHPK3PXP', otpauthUrl: OTPAUTH } }))
      .mockResolvedValueOnce(
        jsonResponse(200, {
          data: {
            recoveryCodes: ['aaaa-1111', 'bbbb-2222'],
            session: { token: 'verified-access', refreshToken: 'verified-refresh', refreshTokenExpiresAt: '2030-01-01T00:00:00.000Z' },
          },
        }),
      )
      .mockResolvedValue(jsonResponse(200, { data: { enabled: true, enrolledAt: '2026-11-27T00:00:00.000Z', recoveryCodesRemaining: 2 } }));
    const api = await renderPage();
    api.setActiveToken('password-only-access');
    api.setActiveRefreshToken('password-only-refresh');
    await startSetup();

    fireEvent.change(await screen.findByLabelText('Enter the 6-digit code'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm and enable' }));

    expect(await screen.findByText('aaaa-1111')).toBeInTheDocument();
    expect(api.getActiveToken()).toBe('verified-access');
    expect(api.getActiveRefreshToken()).toBe('verified-refresh');

    // The status refetch goes out with the new token.
    await waitFor(() => expect(screen.getByText(/Status: Enabled/)).toBeInTheDocument());
    const lastCall = fetchMock.mock.calls.at(-1)!;
    expect((lastCall[1] as RequestInit).headers).toMatchObject({ Authorization: 'Bearer verified-access' });

    // A stray 403 TFA_REQUIRED from elsewhere must not navigate off the codes.
    api.handleTfaRequired('verification_required');
    expect(assign).not.toHaveBeenCalled();
    expect(api.getActiveToken()).toBe('verified-access');
  });

  it('offers "sign in again with 2FA" when the status read answers TFA_REQUIRED', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(403, {
        errors: [{ code: 'TFA_REQUIRED', message: 'A two-factor verified session is required for this account.', details: { reason: 'verification_required' } }],
      }),
    );
    await renderPage();
    const button = await screen.findByRole('button', { name: 'Sign in again with 2FA' });
    expect(screen.queryByText(/Could not load two-factor status/)).not.toBeInTheDocument();

    fetchMock.mockResolvedValue(jsonResponse(200, { data: { ok: true } }));
    fireEvent.click(button);
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/admin-a7f3c1/login?tfa=verify'));
  });
});

describe('TOTP confirmation wait state and leaving (#1191)', () => {
  const SETUP = { data: { secret: 'JBSWY3DPEHPK3PXP', otpauthUrl: OTPAUTH } };
  const CONFIRMED = { data: { recoveryCodes: ['aaaa-1111', 'bbbb-2222'], session: null } };
  const enabled = () => jsonResponse(200, { data: { enabled: true, enrolledAt: '2026-12-13T00:00:00.000Z', recoveryCodesRemaining: 8 } });
  const refusal = (status: number, code: string) => jsonResponse(status, { errors: [{ code, message: `server: ${code}` }] });
  const jwt = (userId: string) => `h.${btoa(JSON.stringify({ userId }))}.s`;

  /** Route the API by method + path; confirm answers are released by the test. */
  let confirms: Array<{ resolve: (r: Response) => void; reject: (e: unknown) => void }>;
  let statusAnswer: () => Response;
  let regenerate: ReturnType<typeof vi.fn<(body: unknown) => Response>>;

  beforeEach(() => {
    confirms = [];
    statusAnswer = disabled;
    regenerate = vi.fn<(body: unknown) => Response>();
    fetchMock.mockImplementation((input: string, init?: RequestInit) => {
      if (input.endsWith('/tfa/setup')) return Promise.resolve(jsonResponse(200, SETUP));
      if (input.endsWith('/tfa/confirm')) {
        return new Promise<Response>((resolve, reject) => confirms.push({ resolve, reject }));
      }
      if (input.endsWith('/tfa/recovery-codes')) return Promise.resolve(regenerate(JSON.parse(String(init?.body))));
      return Promise.resolve(statusAnswer());
    });
  });

  const codeField = () => screen.getByLabelText('Enter the 6-digit code');
  const unloadBlocked = () => {
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };

  async function submitCode() {
    const api = await renderPage();
    api.setActiveToken(jwt('usr_1'));
    await startSetup();
    fireEvent.change(await screen.findByLabelText('Enter the 6-digit code'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm and enable' }));
    await waitFor(() => expect(confirms).toHaveLength(1));
  }
  const succeed = async () => {
    statusAnswer = enabled;
    await act(async () => confirms.at(-1)!.resolve(jsonResponse(200, CONFIRMED)));
    await screen.findByText('aaaa-1111');
  };

  it('tells the user to wait, with the field and button disabled', async () => {
    await submitCode();
    const button = await screen.findByRole('button', { name: 'Turning on…' });
    expect(button).toBeDisabled();
    expect(button.querySelector('svg.animate-spin')).not.toBeNull();
    expect(codeField()).toBeDisabled();
    const notice = screen.getByText(/Please wait and don't enter the code again/);
    expect(notice).toHaveAttribute('role', 'status');
    expect(notice).toHaveAttribute('aria-live', 'polite');
  });

  it('sends one request for repeated submits, even within one tick', async () => {
    await renderPage();
    await startSetup();
    const field = await screen.findByLabelText('Enter the 6-digit code');
    fireEvent.change(field, { target: { value: '123456' } });
    const form = field.closest('form')!;
    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    await screen.findByRole('button', { name: 'Turning on…' });
    fireEvent.submit(form);
    expect(confirms).toHaveLength(1);
  });

  it('shows a wrong code next to the field and lets the user retry', async () => {
    await submitCode();
    await act(async () => confirms[0]!.resolve(refusal(400, 'INVALID_CODE')));
    expect(await screen.findByRole('alert')).toHaveTextContent(/That code is not correct/);
    expect(codeField()).toBeEnabled();
    await waitFor(() => expect(codeField()).toHaveFocus());
    expect(unloadBlocked()).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Confirm and enable' }));
    await waitFor(() => expect(confirms).toHaveLength(2));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await succeed();
  });

  it.each([['SETUP_EXPIRED', 410], ['SETUP_SUPERSEDED', 409]])('goes back to the password step on %s', async (code, status) => {
    await submitCode();
    await act(async () => confirms[0]!.resolve(refusal(status, code)));
    expect(await screen.findByLabelText('Confirm password to begin setup')).toBeInTheDocument();
    expect(screen.queryByTestId('totp-secret')).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/Enter your password to start again/);
  });

  it('before a code is sent: outside clicks and Escape keep the step, leaving is free', async () => {
    await renderPage();
    await startSetup();
    await screen.findByTestId('totp-secret');
    fireEvent.click(document.body);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.getByTestId('totp-secret')).toBeInTheDocument();
    expect(unloadBlocked()).toBe(false);
    fireEvent.click(screen.getByText('Other page'));
    expect(await screen.findByText('Another screen')).toBeInTheDocument();
  });

  it('can be cancelled and started again', async () => {
    await renderPage();
    await startSetup();
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel setup' }));
    await startSetup();
    expect(await screen.findByTestId('totp-secret')).toBeInTheDocument();
  });

  it('while confirming: asks before navigating, and Escape or an outside click stays', async () => {
    await submitCode();
    fireEvent.click(document.body);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(codeField()).toBeInTheDocument();
    expect(unloadBlocked()).toBe(true);

    for (const dismiss of [
      (dialog: HTMLElement) => fireEvent.keyDown(dialog, { key: 'Escape' }),
      (dialog: HTMLElement) => fireEvent.click(dialog.parentElement!),
    ]) {
      fireEvent.click(screen.getByText('Other page'));
      const dialog = await screen.findByRole('alertdialog');
      expect(dialog).toHaveTextContent(/still being turned on/);
      await waitFor(() => expect(screen.getByRole('button', { name: 'Stay on this page' })).toHaveFocus());
      dismiss(dialog);
      await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
      expect(screen.queryByText('Another screen')).not.toBeInTheDocument();
    }
    await succeed();
  });

  it('asks before leaving unsaved recovery codes, and stops asking once they are saved', async () => {
    await submitCode();
    await succeed();
    await waitFor(() => expect(screen.getByRole('group', { name: /Save these recovery codes/ })).toHaveFocus());
    expect(unloadBlocked()).toBe(true);
    fireEvent.click(screen.getByText('Other page'));
    expect(await screen.findByRole('alertdialog')).toHaveTextContent(/not saved your recovery codes/);
    fireEvent.click(screen.getByRole('button', { name: 'Stay on this page' }));
    expect(screen.getByText('aaaa-1111')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'I have saved these codes' }));
    await waitFor(() => expect(unloadBlocked()).toBe(false));
    expect(screen.queryByText(/may not be saved/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('Other page'));
    expect(await screen.findByText('Another screen')).toBeInTheDocument();
  });

  it('after a reload that lost the codes, offers a new set', async () => {
    await submitCode();
    await succeed();
    cleanup(); // the tab was reloaded with the codes unsaved
    await renderPage();
    expect(await screen.findByText(/your recovery codes may not be saved/)).toBeInTheDocument();

    regenerate.mockReturnValueOnce(refusal(401, 'INVALID_CODE'));
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'pw' } });
    fireEvent.change(screen.getByLabelText('New code from your authenticator app'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create new recovery codes' }));
    expect(await screen.findByText(/was already used/)).toBeInTheDocument();

    regenerate.mockReturnValueOnce(jsonResponse(200, { data: { recoveryCodes: ['cccc-3333'] } }));
    fireEvent.change(screen.getByLabelText('New code from your authenticator app'), { target: { value: '654321' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create new recovery codes' }));
    expect(await screen.findByText('cccc-3333')).toBeInTheDocument();
    expect(regenerate).toHaveBeenLastCalledWith({ password: 'pw', code: '654321' });
    fireEvent.click(screen.getByRole('button', { name: 'I have saved these codes' }));

    cleanup();
    await renderPage();
    await screen.findByText(/Status: Enabled/);
    expect(screen.queryByText(/may not be saved/)).not.toBeInTheDocument();
  });

  it('recognises that 2FA went on when only the answer was lost', async () => {
    await submitCode();
    statusAnswer = enabled;
    await act(async () => confirms[0]!.reject(new TypeError('Failed to fetch')));
    expect(await screen.findByText(/your recovery codes may not be saved/)).toBeInTheDocument();
    expect(screen.queryByTestId('totp-secret')).not.toBeInTheDocument();
  });

  it('keeps the setup for a retry when the request never arrived', async () => {
    await submitCode();
    await act(async () => confirms[0]!.reject(new TypeError('Failed to fetch')));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Could not reach the server/);
    expect(codeField()).toBeEnabled();
  });

  it('has every string in both shipped locales', () => {
    const keys = (node: object, prefix = ''): string[] =>
      Object.entries(node).flatMap(([k, v]) => (typeof v === 'string' ? [`${prefix}${k}`] : keys(v as object, `${prefix}${k}.`)));
    expect(keys(viBundle).sort()).toEqual(keys(enBundle).sort());
  });
});

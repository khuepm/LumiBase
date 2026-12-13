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

/**
 * Settings → Security → Passkeys (#735): list, add (password step-up → browser
 * prompt → register), rename, remove; hidden "add" inside the desktop shell.
 * #1191: a wait state while the passkey is stored, no leaving with unsaved
 * recovery codes, and a new set when they were lost.
 */

const pk = vi.hoisted(() => ({
  supported: true,
  createPasskey: vi.fn(),
}));

vi.mock('@/lib/passkeys', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/passkeys')>();
  return {
    ...actual,
    passkeysSupported: () => pk.supported,
    createPasskey: pk.createPasskey,
  };
});

const { PasskeysSection } = await import('../passkeys-section');

function renderSection() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const root = createRootRoute({ component: () => <><Link to={'/other' as string}>Other page</Link><Outlet /></> });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: '/', component: PasskeysSection }),
      createRoute({ getParentRoute: () => root, path: '/other', component: () => <p>Another screen</p> }),
    ]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  return render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
}

function jsonResponse(status: number, body: unknown): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}

const list = (passkeys: unknown[], extra: Record<string, unknown> = {}) =>
  jsonResponse(200, { data: { passkeys, recoveryCodesRemaining: 8, totpEnabled: false, available: true, ...extra } });

const row = {
  id: 'pk_1',
  name: 'Work laptop',
  createdAt: '2026-11-01T10:00:00.000Z',
  lastUsedAt: null,
  transports: ['internal'],
  backedUp: true,
  deviceType: 'multiDevice',
};

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  pk.supported = true;
  pk.createPasskey.mockReset();
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('PasskeysSection', () => {
  it('lists passkeys with their sync state', async () => {
    fetchMock.mockResolvedValueOnce(list([row]));
    renderSection();
    expect(await screen.findByText('Work laptop')).toBeInTheDocument();
    expect(screen.getByText(/Synced/)).toBeInTheDocument();
    expect(screen.getByText('8 recovery codes remaining.')).toBeInTheDocument();
  });

  it('adds a passkey: password step-up, browser prompt, then shows the recovery codes once', async () => {
    fetchMock
      .mockResolvedValueOnce(list([]))
      .mockResolvedValueOnce(jsonResponse(200, { data: { ceremonyId: 'cer_0123456789abcdef', options: { challenge: 'c' } } }))
      .mockResolvedValueOnce(jsonResponse(201, { data: { passkey: row, recoveryCodes: ['AAAA-BBBB', 'CCCC-DDDD'] } }))
      .mockResolvedValue(list([row]));
    pk.createPasskey.mockResolvedValue({ id: 'cred', rawId: 'cred', type: 'public-key', response: {} });
    renderSection();

    fireEvent.click(await screen.findByRole('button', { name: 'Add a passkey' }));
    fireEvent.change(screen.getByLabelText('Name (optional)'), { target: { value: 'Work laptop' } });
    fireEvent.change(screen.getByLabelText('Confirm password'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));

    expect(await screen.findByText('AAAA-BBBB')).toBeInTheDocument();
    expect(pk.createPasskey).toHaveBeenCalledWith({ challenge: 'c' });
    const [optionsUrl, optionsInit] = fetchMock.mock.calls[1]!;
    expect(String(optionsUrl)).toMatch(/\/api\/v1\/me\/passkeys\/registration-options$/);
    expect(JSON.parse(optionsInit.body as string)).toEqual({ password: 'pw' });
    const [, registerInit] = fetchMock.mock.calls[2]!;
    expect(JSON.parse(registerInit.body as string)).toMatchObject({ ceremonyId: 'cer_0123456789abcdef', name: 'Work laptop' });
  });

  it('a first passkey adopts the TFA-verified session the server returns (#1048)', async () => {
    const api = await import('@/lib/api');
    api.setActiveToken('password-only');
    fetchMock
      .mockResolvedValueOnce(list([]))
      .mockResolvedValueOnce(jsonResponse(200, { data: { ceremonyId: 'cer_0123456789abcdef', options: {} } }))
      .mockResolvedValueOnce(jsonResponse(201, {
        data: { passkey: row, recoveryCodes: ['AAAA-BBBB'], session: { token: 'verified-access', refreshToken: 'verified-refresh' } },
      }))
      .mockResolvedValue(list([row]));
    pk.createPasskey.mockResolvedValue({ id: 'cred', rawId: 'cred', type: 'public-key', response: {} });
    renderSection();

    fireEvent.click(await screen.findByRole('button', { name: 'Add a passkey' }));
    fireEvent.change(screen.getByLabelText('Confirm password'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));

    expect(await screen.findByText('AAAA-BBBB')).toBeInTheDocument();
    expect(api.getActiveToken()).toBe('verified-access');
    expect(api.getActiveRefreshToken()).toBe('verified-refresh');
    api.clearActiveToken();
  });

  it('a TFA_REQUIRED answer offers "sign in again with 2FA" instead of a generic error', async () => {
    const tfaRequired = {
      ok: false,
      status: 403,
      clone() {
        return this;
      },
      json: async () => ({
        errors: [{ code: 'TFA_REQUIRED', message: 'A two-factor verified session is required for this account.', details: { reason: 'verification_required' } }],
      }),
    } as unknown as Response;
    fetchMock.mockResolvedValueOnce(list([])).mockResolvedValueOnce(tfaRequired);
    renderSection();

    fireEvent.click(await screen.findByRole('button', { name: 'Add a passkey' }));
    fireEvent.change(screen.getByLabelText('Confirm password'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));

    expect(await screen.findByRole('button', { name: 'Sign in again with 2FA' })).toBeInTheDocument();
    expect(screen.queryByText('A two-factor verified session is required for this account.')).not.toBeInTheDocument();
    expect(pk.createPasskey).not.toHaveBeenCalled();
  });

  it('reports a cancelled browser prompt without registering', async () => {
    fetchMock
      .mockResolvedValueOnce(list([]))
      .mockResolvedValueOnce(jsonResponse(200, { data: { ceremonyId: 'cer_0123456789abcdef', options: {} } }));
    const cancelled = Object.assign(new Error('The operation either timed out or was not allowed.'), { name: 'NotAllowedError' });
    pk.createPasskey.mockRejectedValue(cancelled);
    renderSection();

    fireEvent.click(await screen.findByRole('button', { name: 'Add a passkey' }));
    fireEvent.change(screen.getByLabelText('Confirm password'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('cancelled or timed out');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('renames and removes with a password', async () => {
    fetchMock.mockResolvedValueOnce(list([row]));
    renderSection();
    fireEvent.click(await screen.findByRole('button', { name: 'Rename' }));
    fireEvent.change(screen.getByLabelText('Passkey name'), { target: { value: 'Old Mac' } });
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { data: { ...row, name: 'Old Mac' } })).mockResolvedValue(list([row]));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(true));
    const patch = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH')!;
    expect(String(patch[0])).toMatch(/\/api\/v1\/me\/passkeys\/pk_1$/);
    expect(JSON.parse(patch[1].body as string)).toEqual({ name: 'Old Mac' });

    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    fireEvent.change(screen.getByLabelText('Password to confirm removal'), { target: { value: 'pw' } });
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { data: { deleted: true, signedOut: true } })).mockResolvedValue(list([]));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm remove' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('every session was signed out');
    const del = fetchMock.mock.calls.find(([, init]) => init?.method === 'DELETE')!;
    expect(JSON.parse(del[1].body as string)).toEqual({ password: 'pw' });
  });

  it('inside the desktop shell, explains instead of offering to add', async () => {
    pk.supported = false;
    fetchMock.mockResolvedValueOnce(list([row]));
    renderSection();
    expect(await screen.findByText(/desktop app cannot create one/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add a passkey' })).toBeNull();
    // Existing passkeys can still be managed.
    expect(await screen.findByRole('button', { name: 'Remove' })).toBeInTheDocument();
  });

  it('explains when the server cannot serve passkeys for this origin', async () => {
    fetchMock.mockResolvedValueOnce(list([], { available: false }));
    renderSection();
    expect(await screen.findByText(/WEBAUTHN_ORIGINS/)).toBeInTheDocument();
  });
});

describe('PasskeysSection — saving and recovery codes (#1191)', () => {
  const jwt = (userId: string) => `h.${btoa(JSON.stringify({ userId }))}.s`;
  const OPTIONS = { data: { ceremonyId: 'cer_0123456789abcdef', options: { challenge: 'c' } } };
  let register: Array<{ resolve: (r: Response) => void; reject: (e: unknown) => void }>;
  let listAnswer: () => Response;
  let regenerate: ReturnType<typeof vi.fn<(body: unknown) => Response>>;

  beforeEach(async () => {
    (await import('@/lib/api')).setActiveToken(jwt('usr_1'));
    register = [];
    listAnswer = () => list([], { recoveryCodesRemaining: 0 });
    regenerate = vi.fn<(body: unknown) => Response>();
    pk.createPasskey.mockResolvedValue({ id: 'cred', rawId: 'cred', type: 'public-key', response: {} });
    fetchMock.mockImplementation((input: string, init?: RequestInit) => {
      if (input.endsWith('/registration-options')) return Promise.resolve(jsonResponse(200, OPTIONS));
      if (input.endsWith('/passkeys/recovery-codes')) return Promise.resolve(regenerate(JSON.parse(String(init?.body))));
      if (input.endsWith('/me/passkeys') && init?.method === 'POST') {
        return new Promise<Response>((resolve, reject) => register.push({ resolve, reject }));
      }
      return Promise.resolve(listAnswer());
    });
  });

  const unloadBlocked = () => {
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };

  async function startAdding() {
    renderSection();
    fireEvent.click(await screen.findByRole('button', { name: 'Add a passkey' }));
    fireEvent.change(screen.getByLabelText('Confirm password'), { target: { value: 'pw' } });
    const form = screen.getByLabelText('Confirm password').closest('form')!;
    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    await waitFor(() => expect(register).toHaveLength(1));
  }
  const answer = async (codes: string[] | null) => {
    listAnswer = () => list([row], { recoveryCodesRemaining: codes?.length ?? 0 });
    await act(async () => register[0]!.resolve(jsonResponse(201, { data: { passkey: row, recoveryCodes: codes } })));
  };

  it('says to wait while the passkey is stored, once, and asks before leaving', async () => {
    await startAdding();
    expect(fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/registration-options'))).toHaveLength(1);
    const notice = await screen.findByText(/Saving your passkey/);
    expect(notice).toHaveAttribute('role', 'status');
    expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled();
    expect(screen.getByLabelText('Confirm password')).toBeDisabled();
    expect(unloadBlocked()).toBe(true);

    fireEvent.click(screen.getByText('Other page'));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent(/still being saved/);
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(screen.queryByText('Another screen')).not.toBeInTheDocument();
    await answer(['AAAA-BBBB']);
    expect(await screen.findByText('AAAA-BBBB')).toBeInTheDocument();
  });

  it('keeps the recovery codes until they are saved', async () => {
    await startAdding();
    await answer(['AAAA-BBBB']);
    await screen.findByText('AAAA-BBBB');
    expect(unloadBlocked()).toBe(true);
    fireEvent.click(screen.getByText('Other page'));
    expect(await screen.findByRole('alertdialog')).toHaveTextContent(/not saved your recovery codes/);
    fireEvent.click(screen.getByRole('button', { name: 'Stay on this page' }));
    expect(screen.getByText('AAAA-BBBB')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'I have saved these codes' }));
    await waitFor(() => expect(unloadBlocked()).toBe(false));
    fireEvent.click(screen.getByText('Other page'));
    expect(await screen.findByText('Another screen')).toBeInTheDocument();
  });

  it('does not ask when the passkey brings no new codes', async () => {
    listAnswer = () => list([row], { recoveryCodesRemaining: 8 });
    await startAdding();
    await answer(null);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add a passkey' })).toBeInTheDocument());
    expect(unloadBlocked()).toBe(false);
    cleanup();
    renderSection();
    await screen.findByText('Work laptop');
    expect(screen.queryByText(/may not be saved/)).not.toBeInTheDocument();
  });

  it('offers a new set after a reload that lost the codes', async () => {
    await startAdding();
    await answer(['AAAA-BBBB']);
    await screen.findByText('AAAA-BBBB');
    cleanup();
    renderSection();
    expect(await screen.findByText(/your recovery codes may not be saved/)).toBeInTheDocument();
    expect(screen.queryByLabelText('New code from your authenticator app')).not.toBeInTheDocument();

    regenerate.mockReturnValueOnce(jsonResponse(403, { errors: [{ code: 'PASSKEY_SESSION_REQUIRED', message: 'x' }] }));
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create new recovery codes' }));
    expect(await screen.findByText(/sign in again with your passkey/)).toBeInTheDocument();

    regenerate.mockReturnValueOnce(jsonResponse(200, { data: { recoveryCodes: ['EEEE-FFFF'] } }));
    fireEvent.click(screen.getByRole('button', { name: 'Create new recovery codes' }));
    expect(await screen.findByText('EEEE-FFFF')).toBeInTheDocument();
    expect(regenerate).toHaveBeenLastCalledWith({ password: 'pw' });
    fireEvent.click(screen.getByRole('button', { name: 'I have saved these codes' }));
    cleanup();
    renderSection();
    await screen.findByText('Work laptop');
    expect(screen.queryByText(/may not be saved/)).not.toBeInTheDocument();
  });

  it('when the answer is lost, keeps the reminder if the passkey was stored', async () => {
    await startAdding();
    listAnswer = () => list([row], { recoveryCodesRemaining: 8 });
    await act(async () => register[0]!.reject(new TypeError('Failed to fetch')));
    expect(await screen.findByText(/Could not reach the server/)).toBeInTheDocument();
    expect(await screen.findByText(/your recovery codes may not be saved/)).toBeInTheDocument();
  });

  it('a TOTP reminder does not show up here', async () => {
    localStorage.setItem('lumibase.tfa.recovery-unsaved.totp', 'usr_1');
    listAnswer = () => list([row]);
    renderSection();
    await screen.findByText('Work laptop');
    expect(screen.queryByText(/may not be saved/)).not.toBeInTheDocument();
  });

  it('marking TOTP codes unsaved does not erase a pending passkey reminder', async () => {
    const { markRecoveryCodesUnsaved, clearRecoveryCodesUnsaved } = await import(
      '../recovery-codes-unsaved'
    );
    markRecoveryCodesUnsaved('passkey');
    markRecoveryCodesUnsaved('totp');
    clearRecoveryCodesUnsaved('totp');
    expect(localStorage.getItem('lumibase.tfa.recovery-unsaved.passkey')).not.toBeNull();
    expect(localStorage.getItem('lumibase.tfa.recovery-unsaved.totp')).toBeNull();
  });
});

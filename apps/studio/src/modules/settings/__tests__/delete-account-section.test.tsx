// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

/**
 * Settings → Security → Delete account (#1049): the preflight decides which
 * fields the dialog asks for, the typed email gates the button, blockers
 * disable it, and a successful deletion signs the Studio out.
 */

const m = vi.hoisted(() => ({
  supported: true,
  promptPasskey: vi.fn(),
  handleUnauthorized: vi.fn(),
}));

vi.mock('@/lib/passkeys', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/passkeys')>()),
  passkeysSupported: () => m.supported,
  promptPasskey: m.promptPasskey,
}));
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  handleUnauthorized: m.handleUnauthorized,
}));

const { DeleteAccountSection } = await import('../delete-account-section');

const EMAIL = 'ann@example.com';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const preflight = (over: Record<string, unknown> = {}) =>
  jsonResponse(200, {
    data: {
      email: EMAIL,
      password: true,
      secondFactors: [],
      recoveryCodes: false,
      blockers: [],
      reauthAvailable: true,
      ...over,
    },
  });

let fetchMock: ReturnType<typeof vi.fn>;

function renderSection() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <DeleteAccountSection />
    </QueryClientProvider>,
  );
}

async function openDialog() {
  const start = await screen.findByRole('button', { name: /Delete account/ });
  await waitFor(() => expect(start).toBeEnabled());
  fireEvent.click(start);
  return screen.findByRole('alertdialog');
}

const lastBody = () => JSON.parse(String((fetchMock.mock.calls.at(-1)![1] as RequestInit).body)) as Record<string, unknown>;

beforeEach(() => {
  m.supported = true;
  m.promptPasskey.mockReset();
  m.handleUnauthorized.mockReset();
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  vi.useFakeTimers({ shouldAdvanceTime: true });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('DeleteAccountSection', () => {
  it('offers a data download before deletion', async () => {
    fetchMock.mockResolvedValueOnce(preflight()).mockResolvedValueOnce(jsonResponse(200, { data: {} }));
    renderSection();
    fireEvent.click(await screen.findByRole('button', { name: 'Download my data' }));
    await waitFor(() => expect(String(fetchMock.mock.calls.at(-1)![0])).toContain('/api/v1/me/data-export'));
  });

  it('keeps the button disabled until the typed email matches, then deletes and signs out', async () => {
    fetchMock.mockResolvedValueOnce(preflight());
    renderSection();
    await openDialog();

    // No second factor enrolled: no code field.
    expect(screen.queryByLabelText('Authenticator code')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'pw' } });
    const submit = screen.getByRole('button', { name: 'Delete my account' });
    fireEvent.change(screen.getByLabelText('Account email'), { target: { value: 'someone@else.com' } });
    expect(submit).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Account email'), { target: { value: ` ${EMAIL.toUpperCase()} ` } });
    expect(submit).toBeEnabled();

    fetchMock.mockResolvedValueOnce(jsonResponse(200, { data: { status: 'deleted' } }));
    fireEvent.click(submit);

    expect(await screen.findByText(/Your account was deleted/)).toBeInTheDocument();
    const [input, init] = fetchMock.mock.calls.at(-1)!;
    expect(String(input)).toContain('/api/v1/me/delete');
    expect((init as RequestInit).method).toBe('POST');
    // An email input trims its value; the server compares case-insensitively.
    expect(lastBody()).toEqual({ confirmEmail: EMAIL.toUpperCase(), password: 'pw' });

    await vi.advanceTimersByTimeAsync(1600);
    expect(m.handleUnauthorized).toHaveBeenCalledTimes(1);
  });

  it('asks for the TOTP code only when TOTP is enrolled, and can switch to a recovery code', async () => {
    fetchMock.mockResolvedValueOnce(preflight({ secondFactors: ['totp'], recoveryCodes: true }));
    renderSection();
    await openDialog();

    fireEvent.change(screen.getByLabelText('Account email'), { target: { value: EMAIL } });
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'pw' } });
    const submit = screen.getByRole('button', { name: 'Delete my account' });
    expect(submit).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Authenticator code'), { target: { value: '123456' } });
    expect(submit).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'Use a recovery code instead' }));
    fireEvent.change(screen.getByLabelText('Recovery code'), { target: { value: 'AAAA-BBBB-CCCC' } });
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { data: { status: 'deleted' } }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete my account' }));
    await screen.findByText(/Your account was deleted/);
    expect(lastBody()).toEqual({ confirmEmail: EMAIL, password: 'pw', recoveryCode: 'AAAA-BBBB-CCCC' });
  });

  it('shows the server error and stays signed in when the password is wrong', async () => {
    fetchMock.mockResolvedValueOnce(preflight());
    renderSection();
    await openDialog();
    fireEvent.change(screen.getByLabelText('Account email'), { target: { value: EMAIL } });
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'nope' } });
    fetchMock.mockResolvedValueOnce(
      jsonResponse(401, { errors: [{ code: 'INVALID_CREDENTIALS', message: 'Current password is incorrect.' }] }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Delete my account' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Current password is incorrect.');
    expect(m.handleUnauthorized).not.toHaveBeenCalled();
  });

  it('confirms a passwordless account with a passkey only', async () => {
    fetchMock.mockResolvedValueOnce(preflight({ password: false, secondFactors: ['webauthn'] }));
    renderSection();
    await openDialog();
    expect(screen.queryByLabelText('Current password')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete my account' })).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Account email'), { target: { value: EMAIL } });
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, { data: { ceremonyId: 'c'.repeat(24), options: { challenge: 'x' } } }))
      .mockResolvedValueOnce(jsonResponse(200, { data: { status: 'deleted' } }));
    m.promptPasskey.mockResolvedValue({ id: 'cred', rawId: 'cred', type: 'public-key', response: {} });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm with passkey and delete' }));

    await screen.findByText(/Your account was deleted/);
    expect(String(fetchMock.mock.calls[1]![0])).toContain('/api/v1/me/delete/passkey-options');
    expect(lastBody()).toMatchObject({ confirmEmail: EMAIL, passkey: { ceremonyId: 'c'.repeat(24) } });
    expect(lastBody()).not.toHaveProperty('password');
  });

  it('disables deletion and explains why when the account is the last owner or admin', async () => {
    fetchMock.mockResolvedValueOnce(preflight({
      blockers: [{ code: 'LAST_ORGANIZATION_OWNER', ids: ['org_1'] }, { code: 'LAST_SITE_ADMIN', ids: ['site_a'] }],
    }));
    renderSection();
    expect(await screen.findByText(/last owner of an organization/)).toBeInTheDocument();
    expect(screen.getByText(/last administrator of a site/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Delete account/ })).toBeDisabled();
  });

  it('explains that an SSO account cannot re-authenticate here', async () => {
    fetchMock.mockResolvedValueOnce(preflight({ password: false, reauthAvailable: false }));
    renderSection();
    expect(await screen.findByText(/external identity provider/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Delete account/ })).toBeDisabled();
  });
});

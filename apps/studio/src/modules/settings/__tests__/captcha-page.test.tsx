// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import i18next from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import { CaptchaSettingsPage, parseHostnames } from '../captcha-page';
import { CAPTCHA_NS } from '../captcha-i18n';

/** Settings → Bot protection (#1261): the site setting `auth.captcha`. */

function renderPage(wrap: (node: React.ReactElement) => React.ReactElement = (n) => n) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(wrap(
    <QueryClientProvider client={client}>
      <CaptchaSettingsPage />
    </QueryClientProvider>,
  ));
}

const jsonResponse = (status: number, body: unknown) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as unknown as Response;

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('parseHostnames', () => {
  it('splits lines, trims, lower-cases and drops blanks', () => {
    expect(parseHostnames(' Shop.Example.com \n\nwww.example.com\r\n')).toEqual(['shop.example.com', 'www.example.com']);
  });
});

describe('CaptchaSettingsPage', () => {
  it('starts from the defaults when the site has no setting, and saves the full value', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(404, { errors: [{ code: 'NOT_FOUND' }] }));
    renderPage();
    const enabled = (await screen.findByLabelText('Require a captcha on this site')) as HTMLInputElement;
    expect(enabled.checked).toBe(false);
    // Every endpoint is protected by default, each with its action.
    for (const label of ['Sign-up', 'Sign-in', 'Forgot password', 'Email sign-in code', 'Magic link']) {
      expect((screen.getByLabelText(new RegExp(label)) as HTMLInputElement).checked).toBe(true);
    }
    expect(screen.getByText('action forgot_password')).toBeTruthy();
    expect((screen.getByLabelText('Secret variable') as HTMLInputElement).value).toBe('LUMIBASE_CAPTCHA_SECRET');
    expect((screen.getByLabelText('When the provider cannot answer') as HTMLSelectElement).value).toBe('fail_open_with_stricter_limits');

    fireEvent.click(enabled);
    fireEvent.change(screen.getByLabelText('Site key'), { target: { value: ' 0x4AAAAAAA-site ' } });
    fireEvent.change(screen.getByLabelText(/Allowed hostnames/), { target: { value: 'Shop.Example.com' } });
    fireEvent.click(screen.getByLabelText(/Magic link/));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { data: {} }));
    // The refetch after saving.
    fetchMock.mockResolvedValueOnce(jsonResponse(404, {}));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2));
    const [url, init] = fetchMock.mock.calls[1]! as [string, RequestInit];
    expect(url).toMatch(/\/api\/v1\/settings$/);
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({
      key: 'auth.captcha',
      value: {
        enabled: true,
        provider: 'turnstile',
        siteKey: '0x4AAAAAAA-site',
        secretRef: 'LUMIBASE_CAPTCHA_SECRET',
        endpoints: ['register', 'login', 'forgot_password', 'otp_request', 'resend_verification'],
        hostnames: ['shop.example.com'],
        failurePolicy: 'fail_open_with_stricter_limits',
        degradedLimit: { maxPerWindow: 5, windowSeconds: 600 },
      },
    });
    expect(await screen.findByText('Bot protection saved.')).toBeTruthy();
  });

  it('loads a stored value', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, {
      data: {
        key: 'auth.captcha',
        value: {
          enabled: true,
          provider: 'turnstile',
          siteKey: '0x4AAAAAAA-stored',
          secretRef: 'LUMIBASE_CAPTCHA_SECRET_SHOP',
          endpoints: ['login'],
          hostnames: ['a.example.com'],
          failurePolicy: 'fail_closed',
          degradedLimit: { maxPerWindow: 3, windowSeconds: 300 },
        },
      },
    }));
    renderPage();
    expect(await screen.findByDisplayValue('0x4AAAAAAA-stored')).toBeTruthy();
    expect(screen.getByDisplayValue('LUMIBASE_CAPTCHA_SECRET_SHOP')).toBeTruthy();
    expect((screen.getByLabelText(/Sign-up/) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByLabelText(/Sign-in/) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText('When the provider cannot answer') as HTMLSelectElement).value).toBe('fail_closed');
    expect(screen.getByDisplayValue('a.example.com')).toBeTruthy();
  });

  it('will not turn protection on without a site key, and shows the server refusal', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(404, {}));
    renderPage();
    fireEvent.click(await screen.findByLabelText('Require a captcha on this site'));
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('Enter the site key to turn bot protection on.')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Site key'), { target: { value: 'k' } });
    fireEvent.change(screen.getByLabelText('Secret variable'), { target: { value: 'JWT_SECRET' } });
    fetchMock.mockResolvedValueOnce(jsonResponse(400, { errors: [{ code: 'SETTING_INVALID', message: 'auth.captcha.secretRef must name LUMIBASE_CAPTCHA_SECRET' }] }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/secretRef must name/)).toBeTruthy();
  });

  it('warns when no endpoint is protected', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(404, {}));
    renderPage();
    for (const label of ['Sign-up', 'Sign-in', 'Forgot password', 'Email sign-in code', 'Magic link', 'Resend verification email']) {
      fireEvent.click(await screen.findByLabelText(new RegExp(label)));
    }
    expect(screen.getByText('No endpoint is protected: the captcha would never be asked for.')).toBeTruthy();
  });

  it('renders in Vietnamese', async () => {
    const i18n = i18next.createInstance();
    await i18n.use(initReactI18next).init({ lng: 'vi', fallbackLng: 'en', resources: {}, interpolation: { escapeValue: false } });
    fetchMock.mockResolvedValueOnce(jsonResponse(404, {}));
    renderPage((node) => <I18nextProvider i18n={i18n}>{node}</I18nextProvider>);
    expect(await screen.findByLabelText('Yêu cầu captcha trên site này')).toBeTruthy();
    expect(screen.getByText('Chống bot')).toBeTruthy();
    expect(i18n.hasResourceBundle('vi', CAPTCHA_NS)).toBe(true);
  });
});

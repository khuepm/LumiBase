// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ServerConnection } from '../server-connection';
import { getRuntimeApiBaseUrl } from '@/lib/api-base';
import { getRecentServers, getShellAdminPath, rememberServer, setShellAdminPath } from '@/lib/shell-server';

/**
 * Shell onboarding (native host, see NATIVE_HOST_CONTRACT.md): welcome → server → admin path → summary.
 * Nothing is persisted until the user confirms on the summary step.
 */

function mockServer(routes: Record<string, { status: number; body: unknown }>) {
  const fetchMock = vi.fn(async (url: string) => {
    const hit = Object.entries(routes).find(([suffix]) => url.endsWith(suffix));
    if (!hit) throw new TypeError('Failed to fetch');
    const [, { status, body }] = hit;
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

beforeEach(() => localStorage.clear());
afterEach(() => {
  vi.restoreAllMocks();
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('ServerConnection (shell onboarding)', () => {
  it('walks a first-time user through server and admin path, then persists both', async () => {
    mockServer({
      '/health': { status: 200, body: { status: 'healthy' } },
      '/api/v1/setup/state': { status: 200, body: { state: 'initialized' } },
    });
    const onConnected = vi.fn();
    render(<ServerConnection onConnected={onConnected} />);

    expect(screen.getByRole('heading', { name: 'Welcome to LumiBase Studio' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Get started' }));

    fireEvent.change(screen.getByLabelText('Server URL'), { target: { value: 'cms.example.com/' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check connection' }));

    const adminInput = await screen.findByLabelText('Admin path');
    expect(getRuntimeApiBaseUrl()).toBeNull();
    fireEvent.change(adminInput, { target: { value: 'https://cms.example.com/lumi-7f3a9c/login' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));

    expect(await screen.findByText('/lumi-7f3a9c')).toBeInTheDocument();
    expect(screen.getByText('https://cms.example.com')).toBeInTheDocument();
    expect(getRuntimeApiBaseUrl()).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Continue to sign in' }));
    expect(onConnected).toHaveBeenCalledOnce();
    expect(getRuntimeApiBaseUrl()).toBe('https://cms.example.com');
    expect(getShellAdminPath('https://cms.example.com')).toBe('/lumi-7f3a9c');
    expect(getRecentServers()).toEqual(['https://cms.example.com']);
  });

  it('rejects a malformed admin path', async () => {
    mockServer({
      '/health': { status: 200, body: { status: 'healthy' } },
      '/api/v1/setup/state': { status: 200, body: { state: 'initialized' } },
    });
    rememberServer('https://cms.example.com');
    render(<ServerConnection onConnected={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Check connection' }));
    fireEvent.change(await screen.findByLabelText('Admin path'), { target: { value: '/x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Enter the admin path from setup');
  });

  it('skips the admin path for a server that still needs setup', async () => {
    mockServer({
      '/health': { status: 200, body: { status: 'healthy' } },
      '/api/v1/setup/state': { status: 200, body: { state: 'uninitialized' } },
    });
    rememberServer('https://fresh.example.com');
    const onConnected = vi.fn();
    render(<ServerConnection onConnected={onConnected} />);
    fireEvent.click(screen.getByRole('button', { name: 'Check connection' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Start setup' }));
    expect(onConnected).toHaveBeenCalledOnce();
    expect(getShellAdminPath('https://fresh.example.com')).toBeNull();
  });

  it('opens on the server step with recent servers and their remembered admin path', async () => {
    mockServer({
      '/health': { status: 200, body: { status: 'healthy' } },
      '/api/v1/setup/state': { status: 200, body: { state: 'initialized' } },
    });
    rememberServer('https://cms.example.com');
    setShellAdminPath('https://cms.example.com', '/lumi-7f3a9c');
    render(<ServerConnection onConnected={vi.fn()} />);

    expect(screen.queryByRole('button', { name: 'Get started' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'https://cms.example.com' }));
    expect(await screen.findByLabelText('Admin path')).toHaveValue('/lumi-7f3a9c');
  });

  it('explains an access gateway instead of connecting', async () => {
    mockServer({ '/health': { status: 403, body: 'Forbidden' } });
    rememberServer('https://studio.example.com');
    render(<ServerConnection onConnected={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Check connection' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('behind a login or access gateway (HTTP 403)');
    expect(getRuntimeApiBaseUrl()).toBeNull();
  });

  it('explains a non-LumiBase answer (e.g. the Studio web page)', async () => {
    mockServer({ '/health': { status: 200, body: '<!doctype html>' } });
    rememberServer('https://studio.example.com');
    render(<ServerConnection onConnected={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Check connection' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("isn't a LumiBase CMS");
  });

  it('shows the CORS origin to allow when the server cannot be reached', async () => {
    mockServer({});
    rememberServer('https://cms.example.com');
    render(<ServerConnection onConnected={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Check connection' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('CORS_ALLOWED_ORIGINS');
    expect(alert).toHaveTextContent(window.location.origin);
  });

  it('says the device is offline and re-checks by itself when the network is back', async () => {
    const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const fetchMock = mockServer({
      '/health': { status: 200, body: { status: 'healthy' } },
      '/api/v1/setup/state': { status: 200, body: { state: 'initialized' } },
    });
    rememberServer('https://cms.example.com');
    render(<ServerConnection onConnected={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Check connection' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('This device is offline');
    expect(alert).not.toHaveTextContent('CORS_ALLOWED_ORIGINS');
    expect(fetchMock).not.toHaveBeenCalled();

    onLine.mockReturnValue(true);
    window.dispatchEvent(new Event('online'));
    expect(await screen.findByLabelText('Admin path')).toBeInTheDocument();
  });

  it('refuses a plain-http remote server without probing it', async () => {
    const fetchMock = mockServer({ '/health': { status: 200, body: { status: 'healthy' } } });
    rememberServer('https://placeholder.example.com');
    render(<ServerConnection onConnected={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Server URL'), { target: { value: 'http://cms.example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check connection' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('plain http://');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getRuntimeApiBaseUrl()).toBeNull();
  });

  it('drops any stored session before connecting, so it never reaches the new server', async () => {
    mockServer({
      '/health': { status: 200, body: { status: 'healthy' } },
      '/api/v1/setup/state': { status: 200, body: { state: 'uninitialized' } },
    });
    localStorage.setItem('lumibase.dev.token', 'old-server-token');
    rememberServer('https://cms.example.com');
    render(<ServerConnection onConnected={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Check connection' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Start setup' }));
    expect(localStorage.getItem('lumibase.dev.token')).toBeNull();
  });
});


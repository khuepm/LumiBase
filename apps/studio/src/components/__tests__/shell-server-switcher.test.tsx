// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ShellServerSwitcherPanel from '../shell-server-switcher-panel';
import { getRuntimeApiBaseUrl, setRuntimeApiBaseUrl } from '@/lib/api-base';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('ShellServerSwitcherPanel', () => {
  it('keeps the server and session while the device is offline', () => {
    setRuntimeApiBaseUrl('https://cms.example.com');
    const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    render(<ShellServerSwitcherPanel />);

    const button = screen.getByRole('button', { name: 'Change server' });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(getRuntimeApiBaseUrl()).toBe('https://cms.example.com');

    onLine.mockReturnValue(true);
    act(() => {
      window.dispatchEvent(new Event('online'));
    });
    expect(screen.getByRole('button', { name: 'Change server' })).toBeEnabled();
  });
});

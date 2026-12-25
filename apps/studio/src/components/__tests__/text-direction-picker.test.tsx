// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryWrapper } from '@/test/query-wrapper';

const updatePreferences = vi.fn(async (patch: Record<string, unknown>) => ({ data: patch }));
let stored: Record<string, unknown> = {};

vi.mock('@/lib/api', () => ({
  hasActiveToken: () => true,
  getApiClient: () => ({
    rawRequest: async () => ({ data: stored }),
    me: { updatePreferences },
  }),
}));

import { TextDirectionPicker } from '../text-direction-picker';

afterEach(() => {
  cleanup();
  updatePreferences.mockClear();
  stored = {};
});

describe('TextDirectionPicker (#1164 LM14)', () => {
  it('offers auto, left-to-right and right-to-left, and shows the saved choice', async () => {
    stored = { textDirection: 'rtl' };
    render(<TextDirectionPicker />, { wrapper: QueryWrapper });
    const select = screen.getByRole('combobox', { name: 'Text direction' }) as HTMLSelectElement;
    expect([...select.options].map((o) => o.value)).toEqual(['auto', 'ltr', 'rtl']);
    await waitFor(() => expect(select.value).toBe('rtl'));
  });

  it('saves the choice as preferences.textDirection', async () => {
    render(<TextDirectionPicker />, { wrapper: QueryWrapper });
    const select = screen.getByRole('combobox', { name: 'Text direction' });
    fireEvent.change(select, { target: { value: 'ltr' } });
    await waitFor(() => expect(updatePreferences).toHaveBeenCalledWith({ textDirection: 'ltr' }));
  });
});

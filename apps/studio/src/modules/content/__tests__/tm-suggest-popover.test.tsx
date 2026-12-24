// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { LumiError } from '@lumibase/sdk';

/**
 * TM suggestion popover (translation-memory-ui).
 *
 * **Validates: Requirements 3.1, 3.2, 3.3, 3.5**
 */

const lookup = vi.fn();
const translate = vi.fn();
const granted = { read: true, translate: true };

// The popover reads `lookupWithMeta` (match + `limited`) and asks the
// permission bundle before requesting anything (round 2, A-B3).
vi.mock('@/lib/api', () => ({
  getApiClient: () => ({ tm: { lookupWithMeta: lookup, translate } }),
}));
vi.mock('@/lib/use-permissions', () => ({
  usePermissions: () => ({
    isLoading: false,
    isAdmin: false,
    can: (collection: string, action: string) =>
      (collection === 'lumibase_translation_memory' && action === 'read' && granted.read)
      || (collection === 'lumibase_machine_translation' && action === 'create' && granted.translate),
  }),
}));

const found = (match: unknown, limited = false) => ({ match, limited, threshold: 75 });

import { TmSuggestPopover } from '../tm-suggest-popover';

function renderPopover(props: Partial<React.ComponentProps<typeof TmSuggestPopover>> = {}) {
  const onApply = props.onApply ?? vi.fn();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const tree = (sourceText: string) => (
    <QueryClientProvider client={client}>
      <TmSuggestPopover
        sourceText={sourceText}
        sourceLang="en"
        targetLang="vi"
        onApply={onApply}
        {...props}
      />
    </QueryClientProvider>
  );
  const view = render(tree(props.sourceText ?? 'Hello'));
  return { onApply, rerender: (sourceText: string) => view.rerender(tree(sourceText)), unmount: view.unmount };
}

beforeEach(() => {
  lookup.mockReset();
  translate.mockReset();
  granted.read = true;
  granted.translate = true;
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('TmSuggestPopover', () => {
  it('looks up the source text (debounced) and applies a match as human', async () => {
    lookup.mockResolvedValue(found({ targetText: 'Xin chào', similarity: 92, source: 'human' }));
    const { onApply } = renderPopover();

    await waitFor(() => expect(lookup).toHaveBeenCalledTimes(1));
    expect(lookup).toHaveBeenCalledWith(
      expect.objectContaining({ query: 'Hello', sourceLang: 'en', targetLang: 'vi', threshold: 75 }),
    );

    const apply = await screen.findByRole('button', { name: 'Apply' });
    fireEvent.click(apply);
    expect(onApply).toHaveBeenCalledWith('Xin chào', 'human');
  });

  it('offers auto-translate when there is no match and applies as mt', async () => {
    lookup.mockResolvedValue(found(null));
    translate.mockResolvedValue({ data: { text: '[mt] Hello' } });
    const { onApply } = renderPopover();

    const auto = await screen.findByRole('button', { name: /Auto-translate/ });
    fireEvent.click(auto);
    await waitFor(() => expect(translate).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onApply).toHaveBeenCalledWith('[mt] Hello', 'mt'));
  });

  it('a 403 shows a permission message, not "no match", and stops looking up', async () => {
    lookup.mockRejectedValue(new LumiError(403, { errors: [{ code: 'FORBIDDEN', message: 'Action "lumibase_translation_memory:read" is not allowed.' }] }));
    const view = renderPopover();
    expect(await screen.findByTestId('tm-suggest-forbidden')).toBeTruthy();
    expect(screen.queryByText(/No TM match/)).toBeNull();
    expect(lookup).toHaveBeenCalledTimes(1);
    // Typing on: no further lookups.
    view.rerender('Hello there');
    await new Promise((r) => setTimeout(r, 400));
    view.rerender('Hello there again');
    await new Promise((r) => setTimeout(r, 400));
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('without the read grant nothing is requested; without the MT grant there is no Auto-translate', async () => {
    granted.read = false;
    const first = renderPopover();
    expect(await screen.findByTestId('tm-suggest-forbidden')).toBeTruthy();
    await new Promise((r) => setTimeout(r, 350));
    expect(lookup).not.toHaveBeenCalled();
    first.unmount();

    granted.read = true;
    granted.translate = false;
    lookup.mockResolvedValue(found(null));
    renderPopover();
    expect(await screen.findByText(/No TM match/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Auto-translate/ })).toBeNull();
  });

  it('says so when the server searched only part of the memory', async () => {
    lookup.mockResolvedValue(found(null, true));
    renderPopover();
    expect(await screen.findByTestId('tm-suggest-limited')).toBeTruthy();
  });

  it('does not look up when source and target locale are the same', async () => {
    renderPopover({ targetLang: 'en' });
    // Give the debounce + any effects a chance to fire, then assert nothing ran.
    await new Promise((r) => setTimeout(r, 350));
    expect(lookup).not.toHaveBeenCalled();
  });
});

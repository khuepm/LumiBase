// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { FieldResource } from '@lumibase/sdk';

/** Data Model → Translations wizard (#1164, LM4). */

const previewTranslatable = vi.fn();
const setTranslatable = vi.fn();
vi.mock('@/lib/api', () => ({
  getApiClient: () => ({ schema: { collections: { previewTranslatable, setTranslatable } } }),
}));

import { TranslationsWizard, translatableChangeOf } from '../translations-wizard';

const field = (name: string, type: string, extra: Partial<FieldResource> = {}): FieldResource =>
  ({ id: `f_${name}`, name, type, interface: 'input', required: false, hidden: false, ...extra }) as FieldResource;

const FIELDS = [
  field('title', 'string'),
  field('headline', 'json', { interface: 'translatable-text', translatable: true }),
  field('views', 'integer'),
  field('secret', 'string', { encrypted: true }),
];

function renderWizard(onClose = vi.fn()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <TranslationsWizard collectionName="posts" fields={FIELDS} onClose={onClose} />
    </QueryClientProvider>,
  );
  return onClose;
}

beforeEach(() => {
  previewTranslatable.mockReset();
  setTranslatable.mockReset();
});
afterEach(cleanup);

describe('translatableChangeOf', () => {
  it('lists only the fields whose state differs from what is ticked', () => {
    expect(translatableChangeOf(FIELDS, new Set(['title', 'headline']))).toEqual({ enable: ['title'], disable: [] });
    expect(translatableChangeOf(FIELDS, new Set())).toEqual({ enable: [], disable: ['headline'] });
    expect(translatableChangeOf(FIELDS, new Set(['headline']))).toEqual({ enable: [], disable: [] });
  });
});

describe('TranslationsWizard', () => {
  it('ticks fields that are already translatable and greys out the ones that cannot be', () => {
    renderWizard();
    expect((screen.getByLabelText(/headline/) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText(/title/) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByLabelText(/views/) as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText(/secret/) as HTMLInputElement).disabled).toBe(true);
    // Nothing is changed yet, so there is nothing to review.
    expect((screen.getByRole('button', { name: 'Review changes' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows the affected items before writing, then applies', async () => {
    previewTranslatable.mockResolvedValue({
      data: {
        collection: 'posts',
        defaultLanguage: 'vi',
        fields: [
          { field: 'title', action: 'enable', changed: true, items: 12, losingTranslations: 0, refusal: null },
          { field: 'headline', action: 'disable', changed: true, items: 5, losingTranslations: 3, refusal: null },
        ],
      },
    });
    setTranslatable.mockResolvedValue({ data: {} });
    const onClose = renderWizard();

    fireEvent.click(screen.getByLabelText(/title/));
    fireEvent.click(screen.getByLabelText(/headline/));
    fireEvent.click(screen.getByRole('button', { name: 'Review changes' }));

    const review = await screen.findByTestId('translatable-review');
    expect(previewTranslatable).toHaveBeenCalledWith('posts', { enable: ['title'], disable: ['headline'] });
    expect(review.textContent).toContain('12 item(s) get their value stored under vi');
    expect(review.textContent).toContain('5 item(s) keep only their vi value');
    expect(review.textContent).toContain('3 of them hold other languages');
    expect(screen.getByRole('alert').textContent).toContain('other than vi');
    expect(setTranslatable).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(setTranslatable).toHaveBeenCalledWith('posts', { enable: ['title'], disable: ['headline'] });
  });

  it('asks for a new review when the selection changes', async () => {
    previewTranslatable.mockResolvedValue({
      data: { collection: 'posts', defaultLanguage: 'en', fields: [{ field: 'title', action: 'enable', changed: true, items: 1, losingTranslations: 0, refusal: null }] },
    });
    renderWizard();
    fireEvent.click(screen.getByLabelText(/title/));
    fireEvent.click(screen.getByRole('button', { name: 'Review changes' }));
    await screen.findByTestId('translatable-review');
    fireEvent.click(screen.getByLabelText(/headline/));
    expect(screen.queryByTestId('translatable-review')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Apply' })).toBeNull();
  });

  it('shows a server error and writes nothing', async () => {
    previewTranslatable.mockRejectedValue(new Error('Field "title" not found.'));
    renderWizard();
    fireEvent.click(screen.getByLabelText(/title/));
    fireEvent.click(screen.getByRole('button', { name: 'Review changes' }));
    expect((await screen.findByRole('alert')).textContent).toContain('not found');
    expect(setTranslatable).not.toHaveBeenCalled();
  });
});

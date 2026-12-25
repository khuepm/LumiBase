// @vitest-environment jsdom
import { cleanup, fireEvent, render as rtlRender, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FieldInspector, type FieldFormState } from '../field-inspector';
import type { ReactElement } from 'react';
import { QueryWrapper } from '@/test/query-wrapper';
import { registryOf } from '@/test/language-registry';

const translationStrings = vi.fn(async () => ({ data: [] as Array<{ id: string; key: string; value: string }> }));
vi.mock('@/lib/api', () => ({
  getApiClient: () => ({
    languages: { get: async () => ({ data: registryOf(['en', 'vi']) }) },
    translations: { list: translationStrings },
  }),
}));

const render = (ui: ReactElement) => rtlRender(ui, { wrapper: QueryWrapper });


const baseState: FieldFormState = {
  name: 'title',
  type: 'string',
  interface: 'input',
  label: 'Title',
  note: 'Editorial title',
  defaultValue: 'Untitled',
  nullable: false,
  unique: true,
  indexed: true,
  searchable: true,
  length: 160,
  precision: null,
  scale: null,
  special: ['cast-string'],
  options: { trim: true, nested: { preserved: 'yes' } },
  required: true,
  readonly: false,
  hidden: false,
  encrypted: false,
  versioned: true,
  rawEnabled: true,
  group: 'content',
  width: 'full',
  sortOrder: 2,
  display: 'mustache',
  displayOptions: { template: '{{ title }}', unknownDisplayOption: 'keep-me' },
  validation: { rules: [{ _contains: 'news' }], unknownValidation: true },
  conditions: [{ name: 'readonly-archived', rule: { status: { _eq: 'archived' } } }],
  translations: { vi: { label: 'Tieu de' } },
};

afterEach(() => cleanup());

describe('FieldInspector', () => {
  it('renders advanced tabs and preserves unknown JSON config on submit', () => {
    const onSubmit = vi.fn();

    render(
      <FieldInspector
        state={baseState}
        siblingFields={[{ name: 'status', type: 'string', interface: 'select-dropdown' }]}
        onCancel={vi.fn()}
        onSubmit={onSubmit}
        isSubmitting={false}
      />,
    );

    for (const tab of ['Field', 'Interface', 'Table display', 'Validation', 'Conditions', 'Layout', 'Storage']) {
      expect(screen.getByRole('button', { name: tab })).toBeInTheDocument();
    }

    // Interface tab — options JSON preserved
    fireEvent.click(screen.getByRole('button', { name: /^interface$/i }));
    expect((screen.getByLabelText(/interface options/i) as HTMLTextAreaElement).value).toContain(
      '"preserved": "yes"',
    );

    // Table display tab — open advanced section and check displayOptions
    fireEvent.click(screen.getByRole('button', { name: /^table display$/i }));
    fireEvent.click(screen.getByText(/advanced display options/i));
    expect((screen.getByLabelText(/display options json/i) as HTMLTextAreaElement).value).toContain(
      '"unknownDisplayOption": "keep-me"',
    );

    // Validation tab
    fireEvent.click(screen.getByRole('button', { name: /^validation$/i }));
    expect((screen.getByLabelText(/validation rules/i) as HTMLTextAreaElement).value).toContain(
      '"unknownValidation": true',
    );

    // Conditions tab
    fireEvent.click(screen.getByRole('button', { name: /^conditions$/i }));
    expect((screen.getByLabelText(/conditions/i) as HTMLTextAreaElement).value).toContain(
      '"readonly-archived"',
    );

    fireEvent.click(screen.getByRole('button', { name: /save field/i }));

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        options: { trim: true, nested: { preserved: 'yes' } },
        displayOptions: { template: '{{ title }}', unknownDisplayOption: 'keep-me' },
        validation: { rules: [{ _contains: 'news' }], unknownValidation: true },
        conditions: [{ name: 'readonly-archived', rule: { status: { _eq: 'archived' } } }],
        translations: { vi: { label: 'Tieu de' } },
      }),
    );
  });

  it('applies catalogue defaults when selecting a relation interface', () => {
    const onSubmit = vi.fn();

    render(
      <FieldInspector
        state={{ ...baseState, options: {}, special: [], display: null }}
        onCancel={vi.fn()}
        onSubmit={onSubmit}
        isSubmitting={false}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /^interface$/i }));
    fireEvent.click(screen.getByRole('button', { name: /^many-to-many$/i }));
    fireEvent.click(screen.getByRole('button', { name: /save field/i }));
    expect(onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        interface: 'relation-m2m',
        type: 'alias',
        display: 'relation',
        options: expect.objectContaining({ collection: '', junctionCollection: '' }),
        special: ['m2m'],
      }),
    );
  });

  it('applies SEO extension defaults from the catalogue', () => {
    const onSubmit = vi.fn();

    render(
      <FieldInspector
        state={{ ...baseState, options: {}, special: [], display: null }}
        onCancel={vi.fn()}
        onSubmit={onSubmit}
        isSubmitting={false}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /^interface$/i }));
    fireEvent.click(screen.getByRole('button', { name: /^seo$/i }));
    fireEvent.click(screen.getByRole('button', { name: /save field/i }));

    expect(onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        interface: 'seo',
        type: 'json',
        options: expect.objectContaining({
          titleMaxLength: 70,
          descriptionMaxLength: 160,
        }),
        special: [],
        width: 'full',
      }),
    );
  });

  it('applies AIO extension defaults from the catalogue', () => {
    const onSubmit = vi.fn();

    render(
      <FieldInspector
        state={{ ...baseState, options: {}, special: [], display: null }}
        onCancel={vi.fn()}
        onSubmit={onSubmit}
        isSubmitting={false}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /^interface$/i }));
    fireEvent.click(screen.getByRole('button', { name: /^aio$/i }));
    fireEvent.click(screen.getByRole('button', { name: /save field/i }));

    expect(onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        interface: 'aio',
        type: 'json',
        options: expect.objectContaining({
          summaryMaxLength: 300,
          tones: ['neutral', 'expert', 'friendly'],
        }),
        special: [],
        width: 'full',
      }),
    );
  });

  it('applies Files extension defaults from the catalogue', () => {
    const onSubmit = vi.fn();

    render(
      <FieldInspector
        state={{ ...baseState, options: {}, special: [], display: null }}
        onCancel={vi.fn()}
        onSubmit={onSubmit}
        isSubmitting={false}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /^interface$/i }));
    fireEvent.click(screen.getByRole('button', { name: /^files$/i }));
    fireEvent.click(screen.getByRole('button', { name: /save field/i }));

    expect(onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        interface: 'files',
        type: 'alias',
        display: 'relation',
        options: expect.objectContaining({ limit: 15 }),
        special: ['files'],
      }),
    );
  });

  it('edits names per language in a form, not as JSON, and keeps what it does not show', () => {
    const onSubmit = vi.fn();
    render(
      <FieldInspector
        state={{ ...baseState, translations: { vi: { label: 'Tieu de', custom: 1 }, fr: { label: 'Titre' } } }}
        onCancel={vi.fn()}
        onSubmit={onSubmit}
        isSubmitting={false}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /^storage$/i }));
    expect(screen.queryByLabelText(/^translations$/i)).toBeNull();

    // Studio's interface languages, plus a language that is only in the stored value.
    const tabs = screen.getAllByRole('tab').map((tab) => tab.textContent?.replace(/,.*/, ''));
    expect(tabs).toEqual(expect.arrayContaining(['en', 'vi', 'fr']));

    fireEvent.click(screen.getByRole('tab', { name: /^vi/i }));
    const label = screen.getByRole('textbox', { name: 'Label (VI)' }) as HTMLInputElement;
    expect(label.value).toBe('Tieu de');
    fireEvent.change(label, { target: { value: 'Tiêu đề' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Note (VI)' }), { target: { value: 'Ghi chú' } });

    fireEvent.click(screen.getByRole('button', { name: /save field/i }));
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        translations: { vi: { label: 'Tiêu đề', note: 'Ghi chú', custom: 1 }, fr: { label: 'Titre' } },
      }),
    );
  });

  it('gives every choice a label per language', () => {
    const onSubmit = vi.fn();
    render(
      <FieldInspector
        state={{
          ...baseState,
          interface: 'select-dropdown',
          options: { choices: [{ value: 'draft', text: 'Draft' }, { value: 'live', text: 'Live' }] },
          translations: {},
        }}
        onCancel={vi.fn()}
        onSubmit={onSubmit}
        isSubmitting={false}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /^storage$/i }));
    fireEvent.click(screen.getByRole('tab', { name: /^vi/i }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Label of choice draft (VI)' }), { target: { value: 'Nháp' } });
    fireEvent.click(screen.getByRole('button', { name: /save field/i }));
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ translations: { vi: { choices: { draft: 'Nháp' } } } }),
    );
  });

  it('a label can point at a translation string picked from a list', async () => {
    translationStrings.mockResolvedValueOnce({ data: [{ id: 't1', key: 'fields.title', value: 'Title' }] });
    const onSubmit = vi.fn();
    render(<FieldInspector state={baseState} onCancel={vi.fn()} onSubmit={onSubmit} isSubmitting={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Use a translation string for Label' }));
    fireEvent.click(await screen.findByRole('button', { name: /fields\.title/ }));
    expect((screen.getByRole('textbox', { name: 'Label' }) as HTMLInputElement).value).toBe('$t:fields.title');
    fireEvent.click(screen.getByRole('button', { name: /save field/i }));
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ label: '$t:fields.title' }));
  });

  it('the string picker says where to add strings instead of opening empty', async () => {
    render(<FieldInspector state={baseState} onCancel={vi.fn()} onSubmit={vi.fn()} isSubmitting={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Use a translation string for Label' }));
    expect(await screen.findByText(/No translation strings in the “field” namespace yet/)).toBeInTheDocument();
    expect(screen.queryByRole('listbox')).toBeNull();
  });
});

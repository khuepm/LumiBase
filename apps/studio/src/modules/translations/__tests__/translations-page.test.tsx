// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryWrapper } from '@/test/query-wrapper';
import { registryOf } from '@/test/language-registry';

/** Translation strings page: missing-only filter, import and export (#1164 LM10). */

const translations = {
  list: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  delete: vi.fn(),
  bulkUpsert: vi.fn(),
  export: vi.fn(),
  import: vi.fn(),
};
vi.mock('@/lib/api', () => ({
  getApiClient: () => ({ translations, languages: { get: async () => ({ data: registryOf(['en', 'vi']) }) } }),
}));
vi.mock('@/lib/i18n', () => ({ initI18n: vi.fn() }));
const granted = new Set<string>();
vi.mock('@/lib/use-permissions', () => ({
  usePermissions: () => ({ isLoading: false, can: (collection: string, action: string) => granted.has(`${collection}::${action}`) }),
}));
vi.mock('../content-matrix', () => ({ ContentMatrix: () => null }));

import { TranslationsPage } from '../index';

const row = (over: Record<string, unknown>) => ({ id: 'r', siteId: 's', namespace: 'ui', status: 'approved', updatedAt: '', ...over });

const grant = (...actions: string[]) => {
  granted.clear();
  for (const action of actions) granted.add(`lumibase_translation_memory::${action}`);
};

beforeEach(() => {
  grant('create', 'update', 'delete');
  for (const mock of Object.values(translations)) mock.mockReset();
  translations.list.mockImplementation(async (params: { missing?: string }) => ({
    data: params.missing
      ? [row({ id: 'en-cancel', language: 'en', key: 'cancel', value: 'Cancel' })]
      : [row({ id: 'en-save', language: 'en', key: 'save', value: 'Save' })],
  }));
});
afterEach(cleanup);

describe('TranslationsPage', () => {
  it('lists the strings of the default language', async () => {
    render(<TranslationsPage />, { wrapper: QueryWrapper });
    expect(await screen.findByText('Save')).toBeTruthy();
    expect(translations.list).toHaveBeenCalledWith({ namespace: 'ui', language: 'en' });
  });

  it('"Missing only" lists what the language lacks, with the string to translate from', async () => {
    render(<TranslationsPage />, { wrapper: QueryWrapper });
    await screen.findByText('Save');
    fireEvent.change(screen.getAllByRole('combobox')[0]!, { target: { value: 'vi' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Missing only' }));
    expect(await screen.findByText('Cancel')).toBeTruthy();
    expect(translations.list).toHaveBeenLastCalledWith({ namespace: 'ui', missing: 'vi' });
    // The reference string cannot be edited or deleted from this view.
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
  });

  it('translating a missing key saves it as an upsert in the chosen language', async () => {
    translations.bulkUpsert.mockResolvedValue({ data: { created: 1, updated: 0, total: 1 } });
    render(<TranslationsPage />, { wrapper: QueryWrapper });
    await screen.findByText('Save');
    fireEvent.change(screen.getAllByRole('combobox')[0]!, { target: { value: 'vi' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Missing only' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Translate' }));
    const inputs = screen.getAllByRole('textbox') as Array<HTMLInputElement | HTMLTextAreaElement>;
    expect(inputs[0]!.value).toBe('cancel');
    fireEvent.change(inputs[1]!, { target: { value: 'Huỷ' } });
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    await waitFor(() =>
      expect(translations.bulkUpsert).toHaveBeenCalledWith([{ language: 'vi', namespace: 'ui', key: 'cancel', value: 'Huỷ', status: 'approved' }]),
    );
    expect(translations.create).not.toHaveBeenCalled();
  });

  it('says so when nothing is missing', async () => {
    translations.list.mockResolvedValue({ data: [] });
    render(<TranslationsPage />, { wrapper: QueryWrapper });
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Missing only' }));
    expect(await screen.findByText('EN has every string of this namespace.')).toBeTruthy();
  });

  it('imports a CSV file and reports what changed', async () => {
    translations.import.mockResolvedValue({ data: { created: 2, updated: 1, total: 3, dryRun: false } });
    render(<TranslationsPage />, { wrapper: QueryWrapper });
    await screen.findByText('Save');
    const file = new File(['namespace,key,language,value\nui,save,vi,Lưu\n'], 'strings.CSV', { type: 'text/csv' });
    fireEvent.change(screen.getByLabelText(/Import/), { target: { files: [file] } });
    expect(await screen.findByText('Imported: 2 new, 1 updated.')).toBeTruthy();
    expect(translations.import).toHaveBeenCalledWith({ format: 'csv', content: 'namespace,key,language,value\nui,save,vi,Lưu\n' });
  });

  it('shows the server message when an import is refused', async () => {
    translations.import.mockRejectedValue(new Error('1 of 2 strings are not valid; nothing was imported.'));
    render(<TranslationsPage />, { wrapper: QueryWrapper });
    await screen.findByText('Save');
    fireEvent.change(screen.getByLabelText(/Import/), { target: { files: [new File(['{}'], 'strings.json')] } });
    expect((await screen.findByRole('alert')).textContent).toBe('1 of 2 strings are not valid; nothing was imported.');
    expect(translations.import).toHaveBeenCalledWith({ format: 'json', content: '{}' });
  });

  it('exports the strings as a file', async () => {
    translations.export.mockResolvedValue({ data: { format: 'csv', filename: 'translations.csv', count: 4, content: 'namespace,key\n' } });
    const createObjectURL = vi.fn(() => 'blob:x');
    Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    render(<TranslationsPage />, { wrapper: QueryWrapper });
    await screen.findByText('Save');
    fireEvent.click(screen.getByRole('button', { name: 'CSV' }));
    expect(await screen.findByText('Exported 4 strings.')).toBeTruthy();
    expect(translations.export).toHaveBeenCalledWith({ format: 'csv' });
    expect(click).toHaveBeenCalled();
    click.mockRestore();
  });

  it('offers only the changes the person may make', async () => {
    const offered = async (...actions: string[]) => {
      grant(...actions);
      const { unmount } = render(<TranslationsPage />, { wrapper: QueryWrapper });
      await screen.findByText('Save');
      const seen = {
        add: !!screen.queryByRole('button', { name: 'Add' }),
        edit: !!screen.queryByRole('button', { name: 'Edit' }),
        delete: !!screen.queryByRole('button', { name: 'Delete save' }),
        import: !!screen.queryByLabelText(/Import/),
        note: !!screen.queryByText(/You can read these strings but not change them/),
      };
      fireEvent.click(screen.getByRole('checkbox', { name: 'Missing only' }));
      await screen.findByText('Cancel');
      const translate = !!screen.queryByRole('button', { name: 'Translate' });
      unmount();
      return { ...seen, translate };
    };
    const none = { add: false, edit: false, delete: false, import: false, translate: false, note: false };
    expect(await offered()).toEqual({ ...none, note: true });
    expect(await offered('create')).toEqual({ ...none, add: true });
    expect(await offered('update')).toEqual({ ...none, edit: true });
    expect(await offered('delete')).toEqual({ ...none, delete: true });
    expect(await offered('create', 'update')).toEqual({ ...none, add: true, edit: true, import: true, translate: true });
  });

  it('shows the server message when a save or a delete is refused', async () => {
    translations.update.mockRejectedValue(new Error('Update is not allowed.'));
    translations.delete.mockRejectedValue(new Error('Delete is not allowed.'));
    render(<TranslationsPage />, { wrapper: QueryWrapper });
    fireEvent.click(await screen.findByRole('button', { name: 'Delete save' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Delete is not allowed.');
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Save' }).at(-1)!);
    expect(await screen.findByText('Update is not allowed.')).toBeTruthy();
  });
});

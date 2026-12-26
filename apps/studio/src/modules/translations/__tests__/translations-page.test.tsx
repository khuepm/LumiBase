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
vi.mock('../content-matrix', () => ({ ContentMatrix: () => null }));

import { TranslationsPage } from '../index';

const row = (over: Record<string, unknown>) => ({ id: 'r', siteId: 's', namespace: 'ui', status: 'approved', updatedAt: '', ...over });

beforeEach(() => {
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
  it('exports the selected language as XLIFF against the default language (#1362)', async () => {
    translations.export.mockResolvedValue({ data: { format: 'xliff20', filename: 'translations.en-vi.xliff', count: 2, content: '<xliff/>' } });
    Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:x'), revokeObjectURL: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    render(<TranslationsPage />, { wrapper: QueryWrapper });
    await screen.findByText('Save');
    // On the default language there is nothing to pair it with.
    expect((screen.getByRole('button', { name: 'XLIFF 2.0' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getAllByRole('combobox')[0]!, { target: { value: 'vi' } });
    await waitFor(() => expect((screen.getByRole('button', { name: 'XLIFF 2.0' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'XLIFF 2.0' }));
    expect(await screen.findByText('Exported 2 strings.')).toBeTruthy();
    expect(translations.export).toHaveBeenCalledWith({ format: 'xliff20', language: 'vi' });
    click.mockRestore();
  });

  it('imports an .xlf file as XLIFF', async () => {
    translations.import.mockResolvedValue({ data: { created: 1, updated: 0, total: 1, dryRun: false } });
    render(<TranslationsPage />, { wrapper: QueryWrapper });
    await screen.findByText('Save');
    fireEvent.change(screen.getByLabelText(/Import/), { target: { files: [new File(['<xliff/>'], 'strings.XLF')] } });
    expect(await screen.findByText('Imported: 1 new, 0 updated.')).toBeTruthy();
    expect(translations.import).toHaveBeenCalledWith({ format: 'xliff', content: '<xliff/>' });
  });
});

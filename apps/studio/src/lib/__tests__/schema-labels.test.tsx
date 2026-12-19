// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import type { CollectionResource, FieldResource } from '@lumibase/sdk';
import { QueryWrapper } from '@/test/query-wrapper';

/** Schema metadata in the interface language (#1164 LM9). */

const list = vi.fn();
vi.mock('@/lib/api', () => ({ getApiClient: () => ({ translations: { list } }) }));
let uiLanguage = 'vi';
vi.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: uiLanguage } }) }));

import { localizeCollection, localizeField, useLocalizedCollections, useLocalizedFields } from '../schema-labels';

const field = (extra: Partial<FieldResource> = {}): FieldResource =>
  ({ id: 'f1', collectionId: 'c1', name: 'status', type: 'string', interface: 'select-dropdown', label: 'Status', ...extra }) as FieldResource;

beforeEach(() => {
  uiLanguage = 'vi';
  list.mockReset();
  list.mockResolvedValue({ data: [] });
});
afterEach(cleanup);

describe('localizeField', () => {
  const translated = field({
    note: 'Where the item is',
    options: { placeholder: 'Pick one', choices: [{ value: 'draft', text: 'Draft' }, { value: 'live', text: 'Live' }], allowOther: true },
    translations: { vi: { label: 'Trạng thái', placeholder: 'Chọn một', choices: { draft: 'Nháp' } } },
  });

  it('shows label, placeholder and choice labels in the interface language', () => {
    const shown = localizeField(translated, ['vi']);
    expect(shown.label).toBe('Trạng thái');
    expect(shown.options).toEqual({
      placeholder: 'Chọn một',
      choices: [{ value: 'draft', text: 'Nháp' }, { value: 'live', text: 'Live' }],
      allowOther: true,
    });
  });
  it('falls back to the original text for what is not translated', () => {
    expect(localizeField(translated, ['vi']).note).toBe('Where the item is');
  });
  it('never changes the API name, the stored translations or the stored field', () => {
    const shown = localizeField(translated, ['vi']);
    expect(shown.name).toBe('status');
    expect(shown.translations).toBe(translated.translations);
    expect(translated.label).toBe('Status');
  });
  it('returns the same object when the language has nothing', () => {
    expect(localizeField(translated, ['fr'])).toBe(translated);
    expect(localizeField(translated, [])).toBe(translated);
  });
});

describe('localizeCollection', () => {
  const posts = { name: 'posts', label: 'Post', pluralLabel: 'Posts', translations: { vi: { label: 'Bài viết' } } } as unknown as CollectionResource;
  it('translates singular and plural independently, falling back to the original', () => {
    const shown = localizeCollection(posts, ['vi']);
    expect(shown.label).toBe('Bài viết');
    expect(shown.pluralLabel).toBe('Posts');
    expect(shown.name).toBe('posts');
  });
});

describe('hooks', () => {
  function Fields({ fields }: { fields: FieldResource[] }) {
    return <ul>{useLocalizedFields(fields).map((f) => <li key={f.name}>{f.label ?? f.name}</li>)}</ul>;
  }
  function Collections({ collections }: { collections: CollectionResource[] }) {
    return <ul>{useLocalizedCollections(collections).map((c) => <li key={c.name}>{c.pluralLabel ?? c.label ?? c.name}</li>)}</ul>;
  }

  it('uses the base language of a regional interface language', () => {
    uiLanguage = 'vi-VN';
    render(<Fields fields={[field({ translations: { vi: { label: 'Trạng thái' } } })]} />, { wrapper: QueryWrapper });
    expect(screen.getByText('Trạng thái')).toBeTruthy();
    expect(list).not.toHaveBeenCalled();
  });

  it('loads translation strings only when a label is a $t: reference, and resolves it', async () => {
    list.mockResolvedValue({ data: [{ id: 't1', key: 'fields.status', value: 'Trạng thái (chuỗi)' }] });
    render(<Fields fields={[field({ label: '$t:fields.status' })]} />, { wrapper: QueryWrapper });
    expect(await screen.findByText('Trạng thái (chuỗi)')).toBeTruthy();
    expect(list).toHaveBeenCalledWith({ namespace: 'field', language: 'vi' });
  });

  it('shows the API name, never the raw reference, when the string does not exist', async () => {
    render(<Fields fields={[field({ label: '$t:fields.missing' })]} />, { wrapper: QueryWrapper });
    expect(await screen.findByText('status')).toBeTruthy();
    expect(screen.queryByText('$t:fields.missing')).toBeNull();
  });

  it('names collections in the interface language', () => {
    const posts = { id: 'c1', name: 'posts', label: 'Post', pluralLabel: 'Posts', translations: { vi: { pluralLabel: 'Bài viết' } } } as unknown as CollectionResource;
    render(<Collections collections={[posts]} />, { wrapper: QueryWrapper });
    expect(screen.getByText('Bài viết')).toBeTruthy();
  });
});

import { describe, expect, it } from 'vitest';
import { SettingWriteError, assertSettingWritable } from '../settings-write-guard';

/**
 * The `locales` key is the language registry (#1164). Every generic settings
 * writer (`POST /settings`, the `upsertSetting` skill, config import, restore)
 * goes through this guard, so a list the registry reader would have to drop
 * is refused at write time.
 */
describe('assertSettingWritable — locales (language registry)', () => {
  const refuses = (value: unknown) => {
    try {
      assertSettingWritable('locales', value);
    } catch (err) {
      return err instanceof SettingWriteError ? `${err.code}:${err.status}` : 'other error';
    }
    return 'accepted';
  };
  const language = (code: string, fallback: string[] = []) => ({ code, name: code, direction: 'ltr', enabled: true, fallback });

  it('accepts the registry shape and the legacy { supported } shape', () => {
    expect(refuses({ version: 1, languages: [language('en'), language('pt-BR', ['en'])], supported: ['en', 'pt-BR'] })).toBe('accepted');
    expect(refuses({ supported: ['en', 'vi'] })).toBe('accepted');
  });

  it.each([
    ['a malformed code', { supported: ['english'] }],
    ['a repeated language', { languages: [language('en'), language('en')] }],
    ['a fallback to an unknown language', { languages: [language('en', ['fr'])] }],
    ['a fallback loop', { languages: [language('en', ['vi']), language('vi', ['en'])] }],
    ['a value with no list', { default: 'en' }],
  ])('refuses %s', (_label, value) => {
    expect(refuses(value)).toBe('SETTING_INVALID:400');
  });

  it('still allows deleting the key (the site falls back to its default language)', () => {
    expect(() => assertSettingWritable('locales', undefined, { deleting: true })).not.toThrow();
  });
});

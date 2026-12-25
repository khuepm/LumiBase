import type { LanguageRegistryResource } from '@lumibase/sdk';

/** A language registry for tests: `codes` in order, the first one the default unless named. */
export function registryOf(codes: string[], defaultLanguage: string = codes[0] ?? 'en'): LanguageRegistryResource {
  const rtl = new Set(['ar', 'he', 'fa', 'ur']);
  return {
    version: 1,
    defaultLanguage,
    languages: codes.map((code) => ({
      code,
      name: code,
      direction: rtl.has(code.split('-')[0]!) ? 'rtl' : 'ltr',
      enabled: true,
      fallback: [],
    })),
    supported: codes,
  };
}

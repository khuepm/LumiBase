import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import enContent from '@/locales/en/content.json';
import { CONTENT_NS } from './draft-review-i18n';

/**
 * Copy for the collection table (epic #1256): column picker, manual order,
 * search and filters. Ships with the bundle as `content:dataTable.*` in
 * `locales/{en,vi}/content.json`, like the draft review copy; without a
 * ready i18next instance (component tests) the English bundle is used, so the
 * table never renders raw keys.
 */

type Vars = Record<string, string | number>;

function lookup(path: string): string | undefined {
  let node: unknown = enContent.dataTable;
  for (const part of path.split('.')) {
    if (!node || typeof node !== 'object') return undefined;
    node = (node as Record<string, unknown>)[part];
  }
  return typeof node === 'string' ? node : undefined;
}

function interpolate(template: string, vars: Vars = {}): string {
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (match, name: string) =>
    Object.hasOwn(vars, name) ? String(vars[name]) : match,
  );
}

export type TableT = (key: string, vars?: Vars) => string;

/** English copy without React (pure helpers, tests). */
export const tableTEnglish: TableT = (key, vars) => interpolate(lookup(key) ?? key, vars);

/** `t('columns.title')` → `content:dataTable.columns.title` in the active language. */
export function useTableT(): TableT {
  const { t, i18n } = useTranslation(CONTENT_NS);
  return useCallback(
    (key: string, vars?: Vars) => {
      const full = `dataTable.${key}`;
      if (i18n?.isInitialized && i18n.exists(full, { ns: CONTENT_NS })) {
        return t(full, { ...vars, ns: CONTENT_NS }) as string;
      }
      return tableTEnglish(key, vars);
    },
    [t, i18n],
  );
}

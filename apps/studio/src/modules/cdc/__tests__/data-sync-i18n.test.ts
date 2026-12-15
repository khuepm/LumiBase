import { describe, expect, it } from 'vitest';
import en from '@/locales/en/data-sync.json';
import vi from '@/locales/vi/data-sync.json';

function flatten(node: unknown, path = ''): Record<string, string> {
  if (typeof node === 'string') return { [path]: node };
  return Object.assign(
    {},
    ...Object.entries(node as object).map(([k, v]) => flatten(v, path ? `${path}.${k}` : k)),
  );
}

const placeholders = (s: string) => [...s.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort();

describe('dataSync bundles', () => {
  const enKeys = flatten(en);
  const viKeys = flatten(vi);

  it('has the same keys and placeholders in English and Vietnamese', () => {
    expect(Object.keys(viKeys).sort()).toEqual(Object.keys(enKeys).sort());
    for (const key of Object.keys(enKeys)) {
      expect(placeholders(viKeys[key]!), key).toEqual(placeholders(enKeys[key]!));
    }
  });

  it('every key the screens ask for literally exists', () => {
    const sources = import.meta.glob(['../*.ts', '../*.tsx'], { query: '?raw', import: 'default', eager: true });
    const asked = Object.values(sources as Record<string, string>).flatMap((source) => [
      ...source.matchAll(
        /'((?:access|activity|delete|detail|empty|error|list|remedy|requestErrors|unavailable|updates|validation|wizard)\.[\w.]+)'/g,
      ),
    ]);
    expect(asked.length).toBeGreaterThan(50);
    for (const [, key] of asked) expect(enKeys, key).toHaveProperty([key!]);
  });
});

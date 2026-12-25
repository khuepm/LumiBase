import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkLocales, compareNamespace, flattenLocale } from '../check-studio-locales.mjs';

const LOCALES = join(import.meta.dirname, '..', '..', 'apps', 'studio', 'src', 'locales');

function tree(files) {
  const root = mkdtempSync(join(tmpdir(), 'studio-locales-'));
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), JSON.stringify(body));
  }
  return root;
}

test('this repository passes: every bundled language has every key of en', () => {
  const { languages, namespaces, problems } = checkLocales(LOCALES);
  assert.deepEqual(problems, []);
  assert.ok(languages.includes('en') && languages.includes('vi'));
  assert.ok(namespaces.length >= 9);
});

test('plural forms count as one key and placeholders are collected', () => {
  const flat = flattenLocale({ a: { n_one: '{{count}} item', n_other: '{{count}} items' }, b: 'Hi {{ name }}' });
  assert.deepEqual([...flat.keys()], ['a.n', 'b']);
  assert.deepEqual([...flat.get('a.n')], ['count']);
  assert.deepEqual([...flat.get('b')], ['name']);
});

test('reports missing keys, extra keys and placeholder drift', () => {
  const problems = compareNamespace(
    { title: 'Languages', greet: 'Hi {{name}}', n_one: '{{count}} item', n_other: '{{count}} items' },
    { greet: 'Chào {{ten}}', n_other: '{{count}} mục', stale: 'x' },
  );
  assert.deepEqual(problems, [
    'missing key "title"',
    'key "greet" lost placeholder {{name}}',
    'key "greet" has unknown placeholder {{ten}}',
    'key "stale" is not in en',
  ]);
});

test('reports a missing namespace file, an unknown one, and a missing reference', () => {
  const root = tree({ 'en/a.json': { k: 'v' }, 'en/b.json': { k: 'v' }, 'vi/a.json': { k: 'v' }, 'vi/c.json': { k: 'v' } });
  assert.deepEqual(checkLocales(root).problems, ['vi/b.json: file is missing', 'vi/c.json: no such namespace in en']);
  const noReference = tree({ 'vi/a.json': { k: 'v' } });
  assert.equal(checkLocales(noReference).problems.length, 1);
});

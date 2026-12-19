#!/usr/bin/env node
/**
 * Missing-key check for the Studio's bundled interface languages (#1164 LM14).
 *
 * `apps/studio/src/locales/en` is the reference. Every other language folder
 * must have the same namespace files, the same keys in each, and the same
 * `{{placeholders}}` in each string. Plural forms (`key_one`, `key_other`, …)
 * count as one key, because languages differ in which forms they have.
 *
 * Exit code 1 with one line per problem; 0 when every language is complete.
 *
 *   node scripts/check-studio-locales.mjs [localesDir]
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REFERENCE = 'en';
const PLURAL_SUFFIX = /_(zero|one|two|few|many|other)$/;

/** `{ a: { b_one: 'x {{n}}' } }` → `Map { 'a.b' → Set{'n'} }`. */
export function flattenLocale(node, prefix = '', out = new Map()) {
  for (const [key, value] of Object.entries(node ?? {})) {
    const path = `${prefix}${key}`;
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      flattenLocale(value, `${path}.`, out);
      continue;
    }
    const name = path.replace(PLURAL_SUFFIX, '');
    const placeholders = out.get(name) ?? new Set();
    for (const match of String(value).matchAll(/\{\{\s*([\w.]+)[^}]*\}\}/g)) placeholders.add(match[1]);
    out.set(name, placeholders);
  }
  return out;
}

/** Problems of one namespace of one language against the reference. */
export function compareNamespace(reference, other) {
  const problems = [];
  const ref = flattenLocale(reference);
  const got = flattenLocale(other);
  for (const [key, placeholders] of ref) {
    if (!got.has(key)) {
      problems.push(`missing key "${key}"`);
      continue;
    }
    const theirs = got.get(key);
    const lost = [...placeholders].filter((name) => !theirs.has(name));
    const extra = [...theirs].filter((name) => !placeholders.has(name));
    if (lost.length) problems.push(`key "${key}" lost placeholder ${lost.map((n) => `{{${n}}}`).join(', ')}`);
    if (extra.length) problems.push(`key "${key}" has unknown placeholder ${extra.map((n) => `{{${n}}}`).join(', ')}`);
  }
  for (const key of got.keys()) if (!ref.has(key)) problems.push(`key "${key}" is not in ${REFERENCE}`);
  return problems;
}

export function checkLocales(root) {
  const problems = [];
  const languages = readdirSync(root).filter((name) => statSync(join(root, name)).isDirectory());
  if (!languages.includes(REFERENCE)) return { languages, problems: [`no reference folder "${REFERENCE}" in ${root}`] };
  const namespaces = readdirSync(join(root, REFERENCE)).filter((file) => file.endsWith('.json'));
  const read = (language, file) => JSON.parse(readFileSync(join(root, language, file), 'utf8'));
  for (const language of languages) {
    if (language === REFERENCE) continue;
    const files = new Set(readdirSync(join(root, language)).filter((file) => file.endsWith('.json')));
    for (const file of namespaces) {
      if (!files.has(file)) {
        problems.push(`${language}/${file}: file is missing`);
        continue;
      }
      for (const problem of compareNamespace(read(REFERENCE, file), read(language, file))) problems.push(`${language}/${file}: ${problem}`);
    }
    for (const file of files) if (!namespaces.includes(file)) problems.push(`${language}/${file}: no such namespace in ${REFERENCE}`);
  }
  return { languages, namespaces, problems };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const root = resolve(process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), '..', 'apps', 'studio', 'src', 'locales'));
  const { languages, namespaces = [], problems } = checkLocales(root);
  if (problems.length > 0) {
    for (const problem of problems) console.error(`check-studio-locales: ${problem}`);
    console.error(`check-studio-locales: ${problems.length} problem(s). Every language must have the keys of "${REFERENCE}".`);
    process.exit(1);
  }
  console.log(`check-studio-locales: ${languages.length} language(s), ${namespaces.length} namespace(s), all keys present.`);
}

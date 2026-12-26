/**
 * XLIFF 1.2 and 2.0 for translation strings (#1362, deferral of epic #1164).
 *
 * XLIFF is bilingual: one file carries a source language and one target
 * language. Export writes one `<file>` per namespace and one unit per key, with
 * the source language's string as `<source>` and the target language's string,
 * when it has one, as `<target>`. Import writes only the target strings; the
 * source is reference text for the translator and is never stored.
 *
 * The parser is a small, strict reader of the XML subset XLIFF uses. It runs on
 * Cloudflare Workers and Node alike (no DOMParser there) and refuses a DOCTYPE,
 * so no entity expansion or external entity is ever processed.
 */
import { TranslationImportError, validateTranslationImport, type TranslationEntry, type TranslationRow } from './translation-strings';

export type XliffVersion = '1.2' | '2.0';
type Status = NonNullable<TranslationEntry['status']>;

// ── Status mapping ──────────────────────────────────────────────────────────
//
// XLIFF has its own state vocabularies. Export writes the closest state plus a
// `lumibase:` sub-state (2.0) or state-qualifier (1.2, machine only) so a round
// trip keeps the exact status; import reads the sub-state first.

const STATE_12: Record<Status, string> = {
  missing: 'new',
  machine: 'needs-review-translation',
  draft: 'translated',
  review: 'needs-review-translation',
  approved: 'final',
};

const STATE_20: Record<Status, string> = {
  missing: 'initial',
  machine: 'initial',
  draft: 'translated',
  review: 'reviewed',
  approved: 'final',
};

const STATUSES = new Set<string>(Object.keys(STATE_12));

function statusFrom12(state: string | undefined, qualifier: string | undefined): Status | undefined {
  switch (state) {
    case 'new':
    case 'needs-translation':
      return 'missing';
    case 'needs-review-translation':
    case 'needs-review-adaptation':
    case 'needs-review-l10n':
      return qualifier === 'mt-suggestion' ? 'machine' : 'review';
    case 'translated':
    case 'needs-adaptation':
    case 'needs-l10n':
      return 'draft';
    case 'signed-off':
    case 'final':
      return 'approved';
    default:
      return undefined;
  }
}

function statusFrom20(state: string | undefined, subState: string | undefined): Status | undefined {
  if (subState?.startsWith('lumibase:')) {
    const own = subState.slice('lumibase:'.length);
    if (STATUSES.has(own)) return own as Status;
  }
  switch (state) {
    case 'initial':
      return 'missing';
    case 'translated':
      return 'draft';
    case 'reviewed':
      return 'review';
    case 'final':
      return 'approved';
    default:
      return undefined;
  }
}

// ── Export ──────────────────────────────────────────────────────────────────

type ExportRow = Pick<TranslationRow, 'language' | 'namespace' | 'key' | 'value' | 'status'>;

function escapeText(value: string, version: XliffVersion): string {
  let out = '';
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (char === '&') out += '&amp;';
    else if (char === '<') out += '&lt;';
    else if (char === '>') out += '&gt;';
    else if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) {
      // Not allowed in XML 1.0. XLIFF 2.0 has <cp/> for it; 1.2 has nothing, so
      // a character reference is written and this module reads it back.
      out += version === '2.0' ? `<cp hex="${code.toString(16).toUpperCase().padStart(4, '0')}"/>` : `&#x${code.toString(16).toUpperCase()};`;
    } else if (char === '\r') out += '&#xD;';
    else out += char;
  }
  return out;
}

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/[\t\n\r]/g, (c) => `&#x${c.charCodeAt(0).toString(16).toUpperCase()};`);
}

/**
 * Build an XLIFF document from the strings of `sourceLanguage` and
 * `targetLanguage`. Every key that either language has becomes a unit; a key
 * the target lacks gets no `<target>`.
 */
export function translationsToXliff(
  rows: readonly ExportRow[],
  options: { version: XliffVersion; sourceLanguage: string; targetLanguage: string },
): { content: string; count: number } {
  const { version, sourceLanguage, targetLanguage } = options;
  const byNamespace = new Map<string, Map<string, { source?: ExportRow; target?: ExportRow }>>();
  for (const row of rows) {
    if (row.language !== sourceLanguage && row.language !== targetLanguage) continue;
    const keys = byNamespace.get(row.namespace) ?? new Map<string, { source?: ExportRow; target?: ExportRow }>();
    byNamespace.set(row.namespace, keys);
    const unit = keys.get(row.key) ?? {};
    keys.set(row.key, unit);
    if (row.language === targetLanguage) unit.target = row;
    else unit.source = row;
  }
  const namespaces = [...byNamespace.keys()].sort((a, b) => a.localeCompare(b));
  const lines: string[] = ['<?xml version="1.0" encoding="UTF-8"?>'];
  let count = 0;
  if (version === '1.2') {
    lines.push('<xliff version="1.2" xmlns="urn:oasis:names:tc:xliff:document:1.2">');
    for (const namespace of namespaces) {
      lines.push(
        `  <file original="${escapeAttr(namespace)}" source-language="${escapeAttr(sourceLanguage)}" target-language="${escapeAttr(targetLanguage)}" datatype="plaintext">`,
        '    <body>',
      );
      const keys = byNamespace.get(namespace)!;
      for (const key of [...keys.keys()].sort((a, b) => a.localeCompare(b))) {
        const unit = keys.get(key)!;
        count += 1;
        lines.push(`      <trans-unit id="${escapeAttr(key)}" resname="${escapeAttr(key)}">`);
        lines.push(`        <source>${escapeText(unit.source?.value ?? '', version)}</source>`);
        if (unit.target) {
          const status = unit.target.status as Status;
          const qualifier = status === 'machine' ? ' state-qualifier="mt-suggestion"' : '';
          lines.push(`        <target state="${STATE_12[status] ?? 'translated'}"${qualifier}>${escapeText(unit.target.value, version)}</target>`);
        }
        lines.push('      </trans-unit>');
      }
      lines.push('    </body>', '  </file>');
    }
  } else {
    lines.push(
      `<xliff version="2.0" xmlns="urn:oasis:names:tc:xliff:document:2.0" srcLang="${escapeAttr(sourceLanguage)}" trgLang="${escapeAttr(targetLanguage)}">`,
    );
    for (const namespace of namespaces) {
      lines.push(`  <file id="${escapeAttr(namespace)}" original="${escapeAttr(namespace)}">`);
      const keys = byNamespace.get(namespace)!;
      let index = 0;
      for (const key of [...keys.keys()].sort((a, b) => a.localeCompare(b))) {
        const unit = keys.get(key)!;
        count += 1;
        index += 1;
        // A unit id is an NMTOKEN, which a key with a space is not, so the key
        // goes in `name` and the id is positional.
        lines.push(`    <unit id="u${index}" name="${escapeAttr(key)}">`);
        const status = unit.target?.status as Status | undefined;
        const state = status ? ` state="${STATE_20[status] ?? 'translated'}" subState="lumibase:${status}"` : '';
        lines.push(`      <segment${state}>`);
        lines.push(`        <source>${escapeText(unit.source?.value ?? '', version)}</source>`);
        if (unit.target) lines.push(`        <target>${escapeText(unit.target.value, version)}</target>`);
        lines.push('      </segment>', '    </unit>');
      }
      lines.push('  </file>');
    }
  }
  lines.push('</xliff>');
  return { content: `${lines.join('\n')}\n`, count };
}

// ── A small XML reader ──────────────────────────────────────────────────────

interface XmlElement {
  name: string;
  attrs: Record<string, string>;
  children: XmlNode[];
}
type XmlNode = XmlElement | string;

const MAX_DEPTH = 64;
const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

function localName(name: string): string {
  const colon = name.indexOf(':');
  return colon === -1 ? name : name.slice(colon + 1);
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);|&/g, (match, ref: string | undefined) => {
    if (!ref) throw new TranslationImportError('The file is not valid XML: a bare "&" must be written "&amp;".');
    if (ref.startsWith('#')) {
      const code = ref[1] === 'x' ? Number.parseInt(ref.slice(2), 16) : Number.parseInt(ref.slice(1), 10);
      if (!Number.isFinite(code) || code > 0x10ffff) throw new TranslationImportError(`The file is not valid XML: bad character reference "${match}".`);
      return String.fromCodePoint(code);
    }
    const named = ENTITIES[ref];
    if (named === undefined) throw new TranslationImportError(`The file is not valid XML: unknown entity "${match}".`);
    return named;
  });
}

/** Parse `content` into its root element. Comments and processing instructions are dropped. */
export function parseXml(content: string): XmlElement {
  const text = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  const root: XmlElement = { name: '#document', attrs: {}, children: [] };
  const stack: XmlElement[] = [root];
  let at = 0;
  const fail = (why: string): never => {
    const line = text.slice(0, at).split('\n').length;
    throw new TranslationImportError(`The file is not valid XML (line ${line}): ${why}.`);
  };
  while (at < text.length) {
    const lt = text.indexOf('<', at);
    if (lt === -1 || lt > at) {
      const end = lt === -1 ? text.length : lt;
      const chunk = text.slice(at, end);
      if (stack.length === 1) {
        if (chunk.trim() !== '') fail('text outside the root element');
      } else stack[stack.length - 1]!.children.push(decodeEntities(chunk));
      at = end;
      continue;
    }
    if (text.startsWith('<!--', at)) {
      const end = text.indexOf('-->', at + 4);
      if (end === -1) fail('a comment is not closed');
      at = end + 3;
    } else if (text.startsWith('<![CDATA[', at)) {
      const end = text.indexOf(']]>', at + 9);
      if (end === -1) fail('a CDATA section is not closed');
      if (stack.length === 1) fail('CDATA outside the root element');
      stack[stack.length - 1]!.children.push(text.slice(at + 9, end));
      at = end + 3;
    } else if (text.startsWith('<?', at)) {
      const end = text.indexOf('?>', at + 2);
      if (end === -1) fail('a processing instruction is not closed');
      at = end + 2;
    } else if (text.startsWith('<!', at)) {
      fail('a DOCTYPE or other declaration is not allowed');
    } else if (text.startsWith('</', at)) {
      const end = text.indexOf('>', at);
      if (end === -1) fail('an end tag is not closed');
      const name = text.slice(at + 2, end).trim();
      const open = stack.pop()!;
      if (stack.length === 0 || open.name !== localName(name)) fail(`</${name}> does not close <${open.name}>`);
      at = end + 1;
    } else {
      const match = /^<([A-Za-z_][\w.:-]*)((?:\s+[A-Za-z_][\w.:-]*\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/.exec(text.slice(at, at + 20_000));
      if (!match) fail('a start tag is malformed');
      const [whole, name, rawAttrs, selfClosing] = match!;
      const attrs: Record<string, string> = {};
      for (const attr of rawAttrs!.matchAll(/([A-Za-z_][\w.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
        const value = attr[2] ?? attr[3] ?? '';
        if (value.includes('<')) fail('an attribute value contains "<"');
        attrs[attr[1]!] = decodeEntities(value);
      }
      const element: XmlElement = { name: localName(name!), attrs, children: [] };
      const parent = stack[stack.length - 1]!;
      if (parent === root && root.children.some((child) => typeof child !== 'string')) fail('a second root element');
      parent.children.push(element);
      if (!selfClosing) {
        if (stack.length > MAX_DEPTH) fail(`elements are nested deeper than ${MAX_DEPTH}`);
        stack.push(element);
      }
      at += whole!.length;
    }
  }
  if (stack.length > 1) fail(`<${stack[stack.length - 1]!.name}> is not closed`);
  const top = root.children.find((child): child is XmlElement => typeof child !== 'string');
  if (!top) throw new TranslationImportError('The file is not valid XML: it has no root element.');
  return top;
}

function elements(node: XmlElement, name?: string): XmlElement[] {
  return node.children.filter((child): child is XmlElement => typeof child !== 'string' && (name === undefined || child.name === name));
}

// Inline elements whose text is the translation; their markup is dropped.
const WRAPPING = new Set(['g', 'mrk', 'pc']);
// Markers with no text; dropped.
const EMPTY_MARKERS = new Set(['sm', 'em']);

/** Text of a `<source>` / `<target>`; throws on placeholders a plain string cannot hold. */
function inlineText(node: XmlElement): string {
  let out = '';
  for (const child of node.children) {
    if (typeof child === 'string') out += child;
    else if (child.name === 'cp') {
      const code = Number.parseInt(child.attrs.hex ?? '', 16);
      if (!Number.isFinite(code)) throw new Error('<cp> needs a hex code point');
      out += String.fromCodePoint(code);
    } else if (WRAPPING.has(child.name)) out += inlineText(child);
    else if (EMPTY_MARKERS.has(child.name)) continue;
    else throw new Error(`inline <${child.name}> is not supported: translation strings are plain text`);
  }
  return out;
}

// ── Import ──────────────────────────────────────────────────────────────────

type RawEntry = { row: number; entry: unknown };

function collect12(root: XmlElement): RawEntry[] {
  const raw: RawEntry[] = [];
  for (const file of elements(root, 'file')) {
    const namespace = file.attrs.original ?? '';
    const language = file.attrs['target-language'] ?? '';
    const units: XmlElement[] = [];
    const walk = (node: XmlElement): void => {
      for (const child of elements(node)) {
        if (child.name === 'trans-unit') units.push(child);
        else if (child.name === 'body' || child.name === 'group') walk(child);
      }
    };
    walk(file);
    for (const unit of units) {
      const row = raw.length + 1;
      const target = elements(unit, 'target')[0];
      if (!target) {
        raw.push({ row, entry: null });
        continue;
      }
      const key = unit.attrs.resname ?? unit.attrs.id ?? '';
      try {
        const status = statusFrom12(target.attrs.state, target.attrs['state-qualifier']);
        raw.push({ row, entry: { language, namespace, key, value: inlineText(target), ...(status ? { status } : {}) } });
      } catch (error) {
        raw.push({ row, entry: { invalid: `${key || `unit ${row}`}: ${(error as Error).message}` } });
      }
    }
  }
  return raw;
}

function collect20(root: XmlElement): RawEntry[] {
  const raw: RawEntry[] = [];
  const language = root.attrs.trgLang ?? '';
  for (const file of elements(root, 'file')) {
    const namespace = file.attrs.original ?? file.attrs.id ?? '';
    const units: XmlElement[] = [];
    const walk = (node: XmlElement): void => {
      for (const child of elements(node)) {
        if (child.name === 'unit') units.push(child);
        else if (child.name === 'group') walk(child);
      }
    };
    walk(file);
    for (const unit of units) {
      const row = raw.length + 1;
      const key = unit.attrs.name ?? unit.attrs.id ?? '';
      const parts = elements(unit).filter((child) => child.name === 'segment' || child.name === 'ignorable');
      const segments = parts.filter((part) => part.name === 'segment');
      if (!segments.some((segment) => elements(segment, 'target').length > 0)) {
        raw.push({ row, entry: null });
        continue;
      }
      try {
        // Segments and ignorables are joined in order; a part without a target
        // contributes its source, as XLIFF 2.0 §4.2.2.2 reads it.
        let value = '';
        for (const part of parts) {
          const target = elements(part, 'target')[0] ?? elements(part, 'source')[0];
          if (target) value += inlineText(target);
        }
        const first = segments[0]!;
        const status = statusFrom20(first.attrs.state, first.attrs.subState);
        raw.push({ row, entry: { language, namespace, key, value, ...(status ? { status } : {}) } });
      } catch (error) {
        raw.push({ row, entry: { invalid: `${key || `unit ${row}`}: ${(error as Error).message}` } });
      }
    }
  }
  return raw;
}

/**
 * Parse an XLIFF 1.2 or 2.0 document into the strings of its target language.
 * A unit with no `<target>` is untranslated and skipped. `expected` refuses a
 * file of the other version.
 */
export function parseTranslationsXliff(content: string, expected?: XliffVersion): TranslationEntry[] {
  const root = parseXml(content);
  if (root.name !== 'xliff') throw new TranslationImportError(`Expected an <xliff> document, not <${root.name}>.`);
  const version = root.attrs.version;
  if (version !== '1.2' && version !== '2.0' && version !== '2.1' && version !== '2.2') {
    throw new TranslationImportError(`XLIFF version "${version ?? ''}" is not supported; use 1.2 or 2.0.`);
  }
  const family: XliffVersion = version === '1.2' ? '1.2' : '2.0';
  if (expected && expected !== family) throw new TranslationImportError(`The file is XLIFF ${version}, not ${expected}.`);
  const raw = family === '1.2' ? collect12(root) : collect20(root);
  // Re-number rows as unit positions, then drop untranslated units.
  const kept = raw.filter((item) => item.entry !== null);
  if (kept.length === 0 && raw.length > 0) throw new TranslationImportError('The file has no <target>: nothing is translated yet.');
  const isBroken = (item: RawEntry) => typeof item.entry === 'object' && item.entry !== null && 'invalid' in item.entry;
  const problems = kept.filter(isBroken).map((item) => ({ row: item.row, message: (item.entry as { invalid: string }).invalid }));
  const readable = kept.filter((item) => !isBroken(item));
  if (problems.length === 0) return validateTranslationImport(readable);
  // Report placeholders and schema errors together, ordered by unit.
  if (readable.length > 0) {
    try {
      validateTranslationImport(readable);
    } catch (error) {
      if (!(error instanceof TranslationImportError)) throw error;
      for (const detail of error.details) if (detail.row !== undefined) problems.push({ row: detail.row, message: detail.message });
    }
  }
  problems.sort((a, b) => a.row - b.row);
  throw new TranslationImportError(`${problems.length} of ${kept.length} strings are not valid; nothing was imported.`, problems.slice(0, 50));
}

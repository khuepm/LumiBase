import { describe, expect, it } from 'vitest';
import { TranslationImportError } from '../translation-strings';
import { parseTranslationsXliff, parseXml, translationsToXliff } from '../translation-xliff';

/** XLIFF 1.2 / 2.0 export and import of translation strings (#1362). */

const rows = [
  { language: 'en', namespace: 'ui', key: 'save', value: 'Save', status: 'approved' },
  { language: 'vi', namespace: 'ui', key: 'save', value: 'Lưu', status: 'approved' },
  { language: 'en', namespace: 'ui', key: 'nav home', value: 'Home & <away>', status: 'approved' },
  { language: 'vi', namespace: 'ui', key: 'nav home', value: 'Trang chủ', status: 'machine' },
  { language: 'en', namespace: 'field', key: 'title', value: 'Title', status: 'approved' },
  { language: 'vi', namespace: 'field', key: 'draft', value: 'Nháp', status: 'draft' },
  { language: 'vi', namespace: 'field', key: 'review', value: 'Duyệt', status: 'review' },
  { language: 'fr', namespace: 'ui', key: 'save', value: 'Enregistrer', status: 'approved' },
];

function importError(run: () => unknown): TranslationImportError {
  try {
    run();
  } catch (error) {
    if (error instanceof TranslationImportError) return error;
    throw error;
  }
  throw new Error('expected a TranslationImportError');
}

describe.each(['1.2', '2.0'] as const)('XLIFF %s', (version) => {
  const exported = translationsToXliff(rows, { version, sourceLanguage: 'en', targetLanguage: 'vi' });

  it('writes one unit per key of either language, and nothing of other languages', () => {
    expect(exported.count).toBe(5);
    expect(exported.content).not.toContain('Enregistrer');
    expect(exported.content).toContain('Home &amp; &lt;away&gt;');
    expect(exported.content.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
  });

  it('round-trips the target strings with their exact status', () => {
    const entries = parseTranslationsXliff(exported.content);
    const byKey = Object.fromEntries(entries.map((e) => [`${e.namespace}/${e.key}`, e]));
    // "field/title" has no Vietnamese string, so it has no <target> and is skipped.
    expect(Object.keys(byKey).sort()).toEqual(['field/draft', 'field/review', 'ui/nav home', 'ui/save']);
    expect(byKey['ui/save']).toEqual({ language: 'vi', namespace: 'ui', key: 'save', value: 'Lưu', status: 'approved' });
    expect(byKey['ui/nav home']?.status).toBe('machine');
    expect(byKey['field/draft']?.status).toBe('draft');
    expect(byKey['field/review']?.status).toBe('review');
  });

  it('refuses the other version when one is asked for', () => {
    const other = version === '1.2' ? '2.0' : '1.2';
    expect(importError(() => parseTranslationsXliff(exported.content, other)).message).toContain(`not ${other}`);
  });

  it('keeps control characters and carriage returns through a round trip', () => {
    const tricky = [{ language: 'vi', namespace: 'ui', key: 'k', value: 'a\u0001b\r\nc\td', status: 'draft' }];
    const { content } = translationsToXliff(tricky, { version, sourceLanguage: 'en', targetLanguage: 'vi' });
    expect(parseTranslationsXliff(content)[0]?.value).toBe('a\u0001b\r\nc\td');
  });
});

describe('XLIFF import from other tools', () => {
  it('reads 1.2 groups, CDATA, <g>/<mrk> text and maps states', () => {
    const content = `<?xml version="1.0"?>
<!-- from a CAT tool -->
<xliff version="1.2" xmlns="urn:oasis:names:tc:xliff:document:1.2">
  <file original="ui" source-language="en" target-language="pt-br" datatype="plaintext">
    <body>
      <group id="g1">
        <trans-unit id="a"><source>A</source><target state="signed-off">Um <g id="1">negrito</g></target></trans-unit>
      </group>
      <trans-unit id="b"><source>B</source><target state="needs-review-translation"><![CDATA[<b> & c]]></target></trans-unit>
      <trans-unit id="c"><source>C</source></trans-unit>
      <trans-unit id="d"><source>D</source><target>Dê</target></trans-unit>
    </body>
  </file>
</xliff>`;
    expect(parseTranslationsXliff(content)).toEqual([
      { language: 'pt-BR', namespace: 'ui', key: 'a', value: 'Um negrito', status: 'approved' },
      { language: 'pt-BR', namespace: 'ui', key: 'b', value: '<b> & c', status: 'review' },
      { language: 'pt-BR', namespace: 'ui', key: 'd', value: 'Dê' },
    ]);
  });

  it('reads 2.0 with several segments, ignorables, <cp/> and <pc>', () => {
    const content = `<xliff xmlns="urn:oasis:names:tc:xliff:document:2.0" version="2.0" srcLang="en" trgLang="vi">
  <file id="content">
    <unit id="u1" name="intro">
      <segment state="final"><source>One.</source><target>Một.</target></segment>
      <ignorable><source> </source></ignorable>
      <segment><source>Two.</source><target><pc id="1">Hai</pc><cp hex="2E"/></target></segment>
    </unit>
    <unit id="u2"><segment state="translated"><source>x</source><target>y</target></segment></unit>
  </file>
</xliff>`;
    expect(parseTranslationsXliff(content)).toEqual([
      { language: 'vi', namespace: 'content', key: 'intro', value: 'Một. Hai.', status: 'approved' },
      { language: 'vi', namespace: 'content', key: 'u2', value: 'y', status: 'draft' },
    ]);
  });

  it('names the unit of every placeholder or invalid string, and imports nothing', () => {
    const content = `<xliff version="1.2"><file original="ui" target-language="vi"><body>
      <trans-unit id="ok"><source>a</source><target>b</target></trans-unit>
      <trans-unit id="ph"><source>a</source><target>Hi <x id="1"/></target></trans-unit>
      <trans-unit id=""><source>a</source><target>c</target></trans-unit>
    </body></file></xliff>`;
    const error = importError(() => parseTranslationsXliff(content));
    expect(error.message).toContain('2 of 3');
    expect(error.details).toEqual([
      { row: 2, message: 'ph: inline <x> is not supported: translation strings are plain text' },
      { row: 3, message: 'key: Too small: expected string to have >=1 characters' },
    ]);
  });

  it('reports schema errors by unit position, like CSV rows', () => {
    const content = `<xliff version="2.0" trgLang="not a code"><file id="ui"><unit id="u1"><segment><source>a</source><target>b</target></segment></unit></file></xliff>`;
    const error = importError(() => parseTranslationsXliff(content));
    expect(error.details[0]).toMatchObject({ row: 1 });
    expect(error.details[0]?.message).toContain('BCP-47');
  });

  it('refuses a file where nothing is translated, an unknown version and a non-XLIFF root', () => {
    expect(importError(() => parseTranslationsXliff('<xliff version="1.2"><file original="ui" target-language="vi"><body><trans-unit id="a"><source>a</source></trans-unit></body></file></xliff>')).message).toContain('no <target>');
    expect(importError(() => parseTranslationsXliff('<xliff version="1.1"/>')).message).toContain('"1.1" is not supported');
    expect(importError(() => parseTranslationsXliff('<html/>')).message).toContain('<xliff>');
    expect(importError(() => parseTranslationsXliff('<xliff version="1.2"/>')).message).toContain('no translation strings');
  });
});

describe('the XML reader', () => {
  it('refuses a DOCTYPE, so no entity is ever expanded', () => {
    const bomb = '<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "aaaa">]><xliff version="1.2">&a;</xliff>';
    expect(importError(() => parseXml(bomb)).message).toContain('DOCTYPE');
  });

  it('refuses malformed documents with the line', () => {
    expect(importError(() => parseXml('<a>\n<b></a>')).message).toMatch(/line 2.*<\/a> does not close <b>/);
    expect(importError(() => parseXml('<a>')).message).toContain('<a> is not closed');
    expect(importError(() => parseXml('<a/><b/>')).message).toContain('second root');
    expect(importError(() => parseXml('<a>&nbsp;</a>')).message).toContain('unknown entity');
    expect(importError(() => parseXml('<a>R&D</a>')).message).toContain('bare "&"');
    expect(importError(() => parseXml('')).message).toContain('no root element');
  });

  it('decodes entities in text and attributes and strips namespace prefixes', () => {
    const root = parseXml('\uFEFF<x:a q=\'&quot;1&#x41;\'>&lt;&#233;&gt;</x:a>');
    expect(root).toEqual({ name: 'a', attrs: { q: '"1A' }, children: ['<é>'] });
  });

  it('caps nesting depth', () => {
    expect(importError(() => parseXml(`${'<a>'.repeat(100)}${'</a>'.repeat(100)}`)).message).toContain('nested deeper');
  });
});

import { describe, it, expect } from 'vitest';
import {
  escapeHtml,
  extractVariables,
  htmlToText,
  renderTemplate,
  TemplateTooLargeError,
} from '../index';

/**
 * Render engine coverage:
 *   1. Escaped vs raw substitution.
 *   2. Layout {{content}} composition + layout-level vars.
 *   3. Missing-variable collection (no literal {{x}} left in output).
 *   4. Text fallback derived from HTML when bodyText absent.
 *   5. extractVariables helper.
 */

describe('renderTemplate', () => {
  it('HTML-escapes double-brace vars by default', () => {
    const out = renderTemplate(
      { subject: 'Hi {{name}}', bodyHtml: '<p>{{msg}}</p>' },
      null,
      { name: 'A&B', msg: '<script>x</script>' },
    );
    expect(out.subject).toBe('Hi A&amp;B');
    expect(out.html).toBe('<p>&lt;script&gt;x&lt;/script&gt;</p>');
    expect(out.missing).toEqual([]);
  });

  it('does not escape triple-brace (raw) vars', () => {
    const out = renderTemplate(
      { subject: 's', bodyHtml: '<div>{{{block}}}</div>' },
      null,
      { block: '<b>bold</b>' },
    );
    expect(out.html).toBe('<div><b>bold</b></div>');
  });

  it('composes the template body into the layout content slot', () => {
    const out = renderTemplate(
      { subject: 'Welcome', bodyHtml: '<p>Hello {{name}}</p>' },
      { html: '<html><body><h1>{{siteName}}</h1>{{content}}</body></html>' },
      { name: 'Sam', siteName: 'LumiBase' },
    );
    expect(out.html).toBe(
      '<html><body><h1>LumiBase</h1><p>Hello Sam</p></body></html>',
    );
  });

  it('collects missing variables and never leaves a literal placeholder', () => {
    const out = renderTemplate(
      { subject: '{{a}}', bodyHtml: '<p>{{b}} {{c}}</p>' },
      null,
      { a: 'x' },
    );
    expect(out.html).toBe('<p> </p>');
    expect(out.missing.sort()).toEqual(['b', 'c']);
  });

  it('derives a text fallback from HTML when bodyText is absent', () => {
    const out = renderTemplate(
      { subject: 's', bodyHtml: '<h1>Title</h1><p>Line one</p><p>Line two</p>' },
      null,
      {},
    );
    expect(out.text).toBe('Title\nLine one\nLine two');
  });

  it('inserts a value once: what it contains is text, not template code', () => {
    const value = '{{{link}}} {{other}} {{content}}';
    const out = renderTemplate(
      { subject: '{{name}}', bodyHtml: '<p>{{name}}</p>{{{block}}}', bodyText: '{{name}} {{{block}}}' },
      { html: '<h1>{{site}}</h1>{{content}}<hr>{{{ content }}}' },
      { name: value, block: '<b>{{other}}</b>', site: '{{other}}', link: '<i>LINK</i>', other: 'OTHER' },
    );
    const body = `<p>${value}</p><b>{{other}}</b>`;
    expect(out).toEqual({
      subject: value,
      html: `<h1>{{other}}</h1>${body}<hr>${body}`,
      text: `${value} <b>{{other}}</b>`,
      missing: [],
    });
  });

  it('uses an explicit bodyText (substituted) when provided', () => {
    const out = renderTemplate(
      { subject: 's', bodyHtml: '<p>{{x}}</p>', bodyText: 'plain {{x}}' },
      null,
      { x: 'V' },
    );
    expect(out.text).toBe('plain V');
  });
});

describe('renderTemplate with a size limit', () => {
  const limits = { maxChars: 1_000 };

  it('renders what fits exactly as without a limit', () => {
    const template = { subject: 'Hi {{name}}', bodyHtml: '<p>{{name}} &amp; {{{raw}}}</p>' };
    const vars = { name: 'A<b>', raw: '<i>x</i>' };
    expect(renderTemplate(template, { html: '<main>{{content}}</main>{{name}}' }, vars, limits)).toEqual(
      renderTemplate(template, { html: '<main>{{content}}</main>{{name}}' }, vars),
    );
  });

  it.each([
    ['a body', { subject: 's', bodyHtml: '{{v}}'.repeat(40) }, null],
    ['a subject', { subject: '{{v}}'.repeat(40), bodyHtml: 'b' }, null],
    ['a text body', { subject: 's', bodyHtml: 'b', bodyText: '{{v}}'.repeat(40) }, null],
    ['a raw placeholder', { subject: 's', bodyHtml: '{{{v}}}'.repeat(40) }, null],
    ['a layout around a small body', { subject: 's', bodyHtml: 'b' }, { html: `{{content}}${'{{v}}'.repeat(40)}` }],
    ['a layout that repeats the body', { subject: 's', bodyHtml: '{{v}}'.repeat(8) }, { html: '{{content}}'.repeat(8) }],
    ['a source that is too long before any value', { subject: 's', bodyHtml: 'x'.repeat(1_001) }, null],
  ])('refuses %s that grows past it', (_name, template, layout) => {
    expect(() => renderTemplate(template, layout, { v: 'x'.repeat(30) }, limits)).toThrow(TemplateTooLargeError);
  });

  it('counts the escaped length, which is what is sent', () => {
    // 200 quotes are 200 characters as typed and 1,200 once escaped.
    expect(() => renderTemplate({ subject: 's', bodyHtml: '{{v}}' }, null, { v: '"'.repeat(200) }, limits)).toThrow(TemplateTooLargeError);
    expect(renderTemplate({ subject: 's', bodyHtml: '{{{v}}}' }, null, { v: '"'.repeat(200) }, limits).html).toHaveLength(200);
  });

  it('stops before the result exists: 40,000 placeholders over a 200,000-character value', () => {
    // 8,000,000,000 characters, more than one string can hold. Unbounded, this
    // escapes the value 40,000 times and then fails with a RangeError.
    const template = { subject: 's', bodyHtml: '{{v}}'.repeat(40_000) };
    const started = Date.now();
    expect(() => renderTemplate(template, null, { v: '<'.repeat(200_000) }, { maxChars: 500_000 })).toThrow(TemplateTooLargeError);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe('extractVariables', () => {
  it('finds both double- and triple-brace names, excluding content', () => {
    const vars = extractVariables('{{a}} and {{{b}}}', '{{content}} {{a}} {{c}}');
    expect(vars.sort()).toEqual(['a', 'b', 'c']);
  });
});

describe('escapeHtml / htmlToText', () => {
  it('reads a body of many small script blocks in time proportional to its length', () => {
    const started = Date.now();
    expect(htmlToText(`${'<script>x</script>'.repeat(25_000)}<p>kept</p>`)).toBe('kept');
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('escapes the five sensitive chars', () => {
    expect(escapeHtml(`<>&"'`)).toBe('&lt;&gt;&amp;&quot;&#39;');
  });

  it('strips script/style and collapses block boundaries', () => {
    const text = htmlToText('<style>.x{}</style><p>A</p><p>B</p>');
    expect(text).toBe('A\nB');
  });

  it('leaves no markup residue for overlapping/malformed tags', () => {
    // The char scanner removes every `<…>` span, so even overlapping/nested
    // openers can't leave a tag (or a stray angle bracket) behind. We assert
    // the security-relevant invariant — no `<`, `>`, or `<script` survives —
    // rather than how the surrounding text happens to be sliced.
    for (const input of [
      '<scr<script>ipt>alert(1)</script>',
      '<<div>>text<</div>>',
      '<img src=x onerror=alert(1)>visible',
    ]) {
      const text = htmlToText(input);
      expect(text).not.toMatch(/[<>]/);
      expect(text.toLowerCase()).not.toContain('script');
      expect(text.toLowerCase()).not.toContain('onerror');
    }
    // A well-formed tag in the middle of text keeps the surrounding words.
    expect(htmlToText('hi <b>there</b> friend')).toBe('hi there friend');
  });

  it('does not double-unescape entities', () => {
    // &amp;lt; must decode to the literal "&lt;", NOT to "<".
    expect(htmlToText('&amp;lt;')).toBe('&lt;');
    expect(htmlToText('a &amp;amp; b')).toBe('a &amp; b');
  });
});

describe('renderTemplate — variable values are never re-substituted', () => {
  const vars = { name: '{{{token}}} {{token}}', token: '<i>SECRET</i>' };

  it('keeps braces in a value literal when a layout is used', () => {
    const out = renderTemplate({ subject: 's', bodyHtml: '<p>{{name}}</p>' }, { html: '<b>{{content}}</b>' }, vars);
    expect(out.html).toBe('<b><p>{{{token}}} {{token}}</p></b>');
    expect(out.html).not.toContain('SECRET');
  });

  it('renders the same body with and without a layout', () => {
    const template = { subject: 's', bodyHtml: '<p>{{name}}</p>' };
    const bare = renderTemplate(template, null, vars).html;
    expect(renderTemplate(template, { html: '{{content}}' }, vars).html).toBe(bare);
  });

  it('still substitutes the layout\'s own variables around the body', () => {
    const out = renderTemplate({ subject: 's', bodyHtml: '<p>{{name}}</p>' }, { html: '{{site}}: {{content}} / {{{content}}}' }, { name: 'A', site: 'Acme' });
    expect(out.html).toBe('Acme: <p>A</p> / <p>A</p>');
  });
});

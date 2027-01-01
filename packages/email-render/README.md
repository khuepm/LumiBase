# @lumibase/email-render

A small, safe `{{variable}}` renderer for transactional email. Works without
LumiBase.

It is deliberately not a templating language: no loops, no conditions, no
code. Template authors cannot run anything, and values are HTML-escaped unless
the template asks otherwise. No dependencies; runs on Node, Cloudflare Workers,
Deno and Bun.

```ts
import { renderTemplate } from '@lumibase/email-render';

const email = renderTemplate(
  { subject: 'Welcome, {{name}}', bodyHtml: '<p>Hi {{name}}</p>{{{button}}}' },
  { html: '<html><body>{{content}}<footer>{{siteName}}</footer></body></html>' }, // or null
  { name: '<Ada>', siteName: 'Acme', button: '<a href="https://acme.test">Open</a>' },
);

email.subject; // 'Welcome, &lt;Ada&gt;' (see the note on subjects below)
email.html;    // '…<p>Hi &lt;Ada&gt;</p><a href="https://acme.test">Open</a>…'
email.text;    // plain-text part derived from the HTML
email.missing; // variables the template used but you did not pass
```

## Rules

- `{{ name }}` inserts the value HTML-escaped. Use it for anything a user could
  have typed.
- `{{{ name }}}` inserts the value as is. Use it only for HTML you built
  yourself.
- A variable you did not pass renders as an empty string and is listed in
  `missing`. A literal `{{x}}` never reaches the recipient.
- The layout's `{{content}}` slot receives the rendered body. The layout can
  use the same variables.
- `text` is `bodyText` when the template has one; otherwise it is derived from
  the rendered HTML, so every email has a `text/plain` part.
- Each source is substituted once. A value that itself contains `{{x}}` stays
  literal text; it never expands into another variable.

## Size limit

A template can repeat a placeholder as often as its author likes, so the size
of the result is placeholders × value length. Pass `{ maxChars }` as the fourth
argument when templates or values come from someone else: `renderTemplate`
throws `TemplateTooLargeError` as soon as the subject, the HTML or the text
would pass it, before that string is built.

```ts
renderTemplate(template, layout, vars, { maxChars: 512 * 1024 });
```

**Subjects and `bodyText`.** `{{ name }}` HTML-escapes in the subject and in an
explicit `bodyText` too, although both are plain text. Until that changes, use
`{{{ name }}}` there for a value that may contain `&`, `<` or `>`.

## API

| Export | Purpose |
|---|---|
| `renderTemplate(template, layout, vars, limits?)` | `{ subject, html, text, missing }` |
| `TemplateTooLargeError` | Thrown when a part would pass `limits.maxChars` |
| `TRIPLE_RE`, `PLACEHOLDER_RE` | The placeholder patterns, e.g. to refuse `{{{ }}}` in templates you do not trust |
| `extractVariables(...sources)` | Variable names a template references |
| `escapeHtml(s)` | The escaping `{{ }}` applies |
| `htmlToText(html)` | HTML to plain text |

## License

Apache-2.0

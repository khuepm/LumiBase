# @lumibase/upload-security

Security checks for files your users upload, and safe headers for serving them
back. It works on bytes you already hold (`Uint8Array`) and on strings, so it
has no dependencies and no Node built-ins: the same code runs on Node,
Cloudflare Workers, Deno and Bun.

```ts
import {
  compareDeclaredMime,
  detectPolyglot,
  sanitizeSvg,
  userContentHeaders,
} from '@lumibase/upload-security';

// 1. On upload: do the bytes match the type the client declared?
const verdict = compareDeclaredMime(bytes, 'image/png');
if (!verdict.ok) return reject(verdict.reason); // e.g. 'content_mime_mismatch'

// 2. Is a valid file hiding a second one?
const polyglot = await detectPolyglot(bytes, 'image/png');
if (polyglot) return reject(polyglot); // e.g. 'appended_archive'

// 3. SVG: strip script, event handlers and external references.
const { output, changed, findings } = sanitizeSvg(svgText);

// 4. On download: headers for any response that carries user bytes.
return new Response(body, { headers: userContentHeaders(mime, storageKey) });
```

## Content sniffing

`sniffContentKind(bytes)` classifies a file by its magic bytes (PNG, JPEG, GIF,
WebP, AVIF, MP4, WebM, PDF, ZIP, executables, HTML, SVG, PHP, XML, text).
`compareDeclaredMime(bytes, mime)` turns that into a verdict against the
declared type: a known type must sniff as exactly that type, a text type must
be text and not HTML/SVG/PHP dressed as text, and executables are always
refused. Pass the media type lower-cased and without parameters
(`normalizeMimeType` does that).

## Polyglot detection

`detectPolyglot(bytes, mime)` runs after `compareDeclaredMime` accepted the
file and returns the first reason it finds, or `null`:

| Reason | Meaning |
|---|---|
| `embedded_payload` | Markup, PHP or a script opening inside an image or video |
| `appended_archive` | A ZIP/JAR central directory appended to the file (GIFAR) |
| `embedded_pdf` | A PDF header inside the first KiB of a non-PDF |
| `trailing_data` | Bytes after the PNG `IEND` chunk |
| `pdf_active_content` | PDF JavaScript, launch or rich-media actions |

The individual checks (`hasAppendedZipArchive`, `pngHasTrailingData`,
`pdfHasActiveContent`, …) are exported too.

## SVG sanitiser

`sanitizeSvg(input)` is an allow-list sanitiser: elements and attributes it
does not know are removed, along with script, event handlers, `javascript:`
URLs, `<foreignObject>` and references to external resources. Each removal is
reported in `findings` as `active`, `external` or `unknown`. A clean SVG is
returned byte-identical (`changed: false`), and the pass is idempotent.
`svgSanitizerFindsActiveContent(input)` answers only "would anything active be
removed?".

## Serving policy

`userContentHeaders(mime, key)` returns three headers:

- `Content-Disposition`: `inline` only for passive raster images and video
  (`INLINE_SAFE_MIME_TYPES`); everything else, SVG and PDF included, is an
  `attachment`. The filename loses directory parts, control characters, quotes
  and bidi controls (RTL-override spoofing), with an RFC 5987 `filename*` for
  non-ASCII names.
- `X-Content-Type-Options: nosniff`.
- `Content-Security-Policy`: a sandboxing policy (`USER_CONTENT_CSP`), so a
  file that slipped past the upload checks still cannot run script under your
  origin.

## Subpath imports

`@lumibase/upload-security/content-sniff`, `/svg-sanitizer` and `/serve-policy`
export each part on its own.

## License

Apache-2.0

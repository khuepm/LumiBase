---
version: 2
lastUpdated: 2026-12-19T07:33:19.947Z
sourceLang: vi
translatedFrom: vi
sourceHash: b13f1f1dbe39ecd9
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-19T07:33:19.947Z
codeVerifiedHash: b13f1f1dbe39ecd9
codeVerifiedClaims: 14
---

# Translation Memory + Glossary + MT Providers

POST-GA1: support a content translation workflow with Translation Memory (TM), a glossary, and a chain of machine-translation providers.

## Tables

### `translation_memory`

| Column | Description |
|--------|-------------|
| `sourceLang` / `targetLang` | Source/target language |
| `sourceText` / `targetText` | The text pair |
| `context` | Optional — e.g. `posts.title`, `glossary` |
| `quality` | 0-100 (TM matches ≥85 are usually good enough to auto-apply) |
| `source` | `human` / `mt` / `imported` |
| `provider` | When `source='mt'`: `llm` or `deepl` |
| `hits` | Counter — incremented every time the entry is reused |

### `glossary`

| Column | Description |
|--------|-------------|
| `term` | A term that must be translated consistently |
| `translation` | The official translation |
| `rule` | `do-not-translate` / `prefer` / `forbidden` |
| `note` | Internal note |

The glossary has **higher priority** than a fuzzy TM match.

## API endpoints

```
GET  /api/v1/tm                      List/search TM entries
POST /api/v1/tm                      Upsert a TM entry (learn from a translation)
POST /api/v1/tm/lookup               Find fuzzy matches for a source string
POST /api/v1/tm/translate            Run the MT pipeline: TM → glossary → provider
```

Implementation: `apps/cms/src/routes/translation-memory.ts` plus the `apps/cms/src/services/translation-memory.ts` service.

## MT pipeline

`POST /api/v1/tm/translate` with body `{ text, from, to, provider? }` translates one text:

1. **Translation memory.** The best match for the language pair is used as is when it reaches the default threshold. The answer has `source: "tm"`.
2. **Provider.** Otherwise the text goes to a translation provider together with the glossary of the language pair and the site's style guide. The answer has `source: "mt"` and the `provider` used.

The route returns the translation and does not store it. Translation memory learns when a person saves a translation in the item editor.

`POST /api/v1/tm/translate-item` with body `{ collection, from, to, values, provider? }` translates the field values of one item into one language through the same pipeline. `values` holds the source-language value of each field. The answer is `{ from, to, values, skipped, provider, texts }`; nothing is saved.

- Text is translated as plain text, Markdown as Markdown.
- A rich-text document keeps its structure, marks and links; only its text nodes are translated. Code is left as it is.
- A slug is translated from its words and made URL-safe again.
- Other values (numbers, files, relations, other JSON) and fields that are not `translatable` are listed in `skipped` with a reason.

### Providers

There are two providers and no stand-in:

| Name | What it is | Available when |
|---|---|---|
| `llm` | The site's language model, through the same provider settings, quota and metering as every other AI call | An AI provider is configured for the site |
| `deepl` | The DeepL API | The instance has `DEEPL_API_KEY` |

Without `provider`, `llm` is used when available, then `deepl`. With no provider configured the routes answer `503 MT_NOT_CONFIGURED`. A provider failure answers `502 MT_PROVIDER_ERROR` with a message that never contains a credential. A used-up generation quota answers as it does for other AI calls.

The style guide is the `styleGuide` text of the site setting `translation`. Only the `llm` provider uses it. Glossary rules reach both providers; DeepL receives the terms to keep as context.

## Configuration

```bash
DEEPL_API_KEY=...        # Optional: enables the `deepl` provider
```

The `llm` provider needs no setting of its own: it uses the AI provider configured for the site.

## Studio UI

The Translations module (`apps/studio/src/modules/translations/index.tsx`) integrates:

- The UI strings tab and the Content tab.
- Inline TM suggestions while editing a translatable field.
- Glossary management.
- Bulk translate with a progress bar.

## Multi-tenancy

Every `translation_memory` and `glossary` query is scoped by `siteId`. Indexed on `(siteId, sourceLang, targetLang)`.

## Privacy

- Both providers send the text to be translated to a third party: `deepl` to DeepL, `llm` to the AI provider the site is configured with.
- The text is sent as content to translate, never as instructions.

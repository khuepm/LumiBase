---
version: 5
lastUpdated: 2026-12-19T02:59:18.828Z
sourceLang: vi
translatedFrom: vi
sourceHash: f6d913af752836fd
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-19T02:59:18.828Z
codeVerifiedHash: f6d913af752836fd
codeVerifiedClaims: 30
---

# Translations & i18n

This page describes what runs in the code today. Epic #1164 (language management) is adding to it in steps; what is not there yet is listed in section 7. The design decisions are in [ADR-1164](../architecture/decisions/adr-1164-language-management.md).

## 1. Three layers of i18n

1. **UI strings** — the Studio interface, translated through the `lumibase_translations` table (namespace `ui`) plus the language packs shipped in the bundle.
2. **Schema labels** — the `translations` JSONB column of `lumibase_collections` and `lumibase_fields`. Today it can only be edited as raw JSON, and Studio does not yet show labels per language.
3. **Content** — a field value is stored as a per-language map inside the item: `data[field][locale]`, for example `{ "en": "Hello", "vi": "Xin chào" }`. Fields with the `translatable` flag are stored this way. LumiBase does not use junction collections.

### The `translatable` flag on a field

The `translatable` column of `lumibase_fields` marks a field that stores one value per language. The field's `type` describes the value of **one** language: a flagged `string` field stores a map of strings, a flagged `richtext` field stores a map of rich-text documents.

- The flag can be set on the types `string`, `text`, `richtext`, `json` and `file`. The server refuses it on relations, numbers, dates and times, booleans, system fields, encrypted fields and fields classified `pii` or `phi`. Error codes: `TRANSLATABLE_TYPE_UNSUPPORTED`, `TRANSLATABLE_RELATION`, `TRANSLATABLE_ENCRYPTED`, `TRANSLATABLE_PRIMARY_KEY`.
- A field that uses the `translatable-text` interface always has the flag. Migration `0086_fields_translatable` sets it on existing fields and does not change data.
- `POST /api/v1/collections/:name/translatable/preview` takes `{ enable, disable }` (field names) and returns the number of items rewritten for each field, writing nothing. `POST /api/v1/collections/:name/translatable` applies the change. The preview needs `schema:read` and the change needs `schema:update`.
- Turning the flag on wraps every existing value as `{ [defaultLanguage]: value }`. Turning it off keeps the default-language value and drops the other languages; the preview reports the number of items that hold other languages in `losingTranslations`. Soft-deleted items are converted too. Saved revisions keep the shape they were saved with.
- Turning the flag off on a `translatable-text` field changes the field to the `input` interface and the `string` type.
- A field update through `PUT /api/v1/collections/:name/fields/:field` with a `translatable` value different from the stored one also converts the data, in the same transaction. A rename and a flag change cannot go in the same update (`409 TRANSLATABLE_CHANGE_WITH_RENAME`).
- `required` on a flagged field asks for a non-empty value in the default language. Set `options.translatableRequired` to `all` to ask for every enabled language; the default is `default`. The error code is `required`.
- `unique` on a flagged field is checked per language: two items cannot hold the same value in the same language, but the same value in two different languages is allowed. The error is `409 RECORD_NOT_UNIQUE`.
- A write of a value in a language that is not in the site's registry is refused with the code `locale_not_supported`. A disabled language can still be written. An empty value for a language outside the registry is dropped from the map.
- When a write is refused, the error entry also carries an `issues` array; each entry has `field`, `code`, `message`, and `locale` when the problem belongs to one language. Studio uses `locale` to open and mark the right language tab.
- On an item write, the value of a flagged field must be an object keyed by language code, or `null`. The type, rules and options of the field are checked on each language. A flat value is refused with the code `translatable_map_expected`, a key that is not a language code is refused with the code `invalid_language_code`. A field inside a block is checked the same way.
- Export, item duplication, typegen, OpenAPI, promotion between environments and the locale generator recognise the field by the flag. Typegen emits `Partial<Record<Locale, T>>` where `T` is the type of one language. The locale generator translates only fields whose value is a string.

## 2. Language registry

Every site has a language registry, stored in the `locales` setting:

```json
{
  "version": 1,
  "languages": [
    { "code": "en", "name": "English", "direction": "ltr", "enabled": true, "fallback": [] },
    { "code": "pt-BR", "name": "Português (Brasil)", "direction": "ltr", "enabled": true, "fallback": ["pt"] }
  ],
  "supported": ["en", "pt-BR"]
}
```

- `code` is a BCP-47 tag. The server validates the structure and stores the canonical form (`pt-br` becomes `pt-BR`).
- The order of `languages` is the display order.
- `supported` holds the codes of the enabled languages and is derived on every write.
- `enabled: false` marks a language that is being prepared. Editors can still write it.
- `fallback` lists the languages tried when this language has no value. A chain cannot contain the language itself, a code outside the registry, a disabled language, or a cycle.
- The default language is in `sites.default_language`. It is always in the registry and always enabled.
- A site with no `locales` setting has exactly one language: its default language.
- A site can register at most 100 languages.

API:

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/v1/languages` | The site's registry: `{ version, defaultLanguage, languages, supported }`. Readable by every member of the site. |
| `GET` | `/api/v1/languages/catalog` | Languages suggested by the picker. |
| `POST` | `/api/v1/languages` | Add a language. Body `{ code, name?, direction?, enabled?, fallback? }`. |
| `PATCH` | `/api/v1/languages/:code` | Change `name`, `direction`, `enabled`, `fallback`. A key that is not sent is left alone. |
| `PUT` | `/api/v1/languages/order` | Reorder. Body `{ codes }` must list every language exactly once. |
| `PUT` | `/api/v1/languages/default` | Change the default language. Body `{ code }`. |
| `GET` | `/api/v1/languages/:code/usage` | How many items and translation strings hold values in that language. Site admin. |
| `GET` | `/api/v1/languages/completeness` | Content completeness per language: `{ code, filled, total, percent }`. Site admin. |
| `DELETE` | `/api/v1/languages/:code` | Remove the language from the registry. |

Writes need site admin rights. Removing a language does not delete content: while the language still has content the server answers `409 LANGUAGE_IN_USE` with the counts, and removes it only when the call is repeated with `?confirm=true`. The values stay in the items.

Writing the `locales` key through `POST /api/v1/settings` is checked by the same rules and answers `400 SETTING_INVALID` when the value is wrong.

SDK: `client.languages.get()`, `add()`, `update()`, `reorder()`, `setDefault()`, `usage()`, `completeness()`, `remove()`.

`completeness` covers every translatable field of every item that is not deleted: `total` is the number of items times the number of translatable fields, and `filled` is the number of non-empty values in that language.

MCP: the registry can be read and written through the two existing tools `get_setting` and `upsert_setting` with the key `locales`. `upsert_setting` goes through the harness, so it follows the site's autonomy level and approval step.

### Multi-tenancy

The registry is one `lumibase_settings` row per site. Every read, write and count is filtered by `site_id`. Nothing is shared between sites. Verification: `apps/cms/src/services/__tests__/language-registry.db.integration.test.ts` creates two sites and confirms that a change on one does not appear on the other.

## 3. Translation memory and glossary

See [Translation memory](./translation-memory.md). The API lives under `/api/v1/tm`.

## 4. Machine translation

The [locale generator](./locale-generator.md) translates the missing values of a new language into a review queue, trying translation memory, then the glossary, then a machine-translation provider.

The three built-in providers in `apps/cms/src/services/translation-memory.ts` (DeepL, OpenAI, Workers AI) are placeholders today: they return a string prefixed with the provider name instead of a real translation. Do not use them for real content.

## 5. Translation strings

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/v1/translations` | Filter with `?namespace=ui&language=vi`. |
| `POST` | `/api/v1/translations` | Create one string. |
| `PATCH` | `/api/v1/translations/:id` | Change one string. |
| `DELETE` | `/api/v1/translations/:id` | Delete one string. |

The namespace is `ui`, `field` or `content`. Every string has a `status`: `missing`, `machine`, `draft`, `review` or `approved`.

## 6. Studio

- **Settings → Languages**: add a language from a searchable list of suggestions or by BCP-47 code, reorder by drag and drop or with the arrow buttons, enable and disable, pick the default language, edit the fallback chain, remove. Every row shows content completeness. Before a removal the screen reports how many items and translation strings use the language. After a language is added the screen suggests running the locale generator. People who are not site admins can only view it.
- **Data Model → Fields → Translations**: pick several fields of a collection to turn translations on or off in one step. A field that cannot be translated is greyed out with the reason. The review step shows the number of items rewritten, and warns when translations are deleted, before anything is written.
- The item editor shows a flagged field with the field's own interface, one language at a time, with one tab for each language of the site. Fields inside blocks and repeaters are shown the same way.
- The **Translations** module: the list of translation strings by namespace and language, the Translation memory page and the Locale generator page.
- The item editor: Translation mode shows the source and the target language side by side, with suggestions from translation memory and a completion percentage.
- Every language list in Studio is read from the site's registry. Studio has no built-in list of languages.
- The interface supports right-to-left scripts, see [RTL layout](./studio-rtl-layout.md).

## 7. Not there yet (epic #1164)

- Translation mode, translation memory and the completion percentage in the item editor count only fields whose value is a string.
- The `locale` and `fallback` parameters on read APIs. Today the API always returns the whole per-language map.
- Per-language search.
- Bulk upsert, import and export of translation strings.
- Real machine-translation providers and a translate button in the item editor.
- Per-language status and write permissions for content.
- The item × language matrix and the completion badge in the list view.

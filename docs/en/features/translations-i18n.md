---
version: 17
lastUpdated: 2026-12-26T20:24:34.838Z
sourceLang: vi
translatedFrom: vi
sourceHash: 5623251da957b3e2
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-26T20:24:34.838Z
codeVerifiedHash: 5623251da957b3e2
codeVerifiedClaims: 50
---

# Translations & i18n

This page describes what runs in the code today. Epic #1164 (language management) is adding to it in steps; what is not there yet is listed in section 7. The design decisions are in [ADR-1164](../architecture/decisions/adr-1164-language-management.md).

## 1. Three layers of i18n

1. **UI strings** — the Studio interface, translated through the `lumibase_translations` table (namespace `ui`) plus the language packs shipped in the bundle.
2. **Schema labels** — the `translations` JSONB column of `lumibase_collections` and `lumibase_fields`. Studio shows collection names, labels, notes, placeholders and choice labels in the person's interface language, see [Schema labels per interface language](#schema-labels-per-interface-language).
3. **Content** — a field value is stored as a per-language map inside the item: `data[field][locale]`, for example `{ "en": "Hello", "vi": "Xin chào" }`. Fields with the `translatable` flag are stored this way. LumiBase does not use junction collections.

### Schema labels per interface language

The `translations` column of a collection and of a field holds one entry per interface language:

```json
{
  "vi": {
    "label": "Trạng thái",
    "note": "Item đang ở bước nào",
    "placeholder": "Chọn một",
    "choices": { "draft": "Nháp" }
  }
}
```

- A field uses `label`, `note`, `placeholder` and `choices` (choice value → label). A collection uses `label` (the singular name), `pluralLabel` and `note`.
- Studio picks the text by the person's interface language: the full code first (`pt-BR`), then the base language (`pt`), then the field's or collection's own text. When there is none, Studio shows the API name.
- API names, the keys in `data` and API responses do not change. The server stores `translations` as given.
- A label can be a `$t:<key>` reference to a translation string in the `field` namespace. Studio reads that string in the interface language. When the string does not exist, Studio uses the next fallback step and never shows the raw reference.
- The item editor, the item creation form and the collection list page of the Content module are shown this way. Column headers in a collection's list view still use the original text.

### The `translatable` flag on a field

The `translatable` column of `lumibase_fields` marks a field that stores one value per language. The field's `type` describes the value of **one** language: a flagged `string` field stores a map of strings, a flagged `richtext` field stores a map of rich-text documents.

- The flag can be set on the types `string`, `text`, `richtext`, `json` and `file`. The server refuses it on relations, numbers, dates and times, booleans, system fields, encrypted fields and fields classified `pii` or `phi`. Error codes: `TRANSLATABLE_TYPE_UNSUPPORTED`, `TRANSLATABLE_RELATION`, `TRANSLATABLE_ENCRYPTED`, `TRANSLATABLE_PRIMARY_KEY`.
- A field that uses the `translatable-text` interface always has the flag. Migration `0090_fields_translatable` sets it on existing fields and does not change data.
- `POST /api/v1/collections/:name/translatable/preview` takes `{ enable, disable }` (field names) and returns the number of items rewritten for each field, writing nothing. `POST /api/v1/collections/:name/translatable` applies the change. The preview needs `schema:read` and the change needs `schema:update`.
- Turning the flag on wraps every existing value as `{ [defaultLanguage]: value }`. Turning it off keeps the default-language value and drops the other languages; the preview reports the number of items that hold other languages in `losingTranslations`. Soft-deleted items are converted too. Saved revisions keep the shape they were saved with.
- Turning the flag off on a `translatable-text` field changes the field to the `input` interface and the `string` type.
- A field update through `PUT /api/v1/collections/:name/fields/:field` with a `translatable` value different from the stored one also converts the data, in the same transaction. A rename and a flag change cannot go in the same update (`409 TRANSLATABLE_CHANGE_WITH_RENAME`).
- `required` on a flagged field asks for a non-empty value in the default language. Set `options.translatableRequired` to `all` to ask for every enabled language; the default is `default`. The error code is `required`.
- `unique` on a flagged field is checked per language: two items cannot hold the same value in the same language, but the same value in two different languages is allowed. The error is `409 RECORD_NOT_UNIQUE`.
- A write of a value in a language that is not in the site's registry is refused with the code `locale_not_supported`. A disabled language can still be written. An empty value for a language outside the registry is dropped from the map.
- When a write is refused, the error entry also carries an `issues` array; each entry has `field`, `code`, `message`, and `locale` when the problem belongs to one language. Studio uses `locale` to open and mark the right language tab.
- On an item write, the value of a flagged field must be an object keyed by language code, or `null`. The type, rules and options of the field are checked on each language. A flat value is refused with the code `translatable_map_expected`, a key that is not a language code is refused with the code `invalid_language_code`. A field inside a block is checked the same way.
- A `PATCH` of an item merges a language map into the stored value: `{ "title": { "vi": "…" } }` changes only the Vietnamese value and keeps the other languages. `null` for one language removes that language; `null` for the whole field clears the field. `PUT` and a revision restore write the map exactly as sent.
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

### Reading one language: `locale` and `fallback`

Without `locale`, a read API returns a `translatable` field as it is stored: the whole `{ "<code>": value }` map. This is the earlier behaviour and it has not changed.

With `locale`, each `translatable` field returns one value:

1. The value of the requested language, if it is not empty.
2. If it is empty: the first language with a value in that language's fallback chain, then the site's default language.
3. If no language has a value: `null`.

| Parameter | Meaning |
|---|---|
| `locale=vi` | The language to read. It must be an enabled language of the site. Letter case does not matter: `fr-ca` is read as `fr-CA`. |
| `fallback=true` or absent | Use the fallback chain from the registry, then the default language. |
| `fallback=false` | No fallback. A language with no value returns `null`. |
| `fallback=fr,en` | Replace the fallback chain with this list, in this order. |

A language that is not in the registry, is disabled, or is malformed returns `400 LOCALE_NOT_SUPPORTED`. `fallback` without `locale` returns `400 VALIDATION`.

The response says which fields fell back and from which language:

```json
{
  "data": [{ "id": "p2", "data": { "title": "Pomme" } }],
  "meta": {
    "total": 1,
    "limit": 25,
    "offset": 0,
    "locale": { "locale": "fr-CA", "fallback": ["fr", "en"], "fallbacks": { "p2": { "title": "fr" } } }
  }
}
```

`fallbacks` is keyed by item id; each value maps a field path to the language that was used. A field inside a block has a path like `body.0.data.heading`. An item that used no fallback is absent from `fallbacks`.

What to know:

- **Filter and sort.** A `filter` condition or a `sort` on a `translatable` field runs on the value of the requested language. The fallback chain does not apply to filtering and sorting: an item with no value in that language compares as `null`.
- **Relations.** Related items loaded through `fields=alias.*` or `deep` are flattened to the same language, and their fallbacks are recorded under the related item's id.
- **REST.** `GET /api/v1/items/:collection` and `GET /api/v1/items/:collection/:id` accept `locale` and `fallback`. With `locale`, `GET /items/:collection/:id` sends no `ETag`, because a flattened copy is not the basis of an `If-Match` write.
- **GraphQL.** `<collection>` and `<collection>_by_id` accept two arguments, `locale: String` and `fallback: String`. They apply to the nested relations below as well. A `translatable` field has the type `JSON`: the map without `locale`, one value with it. The `_locale` field of each item returns `{ locale, fallbacks }`, or `null` when the query has no `locale`.
- **Delivery.** `GET /api/v1/deliver/page/:site_id/:slug` accepts `locale` and `fallback`. The payload gains a `locale` key with the same structure as `meta.locale`. The cache key and the `ETag` use the resolved language chain, so `fr-ca` and `fr-CA` share one copy, and `fallback=false` is a different copy. An invalid language returns `400` with `Cache-Control: no-store` before every cache tier, so it does not create a new cache variant. The error message on this public endpoint does not list the site's languages.
- **SDK.** `items(name).list({ locale, fallback })`, `items(name).detail(id, fields, { locale, fallback })`, `readItems` and `readItem` send both parameters. `fallback` accepts `false` or an array of language codes.
- **Search.** `GET /api/v1/search?locale=vi` searches and returns `translatable` fields in one language, see [Search](./search.md).
- **Typegen.** For each collection with a `translatable` field, `lumibase types` also generates a `<Collection>Localized` type, in which a `translatable` field is one value. Pass that type on a read with `locale`: `list<PostsLocalized>({ locale: "vi" })`. A `translatable` field inside a block keeps its map type in the generated type.

### Write permissions per language

A `create` or `update` permission row can limit the languages that may be written in `translatable` fields with `locales`, for example `["vi", "fr"]`. `null` or absent means every language. Reading is never limited by language, so a translator can read the source language and write only the assigned ones.

- The server compares the data before and after the write. Changing or removing a value in a language outside the list is refused with `403 LOCALE_FORBIDDEN`, with `issues` naming the field and the language. Sending another language's value back unchanged is not a write.
- The rule lives in the shared item layer, so REST, GraphQL and the MCP tools apply it the same way.
- Grants add up: if another policy of the user grants the same action without a language limit, the limit no longer applies.
- Set `locales` through `POST` or `PATCH /api/v1/policies/:id/permissions`, or the "Writable languages" box on a permission row in Studio.

### Translation status

Each value of a `translatable` field has a status: `missing`, `machine`, `draft`, `review` or `approved`. The status is stored beside the item's data, not inside the `{ "<code>": value }` map.

- `missing` (the language has no value) and `draft` (it has a value and no status was set) are derived, not stored. Items that already exist read as `draft`.
- When a value changes, its status goes back to `draft`. An approval never carries over to different text.
- `GET /api/v1/items/:collection/:id/translation-status` returns `fields` (per field and language), `languages` (one status per language: the lowest among its values) and `writableLanguages` (`null` means every language).
- `PATCH /api/v1/items/:collection/:id/translation-status` with `{ language, status, fields? }` sets the status of the existing values of one language. It needs `update` on the item and write access to that language. The item's data and version do not change.
- A read with `locale` and `translations=approved` returns only `approved` translations: any other value counts as missing and follows the fallback chain. The parameter works on the items API and on delivery, and is part of the cache key. Values inside blocks carry no status and are not filtered.
- The revision of a write has `delta.locales`: the languages that write changed.

### Multi-tenancy

The registry is one `lumibase_settings` row per site. Every read, write and count is filtered by `site_id`. Nothing is shared between sites. Verification: `apps/cms/src/services/__tests__/language-registry.db.integration.test.ts` creates two sites and confirms that a change on one does not appear on the other.

## 3. Translation memory and glossary

See [Translation memory](./translation-memory.md). The API lives under `/api/v1/tm`.

## 4. Machine translation

The [locale generator](./locale-generator.md) translates the missing values of a new language into a review queue, trying translation memory, then the glossary, then a machine-translation provider.

There are two translation providers, both real: `llm` is the site's language model, through the same AI provider settings, quota and metering as every other AI call; `deepl` is the DeepL API when the instance has `DEEPL_API_KEY`. With no provider configured the API answers `503 MT_NOT_CONFIGURED`; there is no made-up translation. Details are in [Translation memory](./translation-memory.md).

There are three ways to translate content:

- **In the item editor.** The "Translate with AI" button opens a dialog to choose the source language, the target languages and the fields. Each target language is its own request to `POST /api/v1/tm/translate-item`, so each can fail, be retried or be cancelled on its own. The translations fill the form; nothing is saved until you save the item. By default only fields that have no translation yet are filled.
- **In a Flow.** The `translate` operation translates the `translatable` fields of one item and returns `translations` per language as the step's output. It does not write the item. Options: `collection`, `itemId`, `from`, `to`, `fields`, `provider`.
- **By an agent.** The `repairTranslation` skill translates into a version branch under the existing autonomy and provenance rules.

## 5. Translation strings

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/v1/translations` | Filter with `?namespace=ui&language=vi`. Add `fallback=true` to take missing keys from the language's fallback chain. `?missing=vi` lists the strings that language lacks. |
| `POST` | `/api/v1/translations/bulk` | Create or update up to 2000 strings in one call. |
| `GET` | `/api/v1/translations/export` | Returns every string as one `json` or `csv` document, or the strings of one language as XLIFF `xliff12` / `xliff20` (`?format=`). |
| `POST` | `/api/v1/translations/import` | Upserts the strings of a `json`, `csv` or XLIFF document. |
| `POST` | `/api/v1/translations` | Create one string. |
| `PATCH` | `/api/v1/translations/:id` | Change one string. |
| `DELETE` | `/api/v1/translations/:id` | Delete one string. |

The namespace is `ui`, `field` or `content`. Every string has a `status`: `missing`, `machine`, `draft`, `review` or `approved`.

- **Fallback**: with `language=pt-BR&fallback=true`, a key that `pt-BR` does not have, or has as a blank value, is taken from the next language in the registry's fallback chain, and last from the default language. Each row keeps its own `language`, so the client can tell which rows are fallbacks. `meta` returns `language` and `fallback`. Without `fallback`, the list holds only the strings of the language asked for.
- **Missing**: `?missing=vi` returns the keys that have a string in another language but that `vi` lacks, has as a blank value, or has with status `missing`. Each row is the string to translate from, the default language's when there is one.
- **Bulk upsert**: the body is `{ "entries": [{ "language", "namespace", "key", "value", "status" }] }`. A string is identified by `language` + `namespace` + `key`. An entry without `status` keeps the status of the existing string. One invalid entry refuses the whole call and nothing is written. The response is `{ created, updated, total }`.
- **Export**: the response is `{ format, filename, count, content }`. The `json` form is grouped by language, then namespace. The `csv` form has the columns `namespace,key,language,value,status`.
- **Import**: the body is `{ "format": "json" | "csv" | "xliff" | "xliff12" | "xliff20", "content": "…", "dryRun": false }`. Nested JSON under a namespace becomes dotted keys. `dryRun: true` validates and counts without writing. When a row is wrong, the `400` response names the row numbers and nothing is imported.
- **XLIFF 1.2 and 2.0**: XLIFF is a bilingual format, so export needs `?language=` (the target language) and reads `?source=` (by default the site's default language); the two languages must differ, or the response is `400`. Each namespace is one `<file>`, each key is one unit with the source language's string in `<source>` and the target language's string, when there is one, in `<target>`. In 1.2 the key is in the `id` and `resname` of `<trans-unit>`; in 2.0 the key is in the `name` of `<unit>`. The file name is `translations.<source>-<language>.xlf` (1.2) or `.xliff` (2.0). Import writes only the `<target>` strings; `<source>` is reference text and is never stored. `format: "xliff"` reads both 1.2 and 2.0; `xliff12` and `xliff20` refuse a file of the other version. A unit without `<target>` is untranslated and is skipped. The row number in an error is the position of the unit in the file. Text inside `<g>`, `<mrk>` and `<pc>` is kept, while a placeholder such as `<x/>` or `<ph/>` refuses that unit, because translation strings are plain text. A file with a DOCTYPE is refused.

| `status` | XLIFF 1.2 `state` | XLIFF 2.0 `state` |
|---|---|---|
| `missing` | `new` | `initial` |
| `machine` | `needs-review-translation` + `state-qualifier="mt-suggestion"` | `initial` |
| `draft` | `translated` | `translated` |
| `review` | `needs-review-translation` | `reviewed` |
| `approved` | `final` | `final` |

In 2.0, export also writes `subState="lumibase:<status>"` and import reads it before `state`, so the status survives a round trip. On import, 1.2 `signed-off` is also `approved`. A unit without `state` keeps the status of the existing string.

```json
{ "vi": { "ui": { "save": "Lưu", "nav.home": "Trang chủ" } } }
```

## 6. Studio

- **Settings → Languages**: add a language from a searchable list of suggestions or by BCP-47 code, reorder by drag and drop or with the arrow buttons, enable and disable, pick the default language, edit the fallback chain, remove. Every row shows content completeness. Before a removal the screen reports how many items and translation strings use the language. After a language is added the screen suggests running the locale generator. People who are not site admins can only view it.
- **Data Model → field → Storage tab → Names per language**: a form for the label, note, placeholder and each choice label in every interface language, in place of the JSON editor. A collection's **Display template** tab has the same form for the singular name, the plural name and the note. Every input has a button that picks a translation string and writes a `$t:<key>` reference.
- **Data Model → Fields → Translations**: pick several fields of a collection to turn translations on or off in one step. A field that cannot be translated is greyed out with the reason. The review step shows the number of items rewritten, and warns when translations are deleted, before anything is written.
- The item editor shows a flagged field with the field's own interface, one language at a time, with one tab for each language of the site. Fields inside blocks and repeaters are shown the same way.
- **Language of the item**: a language switcher for the whole item sits above the form. Picking a language there, or on the tab of any field, moves every `translatable` field to that language. Each language shows the percentage of `translatable` fields that have a value, counted over every field type. A field's input area uses the text direction (`ltr` or `rtl`) the registry gives the selected language.
- **Opening language**: an item opens in the site's default language. The "Open items in my language" option opens items in the person's Studio interface language when that language is in the site's registry. A link with `?locale=` always wins. This choice, and the choice to open a collection on Translation mode, are stored in the browser, not on the server.
- The **Translations** module: the list of translation strings by namespace and language, with a "Missing only" filter that shows just the strings the selected language lacks and lets each be translated, buttons to export JSON and CSV, buttons to export the selected language as XLIFF 1.2 or 2.0 with the default language as the source (disabled while the default language is selected), and a button to import a JSON, CSV or XLIFF (`.xlf`, `.xliff`) file; the Translation memory page and the Locale generator page. The **Content** tab is the item × language matrix of one collection: each cell is the percentage of the item's `translatable` fields that have a value in that language, and opens the item editor on that language when selected.
- The item editor: Translation mode shows the source and the target language side by side, with suggestions from translation memory and a completion percentage.
- The item editor shows the status of the language being edited and lets someone who may write it move it to `review` or `approved`. A language that may not be written is shown read-only. Values that "Translate with AI" filled in and that are saved unchanged get the status `machine`.
- Every language list in Studio is read from the site's registry. Studio has no built-in list of languages.
- The interface supports right-to-left scripts, see [RTL layout](./studio-rtl-layout.md).

## 7. Not there yet

These parts are outside epic #1164 and have not been built:

- Translation mode and translation memory work only with fields whose value is a string. The percentage inside Translation mode counts only those fields too.
- `locale` on export. That API still returns the whole per-language map. Preview has a language switcher and a `{locale}` variable in the URL template, see [Visual editing](./visual-editing.md).
- The completion badge in a collection's list view. The matrix in the Translations module shows the same figures.
- Dedicated MCP tools for the language registry. Agents manage the registry through REST `/api/v1/languages`.
- Translation status for values inside blocks. Status is tracked for top-level `translatable` fields only.
- Studio screens whose copy is still written in English in the component. See [Studio RTL layout](./studio-rtl-layout.md) for interface languages.

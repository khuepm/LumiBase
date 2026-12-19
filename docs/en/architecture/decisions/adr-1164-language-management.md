---
version: 1
lastUpdated: 2026-12-18T21:44:11.505Z
sourceLang: en
contentHash: 14080ca52545c379
---

# ADR-1164: Language management (storage model, `translatable` flag, language registry, fallback)

**Date:** 2026-12-19
**Status:** Accepted

## Context

LumiBase has translation memory, a glossary, side-by-side editing, a locale generator and right-to-left support. Three things underneath them are missing:

- **No language registry.** The settings key `locales` holds `{ supported: string[] }`. It has no schema, no dedicated route and no Studio screen. Five server readers and three Studio files each fall back to `['en', 'vi']` on their own.
- **No `translatable` flag.** A field is translatable only when it uses the `translatable-text` interface. That interface id is compared by name in export, duplicate, typegen, OpenAPI, drift detection, environment promotion and the locale generator.
- **Reads do not know about languages.** Items REST, GraphQL and delivery return the whole per-language map. A client that wants one language picks it and falls back by itself.

Directus solves the same problem with a `languages` collection plus one junction collection per translated collection. Its users report the costs: heavy setup per collection and per block, verbose `deep` and `alias` queries, no fallback on the API, and search that ignores translations.

This ADR settles four questions for epic #1164: how translated values are stored, how a field is marked translatable, what the language registry looks like, and how the server picks a value for a requested language.

## Decision

### 1. Storage: keep the per-language map

A translatable field stores an object keyed by language code inside the item: `data[field][locale]`, for example `{ "en": "Hello", "vi": "Xin chào" }`. LumiBase does not add junction collections.

- Drift detection, the three-way merge of environments, export, duplicate, typegen and the locale generator already read this shape. A junction model would need all of them rewritten and a data migration for every site.
- One item stays one row. A read needs no join, and a write of several languages is one conditional update with one revision.
- Inside a block or a repeater the rule is the same: the leaf field holds the map. A block needs no translation setup of its own.

The map holds values only. Per-language workflow state (LM12) is stored beside the map, never inside it, so the shape `data[field][locale]` stays stable for clients.

### 2. `translatable` is a field flag

`lumibase_fields` gains a boolean column `translatable` (default `false`). It is independent of the interface.

- `type` describes the value of **one** language. A translatable `string` field stores a map of strings; a translatable `richtext` field stores a map of rich-text documents.
- The flag is allowed on types that carry language: `string`, `text`, `richtext`, `slug`, `json`, and file references. It is refused on relations, booleans, numbers, dates, identifiers, and on encrypted fields.
- Existing `translatable-text` fields get `translatable = true` in the migration. Their data is not touched. They keep `type: json` and are read as one string per language. `translatable-text` remains as one way to render a translatable string.
- Turning the flag on for a field that has data wraps each value as `{ [defaultLanguage]: value }`. Turning it off keeps the default-language value. Both directions report the number of affected items before they run.
- Server code asks one helper whether a field is translatable. No code outside that helper compares the interface id.

### 3. Language registry: the `locales` setting, with a schema

The registry stays in the site setting `locales`. It gets a Zod schema in `@lumibase/contracts`, a dedicated API and one server reader.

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

- **No new table.** Settings rows are already scoped by site, covered by row-level security, copied when an environment is forked and exported by config-as-code. The registry is a small ordered list that is always read whole.
- **Order** is the order of `languages`. There is no separate sort column.
- **`supported`** is derived on every write: the codes of the enabled languages, in order. Older readers and API clients that read `locales.supported` keep working.
- **A legacy value** `{ supported: [...] }` is read as a registry of enabled languages with names and directions taken from the built-in catalogue. It is rewritten in the new shape on the first write. A site with no `locales` setting has a registry of one language: its default language.
- **Default language** stays in `sites.default_language`. It is always in the registry and always enabled. It cannot be disabled or removed until another language is made the default.
- **Codes** are BCP-47 tags. The server validates the structure and stores the canonical form (`pt-br` becomes `pt-BR`). Duplicates are refused. A registry holds at most 100 languages.
- **Direction** is `ltr` or `rtl`. It defaults from the script of the language and can be changed.
- **`enabled: false`** marks a language that is being prepared. Editors can write it. A read that asks for it by `locale` is refused.
- **Fallback chain** is per language: an ordered list of other registered codes. A chain cannot contain the language itself, a code outside the registry, or a cycle.
- **Removal** never deletes content. The API first reports how many items and translation strings hold values in that language and asks for confirmation. The values stay in the items until someone removes them on purpose.
- Writing `locales` through the generic settings endpoint goes through the same validation.

### 4. Fallback is resolved on the server

Reads accept `locale` and `fallback`.

- **No `locale`:** the response is unchanged. Translatable fields return the whole map. This keeps every existing client working.
- **With `locale`:** each translatable field returns one flat value. The server takes the value in the requested language. If it is empty, it walks the fallback chain of that language in order, then the default language. If nothing is found the field is `null`.
- **Empty** means missing, `null`, an empty string, or a string of white space. An empty rich-text document also counts as empty.
- **`fallback=false`** turns the walk off. **`fallback=fr,en`** replaces the registry chain for that request.
- The response names every field that used a fallback and the language it came from, under `meta.locale`.
- A `locale` that is not an enabled registry language is refused with `400 LOCALE_NOT_SUPPORTED`. Delivery therefore never creates a cache entry for an unknown language. The cache key contains the resolved language and the fallback choice.
- Filter and sort on a translatable field use the requested language.
- Regional tags do not fall back to their base language unless the chain says so. Studio suggests the base language when a regional language is added.

Translation strings use the same chain before the key is returned.

### 5. Decisions on the open points of the spec

- **Import and export of translation strings** supports JSON and CSV. XLIFF is not included. Nothing in the product reads it today, and a translation tool integration is out of scope for the epic.
- **Machine translation** goes through the existing provider seam. A provider with no configuration returns an explicit error. It never returns placeholder text.

## Consequences

- No data migration for existing sites. The only schema change is one boolean column, filled from the interface id.
- A translatable field of a non-string type is a map of that type. Typegen, OpenAPI and validation must wrap the type of one language into a map when the flag is set, and unwrap it when a read carries `locale`.
- A unique rule on a translatable field is checked per language. It cannot use a plain unique index, so it is checked in the write path.
- The registry is a single settings row. Two admins editing it at once overwrite each other at row level. The API accepts whole-registry writes only where order matters, and single-language operations elsewhere.
- Per-language search needs one indexed value per language for each translatable field (LM7).
- A site that wants to translate a relation, for example a different hero image per language, uses a translatable file field or separate items. Relations themselves are not translatable.

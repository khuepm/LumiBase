---
sourceLang: en
version: 4
lastUpdated: 2026-12-14T12:22:37.159Z
contentHash: 0004bd8fc600346a
codeVerified: 2026-12-14T12:22:37.159Z
codeVerifiedHash: 0004bd8fc600346a
codeVerifiedClaims: 2
---

# Content migration

Move a site from another headless CMS into LumiBase: the content model becomes
collections and fields, entries become items, assets become files, and rich text
becomes LumiBase's portable rich-text document. Contentful and MongoDB (Payload
CMS, older Strapi, custom apps) are supported today; Sanity, WordPress and
Strapi's own export use the same framework and follow.

There are two ways in, and both stop for a human before the schema changes:

- **CLI** — `lumibase migrate contentful` or `lumibase migrate mongodb`: dry run by default, `--apply` asks for
  confirmation, then creates the schema and imports entries and assets.
- **Agent skills** — `planContentMigration` and `applyContentMigrationSchema` on
  the governed harness. The apply skill changes the schema, so it always waits for
  approval. Entries are then imported with the CLI.

## Quick start (Contentful)

```bash
# 1. Export the space, drafts included (Contentful CLI)
contentful space export --space-id <space> --include-drafts --content-file space.json

# 2. Dry run: prints the plan, writes nothing
lumibase migrate contentful --file space.json --locale-map en-US=en

# 3. Apply: confirms, creates the schema, uploads assets, imports entries
lumibase migrate contentful --file space.json --locale-map en-US=en --apply
```

The connection comes from `--url` / `--site` / `--token`, the environment, or
`lumibase.config.json`, as for every [CLI command](../cli/index.md). The token
needs schema-admin rights and `create`/`update` on the new collections.

| Flag | Effect |
|------|--------|
| `--file <path>` | The `contentful space export` JSON. Required. |
| `--apply` | Write the schema and content. Without it the command is a dry run. |
| `--yes` | Skip the confirmation prompt. Required in a non-interactive shell (CI). |
| `--prefix <p>` | Prefix for new collection names, e.g. `cf_`. |
| `--locale-map <a=b,…>` | Rename source locales, e.g. `en-US=en,de-DE=de`. Unmapped locales keep their code. |
| `--skip-assets` | Do not download or upload assets; file fields stay empty. |
| `--state <path>` | Resume file for uploaded assets (default `.lumibase/migrate-contentful-<space id>-<site>-<hash>.json`, one per space and destination). |
| `--json` | Print the plan as JSON instead of the readable report. |

## MongoDB (Payload CMS, custom apps)

`lumibase migrate mongodb` reads MongoDB documents and **infers** the content
model from them: MongoDB has no schema to export. Each collection becomes a
content type, each document an entry whose item id is its `_id` (the hex string
of an ObjectId). `--apply`, `--yes`, `--prefix`, `--skip-assets`, `--state` and
`--json` work as for Contentful.

Two ways to read the data:

```bash
# Offline: one <collection>.json per collection, from mongoexport
mongoexport --uri "$MONGODB_URI" --collection posts --jsonArray --out dump/posts.json
lumibase migrate mongodb --dir dump --asset-base-url https://cms.example.com

# Live: the connection string comes from the environment only
export MONGODB_URI='mongodb+srv://user:pass@cluster.example.net'
lumibase migrate mongodb --db cms --collections posts,authors,media
```

The connection string is read from `MONGODB_URI` and never from a flag: it
carries credentials, and a flag value lands in shell history and the process
list. `--uri` is refused. The URI is never printed; driver errors are shown with
any connection string redacted. Documents are read with a streaming cursor in
batches of 500, then held in memory for the schema inference. The driver
(`mongodb`) is loaded only by this command.

| Flag | Effect |
|------|--------|
| `--dir <folder>` | `<collection>.json` files from `mongoexport` (`--jsonArray`, or one document per line). The file name is the collection name. Wins over `MONGODB_URI`. |
| `--db <name>` | Database to read in live mode. Default: the database in the `MONGODB_URI` path. |
| `--collections <a,b>` | Only these collections. |
| `--exclude <a,b>` | Skip these collections. |
| `--field-kind <c.f=kind,…>` | Override an inferred kind, e.g. `posts.summary=longText`. Any kind of the table below except rich text. |
| `--sample <n>` | Documents per collection read to infer the schema (default 1000). Every document is still imported. |
| `--asset-base-url <url>` | Base for relative upload URLs (Payload stores `/api/media/file/<name>`). |
| `--locale <code>` | Locale code the values are imported under (default `en`). |

Without `--collections`, the collections `system.*`, `payload-*` (preferences,
migrations, locks) and `_<slug>_versions` (Payload draft history) are skipped,
with a warning. The resume state is keyed by the database name, or by the
absolute path of `--dir`.

### Inference

The kind of each field comes from the values in the sampled documents. A field is
required when it is present and non-null in every sampled document. `_id`, `__v`
and `_status` are never fields.

| MongoDB value | Kind | LumiBase type |
|---------------|------|---------------|
| string | short text (longer than 255 characters or with a newline: long text) | `string` / `text` |
| int, long | integer (a long beyond the 32-bit range: number, with a warning) | `integer` / `decimal` |
| double, decimal, ints mixed with doubles | number | `decimal` |
| bool | boolean | `boolean` |
| date | date | `datetime` |
| ObjectId (or 24-hex string) matching an `_id` of another collection | entry link | `relation-m2o` when every target is one collection, else `{ collection, id }` |
| array of such ids, or of Payload `{ relationTo, value }` | entry links | id list |
| ObjectId into an upload collection, or an array of them | asset link(s) | `file` / `files` |
| array of strings | text list | `json` · `tags` |
| GeoJSON Point | location | `geometry` |
| nested object, mixed types, other arrays, other BSON types | object, **with a warning** | `json` |

ObjectIds that match no migrated document are kept as their hex ids (short
text) with a warning; inside a link field, the references that do not resolve are
dropped and counted in a warning. Links resolve against every document of every
migrated collection, so a collection left out with `--collections` or `--exclude`
leaves its references unresolved.

**Status.** `_status` (`draft` / `published`, Payload's drafts) sets the item
status. Otherwise a `status` field that only holds `draft`, `published` or
`archived` sets it and is not imported as a field. Everything else is
`published`.

**Credentials.** `hash`, `salt`, `password`, `resetPasswordToken`,
`resetPasswordExpiration`, `apiKey`, `apiKeyIndex`, `loginAttempts`, `lockUntil`
and `sessions` are never migrated (Payload keeps them on auth-collection
documents); a warning names the ones found.

### Payload CMS notes

- **Uploads.** A collection whose documents all carry `filename` and `mimeType`
  is an upload collection: its documents become assets (file name, MIME type,
  size, width, height; `alt` or `title` as the title, `caption` or `description`
  as the description), not entries. Their other fields (image `sizes`, focal
  point, custom fields) are not migrated. Payload usually stores a relative `url`
  such as `/api/media/file/hero.jpg`: pass `--asset-base-url` with the public
  origin of the Payload server, or those uploads have no download URL and are
  skipped with a warning. Without any `url`, the file name is appended to
  `--asset-base-url`.
- **Rich text.** Lexical (`{ root: … }`) and Slate (array of `children` nodes)
  values are **not converted** to LumiBase rich text. They are imported unchanged
  as `object` (`json`) and the dry run names each field. Convert them after the
  import, or keep them as JSON for a renderer that understands them.
- **Localized fields** are stored by Payload as `{ en: …, vi: … }` objects; they
  arrive as `object` with a nested-object warning. Each migration run imports
  under one locale (`--locale`).
- **Blocks and arrays** of objects become `object` with a warning.

## What the dry run shows

```
Source: contentful · 5 content types · 7 entries · 2 assets
Locales: en-US → en, vi (default en)

~ update collection author  (author)
    = name: string [input]  — Required in the source.
    + bio_contentful: json [translatable-text]
    + avatar: string [file]

+ create collection blog_post  (blogPost)
    + title: json [translatable-text]  — Required in the source.
    + body: json [richtext]  — Localized rich text: stored as { locale: document }.
    + author: string [relation-m2o]
    + categories: json [json-raw]  — List of category ids.
    + relation blog_post.author → author (m2o)
…

Conflicts:
  ! author.bio exists as integer; author.bio (json) goes to bio_contentful.

Warnings:
  - blogPost/post-brew.body: inline embed of missing entry missing-entry dropped.
```

`+` is created, `=` already exists with a compatible type, `~` is an existing
collection. Warnings list what cannot be carried over, such as links to entries
missing from the export. Nothing is written in a dry run.

## Field mapping

| Contentful | LumiBase type · interface | Stored value |
|------------|---------------------------|--------------|
| Symbol | `string` · `input` (`select-dropdown` with an *in* validation) | text |
| Symbol / Text, localized | `json` · `translatable-text` | `{ en: "…", vi: "…" }` |
| Text | `text` · `markdown` | text |
| RichText | `json` · `richtext` | [rich-text document](#rich-text) (localized: `{ locale: document }`) |
| Integer / Number | `integer` / `decimal` · `input-number` | number |
| Boolean | `boolean` · `toggle` | boolean |
| Date | `datetime` · `datetime` | ISO string |
| Location | `geometry` · `map` | GeoJSON `{ type: "Point", coordinates: [lon, lat] }` |
| Object | `json` · `json-raw` | as is |
| Array of Symbol | `json` · `tags` | `["a", "b"]` |
| Link to Asset | `string` · `file` | file storage key |
| Array of Asset links | `json` · `files` | storage keys |
| Link to Entry (one content type) | `string` · `relation-m2o` + m2o relation | item id |
| Link to Entry (several content types) | `json` · `json-raw` | `{ collection, id }` |
| Array of Entry links | `json` · `json-raw` | ids (one type) or `{ collection, id }` |
| Other localized types | `json` · `json-raw` | `{ locale: value }` |

Collection and field names become `snake_case` (`blogPost` → `blog_post`).
Names that would shadow a system column (`id`, `status`, `sort`, `created_at`, …)
get a `_field` suffix.

## Rich text

Rich text is stored as a portable JSON document (`@lumibase/contracts/richtext`),
not HTML:

```json
{
  "type": "doc",
  "version": 1,
  "content": [
    { "type": "heading", "level": 2, "content": [{ "type": "text", "text": "Brewing" }] },
    { "type": "paragraph", "content": [
      { "type": "text", "text": "fresh", "marks": ["bold"] },
      { "type": "ref", "ref": { "kind": "item", "collection": "author", "id": "author-lan" },
        "content": [{ "type": "text", "text": "Lan" }] }
    ] },
    { "type": "embed", "ref": { "kind": "file", "id": "<storage key>" } }
  ]
}
```

Blocks: paragraph, heading, quote, list, code, rule, embed, table, custom. Inline:
text with marks (bold, italic, underline, strike, code, superscript, subscript),
link, ref (to an item or file), embed, break. Contentful embedded entries and
assets become `embed` nodes; entry and asset hyperlinks become `ref` nodes, both
pointing at the migrated item or file.

`richTextToHtml`, `richTextToMarkdown` and `richTextToPlainText` render a document.
The HTML renderer escapes every text node and keeps only `http(s)`, `mailto`, `tel`
and relative links, so stored content cannot inject markup or `javascript:` URLs.
Studio shows `richtext` fields as a rendered preview with a raw JSON toggle; the
block editor is tracked in #669 and the `richtext` field type in #695.

## Apply: what happens

1. **Schema.** New collections are created with a **string primary key**, then
   missing fields, then relations. For a collection that already exists, only
   missing fields are added; an existing field is never changed or removed, and a
   name clash with a different type goes to `<name>_<source>` (for example
   `<name>_contentful`) instead.
2. **Assets.** Each asset (default-locale file) is downloaded from the Contentful
   CDN and uploaded through the presigned upload flow, then registered as a file.
   Its storage key is saved to the state file after each upload. The state file
   records its destination (CMS URL and site); a state file written for another
   destination is refused before anything is written, so one site never reuses
   another site's asset keys.
3. **Entries.** Each entry is created with its Contentful id as the item id, keeping
   its status (`published`, `draft`, `archived`). Links therefore resolve in one
   pass.

Re-running `--apply` is safe: an item that already exists is updated in place
(create returns `409 ITEM_ID_EXISTS`, the CLI patches it; any other `409` is
reported as a failure), and assets in the state file are not
uploaded again. A `429` from the rate limiter is retried after `Retry-After`.

## Agent skills

| Skill | Capability | Effect |
|-------|------------|--------|
| `planContentMigration` | `schema:read` | Returns the plan and the dry-run report for the given content types, compared with the site's schema. |
| `applyContentMigrationSchema` | `schema:create`, `schema:update` | Creates the collections, fields and relations of the plan (additive only). Control-plane: always parks for human approval. |

Both take `{ source: "contentful", contentTypes, locales?, collectionPrefix?, localeMap? }`
— the `contentTypes` and `locales` arrays of the space export. Entries and assets
are not sent to the agent; import them with `lumibase migrate --apply`, which
finds the schema already in place.

## Limits

- Contentful and MongoDB today. Sanity (NDJSON export), WordPress (WXR) and
  Strapi's export are planned on the same adapter interface.
- MongoDB: the whole export is held in memory for the inference, so very large
  collections need a machine with matching RAM (or several runs with
  `--collections`). The schema is inferred from at most `--sample` documents per
  collection; a value of another type further on is coerced or left empty.
- MongoDB rich text (Lexical, Slate), nested objects and localized fields are
  imported as JSON, not converted.
- The agent skills take Contentful content types only; MongoDB is CLI-only.
- Many-references are stored as JSON id lists, not m2m relations.
- An existing collection keeps its own primary-key type; with a non-string key,
  items get new ids and links to them do not resolve.
- Collections with an editorial workflow refuse `published` on create; migrate
  into collections without one, or publish through the workflow afterwards.
- Entries are written one request at a time. For very large spaces, expect the
  API rate limit (`LUMIBASE_API_RATE_LIMIT`, 600 requests/min by default) to set
  the pace.

## Related

- [CLI](../cli/index.md)
- [Data import](./data-import.md)
- [AI skills](../ai-skills.md)
- [Field types and configuration](./field-types-and-config.md)

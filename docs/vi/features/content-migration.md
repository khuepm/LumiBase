---
sourceLang: en
version: 4
lastUpdated: 2026-12-14T12:22:37.159Z
translatedFrom: en
sourceHash: 0004bd8fc600346a
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-14T12:22:37.159Z
codeVerifiedHash: 0004bd8fc600346a
codeVerifiedClaims: 2
---

# Content migration

Chuyển một site từ headless CMS khác sang LumiBase: mô hình nội dung thành
collection và field, entry thành item, asset thành file, và rich text thành
document rich-text portable của LumiBase. Hiện hỗ trợ Contentful và MongoDB
(Payload CMS, Strapi bản cũ, ứng dụng tự viết); Sanity, WordPress và bản export
riêng của Strapi dùng cùng framework và sẽ được bổ sung sau.

Có hai cách, và cả hai đều dừng lại chờ con người trước khi đổi schema:

- **CLI** — `lumibase migrate contentful` hoặc `lumibase migrate mongodb`: mặc định là dry run, `--apply` hỏi xác
  nhận rồi mới tạo schema và import entry cùng asset.
- **Agent skills** — `planContentMigration` và `applyContentMigrationSchema` trên
  harness có quản trị. Skill apply đổi schema nên luôn chờ phê duyệt. Sau đó entry
  được import bằng CLI.

## Bắt đầu nhanh (Contentful)

```bash
# 1. Export the space, drafts included (Contentful CLI)
contentful space export --space-id <space> --include-drafts --content-file space.json

# 2. Dry run: prints the plan, writes nothing
lumibase migrate contentful --file space.json --locale-map en-US=en

# 3. Apply: confirms, creates the schema, uploads assets, imports entries
lumibase migrate contentful --file space.json --locale-map en-US=en --apply
```

Kết nối lấy từ `--url` / `--site` / `--token`, biến môi trường, hoặc
`lumibase.config.json`, như mọi [lệnh CLI](../cli/index.md). Token cần quyền quản
trị schema và quyền `create`/`update` trên các collection mới.

| Flag | Tác dụng |
|------|----------|
| `--file <path>` | File JSON từ `contentful space export`. Bắt buộc. |
| `--apply` | Ghi schema và nội dung. Không có flag này thì lệnh chỉ là dry run. |
| `--yes` | Bỏ qua câu hỏi xác nhận. Bắt buộc trong shell không tương tác (CI). |
| `--prefix <p>` | Tiền tố cho tên collection mới, ví dụ `cf_`. |
| `--locale-map <a=b,…>` | Đổi tên locale nguồn, ví dụ `en-US=en,de-DE=de`. Locale không được map giữ nguyên mã. |
| `--skip-assets` | Không tải xuống hay upload asset; các field file để trống. |
| `--state <path>` | File để chạy tiếp cho các asset đã upload (mặc định `.lumibase/migrate-contentful-<space id>-<site>-<hash>.json`, mỗi space và mỗi đích một file). |
| `--json` | In kế hoạch dạng JSON thay vì báo cáo dễ đọc. |

## MongoDB (Payload CMS, ứng dụng tự viết)

`lumibase migrate mongodb` đọc document MongoDB và **suy ra** mô hình nội dung từ
chính các document đó: MongoDB không có schema để export. Mỗi collection thành
một content type, mỗi document thành một entry có id item là `_id` của nó (chuỗi
hex của ObjectId). `--apply`, `--yes`, `--prefix`, `--skip-assets`, `--state` và
`--json` hoạt động như với Contentful.

Hai cách đọc dữ liệu:

```bash
# Offline: one <collection>.json per collection, from mongoexport
mongoexport --uri "$MONGODB_URI" --collection posts --jsonArray --out dump/posts.json
lumibase migrate mongodb --dir dump --asset-base-url https://cms.example.com

# Live: the connection string comes from the environment only
export MONGODB_URI='mongodb+srv://user:pass@cluster.example.net'
lumibase migrate mongodb --db cms --collections posts,authors,media
```

Connection string chỉ được đọc từ `MONGODB_URI`, không bao giờ từ flag: nó chứa
thông tin đăng nhập, và giá trị của flag sẽ nằm lại trong lịch sử shell và danh
sách tiến trình. `--uri` bị từ chối. URI không bao giờ được in ra; lỗi của driver
được hiển thị với mọi connection string đã bị che. Document được đọc bằng cursor
streaming theo lô 500, rồi giữ trong bộ nhớ để suy ra schema. Driver (`mongodb`)
chỉ được nạp bởi lệnh này.

| Flag | Tác dụng |
|------|----------|
| `--dir <folder>` | Các file `<collection>.json` từ `mongoexport` (`--jsonArray`, hoặc mỗi dòng một document). Tên file là tên collection. Được ưu tiên hơn `MONGODB_URI`. |
| `--db <name>` | Database cần đọc ở chế độ live. Mặc định: database trong path của `MONGODB_URI`. |
| `--collections <a,b>` | Chỉ các collection này. |
| `--exclude <a,b>` | Bỏ qua các collection này. |
| `--field-kind <c.f=kind,…>` | Ghi đè kind đã suy ra, ví dụ `posts.summary=longText`. Mọi kind trong bảng dưới trừ rich text. |
| `--sample <n>` | Số document mỗi collection được đọc để suy ra schema (mặc định 1000). Mọi document vẫn được import. |
| `--asset-base-url <url>` | Gốc cho URL upload tương đối (Payload lưu `/api/media/file/<name>`). |
| `--locale <code>` | Mã locale mà các giá trị được import vào (mặc định `en`). |

Khi không có `--collections`, các collection `system.*`, `payload-*` (preferences,
migrations, locks) và `_<slug>_versions` (lịch sử bản nháp của Payload) bị bỏ qua,
kèm cảnh báo. State để chạy tiếp được gắn với tên database, hoặc với đường dẫn
tuyệt đối của `--dir`.

### Suy ra schema

Kind của mỗi field lấy từ giá trị trong các document được lấy mẫu. Một field là
bắt buộc khi nó có mặt và khác null trong mọi document được lấy mẫu. `_id`, `__v`
và `_status` không bao giờ thành field.

| Giá trị MongoDB | Kind | Kiểu LumiBase |
|---------------|------|---------------|
| string | short text (dài hơn 255 ký tự hoặc có xuống dòng: long text) | `string` / `text` |
| int, long | integer (long vượt phạm vi 32-bit: number, kèm cảnh báo) | `integer` / `decimal` |
| double, decimal, int lẫn với double | number | `decimal` |
| bool | boolean | `boolean` |
| date | date | `datetime` |
| ObjectId (hoặc chuỗi 24 ký tự hex) khớp `_id` của collection khác | entry link | `relation-m2o` khi mọi đích thuộc một collection, nếu không thì `{ collection, id }` |
| mảng các id như vậy, hoặc `{ relationTo, value }` của Payload | entry links | danh sách id |
| ObjectId trỏ vào upload collection, hoặc mảng của chúng | asset link(s) | `file` / `files` |
| mảng string | danh sách text | `json` · `tags` |
| GeoJSON Point | location | `geometry` |
| object lồng nhau, kiểu lẫn lộn, mảng khác, kiểu BSON khác | object, **kèm cảnh báo** | `json` |

ObjectId không khớp document nào được migrate thì giữ nguyên dạng id hex (short
text) kèm cảnh báo; trong một field link, các tham chiếu không resolve được bị bỏ
và được đếm trong cảnh báo. Link được resolve trên mọi document của mọi collection
được migrate, nên collection bị loại bằng `--collections` hoặc `--exclude` sẽ để
lại các tham chiếu tới nó không resolve được.

**Trạng thái.** `_status` (`draft` / `published`, bản nháp của Payload) quyết định
trạng thái item. Nếu không có, một field `status` chỉ chứa `draft`, `published`
hoặc `archived` sẽ quyết định trạng thái và không được import thành field. Mọi
trường hợp khác là `published`.

**Thông tin đăng nhập.** `hash`, `salt`, `password`, `resetPasswordToken`,
`resetPasswordExpiration`, `apiKey`, `apiKeyIndex`, `loginAttempts`, `lockUntil`
và `sessions` không bao giờ được migrate (Payload giữ chúng trên document của
auth collection); một cảnh báo nêu tên những field tìm thấy.

### Ghi chú cho Payload CMS

- **Upload.** Collection mà mọi document đều có `filename` và `mimeType` là upload
  collection: document của nó thành asset (tên file, MIME type, kích thước, chiều
  rộng, chiều cao; `alt` hoặc `title` làm tiêu đề, `caption` hoặc `description`
  làm mô tả), không phải entry. Các field khác (`sizes` của ảnh, focal point,
  field tự định nghĩa) không được migrate. Payload thường lưu `url` tương đối như
  `/api/media/file/hero.jpg`: truyền `--asset-base-url` với origin công khai của
  server Payload, nếu không các upload đó không có URL tải xuống và bị bỏ qua kèm
  cảnh báo. Khi không có `url` nào, tên file được nối vào `--asset-base-url`.
- **Rich text.** Giá trị Lexical (`{ root: … }`) và Slate (mảng các node có
  `children`) **không được chuyển đổi** sang rich text của LumiBase. Chúng được
  import nguyên trạng dưới dạng `object` (`json`) và dry run nêu tên từng field.
  Hãy chuyển đổi sau khi import, hoặc giữ dạng JSON cho renderer hiểu được chúng.
- **Field đa ngôn ngữ** được Payload lưu thành object `{ en: …, vi: … }`; chúng
  đến dưới dạng `object` kèm cảnh báo object lồng nhau. Mỗi lần migrate import
  vào một locale (`--locale`).
- **Blocks và array** gồm các object thành `object` kèm cảnh báo.

## Dry run cho thấy gì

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

`+` là sẽ tạo, `=` là đã có với kiểu tương thích, `~` là collection đã có.
Warnings liệt kê những gì không chuyển được, ví dụ link tới entry không có trong
file export. Dry run không ghi gì.

## Ánh xạ field

| Contentful | Kiểu · interface LumiBase | Giá trị lưu |
|------------|---------------------------|-------------|
| Symbol | `string` · `input` (`select-dropdown` nếu có validation *in*) | chuỗi |
| Symbol / Text, có bản địa hoá | `json` · `translatable-text` | `{ en: "…", vi: "…" }` |
| Text | `text` · `markdown` | chuỗi |
| RichText | `json` · `richtext` | [document rich-text](#rich-text) (bản địa hoá: `{ locale: document }`) |
| Integer / Number | `integer` / `decimal` · `input-number` | số |
| Boolean | `boolean` · `toggle` | boolean |
| Date | `datetime` · `datetime` | chuỗi ISO |
| Location | `geometry` · `map` | GeoJSON `{ type: "Point", coordinates: [lon, lat] }` |
| Object | `json` · `json-raw` | giữ nguyên |
| Array of Symbol | `json` · `tags` | `["a", "b"]` |
| Link to Asset | `string` · `file` | storage key của file |
| Array of Asset links | `json` · `files` | các storage key |
| Link to Entry (một content type) | `string` · `relation-m2o` + quan hệ m2o | id của item |
| Link to Entry (nhiều content type) | `json` · `json-raw` | `{ collection, id }` |
| Array of Entry links | `json` · `json-raw` | danh sách id (một type) hoặc `{ collection, id }` |
| Các kiểu khác có bản địa hoá | `json` · `json-raw` | `{ locale: value }` |

Tên collection và field chuyển sang `snake_case` (`blogPost` → `blog_post`). Tên
trùng với cột hệ thống (`id`, `status`, `sort`, `created_at`, …) được thêm hậu tố
`_field`.

## Rich text

Rich text được lưu thành document JSON portable (`@lumibase/contracts/richtext`),
không phải HTML:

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

Block: paragraph, heading, quote, list, code, rule, embed, table, custom. Inline:
text kèm mark (bold, italic, underline, strike, code, superscript, subscript),
link, ref (tới item hoặc file), embed, break. Entry và asset nhúng của Contentful
thành node `embed`; hyperlink tới entry và asset thành node `ref`, cả hai trỏ tới
item hoặc file đã migrate.

`richTextToHtml`, `richTextToMarkdown` và `richTextToPlainText` render một
document. Bộ render HTML escape mọi node text và chỉ giữ link `http(s)`, `mailto`,
`tel` và link tương đối, nên nội dung đã lưu không thể chèn markup hay URL
`javascript:`. Studio hiển thị field `richtext` dưới dạng bản xem trước đã render
kèm nút chuyển sang JSON thô; block editor được theo dõi ở #669 và kiểu field `richtext` ở #695.

## Apply: chuyện gì xảy ra

1. **Schema.** Collection mới được tạo với **khoá chính kiểu chuỗi**, rồi tới các
   field còn thiếu, rồi các quan hệ. Với collection đã có, chỉ thêm field còn
   thiếu; field đã có không bao giờ bị đổi hay xoá, và tên trùng nhưng khác kiểu
   sẽ được đặt thành `<name>_<source>` (ví dụ `<name>_contentful`).
2. **Asset.** Mỗi asset (file của locale mặc định) được tải từ CDN của Contentful
   và upload qua luồng presigned upload, rồi đăng ký thành file. Storage key được
   lưu vào file state sau mỗi lần upload. File state ghi lại đích của nó (URL
   CMS và site); file state viết cho một đích khác bị từ chối trước khi ghi bất
   cứ thứ gì, nên một site không bao giờ dùng lại asset key của site khác.
3. **Entry.** Mỗi entry được tạo với id Contentful làm id của item, giữ nguyên
   trạng thái (`published`, `draft`, `archived`). Nhờ vậy link được resolve trong
   một lượt.

Chạy lại `--apply` là an toàn: item đã có được cập nhật tại chỗ (create trả `409 ITEM_ID_EXISTS`,
CLI patch item đó; mọi `409` khác được báo là lỗi), và asset đã có trong file state không bị upload lại. Lỗi `429`
từ rate limiter được thử lại sau `Retry-After`.

## Agent skills

| Skill | Capability | Tác dụng |
|-------|------------|----------|
| `planContentMigration` | `schema:read` | Trả về kế hoạch và báo cáo dry run cho các content type đã cho, so với schema của site. |
| `applyContentMigrationSchema` | `schema:create`, `schema:update` | Tạo collection, field và quan hệ theo kế hoạch (chỉ thêm). Control-plane: luôn chờ con người phê duyệt. |

Cả hai nhận `{ source: "contentful", contentTypes, locales?, collectionPrefix?, localeMap? }`
— chính là hai mảng `contentTypes` và `locales` của file export. Entry và asset
không gửi cho agent; import chúng bằng `lumibase migrate --apply`, lệnh này sẽ
thấy schema đã sẵn sàng.

## Giới hạn

- Hiện có Contentful và MongoDB. Sanity (export NDJSON), WordPress (WXR) và bản
  export của Strapi đã lên kế hoạch trên cùng interface adapter.
- MongoDB: toàn bộ dữ liệu export được giữ trong bộ nhớ để suy ra schema, nên
  collection rất lớn cần máy có RAM tương ứng (hoặc chạy nhiều lần với
  `--collections`). Schema được suy ra từ tối đa `--sample` document mỗi
  collection; giá trị khác kiểu ở phía sau sẽ bị ép kiểu hoặc để trống.
- Rich text MongoDB (Lexical, Slate), object lồng nhau và field đa ngôn ngữ được
  import dạng JSON, không được chuyển đổi.
- Agent skills chỉ nhận content type của Contentful; MongoDB chỉ dùng qua CLI.
- Tham chiếu nhiều item được lưu thành danh sách id dạng JSON, không phải quan hệ
  m2m.
- Collection đã có giữ nguyên kiểu khoá chính của nó; nếu khoá không phải chuỗi,
  item nhận id mới và link tới chúng không resolve được.
- Collection có editorial workflow từ chối `published` khi tạo; hãy migrate vào
  collection không có workflow, hoặc xuất bản qua workflow sau đó.
- Entry được ghi từng request một. Với space rất lớn, rate limit của API
  (`LUMIBASE_API_RATE_LIMIT`, mặc định 600 request/phút) quyết định tốc độ.

## Liên quan

- [CLI](../cli/index.md)
- [Data import](./data-import.md)
- [AI skills](../ai-skills.md)
- [Field types and configuration](./field-types-and-config.md)

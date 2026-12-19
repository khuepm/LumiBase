---
version: 2
lastUpdated: 2026-12-19T07:33:19.947Z
sourceLang: vi
contentHash: b13f1f1dbe39ecd9
codeVerified: 2026-12-19T07:33:19.947Z
codeVerifiedHash: b13f1f1dbe39ecd9
codeVerifiedClaims: 14
---

# Translation Memory + Glossary + MT Providers

POST-GA1: hỗ trợ workflow dịch nội dung với Translation Memory (TM), Glossary, và machine translation providers theo chain.

## Tables

### `translation_memory`

| Column | Mô tả |
|--------|-------|
| `sourceLang` / `targetLang` | Ngôn ngữ nguồn/đích |
| `sourceText` / `targetText` | Cặp văn bản |
| `context` | Optional — vd `posts.title`, `glossary` |
| `quality` | 0-100 (TM matches ≥85 thường đủ tốt để auto-apply) |
| `source` | `human` / `mt` / `imported` |
| `provider` | Khi `source='mt'`: `llm` hoặc `deepl` |
| `hits` | Counter — tăng mỗi lần entry này được tái dùng |

### `glossary`

| Column | Mô tả |
|--------|-------|
| `term` | Term cần dịch nhất quán |
| `translation` | Bản dịch chính thức |
| `rule` | `do-not-translate` / `prefer` / `forbidden` |
| `note` | Ghi chú nội bộ |

Glossary có **priority cao hơn** fuzzy TM.

## API endpoints

```
GET  /api/v1/tm                      List/search TM entries
POST /api/v1/tm                      Upsert TM entry (learn từ một translation)
POST /api/v1/tm/lookup               Find fuzzy matches cho source string
POST /api/v1/tm/translate            Run MT pipeline: TM → glossary → provider
```

Implementation: `apps/cms/src/routes/translation-memory.ts` + service `apps/cms/src/services/translation-memory.ts`.

## MT pipeline

`POST /api/v1/tm/translate` với body `{ text, from, to, provider? }` dịch một đoạn văn bản:

1. **Translation memory.** Kết quả khớp tốt nhất của cặp ngôn ngữ được dùng nguyên khi đạt ngưỡng mặc định. Câu trả lời có `source: "tm"`.
2. **Provider.** Nếu không, văn bản được gửi tới một provider dịch cùng với glossary của cặp ngôn ngữ và style guide của site. Câu trả lời có `source: "mt"` và `provider` đã dùng.

Route trả về bản dịch và không lưu nó. Translation memory học khi một người lưu bản dịch trong trình sửa item.

`POST /api/v1/tm/translate-item` với body `{ collection, from, to, values, provider? }` dịch giá trị các field của một item sang một ngôn ngữ qua cùng pipeline. `values` chứa giá trị ở ngôn ngữ nguồn của từng field. Câu trả lời là `{ from, to, values, skipped, provider, texts }`; không có gì được lưu.

- Văn bản thường được dịch như văn bản thường, Markdown như Markdown.
- Tài liệu rich text giữ nguyên cấu trúc, mark và link; chỉ các nút văn bản được dịch. Code được giữ nguyên.
- Slug được dịch từ các từ của nó rồi chuyển lại thành dạng an toàn cho URL.
- Các giá trị khác (số, file, relation, JSON khác) và field không `translatable` được liệt kê trong `skipped` kèm lý do.

### Providers

Có hai provider và không có provider giả:

| Tên | Là gì | Dùng được khi |
|---|---|---|
| `llm` | Mô hình ngôn ngữ của site, qua cùng cấu hình provider, quota và đo đếm như mọi lệnh gọi AI khác | Site đã cấu hình một AI provider |
| `deepl` | DeepL API | Instance có `DEEPL_API_KEY` |

Không truyền `provider` thì `llm` được dùng khi có, sau đó là `deepl`. Không cấu hình provider nào thì các route trả về `503 MT_NOT_CONFIGURED`. Provider lỗi thì trả về `502 MT_PROVIDER_ERROR` với thông báo không bao giờ chứa credential. Hết quota generation thì trả lời như các lệnh gọi AI khác.

Style guide là văn bản `styleGuide` của site setting `translation`. Chỉ provider `llm` dùng nó. Quy tắc glossary đến cả hai provider; DeepL nhận các thuật ngữ cần giữ nguyên dưới dạng ngữ cảnh.

## Configuration

```bash
DEEPL_API_KEY=...        # Tùy chọn: bật provider `deepl`
```

Provider `llm` không cần cấu hình riêng: nó dùng AI provider đã cấu hình cho site.

## Studio UI

Module Translations (`apps/studio/src/modules/translations/index.tsx`) tích hợp:

- Tab UI strings + Content tab.
- Inline TM suggestion khi đang edit field translatable.
- Glossary management.
- Bulk translate với progress bar.

## Multi-tenancy

Mọi truy vấn `translation_memory` và `glossary` đều scope `siteId`. Index `(siteId, sourceLang, targetLang)`.

## Privacy

- Cả hai provider đều gửi văn bản cần dịch tới bên thứ ba: `deepl` tới DeepL, `llm` tới AI provider mà site đã cấu hình.
- Văn bản được gửi như nội dung cần dịch, không bao giờ như chỉ dẫn.

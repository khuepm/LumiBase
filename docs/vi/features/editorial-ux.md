---
sourceLang: en
version: 9
lastUpdated: 2026-12-25T06:40:24.576Z
translatedFrom: en
sourceHash: 4148b4f3318da999
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-25T06:40:24.576Z
codeVerifiedHash: 4148b4f3318da999
codeVerifiedClaims: 24
---

# Editorial UX

Những tiện ích nhỏ cho người biên tập mà các headless CMS khác đã có và người
biên tập luôn trông đợi: biết item được xuất bản lần đầu khi nào và đã thay đổi
kể từ đó chưa, đọc bản nháp lẫn nội dung đang chạy trong một truy vấn, sao chép
một item, và giữ autosave ngoài lịch sử revision. Chúng thuộc epic #668.

## Trạng thái xuất bản

Mỗi item mang ba trường bên cạnh `status`:

| Trường | Ý nghĩa |
|-------|---------|
| `firstPublishedAt` | Gán ở lần xuất bản đầu tiên của item. Các lần xuất bản sau không bao giờ đổi nó. |
| `publishedAt` | Lần xuất bản gần nhất. Gỡ xuất bản vẫn giữ nguyên, nên nó có nghĩa là "xuất bản lần cuối lúc". |
| `hasUnpublishedChanges` | `true` khi dữ liệu của một item đã từng được xuất bản bị sửa; lần xuất bản kế tiếp đặt lại `false`. |

Một lần ghi được tính là **xuất bản** khi item chuyển sang `published`, hoặc khi
body của request gửi rõ `status: "published"` trong lúc item đang live (xuất bản
lại — điều mà nút **Publish** của Studio và một release thực hiện). Lần xuất bản
hẹn giờ của scheduler cũng được tính. Lưu dữ liệu mà không đổi gì (lưu rỗng)
không đặt cũng không xoá cờ, và sửa một bản nháp chưa từng được xuất bản thì
không bao giờ đặt cờ.

Item đã ở trạng thái `published` trước migration `0037_item_publication_state`
được backfill bằng thời điểm xuất bản đã hẹn, hoặc lần cập nhật cuối nếu không
có thời điểm hẹn.

Chỉ liệt kê các item đã bị sửa bằng `?modifiedSincePublish=true`:

```bash
curl "$API/api/v1/items/articles?modifiedSincePublish=true" \
  -H "Authorization: Bearer $TOKEN" -H "X-Lumi-Site: $SITE"
```

Trong Studio, panel bên của trình soạn item hiển thị **First published**, **Last
published** và nhãn **Modified since publish**, còn danh sách collection có nút
bật/tắt **Modified since publish**. GraphQL trả các trường này dưới tên
`_firstPublishedAt`, `_publishedAt` và `_hasUnpublishedChanges` (có gạch dưới để
trường nội dung tên `publishedAt` giữ nguyên tên), và trường danh sách nhận đối
số `modifiedSincePublish: Boolean`.

## Đọc theo cohort xuất bản

`GET /items/:collection` và `GET /items/:collection/:id` nhận
`publicationState`:

| Giá trị | Trả về |
|-------|---------|
| `live` | Item `published` nằm trong khung xuất bản (đã tới `publishAt`, chưa tới `unpublishAt`). |
| `preview` | Item `draft` và `published` — đúng thứ một site preview cần. |
| `all` | Không lọc theo cohort (gồm cả archived). |

Quan hệ lồng nhau được mở rộng bằng `fields=author.*` hoặc `deep` đi theo cùng
cohort, nên một trang live không bao giờ nhúng tác giả đang là bản nháp. Trường
danh sách và `_by_id` của GraphQL nhận cùng đối số (`publicationState: live`), và
các trường quan hệ lồng nhau đi theo nó.

Người gọi ẩn danh và người dùng realm frontend luôn nhận `live`, bất kể yêu cầu
gì: `?publicationState=preview` không thể làm lộ bản nháp ra công chúng. Không
truyền tham số thì không có gì thay đổi — chỉ RBAC quyết định người gọi đọc được
gì, như trước. Giá trị lạ bị từ chối với `400 VALIDATION`.

## Nhân bản (lưu thành bản sao)

`POST /items/:collection/:id/duplicate` tạo một bản sao ở trạng thái **draft**
qua đường tạo item thông thường, nên người gọi cần `read` trên bản gốc và
`create` trên collection, đồng thời validation, hook, revision khởi tạo và change
feed đều áp dụng. Trường người gọi không đọc được thì không được sao chép.

```json
{ "relations": "reference", "translations": true }
```

| Tuỳ chọn | Giá trị | Mặc định | Ý nghĩa |
|--------|--------|---------|---------|
| `relations` | `reference`, `deep`, `none` | `reference` | `reference` sao chép liên kết nhiều-nhiều (bản sao trỏ tới cùng các đích). `deep` sao chép thêm một tầng item con một-nhiều sang bản sao. `none` chỉ sao chép item. Khoá ngoại nhiều-một là dữ liệu thường và luôn được giữ. |
| `translations` | `true` / `false` | `true` | `false` chỉ giữ một locale của mọi trường `translatable-text`. |
| `locale` | mã locale | mặc định của site | Locale được giữ khi `translations` là `false`. |
| `overrides` | object | — | Giá trị trường đặt lên bản sao, áp dụng sau cùng. |

Trường chuỗi duy nhất (`unique: true`) và trường tên `slug` được thêm hậu tố mà
chưa item live nào giữ: `my-post-copy`, rồi `my-post-copy-2`, và cứ thế. Bản sao
của bản sao không bị chồng hậu tố. Giá trị duy nhất khác (số, object) bị bỏ để
bản sao không bị trùng. Collection có khoá chính do người dùng cung cấp sẽ nhận
một id sinh tự động cho bản sao.

Phản hồi là `201 { data: <copy>, meta: { sourceId, related } }`, trong đó
`related` liệt kê id của các item con và dòng junction đã sao chép theo từng
collection, và một mục audit `item_duplicated` ghi lại bản gốc và bản sao. Trong
Studio, nút **Duplicate** ở đầu trình soạn item đưa ra ba chế độ quan hệ và mở
bản sao. Trong danh sách collection, **Duplicate (n)** sao chép mọi item đang
chọn (theo tham chiếu), mỗi item một request, nên mỗi bản sao có kiểm tra quyền,
revision và mục audit riêng; một bản sao thất bại không chặn các bản còn lại và
được báo cạnh nút.

## Ghi không tạo revision

Autosave và lần ghi bằng máy có thể bỏ dòng revision bằng
`PATCH /items/:collection/:id?saveRevision=false` (cả `PUT`). Item, activity log,
change feed và realtime vẫn cập nhật như thường; chỉ lịch sử revision bị bỏ qua.
Lần lưu rõ ràng không kèm cờ vẫn ghi revision như trước. Lần ghi do agent thực
hiện luôn ghi revision, bất kể cờ: revision đó là bản ghi provenance của agent.

Trong SDK: `client.items('articles').patchWithoutRevision(id, { data })`.

### Giới hạn lưu revision

Collection có thể giới hạn lịch sử trong meta:

```json
{ "meta": { "revisionRetention": { "maxRevisions": 50, "maxAgeDays": 90 } } }
```

Lượt quét `revision-retention` mỗi giờ (Docker ở phút :23; trên Cloudflare
Workers bằng Cron Trigger hằng giờ) xoá, theo từng item, các revision vượt quá
`maxRevisions` bản mới nhất và các revision cũ hơn `maxAgeDays`. Nó không bao giờ
xoá revision mới nhất của một item, revision đang staged (veto window còn mở),
revision được release ghim, hay revision do agent tạo. Mỗi collection bị xoá dòng
ghi một mục audit `revision_retention_applied`.

## Sắp xếp thủ công

Đặt `meta.manualSort: true` trên một collection để người biên tập tự sắp xếp
item. Khi đó item được liệt kê theo giá trị `sort` (tăng dần, hoà thì theo thời
điểm tạo) mỗi khi request không chỉ định cách sắp xếp khác, item mới được thêm
vào cuối, và delivery API dùng cùng thứ tự khi một section không đặt `orderBy`.

Di chuyển một item bằng `POST /items/:collection/:id/reorder` với một trong các
dạng:

```json
{ "after": "item_a" }
{ "after": null }
{ "before": "item_c" }
```

`after: null` đưa item lên đầu. Mốc là id của item chứ không phải vị trí, nên
dùng được trên mọi trang của một danh sách đã lọc. Giá trị `sort` cách nhau
1024, nên một lần di chuyển thường chỉ ghi đúng item được di chuyển, ở điểm giữa
hai item kề mới. Khi không còn khoảng trống (ví dụ mọi item cũ vẫn ở giá trị mặc
định `0`), collection được đánh số lại một lần theo thứ tự hiện tại, rồi mới áp
dụng lần di chuyển. Lần di chuyển đi qua đường cập nhật thông thường — cần quyền
`update` trên item và quyền ghi `sort` — và không ghi revision. Collection không
bật `manualSort` trả `400 MANUAL_SORT_DISABLED`; đặt một item cạnh chính nó trả
`400 INVALID_REORDER`.

Admin bật sắp xếp thủ công trong Studio tại Data model → Display → Manual
order. Khi đó collection mở ra theo `sort` và bảng có thêm cột Order. Khi cột
đó đang là sort (tăng dần) và người dùng có quyền `update`, có thể kéo dòng
bằng tay cầm — thả phía dưới đích sẽ đặt item sau nó, thả phía trên sẽ đặt
trước nó — hoặc di chuyển bằng Alt+↑/↓. Dưới sort khác, hoặc không có
`update`, không kéo được dòng. Di chuyển thất bại thì thứ tự cũ được khôi phục
kèm lý do. SDK có `client.items('menu').reorder(id, { after })`.

## Sắp xếp và lọc qua quan hệ

Danh sách có thể sắp xếp và lọc theo một field của item mà field many-to-one
trỏ tới, sâu một cấp:

```
GET /api/v1/items/posts?sort=author.name
GET /api/v1/items/posts?sort=-author.name&filter[author.name][_starts_with]=Ad
```

`author` phải là quan hệ m2o của collection; khoá có dấu chấm trên field khác
vẫn là đường dẫn JSON vào field đó. Field liên kết được kiểm tra như field của
chính collection: người dùng cần quyền đọc collection liên kết và field đó,
nếu không request bị từ chối với `403 FIELD_FORBIDDEN` trước khi chạy truy vấn
— cùng câu trả lời như với field bị ẩn, nên cả lời từ chối lẫn thứ tự đều
không cho biết giá trị ẩn có tồn tại hay không. Chỉ những dòng liên kết người
dùng được đọc, trong cohort xuất bản được yêu cầu, mới tham gia; dòng có item
liên kết nằm ngoài phạm vi đó được sắp như thể field rỗng và không khớp bộ lọc
trên field đó. Quan hệ to-many không sắp xếp hay lọc được. Trong Studio, các
cột liên kết của TB06 (`author.name`) sắp xếp được và có trong bộ lọc; cột đọc
qua quan hệ to-many chỉ để hiển thị.

Bản thân cột quan hệ được đọc cùng request danh sách qua `deep`
(`deep[author][fields]=id,name`; quan hệ to-many còn nhận
`deep[tags][limit]`), nên bảng không bao giờ gửi một request cho mỗi dòng.

## Điều hướng trong Studio

- **Danh sách giữ nguyên chế độ xem.** Danh sách collection ghi trang, cách
  sắp xếp, bộ lọc và nút **Modified since publish** vào URL (`?page=`,
  `?sort=`, `?f=`, `?modified=`). Mở một item rồi bấm nút Back của trình duyệt
  sẽ quay lại đúng trang và bộ lọc, và URL có thể chia sẻ hoặc đánh dấu. Chế độ
  xem trong URL được ưu tiên hơn chế độ xem mặc định đã lưu.
- **Breadcrumb.** Trình soạn item và form tạo mới hiển thị
  **Content › collection › item** (tiêu đề, tên hoặc nhãn của item, nếu không
  có thì một id rút gọn). Liên kết collection và mũi tên quay lại đưa về đúng
  chế độ xem danh sách bạn vừa rời, và **Save and return** cùng **Delete** cũng
  quay về đó.
- **Singleton mở thẳng vào form.** Collection được đánh dấu singleton bỏ qua
  danh sách: mở nó sẽ đi thẳng tới item duy nhất, hoặc tới form tạo mới khi
  chưa có item nào. Thêm `?list=1` vào URL danh sách để vẫn xem danh sách.
- **Lỗi kết nối không làm trắng trang.** Các lần đọc tự thử lại sau khi mất
  kết nối, gặp `429` hoặc `502`–`504` (chờ theo `Retry-After` của server, nếu
  không thì 1, 2, 4 giây). Nếu sự cố kéo dài hơn số lần thử lại, hoặc một lần
  lưu thất bại theo cách đó, một hộp **Try again** xuất hiện ở góc màn hình;
  trang giữ nguyên, và với lần lưu thì thử lại sẽ gửi lại đúng thay đổi đó. Các
  lỗi khác (validation, quyền, xung đột) vẫn do màn hình gửi request hiển thị
  như trước. Màn hình bị lỗi khi render sẽ hiện **Try again** và
  **Go to Content** thay vì một trang trống.

## Cùng biên tập

Khi nhiều người cùng mở một item, Studio thể hiện điều đó ở ba mức:

- **Ai đang ở đây.** Avatar của những người biên tập khác nằm ở đầu trình
  soạn, và một banner cho biết item đang được mở ở nơi khác.
- **Trường nào.** Một nhãn cạnh tên trường cho biết ai đang focus trường đó.
  Nhãn biến mất khi họ rời trường, rời item hoặc rời Studio.
- **Khoá mềm.** Lần gõ phím đầu tiên trong một trường sẽ lấy khoá mềm của nó.
  Với mọi người khác, trường chuyển sang chỉ đọc kèm "Ann is editing this
  field" và nút **Take over**; take over sẽ chuyển khoá (server sắp thứ tự các
  lần giành theo đồng hồ của chính nó, nên lần mới nhất thắng) và trường của
  người giữ trước đó lại chuyển sang chỉ đọc. Rời trường sẽ nhả khoá. Khoá là
  phép lịch sự giữa những người biên tập: API không cưỡng chế chúng.

Lưu vẫn có thể bị tranh chấp. Khi ai đó lưu một phiên bản mới hơn trong lúc
bản nháp của bạn đang mở, một banner đề xuất **Merge their changes** hoặc
**Discard mine and load latest** trước khi bạn lưu. Nếu bạn vẫn lưu, lần lưu bị
từ chối (`412`, `If-Match`) và bạn chọn:

- **Merge with latest** — merge ba chiều theo từng trường so với phiên bản bạn
  bắt đầu: trường chỉ bạn sửa giữ giá trị của bạn, trường chỉ họ sửa lấy giá
  trị của họ, và trường cả hai cùng sửa giữ giá trị của bạn và được liệt kê để
  xem lại. Không có gì được lưu cho tới khi bạn lưu lại.
- **Overwrite with my changes** — lưu bản nháp của bạn đè lên phiên bản mới
  nhất.
- **Discard my changes and load latest.**

Protocol đằng sau được mô tả trong
[Realtime / WebSocket](./websockets-realtime.md#presence-focus-trường-và-khoá-mềm).

## Tóm tắt kiểm tra hợp lệ của release

Trước khi một release xuất bản, mọi item mà nó sẽ xuất bản được kiểm tra đầy đủ
— gồm cả trường bắt buộc và điều kiện form-layout, dựa trên snapshot của revision
được ghim nếu release có ghim. `GET /releases/:id/validate` trả về bản tóm tắt
mà không xuất bản:

```json
{ "data": { "valid": false, "checked": 2, "items": [
  { "collection": "pages", "itemId": "p2",
    "issues": [{ "field": "body", "code": "invalid_type", "message": "Invalid input: expected string, received undefined" }] }
] } }
```

Khi xuất bản, cùng phép kiểm tra này chạy trước. Item không hợp lệ không bao giờ
được xuất bản; outcome của nó là `failed` với lý do `VALIDATION_FAILED` kèm
`issues`. Vì vậy release `all_or_nothing` thất bại toàn bộ khi còn item không hợp
lệ; release `best_effort` vẫn xuất bản các item hợp lệ. Release hẹn giờ đi qua
cùng cổng kiểm tra. Ai được đọc, sửa và xuất bản một release được mô tả trong
[Content Releases](./content-releases.md#ai-dùng-được-release).

Trong Studio, **Content → Releases** liệt kê các release. **Check** hiển thị bản
tóm tắt; mỗi lỗi liên kết tới trình soạn item với `#field=<name>`, cuộn tới
trường, focus và làm nổi bật nó. **Publish** bị vô hiệu khi lần kiểm tra gần
nhất còn lỗi. Trường nằm trong một tab form-layout chưa mở sẽ không được focus
tự động — hãy mở tab đó.

## So sánh revision

`GET /items/:collection/:id/revisions/compare?from=&to=` so sánh hai snapshot
bất kỳ của một item: `from` là id của một revision hoặc `empty` (trạng thái
trước khi item tồn tại, mặc định), `to` là id của một revision hoặc `current`
(item đang live, mặc định). Người gọi cần quyền `read` trên item; cả hai phía
được giải mã và che theo quyền đọc trường của người gọi, đúng như một lần đọc
thông thường, nên phép so sánh không bao giờ hiện trường mà chính item sẽ ẩn.
Phản hồi là `{ data: { from, to, before, after, changes } }`, trong đó
`from`/`to` cho biết các revision (`null` cho empty, `"current"` cho item live)
và `changes` là danh sách theo từng trường (`added`, `removed`, `changed`,
`unchanged`).

`POST /items/:collection/:id/revisions/:revisionId/restore` đặt các trường trở
lại giá trị của chúng trong revision đó. Với `{ "fields": ["title"] }` chỉ các
trường đó thay đổi; với body rỗng mọi trường của snapshot được khôi phục. Trường
mà revision chưa có được khôi phục thành `null`, và tên trường lạ trả
`400 UNKNOWN_FIELD`. Việc khôi phục là một lần cập nhật thông thường, nên
validation, pin Law Zero, hook và quyền đều áp dụng, và nó ghi một revision mới
mang provenance của người gọi (không có gì trong lịch sử bị viết lại).

Trong Studio, tab **Revisions** của item có chế độ **Compare**: chọn snapshot
**From** và **To**, mọi trường hiện cạnh nhau theo dạng giá trị — văn bản theo
từng từ, danh sách id hoặc tag theo phần tử thêm và bớt, object và block theo
các đường dẫn lá đã đổi. Khi **From** là một revision, mỗi trường đã đổi có nút
**Restore**. Phép so sánh ở tab **Versions** dùng cùng cách hiển thị. SDK có
`items(name).compareRevisions(id, { from, to })` và
`items(name).restoreRevisionFields(id, revisionId, fields?)`.

## Tóm tắt API

| Method | Path | Ghi chú |
|--------|------|-------|
| `GET` | `/api/v1/items/:collection?publicationState=&modifiedSincePublish=` | Lọc theo cohort và "đã sửa kể từ khi xuất bản". |
| `GET` | `/api/v1/items/:collection/:id?publicationState=` | `404` khi item nằm ngoài cohort. |
| `PATCH`/`PUT` | `/api/v1/items/:collection/:id?saveRevision=false` | Ghi không tạo revision. |
| `POST` | `/api/v1/items/:collection/:id/duplicate` | Bản sao dạng draft. |
| `POST` | `/api/v1/items/:collection/:id/reorder` | Sắp xếp thủ công. |
| `GET` | `/api/v1/items/:collection?sort=author.name&filter[author.name]=` | Sắp xếp và lọc qua một quan hệ m2o. |
| `GET` | `/api/v1/items/:collection?deep[author][fields]=id,name` | Field liên kết kèm danh sách. |
| `GET` | `/api/v1/activity?sort=-action` | Sắp xếp activity log (`created_at`, `user_id`, `action`, `collection`, `ip`). |
| `GET` | `/api/v1/releases/:id/validate` | Tóm tắt kiểm tra hợp lệ của release. |
| `GET` | `/api/v1/items/:collection/:id/revisions/compare?from=&to=` | So sánh hai snapshot. |
| `POST` | `/api/v1/items/:collection/:id/revisions/:revisionId/restore` | Khôi phục trường từ một revision. |

Xem thêm [Content releases](./content-releases.md) và
[tài liệu API](../api/hono-api-spec.md#3-items-generic-crud).

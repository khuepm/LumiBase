---
version: 13
lastUpdated: 2027-01-01T21:55:18.190Z
sourceLang: en
translatedFrom: en
sourceHash: de80fd07b262847b
mtEngine: manual
syncStatus: human-translated
codeVerified: 2027-01-01T21:55:18.190Z
codeVerifiedHash: de80fd07b262847b
codeVerifiedClaims: 16
---

<!-- check-parity: allow code-fences inline-code -->
<!-- Recorded by stamp-pair --allow-structure-drift on 2026-11-12T18:28:18.599Z. See commit history for rationale. -->

# Change Feed (CDC Extension Integration)

> Spec: `.kiro/specs/cdc-extension-integration/` · Module: `apps/cms/src/modules/cdc/change-feed/`

Một **transactional outbox + relay** do chính LumiBase cung cấp, đặt trên các mutation nội dung. Mỗi lần create/update/delete item đều append một change event bất biến; consumer đọc chúng qua một pull API phân trang bằng cursor, một stream Server-Sent Events, các webhook được ký HMAC, hoặc các extension subscriber chạy trong sandbox — đáng tin cậy, đúng thứ tự, và replay được.

Cái này khác với control plane của ClickHouse CDC (`docs/vi/cdc/`), thứ provision việc replicate Postgres→ClickHouse **bên ngoài** để phân tích và được quản lý trong Studio ở **Settings → Tích hợp → Đồng bộ dữ liệu**. Change Feed nói về việc các thay đổi nội dung *của bạn* đến được các tích hợp *của bạn*.

## 1. Kiến trúc

```
ItemService mutation ──(cùng request)──▶ lumibase_cdc_change_events (outbox, chỉ ghi thêm)
        │                                        ▲
        └─ enqueue cdc-dispatch (đường độ trễ)   │ đọc keyset (occurred_at, id), safety lag 2s
                                                 │
   sweep 30s (chốt hạ về tính đúng) ──▶ CdcDispatcher ──▶ webhook (HMAC POST)
                                                 │       └▶ extension subscriber (sandbox, ngân sách 5s)
   GET /api/v1/cdc/events  ◀── pull consumers ───┘
```

- **Capture** — `OutboxWriter` chạy trong cụm side-effect sau mutation của `ItemService`. Nó không bao giờ throw: một lần insert lỗi sẽ phát audit warning `cdc_event_write_failed` và mutation vẫn tiếp tục. Các site không có subscription active (và không có `cdc_feed.enabled`) bỏ hẳn lần ghi đó (một flag theo site được cache).
- **Thứ tự** — thứ tự toàn phần của feed theo từng site là keyset ghép `(occurred_at, id)`. `occurred_at` do database đóng dấu lúc event được ghi (trigger insert `lumibase_cdc_stamp_event`, một đồng hồ duy nhất, luôn là UTC), và id tăng dần trong một process, nên các event của cùng một item giữ đúng thứ tự kể cả trong một transaction. Mọi đường đọc đều áp một **safety lag 2s** và dừng trước event cũ nhất **của cùng site** có transaction còn đang mở, nên một transaction dài (ví dụ config import) làm feed của chính site đó chờ tới khi nó commit thay vì bị bỏ sót event. Một transaction chỉ giữ lại những site mà nó đã ghi event: transaction của một request, vốn chỉ ghi cho một site, không làm chậm site nào khác. Transaction ghi event cho nhiều site thì giữ từng site trong số đó.Transaction đang mở của một site không bao giờ làm chậm site khác. Reader chỉ thấy transaction đang mở trên primary: đừng trỏ feed vào read replica.
- **Một transaction đang mở giữ feed của site được bao lâu** — tối đa **60 giây** trước khi nó commit; sau đó reader thôi chờ nó, nên một connection bị bỏ quên trong transaction không thể làm đứng feed của site. Giới hạn này không làm mất event:
  - Transaction vẫn còn mở sau 30 giây sẽ được **đóng dấu lại các event khi commit**, theo đúng thứ tự đã ghi, nên chúng nằm sau mọi cursor. Khi đó `occurred_at` là giờ commit chứ không phải giờ ghi.
  - Từ lúc một transaction bắt đầu commit, reader chờ nó **không giới hạn thời gian**. Một lệnh commit mà database không hoàn tất được sẽ giữ feed của riêng site đó cho tới khi xong. Nguyên nhân thường gặp là synchronous standby không trả lời (`synchronous_commit` cùng `synchronous_standby_names`): session đó hiện `wait_event = 'SyncRep'` trong `pg_stat_activity`. Hãy đưa standby trở lại hoặc huỷ session đó; cả hai cách đều không mất event. Hãy đặt `idle_in_transaction_session_timeout` để database tự kết thúc các transaction bị bỏ quên.
  - Bảo đảm này dựa trên các điều sau:
    - các trigger của `lumibase_cdc_change_events` đang bật. Một session chạy với `session_replication_role = replica`, hoặc một lần restore tắt trigger, sẽ ghi các event mà reader không chờ;
    - `lumibase_cdc_change_events` vẫn nằm trong schema lúc nó được migrate. Sau khi chuyển bảng hoặc đổi tên schema đó, hãy áp lại migration `0095`; cho tới lúc đó mọi lệnh commit có ghi event đều thất bại;
    - đồng hồ database không lùi;
    - reader chạy trên primary, ở mức isolation mặc định `READ COMMITTED`;
    - writer để database tự đóng dấu `occurred_at`. Một lệnh insert tự đưa giá trị này sẽ được lưu nguyên như vậy và không được chờ;
    - writer không sửa các setting `lumibase.cdc_feed_*` của chính transaction của mình. Sửa chúng chỉ có thể làm event của chính transaction đó bị trễ hoặc bị bỏ sót, không ảnh hưởng site khác.
  - Những điều không được bảo đảm:
    - lock được đặt tên theo hash 32-bit của site id, nên hai site có thể trùng tên; khi đó chúng chờ transaction đang mở của nhau, trong cùng các giới hạn trên;
    - bất kỳ database role nào connect được đều có thể tự tay giữ advisory lock của một site, kể cả commit lock không bao giờ bị bỏ qua, và làm feed của site đó đứng lại bao lâu tuỳ ý. Các database role được tin cậy về mặt availability;
    - một transaction giữ hai lock cho mỗi site mà nó ghi. Transaction ghi event cho hàng nghìn site có thể làm đầy bảng lock dùng chung và khi đó thất bại lúc commit; các job hàng loạt trên nhiều site nên commit theo từng site.
- **Runtime** — trên Docker/Node, sweep chốt hạ chạy mỗi 30s. Trên Cloudflare Workers, nó chạy từ Cron Trigger mỗi phút (mỗi năm phút với các profile không có trigger mỗi phút), và queue `cdc-dispatch` của đường độ trễ không được bind, nên Workers gửi trong khoảng một phút thay vì vài giây (backlog B131). Workers chỉ gửi tới subscription **webhook**: một extension subscriber nạp bundle của nó bằng `import()` động mà runtime Workers không cho phép, nên lane extension bị bỏ qua ở đó (không tính là lỗi, nên không bao giờ bị đánh dấu dead) và được gửi bởi một bản triển khai Docker/Node.
- **Ngữ nghĩa gửi** — at-least-once, không bao giờ exactly-once. `event.id` là idempotency key; consumer **bắt buộc** phải dedupe theo nó. Một cursor chỉ tiến qua một batch đã gửi thành công, nên event không bao giờ bị bỏ sót. Về lâu dài: trên driver HTTP (Workers), việc ghi outbox là best-effort sau commit — hãy hoà giải bằng cách so `updatedAt` của item với feed nếu bạn cần một đảm bảo chắc chắn.

## 2. Envelope của event (schemaVersion 1)

```jsonc
{
  "id": "V1StGXR8_Z5jdHi6B-myT",        // idempotency key
  "type": "items.update",                 // <resource>.<operation> — items.* | collections.* | fields.* | settings.*
  "schemaVersion": 1,
  "siteId": "s_abc",
  "collection": "posts",
  "itemId": "itm_xyz",
  "operation": "update",                  // create | update | delete
  "occurredAt": "2026-07-11T04:12:09.123Z",
  "actor": { "type": "api_key", "id": "key_123" },  // user | api_key | agent | system
  "source": "api",                        // api | agent | flow | system
  "changedFields": ["title", "status"],  // chỉ với update
  "data": { "title": "…" },              // CHỈ ở chế độ snapshot; pii/phi đã bị mask
  "cursor": "MTc1MT…"                     // token keyset của event này — mốc ack/resume
}
```

- `changedFields` nêu các field mà lần ghi chạm tới. Thay đổi của chính item, nằm ngoài các field, được nêu theo tên cột: `status`, `sort`, `publish_at`, `unpublish_at`, `editorial_state`, `parent_id`, `path`. Payload chỉ chứa các field: hãy đọc item để biết status.
- `payloadMode: 'reference'` (mặc định) bỏ `data` — consumer tự fetch lại `GET /items/:collection/:id` bằng token của chính nó, nên RBAC của nó quyết định nó thấy gì. `snapshot` nhúng thẳng record sau mutation, với các field `pii`/`phi` đã được thay bằng `[masked]` **trước khi** event được lưu.
- **Các loại resource**: `items.*` là thay đổi ở row nội dung (mặc định). Schema DDL phát ra `collections.*` (với `collection`/`itemId` = tên collection) và `fields.*` (`collection` = collection sở hữu, `itemId` = tên field); `data` của chúng là phần định nghĩa, lưu nguyên văn (metadata schema không mang phân loại pii/phi theo từng field, nên việc mask chỉ áp cho item). Lưu trọn một schema chỉ báo collection khi nó mới hoặc định nghĩa của chính nó thay đổi, và chỉ báo các field có thay đổi. Một consumer chỉ muốn thay đổi nội dung thì filter theo tiền tố `items.`.
- **Các lần ghi không đến từ một request** cũng được báo: publish và unpublish theo lịch, retention, từng bước của editorial workflow, và các item có relation bị xoá trống hoặc chuyển sang item khác khi một item bị xoá. Xoá vĩnh viễn và crypto-shred đều đến dưới dạng `items.delete`; vì vậy một item đã nằm trong thùng rác sẽ gửi `items.delete` hai lần.
- **Không báo theo từng item**: sắp xếp lại danh sách, các node con của một node cây vừa được chuyển, giá trị bị ghi lại khi một field được đổi tên, chuyển kiểu hoặc gỡ bỏ (đã có `fields.*` báo), và các item nằm trong một collection bị xoá (đã có `collections.delete` báo).
- **Sự kiện settings**: một lần ghi vào setting của site phát ra `settings.create`, `settings.update` hoặc `settings.delete`, với `collection` = `settings:site` và `itemId` = key của setting. Chúng đến từ `POST`/`DELETE /api/v1/settings`, các agent skill `upsertSetting`/`deleteSetting`, một lần config import (chỉ các setting mà nó thay đổi), và các endpoint cấu hình riêng cho upload policy, DAM, OpenAPI, preview, envelope encryption, ngôn ngữ, release flag theo site, thời hạn duyệt và cảnh báo agent receipt. `data` là `{ key, scope, value }`, và **value không bao giờ mang secret**: trước khi event được lưu, mọi field có tên gợi ý secret (`secret`, `token`, `password`, mọi tên chứa `key`, hash, salt, chữ ký, chứng chỉ, connection string) được thay bằng `[redacted]`, và mọi chuỗi trông như một khối PEM hoặc một URL có nhúng thông tin đăng nhập cũng vậy. Quy tắc này cố ý chặt hơn API đọc settings: một event được lưu suốt thời gian retention và được gửi tới webhook. Các key do nền tảng quản lý (`environment.*`) chỉ phát ra key. Để lấy giá trị hiện tại, hãy đọc `GET /api/v1/settings/:key`. Filter `collections` rỗng bao gồm cả sự kiện settings; nêu tên `settings:site` để chỉ nhận chúng. Không phát ra: settings được ghi bởi setup, bởi việc fork một Content Environment, bởi một lần restore, và password policy toàn instance.
- **Sự kiện auth** (`auth.user.created`, `auth.user.login`, `auth.session.revoked`, …) có `collection` = `auth:<event>` và `itemId` = id của user; `data` chỉ mang id, không bao giờ có địa chỉ hay token. Chúng phải được chọn rõ: filter `collections` rỗng nghĩa là mọi nội dung và schema, không gồm các sự kiện này. Consumer chỉ nhận khi liệt kê tên, ví dụ `collections: ["auth:user.created"]`. Xem [Sự kiện auth](../architecture/platform-extension-points.md#sự-kiện-auth).
- Versioning: các field thêm vào vẫn giữ `schemaVersion: 1`; việc rename/bỏ sẽ nâng nó lên, và version trước vẫn serialize được trong ít nhất một bản minor release. `EventEnvelopeSchema` trong `@lumibase/contracts/schemas` là source of truth.

## 3. Pull consumer

```bash
# Trang đầu (cần capability cdc:subscribe — admin hàm ý có nó)
curl -H "Authorization: Bearer lbk_…" -H "X-Lumi-Site: s_abc" \
  "https://cms.example.com/api/v1/cdc/events?collections=posts&limit=100"
# → { "data": [...], "meta": { "nextCursor": "…", "hasMore": true } }

# Tiếp tục từ cursor; 410 CURSOR_EXPIRED (kèm earliestCursor) nghĩa là bạn đã
# bỏ lỡ event mà retention đã xoá — hãy resync từ đầu hoặc từ earliestCursor.
# Cursor cũ trên một site ít thay đổi vẫn dùng được.
curl … "https://cms.example.com/api/v1/cdc/events?cursor=<nextCursor>"

# Long-poll (tránh poll rỗng liên tục): server giữ lần đọc rỗng đầu tiên tối đa
# `wait` giây (≤25) và trả về ngay khi có event tới.
curl … "https://cms.example.com/api/v1/cdc/events?cursor=<nextCursor>&wait=20"
```

Hãy đăng ký một subscription `kind: 'pull'` để có checkpoint bền + metric về lag, rồi commit nó bằng `POST /api/v1/cdc/subscriptions/:id/ack {"cursor": "…"}`. Ack chỉ đi về phía trước (409 `ACK_REGRESSION` nếu lùi lại) — muốn lùi thì đó là việc của `replay`. Chỉ subscription `pull` mới được ack (loại khác trả 409 `ACK_NOT_ALLOWED`).

Muốn truy cập có type từ JS/TS? `@lumibase/sdk` có command resource cho toàn bộ bề mặt này (`readCdcEvents`, `ackCdcSubscription`, `replayCdcSubscription`, …); contract dạng máy đọc được nằm ở `apps/cms/openapi.yaml`:

```ts
import { readCdcEvents, ackCdcSubscription } from '@lumibase/sdk';

let cursor: string | undefined;
for (;;) {
  const { data, meta } = await client.request(readCdcEvents({ collections: ['posts'], cursor }));
  for (const event of data) await handle(event); // dedupe theo event.id
  cursor = meta.nextCursor ?? cursor;
  if (!meta.hasMore) break;
}
await client.request(ackCdcSubscription(subId, cursor!)); // checkpoint bền
```

### 3.1 Stream consumer (Server-Sent Events)

`GET /api/v1/cdc/stream` là pull API với kết nối được giữ mở: cùng reader, cùng thứ tự keyset, filter, safety lag 2s và sàn retention, cùng guard `cdc:subscribe`. Server đẩy từng event ngay khi nó đọc được, nên consumer không phải poll.

```bash
curl -N -H "Authorization: Bearer lbk_…" -H "X-Lumi-Site: s_abc" \
  "https://cms.example.com/api/v1/cdc/stream?collections=posts&from=now"
```

```
retry: 2000

id: MTc1MT…
event: change
data: {"id":"V1StGXR8_Z5jdHi6B-myT","type":"items.update",…,"cursor":"MTc1MT…"}

: keep-alive

event: end
data: {"reason":"max_duration","cursor":"MTc1MT…"}
```

| Query | Mặc định | Ý nghĩa |
|---|---|---|
| `cursor` | — | Tiếp tục sau cursor này. Header `Last-Event-ID` được ưu tiên hơn |
| `from` | `earliest` | Khi không có cursor: `earliest` phát lại feed còn được giữ trước, `now` chỉ gửi các event về sau |
| `collections`, `operations` | tất cả | Cùng các filter CSV như pull API |
| `payload` | `snapshot` | `snapshot` mang row đã mask trong `data`; `reference` bỏ nó đi |
| `heartbeat` | `15` | Số giây giữa các comment keep-alive khi rảnh (5–60) |

- **Tiếp tục**: `id` SSE của mỗi event `change` là cursor của chính event đó. Sau khi mất kết nối, gửi cái cuối cùng làm `Last-Event-ID` (hoặc `cursor`). Không có gì được lưu theo từng stream; để có checkpoint bền, hãy ack một subscription `pull` bằng cùng cursor đó.
- **Ngữ nghĩa không đổi**: at-least-once, đúng thứ tự, replay được trong retention. Một event đã ghi vào kết nối bị chết có thể đến lại sau khi kết nối lại; hãy dedupe theo `event.id`.
- **Thời gian sống**: server kết thúc một stream sau năm phút bằng `event: end`; hãy kết nối lại ngay. Cursor sai hoặc hết hạn được trả lời trước khi stream mở (400, hoặc 410 `CURSOR_EXPIRED` kèm `earliestCursor`); cùng tình huống đó trong lúc stream đang chạy sẽ đến dưới dạng `event: error`.
- **Auth**: stream cần header `Authorization`, nên `EventSource` của trình duyệt không mở được nó. Đây là transport server-to-server, như phần còn lại của feed.
- **Chi phí**: mỗi stream đang mở giữ một kết nối và đọc outbox mỗi giây một lần. Các stream, long-poll và lane giao hàng của cùng một site dùng chung một lần tra transaction đang mở mỗi giây trong mỗi server process. Hãy dùng subscription webhook khi bạn có nhiều consumer.

`followCdcEvents` trong `@lumibase/sdk` bọc phần này. Nó stream, kết nối lại từ cursor cuối, và tự chuyển sang long-poll khi stream không dùng được (server cũ hơn, proxy buffer event stream):

```ts
import { followCdcEvents } from '@lumibase/sdk';

const controller = new AbortController();
for await (const event of followCdcEvents({
  collections: ['posts', 'settings:site'],
  cursor: await loadCursor(),
  onCursor: saveCursor, // điểm tiếp tục, sau khi các event trước nó đã được yield
  signal: controller.signal,
})(client)) {
  await handle(event); // dedupe theo event.id
}
```

### 3.2 Change Feed hay realtime?

Đây là hai plane với hai contract khác nhau. Đừng dùng cái này cho việc của cái kia.

| | Change Feed (`/cdc/events`, `/cdc/stream`, webhook) | Realtime (`/realtime`, WebSocket) |
|---|---|---|
| Dành cho | Integration và sink không được phép bỏ sót thay đổi | UI trực tiếp: danh sách và editor tự làm mới |
| Giao nhận | At-least-once, đúng thứ tự, tiếp tục bằng cursor, replay trong retention | Tín hiệu best-effort; khoảng trống được báo bằng `resync`, không phát lại |
| Lưu trữ | Bảng outbox, giữ trong `cdc_feed.retentionDays` | Không có |
| Đối tượng | API key và staff có `cdc:subscribe` | Phiên Studio và end user, mask theo quyền của từng subscriber |
| Payload | Envelope có `event.id` và `cursor` | `{ id, status, data }` theo từng nhóm quyền |

Xem [WebSockets & realtime](./websockets-realtime.md) về plane realtime.

## 4. Webhook consumer

Tạo một webhook (Settings → Webhooks) **kèm secret** — việc gửi mà không ký sẽ bị từ chối — rồi tạo một subscription với `kind: 'webhook'` và `webhook_id`. Các batch tới dưới dạng:

```
POST <webhook.url>
Content-Type: application/json
X-LumiBase-Signature: t=<unix_seconds>,v1=<hmac_sha256_hex>

{ "events": [<envelope>…], "subscription": { "id": "…", "name": "…" } }
```

Hãy verify trước khi tin (so sánh theo constant-time; từ chối timestamp quá cũ):

```ts
import { createHmac, timingSafeEqual } from 'node:crypto';

function verify(secret: string, header: string, rawBody: string, toleranceSec = 300): boolean {
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header);
  if (!m) return false;
  if (Math.abs(Date.now() / 1000 - Number(m[1])) > toleranceSec) return false;
  const expected = createHmac('sha256', secret).update(`${m[1]}.${rawBody}`).digest('hex');
  return timingSafeEqual(Buffer.from(expected), Buffer.from(m[2]));
}
```

Các batch thất bại được retry theo exponential backoff (30s·2ⁿ, 5 lần); 10 batch cạn lượt retry liên tiếp sẽ chuyển subscription sang `dead` (có phát notification). Chỉ có thể tiếp tục qua replay. Subscription webhook hoặc extension mới bắt đầu từ đầu mới nhất của feed; dùng replay nếu muốn gửi lại lịch sử còn giữ. Mỗi subscription là một lane riêng, nên một consumer hỏng không làm chậm các consumer khác. Một server process chạy tối đa năm lane của cùng một site tại một thời điểm, tính gộp cả các lượt sweep chồng nhau và queue job, và trong đó tối đa hai lane cho subscription đang lỗi, nên các consumer đang hỏng không thể chiếm hết chỗ. Consumer nào bắt đầu lỗi khi cả hai chỗ đó đã có người dùng sẽ nhả chỗ của mình và được một lượt sweep sau thử lại. Lane nào không còn chỗ trống sẽ được một lượt sweep sau xử lý.

## 5. Xây sink connector đầu tiên của bạn (extension subscriber)

1. **Manifest** (`lumibase-extension.json`): type `hook`, và một capability `cdc:subscribe:<collection>` cho mỗi collection (hoặc `cdc:subscribe:*`):

```json
{
  "name": "acme/algolia-sync",
  "version": "1.0.0",
  "type": "hook",
  "entry": "dist/index.js",
  "capabilities": ["cdc:subscribe:posts", "http:fetch:acme.algolia.net"],
  "compatibleWith": ">=0.21.0"
}
```

2. **Handler** — export `cdcSubscriber` (xem `defineCdcSubscriber` trong `@lumibase/extension-sdk`). Hãy làm nó **idempotent theo `event.id`**; thỉnh thoảng bạn sẽ thấy một batch hai lần:

```ts
import { defineCdcSubscriber } from '@lumibase/extension-sdk';

export const cdcSubscriber = defineCdcSubscriber({
  collections: ['posts'],
  handler: async ({ events, ctx }) => {
    for (const event of events) {
      // Upsert/delete theo itemId — tự nhiên đã idempotent.
      await fetch(`https://acme.algolia.net/1/indexes/posts/${event.itemId}`, {
        method: event.operation === 'delete' ? 'DELETE' : 'PUT',
        body: event.operation === 'delete' ? undefined : JSON.stringify({ id: event.itemId }),
      });
      ctx.logger.info('synced', { id: event.id });
    }
  },
});
```

3. **Ship nó**: build bundle ESM → upload qua Studio → admin review và **cấp** các capability → enable. Việc enable tự tạo subscription `ext:<name>`; disable thì tạm dừng nó (checkpoint vẫn còn). Host filter event về đúng các collection bạn được cấp **trước khi** vào sandbox — khai báo thêm trong code không cấp thêm gì cả.

Bản hiện thực tham chiếu của pattern này ở quy mô module: `apps/cms/src/modules/lumibase-firebase-sync/`.

## 6. Vận hành

- **Studio** → Settings → Change Feed: trạng thái/lag theo từng subscription, các lần gửi gần đây, pause/resume/replay/dispatch-now (các hành động phá huỷ đều xác nhận trước).
- **Replay** (`POST /api/v1/cdc/subscriptions/:id/replay {"occurred_after": "…"}`) lùi lại trong cửa sổ retention và reset `dead`/`stale` về `active` — đây là đường duy nhất ra khỏi các trạng thái đó. Có audit.
- **Retention** — setting theo site `cdc_feed.retentionDays` (mặc định 7, khoảng 1–90). Lượt sweep prune các event/delivery cũ hơn; một subscription chưa nhận một event sắp bị xoá sẽ chuyển sang `stale` (không bao giờ bị bỏ qua trong im lặng); subscription đã nhận đủ vẫn active dù site im lặng bao lâu. Site chỉ có consumer pull cũng được prune.
- **AI skills** — `listCdcSubscriptions`, `getCdcSubscriptionStatus`, `createCdcSubscription`, `replayCdcSubscription` (capability `cdc:manage`), và `deleteCdcSubscription` (control-plane → cần HITL phê duyệt khi dưới mức autopilot). Cùng bề mặt đó qua MCP (các tool `cdc_*`) — passthrough REST, không bỏ qua guard nào.

## 7. Multi-tenancy

Cả bốn bảng (`lumibase_cdc_change_events`, `lumibase_cdc_subscriptions`, `lumibase_cdc_deliveries`, `lumibase_cdc_pruned`) đều có `site_id`, đều được các policy RLS `site_isolation` bao phủ, và mọi query đều filter theo site. Các cache flag và dispatch lock đều có tiền tố theo tenant (`cdc:feed:<siteId>:…`, `cdc:dispatch:<siteId>:<subId>`). Property test ghim lượt smoke hai site: các lần đọc và lần gửi của site A không bao giờ chứa event của site B.

## 8. Tham chiếu setting & capability

| Key | Ở đâu | Mặc định | Ý nghĩa |
|---|---|---|---|
| `cdc_feed.enabled` | `settings` (site) | `false` | Ghi outbox event kể cả khi không có subscription active |
| `cdc_feed.retentionDays` | `settings` (site) | `7` | Cửa sổ prune (1–90) |
| `cdc:subscribe` | role/capability | — | Đọc `/cdc/events`, ack checkpoint (admin hàm ý có) |
| `cdc:manage` | capability (skills) | — | Quản lý subscription qua AI skills/MCP |
| `cdc:subscribe:<collection>` | manifest của extension | — | Các collection mà một extension subscriber được nhận |

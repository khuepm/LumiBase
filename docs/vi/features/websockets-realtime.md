---
version: 5
lastUpdated: 2026-12-03T22:07:34.820Z
sourceLang: en
translatedFrom: en
sourceHash: 5b8478aa4a9ab73b
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-03T22:07:34.820Z
codeVerifiedHash: 5b8478aa4a9ab73b
codeVerifiedClaims: 18
---

# Realtime / WebSocket

Realtime cho phép client nhận thay đổi item và trạng thái presence qua WebSocket. LumiBase dùng Cloudflare Durable Objects làm hub theo từng site, còn quyền bật/tắt được chia thành nhiều lớp để dễ vận hành.

## Nên bật bằng env hay setting DB?

Dùng cả hai, nhưng mỗi lớp có trách nhiệm khác nhau:

| Lớp | Mục đích | Ai thay đổi | Khuyến nghị |
| --- | --- | --- | --- |
| Env/binding | Bật năng lực hạ tầng và kill switch cấp deploy | Operator/DevOps | Dùng để chặn toàn hệ thống hoặc môi trường không hỗ trợ WebSocket |
| `settings` table | Bật/tắt realtime theo site và cấu hình giới hạn | Admin site | Dùng cho toggle trong Studio |
| `collections.meta` | Chọn collection nào được phép realtime | Người quản trị data model | Dùng opt-in từng collection |

Quyết định mặc định:

- `SITE_ROOM` binding là điều kiện hạ tầng bắt buộc trên Cloudflare Workers.
- `LUMIBASE_REALTIME_ENABLED=false` là kill switch toàn deploy. Khi không đặt hoặc đặt `true`, hệ thống đọc tiếp site setting.
- Setting `realtime.enabled` quyết định site có dùng realtime không.
- Collection chỉ được subscribe khi `collections.meta.realtime.enabled === true`.

Mô hình này tránh việc mọi collection mới tự động phát dữ liệu realtime ngoài ý muốn.

## Cấu hình site

Tạo hoặc cập nhật setting:

```http
POST /api/v1/settings
Content-Type: application/json

{
  "key": "realtime.enabled",
  "value": {
    "enabled": true,
    "maxConnectionsPerUser": 5,
    "maxSubscriptionsPerConnection": 50
  }
}
```

Các giá trị mặc định nên dùng:

| Key | Default | Ghi chú |
| --- | --- | --- |
| `enabled` | `false` | Site phải bật rõ ràng |
| `maxConnectionsPerUser` | `5` | Giới hạn tài nguyên theo user |
| `maxSubscriptionsPerConnection` | `50` | Chống client subscribe tràn lan |
| `heartbeatSeconds` | `30` | Phù hợp với Durable Object hiện tại |
| `idleTimeoutSeconds` | `90` | Đóng kết nối im lặng |

## Bật realtime cho collection

Collection dùng trường JSONB `meta` để lưu opt-in:

```http
PATCH /api/v1/collections/posts
Content-Type: application/json

{
  "meta": {
    "realtime": {
      "enabled": true,
      "events": ["create", "update", "delete"],
      "presence": true
    }
  }
}
```

Nếu collection không có `meta.realtime.enabled: true`, server phải từ chối `subscribe` với lỗi `COLLECTION_REALTIME_DISABLED`, và `ItemService` không publish event cho collection đó.

## Endpoint

```text
wss://<cms-host>/api/v1/realtime?token=<jwt>
```

Browser WebSocket không gửi được `Authorization` header ổn định, nên token được truyền qua query string. Endpoint lấy `siteId` từ tenant middleware, không nên tin `siteId` client tự gửi.

Khi request không phải WebSocket upgrade, endpoint trả JSON trạng thái để health check nhanh:

```json
{
  "status": "realtime_ready",
  "supportedProtocols": ["lumibase-sync-v1"]
}
```

## Protocol

Client gửi:

```json
{ "type": "subscribe", "collection": "posts" }
```

```json
{ "type": "unsubscribe", "collection": "posts" }
```

```json
{ "type": "presence", "collection": "posts", "itemId": "item_123", "meta": { "name": "Ann" }, "focus": "title", "lock": "title" }
```

```json
{ "type": "pong" }
```

Server gửi:

```json
{ "type": "welcome", "sessionId": "abc123" }
```

```json
{ "type": "ping" }
```

```json
{
  "type": "event",
  "collection": "posts",
  "action": "update",
  "itemId": "item_123",
  "payload": { "title": "Published" }
}
```

```json
{
  "type": "presence",
  "users": [
    {
      "sessionId": "abc123",
      "userId": "user_1",
      "collection": "posts",
      "itemId": "item_123",
      "focus": "title",
      "lock": { "field": "title", "since": "2026-06-02T10:00:00.000Z" },
      "lastSeen": "2026-06-02T10:00:00.000Z"
    }
  ]
}
```

```json
{ "type": "error", "code": "FORBIDDEN", "message": "Read access required." }
```

```json
{ "type": "resync", "reason": "transport-reconnected" }
```

Chỉ có ở Docker chạy nhiều replica (xem [Nhiều replica Docker](#nhiều-replica-docker)): kết nối Redis của replica cho site đó đã mất rồi có lại, nên các event publish trên replica khác trong khoảng đó không được giao. Khi nhận message này, hãy tải lại những gì màn hình đang hiển thị (danh sách, item đang mở).

## Presence, focus trường và khoá mềm

Presence là điều một phiên nói về chính nó lần gần nhất: collection và item
đang mở, một object `meta` nhỏ (tên hiển thị, avatar) và, trong trình soạn
item, hai trường tuỳ chọn (#685):

- `focus` — trường người dùng đang focus (`null` khi blur);
- `lock` — trường người dùng đang gõ, như một khoá mềm (`null` để nhả).

Server áp dụng các quy tắc sau trên cả hai runtime (Cloudflare `SiteRoom` và
Node hub mà Docker dùng):

- `userId` lấy từ ticket đã ký, không bao giờ từ message.
- `meta` lớn hơn 2 KB khi tuần tự hoá bị bỏ.
- `focus` và `lock` chỉ tồn tại ở plane studio và chỉ khi có `itemId`; chuyển
  sang item khác sẽ xoá chúng, và giá trị bỏ trống giữ nguyên giá trị trước.
  Tên trường dài 1–128 ký tự thuộc `A-Z a-z 0-9 _ . -`.
- Khi trường bị khoá thay đổi, server đóng dấu `lock.since` bằng đồng hồ của
  chính nó, nên lần giành sau trên cùng trường (một lần "take over") luôn
  thắng bất kể đồng hồ của client.
- Phiên ngắt kết nối, hoặc bị loại sau 90 giây không có heartbeat, rời presence
  ngay, nên focus và khoá của nó được xoá với mọi người.
- Mỗi người nhận chỉ nhận các mục trên collection mà ticket của họ cho phép
  (cộng các mục không thuộc collection nào).

Khoá chỉ mang tính gợi ý: chúng dẫn dắt người biên tập trong Studio (trường
hiện ai đang sửa và chỉ đọc cho tới khi người đó rời trường hoặc có người take
over); API không từ chối ghi vì chúng. Các lần lưu xung đột được bắt bởi
`If-Match`.

## SDK

```ts
import { RealtimeClient } from '@lumibase/sdk/realtime';

const realtime = new RealtimeClient({
  baseUrl: 'https://cms.example.com',
  token,
  siteId,
});

const unsubscribe = realtime.subscribe('posts', (event) => {
  console.log(event.action, event.itemId, event.payload);
});

realtime.onPresence((users) => {
  console.log(users);
});

realtime.connect();

// Later
unsubscribe();
realtime.disconnect();
```

## Nhiều replica Docker

Trên Cloudflare, Durable Object `SiteRoom` là điểm fan-out duy nhất cho mỗi site, nên mục này chỉ áp dụng cho Docker. Ở đó mỗi process chạy Node hub riêng; khi có `REDIS_URL`, các hub còn fan-out cho nhau qua Redis pub/sub (`packages/runtime/src/adapters/docker/realtime-redis.ts`), nên client ở replica A nhận được thay đổi thực hiện trên replica B.

| Biến | Mặc định | Tác dụng |
| --- | --- | --- |
| `LUMIBASE_REALTIME_TRANSPORT` | `auto` | `auto`: dùng Redis khi có `REDIS_URL`, nếu không thì trong process. `redis`: như trên, nhưng cảnh báo rõ khi thiếu `REDIS_URL`. `memory`: chỉ trong process (một replica). |
| `LUMIBASE_REALTIME_CHANNEL_PREFIX` | `lumi:realtime:site:` | Tiền tố channel; đặt giá trị riêng khi hai deployment dùng chung một Redis. |

Cách hoạt động:

- **Đúng một lần cho mỗi subscriber.** Replica publish giao trực tiếp cho các session của chính nó và bỏ message của chính nó khi Redis gửi vọng lại (mỗi hub có một node id); các replica khác giao message đúng một lần. Mọi role đều gắn transport, nên event do process `worker` publish tới được các session mà replica `web` đang giữ.
- **Channel theo site.** Mỗi site một channel, `<prefix><siteId>`, chỉ subscribe khi replica đang có session của site đó. Bên nhận lấy site từ channel và loại message có body ghi một site khác.
- **Phân quyền ở replica nhận.** Event từ xa đi qua cùng logic `shouldDeliver` (plane, target, allowlist collection trong ticket, filter của subscribe) như event cục bộ.
- **Presence, focus và khoá mềm dùng chung giữa các replica.** Mỗi replica chia sẻ snapshot presence của các session của nó theo site và plane mỗi khi thay đổi, phát lại mỗi 30 s, và hỏi snapshot của các replica khác khi bắt đầu phục vụ một site và mỗi khi lấy lại channel Redis của site đó (sau khi kết nối lại). Snapshot không được làm mới trong 90 s (replica sập hoặc mất kết nối) sẽ hết hạn. `since` của khoá do replica giữ session đóng dấu, nên thứ tự giữa các replica dựa vào việc đồng hồ của chúng được đồng bộ. `LUMIBASE_REALTIME_MAX_CONNECTIONS_PER_SUBJECT` vẫn tính theo từng replica.
- **Redis gián đoạn.** Cả hai kết nối chạy không có offline queue: khi không tới được Redis, publish liên replica bị bỏ và được đếm (`droppedPublishes`), không bao giờ bị đệm; session trên cùng replica vẫn nhận event. Client kết nối lại với backoff luỹ thừa có trần (tối đa 10 s) và subscribe lại; không có gì gửi trong lúc gián đoạn được phát lại — client cần điều đó thì dùng Change Feed hoặc notification replay. Mỗi lần chuyển trạng thái được log một lần, và `GET /health` trả về `realtime` (transport, state, bộ đếm) và chuyển sang `degraded` khi transport mất kết nối; readiness không bị ảnh hưởng.
- **Gợi ý resync sau khi kết nối lại.** Khi kết nối subscriber trở lại và channel của site được subscribe lại, replica gửi cho mỗi session của site đó trên replica một message `{ "type": "resync", "reason": "transport-reconnected" }`. Lần subscribe đầu tiên không gửi, và khi chỉ kết nối publish kết nối lại thì cũng không gửi (không event đến nào bị mất). Client cần tải lại những gì đang hiển thị — gợi ý này chỉ báo *có thể đã thiếu gì đó*, không nói *thiếu gì*. Presence tự phục hồi (replica hỏi snapshot của các replica khác).
- **Role worker.** Kết nối subscriber chỉ được mở khi process phục vụ site đầu tiên, nên process `worker` không giữ WebSocket nào chỉ giữ kết nối publish.
- **Không có Redis.** Khi không đặt `REDIS_URL` (hoặc `LUMIBASE_REALTIME_TRANSPORT=memory`) hub chạy trong process y như trước: chạy một replica, hoặc ghim client của mỗi site vào một replica.

Vì sao chọn Redis pub/sub thay vì Postgres `LISTEN/NOTIFY`: Docker runtime vốn đã cần Redis (cache, BullMQ, rate limiter, cron leader lock), nên không thêm thành phần mới. Payload của `NOTIFY` bị giới hạn 8000 byte, `LISTEN` cần một kết nối riêng không qua pool cho mỗi replica (không chạy được qua PgBouncer ở transaction mode), và lưu lượng realtime sẽ tranh ngân sách kết nối của database với các query. Cả hai đều at-most-once, không phát lại, nên không bên nào bền vững hơn bên kia.

Multi-tenancy: kết nối Redis dùng chung cho cả deployment; channel tách theo site. Được kiểm bằng `packages/runtime/src/__tests__/realtime-multinode.test.ts` và `apps/cms/src/realtime/__tests__/node-hub-multinode.test.ts` (hai hub trên một Redis: subscriber của site B không bao giờ nhận event của site A).

## Permission

Server phải kiểm tra quyền ở hai thời điểm:

1. Khi subscribe: user cần quyền `read` với collection.
2. Khi publish event: payload phải được mask theo field permissions trước khi gửi.

Nếu row-level rule làm user không còn thấy item sau update, server nên gửi event dạng `delete` ảo cho subscriber đó để client xoá item khỏi cache local.

## Giới hạn hiện tại

- Durable Object `SiteRoom` chỉ khả dụng trên Cloudflare Workers. Docker chạy Node hub thay thế, cùng protocol; khi có nhiều replica thì cần Redis (xem [Nhiều replica Docker](#nhiều-replica-docker)). Không có Redis, event và presence chỉ bao phủ một process, nên hai người biên tập ở hai replica khác nhau không thấy nhau.
- Focus trường và khoá mềm chỉ mang tính gợi ý (xem trên); không có đồng biên tập từng ký tự trong một trường.

Xem tài liệu triển khai chi tiết tại [Realtime WebSocket Implementation](../architecture/realtime-websocket-implementation.md).

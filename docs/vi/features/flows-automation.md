---
version: 16
lastUpdated: 2026-12-26T17:24:57.189Z
sourceLang: vi
contentHash: 86f60e04e29f413b
codeVerified: 2026-12-26T17:24:57.189Z
codeVerifiedHash: 86f60e04e29f413b
codeVerifiedClaims: 28
translatedFrom: en
sourceHash: a3fe5733ba13b42f
mtEngine: manual
syncStatus: human-translated
---

# Flows / Operations Engine

LumiBase Flows cho phép tự động hoá workflow đa bước — tương tự Directus Flows. Một flow là một **graph các operation** chạy theo trigger (webhook, event, schedule, hoặc manual).

## Tables

| Table | Mục đích |
|-------|----------|
| `flows` | Definition: name, status, trigger type/options, graph, nextRunAt |
| `flow_runs` | Execution history: status, input, steps (per-node output), output, error |
| `flow_revisions` | Trạng thái của flow trước mỗi lần sửa (không có token webhook) |
| `flow_mail_sends` | Mỗi node `mail` của mỗi run một dòng: trạng thái và số người nhận, không có địa chỉ |
| `operations` | Khai báo node trong graph: key, type, options, position |

Status flow: `active` / `inactive` / `draft`. Status run: `pending` / `running` / `success` / `error` / `cancelled`.

## Trigger types

| Type | Khi nào trigger |
|------|-----------------|
| `webhook` | HTTP POST đến URL public của flow |
| `event` | Item lifecycle: `item.create` / `item.update` / `item.delete` (cấu hình collection trong `triggerOptions`) |
| `event` (auth) | Sự kiện auth: `user.created`, `user.verified`, `user.login`, `user.login_failed`, `session.revoked`, `session.refresh_grace`, `mfa.enrolled`. Đặt `authEvent` trong `triggerOptions`; khi đó flow không bao giờ chạy vì thay đổi item. Lượt chạy thấy `event.type` và `event.userId` |
| `event` (form) | Câu trả lời của một [biểu mẫu](./forms.md), trừ spam. Đặt `formSubmission` trong `triggerOptions` là một khoá biểu mẫu, nhiều khoá, hoặc `*`; khi đó flow không bao giờ chạy theo thay đổi item. Lần chạy thấy `event.form.key`, `event.submissionId` và `event.data`, với dữ liệu cá nhân là `[masked]` |
| `schedule` | Cron expression — `nextRunAt` được tính sẵn |
| `manual` | Admin click "Run" trong Studio hoặc gọi `POST /api/v1/flows/:id/run` |

## Operation types

Khai báo trong cột `operations.type`:

- **`condition`** — so sánh một path với một giá trị; output `{ pass, branch: 'true' | 'false' }` điều khiển `branches` (nếu node có) hoặc `next`.
- **`transform`** — biến đổi payload bằng JSONata.
- **`http`** — gọi external API (axios/fetch).
- **`mail`** — gửi email thông báo vận hành khi flag `flows.mail` bật; khi tắt thì không gửi gì (xem [Send Mail](#send-mail)).
- **`log`** — append vào activity log.
- **`sleep`** — pause N giây.
- **`run-extension`** — gọi extension đã mount.
- **`item.create`** / **`item.update`** / **`item.delete`** — CRUD vào CMS data.
- **`notify`** — push notification tới user/team.
- **`translate`** — dịch các field `translatable` của một item sang các ngôn ngữ khác của site và trả về `translations` theo từng ngôn ngữ làm output của bước; không bao giờ ghi item. Tùy chọn: `collection`, `itemId`, `from`, `to`, `fields`, `provider`. Xem [Translations & i18n](./translations-i18n.md).
- **`ai:decision`** — quyết định có governance trên một item, chọn nhánh `true`/`false`/`unknown`/`error` (xem bên dưới).
- **`ai:apply-tags`** / **`editorial:route`** — đọc một `ai:decision` phía trước và đề xuất một tag hoặc một hàng chờ duyệt cho item; mặc định là shadow (chỉ ghi lại), và một đề xuất live thành approval (xem [Tự động hoá Jev](./jev-automation.md)).
- **`drift-scan`** — một chu kỳ reconciliation của Content OS cho một intent (`options.intentId`): quét drift theo rules của `content_intents` (tôn trọng pinned fields, time-box qua `options.timeBudgetMs`, cursor resume), rồi sinh reconciler goals trong budget `maxGoalsPerCycle`. Lên lịch một flow trigger `schedule` per intent theo cron của intent.

## Graph format

Cột `flows.graph` lưu graph dạng:

```json
{
  "entry": "node-1",
  "nodes": [
    {
      "id": "node-1",
      "key": "fetch-user",
      "options": { "url": "https://api.example.com/users/{{input.id}}" },
      "next": "node-2",
      "onError": "node-error"
    },
    { "id": "node-2", "key": "log-result", "options": {}, "next": null }
  ]
}
```

`key` reference đến `operations.key` (unique per flow). Edge `next` cho luồng thành công, `onError` cho luồng lỗi. `position` giữ vị trí của node trên canvas.

## Nhánh tường minh và `ai:decision` (#517)

Một node có thể khai `branches`: map từ key nhánh mà operation trả về tới node kế tiếp. `null` kết thúc run ở nhánh đó.

```json
{
  "id": "decide",
  "key": "ai:decision",
  "options": { "profileKey": "moderation", "profileVersion": 3, "collection": "posts", "questionKey": "spam", "noulThreshold": 0.8 },
  "branches": { "true": "hold", "false": "publish", "unknown": "queue-review", "error": "notify-admin" }
}
```

Quy tắc của runner:

- Node có `branches` đi theo `branch` mà operation trả về và không bao giờ rơi xuống `next`. Nhánh trả về mà không có trong `branches` là lỗi của run (`Unmapped branch "<key>" at node <id>`). Operation không trả `branch` cũng là lỗi.
- Graph cũ chỉ có `next` chạy như trước. `condition` trả thêm `branch: 'true' | 'false'` (vẫn giữ `pass`).
- Run bị huỷ hoặc quá timeout không bắt đầu node nào nữa.
- `validateGraph` kiểm tra target của nhánh, key nhánh và vòng lặp qua nhánh. Flow `active` có node `ai:decision` mà không có `branches` bị từ chối (`GRAPH_BRANCHES_REQUIRED`).

Operation `ai:decision` đưa ra một quyết định có governance trên một item đã lưu:

| Option | Ý nghĩa |
|--------|---------|
| `profileKey`, `profileVersion` | Review profile và version cố định (bắt buộc; không bao giờ dùng ngầm version đang active) |
| `collection`, `itemId` | Item cần quyết định; thiếu `itemId` thì lấy `input.itemId` |
| `questionKey` | Câu hỏi của profile quyết định nhánh |
| `noulThreshold` | Câu hỏi `noul`: `true` khi ≥ t, `false` khi ≤ 1 − t, còn lại `unknown`. Với t = 0.5, câu trả lời đúng bằng 0.5 thoả cả hai phía và là `unknown` (`between_thresholds`) |
| `minConfidence` | Câu hỏi `choice`: dưới ngưỡng này, hoặc khi model abstain (`other`/`unknown`), nhánh là `unknown` |

Output lưu vào step của node: `{ branch, runId, replayed, decision, errorCode? }`. `runId` là review run (provenance). Câu hỏi `score` không quyết định nhánh được.

Governance, kiểm tra lúc node chạy chứ không phải lúc run vào hàng đợi:

- **Bật/tắt.** Cần setting `aiDecisions` có cả `enabled: true` lẫn `flows: true`. `flows` mặc định tắt (Phase C). Kill switch của site (`enabled: false`) cũng dừng flows. Site admin bật/tắt `flows` trong Studio ở **Settings → AI decisions** (**Allow decisions in Flows**), hoặc qua settings API.
- **Principal.** Chỉ run thủ công (`POST /api/v1/flows/:id/run`) mang principal: một tham chiếu tới người gọi, không có snapshot quyền. Worker resolve lại principal đó, kiểm `ai:decide` trên grant hiện hành và đọc nội dung với quyền row/field của chính người đó. Run từ event, schedule và webhook không có ai để quyết định thay, nên bị từ chối (`FORBIDDEN`) chứ không chạy với quyền system.
- **Lỗi không bao giờ là `true`.** Forbidden, disabled, quota, timeout, cancel, lỗi provider, profile hoặc item không tồn tại đều đi vào nhánh `error` nếu nhánh đó được nối; nếu không thì node thất bại và runner đi theo `onError`.
- **Idempotency.** Key của review run là `flow:<flowRunId>:<nodeId>`, theo từng principal. Chạy lại node trong cùng một flow run sẽ replay quyết định đã lưu mà không gọi provider lần hai. Nếu nội dung đã đổi từ lần đó, replay trả `unknown` (`stale`). Review run kết thúc bằng `error` được thử lại.
- **Node phía sau.** Runner không resume theo từng bước: run bị gián đoạn không tự chạy lại, và một lần chạy mới là chạy từ đầu. Các node có tác dụng ra ngoài (http, deploy…) nên tự idempotent để chạy lại bằng tay an toàn.
- **Runtime.** Docker/Node và Cloudflare Workers chạy cùng đoạn xử lý. Trên Docker/Node, `serve.ts` đăng ký consumer `flow-runs` và `flow-events`; trên Workers, queue handler `processCloudflareQueue` gọi cùng `registerFlowRunsWorker` / `registerFlowEventWorker` (`apps/cms/src/cloudflare-flow-queue.ts`) với cùng cache, key provider và env của provider. Trước khi backlog B118 được sửa, Workers không có consumer cho `flow-runs`, nên parity cho run bất đồng bộ trên Workers chưa được khẳng định. Nay nó được kiểm bằng unit test trên handler của Workers và một lần chạy `wrangler dev` cục bộ, chưa chạy trên một Worker đã deploy. Các lưu ý về idempotency ở trên áp dụng như nhau trên cả hai runtime. Xem [Cloudflare Workers: queue của Flows](#cloudflare-workers-queue-của-flows).

Studio: palette có khối **AI Decision** với bốn handle nhánh (true/false/unknown/error, cộng các key lựa chọn khai trong `choices`). Run history hiện từng quyết định: nhánh đã đi, giá trị, ngưỡng, model, review run, và trạng thái `unknown` hoặc lỗi được ghi rõ.

## Condition: nhánh YES và NO

Trong Studio, một Condition có ba handle: **YES** (`branches.true`), **NO** (`branches.false`) và **ERROR** (`onError`). Nhánh chưa nối thì kết thúc run ở đó. `onError` chỉ chạy khi bước **gặp lỗi** (ví dụ đường dẫn không hợp lệ), không bao giờ chạy vì điều kiện sai.

```json
{
  "id": "check",
  "key": "condition",
  "options": { "path": "input.event.action", "operator": "==", "value": "create" },
  "branches": { "true": "notify", "false": null },
  "onError": "log-failure"
}
```

Trước bản này, handle NO được lưu thành cạnh `onError`, nên khi điều kiện sai thì run vẫn đi tiếp theo `next`, giống như khi đúng. Condition đã lưu kiểu cũ **vẫn chạy đúng như trước**; LumiBase không đoán ý của tác giả. Chúng được báo ở ba nơi: khung cảnh báo trên node trong Studio, `meta.warnings` khi lưu, và `GET /api/v1/flows/doctor`. Với mỗi Condition cũ, hãy chọn một cách:

| Lựa chọn | Kết quả |
|---|---|
| `no-branch` | Sai thì đi tới bước mà cạnh đỏ đang trỏ |
| `error-edge` | Giữ đúng hành vi hiện tại, ghi rõ bằng nhánh |
| `end-on-false` | Sai thì kết thúc run |

Chọn ngay trong cột cấu hình của node, hoặc gọi `POST /api/v1/flows/:id/upgrade`. Nếu đường dẫn của Condition không hợp lệ thì chỉ có `error-edge`: hãy sửa đường dẫn trước.

## Send Mail

Node `mail` gửi email thật khi flag `flows.mail` được phát hành cho deployment và được site admin bật cho site (xem [Release flags](./release-flags.md)). Mặc định là **tắt**. Khi tắt, node không gửi gì, báo rõ điều đó trong output và run đi tiếp.

Chỉ dùng node này cho **thông báo vận hành** gửi tới người trong nhóm. Thư không có liên kết hủy đăng ký; đừng dùng để gửi thư tiếp thị.

```json
{
  "id": "notify",
  "key": "mail",
  "options": {
    "to": ["ops@example.com", "{{input.event.payload.ownerEmail}}"],
    "templateKey": "item-published",
    "variables": { "title": { "path": "input.event.payload.title" }, "team": "Editorial" }
  },
  "next": null
}
```

| Option | Ý nghĩa |
|---|---|
| `to` | Một địa chỉ hoặc một danh sách. Mỗi phần tử là địa chỉ cố định, hoặc **toàn bộ** là một tham chiếu như `{{input.event.payload.ownerEmail}}` hay `{{steps.lookup.email}}`. Không ghép được địa chỉ từ nhiều phần |
| `templateKey` | Key của một template trong **Settings → Email**. Dùng cái này, hoặc `subject` với `text`/`html`, không dùng cả hai |
| `subject`, `text`, `html` | Nội dung viết ngay trong node. Chỉ có `text` thì phần HTML được tạo từ nó |
| `variables` | Tên biến → giá trị, hoặc `{ "path": "input.…" }` để đọc dữ liệu của run. Dữ liệu của run luôn được escape: dùng nó trong `{{{ }}}` thì node từ chối gửi. Một giá trị dài tối đa 10.000 ký tự; subject, các body và layout dùng tổng cộng tối đa 1.000 placeholder; mail hoàn chỉnh (subject, HTML và text) tối đa 512 KiB |

`cc`, `bcc` và `from` không được nhận.

**Người nhận.** Mặc định chỉ gửi được tới người dùng đang hoạt động của site. Muốn thêm địa chỉ khác, đặt setting `flowsMail`:

```json
{
  "key": "flowsMail",
  "value": {
    "allowedRecipients": ["ops@example.com", "@example.org"],
    "maxRecipientsPerSend": 10,
    "recipientsPerDay": 500,
    "perFlowRecipientsPerHour": 60
  }
}
```

Một mục là địa chỉ đầy đủ hoặc `@domain`. Chỉ cần một người nhận không được phép là cả lần gửi bị từ chối. Địa chỉ nằm trong danh sách suppression bị bỏ qua.

**Ngân sách.** Tính theo người nhận: `perFlowRecipientsPerHour` và `recipientsPerDay` (ngày theo UTC). Trần của deployment là `FLOW_MAIL_FLOW_RECIPIENTS_PER_HOUR` và `FLOW_MAIL_SITE_RECIPIENTS_PER_DAY`; site chỉ đặt thấp hơn được. Lần gửi thất bại không được hoàn lại ngân sách.

**Mỗi node gửi nhiều nhất một lần trong một run**, kể cả khi job bị giao lại. Nếu tiến trình dừng giữa lúc gửi thì thư không được gửi lại; doctor báo ở `mail.unfinished`.

Output lưu trong step không chứa địa chỉ hay tiêu đề:

```json
{ "sent": true, "queued": true, "recipients": 2, "suppressed": 0 }
```

Không gửi, run đi tiếp theo `next` (`skipped: true`):

| Mã | Lý do |
|---|---|
| `FLOW_MAIL_DISABLED` | `flows.mail` đang tắt |
| `FLOW_MAIL_ENVIRONMENT` | Content Environment này không được phép gửi thông báo ra ngoài |
| `FLOW_MAIL_ALL_SUPPRESSED` | Mọi người nhận đều nằm trong danh sách suppression |

Không gửi, node thất bại và run đi theo `onError`:

| Mã | Cách sửa |
|---|---|
| `FLOW_MAIL_BODY_REQUIRED` | Chọn template, hoặc viết `text`/`html` |
| `FLOW_MAIL_OPTIONS_INVALID` | Sửa option mà message nêu tên |
| `FLOW_MAIL_NOT_CONFIGURED` | Cấu hình email cho deployment. |
| `FLOW_MAIL_RECIPIENT_INVALID`, `FLOW_MAIL_RECIPIENT_NOT_ALLOWED` | Sửa địa chỉ, hoặc thêm vào `allowedRecipients` |
| `FLOW_MAIL_TOO_MANY_RECIPIENTS` | Giảm số người nhận, hoặc nâng `maxRecipientsPerSend` |
| `FLOW_MAIL_TEMPLATE_NOT_FOUND`, `FLOW_MAIL_TEMPLATE_DISABLED` | Chọn template khác, hoặc bật lại |
| `FLOW_MAIL_RAW_VARIABLE_REFUSED` | Đổi `{{{ }}}` thành `{{ }}` cho biến đọc dữ liệu của run |
| `FLOW_MAIL_VARIABLE_TOO_LONG` | Rút ngắn giá trị ở một bước trước đó; một biến dài tối đa 10.000 ký tự |
| `FLOW_MAIL_TOO_MANY_PLACEHOLDERS`, `FLOW_MAIL_TOO_LARGE` | Dùng biến ít lần hơn, hoặc rút ngắn template hay layout của nó |
| `FLOW_MAIL_BUDGET_EXCEEDED`, `FLOW_MAIL_QUOTA_UNAVAILABLE` | Chờ sang giờ hoặc ngày mới; kiểm tra cache của deployment |
| `FLOW_MAIL_DELIVERY_FAILED`, `FLOW_MAIL_UNAVAILABLE` | Nhà cung cấp email hoặc database trả lỗi; xem log của server |

Mỗi lần gửi, từ chối và thất bại được ghi vào audit (`flow_mail_sent`, `flow_mail_refused`, `flow_mail_failed`), chỉ có số lượng, không có địa chỉ.

## Phiên bản trước và quay lại

Mỗi lần sửa một flow, LumiBase giữ lại trạng thái **trước** lần sửa đó (50 bản gần nhất mỗi flow). Trong Studio, mở tab **History** rồi bấm **Go back to this**. Quay lại cũng tạo một bản mới, nên hoàn tác được. Token webhook không được lưu trong đó: quay lại giữ token hiện tại.

Gửi `baseUpdatedAt` (giá trị `updatedAt` bạn đã đọc) khi sửa. Nếu flow đã đổi từ lúc đó, server trả `409 FLOW_VERSION_CONFLICT` và không ghi gì. Trường này bắt buộc với upgrade, revert và các skill; với `PATCH` thì tùy chọn.

## Mỗi run chạy nhiều nhất một lần

Một job bị giao lại không chạy flow lần thứ hai: run đã bắt đầu hoặc đã kết thúc thì được giữ nguyên. Đổi lại, nếu tiến trình dừng giữa chừng thì run **không** được chạy lại. Một lần quét mỗi giờ đóng run đó thành `error` với `FLOW_RUN_INTERRUPTED`, khoảng 3,5 giờ sau khi nó bắt đầu (với cấu hình mặc định). Hãy chạy lại bằng tay nếu cần.

## Agent runbook

Agent làm việc với Flows qua `/api/v1/mcp`. Việc tạo hoặc sửa flow chờ một người đăng nhập LumiBase duyệt; API key và agent khác không duyệt được.

`listFlows`, `createFlow`, `deleteFlow` và `runFlow` chỉ dùng được cho site admin, giống các route REST. Khi một approval được thực thi, người đã yêu cầu được kiểm tra lại. Job trong hàng đợi được kiểm theo principal đã đưa nó vào; job không có principal không dùng trực tiếp được các skill này. Token webhook hiện là `***` trong kết quả của các skill flow.

| Việc | Lệnh hoặc tool |
|---|---|
| Discover | `GET /api/v1/release-flags` (tìm `flows.mail`); skill `checkFlows` |
| Preflight | `checkFlows` → `checks[]`. Xử lý hết mọi `fail` trước khi làm tiếp |
| Enable / disable | Người làm: `PUT /api/v1/release-flags/site` với `{ "flags": { "flows.mail": true } }` |
| Modify | `updateFlow { id, baseUpdatedAt, change: { patch } }`; `upsertSetting { key: "flowsMail", value }` |
| Upgrade | `checkFlows` → `upgrade.flows[]` → `updateFlow { id, baseUpdatedAt, change: { conditionUpgrade: [{ nodeId, action }] } }` cho từng flow |
| Verify | `checkFlows` → `ok: true`; chạy thử flow rồi đọc `steps` của run |
| Roll back | Tắt `flows.mail`; `listFlowRevisions` → `revertFlow { id, baseUpdatedAt, revisionId }` |

`checkFlows` trả cùng dữ liệu với `GET /api/v1/flows/doctor` và chỉ đọc. `ok` là `false` khi có check nào `fail`; `off` nghĩa là tính năng đang tắt, không phải lỗi.

## Upgrade

Những gì đổi ngay khi nâng cấp, trước khi ai bấm gì:

| Thứ | Thay đổi |
|---|---|
| Condition đã lưu | Không đổi. Condition cũ được cảnh báo |
| Node `mail` | Vẫn không gửi. Output đổi từ `{ queued: true, to, subject }` sang `{ sent: false, queued: false, skipped: true, code }` |
| Job được giao lại | Không còn chạy lại flow |
| Run kẹt ở `running` quá khoảng 3,5 giờ | Thành `error` với `FLOW_RUN_INTERRUPTED` |
| `PATCH /api/v1/flows/:id` | Trả thêm `meta.warnings`, giữ lại phiên bản trước và lưu vị trí của node |

Trước khi bật `flows.mail`:

1. Kiểm tra các graph đọc `steps.<mail>.queued`, `.to` hoặc `.subject`: các giá trị này đã đổi ngay khi nâng cấp. Câu sau tìm mọi flow có node `mail`:

   ```sql
   SELECT id, site_id, name FROM lumibase_flows
   WHERE jsonb_path_exists(graph, '$.nodes[*] ? (@.key == "mail")');
   ```

2. Gọi `GET /api/v1/flows/doctor`. `mail.legacyNodes` đếm các node chưa có nội dung; chúng sẽ thất bại với `FLOW_MAIL_BODY_REQUIRED` khi flag bật. Sửa chúng trước.
3. Node `mail` do API tạo mà đã có `text`, `html` hoặc `templateKey` sẽ **bắt đầu gửi thật** khi flag bật.

Quay về phiên bản LumiBase trước: Condition đã chuyển sang nhánh vẫn chạy đúng, hai bảng mới bị bỏ qua, và node `mail` lại trả `queued: true` dù không gửi gì.

## Cloudflare Workers: queue của Flows

Trên Cloudflare Workers, Flows dùng hai queue có producer và consumer riêng trong mọi profile của `apps/cms/wrangler.toml` (B118):

| Profile | `flow-runs` (run thủ công, AI chat bất đồng bộ) | `flow-events` (run theo event và theo lịch) |
|---|---|---|
| Local/default | `lumibase-flow-runs-local` | `lumibase-flow-events-local` |
| staging | `lumibase-flow-runs-staging` | `lumibase-flow-events-staging` |
| production | `lumibase-flow-runs-production` | `lumibase-flow-events-production` |
| dev | `lumibase-flow-runs-dev` | `lumibase-flow-events-dev` |
| demo | `lumibase-flow-runs-demo` | `lumibase-flow-events-demo` |

- Binding là `FLOW_RUNS_QUEUE` và `FLOW_EVENTS_QUEUE`. Mỗi consumer có một dead-letter queue cùng tên kèm hậu tố `-dlq`.
- `max_retries = 2`, tức tối đa 3 lần giao, bằng mặc định `attempts: 3` của BullMQ trên Docker. Message lỗi được thử lại sau 30 giây, hết lượt thì vào DLQ.
- Giao ít nhất một lần (at-least-once): job được giao lại không chạy flow lần thứ hai (xem [Mỗi run chạy nhiều nhất một lần](#mỗi-run-chạy-nhiều-nhất-một-lần)).
- Worker định tuyến theo tên queue: `lumibase-<logical>-<profile>` → `agent-runs`, `flow-runs` hoặc `flow-events`. Nếu đổi tên queue, giữ nguyên phần logical. Queue không khớp tên nào không có consumer; message của nó được thử lại rồi vào DLQ.
- Cron `* * * * *` của Worker quét các flow theo lịch đã đến hạn và đưa chúng vào `flow-events`, giống cron `flow-schedule` trên Docker. Từ backlog B131, lần quét này nằm trong tick của content scheduler (`runSchedulerTick`), và cũng chạy trên trigger `*/5 * * * *` nên các profile không có trigger mỗi phút (như staging) vẫn chạy flow theo lịch, trễ tối đa năm phút. `next_run_at` chỉ được đẩy tới khi flow vẫn còn đến hạn, nên các lần quét chồng nhau đưa mỗi flow vào queue đúng một lần (B132).
- Thiếu binding: nếu runtime không có `FLOW_RUNS_QUEUE`, `POST /api/v1/flows/:id/run` chạy inline với `LUMIBASE_FLOW_SYNC_TIMEOUT` (trước đây nó trả 500 và để lại một run `pending`), còn `Prefer: respond-async` của AI chat rơi về đường đồng bộ. Không có `FLOW_EVENTS_QUEUE` thì flow theo event không được đưa vào queue, và lần quét theo lịch không tiêu thụ slot nào.

Tạo các queue này trước khi deploy phiên bản này lên một profile có tên: consumer trỏ tới một queue chưa tồn tại làm deploy thất bại. Cloudflare tự tạo DLQ còn thiếu ([Data location](https://developers.cloudflare.com/queues/configuration/data-location/)), nhưng tạo sẵn giúp bạn theo dõi nó.

```bash
cd apps/cms
for profile in staging production dev demo; do
  for q in flow-runs flow-events; do
    pnpm exec wrangler queues create "lumibase-$q-$profile"
    pnpm exec wrangler queues create "lumibase-$q-$profile-dlq"
  done
done
```

`wrangler dev` cục bộ mô phỏng queue, nên không cần tạo gì.

## API endpoints

```
GET    /api/v1/flows              List flows (filter status/trigger)
POST   /api/v1/flows              Create flow
GET    /api/v1/flows/:id          Detail
PATCH  /api/v1/flows/:id          Update (graph/status/options)
DELETE /api/v1/flows/:id          Delete
POST   /api/v1/flows/:id/run      Manual trigger với body làm input
GET    /api/v1/flows/:id/runs     Run history
GET    /api/v1/flows/doctor       Kiểm tra và báo cáo nâng cấp (chỉ đọc)
POST   /api/v1/flows/:id/upgrade  Áp dụng lựa chọn cho Condition cũ
GET    /api/v1/flows/:id/revisions                         Các phiên bản trước
POST   /api/v1/flows/:id/revisions/:revisionId/revert      Quay về một phiên bản
```

Service runner: `apps/cms/src/services/flow-service.ts` — `runFlow(graph, input, ctx)`.

## Studio UI & Visual Flow Editor

LumiBase Studio cung cấp giao diện trực quan hỗ trợ kéo thả và chỉnh sửa workflow bằng đồ thị (`@xyflow/react`):
- **Giao diện danh sách**: Tại `/automation/flows`, hiển thị toàn bộ các flows đang có cùng thông tin trigger, trạng thái hoạt động (draft, active, inactive), và liên kết chỉnh sửa hoặc kích hoạt chạy thử (Test Run).
- **Visual Canvas**: Hỗ trợ vẽ đồ thị bằng các liên kết Next (đường thẳng chỉ hướng màu chàm), Error (đường đứt nét màu đỏ) và nhánh YES/NO của Condition. Viền vàng là cảnh báo, viền đỏ là lỗi.
- **Operation Palette**: Bảng chọn nhanh các khối chức năng ở cột trái, nhấp đúp hoặc nhấn nút `+` để thêm khối: Condition (If), Transform (JS), HTTP Request, Send Mail, Log, Sleep, Run Extension, Database CRUD, AI Decision.
- **Node Config Panel**: Cột cấu hình chi tiết bên phải tự động hiển thị biểu mẫu khi nhấp chọn bất kỳ Node nào trong đồ thị (ví dụ chỉnh sửa script JS của Transform, chọn Method và URL cho HTTP, chọn người nhận và template cho Mail, hay điền thời gian trễ của Sleep).
- **Save & Test Run**: Nút lưu đồ thị trực tiếp lên API và chạy thử luồng ngay tại chỗ. Nếu người khác đã sửa flow từ lúc bạn mở, Studio báo và không ghi đè.
- **History**: Các phiên bản trước của flow, và nút quay về từng phiên bản.

## Multi-tenancy

Mọi truy vấn `flows`, `flow_runs`, `flow_revisions`, `flow_mail_sends`, `operations` đều `WHERE siteId = currentSiteId`. Cascade delete khi xoá site.

## Permissions

Cần capability `flows:read` / `flows:write` / `flows:execute` (configure trong policies).

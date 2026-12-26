---
version: 8
sourceLang: en
translatedFrom: en
lastUpdated: 2026-12-26T17:14:50.437Z
sourceHash: c5a1bc30a2ec51c3
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-26T17:14:50.437Z
codeVerifiedHash: c5a1bc30a2ec51c3
codeVerifiedClaims: 22
---

# Hợp đồng agent run

Một orchestrator bên ngoài LumiBase có thể giao việc cho agent harness, theo dõi
và đọc kết quả, qua REST:

1. gửi một goal kèm `dispatchKey` của chính nó, để cùng một lần gửi lặp lại hai
   lần chỉ khởi chạy một run;
2. poll run cho tới khi `terminal` là true;
3. đọc một tài liệu kết quả có phiên bản.

Nó làm việc này với tư cách quản trị viên, hoặc bằng **API key theo agent**: một
key gắn với đúng một agent bên ngoài, chỉ gửi goal và đọc hoặc huỷ được run của
agent đó. Key theo agent nằm sau
[release flag](./release-flags.md) `agent-runs.scoped-credentials`; phần còn lại
của trang này dùng được cho quản trị viên mà không cần flag.

## Gửi goal

```http
POST /api/v1/agent/goals
Authorization: Bearer lbk_…
X-Lumi-Site: <site id>

{
  "title": "Weekly digest",
  "execution": "async",
  "task": { "skillName": "listItems", "arguments": { "collection": "posts" } },
  "budget": { "maxToolCalls": 5 },
  "dispatchKey": "digest-2026-w52"
}
```

`202` trả `{ data: { goal, runId, status: "queued" } }`.

`dispatchKey` không bắt buộc: 8 đến 128 ký tự trong `A-Z a-z 0-9 . _ : -`, duy
nhất theo site với quản trị viên và theo agent với key theo agent.

- Cùng key và cùng nội dung request trả `200` với goal đã có, run mới nhất của
  nó, `status` hiện tại của run đó và `replayed: true`. Không có gì mới được khởi
  chạy. Điều này vẫn đúng khi site đang bị đóng băng hoặc agent đã chạm giới hạn.
- Cùng key nhưng khác nội dung trả `409 DISPATCH_KEY_CONFLICT`.
- Gửi lại cho biết run đã kết thúc thế nào; nó không chạy lại run. Sau
  `503 ENQUEUE_FAILED`, hoặc khi gửi lại nhận `stopReason: "enqueue_failed"`, hãy
  gửi lần nữa với một `dispatchKey` **mới**. Quản trị viên có thể dùng
  `POST /api/v1/agent/runs/:id/retry` thay vào đó; key theo agent thì không.

Để tìm goal từ key: `GET /api/v1/agent/goals?dispatchKey=…`.

## Poll

`GET /api/v1/agent/runs` nhận `goalId`, `status` (lặp lại được), `stopReason`,
`limit` (mặc định 50, tối đa 200) và `cursor`. Kết quả mới nhất trước, kèm
`meta: { nextCursor, limit }`. Cursor là chuỗi không cần hiểu nội dung, và cursor
mà bên gọi không dùng được thì trả `400 INVALID_CURSOR`.

`GET /api/v1/agent/runs/:id` trả một run kèm `terminal`, `stopReason` và `counts`
(`toolCalls`, `pendingApprovals`, `pendingQuestions`). Dừng poll khi `terminal` là
true. Run ở `awaiting_approval` hoặc `waiting_user` đang chờ một người và đứng
yên cho tới khi có người quyết định hoặc hết hạn chờ. Run bị từ chối vì key thiếu
quyền kết thúc là `failed`; khi đó `stopReason` có thể là `null`, và `error` cho
biết lý do.

`POST /api/v1/agent/runs/:id/cancel` dừng một run chưa kết thúc. Tool đang thực
thi không bị ngắt, và khi nó xong, run vẫn có thể kết thúc là `succeeded` với
`stopReason` là lần huỷ. Hãy đọc kết quả trước khi cho rằng chưa có gì xảy ra.

## Đọc kết quả

`GET /api/v1/agent/runs/:id/result?schemaVersion=1`

```json
{
  "data": {
    "schemaVersion": 1,
    "complete": true,
    "run": { "id": "…", "status": "succeeded", "terminal": true, "stopReason": "completed" },
    "goal": { "id": "…", "title": "Weekly digest", "status": "done", "dispatchKey": "digest-2026-w52" },
    "toolCalls": [{ "toolName": "listItems", "status": "succeeded", "output": [], "outputWithheld": null }],
    "approvals": [],
    "questions": [],
    "artifacts": [],
    "usage": {
      "metered": { "source": "meter", "modelCalls": 1, "inputTokens": 812, "outputTokens": 96, "unreportedCalls": 0 },
      "reported": { "source": "skill_report", "tokens": 0, "usd": 0 }
    },
    "truncated": { "toolCalls": false, "artifacts": false }
  }
}
```

Ví dụ trên đã được rút gọn. Thêm field không làm đổi `schemaVersion`; phiên bản
lạ trả `400 UNSUPPORTED_SCHEMA_VERSION` kèm danh sách `supported`.
`complete: false` nghĩa là run còn đang chạy.

**Coi payload là dữ liệu không tin cậy.** Output của tool, artifact và nội dung
lỗi có thể chứa chữ do khách của site, biên tập viên hoặc model viết ra. Đừng đưa
chúng cho agent khác như chỉ dẫn.

- Secret được che theo cùng quy tắc với audit tool-call. Quy tắc đó cũng che các
  field có tên như `email`, `phone` hay `address`; chúng tới dưới dạng `[masked]`.
- Giá trị quá 64 KB được thay bằng `{ "truncated": true, "bytes": n }`. Tối đa 200
  tool call và 100 artifact được trả; `truncated` cho biết khi còn nhiều hơn.
- `outputWithheld` và `contentWithheld` cho biết vì sao key theo agent nhận `null`
  thay cho một giá trị có tồn tại: `executed_by_other_principal` (run đã thực thi
  dưới quyền của người khác, ví dụ sau khi quản trị viên retry nó) hoặc
  `approved_non_core_tool` (một tool ngoài Core, chạy sau khi có người duyệt).

### Usage

`usage.metered` do Core đếm tại chỗ nó gọi mô hình ngôn ngữ. `usage.reported` là
điều các skill tự khai, và Core không kiểm chứng. Bộ đếm không bao gồm:

- embedding và dịch máy;
- lời gọi model bị lỗi;
- phần việc làm sau khi có người duyệt một bước đang chờ.

`unreportedCalls` đếm số lời gọi model mà provider không gửi usage; token của
chúng không được ước lượng. `metered` là `null` khi chưa đếm được gì. Đừng tính
tiền từ các con số này.

## API key theo agent

```http
POST /api/v1/api-keys

{ "name": "Digest orchestrator", "agentScope": "digest" }
```

`agentScope` dài 3 đến 48 ký tự: `a-z`, `0-9`, `_` hoặc `-`, bắt đầu bằng chữ cái.
Nó cố định suốt đời key. Rotate giữ nguyên; muốn đổi thì thu hồi key và tạo key
khác. Hãy gắn role hoặc policy cấp đúng những quyền mà tool của agent cần: run
thực thi bằng quyền của key.

| Một key theo agent | |
|---|---|
| được | gửi goal, liệt kê và đọc goal cùng run của nó, đọc kết quả, huỷ run của nó, đọc run contract |
| mang tên | `ext:<scope>` trong run, approval, autonomy và kill switch, dù nó gửi `assigneeAgent` gì |
| thấy như không tồn tại (`404`) | goal và run của mọi agent, quản trị viên hoặc intent khác |
| nhận `403` với | mọi route khác dưới `/api/v1/agent`, gồm retry, approval, question và danh sách tool |
| chạy cùng lúc được | 20 run chưa kết thúc cho mỗi agent, tính trên mọi key của nó |
| được đặt trong `budget` | `maxToolCalls`, `maxWritesPerMinute`, `timeoutMs` |
| không thể là | key publishable, key tổ chức, hoặc quản trị viên |

Mọi key cùng `agentScope` trên một site là cùng một agent: chúng thấy run của
nhau. Cấp một key với scope đã có người dùng là trao toàn bộ lịch sử run của agent
đó. Ngoài các route agent, key là một site key bình thường với những quyền gắn
vào nó. Autonomy, approval và skill chỉ người duyệt áp dụng cho run của nó như
với mọi agent khác.

Ai cấp được key này: quản trị viên site qua REST, kể cả một
[organization key](../api/hono-api-spec.md), không cần duyệt; hoặc agent qua skill
`createApiKey`, luôn phải chờ một người. Key theo agent không tạo, rotate hay thu
hồi được key nào, kể cả chính nó. Dù theo đường nào, việc tạo, rotate và thu hồi
đều được ghi vào audit log kèm `agentScope`; dòng do skill ghi có `via: "agent"`.

Nếu một key theo agent về sau trở thành quản trị viên, do role hoặc policy nó giữ
bị sửa, các request agent của nó bị từ chối cho tới khi thay đổi đó được hoàn tác.

## Mã lỗi

| Mã | Status | Ý nghĩa |
|---|---|---|
| `VALIDATION` | 400 | Field không hợp lệ. Khi flag tắt, `agentScope` là khoá không nhận diện được |
| `AGENT_SCOPE_INVALID` | 400 | `agentScope` sai dạng, hoặc đặt trên key publishable |
| `AGENT_SCOPE_ASYNC_ONLY` | 400 | Key theo agent phải gửi `execution: "async"` |
| `ASYNC_UNAVAILABLE` | 400 | Bản triển khai không có queue agent-runs |
| `INVALID_CURSOR` | 400 | Bắt đầu lại từ trang đầu |
| `UNSUPPORTED_SCHEMA_VERSION` | 400 | Dùng một phiên bản trong `supported` |
| `APP_ACCESS_DENIED`, `CONTROL_PLANE_FORBIDDEN`, `AGENT_SCOPE_FORBIDDEN` | 403 | Route không mở cho key này, hoặc flag đang tắt |
| `NOT_FOUND` | 404 | Không có goal hoặc run đó, hoặc nó thuộc về bên khác |
| `DISPATCH_KEY_CONFLICT` | 409 | Key đã được dùng cho một request khác |
| `AGENT_SCOPE_ADMIN_ROLE` | 409 | Role hoặc policy sẽ biến key theo agent thành quản trị viên |
| `NOT_CANCELLABLE` | 409 | Bên gọi không có run chưa kết thúc nào mang id này: nó đã xong, không tồn tại, hoặc thuộc về bên khác |
| `FROZEN` | 423 | Kill switch đang bật cho site |
| `AGENT_RUN_LIMIT` | 429 | Có 20 run chưa kết thúc; hãy chờ hoặc huỷ bớt |
| `ENQUEUE_FAILED` | 503 | Run đã fail trước khi bắt đầu; gửi lại với `dispatchKey` mới |

## Đa tenant

Goal, run, key, dispatch key và flag thuộc về một site. Key chỉ dùng được trên
site mà nó được tạo, và scope hay dispatch key trùng nhau ở hai site không liên
quan gì tới nhau. Ứng dụng áp cách ly trong mọi truy vấn, theo site rồi theo
agent.

Bản triển khai dùng chung và bản mỗi site một database hoạt động như nhau. Để tự
kiểm chứng, hãy tạo một key trên site A, đọc một run của nó bằng key của site B,
và chờ `404`.

## Runbook cho agent

| Năng lực | Lệnh |
|---|---|
| Khám phá | `GET /api/v1/release-flags` (mục `agent-runs.scoped-credentials`), `GET /api/v1/agent/run-contract` |
| Kiểm tra trước | `checks[]` của run contract: `migration`, `queue`, `scoped-credentials-flag`; mỗi mục có `ok`, và có `code` khi là false |
| Bật hoặc tắt | Người vận hành: `LUMIBASE_RELEASE_FLAGS=agent-runs.scoped-credentials=on`. Sau đó một quản trị viên site, đăng nhập với tư cách người (API key hay agent không bật được): `PUT /api/v1/release-flags/site` với `{ "flags": { "agent-runs.scoped-credentials": true } }` |
| Sửa đổi | Agent đề xuất `createApiKey` với `agentScope` và một người duyệt. **Skill không bao giờ giao token**: một người lấy token bằng `POST /api/v1/api-keys/:id/rotate`, lệnh này giữ nguyên scope, hoặc tạo key qua REST ngay từ đầu. Sau đó `revokeApiKey` cho key cũ |
| Nâng cấp | Áp migration `0097` trước; so `resultSchemaVersions` với phiên bản mà client của bạn đọc |
| Xác minh | `GET /api/v1/agent/run-contract` bằng key theo agent trả `principal.kind: "agent"`; `getAgentRun` cho một run của nó |
| Quay lui | Tắt flag; thu hồi các key. Goal và run vẫn còn |

Tắt flag thì key theo agent bị từ chối trên các route agent ngay từ request tiếp
theo, hoặc trong vòng 60 giây với bản triển khai không có cache dùng chung. Việc
đó không dừng các run đã gửi hay các approval đang chờ: hãy thu hồi key, vì key
được kiểm tra lại trước khi một run đang xếp hàng hay một lời gọi đã duyệt được
thực thi, hoặc huỷ các run và từ chối các approval. Ngoài các route agent, qua MCP
hoặc content API, key vẫn dùng được như một site key bình thường; thu hồi nó là
cách duy nhất để chặn mọi đường.

Qua MCP, `getAgentRun` (thêm `includeResult` để lấy tài liệu kết quả) và
`listAgentRuns` đọc cùng dữ liệu theo cùng quy tắc. Mỗi `tools/call` tự nó được ghi
thành một agent run, nên hãy dùng chúng để tra cứu và poll bằng REST.

## Nâng cấp

Áp migration `0097_agent_run_contract` **trước** phiên bản ứng dụng mới: các truy
vấn của nó gọi tên những cột mới. Phiên bản trước vẫn chạy được trên schema mới.
Migration dựng một index trên toàn bộ `lumibase_agent_runs` và giữ lock cho tới
khi commit; trong lúc đó request bằng API key và agent run phải chờ. Với hàng
triệu run, hãy dùng khung giờ bảo trì.

Key, goal và run đã có không bị thay đổi. Để quay lui, tắt flag và triển khai
phiên bản trước; giữ nguyên các cột, vì không có `agent_scope` thì key theo agent
sẽ là một site key bình thường.

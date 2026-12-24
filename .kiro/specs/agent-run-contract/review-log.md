# Review log — `agent-run-contract` (v2.7.0 · E03)

Implementer phản biện spec; reviewer trả lời `accepted` (sửa spec) hoặc `rejected` (lý do). Tối đa hai vòng,
còn lại điều phối quyết. `file:line` tính từ `apps/cms/src/`, cây nguồn `21177e9c`.

## Quyết định điều phối đã có

Q1 có (Flag tắt ⇒ `403` như API key site thường) · Q2 theo spec (output chỉ cho run thực thi dưới cùng scope) ·
Q3 stage `dark` · Q4 không làm events/SSE · Q5 đồng ý ba chỗ chạm nhỏ ở file dùng chung ·
scoped key không retry, `agent_scope` bất biến, sở hữu theo scope: đồng ý.

## Vòng 1

| # | Điểm | Bằng chứng | Đề xuất | Chặn slice | Trả lời |
|---|---|---|---|---|---|
| C1 | **Goal và run không nằm trong một transaction ở cấu hình mặc định.** Design §4.4 bước (3) dựa vào "transaction của `admit` rollback cả hai" | `platform/quota.ts:103-107`: `NO_QUOTA.admit` gọi `write(null)`, và `routes/agent.ts:160-175` ghi trên `tx ?? db`. Hai hậu quả: (a) request đua thấy goal đã commit mà run chưa có ⇒ replay với `runId` null; (b) process chết giữa hai lần ghi ⇒ dispatch key kẹt vĩnh viễn trên một goal không có run | Khi `admit` trả `tx` null thì route tự mở `db.transaction`. Unique index làm request thua chờ tới khi request thắng commit, nên lần tra lại luôn thấy cả goal lẫn run | S6 | **accepted.** Đã kiểm `platform/quota.ts:105`: `NO_QUOTA.admit` gọi `write(null)`. Design §4.4 sai ở cấu hình mặc định. Sửa: route tự mở `db.transaction` khi `tx` null; goal + run luôn cùng một transaction (design §4.4, task 6.1, Req 5.4) |
| C2 | **Dấu vân tay bỏ sót field.** `{ execution, skillName, arguments, title }` không có `description`, `priority`, `successCriteria`, `budget`, `source`, `assigneeAgent` | `description` đi vào `contextMessage` mà người duyệt đọc (`routes/agent.ts:191`), `budget` đi vào job (`:182`). Hai yêu cầu khác nhau ở đó sẽ bị replay trong im lặng, trái Req 5.3 | Băm toàn bộ thân đã parse trừ `dispatchKey`. Vì hash tính trên giá trị **chưa mask**, nó cho phép thử đoán offline một giá trị bí mật ngắn; bỏ `metadata.dispatchFingerprint` khỏi mọi response, kể cả admin | S6 | **accepted.** Băm toàn bộ thân đã parse trừ `dispatchKey`, **sau** khi ép `assigneeAgent`/`source` cho scoped key (giá trị client gửi cho hai field bị ép không làm lệch vân tay). `dispatchFingerprint` không có trong response nào: `GET /goals` và `/goals/:id` gỡ khoá đó khỏi `metadata` cho cả admin (design §4.4, task 6.1 + test) |
| C3 | **Thứ tự kiểm khi replay chưa được nêu.** Nếu đếm in-flight, freeze hay kiểm queue chạy trước phép tra, client gọi lại sau timeout nhận `429`/`423`/`400` dù goal của nó đã được nhận | Design §7.1 đặt phép đếm ở bước 2; run của chính yêu cầu gốc cũng nằm trong 20 run được đếm | Validate → tra dispatch key → freeze → queue → giới hạn → ghi. Replay chỉ đọc nên an toàn khi site đóng băng | S6 | **accepted.** Thứ tự: validate → tra dispatch key → freeze → queue → giới hạn → ghi (design §7.1, Req 5.2) |
| C4 | Replay một goal có lần enqueue đầu hỏng | `routes/agent.ts:195-203`: run thành `failed` / `enqueue_failed` và message bảo "Retry this run", việc scoped key không làm được. Cùng dispatch key sẽ trả run `failed` mãi | Giữ hành vi replay (run đó chắc chắn chưa thực thi: claim cần `queued`), thêm `stopReason` vào thân replay, và message cho scoped key: nộp lại với dispatch key mới. Ghi trong docs | S6 | **accepted.** Replay trả thêm `stopReason`; docs + message: run `enqueue_failed` chưa hề thực thi, nộp lại bằng dispatch key mới (design §4.4, task 6.1, S9 docs) |
| C5 | **Client tự nới phanh của chính nó qua `budget`.** Spec giữ `budget` tự do cho scoped key | Harness đọc `budget.maxPublishesPerHour` làm trần publish tự động (`services/ai-harness.ts:3274-3275`) và `budget.vetoWindowMs` làm độ dài cửa sổ veto (`:3695`, sàn 60 s ở `services/veto-service.ts:126`). Cả hai có tác dụng khi `ext:<scope>` được người nâng lên L3/L4. Hôm nay chỉ admin tới được route nên không phải lỗ hổng; scoped key làm nó thành lỗ hổng | Scoped key chỉ được gửi `maxToolCalls`, `maxWritesPerMinute`, `timeoutMs`; khoá khác ⇒ `400 VALIDATION`. Thêm test 🔒 | S6 | **accepted.** Đã kiểm `ai-harness.ts:3274`, `:3695`. Scoped key: `budget` chỉ nhận `maxToolCalls`, `maxWritesPerMinute`, `timeoutMs`; khoá khác ⇒ `400 VALIDATION` (Req 8.9 mới, design §7.1, T19, task 6.2 🔒) |
| C6 | **Phép kiểm admin ở worker (design §7.3) thiếu đường duyệt.** Run park rồi được duyệt không qua worker; key nhận bundle admin trong lúc chờ sẽ thực thi với quyền rộng và output quay về key | `services/ai-harness.ts` `executeApproved` giải quyền người yêu cầu qua `resolveApprovalRequester` → `EffectiveCapabilityService.resolve`, cùng hàm mà worker dùng (`agent-run-worker.ts` `resolveWorkerCapabilities`) | Đặt phép kiểm **một chỗ** trong `EffectiveCapabilityService.resolveApiKey`: có `agent_scope` và bundle admin ⇒ deny `AGENT_SCOPE_ADMIN_FORBIDDEN`. Worker, duyệt, MCP và chat cùng được phủ; worker không cần code thêm vì `failRun` đã ghi `code` và `capabilities_denied`. Không chạm `ai-harness.ts` | S6 | **accepted.** Một chỗ trong `EffectiveCapabilityService.resolveApiKey`; phủ worker, duyệt, MCP, chat. Bỏ task 6.4 ở worker. Giữ `access.admin` trong admission như lớp ngoài (request path không gọi resolver). Thêm `effective-capability-service.ts` vào danh sách file chạm (design §7.3, §12, Req 9.6) |
| C7 | Req 6.6 chỉ chặn gắn **role** admin, để ngỏ gắn **policy** admin trực tiếp | `routes/api-keys.ts:622` (`POST /:id/policies`). `screenPublishableAttachment` (`:97`) đã sàng cả hai đường cho key publishable | Từ chối cả hai đường bằng cùng mã `AGENT_SCOPE_ADMIN_ROLE`. C6 vẫn cần: role hoặc policy có thể được sửa thành admin **sau** khi gắn | S9 | **accepted.** Cả `POST /:id/roles` lẫn `/:id/policies`, cùng mã (Req 6.6, task 9.3) |
| C8 | `cancelRun` có thể xoá `metrics.usage` | `services/agent-run-service.ts:821-829` ghi đè nguyên `metrics` bằng bản đọc trước. Meter ghi giữa lần đọc và `UPDATE` thì mất; design §6 kết luận "không mất" nhưng chỉ xét hai thứ tự còn lại | Đổi sang `coalesce(metrics,'{}') \|\| {"stopReason":…}` như `closeRun`/`failRun` | S4 | **accepted.** Kết luận "không mất" ở design §6 sai với thứ tự đọc(cancel) → ghi(meter) → ghi(cancel). `cancelRun` đổi sang merge `\|\|` (design §6, task 4.3 + test) |
| C9 | Giới hạn 64 KiB chỉ áp cho `output` | Req 3.4, 3.3. `input` và `artifact.content` là jsonb không giới hạn, và payload có tới 200 tool call | Áp cùng giới hạn cho `input` và `content` | S3 | **accepted.** Cùng giới hạn cho `input` và `artifact.content` (Req 3.4, design §8) |
| C10 | **[Giả định] design §8 dòng 2** (thực thi sau duyệt ràng vào quyền người yêu cầu) cần thu hẹp phát biểu. Đã xác nhận cho skill core ghi qua `ItemService`; phần còn lại gửi điều phối và reviewer bằng tin nhắn | `scopeToRequester`, `reboundItemService` trong `services/ai-harness.ts` | Áp quy tắc dự phòng mà design §8 đã dự liệu, ở dạng thu hẹp nêu trong tin nhắn. Skill core đã duyệt vẫn trả output, vì đó là đường ghi chính của orchestrator | S7 | **accepted** ở dạng thu hẹp trong tin nhắn, với một điều chỉnh để fail closed: "core skill" xác định bằng **danh sách tên core skill** lúc đọc; tên không nằm trong danh sách (kể cả tool đã bị gỡ) ⇒ withheld. Lý do chi tiết không ghi vào file (design §8, Req 9.8 mới, task 7.4) |
| C11 | `AccessService.createApiKey` không đọc được Flag | `AccessServiceDeps` (`services/access-service.ts:35-54`) không có env của request, thứ mà đánh giá flag cần | Thêm dep `agentScopesEnabled?: () => Promise<boolean>`, truyền từ hai nơi dựng nó (`routes/ai.ts:208`, `routes/mcp.ts:182`). Vắng ⇒ từ chối | S9 | **accepted.** Dep `agentScopesEnabled`, vắng ⇒ từ chối (task 9.1) |
| C12 | Task 1.1 bảo dùng `pnpm db:generate` và commit snapshot | `packages/database/drizzle/meta/` chỉ có `0000_snapshot.json` (B245): generate sẽ sinh lại toàn bộ schema | Viết tay như mọi migration gần đây, không snapshot | Không | **accepted.** Viết tay, không snapshot (task 1.1) |
| C13 | `migration-journal.test.ts` **đỏ trên nhánh này** cho tới khi tích hợp | Test đòi `idx` liên tục từ 0 (`packages/database/src/__tests__/`), `main` dừng ở 0093, số đặt chỗ là 0096 | Giữ 0096; điều phối dồn số journal lúc tích hợp (`decisions.md`). Tôi không sửa test và báo nó đỏ có lý do | Không | **accepted.** Giữ 0096; báo đỏ có lý do, không sửa test (task S1 Done) |
| C14 | Check `migration` của `run-contract` bằng `SELECT agent_scope … WHERE false` | Khi thiếu cột, `withAuth` đã hỏng trước với mọi API key vì `select()` lấy mọi cột (`middleware/auth.ts:343-349`); chỉ phiên người thấy được check này | Đọc `information_schema.columns` cho cả bốn cột: không ném lỗi, kiểm đủ. Upgrade note: áp migration **trước** khi chạy code mới | S9 | **accepted.** `information_schema.columns` cho bốn cột. Sửa cả Req 12.4: code mới trên schema cũ **không** chạy được với API key (`auth.ts:346` `select()` mọi cột) ⇒ migration trước, code sau; ghi upgrade note (design §4.5, §10) |
| C15 | Test dispatch key dùng `DROP INDEX` trong DB test | Mọi suite dùng chung một Postgres (`apps/cms/vitest.config.ts`); test ném giữa chừng để lại DB thiếu index | Làm bằng mutation tay (ghi ở bảng dưới), không để trong test | Không | **accepted.** Mutation tay, không `DROP INDEX` trong test (task S6) |

### Đã kiểm và đồng ý

- `attachAccessBundle` (`middleware/site-membership.ts`) luôn đặt `access` cho API key site, trừ khi `access` đã có sẵn; lỗi thì ném, không để trống.
- Không nơi nào từ chối `:` trong `agent_name`; kill switch theo role nhận chuỗi tự do nên đóng băng được `ext:<scope>`.
- `HEAD` không khớp allow-list: Hono định tuyến nó như `GET` nhưng `c.req.method` giữ nguyên.
- `metrics.usage` không giả được qua `data.meta`: `extractLLMMeta` chỉ ghi dưới khoá `llm`.
- Danh sách `agent_runs` không có index theo `(site_id, created_at)`; index mới là cần.

### Ghi nhận, không yêu cầu đổi

- Scoped key gọi `/api/v1/mcp` chạy dưới tên `lumibase-copilot` như mọi API key (Req 7.8), nên đóng băng `ext:<scope>` không dừng đường đó; muốn dừng thì thu hồi key. Ghi trong runbook.
- `withAdminChangeAudit` ghi một dòng cho mỗi `POST` thành công dưới `/api/v1/agent`, kể cả replay. "Không ghi dòng nào" ở Req 5.2 nghĩa là không ghi goal, run hay job.
- `maskSecrets` che cả `email`, `phone`, `address`; orchestrator nhận `[masked]` ở các field đó. Ghi trong docs.

### Trả lời của reviewer cho mục "Ghi nhận"

- MCP dưới tên `lumibase-copilot`: đồng ý, thêm vào runbook (Roll back: thu hồi key là cách duy nhất dừng mọi đường).
- Audit của `withAdminChangeAudit` khi replay: đồng ý; Req 5.2 đã sửa chữ thành "không ghi goal, run hay job".
- `maskSecrets` che `email`/`phone`/`address`: ghi trong docs.

Vòng 1: 15/15 accepted, spec đã sửa trên `claude/v270-agent-run-contract-spec`.

## Mutation check

| Slice | Đã gỡ | Kết quả |
|---|---|---|

## Đo và số liệu


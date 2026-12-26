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

## Lệch so với design khi xây

- **S10, tool còn bị ẩn khỏi `tools/list`** với bên gọi không có quyền xem run (giống backend template tools); spec chỉ đòi từ chối.
- **S9, key tổ chức + `agentScope` trả `400 VALIDATION`**, không phải `AGENT_SCOPE_INVALID` (Req 6.3): `OrgKeyCreateSchema` là
  `strictObject` nên đã từ chối field lạ từ trước; CHECK trong DB là lớp thứ hai. Không sửa `routes/orgs.ts`.
- **S9, hai fixture hợp đồng tool đổi có chủ ý**: `canonical-agent-tool-schemas.json` và `http-tools-list.json` thêm đúng một field
  tuỳ chọn `agentScope` của `createApiKey`.
- **S9, đã merge slice 1 của E02** (`63be66b2b`): không xung đột.
- **S7, điều kiện owner của cancel chỉ nằm trong `UPDATE`.** Design §7.2 đòi thêm ở lần đọc; bỏ nó ở lần đọc không đổi hành vi
  nào quan sát được (mutation tương đương), nên không viết.
- **S7, bốn route có trước không giải lại quyền admin.** `GET /goals`, `POST /goals`, `GET /runs`, `POST /runs/:id/cancel` vẫn
  để hai guard ngoài quyết định cho principal không có scope, như trước: `agent-run-recovery.db.integration.test.ts` có sẵn ghim
  điều đó. Ba route đọc mới dùng `runAccessFor` đầy đủ.
- **S7, phát biểu ở design §8.** Có một góp ý về cách phát biểu, đã gửi điều phối và reviewer bằng tin nhắn.
- **S6, giới hạn 20 là chính xác, không phải "mềm".** Vì C1 đã mở transaction, phép đếm chạy dưới advisory lock theo
  `(site, scope)`: 8 request đua nhau khi còn 3 chỗ ⇒ đúng 3 được nhận.
- **S6, thua đua thì tra lại, không phân loại lỗi.** Design §4.4 muốn nhận diện unique violation bằng tên constraint. Request
  thua còn có thể ngã ở giới hạn mà request thắng vừa làm đầy (có test). Bản này: lỗi bất kỳ khi ghi ⇒ tra dispatch key;
  thấy ⇒ replay, không thấy ⇒ ném lại lỗi gốc. Không cần xuất `isUniqueViolation`.
- **S6, transaction chỉ mở khi có dispatch key hoặc scoped key.** Đường cũ của admin (không dispatch key) giữ nguyên.
- **S6, C6 chặn ngay khi đổi quyền qua route.** Bundle có cache; route gắn role/policy tăng version nên lần giải kế tiếp thấy
  ngay. Ghi thẳng DB, bỏ qua route: run vẫn dùng bundle **cũ** (không admin) tối đa 60 giây.
- **S5, một file test có sẵn đỏ, chờ quyết định.** `modules/release-flags/__tests__/organization-defaults.db.integration.test.ts`
  ghim nguyên danh sách flag mà tổ chức đặt mặc định được (`toEqual(['co-editing', FLAG])`, `toHaveLength(2)`), nên thêm
  bất kỳ flag `dark` có `siteToggle` nào cũng làm đỏ hai ca. Tôi chưa sửa. Đề nghị: thêm khoá mới vào danh sách và đổi 2 thành 3.
- **S5, chuẩn hoá path.** Hono giải mã `%74` thành `t` **trước** cả guard lẫn router, nên hai bên luôn thấy cùng một path;
  `%2F`, `//`, `/` cuối và `%00` bị từ chối. Có test cho từng dạng.
- **S5, `access` vắng ⇒ từ chối.** Design chỉ từ chối khi `access.admin === true`; bản này đòi `access` đã được dựng.
- **S4, thời điểm ghi usage.** Design §6 ghi một lần trong `finally`. Khi đó run đã kết thúc, nên một lần poll rơi vào giữa
  nhận `complete: true` với `metered: null` và orchestrator dừng poll. Bản này ghi số không ngay trước khi thực thi, rồi ghi
  sau **mỗi** lời gọi model, trước khi skill nhận được trả lời: usage luôn có trước khi run kết thúc, và còn lại cả khi
  tiến trình chết giữa chừng. Vẫn ghi lần cuối trong `finally` như design. Giá: một `UPDATE` cho mỗi run cộng một cho mỗi lời gọi model.
- **S4, chỗ đặt meter.** `meterLLM` nằm trong `services/llm-provider.ts`, không phải file riêng: tripwire có sẵn
  `generation-quota.wiring.test.ts` ghim danh sách file được gọi model, và đây là lớp bọc provider.
- **S4, rút lại C8.** Đổi `cancelRun` sang phép trộn JSONB làm đỏ ba test có sẵn (DB giả của chúng lưu `metrics` nguyên dạng).
  Lần ghi cuối trong `finally` đã trả lại usage mà một lệnh huỷ ghi đè, nên `cancelRun` giữ nguyên; có test cho đúng cuộc đua đó.
- **S4, hành vi có sẵn, không đổi.** Huỷ một run khi skill đang chạy: skill chạy nốt và `closeRun` đổi `cancelled` thành
  `succeeded`, giữ `stopReason: cancelled_by_user`. Tác dụng đã xảy ra nên trạng thái đó đúng sự thật; docs sẽ nêu rõ.

## Mutation check

| Slice | Đã gỡ | Kết quả |
|---|---|---|
| S2 | `site_id` trong `getRun` | đỏ: "reads one run of the site…" |
| S2 | `site_id` trong `getGoal` | đỏ: "reads one goal with its latest run…" |
| S2 | Keyset chỉ so `created_at` | đỏ: "pages through runs that share a timestamp…" |
| S2 | Vị trí cursor cắt về mili giây | đỏ: "keeps microseconds apart…" |
| S2 | `site_id`/owner trong truy vấn cursor (run, goal: hai mutation) | đỏ cả hai: "gives one answer for every cursor…" |
| S3 | `maskSecrets` lúc đọc | đỏ: "masks secret-looking keys again…" |
| S3 | `site_id` ở tool call, tổng usage, approval, artifact (bốn mutation) | đỏ cả bốn: "never mixes in rows of another site" |
| S3 | Phép so `principal_agent_scope` | đỏ: "shows an agent-scoped caller content only…" |
| S4 | Cho số trong `data.meta` của skill vào `metrics.usage` | đỏ: "is not moved by what a skill says…" |
| S4 | Lần ghi usage cuối trong `finally` | đỏ: "does not lose usage to a cancel…" |
| S4 | `site_id` khi ghi usage | đỏ: "does not touch another site…" |
| S5 | `agentScopeOf`: từng điều kiện (type, apiKeyId, userId, scope site, có prefix, publishable, mẫu tên) | đỏ cả bảy, mỗi điều kiện một ca riêng |
| S5 | Đọc scope từ `metadata` | đỏ ở unit và ở DB: "ignores a scope that is only in the metadata" |
| S5 | Khớp route trong admission | đỏ: "keeps every unlisted route closed…" |
| S5 | `access.admin`; thiếu `access` | đỏ: "refuses a scoped key that holds an administrator role"; "refuses no compiled access…" |
| S5 | Flag; lỗi khi đọc Flag | đỏ: "treats a scoped key exactly like any other site key…"; "refuses a flag that cannot be read…" |
| S5 | Scoped key sai dạng rơi vào nhánh admin của `runAccessFor` | lần đầu **xanh** (test chưa có người gọi là admin); đã sửa test, nay đỏ: "refuses a malformed scope…" |
| S5 | Cổng 2 trong router | đỏ: "stops in the router…" |
| S5 | `agentScope` trong `apiKeySnapshot` | đỏ: "admits it on a listed route…" |
| S5 | Dòng admit ở `studio-access`, ở `control-plane-access-guard` | đỏ cả hai: `security-guards.wiring` |
| S6 | Ghi đè `assigneeAgent`; `source` | đỏ: "records the scope as owner…" |
| S6 | `agentNameForScope` trả nguyên scope | đỏ: "does not inherit the autonomy…" (có đối chứng: chính grant đó thực thi được khi agent mang tên `orchestra`) |
| S6 | Danh sách khoá `budget` (C5); bắt buộc `async` | đỏ: "lets a scoped key tighten its budget…"; "accepts async goals only" |
| S6 | Phép tra dispatch key; điều kiện owner; điều kiện `site_id` | đỏ; ca `site_id` lần đầu **xanh**, đã thêm test "means nothing on another site…" |
| S6 | Tra lại sau khi thua đua; unique index (C15, `DROP INDEX` trên một bản sao DB rồi xoá bản sao) | đỏ cả hai: "survives a race…" |
| S6 | Transaction chung (C1); khoá đếm in-flight; đếm theo owner | đỏ cả ba: "holds a scope to 20 unfinished runs, also under a race" |
| S6 | So dấu vân tay; băm sau khi mask; trả dấu vân tay ra ngoài | đỏ cả ba |
| S6 | Bundle admin (C6) | đỏ: "a key that became an administrator runs nothing" và "nor does it on any other path…" |
| S6 | Ghi `principal_agent_scope` | đỏ: "records the scope as owner…" |
| S6 | Worker ràng `ItemService` vào quyền của key | đỏ: "runs to the end under the key's own rights". Lần viết đầu test này **rỗng**: field mẫu tên `secret` nên bị mask theo tên; đã đổi tên field |
| S7 | Lọc owner của goal, của run; đổi sang lọc theo `assignee_agent` | đỏ cả bốn (có dòng nguỵ trang `ext:orchestra` không owner) |
| S7 | `getRun`: owner, `site_id` | đỏ: "answer exactly like ids that do not exist"; "stay out of reach of the same scope on another site" |
| S7 | Lọc owner trong truy vấn cursor của run, của goal | đỏ cả hai: "are absent from lists, filters and cursors" |
| S7 | Điều kiện owner trong `UPDATE` của cancel | đỏ: "checks the owner in the write itself" (đổi owner giữa lần đọc và lần ghi) |
| S7 | Hai quy tắc che: `principal_agent_scope`; tool ngoài Core đã duyệt (kể cả tên `toString`) | đỏ cả ba |
| S7 | Trả dòng thô cho key: run, danh sách, cancel, goal, approval | đỏ cả năm: "keeps bookkeeping about people and rights to administrators" |
| S7 | Coi scoped key là admin trong route cũ | đỏ: tám test |
| S8 | Thêm route chưa phân loại; allow-list khớp tiền tố; cancel nới sang `/retry` | đỏ cả ba, mỗi cái ba test |
| S8 | Bỏ `$` ở `GET /goals` | ma trận **xanh** (không có route GET đóng nào nằm dưới `/goals/`), nhưng `security-guards.wiring` đỏ: "lists agent routes only, each anchored at both ends" |
| S9 | Flag tắt; publishable; mẫu tên; dep vắng (C11) | đỏ cả bốn |
| S9 | Từ chối gắn role / policy admin (C7) | đỏ: "refuses administrator access, as a role and as a policy" |
| S9 | Đọc scope từ `metadata`; cho rotate đổi scope; bỏ scope khỏi audit | đỏ cả ba |
| S9 | Descriptor: bỏ `humanOnly` khỏi flag; schema check luôn đúng | đỏ cả hai |
| S7 | Trả lời của `updateItem` đã duyệt không lộ field ẩn (khôi phục sau `5e60edb6e`): đặt lại `item-service.ts` trước bản sửa | đỏ: "shows an approved core call to the key that asked for it" |
| S10 | Bỏ cổng `access()`; đọc với tư cách admin; quảng bá tool cho mọi người; bỏ qua flag | đỏ cả bốn |
| R2 | Skill không ghi audit khi tạo / rotate / thu hồi; hash lọt vào dòng audit; bỏ `agentScope` khỏi dòng audit | đỏ cả năm |

## Đo và số liệu

- **S8: 52 route (S9 thêm `GET /run-contract`; 8 mở, 44 đóng). Tại S8: 51 route trong `routes/agent.ts`** = 48 có trước + 3 route đọc mới; 7 mở, 44 đóng. (`GET /run-contract` vào ở S9 ⇒ 52, 8 mở.)
- **Tắt Flag cho một site có hiệu lực ngay ở request kế tiếp** với mọi tiến trình dùng chung cache: `PUT /release-flags/site`
  ghi xuyên cache (test "admits it on a listed route once…" tắt rồi gọi lại, không chờ). Tiến trình không dùng chung cache,
  hoặc khi lần ghi cache lỗi: tối đa 60 giây (`SITE_CACHE_TTL_SECONDS`). Con số 60 giây đọc từ code, không đo.

## Ghi chú tích hợp

- **Cho E01 (đã làm).** `modules/agent-runs/feature.descriptor.ts` theo hợp đồng slice 0; flag `agent-runs.scoped-credentials` có
  `humanOnly: true` (từ `f35507978`), nên API key không bật được và tổ chức không đặt mặc định được. Hệ quả: hai ca của
  `organization-defaults.db.integration.test.ts` xanh lại mà không phải sửa. Còn `human-only.test.ts` ("are the switches that loosen
  the agent approval gate") ghim nguyên danh sách flag `humanOnly`, nên **đỏ một ca** trên nhánh này; để điều phối cập nhật cùng lúc
  với các epic khác. E01 cần đăng ký descriptor trong `registry.ts` của catalog.
- **`dispatchFingerprint` ở chỗ khác.** Planner `decompose` trả các goal con do nó tạo (metadata riêng, không có dấu vân tay);
  `settle` chỉ trả trạng thái; không skill nào liệt kê dòng goal. Không cần bỏ thêm ở đâu.
- **Tắt flag không dừng run đã xếp hàng.** Worker resolve lại quyền của key (thu hồi key ⇒ run bị từ chối) nhưng không đọc flag.
  Docs nói rõ: muốn dừng thì cancel hoặc revoke. Muốn worker cũng đọc flag thì reviewer/điều phối quyết.
- **NATIVE_HOST_CONTRACT (DoD §2d):** không ảnh hưởng. Không đụng auth phiên, base URL, build Studio; SPA không gọi endpoint mới.

## Trả lời verdict S1–S9 (`review-verdict.md`)

- **R1.** Verdict đọc `7aa41dcea`; docs và bookkeeping nằm ở commit kế tiếp `2697ca787`. Đối chiếu từng mục: 9.5 trang feature en/vi
  (runbook 7 dòng, Multi-tenancy, Upgrade) và `hono-api-spec`, `data-model`, `security/route-guards`; 9.6 đã stamp, `detect` không báo
  cặp nào lệch; 9.7 Setup Impact 580; 9.8 backlog B320–B328, CHANGELOG kèm upgrade note; 9.9 và 9.10 ở mục "Ghi chú tích hợp";
  `apps/cms/openapi.yaml`.
- **R2.** `services/api-key-audit.ts` ghi một dòng cùng dạng cho REST và cho ba skill `createApiKey`, `rotateApiKey`, `revokeApiKey`
  (`via: 'agent'`), không có token hay hash. `AccessService` tự ghi, nên thiếu ngữ cảnh request cũng không mất dòng.
- **R3.** Runbook nói skill không giao token; một người lấy token bằng rotate qua REST.
- **N1** backlog B328. **N2, N3, N5** thành câu trong docs. **N4** đã kiểm: `decompose` trả goal con do planner tạo, không có dấu
  vân tay; `settle` chỉ trả trạng thái; `listChildren` chỉ được dùng bên trong planner để cộng ngân sách và trạng thái. Không còn gì để gỡ nên không có dòng backlog.
- **Rotate và scope** (điều phối hỏi thêm): rotate qua REST và qua skill đều giữ `agent_scope`; scoped key không rotate, thu hồi hay tạo
  được key nào qua cả hai đường. Có test.
- **S11–S13** không nằm trên nhánh này, theo quyết định của điều phối ("nothing beyond S10").

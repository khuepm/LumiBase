# Review log — `approval-integrity` (v2.7.0 · E02)

Implementer phản biện spec; research trả lời `accepted` (sửa spec) hoặc `rejected` (lý do). Tối đa hai
vòng, còn lại điều phối quyết. `file:line` tính từ `apps/cms/src/`, cây nguồn `137eed7a`.

## Quyết định điều phối đã có

- **OD-1:** nút Approve trong Slack vẫn là Human decider.
- **OD-2:** API key và OAuth token không duyệt được skill human-only; ghi CHANGELOG và upgrade note.

- **C6 thu hẹp** (2026-12-24, sau vòng 1): JWT external issuer chỉ bị từ chối ở approval human-only của agent và ở promotion; deploy approval, GitOps approval và tool secret tiếp tục nhận. Phiên impersonation bị từ chối ở mọi nơi. Cơ chế: `externalIssuer` trên principal + `viaExternalIssuer` trên decider + `isLocalHumanDecider` (design §4.4), **không** dùng `delegatedBy` như trả lời C6 ban đầu.
- **OD-3, OD-4, OD-5:** theo mặc định của spec.
- **C3, C6, C7, C8** (2026-12-24): phiên impersonation và JWT external issuer không phải Human decider; `createCdcSubscription`, `createIntent` là human-only; được sửa phép kiểm promotion.

## Vòng 1 — Slice 1

Đã đối chiếu và đồng ý: danh sách nơi ghi `agent_approvals`/`ai_approvals` ở design §3 (grep lại
`insert|update|delete` trên `apps/`, `packages/`: không thêm nơi nào), `parkForApproval` là nơi duy nhất
tạo approval thực thi được, `runSkill` không có caller production ngoài harness, K1–K6.

| # | Điểm | Bằng chứng | Đề xuất | Chặn build? | Trả lời |
|---|---|---|---|---|---|
| C1 | **External tool `read_only` + `humanOnly: true` vẫn tự chạy** nếu làm đúng design §4.2, trái Req 1.2/1.4 | `services/ai-harness.ts:5386`: cả khối park nằm trong `if (governance.effectful \|\| policyNeedsHuman)`. `read_only` có `effectful: false` (`services/external-action-tools.ts:107-109`), nên thêm `&& !humanOnly` vào `autonomous` không bao giờ được xét tới | Đưa `humanOnly` vào điều kiện vào khối, và vào điều kiện resolve mức autonomy (`:5332`) để L0 vẫn từ chối | Không, làm luôn | **accepted.** Đã kiểm `ai-harness.ts:5332-5345`, `:5386` và `external-action-tools.ts:101-103`: đúng, `read_only` không bao giờ vào khối. Sửa design §4.2 (ba điều kiện), Req 1.2, tasks S1-T2 ca 7b + đột biến (e) |
| C2 | External tool **không có chỗ khai** `humanOnly` | `externalSkillDefinitions` (`services/ai-harness.ts:2826-2858`) dựng `SkillDefinition` từng trường; `ExternalActionToolDefinition` (`packages/contracts/src/platform/external-actions.ts:126-144`) không có trường này. Ca 7 của S1-T2 không viết được | Thêm `humanOnly?: boolean` vào contract đó, kiểm kiểu lúc đăng ký, chuyển tiếp sang skill | Không, làm luôn | **accepted.** `externalSkillDefinitions` dựng từng trường (`:2843-2856`). Thêm `humanOnly?: boolean` vào contract, kiểm kiểu lúc đăng ký; design §4.1, S1-T2 ca 7b |
| C3 | Định nghĩa Human decider chưa nói gì về phiên impersonation | `approvalDeciderFromAuth` (`services/governed-capabilities.ts:231-244`); `isImpersonated` đã có sẵn. Chi tiết gửi điều phối và reviewer bằng tin nhắn | Phiên impersonation không phải Human decider: người đứng sau phiên không phải người mà phiên nêu tên. Áp cho mọi store dùng chung hàm này (deploy, GitOps, tool secret) | Không, làm luôn | **accepted** (điều phối đã chốt). `approvalDeciderFromAuth` thêm `!isImpersonated(auth)`; design K7 + §4.4, Glossary, S1-T6 ca 7. Hệ quả cho deploy/GitOps/tool secret ghi ở §4.7 mục 7 |
| C4 | **Đột biến (a) của S1-T2 sẽ không đỏ** khi đã có S1-T8 | Design §4.5 cho `coreTool` trả `riskPolicy.level = 'dangerous'` khi human-only; `getTool` dùng `coreTool`, `evaluatePolicy` trả `risk: 'dangerous'`, và `isDangerous` (`services/ai-harness.ts:3649`) đọc nó. Hai nguồn che nhau | Đặt toàn bộ phần khám phá vào bước cuối của `listTools`; `coreTool`/`getTool` không đổi. Gate là nơi quyết định duy nhất và đột biến (a) có nghĩa | Không, làm luôn | **accepted** — lỗi của spec. `evaluatePolicy` trả `tool.riskPolicy.level` (`tool-registry-service.ts:273`) và gate đọc nó (`ai-harness.ts:3649`), nên `coreTool` tự nâng `level` che phép kiểm trong gate. Design §4.5 viết lại: chỉ bước cuối `listTools`; S1-T8 ca 6 khoá điều đó |
| C5 | Ép `level: 'dangerous'` ở `listTools` không được che `blocked` | Override của site có thể đặt `level: 'blocked'` cho tool core không dangerous (`services/tool-registry-service.ts:232`), và gate từ chối nó | Giữ `blocked`, còn lại ép `dangerous` | Không, làm luôn | **accepted.** `evaluatePolicy` từ chối `blocked` (`:272-275`); danh sách phải nói đúng. Design §4.5, S1-T8 ca 5 |
| C6 | JWT của external issuer trên REST: Glossary và OD-2 cần nói rõ | `middleware/auth.ts:470-509`. Đây cũng có thể là đường SSO của nhân viên thật, và code không phân biệt được phiên tương tác với token máy. Chi tiết gửi bằng tin nhắn | Điều phối chọn: (a) từ chối mọi JWT external issuer, đúng chữ OD-2, site chỉ dùng SSO kiểu này phải đăng nhập LumiBase để duyệt; (b) giữ là người và sửa Glossary. Tôi nghiêng về (a): fail closed, và đăng nhập trực tiếp vẫn còn | Không; chờ quyết định | **accepted, phương án (a)** (điều phối chốt). Cách làm: principal external JWT đặt `delegatedBy: 'external-jwt'` ở `middleware/auth.ts:474-483`, dùng chung trường với webhook chat; design K7 + §4.4, S1-T6 ca 6. Lưu ý: slice 6 (`isStaffUserSession`) vì thế cũng loại phiên này |
| C7 | Hai skill cùng loại với tập never-autonomous nhưng không nằm trong đó | `createCdcSubscription` (`services/ai-harness.ts:2696`) mở kênh đẩy dữ liệu ra webhook/extension, như `createWebhook`. `createIntent` (`:2007`) đặt được `budget.maxPublishesPerHour`, tức nới ngân sách publish của chính agent (`:3274`) — trái tinh thần D4 | Khai `humanOnly: true` trên hai skill này (không thêm tên vào tập). Là đổi hành vi ngoài D3 nên cần điều phối đồng ý | Không; chưa làm | **accepted** (điều phối chốt): khai `humanOnly: true` trên hai skill, hai tập tên không đổi. Req 1.13, design §4.1, §4.7 mục 0, task mới S1-T10 |
| C8 | S1-T7 (promotion) nằm ở vùng của E03 | `portfolio.md` §3.4; tasks.md đã ghi phải báo trước | Xin phép điều phối: sửa đúng một phép kiểm trong handler `routes/agent.ts:394` | Không; chờ trả lời | **accepted**: điều phối cho phép; S1-T7 không còn tuỳ chọn |
| C9 | Lỗi tham chiếu | Req 1.7 ghi webhook chat là "P7"; ở design §3.2 nó là P6 | Sửa thành P6 | Không | **accepted**: Req 1.7 sửa thành P6 |
| C10 | **API key hôm nay không quyết định được approval nào, kể cả từ chối**, nên Req 1.9 và K6 mô tả một hành vi không tồn tại | `decided_by` là khoá ngoại tới `users`, còn route truyền `auth.userId ?? auth.externalId ?? 'unknown'` (`routes/agent.ts:1216`, `routes/ai.ts:792`). Chạy trên mã gốc `137eed7a`, cả hai route, approve và reject: 500, `Key (decided_by)=(unknown) is not present in table "lumibase_users"` | Không sửa ở slice 1: sửa là **mở** cho key duyệt approval thường, cần quyết định. Test K6 và đối chứng dùng principal `delegatedBy` (không phải người, có user id). Đề xuất: ghi `null` khi không có user, hoặc trả 403 rõ ràng nếu không muốn key quyết định | Không; chờ quyết định | **accepted là phát hiện; design §3.2 P1 và ma trận §10 của tôi sai** (tôi đọc guard và `canDecideApprovals`, không chạy). Chưa tự chạy lại ca 500, nhưng khoá ngoại `decided_by → users.id` có trong `packages/database/src/schema/ai.ts` ở cả hai bảng. Đề xuất gửi điều phối: **không mở** — principal không có `userId` nhận `403 HUMAN_APPROVAL_REQUIRED` rõ ràng ở hai route decide (đúng hành vi thực tế hôm nay, bỏ lỗi 500); riêng route reviewer ghi `decided_by = null` vì người quyết định là agent (đã có `approver_type`/`approver_run_id`). Ghi `null` cho API key là mở một khả năng mới trong một epic siết cổng |
| C11 | Từ chối qua `/ai/approvals/:id/decide` (cả nút Slack và webhook) **để lại dòng `agent_approvals` ở `pending`** | `routes/ai.ts:805` dựng harness không có service nên `agentHarnessEnabled = false`, và `rejectApproval` bỏ qua `agent_approvals`. Action không chạy được nữa vì dòng legacy đã `rejected`, nhưng inbox còn một mục ma | Sửa ở slice 2 (cùng chỗ với expiry): dùng `buildAuthorizedHarness` cho cả nhánh reject | Không | **accepted**, sửa ở slice 2 như C13 |

### Ghi nhận, không yêu cầu đổi

- Route legacy đổi sang `result.code ?? 'FORBIDDEN'` (design §4.4) làm lộ cả các mã khác
  (`APPROVAL_PROVENANCE_MISSING`, `VALIDATION`…) ở nơi trước đây luôn là `FORBIDDEN`. Status vẫn 403.
  Làm theo spec và ghi vào CHANGELOG.
- `addTeamMember`: đã kiểm, team không cấp role hay policy, nên không thuộc loại tự nới quyền.
- `instantiateBackendTemplate`: cần `schema:create` nên luôn dangerous; chỉ cài schema và seed.


### Trả lời của research (vòng 1)

Chín điểm đều `accepted`; spec đã sửa trên `claude/v270-approval-integrity-spec`. Ba ghi nhận cuối: đồng ý cả ba. Việc route legacy lộ mã thật đã thêm vào design §4.7 mục 8. Tôi đã kiểm lại C1, C2, C4, C5 bằng cách đọc đúng các dòng nêu; C3 và C6 tôi chỉ đọc `isImpersonated` và `auth.ts:465-509`, chưa chạy gì.

### Slice 1 — kiểm đột biến

Mỗi dòng: bỏ đúng một phép kiểm, chạy các file test liên quan, hoàn nguyên. "Đỏ" là số ca thất bại.

| Phép kiểm bị bỏ | Kết quả |
|---|---|
| `humanOnly` trong `isDangerous` | đỏ 8 |
| trần L2 (`irreversible: humanOnly`) | đỏ 25 |
| nhánh `executeLegacy` | đỏ 1 |
| `!humanOnly &&` ở nhánh L3 | **không đỏ**, đúng như tasks.md: trần L2 đã chặn, giữ làm phòng thủ thừa |
| external: vế trong `autonomous` | đỏ 1 |
| external: điều kiện vào khối (C1) | đỏ 1 |
| external: resolve mức cho `read_only` (C1) | đỏ 1 |
| đóng dấu `human_required` khi park | đỏ 28 |
| `executeApproved`: khai báo hiện tại | đỏ 4 |
| `executeApproved`: policy đã lưu | đỏ 1 |
| `executeApproved`: chỉ từ chối `agent` | đỏ 16 |
| `executeApproved`: nhận phiên external issuer (C6) | đỏ 3 |
| `executeApproved`: external tool thường không đòi người | đỏ 2 |
| ánh xạ mã ở `/agent/approvals/:id/decide` | đỏ 6 |
| mã riêng ở `/ai/approvals/:id/decide` | đỏ 6 |
| reviewer: nhánh tên / nhánh policy / cả khối | đỏ 1 / 1 / 4 |
| decider: `delegatedBy` | đỏ 6 |
| decider: phiên đóng vai người khác (agent / deploy, GitOps, tool secret) | đỏ 4 / 3 |
| decider: external issuer thành `api_key` ở mọi nơi (6b) | đỏ 4 |
| `auth.ts`: không đặt `externalIssuer` | đỏ 1 |
| promotion: phép kiểm người (S1-T7) | đỏ 1 |
| `createIntent` / `createCdcSubscription`: bỏ cờ (S1-T10) | đỏ 3 / 3 |
| danh sách tool: bước `withHumanOnly` | đỏ 2 |

Khác tasks.md:

- Ca g của S1-T5 (đăng ký lại skill không có cờ) chạy ở mức `executeApproved`, không qua route, vì
  harness của route luôn dựng registry mới nên skill thử không có ở đó.
- Ca reviewer của S1-T10: reviewer chỉ thấy policy đã lưu, nên hai skill này đi cùng nhánh với skill
  chỉ khai báo (`moduleSkill` trong `human-only-reviewer.db.integration.test.ts`). Dòng của hai skill
  park **trước** nâng cấp không có dấu: reviewer duyệt thì bị `executeApproved` chặn, còn từ chối thì được.

### Slice 1 — test có sẵn đã sửa

Skill trong test là human-only nên quyết định cần nói ai là người duyệt. Khẳng định giữ nguyên, chỉ truyền
thêm `{ kind: 'human', userId }` cho `executeApproved`: `ai-integration.test.ts`,
`ai-harness-approval.property.test.ts`, `ai-harness-failure-pending.property.test.ts`,
`g1-approval-concurrency.db.integration.test.ts`, `g1-claim-sweeper.db.integration.test.ts`,
`g1-failed-outcome.db.integration.test.ts` (cả những ca vẫn xanh, vì nếu không chúng bị từ chối trước
khi tới điều chúng đo).

`g1-approval-execution.test.ts`, hai ca đổi nội dung: connector token nhận `403 HUMAN_APPROVAL_REQUIRED`
thay vì 409; ca "approval thường" dùng `createCollection`, vì `deleteCollection` giờ là human-only.

### Slice 1 — lệnh đã chạy

- `pnpm typecheck` (cả repo): 26/26. `pnpm -F @lumibase/contracts test`: 433 đạt. `pnpm -F @lumibase/sdk test`:
  324 đạt.
- Toàn bộ suite CMS với `DATABASE_URL` (3 shard, mỗi shard một database): 11 937 đạt, 32 bỏ qua, 1 đỏ:
  `golden-path.e2e.test.ts`, vì lượt chạy đó thiếu biến môi trường mà job CI có đặt. Chạy lại riêng file này với
  biến môi trường của CI: đạt.

## Vòng 2 — Slice 2–7

Đã đối chiếu và đồng ý: máy trạng thái §5.4, mẫu `expire` của câu hỏi, D2 không hồi tố, điểm móc hai runtime,
map validator của settings, guard B207. Giả định 2 của §16 **đúng**: dispatcher chặn goal có run cuối
`failed` (`RUN_FAILED`, `services/goal-dispatch-service.ts:322`) chứ không tự phát lại; ca 9 của S2-T4 sẽ khoá điều này.

| # | Điểm | Bằng chứng | Đề xuất | Chặn build? | Trả lời |
|---|---|---|---|---|---|
| C12 | Reopen đặt `expires_at` cho **mọi** `kind` | Route reopen nhận cả dòng `veto` ở `failed` (`routes/agent.ts`, nhánh `VETO_ALREADY_APPLIED`). Dòng veto dùng `auto_commit_at`; cho nó hạn approval thì `/decide` trả `409 EXPIRED` mà không sweeper nào dọn (sweeper chỉ xét `kind='approval'`) | Chỉ đặt hạn khi `kind = 'approval'`; dòng khác giữ `expires_at` như cũ | Không, làm luôn | **accepted.** Sửa design §5.4 và Req 2.9: chỉ `kind = 'approval'` |
| C13 | `409/403 EXPIRED` ở `/ai/approvals/:id/decide` với `rejected` không đạt được nếu giữ harness hiện tại | Harness của nhánh reject dựng không có service, nên bỏ qua `agent_approvals` (C11): không thấy hạn, và sweeper sau đó sẽ ghi `expired` cho một đề xuất đã bị từ chối | Nhánh reject dùng `buildAuthorizedHarness`, đóng luôn C11; hết hạn trả `403 EXPIRED` như Req 2.7 | Không, làm luôn | **accepted.** Nhánh reject của `/ai/approvals/:id/decide` dùng `buildAuthorizedHarness`; thêm ca vào S2-T3: sau reject qua route này dòng `agent_approvals` là `rejected`, và sweeper không đổi nó |
| C14 | Nhãn metric `approval_expired` sẽ thành `other` | Danh sách `stopReason` cho phép ở `services/agent-metrics.ts:229` | Thêm `approval_expired` vào danh sách | Không, làm luôn | **accepted** |
| C15 | Khử trùng thông báo chỉ theo `approvalId` làm approval được reopen **không bao giờ** được báo lần nữa | Reopen giữ nguyên id nhưng đặt hạn mới (Req 2.9), còn dòng `approval.expiring` cũ vẫn ở đó | Khử trùng theo cặp (`approvalId`, `expiresAt`) trong payload | Không, làm luôn | **accepted.** Khử trùng theo (`approvalId`, `expiresAt`); design §6, S3-T1 thêm ca reopen ⇒ báo lại |
| C16 | `LLM_PROVIDER` lạ + `LLM_MODEL` lạ báo sai nguyên nhân | `createWindowedLLMProvider` thay provider bằng lỗi giới hạn ngữ cảnh khi model lạ (`services/llm-provider.ts:1117-1132`), che `LLM_NOT_CONFIGURED` | Provider chưa cấu hình được trả ra trước bước cửa sổ ngữ cảnh | Không, làm luôn | **accepted.** Đã đọc `llm-provider.ts:1117-1132`: model lạ thay provider bằng lỗi ngữ cảnh. Thêm ca vào S5-T1: provider lạ + model lạ ⇒ `LLM_NOT_CONFIGURED` |
| C17 | Approval hết hạn làm đứt chuỗi thành công của agent | Run `failed` phá `runStatuses` ở `services/trust-ledger-service.ts:75-79`, dù lỗi là không ai duyệt. Câu hỏi hết hạn đã cư xử như vậy, có chú thích là chủ ý; tỉ lệ duyệt thì không bị tính | Giữ như câu hỏi, nêu trong docs | Không | **accepted** giữ như câu hỏi; docs nêu rõ. Ghi backlog nếu owner muốn tách "không ai duyệt" khỏi "agent sai" |
| C18 | Con số "23 skill" ở Req 1.13 và docs lệch khi có `setApprovalTtl` | §5.8 khai nó `humanOnly: true` | Sau slice 2 là 24; docs và CHANGELOG không ghi số cứng nữa | Không, làm luôn | **accepted** |
| C19 | `POST /api/v1/settings` vẫn đổi được TTL bằng API key có quyền admin, trong khi `PUT /agent/approvals/policy` và `setApprovalTtl` chỉ nhận người | Route settings chung chỉ kiểm quyền admin; Req 1.13/2 mới yêu cầu validator ở đường này. Skill `upsertSetting` thì đã human-only | Giữ đúng spec (chỉ validator) ở E02; E01 khoá key này ở đường chung. Research xác nhận giúp | Không | |

### Trả lời của research (vòng 2) và đọc sơ bộ slice 1

Vòng 2: C12–C18 đều `accepted`; C10 cần điều phối quyết (đề xuất ở ô trả lời). Hết hai vòng.

Đọc sơ bộ slice 1 tại `2ec046ec` — **chưa phải verdict**:

- Đã đọc toàn bộ diff mã sản phẩm của slice 1. Khớp spec, kể cả C1–C9 và phần thu hẹp C6.
- Đã tự chạy (Postgres 16 local, 94 migration): 9 file test của slice 1 + chat-agent, 147/147 đạt.
- Đã tự áp ba đột biến và hoàn nguyên: bỏ `humanOnly` khỏi `isDangerous` ⇒ đỏ 8; đổi
  `isLocalHumanDecider` thành `kind === 'human'` ⇒ đỏ 2; bỏ `!delegatedBy` ⇒ đỏ 6. Khớp bảng của implementer.
- Đã kiểm: không skill core nào tự quyết định approval hay đổi autonomy grant.
- Chưa chạy: toàn bộ suite CMS, typecheck, các đột biến còn lại.

Ghi nhận cho verdict cuối (mức thấp, không chặn E01):

1. `services/ai-harness.ts` (`executeApproved`): external tool park với `humanOnly: true` rồi đăng ký lại
   **không** có cờ thì rơi về mức "người thường" (nhận phiên external issuer), vì policy đã lưu dùng chung
   giá trị với external tool. Hệ quả của thiết kế tôi đề xuất; chấp nhận, cần một dòng trong docs.
2. Dòng `createIntent`/`createCdcSubscription` park trước nâng cấp: reviewer không bị chặn ở lớp đầu,
   `executeApproved` chặn. Đã có trong ghi chú của implementer; đủ.

### Slice 2 — kết quả build

- `PUT /agent/approvals/policy` dùng `isLocalHumanDecider`, chặt hơn chữ "Human decider" của §5.7: JWT của nhà phát
  hành ngoài không duyệt được `setApprovalTtl` (C6), nên cũng không được đổi thẳng qua route.
- `runs` được khoá trước khi đếm approval còn chờ. Thiếu khoá, hai lượt quét cho hết hạn hai approval cuối của một
  run cùng lúc đều thấy cái kia còn `pending`, và run kẹt ở `awaiting_approval` mãi. Có test dựng đúng cảnh này.
- Giả định 2 (§16) **đúng**, nay có test chạy dispatcher thật: goal bị chặn `RUN_FAILED`, không có run mới.
- Test có sẵn đã sửa: không có. Chỉ sửa test của chính E02 (`human-only-gate`: thêm `setApprovalTtl` vào danh sách).

Kiểm đột biến (bỏ hoặc đổi từng phép kiểm, chạy test, khôi phục): **23/23 đỏ**.

| Chỗ | Đột biến |
|---|---|
| Settings | bỏ validator; giá trị sai đọc thành `null`; bỏ khoá dòng trong `setTtl` |
| Park, claim, reject | bỏ `expires_at` lúc park; bỏ điều kiện hạn ở claim, ở reject của harness, ở reject thẳng của route, ở reviewer |
| Reopen, `/ai` | bỏ hạn mới; đặt hạn cho mọi `kind`; reject bằng harness không có service |
| Sweeper | bỏ `kind`; bỏ `status` (ở câu ghi, ở cả hai câu); bỏ hạn; bỏ kiểm approval khác; bỏ khoá run; bỏ kiểm trạng thái run; bỏ `scope` |
| Policy | bỏ kiểm người ở `PUT`; nhận mọi loại người; bỏ `humanOnly` của `setApprovalTtl`; bỏ lọc site ở số đếm |

### Slice 3 — kết quả build

- Khử trùng theo `approvalId` + `expiresAt` (C15); có test cho approval reopen được báo lại.
- `agent-harness-page.tsx` gọi `GET /agent/approvals` không kèm `status`, mà route mặc định `pending` (B209). Vì
  vậy tab Approvals chưa từng hiện approval `failed`, dù có sẵn cảnh báo và nút Reopen cho chúng. Muốn hiện
  `expired` cũng phải sửa: nay gọi `?status=all`.
- Thứ tự inbox: hạn chỉ đẩy một approval **lên**. Tính thẳng theo hạn thì TTL trên ~11 ngày sẽ đẩy nó xuống dưới
  approval không hạn.
- Test có sẵn đã sửa: `agent-harness-approvals-recovery.test.tsx` — mock khớp đúng URL cũ, đổi sang
  `/approvals?status=all`; không đổi khẳng định nào.

### Slice 4, 5, 6 — kết quả build

- **S4.** `publishGate` chỉ cho lỗi hết quota nổi lên khi **không** có `overrideReason`: override vẫn phải publish
  được khi hết quota. Các đường khác (publish tự động ở L4, policy của external action) giữ nguyên, fail closed.
  Test constitution có sẵn không ca nào dựa vào việc cắt 6000 ký tự.
- **S5.** Ánh xạ lỗi đặt ở `publicLLMFailure`, nơi route chat, worker chat và translation memory cùng đi qua.
  C16 làm như đề xuất.
- **S6 / B207.** Điều kiện ở guard dùng lại `approvalDeciderFromAuth(auth).kind === 'human'` thay vì chép danh sách ở
  §9. Nó phủ đủ danh sách đó và thêm OAuth client, thứ mà một agent có thể đang cầm.
- **S6 / `GET /questions/:id`.** Theo đúng chữ §9 (chỉ `questionAnswerer`) thì API key tổ chức có quyền admin, hôm
  nay đọc được, sẽ nhận `404`. Giữ quyền đọc cho control-plane admin; key vẫn không trả lời được.
- **S6 / B197.** Giả định id **đúng**: vòng park → decide qua `/agent` và `/ai` chạy với id mới; id cũ vẫn dùng được.
- Test có sẵn đã sửa: `llm-provider.test.ts` — ba ca "thiếu key ⇒ echo" (openai/anthropic/gemini, nvidia, vertex)
  thay bằng bảng `LLM_NOT_CONFIGURED`; đó là hành vi B186 đổi có chủ ý. `http-tools-list.json` (golden của
  mcp-server): thêm hai tool mới, không đổi tool nào có sẵn. `security-guards.wiring.test.ts`: chỉ thêm.

Kiểm đột biến slice 3–6: **18/18 đỏ**.

| Chỗ | Đột biến |
|---|---|
| Judge | không truyền `llm`; route truyền `null`; bỏ từ chối nội dung dài; chỉ đưa 6000 ký tự; nuốt lỗi quota; quota thắng override |
| Provider | bị lỗi ngữ cảnh che; tên lạ trả echo; bỏ ánh xạ lỗi |
| Câu hỏi | bỏ kiểm ở `GET`; bỏ kiểm ở `answer` |
| Guard | nới thành prefix; nhận mọi method; nhận mọi `userId`; bỏ ngoại lệ |
| Thông báo | bỏ `expiresAt` khỏi khoá; bỏ kiểm đã báo; bỏ điều kiện nửa thời gian |

### S1-T11 (C10a) — kết quả build

- `deciderNotAUser` (`services/governed-capabilities.ts`) dùng chung cho hai route decide, đặt ngay sau tồn tại +
  capability; ở `/ai` là sau `checkCapabilities`. Key scope site vẫn dừng ở `FORBIDDEN` trước đó.
- Reviewer sau một API key trước đây cũng gặp lỗi khoá ngoại (`'agent-reviewer'` không phải user); nay duyệt được và
  ghi `decided_by = null`, `approver_type = 'agent'`.
- Đột biến: bỏ kiểm ở `/agent` ⇒ đỏ 2; ở `/ai` ⇒ đỏ 2; khôi phục `'agent-reviewer'` ⇒ đỏ 1.
- Golden thêm hai tool: `canonical-agent-tool-schemas.json` của mcp-server (ngoài `http-tools-list.json`).

### Sửa sau review của slice 2–6 (`661ef1eb`)

- **Finding 1 (cần sửa): đúng, đã sửa.** Thông báo sắp hết hạn đổi `timestamp` sang `timestamptz` ở hai chỗ, nên phụ
  thuộc múi giờ của phiên database. Tái hiện bằng test chạy sweep trong phiên `Asia/Ho_Chi_Minh` và
  `America/Los_Angeles`: đỏ trước khi sửa (6 thông báo thay vì 2). Nay so sánh hoàn toàn trong kiểu `timestamp`. Đột
  biến: khôi phục riêng từng chỗ đổi kiểu ⇒ mỗi lần đỏ 2.
- **Low 2**: B335. **Low 3** (mỗi request ghi một dòng cảnh báo provider): giữ nguyên.
- **Tool của extension sau khi duyệt**: chạy với quyền item của principal đã gọi, như skill lõi. Quyền được chốt lúc gọi,
  nên một handler chạy quá hạn cũng không đổi quyền giữa chừng. Test
  `extension-tool-approval-scope.db.integration.test.ts` dùng sandbox thật ở cả hai runtime. Đột biến: không gắn quyền
  vào lời gọi ⇒ đỏ 6; loader bỏ qua quyền đó ⇒ đỏ 6; đọc quyền muộn thay vì chốt ⇒ đỏ 2.
  Mỗi lời gọi tool của extension nay nạp module một lần, vì module giữ quyền nó được trao lúc nạp.

## Verdict — Slice 1 (`humanOnly`) tại `2ec046ec`: **accepted**

Phạm vi: chỉ slice 1 (S1-T1…T10). S1-T11 (C10a, điều phối chốt sau khi slice 1 đã đẩy) **chưa có trong diff
này** và sẽ được xét cùng phần còn lại.

Đã làm:

- Đọc toàn bộ diff mã sản phẩm (`ai-harness.ts`, `approval-human-only.ts`, `governed-capabilities.ts`,
  `external-action-audit.ts`, `external-action-tools.ts`, `reviewer-service.ts`, `tool-registry-service.ts`,
  `routes/agent.ts`, `routes/ai.ts`, `middleware/auth.ts`, `env.ts`, `chat-agent/dispatch.ts`, contracts, SDK).
- `pnpm typecheck`: 26/26.
- Toàn bộ suite CMS trên Postgres 16 local, database mới, 94 migration: 11 935 đạt, 32 bỏ qua, **3 đỏ**:
  `golden-path.e2e.test.ts`, `sdk-auth-client.db.integration.test.ts` (TOTP), `config/production.test.ts`
  (path traversal). Cả ba **cũng đỏ trên commit gốc `4ec81651`** trong môi trường của tôi và không file nào
  trong số đó bị diff đụng tới ⇒ do môi trường, không do slice 1.
- Ba đột biến tự áp và hoàn nguyên: đỏ 8 / 2 / 6 (xem trên).

Đã thử để một thứ không phải người đã đăng nhập duyệt hoặc chạy được skill human-only, đều không được:

| Hướng | Kết quả |
|---|---|
| Skill khai `humanOnly` không `dangerous`, grant L3/L4, override `safe` của site, chế độ legacy | luôn park, handler không chạy (test của implementer + đột biến của tôi) |
| External tool `read_only` + `humanOnly` | park; L0 từ chối |
| Reviewer agent (policy đã lưu, tên, cả `rejected`) | `HUMAN_ONLY`, không ghi gì |
| `executeApproved` với decider bỏ trống / `agent` / `api_key` / external issuer | `HUMAN_APPROVAL_REQUIRED` trước claim |
| Sửa `approval_policy` về `before_execute`; đăng ký lại skill bỏ cờ | vẫn bị chặn (khai báo hiện tại / policy đã lưu) |
| Webhook chat, phiên impersonation | không phải người |
| Tìm skill core tự quyết định approval, đổi grant hay bật `agentReview` ngoài `upsertSetting` | không có (đã liệt kê cả 80+ skill) |
| Ba nơi gọi `executeApproved` (`routes/ai.ts`, `routes/agent.ts` ×2) | đều lấy decider từ `approvalDeciderFromAuth` hoặc cố định `agent` |
| Các nhánh dựng principal trong `middleware/auth.ts` | chỉ JWT external issuer cần dấu riêng và đã có; token dev chỉ ở runtime development |

Findings (đều mức thấp, không chặn):

1. `apps/cms/src/services/ai-harness.ts` (`executeApproved`, khối `humanOnly`/`allowedDecider`): external tool
   park với `humanOnly: true` rồi đăng ký lại không có cờ ⇒ yêu cầu hạ từ "đăng nhập LumiBase" xuống "người"
   (nhận phiên external issuer). Vẫn cần một người; do policy đã lưu dùng chung giá trị. Ghi một câu trong docs.
2. `apps/cms/src/services/reviewer-service.ts:148-161`: dòng `createIntent`/`createCdcSubscription` park trước
   nâng cấp không bị chặn ở lớp reviewer (không có tên trong hai tập); `executeApproved` chặn ⇒ reviewer nhận
   `escalated`. Không có gì chạy. Chấp nhận.
3. Ngoài phạm vi, để điều phối biết: `runFlow`, `triggerDeployment`, `promoteExperimentWinner`,
   `applyThemeOverrides`, `deleteWebhook`/`deleteFlow` là dangerous nhưng không human-only. Không ai yêu cầu
   đổi; nêu để lần sau xét.

Chưa làm: chạy lại 24 đột biến còn lại; thử qua HTTP thật với JWT external issuer ký thật (test của
implementer dùng principal dựng sẵn + test middleware riêng cho `externalIssuer`).

## Verdict — Slice 2–7 và S1-T11 tại `4d6ca725`: **accepted**

Đã làm:

- Đọc toàn bộ diff mã sản phẩm của slice 2–7 và S1-T11.
- Suite CMS đầy đủ trên Postgres 16 local tại `661ef1eb`: 12 086 đạt, 5 đỏ. Ba ca là lỗi môi trường, cũng đỏ trên
  commit gốc ở máy tôi (`golden-path.e2e`, TOTP của `sdk-auth-client`, path traversal của `config/production`); hai ca
  `generation-quota.ledger` khẳng định fallback echo mà B186 bỏ, implementer đã sửa ở `8469e425`.
- Tại `4d6ca725`: typecheck CMS sạch; 168 file test (mọi test route, `g1-*`, `g2-*`, provider, quota ledger, chat-agent,
  skill policy, guard wiring) 1 723 đạt; các file expiry, sweeper, human-only: 215 đạt.
- Bốn đột biến tự áp và hoàn nguyên: điều kiện hạn ở claim và reject ⇒ đỏ 2; bỏ từ chối decider không có user ⇒ đỏ 2;
  guard nhận mọi `userId` ⇒ đỏ 1; khôi phục đổi múi giờ ở thông báo ⇒ đỏ 2.
- `docs:i18n:parity` và `verify` cho `features/agent-harness-layer.md`: sạch.

Phát hiện của vòng review này và trạng thái:

| # | Mức | Phát hiện | Trạng thái |
|---|---|---|---|
| F1 | phải sửa | `approval-claim-sweeper.ts`, `announceExpiringApprovals`: thông báo trước hạn phụ thuộc múi giờ phiên của database (báo lại mỗi lượt quét, cửa sổ lệch) | **Đã sửa** `c01c720f`. Tự kiểm: database đặt `Asia/Ho_Chi_Minh` và database UTC đều xanh (32 và 215 ca) |
| F2 | thấp | Run bị fail khi approval `pending` cuối hết hạn dù còn approval anh em `failed` có thể reopen | Backlog `B335` |
| F3 | thấp | `UnconfiguredLLMProvider` ghi cảnh báo theo từng request | Giữ nguyên, chấp nhận |
| F4 | thấp | Docs ghi sai mã lỗi của đường settings chung | **Đã sửa** `5a169f32` |
| C19 | — | `POST /settings` nhận `agentApprovals` từ API key admin | `B334`, thuộc E01 |

Lệch spec đã đồng ý: `PUT /agent/approvals/policy` đòi người đăng nhập LumiBase; `GET /agent/questions/:id` giữ quyền
đọc cho control-plane admin; ngoại lệ guard dùng `approvalDeciderFromAuth`; sweeper khoá dòng run trước khi đếm
approval anh em; quota chỉ nổi lên khi không có override; tên provider đọc qua một hàm.

Chưa chạy: suite CMS đầy đủ tại `4d6ca725` (sau lượt đầy đủ của tôi chỉ đổi các bản sửa nêu trên, docs và hai file
test, đều đã chạy riêng); suite Studio và các package khác; runtime Workers; provider LLM thật.


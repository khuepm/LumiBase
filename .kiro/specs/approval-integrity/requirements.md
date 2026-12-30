# Requirements Document — `approval-integrity` (v2.7.0 · E02)

> Status: **Đã build đủ Slice 1–7 trên `claude/v270-approval-integrity`; reviewer đã `accepted`** (`review-log.md`).
> Nguồn: `.kiro/specs/v2.7.0-portfolio/portfolio.md` §E02, §3.4, §4 · `decisions.md` D2, D3 ·
> `agent-operability-contract.md`. Cây nguồn khảo sát: `main` tại `0185dc0b` (v2.6.0).
> Backlog đóng: B171, B183, B186, B197, B207. Số đặt chỗ: migration `0097` (**không dùng**, xem
> design §9), Setup Impact `590–599`, backlog `B330–B339`.

## Introduction

"Cần duyệt" hiện có hai lỗ: (1) với `contentOs.agentReview` bật, một agent reviewer — và bất kỳ
API key nào có `approvals:decide` — duyệt được cả những skill tự nới quyền của hệ thống
(`createApiKey`, `upsertSetting`, `createRole`…); (2) approval trên đường governed không bao giờ
hết hạn. Epic này làm cho "cần duyệt" luôn có hạn, và với thao tác tự nới quyền hoặc không đảo
ngược được thì luôn nghĩa là "cần một **người** đã đăng nhập".

Slice 1 (`humanOnly`) là hợp đồng mà E01 `feature-lifecycle` chờ: nó đứng một mình, merge trước,
không phụ thuộc slice nào khác.

## Glossary

- **Approval**: dòng `lumibase_agent_approvals` với `kind = 'approval'` (đường governed), nối 1-1
  với dòng `lumibase_ai_approvals` qua `legacy_approval_id`. `question`, `veto`, `promotion` là
  `kind` khác trên cùng bảng và có vòng đời riêng.
- **Human-only skill**: skill có `humanOnly: true` trong `SkillDefinition`, **hoặc** có tên trong
  `NEVER_AUTONOMOUS_SKILLS` ∪ `IRREVERSIBLE_SKILLS`.
- **Human decider**: `approvalDeciderFromAuth(auth).kind === 'human'` — phiên của một staff
  user. Không phải: API key (mọi scope), OAuth access token, phiên impersonation (token có claim
  `act`), principal do hệ thống khác khai hộ (`delegatedBy`, ví dụ webhook chat), phiên frontend,
  anonymous, agent reviewer (`apps/cms/src/services/governed-capabilities.ts:231-244`).
- **Local human decider**: Human decider **tự đăng nhập vào LumiBase**, tức không đến từ JWT của
  external issuer (code không phân biệt được SSO tương tác với token máy do issuer đó cấp). Chỉ
  hai cổng đòi mức này: duyệt Approval human-only và quyết định promotion. Deploy approval,
  GitOps approval và tool secret tiếp tục nhận Human decider thường (điều phối chốt, review-log
  C3, C6 và lần thu hẹp sau đó).
- **Decision path**: bất kỳ đoạn code nào chuyển một Approval ra khỏi `pending`, hoặc chạy
  action đã lưu của nó. Danh sách đầy đủ ở design §3.
- **TTL**: thời hạn của Approval mới, tính từ lúc park.

## Requirements

### Requirement 1 — Hợp đồng `humanOnly` (slice 1, merge trước)

**User Story:** Là owner của site, tôi muốn những thao tác nới quyền của chính hệ thống chỉ được
một người đã đăng nhập duyệt, để một agent — kể cả agent reviewer hay một API key quản trị —
không bao giờ tự mở cổng cho agent.

#### Acceptance Criteria

1. `SkillDefinition` SHALL có trường tuỳ chọn `humanOnly?: boolean`. Một module khai
   `humanOnly: true` cho skill của mình mà không sửa gì khác trong harness.
2. THE hệ thống SHALL coi là human-only mọi skill thoả **một** trong: `humanOnly === true`; tên
   thuộc `NEVER_AUTONOMOUS_SKILLS`; tên thuộc `IRREVERSIBLE_SKILLS`. `humanOnly: false` khai
   tường minh SHALL NOT gỡ được một skill khỏi hai tập tên: tập thắng. External-action tool giữ
   nguyên hành vi hiện có (approval của nó chỉ người duyệt; có tự chạy hay không do khai báo
   `external` của nó quyết định); một external tool khai thêm `humanOnly: true` (trường mới trên
   `ExternalActionToolDefinition`) thì SHALL NOT bao giờ tự chạy, ở mọi mức autonomy và với mọi
   `reversibility` kể cả `read_only`, và ở L0 vẫn bị từ chối.
3. Phép phân loại SHALL là một hàm thuần duy nhất (`isHumanOnlySkill`) mà harness, reviewer,
   tool registry và test cùng gọi; không nơi nào tự viết lại điều kiện.
4. WHEN một human-only skill được gọi qua đường governed THEN nó SHALL được xử lý như skill
   dangerous bất kể `riskPolicy` override của site hay capability của nó, và mức autonomy hiệu
   lực SHALL bị chặn trần ở L2: không bao giờ stage vào veto window (L3), không bao giờ chạy
   autopilot (L4), kể cả khi site có grant L4 cho capability đó và intent cho phép. Ở L0 nó bị
   từ chối `AUTONOMY_SHADOW` như hiện nay. Ở chế độ legacy của harness (không có run/audit) nó
   SHALL NOT chạy trực tiếp.
5. WHEN human-only skill được park THEN dòng `agent_approvals` SHALL có
   `approval_policy = 'human_required'`, ghi trong cùng transaction với việc park.
6. WHEN một Approval được **duyệt** (`approved`) THEN action đã lưu SHALL chỉ chạy nếu decider là
   Local human decider, khi **một** trong hai điều sau đúng: khai báo hiện tại của skill là human-only,
   hoặc `approval_policy` đã lưu là `human_required`. Kiểm ở cả hai nguồn để sửa dòng DB hay đăng
   ký lại skill với khai báo nhẹ hơn đều không tắt được yêu cầu. Hệ quả có chủ ý: approval
   `pending` có từ trước khi nâng cấp của một skill human-only cũng chỉ người duyệt được.
7. Decider không phải người SHALL nhận, trước khi có bất kỳ ghi nào vào approval, run hay tool
   call:
   - agent reviewer (`POST /api/v1/agent/approvals/:id/agent-decide`): `403 HUMAN_ONLY`;
   - API key, OAuth token, JWT của external issuer, phiên impersonation, phiên frontend,
     decider không khai (`undefined`) qua
     `POST /api/v1/agent/approvals/:id/decide` và `POST /api/v1/ai/approvals/:id/decide`:
     `403 HUMAN_APPROVAL_REQUIRED`;
   - kênh chat **webhook chung** (`POST /api/v1/chat-agent/webhook/:siteId/:integrationId/approvals/:approvalId/decide`):
     `403 HUMAN_APPROVAL_REQUIRED`, vì danh tính người duyệt ở đó là do bên gọi tự khai dưới một
     shared secret (design §3, P6).
   Ở hai route `decide` của người, bên gọi không xác định được là ai nhận `403 FORBIDDEN`, vì phép kiểm
   capability chạy trước; `HUMAN_APPROVAL_REQUIRED` là câu trả lời của harness cho bên gọi đã
   qua phép kiểm đó mà không khai decider.
   Sau lần từ chối, Approval SHALL vẫn `pending` và một người vẫn duyệt được.
8. `POST /api/v1/agent/approvals/:id/decide` SHALL trả đúng mã lỗi của harness khi có
   (`HUMAN_APPROVAL_REQUIRED` → 403), thay vì gói mọi thất bại thành `409 EXECUTION_FAILED`.
9. Một quyết định trên Approval — `approved` **hoặc** `rejected`, human-only hay không — qua
   `POST /api/v1/agent/approvals/:id/decide` và `POST /api/v1/ai/approvals/:id/decide` SHALL đòi
   decider có `userId`; decider không có (API key mọi scope) SHALL nhận
   `403 HUMAN_APPROVAL_REQUIRED` và dòng approval, run, tool call SHALL NOT đổi (điều phối chốt,
   review-log C10 phương án a). Đây là hành vi thực tế hôm nay được nói thẳng: `decided_by` là
   khoá ngoại tới `users`, nên các request đó vốn kết thúc bằng lỗi `500`. Decider có `userId`
   nhưng không phải Human decider (ví dụ webhook chat) vẫn **từ chối** được mọi Approval và
   duyệt được Approval thường, như trước. Agent reviewer vẫn không ghi được quyết định nào lên
   Approval human-only (`403 HUMAN_ONLY`).
9b. Route agent reviewer (`…/agent-decide`) SHALL ghi `decided_by = null` khi reviewer không có
   `userId`, và ghi run của reviewer là người quyết định (`approver_type = 'agent'`,
   `approver_run_id`); SHALL NOT ghi một giá trị không phải id user vào `decided_by`.
10. Quyết định promotion (`POST /api/v1/agent/autonomy/promotions/:id/decide`) — đường duy nhất
    nâng autonomy grant — SHALL đòi Local human decider (`403 HUMAN_APPROVAL_REQUIRED`
    nếu không), thay cho phép kiểm riêng "`userId` khác rỗng". Hôm nay không có khai thác đã
    biết; mục này để một định nghĩa "người" duy nhất quyết định mọi cổng.
11. `GET /api/v1/agent/tools` SHALL trả `humanOnly: boolean` (đã tính, không phải giá trị khai)
    cho mọi tool, và `riskPolicy.approvalPolicy = 'human_required'` cho tool human-only, để agent
    và E01 đọc được danh sách mà không chép tay.
12. Không có công tắc runtime nào (setting, flag, env, override `agent_tools` của site) tắt được
    human-only. Chỉ đổi bằng code.
13. `createCdcSubscription` (mở kênh đẩy dữ liệu ra ngoài, cùng loại với `createWebhook`) và
    `createIntent` (đặt được `budget.maxPublishesPerHour`, tức nới ngân sách publish của chính
    agent) SHALL khai `humanOnly: true` trên skill, không thêm tên vào hai tập (review-log C7,
    điều phối chốt). Tổng cộng 23 skill core là human-only.
14. Test bảo mật của requirement này SHALL qua kiểm đột biến (tasks §Slice 1): bỏ từng phép kiểm
    thì ít nhất một test đỏ.

#### Hợp đồng cho epic khác (E01, E03, E06, E07)

Khai `humanOnly: true` trên một `SkillDefinition` thì được bảo đảm, không cần code thêm:

| Bảo đảm | Requirement |
|---|---|
| Không bao giờ chạy mà không có một Approval đã park (mọi mức autonomy, mọi grant, mọi intent) | 1.4 |
| Dòng approval mang `approval_policy = 'human_required'` | 1.5 |
| Chỉ phiên đăng nhập của staff user duyệt được; reviewer agent, API key, OAuth token, webhook chat đều bị từ chối có mã | 1.6, 1.7 |
| Không stage vào veto window | 1.4 |
| Xuất hiện với `humanOnly: true` ở `GET /agent/tools` | 1.11 |

Epic khác **không** được: thêm tên vào hai tập trong harness (khai trên skill của mình), tự gọi
`parkForApproval`, hay tự kiểm decider.

### Requirement 2 — Approval mới có hạn (slice 2 · B171 · D2)

**User Story:** Là operator, tôi muốn một đề xuất không ai xử lý tự đóng lại sau một thời hạn,
để không ai duyệt nhầm một thao tác trên nội dung và cấu hình đã đổi từ lâu.

#### Acceptance Criteria

1. WHEN `parkForApproval` tạo một Approval THEN nó SHALL ghi `expires_at = now + TTL` của site
   trong cùng transaction. TTL mặc định `168` giờ (7 ngày).
2. TTL SHALL cấu hình được theo site ở setting `agentApprovals.ttlHours`: số nguyên
   `1…2160` (90 ngày), hoặc `null` = không hạn. Giá trị thiếu ⇒ mặc định. Giá trị đã lưu mà sai
   dạng hay ngoài khoảng ⇒ đọc ra là **mặc định** (không phải "không hạn") và được báo ở
   `findings` của Req 2.10.
3. Approval có `expires_at IS NULL` SHALL NOT bao giờ hết hạn. Nâng cấp SHALL NOT ghi
   `expires_at` cho dòng đã có (D2: không hồi tố). Đổi TTL chỉ áp cho Approval park sau đó.
4. Sweeper SHALL chạy trên cả hai runtime (cron 5 phút của `serve.ts` và `scheduled` của
   `cloudflare.ts`), theo từng site scope, và với mỗi Approval `kind = 'approval'`,
   `status = 'pending'`, `expires_at <= now`, trong **một** transaction:
   a. chuyển `agent_approvals.status → 'expired'` (`decided_at = now`, `decided_by = null`,
      `decision_reason` nêu hạn);
   b. chuyển dòng `ai_approvals` liên kết `pending → 'expired'`;
   c. chuyển tool call `pending_approval → 'denied'` với lỗi nêu lý do;
   d. nếu run không còn Approval `pending`/`deciding` nào khác: chuyển run
      `awaiting_approval → 'failed'` với `metrics.stopReason = 'approval_expired'`;
   e. ghi `activity` `approval.expired`.
   Một dòng lỗi SHALL NOT chặn các dòng khác; sweeper SHALL NOT ném.
5. Sweeper SHALL NOT đụng dòng `deciding` (đang có người giữ claim), dòng `kind` khác
   (`question`, `veto`, `promotion`), hay dòng không có hạn.
6. Duyệt và hết hạn SHALL loại trừ nhau: claim `pending → deciding` SHALL có điều kiện
   `expires_at IS NULL OR expires_at > now` ngay trong câu UPDATE, và với một Approval bất kỳ,
   đúng một trong hai (claim, expire) thành công. Một claim lấy được **trước** hạn SHALL được chạy
   tới cùng dù hạn trôi qua trong lúc thực thi.
7. Quyết định trên Approval đã quá hạn (dù sweeper chưa kịp chạy) SHALL bị từ chối, không ghi
   gì: `POST /agent/approvals/:id/decide` ⇒ `409 EXPIRED` cho cả `approved` lẫn `rejected`;
   `POST /ai/approvals/:id/decide` ⇒ `403` với `code: 'EXPIRED'`; reviewer ⇒ `409 EXPIRED`.
8. Approval `expired` là trạng thái cuối: không duyệt, không từ chối, không reopen được
   (`409`). Muốn làm lại thì agent đề xuất lại.
9. WHEN một Approval `failed` (`kind = 'approval'`; dòng `kind` khác giữ nguyên `expires_at`) được reopen THEN `expires_at` SHALL được đặt lại `now + TTL` hiện
   tại của site (hoặc `null` nếu site không hạn).
10. `GET /api/v1/agent/approvals/policy` (control-plane admin, chỉ đọc) SHALL trả: `ttlHours`,
    `source` (`default`|`site`), `bounds`, số Approval `pending`, `pendingWithoutExpiry`,
    `expiringWithin24h`, `expiredLast30d`, `nextExpiryAt`, `humanOnlySkills` (sinh từ registry),
    và `findings[]` có mã ổn định: `APPROVAL_TTL_STORED_INVALID`, `APPROVAL_SWEEP_OVERDUE`
    (có Approval quá hạn hơn 15 phút vẫn `pending` ⇒ sweeper không chạy).
11. `PUT /api/v1/agent/approvals/policy` `{ ttlHours }` SHALL chỉ nhận Human decider là
    control-plane admin (`403 HUMAN_APPROVAL_REQUIRED` / `403 FORBIDDEN`), từ chối giá trị sai
    bằng `400 APPROVAL_TTL_INVALID`, ghi merge theo field (không xoá field anh em), và ghi
    `activity` `approval.policy_updated` có **cả giá trị cũ lẫn mới**.
12. Skill `getApprovalPolicy` (`config:read`) SHALL trả đúng dữ liệu của Req 2.10; skill
    `setApprovalTtl` (`config:write`, `humanOnly: true`) SHALL gọi đúng service của Req 2.11.
    Cả hai có schema trong `@lumibase/contracts`.
13. Ghi `agentApprovals` qua đường settings chung (`PUT /settings`, skill `upsertSetting`,
    config import) SHALL qua cùng phép kiểm (`400 SETTING_INVALID` nếu sai).
14. Hai site: sweeper, policy và skill của site A SHALL NOT đọc hay đổi dòng của site B.

### Requirement 3 — Thấy hạn trước khi nó tới (slice 3)

1. `GET /api/v1/agent/approvals` SHALL tiếp tục trả `expiresAt`; Mission Control SHALL hiện
   đếm ngược cho Approval có hạn, xếp Approval sắp hết hạn lên trước, và hiện nhãn "chỉ người
   duyệt" khi `approvalPolicy = 'human_required'`.
2. Trang approvals trong Studio SHALL lọc và hiện được trạng thái `expired` kèm lý do.
3. Sweeper SHALL phát một notification `kind: 'approval'`, `severity: 'warning'` và ghi
   `activity` `approval.expiring` khi một Approval `pending` còn dưới
   `min(24 giờ, một nửa thời hạn của chính nó)`, tối đa một lần cho mỗi cặp (Approval, hạn) — approval được reopen với hạn mới thì báo lại — trên runtime
   có leader lock (Docker). Trên Workers, hai sweep chồng nhau MAY phát trùng.
4. Admin SHALL đổi được TTL trong Mission Control (ô số giờ + lựa chọn "không hạn"), gọi
   Req 2.11.

### Requirement 4 — Publish gate chạy được `llm_judge` (slice 4 · B183)

1. `publishArtifact` SHALL dựng `ConstitutionService` với LLM đã resolve cho site (tính vào
   generation quota), để evaluator `llm_judge` thật sự chấm thay vì luôn `LLM_NOT_CONFIGURED`.
2. WHEN không có provider nào được cấu hình THEN hành vi SHALL như hôm nay: evaluator
   `llm_judge` blocking chặn publish (fail closed), thông điệp nêu `LLM_NOT_CONFIGURED`.
3. WHEN nội dung gửi judge dài hơn giới hạn THEN evaluator SHALL trả `error`
   (`LLM_JUDGE_CONTENT_TOO_LARGE`) thay vì cắt im lặng rồi `pass`.
4. Quota hết SHALL trả lỗi quota có cấu trúc của hệ thống, không phải `500`.
5. Override bằng `overrideReason` SHALL giữ nguyên.

### Requirement 5 — Provider không dùng được thì báo lỗi (slice 5 · B186)

1. WHEN `LLM_PROVIDER` không đặt, rỗng, hoặc là `echo` THEN `createLLMProvider` SHALL trả
   `EchoProvider` như hôm nay. Phát triển local không có key SHALL NOT đổi hành vi.
2. WHEN `LLM_PROVIDER` là tên không nhận ra, hoặc là tên hợp lệ nhưng thiếu credential của nó
   THEN `createLLMProvider` SHALL trả một provider mà mọi `chat()` reject bằng lỗi có
   `code: 'LLM_NOT_CONFIGURED'`, thông điệp nêu tên biến cần đặt và cách quay về echo; SHALL NOT
   ném lúc dựng; SHALL NOT in giá trị của bất kỳ biến bí mật nào.
3. `POST /ai/chat` (đồng bộ) SHALL trả `503 LLM_NOT_CONFIGURED`; đường worker SHALL kết thúc
   run `failed` với cùng mã.
4. Đường resolver theo site trả "không có gì" (`resolveLLMProvider`) SHALL giữ echo như hôm nay.

### Requirement 6 — Requester trả lời được câu hỏi của agent; id approval là UUIDv7 (slice 6 · B207, B197)

1. User đã đăng nhập, không phải admin, là Requester của một question SHALL gọi được
   `GET /api/v1/agent/questions/:id` và `POST /api/v1/agent/questions/:id/answer` cho đúng
   question đó. Mọi route `/api/v1/agent/*` khác SHALL vẫn `403 CONTROL_PLANE_FORBIDDEN` với họ.
2. User không phải Requester cũng không phải Approver SHALL nhận `404` ở `GET` và `403` ở
   `answer` (như hôm nay), không lộ sự tồn tại của question site khác.
3. API key, phiên frontend, anonymous SHALL vẫn bị chặn ở guard.
4. Approval tạo mới trên đường governed (cả hai bảng) SHALL có id UUIDv7; id đã có giữ nguyên.

### Requirement 7 — Agent tự vận hành (hợp đồng `agent-operability-contract.md` §1)

1. Docs của tính năng (en + vi) SHALL có mục **"Agent runbook"** đủ 7 dòng Discover, Preflight,
   Enable/disable, Modify, Upgrade, Verify, Roll back với lệnh hoặc tool cụ thể (design §14).
2. Roll back TTL: đặt lại giá trị cũ (lấy từ `approval.policy_updated`) hoặc `null` SHALL không
   làm mất Approval nào; test: đặt hạn → park → đặt `null` → park → đặt lại, cả hai Approval
   còn nguyên và mỗi cái giữ `expires_at` lúc nó được park.
3. Human-only SHALL NOT có đường tắt hay rollback bằng cấu hình (Req 1.12).

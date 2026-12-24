# Requirements Document — `approval-integrity` (v2.7.0 · E02)

> Status: **Draft — chờ implementer phản biện** (`review-log.md`).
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
- **Human decider**: `approvalDeciderFromAuth(auth).kind === 'human'` — phiên đăng nhập của một
  staff user; không phải API key (mọi scope), OAuth access token, phiên frontend, anonymous, hay
  agent reviewer (`apps/cms/src/services/governed-capabilities.ts:231-244`).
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
   `external` của nó quyết định); một external tool khai thêm `humanOnly: true` thì SHALL NOT
   bao giờ tự chạy, ở mọi mức autonomy.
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
   Human decider, khi **một** trong hai điều sau đúng: khai báo hiện tại của skill là human-only,
   hoặc `approval_policy` đã lưu là `human_required`. Kiểm ở cả hai nguồn để sửa dòng DB hay đăng
   ký lại skill với khai báo nhẹ hơn đều không tắt được yêu cầu. Hệ quả có chủ ý: approval
   `pending` có từ trước khi nâng cấp của một skill human-only cũng chỉ người duyệt được.
7. Decider không phải người SHALL nhận, trước khi có bất kỳ ghi nào vào approval, run hay tool
   call:
   - agent reviewer (`POST /api/v1/agent/approvals/:id/agent-decide`): `403 HUMAN_ONLY`;
   - API key, OAuth token, phiên frontend, decider không khai (`undefined`) qua
     `POST /api/v1/agent/approvals/:id/decide` và `POST /api/v1/ai/approvals/:id/decide`:
     `403 HUMAN_APPROVAL_REQUIRED`;
   - kênh chat **webhook chung** (`POST /api/v1/chat-agent/webhook/:siteId/:integrationId/approvals/:approvalId/decide`):
     `403 HUMAN_APPROVAL_REQUIRED`, vì danh tính người duyệt ở đó là do bên gọi tự khai dưới một
     shared secret (design §3, P7).
   Sau lần từ chối, Approval SHALL vẫn `pending` và một người vẫn duyệt được.
8. `POST /api/v1/agent/approvals/:id/decide` SHALL trả đúng mã lỗi của harness khi có
   (`HUMAN_APPROVAL_REQUIRED` → 403), thay vì gói mọi thất bại thành `409 EXECUTION_FAILED`.
9. **Từ chối** (`rejected`) một Approval human-only SHALL vẫn mở cho mọi decider đang có quyền từ
   chối hôm nay (từ chối chỉ thu hẹp, không nới). Agent reviewer vẫn không ghi được quyết định
   nào lên Approval human-only (`403 HUMAN_ONLY` cho cả `approved` lẫn `rejected`).
10. Quyết định promotion (`POST /api/v1/agent/autonomy/promotions/:id/decide`) — đường duy nhất
    nâng autonomy grant — SHALL dùng cùng định nghĩa Human decider (`403 HUMAN_APPROVAL_REQUIRED`
    nếu không), thay cho phép kiểm riêng "`userId` khác rỗng". Hôm nay không có khai thác đã
    biết; mục này để một định nghĩa "người" duy nhất quyết định mọi cổng.
11. `GET /api/v1/agent/tools` SHALL trả `humanOnly: boolean` (đã tính, không phải giá trị khai)
    cho mọi tool, và `riskPolicy.approvalPolicy = 'human_required'` cho tool human-only, để agent
    và E01 đọc được danh sách mà không chép tay.
12. Không có công tắc runtime nào (setting, flag, env, override `agent_tools` của site) tắt được
    human-only. Chỉ đổi bằng code.
13. Test bảo mật của requirement này SHALL qua kiểm đột biến (tasks §Slice 1): bỏ từng phép kiểm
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

# Design — `approval-integrity` (v2.7.0 · E02)

> Đi kèm `requirements.md`. Mọi `file:line` là của `main` tại `0185dc0b`; đường dẫn tính từ
> `apps/cms/src/` trừ khi ghi đủ. **[Giả định]** đánh dấu điều tôi chưa kiểm bằng cách đọc code;
> không lượt nào chạy test hay app (phase 1 chỉ đọc).

## 1. Quyết định chính

| # | Quyết định | Vì sao | Đã cân nhắc và bỏ |
|---|---|---|---|
| K1 | Human-only là một **hàm thuần** `isHumanOnlySkill(def, name)` trong file mới `services/approval-human-only.ts`; hai tập tên chuyển sang đó, `ai-harness.ts` re-export `NEVER_AUTONOMOUS_SKILLS` | `reviewer-service.ts` và `tool-registry-service.ts` cần cùng phép phân loại mà không import file 5452 dòng; một nguồn sự thật (Req 1.3) | Để nguyên trong `ai-harness.ts` và cho reviewer import harness: kéo cả đồ thị service vào một service đang chỉ phụ thuộc DB |
| K2 | Lưu tính human-only của một approval bằng cột **đã có** `approval_policy = 'human_required'` | Cơ chế này đã chạy cho external tool và đã được cả hai phía kiểm (`ai-harness.ts:4367-4368`, `reviewer-service.ts:147`); không cần migration | Cột mới `human_only boolean`: thêm migration + một nguồn sự thật thứ hai cho cùng một ý. Mất giá trị gốc (`before_execute`) là chấp nhận được: chỉ `agent-receipts-service.ts:592` và một ô hiển thị ở Studio (`agent-harness-page.tsx:301`) đọc nó |
| K3 | Kiểm ở **quyết định** bằng khai báo hiện tại **hoặc** policy đã lưu | Chống cả hai hướng hạ cấp (sửa dòng, đăng ký lại skill); đồng thời phủ luôn approval pending có từ trước nâng cấp | Chỉ tin policy đã lưu: approval cũ của `createApiKey` vẫn để agent duyệt được sau nâng cấp |
| K4 | Human-only ⇒ dangerous + trần L2, đặt trong **gate** (`execute`), không dựa vào `dangerous: true` của từng skill | Skill module khai `humanOnly: true` mà quên `dangerous` sẽ rơi vào "Step 4: execute directly" (`ai-harness.ts:3876-3890`) hoặc chạy autopilot khi có grant L4 (`:3759-3803`) | Bắt buộc mọi skill human-only khai `dangerous: true` + test đồng bộ: một phép kiểm lúc test, không phải lúc chạy |
| K5 | Kênh chat **webhook chung** không phải Human decider; Slack interactions thì có | Slack ký payload và tự nêu người bấm nút; webhook chung chỉ chứng minh bên gọi giữ shared secret rồi **tự khai** `userId` (`modules/chat-agent/routes.ts:453-466`) — đúng thứ một agent/automation nắm được | (a) Chặn cả Slack: an toàn hơn nhưng làm nút Approve trong Slack vô dụng với nhóm skill này — để ngỏ cho owner (§17 OD-1). (b) Giữ nguyên cả hai: một bot giữ webhook secret duyệt được `createApiKey` dưới tên admin đã link |
| K6 | Từ chối (`rejected`) không đòi Human decider | Từ chối không chạy gì; đòi người sẽ đổi hành vi của API key đang dọn inbox | Đòi người cho cả reject: không đóng rủi ro nào ngoài "agent từ chối đề xuất của agent khác" (từ chối dịch vụ, fail-safe) |

## 2. Chỗ portfolio nói chưa đúng về code

1. **"bulk decide"** cho approval **không tồn tại**. Endpoint bulk duy nhất là
   `POST /locale-generation/suggestions/decide-bulk` (`routes/locale-generation.ts:227`), làm việc
   trên bảng suggestion, không đụng `agent_approvals`/`ai_approvals`. Không có gì để siết ở đó.
2. **"`parkForApproval` gán `human_required`" là chưa đủ.** Chỉ đóng dấu lúc park thì: (a) skill
   human-only không có `dangerous` không bao giờ tới `parkForApproval`; (b) với grant L4 nó chạy
   thẳng. Phải sửa cả gate (K4) — xem §4.2.
3. **Chỗ gán policy không chỉ là `:5401`.** `parkForApproval` nhận `approvalPolicy` từ bốn nơi
   gọi (`ai-harness.ts:3773`, `:3814`, `:3869`, `:5401`); đóng dấu phải nằm **trong**
   `parkForApproval` để cả bốn cùng được.
4. **Thiếu đường quyết định trong chứng cứ của portfolio:** kênh chat (Slack + webhook chung) đi
   vào `/ai/approvals/:id/decide` dưới danh nghĩa user đã link (`modules/chat-agent/dispatch.ts:36-38`),
   và route promotion (`routes/agent.ts:394`). Cả hai ở §3.
5. **Expiry không cần migration.** Cột `expires_at` đã có (`packages/database/src/schema/ai.ts:470`),
   trạng thái `expired` đã nằm trong `APPROVAL_LIST_STATUSES` (`routes/agent.ts:892`), ba chỗ kiểm
   hạn đã có (`ai-harness.ts:4350`, `:4649`, `routes/agent.ts:1175`). Thiếu đúng hai thứ: người
   ghi `expires_at` và sweeper. D2 (không hồi tố) ⇒ không backfill ⇒ số `0097` bỏ trống.
6. **B183 có hai chỗ, không phải một.** `autonomousPublishHold` cũng dựng `ConstitutionService`
   không có `llm` (`ai-harness.ts:3268`). Epic này chỉ sửa chỗ portfolio nêu
   (`agent-artifact-service.ts:137`); chỗ thứ hai để nguyên có chủ ý (§7).
7. **Một rejection không kết thúc run.** `rejectApproval` (`ai-harness.ts:5068-5163`) không gọi
   run service, nên run ở lại `awaiting_approval` và tiếp tục tính vào quota `agent.runs`
   (`services/agent-run-service.ts:229-237`). Không thuộc phạm vi, nhưng expiry **không** được
   lặp lại lỗi đó (§5.4); ghi backlog `B330`.

## 3. Kiểm kê mọi đường tạo, quyết định và thực thi approval

Đây là danh sách epic này tồn tại để đóng. Cột "Sau E02" là hành vi bắt buộc; "Test" là tên ca
trong `tasks.md`.

### 3.1 Nơi tạo

| # | Nơi | Bảng | Ghi chú |
|---|---|---|---|
| C1 | `parkForApproval` `services/ai-harness.ts:3915-4010` — gọi từ `:3767` (L4 bị giữ), `:3808` (≤L2), `:3863` (write ở L1), `:5395` (external) | `ai_approvals` + `agent_approvals` (`kind='approval'`) | **Nơi duy nhất** tạo approval thực thi được. Slice 1 đóng dấu policy ở đây; slice 2 ghi `expires_at` ở đây |
| C2 | `executeLegacy` `:4155-4165` | chỉ `ai_approvals` | Không có dòng `agent_approvals` ⇒ `executeApproved` từ chối `APPROVAL_PROVENANCE_MISSING` (`:4573-4586`). Chỉ từ chối được. Slice 1: human-only phải rơi vào nhánh này thay vì chạy thẳng (`:4168`) |
| C3 | `VetoService.stageItemPatch` `services/veto-service.ts:181-195` | `agent_approvals` (`kind='veto'`) | Chỉ tới được từ `ai-harness.ts:3694` khi `isStageableItemPatch` (`:521-535`, chỉ `updateItem`) |
| C4 | `AgentQuestionService` `services/agent-question-service.ts:300-314` | `kind='question'` | Vòng đời riêng, đã có hạn |
| C5 | `TrustLedgerService` `services/trust-ledger-service.ts:279-291` | `kind='promotion'` | Đề xuất nâng autonomy |
| C6 | `deploy-approvals.ts:136`, `modules/git-integration/gitops-schema.ts:400`, `organization-harness.ts:90` | chỉ `ai_approvals`, `agentName`/`skillName` riêng | Store riêng, decider riêng, đã đòi người (`deployment/release-service.ts:384`, `gitops-schema.ts` `HUMAN_APPROVER_REQUIRED`, `routes/organization-approvals.ts:11-17`). `executeApproved` không chạy được chúng vì `validateSkill` thất bại (`ai-harness.ts:4336-4339`). **Không đổi** |

### 3.2 Nơi quyết định hoặc thực thi

| # | Đường | Code | Hôm nay với skill never-autonomous | Sau E02 | Test |
|---|---|---|---|---|---|
| P1 | Người/API key duyệt: `POST /agent/approvals/:id/decide` `approved` | `routes/agent.ts:1143-1232` → `executeApproved` `ai-harness.ts:4306` | API key scope organization qua được control-plane guard (`middleware/control-plane-access-guard.ts:55`) và `canDecideApprovals` ⇒ **duyệt được** | Chỉ Human decider; còn lại `403 HUMAN_APPROVAL_REQUIRED` | S1-T5a |
| P2 | Từ chối qua cùng route | `routes/agent.ts:1253-1311` → `rejectApproval` `ai-harness.ts:5068`; không có legacy: ghi thẳng `:1291` | Ai có `approvals:decide` | Không đổi (K6); slice 2 thêm guard hạn | S2-T6 |
| P3 | Agent reviewer: `POST /agent/approvals/:id/agent-decide` | `routes/agent.ts:1064-1112` → `ReviewerService.decide` `services/reviewer-service.ts:122-246` → `executeApproved` với `{kind:'agent'}` | Chỉ chặn `veto`, `human_required`, `question` (`:143-156`) ⇒ **duyệt được** `createApiKey`… (D3) | `403 HUMAN_ONLY` trước mọi ghi, cho cả `approved` lẫn `rejected`; `executeApproved` là lớp chặn thứ hai | S1-T4 |
| P4 | Route legacy: `POST /ai/approvals/:id/decide` | `routes/ai.ts:776-882` → `executeApproved` / `rejectApproval` | Admin (`requireAdmin`), gồm API key admin | Như P1 | S1-T5b |
| P5 | Slack: nút Approve/Reject | `modules/chat-agent/routes.ts:323-370` → `decideAsLinkedUser` `:224-237` → `dispatchAsUser` → P4, principal `{type:'user', userId}` (`dispatch.ts:36-38`) | Tính là người | **Vẫn là người** (K5, OD-1) | S1-T6 |
| P6 | Webhook chat chung | `modules/chat-agent/routes.ts:453-466` → như P5 | Tính là người dù `userId` do bên gọi tự khai | Không phải Human decider ⇒ `403 HUMAN_APPROVAL_REQUIRED` cho approval human-only; approval thường không đổi | S1-T6 |
| P7 | Veto window tự commit khi hết giờ | `VetoService.commit` `services/veto-service.ts:337-380`, do queue job và sweep gọi | Thực thi **không cần quyết định của ai** — nhưng chỉ cho dòng C3 | Human-only không bao giờ tạo được dòng C3: trần L2 (K4) + điều kiện tường minh ở nhánh L3 | S1-T3 |
| P8 | Người veto: `POST /agent/staged/:id/veto` | `routes/agent.ts:622-641` → `VetoService.veto` `:297-339` | Chỉ thu hẹp | Không đổi | — |
| P9 | Mở lại: `POST /agent/approvals/:id/reopen` (`failed → pending`) | `routes/agent.ts:1325-1440` | Cho phép chạy lần hai; cần `approvals:decide` | Không tự chạy gì: lần duyệt sau vẫn qua P1. Slice 2: đóng dấu lại `expires_at` (§5.5) | S2-T7 |
| P10 | Sweeper claim bị bỏ rơi (`deciding → failed`) | `services/approval-claim-sweeper.ts:83-178` | Không thực thi | Không đổi; slice 2 thêm sweeper hạn trong cùng file | S2-T4 |
| P11 | Promotion: `POST /agent/autonomy/promotions/:id/decide` | `routes/agent.ts:394-420` → `decidePromotion` `services/trust-ledger-service.ts:329-…`; "người" = `userId` khác rỗng (`:110`) | API key bị chặn vì không có `userId`; không có khai thác đã biết, nhưng đây là định nghĩa "người" thứ hai | Dùng chung Human decider (Req 1.10) | S1-T7 |
| P12 | Câu hỏi: trả lời / hết hạn / huỷ | `routes/agent.ts:1012-1051`, `agent-question-service.ts:591-…` | Đã chỉ người, đã có hạn | Slice 6 mở route cho requester không phải admin (B207) | S6 |
| P13 | Autopilot L4 chạy thẳng | `ai-harness.ts:3759-3803` | Không tới được với hai tập tên (trần L2 `:3665`, `:442`) | Cũng không tới được với `humanOnly: true` | S1-T2 |
| P14 | "Step 4" chạy thẳng skill không dangerous | `ai-harness.ts:3876-3890` | Hai tập tên luôn dangerous (`:3648`) | `humanOnly: true` cũng luôn dangerous | S1-T2 |
| P15 | External tool tự chạy | `ai-harness.ts:5388-5417` | Theo khai báo `external` | Thêm `&& !humanOnly` vào điều kiện `autonomous` (`:5388-5394`) | S1-T2 |
| P16 | Chế độ legacy chạy thẳng | `ai-harness.ts:4152-4171` | `evaluateRisk` không xét hai tập tên, nhưng mọi tên trong đó đều có `dangerous: true` hoặc bắt đầu bằng `delete` | Human-only ⇒ dangerous ở đây nữa ⇒ rơi vào C2 (không duyệt được) | S1-T2 |
| P17 | Client: Studio (`apps/studio/src/modules/mission-control/api.ts:371`, `settings/ai-approvals.tsx:35`), SDK (`packages/sdk/src/rest/index.ts:452`), MCP server (chỉ trả gợi ý endpoint, `packages/mcp-server/src/tools/_shared.ts:70-124`; không có tool decide) | — | Gọi P1/P4 | Không có logic riêng để siết | — |
| P18 | Gọi `runSkill` trực tiếp | `ai-harness.ts:4183` | Không có caller production ngoài harness (grep `\.runSkill(` trên `apps/cms/src` trừ test: 0 kết quả ngoài `ai-harness.ts`) | Không đổi. Chú thích "flow steps" ở `:4193-4194` mô tả thứ không còn tồn tại | — |

Không đường nào khác ghi `status` của hai bảng: tôi đã grep mọi `insert|update(agentApprovals|aiApprovals)`
trên `apps/` và `packages/` (ngoài test còn `packages/database/scripts/seed-content-os-demo.ts:281,302`,
script seed cho dev).

## 4. Slice 1 — hợp đồng `humanOnly`

### 4.1 Kiểu và hàm phân loại

File mới `services/approval-human-only.ts` (không import gì ngoài kiểu):

```ts
/** Chuyển nguyên từ ai-harness.ts:403-411 và :423-438; nội dung hai tập KHÔNG đổi. */
export const IRREVERSIBLE_SKILLS: ReadonlySet<string> = new Set([/* 7 tên hiện có */]);
export const NEVER_AUTONOMOUS_SKILLS: ReadonlySet<string> = new Set([/* 14 tên hiện có */]);

/** Tên đủ để kết luận (không cần khai báo): dùng khi chỉ có tool name, ví dụ ở reviewer. */
export function isHumanOnlySkillName(name: string): boolean {
  return IRREVERSIBLE_SKILLS.has(name) || NEVER_AUTONOMOUS_SKILLS.has(name);
}

/** Nguồn sự thật duy nhất (Req 1.2, 1.3). `humanOnly: false` không gỡ được tập tên. */
export function isHumanOnlySkill(
  skill: { humanOnly?: boolean | undefined } | null | undefined,
  name: string,
): boolean {
  return skill?.humanOnly === true || isHumanOnlySkillName(name);
}
```

`SkillDefinition` (`ai-harness.ts:107-130`) thêm:

```ts
  /**
   * Only a signed-in person may approve this skill, and it never runs without
   * an approval: it is always dangerous, capped at L2, never staged into the
   * veto window. Skills in NEVER_AUTONOMOUS_SKILLS / IRREVERSIBLE_SKILLS are
   * human-only whatever this says. See `approval-human-only.ts`.
   */
  humanOnly?: boolean;
```

`ai-harness.ts` giữ `export { NEVER_AUTONOMOUS_SKILLS }` (test hiện có
`services/__tests__/never-autonomous-skills.test.ts:2` import từ đó) và `cappedAtApproval`
(`:441-443`) đổi thành nhận cả khai báo: `cappedAtApproval(skill, name) = isHumanOnlySkill(skill, name)`.

`HUMAN_REQUIRED_APPROVAL_POLICY` ở nguyên `services/external-action-tools.ts:68`.

### 4.2 Gate (`AISecureHarness.execute`)

Khai báo dùng để phân loại là `this.skills[skillName]` (bản đăng ký của instance); `tool` từ
`toolRegistry.getTool` (`:3501`) là bản đã trộn override của site và không được tin cho quyết
định này. Gọi `const humanOnly = isHumanOnlySkill(this.skills[skillName], skillName)` một lần sau
bước capability.

| Chỗ | Hiện tại | Đổi thành |
|---|---|---|
| `isDangerous` `:3646-3651` | `evaluateRisk ‖ NEVER_AUTONOMOUS.has ‖ policy.risk… ‖ itemImpact` | thay `NEVER_AUTONOMOUS_SKILLS.has(skillName)` bằng `humanOnly` (tập là tập con của nó) |
| trần autonomy `:3665`, `:3848` | `irreversible: cappedAtApproval(skillName)` | `irreversible: humanOnly` |
| nhánh L3 `:3688-3694` | `vetoWindowEnabled && isStageableItemPatch(...)` | thêm `!humanOnly &&` — thừa về logic (trần L2), có chủ ý: đây là chỗ duy nhất tạo dòng C3 |
| nhánh L4 `:3760` | `level >= AUTOPILOT` | không sửa; không tới được vì trần. Test S1-T2 khoá điều đó |
| external `:5388-5394` | `autonomous = effectful && … && level >= minAutonomousLevel` | thêm `&& !isHumanOnlySkill(this.skills[skillName], skillName)` |
| `executeLegacy` `:4152-4154` | `evaluateRisk ‖ itemImpact` | thêm `‖ isHumanOnlySkill(skill, skillName)` |

### 4.3 Đóng dấu lúc park (`parkForApproval`, `:3953-3968`)

```ts
approvalPolicy: isHumanOnlySkill(this.skills[skillName], skillName)
  ? HUMAN_REQUIRED_APPROVAL_POLICY
  : input.approvalPolicy,
```

Trong cùng transaction hiện có (`:3938-3970`). Không tham số mới cho caller: cả bốn nơi gọi
được đóng dấu như nhau. Nơi gọi external (`:5401`) đã truyền `human_required`; không đổi.

### 4.4 Quyết định

**`executeApproved` (`:4367-4368`).**

```ts
const humanOnly =
  Boolean(skill.external) ||
  isHumanOnlySkill(skill, record.skillName) ||
  agentApproval?.approvalPolicy === HUMAN_REQUIRED_APPROVAL_POLICY;
```

Phần còn lại của khối (`:4369-4389`) giữ nguyên: thông điệp, mã `HUMAN_APPROVAL_REQUIRED`, và nó
đứng **trước** claim (`:4667`) nên không ghi gì. `decider` là tham số tuỳ chọn; `undefined` đã
bị từ chối bởi `decider?.kind !== 'human'` — giữ nguyên, test khoá.

**`ReviewerService.decide` (`reviewer-service.ts:143-156`).** Hiện `toolNameOf` được gọi **sau**
khối human-only (`:159-162`). Chuyển lên trước và thêm một nhánh:

```ts
const toolName = approval.subjectType === 'tool_call' ? await this.toolNameOf(approval.subjectId) : undefined;
if (
  approval.approvalPolicy === HUMAN_REQUIRED_APPROVAL_POLICY ||
  (toolName !== undefined && isHumanOnlySkillName(toolName))
) {
  throw new ReviewerError('HUMAN_ONLY', 'This approval can only be decided by a signed-in user.', 403);
}
```

Reviewer chỉ có tên tool, không có khai báo. Đủ, vì: approval park **sau** slice 1 của mọi skill
human-only (kể cả `humanOnly: true` của module) đã mang policy đã lưu; approval park **trước**
slice 1 chỉ có thể thuộc hai tập tên (lúc đó chưa có trường `humanOnly`). Trường hợp còn lại —
một skill được đổi thành `humanOnly: true` trong khi có approval cũ đang pending — do
`executeApproved` chặn (khai báo hiện tại), reviewer nhận `escalated` (`:216-219`) thay vì 403.
Chấp nhận: không có gì chạy.

**Route `POST /agent/approvals/:id/decide` (`routes/agent.ts:1221-1229`).** Hiện mọi
`result.status !== 'executed'` thành `409 EXECUTION_FAILED`. Đổi thành: nếu
`result.code === 'HUMAN_APPROVAL_REQUIRED'` → `403` với đúng mã và thông điệp đó; các trường hợp
khác giữ `409 EXECUTION_FAILED`. Bảng ánh xạ là một hằng `DECIDE_REFUSAL_STATUS` để slice 2 thêm
`APPROVAL_EXPIRED` vào cùng chỗ.

**Route legacy `POST /ai/approvals/:id/decide` (`routes/ai.ts:850-862`).** Đã trả 403; chỉ đổi
`code` thành `result.code ?? 'FORBIDDEN'` để client phân biệt được. Thông điệp giữ nguyên.

**Kênh chat (K5).** `chatPrincipal` (`modules/chat-agent/dispatch.ts:36-38`) hiện tạo cùng một
principal cho mọi kênh. Thêm vào `AuthPrincipal` (`env.ts:505-545`) một trường tuỳ chọn:

```ts
  /**
   * Set when another system asserted this identity on the user's behalf and
   * the user did not authenticate to LumiBase for this request (chat webhook).
   * Such a principal acts with the user's capabilities but is not a human
   * decider: see `approvalDeciderFromAuth`.
   */
  delegatedBy?: string;   // ví dụ 'chat-agent:webhook'
```

`chatPrincipal` đặt `delegatedBy` khi `channel !== 'slack'` (mặc định là **đặt**: kênh mới thêm
sau này không phải người cho tới khi có người quyết định khác đi). `approvalDeciderFromAuth`
(`governed-capabilities.ts:231-244`) thêm `&& !auth?.delegatedBy` vào điều kiện `human`. Không
đổi capability, quyền chat, hay khả năng duyệt approval thường của kênh đó.

Hệ quả phụ, có chủ ý: `toolSecretAdmin` (`routes/agent.ts:805-808`) và store deploy/gitops dùng
cùng hàm nên cũng không coi principal `delegatedBy` là người. Hôm nay chúng không tới được từ
kênh chat (dispatch chỉ mount `aiRouter`, `dispatch.ts:57`), nên không đổi hành vi nào.

**Promotion (P11).** Trong handler `routes/agent.ts:394-420`, sau phép kiểm capability:

```ts
if (approvalDeciderFromAuth(c.get('auth')).kind !== 'human') {
  return c.json({ errors: [{ code: 'HUMAN_APPROVAL_REQUIRED', message: '…' }] }, 403);
}
```

`validatePromotionApplication` (`trust-ledger-service.ts:103-112`) giữ nguyên làm lớp thứ hai.

### 4.5 Khám phá (`GET /agent/tools`)

`ToolRegistryService.coreTool` (`services/tool-registry-service.ts:143-157`) spread `...skill`,
nên `humanOnly` khai trên skill đã đi ra response; nhưng skill thuộc hai tập tên thì không có
trường đó. Đặt tường minh trong `coreTool`:

```ts
const humanOnly = isHumanOnlySkill(skill, name);
const level = skill.dangerous || humanOnly || mutatesSchema || deletes || mutatesDeployment ? 'dangerous' : 'safe';
return { ...skill, humanOnly, riskPolicy: { level, approvalPolicy: humanOnly ? 'human_required' : level === 'safe' ? 'none' : 'before_execute' }, … };
```

Override `agent_tools` của site trộn lên trên (`:238-260`) **[Giả định: override có thể ghi đè
`riskPolicy`; `:42` đọc `approvalPolicy` từ dòng override]** — vì vậy sau khi trộn, `listTools`
ép lại `humanOnly` và `riskPolicy.approvalPolicy` cho tool human-only. Đây chỉ là phần hiển thị:
gate ở §4.2 không đọc `tool.riskPolicy` để quyết định human-only.

Ví dụ một phần tử của `GET /api/v1/agent/tools`:

```json
{ "name": "createApiKey", "requiredCapabilities": ["api-keys:create"], "dangerous": true,
  "humanOnly": true, "riskPolicy": { "level": "dangerous", "approvalPolicy": "human_required" } }
```

Kiểu `AgentToolDefinition` của SDK (`packages/sdk/src/types.ts:106`) thêm `humanOnly?: boolean`
(tuỳ chọn ⇒ không phá client cũ).

### 4.6 Mã lỗi của slice 1

| Mã | HTTP | Ở đâu | Mới? |
|---|---|---|---|
| `HUMAN_APPROVAL_REQUIRED` | 403 | P1, P4, P6, P11 | mã đã có (`ai-harness.ts:4388`); mới ở chỗ P1 không còn nuốt nó, và P11 dùng nó |
| `HUMAN_ONLY` | 403 | P3 | đã có (`reviewer-service.ts:145,150,155`) |
| `AUTONOMY_SHADOW` | (kết quả harness `denied`) | gate ở L0 | đã có |

Không mã mới. Kết quả harness khi park không đổi hình dạng (`status: 'pending_approval'`,
`approvalId`, `agentApprovalId`).

### 4.7 Thay đổi hành vi phải ghi CHANGELOG + upgrade note

1. Site bật `contentOs.agentReview`: reviewer agent không còn duyệt được 21 skill trong hai tập
   (D3). Chúng xuất hiện ở inbox của người như approval thường.
2. API key (kể cả scope organization) và OAuth token không còn duyệt được các skill đó qua
   `/agent/approvals/:id/decide` hay `/ai/approvals/:id/decide`. Automation nào đang tự duyệt
   bằng key sẽ nhận `403 HUMAN_APPROVAL_REQUIRED`. **Đây là thay đổi không có trong D3**, là hệ
   quả trực tiếp của "chỉ người" — nêu ở OD-2 để owner biết trước.
3. Webhook chat chung không còn duyệt được các skill đó (K5).
4. Approval pending có từ trước nâng cấp của các skill đó cũng chịu (1)–(3) (K3).
5. Promotion dùng chung định nghĩa Human decider; không đổi hành vi với caller hiện có (API key vốn đã bị chặn), chỉ đổi mã lỗi cho principal không phải người thành `HUMAN_APPROVAL_REQUIRED`.
6. `POST /agent/approvals/:id/decide` trả `403 HUMAN_APPROVAL_REQUIRED` thay vì
   `409 EXECUTION_FAILED` cho trường hợp này.

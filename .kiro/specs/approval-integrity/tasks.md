# Tasks — `approval-integrity` (v2.7.0 · E02)

> Đi kèm `requirements.md`, `design.md`. Mỗi task là **một commit**. Đường dẫn tính từ gốc repo.
> Lệnh test: `pnpm -F @lumibase/cms test -- <file>`; test `*.db.integration.test.ts` cần Postgres
> (`docker compose -f docker/docker-compose.yml up -d`). Cuối mỗi slice: `pnpm typecheck`.
>
> **Kiểm đột biến** (bắt buộc cho mọi task có nhãn 🔒): sau khi test xanh, tạm bỏ đúng phép kiểm
> nêu ở cột "Đột biến", chạy lại, test nêu tên phải **đỏ**, rồi hoàn nguyên. Ghi vào báo cáo
> từng dòng: đột biến nào, test nào đỏ. Đột biến không làm test nào đỏ nghĩa là task chưa xong.
>
> Không sửa, bỏ qua hay nới test có sẵn để xanh. Test có sẵn mã hoá đúng hành vi mà epic này cố ý
> đổi thì được sửa, và phải liệt kê trong báo cáo (đã biết trước: ghi ở từng task).

## Thứ tự và phụ thuộc

```
Slice 1 (humanOnly)  ──►  PR hợp đồng, merge trước, E01 rebase lên
Slice 2 (expiry)     ──►  cần Slice 1 (dùng DECIDE_REFUSAL_STATUS, approval-human-only.ts)
Slice 3 (báo trước + Studio) ─► cần Slice 2
Slice 4 (B183), Slice 5 (B186), Slice 6 (B207, B197) ─► độc lập, làm sau Slice 2
Slice 7 (docs, runbook, DoD) ─► phần của slice nào merge cùng slice đó; mục còn lại làm cuối
```

Slice 1 nằm trên nhánh `claude/v270-approval-integrity`, **tách commit** khỏi phần còn lại để
điều phối cắt được thành PR riêng.

---

## Slice 1 — Hợp đồng `humanOnly` (Req 1)

### S1-T1 · Hàm phân loại và trường `humanOnly`

- **File:** mới `apps/cms/src/services/approval-human-only.ts`; sửa
  `apps/cms/src/services/ai-harness.ts` (`SkillDefinition` `:107-130`; xoá hai tập ở `:403-411`,
  `:423-438` và import + re-export `NEVER_AUTONOMOUS_SKILLS`; `cappedAtApproval` `:441-443`).
- **Làm:** design §4.1. Chưa đổi hành vi nào: mọi nơi gọi `cappedAtApproval(skillName)` truyền
  thêm khai báo, kết quả như cũ vì chưa skill nào khai `humanOnly`.
- **Test:** mới `apps/cms/src/services/__tests__/approval-human-only.test.ts`
  - mỗi tên trong hai tập ⇒ `true`, kể cả khi truyền `{ humanOnly: false }`;
  - `{ humanOnly: true }` với tên lạ ⇒ `true`; `{}`/`null`/`undefined` với tên lạ ⇒ `false`;
  - mọi tên trong hai tập là skill core có thật (mở rộng ý của
    `never-autonomous-skills.test.ts:12` sang `IRREVERSIBLE_SKILLS`);
  - snapshot nội dung hai tập (7 + 14 tên) để việc thêm/bớt tên là thay đổi phải nhìn thấy.
- **Xong khi:** `never-autonomous-skills.test.ts` xanh không sửa; `pnpm typecheck` xanh.

### S1-T2 · 🔒 Gate: human-only luôn dangerous, trần L2, không tự chạy

- **File:** `apps/cms/src/services/ai-harness.ts` (`:2829-2857`, `:3646-3651`, `:3665`,
  `:3688-3694`, `:3848`, `:4152-4154`, `:5332-5345`, `:5386-5394`);
  `packages/contracts/src/platform/external-actions.ts` (`:126-144`) và nơi kiểm đăng ký external
  tool.
- **Làm:** design §4.2.
- **Test:** mới `apps/cms/src/services/__tests__/human-only-gate.db.integration.test.ts`, dùng
  một skill thử đăng ký vào harness: `{ name: 'probeHumanOnly', requiredCapabilities:
  ['config:read'], humanOnly: true }` — cố ý **không** `dangerous`, capability không phải write,
  tên không bắt đầu bằng `delete`, để không quy tắc cũ nào cứu nó.
  1. Không grant: `execute` ⇒ `pending_approval`; handler **không** được gọi (spy).
  2. Grant L4 cho `(role, 'config:read')` và cho tên skill: vẫn `pending_approval`, handler
     không được gọi, không có dòng `kind='veto'`.
  3. Grant L3 + `contentOs.vetoWindow` bật: vẫn `pending_approval`, không có dòng `kind='veto'`.
  4. `autonomyCap: 0` ⇒ `denied` `AUTONOMY_SHADOW`, không có approval nào.
  5. Override `agent_tools` của site đặt `riskPolicy.level = 'safe'` cho skill đó: vẫn
     `pending_approval`.
  6. Harness dựng với `enableAgentHarnessAudit: false` (chế độ legacy): `pending_approval`,
     handler không được gọi.
  7. External tool thử (`risk: low`, reversible, `minAutonomousLevel` đạt được) khai thêm
     `humanOnly: true`, grant đủ mức: `pending_approval`. Cùng tool **không** `humanOnly`: tự chạy
     như hôm nay (đối chứng, để biết ca 7 đỏ vì đúng lý do).
  7b. External tool `reversibility: 'read_only'` + `humanOnly: true` ⇒ `pending_approval`, handler
     không gọi; với `autonomyCap: 0` ⇒ `denied` `AUTONOMY_SHADOW` (review-log C1). Đăng ký external
     tool với `humanOnly: 'yes'` ⇒ bị từ chối lúc đăng ký (C2).
  8. Đối chứng: cùng skill thử bỏ `humanOnly` ⇒ `executed` ở mọi ca 1–3 (chứng minh test đang đo
     `humanOnly`, không phải thứ khác).
- **Đột biến:** (a) bỏ `humanOnly` khỏi `isDangerous` ⇒ ca 1 đỏ; (b) để `irreversible: false` ⇒
  ca 2 đỏ; (c) bỏ nhánh `executeLegacy` ⇒ ca 6 đỏ; (d) bỏ `&& !humanOnly` ở external ⇒ ca 7 đỏ;
  (e) bỏ `humanOnly` khỏi điều kiện vào khối external ⇒ ca 7b đỏ. Đột biến (a) chỉ có nghĩa khi
  `coreTool`/`getTool` không tự nâng `riskPolicy.level` (review-log C4, xem S1-T8).
  Đột biến "bỏ `!humanOnly &&` ở nhánh L3" **không** làm test nào đỏ (trần L2 đã chặn): ghi rõ
  trong báo cáo là phòng thủ thừa có chủ ý, không tính là thiếu test.
- **Xong khi:** 8 ca xanh; `autonomy-resolver.property.test.ts`,
  `external-action-tools.db.integration.test.ts`, `ai-harness-item-impact.db.integration.test.ts`
  xanh không sửa.

### S1-T3 · 🔒 Đóng dấu `human_required` lúc park

- **File:** `apps/cms/src/services/ai-harness.ts` (`parkForApproval`, `:3953-3968`).
- **Làm:** design §4.3.
- **Test:** thêm vào `human-only-gate.db.integration.test.ts`
  1. park `createApiKey`, `deleteCollection` và `probeHumanOnly` ⇒ dòng `agent_approvals` có
     `approval_policy = 'human_required'`;
  2. park `updateItem` trên item đã publish (dangerous, không human-only) ⇒ `before_execute`
     như hôm nay;
  3. bảng tham số trên **mọi** tên của hai tập: `isHumanOnlySkill` đúng và, với những skill
     dựng được args hợp lệ từ `test-utils/agent-tool-args.ts`, dòng park ra mang
     `human_required`. Skill nào không dựng được args thì liệt kê tên trong test (không âm thầm
     bỏ qua).
- **Đột biến:** bỏ nhánh đóng dấu ⇒ ca 1 đỏ.
- **Xong khi:** xanh; không test nào đang so `approvalPolicy === 'before_execute'` cho skill
  thuộc hai tập bị vỡ (nếu có: sửa và liệt kê).

### S1-T4 · 🔒 Reviewer agent bị chặn (D3)

- **File:** `apps/cms/src/services/reviewer-service.ts` (`:143-162`).
- **Làm:** design §4.4 (đưa `toolNameOf` lên trước, thêm nhánh tên).
- **Test:** mới `apps/cms/src/services/__tests__/human-only-reviewer.db.integration.test.ts`,
  `contentOs.agentReview` bật, reviewer có `review:items`, `review:schema` và `admin`, run của
  reviewer ở goal tree khác, `confidence: 1`:
  1. approval của `createApiKey` park sau slice 1 ⇒ `ReviewerError` `HUMAN_ONLY` 403; `execute`
     (spy) **không** được gọi; dòng vẫn `pending`; không có dòng `activity` `review.escalated`.
  2. cùng approval, `decision: 'rejected'` ⇒ cũng `HUMAN_ONLY`.
  3. approval kiểu cũ: sửa tay `approval_policy = 'before_execute'` cho dòng của `upsertSetting`
     (giả lập dòng trước nâng cấp) ⇒ vẫn `HUMAN_ONLY` (nhánh tên).
  4. approval của `probeHumanOnly` park sau slice 1 ⇒ `HUMAN_ONLY` (nhánh policy đã lưu).
  5. đối chứng: approval `updateItem` (không human-only) ⇒ `decided` và action chạy, như
     `g1-reviewer-execution.test.ts` đang khẳng định.
  6. qua route thật `POST /api/v1/agent/approvals/:id/agent-decide` ⇒ `403` body
     `{ errors: [{ code: 'HUMAN_ONLY' }] }`.
- **Đột biến:** (a) bỏ nhánh tên ⇒ ca 3 đỏ; (b) bỏ nhánh policy ⇒ ca 4 đỏ; (c) bỏ cả khối ⇒
  ca 1 **phải vẫn** không chạy action (lớp `executeApproved`), nhưng ca 1 đỏ ở khẳng định "không
  có `review.escalated`" — ghi lại để thấy hai lớp độc lập.
- **Xong khi:** xanh; `agent-reviewer.property.test.ts`,
  `g2-reviewer-admin-contract.db.integration.test.ts` xanh. Test có sẵn nào đang cho reviewer
  duyệt một skill thuộc hai tập thì mã hoá đúng hành vi D3 đảo ⇒ sửa và liệt kê.

### S1-T5 · 🔒 `executeApproved` và hai route decide

- **File:** `apps/cms/src/services/ai-harness.ts` (`:4367-4368`);
  `apps/cms/src/routes/agent.ts` (chỉ trong handler `/approvals/:id/decide`, `:1221-1229`, và một
  hằng `DECIDE_REFUSAL_STATUS` đặt ngay trên handler); `apps/cms/src/routes/ai.ts` (`:850-862`).
- **Làm:** design §4.4.
- **Test:** mới `apps/cms/src/routes/__tests__/human-only-decide.db.integration.test.ts`. Với
  approval của `createApiKey` và của `probeHumanOnly`, mỗi decider × mỗi route
  (`/agent/approvals/:id/decide`, `/ai/approvals/:id/decide`):
  - a. phiên user admin ⇒ `200`, action chạy đúng một lần;
  - b. API key scope site có quyền admin ⇒ `403 HUMAN_APPROVAL_REQUIRED`;
  - c. API key scope organization ⇒ `403 HUMAN_APPROVAL_REQUIRED`;
  - d. gọi `executeApproved` trực tiếp với `decider` bỏ trống và với `{ kind: 'agent' }` ⇒
    `denied` `HUMAN_APPROVAL_REQUIRED`;
  - e. sau b/c/d: dòng `agent_approvals` vẫn `pending`, `decided_by`/`decided_at` null, run vẫn
    `awaiting_approval`, không có tool call mới; rồi (a) vẫn duyệt được;
  - f. dòng kiểu cũ (`approval_policy = 'before_execute'`, skill `createApiKey`) + API key ⇒
    vẫn 403 (khai báo hiện tại);
  - g. dòng `human_required` của một skill mà khai báo hiện tại **không** human-only (đăng ký
    lại `probeHumanOnly` không có cờ) + API key ⇒ vẫn 403 (policy đã lưu);
  - h. `decision: 'rejected'` bằng API key trên approval human-only ⇒ `200` (K6), action không
    chạy;
  - i. cô lập hai site: id approval của site B gọi dưới site A ⇒ `404`, bất kể decider;
  - j. đối chứng: approval `updateItem` + API key có `approvals:decide` ⇒ `200` như hôm nay.
- **Đột biến:** (a) bỏ `isHumanOnlySkill(...)` khỏi biểu thức ⇒ ca f đỏ; (b) bỏ vế policy đã
  lưu ⇒ ca g đỏ; (c) đổi `decider?.kind !== 'human'` thành `decider?.kind === 'agent'` ⇒ ca b,
  c, d (bỏ trống) đỏ; (d) bỏ ánh xạ mã ở route ⇒ ca b đỏ ở status code.
- **Xong khi:** xanh; `g1-approval-execution.test.ts`, `ai-approvals-authorization.test.ts`,
  `g2-approval-requester*.db.integration.test.ts`, `g1-approval-concurrency.db.integration.test.ts`
  xanh. Test có sẵn dùng API key để duyệt skill thuộc hai tập (nếu có) ⇒ sửa và liệt kê.

### S1-T6 · 🔒 Kênh chat: webhook chung không phải người

- **File:** `apps/cms/src/env.ts` (`AuthPrincipal`, `:505-545`);
  `apps/cms/src/modules/chat-agent/dispatch.ts` (`:36-38`);
  `apps/cms/src/middleware/auth.ts` (`:474-483`, đặt `externalIssuer`);
  `apps/cms/src/services/external-action-audit.ts` (`ApprovalDecider.viaExternalIssuer`);
  `apps/cms/src/services/governed-capabilities.ts` (`:231-244`, và `isLocalHumanDecider`);
  `apps/cms/src/services/ai-harness.ts` (`:4372`).
- **Làm:** design §4.4 "Kênh chat".
- **Test:** thêm vào `apps/cms/src/modules/chat-agent/__tests__/chat-agent.db.integration.test.ts`
  (hoặc file mới cạnh nó nếu file đó quá dài):
  1. webhook chung, user đã link là admin, approval `createApiKey` ⇒ `403`
     `HUMAN_APPROVAL_REQUIRED`, approval vẫn `pending`;
  2. cùng request trên approval `updateItem` ⇒ `200` như hôm nay;
  3. Slack interaction, cùng user, approval `createApiKey` ⇒ được duyệt (K5);
  4. đơn vị: `approvalDeciderFromAuth({ type: 'user', userId, delegatedBy: 'x', raw: {} })` ⇒
     `{ kind: 'api_key' }`; không có `delegatedBy` ⇒ `human`;
  5. đơn vị: `chatPrincipal({ userId, channel: 'slack' })` không có `delegatedBy`;
     `channel: 'webhook'` và một tên kênh lạ đều có;
  6. (K7) admin đăng nhập bằng JWT external issuer duyệt `createApiKey` qua
     `/agent/approvals/:id/decide` ⇒ `403 HUMAN_APPROVAL_REQUIRED`; cùng người duyệt `updateItem`
     ⇒ `200`; cùng người đăng nhập LumiBase trực tiếp ⇒ duyệt được `createApiKey`; cùng phiên
     external JWT ⇒ promotion `403 HUMAN_APPROVAL_REQUIRED`;
  6b. (K7, không hồi quy) cùng phiên external JWT vẫn duyệt được deploy approval, GitOps
     approval, vẫn quản lý được tool secret, và vẫn duyệt được approval của một external-action
     tool không `humanOnly` — như trước epic;
  7. (K7) phiên có claim `act` (impersonation) của một admin ⇒ `403 HUMAN_APPROVAL_REQUIRED` cho
     `createApiKey`, và bị từ chối ở deploy, GitOps, tool secret; đơn vị: `approvalDeciderFromAuth`
     với `raw.act` ⇒ `api_key`.
- **Đột biến:** bỏ `&& !auth?.delegatedBy` ⇒ ca 1, 4 đỏ; bỏ `&& !isImpersonated(auth)` ⇒ ca 7
  đỏ; đổi `!isLocalHumanDecider(decider)` về `decider?.kind !== 'human'` ở `executeApproved` ⇒
  ca 6 đỏ; bỏ dòng đặt `externalIssuer` ở `auth.ts` ⇒ ca 6 đỏ; cho `approvalDeciderFromAuth` trả
  `api_key` với external JWT ⇒ ca 6b đỏ.
- **Xong khi:** xanh; `g2-governed-capabilities.test.ts`, `signatures.test.ts` xanh; test deploy,
  GitOps, tool secret nào đang dùng phiên **impersonation** làm người duyệt thì mã hoá hành vi
  K7 đảo ⇒ sửa và liệt kê. Test dùng phiên external JWT ở ba nơi đó phải xanh **không sửa**.

### S1-T7 · Promotion dùng chung Human decider

- **File:** `apps/cms/src/routes/agent.ts` (handler `:394-420`). Vùng dòng này thuộc E03 theo
  `portfolio.md` §3.4; **điều phối đã cho phép** sửa đúng một phép kiểm (review-log C8).
- **Test:** thêm một ca vào test route promotion hiện có (tìm bằng
  `grep -rl "promotions" apps/cms/src/routes/__tests__`): principal `delegatedBy` ⇒
  `403 HUMAN_APPROVAL_REQUIRED`; phiên admin ⇒ như cũ.
- **Xong khi:** xanh.

### S1-T8 · Khám phá: `humanOnly` ở `GET /agent/tools` + kiểu SDK

- **File:** `apps/cms/src/services/tool-registry-service.ts` (**chỉ** bước cuối của `listTools`,
  `:230-265`; `coreTool` và `getTool` không đổi — review-log C4);
  `packages/sdk/src/types.ts` (`:106` vùng `AgentToolDefinition`).
- **Làm:** design §4.5.
- **Test:** thêm vào test của tool registry (tìm bằng `grep -rl "ToolRegistryService"
  apps/cms/src --include=*.test.ts`):
  1. `createApiKey` ⇒ `humanOnly: true`, `riskPolicy.approvalPolicy: 'human_required'`;
  2. `listItems` ⇒ `humanOnly: false`;
  3. override của site đặt `riskPolicy.approvalPolicy: 'none'` cho `createApiKey` ⇒ response
     vẫn `humanOnly: true`, `human_required`;
  4. mọi tool trong response có `humanOnly` kiểu boolean;
  5. override của site đặt `level: 'blocked'` cho `createApiKey` ⇒ response giữ `blocked`,
     `humanOnly: true` (review-log C5);
  6. `getTool('probeHumanOnly')` trả `riskPolicy.level` **không** bị nâng (`safe`) — khoá C4;
  7. `createCdcSubscription`, `createIntent` ⇒ `humanOnly: true`.
- **Xong khi:** xanh; `pnpm -F @lumibase/sdk build` (hoặc typecheck) xanh.

### S1-T9 · Docs + CHANGELOG của slice 1 (cùng PR hợp đồng)

- **File:** `CHANGELOG.md` (mục Unreleased: 6 dòng ở design §4.7, đánh dấu **Changed/Security**);
  `docs/en/ai-skills.md` + `docs/vi/ai-skills.md` (mục "Human-only skills": định nghĩa, cách khai
  `humanOnly: true`, bảng bảo đảm ở requirements §"Hợp đồng cho epic khác", danh sách tên sinh từ
  `GET /agent/tools`); `docs/en/features/agent-harness-layer.md` + bản `vi` (ai duyệt được gì);
  `docs/{en,vi}/api/hono-api-spec.md` (mã `HUMAN_APPROVAL_REQUIRED` ở hai route decide, trường
  `humanOnly` ở `/agent/tools`); `docs/en/mcp/governed-tool-contract.md` + bản `vi` nếu nó mô tả
  ai duyệt.
- **Làm:** theo quy trình i18n trong `CLAUDE.md` (kiểm `sourceLang` từng file trước khi sửa;
  `parity` → `verify` → `stamp-pair --verified` → `detect` → bỏ artefact).
- **Xong khi:** `pnpm docs:i18n:detect` báo các cặp đã sửa up-to-date; upgrade note nêu rõ mục
  2 của §4.7 (API key không còn duyệt được).

### S1-T10 · 🔒 `createCdcSubscription`, `createIntent` là human-only (Req 1.13, review-log C7)

- **File:** `apps/cms/src/services/ai-harness.ts` (`:2007`, `:2696`).
- **Test:** thêm vào `human-only-gate.db.integration.test.ts`: với grant L4 cho `intents:write` /
  `cdc:manage`, hai skill ⇒ `pending_approval` + `human_required`, handler không gọi; reviewer
  agent ⇒ `HUMAN_ONLY`; `listIntents` và skill đọc CDC không đổi.
- **Đột biến:** bỏ `humanOnly: true` trên từng skill ⇒ ca tương ứng đỏ (handler chạy ở L4).
- **Xong khi:** xanh; test có sẵn nào cho hai skill này tự chạy ở L4 ⇒ sửa và liệt kê.

### S1-T11 · 🔒 Decider không có `userId` bị từ chối tường minh; reviewer ghi `null` (Req 1.9, 1.9b, C10a)

- **File:** `apps/cms/src/routes/agent.ts` (`:1088`, `:1216`, `:1264`); `apps/cms/src/routes/ai.ts`
  (`:792`); `apps/cms/src/services/ai-harness.ts` (kiểu `userId` của `executeApproved`,
  `rejectApproval`).
- **Test (DB thật, mỗi route một nhóm):**
  1. `/agent/approvals/:id/decide`, API key scope organization, approval **thường** (`updateItem`):
     `approved` ⇒ `403 HUMAN_APPROVAL_REQUIRED`; `rejected` ⇒ `403`; sau mỗi lần dòng
     `agent_approvals` và `ai_approvals` vẫn `pending`, `decided_by` null, run `awaiting_approval`,
     không tool call mới; không có `500`;
  2. cùng bốn khẳng định cho `/ai/approvals/:id/decide`;
  3. cùng hai route với approval human-only ⇒ 403 như cũ;
  4. `/agent/approvals/:id/agent-decide`, reviewer là API key (không `userId`), approval thường,
     đủ confidence ⇒ `decided`, action chạy một lần, `decided_by = null`,
     `approver_type = 'agent'`, `approver_run_id` = run của reviewer;
  5. reviewer có `userId` ⇒ `decided_by` = user đó (như cũ);
  6. principal có `userId` nhưng `delegatedBy`: `rejected` approval human-only ⇒ `200` (K6 còn
     nguyên).
- **Đột biến:** (a) bỏ phép kiểm `!auth.userId` ở từng route ⇒ ca 1 / ca 2 đỏ (500 hoặc dòng đổi);
  (b) khôi phục `'agent-reviewer'` ⇒ ca 4 đỏ.
- **Xong khi:** xanh; ca h của S1-T5 (reject bằng API key ⇒ 200) đổi thành principal `delegatedBy`
  như implementer đã làm; `B333` không ghi vào backlog nữa.

**Điều kiện xong của Slice 1:** S1-T1…T11 xanh; bảng đột biến đầy đủ trong
báo cáo; `pnpm -F @lumibase/cms test` và `pnpm typecheck` xanh toàn bộ; E01 khai được
`humanOnly: true` trên một skill ở file module của mình và nhận đủ bảng bảo đảm mà không sửa
`ai-harness.ts`.

---

## Slice 2 — Hết hạn (Req 2 · B171 · D2)

### S2-T1 · `ApprovalPolicyService`: đọc/ghi TTL, hàm thuần

- **File:** mới `apps/cms/src/services/approval-policy-service.ts`.
- **Làm:** design §5.2 (`parseApprovalTtl`, `validateApprovalSettings`, `approvalDeadline`,
  `getTtl`, `setTtl` có `SELECT … FOR UPDATE` + `activity` trước/sau, `describe`).
- **Test:** mới `apps/cms/src/services/__tests__/approval-policy.property.test.ts` (thuần): bảng
  đọc ở design §5.2 cho mọi dạng giá trị (fast-check: số bất kỳ, chuỗi, mảng, object); bất biến
  "kết quả hoặc là `null` có chủ ý, hoặc nằm trong `[1, 2160]`"; `storedInvalid` đúng khi và chỉ
  khi có field mà không hợp lệ. Và `approval-policy.db.integration.test.ts`:
  1. site không có setting ⇒ 168/`default`;
  2. `setTtl(72)` ⇒ đọc lại 72/`site`; dòng `activity` có `before.ttlHours = 168`, `after = 72`;
  3. setting có field anh em (`{ ttlHours: 24, x: 1 }`) ⇒ sau `setTtl(48)` field `x` còn nguyên;
  4. `setTtl(0)`, `setTtl(1.5)`, `setTtl(2161)` ⇒ ném lỗi mã `APPROVAL_TTL_INVALID`, không ghi;
  5. hai `setTtl` đồng thời ⇒ hai dòng `activity`, `before` của cái sau = `after` của cái trước;
  6. hai site: `setTtl` ở A không đổi B.
- **Xong khi:** xanh.

### S2-T2 · 🔒 Validator trên đường settings chung

- **File:** `apps/cms/src/services/settings-write-guard.ts` (`:28-32`, `:113`).
- **Làm:** design §5.2 (thêm key vào map, đổi tên map).
- **Test:** thêm vào test của `settings-write-guard` (tìm bằng grep): `assertSettingWritable('agentApprovals', { ttlHours: 999999 })`
  ⇒ `SETTING_INVALID`; `{ ttlHours: 24 }` và `{ ttlHours: null }` ⇒ qua; qua route thật
  `PUT /api/v1/settings` ⇒ `400`.
- **Đột biến:** bỏ dòng thêm vào map ⇒ test đỏ.
- **Xong khi:** xanh; các test quota setting có sẵn xanh không sửa.

### S2-T3 · 🔒 Ghi `expires_at` lúc park + điều kiện hạn trong claim và reject

- **File:** `apps/cms/src/services/ai-harness.ts` (`:3936-3968`, `:4350-4352`, `:4649-4651`,
  `:4667-4692`, `:5087-5101`); `apps/cms/src/routes/agent.ts` (`:1175-1177`, `:1221-1229`
  `DECIDE_REFUSAL_STATUS`, `:1291-1304`); `apps/cms/src/routes/ai.ts` (`:850-862`);
  `apps/cms/src/services/reviewer-service.ts` (`:140-142`).
- **Làm:** design §5.3, §5.4, §5.6.
- **Test:** mới `apps/cms/src/services/__tests__/approval-expiry.db.integration.test.ts`
  1. park với site mặc định ⇒ `expires_at` trong `now + 168h ± 5s`;
  2. site `ttlHours: 2` ⇒ `+2h`; site `ttlHours: null` ⇒ `expires_at` null;
  3. setting hỏng (`"abc"`) ⇒ `+168h` (không null);
  4. dòng có `expires_at` trong quá khứ (sửa tay), sweeper **chưa** chạy: `executeApproved` ⇒
     `denied` `code: 'EXPIRED'`, handler không gọi, dòng vẫn `pending`; route `/agent/…/decide`
     `approved` ⇒ `409 EXPIRED`; `rejected` ⇒ `409 EXPIRED`; `/ai/…/decide` ⇒ `403` `code: 'EXPIRED'`;
     reviewer ⇒ `409 EXPIRED`;
  5. **TOCTOU:** stub để phép đọc hạn ở `:4350`/`:4649` thấy "chưa hết hạn" còn câu claim chạy
     với `now` sau hạn (tiêm đồng hồ vào harness, hoặc đặt `expires_at` giữa hai bước bằng hook
     của test) ⇒ claim khớp 0 dòng, handler không gọi, kết quả `EXPIRED`;
  6. dòng `expires_at` null (kiểu cũ) ⇒ duyệt được bình thường, bất kể tuổi (D2);
  7. claim lấy trước hạn, handler ngủ qua hạn ⇒ `approved`.
- **Đột biến:** (a) bỏ `expiresAt` khỏi insert ⇒ ca 1 đỏ; (b) bỏ điều kiện hạn khỏi câu claim ⇒
  ca 5 đỏ; (c) bỏ điều kiện hạn khỏi câu reject ⇒ ca 4 (`rejected`) đỏ khi gọi thẳng
  `rejectApproval`; (d) đổi "sai ⇒ mặc định" thành "sai ⇒ null" ⇒ ca 3 đỏ.
- **Xong khi:** xanh; `ai-harness-item-impact.db.integration.test.ts` (đang phủ `409 EXPIRED`),
  `g1-approval-concurrency.db.integration.test.ts` xanh không sửa.

### S2-T4 · 🔒 Sweeper `sweepExpiredApprovals`

- **File:** `apps/cms/src/services/approval-claim-sweeper.ts`.
- **Làm:** design §5.5 (chưa có phần notify — đó là S3-T1).
- **Test:** mới `apps/cms/src/services/__tests__/approval-expiry-sweeper.db.integration.test.ts`
  1. một approval quá hạn ⇒ sau sweep: `agent_approvals.status = 'expired'`, `ai_approvals.status = 'expired'`,
     tool call `denied`, run `failed` với `metrics.stopReason = 'approval_expired'`, một dòng
     `activity` `approval.expired`;
  2. chưa tới hạn ⇒ không đổi gì;
  3. `expires_at` null ⇒ không đổi gì, kể cả `created_at` rất cũ (D2);
  4. dòng `deciding` quá hạn ⇒ không đổi; dòng `kind = 'question'|'veto'|'promotion'` quá hạn ⇒
     sweeper này không đụng;
  5. run có hai approval, một quá hạn một chưa ⇒ approval kia `pending`, run vẫn
     `awaiting_approval`; khi cái thứ hai hết hạn ⇒ run `failed`;
  6. **đua thật trên Postgres:** `Promise.all([executeApproved(...), sweepExpiredApprovals(...)])`
     trên dòng vừa tới hạn, lặp 50 lần ⇒ mỗi lần **đúng một** trong hai xảy ra: hoặc handler chạy
     đúng một lần và dòng `approved`, hoặc handler không chạy và dòng `expired`; không bao giờ cả
     hai, không bao giờ `expired` mà handler đã chạy;
  7. hai site, `scope` chỉ gồm A ⇒ dòng quá hạn của B không đổi;
  8. hai sweep song song ⇒ một dòng `activity`, không lỗi;
  9. sau khi run `failed`/`approval_expired`: chạy một lượt dispatcher cho goal đó ⇒ không có
     run mới tự sinh quá chính sách retry bình thường của goal (đo giả định 2 ở design §16; nếu
     đỏ, đổi sang `cancelled` và ghi review-log);
  10. một dòng làm transaction ném (tiêm lỗi) ⇒ dòng đó rollback nguyên vẹn (`pending`), dòng
      khác vẫn được xử lý, hàm không ném.
- **Đột biến:** (a) bỏ `kind = 'approval'` ⇒ ca 4 đỏ; (b) bỏ `status = 'pending'` ⇒ ca 4
  (`deciding`) và ca 6 đỏ; (c) bỏ `expires_at <= now` ⇒ ca 2, 3 đỏ; (d) bỏ bước kiểm "còn
  approval khác" ⇒ ca 5 đỏ; (e) bỏ lọc `scope` ⇒ ca 7 đỏ.
- **Xong khi:** xanh; `g1-claim-sweeper.db.integration.test.ts` xanh không sửa.

### S2-T5 · Lên lịch sweeper trên hai runtime

- **File:** `apps/cms/src/serve.ts` (cạnh `:686-693`), `apps/cms/src/cloudflare.ts` (cạnh
  `:283-296`) — file của E07, mỗi file một khối; báo điều phối.
- **Test:** nếu có test parity cron (`apps/cms/src/cloudflare-cron-parity.ts` và test của nó),
  thêm `approval-expiry-sweep` vào danh sách; nếu không, một test wiring khẳng định cả hai file
  import `sweepExpiredApprovals`.
- **Xong khi:** xanh; log dùng tiền tố `[approval-expiry-sweep]`.

### S2-T6 · Reject và reopen với hạn

- **File:** `apps/cms/src/routes/agent.ts` (`:1291-1304`, `:1393-1407`).
- **Test:** thêm vào `approval-expiry.db.integration.test.ts`:
  1. reopen dòng `failed` ⇒ `pending` với `expires_at = now + TTL hiện tại`; site `null` ⇒ null;
  2. reopen dòng `expired` ⇒ `409` (Req 2.8);
  3. reject dòng không có legacy, đã quá hạn ⇒ `409 EXPIRED`.
- **Xong khi:** xanh; `veto-reopen.db.integration.test.ts` xanh không sửa.

### S2-T7 · 🔒 Route `GET`/`PUT /agent/approvals/policy`

- **File:** `apps/cms/src/routes/agent.ts` (hai route mới ngay sau `GET /approvals` `:894-923`).
- **Làm:** design §5.7.
- **Test:** mới `apps/cms/src/routes/__tests__/agent-approvals-policy.db.integration.test.ts`
  1. `GET` admin ⇒ hình dạng đúng; số đếm khớp dữ liệu seed (1 pending có hạn, 1 không hạn, 1
     expired);
  2. `PUT { ttlHours: 72 }` admin phiên ⇒ `200`; `GET` sau đó `72`/`site`;
  3. `PUT` bằng API key scope organization ⇒ `403 HUMAN_APPROVAL_REQUIRED`, không ghi;
  4. `PUT { ttlHours: 0 }` ⇒ `400 APPROVAL_TTL_INVALID`;
  5. non-admin ⇒ `403 CONTROL_PLANE_FORBIDDEN` cho cả hai;
  6. approval quá hạn 20 phút vẫn `pending` ⇒ `findings` có `APPROVAL_SWEEP_OVERDUE`;
  7. hai site: `GET` của A không đếm dòng của B;
  8. `GET /agent/approvals/policy` không bị route khác nuốt (trả policy, không phải 404/list).
- **Đột biến:** bỏ phép kiểm Human decider ở `PUT` ⇒ ca 3 đỏ.
- **Xong khi:** xanh; `agent-approvals-list.db.integration.test.ts` xanh không sửa.

### S2-T8 · Skill `getApprovalPolicy`, `setApprovalTtl`

- **File:** mới `apps/cms/src/modules/approvals/skills.ts`; `apps/cms/src/services/ai-harness.ts`
  (một dòng `Object.assign`, cạnh `:2781-2784`); `packages/contracts/src/agent-tools/` (khối E02
  cuối file); `packages/ai-skills/src/skills.ts` (khối E02 cuối file — file của E01, chỉ thêm).
- **Test:** mới `apps/cms/src/modules/approvals/__tests__/skills.db.integration.test.ts`
  1. `getApprovalPolicy` với `config:read` ⇒ `executed`, dữ liệu trùng `GET …/policy`;
  2. `setApprovalTtl { ttlHours: 72, reason }` ⇒ `pending_approval`, dòng `human_required`, TTL
     chưa đổi;
  3. `setApprovalTtl { ttlHours: 0 }` ⇒ `denied` `VALIDATION`, không park;
  4. reviewer agent / API key duyệt ⇒ bị từ chối (slice 1); người duyệt ⇒ TTL = 72, `activity`
     có `actorUserId` = người duyệt và `approvalId`;
  5. sau (4): `getApprovalPolicy` ⇒ `ttlHours: 72`, `findings: []` (Verify);
  6. hai site: skill chạy ở A không đổi B;
  7. test đồng bộ registry/contracts sẵn có xanh (bắt thiếu schema).
- **Xong khi:** xanh.

### S2-T9 · Rollback bằng cấu hình (Req 7.2)

- **Test:** thêm vào `approval-expiry.db.integration.test.ts`: TTL 24 → park A → TTL `null` →
  park B → TTL 24 → park C ⇒ A có hạn `+24h` tính từ lúc park A, B null, C có hạn; không dòng nào
  mất; sweep chỉ hết hạn A/C khi tới hạn của chúng.
- **Xong khi:** xanh.

**Điều kiện xong của Slice 2:** mọi task xanh, bảng đột biến đầy đủ, `pnpm -F @lumibase/cms test`
và `pnpm typecheck` xanh; không file migration mới.

---

## Slice 3 — Báo trước + Studio (Req 3)

### S3-T1 · Notification "sắp hết hạn"

- **File:** `apps/cms/src/services/approval-claim-sweeper.ts`; `serve.ts`, `cloudflare.ts` (truyền
  `notify` dựng từ `emitAgentNotification`).
- **Làm:** design §6.
- **Test:** thêm vào `approval-expiry-sweeper.db.integration.test.ts`: TTL 168h còn 23h ⇒ một
  `activity` `approval.expiring` + `notify` gọi một lần; sweep lần hai ⇒ không thêm; TTL 2h còn
  90 phút ⇒ chưa báo, còn 50 phút ⇒ báo; `expires_at` null ⇒ không bao giờ; `notify` ném ⇒ sweep
  vẫn xong.
- **Xong khi:** xanh.

### S3-T2 · Mission Control: đếm ngược, nhãn human-only, `expired`

- **File:** `apps/studio/src/modules/mission-control/{use-inbox.ts,inbox.tsx,inbox-page.tsx,api.ts,mission-control-i18n.ts}`;
  `apps/studio/src/modules/settings/agent-harness-page.tsx`.
- **Test:** thêm vào `apps/studio/src/modules/mission-control/__tests__/`: approval có `expiresAt`
  hiện `Countdown` và xếp trước approval không hạn; `approvalPolicy: 'human_required'` hiện nhãn;
  bảng ở agent-harness hiện dòng `expired` kèm lý do.
- **Xong khi:** `pnpm -F @lumibase/studio test` và typecheck xanh; ảnh chụp trước/sau trong báo cáo.

### S3-T3 · Mission Control: đổi TTL

- **File:** `apps/studio/src/modules/mission-control/{rollout-flags.tsx,api.ts,mission-control-i18n.ts}`.
- **Test:** nhập 72 → Save gọi `PUT …/policy` đúng body; tick "No expiry" gửi `null`; lỗi `400`
  hiện thông điệp; `findings` hiện cảnh báo.
- **Xong khi:** xanh; rà soát DoD §2d ghi vào báo cáo.

---

## Slice 4 — Publish gate có LLM (Req 4 · B183)

### S4-T1 · 🔒 Nối `llm` vào `publishArtifact` + giới hạn judge

- **File:** `apps/cms/src/services/agent-artifact-service.ts` (`:37-40`, `:137`);
  `apps/cms/src/routes/agent.ts` (`:1466-1477` — vùng E03, báo điều phối);
  `apps/cms/src/services/constitution-service.ts` (`:510`).
- **Làm:** design §7.
- **Test:** mới `apps/cms/src/services/__tests__/artifact-publish-llm-judge.db.integration.test.ts`,
  constitution active có một `llm_judge` blocking, provider stub:
  1. stub trả `PASS` ⇒ publish được, stub được gọi đúng một lần;
  2. stub trả `FAIL …` ⇒ `allowed: false`, thông điệp có lý do;
  3. không truyền `llm` ⇒ bị chặn với `LLM_NOT_CONFIGURED` (như hôm nay);
  4. nội dung 48 001 ký tự ⇒ bị chặn `LLM_JUDGE_CONTENT_TOO_LARGE`, stub **không** được gọi;
     vi phạm đặt ở ký tự cuối của nội dung 47 000 ký tự ⇒ stub nhận đủ nội dung (khẳng định trên
     tham số stub);
  5. `overrideReason` ⇒ publish được trong mọi ca trên, metadata ghi `constitutionOverridden`;
  6. stub ném ⇒ bị chặn (fail closed);
  7. route: quota hết ⇒ response quota có cấu trúc, không `500`.
- **Đột biến:** (a) bỏ truyền `llm` ⇒ ca 1 đỏ; (b) khôi phục `.slice(0, 6000)` ⇒ ca 4 đỏ.
- **Xong khi:** xanh; test constitution có sẵn xanh (ca nào dựa vào cắt 6000 ⇒ sửa và liệt kê).

---

## Slice 5 — Provider lạ báo lỗi (Req 5 · B186)

### S5-T1 · `createRawLLMProvider` + ánh xạ lỗi

- **File:** `apps/cms/src/services/llm-provider.ts` (`:1134-1212`); nơi bắt lỗi của `POST /ai/chat`
  trong `apps/cms/src/routes/ai.ts` và của `apps/cms/src/services/ai-chat-run-worker.ts`.
- **Làm:** design §8.
- **Test:** sửa/thêm trong `apps/cms/src/services/__tests__/llm-provider.test.ts`:
  1. không đặt / `''` / `'  '` / `'echo'` ⇒ `EchoProvider`, `chat` trả lời như hôm nay;
  2. `'opnai'` ⇒ dựng không ném; `chat()` reject `code: 'LLM_NOT_CONFIGURED'`, thông điệp có
     `opnai` và danh sách tên hợp lệ;
  3. mỗi tên hợp lệ thiếu credential ⇒ reject `LLM_NOT_CONFIGURED`, thông điệp nêu đúng tên biến;
  4. thông điệp không chứa giá trị của biến `*_KEY`/`*_TOKEN` nào (đặt key khác vào env rồi
     khẳng định chuỗi đó vắng mặt);
  5. `resolveLLMProvider` khi resolver trả null ⇒ echo;
  6. route `/ai/chat` với `LLM_PROVIDER=opnai` ⇒ `503 LLM_NOT_CONFIGURED`; không đặt ⇒ `200` echo
     (khoá "local dev không đổi").
- **Test có sẵn phải sửa (đã biết):** các ca trong `llm-provider.test.ts` đang khẳng định "thiếu
  key ⇒ echo". Liệt kê từng ca trong báo cáo.
- **Xong khi:** xanh; `pnpm dev` không env khởi động và Copilot trả lời echo (ghi lệnh + kết quả).

---

## Slice 6 — B207, B197 (Req 6)

### S6-T1 · 🔒 Requester không admin trả lời câu hỏi của mình

- **File:** `apps/cms/src/middleware/control-plane-access-guard.ts`;
  `apps/cms/src/routes/agent.ts` (`:999-1005`, chú thích `:944-949`);
  `apps/cms/src/__tests__/security-guards.wiring.test.ts` (file E03 — thêm assertion).
- **Làm:** design §9.
- **Test:** mới `apps/cms/src/routes/__tests__/agent-question-requester.db.integration.test.ts`,
  request qua app đầy đủ (có guard):
  1. editor là requester ⇒ `GET /agent/questions/:id` `200`, `POST …/answer` `200`, run resume;
  2. editor khác (không phải requester) ⇒ `GET` `404`, `answer` `403`;
  3. cùng editor requester ⇒ `GET /agent/questions`, `GET /agent/approvals`,
     `POST /agent/approvals/:id/decide`, `GET /agent/runs` ⇒ `403 CONTROL_PLANE_FORBIDDEN`;
  4. API key của requester, phiên frontend, anonymous, principal `delegatedBy` ⇒ `403` ở guard;
  5. question của site B gọi dưới site A ⇒ `404`;
  6. đường dẫn biến thể (`/questions/x/answer/extra`, `/questions//answer`, method khác) ⇒ vẫn
     bị guard chặn;
  7. requester đã bị gỡ khỏi site ⇒ `403`/`409 REQUESTER_REVOKED` như Req 2.5 của `agent-ask-user`.
- **Đột biến:** (a) bỏ `questionAnswerer` ở `GET` ⇒ ca 2 đỏ; (b) nới regex thành prefix
  `/agent/questions` ⇒ ca 3 (`GET /agent/questions`) đỏ; (c) bỏ điều kiện "không `apiKeyId`" ⇒
  ca 4 đỏ.
- **Xong khi:** xanh; rà soát DoD §2c ghi vào báo cáo; cập nhật `B207` → `done` trong backlog.

### S6-T2 · UUIDv7 cho approval mới

- **File:** `apps/cms/src/services/ai-harness.ts` (`:3941`, `:3953`, `:4157`).
- **Test:** thêm vào `approval-expiry.db.integration.test.ts`: id của cả hai dòng khớp định dạng
  UUIDv7 (version nibble `7`), hai approval park liên tiếp có id tăng dần; vòng park → decide qua
  `/agent/…/decide` và `/ai/…/decide` với id mới chạy được; dòng seed id nanoid cũ vẫn decide được.
- **Xong khi:** xanh; `B197` → `done`.

---

## Slice 7 — Docs, runbook, DoD (Req 7)

### S7-T1 · Docs song ngữ + Agent runbook

- **File:** `docs/{en,vi}/features/agent-harness-layer.md` (mục "Approvals: human-only and expiry",
  "Upgrade notes", "Agent runbook" theo design §14); `docs/{en,vi}/api/hono-api-spec.md` (hai
  route policy, mã `EXPIRED`/`HUMAN_APPROVAL_REQUIRED`/`APPROVAL_TTL_INVALID`/`LLM_NOT_CONFIGURED`,
  ngoại lệ guard của question); `docs/{en,vi}/ai-skills.md` (hai skill mới);
  `docs/{en,vi}/data-model.md` (ý nghĩa `expires_at`, `approval_policy = 'human_required'`,
  setting `agentApprovals`) — các file dùng chung: **chỉ thêm dòng**.
- **Làm:** quy trình i18n trong `CLAUDE.md`, kiểm `sourceLang` từng file.
- **Xong khi:** `pnpm docs:i18n:detect` sạch cho các cặp đã sửa; runbook có đủ 7 dòng với tên
  tool/endpoint thật.

### S7-T2 · CHANGELOG, backlog, Setup Impact

- **File:** `CHANGELOG.md`; `.kiro/steering/out-of-scope-backlog.md` (B171, B183, B186, B197,
  B207 → `done` với tên test; thêm `B330` reject không kết thúc run, `B331` LLM cho
  `autonomousPublishHold`, `B332` UI trả lời câu hỏi cho non-admin, và mọi phát hiện ngoài phạm vi khác); `.kiro/specs/admin-setup-wizard/setup-impact.md`
  (dòng `590`, `591` — số xác nhận bằng `pnpm registry:check`).
- **Xong khi:** DoD `.kiro/steering/definition-of-done.md` rà đủ §1–§7, kết quả từng mục trong
  báo cáo; cập nhật `Status` đầu `requirements.md`.

---

## Đường cắt (bỏ trước → bỏ sau khi thiếu thời gian)

1. S6-T1 (B207) — mức `low`, đụng guard và vùng dòng của E03.
2. S6-T2 (B197) — quy ước id, không ai chờ.
3. S3-T1 (notification báo trước) — đếm ngược ở inbox vẫn còn.
4. S5-T1 (B186) — độc lập, đổi hành vi nhìn thấy được.
5. S4-T1 (B183) — độc lập, cần OD-3.
6. S3-T3 (UI đổi TTL) — vẫn đổi được bằng REST/skill.
7. S3-T2 (đếm ngược) — bỏ cuối cùng trong nhóm Studio.
8. S2-T8 (skill) — **không nên cắt**: thiếu nó thì hợp đồng "Modify/Verify qua skill" không đạt.

**Không bao giờ cắt:** Slice 1 (trừ S1-T7), S2-T1…T7, S2-T9, S7 phần của những gì đã merge.
Cái gì bị cắt thì giữ dòng backlog ở `open` và ghi vào báo cáo.

## Báo cáo của implementer (mẫu bắt buộc)

- Lệnh đã chạy và kết quả thật (số test xanh/đỏ); phần chưa chạy ghi "chưa chạy".
- Bảng đột biến: task · đột biến · test đỏ.
- Test có sẵn đã sửa: file · ca · vì sao hành vi cũ bị đổi có chủ ý.
- Các giả định 1–7 ở design §16: từng cái đúng/sai, bằng chứng.
- File của epic khác đã đụng (`serve.ts`, `cloudflare.ts`, `routes/agent.ts` ngoài `/approvals/*`
  và `/questions/:id/answer`, `packages/ai-skills/src/skills.ts`, `security-guards.wiring.test.ts`)
  và điều phối đã đồng ý chưa.

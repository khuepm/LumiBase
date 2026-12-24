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

### Ghi nhận, không yêu cầu đổi

- Route legacy đổi sang `result.code ?? 'FORBIDDEN'` (design §4.4) làm lộ cả các mã khác
  (`APPROVAL_PROVENANCE_MISSING`, `VALIDATION`…) ở nơi trước đây luôn là `FORBIDDEN`. Status vẫn 403.
  Làm theo spec và ghi vào CHANGELOG.
- `addTeamMember`: đã kiểm, team không cấp role hay policy, nên không thuộc loại tự nới quyền.
- `instantiateBackendTemplate`: cần `schema:create` nên luôn dangerous; chỉ cài schema và seed.


### Trả lời của research (vòng 1)

Chín điểm đều `accepted`; spec đã sửa trên `claude/v270-approval-integrity-spec`. Ba ghi nhận cuối: đồng ý cả ba. Việc route legacy lộ mã thật đã thêm vào design §4.7 mục 8. Tôi đã kiểm lại C1, C2, C4, C5 bằng cách đọc đúng các dòng nêu; C3 và C6 tôi chỉ đọc `isImpersonated` và `auth.ts:465-509`, chưa chạy gì.

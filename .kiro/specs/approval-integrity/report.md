# Báo cáo implementer — `approval-integrity` (v2.7.0 · E02)

Phạm vi: slice 1–7, gồm S1-T11 (C10a). Reviewer đã `accepted` slice 1 tại `2ec046ec` và phần còn lại tại `4d6ca725`.
Lý do từng lựa chọn, bảng đột biến theo slice và các điểm lệch spec: `review-log.md`.

## Lệnh và kết quả

| Lệnh | Kết quả |
|---|---|
| `pnpm exec turbo run typecheck` | 26/26 |
| Suite CMS đầy đủ, có `DATABASE_URL`, 3 shard, mỗi shard một database mới (94 migration), tại `8469e4250` | 12 089 đạt, 32 bỏ qua, **3 đỏ** |
| 2 trong 3 đỏ: `generation-quota.ledger.test.ts` | Hai ca khẳng định fallback echo mà B186 bỏ có chủ ý. Đã sửa ca; chạy lại file: đạt |
| 1 trong 3 đỏ: `golden-path.e2e.test.ts` | Cần biến môi trường của job CI. Chạy lại với các biến đó: đạt. Cũng đỏ trên commit gốc trong môi trường của reviewer |
| Sau lượt suite đó chỉ đổi | docs, file test ledger ở trên, và class CSS ở `inbox.tsx`. **Suite CMS chưa chạy lại toàn bộ sau các đổi này** |
| `pnpm -F @lumibase/contracts test` · `sdk` · `mcp-server` | 433 · 324 · 394 đạt |
| Suite Studio (`vitest run`) | 1 676 đạt; typecheck sạch |
| `packages/ai-skills` | Không có script test; typecheck nằm trong 26/26 |
| `pnpm registry:check` | Đạt |
| `docs:i18n:parity` / `verify` / `stamp-pair --verified` cho 7 cặp | Đạt. `detect` còn báo cũ `README.md` và `features/studio-dashboard.md`, hai cặp epic này không đụng |

Chạy thật (`serve.ts` trên Node, PostgreSQL, Redis, Studio qua Vite, Chromium):

- `LLM_PROVIDER` không đặt: server lên, `POST /ai/chat` trả lời bằng stub (`200`).
- Copilot đề xuất xoá collection: ba approval park với id UUIDv7, hạn 168 giờ, `human_required`.
- Một approval đặt quá hạn bằng tay: cron 5 phút thật chuyển nó sang `expired`, run sang `failed` với
  `approval_expired`, và ghi `approval.expired`.
- Ảnh trước/sau của inbox và Overview đã chụp trên cùng dữ liệu; không đưa vào repo. Ảnh lộ một lỗi mà test không thấy
  (nhãn và đếm ngược bị ngắt giữa dòng), đã sửa.

**Chưa chạy:** `wrangler dev` và runtime Workers thật (cron ở đó chỉ được phủ bằng test); provider LLM thật; job
`db-integration` và e2e của CI nguyên bản, ngoài `golden-path`.

## Đột biến

| Task | Đột biến | Kết quả |
|---|---|---|
| Slice 1 | 27, bảng trong `review-log.md` | 26 đỏ; 1 không đỏ đúng như `tasks.md` dự báo (`!humanOnly &&` ở L3, thừa vì trần L2) |
| Slice 2 | 23 | 23 đỏ (ba cái lúc đầu sống sót: reject thẳng, `kind` khi reopen, khoá run; đã siết test) |
| Slice 3–6 | 18 | 18 đỏ |
| S1-T11 | 3 | 3 đỏ |

Phần Studio của slice 3 không có kiểm đột biến. Tên provider có khoảng trắng (quota) có test, không có đột biến.

## Test có sẵn đã sửa

| File | Ca · vì sao |
|---|---|
| `ai-integration`, `ai-harness-approval.property`, `ai-harness-failure-pending.property`, `g1-approval-concurrency.db`, `g1-claim-sweeper.db`, `g1-failed-outcome.db` | Skill trong test nay chỉ người duyệt, nên truyền decider là người. Khẳng định giữ nguyên |
| `g1-approval-execution` | Connector token: 409 thành `403 HUMAN_APPROVAL_REQUIRED`; ca "approval thường" dùng `createCollection` vì `deleteCollection` nay chỉ người duyệt |
| `llm-provider` | Ba ca "thiếu key ⇒ echo" (chung, NVIDIA, Vertex) thay bằng bảng `LLM_NOT_CONFIGURED` (B186) |
| `generation-quota.ledger` | Hai cấu hình (thiếu key, tên lạ) chuyển từ "echo miễn phí" sang "từ chối với `LLM_NOT_CONFIGURED`, không chạm quota" (B186) |
| `agent-harness-approvals-recovery` (Studio) | Mock theo URL mới `?status=all`; thêm một ca |
| `http-tools-list.json`, `canonical-agent-tool-schemas.json` (golden của mcp-server) | Thêm hai tool mới, không đổi tool có sẵn |
| `security-guards.wiring`, `auth-mcp-oauth-principal`, `chat-agent.db`, `gitops-schema`, `deployments-environments` | Thêm ca cho guard, external issuer và phiên đóng vai người khác |

## Giả định §16

| # | Kết quả |
|---|---|
| 1 | Đúng: override `agent_tools` đè được `riskPolicy`, nên gate không đọc nó cho human-only (C4; `human-only-gate.db`) |
| 2 | Đúng: goal bị chặn `RUN_FAILED`, không có run mới (`approval-expiry-sweeper.db`, dispatcher thật) |
| 3 | **Sai một phần**: chat và worker đã ánh xạ lỗi provider qua `publicLLMFailure`; chỉ thiếu mã `LLM_NOT_CONFIGURED`, thêm ở đó |
| 4 | Đúng: request qua toàn bộ `app` với phiên thật của người không phải admin tới được handler (`agent-question-requester.db`) |
| 5 | Đúng ở hai route decide; id cũ vẫn dùng được (`approval-expiry.db`) |
| 6 | Đúng theo mã guard (chỉ key scope organization hoặc `userId` được xét admin). Test ở tầng route cho key scope site: `403 FORBIDDEN`; **chưa có test riêng qua toàn bộ app** |
| 7 | Đúng: `validArgsFor` dựng được args cho các skill trong `human-only-gate.db` |

## File của epic khác đã đụng

`serve.ts`, `cloudflare.ts`, `packages/ai-skills/src/skills.ts` và hai route `/agent/approvals/policy`: đã báo điều phối
ở slice 2, chưa có trả lời riêng. Handler promotion trong `routes/agent.ts`: điều phối đã đồng ý (C8). Báo cùng báo cáo
này: `POST /agent/artifacts/:id/publish` và `GET /agent/questions/:id` trong `routes/agent.ts`,
`security-guards.wiring.test.ts` (chỉ thêm).

## DoD

- **§1** như bảng lệnh. **§2** Setup impact: dòng 590, 591, đều `n/a`. Không migration (`0097` bỏ trống).
- **§2b** Không bảng mới. Truy vấn mới lọc theo site; sweeper ghi trong site của từng dòng, chạy ở cả hai entrypoint.
  Có test hai site cho duyệt, policy, sweep và câu hỏi.
- **§2c** Hai route policy nằm dưới `/api/v1/agent` (control plane). Một ngoại lệ guard cho đúng hai route câu hỏi, có
  test hành vi và tripwire; handler tự kiểm người yêu cầu.
- **§2d** Studio chỉ gọi thêm endpoint qua client sẵn có. Không đổi token, base URL, CORS hay build.
- **§2e** Không đổi dependency. **§5** Đã tìm các route approval, câu hỏi và `LLM_PROVIDER` trong `docs/{en,vi}/tutorials`: chỉ
  `backend-template-blog.md` nhắc tới, và nó để người duyệt, vẫn đúng. Không sửa tutorial nào.
- **§4, §4a, §7** docs hai ngôn ngữ, CHANGELOG `[Unreleased]`; B171, B183, B186, B197, B207 `done`; thêm B330, B331,
  B332, B334.
- **§6** Lớp lỗi "hai nơi đọc cùng một cấu hình theo hai cách" gặp ở `LLM_PROVIDER`: tên provider nay đọc qua một hàm.

## Còn lại

- Studio ghi một cảnh báo React lúc phát triển ("setState while rendering") vì `useMissionControlT` đăng ký bundle
  trong lúc render, theo mẫu i18n sẵn có. Epic này dùng hook đó thêm ở inbox. Không ảnh hưởng hiển thị; chưa sửa.
- `POST /settings` vẫn nhận `agentApprovals` từ API key có quyền admin (C19, B334).

## Bổ sung sau review `661ef1eb` / `a3bdf93b`

- Sửa: thông báo sắp hết hạn theo múi giờ phiên database (`c01c720fc`); quyền item của tool extension sau khi duyệt
  (`bbca26f69`); mã lỗi trong docs, F4 (`5a169f32b`). Chi tiết và đột biến (5/5 đỏ) ở cuối `review-log.md`.
- Suite CMS đầy đủ chạy lại trên code cuối (sau đó chỉ đổi docs): 12 107 đạt, 32 bỏ qua, 2 đỏ. Hai ca đó là
  `golden-path.e2e` và ca TOTP của `sdk-auth-client.db`; lúc ấy Redis không chạy. Chạy lại với Redis (và biến môi trường
  CI cho `golden-path`): đạt cả hai. Typecheck CMS sạch. Suite của Studio và các package khác không chạy lại, vì không
  đụng tới.
- `feature.descriptor.ts` của approval cho danh mục tính năng E01: làm sau khi tích hợp, ở
  `modules/approvals/feature.descriptor.ts` (feature `approvals`), chỉ có hai check; hạn duyệt chưa là Config_Field (B441).

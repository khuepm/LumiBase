# Quyết định điều phối v2.7.0

Người điều phối chốt để công việc không đứng lại. Owner đảo được mọi mục trước khi merge.

| # | Quyết định | Lý do |
|---|---|---|
| D1 | Năm epic: E01 `feature-lifecycle`, E02 `approval-integrity`, E03 `agent-run-contract`, E06 `flows-reliability`, E07 `forms-landing`. Dự phòng: E11 | `portfolio.md` §3 |
| D2 | Approval mới hết hạn sau 7 ngày, chỉnh được theo site. Approval pending cũ **không** hết hạn hồi tố | Không huỷ việc đang chờ của người dùng khi nâng cấp |
| D3 | Reviewer agent không được duyệt skill thuộc `NEVER_AUTONOMOUS_SKILLS` hoặc không đảo ngược được | Siết gate; cần ghi CHANGELOG và upgrade note vì đổi hành vi khi `agentReview` bật |
| D4 | `content-os.agent-review`, `content-os.veto-window` và flag cho agent ghi: chỉ người đổi, agent không đề xuất được | Agent không tự nới cổng của chính nó |
| D5 | Credential phạm vi agent (E03) ship sau flag, mặc định tắt, fail closed | Principal mới trên control plane |
| D6 | Forms ship `dark`. Phiên research của E07 làm security review đối kháng sau khi merge `main`; việc owner merge PR là chữ ký cuối theo ADR-870 | ADR yêu cầu review, không nêu người ký |
| D7 | Đổi hành vi đang chạy (nhánh NO của Condition, node `mail`) phải có đường nâng cấp và upgrade note | Flow cũ không được đổi nghĩa trong im lặng |

## Số đặt chỗ

| Epic | Nhánh | Migration | Setup Impact row | Backlog id |
|---|---|---|---|---|
| E07 forms-landing | `claude/v270-forms-landing` | 0094 | 560–569 | B300–B309 |
| E01 feature-lifecycle | `claude/v270-feature-lifecycle` | 0095 | 570–579 | B310–B319 |
| E03 agent-run-contract | `claude/v270-agent-run-contract` | 0096 | 580–589 | B320–B329 |
| E02 approval-integrity | `claude/v270-approval-integrity` | 0097 | 590–599 | B330–B339 |
| E06 flows-reliability | `claude/v270-flows-reliability` | 0098 | 600–609 | B340–B349 |

Chủ sở hữu file dùng chung: `portfolio.md` §3.4. Số không dùng thì bỏ; điều phối dồn số journal khi tích hợp.

Thứ tự tích hợp: E02 slice 1 (`humanOnly`) → E06 → E02 → E03 → E07 → E01.

## Quyết định sau khi có spec (2026-12-24)

| # | Epic | Quyết định |
|---|---|---|
| D8 | E02 | Slack interactions vẫn là người duyệt; webhook chat chung, API key, OAuth token, JWT của external issuer và phiên impersonation thì không, với skill human-only |
| D9 | E02 | `createCdcSubscription` và `createIntent` thành human-only |
| D10 | E06 | Cờ `flows.mail` tắt: node `mail` trơ và báo trung thực là không gửi, không ném lỗi |
| D11 | E06 | Người nhận mặc định: user của site cộng danh sách cho phép do admin đặt |
| D12 | E03 | Cờ tắt: scoped key nhận cùng `403` như site key thường (lệch có chủ ý với "OFF → 404" của hợp đồng, vì các route này vẫn có cho admin) |
| D13 | E03 | Scoped key chỉ đọc output của run chạy dưới chính scope đó; không retry; scope bất biến. Bỏ slice events/SSE |
| D14 | E02 | Không có release flag cho epic này: human-only không được tắt; công tắc của hạn duyệt là TTL `null` |
| D15 | E01 | API key admin không còn **nới** được các công tắc chỉ-người (`agentReview`, `vetoWindow`) qua REST; siết thì vẫn được |
| D16 | E01 | Mỗi epic giao một `feature.descriptor.ts`; E01 tích hợp cuối và đăng ký tất cả |
| D17 | E07 | Trần mặc định: 5 000 submission/site/ngày, body 64 KiB, 60 email thông báo/form/giờ; endpoint công khai trả 503 khi rate limiter hỏng |
| D18 | E07 | Cờ tắt thì tạm dừng routing; lưu giữ, xoá và SAR vẫn chạy. Bản sao trong outbox và `flow_runs` chưa được xoá theo, ghi trong docs và backlog |
| D19 | E02 | JWT external issuer chỉ bị từ chối khi duyệt skill human-only; duyệt deploy và GitOps không đổi. Phiên impersonation bị từ chối ở mọi nơi |

**Số migration khi tích hợp:** E02 không cần migration, nên E06 chuyển từ `0098` sang `0097`. Các epic khác giữ số đã đặt chỗ (E07 `0094`, E01 `0095`, E03 `0096`).

**Đánh lại số ngày 2026-12-26:** `main` nhận `0094_cdc_feed_no_lost_events` (khuepm/LumiBase#1350), nên năm migration của
2.7.0 lùi một số. Các spec viết trước ngày này giữ số cũ, đọc theo bảng:

| Trong spec | Trong mã |
|---|---|
| `0094_forms` | `0095_forms` |
| `0095_feature_changes` | `0096_feature_changes` |
| `0096_agent_run_contract` | `0097_agent_run_contract` |
| `0097_flow_revisions_mail_sends` | `0098_flow_revisions_mail_sends` |
| `0098_release_principals` | `0099_release_principals` |
| `0099_agent_approvals_expiry_idx` (commit 4d86eb4c4) | `0100_agent_approvals_expiry_idx` |

**Số cuối cùng, ngày 2026-12-31:** v2.7.0 đã phát hành với `0094`–`0097` (`0097_release_principals` là của E21). Phần còn lại
ship trong v2.8.0 với số: `0098_agent_approvals_expiry_idx`, `0099_flow_revisions_mail_sends`, `0100_agent_run_contract`,
`0101_feature_changes`. Hai bảng trên chỉ còn giá trị tra cứu cho các spec viết trước ngày này. Forms chưa có số (PR #1353).

# Change Feed Roadmap — Tasks

> Trạng thái (rà 2026-12-25): nhóm A ship một phần (#355, #1290, #1317); nhóm B được thay bằng SSE; C, D, E chưa khởi động. Mỗi nhóm là một PR/spec con độc lập;
> thứ tự đề xuất theo giá trị/độ rủi ro. Tick khi bắt tay từng nhóm.

## Nhóm A — Settings capture (D2) · nhỏ, giá trị cao, ít rủi ro nhất

- [ ] A1. **Còn hở:** config import, đăng ký ngôn ngữ, release flags và agent receipts vẫn ghi thẳng, không có event (R2.2 · TC25). Audit mọi call site ghi `settings` (`insert(settings)`/`update(settings)`/
  `delete(settings)`); xác nhận (hoặc refactor) tất cả đi qua `ConfigService`.
- [x] A2. (`settings-events.ts`, #1290) Danh mục key nhạy cảm (regex) → helper mask giá trị settings.
- [x] A3. (#1290) Hook `resource: 'setting'` trong ConfigService (best-effort, never-throw,
  enqueue dispatch) — tái dụng `OutboxWriter`.
- [ ] A4. **Còn hở:** thứ tự ở endpoint chuyên biệt qua `emitSettingSaved` (#1317 · TC26). Test: capture đủ mọi đường ghi; mask key nhạy cảm; envelope `settings.*`.
- [x] A5. (#1290) Docs: mở phần `settings.*` trong `cdc-change-feed.md` §2.

## Nhóm B — Realtime fan-out (D1) · trung bình

> **Quyết định đã có trong #355:** push transport là SSE `GET /cdc/stream` (#1290), không qua
> `RealtimeProvider`. B1–B5 chỉ mở lại nếu cần độ trễ dưới 1 giây. Phần còn nợ của SSE: load test (B6), giới hạn
> số stream mỗi principal (B7).

- [ ] B1. Publish envelope reference lên `RealtimeProvider` sau outbox insert
  (best-effort, backpressure-safe).
- [ ] B2. Cổng subscribe WS: tái dụng `authorizeFeedRead` (capability + reject aud).
- [ ] B3. Adapter DO `SITE_ROOM` + WS Docker: room `cdc:<siteId>:<collection>`.
- [ ] B4. Test dual-runtime (fake RealtimeProvider) + property: mất realtime không
  mất delivery (cursor vẫn gap-free).
- [ ] B5. Docs + Studio: badge "realtime" trên subscription pull.
- [ ] B6. Load test `/cdc/stream` bằng k6 (nợ từ #355).
- [ ] B7. Giới hạn số stream đang mở mỗi site hoặc principal; mỗi stream đọc outbox mỗi giây.

## Nhóm C — Consumer-group / parallel delivery (D3) · trung bình

- [ ] C1. Thêm `concurrency` + `partitionKey` vào subscription schema + Zod + SDK.
- [ ] C2. Dispatcher: chia lane theo `hash(partitionKey)`, giữ thứ tự per partition.
- [ ] C3. High-water-mark checkpoint (gap-free) + lock per (sub, lane).
- [ ] C4. Property test: ordering per partition + gap-free dưới lane chậm/chết.
- [ ] C5. Giới hạn v1: chỉ `kind: 'pull'` (webhook/extension giữ tuần tự).

## Nhóm D — Inbound CDC / two-way sync (D4) · lớn → tách spec riêng

- [ ] D0. Tách `.kiro/specs/cdc-inbound-sync/` (requirements/design/tasks đầy đủ).
- [ ] D1. Route/connector inbound + chuẩn hoá payload → ItemService.
- [ ] D2. Bảng map `external_id → itemId` + version (idempotency).
- [ ] D3. Echo suppression (`source: 'sync'` + `syncConnectorId`).
- [ ] D4. Conflict-resolution (LWW mặc định; option HITL).
- [ ] D5. Test loop-prevention + conflict + idempotency.

## Nhóm E — Partition outbox (D5) · nhỏ (DDL), chỉ khi cần

- [ ] E1. Đo: kích thước bảng, thời gian prune hiện tại (ngưỡng khởi động).
- [ ] E2. Migration `PARTITION BY RANGE (occurred_at)` + job tạo partition tháng.
- [ ] E3. Đổi prune sang `DROP PARTITION`; xác nhận keyset pruning.
- [ ] E4. Test migration swap an toàn + reader không đổi hành vi.

## Nhóm F — Merge các epic chạm Change Feed

- [ ] F1. `epic/870-forms` (#922): đổi số migration `0085_forms` sang số kế tiếp trên `main`; giải 23 file xung đột.
- [ ] F2. #922: retry routing không ghi thêm event cho cùng submission (TC32); consumer không nêu tên form không nhận gì (TC33).
- [ ] F3. #922: ghi trong docs nâng cấp là phải cập nhật mọi node trước khi tạo form, vì node cũ chỉ loại `auth`.
- [ ] F4. `epic/872-multi-region` (#930): giải 12 file xung đột; chuyển truy vấn sort theo quan hệ mới của `main` sang đường đọc replica.
- [ ] F5. #930: feed đọc từ primary khi replica trễ (TC34).
- [ ] F6. #928/#930: consumer `reference` lấy item theo event không nhận bản cũ hơn event (TC35). Lag chấp nhận của replica là 5s, safety lag của feed là 2s.
- [ ] F7. `epic/data-sync-ux` (#1254): đổi B260–B263 và row 438 sang số còn trống; stamp lại docs EN/VI; đo lại bundle budget.
- [ ] F8. B215: chốt extension subscriber là Docker-only trong bản này, hoặc tách ticket riêng.

## Đã ship (thuộc spec gốc `cdc-extension-integration`)

- [x] Capture `collections.*` / `fields.*` (SchemaService hooks; migration `0008`
  thêm cột `resource`; `cdcEventType`/`CDC_RESOURCE_TYPE_PREFIX`; mask item-only).
- [x] Long-polling `wait` (≤25s) trên `GET /cdc/events`.
- [x] openapi.yaml + `@lumibase/sdk` typed resources cho toàn bộ surface.

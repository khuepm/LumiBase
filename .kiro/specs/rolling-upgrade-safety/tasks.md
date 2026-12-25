# Implementation Plan — `rolling-upgrade-safety` (v2.8.0 · E11)

## Overview

Nhánh implementer: do điều phối cấp. Số đặt chỗ: migration **không dùng**, Setup Impact
`610–619`, backlog `B360–B369`. E11 sở hữu `packages/database/drizzle/meta/` và
`.github/workflows/`.

Thứ tự: thứ không cần database trước (policy, lint), rồi sửa runner, rồi snapshot và parity,
rồi CI, cuối cùng là manifest và docs. Mỗi slice là **một commit** tự đứng được: `pnpm
check:all`, typecheck và test của package bị chạm xanh sau từng commit.

Quy ước cho mọi slice:

- Không sửa, bỏ qua hay nới test có sẵn để xanh.
- Test đánh dấu **[M]** phải qua kiểm đột biến: tạm bỏ phép kiểm, chạy test, thấy đỏ, khôi
  phục. Ghi tên đột biến và kết quả vào báo cáo.
- E11 **không thêm migration**. Slice nào thấy cần một migration thì dừng và ghi vào
  `review-log.md`.
- Mọi **[Giả định]** trong `design.md` mà slice dựa vào phải được kiểm trước; kết quả ghi vào
  báo cáo, sai thì ghi vào `review-log.md` trước khi làm tiếp.
- Báo cáo ghi lệnh đã chạy và kết quả thật; phần chưa chạy ghi là chưa chạy.

Lệnh kiểm chung:

```bash
pnpm check:all
pnpm -F @lumibase/database typecheck && pnpm -F @lumibase/database test
# cần Postgres (và Redis cho db:compat):
DATABASE_URL=… pnpm -F @lumibase/database exec vitest --run integration
DATABASE_URL=… REDIS_URL=… pnpm db:compat
```

## Tasks

### Slice 1 — Policy file và hash của Released migration (Req 2; design §3.3)

- [ ] 1.1 `packages/database/migration-policy.json`: `version`, `baseline` (theo quyết định O1
      của điều phối, design §6.4), `released` với SHA-256 của `0000`…`lastTag`, `exceptions: []`.
- [ ] 1.2 `scripts/check-migrations.mjs`: nạp và validate policy; kiểm
      `RELEASED_MIGRATION_EDITED`, `RELEASED_MIGRATION_MISSING`, `BASELINE_UNKNOWN`. Mã thoát 0/1/2.
- [ ] 1.3 Root `package.json`: `db:lint`; thêm vào `check:all`.
- [ ] 1.4 `scripts/__tests__/check-migrations.test.mjs`: sửa một byte của một Released
      migration trong thư mục tạm → đỏ đúng mã **[M]**; xoá dòng hash → đỏ; baseline lạ → mã 2.

**Xong khi:** `pnpm db:lint` xanh trên cây hiện tại; `pnpm scripts:test` xanh; hash trong policy
khớp hash runner tính (so với `readLocalMigrations`, `migration-runner.ts:215-220`).

### Slice 2 — Lint additive (Req 1, 3; design §3.1–3.6)

- [ ] 2.1 Bộ tách câu lệnh (comment, chuỗi, dollar-quote, `statement-breakpoint`, thân `DO`).
      Test đơn vị: `;` trong chuỗi; hai tag dollar lồng nhau; comment chứa `DROP TABLE`;
      `DO … EXCEPTION WHEN duplicate_object THEN null; END`.
- [ ] 2.2 Ngữ cảnh file (`createdTables`, `addedColumns`, `createdObjects`, `knownFunctions`) và
      bộ luật của design §3.2. Câu không khớp gì → `UNCLASSIFIED`.
- [ ] 2.3 Exception: khớp theo `(tag, rule, statementHash)`; `EXCEPTION_UNUSED`; kiểm trường và
      độ dài; `not-safe` đòi tag có trong CHANGELOG.
- [ ] 2.4 Output người đọc và `--json` (design §3.5).
- [ ] 2.5 Test âm bản bằng migration thật, qua `treatAsUnreleased` (bảng đầu của design §3.6).
      Mỗi luật đỏ có ít nhất một ca từ file thật hoặc, khi lịch sử không có (`ADD_COLUMN_REQUIRED`,
      `RLS_ON_EXISTING`, `REVOKE`, `FUNCTION_REPLACED`, `UNCLASSIFIED`), một file SQL fixture
      trong `scripts/__tests__/fixtures/migrations/`.
- [ ] 2.6 Test dương bản `0094`–`0097` bằng đúng bảng thứ hai của design §3.6. Khác thì ghi
      `review-log.md`, không nới luật.
- [ ] 2.7 **[M]** cho ba luật: bỏ `DROP_OBJECT`, bỏ `ALTER_COLUMN_NULLABILITY`, đổi mặc định từ
      `UNCLASSIFIED` sang "cho qua" → test phải đỏ cả ba lần.
- [ ] 2.8 Test Exception: thêm đúng Exception → xanh; sửa một ký tự của câu lệnh → đỏ lại;
      Exception thừa → đỏ.

**Xong khi:** `pnpm db:lint` xanh trên cây hiện tại (không có Unreleased migration, hoặc theo
O1(b) có đúng một Exception cho `0096` với lý do thật); `pnpm scripts:test` xanh; không có cách
tắt lint ngoài file policy (grep `process.env` trong script chỉ ra không biến nào bỏ qua luật).

### Slice 3 — Runner chấp nhận database đi trước (Req 4; design §4)

- [ ] 3.1 `packages/database/src/migration-guard.ts`: `classifyHistory`, `HistoryState`;
      `detectHistoryMismatch` gọi nó và chỉ trả mismatch cho `foreign`. Xuất qua `src/index.ts`
      nếu `detectHistoryMismatch` đang được xuất (nó được `apps/cms` import,
      `apps/cms/src/__tests__/upgrade-path.e2e.test.ts:11`).
- [ ] 3.2 `packages/database/scripts/migrate.ts`: truyền `when`/`createdAt`; nhánh
      `database-ahead` cho `apply`, `preflight`, `version` (design §4.1). Không đổi `wait`.
- [ ] 3.3 `migration-guard.test.ts`: bảy ca của design §4.2; ba đột biến **[M]** của §4.3.
- [ ] 3.4 `migrate-concurrency.integration.test.ts`: thêm ca "apply với `MIGRATE_TARGET` thấp hơn
      schema thoát 0, in dòng ahead, số dòng không đổi". Trước khi sửa code, chạy ca này trên
      code cũ và ghi nó đỏ (kiểm **[Giả định]** ở design §4.2).
- [ ] 3.5 Chạy lại bốn suite migration có sẵn và `upgrade-path.e2e.test.ts` (suite thứ hai của
      nó dùng `detectHistoryMismatch` với lịch sử thật): không được đổi kết quả.

**Xong khi:** các test trên xanh; thông báo "Drop and recreate the database" chỉ còn xuất hiện ở
nhánh `foreign`; `scripts/__tests__/docker-entrypoint.test.mjs` không đổi và xanh.

### Slice 4 — Snapshot (Req 5; design §5.1, §5.2)

- [ ] 4.1 `packages/database/scripts/snapshot.ts` với ghi và `--check`; `id` xác định.
      Package script `snapshot`, `snapshot:check`; root `db:snapshot`, `db:snapshot:check`;
      thêm `db:snapshot:check` vào `check:all`.
- [ ] 4.2 Sinh `drizzle/meta/0097_snapshot.json` (hoặc số của dòng journal cuối lúc làm); xoá
      `0000_snapshot.json`.
- [ ] 4.3 Kiểm **[Giả định]** của design §5.1: `drizzle-kit generate` thật trên bản sao thư mục
      `drizzle` (đường `out` phải tương đối so với package) in "No schema changes" và không tạo
      file. Đưa thành test `src/__tests__/snapshot.test.ts` (không cần database).
- [ ] 4.4 Test: thêm một cột vào một bản sao schema trong bộ nhớ → `--check` đỏ và in câu
      `ADD COLUMN`; hai snapshot trong `meta` → đỏ; tên lệch số journal → đỏ; chạy ghi hai lần →
      cùng byte.
- [ ] 4.5 `packages/database/README.md`: quy trình `db:generate` → sửa `when` → `db:snapshot` →
      `db:check`; quy tắc "xung đột snapshot thì sinh lại"; cảnh báo D2–D3.
- [ ] 4.6 Kiểm `pnpm -F @lumibase/database clean` (`rm -rf … drizzle …`, `package.json`) không
      bị ảnh hưởng; kiểm Dockerfile có copy `drizzle/meta` không và runner trong image vẫn chạy
      khi không còn `0000_snapshot.json` (đọc `docker/Dockerfile`; `migration-runner.ts:196-202`
      chỉ cần `_journal.json`).

**Xong khi:** `pnpm db:generate` với `DATABASE_URL` giả trên cây sạch không sinh gì; `pnpm
check:all` xanh; `git status` sạch sau `pnpm db:snapshot`.

### Slice 5 — Parity test và Drift ledger (Req 6; design §5.3)

- [ ] 5.1 `packages/database/src/__tests__/schema-parity.integration.test.ts`: hai database
      riêng, năm truy vấn catalog, so với ledger theo hai chiều. Đỏ khi có `DATABASE_URL` mà
      không kết nối được.
- [ ] 5.2 `packages/database/schema-drift.json` với D1–D9, mỗi mục có `class`, `disposition`,
      `reason`, và danh sách đối tượng. Con số phải khớp bảng design §5.3; khác thì ghi
      `review-log.md` (cây nguồn có thể đã đổi từ lúc đo).
- [ ] 5.3 Sửa D5, D6, D7 trong `packages/database/src/schema/` (7 khai báo); rút khỏi ledger;
      `pnpm db:snapshot`. Kiểm **[Giả định]** `.nullsFirst()`; nếu API không có, để D7 lại trong
      ledger với `not-expressible`.
- [ ] 5.4 Bước mới trong job `db-integration` của `.github/workflows/ci.yml`, cạnh bước
      "Concurrent migration runners" (`:336`).
- [ ] 5.5 **[M]**: thêm một index vào `schema.ts` mà không thêm SQL → đỏ; thêm một dòng thừa vào
      ledger → đỏ.

**Xong khi:** parity test xanh với ledger chỉ còn D1–D4, D8, D9; không có file `.sql` mới.

### Slice 6 — CI hai chiều lệch (Req 7; design §6)

- [ ] 6.1 `scripts/schema-compat.mjs` theo design §6.2; root `db:compat`. Dọn database và
      worktree cả khi lỗi. Điểm móc `COMPAT_AFTER_MIGRATE` (design §3.8), mặc định không dùng.
- [ ] 6.2 Bước mới ở cuối job `e2e-golden-path` (`ci.yml`, sau `:226`). Không thêm job.
- [ ] 6.3 Phát hiện tự bỏ qua: kiểm kết nối trước; đỏ khi output có `Skipping`. Test đơn vị cho
      hàm phân tích output trong `scripts/__tests__/schema-compat.test.mjs`.
- [ ] 6.4 Khoá `runnerToleratesNewerSchema: false`: `apply` của Baseline **phải** thoát khác 0,
      `wait` phải thoát 0. Test đơn vị cho nhánh quyết định.
- [ ] 6.5 Chứng minh bước này đỏ được, trên một nhánh thử không merge: (a) thêm migration
      `DROP COLUMN` cho một cột golden path dùng và Exception giả → chiều A đỏ; (b) đổi ref
      thành thứ không tồn tại → đỏ. Dán log vào báo cáo.
- [ ] 6.6 Ghi thời gian thật của bước trên runner GitHub vào báo cáo. Trên 4 phút thì bỏ lần
      golden path thứ hai của chiều B và ghi lại.
- [ ] 6.7 `scripts/__tests__/workflow-action-pins.test.mjs` và job `workflow-lint` vẫn xanh.

**Xong khi:** bước xanh trên PR của nhánh implementer với Baseline theo O1; 6.5 có log đỏ thật.

### Slice 7 — Manifest và skill `release` (Req 8.1–8.3, 8.5, 10.3; design §9)

- [ ] 7.1 `scripts/build-release-manifest.mjs`: tính `migrationWarning` và khối `schema`. Giữ
      tính idempotent.
- [ ] 7.2 Test (`scripts/__tests__/`): không Exception → `false`; có Exception → `true`;
      `not-safe` → `rollingSafe: false`; biến môi trường ép lên được, không ép xuống được **[M]**.
- [ ] 7.3 Test tương thích bên đọc cũ: manifest mới qua `fetchLatestRelease`
      (`apps/cms/src/modules/upgrade/releases.ts`) và parser Studio
      (`apps/studio/src/lib/release-updates.ts`) **không sửa** hai file đó.
- [ ] 7.4 `pnpm db:release-baseline <version>` và `pnpm db:check [--json]` (lint + snapshot check
      + tóm tắt khoảng chưa phát hành).
- [ ] 7.5 `.claude/commands/release.md`: bước baseline; bỏ câu đặt `migrationWarning` bằng tay
      (`:102`).
- [ ] 7.6 Sinh lại `apps/docs/public/releases.json`. **Lưu ý:** với Baseline 2.7.0 và không có
      Unreleased migration, `migrationWarning` sẽ thành `false`. Không commit thay đổi version;
      chỉ để script tính đúng khi skill `release` chạy.

**Xong khi:** test xanh; `pnpm version:check` xanh; `pnpm docs:cmd:check` xanh.

### Slice 8 — Docs, DoD, registry (Req 4.6, 5.6, 7.10, 8.6, 9, 10; design §4.4, §6.6, §7, §8)

- [ ] 8.1 `docs/{en,vi}/operations/upgrades.md`: mục "Rolling window" (bảng design §7), "Agent
      runbook" (bảng design §8), sửa "Rollback app" và "Rollback Docker image" theo design §4.4,
      giới hạn "hai bản liền nhau". Kiểm `sourceLang` trước khi sửa; theo quy trình i18n của
      `CLAUDE.md` (parity → verify → stamp → detect).
- [ ] 8.2 `docs/{en,vi}/deployment/kubernetes-helm.md`, mục "Upgrades with several replicas"
      (`:267-279`): thêm giới hạn pod cũ restart giữa rollout với runner ≤ 2.7.x.
- [ ] 8.3 `.kiro/steering/definition-of-done.md`: mục mới "Tương thích N−1" với bốn câu hỏi
      (Req 9.2); cập nhật dòng "Số migration không đụng main" (`:30`) trỏ tới `pnpm db:check`.
- [ ] 8.4 `CLAUDE.md` và `AGENTS.md`: mục "Add a migration".
- [ ] 8.5 `.kiro/specs/admin-setup-wizard/setup-impact.md` dòng `610` (`n/a`);
      `.kiro/steering/out-of-scope-backlog.md`: B360–B369 (design §10), đánh dấu B245 đóng và
      B224 đóng phần CI (ghi rõ phần còn lại là B364). `pnpm registry:check`.
- [ ] 8.6 `CHANGELOG.md` mục `[Unreleased]`: lint, sửa runner (kèm upgrade note về rollback về
      ≤ 2.7.x), snapshot, `migrationWarning` nay được tính.

**Xong khi:** `pnpm docs:i18n:detect` báo cặp up-to-date; `pnpm check:all` xanh.

### Slice 9 — Preflight trả `schema` (Req 8.4; design §9)

- [ ] 9.1 `apps/cms/src/modules/upgrade/releases.ts`: `schema` tuỳ chọn trong `channelSchema`.
- [ ] 9.2 `service.ts`: `Preflight.schema`; không thêm `check`.
- [ ] 9.3 `upgrade-units.test.ts`, `upgrade.db.integration.test.ts`: manifest có và không có
      `schema`; `canUpgrade` không đổi trong cả hai **[M]** (thêm `schema.rollingSafe === false`
      vào `checks` → test phải đỏ).
- [ ] 9.4 `apps/cms/openapi.yaml`, `docs/{en,vi}/api/hono-api-spec.md`, `docs/{en,vi}/ai-skills.md`
      (mô tả `preflightUpgrade`).
- [ ] 9.5 DoD §2c: route không đổi guard; chạy `system-upgrade-mount.test.ts`.

**Xong khi:** test của module `upgrade` và `feature-catalog` xanh.

## Cut line

Bỏ theo thứ tự này khi thiếu thời gian; mỗi mục bỏ phải thành một dòng backlog:

1. **Slice 9** (preflight trả `schema`). Agent vẫn có `migrationWarning` đã tính.
2. **Khối `schema` của Slice 7** (giữ 7.1 phần `migrationWarning`, 7.4, 7.5).
3. **5.3** (sửa D5–D7 trong `schema.ts`); chúng ở lại trong ledger.
4. **Lần golden path thứ hai của chiều B** (6.2, nâng cấp có dữ liệu).
5. **Chiều B toàn bộ.** Kind smoke vẫn phủ mức "pod Ready".
6. **Slice 5 toàn bộ.** Khi đó báo cáo phải nói rõ snapshot chưa được chứng minh khớp với SQL.

Không cắt: Slice 1, 2, 3, 4, chiều A của Slice 6, và 8.1/8.6 (rollback note).

## Phụ thuộc và gộp

- Slice 1 → 2 → 7. Slice 3 → 6 (cờ `runnerToleratesNewerSchema`). Slice 4 → 5. Slice 8 cuối.
- E10 (`0099`), E13 (`0100`): epic nào merge trước E11 thì Slice 4.2 sinh snapshot theo số đó, và
  migration của epic ấy là Unreleased migration đầu tiên bị lint thật. Phát hiện trên đó là việc
  của epic sở hữu migration sửa hoặc xin Exception; E11 không viết Exception thay.
- E04, E05, E10 sửa `schema.ts` sau khi E11 merge: `db:snapshot:check` của họ sẽ đỏ cho tới khi
  chạy `pnpm db:snapshot`. Điều phối báo trước cho ba epic.

## Quyết định (điều phối chốt 2026-12-25)

- **O1** (design §6.4): Baseline khi `v2.7.0` chưa có tag → **(a)**.
- **O2**: Slice 3 (sửa runner) vào **chính 2.7.0**, build trước và đứng riêng; reviewer ra
  verdict riêng cho Slice 3. Hệ quả ở design §4.4: Baseline 2.7.0 có
  `runnerToleratesNewerSchema: true`; đường vòng chỉ còn cho ≤ 2.6.x. Slice 3 vì thế **không**
  phụ thuộc Slice 1–2 và phải tự đứng được trên nhánh 2.7.0 (chỉ `packages/database`).
- **O3**: Exception không cần chữ ký ngoài việc owner merge PR; ghi trong docs.
- **Số migration:** `0098` có thể thuộc E16 (2.7.0), `0099` E10, `0100` E13. E11 không dùng số nào.
- **E12 và `rls-policies.sql`:** E11 không phủ file này (design §3.8); 6.1 để sẵn điểm móc
  `COMPAT_AFTER_MIGRATE`.

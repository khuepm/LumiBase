# Requirements Document — `rolling-upgrade-safety` (v2.8.0 · E11)

> Status: **spec, chưa có code.** Phase 1 của `agent-operability-contract.md` §3.
> Nguồn: `.kiro/specs/v2.7.0-portfolio/portfolio.md` §E11, §3.2 · `decisions.md` ·
> `agent-operability-contract.md` · backlog B224, B245.
> Cây nguồn khảo sát: ứng viên v2.7.0 tại `74cc5ce` (journal tới `0097_flow_revisions_mail_sends`),
> so với `main` tại `0185dc0b` (v2.6.0, journal tới `0093`).
> Số đặt chỗ: migration **không dùng** (E11 không thêm migration), Setup Impact `610–619`,
> backlog `B360–B369`. E11 sở hữu `packages/database/drizzle/meta/` và các workflow CI.

## Introduction

Một lần nâng cấp LumiBase luôn có một khoảng thời gian mà code và schema lệch nhau một bản:
replica cũ còn phục vụ sau khi migration đã chạy, và khi rollback thì image cũ chạy trên schema
mới. Hôm nay không có gì trong CI kiểm khoảng đó. Khảo sát cho epic này tìm ra bốn điều, điều thứ
hai là lỗi thật trong code đã phát hành:

1. Không có phép kiểm nào chặn một migration không additive (`DROP`, `RENAME`, `SET NOT NULL`…).
2. **Rollback app đang hỏng ở runner.** Image cũ khởi động trên schema mới thì `migrate apply`
   thoát mã 1 với thông báo bảo người vận hành *xoá database* (đo được: runner v2.6.0 trên
   schema `0097`, design §2.3). Docker entrypoint và init container của Helm đều gọi `apply`.
3. `drizzle/meta` chỉ có `0000_snapshot.json`, nên `pnpm db:generate` sinh lại 1 969 dòng SQL
   thay vì một diff (đo được, design §2.2). `schema.ts` và SQL đã lệch nhau ở 9 lớp (design §5.3).
4. `migrationWarning` trong `releases.json` đặt tay và luôn là `true`, nên preflight không cho
   agent biết gì về độ an toàn của bản đích.

Epic này thêm các phép kiểm và sửa runner. Nó không thêm tính năng runtime nào có cờ.

## Glossary

- **N, N−1**: hai **bản phát hành** liền nhau (ví dụ 2.8.0 và 2.7.0), không phải hai dòng journal
  liền nhau. Giữa hai bản có thể có nhiều migration.
- **Baseline**: bản N−1 mà cây nguồn hiện tại phải tương thích: tên bản, git ref và tag
  migration cuối của nó. Ghi trong `packages/database/migration-policy.json`.
- **Released migration**: migration có số thứ tự ≤ tag cuối của Baseline. **Unreleased
  migration**: mọi migration sau đó.
- **Chiều A (code cũ, schema mới)**: code N−1 chạy trên schema N. Xảy ra trong **mọi** rolling
  upgrade (replica cũ còn phục vụ sau khi migration chạy) và trong **mọi** rollback app.
- **Chiều B (code mới, schema cũ)**: code N chạy trên schema N−1. Chỉ xảy ra khi code được triển
  khai trước migration: `migrations.target` đặt thấp hơn journal, pipeline Cloudflare deploy
  trước khi migrate, hoặc kịch bản kind smoke. Đây là chiều của B224.
- **Additive**: câu lệnh mà code N−1 không nhận ra sự khác biệt: nó không làm mất, đổi tên, đổi
  kiểu thứ code cũ đọc, và không làm một câu ghi của code cũ bị từ chối.
- **Exception**: một dòng trong `migration-policy.json` cho phép một phát hiện cụ thể của lint,
  kèm lý do.
- **Snapshot**: file `drizzle/meta/<NNNN>_snapshot.json` mà `drizzle-kit generate` dùng làm mốc.
- **Drift ledger**: `packages/database/schema-drift.json`, danh sách đầy đủ các khác biệt đã
  biết giữa database dựng từ migration và database dựng từ `schema.ts`.

## Requirements

### Requirement 1 — Lint additive cho Unreleased migration

**User Story:** Là người (hoặc agent) viết migration, tôi muốn CI từ chối câu lệnh làm vỡ code
của bản trước, để lỗi lộ ra ở PR chứ không ở lần rolling upgrade của khách hàng.

#### Acceptance Criteria

1. `pnpm db:lint` SHALL đọc journal, `migration-policy.json` và mọi file `drizzle/*.sql`, và
   thoát mã khác 0 khi có ít nhất một phát hiện chưa có Exception. Nó SHALL NOT cần database.
2. Lint SHALL chỉ phân loại câu lệnh của Unreleased migration. Released migration không bị
   phân loại lại (Requirement 2 xử lý chúng).
3. Lint SHALL **mặc định từ chối**: một câu lệnh không khớp dạng nào trong bảng "cho phép" của
   design §3.2 là phát hiện `UNCLASSIFIED`. Không có dạng nào được coi là an toàn vì "không nằm
   trong danh sách cấm".
4. Lint SHALL báo các lớp sau (mã và điều kiện chính xác ở design §3.2): xoá đối tượng
   (`DROP_OBJECT`), đổi tên (`RENAME`), đổi kiểu cột (`ALTER_COLUMN_TYPE`), siết hoặc đổi
   nullability và default trên cột có sẵn (`ALTER_COLUMN_NULLABILITY`, `ALTER_COLUMN_DEFAULT`),
   thêm cột `NOT NULL` không default vào bảng có sẵn (`ADD_COLUMN_REQUIRED`), thêm constraint
   hoặc unique index trên cột có sẵn của bảng có sẵn (`CONSTRAINT_ON_EXISTING`,
   `UNIQUE_ON_EXISTING`), trigger trên bảng có sẵn (`TRIGGER_ON_EXISTING`), thay function đã
   tồn tại (`FUNCTION_REPLACED`), ghi đè hoặc xoá dữ liệu của bảng có sẵn (`DATA_REWRITE`,
   `DATA_DELETE`), bật RLS trên bảng có sẵn (`RLS_ON_EXISTING`), thu quyền (`REVOKE`), SQL
   động (`DYNAMIC_SQL`).
5. Lint SHALL phân tích cả thân khối `DO $$ … $$` bằng cùng bộ luật. Thân function
   (`CREATE FUNCTION … AS $$ … $$`) SHALL NOT được phân tích; giới hạn này ghi rõ ở design §3.4.
6. "Bảng có sẵn" SHALL nghĩa là bảng **không** được `CREATE TABLE` trong chính file đó. "Cột có
   sẵn" là cột không được `ADD COLUMN` trong chính file đó.
7. Mỗi phát hiện SHALL in: tag migration, số thứ tự câu lệnh, mã luật, 160 ký tự đầu của câu
   lệnh đã chuẩn hoá, và một câu nói cách viết lại theo expand → contract. `--json` SHALL in
   cùng dữ liệu ở dạng máy đọc được (design §3.5).
8. Lint SHALL có test âm bản dùng **migration thật đã phát hành**: coi `0065`, `0080`, `0092`,
   `0024`, `0072` là Unreleased thì lint phải đỏ với đúng mã ghi ở design §3.6. Test SHALL chạy
   trong `pnpm scripts:test`.
9. Lint SHALL có test dương bản: `0094`–`0097` (bốn migration của v2.7.0) coi là Unreleased thì
   kết quả phải khớp bảng ở design §3.6, không nhiều hơn, không ít hơn.
10. Lint SHALL chạy trong `pnpm check:all`, tức trong job `checks` của `ci.yml` ở mọi PR.

### Requirement 2 — Released migration là bất biến

**User Story:** Là người vận hành, tôi muốn một migration đã phát hành không bao giờ đổi nội
dung, để database của tôi không bị runner từ chối vì hash lạ.

#### Acceptance Criteria

1. `migration-policy.json` SHALL ghi SHA-256 của từng Released migration, tính đúng như runner
   tính (`packages/database/src/migration-runner.ts:215-220`).
2. `pnpm db:lint` SHALL báo `RELEASED_MIGRATION_EDITED` khi hash của một Released migration khác
   giá trị đã ghi, `RELEASED_MIGRATION_MISSING` khi thiếu file hoặc thiếu dòng hash, và
   `BASELINE_UNKNOWN` khi tag cuối của Baseline không có trong journal. Ba mã này SHALL NOT nhận
   Exception.
3. Released migration SHALL được miễn phân loại additive bất kể nội dung (grandfather). Danh
   sách những gì chúng chứa nằm ở design §2.1 để người đọc không phải đoán.

### Requirement 3 — Exception có lý do

**User Story:** Là owner, tôi muốn một thay đổi không additive có chủ ý vẫn đi qua được, nhưng
để lại dấu vết gồm lý do và kế hoạch, và làm bản phát hành mang cảnh báo.

#### Acceptance Criteria

1. Một Exception SHALL gồm: `tag`, `rule`, `statement` (SHA-256 của câu lệnh đã chuẩn hoá),
   `reason`, `safeBecause` (vì sao code N−1 vẫn chạy đúng, hoặc `"not-safe"`), `approvedBy`
   (GitHub handle của một người), `addedIn` (phiên bản).
2. Exception SHALL khớp **đúng một** câu lệnh: cùng tag, cùng mã, cùng hash. Sửa câu lệnh thì
   Exception hết khớp và lint đỏ lại.
3. Lint SHALL đỏ khi một Exception không khớp phát hiện nào (`EXCEPTION_UNUSED`), khi thiếu
   trường, hoặc khi `reason` hay `safeBecause` ngắn hơn 20 ký tự.
4. Exception có `safeBecause: "not-safe"` SHALL làm bản phát hành chứa nó mang
   `rollingSafe: false` (Requirement 8) và SHALL buộc CHANGELOG có upgrade note; lint kiểm sự có
   mặt của tag migration trong mục `[Unreleased]` hoặc mục của phiên bản đang phát hành.
5. Hệ thống SHALL NOT có cách tắt lint bằng biến môi trường, cờ dòng lệnh hay chú thích trong
   file SQL. File policy là đường duy nhất, và nó đi qua review của PR.
6. Tài liệu SHALL nói rõ: CI không chứng minh được `approvedBy` là người thật; chữ ký thật là
   việc owner merge PR.

### Requirement 4 — Runner chấp nhận database đi trước

**User Story:** Là người vận hành, tôi muốn khởi động lại image của bản trước trên schema đã
nâng cấp mà không phải đặt cờ ép, để rollback app làm được đúng như runbook nói.

#### Acceptance Criteria

1. `detectHistoryMismatch` SHALL phân biệt hai trường hợp: **database ahead** (mọi migration
   cục bộ đều đã áp dụng, và mọi hash lạ có `created_at` lớn hơn `when` của migration cục bộ
   cuối cùng) và **foreign history** (mọi trường hợp có hash lạ còn lại).
2. Với database ahead, `migrate apply` SHALL thoát mã 0, không ghi gì, và in một dòng nêu số
   migration đi trước và tag cục bộ cuối. `preflight` và `version` SHALL in cùng thông tin.
   Không lệnh nào được in hướng dẫn xoá database trong trường hợp này.
3. Với foreign history, hành vi SHALL giữ nguyên: từ chối, mã 1, `FORCE_MIGRATE=true` mới qua
   (`packages/database/scripts/migrate.ts:213-223`).
4. `MIGRATE_TARGET` đặt ở một tag thấp hơn schema hiện có SHALL được coi là database ahead.
5. Test SHALL gồm một đột biến: hash lạ có `created_at` **nhỏ hơn** `when` cục bộ cuối, hoặc một
   migration cục bộ chưa áp dụng đi cùng hash lạ, thì vẫn bị từ chối. **[M]**
6. Docs SHALL ghi đường rollback về bản ≤ 2.7.x (runner chưa có sửa đổi này): Docker đặt
   `SKIP_MIGRATIONS=true`, Helm đặt `migrations.mode=none`, và giới hạn của chế độ
   `initContainer` trong lúc rollout (design §4.4).

### Requirement 5 — Snapshot Drizzle dùng được

**User Story:** Là người sửa schema, tôi muốn `pnpm db:generate` chỉ sinh phần tôi vừa đổi.

#### Acceptance Criteria

1. `drizzle/meta` SHALL chứa đúng **một** snapshot, tên theo số của dòng journal cuối
   (`0097_snapshot.json` khi E11 đứng một mình). `0000_snapshot.json` SHALL bị xoá.
2. `pnpm db:snapshot` SHALL viết lại snapshot đó từ `schema.ts`, xoá snapshot cũ, không cần
   database, và cho kết quả giống hệt từng byte khi chạy hai lần trên cùng một cây nguồn.
3. `pnpm db:snapshot:check` SHALL thoát mã khác 0 khi: diff giữa snapshot đã commit và
   `schema.ts` sinh ra ít nhất một câu lệnh; có hơn một snapshot; hoặc số trong tên snapshot
   khác số của dòng journal cuối. Nó SHALL chạy trong `pnpm check:all`.
4. Một test SHALL chạy `drizzle-kit generate` thật trên một bản sao thư mục `drizzle` và khẳng
   định không có file SQL mới và không có snapshot mới.
5. Khi các epic được gộp (E10 mang `0098`), người tích hợp SHALL chỉ cần chạy `pnpm db:snapshot`;
   xung đột merge trên file snapshot SHALL được giải bằng cách sinh lại, không sửa tay. Quy tắc
   này ghi trong `packages/database/README.md`.
6. Docs SHALL ghi hai điều `db:generate` không tự làm đúng: `when` của dòng journal mới phải
   lớn hơn mọi `when` có sẵn (test journal bắt được,
   `packages/database/src/__tests__/migration-journal.test.ts:43-49`), và các constraint lệch
   tên trong Drift ledger.

### Requirement 6 — Lệch giữa `schema.ts` và SQL được liệt kê và khoá

**User Story:** Là reviewer, tôi muốn biết chính xác `schema.ts` và database thật khác nhau ở
đâu, và muốn CI đỏ khi có khác biệt mới.

#### Acceptance Criteria

1. Một integration test SHALL dựng hai database rỗng: một từ toàn bộ migration, một từ
   `schema.ts`, rồi so danh sách bảng, cột (kiểu, nullability, default, biểu thức generated),
   index (định nghĩa), constraint (định nghĩa và tên), trigger và function.
2. Tập khác biệt SHALL bằng **đúng** nội dung Drift ledger. Khác biệt mới làm test đỏ; khác
   biệt đã hết mà còn trong ledger cũng làm test đỏ.
3. Drift ledger ban đầu SHALL chứa đủ 9 lớp đã đo ở design §5.3, mỗi lớp có lý do và hướng xử lý
   (`fix-in-schema`, `not-expressible`, `by-design`, `backlog`).
4. Các lớp `fix-in-schema` (3 CHECK, 2 partial index, 2 thứ tự NULLS) SHALL được sửa trong
   `schema.ts` trong epic này và rút khỏi ledger, **không** kèm migration nào.
5. Test SHALL chạy trong job `db-integration` và SHALL đỏ, không tự bỏ qua, khi `DATABASE_URL`
   có mặt mà không kết nối được.
6. Những thứ test không so SHALL được ghi rõ: RLS policy (`migrations/rls-policies.sql`), quyền
   (`GRANT`), comment, thứ tự cột.

### Requirement 7 — CI chạy code bản trước trên schema mới, và ngược lại

**User Story:** Là owner, tôi muốn mỗi PR chứng minh bản 2.7 còn chạy được sau khi schema của
2.8 đã áp dụng, vì đó là trạng thái của mọi rolling upgrade và mọi rollback.

#### Acceptance Criteria

1. Job `e2e-golden-path` SHALL có thêm một bước chạy `scripts/schema-compat.mjs`. Không thêm
   job mới.
2. **Chiều A.** Bước này SHALL: lấy code của Baseline bằng git ref vào một worktree riêng và
   cài dependency của nó; tạo một database riêng; áp toàn bộ migration bằng runner của cây
   nguồn hiện tại; chạy runner của Baseline trên database đó; rồi chạy
   `golden-path.e2e.test.ts` **của Baseline** trên database đó.
3. Trong chiều A, runner của Baseline SHALL được gọi đúng như một deployment gọi: `apply` phải
   thoát 0 khi `baseline.runnerToleratesNewerSchema` là `true`. Khi là `false` (Baseline ≤
   2.7.x), bước này SHALL thay bằng `wait` và SHALL khẳng định `apply` **thoát mã khác 0**, để
   ngày Baseline có bản sửa thì bước đỏ và buộc người ta đổi cờ.
4. **Chiều B.** Bước này SHALL: tạo một database riêng; áp migration tới đúng tag cuối của
   Baseline (`MIGRATE_TARGET`); chạy `golden-path.e2e.test.ts` của cây nguồn hiện tại trên đó;
   rồi áp phần migration còn lại và chạy lại golden path trên cùng database (nâng cấp có dữ
   liệu của chính lần chạy trước).
5. Sau chiều A, golden path của cây nguồn hiện tại SHALL chạy trên **cùng** database mà code
   Baseline vừa ghi.
6. Mọi lần chạy golden path SHALL bị coi là thất bại khi suite tự bỏ qua. Suite tự trả về sớm
   khi không có database (`apps/cms/src/__tests__/golden-path.e2e.test.ts:88-101`), nên script
   SHALL kiểm kết nối trước và SHALL đỏ khi output có dòng `Skipping`.
7. Bước này SHALL đỏ, không bỏ qua, khi không lấy được ref của Baseline.
8. Script SHALL chạy được trên máy dev với Postgres và Redis cục bộ bằng `pnpm db:compat`, và
   SHALL in thời gian của từng pha.
9. Thời gian thêm vào job SHALL dưới 4 phút trên runner GitHub. Con số đo cục bộ và phần còn
   là giả định nằm ở design §6.5; implementer ghi số đo CI thật vào báo cáo.
10. Docs SHALL nói rõ bước này chứng minh gì và không chứng minh gì (design §6.6).

### Requirement 8 — Agent biết trước một lần nâng cấp có an toàn không

**User Story:** Là agent vận hành, tôi muốn đọc từ preflight sẵn có xem bản đích có nâng cấp
kiểu rolling được không, mà không cần ai giải thích.

#### Acceptance Criteria

1. `migrationWarning` trong `apps/docs/public/releases.json` SHALL được **tính**, không đặt tay:
   `true` khi và chỉ khi khoảng migration của bản phát hành có ít nhất một Exception. Biến
   `LUMIBASE_MIGRATION_WARNING=true` vẫn ép được lên `true`; không có cách ép xuống `false`.
2. Mỗi kênh trong `releases.json` SHALL có thêm khối `schema`: `{ from, to, count, rollingSafe,
   rollbackTo, exceptions: [{ tag, rule }] }`. `rollingSafe` là `false` khi có Exception
   `not-safe`. `rollbackTo` là phiên bản Baseline.
3. Khối `schema` SHALL NOT làm vỡ bên đọc cũ: schema Zod của CMS
   (`apps/cms/src/modules/upgrade/releases.ts:11-20`) và parser của Studio
   (`apps/studio/src/lib/release-updates.ts:92-96`) đọc theo tên trường. Một test SHALL nạp
   manifest mới vào cả hai parser hiện có.
4. `GET /api/v1/system/upgrade/preflight` SHALL trả thêm `schema` (hoặc `null`) lấy từ manifest,
   và skill `preflightUpgrade` SHALL trả nó ra. Trường này SHALL NOT là một `check` và SHALL NOT
   đổi `canUpgrade`.
5. Agent làm việc trong repo SHALL có một lệnh duy nhất: `pnpm db:check --json` chạy lint, kiểm
   snapshot và in tóm tắt khoảng migration chưa phát hành theo cùng dạng với khối `schema`.
6. Docs SHALL ghi giới hạn: bảo đảm rolling chỉ áp dụng giữa hai bản liền nhau. Nhảy qua nhiều
   bản thì migrate trước, rồi thay toàn bộ replica.
7. Agent SHALL NOT có skill nào ghi `migration-policy.json`, thêm Exception hay yêu cầu nâng
   cấp. Ranh giới của `agent-operability-contract.md` §2 giữ nguyên.

### Requirement 9 — Replica cũ và mới chạy cùng lúc: nói rõ phần được phủ

**User Story:** Là người vận hành nhiều replica, tôi muốn biết trạng thái dùng chung nào đã được
kiểm khi hai phiên bản chạy song song, và cái nào tôi phải tự giữ kỷ luật.

#### Acceptance Criteria

1. `docs/{en,vi}/operations/upgrades.md` SHALL có mục "Rolling window" với bảng: schema, queue,
   cache, settings, realtime, release flag, cron lock. Mỗi dòng ghi: được kiểm bằng gì, hoặc
   "không được kiểm" kèm quy tắc người viết code phải theo (design §7).
2. `definition-of-done.md` SHALL có một mục mới về tương thích N−1, gồm bốn câu hỏi: migration
   additive; job queue mới hoặc trường payload bắt buộc mới; hình dạng giá trị cache đổi; trường
   mới trong một setting object.
3. Epic này SHALL NOT thêm version vào envelope của queue, khoá cache hay settings. Lý do và
   các mục backlog tương ứng ở design §7 và §10.

### Requirement 10 — Vận hành được bởi agent

1. `CLAUDE.md` và `AGENTS.md` SHALL nêu ở mục "Add a migration" ba lệnh: `pnpm db:generate`,
   `pnpm db:snapshot`, `pnpm db:check`.
2. `docs/{en,vi}/operations/upgrades.md` SHALL có mục **Agent runbook** đủ 7 dòng của
   `agent-operability-contract.md` §1, với lệnh cụ thể (design §8).
3. Skill `release` (`.claude/commands/release.md`) SHALL có bước `pnpm db:release-baseline
   <version>`: ghim hash, chuyển Baseline, đặt lại `runnerToleratesNewerSchema`.
4. Epic này SHALL NOT khai release flag. Lý do ở design §8.

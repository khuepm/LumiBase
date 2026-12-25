# Design Document — `rolling-upgrade-safety` (v2.8.0 · E11)

> Đi kèm `requirements.md`. Mọi `file:line` trỏ vào ứng viên v2.7.0 tại `74cc5ce`.
> **[Đo]** = tôi đã chạy và thấy kết quả (Postgres 16 và Redis cục bộ, không có Docker daemon).
> **[Giả định]** = chưa kiểm; implementer phải kiểm trước khi dựa vào.

## 1. Tóm tắt quyết định

| # | Quyết định | Thay cho |
|---|---|---|
| 1 | Lint là **allowlist**: câu lệnh không nhận ra thì đỏ | Danh sách cấm (bỏ sót là qua) |
| 2 | Một file `packages/database/migration-policy.json` giữ Baseline, hash của Released migration và Exception | Ba file riêng; chú thích trong SQL |
| 3 | Sửa runner để database đi trước không còn là lỗi | Chỉ ghi `FORCE_MIGRATE` vào docs |
| 4 | Một snapshot duy nhất, sinh lại bằng lệnh, id xác định | Chuỗi snapshot của drizzle-kit |
| 5 | Parity test hai database và một ledger khoá hai chiều | "Generate không ra gì" như bằng chứng duy nhất |
| 6 | Code bản trước lấy bằng **git ref**, chạy golden path của chính nó, trong job `e2e-golden-path` | Kéo image từ GHCR; kịch bản hai image trên kind |
| 7 | `migrationWarning` được tính; thêm khối `schema` tuỳ chọn vào `releases.json` | Endpoint preflight mới |
| 8 | Queue, cache, settings: ghi quy tắc và phần không được kiểm; không thêm version | Envelope có version, bảng heartbeat |

## 2. Hiện trạng đã kiểm

### 2.1 Migration đã phát hành chứa gì **[Đo]**

Quét 98 file bằng một bộ tách câu lệnh thử nghiệm (bỏ comment, chuỗi, mở thân `DO`). Những thứ
không additive đã nằm trong lịch sử:

| Lớp | Ở đâu |
|---|---|
| `DROP TABLE` | `0065_ap_drop_inbox_pending` |
| `ALTER COLUMN … TYPE` | `0092_cdc_occurred_at_millis` (2 cột) |
| `SET NOT NULL` trên cột có sẵn | `0024_organizations`, `0080_identity_pools` (2) |
| `SET DEFAULT` / `DROP DEFAULT` / `DROP NOT NULL` | `0080`; `0013`; `0013`, `0024`, `0025` |
| `DROP CONSTRAINT` | `0035` (4), `0072` (2), `0084` (1) |
| `DROP INDEX` + `ALTER INDEX … RENAME` | `0080` (4 + 4, trong `DO`) |
| `CREATE TRIGGER` trên bảng có sẵn | `0027`, `0080`, `0081`, `0088` (11 trigger) |
| `UPDATE` / `DELETE` trên bảng có sẵn | 14 file / 1 file |
| SQL động (`EXECUTE format(...)`) | `0070_item_reference_fks` |

Hệ quả cho thiết kế: không thể bật lint trên toàn bộ lịch sử, và các file này là fixture âm bản
có sẵn (Requirement 1.8).

### 2.2 Snapshot (B245) **[Đo]**

- `drizzle/meta` có `0000_snapshot.json` (86 bảng, 345 KB) và `_journal.json` (98 dòng, tới
  `0097`). Portfolio ghi "journal tới 0093": đúng với `main` lúc khảo sát, đã cũ.
- `drizzle-kit generate` hôm nay sinh `0098_<tên ngẫu nhiên>.sql` dài **1 969 dòng** và
  `0098_snapshot.json` (780 KB). Chạy không cần kết nối database.
- Lấy snapshot đó đặt tên `0097_snapshot.json`, khôi phục journal, chạy lại: `No schema changes,
  nothing to migrate`. Xoá `0000_snapshot.json` đi kết quả vẫn vậy, và `drizzle-kit check` báo
  `Everything's fine`.
- Thêm thử một cột `text` vào `lumibase_upgrade_requests` rồi generate: đúng một dòng
  `ALTER TABLE "lumibase_upgrade_requests" ADD COLUMN "e11_probe" text;`.
- `generateDrizzleJson` của `drizzle-kit/api` cho snapshot **không giống từng byte** với bản CLI
  viết, nhưng `generateMigration(snapshotCLI, snapshotAPI)` trả 0 câu lệnh. Hai lần gọi API
  liên tiếp giống nhau trừ `id`. Nên phép kiểm so bằng diff ngữ nghĩa, không so byte.
- `db:generate` đặt `when` của dòng journal mới bằng `Date.now()`. Các `when` hiện có được đặt
  tay tới `1799654400010` (tháng 1/2027), nên dòng mới sẽ có `when` nhỏ hơn và bị test journal
  từ chối (`migration-journal.test.ts:43-49`). Người chạy phải sửa `when` bằng tay.

### 2.3 Rollback app hỏng ở runner **[Đo]**

Dựng database bằng runner hiện tại (98 migration), rồi chạy runner của v2.6.0 (`0185dc0b`, biết
94 migration) trên đó:

| Lệnh của v2.6.0 | Kết quả |
|---|---|
| `migrate preflight` | mã 0; in `Current schema version: unknown (…)` và khối lỗi ADR-010 |
| `migrate apply` | **mã 1**; in "Drop and recreate the database first" |
| `migrate wait --timeout 5` | mã 0, `Schema is current` |
| `FORCE_MIGRATE=true migrate apply` | mã 0, `Nothing to apply`; bảng migration vẫn 98 dòng |

Nguyên nhân: `detectHistoryMismatch` coi mọi hash đã áp dụng mà không có trong journal cục bộ là
lịch sử lạ (`packages/database/src/migration-guard.ts:41-59`), và `applyMigrations` thoát mã 1
(`scripts/migrate.ts:213-223`). Guard này được viết cho lịch sử trước khi squash; nó không phân
biệt "database mới hơn tôi".

Ai gọi `apply`: Docker entrypoint trước khi nạp server, thử 5 lần rồi thoát
(`docker/scripts/entrypoint.mjs:104-137`), trừ khi `SKIP_MIGRATIONS=true` (`:105`); init
container `migrate` của mọi web pod ở chế độ Helm mặc định
(`deploy/helm/lumibase/templates/deployment.yaml:48-55`, `values.yaml:214`).

Vậy hôm nay: `docker compose up` với tag cũ sau khi migration đã chạy thì container không lên;
`helm rollback` thì web pod kẹt ở init container; và trong lúc rollout, một pod cũ bị restart
cũng không lên lại. Runbook "Rollback app" (`docs/en/operations/upgrades.md`) không nhắc gì.

### 2.4 Hai chiều lệch đã chạy thử **[Đo]**

| Thử | Kết quả | Thời gian |
|---|---|---|
| Migrate 0 → 0097 trên database rỗng | 98 migration | 2,9 s |
| Golden path của 2.7.0 trên schema `0097` | qua | 12,6 s |
| **Chiều B:** golden path của 2.7.0 trên schema `0093` | qua | 5,0 s |
| **Chiều A:** golden path của 2.6.0 trên schema `0097` | qua | 11,7 s |
| `pnpm install --frozen-lockfile --ignore-scripts` cho worktree 2.6.0, store đã ấm | xong | 3,2 s |

Golden path dọn fixture sau khi chạy, nên tôi đã xác nhận nó không tự bỏ qua bằng cách tìm dòng
`Skipping` trong output (không có).

### 2.5 Portfolio sai ở đâu

- "Journal tới 0093": nay là `0097`.
- "(4) job ngược (app mới, schema cũ) cho đường rollback": rollback là **code cũ trên schema
  mới**, cùng chiều với rolling upgrade (chiều A). Code mới trên schema cũ (chiều B) là trạng
  thái của `migrations.target` và của B224. Spec này kiểm cả hai nhưng gọi đúng tên.
- "`scripts/helm-kind-smoke.sh` nâng schema nhưng cùng một image": đúng
  (`scripts/helm-kind-smoke.sh:220-259`). Cần nói thêm: bước cài ở `migrations.target=N−1` chính
  là chiều B ở mức "pod Ready"; `helm test` không chạy ở trạng thái đó (`:236-246`).
- "Rủi ro: thấp": phát hiện ở §2.3 là lỗi trong code đã phát hành, nên epic có một slice sửa
  code sản phẩm trong `packages/database`.
- "`migration-journal.test.ts` chỉ kiểm số thứ tự": nó còn kiểm `when` tăng dần và khớp file
  (`:30-60`). Không kiểm nội dung SQL, đúng như portfolio nói.
- `GET /system/upgrade/preflight` đã có skill cho agent: `preflightUpgrade`
  (`apps/cms/src/modules/feature-catalog/agent-tools.ts:205-209`). Không cần bề mặt mới.

## 3. Lint additive

### 3.1 File và lệnh

- `scripts/check-migrations.mjs`: Node thuần, không dependency, cùng kiểu với
  `scripts/check-registry-numbering.mjs`. Xuất `lintMigrations({ drizzleDir, policy,
  treatAsUnreleased? })` để test gọi trực tiếp.
- `scripts/__tests__/check-migrations.test.mjs`: chạy trong `pnpm scripts:test`
  (`package.json:70`).
- Root `package.json`: `"db:lint": "node scripts/check-migrations.mjs"`, và thêm vào `check:all`
  (`package.json:69`), tức vào bước "Check repo guards" (`.github/workflows/ci.yml:110`).

### 3.2 Bộ luật

Bước 1, tách câu lệnh: bỏ comment `--` và `/* */`; thay chuỗi `'…'` bằng placeholder; cắt theo
`;` ngoài chuỗi và ngoài dollar-quote; bỏ marker `--> statement-breakpoint`. Thân `DO $tag$ … $tag$`
được tách tiếp bằng cùng cách và mỗi câu bên trong được phân loại như câu ở ngoài. Trong thân
`DO`, các token điều khiển `BEGIN`, `END`, `EXCEPTION WHEN <điều kiện> THEN NULL`, `IF … THEN`,
`END IF`, `RAISE NOTICE` là no-op được phép.

Bước 2, dựng ngữ cảnh của file: `createdTables` (từ `CREATE TABLE`), `addedColumns[table]` (từ
`ADD COLUMN`), `createdObjects` (trigger, function, index tạo trong file). `knownFunctions` là
tên function xuất hiện trong các migration **trước** file này.

Bước 3, phân loại. Thứ tự: khớp luật đỏ trước, rồi tới dạng cho phép, còn lại `UNCLASSIFIED`.

**Cho phép:**

| Dạng | Điều kiện |
|---|---|
| `CREATE TABLE [IF NOT EXISTS]` | luôn |
| `CREATE INDEX [CONCURRENTLY] [IF NOT EXISTS]` | luôn |
| `CREATE UNIQUE INDEX` | bảng ∈ `createdTables`, hoặc mọi cột trong danh sách cột ∈ `addedColumns` |
| `ALTER TABLE … ADD COLUMN` | nullable, hoặc có `DEFAULT`, hoặc `GENERATED`; hoặc bảng ∈ `createdTables` |
| `ALTER TABLE … ADD CONSTRAINT … FOREIGN KEY (cols)` | bảng ∈ `createdTables`, hoặc mọi cột cục bộ ∈ `addedColumns` |
| `ALTER TABLE … ADD CONSTRAINT … CHECK/UNIQUE/PRIMARY KEY/EXCLUDE` | bảng ∈ `createdTables` |
| `CREATE [OR REPLACE] FUNCTION` | tên ∉ `knownFunctions` |
| `CREATE TRIGGER` | bảng ∈ `createdTables` |
| `DROP TRIGGER/INDEX/FUNCTION IF EXISTS x` | `x` được tạo lại sau đó trong cùng file **và** `x` không xuất hiện ở migration trước |
| `INSERT INTO` | không có `ON CONFLICT … DO UPDATE` |
| `UPDATE t SET …` | `t` ∈ `createdTables`, hoặc mọi cột ở vế trái của `SET` ∈ `addedColumns[t]` |
| `ALTER TABLE … ENABLE ROW LEVEL SECURITY`, `CREATE POLICY` | bảng ∈ `createdTables` |
| `CREATE EXTENSION IF NOT EXISTS`, `COMMENT ON`, `GRANT`, `SET [LOCAL]`, `SELECT`, `BEGIN`, `COMMIT` | luôn |

**Đỏ:**

| Mã | Khớp | Vì sao code N−1 vỡ |
|---|---|---|
| `DROP_OBJECT` | `DROP TABLE/COLUMN/CONSTRAINT/INDEX/TYPE/VIEW/FUNCTION/TRIGGER/POLICY/SCHEMA/EXTENSION/SEQUENCE` ngoài ngoại lệ "tạo lại" ở trên | đọc hoặc ghi vào thứ đã mất; mất constraint mà code cũ dựa vào |
| `RENAME` | mọi `… RENAME …` | tên cũ không còn |
| `ALTER_COLUMN_TYPE` | `ALTER COLUMN … [SET DATA] TYPE` | giá trị đọc ra đổi dạng; ghi bị từ chối |
| `ALTER_COLUMN_NULLABILITY` | `SET NOT NULL`, `DROP NOT NULL` trên cột có sẵn | ghi `NULL` bị từ chối; hoặc đọc `NULL` ở chỗ kiểu nói không thể |
| `ALTER_COLUMN_DEFAULT` | `SET DEFAULT`, `DROP DEFAULT` trên cột có sẵn | Drizzle ghi `default` cho cột không truyền (B224), nên dòng do code cũ tạo đổi giá trị hoặc bị từ chối |
| `ADD_COLUMN_REQUIRED` | `ADD COLUMN … NOT NULL` không `DEFAULT`, bảng có sẵn | mọi `INSERT` của code cũ bị từ chối |
| `CONSTRAINT_ON_EXISTING` | `ADD CONSTRAINT` không thoả bảng "cho phép" | ghi hợp lệ hôm qua bị từ chối hôm nay |
| `UNIQUE_ON_EXISTING` | `CREATE UNIQUE INDEX` không thoả bảng "cho phép" | như trên; còn có thể fail lúc migrate vì dữ liệu trùng |
| `TRIGGER_ON_EXISTING` | `CREATE TRIGGER` trên bảng có sẵn | ghi của code cũ bị đổi hoặc bị chặn |
| `FUNCTION_REPLACED` | `CREATE OR REPLACE FUNCTION` với tên ∈ `knownFunctions` | trigger và default cũ gọi thân mới |
| `DATA_REWRITE` | `UPDATE` không thoả bảng "cho phép"; `INSERT … ON CONFLICT DO UPDATE` | code cũ đọc dữ liệu đã đổi nghĩa |
| `DATA_DELETE` | `DELETE FROM`, `TRUNCATE` trên bảng có sẵn | mất dữ liệu code cũ còn dùng |
| `RLS_ON_EXISTING` | `ENABLE/FORCE ROW LEVEL SECURITY`, `CREATE POLICY` trên bảng có sẵn | code cũ không đặt scope nên không thấy dòng nào |
| `REVOKE` | `REVOKE` | mất quyền |
| `DYNAMIC_SQL` | `EXECUTE` trong thân `DO` | không phân loại được |
| `UNCLASSIFIED` | mọi thứ còn lại, kể cả `ALTER TYPE`, `ALTER INDEX`, `CREATE VIEW`, `LOCK`, `REINDEX` | không biết |

Luật cố ý **chặt hơn cần thiết** ở ba chỗ, vì phân tích biểu thức bằng regex là không đáng tin:
`CHECK` trên bảng có sẵn luôn đỏ dù chỉ nhắc cột mới; `UPDATE` đỏ khi vế trái `SET` có bất kỳ
cột có sẵn nào; `DROP NOT NULL` đỏ dù thường vô hại. Cả ba đi qua bằng Exception có lý do.

### 3.3 Released migration và Exception

`packages/database/migration-policy.json` (ngoài `drizzle/meta`, vì drizzle-kit đọc mọi file
`.json` khác `_journal.json` trong `meta` như một snapshot **[Giả định]**, suy từ việc nó nhận
`0097_snapshot.json` theo tên):

```json
{
  "version": 1,
  "baseline": {
    "release": "2.7.0",
    "ref": "v2.7.0",
    "lastTag": "0097_flow_revisions_mail_sends",
    "runnerToleratesNewerSchema": false
  },
  "released": { "0000_lumibase_init": "<sha256>", "…": "…", "0097_flow_revisions_mail_sends": "<sha256>" },
  "exceptions": [
    {
      "tag": "0098_example",
      "rule": "CONSTRAINT_ON_EXISTING",
      "statement": "<sha256 của câu lệnh đã chuẩn hoá>",
      "reason": "…",
      "safeBecause": "…",
      "approvedBy": "khuepm",
      "addedIn": "2.8.0"
    }
  ]
}
```

- Hash trong `released` tính trên nội dung file thô, như runner
  (`migration-runner.ts:215-220`). Sửa một Released migration làm đổi hash; trên database đã áp
  dụng bản cũ, guard sẽ thấy hash lạ và từ chối migrate (`migration-guard.ts:49-56`). Đó là lý
  do Requirement 2 không cho Exception.
- "Chuẩn hoá" một câu lệnh để lấy hash: bỏ comment, gộp khoảng trắng, **giữ** chữ hoa thường và
  nội dung chuỗi. Lệnh lint in sẵn hash này trong mỗi phát hiện để người viết Exception chép.
- Exception của một migration đã phát hành ở lại trong file làm lịch sử; lint bỏ qua kiểm
  `EXCEPTION_UNUSED` cho tag ≤ `baseline.lastTag`. `build-release-manifest` đọc chúng (§9).

### 3.4 Lint **không** bắt được

1. Thân function và mọi thứ sau `EXECUTE`. Function mới được phép mà không đọc thân; trigger gọi
   nó trên bảng có sẵn thì bị bắt ở `TRIGGER_ON_EXISTING`, nhưng một `DEFAULT` gọi function
   mới thì không.
2. Tương thích ở tầng code: payload queue, hình dạng cache, trường mới của settings (§7).
3. Chiều B. Một migration hoàn toàn additive vẫn làm code N hỏng trên schema N−1 nếu code N
   đọc hoặc ghi cột mới (B224). Chỉ §6 kiểm được, và chỉ trên đường golden path.
4. Lỗi phụ thuộc dữ liệu: unique index trên dữ liệu trùng, `CHECK` trên dòng cũ vi phạm.
5. Chi phí khoá: `CREATE INDEX` không `CONCURRENTLY` trên bảng lớn, `ADD COLUMN` với default
   volatile làm ghi lại bảng. Đây là vấn đề sẵn sàng, không phải tương thích.
6. `packages/database/migrations/rls-policies.sql`: xem §3.8.
7. Kẻ cố tình lách (tách từ khoá bằng comment giữa chừng, đặt DDL trong function rồi gọi bằng
   `SELECT`). Lint chống nhầm lẫn, không chống người viết có chủ đích; review PR là cổng cho
   việc đó. `SELECT` gọi function được phép chính vì lý do thực dụng này, và là lỗ đã biết.

### 3.5 Output

```
0098_example  #3  CONSTRAINT_ON_EXISTING  stmt=9f2c…  ALTER TABLE "lumibase_api_keys" ADD CONSTRAINT …
  → expand/contract: thêm constraint NOT VALID ở bản này, VALIDATE ở bản sau; hoặc thêm Exception.
```

`--json`: `{ "baseline": {…}, "unreleased": ["0098_…"], "findings": [{ "tag", "index", "rule",
"statementHash", "excerpt", "excepted": false }], "ok": false }`. Mã thoát: 0 sạch, 1 có phát
hiện, 2 policy hoặc journal hỏng.

### 3.6 Kết quả mong đợi trên migration thật

Test âm bản (coi tag là Unreleased; khẳng định tập mã **chứa** các mã sau):

| Tag | Mã phải có |
|---|---|
| `0065_ap_drop_inbox_pending` | `DROP_OBJECT` |
| `0092_cdc_occurred_at_millis` | `ALTER_COLUMN_TYPE` ×2 |
| `0080_identity_pools` | `ALTER_COLUMN_NULLABILITY`, `ALTER_COLUMN_DEFAULT`, `DROP_OBJECT`, `RENAME`, `TRIGGER_ON_EXISTING` |
| `0024_organizations` | `ALTER_COLUMN_NULLABILITY`, `DATA_REWRITE` |
| `0072_environment_merge` | `DROP_OBJECT` ×2 |
| `0070_item_reference_fks` | `DYNAMIC_SQL` |

Test dương bản (khẳng định tập phát hiện **bằng đúng**):

| Tag | Phát hiện |
|---|---|
| `0094_forms` | không |
| `0095_feature_changes` | không |
| `0096_agent_run_contract` | một: `CONSTRAINT_ON_EXISTING` cho `api_keys_agent_scope_shape` (`CHECK` trên `lumibase_api_keys`; vô hại vì code cũ để `agent_scope` là `NULL`, nhưng lint không đọc biểu thức) |
| `0097_flow_revisions_mail_sends` | không |

Bảng dương bản tôi suy ra bằng cách đọc bốn file, **chưa chạy bằng lint thật** (lint chưa tồn
tại). Nếu lint ra khác, implementer ghi vào `review-log.md` thay vì nới luật cho khớp.

Thêm các test đơn vị cho bộ tách: `;` trong chuỗi, `$$` lồng tag khác nhau, comment chứa `DROP`,
`DO` có `EXCEPTION WHEN duplicate_object THEN null` (mẫu dùng ở `0094`–`0097`).

### 3.7 Đã cân nhắc và loại

- **Danh sách cấm.** Bỏ sót một dạng là qua trong im lặng. Loại.
- **Parser thật (`libpg_query` qua wasm).** Chính xác hơn regex, nhưng thêm một dependency nhị
  phân vào script chạy ở mọi PR, và vẫn không đọc được thân function. Bù bằng mặc định từ chối.
- **Chú thích `-- lint-ignore` trong file SQL.** Lý do nằm cạnh code là tiện, nhưng sửa chú
  thích một Released migration làm đổi hash, và không có chỗ cho `approvedBy`. Loại.
- **Bật lint trên toàn bộ lịch sử với 40+ Exception hồi tố.** Tạo ra lý do giả cho việc đã rồi.
- **Coi "N−1" là dòng journal liền trước** như kind smoke (`helm-kind-smoke.sh:223`). Người vận
  hành nâng theo bản phát hành, và một bản có nhiều migration. Loại.

### 3.8 `rls-policies.sql` (E12 sửa file này trong 2.8.0)

File này nằm ngoài journal và được người vận hành áp lại bằng tay sau migration
(`docs/en/operations/upgrades.md`, "Migration checklist"). Với nó, E11 phủ như sau:

| Phép kiểm | Có phủ không |
|---|---|
| Lint (§3) | **Không.** Lint chỉ đọc file có trong journal. File RLS là idempotent và được viết lại toàn bộ, nên khái niệm Released/Unreleased và ghim hash không áp dụng được |
| Parity test (§5.3) | **Không.** Không so policy |
| Chiều A và B (§6) | **Không.** Job chỉ chạy `migrate`; không áp file RLS và không bật `LUMIBASE_DB_RLS=enforce` |

Rủi ro riêng của file này trong rolling window: thêm policy cho một **bảng có sẵn** là thay đổi
không additive với code N−1 khi deployment chạy `enforce`, nếu code N−1 không đặt scope cho
truy vấn vào bảng đó (nó sẽ không thấy dòng nào). Tôi chưa kiểm code N−1 đặt scope theo request
cho mọi bảng hay theo từng bảng **[Giả định]**; E12 phải trả lời câu này trong spec của nó.

Việc E12 nên làm, dùng lại công cụ của E11 thay vì E11 mở rộng phạm vi: chạy
`scripts/schema-compat.mjs` với một chế độ tuỳ chọn áp file RLS của cây hiện tại lên database
chiều A và bật `enforce` cho golden path của Baseline. E11 để sẵn điểm móc (`COMPAT_AFTER_MIGRATE`,
một lệnh chạy sau bước migrate của mỗi chiều) nhưng không bật nó. Ghi ở B368.

## 4. Runner: database đi trước

### 4.1 Hợp đồng

`packages/database/src/migration-guard.ts`:

```ts
export interface LocalMigrationLike { tag: string; hash: string; when: number }
export interface AppliedMigrationLike { hash: string; createdAt: number }

export type HistoryState =
  | { kind: 'in-sync' }                                   // kể cả database rỗng và còn pending
  | { kind: 'database-ahead'; aheadBy: number; lastLocalTag: string }
  | { kind: 'foreign'; appliedCount: number; unknownHashes: string[] };

export function classifyHistory(local, applied): HistoryState;
```

`database-ahead` khi và chỉ khi cả ba đúng: (a) có ít nhất một hash đã áp dụng không có trong
journal cục bộ; (b) **mọi** hash cục bộ đều có trong tập đã áp dụng; (c) mọi dòng có hash lạ có
`createdAt` lớn hơn `when` của migration cục bộ cuối. Sai một điều thì là `foreign`.

`detectHistoryMismatch` giữ tên và chữ ký trả về cũ cho `foreign`, trả `null` cho hai trạng thái
còn lại, để bên gọi hiện có không đổi nghĩa. Tham số thêm trường `when`/`createdAt`; cả hai bên
gọi đều đã có sẵn dữ liệu đó (`scripts/migrate.ts:121-135`, `migration-runner.ts:215-220`).

`scripts/migrate.ts`:

- `apply` + `database-ahead`: in `[migrate] Database is ahead of this build by <n> migration(s)
  (this build ends at <tag>). Nothing to apply. This is expected during a rolling upgrade or an
  app rollback.`, thoát 0, không gọi `migrate()` của Drizzle.
- `preflight`/`version` + `database-ahead`: in cùng dòng thay cho khối ADR-010; dòng `Current
  schema version` in `ahead of <tag>` thay cho `unknown (…)`.
- `wait`: không đổi (đã qua, §2.3).
- `foreign`: không đổi.

### 4.2 Lỗi và biên

- Database rỗng: `in-sync` (như hôm nay, `migration-guard.ts:45-47`).
- Còn migration pending **và** có hash lạ: `foreign` (điều kiện b sai). Đây là hai nhánh lịch sử
  rẽ đôi; phải từ chối.
- Lịch sử trước squash: hash lạ có `createdAt` nhỏ hơn và hash cục bộ chưa áp dụng, nên vẫn
  `foreign`. ADR-010 không đổi.
- `MIGRATE_TARGET` thấp hơn schema: journal cục bộ bị cắt (`migration-runner.ts:205-212`), các
  dòng sau target thành hash lạ có `createdAt` lớn hơn, nên `database-ahead`. Hôm nay trường
  hợp này bị từ chối **[Giả định]**: suy từ cùng đường code, tôi không chạy riêng.
- Hai dòng trùng `created_at`: Drizzle so `when` (`migration-runner.ts:245-250`), journal buộc
  `when` tăng chặt, nên không có trùng trong một lịch sử hợp lệ.

### 4.3 Test

- Đơn vị, trong `migration-guard.test.ts`: bảy ca của §4.2 và ba ca đột biến **[M]** (bỏ điều
  kiện b; bỏ điều kiện c; đổi `>` thành `>=`), mỗi ca phải có test đỏ.
- Tích hợp, trong `migrate-concurrency.integration.test.ts` (đã có `runMigrator` và
  `MIGRATE_TARGET`, `:125-136`): áp toàn bộ, rồi `apply` với `MIGRATE_TARGET=<tag áp chót>` phải
  thoát 0, in dòng "ahead", và số dòng bảng migration không đổi.
- `scripts/__tests__/docker-entrypoint.test.mjs`: không đổi; entrypoint chỉ nhìn mã thoát.

### 4.4 Rollback về bản chưa có sửa đổi này

**Cập nhật 2026-12-25 (điều phối, O2):** Slice 3 được đưa vào chính 2.7.0, build trước và
đứng riêng. Khi đó 2.7.0 là bản đầu tiên có runner đã sửa, `runnerToleratesNewerSchema` của
Baseline 2.7.0 là `true`, và đường vòng dưới đây chỉ áp dụng cho rollback về **≤ 2.6.x**. Mọi
chỗ trong spec ghi "≤ 2.7.x" đọc là "≤ 2.6.x" nếu quyết định này giữ tới lúc tag. Nhánh `false`
của Requirement 7.3 vẫn phải có và có test, vì nó là thứ bảo vệ khi Baseline là bản chưa sửa.

Runner của các bản đã phát hành không sửa được. Docs ghi:

- Docker: đặt `SKIP_MIGRATIONS=true` khi chạy lại image cũ (`entrypoint.mjs:105`).
- Helm: `--set migrations.mode=none` cho lần rollback (`values.yaml:212-214`); `job` cũng được
  vì web pod chỉ chạy `wait` (`deployment.yaml:56-59`).
- Trong lúc rollout 2.7 → 2.8 ở chế độ `initContainer`, pod 2.7 bị restart sẽ không lên lại cho
  tới khi rollout xong. `maxUnavailable: 0` (`values.yaml:162-166`) giữ các pod cũ đang chạy,
  nên đây là giảm dự phòng chứ không phải gián đoạn. Từ 2.8 → 2.9 trở đi không còn.

Bước CI chiều A khoá đúng hành vi này bằng `runnerToleratesNewerSchema` (Requirement 7.3).

### 4.5 Đã cân nhắc và loại

- **Chỉ ghi `FORCE_MIGRATE=true` vào runbook.** Cờ đó cũng tắt bảo vệ ADR-010, và thông báo lỗi
  vẫn bảo xoá database. Loại.
- **Server từ chối phục vụ khi database đi trước quá một bản.** Hợp lý nhưng là hành vi runtime
  mới ngoài mục tiêu; B365.

## 5. Snapshot và parity

### 5.1 `pnpm db:snapshot`

`packages/database/scripts/snapshot.ts`, chạy bằng `tsx` như `scripts/migrate.ts`:

1. `generateDrizzleJson(schema)` từ `drizzle-kit/api` (đã là devDependency,
   `packages/database/package.json`, `drizzle-kit ^0.31.11`).
2. Đặt `prevId` là UUID toàn số 0 và `id` là UUID suy từ SHA-256 của phần còn lại, để hai lần
   chạy cho cùng byte (Requirement 5.2).
3. Ghi `drizzle/meta/<idx 4 chữ số của dòng journal cuối>_snapshot.json`, xoá mọi
   `*_snapshot.json` khác.

`--check` (`pnpm db:snapshot:check`): đọc snapshot đã commit, chạy
`generateMigration(committed, current)`; đỏ khi có câu lệnh, in các câu lệnh đó. Cũng đỏ khi có
hơn một snapshot hoặc tên lệch số journal. Không cần database, chạy trong `check:all`.

Vì sao một snapshot: mỗi file 780 KB; drizzle-kit chỉ cần file mới nhất **[Đo]** (§2.2); và
chuỗi `prevId` là thứ gây xung đột khi hai nhánh cùng generate. Sau `drizzle-kit generate`,
người viết chạy `pnpm db:snapshot` để gộp về một file.

**[Giả định]** cần implementer kiểm: `drizzle-kit generate` của CLI chấp nhận snapshot do API
viết với `id` suy từ hash. Tôi chỉ kiểm chiều ngược (API đọc snapshot của CLI). Nếu CLI không
nhận, phương án lùi: sinh bằng CLI trên bản sao thư mục rồi chuẩn hoá `id`/`prevId`.

### 5.2 Gộp epic

E11 commit snapshot mang số của dòng journal cuối lúc nó merge. Số đã cấp (điều phối, 2026-12-25): `0098` có thể thuộc E16 trong 2.7.0, `0099` E10, `0100` E13. Mỗi epic thêm SQL và sửa `schema.ts`. Khi gộp:

1. Xung đột trên `drizzle/meta/*_snapshot.json`: lấy bên nào cũng được.
2. `pnpm db:snapshot` → ghi snapshot theo số journal cuối mới, xoá snapshot cũ.
3. `pnpm db:check` và parity test (§5.3) xác nhận `schema.ts`, SQL và snapshot khớp nhau.

`db:snapshot:check` đỏ ở bước 2 nếu quên, vì tên snapshot lệch số journal. Epic khác **không**
cần commit snapshot trên nhánh riêng; nếu `check:all` của họ đỏ vì thiếu, họ chạy cùng lệnh.

### 5.3 Parity test và Drift ledger

`packages/database/src/__tests__/schema-parity.integration.test.ts`, theo mẫu tạo database riêng
của `migrate-concurrency.integration.test.ts`:

- Database M: `migrate()` toàn bộ journal.
- Database S: áp `generateMigration(empty, current)`. Câu lệnh lỗi được thử lại một vòng (drizzle
  xếp một FK trước unique index mà nó tham chiếu **[Đo]**: `lumibase_user_identities_user_pool_fk`).
  Câu còn lỗi sau vòng hai phải có trong ledger.
- So bằng năm truy vấn catalog (`information_schema.columns`, `pg_indexes`, `pg_constraint` với
  `pg_get_constraintdef`, `pg_trigger`, `pg_proc`), chuẩn hoá thành dòng văn bản.
- Kết quả phải bằng đúng `packages/database/schema-drift.json`.

Lệch đo được hôm nay **[Đo]** (184 bảng mỗi bên, 2 182 cột giống hệt nhau kể cả default):

| # | Lớp | Số lượng | Xử lý |
|---|---|---|---|
| D1 | `lumibase_retrieval_chunks` có trong `schema.ts`; SQL chỉ tạo khi có pgvector (`0076_retrieval_vectors.sql:26-33`) | 1 bảng | `by-design`; test chạy trên Postgres không có pgvector như CI (`ci.yml:245`) |
| D2 | Foreign key cùng định nghĩa, **khác tên** (SQL dùng `_fkey` hoặc tên ngắn, `schema.ts` sinh tên dài) | 77 | `backlog` B360 |
| D3 | Primary key và unique khác tên (`_pkey` so với `_pk`; `_slug_key` so với `_slug_unique`) | 3 + 1 | `backlog` B360 |
| D4 | FK ghép `(site_id, item_id) … ON DELETE SET NULL (item_id)` chỉ có trong SQL: `content_reviews`, `git_provenance`, `review_runs`, `review_sessions` | 4 | `not-expressible` (Drizzle không có danh sách cột cho `SET NULL`) **[Giả định]** |
| D5 | `CHECK` chỉ có trong SQL: `social_auth_providers_provider_chk`, `system_state_email_identity_mode_chk`, `telemetry_state_singleton_chk` | 3 | `fix-in-schema` |
| D6 | Partial index chỉ có trong SQL: `agent_goals_dispatch_lease_idx`, `backend_template_installations_effects_pending_idx` | 2 | `fix-in-schema` |
| D7 | `.desc()` trong `schema.ts` sinh `DESC NULLS LAST`; SQL viết `DESC` (tức NULLS FIRST): `agent_goals_site_owner_created_idx`, `agent_runs_site_created_idx` (`src/schema/ai.ts:253,299`) | 2 | `fix-in-schema` bằng `.nullsFirst()` **[Giả định]** về API |
| D8 | Trigger chỉ có trong SQL | 11 | `not-expressible`; ledger liệt kê tên |
| D9 | Function chỉ có trong SQL | 13 | `not-expressible`; ledger liệt kê tên |

Hệ quả của D2–D3 mà docs phải nói: nếu ai đó sửa một trong 81 constraint này trong `schema.ts`,
`db:generate` sẽ sinh `DROP CONSTRAINT "<tên trong schema.ts>"`, tên đó không có trong database
thật, và migration fail ngay ở bước `migrate` của CI (drizzle không sinh `IF EXISTS`). Hỏng ồn
ào, không hỏng im lặng. Sửa tận gốc là đặt tên tường minh cho 81 constraint trong `schema.ts`
(đụng nhiều file schema mà các epic khác đang sửa), nên để B360.

Sửa D5–D7 chỉ là thêm khai báo vào `schema.ts` cho khớp với database đã có. Không sinh
migration: snapshot mới mang các khai báo đó, và parity test là bằng chứng database không cần đổi.

### 5.4 Đã cân nhắc và loại

- **Snapshot từ introspect database** (`drizzle-kit pull`). Phản ánh tên thật, nhưng `generate`
  sau đó sẽ muốn đổi tên 81 constraint. Loại.
- **Lấy "generate không ra gì" làm bằng chứng duy nhất.** Snapshot sinh từ `schema.ts` thì diff
  với `schema.ts` rỗng theo định nghĩa. Nó chỉ bắt được "sửa schema mà quên snapshot". Việc
  `schema.ts` có đúng với SQL hay không cần parity test.
- **`pushSchema` của drizzle-kit để tìm lệch.** Thoát im lặng khi không có TTY **[Đo]**, vì nó
  hỏi tương tác về đổi tên. Loại.
- **Giữ cả chuỗi snapshot.** 780 KB mỗi migration và xung đột `prevId`. Loại.

## 6. CI: hai chiều lệch

### 6.1 Chỗ đặt

Thêm **một bước** vào cuối job `e2e-golden-path` (`.github/workflows/ci.yml:124-227`), sau bước
MCP OAuth (`:226`). Job này đã có Postgres 16, Redis, `pnpm install` và timeout 20 phút. Bước
mới dùng database riêng trên cùng service, nên không đụng ba suite đang dùng database
`lumibase`.

```yaml
      - name: Schema compatibility with the previous release (old code on new schema, and the reverse)
        run: node scripts/schema-compat.mjs
```

### 6.2 `scripts/schema-compat.mjs`

Đầu vào: `migration-policy.json` (Baseline), `DATABASE_URL` (để suy URL quản trị), `REDIS_URL`.
`COMPAT_BASE_REF` ghi đè ref khi cần.

1. **Lấy Baseline.** `git fetch --depth 1 origin <ref>` rồi `git worktree add --detach
   $RUNNER_TEMP/lumibase-prev FETCH_HEAD`. `pnpm install --frozen-lockfile --ignore-scripts`
   trong worktree. Không lấy được ref thì thoát 1 với thông báo nêu ref.
2. **Chiều A.** `CREATE DATABASE lumibase_compat_a`. Runner hiện tại `apply`. Runner Baseline:
   theo `runnerToleratesNewerSchema` (Requirement 7.3). Golden path **của Baseline** trên
   database này. Rồi golden path của cây hiện tại trên cùng database.
3. **Chiều B.** `CREATE DATABASE lumibase_compat_b`. Runner hiện tại `apply` với
   `MIGRATE_TARGET=<baseline.lastTag>`. Golden path hiện tại. Runner hiện tại `apply` không
   target. Golden path hiện tại lần nữa.
4. Xoá hai database và worktree. In bảng thời gian.

Mỗi lần chạy golden path: `pnpm --filter @lumibase/cms exec vitest --run
src/__tests__/golden-path.e2e.test.ts` với `DATABASE_URL` trỏ database tương ứng; đỏ khi mã
thoát khác 0, khi output có `Skipping`, hoặc khi dòng tổng kết không báo ít nhất 1 test qua.

Khi `baseline.lastTag` bằng dòng journal cuối (chưa có migration mới), cả hai chiều vẫn chạy.
Chúng rẻ, và chiều A khi đó vẫn kiểm runner Baseline.

### 6.3 Lấy bản trước bằng cách nào

Git ref, không phải image. Lý do:

- Job chạy ở mọi PR; build hoặc kéo image và dựng kind là ≈15 phút (B224) và `helm.yml` chỉ
  chạy theo path filter (`.github/workflows/helm.yml:7-45`).
- Kéo `ghcr.io/…:2.7.0` phụ thuộc registry và quyền đọc package **[Giả định]**: tôi không kiểm
  package có public không.
- Lockfile hai bản gần giống nhau nên cài lần hai gần như chỉ link từ store đã ấm **[Đo]** 3,2 s.

Cái mất: không kiểm Dockerfile và entrypoint của bản cũ. Chấp nhận, vì hành vi entrypoint chỉ
phụ thuộc mã thoát của runner, và runner được gọi trực tiếp ở bước 2.

### 6.4 Baseline khi v2.7.0 chưa có tag

Checkout hiện tại là ứng viên 2.7.0 (PR chưa merge), và repo chưa có tag `v2.7.0`. Bước 1 sẽ đỏ
nếu `ref` là `v2.7.0` mà tag chưa tồn tại. Điều phối đã chốt **(a)** (2026-12-25). Nếu `0098` của E16 vào 2.7.0 thì `lastTag` của Baseline là `0098…`, không phải `0097…`; lấy từ journal của commit phát hành, không chép từ spec này. Hai phương án đã xét:

- (a) *Đề xuất.* Giữ `baseline.release = 2.7.0`, `lastTag = 0097…`, và đặt `ref` là SHA của
  commit phát hành 2.7.0 trên `main` ngay khi PR merge; đổi sang tag khi có tag. Nếu E11 phải
  xanh trước khi 2.7.0 merge, tạm đặt `COMPAT_BASE_REF` trong workflow trỏ nhánh ứng viên.
- (b) Baseline là 2.6.0 (`0185dc0b`, `lastTag = 0093…`) cho tới khi có tag. Cả hai chiều đã xanh
  với cặp này **[Đo]** (§2.4), nhưng khi đó `0094`–`0097` thành Unreleased và `0096` cần một
  Exception (§3.6).

### 6.5 Thời gian

Cục bộ **[Đo]**: 2 lần migrate đầy đủ + 1 lần tới target ≈ 9 s; 5 lần golden path ≈ 5–13 s mỗi
lần; cài worktree 3 s. Tổng dưới 90 s.

Trên runner GitHub **[Giả định]**: cài worktree 30–90 s (store được cache bởi bước sẵn có,
`ci.yml:197`), vitest chậm hơn 2–3 lần. Ước 2–4 phút, trong timeout 20 phút hiện có.
Implementer ghi số đo thật; vượt 4 phút thì bỏ lần golden path thứ hai của chiều B trước.

### 6.6 Chứng minh gì

Chứng minh, cho đúng cặp (Baseline, cây hiện tại):

- Runner của bản trước khởi động được trên schema mới (hoặc, với Baseline ≤ 2.7.x, rằng đường
  vòng đã ghi trong docs là cần thiết và đủ).
- Code bản trước chạy trọn setup → đăng nhập → tạo collection → tạo, publish, đọc item → cô lập
  hai site trên schema mới. Tức mọi `INSERT`/`SELECT` của Drizzle trên các bảng lõi còn hợp lệ.
- Code mới chạy cùng đường đó trên schema của bản trước, rồi trên chính database đó sau khi
  nâng lên.
- Code mới đọc được database mà code cũ vừa ghi.

Không chứng minh:

- Bảng ngoài golden path: flows, agent run, forms, newsletter, realtime, CDC, DAM. Một cột bị
  xoá ở đó chỉ bị lint bắt.
- Worker và queue; hai phiên bản chạy **đồng thời** (ở đây chúng chạy lần lượt trên một
  database); Studio; đường Cloudflare Workers.
- Image, entrypoint, Helm chart của bản trước.
- Nhảy quá một bản.

Mở rộng đường smoke sang flows và worker: B364.

### 6.7 Đã cân nhắc và loại

- **Job riêng.** Lặp lại 60 dòng setup và một lần `pnpm install`. Brief ưu tiên mở rộng job có sẵn.
- **Kịch bản hai image trong kind smoke.** Đúng thực tế nhất, chậm nhất, không chạy ở mọi PR. B367.
- **Chạy toàn bộ integration suite của bản trước.** 19+ suite, dùng chung và reset bảng
  (`ci.yml:238-241`), sẽ đỏ vì lý do không liên quan tới schema.
- **Chỉ kiểm boot và `/health` ở chiều B** như B224 gợi ý tối thiểu. Golden path chỉ tốn 5 s và
  kiểm đường ghi, là nơi B224 thật sự vỡ (Drizzle liệt kê mọi cột trong `INSERT`).
- **Đưa parity và compat vào `db-integration`.** Parity ở đó (cần Postgres, không cần Redis).
  Compat cần golden path và Redis với cấu hình của job E2E, nên ở job E2E.

## 7. Replica cũ và mới chạy cùng lúc

Sự kiện đã kiểm, và phần được phủ sau epic này:

| Trạng thái chung | Sự kiện | Sau E11 |
|---|---|---|
| **Schema** | — | Lint (§3) + chiều A (§6). **Được kiểm.** |
| **Runner** | §2.3 | Sửa và có test (§4). **Được kiểm.** |
| **Queue** | Envelope BullMQ là `(jobName, data)`, không version, không prefix theo phiên bản (`packages/runtime/src/adapters/docker/queue.ts:17-38`). Consumer Docker gặp `job.name` lạ thì bỏ qua và job được coi là xong (`apps/cms/src/services/flow-run-service.ts:326-328`). Đường Cloudflare parse bằng Zod, lỗi thì retry rồi DLQ **[Giả định]**: theo khảo sát phụ, tôi không mở lại | **Không được kiểm.** Quy tắc DoD: job name mới hoặc trường payload bắt buộc mới phải nằm sau release flag `dark` (đã là yêu cầu của `agent-operability-contract.md` §1), và không bật flag khi rollout chưa xong; trường mới của payload là tuỳ chọn. B361 |
| **Cache** | Khoá ghép tay, không có epoch chung. Giá trị đọc ra được tin, không validate **[Giả định]** theo khảo sát phụ. Chỉ một khoá có version hình dạng, tăng bằng tay: `release-flags:site:v2:{siteId}` (`apps/cms/src/modules/release-flags/service.ts:56`). TTL cứng dài nhất tìm thấy: 900 s (`apps/cms/src/services/schema-service.ts:425`) | **Không được kiểm.** Quy tắc DoD: đổi hình dạng giá trị cache thì đổi hậu tố version của khoá, theo mẫu trên. Phơi nhiễm bị chặn bởi TTL. B363 |
| **Settings** | `lumibase_settings.value` là jsonb không version; mỗi tính năng tự parse. Hai chỗ đọc dùng `.strict()` (`apps/cms/src/services/files/dam-settings.ts:63`, `packages/contracts/src/schemas/password-policy.ts:49`), nên một trường do bản N thêm làm bản N−1 bỏ cả object và dùng mặc định | **Không được kiểm.** Quy tắc DoD: trường mới là tuỳ chọn có mặc định; bên đọc không `.strict()`. B362 |
| **Realtime** | Envelope có `v: 1`; bên nhận từ chối version khác (`packages/runtime/src/adapters/docker/realtime-redis.ts:124,269`) | Đã an toàn theo thiết kế sẵn có. Không đổi |
| **Release flag** | Khoá lạ trong manifest được giữ và báo, không được đánh giá (`apps/cms/src/modules/release-flags/service.ts:126`). "A flag gates code, never schema" (`registry.ts:26-28`) | Đã an toàn. Lint là phần cơ giới hoá câu thứ hai |
| **Cron leader lock** | Một replica bất kỳ, cũ hay mới, có thể giữ lock **[Giả định]** theo khảo sát phụ | **Không được kiểm**, không có quy tắc. Ghi trong docs |

Vì sao không thêm version vào queue, cache, settings trong epic này: mỗi thứ đụng một tầng runtime
mà E11 không sở hữu và ba epic song song đang sửa; chưa có sự cố nào được ghi nhận ở các tầng đó
(khác với schema: B224 là sự cố thật); và release flag `dark` đã che phần lớn rủi ro queue cho
tính năng mới. Docs nói thẳng đây là kỷ luật, không phải cổng.

## 8. Agent vận hành

E11 không có tính năng runtime để bật, nên bảy năng lực của
`agent-operability-contract.md` §1 ánh xạ sang lệnh:

| Năng lực | Với E11 |
|---|---|
| Discover | `pnpm db:check --json`; `migration-policy.json`; mục "Add a migration" của `CLAUDE.md` |
| Preflight | Trong repo: `pnpm db:lint --json`. Trên instance: skill `preflightUpgrade` → `schema.rollingSafe`, `migrationWarning`, `migrations.pending`, `migrations.databaseAhead` |
| Enable / disable | Không có công tắc. Lint luôn chạy; lối đi duy nhất là Exception trong PR, người merge |
| Modify | Thêm Exception (agent **đề xuất** trong PR, người duyệt); `pnpm db:snapshot` |
| Upgrade | `pnpm db:release-baseline <version>` trong skill `release` |
| Verify | `pnpm db:check`; `pnpm db:compat` khi có Postgres và Redis |
| Roll back | Revert commit. Không có dữ liệu runtime. Sửa runner (§4) là additive về hành vi: trường hợp trước đây thoát 1 nay thoát 0 |

Không khai release flag vì không có đường code runtime nào để che: lint và CI không chạy trên
instance, và sửa runner không được phép có công tắc tắt (tắt nó là quay lại lỗi §2.3). Tiền lệ:
D14 (`decisions.md`).

Giới hạn cần nói thẳng trong runbook: preflight chạy trên bản **đang chạy**, tức bản cũ. Trường
`schema` trong preflight chỉ có từ 2.8.0, nên lần nâng 2.7 → 2.8 agent chỉ thấy
`migrationWarning` (bản cũ đọc được vì trường đó có từ trước, `releases.ts:16`). Vì vậy
Requirement 8.1 làm `migrationWarning` mang thông tin thật ngay từ 2.8.0.

## 9. Manifest phát hành

`scripts/build-release-manifest.mjs` hôm nay giữ `migrationWarning` từ file đã commit hoặc biến
môi trường (`:45-50`). Đổi thành:

- Đọc `migration-policy.json` và journal; khoảng của bản phát hành là `(baseline.lastTag, dòng
  cuối]`.
- `migrationWarning = có Exception trong khoảng || LUMIBASE_MIGRATION_WARNING === 'true'`.
- `schema = { from, to, count, rollingSafe, rollbackTo, exceptions }`. `count = 0` thì `from` và
  `to` là `null`.
- Script vẫn idempotent (yêu cầu ở đầu file, `:5-13`): cùng cây nguồn cho cùng output.

`pnpm db:release-baseline <version>` (trong `scripts/check-migrations.mjs --release-baseline`):
ghi hash cho mọi tag chưa có, đặt `baseline` thành `{ release: <version>, ref: v<version>,
lastTag: <dòng cuối>, runnerToleratesNewerSchema: true }`. Chạy **sau** khi manifest của bản đó
đã sinh, và là bước cuối của skill `release`. Từ bản 2.8.0, `runnerToleratesNewerSchema` luôn
`true`.

Preflight (`apps/cms/src/modules/upgrade/`): `channelSchema` thêm `schema: z.object({…}).optional()`
(`releases.ts:11-18`); `Preflight` thêm `readonly schema: … | null` (`service.ts:126-147`);
`runPreflight` gán `release?.schema ?? null`. Không thêm phần tử vào `checks` (`service.ts:171-221`),
nên `canUpgrade` (`:239`) không đổi. Skill `preflightUpgrade` trải nguyên object
(`agent-tools.ts:208`) nên không cần sửa.

Đây là phần duy nhất của E11 chạm `apps/cms` và là slice đầu tiên bị cắt (tasks, "Cut line").

## 10. Backlog mở (B360–B369)

| Id | Nội dung |
|---|---|
| B360 | Đặt tên tường minh cho 81 constraint lệch tên (D2, D3) trong `schema.ts`; rút khỏi ledger |
| B361 | Consumer queue Docker bỏ qua `job.name` lạ trong im lặng; nên ném lỗi để job vào failed set |
| B362 | Hai chỗ đọc settings dùng `.strict()`; đổi sang bỏ qua trường lạ, và test chặn `.strict()` mới |
| B363 | Quy ước version hình dạng cho khoá cache chưa được cơ giới hoá |
| B364 | Mở rộng đường smoke của `schema-compat` sang flows, agent run, worker |
| B365 | Instance không công bố phiên bản của các replica; server không cảnh báo khi database đi trước nhiều bản |
| B366 | `db:generate` đặt `when` bằng `Date.now()`, nhỏ hơn các `when` đặt tay; cần lệnh bọc `db:new` |
| B367 | Kịch bản hai image (N−1 và N) trong kind smoke |
| B368 | `migrations/rls-policies.sql` không được lint, parity test hay job lệch phiên bản phủ (§3.8); E12 dùng điểm móc `COMPAT_AFTER_MIGRATE` để chạy chiều A với RLS `enforce` |
| B369 | (chưa kiểm) schema Zod của consumer content queue trên Cloudflare có thể thiếu trường `l10n` mà producer gửi; cần xác minh |

Setup Impact: dòng `610`, kết quả `n/a` (không có bước khởi tạo; instance có sẵn không cần
backfill). `611–619` không dùng.

## 11. Rollback của chính epic

- Lint, snapshot, parity, compat: revert commit; không có trạng thái runtime.
- Sửa runner: revert đưa lỗi §2.3 trở lại, không mất dữ liệu.
- `releases.json`: trường `schema` là tuỳ chọn; bỏ đi thì preflight trả `null`.
- Xoá `0000_snapshot.json`: khôi phục từ git nếu cần; runner không đọc snapshot
  (`migration-runner.ts:196-202` chỉ đọc `_journal.json`), image không bị ảnh hưởng.

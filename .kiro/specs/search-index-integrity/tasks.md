# Tasks — `search-index-integrity` (v2.7.0 · E16)

> Đi kèm `requirements.md`, `design.md`. Mỗi task là **một commit**. Đường dẫn tính từ gốc repo.
> Lệnh test: `pnpm -F @lumibase/cms test -- <file>`; test `*.db.integration.test.ts` cần
> `DATABASE_URL` trỏ tới một Postgres đã `pnpm db:migrate`. Cuối mỗi slice: `pnpm typecheck`.
>
> **Kiểm đột biến** (bắt buộc cho mọi task có nhãn 🔒): sau khi test xanh, tạm bỏ đúng phép kiểm
> nêu ở dòng "Đột biến", chạy lại, test nêu tên phải **đỏ**, rồi hoàn nguyên. Ghi vào báo cáo
> từng dòng: đột biến nào, test nào đỏ. Đột biến không làm test nào đỏ nghĩa là task chưa xong.
>
> Không sửa, bỏ qua hay nới test có sẵn để xanh. Test có sẵn mã hoá đúng hành vi mà epic này cố
> ý đổi thì được sửa, và phải liệt kê trong báo cáo (đã biết trước: ghi ở từng task).
>
> Repo công khai và các bản trước đã phát hành: tên test, comment và commit message mô tả hành vi
> đúng ("search khớp items API"), không mô tả cách khai thác bản cũ.

## Thứ tự và phụ thuộc

```
Nhóm 1 (v2.7.0):  G1-T1 ─► G1-T2 ─► G1-T3 ─► G1-T4 ─► G1-T6 (slice 1.5) ─► G1-T7 (slice 1.7) ─► G1-T8 (slice 1.8) ─► G1-T5
Nhóm 2 (v2.8.0):  G2-T1 … G2-T6, độc lập với nhau, làm sau khi Nhóm 1 merge
```

Nhóm 1 không có migration, không flag. Chỉ G1-T8 đổi `packages/runtime` (thêm một method).

---

## Nhóm 1 — Live check (Req 1–5)

### G1-T1 · 🔒 `ItemService.readableIds`

- **File:** `apps/cms/src/services/item-service.ts` (cạnh `list`, `:1340`).
- **Làm:** design §4.1.
- **Test:** mới `apps/cms/src/services/__tests__/item-readable-ids.db.integration.test.ts`
  (Postgres thật, hai site, hai collection; quyền qua `itemServiceForPrincipal` + spy
  `PermissionService.prototype.canAccess` trả một `CompiledPermission` cho trước):
  1. không rule: trả đúng các id đang sống; id đã soft delete, id không tồn tại ⇒ không có;
  2. rule trên field trong `data` (`_eq`): chỉ id thoả;
  3. rule trên cột `status` với `_eq`, `_neq`, `_in`, `_nin`: kết quả **bằng** tập id của
     `list()` cho cùng quyền (so sánh trực tiếp hai tập);
  4. rule trên `user_created` với `$CURRENT_USER`: bằng `list()`;
  5. item có khoá `status` trong `data` khác giá trị của cột: kết quả theo **cột**;
  6. id tồn tại ở site B, gọi từ site A ⇒ không có; id thuộc collection khác cùng site ⇒ không có;
  7. `publicationState: 'live'` trên service ⇒ item `draft` không có;
  8. `ids = []` ⇒ `Set` rỗng và không có truy vấn nào (spy `db.select`);
  9. không có quyền `read` ⇒ ném `FORBIDDEN`; collection lạ ⇒ `NOT_FOUND`;
  10. 501 id ⇒ `VALIDATION`; id lặp được khử.
- **Đột biến:** (a) bỏ `permClause` ⇒ test 2, 3, 4 đỏ; (b) bỏ `isNull(items.deletedAt)` ⇒ test 1
  đỏ; (c) bỏ `scopeSite` ⇒ test 6 đỏ; (d) bỏ `eq(items.collectionId, …)` ⇒ test 6 đỏ; (e) bỏ
  `publicationStateClause` ⇒ test 7 đỏ.
- **Xong khi:** test xanh với `DATABASE_URL`; `pnpm typecheck` xanh; năm đột biến ghi trong báo cáo.

### G1-T2 · 🔒 Route dùng Live check, bỏ đánh giá rule trên Hit

- **File:** `apps/cms/src/routes/search.ts` (`visibleHits` `:164-180`, nhánh cross-collection
  `:399-410`, nhánh một collection `:480-499`).
- **Làm:** design §4.2. Xoá mọi lời gọi `permissionService.matches` trong file này.
- **Test có sẵn phải sửa (liệt kê trong báo cáo):**
  `apps/cms/src/routes/__tests__/search.test.ts`, `search-hidden-fields.test.ts`,
  `apps/cms/src/__tests__/search-locale.db.integration.test.ts`: các spy
  `PermissionService.prototype.matches` không còn tác dụng. Test unit dùng db giả
  (`makeDb`, `search.test.ts:21`) ⇒ spy `ItemService.prototype.readableIds` trả tập id mong
  muốn. Test "drops rows failing the rule" (`search.test.ts:103`) giữ nguyên ý: Hit thứ hai bị
  bỏ vì không nằm trong tập Readable.
- **Test mới:** `apps/cms/src/__tests__/search-live-check.db.integration.test.ts` (mẫu harness:
  `search-locale.db.integration.test.ts`; provider trong bộ nhớ có cờ làm lỗi `index`/`delete`;
  `matches` **không** bị spy; đối chứng mỗi ca là `ItemService.list` của cùng người gọi):
  1. rule trên `data`, item rời rule trong khi `index` lỗi ⇒ search không trả item; khớp `list`;
  2. soft delete trong khi `delete` lỗi ⇒ không trả, cho cả người gọi có rule lẫn không rule;
  3. hard delete trong khi `delete` lỗi ⇒ không trả;
  4. rule `status _eq 'published'`: item `published` **được** trả, item `draft` không; khớp `list`;
  5. rule `status _neq 'draft'`, `_nin ['draft']`: khớp `list`;
  6. khoá `status` trong `data` khác cột ⇒ khớp `list`;
  7. tài liệu trong index có id của một item thuộc **site khác** (ghi thẳng vào index của site
     A một id chỉ tồn tại ở site B) ⇒ không trả;
  8. tài liệu có id của item thuộc **collection khác** cùng site ⇒ không trả;
  9. cross-collection (`collection` vắng): ca 1, 2, 5 lặp lại ⇒ không trả;
  10. field whitelist `['title']` + ca 1 ⇒ không trả; với item còn Readable ⇒ trả, chỉ có
      `title` và meta (mask không đổi);
  11. người gọi có `locale` (collection có field translatable): ca 2 ⇒ không trả.
- **Đột biến:** (a) cho `visibleHits` bỏ qua tập Readable (giữ mọi Hit) ⇒ ca 1, 2, 3, 5, 7, 8,
  9, 11 đỏ; (b) khôi phục `matches` trên Hit thay cho Live check ⇒ ca 2, 4, 5, 6 đỏ; (c) chỉ
  chạy Live check khi `rowRestricted(permission)` ⇒ ca 2 (không rule), 3 đỏ.
- **Xong khi:** các test trên xanh; toàn bộ `pnpm -F @lumibase/cms test` xanh; ba đột biến ghi
  trong báo cáo.

### G1-T3 · 🔒 Fail closed, tổng số, `meta.liveChecked`

- **File:** `apps/cms/src/routes/search.ts`; `packages/sdk/src/types.ts` (`:709`, thêm
  `liveChecked?: boolean`); `apps/cms/openapi.yaml` (schema meta của `/search`).
- **Làm:** design §4.2 (lỗi), §4.3.
- **Test** (thêm vào `search.test.ts`, db giả + spy `readableIds`):
  1. một collection, `readableIds` ném lỗi ⇒ `503`, body không có `data`;
  2. cross-collection, `readableIds` ném cho collection X ⇒ `200`, không Hit nào của X, Hit
     của Y còn; có một `console.warn` không chứa dữ liệu Hit;
  3. engine trả 0 Hit ⇒ `readableIds` không được gọi;
  4. không rule, engine `totalHits = 10`, Window 5 Hit, 2 bị bỏ ⇒ `data.length = 3`,
     `meta.totalHits = 8`;
  5. có rule, cùng dữ liệu ⇒ `meta.totalHits = 3`;
  6. `meta.liveChecked === true` ở cả hai nhánh; response không có khoá `dropped`;
  7. provider vắng ⇒ `503`, engine ném ⇒ `503` (không đổi);
  8. Cohort caller (service của request có `publicationState: 'live'`), không rule ⇒
     `meta.totalHits === data.length`;
  9. cross-collection: collection lỗi có trong `meta.failedCollections`; collection người gọi
     không đọc được và collection chưa có index **không** có trong đó.
- **Đột biến:** (a) bắt lỗi `readableIds` rồi trả Hit chưa kiểm ⇒ test 1, 2 đỏ; (b) trả tổng
  của engine cho người gọi có rule ⇒ test 5 đỏ.
- **Xong khi:** test xanh; `pnpm typecheck` xanh; SDK build xanh.

### G1-T4 · Đo độ trễ

- **Làm:** Req 4.4. Bảng ≥ 1 000 000 dòng trong một collection; `EXPLAIN (ANALYZE)` câu truy
  vấn do `readableIds` sinh ra (bật log truy vấn của drizzle để lấy đúng SQL) với 20 và 200 id,
  không rule / rule trên `status` / rule trên hai khoá `data`. Thêm một lần đo đầu-cuối của route
  với provider trong bộ nhớ: trung vị có và không có Live check.
- **Kết quả:** ghi vào `review-log.md`, cạnh số của design §7. Không commit script hay dữ liệu.
- **Xong khi:** có bảng số; kế hoạch là Index Scan trên `lumibase_items_pkey`; lệch quá 5 lần so
  với §7 thì có giải thích.

### G1-T6 · 🔒 Slice 1.5: erasure, retention, crypto-shred gỡ tài liệu (Req 5b)

- **File:** `apps/cms/src/services/erasure-service.ts`, `routes/admin-erasure.ts`,
  `services/scheduler-worker.ts` (`sweepRetention`), `services/item-service.ts`
  (`cryptoShred`, `hardDelete`), `services/content-indexing-worker.ts`,
  `cloudflare-content-queue.ts` (schema của job).
- **Làm:** design §4.5.
- **Test** (mở rộng `services/__tests__/erasure-retention-sar.db.integration.test.ts`, provider
  trong bộ nhớ có cờ làm lỗi `delete`):
  1. erasure `hard_delete` và `crypto_shred`, retention `hard_delete` và `crypto_shred`: sau khi
     chạy, tài liệu không còn trong provider (bốn ca);
  2. `ItemService.cryptoShred` gọi trực tiếp ⇒ tài liệu không còn;
  3. erasure với `delete` lỗi: row đã xoá, request `failed`, response và audit có id với
     `failed`, có đúng một audit `data_erased` với `recordCount` đúng; `execute` lại với
     provider khoẻ ⇒ `completed`, tài liệu không còn, không có `data_erased` thứ hai;
  4. retention với `delete` lỗi: row đã xoá, audit `retention_applied` có id thất bại;
  5. không có provider ⇒ erasure `completed`, kết quả mang trạng thái "không có search";
  6. job `search:index` của item đã crypto-shred hoặc đã xoá, xử lý sau đó ⇒ không ghi tài liệu;
  7. hai site: erasure ở site A không gỡ tài liệu cùng id trong index của site B.
- **Đột biến:** (a) bỏ lời gọi gỡ trong `cryptoShred` ⇒ ca 1 (hai ca crypto_shred), 2 đỏ; (b)
  không truyền provider vào `ErasureService` / `sweepRetention` ⇒ ca 1 đỏ; (c) nuốt lỗi gỡ ⇒
  ca 3, 4 đỏ; (d) bỏ phép kiểm DEK/row trong worker ⇒ ca 6 đỏ.
- **Xong khi:** test xanh; đột biến ghi trong báo cáo; không có migration.

### G1-T7 · 🔒 Slice 1.7: field mã hoá không vào tài liệu, không ra khỏi route (Req 5c)

- **File:** `apps/cms/src/services/item-service.ts` (`indexItem`),
  `services/search-localization.ts`, `services/content-indexing-worker.ts`,
  `routes/search.ts` (`unreadableSearchAttribute`, bước bỏ field trước `maskSearchHit`).
- **Làm:** design §4.6. Viết test **trước**, chạy trên code chưa sửa và ghi vào báo cáo rằng
  các ca 1, 4, 5 đỏ; rồi mới sửa.
- **Test:** mới `apps/cms/src/__tests__/search-encrypted-fields.db.integration.test.ts`
  (Postgres thật, `EnvKeyProvider`, collection có một field thường và một field `encrypted`
  đứng trước trong `data`; provider trong bộ nhớ):
  1. người ghi có `read_decrypted`, người ghi không có, người ghi hệ thống, `bulk`,
     `reindexSearch` do admin gọi: tài liệu trong provider không có khoá của field mã hoá,
     `_title` không bằng giá trị của nó, không có lá `_l10n`/`_flat` của nó;
  2. đường queue: payload của job `search:index` không có giá trị đó; một job dựng tay theo
     dạng cũ (có giá trị) đi qua worker ⇒ tài liệu không có nó;
  3. search theo `locale`: `attributesToSearchOn` gửi cho provider không có field mã hoá;
  4. tài liệu **dạng cũ** ghi thẳng vào provider (có giá trị và `_title` bằng giá trị): Hit trả
     cho người đọc thường, cho người có `read_decrypted` và cho admin đều không có khoá đó, và
     `_title` là giá trị suy ra từ phần còn lại; đối chứng: items API của cùng người đọc;
  5. `filter` và `sort` nhắc tới field mã hoá ⇒ 403 `FIELD_FORBIDDEN` với mọi người gọi; ở
     cross-collection collection đó không được search;
  6. collection không có field mã hoá: tài liệu và Hit không đổi so với trước (không hồi quy).
- **Đột biến:** (a) bỏ bước bỏ field trong `indexItem` ⇒ ca 1, 2 đỏ; (b) bỏ bước bỏ field
  trong worker ⇒ ca 2 (job dạng cũ) đỏ; (c) bỏ bước bỏ field ở route ⇒ ca 4 đỏ; (d) chỉ áp
  bước ở route cho người không có `read_decrypted` ⇒ ca 4 (admin) đỏ; (e) bỏ nhánh field mã hoá
  trong `unreadableSearchAttribute` ⇒ ca 5 đỏ.
- **Xong khi:** test xanh; năm đột biến và kết quả "đỏ trước khi sửa" ghi trong báo cáo.

### G1-T8 · 🔒 Slice 1.8: reindex dọn mọi tài liệu mồ côi (Req 5d)

- **File:** `packages/runtime/src/interfaces/search.ts` (`documentIds`), hai adapter search,
  `apps/cms/src/routes/search.ts` (`removeOrphanedDocuments`, `POST /reindex`),
  `apps/cms/src/services/item-service.ts` (`reindexSearch`, nếu con trỏ pha dọn đặt ở đó),
  `apps/cms/scripts/reindex.ts` và mọi client của `/search/reindex`.
- **Làm:** design §4.7.
- **Test:** mới `apps/cms/src/__tests__/search-reindex-orphans.db.integration.test.ts`
  (Postgres thật; provider trong bộ nhớ **mô phỏng trần phân trang**: `search()` không bao giờ
  trả quá 1000 kết quả tính cả `offset`, `documentIds()` thì không có trần):
  1. collection **không** có field translatable, index có tài liệu của item đã hard delete, đã
     soft delete và của id chưa từng tồn tại ⇒ sau khi đi hết `nextCursor`, cả ba không còn;
     tài liệu của item sống còn nguyên;
  2. 2 500 tài liệu, trong đó 1 200 mồ côi rải đều (có cái nằm sau vị trí 1000) ⇒ sau khi đi
     hết, còn đúng 1 300; tổng `removed` = 1 200; request cuối có `orphanScan: 'complete'`;
  3. như ca 2 với provider áp dụng lệnh xoá **trễ** (xoá chỉ có hiệu lực sau request kế) ⇒
     kết quả cuối như ca 2, không tài liệu sống nào bị gỡ, và `orphanScan: 'complete'` chỉ xuất
     hiện sau một lượt không gỡ gì; với số lượt tối đa bị ép về 1 thì trả `'partial'`;
  4. mỗi request của pha dọn gọi `documentIds` đúng một lần với `limit` ≤ 500;
  5. hai site cùng tên collection và cùng một id: reindex site A chỉ đọc và gỡ trong index của
     A; id chỉ sống ở site B thì bị gỡ khỏi index của A;
  6. provider không có `documentIds` ⇒ response có `orphanScan: 'partial'`;
  7. adapter: test đơn vị cho `documentIds` của hai adapter (URL, `fields=id`, `offset`,
     `limit`, tên index theo `searchIndexName`).
  Nếu có Meilisearch thật (`MEILI_TEST_HOST`), chạy ca 2 trên nó và ghi kết quả; không có thì
  ghi rõ là chưa chạy với engine thật.
- **Đột biến:** (a) chỉ chạy pha dọn khi collection có `SearchLocalization` ⇒ ca 1 đỏ; (b) đọc
  id bằng `search('')` thay cho `documentIds` ⇒ ca 2 đỏ; (c) bỏ lượt quét lặp lại sau một lượt có gỡ ⇒ ca 3 đỏ (kèm một khẳng định về số request của
  pha dọn); (d) bỏ `scopeSite` / `collection_id` trong truy vấn id
  sống ⇒ ca 5 đỏ.
- **Xong khi:** test xanh; bốn đột biến ghi trong báo cáo; client reindex trong repo đi hết cả
  hai pha.

### G1-T5 · Tài liệu, CHANGELOG, DoD

- **File:** `docs/en/features/search.md` + `docs/vi/features/search.md` (cùng commit; kiểm
  `sourceLang` ở front matter trước khi sửa; chạy quy trình `docs:i18n` của `CLAUDE.md`);
  `docs/en/api/hono-api-spec.md` + bản vi nếu có mô tả meta của `/search`; `CHANGELOG.md`;
  `.kiro/specs/admin-setup-wizard/setup-impact.md` (hàng `660`, `n/a`);
  `.kiro/steering/out-of-scope-backlog.md` (B181: đóng phía đọc; thêm B410–B418 theo design §11,
  lời văn trung tính).
- **Làm:** Req 5.4, 5.5; design §9, §12. Mục "Agent runbook" đủ 7 dòng. CHANGELOG có mục
  **Security** và upgrade note theo Req 5.5, không mô tả cách khai thác bản cũ.
- **Xong khi:** `pnpm docs:i18n:parity`, `docs:i18n:verify`, `stamp-pair --verified`,
  `docs:i18n:detect` cho cặp `features/search.md` sạch; DoD §2 (Setup impact), §2b (hai site:
  G1-T1 ca 6, G1-T2 ca 7), §2c (không route mới), §2d (không đổi contract native host: chỉ thêm
  một trường meta tuỳ chọn) được ghi trong báo cáo.

---

## Nhóm 2 — v2.8.0 (không làm trong v2.7.0)

Phác thảo để lập kế hoạch; mỗi task sẽ được viết đủ file/test/đột biến khi nhóm bắt đầu.

| Task | Việc | Req | Ghi chú |
|---|---|---|---|
| G2-T1 | Truyền `queue`/`search` cho các `ItemService` còn thiếu (trừ erasure/retention, đã làm ở G1-T6); test wiring quét mọi nơi dựng `ItemService` có ghi | 7.2 | design §10.1 |
| G2-T2 | Job `search:index` chỉ mang id; worker đọc row; `search:remove` kiểm row | 6 | Giữ đường xử lý payload cũ một bản phát hành |
| G2-T3 | `enqueue` lỗi ⇒ ghi trực tiếp; consumer DLQ trên Workers | 7.1 | |
| G2-T4 | Sweep theo `updated_at` + quét mồ côi, trên cron của cả hai runtime; endpoint báo độ lệch; phát job từ các đường ghi thô | 7.3, 8.1, 8.2 | An toàn khi chạy chồng (Workers không có leader lock) |
| G2-T5 | `SearchProvider.deleteIndex`; gọi khi xoá/đổi tên collection, xoá site | 8.3 | Đổi interface của `packages/runtime` |
| G2-T6 | Tài liệu mang phiên bản; nội dung Hit từ Live row; field mã hoá; trang đầy + con trỏ | 9, 10 | Đổi hợp đồng response ⇒ SDK, Studio, MCP tool |

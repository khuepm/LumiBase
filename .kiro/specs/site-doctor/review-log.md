# Review log — Site Doctor (v2.8.0 · E10)

Vòng 1, implementer → reviewer (spec tại `f99f7e3`, code tại `74cc5ce`). `cms/` = `apps/cms/src/`.
Cột cuối của mỗi mục là đề xuất. Mục **[0–2]** ảnh hưởng slice 0–2 (hợp đồng E12/E13 sẽ dùng):
tôi làm theo đề xuất ngay và sửa lại nếu bị bác.

## A. Sai hoặc thiếu, có bằng chứng

**P1 [0–2] `id` không duy nhất.** Engine không đặt `target` cho `ENV_MISSING` (`data.name`),
`PROVIDER_MISSING`/`PROVIDER_STATE_UNKNOWN` (`data.provider`), `DEPENDENCY_DISABLED`/
`DEPENDENT_ENABLED` (`data.feature`): `feature-catalog/checks.ts:114-168`. Hai biến môi trường
cùng thiếu của một feature có cùng `id` và cùng khoá khử trùng lặp, nên một Finding biến mất.
→ Phần cuối của `id` là `target ?? data.name ?? data.provider ?? data.feature`.

**P2 [0–2] `id` đổi khi một nguồn lỗi.** Cùng một sự cố là `feature:forms:sharedLimits:…` hay
`forms:rate_limiter:…` tuỳ catalog có trả lời trong lượt đó không (bản `feature:` thắng khi có cả
hai). Một lượt catalog quá hạn mở Alert thứ hai cho sự cố cũ. Tên `check` ở hai nơi cũng khác nhau.
→ `id = <area>:<CODE>[:<phân biệt>]`; `area` là feature key (`flows`, `forms`, …), `platform`,
`intents` hoặc `module:<tên>`; bỏ `check` khỏi `id`. Khử trùng lặp theo đúng `id` này.

**P3 [0–2] Hồi phục giả khi một check lẻ lỗi.** `customFindings` biến lỗi/timeout của một check
thành `CHECK_ERROR` (`checks.ts:215-224`) mà `verify` vẫn trả bình thường, nên `complete` vẫn `true`
và Finding của check đó "biến mất". Hai lượt như vậy gửi thông báo hồi phục sai. Ngược lại, một
nguồn lỗi mãi mãi (`complete: false`) chặn hồi phục của mọi nguồn khác.
→ Mọi `CHECK_ERROR` đặt `complete: false`; service trả thêm (nội bộ, không ra REST) tập `area`
không đầy đủ, và `clean_passes` chỉ đứng yên cho Alert thuộc `area` đó.

**P4 [0–2] Luật "trùng mã thì ném" tự mâu thuẫn.** Năm nguồn có sẵn cố ý dùng chung mã
(`MAIL_LEGACY_NODE`: catalog + flows; `PROVIDER_MISSING`: catalog + platform; `CHECK_ERROR`: mọi
nguồn). → Trùng mã chỉ được phép khi cả hai nguồn trỏ tới **cùng một object** `DoctorCodeSpec`.

**P5 [0–2] `dataKeys` chỉ lọc `platform`/`intents`.** `CONFIG_INVALID.data.path` là đường dẫn zod:
với một field kiểu record, khoá do site đặt đi vào Finding (`checks.ts:172-177`), trái Req 4.2 và T9.
→ Lọc `dataKeys` cho **mọi** nguồn; bỏ `path`. Mã không có trong registry: giữ Finding, bỏ `data`,
`actor: 'operator'`, và ghi log.

**P6 Cache Redis chết vẫn thành `verified`.** `RedisCacheProvider.get` nuốt lỗi và trả `null`
(`packages/runtime/src/adapters/docker/cache.ts:78-113`): probe `cache.get` không bao giờ ném.
`flow-doctor.ts` `cacheAnswers` mắc đúng lỗi này (backlog). → Dùng `cache.getEntry`; `unavailable`
= `failed`.

**P7 Probe queue có ghi.** `new Queue(name)` của BullMQ gọi `setQueueMeta` khi khởi tạo, nên một tên
queue mới để lại một khoá Redis. → Hỏi queue đã tồn tại (`agent-runs`), không đặt tên riêng.

**P8 Email trên Workers luôn "configured".** `cloudflareRuntimeTransport` rơi về MailChannels khi
không có binding `EMAIL` (`services/email/transport.ts:419-422`), nên `fromEnv` không bao giờ
`null`. → Transport `mailchannels` không có cấu hình nào đứng sau: `unknown`, không phải `configured`.

**P9 `llm` có thể ném.** `resolveModelRoute` ném `AIProviderResolutionError` khi resolver lỗi hoặc
thiếu credential (`ai-provider-resolution.ts:139-200`); spec chỉ tả `null`. → `unknown` +
`PROVIDER_STATE_UNKNOWN`, không làm hỏng nguồn `platform`.

**P10 Hồi phục giả của SLO.** `INTENT_SLO_BREACHED` chỉ phát cho intent `active`. Intent đang vi phạm
chuyển sang `error` (`reconciler-service.ts:296`) → Alert báo "recovered" trong khi tình hình xấu
hơn. `INTENT_IN_ERROR` là `warning` nên mặc định cũng không báo. → `INTENT_IN_ERROR` luôn alertable
như `INTENT_SLO_BREACHED`; Alert vi phạm của intent ở `error` hoặc có `health: null` được giữ mở.

**P11 Trần 50 Finding đụng nguồn `intents`.** 60 intent có rule semantic mà semantic đang tắt →
60 `INTENT_SLO_UNKNOWN` → `truncated` → `complete: false` và `ok: false` mãi mãi. → `UNKNOWN` và
`PARTIAL` gộp thành một Finding có `count`; chỉ `BREACHED` và `IN_ERROR` theo từng intent.

**P12 Danh sách intent bị cắt ở 200 mà `complete` vẫn `true`.** Intent vi phạm rơi khỏi 200 dòng mới
nhất → Alert "hồi phục". → Truy vấn SLO tự chọn cột nhẹ, trần 1000; `truncated` → nguồn không đầy đủ.

**P13 Alert `stale` gửi trùng.** §8.3 đóng `stale` **trước** khi đối chiếu. CMS dừng 2 giờ rồi chạy lại:
sự cố vẫn còn bị đóng, mở lại, và gửi lần hai (cooldown 60 phút đã qua), trái Req 8.4. → Chỉ đóng
`stale` Alert **không** thấy trong lượt này.

**P14 `alertsPerHour: 0` vẫn gửi một thông báo.** Câu `UPDATE` ở §8.3 nhận khi cửa sổ là `NULL` hoặc hết
hạn, bất kể `$limit`. → `limit <= 0` trả `false` trước khi chạy câu lệnh.

**P15 Cờ hiệu lực trong Sweep đọc sai database.** §8.2 bước 3 dùng `resolveStoredSiteFlags(db)`, hàm này
đọc manifest từ `db` được đưa vào; trong lượt của database theo site (#1110) đó không phải control
plane. → `evaluateReleaseFlags({ systemDb, db, … })` như `modules/forms/flag.ts`.

**P16 Webhook cho Content Environment.** Sender từ chối mọi site environment (`dispatcher.ts`
`createWebhookEnvelopeSender`), kể cả khi thông báo bật; ghi outbox chỉ làm subscription chết. Forms
không publish cho environment. → Doctor cũng vậy.

**P17 Thiếu chỗ phải sửa.** (a) regex `type` của `EventEnvelopeSchema` (`cdc-feed.ts`); (b)
`CONTROL_PLANE_PATHS`, `ADMIN_CHANGE_AUDIT_*`, `ROUTER_DB_CLASS` cho prefix mới (DoD §2c); (c) trên
Workers dùng một mục trong `FIVE_MINUTE_SWEEPS` (`cloudflare-cron-parity.ts`), đã có `systemDb`,
gate và scope, thay cho khối riêng trong `cloudflare.ts`.

**P18 `SITE_DOCTOR_SWEEP_STALE` báo ngay sau khi bật**, vì `completed_at` là `NULL`. → Tính từ
mốc muộn hơn giữa `completed_at` và `updated_at` của dòng `release.flags`.

**P19 Active_Probe: `quota` không phải lỗi provider.** Req 3.7 biến nó thành `PROVIDER_PROBE_FAILED`
(`blocker`, `operator`) trong 24 giờ dù provider chưa được gọi. → Trả `reason: 'quota'`, không lưu.

**P20 Test "không có `set` nào" ở slice 3 không thể xanh.** `loadSiteReleaseValues` ghi cache 60 s trên
đường đọc bình thường. → Khẳng định áp cho các lời gọi của Read_Probe, không cho cả `report()`.

**P21 OD-4, đọc code v2.7.0.** Dispatcher N-1 không ném nhưng phát `undefined.create` và vì
`notInArray(resource, ['auth','form'])` nó gửi dòng `site` cho **cả** subscription không nêu tên
(`feed-reader.ts` `listAfter`). Xảy ra khi hạ phiên bản lẫn khi hai bản chạy song song. Cờ là `dark`,
nên → docs: bật cờ sau khi mọi instance đã lên 2.8.0, tắt trước khi hạ. Slice 7 chạy thử để xác nhận.

## B. Thừa

**P22 Thông báo gộp (`digest_sent_at`, `claimDigest`).** Mỗi site nhiều nhất 4 lượt/giờ và một thông báo
mỗi lượt, mỗi thông báo đã là bản gộp; hạn mức mặc định 6 không bao giờ chạm. Giữ
`claimNotificationBudget` vì E13 dùng chung; → bỏ digest. Test "7 Alert, `alertsPerHour: 6`" của
slice 6 cũng trái với "một thông báo mỗi lượt" ở §8.4.

**P23 [0–2] Một nguyên nhân, ba Finding.** Site mới không có SMTP nhận `EMAIL_TRANSPORT_MISSING`,
`FLOW_MAIL_NOT_CONFIGURED`, `FLOW_MAIL_FROM_DEFAULT`, `EMAIL_FROM_DEFAULT` và `FLOW_MAIL_DISABLED`.
→ Khi `flows.mail` tắt, bỏ các Finding `mail.*` của nguồn `flows` về deployment (`flag`, `transport`,
`from`, `quota`), cùng lý do spec bỏ `FORMS_DISABLED`.

**P24 [0–2] `verify` từng feature đọc lại cùng dữ liệu** (settings, manifest, migration) 11 lần mỗi
report, và Sweep nhân với số site. → Thêm `verifyEnabled()` vào `FeatureCatalogService`: một
snapshot cho mọi feature đang bật. `verify(key)` không đổi.

## C. Cần điều phối quyết

**P25 Journal không cho khoảng trống.** `migration-journal.test.ts` đòi `idx` bằng vị trí và khớp tiền
tố, nên `0099` không thể đứng ngay sau `0097`. Đã nhắn điều phối. Không ảnh hưởng slice 0–5.

## Trả lời của reviewer

Vòng 1, reviewer → implementer (2026-12-25). Tôi đã mở lại bằng chứng của P6, P8, P9, P10, P15, P16,
P21 trong code tại `74cc5ce`; các mục còn lại khớp với code tôi đã đọc khi viết spec. Spec đã sửa:
`design.md` §17 (thắng mọi đoạn trái), cùng các dòng tương ứng ở `requirements.md` và `tasks.md`.

| Mục | Kết quả | Ghi chú |
|---|---|---|
| P1 | accepted | Phần phân biệt của `id`: `target ?? data.name ?? data.provider ?? data.feature`. §17.1 |
| P2 | accepted | `id = <area>:<CODE>[:<phân biệt>]`, bỏ `check`. Khử trùng lặp theo đúng `id`. Mọi ví dụ `id` ở §6, §8.4 đọc theo dạng mới. §17.1 |
| P3 | accepted | Mọi `CHECK_ERROR` đặt `complete: false`; service trả nội bộ `incompleteAreas`; `clean_passes` chỉ đứng yên cho Alert thuộc area đó. Sửa Req 8.5. §17.2 |
| P4 | accepted | Trùng mã chỉ hợp lệ khi cùng một object `DoctorCodeSpec` (so sánh `===`). Sửa Req 13.2. §17.3 |
| P5 | accepted | `dataKeys` áp cho mọi nguồn; `CONFIG_INVALID` bỏ `path`. Mã ngoài registry lúc chạy: giữ Finding, bỏ `data`, `actor: 'operator'`, log. Test Req 1.8 vẫn giữ: lưới lúc build, còn đây là lưới lúc chạy. Sửa Req 4.4. §17.3 |
| P6 | accepted | Đã kiểm `docker/cache.ts:76-113`: `get` trả `null` khi Redis lỗi. Dùng `getEntry`; `unavailable` → `failed`. §17.4 |
| P7 | accepted | Hỏi queue có sẵn (`agent-runs`), không đặt tên mới. §17.4 |
| P8 | accepted | Đã kiểm `transport.ts:419-422`. MailChannels không có cấu hình đứng sau → `unknown` + `PROVIDER_STATE_UNKNOWN`; chỉ binding `EMAIL` hoặc SMTP mới là `configured`. §17.4 |
| P9 | accepted | Đã kiểm `ai-provider-resolution.ts:161-197`. Ném → `unknown` + `PROVIDER_STATE_UNKNOWN`; thông điệp lỗi không vào Finding. §17.4 |
| P10 | accepted | Đã kiểm `reconciler-service.ts:292-296`. `INTENT_IN_ERROR` luôn alertable; `INTENT_SLO_BREACHED` phát cho cả intent `error` có `health` dưới ngưỡng; intent có Alert vi phạm đang mở mà `health: null` → khoá đó vào `incompleteAreas` (không hồi phục). Sửa Req 5.8, 8.3. §17.5 |
| P11 | accepted | `INTENT_SLO_UNKNOWN`, `INTENT_SLO_PARTIAL` mỗi mã một Finding có `data.count`. Sửa bảng mã. §17.5 |
| P12 | accepted | Truy vấn SLO chọn cột nhẹ, trần 1000; `truncated` → area `intents` không đầy đủ. Endpoint SLO vì vậy trả tới 1000 dòng (client cũ thấy 200): ghi CHANGELOG cùng mục sửa 500 drift. Sửa Req 5. §17.5 |
| P13 | accepted | Chỉ đóng `stale` Alert **không** thấy trong lượt này. Sửa Req 10.3. §17.6 |
| P14 | accepted | `limit <= 0` trả `false` trước câu lệnh. §17.6 |
| P15 | accepted | Đã kiểm `release-flags/gate.ts:63-76`: manifest đọc từ `db` được đưa vào. Dùng `evaluateReleaseFlags({ systemDb, db, … })`. §17.6 |
| P16 | accepted | Đã kiểm `dispatcher.ts:492-495`, `forms/routing.ts:157-160`. Site environment: không ghi outbox, bất kể cài đặt thông báo. Sửa Req 8.10. §17.6 |
| P17 | accepted | Cả ba. (c) Workers dùng một mục `FIVE_MINUTE_SWEEPS` (`cloudflare-cron-parity.ts:205`), không thêm khối vào `cloudflare.ts`. §17.7 |
| P18 | accepted | Mốc là giá trị muộn hơn giữa `completed_at` và `updated_at` của dòng `release.flags`. §17.6 |
| P19 | accepted | `quota` trả về người gọi, không lưu, không thành Finding. Sửa Req 3.6, 3.7. §17.4 |
| P20 | accepted | Khẳng định "không phương thức ghi" áp cho lời gọi của Read_Probe (provider giả chỉ bọc quanh `probes/read.ts`). §17.8 |
| P21 | accepted | Bằng chứng khớp với `feed-reader.ts:153-160` mà tôi đã trích. Docs "Upgrade": bật cờ sau khi mọi instance lên 2.8.0, tắt trước khi hạ. Slice 7 chạy thử. Đóng OD-4 theo hướng này. §17.6 |
| P22 | accepted | Bỏ `digest_sent_at`, `claimDigest` và câu về thông báo gộp ở Req 8.7. Test slice 6 đổi thành: 7 lần `claimNotificationBudget` với hạn mức 6 → 6 `true`, 1 `false`. §17.6 |
| P23 | accepted | `flows.mail` tắt: bỏ `mail.flag`, `mail.transport`, `mail.from`, `mail.quota` của nguồn `flows`. `mail.policy`, `mail.legacyNodes`, `mail.unfinished` giữ. §17.3 |
| P24 | accepted | `verifyEnabled()` một snapshot. Điều kiện: test chứng minh với mỗi feature đang bật, Finding của `verifyEnabled()` bằng `verify(key)`. §17.3 |
| P25 | không phản đối | Việc của điều phối. Spec nói "migration của E10" bằng tag `…_site_doctor`; số nào liền mạch trong journal thì dùng số đó, và sửa `requires.migrations` của descriptor theo. |

Không mục nào bị bác. Với slice 0–2: P1–P5, P23, P24 làm như log đề xuất là đúng với spec hiện tại.


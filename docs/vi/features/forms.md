---
version: 5
lastUpdated: 2026-12-26T18:48:38.058Z
sourceLang: en
translatedFrom: en
sourceHash: 9e446de7e72f53ee
mtEngine: manual
syncStatus: human-translated
codeVerified: 2026-12-26T18:48:38.058Z
codeVerifiedHash: 9e446de7e72f53ee
codeVerifiedClaims: 34
---

# Biểu mẫu

Thu câu trả lời từ website của bạn: dựng biểu mẫu trong Studio, đặt lên trang, rồi đọc những gì mọi
người gửi. Câu trả lời là dữ liệu cá nhân ngay từ bản đầu tiên, nên nó được mã hoá, mặc định bị ẩn và
được xoá đúng hạn. Thiết kế: [ADR-870](../architecture/decisions/adr-870-forms.md).

## 1. Dựng biểu mẫu

Mở **Settings → Forms** và chọn **Biểu mẫu mới**. Biểu mẫu có tên, khoá (`contact`) và trạng thái:

| Trạng thái | Khách truy cập nhận được |
|------------|--------------------------|
| `draft` | `404`, với họ biểu mẫu không tồn tại |
| `active` | Biểu mẫu, và nó nhận câu trả lời |
| `closed` | `410 FORM_CLOSED` |

Câu hỏi là một field của collection rút gọn còn những gì biểu mẫu công khai cần: văn bản ngắn hoặc dài,
email, địa chỉ web, số, có/không, ngày, một lựa chọn hoặc nhiều lựa chọn. Máy chủ kiểm tra câu trả lời
bằng chính đoạn mã kiểm tra item. Nội dung đồng ý có phiên bản: sửa nội dung sẽ tạo phiên bản mới, còn câu
trả lời cũ giữ phiên bản mà người đó đã đồng ý.

Một câu hỏi có thể kèm mẫu kiểm tra (biểu thức chính quy). Mẫu chạy trên máy chủ với những gì người lạ gõ
vào, nên mẫu có thể chạy chậm sẽ bị từ chối: hãy bắt đầu bằng `^`, dùng nhiều nhất hai phép lặp không giới
hạn (`+`, `*`), và đừng lặp một nhóm mà bên trong đã có phép lặp. Câu trả lời cho câu hỏi đó dài tối đa 200 ký tự.

Phần còn lại do hai quyền quản lý. `lumibase_forms` cho việc dựng biểu mẫu. `lumibase_form_submissions`
cho việc đọc câu trả lời, và hành động `read_decrypted` của nó cho việc xem dữ liệu cá nhân. Một số thay đổi
trên biểu mẫu tác động tới câu trả lời nên cần thêm quyền thứ hai: thêm người nhận cần `read`; rút ngắn thời
hạn lưu giữ và xoá một biểu mẫu đã có câu trả lời cần `delete`. Người dựng biểu mẫu vẫn quyết định câu hỏi
nào là dữ liệu cá nhân, nên chỉ cấp `lumibase_forms` cho người bạn tin tưởng giao việc đó.

## 2. Hiển thị biểu mẫu trên website

Mọi gói dưới đây dựng cùng một biểu mẫu, có bẫy spam ẩn, bước xác minh là người, thông báo ở từng câu hỏi
và lời cảm ơn. Không gói nào kèm kiểu dáng: hãy dùng các lớp `lumi-form-*`. Không cần token.

Vue và Nuxt:

```vue
<script setup lang="ts">
import { LumiForm } from '@lumibase/vue';
</script>

<template>
  <LumiForm form-id="contact" @submitted="() => console.log('sent')" />
</template>
```

Svelte:

```svelte
<script lang="ts">
  import { lumiForm } from '@lumibase/svelte';
  import { client } from '$lib/lumibase';
</script>

<div use:lumiForm={{ client, formId: 'contact' }}></div>
```

Astro, hoặc bất kỳ trang nào có bundler:

```astro
<lumi-form form-id="contact" cms="https://cms.example.com" site="site_123"></lumi-form>
<script>
  import { defineLumiForm } from '@lumibase/astro/form';
  defineLumiForm();
</script>
```

JavaScript thuần, hoặc giao diện của riêng bạn:

```ts
import { createLumiClient, formFieldErrors, mountForm, readForm, submitForm } from '@lumibase/sdk';

const client = createLumiClient({ url: 'https://cms.example.com', siteId: 'site_123', token: '' });

// The ready-made form. Call the returned function to remove it.
const remove = mountForm(document.querySelector('#contact')!, client, 'contact');

// Or only the two calls.
const form = await client.request(readForm('contact'));
try {
  await client.request(submitForm('contact', { name: 'Ada', email: 'ada@example.com' }, {
    ...(form.consent ? { consent: { version: form.consent.version, accepted: true } } : {}),
    idempotencyKey: crypto.randomUUID(),
  }));
} catch (error) {
  console.log(formFieldErrors(error)); // { email: 'Invalid email address' }
}
```

Origin của website phải nằm trong `CORS_ALLOWED_ORIGINS`, nếu không trình duyệt sẽ từ chối lời gọi. Mỗi
biểu mẫu có thể thu hẹp thêm bằng danh sách website riêng được phép.

Để biên tập viên đặt được biểu mẫu vào trang, quản trị viên gọi `POST /api/v1/forms/block/install` một
lần. Lệnh này thêm block `form_embed` với các field `form` (khoá), `heading` và `description`; hãy dựng nó
bằng một trong các thành phần ở trên.

## 3. Spam

Mỗi câu trả lời đi qua các bước kiểm tra sau, theo thứ tự:

1. Giới hạn theo địa chỉ IP (`LUMIBASE_FORMS_RATE_LIMIT`, 20 mỗi phút). Vượt một giới hạn thì trả `429`
   kèm `Retry-After`.
2. Kích thước câu trả lời (`LUMIBASE_FORMS_MAX_BODY_BYTES`, 64 KiB), rồi origin, khi trình duyệt có
   gửi.
3. Bước xác minh là người, khi biểu mẫu yêu cầu. Cấu hình Cloudflare Turnstile hoặc hCaptcha bằng
   `LUMIBASE_FORMS_CHALLENGE_PROVIDER`, `LUMIBASE_FORMS_CHALLENGE_SITE_KEY` và
   `LUMIBASE_FORMS_CHALLENGE_SECRET`. Thiếu chúng thì không mở được biểu mẫu có yêu cầu bước này.
4. Một ô ẩn chỉ có script mới điền, và thời gian điền biểu mẫu. Câu trả lời bị bắt vẫn nhận `201`, nên bot
   không biết gì. Nó được giữ trong mục **Spam** hoặc bỏ đi, tuỳ biểu mẫu.
5. Với câu trả lời sắp được lưu: giới hạn theo biểu mẫu (`LUMIBASE_FORMS_FORM_RATE_LIMIT`, 300 mỗi
   phút), rồi các giới hạn của site (`LUMIBASE_FORMS_SITE_DAILY_LIMIT`, 5000 mỗi ngày). Câu trả lời
   trượt một bước ở trên không lấy gì từ các giới hạn này.

Client không báo thời gian điền thì không bị đánh dấu spam vì lý do đó.

| Giới hạn | Mặc định | Giới hạn cái gì | Khi rate limiter không hoạt động |
|---|---|---|---|
| `LUMIBASE_FORMS_RATE_LIMIT` | 20 | Số lần gửi mỗi phút từ một địa chỉ IP tới một site | từ chối, `503` |
| `LUMIBASE_FORMS_FORM_RATE_LIMIT` | 300 | Số câu trả lời thật được lưu mỗi phút cho một biểu mẫu. Câu trả lời được giữ dưới dạng spam không tính ở đây, chỉ tính vào phần spam của ngày | từ chối, `503` |
| `LUMIBASE_FORMS_SITE_DAILY_LIMIT` | 5000 | Số câu trả lời được lưu mỗi ngày cho một site. Một địa chỉ IP dùng được một phần mười, một giờ dùng được một phần tư, và spam được lưu có một phần năm tính riêng | từ chối, `503` |
| `LUMIBASE_FORMS_MAX_BODY_BYTES` | 65536 | Kích thước một câu trả lời; vượt quá thì `413` | không áp dụng |
| `LUMIBASE_FORMS_READ_RATE_LIMIT` | 120 | Số lần đọc một biểu mẫu công khai mỗi phút từ một địa chỉ IP | cho qua |
| `LUMIBASE_FORMS_NOTIFY_HOURLY_LIMIT` | 60 | Số email mỗi giờ cho một biểu mẫu | vẫn gửi |
| `FORMS_NOTIFY_MAILS_PER_DAY` | 500 | Số người nhận mỗi ngày mà email của một site tới được | không gửi |

- Các giới hạn của đường ghi là fail closed: khi không liên lạc được rate limiter, hoặc nó chỉ đếm trong
  bộ nhớ của một instance, câu trả lời là `503 RATE_LIMIT_UNAVAILABLE` và không có gì được lưu. Limiter
  cần Redis (`REDIS_URL`) trên Docker và binding Durable Object `PAGEVIEW_COUNTER` trên Cloudflare
  Workers; một `wrangler.toml` thiếu binding đó sẽ trả `503` cho mọi lần gửi.
- **Giới hạn của một site có thể bị dùng để chống lại chính nó.** Chúng giới hạn lượng dữ liệu một khách
  ẩn danh buộc site phải lưu, và ai làm đầy chúng thì chặn khách thật: `429` cho tới khi hết giờ hoặc hết
  ngày. Ba địa chỉ, hoặc một địa chỉ khi bản cài không phân biệt được khách, là đủ để làm đầy một giờ.
  Phần theo giờ có nghĩa là site bị flood có chỗ trở lại sau mỗi giờ. Nó không làm cho ngày kéo dài bốn
  giờ: một giờ được tính từ câu trả lời đầu tiên của nó, nên bốn giờ như vậy nằm gọn trong hơn ba giờ một
  chút, và ngày có thể hết sớm đến thế. Spam được lưu không tính vào phần của câu trả lời thật và bị bỏ
  âm thầm khi vượt phần riêng của nó; từ lúc đó một câu trả lời bị các bước kiểm tra nhận nhầm là spam sẽ
  mất. Khi một giới hạn của site bị chạm, audit log nhận `form_submission_limit_reached` kèm giới hạn
  (`site_hour`, `site_day`, `site_day_spam`, `address_day`), khoảng một lần mỗi giờ hoặc mỗi ngày: bản
  ghi được nhớ theo giờ hoặc ngày của lịch trong khi giới hạn tính từ câu trả lời đầu tiên, nên một cửa
  sổ có thể cho hai bản ghi. Chỉ bước xác minh là người mới chặn được kẻ gửi quyết tâm: hãy bật nó cho
  biểu mẫu quan trọng, và tăng `LUMIBASE_FORMS_SITE_DAILY_LIMIT` cho site có lưu lượng hợp lệ lớn.
- **Sau reverse proxy, hãy khai báo nó trong `LUMIBASE_TRUSTED_PROXIES`.** Trên Docker, địa chỉ client là
  peer của kết nối, trừ khi peer đó là một proxy đã khai báo. Một proxy chưa khai báo có địa chỉ không
  phải public (private, loopback, link-local, hoặc dải dùng chung `100.64.0.0/10` của carrier-grade NAT,
  Tailscale và một số cloud load balancer, mạng Kubernetes) không bị tính là khách: khi đó các
  giới hạn theo địa chỉ IP tắt, giới hạn theo biểu mẫu được lấy trước bước xác minh là người, nên
  request rác có thể giữ biểu mẫu đó ở `429`, và log ghi điều này một lần. Một proxy chưa khai báo có
  địa chỉ public thì không phân biệt được với khách: mọi khách khi đó dùng chung giới hạn của nó, 20 mỗi
  phút và một phần mười của ngày cho mỗi site. Khi riêng một địa chỉ dùng hết phần mười của ngày, audit
  log nhận `form_submission_limit_reached` với `limit: address_day` và một ghi chú nêu nguyên nhân này.
- **Không giới hạn nào đi theo một địa chỉ qua nhiều site.** Mọi giới hạn được đếm theo từng site, để một
  site không dùng hết hay làm tắt giới hạn của site khác. Vì vậy một địa chỉ gửi được 20 mỗi phút và lưu
  được một phần mười của ngày (500) trên mọi site của một bản cài. Đó là chủ ý; giới hạn trên toàn bản
  cài thuộc về proxy hoặc WAF đứng trước nó.
- Các giới hạn được lấy lần lượt và không giới hạn nào được trả lại. Giới hạn theo địa chỉ đứng trước,
  nên một địa chỉ vượt phần của mình không lấy gì từ phần chung của mọi khách; một khách bị từ chối vì
  giới hạn của site đã dùng một đơn vị trong ngày của chính địa chỉ đó.
- Kẻ tấn công có nhiều địa chỉ có thể dùng hết giới hạn của một biểu mẫu không có bước xác minh là người,
  và khách thật sẽ nhận `429` cho tới khi giới hạn đặt lại.

## 4. Điều gì xảy ra với câu trả lời

Khách truy cập nhận phản hồi trước. Sau đó, một lần cho mỗi câu trả lời không phải spam:

- **Email** tới những người ghi trên biểu mẫu. Chỉ nhân viên sửa được danh sách đó, dữ liệu cá nhân bị ẩn
  trong thư, và địa chỉ đã từ chối nhận thư được bỏ qua. Người nhận phải là nhân viên của site: người
  dùng đang hoạt động và đăng nhập được Studio ở đó. Thành viên của website thì không. Thêm một địa chỉ khác
  sẽ nhận `422 NOTIFY_RECIPIENT_NOT_ALLOWED`; người nhận không còn là nhân viên thì không nhận email,
  trình soạn biểu mẫu liệt kê họ, và hộp thư cho biết bao nhiêu người bị bỏ ra. Mỗi câu trả lời gửi một email cho từng người nhận. Mỗi giờ tối đa 60 câu trả lời
  gửi email cho một biểu mẫu, và email của một site tới tối đa 500 người nhận mỗi ngày
  (`FORMS_NOTIFY_MAILS_PER_DAY`; `0` là không gửi); các câu trả lời vượt mức vẫn vào hộp thư với trạng
  thái email `suppressed`, và audit log nhận `form_notifications_suppressed` một lần cho mỗi biểu mẫu mỗi giờ hoặc
  mỗi site mỗi ngày. Khi không đếm được số người nhận thì không email nào được gửi. Email lỗi được thử năm
  lần, chỉ cho những người nhận chưa nhận được, và hộp thư hiện lỗi. Một lần thử được tính từ lúc worker
  bắt đầu nó, kể cả khi worker đó chết; giờ được tính một lần cho mỗi câu trả lời và ngày được tính một
  lần cho mỗi thư được gửi. Máy chủ thư có 15 giây cho mỗi người nhận. Worker chết giữa lúc gửi một thư
  và lúc ghi nhận nó sẽ để lại một người nhận nhận lại cùng email, nhiều nhất một lần cho mỗi lần
  thử.

  > **Nâng cấp biểu mẫu đã lưu trước quy tắc này.** Hộp thư dùng chung hay địa chỉ nào khác không phải
  > người dùng Studio của site (`sales@…`) vẫn nằm trên biểu mẫu và lưu lại được, nhưng không còn nhận
  > email. Hiện chưa có allow-list cho các địa chỉ như vậy: hãy tạo một người dùng Studio cho hộp thư đó,
  > hoặc chuyển tiếp từ một người dùng.
- **Flow** có trigger *Form submission* sẽ chạy. Lần chạy thấy `event.form.key` và `event.data`, với dữ
  liệu cá nhân là `[masked]`. Sau sự cố, một flow có thể chạy hai lần cho cùng một câu trả lời; dùng
  `event.submissionId` để nhận ra. Xem [Flows](./flows-automation.md).
- **Change Feed** nhận một event `form.submission.created`. Webhook hoặc pull consumer chỉ nhận được khi
  ghi `form:<key>` trong danh sách collection của mình. Xem [Change Feed](./cdc-change-feed.md).

Flow và event được thử năm lần, cách nhau năm phút; một lần thử được tính từ lúc worker
nhận câu trả lời, kể cả khi worker đó chết hoặc không đọc được biểu mẫu. Sau đó câu trả lời được đánh dấu `dispatch_failed` trong
hộp thư, audit log nhận `form_submission_dispatch_failed`, và email vẫn được gửi.

Spam không kích hoạt gì trong số này. Chọn **Không phải spam** trong hộp thư sẽ chạy bù. Câu trả lời trong
một [môi trường nội dung](./content-environments.md) không khởi động flow hay event nào, và chỉ gửi email
khi môi trường đó cho phép thông báo.

## 5. Dữ liệu cá nhân

- **Mã hoá.** Câu trả lời đánh dấu cá nhân hoặc sức khoẻ được mã hoá bằng khoá của bản triển khai, gắn với
  biểu mẫu, câu hỏi và lần gửi. Câu hỏi email luôn là dữ liệu cá nhân. Không có
  `ENCRYPTION_KEY` thì không mở được biểu mẫu có hỏi dữ liệu cá nhân.
- **Đọc.** Danh sách, hộp thư và tệp xuất hiện `[masked]`. Xem hoặc xuất giá trị thật cần `read_decrypted`
  và được ghi vào audit log.
- **Lưu giữ.** Câu trả lời bị xoá sau thời hạn của biểu mẫu, mặc định 365 ngày, còn spam tối đa 30 ngày.
- **Yêu cầu xoá và truy cập.** `POST /api/v1/admin/erasure` và `POST /api/v1/admin/sar/export` tìm một người theo
  địa chỉ email trên mọi biểu mẫu của site; dùng scope `forms:submissions`. Chỉ câu hỏi có kiểm tra địa
  chỉ email mới được tìm: địa chỉ gõ trong ô văn bản tự do sẽ không được tìm thấy, câu trả lời lưu trước
  khi câu hỏi có kiểm tra email cũng vậy. Việc xoá sẽ xoá các câu trả lời. Bản sao đã che trong Change Feed
  (mặc định 7 ngày) và trong các lần chạy flow vẫn có thể chứa văn bản tự do, và hết hạn theo thời hạn riêng.
  Yêu cầu truy cập lớn kết thúc bằng `nextCursor`; gửi lại giá trị đó trong `cursor` để lấy phần còn lại.
- **Xoay khoá.** `POST /api/v1/admin/encryption/keys/rewrap` bao gồm cả câu trả lời. Giữ khoá cũ cho tới khi nó chạy xong
  và báo `unreadable: 0`:
  việc tìm theo email cần đúng khoá đã lưu câu trả lời.

## 6. Biểu mẫu dưới dạng mã

Manifest `lumibase.config` chứa biểu mẫu trong `forms`, định danh bằng `key`. Danh sách người nhận email
không được xuất, và khi import thì danh sách đã có ở bên đích được giữ nguyên. Xem
[Cấu hình hệ thống](./system-config.md).

## 7. Bộ nhớ đệm

`GET /api/v1/forms/:formId/public` có thể được cache dùng chung giữ năm phút khi URL ghi tên site
(`?site=site_123`, SDK tự thêm), và trình duyệt giữ 30 giây. Sửa, đóng hoặc xoá biểu mẫu sẽ xoá các bản ở
edge. Phản hồi không bao giờ chứa người nhận, thời hạn lưu giữ hay thiết lập spam.

Endpoint: [đặc tả API](../api/hono-api-spec.md).

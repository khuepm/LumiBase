---
version: 3
lastUpdated: 2026-12-26T16:52:54.498Z
sourceLang: en
contentHash: 03002f9439417a7f
codeVerified: 2026-12-26T16:52:54.498Z
codeVerifiedHash: 03002f9439417a7f
codeVerifiedClaims: 34
---

# Forms

Collect answers from your website: build a form in Studio, place it on a page, and read what people
send. A submission is personal data from the first one, so it is encrypted, hidden by default and
deleted on time. Design: [ADR-870](../architecture/decisions/adr-870-forms.md).

## 1. Build a form

Open **Settings → Forms** and choose **New form**. A form has a name, a key (`contact`) and a status:

| Status | What visitors get |
|--------|-------------------|
| `draft` | `404`, the form does not exist for them |
| `active` | The form, and it accepts answers |
| `closed` | `410 FORM_CLOSED` |

A question is a collection field reduced to what a public form needs: short or long text, email, web
address, number, yes/no, date, one choice or several choices. The server checks an answer with the same
code that checks an item. The consent text has a version: changing it makes a new version, and earlier
answers keep the version that person agreed to.

A question may carry a pattern (regular expression). It runs on the server against what strangers type, so
a pattern that could be slow is refused: start it with `^`, use at most two open-ended repetitions
(`+`, `*`), and do not repeat a group that itself repeats. Its answers can have at most 200 characters.

Two rights control the rest. `lumibase_forms` covers building forms. `lumibase_form_submissions` covers
reading the answers, and its action `read_decrypted` covers seeing personal data. Some form changes reach
into the answers and need the second right as well: adding a recipient needs `read`; a shorter retention,
and deleting a form that has answers, need `delete`. Whoever builds a form still decides which questions
count as personal, so give `lumibase_forms` only to people you trust with that.

## 2. Show the form on your website

Every package below renders the same form, with the hidden spam trap, the human check, messages at each
question and the thank-you text. None ships styles: use the `lumi-form-*` classes. No token is needed.

Vue and Nuxt:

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

Astro, or any page with a bundler:

```astro
<lumi-form form-id="contact" cms="https://cms.example.com" site="site_123"></lumi-form>
<script>
  import { defineLumiForm } from '@lumibase/astro/form';
  defineLumiForm();
</script>
```

Plain JavaScript, or your own markup:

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

The website's origin must be in `CORS_ALLOWED_ORIGINS`, or the browser refuses the call. A form can narrow
that list further with its own allowed websites.

To let editors place a form in a page, an admin calls `POST /api/v1/forms/block/install` once. It adds
the block `form_embed` with the fields `form` (the key), `heading` and `description`; render it with one
of the components above.

## 3. Spam

Each answer passes these checks, in this order:

1. A limit per IP address (`LUMIBASE_FORMS_RATE_LIMIT`, 20 a minute). Over a limit the answer is `429`
   with `Retry-After`.
2. The size of the answer (`LUMIBASE_FORMS_MAX_BODY_BYTES`, 64 KiB), then the origin, when a browser sends
   one.
3. The human check, when the form asks for it. Configure Cloudflare Turnstile or hCaptcha with
   `LUMIBASE_FORMS_CHALLENGE_PROVIDER`, `LUMIBASE_FORMS_CHALLENGE_SITE_KEY` and
   `LUMIBASE_FORMS_CHALLENGE_SECRET`. A form that asks for it cannot be opened without them.
4. A hidden field that only scripts fill in, and the time it took to fill in the form. A caught answer
   still gets `201`, so a bot learns nothing. It is kept under **Spam** or discarded, as the form says.
5. For an answer that is about to be stored: the limit per form (`LUMIBASE_FORMS_FORM_RATE_LIMIT`, 300 a
   minute), then the limit per site and day (`LUMIBASE_FORMS_SITE_DAILY_LIMIT`, 5000, of which one IP
   address can use a tenth). An answer that fails a check above takes nothing from these.

A client that does not report the time is not marked as spam for it.

| Limit | Default | What it bounds | When the rate limiter is down |
|---|---|---|---|
| `LUMIBASE_FORMS_RATE_LIMIT` | 20 | Submissions a minute from one IP address | refused, `503` |
| `LUMIBASE_FORMS_FORM_RATE_LIMIT` | 300 | Submissions stored a minute for one form | refused, `503` |
| `LUMIBASE_FORMS_SITE_DAILY_LIMIT` | 5000 | Submissions stored a day for one site; one IP address can use a tenth | refused, `503` |
| `LUMIBASE_FORMS_MAX_BODY_BYTES` | 65536 | Size of one submission; above it `413` | does not apply |
| `LUMIBASE_FORMS_READ_RATE_LIMIT` | 120 | Reads of a public form a minute from one IP address | allowed |
| `LUMIBASE_FORMS_NOTIFY_HOURLY_LIMIT` | 60 | Emails an hour for one form | sent |
| `FORMS_NOTIFY_MAILS_PER_DAY` | 500 | Recipients a day the emails of one site reach | not sent |

- The limits of the write fail closed: when the rate limiter cannot be reached, or counts only in the
  memory of one instance, the answer is `503 RATE_LIMIT_UNAVAILABLE` and nothing is stored.
- When the deployment cannot tell the visitor's IP address (a proxy that is not in
  `LUMIBASE_TRUSTED_PROXIES`), the limits per IP address do not apply and no shared bucket takes their
  place. The limit per form is then taken before the human check, so that form can be held at `429` by
  junk requests. List your proxy to avoid that.
- An attacker with many addresses can use up the limit of a form without a human check, and real visitors
  then get `429` until it resets. Turn on the human check for a form that matters.

## 4. What happens with an answer

The visitor gets their response first. After that, once per answer that is not spam:

- **Email** goes to the people listed on the form. Only staff can change that list, personal data is
  hidden in the message, and suppressed addresses are skipped. A recipient must be an active user of the
  site: saving another address answers `422 NOTIFY_RECIPIENT_NOT_ALLOWED`, and someone who left the site
  is left out when the email goes. Each answer sends one email to each recipient. At most 60 answers an
  hour send email for one form, and the emails of a site reach at most 500 recipients a day
  (`FORMS_NOTIFY_MAILS_PER_DAY`; `0` sends none); the answers above that reach the inbox with the email
  status `suppressed`. When the recipients cannot be counted, no email leaves. A failed email is tried
  five times, only for the recipients it did not reach, and the inbox shows the error.
- **Flows** with the trigger *Form submission* run. The run sees `event.form.key` and `event.data`, with
  personal data as `[masked]`. A flow may start twice for one answer after a fault; `event.submissionId`
  tells them apart. See [Flows](./flows-automation.md).
- The **Change Feed** gets one `form.submission.created` event. A webhook or pull consumer receives it only
  by listing `form:<key>` in its collections. See [Change Feed](./cdc-change-feed.md).

The flows and the event are tried five times, five minutes apart. After that the answer is marked
`dispatch_failed` in the inbox, the audit log gets `form_submission_dispatch_failed`, and the email still
goes out.

Spam triggers none of this. Choosing **Not spam** in the inbox makes up for it. A submission in a
[content environment](./content-environments.md) starts no flow and no feed event, and sends email only
when that environment allows notifications.

## 5. Personal data

- **Encryption.** Answers marked personal or health are encrypted with the key of the deployment, bound to
  the form, the question and the submission. An email question is always personal. Without
  `ENCRYPTION_KEY`, a form that asks for personal data cannot be opened.
- **Reading.** Lists, the inbox and exports show `[masked]`. Showing or exporting the real value needs
  `read_decrypted` and is written to the audit log.
- **Retention.** Answers are deleted after the form's period, 365 days unless you change it, and spam after
  30 days at most.
- **Erasure and access requests.** `POST /api/v1/admin/erasure` and `POST /api/v1/admin/sar/export` find a person
  by email address across the forms of the site; use the scope `forms:submissions`. Only questions that
  check for an email address are searched: an address typed into a free text is not found, nor is an
  answer stored before its question checked for an email address. Erasure deletes the submissions. The
  masked copies in the Change Feed (7 days by default) and in flow runs can still hold free text, and
  expire with their own retention. A large access request ends with `nextCursor`; send it back as
  `cursor` for the rest.
- **Key rotation.** `POST /api/v1/admin/encryption/keys/rewrap` covers submissions. Keep the old key until it has finished
  and reports `unreadable: 0`:
  the search by email needs the key that stored the answer.

## 6. Forms as code

`lumibase.config` manifests include forms under `forms`, keyed by `key`. The email recipients are not
exported, and an import keeps the ones already set on the target. See
[System config](./system-config.md).

## 7. Caching

`GET /api/v1/forms/:formId/public` may be kept by a shared cache for five minutes when the URL names the
site (`?site=site_123`, which the SDK adds), and by a browser for 30 seconds. Changing, closing or deleting
a form purges the copies at the edge. It never contains recipients, retention or spam settings.

Endpoints: [API specification](../api/hono-api-spec.md).

---
sourceLang: en
version: 5
lastUpdated: 2026-12-25T01:28:15.005Z
contentHash: 6ccc70de47e47db3
codeVerified: 2026-12-25T01:28:15.005Z
codeVerifiedHash: 6ccc70de47e47db3
codeVerifiedClaims: 12
---

# ADR-870: Forms storage, public submissions and spam protection

**Date:** 2026-12-16  
**Status:** Accepted

## Context

Editors want to define a contact, lead or survey form, embed it and receive
submissions without a developer (epic #870). The gap was checked against the
code, not only by keyword:

- There is no form definition, submission table or forms router.
- The public realm is read-only by design.
  `apps/cms/src/services/auth/public-access.ts` says that a public write needs
  its own throttle story behind a purpose-built endpoint.
- Flow `webhook` triggers need a token (`apps/cms/src/routes/flows.ts`). A token
  in a public page is a leaked token.

What exists and is reused: field types and validation
(`apps/cms/src/services/validation.ts`), field `classification`
(`none`, `internal`, `pii`, `phi`), record encryption
(`apps/cms/src/services/crypto/record-cipher.ts`), Flow `event` triggers, the
Change Feed outbox, the email module, erasure, subject access export and the
retention sweep.

## Options

| Option | For | Against |
| --- | --- | --- |
| A. A collection flagged `is_form`, submissions are items | Reuses permissions, revisions and Studio lists | Every submission pays for revisions, search indexing and realtime; an anonymous write path would open into `ItemService`; a content role that reads `*` could read submissions |
| B. Dedicated `lumibase_form_definitions` and `lumibase_form_submissions` tables | Small write path that can be reviewed on its own; submissions never reach delivery, search or GraphQL | Needs its own inbox, export and data-rights wiring |

## Decision

1. **Option B, dedicated tables.** Definitions do not introduce a second type
   system: a form field uses the same `type`, `interface`, `options`,
   `validation.rules` and `classification` as a collection field, and the
   submission validator is built by the same code as item validation.
2. **One public write endpoint**, `POST /api/v1/forms/:formId/submissions`, and
   one public read, `GET /api/v1/forms/:formId/public`. The public role gains no
   `create` grant.
3. **Anti-spam baseline without a third party:** per-IP and per-form rate limits,
   a body size cap, a honeypot field and a minimum fill time. Turnstile and
   hCaptcha are optional, configured per deployment and switched on per form. A
   form that needs a challenge fails closed when the provider cannot be reached.
4. **Personal data is encrypted from the first submission.** Fields classified
   `pii` or `phi` are encrypted like item fields. A field that validates an email
   address is always at least `pii`. A form with such a field refuses submissions
   when no encryption key is configured.
5. **Finding a person's submissions** uses keyed hashes of their email address,
   stored next to the ciphertext. The existing erasure and subject access
   endpoints take the reserved scope `forms:submissions`.
6. **Routing is asynchronous and at least once.** The submission row is its own
   outbox: the request stores it and answers; the Change Feed event, the Flows
   and the notification email follow, with a minute sweep as a backstop.
   Consumers deduplicate on the submission id. Sensitive values are masked in
   all three.
7. **Rights are separate.** `lumibase_forms` covers definitions,
   `lumibase_form_submissions` covers submissions, and `read_decrypted` on the
   latter unmasks personal data. The names use the reserved `lumibase_` prefix,
   so an existing grant on a collection named `forms` opens nothing. A form
   change that reaches into submissions (a new recipient, a shorter retention,
   deleting the form) also needs the matching right on submissions.

## Addendum (v2.7.0)

8. **Forms ship dark.** Every route, tool and Studio page is behind the release
   flag `forms`. Work that protects people never asks the flag: retention,
   erasure, access requests and key rotation run while it is off. Routing pauses
   and resumes, so nothing leaves a site that switched forms off.
9. **The limits fail closed.** On an anonymous write the limits are the control,
   so a submission is refused with `503` when the counter cannot be reached. A
   daily limit per site bounds what strangers can store, and one address can use
   a tenth of it. Reads and notification emails fail open.
10. **A challenge token is bound to its use.** It must name the action of our
    widget when the provider reports one, and must have been solved on one of the
    form's allowed websites when the form lists any.
11. **Agents propose, people decide.** `createForm` and `updateForm` are
    human-only skills, and an update names the version it was written for. Agents
    read answers masked and cannot delete forms or reveal personal data.
12. **Copies are out of reach of erasure.** The Change Feed, flow runs, sent
    emails and recorded tool calls keep unclassified answers. This version
    documents that and does not change it.

### Conditions before forms are released to real sites

The security review accepted forms while they are off by default. Whoever
releases the flag accepts these risks, or closes them first:

1. **The limits need a shared counter.** On Cloudflare Workers without the
   `PAGEVIEW_COUNTER` binding, each instance counts in its own memory. Submissions
   are then refused with `503`, and the status check reports
   `RATE_LIMIT_NOT_SHARED`. Configure the binding before the release. An operator
   who sets every limit of submissions to `0` has no such protection.
2. **Storage is bounded, not small.** With the default limits, strangers can store
   about 312 MiB of raw answers per site per day, and a distributed attack can use
   up the daily limit of a form that has no challenge.
3. **Copies outlive erasure.** See decision 12.
4. **The Change Feed has its own right.** Whoever holds `cdc:subscribe` reads
   `form:<key>` events without a right on submissions.
5. **Switching off is not instant.** Another instance may use the old choice for up
   to 60 seconds, and a shared cache may serve a form for up to 5 minutes.
   Submissions are refused as soon as the instance sees the change.

Forms have not been tried on real Workers, against a real challenge provider or
with a real mail server.

## Out of scope

- File upload fields.
- Multi-page and conditional forms.
- Changing a submission after it was sent.
- Payment fields.

## Consequences

- This is an unauthenticated path that writes to the database. It needs a
  security review before `epic/870-forms` merges into `main`.
- A minimum fill time reported by the browser stops simple bots only. A targeted
  bot can lie about it; the rate limits and the optional challenge are the real
  controls.
- A per-form limit lets one attacker use up a form's budget for a minute. That is
  preferred to unbounded writes.
- Submissions are excluded from GraphQL, search, delivery and content
  environments: a forked environment gets no submissions.

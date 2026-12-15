---
sourceLang: en
version: 2
lastUpdated: 2026-12-15T21:39:02.240Z
contentHash: c6d34f616f2125f1
codeVerified: 2026-12-15T21:39:02.240Z
codeVerifiedHash: c6d34f616f2125f1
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

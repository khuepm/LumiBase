---
version: 4
lastUpdated: 2026-12-24T22:03:49.217Z
sourceLang: en
contentHash: 8c5b5f95f4d669b3
codeVerified: 2026-12-24T22:03:49.217Z
codeVerifiedHash: 8c5b5f95f4d669b3
codeVerifiedClaims: 12
---

# Data Map — Personal Data Inventory

> An inventory of where LumiBase stores personal data, to back accurate privacy
> notices and store disclosures (Google Play **Data safety**, Apple **Privacy
> Nutrition Labels**) and to scope data-subject requests.
>
> **⚠️ Not legal advice.** This is an engineering reference. Your deployment may
> add custom collections/fields that hold additional personal data — extend this
> map accordingly. `[Inference]` Classifications below reflect the default schema,
> not your content model.

## 1. Identity & access

| Table | Personal data | Purpose | Retention |
|-------|---------------|---------|-----------|
| `users` | email, first/last name, avatar, preferences, `external_id`, `password_hash`*, `tfa`* | Authentication, profile | Until erasure (anonymized in place) |
| `user_sites`, `user_roles`, `user_policies` | user↔site/role/policy links | Authorization | Removed on erasure |
| `api_keys` | token hash*, created-by, last-used IP | Programmatic access | Until revoked |
| `login_attempts` | email, IP, result | Brute-force defense | `LUMIBASE_AUDIT_RETENTION_DAYS` (default 90d) |
| `login_baselines` | per-user country/device/hour histogram | Anomaly detection | Removed on erasure |
| `admin_backup_codes` | hashed recovery codes* | Account recovery | Removed on erasure |

\* Secret/credential material — masked in audit logs and **excluded** from data export.

## 2. Consent & communication

| Table | Personal data | Purpose | Retention |
|-------|---------------|---------|-----------|
| `user_consents` | user id, consent type, grant/withdraw timestamps | Consent record (GDPR Art. 7) | Current-state; history in `audit_log` |
| `user_metadata` | user id, application-defined public and private JSON, per site | Application profile data chosen by the operator | Deleted with the account, the user or the site. The private half is not in the self-service export; the operator must disclose it on request |
| `email_suppressions` | normalized email | Unsubscribe / opt-out enforcement | Until re-subscribe |
| `notifications` | recipient/sender ids, subject, message | In-app notifications | `LUMIBASE_NOTIFICATION_RETENTION_DAYS` (opt-in) |

## 3. Content & activity

| Table | Personal data | Purpose | Retention |
|-------|---------------|---------|-----------|
| `items` | author-supplied content; `user_created`/`user_updated` | Content store | Soft-delete (`deleted_at`) then purge |
| `revisions` | `user_id` (author), delta, agent provenance | Change history | With the item |
| `activity` | `user_id`, IP, user-agent, payload | Operation log | `LUMIBASE_ACTIVITY_RETENTION_DAYS` (opt-in) |
| `lumibase_form_submissions` | answers of website visitors (personal and health answers encrypted), keyed email hash, IP and user-agent hashes, consent version | Form answers | Per form, default 365d; spam at most 30d. Removed by an erasure with the scope `forms:submissions`, exported by a subject access request with the same scope. Answers not marked personal or health are also copied to `lumibase_cdc_change_events`, `flow_runs.input`, notification emails and, when an agent reads them, `agent_tool_calls.output` and the AI model provider of that agent; erasure does not reach these copies |
| `audit_log` | actor/target email, IP, country, metadata (masked) | Security audit trail | `LUMIBASE_AUDIT_RETENTION_DAYS` (default 90d) |

## 4. What a data export includes

`GET /api/v1/me/data-export` returns the caller's: profile (secrets excluded),
public metadata, consents, activity, authored revisions, and notifications. See
[gap-analysis.md](./gap-analysis.md) for the implementation.

## 5. What erasure removes

Account erasure is handled by the regulated-content-readiness feature via admin
`POST /api/v1/admin/erasure` (and Subject Access Requests via `/api/v1/admin/sar`),
backed by `erasure_requests` (`schema/regulated.ts`) and
`apps/cms/src/services/erasure-service.ts`. See
[user-rights-catalog.md](./user-rights-catalog.md).

## 6. Field classification

Custom content fields can be tagged via `fields.classification` (`none` / `internal` /
`pii` / `phi`). Fields classified `pii`/`phi` must be encrypted and are masked by
default unless the caller has `read_decrypted`; decrypted reads are audited
(`field_access_log`). Provided by the regulated-content-readiness feature.

## 7. Third-party processors

`[Inference]` Depends on deployment. Common: the database host (Postgres/Neon/
Supabase), the edge/runtime host (Cloudflare/Docker host), the SMTP/email
transport, and any configured CDC sink (ClickHouse) or Firebase sync target.
List your actual sub-processors in your DPA — see [dpa-template.md](./dpa-template.md).

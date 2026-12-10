---
version: 17
lastUpdated: 2026-12-10T17:02:28.101Z
sourceLang: en
contentHash: 603296b0e7d8e4a9
codeVerified: 2026-12-10T17:02:28.101Z
codeVerifiedHash: 603296b0e7d8e4a9
codeVerifiedClaims: 66
---

# Memberships & newsletters

LumiBase can run an audience: **members** with free, paid or complimentary access on a **tier**,
**newsletters** members toggle on and off, **saved segments** that keep themselves current,
automated **email sequences**, custom **sending domains** with DKIM, an embeddable
**Portal** for sign-up, sign-in and account management, **reader comments**, and publishing to
the **Fediverse** (epic #672). Studio: **Settings →
Audience → Members & newsletters** (`/settings/audience`).

Payments are not processed here: a paid tier carries prices and payment-provider ids, and a
checkout hook is left for the payment integration.

## Members and tiers

A member is the audience record of one person on one site: email, name, `status`
(`free` | `paid` | `comped`), tier, labels, newsletter choices and mail activity (sent, opened,
last opened). Members created by staff or imported have no account; a member who signs in
through the Portal is linked to a **subscriber-realm** account (`frontend` session, no Studio
access — see [user management](../security/user-management.md)).

| Status | Tier | Set by |
|---|---|---|
| `free` | the site's free tier (created on first use) | sign-up, staff, a free-tier switch |
| `paid` | a paid tier | the payment hook (staff can set it too) |
| `comped` | a paid tier, no payment | staff |

**Tier-gated content uses the permission engine.** Each tier owns an ordinary policy
(`policies.key = member-tier:<key>`, no admin or Studio access). When a member with an account
holds a live tier, that policy is attached to the account for this site (`user_policies`);
changing tier, a lapsed `tierExpiresAt`, or deleting the member detaches it, and the permission
version is bumped so the change applies on the next request. Grant read on a collection with
`PUT /api/v1/members/tiers/:id/access`, or shape the policy in **Access → Policies** like any
other (for example a `visibility` field filter). Content every signed-in member may read belongs
on the `subscriber` realm grant (`POST /api/v1/users/subscriber-access`).

A free member's paid-only newsletters are dropped when they move down to `free`.

## Member Portal

The Portal is off until **Portal → Enable the member Portal** is on. Its public API is
`/api/v1/portal/*`:

1. `POST /api/v1/portal/magic-link` `{ email, name?, newsletters?, redirectUri?, intent }` answers
   the same `202` whether or not the address is a member (a sign-in for an unknown address sends
   nothing). The link goes to a landing URL the site registered (**exact match**, the same rule as
   social login), with `?lumi_member_token=…`. Only the SHA-256 of the token is stored; it works
   once and expires after 24 hours. Requests are braked per IP; links are capped at 5 per address
   per 15 minutes and `LUMIBASE_MAGIC_LINK_PER_EMAIL_DAILY` (default 10) per address per UTC day,
   then one more per clock hour, so somebody who fills an address's daily cap locks it out for at
   most an hour. `LUMIBASE_MAGIC_LINK_PER_SITE_HOURLY` (default 500) caps links per site per hour,
   counted separately for sign-ins of existing members and for sign-ups, so a sign-up flood
   cannot stop members from signing in. A member's first sign-in link of the UTC day does not
   come from that shared budget but from its own, 20 times larger (10,000 an hour at the
   default), so someone holding many member addresses who signs in with them over and over spends
   only the shared budget: other members' daily sign-in still goes out. A second link the same
   hour can wait while the shared budget is spent. Someone who requests a member's link first
   sends it to that member, who can use it. The caps are atomic counters (`runtime.cache.increment`;
   without one, the tokens are counted and the new one inserted in one transaction under a
   per-site lock), and a request over any of them gets the same `202` with no mail. The members
   tick deletes tokens that expired more than a day ago. Request bodies are capped at 16 KB while
   streaming (`413`).
2. The landing page posts the token to `POST /api/v1/portal/magic-link/verify`. One conditional
   update consumes it, so a link mints at most one session. Sign-up creates the free member,
   subscribes the chosen (or default) newsletters, provisions a passwordless subscriber account
   and returns a `frontend` session — the same shape as `/auth/login`.
3. With that session, `GET/PATCH/DELETE /api/v1/portal/me` reads the profile, toggles newsletters,
   unsubscribes from everything or leaves; `POST /api/v1/portal/me/tier` switches to a free tier or
   asks the payment hook for a checkout URL (`402 PAYMENT_PROVIDER_NOT_CONFIGURED` without one).

A magic link never becomes a way around a password and second factor: when the address belongs
to an account that is more than a subscriber (a staff role on any site, the bootstrap admin, or
an enrolled second factor), the member is verified but no session is issued
(`409 PASSWORD_LOGIN_REQUIRED`).

### Portal widget

`@lumibase/portal` renders the sign-up card and the account view (newsletter toggles, tier
switch, sign out). It works three ways:

```html
<!-- Plain HTML: the script defines <lumi-portal> and mounts every [data-lumi-portal] -->
<script src="https://unpkg.com/@lumibase/portal/dist/portal.min.js" defer></script>
<lumi-portal api="https://cms.example.com" site="site_1" locale="vi"
             redirect-uri="https://blog.example.com/welcome" newsletters="weekly"></lumi-portal>
```

```tsx
// React / Next.js (client component)
import { LumiPortal } from '@lumibase/portal/react';

<LumiPortal url="https://cms.example.com" siteId="site_1" locale="vi" redirectUri="https://blog.example.com/welcome" />;
```

```ts
import { mountPortal } from '@lumibase/portal';

mountPortal(document.getElementById('portal'), { url: 'https://cms.example.com', siteId: 'site_1' });
```

On the landing page the widget reads `lumi_member_token`, strips it from the address bar, redeems
it and stores the session (in memory when storage is blocked). Missing options, a malformed
landing URL or a malformed `copy` attribute render nothing or fall back to defaults — the widget
never throws into the host page, and server strings are set as text, never as HTML. Theme it with
CSS custom properties: `--lumi-portal-accent`, `--lumi-portal-accent-text`, `--lumi-portal-text`,
`--lumi-portal-muted`, `--lumi-portal-border`, `--lumi-portal-bg`, `--lumi-portal-radius`,
`--lumi-portal-font`. The SDK has the same calls as commands (`requestMemberLink`,
`verifyMemberLink`, `getMember`, `updateMember`, `switchMemberTier`, `leaveMembership`).

### Signup card block

**Portal → Install signup card block** (`POST /api/v1/members/signup-card/install`) adds the
`signup_card` block template: `heading`, `description`, `placeholder`, `button_label` and
`success_message` are `translatable-text` fields, plus `newsletters`, `collect_name` and
`layout`. Copy resolves field by field: the card's own override for the locale → the site's copy
for the locale (`pt-BR`, then `pt`) → the built-in default for the locale (English and
Vietnamese ship). The widget and `GET /api/v1/portal/signup-card?locale=` use the same function
(`resolveSignupCopy` in `@lumibase/contracts/members`), so a localized page never shows a
hard-coded English placeholder. Pass a card's data to the widget with `signupCardOverrides(data)`.

## Saved segments

A segment is a named filter; its count is evaluated on every read, so it moves as members sign
up, change tier or open mail — nothing is materialised that could go stale. Studio refreshes
counts every 15 seconds.

```json
{
  "match": "all",
  "conditions": [
    { "field": "status", "op": "in", "value": ["paid", "comped"] },
    { "field": "last_email_opened_at", "op": "older_than_days", "value": 60 },
    { "field": "newsletter", "op": "subscribed", "value": "weekly" }
  ]
}
```

| Field | Operators | Value |
|---|---|---|
| `status` | `in`, `not_in` | `free` / `paid` / `comped` list |
| `tier` | `in`, `not_in` | tier keys |
| `label` | `has`, `not_has` | a label |
| `newsletter` | `subscribed`, `not_subscribed` | a newsletter key |
| `source` | `in`, `not_in` | `portal` / `admin` / `import` / `api` |
| `email_verified` | `is` | boolean |
| `created_at`, `last_seen_at`, `last_email_opened_at` | `before`, `after` (ISO date); `within_days`, `older_than_days` (days); `never` | |
| `email_count`, `email_opened_count` | `gte`, `lte`, `eq` | integer |
| `email_open_rate` | `gte`, `lte` | percent 0–100 (members never mailed match neither) |

`match: "any"` ORs the conditions. Tier and newsletter conditions are resolved on the same site
only. A segment is a newsletter audience (`segmentId` on a send), a sequence trigger
(`trigger: "segment"`) and a member-list filter (`GET /api/v1/members?segmentId=`).

## Newsletters

A newsletter is a list (`audience: members` or `paid` for paid and comped only) with a sender,
optional layout and opt-in open / click tracking. An **issue** is one item sent once:

```http
POST /api/v1/members/newsletters/:id/sends
{ "collection": "posts", "itemId": "p1", "segmentId": null, "publish": true,
  "compose": { "subjectField": "title", "bodyField": "content", "locale": "en" } }
```

- `publish: true` is **Publish & send**: the item is published first, through your own
  permissions, then read and composed. The body may be HTML (active content is stripped), plain
  text, a translatable map, or a rich-text document (rendered by the shared serializer).
- The same item cannot be sent twice with the same newsletter (`409 ALREADY_SENT`).
- The audience is the newsletter's subscribers, narrowed by the segment frozen at creation.
  Members who unsubscribe mid-send are skipped.
- Sending is batched: the request answers `202` and drives the first batches; the members tick
  resumes the rest under a lease, 100 members per batch. Each recipient gets one
  `newsletter_deliveries` row before the mail goes out, so a retry never sends twice to a member
  who already received it.
- Every message carries a per-member unsubscribe link in the body and the
  `List-Unsubscribe` + `List-Unsubscribe-Post: List-Unsubscribe=One-Click` headers (RFC 8058).
  Opening the link (`GET`) only shows a confirmation button, so mail scanners and link
  prefetchers cannot unsubscribe anyone; the change happens on `POST` (the button, or the
  mailbox provider's one-click). The site suppression list is honoured. The `POST` is idempotent:
  replaying a link that was already honoured writes no audit row and fires no
  `member.unsubscribed` event. It is never limited per client IP, because mailbox providers send
  one-click unsubscribes for many recipients from a few IPs after a large send; instead one token
  is accepted at most 10 times a minute (`429` past that), and the body is capped at 4 KB.
- With tracking on, an open pixel and signed click redirects record the first open and click per
  member (`GET /api/v1/portal/email/o`, `/c`). The click redirect only follows URLs the CMS
  signed — it is not an open redirect.
- A sender address must sit on a verified sending domain (`409 SENDER_DOMAIN_UNVERIFIED`).

Template variables: `{{member.name}}`, `{{member.first_name}}`, `{{member.email}}`,
`{{unsubscribe_url}}`, `{{post.title}}`, `{{newsletter.name}}`. When neither the body nor the
layout uses `{{unsubscribe_url}}`, a footer link is added.

## Email sequences

A sequence is an ordered list of steps (`delayMinutes` after the previous step, subject, HTML)
run per enrolled member. Three templates ship as drafts to review before activating:

| Template | Trigger | Steps |
|---|---|---|
| `welcome` | `member.created` | now, +2 days, +5 days |
| `onboarding` | `member.tier_changed` to paid / comped | now, +3 days |
| `win-back` | `segment` (e.g. no open in 60 days) | now, +7 days |

Triggers: `member.created` (optionally only some statuses), `member.tier_changed` (optionally one
tier key), `segment` (members are enrolled as they enter the segment) and `manual`. A member is
enrolled once per sequence. Enrolment stops — no further step is sent — when the member
unsubscribes from everything (Portal or one-click link), is suppressed, or is deleted. A step whose
send fails is retried with backoff (15 min, 30 min, 1 h …) and the enrolment stops with
`stopped_reason = 'send_failed'` after 6 failed attempts. While email or `LUMIBASE_PUBLIC_URL` is
not configured, a due step waits an hour instead of being retried every tick, and no attempt is
counted. Each tick takes at most 50 due steps per site, so one site cannot hold up the others.

Sequences also work with [Flows](./flows-automation.md): member events reach event-triggered
flows on collection `lumibase_members` (action `create` / `update` / `delete`, payload `event`
`member.created` / `member.tier_changed` / `member.unsubscribed` / `member.deleted`), and the
`members:enroll` operation (`sequenceKey`, `memberId` defaulting to the event's member) enrols
after the flow has branched.

## Custom sending domains

**Sending domains** (`/api/v1/email/sending-domains`) sets up a domain to send from:

| Record | Host | Value |
|---|---|---|
| SPF | `<domain>` | `v=spf1 a mx include:relay.mailchannels.net ~all` (MailChannels) or your SMTP provider's include |
| DKIM | `<selector>._domainkey.<domain>` | `v=DKIM1; k=rsa; p=<2048-bit key>` |
| DMARC | `_dmarc.<domain>` | `v=DMARC1; p=none; adkim=r; aspf=r` to start |

The 2048-bit DKIM value is longer than one 255-byte TXT string, so the wizard also gives it
pre-split into quoted chunks. **Check DNS** looks the records up (DNS over HTTPS, so it works on
both runtimes); the domain is `verified` when the DKIM key and one SPF record are published. The
DMARC check reports the policy and **alignment**: every newsletter sender on the domain must align
with `d=<domain>` under the record's `adkim` mode (strict = the exact domain). Mail from a
verified domain is DKIM-signed with its active key on SMTP and on MailChannels. Private keys are
sealed with the deployment key provider.

**Rotation without downtime.** Rotation is due 180 days after verification (or on **Rotate
DKIM**): a new key is generated under a new selector and listed next to the current one; once a
check has seen it published for more than an hour, signing switches to it, and the old selector
stays listed for 7 more days so mail signed with it still verifies. After that the wizard marks
the old record as removable.

## Reader comments

Comments on items, for members or for anyone (#725). Off until a site admin turns them on in
**Audience → Comments** (or `PUT /api/v1/comments/settings`) and lists the collections they are
open on.

| Setting | Values |
|---|---|
| `access` | `members` (any member, default), `paid` (paid or comped members), `open` (anyone, with a name) |
| `moderation` | `flagged` (default: publish unless screening flags it), `all` (every comment waits for review) |
| `collections` | Collection names comments are open on |
| `blockedTerms`, `maxLinks` | Screening rules |
| `editWindowMinutes` | How long an author may edit (default 15) |
| `anonymousPerItemHourly`, `anonymousPerSiteHourly`, `anonymousPendingCap` | Bounds on anonymous comments (defaults 20, 200, 1,000; `0` = no cap) |

**Who sees a thread.** Every reader call first asks the permission engine whether the caller may
read the item, as `GET /items/:collection/:id` would: a member reads the thread of a tier-gated
post only if their tier lets them read the post, and an anonymous reader is the site's `public`
role (`404` for anything else, `401` without public access).

**Screening holds, it never decides.** A comment is held for review (`pending`) when it contains a
blocked term, more links than `maxLinks`, or repeats the author's comment from the last 24 hours;
a comment with the honeypot field filled is answered like a success but not stored. Held comments
are visible only to their author until staff approve them. Anonymous comments store a salted hash
of the IP, never the IP; a member's comments are deleted with the member.

**Anonymous comments are bounded** (`access = 'open'`; members are not counted). Within an hour,
past `anonymousPerItemHourly` (default 20) anonymous comments on one item the next ones wait for
review (flag `burst`); past `anonymousPerSiteHourly` (default 200) on the site they are refused
with `429 RATE_LIMITED`; and while `anonymousPendingCap` (default 1,000) comments wait for
review, an anonymous comment that would wait is refused the same way. A site admin sets the three
in the comment settings (Studio shows them when anyone may comment); `0` turns a cap off. The
counts and the insert of an anonymous comment run in one transaction under a per-site lock, so
simultaneous requests cannot pass a cap. The caps are shared by all anonymous readers of the
site, so a flood holds or refuses everybody's anonymous comments for up to an hour (members are
unaffected). The body is capped at 64 KB while
streaming.

| Method and path | Who | Purpose |
|---|---|---|
| `GET /api/v1/portal/comments?collection=&item=` | Readers | Approved comments, plus the reader's own held ones |
| `POST /api/v1/portal/comments` | Members; anyone when `open` | `{ collection, itemId, body, parentId?, name?, website? }`. Rate-limited per IP |
| `PATCH` / `DELETE /api/v1/portal/comments/:id` | The author | Edit within the window (screened again), delete |
| `GET /api/v1/comments?status=` | Site admin | Moderation queue with screening flags and counts |
| `POST /api/v1/comments/moderate` | Site admin | `{ ids, status }` |
| `GET` / `PUT /api/v1/comments/settings` | Site admin | Settings |

`@lumibase/portal` renders a thread with `<lumi-comments api site collection item>` or
`mountComments()`; it uses the member session `<lumi-portal>` stored.

## Fediverse (ActivityPub)

The site can publish to Mastodon and the rest of the Fediverse as one account, `@handle@host`
(#724). Turn it on in **Audience → Fediverse** with:

- the **public base URL**, the https origin that serves this site (its custom domain): that host
  must route `/.well-known/webfinger` and `/api/ap/*` to the CMS;
- a **handle** and display name;
- the **collections** to publish, each with its title, summary and content fields, a URL template
  for an item's public page (`https://blog.example.com/posts/{slug}`) and a **mode**:
  `summary` (default) sends the title, summary and link; `full` also sends the content.

The Fediverse has no notion of tiers: use `full` only for public collections. The actor's RSA key
pair is created when you enable it; the private key is sealed with the key provider.

**What happens.** A Fediverse server looks up `acct:handle@host` with WebFinger, fetches the actor
(`/api/ap/actor`) and sends a signed `Follow` to `/api/ap/inbox`. The inbox acts only on requests
whose HTTP Signature verifies against the key of the actor that signed them, and that actor must be
the activity's `actor`; the follower is stored and a signed `Accept` is sent back. Every minute
(Docker leader-locked cron, Workers minute trigger) the site's published items in the listed
collections are compared with what was sent: a new item goes out as `Create` with an `Article`, a
changed one as `Update`, an unpublished or deleted one as `Delete`. Deliveries are signed, sent
once per shared inbox, retried with backoff for up to 8 attempts, and dropped on a refusal (4xx
other than 408/429). Remote actors are fetched through the SSRF guard, https only.

**Abuse bounds.** Fetching the signer's key is the inbox's only outbound request, so it comes
last. First come the checks that need no network: the `Date` window (±5 minutes), the `Digest`
against the body, the signed headers (`(request-target) host date digest`), a well-formed https
`keyId`. Then the inbox checks whether the activity would do anything: a `Follow` of this
actor, an `Undo` or `Delete` from an existing follower. Anything else is answered `202` without a
fetch, whatever its ids look like. For the rest, the `keyId` must be on the same origin as the
activity's `actor`, and both must be canonical: a lower-case DNS host with no default port, no
trailing dot and no IP literal, so one actor has one spelling. An `Undo` or `Delete` naming an
actor who does not follow the site is answered `202` at once: no fetch, no budget spent.
Fediverse servers broadcast account deletions to every inbox they know, so this path must stay
cheap; only the inbox's per-IP limit bounds it. An `Undo` or `Delete` naming a follower is
verified. If it does not verify it is ignored (`202`). If a fetch budget is spent, or the key
fetch fails for a passing reason (timeout, 5xx, 429), the answer is `503` with `Retry-After`, so
the sending server retries and a real unfollow is not lost. Accepted trade-off: because only the
follower path fetches and can be refused, an unverified `Undo` or `Delete` can reveal whether a
given public actor follows the site. That is low-sensitivity next to unfollows that work.

The fetch itself is budgeted per minute. An unverified request is charged first to the client
IP (30, IPv6 counted per /64, when the IP is known), then to the site (120), the whole deployment
(`LUMIBASE_AP_FETCH_GLOBAL`, default 1,000) and the pair of site and remote host
(`LUMIBASE_AP_FETCH_PER_HOST`, default 300). The first budget that is spent refuses (`503` with
`Retry-After` for a `Follow`), without spending the others. A site's first 20 fetches a minute
are admitted even when other sites have spent the global budget, so no single site's traffic can
shut the others out. A follower's public key is pinned when its `Follow` verifies (stored with
the key id). An `Undo` or `Delete` signed with that key id is verified against the pinned key
first, with no fetch and no budget, so nobody who knows a host's follower list can spend a budget
a real unfollow needs. If it does not verify (a forgery, or the follower rotated its key), it is
charged like any unverified request, and a rotated key is fetched and checked that way. Only
followers stored before keys were pinned still fetch from the separate "known follower" budgets
(10 per actor, 300 per site and host); their next `Follow` pins the key. A request that merely
names a follower under another key id is charged like any unverified one.
The per-IP budgets are skipped when the client IP is unknown. On Node/Docker the IP is the TCP
socket peer, or the `X-Forwarded-For` client when that peer is listed in `LUMIBASE_TRUSTED_PROXIES`;
it is unknown only when the socket reports no address. Without it, the
site budget, with the global one, bounds the fetches. Because each site keeps its 20 reserved fetches, the deployment-wide worst
case is the global budget plus 20 per active site, per minute. While the rate limiter is
unavailable, fetches go ahead unless `LUMIBASE_RATE_LIMIT_FAIL_CLOSED` is `true`. A definite
fetch failure (404/410, a bad document) is cached for 5 minutes, and a transient one (timeout,
5xx, 429) for 30 seconds. The body (256 KB) and actor documents (1 MB) are capped while
streaming. `POST /api/ap/inbox` is also limited per client IP (`LUMIBASE_AP_INBOX_RATE_LIMIT`,
default 300 per minute, skipped when the IP is unknown). On Docker the client IP is the TCP socket
peer; behind a reverse proxy, list the proxy in `LUMIBASE_TRUSTED_PROXIES` so the client in
`X-Forwarded-For` is used, or every client counts as the proxy's IP.

A follower's `inbox` and `sharedInbox` must share the origin of the actor's `id`, as Mastodon,
GoToSocial, Pleroma and Misskey serve them. An actor whose inbox is elsewhere is refused, and a
shared inbox elsewhere is ignored, so nobody can point the site's deliveries at a third party. A
verified request is remembered for the `Date` window, so a replay is not acted on twice.
Repeating the same `Follow` id sends no second `Accept`; a current follower's `Follow` under a new
id is answered with at most one `Accept` an hour. The `Accept` names the `Follow` without copying
the sender's body. Followers are capped per site (`LUMIBASE_AP_MAX_FOLLOWERS`, default 20,000)
and per domain (`LUMIBASE_AP_MAX_FOLLOWERS_PER_HOST`, default 1,000). A domain is the
registrable domain of the actor's host by the Public Suffix List, its private section included
(`tldts`): `a.b.farm.example` and `x.farm.example` count together as `farm.example`,
`x.example.co.uk` as `example.co.uk`, and each customer of a listed shared-hosting suffix on its
own (`alice.github.io`, `bob.github.io`). Hosting suffixes the list does not carry, such as
`*.masto.host` or `*.wordpress.com`, still count as one domain.
The domain is stored on the follower row when it is added, with the version of the rule that
derived it. Rows from an earlier rule (migration `0063` backfilled the full host, `0064` and
`0065` the two-label approximation) are re-derived with the current rule by the ActivityPub tick,
up to 1,000 per enabled site per minute, so they count against the right domain again. The cap is checked and the follower
inserted under a per-site lock. Over a cap a `Follow` gets `429 FOLLOWER_LIMIT` with
`Retry-After` (six hours), which a Fediverse server retries, not a permanent refusal.

The environment values are the deployment's defaults. A site admin can set the site's own
per-domain cap (`maxFollowersPerDomain`: empty for the default, `0` for none) and list domains
exempt from it (`uncappedFollowerDomains`, e.g. `mastodon.social` or `masto.host`; any host of
the domain may be entered and is stored as counted) in **Audience → Fediverse** or
`PUT /api/v1/activitypub/settings`. The per-site cap still applies to exempt domains. Every
`Follow` refused by a cap is counted on the site's settings (`followerLimit`: the number of
refusals, and the latest one's time, domain and whether the site or the domain cap refused it),
and Studio shows a notice while that count is not zero. Changing either setting resets the count.
`GET /api/v1/activitypub/settings` also returns `deploymentFollowerCaps`, the defaults in force.

A removed follower cannot be restored, because its server still believes it follows, so the
tick removes one only on evidence from that server. Each follower row keeps its delivery history:
the last successful delivery, and the final failures in a row with when the first and the latest
happened. Only answers in which the remote says the inbox is gone (404, 410), or 5xx until the
attempts run out, count. A 429, 408, 3xx, or a 403/401/400 (possibly a WAF or a passing policy)
does not. Transport errors never count: DNS, egress, the SSRF guard, timeouts, our own signing.
Local causes such as ActivityPub disabled never count either, and neither does a tick in which
several of the site's hosts were tried and none accepted anything. A follower is removed only
when:

- it was never delivered to, its `Follow` was recorded with its key id, it is older than a day,
  and it has 5 or more failures in a row spread over at least 3 days. This is the squatter that
  never accepted a delivery. Rows from before this bookkeeping never take this path; migration
  `0064` filled in their last delivery from the delivery log.
- or it has 10 or more failures in a row whose first and latest are at least 7 days apart, the
  latest within the last 2 days.

Finished deliveries and `Accept` activities older than 30 days are deleted. A `Follow` repeated
after its first attempt failed before the `Accept` was recorded is accepted then.

The delivery tick first takes at most 10 deliveries per (site, host), then at most 50 per site
from those, round-robin across hosts, so one host's backlog cannot fill a site's slots. It works
4 hosts at a time and stops working a host for the tick at its first timeout, 5xx or 429. That
host's other deliveries wait for the next tick without spending an attempt.

| Method and path | Purpose |
|---|---|
| `GET /.well-known/webfinger?resource=acct:handle@host` | Discovery |
| `GET /api/ap/actor`, `/api/ap/outbox`, `/api/ap/followers`, `/api/ap/objects/:collection/:id` | Actor, outbox, follower count, an item's `Article` |
| `POST /api/ap/inbox` | Signed `Follow`, `Undo` (Follow) and `Delete` (actor) |
| `GET` / `PUT /api/v1/activitypub/settings`, `GET /api/v1/activitypub/followers`, `DELETE /api/v1/activitypub/followers/:id`, `POST /api/v1/activitypub/sync` | Site admin |

Everything public answers `404` until the site enables ActivityPub.

## Multi-tenancy

Every new table has `site_id`, is in the RLS `site_isolation` list and every query is site-bound;
segment sub-selects (tiers, newsletters) repeat the site condition. Isolated per site: members,
tiers and their policies, segments, newsletters, sends, deliveries, sequences, enrolments,
sending domains and their keys, magic-link tokens, Portal settings, comments and their settings, and
the ActivityPub actor, followers, objects, outbox and deliveries. Shared by the deployment:
the email transport, `JWT_SECRET` (signs unsubscribe and tracking links; each token names its site
and the handler scopes its database handle to it) and the key provider (DKIM private keys are
sealed with an AAD naming site, domain and selector). The members tick runs on the system
connection across sites and takes each unit of work's `site_id` from the row it claimed.
Verified by `members.db.integration.test.ts` and `members-routes.db.integration.test.ts` (two
sites: same email and tier key on both, a magic-link token from site A refused on site B, a site-B
member never mailed by site A's send, an unsubscribe link honoured on its own site whatever host
it arrives on).

## Configuration

| Variable | Used for |
|---|---|
| `LUMIBASE_PUBLIC_URL` | Public CMS origin for unsubscribe and tracking links. Sends started from Studio fall back to the request origin; sequences need it. |
| `JWT_SECRET` | Signs member link tokens (already required). |
| `LUMIBASE_SMTP_URL` / MailChannels | Transport, as for all mail. |
| `LUMIBASE_MAGIC_LINK_PER_EMAIL_DAILY`, `LUMIBASE_MAGIC_LINK_PER_SITE_HOURLY` | Magic-link caps (default 10 per address per day, 500 per site per hour; members' first sign-in of the day has its own budget of 20 times the hourly cap; `0` = no cap). |
| `LUMIBASE_AP_INBOX_RATE_LIMIT` | ActivityPub inbox requests per client IP per minute (default 300). |
| `LUMIBASE_AP_FETCH_PER_HOST`, `LUMIBASE_AP_FETCH_GLOBAL` | Outbound actor fetches for unverified requests per remote host (default 300) and for the whole deployment (default 1,000) per minute; `0` = no cap. |
| `LUMIBASE_AP_MAX_FOLLOWERS`, `LUMIBASE_AP_MAX_FOLLOWERS_PER_HOST` | Follower caps per site (default 20,000) and per domain, subdomains included (default 1,000; a site may set its own or exempt domains); `0` = no cap. |

The members tick runs every minute on Docker (leader-locked) and on the Workers minute trigger. So does the
ActivityPub tick (`runActivityPubTick`); its deliveries are also claimed with a lease. Both ticks
share their budget across sites: up to 5 active sends per site are picked and advanced
round-robin per site, one batch at a time (a send whose step fails takes its site out of that
tick, not the others), and sequence steps and ActivityPub deliveries are taken with a per-site
quota.

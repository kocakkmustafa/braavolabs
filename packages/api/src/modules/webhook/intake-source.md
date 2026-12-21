# Per-source intake authorization (ENT-07, BRA-519)

Flag: `SOURCE_INTAKE_AUTH=true`, effective only together with the OTO-09 gate
`TRIGGER_ORIGIN_GATE=true`. Both default OFF; with either off, POST /hooks behaves as
before (the `X-Webhook-Source` header is ignored, the admin routes return 404).

## Problem

Every delivery to `POST /hooks/:companySlug/:event` was verified with one company-wide
`webhookSecret`. Whoever held it could post a "new GitHub issue", a "Jira issue" or a
"Slack message" into any pipeline of that company. The signature proved the secret, not
the source.

## Rule (ON)

| Delivery verified by | Intake pipeline of source S | Generic pipeline |
|---|---|---|
| company `webhookSecret` (no header) | refused `intake_source_unverified` | runs (OTO-09 rules) |
| grant of source S (`X-Webhook-Source: S`) | runs | refused `source_grant_not_for_pipeline` |
| grant of another source T | refused `intake_source_mismatch` | refused |
| pipeline mapping to 2+ sources | refused `intake_source_ambiguous` | n/a |

- Sources: issue `github`, `jira`, `hubspot`; chat `slack`, `twilio`, `intercom`. The
  catalog templates `hubspot-ticket-created` and `intercom-conversation-started` stay refused
  by OTO-09 (email-capable, by template id); a HubSpot ticket or Intercom pipeline built
  without those template ids passes OTO-09 and then needs its source grant here.
- A delivery naming a source (`X-Webhook-Source`, case- and space-insensitive) is verified only
  with that source's grant secret; the company secret is never tried for it. Unknown source,
  no active grant, or a wrong signature all answer 401 alike (no probing of granted sources).
- Classification (`intakeSourcesOf`), any signal counts: an intake-only provider (Jira, Slack,
  Twilio: any of their events; it wins over the event family of that entry) in the catalog
  template or stored copy; otherwise an intake event family (`issues*`/`issue_comment*`/
  `discussion*` GitHub, `jira:*`/`comment_*`/`worklog_*`/`issuelink_*` Jira, `ticket.*` HubSpot,
  `message*`/`app_mention`/`event_callback`/`reaction_*` Slack, `sms*`/`inbound_sms`/
  `incoming_message*` Twilio, `conversation*` Intercom) in the template, stored copy or
  `webhookEvents`; or a `webhookSource` label naming a source or its provider. Families are
  wide on purpose (fail closed): a Sentry `issue*` pipeline needs the `github` grant, a
  pipeline declaring only `message.received` maps to Slack. Relays should set `webhookSource`. One intake event makes the whole pipeline intake: its other events
  then also need the grant, and a pipeline mapping to two sources runs on none (audit only).
- GitHub sends both kinds: issue events need the `github` grant, while push, pull_request and
  deployment_status stay on the company secret (a grant never starts a generic pipeline, so a
  relay that signs everything with the grant stops KOD-13 deploy-health records).
- Audit: `webhook.origin_gate` adds `intakeSource` (the source, or `company_secret`) and the
  per-pipeline refusals. Grant and revoke write `webhook.intake_source.grant|revoke` without
  the secret.

## Grants

Stored in `Company.config.intakeSources[source]` (`kind`, `secret`, `grantedBy/At`,
`revokedBy/At`). `Company.config` is private by default (company/redact.ts allowlist) and
not writable through company PATCH (allowlist); company create is gap 2 below.

- `GET /api/v1/webhooks/intake-sources?companyId=` — list without secrets.
- `POST /api/v1/webhooks/intake-sources/:source` `{ companyId }` — grant or rotate; the
  secret is returned once.
- `POST /api/v1/webhooks/intake-sources/:source/revoke` `{ companyId }` — drops the secret;
  effective on the next delivery (the company row is read per delivery).

All three need `integration:credentials-manage` (ADMIN) and company membership. Writes are
a compare-and-set on `Company.updatedAt` (409 on a concurrent change).

Template install with the flag on merges `webhookSecret` onto a fresh read with the same
compare-and-set (3 tries, then 409), so it never writes back a stale `intakeSources` (which
could resurrect a revoked grant). It returns an `intakeSource` hint naming the grant the
template needs (none for templates OTO-09 refuses as email-capable).

## Not covered (remaining gap)

1. Secrets are plaintext in `Company.config`, like the existing `webhookSecret`; sealed
   storage and a revocation epoch need a schema change.
2. `POST /companies` (company/router.ts, not this item) accepts any `config` on create, so a
   member who creates a company can seed `intakeSources` (and `webhookSecret`) for that new
   company without the ADMIN grant route. Scope: only companies they create. Fix belongs to the
   company create allowlist.
3. Provider-native signatures (GitHub `X-Hub-Signature-256`, Slack signing secret, Twilio
   `X-Twilio-Signature`, Jira) are not verified on /hooks; a provider must sign with the
   Braavo HMAC scheme (via a relay) to use a grant.
4. Per-sender authorization inside one source (which Slack user, which GitHub account may
   open work) is not decided here; the grant authorizes the source as a whole.
5. Direct Slack Events (`/slack/events`) and the Telegram gate already bind their own source
   (Slack signing secret + installation per team; Telegram bound chat) and dispatch no task;
   when they start dispatching, they need the same per-sender rule.
6. Classification reads tenant-written pipeline config (as OTO-09); payloads are not inspected,
   and an issue/chat relay that declares only unrelated custom event names is not caught.
7. With the flags on, existing intake pipelines stop until their source is granted (audited
   refusals). Turning the flags on in production is the founder's activation step.
8. A template install that loses its compare-and-set three times answers 409 after the pipeline
   was already switched to the template (retry completes it); one transaction would avoid that.

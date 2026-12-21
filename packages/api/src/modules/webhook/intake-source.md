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

- Sources: issue `github`, `jira`, `hubspot`; chat `slack`, `twilio`, `intercom`
  (HubSpot tickets and Intercom conversations stay refused by OTO-09 as email-capable).
- A delivery naming a source is verified only with that source's grant secret; the
  company secret is never tried for it. Unknown source → 401; no active grant → 403.
- Classification (`intakeSourcesOf`): catalog template, stored template copy (provider +
  event, or a known intake event alone), declared `webhookEvents`, or a `webhookSource`
  label naming a source. Any signal counts.
- Audit: `webhook.origin_gate` adds `intakeSource` (the source, or `company_secret`) and the
  per-pipeline refusals. Grant and revoke write `webhook.intake_source.grant|revoke` without
  the secret.

## Grants

Stored in `Company.config.intakeSources[source]` (`kind`, `secret`, `grantedBy/At`,
`revokedBy/At`). `Company.config` is private by default (company/redact.ts allowlist) and
not user-writable (company PATCH allowlist).

- `GET /api/v1/webhooks/intake-sources?companyId=` — list without secrets.
- `POST /api/v1/webhooks/intake-sources/:source` `{ companyId }` — grant or rotate; the
  secret is returned once.
- `POST /api/v1/webhooks/intake-sources/:source/revoke` `{ companyId }` — drops the secret;
  effective on the next delivery (the company row is read per delivery).

All three need `integration:credentials-manage` (ADMIN) and company membership. Writes are
a compare-and-set on `Company.updatedAt` (409 on a concurrent change).

## Not covered (remaining gap)

1. Secrets are plaintext in `Company.config`, like the existing `webhookSecret`; sealed
   storage and a revocation epoch need a schema change.
2. Template install still rotates the company-wide secret with a read-modify-write that can
   race a grant write (pre-existing pattern); with the flag on, install returns an
   `intakeSource` hint saying which grant the source needs.
3. Provider-native signatures (GitHub `X-Hub-Signature-256`, Slack signing secret, Twilio
   `X-Twilio-Signature`, Jira) are not verified on /hooks; a provider must sign with the
   Braavo HMAC scheme (via a relay) to use a grant.
4. Per-sender authorization inside one source (which Slack user, which GitHub account may
   open work) is not decided here; the grant authorizes the source as a whole.
5. Direct Slack Events (`/slack/events`) and the Telegram gate already bind their own source
   (Slack signing secret + installation per team; Telegram bound chat) and dispatch no task;
   when they start dispatching, they need the same per-sender rule.
6. Classification reads tenant-written pipeline config (as OTO-09); payloads are not inspected.

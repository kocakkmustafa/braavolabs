# Per-source intake authorization (ENT-07, BRA-519)

Flag: `SOURCE_INTAKE_AUTH=true`, effective only together with the OTO-09 gate
`TRIGGER_ORIGIN_GATE=true`. Both default OFF (wired as `${...:-false}` on the API service of
`ENV/compose.prod.yaml`). Activation plan: `docs/ent-07-activation.md`.

## Transition while the flag is off (ENT-07 b)

So that turning the flag on stops nothing and turning it off again breaks no sender:

- The grant routes below answer whatever the flags say: admins grant, rotate and revoke ahead
  of activation.
- **Dual accept.** A delivery whose `X-Webhook-Source` names a known source is verified first
  with that source's active grant, then with the company `webhookSecret`. Signed with the
  company secret it behaves exactly as before (all pipelines, OTO-09 rules if the gate is on).
  Signed with the grant it is held to the ON rule already: it starts only that source's intake
  pipelines (`decideIntake`), never a generic one, also with the OTO-09 gate off (then without
  the OTO-09 event check, like every delivery with the gate off). An unknown header value is
  still ignored while the flag is off (refused with 401 once on). A known header value is
  answered 401 when nothing verifies, also for a company without a `webhookSecret` (formerly
  403 with the flag off), so neither status nor timing tells whether a grant exists.
- A grant-verified delivery writes `intakeSource: <source>` on its `webhook.<event>` activity
  row (and on `webhook.origin_gate` when the gate is on), so a sender's switch can be read back
  before activation.
- Template install always uses the compare-and-set write below and returns the
  `intakeSource` hint, since grants can now exist while the flag is off.

What still differs between OFF and ON is only the company secret's reach: OFF, it still starts
intake pipelines (legacy); ON, it no longer does. A sender that switched to its grant sees the
same result whether `SOURCE_INTAKE_AUTH` is on or off, as long as the OTO-09 gate stays as it is;
turning the gate on also stops its undeclared events (OTO-09), which is why the gate goes on
first (runbook step 2.5).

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
not writable through company PATCH or company create (allowlists).

- `GET /api/v1/webhooks/intake-sources?companyId=` — list without secrets.
- `POST /api/v1/webhooks/intake-sources/:source` `{ companyId }` — grant or rotate; the
  secret is returned once.
- `POST /api/v1/webhooks/intake-sources/:source/revoke` `{ companyId }` — drops the secret;
  effective on the next delivery (the company row is read per delivery).

All three need `integration:credentials-manage` (ADMIN) and company membership. Writes are
a compare-and-set on `Company.updatedAt` (409 on a concurrent change).

Template install (flag on or off) merges `webhookSecret` onto a fresh read with the same
compare-and-set (3 tries, then 409), so it never writes back a stale `intakeSources` (which
could resurrect a revoked grant). It returns an `intakeSource` hint naming the grant the
template needs (none for templates OTO-09 refuses as email-capable).

## Not covered (remaining gap)

1. Secrets are plaintext in `Company.config`, like the existing `webhookSecret`; sealed
   storage and a revocation epoch need a schema change.
2. Closed (ENT-07 c): `POST /companies` and the company builder keep only allowlisted `config`
   keys (`company/create-config.ts`), so nobody can seed `intakeSources`, `webhookSecret` or
   `providerSignatures`. Companies created before that may still carry a seeded value: see the
   runbook, fact 5.
3. GitHub's `X-Hub-Signature-256` is accepted as proof of the `github` source when the grant
   secret is the webhook's Secret in GitHub (ENT-07 c, only with `TRIGGER_ORIGIN_GATE` on; rules
   in `trigger-origin.md`). Slack, Twilio, Jira, HubSpot and Intercom signatures are not verified:
   those senders must sign with the Braavo HMAC scheme (via a relay) to use a grant.
4. Per-sender authorization inside one source (which Slack user, which GitHub account may
   open work) is not decided here; the grant authorizes the source as a whole.
5. Direct Slack Events (`/slack/events`) and the Telegram gate already bind their own source
   (Slack signing secret + installation per team; Telegram bound chat) and dispatch no task;
   when they start dispatching, they need the same per-sender rule.
6. Classification reads tenant-written pipeline config (as OTO-09); payloads are not inspected,
   and an issue/chat relay that declares only unrelated custom event names is not caught.
7. With the flags on, an intake pipeline whose sender still signs with the company secret
   stops (audited refusals); the transition above lets every sender switch first. Turning the
   flags on in production is the founder's activation step.
10. Closed for grants (ENT-07 c): grant, revoke, provider credential and template install writes
   also compare the config they read and move `updatedAt` at least 1 ms forward, so no write in
   the same millisecond can drop or resurrect a grant. Company PATCH, budget and model-mode writes
   still compare `updatedAt` only: two of those in one millisecond can lose one of the two.
9. While the flag is off, a grant holder can start its source's intake pipelines, which the
   company secret can start anyway; the grant is an admin-issued credential of the same
   company, so this widens nothing. A grant never reaches a generic pipeline.
8. A template install that loses its compare-and-set three times answers 409 after the pipeline
   was already switched to the template (retry completes it); one transaction would avoid that.

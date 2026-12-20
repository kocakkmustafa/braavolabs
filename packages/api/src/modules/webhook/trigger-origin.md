# Trigger origin gate (OTO-09, BRA-518)

Flag: `TRIGGER_ORIGIN_GATE` (`"true"` turns it on; default OFF, legacy behaviour unchanged).
Code: `trigger-origin.ts`, wired into `POST /hooks/:companySlug/:event` in `router.ts`.

## What a verified external trigger proves

A delivery that passes the router proves that the HTTP sender held this company's
`webhookSecret` and signed `${X-Webhook-Timestamp}.${raw body}` with HMAC-SHA256
inside the 5-minute window, and (when Redis answers) that the same signature was not
seen in that window. With the flag OFF and Redis down the replay check is skipped, as
before; with the flag ON the delivery is refused with 503. Unchanged by this item: header checks, the window, per-company
secret resolution across same-slug tenants, constant-time compare, JSON parsing only
after verification.

## What it does not prove: email

The signature authenticates the relay, not the author of what is relayed. Email
providers (SendGrid event webhooks, Mailchimp list webhooks, any forwarding rule)
sign deliveries whose content comes from mail addresses nobody verified. The platform
has no email authentication (a DKIM/SPF/DMARC verdict bound to a sender) and no
per-sender consent record. So signed-webhook evidence is **not** extended to email:
with the gate on, an email-sourced pipeline is refused with `email_origin_unverified`
and the audit row says `emailAuthenticated: false`.

A pipeline is email-sourced when any of these hold:
- its installed template's catalog provider, or the provider stored on the pipeline, is SendGrid or Mailchimp;
- its installed template is an email-capable channel: `intercom-conversation-started`, `hubspot-ticket-created`, `zapier-catch-hook`;
- `config.webhookSource === "email"`.

Limit, stated plainly: the classification reads the pipeline's own config, which the
tenant writes. A generic pipeline that relays mail without one of those markers is not
detected; the gate does not inspect payloads. It is a platform default that keeps a
known email pipeline from running on relay evidence, not an email detector. SendGrid
delivery/bounce/open events are telemetry of the tenant's own outbound mail; they are
refused anyway (fail closed) because the address they carry is not verified. Other
relayed third-party content (SMS, chat, form submissions) is equally unauthenticated
by the signature; the gate makes no claim about its author either.

## Gate rules (ON)

| Case | Result |
|---|---|
| Event listed in the installed template's `eventType` (stored or catalog) or in `config.webhookEvents` | runs |
| Pipeline declares events, but not this one | refused `event_not_bound` |
| Pipeline declares no events | refused `event_not_declared` |
| Email-sourced pipeline (even with the event declared) | refused `email_origin_unverified` |
| Redis unavailable at the replay check | `503`, nothing runs (OFF: proceeds, as before) |

Events are compared in canonical form (lowercase, anything outside `[a-z0-9_.]` becomes
`_`), because the route only accepts `^[a-z0-9_.]+$`: the Shopify template's
`orders/create` is reached as `/hooks/<slug>/orders_create`, Jira's
`jira:issue_created` as `jira_issue_created`. (Pre-existing, not changed here: the
template install response still builds `webhookUrl` from the raw eventType, e.g.
`/hooks/<slug>/orders/create`, which the route never matches. Owners of those templates
must use the canonical URL until the install handler is fixed.)

Refused pipelines claim no quota and create no run. The external sender's response
is unchanged (`triggeredRuns` only); pipeline ids and reasons go to the tenant's
`activity_log` row `webhook.origin_gate` with the origin evidence (the 503 path writes
one too, with `refusedAll: "replay_check_unavailable"`). An audit write failure is
logged, not turned into a 500.

Known edge: if Redis stores the replay marker but the client sees an error (timeout),
the delivery gets 503 and the provider's retry is answered as a duplicate, so that
event does not run. This is the fail-closed side of the trade.

## Before turning it on

Existing generic WEBHOOK pipelines that declare no events stop firing. Owners must add
`config.webhookEvents` (or install a template) first.

## Open (blocker)

Authorizing an email source needs (1) a verified sender identity from an inbound mail
path the platform does not have, and (2) a durable, revocable per-sender consent grant
checked against a durable policy epoch. (2) depends on the ONY-06 schema request
(durable per-tenant policy epoch and durable `scoped_permissions` inventory columns),
queued for the shared schema writer (after AJS-08, per coordination 2026-12-20). Until both exist, email stays refused.

Provider-native signatures (Shopify `X-Shopify-Hmac-Sha256`, Stripe `Stripe-Signature`,
SendGrid signed event webhook) are not verified here; only the platform's own
`X-Webhook-Signature` scheme is accepted, so provider deliveries without a signing
relay fail closed (401 without the header; with a header, 403 when the company has no secret).

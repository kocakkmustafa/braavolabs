# Trigger origin gate (OTO-09, BRA-518)

Flag: `TRIGGER_ORIGIN_GATE` (`"true"` turns it on; default OFF, legacy behaviour unchanged).
Code: `trigger-origin.ts`, wired into `POST /hooks/:companySlug/:event` in `router.ts`.

## What a verified external trigger proves

A delivery that passes the router proves that the HTTP sender held this company's
`webhookSecret` and signed `${X-Webhook-Timestamp}.${raw body}` with HMAC-SHA256
inside the 5-minute window, and that the same signature was not seen in that window
(Redis replay marker). Unchanged by this item: header checks, the window, per-company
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

A pipeline is email-sourced when its installed template's catalog provider (falling
back to the stored provider) is SendGrid or Mailchimp, or when
`config.webhookSource === "email"`.

## Gate rules (ON)

| Case | Result |
|---|---|
| Event listed in the installed template's `eventType` or in `config.webhookEvents` | runs |
| Pipeline declares events, but not this one | refused `event_not_bound` |
| Pipeline declares no events | refused `event_not_declared` |
| Email-sourced pipeline (even with the event declared) | refused `email_origin_unverified` |
| Redis unavailable at the replay check | `503`, nothing runs (OFF: proceeds, as before) |

Refused pipelines claim no quota and create no run. The external sender's response
is unchanged (`triggeredRuns` only); pipeline ids and reasons go to the tenant's
`activity_log` row `webhook.origin_gate` with the origin evidence. An audit write
failure after runs were enqueued is logged, not turned into a 500.

## Before turning it on

Existing generic WEBHOOK pipelines that declare no events stop firing. Owners must add
`config.webhookEvents` (or install a template) first.

## Open (blocker)

Authorizing an email source needs (1) a verified sender identity from an inbound mail
path the platform does not have, and (2) a durable, revocable per-sender consent grant
checked against a durable policy epoch. (2) depends on the ONY-06 schema request
(`permission_policy_epochs`, durable `scoped_permissions` columns), still queued for
the shared schema writer. Until both exist, email stays refused.

Provider-native signatures (Shopify `X-Shopify-Hmac-Sha256`, Stripe `Stripe-Signature`,
SendGrid signed event webhook) are not verified here; only the platform's own
`X-Webhook-Signature` scheme is accepted, so provider deliveries without a signing
relay fail closed with 401.

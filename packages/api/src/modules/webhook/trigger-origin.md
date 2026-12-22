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
`jira:issue_created` as `jira_issue_created`. The template install response returns
`webhookUrl` in this form (OTO-09 b; installs before it showed `/hooks/<slug>/orders/create`,
which the route never matched: those owners must correct the URL at the provider).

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

## Provider-native signatures (OTO-09 b)

Code: `provider-signature.ts`. Only while the gate is on, and only when the delivery carries no
`X-Webhook-Signature`, the provider's own signature is accepted. With the gate off nothing
changes: such a delivery is refused with 401.

| Provider | Header | Credential | What it may start |
|---|---|---|---|
| GitHub | `X-Hub-Signature-256` | the company `webhookSecret`, or the `github` intake grant (ENT-07), pasted into GitHub's Secret field | the same as that secret with our own scheme |
| Stripe | `Stripe-Signature` (`v1`) | endpoint secret `whsec_...` | only pipelines that name Stripe |
| Shopify | `X-Shopify-Hmac-Sha256` | the store's webhook secret or the app's client secret | only pipelines that name Shopify |
| SendGrid | `X-Twilio-Email-Event-Webhook-Signature` + `-Timestamp` (ECDSA P-256) | the public key SendGrid shows | nothing: every SendGrid pipeline is email-sourced and stays refused above |

"Names" means the installed template (catalog and stored copy) and `config.webhookSource`; all that
are present must be that provider (`provider_not_for_pipeline` otherwise).

Admin routes (`integration:credentials-manage` and company membership; they answer with the gate
off too, so a credential can be stored ahead):

- `GET /api/v1/webhooks/provider-signatures?companyId=`: which providers are configured.
- `POST /api/v1/webhooks/provider-signatures/:provider` `{ companyId, credential }`: set or replace.
- `POST /api/v1/webhooks/provider-signatures/:provider/revoke` `{ companyId }`: effective on the next delivery.

The credential is sealed (AES-256-GCM, bound to tenant, company and provider) in
`Company.config.providerSignatures` and is never returned or audited.

Rules:
- One provider header only, and no `X-Webhook-Source` next to it. A malformed header, a wrong
  signature, an unconfigured provider and a revoked credential all answer the same 401.
- When the credentials of two companies with the same slug both verify, neither is chosen (401):
  a SendGrid credential is a public key that another tenant could register.
- Event: Stripe's signed `type`, GitHub's `X-GitHub-Event`, Shopify's `X-Shopify-Topic`, or one
  item of the SendGrid batch must be the event of the URL. Otherwise the answer is 200 with
  `ignored: "event_mismatch"` and nothing starts (GitHub's `ping`; one URL receiving several events).
  Use one hook URL per event.
- Age: Stripe and SendGrid sign a time, accepted for 5 minutes. GitHub and Shopify do not, so the
  newest time the provider wrote inside the signed body (`updated_at`, `pushed_at`...) must be at
  most 72 hours old, else 401. An event without such a time is refused. Commit dates do not count.
- Replay: the marker lives 72 hours and 10 minutes, longer than any accepted age. It is keyed on
  the Stripe event id, or on the body, so a manual "Redeliver" of a processed delivery within that
  time is answered as a duplicate. When handling fails before any run was enqueued the marker is
  dropped and the provider's retry runs.

Limits, stated plainly:
- GitHub's event and Shopify's topic are in unsigned headers. Someone who captured a delivery
  cannot change its body, but could send a Shopify body once to another declared Shopify event
  (Shopify sends equal bodies for two topics, so its marker keeps the event).
- The replay bound for GitHub and Shopify depends on Redis keeping the marker; a flushed Redis
  reopens at most the 72-hour window.
- Whether SendGrid signs a retry with a fresh time is not verified; if it does not, retries after
  5 minutes are refused.
- Slack, Twilio, Jira, HubSpot, Intercom, Typeform, Calendly and Mailchimp signatures are not
  verified; those still need a relay that signs with our scheme.
- Only synthetic deliveries were tested, none from a real provider.

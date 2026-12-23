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
sign deliveries whose content comes from mail addresses nobody verified. So signed-webhook
evidence is **not** extended to email (the only way for mail is the section "E-mail" below):
with the gate on, an email-sourced pipeline is refused with `email_origin_unverified`
and the audit row says `emailAuthenticated: false`.

A pipeline is email-sourced when any of these hold:
- its installed template's catalog provider, or the provider stored on the pipeline, is SendGrid or Mailchimp;
- its installed template is an email-capable channel: `intercom-conversation-started`, `hubspot-ticket-created`, `zapier-catch-hook`;
- `config.webhookSource` is `email` or `sendgrid`.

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
event does not run. This is the fail-closed side of the trade. If only the connection drops and our
client sends the marker again, the marker is read back: it holds a value of this copy, so the first
copy is not taken for its own duplicate (OTO-09 w). (Our own signature scheme only: with a
provider-native signature further copies get 503 for up to 5 minutes, and a copy sent after that is
handled normally. A provider that retries sends one; GitHub is not known to, use "Redeliver".)

## Before turning it on

Existing generic WEBHOOK pipelines that declare no events stop firing. Owners must add
`config.webhookEvents` (or install a template) first.

## E-mail (`EMAIL_TRIGGER`, default OFF)

Code: `email-origin.ts`. Without the switch every email-sourced pipeline is refused as above. With it, a
pipeline an admin set to `source: "email"` with its own `mailbox` (route below) starts when, and only
when, the whole original message came along and

1. a DKIM signature (RFC 6376; rsa-sha256 or ed25519-sha256) of the From domain, or of a parent of it,
   holds, with the key read from DNS by us. From, To, Date, Message-ID and, if present, Cc and Subject
   must be signed and occur once, and be of ordinary length (To and Cc at most 8,000 characters). `l=` and test keys (`t=y`) are refused. The relay's own "DKIM pass" is
   never used;
2. the signed To or Cc names the mailbox (a Bcc or a mail to a list address does not start anything);
3. the signed Date is at most 72 hours old;
4. an admin allowed this address for this pipeline (`webhook_sender_grants`; there is no `*` for mail).

Two ways in, both to `/hooks/<slug>/email.received`: a relay of the tenant that signs with our scheme
and sends `{ "rawEmail": "<base64 of the message>" }`, or SendGrid Inbound Parse with "POST the raw,
full MIME message" and a security policy with signature (credential stored with `event:
"email.received"`; https://www.twilio.com/docs/sendgrid/for-developers/parsing-email/securing-your-parse-webhooks).
The run gets the signed headers and the body, nothing the relay added. One mail (Message-ID) starts a
pipeline once. No DNS answer: 503, the delivery can be sent again. Refusals: `email_message_missing`,
`email_malformed`, `email_mailbox_not_set`, `email_not_addressed`, `email_too_old`,
`email_sender_not_allowed`, `email_signature_invalid`, `email_check_unavailable`.

Limits: the hook body limit is 1 MB, so a larger mail (attachments) is refused with 413. SPF, DMARC and
ARC are not read: mail whose signature a forwarder or a list broke is refused. DKIM proves the domain; that
the domain lets only this person write from this address is that domain's own duty. The text of a mail is
content, not an instruction with authority. SendGrid event, Mailchimp, Intercom conversation, HubSpot
ticket and Zapier templates stay refused. No real mail or provider was used, only synthetic messages and
the published example of RFC 8463.

## Admin routes for what feeds a pipeline

`integration:credentials-manage` and company membership, whatever the switches say:

- `PUT /api/v1/webhooks/pipelines/:pipelineId/trigger` `{ companyId, events, source, mailbox? }`: declares
  the events and the source (`none`, a provider, or `email`).
- `GET|POST /api/v1/webhooks/pipelines/:pipelineId/senders`, `POST .../senders/:grantId/revoke`: see
  `intake-source.md`.

## Provider-native signatures (OTO-09 b, OTO-09 w)

Code: `provider-signature.ts`. Only while the gate is on, and only when the delivery carries no
`X-Webhook-Signature`, the provider's own signature is accepted. With the gate off such a delivery
is refused with 401 as before. Not behind the gate: the canonical `webhookUrl` and a
`providerSignature` hint in the template install response, and the admin routes below.

| Provider | Header | Credential | What it may start |
|---|---|---|---|
| GitHub | `X-Hub-Signature-256` | the company `webhookSecret`, or the `github` intake grant (ENT-07), pasted into GitHub's Secret field | the same as that secret with our own scheme |
| Stripe | `Stripe-Signature` (`v1`) | endpoint secret `whsec_...`, one per event (Stripe issues one per endpoint) | only pipelines that name Stripe |
| Shopify | `X-Shopify-Hmac-Sha256` | the store's webhook secret or the app's client secret | only pipelines that name Shopify |
| SendGrid | `X-Twilio-Email-Event-Webhook-Signature` + `-Timestamp` (ECDSA P-256) | the public key SendGrid shows | nothing: every SendGrid pipeline is email-sourced and stays refused above |

| Slack | `X-Slack-Signature` (`v0`) + `X-Slack-Request-Timestamp` | the app's signing secret | the `slack` intake pipelines |
| Twilio | `X-Twilio-Signature` (HMAC-SHA1; JSON with `bodySHA256` in the URL) | the account's auth token | the `twilio` intake pipelines |
| Jira | `X-Hub-Signature` (`sha256=`) | the secret of an admin webhook | the `jira` intake pipelines |
| HubSpot | `X-HubSpot-Signature-v3`, or `X-HubSpot-Signature` with version `v1` | the app's client secret | HubSpot intake pipelines and pipelines that name HubSpot |
| Intercom | `X-Hub-Signature` (`sha1=`) | the app's client secret | Intercom intake pipelines and pipelines that name Intercom |
| Typeform | `Typeform-Signature` | the webhook's secret | only pipelines that name Typeform |
| Calendly | `Calendly-Webhook-Signature` (`t=`, `v1=`) | the subscription's signing key | only pipelines that name Calendly |
| Mailchimp Marketing | `X-Mailchimp-Signature` (`t=`, `v1=`) | the webhook's secret | only pipelines that name Mailchimp by label; its template stays refused as email |

Each rule is taken from the provider's own page, read 2026-12-23:
[Slack](https://docs.slack.dev/authentication/verifying-requests-from-slack),
[Twilio](https://www.twilio.com/docs/usage/webhooks/webhooks-security),
[Jira](https://developer.atlassian.com/cloud/jira/platform/webhooks/),
[HubSpot](https://developers.hubspot.com/docs/guides/apps/authentication/validating-requests),
[Intercom](https://developers.intercom.com/docs/references/webhooks/webhook-models),
[Typeform](https://www.typeform.com/developers/webhooks/secure-your-webhooks/),
[Calendly](https://developer.calendly.com/docs/webhooks/overview.md),
[Mailchimp](https://mailchimp.com/developer/marketing/guides/sync-audience-data-webhooks/).
A HubSpot batch is cut down to the events of its URL. A Twilio status callback starts only the URL that names
its status (`sms.delivered`), or one that names none. Twilio and HubSpot v3 sign the URL: it must be `APP_URL` + the hook path as we show it. Not accepted:
Twilio's newer SHA-256 form and the bearer token of a Jira OAuth app webhook. Slack's `url_verification` is
answered once its signature holds.

"Names" means the installed template (catalog and stored copy) and `config.webhookSource`; all that
are present must be that provider (`provider_not_for_pipeline` otherwise).

Admin routes (`integration:credentials-manage` and company membership; they answer with the gate
off too, so a credential can be stored ahead):

- `GET /api/v1/webhooks/provider-signatures?companyId=`: which providers are configured.
- `POST /api/v1/webhooks/provider-signatures/:provider` `{ companyId, credential, event? }`: set or
  replace. `event` (Stripe only, e.g. `invoice.paid`) keeps a credential for that hook URL; it is
  tried first, then the one stored without `event`. At most 50 entries per company; a revoked
  one makes room.
- `POST /api/v1/webhooks/provider-signatures/:provider/revoke` `{ companyId, event? }`: effective on the next delivery.

The credential is sealed (AES-256-GCM, bound to tenant, company and provider) in
`webhook_credentials` (`WEBHOOK_CREDENTIAL_STORE` on) or `Company.config.providerSignatures` (off), and
is never returned or audited.

Rules:
- One provider header only, and no `X-Webhook-Source` next to it. A malformed header, a wrong
  signature, an unconfigured provider and a revoked credential all answer the same 401.
- When the credentials of two companies with the same slug both verify, neither is chosen (401):
  a SendGrid credential is a public key that another tenant could register.
- Event: Stripe's signed `type`, GitHub's `X-GitHub-Event`, Shopify's `X-Shopify-Topic`, or one
  item of the SendGrid batch must be the event of the URL. Otherwise the answer is 200 with
  `ignored: "event_mismatch"` and nothing starts (GitHub's `ping`; one URL receiving several events).
  Use one hook URL per event. For the common GitHub events the signed body must also have the
  event's shape, so a captured `push` cannot be sent again as `issues`.
- Age: Stripe, SendGrid, Slack, Calendly, Mailchimp and HubSpot v3 sign a time, accepted for 5 minutes.
  Twilio signs none and sends none: there the run id made from `MessageSid` stops a second start for as long
  as the run is kept, and a delivery that started nothing can be sent again at any age.
  GitHub, Shopify, Jira, Intercom, Typeform and HubSpot v1 do not, so the
  newest time the provider wrote inside the signed body (`updated_at`, `pushed_at`...) must be at
  most 72 hours old, else 401. An event without such a time is refused. Commit dates do not count.
- Replay (`replay-marker.ts`): from just before the first run is created the marker lives 72 hours
  and 10 minutes, longer than any accepted age. It is keyed on the Stripe event id, or on the body,
  so a manual "Redeliver" of a delivery that started a run is answered as a duplicate within that
  time. While the first copy is still being handled another copy gets 503.
- A delivery that started nothing drops its marker and can be sent again: a failed enqueue answers
  503 (a provider that retries does so; GitHub is not known to, use "Redeliver"), an exhausted
  quota or a refusal by every pipeline answers 200 (send it again after the fix). Each such copy
  writes its own activity rows, bounded by the per-slug rate limit. When at least one run started,
  pipelines whose enqueue failed are not retried.
- GitHub's content type must be `application/json`; a form-encoded delivery gets 400.
- With the gate on, a rate-limit or marker call that takes over 2 seconds counts as Redis being
  down (503 for the marker). The queue's own Redis calls inside the enqueue have no such limit.

Limits, stated plainly:
- GitHub's event and Shopify's topic are in unsigned headers. Someone who captured a delivery
  cannot change its body, but could send a Shopify body once to another declared Shopify event
  (Shopify sends equal bodies for two topics, so its marker keeps the event). The same holds for
  GitHub events outside the checked list (`GITHUB_SHAPES`).
- If the process dies between the lasting marker and the end of the first enqueue, that delivery is
  not run again: every further copy gets 503 for the marker's life (72 hours and 10 minutes). The
  same happens when nothing started but Redis did not answer the drop of the lasting marker within 2
  seconds and the process restarts before the queued drop is sent. The marker is kept that long on
  purpose: from outside, this case looks the same as a run that did start. To run such a delivery
  anyway, first check that no run of it exists, then delete its `wh:native:<company id>:...` key.
- A run whose insert was committed although the reply was lost is marked FAILED before the delivery
  is offered again (OTO-09 c). If the closing update finds no row, a closed row takes the place and a late
  insert fails on it; if it gets no answer, it is repeated after 5, 30 and 120 seconds (OTO-09 w). The run id
  is made from the delivery's own identity, so a further copy finds the run whatever was lost: still
  PENDING, the copy gets 503 and touches nothing; closed as failed to start, it makes a new one; started,
  nothing. What remains: neither the insert nor any of these updates gets an answer and the process ends;
  then the sweeper may start that one run once, with its quota unit given back.
- The replay bound for GitHub and Shopify depends on Redis keeping the marker; a flushed Redis
  reopens at most the 72-hour window.
- Whether SendGrid signs a retry with a fresh time is not verified; if it does not, retries after
  5 minutes are refused.
- Every other provider still needs a relay that signs with our scheme.
- Only synthetic deliveries were tested, none from a real provider.

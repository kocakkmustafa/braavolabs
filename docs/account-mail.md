# Account mail

Five mails belong to an account: welcome, address check, password reset, the code that connects a computer (`ENROLLMENT_CODE`, off) and the word that the second step was switched on or off (`SECOND_STEP_SIGN_IN`, off). `integrations/account-mail.ts` sends all five.

## When a mail does not leave

- The server log holds an error `Account mail was not sent` with the kind and a reason: `http_<status>`, `timeout`, `no_key`, `unknown_provider`, `no_confirmation` or a network error name. Never the address, the subject or the provider's text.
- `GET /api/v1/ops/flags` (platform administrators) shows `accountMail`: `state`, `provider`, `keySet`, counts per kind, the times of the last sent and last refused mail and the last reason.
- `/health` and `/ready` show `accountMail` with the probe key only: `none-yet`, `ok` or `failing`. It never changes the status, because the site works without mail.
- With telemetry on: the counter `aicos.account_mail.failed`, with the kind only.

`failing` means that the newest attempt was refused. The counts live in the API process and start at zero after a restart. `ok` means that the provider took the mail, not that it reached the inbox.

## What people see

- "Send again" (dashboard, settings) answers 503 `EMAIL_NOT_SENT` when the provider did not confirm the mail. After a clear refusal the link sent before stays valid. After an unclear end (no answer in time, a broken connection, a provider error of the 5xx kind) the mail may still arrive, so its link is the valid one.
- Password reset keeps one sentence for everybody, so that it tells no stranger who has an account. Below it, also for everybody, stands the support address.
- A sign-up is never stopped by a mail that fails.

## Another mail service

`sendEmail` serves account mail and contact mail. The service is one setting:

| `EMAIL_PROVIDER` | key | |
|---|---|---|
| empty or `sendgrid` | `SENDGRID_API_KEY` | the default |
| `resend` | `EMAIL_API_KEY` | |
| `postmark` | `EMAIL_API_KEY` | |

Any other name sends nothing. `SENDGRID_FROM_EMAIL` is the sender for all of them. The hosts are in the list of allowed destinations (`lib/egress-rules.ts`).

Before a change:

1. The domain is verified at the new service, and one test mail of each kind was read in a real inbox. The two new requests were written from the public client libraries and tested without a network; no real mail has been sent through them.
2. **Resend:** open and click tracking has no field in the request. Switch it off for the domain, because account mails carry one-time links.
3. **Postmark:** contact mail needs a broadcast stream there; the code sends everything through the default stream. Use it for account mail only until that is added.
4. Webhooks about mail events are read from SendGrid only.
5. Contact mail marks a contact as bounced when the provider's refusal contains the word `invalid` or `bounce`. Another provider may use these words for a wrong key or sender, so check its wording before contact mail goes through it.

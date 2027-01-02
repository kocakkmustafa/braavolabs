# Account mail

Five mails belong to an account: welcome, address check, password reset, the code that connects a computer (`ENROLLMENT_CODE`, off) and the word that the second step was switched on or off (`SECOND_STEP_SIGN_IN`, off). `integrations/account-mail.ts` sends all five.

Every other mail is contact mail: written by a customer or an agent, to somebody else. `sendEmail` in `integrations/email.ts` is the one way out for both, and its table of kinds alone decides the way. A mail without a kind, a kind that does not fit its sender (contact mail needs a workspace, account mail has none) and account mail asked for from inside a tool call that carries its run are refused. No tool of an agent sends mail; that refusal is a second lock, and it does not see tools that are called without a run. `integrations/__tests__/mail-callers.test.ts` lists every caller; a new one stops there until somebody has decided its kind.

## When a mail does not leave

- The server log holds an error `Account mail was not sent` with the kind and a reason: `http_<status>`, `timeout`, `no_key`, `unknown_provider`, `no_confirmation`, `no_kind`, `wrong_kind`, `agent_call` or a network error name. Google adds the reasons below. Never the address, the subject or the provider's text.
- `GET /api/v1/ops/flags` (platform administrators) shows `accountMail`: `state`, `provider`, `keySet`, counts per kind, the times of the last sent and last refused mail and the last reason.
- `/health` and `/ready` show `accountMail` with the probe key only: `none-yet`, `ok` or `failing`. It never changes the status, because the site works without mail.
- With telemetry on: the counter `aicos.account_mail.failed`, with the kind only.
- With `SENTRY_DSN` set: an alarm `AccountMailNotSent` with a code of the kind and the reason, for example `MAIL_RESET_HTTP_401`. It is a fault of the server: it holds nothing about a person or their request and asks nobody for consent. The same code comes at most once an hour, so a flood of requests is one alarm; the log and the counts hold every mail. `address_cap` is a refusal as intended and raises none.
- A link that could not be stored (`not_saved`) counts as a mail that did not leave, with every provider.

`failing` means that the newest attempt was refused; an address that asked too often (`address_cap`) does not change it. The counts live in the API process and start at zero after a restart. `ok` means that the provider took the mail, not that it reached the inbox.

## What people see

- **Mail cannot be sent at the moment.** `POST /auth/forgot-password` answers `mailDown`, and `GET /users/me` too while the address is not verified. The reset screens then say so instead of promising a link, and the note about the address says it above "Send again". It is true when production has no usable mail settings, or when the service refused the mails of at least a minute in a row, the newest within the last hour (wrong key, no answer, a connection that fails, a 5xx; not a refusal about one address, one mail or the daily number). It is read before the address is looked up and is the same for every address. **Resets never change it, neither refused nor sent:** they go out only where an account exists, so a change after a request would tell that. When only resets fail, the screens keep the sentence with the support address, and the operator sees the failures above.
- "Send again" (dashboard, settings) answers 503 `EMAIL_NOT_SENT` when the provider did not confirm the mail. After a clear refusal the link sent before stays valid. After an unclear end (no answer in time, a broken connection, a provider error of the 5xx kind) the mail may still arrive, so its link is the valid one.
- The reset answers after one read of the database, whoever asks: the link is stored and the mail sent after the answer, and a failure of either changes nothing in it.
- After "Send again" the support address stands below the sentence that the link was sent.
- Password reset keeps one sentence for everybody, so that it tells no stranger who has an account. Below it, also for everybody, stands the support address.
- A sign-up is never stopped by a mail that fails.

## Account mail through Google Workspace

Off by default. `ACCOUNT_MAIL_PROVIDER` empty keeps the service of all mail (below); `google` sends the account mails through the Gmail API; any other name sends nothing. Contact mail never goes this way.

| setting | |
|---|---|
| `ACCOUNT_MAIL_PROVIDER` | empty or `google` |
| `ACCOUNT_MAIL_GOOGLE_KEY` | the key file of a service account, as base64 in one line. The API only: the worker gets the name of the provider, never the key, so account mail is refused there |
| `ACCOUNT_MAIL_GOOGLE_USER` | the mailbox it sends as |
| `ACCOUNT_MAIL_GOOGLE_FROM` | the address people see: this mailbox or an alias of it. No default |
| `ACCOUNT_MAIL_DAILY_CAP` | mails in any 24 hours, 1 to 1000; empty or unusable means 200 |

The service account has domain-wide delegation for one permission, `https://www.googleapis.com/auth/gmail.send`. It can send, and read nothing. Google does not tie it to one mailbox: whoever holds the key can send as every user of the Workspace. A lost key is deleted at Google at once.

- **No other way when it fails.** One attempt; a refused mail is logged and counted as above and handed to no other service.
- **The daily number.** Google counts the mails of a mailbox over 24 hours, and a mailbox over its limit cannot send for a while, by hand either. The number here stays below it. Anybody can repeat a sign-up or a reset, so welcome and address check mails may fill the day up to 60 %, resets up to 85 %; the rest is for people who are signed in. Computer codes have a part of their own, 30 % of the day, counted by itself: a flood of sign-ups does not hold them back, and however many are asked for, 70 % stays for the other mails. A refusal by this part is a `daily_cap` too. An address gets a welcome and an address check mail at most ten times in 24 hours. **A reset is spread over the day:** two at once, then one when the last is four hours old, so at most seven in 24 hours; and from 70 % of the day on only an address that had no reset in the last 24 hours gets one. One login gets at most ten computer codes in 24 hours and one person thirty, with every mail service (`modules/run/executor-contract.md`). The answer on the reset page is the same in every case. A person who hears nothing looks for the newest mail (its link counts for one hour) or asks again after four hours; the page names the support address. A new link counts only from the moment its mail goes out, so a request refused by this count, or without an access token, leaves the link sent before valid. The number lives in Redis; while Redis is away nothing is sent.
- **Reasons:** `bad_settings` (a setting is there but unusable), `token_...` (Google gave no access: `token_http_401` often means that the delegation or the permission is missing), `http_403` (often the Gmail API is off), `bad_address`, `daily_cap`, `address_cap`, `cap_unknown`, `not_saved` (the new link could not be stored), `egress_denied`, `no_answer`.
- **For the operator:** `accountMail` in `GET /api/v1/ops/flags` also names missing and unusable settings and shows the daily number and what is used.
- **The sender people see:** if `ACCOUNT_MAIL_GOOGLE_FROM` is not an address of the mailbox, Gmail may send all the same and show the address of the mailbox instead. Look at the sender of the first mail that arrives.
- **The welcome mail** goes to an address somebody typed. Through Google it repeats no name they typed; it greets with the first letters of the address.
- **Way back:** empty `ACCOUNT_MAIL_PROVIDER` and restart. Then delete the key at Google.

## Another mail service

`sendEmail` serves account mail and contact mail. The service is one setting:

| `EMAIL_PROVIDER` | key | |
|---|---|---|
| empty or `sendgrid` | `SENDGRID_API_KEY` | the default |
| `resend` | `EMAIL_API_KEY` | |
| `postmark` | `EMAIL_API_KEY` | |

Any other name sends nothing, also `google`: that sender is for account mail only. `SENDGRID_FROM_EMAIL` is the sender for all of them. The hosts are in the list of allowed destinations (`lib/egress-rules.ts`).

Before a change:

1. The domain is verified at the new service, and one test mail of each kind was read in a real inbox. The two new requests were written from the public client libraries and tested without a network; no real mail has been sent through them.
2. **Resend:** open and click tracking has no field in the request. Switch it off for the domain, because account mails carry one-time links.
3. **Postmark:** contact mail needs a broadcast stream there; the code sends everything through the default stream. Use it for account mail only until that is added.
4. Webhooks about mail events are read from SendGrid only.
5. Contact mail marks a contact as bounced when the provider's refusal contains the word `invalid` or `bounce`. Another provider may use these words for a wrong key or sender, so check its wording before contact mail goes through it.

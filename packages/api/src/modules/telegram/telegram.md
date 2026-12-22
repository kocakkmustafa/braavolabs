# Telegram channel (AJS-10, ENT-05)

OFF by default. While `TELEGRAM_CHANNEL` is not `true`, every path under
`/api/v1/telegram/v1` answers 404. Nothing here calls Telegram.

## Flow

1. `POST /webhook`: Telegram's own call. The `X-Telegram-Bot-Api-Secret-Token`
   header must equal `TELEGRAM_WEBHOOK_SECRET` (401 otherwise). A fresh private
   `/job <text>` or `/status <approval id>` from a linked account is stored once in
   `telegram_updates`; `(bot_id, update_id)` is unique, so a repeated delivery
   changes nothing. Every verified update answers 200, stored or not. A failed
   store answers 503, and Telegram delivers again.
2. `POST /pending`: the linked phone session lists its waiting messages.
3. `POST /confirm`: the phone sends back the message digest and the plan hash it
   showed. The single consent is written while the owner's membership, user row and
   live phone session are held. The message text never grants anything.
4. `createTelegramJob` consumes the update and the consent once, checks the live
   phone session again, calls `jobs/start` and writes `outcome` in the same
   transaction. It runs only under `NODE_ENV=test`.

`outcome`: `authority_refused`, `started`, `start_replayed`, `start_refused`,
`start_ambiguous`. A 5xx or a late answer is ambiguous: the job may exist. The update
stays consumed in every case.

`telegramGateStore` gives `telegramGate` (approval status and decisions, ENT-05) its
durable `take` and `current`. `current` holds the link `FOR SHARE` through commit, so
a revoke or relink either happened before it and rolls the decision back, or waits.

Every lock wait is limited to 5 seconds. A wait that ends there consumes nothing.

## Configuration

`TELEGRAM_CHANNEL=true` needs all of these, or the API does not start:

| Variable | Value |
| --- | --- |
| `TELEGRAM_BOT_ID` | numeric bot id |
| `TELEGRAM_WEBHOOK_SECRET` | 32 to 256 characters of `A-Z a-z 0-9 _ -` |
| `RLS_BIND_SYSTEM_SCOPE` | `true` |

The compose files do not pass these to the container yet.

## Not done yet

- No route creates a link. A link is bound to one phone session, which lives five
  minutes, so a usable channel also needs a decision on how long a link lasts.
- `telegram_links` has no system-scope read policy. Under `aicos_app` the webhook
  finds no tenant and drops every message. As the table owner it works.
- `aicos_pairing` has no grant on the Telegram tables, so no single production role
  can run a whole `telegramGate` decision.
- The production mount passes no `start`: `/confirm` stores the consent, answers
  `202 CONFIRMED` and starts no job.
- The bot sends no replies, and the gate writes no `outcome`.
- A new OWNER row inserted during a creation is not blocked by the ownership locks.

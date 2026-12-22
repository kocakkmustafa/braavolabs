# Telegram channel (AJS-10, ENT-05)

OFF by default. While `TELEGRAM_CHANNEL` is not `true`, every path under
`/api/v1/telegram/v1` answers 404. Nothing here calls Telegram.

## Flow

1. `POST /webhook`: Telegram's own call. The `X-Telegram-Bot-Api-Secret-Token`
   header must equal `TELEGRAM_WEBHOOK_SECRET` (401 otherwise). A fresh private
   `/job <text>` or `/status <approval id>` from a linked account is stored once in
   `telegram_updates`; `(tenant_id, bot_id, update_id)` is unique, so a repeated delivery
   changes nothing. Every verified update answers 200, stored or not. A failed
   store answers 503, and Telegram delivers again.
2. `POST /pending`: the linked phone session lists its waiting messages.
3. `POST /confirm`: the phone sends back the message digest and the plan hash it
   showed. The single consent is written while the owner's membership, user row and
   live phone session are held. The message text never grants anything. Repeating the
   same confirmation before the consent is consumed returns the same consent, so a
   start that never ran (busy process, lock limit) can be asked for again.
4. `createTelegramJob` consumes the update and the consent once, checks the live
   phone session again, calls `jobs/start` and writes `outcome` in the same
   transaction. It runs only under `NODE_ENV=test`.

`outcome`: `authority_refused`, `started`, `start_replayed`, `start_refused`,
`start_ambiguous`. A 5xx or a late answer is ambiguous: the job may exist. The update
stays consumed in every case.

`telegramGateStore` gives `telegramGate` (approval status and decisions, ENT-05) its
durable `take` and `current`. `current` holds the link `FOR SHARE` through commit, so
a revoke or relink either happened before it and rolls the decision back, or waits.

Each lock wait of these transactions is limited to 5 seconds. A wait that ends there
consumes nothing. The whole creation, lock waits included, has 20 seconds from the
start of its transaction, and starts nothing once less than 10 are left. One process
creates two jobs at a time; a third confirmation is answered 409 and can be repeated.
`DB_TX_TIMEOUT_MS` must stay well above that (default 30).

Requests to these paths are kept out of Sentry (`lib/sentry.ts`), as for Slack.

## Configuration

`TELEGRAM_CHANNEL=true` needs all of these, or the API does not start:

| Variable | Value |
| --- | --- |
| `TELEGRAM_BOT_ID` | numeric bot id |
| `TELEGRAM_WEBHOOK_SECRET` | 32 to 256 characters of `A-Z a-z 0-9 _ -` |
| `RLS_BIND_SYSTEM_SCOPE` | `true` |

The phone routes also need the pairing executor (`PAIRING_DATABASE_URL`, runtime role
`aicos_app`). Without it `/pending` and `/confirm` answer 404 while the webhook still
stores messages, so do not turn the channel on without it.

`ENV/compose.prod.yaml` passes the Telegram variables to the API, off and empty by default. When the
webhook is registered, keep Telegram's `max_connections` low: anyone can write to a
bot, and every well-formed command costs one short lookup.

## Not done yet

- No route creates a link. A link is bound to one phone session, which lives five
  minutes, so a usable channel also needs a decision on how long a link lasts.
- The system-scope lookup of `telegram_links` (`telegram_lookup`) comes with migration
  `20261222100400`; before it the webhook drops every message under `aicos_app`.
- `telegramGate` needs `packages/db/scripts/telegram-gate-grants.sql`, run as owner after
  the other pairing grants and only once this API version is deployed. It is still not
  wired to a production caller.
- The production mount passes no `start`: `/confirm` stores the consent, answers
  `202 CONFIRMED` and starts no job.
- The bot sends no replies, and the gate writes no `outcome`.
- A new OWNER row inserted during a creation is not blocked by the ownership locks.
- Before `start` is wired: a creation holds the user row for up to 20 seconds, but the
  pairing executor's transactions end after Prisma's default 5. A sign-out during a
  slow `jobs/start` would fail instead of waiting, and the phone session would live
  until it expires (5 minutes at most). Raise that limit or shorten the hold first.
- Deleting an account locks user and link in the opposite order from a creation. One
  of the two is then aborted by Postgres or ends at its time limit.

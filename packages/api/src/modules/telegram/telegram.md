# Telegram channel (AJS-10, ENT-05)

OFF by default. While `TELEGRAM_CHANNEL` is not `true`, every path under
`/api/v1/telegram/v1` answers 404. Nothing here calls Telegram: the bot's replies
travel in the answer to Telegram's own webhook call, so the API holds no bot token.

A chat only asks. Every job is confirmed, and every approval signed, in the phone app.

## Linking a chat

1. `POST /link` from the live phone session (login plus pairing handle) of a person who
   alone owns exactly one company. Answer: a code, good once, for 5 minutes and not longer than that phone session
   (`expiresInSeconds`). A new
   code replaces the old one. Redis keeps only its hash. When the store fails, the code is given back for Telegram's next delivery.
2. The person sends `/start <code>` to the bot from a private chat. The link is bound to
   the bot, the chat, the tenant, the user and the phone session that asked for the code.
3. The link lasts 30 days (`LINK_MS`). It ends earlier with `/unlink`, `DELETE /link`, a new
   link of the same account or chat, a sign-out, a new password or a closed account. An unlink
   also ends a code that was not used yet: from the phone always, from a chat when that chat is linked.
   A code message that the chat wrote before its `/unlink` links nothing any more.

A chat linked in another tenant keeps that link and is told to send `/unlink` first.
`GET /link` shows a person their own link and never the chat number.

## Commands

| Text | Effect |
| --- | --- |
| `/job <text>` | stored once as `CREATE_JOB`; waits 10 minutes for the phone |
| `/status` | what became of the last job of this chat |
| `/status <approval id>` | whether that approval still waits for this person |
| `/approve <approval id>`, `/reject <approval id>` | stored once; waits 10 minutes for a signature on the phone |
| `/unlink` | ends the link |

Anything else from a linked chat gets the help text. Answers that store nothing stop after 20 in a minute (`MAX_ANSWERS`). A chat without a standing link gets
no answer at all, whatever it sends. Replies are fixed sentences in 14 languages
(`replies.ts`) and never repeat a message, a name, an id, a plan or a result.

## Flow

1. `POST /webhook`: the `X-Telegram-Bot-Api-Secret-Token` header must equal
   `TELEGRAM_WEBHOOK_SECRET` (401 otherwise). `(tenant_id, bot_id, update_id)` is unique,
   so a repeated delivery changes nothing. Every verified update answers 200; a failed
   store answers 503, and Telegram delivers again. A message older than a minute
   is refused, unless it is a repeat of one that is already stored.
2. `POST /pending`: a live phone session of the same person lists `jobs` and `decisions`
   that wait. It need not be the session that made the link.
3. `POST /confirm`: the phone sends back the message digest and the plan hash it showed.
   The single consent is written while the owner's membership, user row and live phone
   session are held. Repeating the same confirmation before the consent is consumed
   returns the same consent, so a start that never ran can be asked for again.
   201 `STARTED`; 422 `NOT_STARTED`: refused, and no run exists; 409 `START_UNCONFIRMED`: a run may exist.
   With `"open": true` beside `NOT_STARTED` nothing is spent and the yes can be given again: this process was already
   creating as many jobs as it may (`MAX_STARTING`). Only a phone that sends `X-Braavo-Keeps-Question: 1` gets this answer: it
   leaves the card. A phone without the header takes the card away and tells the person to ask again, so for it the question
   ends (`start_refused`) and the answer is a plain `NOT_STARTED`.
4. `createTelegramJob` consumes the update and the consent once, checks the phone session
   again, calls `startJob` (the code of `POST /jobs/start`: same plan check, company check,
   quota and budget) and writes `outcome` in the same transaction.
5. `POST /decide`: the signed envelope of `/approvals/:id/paired/decide`, checked by the
   same code (`telegramGate`). The answer has the same shape.

`outcome` of a job: `authority_refused`, `started`, `start_replayed`, `start_refused`,
`start_ambiguous`. A 5xx or a late answer is ambiguous: the job may exist. `outcome` of a
status or decision: `status_pending`, `status_none`, `approved`, `rejected`, `refused`. The
update stays consumed in every case; a decision that is rolled back gives it back.

## A question that waits (`APPROVALS_WAIT`, default OFF)

With the switch on, a job message waits until the person says yes or no, as long as its chat is linked (`waiting.ts`).
It holds no lock, budget or place meanwhile.

- `POST /pending` with `{ "waits": true }`: also the job messages older than 10 minutes, with `waits: true`, `more` (older
  ones follow once these are answered) and the end of the link as `confirmBefore`. Without that field the list is as before,
  so a phone that cannot open a question keeps its 10 minutes, in the list and in `/confirm`.
- `POST /open` `{ updateId }`: the message with the company and the agent that would do the job now, and `shown`, one value for
  all that shapes the work of that agent. `shown: null`: this person can only refuse. The phone also asks `jobs/plan` anew.
- `POST /confirm` with `shown` beside the usual fields: company, agent and plan are read again. When one differs, or the start
  is refused for certain (a limit, a paused company), the answer is 422 `{ "status": "NOT_STARTED", "open": true }`:
  neither the message nor the yes is spent, and the phone opens the question again. The consent is written in the transaction
  that starts the job. 409 as before: a run may exist.
- `POST /decline` `{ updateId }`: ends the question, 200 `DECLINED`, also when repeated; `outcome` is `declined`. 409: an earlier
  yes made the job and its answer was lost.
- A decision asked for in the chat (`/approve`, `/reject`) keeps its 10 minutes: it needs a signature of a few minutes, and
  the approval itself waits in its own list.

With the switch off again, `/open` and `/decline` answer 404 and older messages are out of the list, as before.

## Locks and time limits

A yes to a question that waits also holds the agents of the company (`FOR SHARE`) until its job is made, so an
edit of an agent waits that long.

Every transaction locks tenant, company, membership and user first and then link, update
and consent. Deleting an account and changing the members of a company go the same way. The
company lock also makes a new `OWNER` row wait, because each way to add one locks the company.

Each lock wait is limited to 5 seconds; a wait that ends there consumes nothing. The whole
creation, lock waits included, has 20 seconds from the start of its transaction, and starts
nothing once less than 10 are left. One process creates two jobs at a time; a third
confirmation is answered 409 and can be repeated. `DB_TX_TIMEOUT_MS` (default 30 s) must
stay well above that. It also bounds the pairing executor, so a sign-out during a slow
creation waits instead of failing.

Requests to these paths are kept out of Sentry (`lib/sentry.ts`), as for Slack.

## Configuration

`TELEGRAM_CHANNEL=true` needs the first three, or the API does not start:

| Variable | Value |
| --- | --- |
| `TELEGRAM_BOT_ID` | numeric bot id |
| `TELEGRAM_WEBHOOK_SECRET` | 32 to 256 characters of `A-Z a-z 0-9 _ -` |
| `RLS_BIND_SYSTEM_SCOPE` | `true` |
| `TELEGRAM_BOT_USERNAME` | optional public name; `/link` then also returns a link that opens the chat |

The channel also needs the pairing executor (`PAIRING_DATABASE_URL`, runtime role
`aicos_app`) and `PAIRING_PASSWORD_SESSIONS=true`. Without it no link can be proven, so the phone routes answer 404 (503 when only the
password sessions are off) and the
webhook stores and answers nothing. Except for the 422 and 409 of `/confirm` and the 409 of `/link`,
a phone route answers 404 for every refusal and 503
when something failed; after a 503 from `/confirm` the job may have started. `/status <id>` and `/decide` need
`PAIRED_PHONE_DECISIONS` and, once this API version is deployed,
`packages/db/scripts/telegram-gate-grants.sql`, run as owner after the other pairing grants.

When the webhook is registered, keep Telegram's `max_connections` low: anyone can write to
a bot, and every well-formed command costs one short lookup,
an `/unlink` also a short lock and two Redis calls.

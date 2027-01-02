# The same chats on the web

Switch: `SHARED_CHATS`, OFF by default; only the exact value `true` turns it on. It needs the same value on the api and the web. While it is
off there is no page, no link, no request, and the new route answers 404. No migration.

| Chat | Page | Who sees it |
| --- | --- | --- |
| With the person's own computer ("Braavo chat · host", a relay session) | `/chats`, `/chats/:id` | only that person |
| About a run (`/runs/:id/chat`) | below the run, `/runs/:id` | the workspace |

## The rule for two writers

Two places (phone, web, a second tab) may write in the same chat at the same time.

1. **Never twice.** A place gives each message an id before it sends it: `commandId` for the computer, `clientId` for a run. The same words sent
   again after a lost answer keep that id, and the server answers with the message it already has (`duplicate: true`). Changed words are another
   message and get another id. In a run an id that was used for other words answers `409 chat_client_id_used`.
2. **Never lost.** The words leave the field only when it is known that they arrived: by the answer, or because the chat shows them. No answer:
   they stay, with a note. A refusal: they stay or come back, with its reason, but never over something that is being written.
3. **One order for all.** The time of the server decides the order, not the clock of a place.
4. **The computer answers one message at a time.** While it answers anybody, every place waits and may stop it. Two messages that meet: the
   computer takes the first and refuses the other (`refused_busy`); the second writer gets the words back.
5. **An edit never overwrites unseen words.** An edit in a run names the revision it was made from. Another one was faster: `409 chat_conflict`,
   the page shows the other words, and the own ones stay in the field until the person saves again.

## Limits

- The web reads the chat of the computer from the relay: the latest events, and at most 250 written messages for one hour after the newest. The
  page says that it shows the latest part. The whole chat is on the computer.
- Writing to the computer also needs `RELAY_COMMAND_RECEIPTS=true`. Without receipts a place could not tell a refused message from a taken one,
  so the page only reads.
- Sealed chats are readable only on the phone that holds the key. The web names that there are some, and shows nothing of them.
- Approvals asked inside a chat are answered on the phone or the computer, as before.
- A place that sends no id (an older app) works as before; only for its messages rule 1 does not hold.

# n8n pause / resume signed on the phone (OTO-02)

A waiting `EXTERNAL_CONTROL` approval (n8n, `PAUSE` or `RESUME`) can be answered with the key of the paired phone.
There is no flag of its own: it is closed (404) unless `EXACT_ACTION_APPROVAL`, `PAIRING_PASSWORD_SESSIONS`,
`PAIRED_APPROVAL_OUTBOX` and `PAIRED_PHONE_DECISIONS` are on. All are off by default.

1. `POST /approvals/:id/paired/control`, header `X-Braavo-Pairing-Handle`, body `{}` -> `{ "approvalId": "p16_..." }`.
   Every refusal is the same 404: not this user's open control, lapsed, connection changed, no live computer, no single
   enrolled key. Asked again while the first grant waits, the same id comes back. Nothing is decided and no push is sent.
2. The phone reads the review (`/paired/review`), whose input is exactly `phoneControlInput`, and signs it
   (`/paired/decide`). The Telegram gate reaches the same code.
3. With `APPROVALS_WAIT` and `RUN_BUDGET_SOURCE` a yes without budget for the run is a 409 before anything is recorded
   (`requireRunBudget`); if the room goes in the moment after, the control is opened again (`reopenControl`).
   The look waits at most 2 s for a row, because the transaction of the signature is open meanwhile; without it the decision goes on.
   When a deletion of the pipeline then still stands against it, PostgreSQL ends one of the two within about a second: a signature that is
   ended wrote nothing and can be given again.
   In the transaction of the signature `apply_external_control_decision` compares every signed field with the stored
   request and decides the control. A control that lapsed, changed or was answered elsewhere rolls the signature back.
4. After the commit the run goes on and the order is sent once (`control-dispatch.ts`), as after any other decision.
   The phone is answered after at most 5 s; a slow n8n ends in the background.

One control has at most one waiting grant. It ends when the control is answered the ordinary way.

Limits:
- `RETRY`, `STOP` and Make are not carried; they are answered on the card.
- If the process dies between 3 and 4, an approved run is continued by the approval sweeper, but the order is not sent:
  the agent asks again. A rejected run then keeps waiting until it is stopped.

# Session holds (KOD-10, KOD-11)

A client session that works on the customer's own provider key (`braavo code`,
and the goals, tasks, routines and chats of the local daemon) asks the server
for room before each paid call. Without this, two devices each see the same free
room and pass a budget together.

Off unless `PROVIDER_SPEND_CAP=true` (every path answers 404). The client has its
own switch. Storage: `spend_session_holds`, kind `code` (schema batch 5).

## Reserve

`POST /api/v1/spend/session-holds`

```json
{ "version": "session-hold.v1", "callId": "…", "sessionId": "…", "companyId": "…",
  "provider": "DEEPSEEK", "model": "deepseek-flash",
  "inputBytes": 5120, "messageCount": 2, "maxOutputTokens": 2048 }
```

Sizes only: no prompt, no amount. The server prices the worst case from its own
table (`route-policy.ts`, `worstCaseMicros`).

| answer | meaning |
|---|---|
| 201 `reserved`, `maximumMicros` | send the call |
| 200 `not-required` | no budget applies, or a model on the customer's own machine: nothing was stored |
| 200 `refused`, `reason` | do not send |
| 409 `conflict` | this call id was already used |
| 404 `unknown-scope` | the company is not active or not the caller's |

Reasons: `budget` (no room), `unpriced` (no list price, a custom endpoint, or a
"cloud" model behind Ollama or LM Studio), `unknown-cost` (a reported call of
unknown cost is not settled yet), `company-needed` (no company named while a
company has a budget), `budget-unreadable`, `halted` (the tenant's spending is
stopped; without any budget the answer stays `not-required`), `open-limit` (50
open holds of one person), `quota` (10,000 a day, of those 2,000 per MEMBER).

ADMIN and above may name any company of the tenant; a MEMBER only one they
belong to; other roles get 403. The same request again answers `reserved` and
stays one hold.

One MEMBER call holds at most 8,000,000 bytes and 2,000,000 output tokens, and
settles at most 2,000,000 tokens per direction, as in a usage report, and at most
ten times its reservation; above that the answer is 400. Within these bounds a member's calls count in full. A hold
cannot be edited: an administrator gives room back by raising the budget.

## Close

`POST …/session-holds/:callId/settle` with `{ hold, inputTokens, outputTokens }`,
or `…/cancel` with `{ hold }`. `hold` is the reserve request again: the stored
fingerprint covers tenant, person, session, company, provider, model and sizes.
Only the person who reserved can close; for anybody else the hold does not exist.

- `settle` may add `cacheWriteTokens` and `cacheReadTokens`, parts of
  `inputTokens` (`spend-policy.md`); without them the input price counts.
- The audit row of the close (`session.hold.settle`) keeps `inputTokens`,
  `outputTokens` and the parts the client named, so that the amount can be
  explained later; a part nobody named is absent, not zero. The server's own
  calls (below) keep the same, also when they close at the maximum after a
  counted answer: the action (`session.hold.settled-worst-case`) then says that
  the amount is the maximum, or, when `answeredModel` is named, that model's
  price of the counts. A close
  that says the whole prompt was read from the cache is marked (`unusual-cache`
  in `spend-policy.md`).
- Settled at the server's price of the used tokens. A cost above the reservation
  is recorded in full with the audit row `budget.session.overrun`. It never
  halts the tenant.
- Cancel only when the call surely was not charged.
- Repeating the same close answers the same. Another close is a `conflict`.
- A hold open for 24 hours is settled at its worst case by the hourly sweep
  (`lib/hold-settlement.ts`), never cancelled. A close after that is a `conflict`.

## One call counts once

A client that also sends usage reports uses the same call id for both. Storing
the report closes the hold in the same transaction, and from then on the report
alone carries the cost. When the hold was already closed with an amount, that
amount is taken off again (`session.hold.superseded`). A report that names
another person, company, model or route than the hold is a `conflict`; a hold
without a company fits a report of any company.

A report without token counts (a cut call) that has a hold counts as the held
amount in every budget, by a `usage.report.bound` row. For readers of the report
its cost stays unknown, and an administrator can still state the real cost
(`usage.report.settle`), which then counts instead. Without a hold such a report
stops budgeted calls until an administrator does.

## The server's own calls without a run (MAL-01)

Research, compare and chat (`/research/*`) run on the customer's key without a
pipeline run. With `PROVIDER_SPEND_CAP=true` every such call takes a hold of kind
`research`, `compare` or `cascade` before it is sent (`lib/session-call-hold.ts`).
Before this, any budget in the tenant refused all of them.

- The hold is taken also while no budget is set, so a budget set later in the
  month sees what was spent. A model without a list price is refused under a
  budget; without one it is sent and written down as `session.call.cost-unknown`.
- It closes at the price of the reported tokens. It closes at its maximum when
  these cannot be trusted: no, partial or zero usage, another model answered (at
  that model's price when it is higher; at the maximum when the catalog does not
  list it, a dated id of another vendor than Anthropic included), Gemini (thinking tokens are not reported), or
  a failure that may have been charged. Only a proven no-charge cancels it. Which
  model answered is known only while `RUN_COST_ATTRIBUTION=true`, as for runs.
- Refusals: `tenant` and `company` (budget reached) answer 402 `SPEND_STOPPED`
  with the scope. A chat that names no company while a company has a budget
  answers 409 `SPEND_COMPANY_NEEDED`. Others: `halted`, `company-inactive`,
  `price-unknown`, `unknown-cost`, `budget-unreadable` (chat: 409) and
  `unavailable` (chat: 503), with the codes in `research.router.ts`. A company
  the person may not use is 404 `SPEND_COMPANY_UNKNOWN`.
- A chat whose second model is refused returns the first answer, which is paid
  for, with `stoppedReason: "budget-cap"`.
- Every refusal is a `session.call.refused` activity row (reason, scope, model),
  at most 200 per person in 24 hours.
- `run-budget`: a run step started the work and that run has its own task,
  project or agent budget. Those are measured per run and cannot see this call.
- The chat ledger (`conversation_calls`) and the hold of a call share the call id
  and must agree, or the conversation total stays unknown.
- These holds do not use up the limits of a client (open holds, daily quota), and
  a client's usage report can never replace one (`conflict`).
- Other calls without a run (evaluations, the builder) name no session and stay
  refused while a budget is set.

## Who counts it

`clientUsage` (`lib/usage-report-store.ts`) adds open holds at their worst case
and this month's settled ones to the tenant and the company. Every admission
that reads it (pipeline steps, run budgets, goal review) sees them.

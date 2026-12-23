# Scope limits and budget alert delivery (AJS-03, BRA-233)

Builds on #685 (scoped monthly authority, committed threshold alerts) and
MAL-01 #741 (founder spending policy, `Pipeline.config.monthlyBudgetUsd`).
AJS-03 b consumes schema batch #777 (`agents.monthly_budget_usd`,
`budget_alert_deliveries`). Synthetic tests only. No live call, no spend.

## Authorized source of the project and agent limits (`scope-limits.ts`)

- **Project (pipeline) budget** is stored in `Pipeline.config.monthlyBudgetUsd`.
  Other writers can copy or merge that JSON (template install, importers,
  webhook install), so the stored value alone does not prove who set it.
- **Setter**: `PATCH /api/v1/pipelines/:id/budget`, permission `billing:budget`
  (ADMIN+, same bar as the company and tenant budgets), caller must be a member
  of the pipeline's company. Value validated like the company budget (0 to
  1,000,000, cents; 0 = paid calls OFF for this project; null clears). Value and
  a `pipeline.budget.update` activity row (actor = user) are written in one
  transaction.
- **Reader**: `authorizedScopeLimits(tx, { tenantId, projectId })` returns the
  project limit only when the stored value equals the latest non-system
  `pipeline.budget.update` record. Stored without a record, stored different
  from the record, record without the stored value, or malformed: `null`, and
  the spend store refuses the reservation (fail closed). The spend store uses
  it at admission (`snapshot`) and for late overrun thresholds; a limit the
  provider authority supplies can only narrow it.
- **Agent budget** is stored in `agents.monthly_budget_usd` (NUMERIC(12,2),
  NULL = not set, 0 = paid calls OFF for this agent).
- **Agent setter**: `PATCH /api/v1/agents/:id/budget`
  (`agent-budget-router.ts`), same rules as the project setter: permission
  `billing:budget`, member of the agent's company, value validated like the
  company budget, column and an `agent.budget.update` activity row (actor =
  user) in one transaction, optimistic retry on `updatedAt`, 409 after three
  lost races.
- **Agent reader**: `authorizedAgentLimit(tx, { tenantId, agentId })` returns
  micro-USD, `null` (not set) or `false` (agent not in this tenant, or the
  column differs from the latest non-system record: fail closed).
  `authorizedScopeLimits` now takes `agentId` and returns `null` when either
  the project or the agent source is unauthorized. MAL-01 reads the agent
  limit only through this function, never the column.
- **Compare-and-set (both setters, optional)**: a request may name the limit
  the caller saw in `expectedMonthlyBudgetUsd` (number, or null = no limit). It
  is compared on the row whose `updatedAt` guards the write; if the stored limit
  differs, or does not parse, nothing is written and the answer is 409 with code
  `BUDGET_CHANGED` and `{ monthlyBudgetUsd, limitReadable }`, the same body as
  the company limit. Without the field nothing is compared, as before. The
  other 409 (three lost races) carries no such code.
- **Desktop**: the Approvals settings page sets and removes both limits (build
  flag, OFF) and names the limit it showed. A stored limit that cannot be read
  cannot be named: the desktop loads it again right before it replaces it.

## Threshold alerts: send vs delivery (`alert-delivery.ts`)

- **Send** (unchanged, #685): the spend store writes `budget.<scope>.warn`,
  `budget.<scope>.exhausted` and `budget.overrun` activity rows inside the
  winning reservation or settlement transaction. A rolled-back reservation
  publishes nothing; the row is the alert and is never edited.
- **Delivery** (new): `initBudgetAlertDelivery()` runs only with
  `BUDGET_ALERT_DELIVERY=true` (default OFF). Every 60 s, per tenant, it reads
  committed alerts from the last 7 days, newest first, and hands each to every
  current recipient: tenant role OWNER or ADMIN and member of the alert's
  company, with risk alerts on (no preference row = on), at most 200 per
  company. Only the first crossing of a threshold per scope and month (or per
  overrun call) is delivered; a later re-crossing in the same month is counted
  as a duplicate and not pushed. The push says "80%" for a warning and "limit
  reached" for exhaustion or overrun. Each (alert, recipient) has ONE row in
  `budget_alert_deliveries` (primary key tenant, alert, user): `attempts`,
  `outcome` (`sending`, then `accepted`, `retry`, `obsolete` or `abandoned`)
  and `due_at` (end of the `sending` lease or of the retry backoff). The first
  attempt is an insert that skips a duplicate key; later ones are a
  compare-and-set on (attempts, outcome), and an outcome is written only while
  the row is still that attempt in `sending`, so concurrent drains do
  not double-claim. Backoff 60 s doubling to 15 min, at most 5 attempts.
  `accepted` means the push service accepted the ticket, not that a handset
  showed it. The recipient is rechecked right before the request inside the
  push delivery transaction, which then holds `FOR SHARE` locks on the user,
  membership and preference rows: a demotion, a removal from the company or an
  opt-out waits until the request (at most 5 s) is over. The locks are taken
  with `SKIP LOCKED`: while one of the rows is being changed nothing is sent and
  the push does not wait; the alert is tried again later. A membership change
  holds its company row while it waits for the push, so other work that needs
  that row can wait for the same bounded time. The run is not locked, its
  heartbeat must not wait. Left open: a person WITHOUT a preference row has
  nothing to lock, so a first opt-out made during the request can still receive
  that one push. A recipient without a current device gets `retry` until
  `abandoned` (5 attempts). Turning the flag on delivers the last 7 days once.

## Existing data and side effects

- A pipeline whose config already held `monthlyBudgetUsd` before this change
  (no API wrote it before; only a direct database edit could) refuses governed
  calls until an admin sets the budget once through the setter.
- A config writer that overwrites the whole JSON while an admin changes the
  budget (webhook template install reads and rewrites config) can leave value
  and record apart: governed calls then refuse until the admin sets it again.
- The setter bumps `Pipeline.updatedAt` like every pipeline write, so a run
  started before a budget change shows its step graph as "unavailable".
- `BUDGET_ALERT_DELIVERY` is declared in `config/env.ts` (`true`, `false` or
  empty; anything else stops the start) and in `.env.example` (`false`).

## Remaining (not done here)

1. The phone's raise-limit or terminate approval on a stop (MAL-04).
2. Real user readback (U): a real phone receiving a real alert.
3. Web and phone UI for the project and agent budget setters.
4. The lists of projects and agents show the STORED limit. When it differs from
   its latest record (a copied config), paid calls are refused, but no read says
   so; saving a limit repairs it. A client needs a field for this state.

Pre-existing `budget.alert.delivery` activity rows (only written while
`BUDGET_ALERT_DELIVERY` was on; it has never been on in production) are no
longer read: turning the flag on starts the new ledger from empty.

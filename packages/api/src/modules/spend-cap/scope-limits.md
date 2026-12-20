# Scope limits and budget alert delivery (AJS-03, BRA-233)

Builds on #685 (scoped monthly authority, committed threshold alerts) and
MAL-01 #741 (founder spending policy, `Pipeline.config.monthlyBudgetUsd`).
Synthetic tests only. No live call, no spend, no schema change.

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
- **Agent budget**: no storage on main, so the agent limit is always "not set".
  Needs a schema field (request filed with coordination). Until then the agent
  scope has no customer limit.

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
  reached" for exhaustion or overrun. Each attempt is a `budget.alert.delivery`
  activity row (`sending`, then `accepted`, `retry`, `obsolete` or
  `abandoned`), claimed under SERIALIZABLE isolation so concurrent drains do
  not double-claim. Backoff 60 s doubling to 15 min, at most 5 attempts.
  `accepted` means the push service accepted the ticket, not that a handset
  showed it. The recipient is rechecked right before the request inside the
  push delivery transaction (no row lock on the user, membership or
  preference: a demotion committing during the 5 s request can still receive
  that one push). A recipient without a current device gets `retry` until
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
- `BUDGET_ALERT_DELIVERY` is read from `process.env` like `JOB_ALERTS_ENABLED`
  and is not in `config/env.ts` or `.env.example` yet.

## Remaining (not done here)

1. Agent budget storage and its setter (shared schema).
2. A dedicated delivery table with a unique key (optional; activity rows plus
   SERIALIZABLE claims are used now).
3. The phone's raise-limit or terminate approval on a stop (MAL-04).
4. Real user readback (U): a real phone receiving a real alert.
5. Web and phone UI for the project budget setter.
6. Row locks (`FOR SHARE` on user, membership, preference) during the push, as
   the job alert does; needs raw SQL on the shared allowlist.

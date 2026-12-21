# Phone digest: frequency and cost bound to the shared limit (SOH-09, BRA-530)

Builds on OTO-04 (scheduled ticks, missed slots, one execution retry), MAL-01
(founder spending policy: platform route refused, customer budgets enforced by
holds) and AJS-03 (authorized project limit). No schema change, no new flag,
no provider or push call. Synthetic tests only.

## What a digest is

A SCHEDULED pipeline whose `config.digest` is `true` or
`{ "maxCostUsd": <number> }` (validated like a company budget: 0 to 1,000,000,
cents; 0 = paid calls OFF for the digest). Any other value is malformed and the
tick is skipped (`digest_invalid`): a broken marker never runs unbounded. The
marker only restricts; without it nothing changes.

## Admission (`admitDigest`, called by `processScheduledTick`)

Checked after the slot claim, overlap guard and (with the schedule policy on)
the schedule lock and revision recheck, before the quota claim and run insert.
A skip creates no run, claims no quota and is logged as a tick skip
(`activity_log`, action `pipeline.schedule.skip`, reason below; one row per pipeline and reason per hour).

1. **Frequency.** At most one scheduled digest run per pipeline per 22 h
   (`digest_frequency`). 22 h keeps a daily cron valid across a DST shift (a
   23 h day) and stops any faster cron after its first fire of the day. Counted
   from durable `runs` rows (trigger `scheduled`); manual runs do not count.
2. **Company cap.** At most 3 scheduled digest runs per company per rolling
   24 h across all its digest pipelines (`digest_company_cap`). More than 500
   company pipelines to scan is treated as unreadable.
3. **Shared limit.** For each customer monthly limit that applies (tenant
   `monthlyBudgetUsd`, company `config.monthlyBudgetUsd`, project budget only
   from its authorized setter): used = max(settled holds this UTC month + open
   holds' worst case, recorded run cost this month). Any limit with no room
   left, including a limit of 0, skips (`digest_budget_exhausted`). A malformed
   limit, an unaudited project budget or unreadable cost skips
   (`digest_budget_unreadable`).
4. **Run budget.** The admitted run gets `budgetUsd` = the smallest of the
   digest ceiling and every remaining room (narrowed to the column's
   9999.999999 maximum, never widened). MAL-01's holds then refuse any model
   call past it, so one digest cannot spend into the shared limit beyond what
   was left when it started. With no limit and no ceiling the run has no task
   budget, as before (customer key or local model; the platform route stays
   refused by MAL-01 whatever this returns).

The read runs in its own transaction bound to the pipeline's tenant: the tick
worker is system-scoped and the `spend_holds` policy shows rows only to a bound
tenant, so an unbound read would see zero spend and fail open (caught by the
restricted-role PostgreSQL test).

## Known limits (not done here)

1. Without the schedule policy flag there is no schedule lock: two ticks of
   different digest pipelines can both pass the company cap at the same moment
   (the per-pipeline slot claim and overlap guard still hold). With the policy
   on, the per-pipeline check runs under the lock; the company cap is still
   read, not locked.
2. The room is a snapshot at admission. Concurrent non-digest runs of the same
   tenant can still consume it; the spend store's own holds remain the final
   gate for every call.
3. No write-time cron check: a too-frequent digest schedule is accepted and
   then skipped at fire time (node-cron cannot enumerate fires).
4. The skip is not pushed to the phone; budget threshold alerts (AJS-03) still
   are. Phone UI to mark a pipeline as a digest and set its ceiling is not built.
5. Real readback on a phone (H/U) and live provider spend are not tested.

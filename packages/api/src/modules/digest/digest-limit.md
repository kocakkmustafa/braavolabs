# Phone digest: frequency and cost bound to the shared limit (SOH-09, BRA-530)

Builds on OTO-04 (scheduled ticks, missed slots, one execution retry), MAL-01
(founder spending policy: platform route refused, customer budgets enforced by
holds) and AJS-03 (authorized project limit). No schema change, no new flag,
no provider or push call. Synthetic tests only.

## What a digest is

A SCHEDULED pipeline whose `config.digest` is `true`, `{}` or
`{ "maxCostUsd": <number | null> }` (the ceiling validated like a company
budget: 0 to 1,000,000, cents). Any other value, or any other key, is
malformed and the tick is skipped (`digest_invalid`): a broken marker never
runs unbounded. The marker only restricts; without it nothing changes.

## Admission (`admitDigest`, called by `processScheduledTick`)

Checked after the slot claim and the unlocked overlap guards, before the
schedule lock (when the schedule policy is on), the failure guard, the quota
claim and the run insert. It reads in its own transaction bound to the
pipeline's tenant: the tick worker is system-scoped and the `spend_holds`
policy shows rows only to a bound tenant, so an unbound read would see zero
spend and fail open (caught by the restricted-role PostgreSQL test). No second
connection is opened while the schedule lock is held. A skip creates no run,
claims no quota and is logged as a tick skip (`activity_log`, action
`pipeline.schedule.skip`, reason below; one row per pipeline and reason per hour).

1. **Frequency.** At most one scheduled digest run per pipeline per 22 h
   (`digest_frequency`). 22 h keeps a daily cron valid across a DST shift (a
   23 h day) and stops any faster cron after its first fire of the day. Counted
   from durable `runs` rows (trigger `scheduled`, filtered through the
   pipeline's company); manual, webhook and rerun runs do not count.
2. **Company cap.** At most 3 scheduled digest runs per company per rolling
   24 h across all its digest pipelines (`digest_company_cap`). More than 500
   company pipelines to scan is treated as unreadable.
3. **Shared limit.** For each customer monthly limit that applies (tenant
   `monthlyBudgetUsd`, company `config.monthlyBudgetUsd`, project budget only
   from its authorized setter): used = max(settled holds this UTC month,
   recorded run cost, recorded step cost of runs created this month) + every
   open hold's worst case. Any limit with no room left, including a limit of 0,
   skips (`digest_budget_exhausted`). This skips a local-model-only digest too:
   a job budget of 0 would stop it at its first step anyway (job budget "0 is
   already used up"). A malformed limit, an unaudited project budget or
   unreadable cost skips (`digest_budget_unreadable`). A company `config` that
   is not an object reads as "no company limit", as in the spend store.
4. **Job budget, not run budget.** The admitted run gets
   `jobBudget = { maxUsd }`, the smallest of the digest ceiling and every
   remaining room. A job budget bounds model spend (MAL-01
   `modelAllowanceMicros`, the job scope of the spend store's holds, and the
   governance job-budget stop) and never unlocks paid tools: those need
   `Run.budgetUsd`, which stays unset, so paid tools stay refused for a digest
   exactly as before. With a job budget set, `customerBudgetSet` is true, so an
   unpriced model on the customer's own key is refused (`price-unknown`); local
   models are exempt. With no limit and no ceiling the run has no job budget,
   as before. The platform route stays refused by MAL-01 whatever this returns.

## Known limits (not done here)

1. Hold-level enforcement of the job budget (refusing a call before it is
   sent) needs `PROVIDER_SPEND_CAP=true`. With it off, the job budget is a
   post-step governance stop on the sequential executor; hierarchical loops
   keep their own per-loop default (see spend-policy.md).
2. The room is a snapshot at admission. Concurrent runs of the same tenant can
   still consume it; the spend store's holds remain the final gate per call.
3. The frequency and company-cap reads are not locked. Two ticks of one
   pipeline are kept apart by the slot claim and the overlap guards (the
   locked one included when the schedule policy is on); without the policy and
   with several workers, two different slots of one pipeline processed at the
   same instant could both pass. Two digest pipelines of one company can both
   pass the company cap at the same instant.
4. A run delayed in the queue past the next day's slot minus 22 h makes that
   slot skip (`digest_frequency`); the next day fires normally.
5. No write-time cron check: a too-frequent digest schedule is accepted and
   then skipped at fire time (node-cron cannot enumerate fires).
6. The derived job budget of an admitted digest is not written to
   `activity_log` (it is on the run row); skips are.
7. The skip is not pushed to the phone; budget threshold alerts (AJS-03) still
   are. Phone UI to mark a pipeline as a digest and set its ceiling is not
   built. Manual, webhook and rerun runs of a digest pipeline do not get the
   digest ceiling (the shared limits still apply through the spend store).
8. Real readback on a phone (H/U) and live provider spend are not tested.

# Phone digest: frequency and cost bound to the shared limit (SOH-09, BRA-530)

Builds on OTO-04 (scheduled ticks, missed slots, one execution retry), MAL-01
(founder spending policy: platform route refused, customer budgets enforced by
holds) and AJS-03 (authorized project limit). No schema change, no new flag,
no provider call. Synthetic tests only. SOH-09 b added the locked decision, the
write-time schedule check, the ceiling on every run, the skip notice and the
digest setter.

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
connection is opened while the schedule lock is held.

**Decided twice (SOH-09 b).** The first read is only an early exit. The
deciding one runs inside the transaction that inserts the run, after
`lockCompanyDigests` (`digest-lock.ts`): every digest admission of a company
first locks the company's lowest digest pipeline id, then its own pipeline, so
parallel ticks of one pipeline or of one company are counted one after the
other. READ COMMITTED, so the second reader sees the first one's run. If the
set of digests changed while waiting, the tick is skipped, not retried. This
holds with the schedule policy off too. A digest that finds another live run, an
edit or a pause under the lock is logged as `admission_lost`, without a notice. A skip creates no run,
claims no quota and is logged as a tick skip (`activity_log`, action
`pipeline.schedule.skip`, reason below; one row per pipeline and reason per hour).

1. **Frequency.** At most one scheduled digest run per pipeline per 22 h
   (`digest_frequency`). 22 h keeps a daily cron valid across a DST shift (a
   23 h day) and stops any faster cron after its first fire of the day. Counted
   from durable `runs` rows (trigger `scheduled`, filtered through the
   pipeline's company); manual, webhook and rerun runs do not count.
2. **Company cap.** At most 3 digest pipelines per company run in one day
   (`digest_company_cap`): a tick is skipped when 3 OTHER digest pipelines had a
   scheduled run in the last 25 h, the longest local day. Pipelines are counted,
   not runs, and the ticking one is left to rule 1, so three daily digests keep
   their slots every day, also when a tick comes a few milliseconds earlier than
   yesterday's run or the day has 23 h (SOH-09 c; a run count over 24 h skipped
   them on day 2). A fourth is refused as long as the other three run. A pipeline
   whose digest is turned off no longer counts. More than 500 company pipelines
   to scan is treated as unreadable.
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

## Every run of a digest (`digest-run-budget.ts`)

`bindDigestCeiling` runs in `processRun` before the first step, and in
`POST /run-steps/:id/rerun`, which does not pass the runner. The run's
`jobBudget` becomes the smaller of its own and the digest ceiling; it is only
ever lowered. A malformed digest marker, or a malformed job budget under a
ceiling, fails the run unrun (409 on a rerun). In the runner and the setter, a HIERARCHICAL digest with a ceiling is refused while `PROVIDER_SPEND_CAP` is
off (`digest_ceiling_unenforced`): its manager and worker loops read the job
budget only through the spend cap, and each could spend its own default. This
covers local-only models too. The tick skips it
(`digest_invalid`, cause `ceiling_unenforced`). The retry gate applies the same
refusals and the same bounded budget, so a refused or spent digest does not use
up an attempt. Manual, webhook, retry and rerun runs therefore keep the same
ceiling as scheduled ones. They still do not count for frequency or the company
cap. As with any job budget, an unpriced model on the customer's own key is
refused once a ceiling is set.

## Schedule check at write time (`digest-schedule.ts`)

`assertDigestSchedule` refuses (400 `digest_schedule_too_frequent`) a digest
whose cron does not resolve to exactly one time of day, or never fires. Days,
months and weekdays are free. Two times a day are refused even 22 h apart
(`0 0,23 * * *`): the next day's first fire follows an hour later. Called by
the setter and by `PATCH /pipelines/:id` when it changes trigger or schedule.

## Setter (`digest-router.ts`)

`PATCH /pipelines/:id/digest { enabled, maxCostUsd? }`: ADMIN or higher
(`billing:budget`), a member of the pipeline's company, a SCHEDULED pipeline
that is not a playbook, a schedule that passes the check. An omitted
`maxCostUsd` keeps the stored ceiling; `null` removes it, and so does turning the
digest off (the whole marker goes). Turning a digest off takes only the pipeline's own lock, so it works in a company with too many
pipelines to read. Turning it on takes the same locks as an admission; writes `activity_log` `pipeline.digest.update`.

## Skip notice (`digest-skip-notice.ts`)

A skipped digest sends one push per pipeline per 22 h (Redis `SET NX`) to the
members of its company (at most 200), in their language, naming the kind of
reason and no amounts. Redis unreachable or slow means no notice, possibly for
the whole 22 h; the logged skip stays the record.
A notice never blocks or fails the tick.

## Known limits (not done here)

1. Hold-level enforcement of the job budget (refusing a call before it is
   sent) needs `PROVIDER_SPEND_CAP=true`. With it off, the job budget is a
   post-step governance stop on the sequential executor; hierarchical loops
   keep their own per-loop default (see spend-policy.md).
2. The room is a snapshot at admission. Concurrent runs of the same tenant can
   still consume it. The spend store's holds are the final gate per call only
   while `PROVIDER_SPEND_CAP` is on; with it off nothing checks the room again
   before a call.
3. A run delayed in the queue past the next day's slot minus 22 h makes that
   slot skip (`digest_frequency`); the next day fires normally.
4. `PATCH /pipelines/:id` checks the schedule against an unlocked read. A
   digest marked in the same instant can keep a faster cron; its extra fires
   are skipped by admission.
5. The derived job budget of an admitted digest is not written to
   `activity_log` (it is on the run row); skips are.
6. The phone UI for the setter is not built.
7. Two step reruns of one run at the same instant read the same spent amount and
   can each use the whole remaining ceiling (`POST /run-steps/:id/rerun` has no
   run lock). The spend store's holds bound this when `PROVIDER_SPEND_CAP` is on.
8. A webhook template install (`webhook/router.ts`) writes the whole pipeline
   config back from an unlocked read and can undo a concurrent setter call.
9. Under a tenant, company or project limit but no digest ceiling, a
   HIERARCHICAL digest still runs with the spend cap off, as before (limit 1).
10. Real readback on a phone (H/U) and live provider spend are not tested.

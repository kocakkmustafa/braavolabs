# Spend stop on the wire and limit compare-and-set (MAL-04 p, BRA-234)

Server side of the phone raise/stop flow (mobile #235, `docs/limit-decision.md` in the mobile repo). No schema, no new flag. Customer limit enforcement itself stays behind `PROVIDER_SPEND_CAP` (OFF, spend-policy.md): with the flag off no customer limit refuses a call, so `SPEND_STOPPED` is not produced in production yet.

## 1. Structured spend-stopped code
A spend stop is a provider call refused because a customer limit is reached: `SpendBlocked` whose reason is one of the reservation scopes `tenant | company | project | agent | run | job` (`reservation.ts` deny reason). Every other refusal (platform key off, unknown price, unbounded, loop, stopped, unavailable, forbidden, conflict ...) is not a spend stop: raising a limit would not let that call through, so no raise is offered.

- **HTTP** (any route where the refusal reaches the error handler): `402 { error: "Spend limit reached", code: "SPEND_STOPPED", details: { scope } }`. Other `SpendBlocked` reasons keep their old handling. Detection is an `Error` with a scope `reason` and exactly the SpendBlocked message (duck-typed, so the error handler imports no DB code; `SpendBlocked` itself is unchanged).
- **Run detail** `GET /api/v1/runs/:id` (additive): `spendStop: { code: "SPEND_STOPPED", scope, raiseCompanyId } | null`. The run's own terminal error decides: the run is `FAILED` and `run.error` is exactly the SpendBlocked limit message, bare (hierarchical runs store the manager's error) or prefixed with `Step failed: ` (sequential and parallel runs). It must also agree with the newest row per `stepIndex` (a retry adds a new row with the same `stepIndex`; newest by `createdAt`, then id): in a step run every newest FAILED row is that same refusal (`run.error` names the first failed member of a parallel group in pipeline order, not the cause in time, so a group with any other failure offers no raise: raising alone would not fix the run); in a hierarchical run the manager row (`stepIndex` 0) is that refusal, failed workers do not count. A refusal the run's error does not name never offers a raise. `raiseCompanyId` is the run's company when the scope is `company` (the limit the phone can raise with `PATCH /companies/:id/budget`), otherwise null (tenant, project, agent, run and job limits have other setters or none on the phone).
- The code only opens a prompt. The raise still needs the separate explicit approval, `billing:budget` (ADMIN+) and the compare-and-set below; Stop stays `POST /runs/:id/stop`.

## 2. Company id on run detail
`GET /api/v1/runs/:id` also returns top-level `companyId` (the run's pipeline company, same tenant check as before) for a run-level raise entry. It was already reachable as `pipeline.companyId`; the top-level field is the stable contract.

## 3. Compare-and-set on the old limit
`PATCH /api/v1/companies/:id/budget` accepts optional `expectedMonthlyBudgetUsd` (number with the same validation as the limit, or `null` = no limit set). When the field is present the write happens only while the stored limit still equals it (compared in cents), under the same `updatedAt` optimistic lock as the write, re-read on every retry. Otherwise `409 { code: "BUDGET_CHANGED", details: { monthlyBudgetUsd: <current or null> } }` and nothing is written or audited; `limitReadable: false` marks a stored value that does not parse (the phone must not retry with `null`). A stored `null` (accepted by `POST /companies`) means no limit, like a missing key. Any other stored value that does not parse never matches. Without the field the endpoint behaves as before (old clients unchanged).

## Gaps (recorded, nothing invented)
- No current route reaches the 402: the governed callers catch the refusal (a run step fails, a step rerun answers 200 with a FAILED step). The mapping is in place for a future synchronous caller; today the phone reads `spendStop` on run detail.
- A reached run or job budget usually surfaces as `forbidden` or as a plain budget error (job-budget stop, `Job budget exceeded`), not as the `run`/`job` scope, so `spendStop` is null there.
- A parallel step that throws (instead of returning FAILED) is recorded as `Parallel step "<name>" threw: ...`; that form is not matched.
- The run and step error strings are the only durable carrier of the refusal reason (no schema column); only the exact messages match, so a free-text failure never shows a raise.
- A step rerun (`/steps/:id/rerun`) clears the old row's error before it runs; if it then creates no new row (milestone gate, approval wait, lost claim, throw before the row) the run stays FAILED with the spend error but no row agrees, so `spendStop` is null (missed offer, the safe direction).
- A rerun of one step (`/run-steps/:id/rerun`) does not rewrite `run.error`: a run that ended on another error and whose rerun hits a limit shows no `spendStop` (missed offer).
- A retry keeps the old `run.error` while RUNNING; a later FAILED write without an error (handoff decision failure, a governance stop with no reason) could leave the old spend error in place. It names a raise only if the old refusal row is still the newest one that decides (in a hierarchical run only the newest manager row counts, so old worker refusals cannot); no realistic path was found.
- Run-event stream (`STEP_FAILED`) carries the message only, no code; the phone reads run detail.
- Project and agent limits have server setters (`PATCH /pipelines/:id/budget`, `PATCH /agents/:id/budget`) but no compare-and-set and no phone raise.
- Mobile consumption (send `expectedMonthlyBudgetUsd`, open the prompt from `spendStop`) is a mobile follow-up.
- Live: only with `PROVIDER_SPEND_CAP` on (founder decision) and a real customer limit; not verified live.

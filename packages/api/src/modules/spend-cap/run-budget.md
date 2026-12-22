# Run budget source (ENT-06 b and c, BRA-489)

Flag: `RUN_BUDGET_SOURCE` (default OFF). With it off nothing here is read or written: `runs.budget_usd` stays NULL and every paid
tool call is refused with "no budget is defined for this run", on every origin.

## Rule

`admitRunBudget` runs inside the transaction that inserts the run and returns the value for `runs.budget_usd`:

- **Source**: the project (pipeline) monthly limit, or the agents' monthly limits when every agent the steps can reach has one. Both
  are read only through their audited setters (`scope-limits.ts`). No source = no budget = paid calls stay refused.
- **Agents** are matched with the executor's own order. Its agent list has no order, so all matches of the deciding tier count.
- **Narrowing**: tenant and company monthly limits, and the job budget's `maxUsd`. They are never a source on their own.
- **Room** of a limit = limit − money used this UTC month (from the database clock), see "Which month". Per step the larger of its cost
  and its settled holds (they describe the same calls), plus open holds, plus recorded paid tools. A live run counts at least its whole
  budget: the larger of budget and use, never both. Usage the customer's own executors reported (`usage_reports`) is added. Paid tools
  of a run that was deleted this month still count, for every company and project of the tenant, because the record does not say which
  one it was.
- **Refusals** (the transaction rolls back, nothing is written): `409 RUN_BUDGET_UNREADABLE` when a limit, a cost or the spend record
  cannot be read or is cut off, or a run that counts for one of the limits made a model call of unknown price this month; `402 SPEND_STOPPED` with the scope
  when no room is left or the spend store has halted the tenant. The whole run is refused, also one that would use only a free local
  model: a limit of 0 stops every new job of that agent.
- **A malformed spend record** (paid tools of a run that cannot be added up) refuses the limits that run counts for: tenant, company,
  project, and each agent that has a step or a hold in it or that its budget was admitted for. A run without steps, a step without an
  agent, a deleted run and an unreadable admission record leave the agents unknown and refuse all of them. Other agents and projects go on.
- **Same request twice**: a refused request whose idempotency key already has a run gets that run back.
- **Cost anomaly stop**: for a run with a `run.budget` record it fires above 120% of the budget (CLAUDE.md rule 8), also after the
  flag is turned off again. Any other budget keeps the old share, 20%. A failed read of the record is tried once more; if that fails
  too, the 20% share applies and the stop says `budgetRecord: "unreadable"`. A failed read never raises a limit.
- **Concurrency**: admissions of a tenant are serialized on its `spend_fences` row, the lock the spend store takes, and taken before
  the work session row, in the store's order.
- **Record**: a `run.budget` activity row (budget, agents, rooms) in the same transaction.

Hierarchical pipelines get no budget: paid tools do not run in hierarchical loops.

## Which month

| Money | Counts in this month when |
|---|---|
| open hold | always |
| settled hold | it was settled this month |
| paid tool | it was reserved this month; an adjustment lowers only a reservation of the same month, never the month itself |
| step cost | the step was created, started or ended this month, or has not ended |
| run cost beyond all its step costs | the run is live, or its row was last written this month |
| budget of a live run | always, in full |

A run that was only cancelled or edited this month brings nothing in from steps that have an earlier end of their own. When a date is missing the money
counts, it never vanishes:

- A step has one cost and no split. One that reaches into the month (also one that was parked last month and whose run was cancelled
  this month, because it has no end of its own) counts in full, so a part can count in both months.
- A run cost that no step explains has no date, and neither has a step without its own end. Both count in full while the run is live
  and in the month its row was last written: a run cancelled just before midnight still writes the cost of its last turn after it. A
  later edit of such a run brings them in once more.
- A step rerun this month (`POST /runs/steps/:id/rerun`) adds a new row, whose cost counts this month. The old row gets its own state back
  however the rerun ends, so its old cost stays in its own month; only while the rerun works do both count this month.
- A paid tool whose actual cost is reported after the month ended keeps its estimate in the month of the reservation.
- The old row is put back only while it is as the rerun left it: another worker's claim in between stays, and so does the status of a
  rollback in between (the row's error and dates still come back, unless a
  second rerun of the same row began meanwhile and ended last). This does not
  depend on the flag (MAL-11). A rerun from before that change, or whose process died, stays in the rerun's month: the safe side.

## Holds beyond their step's cost

A settled hold can show more than its step row has. Is that excess inside the run cost? Usually, not always:

| How it came about | Inside the run cost | Counted |
|---|---|---|
| the row missed the write, the run took the step's result | yes | once, as part of the run cost |
| the worst-case settlement of a lost answer (`hold-settlement.ts`) | yes, it raises step and run | once; the hold shows no excess |
| the worker lost its claim (`run_step.lost_claim`): its result is thrown away | no | once, on top of the run cost |
| a turn that is just being written, or whose worker died or failed before its last write; a rerun's row that missed a write; a lost claim whose record could not be written | no, and nothing tells it apart | once, unless the run also has cost that no step explains: then up to that one turn is missing |

The last row cannot be told from the first one by any record, and adding it would count the first one twice. A step that lost its claim
and later also missed a write that the run took counts that write twice: the mark is per step, and this is the safe side.

## Where it is called

- `POST /jobs/start` (`jobs/start.ts`). The pipeline is new, so only agent limits can be the source.
- `POST /pipelines/:id/run` (`pipeline/router.ts`). The quota claim moves into the same transaction, so a refusal costs no quota. A
  paired review (`/:id/paired-review`) calls no tool and gets no budget.

## Known gaps

1. Scheduled runs (`runner.ts`) and webhook runs get no budget on purpose: unattended work never unlocks paid tools.
2. Paid tools of a run count in full for each of its agents, and may also be inside the run cost: the safe side for
   admission. The run costs (not the paid tools) of a deleted run count only as far as the spend store has them.
3. A finished run releases its unused budget. If it is rerun or resumed later it keeps its old budget, so the month can go over by
   what was released. Steps edited after admission can bring in an agent whose limit was not checked.
4. A run without `maxUsd` takes the whole room, so a second run is refused until the first one ends. Paused runs hold theirs.
5. An admission reads at most 10,000 runs, 50,000 steps of the month, and 10,000 spend rows per 5,000 runs; above that it refuses.
   The holds are summed by the database without a cap.
6. The flag is not passed to the containers by `ENV/compose.prod.yaml` yet.
7. A model call of unknown price is marked (`model.cost.unknown`) only while `PROVIDER_SPEND_CAP` is on. With it off such a call is
   stored at a fallback price without a mark, and admission takes that price as measured.
8. **The month can go over its limit through runs without a budget.** Scheduled and webhook runs, and runs no limit covers, are not held
   back by the budgets already handed out: with a limit of 50, a job admitted with 50 and a webhook run of the same agent can spend 100
   together. The spend store would have to count live run budgets, or the paid-tool gate would have to read the monthly room again.
9. **Lowering a limit does not reach a run already admitted.** It keeps its budget until it ends; stop the run to stop its spending.
   The same re-read at the paid-tool gate would close this.
10. **A step rerun does not raise the run cost** (`step-cost.ts` lists it too). Its row counts, but it can hide run cost that no step
   explains: run 11 with steps of 1 (10 unexplained), rerun for 3, counts 11 instead of 14.
11. After a failed rerun the old and the new row are both FAILED and both can be rerun. Two requests at once, one per row, run the step
   twice; all of it is counted. Two requests for the same row start one attempt (409 `step_rerun_conflict`), and a row with a later
   completed attempt is refused (409 `step_attempt_superseded`) until that attempt is rolled back.

# Run budget source (ENT-06, BRA-489)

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

**With `APPROVALS_WAIT`** a run that waits for a person may wait without an end, so it keeps no unused budget: it counts with what it
has used. When it goes on (a decision, a resume, a retry; also from a pause, because it may have been paused while it waited)
`admitWaitingRun` takes the tenant's fence in that same transaction and counts the run with its whole budget again. Every limit must
still hold, a room of exactly 0 is enough. Otherwise `409 RUN_BUDGET_NO_ROOM` with the scope (`409 RUN_BUDGET_UNREADABLE` when it
cannot be read): nothing is saved, the card stays open and can be decided again once there is room, or refused. A "no" is
never held back: one to a sandbox escape lets the run go on without this question, and `checkMonth` below then stands before each step
and paid tool of it. The decision holds the card and the run before
it takes the fence, a paid reservation takes the fence before its own run. The two meet only on one and the same run; the database then
ends one of them, and both sides roll back whole.

Hierarchical pipelines get no budget: paid tools do not run in hierarchical loops.

## The limits again while a run goes on

A budget is given once, at the start. The monthly limits are therefore read again (`checkMonth`), for every run, also one without a
budget (webhook, schedule, or not covered by a limit):

- **before a paid tool**, twice: before a card is opened, and in the reservation transaction, which takes the tenant's `spend_fences`
  row first. Two reservations never use the same room;
- **before each step** (`governance/engine.ts`). The run stops with "Monthly spend limit reached" and a `governance.month_limit`
  activity row. That is not the permanent `governance.hard_stop`: once there is room the run can be started again.

It reads the tenant, company and project limits and those of the agents that can still act or already took part, as they are now. So a
lowered limit, a changed plan of steps and a finished run that goes on are all covered. Every run counts with what it has spent, not
with its unused budget: each one asks again before it spends. A limit that is used up, or 0, refuses. Limits or money that cannot be
read refuse. No limit means nothing to check.

With `PROVIDER_SPEND_CAP` on this is skipped: the spend store then checks every model call against the same limits, and paid tools are
refused. With `CAPPED_CONNECTOR_CALLS` too, a priced connector call is checked and counted there as well (`../marketplace/connector-spend.md`).

## Step reruns

`POST /runs/steps/:id/rerun` runs a step outside the runner. Under the flag (`step-rerun.ts`):

- only the newest attempt of a step can be rerun (`409 STEP_ATTEMPT_SUPERSEDED`), so two requests cannot run it twice from two rows;
- the monthly limits must have room (`402 SPEND_STOPPED`, or `409 RUN_BUDGET_UNREADABLE`);
- what the rerun paid is added to the run cost. A rerun that ran nothing, or whose step another worker finished, adds nothing.
  If an ended run was started again (or cancelled) meanwhile, its cost is only raised to the sum of its step rows and the cost that no
  row explained when the person asked, so nothing is counted twice. **Limit:** the new pass writes its own total when it ends. Without
  `RUN_SINGLE_OWNER` that total can miss a turn of the rerun that was priced after the pass began; the step row and the hold keep it.

## Which month

| Money | Counts in this month when |
|---|---|
| open hold | always |
| settled hold | it was settled this month |
| paid tool | it was reserved this month; an adjustment lowers only a reservation of the same month, never the month itself |
| step cost | the step was created, started or ended this month, or has not ended |
| run cost beyond all its step costs | the run is live, or its row was last written this month |
| budget of a live run | always, in full; with `APPROVALS_WAIT` not while it waits for a person |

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
3. **One step can go over a limit.** Between two steps nothing reads the limits for model calls: the turns of the step that is running,
   and of other runs' steps at the same moment, can pass it by what they cost. A hard limit per model call is `PROVIDER_SPEND_CAP`.
4. A run without `maxUsd` takes the whole room, so a second run is refused until the first one ends. Paused runs hold theirs.
5. A read takes at most 10,000 runs, 50,000 steps of the month, and 10,000 spend rows per 5,000 runs; above that it refuses.
   The holds are summed by the database without a cap.
6. The reservation of a paid tool holds the tenant's fence while it reads the month. Another one waits for the lock timeout of the
   reservation and is then refused for the moment; its approval stays valid.
7. A model call of unknown price is marked (`model.cost.unknown`) only while `PROVIDER_SPEND_CAP` is on. With it off such a call is
   stored at a fallback price without a mark, and admission takes that price as measured.
8. The cost of a rerun is added to the run after the step ended. When that write fails it is logged; the step's row still has the cost.
9. **Paid work outside a run does not count**: research started directly (`/research`), media (`/media/generate`) and voice calls have
   their own cost columns, and neither this nor the spend store reads them for a limit.
10. The last turn of a worker that lost its claim is counted through its hold. Without `PROVIDER_SPEND_CAP` there are no holds: that one
   turn is then only in the `run_step.lost_claim` record and counts nowhere.
11. With the flag off, after a failed rerun the old and the new row are both FAILED and both can be rerun. Two requests at once, one per row, run the step
   twice; all of it is counted. Two requests for the same row start one attempt (409 `step_rerun_conflict`), and a row with a later
   completed attempt is refused (409 `step_attempt_superseded`) until that attempt is rolled back.

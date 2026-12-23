# Advice on a waiting card (ONY-07, BRA-503)

Flag: `PENDING_ADVISORY_READ` (default OFF: the route answers 404 and nothing is read).

`GET /api/v1/approvals/:id/advice` · who may decide (`approval:decide`) and is a member of the run's company · `private, no-store`.
It tells a person what the server knows about a waiting card before they decide. It is information: `authority` is always `"none"`,
nothing in it is accepted by `/decide`, deciding works without it, and the replay checks everything again.

## Answer (`pending-advisory.v1`)

| Field | Meaning |
|---|---|
| `restriction` | `require-approval`, or `deny` when at least one check refuses now |
| `refusedBy` | the checks that refuse the call now; empty = none of the checks that were read |
| `budget` | the run's budget: state, limit, what is left, the estimate (micro-USD as text); `not_paid` for a card that costs nothing |
| `agent` | `limit_unset`, `limit_set` or `paid_off` (a monthly limit of 0) |
| `agentMonth` | what the asking agent spent or holds this UTC month, and its limit; `null` for a card that costs nothing |
| `unchecked` | checks of the replay this read does not make: `agent_tool_list`; `run_stops` (a stop of the run, workspace or step, a feature switch, a price that changed since the card was opened); and `connector_limits` for a connector's tool |
| `advisory` | the flags of the shared reviewer core. The route passes no reviewer model, so a read costs nothing |

`refusedBy`: `policy` (a rule, or a connector's card while exact approval is off), `paid_calls_off` (exact approval off, provider spend cap on, or the tool is gone), `agent_paid_off`,
`run_budget`, `call_cap` (the number of paid calls in one run), `step_allowance` (the step's share of the run's budget), `agent_month`, `monthly_limit` (only while the
monthly limits are read, `RUN_BUDGET_SOURCE`), `task_effect` (only with `RUN_TASK_EFFECTS`: the same action was already requested in this run),
`plan` (plan, store test purchase, or unreadable), `provider_key` (missing or unreadable), `rate_limit`.

- What cannot be read counts as refused; `agentMonth.state` is `unknown` when the limit is not backed by its audited setter.
- `agent_month` and `agent_paid_off` are stricter than the executor while `RUN_BUDGET_SOURCE` is off: then nothing stops an agent at its limit,
  but the advice still says "refuses". Turn `PENDING_ADVISORY_READ` on only together with or after `RUN_BUDGET_SOURCE`.
- The whole binding is read twice. If anything moved in between, or the card is decided, expired, used or not the caller's to see: 404
  (409 when the policy changed at that moment). A client then shows no advice; it never blocks the decision.

## One card per step

A paid card belongs to the step that asked (`metadata.paidAgentStep`), so the agent named here is the one that asked. Two parallel
steps with the same tool and input get a card each, and each approval pays for one call. A retry of a step (new row, same step index)
finds its earlier card. Under run authority (a pinned connector) the card is bound to the exact step row: a retry of such a step asks again, and a
parallel step that asks once the run already waits is refused, because a connector's authority is only valid while the run is running.
It never gets the other step's card.

- With `RUN_TASK_EFFECTS` on, the second identical paid action of a run is refused once the first one was requested, also for a parallel
  step. The advice says `task_effect` from that moment; it cannot say so before the last card of the
  run is decided, because until then neither call was made. Approving both twins then makes one call and pays once.
- The run goes on after the last decision. An approval can be used for a limited time after its own decision (`exact-action.ts`), so when the
  second card is decided much later, the first call ends as not run. Nothing is paid.

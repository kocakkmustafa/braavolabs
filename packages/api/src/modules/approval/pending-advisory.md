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
| `unchecked` | checks of the replay this read does not make: `agent_tool_list`, and `connector_limits` for a connector's tool |
| `advisory` | the flags of the shared reviewer core. The route passes no reviewer model, so a read costs nothing |

`refusedBy`: `policy`, `paid_calls_off` (exact approval off, provider spend cap on, or the tool is gone), `agent_paid_off`,
`run_budget`, `call_cap`, `step_allowance` (the step's share of the run's budget), `agent_month`, `monthly_limit` (only while the
monthly limits are read, `RUN_BUDGET_SOURCE`), `task_effect` (only with `RUN_TASK_EFFECTS`: the same action was already requested in this run),
`plan`, `provider_key`, `rate_limit`.

- What cannot be read counts as refused; `agentMonth.state` is `unknown` when the limit is not backed by its audited setter.
- `agent_month` is stricter than the executor while `RUN_BUDGET_SOURCE` is off: then nothing stops an agent at its limit, the advice says so.
- The whole binding is read twice. If anything moved in between, or the card is decided, expired, used or not the caller's to see: 404
  (409 when the policy changed at that moment). A client then shows no advice; it never blocks the decision.

## One card per step

A paid card belongs to the step that asked (`metadata.paidAgentStep`), so the agent named here is the one that asked. Two parallel
steps with the same tool and input get a card each, and each approval pays for one call. A retry of a step (new row, same step index)
finds its earlier card. With `RUN_TASK_EFFECTS` on, the second identical paid action of a run is refused after the first one ran, also
for a parallel step: the advice then says `task_effect`.

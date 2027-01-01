# Who may put which model on an agent (MAL-08)

Switch: `AGENT_MODEL_AUTHORITY` (OFF). While it is off every route answers exactly as before: any member of the tenant may write any model id, `access.mode` is `null`, and the options route is 404.

## The rule
A write that puts a NEW model on an agent passes only when all of this holds, in this order:

1. **Role**: `agent:model` in `lib/rbac.ts` (ADMIN and up, the bar of the limits and the provider settings). Otherwise `403 MODEL_CHANGE_FORBIDDEN`.
2. **Provider**: the tenant has its own provider and that provider serves the id. Agents run on the head of the tenant's chain; an id of another provider would silently be replaced at run time, so it is not accepted. Platform keys are never a route.
3. **Team policy**: `TEAM_MODEL_POLICIES`, read the way the dispatch reads it. An unreadable policy, or a tenant with a policy but no rule for the company, allows nothing.
4. **Price**: only while `PROVIDER_SPEND_CAP` is on and the customer has set a budget, since a call of an unpriced model would be refused then.
5. **Company limit**: a reached limit, or a limit of 0 (paid calls off), answers `402 SPEND_STOPPED` with `details.scope = "company"` and `raiseCompanyId`, the same answer as a refused call, so a client can offer raise-or-end. A stored limit that cannot be read is not "no limit". Local models have no limit.

What counts against the limit: while `PROVIDER_SPEND_CAP` is on, the same month each call is measured against, for this company: the cost of its runs, its chat, research and comparisons, calls still open at the most they can cost, and what apps with the customer's own key reported. A reported call of unknown cost that nobody has settled leaves the month unknown; under a limit every paid call is refused then, so the reason is `budget-unreadable` and `budget.spentUsd` is null. While the cap is off only runs are on record and count alone. `budget` in the options answer carries this sum; the company summary goes on showing the cost of the runs.

2 to 4 and the unreadable limit answer `422 MODEL_NOT_AVAILABLE` with `details.reason` (`no-provider`, `not-served`, `policy`, `no-price`, `budget-unreadable`, `effort`). A refusal writes nothing: no version, no change, no audit row. An accepted change names the old and the new model, level, mode and mode list in `activity_log`.

A model the agent already has passes, so an edit of the prompt that sends it back keeps working for members. Taking a model away passes too. The main model and the models of the mode are compared each with itself, and turning a mode on judges its whole list: an id stored before the switch is never taken into use unjudged. CASCADE without a named cheap model derives one from the agent's own model; nobody chose it, so it asks no role, but the mode is refused (`422`) where the policy or an unknown price would refuse that model at every call. That is looked at when the mode is turned on for the agent or its company; a later change of the model or of the policy is left to the check of each call.

The PATCH takes `expected: { model, reasoningEffort }`, what the person saw. Another stored model or level answers `409 AGENT_CHANGED` and writes nothing.

## Effort
`agents.reasoning_effort` (`low`, `medium`, `high`, NULL = the model's default) is set with `reasoningEffort` in the same PATCH, by the same role. A level is accepted only when the model the agent will run on has it (`services/reasoning-effort.ts`), up to the `maxEffort` of the team policy, and not while the company limit is reached; otherwise `422` with reason `effort`, or the limit's own answer. NULL is always accepted from the role.

At run time it is a preference, not an order: every attempt sends it only to a model that has the level, so a changed provider or a failover runs at that model's default instead of failing. The team ceiling still lowers it per attempt, and without a level the ceiling itself is sent; so under a ceiling a model without that level is not offered (reason `policy`), because the dispatch would refuse it. It applies to pipeline steps, managers and workers. Versions keep it, a rollback restores it under the same check (an older version without it leaves it alone; a level the model does not have any more is left out and reported as `droppedEffort`, so the version stays usable), and an ordered review signs it when one is set. A template does not carry it.

## Every way to an agent's model
`PATCH /companies/:companyId/agents/:agentId`, the edit in words, `POST /companies/:id/agents` (models named in the model mode, and the one CASCADE derives from the default model), `POST /agents/:id/rollback` and `POST /ab-tests/:id/promote-winner`. The models of the model mode (`cheapModel`, `compareModels`) are choices like the main one. `PATCH /companies/:id/model-mode` stays open to every member on purpose, but where the new mode takes the stored list of an agent into use, that list is judged as on the agent itself.

Not included: a company created from a template keeps the models of the template. It creates new agents instead of changing one, and each call is still judged when it is made.

## Reading
- `GET /companies/:id/models`: `access.mode` is `read_write` where the write would be taken (a reached limit does not change the access), otherwise `read`.
- `GET /companies/:id/models/options` (`model-options-v1`): the tenant's provider, the company budget, the models worth offering with `refusal` (or null) and the effort levels they take, and each agent with its stored model and the one it really runs on. A local endpoint has no catalogue here: only the configured model and those the agents already use are listed.

## Ask
A question belongs to the tenant, not to a run. When the request names a `companyId`, the person must be a member of that company, and its reached limit refuses the question before any model is asked (`402` as above); an explicitly chosen local model still answers. `GET /research/cascade/options?companyId=` adds `companyId` and a `refusal` per choice. Research and the comparison of models always name a company and may use every provider of the tenant, so a reached limit refuses them unless all of those are local. A stored limit that cannot be read refuses a question as well (`422`). A month that cannot be told does not: the call then answers itself and says what is missing (`409 SPEND_COST_WAITING`: an administrator states the cost of the reported call; `503 SPEND_UNAVAILABLE`). A request without a company behaves as before, so older phones keep working. The cost of a question that names a company is part of that company's month while `PROVIDER_SPEND_CAP` is on.

## Limits
- The choice is judged against the company limit only. Tenant, project, agent and run limits are enforced per call by the reservation.
- A model is offered while the limit has any room left. A call that could cost more than what is left is still refused.
- The check is not a permission to spend. Every dispatch is still judged by the chain, the team policy and the reservation.

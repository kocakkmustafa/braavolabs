# Team model policy (MAL-11, BRA-406)

`TEAM_MODEL_POLICIES` says which models a company (team) may use and how much reasoning effort at most. The server enforces it before every
chat completion it sends to a provider (`team-model-policy.ts`), in the agent loop and again in the provider client. Off by default: without the variable nothing is
read and nothing changes.

## Format

One line of JSON, a list of rules, one per company:

```json
[{ "tenantId": "<tenant>", "companyId": "<company>",
   "allowed": [{ "provider": "CEREBRAS", "model": "gpt-oss-120b" }], "maxEffort": "medium" }]
```

- `allowed`: exact provider and model id, as the tenant has them configured. No patterns. An agent with its own
  model uses that one, so list those models too. An empty list refuses everything.
- `maxEffort` (optional): `low`, `medium` or `high`. A higher or missing effort becomes this one, a lower one stays. It works only for models
  that take an effort setting (`reasoning-effort.ts`, today only `CEREBRAS/gpt-oss-120b`); **with `maxEffort` set every other model is refused**
  (403; a caller that itself asks such a model for an effort gets the usual "effort not supported" error).
- Unknown fields, spaces around an id, an empty list of rules: the whole value is malformed.

## What is refused (403, "Team model policy denied dispatch")

| Case | Result |
|---|---|
| variable missing | no policy, unchanged |
| **empty or malformed value** | **every model call of every tenant is refused** |
| tenant without any rule | unchanged |
| tenant with a rule, company without one (or with two) | refused; the first rule of a tenant means every company of it needs one |
| model not in `allowed`, or a custom `baseUrl` | refused, also as a failover target |
| request without a company (`/research/cascade` without `companyId`) | refused |
| caller not a member of the company, or role changed while the request or run is working | refused; checked again before every call, so it also stops work under way |
| pipeline run | runs as its recorded owner, who must still own it and be a member |
| run without an owner (scheduled, webhook) | refused |
| step rerun by somebody other than the run's owner | refused |
| a feature that names no company to the policy (list below) | refused |

Refused for a tenant with rules, because they call a model without a company: writing an agent (`agent/composer.ts`), a company
(`company/builder.ts`) or a pipeline (`pipeline/router.ts`) from text, explaining a run (`run/router.ts`), testing an AI configuration
(`settings/router.ts`), checking a key during onboarding (both onboarding routers) and platform-admin benchmarks. Benchmarks
started with the worker token carry no tenant and are refused as soon as any tenant has a rule. Not all of them say why: text to pipeline
and run explanation answer 502 "Couldn't reach your AI provider", the configuration test 400, the key checks "not valid". The intent of a job
(`jobs/router.ts`) quietly falls back to "job".

A refused session or step ends FAILED; a compare keeps the answers of the allowed models. The empty value is the trap: a compose entry like
`TEAM_MODEL_POLICIES: ${TEAM_MODEL_POLICIES:-}` hands an empty value to the container. Pass the bare name (`- TEAM_MODEL_POLICIES`, or the key
without a value), which leaves it out while it is not set.

## Turning it on and off

1. Collect the tenant and company ids and the exact model ids; write one rule per company of the tenant.
2. Set the variable for the API and the worker, both, and restart them. A process without it checks nothing.
3. Check: an allowed model answers, another one gets 403 (or a FAILED session).
4. Back: remove the variable (do not empty it) and restart.

## Known limits

- Chat completions only: image generation, text to speech, phone calls, embeddings and the local command line engine (`LLM_PROVIDER=local`)
  of the company builder are not checked.
- The rules are an environment value: no screen, and a change needs a restart.
- Model lists in the app (`/research/compare/options`, `/research/cascade/options`) still show models the policy refuses.
- Scheduled and webhook runs of a tenant with rules do not run, because nobody owns them.
- A call already on the wire when a member is removed finishes; the next one is refused.

Tests: `__tests__/db/mal-11-w-research-policy.db.test.ts` (every research route, whole path, policy on), `mal-11-w-step-rerun.db.test.ts`,
`mal-11-b-rerun-actor.db.test.ts`, `services/__tests__/team-model-policy*.test.ts`.

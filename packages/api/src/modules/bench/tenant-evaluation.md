# Evaluations on the customer's own key (GOZ-10)

Which role, model or effort works better for this company? An administrator
runs a fixed suite on up to three profiles, scored by one judge.

Active only when `BENCH_TENANT_EVAL=true` and `PROVIDER_SPEND_CAP=true`; read
per request. `ENV/compose.prod.yaml` does not pass `BENCH_TENANT_EVAL` to the API
yet: until it does, the feature stays off there. Otherwise requests fall through to the public bench routes (404), as before.

| Route | What |
|---|---|
| `POST /api/v1/bench/evaluations` | `{companyId, suite, selections[1..3] {provider, model, role?, reasoningEffort?}, judge {provider, model}, maxCostUsd}` → 202 `{evaluationId}` |
| `GET /api/v1/bench/evaluations/:evaluationId` | state, score per task, cost |
| `GET /api/v1/bench/evaluations?companyId=&suite=` | ranking per judge over all runs, latest 20 evaluations |

Access: `settings:ai-config` (ADMIN and up) and membership of the company.
10 starts per hour and tenant.

## Money

- Only the tenant's own provider links. Never an environment, trial or platform key.
- `maxCostUsd` (0.01 to 1) covers all candidates and the judge. Before each
  request: spend so far + worst case of this request must fit, else `COST_CAP`.
- The worst case is stored before the request leaves. A failed request, unknown
  usage or another answering model keeps it (`costEstimated`). For OpenAI-compatible
  providers another model is noticed only with `RUN_COST_ATTRIBUTION` on and only
  when its name is in our price table; other names count at the requested price.
- Refused before anything is sent: models without a listed price for
  exactly this provider (GLM on Cerebras too), Anthropic while this server sets
  `ANTHROPIC_AUTH_TOKEN` or `ANTHROPIC_BASE_URL`, providers whose
  bill can pass our bound (Google, DeepSeek, custom endpoints, proxies), and any
  tenant with a spending budget: calls without a run cannot be held against a
  budget yet (MAL-01). The other way round, a budget set later in the month does
  not include earlier evaluations.
- Key, role, membership, active company, stop and team model policy are checked
  again before each request.

## Results

One `eval_results` row per candidate, `suite = "bench:<slug>"`, `details.version =
"bench-evaluation.v1"`. They never enter `bench_runs`, which is public.

- `COMPLETED` needs a readable verdict for every task. A missing or off-scale
  verdict is `JUDGE_ERROR`, an empty or cut answer `OUTPUT_LIMIT` (2048 tokens,
  reasoning included), never a score of 0.
- Not shown in `GET /governance/eval-results`, which every member can read.
- The work runs in the API process. Without a sign of life for 15 minutes an
  open row reads `INTERRUPTED`; nothing resumes and nothing more is spent.
- Ranked: only runs with the same judge and the same rubric fingerprint
  (`bench-rubric.ts`) as today's suite. Others are counted in `olderRuns`.
- `selfJudged` marks a model that scored itself.

# Post-merge deploy health record (KOD-13, BRA-520)

Flag: `DEPLOY_HEALTH_CORRELATION` (`"true"` turns it on; default OFF). It also needs the
OTO-09 origin gate `TRIGGER_ORIGIN_GATE` on: with either flag off nothing below runs.
Code: `deploy-health.ts`, called from `POST /hooks/:companySlug/:event` in `router.ts`
after the pipeline loop.

## What it does

A delivery is used only when it is **permitted**: signature, time window (5 minutes, or 72 hours for a delivery GitHub signed itself) and replay
checks passed, and the origin gate allowed the event for at least one enabled WEBHOOK
pipeline of the company (quota does not matter). Then, from GitHub payload shapes:

| Delivery | Record (`activity_log`) |
|---|---|
| `pull_request`, `action: closed`, `pull_request.merged: true`, valid `merge_commit_sha`, `merged_at` and `repository.full_name` | `deploy_health.merge_record`: repository (lowercase), merge commit SHA, PR number, base ref, `mergedAtMs`, `signedAtMs`, `proof`, `runIds`. A second delivery for the same repository and SHA within 25 hours writes nothing; one signed more than 25 hours after `merged_at` writes nothing either, so no redelivery can restart the window |
| `deployment_status` with `deployment.payload.braavo_simulation === true` | `deploy_health.record`: the company's first merge record with the same repository and SHA (read back 25 hours), and the outcome |
| `deployment_status` without that exact marker | `deploy_health.record` with `live_deployment_not_accepted` (merge records are not read) |
| anything else | nothing |

Outcomes for a simulated deployment:

| Outcome | When |
|---|---|
| `no_merge_record` | no merge record for this tenant, company, repository and SHA in the last 25 hours |
| `deploy_before_merge` | the deployment delivery's time is before the start of the window |
| `stale` | more than 24 hours after the start of the window |
| `healthy` | `deployment_status.state` is `success` |
| `unhealthy` | `failure` or `error` |
| `pending` | `pending`, `queued` or `in_progress` |
| `unknown` | any other state (e.g. `inactive`); never counted as healthy |

The window starts at the earlier of `merged_at` and the merge delivery's signed time. A delivery's
signed time is `X-Webhook-Timestamp` (accepted within ±5 minutes of server time, so a relay can
shift the edges by up to that much), or, for a delivery GitHub signed itself, the newest time
GitHub wrote into the signed body (KOD-13 b, `trigger-origin.md`). `merged_at` is only ever used
to move the start back or to refuse an old merge.

`proof` says who vouches for the row: `github_signature` (the body verified under
`X-Hub-Signature-256`) , `company_signature` (a relay holding the company secret) or `source_grant` (a relay holding
the source's intake grant, ENT-07). `runIds` are
the runs this same delivery started: the agent work that decides about it. Follow them to see the
decision and its approvals.
The external sender's response does not change. A failure while recording is logged and
does not fail the delivery (runs are already enqueued).

## What it does not do or prove

- **No deployment.** Nothing is deployed, rolled back or called; only the two `activity_log`
  actions above are written (named `deploy_health.*`, so the router's generic
  `webhook.<event>` row can never produce them). A non-simulated deployment event is refused, not acted on.
- The payload (repository, SHA, state, simulation marker) is what the signed sender says.
  With `proof: company_signature` that is anyone holding the company's webhook secret; with
  `github_signature` it is GitHub, or someone else holding the secret given to GitHub. That secret
  is normally the company webhook secret, so any relay holding it can produce this proof, and can
  choose the signed time up to 72 hours back (a `stale` deployment could look on time). Neither
  proves that a deployment happened. The simulation marker is a label, not proof.
- The health is the provider's reported deployment state. The platform does not probe the
  deployed service itself.
- The record links the runs of its own delivery (`runIds`), not their outcome: no verdict or
  approval is copied into it. With the quota exhausted or every enqueue failed the list
  is empty, and it stays empty when GitHub's delivery is sent again and then starts runs: each
  delivery is recorded once (`deliveryId`; merges per repository and SHA).
- Merges made by automatic PR repair rounds (KOD-04) are not marked: those rounds are recorded
  only by the CLI on the user's machine, and the platform has no record of them to link to.

## Load

The merge lookup filters by tenant and a 25-hour `created_at` range (served by the
`(tenant_id, created_at)` index), then by company, action and two JSON fields. There is no
composite index for `deploy_health.*` rows (only the single-column `action` index) (shared schema, not changed here). A delivery is
"permitted" even when the run quota is exhausted, so the per-slug webhook rate limit is the
only bound on lookups.

## Before turning it on

Turn on `TRIGGER_ORIGIN_GATE` first (see `trigger-origin.md`). Pipelines must declare
`pull_request` and `deployment_status` (template eventType or `config.webhookEvents`),
otherwise no delivery is permitted and nothing is recorded.

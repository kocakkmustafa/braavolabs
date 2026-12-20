# Post-merge deploy health record (KOD-13, BRA-520)

Flag: `DEPLOY_HEALTH_CORRELATION` (`"true"` turns it on; default OFF). It also needs the
OTO-09 origin gate `TRIGGER_ORIGIN_GATE` on: with either flag off nothing below runs.
Code: `deploy-health.ts`, called from `POST /hooks/:companySlug/:event` in `router.ts`
after the pipeline loop.

## What it does

A delivery is used only when it is **permitted**: signature, 5-minute window and replay
checks passed, and the origin gate allowed the event for at least one enabled WEBHOOK
pipeline of the company (quota does not matter). Then, from GitHub payload shapes:

| Delivery | Record (`activity_log`) |
|---|---|
| `pull_request`, `action: closed`, `pull_request.merged: true`, valid `merge_commit_sha` and `repository.full_name` | `deploy_health.merge_record`: repository (lowercase), merge commit SHA, PR number, base ref, `signedAtMs`. A second delivery for the same repository and SHA within 25 hours writes nothing, so a redelivery within 25 hours cannot restart the window (one arriving later is stored again and does) |
| `deployment_status` with `deployment.payload.braavo_simulation === true` | `deploy_health.record`: the company's first merge record with the same repository and SHA (read back 25 hours), and the outcome |
| `deployment_status` without that exact marker | `deploy_health.record` with `live_deployment_not_accepted` (merge records are not read) |
| anything else | nothing |

Outcomes for a simulated deployment:

| Outcome | When |
|---|---|
| `no_merge_record` | no merge record for this tenant, company, repository and SHA in the last 25 hours |
| `deploy_before_merge` | the deployment delivery was signed before the merge delivery |
| `stale` | more than 24 hours after the merge delivery |
| `healthy` | `deployment_status.state` is `success` |
| `unhealthy` | `failure` or `error` |
| `pending` | `pending`, `queued` or `in_progress` |
| `unknown` | any other state (e.g. `inactive`); never counted as healthy |

Times are the signed `X-Webhook-Timestamp` of each delivery, not payload dates. The router accepts
it within ±5 minutes of server time, so the sender can shift the `deploy_before_merge` and
`stale` edges by up to that much.
The external sender's response does not change. A failure while recording is logged and
does not fail the delivery (runs are already enqueued).

## What it does not do or prove

- **No deployment.** Nothing is deployed, rolled back or called; only the two `activity_log`
  actions above are written (named `deploy_health.*`, so the router's generic
  `webhook.<event>` row can never produce them). A non-simulated deployment event is refused, not acted on.
- The payload (repository, SHA, state, simulation marker) is what the signed sender says.
  The signature proves the sender held the company's webhook secret, not that GitHub sent
  it or that a deployment happened. GitHub's own `X-Hub-Signature-256` is not verified
  (same as OTO-09). The simulation marker is a label, not proof.
- The health is the provider's reported deployment state. The platform does not probe the
  deployed service itself.
- No agent decision or approval is attached to the health record yet; a pipeline that
  declared `deployment_status` still runs as before (OTO-09).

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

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
| `pull_request`, `action: closed`, `pull_request.merged: true`, valid `merge_commit_sha` and `repository.full_name` | `webhook.merge_record`: repository (lowercase), merge commit SHA, PR number, base ref, `signedAtMs` |
| `deployment_status` with `deployment.payload.braavo_simulation === true` | `webhook.deploy_health`: the company's latest merge record with the same repository and SHA, and the outcome |
| `deployment_status` without that exact marker | `webhook.deploy_health` with `live_deployment_not_accepted` (merge records are not read) |
| anything else | nothing |

Outcomes for a simulated deployment:

| Outcome | When |
|---|---|
| `no_merge_record` | no merge record for this tenant, company, repository and SHA |
| `deploy_before_merge` | the deployment delivery was signed before the merge delivery |
| `stale` | more than 24 hours after the merge delivery |
| `healthy` | `deployment_status.state` is `success` |
| `unhealthy` | `failure` or `error` |
| `pending` | `pending`, `queued` or `in_progress` |
| `unknown` | any other state (e.g. `inactive`); never counted as healthy |

Times are the verified `X-Webhook-Timestamp` of each delivery, not payload dates.
The external sender's response does not change. A failure while recording is logged and
does not fail the delivery (runs are already enqueued).

## What it does not do or prove

- **No deployment.** Nothing is deployed, rolled back or called; only two `activity_log`
  actions are written. A non-simulated deployment event is refused, not acted on.
- The payload (repository, SHA, state, simulation marker) is what the signed sender says.
  The signature proves the sender held the company's webhook secret, not that GitHub sent
  it or that a deployment happened. GitHub's own `X-Hub-Signature-256` is not verified
  (same as OTO-09). The simulation marker is a label, not proof.
- The health is the provider's reported deployment state. The platform does not probe the
  deployed service itself.
- No agent decision or approval is attached to the health record yet; a pipeline that
  declared `deployment_status` still runs as before (OTO-09).

## Before turning it on

Turn on `TRIGGER_ORIGIN_GATE` first (see `trigger-origin.md`). Pipelines must declare
`pull_request` and `deployment_status` (template eventType or `config.webhookEvents`),
otherwise no delivery is permitted and nothing is recorded.

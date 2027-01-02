# SLO, error budget and incident response runbook (BRA-019)

Scope: the service level objectives for the Braavolabs API, the error budget
policy, an incident runbook (severities, first 15 minutes, communication,
closing) and table-top drill scenarios. Companion to
[`deploy-rollback.md`](deploy-rollback.md) (release rollback) and
[`backup-restore.md`](backup-restore.md) (data incidents).

Status of this document (2026-12-15, based on `main` `de68305f`, read latency
updated 2026-12-16):

- The evidence below describes repository source. Read latency was tested
  locally with synthetic requests. Production measurement, live export and
  the incident drill remain unverified.
- Roles used below: **the founder** (decides rollbacks, data restores, user
  communication, anything that needs approval) and **the on-call operator**
  (first responder; read-only investigation). No person is named.
- Rule for live access: a read-only, keyless `GET` to the public `/health` and
  `/ready` endpoints is observation and needs no approval. Everything else that
  touches the live host or a live URL (a keyed request, any command on the
  server, anything that changes state) is marked **only with approval**.
  Read-only commands come first.

## 1. Service level objectives

| SLO | Target | Window |
|---|---|---|
| API availability | 99.5 % | calendar month |
| Read request latency | p95 <= 500 ms | calendar month |

"Read request" means an HTTP `GET` handled by the API (`packages/api`) that
returns data and does not start a pipeline run. "Available" means the API
answers a health or ordinary request with a non-5xx status.

### 1.1 Error budget arithmetic

Budget = (1 - 0.995) x minutes in the window.

| Month length | Minutes | Budget (0.5 %) |
|---|---|---|
| 30 days | 43 200 | 216 min = 3 h 36 min |
| Average month, 30.44 days (365.25 / 12) | 43 833.6 | about 219 min = 3 h 39 min |

This document uses the 30-day figure (3 h 36 min) when a single number is
needed, and tracks the budget per calendar month.

### 1.2 What can be measured today

| Signal | In source? | Evidence | Use for the SLO |
|---|---|---|---|
| Liveness `GET /health` (and `/api/v1/health`) | Yes. Returns 200 `ok` when database and Redis checks pass, 503 `degraded` otherwise; body carries `commit` and `version`. Per-dependency detail only with the `x-health-probe-key` header. | `packages/api/src/lib/health.ts`, `packages/api/src/index.ts` | Binary up/down signal. |
| Readiness `GET /ready` (and `/api/v1/ready`) | Yes. Same checks, plus 503 while the process shuts down. | `packages/api/src/lib/health.ts`, `packages/api/src/index.ts` | Shows draining or dependency loss. |
| Container health checks | Yes. The api container probes `/health` on loopback every 10 s; the ui container probes its front page. | `ENV/compose.prod.yaml` | Tells the host a container is unhealthy; keeps no history. |
| Post-deploy probe | Yes. The deploy script waits up to 90 s for api/ui healthy, the backup container running and three HTTPS 200 probes. | `scripts/deploy-platform.sh`, `deploy-rollback.md` section 1 | One-shot check per release, not continuous. |
| Sentry error events | Yes when `SENTRY_DSN` is set; nothing is started otherwise. A fault that belongs to a person is reported only with the yes stored for their account; there are no traces. | `packages/api/src/lib/sentry.ts`, `ENV/compose.prod.yaml` | Counts server errors; does not count requests that never reached the app. |
| OpenTelemetry metrics | Optional. API and worker require both explicit operator consent (`TELEMETRY_OPT_IN=true`) and `OTEL_EXPORTER_OTLP_ENDPOINT` at startup. To withdraw, unset the flag and recreate both processes. The collector service uses the optional `observability` profile. | `packages/api/src/lib/telemetry.ts`, `ENV/compose.prod.yaml` | Only fixed service names, numeric measurements, bounded status and Apple labels, and generic operation spans are exported. No route, run or step labels. Live delivery is unverified. |
| Backup alarms | Yes, for the off-site copy: a failed upload logs an error and sends a Sentry event when `SENTRY_DSN` is set. The copier's container health check turns `unhealthy` only when no dump is newer than 26 h or no clean upload cycle finished for 26 h, so a single failed upload does not flip it at once. The Sentry path is not verified end to end. | `docs/runbooks/backup-restore.md` section 6, `ENV/compose.prod.yaml` | Data-protection signal, not an API SLI. |
| Account mail alarm | Yes when `SENTRY_DSN` is set: a welcome, address check, reset, code or second-step mail that was not sent is an event `AccountMailNotSent` with its kind and reason, the same one at most once an hour. Every one is an error in the log. Live delivery is unverified. | `docs/account-mail.md`, `packages/api/src/integrations/account-mail.ts` | Tells that people wait for a mail; the site itself works. |
| Manual read-only host probe | Yes. A manually dispatched workflow reads host state (memory, backup health, and others). | `.github/workflows/ops-readonly-probe.yml` | Spot check during an incident (only with approval). |
| External uptime monitor | **Does not exist.** Planned as BRA-113. | none | Until it exists there is no outside-in availability record. |
| Server-side read latency | `aicos.http.read.duration_ms`, an OpenTelemetry histogram in ms with a 500 ms upper bucket boundary. Registered after SDK startup only when the OTLP endpoint is set. | `packages/api/src/index.ts`, `packages/api/src/lib/telemetry.ts`, `packages/api/src/middleware/readLatency.ts` | Local instrumentation verified. No production p95 yet. |

Consequences, stated plainly:

1. **Availability** cannot be computed from a continuous record today. The
   only history is Sentry error events and the deploy-time probe. The budget
   in 1.1 is a target to manage against, not a number anyone can report yet.
   Until BRA-113 lands, an outage is found by a user report, a Sentry event or
   a person running the section 3 checks, and its length is reconstructed from
   timestamps afterwards.
2. **Read p95 <= 500 ms remains unverified in production.** The histogram
   times successful data `GET` requests from entry to the `/api/v1` router
   after the probe routes until response `finish`. It covers 2xx responses
   with a content type, excluding 204, 205, declared zero-length bodies and
   event streams. Aborts before finish, redirects, errors and pipeline
   launches (POST) are excluded. Proxy, global middleware and client timings
   are outside this measurement. No URL, route or request labels are recorded.

   To evaluate a calendar month, first verify export, retention and complete
   coverage across API instances. Sum the counts through **500 ms inclusive**
   across instances and divide by all observations. Use per-window increases
   accounting for counter resets. OTLP explicit buckets are disjoint, so add
   the buckets through 500 ms. For cumulative-by-boundary data use the 500 ms
   bucket directly. A share of at least 95% meets the target. Report missing
   data or zero observations as unknown. There is no dashboard or alert rule
   here, and Sentry holds no traces to compare with.

## 2. Error budget policy

The budget is the 216 minutes of section 1.1, counted per calendar month. An
incident minute counts when the API was unavailable as defined in section 1
(SEV1, or a SEV2 that made the main user paths fail). Because there is no
continuous record yet, the on-call operator reconstructs minutes from incident
timestamps and records them in the post-incident note (section 5).

| Budget consumed | Status | What happens |
|---|---|---|
| under 50 % (under 108 min) | Normal | Release train runs as usual. |
| 50 % or more | Warning | The founder is told. New feature releases need an explicit go from the founder; fixes and reliability work go first. |
| 100 % | Exhausted | The release train stops for the rest of the month: only fix releases (a revert or a targeted fix, through the normal pipeline in `deploy-rollback.md` section 3a) are shipped, and reliability work (the not-measured items in section 1.2) takes priority. Normal releases resume when the next month starts or when the founder decides otherwise in writing. |

The policy asks for no new spend and no new paid tool: it uses the existing
health endpoints, Sentry and the manual probe. The read-latency SLO has no
budget accounting until it can be measured.

## 3. Incident runbook

### 3.1 Severity levels

| Level | Criteria | Examples | Response |
|---|---|---|---|
| SEV1 | The API or the web app is down or returning errors for most users, or data is lost or exposed, or a secret is suspected leaked. | `/health` returns 503 for more than 5 minutes; database unreachable; suspected data exposure. | Start now, any hour. The founder is told at once. |
| SEV2 | A main feature is degraded or failing for a subset of users, or latency is clearly beyond the SLO, but the service is up. | Pipeline runs failing; sign-in errors for one provider; off-site backup alarm firing. | Start within working hours the same day; tell the founder. |
| SEV3 | Minor defect or a single-user issue with a workaround; no SLO impact. | A cosmetic bug; one failed webhook. | Normal backlog. |

When unsure between two levels, take the higher one and lower it later.

### 3.2 First 15 minutes (the on-call operator)

Read-only first. Do not change anything before step 5.

1. **Note the time** and start the timeline (section 5 template).
2. **Check the health endpoints.** A plain read-only `GET` to the public health
   endpoints is observation and needs no approval (hostnames are in
   `deploy-rollback.md` section 7): `GET /health` and `GET /ready`. Read
   `status`, `commit` and `version`. Anything beyond that (the keyed detail
   with the `x-health-probe-key` header, or any command run on the server) is
   **only with approval**.
   - 200 `ok`: the API is up; look at section 3.3 for degraded behaviour.
   - 503 `degraded`: a database or Redis check fails. To see which one, ask
     for approval to send the probe key header (kept outside the repository).
   - No answer: the process, host or proxy is down.
3. **Check the last release.** Compare `commit` with the latest merge on
   `main` and the latest deploy run. If the problem started at a deploy, a
   release is the likely cause.
4. **Check Sentry** (when `SENTRY_DSN` is set) for a new error group matching
   the start time.
5. **Decide.**
   - Bad release suspected: the founder decides a rollback. Follow
     [`deploy-rollback.md`](deploy-rollback.md): a failed deploy rolls itself
     back (exit 69/70, section 2); a release that passed health and turned
     bad is rolled back forward with a revert and a new tag (section 3a);
     the emergency server path (3b) needs the founder.
   - Data loss or corruption: do not restore anything and follow
     [`backup-restore.md`](backup-restore.md). Recommend to the founder that
     writes be stopped; stopping writes changes the live system, so it is
     **only with approval**. Until approval arrives, only read-only observation
     is done. A restore is the founder's decision.
   - Host resource problem: the read-only probe workflow (modes `memory`,
     `backup-health`) can be dispatched **only with approval**.
6. **Tell the founder** within 15 minutes for SEV1 and SEV2: what is known,
   what is not, what the next step is.

Live commands. Plain public `GET`s are observation (no approval); keyed detail
and anything on the server is **only with approval**:

```bash
# No -f: a 503 body (status, commit, version, checks) must stay visible.
curl -sS -w '\nHTTP %{http_code}\n' https://<api-host>/health   # read-only observation, no approval
curl -sS -w '\nHTTP %{http_code}\n' https://<api-host>/ready    # read-only observation, no approval
curl -sS -w '\nHTTP %{http_code}\n' -H "x-health-probe-key: $HEALTH_PROBE_KEY" https://<api-host>/ready   # only with approval; read-only, keyed detail
ssh <deploy-user>@<host> 'docker ps --format "{{.Names}} {{.Status}}"'   # only with approval; read-only
# Anything that restarts, redeploys or rolls back (deploy-rollback.md 3b): only with approval, founder decides.
```

### 3.3 Quick pointers by symptom

| Symptom | First look |
|---|---|
| `/health` 503, started at a deploy | Release rollback, `deploy-rollback.md` sections 2 and 3. |
| `/health` 503 with database check failing | Database connections and host health; section 4, scenario B. |
| Deploy stopped with an exit code | `deploy-rollback.md` section 2 table. |
| Backup alarm (Sentry event or unhealthy backup container) | `backup-restore.md` section 6; section 4, scenario C. |
| Account mail alarm, or people who get no mail | `accountMail` in `GET /api/v1/ops/flags` and the reasons in `docs/account-mail.md`. |
| Slow responses, no errors | With approval, check the read histogram if available (section 1.2) and host memory via the probe workflow. |

### 3.4 Communication

- Internal: the on-call operator updates the founder at the cadence in the
  table below, even if the update is "no change".
- Users: only the founder approves a user-facing message. No personal data,
  no internal detail, no cause speculation, no promised time unless sure.

| Level | Update to the founder | User message |
|---|---|---|
| SEV1 | every 30 min until mitigated | yes, after the founder approves |
| SEV2 | every 2 h | only if users are visibly affected |
| SEV3 | at closing | no |

Status text template (fill in; keep it short):

```text
Status: <Investigating | Identified | Monitoring | Resolved>
What is affected: <feature or "the service">
Since: <date and time, UTC>
What we know: <one or two plain sentences, no internal detail>
What we are doing: <one sentence>
Next update: <time, or "when we have news">
```

### 3.5 Closing

An incident is closed when the health endpoints are green, the cause is
mitigated, the founder agrees, and (for SEV1/SEV2) a "Resolved" status text
has gone out where one was sent before. Within two working days, write the
post-incident note below.

## 4. Table-top drill scenarios

A table-top drill is a walk-through on paper: no live system is touched, no
command is run. The facilitator reads the scenario, the on-call operator says
what they would check and in what order, and the group compares the answer
with this runbook.

**Scenario A: API outage after a release.** `/health` answers 503 twenty
minutes after a release; Sentry shows a new error group. Questions: how is the
severity chosen; which read-only checks come first; how does the group tell a
self-rolled-back deploy from a release that passed health and turned bad;
who decides the rollback and which path (`deploy-rollback.md` 3a vs 3b); what
is the first user message.

**Scenario B: database connection exhaustion.** The API starts failing with
database errors under load; `/ready` flips to 503 while the database container
is still up. Questions: what do `/health` and `/ready` show with and without
the probe key; what is checked on the host (only with approval); is a restart
justified and who approves; how is the lost time counted against the budget.
Note: the repository has no connection-pool alert; the drill should record
that gap.

**Scenario C: backup alarm.** The off-site copier turns `unhealthy` and a
Sentry event reports a failed upload. Questions: is this SEV2 or SEV3 and why;
which read-only evidence is gathered (`backup-health` mode of the probe
workflow, only with approval); what is the recovery point if the database were
lost now (`backup-restore.md` section 2); what must not be done (deleting
dumps, running a restore without the founder).

Drill record template (kept in internal records, **not in this repository**;
the drill record is held outside the repository):

```text
Drill date:
Scenario (A/B/C):
Facilitator / on-call operator (roles only):
Time to correct severity:
Time to first correct read-only check:
Decision points the group got wrong or skipped:
Gaps found in this runbook (link or section):
Actions (owner role, due date):
```

No drill has been held yet; the first one is not scheduled by this document.

## 5. Post-incident note template

Kept with the internal incident records. A public summary, if the founder wants
one, contains no internal detail.

```text
Incident: <short title>        Severity: <SEV1|SEV2|SEV3>
Start (UTC):                   End (UTC):         Duration (min):
Budget impact: <minutes> of 216 this month (<percent>)

Timeline (UTC): detection, first response, decision, mitigation, resolution
- hh:mm  ...

Impact: who and what was affected; was data lost or exposed (yes/no, detail)
Root cause: <what actually failed, and why it was not caught earlier>
What went well / what did not:
Actions: <action> - <owner role> - <due date> - <done?>
Runbook changes needed: <section> - <change>
```

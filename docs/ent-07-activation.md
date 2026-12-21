# ENT-07 activation runbook: per-source intake authority

Status 2026-12-21: `SOURCE_INTAKE_AUTH` stays **OFF** until 2.0 release preparation (founder
decision). This runbook is the plan for that day; nothing here has been run against production.
Every step that recreates a production container or writes production config is a live change
that needs the founder's approval at that time. Design and remaining gaps of the feature:
`packages/api/src/modules/webhook/intake-source.md`.

## What turning it on changes

`SOURCE_INTAKE_AUTH=true` has effect only together with the OTO-09 gate `TRIGGER_ORIGIN_GATE=true`.
With both on, on `POST /hooks/:companySlug/:event`:

- an **intake pipeline** (GitHub/Jira/HubSpot issue, Slack/Twilio/Intercom chat) runs only on a
  delivery that sends `X-Webhook-Source: <source>` and is signed with that company's **grant secret**
  for that source. The company-wide `webhookSecret` no longer starts it (`intake_source_unverified`);
- a **generic pipeline** keeps running on the company `webhookSecret` (OTO-09 permitting); a grant
  never starts it (`source_grant_not_for_pipeline`);
- a delivery with an `X-Webhook-Source` value that is not one of the six sources is refused
  outright (401), generic pipelines included;
- the admin routes `GET/POST /api/v1/webhooks/intake-sources[/:source[/revoke]]` answer instead of 404.

`TRIGGER_ORIGIN_GATE` has its own effect (OTO-09): a pipeline runs only for the events it declares
(with both flags off every delivery starts every enabled WEBHOOK pipeline of the company),
pipelines with no declared events and email-capable pipelines stop, and while Redis is down
**every** delivery of every company answers 503 (replay check unavailable) instead of passing.

Both flags are read from the process environment on each request: a change takes effect for the
first request after the API container has been recreated with the new value (providers retry the
deliveries that hit the short recreate gap).

## Facts that shape the order (found while preparing, 2026-12-21)

1. **The flags are not wired into production.** `ENV/compose.prod.yaml` does not list
   `TRIGGER_ORIGIN_GATE` or `SOURCE_INTAKE_AUTH` on the `api` service, and compose's `--env-file`
   only interpolates: a line in the host `.env` alone does nothing today. Activation needs a
   small PR that adds both to the `api` service `environment:` with default `false`
   (`SOURCE_INTAKE_AUTH: ${SOURCE_INTAKE_AUTH:-false}`), deployed while still off. Only the API
   serves `/hooks`; the worker does not read these flags.
2. **Grants cannot be created while the flag is off.** The grant routes return 404 until both
   flags are on, and with the flag off the router ignores `X-Webhook-Source` and verifies every
   delivery with the company `webhookSecret`, so a sender that already signs with a grant secret
   would get 401. With the code as merged (#790), every intake pipeline therefore has a gap from
   the moment the flag turns on until its company admin has granted the source and switched the
   sender. "Grant each source before the flag" needs a small follow-up (a grant-ahead and
   dual-accept transition, see the last section); until then this runbook keeps the gap short.
3. **Grants are per company and need a tenant ADMIN who is a member of that company**
   (`integration:credentials-manage`, ADMIN role, plus company membership). A platform operator
   cannot grant for a customer company through the API. Affected admins must be told in advance.
4. **The company `webhookSecret` must not change during the window.** Rollback depends on
   senders being able to go back to it. A webhook template install rotates it, so no template
   installs on affected companies during the window.
5. **An active grant seen before the first activation is not normal.** The grant routes have
   never answered in production, so a grant that already exists can only come from the
   company-create gap (`intake-source.md` gap 2): a secret a member seeded themselves. Treat it as
   a finding to investigate, not as "sender ready". The same applies on a re-activation to grants
   that appeared while the flag was off.

## Running commands on the production host

Production runs as compose project `env` from a per-release directory, with the env file
`/opt/braavolabs/app/.env` (see `docs/runbooks/deploy-rollback.md` §3b and
`scripts/deploy-platform.sh`). Never use a bare `docker compose up` or `exec` from some
directory: it can open the wrong project or file, start an image by tag instead of the pinned
digest, drop the worker split of the digest override, recreate postgres/redis, or leave labels
that stop the next deploy (exit 66).

- Running a command inside the API: `docker exec -i aicos-api <command>` (no TTY, so output can
  be redirected cleanly).
- Recreating only the API with the **running** release's own files. Take the two compose files
  from the running container's label, not from `previous-good.json` (after a failed and
  self-reverted deploy the containers carry the newer release's labels while
  `previous-good.json` still names the older one; recreating api from the other directory splits
  api and ui across releases and the next deploy stops with exit 66):

  ```bash
  docker inspect -f '{{ index .Config.Labels "com.docker.compose.project.config_files" }}' aicos-api aicos-ui
  # both lines must be identical: <R>/input/ENV/compose.prod.yaml,<R>/compose.digest-override.yaml
  R=/opt/braavolabs/releases/<sha from that label>
  docker compose -p env --env-file /opt/braavolabs/app/.env \
    -f $R/input/ENV/compose.prod.yaml -f $R/compose.digest-override.yaml \
    up -d --no-deps api
  ```

  If the two lines differ, stop: the host needs reconciling first (`deploy-rollback.md` §3c).

- Checking the effective values: `docker exec aicos-api printenv TRIGGER_ORIGIN_GATE SOURCE_INTAKE_AUTH`.
- Checking the env file by key only (never print other lines):
  `sudo grep -E '^[[:space:]]*(export[[:space:]]+)?(TRIGGER_ORIGIN_GATE|SOURCE_INTAKE_AUTH)[[:space:]]*=' /opt/braavolabs/app/.env`.

## Step 1 — Inventory (read only, any time before)

The script is in the API image. It is read only: without `--execute` it only prints its plan;
with `--execute` its session runs with `default_transaction_read_only=on` and it only reads.
It prints ids, slugs, statuses, grant state (active/inactive/none), whether a `webhookSecret`
exists, delivery counts and verdicts; never a secret, pipeline name, payload or URL (a database
error is printed as its code only).

```bash
docker exec -i aicos-api node packages/api/dist/scripts/ent-07-intake-inventory.js             # dry run
docker exec -i aicos-api node packages/api/dist/scripts/ent-07-intake-inventory.js --execute   # text
docker exec -i aicos-api node packages/api/dist/scripts/ent-07-intake-inventory.js --execute --json > ~/ent07-inventory.json
```

Connection: `INVENTORY_DATABASE_URL`, else `MIGRATE_DATABASE_URL` (the schema owner, set in the
API container), else `DATABASE_URL`. Use the owner. As `aicos_app` it sees every tenant only
while the companies/pipelines/activity_log policies stay fail-open with no tenant bound (true
today); a `WARNING ... not visible` line means some rows were hidden: rerun as the owner. The
URL must point at Postgres directly (not through a transaction-mode pooler, which may reject the
read-only startup option). `--since-days N` (default 30, `0` skips the activity_log read) sets
the delivery window.

The output names tenants: copy it off the host into `private/` (never the repository or the
vault), then delete the copy on the host.

Verdict per WEBHOOK pipeline (as if both flags were on):

| Verdict | Meaning | Action before activation |
|---|---|---|
| `continues` | generic pipeline, still on the company secret | none (but see "undeclared" below) |
| `stops_until_granted` | intake pipeline of one source, no active grant | company admin grants the source in the window and switches the sender |
| `stops_until_sender_switches` | grant already active | before the first activation: investigate (fact 5); later: sender must sign with the grant and send the header |
| `stops_ambiguous` | maps to two or more sources, runs on none | fix the pipeline config to one source (`webhookSource`, or split it) |
| `stops_oto09_undeclared` | no declared events: OTO-09 refuses it | declare its events (`webhookEvents`) or accept that it stops |
| `stops_oto09_email` | email-capable source: OTO-09 refuses it | none possible today (no email authentication); tell the owner |
| `not_receiving` | pipeline disabled, company not ACTIVE, or company without `webhookSecret` (403 today) | none now, but it stops silently if enabled or resumed later: list it for its owner |

`deliveries N (declared M, undeclared U)`: N deliveries in the window reach the pipeline today;
M carry an event it declares (what still reaches it under OTO-09); U do not and stop reaching it
once the gate is on, whatever the verdict. U is often intended (another pipeline's events), but
a pipeline with M = 0 and U > 0 loses all its traffic: review it with its owner. Per company
the lines `GRANT BEFORE FLAG:` and `SWITCH SENDER TO GRANT:` are the **authority mapping**:
which source each company must grant.

## Step 2 — Prepare (days before)

1. Before deploying the compose wiring PR (fact 1), check the env file by key: neither flag may
   be `true` there yet (the deploy would turn it on at once). Deploy with both `false`; confirm
   with `printenv` (prints `false` twice).
2. Run the inventory as owner; keep it in `private/`. Resolve every `stops_ambiguous`, every
   unwanted `stops_oto09_undeclared` and every `M = 0, U > 0` pipeline with the pipeline owners
   (config only). Investigate any active grant (fact 5).
3. Tell each company admin in the mapping: the window, which sources to grant, and how to switch
   their relay: **only the intake events** of that source go with the new grant secret and
   `X-Webhook-Source: <source>`; the same provider's other events (GitHub push, pull_request,
   deployment_status) stay on the company secret **without** the header, otherwise the generic
   pipelines stop (`source_grant_not_for_pipeline`). The Braavo HMAC scheme stays the same;
   provider-native signatures are still not accepted (gap 3), so a relay is needed either way.
   Ask every sender to confirm it does not send an `X-Webhook-Source` header today (the
   inventory cannot see headers; an unknown value would be refused once on).
4. Record, per affected company, who holds the current `webhookSecret` (not the value); it must
   stay unchanged until the window is closed (fact 4). Keep each sender's current configuration
   at hand for rollback.
5. Decide whether `TRIGGER_ORIGIN_GATE` goes on earlier on its own (recommended: a few days
   before, so OTO-09 stops and the Redis 503 behaviour are settled before step 3; with only the
   gate on, ENT-07 is still inert). Confirm Redis health monitoring is in place before the gate.

## Step 3 — Activate (the window)

1. Run the inventory once more (minutes before) and compare with step 2: no new intake
   pipelines, no newly enabled or resumed ones, no new grants.
2. Set `TRIGGER_ORIGIN_GATE=true` (if not already) and `SOURCE_INTAKE_AUTH=true` in
   `/opt/braavolabs/app/.env`; recreate only the API as above; `printenv` shows `true` twice.
3. Each company admin, in the mapping order: `POST /api/v1/webhooks/intake-sources/<source>`
   with `{ "companyId": "<id>" }` → 201 with the secret (shown once); configure the relay as in
   step 2.3. Repeat per source. A 409 means a concurrent change: retry.
4. Readback per company:
   - `GET /api/v1/webhooks/intake-sources?companyId=<id>` lists each mapped source `active: true`;
   - the next real intake delivery writes a `webhook.origin_gate` activity row with
     `intakeSource: "<source>"` and no `intake_source_*` refusal for that pipeline
     (`triggeredRuns` is normally non-empty; it can be empty when the tenant's run quota is used up);
   - no new `intake_source_unverified` / `intake_source_mismatch` refusals for that company
     (a sender still signs with the company secret, or with another source's grant), and no
     `source_grant_not_for_pipeline` (a relay signs generic events with the grant).
5. After every mapped company reads back clean, run the inventory again: every former
   `stops_until_granted` should now read `stops_until_sender_switches` (grant active; the
   verdict cannot see whether the sender switched, the origin_gate rows of step 4 can).

Read-only check queries: as the owner inside the postgres container
(`docker exec -i aicos-postgres psql -U aicos -d aicos_prod -X -v ON_ERROR_STOP=1`), in
`BEGIN READ ONLY; SET LOCAL TIME ZONE 'UTC'; ... ROLLBACK;` (`created_at` columns are
timestamps without time zone written in UTC):

```sql
-- refusals by reason, last hour (reasons and ids only)
SELECT resource_id AS company_id, r->>'reason' AS reason, count(*)
FROM activity_log, jsonb_array_elements(details->'refused') r
WHERE action = 'webhook.origin_gate' AND created_at > now() - interval '1 hour'
GROUP BY 1, 2 ORDER BY 3 DESC;

-- whole-delivery refusals (Redis down: replay_check_unavailable), last hour
SELECT resource_id AS company_id, details->>'refusedAll' AS reason, count(*)
FROM activity_log
WHERE action = 'webhook.origin_gate' AND details ? 'refusedAll' AND created_at > now() - interval '1 hour'
GROUP BY 1, 2;

-- which credential verified deliveries, last hour
SELECT resource_id AS company_id, details->>'intakeSource' AS verified_by, count(*)
FROM activity_log
WHERE action = 'webhook.origin_gate' AND created_at > now() - interval '1 hour'
GROUP BY 1, 2;
```

Stop rule: if a company with live intake (`declared > 0` in the inventory) has not read back
clean within the agreed window, roll back (below) rather than leave its intake stopped.

## Rollback

Choose by cause:
- intake senders cannot switch in time, or ENT-07 refusals are wrong → turn off
  `SOURCE_INTAKE_AUTH` only;
- `replay_check_unavailable` 503s (Redis down), or OTO-09 refusals are wrong → turn off
  `TRIGGER_ORIGIN_GATE` **and** `SOURCE_INTAKE_AUTH` (the gate alone makes ENT-07 inert, but a
  `SOURCE_INTAKE_AUTH=true` left in the env file would come back the moment the gate is turned on
  again); turning off `SOURCE_INTAKE_AUTH` alone does not stop the 503s.

1. Set the chosen flag(s) to `false` in `/opt/braavolabs/app/.env`; recreate only the API as
   above; `printenv` confirms.
2. What reverts at once (ENT-07 off): `X-Webhook-Source` is ignored again; every delivery is
   verified with the company `webhookSecret`; intake pipelines start on it again; the grant routes
   answer 404; template install goes back to its earlier write path.
3. **Senders that already switched to a grant secret now get 401** (the router verifies only the
   company secret again). They must go back to the company `webhookSecret` (unchanged, fact 4);
   they may keep sending the header, it is ignored while ENT-07 is off. This is why the window
   keeps the company secret stable and the senders' previous configuration at hand.
4. Grants stay harmless: `Company.config.intakeSources` is left as it is. With the flag off
   nothing reads it on `/hooks` (a grant secret is looked up only for a named source, which needs
   the flag), the company API never returns it (private by the redact allowlist), company PATCH
   cannot write it, and the earlier template-install path keeps it unchanged. On a later
   re-activation the same grants are active again, so switched relays can reuse them; review any
   grant that appeared meanwhile (fact 5). They are plaintext secrets (gap 1): if activation is
   abandoned for good, removing them is a separate data change (owner SQL, founder decision),
   not part of rollback.
5. Verify intake resumed, per affected company (queries as above, with psql variables, e.g.
   `\set since '2026-12-21 10:00:00'` in UTC, `\set company '<company id>'`, `\set p1 '<pipeline id>'` from the inventory):
   - new `webhook.<event>` activity rows (one per verified delivery) after the rollback time:
     `SELECT action, count(*) FROM activity_log WHERE resource_id = :'company' AND actor = 'webhook' AND action <> 'webhook.origin_gate' AND created_at > :'since' GROUP BY 1;`
   - new `runs` rows for the intake pipelines:
     `SELECT pipeline_id, count(*) FROM runs WHERE pipeline_id IN (:'p1', :'p2') AND created_at > :'since' GROUP BY 1;`
   - with the gate still on: `webhook.origin_gate` rows after the rollback time carry no
     `intakeSource` and no `intake_source_*` refusals; with the gate off no new origin_gate rows;
   - no 401 spike from switched senders (step 3): API log `Invalid webhook signature`, or the
     providers' delivery logs.

## Follow-ups before release preparation (not done here)

- **Compose wiring** of `TRIGGER_ORIGIN_GATE` and `SOURCE_INTAKE_AUTH` (fact 1), default false.
- **Grant-ahead and dual-accept transition** (fact 2): let admins create grants while
  `SOURCE_INTAKE_AUTH` is off, and accept a delivery that names a granted source and is signed
  with its grant even while the flag is off (verified as today, starting what the company secret
  would start). Then senders switch first, the flag turns on with no gap, and rollback no longer
  causes 401s (step 3 of rollback disappears). Touches `webhook/router.ts`.
- Close the company-create gap (fact 5, `intake-source.md` gap 2) before activation, so no
  member-seeded grant can exist.
- Remaining design gaps of the feature itself stay in `intake-source.md`.

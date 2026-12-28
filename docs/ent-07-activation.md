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
- (since ENT-07 b the admin routes `GET/POST /api/v1/webhooks/intake-sources[/:source[/revoke]]`
  answer with the flag off too, and a grant-signed delivery is accepted before activation; see
  "Transition" below).

`TRIGGER_ORIGIN_GATE` has its own effect (OTO-09): a pipeline runs only for the events it declares
(with both flags off every delivery starts every enabled WEBHOOK pipeline of the company),
pipelines with no declared events and email-capable pipelines stop, and while Redis is down
**every** delivery of every company answers 503 (replay check unavailable) instead of passing.

Both flags are read from the process environment on each request: a change takes effect for the
first request after the API container has been recreated with the new value (providers retry the
deliveries that hit the short recreate gap).

## Facts that shape the order (found while preparing, 2026-12-21)

1. **Compose wiring (done in ENT-07 b).** `ENV/compose.prod.yaml` lists
   `TRIGGER_ORIGIN_GATE: ${TRIGGER_ORIGIN_GATE:-false}` and `SOURCE_INTAKE_AUTH: ${SOURCE_INTAKE_AUTH:-false}`
   on the `api` service (not the worker: only the API serves `/hooks`). Compose's `--env-file`
   only interpolates, so before this release a host `.env` line alone did nothing; from the first
   deploy of a release that contains the wiring, a `true` in the host `.env` takes effect.
2. **Grants can precede the flag (ENT-07 b).** The grant routes answer with the flag off, and a
   delivery that names a granted source and is signed with that grant is accepted while the flag
   is off, already under the ON rule (only that source's intake pipelines, never a generic one).
   A delivery signed with the company `webhookSecret` behaves as before. So every sender can
   switch to its grant first; turning the flag on then stops nothing for it, and turning it off
   again gives it no 401.
3. **Grants are per company and need a tenant ADMIN who is a member of that company**
   (`integration:credentials-manage`, ADMIN role, plus company membership). A platform operator
   cannot grant for a customer company through the API. Affected admins must be told in advance.
4. **The company `webhookSecret` must not change during the window.** Rollback depends on
   senders being able to go back to it. A webhook template install rotates it, so no template
   installs on affected companies during the window.
5. **Every active grant must be one an admin made on purpose.** Since ENT-07 b admins grant
   ahead of activation, so active grants are expected; compare them with the
   `webhook.intake_source.grant` audit rows. A grant without such a row can only come from a
   company created before ENT-07 c closed the create gap (`intake-source.md` gap 2): a secret a
   member seeded themselves. Treat it as a finding to investigate, not as "sender ready".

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
  sudo docker inspect -f '{{ index .Config.Labels "com.docker.compose.project.config_files" }}' aicos-api aicos-ui
  # both lines must begin with the same two files: <R>/input/ENV/compose.prod.yaml,<R>/compose.digest-override.yaml
  # the api line may name further files (the protected signing override): each one needs its own -f, in the same
  # order, or the api loses that setting without an error (`deploy-rollback.md` §3b, "The third file")
  R=/opt/braavolabs/releases/<sha from that label>
  sudo docker compose -p env --env-file /opt/braavolabs/app/.env \
    -f $R/input/ENV/compose.prod.yaml -f $R/compose.digest-override.yaml <-f each further file of the api line> \
    up -d --no-deps api
  ```

  If the first two files differ, stop: the host needs reconciling first (`deploy-rollback.md` §3c).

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
API container), else `DATABASE_URL`. Use the owner. When `MIGRATE_DATABASE_URL` carries `options` (an owner
`aicos_owner`), set `INVENTORY_DATABASE_URL` to the same address without them: the script adds its own. As `aicos_app` it sees every tenant only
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
| `stops_source_undeclared` | generic pipeline whose events do not tell its source | admin names it: `PUT /api/v1/webhooks/pipelines/<id>/trigger` |
| `stops_oto09_undeclared` | no declared events: OTO-09 refuses it | declare its events (`webhookEvents`) or accept that it stops |
| `stops_oto09_email` | email-capable source: OTO-09 refuses it | tell the owner; mail can only come in through its own trigger (`EMAIL_TRIGGER`, `trigger-origin.md`) |
| `not_receiving` | pipeline disabled, company not ACTIVE, or company without `webhookSecret` (403 today) | none now, but it stops silently if enabled or resumed later: list it for its owner |

`deliveries N (declared M, undeclared U)`: N deliveries in the window reach the pipeline today;
M carry an event it declares (what still reaches it under OTO-09); U do not and stop reaching it
once the gate is on, whatever the verdict. U is often intended (another pipeline's events), but
a pipeline with M = 0 and U > 0 loses all its traffic: review it with its owner. Per company
the lines `GRANT BEFORE FLAG:` and `SWITCH SENDER TO GRANT:` are the **authority mapping**:
which source each company must grant.

## Step 2 — Prepare (days before)

1. Before the first deploy of a release that contains the compose wiring (fact 1), check the env
   file by key: neither flag may be `true` there yet (the deploy would turn it on at once). Deploy
   with both `false`; confirm with `printenv` (prints `false` twice).
2. Run the inventory as owner; keep it in `private/`. Resolve every `stops_ambiguous`, every
   unwanted `stops_oto09_undeclared` and every `M = 0, U > 0` pipeline with the pipeline owners
   (config only). Investigate any active grant (fact 5).
3. Transition (ENT-07 b), days before the window: each company admin in the mapping grants
   each mapped source now (`POST /api/v1/webhooks/intake-sources/<source>` with
   `{ "companyId": "<id>" }` → 201 with the secret, shown once; 409 means retry) and switches
   their relay: **only the intake events** of that source go with the new grant secret and
   `X-Webhook-Source: <source>`; the same provider's other events (GitHub push, pull_request,
   deployment_status) stay on the company secret **without** the header, otherwise the generic
   pipelines stop (`source_grant_not_for_pipeline`). The Braavo HMAC scheme stays the same;
   the providers' own signatures (list in `trigger-origin.md`) are accepted only while
   `TRIGGER_ORIGIN_GATE` is on; any other sender needs a relay.
   Ask every sender to confirm it does not send an `X-Webhook-Source` header today (the
   inventory cannot see headers; an unknown value would be refused once on).
   Readback while still off: a switched sender's deliveries write `webhook.<event>` activity rows
   with `intakeSource: "<source>"` (and `webhook.origin_gate` rows with it if the gate is on).
   The flag goes on only when every live intake pipeline (`declared > 0`) has such rows.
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
3. Nothing to do for senders that switched in step 2.3. A source that was not switched yet is
   granted and switched now as in step 2.3 (its intake pipelines stop until then).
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
   verified with the company `webhookSecret`; intake pipelines start on it again. The grant routes and
   the one-transaction template install do not depend on the flag.
3. **Senders that switched to a grant keep working** (ENT-07 b): with the flag off a delivery
   that names its source and is signed with its active grant is still accepted and still starts
   only that source's intake pipelines. **Exception:** a sender that uses its provider's own
   signature (GitHub, Slack, Jira, Stripe...) is accepted only while `TRIGGER_ORIGIN_GATE` is on; turning the gate off
   refuses all its deliveries (401) until it goes through a relay again. The company `webhookSecret` regains its earlier reach
   (it starts intake pipelines again). Keep it stable anyway (fact 4): a sender that never
   switched relies on it.
4. Grants stay in `Company.config.intakeSources` and stay in use (point 3). The company API never
   returns them (private by the redact allowlist), company PATCH cannot write them, and template
   install merges with a compare-and-set, so it never writes back a stale copy. Revoke a grant
   with the revoke route (works with the flag off). They are plaintext until moved (below).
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

## Further switches (ENT-07 w, OTO-09 w)

All default OFF, read per request like the two above. `ENV/compose.prod.yaml` lists them on the `api`
service, so a `true` in the host `.env` takes effect with the next recreate of the API. Order:

1. `WEBHOOK_CREDENTIAL_STORE=true` (needs the migration that adds `webhook_credentials`; independent of
   the gate). New grants and provider credentials go sealed into the table. Then move the older ones:

   ```bash
   docker exec -i aicos-api node packages/api/dist/scripts/ent-07-seal-credentials.js                              # dry run
   docker exec -i aicos-api node packages/api/dist/scripts/ent-07-seal-credentials.js --execute --company <id>     # one company
   docker exec -i aicos-api node packages/api/dist/scripts/ent-07-seal-credentials.js --execute                    # the rest
   ```

   Each value is sealed, read back and compared before the config entry becomes a pointer; senders notice
   nothing. Exit 2: some entries changed meanwhile (run again) or cannot be opened (left as they are; the
   admin stores the credential again). Turning the switch off later is safe: stored values are still read.
   Going back to a **release** older than this one is not: it cannot read pointers, and those senders get
   401. So take a database backup first and move the values only when that release is no longer needed.
2. `WEBHOOK_SENDER_GRANTS=true` after the gate: first let the admins allow senders (or `*`) for every
   live intake pipeline, otherwise all of them stop (`intake_sender_not_allowed`).
3. `EMAIL_TRIGGER=true` after the gate: changes nothing until an admin sets up a mail pipeline and its senders.

The API container needs outgoing DNS for the third.

## Follow-ups before release preparation (not done here)

- Done in ENT-07 b: compose wiring (fact 1) and the grant-ahead and dual-accept transition
  (fact 2); a grant-signed delivery is held to the ON rule already while the flag is off.
- Done in ENT-07 c: the company-create gap (fact 5, `intake-source.md` gap 2). Companies created
  before it still need the fact 5 check.
- Remaining design gaps of the feature itself stay in `intake-source.md`.

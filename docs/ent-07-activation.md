# ENT-07 activation runbook: per-source intake authority

Status 2026-12-21: `SOURCE_INTAKE_AUTH` stays **OFF** until 2.0 release preparation (founder
decision). This runbook is the plan for that day; nothing here has been run against production.
Design and remaining gaps of the feature: `packages/api/src/modules/webhook/intake-source.md`.

## What turning it on changes

`SOURCE_INTAKE_AUTH=true` has effect only together with the OTO-09 gate `TRIGGER_ORIGIN_GATE=true`.
With both on, on `POST /hooks/:companySlug/:event`:

- an **intake pipeline** (GitHub/Jira/HubSpot issue, Slack/Twilio/Intercom chat) runs only on a
  delivery that sends `X-Webhook-Source: <source>` and is signed with that company's **grant secret**
  for that source. The company-wide `webhookSecret` no longer starts it (`intake_source_unverified`);
- a **generic pipeline** keeps running on the company `webhookSecret` (OTO-09 permitting); a grant
  never starts it;
- the admin routes `GET/POST /api/v1/webhooks/intake-sources[/:source[/revoke]]` answer instead of 404.

`TRIGGER_ORIGIN_GATE` has its own effect (OTO-09): pipelines with no declared events and
email-capable pipelines stop, and a Redis outage answers 503 instead of skipping replay checks.

## Facts that shape the order (found while preparing, 2026-12-21)

1. **The flags are not wired into production.** `ENV/compose.prod.yaml` does not list
   `TRIGGER_ORIGIN_GATE` or `SOURCE_INTAKE_AUTH` on the `api` service, and compose's `--env-file`
   only interpolates: a line in the host `.env` alone does nothing. Activation needs a small PR
   that adds both to the `api` service `environment:` with default `false`
   (`SOURCE_INTAKE_AUTH: ${SOURCE_INTAKE_AUTH:-false}`), deployed while still off.
   (Only the API serves `/hooks`; the worker does not read these flags.)
2. **Grants cannot be created while the flag is off.** The grant routes return 404 until both
   flags are on, and with the flag off the router ignores `X-Webhook-Source` and verifies every
   delivery with the company `webhookSecret`, so a sender that already signs with a grant secret
   would get 401. With the code as merged (#790), every intake pipeline therefore has a gap from
   the moment the flag turns on until its company admin has granted the source and switched the
   sender. "Grant each source before the flag" needs a small follow-up (a grant-ahead and
   dual-accept transition, see the last section); until then this runbook keeps the gap short.
3. **Grants are per company and need that company's ADMIN.** The routes require
   `integration:credentials-manage` plus membership of the company; a platform operator cannot
   grant for a customer company through the API. Affected admins must be told in advance.
4. **The company `webhookSecret` must not change during the window.** Rollback depends on
   senders being able to go back to it. A webhook template install rotates it, so no template
   installs on affected companies during the window.

## Step 1 — Inventory (read only, any time before)

The script is in the API image. It is read only: without `--execute` it only prints its plan;
with `--execute` its session runs with `default_transaction_read_only=on` and it only reads.
It prints ids, slugs, statuses, grant state (active/inactive/none), whether a `webhookSecret`
exists, delivery counts and verdicts; never a secret, pipeline name, payload or URL.

```sh
# on the host, from the compose project directory
docker compose exec api node packages/api/dist/scripts/ent-07-intake-inventory.js            # dry run
docker compose exec api node packages/api/dist/scripts/ent-07-intake-inventory.js --execute  # text
docker compose exec api node packages/api/dist/scripts/ent-07-intake-inventory.js --execute --json > ent07-inventory.json
```

Connection: `INVENTORY_DATABASE_URL`, else `MIGRATE_DATABASE_URL` (the schema owner, set in the
API container), else `DATABASE_URL`. Use the owner. As `aicos_app` it sees every tenant only
while the companies/pipelines/activity_log policies stay fail-open with no tenant bound (true
today); a `WARNING ... not visible` line means some rows were hidden: rerun as the owner.
`--since-days N` (default 30, `0` skips the activity_log read) sets the delivery window.

Keep the output outside the repository and the vault (it names tenants): `private/` only.

Verdict per WEBHOOK pipeline (as if both flags were on):

| Verdict | Meaning | Action before activation |
|---|---|---|
| `continues` | generic pipeline, still on the company secret | none |
| `stops_until_granted` | intake pipeline of one source, no active grant | company admin grants the source in the window and switches the sender |
| `stops_until_sender_switches` | grant already active | sender must sign with the grant and send the header |
| `stops_ambiguous` | maps to two or more sources, runs on none | fix the pipeline config to one source (`webhookSource`, or split it) |
| `stops_oto09_undeclared` | no declared events: OTO-09 refuses it | declare its events (`webhookEvents`) or accept that it stops |
| `stops_oto09_email` | email-capable source: OTO-09 refuses it | none possible today (no email authentication); tell the owner |
| `not_receiving` | pipeline disabled or company not ACTIVE | none |

`deliveries N (declared M)`: N deliveries in the window reach the pipeline today (with the flags
off every delivery reaches every enabled WEBHOOK pipeline); M of them carry an event the pipeline
declares, i.e. what would still reach it under OTO-09. A pipeline with M = 0 had no live traffic
that matters. Per company the lines `GRANT BEFORE FLAG:` and `SWITCH SENDER TO GRANT:` are the
**authority mapping**: which source each company must grant.

## Step 2 — Prepare (days before)

1. Merge and deploy the compose wiring PR (fact 1) with both flags `false`. Confirm in the
   running container: `docker compose exec api printenv SOURCE_INTAKE_AUTH TRIGGER_ORIGIN_GATE`
   prints `false` twice.
2. Run the inventory as owner; save it under `private/`. Resolve every `stops_ambiguous` and
   every unwanted `stops_oto09_undeclared` with the pipeline owners (config only).
3. Tell each company admin in the mapping: the window, which sources to grant, and that their
   relay must then sign with the new grant secret and send `X-Webhook-Source: <source>`. The
   Braavo HMAC scheme stays the same (only the secret and the header change); provider-native
   signatures are still not accepted (gap 3), so a relay is needed either way.
4. Record, per affected company, the current `webhookSecret` **owner** (who holds it), not the
   value; it must stay unchanged until the window is closed (fact 4).
5. Decide whether `TRIGGER_ORIGIN_GATE` goes on earlier on its own (recommended: on its own, a
   few days before, so OTO-09 stops are settled and step 3 starts from a known state). With
   only the gate on, ENT-07 is still inert.

## Step 3 — Activate (the window)

1. Run the inventory once more (minutes before) and compare with step 2: no new intake pipelines.
2. In the host `.env`: `TRIGGER_ORIGIN_GATE=true` (if not already) and `SOURCE_INTAKE_AUTH=true`;
   then `docker compose up -d api` (recreates only the API container). `printenv` as above shows
   `true` twice.
3. Each company admin, in the mapping order: `POST /api/v1/webhooks/intake-sources/<source>`
   with `{ "companyId": "<id>" }` → 201 with the secret (shown once); configure the relay with it
   and the header. Repeat per source. A 409 means a concurrent change: retry.
4. Readback per company:
   - `GET /api/v1/webhooks/intake-sources?companyId=<id>` lists each mapped source `active: true`;
   - the next real delivery writes a `webhook.origin_gate` activity row with `intakeSource: "<source>"`
     and a non-empty `triggeredRuns`;
   - no new `intake_source_unverified` / `intake_source_mismatch` refusals for that company
     (they mean a sender still signs with the company secret, or with another source's grant).
5. After every mapped company reads back clean, run the inventory again: every former
   `stops_until_granted` should now read `stops_until_sender_switches` (grant active; the
   verdict cannot see whether the sender switched, the origin_gate rows of step 4 can).

Read-only check queries (owner, `psql -v ON_ERROR_STOP=1`, one transaction
`BEGIN READ ONLY; ... ROLLBACK;`):

```sql
-- refusals by reason, last hour (no secrets: reasons and ids only)
SELECT resource_id AS company_id, r->>'reason' AS reason, count(*)
FROM activity_log, jsonb_array_elements(details->'refused') r
WHERE action = 'webhook.origin_gate' AND created_at > now() - interval '1 hour'
GROUP BY 1, 2 ORDER BY 3 DESC;

-- which credential verified deliveries, last hour
SELECT resource_id AS company_id, details->>'intakeSource' AS verified_by, count(*)
FROM activity_log
WHERE action = 'webhook.origin_gate' AND created_at > now() - interval '1 hour'
GROUP BY 1, 2;
```

Stop rule: if a company with live intake (`declared > 0` in the inventory) has not read back
clean within the agreed window, roll back (below) rather than leave its intake stopped.

## Rollback

1. In the host `.env`: `SOURCE_INTAKE_AUTH=false` (keep `TRIGGER_ORIGIN_GATE` as decided; set it
   `false` too for a full return to the pre-OTO-09 behaviour); `docker compose up -d api`;
   `printenv` confirms. Effective for the next request after the container is up.
2. What reverts at once: `X-Webhook-Source` is ignored again; every delivery is verified with the
   company `webhookSecret`; intake pipelines start on it again; the grant routes answer 404;
   template install goes back to its earlier write path.
3. **Senders that already switched to a grant secret now get 401** (the router verifies only the
   company secret again). They must go back to the company `webhookSecret` (unchanged, fact 4);
   they may keep sending the header, it is ignored. This is why the window keeps the company
   secret stable and the senders' previous configuration at hand.
4. Grants stay harmless: `Company.config.intakeSources` is left as it is. With the flag off
   nothing reads it on `/hooks` (the grant secret is looked up only for a named source, which
   needs the flag), the company API never returns it (private by the redact allowlist), and
   company PATCH cannot write it. On a later re-activation the same grants are active again, so
   switched relays can reuse them. They are plaintext secrets (gap 1): if activation is abandoned
   for good, removing them is a separate data change (owner SQL, founder decision), not part of
   rollback.
5. Verify intake resumed, per affected company:
   - new `webhook.<event>` activity rows (one per verified delivery) after the rollback time;
   - new `runs` rows for the intake pipelines, e.g.
     `SELECT pipeline_id, count(*) FROM runs WHERE pipeline_id = ANY($ids) AND created_at > $rollback_time GROUP BY 1;`
     (read only; `$ids` from the inventory);
   - with the gate still on: `webhook.origin_gate` rows carry no `intakeSource` and no
     `intake_source_*` refusals after the rollback time; with the gate off no new origin_gate rows.
   - no 401 spike from switched senders (step 3), e.g. in the API log
     (`Invalid webhook signature`) or the providers' delivery logs.

## Follow-ups before release preparation (not done here)

- **Compose wiring** of `TRIGGER_ORIGIN_GATE` and `SOURCE_INTAKE_AUTH` (fact 1), default false.
- **Grant-ahead and dual-accept transition** (fact 2): let admins create grants while
  `SOURCE_INTAKE_AUTH` is off, and accept a delivery that names a granted source and is signed
  with its grant even while the flag is off (verified as today, starting what the company secret
  would start). Then senders switch first, the flag turns on with no gap, and rollback no longer
  causes 401s (step 3 of rollback disappears). Touches `webhook/router.ts`.
- Remaining design gaps of the feature itself stay in `intake-source.md`.

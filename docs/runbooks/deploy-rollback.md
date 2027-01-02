# Deploy and migration rollback runbook (QA-BRA-02)

Scope: how to roll back a Braavolabs release (API + UI images) and its Prisma
migrations, how to read the deploy script exit codes (including drift, 68), and
how to rehearse all of it on staging. Companion to
[`deployment-github-actions.md`](../deployment-github-actions.md) (release gates)
and [`scripts/deploy-platform.sh`](../../scripts/deploy-platform.sh) (the
orchestrator). This runbook changes no script, workflow, compose file or migration.

Status of this document (2026-12-01 revision of the 2026-11-14 original):

- Revised for the v0.2.6 release against `.github/workflows/deploy.yml`,
  `scripts/deploy-platform.sh` (1171 lines) and the migration folder at `main`
  `4542e30d`. Every `script NNN` / `deploy.yml NNN` line number below refers to
  that commit and was re-checked against it; they drift with every script change,
  so find the named function first and treat the number as a hint. The original
  was written at `main` `ec4482e`; sections 5, 9 and 10 still record what was
  measured or planned then and are marked as such.
- **Local rehearsal done** (throw-away Postgres, section 9) and the script's
  migration classifier was run in isolation (section 5). Evidence files are in
  a local, uncommitted scratch folder (not committed): `prova.sh`, `rehearse.sh`,
  `seed.sql`, `down-*.sql`, `connector-loss.sql`, `classify.sh`.
- **Staging rehearsal NOT done.** Steps are in section 10; the founder approves
  running them. Nothing here was run against production or real staging, and the
  deploy script itself was never executed.
- Time boxes marked `[ ... ]` are intentionally empty until the staging rehearsal.

## 0. Rollback in one paragraph, and the 2026-11-14 blocker (resolved)

**Rollback rule.** A release that fails *during* the deploy run rolls itself back
(exit 69/70, section 1); you do nothing but read the journal. A release that
passed health and turns out bad later is rolled back **forward**: revert commit
on `main` -> CI green -> normal merge -> a **new** `v*` tag (3a). Re-dispatching
the previous release's old tag is **not** a rollback: it runs that tag's own old
workflow and script, which stops with 68 (the old strict rule: variable must equal the server record,
and it no longer does) or, if the variable is forced to match, most likely 67
(that release's directory already exists and its inputs hash differs, script
858-859; read from the code, not exercised on the server). The only other path is the emergency SSH path (3b), which needs the founder.

Blocker history: on 2026-11-14 the migration classifier rejected
`20261114000000_connector_scope_audience` (exit 68, `migration requires manual
review`). That is **resolved**: `reviewed_connector_delta` (script 497) is
admitted from `migration_is_eligible` (612, call at 637) and the connector
migration shipped with v0.2.3 (2026-11-20). Section 5 keeps the original
measurement as history only.

## 1. How a release is shaped

| Piece | Where | Rollback relevance |
|---|---|---|
| Images | `ghcr.io/kocakkmustafa/braavolabs/{api,ui}@sha256:<digest>` | Deploys are by immutable digest (`API_IMAGE_REF`, `UI_IMAGE_REF`); tags (`vX.Y.Z`, `sha-<8>`, `latest`) are convenience only. Roll back by digest, never by `latest`. |
| Last-good record | Server: `/opt/braavolabs/releases/previous-good.json` (fields `release`, `previousRelease`, `tuple`, `api`, `ui`, `migrationDeltaSha256`, `result`) | **Describes the release that is currently deployed and healthy**, not the one before it: `write_previous_good` (script 756-762) writes the candidate's `release`/`api`/`ui` after a healthy cutover. Despite the name it is not the rollback target digest source for an already-successful release. |
| Record of the release before | `/opt/braavolabs/releases/<release-sha>/previous-good.before.json` (script 828, copied from `previous-good.json` before that release deployed, 849-850) and the journal fields `previousApi` / `previousUi` (script 198-199, 238) | These hold the **previous** release's `release`/`api`/`ui`. Use them to find the digests to roll back to. |
| Previous-good variable | GitHub repo variable `BRAAVOLABS_PREVIOUS_GOOD_COMMIT`, passed to the script as job env `PREVIOUS_RELEASE_COMMIT` (`deploy.yml` 192; it is not a workflow dispatch input) | Since BRA-096 (#282) it is only a **floor**, not the effective base. The workflow first runs `deploy-platform.sh --resolve-previous` (`deploy.yml` 225-229; script 1142-1170), which reads the server's `previous-good.json` and prints the effective previous release; the main flow then uses that value. Accepted when the server `release` equals the variable, or the candidate (idempotent re-run: the record's `previousRelease` then takes the server's place and must itself equal the variable or pass the four checks), or when **all four** hold: the server commit is known, the variable is its ancestor, it is an ancestor of the candidate, and a `v[0-9]*` tag points at it (1160-1163). Anything else exits 68 (section 6). The variable is **not** updated after a deploy and does not need to be; the main flow still compares against the resolved value (script 1126/1128, `previous release drift`). Only when the workflow file or script comes from a **pre-#282 tag** does the old rule apply (variable must equal the server `release`). |
| Journal | `/opt/braavolabs/releases/<release-sha>/transitions/NNNN-<STATE>.json` | One file per state (`CAPTURE_PREVIOUS`, `STAGE_RELEASE`, `MIGRATE_CANDIDATE`, `CUTOVER`, `VERIFY_TARGET`, `COMMIT_RELEASE`, `ROLLBACK_APPLICATION`). First place to look after a failed deploy. |
| Migrations | `packages/db/prisma/migrations/` (66 `migration.sql` as of `4542e30d`), run by `npx prisma migrate deploy` inside the candidate API image **before** cutover | Forward only. Prisma has no down migrations. |

Sequence. Local, in the workflow: `--resolve-previous` (exit 64-66 or 68, nothing
touched, read-only SSH) -> the main script's local step (`local_main`, script
1115: input and host checks, stage the release inputs and migration delta, SSH preflight, read the server record, drift check, transfer) -> remote
side, `remote_main` (script 814): lock (`flock`, exit 75) -> load
last-good -> verify delta contract and migration eligibility -> migrate
(`prisma migrate deploy`, exit 68 on failure) -> cutover
(`compose up -d --no-deps api ui`, 69) -> `verify_health` (90 s budget:
api/ui containers healthy, backup container running, three HTTPS 200 probes) ->
write the new last-good record.

**What the automatic rollback covers.** If cutover, health or the journal fails
after cutover, `fail_after_cutover` calls `rollback_application` (script 303-315; `fail_after_cutover` 317-323): it
rewrites the compose override to the digests recorded as `previous_api`/
`previous_ui`, brings api/ui back, re-verifies health, checks the running digests
equal them, restores the last-good file, and exits with the original code (69, 70
or 72). If the rollback itself fails the exit code is 71.

**What it does not cover: the database.** Migrations run before cutover and stay
applied; `rollback_application` neither reverts schema nor data. Staying safe
relies on the migrations being backward compatible (section 4), and that is
**not** true for everything the new code writes: a connector revoked under the
new code is *not* revoked for the old code (section 4, `connector_scope_audience`).
"Application rolled back" therefore does not mean "behaviour rolled back".

## 2. Exit codes

| Code | Name | Meaning | Action |
|---|---|---|---|
| 64 | input | Missing/invalid input (e.g. previous commit not 40-hex) | Fix the variable/secret; rerun. No server change. |
| 65 | host | Static check of the provided `known_hosts` file against `LIGHTSAIL_HOST_KEY_SHA256` failed (`validate_host_identity`, script 1000-1033: format, key type, fingerprint set). It does **not** detect a changed live host key | Stop. Do not bypass; fix the secrets after verifying the key out of band. |
| 66 | remote | SSH/remote failure, local cleanup failure, a **changed live host key** (strict host key checking makes ssh return 255, reported as `remote preflight failed`), **or the remote compose-identity check failed** (e.g. after a manual rollback, section 3c). The `--resolve-previous` step also exits 66 on SSH preflight, a failed read of the server record, or an unreadable record (`previous-good read failed`, `invalid previous-good release`, `invalid previous-good previousRelease`; script 1144-1154) before anything else runs; so does the main local step (1119-1124) | Read the local log; for the remote cause read the journal and `docker inspect` labels. The remote 66 is silent and does **not** roll the app back. |
| 67 | image | Image pull/identity verification failed (this includes the pre-cutover pull of any missing stack image, e.g. a new side-service image: `prepull_missing_images`, BRA-178; nothing was migrated or cut over), or this exact release is already recorded as `COMMIT_RELEASE success` | Check GHCR digest; use a new commit/tag for a re-release. A pre-#282 workflow re-run of an older release also ends here when the staged inputs hash differs from the existing release directory (script 858-859). |
| 68 | migration | Drift (including the four `--resolve-previous` messages: `server commit unknown`, `variable is not an ancestor of server release`, `server release is not an ancestor of candidate`, `server release has no v[0-9]* tag`; script 1160-1163), delta not additive / not reviewed, commit unavailable, the database is not the one a reviewed package expects (`reviewed package: refused reason=...`), **or** `prisma migrate deploy` failed | Sections 5a and 6. |
| 69 | cutover | `compose up` failed; app rolled back | Read journal; fix cause. |
| 70 | health rolled back | Candidate unhealthy; app rolled back | Read candidate container logs; fix forward. |
| 71 | rollback | Automatic rollback FAILED **or a pre-cutover safety check failed**: last-good record unreadable/invalid (`load_previous_good` needs `result: success`, 40-hex release, digest refs, images present locally), restore of the record failed, running digest not a valid digest ref (`load_previous_good` 739-754, restore 786-788, call sites 844-852, 875) | Page the founder; manual rollback (section 3b). Not always an outage: it can fire before anything was changed. |
| 72 | journal | Journal/last-good write failed | **Before cutover** (state transitions up to `CUTOVER pending`) there is no rollback: the script just exits 72 and nothing was cut over. **After cutover** the failure goes through `fail_after_cutover` and the app is rolled back (72, or 71 if that fails). Check which state the journal stopped at. |
| 73 | backup | The mandatory pre-migration `pg_dump` backup could not be taken or verified (BRA-123). The log has exactly one line `predeploy backup: failed reason=<dir\|disk\|dump\|timeout\|gzip\|size\|move\|digest>`. Fresh path only: the migration did not run, the live release is untouched, journal `MIGRATE_CANDIDATE rejected` with `migration: backup-failed`. The resume path never takes a backup and never ends in 73. | Fix the reason (e.g. free disk: at least 1 GiB and 3x the newest backup), then re-run the same job (same images) or push a new commit. Known limit: after 73, re-dispatching the **same commit with different image digests** ends in 67 until a person clears the stale state on the server. |
| 75 | lock | Another deploy holds the lock | Wait; never delete the lock file by hand. |

Log quirks: the *local* step prints `deploy-platform: <message>` for 64-68
failures (including `migration requires manual review` and `previous release
drift`, and the four `previous release drift: ...` variants from `--resolve-previous`). The *remote* step is silent on an eligibility rejection (script 914-918): it
writes the journal state `MIGRATE_CANDIDATE rejected` and exits 68 with no
message, so read `transitions/` on the server. `fail_after_cutover` is a shell
function name, not a log line; do not grep logs for it.

## 3. Roll back a release (images)

Prefer reverting through the normal pipeline (revert commit on `main` -> CI green
-> normal merge -> a **new** tag or a dispatch from `main`), because the script
then re-verifies CI, digests and the migration delta. Manual SSH rollback is the
emergency path. Production deploys need the founder's approval in his own words.

**Rolling back = revert on `main` + a new release. It is never re-publishing an
older tag.** If v0.2.6 is bad, the way back is a revert commit and v0.2.7; do not
dispatch the `v0.2.5` ref again. Why (read from the code, not exercised on the
server): `workflow_dispatch` runs the workflow file of the selected ref, so the
old tag runs its own pre-#282 `deploy.yml` and script, with no resolver. The server
record now says `release` = v0.2.6, which no longer equals the variable, so the
old strict check ends in 68 (`previous release drift`, script 1128 in that code).
If someone forced the variable to match, the run would most likely stop at 67,
because the old release directory already exists and its recorded inputs differ
(script 858-859); that 67 only applies if the range between the forced previous commit and the candidate contains no migration change (true for v0.2.5/v0.2.6, which carry none), otherwise the local step stops earlier with 68. Either way nothing changes on the server and you have not rolled back. Side effect to know: the image build job of such a run pushes the old build with the `latest` tag (`deploy.yml` 99-105, 115-120); deploys use digests, never `latest`, so serving is unaffected.

### 3a. Normal path

1. Identify the release to return to: `git log` on `main`, or the server files in
   section 1 (record of the release before).
2. `git revert` the offending merge on a branch, PR, CI green, normal merge.
3. Push a **new** `v*` tag on the revert commit (never an existing one), or
   dispatch Build & Deploy from `main` (production only; the `staging` choice
   was removed by BRA-123, see section 8). Both run `main`'s workflow and
   the #282 resolver.
4. Before tagging, confirm the resolver will accept the base (section 6): the
   server record's `release` must carry a `v[0-9]*` tag (so that tag must still
   exist), be an ancestor of the revert commit, and the variable
   `BRAAVOLABS_PREVIOUS_GOOD_COMMIT` must be its ancestor (or equal). The variable
   does **not** have to equal the server record any more; it may stay at an
   older release.
5. A revert that contains an older additive migration set is fine; a revert never
   removes migrations, so the database keeps the extra schema.

### 3b. Emergency path (server)

Digest source, in order of preference (read-only):

```bash
ssh <deploy-user>@<host>
sudo cat /opt/braavolabs/releases/previous-good.json                       # current release R1: api/ui are R1's digests
sudo cat /opt/braavolabs/releases/<R1-sha>/previous-good.before.json       # previous release R0: release/api/ui are the rollback target
sudo grep -h -o '"previousApi":"[^"]*","previousUi":"[^"]*"' /opt/braavolabs/releases/<R1-sha>/transitions/*.json | head -1   # same, from the journal
docker image inspect <R0 api digest ref> <R0 ui digest ref> >/dev/null     # both images must still exist locally
ls /opt/braavolabs/releases/<R0-sha>/input/ENV/compose.prod.yaml /opt/braavolabs/releases/<R0-sha>/compose.digest-override.yaml
```

Bring api/ui back **through R0's own release directory**: its compose file and
its own digest override already exist from R0's deploy, name R0's digests, and
make the containers carry R0's compose labels (which `verify_compose_identity`
checks later, section 3c). The script's `compose` is a bash function (127-130); the
equivalent full commands, with R0's paths, are:

```bash
R0=/opt/braavolabs/releases/<R0-sha>
# <-f each further file of the API's label>: see "The third file" below; leave it out only when the label has two entries
sudo docker compose -p env --env-file /opt/braavolabs/app/.env \
  -f $R0/input/ENV/compose.prod.yaml -f $R0/compose.digest-override.yaml <-f each further file of the API's label> \
  up -d --no-deps api ui
sudo docker compose -p env --env-file /opt/braavolabs/app/.env \
  -f $R0/input/ENV/compose.prod.yaml -f $R0/compose.digest-override.yaml <-f each further file of the API's label> \
  --profile backup up -d --no-deps postgres-backup
```

`--no-deps` keeps compose away from the database container. After the return stop
`aicos-backup-offsite` when R0's compose file does not know it.

**The third file.** The running API can carry a host override: a third (or later) entry in
its `com.docker.compose.project.config_files` label. The protected signing override is such a
file. It lies in the root account's home (somewhere below `/root`, beside its key), not in a
release directory and not below `/opt/braavolabs`. Take the exact path from the label, never
from memory, and do it **before** the first `up`:

```bash
sudo docker inspect -f '{{ index .Config.Labels "com.docker.compose.project.config_files" }}' aicos-api
```

- Add every entry after the second with a further `-f`, in the same order, to **both**
  commands. Without it the API starts without its signing setting, and no error says so.
- Run both commands with `sudo`: only root can read a file below `/root`. Without it compose
  stops with `permission denied` and changes nothing.
- Do not open, print, copy or move the file, and do not change its rights to get past an error.
- The deploy script does all this itself: it reads the label, accepts such a file only when it
  and every folder up to `/root` belong to root with no right for group or others, and passes it
  to every compose call, also on its own way back. A refusal prints
  `host override refused check=<word>` and ends in exit 66 before any migration or container change. A word
  that begins with `shape` means the file is not in the one form the script reads (`override_shape_ok`, the rest of the
  word names the rule); `place` means it lies in another folder; `dollar` means a
  bare `$`, which compose would answer with a warning that names a piece of the value.

A plain `docker compose up` without `-p env` and both `-f` files opens the wrong
project and can recreate or orphan containers. On production, `up` recreates the
running api/ui: a live change that needs the founder's approval. If R0's release
directory is gone, there is no clean way back through the script's identity
rules; stop and ask the founder.

Image-by-tag fallback (only if every record is lost): resolve the last good
`vX.Y.Z` tag with `docker buildx imagetools inspect
ghcr.io/kocakkmustafa/braavolabs/api:<tag>` and use the `@sha256:` form, never
`:latest`. This is **not portable into the script's world**: containers started
from a hand-made override carry labels the script does not recognise, so the next
deploy stops at exit 66 until the host is reconciled (3c). Use it only to restore
service, then reconcile.

**Pairing grants first.** An API refuses to start pairing when `aicos_pairing` holds rights it
does not know. Before going back to a version older than schema batch 5, run the undo
lines in the header of `packages/db/scripts/artifact-review-grants.sql` as owner (only when that
script was run); before a version that knows that batch but not `ARTIFACT_REVIEW_WORDS`, only the two lines
named there for the words. The lines for the Telegram gate stand in `telegram-gate-grants.sql`. Before going
back to a version older than schema batch 6, run the undo line in the header of
`phone-installation-grants.sql` (only when that script was run).

**A migration stopped by a lock.** Prisma may only say `current transaction is aborted`; the cause (`canceling statement
due to lock timeout`) stands in the PostgreSQL log.

### 3c. After a manual rollback: the next deploy stops with exit 66, silently

`remote_main` runs `verify_compose_identity` (script 137-230, called at 876) before it
reaches the cutover/rollback logic. After a manual rollback to R0 while the
record still describes R1:

- the containers carry R0 (or hand-made) compose labels and R0 digests, but the
  record and R1's journal say R1 is running; `verify_compose_identity` fails and
  the script exits **66 right there**. The remote step prints nothing; the host
  is **left running R0**. `rollback_application` (call at 902) is not reached (it
  only runs after the identity check passes). The same failure occurs if the
  containers were recreated with hand-made override paths (labels must equal
  `<release>/input/ENV/compose.prod.yaml,<release>/compose.digest-override.yaml`,
  followed only by the host overrides of 3b).
- Copying R0's record over `previous-good.json` alone does **not** fix it while
  the containers are still labelled for R1 or for hand-made files: the "clean
  previous release" case (221-227) needs the labels to point at the recorded
  release's directory, that release's journal to be `COMMIT_RELEASE success`, and
  the running digests to equal that journal. It fails with R1-labelled
  containers.

Ways out (founder decision; neither is routine):

1. Undo the manual rollback: recreate api/ui from **R1's** directory (the 3b
   commands with `R0=` pointing at R1's release path) so labels and digests agree
   with the record, then deploy normally with a revert commit (3a).
2. Make everything agree on R0: recreate api/ui from **R0's** directory (the 3b
   commands: R0 labels and digests), then install R0's record, then set
   `BRAAVOLABS_PREVIOUS_GOOD_COMMIT` to R0's `release` (only needed when the
   variable would otherwise not be an ancestor of R0, section 6). Install the record with
   the script's own safeguards, not a bare `cp`: hold the deploy lock
   (`/opt/braavolabs/deploy.lock`, taken by `remote_main` at 837-838), write atomically
   (temp file in the same directory, sync, rename, as `atomic_file` 92 does),
   and make sure no deploy is running or queued (Actions idle):

   ```bash
   sudo flock -n /opt/braavolabs/deploy.lock -c '
     cp -p /opt/braavolabs/releases/previous-good.json /opt/braavolabs/releases/previous-good.json.pre-rollback &&
     cp -p /opt/braavolabs/releases/<R1-sha>/previous-good.before.json /opt/braavolabs/releases/previous-good.json.tmp &&
     sync /opt/braavolabs/releases/previous-good.json.tmp &&
     mv -f /opt/braavolabs/releases/previous-good.json.tmp /opt/braavolabs/releases/previous-good.json &&
     sync /opt/braavolabs/releases'
   ```

   `flock -n` exits non-zero if a deploy holds the lock; do not wait for it or
   remove the lock file. Never write a new JSON by hand: `load_previous_good`
   rejects anything not shaped exactly like a script-written record.

Neither way-out has been exercised; both come from reading the code. S5b
rehearses way-out 2 before anyone relies on it on production.

Re-releasing the same commit R1 later fails with exit 67 if its journal already
says `COMMIT_RELEASE success`; use a new commit. The same holds, in a different
form, for an older tag R0: re-publishing it is not a way back (section 3 intro).

## 4. Migration rollback strategy

Rule: **fix forward; do not run down SQL in production.** Prisma has no down
migrations and `migrate deploy` only moves forward. Additive changes are
backward compatible for *reading*: the previous image does not read the new
columns/tables, so rolling back the application leaves harmless extra schema.

To go back to the state before a bad migration, restore the release's oldest
pre-migration dump: `backup-restore.md` section 4, step 1 ("pre-migration dump").
A later release's deploy can delete that dump, so if a bad migration is suspected,
copy it out of the retention folder at once.

Down SQL is for staging/local rehearsal, or a founder-approved planned
production change with a fresh database backup. Dropping a column destroys data
written since the migration (measured in section 9).

Per recent migration. The down SQL below is **not in the repository** (no files
were added to `migrations/`); these blocks reproduce what was rehearsed. Run
each in one transaction, newest migration first.

| Migration | Adds | App-only rollback | Data lost by down SQL | Notes |
|---|---|---|---|---|
| `20261108000000_job_lifecycle` | enums `JobState`, `ResultStatus`; 10 columns on `runs`; table `job_receipts` (RLS policy); indexes | Safe for availability. Old code ignores them; nothing reads them while `JOB_STATE_DUAL_WRITE` is off. | All `job_receipts` rows; `runs.state`, `idempotency_key`, `retry_count`, `tenant_id`, ... written since | Turn `JOB_STATE_DUAL_WRITE` off first (`/api/v1/ops/flags`). Backfill is idempotent. Brief `ACCESS EXCLUSIVE` lock on `runs`. |
| `20261108010000_approval_exact_action` | `approvals.nonce/action_hash/consumed_at/tenant_id`; `runs.job_budget`; unique index `approvals_nonce_key`; index `approvals_run_id_action_hash_idx` | Safe for availability while `EXACT_ACTION_APPROVAL` is off and no run carries a `job_budget`. | Consumed-nonce history, action bindings, `job_budget` | **Never drop with `EXACT_ACTION_APPROVAL` on:** removing `nonce`/`consumed_at` re-opens approval replay. Turn the flag off, keep the columns. |
| `20261114000000_connector_scope_audience` | `tenant_connectors.scopes` (default `{}`), `audience`, `revoked_at` | **Not safe for security behaviour.** Old code ignores `revoked_at`/`scopes`/`audience`, so a connector revoked under the new code is treated as **active** again, and scope/audience limits stop applying. | Scope restrictions, audience binding, revocation timestamps (measured) | Automatic rollback (section 1) does not address this. Before rolling the app back past this migration, list `revoked_at IS NOT NULL` connectors and disable/rotate their credentials by hand. Do not drop the columns in production; prefer fix-forward. |

```sql
-- down 3: 20261114000000_connector_scope_audience
BEGIN;
ALTER TABLE "tenant_connectors" DROP COLUMN "scopes", DROP COLUMN "audience", DROP COLUMN "revoked_at";
COMMIT;

-- down 2: 20261108010000_approval_exact_action
BEGIN;
DROP INDEX "approvals_run_id_action_hash_idx";
DROP INDEX "approvals_nonce_key";
ALTER TABLE "approvals" DROP COLUMN "action_hash", DROP COLUMN "consumed_at", DROP COLUMN "nonce", DROP COLUMN "tenant_id";
ALTER TABLE "runs" DROP COLUMN "job_budget";
COMMIT;

-- down 1: 20261108000000_job_lifecycle
BEGIN;
DROP TABLE "job_receipts";
DROP INDEX "runs_tenant_id_state_idx";
DROP INDEX "runs_tenant_id_idempotency_key_key";
ALTER TABLE "runs" DROP COLUMN "deadline", DROP COLUMN "evidence_ref", DROP COLUMN "heartbeat_at", DROP COLUMN "idempotency_key", DROP COLUMN "plan_version", DROP COLUMN "result_status", DROP COLUMN "retry_count", DROP COLUMN "state", DROP COLUMN "tenant_id", DROP COLUMN "workspace_id";
DROP TYPE "JobState";
DROP TYPE "ResultStatus";
COMMIT;
```

Bookkeeping: after down SQL, `_prisma_migrations` still lists the migration as
applied and Prisma will not re-apply it. To re-run it on a **rehearsal** database,
delete its row (section 10, S9). Never do this in production; there, fix forward
with a new migration.

## 5. Will the deploy script accept the recent migrations? (measured 2026-11-14; HISTORY)

**Status 2026-12-01: this section is a record of the 2026-11-14 measurement at
`ec4482e`, not a current verdict.** The connector blocker below no longer exists:
`reviewed_connector_delta` (script 497) is called from `migration_is_eligible`
(612; connector call 637, job-lifecycle call 644) and the connector migration is
live since v0.2.3. Still true today: each reviewed exception admits **exactly**
its own delta and is tied to a specific baseline, and the generic additive rule
(script 686-697) still only matches unquoted `[A-Z_][A-Z0-9_]*` identifiers, so a
Prisma-generated migration with quoted identifiers is **not** admitted by the
generic rule and needs a reviewed entry through a PR. To learn whether the next
release's delta is admitted, run the classifier against the real
previous/candidate pair as described below; do not infer it from this table. The
tree now holds 66 `migration.sql` files.

The classifier (`migration_is_eligible`, then at ~478-545, now 612-700) was run in isolation, local
only, with a harness that sources the script's functions without executing it
and rebuilds the staged inputs exactly as `stage_release_inputs` does (no server,
no deploy). Harness: `classify.sh` in the local, uncommitted rehearsal folder.

| Case (previous -> candidate) | Delta | Result | Exit |
|---|---|---|---|
| `d29e432` -> `main` (connector only) | `connector_scope_audience` | **REJECT** | local `die 68 migration requires manual review` |
| `ea61abc^` -> `main` (all three) | job_lifecycle, approval_exact_action, connector | **REJECT** | 68 |
| `6846ab7^` -> `main` (connector only) | connector | **REJECT** | 68 |
| `ea61abc^` -> `d29e432` (the two job migrations, 55-file tree) | job_lifecycle, approval_exact_action | **ACCEPT** | 0 |
| connector case with the double quotes stripped from the SQL (diagnostic only) | connector | ACCEPT | 0 |

Cause: the generic additive rule matches identifiers with `[A-Z_][A-Z0-9_]*`
(then ~532-537, now 688-693); Prisma writes `ALTER TABLE "tenant_connectors" ADD COLUMN ...` with
quoted identifiers, which that pattern does not match. Nothing else in the
connector SQL trips it (it has no `NOT NULL`, `UNIQUE`, `REFERENCES`, ...).
Consequence at the time: the deploy carrying it stopped at exit 68 until a reviewed
exception for the connector migration was added to the script (PR, founder
review); that was done (see the status note above).

Job-lifecycle exception (state at `ec4482e`): `reviewed_job_ux_delta` (then ~425-457, now 463) requires the delta
to be **exactly** the two job files and the whole migration tree (`migration.sql`
files, sorted) to hash to `REVIEWED_JOBUX_MIGRATION_TREE_SHA256`, which was pinned
for 55 files. At `ec4482e` the folder had **56** `migration.sql` files (66 today) (tree hash
`b875ef09...`, pin `7120cc9c...`), so the exception cannot match at `main`: if
the job migrations are still undeployed, the pair is rejected too (the connector
file also breaks the exact two-file delta). If production already runs the two job
migrations, only the connector delta remains and it is rejected as above.

### 5a. A reviewed package (the migrations after v0.2.13)

`scripts/deploy-platform.sh` admits them as one package (`REVIEWED_AFTER_V0213_*`): exactly the listed files
with their hashes, all added, against release v0.2.13, inside the exact migration tree. **Every migration
merged later makes the entry stale**, and the deploy stops with 68 before anything is sent. Then compute it
anew at the commit to be released, have it reviewed, and raise the three numbers in the package test:

```bash
V=ad1952cbcf43c782402ed5fa9409a2fb3406cf8f; D=packages/db/prisma/migrations
git diff --name-status $V HEAD -- $D | grep -v '^A'        # prints nothing: no old file was changed
git diff --name-only $V HEAD -- $D | LC_ALL=C sort | xargs sha256sum                       # the list
find $D -type f -name migration.sql -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum   # the tree
```

On the server, before the dump and before any change, the script also reads which migrations the database has
(`reviewed_package_database`). It goes on when all older ones are in, then none or the first ones of the
package, nothing else, and no index is invalid. Otherwise: exit 68, journal `MIGRATE_CANDIDATE rejected` with
`migration: database-not-expected`, and one line `reviewed package: refused reason=...`:

| Reason | Meaning | Action |
|---|---|---|
| `database-read` | the database did not answer within 30 s, or has no record of migrations | look at the postgres container; rerun |
| `database-state` | an older migration is missing, an unknown one is there, or the package has a gap | compare the record with the release (probe mode `rls-readout`); change nothing by hand before the cause is known |
| `invalid-index` | an index build was stopped; a second try would pass over the broken index | `DROP INDEX CONCURRENTLY <name>` as the owner, then rerun |

**Take a quiet hour.** A migration waits about 3 s for a lock. A transaction that stays open longer on a table it
needs (a dump, a long job, a forgotten session) stops the run there, also in the middle of the package. Before the
start, look twice, half a minute apart, that `pg_stat_activity` shows no transaction open for more than 3 s.

**Way back.** Before the cutover nothing has to be undone: the old images run on, also on a schema that holds
some or all of the new migrations. After it: section 3 (images back, schema stays). One migration stopped
(lock not given, for example): those before it stay in; drop an invalid index first, then `prisma migrate
resolve --rolled-back <name>` (a founder decision), then rerun the job: it goes on from that file. Restoring
the dump loses data and is the last resort.

## 6. Drift (exit 68) and other migration-stage failures

Drift: the base release the workflow resolved from the server record is not
acceptable (`previous release drift`, nothing touched). Two stages can say it:

- **`--resolve-previous`** (workflow step before the deploy, script 1142-1170;
  read-only). Variable = `BRAAVOLABS_PREVIOUS_GOOD_COMMIT`, server = the record's
  `release` (or its `previousRelease` when the record already is the candidate).
  Stops with 68 and one of these messages:
  - `previous release drift: server commit unknown` (1160): the server release is
    not a commit in the runner's checkout.
  - `... variable is not an ancestor of server release` (1161): the variable
    points somewhere that is not behind the server release (wrong 40-hex, other
    branch, or the server is older than the variable).
  - `... server release is not an ancestor of candidate` (1162): the candidate is
    not a descendant of what runs. This is what a deploy of an **older ref**
    (a rollback by re-tagging) would hit with the new workflow.
  - `... server release has no v[0-9]* tag` (1163): the running release was never
    tagged (hand or `main` dispatch deploy); tag it or deploy an ancestor first.
  - It exits 66 (not 68) when the record cannot be read or is malformed (section 2).
  When the server release equals the variable nothing is printed and the variable is
  used. When it differs but passes all four checks the log shows
  `previous release resolved from server record (variable=<sha> server=<sha>)` on
  stderr (1164-1165) and the run continues; that line is the proof #282 took over.
- **Main local flow** (script 1126/1128): the same `previous release drift` with no
  suffix, only if the record changed between the resolver and the main step (or
  the old pre-#282 workflow is running, where this is the only check and the
  variable must equal the server `release`).

Steps:

1. Read the server record (read-only): `ssh <deploy-user>@<host> sudo cat
   /opt/braavolabs/releases/previous-good.json`; note `release`, `previousRelease`.
2. Read the repo variable `BRAAVOLABS_PREVIOUS_GOOD_COMMIT`, and `git tag
   --points-at <release>` for the server release.
3. Interpret:
   - Server `release` == variable: not drift; check the other causes below.
   - Server `release` == the commit being deployed (idempotent re-run): the
     record's `previousRelease` takes the server's place in the checks; 67 follows
     if that release is already `COMMIT_RELEASE success`.
   - Server `release` is a newer, tagged release and the candidate descends from
     it: normal. No variable update is needed (it stays a floor).
   - Server `release` is older/unknown, untagged, or not behind the candidate
     (hand deploy, rollback to R0, deploy of an older ref): stop; find the
     running release (`curl https://api.braavolabs.com/health`, `commit`) before
     changing anything; see 3 intro and 3c. The way forward is a new commit on
     `main`, not a lower ref.
4. Other 68 causes:
   - `migration delta is not additive/modified SQL`, `migration requires manual
     review`, `migration discovery and manifest differ` (local, printed): the delta
     is not admitted (section 5). Do not weaken the check; add a reviewed entry
     through a PR.
   - Remote eligibility rejection: **silent**; only the journal
     `MIGRATE_CANDIDATE rejected`.
   - `previous release commit unavailable` / `candidate release commit unavailable` (script 1055-1056): checkout depth (`fetch-depth: 0` is
     set) or a force-pushed/garbage-collected commit.
   - `prisma migrate deploy` failed: Postgres rejected the migration; nothing was
     cut over (`MIGRATE_CANDIDATE failed`). Check `_prisma_migrations` for a failed
     row before retrying; `prisma migrate resolve` is a founder decision (not
     exercised here). A failed `CREATE INDEX CONCURRENTLY` leaves an INVALID index
     under its name and `IF NOT EXISTS` then skips the build, so drop it with
     `DROP INDEX CONCURRENTLY` before the retry. List such indexes with
     `SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;` (expected: none).
     `migrate deploy` runs all files on one connection, so such a build inherits
     the last `SET lock_timeout` / `statement_timeout` of the files before it
     (measured: 3s and 30s): on a large table it can be cancelled after 30 s, and
     a transaction older than 3 s can cancel it too. Rehearse its time on a copy
     of the size of the live table; build it by hand with `CONCURRENTLY` under the
     same name beforehand if it needs longer (`IF NOT EXISTS` then skips it).

## 7. Verification commands

```bash
# 1. Which commit runs. /health returns status, timestamp, commit, version.
curl -fsS https://api.braavolabs.com/health        # expect {"status":"ok",...,"commit":"<release sha>","version":"..."}
curl -fsS https://api.braavolabs.com/api/v1/health # same handler

# 2. Feature flags (platform admin only; admin bearer token, not stored here).
curl -fsS -H "Authorization: Bearer $ADMIN_TOKEN" https://api.braavolabs.com/api/v1/ops/flags
#   JOB_STATE_DUAL_WRITE and EXACT_ACTION_APPROVAL; non-admins get 403 (expected)

# 3. Web
curl -fsS -o /dev/null -w '%{http_code}\n' https://www.braavolabs.com/      # 200
curl -fsS -o /dev/null -w '%{http_code}\n' https://app.braavolabs.com/login # 200

# 4. Server state (read-only)
ssh <deploy-user>@<host> 'sudo cat /opt/braavolabs/releases/previous-good.json; docker ps --format "{{.Names}} {{.Status}}" | grep aicos'
```

`commit`/`version` come from `getReleaseInfo()` in
`packages/api/src/lib/release-info.ts` (commit baked in via the `RELEASE_COMMIT`
build arg). These URLs are production; for a separate staging host substitute its
hostnames, but see section 8.

## 8. Staging is not proven isolated (precondition for section 10)

> BRA-123: the `staging` choice no longer exists in `deploy.yml`; dispatch and tag
> deploys always use the `production` environment. The notes below remain as the
> reason, and as the precondition for any future separate staging host (which
> needs its own workflow, credentials and probes).

- Before BRA-123, `deploy.yml` only switched the GitHub *environment* (and so the
  secrets) for `staging`; the script itself targets `/opt/braavolabs` and calls
  the host it is given.
- `verify_health` (script 271-301; URLs at 291-293) probes **production** URLs
  (`api/www/app.braavolabs.com`) regardless of the target. A staging run
  therefore would judge success or failure on production endpoints. The
  `staging` choice was removed because it could not be assumed isolated; any
  future staging host must first prove separate environment credentials and host
  identity before a run is treated as non-production. If staging resolved to the
  production host, a "staging" rehearsal would be a production deploy and must
  not be run.
- **A staging green (or red) is valid evidence only if a separate staging host
  with its own credentials is proven.** Even then, the three HTTPS probes
  (`api/www/app.braavolabs.com`) check production, not the staging host; only the
  container health checks (api/ui healthy, backup running) are about the staging
  host. A staging "healthy" therefore means "staging containers healthy AND
  production answers 200", and a production outage fails a staging run. Record
  this limit next to every staging result.
- Consequence for failure rehearsals: you cannot simulate an unhealthy release by
  blocking a "staging health URL", because there is none. Use S7 below.

## 9. Local rehearsal (done 2026-11-14)

Environment: macOS, PostgreSQL 18.6 (Homebrew), throw-away cluster (`initdb`,
unix socket, port 55432, scratch dir only). Docker CLI present, not used.
`prisma` was not installed in the worktree, so migrations were applied with
`psql -f migration.sql` in lexical order (same SQL `migrate deploy` runs, but
without `_prisma_migrations` bookkeeping or the deploy script). Dataset: 20,000
`runs`, 5,000 `approvals`, 50 `pipelines`, 1 tenant, 1 company. Evidence:
`{prova.sh,rehearse.sh,seed.sql,down-*.sql,connector-loss.sql}`
and the console output of those scripts (not committed).

| Step | Result | Time |
|---|---|---|
| Baseline: 53 older migrations from empty DB | all applied | 0.61 s |
| `20261108000000_job_lifecycle` (backfill 20,000 runs) | ok; `runs.tenant_id` set 20,000/20,000 | 0.18 s |
| `20261108010000_approval_exact_action` (backfill 5,000) | ok; `approvals.tenant_id` 5,000/5,000 | 0.09 s |
| `20261114000000_connector_scope_audience` | ok | 0.01 s |
| Down SQL, connector | columns gone | 0.01 s |
| Down SQL, approval | ok; 5,000 approvals kept | 0.01 s |
| Down SQL, job_lifecycle | ok; 20,000 runs kept; `job_receipts` gone | 0.01 s |
| Re-apply the three after down SQL | ok (here the `psql` path has no bookkeeping row) | 0.18 + 0.10 + 0.01 s |
| Data-loss probe: connector with `revoked_at` set, then down SQL | row kept, **`revoked_at` value lost** | n/a |

The seeded `tenant_connectors` rows failed on a foreign key in the first seed
pass; the connector row was recreated explicitly in `connector-loss.sql`, so the
connector rows in the main table above were empty. The data-loss probe is the
only connector data measurement.

Shows: the three migrations are additive and re-appliable on a scratch database;
times are tiny-dataset, laptop figures and say nothing about production lock
time. Does not show: the deploy script, Prisma bookkeeping, production-size
locks, the 90 s health window, image rollback, `/health`, `/ops/flags`.
**Local rehearsal of the deploy script was not done: no staging-like host.**

## 10. Staging rehearsal (after founder approval)

Preconditions (all must hold, otherwise do not start): section 8 satisfied
(separate staging host and credentials proven, host key verified); recent staging
DB backup; the staging server record's `release` is tagged `v*` and
`BRAAVOLABS_PREVIOUS_GOOD_COMMIT` is equal to it or its ancestor (section 6; since
#282 equality is no longer required); the candidate's migration delta checked
against the classifier (section 5; a delta the script does not admit stops at 68,
which is itself a useful S-step: record it); operator has SSH and an admin token. Record every time; paste real output next to it.

| # | Step | Command | Expected | Time |
|---|---|---|---|---|
| S0 | Baseline | `curl -fsS https://<staging-api>/health`; `ssh <staging> sudo cat /opt/braavolabs/releases/previous-good.json` | `status:ok`; record release R0 and its api/ui digests | [ ... ] |
| S1 | Drift check | compare R0 with the repo variable; `git tag --points-at <R0>`; `git merge-base --is-ancestor <variable> <R0>` | variable equals R0 or is its ancestor; R0 carries a `v*` tag | [ ... ] |
| S2 | Deploy candidate with the newest migration | Build & Deploy on the release commit (the `environment=staging` input was removed by BRA-123; this step needs a separate staging workflow first, section 8) | green; exit 0 (or 68 if the migration delta is not admitted, section 5: record it and stop). Valid as staging evidence only with a proven separate host; probes hit production (section 8) | [ ... ] total; migrate [ ... ]; health [ ... ] |
| S3 | Journal | `ssh <staging> sudo ls /opt/braavolabs/releases/<sha>/transitions/` | `CAPTURE_PREVIOUS`, `STAGE_RELEASE`, `MIGRATE_CANDIDATE`, `CUTOVER`, `VERIFY_TARGET`, `COMMIT_RELEASE` all complete | [ ... ] |
| S4 | Verify new release | section 7 commands (staging hostnames) | `commit` == candidate; flags as intended | [ ... ] |
| S5 | Application rollback, normal path | revert PR merged, then a **new** tag / dispatch from `main` (3a; never the old R0 tag) | the revert release runs; `commit` == the revert commit; the running images behave as R0; the log shows the resolver line if variable != server record; last-good record consistent | [ ... ] |
| S5b | Application rollback, emergency path | 3b with digests from `previous-good.before.json`, via R0's release directory | `commit` == R0. Then, **before** reconciling, dispatch a deploy and record the expected result: remote exit 66, silent, host stays on R0, no auto-restore (3c). Then apply way-out 2 (locked, atomic record install; variable only if it is not an ancestor of R0) and dispatch again from `main`: preflight should now pass, provided R0 is tagged `v*` and the candidate descends from it (section 6). Record anything that differs from 3c | [ ... ] |
| S6 | Schema left in place | `psql` staging: `\d tenant_connectors` | new columns present; old release serves traffic | [ ... ] |
| S7 | Forced failure (do NOT block URLs: health probes prod, section 8) | dispatch a candidate whose api container healthcheck fails (throw-away branch, staging only) | exit 70; running digests == R0; journal `ROLLBACK_APPLICATION restored`. Staging-only validity as in section 8 (the 3 HTTPS probes are production) | [ ... ] |
| S8 | Drift 68 | set the staging variable to a wrong 40-hex value, dispatch, then restore | exit 68 from `--resolve-previous`: `previous release drift: variable is not an ancestor of server release`; last-good record unchanged | [ ... ] |
| S9 | Down SQL on staging (backup taken) | the section 4 down SQL, newest first, each in a transaction; **then**, to allow re-application: `DELETE FROM _prisma_migrations WHERE migration_name IN ('20261114000000_connector_scope_audience','20261108010000_approval_exact_action','20261108000000_job_lifecycle');` for the migrations that were dropped | rows kept; columns gone; lock/duration measured | [ ... ] |
| S10 | Forward fix | redeploy candidate (S2) | exit 0; `migrate deploy` re-applies; schema consistent | [ ... ] |

Summary box:

- Date / operator: `[ ... ]`
- Staging release before / after / after rollback: `[ ... ] / [ ... ] / [ ... ]`
- Application rollback time (S5, S5b): `[ ... ]`
- Automatic rollback time (S7): `[ ... ]`
- Down SQL duration on staging data (S9): `[ ... ]`
- Surprises / corrections to this runbook: `[ ... ]`

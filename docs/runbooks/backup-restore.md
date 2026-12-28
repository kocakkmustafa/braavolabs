# Database backup and restore runbook (BRA-007)

Scope: what the database backup is today, how to restore it, what a restore does
and does not bring back, and the numbers measured in a local drill. Written from
`ENV/compose.prod.yaml` (service `postgres-backup`) and
`scripts/deploy-platform.sh`. Nothing here touched production; the drill ran on a
throwaway local database with `packages/db/scripts/backup-restore-drill.sh`.

## 1. What exists

| Fact | Source |
|---|---|
| A dump loop in its own container: `pg_dump --no-owner --no-acl \| gzip`, then `gzip -t`, written as a `.part` file and renamed. Plain SQL, one database. | `ENV/compose.prod.yaml` `postgres-backup` |
| One dump when the container starts, then one per loop of dump time plus 86400 s. A restart of the container resets the clock. | same, `sleep 86400` |
| The deploy script runs the migration first, then cutover, then `compose --profile backup up -d --no-deps postgres-backup-offsite postgres-backup`. `up -d` starts the container only if it is absent or its configuration changed; a container that is already running keeps its own schedule. The nightly container itself takes no dump around a deploy; instead the deploy script takes its own mandatory pre-migration dump (BRA-123, see section 2). A release that changes the backup service's definition or environment recreates the container, and its first dump then comes after that release's migration. The script's resume path does not start it at all. The release health check requires the `aicos-backup` container to be running, and the rollback path also runs `up -d postgres-backup`. | `scripts/deploy-platform.sh` (migrate, cutover, backup start) |
| Local retention: files older than `BACKUP_RETENTION_DAYS` (default 14; `find -mtime`, so about 15 days) are removed from the named volume `postgres_backup_data`, i.e. from the same host as the database, but only **after a verified new dump**, and the newest `BACKUP_KEEP_MIN` (default 7) files are always kept. Before PR #290 (merge `f7321d1f`) the cleanup ran every loop whether or not the dump succeeded, so 15 days of silent dump failures left no local file; a server running a compose file from before that merge still behaves that way until the backup container is recreated by a release that carries it. The compose file sets no retention rule on the S3 side (a bucket lifecycle rule may exist; not knowable from the repository). | compose |
| Off-site copy to S3 by the separate `postgres-backup-offsite` service, only when `BACKUP_S3_BUCKET`, `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` are set; the tool comes from a pinned image (nothing is installed at start-up), a failed upload raises an alarm (see section 6) and the local copy stays. Whether it is configured in production is not knowable from the repository (read it from the server: BRA-008). | compose |
| A failed dump is logged (`ERROR: backup creation failed`) and the loop sleeps until the next day. Nothing alerts on it. | compose |
| Integrity: the script sets `pipefail`, so a failing `pg_dump` fails the step, and `gzip -t` checks that the file is a valid gzip. Nothing checks that the SQL restores. (That `sh` in the alpine image honours `pipefail` was not verified, and `scripts/backup-service.test.mjs` runs the script body under `bash`, so the failure-path tests, `gzip -t` included, do not prove the alpine `sh` behaviour.) | compose |

## 2. Recovery point and time (what the numbers mean)

- **RPO (data you can lose): up to 24 h** (a loop is dump time plus 86400 s), plus
  whatever time passed since the last *successful* dump if dumps have been failing
  silently. Off-site copies are as old as the last upload.
- **A dump is taken before every migration (BRA-123).** On the fresh deploy path the
  script takes a `pg_dump` into `/opt/braavolabs/predeploy-backups` (mode 0700, same
  server and disk as the database, never copied off-site) before `prisma migrate
  deploy`; if it cannot be taken or verified the deploy stops with exit 73 and
  nothing is migrated. Every fresh run takes a NEW dump (an earlier dump is never
  reused, whatever its age); the newest three are kept, plus the OLDEST verified
  dump of the release being deployed right now (normally at most four files remain;
  if the server clock has gone backwards it can be five, which only costs disk space,
  no data is lost). That protection holds only for the release being deployed: a
  later release's deploy can delete that dump (at the latest after three fresh
  deploys; if the release has several dumps, already on the next release's first
  deploy). See section 4, step 1, if a migration is suspected. A free-space check (at least 1 GiB and 3x the newest dump) runs first. The one
  exception is the resume path (the release is already cut over): it takes no dump.
  Known limit: the dump itself is time-limited (600 s in the container, 660 s outside),
  but the checks after it (`gzip -t`, the size check, the sha256) are NOT; on a very
  large dump they can take long and the deploy waits for them while holding the deploy
  lock. A time limit would be a behaviour change and is a separate piece of work.
  The log prints only whole MiB, a sha256 and `first_of_release=yes|no`. Not yet tried against the live
  server: see the read-only checks listed in the PR before the first live deploy.
- **RTO (time to be back):** detection + decision + restore + app restart. Only the
  restore step is measured below.

### Local drill (2026-12-01, PostgreSQL 18.6 on a developer machine under heavy host load)

Source: 67 tables, 930,570 rows, 270 MB on disk (synthetic runs, steps, tool calls, approvals, activity), every migration applied.

| Step | Measured |
|---|---|
| `pg_dump \| gzip` | 9.4 s, 8.4 MB gzip (the logged run; earlier runs the same day ranged about 1.6–9.4 s, their logs were not kept) |
| `gunzip \| psql -1` into a fresh database | 22.3 s, no errors (logged run; earlier runs about 16–40 s, logs not kept; load-dependent) |
| `ANALYZE` after restore | about 3 s (25.2 s restore + ANALYZE in total) |
| Row counts, every public table, source vs restored | identical (930,570 rows, 67 tables) |
| RLS on / FORCE / policies / indexes / functions / extensions, and an md5 of all policy text | identical (51 / 0 / 51 / 226 / 119 / plpgsql, vector; policy text identical). No table had FORCE set in the drill, so a restored FORCE flag is counted (0 = 0) but not demonstrated. |
| A real tenant query on the restored database | same result as the source (run once by a scratch drill script, `112` rows on both sides; the packaged script `packages/db/scripts/backup-restore-drill.sh` does not run a tenant query) |

What this does **not** tell you: the size of the production database (unknown from
the repository), restore time of a database with real vector data (the HNSW index on
`memory_embeddings` is rebuilt during restore and is empty here, so a real restore is
slower), PostgreSQL 16 behaviour (the production image is `pgvector/pgvector:pg16`,
the drill ran 18.6), or the network time of fetching an off-site copy. Treat restore
time as roughly linear in database size as a first estimate (the logged run: about 80 s per
GB, very load-dependent) and re-measure on staging before relying on it.

## 3. What a restore does and does not bring back

Brings back: tables and their rows, indexes, sequences, extensions, functions,
RLS policies and the `ENABLE ROW LEVEL SECURITY` flags (counted equal above). `FORCE ROW LEVEL SECURITY` and sequence values were not compared in the drill (no table had FORCE set); verify them on the first real restore.

Does **not** bring back, because of `--no-owner --no-acl`:

1. **Grants.** Every table privilege and every default privilege is dropped. After a
   restore the runtime role (for example `aicos_app`) has no access until the grants
   are re-issued. Measured 2026-12-02 on a local PostgreSQL 18.6 copy of the migrated
   schema: 67 of the 68 tables readable by the runtime role before the dump (the 68th is the
   migration ledger `_prisma_migrations`, deliberately closed), 0 after the restore
   (default privilege rows 2 → 0); a query as that role failed with `42501 permission
   denied` (so a restore without step 5 fails closed, it does not leak). After the
   grants were re-issued with the BRA-174 setup script the query worked again and the
   verify script's output was identical to the source database's. Not measured: the
   path on a NEW server where the role does not exist yet is covered by the real-PostgreSQL
   test `scripts/app-role-setup-realpg.test.mjs` (BRA-163): the setup creates the role
   `NOLOGIN` without a password, and the restore script of step 5 passes its smoke query.
2. **Ownership.** Every object is owned by the role that ran the restore. This
   matters once `FORCE ROW LEVEL SECURITY` is on: the owner is then filtered by the
   tenant policies like anyone else.
3. **Roles.** Roles are cluster objects and are not in a single-database dump. A
   role must exist before the restore if anything refers to it.

Also outside the dump: Redis (queues, refresh-token allowlist) and any uploaded
files. A restore of the database alone leaves queued jobs and sessions as they were
or empty, depending on Redis.

## 4. Restore procedure (new database, then switch)

Do this on a fresh database or server, never over the live one. Verify before the
application is pointed at it. Run the restore as the database owner role `aicos`
(the image superuser), so the objects belong to the role the migrations and the
default privileges expect.

1. Pick the dump: newest `aicos_prod_<timestamp>.sql.gz` in the backup volume, or the
   S3 object with the same name. Check it: `gzip -t <file>`.

   **Option: pre-migration dump (BRA-123)**, to go back to the state just before a
   migration that corrupted data:
   1. *Where and who:* `/opt/braavolabs/predeploy-backups` on the server's own file
      system (mode 0700, owner root). It is NOT in the Docker volume, so pipe it in
      from the server. Run this ONLY AFTER the empty target database has been created
      (step 2), with the same flags as step 3 (single transaction, stop at the first
      error), against the NEW database; here the new database is called
      `aicos_restore` (use the name you created in step 2). The command below
      runs in the LIVE container `aicos-postgres`, so on the same server as the live
      database the name you created in step 2 MUST be different from the live
      database name `aicos_prod`:

          gunzip -c <file> | docker exec -i aicos-postgres psql -X -v ON_ERROR_STOP=1 -1 -U aicos -d aicos_restore

      A full live database must NEVER be piped into, and the single-transaction and
      stop-at-first-error flags are never dropped (`-1` and `ON_ERROR_STOP=1` stay, and
      the target is never `aicos_prod` on the live container). Do not copy step 3's
      command with its `aicos_prod` target for this option. If `aicos_prod` were
      written after `-d` above anyway, the run is expected to stop at the first
      statement that already exists (for example `CREATE TABLE`) and roll back as a
      whole, because of `-1` and `ON_ERROR_STOP=1`; this is read from the flags and was
      not tried, so do not rely on it. On a NEW server, first copy the dump there (for
      example `scp <file> <user>@<new-server>:<path>`, placeholders only; no address,
      user name or secret belongs in this document), then run the step 3 command on
      that server against its new `aicos_prod`.
   2. *Which file:* the name is `predeploy-<release sha>-<UTC stamp>.sql.gz`. To return
      to the state before the migration, take the OLDEST dump of the release that was
      migrated. The script protects it only while that release is the one being
      deployed; later releases can remove it. Example: release X was deployed three
      times (X1, X2, X3); then release Y is deployed once (Y1). Kept: Y1, X3, X2;
      X1 is deleted. So if a bad migration is suspected, copy that dump AT ONCE,
      without waiting, to a place on the server OUTSIDE the retention folder (done
      by whoever performs the manual steps of this runbook; this adds no new
      authority) and compare it with the deploy log's `sha256=`. Newer dumps of the same release may
      contain a half-applied migration, but they carry newer writes. Compare the
      deploy log's `sha256=` with `sha256sum <file>` and run `gzip -t <file>`.
   3. *Format:* same as the nightly dump (`--no-owner --no-acl`, plain SQL), so steps
      2-8 apply unchanged. The dump is from BEFORE the migration, so in step 6 run
      the PREVIOUS release's API and UI images.
   4. *What is lost:* every write after the dump's stamp. Compare that stamp with the
      newest nightly dump and take the one that loses less.
2. Create the target on a NEW PostgreSQL 16 server with pgvector available
   (`pgvector/pgvector:pg16`) and name it `aicos_prod` (the migration job and the
   backup service connect to that name). On the same server as a live `aicos_prod`
   use another name and follow step 9 for every connection string. The dump
   runs `CREATE EXTENSION vector`, which the image superuser may do.
3. Restore in one transaction, stop at the first error. Target: the NEW PostgreSQL
   server of step 2, run as the owner role `aicos` (the connection of the `psql` on that
   server, not the live container), into the NEW empty database `aicos_prod` there. It
   is a test (restore) target, never the live database. This command is for a NEW server
   only: on the same server as a live `aicos_prod` do not run it as written; use the
   `docker exec` form of the pre-migration option in step 1 with the other name from step 2:
   `gunzip -c <file> | psql -X -v ON_ERROR_STOP=1 -1 aicos_prod`
4. `ANALYZE` the new database. Target: the restored database of step 3 on the server
   where you restored it, connected as the owner role `aicos` (the new server's
   `aicos_prod`, or on the same server as a live database the other name from step 2;
   never the live database).
5. Re-issue the runtime role's grants and default privileges.

   **Check the target before running either procedure.** Use the owner role `aicos`
   from step 3, never the runtime role. Confirm `PGHOST`, `PGPORT`, `PGUSER` and the
   database name first. An unset host can select the live server through the default
   socket. Run the commands from a checkout of this repository on the machine running
   `psql`. Replace the quoted placeholders before running them.

   **WARNING, same server as the live database.** Both procedures run the BRA-174
   setup script. It enforces `NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE
   NOREPLICATION NOINHERIT` and revokes memberships on the cluster-wide role
   `aicos_app`. This can affect the live application even when restoring to a
   different database. On that server, never target `aicos_prod` or use
   `--new-server`. Use the other name from step 2 and obtain separate approval
   from the Orchestration session before running this step. The production restore
   drill omits it for this reason (section 6).

   **One command (BRA-163).** On a new server, run this after step 2 in place of
   steps 3–5. It also covers the tenant query in step 7. You still need to compare
   row counts. The empty target must already exist. Use `--new-server` for the
   new server's empty `aicos_prod` so the Compose names match without renaming.

       packages/db/scripts/restore-with-grants.sh --new-server "<dump.sql.gz>" aicos_prod

   The script prints the target and refuses invalid database names, targets with
   existing public tables and `aicos_prod` without the flag. It loads the dump in
   one transaction, runs `ANALYZE`, applies the setup and checks the exact `NOLOGIN`
   output described below. A role that already has `LOGIN` fails this comparison.
   Then `app-role-smoke.sql` runs a tenant-scoped `SELECT` and a zero-row `INSERT`
   as `aicos_app` and rolls back. Continue to step 6 only on `result=PASS` (exit 0).
   Stop on `FAIL` (exit 1) or `NOT-RUN` (exit 2, nothing written).

   **Manual procedure (BRA-174).** After steps 3 and 4, replace `<database>` in
   both commands with the restored database from step 3. Run the setup first.
   It refuses to run if another role owns any public table.

       psql -X -v ON_ERROR_STOP=1 -d "<database>" -f packages/db/scripts/app-role-setup.sql

   The setup is idempotent. It creates a missing `aicos_app` as `NOLOGIN` without
   a password. It grants `CONNECT` on the database, `USAGE` on the public schema,
   `SELECT, INSERT, UPDATE, DELETE` on application tables and `USAGE, SELECT` on
   sequences. It sets default privileges for future tables and sequences created
   by the owner. It revokes all runtime access to the migration ledger
   `public._prisma_migrations`.

   After setup succeeds, verify the grants as the same owner.

       psql -X -v ON_ERROR_STOP=1 -At -d "<database>" -f packages/db/scripts/app-role-verify.sql

   Compare the `app_role_*` and `public_can_create_in_schema` lines in order with
   `packages/db/scripts/app-role-verify.expected-nologin.txt`. Exclude `tables_*`
   and `current_user_is_superuser` from this comparison. Require
   `app_role_ledger_access=false`. Only for a manual restore with a role already
   authorized for login, expect `app_role_login=true` instead of `false`. Stop on
   any other difference or command error.

   Neither procedure changes an existing role's login status or password. Only
   the founder sets the password interactively and enables login after verification.
   Keep the password out of dumps, commands and logs.
6. Check that the schema version matches the application you will run: compare
   `_prisma_migrations` with `packages/db/prisma/migrations`. If the dump predates the
   release, run the previous release's API and UI images (or apply the newer
   migrations deliberately), never the newer images on an older schema.
7. Verify: row counts of the tables you care about against the last known numbers
   (`runs`, `approvals`, `users`, `tenants`), and one tenant-scoped query through the
   API role (not the owner), so a missing grant shows up now and not in production
   (`42501 permission denied` here means step 5 was skipped or failed). The one-command
   script of step 5 already ran such a smoke query (`app-role-smoke.sql`, one `SELECT` and one
   rolled-back `INSERT` on `tenants` as `aicos_app`); it does not replace the row-count comparison.
8. Re-apply account erasures, before any traffic: `MIGRATE_DATABASE_URL` must point at the restored
   database (schema-owner role; the restricted role cannot delete tenant rows across tenants), then run
   `node packages/api/dist/scripts/reapply-erasures.js --ledger <erasure-ledger-file>` from `/app` in the
   API image (the ledger is kept outside the database backups, `ERASURE_LEDGER_PATH`). If no ledger file
   survives, run it without `--ledger`: only the tombstones inside the restored database are applied, so
   erasures made after the backup point cannot be re-applied (note that in the restore record). It prints counts only. A non-zero exit means stop: do not open
   traffic until it succeeds (it is idempotent, so it can be run again).
9. Only then switch the application: `DATABASE_URL`, `RUNTIME_DATABASE_URL` (if set),
   `MIGRATE_DATABASE_URL` and the backup service's `PGDATABASE` all have to point at
   the new database; restart the API. Keep the old database untouched until the new
   one has served traffic.

## 5. Rehearsing it

`packages/db/scripts/backup-restore-drill.sh` repeats the dump and restore on a
disposable local database and compares row counts and the catalog:

```sh
BACKUP_DRILL_DISPOSABLE=1 packages/db/scripts/backup-restore-drill.sh \
  postgresql://user@127.0.0.1:PORT/dbname
```

It refuses anything whose host is not exactly localhost, 127.0.0.1 or [::1], anything
not flagged disposable, and a restore name that already exists. It creates only
`<dbname>_drill_restore`, drops it at the end and deletes its temporary dump. Give the
password through `PGPASSWORD` or `~/.pgpass`, not the URL. A drill on **staging** with a
copy of production-sized data (restore time, the grants step, an application smoke
test) is not done and needs approval; its time boxes belong in section 2.

### Synthetic PostgreSQL 16 drill (BRA-007)

From the repository root, install workspace dependencies and point `PG16_BIN`
at a PostgreSQL 16 installation with pgvector. Run as an unprivileged user on
a Unix host with Bash, Node and gzip.

```sh
PG16_BIN=/path/to/postgresql-16/bin node scripts/restore-pg16.mjs 1000
```

The optional row count sets the number of synthetic 1536-dimensional vectors
(2–10000, default 1000). The script initializes a temporary, socket-only
cluster, applies the repository migrations, seeds two tenants and creates
a compressed plain SQL dump without owners or grants. It restores into an
empty second database using `restore-with-grants.sh`, including the HNSW
index. No existing database or backup is an input.

A successful run reports the versions, compressed bytes and elapsed
milliseconds. Restore time includes gzip verification, SQL replay, ANALYZE,
role setup, grant checks and the runtime smoke test. The script separately
checks all public table counts, RLS flags, policy and index definitions and a
digest of the vectors. Each tenant must see exactly its own vectors under
`aicos_app`. The temporary cluster is stopped and removed on normal exit.
On 2026-12-15, a local arm64 run with PostgreSQL 16.16 and pgvector 1.0.0
restored 68 public tables including the migration ledger, with 1,000 synthetic
vectors. Dumping took 2.167 s (7,237,671 compressed bytes). The restore with
grants took 1.966 s. Both tenant reads passed. These local timings do not
predict production recovery time.

### Measuring the HNSW rebuild (BRA-168)

Use the optional profiler only on the synthetic cluster created by this command.

```sh
PG16_BIN=/path/to/postgresql-16/bin node scripts/restore-pg16.mjs 5000 --profile-hnsw
```

The full restore already includes the index. After the restore checks, a
separate transaction locks the synthetic table, checks the index definition,
drops it and repeats the restored `CREATE INDEX`. The script checks the new
index and compares the restored catalog and data again. This isolates the
index cost on warm data. Do not add it to the restore time.

Local results on 2026-12-15, arm64 macOS, PostgreSQL 16.16, pgvector 1.0.0,
1536 dimensions, `maintenance_work_mem=64MB`, parallel maintenance workers
disabled. Each row summarizes three fresh clusters under varying host load.

| Vectors | Restore with grants, median | HNSW build, median (range) | Index bytes | Backend RSS before build, median | Sampled peak RSS, median (range) |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1,000 | 1.946 s | 0.966 s (0.932–1.106) | 8,200,192 | 21,520 KiB | 40,752 KiB (40,032–41,696) |
| 5,000 | 16.068 s | 12.923 s (10.122–13.555) | 40,968,192 | 57,680 KiB | 91,024 KiB (90,624–115,104) |

The profiler samples the building PostgreSQL process with `ps` every 50 ms
(18–21 samples for 1,000 rows and 192–261 for 5,000). With no usable samples
it reports null for peak and delta. RSS includes shared pages, misses short
peaks and excludes other processes. These numbers cannot establish a safe
memory limit for the production host. The host drill still skips HNSW.

## 5b. Host restore drill that was cut off: manual cleanup (BRA-007)

`scripts/restore-drill-remote.sh` (workflow `ops-restore-drill`) restores into the throw-away database
`aicos_restore_probe` inside the live PostgreSQL. Its EXIT trap drops that database on every normal failure,
on TERM/INT/HUP and on the 25 minute limit. A SIGKILL (the outer `timeout -k 60` after the TERM, a cancelled run
that kills the runner, an out-of-memory kill) skips the trap and the database stays; the next run then stops
with `not run reason: temp-db-exists` and does NOT delete it. Everything the drill leaves behind:

| Left behind | Where | Harm | Removed by |
|---|---|---|---|
| database `aicos_restore_probe` (restored copy, about the size of the live database) | `postgres_data` volume of the live cluster | disk, shared memory | step B below |
| in-container `gunzip \| grep \| psql` pipeline of the cut-off restore | `aicos-backup` container, at most 1200 s (`timeout`) | none once the database is dropped (its session ends) | ends by itself |
| `~/.aicos-restore-drill.lock` (empty file) | SSH user's home | none (`flock` is released with the process) | stays, never delete by hand |
| `~/.aicos-restore-drill.tripped` (empty flag) | SSH user's home | none (a `full` run deletes it before it starts) | next `full` run |

How to read a `full` run's row-count evidence: for `tenants`, `users`, `runs` and `approvals` the public log shows
`<table> rows restored` (the throw-away copy) and `<table> rows live` as buckets (`zero`, `1-4`, `5-19`, `20-99`,
`100-up`: the same set as the row census; never an exact count). `zero` in the restored copy is a FAIL (a restored table that is empty);
`unreadable` means the count could not be read (also a FAIL). The live bucket is read after the dump, so it may be
equal or higher, never lower than the restored one without `selected tables restored<=live: no`. These four tables are
the only per-table row-count comparison; the other tables are covered by the table, RLS and index counts only.

No dump copy and no other temporary file is written on the host (the dump is streamed). Needed only when the
output of a `full` run lacks `temp db dropped: yes` (timeout, cancel, exit 124/137/255, no `result:` line), or
`temp db dropped: no`, or a later run says `temp-db-exists`. Do not start before 30 minutes after the run began.

This manual cleanup is run ONLY with a SEPARATE approval of the Orchestration session and only by the founder or
Holding by hand; no project session runs it on its own, and a failed or cut-off drill run alone is not that approval.

Before the first command, prove that no drill run is still in progress, because a running drill owns the database
and the drop would pull it out from under that run: (1) `gh run list --workflow ops-restore-drill.yml --limit 5` shows
no run in state `in_progress` or `queued`; (2) on the host, `sudo -n docker ps --filter name=drill` lists no drill
container (a normal drill leaves none after it ends). If either shows a run, stop and wait for it; do not clean up
under a live run.

Every command names the maintenance database `postgres` with `-d` and empties `PGDATABASE` (the backup container
has `PGDATABASE=aicos_prod`, so a call without `-d` would hit production). The only write is the `DROP` of the
constant name; `WITH (FORCE)` ends sessions of that one database only. None of the lines mentions `aicos_prod`
(a test checks this and runs the lines against a real PostgreSQL). Run on the host as the deploy user.

```bash cleanup-drill
# A1 exists? 0 = nothing to clean, stop here
sudo -n docker exec -e PGDATABASE= aicos-backup psql -X -q -At -d postgres -c "SELECT count(*) FROM pg_database WHERE datname = 'aicos_restore_probe'"
# A2 sessions still connected to it? (> 0: the cut-off restore is still running, wait up to 20 minutes, repeat A1/A2)
sudo -n docker exec -e PGDATABASE= aicos-backup psql -X -q -At -d postgres -c "SELECT count(*) FROM pg_stat_activity WHERE datname = 'aicos_restore_probe'"
# A3 size in MB (compare with the live size in the run output; far off = stop and ask)
sudo -n docker exec -e PGDATABASE= aicos-backup psql -X -q -At -d postgres -c "SELECT (pg_database_size('aicos_restore_probe') + 1048575) / 1048576"
# B the only write: drop the throw-away database (same statement as drop_drill_db in the script)
sudo -n docker exec -e PGDATABASE= aicos-backup psql -X -q -d postgres -v ON_ERROR_STOP=1 -c "DROP DATABASE IF EXISTS aicos_restore_probe WITH (FORCE)"
# C proof: must print 0. If not, do NOT retry blindly: report it
sudo -n docker exec -e PGDATABASE= aicos-backup psql -X -q -At -d postgres -c "SELECT count(*) FROM pg_database WHERE datname = 'aicos_restore_probe'"
```

Sessions still connected at 40 minutes (A2 above 0 that long after the run began, although the in-container
`timeout` is 1200 s): ENGEL. Do not run B and do not kill anything by hand; report it to the project management
session with the A1 to A3 output, because something other than the cut-off drill is using that database.

After B: wait for the in-container pipeline to end by itself (never kill it by hand; at most 20 minutes). Then
read free disk (`df -Pm "$(sudo -n docker info -f '{{.DockerRootDir}}')"`; the drill's own floor is 1024 MB) and
run a `check` run (`result: PRECHECK-PASS`) before any new `full` run. Never: `dropdb`, a `DROP` of any other
name, `docker system prune`, deleting the lock file, a `psql` call without `-d`.

## 6. Open items

- Grants after a restore (BRA-163): decided 2026-12-02 to keep `--no-owner --no-acl` and
  re-issue the grants in step 5 (dumping the ACLs would make a restore onto a server
  without the role fail as a whole under `-1`; dumping roles would put password hashes
  into the backup). Done: `packages/db/scripts/restore-with-grants.sh` does the restore, setup,
  verify comparison and smoke query as `aicos_app`, and `scripts/app-role-setup-realpg.test.mjs`
  (in the real-PostgreSQL CI step, which uses the runner's server) covers it: red without the
  setup (`42501`), green after it, verify output equal to the expected file. Still open: a run of
  the script on a NEW server with a real dump, and the same test on PostgreSQL 16 specifically
  (the local run used the developer machine's server). The production restore
  drill (BRA-007) deliberately does not run the setup: it restores into a throw-away
  database inside the production cluster, and the setup script changes cluster-wide
  role attributes. The 2026-12-02 measurement was PostgreSQL 18, not the production 16.

- Pre-deploy dump (BRA-123): implemented in `scripts/deploy-platform.sh`; the first live use still needs the read-only checks from the PR.
- Alerting (BRA-169, in code, effective once a release carries `postgres-backup-offsite`):
  a failed upload logs an `ERROR` line, increments a counter, sends a Sentry event (when
  `SENTRY_DSN` is set) and turns the copier `unhealthy`; it is also `unhealthy` when no
  dump is newer than 26 h or no clean upload cycle finished for 26 h. A failed dump is
  still only a log line plus the dump container's own 26 h health check. The Sentry path
  is not verified end to end (`BACKUP_OFFSITE_TEST_ALARM=1` on the first deploy).
- Done in #290: cleanup only after a verified dump and the newest 7 dumps always kept
  (effective once a release recreates the backup container).
- Restoring a database with a pgvector HNSW index rebuilds that index; its time and
  memory on real data remain unmeasured (section 5 uses synthetic vectors), and a
  restore drill on the small production server must not rebuild it unmeasured.
- Confirm on the server whether the S3 off-site copy is configured and when the last
  object was written (read-only, BRA-008). The copier is the separate
  `postgres-backup-offsite` service (pinned `amazon/aws-cli` image, `aws s3 cp`, PutObject
  only, read-only view of the backups, no database access); it is idle and healthy while
  the bucket or keys are unset. Check it with `docker inspect -f '{{.State.Health.Status}}' aicos-backup-offsite`
  and `/state/last_ok`, `/state/fails`.
- Restore test of an off-site object, and the real database size, for a real RTO.
- A dump taken by a non-superuser owner fails on `FORCE`d tables (`pg_dump` runs with
  row security off): once `FORCE` is enabled, keep the backup role a superuser or a
  `BYPASSRLS` role. A restored database belongs to the role that restored it: where the schema had been handed to `aicos_owner`,
  the hand-over is done again (`packages/db/docs/rls-phase2.md`, "The owner's connection").

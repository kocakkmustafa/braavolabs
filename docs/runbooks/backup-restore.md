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
| One dump when the container starts, then one every 86400 s. A restart of the container resets the clock. | same, `sleep 86400` |
| The deploy script runs the migration first, then cutover, then `compose --profile backup up -d postgres-backup`. `up -d` starts the container only if it is absent or its configuration changed; a container that is already running keeps its own schedule. So a deploy does not take a dump, neither before nor after its migration. | `scripts/deploy-platform.sh` (migrate, cutover, backup start) |
| Local retention 14 days (`find … -mtime +14 -delete`) on the named volume `postgres_backup_data`, i.e. the same host as the database. | compose |
| Off-site copy to S3 only when `BACKUP_S3_BUCKET` and `AWS_ACCESS_KEY_ID` are set; a failed upload is logged and the local copy stays. Whether it is configured in production is not knowable from the repository (read it from the server: BRA-008). | compose |
| A failed dump is logged (`ERROR: backup creation failed`) and the loop sleeps until the next day. Nothing alerts on it. | compose |
| The only integrity check is `gzip -t` (the file is a valid gzip), not that the SQL restores. | compose |

## 2. Recovery point and time (what the numbers mean)

- **RPO (data you can lose): up to 24 h**, plus whatever time passed since the last
  *successful* dump if dumps have been failing silently. Off-site copies are as old
  as the last upload.
- **No dump is taken before a migration.** The deploy migrates first and only then
  makes sure the backup container is up (and does not restart a running one), so the
  dump that would protect a release from its own bad migration does not exist; the
  newest one is up to a day old and from before the release. A pre-deploy dump is
  BRA-123.
- **RTO (time to be back):** detection + decision + restore + app restart. Only the
  restore step is measured below.

### Local drill (2026-12-01, PostgreSQL 18.6 on a laptop under heavy host load, 1-min load ≈ 76–98)

Source: 67 tables, 930,570 rows, 270 MB on disk (synthetic runs, steps, tool calls, approvals, activity), every migration applied.

| Step | Measured |
|---|---|
| `pg_dump \| gzip` | 1.6–9.4 s (two runs), 8.4 MB gzip |
| `gunzip \| psql -1` into a fresh database | 16–22 s, no errors |
| `ANALYZE` after restore | about 3 s |
| Row counts, every public table, source vs restored | identical (930,570 rows, 67 tables) |
| RLS on / FORCE / policies / indexes / functions / extensions | identical (51 / 0 / 51 / 226 / 119 / plpgsql, vector); policy text identical |
| A real tenant query on the restored database | same result as the source |

What this does **not** tell you: the size of the production database (unknown from
the repository), restore time of a database with real vector data (the HNSW index on
`memory_embeddings` is rebuilt during restore and is empty here, so a real restore is
slower), PostgreSQL 16 behaviour (the production image is `pgvector/pgvector:pg16`,
the drill ran 18.6), or the network time of fetching an off-site copy. Treat restore
time as linear in database size as a first estimate (here about 60–80 s per GB of
database) and re-measure on staging before relying on it.

## 3. What a restore does and does not bring back

Brings back: tables and their rows, indexes, sequences, extensions, functions,
RLS policies and the `ENABLE`/`FORCE ROW LEVEL SECURITY` flags (checked above).

Does **not** bring back, because of `--no-owner --no-acl`:

1. **Grants.** Every table privilege is dropped. After a restore the runtime role
   (for example `aicos_app`) has no access until the grants are re-issued.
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
application is pointed at it.

1. Pick the dump: newest `aicos_prod_<timestamp>.sql.gz` in the backup volume, or the
   S3 object with the same name. Check it: `gzip -t <file>`.
2. Create the target on a PostgreSQL 16 server with pgvector available
   (`pgvector/pgvector:pg16`): `createdb <new>`; the dump itself runs
   `CREATE EXTENSION vector`, so the role needs permission for it (the image's
   superuser has it).
3. Restore in one transaction, stop at the first error:
   `gunzip -c <file> \| psql -X -v ON_ERROR_STOP=1 -1 <new>`
4. `ANALYZE` the new database.
5. Re-issue grants for the runtime role and give it the default privileges again.
   With the stage-2 migrations applied this is the same block the migration runs;
   until then, the grants of the original setup.
6. Verify: row counts of the tables you care about against the last known numbers
   (`runs`, `approvals`, `users`, `tenants`), and one tenant-scoped query through the
   API role (not the owner), so a missing grant shows up now and not in production.
7. Only then point `DATABASE_URL` (and `RUNTIME_DATABASE_URL`, if set) at it and
   restart the API. Keep the old database untouched until the new one has served
   traffic.

## 5. Rehearsing it

`packages/db/scripts/backup-restore-drill.sh` repeats the dump and restore on a
disposable local database and compares row counts and the catalog:

```sh
BACKUP_DRILL_DISPOSABLE=1 packages/db/scripts/backup-restore-drill.sh \
  postgresql://user@127.0.0.1:PORT/dbname
```

It refuses non-local hosts and anything not flagged disposable, creates only
`<dbname>_drill_restore` and drops it at the end. A drill on **staging** with a
copy of production-sized data (restore time, grants step 5, application
smoke test) is not done and needs approval; its time boxes belong in section 2.

## 6. Open items

- Pre-deploy dump (BRA-123): the dump that protects a release from its own migration.
- Alert when a dump fails or is older than 26 h; today a failure is only a log line.
- Confirm on the server whether S3 off-site sync is configured and when the last
  object was written (read-only, BRA-008).
- Restore test of an off-site object, and the real database size, for a real RTO.
- A dump taken by a non-superuser owner fails on `FORCE`d tables (`pg_dump` runs with
  row security off): once `FORCE` is enabled, keep the backup role a superuser or a
  `BYPASSRLS` role.

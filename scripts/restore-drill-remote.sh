#!/usr/bin/env bash
# BRA-007: restore drill ON the production host (executed through `ssh ... 'bash -s'` by
# .github/workflows/ops-restore-drill.yml; never run from a laptop, never from a CI log you cannot read).
#
# What it does: restores the NEWEST local dump into a throw-away database inside the live
# PostgreSQL, compares a few counts with the live database, drops the throw-away database and
# proves it is gone. Production data never leaves the server: the only output is a fixed list
# of `label: value` lines (yes/no, counts, seconds, MB). The dump content, database names other
# than the fixed throw-away name, table names, row values, paths and credentials are never printed.
#
# Safety design (every item has a test in scripts/restore-drill.test.mjs):
#   * the throw-away database name is the constant aicos_restore_probe; it must never equal the live
#     database (aicos_prod); DROP is only ever issued for that exact constant and only when THIS run
#     created it (a pre-existing database of that name stops the run: "NOT RUN");
#   * every psql call names its database with -d (the backup container has PGDATABASE=aicos_prod set,
#     so a call without -d would hit production); PGDATABASE is emptied on every call as well;
#   * queries against the live database run read-only (default_transaction_read_only, 5 s timeout);
#   * the restore runs INSIDE the backup container under `timeout` (killing the docker client would
#     leave the in-container process running), in one transaction, with the pgvector HNSW index
#     statement filtered out (its rebuild is the memory risk; "hnsw index rebuilt: not tested");
#   * thresholds are constants: UTC window 01:00-05:00, free disk >= 3 x live DB + dump, free memory
#     >= 400 MB, no kernel OOM kill in the last 24 h, newest dump <= 36 h old, one run at a time;
#   * psql/docker stderr is discarded; nothing but emit() writes to stdout;
#   * SIGPIPE is ignored (a dropped SSH session must not kill the script before its cleanup runs; the
#     workflow also bounds the whole remote run with timeout and SSH keep-alives);
#   * the live PostgreSQL container's own memory (limit 1 GB, shared with production sessions) must be
#     <= 60 % before the restore starts, and a watchdog checks free memory, free disk and that container's
#     memory every few seconds DURING the restore: on a breach it drops the throw-away database
#     (WITH FORCE ends the restoring session) and the run is a FAIL ("watchdog tripped: yes");
#   * no restore while a pg_dump is running in the backup container.
# Modes (first argument, default check): `check` runs every precondition and stops before anything is
# created ("result: PRECHECK-PASS", exit 0); `full` does the restore. The first production run is a
# `check` run, so assumptions about the host (tools, flags, container names) fail closed without a write.
# Exit: 0 PASS / PRECHECK-PASS, 10 NOT RUN (a precondition failed, nothing was created), 20 FAIL.
set +x
set -u
set -o pipefail
umask 077
trap '' PIPE
readonly MAIN_PID=$$
export PGDATABASE=
# Result lines go to fd 3, a copy of the original stdout. bash runs the HUP/INT/TERM trap while the interrupted
# foreground command (the restore, `>/dev/null`) still has its redirection in force: the cleanup would then drop
# the throw-away database but print its evidence ("temp db dropped", "result") into /dev/null.
exec 3>&1

readonly DRILL_DB="aicos_restore_probe"
readonly LIVE_DB="aicos_prod"
readonly BACKUP_CT="aicos-backup"
readonly POSTGRES_CT="aicos-postgres"
readonly WINDOW_START_HOUR_UTC=1   # inclusive
readonly WINDOW_END_HOUR_UTC=5     # exclusive
readonly MIN_FREE_MEM_MB=400
readonly MAX_PG_MEM_PCT=60            # live postgres container memory, % of its limit, before the restore
readonly WD_MIN_FREE_MEM_MB=250       # watchdog trip points (during the restore)
readonly WD_MIN_FREE_DISK_MB=1024
readonly WD_MAX_PG_MEM_PCT=90
readonly WD_BLIND_TURNS=6
# Watchdog period in seconds: 5 in production. The workflow sends no environment over SSH, so only the
# tests can change it (1..30; anything else is 5).
WD_INTERVAL_S="${DRILL_WATCHDOG_INTERVAL_S:-5}"
[[ "$WD_INTERVAL_S" =~ ^([1-9]|[12][0-9]|30)$ ]] || WD_INTERVAL_S=5
readonly DISK_FACTOR=3
readonly MAX_DUMP_AGE_H=36
readonly RESTORE_TIMEOUT_S=1200
readonly LOCK_FILE="${HOME:-/tmp}/.aicos-restore-drill.lock"
# The watchdog creates this file BEFORE it drops the database. The main script reads it instead of the
# watchdog's exit status: the drop ends the restoring session, the main script then kills the watchdog,
# which can still be finishing the drop (exit 143 instead of 80) and would hide that it tripped.
readonly WD_FLAG="${HOME:-/tmp}/.aicos-restore-drill.tripped"
readonly SELECTED_TABLES="tenants users runs approvals"

CREATED=0
RESULT_PRINTED=0
wd_pid=""

# Only fixed labels with plain values reach stdout.
emit() {
  local label="$1" value="$2"
  local label_re='^[a-z0-9][a-z0-9 <>=()-]{1,46}$' value_re='^[A-Za-z0-9._-]{1,40}$'
  [[ "$label" =~ $label_re ]] || label="invalid label"
  [[ "$value" =~ $value_re ]] || value="invalid"
  printf '%s: %s\n' "$label" "$value" >&3
}

# Row count -> fixed bucket token. The public log never shows an exact count (K-98).
bucket() { # $1 = non-negative integer
  local n="$1"
  if (( n == 0 )); then printf 'zero'
  elif (( n < 10 )); then printf '1-9'
  elif (( n < 100 )); then printf '10-99'
  elif (( n < 1000 )); then printf '100-999'
  elif (( n < 10000 )); then printf '1000-9999'
  else printf '10000-up'
  fi
}

# stdin is /dev/null: this script itself arrives on stdin (`bash -s`), no child may eat the rest of it.
dk() { sudo -n docker "$@" 2>/dev/null </dev/null 3>&-; }

# Read-only query. $1 = database (allowlisted), $2 = SQL. The live database gets a read-only session.
pgq() {
  local db="$1" sql="$2" opts=""
  case "$db" in
    "$DRILL_DB" | postgres) ;;
    "$LIVE_DB") opts="-c default_transaction_read_only=on -c statement_timeout=5000" ;;
    *) return 97 ;;
  esac
  dk exec -e PGDATABASE= -e "PGOPTIONS=$opts" "$BACKUP_CT" psql -X -q -At -d "$db" -v ON_ERROR_STOP=1 -c "$sql"
}

# The only two write statements this script can issue, both on the maintenance database `postgres`,
# both naming the fixed throw-away database. (The ALTER sets restore-friendly limits for that database only.)
create_drill_db() {
  [[ "$DRILL_DB" == "aicos_restore_probe" && "$DRILL_DB" != "$LIVE_DB" ]] || return 97
  dk exec -e PGDATABASE= "$BACKUP_CT" psql -X -q -d postgres -v ON_ERROR_STOP=1 \
    -c "CREATE DATABASE aicos_restore_probe" >/dev/null
}
alter_drill_db() {
  [[ "$DRILL_DB" == "aicos_restore_probe" && "$DRILL_DB" != "$LIVE_DB" ]] || return 97
  dk exec -e PGDATABASE= "$BACKUP_CT" psql -X -q -d postgres -v ON_ERROR_STOP=1 \
    -c "ALTER DATABASE aicos_restore_probe SET maintenance_work_mem = '32MB'" \
    -c "ALTER DATABASE aicos_restore_probe SET max_parallel_maintenance_workers = 0" \
    -c "ALTER DATABASE aicos_restore_probe SET synchronous_commit = off" >/dev/null
}
drop_drill_db() {
  [[ "$DRILL_DB" == "aicos_restore_probe" && "$DRILL_DB" != "$LIVE_DB" ]] || return 97
  dk exec -e PGDATABASE= "$BACKUP_CT" psql -X -q -d postgres -v ON_ERROR_STOP=1 \
    -c "DROP DATABASE IF EXISTS aicos_restore_probe WITH (FORCE)" >/dev/null
}

# Live postgres container memory as an integer percent of its limit (empty when unreadable).
pg_mem_pct() {
  local raw
  raw="$(dk stats --no-stream --format '{{.MemPerc}}' "$POSTGRES_CT" || true)"
  raw="${raw%\%}"; raw="${raw%%.*}"
  [[ "$raw" =~ ^[0-9]{1,3}$ ]] && printf '%s' "$raw"
  return 0
}

# Runs in the background during the restore. On a breach it drops the throw-away database (WITH FORCE
# terminates the restoring session, so the restore stops) and exits 80. Unreadable numbers never trip it.
watchdog() {
  trap - EXIT HUP INT TERM
  local mem disk pct blind=0
  while :; do
    sleep "$WD_INTERVAL_S"
    kill -0 "$MAIN_PID" 2>/dev/null || exit 0   # the main script is gone (it cleans up after itself): stop
    mem="$(free -m 2>/dev/null | awk '/^Mem:/ {print $7}')"
    disk="$(df -Pm "$1" 2>/dev/null | awk 'NR==2 {print $4}')"
    pct="$(pg_mem_pct)"
    # Blind (all three readings unreadable) for WD_BLIND_TURNS turns in a row counts as a breach: a
    # watchdog that cannot see must not let the restore run on.
    if ! [[ "$mem" =~ ^[0-9]+$ || "$disk" =~ ^[0-9]+$ || "$pct" =~ ^[0-9]+$ ]]; then blind=$((blind + 1)); else blind=0; fi
    if (( blind >= WD_BLIND_TURNS )) \
      || { [[ "$mem" =~ ^[0-9]+$ ]] && (( mem < WD_MIN_FREE_MEM_MB )); } \
      || { [[ "$disk" =~ ^[0-9]+$ ]] && (( disk < WD_MIN_FREE_DISK_MB )); } \
      || { [[ "$pct" =~ ^[0-9]+$ ]] && (( pct >= WD_MAX_PG_MEM_PCT )); }; then
      : > "$WD_FLAG" 2>/dev/null || true
      drop_drill_db || true
      exit 80
    fi
  done
}

finish() { # $1 = PASS|FAIL|NOT-RUN ; $2 = exit code
  [[ "$RESULT_PRINTED" == 1 ]] && return
  RESULT_PRINTED=1
  emit "result" "$1"
}

cleanup() {
  local rc=$?
  trap - EXIT
  [[ -n "$wd_pid" ]] && kill "$wd_pid" 2>/dev/null   # a still-running watchdog must not outlive the run (it holds the lock and could drop a later run's database)
  if [[ "$CREATED" == 1 ]]; then
    drop_drill_db || true
    local left
    left="$(pgq postgres "SELECT count(*) FROM pg_database WHERE datname = 'aicos_restore_probe'" || true)"
    if [[ "$left" == "0" ]]; then emit "temp db dropped" "yes"; else emit "temp db dropped" "no"; [[ "$rc" == 0 ]] && rc=20; fi
    CREATED=0
  fi
  [[ "$RESULT_PRINTED" == 1 ]] || { finish "FAIL"; [[ "$rc" == 0 ]] && rc=20; }
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 66' HUP INT TERM

not_run() { # $1 = reason (fixed token)
  emit "not run reason" "$1"
  finish "NOT-RUN"
  exit 10
}

MODE="${1:-check}"
[[ "$MODE" =~ ^(check|full)$ ]] || not_run "mode"
emit "run mode" "$MODE"

# ---- 0. one run at a time ------------------------------------------------------------------
exec 9>"$LOCK_FILE" || not_run "lock"
flock -n 9 || not_run "lock"

# ---- 1. preconditions (nothing is created until all hold) ------------------------------------
hour="$(date -u +%H 2>/dev/null || true)"
[[ "$hour" =~ ^[0-9]{2}$ ]] || not_run "clock"
if (( 10#$hour < WINDOW_START_HOUR_UTC || 10#$hour >= WINDOW_END_HOUR_UTC )); then not_run "window"; fi

[[ "$(dk inspect -f '{{.State.Running}}' "$BACKUP_CT" || true)" == "true" ]] || not_run "backup-container"

# The tools the full run relies on must exist in the container (a missing one would otherwise only show
# up in the middle of a full run). The exit code is read from stdout, as for pgrep below.
tools_rc="$(dk exec "$BACKUP_CT" sh -c 'for t in timeout gzip gunzip grep psql; do command -v "$t" >/dev/null 2>&1 || { echo "rc=1"; exit 0; }; done; echo "rc=0"' || true)"
[[ "$tools_rc" == "rc=0" ]] || not_run "container-tools"

dump="$(dk exec "$BACKUP_CT" sh -c 'ls -1 /backups/aicos_prod_*.sql.gz 2>/dev/null | sort -r | head -n 1' || true)"
[[ "$dump" =~ ^/backups/aicos_prod_[0-9]{8}-[0-9]{6}\.sql\.gz$ ]] || not_run "no-dump"

dump_bytes="$(dk exec "$BACKUP_CT" stat -c %s "$dump" || true)"
dump_mtime="$(dk exec "$BACKUP_CT" stat -c %Y "$dump" || true)"
[[ "$dump_bytes" =~ ^[0-9]+$ && "$dump_mtime" =~ ^[0-9]+$ ]] || not_run "no-dump"
now_s="$(date -u +%s 2>/dev/null || true)"
[[ "$now_s" =~ ^[0-9]+$ ]] || not_run "clock"
dump_age_h=$(( (now_s - dump_mtime) / 3600 ))
dump_mb=$(( (dump_bytes + 1048575) / 1048576 ))
emit "dump age hours" "$dump_age_h"
emit "dump size mb" "$dump_mb"
(( dump_age_h >= 0 && dump_age_h <= MAX_DUMP_AGE_H )) || not_run "dump-stale"

# The dump must be complete: gzip integrity and the pg_dump trailer (a cut-off stream would otherwise
# restore "successfully" as a shorter database).
dk exec -e "DUMP=$dump" "$BACKUP_CT" sh -c 'gzip -t "$DUMP"' >/dev/null || not_run "dump-incomplete"
dk exec -e "DUMP=$dump" "$BACKUP_CT" sh -c 'gunzip -c "$DUMP" | tail -n 5 | grep -q "PostgreSQL database dump complete"' >/dev/null || not_run "dump-incomplete"

live_mb="$(pgq "$LIVE_DB" "SELECT (pg_database_size('aicos_prod') + 1048575) / 1048576" || true)"
[[ "$live_mb" =~ ^[0-9]+$ ]] || not_run "live-size-unreadable"
emit "live db mb" "$live_mb"

root="$(dk info -f '{{.DockerRootDir}}' || true)"
[[ "$root" =~ ^/[A-Za-z0-9._/-]{1,60}$ ]] || not_run "disk-unreadable"
free_disk_mb="$(df -Pm "$root" 2>/dev/null | awk 'NR==2 {print $4}')"
[[ "$free_disk_mb" =~ ^[0-9]+$ ]] || not_run "disk-unreadable"
need_disk_mb=$(( DISK_FACTOR * live_mb + dump_mb ))
emit "free disk mb" "$free_disk_mb"
emit "needed disk mb" "$need_disk_mb"
(( free_disk_mb >= need_disk_mb )) || not_run "disk"

free_mem_mb="$(free -m 2>/dev/null | awk '/^Mem:/ {print $7}')"
[[ "$free_mem_mb" =~ ^[0-9]+$ ]] || not_run "memory-unreadable"
emit "free memory mb" "$free_mem_mb"
(( free_mem_mb >= MIN_FREE_MEM_MB )) || not_run "memory"

pg_pct="$(pg_mem_pct)"
[[ "$pg_pct" =~ ^[0-9]+$ ]] || not_run "postgres-memory-unreadable"
emit "postgres container mem pct" "$pg_pct"
(( pg_pct <= MAX_PG_MEM_PCT )) || not_run "postgres-memory"

# No restore while the nightly dump is being written (pgrep: 0 = running, 1 = not running).
# The exit code is read from stdout, because `docker exec` itself also exits 1 on its own errors.
dump_running="$(dk exec "$BACKUP_CT" sh -c 'pgrep -x pg_dump >/dev/null 2>&1; echo "rc=$?"' || true)"
case "$dump_running" in
  rc=0) not_run "backup-running" ;;
  rc=1) ;;
  *) not_run "backup-check-unreadable" ;;
esac

if kernel_log="$(sudo -n journalctl -k --since '24 hours ago' --no-pager 2>/dev/null)"; then
  oom_lines="$(printf '%s\n' "$kernel_log" | grep -c -i -E 'out of memory|oom-kill|killed process' || true)"
else
  not_run "oom-unreadable"
fi
[[ "$oom_lines" =~ ^[0-9]+$ ]] || not_run "oom-unreadable"
emit "kernel oom lines 24h" "$oom_lines"
(( oom_lines == 0 )) || not_run "oom"

existing="$(pgq postgres "SELECT count(*) FROM pg_database WHERE datname = 'aicos_restore_probe'" || true)"
[[ "$existing" == "0" ]] || not_run "temp-db-exists"

# ---- 1b. check mode stops here: nothing has been created --------------------------------------
if [[ "$MODE" == check ]]; then
  finish "PRECHECK-PASS"
  exit 0
fi

# ---- 2. restore ----------------------------------------------------------------------------
# CREATE succeeded => this run created the database => the trap may drop it. If CREATE fails (for
# instance somebody created the same name a moment ago) nothing is dropped.
create_drill_db || { emit "restore ok" "no"; finish "FAIL"; exit 20; }
CREATED=1   # from here on the trap drops the throw-away database
alter_drill_db || { emit "restore ok" "no"; finish "FAIL"; exit 20; }

rm -f "$WD_FLAG" 2>/dev/null || true   # a flag left by an earlier killed run must not count
watchdog "$root" </dev/null >/dev/null 2>&1 9>&- 3>&- &   # no inherited pipe: a lingering sleep must not hold the SSH channel open
wd_pid=$!
start_s="$(date -u +%s)"
# HNSW statement filter: anchored to the start of a line and to the exact CREATE INDEX ... USING hnsw
# shape, so a data row that merely contains those words is never dropped.
if dk exec -e PGDATABASE= -e "DUMP=$dump" "$BACKUP_CT" timeout "$RESTORE_TIMEOUT_S" sh -c \
  'gunzip -c "$DUMP" | grep -v -E "^CREATE INDEX [A-Za-z0-9_]+ ON public\.[A-Za-z0-9_]+ USING hnsw " | psql -X -q -d aicos_restore_probe -v ON_ERROR_STOP=1 --single-transaction -o /dev/null' \
  >/dev/null; then restore_ok=yes; else restore_ok=no; fi
kill "$wd_pid" 2>/dev/null || true
wait "$wd_pid" 2>/dev/null; wd_rc=$?
if [[ "$wd_rc" == 80 || -e "$WD_FLAG" ]]; then wd_tripped=yes; restore_ok=no; else wd_tripped=no; fi
rm -f "$WD_FLAG" 2>/dev/null || true
end_s="$(date -u +%s)"
emit "restore seconds" "$(( end_s - start_s ))"
emit "restore ok" "$restore_ok"
emit "watchdog tripped" "$wd_tripped"
emit "hnsw index rebuilt" "not-tested"

# ---- 3. comparisons (counts and yes/no only) -------------------------------------------------
verdict=PASS
if [[ "$restore_ok" != yes ]]; then verdict=FAIL; fi

if [[ "$restore_ok" == yes ]]; then
  restored_mb="$(pgq "$DRILL_DB" "SELECT (pg_database_size('aicos_restore_probe') + 1048575) / 1048576" || true)"
  emit "restored db mb" "${restored_mb:-unknown}"

  tables_q="SELECT count(*) FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r','p')"
  rls_q="SELECT count(*) FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND relrowsecurity"
  idx_q="SELECT count(*) FROM pg_indexes WHERE schemaname = 'public' AND indexdef NOT ILIKE '%USING hnsw%'"
  mig_q="SELECT migration_name FROM _prisma_migrations ORDER BY finished_at DESC NULLS LAST, migration_name DESC LIMIT 1"

  eq() { # $1 label, $2 sql ; compares drill vs live, emits yes/no
    local a b
    a="$(pgq "$DRILL_DB" "$2" || true)"; b="$(pgq "$LIVE_DB" "$2" || true)"
    if [[ -n "$a" && "$a" == "$b" ]]; then emit "$1" "yes"; return 0; fi
    emit "$1" "no"; return 1
  }
  eq "table count equal" "$tables_q" || verdict=FAIL
  eq "rls table count equal" "$rls_q" || verdict=FAIL
  eq "non-hnsw index count equal" "$idx_q" || true   # live may have gained indexes since the dump: informational

  mig_d="$(pgq "$DRILL_DB" "$mig_q" || true)"; mig_l="$(pgq "$LIVE_DB" "$mig_q" || true)"
  if [[ -n "$mig_d" && "$mig_d" == "$mig_l" ]]; then
    emit "newest migration equal" "yes"; emit "dump older than live schema" "no"
  elif [[ -n "$mig_d" && -n "$mig_l" && "$mig_d" < "$mig_l" ]]; then
    emit "newest migration equal" "no"; emit "dump older than live schema" "yes"   # live moved on after the dump
  else
    emit "newest migration equal" "no"; emit "dump older than live schema" "no"; verdict=FAIL
  fi

  sel=yes
  for t in $SELECTED_TABLES; do
    case "$t" in tenants | users | runs | approvals) ;; *) sel=no; continue ;; esac
    a="$(pgq "$DRILL_DB" "SELECT count(*) FROM public.$t" || true)"; b="$(pgq "$LIVE_DB" "SELECT count(*) FROM public.$t" || true)"
    if ! [[ "$a" =~ ^[0-9]+$ && "$b" =~ ^[0-9]+$ ]]; then
      sel=no; bk_drill=unreadable; bk_live=unreadable
    else
      a=$((10#$a)); b=$((10#$b))   # decimal even for a count with a leading zero
      if (( a == 0 || a > b )); then sel=no; fi
      bk_drill="$(bucket "$a")"; bk_live="$(bucket "$b")"
    fi
    # Evidence that the restored tables are FILLED: row-count buckets of the restored copy and of the live
    # database, per table (fixed labels; no exact counts, no values).
    case "$t" in
      tenants) emit "tenants rows restored" "$bk_drill"; emit "tenants rows live" "$bk_live" ;;
      users) emit "users rows restored" "$bk_drill"; emit "users rows live" "$bk_live" ;;
      runs) emit "runs rows restored" "$bk_drill"; emit "runs rows live" "$bk_live" ;;
      approvals) emit "approvals rows restored" "$bk_drill"; emit "approvals rows live" "$bk_live" ;;
    esac
  done
  emit "selected tables restored<=live" "$sel"
  [[ "$sel" == yes ]] || verdict=FAIL
fi

# ---- 4. drop + prove it is gone (the EXIT trap repeats this if anything above died) ------------
drop_drill_db || true
left="$(pgq postgres "SELECT count(*) FROM pg_database WHERE datname = 'aicos_restore_probe'" || true)"
if [[ "$left" == "0" ]]; then emit "temp db dropped" "yes"; CREATED=0; else emit "temp db dropped" "no"; verdict=FAIL; fi

finish "$verdict"
[[ "$verdict" == PASS ]] && exit 0
exit 20

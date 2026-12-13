#!/usr/bin/env bash
# BRA-163: restore a `pg_dump --no-owner --no-acl` dump into a NEW, EMPTY database and re-issue the runtime role's
# grants, in one command. Steps: load the dump (one transaction, stop at the first error) -> ANALYZE ->
# app-role-setup.sql -> app-role-verify.sql compared with app-role-verify.expected-nologin.txt ->
# app-role-smoke.sql (a SELECT and an INSERT as aicos_app, rolled back).
#
#   PGHOST=... PGPORT=... PGUSER=<owner role> packages/db/scripts/restore-with-grants.sh [--new-server] <dump.sql[.gz]> <new-database>
#
# WARNING: psql connects where PGHOST/PGPORT/PGUSER (or the default socket) point, which may be the LIVE server.
# The script prints target_host, target_port, target_user and target_database first; check them. Without
# --new-server the name `aicos_prod` is refused. On a NEW server the compose files create an empty `aicos_prod`:
# pass --new-server to restore into it (still refused when it already has tables). On a server that hosts a live
# database use another name and no flag; the setup step changes the cluster-wide role `aicos_app` (see the runbook).
#
# Connection comes from the usual libpq environment (PGHOST, PGPORT, PGUSER, PGPASSFILE ...); the script reads no
# secret, sets no password and never enables LOGIN (that stays with the founder). The user must be the owner role
# (a superuser, as the image's `aicos` is) because the setup script and the smoke query need it.
# It refuses the live database name `aicos_prod`, anything that is not a plain database name (no connection
# strings), and a target that already has tables. Create the empty target first (`CREATE DATABASE <name>`).
# The setup script changes cluster-wide role attributes: see docs/runbooks/backup-restore.md step 5 before running
# this on the same server as a live database.
# Output: key=value lines. Exit 0 = PASS, 1 = FAIL (ran and something is wrong), 2 = NOT-RUN (refused, nothing written).
set -u -o pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
not_run() { echo "result=NOT-RUN"; echo "not_run_reason=$1"; exit 2; }
fail() { echo "result=FAIL"; echo "fail_reason=$1"; exit 1; }

new_server=0
if [ "${1:-}" = "--new-server" ]; then new_server=1; shift; fi
[ "$#" -eq 2 ] || not_run usage
dump="$1"
db="$2"
[[ "$db" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || not_run bad-database-name
# `aicos_prod` is accepted only with --new-server (the compose files of a new server create an EMPTY aicos_prod),
# and then only while it has no tables (checked below, before anything is written).
if [ "$(printf '%s' "$db" | tr '[:upper:]' '[:lower:]')" = "aicos_prod" ] && [ "$new_server" != "1" ]; then
  not_run live-database-name-refused
fi
echo "target_host=${PGHOST:-default-socket}"
echo "target_port=${PGPORT:-5432}"
echo "target_user=${PGUSER:-default}"
echo "target_database=$db"
[ -f "$dump" ] || not_run dump-not-found
case "$dump" in
  *.gz) gzip -t "$dump" 2>/dev/null || not_run dump-not-valid-gzip; reader=(gunzip -c "$dump") ;;
  *) reader=(cat "$dump") ;;
esac
for f in app-role-setup.sql app-role-verify.sql app-role-verify.expected-nologin.txt app-role-smoke.sql; do
  [ -f "$here/$f" ] || not_run "missing-$f"
done

run_psql() { psql -X -q -v ON_ERROR_STOP=1 -d "$db" "$@"; }

tables="$(run_psql -At -c "SELECT count(*) FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r','p','v','m','S')")" \
  || not_run cannot-connect
[ "$tables" = "0" ] || not_run target-not-empty

"${reader[@]}" | run_psql -1 >/dev/null || fail restore-failed
echo "restored=true"

run_psql -c "ANALYZE" || fail analyze-failed
run_psql -f "$here/app-role-setup.sql" >/dev/null || fail setup-failed
echo "setup_applied=true"

actual="$(run_psql -At -f "$here/app-role-verify.sql" | grep -E '^(app_role_|public_can_create_in_schema=)')" || fail verify-failed
expected="$(grep -v '^$' "$here/app-role-verify.expected-nologin.txt")"
if [ "$actual" = "$expected" ]; then
  echo "verify_matches_expected=true"
else
  echo "verify_matches_expected=false"
  diff <(printf '%s\n' "$expected") <(printf '%s\n' "$actual") | grep '^>' | sed 's/^> /verify_diff=/'
  fail verify-differs
fi

run_psql -f "$here/app-role-smoke.sql" >/dev/null || { echo "smoke_as_app_role=failed"; fail smoke-failed; }
echo "smoke_as_app_role=ok"
echo "result=PASS"

#!/usr/bin/env bash
# BRA-163: restore a `pg_dump --no-owner --no-acl` dump into a NEW, EMPTY database and re-issue the runtime role's
# grants, in one command. Steps: load the dump (one transaction, stop at the first error) -> ANALYZE ->
# app-role-setup.sql -> app-role-verify.sql compared with app-role-verify.expected-nologin.txt ->
# app-role-smoke.sql (a SELECT and an INSERT as aicos_app, rolled back).
#
#   PGHOST=... PGPORT=... PGUSER=<owner role> packages/db/scripts/restore-with-grants.sh <dump.sql[.gz]> <new-database>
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

[ "$#" -eq 2 ] || not_run usage
dump="$1"
db="$2"
[[ "$db" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || not_run bad-database-name
[ "$(printf '%s' "$db" | tr '[:upper:]' '[:lower:]')" != "aicos_prod" ] || not_run live-database-name-refused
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
echo "target_database=$db"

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

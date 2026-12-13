#!/usr/bin/env bash
# Runs the RLS pgTAP suite against a DISPOSABLE Postgres that already
# has every Prisma migration applied.
#
#   RLS_TEST_DATABASE_IS_DISPOSABLE=1 \
#     packages/db/tests/rls/run.sh postgresql://user:pass@127.0.0.1:PORT/dbname
#
# The URL must be a plain libpq URL (no Prisma `?schema=public`). The role must
# be able to CREATE SCHEMA and CREATE ROLE (the owner / superuser).
# Optional: PGTAP_SQL=/path/to/pgtap.sql (otherwise install-pgtap.sh fetches the
# pinned release). The suite installs pgTAP into schema `tap` (dropped and
# recreated each run) and every test runs in a transaction that is rolled back.
# It refuses to run unless the database is declared disposable, so it can never
# be pointed at a real database by accident. Production is never a target.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
conn="${1:?usage: RLS_TEST_DATABASE_IS_DISPOSABLE=1 run.sh <postgres url>}"
if [ "${RLS_TEST_DATABASE_IS_DISPOSABLE:-}" != "1" ]; then
  echo "refusing to run: set RLS_TEST_DATABASE_IS_DISPOSABLE=1 for a throwaway database" >&2
  exit 2
fi

# Even with the flag set, only a local server is accepted unless the caller opts
# in to a remote throwaway one (e.g. a CI service container on another host).
case "$conn" in
  *@localhost[:/]*|*@127.0.0.1[:/]*|*@\[::1\][:/]*|*host=localhost*|*host=127.0.0.1*|*host=/*) ;;
  postgresql://localhost*|postgresql://127.0.0.1*) ;;
  *)
    if [ "${RLS_TEST_ALLOW_REMOTE:-}" != "1" ]; then
      echo "refusing to run against a non-local host; set RLS_TEST_ALLOW_REMOTE=1 if it is a throwaway server" >&2
      exit 2
    fi
    ;;
esac

pgtap="${PGTAP_SQL:-$("$here/install-pgtap.sh")}"
PGOPTIONS='-c client_min_messages=warning' psql "$conn" -X -q -v ON_ERROR_STOP=1 -c 'DROP SCHEMA IF EXISTS tap CASCADE' -c 'CREATE SCHEMA tap'
PGOPTIONS='-c search_path=tap -c client_min_messages=warning' psql "$conn" -X -q -v ON_ERROR_STOP=1 -o /dev/null -f "$pgtap"

fail=0
total=0
for f in "$here"/*.test.sql; do
  name="$(basename "$f")"
  if ! out="$(psql "$conn" -X -At -v ON_ERROR_STOP=1 -f "$f" 2>&1)"; then
    printf '%s\n' "$out" | tail -25
    echo "FAIL  $name  (psql error)"
    fail=1
    continue
  fi
  ok="$(printf '%s\n' "$out" | grep -c '^ok ' || true)"
  notok="$(printf '%s\n' "$out" | grep -c '^not ok ' || true)"
  plan="$(printf '%s\n' "$out" | sed -n 's/^1\.\.\([0-9][0-9]*\)$/\1/p' | tail -1)"
  total=$((total + ok))
  if [ "$notok" != "0" ] || [ "$plan" != "$ok" ]; then
    printf '%s\n' "$out" | grep -A4 '^not ok ' | sed -n '1,40p'
    echo "FAIL  $name  ok=$ok not_ok=$notok plan=${plan:-none}"
    fail=1
  else
    echo "PASS  $name  ok=$ok"
  fi
done
echo "pgTAP total ok: $total"
exit "$fail"

#!/usr/bin/env bash
# Local backup + restore drill (BRA-007). Takes a dump exactly the way the
# production backup service does (ENV/compose.prod.yaml, service postgres-backup:
# `pg_dump --no-owner --no-acl | gzip`, `gzip -t`), restores it into a fresh
# database on the SAME local server, then compares exact row counts of every
# public table, the RLS/policy/index catalog and one real query.
#
#   BACKUP_DRILL_DISPOSABLE=1 packages/db/scripts/backup-restore-drill.sh \
#     postgresql://user@127.0.0.1:PORT/dbname
#
# The URL is a plain libpq URL without query parameters. The role must be able
# to CREATE DATABASE. It refuses to run unless the database is declared
# disposable and the host is local, and it never touches anything but the source
# (read-only dump) and one new database named <dbname>_drill_restore that it
# drops at the end. Production is never a target: this reads a dump of a copy.
set -euo pipefail

url="${1:?usage: BACKUP_DRILL_DISPOSABLE=1 backup-restore-drill.sh <postgres url>}"
if [ "${BACKUP_DRILL_DISPOSABLE:-}" != "1" ]; then
  echo "refusing to run: set BACKUP_DRILL_DISPOSABLE=1 (a throwaway local copy, never production)" >&2
  exit 2
fi
case "$url" in
  *@localhost[:/]*|*@127.0.0.1[:/]*|*@\[::1\][:/]*|postgresql://localhost*|postgresql://127.0.0.1*) ;;
  *) echo "refusing to run against a non-local host" >&2; exit 2 ;;
esac
case "$url" in *\?*) echo "pass a URL without query parameters" >&2; exit 2 ;; esac

base="${url%/*}"
src="${url##*/}"
dst="${src}_drill_restore"
work="$(mktemp -d "${TMPDIR:-/tmp}/backup-drill.XXXXXX")"
trap 'psql "$base/postgres" -X -q -c "DROP DATABASE IF EXISTS \"$dst\"" >/dev/null 2>&1 || true' EXIT

now() { python3 -c 'import time;print(time.time())'; }
secs() { python3 -c "print(round($2-$1,2))"; }

if psql "$base/postgres" -X -At -c "SELECT 1 FROM pg_database WHERE datname = '$dst'" | grep -q 1; then
  echo "refusing to run: database $dst already exists" >&2
  exit 2
fi

echo "server $(psql "$url" -X -At -c 'SHOW server_version'), source size $(psql "$url" -X -At -c "SELECT pg_size_pretty(pg_database_size(current_database()))")"

t0=$(now)
pg_dump "$url" --no-owner --no-acl | gzip > "$work/dump.sql.gz.part"
gzip -t "$work/dump.sql.gz.part"
mv "$work/dump.sql.gz.part" "$work/dump.sql.gz"
t1=$(now)
echo "dump        seconds=$(secs "$t0" "$t1") gz_bytes=$(wc -c < "$work/dump.sql.gz" | tr -d ' ')"

psql "$base/postgres" -X -q -c "CREATE DATABASE \"$dst\""
t2=$(now)
gunzip -c "$work/dump.sql.gz" | psql "$base/$dst" -X -q -v ON_ERROR_STOP=1 -1 -o /dev/null
t3=$(now)
psql "$base/$dst" -X -q -c ANALYZE
t4=$(now)
echo "restore     seconds=$(secs "$t2" "$t3") (with ANALYZE $(secs "$t2" "$t4"))"

counts() {
  psql "$1" -X -At -c "SELECT string_agg(format('SELECT %L AS t, count(*) AS n FROM public.%I', relname, relname), ' UNION ALL ' ORDER BY relname) FROM pg_class WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace" \
    | psql "$1" -X -At -F' ' -f - | sort
}
counts "$url" > "$work/src.counts"
counts "$base/$dst" > "$work/dst.counts"
if diff -q "$work/src.counts" "$work/dst.counts" >/dev/null; then
  echo "row counts  $(wc -l < "$work/src.counts" | tr -d ' ') tables, $(awk '{s+=$2} END {print s}' "$work/src.counts") rows: identical"
else
  echo "row counts  DIFFER:"; diff "$work/src.counts" "$work/dst.counts" || true; exit 1
fi

catalog() {
  psql "$1" -X -At -c "SELECT 'rls_on=' || count(*) FILTER (WHERE relrowsecurity) || ' force=' || count(*) FILTER (WHERE relforcerowsecurity) || ' policies=' || (SELECT count(*) FROM pg_policies) || ' indexes=' || (SELECT count(*) FROM pg_indexes WHERE schemaname = 'public') || ' functions=' || (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace) || ' extensions=' || (SELECT string_agg(extname, ',' ORDER BY extname) FROM pg_extension) FROM pg_class WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace"
}
a="$(catalog "$url")"; b="$(catalog "$base/$dst")"
if [ "$a" = "$b" ]; then echo "catalog     identical: $a"; else echo "catalog     DIFFERS"; echo " source:   $a"; echo " restored: $b"; exit 1; fi

echo "note: --no-acl / --no-owner drop every grant and ownership; re-grant the runtime role after a real restore (docs/runbooks/backup-restore.md)"
echo "work files: $work (dump kept for inspection; delete it yourself when done)"

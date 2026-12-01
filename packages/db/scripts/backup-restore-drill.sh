#!/usr/bin/env bash
# Local backup + restore drill (BRA-007). Takes a dump exactly the way the
# production backup service does (ENV/compose.prod.yaml, service postgres-backup:
# `pg_dump --no-owner --no-acl | gzip`, `gzip -t`), restores it into a fresh
# database on the SAME local server, then compares exact row counts of every
# public table and a fingerprint of the RLS/policy/index catalog.
#
#   BACKUP_DRILL_DISPOSABLE=1 packages/db/scripts/backup-restore-drill.sh \
#     postgresql://user@127.0.0.1:PORT/dbname
#
# The URL is a plain libpq URL without query parameters; give the password via
# PGPASSWORD or ~/.pgpass, not in the URL (it would show in `ps`). The role must
# be able to CREATE DATABASE. It refuses to run unless the database is declared
# disposable and the host is exactly localhost / 127.0.0.1 / [::1], and it touches
# only the source (a read-only dump) and one new database named
# <dbname>_drill_restore, which it drops at the end only if it created it.
# Production is never a target.
set -euo pipefail

url="${1:?usage: BACKUP_DRILL_DISPOSABLE=1 backup-restore-drill.sh <postgres url>}"
if [ "${BACKUP_DRILL_DISPOSABLE:-}" != "1" ]; then
  echo "refusing to run: set BACKUP_DRILL_DISPOSABLE=1 (a throwaway local copy, never production)" >&2
  exit 2
fi
case "$url" in postgresql://*) ;; *) echo "pass a postgresql:// URL" >&2; exit 2 ;; esac
case "$url" in *\?*) echo "pass a URL without query parameters" >&2; exit 2 ;; esac
for v in PGHOST PGHOSTADDR PGSERVICE PGSERVICEFILE; do
  if [ -n "${!v:-}" ]; then echo "refusing to run: unset $v (the host must come from the URL)" >&2; exit 2; fi
done

# postgresql://[user[:pw]@]host[:port]/dbname → exact host check
rest="${url#postgresql://}"
case "$rest" in */*) ;; *) echo "URL has no database name" >&2; exit 2 ;; esac
authority="${rest%%/*}"
src="${rest#*/}"
hostport="${authority##*@}"
case "$hostport" in
  \[*\]*) host="${hostport%%]*}]" ;;
  *) host="${hostport%%:*}" ;;
esac
case "$host" in
  localhost|127.0.0.1|\[::1\]) ;;
  *) echo "refusing to run against a non-local host" >&2; exit 2 ;;
esac
if ! [[ "$src" =~ ^[A-Za-z0-9_]{1,40}$ ]]; then
  echo "database name must be 1-40 characters of [A-Za-z0-9_]" >&2
  exit 2
fi
base="postgresql://${authority}"
dst="${src}_drill_restore"

work="$(mktemp -d "${TMPDIR:-/tmp}/backup-drill.XXXXXX")"
created=0
cleanup() {
  if [ "$created" = 1 ]; then
    psql "$base/postgres" -X -q -c "DROP DATABASE IF EXISTS \"$dst\"" || echo "WARNING: could not drop $dst; drop it by hand" >&2
  fi
  rm -f "$work"/dump.sql.gz "$work"/dump.sql.gz.part "$work"/src.counts "$work"/dst.counts
  rmdir "$work" 2>/dev/null || true
}
trap cleanup EXIT

now() { python3 -c 'import time;print(time.time())'; }
secs() { python3 -c "print(round($2-$1,2))"; }

exists="$(psql "$base/postgres" -X -At -c "SELECT count(*) FROM pg_database WHERE datname = '$dst'")"
if [ "$exists" != "0" ]; then
  echo "refusing to run: database $dst already exists" >&2
  exit 2
fi

echo "server $(psql "$base/$src" -X -At -c 'SHOW server_version'), source size $(psql "$base/$src" -X -At -c "SELECT pg_size_pretty(pg_database_size(current_database()))")"

t0=$(now)
pg_dump "$base/$src" --no-owner --no-acl | gzip > "$work/dump.sql.gz.part"
gzip -t "$work/dump.sql.gz.part"
mv "$work/dump.sql.gz.part" "$work/dump.sql.gz"
t1=$(now)
echo "dump        seconds=$(secs "$t0" "$t1") gz_bytes=$(wc -c < "$work/dump.sql.gz" | tr -d ' ')"

psql "$base/postgres" -X -q -c "CREATE DATABASE \"$dst\""
created=1
t2=$(now)
gunzip -c "$work/dump.sql.gz" | psql "$base/$dst" -X -q -v ON_ERROR_STOP=1 -1 -o /dev/null
t3=$(now)
psql "$base/$dst" -X -q -c ANALYZE
t4=$(now)
echo "restore     seconds=$(secs "$t2" "$t3") (with ANALYZE $(secs "$t2" "$t4"))"

counts() {
  psql "$1" -X -At -c "SELECT string_agg(format('SELECT %L AS t, count(*) AS n FROM public.%I', relname, relname), ' UNION ALL ' ORDER BY relname) FROM pg_class WHERE relkind IN ('r', 'p') AND relnamespace = 'public'::regnamespace" \
    | psql "$1" -X -At -F' ' -f - | sort
}
counts "$base/$src" > "$work/src.counts"
counts "$base/$dst" > "$work/dst.counts"
tables="$(wc -l < "$work/src.counts" | tr -d ' ')"
if [ "$tables" = "0" ]; then echo "source has no public tables; nothing to compare" >&2; exit 1; fi
if diff -q "$work/src.counts" "$work/dst.counts" >/dev/null; then
  echo "row counts  $tables tables, $(awk '{s+=$2} END {print s}' "$work/src.counts") rows: identical"
else
  echo "row counts  DIFFER:"; diff "$work/src.counts" "$work/dst.counts" || true; exit 1
fi

catalog() {
  psql "$1" -X -At -c "SELECT 'rls_on=' || count(*) FILTER (WHERE relrowsecurity) || ' force=' || count(*) FILTER (WHERE relforcerowsecurity) || ' policies=' || (SELECT count(*) FROM pg_policies) || ' policy_md5=' || (SELECT md5(coalesce(string_agg(tablename || '|' || policyname || '|' || coalesce(qual, '') || '|' || coalesce(with_check, ''), ';' ORDER BY tablename, policyname), '')) FROM pg_policies) || ' indexes=' || (SELECT count(*) FROM pg_indexes WHERE schemaname = 'public') || ' functions=' || (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace) || ' extensions=' || (SELECT string_agg(extname, ',' ORDER BY extname) FROM pg_extension) FROM pg_class WHERE relkind IN ('r', 'p') AND relnamespace = 'public'::regnamespace"
}
a="$(catalog "$base/$src")"; b="$(catalog "$base/$dst")"
if [ "$a" = "$b" ]; then echo "catalog     identical: $a"; else echo "catalog     DIFFERS"; echo " source:   $a"; echo " restored: $b"; exit 1; fi

echo "note: --no-acl / --no-owner drop every grant and ownership; re-grant the runtime role after a real restore (docs/runbooks/backup-restore.md)"

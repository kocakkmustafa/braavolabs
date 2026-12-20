#!/usr/bin/env bash
# BRA-359 alone, ON the production host: row-level security on `tenants` with the DELETE-only policy, without a deploy.
# Executed through `ssh ... 'bash -s -- <mode>'` by .github/workflows/ops-tenants-delete-policy.yml; never from a laptop.
#
# stdin carries two base64 assignments (written by the workflow) followed by this script:
#   MIGRATION_SQL_B64  packages/db/prisma/migrations/20261212100000_tenants_delete_policy/migration.sql (unchanged)
#   ROLLBACK_SQL_B64   scripts/tenants-delete-policy-rollback.sql
# Nothing is written to the server's disk; the SQL is fed to `psql -f -` through `docker exec -i`.
#
# Modes
#   check     (writes nothing): guards and the readback in a READ ONLY session. PRECHECK-PASS when the state is either
#             `before` (RLS off, no policy on tenants) or `applied` (RLS on, not forced, exactly the four policies of the
#             migration with their exact expressions); `state=` says which. Usable before AND after apply/rollback.
#   apply     the one write: only from state `before`. The migration file in ONE transaction (psql -1, ON_ERROR_STOP,
#             its own SET LOCAL lock_timeout 5s), then the readback: PASS only when the state is `applied`, the count of
#             RLS-enabled tables went up by exactly one, the forced count and the table count did not move. If the
#             readback after a successful write is not that, the rollback file runs at once (auto_rolled_back=) and
#             the result is FAIL.
#   rollback  only from state `applied` AND while the migration ledger does not list the migration as applied (a regular
#             deploy that recorded it owns it then): the rollback file in ONE transaction, readback must be `before`.
# The migration ledger is never written: a later regular deploy applies the (idempotent) migration file again and
# records it. No row is read or changed; the readback reads only catalog tables.
# Output: ONLY fixed `key=value` lines (true|false|absent|a number|a fixed word). psql/docker stderr is discarded.
# Exit: 0 PASS / PRECHECK-PASS, 10 NOT RUN (a precondition failed, nothing was written), 20 FAIL.
set +x
set -u
set -o pipefail
umask 077
trap '' PIPE
export PGDATABASE=
exec 3>&1

readonly MODE="${1:-check}"
readonly POSTGRES_CT="aicos-postgres"
readonly DB_USER="aicos"
readonly LIVE_DB="aicos_prod"
readonly MIGRATION_NAME="20261212100000_tenants_delete_policy"

RESULT_PRINTED=0
emit() {
  local key="$1" value="$2"
  local key_re='^[a-z][a-z0-9_]{2,45}$' value_re='^(true|false|absent|[0-9]{1,6}|[A-Z][A-Z-]{2,20}|[a-z][a-z-]{1,39})$'
  [[ "$key" =~ $key_re ]] || key="invalid_key"
  [[ "$value" =~ $value_re ]] || value="invalid"
  printf '%s=%s\n' "$key" "$value" >&3
}
finish() { if [[ "$RESULT_PRINTED" == 0 ]]; then RESULT_PRINTED=1; emit result "$1"; fi; exit "$2"; }
not_run() { emit not_run_reason "$1"; finish NOT-RUN 10; }
fail() { emit fail_reason "$1"; finish FAIL 20; }
trap 'exit 66' HUP INT TERM

run_sql() {  # $1 = SQL text, $2 = PGOPTIONS, then extra psql flags
  local sql="$1" opts="$2"; shift 2
  printf '%s\n' "$sql" | sudo -n docker exec -i -e PGDATABASE= -e "PGOPTIONS=$opts" "$POSTGRES_CT" \
    psql -X -q -At -U "$DB_USER" -d "$LIVE_DB" -v ON_ERROR_STOP=1 "$@" -f - 2>/dev/null 3>&-
}
readonly RO_OPTS="-c default_transaction_read_only=on -c statement_timeout=10000"
readonly RW_OPTS="-c statement_timeout=60000"

# One read-only query; catalog only. tenants_delete_qual_ok compares the deparsed expression PostgreSQL stores.
readonly READBACK_SQL="WITH t AS (SELECT c.oid, c.relrowsecurity, c.relforcerowsecurity FROM pg_class c WHERE c.oid = to_regclass('public.tenants')),
p AS (SELECT policyname, permissive, roles::text AS roles, cmd, qual, with_check FROM pg_policies WHERE schemaname = 'public' AND tablename = 'tenants')
SELECT 'tenants_table_present=' || (SELECT count(*) = 1 FROM t)::text
UNION ALL SELECT 'tenants_rls_enabled=' || coalesce((SELECT relrowsecurity FROM t), false)::text
UNION ALL SELECT 'tenants_rls_forced=' || coalesce((SELECT relforcerowsecurity FROM t), false)::text
UNION ALL SELECT 'tenants_policies_total=' || (SELECT count(*) FROM p)
UNION ALL SELECT 'tenants_select_policy_ok=' || EXISTS (SELECT 1 FROM p WHERE policyname = 'tenants_select' AND permissive = 'PERMISSIVE' AND roles = '{public}' AND cmd = 'SELECT' AND qual = 'true' AND with_check IS NULL)::text
UNION ALL SELECT 'tenants_insert_policy_ok=' || EXISTS (SELECT 1 FROM p WHERE policyname = 'tenants_insert' AND permissive = 'PERMISSIVE' AND roles = '{public}' AND cmd = 'INSERT' AND qual IS NULL AND with_check = 'true')::text
UNION ALL SELECT 'tenants_update_policy_ok=' || EXISTS (SELECT 1 FROM p WHERE policyname = 'tenants_update' AND permissive = 'PERMISSIVE' AND roles = '{public}' AND cmd = 'UPDATE' AND qual = 'true' AND with_check = 'true')::text
UNION ALL SELECT 'tenants_delete_policy_ok=' || EXISTS (SELECT 1 FROM p WHERE policyname = 'tenants_delete' AND permissive = 'PERMISSIVE' AND roles = '{public}' AND cmd = 'DELETE' AND qual = '((current_tenant_id() IS NOT NULL) AND (id = current_tenant_id()))' AND with_check IS NULL)::text
UNION ALL SELECT 'current_tenant_id_present=' || (to_regprocedure('public.current_tenant_id()') IS NOT NULL)::text
UNION ALL SELECT 'tables_total=' || (SELECT count(*) FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r','p'))
UNION ALL SELECT 'tables_rls_enabled=' || (SELECT count(*) FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r','p') AND relrowsecurity)
UNION ALL SELECT 'tables_rls_forced=' || (SELECT count(*) FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r','p') AND relforcerowsecurity)
UNION ALL SELECT 'session_superuser=' || (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)::text
UNION ALL SELECT 'session_owns_tenants=' || coalesce((SELECT c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user) FROM pg_class c WHERE c.oid = to_regclass('public.tenants')), false)::text
UNION ALL SELECT 'database_is_live=' || (current_database() = 'aicos_prod')::text"
# Separate statement. A missing ledger table makes this query fail (the name is resolved at planning), which stops the run.
readonly LEDGER_SQL="SELECT 'ledger_migration_applied=' || CASE
  WHEN to_regclass('public._prisma_migrations') IS NULL THEN 'absent'
  WHEN EXISTS (SELECT 1 FROM public._prisma_migrations WHERE migration_name = '${MIGRATION_NAME}' AND finished_at IS NOT NULL AND rolled_back_at IS NULL) THEN 'true'
  ELSE 'false' END"

value_of() { local line; while IFS= read -r line; do [[ "${line%%=*}" == "$1" ]] && { printf '%s' "${line#*=}"; return 0; }; done <<< "$2"; return 0; }

# Reads, validates and prints one readback with a prefix; sets STATE (before|applied|other) and READ (the raw text).
READ=""; STATE=""
readback() {  # $1 = prefix
  local out line key value bad=0
  out="$(run_sql "$READBACK_SQL" "$RO_OPTS")" || return 1
  out+=$'\n'"$(run_sql "$LEDGER_SQL" "$RO_OPTS")" || return 1
  while IFS= read -r line; do
    [[ -n "$line" ]] || continue
    key="${line%%=*}"; value="${line#*=}"
    if [[ "$line" == *=* && "$key" =~ ^[a-z][a-z_]{2,40}$ && "$value" =~ ^(true|false|absent|[0-9]{1,6})$ ]]; then emit "${1}_${key}" "$value"; else bad=1; fi
  done <<< "$out"
  [[ "$bad" == 0 ]] || return 2
  READ="$out"
  local en fo tot
  en="$(value_of tenants_rls_enabled "$out")"; fo="$(value_of tenants_rls_forced "$out")"; tot="$(value_of tenants_policies_total "$out")"
  if [[ "$en" == false && "$fo" == false && "$tot" == 0 ]]; then STATE=before
  elif [[ "$en" == true && "$fo" == false && "$tot" == 4 \
     && "$(value_of tenants_select_policy_ok "$out")" == true && "$(value_of tenants_insert_policy_ok "$out")" == true \
     && "$(value_of tenants_update_policy_ok "$out")" == true && "$(value_of tenants_delete_policy_ok "$out")" == true ]]; then STATE=applied
  else STATE=other; fi
  emit "${1}_state" "$STATE"
  return 0
}

[[ "$MODE" =~ ^(check|apply|rollback)$ ]] || not_run "bad-mode"
emit run_mode "$MODE"

# ---- payload ----------------------------------------------------------------------------------------------------
b64_re='^[A-Za-z0-9+/]+=*$'
for v in "${MIGRATION_SQL_B64:-}" "${ROLLBACK_SQL_B64:-}"; do [[ -n "$v" && "$v" =~ $b64_re ]] || not_run "payload-missing"; done
MIGRATION_SQL="$(printf '%s' "$MIGRATION_SQL_B64" | base64 -d 2>/dev/null)" || not_run "payload-undecodable"
ROLLBACK_SQL="$(printf '%s' "$ROLLBACK_SQL_B64" | base64 -d 2>/dev/null)" || not_run "payload-undecodable"
[[ -n "$MIGRATION_SQL" && -n "$ROLLBACK_SQL" ]] || not_run "payload-undecodable"
# Both files may only touch `tenants` policies and its RLS flag (whole comment lines removed first): no DELETE/TRUNCATE/
# UPDATE/INSERT statement, no DROP TABLE, no role or password statement, no FORCE.
sql_clean() {
  local code
  code="$(printf '%s\n' "$1" | grep -Ev '^[[:space:]]*--' || true)"
  ! printf '%s\n' "$code" | grep -Eiq '(^|[^[:alnum:]_])(delete[[:space:]]+from|truncate|update[[:space:]]+[a-z_"]+[[:space:]]+set|insert[[:space:]]+into|drop[[:space:]]+(table|schema|database|role|function)|password|role|force|grant|revoke|alter[[:space:]]+system)([^[:alnum:]_]|$)'
}
if sql_clean "$MIGRATION_SQL" && sql_clean "$ROLLBACK_SQL"; then emit payload_sql_clean true; else emit payload_sql_clean false; not_run "payload-sql-not-clean"; fi
emit payload_ok true

# ---- host and guards --------------------------------------------------------------------------------------------
if sudo -n docker info >/dev/null 2>&1 </dev/null; then emit docker_ok true; else emit docker_ok false; not_run "docker-unavailable"; fi
running="$(sudo -n docker inspect -f '{{.State.Running}}' "$POSTGRES_CT" 2>/dev/null </dev/null || true)"
if [[ "$running" == true ]]; then emit container_running true; else emit container_running false; not_run "container-not-running"; fi

readback before; rc=$?
[[ "$rc" == 0 ]] || { [[ "$rc" == 2 ]] && not_run "readback-malformed"; not_run "readback-failed"; }
BEFORE="$READ"; BEFORE_STATE="$STATE"
[[ "$(value_of database_is_live "$BEFORE")" == true ]] || not_run "wrong-database"
[[ "$(value_of tenants_table_present "$BEFORE")" == true ]] || not_run "tenants-missing"
[[ "$(value_of current_tenant_id_present "$BEFORE")" == true ]] || not_run "current-tenant-id-missing"
[[ "$(value_of session_owns_tenants "$BEFORE")" == true ]] || not_run "session-not-table-owner"

if [[ "$MODE" == check ]]; then
  [[ "$BEFORE_STATE" == other ]] && fail "state-unexpected"
  finish PRECHECK-PASS 0
fi

check_counts() {  # $1 = expected change of tables_rls_enabled (1 or -1); emits *_unchanged / rls_enabled_delta_ok
  local ok=0 b a
  b="$(value_of tables_rls_enabled "$BEFORE")"; a="$(value_of tables_rls_enabled "$READ")"
  if [[ "$b" =~ ^[0-9]+$ && "$a" =~ ^[0-9]+$ ]] && (( 10#$a - 10#$b == $1 )); then emit rls_enabled_delta_ok true; else emit rls_enabled_delta_ok false; ok=1; fi
  for k in tables_total tables_rls_forced; do
    if [[ -n "$(value_of "$k" "$READ")" && "$(value_of "$k" "$BEFORE")" == "$(value_of "$k" "$READ")" ]]; then emit "${k}_unchanged" true; else emit "${k}_unchanged" false; ok=1; fi
  done
  return "$ok"
}

# Undo a write whose readback is wrong, unless a deploy recorded the migration in between (then it is the ledger's).
auto_rollback() {
  local ledger
  ledger="$(run_sql "$LEDGER_SQL" "$RO_OPTS" || true)"
  if [[ "$ledger" != "ledger_migration_applied=true" ]] && run_sql "$ROLLBACK_SQL" "$RW_OPTS" -1 >/dev/null && readback rolled && [[ "$STATE" == before ]]; then
    emit auto_rolled_back true
  else
    emit auto_rolled_back false
  fi
}

if [[ "$MODE" == apply ]]; then
  [[ "$BEFORE_STATE" == before ]] || not_run "state-not-before"
  if ! run_sql "$MIGRATION_SQL" "$RW_OPTS" -1 >/dev/null; then
    emit migration_applied false
    # psql failing does not prove nothing was committed (a client or docker error after COMMIT): read the state back.
    if readback after && [[ "$STATE" != before ]]; then auto_rollback; fi
    fail "migration-sql-failed"
  fi
  emit migration_applied true
  if readback after && [[ "$STATE" == applied ]] && check_counts 1; then finish PASS 0; fi
  auto_rollback
  fail "after-readback-differs"
fi

# rollback
[[ "$BEFORE_STATE" == applied ]] || not_run "state-not-applied"
[[ "$(value_of ledger_migration_applied "$BEFORE")" != true ]] || not_run "ledger-records-migration"
if ! run_sql "$ROLLBACK_SQL" "$RW_OPTS" -1 >/dev/null; then emit rollback_applied false; readback after || true; fail "rollback-sql-failed"; fi
emit rollback_applied true
if readback after && [[ "$STATE" == before ]] && check_counts -1; then finish PASS 0; fi
fail "after-readback-differs"

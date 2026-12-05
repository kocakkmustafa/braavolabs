#!/usr/bin/env bash
# BRA-174 step 1: create / harden the restricted runtime role `aicos_app` (NOLOGIN) ON the production host.
# Executed through `ssh ... 'bash -s -- <mode>'` by .github/workflows/ops-app-role-setup.yml; never from a laptop.
#
# stdin carries three base64 assignments (written by the workflow) followed by this script:
#   SETUP_SQL_B64     packages/db/scripts/app-role-setup.sql
#   VERIFY_SQL_B64    packages/db/scripts/app-role-verify.sql
#   EXPECTED_B64      packages/db/scripts/app-role-verify.expected-nologin.txt
# so the SQL travels on the SSH stdin only: nothing is written to the server's disk, no argument or
# environment variable carries data. The SQL is fed to `psql -f -` through `docker exec -i` (stdin of that
# command is a pipe of its own: this script itself arrives on stdin and no child may eat the rest of it).
#
# What it does
#   check  (writes nothing): payload and SQL sanity, docker/container, guard SELECTs in a READ ONLY session,
#          then app-role-verify.sql ("before" reading). Result PRECHECK-PASS, or FAIL with apply_would_fail=yes plus one
#          apply_would_fail_reason label per before-state the setup SQL cannot repair (role-has-login, public-can-create-schema,
#          role-has-memberships, role-has-settings, role-owns-objects): an apply from there would write and then fail.
#          apply refuses the same states with NOT RUN (exit 10) BEFORE its write.
#   apply  (the ONE write): the same checks, then app-role-setup.sql in ONE transaction (psql -1, ON_ERROR_STOP:
#          any error rolls everything back), then app-role-verify.sql again ("after"). PASS only when the
#          after-reading equals app-role-verify.expected-nologin.txt LINE FOR LINE and the table count and the
#          row-level-security flags are unchanged. No password, no LOGIN, no DROP: a payload whose setup SQL
#          (comments removed) contains PASSWORD, a bare LOGIN or DROP is refused before anything runs.
# Output: ONLY fixed `key=value` lines, values are true|false|n/a|absent|a number|an upper-case result word.
# Every verify line is re-checked here (key and value shape) before it is printed; the workflow filters a
# second time. No role name besides the fixed ones, no data, no DSN, no path, no error text, no secret is ever
# printed; psql/docker stderr is discarded.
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
readonly RUNTIME_ROLE="aicos_app"

RESULT_PRINTED=0

# Only fixed key=value lines reach stdout.
emit() {
  local key="$1" value="$2"
  local key_re='^[a-z][a-z0-9_]{2,45}$' value_re='^(true|false|n/a|absent|[0-9]{1,6}|[A-Z][A-Z-]{2,20}|[a-z][a-z-]{1,39})$'
  [[ "$key" =~ $key_re ]] || key="invalid_key"
  [[ "$value" =~ $value_re ]] || value="invalid"
  printf '%s=%s\n' "$key" "$value" >&3
}

finish() {  # $1 = result word, $2 = exit code
  if [[ "$RESULT_PRINTED" == 0 ]]; then RESULT_PRINTED=1; emit result "$1"; fi
  exit "$2"
}
not_run() { emit not_run_reason "$1"; finish NOT-RUN 10; }
fail() { emit fail_reason "$1"; finish FAIL 20; }
trap 'exit 66' HUP INT TERM

# $1 = SQL text, $2 = PGOPTIONS, then extra psql flags. stdout = query output, stderr discarded.
run_sql() {
  local sql="$1" opts="$2"; shift 2
  printf '%s\n' "$sql" | sudo -n docker exec -i -e PGDATABASE= -e "PGOPTIONS=$opts" "$POSTGRES_CT" \
    psql -X -q -At -U "$DB_USER" -d "$LIVE_DB" -v ON_ERROR_STOP=1 "$@" -f - 2>/dev/null 3>&-
}
readonly RO_OPTS="-c default_transaction_read_only=on -c statement_timeout=10000"
readonly RW_OPTS="-c lock_timeout=5000 -c statement_timeout=120000"

# Print `key=value` lines of a verify output with the given prefix; returns 1 when any line is malformed.
emit_verify() {  # $1 = prefix, $2 = verify text
  local prefix="$1" line key value bad=0 n=0
  while IFS= read -r line; do
    [[ -n "$line" ]] || continue
    key="${line%%=*}"; value="${line#*=}"
    if [[ "$line" == *=* && "$key" =~ ^[a-z][a-z_]{2,40}$ && "$value" =~ ^(true|false|n/a|absent|[0-9]{1,6})$ ]]; then
      emit "${prefix}_${key}" "$value"; n=$((n + 1))
    else
      bad=1
    fi
  done <<< "$2"
  emit "${prefix}_verify_lines" "$n"
  return "$bad"
}
value_of() {  # $1 = key, $2 = verify text -> the value (empty when absent)
  local line
  while IFS= read -r line; do
    [[ "${line%%=*}" == "$1" ]] && { printf '%s' "${line#*=}"; return 0; }
  done <<< "$2"
  return 0
}

[[ "$MODE" =~ ^(check|apply)$ ]] || not_run "bad-mode"
emit run_mode "$MODE"

# ---- payload --------------------------------------------------------------------------------------------------
b64_re='^[A-Za-z0-9+/]+=*$'
for v in "${SETUP_SQL_B64:-}" "${VERIFY_SQL_B64:-}" "${EXPECTED_B64:-}"; do
  [[ -n "$v" && "$v" =~ $b64_re ]] || not_run "payload-missing"
done
SETUP_SQL="$(printf '%s' "$SETUP_SQL_B64" | base64 -d 2>/dev/null)" || not_run "payload-undecodable"
VERIFY_SQL="$(printf '%s' "$VERIFY_SQL_B64" | base64 -d 2>/dev/null)" || not_run "payload-undecodable"
EXPECTED="$(printf '%s' "$EXPECTED_B64" | base64 -d 2>/dev/null)" || not_run "payload-undecodable"
[[ -n "$SETUP_SQL" && -n "$VERIFY_SQL" && -n "$EXPECTED" ]] || not_run "payload-undecodable"
emit payload_ok true

# The setup SQL must carry no secret-setting or destructive statement. Comments are removed first: its header
# talks about the password step that is NOT done here.
#   Only WHOLE comment lines are dropped (a line whose first non-blank characters are `--`). A trailing `-- ...` is NOT cut: a `--` inside a
#   string literal must not be able to hide the rest of its line from this scan (review of #388, Düşük-3). The scan is therefore stricter than
#   a real SQL parser, never looser; the shipped SQL has no trailing comment that names these words (a test keeps it so).
setup_code="$(printf '%s\n' "$SETUP_SQL" | grep -Ev '^[[:space:]]*--' || true)"
if printf '%s\n' "$setup_code" | grep -Eiq '(^|[^[:alnum:]_])(password|login|drop|alter[[:space:]]+system)([^[:alnum:]_]|$)'; then
  emit setup_sql_clean false
  not_run "setup-sql-not-clean"
fi
emit setup_sql_clean true
# The verify SQL must be ONE query statement (comments removed): it starts with WITH or SELECT and holds at most one
# `;`. (Words such as 'CREATE' or 'UPDATE' appear inside its has_*_privilege() string arguments, so a keyword scan
# would be wrong.) It also always runs in a READ ONLY session (RO_OPTS), which refuses a hidden write.
verify_code="$(printf '%s\n' "$VERIFY_SQL" | sed 's/--.*$//')"
verify_first="$(printf '%s' "$verify_code" | tr -s '[:space:]' ' ' | sed 's/^ //' | cut -d' ' -f1 | tr '[:lower:]' '[:upper:]')"
verify_semis="$(printf '%s' "$verify_code" | tr -cd ';' | wc -c | tr -d ' ')"
if [[ ! "$verify_first" =~ ^(WITH|SELECT)$ || "$verify_semis" -gt 1 ]]; then
  emit verify_sql_read_only false
  not_run "verify-sql-not-read-only"
fi
emit verify_sql_read_only true

# ---- host -----------------------------------------------------------------------------------------------------
if sudo -n docker info >/dev/null 2>&1 </dev/null; then emit docker_ok true; else emit docker_ok false; not_run "docker-unavailable"; fi
running="$(sudo -n docker inspect -f '{{.State.Running}}' "$POSTGRES_CT" 2>/dev/null </dev/null || true)"
if [[ "$running" == true ]]; then emit container_running true; else emit container_running false; not_run "container-not-running"; fi

# ---- guard (read-only session) --------------------------------------------------------------------------------
readonly GUARD_SQL="SELECT 'guard_tables_not_owned=' || (SELECT count(*) FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p') AND c.relowner <> (SELECT oid FROM pg_roles WHERE rolname = current_user))
UNION ALL SELECT 'guard_session_is_runtime_role=' || (current_user = 'aicos_app')::text
UNION ALL SELECT 'guard_database_is_live=' || (current_database() = 'aicos_prod')::text
UNION ALL SELECT 'guard_session_superuser=' || (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)::text
UNION ALL SELECT 'guard_public_tables=' || (SELECT count(*) FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p'))"
guard_out="$(run_sql "$GUARD_SQL" "$RO_OPTS")" || not_run "guard-query-failed"
guard_bad=0
while IFS= read -r line; do
  [[ -n "$line" ]] || continue
  key="${line%%=*}"; value="${line#*=}"
  if [[ "$key" =~ ^guard_[a-z_]{3,32}$ && "$value" =~ ^(true|false|[0-9]{1,6})$ ]]; then emit "$key" "$value"; else guard_bad=1; fi
done <<< "$guard_out"
[[ "$guard_bad" == 0 ]] || not_run "guard-output-malformed"
[[ "$(value_of guard_tables_not_owned "$guard_out")" == 0 ]] || not_run "tables-not-owned-by-session-user"
[[ "$(value_of guard_session_is_runtime_role "$guard_out")" == false ]] || not_run "session-is-runtime-role"
[[ "$(value_of guard_database_is_live "$guard_out")" == true ]] || not_run "wrong-database"

# ---- before reading (read-only) -------------------------------------------------------------------------------
before="$(run_sql "$VERIFY_SQL" "$RO_OPTS")" || not_run "verify-query-failed"
emit_verify before "$before" || not_run "verify-output-malformed"

# How many expected lines the BEFORE reading already matches (informational; all 23 on a finished setup).
expected_total=0
for exp in $EXPECTED; do expected_total=$((expected_total + 1)); done
emit expected_lines_total "$expected_total"
count_matches() {  # $1 = verify text
  local exp m=0
  for exp in $EXPECTED; do
    grep -Fxq -- "$exp" <<< "$1" && m=$((m + 1))
  done
  printf '%s' "$m"
}
before_matched="$(count_matches "$before")"
emit before_expected_matched "$before_matched"

# ---- would apply fail? (decided from the BEFORE reading, read-only) -------------------------------------------
# app-role-setup.sql never sets NOLOGIN, never revokes PUBLIC's CREATE on the schema, never resets the role's settings, never drops what it
# owns, and the verify reading cannot say who granted a membership (apply's own REVOKE only removes grants made by the session user). So each of
# these before-states ends an apply in `verify-differs-from-expected` AFTER the role was already created/changed. Say so up front: check FAILS,
# apply stops before the write. A membership is reported even when apply's REVOKE could remove it: the safe side, a person looks.
blockers=""
add_blocker() { blockers="$blockers $1"; emit apply_would_fail_reason "$1"; }
num_gt0() { [[ "$1" =~ ^[0-9]{1,6}$ ]] && (( 10#$1 > 0 )); }
[[ "$(value_of app_role_login "$before")" == true ]] && add_blocker role-has-login
[[ "$(value_of public_can_create_in_schema "$before")" == true ]] && add_blocker public-can-create-schema
num_gt0 "$(value_of app_role_memberships "$before")" && add_blocker role-has-memberships
num_gt0 "$(value_of app_role_guc_settings "$before")" && add_blocker role-has-settings
num_gt0 "$(value_of app_role_owned_objects "$before")" && add_blocker role-owns-objects
if [[ -n "$blockers" ]]; then emit apply_would_fail yes; else emit apply_would_fail no; fi

if [[ "$MODE" == check ]]; then
  [[ -z "$blockers" ]] || fail "apply-would-fail"
  finish PRECHECK-PASS 0
fi
[[ -z "$blockers" ]] || not_run "apply-would-fail"

# ---- apply: the one write -------------------------------------------------------------------------------------
if ! run_sql "$SETUP_SQL" "$RW_OPTS" -1 >/dev/null; then
  emit setup_applied false          # one transaction: nothing was changed
  fail "setup-sql-failed"
fi
emit setup_applied true

after="$(run_sql "$VERIFY_SQL" "$RO_OPTS")" || fail "after-verify-failed"
emit_verify after "$after" || fail "after-verify-malformed"

after_matched="$(count_matches "$after")"
emit after_expected_matched "$after_matched"
if [[ "$after_matched" == "$expected_total" && "$expected_total" -gt 0 ]]; then emit verify_matches_expected true; else emit verify_matches_expected false; fi
for k in tables_total tables_rls_enabled tables_rls_forced; do
  [[ "$(value_of "$k" "$before")" == "$(value_of "$k" "$after")" && -n "$(value_of "$k" "$after")" ]] || { emit "${k}_unchanged" false; unchanged_bad=1; continue; }
  emit "${k}_unchanged" true
done
[[ "${unchanged_bad:-0}" == 0 ]] || fail "tables-or-rls-changed"
[[ "$after_matched" == "$expected_total" ]] || fail "verify-differs-from-expected"
finish PASS 0

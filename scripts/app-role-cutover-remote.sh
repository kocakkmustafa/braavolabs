#!/usr/bin/env bash
# BRA-174 step 2: give the restricted runtime role `aicos_app` a login password and point the API at it. Runs ON the production host,
# through `ssh ... 'bash -s -- <mode>'`, started by the MAIN ACCOUNT BY HAND via scripts/app-role-cutover-run.sh, NEVER by a workflow (a workflow's
# log is public) and only on a separate, written approval. The founder's decision 2a: the password is made on the server and nobody sees it.
#
# stdin carries three assignments (written by the runner command) followed by this script:
#   APPROVED_SHA      the 40-hex commit the runner command checked out (main, clean, equal to the approved SHA); only its shape is checked here
#   VERIFY_SQL_B64    packages/db/scripts/app-role-verify.sql
#   EXPECTED_B64      packages/db/scripts/app-role-verify.expected-nologin.txt   (the LOGIN expectation is that file with app_role_login=true)
#
# Modes
#   check     (writes nothing, makes no password): payload shape, docker, both containers, the .env has NO RUNTIME_DATABASE_URL yet, log_statement is
#             `none`, the BEFORE reading equals the NOLOGIN expected file (step 1 is done), the API container's compose files are the release files.
#   apply     the same checks, then: dated .env backup (600) -> `openssl rand -hex 32` (a shell variable only) -> ONE psql transaction fed on stdin:
#             ALTER ROLE aicos_app LOGIN PASSWORD ... (with this session's statement logging switched off) -> RUNTIME_DATABASE_URL appended to .env ->
#             API recreated (compose, only the api service) -> API healthy -> the API holds sessions as aicos_app -> verify equals the LOGIN reading.
#             Any failure after the role was changed ROLLS BACK by itself (below). Result PASS only when everything held.
#   rollback  ALTER ROLE aicos_app NOLOGIN PASSWORD NULL, the newest dated .env backup restored, API recreated, verify equals the NOLOGIN reading and
#             the API holds no session as aicos_app.
#
# The password: made by `openssl rand -hex 32` into a shell variable. It reaches psql on STDIN only (a bash builtin printf into a pipe: it is in
# no argument list, no environment of another process, no `ps` line), and the host `.env` (mode 600) is the one place it is written. Never to stdout,
# stderr, a temp file or the journal. `set +x` everywhere. If the server logs statements (`log_statement` other than `none`) the run STOPS before
# generating anything (the statement would be in the server log); as a second defence the setting statement turns off statement logging for its own
# session (the owner is a superuser) and `log_min_error_statement` is raised so that even an error would not echo the text.
# Output: ONLY fixed `key=value` lines (true|false|n/a|absent|yes|no|a number|a fixed word); psql/docker stderr is discarded. No role name besides the
# fixed one, no URL, no path, no error text, no secret.
# Exit: 0 PASS / PRECHECK-PASS, 10 NOT RUN (a precondition failed, nothing was written), 20 FAIL (after a rollback when something had been changed).
set +x
set -u
set -o pipefail
umask 077
trap '' PIPE
export PGDATABASE=
exec 3>&1

readonly MODE="${1:-check}"
readonly POSTGRES_CT="aicos-postgres"
readonly API_CT="aicos-api"
readonly DB_USER="aicos"
readonly LIVE_DB="aicos_prod"
readonly RUNTIME_ROLE="aicos_app"
readonly COMPOSE_PROJECT="env"
if [[ "${CUTOVER_HERMETIC_TEST:-0}" == 1 ]]; then   # tests only: a temp directory instead of /opt/braavolabs, short waits
  APP_ROOT="${TEST_APP_ROOT:?}"; HEALTH_URL="${TEST_HEALTH_URL:-}"; SETTLE_TRIES="${TEST_SETTLE_TRIES:-3}"; SETTLE_SLEEP="${TEST_SETTLE_SLEEP:-0}"
else
  APP_ROOT="/opt/braavolabs"; HEALTH_URL="https://api.braavolabs.com/health"; SETTLE_TRIES=40; SETTLE_SLEEP=3
fi
readonly APP_ROOT HEALTH_URL SETTLE_TRIES SETTLE_SLEEP
readonly ENV_FILE="$APP_ROOT/app/.env"
readonly RO_OPTS="-c default_transaction_read_only=on -c statement_timeout=10000"
readonly RW_OPTS="-c lock_timeout=5000 -c statement_timeout=60000"

RESULT_PRINTED=0
BACKUP=""
CHANGED=0       # 1 once the role was altered: from then on a failure rolls back
pw=""

emit() {  # only fixed key=value lines reach stdout
  local key="$1" value="$2"
  local key_re='^[a-z][a-z0-9_]{2,45}$' value_re='^(true|false|yes|no|n/a|absent|[0-9]{1,6}|[A-Z][A-Z-]{2,20}|[a-z][a-z-]{1,39})$'
  [[ "$key" =~ $key_re ]] || key="invalid_key"
  [[ "$value" =~ $value_re ]] || value="invalid"
  printf '%s=%s\n' "$key" "$value" >&3
}
finish() {  # $1 = result word, $2 = exit code
  pw=""
  if [[ "$RESULT_PRINTED" == 0 ]]; then RESULT_PRINTED=1; emit result "$1"; fi
  exit "$2"
}
not_run() { emit not_run_reason "$1"; finish NOT-RUN 10; }
trap 'pw=""; exit 66' HUP INT TERM

sd() { sudo -n "$@"; }
# $1 = SQL text, $2 = PGOPTIONS, then extra psql flags. The SQL goes through a pipe into the container's psql; stdout = query output, stderr discarded.
run_sql() {
  local sql="$1" opts="$2"; shift 2
  printf '%s\n' "$sql" | sudo -n docker exec -i -e PGDATABASE= -e "PGOPTIONS=$opts" "$POSTGRES_CT" \
    psql -X -q -At -U "$DB_USER" -d "$LIVE_DB" -v ON_ERROR_STOP=1 "$@" -f - 2>/dev/null 3>&-
}
emit_verify() {  # $1 = prefix, $2 = verify text; returns 1 when any line is malformed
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
matches_all() {  # $1 = expected lines, $2 = verify text -> 0 when every expected line is in the reading (and there is at least one)
  local exp total=0 m=0
  for exp in $1; do
    total=$((total + 1))
    grep -Fxq -- "$exp" <<< "$2" && m=$((m + 1))
  done
  [[ "$total" -gt 0 && "$m" == "$total" ]]
}

# ---- recreate the API and wait until it is healthy (used by apply and by every rollback) ----------------------------------------
recreate_api() {
  local args=() f
  for f in "${COMPOSE_FILES[@]}"; do args+=(-f "$f"); done
  sd docker compose -p "$COMPOSE_PROJECT" --env-file "$ENV_FILE" "${args[@]}" up -d --no-deps --force-recreate api >/dev/null 2>&1 </dev/null
}
api_healthy() {
  local i st
  for ((i = 0; i < SETTLE_TRIES; i++)); do
    st="$(sd docker inspect -f '{{.State.Running}}:{{if .State.Health}}{{.State.Health.Status}}{{else}}missing{{end}}' "$API_CT" 2>/dev/null </dev/null || true)"
    if [[ "$st" == true:healthy ]]; then
      if [[ -z "$HEALTH_URL" ]] || curl -fsS -o /dev/null --max-time 5 "$HEALTH_URL" >/dev/null 2>&1 </dev/null; then return 0; fi
    fi
    sleep "$SETTLE_SLEEP"
  done
  return 1
}
api_sessions() {  # prints the number of sessions the API holds as the runtime role (empty on failure)
  run_sql "SELECT count(*) FROM pg_stat_activity WHERE usename = 'aicos_app'" "$RO_OPTS"
}
wait_sessions() {  # $1 = want (positive|zero)
  local i n
  for ((i = 0; i < SETTLE_TRIES; i++)); do
    n="$(api_sessions)" || n=""
    if [[ "$n" =~ ^[0-9]+$ ]]; then
      if [[ "$1" == positive && "$n" -gt 0 ]] || [[ "$1" == zero && "$n" == 0 ]]; then emit api_sessions_as_app_role "$n"; return 0; fi
    fi
    sleep "$SETTLE_SLEEP"
  done
  [[ "$n" =~ ^[0-9]{1,6}$ ]] && emit api_sessions_as_app_role "$n"
  return 1
}

# ---- rollback: NOLOGIN + no password, the dated .env backup back, API recreated -----------------------------------------------
do_rollback() {  # $1 = backup file
  local ok=1
  emit rollback_started true
  run_sql "ALTER ROLE aicos_app NOLOGIN PASSWORD NULL;" "$RW_OPTS" -1 >/dev/null || ok=0
  if [[ -n "$1" ]] && sd cp -p -- "$1" "$ENV_FILE" 2>/dev/null </dev/null; then :; else ok=0; fi
  recreate_api || ok=0
  api_healthy || ok=0
  wait_sessions zero || ok=0
  if [[ "$ok" == 1 ]]; then emit rollback_done true; else emit rollback_done false; fi
  [[ "$ok" == 1 ]]
}
fail() {  # $1 = reason; rolls back first when the role was already changed
  emit fail_reason "$1"
  if [[ "$CHANGED" == 1 ]]; then do_rollback "$BACKUP" || true; fi
  finish FAIL 20
}

[[ "$MODE" =~ ^(check|apply|rollback)$ ]] || not_run "bad-mode"
emit run_mode "$MODE"

# ---- payload --------------------------------------------------------------------------------------------------------
[[ "${APPROVED_SHA:-}" =~ ^[0-9a-f]{40}$ ]] || not_run "approved-sha-missing"
emit approved_sha_ok true
b64_re='^[A-Za-z0-9+/]+=*$'
for v in "${VERIFY_SQL_B64:-}" "${EXPECTED_B64:-}"; do
  [[ -n "$v" && "$v" =~ $b64_re ]] || not_run "payload-missing"
done
VERIFY_SQL="$(printf '%s' "$VERIFY_SQL_B64" | base64 -d 2>/dev/null)" || not_run "payload-undecodable"
EXPECTED_NOLOGIN="$(printf '%s' "$EXPECTED_B64" | base64 -d 2>/dev/null)" || not_run "payload-undecodable"
[[ -n "$VERIFY_SQL" && -n "$EXPECTED_NOLOGIN" ]] || not_run "payload-undecodable"
EXPECTED_LOGIN="$(printf '%s\n' "$EXPECTED_NOLOGIN" | sed 's/^app_role_login=false$/app_role_login=true/')"
grep -Fxq 'app_role_login=false' <<< "$EXPECTED_NOLOGIN" && grep -Fxq 'app_role_login=true' <<< "$EXPECTED_LOGIN" || not_run "payload-unexpected"
# the verify SQL must be ONE query statement (it also runs in a READ ONLY session)
verify_code="$(printf '%s\n' "$VERIFY_SQL" | grep -Ev '^[[:space:]]*--' || true)"
verify_first="$(printf '%s' "$verify_code" | tr -s '[:space:]' ' ' | sed 's/^ //' | cut -d' ' -f1 | tr '[:lower:]' '[:upper:]')"
verify_semis="$(printf '%s' "$verify_code" | tr -cd ';' | wc -c | tr -d ' ')"
if [[ ! "$verify_first" =~ ^(WITH|SELECT)$ || "$verify_semis" -gt 1 ]]; then not_run "verify-sql-not-read-only"; fi
emit payload_ok true

# ---- host -----------------------------------------------------------------------------------------------------------
if sd docker info >/dev/null 2>&1 </dev/null; then emit docker_ok true; else emit docker_ok false; not_run "docker-unavailable"; fi
running="$(sd docker inspect -f '{{.State.Running}}' "$POSTGRES_CT" 2>/dev/null </dev/null || true)"
if [[ "$running" == true ]]; then emit postgres_running true; else emit postgres_running false; not_run "postgres-not-running"; fi
running="$(sd docker inspect -f '{{.State.Running}}' "$API_CT" 2>/dev/null </dev/null || true)"
if [[ "$running" == true ]]; then emit api_running true; else emit api_running false; not_run "api-not-running"; fi

# the compose files the running API was started from: only the release files under the app root, project `env`, service `api`
label() { sd docker inspect -f "{{ index .Config.Labels \"$1\" }}" "$API_CT" 2>/dev/null </dev/null || true; }
files_label="$(label com.docker.compose.project.config_files)"
[[ "$(label com.docker.compose.project)" == "$COMPOSE_PROJECT" && "$(label com.docker.compose.service)" == api ]] || not_run "compose-labels-unexpected"
COMPOSE_FILES=()
IFS=',' read -r -a COMPOSE_FILES <<< "$files_label"
files_ok=1
[[ "${#COMPOSE_FILES[@]}" -ge 1 && "${#COMPOSE_FILES[@]}" -le 3 ]] || files_ok=0
for f in "${COMPOSE_FILES[@]}"; do
  [[ "$f" =~ ^${APP_ROOT}/releases/[0-9a-f]{40}/(input/ENV/compose\.prod\.yaml|compose\.digest-override\.yaml)$ ]] || files_ok=0
done
if [[ "$files_ok" == 1 ]]; then emit compose_files_ok true; else emit compose_files_ok false; not_run "compose-files-unexpected"; fi

# the .env: readable, and the runtime URL line present or not
sd test -f "$ENV_FILE" 2>/dev/null </dev/null || not_run "env-file-missing"
if sd grep -Eq '^[[:space:]]*(export[[:space:]]+)?RUNTIME_DATABASE_URL[[:space:]]*=' "$ENV_FILE" 2>/dev/null </dev/null; then url_in_env=true; else url_in_env=false; fi
emit runtime_url_in_env "$url_in_env"

# ---- rollback mode --------------------------------------------------------------------------------------------------
if [[ "$MODE" == rollback ]]; then
  BACKUP="$(sd sh -c 'ls -1 "$1".bak-bra174-* 2>/dev/null | sort | tail -n 1' sh "$ENV_FILE" </dev/null || true)"
  [[ "$BACKUP" =~ ^${ENV_FILE}\.bak-bra174-[0-9]{8}T[0-9]{6}Z$ ]] || not_run "no-env-backup"
  if sd grep -Eq '^[[:space:]]*(export[[:space:]]+)?RUNTIME_DATABASE_URL[[:space:]]*=' "$BACKUP" 2>/dev/null </dev/null; then not_run "backup-has-runtime-url"; fi
  emit env_backup_found true
  CHANGED=1
  if do_rollback "$BACKUP"; then
    after="$(run_sql "$VERIFY_SQL" "$RO_OPTS")" || fail "after-verify-failed"
    emit_verify after "$after" || fail "after-verify-malformed"
    if matches_all "$EXPECTED_NOLOGIN" "$after"; then emit verify_matches_expected_nologin true; else emit verify_matches_expected_nologin false; fail "verify-differs-from-expected"; fi
    finish PASS 0
  fi
  CHANGED=0; fail "rollback-incomplete"
fi

# ---- check / apply: the preconditions -------------------------------------------------------------------------------
[[ "$url_in_env" == false ]] || not_run "runtime-url-already-set"
log_statement="$(run_sql "SHOW log_statement;" "$RO_OPTS")" || not_run "log-statement-unreadable"
if [[ "$log_statement" == none ]]; then emit log_statement_none true; else emit log_statement_none false; not_run "log-statement-not-none"; fi
before="$(run_sql "$VERIFY_SQL" "$RO_OPTS")" || not_run "verify-query-failed"
emit_verify before "$before" || not_run "verify-output-malformed"
if matches_all "$EXPECTED_NOLOGIN" "$before"; then emit before_is_step1_state true; else emit before_is_step1_state false; not_run "before-not-nologin-state"; fi

if [[ "$MODE" == check ]]; then finish PRECHECK-PASS 0; fi

# ---- apply: the changes ---------------------------------------------------------------------------------------------
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
BACKUP="$ENV_FILE.bak-bra174-$stamp"
[[ -z "$(sd ls -1 "$BACKUP" 2>/dev/null </dev/null || true)" ]] || not_run "backup-name-taken"
sd cp -p -- "$ENV_FILE" "$BACKUP" 2>/dev/null </dev/null && sd chmod 600 "$BACKUP" 2>/dev/null </dev/null || not_run "env-backup-failed"
emit env_backup_made true

pw="$(openssl rand -hex 32 2>/dev/null)" || pw=""
[[ "$pw" =~ ^[0-9a-f]{64}$ ]] || not_run "password-generation-failed"

# one transaction; statement logging off for this session, and an error would not echo the statement text (the owner is a superuser)
if ! printf '%s\n' "SET log_statement = 'none'; SET log_min_error_statement = 'panic'; SET log_min_duration_statement = -1; ALTER ROLE aicos_app LOGIN PASSWORD '$pw';" \
    | sudo -n docker exec -i -e PGDATABASE= -e "PGOPTIONS=$RW_OPTS" "$POSTGRES_CT" psql -X -q -At -U "$DB_USER" -d "$LIVE_DB" -v ON_ERROR_STOP=1 -1 -f - >/dev/null 2>&1 3>&-; then
  emit role_login_set false; pw=""; fail "alter-role-failed"   # one transaction: nothing was changed
fi
emit role_login_set true
CHANGED=1

if [[ -n "$(sd tail -c1 "$ENV_FILE" 2>/dev/null </dev/null || true)" ]]; then printf '\n' | sd tee -a "$ENV_FILE" >/dev/null 2>&1 || { pw=""; fail "env-write-failed"; }; fi
if printf 'RUNTIME_DATABASE_URL=postgresql://aicos_app:%s@postgres:5432/aicos_prod?schema=public&connection_limit=20&pool_timeout=15\n' "$pw" | sd tee -a "$ENV_FILE" >/dev/null 2>&1; then
  emit env_line_added true
else
  emit env_line_added false; pw=""; fail "env-write-failed"
fi
pw=""   # from here on the password exists only in the host .env

if recreate_api; then emit api_recreated true; else emit api_recreated false; fail "api-recreate-failed"; fi
if api_healthy; then emit api_healthy true; else emit api_healthy false; fail "api-unhealthy"; fi
wait_sessions positive || fail "api-not-using-app-role"
after="$(run_sql "$VERIFY_SQL" "$RO_OPTS")" || fail "after-verify-failed"
emit_verify after "$after" || fail "after-verify-malformed"
if matches_all "$EXPECTED_LOGIN" "$after"; then emit verify_matches_expected_login true; else emit verify_matches_expected_login false; fail "verify-differs-from-expected"; fi
finish PASS 0

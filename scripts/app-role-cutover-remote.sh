#!/usr/bin/env bash
# BRA-174 step 2, ON the production host: switch the API's runtime database connection from the owner `aicos`
# (superuser, BYPASSRLS) to the restricted role `aicos_app`. The password is generated HERE, on the server, and goes
# straight into the role and into RUNTIME_DATABASE_URL of the host .env: it is never printed, logged, echoed, sent back
# or written anywhere else (founder decision 2026-12-20: "the server generates it, nobody sees it").
# Executed through `ssh ... 'bash -s -- <mode>'` by .github/workflows/ops-app-role-cutover.yml; never from a laptop.
#
# stdin carries two base64 assignments (written by the workflow) followed by this script:
#   VERIFY_SQL_B64  packages/db/scripts/app-role-verify.sql
#   EXPECTED_B64    packages/db/scripts/app-role-verify.expected-nologin.txt
#
# Modes
#   check     (writes nothing): guards and readbacks; `state=before` (API on the owner, role NOLOGIN, no
#             RUNTIME_DATABASE_URL) or `state=applied` (API connections only as aicos_app, role LOGIN, variable set).
#             Also counts 42501 / row-level-security / permission-denied lines in the API log of the last 30 minutes
#             (the watch after the switch). PRECHECK-PASS for either state with all guards green.
#   apply     only from `before`, with BRA-359 live (tenants RLS + delete policy), the pg_hba rule for aicos_app (BRA-289),
#             the role verify reading equal to the NOLOGIN expectation, a local dump not older than 12 hours, the API
#             container belonging to the release named in previous-good.json, and the deploy lock free (held for the
#             whole run). Steps: copy .env (root-only, without any new secret), generate a 48-hex password, ALTER ROLE
#             aicos_app LOGIN PASSWORD in a session with statement logging off, write RUNTIME_DATABASE_URL (pool
#             settings kept: connection_limit=20&pool_timeout=15) atomically into .env, recreate ONLY the api service
#             with the compose files it was created from (validated; only their count is printed), wait for docker health, then read back: API connections all
#             aicos_app (none as owner), verify reading equal except app_role_login=true, no 42501 lines after 60 s.
#             Any failure after the role change runs the rollback in the same run (auto_rolled_back=).
#   rollback  from `applied` (or a half-applied state): remove RUNTIME_DATABASE_URL from .env, recreate the api service,
#             ALTER ROLE aicos_app NOLOGIN PASSWORD NULL, wait for health, read back: API connections as owner again.
# Nothing is dropped; no table data is read or written. Output: ONLY fixed `key=value` lines.
# Exit: 0 PASS / PRECHECK-PASS, 10 NOT RUN (nothing written), 20 FAIL.
set +x
set -u
set -o pipefail
umask 077
trap '' PIPE
export PGDATABASE=
exec 3>&1

readonly MODE="${1:-check}"
# $2: the newest local dump may be at most this many hours old for apply (workflow input max_dump_age_hours, 1-48).
readonly MAX_DUMP_AGE_H="${2:-12}"
readonly POSTGRES_CT="aicos-postgres"
readonly API_CT="aicos-api"
readonly BACKUP_CT="aicos-backup"
readonly DB_USER="aicos"
readonly LIVE_DB="aicos_prod"
# Tests (scripts/app-role-cutover-realpg.test.mjs) point the script at a temp directory; production never sets this.
# FILE_OWNER_UID: root (the test user in the temp root, or CUTOVER_TEST_ROOT_UID to tell "root" and the deploy user
# apart). DEPLOY_UID: the ssh user running this script (it deploys the releases, so it may own their files).
DEPLOY_UID="$(id -u)"
if [[ -n "${CUTOVER_HERMETIC_ROOT:-}" ]]; then
  [[ "$CUTOVER_HERMETIC_ROOT" =~ ^/(tmp|private/tmp|private/var/folders|var/folders)/[A-Za-z0-9._/-]+$ && "$CUTOVER_HERMETIC_ROOT" != *..* ]] || { printf 'result=NOT-RUN\n'; exit 10; }
  APP_ROOT="$CUTOVER_HERMETIC_ROOT"; HEALTH_WAIT_S=10; WATCH_S=1; FILE_OWNER_UID="${CUTOVER_TEST_ROOT_UID:-$DEPLOY_UID}"
else
  APP_ROOT="/opt/braavolabs"; HEALTH_WAIT_S=180; WATCH_S=60; FILE_OWNER_UID=0
fi
[[ "$DEPLOY_UID" =~ ^[0-9]{1,10}$ && "$FILE_OWNER_UID" =~ ^[0-9]{1,10}$ ]] || { printf 'result=NOT-RUN\n'; exit 10; }
# HOST_SECRET_ROOT: the root account's home, where the protected API-only signing override lives beside its key (outside
# APP_ROOT and every release on purpose). Only host overrides (entries 3+) may live there, root-only (see below).
if [[ -n "${CUTOVER_HERMETIC_ROOT:-}" ]]; then HOST_SECRET_ROOT="${APP_ROOT%/*}/root-home"; else HOST_SECRET_ROOT="/root"; fi
readonly APP_ROOT HEALTH_WAIT_S WATCH_S FILE_OWNER_UID DEPLOY_UID HOST_SECRET_ROOT
readonly ENV_FILE="$APP_ROOT/app/.env"
readonly PREVIOUS_GOOD="$APP_ROOT/releases/previous-good.json"
readonly DEPLOY_LOCK="$APP_ROOT/deploy.lock"
readonly COMPOSE_PROJECT="env"

RESULT_PRINTED=0
LOCK_PID=""
emit() {
  local key="$1" value="$2"
  local key_re='^[a-z][a-z0-9_]{2,45}$' value_re='^(true|false|absent|[0-9]{1,6}|[A-Z][A-Z-]{2,20}|[a-z][a-z0-9-]{1,39})$'
  [[ "$key" =~ $key_re ]] || key="invalid_key"
  [[ "$value" =~ $value_re ]] || value="invalid"
  printf '%s=%s\n' "$key" "$value" >&3
}
# The lock is held by `sudo flock ... sleep` in the background. sudo does not end on a signal itself (it relays it to
# its command, and with use_pty through a monitor process), so killing only sudo's pid and waiting for it hung until the
# outer timeout (BRA-174 apply 50859595957: switched, then rolled back by that signal). Kill the whole tree, wait at most
# 10 s, then SIGKILL; never wait without a bound.
# Alive = root can still signal it and it is not a zombie. Through sudo, so a /proc mounted with hidepid (which hides
# root's processes from ps/pgrep run as the deploy user) reads as alive, never as gone: the KILL then still comes and
# the final wait is skipped; the loops stay bounded either way.
proc_alive() {
  local st
  sudo -n kill -0 "$1" </dev/null >/dev/null 2>&1 || return 1
  st="$(sudo -n ps -o stat= -p "$1" 2>/dev/null </dev/null || true)"; st="${st// /}"
  [[ "$st" != Z* ]]
}
release_lock() {
  [[ -n "$LOCK_PID" ]] || return 0
  trap '' HUP INT TERM  # only reached when the run ends: a signal here must not skip the release
  local pid="$LOCK_PID" tree=() queue=("$LOCK_PID") p k n
  while (( ${#queue[@]} )); do
    p="${queue[0]}"; queue=("${queue[@]:1}"); tree+=("$p")
    for k in $(sudo -n pgrep -P "$p" 2>/dev/null </dev/null || true); do [[ "$k" =~ ^[0-9]+$ ]] && queue+=("$k"); done
  done
  sudo -n kill -TERM "${tree[@]}" >/dev/null 2>&1 </dev/null || true
  for (( n = 0; n < 20; n++ )); do proc_alive "$pid" || break; sleep 0.5; done
  if proc_alive "$pid"; then sudo -n kill -KILL "${tree[@]}" >/dev/null 2>&1 </dev/null || true; sleep 0.5; fi
  LOCK_PID=""
  # wait only for a holder known to be gone (it returns at once); never wait on one that may still run
  proc_alive "$pid" || wait "$pid" 2>/dev/null || true
  return 0
}
# The result line comes first: freeing the lock afterwards is bounded (at most about 11 s) and can no longer hide a
# reached result behind a hang. Once the result is printed the run is decided (a PASS stays switched, a FAIL has already
# rolled back), so signals are ignored and no longer roll back. The exit code still follows the result.
finish() {
  trap '' HUP INT TERM
  ROLE_CHANGED=0
  if [[ "$RESULT_PRINTED" == 0 ]]; then RESULT_PRINTED=1; emit result "$1"; fi
  release_lock
  exit "$2"
}
not_run() { emit not_run_reason "$1"; finish NOT-RUN 10; }
fail() { emit fail_reason "$1"; finish FAIL 20; }
# A signal (the workflow's outer timeout, a cancelled run) after the role change still ends on the owner connection:
# the handler ignores further signals, removes a half-written .env temp file, runs the rollback, prints the result,
# then frees the lock (bounded).
ROLE_CHANGED=0
ENV_TMP=""
on_signal() {
  trap '' HUP INT TERM
  [[ -n "$ENV_TMP" ]] && sudo -n rm -f -- "$ENV_TMP" </dev/null >/dev/null 2>&1
  if [[ "$ROLE_CHANGED" == 1 ]]; then
    emit apply_failed_step "signal"
    if do_rollback rolled; then emit auto_rolled_back true; else emit auto_rolled_back false; fi
  fi
  if [[ "$RESULT_PRINTED" == 0 ]]; then RESULT_PRINTED=1; emit fail_reason "signal"; emit result FAIL; fi
  release_lock
  exit 66
}
trap on_signal HUP INT TERM
trap 'release_lock' EXIT

dk() { sudo -n docker "$@" 2>/dev/null </dev/null 3>&-; }
run_sql() {  # $1 = SQL text (stdin of psql, never argv), $2 = PGOPTIONS, then extra psql flags
  local sql="$1" opts="$2"; shift 2
  printf '%s\n' "$sql" | sudo -n docker exec -i -e PGDATABASE= -e "PGOPTIONS=$opts" "$POSTGRES_CT" \
    psql -X -q -At -U "$DB_USER" -d "$LIVE_DB" -v ON_ERROR_STOP=1 "$@" -f - 2>/dev/null 3>&-
}
readonly RO_OPTS="-c default_transaction_read_only=on -c statement_timeout=10000"
readonly RW_OPTS="-c statement_timeout=30000 -c lock_timeout=5000"
value_of() { local line; while IFS= read -r line; do [[ "${line%%=*}" == "$1" ]] && { printf '%s' "${line#*=}"; return 0; }; done <<< "$2"; return 0; }
env_key_lines() { sudo -n grep -c -E "^[[:space:]]*(export[[:space:]]+)?$1[[:space:]]*=" "$ENV_FILE" 2>/dev/null </dev/null || true; }
env_value() {  # the last KEY= value, trimmed and unquoted (same rule as scripts/deploy-platform.sh env_file_value); never printed
  local line value
  line="$(sudo -n grep -E "^[[:space:]]*(export[[:space:]]+)?$1[[:space:]]*=" "$ENV_FILE" 2>/dev/null </dev/null | tail -n 1 || true)"
  value="${line#*=}"; value="${value%$'\r'}"
  value="${value#"${value%%[![:space:]]*}"}"; value="${value%"${value##*[![:space:]]}"}"
  value="${value#\"}"; value="${value%\"}"; value="${value#\'}"; value="${value%\'}"
  printf '%s' "$value"
}

[[ "$MODE" =~ ^(check|apply|rollback)$ ]] || not_run "bad-mode"
emit run_mode "$MODE"
[[ "$MAX_DUMP_AGE_H" =~ ^[1-9][0-9]?$ ]] && (( MAX_DUMP_AGE_H <= 48 )) || not_run "bad-max-dump-age"
emit max_dump_age_hours "$MAX_DUMP_AGE_H"

# ---- payload ----------------------------------------------------------------------------------------------------
b64_re='^[A-Za-z0-9+/]+=*$'
for v in "${VERIFY_SQL_B64:-}" "${EXPECTED_B64:-}"; do [[ -n "$v" && "$v" =~ $b64_re ]] || not_run "payload-missing"; done
VERIFY_SQL="$(printf '%s' "$VERIFY_SQL_B64" | base64 -d 2>/dev/null)" || not_run "payload-undecodable"
EXPECTED="$(printf '%s' "$EXPECTED_B64" | base64 -d 2>/dev/null)" || not_run "payload-undecodable"
[[ -n "$VERIFY_SQL" && -n "$EXPECTED" ]] || not_run "payload-undecodable"
verify_code="$(printf '%s\n' "$VERIFY_SQL" | sed 's/--.*$//')"
verify_first="$(printf '%s' "$verify_code" | tr -s '[:space:]' ' ' | sed 's/^ //' | cut -d' ' -f1 | tr '[:lower:]' '[:upper:]')"
verify_semis="$(printf '%s' "$verify_code" | tr -cd ';' | wc -c | tr -d ' ')"
[[ "$verify_first" =~ ^(WITH|SELECT)$ && "$verify_semis" -le 1 ]] || not_run "verify-sql-not-read-only"
grep -Fxq 'app_role_login=false' <<< "$EXPECTED" || not_run "expected-not-nologin"
emit payload_ok true

# ---- host -------------------------------------------------------------------------------------------------------
if dk info >/dev/null; then emit docker_ok true; else emit docker_ok false; not_run "docker-unavailable"; fi
for ct in "$POSTGRES_CT" "$API_CT"; do
  [[ "$(dk inspect -f '{{.State.Running}}' "$ct" || true)" == true ]] || { emit containers_running false; not_run "container-not-running"; }
done
emit containers_running true
sudo -n test -f "$ENV_FILE" </dev/null || not_run "env-file-missing"
release="$(sudo -n cat "$PREVIOUS_GOOD" 2>/dev/null </dev/null | sed -n 's/.*"release":"\([0-9a-f]*\)".*/\1/p' | head -n 1)"
[[ "$release" =~ ^[0-9a-f]{40}$ ]] || not_run "previous-good-unreadable"
readonly COMPOSE_FILE="$APP_ROOT/releases/$release/input/ENV/compose.prod.yaml"
readonly OVERRIDE_FILE="$APP_ROOT/releases/$release/compose.digest-override.yaml"
sudo -n test -f "$COMPOSE_FILE" </dev/null && sudo -n test -f "$OVERRIDE_FILE" </dev/null || not_run "release-files-missing"
# Recreating the api must change only its env, so it is recreated from the SAME compose files it was created from (its
# config_files label, in order): the release's compose and digest override first, then any later override the host added
# (e.g. the protected API-only signing override). Every entry must be an existing regular file (not a symlink) under
# APP_ROOT, its real path, not group/other-writable. The release's own two files (entries 1-2) may be owned by root or by
# the deploy user: scripts/deploy-platform.sh creates releases/<sha> as root, moves the deploy user's rsynced input/
# (compose.prod.yaml stays the deploy user's) into it and writes the digest override as root. The release directory
# itself must be owned by root or the deploy user and not group/other-writable. Every later host override must be owned
# by root and must not set DATABASE_URL. A host override may also live under HOST_SECRET_ROOT (the root account's home,
# beside the signing key): then the file and its directory must be root-owned with no group/other permission at all
# (0600/0700 style). A refused entry prints its 1-based index (api_config_file_index) only; paths are never printed.
[[ "$(dk inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$API_CT" || true)" == "$COMPOSE_PROJECT" ]] || not_run "api-not-in-project"
[[ "$(dk inspect -f '{{index .Config.Labels "com.docker.compose.service"}}' "$API_CT" || true)" == api ]] || not_run "api-not-api-service"
config_label="$(dk inspect -f '{{index .Config.Labels "com.docker.compose.project.config_files"}}' "$API_CT" || true)"
compose_path_re="^${APP_ROOT}/[A-Za-z0-9._/-]+\.ya?ml$"
host_secret_path_re="^${HOST_SECRET_ROOT}/[A-Za-z0-9._/-]+\.ya?ml$"
[[ "$config_label" =~ ^[A-Za-z0-9._/,-]+$ && "$config_label" != *,,* && "$config_label" != ,* && "$config_label" != *, ]] || not_run "api-config-files-unreadable"
IFS=',' read -r -a COMPOSE_FILES <<< "$config_label"
(( ${#COMPOSE_FILES[@]} >= 2 && ${#COMPOSE_FILES[@]} <= 8 )) || not_run "api-config-files-count"
[[ "${COMPOSE_FILES[0]}" == "$COMPOSE_FILE" && "${COMPOSE_FILES[1]}" == "$OVERRIDE_FILE" ]] || not_run "api-config-files-differ"
RELEASE_DIR="$APP_ROOT/releases/$release"
release_dir_owned_by() { [[ "$(sudo -n find "$RELEASE_DIR" -maxdepth 0 -type d -user "$1" ! -perm -020 ! -perm -002 -print 2>/dev/null </dev/null || true)" == "$RELEASE_DIR" ]]; }
release_dir_owned_by "$FILE_OWNER_UID" || release_dir_owned_by "$DEPLOY_UID" || not_run "release-dir-owner"
readonly RELEASE_DIR
# owned by $2 (or by $3 when given), a regular file (find -P never follows the named path), not group/other-writable
file_owned_safely() {
  local who=(-user "$2"); [[ -n "${3:-}" && "$3" != "$2" ]] && who=(\( -user "$2" -o -user "$3" \))
  [[ "$(sudo -n find "$1" -maxdepth 0 -type f "${who[@]}" ! -perm -020 ! -perm -002 -print 2>/dev/null </dev/null || true)" == "$1" ]]
}
# $1 (type $2: f or d) owned by root with no group/other permission bit at all
root_only() {
  [[ "$(sudo -n find "$1" -maxdepth 0 -type "$2" -user "$FILE_OWNER_UID" ! -perm -040 ! -perm -020 ! -perm -010 \
    ! -perm -004 ! -perm -002 ! -perm -001 -print 2>/dev/null </dev/null || true)" == "$1" ]]
}
entry_refused() { emit api_config_file_index "$((i + 1))"; not_run "$1"; }
COMPOSE_ARGS=()
seen=","
for i in "${!COMPOSE_FILES[@]}"; do
  f="${COMPOSE_FILES[$i]}"
  [[ "$f" != *//* && "$f" != */../* && "$f" != */./* ]] || entry_refused "api-config-file-path"
  in_secret_root=0
  if [[ ! "$f" =~ $compose_path_re ]]; then
    (( i >= 2 )) && [[ "$f" =~ $host_secret_path_re ]] || entry_refused "api-config-file-path"
    in_secret_root=1
  fi
  [[ "$seen" != *",$f,"* ]] || entry_refused "api-config-file-duplicate"
  seen="$seen$f,"
  if (( i < 2 )); then
    file_owned_safely "$f" "$FILE_OWNER_UID" "$DEPLOY_UID" || entry_refused "api-config-file-not-owner-safe"
  elif (( in_secret_root )); then
    root_only "$f" f || entry_refused "api-config-file-not-root-only"
    d="${f%/*}"  # every directory from the file's up to HOST_SECRET_ROOT itself must be root-only too
    while :; do
      root_only "$d" d || entry_refused "api-config-file-not-root-only"
      [[ "$d" == "$HOST_SECRET_ROOT" ]] && break
      d="${d%/*}"
    done
  else
    file_owned_safely "$f" "$FILE_OWNER_UID" || entry_refused "api-config-file-not-root-owned"
  fi
  [[ "$(sudo -n realpath "$f" 2>/dev/null </dev/null || true)" == "$f" ]] || entry_refused "api-config-file-not-real-path"
  if (( i >= 2 )); then
    [[ "$(sudo -n grep -c -E 'DATABASE_URL' "$f" 2>/dev/null </dev/null || true)" == 0 ]] || entry_refused "api-override-sets-database-url"
  fi
  COMPOSE_ARGS+=(-f "$f")
done
readonly COMPOSE_ARGS
emit api_compose_files "${#COMPOSE_FILES[@]}"
# Same project directory and env file as at creation (relative paths and ${VAR} interpolation resolve the same way).
[[ "$(dk inspect -f '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$API_CT" || true)" == "$APP_ROOT/releases/$release/input/ENV" ]] \
  || not_run "api-working-dir-differs"
api_env_label="$(dk inspect -f '{{index .Config.Labels "com.docker.compose.project.environment_file"}}' "$API_CT" || true)"
[[ -z "$api_env_label" || "$api_env_label" == "<no value>" || "$api_env_label" == "$ENV_FILE" ]] || not_run "api-env-file-differs"
# A checksum of the api container's environment without its database URL: after a recreate it must be unchanged, so
# no other setting (e.g. the signing key) can be lost. Values stay inside the pipe; only true/false is printed.
api_env_digest() {
  local env
  env="$(dk inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$API_CT")" || return 1
  [[ -n "$env" ]] || return 1
  printf '%s\n' "$env" | grep -v -E '^(RUNTIME_)?DATABASE_URL=' | LC_ALL=C sort | cksum | tr -s ' ' '-'
}
API_ENV_DIGEST="$(api_env_digest)" || not_run "api-env-unreadable"
[[ "$API_ENV_DIGEST" =~ ^[0-9]+-[0-9]+$ ]] || not_run "api-env-unreadable"
readonly API_ENV_DIGEST
env_preserved() { [[ "$(api_env_digest || true)" == "$API_ENV_DIGEST" ]]; }
# Before any write: compose, run now with the same files and env file, must resolve the api to the configuration the
# container was created from (its config-hash label). Otherwise the host .env or a compose file changed since, and a
# recreate would also apply that unrelated change: refuse instead of finding out after the switch. Only hashes compared.
API_ID="$(dk inspect -f '{{.Id}}' "$API_CT" || true)"
[[ "$API_ID" =~ ^[0-9a-f]{64}$ ]] || not_run "api-id-unreadable"
readonly API_ID
api_hash="$(dk inspect -f '{{index .Config.Labels "com.docker.compose.config-hash"}}' "$API_CT" || true)"
config_hash="$(sudo -n timeout -k 5 60 docker compose -p "$COMPOSE_PROJECT" --env-file "$ENV_FILE" "${COMPOSE_ARGS[@]}" config --hash api \
  2>/dev/null </dev/null 3>&- | awk '$1 == "api" { print $2 }' || true)"
[[ "$api_hash" =~ ^[0-9a-f]{64}$ ]] || not_run "api-config-hash-unreadable"
# rollback only reports it: after a half-finished switch the .env and the container legitimately differ, and the way
# back to the owner connection must stay open.
if [[ "$config_hash" == "$api_hash" ]]; then emit api_config_current true
elif [[ "$MODE" == rollback ]]; then emit api_config_current false
else not_run "api-config-drift"; fi
emit api_matches_release true
# The release's compose must read RUNTIME_DATABASE_URL for the api's DATABASE_URL.
[[ "$(sudo -n grep -c -F 'DATABASE_URL: ${RUNTIME_DATABASE_URL:-' "$COMPOSE_FILE" 2>/dev/null </dev/null || true)" =~ ^[1-9] ]] || not_run "compose-ignores-runtime-url"
# This tool switches the api service only; a separate worker (SEPARATE_WORKER=true) is not handled.
case "$(env_value SEPARATE_WORKER)" in ''|false) emit separate_worker false ;; *) emit separate_worker true; not_run "separate-worker-unsupported" ;; esac
runtime_lines="$(env_key_lines RUNTIME_DATABASE_URL)"
[[ "$runtime_lines" =~ ^[0-9]+$ ]] || not_run "env-unreadable"
emit env_runtime_url_lines "$runtime_lines"

# ---- database readbacks (read-only) -------------------------------------------------------------------------------
api_ips() { dk inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' "$API_CT" | tr ' ' '\n' | grep -E '^[0-9]{1,3}(\.[0-9]{1,3}){3}$' | paste -sd, - ; }
CONN=""
read_connections() {  # $1 = prefix; sets CONN (owner app other counts of backends from the api container)
  local ips out
  ips="$(api_ips)"; [[ -n "$ips" ]] || return 1
  out="$(run_sql "SELECT 'api_conn_owner=' || count(*) FILTER (WHERE usename = 'aicos') || chr(10) || 'api_conn_app=' || count(*) FILTER (WHERE usename = 'aicos_app') || chr(10) || 'api_conn_other=' || count(*) FILTER (WHERE usename NOT IN ('aicos','aicos_app')) FROM pg_stat_activity WHERE client_addr = ANY (string_to_array('$ips', ',')::inet[])" "$RO_OPTS")" || return 1
  local k; for k in api_conn_owner api_conn_app api_conn_other; do
    [[ "$(value_of "$k" "$out")" =~ ^[0-9]{1,6}$ ]] || return 1
    emit "${1}_${k}" "$(value_of "$k" "$out")"
  done
  CONN="$out"
}
VERIFY=""
read_verify() {  # $1 = prefix; prints the reading's lines, sets VERIFY, emits matched count against EXPECTED
  local out line key value n=0 m=0 exp
  out="$(run_sql "$VERIFY_SQL" "$RO_OPTS")" || return 1
  while IFS= read -r line; do
    [[ -n "$line" ]] || continue
    key="${line%%=*}"; value="${line#*=}"
    [[ "$line" == *=* && "$key" =~ ^[a-z][a-z_]{2,40}$ && "$value" =~ ^(true|false|n/a|absent|[0-9]{1,6})$ ]] || return 2
    n=$((n + 1))
  done <<< "$out"
  for exp in $EXPECTED; do grep -Fxq -- "$exp" <<< "$out" && m=$((m + 1)); done
  emit "${1}_verify_lines" "$n"
  emit "${1}_expected_matched" "$m"
  emit "${1}_app_role_login" "$(value_of app_role_login "$out")"
  VERIFY="$out"
}
expected_total=0; for exp in $EXPECTED; do expected_total=$((expected_total + 1)); done
emit expected_lines_total "$expected_total"
# All expected lines except app_role_login must hold, and app_role_login must be $1.
verify_ok() {  # $1 = true|false
  local exp
  for exp in $EXPECTED; do
    [[ "$exp" == app_role_login=* ]] && continue
    grep -Fxq -- "$exp" <<< "$VERIFY" || return 1
  done
  [[ "$(value_of app_role_login "$VERIFY")" == "$1" ]]
}
readonly PRE_SQL="SELECT 'tenants_rls_enabled=' || coalesce((SELECT relrowsecurity FROM pg_class WHERE oid = to_regclass('public.tenants')), false)::text
UNION ALL SELECT 'tenants_delete_policy=' || EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'tenants' AND policyname = 'tenants_delete' AND cmd = 'DELETE')::text
UNION ALL SELECT 'app_role_hba_rule=' || case when count(*) = 0 or count(*) filter (where error is not null) > 0 then 'unknown' when count(*) filter (where auth_method <> 'reject' and type like 'host%' and user_name && array['aicos_app', 'all'] and database && array['all', current_database()::text, case when current_database() = 'aicos_app' then 'sameuser' else 'all' end]) > 0 then 'yes' when count(*) filter (where type like 'host%' and array_to_string(user_name, ',') ~ '(^|,)[+@]' or type like 'host%' and array_to_string(database, ',') ~ '(^|,)(@|samerole|sameuser|samegroup)') > 0 then 'unknown' else 'no' end FROM pg_hba_file_rules
UNION ALL SELECT 'database_is_live=' || (current_database() = 'aicos_prod')::text
UNION ALL SELECT 'session_superuser=' || (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)::text
UNION ALL SELECT 'statement_sampling_off=' || (current_setting('log_transaction_sample_rate')::float8 = 0 AND current_setting('log_min_duration_sample')::int = -1 AND current_setting('shared_preload_libraries') !~* 'pgaudit')::text"
pre="$(run_sql "$PRE_SQL" "$RO_OPTS")" || not_run "pre-query-failed"
for k in tenants_rls_enabled tenants_delete_policy database_is_live session_superuser; do
  v="$(value_of "$k" "$pre")"; [[ "$v" =~ ^(true|false)$ ]] || not_run "pre-query-malformed"; emit "$k" "$v"
done
hba="$(value_of app_role_hba_rule "$pre")"; [[ "$hba" =~ ^(yes|no|unknown)$ ]] || not_run "pre-query-malformed"; emit app_role_hba_rule "$hba"
[[ "$(value_of database_is_live "$pre")" == true ]] || not_run "wrong-database"
[[ "$(value_of session_superuser "$pre")" == true ]] || not_run "session-not-owner-superuser"
# The session-level SETs below cannot stop transaction sampling decided at BEGIN, nor pgaudit: refuse those servers.
v="$(value_of statement_sampling_off "$pre")"; [[ "$v" =~ ^(true|false)$ ]] || not_run "pre-query-malformed"; emit statement_sampling_off "$v"
[[ "$v" == true ]] || not_run "statement-sampling-on"

read_verify before; rc=$?; [[ "$rc" == 0 ]] || not_run "verify-failed"
read_connections before || not_run "connections-unreadable"
owner="$(value_of api_conn_owner "$CONN")"; app="$(value_of api_conn_app "$CONN")"
if (( owner > 0 && app == 0 )) && [[ "$runtime_lines" == 0 ]] && verify_ok false; then STATE=before
elif (( owner == 0 && app > 0 )) && [[ "$runtime_lines" == 1 ]] && verify_ok true; then STATE=applied
else STATE=other; fi
emit before_state "$STATE"

log_hits() {  # $1 = docker logs --since value; count of permission / RLS error lines, never the lines
  local n
  n="$(sudo -n docker logs --since "$1" "$API_CT" 2>&1 </dev/null | grep -c -E '42501|row-level security|permission denied' || true)"
  [[ "$n" =~ ^[0-9]+$ ]] && printf '%s' "$n" || printf 'unreadable'
}

if [[ "$MODE" == check ]]; then
  emit api_log_errors_30m "$(log_hits 30m)"
  [[ "$STATE" == other ]] && fail "state-unexpected"
  finish PRECHECK-PASS 0
fi

# ---- writes: hold the deploy lock for the whole run ---------------------------------------------------------------
# -o: the lock is not handed to `sleep`, so killing the holder frees it at once.
sudo -n flock -n -o "$DEPLOY_LOCK" sleep 1800 </dev/null >/dev/null 2>&1 3>&- &
LOCK_PID=$!
sleep 2
# The holder runs as root: probe it through sudo (a plain kill -0 would get EPERM). Busy: make sure it is gone.
# The holder already ended (flock found the lock busy, or sudo refused): only reap it, which returns at once; no kill,
# its pid may already be free for reuse.
if ! sudo -n kill -0 "$LOCK_PID" </dev/null >/dev/null 2>&1; then wait "$LOCK_PID" 2>/dev/null; LOCK_PID=""; not_run "deploy-lock-busy"; fi
emit deploy_lock_held true
# Everything above was read before the lock: a deploy finishing in between would have replaced the api container.
[[ "$(dk inspect -f '{{.Id}}' "$API_CT" || true)" == "$API_ID" ]] || not_run "api-changed-before-lock"

health_wait() {  # waits for docker health=healthy of a NEW api container; 0 ok
  local i status
  for (( i = 0; i < HEALTH_WAIT_S / 5; i++ )); do
    sleep 5
    status="$(dk inspect -f '{{.State.Health.Status}}' "$API_CT" || true)"
    [[ "$status" == healthy ]] && return 0
  done
  return 1
}
recreate_api() {
  sudo -n timeout -k 10 180 docker compose -p "$COMPOSE_PROJECT" --env-file "$ENV_FILE" "${COMPOSE_ARGS[@]}" \
    up -d --no-deps --force-recreate api </dev/null >/dev/null 2>&1 3>&-
}
# Rewrites .env through a 0600 temp file in the same directory (owner and mode copied from .env), then mv: atomic.
# $1 = add | remove. The secret is only in memory and in the file; never in argv.
write_env() {
  local mode="$1" content tmp="$ENV_FILE.bra174.$$"
  ENV_TMP="$tmp"
  content="$(sudo -n cat "$ENV_FILE" 2>/dev/null </dev/null)" || return 1
  [[ -n "$content" ]] || return 1
  content="$(printf '%s\n' "$content" | grep -v -E '^[[:space:]]*(export[[:space:]]+)?RUNTIME_DATABASE_URL[[:space:]]*=' || true)"
  sudo -n install -m 0600 /dev/null "$tmp" </dev/null || return 1
  if [[ "$mode" == add ]]; then
    { printf '%s\n' "$content"; printf 'RUNTIME_DATABASE_URL=postgresql://aicos_app:%s@postgres:5432/aicos_prod?schema=public&connection_limit=20&pool_timeout=15\n' "$PW"; } \
      | sudo -n tee "$tmp" >/dev/null 2>&1 || { sudo -n rm -f -- "$tmp" </dev/null; return 1; }
  else
    printf '%s\n' "$content" | sudo -n tee "$tmp" >/dev/null 2>&1 || { sudo -n rm -f -- "$tmp" </dev/null; return 1; }
  fi
  sudo -n chown --reference="$ENV_FILE" -- "$tmp" </dev/null && sudo -n chmod --reference="$ENV_FILE" -- "$tmp" </dev/null \
    && sudo -n mv -f -- "$tmp" "$ENV_FILE" </dev/null || { sudo -n rm -f -- "$tmp" </dev/null; ENV_TMP=""; return 1; }
  ENV_TMP=""
}
# Statement logging off for this session only, so the password never reaches the server log or pg_stat_statements.
readonly QUIET="SET log_statement = 'none'; SET log_min_error_statement = 'panic'; SET log_min_duration_statement = -1; SET log_duration = off; SET pg_stat_statements.track = 'none';"
role_nologin() { run_sql "$QUIET ALTER ROLE aicos_app WITH NOLOGIN PASSWORD NULL;" "$RW_OPTS" -1 >/dev/null; }

# Back to the owner connection: .env without the variable, api recreated, role NOLOGIN, readback. $1 = prefix.
do_rollback() {
  local ok=0
  if write_env remove; then emit "${1}_env_restored" true; else emit "${1}_env_restored" false; ok=1; fi
  if recreate_api && health_wait; then emit "${1}_api_healthy" true; else emit "${1}_api_healthy" false; ok=1; fi
  if env_preserved; then emit "${1}_env_preserved" true; else emit "${1}_env_preserved" false; ok=1; fi
  if role_nologin; then emit "${1}_role_nologin" true; else emit "${1}_role_nologin" false; ok=1; fi
  if read_connections "$1"; then
    (( $(value_of api_conn_app "$CONN") == 0 && $(value_of api_conn_owner "$CONN") > 0 )) || ok=1
  else ok=1; fi
  return "$ok"
}

if [[ "$MODE" == rollback ]]; then
  [[ "$STATE" != before ]] || not_run "state-is-before"
  if do_rollback after; then finish PASS 0; fi
  fail "rollback-readback-differs"
fi

# ---- apply ----------------------------------------------------------------------------------------------------------
[[ "$STATE" == before ]] || not_run "state-not-before"
[[ "$(value_of tenants_rls_enabled "$pre")" == true && "$(value_of tenants_delete_policy "$pre")" == true ]] || not_run "bra-359-not-live"
[[ "$hba" == yes ]] || not_run "bra-289-hba-rule-missing"
dump="$(dk exec "$BACKUP_CT" sh -c 'ls -1 /backups/aicos_prod_*.sql.gz 2>/dev/null | sort -r | head -n 1' || true)"
[[ "$dump" =~ ^/backups/aicos_prod_[0-9]{8}-[0-9]{6}\.sql\.gz$ ]] || not_run "no-dump"
dump_mtime="$(dk exec "$BACKUP_CT" stat -c %Y "$dump" || true)"; now_s="$(date -u +%s)"
[[ "$dump_mtime" =~ ^[0-9]+$ ]] || not_run "no-dump"
dump_age_h=$(( (now_s - dump_mtime) / 3600 )); emit newest_dump_age_hours "$dump_age_h"
(( dump_age_h <= MAX_DUMP_AGE_H )) || not_run "dump-not-fresh"

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
sudo -n cp -p -- "$ENV_FILE" "$ENV_FILE.before-bra174-$stamp" </dev/null || not_run "env-copy-failed"
emit env_copy_saved true
PW="$(od -An -N24 -tx1 /dev/urandom 2>/dev/null | tr -d ' \n')"
[[ "$PW" =~ ^[0-9a-f]{48}$ ]] || not_run "password-generation-failed"
emit password_generated true
start_ts="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

ROLE_CHANGED=1   # from here on a signal rolls back (set before the call: it may commit and still return an error)
if ! run_sql "$QUIET ALTER ROLE aicos_app WITH LOGIN PASSWORD '$PW';" "$RW_OPTS" -1 >/dev/null; then
  # Usually nothing changed (one transaction); a client error after COMMIT would leave LOGIN on: always undo it.
  PW=""; emit role_login_set false
  if role_nologin; then emit rolled_role_nologin true; else emit rolled_role_nologin false; fi
  fail "alter-role-failed"
fi
emit role_login_set true
step_failed=""
if write_env add; then emit env_written true; else emit env_written false; step_failed="env-write-failed"; fi
PW=""
if [[ -z "$step_failed" ]]; then
  if recreate_api && health_wait; then emit api_healthy true; else emit api_healthy false; step_failed="api-not-healthy"; fi
fi
if [[ -z "$step_failed" ]]; then
  if env_preserved; then emit api_env_preserved true; else emit api_env_preserved false; step_failed="api-env-changed"; fi
fi
if [[ -z "$step_failed" ]]; then
  sleep "$WATCH_S"
  if read_connections after && read_verify after && verify_ok true \
     && (( $(value_of api_conn_owner "$CONN") == 0 && $(value_of api_conn_app "$CONN") > 0 && $(value_of api_conn_other "$CONN") == 0 )); then
    hits="$(log_hits "$start_ts")"; emit api_log_errors_since_switch "$hits"
    [[ "$hits" == 0 ]] || step_failed="api-log-errors"
  else
    step_failed="readback-differs"
  fi
fi
[[ -z "$step_failed" ]] && finish PASS 0
emit apply_failed_step "$step_failed"
if do_rollback rolled; then emit auto_rolled_back true; else emit auto_rolled_back false; fi
fail "$step_failed"

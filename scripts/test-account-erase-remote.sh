#!/usr/bin/env bash
# BRA-108 (3a): erase the three production security read-back TRIAL accounts (v0.2.4, 2026-12-01) and nothing else
# (executed through `ssh ... 'bash -s -- <mode> [count fingerprint]'` by .github/workflows/ops-test-account-erase.yml;
# never run from a laptop). The founder approved exactly this deletion (decision record 2026-12-02 14:35); the
# account's own delete route cannot be used (it needs the account's session, the passwords were never stored).
#
# Modes (arguments): `plan` writes NOTHING (one READ ONLY transaction that is always rolled back) and prints fixed
# `label: value` lines; `apply 3 <fingerprint>` runs ONE transaction that recomputes the candidates, refuses
# unless every condition below still holds, records tombstones, deletes the three tenants (the rest follows the
# foreign keys' ON DELETE CASCADE), re-checks the result, and COMMITs only if all checks pass (else ROLLBACK).
# Exit: 0 PLAN-PASS / APPLY-PASS, 10 NOT RUN (a condition failed, nothing was changed), 20 FAIL.
#
# A user is a candidate only if ALL of these hold (the SQL below, every part has a test in
# scripts/test-account-erase-realpg.test.mjs against a real PostgreSQL):
#   * the e-mail matches ^bra-sec-readback-[0-9]{10}@example\.invalid$ (case-sensitive, whole string);
#   * the user AND its tenant were created 2026-12-01 12:55Z-13:05Z, and the ten digits of the e-mail are the Unix
#     time of the user's creation within 120 s;
#   * the user is the tenant's ONLY user and is its OWNER;
#   * no payment trace: no Stripe customer/subscription, plan FREE or MANUAL_REVIEW, no mobile subscription, Google
#     purchase alias, pipeline licence or entitlement event;
#   * no outside identity: no Apple, Google, GitHub or OIDC subject;
#   * no link to another tenant: no referral in either direction, no skill publisher row.
# Stop rules: exactly 3 candidates; no pattern-matching account that is NOT a candidate (a near miss means something
# unexpected exists: NOT RUN, nothing is touched); the "B set" (tables without a foreign key to the tenant:
# template ratings/installs, tenant connectors, web research sessions, skill publishers, referrals, templates and
# connectors the tenant published, skill reports/reviews by the user, push token fences of the user's sessions, and the
# user's traces in ANOTHER tenant: company membership (would be deleted), approval decisions and job messages
# (would be set to NULL)) must hold 0 rows for the candidates (else NOT RUN: such rows would be orphaned, a separate decision); apply needs the approved count
# 3 AND the approved fingerprint (first 12 hex of SHA-256 over the sorted candidate user ids joined by commas, as the
# plan printed it); the number of users and tenants that are NOT candidates must be unchanged by the transaction.
#
# What is NEVER done (tests in scripts/test-account-erase.test.mjs): no docker verb except ps and exec; no SQL
# DDL, TRUNCATE, COPY or UPDATE; the plan SQL has no INSERT/DELETE at all; no e-mail, user id, tenant id, hash,
# container name or path is printed: counts, yes/no, fixed tokens and the 12-hex fingerprint only; psql/docker
# stderr is discarded; nothing but emit() writes to stdout; one run at a time; apply never while a deploy runs.
set +x
set -u
set -o pipefail
umask 077
trap '' PIPE
exec 3>&1

readonly APP_ROOT="/opt/braavolabs"
readonly DEPLOY_LOCK="$APP_ROOT/deploy.lock"
readonly LOCK_FILE="${HOME:-/tmp}/.aicos-test-account-erase.lock"
readonly EXPECTED_COUNT=3
readonly COUNT_RE='^[0-9]{1,4}$'
readonly FP_RE='^[0-9a-f]{12}$'
readonly EMAIL_RE='^bra-sec-readback-[0-9]{10}@example\.invalid$'
# The columns are `timestamp(3) without time zone` holding UTC (Prisma). The window is compared as plain
# timestamps, so the result cannot depend on the session's TimeZone (the session is also pinned to UTC below).
readonly WINDOW_FROM='2026-12-01 12:55:00'
readonly WINDOW_TO='2026-12-01 13:05:00'
readonly SUFFIX_SKEW_SECONDS=120
readonly TOMBSTONE_DAYS=37
# Tables with a tenant_id column and ON DELETE CASCADE to tenants (users is handled on its own).
readonly -a DIRECT_TABLES=(user_ai_configs media_assets mobile_subscriptions google_purchase_aliases pipeline_licenses
  companies job_messages handoff_ledger usage_meters oidc_connections activity_log entitlement_events
  external_connections company_members ab_tests media_provider_keys media_generations tenant_repositories email_suppressions)

RESULT_PRINTED=0
WORK=""

emit() {
  local label="$1" value="$2"
  local label_re='^[a-z0-9][a-z0-9 <>=()-]{1,46}$' value_re='^[A-Za-z0-9._-]{1,40}$'
  [[ "$label" =~ $label_re ]] || label="invalid label"
  [[ "$value" =~ $value_re ]] || value="invalid"
  printf '%s: %s\n' "$label" "$value" >&3
}

# stdin is /dev/null: this script itself arrives on stdin (`bash -s`), no child may eat the rest of it.
dk() { sudo -n docker "$@" 2>/dev/null </dev/null 3>&-; }

finish() { # $1 = PLAN-PASS | APPLY-PASS | NOT-RUN | FAIL
  [[ "$RESULT_PRINTED" == 1 ]] && return
  RESULT_PRINTED=1
  emit "result" "$1"
}

cleanup() {
  local rc=$?
  trap - EXIT
  [[ -n "$WORK" && -d "$WORK" ]] && rm -f -- "$WORK"/*.txt && rmdir -- "$WORK" 2>/dev/null
  exit "$rc"
}
trap cleanup EXIT
trap 'finish FAIL; exit 20' HUP INT TERM

not_run() { # $1 = reason (fixed token)
  emit "not run reason" "$1"
  finish "NOT-RUN"
  exit 10
}

fail() { # $1 = reason (fixed token)
  emit "not run reason" "$1"
  finish "FAIL"
  exit 20
}

MODE="${1:-}"
APPROVED_COUNT="${2:-}"
APPROVED_FP="${3:-}"
[[ "$MODE" =~ ^(plan|apply)$ ]] || not_run "mode"
if [[ "$MODE" == apply ]]; then
  [[ "$APPROVED_COUNT" =~ $COUNT_RE ]] || not_run "approved-count"
  (( 10#$APPROVED_COUNT == EXPECTED_COUNT )) || not_run "approved-count"
  [[ "$APPROVED_FP" =~ $FP_RE ]] || not_run "approved-fingerprint"
else
  [[ -z "$APPROVED_COUNT" && -z "$APPROVED_FP" ]] || not_run "mode"
fi
emit "run mode" "$MODE"

# ---- 0. one run at a time, never while a deploy runs --------------------------------------------
exec 9>"$LOCK_FILE" || not_run "lock"
flock -n 9 || not_run "lock"

# Deploy guard (apply only), same rule as scripts/image-prune-remote.sh: no deploy process and the deploy lock free.
assert_no_deploy() {
  local rc
  pgrep -f 'deploy-platform\.sh' >/dev/null 2>&1; rc=$?
  case "$rc" in 0) not_run "deploy-running" ;; 1) ;; *) not_run "deploy-check-unreadable" ;; esac
  pgrep -f 'docker[- ](pull|compose|build|buildx)' >/dev/null 2>&1; rc=$?
  case "$rc" in 0) not_run "deploy-running" ;; 1) ;; *) not_run "deploy-check-unreadable" ;; esac
  if sudo -n test -e "$DEPLOY_LOCK" 2>/dev/null </dev/null; then
    sudo -n flock -n "$DEPLOY_LOCK" true 2>/dev/null </dev/null; rc=$?
    case "$rc" in 0) ;; 1) not_run "deploy-running" ;; *) not_run "deploy-check-unreadable" ;; esac
  fi
}
[[ "$MODE" == apply ]] && assert_no_deploy

WORK="$(mktemp -d 2>/dev/null)" || not_run "tmp"
OUT="$WORK/out.txt"

# ---- 1. the postgres container (exactly one) ------------------------------------------------------
names="$(dk ps --format '{{.Names}}' | grep -E -i '(^|[-_])postgres([-_][0-9]+)?$')"
name_count="$(printf '%s\n' "$names" | grep -c . || true)"
(( name_count == 1 )) || not_run "postgres-container"
PG_CT="$names"

# $1 = PGOPTIONS value; stdin = the SQL; further arguments are psql options (-v name=value).
pgrun() {
  local opts="$1"; shift
  sudo -n docker exec -i -e "PGOPTIONS=$opts" "$PG_CT" psql -X -q -At -v ON_ERROR_STOP=1 -U aicos -d aicos_prod "$@" 2>/dev/null 3>&-
}

# ---- 2. the SQL -----------------------------------------------------------------------------------
# The candidate query. Nothing in it comes from outside: constants of this file only.
CAND_SQL="SELECT u.id AS user_id, u.tenant_id AS tenant_id
FROM users u JOIN tenants t ON t.id = u.tenant_id
WHERE u.email ~ '${EMAIL_RE}'
  AND u.created_at >= timestamp '${WINDOW_FROM}' AND u.created_at < timestamp '${WINDOW_TO}'
  AND t.created_at >= timestamp '${WINDOW_FROM}' AND t.created_at < timestamp '${WINDOW_TO}'
  AND abs(substring(u.email from '[0-9]{10}')::bigint - extract(epoch from u.created_at)) <= ${SUFFIX_SKEW_SECONDS}
  AND u.role = 'OWNER'
  AND (SELECT count(*) FROM users x WHERE x.tenant_id = t.id) = 1
  AND coalesce(u.apple_id, '') = '' AND coalesce(u.google_id, '') = ''
  AND coalesce(u.github_id, '') = '' AND coalesce(u.oidc_subject, '') = ''
  AND coalesce(t.stripe_customer_id, '') = '' AND coalesce(t.stripe_subscription_id, '') = ''
  AND t.plan IN ('FREE', 'MANUAL_REVIEW')
  AND NOT EXISTS (SELECT 1 FROM mobile_subscriptions m WHERE m.tenant_id = t.id)
  AND NOT EXISTS (SELECT 1 FROM google_purchase_aliases g WHERE g.tenant_id = t.id)
  AND NOT EXISTS (SELECT 1 FROM pipeline_licenses p WHERE p.tenant_id = t.id)
  AND NOT EXISTS (SELECT 1 FROM entitlement_events v WHERE v.tenant_id = t.id)
  AND NOT EXISTS (SELECT 1 FROM referrals r WHERE r.referred_tenant_id = t.id OR r.referrer_tenant_id = t.id)
  AND NOT EXISTS (SELECT 1 FROM skill_publishers s WHERE s.user_id = u.id)"

direct_rows_sql() { # $1 = tenant id set expression
  local t s=""
  for t in "${DIRECT_TABLES[@]}"; do
    s+="${s:+ + }(SELECT count(*) FROM ${t} WHERE tenant_id IN ($1))"
  done
  printf '%s' "$s"
}
CAND_TENANTS="SELECT tenant_id FROM cand"

# All counts in one row; reads `cand` (a CTE in plan, a temp table in apply).
COUNTS_SQL="SELECT
  (SELECT count(*) FROM users WHERE email ~ '${EMAIL_RE}') AS pattern_n,
  (SELECT count(*) FROM cand) AS cand_n,
  coalesce(left(encode(sha256(convert_to((SELECT string_agg(user_id, ',' ORDER BY user_id COLLATE \"C\") FROM cand), 'UTF8')), 'hex'), 12), 'none') AS fp,
  $(direct_rows_sql "$CAND_TENANTS") AS direct_n,
  (SELECT count(*) FROM referrals WHERE referrer_tenant_id IN (${CAND_TENANTS}) OR referred_tenant_id IN (${CAND_TENANTS})) AS b_ref,
  (SELECT count(*) FROM template_ratings WHERE tenant_id IN (${CAND_TENANTS})) AS b_rat,
  (SELECT count(*) FROM template_installs WHERE tenant_id IN (${CAND_TENANTS})) AS b_ins,
  (SELECT count(*) FROM tenant_connectors WHERE tenant_id IN (${CAND_TENANTS})) AS b_con,
  (SELECT count(*) FROM web_research_sessions WHERE tenant_id IN (${CAND_TENANTS})) AS b_web,
  (SELECT count(*) FROM skill_publishers WHERE user_id IN (SELECT user_id FROM cand)) AS b_skill,
  (SELECT count(*) FROM skill_reports WHERE reporter_user_id IN (SELECT user_id FROM cand)) AS b_skrep,
  (SELECT count(*) FROM skill_versions WHERE reviewed_by IN (SELECT user_id FROM cand)) AS b_skrev,
  (SELECT count(*) FROM push_token_fences WHERE session_id IN (SELECT id FROM push_sessions WHERE user_id IN (SELECT user_id FROM cand))) AS b_fence,
  (SELECT count(*) FROM company_members WHERE user_id IN (SELECT user_id FROM cand) AND tenant_id NOT IN (${CAND_TENANTS})) AS b_fmem,
  (SELECT count(*) FROM approvals WHERE decided_by IN (SELECT user_id FROM cand) AND (tenant_id IS NULL OR tenant_id NOT IN (${CAND_TENANTS}))) AS b_fapp,
  (SELECT count(*) FROM job_messages WHERE author_user_id IN (SELECT user_id FROM cand) AND tenant_id NOT IN (${CAND_TENANTS})) AS b_fmsg,
  (SELECT count(*) FROM company_templates WHERE publisher_tenant_id IN (${CAND_TENANTS})) AS b_pubtpl,
  (SELECT count(*) FROM connectors WHERE publisher_tenant_id IN (${CAND_TENANTS})) AS b_pubcon,
  (SELECT count(*) FROM users WHERE id NOT IN (SELECT user_id FROM cand)) AS users_other,
  (SELECT count(*) FROM tenants WHERE id NOT IN (${CAND_TENANTS})) AS tenants_other"

ECHO_COUNTS='\echo L|pattern matches|:pattern_n
\echo L|candidates|:cand_n
\echo L|near misses|:near_n
\echo L|fingerprint|:fp
\echo L|direct table rows|:direct_n
\echo L|b referrals|:b_ref
\echo L|b template ratings|:b_rat
\echo L|b template installs|:b_ins
\echo L|b tenant connectors|:b_con
\echo L|b web research sessions|:b_web
\echo L|b skill publishers|:b_skill
\echo L|b skill reports|:b_skrep
\echo L|b skill reviews|:b_skrev
\echo L|b push token fences|:b_fence
\echo L|b foreign members|:b_fmem
\echo L|b foreign approvals|:b_fapp
\echo L|b foreign messages|:b_fmsg
\echo L|b published templates|:b_pubtpl
\echo L|b published connectors|:b_pubcon
\echo L|b rows total|:b_total
\echo L|users other|:users_other
\echo L|tenants other|:tenants_other
\echo L|gate|:gate'

# Common derived values: near misses (pattern matches that are not candidates) and the B total.
DERIVED_SQL="SELECT (:pattern_n - :cand_n) AS near_n, (:b_ref + :b_rat + :b_ins + :b_con + :b_web + :b_skill + :b_skrep + :b_skrev + :b_fence + :b_fmem + :b_fapp + :b_fmsg + :b_pubtpl + :b_pubcon) AS b_total \\gset"

PLAN_SQL="\\set ON_ERROR_STOP on
BEGIN READ ONLY;
WITH cand AS (${CAND_SQL})
${COUNTS_SQL}
\\gset
${DERIVED_SQL}
SELECT CASE WHEN :cand_n <> ${EXPECTED_COUNT} THEN 'candidate-count'
            WHEN :near_n <> 0 THEN 'near-miss'
            WHEN :b_total > 0 THEN 'b-set-nonzero'
            ELSE 'ok' END AS gate \\gset
${ECHO_COUNTS}
ROLLBACK;"

APPLY_SQL="\\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
LOCK TABLE tenants, users IN SHARE ROW EXCLUSIVE MODE;
CREATE TEMP TABLE cand ON COMMIT DROP AS ${CAND_SQL};
${COUNTS_SQL}
\\gset
${DERIVED_SQL}
SELECT CASE WHEN :cand_n <> ${EXPECTED_COUNT} THEN 'candidate-count'
            WHEN :near_n <> 0 THEN 'near-miss'
            WHEN :b_total > 0 THEN 'b-set-nonzero'
            WHEN :cand_n <> :approved_count THEN 'count-mismatch'
            WHEN :'fp' <> :'approved_fp' THEN 'fingerprint-mismatch'
            ELSE 'ok' END AS gate \\gset
SELECT (:'gate' = 'ok') AS gate_ok \\gset
SELECT CASE WHEN :'fp' = :'approved_fp' THEN 'yes' ELSE 'no' END AS fp_ok \\gset
${ECHO_COUNTS}
\\echo L|approved count|:approved_count
\\echo L|approved fingerprint matches|:fp_ok
\\if :gate_ok
  INSERT INTO erasure_tombstones (subject_kind, subject_hash, erased_at, expires_at)
    SELECT 'user', encode(sha256(convert_to(user_id, 'UTF8')), 'hex'), (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC') + interval '${TOMBSTONE_DAYS} days' FROM cand
    UNION ALL
    SELECT 'tenant', encode(sha256(convert_to(tenant_id, 'UTF8')), 'hex'), (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC') + interval '${TOMBSTONE_DAYS} days' FROM cand
    ON CONFLICT (subject_kind, subject_hash) DO UPDATE SET expires_at = GREATEST(erasure_tombstones.expires_at, EXCLUDED.expires_at);
  WITH d AS (DELETE FROM tenants WHERE id IN (${CAND_TENANTS}) RETURNING 1) SELECT count(*) AS removed_n FROM d \\gset
  SELECT
    (SELECT count(*) FROM tenants WHERE id IN (${CAND_TENANTS})) AS t_left,
    (SELECT count(*) FROM users WHERE id IN (SELECT user_id FROM cand)) AS u_left,
    $(direct_rows_sql "$CAND_TENANTS") AS direct_left,
    (SELECT count(*) FROM users WHERE id NOT IN (SELECT user_id FROM cand)) AS users_other_after,
    (SELECT count(*) FROM tenants WHERE id NOT IN (${CAND_TENANTS})) AS tenants_other_after,
    (SELECT count(*) FROM erasure_tombstones e
       WHERE (e.subject_kind = 'user' AND e.subject_hash IN (SELECT encode(sha256(convert_to(user_id, 'UTF8')), 'hex') FROM cand))
          OR (e.subject_kind = 'tenant' AND e.subject_hash IN (SELECT encode(sha256(convert_to(tenant_id, 'UTF8')), 'hex') FROM cand))) AS tomb_n
  \\gset
  SELECT CASE WHEN :users_other_after = :users_other THEN 'yes' ELSE 'no' END AS users_same,
         CASE WHEN :tenants_other_after = :tenants_other THEN 'yes' ELSE 'no' END AS tenants_same,
         (:removed_n = ${EXPECTED_COUNT} AND :t_left = 0 AND :u_left = 0 AND :direct_left = 0
          AND :users_other_after = :users_other AND :tenants_other_after = :tenants_other AND :tomb_n = ${EXPECTED_COUNT} * 2) AS all_ok \\gset
  \\echo L|tenants removed|:removed_n
  \\echo L|tenants left|:t_left
  \\echo L|users left|:u_left
  \\echo L|direct table rows left|:direct_left
  \\echo L|users other unchanged|:users_same
  \\echo L|tenants other unchanged|:tenants_same
  \\echo L|tombstones recorded|:tomb_n
  \\if :all_ok
    COMMIT;
    \\echo L|apply committed|yes
  \\else
    ROLLBACK;
    \\echo L|apply committed|no
  \\endif
\\else
  ROLLBACK;
  \\echo L|apply committed|no
\\endif"

# ---- 3. run ---------------------------------------------------------------------------------------
val() { awk -F'|' -v l="$1" '$1 == "L" && $2 == l { print $3; exit }' "$OUT"; }

emit_lines() { # every well-formed `L|label|value` line except the internal gate, in order
  local line label value
  local line_re='^L\|([a-z0-9][a-z0-9 <>=()-]{1,46})\|([A-Za-z0-9._-]{1,40})$'
  while IFS= read -r line; do
    [[ "$line" =~ $line_re ]] || continue
    label="${BASH_REMATCH[1]}"; value="${BASH_REMATCH[2]}"
    [[ "$label" == gate ]] && continue
    emit "$label" "$value"
  done < "$OUT"
}

if [[ "$MODE" == plan ]]; then
  pgrun '-c TimeZone=UTC -c default_transaction_read_only=on -c statement_timeout=30000 -c lock_timeout=5000 -c idle_in_transaction_session_timeout=30000' <<< "$PLAN_SQL" > "$OUT"
  rc=$?
else
  pgrun '-c TimeZone=UTC -c statement_timeout=60000 -c lock_timeout=5000 -c idle_in_transaction_session_timeout=60000' \
    -v "approved_count=$APPROVED_COUNT" -v "approved_fp=$APPROVED_FP" <<< "$APPLY_SQL" > "$OUT"
  rc=$?
fi
emit_lines
(( rc == 0 )) || fail "psql-failed"
gate="$(val gate)"
[[ "$gate" =~ ^[a-z0-9-]{1,40}$ ]] || fail "gate-unreadable"
[[ "$gate" == ok ]] || not_run "$gate"

if [[ "$MODE" == plan ]]; then
  finish "PLAN-PASS"
  exit 0
fi
[[ "$(val "apply committed")" == yes ]] || fail "apply-rolled-back"
finish "APPLY-PASS"
exit 0

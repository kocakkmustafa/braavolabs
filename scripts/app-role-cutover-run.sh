#!/usr/bin/env bash
# BRA-174 step 2 runner: starts scripts/app-role-cutover-remote.sh ON the production host over SSH, from the MAIN ACCOUNT'S LOCAL checkout, by hand.
# NEVER from a workflow (a workflow log is public) and only on a separate, written approval (the founder's decision 2a: nobody sees the password).
#
#   scripts/app-role-cutover-run.sh <check|apply|rollback> <APPROVED_SHA>
#
# Environment (nothing secret is read or printed by this file):
#   CUTOVER_SSH_TARGET           required, user@host of the production host
#   CUTOVER_SSH_IDENTITY_FILE    optional, path of the private key file (the file is only named, never opened here)
#   CUTOVER_SSH_KNOWN_HOSTS_FILE optional, known_hosts file with the pinned host key (strict host key checking is always on)
#   CUTOVER_STATE_DIR            optional, where the check marker lives (default ${XDG_STATE_HOME:-$HOME/.local/state}/braavo/app-role-cutover)
#
# Before ANY byte leaves this machine, all of these must hold (a refusal exits 2 and sends nothing):
#   - the mode and the 40-hex APPROVED_SHA are well formed, CUTOVER_SSH_TARGET is set;
#   - the checkout is on branch `main`, HEAD equals APPROVED_SHA, and HEAD is already in origin/main (nothing unpushed);
#   - the working tree is clean (no tracked change, no untracked file): the bytes sent are exactly the approved commit's;
#   - apply only: a `check` of the SAME sha passed on this machine within the last 24 hours (marker file), so apply is never the first look.
# The payload (stdin of `ssh ... bash -s -- <mode>`): three assignments, then scripts/app-role-cutover-remote.sh unchanged:
#   APPROVED_SHA, VERIFY_SQL_B64 (packages/db/scripts/app-role-verify.sql), EXPECTED_B64 (…/app-role-verify.expected-nologin.txt).
# Output: the remote's stdout through a FIXED FILTER (only `key=value` lines of the fixed shapes pass, anything else is counted, never shown);
# ssh stderr is discarded. This file never sees the password: it is made, used and stored on the server.
# Exit: 0 PASS / PRECHECK-PASS · 10 NOT RUN on the host · 20 FAIL on the host (rolled back itself when it had changed anything) ·
#       30 ssh or transport failure (state unknown: run `check`) · 2 refused here, nothing sent.
set +x
set -u
set -o pipefail
umask 077

readonly MODE="${1:-}"
readonly APPROVED_SHA="${2:-}"
readonly FILTER='^[a-z][a-z0-9_]{2,45}=(true|false|yes|no|n/a|absent|[0-9]{1,6}|[A-Z][A-Z-]{2,20}|[a-z][a-z-]{1,39})$'

refuse() { printf 'refused=%s\n' "$1"; exit 2; }

[[ "$MODE" =~ ^(check|apply|rollback)$ ]] || refuse "bad-mode"
[[ "$APPROVED_SHA" =~ ^[0-9a-f]{40}$ ]] || refuse "bad-approved-sha"
[[ -n "${CUTOVER_SSH_TARGET:-}" && "$CUTOVER_SSH_TARGET" =~ ^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+$ ]] || refuse "ssh-target-missing-or-malformed"

ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || refuse "not-a-git-checkout"
cd "$ROOT" || refuse "not-a-git-checkout"
[[ "$(git rev-parse --abbrev-ref HEAD 2>/dev/null)" == main ]] || refuse "not-on-main"
head_sha="$(git rev-parse HEAD 2>/dev/null)" || refuse "no-head"
[[ "$head_sha" == "$APPROVED_SHA" ]] || refuse "head-differs-from-approved-sha"
git rev-parse --verify --quiet refs/remotes/origin/main >/dev/null || refuse "origin-main-unknown"
git merge-base --is-ancestor "$head_sha" refs/remotes/origin/main 2>/dev/null || refuse "head-not-in-origin-main"
[[ -z "$(git status --porcelain --untracked-files=all 2>/dev/null)" ]] || refuse "working-tree-not-clean"

readonly REMOTE_SCRIPT="scripts/app-role-cutover-remote.sh"
readonly VERIFY_FILE="packages/db/scripts/app-role-verify.sql"
readonly EXPECTED_FILE="packages/db/scripts/app-role-verify.expected-nologin.txt"
for f in "$REMOTE_SCRIPT" "$VERIFY_FILE" "$EXPECTED_FILE"; do
  [[ -f "$f" ]] || refuse "payload-file-missing"
done

STATE_DIR="${CUTOVER_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/braavo/app-role-cutover}"
readonly MARKER="$STATE_DIR/check-pass-$APPROVED_SHA"
if [[ "$MODE" == apply ]]; then
  [[ -f "$MARKER" ]] || refuse "no-check-pass-for-this-sha"
  [[ -z "$(find "$MARKER" -mmin +1440 2>/dev/null)" ]] || refuse "check-pass-older-than-24h"
fi

ssh_args=(-o BatchMode=yes -o ConnectTimeout=15 -o StrictHostKeyChecking=yes -o IdentitiesOnly=yes)
[[ -z "${CUTOVER_SSH_IDENTITY_FILE:-}" ]] || ssh_args+=(-i "$CUTOVER_SSH_IDENTITY_FILE")
[[ -z "${CUTOVER_SSH_KNOWN_HOSTS_FILE:-}" ]] || ssh_args+=(-o "UserKnownHostsFile=$CUTOVER_SSH_KNOWN_HOSTS_FILE")

b64() { base64 < "$1" | tr -d '\n'; }
payload() {
  printf 'APPROVED_SHA=%s\n' "$APPROVED_SHA"
  printf 'VERIFY_SQL_B64=%s\n' "$(b64 "$VERIFY_FILE")"
  printf 'EXPECTED_B64=%s\n' "$(b64 "$EXPECTED_FILE")"
  cat "$REMOTE_SCRIPT"
}

printf 'runner_mode=%s\nrunner_checks_ok=true\n' "$MODE"
raw="$(payload | ssh "${ssh_args[@]}" -- "$CUTOVER_SSH_TARGET" "timeout -k 30 900 bash -s -- $MODE" 2>/dev/null)"
code=$?

kept="$(printf '%s\n' "$raw" | grep -E -- "$FILTER" || true)"
total="$(printf '%s\n' "$raw" | grep -c . || true)"
shown="$(printf '%s\n' "$kept" | grep -c . || true)"
[[ -z "$kept" ]] || printf '%s\n' "$kept"
printf 'runner_dropped_lines=%s\n' "$(( total - shown < 0 ? 0 : total - shown ))"

if [[ "$code" == 0 ]]; then
  if [[ "$MODE" == check ]] && grep -Fxq 'result=PRECHECK-PASS' <<< "$kept"; then
    mkdir -p "$STATE_DIR" && : > "$MARKER" && printf 'runner_check_marker=written\n'
  fi
  exit 0
fi
case "$code" in
  10) exit 10 ;;
  20) exit 20 ;;
  *) printf 'runner_transport=failed\n'; exit 30 ;;
esac

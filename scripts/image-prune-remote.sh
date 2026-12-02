#!/usr/bin/env bash
# BRA-208 (c): reclaim disk on the production host by removing DANGLING images and dangling build cache
# (executed through `ssh ... 'bash -s -- <mode> [count]'` by .github/workflows/ops-image-prune.yml; never run
# from a laptop). Frees space for the release pull (BRA-208 b) without touching anything that is in use.
#
# Modes (first argument): `plan` removes NOTHING and prints fixed `label: value` lines; `apply <count>` removes
# only what the same computation lists, and only when <count> equals the number of images the plan reported
# (the count Orchestration approved). Exit: 0 PLAN-PASS / APPLY-PASS, 10 NOT RUN (a precondition failed, nothing
# was removed), 20 FAIL.
#
# What is NEVER done (every item has a test in scripts/image-prune.test.mjs):
#   * no `docker system prune`, no `-a`/`--all`, no `volume`, `container`, `network` or `image prune` command,
#     no `--force`/`-f` on `image rm`; the only docker verbs are the ones in the allowlist of that test;
#   * containers, volumes and networks are not touched; the image of EVERY container (running or stopped) is on
#     the protected list;
#   * the protected list also holds the api/ui digests of previous-good.json and of the live release journal
#     (api, ui, previousApi, previousUi), resolved to local image ids; an image that is on the list is never removed;
#   * a candidate must be dangling (no tag, no digest reference) AND absent from the protected list; an image with a
#     tag or a digest reference is never a candidate even if docker lists it as dangling (the plan prints how many
#     digest-pulled images docker counts as dangling: `dangling with digest ref`);
#   * if a protected image shows up in the dangling list the run is NOT RUN (plan and apply);
#   * images are removed ONE AT A TIME by full id with plain `docker image rm` (docker itself refuses to remove an
#     image a container uses); the first failure stops the run (FAIL);
#   * the build cache is cleared with `docker builder prune --force` (no --all: BuildKit's unused cache records,
#     not its internal/frontend images; the cache is not an image, container or volume and the next build rebuilds it;
#     a record an active build uses is not removed; the deploy guard keeps a build from starting meanwhile);
#   * after the removal every protected image must still exist and the number of running containers must be unchanged;
#   * no image name, tag, digest, id or path is ever printed (counts, MB and fixed tokens only); docker stderr is
#     discarded; nothing but emit() writes to stdout; one run at a time; not while a deploy is running.
set +x
set -u
set -o pipefail
umask 077
trap '' PIPE
exec 3>&1

readonly APP_ROOT="/opt/braavolabs"
readonly RELEASES="$APP_ROOT/releases"
readonly DEPLOY_LOCK="$APP_ROOT/deploy.lock"
readonly LOCK_FILE="${HOME:-/tmp}/.aicos-image-prune.lock"
readonly REF_RE='ghcr\.io/kocakkmustafa/braavolabs/(api|ui)@sha256:[0-9a-f]{64}'
readonly ID_RE='^sha256:[0-9a-f]{64}$'
readonly COUNT_RE='^(0|[1-9][0-9]{0,3})$'
readonly CTR_RE='^[0-9a-f]{12,64}$'
readonly INFO_RE='^([0-9]+)\|([0-9]+)\|([0-9]+)$'
readonly MIN_PROTECTED_REFS=2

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
dkt() { timeout 60 sudo -n docker "$@" 2>/dev/null </dev/null 3>&-; }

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

# MB from docker's own display units (kB/MB/GB, decimal); approximate. Prints `unavailable` on anything else.
sizemb() {
  awk -v s="$1" 'BEGIN { if (length(s) !~ /^([1-9]|1[0-9]|20)$/ || s !~ /^[0-9]+(\.[0-9]+)?(B|kB|MB|GB|TB)$/) { print "unavailable"; exit } u = s; sub(/^[0-9.]+/, "", u); f = (u == "B") ? 0.000001 : (u == "kB") ? 0.001 : (u == "MB") ? 1 : (u == "GB") ? 1000 : 1000000; print int((s + 0) * f) }'
}

build_cache_mb() {
  local sdf bl
  sdf="$(dkt system df --format '{{.Type}}|{{.TotalCount}}|{{.Size}}')" || { echo unavailable; return; }
  bl="$(printf '%s\n' "$sdf" | grep '^Build Cache|' | head -n 1)"
  [[ -n "$bl" ]] || { echo unavailable; return; }
  sizemb "${bl##*|}"
}

free_disk_mb() {
  local droot v
  droot="$(dkt info --format '{{.DockerRootDir}}')" || { echo unavailable; return; }
  case "$droot" in *[!A-Za-z0-9._/-]*) droot="" ;; /*) ;; *) droot="" ;; esac
  [[ -n "$droot" && "${#droot}" -le 200 ]] || { echo unavailable; return; }
  v="$(df -Pm "$droot" 2>/dev/null | awk 'NR == 2 {print $4}')"
  [[ "$v" =~ ^[0-9]{1,9}$ ]] && echo "$v" || echo unavailable
}

MODE="${1:-}"
APPROVED_COUNT="${2:-}"
[[ "$MODE" =~ ^(plan|apply)$ ]] || not_run "mode"
if [[ "$MODE" == apply ]]; then
  [[ "$APPROVED_COUNT" =~ $COUNT_RE ]] || not_run "approved-count"
else
  [[ -z "$APPROVED_COUNT" ]] || not_run "mode"
fi
emit "run mode" "$MODE"

# ---- 0. one run at a time, never while a deploy runs -----------------------------------------
exec 9>"$LOCK_FILE" || not_run "lock"
flock -n 9 || not_run "lock"

# Deploy guard (apply only): no deploy process and the deploy lock free. deploy-platform.sh holds
# $APP_ROOT/deploy.lock for its whole run (flock -n 9); the lock is only probed when the file already exists
# (flock on an existing file does not change it). Checked before the first removal AND before every removal
# and before the cache clearing, so the window in which a deploy can start unnoticed is one docker call long.
# $1 = not_run (nothing removed yet) or fail (something was removed already).
assert_no_deploy() {
  local on_block="$1" rc
  pgrep -f 'deploy-platform\.sh' >/dev/null 2>&1; rc=$?
  case "$rc" in 0) "$on_block" "deploy-running" ;; 1) ;; *) "$on_block" "deploy-check-unreadable" ;; esac
  pgrep -f 'docker[- ](pull|compose|build|buildx)' >/dev/null 2>&1; rc=$?
  case "$rc" in 0) "$on_block" "deploy-running" ;; 1) ;; *) "$on_block" "deploy-check-unreadable" ;; esac
  if sudo -n test -e "$DEPLOY_LOCK" 2>/dev/null </dev/null; then
    sudo -n flock -n "$DEPLOY_LOCK" true 2>/dev/null </dev/null; rc=$?
    case "$rc" in 0) ;; 1) "$on_block" "deploy-running" ;; *) "$on_block" "deploy-check-unreadable" ;; esac
  fi
}
[[ "$MODE" == apply ]] && assert_no_deploy not_run

WORK="$(mktemp -d 2>/dev/null)" || not_run "tmp"
PROT="$WORK/protected.txt"; CAND="$WORK/candidates.txt"; : > "$PROT"; : > "$CAND"

# ---- 1. protected list: the image of every container (running or stopped) -------------------
all_ctr="$(dk ps -aq)" || not_run "docker-unreadable"
ctr_total=0; ctr_running_before=0
while IFS= read -r c; do
  [[ -n "$c" ]] || continue
  [[ "$c" =~ $CTR_RE ]] || not_run "container-list-invalid"
  img="$(dk inspect --format '{{.Image}}' "$c")" || not_run "container-image-unreadable"
  [[ "$img" =~ $ID_RE ]] || not_run "container-image-unreadable"
  printf '%s\n' "$img" >> "$PROT"
  ctr_total=$((ctr_total + 1))
done <<< "$all_ctr"
(( ctr_total > 0 )) || not_run "no-containers"
run_list="$(dk ps -q)" || not_run "docker-unreadable"
ctr_running_before="$(printf '%s\n' "$run_list" | grep -c . || true)"
emit "containers total" "$ctr_total"
emit "containers running" "$ctr_running_before"

# ---- 2. protected list: api/ui digests of previous-good and of the live release journal -----
pg_json="$(sudo -n cat "$RELEASES/previous-good.json" 2>/dev/null </dev/null)" || not_run "previous-good-unreadable"
live_sha="$(printf '%s\n' "$pg_json" | sed -n 's/.*"release"[[:space:]]*:[[:space:]]*"\([0-9a-f]\{40\}\)".*/\1/p' | head -n 1)"
[[ "$live_sha" =~ ^[0-9a-f]{40}$ ]] || not_run "previous-good-invalid"
journal="$(sudo -n cat "$RELEASES/$live_sha/release.json" 2>/dev/null </dev/null)" || not_run "release-journal-unreadable"
refs="$( { printf '%s\n' "$pg_json"; printf '%s\n' "$journal"; } | grep -oE "$REF_RE" | sort -u )"
ref_count="$(printf '%s\n' "$refs" | grep -c . || true)"
(( ref_count >= MIN_PROTECTED_REFS )) || not_run "protected-refs-missing"
# Both kinds must be on the record: api and ui in previous-good, and the rollback targets in the journal.
printf '%s\n' "$pg_json" | grep -Eq "\"api\"[[:space:]]*:[[:space:]]*\"$REF_RE\"" || not_run "protected-refs-missing"
printf '%s\n' "$pg_json" | grep -Eq "\"ui\"[[:space:]]*:[[:space:]]*\"$REF_RE\"" || not_run "protected-refs-missing"
printf '%s\n' "$journal" | grep -Eq "\"previousApi\"[[:space:]]*:[[:space:]]*\"$REF_RE\"" || not_run "protected-refs-missing"
printf '%s\n' "$journal" | grep -Eq "\"previousUi\"[[:space:]]*:[[:space:]]*\"$REF_RE\"" || not_run "protected-refs-missing"
refs_present=0; refs_absent=0
while IFS= read -r ref; do
  [[ -n "$ref" ]] || continue
  rid="$(dk image inspect --format '{{.Id}}' "$ref")"; rrc=$?
  if (( rrc == 0 )) && [[ "$rid" =~ $ID_RE ]]; then
    printf '%s\n' "$rid" >> "$PROT"; refs_present=$((refs_present + 1))
  else
    refs_absent=$((refs_absent + 1))
  fi
done <<< "$refs"
sort -u "$PROT" -o "$PROT"
prot_count="$(grep -c . "$PROT" || true)"
emit "protected images" "$prot_count"
emit "protected refs present" "$refs_present"
emit "protected refs absent" "$refs_absent"

# ---- 3. dangling list and candidates ----------------------------------------------------------
dang="$(dk images -f dangling=true -q --no-trunc)" || not_run "dangling-unreadable"
dang_listed=0; overlap=0; with_digest=0; with_tag=0; cand_count=0; cand_bytes=0
while IFS= read -r id; do
  [[ -n "$id" ]] || continue
  [[ "$id" =~ $ID_RE ]] || not_run "dangling-list-invalid"
  dang_listed=$((dang_listed + 1))
  if grep -Fxq -- "$id" "$PROT"; then overlap=$((overlap + 1)); continue; fi
  info="$(dk image inspect --format '{{len .RepoTags}}|{{len .RepoDigests}}|{{.Size}}' "$id")" || not_run "dangling-inspect-unreadable"
  [[ "$info" =~ $INFO_RE ]] || not_run "dangling-inspect-unreadable"
  tags="${BASH_REMATCH[1]}"; digs="${BASH_REMATCH[2]}"; size="${BASH_REMATCH[3]}"
  if (( tags > 0 )); then with_tag=$((with_tag + 1)); continue; fi
  if (( digs > 0 )); then with_digest=$((with_digest + 1)); continue; fi
  printf '%s\n' "$id" >> "$CAND"; cand_count=$((cand_count + 1)); cand_bytes=$((cand_bytes + size))
done <<< "$(printf '%s\n' "$dang" | sort -u)"
emit "dangling listed" "$dang_listed"
emit "dangling protected overlap" "$overlap"
emit "dangling with digest ref" "$with_digest"
emit "dangling with tag" "$with_tag"
emit "dangling to remove" "$cand_count"
emit "reclaimable mb approx" "$((cand_bytes / 1048576))"
cache_before="$(build_cache_mb)"
emit "build cache mb" "$cache_before"
disk_before="$(free_disk_mb)"
emit "free disk mb" "$disk_before"
(( overlap == 0 )) || not_run "protected-overlap"

if [[ "$MODE" == plan ]]; then
  finish "PLAN-PASS"
  exit 0
fi

# ---- 4. apply: only what the plan listed, one image at a time ---------------------------------
emit "approved count" "$APPROVED_COUNT"
(( cand_count == 10#$APPROVED_COUNT )) || not_run "count-mismatch"
removed=0
while IFS= read -r id; do
  [[ -n "$id" ]] || continue
  # Re-checked right before each removal: not protected, still without tag or digest reference.
  if grep -Fxq -- "$id" "$PROT"; then fail "protected-in-candidates"; fi
  info="$(dk image inspect --format '{{len .RepoTags}}|{{len .RepoDigests}}' "$id")" || fail "candidate-changed"
  [[ "$info" == "0|0" ]] || fail "candidate-changed"
  assert_no_deploy fail
  dk image rm "$id" >/dev/null || fail "remove-failed"
  removed=$((removed + 1))
done < "$CAND"
emit "dangling removed" "$removed"
assert_no_deploy fail
# The cache clearing gets its own, longer limit; if it fails the after-check below still runs (images are gone by now).
timeout 600 sudo -n docker builder prune --force >/dev/null 2>&1 </dev/null 3>&-; prune_rc=$?
emit "build cache mb after" "$(build_cache_mb)"
emit "free disk mb after" "$(free_disk_mb)"

# ---- 5. after-check: nothing that was protected is gone, nothing stopped -----------------------
while IFS= read -r id; do
  [[ -n "$id" ]] || continue
  dk image inspect --format '{{.Id}}' "$id" >/dev/null || { emit "protected images intact" "no"; fail "protected-missing"; }
done < "$PROT"
emit "protected images intact" "yes"
run_after="$(dk ps -q)" || fail "docker-unreadable"
ctr_running_after="$(printf '%s\n' "$run_after" | grep -c . || true)"
if [[ "$ctr_running_after" != "$ctr_running_before" ]]; then emit "running containers unchanged" "no"; fail "containers-changed"; fi
emit "running containers unchanged" "yes"
(( prune_rc == 0 )) || fail "builder-prune-failed"
finish "APPLY-PASS"
exit 0

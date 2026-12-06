#!/usr/bin/env bash
# BRA-208 (d): reclaim disk on the production host by removing OLD release images of the two application
# repositories (ghcr.io/kocakkmustafa/braavolabs/api and /ui) that no kept release, no container and no rollback
# record needs (executed through `ssh ... 'bash -s -- <args>'` by .github/workflows/ops-image-retire.yml; never run
# from a laptop). BRA-208 (c) (image-prune-remote.sh) removes dangling images and build cache; this one touches
# only images that carry an api/ui reference, which (c) never removes.
#
# Modes (first argument): `plan <keep>` removes NOTHING and prints fixed `label: value` lines; `apply <keep> <count> <set>`
# removes only what the same computation lists, and only when <count> equals the number of images the plan reported
# (the count Orchestration approved) AND only when <set> equals the `candidate set id` the plan printed (a short
# digest of the exact candidate list). <keep> = how many of the NEWEST releases are kept (2..6). Exit: 0 PLAN-PASS /
# APPLY-PASS, 10 NOT RUN (a precondition failed, nothing was removed), 20 FAIL.
#
# Protected = (a) the image of EVERY container (running or stopped), (b) every api/ui digest named in
# previous-good.json and in the live release's journal (api, ui, previousApi, previousUi), (c) every api/ui digest
# named in the journals of the <keep> newest release directories (ordered by directory modification time, `ls -t`).
# Protected refs are resolved to local image ids; an id on the list is never removed.
#
# A candidate is an image whose ONLY reference (docker images --digests row) is one api/ui repository row, that is
# not protected. Images with several references (several tags / digests, or a reference under another repository)
# are counted (`old images multi ref skipped`) and left alone: removing them by id would need --force, which is
# never used. Nothing outside the two repositories is ever a candidate (postgres, redis, nginx, ... are counted as
# `images other repos` and untouched).
#
# What is NEVER done (every item has a test in scripts/image-retire.test.mjs):
#   * no `docker system prune`, no `-a`/`--all`, no `volume`, `container`, `network`, `image prune`, `builder`
#     or `rmi` command, no `--force`/`-f` on `image rm`; the only docker verbs are the ones in that test's allowlist;
#   * containers, volumes and networks are not touched;
#   * images are removed ONE AT A TIME by full id with plain `docker image rm` (docker itself refuses an image a
#     container uses); the first failure stops the run (FAIL);
#   * each candidate is re-checked right before its removal (not protected, still at most one tag and one digest);
#   * after the removal every protected image must still exist and the number of running containers is unchanged;
#   * no image name, tag, digest, id or path is ever printed (counts, MB and fixed tokens only); docker stderr is
#     discarded; nothing but emit() writes to stdout; one run at a time; apply never while a deploy is running.
set +x
set -u
set -o pipefail
umask 077
trap '' PIPE
exec 3>&1

readonly APP_ROOT="/opt/braavolabs"
readonly RELEASES="$APP_ROOT/releases"
readonly DEPLOY_LOCK="$APP_ROOT/deploy.lock"
readonly LOCK_FILE="${HOME:-/tmp}/.aicos-image-prune.lock"   # the SAME lock as image-prune-remote.sh: the two never run together
readonly REF_RE='ghcr\.io/kocakkmustafa/braavolabs/(api|ui)@sha256:[0-9a-f]{64}'
readonly REPO_RE='^ghcr\.io/kocakkmustafa/braavolabs/(api|ui)$'
readonly ID_RE='^sha256:[0-9a-f]{64}$'
readonly ROW_RE='^(sha256:[0-9a-f]{64})\|([^|]*)\|([^|]*)\|([^|]*)$'
readonly COUNT_RE='^(0|[1-9][0-9]{0,3})$'
readonly KEEP_RE='^[2-6]$'
readonly CTR_RE='^[0-9a-f]{12,64}$'
readonly TAGS_DIGS_RE='^([0-9]+)\|([0-9]+)$'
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
free_disk_mb() {
  local droot v
  droot="$(dkt info --format '{{.DockerRootDir}}')" || { echo unavailable; return; }
  case "$droot" in *[!A-Za-z0-9._/-]*) droot="" ;; /*) ;; *) droot="" ;; esac
  [[ -n "$droot" && "${#droot}" -le 200 ]] || { echo unavailable; return; }
  v="$(df -Pm "$droot" 2>/dev/null | awk 'NR == 2 {print $4}')"
  [[ "$v" =~ ^[0-9]{1,9}$ ]] && echo "$v" || echo unavailable
}

MODE="${1:-}"
KEEP="${2:-}"
APPROVED_COUNT="${3:-}"
APPROVED_SET="${4:-}"
[[ "$MODE" =~ ^(plan|apply)$ ]] || not_run "mode"
[[ "$KEEP" =~ $KEEP_RE ]] || not_run "keep-releases"
if [[ "$MODE" == apply ]]; then
  [[ "$APPROVED_COUNT" =~ $COUNT_RE ]] || not_run "approved-count"
  [[ "$APPROVED_SET" =~ ^[0-9a-f]{12}$ ]] || not_run "approved-set"
else
  [[ -z "$APPROVED_COUNT" && -z "$APPROVED_SET" ]] || not_run "mode"
fi
emit "run mode" "$MODE"
emit "releases kept" "$KEEP"

# ---- 0. one run at a time, never while a deploy runs -----------------------------------------
exec 9>"$LOCK_FILE" || not_run "lock"
flock -n 9 || not_run "lock"

# Deploy guard (apply only), same as image-prune-remote.sh: no deploy process and the deploy lock free; checked
# before the first removal AND before every removal. $1 = not_run (nothing removed yet) or fail (something was).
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
PROT="$WORK/protected.txt"; CAND="$WORK/candidates.txt"; ROWS="$WORK/rows.txt"; : > "$PROT"; : > "$CAND"; : > "$ROWS"

# ---- 1. protected: the image of every container (running or stopped) -----------------------------
all_ctr="$(dk ps -aq)" || not_run "docker-unreadable"
ctr_total=0
while IFS= read -r c; do
  [[ -n "$c" ]] || continue
  [[ "$c" =~ $CTR_RE ]] || not_run "container-list-invalid"
  img="$(dk container inspect --format '{{.Image}}' "$c")" || not_run "container-image-unreadable"
  [[ "$img" =~ $ID_RE ]] || not_run "container-image-unreadable"
  printf '%s\n' "$img" >> "$PROT"
  ctr_total=$((ctr_total + 1))
done <<< "$all_ctr"
(( ctr_total > 0 )) || not_run "no-containers"
run_list="$(dk ps -q)" || not_run "docker-unreadable"
ctr_running_before="$(printf '%s\n' "$run_list" | grep -c . || true)"
emit "containers total" "$ctr_total"
emit "containers running" "$ctr_running_before"

# ---- 2. protected: previous-good + live journal + the <keep> newest release journals --------------
pg_json="$(sudo -n cat "$RELEASES/previous-good.json" 2>/dev/null </dev/null)" || not_run "previous-good-unreadable"
live_sha="$(printf '%s\n' "$pg_json" | sed -n 's/.*"release"[[:space:]]*:[[:space:]]*"\([0-9a-f]\{40\}\)".*/\1/p' | head -n 1)"
[[ "$live_sha" =~ ^[0-9a-f]{40}$ ]] || not_run "previous-good-invalid"
journal="$(sudo -n cat "$RELEASES/$live_sha/release.json" 2>/dev/null </dev/null)" || not_run "release-journal-unreadable"
printf '%s\n' "$pg_json" | grep -Eq "\"api\"[[:space:]]*:[[:space:]]*\"$REF_RE\"" || not_run "protected-refs-missing"
printf '%s\n' "$pg_json" | grep -Eq "\"ui\"[[:space:]]*:[[:space:]]*\"$REF_RE\"" || not_run "protected-refs-missing"
printf '%s\n' "$journal" | grep -Eq "\"previousApi\"[[:space:]]*:[[:space:]]*\"$REF_RE\"" || not_run "protected-refs-missing"
printf '%s\n' "$journal" | grep -Eq "\"previousUi\"[[:space:]]*:[[:space:]]*\"$REF_RE\"" || not_run "protected-refs-missing"
all_refs="$( { printf '%s\n' "$pg_json"; printf '%s\n' "$journal"; } | grep -oE "$REF_RE" )"

rel_list="$(sudo -n ls -1t "$RELEASES" 2>/dev/null </dev/null)" || not_run "releases-unreadable"
kept=0
while IFS= read -r d; do
  [[ "$d" =~ ^[0-9a-f]{40}$ ]] || continue
  (( kept < KEEP )) || break
  j="$(sudo -n cat "$RELEASES/$d/release.json" 2>/dev/null </dev/null)" || not_run "release-journal-unreadable"
  # A kept release's journal is what protects its images: an empty, truncated or ref-less file would silently
  # shrink the protected list and burn one of the <keep> slots. Every kept journal must end like a JSON object and
  # name this release's api AND ui digests, else the run stops (no guessing).
  [[ "$(printf '%s\n' "$j" | tr -d '[:space:]' | tail -c 1)" == "}" ]] || not_run "release-journal-invalid"
  printf '%s\n' "$j" | grep -Eq "\"api\"[[:space:]]*:[[:space:]]*\"$REF_RE\"" || not_run "release-journal-invalid"
  printf '%s\n' "$j" | grep -Eq "\"ui\"[[:space:]]*:[[:space:]]*\"$REF_RE\"" || not_run "release-journal-invalid"
  all_refs="$( { printf '%s\n' "$all_refs"; printf '%s\n' "$j" | grep -oE "$REF_RE"; } )"
  kept=$((kept + 1))
done <<< "$rel_list"
(( kept >= KEEP )) || not_run "too-few-releases"
refs="$(printf '%s\n' "$all_refs" | sort -u)"
ref_count="$(printf '%s\n' "$refs" | grep -c . || true)"
(( ref_count >= MIN_PROTECTED_REFS )) || not_run "protected-refs-missing"
core_refs="$( { printf '%s\n' "$pg_json"; printf '%s\n' "$journal"; } | grep -oE "$REF_RE" | sort -u )"
refs_present=0; refs_absent=0
while IFS= read -r ref; do
  [[ -n "$ref" ]] || continue
  rid="$(dk image inspect --format '{{.Id}}' "$ref")"; rrc=$?
  if (( rrc == 0 )) && [[ "$rid" =~ $ID_RE ]]; then
    printf '%s\n' "$rid" >> "$PROT"; refs_present=$((refs_present + 1))
  else
    # A core ref (previous-good + live journal: the live release and its rollback targets) that cannot be resolved
    # to a local image would silently shrink the protected list (a transient docker error looks the same as "not
    # pulled"): stop. Refs of OLDER kept releases may legitimately be gone already; they are only counted.
    if printf '%s\n' "$core_refs" | grep -Fxq -- "$ref"; then not_run "protected-ref-unresolved"; fi
    refs_absent=$((refs_absent + 1))
  fi
done <<< "$refs"
sort -u "$PROT" -o "$PROT"
emit "protected images" "$(grep -c . "$PROT" || true)"
emit "protected refs present" "$refs_present"
emit "protected refs absent" "$refs_absent"

# ---- 3. candidates: api/ui images with exactly one reference, not protected --------------------------
rows="$(dk images --no-trunc --digests --format '{{.ID}}|{{.Repository}}|{{.Tag}}|{{.Digest}}')" || not_run "images-unreadable"
app_rows=0; other_rows=0; none_tag_rows=0; real_tag_rows=0
while IFS= read -r row; do
  [[ -n "$row" ]] || continue
  [[ "$row" =~ $ROW_RE ]] || not_run "images-list-invalid"
  rid="${BASH_REMATCH[1]}"; repo="${BASH_REMATCH[2]}"; tag="${BASH_REMATCH[3]}"
  printf '%s|%s\n' "$rid" "$repo" >> "$ROWS"
  if [[ "$repo" =~ $REPO_RE ]]; then
    app_rows=$((app_rows + 1))
    if [[ "$tag" == "<none>" ]]; then none_tag_rows=$((none_tag_rows + 1)); else real_tag_rows=$((real_tag_rows + 1)); fi
  else
    other_rows=$((other_rows + 1))
  fi
done <<< "$rows"
emit "images other repos" "$other_rows"
emit "app image rows" "$app_rows"
emit "app rows digest only" "$none_tag_rows"
emit "app rows with tag" "$real_tag_rows"

# Every protected id must appear in docker's own image list. A container image id and the `images --no-trunc` id
# could in principle be different kinds of id on some image store; if they were, the protection would silently
# match nothing, so a protected id that is not listed stops the run.
while IFS= read -r pid; do
  [[ -n "$pid" ]] || continue
  grep -Fq -- "$pid|" "$ROWS" || not_run "protected-id-not-listed"
done < "$PROT"

app_ids="$(grep -E '\|ghcr\.io/kocakkmustafa/braavolabs/(api|ui)$' "$ROWS" | cut -d'|' -f1 | sort -u)"
app_total=0; app_protected=0; multi_ref=0; cand_count=0; cand_bytes=0
while IFS= read -r id; do
  [[ -n "$id" ]] || continue
  app_total=$((app_total + 1))
  if grep -Fxq -- "$id" "$PROT"; then app_protected=$((app_protected + 1)); continue; fi
  # Exactly one row for this id across ALL repositories (a second tag, digest or foreign repo = skip).
  nrows="$(grep -c -F -- "$id|" "$ROWS" || true)"
  if [[ "$nrows" != 1 ]]; then multi_ref=$((multi_ref + 1)); continue; fi
  # The same rule apply uses right before removing (at most one tag and one digest), evaluated in the PLAN too,
  # so the approved number never counts an image apply would refuse.
  info="$(dk image inspect --format '{{len .RepoTags}}|{{len .RepoDigests}}' "$id")" || not_run "candidate-inspect-unreadable"
  [[ "$info" =~ $TAGS_DIGS_RE ]] || not_run "candidate-inspect-unreadable"
  if (( BASH_REMATCH[1] > 1 || BASH_REMATCH[2] > 1 )); then multi_ref=$((multi_ref + 1)); continue; fi
  size="$(dk image inspect --format '{{.Size}}' "$id")" || not_run "candidate-inspect-unreadable"
  [[ "$size" =~ ^[0-9]{1,15}$ ]] || not_run "candidate-inspect-unreadable"
  printf '%s\n' "$id" >> "$CAND"; cand_count=$((cand_count + 1)); cand_bytes=$((cand_bytes + size))
done <<< "$app_ids"
emit "app images total" "$app_total"
emit "app images protected" "$app_protected"
emit "old images multi ref skipped" "$multi_ref"
emit "old images to remove" "$cand_count"
# NOT a guarantee in either direction: the sum of `docker image inspect .Size` over the candidates. .Size counts
# shared layers in every image that uses them (Docker defines image size as shared + unique size), and layers still
# needed by protected images stay after removal, so the space really freed can be SMALLER. It also leaves out content
# blobs / snapshots of the image store and image metadata, so the space really freed can be LARGER (the first live run
# planned about 11769 MB and freed about 32283 MB). Read the real gain from `free disk mb` and `free disk mb after`.
emit "image size sum mb" "$((cand_bytes / 1048576))"
# Short digest of the sorted candidate ids: the approval names this exact set, not just its size (a deploy
# between plan and apply could change the set while keeping the count). 12 hex chars; not an image identifier.
set_id="$(sort "$CAND" | { sha256sum 2>/dev/null || shasum -a 256 2>/dev/null; } | cut -c1-12)"
[[ "$set_id" =~ ^[0-9a-f]{12}$ ]] || not_run "set-id-unavailable"
emit "candidate set id" "$set_id"
disk_before="$(free_disk_mb)"
emit "free disk mb" "$disk_before"
# A protected image can never be a candidate by construction; the check below makes a bug in that loop loud.
while IFS= read -r id; do
  [[ -n "$id" ]] || continue
  grep -Fxq -- "$id" "$PROT" && not_run "protected-overlap"
done < "$CAND"

if [[ "$MODE" == plan ]]; then
  finish "PLAN-PASS"
  exit 0
fi

# ---- 4. apply: only what the plan listed, one image at a time ---------------------------------
emit "approved count" "$APPROVED_COUNT"
(( cand_count == 10#$APPROVED_COUNT )) || not_run "count-mismatch"
[[ "$set_id" == "$APPROVED_SET" ]] || not_run "set-mismatch"
removed=0
while IFS= read -r id; do
  [[ -n "$id" ]] || continue
  if grep -Fxq -- "$id" "$PROT"; then fail "protected-in-candidates"; fi
  info="$(dk image inspect --format '{{len .RepoTags}}|{{len .RepoDigests}}' "$id")" || fail "candidate-changed"
  [[ "$info" =~ $TAGS_DIGS_RE ]] || fail "candidate-changed"
  (( BASH_REMATCH[1] <= 1 && BASH_REMATCH[2] <= 1 )) || fail "candidate-changed"
  assert_no_deploy fail
  dk image rm "$id" >/dev/null || fail "remove-failed"
  removed=$((removed + 1))
done < "$CAND"
emit "old images removed" "$removed"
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
finish "APPLY-PASS"
exit 0

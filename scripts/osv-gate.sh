#!/usr/bin/env bash
# OSV severity gate (BRA-116). Usage: scripts/osv-gate.sh <title> <report-prefix> <osv-scanner scan args...>
# Runs osv-scanner, prints the table, appends it to the job summary, and decides the exit code:
#   scan did not complete (exit other than 0/1)  -> fail with that code
#   findings, OSV_BLOCKING != "true"             -> pass (report only)
#   findings with CVSS >= OSV_FAIL_CVSS (7.0 = High/Critical), OSV_BLOCKING == "true" -> exit 1
#   only Medium/Low findings                     -> pass (still listed in the report)
set -euo pipefail
title="$1"; prefix="$2"; shift 2
threshold="${OSV_FAIL_CVSS:-7.0}"
set +e
osv-scanner scan source "$@" --format table | tee "${prefix}-report.txt"
status=${PIPESTATUS[0]}
osv-scanner scan source "$@" --format json --output-file "${prefix}.json" >/dev/null 2>&1
set -e
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  { echo "### ${title}"; echo '```'; cat "${prefix}-report.txt"; echo '```'; } >> "$GITHUB_STEP_SUMMARY"
fi
if [ "$status" -eq 0 ]; then exit 0; fi
# Any code other than 0 (clean) or 1 (findings) means the scan did not complete.
if [ "$status" -ne 1 ]; then exit "$status"; fi
if [ "${OSV_BLOCKING:-}" != "true" ]; then exit 0; fi
if [ ! -s "${prefix}.json" ]; then echo "osv-gate: no JSON result, cannot grade findings" >&2; exit 1; fi
# Exactly one JSON document is required (a concatenated or empty file is refused).
doc=$(jq -s 'if length == 1 then .[0] else error("expected exactly one JSON document, got \(length)") end' "${prefix}.json") \
  || { echo "osv-gate: ${prefix}.json is not a single valid JSON document" >&2; exit 1; }
# Fail closed: a finding blocks unless it is grouped, scored with a finite number AND below the threshold. Blocking = CVSS >= threshold,
# OR no usable finite number in max_severity ("", "Unknown", NaN, missing), OR advisory severity HIGH/CRITICAL (database_specific.severity),
# OR a malware advisory (MAL-*), OR a vulnerability id that no group lists ("ungrouped", also when the package has no groups at all).
graded=$(echo "$doc" | jq --argjson t "$threshold" '
  def sev($v): ([$v[] | (.database_specific.severity // "") | tostring | ascii_upcase] | any(. == "HIGH" or . == "CRITICAL"));
  def mal($ids): ($ids | any(tostring | startswith("MAL-")));
  [ .results[]? | .packages[]? | .package as $p | (.vulnerabilities // []) as $vs
    | ( ( .groups[]? | . as $g
          | ([$vs[] | select(.id as $i | ($g.ids // []) | index($i))]) as $mine
          | ((try ($g.max_severity | tonumber) catch null) | if type == "number" and ((isnan or isinfinite) | not) then . else null end) as $score
          | { package: $p.name, version: $p.version, ids: ($g.ids // []), cvss: ($g.max_severity // "n/a"),
              why: ( [ (if $score == null then "unscored" else empty end),
                       (if $score != null and $score >= $t then "cvss" else empty end),
                       (if sev($mine) then "advisory-severity" else empty end),
                       (if mal(($g.ids // []) + ($g.aliases // [])) then "malware" else empty end) ] ) } ),
        ( ([$vs[].id] - [.groups[]?.ids[]?]) as $loose
          | select($loose | length > 0)
          | ([$vs[] | select(.id as $i | $loose | index($i))]) as $mine
          | { package: $p.name, version: $p.version, ids: $loose, cvss: "ungrouped",
              why: ( ["ungrouped"] + (if sev($mine) then ["advisory-severity"] else [] end)
                     + (if mal($loose + [$mine[].aliases[]?]) then ["malware"] else [] end) ) } ) ) ]') \
  || { echo "osv-gate: cannot grade ${prefix}.json" >&2; exit 1; }
total=$(echo "$graded" | jq 'length') || total=""
if ! [[ "$total" =~ ^[0-9]+$ ]]; then echo "osv-gate: finding count is not a number ('${total}'); failing closed" >&2; exit 1; fi
if [ "$total" -eq 0 ]; then
  echo "osv-gate: osv-scanner exited 1 (findings) but no finding could be parsed; failing closed (schema change?)" >&2
  exit 1
fi
blocking=$(echo "$graded" | jq '[.[] | select(.why | length > 0)]')
count=$(echo "$blocking" | jq 'length') || count=""
if ! [[ "$count" =~ ^[0-9]+$ ]]; then echo "osv-gate: blocking count is not a number ('${count}'); failing closed" >&2; exit 1; fi
if [ "$count" -gt 0 ]; then
  echo "osv-gate: ${count} blocking finding(s) (High/Critical, unscored, ungrouped or malware) of ${total}:" >&2
  echo "$blocking" | jq -r '.[] | "  \(.package)@\(.version) \(.ids | join(",")) CVSS \(.cvss) [\(.why | join(","))]"' >&2
  exit 1
fi
echo "osv-gate: no blocking findings (CVSS < ${threshold}, scored, no malware); Medium/Low are reported only."
exit 0

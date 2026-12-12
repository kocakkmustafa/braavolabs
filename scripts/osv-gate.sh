#!/usr/bin/env bash
# OSV severity gate (BRA-116). Usage: scripts/osv-gate.sh <title> <report-prefix> <osv-scanner scan args...>
# Runs osv-scanner, prints the table, appends it to the job summary, and decides the exit code:
#   scan did not complete (exit other than 0/1)  -> fail with that code
#   findings, OSV_BLOCKING != "true"             -> pass (report only)
#   findings with CVSS >= OSV_FAIL_CVSS (7.0 = High/Critical), OSV_BLOCKING == "true" -> exit 1
#   only Medium/Low findings                     -> pass (still listed in the report)
set -u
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
# Fail closed: a finding blocks unless it is scored AND scored below the threshold. Blocking = CVSS >= threshold, OR no usable
# number in max_severity, OR advisory severity HIGH/CRITICAL (database_specific.severity), OR a malware advisory (MAL-*).
graded=$(jq --argjson t "$threshold" '
  [ .results[]? | .packages[]? | .package as $p | (.vulnerabilities // []) as $vs
    | .groups[]? | . as $g
    | ([$vs[] | select(.id as $i | ($g.ids // []) | index($i))]) as $mine
    | (try ($g.max_severity | tonumber) catch null) as $score
    | { package: $p.name, version: $p.version, ids: ($g.ids // []), cvss: ($g.max_severity // "n/a"),
        why: ( [ (if $score == null then "unscored" else empty end),
                 (if $score != null and $score >= $t then "cvss" else empty end),
                 (if ([$mine[] | (.database_specific.severity // "") | ascii_upcase] | any(. == "HIGH" or . == "CRITICAL")) then "advisory-severity" else empty end),
                 (if ((($g.ids // []) + ($g.aliases // [])) | any(startswith("MAL-"))) then "malware" else empty end) ] ) } ]' "${prefix}.json") \
  || { echo "osv-gate: cannot parse ${prefix}.json" >&2; exit 1; }
total=$(echo "$graded" | jq 'length')
if [ "$total" -eq 0 ]; then
  echo "osv-gate: osv-scanner exited 1 (findings) but no finding group could be parsed; failing closed (schema change?)" >&2
  exit 1
fi
blocking=$(echo "$graded" | jq '[.[] | select(.why | length > 0)]')
count=$(echo "$blocking" | jq 'length')
if [ "$count" -gt 0 ]; then
  echo "osv-gate: ${count} blocking finding(s) (High/Critical, unscored or malware) of ${total}:" >&2
  echo "$blocking" | jq -r '.[] | "  \(.package)@\(.version) \(.ids | join(",")) CVSS \(.cvss) [\(.why | join(","))]"' >&2
  exit 1
fi
echo "osv-gate: no blocking findings (CVSS < ${threshold}, scored, no malware); Medium/Low are reported only."
exit 0

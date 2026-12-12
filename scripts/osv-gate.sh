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
blocking=$(jq --argjson t "$threshold" '[.results[].packages[]? | .package as $p | .groups[]? | select((.max_severity | tonumber? // 0) >= $t) | {package: $p.name, version: $p.version, ids: .ids, cvss: .max_severity}]' "${prefix}.json")
count=$(echo "$blocking" | jq 'length')
if [ "$count" -gt 0 ]; then
  echo "osv-gate: ${count} High/Critical finding(s) (CVSS >= ${threshold}) block this build:" >&2
  echo "$blocking" | jq -r '.[] | "  \(.package)@\(.version) \(.ids | join(",")) CVSS \(.cvss)"' >&2
  exit 1
fi
echo "osv-gate: no High/Critical findings (CVSS >= ${threshold}); Medium/Low are reported only."
exit 0

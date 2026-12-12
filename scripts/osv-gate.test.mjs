// BRA-116: scripts/osv-gate.sh grades osv-scanner findings. A fake `osv-scanner` on PATH replays JSON fixtures, so the
// gate's exit code is checked for scored, unscored, advisory-severity and malware findings without network access.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const GATE = join(ROOT, "scripts/osv-gate.sh");

const FAKE = `#!/usr/bin/env bash
out=""; prev=""
for a in "$@"; do if [ "$prev" = "--output-file" ]; then out="$a"; fi; prev="$a"; done
if [ -n "$out" ]; then cp "$FIXTURE" "$out"; else echo "fake table"; fi
exit "\${FAKE_STATUS:-1}"
`;

const pkg = (group, vuln) => ({ results: [{ packages: [{ package: { name: "pkg", version: "1.0.0" }, groups: [group], vulnerabilities: [vuln] }] }] });

function run(report, status = 1, blocking = "true") {
  const dir = mkdtempSync(join(tmpdir(), "osv-gate-"));
  writeFileSync(join(dir, "osv-scanner"), FAKE);
  chmodSync(join(dir, "osv-scanner"), 0o755);
  writeFileSync(join(dir, "fixture.json"), typeof report === "string" ? report : JSON.stringify(report));
  const r = spawnSync("bash", [GATE, "t", join(dir, "rep"), "--lockfile", "x"], {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, FIXTURE: join(dir, "fixture.json"), FAKE_STATUS: String(status), OSV_BLOCKING: blocking, GITHUB_STEP_SUMMARY: "" },
    encoding: "utf8",
  });
  return r;
}

test("medium finding (CVSS 5.3) does not block", () => {
  const r = run(pkg({ ids: ["GHSA-a"], aliases: [], max_severity: "5.3" }, { id: "GHSA-a", database_specific: { severity: "MODERATE" } }));
  assert.equal(r.status, 0, r.stderr);
});

test("high CVSS blocks", () => {
  const r = run(pkg({ ids: ["GHSA-b"], aliases: [], max_severity: "8.1" }, { id: "GHSA-b", database_specific: { severity: "HIGH" } }));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /cvss/);
});

test("unscored HIGH advisory (empty max_severity) blocks", () => {
  const r = run(pkg({ ids: ["GHSA-c"], aliases: [], max_severity: "" }, { id: "GHSA-c", database_specific: { severity: "HIGH" } }));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /unscored/);
});

test("missing max_severity blocks (fail closed)", () => {
  const r = run(pkg({ ids: ["GHSA-d"], aliases: [] }, { id: "GHSA-d" }));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /unscored/);
});

test("scored low CVSS but advisory says CRITICAL blocks", () => {
  const r = run(pkg({ ids: ["GHSA-e"], aliases: [], max_severity: "3.0" }, { id: "GHSA-e", database_specific: { severity: "CRITICAL" } }));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /advisory-severity/);
});

test("MAL- malware advisory blocks even with a low score", () => {
  const r = run(pkg({ ids: ["MAL-2026-1"], aliases: [], max_severity: "1.0" }, { id: "MAL-2026-1" }));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /malware/);
});

test("exit 1 with no parsable group fails closed", () => {
  const r = run({ results: [] });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /failing closed/);
});

test("scan that did not complete (exit 127) fails with that code", () => {
  assert.equal(run({ results: [] }, 127).status, 127);
});

test("OSV_BLOCKING=false keeps findings report-only", () => {
  const r = run(pkg({ ids: ["GHSA-b"], aliases: [], max_severity: "9.9" }, { id: "GHSA-b" }), 1, "false");
  assert.equal(r.status, 0);
});

const mixed = (a, b) => ({ results: [{ packages: [a, b] }] });
const lowPkg = { package: { name: "b", version: "1" }, groups: [{ ids: ["GHSA-low"], aliases: [], max_severity: "4.0" }], vulnerabilities: [{ id: "GHSA-low", database_specific: { severity: "LOW" } }] };

test("package A has a HIGH finding and no groups field, package B one 4.0 group: blocks (ungrouped)", () => {
  const a = { package: { name: "a", version: "1" }, vulnerabilities: [{ id: "GHSA-hi", database_specific: { severity: "HIGH" } }] };
  const r = run(mixed(a, lowPkg));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /ungrouped/);
  assert.match(r.stderr, /advisory-severity/);
});

test("a vulnerability id that no group lists blocks even when other groups are low", () => {
  const a = { package: { name: "a", version: "1" }, groups: [{ ids: ["GHSA-1"], aliases: [], max_severity: "2.0" }], vulnerabilities: [{ id: "GHSA-1" }, { id: "GHSA-orphan" }] };
  const r = run(mixed(a, lowPkg));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /GHSA-orphan/);
});

test("ungrouped MAL- record is flagged as malware", () => {
  const a = { package: { name: "a", version: "1" }, vulnerabilities: [{ id: "MAL-2026-9" }] };
  const r = run(mixed(a, lowPkg));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /malware/);
});

test("malformed JSON fails closed", () => {
  assert.equal(run("{ not json").status, 1);
});

test("empty report file fails closed", () => {
  assert.equal(run("").status, 1);
});

test("max_severity 'Unknown' is unscored and blocks", () => {
  const r = run(pkg({ ids: ["GHSA-u"], aliases: [], max_severity: "Unknown" }, { id: "GHSA-u" }));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /unscored/);
});

test("max_severity 'NaN' is unscored and blocks", () => {
  const r = run(pkg({ ids: ["GHSA-n"], aliases: [], max_severity: "NaN" }, { id: "GHSA-n" }));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /unscored/);
});

test("two concatenated JSON documents fail closed", () => {
  const doc = JSON.stringify(pkg({ ids: ["GHSA-a"], aliases: [], max_severity: "1.0" }, { id: "GHSA-a" }));
  const r = run(`${doc}\n${doc}`);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /single valid JSON document/);
});

test("fully grouped, scored, low findings in two packages pass", () => {
  const a = { package: { name: "a", version: "1" }, groups: [{ ids: ["GHSA-1"], aliases: [], max_severity: "2.0" }], vulnerabilities: [{ id: "GHSA-1", database_specific: { severity: "LOW" } }] };
  assert.equal(run(mixed(a, lowPkg)).status, 0);
});

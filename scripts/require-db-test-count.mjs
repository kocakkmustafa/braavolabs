#!/usr/bin/env node
// YENI-4: the DB-backed vitest group must actually execute. vitest exits 0 when every file skips, so this reads the JSON
// report of the `test:db` run and fails when no DB test passed, when any test failed, or when a `*.db.test.ts` file ran
// zero tests without being listed in DB_TEST_ALLOW_SKIPPED_FILES (comma-separated basenames, e.g. the app-role file in
// the step that has no restricted runtime role). A missing or unparsable report file is also a failure (exit 1).
// Usage: node scripts/require-db-test-count.mjs <vitest-report.json>
import { readFileSync, realpathSync } from "node:fs";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";

export function evaluate(report, allowSkippedFiles = []) {
  const files = (report.testResults ?? []).filter((f) => /\.db\.test\.ts$/.test(f.name));
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  const emptyFiles = [];
  for (const f of files) {
    const rows = f.assertionResults ?? [];
    const p = rows.filter((r) => r.status === "passed").length;
    passed += p;
    failed += rows.filter((r) => r.status === "failed").length;
    skipped += rows.filter((r) => r.status === "pending" || r.status === "skipped" || r.status === "todo").length;
    if (p === 0 && !allowSkippedFiles.includes(basename(f.name))) emptyFiles.push(basename(f.name));
  }
  const problems = [];
  if (files.length === 0) problems.push("no *.db.test.ts file was reported");
  if (passed === 0) problems.push("0 DB tests passed (the DB group skipped silently?)");
  if (failed > 0) problems.push(`${failed} DB test(s) failed`);
  if (emptyFiles.length) problems.push(`files with no passing test: ${emptyFiles.join(", ")}`);
  return { files: files.length, passed, failed, skipped, problems };
}

// Symlink-safe "is this the entry script" check; when it cannot be decided the CLI does NOT silently succeed: it is simply not run
// here, and the CLI tests in require-db-test-count.test.mjs (which spawn this file) fail.
function isMain() {
  try {
    return pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isMain()) {
  const path = process.argv[2];
  if (!path) {
    console.error("usage: require-db-test-count.mjs <vitest-report.json>");
    process.exit(2);
  }
  let report;
  try {
    report = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    console.error(`::error::cannot read a vitest JSON report at ${path}: ${e.message}`);
    process.exit(1);
  }
  const allow = (process.env.DB_TEST_ALLOW_SKIPPED_FILES ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const r = evaluate(report, allow);
  console.log(`DB tests: files=${r.files} passed=${r.passed} skipped=${r.skipped} failed=${r.failed}`);
  if (r.problems.length) {
    for (const p of r.problems) console.error(`::error::${p}`);
    process.exit(1);
  }
}

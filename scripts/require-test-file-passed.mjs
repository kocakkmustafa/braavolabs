#!/usr/bin/env node
// BRA-543: some vitest files skip themselves (describe.skip / skipIf) when an env var is missing, and vitest exits 0 when
// they do. The F02 real-PostgreSQL file and the real-Redis worker file are such files. This reads the JSON report of the
// run that is supposed to execute them and fails (exit 1) when a named file is absent from the report, passed fewer tests
// than required, skipped any test, or failed any test. Messages carry test names (never data).
// Usage: node scripts/require-test-file-passed.mjs <vitest-report.json> <file-basename>:<min-passed> [...]
import { readFileSync, realpathSync } from "node:fs";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";

export function evaluate(report, requirements) {
  const problems = [];
  const summary = [];
  for (const { file, min } of requirements) {
    const hit = (report.testResults ?? []).filter((f) => basename(f.name ?? "") === file);
    if (hit.length === 0) {
      problems.push(`${file}: not in the report (file not collected)`);
      summary.push(`${file}: absent`);
      continue;
    }
    const rows = hit.flatMap((f) => f.assertionResults ?? []);
    const by = (...s) => rows.filter((r) => s.includes(r.status));
    const passed = by("passed").length;
    const failed = by("failed");
    const skipped = by("pending", "skipped", "todo");
    summary.push(`${file}: passed=${passed} skipped=${skipped.length} failed=${failed.length} (need >= ${min})`);
    const names = (list) => list.map((r) => r.fullName ?? r.title ?? "?").join("; ");
    if (passed < min) problems.push(`${file}: ${passed} passed, at least ${min} required`);
    if (skipped.length) problems.push(`${file}: ${skipped.length} skipped test(s): ${names(skipped)}`);
    if (failed.length) problems.push(`${file}: ${failed.length} failed test(s): ${names(failed)}`);
  }
  return { summary, problems };
}

export function parseRequirements(args) {
  return args.map((a) => {
    const i = a.lastIndexOf(":");
    const min = Number(a.slice(i + 1));
    if (i <= 0 || !Number.isInteger(min) || min < 1) throw new Error(`bad requirement "${a}", expected <file-basename>:<min-passed>`);
    return { file: a.slice(0, i), min };
  });
}

function isMain() {
  try {
    return pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isMain()) {
  const [path, ...specs] = process.argv.slice(2);
  if (!path || specs.length === 0) {
    console.error("usage: require-test-file-passed.mjs <vitest-report.json> <file-basename>:<min-passed> [...]");
    process.exit(2);
  }
  let requirements;
  try {
    requirements = parseRequirements(specs);
  } catch (e) {
    console.error(`::error::${e.message}`);
    process.exit(2);
  }
  let report;
  try {
    report = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    console.error(`::error::cannot read a vitest JSON report at ${path}: ${e.message}`);
    process.exit(1);
  }
  const r = evaluate(report, requirements);
  for (const s of r.summary) console.log(s);
  if (r.problems.length) {
    for (const p of r.problems) console.error(`::error::${p}`);
    process.exit(1);
  }
}

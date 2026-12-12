import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { evaluate } from "./require-db-test-count.mjs";

const CLI = resolve(dirname(fileURLToPath(import.meta.url)), "require-db-test-count.mjs");
const cli = (arg, bin = CLI) => spawnSync(process.execPath, [bin, arg], { encoding: "utf8" });
const tmp = (text) => {
  const p = join(mkdtempSync(join(tmpdir(), "dbcount-")), "r.json");
  writeFileSync(p, text);
  return p;
};

const file = (name, statuses) => ({ name: `/x/src/__tests__/db/${name}`, assertionResults: statuses.map((status) => ({ status })) });

test("passes when DB tests ran", () => {
  const r = evaluate({ testResults: [file("a.db.test.ts", ["passed", "passed", "pending"]), file("b.db.test.ts", ["passed"])] });
  assert.deepEqual([r.files, r.passed, r.skipped, r.failed, r.problems.length], [2, 3, 1, 0, 0]);
});

test("fails when everything skipped", () => {
  const r = evaluate({ testResults: [file("a.db.test.ts", ["pending", "pending"])] });
  assert.ok(r.problems.some((p) => p.includes("0 DB tests passed")));
});

test("fails when the report has no DB file", () => {
  assert.ok(evaluate({ testResults: [{ name: "/x/other.test.ts", assertionResults: [{ status: "passed" }] }] }).problems.length > 0);
});

test("fails on a failed test", () => {
  assert.ok(evaluate({ testResults: [file("a.db.test.ts", ["passed", "failed"])] }).problems.some((p) => p.includes("failed")));
});

test("a file with no passing test is an error unless allow-listed", () => {
  const rep = { testResults: [file("a.db.test.ts", ["passed"]), file("app-role.db.test.ts", ["pending"])] };
  assert.ok(evaluate(rep).problems.some((p) => p.includes("app-role.db.test.ts")));
  assert.equal(evaluate(rep, ["app-role.db.test.ts"]).problems.length, 0);
});

test("CLI: missing report file exits 1 (not a silent 0)", () => {
  assert.equal(cli(join(tmpdir(), "no-such-vitest-report.json")).status, 1);
});

test("CLI: malformed JSON exits 1", () => {
  assert.equal(cli(tmp("{ nope")).status, 1);
});

test("CLI: passing DB tests exit 0 and print the count", () => {
  const r = cli(tmp(JSON.stringify({ testResults: [file("a.db.test.ts", ["passed", "passed"])] })));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /DB tests: files=1 passed=2/);
});

test("CLI: all-skipped report exits 1", () => {
  assert.equal(cli(tmp(JSON.stringify({ testResults: [file("a.db.test.ts", ["pending"])] }))).status, 1);
});

test("CLI: started through a symlink it still runs the check (missing file -> 1)", () => {
  const link = join(mkdtempSync(join(tmpdir(), "dbcount-link-")), "link.mjs");
  symlinkSync(CLI, link);
  assert.equal(cli(join(tmpdir(), "no-such-vitest-report.json"), link).status, 1);
});

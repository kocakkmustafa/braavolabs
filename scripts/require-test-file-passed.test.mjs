import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { evaluate, parseRequirements } from "./require-test-file-passed.mjs";

const CLI = resolve(dirname(fileURLToPath(import.meta.url)), "require-test-file-passed.mjs");
const file = (name, rows) => ({ name: `/x/src/${name}`, assertionResults: rows.map(([status, title]) => ({ status, title, fullName: title })) });
const req = [{ file: "a.test.ts", min: 2 }];

test("passes when the file ran enough tests", () => {
  const r = evaluate({ testResults: [file("a.test.ts", [["passed", "one"], ["passed", "two"]])] }, req);
  assert.equal(r.problems.length, 0);
});

test("fails when the file is missing from the report", () => {
  assert.ok(evaluate({ testResults: [file("b.test.ts", [["passed", "x"]])] }, req).problems[0].includes("not in the report"));
});

test("fails when the file skipped silently and names the skipped tests", () => {
  const r = evaluate({ testResults: [file("a.test.ts", [["pending", "needs redis"], ["pending", "needs pg"]])] }, req);
  assert.ok(r.problems.some((p) => p.includes("0 passed")));
  assert.ok(r.problems.some((p) => p.includes("needs redis") && p.includes("needs pg")));
});

test("fails when one test skipped even if the minimum passed", () => {
  const r = evaluate({ testResults: [file("a.test.ts", [["passed", "1"], ["passed", "2"], ["skipped", "left out"]])] }, req);
  assert.ok(r.problems.some((p) => p.includes("left out")));
});

test("fails on a failed test and names it", () => {
  const r = evaluate({ testResults: [file("a.test.ts", [["passed", "1"], ["passed", "2"], ["failed", "broke"]])] }, req);
  assert.ok(r.problems.some((p) => p.includes("broke")));
});

test("requirement parsing", () => {
  assert.deepEqual(parseRequirements(["a.test.ts:3"]), [{ file: "a.test.ts", min: 3 }]);
  assert.throws(() => parseRequirements(["a.test.ts"]));
  assert.throws(() => parseRequirements(["a.test.ts:0"]));
});

test("CLI exits 0 on success, 1 on skip, 1 on unreadable report, 2 on usage", () => {
  const dir = mkdtempSync(join(tmpdir(), "tfp-"));
  const ok = join(dir, "ok.json");
  const bad = join(dir, "bad.json");
  writeFileSync(ok, JSON.stringify({ testResults: [file("a.test.ts", [["passed", "1"], ["passed", "2"]])] }));
  writeFileSync(bad, JSON.stringify({ testResults: [file("a.test.ts", [["pending", "1"], ["pending", "2"]])] }));
  const run = (...a) => spawnSync(process.execPath, [CLI, ...a], { encoding: "utf8" });
  assert.equal(run(ok, "a.test.ts:2").status, 0);
  assert.equal(run(bad, "a.test.ts:2").status, 1);
  assert.equal(run(join(dir, "none.json"), "a.test.ts:2").status, 1);
  assert.equal(run(ok).status, 2);
});

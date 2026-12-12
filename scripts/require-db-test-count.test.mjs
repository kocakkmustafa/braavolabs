import assert from "node:assert/strict";
import test from "node:test";
import { evaluate } from "./require-db-test-count.mjs";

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

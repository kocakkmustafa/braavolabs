import assert from "node:assert/strict";
import test from "node:test";
import { evaluate, parseSummary } from "./lint-warn.mjs";

const sum = (o) => ({ changed: 0, unchanged: 10, errors: 0, warnings: 0, infos: 0, ...o });
const out = (o) => JSON.stringify({ summary: sum(o), diagnostics: [] });

test("findings present: still exit-0 material (no problems)", () => {
  const r = evaluate(parseSummary(out({ errors: 496, warnings: 4393 })), parseSummary(out({ errors: 941 })));
  assert.deepEqual(r.problems, []);
  assert.match(r.lines[0], /errors=496 warnings=4393/);
  assert.match(r.lines[0], /files=10/);
});

test("0 files scanned is a problem", () => {
  const r = evaluate(parseSummary(out({ unchanged: 0 })), parseSummary(out({})));
  assert.ok(r.problems.some((p) => p.includes("0 files scanned")));
});

test("garbage output has no summary and is a problem", () => {
  assert.equal(parseSummary("not json at all"), null);
  assert.equal(parseSummary(""), null);
  assert.equal(parseSummary(JSON.stringify({ nope: 1 })), null);
  assert.ok(evaluate(null, parseSummary(out({}))).problems.some((p) => p.includes("no JSON summary")));
});

test("noise before a JSON line is tolerated (first/last line fallback)", () => {
  assert.ok(parseSummary(`${out({ errors: 3 })}\nextra line`));
  assert.ok(parseSummary(`some banner\n${out({ errors: 3 })}`));
});

test("thresholds, when set, turn findings red", () => {
  const l = parseSummary(out({ errors: 5 }));
  const f = parseSummary(out({ errors: 7 }));
  assert.ok(evaluate(l, f, { LINT_MAX_ERRORS: "4" }).problems.length === 1);
  assert.ok(evaluate(l, f, { FORMAT_MAX_FILES: "6" }).problems.length === 1);
  assert.deepEqual(evaluate(l, f, { LINT_MAX_ERRORS: "5", FORMAT_MAX_FILES: "7" }).problems, []);
});

test("0 files scanned on the format side is a problem", () => {
  const r = evaluate(parseSummary(out({})), parseSummary(out({ unchanged: 0 })));
  assert.ok(r.problems.length > 0);
  assert.ok(r.problems.some((p) => p.includes("biome format") && p.includes("0 files scanned")));
});

test("null format summary is a problem", () => {
  const r = evaluate(parseSummary(out({})), null);
  assert.ok(r.problems.length > 0);
  assert.ok(r.problems.some((p) => p.includes("biome format") && p.includes("no JSON summary")));
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { estimate, template } from "./operating-costs.mjs";

function zeroCost() {
  const input = template();
  for (const key of Object.keys(input.fixedUsd)) input.fixedUsd[key] = "0";
  for (const key of Object.keys(input.meters)) {
    input.meters[key] = { units: 0, included: 0, block: 1, blockUsd: "0" };
  }
  return input;
}

test("fixed infrastructure charges count once across 1,000 active users", () => {
  const data = zeroCost();
  data.fixedUsd.hosting = "30.10";
  data.fixedUsd.other = "0.20";
  data.meters.mail = { units: 1501, included: 500, block: 1000, blockUsd: "0.15" };
  const report = estimate(data);
  assert.equal(report.monthlyUsd, "30.60");
  assert.equal(report.perUserUsd, "0.0306");
  assert.equal(report.meters.mail.blocks, "2");
});

test("the allowance is consumed before whole block rounding", () => {
  const data = zeroCost();
  for (const [units, blocks] of [[0, 0], [10, 0], [11, 1], [15, 1], [16, 2]]) {
    data.meters.egress = { units, included: 10, block: 5, blockUsd: "1.00" };
    assert.equal(estimate(data).meters.egress.blocks, String(blocks));
  }
});

test("microdollars survive division, even when multiplication exceeds safe integers", () => {
  const data = zeroCost();
  data.fixedUsd.hosting = "0.000001";
  assert.equal(estimate(data).perUserUsd, "0.000000001");
  data.meters.mail = { units: Number.MAX_SAFE_INTEGER, included: 0, block: 1, blockUsd: "2.00" };
  assert.equal(estimate(data).monthlyUsd, "18014398509481982.000001");
});

test("unknown costs keep the total and unit cost unknown, including a partially filled meter", () => {
  const data = zeroCost();
  assert.equal(estimate(data).monthlyUsd, "0.00");
  data.fixedUsd.hosting = "6.40";
  data.fixedUsd.other = null;
  data.meters.mail.blockUsd = null;
  const report = estimate(data);
  assert.equal(report.knownUsd, "6.40");
  assert.equal(report.monthlyUsd, null);
  assert.equal(report.perUserUsd, null);
  assert.deepEqual(report.missing.sort(), ["fixedUsd.other", "meters.mail.blockUsd"]);
});

test("rejects missing keys, unrecognised charges, ambiguous amounts and unsafe counts", () => {
  for (const change of [
    x => delete x.fixedUsd.hosting, x => x.currency = "EUR", x => x.meters.mail.discount = 2,
    x => x.meters.mail.block = 0, x => x.meters.egress.units = 1.25,
    x => x.meters.mail.included = -1, x => x.meters.mail.units = Number.MAX_SAFE_INTEGER + 1,
    ...[0, "-5", "+5", "1e3", "0.0000001", "0,10", "", " 0", false].map(v => x => x.fixedUsd.other = v),
  ]) {
    const data = zeroCost();
    change(data);
    assert.throws(() => estimate(data));
  }
});

const cli = (args, input) => spawnSync(process.execPath, [
  fileURLToPath(new URL("./operating-costs.mjs", import.meta.url)), ...args,
], { input, encoding: "utf8" });

test("blank template cannot silently yield a free forecast and malformed input is never echoed", () => {
  const blank = cli(["--template"]);
  assert.equal(blank.status, 0);
  assert.deepEqual(JSON.parse(blank.stdout), template());
  const partial = cli([], blank.stdout);
  assert.equal(partial.status, 2);
  assert.match(partial.stdout, /Monthly total.*unknown/);
  const invalid = cli([], '{"private":"private-test-value"');
  assert.equal(invalid.status, 1);
  assert.doesNotMatch(invalid.stdout + invalid.stderr, /private-test-value/);
});

test("the documented synthetic scenario and its one-block sensitivity are reproducible", () => {
  const sample = readFileSync(new URL("../docs/perf/operating-costs.example.json", import.meta.url), "utf8");
  const result = cli([], sample);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Monthly total \| \| 49\.00 \|/);
  assert.match(result.stdout, /Per active user \| \| 0\.049 \|/);
  const input = JSON.parse(sample);
  input.meters.mail.units = 4000;
  assert.equal(estimate(input).monthlyUsd, "48.50");
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { conversionFunnel } from "./conversion-funnel.mjs";

const day = (n) => `2026-01-${String(n).padStart(2, "0")}T00:00:00.000Z`;
const run = (n, status = "COMPLETED") => ({ status, completedAt: day(n) });
const charge = (n, changes = {}) => ({
  kind: "settled_charge", at: day(n), storeEnvironment: "production", amountMinor: 100, ...changes,
});
const tenant = (ordinal, runs = [], payments = [], registeredAt = day(2)) =>
  ({ ordinal, registeredAt, runs, payments });
const cohort = (...tenants) => ({
  registeredFrom: day(2), registeredBefore: day(6), observedBefore: day(10), tenants,
});

test("one tenant per stage, first success by completion time, nested denominators", () => {
  const report = conversionFunnel(cohort(
    tenant(1, [run(7), run(3), run(3)], [charge(9), charge(4), charge(4)]),
    tenant(2, [run(3)]),
    tenant(3, [run(3, "FAILED"), run(4, "CANCELLED")], [charge(5)]),
  ));
  assert.deepEqual(report, {
    unit: "tenant", registered: 3, activated: 2, paidAfterActivation: 1,
    activatedPerRegistered: 2 / 3, paidPerActivated: 1 / 2, paidPerRegistered: 1 / 3,
  });
});

test("half-open registration cohort, later observation cut-off applies to both stages", () => {
  const report = conversionFunnel(cohort(
    tenant(1, [run(3)], [charge(4)], day(1)),
    tenant(2, [run(7)], [charge(8)], day(6)),
    tenant(3, [run(10)], [charge(11)]),
    tenant(4, [run(6)], [charge(10)]),
    tenant(5, [run(7)], [charge(9)], day(5)),
  ));
  assert.equal(report.registered, 3);
  assert.equal(report.activated, 2);
  assert.equal(report.paidAfterActivation, 1);
});

test("a later renewal cannot repair an earlier or simultaneous first payment", () => {
  const report = conversionFunnel(cohort(
    tenant(1, [run(4)], [charge(7), charge(3)]),
    tenant(2, [run(4)], [charge(4), charge(5)]),
  ));
  assert.equal(report.activated, 2);
  assert.equal(report.paidAfterActivation, 0);
  assert.equal(report.paidPerActivated, 0);
});

test("only a positive production settlement qualifies, including after a free trial", () => {
  const excluded = [
    ...["sandbox", "test", "other", null].map((storeEnvironment) => charge(4, { storeEnvironment })),
    charge(4, { kind: "grant" }), charge(4, { amountMinor: 0 }),
  ];
  for (const entry of excluded) {
    assert.equal(conversionFunnel(cohort(tenant(1, [run(3)], [entry]))).paidAfterActivation, 0);
    assert.equal(conversionFunnel(cohort(tenant(1, [run(5)], [entry, charge(6)]))).paidAfterActivation, 1);
  }
});

test("incomplete payment history makes the whole cohort's paid result unknown", () => {
  const report = conversionFunnel(cohort(tenant(1, [run(3)], [charge(4)]), tenant(2, [run(3)], null)));
  assert.equal(report.activatedPerRegistered, 1);
  assert.equal(report.paidAfterActivation, null);
  assert.equal(report.paidPerActivated, null);
  assert.equal(report.paidPerRegistered, null);
  assert.equal(conversionFunnel(cohort(tenant(1, [], null, day(1)), tenant(2))).paidAfterActivation, 0);
});

test("zero denominators are undefined, measured zero rates stay zero", () => {
  const empty = conversionFunnel(cohort());
  assert.equal(empty.activatedPerRegistered, null);
  assert.equal(empty.paidPerActivated, null);
  assert.equal(empty.paidPerRegistered, null);
  const none = conversionFunnel(cohort(tenant(1, [{ status: "RUNNING", completedAt: null }])));
  assert.equal(none.activatedPerRegistered, 0);
  assert.equal(none.paidPerActivated, null);
  assert.equal(none.paidPerRegistered, 0);
});

test("reject duplicate or invalid units, invalid windows, impossible dates and chronology", () => {
  for (const input of [
    cohort(tenant(1), tenant(1)), cohort(tenant("1")), cohort(tenant(0)), cohort(tenant(1.5)),
    { ...cohort(), registeredFrom: day(6) }, { ...cohort(), observedBefore: day(5) },
    cohort(tenant(1, [], [], "2026-02-30T00:00:00.000Z")),
    cohort(tenant(1, [run(1)])), cohort(tenant(1, [], [charge(1)])),
    cohort(tenant(1, [run(3, "SUCCESS")])), cohort(tenant(1, [{ status: "COMPLETED", completedAt: null }])),
    cohort(tenant(1, [], [charge(3, { storeEnvironment: "live" })])),
    cohort(tenant(1, [], [charge(3, { kind: "purchase" })])),
    ...[-1, 1.5, "100", Number.MAX_SAFE_INTEGER + 1].map((amountMinor) =>
      cohort(tenant(1, [], [charge(4, { amountMinor })]))),
  ]) assert.throws(() => conversionFunnel(input));
});

const cli = (input) => spawnSync(process.execPath, [fileURLToPath(new URL("./conversion-funnel.mjs", import.meta.url))],
  { input, encoding: "utf8" });

test("CLI prints aggregates alone and never echoes input on validation or parse errors", () => {
  const input = cohort(tenant(91827364, [run(3)], [charge(4)]));
  const ok = cli(JSON.stringify(input));
  assert.equal(ok.status, 0);
  assert.equal(ok.stderr, "");
  assert.deepEqual(JSON.parse(ok.stdout), conversionFunnel(input));
  assert.doesNotMatch(ok.stdout, /91827364|2026/);
  input.tenants[0].email = "PRIVATE";
  for (const bad of [JSON.stringify(input), "PRIVATE invalid JSON"]) {
    const result = cli(bad);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.doesNotMatch(result.stderr, /PRIVATE|91827364|2026/);
  }
});

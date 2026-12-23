import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REPORT_ACTION, REPORT_RESOURCE } from "../../../lib/usage-report-store";
import { budgetRefusal, goalBudgetRefusal, prefixRange, reportAuditSql } from "../goal-budget-check";

vi.mock("../../../lib/db", () => ({}));
vi.mock("../../../config/env", () => ({ env: {} }));

const auth = { tenantId: "tenant", userId: "owner" };
const now = new Date("2026-12-22T10:00:00.000Z");
const local = { agentId: "ag_1", provider: "OLLAMA", model: "llama3", route: "local", budgetUsd: null, spentUsd: 0, unpricedCalls: 0 };
const keyed = { ...local, agentId: "ag_2", provider: "GROQ", model: "m", route: "tenant-key" };
const good = { version: "budget-posture-v2", monthStart: "2026-12-01T00:00:00.000Z", companyId: "company", source: "a".repeat(32),
  company: { budgetUsd: null, spentUsd: 0, unpricedCalls: 0 }, participants: [local, keyed], reported: { calls: 0, costMicros: "0", unknownCostCalls: 0 } };
/** Any use of the database is a failure of the read. */
const down = new Proxy({}, { get() { throw new Error("database down"); } }) as never;

beforeEach(() => { vi.stubEnv("PROVIDER_SPEND_CAP", "true"); });
afterEach(() => { vi.unstubAllEnvs(); });

it.each(["", "false", "1", "TRUE"])("refuses with the spend ledger flag %j", async value => {
  vi.stubEnv("PROVIDER_SPEND_CAP", value);
  expect(await budgetRefusal(down, auth, good, now)).toBe("ledger-off");
});

it("refuses when the server cannot read its own figures", async () => {
  expect(await budgetRefusal(down, auth, good, now)).toBe("budget-unreadable");
});

it.each<[string, unknown]>([
  ["v1", { ...good, version: "budget-posture-v1" }], ["an extra field", { ...good, note: "x" }], ["no reports", { ...good, reported: undefined }],
  ["no participants", { ...good, participants: [] }], ["a short source", { ...good, source: "a" }], ["a wildcard source", { ...good, source: "%".repeat(32) }],
  ["negative spend", { ...good, company: { ...good.company, spentUsd: -1 } }], ["a negative cost", { ...good, reported: { ...good.reported, costMicros: "-1" } }],
  ["a number as cost", { ...good, reported: { ...good.reported, costMicros: 0 } }], ["a subscription", { ...good, participants: [{ ...keyed, route: "subscription" }] }],
  ["a custom provider", { ...good, participants: [{ ...keyed, provider: "CUSTOM" }] }], ["null", null], ["text", "x"],
])("refuses a posture with %s", async (_name, raw) => {
  expect(await budgetRefusal(down, auth, raw, now)).toBe("posture-invalid");
});

it.each(["2026-11-01T00:00:00.000Z", "2026-12-02T00:00:00.000Z", "2027-01-01T00:00:00.000Z"])("refuses the period %s", async monthStart => {
  expect(await budgetRefusal(down, auth, { ...good, monthStart }, now)).toBe("period");
});

it.each<[string, unknown[]]>([
  ["named twice", [local, { ...keyed, agentId: "ag_1" }]], ["a cloud provider called local", [{ ...keyed, route: "local" }]],
  ["a local provider called keyed", [{ ...local, route: "tenant-key" }]], ["an Ollama cloud model", [{ ...local, model: "gpt-oss:120b-cloud" }]],
  ["over its budget", [{ ...keyed, budgetUsd: 5, spentUsd: 5 }]], ["unpriced under a budget", [{ ...keyed, budgetUsd: 5, unpricedCalls: 1 }]],
])("refuses a participant %s", async (_name, participants) => {
  expect(await budgetRefusal(down, auth, { ...good, participants }, now)).toBe("participant");
});

it.each([{ budgetUsd: 1, spentUsd: 1, unpricedCalls: 0 }, { budgetUsd: 1, spentUsd: 0, unpricedCalls: 1 }, { budgetUsd: 0, spentUsd: 0, unpricedCalls: 0 }])(
  "refuses a company line that does not hold: %j", async company => {
    expect(await budgetRefusal(down, auth, { ...good, company }, now)).toBe("budget-used");
  });

describe("prefixRange", () => {
  it.each([
    [`${"a".repeat(32)}.`, `${"a".repeat(32)}/`], ["a%", "a&"], ["a_", "a`"], ["a\\", "a]"], ["é", "ê"], ["😀", "😁"],
    ["a\u007f", "a\u0080"], ["a\ud7ff", "a\ue000"], ["a\uffff", "a\u{10000}"], ["a\u{10FFFF}", "b"], ["é\u{10FFFF}\u{10FFFF}", "ê"],
  ])("ends %j before %j", (prefix, end) => {
    expect(prefixRange(prefix)).toEqual({ from: prefix, end });
    expect(Buffer.compare(Buffer.from(prefix), Buffer.from(end))).toBe(-1);
  });
  it.each(["", "\u{10FFFF}", "a\ud800", "\udc00a", "a\0"])("refuses %j, which has no range of storable text", prefix => {
    expect(() => prefixRange(prefix)).toThrow();
  });
});

it("reads the audit rows the report store writes: the literal action is the store's", () => {
  const sql = reportAuditSql("t", "u", "p.");
  expect(sql.sql).toContain(`action = '${REPORT_ACTION.record}'`);
  expect(sql.values).toEqual(["t", "u", REPORT_RESOURCE, `${REPORT_RESOURCE}:p.`, `${REPORT_RESOURCE}:p/`]);
});

describe("goalBudgetRefusal (EK2-02 e)", () => {
  const conflict = Object.assign(new Error("could not serialize access"), { code: "P2034" });
  const rawConflict = Object.assign(new Error("40001"), { code: "P2010", meta: { code: "40001" } });
  /** A transaction runner that hands `down` to the check, or fails before it as told. */
  const runner = (fails: unknown[]) => vi.fn(async (fn: (tx: never) => Promise<unknown>, options?: unknown) => {
    void options;
    const next = fails.shift();
    if (next) throw next;
    return fn(down);
  });

  it("reads everything in one repeatable-read snapshot", async () => {
    const run = runner([]);
    expect(await goalBudgetRefusal(auth, good, now, run as never)).toBe("budget-unreadable"); // `down` fails every read
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][1]).toEqual({ isolationLevel: "RepeatableRead" });
  });

  it.each([["P2034", conflict], ["40001", rawConflict]])("tries once more after a refused snapshot (%s), then refuses", async (_name, err) => {
    const once = runner([err]);
    expect(await goalBudgetRefusal(auth, { ...good, version: "x" }, now, once as never)).toBe("posture-invalid");
    expect(once).toHaveBeenCalledTimes(2);
    const twice = runner([err, err, err]);
    expect(await goalBudgetRefusal(auth, good, now, twice as never)).toBe("budget-unreadable");
    expect(twice).toHaveBeenCalledTimes(2);
  });

  it("refuses at once on any other failure of the transaction", async () => {
    const run = runner([new Error("no tenant context")]);
    expect(await goalBudgetRefusal(auth, good, now, run as never)).toBe("budget-unreadable");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("passes a conflict inside the reads on to the retry", async () => {
    let calls = 0;
    const tx = new Proxy({}, { get() { calls++; throw conflict; } }) as never;
    const run = vi.fn(async (fn: (tx: never) => Promise<unknown>) => fn(tx));
    expect(await goalBudgetRefusal(auth, good, now, run as never)).toBe("budget-unreadable");
    expect(run).toHaveBeenCalledTimes(2);
    expect(calls).toBe(2);
  });
});

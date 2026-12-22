import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { budgetRefusal } from "../goal-budget-check";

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

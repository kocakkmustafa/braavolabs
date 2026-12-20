import { describe, expect, it } from "vitest";
import { BudgetQuerySchema, MetadataLedger, UsageReportSchema, decideBudget, type ScopeBudget } from "./budget-contract";

const query = (over: Record<string, unknown> = {}) => ({
  version: "budget-query.v1", callId: "call-1", route: "tenant-key", provider: "ANTHROPIC", model: "claude-sonnet-5-5",
  worstCaseMicros: "5000", scope: { companyId: "c1", projectId: "p1", agentId: "a1", taskId: "t1" }, ...over,
});
const budget = (scope: ScopeBudget["scope"], limit: bigint | null, spent = 0n, open = 0n): ScopeBudget => ({ scope, limit, spent, open });

describe("metadata-only budget decision", () => {
  it("stops the platform route with no approval path, whatever the amount", () => {
    for (const worst of ["1", "0", null]) {
      expect(decideBudget(query({ route: "platform", worstCaseMicros: worst }), [])).toEqual(
        { version: "budget-decision.v1", decision: "stop", reason: "platform-off", approval: "none" });
    }
  });

  it("never limits local models and does not meter subscriptions", () => {
    const set = [budget("company", 0n)];
    expect(decideBudget(query({ route: "local", worstCaseMicros: null }), set)).toMatchObject({ decision: "allow", reason: "local-exempt" });
    expect(decideBudget(query({ route: "subscription", worstCaseMicros: null }), set)).toMatchObject({ decision: "allow", reason: "subscription" });
  });

  it("imposes no limit on the customer's own key when no budget is set, even at unknown price", () => {
    const unset = [budget("company", null, 10n ** 12n), budget("task", null)];
    expect(decideBudget(query(), unset)).toEqual({ version: "budget-decision.v1", decision: "allow", reason: "no-budget", holdMicros: "5000" });
    expect(decideBudget(query({ worstCaseMicros: null }), unset)).toMatchObject({ decision: "allow", reason: "no-budget", holdMicros: null });
  });

  it("stops at a customer budget and offers raise-or-terminate", () => {
    expect(decideBudget(query(), [budget("project", 10_000n, 4_000n, 1_000n)])).toMatchObject({ decision: "allow", reason: "within-budget" });
    expect(decideBudget(query(), [budget("project", 10_000n, 4_000n, 1_001n)])).toEqual({ version: "budget-decision.v1",
      decision: "stop", reason: "project-budget", approval: "raise-or-terminate", scope: "project" });
    expect(decideBudget(query(), [budget("agent", 6_000n), budget("company", 1_000n)])).toMatchObject({ reason: "company-budget" });
    expect(decideBudget(query(), [budget("task", 4_999n)])).toMatchObject({ reason: "task-budget" });
    // Every row of a scope counts, not only the first.
    expect(decideBudget(query(), [budget("project", 10n ** 9n), budget("project", 100n)])).toMatchObject({ reason: "project-budget" });
  });

  it("treats a customer budget of 0 as no paid calls, never unlimited", () => {
    expect(decideBudget(query({ worstCaseMicros: "1" }), [budget("company", 0n)])).toMatchObject({ decision: "stop", reason: "company-budget" });
  });

  it("stops when a budget is set and the price is unknown", () => {
    expect(decideBudget(query({ worstCaseMicros: null }), [budget("task", 10n ** 9n)])).toMatchObject(
      { decision: "stop", reason: "price-unknown", approval: "raise-or-terminate" });
  });

  it("fails closed on malformed input or budgets", () => {
    expect(decideBudget(query({ worstCaseMicros: "-5" }), [])).toMatchObject({ decision: "stop", reason: "invalid" });
    expect(decideBudget(query({ route: "byok" }), [])).toMatchObject({ reason: "invalid" });
    expect(decideBudget(query(), [{ scope: "company", limit: 5n, spent: -1n, open: 0n }])).toMatchObject({ reason: "invalid" });
    expect(decideBudget(query(), [{ scope: "galaxy", limit: null, spent: 0n, open: 0n } as never])).toMatchObject({ reason: "invalid" });
  });

  it("rejects content or credentials in the contract", () => {
    expect(BudgetQuerySchema.safeParse(query({ messages: [{ role: "user", content: "secret" }] })).success).toBe(false);
    expect(BudgetQuerySchema.safeParse(query({ apiKey: "sk-x" })).success).toBe(false);
    expect(BudgetQuerySchema.safeParse(query({ scope: { companyId: "c1", prompt: "x" } })).success).toBe(false);
    expect(decideBudget(query({ apiKey: "sk-x" }), [])).toMatchObject({ reason: "invalid" });
    expect(UsageReportSchema.safeParse({ version: "usage-report.v1", callId: "c", inputTokens: 1, outputTokens: 1,
      costMicros: "1", content: "reply" }).success).toBe(false);
  });
});

describe("accept-once metadata ledger", () => {
  const allow = decideBudget(query(), []);
  const report = (over: Record<string, unknown> = {}) => ({ version: "usage-report.v1", callId: "call-1",
    inputTokens: 100, outputTokens: 20, costMicros: "300", ...over });

  it("accepts a callId once, ignores an identical redelivery and refuses a changed request", () => {
    const ledger = new MetadataLedger();
    expect(ledger.reserve("call-1", "b1", allow)).toMatchObject({ status: "reserved" });
    expect(ledger.reserve("call-1", "b1", allow)).toMatchObject({ status: "duplicate" });
    expect(ledger.reserve("call-1", "b2", allow)).toEqual({ status: "conflict" });
    expect(ledger.totals()).toEqual({ settledMicros: 0n, openMicros: 5000n, unknownCostCalls: 0, unknownOpenCalls: 0 });
  });

  it("never reserves a stopped decision", () => {
    const ledger = new MetadataLedger();
    expect(ledger.reserve("call-1", "b1", decideBudget(query({ route: "platform" }), []))).toEqual({ status: "invalid" });
  });

  it("settles once from usage metadata; a different second report is a conflict", () => {
    const ledger = new MetadataLedger();
    expect(ledger.settle(report(), "b1")).toEqual({ status: "unknown-call" });
    ledger.reserve("call-1", "b1", allow);
    expect(ledger.settle(report(), "b1")).toMatchObject({ status: "settled" });
    expect(ledger.settle(report(), "b1")).toMatchObject({ status: "already-settled" });
    expect(ledger.settle(report({ costMicros: "301" }), "b1")).toEqual({ status: "conflict" });
    expect(ledger.settle(report(), "other-binding")).toEqual({ status: "conflict" });
    expect(ledger.totals()).toEqual({ settledMicros: 300n, openMicros: 0n, unknownCostCalls: 0, unknownOpenCalls: 0 });
  });

  it("records an unknown cost as unknown, never zero", () => {
    const ledger = new MetadataLedger();
    ledger.reserve("call-1", "b1", decideBudget(query({ worstCaseMicros: null }), []));
    expect(ledger.totals()).toEqual({ settledMicros: 0n, openMicros: 0n, unknownCostCalls: 0, unknownOpenCalls: 1 });
    expect(ledger.settle(report({ costMicros: null }), "b1")).toMatchObject({ status: "settled", entry: { costMicros: null } });
    expect(ledger.totals()).toEqual({ settledMicros: 0n, openMicros: 0n, unknownCostCalls: 1, unknownOpenCalls: 0 });
    expect(ledger.settle(report({ costMicros: "0" }), "b1")).toEqual({ status: "conflict" });
  });
});

// SOH-09: pure digest-limit rules and the admission decision on a fake
// transaction. Real PostgreSQL coverage: __tests__/db/digest-limit.db.test.ts.
import { describe, expect, it, vi } from "vitest";
import {
  DIGEST_COMPANY_DAILY, DIGEST_MIN_GAP_MS, decimalMicros, digestAdmission, microsToUsd, monthStart,
  parseDigestConfig, smallest,
} from "../digest-limit";

describe("parseDigestConfig", () => {
  it("is not a digest without the marker", () => {
    for (const c of [null, undefined, [], "x", {}, { digest: false }, { digest: null }]) expect(parseDigestConfig(c)).toBeNull();
  });
  it("accepts true and a validated ceiling", () => {
    expect(parseDigestConfig({ digest: true })).toEqual({ maxCostMicros: null });
    expect(parseDigestConfig({ digest: {} })).toEqual({ maxCostMicros: null });
    expect(parseDigestConfig({ digest: { maxCostUsd: 0.25 } })).toEqual({ maxCostMicros: 250_000n });
    expect(parseDigestConfig({ digest: { maxCostUsd: 0 } })).toEqual({ maxCostMicros: 0n });
  });
  it("refuses a malformed marker (fail closed, never unbounded)", () => {
    for (const d of [1, "yes", [], { maxCostUsd: -1 }, { maxCostUsd: 0.001 }, { maxCostUsd: "1" }, { maxCostUsd: 1, every: "1h" }]) {
      expect(parseDigestConfig({ digest: d })).toBe(false);
    }
  });
});

describe("money helpers", () => {
  it("reads Decimal strings exactly and refuses junk", () => {
    expect(decimalMicros(null)).toBeNull();
    expect(decimalMicros("12.34")).toBe(12_340_000n);
    expect(decimalMicros("0.000001")).toBe(1n);
    expect(decimalMicros("1.1234567")).toBe(1_123_456n);
    expect(decimalMicros(2.5)).toBe(2_500_000n);
    expect(decimalMicros("-1")).toBe(false);
    expect(decimalMicros("NaN")).toBe(false);
    expect(decimalMicros(Infinity)).toBe(false);
  });
  it("converts micro-USD to job-budget dollars, never negative", () => {
    expect(microsToUsd(1n)).toBe(0.000001);
    expect(microsToUsd(2_500_000n)).toBe(2.5);
    expect(microsToUsd(-5n)).toBe(0);
  });
  it("takes the smallest set value", () => {
    expect(smallest([null, null])).toBeNull();
    expect(smallest([5n, null, 3n])).toBe(3n);
  });
  it("starts the month in UTC", () => {
    expect(monthStart(new Date("2026-12-21T02:00:00+03:00")).toISOString()).toBe("2026-12-01T00:00:00.000Z");
  });
});

type Rows = {
  config?: unknown; lastRun?: { id: string; createdAt: Date } | null; companyRuns?: number;
  tenantBudget?: string | null; companyConfig?: unknown; projectAudit?: unknown;
  holds?: { open: bigint; settled: bigint }; pipelineType?: string; runCost?: string | null; stepCost?: string | null; pipelines?: number;
};

function fakeTx(rows: Rows) {
  const calls: string[] = [];
  const pipelineConfig = rows.config ?? { digest: true };
  const tx = {
    pipeline: {
      async findFirst() { calls.push("pipeline.findFirst"); return { config: pipelineConfig, pipelineType: rows.pipelineType ?? "SEQUENTIAL" }; },
      async findMany() {
        calls.push("pipeline.findMany");
        return Array.from({ length: rows.pipelines ?? 1 }, (_, i) => ({ id: `p${i}`, config: i === 0 ? pipelineConfig : {} }));
      },
    },
    run: {
      async findFirst() { calls.push("run.findFirst"); return rows.lastRun ?? null; },
      async groupBy() {
        calls.push("run.groupBy");
        return Array.from({ length: rows.companyRuns ?? 0 }, (_, i) => ({ pipelineId: `o${i}` }));
      },
      async aggregate() { return { _sum: { costUsd: rows.runCost ?? null } }; },
    },
    runStep: { async aggregate() { return { _sum: { costUsd: rows.stepCost ?? null } }; } },
    tenant: { async findUnique() { return { monthlyBudgetUsd: rows.tenantBudget ?? null }; } },
    company: { async findFirst() { return { config: rows.companyConfig ?? {} }; } },
    activityLog: {
      async findFirst() {
        return rows.projectAudit === undefined ? null : { details: { monthlyBudgetUsd: rows.projectAudit } };
      },
    },
    spendHold: {
      async aggregate(args: { where: { state: string } }) {
        return args.where.state === "open"
          ? { _sum: { maximum: rows.holds?.open ?? null } } : { _sum: { actual: rows.holds?.settled ?? null } };
      },
    },
  };
  return { tx: tx as never, calls };
}

const scope = { tenantId: "t", companyId: "c", pipelineId: "p0" };
const now = new Date("2026-12-21T06:00:00Z");

describe("digestAdmission", () => {
  it("leaves a non-digest pipeline alone", async () => {
    const { tx, calls } = fakeTx({ config: { other: 1 } });
    expect(await digestAdmission(tx, scope, now)).toEqual({ kind: "not-digest" });
    expect(calls).toEqual(["pipeline.findFirst"]);
  });
  it("skips a malformed marker", async () => {
    const { tx } = fakeTx({ config: { digest: "hourly" } });
    expect(await digestAdmission(tx, scope, now)).toMatchObject({ kind: "skip", reason: "digest_invalid" });
  });
  it("skips a manager digest with a ceiling nothing would enforce, before any other read", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "false");
    const { tx, calls } = fakeTx({ config: { digest: { maxCostUsd: 1 } }, pipelineType: "HIERARCHICAL" });
    expect(await digestAdmission(tx, scope, now)).toMatchObject({ kind: "skip", details: { cause: "ceiling_unenforced" } });
    expect(calls).toEqual(["pipeline.findFirst"]);
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    expect(await digestAdmission(tx, scope, now)).toMatchObject({ kind: "admit" });
    vi.unstubAllEnvs();
  });
  it("admits at most one digest per pipeline per gap", async () => {
    const { tx } = fakeTx({ lastRun: { id: "r1", createdAt: new Date(now.getTime() - DIGEST_MIN_GAP_MS + 1) } });
    expect(await digestAdmission(tx, scope, now)).toMatchObject({ kind: "skip", reason: "digest_frequency", details: { lastRunId: "r1" } });
  });
  it("caps digests per company per day", async () => {
    const { tx } = fakeTx({ companyRuns: DIGEST_COMPANY_DAILY });
    expect(await digestAdmission(tx, scope, now)).toMatchObject({ kind: "skip", reason: "digest_company_cap" });
    const under = fakeTx({ companyRuns: DIGEST_COMPANY_DAILY - 1 });
    expect(await digestAdmission(under.tx, scope, now)).toEqual({ kind: "admit", jobBudget: null });
  });
  it("treats too many company pipelines as unreadable", async () => {
    const { tx } = fakeTx({ pipelines: 501 });
    expect(await digestAdmission(tx, scope, now)).toMatchObject({ kind: "skip", reason: "digest_budget_unreadable" });
  });
  it("without any limit or ceiling the digest has no platform-imposed budget", async () => {
    const { tx } = fakeTx({});
    expect(await digestAdmission(tx, scope, now)).toEqual({ kind: "admit", jobBudget: null });
  });
  it("binds the run budget to the smallest remaining shared limit", async () => {
    const { tx } = fakeTx({ tenantBudget: "10.00", companyConfig: { monthlyBudgetUsd: 5 }, holds: { open: 1_000_000n, settled: 500_000n } });
    // company 5 - 1.5 used = 3.5 is the smallest room
    expect(await digestAdmission(tx, scope, now)).toEqual({ kind: "admit", jobBudget: { maxUsd: 3.5 } });
  });
  it("the digest's own ceiling narrows further, never widens", async () => {
    const { tx } = fakeTx({ config: { digest: { maxCostUsd: 0.2 } }, tenantBudget: "10.00" });
    expect(await digestAdmission(tx, scope, now)).toEqual({ kind: "admit", jobBudget: { maxUsd: 0.2 } });
    const big = fakeTx({ config: { digest: { maxCostUsd: 50 } }, tenantBudget: "1.00" });
    expect(await digestAdmission(big.tx, scope, now)).toEqual({ kind: "admit", jobBudget: { maxUsd: 1.0 } });
  });
  it("legacy run cost counts when larger than the holds", async () => {
    const { tx } = fakeTx({ tenantBudget: "2.00", runCost: "1.75", holds: { open: 0n, settled: 100_000n } });
    expect(await digestAdmission(tx, scope, now)).toEqual({ kind: "admit", jobBudget: { maxUsd: 0.25 } });
  });
  it("step cost counts when larger; open holds come on top of posted spend", async () => {
    const { tx } = fakeTx({ tenantBudget: "3.00", runCost: "0.50", stepCost: "1.25", holds: { open: 250_000n, settled: 1_000_000n } });
    // posted = max(1.00, 0.50, 1.25) = 1.25, + open 0.25 = 1.50 used of 3.00
    expect(await digestAdmission(tx, scope, now)).toEqual({ kind: "admit", jobBudget: { maxUsd: 1.5 } });
  });
  it("skips when a shared limit is exhausted or set to 0 (paid calls OFF)", async () => {
    const spent = fakeTx({ tenantBudget: "1.00", holds: { open: 0n, settled: 1_000_000n } });
    expect(await digestAdmission(spent.tx, scope, now)).toMatchObject({ kind: "skip", reason: "digest_budget_exhausted", details: { level: "tenant" } });
    const off = fakeTx({ companyConfig: { monthlyBudgetUsd: 0 } });
    expect(await digestAdmission(off.tx, scope, now)).toMatchObject({ kind: "skip", reason: "digest_budget_exhausted", details: { level: "company" } });
    const zero = fakeTx({ config: { digest: { maxCostUsd: 0 } } });
    expect(await digestAdmission(zero.tx, scope, now)).toMatchObject({ kind: "skip", reason: "digest_budget_exhausted", details: { level: "digest" } });
  });
  it("fails closed on unreadable limits", async () => {
    const company = fakeTx({ companyConfig: { monthlyBudgetUsd: "lots" } });
    expect(await digestAdmission(company.tx, scope, now)).toMatchObject({ kind: "skip", reason: "digest_budget_unreadable" });
    // Project budget stored without its audited setter.
    const project = fakeTx({ config: { digest: true, monthlyBudgetUsd: 3 } });
    expect(await digestAdmission(project.tx, scope, now)).toMatchObject({ kind: "skip", reason: "digest_budget_unreadable" });
    const cost = fakeTx({ tenantBudget: "1.00", runCost: "garbage" });
    expect(await digestAdmission(cost.tx, scope, now)).toMatchObject({ kind: "skip", reason: "digest_budget_unreadable" });
  });
  it("uses the audited project budget", async () => {
    const { tx } = fakeTx({ config: { digest: true, monthlyBudgetUsd: 3 }, projectAudit: 3, holds: { open: 0n, settled: 2_000_000n } });
    expect(await digestAdmission(tx, scope, now)).toEqual({ kind: "admit", jobBudget: { maxUsd: 1.0 } });
  });
});

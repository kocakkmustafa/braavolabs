import { describe, expect, it } from "vitest";
import { checkRunCostConsent, formatMicrosUsd, quoteRunCost, runCostConsentEnabled, RunCostQuoteError } from "../run-cost-quote";

const at = new Date("2026-12-21T00:00:00.000Z");
const base = { tenantId: "t1", userId: "u1", pipelineId: "p1", pipelineUpdatedAt: at, spendCapOn: true };
const budget = (maxUsd?: number) => ({ maxUsd, warnRatio: 0.8 });

describe("quoteRunCost (MAL-02)", () => {
  it("task budget under the cap flag is a verified upper bound", () => {
    const q = quoteRunCost({ ...base, jobBudget: budget(2.5) });
    expect(q).toMatchObject({ status: "verified", upperBoundUsd: "2.500000", taskBudgetUsd: "2.500000", enforcedBy: "provider-spend-cap" });
    expect(q.quoteId).toMatch(/^[0-9a-f]{64}$/);
  });

  it("task budget without the cap flag is unverified: no upper bound is claimed", () => {
    const q = quoteRunCost({ ...base, spendCapOn: false, jobBudget: budget(2.5) });
    expect(q).toMatchObject({ status: "unverified", upperBoundUsd: null, taskBudgetUsd: "2.500000", enforcedBy: null });
  });

  it.each([null, budget(undefined)])("no task budget is unbounded (null), never zero: %j", (jobBudget) => {
    for (const spendCapOn of [true, false]) {
      const q = quoteRunCost({ ...base, spendCapOn, jobBudget });
      expect(q.status).toBe("unbounded");
      expect(q.upperBoundUsd).toBeNull();
      expect(q.taskBudgetUsd).toBeNull();
    }
  });

  it("an explicit zero budget is a verified zero, distinct from unbounded", () => {
    const zero = quoteRunCost({ ...base, jobBudget: budget(0) });
    const none = quoteRunCost({ ...base, jobBudget: null });
    expect(zero.upperBoundUsd).toBe("0.000000");
    expect(zero.quoteId).not.toBe(none.quoteId);
  });

  it("rounds like the spend store (micro-USD) and formats exactly", () => {
    expect(quoteRunCost({ ...base, jobBudget: budget(0.0000015) }).upperBoundUsd).toBe("0.000002");
    expect(formatMicrosUsd(1_234_567_890n)).toBe("1234.567890");
  });

  it("binds the quote to tenant, person, pipeline, revision, flag and budget", () => {
    const q = quoteRunCost({ ...base, jobBudget: budget(1) }).quoteId;
    const variants = [
      { tenantId: "t2" }, { userId: "u2" }, { pipelineId: "p2" },
      { pipelineUpdatedAt: new Date(at.getTime() + 1) }, { spendCapOn: false }, { jobBudget: budget(1.000001) },
    ];
    for (const v of variants) expect(quoteRunCost({ ...base, jobBudget: budget(1), ...v }).quoteId).not.toBe(q);
    expect(quoteRunCost({ ...base, jobBudget: budget(1) }).quoteId).toBe(q);
  });

  it("refuses malformed input instead of quoting", () => {
    expect(() => quoteRunCost({ ...base, jobBudget: budget(-1) })).toThrow(RunCostQuoteError);
    expect(() => quoteRunCost({ ...base, jobBudget: budget(Number.NaN) })).toThrow(RunCostQuoteError);
    expect(() => quoteRunCost({ ...base, jobBudget: budget(1e12) })).toThrow(RunCostQuoteError);
    expect(() => quoteRunCost({ ...base, pipelineUpdatedAt: new Date(Number.NaN), jobBudget: null })).toThrow(RunCostQuoteError);
    expect(() => quoteRunCost({ ...base, tenantId: "", jobBudget: null })).toThrow(RunCostQuoteError);
  });
});

describe("checkRunCostConsent (MAL-02)", () => {
  const verified = quoteRunCost({ ...base, jobBudget: budget(3) });
  const unbounded = quoteRunCost({ ...base, jobBudget: null });

  it("accepts only the exact quote id and bound", () => {
    expect(checkRunCostConsent(verified, { quoteId: verified.quoteId, upperBoundUsd: "3.000000" })).toMatchObject({ ok: true });
    expect(checkRunCostConsent(unbounded, { quoteId: unbounded.quoteId, upperBoundUsd: null })).toMatchObject({ ok: true });
  });

  it("missing consent is required, not assumed", () => {
    expect(checkRunCostConsent(verified, undefined)).toEqual({ ok: false, code: "cost-consent-required" });
    expect(checkRunCostConsent(verified, null)).toEqual({ ok: false, code: "cost-consent-required" });
  });

  it("an unknown bound never matches zero, and a missing bound field is invalid", () => {
    expect(checkRunCostConsent(unbounded, { quoteId: unbounded.quoteId, upperBoundUsd: "0.000000" })).toEqual({ ok: false, code: "cost-consent-stale" });
    expect(checkRunCostConsent(unbounded, { quoteId: unbounded.quoteId })).toEqual({ ok: false, code: "cost-consent-invalid" });
    expect(checkRunCostConsent(unbounded, { quoteId: unbounded.quoteId, upperBoundUsd: 0 })).toEqual({ ok: false, code: "cost-consent-invalid" });
  });

  it("a different quote or bound is stale; extra fields are invalid", () => {
    expect(checkRunCostConsent(verified, { quoteId: unbounded.quoteId, upperBoundUsd: "3.000000" })).toEqual({ ok: false, code: "cost-consent-stale" });
    expect(checkRunCostConsent(verified, { quoteId: verified.quoteId, upperBoundUsd: "2.000000" })).toEqual({ ok: false, code: "cost-consent-stale" });
    expect(checkRunCostConsent(verified, { quoteId: verified.quoteId, upperBoundUsd: "3.000000", accept: true })).toEqual({ ok: false, code: "cost-consent-invalid" });
    expect(checkRunCostConsent(verified, "yes")).toEqual({ ok: false, code: "cost-consent-invalid" });
  });

  it("flag is OFF unless exactly 'true'", () => {
    expect(runCostConsentEnabled({})).toBe(false);
    expect(runCostConsentEnabled({ RUN_COST_CONSENT: "1" })).toBe(false);
    expect(runCostConsentEnabled({ RUN_COST_CONSENT: "true" })).toBe(true);
  });
});

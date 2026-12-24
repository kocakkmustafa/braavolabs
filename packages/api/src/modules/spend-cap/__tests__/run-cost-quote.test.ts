import { describe, expect, it } from "vitest";
import {
  checkRunCostConsent,
  formatMicrosUsd,
  QUOTE_WINDOW_MS,
  providerBoundRisks,
  quoteRunCost,
  runCostConsentEnabled,
  RunCostQuoteError,
} from "../run-cost-quote";

const at = new Date("2026-12-21T00:00:00.000Z");
const now = Date.parse("2026-12-21T12:02:00.000Z");
const base = { now, tenantId: "t1", userId: "u1", pipelineId: "p1", pipelineUpdatedAt: at, spendCapOn: true, providerRisks: [] as string[] };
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
      { tenantId: "t2" },
      { userId: "u2" },
      { pipelineId: "p2" },
      { pipelineUpdatedAt: new Date(at.getTime() + 1) },
      { spendCapOn: false },
      { jobBudget: budget(1.000001) },
    ];
    for (const v of variants) expect(quoteRunCost({ ...base, jobBudget: budget(1), ...v }).quoteId).not.toBe(q);
    expect(quoteRunCost({ ...base, jobBudget: budget(1) }).quoteId).toBe(q);
  });

  it("the same facts keep their id inside one window, get a new one in the next, and say until when they count", () => {
    const at = (ms: number) => quoteRunCost({ ...base, now: ms, jobBudget: budget(1) });
    const start = Math.floor(now / QUOTE_WINDOW_MS) * QUOTE_WINDOW_MS;
    expect(at(start).quoteId).toBe(at(start + QUOTE_WINDOW_MS - 1).quoteId);
    expect(at(start + QUOTE_WINDOW_MS).quoteId).not.toBe(at(start).quoteId);
    expect(at(start).validUntil).toBe(new Date(start + 2 * QUOTE_WINDOW_MS).toISOString());
    expect(at(start + QUOTE_WINDOW_MS - 1).validUntil).toBe(at(start).validUntil);
  });

  it("a plan card is quoted by its hash, has no pipeline yet and never shares an id with a pipeline", () => {
    const { pipelineId: _p, pipelineUpdatedAt: _u, ...person } = base;
    const plan = quoteRunCost({ ...person, planHash: "v1:a", jobBudget: budget(1) });
    expect(plan).toMatchObject({ pipelineId: null, planHash: "v1:a", status: "verified", upperBoundUsd: "1.000000" });
    expect(quoteRunCost({ ...person, planHash: "v1:b", jobBudget: budget(1) }).quoteId).not.toBe(plan.quoteId);
    expect(quoteRunCost({ ...base, jobBudget: budget(1) })).not.toHaveProperty("planHash");
    expect(() => quoteRunCost({ ...person, planHash: "", jobBudget: null })).toThrow(RunCostQuoteError);
  });

  it("refuses malformed input instead of quoting", () => {
    expect(() => quoteRunCost({ ...base, now: Number.NaN, jobBudget: null })).toThrow(RunCostQuoteError);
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
    expect(checkRunCostConsent(unbounded, { quoteId: unbounded.quoteId, upperBoundUsd: "0.000000" })).toEqual({
      ok: false,
      code: "cost-consent-stale",
    });
    expect(checkRunCostConsent(unbounded, { quoteId: unbounded.quoteId })).toEqual({ ok: false, code: "cost-consent-invalid" });
    expect(checkRunCostConsent(unbounded, { quoteId: unbounded.quoteId, upperBoundUsd: 0 })).toEqual({
      ok: false,
      code: "cost-consent-invalid",
    });
  });

  it("a different quote or bound is stale; extra fields are invalid", () => {
    expect(checkRunCostConsent(verified, { quoteId: unbounded.quoteId, upperBoundUsd: "3.000000" })).toEqual({
      ok: false,
      code: "cost-consent-stale",
    });
    expect(checkRunCostConsent(verified, { quoteId: verified.quoteId, upperBoundUsd: "2.000000" })).toEqual({
      ok: false,
      code: "cost-consent-stale",
    });
    expect(checkRunCostConsent(verified, { quoteId: verified.quoteId, upperBoundUsd: "3.000000", accept: true })).toEqual({
      ok: false,
      code: "cost-consent-invalid",
    });
    expect(checkRunCostConsent(verified, "yes")).toEqual({ ok: false, code: "cost-consent-invalid" });
  });

  it("flag is OFF unless exactly 'true'", () => {
    expect(runCostConsentEnabled({})).toBe(false);
    expect(runCostConsentEnabled({ RUN_COST_CONSENT: "1" })).toBe(false);
    expect(runCostConsentEnabled({ RUN_COST_CONSENT: "true" })).toBe(true);
  });
});

describe("provider risks (MAL-02, review fix)", () => {
  it("a provider that can under-report or out-run the hold makes the budget unverified, with reasons", () => {
    const risks = providerBoundRisks([{ provider: "ANTHROPIC" }, { provider: "DEEPSEEK" }, { provider: "CUSTOM", baseUrl: "https://x" }]);
    expect(risks).toEqual(["provider-custom-endpoint-unmetered", "provider-deepseek-output-may-exceed-max-tokens"]);
    const q = quoteRunCost({ ...base, jobBudget: budget(2), providerRisks: risks });
    expect(q).toMatchObject({ status: "unverified", upperBoundUsd: null, taskBudgetUsd: "2.000000", enforcedBy: null });
    expect(q.unverifiedReasons).toEqual(risks);
  });

  it("deepseek, a proxy base URL and an unknown provider are risks; local endpoints and plain cloud are not", () => {
    expect(providerBoundRisks([{ provider: "DEEPSEEK" }])).toEqual(["provider-deepseek-output-may-exceed-max-tokens"]);
    expect(providerBoundRisks([{ provider: "OPENAI", baseUrl: "https://proxy.example" }])).toEqual(["provider-proxy-base-url"]);
    expect(providerBoundRisks([{ provider: "NEWCLOUD" }])).toEqual(["provider-unknown"]);
    expect(
      providerBoundRisks([
        { provider: "OLLAMA", baseUrl: "http://localhost:11434/v1" },
        { provider: "LMSTUDIO" },
        { provider: "OPENAI", baseUrl: " " },
        { provider: "ANTHROPIC", baseUrl: null },
      ]),
    ).toEqual([]);
    // The price rows for this provider are not confirmed, whatever the address.
    for (const baseUrl of [null, "https://proxy.example"]) {
      expect(providerBoundRisks([{ provider: "GOOGLE", baseUrl }])).toEqual(["provider-google-price-unconfirmed"]);
    }
  });

  it("a local endpoint pointed at a public host is a risk; loopback and private networks are not", () => {
    for (const baseUrl of ["https://ollama.example.com/v1", "http://8.8.8.8:11434", "not a url"]) {
      expect(providerBoundRisks([{ provider: "OLLAMA", baseUrl }])).toEqual(["provider-local-remote-base-url"]);
    }
    for (const baseUrl of [
      "http://127.0.0.1:1234/v1",
      "http://[::1]:11434",
      "http://192.168.1.5:11434",
      "http://10.0.0.2",
      "http://box.local:1234",
      null,
      "",
    ]) {
      expect(providerBoundRisks([{ provider: "LMSTUDIO", baseUrl }])).toEqual([]);
    }
  });

  it("cap off plus risks lists both; no budget stays unbounded whatever the risks", () => {
    expect(
      quoteRunCost({ ...base, spendCapOn: false, jobBudget: budget(1), providerRisks: ["provider-unknown"] }).unverifiedReasons,
    ).toEqual(["spend-cap-off", "provider-unknown"]);
    expect(quoteRunCost({ ...base, jobBudget: null, providerRisks: ["provider-unknown"] })).toMatchObject({
      status: "unbounded",
      unverifiedReasons: [],
    });
  });

  it("a changed risk set changes the quote id; malformed risks are refused", () => {
    const a = quoteRunCost({ ...base, jobBudget: budget(1), providerRisks: ["provider-unknown"] }).quoteId;
    const b = quoteRunCost({ ...base, jobBudget: budget(1), providerRisks: ["provider-proxy-base-url"] }).quoteId;
    expect(a).not.toBe(b);
    expect(() => quoteRunCost({ ...base, jobBudget: null, providerRisks: undefined as unknown as string[] })).toThrow(RunCostQuoteError);
  });
});

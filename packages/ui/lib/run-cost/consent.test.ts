import { describe, expect, it, vi } from "vitest";
import {
  CostConsentStopped,
  formatUsdAmount,
  isLimitLost,
  OFFER_MS,
  parseRecordedConsent,
  parseRunCostQuote,
  readCostRefusal,
  reasonKeys,
  startWithCostConsent,
} from "./consent";
import { PIPELINE, PLAN_HASH, quoteOf } from "./harness";

const pipeline = { pipelineId: PIPELINE };
const plan = { planHash: PLAN_HASH };
const refused = (costQuote: unknown, code = "cost-consent-required", status = 409) =>
  Object.assign(new Error("no"), { status, code, costQuote });

it("recognises a run whose limit is no longer enforced", () => {
  expect(isLimitLost("cost-limit-not-enforced: The approved cost limit can no longer be guaranteed.")).toBe(true);
  expect(isLimitLost(new Error("Start the run again (cost-limit-not-enforced)"))).toBe(true);
  for (const other of ["Step failed", "", null, undefined, new Error("no")]) expect(isLimitLost(other)).toBe(false);
});

describe("parseRunCostQuote", () => {
  it.each(["verified", "unverified", "unbounded"] as const)("accepts a %s quote for a pipeline and for a plan", (status) => {
    const raw = quoteOf(status);
    expect(parseRunCostQuote(raw, pipeline, 5_000)).toEqual({
      status,
      upperBoundUsd: raw.upperBoundUsd,
      taskBudgetUsd: raw.taskBudgetUsd,
      unverifiedReasons: raw.unverifiedReasons,
      quoteId: raw.quoteId,
      validUntil: 5_000 + OFFER_MS, // from the arrival; the server's own time is checked by the server
    });
    expect(parseRunCostQuote({ ...raw, pipelineId: null, planHash: PLAN_HASH }, plan)?.quoteId).toBe(raw.quoteId);
  });

  it.each<[string, Record<string, unknown>]>([
    ["another version", { version: "run-cost-quote.v2" }],
    ["another pipeline", { pipelineId: "pipe-2" }],
    ["no pipeline", { pipelineId: null }],
    ["a plan hash on a pipeline", { planHash: PLAN_HASH }],
    ["an unknown status", { status: "free" }],
    ["a number as amount", { upperBoundUsd: 1234.5, taskBudgetUsd: 1234.5 }],
    ["two places", { upperBoundUsd: "1234.50", taskBudgetUsd: "1234.50" }],
    ["a negative amount", { upperBoundUsd: "-1.000000", taskBudgetUsd: "-1.000000" }],
    ["verified without an amount", { upperBoundUsd: null, taskBudgetUsd: null }],
    ["a limit that is not the budget", { taskBudgetUsd: "1.000000" }],
    ["verified without an enforcer", { enforcedBy: null }],
    ["verified with reasons", { unverifiedReasons: ["spend-cap-off"] }],
    ["a short quote id", { quoteId: "abc" }],
    ["a time that is not ISO", { validUntil: "tomorrow" }],
    ["a time that is a number", { validUntil: 1 }],
    ["reasons that are not a list", { unverifiedReasons: null }],
  ])("rejects %s", (_name, extra) => {
    expect(parseRunCostQuote(quoteOf("verified", extra), pipeline)).toBeNull();
  });

  it("rejects statuses whose amounts or reasons disagree", () => {
    expect(parseRunCostQuote(quoteOf("unverified", { upperBoundUsd: "0.000000" }), pipeline)).toBeNull();
    expect(parseRunCostQuote(quoteOf("unverified", { unverifiedReasons: [] }), pipeline)).toBeNull();
    expect(parseRunCostQuote(quoteOf("unverified", { taskBudgetUsd: null }), pipeline)).toBeNull();
    expect(parseRunCostQuote(quoteOf("unbounded", { taskBudgetUsd: "1.000000" }), pipeline)).toBeNull();
    expect(parseRunCostQuote(quoteOf("unbounded", { upperBoundUsd: "0.000000" }), pipeline)).toBeNull();
  });

  it("rejects a plan quote for another plan or with a pipeline, and anything that is not an object", () => {
    expect(parseRunCostQuote(quoteOf("verified", { pipelineId: null, planHash: `v1:${"c".repeat(64)}` }), plan)).toBeNull();
    expect(parseRunCostQuote(quoteOf("verified", { planHash: PLAN_HASH }), plan)).toBeNull();
    expect(parseRunCostQuote(quoteOf("verified", { pipelineId: null }), plan)).toBeNull();
    for (const raw of [null, undefined, "x", 1, []]) expect(parseRunCostQuote(raw, pipeline)).toBeNull();
  });
});

describe("texts", () => {
  it("formats amounts without rounding, with the locale's separators", () => {
    expect(formatUsdAmount("1234.500000", "en")).toBe("USD 1,234.50");
    expect(formatUsdAmount("1234.500000", "de")).toBe("USD 1.234,50");
    expect(formatUsdAmount("0.000001", "en")).toBe("USD 0.000001");
    expect(formatUsdAmount("999999999999.999999", "en")).toBe("USD 999,999,999,999.999999");
    expect(formatUsdAmount("1234.500000", "ar")).toMatch(/^USD [\d.,]+$/);
    expect(() => formatUsdAmount("1.5", "en")).toThrow();
  });
  it("maps reasons once and unknown ones to a general text", () => {
    expect(reasonKeys(["spend-cap-off", "x-1", "x-2", "constructor"])).toEqual(["capOff", "other"]);
  });
  it("reads a recorded approval strictly", () => {
    const consentedAt = "2026-12-23T12:00:00.000Z";
    const verified = { status: "verified", upperBoundUsd: "2.000000", consentedAt };
    expect(parseRecordedConsent(verified)).toEqual({ upperBoundUsd: "2.000000", consentedAt });
    expect(parseRecordedConsent({ status: "unbounded", upperBoundUsd: null, consentedAt })).toEqual({ upperBoundUsd: null, consentedAt });
    for (const raw of [
      null,
      undefined,
      {},
      { ...verified, upperBoundUsd: null },
      { ...verified, consentedAt: "x" },
      { status: "unverified", upperBoundUsd: "0.000000", consentedAt },
    ]) {
      expect(parseRecordedConsent(raw)).toBeNull();
    }
  });
});

describe("readCostRefusal", () => {
  it("knows only the consent refusals", () => {
    expect(readCostRefusal(refused(quoteOf()), pipeline)).toMatchObject({ reason: "required" });
    expect(readCostRefusal(refused(quoteOf(), "cost-consent-stale"), pipeline)).toMatchObject({ reason: "stale" });
    expect(readCostRefusal(refused(undefined), pipeline)).toEqual({ reason: "malformed" });
    expect(readCostRefusal(refused(undefined, "cost-consent-invalid", 400), pipeline)).toEqual({ reason: "malformed" });
    expect(readCostRefusal(refused(quoteOf(), "plan_changed"), pipeline)).toBeNull();
    expect(readCostRefusal(refused(quoteOf(), "cost-consent-required", 500), pipeline)).toBeNull();
    expect(readCostRefusal(null, pipeline)).toBeNull();
  });
});

describe("startWithCostConsent", () => {
  const now = () => Date.parse("2026-12-23T12:00:00.000Z");
  it("asks nothing without a refusal and passes other errors on", async () => {
    const ask = vi.fn();
    const send = vi.fn().mockResolvedValueOnce("run");
    await expect(startWithCostConsent({ subject: pipeline, send, ask, now })).resolves.toBe("run");
    expect(send.mock.calls).toEqual([[]]);
    const other = new Error("offline");
    await expect(startWithCostConsent({ subject: pipeline, send: () => Promise.reject(other), ask, now })).rejects.toBe(other);
    expect(ask).not.toHaveBeenCalled();
  });
  it("needs a new approval for every new quote", async () => {
    const [a, b] = [quoteOf(), quoteOf("unverified")];
    const send = vi
      .fn()
      .mockRejectedValueOnce(refused(a))
      .mockRejectedValueOnce(refused(b, "cost-consent-stale"))
      .mockResolvedValueOnce("run");
    const ask = vi.fn().mockResolvedValue(true);
    await expect(startWithCostConsent({ subject: pipeline, send, ask, now })).resolves.toBe("run");
    expect(send.mock.calls).toEqual([
      [],
      [{ quoteId: a.quoteId, upperBoundUsd: "1234.500000" }],
      [{ quoteId: b.quoteId, upperBoundUsd: null }],
    ]);
    expect(ask.mock.calls.map((c) => c[1])).toEqual([false, true]);
  });
  it.each([
    ["a no", false, 0],
    ["a yes that came too late", true, 300_000],
  ])("sends nothing after %s", async (_name, answer, later) => {
    const send = vi.fn().mockRejectedValue(refused(quoteOf()));
    let clock = now(); // the offer counts from its arrival, so the time passes while the person reads it
    const ask = async () => {
      clock += later;
      return answer;
    };
    const start = startWithCostConsent({ subject: pipeline, send, ask, now: () => clock });
    await expect(start).rejects.toBeInstanceOf(CostConsentStopped);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

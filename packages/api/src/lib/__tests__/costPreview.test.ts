import { describe, it, expect } from "vitest";
import { estimateCall, estimateFanout, type Pricer } from "../costPreview";

// Injected pricer (USD per 1M tokens); null = unknown.
const pricer: Pricer = (id) =>
  (
    ({
      opus: { inputPerM: 15, outputPerM: 75 },
      cheap: { inputPerM: 1, outputPerM: 2 },
      "glm-flash": { inputPerM: 0, outputPerM: 0 },
    }) as Record<string, { inputPerM: number; outputPerM: number } | null>
  )[id] ?? null;

describe("estimateCall", () => {
  it("computes USD from per-1M pricing", () => {
    const e = estimateCall("opus", 1000, 1000, pricer);
    expect(e.usd).toBeCloseTo(0.09, 6); // 0.015 in + 0.075 out
    expect(e.free).toBe(false);
  });

  it("recognizes explicitly zero rates", () => {
    const e = estimateCall("glm-flash", 5000, 5000, pricer);
    expect(e.usd).toBe(0);
    expect(e.free).toBe(true);
  });
});

describe("estimateFanout (ask-all preview)", () => {
  it("sums per-model cost and flags anyPaid", () => {
    const f = estimateFanout(["opus", "cheap"], 1000, 500, {}, pricer);
    expect(f.modelCount).toBe(2);
    expect(f.perModel.map((m) => m.modelId)).toEqual(["opus", "cheap"]);
    expect(f.totalUsd).toBeCloseTo(0.0545, 6); // opus 0.0525 + cheap 0.002
    expect(f.anyPaid).toBe(true);
    expect(f.synthesizer).toBeUndefined();
  });

  it("adds a synthesis pass reading every answer", () => {
    const f = estimateFanout(["glm-flash", "cheap"], 1000, 500, { synthesizerId: "opus" }, pricer);
    // synth input = 1000 + 500*2 = 2000, output = 500 → 0.03 + 0.0375 = 0.0675
    expect(f.synthesizer?.modelId).toBe("opus");
    expect(f.synthesizer?.usd).toBeCloseTo(0.0675, 6);
    expect(f.totalUsd).toBeCloseTo(0.0695, 6); // 0 + 0.002 + 0.0675
    expect(f.anyPaid).toBe(true);
  });

  it("reports a free fan-out as $0 with anyPaid=false", () => {
    const f = estimateFanout(["glm-flash", "glm-flash"], 2000, 2000, {}, pricer);
    expect(f.totalUsd).toBe(0);
    expect(f.anyPaid).toBe(false);
  });

  it("honors explicit synthesis token overrides", () => {
    const f = estimateFanout(
      ["glm-flash"],
      100,
      100,
      {
        synthesizerId: "cheap",
        synthesisInputTokens: 1_000_000,
        synthesisOutputTokens: 1_000_000,
      },
      pricer,
    );
    expect(f.synthesizer?.usd).toBeCloseTo(3, 6); // 1*1 in + 1*2 out
    expect(f.totalUsd).toBeCloseTo(3, 6);
  });
});

describe("MAL-02 unbounded estimates", () => {
  it.each(["cheap", "glm-flash"])("rejects an empty fan-out even with %s synthesis", (synthesizerId) => {
    expect(estimateFanout([], 1, 1, { synthesizerId }, pricer)).toMatchObject({ status: "unknown", totalUsd: null, anyPaid: true });
  });
  it("keeps missing, invalid and unavailable prices unknown", () => {
    for (const lookup of [
      () => null,
      () => undefined,
      () => {
        throw Error("offline");
      },
      () => ({ inputPerM: -1, outputPerM: 0 }),
      () => ({ inputPerM: 0, outputPerM: NaN }),
      () => ({ inputPerM: Infinity, outputPerM: 0 }),
    ]) {
      expect(estimateCall("missing", 1, 1, lookup)).toMatchObject({ usd: null, free: false, status: "unknown", upperBoundUsd: null });
    }
  });
  it("requires an exact zero entry from the price table", () => {
    expect(estimateCall("glm-4.7-flash", 1, 1)).toMatchObject({ usd: 0, free: true, status: "free" });
    expect(estimateCall("glm-4.7-flash-new-tier", 1, 1)).toMatchObject({ usd: null, free: false });
    expect(estimateCall("missing-model", 1, 1)).toMatchObject({ usd: null, free: false });
  });
  it("distinguishes paid zero usage and tiny positive estimates from free pricing", () => {
    expect(estimateCall("cheap", 0, 0, pricer)).toMatchObject({ usd: 0, free: false, status: "estimated", upperBoundUsd: null });
    expect(estimateCall("tiny", 1, 0, () => ({ inputPerM: 0.1, outputPerM: 0 }))).toMatchObject({ usd: 0.000001, free: false });
  });
  it.each([-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])("refuses invalid token counts %s", (n) => {
    expect(estimateCall("cheap", n, 1, pricer).usd).toBeNull();
    expect(estimateFanout(["cheap"], 1, 1, { synthesizerId: "cheap", synthesisOutputTokens: n }, pricer).totalUsd).toBeNull();
  });
  it("withholds incomplete, empty and overflowing totals, preserving known legs", () => {
    const mixed = estimateFanout(["cheap", "missing"], 1000, 500, {}, pricer);
    expect(mixed.perModel[0].usd).toBe(0.002);
    for (const result of [
      mixed,
      estimateFanout([], 1, 1, {}, pricer),
      estimateFanout(["glm-flash"], 1, 1, { synthesizerId: "missing" }, pricer),
      estimateFanout(["cheap", "cheap"], Number.MAX_SAFE_INTEGER, 0, {}, pricer),
      estimateFanout(["cheap"], 1, 1, { synthesizerId: "" }, pricer),
    ]) {
      expect(result).toMatchObject({ totalUsd: null, anyPaid: true, status: "unknown", upperBoundUsd: null });
    }
  });
});

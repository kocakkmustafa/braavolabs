/**
 * BRA-335 PR-3: `netOfCounted` — what a step adds to the run total after the part of its row that the pass start already counted is taken out.
 * added = leg − min(portion, counted); never negative; an unreadable figure takes nothing out (the safe, over-counting side) and is reported.
 */
import { describe, it, expect, vi } from "vitest";

vi.mock("../../../lib/db", () => ({ prisma: {} }));
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { netOfCounted } from "../step-cost";

describe("netOfCounted", () => {
  it("f, P = S: the whole carried part is already counted: 0.5 − 0.4 = 0.1", () => { expect(netOfCounted(0.5, 0.4, 0.4)).toBeCloseTo(0.1, 9); });
  it("f, P > S: only the counted part comes out: 0.55 − min(0.45, 0.4) = 0.15", () => { expect(netOfCounted(0.55, 0.45, 0.4)).toBeCloseTo(0.15, 9); });
  it("g, S = 0: nothing was counted: C stays", () => { expect(netOfCounted(0.15, 0.15, 0)).toBeCloseTo(0.15, 9); });
  it("g, C < S: never negative", () => { expect(netOfCounted(0.1, 0.1, 0.2)).toBeCloseTo(0, 9); });
  it("d and e (portion 0 / absent): unchanged", () => {
    expect(netOfCounted(0.1, 0, 0.2)).toBeCloseTo(0.1, 9);
    expect(netOfCounted(0.1, undefined, 0.2)).toBeCloseTo(0.1, 9);
  });
  it("an unreadable counted amount (NaN, negative, undefined) takes nothing out and is reported", () => {
    const warn = vi.fn();
    expect(netOfCounted(0.5, 0.4, Number.NaN, warn)).toBeCloseTo(0.5, 9);
    expect(netOfCounted(0.5, 0.4, -1, warn)).toBeCloseTo(0.5, 9);
    expect(warn).toHaveBeenCalledTimes(2);
  });
  it("an unreadable portion takes nothing out", () => { expect(netOfCounted(0.5, Number.NaN, 0.4, vi.fn())).toBeCloseTo(0.5, 9); });
  it("never more than the leg itself (portion larger than the leg)", () => { expect(netOfCounted(0.3, 0.9, 0.9)).toBeCloseTo(0, 9); });
});

describe("netOfCounted: what is added is never negative (R5)", () => {
  it("portion 0 and a finite negative leg: 0, not the negative amount", () => { expect(netOfCounted(-0.5, 0, 0)).toBe(0); });
  it("portion absent and a negative leg: 0", () => { expect(netOfCounted(-0.5, undefined, undefined)).toBe(0); });
  it("NaN leg: 0", () => { expect(netOfCounted(Number.NaN, 0.2, 0.1)).toBe(0); expect(netOfCounted(Number.NaN, 0, 0)).toBe(0); });
  it("a negative leg with a readable portion: 0", () => { expect(netOfCounted(-0.2, 0.1, 0.1)).toBe(0); });
  it("an ordinary amount is unchanged", () => { expect(netOfCounted(0.25, 0, 0)).toBeCloseTo(0.25, 9); });
});

describe("startOfPassUsd: the one number a pass (and the retry gate) starts from (R4)", () => {
  const load = async () => (await import("../step-cost")) as unknown as { startOfPassUsd: (recorded: unknown, rowsUsd: number) => number };
  it("max(recorded total, sum of the rows)", async () => {
    const { startOfPassUsd } = await load();
    expect(startOfPassUsd(0.1, 0.5)).toBeCloseTo(0.5, 9);
    expect(startOfPassUsd(0.9, 0.3)).toBeCloseTo(0.9, 9);
  });
  it("an unreadable recorded total (null, NaN, negative, text) counts as 0", async () => {
    const { startOfPassUsd } = await load();
    expect(startOfPassUsd(null, 0.3)).toBeCloseTo(0.3, 9);
    expect(startOfPassUsd(Number.NaN, 0.3)).toBeCloseTo(0.3, 9);
    expect(startOfPassUsd(-1, 0.3)).toBeCloseTo(0.3, 9);
    expect(startOfPassUsd("x", 0)).toBe(0);
  });
  it("a Decimal-like recorded total is read through Number()", async () => {
    const { startOfPassUsd } = await load();
    expect(startOfPassUsd({ toString: () => "0.7" }, 0.2)).toBeCloseTo(0.7, 9);
  });
});

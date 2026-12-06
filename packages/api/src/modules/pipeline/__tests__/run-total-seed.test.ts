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

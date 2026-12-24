import { describe, expect, it, vi } from "vitest";
import { firstFetchUse } from "../fetch-once";

const store = () => {
  const kept = new Map<string, number>();
  return { kept, set: vi.fn(async (name: string, _value: string, _px: "PX", ttl: number, _nx: "NX") =>
    kept.has(name) ? null : (kept.set(name, ttl), "OK")) };
};

describe("one use of a signed fetch", () => {
  it("is true once for a statement, and never keeps the statement itself", async () => {
    const s = store();
    expect(await firstFetchUse("fetch one", s)).toBe(true);
    expect(await firstFetchUse("fetch one", s)).toBe(false);
    expect(await firstFetchUse("fetch two", s)).toBe(true);
    expect([...s.kept.keys()].join()).not.toContain("fetch one");
    // Longer than a proof stays fresh, in both directions of the clock.
    const { freshness } = await import("../executor-contract");
    for (const ttl of s.kept.values()) expect(ttl).toBeGreaterThan(freshness.pastMs + freshness.futureMs);
  });

  it("two at the same moment: one of them", async () => {
    const s = store();
    expect((await Promise.all([firstFetchUse("same", s), firstFetchUse("same", s)])).filter(Boolean)).toHaveLength(1);
  });

  it("releases nothing when the store fails or does not answer", async () => {
    expect(await firstFetchUse("down", { set: async () => { throw new Error("down"); } })).toBe(false);
    vi.useFakeTimers();
    try {
      const silent = firstFetchUse("silent", { set: () => new Promise(() => {}) });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await silent).toBe(false);
    } finally { vi.useRealTimers(); }
  });
});

import { describe, expect, it, vi } from "vitest";

vi.mock("../../lib/db", () => ({ tenantTx: vi.fn() }));
import { runWithTenant, runWithoutTenant } from "../../lib/tenant-context";
import { matchSeatEntitlement, readSeatEntitlement, type LedgerRow, grantingTeamStreams, payingStreams, teamSince } from "./entitlement-match";
import { countedRows, refusesTestTeam } from "../billing/test-purchases";

const now = new Date("2027-01-15T00:00:00Z");
const day = 86_400_000;
const at = (offsetDays: number) => new Date(now.getTime() + offsetDays * day);
let n = 0;
function row(over: Partial<LedgerRow> & Pick<LedgerRow, "type">): LedgerRow {
  n += 1;
  return {
    id: `e${String(n).padStart(4, "0")}`, tenantId: "t", source: "stripe", streamId: "sub_1",
    sourceTimestamp: at(-30 + n / 1000), planTier: null, expiresAt: null, autoRenew: true, ...over,
  };
}
const buy = (over: Partial<LedgerRow> = {}) =>
  row({ type: "purchase", planTier: "TEAM", expiresAt: at(15), ...over });
const match = (rows: LedgerRow[], over: Partial<Parameters<typeof matchSeatEntitlement>[0]> = {}) =>
  matchSeatEntitlement({
    tenantId: "t", rows, persistedPlan: "MANUAL_REVIEW", capacity: 2, assigned: ["a", "b", "c"], now, seatPriceUsd: 39, ...over,
  });

describe("Team seat, term and past entitlement match", () => {
  it("shows no price without a configured one", () => {
    expect(match([buy()], { seatPriceUsd: null }).monthlyUsdEstimate).toBeNull();
    expect(match([buy()], { seatPriceUsd: undefined }).monthlyUsdEstimate).toBeNull();
  });
  it("suspends nobody and adds nobody while the bought number is unknown", () => {
    expect(match([buy()], { capacity: null })).toMatchObject({ state: "team-active", active: ["a", "b", "c"], suspended: [], canAssign: false });
    expect(match([], { capacity: null })).toMatchObject({ state: "not-team", active: [], suspended: ["a", "b", "c"] });
  });
  it("names only the subscriptions that grant Team now", () => {
    expect(grantingTeamStreams("t", [buy()], now)).toEqual([{ source: "stripe", streamId: "sub_1" }]);
    expect(grantingTeamStreams("t", [buy()], at(400))).toEqual([]);
  });

  it("keeps seats up to capacity in assignment order under a renewing Team term", () => {
    const m = match([buy()]);
    expect(m).toMatchObject({
      state: "team-active", tier: "TEAM", canAssign: false,
      active: ["a", "b"], suspended: ["c"], monthlyUsdEstimate: 78,
      term: { source: "stripe", streamId: "sub_1", endsAt: at(15), renews: true },
    });
    expect(match([buy()], { assigned: ["a"] }).canAssign).toBe(true);
  });

  it("keeps a cancelled term usable until it ends, then suspends every seat", () => {
    const rows = [buy(), row({ type: "cancel" })];
    expect(match(rows, { assigned: ["a"] })).toMatchObject({
      state: "team-ending", canAssign: true, active: ["a"], term: { renews: false, endsAt: at(15) },
    });
    const after = match(rows, { now: at(16) });
    expect(after).toMatchObject({
      state: "not-team", tier: "MANUAL_REVIEW", term: null, canAssign: false,
      active: [], suspended: ["a", "b", "c"], monthlyUsdEstimate: 0,
    });
  });

  it("keeps existing seats but blocks new ones during payment grace", () => {
    const m = match([buy(), row({ type: "grace", autoRenew: true })], { assigned: ["a"] });
    expect(m).toMatchObject({ state: "team-grace", canAssign: false, active: ["a"], suspended: [] });
  });

  it("lets every seat rest during payment grace with NO_PAYMENT_GRACE, and the subscription pays for nothing then", () => {
    vi.stubEnv("NO_PAYMENT_GRACE", "true");
    try {
      const change = [buy(), row({ type: "grace", autoRenew: true, expiresAt: at(15) })];
      expect(match(change)).toMatchObject({ state: "team-active", active: ["a", "b"] }); // only a change may be unpaid
      const unpaid = [...change, row({ type: "period_unpaid", expiresAt: at(15) })];
      expect(match(unpaid)).toMatchObject({ state: "not-team", active: [], suspended: ["a", "b", "c"], canAssign: false });
      expect([payingStreams("t", unpaid, now), grantingTeamStreams("t", unpaid, now)]).toEqual([[], []]);
      expect(match([...unpaid, row({ type: "renewal", planTier: "TEAM", expiresAt: at(45) })])).toMatchObject({ state: "team-active", active: ["a", "b"] });
    } finally { vi.unstubAllEnvs(); }
  });

  it.each(["refund", "revoke"] as const)("suspends seats after %s and restores the same seats later", type => {
    const ended = [buy(), row({ type })];
    expect(match(ended)).toMatchObject({ state: "not-team", active: [], past: { streams: 1, endedStreams: 1 } });
    const restored = [...ended, row({ type: "restore", planTier: "TEAM", expiresAt: at(40) })];
    expect(match(restored)).toMatchObject({ state: "team-active", active: ["a", "b"], term: { endsAt: at(40) } });
  });

  it("is independent of ledger arrival order", () => {
    const rows = [buy(), row({ type: "cancel" }), row({ type: "renewal", planTier: "TEAM", expiresAt: at(45) })];
    expect(match([...rows].reverse())).toEqual(match(rows));
    expect(match(rows).term).toMatchObject({ endsAt: at(45), renews: true });
  });

  it("lets a concurrent Team stream govern over an Individual one and survive its loss", () => {
    const individual = buy({ source: "apple", streamId: "otx_1", planTier: "INDIVIDUAL", expiresAt: at(60) });
    const team = buy({ streamId: "sub_2" });
    expect(match([individual, team])).toMatchObject({ state: "team-active", term: { streamId: "sub_2" } });
    const lost = [individual, team, row({ type: "revoke", streamId: "sub_2" })];
    expect(match(lost)).toMatchObject({ state: "not-team", tier: "INDIVIDUAL", active: [], past: { streams: 2, endedStreams: 1 } });
  });

  it("reports a renewing Team term even when a cancelled Team stream ending later governs", () => {
    const renewing = buy({ expiresAt: at(5) });
    const cancelled = buy({ source: "apple", streamId: "otx_2", expiresAt: at(20), autoRenew: false });
    expect(match([renewing, cancelled])).toMatchObject({ state: "team-active", term: { streamId: "otx_2", renews: true } });
    expect(match([renewing, cancelled], { now: at(6) })).toMatchObject({ state: "team-ending", term: { renews: false } });
  });

  it("treats unknown source or event values as the paid gate does instead of failing", () => {
    expect(match([buy(), row({ type: "upgrade" })]).state).toBe("team-active");
    expect(match([buy({ source: "paypal", streamId: "x" })]).state).toBe("team-active");
  });

  it("maps a historical PRO entitlement in the ledger to Team", () => {
    expect(match([buy({ planTier: "PRO" })])).toMatchObject({ state: "team-active", tier: "TEAM" });
  });

  it("uses the legacy plan only without ledger history and never invents a term", () => {
    expect(match([], { persistedPlan: "PRO" })).toMatchObject({
      state: "team-legacy", tier: "TEAM", term: null, canAssign: false,
      active: ["a", "b"], suspended: ["c"], past: { streams: 0, legacyPlanMapped: true },
    });
    expect(match([], { persistedPlan: "BUSINESS" })).toMatchObject({ state: "not-team", tier: "MANUAL_REVIEW" });
    expect(match([], { persistedPlan: null })).toMatchObject({ state: "not-team", past: { legacyPlanMapped: false } });
    // Ledger history wins over the persisted plan once it exists.
    expect(match([buy({ planTier: "INDIVIDUAL" })], { persistedPlan: "TEAM" }).state).toBe("not-team");
  });

  it("dates Team by the store's day of purchase, and by our own row only after a proven Individual time", () => {
    const since = (rows: LedgerRow[], bought: Date | null) => teamSince(rows, "stripe", "sub_1", bought);
    const team = buy({ sourceTimestamp: at(-1) });
    expect(since([team], at(-90))).toEqual(at(-90)); // an old purchase, restored yesterday
    expect(since([team], at(0))).toEqual(at(-1));
    expect(since([team], null)).toBeNull();
    expect(since([team], new Date(NaN))).toBeNull();
    expect(since([], at(-90))).toBeNull();
    expect(since([buy({ planTier: "CREATOR", sourceTimestamp: at(-40) }), team], at(-90))).toEqual(at(-1));
    // Later, elsewhere, or a plan nobody can place proves nothing.
    expect(since([buy({ planTier: "INDIVIDUAL", sourceTimestamp: at(0) }), team], at(-90))).toEqual(at(-90));
    expect(since([buy({ planTier: "INDIVIDUAL", sourceTimestamp: at(-40), streamId: "sub_2" }), team], at(-90))).toEqual(at(-90));
    expect(since([buy({ planTier: "BUSINESS", sourceTimestamp: at(-40) }), team], at(-90))).toEqual(at(-90));
  });

  it("knows whether a plan is being paid, whatever plan it is", () => {
    const paysByLedger = (...args: Parameters<typeof payingStreams>) => payingStreams(...args).length > 0;
    expect(paysByLedger("t", [], now)).toBe(false);
    for (const planTier of ["TEAM", "INDIVIDUAL", "BUSINESS"]) expect(paysByLedger("t", [buy({ planTier })], now)).toBe(true);
    expect(paysByLedger("t", [buy()], at(16))).toBe(false);
    expect(paysByLedger("t", [buy(), row({ type: "refund" })], now)).toBe(false);
  });

  it("leaves a store's test purchase out of Team, except in the named workspaces and while the switch is off", () => {
    const test = [buy({ source: "apple", streamId: "x", storeEnvironment: "sandbox" })];
    const old = [buy({ source: "apple", streamId: "x", storeEnvironment: null })];
    try {
      vi.stubEnv("TEAM_SEATS", "");
      expect(countedRows("t", test)).toBe(test);
      expect(match(test).state).toBe("team-active");
      vi.stubEnv("TEAM_SEATS", "true");
      // Neither the rows nor the plan they once wrote count.
      expect(match(test, { persistedPlan: "TEAM" })).toMatchObject({ state: "not-team", active: [] });
      expect(match([...test, buy({ streamId: "sub_2" })]).state).toBe("team-active");
      expect(match(old).state).toBe("team-active");
      expect(match([buy({ storeEnvironment: "production" })]).state).toBe("team-active");
      // A tester who pays for real later keeps the real purchase.
      expect(match([...test, buy({ source: "apple", streamId: "x", storeEnvironment: "production" })]).state).toBe("team-active");
      // One marked row marks the subscription; its other plan stays.
      expect(match([...old, ...test]).state).toBe("not-team");
      expect(match([buy({ planTier: "INDIVIDUAL", storeEnvironment: "sandbox" })]).tier).toBe("INDIVIDUAL");
      expect(refusesTestTeam("t", "other")).toBe(true);
      vi.stubEnv("TEAM_SEATS_REVIEW_TENANTS", "a, t");
      expect(match(test).state).toBe("team-active");
      expect(refusesTestTeam("tt", "sandbox")).toBe(true);
    } finally { vi.unstubAllEnvs(); }
  });

  it("honors zero capacity", () => {
    expect(match([buy()], { capacity: 0 })).toMatchObject({ canAssign: false, active: [], suspended: ["a", "b", "c"] });
  });

  it("rejects foreign rows, unknown sources or types, bad capacity, bad seats and bad time", () => {
    expect(() => match([buy({ tenantId: "other" })])).toThrow();
    for (const capacity of [-1, 1.5, Infinity, NaN]) expect(() => match([], { capacity })).toThrow();
    expect(() => match([], { assigned: ["a", "a"] })).toThrow();
    expect(() => match([], { assigned: [" a"] })).toThrow();
    expect(() => match([], { tenantId: "" })).toThrow();
    expect(() => match([], { now: new Date(NaN) })).toThrow();
  });

  it("does not mutate the caller's seat list", () => {
    const assigned = ["a", "b", "c"];
    match([buy()], { assigned, capacity: 1 }).active.push("x");
    expect(assigned).toEqual(["a", "b", "c"]);
  });

  it("refuses the database read outside this tenant's own context before touching the database", async () => {
    const seats = { capacity: 1, assigned: [] };
    await expect(readSeatEntitlement("t", seats)).rejects.toThrow(/context/);
    await expect(runWithTenant("other", () => readSeatEntitlement("t", seats))).rejects.toThrow(/context/);
    await expect(runWithoutTenant("test", () => readSeatEntitlement("t", seats))).rejects.toThrow(/context/);
  });
});

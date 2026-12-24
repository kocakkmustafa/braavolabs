import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ open: new Set<string>(), sessionOpen: new Set<string>(), fail: false, listed: 0 }));
vi.mock("./db", () => {
  const first = (set: Set<string>) => vi.fn(async ({ where }: any) => (where.state === "open" && set.has(where.tenantId) ? { callId: "c" } : null));
  const tx = { spendHold: { findMany: vi.fn(async () => []), findFirst: first(db.open) }, spendSessionHold: { findFirst: first(db.sessionOpen) } };
  return {
    prisma: { tenant: { findMany: vi.fn(async () => { db.listed++; if (db.fail) throw new Error("database away"); return [{ id: "a" }, { id: "b" }]; }) } },
    tenantTx: (fn: any) => fn(tx),
  };
});
vi.mock("../config/env", () => ({ env: {} }));
vi.mock("./logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("./session-hold-store", () => ({ sweepSessionHolds: vi.fn(async () => 0) }));

const { HOLD_SETTLEMENT_INTERVAL_MS, initHoldSettlement, stopHoldSettlement } = await import("./hold-settlement");
const hour = () => vi.advanceTimersByTimeAsync(HOLD_SETTLEMENT_INTERVAL_MS);

describe("hold settlement timer", () => {
  beforeEach(() => { vi.useFakeTimers(); db.open.clear(); db.sessionOpen.clear(); db.fail = false; db.listed = 0; });
  afterEach(() => { stopHoldSettlement(); vi.useRealTimers(); vi.unstubAllEnvs(); });

  it("keeps ticking while the cap is on", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    initHoldSettlement();
    await hour(); await hour(); await hour();
    expect(db.listed).toBe(3);
  });

  it("with the cap off and nothing open it looks once and stops", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "");
    initHoldSettlement();
    expect(db.listed).toBe(0); // no work at the start of the server
    await hour();
    const looked = db.listed;
    await hour(); await hour();
    expect(db.listed).toBe(looked);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["open", "sessionOpen"] as const)("with the cap off it goes on until the last hold is closed (%s)", async (kind) => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "false");
    db[kind].add("b"); // the second tenant: one tenant without holds must not end it
    initHoldSettlement();
    await hour(); await hour();
    expect(vi.getTimerCount()).toBe(1);
    db[kind].clear();
    await hour();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a failed look does not end it", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "");
    db.fail = true;
    initHoldSettlement();
    await hour();
    expect(vi.getTimerCount()).toBe(1);
    db.fail = false;
    await hour();
    expect(vi.getTimerCount()).toBe(0);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ open: new Set<string>(), sessionOpen: new Set<string>(), fail: false, listed: 0, broken: "", tenants: [{ id: "a" }, { id: "b" }] }));
vi.mock("./db", () => {
  const first = (set: Set<string>) => vi.fn(async ({ where }: any) => { if (where.tenantId === db.broken) throw new Error("unreadable"); return (where.state === "open" && set.has(where.tenantId) ? { callId: "c" } : null); });
  const tx = { spendHold: { findMany: vi.fn(async () => []), findFirst: first(db.open) }, spendSessionHold: { findFirst: first(db.sessionOpen) } };
  return {
    prisma: { tenant: { findMany: vi.fn(async ({ where, cursor, take }: any) => {
      db.listed++;
      if (db.fail) throw new Error("database away");
      return db.tenants.filter(t => (!where?.id?.gt || t.id > where.id.gt) && (!cursor || t.id > cursor.id)).slice(0, take);
    }) } },
    tenantTx: (fn: any) => fn(tx),
  };
});
vi.mock("../config/env", () => ({ env: {} }));
vi.mock("./logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("./session-hold-store", () => ({ sweepSessionHolds: vi.fn(async () => 0) }));

const { anyOpenHold, HOLD_SETTLEMENT_INTERVAL_MS, initHoldSettlement, stopHoldSettlement } = await import("./hold-settlement");
const { sweepSessionHolds } = await import("./session-hold-store");
const sweeps = () => vi.mocked(sweepSessionHolds).mock.calls.length; // one per tenant and sweep
const hour = () => vi.advanceTimersByTimeAsync(HOLD_SETTLEMENT_INTERVAL_MS);

describe("hold settlement timer", () => {
  beforeEach(() => { vi.useFakeTimers(); db.open.clear(); db.sessionOpen.clear(); db.fail = false; db.listed = 0; db.broken = ""; db.tenants = [{ id: "a" }, { id: "b" }]; vi.clearAllMocks(); });
  afterEach(() => { stopHoldSettlement(); vi.useRealTimers(); vi.unstubAllEnvs(); });

  it("keeps ticking while the cap is on", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    initHoldSettlement();
    await hour(); await hour(); await hour();
    expect(db.listed).toBe(3);
  });

  it("with the cap off and nothing open it only looks; a hold opened later is still swept", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "");
    initHoldSettlement();
    expect(db.listed).toBe(0); // no work at the start of the server
    await hour();
    expect([db.listed, sweeps()]).toEqual([1, 0]);
    db.open.add("a"); // for example by a worker that still has the cap on
    await hour();
    expect(sweeps()).toBe(2); // both tenants
  });

  it.each(["open", "sessionOpen"] as const)("with the cap off it sweeps until the last hold is closed (%s)", async (kind) => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "false");
    db[kind].add("b"); // the second tenant: one tenant without holds must not end it
    initHoldSettlement();
    await hour(); await hour();
    expect(sweeps()).toBe(4);
    db[kind].clear();
    await hour();
    expect(sweeps()).toBe(4);
  });

  it("a failed look does not end it", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "");
    db.fail = true;
    initHoldSettlement();
    await hour();
    db.fail = false;
    db.open.add("a");
    await hour();
    expect(sweeps()).toBe(2);
  });

  it("one tenant that cannot be read does not keep the others from the sweep", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "");
    db.broken = "a";
    initHoldSettlement();
    await hour();
    expect(sweeps()).toBe(2);
  });

  it("looks past the first page of tenants", async () => {
    db.tenants = Array.from({ length: 501 }, (_, i) => ({ id: `t${String(i).padStart(4, "0")}` }));
    db.open.add("t0500");
    expect(await anyOpenHold()).toBe(true);
    db.open.clear();
    expect(await anyOpenHold()).toBe(false);
  });
});

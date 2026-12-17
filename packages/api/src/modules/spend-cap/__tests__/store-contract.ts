import { describe, expect, it } from "vitest";
import { type Call, type Hold, type SpendStore, reserve, resolveHold } from "../reservation";

export type Committed = {
  open: bigint;
  spent: bigint;
  postings: number;
  holds: readonly (Hold & { callId: string })[];
};

/**
 * One disposable company per scenario, sole cap 10000 micro USD, no previous charges.
 * Seed authorized A and B on separate runs, C on A's run. Distinct call IDs and
 * server bindings, maximum 6000 each. No external I/O. Use actual DB transactions.
 */
export interface SpendFixture {
  store: SpendStore;
  calls: readonly Call[];
  // New committed snapshot from storage, never from transition responses or caches.
  read(): Promise<Committed>;
  // Run both on independent sessions, rendezvous before locks, return in input order.
  // Bound the wait and drain both transactions even on failure before disposing.
  race<L, R>(left: () => Promise<L>, right: () => Promise<R>): Promise<readonly [L, R]>;
  stop(call: Call): Promise<void>; // Commit a run Stop, not a no-charge receipt.
  // Return a counter of actual injected failures after writes, before commit.
  // Count the observed fault, not arming the hook or catching an unrelated error.
  failNext(action: "reserve" | "resolve"): Promise<() => number>;
  dispose(): Promise<void>;
}

const final = { kind: "final", actual: 3000n } as const;
const cancel = { kind: "proven-no-charge" } as const;

// Compare persisted identity, exposure and actuals independently of the returned decisions.
export function checkCommitted(snapshot: Committed, call?: Call, state: Hold["state"] = "open") {
  const settled = state === "settled";
  expect(snapshot.open).toBe(call && state === "open" ? 6000n : 0n);
  expect(snapshot.spent).toBe(settled ? final.actual : 0n);
  expect(snapshot.postings).toBe(settled ? 1 : 0);
  expect(snapshot.holds).toHaveLength(call ? 1 : 0);
  if (call) {
    const [hold] = snapshot.holds;
    expect(hold).toMatchObject({ callId: call.callId, binding: call.binding, state, maximum: 6000n });
    expect(hold.actual).toBe(settled ? final.actual : undefined);
  }
}

async function open(f: SpendFixture) {
  const [a] = f.calls;
  expect((await reserve(f.store, a)).decision).toBe("allow");
  checkCommitted(await f.read(), a);
  return a;
}

export const spendStoreScenarios = {
  async sharedCompany(f: SpendFixture) {
    const [a, b] = f.calls;
    const results = await f.race(
      () => reserve(f.store, a),
      () => reserve(f.store, b),
    );
    expect(results.map((r) => r.reason).sort()).toEqual(["company", "reserved"]);
    checkCommitted(await f.read(), results[0].decision === "allow" ? a : b);
  },
  async sameCall(f: SpendFixture) {
    const [a] = f.calls;
    const attempt = () => reserve(f.store, a);
    const results = await f.race(attempt, attempt);
    expect(results.map((r) => r.reason).sort()).toEqual(["duplicate", "reserved"]);
    checkCommitted(await f.read(), a);
  },
  async unstoppedControl(f: SpendFixture) {
    const a = await open(f);
    expect(await resolveHold(f.store, a, final)).toBe("settled");
    checkCommitted(await f.read(), a, "settled");
    expect((await reserve(f.store, f.calls[2])).decision).toBe("allow");
    const snapshot = await f.read();
    expect(snapshot.open).toBe(6000n);
    expect(snapshot.spent).toBe(final.actual);
    expect(snapshot.postings).toBe(1);
    expect(snapshot.holds).toHaveLength(2);
    expect(snapshot.holds).toContainEqual(
      expect.objectContaining({ callId: f.calls[2].callId, binding: f.calls[2].binding, state: "open", maximum: 6000n }),
    );
  },
  async stoppedLateCharge(f: SpendFixture) {
    const a = await open(f);
    await f.stop(a);
    checkCommitted(await f.read(), a);
    expect((await reserve(f.store, f.calls[1])).reason).toBe("company");
    const reconcile = () => resolveHold(f.store, a, final);
    expect([...(await f.race(reconcile, reconcile))].sort()).toEqual(["duplicate", "settled"]);
    // There is room again. Stop, not the company ceiling, must reject C.
    expect((await reserve(f.store, f.calls[2])).reason).toBe("forbidden");
    checkCommitted(await f.read(), a, "settled");
  },
  async stopDuringSettlement(f: SpendFixture) {
    const a = await open(f);
    const [, result] = await f.race(
      () => f.stop(a),
      () => resolveHold(f.store, a, final),
    );
    expect(result).toBe("settled");
    expect((await reserve(f.store, f.calls[2])).reason).toBe("forbidden");
    checkCommitted(await f.read(), a, "settled");
  },
  async contradictoryReceipts(f: SpendFixture) {
    const a = await open(f);
    const [left, right] = await f.race(
      () => resolveHold(f.store, a, cancel),
      () => resolveHold(f.store, a, final),
    );
    expect([
      ["cancelled", "conflict"],
      ["conflict", "settled"],
    ]).toContainEqual([left, right]);
    checkCommitted(await f.read(), a, left === "cancelled" ? "cancelled" : "settled");
  },
  async reserveRollback(f: SpendFixture) {
    const failures = await f.failNext("reserve");
    expect((await reserve(f.store, f.calls[0])).reason).toBe("unavailable");
    expect(failures()).toBe(1);
    checkCommitted(await f.read());
    await open(f);
  },
  async settlementRollback(f: SpendFixture) {
    const a = await open(f);
    const failures = await f.failNext("resolve");
    expect(await resolveHold(f.store, a, final)).toBe("unknown");
    expect(failures()).toBe(1);
    checkCommitted(await f.read(), a);
    expect((await reserve(f.store, f.calls[1])).reason).toBe("company");
    expect(await resolveHold(f.store, a, final)).toBe("settled");
    checkCommitted(await f.read(), a, "settled");
  },
};

export function registerSpendStoreContract(setup: () => Promise<SpendFixture>) {
  describe("SpendStore durable transaction contract", () => {
    for (const [name, scenario] of Object.entries(spendStoreScenarios)) {
      it(name, async () => {
        const fixture = await setup();
        try {
          const calls = fixture.calls.slice(0, 3);
          expect(new Set(calls.map((c) => c.callId)).size).toBe(3);
          expect(new Set(calls.map((c) => c.binding)).size).toBe(3);
          expect(new Set(calls.map((c) => c.tenantId)).size).toBe(1);
          checkCommitted(await fixture.read());
          await scenario(fixture);
        } finally {
          await fixture.dispose();
        }
      }, 30000);
    }
  });
}

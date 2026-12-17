import { expect, it } from "vitest";
import { type Balance, type Hold, type Scope, type SpendStore, reserve, resolveHold, scopes } from "./reservation";

const key = { tenantId: "tenant", callId: "a", binding: "fingerprint" };
const other = { ...key, callId: "b" };
const final = { kind: "final", actual: 3n } as const;
const cancel = { kind: "proven-no-charge" } as const;

// Single-tenant shared scopes. Model a serialized commit, not database lock proof.
function fixture(scope: Scope = "company", limit: bigint | null = 10n) {
  const holds = new Map<string, Hold>();
  const config = { authorized: true, maximum: 6n as bigint | null, spent: 4n, loseReply: false };
  let tail = Promise.resolve();
  const store: SpendStore = {
    transact(call, action, transition) {
      const transaction = tail.then(async () => {
        const open = [...holds.values()].reduce((n, h) => n + (h.state === "open" ? h.maximum : 0n), 0n);
        const balances = Object.fromEntries(
          scopes.map((s) => [s, { spent: config.spent, open, limit: s === scope ? limit : null }]),
        ) as Record<Scope, Balance>;
        await Promise.resolve();
        const { result, write } = transition({
          ...config,
          authorized: config.authorized && call.tenantId === key.tenantId,
          balances,
          prior: holds.get(call.callId) ?? null,
        });
        if (write) {
          holds.set(call.callId, write);
          if (action === "resolve") config.spent += write.actual ?? 0n;
        }
        if (config.loseReply) throw Error("after commit");
        return result;
      });
      tail = transaction.then(
        () => {},
        () => {},
      );
      return transaction;
    },
  };
  return { store, config, holds };
}

it.each(scopes)("honors exact %s ceiling, then counts open exposure", async (scope) => {
  const { store, config } = fixture(scope);
  expect(await reserve(store, key)).toEqual({ version: "spend-cap.v1", decision: "allow", reason: "reserved", maxMicroUsd: "6" });
  config.maximum = 1n;
  expect(await reserve(store, other)).toMatchObject({ decision: "deny", reason: scope });
});
it.each([0n, 9n])("rejects %s without a write", async (limit) => {
  const { store, holds } = fixture("agent", limit);
  expect((await reserve(store, key)).reason).toBe("agent");
  expect(holds.size).toBe(0);
});
it("serializes contenders and retries", async () => {
  const { store, holds } = fixture();
  const results = await Promise.all([key, other, key].map((k) => reserve(store, k)));
  expect(results.map((r) => r.reason)).toEqual(["reserved", "company", "duplicate"]);
  expect(holds.size).toBe(1);
});
it("rejects foreign or changed calls and revoked authority", async () => {
  const { store, config } = fixture();
  expect((await reserve(store, { ...key, tenantId: "foreign" })).reason).toBe("forbidden");
  await reserve(store, key);
  expect((await reserve(store, { ...key, binding: "changed" })).reason).toBe("conflict");
  config.authorized = false;
  expect(await resolveHold(store, key, cancel)).toBe("conflict");
  expect((await reserve(store, other)).reason).toBe("forbidden");
});
it.each([null, 0n, -1n])("blocks unknown or invalid maximum %s", async (maximum) => {
  const { store, config, holds } = fixture();
  config.maximum = maximum;
  expect((await reserve(store, key)).decision).toBe("unknown");
  expect(holds.size).toBe(0);
});
it("fails closed on invalid accounting", async () => {
  const { store } = fixture("project", -1n);
  expect((await reserve(store, key)).reason).toBe("incomplete");
});
it("keeps uncertain charges covered and cancels once on proof", async () => {
  const { store, config } = fixture();
  config.loseReply = true;
  expect((await reserve(store, key)).reason).toBe("unavailable");
  config.loseReply = false;
  expect((await reserve(store, key)).reason).toBe("duplicate");
  expect(await resolveHold(store, key, { kind: "final", actual: -1n })).toBe("unknown");
  expect((await reserve(store, other)).decision).toBe("deny");
  expect(await resolveHold(store, key, cancel)).toBe("cancelled");
  expect(await resolveHold(store, key, cancel)).toBe("duplicate");
  expect((await reserve(store, other)).decision).toBe("allow");
});
it("replaces hold with actual once and rejects conflicting receipts", async () => {
  const { store, config } = fixture();
  await reserve(store, key);
  expect(await Promise.all([final, final, cancel].map((r) => resolveHold(store, key, r)))).toEqual(["settled", "duplicate", "conflict"]);
  expect(config.spent).toBe(7n);
  config.maximum = 3n;
  expect((await reserve(store, other)).decision).toBe("allow");
});
it("records the entire anomalous charge", async () => {
  const { store, config } = fixture();
  await reserve(store, key);
  expect(await resolveHold(store, key, { kind: "final", actual: 9n })).toBe("overrun");
  expect(config.spent).toBe(13n);
});
it("replays the breach after a lost settlement reply without posting twice", async () => {
  const { store, config } = fixture();
  await reserve(store, key);
  const receipt = { kind: "final", actual: 9n } as const;
  config.loseReply = true;
  expect(await resolveHold(store, key, receipt)).toBe("unknown");
  config.loseReply = false;
  expect(await resolveHold(store, key, receipt)).toBe("overrun");
  expect(await resolveHold(store, key, final)).toBe("conflict");
  expect(config.spent).toBe(13n);
});

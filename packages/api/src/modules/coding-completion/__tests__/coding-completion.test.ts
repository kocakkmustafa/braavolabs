import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";

// The service imports the executor flag only; keep the database module out.
vi.mock("../../run/executor-dispatch", () => ({ executorContractEnabled: () => false }));
import {
  completionKey, completionStatement, parseCompletionKey, receiptTtlMs, type Actor, type Outcome,
} from "../contract";
import { attestCompletion, deliverCompletion, lookupCompletion } from "../service";
import { statement as executorStatement } from "../../run/executor-contract";
import { memoryStore } from "./memory-store";

const actor: Actor = { tenantId: "tenant-a", userId: "11111111-1111-4111-8111-111111111111" };
const other: Actor = { tenantId: "tenant-b", userId: "22222222-2222-4222-8222-222222222222" };
const pc1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const pc2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const workHash = createHash("sha256").update("closure", "utf8").digest("hex");

async function keyPair() {
  const k = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", k.publicKey)).toString("hex");
  const sign = async (input: string) => Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" },
    k.privateKey, new TextEncoder().encode(input))).toString("base64url");
  return { publicKey, sign };
}

async function fixture() {
  let now = 1_800_000_000_000;
  const clock = () => now;
  const mem = memoryStore(clock);
  const k1 = await keyPair();
  const k2 = await keyPair();
  mem.enroll(actor, pc1, "k1", k1.publicKey);
  mem.enroll(actor, pc2, "k2", k2.publicKey);
  const deps = { store: mem.store, now: clock };
  const keyFor = (device = pc1, run = "run_1", attempt = "att-1", account = actor.userId) =>
    completionKey({ account, device, run, attempt });
  const signer = (computerId: string) => (computerId === pc1 ? { keyId: "k1", k: k1 } : { keyId: "k2", k: k2 });
  async function attestBody(o: { key?: string; outcome?: Outcome; computerId?: string; as?: Actor; hash?: string; at?: number } = {}) {
    const computerId = o.computerId ?? pc1;
    const { keyId, k } = signer(computerId);
    const b = { key: o.key ?? keyFor(computerId), outcome: o.outcome ?? "completed" as Outcome, workHash: o.hash ?? workHash,
      computerId, keyId, issuedAtMs: o.at ?? now };
    return { ...b, signature: await k.sign(completionStatement.attest(o.as ?? actor, b)) };
  }
  async function deliverBody(key: string, receipt: string, o: { computerId?: string; as?: Actor; at?: number } = {}) {
    const computerId = o.computerId ?? pc1;
    const { keyId, k } = signer(computerId);
    const b = { key, receipt, computerId, keyId, issuedAtMs: o.at ?? now };
    return { ...b, signature: await k.sign(completionStatement.deliver(o.as ?? actor, b)) };
  }
  async function lookupBody(key: string, o: { computerId?: string; as?: Actor; at?: number } = {}) {
    const computerId = o.computerId ?? pc1;
    const { keyId, k } = signer(computerId);
    const b = { key, computerId, keyId, issuedAtMs: o.at ?? now };
    return { ...b, signature: await k.sign(completionStatement.lookup(o.as ?? actor, b)) };
  }
  const look = async (a: Actor, key: string, o: { computerId?: string; as?: Actor; at?: number } = {}) =>
    lookupCompletion(deps, a, await lookupBody(key, o));
  // A CompletionAuthority client exactly as the CLI drives it.
  const authority = (computerId = pc1) => ({
    current: () => ({ account: actor.userId, device: computerId, run: "run_1", attempt: "att-1" }),
    lookup: async (key: string): Promise<unknown> => lookupCompletion(deps, actor, await lookupBody(key, { computerId })),
    consumeOnce: async (key: string, receipt: string): Promise<unknown> =>
      deliverCompletion(deps, actor, await deliverBody(key, receipt, { computerId })),
  });
  return { mem, deps, keyFor, attestBody, deliverBody, lookupBody, look, authority, advance: (ms: number) => { now += ms; } };
}

// Verbatim logic of cli src/daemon/code-completion.ts (main b7b0b3b):
// the platform answers must satisfy this exact reader.
type Authority = { current(): { account: string; device: string; run: string; attempt: string };
  lookup(key: string): Promise<unknown>; consumeOnce(key: string, receipt: string): Promise<unknown> };
const valid = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(v);
function cliKey(a: Authority) {
  const { account, device, run, attempt } = a.current();
  const ids = [account, device, run, attempt];
  if (!ids.every(valid)) throw new Error("Invalid coding completion identity");
  return JSON.stringify(["coding-completion.v1", ...ids]);
}
function readReceipt(value: unknown, kind: string, key: string): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const fields = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(fields).length !== 3 || fields.kind?.value !== kind || fields.key?.value !== key) return;
  const receipt: unknown = fields.receipt?.value;
  if (valid(receipt)) return receipt;
}
async function notifyCompletion(a: Authority, key: string) {
  try {
    if (cliKey(a) !== key) return "unknown";
    const receipt = readReceipt(await a.lookup(key), "coding.completed.v1", key);
    if (!receipt) return "unknown";
    if (cliKey(a) !== key) return "unknown";
    const ack = await a.consumeOnce(key, receipt);
    if (readReceipt(ack, "coding.delivered.v1", key) === receipt && cliKey(a) === key) return "delivered";
  } catch { /* lost reply */ }
  return "unknown";
}

describe("completion key", () => {
  it("is the CLI's completionKey and parses only its canonical spelling", () => {
    const id = { account: actor.userId, device: pc1, run: "r", attempt: "a" };
    const key = completionKey(id);
    expect(key).toBe(JSON.stringify(["coding-completion.v1", actor.userId, pc1, "r", "a"]));
    expect(parseCompletionKey(key)).toEqual(id);
    for (const bad of [key.replace(",", ", "), JSON.stringify(["coding-completion.v2", "a", "b", "c", "d"]),
      JSON.stringify(["coding-completion.v1", "a", "b", "c"]), JSON.stringify(["coding-completion.v1", "a", "b", "c", "d e"]),
      JSON.stringify(["coding-completion.v1", "a", "b", "c", 1]), "{}", "not json", 5, null]) {
      expect(parseCompletionKey(bad)).toBeNull();
    }
  });

  it("never verifies an executor statement as a completion statement", () => {
    const exec = executorStatement.report(actor, { computerId: pc1, keyId: "k1", connectionId: pc2, assignmentId: pc2,
      sequence: 1, event: "end", issuedAtMs: 1 });
    const mine = completionStatement.attest(actor, { computerId: pc1, keyId: "k1", key: "k", outcome: "completed", workHash, issuedAtMs: 1 });
    expect(JSON.parse(exec)[0]).toBe("braavo.executor");
    expect(JSON.parse(mine)[0]).toBe("braavo.coding-completion");
    expect(completionStatement.deliver(actor, { computerId: pc1, keyId: "k1", key: "k", receipt: "r", issuedAtMs: 1 })).not.toBe(mine);
  });
});

describe("attestation", () => {
  it("records one terminal attestation and returns the server-made receipt", async () => {
    const f = await fixture();
    const out = await attestCompletion(f.deps, actor, await f.attestBody());
    expect(out?.outcome).toBe("completed");
    expect(out?.receipt).toEqual({ kind: "coding.completed.v1", key: f.keyFor(), receipt: expect.stringMatching(/^[A-Za-z0-9_-]{32}$/) });
    expect(f.mem.rows.size).toBe(1);
    expect(f.mem.audit.map(a => a.action)).toEqual(["coding.completion.attested"]);
    // Same statement again: idempotent, same receipt, no new row or audit.
    const again = await attestCompletion(f.deps, actor, await f.attestBody());
    expect(again?.receipt?.receipt).toBe(out?.receipt?.receipt);
    expect(f.mem.audit).toHaveLength(1);
  });

  it("refuses a different terminal statement for an attempt already attested", async () => {
    const f = await fixture();
    expect(await attestCompletion(f.deps, actor, await f.attestBody({ outcome: "failed" }))).toEqual({ outcome: "failed", receipt: null });
    expect(await attestCompletion(f.deps, actor, await f.attestBody({ outcome: "completed" }))).toBeNull();
    expect(await attestCompletion(f.deps, actor, await f.attestBody({ outcome: "failed", hash: "0".repeat(64) }))).toBeNull();
    // A second device cannot attest the same account/run/attempt.
    expect(await attestCompletion(f.deps, actor, await f.attestBody({ computerId: pc2, key: f.keyFor(pc2) }))).toBeNull();
    expect(f.mem.rows.size).toBe(1);
  });

  it("binds the key to the signer's own account and computer", async () => {
    const f = await fixture();
    expect(await attestCompletion(f.deps, actor, await f.attestBody({ key: f.keyFor(pc2) }))).toBeNull();
    expect(await attestCompletion(f.deps, actor, await f.attestBody({ key: f.keyFor(pc1, "run_1", "att-1", other.userId) }))).toBeNull();
    // Signed for another actor: the server rebuilds the statement with the token's actor.
    expect(await attestCompletion(f.deps, actor, await f.attestBody({ as: other }))).toBeNull();
    // Another tenant's token with the same body has no enrolled key.
    expect(await attestCompletion(f.deps, other, await f.attestBody())).toBeNull();
    expect(f.mem.rows.size).toBe(0);
  });

  it("refuses stale, future, tampered, revoked and malformed statements", async () => {
    const f = await fixture();
    expect(await attestCompletion(f.deps, actor, await f.attestBody({ at: 1_800_000_000_000 - 31_000 }))).toBeNull();
    expect(await attestCompletion(f.deps, actor, await f.attestBody({ at: 1_800_000_000_000 + 6_000 }))).toBeNull();
    const body = await f.attestBody();
    expect(await attestCompletion(f.deps, actor, { ...body, outcome: "failed" })).toBeNull();
    expect(await attestCompletion(f.deps, actor, { ...body, extra: 1 })).toBeNull();
    expect(await attestCompletion(f.deps, actor, { ...body, receipt: "chosen-by-client" })).toBeNull();
    f.mem.revoke(actor, pc1, "k1");
    expect(await attestCompletion(f.deps, actor, body)).toBeNull();
    expect(f.mem.rows.size).toBe(0);
  });
});

describe("lookup and consumeOnce through the CLI reader", () => {
  it("delivers once, then every client and replacement device sees unknown", async () => {
    const f = await fixture();
    await attestCompletion(f.deps, actor, await f.attestBody());
    const key = f.keyFor();
    expect(await notifyCompletion(f.authority(), key)).toBe("delivered");
    expect(await notifyCompletion(f.authority(), key)).toBe("unknown");
    expect(await notifyCompletion(f.authority(pc2), f.keyFor(pc2))).toBe("unknown");
    expect(f.mem.audit.filter(a => a.action === "coding.completion.delivered")).toHaveLength(1);
    const row = [...f.mem.rows.values()][0];
    expect(row.deliveredBy).toBe(pc1);
  });

  it("acknowledges at most once under concurrent consumes from two clients", async () => {
    const f = await fixture();
    const out = await attestCompletion(f.deps, actor, await f.attestBody());
    const receipt = out!.receipt!.receipt;
    const key = f.keyFor();
    const acks = await Promise.all([1, 2, 3].map(async () => deliverCompletion(f.deps, actor, await f.deliverBody(key, receipt))));
    expect(acks.filter(Boolean)).toEqual([{ kind: "coding.delivered.v1", key, receipt }]);
  });

  it("a lost acknowledgement spends the receipt; a replayed delivery gets no second ack", async () => {
    const f = await fixture();
    const out = await attestCompletion(f.deps, actor, await f.attestBody());
    const body = await f.deliverBody(f.keyFor(), out!.receipt!.receipt);
    expect(await deliverCompletion(f.deps, actor, body)).not.toBeNull();
    expect(await deliverCompletion(f.deps, actor, body)).toBeNull();
    expect(await f.look(actor, f.keyFor())).toBeNull();
  });

  it("returns nothing for a failed or abandoned attempt", async () => {
    for (const outcome of ["failed", "abandoned"] as const) {
      const f = await fixture();
      await attestCompletion(f.deps, actor, await f.attestBody({ outcome }));
      expect(await notifyCompletion(f.authority(), f.keyFor())).toBe("unknown");
    }
  });

  it("refuses another device, account, tenant, receipt or a revoked key", async () => {
    const f = await fixture();
    const out = await attestCompletion(f.deps, actor, await f.attestBody());
    const receipt = out!.receipt!.receipt;
    const key = f.keyFor();
    // Another enrolled device of the same account names its own key: no receipt, no delivery.
    expect(await f.look(actor, f.keyFor(pc2), { computerId: pc2 })).toBeNull();
    // Same account token, key naming pc1, but signed by pc2 or unsigned: no receipt.
    const forged = await f.lookupBody(key, { computerId: pc2 });
    expect(await lookupCompletion(f.deps, actor, { ...forged, computerId: pc1, keyId: "k1" })).toBeNull();
    expect(await lookupCompletion(f.deps, actor, { key })).toBeNull();
    expect(await f.look(actor, key, { at: 1_800_000_000_000 - 31_000 })).toBeNull();
    expect(await deliverCompletion(f.deps, actor, await f.deliverBody(f.keyFor(pc2), receipt, { computerId: pc2 }))).toBeNull();
    // Another tenant or account.
    expect(await f.look(other, key, { as: other })).toBeNull();
    expect(await f.look(actor, f.keyFor(pc1, "run_1", "att-1", other.userId))).toBeNull();
    expect(await deliverCompletion(f.deps, other, await f.deliverBody(key, receipt, { as: other }))).toBeNull();
    // Wrong receipt, signature for another statement.
    expect(await deliverCompletion(f.deps, actor, await f.deliverBody(key, "guessed_receipt"))).toBeNull();
    const signed = await f.deliverBody(key, receipt);
    expect(await deliverCompletion(f.deps, actor, { ...signed, receipt: "other_receipt" })).toBeNull();
    // Revoked between lookup and consume: identity rechecked at consume.
    expect(await f.look(actor, key)).toEqual({ kind: "coding.completed.v1", key, receipt });
    f.mem.revoke(actor, pc1, "k1");
    expect(await deliverCompletion(f.deps, actor, signed)).toBeNull();
    expect(await f.look(actor, key)).toBeNull();
    expect([...f.mem.rows.values()][0].deliveredAt).toBeNull();
  });

  it("the store itself rechecks the key: a revocation after the service check still refuses", async () => {
    const f = await fixture();
    const out = await attestCompletion(f.deps, actor, await f.attestBody());
    const body = await f.deliverBody(f.keyFor(), out!.receipt!.receipt);
    const racing = { ...f.mem.store, consume: async (a: Actor, q: Parameters<typeof f.mem.store.consume>[1]) => {
      f.mem.revoke(actor, pc1, "k1");
      return f.mem.store.consume(a, q);
    } };
    expect(await deliverCompletion({ ...f.deps, store: racing }, actor, body)).toBeNull();
    expect([...f.mem.rows.values()][0].deliveredAt).toBeNull();
  });

  it("refuses a consume that reaches the store after expiry even though lookup succeeded", async () => {
    const f = await fixture();
    await attestCompletion(f.deps, actor, await f.attestBody());
    const found = await f.look(actor, f.keyFor());
    expect(found).not.toBeNull();
    const body = await f.deliverBody(f.keyFor(), found!.receipt);
    const late = { ...f.mem.store, consume: async (a: Actor, q: Parameters<typeof f.mem.store.consume>[1]) => {
      f.advance(receiptTtlMs);
      return f.mem.store.consume(a, q);
    } };
    expect(await deliverCompletion({ ...f.deps, store: late }, actor, body)).toBeNull();
  });

  it("does not hand out the receipt again once delivered or expired", async () => {
    const f = await fixture();
    await attestCompletion(f.deps, actor, await f.attestBody());
    expect(await notifyCompletion(f.authority(), f.keyFor())).toBe("delivered");
    expect(await attestCompletion(f.deps, actor, await f.attestBody())).toEqual({ outcome: "completed", receipt: null });
    const g = await fixture();
    await attestCompletion(g.deps, actor, await g.attestBody());
    g.advance(receiptTtlMs);
    expect((await attestCompletion(g.deps, actor, await g.attestBody()))?.receipt).toBeNull();
  });

  it("expires the receipt", async () => {
    const f = await fixture();
    await attestCompletion(f.deps, actor, await f.attestBody());
    f.advance(receiptTtlMs);
    expect(await notifyCompletion(f.authority(), f.keyFor())).toBe("unknown");
    expect([...f.mem.rows.values()][0].deliveredAt).toBeNull();
  });

  it("returns exactly three own data properties the CLI accepts", async () => {
    const f = await fixture();
    await attestCompletion(f.deps, actor, await f.attestBody());
    const found = await f.look(actor, f.keyFor());
    expect(Reflect.ownKeys(found!)).toEqual(["kind", "key", "receipt"]);
    expect(JSON.parse(JSON.stringify(found))).toEqual(found);
  });
});

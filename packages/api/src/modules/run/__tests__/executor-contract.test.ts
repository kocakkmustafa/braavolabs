import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { enrollmentInput } from "../../device-pairing/contract";
import {
  abandonedResultHash, abandonSchema, canonical, claimSchema, computerIdFor, effectHash, enrollSchema, fetchSchema, fresh, freshness,
  settleSchema, statement, verifyStatement,
} from "../executor-contract";

describe("computer id and abandonment", () => {
  it("derives a stable lowercase v8 UUID per tenant, user and key", () => {
    const k = "04" + "ab".repeat(64);
    const a = { tenantId: "t1", userId: "u1" };
    const id = computerIdFor(a, k);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(computerIdFor(a, k)).toBe(id);
    expect(computerIdFor({ ...a, tenantId: "t2" }, k)).not.toBe(id);
    expect(computerIdFor({ ...a, userId: "u2" }, k)).not.toBe(id);
    expect(computerIdFor(a, "04" + "cd".repeat(64))).not.toBe(id);
  });

  it("never lets a computer settle with the reserved abandon hash", () => {
    const base = { computerId: randomUUID(), keyId: "k", connectionId: randomUUID(), effectId: randomUUID(),
      outcome: "failed", issuedAtMs: 1, signature: "A".repeat(86) };
    expect(abandonedResultHash).toMatch(/^[0-9a-f]{64}$/);
    expect(settleSchema.safeParse({ ...base, resultHash: abandonedResultHash }).success).toBe(false);
    expect(settleSchema.safeParse({ ...base, resultHash: "a".repeat(64) }).success).toBe(true);
    expect(abandonSchema.safeParse({ effectHash: "a".repeat(64), more: 1 }).success).toBe(false);
  });
});

async function keypair() {
  const k = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const raw = Buffer.from(await crypto.subtle.exportKey("raw", k.publicKey)).toString("hex");
  const sign = async (input: string) => Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" },
    k.privateKey, new TextEncoder().encode(input))).toString("base64url");
  return { publicKey: raw, sign };
}

const actor = { tenantId: "tenant_a", userId: "user_a" };
const attempt = { ...actor, runId: "run_1", stepId: "step_1", attempt: new Date("2026-12-20T09:00:00.000Z"),
  sessionId: randomUUID(), revision: 3 };
const identity = { computerId: randomUUID(), keyId: "key-1", connectionId: randomUUID() };

describe("executor contract v1", () => {
  it("verifies an ES256 claim bound to the exact attempt and rejects every changed binding", async () => {
    const k = await keypair();
    const now = Date.now();
    const body = { ...identity, issuedAtMs: now };
    const signature = await k.sign(statement.claim(attempt, body));
    expect(claimSchema.safeParse({ ...body, signature }).success).toBe(true);
    expect(await verifyStatement(k.publicKey, signature, statement.claim(attempt, body))).toBe(true);
    for (const changed of [
      { ...attempt, tenantId: "tenant_b" }, { ...attempt, userId: "user_b" }, { ...attempt, runId: "run_2" },
      { ...attempt, stepId: "step_2" }, { ...attempt, attempt: new Date(attempt.attempt.getTime() + 1) },
      { ...attempt, sessionId: randomUUID() }, { ...attempt, revision: 4 },
    ]) expect(await verifyStatement(k.publicKey, signature, statement.claim(changed, body))).toBe(false);
    for (const changed of [{ ...body, computerId: randomUUID() }, { ...body, keyId: "key-2" },
      { ...body, connectionId: randomUUID() }, { ...body, issuedAtMs: now + 1 }]) {
      expect(await verifyStatement(k.publicKey, signature, statement.claim(attempt, changed))).toBe(false);
    }
    const other = await keypair();
    expect(await verifyStatement(other.publicKey, signature, statement.claim(attempt, body))).toBe(false);
  });

  it("separates operations and other protocols", async () => {
    const k = await keypair();
    const issuedAtMs = Date.now();
    const assignmentId = randomUUID();
    const claim = await k.sign(statement.claim(attempt, { ...identity, issuedAtMs }));
    const report = statement.report(actor, { ...identity, assignmentId, sequence: 1, event: "running", issuedAtMs });
    expect(await verifyStatement(k.publicKey, claim, report)).toBe(false);
    const running = await k.sign(report);
    expect(await verifyStatement(k.publicKey, running,
      statement.report(actor, { ...identity, assignmentId, sequence: 1, event: "end", issuedAtMs }))).toBe(false);
    expect(await verifyStatement(k.publicKey, running,
      statement.report(actor, { ...identity, assignmentId, sequence: 2, event: "running", issuedAtMs }))).toBe(false);
    // A device-pairing enrollment signature by the same key is not an executor statement.
    const pairing = await k.sign(enrollmentInput({ ...actor, sessionId: "s" }, "a".repeat(64),
      { deviceId: identity.computerId, keyId: identity.keyId }));
    expect(await verifyStatement(k.publicKey, pairing,
      statement.enroll(actor, { computerId: identity.computerId, keyId: identity.keyId, publicKey: k.publicKey, issuedAtMs }))).toBe(false);
    const settle = { ...identity, assignmentId, effectId: randomUUID(), effectHash: "e".repeat(64),
      outcome: "succeeded", resultHash: "f".repeat(64), issuedAtMs };
    const settled = await k.sign(statement.settle(actor, settle));
    expect(await verifyStatement(k.publicKey, settled, statement.settle(actor, settle))).toBe(true);
    for (const changed of [{ ...settle, outcome: "failed" }, { ...settle, effectHash: "d".repeat(64) },
      { ...settle, resultHash: "0".repeat(64) }, { ...settle, assignmentId: randomUUID() }]) {
      expect(await verifyStatement(k.publicKey, settled, statement.settle(actor, changed))).toBe(false);
    }
    // MOB-04 c: the fetch proof is its own operation, bound to the assignment and connection.
    const fetchBody = { ...identity, assignmentId, issuedAtMs };
    const fetched = await k.sign(statement.fetch(actor, fetchBody));
    expect(statement.fetch(actor, fetchBody)).toBe(JSON.stringify(["braavo.executor", 1, "ES256", "fetch",
      actor.tenantId, actor.userId, identity.computerId, identity.keyId, identity.connectionId, assignmentId, issuedAtMs]));
    expect(await verifyStatement(k.publicKey, fetched, statement.fetch(actor, fetchBody))).toBe(true);
    for (const changed of [{ ...fetchBody, assignmentId: randomUUID() }, { ...fetchBody, connectionId: randomUUID() },
      { ...fetchBody, computerId: randomUUID() }, { ...fetchBody, keyId: "k2" }, { ...fetchBody, issuedAtMs: issuedAtMs + 1 }])
      expect(await verifyStatement(k.publicKey, fetched, statement.fetch(actor, changed))).toBe(false);
    expect(await verifyStatement(k.publicKey, claim, statement.fetch(actor, fetchBody))).toBe(false);
    expect(await verifyStatement(k.publicKey, fetched, report)).toBe(false);
    // Query values: issuedAtMs is a decimal string; nothing else is accepted.
    const q = { ...identity, issuedAtMs: String(issuedAtMs), signature: fetched };
    expect(fetchSchema.parse(q).issuedAtMs).toBe(issuedAtMs);
    for (const bad of [{ ...q, issuedAtMs: "01" }, { ...q, issuedAtMs: "1e3" }, { ...q, issuedAtMs: issuedAtMs },
      { ...q, assignmentId }, { ...q, connectionId: undefined }, { ...q, computerId: identity.computerId.toUpperCase() }])
      expect(fetchSchema.safeParse(bad).success).toBe(false);
  });

  it("rejects malformed keys, signatures and bodies without throwing", async () => {
    const k = await keypair();
    const input = statement.claim(attempt, { ...identity, issuedAtMs: 1 });
    const sig = await k.sign(input);
    expect(await verifyStatement("04" + "0".repeat(128), sig, input)).toBe(false);
    expect(await verifyStatement(k.publicKey.slice(2), sig, input)).toBe(false);
    expect(await verifyStatement(k.publicKey, sig + "A", input)).toBe(false);
    expect(await verifyStatement(k.publicKey, "A".repeat(86), input)).toBe(false);
    expect(claimSchema.safeParse({ ...identity, issuedAtMs: 1, signature: sig, tenantId: "x" }).success).toBe(false);
    expect(claimSchema.safeParse({ ...identity, computerId: "not-a-uuid", issuedAtMs: 1, signature: sig }).success).toBe(false);
    expect(claimSchema.safeParse({ ...identity, computerId: identity.computerId.toUpperCase(), issuedAtMs: 1,
      signature: sig }).success).toBe(false);
    expect(enrollSchema.safeParse({ computerId: identity.computerId, keyId: "k", publicKey: "03" + "a".repeat(64),
      issuedAtMs: 1, signature: sig }).success).toBe(false);
    expect(settleSchema.safeParse({ ...identity, effectId: randomUUID(), outcome: "unknown", resultHash: "a".repeat(64),
      issuedAtMs: 1, signature: sig }).success).toBe(false);
  });

  it("bounds statement age", () => {
    const now = 1_800_000_000_000;
    expect(fresh(now, now)).toBe(true);
    expect(fresh(now - freshness.pastMs, now)).toBe(true);
    expect(fresh(now - freshness.pastMs - 1, now)).toBe(false);
    expect(fresh(now + freshness.futureMs + 1, now)).toBe(false);
  });

  it("hashes the exact server step snapshot", () => {
    const step = { stepIndex: 0, name: "write file", input: { b: [1, { y: 2, x: 1 }], a: "x" } };
    const h = effectHash(attempt, step);
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(effectHash(attempt, { ...step, input: { a: "x", b: [1, { x: 1, y: 2 }] } })).toBe(h);
    expect(effectHash(attempt, { ...step, input: { a: "y", b: [1, { x: 1, y: 2 }] } })).not.toBe(h);
    expect(effectHash(attempt, { ...step, stepIndex: 1 })).not.toBe(h);
    expect(effectHash(attempt, { ...step, name: "other" })).not.toBe(h);
    expect(effectHash({ ...attempt, revision: 4 }, step)).not.toBe(h);
    expect(effectHash({ ...attempt, attempt: new Date(attempt.attempt.getTime() + 1) }, step)).not.toBe(h);
    expect(canonical({ b: 1, a: [null, true, "s"] })).toBe('{"a":[null,true,"s"],"b":1}');
    expect(() => canonical({ a: Number.NaN })).toThrow();
    expect(() => canonical({ a: new Date(0) })).toThrow();
    expect(() => canonical({ a: 1n })).toThrow();
    expect(() => canonical([undefined])).toThrow();
  });
});

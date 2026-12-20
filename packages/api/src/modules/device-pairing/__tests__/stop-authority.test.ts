import { beforeAll, expect, it } from "vitest";
import { stopReceipt, stopReceiptV1, stopSigningInput, verifyStopSignature, type Stop, type StopAuthority } from "../stop-authority";
import { receiptV1 } from "../decision-receipt";
import { signingInput, verifySignature } from "../../../../../braavo-core/src/signed-approval";
import approved from "./proof.json";
import receipts from "./audit-receipt-v1.json";

const origin = { tenantId: "tenant1", userId: "user1", sessionId: "desktop1" };
const phone = { ...origin, sessionId: "mobile1" };
const NOW = 1800000001000;
const stop: Stop = {
  ...origin, deviceId: "phone2", keyId: "key2", runId: "run1", relaySessionId: "relay1",
  nonce: "s".repeat(32), expiresAtMs: NOW + 120000,
};
const r = receipts.approved;
const receiptRef = "e".repeat(32);
const stored = {
  protocol: "braavo.stop-audit", version: 1, receiptRef, decision: "STOPPED", decidedAtMs: NOW,
  actorRef: r.actorRef, deviceRef: r.deviceRef, sessionRef: r.sessionRef, phoneSessionRef: r.phoneSessionRef,
  scope: { ...r.scope, approvalRef: "f".repeat(32) },
};

let pair: CryptoKeyPair;
let other: CryptoKeyPair;
async function sign(payload: Stop, keys = pair) {
  const text = stopSigningInput(payload)!;
  const sig = Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey,
    new TextEncoder().encode(text))).toString("base64url");
  return { protocol: "braavo.signed-stop", version: 1, algorithm: "ES256", payload, signature: sig };
}
beforeAll(async () => {
  const gen = () => crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  pair = await gen();
  other = await gen();
});

function authority(over: Partial<StopAuthority> = {}, claims: unknown[] = []): StopAuthority {
  return {
    origin, phone, expected: stop,
    activeKey: async (_s, b) => (b.deviceId === "phone2" && b.keyId === "key2" ? pair.publicKey : null),
    claimOnce: async v => {
      claims.push(v);
      return { status: "committed", stop: v, phoneSessionId: phone.sessionId, receipt: stored };
    },
    ...over,
  };
}
const run = (a: StopAuthority, input: unknown) => stopReceipt(a, input, () => NOW);

it("commits one Stop receipt for a device-signed stop bound to run, relay and sessions", async () => {
  const claims: unknown[] = [];
  const out = await run(authority({}, claims), await sign(stop));
  expect(out).toMatchObject({ protocol: "braavo.stop-audit", decision: "STOPPED", receiptRef, decidedAtMs: NOW });
  expect(stopReceiptV1.parse(out)).toEqual(out);
  expect(claims).toHaveLength(1);
});

it("never accepts a signed approval as Stop, nor a Stop as a decision", async () => {
  const claims: unknown[] = [];
  expect(await run(authority({}, claims), approved.envelope)).toBeNull();
  expect(stopSigningInput({ ...stop, decision: "APPROVED" })).toBeNull();
  expect(signingInput(stop)).toBeNull();
  expect(await verifySignature(await sign(stop), { ...stop } as never, pair.publicKey, NOW)).toBeNull();
  expect(claims).toHaveLength(0);
});

it("rejects unbound, forged, expired, unenrolled and cross-scope stops without claiming", async () => {
  const claims: unknown[] = [];
  const a = authority({}, claims);
  const good = await sign(stop);
  for (const bad of [
    await sign(stop, other), // signed by a key that is not the enrolled one
    await sign({ ...stop, relaySessionId: "relay2" }), // different relay than the server expects
    await sign({ ...stop, runId: "run2" }),
    await sign({ ...stop, sessionId: "desktop2" }),
    await sign({ ...stop, expiresAtMs: NOW }), // expired at claim time
    { ...good, extra: true }, { ...good, version: 2 }, { ...good, protocol: "braavo.signed-approval" },
    null, "stop",
  ]) expect(await run(a, bad)).toBeNull();
  expect(await run(authority({ activeKey: async () => null }, claims), good)).toBeNull();
  // Payload edited after signing, with the server expecting the edited payload: only the signature fails.
  const edited = { ...stop, nonce: "t".repeat(32) };
  expect(await run(authority({ expected: edited }, claims), { ...good, payload: edited })).toBeNull();
  // Phone-chosen expiry beyond the bounded Stop lifetime, even when matched and signed.
  const long = { ...stop, expiresAtMs: NOW + 120001 };
  expect(await run(authority({ expected: long }, claims), await sign(long))).toBeNull();
  expect(await run(authority({ origin: { ...origin, userId: "user2" } }, claims), good)).toBeNull();
  expect(await run(authority({ phone: { ...phone, sessionId: origin.sessionId } }, claims), good)).toBeNull();
  expect(claims).toHaveLength(0);
});

it("fails closed when the atomic claim does not commit the exact event", async () => {
  const good = await sign(stop);
  const commit = (v: Stop, over: object = {}, receipt: object = {}) => ({
    status: "committed" as const, stop: v, phoneSessionId: phone.sessionId, receipt: { ...stored, ...receipt }, ...over,
  });
  for (const claimOnce of [
    async () => null,
    async (v: Stop) => commit(v, { status: "replay" }),
    async (v: Stop) => commit({ ...v, runId: "run2" }),
    async (v: Stop) => commit(v, { phoneSessionId: "mobile2" }),
    async (v: Stop) => commit(v, {}, { decidedAtMs: stop.expiresAtMs }),
    async (v: Stop) => commit(v, {}, { phoneSessionRef: stored.sessionRef }),
    async (v: Stop) => commit(v, {}, { receiptRef: "bad" }),
    async (v: Stop) => commit(v, {}, { protocol: "braavo.decision-audit" }),
    async (v: Stop) => commit(v, {}, { decision: "APPROVED" }),
    async () => { throw new Error("db"); },
  ]) expect(await run(authority({ claimOnce: claimOnce as never }), good)).toBeNull();
});

it("verifies only a P-256 public key", async () => {
  const good = await sign(stop);
  expect(await verifyStopSignature(good, stop, pair.publicKey, NOW)).toEqual(stop);
  expect(await verifyStopSignature(good, stop, pair.privateKey, NOW)).toBeNull();
  const aes = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt"]);
  expect(await verifyStopSignature(good, stop, aes, NOW)).toBeNull();
});

it("keeps the Stop receipt shape strict and distinct from a decision receipt", async () => {
  const out = (await run(authority(), await sign(stop)))!;
  expect(receiptV1.safeParse(out).success).toBe(false);
  for (const patch of [{ decision: "APPROVED" }, { protocol: "braavo.decision-audit" }, { version: 2 },
    { email: "x@example.invalid" }, { phoneSessionRef: out.sessionRef }, { scope: { ...out.scope, note: "x" } }]) {
    expect(stopReceiptV1.safeParse({ ...out, ...patch }).success).toBe(false);
  }
});

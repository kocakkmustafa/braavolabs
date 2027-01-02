import { afterEach, expect, it, vi } from "vitest";
import { receiptV1, decisionReceipt, type DecisionAuthority } from "../decision-receipt";
import { type Decision, signingInput, verifySignature } from "../../../../../braavo-core/src/signed-approval";
import { deviceProof } from "../proof";
import approved from "./proof.json";
import rejected from "./proof-rejected.json";
import receipts from "./audit-receipt-v1.json";

// Independent synthetic server facts. Never construct expectations from a message.
const owner = { tenantId: "tenant1", userId: "user1", sessionId: "desktop1" };
const pending = { ...owner, runId: "run1", expiresAtMs: 1800000120000 };
const cases = [
  {
    vector: approved, receipt: receipts.approved, decidedAtMs: 1800000001000,
    expected: { ...pending, decision: "APPROVED", deviceId: "phone2", keyId: "key2",
      approvalId: "approval1", actionId: "action1", actionHash: "v1:" + "c".repeat(64), nonce: "a".repeat(32) },
  },
  {
    vector: rejected, receipt: receipts.rejected, decidedAtMs: 1800000002000,
    expected: { ...pending, decision: "REJECTED", deviceId: "phone3", keyId: "key3",
      approvalId: "approval2", actionId: "action2", actionHash: "v1:" + "d".repeat(64), nonce: "b".repeat(32) },
  },
] as const;

it.each(cases)("matches #584 signing bytes and server scope for $expected.decision", async ({
  vector, receipt, expected, decidedAtMs,
}) => {
  const key = await crypto.subtle.importKey("jwk", vector.publicJwk,
    { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  const check = deviceProof<Decision>(verifySignature, async (_, binding) =>
    binding.deviceId === expected.deviceId && binding.keyId === expected.keyId ? key : null, () => decidedAtMs);
  expect(signingInput(expected)).toBe(vector.input);
  expect(await check(owner, expected, vector.envelope)).toEqual(expected);
  expect(await check({ ...owner, sessionId: "other" }, expected, vector.envelope)).toBeNull();
  expect(await check(owner, { ...expected, actionId: "other" }, vector.envelope)).toBeNull();
  expect(await check(owner, { ...expected, deviceId: "other" }, vector.envelope)).toBeNull();
  expect(await check(owner, expected, { ...vector.envelope, decidedAtMs })).toBeNull();
  expect(receiptV1.parse(receipt)).toMatchObject({ decision: expected.decision, decidedAtMs });
});

it("keeps shared subjects stable while distinguishing the event, device, phone and exact action", () => {
  const { approved: a, rejected: b } = receipts;
  expect([a.actorRef, a.sessionRef, a.scope.tenantRef, a.scope.runRef])
    .toEqual([b.actorRef, b.sessionRef, b.scope.tenantRef, b.scope.runRef]);
  for (const field of ["deviceRef", "phoneSessionRef", "receiptRef"] as const) expect(a[field]).not.toBe(b[field]);
  expect(a.scope.approvalRef).not.toBe(b.scope.approvalRef);
  expect(a.scope.actionRef).not.toBe(b.scope.actionRef);
});

it("rejects leaked fields, ambiguous sessions, malformed time, unknown versions and incomplete scope", () => {
  const r = receipts.approved;
  for (const patch of [
    approved.envelope, approved.envelope.payload, { token: "private" }, { actorRef: "user@example.invalid" },
    { scope: { ...r.scope, note: "private" } }, { scope: { ...r.scope, actionRef: undefined } },
    { phoneSessionRef: r.sessionRef }, { decidedAtMs: 0 }, { decidedAtMs: 1.5 }, { version: 2 },
    { decision: "PENDING" }, { deviceRef: null },
  ]) expect(receiptV1.safeParse({ ...r, ...patch }).success).toBe(false);
});

afterEach(() => { vi.restoreAllMocks(); });

async function committedFixture(test: typeof cases[number]) {
  const { receipt, expected, vector, decidedAtMs } = test;
  vi.spyOn(Date, "now").mockReturnValue(decidedAtMs - 1);
  const key = await crypto.subtle.importKey("jwk", vector.publicJwk,
    { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  const phone = { ...owner, sessionId: "mobile1" };
  const { actorRef, deviceRef, sessionRef, phoneSessionRef, scope, receiptRef } = receipt;
  const references = { actorRef, deviceRef, sessionRef, phoneSessionRef, scope };
  const row = { status: "committed" as const, decision: expected, phoneSessionId: phone.sessionId, references, receiptRef, decidedAtMs };
  let claimed = false;
  const claimOnce = vi.fn(async () => {
    if (claimed) return null;
    claimed = true;
    return row;
  });
  const authority: DecisionAuthority<Decision> = {
    origin: owner, phone, references, expected, activeKey: async () => key, claimOnce,
  };
  const run = (body: unknown = vector.envelope) =>
    decisionReceipt<Decision>({ signingInput, verifySignature }, authority, body);
  return { authority, run, claimOnce, row, key };
}

it.each(cases)("returns one committed $expected.decision receipt under contention", async test => {
  const { run, claimOnce, key, authority } = await committedFixture(test);
  const results = await Promise.all([run(), run()]);
  expect(results.filter(Boolean)).toEqual([test.receipt]);
  expect(claimOnce).toHaveBeenCalledWith(test.expected, authority.phone, key);
  expect(await run()).toBeNull();
});

it("never attempts a claim for invalid evidence or an unbound phone", async () => {
  const { run, claimOnce, authority } = await committedFixture(cases[0]);
  expect(await run(rejected.envelope)).toBeNull();
  expect(await run({ ...approved.envelope, receipt: receipts.approved })).toBeNull();
  const phone = authority.phone;
  for (const patch of [{ tenantId: "other" }, { userId: "other" }, { sessionId: owner.sessionId }]) {
    authority.phone = { ...phone, ...patch };
    expect(await run()).toBeNull();
  }
  authority.phone = phone;
  authority.activeKey = async () => null;
  expect(await run()).toBeNull();
  expect(claimOnce).not.toHaveBeenCalled();
});

it("suppresses receipts on rollback, stale decisions and mismatched committed facts", async () => {
  const { run, authority, row } = await committedFixture(cases[0]);
  authority.claimOnce = async () => { throw Error("sensitive failure"); };
  expect(await run()).toBeNull();
  for (const patch of [
    { decision: { ...row.decision, actionId: "other" } },
    { phoneSessionId: "other" },
    { decidedAtMs: pending.expiresAtMs },
    { receiptRef: "private" },
    { references: { ...row.references, actorRef: "1".repeat(32) } },
    { references: { ...row.references, scope: receipts.rejected.scope } },
  ]) {
    authority.claimOnce = async () => ({ ...row, ...patch });
    expect(await run()).toBeNull();
  }
});

it("names the signed digest in a receipt of its own version when words were signed", async () => {
  const { authority, row, key } = await committedFixture(cases[1]);
  const expected = { ...cases[1].expected, wordsDigest: "e".repeat(64) };
  const claim = vi.fn(async () => ({ ...row, decision: expected }));
  const signed = { signingInput: (value: unknown) => JSON.stringify(value), verifySignature: async () => expected };
  const receipt = await decisionReceipt(signed, { ...authority, expected, activeKey: async () => key, claimOnce: claim }, {});
  expect(receipt).toEqual({ ...cases[1].receipt, version: 2, wordsDigest: expected.wordsDigest });
});

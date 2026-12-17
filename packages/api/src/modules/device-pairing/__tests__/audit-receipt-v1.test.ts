import { expect, it } from "vitest";
import { z } from "zod";
import { type Decision, signingInput, verifySignature } from "../../../../../braavo-core/src/signed-approval";
import { deviceProof } from "../proof";
import approved from "./proof.json";
import rejected from "./proof-rejected.json";
import receipts from "./audit-receipt-v1.json";

// Consumer contract only. Parsing a receipt never authenticates the server.
const ref = z.string().regex(/^[0-9a-f]{32}$/);
const receiptV1 = z.strictObject({
  protocol: z.literal("braavo.decision-audit"),
  version: z.literal(1),
  receiptRef: ref,
  actorRef: ref,
  deviceRef: ref,
  sessionRef: ref,
  phoneSessionRef: ref,
  decidedAtMs: z.number().int().positive().max(8_640_000_000_000_000),
  decision: z.enum(["APPROVED", "REJECTED"]),
  scope: z.strictObject({ tenantRef: ref, runRef: ref, approvalRef: ref, actionRef: ref }),
}).refine(r => r.sessionRef !== r.phoneSessionRef);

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

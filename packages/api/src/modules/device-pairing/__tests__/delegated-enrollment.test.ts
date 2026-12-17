import { expect, it, vi } from "vitest";
import * as protocol from "../../../../../braavo-core/src/device-pairing";
import { delegatedEnrollment, ApprovedGrant, EnrollmentAuthority } from "../delegated-enrollment";
import { fingerprint } from "../delegation-contract";
import v from "./v1.json";

const now = 1800000000000;
const phone = { ...v.scope, sessionId: "phone" };
const raw = "04" + [v.publicJwk.x, v.publicJwk.y].map(x => Buffer.from(x, "base64url").toString("hex")).join("");
const grant: ApprovedGrant = { ...v.scope, ...v.enroll.response, intentId: "a".repeat(64),
  phoneSession: phone.sessionId, publicKey: raw, fingerprint: fingerprint(raw), challengeHash: v.challengeHash,
  authorizedAt: now, validUntil: now + 60000 };

async function fixture() {
  const key = await crypto.subtle.importKey("jwk", v.publicJwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  const record = { ...v.scope, version: 1 as const, challengeHash: v.challengeHash,
    issuedAtMs: now, expiresAtMs: now + 120000, consumedAtMs: null };
  const consumeLive = vi.fn(async () => true);
  const legacy = vi.fn(async () => false);
  const auth: EnrollmentAuthority<null> = {
    phone: async () => phone,
    approved: async () => grant,
    credentials: () => ({
      find: async () => record, candidate: async () => key, consumeLive, consumeAndEnroll: legacy,
      insert: vi.fn(), list: vi.fn(), revoke: vi.fn(),
    }),
  };
  return { run: delegatedEnrollment(protocol, auth, () => now), consumeLive, legacy, record, key, auth };
}

it("passes the verified key only to the session-locked transaction and propagates lost claims", async () => {
  const { run, consumeLive, legacy, record, key } = await fixture();
  expect(await run(null, v.enroll.request)).toEqual({ status: 200, body: v.enroll.response });
  expect(consumeLive).toHaveBeenCalledWith(grant, record, v.enroll.response, key);
  consumeLive.mockResolvedValueOnce(false);
  expect((await run(null, v.enroll.request)).status).toBe(403);
  expect(legacy).not.toHaveBeenCalled();
});

it("blocks expired, unrelated or absent grants and never accepts client authority", async () => {
  const { run, auth, consumeLive } = await fixture();
  expect((await run(null, { ...v.enroll.request, grant })).status).toBe(400);
  for (const patch of [{ fingerprint: "0".repeat(64) }, { phoneSession: "other" }, { userId: "other" }, { sessionId: phone.sessionId },
    { keyId: "other" }, { challengeHash: "0".repeat(64) }, { validUntil: now },
    { authorizedAt: now + 1 }, { validUntil: now + 60001 }]) {
    auth.approved = async () => ({ ...grant, ...patch });
    expect((await run(null, v.enroll.request)).status).toBe(403);
  }
  auth.approved = async () => null;
  expect((await run(null, v.enroll.request)).status).toBe(403);
  expect(consumeLive).not.toHaveBeenCalled();
});

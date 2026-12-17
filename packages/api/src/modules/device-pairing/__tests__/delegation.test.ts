import { generateKeyPairSync, sign } from "node:crypto";
import { expect, it, vi } from "vitest";
import * as protocol from "../../../../../braavo-core/src/device-pairing";
import { Scope } from "../contract";
import { DelegationAuthority, DelegationStore, Intent, Reviewed, delegationService, ownerPurpose } from "../delegation";
import { fingerprint, possessionInput } from "../delegation-contract";
import v from "./delegation-v1.json";
import { scope as owner } from "./v1.json";

const phone = { ...owner, sessionId: "phoneSession" };
const issuedAtMs = 1800000000000;
const challenge = { ...owner, ...v.review.request, issuedAtMs, version: 1 as const,
  expiresAtMs: issuedAtMs + 120000, consumedAtMs: null };
const { qrText, ...key } = v.begin.request;
const pending: Intent = { ...key, challenge, createdAt: issuedAtMs, phoneSession: phone.sessionId,
  intentId: v.begin.response.intentId };
const review: Reviewed = { ...pending, reviewedAt: issuedAtMs + 500 };
const receipt = { ...owner, receiptId: "receipt1", purposeHash: ownerPurpose(review, "APPROVE"),
  verifiedAt: issuedAtMs + 1000 };

function fixture() {
  let closed = false;
  const authority: DelegationAuthority<Scope> = {
    session: async actor => actor,
    stepUp: async () => receipt,
  };
  const store: DelegationStore = {
    challenge: async () => challenge,
    begin: vi.fn(async () => true),
    pending: async () => pending,
    prove: vi.fn(async () => true),
    review: async () => review,
    reviewed: async () => review,
    decideOnce: vi.fn(async () => {
      if (closed) return false;
      closed = true;
      return true;
    }),
  };
  const clock = vi.fn(() => issuedAtMs + 2000);
  return { authority, store, clock, run: delegationService(protocol, authority, store, clock) };
}

it("issues distinct nonces, retains no QR and verifies a fresh phone signature", async () => {
  const { run, store } = fixture();
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = pair.publicKey.export({ format: "jwk" });
  const publicKey = "04" + [jwk.x!, jwk.y!].map(x => Buffer.from(x, "base64url").toString("hex")).join("");
  const request = { ...v.begin.request, publicKey };
  const first = await run("begin", phone, request);
  const second = await run("begin", phone, request);
  if (!("intentId" in first.body) || !("intentId" in second.body)) throw Error("missing nonce");
  expect(first.body.intentId).not.toBe(second.body.intentId);
  const row = vi.mocked(store.begin).mock.calls[0][0];
  expect(row).not.toHaveProperty("qrText");
  expect(row.phoneSession).toBe(phone.sessionId);
  store.pending = async () => row;
  const bytes = possessionInput(row.intentId, challenge.challengeHash, request);
  const signature = sign("sha256", Buffer.from(bytes), { key: pair.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
  const proof = { intentId: row.intentId, signature };
  expect((await run("prove", phone, proof)).body).toEqual({ intentId: row.intentId, fingerprint: fingerprint(publicKey) });
  const otherId = second.body.intentId;
  store.pending = async () => ({ ...row, intentId: otherId });
  expect((await run("prove", phone, { ...proof, intentId: second.body.intentId })).status).toBe(403);
});

it("matches published vectors, permits only one simulated atomic grant", async () => {
  const { run, store } = fixture();
  expect((await run("prove", phone, v.prove.request)).body).toEqual(v.prove.response);
  expect((await run("review", owner, v.review.request)).body).toEqual(v.review.response);
  const race = await Promise.all([run("decide", owner, v.decide.request), run("decide", owner, v.decide.request)]);
  expect(race.map(r => r.status).sort()).toEqual([200, 403]);
  expect(race.find(r => r.status === 200)?.body).toEqual(v.decide.response);
  expect(store.decideOnce).toHaveBeenCalledWith(review, receipt, "APPROVE",
    { authorizedAt: issuedAtMs + 2000, validUntil: v.decide.response.validUntil });
});

it("requires separate action-bound evidence even for denial and never grants on denial", async () => {
  const { run, authority, store } = fixture();
  const deny = { ...v.decide.request, decision: "DENY" };
  expect((await run("decide", owner, deny)).status).toBe(403);
  authority.stepUp = async () => ({ ...receipt, purposeHash: ownerPurpose(review, "DENY") });
  expect((await run("decide", owner, deny)).body).toEqual({ decision: "DENY" });
  expect(store.decideOnce).toHaveBeenCalledWith(review, expect.anything(), "DENY", null);
});

it("rejects client authority, substituted keys, altered proof and unreviewed requests", async () => {
  const { run, store } = fixture();
  for (const vector of v.negative) expect((await run("decide", owner, vector.request)).status).toBe(vector.status);
  expect((await run("begin", phone, { ...v.begin.request, sessionId: "bad" })).status).toBe(400);
  expect((await run("begin", phone, { ...v.begin.request, qrText: qrText.replace("ab", "cd") })).status).toBe(403);
  expect((await run("prove", phone, { ...v.prove.request, signature: "A".repeat(86) })).status).toBe(403);
  store.pending = async () => ({ ...pending, publicKey: "04" + "0".repeat(128) });
  expect((await run("prove", phone, v.prove.request)).status).toBe(403);
  store.reviewed = async () => null;
  expect((await run("decide", owner, v.decide.request)).status).toBe(403);
  expect(store.prove).not.toHaveBeenCalled();
  expect(store.decideOnce).not.toHaveBeenCalled();
});

it.each(["sessionId", "tenantId", "userId"])("rejects mismatched %s on both sides", async field => {
  const { run, store } = fixture();
  const wrong = { ...owner, [field]: "other" };
  expect((await run("begin", owner, v.begin.request)).status).toBe(403);
  expect((await run("prove", { ...phone, [field]: "other" }, v.prove.request)).status).toBe(403);
  expect((await run("review", wrong, v.review.request)).status).toBe(403);
  expect((await run("decide", wrong, v.decide.request)).status).toBe(403);
  expect(store.decideOnce).not.toHaveBeenCalled();
});

it("rejects missing, stale, pre-review, future and wrongly scoped receipts", async () => {
  const { run, store, authority, clock } = fixture();
  for (const patch of [{ verifiedAt: issuedAtMs }, { verifiedAt: issuedAtMs + 2001 },
    { sessionId: phone.sessionId }, { tenantId: "other" }, { userId: "other" },
    { purposeHash: ownerPurpose({ ...review, phoneSession: "other" }, "APPROVE") }]) {
    authority.stepUp = async () => ({ ...receipt, ...patch });
    expect((await run("decide", owner, v.decide.request)).status).toBe(403);
  }
  authority.stepUp = async () => null;
  expect((await run("decide", owner, v.decide.request)).status).toBe(403);
  authority.stepUp = async () => receipt;
  clock.mockReturnValue(receipt.verifiedAt + 60000);
  expect((await run("decide", owner, v.decide.request)).status).toBe(403);
  expect(store.decideOnce).not.toHaveBeenCalled();
});

it("clips authorization to QR expiry and fails closed if persistence fails", async () => {
  const { run, store, clock, authority } = fixture();
  clock.mockReturnValue(challenge.expiresAtMs - 1);
  authority.stepUp = async () => ({ ...receipt, verifiedAt: challenge.expiresAtMs - 2 });
  expect((await run("decide", owner, v.decide.request)).body).toEqual({ decision: "APPROVE", validUntil: challenge.expiresAtMs });
  store.decideOnce = async () => { throw Error("private"); };
  expect(await run("decide", owner, v.decide.request)).toEqual({ status: 503, body: { error: "unavailable" } });
  clock.mockReturnValue(challenge.expiresAtMs);
  expect((await run("decide", owner, v.decide.request)).status).toBe(403);
});

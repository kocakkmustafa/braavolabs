import { expect, it, vi } from "vitest";
import * as protocol from "../../../../../braavo-core/src/device-pairing";
import { qrFromLink } from "../contract";
import { Challenge, PairingStore, pairingService } from "../service";
import v from "./v1.json";

const { scope, enroll: { request, response } } = v;
const issuedAtMs = 1800000000000;
const expiresAtMs = issuedAtMs + 120000;

async function fixture() {
  const key = await crypto.subtle.importKey("jwk", v.publicJwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  let record: Challenge = { ...scope, version: 1, challengeHash: v.challengeHash, issuedAtMs,
    expiresAtMs, consumedAtMs: null };
  let active = false;
  let retired = false;
  const store: PairingStore = {
    insert: vi.fn(async row => { record = row; }),
    find: async () => ({ ...record }),
    candidate: async () => key,
    consumeAndEnroll: vi.fn(async (row, binding, verified) => {
      if (record.consumedAtMs !== null || retired || verified !== key ||
          row.challengeHash !== record.challengeHash || binding.deviceId !== response.deviceId ||
          binding.keyId !== response.keyId) return false;
      record.consumedAtMs = issuedAtMs;
      active = true;
      return true;
    }),
    list: async auth => active && auth.tenantId === scope.tenantId && auth.userId === scope.userId ? [response] : [],
    revoke: async (auth, b) => {
      if (!active || auth.userId !== scope.userId || auth.tenantId !== scope.tenantId ||
          b.deviceId !== response.deviceId || b.keyId !== response.keyId) return false;
      active = false;
      retired = true;
      return true;
    },
  };
  return { store, run: pairingService(protocol, store, () => issuedAtMs) };
}

it("issues a #585 QR and persists only the scoped record", async () => {
  const { store, run } = await fixture();
  const result = await run("issue", scope, {});
  expect(result.status).toBe(200);
  if (!("qrText" in result.body)) throw Error("missing QR");
  const parsed = await protocol.parsePairingQr(result.body.qrText);
  expect(parsed).toBeTruthy();
  expect(store.insert).toHaveBeenCalledWith({ ...scope, ...parsed, issuedAtMs, expiresAtMs, consumedAtMs: null });
});

it("verifies the synthetic signature, serializes competing claims and retires an exact key", async () => {
  const { run } = await fixture();
  const race = await Promise.all([run("enroll", scope, request), run("enroll", scope, { ...request, qrText: qrFromLink(v.issue.response.link) })]);
  expect(race.map(r => r.status).sort()).toEqual([200, 403]);
  expect(race.find(r => r.status === 200)?.body).toEqual(response);
  expect((await run("enroll", scope, request)).status).toBe(403);
  expect((await run("list", scope, {})).body).toEqual({ devices: [response] });
  const other = { ...scope, tenantId: "other" };
  expect((await run("list", other, {})).body).toEqual({ devices: [] });
  const revoke = { ...response, confirmed: true };
  expect((await run("revoke", other, revoke)).status).toBe(403);
  expect((await run("revoke", scope, response)).status).toBe(400);
  expect((await run("revoke", scope, { ...revoke, keyId: "other" })).status).toBe(403);
  expect((await run("revoke", scope, revoke)).status).toBe(200);
  expect((await run("list", scope, {})).body).toEqual({ devices: [] });
  expect((await run("revoke", scope, revoke)).status).toBe(403);
});

it.each(["userId", "sessionId", "tenantId"])("denies mismatched %s even on a digest hit", async field => {
  const { run, store } = await fixture();
  expect((await run("enroll", { ...scope, [field]: "wrong" }, request)).status).toBe(403);
  expect(store.consumeAndEnroll).not.toHaveBeenCalled();
});

it.each(v.negative)("rejects negative fixture $status", async vector => {
  const { run, store } = await fixture();
  expect(await run("enroll", scope, vector.request)).toEqual({ status: vector.status, body: { error: vector.error } });
  expect(store.consumeAndEnroll).not.toHaveBeenCalled();
});

it("rejects untrusted keys, scope injection, stale QR and altered proofs before consumption", async () => {
  const { run, store } = await fixture();
  expect((await run("issue", null, {})).status).toBe(403);
  for (const body of [{ ...request, ...scope }, { ...request, pushToken: "fake" }]) {
    expect((await run("enroll", scope, body)).status).toBe(400);
  }
  for (const time of [issuedAtMs - 1, expiresAtMs]) {
    expect((await pairingService(protocol, store, () => time)("enroll", scope, request)).status).toBe(403);
  }
  for (const patch of [{ qrText: request.qrText.replace("ab", "cd") }, { deviceId: "other" },
    { signature: "A".repeat(86) }]) {
    expect((await run("enroll", scope, { ...request, ...patch })).status).toBe(403);
  }
  store.candidate = async () => null;
  expect((await run("enroll", scope, request)).status).toBe(403);
  expect(store.consumeAndEnroll).not.toHaveBeenCalled();
});

it("does not expose failed writes or store errors", async () => {
  const { run, store } = await fixture();
  store.consumeAndEnroll = async () => false;
  expect((await run("enroll", scope, request)).status).toBe(403);
  store.insert = async () => { throw Error("sensitive"); };
  expect(await run("issue", scope, {})).toEqual({ status: 503, body: { error: "unavailable" } });
});

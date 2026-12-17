import { expect, it, vi } from "vitest";
import { Decision, verifySignature } from "../../../../../braavo-core/src/signed-approval";
import { deviceProof } from "../proof";
import { scope } from "./v1.json";
import { publicJwk, envelope } from "./proof.json";

const expected = envelope.payload as Decision;
it("checks #584 against trusted scope, active device, exact action and server time", async () => {
  const key = await crypto.subtle.importKey("jwk", publicJwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  const active = vi.fn(async () => key);
  const proof = deviceProof(verifySignature, active, () => expected.expiresAtMs - 1);
  expect(await proof({ ...scope, sessionId: "wrong" }, expected, envelope)).toBeNull();
  expect(active).not.toHaveBeenCalled();
  expect(await proof(scope, expected, envelope)).toEqual(expected);
  expect(active).toHaveBeenCalledWith(scope, { deviceId: "phone2", keyId: "key2" });
  expect(await proof(scope, { ...expected, actionId: "other" }, envelope)).toBeNull();
  expect(await proof(scope, expected, { ...envelope, signature: "A".repeat(86) })).toBeNull();
  expect(await deviceProof(verifySignature, active, () => expected.expiresAtMs)(scope, expected, envelope)).toBeNull();
  expect(await deviceProof(verifySignature, async () => null)(scope, expected, envelope)).toBeNull();
  active.mockRejectedValueOnce(Error("unavailable"));
  expect(await proof(scope, expected, envelope)).toBeNull();
});

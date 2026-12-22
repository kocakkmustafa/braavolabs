import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import * as protocol from "../../../../../braavo-core/src/device-pairing";
import { enrollmentInput, type Scope } from "../../device-pairing/contract";
import { delegationService, ownerPurpose } from "../../device-pairing/delegation";
import { delegatedEnrollment } from "../../device-pairing/delegated-enrollment";
import { fingerprint, possessionInput } from "../../device-pairing/delegation-contract";
import { pairingService } from "../../device-pairing/service";

export type Enrolled = { userId: string; deviceId: string; keyId: string; sessionId: string; phoneSession: string;
  publicKey: string; privateKey: CryptoKey };

/** Test helper: enrolls one phone key through the real delegated pairing flow. Call inside runWithTenant(tenantId). */
export async function enrollPhoneKey(db: PrismaClient, tenantId: string, userId: string): Promise<Enrolled> {
  const { pairingAuthority } = await import("../../../lib/pairing-authority");
  const { deviceCredentialStore } = await import("../../../lib/device-credential-store");
  const scope: Scope = { tenantId, userId, sessionId: randomUUID() };
  const phone: Scope = { tenantId, userId, sessionId: randomUUID() };
  const base = { tenantId, userId, authenticatedAt: new Date(Date.now() - 5000), expiresAt: new Date(Date.now() + 600000) };
  await db.pairingSession.createMany({ data: [{ ...base, side: "owner", id: scope.sessionId },
    { ...base, side: "phone", id: phone.sessionId }] });
  const issued = await pairingService(protocol, deviceCredentialStore(scope, phone.sessionId), () => Date.now())("issue", scope, {});
  if (!("qrText" in issued.body)) throw new Error("issue failed");
  const { qrText } = issued.body;
  const { challengeHash } = (await protocol.parsePairingQr(qrText))!;
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("hex");
  const binding = { deviceId: randomUUID(), keyId: randomUUID() };
  const signB64 = async (text: string) => Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" },
    pair.privateKey, new TextEncoder().encode(text))).toString("base64url");
  const ok = (r: { status: number }, what: string) => { if (r.status !== 200) throw new Error(`${what} failed (${r.status})`); };
  const as = (actor: Scope) => pairingAuthority(actor, action => db.$transaction(action));
  const owner = as(scope), mobile = as(phone);
  const request = delegationService(protocol, mobile.authority, mobile.store);
  const review = delegationService(protocol, owner.authority, owner.store);
  const begun = await request("begin", undefined, { ...binding, publicKey, qrText });
  if (!("intentId" in begun.body)) throw new Error("begin failed");
  const { intentId } = begun.body;
  ok(await request("prove", undefined, { intentId,
    signature: await signB64(possessionInput(intentId, challengeHash, { ...binding, publicKey })) }), "prove");
  ok(await review("review", undefined, { challengeHash }), "review");
  const row = (await owner.store.reviewed(scope, intentId))!;
  await db.pairingReceipt.create({ data: { ...scope, id: randomUUID(), purposeHash: ownerPurpose(row, "APPROVE"),
    verifiedAt: new Date() } });
  ok(await review("decide", undefined, { intentId, decision: "APPROVE", fingerprint: fingerprint(publicKey) }), "decide");
  const body = { ...binding, qrText, confirmed: true, signature: await signB64(enrollmentInput(scope, challengeHash, binding)) };
  ok(await delegatedEnrollment(protocol, mobile.enrollment)(undefined, body), "enroll");
  return { userId, ...binding, sessionId: scope.sessionId, phoneSession: phone.sessionId, publicKey, privateKey: pair.privateKey };
}

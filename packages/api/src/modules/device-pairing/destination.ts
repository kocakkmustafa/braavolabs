import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { requirePairingActor, type AuthorityTransaction } from "../../lib/device-credential-store";
import { currentPushDevices, tokenDigest, withCurrentPushDelivery, type PushDevice } from "../../lib/pushOwnership";
import { isExactActionApprovalEnabled } from "../approval/exact-action";
import { currentTenantId } from "../../lib/tenant-context";
import { grantClockIn } from "../approval/grant-clock";
import type { Binding, Scope } from "./contract";
import { proveSchema } from "./delegation-contract";

const hex = z.string().regex(/^[a-f0-9]{64}$/);
const begin = z.strictObject({ intentId: hex });
const proof = z.strictObject({ challengeId: hex, nonce: hex, signature: proveSchema.shape.signature });
const revoke = begin.extend({ confirmed: z.literal(true) });
const pending = begin.extend({ challengeId: hex, commitment: hex });
const denied = { status: 403, body: { error: "denied" } } as const;
const invalid = { status: 400, body: { error: "invalid" } } as const;

type Challenge = { kind: "pairing-challenge"; challengeId: string; nonce: string };
type Sender = (device: PushDevice, data: Challenge) => Promise<boolean>;
let challengeSender: Sender | undefined;

// No default sender. The platform must deliver this nonce privately to exactly
// the fenced token, without logging, displaying or reflecting it over HTTP.
export function configureDestinationChallenge(send: Sender) {
  if (challengeSender) throw new Error("Destination challenge already configured");
  challengeSender = send;
}

export function destinationInput(intentId: string, binding: Binding, challengeId: string, nonce: string) {
  return JSON.stringify(["braavo.push-destination", 1, "ES256", intentId,
    binding.deviceId, binding.keyId, challengeId, nonce]);
}

const digest = (...values: string[]) => createHash("sha256").update(JSON.stringify(values)).digest("hex");
const destinationSlot = (phone: Scope) =>
  "paired:destination:v1:{" + digest(phone.tenantId, phone.userId, phone.sessionId) + "}";

// Bind the exact login lineage, token, revision and database device, not the
// client-supplied device name or the account's other mobile registrations.
function destinationReceipt(phone: Scope, intentId: string, publicKey: string, target: PushDevice) {
  return intentId + ":verified:" + digest(destinationSlot(phone), intentId, publicKey,
    target.id, target.userId, target.pushSessionId, String(target.pushRevision), target.pushTokenHash);
}

function currentToken(d: PushDevice) {
  return d.pushRevision > 0 && !!d.pushToken && tokenDigest(d.pushToken) === d.pushTokenHash;
}

async function nativeTarget(d: PushDevice) {
  const { tenantTx } = await import("../../lib/db");
  return tenantTx(tx => tx.device.findFirst({
    where: { id: d.id, userId: d.userId, pushSessionId: d.pushSessionId,
      pushRevision: d.pushRevision, pushTokenHash: d.pushTokenHash, platform: { in: ["ios", "android"] } },
    select: { id: true },
  }));
}

async function beforeEnrollment(transaction: AuthorityTransaction, phone: Scope, intentId: string) {
  return transaction(async tx => {
    await requirePairingActor(tx, phone);
    const { tenantId, userId, sessionId: phoneSession } = phone;
    const account = { tenantId, userId };
    const row = await tx.pairingIntent.findFirst({
      where: { ...account, id: intentId, phoneSession, provenAt: { not: null }, claimedAt: null,
        OR: [{ decision: null }, { decision: "APPROVE" }] },
      select: { sessionId: true, publicKey: true, challengeHash: true, deviceId: true, keyId: true, validUntil: true },
    });
    if (!row || row.sessionId === phoneSession) return null;
    const challenge = await tx.pairingChallenge.findFirst({
      where: { ...account, sessionId: row.sessionId, challengeHash: row.challengeHash, consumedAt: null },
      select: { expiresAt: true },
    });
    const sessions = await tx.pairingSession.findMany({
      where: { ...account, revokedAt: null,
        OR: [{ id: phoneSession, side: "phone" }, { id: row.sessionId, side: "owner" }] },
      select: { authenticatedAt: true, expiresAt: true },
    });
    const now = await grantClockIn(tx);
    if (!challenge || sessions.length !== 2 || sessions.some(s => s.authenticatedAt > now)) return null;
    const sessionEnd = Math.min(...sessions.map(s => s.expiresAt.getTime()));
    const expiresAtMs = Math.min(sessionEnd, challenge.expiresAt.getTime(), row.validUntil?.getTime() ?? Infinity);
    return expiresAtMs > now.getTime() ? { ...row, expiresAtMs, sessionEnd } : null;
  });
}

// Each phone session can establish one target. A proof is deliberately
// ephemeral. Redis loss cannot authorize delivery. An already-enrolled key
// cannot bind a replacement token. Explicit revoke leaves a tombstone.
async function replace(slot: string, expected: string, next: string) {
  const { redis } = await import("../../lib/redis");
  return await redis.eval(
    "if redis.call('GET',KEYS[1]) ~= ARGV[1] then return 0 end " +
    "redis.call('SET',KEYS[1],ARGV[2],'KEEPTTL') return 1", 1, slot, expected, next) === 1;
}

export async function destinationRequest(transaction: AuthorityTransaction, phone: Scope,
  pushSessionId: string | undefined, operation: "begin" | "prove" | "revoke", body: unknown) {
  if (currentTenantId() !== phone.tenantId) return denied;
  const slot = destinationSlot(phone);
  const { redis } = await import("../../lib/redis");
  if (operation === "revoke") {
    const input = revoke.safeParse(body);
    if (!input.success) return invalid;
    const intent = await transaction(tx => tx.pairingIntent.findFirst({
      where: { id: input.data.intentId, tenantId: phone.tenantId, userId: phone.userId, phoneSession: phone.sessionId },
      select: { id: true },
    }));
    if (!intent) return denied;
    // Revocation wins against any pending proof. If the worker already
    // reserved dispatch, do not acknowledge revocation until it returns.
    const result = await redis.eval(
      "local state=redis.call('GET',KEYS[1]) " +
      "if not state or string.sub(state,1,65) ~= ARGV[1] then return 0 end " +
      "if redis.call('EXISTS',KEYS[2]) == 1 then return -1 end " +
      "redis.call('SET',KEYS[1],'revoked','KEEPTTL') return 1",
      2, slot, slot + ":busy", intent.id + ":");
    if (result === -1) return { status: 409, body: { error: "in_flight" } };
    if (result !== 1) return denied;
    return { status: 200, body: { revoked: true } };
  }

  const send = challengeSender;
  if (!send || process.env.PAIRING_PASSWORD_SESSIONS !== "true" ||
      process.env.PAIRED_APPROVAL_OUTBOX !== "true" || !isExactActionApprovalEnabled()) return { status: 404, body: { error: "unavailable" } };
  if (!pushSessionId) return denied;
  const devices = (await currentPushDevices(phone.userId)).filter(d => d.pushSessionId === pushSessionId);
  const target = devices[0];
  if (devices.length !== 1 || !currentToken(target) || !await nativeTarget(target)) return denied;
  if (operation === "begin") {
    const input = begin.safeParse(body);
    if (!input.success) return invalid;
    const { intentId } = input.data;
    const row = await beforeEnrollment(transaction, phone, intentId);
    if (!row) return denied;
    const nonce = randomBytes(32).toString("hex");
    const challengeId = randomBytes(32).toString("hex");
    const commitment = digest(destinationReceipt(phone, intentId, row.publicKey, target), challengeId, nonce);
    const value = intentId + ":sending:" + commitment;
    const ready = intentId + ":" + JSON.stringify({ intentId, challengeId, commitment });
    if (!await redis.set(slot, value, "PXAT", row.sessionEnd, "NX")) return denied;
    let delivered = false;
    await withCurrentPushDelivery([target], async ([live]) => {
      if (live && await beforeEnrollment(transaction, phone, intentId) && await redis.get(slot) === value) {
        delivered = await send(live, { kind: "pairing-challenge", challengeId, nonce });
      }
      return [];
    });
    return delivered && await replace(slot, value, ready) ? { status: 202, body: { challengeId, expiresAtMs: row.expiresAtMs } } : denied;
  }

  const input = proof.safeParse(body);
  if (!input.success) return invalid;
  const raw = await redis.get(slot);
  if (!raw || raw.slice(64, 66) !== ":{") return denied;
  const parsed = pending.safeParse(JSON.parse(raw.slice(65)));
  if (!parsed.success || parsed.data.challengeId !== input.data.challengeId) return denied;
  const { intentId, challengeId, commitment } = parsed.data;
  const row = await beforeEnrollment(transaction, phone, intentId);
  if (!row) return denied;
  const receipt = destinationReceipt(phone, intentId, row.publicKey, target);
  if (digest(receipt, challengeId, input.data.nonce) !== commitment) return denied;
  const key = await crypto.subtle.importKey("raw", new Uint8Array(Buffer.from(row.publicKey, "hex")),
    { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  if (!await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key,
    new Uint8Array(Buffer.from(input.data.signature, "base64url")),
    new TextEncoder().encode(destinationInput(intentId, row, challengeId, input.data.nonce)))) return denied;
  let verified = false;
  await withCurrentPushDelivery([target], async () => {
    // Consume the signed challenge before the final DB check. If enrollment
    // has already claimed the intent at this point the reservation stays
    // inert. A concurrent revoke prevents publication by the final CAS.
    const reserved = intentId + ":proving:" + commitment;
    if (!await replace(slot, raw, reserved)) return [];
    if (await beforeEnrollment(transaction, phone, intentId)) verified = await replace(slot, reserved, receipt);
    return [];
  });
  return verified ? { status: 200, body: { deviceId: row.deviceId, keyId: row.keyId } } : denied;
}

// The worker must already own the durable, single-attempt outbox claim.
// The transient guard prevents duplicate callbacks for the same live proof,
// including on provider failure. A missing receipt always requires re-pairing.
async function reserveAttempt(slot: string, receipt: string, approvalId: string) {
  const { redis } = await import("../../lib/redis");
  const attempt = slot + ":attempt:" + digest(approvalId);
  return await redis.eval(
    "if redis.call('GET',KEYS[1]) ~= ARGV[1] then return 0 end " +
    "local ttl=redis.call('PTTL',KEYS[1]) " +
    "if ttl <= 0 or redis.call('EXISTS',KEYS[3]) == 1 then return 0 end " +
    "if not redis.call('SET',KEYS[2],'1','NX','PX',ttl) then return 0 end " +
    "redis.call('SET',KEYS[3],ARGV[2],'PX',ttl) return 1",
    3, slot, attempt, slot + ":busy", receipt, attempt) === 1;
}

type ApprovalSender = (device: PushDevice, data: { kind: "approval"; id: string }) => Promise<boolean>;

export async function withPairedPushTarget(
  transaction: AuthorityTransaction, approvalId: string, send: ApprovalSender,
): Promise<boolean> {
  const tenantId = currentTenantId();
  if (!tenantId) return false;
  try {
    const { readPairedDestination } = await import("../../lib/paired-outbox");
    const original = await readPairedDestination(transaction, approvalId);
    if (!original) return false;
    const { userId, publicKey, deviceId, keyId } = original;
    const credential = await transaction(tx => tx.deviceCredential.findFirst({
      where: { tenantId, userId, publicKey, deviceId, keyId, enrolledAt: { not: null }, revokedAt: null },
      select: { phoneSession: true, delegationId: true },
    }));
    if (!credential?.delegationId) return false;
    const intentId = credential.delegationId;
    const phone = { tenantId, userId, sessionId: credential.phoneSession };
    const slot = destinationSlot(phone);
    const { redis } = await import("../../lib/redis");
    const receipt = await redis.get(slot);
    if (!receipt) return false;
    const matches = (await currentPushDevices(userId)).filter(d =>
      currentToken(d) && destinationReceipt(phone, intentId, publicKey, d) === receipt);
    if (matches.length !== 1 || !await nativeTarget(matches[0])) return false;

    let sent = false;
    await withCurrentPushDelivery(matches, async ([target]) => {
      // Keep the original grant/credential locks through the one bounded
      // handoff, together with the login and token ownership fences.
      sent = await transaction(async tx => {
        const live = await readPairedDestination(action => action(tx), approvalId);
        if (!live || live.publicKey !== publicKey || live.userId !== userId ||
            live.deviceId !== deviceId || live.keyId !== keyId ||
            !await reserveAttempt(slot, receipt, approvalId)) return false;
        try {
          return await send(target, live.data) === true;
        } finally {
          await redis.eval(
            "if redis.call('GET',KEYS[1]) == ARGV[1] then return redis.call('DEL',KEYS[1]) end return 0",
            1, slot + ":busy", slot + ":attempt:" + digest(approvalId));
        }
      });
      return [];
    });
    return sent;
  } catch {
    // Uncertain provider outcomes are terminal. Never disclose a destination
    // through an exception, retry it, or fall back to an account-wide sender.
    return false;
  }
}

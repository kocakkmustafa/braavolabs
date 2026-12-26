// BRA-474 ONY-06 d. A scoped site permission decided on the paired phone.
// The phone never answers the scoped approval itself: it signs its own p16_
// grant whose input repeats the whole permission and names that approval, the
// same way it reviews every other paired action. applyPhonePermission then
// copies the signed verdict onto the scoped approval, once, with channel
// "phone" and the verified device. From there the permission takes the one path
// of every channel: claimPermission, checkPermission, revoke, site list. A phone
// never gives a standing ("always") permission.
// No flag of its own: closed while any flag of the site permission route or of
// the paired phone decision is off (all OFF). Nothing here resumes a run.
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import type { AuthorityTransaction } from "../../lib/device-credential-store";
import { issuePairedGrant, pairedOutbox, type TaskAttestation } from "../../lib/paired-outbox";
import { pairedSender } from "../../lib/paired-sender";
import { currentTenantId } from "../../lib/tenant-context";
import { scopeSchema, type Scope } from "../device-pairing/contract";
import { executorContractEnabled } from "../run/executor-dispatch";
import { computeActionHash, evaluateGrant, isExactActionApprovalEnabled, type ExactAction } from "./exact-action";
import { grantClockIn } from "./grant-clock";
import { permissionAction, permissionAuthority, permissionChoice, scopedPolicy } from "./scoped-policy";

type Tx = Prisma.TransactionClient;
type Original = NonNullable<Awaited<ReturnType<TaskAttestation>>>["original"];

export const phonePermissionTool = "site.permission.v1";
export const phonePermissionEnabled = () => executorContractEnabled() && isExactActionApprovalEnabled() &&
  process.env.PAIRED_APPROVAL_OUTBOX === "true" && process.env.PAIRED_PHONE_DECISIONS === "true";

const id = scopeSchema.shape.sessionId;
const phoneId = z.string().regex(/^p16_[0-9a-f-]{36}$/);
const phoneInput = z.strictObject({
  op: z.literal("allow-site"),
  approvalId: id.refine(value => !value.startsWith("p16_")),
  authority: permissionAuthority,
  choice: permissionChoice,
}).refine(i => i.choice.surface === "phone" && i.choice.duration !== "always");

/**
 * What the phone reviews and signs. SPEND is only the paired review envelope
 * (the database accepts no other paired type); no amount is authorized.
 * `phoneRunId` is the separate waiting run of the phone grant, never the run
 * the permission is for.
 */
export function phonePermissionAction(phoneRunId: string, input: unknown): ExactAction {
  const parsed = phoneInput.parse(input);
  if (phoneRunId === parsed.authority.runId) throw new Error("Separate approval run required");
  return { tenantId: parsed.authority.tenantId, runId: id.parse(phoneRunId), type: "SPEND",
    toolName: phonePermissionTool, amountUsd: null, input: parsed };
}

export interface PhonePermissionRequest {
  // Authenticated owner pairing session (bindPairingRequest "owner"), never a body.
  owner: Scope;
  // The pending scoped approval and the exact permission it was created for.
  approvalId: string;
  authority: unknown;
  choice: unknown;
  // The phone the owner expects, compared with the one enrolled phone.
  phone: { deviceId: string; keyId: string; challengeHash: string };
  // Trusted task source under the pairing transaction: a server-created
  // WAITING_APPROVAL run of the same company, the live host, a fresh action id.
  attest(tx: Tx): Promise<Pick<Original,
    "runId" | "companyId" | "pipelineId" | "surface" | "relaySessionId" | "localActionId"> | null>;
}

// Exactly one verified phone of this owner session. Zero or two refuse.
async function onePhone(tx: Tx, owner: Scope, expected: PhonePermissionRequest["phone"]) {
  const now = await grantClockIn(tx);
  const phones = await tx.deviceCredential.findMany({
    where: { tenantId: owner.tenantId, userId: owner.userId, sessionId: owner.sessionId, revokedAt: null,
      enrolledAt: { lte: now }, delegationId: { not: null } },
    select: { publicKey: true, phoneSession: true, deviceId: true, keyId: true, challengeHash: true }, take: 2,
  });
  const [p] = phones;
  return phones.length === 1 && p && p.deviceId === expected.deviceId && p.keyId === expected.keyId &&
    p.challengeHash === expected.challengeHash ? p : null;
}

/**
 * Sends one pending scoped permission to the owner's one paired phone. Returns
 * the id of the phone grant, or null (one answer for every refusal). Runs on
 * the dedicated pairing executor; issue and delivery claim commit together, then
 * the phone is woken once (PAIRED_PRIVATE_PUSH), unless `quiet`: the phone that asked is in hand.
 */
export async function requestPhonePermission(transaction: AuthorityTransaction, request: PhonePermissionRequest,
  { quiet = false } = {}): Promise<string | null> {
  if (!phonePermissionEnabled()) return null;
  const owner = scopeSchema.safeParse(request.owner);
  const parsed = phoneInput.safeParse({ op: "allow-site", approvalId: request.approvalId,
    authority: request.authority, choice: request.choice });
  if (!owner.success || !parsed.success) return null;
  const { tenantId, userId, sessionId } = owner.data;
  const { authority, choice, approvalId } = parsed.data;
  const policy = scopedPolicy(authority);
  // Never ask for what claimPermission would refuse anyway.
  if (tenantId !== currentTenantId() || authority.tenantId !== tenantId || authority.userId !== userId ||
      policy === "deny" || authority.costMicros !== 0 || (policy !== "eligible" && choice.duration !== "once")) return null;
  const actionHash = computeActionHash(permissionAction(authority, choice));
  const source = quiet ? pairedOutbox(transaction) : pairedSender(transaction);
  try {
    return await source.transaction(async tx => {
      const box: { sent?: Pick<Original, "relaySessionId" | "localActionId" | "publicKey"> } = {};
      const issued = await issuePairedGrant(work => work(tx), async inner => {
        const now = await grantClockIn(inner);
        const task = await request.attest(inner);
        const phone = await onePhone(inner, owner.data, request.phone);
        if (!task || !phone || task.runId.startsWith("pr16_") || task.companyId !== authority.companyId ||
            choice.expiresAt <= now.getTime()) return null;
        // The approval must still be open and hold exactly this permission.
        if (!await inner.approval.findFirst({ where: { id: approvalId, tenantId, runId: authority.runId, actionHash,
          status: "PENDING", consumedAt: null, expiresAt: { gt: now } }, select: { id: true } })) return null;
        // One open question per approval.
        if (await inner.pairedApproval.findFirst({ where: { tenantId, recipientUserId: userId, localTaskId: approvalId,
          revokedAt: null, expiresAt: { gt: now }, approval: { tenantId, status: { not: "REJECTED" } } },
        select: { approvalId: true } })) return null;
        const action = phonePermissionAction(task.runId, parsed.data);
        const { relaySessionId, localActionId, surface, companyId, pipelineId, runId } = task;
        box.sent = { relaySessionId, localActionId, publicKey: phone.publicKey };
        return { action, description: "Site permission", original: {
          tenantId, recipientUserId: userId, ownerSessionId: sessionId, phoneSessionId: phone.phoneSession,
          publicKey: phone.publicKey, relaySessionId, surface, companyId, pipelineId, runId,
          localTaskId: approvalId, localActionId, actionHash: computeActionHash(action),
        } };
      });
      const { sent } = box;
      if (!issued || !sent) throw new Error("unavailable");
      const row = await source.lock(tx, owner.data, { side: "owner", relaySessionId: sent.relaySessionId,
        localActionId: sent.localActionId });
      const again = await onePhone(tx, owner.data, request.phone);
      if (!row || row.approvalId !== issued || again?.publicKey !== sent.publicKey ||
          !await source.claimAndEnqueue(tx, row, { kind: "approval", id: issued })) throw new Error("unavailable");
      return issued;
    });
  } catch {
    return null;
  }
}

/**
 * Copies the phone's signed verdict onto the scoped approval it names, once.
 * Runs as the ordinary runtime role in the caller's tenant transaction. Only the
 * signed path of the pairing role can decide a p16_ row or give it a channel
 * (guard_paired_decision), so verdict, user, device and time are read from there
 * and the caller supplies nothing but the permission to compare. The decision
 * time is the phone's: the use window and an earlier revoke count from it.
 * Null: nothing was changed.
 */
export async function applyPhonePermission(tx: Tx, phoneApprovalId: string, input: unknown):
  Promise<"APPROVED" | "REJECTED" | null> {
  const parsed = phoneInput.safeParse(input);
  if (!phonePermissionEnabled() || !phoneId.safeParse(phoneApprovalId).success || !parsed.success) return null;
  const { authority: a, choice, approvalId } = parsed.data;
  const { tenantId, userId, runId } = a;
  if (tenantId !== currentTenantId()) return null;
  const signed = await tx.approval.findFirst({
    where: { id: phoneApprovalId, tenantId, decidedBy: userId, decidedChannel: "phone", type: "SPEND", consumedAt: null },
    select: { runId: true, tenantId: true, status: true, nonce: true, actionHash: true, expiresAt: true, consumedAt: true,
      decidedAt: true, decidedClientId: true },
  });
  if (!signed?.decidedClientId || signed.runId === runId ||
      (signed.status !== "APPROVED" && signed.status !== "REJECTED")) return null;
  const now = await grantClockIn(tx);
  const expected = { tenantId, runId: signed.runId,
    actionHash: computeActionHash(phonePermissionAction(signed.runId, parsed.data)) };
  // A refusal is held to the same binding and time limits as a consent.
  if (!evaluateGrant({ ...signed, status: "APPROVED" }, expected, now, { useWindow: true }).ok) return null;
  const { count } = await tx.approval.updateMany({
    where: { id: approvalId, tenantId, runId, actionHash: computeActionHash(permissionAction(a, choice)),
      status: "PENDING", decidedAt: null, consumedAt: null, expiresAt: { gt: now } },
    data: { status: signed.status, decidedBy: userId, decidedAt: signed.decidedAt,
      decidedChannel: "phone", decidedClientId: signed.decidedClientId },
  });
  if (count !== 1) return null;
  await tx.activityLog.create({ select: { id: true }, data: { tenantId, actor: userId,
    action: `approval.${signed.status.toLowerCase()}`, resource: "approval", resourceId: approvalId,
    details: { gate: "site-permission", channel: "phone", phoneApprovalId, runId } } });
  return signed.status;
}

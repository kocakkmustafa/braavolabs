import { readPairedAudit } from "./paired-audit";
import { signedApproval } from "@braavo/core";
import { takePairingHandle } from "../device-pairing/handle";
import type { Prisma } from "@prisma/client";
import type { Request } from "express";
import { z } from "zod";
import { logger } from "../../lib/logger";
import type { AuthorityTransaction } from "../../lib/device-credential-store";
import { roleCan } from "../../lib/rbac";
import { currentTenantId } from "../../lib/tenant-context";
import { bindPairingRequest } from "../auth/pairing-sessions";
import { scopeSchema, type Scope } from "../device-pairing/contract";
import { beginSchema } from "../device-pairing/delegation-contract";
import { createRedisRegistryStore, type RegistryRedis } from "../relay/registry-store";
import { ACTION_HASH_VERSION, computeActionHash, isExactActionApprovalEnabled, type ExactAction } from "./exact-action";
import { grantClockIn } from "./grant-clock";
import { needsReadableScreen, screenShows } from "../run/effect-review";
import { wakeAfterClose } from "../../lib/lock-wake";

const id = scopeSchema.shape.sessionId;
const bindingSchema = z.strictObject({
  tenantId: id, recipientUserId: id, ownerSessionId: id, phoneSessionId: id,
  publicKey: beginSchema.shape.publicKey,
  surface: z.enum(["cli", "desktop"]), relaySessionId: id, localActionId: id, localTaskId: id,
  approvalId: id, runId: id, pipelineId: id, companyId: id,
  actionHash: z.string().regex(new RegExp("^v" + ACTION_HASH_VERSION + ":[a-f0-9]{64}$")),
  expiresAt: z.date(), revokedAt: z.null(), claimedAt: z.date().nullable(),
});
type Tx = Prisma.TransactionClient;
export type PairedApprovalBinding = z.infer<typeof bindingSchema>;
type Lookup = { side: "owner"; relaySessionId: string; localActionId: string }
  | { side: "phone"; approvalId: string };

// Backend-only persistence boundary. No default implementation, no client
// registration. The trusted producer must commit a unique immutable mapping
// from its verified task and canonical action to the exact platform grant.
export interface PairedApprovalSource {
  transaction: AuthorityTransaction;
  // Lock the single committed binding and its authorization dependencies in
  // this transaction. Ambiguous/missing mappings and retired relays return null.
  lock(tx: Tx, actor: Scope, lookup: Lookup): Promise<PairedApprovalBinding | null>;
  // CAS a live, unclaimed binding and insert one recipient/device outbox row
  // in the same transaction. Recheck expiry at the write. No network I/O.
  claimAndEnqueue(tx: Tx, row: PairedApprovalBinding, data: { kind: "approval"; id: string }): Promise<boolean>;
}

let source: PairedApprovalSource | undefined;
export function configurePairedApprovals(adapter: PairedApprovalSource) {
  if (source) throw new Error("Paired approvals already configured");
  source = adapter;
}

async function active(tx: Tx, b: PairedApprovalBinding, now: Date) {
  const { tenantId, recipientUserId: userId, ownerSessionId: sessionId, phoneSessionId: phoneSession, publicKey } = b;
  const account = { tenantId, userId };
  if (b.expiresAt <= now || sessionId === phoneSession) return false;
  const user = await tx.user.findFirst({
    where: { id: userId, tenantId, emailVerifiedAt: { not: null },
      companyMemberships: { some: { tenantId, companyId: b.companyId } } },
    select: { role: true },
  });
  if (!user || !roleCan(user.role, "approval:decide")) return false;
  const sessions = await tx.pairingSession.count({ where: {
    ...account, revokedAt: null, authenticatedAt: { lte: now }, expiresAt: { gt: now },
    OR: [{ id: sessionId, side: "owner" }, { id: phoneSession, side: "phone" }],
  } });
  if (sessions !== 2) return false;
  // validUntil limits enrollment. The enrolled key remains subject to
  // revocation and both live sessions. Never fall back to a push device.
  const key = await tx.deviceCredential.findFirst({
    where: { ...account, sessionId, phoneSession, publicKey, enrolledAt: { lte: now }, revokedAt: null },
    select: { delegationId: true, challengeHash: true, deviceId: true, keyId: true },
  });
  if (!key?.delegationId || !await tx.pairingIntent.findFirst({
    where: { ...account, id: key.delegationId, sessionId, phoneSession, publicKey,
      deviceId: key.deviceId, keyId: key.keyId, challengeHash: key.challengeHash,
      decision: "APPROVE", claimedAt: { lte: now } }, select: { id: true },
  })) return false;
  const grant = await tx.approval.findFirst({
    where: { id: b.approvalId, tenantId, runId: b.runId, actionHash: b.actionHash,
      status: "PENDING", consumedAt: null, decidedAt: null, decidedBy: null,
      expiresAt: { gt: now }, createdAt: { lte: now },
      run: { tenantId, ownerUserId: userId, workspaceId: b.companyId, pipelineId: b.pipelineId,
        status: "WAITING_APPROVAL", state: "NEEDS_APPROVAL", completedAt: null,
        OR: [{ deadline: null }, { deadline: { gt: now } }],
        pipeline: { companyId: b.companyId, company: { tenantId } } },
    }, select: { nonce: true },
  });
  return !!grant?.nonce;
}

// A relay event is a wakeup only. The phone asks by platform id only.
// Never disclose which prerequisite failed or return an action/decision token.
export async function pairedApproval(req: Request, lookup: Lookup) {
  const adapter = source;
  if (!adapter) return null;
  const secret = takePairingHandle(req);
  if (!secret || !req.auth || !isExactActionApprovalEnabled() || req.auth.tenantId !== currentTenantId()) return null;
  const verified = new WeakMap<Request, Scope>();
  if (!await bindPairingRequest(verified, req, lookup.side, secret)) return null;
  const actor = verified.get(req);
  if (!actor || actor.userId !== req.auth.userId || actor.tenantId !== req.auth.tenantId) return null;
  return adapter.transaction(async tx => {
    const parsed = bindingSchema.safeParse(await adapter.lock(tx, actor, lookup));
    if (!parsed.success) return null;
    const b = parsed.data;
    if (b.tenantId !== actor.tenantId || b.recipientUserId !== actor.userId) return null;
    if (lookup.side === "owner") {
      if (b.ownerSessionId !== actor.sessionId || b.relaySessionId !== lookup.relaySessionId ||
          b.localActionId !== lookup.localActionId || b.claimedAt !== null) return null;
    } else if (b.phoneSessionId !== actor.sessionId || b.approvalId !== lookup.approvalId || !b.claimedAt) return null;

    const { redis } = await import("../../lib/redis");
    const { relayHostEnd } = await import("../relay/bus");
    const registry = createRedisRegistryStore(redis as unknown as RegistryRedis);
    const relay = await registry.load(actor.tenantId, b.relaySessionId);
    // The host-end marker can precede persistence of the terminal registry
    // record. Unlike ordinary mirrors, an unavailable marker must fail closed.
    if (await redis.get(relayHostEnd(actor.tenantId, b.relaySessionId)) !== null) return null;
    if (!relay || relay.status !== "active" || relay.sessionId !== b.relaySessionId || relay.surface !== b.surface ||
        relay.tenantId !== actor.tenantId || relay.userId !== actor.userId) return null;
    const now = await grantClockIn(tx);
    if ((b.claimedAt && b.claimedAt > now) || !await active(tx, b, now)) return null;
    if (lookup.side === "owner") {
      if (!await adapter.claimAndEnqueue(tx, b, { kind: "approval", id: b.approvalId })) {
        throw new Error("Paired approval claim lost");
      }
      return null;
    }
    return { approvalId: b.approvalId, runId: b.runId, pipelineId: b.pipelineId, companyId: b.companyId };
  });
}

const confirmation = z.strictObject({
  confirmed: z.literal(true),
  decision: z.enum(["APPROVED", "REJECTED"]),
  envelope: z.record(z.string(), z.unknown()),
});

// BIL-02: this review has parts only a newer app can show. An app says it can
// with a header; without it nothing is disclosed and no yes is taken.
export const showsHeader = "X-Braavo-Shows";
export const phoneTooOld = {
  error: "update_required",
  message: "This request does something on your computer that this version cannot show. Update the Braavolabs app to read what would be done.",
} as const;

// Only the original phone can fetch the full review. Nothing here belongs
// in a notification, watch message, error report or tenant-wide list.
export async function phoneDecision(req: Request, operation: "review" | "decide") {
  const adapter = source;
  const approvalId = req.params.id;
  if (typeof approvalId !== "string" || !adapter || process.env.PAIRED_PHONE_DECISIONS !== "true" || !isExactActionApprovalEnabled() ||
      !/^p16_[a-f0-9-]{36}$/.test(approvalId) || !req.auth || currentTenantId() !== req.auth.tenantId ||
      !req.is("application/json")) return null;
  const choice = operation === "decide" ? confirmation.safeParse(req.body).data : null;
  if (operation === "decide" ? !choice : !z.strictObject({}).safeParse(req.body).success) return null;
  const secret = takePairingHandle(req);
  const verified = new WeakMap<Request, Scope>();
  if (!secret || !await bindPairingRequest(verified, req, "phone", secret)) return null;
  const actor = verified.get(req);
  if (!actor || actor.userId !== req.auth.userId || actor.tenantId !== req.auth.tenantId) return null;
  const { readPairedReview, commitPairedDecision } = await import("../../lib/paired-outbox");
  const { phonePermissionTool } = await import("./phone-permission");
  const { phoneControlTool, settlePhoneControl } = await import("./phone-control");
  let permission: unknown;
  const decided: { control?: ExactAction } = {};
  let clicked = false;
  const outcome = await adapter.transaction(async tx => {
    const review = await readPairedReview(tx, actor, approvalId);
    if (!review) return null;
    const { binding: b, action, nonce, deviceId, keyId } = review;
    if (b.approvalId !== approvalId || b.recipientUserId !== actor.userId || b.tenantId !== actor.tenantId ||
        b.phoneSessionId !== actor.sessionId || !b.claimedAt || b.revokedAt ||
        action.type !== "SPEND" || action.tenantId !== actor.tenantId || action.runId !== b.runId ||
        computeActionHash(action) !== b.actionHash) return null;
    const readable = needsReadableScreen(action);
    const shown = readable && screenShows(req.get(showsHeader), action);
    if (readable && !shown && choice?.decision !== "REJECTED") return phoneTooOld;
    const fields = { ...actor, sessionId: b.ownerSessionId, deviceId, keyId, runId: b.runId, approvalId, actionId: b.localActionId,
      actionHash: b.actionHash, nonce, expiresAtMs: b.expiresAt.getTime() };
    if (!signedApproval.signingInput({ ...fields, decision: "APPROVED" })) return null;
    const result = { fields, companyId: b.companyId, pipelineId: b.pipelineId, surface: b.surface,
        action: { toolName: action.toolName, amountUsd: action.amountUsd, input: action.input } };
    if (Buffer.byteLength(JSON.stringify(result)) > 16384) return null;
    // AJS-08: the relay session the phone later compares with what it signs for
    // a Stop. Sent only with the Stop record ON; the phone refuses unknown keys.
    // It is outside the limit above: the switch never makes an approval unreadable.
    if (!choice) return process.env.PAIRED_PHONE_STOP === "true" ? { ...result, relaySessionId: b.relaySessionId } : result;
    // Re-lock and verify the exact envelope against DB state in this same transaction.
    if (!await commitPairedDecision(tx, actor, approvalId, choice.decision, choice.envelope, ...(shown ? [true] : []))) return null;
    if (action.toolName === phonePermissionTool) permission = action.input;
    if (action.toolName === phoneControlTool) decided.control = action;
    clicked = action.toolName === "computer.click.v1";
    return { success: true, approvalId, actionHash: b.actionHash, decision: choice.decision };
  });
  // The signed decision is committed. Only now does the runtime role copy a site
  // permission onto its scoped approval (ONY-06 d). The signature stands even if
  // that fails: the permission then stays unusable and the copy can be repeated.
  if (outcome && permission !== undefined) {
    const { copyPhoneVerdict } = await import("./site-permission-request");
    const applied = await copyPhoneVerdict({ tenantId: actor.tenantId, userId: actor.userId }, approvalId, permission).catch(() => null);
    if (!applied) logger.warn({ approvalId }, "phone site permission not applied");
  }
  // OTO-02: the control is decided with the signature. Now the run goes on and the order is sent, as in the decide route.
  if (outcome && decided.control && choice) {
    await settlePhoneControl({ tenantId: actor.tenantId, userId: actor.userId }, decided.control, choice.decision)
      .catch((err: Error) => logger.error({ approvalId, err: err?.name }, "phone control not carried out"));
  }
  if (outcome && "decision" in outcome) wakeAfterClose(actor.tenantId);
  // BIL-05: decided, so the picture is of no more use. The answer does not wait for it: without this it
  // ends by its own time (60 s at most), and after a decision nobody can read it.
  if (outcome && "decision" in outcome && clicked) {
    void import("../agent/approval-frame-store").then(({ dropFrame }) => dropFrame(actor.tenantId, approvalId)).catch(() => undefined);
  }
  return outcome;
}

export function pairedAudit(req: Request) {
  return readPairedAudit(req, source?.transaction);
}

// Server-side pipeline producer only. Keep the configured sender's
// post-commit boundary around issuance and the sole outbox claim.
export function pairedTaskSource() {
  return source;
}

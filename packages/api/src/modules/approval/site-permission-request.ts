// BRA-474 ONY-06 d. The question behind a site permission: the user's own
// computer asks for one, the user answers on that computer (decide route with
// the client proof) or on the paired phone (phone-permission.ts), and the
// computer claims the answer. Routes: site-permission-router.ts.
// The caller names only the site, the duration and where it wants to be asked.
// Every authority value is read here from server state, and the exact question
// is kept beside its approval, bound by the approval's action hash. Asking and
// claiming grant nothing by themselves: without a stamped decision of the same
// user claimPermission refuses.
// The question never decides over the run: a refusal or an expiry does not
// cancel it, an approval does not start it (settleQuestionRun).
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import type { Request } from "express";
import { z } from "zod";
import { tenantTx } from "../../lib/db";
import { pairingAuthority } from "../../lib/device-credential-store";
import { logger } from "../../lib/logger";
import { bindPairingRequest } from "../auth/pairing-sessions";
import { scopeSchema, type Scope } from "../device-pairing/contract";
import { takePairingHandle } from "../device-pairing/handle";
import { executionAnchorPrefix } from "../run/anchor-run";
import type { JobState } from "../run/job-state";
import { assertTransitioned, revertRunAfterEnqueueFailure } from "../run/resume";
import { isJobStateDualWriteEnabled, transitionRun, type RunTransitionClient } from "../run/transition";
import { buildApprovalStamp, computeActionHash } from "./exact-action";
import { grantClockIn } from "./grant-clock";
import { applyPhonePermission, phonePermissionEnabled, requestPhonePermission } from "./phone-permission";
import {
  PERMISSION_QUESTION, claimPermission, currentPolicyRevision, observePermissionRole, permissionAction,
  permissionAuthority, permissionChoice, scopedPolicy,
} from "./scoped-policy";

type Tx = Prisma.TransactionClient;
type Actor = { tenantId: string; userId: string };

/** Time to answer and to claim the answer. */
export const QUESTION_TTL_MS = 10 * 60_000;
/** How long the permission itself lasts. "once" ends with its question. */
const LASTS_MS = { once: QUESTION_TTL_MS, task: 24 * 60 * 60_000, always: 30 * 24 * 60 * 60_000 };
const ANCHOR_TTL_MS = 5 * 60_000;

const id = z.string().regex(/^[a-zA-Z0-9_:-]{1,200}$/);
export const permissionContext = z.strictObject({
  companyId: id, agentId: id, runId: id, planVersion: z.number().int().positive().max(2147483647),
});
export const permissionRequest = z.strictObject({
  context: permissionContext,
  origin: permissionAuthority.shape.origin,
  duration: z.enum(["once", "task", "always"]),
  surface: z.enum(["desktop", "cli", "phone"]),
  // Only for surface "phone": the live host and the one phone of this owner.
  phone: z.strictObject({
    relaySessionId: scopeSchema.shape.sessionId,
    host: z.enum(["desktop", "cli"]),
    deviceId: z.string().min(1).max(200),
    keyId: z.string().min(1).max(200),
    challengeHash: z.string().regex(/^[0-9a-f]{64}$/),
  }).optional(),
}).refine(b => (b.surface === "phone") === (b.phone !== undefined) && !(b.surface === "phone" && b.duration === "always"));

const question = z.object({ authority: permissionAuthority, choice: permissionChoice, phoneApprovalId: id.optional() });

/** The stored question, "invalid" when the key is there but unreadable, null for every other approval. */
export function permissionQuestion(approval: { type: string; metadata: unknown }): z.infer<typeof question> | "invalid" | null {
  const meta = approval.metadata;
  if (approval.type !== "INPUT" || !meta || typeof meta !== "object" || Array.isArray(meta) || !(PERMISSION_QUESTION in meta)) return null;
  const parsed = question.safeParse((meta as Record<string, unknown>)[PERMISSION_QUESTION]);
  return parsed.success ? parsed.data : "invalid";
}

/**
 * After a question was answered or lapsed. It counted as an open approval of the
 * run, so another approval decided meanwhile could not resume the run: do that
 * now, and only that. A run that does not wait, or waits for something else, is
 * left alone. The caller enqueues after its commit (startAfterQuestion).
 */
export async function settleQuestionRun(tx: Tx, asked: { id: string; createdAt: Date }, runId: string, tenantId: string):
  Promise<{ enqueue: boolean; from: JobState }> {
  const still = { enqueue: false, from: "NEEDS_APPROVAL" as JobState };
  // A write that changes nothing: takes the run's row lock before the gates are
  // read, in the order of the decide route, so two last decisions see each other.
  const { count } = await tx.run.updateMany({ where: { id: runId, tenantId, status: "WAITING_APPROVAL" }, data: { tenantId } });
  if (count !== 1) return still;
  const others = { runId, id: { not: asked.id }, type: { not: "HANDOFF" as const }, run: { tenantId } };
  if (await tx.approval.findFirst({ where: { ...others, status: "PENDING" }, select: { id: true } }) ||
      !await tx.approval.findFirst({ where: { ...others, status: "APPROVED", decidedAt: { gte: asked.createdAt } },
        select: { id: true } })) return still;
  const client = tx as unknown as RunTransitionClient;
  const first = await transitionRun(client, runId, "RESUMING",
    { tenantId, legacyUnchecked: true, onlyIfStatus: ["WAITING_APPROVAL"] });
  if (!first.ok) return still;
  if (isJobStateDualWriteEnabled()) {
    assertTransitioned(await transitionRun(client, runId, "RUNNING", { tenantId }),
      { status: 409, message: "Run cannot be resumed from its current state" });
  }
  return { enqueue: true, from: first.from };
}

/** After the commit of settleQuestionRun. Never throws: the decision stands. */
export async function startAfterQuestion(runId: string, tenantId: string, settled: { enqueue: boolean; from: JobState }) {
  if (!settled.enqueue) return;
  try {
    const { enqueueRun } = await import("../pipeline/runner");
    await enqueueRun(runId);
  } catch (err) {
    const reverted = await tenantTx(tx => revertRunAfterEnqueueFailure(tx as unknown as RunTransitionClient, runId, tenantId,
      settled.from)).catch(() => false);
    logger.error({ runId, reverted, err }, "Run not queued after a site permission question, manual /resume required");
  }
}

export interface AskedPermission { decisionId: string; actionHash: string; expiresAt: number; phoneApprovalId?: string }

/** Null: refused, nothing is left open. */
export async function askSitePermission(req: Request, actor: Actor, input: z.infer<typeof permissionRequest>):
  Promise<AskedPermission | null> {
  const { context, origin, duration, surface, phone } = input;
  const secret = takePairingHandle(req);
  const transaction = pairingAuthority();
  let owner: Scope | undefined;
  if (phone) {
    if (!phonePermissionEnabled() || !transaction || !secret) return null;
    const verified = new WeakMap<Request, Scope>();
    if (!await bindPairingRequest(verified, req, "owner", secret)) return null;
    owner = verified.get(req);
    if (!owner || owner.tenantId !== actor.tenantId || owner.userId !== actor.userId) return null;
  }
  const { tenantId, userId } = actor;
  const { runId, companyId, agentId } = context;
  const asked = await tenantTx(async tx => {
    // Lock order of every check: authority rows, then the tenant epoch.
    const authorizationRevision = await observePermissionRole(tx, { ...actor, ...context });
    if (!authorizationRevision) return null;
    const user = await tx.user.findFirst({ where: { id: userId, tenantId }, select: { role: true } });
    const agent = await tx.agent.findFirst({ where: { id: agentId, companyId, company: { tenantId } }, select: { autonomy: true } });
    const policyRevision = await currentPolicyRevision(tx, tenantId);
    if (!user || !agent || !policyRevision) return null;
    const authority = permissionAuthority.parse({ ...actor, ...context, role: user.role, authorizationRevision, policyRevision,
      toolName: "browser.read", origin, baseline: "inherit", restriction: "inherit",
      // A supervised agent is asked about every single read.
      mode: agent.autonomy === "SUPERVISED" ? "ask" : "auto", costMicros: 0, thresholdMicros: 1 });
    if (scopedPolicy(authority) !== "eligible" && duration !== "once") return null;
    const now = await grantClockIn(tx);
    // One open question per person and run.
    if (await tx.approval.findFirst({ where: { tenantId, runId, type: "INPUT", status: "PENDING", expiresAt: { gt: now },
      metadata: { path: [PERMISSION_QUESTION, "authority", "userId"], equals: userId } }, select: { id: true } })) return null;
    const choice = permissionChoice.parse({ duration, surface, expiresAt: now.getTime() + LASTS_MS[duration],
      actionHash: computeActionHash({ tenantId, runId, type: "browser.read", toolName: "browser.read", input: { origin }, amountUsd: null }) });
    const stamp = buildApprovalStamp(permissionAction(authority, choice), now, QUESTION_TTL_MS);
    const row = await tx.approval.create({ data: { ...stamp, runId, type: "INPUT", status: "PENDING",
      description: "Site permission", createdAt: now,
      metadata: { toolName: "browser.read", [PERMISSION_QUESTION]: { authority, choice } } },
    select: { id: true, createdAt: true } });
    const run = await tx.run.findFirst({ where: { id: runId, tenantId }, select: { pipelineId: true } });
    await tx.activityLog.create({ select: { id: true }, data: { tenantId, actor: userId, action: "site_permission.request",
      resource: "approval", resourceId: row.id, details: { runId, origin, duration, surface } } });
    return run && { row, authority, choice, stamp, pipelineId: run.pipelineId };
  });
  if (!asked) return null;
  const { row, authority, choice, stamp, pipelineId } = asked;
  const out = { decisionId: row.id, actionHash: stamp.actionHash, expiresAt: stamp.expiresAt.getTime() };
  if (!phone) return out;

  // The separate waiting run the phone grant needs (never the executing run).
  const anchor = executionAnchorPrefix + randomUUID();
  let phoneApprovalId: string | null = null;
  try {
    await tenantTx(async tx => tx.run.create({ select: { id: true }, data: { id: anchor, tenantId, workspaceId: companyId, pipelineId,
      ownerUserId: userId, trigger: "manual", status: "WAITING_APPROVAL", state: "NEEDS_APPROVAL", input: {},
      deadline: new Date((await grantClockIn(tx)).getTime() + ANCHOR_TTL_MS) } }));
    phoneApprovalId = await requestPhonePermission(transaction!, { owner: owner!, approvalId: row.id, authority, choice,
      phone: { deviceId: phone.deviceId, keyId: phone.keyId, challengeHash: phone.challengeHash },
      attest: async () => ({ runId: anchor, companyId, pipelineId, surface: phone.host,
        relaySessionId: phone.relaySessionId, localActionId: randomUUID() }) });
    if (phoneApprovalId) {
      // Kept so that a copy that was lost after the signature can be repeated at claim.
      const kept = await tenantTx(tx => tx.approval.updateMany({ where: { id: row.id, tenantId, runId }, data: { metadata: {
        toolName: "browser.read", [PERMISSION_QUESTION]: { authority, choice, phoneApprovalId } } } }));
      if (kept.count === 1) return { ...out, phoneApprovalId };
    }
  } catch (err) {
    logger.warn({ approvalId: row.id, err: err instanceof Error ? err.name : "error" }, "phone site permission not sent");
    // Sent, but the link was not kept: the phone can still decide it.
    if (phoneApprovalId) return { ...out, phoneApprovalId };
  }
  // Nobody was asked: close the question again.
  const settled = await tenantTx(async tx => {
    const { count } = await tx.approval.updateMany({ where: { id: row.id, tenantId, runId, status: "PENDING" },
      data: { status: "REJECTED", decidedAt: await grantClockIn(tx),
        metadata: { toolName: "browser.read", closedBy: "system:not-sent" } } });
    return count === 1 ? settleQuestionRun(tx, row, runId, tenantId) : null;
  });
  if (settled) await startAfterQuestion(runId, tenantId, settled);
  await closeAnchor(actor, anchor);
  return null;
}

async function closeAnchor(actor: Actor, runId: string) {
  const { closeGrantAnchor } = await import("../run/execution-grant-request");
  await closeGrantAnchor(actor, runId).catch(() => logger.warn({ runId }, "phone permission anchor not closed"));
}

/**
 * The phone's signed verdict onto its question, then the run and the anchor.
 * Called right after the signature and again at claim when that copy was lost.
 */
export async function copyPhoneVerdict(actor: Actor, phoneApprovalId: string, input: unknown) {
  const { tenantId } = actor;
  const done = await tenantTx(async tx => {
    const verdict = await applyPhonePermission(tx, phoneApprovalId, input);
    if (!verdict) return null;
    const { approvalId } = input as { approvalId: string };
    const asked = await tx.approval.findFirst({ where: { id: approvalId, tenantId }, select: { id: true, createdAt: true, runId: true } });
    const signed = await tx.approval.findFirst({ where: { id: phoneApprovalId, tenantId }, select: { runId: true } });
    if (!asked || !signed) throw new Error("site permission question gone");
    return { verdict, runId: asked.runId, anchor: signed.runId, settled: await settleQuestionRun(tx, asked, asked.runId, tenantId) };
  });
  if (!done) return null;
  await startAfterQuestion(done.runId, tenantId, done.settled);
  await closeAnchor(actor, done.anchor);
  return done.verdict;
}

export type ClaimStatus = "pending" | "claimed" | "refused" | "used";

/**
 * Turns the caller's own answered question into its permission, once. "claimed"
 * is said to one call only: for "once" it is the permission for one read.
 */
export async function claimSitePermission(actor: Actor, decisionId: string): Promise<ClaimStatus> {
  const { tenantId, userId } = actor;
  const read = (tx: Tx) => tx.approval.findFirst({ where: { id: decisionId, tenantId, run: { tenantId } },
    select: { id: true, type: true, metadata: true, status: true, expiresAt: true, consumedAt: true } });
  const first = await tenantTx(async tx => ({ row: await read(tx), now: await grantClockIn(tx) }));
  const asked = first.row && permissionQuestion(first.row);
  if (!first.row || !asked || asked === "invalid" || asked.authority.userId !== userId) return "refused";
  const { authority, choice, phoneApprovalId } = asked;
  if (first.row.status === "PENDING") {
    if (phoneApprovalId) await copyPhoneVerdict(actor, phoneApprovalId, { op: "allow-site", approvalId: decisionId, authority, choice });
  }
  return tenantTx(async tx => {
    const row = await read(tx);
    if (!row?.expiresAt) return "refused";
    if (row.status === "PENDING") return row.expiresAt > await grantClockIn(tx) ? "pending" : "refused";
    if (row.status !== "APPROVED") return "refused";
    if (row.consumedAt) return "used";
    if (!await claimPermission(tx, authority, choice, decisionId)) return "refused";
    await tx.activityLog.create({ select: { id: true }, data: { tenantId, actor: userId, action: "site_permission.claim",
      resource: "scoped_permission", resourceId: decisionId,
      details: { runId: authority.runId, origin: authority.origin, duration: choice.duration, surface: choice.surface } } });
    return "claimed";
  });
}

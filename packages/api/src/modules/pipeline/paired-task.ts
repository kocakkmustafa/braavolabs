import { randomUUID } from "node:crypto";
import type { Request } from "express";
import { z } from "zod";
import { prisma } from "../../lib/db";
import { currentTenantId } from "../../lib/tenant-context";
import { issuePairedGrant } from "../../lib/paired-outbox";
import { AppError } from "../../middleware/error";
import { bindPairingRequest } from "../auth/pairing-sessions";
import { takePairingHandle } from "../device-pairing/handle";
import { scopeSchema, type Scope } from "../device-pairing/contract";
import { computeActionHash, isExactActionApprovalEnabled } from "../approval/exact-action";
import { pairedTaskSource } from "../approval/paired-approval";
import { grantClockIn } from "../approval/grant-clock";
import { buildStepAction, stepRequiresApproval } from "./step-approval";
import { runCostConsentEnabled } from "../spend-cap/run-cost-quote";

const request = z.strictObject({
  relaySessionId: scopeSchema.shape.sessionId,
  surface: z.enum(["desktop", "cli"]),
  requestId: z.string().uuid().transform(value => value.toLowerCase()),
  deviceId: z.string().min(1).max(200),
  keyId: z.string().min(1).max(200),
  challengeHash: z.string().regex(/^[0-9a-f]{64}$/),
});
const single = z.tuple([z.object({
  name: z.string().min(1), agentRole: z.string().min(1), config: z.record(z.string(), z.unknown()),
})]);
const unavailable = () => new AppError(409, "Paired step review unavailable");

// The host requests a new server task, never a mapping to an existing
// run. A relay event, run input or caller-selected key cannot issue it.
export async function preparePairedTask(req: Request, pipeline: {
  id: string; companyId: string; pipelineType: string; steps: unknown;
}) {
  const source = pairedTaskSource();
  const secret = takePairingHandle(req);
  const parsed = request.safeParse(req.body?.pairedStep);
  const steps = single.safeParse(pipeline.steps);
  const verified = new WeakMap<Request, Scope>();
  if (process.env.PAIRED_PIPELINE_TASKS !== "true" || !isExactActionApprovalEnabled() ||
      process.env.PAIRED_APPROVAL_OUTBOX !== "true" || process.env.PAIRED_PHONE_DECISIONS !== "true" ||
      !source || !secret || !parsed.success || pipeline.pipelineType !== "SEQUENTIAL" ||
      !steps.success || !stepRequiresApproval(steps.data[0].config) || "orderedApprovers" in steps.data[0].config || // EKP-08: signed in its own way
     
      // MAL-02: the caller has already checked the consent against the current quote.
      Object.keys(req.body).some(k => k !== "pairedStep" && !(k === "costConsent" && runCostConsentEnabled())) ||
      !await bindPairingRequest(verified, req, "owner", secret)) throw unavailable();
  const actor = verified.get(req);
  if (!actor || actor.tenantId !== currentTenantId() || actor.userId !== req.auth?.userId ||
      actor.tenantId !== req.auth.tenantId) throw unavailable();
  const { tenantId, userId, sessionId } = actor;
  const { relaySessionId, surface, requestId } = parsed.data;
  const resolvePhone = async (tx: Parameters<typeof grantClockIn>[0]) => {
    const now = await grantClockIn(tx);
    const phones = await tx.deviceCredential.findMany({
      where: { tenantId, userId, sessionId, revokedAt: null, enrolledAt: { lte: now }, delegationId: { not: null } },
      select: { publicKey: true, phoneSession: true, deviceId: true, keyId: true, challengeHash: true }, take: 2,
    });
    if (phones.length !== 1) throw unavailable();
    const expected = parsed.data;
    if (phones[0].deviceId !== expected.deviceId || phones[0].keyId !== expected.keyId ||
        phones[0].challengeHash !== expected.challengeHash) throw unavailable();
    return { ...phones[0], deadline: new Date(now.getTime() + 300_000) };
  };
  const target = await source.transaction(resolvePhone);
  const step = steps.data[0];
  const runId = "pr16_" + randomUUID();
  const stepAction = buildStepAction({ tenantId, runId, stepIndex: 0, stepName: step.name,
    agentRole: step.agentRole, config: step.config });
  // Separate domain from executable STEP grants. The phone signs a
  // review of this snapshot only. No ordinary grant consumer may use it.
  const action = { ...stepAction, type: "SPEND", toolName: "pipeline.step.review.v1" };
  const original = {
    tenantId, recipientUserId: userId, ownerSessionId: sessionId, phoneSessionId: target.phoneSession,
    publicKey: target.publicKey, relaySessionId, surface, companyId: pipeline.companyId, pipelineId: pipeline.id,
    runId, localTaskId: runId, localActionId: randomUUID(), actionHash: computeActionHash(action),
  };
  return {
    data: { id: runId, deadline: target.deadline, idempotencyKey: "paired-step:" + userId + ":" + requestId,
      status: "WAITING_APPROVAL" as const, state: "NEEDS_APPROVAL" as const },
    async issue() {
      // The DB trigger locks and compares the run owner, company, live
      // delegation and sessions. Claim under the same locks or roll back.
      const approvalId = await source.transaction(async tx => {
        const id = await issuePairedGrant(work => work(tx), async () => ({
          original, action, description: "Pipeline step review",
        }));
        if (!id) throw unavailable();
        const row = await source.lock(tx, actor, { side: "owner", relaySessionId, localActionId: original.localActionId });
        const current = await resolvePhone(tx);
        if (current.publicKey !== target.publicKey || current.phoneSession !== target.phoneSession ||
            !row || row.approvalId !== id || row.expiresAt > target.deadline ||
            !await source.claimAndEnqueue(tx, row, { kind: "approval", id })) throw unavailable();
        return id;
      });
      await prisma.activityLog.create({ data: { tenantId, actor: "system", action: "approval.requested",
        resource: "approval", resourceId: approvalId, details: { gate: "paired-step", runId } } });
      return approvalId;
    },
  };
}

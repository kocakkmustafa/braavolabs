import { randomUUID } from "node:crypto";
import type { Request } from "express";
import { z } from "zod";
import { pairingAuthority } from "../../lib/device-credential-store";
import { runWithTenant } from "../../lib/tenant-context";
import { framesEnabled } from "../agent/approval-frame";
import { computerAction } from "../agent/computer-step";
import { computeActionHash } from "../approval/exact-action";
import { grantClockIn } from "../approval/grant-clock";
import { scopeSchema } from "../device-pairing/contract";
import { takePairingHandle } from "../device-pairing/handle";
import { scoped } from "./execution-assignment";
import { executionGrantEnabled, liveApprovalFor, sendToPhone } from "./execution-grant";
import { anchorPrefix, closeExpiredAnchors, closeGrantAnchor, overMeanwhile, takeBackQuestions, verifiedOwner } from "./execution-grant-request";
import { uuidSchema } from "./executor-contract";
import { assignmentRefused } from "./executor-dispatch";
import { lookSchema } from "./look-input";
import { liveProposal } from "./proposal-run";

// BRA-455 BIL-02: a click an agent asked for. Nobody can approve a point without the
// picture it is on, so the proposal first waits as a look (`computer.look`, no effect, never
// dispatched): the computer that claimed it takes its preview and names the picture here,
// and the server builds the `computer.click.v1` review from the agent's app and point. The
// host chooses neither; it only says what its window and its picture are, and whether it would
// click without bringing the app to the front. All of it is in the signed review. The picture
// itself goes over agent/approval-frame.md: without that transport nobody is asked. A yes to it is
// still no click: the effect step written after it has its own execution grant.
/** A picture is good for one minute (`computer.click.v1`). */
const pictureMs = 60_000;

const id = scopeSchema.shape.sessionId;
const points = z.number().int().positive().max(65_536);
const request = z.strictObject({
  relaySessionId: id,
  requestId: uuidSchema,
  deviceId: z.string().min(1).max(200),
  keyId: z.string().min(1).max(200),
  challengeHash: z.string().regex(/^[0-9a-f]{64}$/),
  preview: z.strictObject({
    computerSessionId: id,
    windowId: z.number().int().positive().max(0xffff_ffff),
    windowTitle: z.string().max(500).refine(title => !/\p{Surrogate}/u.test(title)),
    background: z.literal(true).optional(),
    revision: z.number().int().safe().positive(),
    pngSha256: z.string().regex(/^[0-9a-f]{64}$/),
    pointsWidth: points,
    pointsHeight: points,
    // How old the picture is by the computer's own clock; the two clocks need not agree.
    ageMs: z.number().int().nonnegative().max(pictureMs - 1),
  }),
});

export type ClickRequested = { approvalId: string; expiresAtMs: number; phone: { deviceId: string; keyId: string };
  // The point the phone is asked about, for the screen of the computer.
  click: { app: string; x: number; y: number } };

/** POST /executor/v1/assignments/:assignmentId/click. null: refused, one answer for every reason. */
export async function requestClick(req: Request, assignmentId: string): Promise<ClickRequested | null> {
  const secret = takePairingHandle(req);
  const transaction = pairingAuthority();
  const parsed = request.safeParse(req.body);
  if (process.env.COMPUTER_ACTIONS !== "true" || !framesEnabled() || !executionGrantEnabled() || !transaction || !secret || !parsed.success ||
      !req.auth || !uuidSchema.safeParse(assignmentId).success) return null;
  const owner = await verifiedOwner(req, secret);
  if (!owner) return null;
  const actor = { tenantId: owner.tenantId, userId: owner.userId };
  const { preview, ...body } = parsed.data;
  return runWithTenant(actor.tenantId, async () => {
    // ONY-05: the look was claimed before a global Stop or an agent lock; nobody is asked after it.
    if (await assignmentRefused(actor, assignmentId)) return null;
    await closeExpiredAnchors(actor);
    if (await transaction(tx => liveApprovalFor(tx, actor.tenantId, assignmentId))) return null;
    const asked = await scoped(actor.tenantId, async tx => {
      const now = await grantClockIn(tx);
      const a = await tx.executionAssignment.findFirst({ where: { id: assignmentId, tenantId: actor.tenantId,
        userId: actor.userId, ended: false, sequence: { gt: 0 }, expiresAt: { gt: now } } });
      const proposal = a && await liveProposal(tx, actor, a.runId);
      if (!a || !proposal || proposal === "other" ||
          (proposal.window !== null && proposal.window !== preview.windowTitle)) return null;
      const step = await tx.runStep.findFirst({ where: { id: a.stepId, runId: a.runId, status: "RUNNING", startedAt: a.attempt,
        run: { tenantId: actor.tenantId, ownerUserId: actor.userId } },
      select: { input: true, run: { select: { workspaceId: true, pipelineId: true } } } });
      const look = lookSchema.safeParse(step?.input);
      if (!step?.run.workspaceId || !look.success || look.data.x >= preview.pointsWidth || look.data.y >= preview.pointsHeight) return null;
      const capturedAtMs = now.getTime() - preview.ageMs;
      // No longer than the picture: the approval's own time is the least of all of these.
      const run = await tx.run.create({ data: { id: anchorPrefix + randomUUID(), tenantId: actor.tenantId,
        workspaceId: step.run.workspaceId, pipelineId: step.run.pipelineId, ownerUserId: actor.userId,
        trigger: "manual", status: "WAITING_APPROVAL", state: "NEEDS_APPROVAL", input: {},
        deadline: new Date(capturedAtMs + pictureMs),
        idempotencyKey: "computer-click:" + actor.userId + ":" + body.requestId }, select: { id: true } });
      return { a, look: look.data, capturedAtMs, runId: run.id, companyId: step.run.workspaceId, pipelineId: step.run.pipelineId };
    }).catch(() => null);
    if (!asked) return null;
    const { a, look, capturedAtMs, runId } = asked;
    const sent = await sendToPhone(transaction, owner, { deviceId: body.deviceId, keyId: body.keyId, challengeHash: body.challengeHash },
      async (tx, phone) => {
        if (await liveApprovalFor(tx, actor.tenantId, assignmentId)) return null;
        const localActionId = randomUUID();
        const action = computerAction(actor.tenantId, runId, { op: "click", relaySessionId: body.relaySessionId,
          localTaskId: assignmentId, localActionId, computerSessionId: preview.computerSessionId, bundleId: look.app,
          windowId: preview.windowId, windowTitle: preview.windowTitle, ...(preview.background ? { background: true } : {}), revision: preview.revision,
          assignment: { computerId: a.computerId, connectionId: a.connectionId, sessionId: a.sessionId, runId: a.runId,
            stepId: a.stepId, attemptMs: a.attempt.getTime(), revision: Number(a.revision) },
          pngSha256: preview.pngSha256, pointsWidth: preview.pointsWidth, pointsHeight: preview.pointsHeight, x: look.x, y: look.y,
          capturedAtMs, expiresAtMs: capturedAtMs + pictureMs });
        return { action, description: "Supervised computer click", original: {
          tenantId: actor.tenantId, recipientUserId: actor.userId, ownerSessionId: owner.sessionId,
          phoneSessionId: phone.phoneSession, publicKey: phone.publicKey, relaySessionId: body.relaySessionId,
          surface: "desktop", companyId: asked.companyId, pipelineId: asked.pipelineId, runId,
          localTaskId: assignmentId, localActionId, actionHash: computeActionHash(action) } };
      }, sent => sent);
    if (!sent) {
      const issued = await transaction(tx => tx.pairedApproval.count({ where: { tenantId: actor.tenantId, runId } })).catch(() => 1);
      await closeGrantAnchor(actor, runId, issued === 0);
      return null;
    }
    if (await overMeanwhile(async () => !await assignmentRefused(actor, assignmentId) && await scoped(actor.tenantId, async tx => {
      const proposal = await liveProposal(tx, actor, a.runId);
      return !!proposal && proposal !== "other" && await tx.executionAssignment.count({ where: { id: assignmentId, tenantId: actor.tenantId,
        userId: actor.userId, ended: false } }) === 1 && await tx.runStep.count({ where: { id: a.stepId, runId: a.runId, status: "RUNNING",
        startedAt: a.attempt, run: { tenantId: actor.tenantId, ownerUserId: actor.userId } } }) === 1;
    }))) {
      await takeBackQuestions(transaction, actor, [runId]);
      return null;
    }
    await scoped(actor.tenantId, tx => tx.activityLog.create({ data: { tenantId: actor.tenantId, actor: "system",
      action: "approval.requested", resource: "approval", resourceId: sent.approvalId,
      details: { gate: "computer-click", assignmentId } } })).catch(() => undefined);
    return { approvalId: sent.approvalId, expiresAtMs: capturedAtMs + pictureMs,
      phone: { deviceId: sent.target.deviceId, keyId: sent.target.keyId }, click: { app: look.app, x: look.x, y: look.y } };
  });
}

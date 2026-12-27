import { randomUUID } from "node:crypto";
import type { Request } from "express";
import { z } from "zod";
import { pairingAuthority, type AuthorityTransaction } from "../../lib/device-credential-store";
import { logger } from "../../lib/logger";
import { currentTenantId, runWithTenant } from "../../lib/tenant-context";
import { bindPairingRequest } from "../auth/pairing-sessions";
import { takePairingHandle } from "../device-pairing/handle";
import { scopeSchema, type Scope } from "../device-pairing/contract";
import { grantClockIn } from "../approval/grant-clock";
import { executionGrantEnabled, liveApprovalFor, requestExecutionGrant } from "./execution-grant";
import { readAssignedWork, readDispatch, readSettlement } from "./executor-dispatch";
import { effectReviewed, readableStep } from "./effect-input";
import { inputReview, targetSchema, type GrantReview } from "./effect-review";
import { commandReview, remoteStep } from "./remote-input";
import { scoped } from "./execution-assignment";
import { uuidSchema, type Actor } from "./executor-contract";
import { executionAnchorPrefix } from "./anchor-run";
import { liveProposal } from "./proposal-run";

// BRA-428 MOB-04 c / BRA-235 MOB-02 c: the production caller of
// requestExecutionGrant. While EXECUTION_GRANTS is on, a dispatched executor
// effect waits (GET .../effect answers 204) until the owner's phone approved
// a run.executor.effect.v1 grant for exactly that effect. The owner's live
// desktop or CLI host asks for that grant here, authenticated twice: the
// owner's access token (req.auth) and the owner pairing session handle
// (X-Braavo-Pairing-Handle, bindPairingRequest "owner"). The grant goes to
// the owner's one verified phone of that pairing session (sender record
// paired_approvals, target record paired_outbox); zero or two phones refuse.
// The effect, its run, company and pipeline come from server state, never the
// body. Behind the execution grant flags (all OFF).

// Server-created approval anchor run (the paired grant's approval run). The
// consume definer needs it WAITING_APPROVAL / NEEDS_APPROVAL, of the executing
// run's company and pipeline, and never the executing run or a pr16_ run.
export const anchorPrefix = executionAnchorPrefix;
const anchorTtlMs = 300_000;

const request = z.strictObject({
  relaySessionId: scopeSchema.shape.sessionId,
  surface: z.enum(["desktop", "cli"]),
  requestId: uuidSchema,
  deviceId: z.string().min(1).max(200),
  keyId: z.string().min(1).max(200),
  challengeHash: z.string().regex(/^[0-9a-f]{64}$/),
  // BIL-02: where a text, keys or a scroll would go, read by the desktop's native code.
  target: targetSchema.optional(),
});

/** The host sent no target: it is too old to show its user what would be done. */
export const hostTooOld = {
  error: "update_required",
  message: "This step types, presses keys or scrolls. Update Braavolabs on the computer: this version cannot show you what would be done.",
} as const;

/** The step was asked for from the terminal, which has no screen that shows it. */
export const desktopOnly = {
  error: "desktop_required",
  message: "This step types, presses keys or scrolls. Start it in the Braavolabs desktop app: the terminal cannot show you what would be done.",
} as const;

/** The terminal runs nothing but a remote command in its exact form; asking again gives the same answer. */
export const notRemote = {
  error: "not_a_remote_command",
  message: "This step is not a command that a terminal can run on this computer. Nobody was asked.",
} as const;

/** What the person would have to read does not fit: asking again gives the same answer. */
export const reviewTooLong = {
  error: "review_too_long",
  message: "The names of the window and the field, with what would be typed, are too long to show. Nothing was done.",
} as const;

const closed = { status: "CANCELLED" as const, state: "CANCELLED" as const };

// Closes one approval anchor of this owner that is still waiting (after its
// grant was consumed, refused, rejected or revoked). Other runs are never
// touched: only the pex_ prefix, this owner, WAITING_APPROVAL.
// Never throws: nobody who closes one can do more about it than try again (a signature and a waiting claim lock the same
// row at one moment). An anchor that stays open holds its pipeline's scheduled ticks until its deadline, when
// closeExpiredAnchors, the next tick or the sweep (anchor-sweep.ts) closes it; so it is said. False: it may be open.
export async function closeGrantAnchor(actor: Actor, runId: string, freeRequestId = false): Promise<boolean> {
  if (!runId.startsWith(anchorPrefix)) return true;
  for (let tries = 1; ; tries++) {
    try {
      await scoped(actor.tenantId, async tx => tx.run.updateMany({ where: { id: runId, tenantId: actor.tenantId,
        ownerUserId: actor.userId, status: "WAITING_APPROVAL", completedAt: null },
      data: { ...closed, completedAt: await grantClockIn(tx), ...(freeRequestId ? { idempotencyKey: null } : {}) } }));
      return true;
    } catch (err) {
      if (tries < 2) continue;
      logger.warn({ runId, err: err instanceof Error ? err.name : "error" }, "approval anchor not closed, it stays open until its deadline");
      return false;
    }
  }
}

/** Takes back the open questions of these anchor runs: a yes to them could do nothing. One that was used stays as it is. Never throws. */
export async function takeBackQuestions(transaction: AuthorityTransaction, actor: Actor, runIds: string[]): Promise<void> {
  if (!runIds.length) return;
  const { tenantId, userId } = actor;
  const revoke = () => runWithTenant(tenantId, () => transaction(tx => tx.pairedApproval.updateMany({ where: { tenantId, recipientUserId: userId,
    runId: { in: runIds }, revokedAt: null, approval: { tenantId, consumedAt: null } }, data: { revokedAt: new Date() } })));
  await revoke().catch(revoke).catch(err =>
    logger.warn({ runIds, err: err instanceof Error ? err.name : "error" }, "phone question not taken back, it stays until its deadline"));
  for (const runId of runIds) await closeGrantAnchor(actor, runId);
}

/**
 * Asked after a question was stored: did the work end while it was on its way? What ends the work takes back the questions
 * it finds, so one that is stored later has to look itself. A refusal is read twice (a lost race in the database reads
 * the same), and a read that throws is none: then the question stays, and its yes is checked again before anything is done.
 * A Stop that cannot be read counts as a Stop here as everywhere: the question goes, and the computer may ask again.
 */
export async function overMeanwhile(stands: () => Promise<boolean>): Promise<boolean> {
  try { return !await stands() && !await stands(); } catch { return false; }
}

// Anchors of this owner whose deadline passed (a grant never decided, or
// decided and never consumed) are closed before a new one is opened, so they
// do not keep holding their pipeline's scheduled ticks.
export async function closeExpiredAnchors(actor: Actor) {
  await scoped(actor.tenantId, async tx => {
    const now = await grantClockIn(tx);
    await tx.run.updateMany({ where: { id: { startsWith: anchorPrefix }, tenantId: actor.tenantId,
      ownerUserId: actor.userId, status: "WAITING_APPROVAL", completedAt: null, deadline: { lte: now } },
    data: { ...closed, completedAt: now } });
  });
}

// The owner, proven twice: the access token and the live owner pairing session.
export async function verifiedOwner(req: Request, secret: string): Promise<Scope | null> {
  const verified = new WeakMap<Request, Scope>();
  if (!await bindPairingRequest(verified, req, "owner", secret)) return null;
  const owner = verified.get(req);
  return owner && owner.tenantId === req.auth?.tenantId && owner.userId === req.auth.userId ? owner : null;
}

export type ExecutionGrantRequested = { approvalId: string; effectId: string; phone: { deviceId: string; keyId: string };
  // The same review the phone shows, for the screen of the computer that asked. Private text.
  review?: GrantReview };

// POST /executor/v1/assignments/:assignmentId/grant. null: refused (one
// generic answer for flags off, no pairing executor, bad handle, no
// dispatched unknown effect, no or two phones, a live grant already sent for
// this assignment, a used requestId, or an inactive host).
export async function requestEffectGrant(req: Request, assignmentId: string):
Promise<ExecutionGrantRequested | typeof hostTooOld | typeof desktopOnly | typeof notRemote | typeof reviewTooLong | null> {
  const secret = takePairingHandle(req);
  const transaction = pairingAuthority();
  const parsed = request.safeParse(req.body);
  if (!executionGrantEnabled() || !transaction || !secret || !parsed.success || !req.auth ||
      !uuidSchema.safeParse(assignmentId).success) return null;
  const owner = await verifiedOwner(req, secret);
  if (!owner) return null;
  const actor = { tenantId: owner.tenantId, userId: owner.userId };
  const body = parsed.data;
  return runWithTenant(actor.tenantId, async () => {
    if (currentTenantId() !== actor.tenantId) return null;
    const dispatched = await readDispatch(actor, assignmentId);
    if (!dispatched || !("effectId" in dispatched) || dispatched.assignmentId !== assignmentId ||
        dispatched.status !== "unknown") return null;
    const effect = await readSettlement(actor, dispatched.effectId);
    if (!effect || effect.status !== "unknown" || effect.assignmentId !== assignmentId) return null;
    // Never prompt for work the gate would withhold (BIL-02: a click that is
    // not the one the phone approved).
    const work = await readAssignedWork(actor, assignmentId, effect.computerId);
    if (!work || !await effectReviewed(transaction, actor, effect.computerId, work.effectId, work.step.input)) return null;
    // A text, keys or a scroll: nobody is asked for what they cannot read, on the computer too.
    const step = readableStep(work.step.input);
    if (step && body.surface !== "desktop") return desktopOnly;
    if (step && !body.target) return hostTooOld;
    if (!step && body.target) return null;
    // EK2-04: a command is the server's own words from end to end; the host adds nothing to it.
    const command = remoteStep(work.step.input);
    // The terminal runs nothing else (a command as text, a list): the phone would be asked without being told what for.
    if (!command && body.surface === "cli") return notRemote;
    const review = command ? commandReview(command) : step && body.target ? inputReview(step, body.target) : undefined;
    // A proposed action may be bound to one window: nobody is asked for another.
    const proposal = await scoped(actor.tenantId, tx => liveProposal(tx, actor, effect.runId));
    if (!proposal || (proposal !== "other" && proposal.window !== null && step && body.target?.windowTitle !== proposal.window)) return null;
    if (review === "too_long") return reviewTooLong;
    if (review === null) return null;
    await closeExpiredAnchors(actor);
    // Cheap refusals before any run row is written: a live grant already
    // sent for this assignment (read by the pairing role, the only role that
    // sees paired_approvals) or a used requestId. requestExecutionGrant and
    // the unique idempotency key recheck both under their own locks.
    const live = await transaction(tx => liveApprovalFor(tx, actor.tenantId, assignmentId)).catch(() => null);
    const idempotencyKey = "executor-grant:" + actor.userId + ":" + body.requestId;
    if (live || await scoped(actor.tenantId, tx => tx.run.findFirst({ where: { tenantId: actor.tenantId, idempotencyKey },
      select: { id: true } }))) return null;
    const anchor = await scoped(actor.tenantId, async tx => {
      const executing = await tx.run.findFirst({ where: { id: effect.runId, tenantId: actor.tenantId,
        ownerUserId: actor.userId, status: "RUNNING" }, select: { workspaceId: true, pipelineId: true } });
      if (!executing?.workspaceId) return null;
      const now = await grantClockIn(tx);
      const run = await tx.run.create({ data: { id: anchorPrefix + randomUUID(), tenantId: actor.tenantId,
        workspaceId: executing.workspaceId, pipelineId: executing.pipelineId, ownerUserId: actor.userId,
        trigger: "manual", status: "WAITING_APPROVAL", state: "NEEDS_APPROVAL", input: {},
        deadline: new Date(now.getTime() + anchorTtlMs),
        idempotencyKey }, select: { id: true } });
      return { runId: run.id, companyId: executing.workspaceId, pipelineId: executing.pipelineId };
    }).catch(() => null);
    if (!anchor) return null;
    const record = await requestExecutionGrant(transaction, {
      owner, effectId: effect.effectId, review,
      phone: { deviceId: body.deviceId, keyId: body.keyId, challengeHash: body.challengeHash },
      attest: async () => ({ ...anchor, surface: body.surface, relaySessionId: body.relaySessionId,
        localActionId: randomUUID() }),
    }).catch(() => null);
    if (!record) {
      // No grant exists, so nobody was asked: the request id is free again. A
      // host whose reply was lost repeats only this id, and must be able to
      // reach the phone with it. A live grant is refused above either way.
      const issued = await transaction(tx => tx.pairedApproval.count({ where: { tenantId: actor.tenantId,
        runId: anchor.runId } })).catch(() => 1);
      await closeGrantAnchor(actor, anchor.runId, issued === 0);
      return null;
    }
    if (await overMeanwhile(async () => await readAssignedWork(actor, assignmentId, effect.computerId) !== null)) {
      await takeBackQuestions(transaction, actor, [anchor.runId]);
      return null;
    }
    return { approvalId: record.approvalId, effectId: record.effect.effectId,
      phone: { deviceId: record.target.deviceId, keyId: record.target.keyId }, ...(review ? { review } : {}) };
  });
}

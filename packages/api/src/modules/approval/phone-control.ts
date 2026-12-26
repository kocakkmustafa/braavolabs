// OTO-02 (BRA-508). An n8n pause or resume that the agent asked for, answered with the key of the paired phone.
// The phone never answers the control itself: it opens its own p16_ grant whose input repeats the whole pinned request,
// reviews exactly that and signs it. With the signature, in ONE transaction, the database function
// apply_external_control_decision (migration 20261222100300) compares every signed field with the stored request and
// decides the control once: a control that lapsed, changed or was answered elsewhere rolls the signature back too.
// After the commit the run goes on and the order is sent as after any other decision (control-dispatch.ts), under the
// same single-use spend and the same authority checks.
// No flag of its own: closed (404) while any flag of the paired phone decision is off (all OFF). RETRY, STOP and Make
// are not carried; the phone answers them the ordinary way.
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import type { Request } from "express";
import { z } from "zod";
import { prisma, tenantTx } from "../../lib/db";
import { memberCompany } from "../../lib/company-scope";
import { pairingAuthority } from "../../lib/device-credential-store";
import { logger } from "../../lib/logger";
import { issuePairedGrant, pairedOutbox } from "../../lib/paired-outbox";
import { currentTenantId } from "../../lib/tenant-context";
import { recordRunConsent } from "../../services/run-consent";
import { bindPairingRequest } from "../auth/pairing-sessions";
import { scopeSchema, type Scope } from "../device-pairing/contract";
import { takePairingHandle } from "../device-pairing/handle";
import { matchesN8n, REVIEW_WINDOW_MS, reviewFor } from "../external/n8n-approval";
import { boundTarget, companyScope } from "../external/webhook";
import { createRedisRegistryStore, type RegistryRedis } from "../relay/registry-store";
import { isBudgetRefusal } from "../spend-cap/run-budget";
import { closeExpiredAnchors, closeGrantAnchor } from "../run/execution-grant-request";
import { executionAnchorPrefix, nonExecutableRun } from "../run/anchor-run";
import type { JobState } from "../run/job-state";
import { lockApproval, lockRun } from "../run/lock";
import { closeResume, RESUME_OPEN } from "../run/resume-job";
import { isActiveRun, queueApprovedRun, sendApprovedControl } from "./control-dispatch";
import { computeActionHash, isExactActionApprovalEnabled, type ExactAction } from "./exact-action";
import { grantClockIn } from "./grant-clock";
import { approvalsWait } from "./wait-switch";

type Tx = Prisma.TransactionClient;
type Actor = { tenantId: string; userId: string };

export const phoneControlTool = "external_control.n8n.v1";
export const phoneControlEnabled = () => isExactActionApprovalEnabled() && process.env.PAIRING_PASSWORD_SESSIONS === "true" &&
  process.env.PAIRED_APPROVAL_OUTBOX === "true" && process.env.PAIRED_PHONE_DECISIONS === "true";

const SETTLE_ANSWER_MS = 5_000;
/** What goes on after the phone was answered; a shutdown waits for it, but not longer than n8n and the queue can take. */
const SETTLE_DRAIN_MS = 15_000;
/** How long the look at the budget (requireRunBudget) waits for a row; the transaction of the signature waits for the look. */
const BUDGET_LOCK_MS = 2_000;
const settling = new Set<Promise<void>>();

/** One waiting run per control (unique per tenant); found again by it when the control is answered elsewhere. */
const anchorKey = (controlId: string) => "phone-control:" + controlId;

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
/** What the phone signs, besides the grant itself. The names and values are the ones the database function compares. */
export const phoneControlInput = z.strictObject({
  approvalId: id.refine(value => !value.startsWith("p16_")), runId: id, connectionId: id,
  action: z.enum(["PAUSE", "RESUME"]), targetId: id, binding: z.string().min(1).max(512), runStepId: id,
  revision: z.string().regex(/^[a-f0-9]{64}$/),
  localTaskId: scopeSchema.shape.sessionId, relaySessionId: scopeSchema.shape.sessionId, localActionId: scopeSchema.shape.sessionId,
});
type Input = z.infer<typeof phoneControlInput>;

/** The live computer of this user that the grant is bound to; the newest one. Same marks as hostState (paired-outbox.ts). */
export async function liveHost({ tenantId, userId }: Actor) {
  const { redis } = await import("../../lib/redis");
  const { relayHostEnd } = await import("../relay/bus");
  const sessions = (await createRedisRegistryStore(redis as unknown as RegistryRedis).loadTenant(tenantId))
    .filter(s => s.userId === userId && s.status === "active" && (s.surface === "desktop" || s.surface === "cli") &&
      scopeSchema.shape.sessionId.safeParse(s.sessionId).success)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  for (const s of sessions) {
    if (await redis.get(relayHostEnd(tenantId, s.sessionId)) === null) {
      return { relaySessionId: s.sessionId, surface: s.surface as "desktop" | "cli" };
    }
  }
  return null;
}

/** The waiting control as it stands now, only while this user may answer it. */
async function openControl(actor: Actor, approvalId: string) {
  const { tenantId, userId } = actor;
  const row = await prisma.approval.findFirst({
    where: { id: approvalId, tenantId, type: "EXTERNAL_CONTROL", status: "PENDING", consumedAt: null,
      ...(approvalsWait() ? { OR: [{ expiresAt: { not: null } }, { openEnded: true }] } : { expiresAt: { not: null } }),
      user: null, run: { tenantId, ownerUserId: userId, trigger: "manual", status: "WAITING_APPROVAL", completedAt: null,
        OR: [{ state: null }, { state: "NEEDS_APPROVAL" }], pipeline: { company: memberCompany(actor) } } },
    select: { id: true, runId: true, metadata: true, expiresAt: true, openEnded: true,
      run: { select: { pipelineId: true, workspaceId: true, pipeline: { select: { companyId: true } } } } },
  });
  const review = row && reviewFor(row, userId);
  if (!row || !review || nonExecutableRun(row.runId)) return null;
  const waits = approvalsWait() && row.openEnded;
  if (!waits && (!row.expiresAt || row.expiresAt <= await tenantTx(tx => grantClockIn(tx)))) return null;
  const { companyId } = row.run.pipeline;
  const meta = row.metadata as Record<string, unknown>;
  const conn = await prisma.externalConnection.findFirst({
    where: { id: review.connectionId, tenantId, platform: "N8N", OR: companyScope(companyId) } });
  if (!conn || !boundTarget(conn, meta) || row.run.workspaceId !== companyId ||
      !await matchesN8n(row, actor, companyId, conn, review)) return null;
  return { waits, expiresAt: row.expiresAt, companyId, pipelineId: row.run.pipelineId, input: {
    approvalId: row.id, runId: row.runId, connectionId: review.connectionId, action: review.action, targetId: review.targetId,
    binding: meta.binding, runStepId: (meta.n8n as { runStepId?: unknown }).runStepId, revision: review.revision } };
}

/**
 * APPROVALS_WAIT: a control that waits has no end of its own, but a signature does. Each asking gives the control the usual
 * five minutes from now, in the transaction that opens the run of the grant: when another asking was first, its minutes stay.
 * What is left of a lapsed asking lets go of the control here; its signature ended with its own run. Null: answered meanwhile.
 */
async function freshMinutes(tx: Tx, { tenantId }: Actor, controlId: string, runId: string): Promise<Date | null> {
  await lockApproval(tx, controlId, tenantId);
  await lockRun(tx, runId, tenantId);
  const now = await grantClockIn(tx);
  const until = new Date(now.getTime() + REVIEW_WINDOW_MS);
  const open = await tx.approval.updateMany({
    where: { id: controlId, runId, tenantId, type: "EXTERNAL_CONTROL", status: "PENDING",
      consumedAt: null, openEnded: true, run: { tenantId, status: "WAITING_APPROVAL" } },
    data: { expiresAt: until },
  });
  if (open.count !== 1) return null;
  const old = { tenantId, idempotencyKey: anchorKey(controlId), id: { startsWith: executionAnchorPrefix } };
  await tx.run.updateMany({ where: { ...old, status: "WAITING_APPROVAL", completedAt: null, deadline: { lte: now } },
    data: { status: "CANCELLED", state: "CANCELLED", completedAt: now, idempotencyKey: null } });
  await tx.run.updateMany({ where: { ...old, status: { not: "WAITING_APPROVAL" } }, data: { idempotencyKey: null } });
  return until;
}

/**
 * The phone's own grant for one waiting control: its id, or null for every refusal (nothing is left open then).
 * Asked again while the first one still waits, the phone gets the same id. No push: the phone that asked is in hand.
 */
export async function askPhoneControl(req: Request): Promise<string | null> {
  const secret = takePairingHandle(req);
  const transaction = pairingAuthority();
  const controlId = String(req.params.id);
  if (!phoneControlEnabled() || !transaction || !secret || !req.auth || currentTenantId() !== req.auth.tenantId ||
      !id.safeParse(controlId).success || !req.is("application/json") || !z.strictObject({}).safeParse(req.body).success) return null;
  const verified = new WeakMap<Request, Scope>();
  if (!await bindPairingRequest(verified, req, "phone", secret)) return null;
  const phone = verified.get(req);
  if (!phone || phone.userId !== req.auth.userId || phone.tenantId !== req.auth.tenantId) return null;
  const actor = { tenantId: phone.tenantId, userId: phone.userId };
  const { tenantId, userId } = actor;

  const control = await openControl(actor, controlId);
  if (!control) return null;
  const waiting = async () => (await transaction(async tx => tx.pairedApproval.findFirst({
    where: { tenantId, recipientUserId: userId, phoneSessionId: phone.sessionId, localTaskId: controlId, revokedAt: null,
      claimedAt: { not: null }, expiresAt: { gt: await grantClockIn(tx) }, approval: { tenantId, status: "PENDING" } },
    select: { approvalId: true }, orderBy: { expiresAt: "desc" } })))?.approvalId ?? null;
  const same = await waiting();
  if (same) return same;
  // Exactly the one enrolled key of this phone session. Read before any run row is written, and again with the grant.
  const enrolled = async (tx: Tx) => {
    const keys = await tx.deviceCredential.findMany({ where: { ...actor, phoneSession: phone.sessionId, revokedAt: null,
      enrolledAt: { lte: await grantClockIn(tx) }, delegationId: { not: null } }, select: { publicKey: true, sessionId: true }, take: 2 });
    return keys.length === 1 ? keys[0] : null;
  };
  if (!await transaction(enrolled)) return null;
  const host = await liveHost(actor);
  if (!host) return null;

  // The separate waiting run every paired grant needs, never the run of the control. It ends with the control.
  const anchor = executionAnchorPrefix + randomUUID();
  await closeExpiredAnchors(actor);
  try {
    const opened = await tenantTx(async tx => {
      const deadline = control.waits ? await freshMinutes(tx, actor, controlId, control.input.runId) : control.expiresAt;
      return deadline && tx.run.create({ select: { id: true }, data: { id: anchor, tenantId, workspaceId: control.companyId,
        pipelineId: control.pipelineId, ownerUserId: userId, trigger: "manual", status: "WAITING_APPROVAL", state: "NEEDS_APPROVAL",
        input: {}, deadline, idempotencyKey: anchorKey(controlId) } });
    });
    if (!opened) return null;
  } catch (err) {
    // Asked twice at the same moment: the other one opens it, and its grant is given back once it is there.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") return waiting();
    throw err;
  }
  try {
    const source = pairedOutbox(transaction);
    const localActionId = randomUUID();
    return await source.transaction(async tx => {
      const box: { owner?: Scope } = {};
      const issued = await issuePairedGrant(work => work(tx), async inner => {
        const key = await enrolled(inner);
        if (!key) return null;
        box.owner = { ...actor, sessionId: key.sessionId };
        const input = phoneControlInput.parse({ ...control.input, localTaskId: controlId, relaySessionId: host.relaySessionId, localActionId });
        // SPEND is only the paired review envelope (the database accepts no other paired type); no amount is authorized.
        const action: ExactAction = { tenantId, runId: anchor, type: "SPEND", toolName: phoneControlTool, amountUsd: null, input };
        return { action, description: "External control", original: { tenantId, recipientUserId: userId, ownerSessionId: key.sessionId,
          phoneSessionId: phone.sessionId, publicKey: key.publicKey, ...host, companyId: control.companyId, pipelineId: control.pipelineId,
          runId: anchor, localTaskId: controlId, localActionId, actionHash: computeActionHash(action) } };
      });
      const row = issued && box.owner && await source.lock(tx, box.owner,
        { side: "owner", relaySessionId: host.relaySessionId, localActionId });
      if (!issued || !row || row.approvalId !== issued ||
          !await source.claimAndEnqueue(tx, row, { kind: "approval", id: issued })) throw new Error("unavailable");
      return issued;
    });
  } catch (err) {
    logger.warn({ approvalId: controlId, err: err instanceof Error ? err.name : "error" }, "phone control not opened");
    await closeGrantAnchor(actor, anchor, true).catch(() => logger.warn({ runId: anchor }, "phone control anchor not closed"));
    return null;
  }
}

/** The control was answered the ordinary way: the grant that waits on the phone ends, and its run holds nothing any more. */
export async function withdrawPhoneControl(tenantId: string, controlId: string): Promise<void> {
  if (!phoneControlEnabled()) return;
  await tenantTx(async tx => tx.run.updateMany({ where: { tenantId, idempotencyKey: anchorKey(controlId),
    id: { startsWith: executionAnchorPrefix }, status: "WAITING_APPROVAL", completedAt: null },
  data: { status: "CANCELLED", state: "CANCELLED", completedAt: await grantClockIn(tx) } }))
    .catch(() => logger.warn({ approvalId: controlId }, "phone control anchor not closed"));
}

/** Shutdown: what is still on its way to n8n keeps the database and the queue for a moment. */
export async function drainPhoneControls(): Promise<void> {
  if (!settling.size) return;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([Promise.allSettled([...settling]), new Promise<void>(resolve => { timer = setTimeout(resolve, SETTLE_DRAIN_MS); })]);
  clearTimeout(timer);
}

/**
 * Inside the transaction that recorded the signature (lib/paired-outbox.ts), after `verdict` came from the database
 * function: the decision's activity row. With the mark of ENT-10 a run is continued even if this process dies before
 * settlePhoneControl; the order is then not sent any more and the agent has to ask again. A rejection has a mark of its
 * own: its run is then cancelled by the same sweeper.
 */
export async function recordPhoneControl(tx: Tx, actor: Actor, phoneApprovalId: string, action: ExactAction, verdict: "APPROVED" | "REJECTED") {
  const { approvalId, runId } = phoneControlInput.parse(action.input);
  await tx.activityLog.create({ select: { id: true }, data: { tenantId: actor.tenantId, actor: actor.userId,
    action: `approval.${verdict.toLowerCase()}`, resource: "approval", resourceId: approvalId,
    details: { runId, amountUsd: null, channel: "phone", phoneApprovalId, [verdict === "APPROVED" ? "resume" : "cancel"]: RESUME_OPEN } } });
}

/**
 * OTO-02 (APPROVALS_WAIT with RUN_BUDGET_SOURCE): asked before the signature is recorded, in a transaction of its own that is always
 * taken back: the role of the signature reads no budget. Throws the two budget refusals; anything else is for the decision itself to say.
 *
 * The transaction of the signature stays open meanwhile, on another connection and with its own rows locked. Somebody who holds the control
 * and waits for one of those rows (the pipeline is being deleted) would wait for us and we for them, and PostgreSQL does not see that ring:
 * hence the short wait. After it the decision goes on without the look; settlePhoneControl asks for the budget again and may reopen the control.
 */
export async function requireRunBudget(tenantId: string, action: ExactAction): Promise<void> {
  if (!approvalsWait() || process.env.RUN_BUDGET_SOURCE !== "true") return;
  const { approvalId, runId } = phoneControlInput.parse(action.input);
  const { driveApprovedRun } = await import("./router");
  const tried = new Error("tried");
  await tenantTx(async tx => {
    await tx.$executeRaw`SELECT set_config('lock_timeout', ${`${BUDGET_LOCK_MS}ms`}, true)`;
    await lockApproval(tx, approvalId, tenantId);
    await driveApprovedRun(tx, approvalId, runId, tenantId);
    throw tried;
  }).catch(err => { if (isBudgetRefusal(err)) throw err; });
}

/**
 * The room went to another run between the look above and the start of this one. Nothing was sent, so the control waits again as before
 * the signature; the signature itself stays in the record and is spent. False: sent, or no longer waiting.
 */
export async function reopenControl(tenantId: string, approvalId: string, runId: string): Promise<boolean> {
  return tenantTx(async tx => {
    await lockApproval(tx, approvalId, tenantId);
    await lockRun(tx, runId, tenantId);
    const { count } = await tx.approval.updateMany({
      where: { id: approvalId, runId, tenantId, type: "EXTERNAL_CONTROL", status: "APPROVED",
        consumedAt: null, openEnded: true, run: { tenantId, status: "WAITING_APPROVAL" } },
      data: { status: "PENDING", decidedBy: null, decidedAt: null, expiresAt: null },
    });
    if (!count) return false;
    await closeResume(tx, approvalId, tenantId, "no_budget");
    await tx.activityLog.create({ data: { tenantId, actor: "system", action: "approval.reopened", resource: "approval", resourceId: approvalId,
      details: { runId, reason: "no_budget" } } });
    return true;
  });
}

/** After the commit of the signature: the run goes on (or is cancelled), the order is sent once, the job is queued. */
export async function settlePhoneControl(actor: Actor, action: ExactAction, verdict: "APPROVED" | "REJECTED"): Promise<void> {
  const input: Input = phoneControlInput.parse(action.input);
  const { tenantId, userId } = actor;
  const { cancelRunAfterReject, driveApprovedRun, readRunState } = await import("./router");
  const move = () => tenantTx(async tx => {
    // Approval first, then run: the order of the decide route, of /stop and of the spend.
    await lockApproval(tx, input.approvalId, tenantId);
    await lockRun(tx, input.runId, tenantId);
    const row = await tx.approval.findFirst({
      where: { id: input.approvalId, runId: input.runId, tenantId, type: "EXTERNAL_CONTROL", status: verdict, decidedBy: userId,
        consumedAt: null, run: { pipeline: { company: memberCompany(actor) } } },
      select: { id: true, runId: true, tenantId: true, metadata: true, run: { select: { pipeline: { select: { companyId: true } } } } } });
    const user = await tx.user.findFirst({ where: { id: userId, tenantId }, select: { role: true } });
    const state = await readRunState(tx, input.runId, tenantId);
    if (!row || !user || !state) return null;
    if (verdict === "REJECTED") {
      if (isActiveRun(state)) await cancelRunAfterReject(tx, input.runId, tenantId);
      await closeResume(tx, row.id, tenantId, "done", "cancel");
      return null;
    }
    let from: JobState = state;
    let enqueue = false;
    if (isActiveRun(state)) {
      ({ enqueue, from } = await driveApprovedRun(tx, row.id, row.runId, tenantId));
      // A parallel answer that resumed the run also queues its job, as in the decide route.
      if (!isActiveRun(from) || from === "RUNNING") enqueue = false;
      if (enqueue) await recordRunConsent(tx, { tenantId, runId: row.runId }, userId, true);
    }
    // Stopped or paused since the signature, or another question is still open: this decision starts nothing.
    // A run that is RUNNING keeps its mark: whoever moved it (also a first try of this very move whose answer was lost)
    // queues its job, and the sweeper looks after that.
    if (!enqueue && from !== "RUNNING") await closeResume(tx, row.id, tenantId, "not_started");
    return { row, from, enqueue, role: user.role };
  });
  const work = (async () => {
    try {
      const moved = await move().catch(move).catch(async err => {
        if (!isBudgetRefusal(err) || !await reopenControl(tenantId, input.approvalId, input.runId)) throw err;
        return null;
      });
      if (!moved) return;
      const { row, from, enqueue, role } = moved;
      await sendApprovedControl({ approval: row, actor: { ...actor, role }, companyId: row.run.pipeline.companyId,
        review: reviewFor(row, userId) ?? undefined, from });
      if (enqueue) await queueApprovedRun(row.runId, row.id, tenantId, from);
    } finally {
      await closeGrantAnchor(actor, action.runId).catch(() => logger.warn({ runId: action.runId }, "phone control anchor not closed"));
    }
  })();
  const entry: Promise<void> = work.catch(() => undefined).finally(() => settling.delete(entry));
  settling.add(entry);
  // The phone gives up after 12 s and a slow n8n can take that long: the signature is already recorded, so the answer
  // goes back in time and the rest ends on its own.
  let timer: NodeJS.Timeout | undefined;
  let late = false;
  const wait = new Promise<void>(resolve => { timer = setTimeout(() => { late = true; resolve(); }, SETTLE_ANSWER_MS); });
  work.catch(err => { if (late) logger.warn({ approvalId: input.approvalId, err: err instanceof Error ? err.name : "error" }, "phone control not settled"); });
  await Promise.race([work, wait]).finally(() => clearTimeout(timer));
}

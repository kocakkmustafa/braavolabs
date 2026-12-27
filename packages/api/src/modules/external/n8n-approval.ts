import type { Prisma } from "@prisma/client";
import { deriveApprovalDetails } from "../approval/details";
import { openInputGateIds } from "../approval/open-gate";
import { createHash } from "node:crypto";
import { z } from "zod";
import { authorityIn, currentN8nAuthority, type ControlScope } from "./n8n-authority";
import { needsPinnedApproval } from "./adapters/types";
import { issuePermit } from "./control-permit";
import { boundTarget, companyScope } from "./webhook";

/** A pinned review can be decided and used for this long after the request, on the database clock (OTO-02). */
export const REVIEW_WINDOW_MS = 5 * 60_000;

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
export const controlReview = z.object({
  approvalId: id, runId: id, userId: id, connectionId: id, targetId: id,
  action: z.enum(["PAUSE", "RESUME", "RETRY", "STOP"]), revision: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
type Connection = {
  id: string; tenantId: string; companyId: string | null; platform: string; enabled: boolean;
  baseUrl: string; encryptedCredentials: string;
};

/**
 * The pin of a control that needs a fresh run approval (needsPinnedApproval): n8n, and Make pause/resume with
 * MAKE_RUN_AUTHORITY ON. The approval's metadata keeps the key `n8n` for both, so one mechanism reads it.
 * `tx`: check inside this transaction instead of a snapshot of its own.
 */
export async function pinN8n(conn: Connection, scope: ControlScope, tx?: Prisma.TransactionClient) {
  const { approvalId, tenantId, companyId, runId, runStepId, connectionId, action, targetId } = scope;
  if (!needsPinnedApproval(conn.platform, action) || !conn.enabled || conn.id !== connectionId ||
      conn.tenantId !== tenantId || (conn.companyId !== null && conn.companyId !== companyId) ||
      ![approvalId, tenantId, companyId, runId, runStepId, connectionId, targetId].every(x => id.safeParse(x).success) ||
      // RETRY/STOP pass only when currentN8nAuthority binds the execution (OTO-03 flag ON).
      !["PAUSE", "RESUME", "RETRY", "STOP"].includes(action)) return null;
  const visible = deriveApprovalDetails("EXTERNAL_CONTROL", { action, connectionId, targetId }).dataTransferStructured;
  if (visible?.kind !== "external_control" || visible.connectionId !== connectionId) return null;
  // Make's execution ids are 32 hex characters, which the card details hold back as a possible key. For RETRY and STOP
  // authorityIn accepts only an execution that the platform itself listed, so such an id may stand in the card's text.
  const listed = (action === "RETRY" || action === "STOP") && visible.targetId === undefined && /^[0-9a-f]{32,64}$/i.test(targetId);
  if (visible.targetId !== targetId && !listed) return null;
  const grant = await (tx ? authorityIn(tx, scope) : currentN8nAuthority(scope));
  if (!grant?.revision || !id.safeParse(grant.userId).success) return null;
  // The grant binds the connection's config_version (ENT-10 b): any real
  // configuration change, incl. disable/re-enable ABA, burns the review; a
  // poll's bookkeeping (last_polled_at, status, cursor, last_error, updated_at)
  // does not. The dispatch-relevant fields of the row in hand are bound too.
  const revision = createHash("sha256").update(JSON.stringify([
    conn.platform === "N8N" ? "external-n8n-v2" : "external-make-v1", approvalId, tenantId, companyId, runId, runStepId, connectionId, action, targetId,
    conn.companyId, conn.baseUrl, conn.encryptedCredentials,
    grant.userId, grant.revision,
  ])).digest("hex");
  return { userId: grant.userId, revision, runStepId };
}

type Row = { id: string; runId: string; metadata: unknown };
export function reviewFor(row: Row, userId: string) {
  const meta = row.metadata as Record<string, unknown> | null;
  const pin = meta?.n8n as Record<string, unknown> | undefined;
  if (!pin || pin.userId !== userId) return null;
  const parsed = controlReview.safeParse({
    approvalId: row.id, runId: row.runId, userId, connectionId: meta?.connectionId,
    action: meta?.action, targetId: meta?.targetId, revision: pin.revision,
  });
  return parsed.success ? parsed.data : null;
}

export async function matchesN8n(row: Row, actor: { userId: string; tenantId: string },
  companyId: string, conn: Connection, submitted: z.infer<typeof controlReview> | undefined, tx?: Prisma.TransactionClient) {
  const review = reviewFor(row, actor.userId);
  if (!review || !submitted || JSON.stringify(review) !== JSON.stringify(submitted)) return false;
  const { runId, connectionId, targetId, action } = review;
  const { runStepId } = (row.metadata as { n8n: { runStepId: string } }).n8n;
  const current = await pinN8n(conn, {
    approvalId: row.id, tenantId: actor.tenantId, companyId, runId, runStepId, connectionId, action, targetId,
  }, tx);
  return current?.userId === actor.userId && current.revision === review.revision;
}

// The approval transition and the provider effect are separate. Burn the
// latter before I/O; it stays burnt on a provider timeout. Never retry an old row.
//
// ENT-10 c/d, every platform: the run must be live in one of exactly two states, read together
// with the consuming write in one statement:
//   RUNNING           this decision (or a later one) resumed the run;
//   WAITING_APPROVAL  only while ANOTHER gate of the run is still PENDING, the
//                     same rule by which driveApprovedRun leaves it waiting.
// Anything else is refused: waiting with no open gate or with a `state` that
// says otherwise, and every paused, failed or finished run. HANDOFF proposals
// do not gate a run, so they never count, and neither does an open site
// permission question (`inputs` comes from openInputGateIds, approval/open-gate.ts;
// the control itself is APPROVED here, so it is never its own gate). For
// RUNNING the status alone counts:
// without JOB_STATE_DUAL_WRITE the resume writes only `status`, and an older
// `state` value stays behind (see currentJobState).
const liveRun = (inputs: string[]): Prisma.RunWhereInput => ({
  OR: [
    { status: "RUNNING" },
    { status: "WAITING_APPROVAL", OR: [{ state: null }, { state: "NEEDS_APPROVAL" }],
      approvals: { some: { status: "PENDING", OR: [{ type: { notIn: ["HANDOFF", "INPUT"] } }, { type: "INPUT", id: { in: inputs } }] } } },
  ],
});
/**
 * ENT-10: spend an approved control exactly once, only while its run is live. The last step before the
 * provider call for every platform, and one transaction: the single use, the live run, the restart mark,
 * the connection as it is now, the pinned authority (n8n, Make) and the effect key either all hold and
 * commit together or all roll back. A refusal therefore leaves the approval unspent and no key behind.
 *
 * The approval row is locked first and then the run, the order of every decision, stop and delete; the
 * other way round two of them could wait for each other. With both held, a stop, pause, restart or new
 * gate of the run is committed before this (and counts) or waits until after it. Timeout is decided by the database clock,
 * never this host's clock, and read again as the last thing. The provider request follows the commit directly; from there a
 * stop can no longer hold it back.
 *
 * `conn` is the connection whose credential and destination were already checked; the stored binding
 * proves that the row read here is still the same one.
 */
export async function spendControl(row: Row, actor: { userId: string; tenantId: string }, companyId: string,
  conn: Connection, review?: z.infer<typeof controlReview>) {
  const { tenantTx } = await import("../../lib/db");
  const { memberCompany } = await import("../../lib/company-scope");
  const { claimControlIn } = await import("../../lib/task-effects");
  const { closeFallen, deciderStands } = await import("../approval/decider-right");
  const { grantClockIn } = await import("../approval/grant-clock");
  const { lockApproval, lockRun } = await import("../run/lock");
  const { tenantId, userId } = actor;
  const meta = (row.metadata ?? {}) as Record<string, unknown>;
  const { action, targetId } = meta as Record<string, string>;
  let fell = false;
  const effect = await tenantTx(async tx => {
    await lockApproval(tx, row.id, tenantId);
    await lockRun(tx, row.runId, tenantId);
    // Read when both locks are held: a stop compares consumedAt with its own time (controlsJustSent).
    const now = await grantClockIn(tx);
    const where = { id: row.id, runId: row.runId, tenantId, status: "APPROVED" as const,
      type: "EXTERNAL_CONTROL" as const, decidedBy: userId };
    // A yes falls with the right to give it, for every platform: nothing is sent, and the agent may ask again.
    const decided = await tx.approval.findFirst({ where, select: { decidedBy: true, decidedAt: true, decidedChannel: true, decidedClientId: true } });
    if (decided && !await deciderStands(tx, decided, { tenantId, runId: row.runId })) {
      fell = true;
      throw new Error("Control no longer available: the person who approved it may no longer approve");
    }
    const claim = await tx.approval.updateMany({
      where: {
        ...where, consumedAt: null,
        // Make TRIGGER, Zapier and generic controls have no deadline of their own.
        ...(review
          ? { user: { tenantId, role: { in: ["ADMIN", "OWNER"] } }, metadata: { equals: row.metadata as Prisma.InputJsonObject }, expiresAt: { gt: now } }
          : { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }),
        run: { AND: [liveRun(await openInputGateIds(tx, tenantId, row.runId)), { pipeline: { company: { ...memberCompany(actor), id: companyId } } }] },
      },
      data: { consumedAt: now },
    });
    if (claim.count !== 1) throw new Error("Control no longer available");
    if (await restartedSince(tx, tenantId, row)) throw new Error("The run was stopped or paused after this was requested");
    // A connection that was disabled, edited or re-keyed (even back to the same values) is not used.
    const fresh = await tx.externalConnection.findFirst({ where: { id: conn.id, tenantId, OR: companyScope(companyId) } });
    if (!fresh || !boundTarget(fresh, meta) || !boundTarget(conn, meta)) throw new Error("control target changed");
    if (review ? !await matchesN8n(row, actor, companyId, fresh, review, tx) : needsPinnedApproval(fresh.platform, action)) {
      throw new Error("Control changed");
    }
    // A pinned control always holds a key until its outcome is clear: after an unknown one the same action is not
    // sent again in this run, also not on a fresh approval. Without RUN_TASK_EFFECTS a clear success gives it back.
    const once = process.env.RUN_TASK_EFFECTS === "true" || action === "RETRY";
    const claimed = once || review
      ? await claimControlIn(tx, tenantId, row.runId, { connectionId: conn.id, action, targetId }, !once) : undefined;
    const held = await tx.approval.findFirst({ where: { ...where, consumedAt: now }, select: { expiresAt: true } });
    if (!held) throw new Error("Control no longer available");
    if (held.expiresAt ? held.expiresAt <= await grantClockIn(tx) : review) throw new Error("Approval expired");
    return claimed;
  }).catch(async err => {
    // The refusal took its transaction back. The yes is over for good all the same; the agent hears why and asks again.
    if (fell) await tenantTx(tx => closeFallen(tx, { tenantId, runId: row.runId }, [row.id])).catch(() => {});
    throw err;
  });
  return { permit: review ? issuePermit(conn, review) : undefined, effect };
}

/**
 * With JOB_STATE_DUAL_WRITE off, approving anything on a paused or failed run restarts it; an approved
 * takeover does so in both modes. That is no consent to the controls that were requested before the stop.
 * The restart names them in its mark (staleControls), so no clock has to put the two in order. A mark
 * written before the list existed is compared by time, as it was.
 */
async function restartedSince(tx: Prisma.TransactionClient, tenantId: string, row: Row) {
  const siblings = await tx.approval.findMany({
    where: { runId: row.runId, id: { not: row.id }, status: "APPROVED", run: { pipeline: { company: { tenantId } } } },
    select: { id: true },
  });
  if (!siblings.length) return false;
  const marks = await tx.activityLog.findMany({
    where: { tenantId, resource: "approval", resourceId: { in: siblings.map(s => s.id) },
      details: { path: ["restartedInactiveRun"], equals: true } },
    select: { details: true, createdAt: true },
  });
  if (!marks.length) return false;
  const requested = await tx.approval.findFirst({ where: { id: row.id, tenantId }, select: { createdAt: true } });
  return marks.some(mark => {
    const stale = (mark.details as Record<string, unknown>).staleControls;
    return Array.isArray(stale) ? stale.includes(row.id) : !requested || mark.createdAt >= requested.createdAt;
  });
}

/** For the mark of a restart: the controls of the run that were requested before it and are not spent. Hold the run lock. */
export async function staleControls(tx: Pick<Prisma.TransactionClient, "approval">, tenantId: string, runId: string) {
  const rows = await tx.approval.findMany({
    where: { runId, type: "EXTERNAL_CONTROL", consumedAt: null, status: { in: ["PENDING", "APPROVED"] },
      run: { pipeline: { company: { tenantId } } } },
    select: { id: true },
  });
  return rows.map(r => r.id);
}

/** Longer than one control request takes (12 seconds, and before it one more look-up of the name). */
const IN_FLIGHT_MS = 60_000;

/**
 * For a stop, under its run lock: the approved controls whose request left just before and may still be on its way.
 * The stop cannot call them back, so it says so instead of looking as if nothing had happened. How the request ended is
 * not read here: it may still be running, may have been refused or may not have reached the platform.
 */
export async function controlsJustSent(tx: Prisma.TransactionClient, runId: string, tenantId: string) {
  const { grantClockIn } = await import("../approval/grant-clock");
  const rows = await tx.approval.findMany({
    where: { runId, type: "EXTERNAL_CONTROL", status: "APPROVED", consumedAt: { not: null }, run: { pipeline: { company: { tenantId } } } },
    select: { id: true, metadata: true, consumedAt: true },
  });
  if (!rows.some(r => r.consumedAt)) return [];
  const since = (await grantClockIn(tx)).getTime() - IN_FLIGHT_MS;
  return rows.filter(r => r.consumedAt && r.consumedAt.getTime() >= since).map(r => {
    const { action, targetId } = (r.metadata ?? {}) as Record<string, unknown>;
    return { approvalId: r.id, action: String(action), targetId: String(targetId) };
  });
}

export { spendPermit as spendN8nPermit } from "./control-permit";

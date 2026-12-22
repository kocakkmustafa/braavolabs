import type { Prisma } from "@prisma/client";
import { deriveApprovalDetails } from "../approval/details";
import { openInputGateIds } from "../approval/open-gate";
import { createHash } from "node:crypto";
import { z } from "zod";
import { currentN8nAuthority, type ControlScope } from "./n8n-authority";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
export const controlReview = z.object({
  approvalId: id, runId: id, userId: id, connectionId: id, targetId: id,
  action: z.enum(["PAUSE", "RESUME", "RETRY", "STOP"]), revision: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
type Connection = {
  id: string; tenantId: string; companyId: string | null; platform: string; enabled: boolean;
  baseUrl: string; encryptedCredentials: string;
};

export async function pinN8n(conn: Connection, scope: ControlScope) {
  const { approvalId, tenantId, companyId, runId, runStepId, connectionId, action, targetId } = scope;
  if (conn.platform !== "N8N" || !conn.enabled || conn.id !== connectionId ||
      conn.tenantId !== tenantId || (conn.companyId !== null && conn.companyId !== companyId) ||
      ![approvalId, tenantId, companyId, runId, runStepId, connectionId, targetId].every(x => id.safeParse(x).success) ||
      // RETRY/STOP pass only when currentN8nAuthority binds the execution (OTO-03 flag ON).
      !["PAUSE", "RESUME", "RETRY", "STOP"].includes(action)) return null;
  const visible = deriveApprovalDetails("EXTERNAL_CONTROL", { action, connectionId, targetId }).dataTransferStructured;
  if (visible?.kind !== "external_control" || visible.connectionId !== connectionId || visible.targetId !== targetId) return null;
  const grant = await currentN8nAuthority(scope);
  if (!grant?.revision || !id.safeParse(grant.userId).success) return null;
  // The grant binds the connection's config_version (ENT-10 b): any real
  // configuration change, incl. disable/re-enable ABA, burns the review; a
  // poll's bookkeeping (last_polled_at, status, cursor, last_error, updated_at)
  // does not. The dispatch-relevant fields of the row in hand are bound too.
  const revision = createHash("sha256").update(JSON.stringify([
    "external-n8n-v2", approvalId, tenantId, companyId, runId, runStepId, connectionId, action, targetId,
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
  companyId: string, conn: Connection, submitted: z.infer<typeof controlReview> | undefined) {
  const review = reviewFor(row, actor.userId);
  if (!review || !submitted || JSON.stringify(review) !== JSON.stringify(submitted)) return false;
  const { runId, connectionId, targetId, action } = review;
  const { runStepId } = (row.metadata as { n8n: { runStepId: string } }).n8n;
  const current = await pinN8n(conn, {
    approvalId: row.id, tenantId: actor.tenantId, companyId, runId, runStepId, connectionId, action, targetId,
  });
  return current?.userId === actor.userId && current.revision === review.revision;
}

// The approval transition and the provider effect are separate. Burn the
// latter before I/O, including on provider timeout. Never retry an old row.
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
 * ENT-10 d: spend an approved control exactly once, only while its run is live.
 * The only step between a decision and the provider call for every platform;
 * n8n adds its own pin around it. Every refusal leaves the approval unconsumed.
 *
 * Timeout is decided by the database clock, never this host's clock. Clock and
 * run are re-read after the write: a decision that expired, or a run that was
 * stopped, paused or finished during the consuming write rolls the claim back.
 * The provider request itself still follows the commit (bounded by its timeout).
 */
async function spendDecision(row: { id: string; runId: string }, actor: { userId: string; tenantId: string },
  companyId: string, only: Prisma.ApprovalWhereInput, dated: boolean) {
  const { tenantTx } = await import("../../lib/db");
  const { memberCompany } = await import("../../lib/company-scope");
  const { grantClockIn } = await import("../approval/grant-clock");
  await tenantTx(async tx => {
    const now = await grantClockIn(tx);
    const where = { id: row.id, runId: row.runId, tenantId: actor.tenantId, status: "APPROVED" as const,
      type: "EXTERNAL_CONTROL" as const, decidedBy: actor.userId };
    const openInputs = () => openInputGateIds(tx, actor.tenantId, row.runId);
    const claim = async () => tx.approval.updateMany({
      where: {
        ...where, ...only, consumedAt: null,
        ...(dated ? { expiresAt: { gt: now } } : { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }),
        run: { AND: [liveRun(await openInputs()), { pipeline: { company: { ...memberCompany(actor), id: companyId } } }] },
      },
      data: { consumedAt: now },
    });
    // The gates are read again at each check. A question that opened between the
    // read and the claim is seen by the second try; nothing was written before it.
    if ((await claim()).count !== 1 && (await claim()).count !== 1) throw new Error("Control no longer available");
    const after = await grantClockIn(tx);
    const stillLive = async () => tx.approval.findFirst({
      where: { ...where, consumedAt: now, run: liveRun(await openInputs()) }, select: { expiresAt: true, createdAt: true },
    });
    // Once more here too: a question may open between the read and this check.
    const held = await stillLive() ?? await stillLive();
    if (!held) throw new Error("Control no longer available");
    if (held.expiresAt ? held.expiresAt <= after : dated) throw new Error("Approval expired");
    // With JOB_STATE_DUAL_WRITE off, approving anything on a paused or failed
    // run restarts it; an approved takeover does so in both modes. That is no consent to the controls that were requested
    // before the stop: the decision left a mark, and they stay unsent.
    const siblings = await tx.approval.findMany({
      where: { runId: row.runId, id: { not: row.id }, status: "APPROVED", run: { pipeline: { company: { tenantId: actor.tenantId } } } },
      select: { id: true },
    });
    const restarted = siblings.length > 0 && await tx.activityLog.findFirst({
      where: { tenantId: actor.tenantId, resource: "approval", resourceId: { in: siblings.map(s => s.id) },
        createdAt: { gte: held.createdAt }, details: { path: ["restartedInactiveRun"], equals: true } },
      select: { id: true },
    });
    if (restarted) throw new Error("The run was stopped or paused after this was requested");
  });
}

/** Make, Zapier and generic controls: no pin and no deadline of their own, the same single live-run spend. */
export const spendControlApproval = (row: { id: string; runId: string }, actor: { userId: string; tenantId: string }, companyId: string) =>
  spendDecision(row, actor, companyId, {}, false);

const permits = new WeakMap<object, { conn: Connection; review: z.infer<typeof controlReview> }>();
export async function claimN8nPermit(row: Row, actor: { userId: string; tenantId: string },
  companyId: string, conn: Connection, review: z.infer<typeof controlReview>) {
  const { prisma } = await import("../../lib/db");
  if (!await matchesN8n(row, actor, companyId, conn, review)) throw new Error("Control changed");
  await spendDecision(row, actor, companyId, {
    user: { tenantId: actor.tenantId, role: { in: ["ADMIN", "OWNER"] } },
    metadata: { equals: row.metadata as Prisma.InputJsonObject },
  }, true);
  // Never use the pre-claim connection snapshot after an async spend.
  // A changed row burns this decision without dispatch.
  const fresh = await prisma.externalConnection.findFirst({
    where: { id: conn.id, tenantId: actor.tenantId, OR: [{ companyId: null }, { companyId }] },
  });
  if (!fresh || !await matchesN8n(row, actor, companyId, fresh, review)) throw new Error("Control changed");
  const permit = {};
  permits.set(permit, { conn, review });
  return permit;
}

export function spendN8nPermit(permit: object | undefined, conn: object, actor: string, type: string, targetId: string) {
  if (!permit) return false;
  const grant = permits.get(permit);
  permits.delete(permit);
  return grant?.conn === conn && grant.review.userId === actor &&
    grant.review.action === type && grant.review.targetId === targetId;
}

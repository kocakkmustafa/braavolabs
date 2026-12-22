import type { Prisma } from "@prisma/client";
import { deriveApprovalDetails } from "../approval/details";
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
// ENT-10 c: the run must be live in one of exactly two states, read together
// with the consuming write in one statement:
//   RUNNING           this decision (or a later one) resumed the run;
//   WAITING_APPROVAL  only while ANOTHER gate of the run is still PENDING, the
//                     same rule by which driveApprovedRun leaves it waiting.
// Anything else is refused: waiting with no open gate or with a `state` that
// says otherwise, and every paused, failed or finished run. HANDOFF proposals
// do not gate a run, so they never count. For RUNNING the status alone counts:
// without JOB_STATE_DUAL_WRITE the resume writes only `status`, and an older
// `state` value stays behind (see currentJobState).
const liveRun = (approvalId: string): Prisma.RunWhereInput => ({
  OR: [
    { status: "RUNNING" },
    { status: "WAITING_APPROVAL", OR: [{ state: null }, { state: "NEEDS_APPROVAL" }],
      approvals: { some: { id: { not: approvalId }, status: "PENDING", type: { not: "HANDOFF" } } } },
  ],
});
const permits = new WeakMap<object, { conn: Connection; review: z.infer<typeof controlReview> }>();
export async function claimN8nPermit(row: Row, actor: { userId: string; tenantId: string },
  companyId: string, conn: Connection, review: z.infer<typeof controlReview>) {
  const { prisma, tenantTx } = await import("../../lib/db");
  const { memberCompany } = await import("../../lib/company-scope");
  const { grantClockIn } = await import("../approval/grant-clock");
  if (!await matchesN8n(row, actor, companyId, conn, review)) throw new Error("Control changed");
  // Timeout is decided by the database clock, never this host's clock.
  // Re-read it after the write: a decision that expired during the consuming
  // write rolls back unconsumed and is refused, with no provider call. The
  // provider request itself still follows the commit (bounded by its timeout).
  await tenantTx(async tx => {
    const now = await grantClockIn(tx);
    const where = { id: row.id, runId: row.runId, tenantId: actor.tenantId, status: "APPROVED" as const,
      type: "EXTERNAL_CONTROL" as const, decidedBy: actor.userId };
    const claimed = await tx.approval.updateMany({
      where: {
        ...where, user: { tenantId: actor.tenantId, role: { in: ["ADMIN", "OWNER"] } },
        metadata: { equals: row.metadata as Prisma.InputJsonObject },
        consumedAt: null, expiresAt: { gt: now },
        run: { AND: [liveRun(row.id), { pipeline: { company: { ...memberCompany(actor), id: companyId } } }] },
      },
      data: { consumedAt: now },
    });
    if (claimed.count !== 1) throw new Error("Control no longer available");
    const after = await grantClockIn(tx);
    // The run is re-read too: a stop or a sibling's rejection that committed
    // during the write rolls the claim back.
    const held = await tx.approval.findFirst({
      where: { ...where, consumedAt: now, run: liveRun(row.id) }, select: { expiresAt: true },
    });
    if (!held) throw new Error("Control no longer available");
    if (!held.expiresAt || held.expiresAt <= after) throw new Error("Approval expired");
  });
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

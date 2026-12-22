import type { Prisma, SchedulePolicy } from "@prisma/client";
import { z } from "zod";
import { tenantTx } from "../../lib/db";
import { roleCan, type AppRole } from "../../lib/rbac";
import { AppError } from "../../middleware/error";
import type { ScheduledFailurePolicy } from "./runner";

export const policyEnabled = () => process.env.SCHEDULE_FAILURE_POLICY === "true";

const request = z.strictObject({
  companyId: z.string().min(1).max(200),
  scheduleRevision: z.string().uuid().nullable(),
  failureThreshold: z.number().int().positive().nullable(),
});

type Actor = { tenantId: string; userId: string; role: string };
type Snapshot = { id: string; companyId: string; enabled: boolean; schedulePolicy?: SchedulePolicy | null };

export function scheduleFields(row: Snapshot, tenantId: string) {
  const p = row.schedulePolicy;
  const valid = p && p.tenantId === tenantId && p.companyId === row.companyId && p.pipelineId === row.id;
  return {
    scheduleRevision: valid ? p.revision : null,
    failureThreshold: valid && p.threshold !== null ? Number(p.threshold) : null,
    pauseReason: valid && !row.enabled && p.threshold !== null && p.pausedRevision === p.revision
      ? "consecutive_failures" : null,
  };
}

export const currentSchedulePolicy: ScheduledFailurePolicy = async (tx, scope) => {
  const p = await tx.schedulePolicy.findFirst({ where: scope });
  if (!p || p.threshold === null) return null;
  return { threshold: Number(p.threshold), activeSince: p.activeSince, revision: p.revision };
};

export function startupSchedulePolicy() {
  return policyEnabled() ? currentSchedulePolicy : undefined;
}

const conflict = () => new AppError(409, "Schedule changed. Refresh and retry.");

export async function configureSchedule(actor: Actor, pipelineId: string, body: unknown) {
  if (!policyEnabled()) throw new AppError(404, "Not found");
  const { tenantId, userId } = actor;
  if (!userId || !tenantId || !pipelineId || !roleCan(actor.role as AppRole, "billing:budget")) {
    throw new AppError(403, "Insufficient permissions");
  }
  const parsed = request.safeParse(body);
  if (!parsed.success) throw new AppError(400, "Invalid schedule policy");
  const { companyId, failureThreshold, scheduleRevision } = parsed.data;
  const scope = { pipelineId, tenantId, companyId };
  try {
    return await tenantTx(async tx => {
      await lockSchedule(tx, scope);
      const user = await tx.user.findFirst({ where: { id: userId, tenantId }, select: { role: true } });
      if (!user || !roleCan(user.role, "billing:budget")) throw new AppError(403, "Insufficient permissions");
      const pipeline = await tx.pipeline.findFirst({
        where: { id: pipelineId, companyId, company: { tenantId, status: "ACTIVE" } },
        select: { id: true, companyId: true, enabled: true, trigger: true, schedule: true, schedulePolicy: true },
      });
      if (!pipeline) throw new AppError(404, "Pipeline not found");
      if (pipeline.trigger !== "SCHEDULED" || !pipeline.schedule) throw conflict();
      const previous = pipeline.schedulePolicy;
      if ((previous?.revision ?? null) !== scheduleRevision) throw conflict();
      const threshold = failureThreshold === null ? null : BigInt(failureThreshold);
      // UPDATE OF threshold rotates the revision even when the same value is saved.
      const saved = previous
        ? await tx.schedulePolicy.update({
          where: { ...scope, revision: previous.revision }, data: { threshold },
        })
        : await tx.schedulePolicy.create({ data: { ...scope, threshold } });
      await tx.activityLog.create({ data: {
        tenantId, actor: userId, resource: "pipeline", resourceId: pipelineId,
        action: "pipeline.schedule.policy", details: { companyId, failureThreshold, scheduleRevision: saved.revision },
      } });
      return { id: pipelineId, companyId, enabled: pipeline.enabled,
        ...scheduleFields({ ...pipeline, schedulePolicy: saved }, tenantId) };
    }, { isolationLevel: "ReadCommitted" });
  } catch (err) {
    if (["P2002", "P2025", "P2034"].includes((err as { code?: string })?.code ?? "")) throw conflict();
    throw err;
  }
}

// Disabling the pipeline has already rotated the revision in this transaction.
// Only this worker writes the reason, pinned to the resulting disabled revision.
export async function recordFailurePause(tx: Prisma.TransactionClient,
  scope: { pipelineId: string; companyId: string; tenantId: string }, previous: string) {
  const current = await tx.schedulePolicy.findFirstOrThrow({ where: scope });
  if (current.revision === previous || current.threshold === null) throw conflict();
  await tx.schedulePolicy.update({
    where: { ...scope, revision: current.revision }, data: { pausedRevision: current.revision },
  });
  return { companyId: scope.companyId, scheduleRevision: current.revision };
}

// One lock order for the first policy, edits and tick admission. Include the
// company row so archive or tenant transfer cannot race a new scheduled run.
// NO KEY UPDATE: still exclusive among lock holders, edits and deletes, but a run
// insert's foreign-key check passes. With FOR UPDATE a manual start (quota row,
// then run insert) and a tick (this lock, then quota row) could deadlock.
export async function lockSchedule(tx: Prisma.TransactionClient,
  { tenantId, companyId, pipelineId }: { tenantId: string; companyId: string; pipelineId: string }) {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT p.id FROM pipelines p JOIN companies c ON c.id = p.company_id
    WHERE p.id = ${pipelineId} AND p.company_id = ${companyId} AND c.tenant_id = ${tenantId}
    FOR NO KEY UPDATE OF p FOR SHARE OF c`;
  if (!rows.length) throw new AppError(404, "Pipeline not found");
}

export async function checkScheduleEdit(tx: Prisma.TransactionClient, actor: Actor,
  pipeline: { id: string; companyId: string }) {
  if (!policyEnabled()) return;
  const scope = { tenantId: actor.tenantId, companyId: pipeline.companyId, pipelineId: pipeline.id };
  await lockSchedule(tx, scope);
  const current = await tx.schedulePolicy.findFirst({ where: { ...scope, threshold: { not: null } } });
  if (!current) return;
  const user = await tx.user.findFirst({ where: { id: actor.userId, tenantId: actor.tenantId }, select: { role: true } });
  if (!user || !roleCan(user.role, "billing:budget") || !roleCan(actor.role as AppRole, "billing:budget")) {
    throw new AppError(403, "Insufficient permissions");
  }
}

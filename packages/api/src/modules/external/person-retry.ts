/**
 * OTO-03: a RETRY starts work again, so one execution is repeated once in the whole workspace, by an agent's run
 * (lib/task-effects.ts) or by a person (person-control.ts). Each side asks here what the other has done; both hold the
 * lock of the mirrored execution while they ask.
 */
import type { Prisma } from "@prisma/client";

export const SENT = "external.control.sent";
export const NOT_DONE = "external.control.not_done";
export const sentId = (reviewId: string) => `xcs_${reviewId}`;
export const notDoneId = (reviewId: string) => `xcn_${reviewId}`;

/** Locks the mirrored execution until the transaction ends. False: this connection has no such execution. */
export async function lockExecution(tx: Pick<Prisma.TransactionClient, "$queryRaw">, tenantId: string, connectionId: string, externalId: string) {
  const locked = await tx.$queryRaw<{ id: string }[]>`
    SELECT e.id FROM external_runs e JOIN external_connections c ON c.id = e.connection_id
    WHERE c.id = ${connectionId} AND c.tenant_id = ${tenantId} AND e.external_id = ${externalId}
    FOR UPDATE OF e`;
  return locked.length > 0;
}

/** Of these executions the ones a person sent a retry of, unless it is certain that it had no effect. */
export async function personRetried(tx: Pick<Prisma.TransactionClient, "activityLog">, tenantId: string, connectionId: string, targetIds: string[]) {
  if (!targetIds.length) return new Set<string>();
  const where = { tenantId, resource: "external_connection", resourceId: connectionId };
  const sent = (await tx.activityLog.findMany({
    where: { ...where, action: SENT, AND: [{ details: { path: ["type"], equals: "RETRY" } }, { OR: targetIds.map(id => ({ details: { path: ["targetId"], equals: id } })) }] },
    select: { details: true },
  })).map(row => row.details as { reviewId?: unknown; targetId?: unknown });
  const without = new Set(!sent.length ? [] : (await tx.activityLog.findMany({
    where: { ...where, action: NOT_DONE, id: { in: sent.map(one => notDoneId(String(one.reviewId))) } }, select: { id: true },
  })).map(row => row.id));
  return new Set(sent.filter(one => !without.has(notDoneId(String(one.reviewId)))).map(one => String(one.targetId)));
}

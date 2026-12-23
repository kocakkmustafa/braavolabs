import type { Prisma } from "@prisma/client";

/**
 * Takes the run's row lock, tenant-scoped, until the transaction ends. A stop, pause, decision or
 * control spend of the same run then happens entirely before or entirely after this one, and the
 * next statement reads what it committed. The presence check keeps statement-level test fakes working.
 */
export async function lockRun(tx: Pick<Prisma.TransactionClient, "$queryRaw">, runId: string, tenantId: string): Promise<void> {
  if (typeof (tx as { $queryRaw?: unknown }).$queryRaw !== "function") return;
  await tx.$queryRaw`
    SELECT r.id FROM runs r JOIN pipelines p ON p.id = r.pipeline_id JOIN companies c ON c.id = p.company_id
    WHERE r.id = ${runId} AND c.tenant_id = ${tenantId} FOR UPDATE OF r`;
}

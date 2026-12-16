import type { Prisma, RunStatus } from "@prisma/client";
import { AppError } from "../../middleware/error";

export const STEERABLE_STATUSES = ["PENDING", "RUNNING", "PAUSED", "WAITING_APPROVAL"] as const;

/**
 * Read the latest committed status after waiting for any transition in progress.
 * Both operator paths hold only the run row through their short tenant transaction.
 * NO KEY UPDATE also serializes concurrent chat backlog checks without blocking FK reads.
 */
export async function lockRunForSteering(tx: Prisma.TransactionClient, tenantId: string, runId: string) {
  const [run] = await tx.$queryRaw<Array<{ id: string; status: RunStatus }>>`
    SELECT r.id, r.status::text AS status FROM runs r
    JOIN pipelines p ON p.id = r.pipeline_id
    JOIN companies c ON c.id = p.company_id
    WHERE r.id = ${runId} AND c.tenant_id = ${tenantId}
    FOR NO KEY UPDATE OF r
  `;
  if (!run) throw new AppError(404, "Run not found");
  return { id: run.id, steerable: (STEERABLE_STATUSES as readonly RunStatus[]).includes(run.status) };
}

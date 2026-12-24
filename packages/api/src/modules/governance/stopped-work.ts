import { logger } from "../../lib/logger";
import { currentTenantId } from "../../lib/tenant-context";
import { ScopeStopError } from "../pipeline/scope-stop-guard";

/** Whose work a paid call outside a run is. Without a tenant of its own it is the tenant of the request. */
export interface WorkScope { tenantId?: string; companyId?: string }

/**
 * ONY-05: the global Stop for a model call that belongs to no run (builder, composer, explanation, research, key test,
 * image, speech). Runs have their own gate (pipeline/scope-stop-guard.ts). A Stop of the tenant refuses every such
 * call; a Stop of one company refuses those that name it. Fails closed like that gate. A call already sent is not
 * recalled. Without GOVERNANCE_SCOPE_STOP nothing is read.
 */
export async function refuseStoppedWork({ tenantId = currentTenantId(), companyId }: WorkScope = {}): Promise<void> {
  if (process.env.GOVERNANCE_SCOPE_STOP !== "true" || !tenantId) return;
  const { readActiveLatches, retryOnce, STOP_UNREADABLE } = await import("./scope-stop");
  const { prisma } = await import("../../lib/db");
  const latches = await retryOnce(() => readActiveLatches(prisma, tenantId, [
    { resource: "tenant", resourceId: tenantId },
    ...(companyId ? [{ resource: "company" as const, resourceId: companyId }] : []),
  ])).catch((err) => {
    logger.error({ err, tenantId, companyId }, "scope stop ledger unreadable; refusing a call outside a run");
    throw new ScopeStopError(STOP_UNREADABLE);
  });
  if (latches.length) throw new ScopeStopError(`Global stop is engaged (${latches[0].resource})`);
}

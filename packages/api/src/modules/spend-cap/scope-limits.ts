// AJS-03: the authorized source of the project and agent monthly limits.
// Design and gaps: scope-limits.md.
//
// A project (pipeline) budget lives in Pipeline.config.monthlyBudgetUsd
// (MAL-01 #741 reads it there). Other writers can copy or merge that JSON
// (templates, importers, webhook installs), so the value alone does not prove
// who set it. The authorized setter is the ADMIN-only PATCH
// /pipelines/:id/budget, which writes the value and a `pipeline.budget.update`
// activity row in one transaction. A limit counts only when the stored value
// equals the latest such record; anything else is unauthorized and the spend
// store fails closed instead of guessing.
//
// An agent budget has no storage on main (schema request filed), so the agent
// limit is always "not set" here. A limit the provider authority supplies can
// only narrow the authorized one (the spend store takes the lower), never
// widen or replace it.
import type { Prisma } from "@prisma/client";
import { validateBudgetInput } from "../company/budget";

type Tx = Pick<Prisma.TransactionClient, "pipeline" | "activityLog">;

export const PROJECT_BUDGET_ACTION = "pipeline.budget.update";
export const PROJECT_BUDGET_KEY = "monthlyBudgetUsd";

export type ScopeLimits = { project: bigint | null; agent: bigint | null };

/** Dollars (validated, cent-aligned) to micro-USD. */
export function budgetMicros(value: number): bigint {
  return BigInt(Math.round(value * 100)) * 10_000n;
}

/**
 * Parse a stored or recorded budget. `undefined`/`null` = not set. Anything
 * the company-budget validator refuses is `false` (malformed).
 */
export function parseBudget(raw: unknown): number | null | false {
  if (raw === undefined || raw === null) return null;
  const parsed = validateBudgetInput(raw);
  return parsed.ok ? parsed.value : false;
}

/** Stored value vs latest audited record. Pure. */
export function authorizedValue(stored: unknown, recorded: { exists: boolean; value: unknown }): number | null | false {
  const current = parseBudget(stored);
  if (current === false) return false;
  if (!recorded.exists) return current === null ? null : false;
  const audited = parseBudget(recorded.value);
  if (audited === false) return false;
  return audited === current ? current : false;
}

/**
 * The limits the spend store may enforce for this project and agent, or
 * `null` when the stored project budget is not backed by its authorized
 * setter (fail closed: the caller refuses the reservation).
 */
export async function authorizedScopeLimits(tx: Tx, scope: { tenantId: string; projectId: string }): Promise<ScopeLimits | null> {
  const { tenantId, projectId } = scope;
  const pipeline = await tx.pipeline.findFirst({
    where: { id: projectId, company: { tenantId } }, select: { config: true },
  });
  if (!pipeline) return null;
  const config = pipeline.config;
  const stored = config && typeof config === "object" && !Array.isArray(config)
    ? (config as Record<string, unknown>)[PROJECT_BUDGET_KEY] : undefined;
  const latest = await tx.activityLog.findFirst({
    where: { tenantId, resource: "pipeline", resourceId: projectId, action: PROJECT_BUDGET_ACTION, NOT: { actor: "system" } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { details: true },
  });
  const details = latest?.details;
  const recorded = latest && details && typeof details === "object" && !Array.isArray(details) &&
      Object.prototype.hasOwnProperty.call(details, PROJECT_BUDGET_KEY)
    ? { exists: true, value: (details as Record<string, unknown>)[PROJECT_BUDGET_KEY] }
    : latest ? { exists: true, value: "malformed" } : { exists: false, value: undefined };
  const value = authorizedValue(stored, recorded);
  if (value === false) return null;
  return { project: value === null ? null : budgetMicros(value), agent: null };
}

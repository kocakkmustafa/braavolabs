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
// An agent budget lives in agents.monthly_budget_usd (schema batch #777). Its
// authorized setter is the ADMIN-only PATCH /agents/:id/budget
// (agent-budget-router.ts), which writes the column and an
// `agent.budget.update` activity row in one transaction; the same rule holds:
// the column counts only when it equals the latest such record. MAL-01 reads
// the agent limit through `authorizedAgentLimit` here, never the column.
// A limit the provider authority supplies can only narrow the authorized one
// (the spend store takes the lower), never widen or replace it.
import type { Prisma } from "@prisma/client";
import { validateBudgetInput } from "../company/budget";

type Tx = Pick<Prisma.TransactionClient, "pipeline" | "agent" | "activityLog">;

export const PROJECT_BUDGET_ACTION = "pipeline.budget.update";
export const PROJECT_BUDGET_KEY = "monthlyBudgetUsd";
export const AGENT_BUDGET_ACTION = "agent.budget.update";
/** Audit detail key of both setters. */
export const BUDGET_KEY = "monthlyBudgetUsd";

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

type Recorded = { exists: boolean; value: unknown };

/** The latest user-authored (never system) budget record for one resource. */
async function latestRecord(tx: Tx, tenantId: string, resource: "pipeline" | "agent", resourceId: string, action: string): Promise<Recorded> {
  const latest = await tx.activityLog.findFirst({
    where: { tenantId, resource, resourceId, action, NOT: { actor: "system" } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { details: true },
  });
  if (!latest) return { exists: false, value: undefined };
  const details = latest.details;
  return details && typeof details === "object" && !Array.isArray(details) &&
      Object.prototype.hasOwnProperty.call(details, BUDGET_KEY)
    ? { exists: true, value: (details as Record<string, unknown>)[BUDGET_KEY] }
    : { exists: true, value: "malformed" };
}

/**
 * A stored NUMERIC(12,2) agent budget as dollars. Prisma returns a Decimal;
 * its exact text is parsed, so 12.50 stays 12.5 and anything the company
 * validator refuses (above 1,000,000) becomes malformed.
 */
export function agentStoredBudget(raw: unknown): unknown {
  if (raw === null || raw === undefined) return null;
  const text = typeof raw === "object" && raw !== null && "toFixed" in raw ? String((raw as { toFixed(d: number): string }).toFixed(2)) : null;
  if (text === null || !/^\d+\.\d{2}$/.test(text)) return "malformed";
  return Number(text);
}

/**
 * The agent's monthly limit in micro-USD (`null` = not set), or `false` when
 * the agent is not in this tenant or its stored budget is not backed by its
 * authorized setter (fail closed: the caller refuses).
 */
export async function authorizedAgentLimit(tx: Tx, scope: { tenantId: string; agentId: string }): Promise<bigint | null | false> {
  const { tenantId, agentId } = scope;
  const agent = await tx.agent.findFirst({
    where: { id: agentId, company: { tenantId } }, select: { monthlyBudgetUsd: true },
  });
  if (!agent) return false;
  const recorded = await latestRecord(tx, tenantId, "agent", agentId, AGENT_BUDGET_ACTION);
  const value = authorizedValue(agentStoredBudget(agent.monthlyBudgetUsd), recorded);
  if (value === false) return false;
  return value === null ? null : budgetMicros(value);
}

/**
 * The limits the spend store may enforce for this project and agent, or
 * `null` when either stored budget is not backed by its authorized setter
 * (fail closed: the caller refuses the reservation).
 */
export async function authorizedScopeLimits(tx: Tx, scope: { tenantId: string; projectId: string; agentId: string }): Promise<ScopeLimits | null>;
/** Project only (no agent in scope, e.g. the digest admission): the agent limit is not read. */
export async function authorizedScopeLimits(tx: Tx, scope: { tenantId: string; projectId: string }): Promise<Pick<ScopeLimits, "project"> | null>;
export async function authorizedScopeLimits(tx: Tx, scope: { tenantId: string; projectId: string; agentId?: string }): Promise<Partial<ScopeLimits> | null> {
  const { tenantId, projectId, agentId } = scope;
  const pipeline = await tx.pipeline.findFirst({
    where: { id: projectId, company: { tenantId } }, select: { config: true },
  });
  if (!pipeline) return null;
  const config = pipeline.config;
  const stored = config && typeof config === "object" && !Array.isArray(config)
    ? (config as Record<string, unknown>)[PROJECT_BUDGET_KEY] : undefined;
  const value = authorizedValue(stored, await latestRecord(tx, tenantId, "pipeline", projectId, PROJECT_BUDGET_ACTION));
  if (value === false) return null;
  const project = value === null ? null : budgetMicros(value);
  if (agentId === undefined) return { project };
  const agent = await authorizedAgentLimit(tx, { tenantId, agentId });
  if (agent === false) return null;
  return { project, agent };
}

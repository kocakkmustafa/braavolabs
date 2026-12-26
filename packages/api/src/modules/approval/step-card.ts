/** The step or stage behind a waiting card, read again from the stored plan: what the runner would ask about now (open-ended.ts). */
import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import type { prisma } from "../../lib/db";
import { isMilestoneEvidenceGateEnabled, inRunnerOrder, pinnedPlanIn } from "../pipeline/milestone-evidence";
import { stageActionNow, stageCard } from "../pipeline/stage-approval";
import { reviewedAgent, type ReviewedAgent } from "../pipeline/ordered-review";
import { stepAgent } from "../pipeline/step-agent";
import { buildStepAction, stepCard } from "../pipeline/step-approval";
import { canonicalize, type ExactAction } from "./exact-action";

type Card = { description: string; metadata: Prisma.InputJsonValue };
export type StepNow = { gone?: true; planChanged?: true; action?: ExactAction; card?: Card };

/**
 * The agent that would do the step of each waiting card, as one value (prompt, tools, model). The runner binds a stage to its agents
 * but not a single step, so only the opening of the card can notice that another agent stands behind it. One query for all cards.
 */
export async function stepAgentsNow(tx: Prisma.TransactionClient | typeof prisma, tenantId: string,
  rows: ReadonlyArray<{ id: string; status: string; openEnded: boolean; metadata: unknown; run: { pipeline: { company: { id: string } } } }>): Promise<Map<string, string>> {
  const asks = rows.flatMap((r) => {
    const m = (r.metadata ?? {}) as { gate?: unknown; stage?: unknown; agentRole?: unknown };
    return r.openEnded && r.status === "PENDING" && m.gate === "step" && !m.stage && typeof m.agentRole === "string"
      ? [{ id: r.id, companyId: r.run.pipeline.company.id, role: m.agentRole }] : [];
  });
  if (asks.length === 0) return new Map();
  const agents = await tx.agent.findMany({ where: { companyId: { in: [...new Set(asks.map((a) => a.companyId))] }, company: { tenantId } }, orderBy: { id: "asc" } });
  return new Map(asks.map(({ id, companyId, role }) => {
    const agent = stepAgent(agents.filter((a) => a.companyId === companyId), role);
    const value: unknown = JSON.parse(JSON.stringify(agent ? reviewedAgent(agent as unknown as ReviewedAgent) : null));
    return [id, createHash("sha256").update("approval-agent.v1\n").update(canonicalize(value)).digest("hex")];
  }));
}

/** Empty for every card that is not about a step. Hold the run lock. */
export async function cardNow(tx: Prisma.TransactionClient, tenantId: string,
  row: { runId: string; metadata: unknown; run: { pipeline: { steps: unknown } } }): Promise<StepNow> {
  const m = (row.metadata ?? {}) as { gate?: unknown; stage?: unknown; stepIndex?: unknown; stepName?: unknown };
  if (m.gate !== "step") return {};
  const { stepIndex, stepName } = m;
  if (typeof stepIndex !== "number" || !Array.isArray(row.run.pipeline.steps)) return { gone: true };
  if (m.stage) {
    const now = await stageActionNow(tx, tenantId, row.runId, stepIndex);
    if (!now?.action) return { gone: true };
    // The runner refuses a run whose plan is not the pinned one, so a yes would start nothing.
    const pin = isMilestoneEvidenceGateEnabled() ? await pinnedPlanIn(tx, row.runId, tenantId) : null;
    if (pin !== null && pin !== now.plan) return { planChanged: true };
    const { title, metadata } = stageCard(now.stored, stepIndex);
    return { action: now.action, card: { description: title, metadata } };
  }
  const def = inRunnerOrder(row.run.pipeline.steps)[stepIndex]?.def as { name?: unknown; agentRole?: unknown; config?: Record<string, unknown> | null } | null | undefined;
  if (!def || typeof def.agentRole !== "string" || (def.name ?? `step ${stepIndex + 1}`) !== stepName) return { gone: true };
  const input = { tenantId, runId: row.runId, stepIndex, stepName: String(stepName), agentRole: def.agentRole, config: def.config };
  try {
    return { action: buildStepAction(input), card: stepCard(input) as Card };
  } catch {
    return { gone: true }; // turned into an ordered review, or cannot be bound: this card can never pass it
  }
}

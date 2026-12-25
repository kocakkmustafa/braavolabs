/** The step or stage behind a waiting card, read again from the stored plan: what the runner would ask about now (open-ended.ts). */
import type { Prisma } from "@prisma/client";
import { isMilestoneEvidenceGateEnabled, inRunnerOrder, pinnedPlanIn } from "../pipeline/milestone-evidence";
import { stageActionNow, stageCard } from "../pipeline/stage-approval";
import { buildStepAction, stepCard } from "../pipeline/step-approval";
import type { ExactAction } from "./exact-action";

type Card = { description: string; metadata: Prisma.InputJsonValue };
export type StepNow = { gone?: true; planChanged?: true; action?: ExactAction; card?: Card };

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

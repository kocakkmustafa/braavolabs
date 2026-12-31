/**
 * MAL-05: a spend limit of the customer does not cover the next model call, and the customer's own chain has a model on their
 * own machine: the run goes on with that one. Behind SPEND_CAP_LOCAL_FALLBACK (OFF). Rules: spend-policy.md, "Local model at a limit".
 * The switch itself is in agent/claude.ts; which link counts as local, in services/provider-chain.ts (runsOnOwnMachine).
 */
import { prisma } from "../../lib/db";
import { logger } from "../../lib/logger";
import { runWithTenant } from "../../lib/tenant-context";
import type { SpendLimit } from "../../lib/provider-reservation";

export const localFallbackOn = (): boolean =>
  process.env.SPEND_CAP_LOCAL_FALLBACK === "true" && process.env.PROVIDER_SPEND_CAP === "true";

/** Every change of the provider inside a run has this action; `details.cause` tells this one apart. */
export const PROVIDER_CHANGED = "run.provider_failover";
export const LIMIT_CAUSE = "spend_limit";
/** The local model could not go on either: the run ends with the refusal of the limit. */
export const LOCAL_FAILED = "run.local_fallback_failed";

type Step = Readonly<{ tenantId: string; runId: string; runStepId: string }>;

const LIMIT_NAMES: Readonly<Record<SpendLimit, string>> = {
  tenant: "account", company: "company", project: "project", agent: "agent", run: "run", job: "job", step: "step",
};
const nameOf = (limit: unknown): string =>
  typeof limit === "string" && Object.hasOwn(LIMIT_NAMES, limit) ? `${LIMIT_NAMES[limit as SpendLimit]} spend limit` : "spend limit";

/** What the person reads on the step. Only names, never an amount or the text of a provider. */
export function localFallbackText(rows: readonly { action: string; details: unknown }[]): string {
  const said = rows.map(({ action, details }) => {
    const { limit, to, model } = (details ?? {}) as { limit?: unknown; to?: unknown; model?: unknown };
    return action === LOCAL_FAILED ? "The local model could not go on."
      : `The ${nameOf(limit)} did not cover the next call, so this step went on with the local model ${String(model)} (${String(to)}).`;
  });
  return [...new Set(said)].join(" ");
}

/** The sentence for every leg of the step; "" when there was no switch. Never throws. */
export async function localFallbackNote({ tenantId, runId, runStepId }: Step): Promise<string> {
  if (!localFallbackOn()) return "";
  try {
    return localFallbackText(await runWithTenant(tenantId, async () => await prisma.activityLog.findMany({
      where: { tenantId, resource: "run", resourceId: runId, action: { in: [PROVIDER_CHANGED, LOCAL_FAILED] },
        AND: [{ details: { path: ["runStepId"], equals: runStepId } }, { details: { path: ["cause"], equals: LIMIT_CAUSE } }] },
      select: { action: true, details: true }, orderBy: { createdAt: "asc" }, take: 50,
    })));
  } catch (err) {
    logger.warn({ runId, runStepId, err }, "local model at a limit: the step cannot say it, the activity of the run does");
    return "";
  }
}

/** A manager or a delegation keeps the note it began with, so the sentence is put behind it. A plain step says it when it ends (executor.ts). */
export async function tellDelegatedStep(step: Step & { claimStartedAt?: Date }): Promise<void> {
  const text = await localFallbackNote(step);
  if (!text) return;
  const { tenantId, runId, runStepId: id, claimStartedAt } = step;
  const where = { id, runId, status: "RUNNING" as const, startedAt: claimStartedAt, run: { pipeline: { company: { tenantId } } } };
  try {
    await runWithTenant(tenantId, async () => {
      const row = await prisma.runStep.findFirst({ where, select: { reasoning: true } });
      if (row && !row.reasoning?.includes(text)) await prisma.runStep.updateMany({ where, data: { reasoning: `${row.reasoning ?? ""} ${text}`.trim() } });
    });
  } catch (err) {
    logger.warn({ runId, runStepId: id, err }, "local model at a limit: the delegated step cannot say it, the activity of the run does");
  }
}
